import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";

import {
  assertScopedPath,
  canonicalizeRoots,
  noRootsMessage,
  noUsableRootsMessage,
  PathError,
  usableRoots,
  type CanonicalRoot,
} from "../rootsGuard";
import { truncateResult } from "../truncate";
import { collectFiles } from "./walk";
import { globToRegex } from "./glob";
import { boolArg, humanBytes, intArg, strArg } from "./util";
import type { FsHandler, ResolvedConfig } from "./types";

/**
 * The client-agnostic execution engine — the filesystem twin of
 * xcode-readonly's core/runner.ts.
 *
 * `createFsEngine(config)` closes over a `ResolvedConfig` and returns
 * `run(handler, args, ctx)`, the single execution entry point both
 * frontends use. Every tool is implemented locally (no upstream bridge), so
 * the engine IS the tool surface: the roots guard scopes every path, the
 * caps bound every result, and every failure is caught and returned as an
 * `Error: …` STRING (never thrown) — the LM Studio and MCP frontends
 * therefore behave identically by construction.
 *
 * Line-based contract (the settled design):
 *   - read_file returns NUMBERED lines (`  12| content`); the header reports
 *     the file's total line count so the model can page through arbitrarily
 *     large files with startLine/endLine without ever holding them in
 *     context.
 *   - edit_file addresses those same line numbers (inclusive, 1-based;
 *     endLine = startLine - 1 inserts before the line). Multiple
 *     non-overlapping edits apply bottom-up so earlier edits never
 *     invalidate later line numbers.
 *   - line-ending style (LF vs CRLF, detected per file) and the
 *     trailing-newline state are preserved across edits; a file is written
 *     atomically (temp + rename) with its original mode preserved.
 */

export interface FsEngine {
  /** The canonicalised allowed roots (the accessible boundary). */
  roots: CanonicalRoot[];
  run(
    handler: FsHandler,
    args: Record<string, unknown>,
    ctx?: { status?: (s: string) => void },
  ): Promise<string>;
}

/** A text file decoded into the line representation every tool shares. */
interface TextFile {
  /** Lines WITHOUT any EOL characters. Trailing-newline artifact removed. */
  lines: string[];
  /** The file's dominant EOL ("\r\n" when any CRLF is present, else "\n"). */
  eol: string;
  /** Whether the raw content ended with a newline. */
  trailingNewline: boolean;
  /** Size in bytes (as read). */
  bytes: number;
}

/** NUL bytes in the first N bytes mark a file as binary. */
const BINARY_SNIFF_BYTES = 8192;
/** Max entries shown per directory by read_directory. */
const DIR_LISTING_CAP = 500;
/** Max lines shown per edited region by edit_file's verification output. */
const EDIT_REGION_DISPLAY_CAP = 100;

function friendlyError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (/EACCES|EPERM|permission denied/i.test(msg)) {
    return `${msg} — check file/directory permissions (mutating tools also need the allowed root to be writable).`;
  }
  return msg;
}

function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, BINARY_SNIFF_BYTES);
  for (let i = 0; i < n; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/** Line count of a raw content string (same convention as TextFile.lines). */
function countContentLines(content: string): number {
  if (content.length === 0) return 0;
  const parts = content.split("\n");
  return parts[parts.length - 1] === "" ? parts.length - 1 : parts.length;
}

/**
 * Convert an edit's replacement text into lines. A trailing newline is a
 * BLOCK TERMINATOR, not an extra empty line ("x\n" is one line; "x\n\n" is
 * two: "x" and ""). CR endings are stripped (the file's EOL is re-applied
 * on write).
 */
function textToLines(text: string): string[] {
  if (text.length === 0) return [];
  const parts = text.split("\n");
  if (parts.length > 1 && parts[parts.length - 1] === "") parts.pop();
  return parts.map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
}

/** Truncate one line's content for display (read_file / grep / edit verify). */
function clipLine(content: string, maxLineChars: number): string {
  if (content.length <= maxLineChars) return content;
  return content.slice(0, maxLineChars) + `… [+${content.length - maxLineChars} chars]`;
}

/** Permission bits (mode & 0o777) as an rwx string, e.g. "rw-r--r--". */
function modeString(mode: number): string {
  const rwx = (bits: number): string =>
    `${bits & 4 ? "r" : "-"}${bits & 2 ? "w" : "-"}${bits & 1 ? "x" : "-"}`;
  return rwx((mode >> 6) & 7) + rwx((mode >> 3) & 7) + rwx(mode & 7);
}

export function createFsEngine(config: ResolvedConfig): FsEngine {
  const roots = canonicalizeRoots(config.allowedRoots);
  const ignored = new Set(config.ignoredDirectories);

  /** Scope a model-supplied path against the allowed roots. */
  const scope = (input: string): string => assertScopedPath(input, roots);

  // ── Shared filesystem helpers ───────────────────────────────────────────

  /**
   * Read + decode a text file with the shared line representation.
   * Enforces the size cap and the binary sniff; refuses directories.
   */
  function readTextFileChecked(abs: string): TextFile {
    let st;
    try {
      st = statSync(abs);
    } catch {
      throw new Error(`No such file or directory: '${abs}'.`);
    }
    if (st.isDirectory()) throw new Error(`'${abs}' is a directory.`);
    if (st.size > config.maxFileSizeBytes) {
      const limitMb = Math.round(config.maxFileSizeBytes / (1024 * 1024));
      throw new Error(
        `'${abs}' is ${humanBytes(st.size)} — over the ${limitMb} MB limit ` +
          "('Max file size (MB)' in the plugin settings). Refusing to load it.",
      );
    }
    const buf = readFileSync(abs);
    if (looksBinary(buf)) {
      throw new Error(
        `'${abs}' looks like a binary file (NUL byte in the first ${BINARY_SNIFF_BYTES / 1024} KB) — refusing to treat it as text.`,
      );
    }
    const raw = buf.toString("utf8");
    const eol = raw.includes("\r\n") ? "\r\n" : "\n";
    const trailingNewline = raw.endsWith("\n");
    let lines: string[];
    if (raw.length === 0) {
      lines = [];
    } else {
      lines = raw.split("\n");
      if (lines[lines.length - 1] === "") lines.pop(); // trailing-newline artifact
      lines = lines.map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
    }
    return { lines, eol, trailingNewline, bytes: buf.length };
  }

  /** Serialize lines back with the file's EOL + trailing-newline state. */
  function serializeLines(lines: string[], eol: string, trailingNewline: boolean): string {
    if (lines.length === 0) return "";
    return lines.join(eol) + (trailingNewline ? eol : "");
  }

  /**
   * Atomic write: temp file in the same directory + rename. Preserves the
   * existing file's permission bits (mode & 0o777 — setuid/setgid bits are
   * deliberately NOT propagated). On any failure the temp file is removed.
   */
  function atomicWrite(abs: string, data: string): void {
    const dir = dirname(abs);
    const tmp = join(dir, `.${basename(abs)}.${process.pid}.${Date.now()}.tmp`);
    let mode: number | undefined;
    try {
      mode = statSync(abs).mode;
    } catch {
      mode = undefined; // new file — default mode applies
    }
    try {
      writeFileSync(tmp, data, "utf8");
      if (mode !== undefined) {
        try {
          chmodSync(tmp, mode & 0o777);
        } catch {
          /* best effort — the write itself still succeeds */
        }
      }
      renameSync(tmp, abs);
    } catch (e) {
      try {
        unlinkSync(tmp);
      } catch {
        /* ignore cleanup failure */
      }
      throw e;
    }
  }

  /**
   * Resolve the search/list bases: an explicit path (file OR directory —
   * grep accepts both; glob only directories), or every usable root.
   */
  function searchBases(args: Record<string, unknown>): { bases: string[]; pathGiven: boolean } {
    const pathArg = strArg(args, "path");
    if (pathArg !== null) {
      const abs = scope(pathArg);
      if (!existsSync(abs)) throw new Error(`No such file or directory: '${abs}'.`);
      return { bases: [abs], pathGiven: true };
    }
    if (roots.length === 0) throw new Error(noRootsMessage());
    const usable = usableRoots(roots);
    if (usable.length === 0) throw new Error(noUsableRootsMessage(roots));
    return { bases: usable.map((r) => r.canonical), pathGiven: false };
  }

  // ── Operations ──────────────────────────────────────────────────────────

  function opReadFile(args: Record<string, unknown>): string {
    const path = strArg(args, "path");
    if (path === null) throw new Error("Missing required argument 'path'.");
    const abs = scope(path);
    if (!existsSync(abs)) throw new Error(`No such file or directory: '${abs}'.`);
    const { lines, bytes } = readTextFileChecked(abs);
    const total = lines.length;
    const header = `[file: ${abs} — ${total} lines, ${humanBytes(bytes)}]`;
    if (total === 0) return `${header}\n[file is empty]`;

    let start = intArg(args, "startLine") ?? 1;
    let end = intArg(args, "endLine") ?? Number.MAX_SAFE_INTEGER;
    if (start < 1) throw new Error("startLine must be >= 1.");
    if (end < start) throw new Error("endLine must be >= startLine.");
    if (start > total) {
      throw new Error(`startLine ${start} is beyond the end of the file (${total} lines).`);
    }
    // The per-call line cap bounds EVERY read, chunked or not.
    if (end - start + 1 > config.maxReadLines) {
      end = start + config.maxReadLines - 1;
    }
    if (end > total) end = total;

    const width = Math.max(3, String(end).length);
    const outLines: string[] = [];
    if (start > 1 || end < total) {
      const next = end < total ? ` — continue with startLine=${end + 1}` : "";
      outLines.push(`[showing lines ${start}–${end} of ${total}${next}]`);
    }
    for (let n = start; n <= end; n++) {
      outLines.push(`${String(n).padStart(width)}| ${clipLine(lines[n - 1] ?? "", config.maxLineChars)}`);
    }
    return truncateResult([header, ...outLines].join("\n"), config.maxResultChars);
  }

  function opReadDirectory(args: Record<string, unknown>): string {
    const pathArg = strArg(args, "path");
    let bases: string[];
    if (pathArg !== null) {
      const abs = scope(pathArg);
      if (!existsSync(abs)) throw new Error(`No such directory: '${abs}'.`);
      if (!statSync(abs).isDirectory()) throw new Error(`'${abs}' is not a directory.`);
      bases = [abs];
    } else {
      if (roots.length === 0) throw new Error(noRootsMessage());
      const usable = usableRoots(roots);
      if (usable.length === 0) throw new Error(noUsableRootsMessage(roots));
      bases = usable.map((r) => r.canonical);
    }

    const sections: string[] = [];
    for (const base of bases) {
      const entries = readdirSync(base, { withFileTypes: true });
      type Entry = { name: string; kind: "dir" | "file" | "link"; size?: number };
      const all: Entry[] = [];
      for (const entry of entries) {
        if (entry.isDirectory()) {
          all.push({ name: entry.name, kind: "dir" });
        } else if (entry.isSymbolicLink()) {
          all.push({ name: entry.name, kind: "link" });
        } else if (entry.isFile()) {
          let size: number | undefined;
          try {
            size = statSync(join(base, entry.name)).size;
          } catch {
            /* raced away — render without size */
          }
          all.push({ name: entry.name, kind: "file", size });
        }
        // FIFOs/sockets/etc.: skipped.
      }
      // Directories first, then files, then symlinks; alphabetical in-group.
      const rank = { dir: 0, file: 1, link: 2 } as const;
      all.sort((a, b) => rank[a.kind] - rank[b.kind] || a.name.localeCompare(b.name));

      const shown = all.slice(0, DIR_LISTING_CAP);
      const more = all.length - shown.length;
      const render = (e: Entry): string => {
        if (e.kind === "dir") return `  ${e.name}/`;
        if (e.kind === "link") return `  ${e.name} (symlink)`;
        return `  ${e.name}${e.size !== undefined ? ` (${humanBytes(e.size)})` : ""}`;
      };
      const lines = [
        `[dir: ${base} — ${all.length} ${all.length === 1 ? "entry" : "entries"}]`,
        ...shown.map(render),
      ];
      if (more > 0) lines.push(`… +${more} more`);
      sections.push(lines.join("\n"));
    }
    return truncateResult(sections.join("\n"), config.maxResultChars);
  }

  /**
   * Filesystem metadata for one path. The path arrives already canonical
   * (the roots guard resolves symlinks before scoping), so the symlink
   * branch is belt-and-braces: it reports the link target when a canonical
   * path is nonetheless a link.
   */
  function opStat(args: Record<string, unknown>): string {
    const path = strArg(args, "path");
    if (path === null) throw new Error("Missing required argument 'path'.");
    const abs = scope(path);
    let st;
    try {
      st = lstatSync(abs);
    } catch {
      throw new Error(`No such file or directory: '${abs}'.`);
    }
    const kind = st.isSymbolicLink()
      ? "symlink"
      : st.isDirectory()
        ? "directory"
        : st.isFile()
          ? "file"
          : "other";
    const mode = st.mode & 0o777;
    const lines = [
      `[stat: ${abs}]`,
      `type: ${kind}`,
      `size: ${humanBytes(st.size)} (${st.size} bytes)`,
      `mode: 0o${mode.toString(8).padStart(3, "0")} (${modeString(mode)})`,
      `modified: ${st.mtime.toISOString()}`,
      `accessed: ${st.atime.toISOString()}`,
      `created: ${st.birthtime.toISOString()}`,
    ];
    if (st.isDirectory()) {
      lines.push(`entries: ${readdirSync(abs).length}`);
    }
    if (st.isSymbolicLink()) {
      try {
        lines.splice(2, 0, `points to: ${readlinkSync(abs)}`);
      } catch {
        /* best effort — the link target is informational */
      }
    }
    return truncateResult(lines.join("\n"), config.maxResultChars);
  }

  function opWriteFile(args: Record<string, unknown>): string {
    const path = strArg(args, "path");
    if (path === null) throw new Error("Missing required argument 'path'.");
    const content = args.content;
    if (typeof content !== "string") throw new Error("Missing required argument 'content' (string).");
    const abs = scope(path);
    if (existsSync(abs)) {
      if (!statSync(abs).isFile()) {
        throw new Error(`'${abs}' exists and is not a regular file — refusing to overwrite it.`);
      }
    } else {
      const parent = dirname(abs);
      if (!existsSync(parent) || !statSync(parent).isDirectory()) {
        throw new Error(`Parent directory '${parent}' does not exist — create it with create_directory first.`);
      }
    }
    atomicWrite(abs, content);
    const bytes = Buffer.byteLength(content, "utf8");
    return `Wrote ${abs} (${bytes} bytes, ${countContentLines(content)} lines).`;
  }

  interface NormalizedEdit {
    startLine: number;
    /** may be startLine - 1 (an insertion: empty range before the line) */
    endLine: number;
    newLines: string[];
  }

  function opEditFile(args: Record<string, unknown>): string {
    const path = strArg(args, "path");
    if (path === null) throw new Error("Missing required argument 'path'.");
    const rawEdits = args.edits;
    if (!Array.isArray(rawEdits) || rawEdits.length === 0) {
      throw new Error("Missing required argument 'edits' (non-empty array).");
    }
    const abs = scope(path);
    const file = readTextFileChecked(abs);
    const total = file.lines.length;

    // Normalize + validate every edit against the CURRENT line count.
    const edits: NormalizedEdit[] = [];
    for (let i = 0; i < rawEdits.length; i++) {
      const raw = rawEdits[i];
      if (raw === null || typeof raw !== "object") throw new Error(`edits[${i}]: not an object.`);
      const rec = raw as Record<string, unknown>;
      const startLine = intArg(rec, "startLine");
      if (startLine === null || startLine < 1) {
        throw new Error(`edits[${i}]: 'startLine' must be an integer >= 1.`);
      }
      const endLine = rec.endLine === undefined || rec.endLine === null ? startLine : intArg(rec, "endLine");
      if (endLine === null) throw new Error(`edits[${i}]: 'endLine' must be an integer.`);
      // Valid ranges: endLine = startLine (replace one line), endLine =
      // startLine - 1 (INSERT before line startLine — the empty range), or
      // endLine > startLine (replace a multi-line range). Anything lower is
      // a reversed/nonsensical range; the file-length bounds are checked
      // below.
      if (endLine < startLine - 1) {
        throw new Error(
          `edits[${i}]: endLine (${endLine}) must be >= startLine - 1 (${startLine - 1}): use endLine = startLine to replace line ${startLine}, endLine = startLine - 1 to insert before line ${startLine}, or endLine > startLine to replace a multi-line range.`,
        );
      }
      if (startLine > total + 1) {
        throw new Error(
          `edits[${i}]: startLine ${startLine} is beyond the end of the file (${total} lines; max startLine is ${total + 1}).`,
        );
      }
      if (endLine > total) {
        throw new Error(`edits[${i}]: endLine ${endLine} is beyond the end of the file (${total} lines).`);
      }
      const newText = typeof rec.newText === "string" ? rec.newText : null;
      if (newText === null) throw new Error(`edits[${i}]: 'newText' must be a string.`);
      edits.push({ startLine, endLine, newLines: textToLines(newText) });
    }

    // Overlap validation (ascending order). Ranges must be disjoint; an
    // insertion (endLine = startLine - 1) is compatible with a replacement
    // starting at the same line (it goes BEFORE it), but two insertions at
    // the same point are refused — merge them into one edit.
    const ascending = [...edits].sort((a, b) => a.startLine - b.startLine); // stable
    for (let i = 0; i + 1 < ascending.length; i++) {
      const a = ascending[i] as NormalizedEdit;
      const b = ascending[i + 1] as NormalizedEdit;
      const aInsert = a.endLine === a.startLine - 1;
      const bInsert = b.endLine === b.startLine - 1;
      if (aInsert && bInsert && a.startLine === b.startLine) {
        throw new Error(`Two insertions at line ${a.startLine} — merge them into a single edit.`);
      }
      if (b.startLine <= a.endLine) {
        throw new Error(`edits overlap: lines ${a.startLine}–${a.endLine} and ${b.startLine}–${b.endLine}.`);
      }
    }

    // Apply BOTTOM-UP so earlier edits never shift later edits' line numbers.
    const lines = file.lines.slice();
    for (let i = ascending.length - 1; i >= 0; i--) {
      const edit = ascending[i] as NormalizedEdit;
      const oldLen = edit.endLine - edit.startLine + 1; // 0 for insertions
      lines.splice(edit.startLine - 1, oldLen, ...edit.newLines);
    }
    atomicWrite(abs, serializeLines(lines, file.eol, file.trailingNewline));

    // Verification output: the NEW content of each edited region, numbered
    // by its position in the FINAL file (recomputed via cumulative deltas).
    const regions: string[] = [];
    let offset = 0;
    for (const edit of ascending) {
      const oldLen = edit.endLine - edit.startLine + 1;
      const finalStart = edit.startLine + offset; // 1-based line in the final file
      offset += edit.newLines.length - oldLen;
      if (edit.newLines.length === 0) {
        regions.push(`(deleted lines ${edit.startLine}–${edit.endLine})`);
        continue;
      }
      const shown = edit.newLines.slice(0, EDIT_REGION_DISPLAY_CAP);
      const width = Math.max(3, String(finalStart + shown.length - 1).length);
      for (let j = 0; j < shown.length; j++) {
        regions.push(`${String(finalStart + j).padStart(width)}| ${clipLine(shown[j] as string, config.maxLineChars)}`);
      }
      if (edit.newLines.length > shown.length) {
        regions.push(`… +${edit.newLines.length - shown.length} more lines`);
      }
    }

    const newTotal = lines.length;
    const head =
      `Edited ${abs} (${ascending.length} edit${ascending.length === 1 ? "" : "s"} applied). ` +
      `File now has ${newTotal} lines (was ${total}).`;
    const body = regions.length > 0 ? `New content of edited regions:\n${regions.join("\n")}` : "";
    return truncateResult(body ? `${head}\n${body}` : head, config.maxResultChars);
  }

  /**
   * Append text to a text file (creating it when missing). The appended text
   * follows edit_file's newText convention: a trailing newline is a block
   * terminator, CR endings are stripped, and the file's dominant EOL is
   * re-applied. The result always ends with a trailing newline (a file that
   * lacked one gets the separator it was missing). Existing files go through
   * readTextFileChecked — the same size cap, binary sniff, and directory
   * refusal as read_file — and are written atomically with mode preserved.
   */
  function opAppendFile(args: Record<string, unknown>): string {
    const path = strArg(args, "path");
    if (path === null) throw new Error("Missing required argument 'path'.");
    const content = args.content;
    if (typeof content !== "string") throw new Error("Missing required argument 'content' (string).");
    const abs = scope(path);
    const lineWord = (n: number): string => (n === 1 ? "line" : "lines");
    if (existsSync(abs)) {
      const file = readTextFileChecked(abs);
      if (content.length === 0) {
        return `Appended nothing to ${abs} (empty content — file unchanged).`;
      }
      const appended = textToLines(content);
      const lines = [...file.lines, ...appended];
      const out = serializeLines(lines, file.eol, true);
      atomicWrite(abs, out);
      return (
        `Appended to ${abs} (added ${appended.length} ${lineWord(appended.length)}; ` +
        `file now has ${lines.length} lines, ${humanBytes(Buffer.byteLength(out, "utf8"))}).`
      );
    }
    const parent = dirname(abs);
    if (!existsSync(parent) || !statSync(parent).isDirectory()) {
      throw new Error(`Parent directory '${parent}' does not exist — create it with create_directory first.`);
    }
    const appended = textToLines(content);
    const out = serializeLines(appended, "\n", true);
    atomicWrite(abs, out);
    return (
      `Appended to ${abs} (file did not exist — created; ${appended.length} ${lineWord(appended.length)}, ` +
      `${humanBytes(Buffer.byteLength(out, "utf8"))}).`
    );
  }

  function opCreateDirectory(args: Record<string, unknown>): string {
    const path = strArg(args, "path");
    if (path === null) throw new Error("Missing required argument 'path'.");
    const recursive = boolArg(args, "recursive") ?? true;
    const abs = scope(path);
    if (existsSync(abs)) {
      if (statSync(abs).isDirectory()) return `Directory already exists: ${abs}.`;
      throw new Error(`'${abs}' exists and is not a directory.`);
    }
    if (!recursive) {
      const parent = dirname(abs);
      if (!existsSync(parent) || !statSync(parent).isDirectory()) {
        throw new Error(`Parent directory '${parent}' does not exist (recursive=false).`);
      }
      mkdirSync(abs);
    } else {
      mkdirSync(abs, { recursive: true });
    }
    return `Created ${abs}.`;
  }

  /**
   * Rename or move (the same rename syscall) a file, directory, or symlink.
   * Never overwrites: the destination must not exist. Both paths go through
   * the roots guard, so a move can neither read from nor write to outside
   * the roots. An allowed root itself is refused (moving it would break the
   * boundary configuration), and a directory cannot move into itself.
   */
  function opMove(args: Record<string, unknown>): string {
    const path = strArg(args, "path");
    if (path === null) throw new Error("Missing required argument 'path'.");
    const newPath = strArg(args, "newPath");
    if (newPath === null) throw new Error("Missing required argument 'newPath'.");
    const abs = scope(path);
    const dest = scope(newPath);
    let st;
    try {
      st = lstatSync(abs);
    } catch {
      throw new Error(`No such file or directory: '${abs}'.`);
    }
    for (const root of roots) {
      if (root.canonical === abs) {
        throw new Error(`Refusing to move an allowed root itself (${abs}).`);
      }
    }
    // The destination must NOT exist — move never overwrites. lstat (not
    // existsSync) so a dangling symlink at the destination still counts as
    // existing.
    let destExists = true;
    try {
      lstatSync(dest);
    } catch {
      destExists = false;
    }
    if (destExists) {
      throw new Error(`Destination already exists: '${dest}' — move never overwrites.`);
    }
    const parent = dirname(dest);
    if (!existsSync(parent) || !statSync(parent).isDirectory()) {
      throw new Error(
        `Destination parent directory '${parent}' does not exist — create it with create_directory first.`,
      );
    }
    if (st.isDirectory() && (dest === abs || dest.startsWith(abs.endsWith(sep) ? abs : abs + sep))) {
      throw new Error(`Refusing to move '${abs}' into itself (the destination is inside it).`);
    }
    try {
      renameSync(abs, dest);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EXDEV") {
        throw new Error(
          `Cross-device move refused (${abs} -> ${dest}): source and destination are on different ` +
            "volumes. Move within one root, or copy the file and delete the original in two steps.",
        );
      }
      throw e;
    }
    const kind = st.isDirectory() ? "directory" : st.isSymbolicLink() ? "symlink" : "file";
    return `Moved ${kind} ${abs} -> ${dest}.`;
  }

  function opDeleteFile(args: Record<string, unknown>): string {
    const path = strArg(args, "path");
    if (path === null) throw new Error("Missing required argument 'path'.");
    const abs = scope(path);
    if (!existsSync(abs)) throw new Error(`No such file or directory: '${abs}'.`);
    if (statSync(abs).isDirectory()) {
      throw new Error(`'${abs}' is a directory — use delete_directory.`);
    }
    unlinkSync(abs);
    return `Deleted file ${abs}.`;
  }

  /**
   * Recursive delete. Symlinked entries are removed AS LINKS (never
   * followed), so a recursive delete can neither escape the roots nor
   * follow a symlinked directory out of them. Returns the number of
   * entries removed INSIDE `abs` (excluding `abs` itself).
   */
  function removeDirRecursive(abs: string): number {
    let removed = 0;
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const full = join(abs, entry.name);
      if (entry.isDirectory()) {
        removed += removeDirRecursive(full);
      } else {
        // Files AND symlinks (a symlink-to-directory reports as a link).
        unlinkSync(full);
      }
      removed += 1;
    }
    rmdirSync(abs);
    return removed;
  }

  function opDeleteDirectory(args: Record<string, unknown>): string {
    const path = strArg(args, "path");
    if (path === null) throw new Error("Missing required argument 'path'.");
    const abs = scope(path);
    for (const root of roots) {
      if (root.canonical === abs) {
        throw new Error(`Refusing to delete an allowed root itself (${abs}).`);
      }
    }
    if (!existsSync(abs)) throw new Error(`No such directory: '${abs}'.`);
    if (!statSync(abs).isDirectory()) {
      throw new Error(`'${abs}' is not a directory — use delete_file.`);
    }
    const recursive = boolArg(args, "recursive") ?? false;
    const entries = readdirSync(abs);
    if (entries.length > 0 && !recursive) {
      throw new Error(
        `Directory is not empty (${entries.length} entries). Pass recursive=true to delete it and everything inside — this cannot be undone.`,
      );
    }
    if (recursive) {
      const removed = removeDirRecursive(abs);
      return `Deleted directory ${abs} (${removed} entries removed recursively).`;
    }
    rmdirSync(abs);
    return `Deleted directory ${abs} (empty).`;
  }

  function opGrep(args: Record<string, unknown>): string {
    const pattern = strArg(args, "pattern");
    if (pattern === null) throw new Error("Missing required argument 'pattern'.");
    let re: RegExp;
    try {
      re = new RegExp(pattern, boolArg(args, "ignoreCase") === true ? "i" : "");
    } catch (e) {
      throw new Error(
        `Invalid regular expression '${pattern}': ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    const include = strArg(args, "include"); // optional glob filter
    const includeRe = include !== null ? globToRegex(include) : null;
    const includeBasename = include !== null && !include.includes("/");

    const { bases, pathGiven } = searchBases(args);
    const sectionsOut: string[] = [];
    let totalMatches = 0;
    let truncated = false;
    let skippedBinary = 0;
    let skippedLarge = 0;

    for (const base of bases) {
      // A base may be a directory (walk it) or a single file (grep just it).
      const isBaseDir = statSync(base).isDirectory();
      const files = isBaseDir ? collectFiles(base, ignored).files : [base];
      const fileLines: string[] = [];
      let baseMatches = 0;
      for (const file of files) {
        if (truncated) break;
        let st;
        try {
          st = statSync(file);
        } catch {
          continue;
        }
        if (st.size > config.maxFileSizeBytes) {
          skippedLarge++;
          continue;
        }
        let buf;
        try {
          buf = readFileSync(file);
        } catch {
          continue;
        }
        if (looksBinary(buf)) {
          skippedBinary++;
          continue;
        }
        // An explicitly-addressed single file is reported by its NAME (a
        // directory walk reports paths relative to the base).
        const rel = isBaseDir ? relative(base, file) : basename(file);
        if (includeRe !== null) {
          const target = includeBasename ? basename(rel) : rel;
          if (!includeRe.test(target)) continue;
        }
        const lines = buf.toString("utf8").split("\n");
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i] as string;
          if (!re.test(line)) continue;
          const content = clipLine(line.endsWith("\r") ? line.slice(0, -1) : line, config.maxLineChars);
          fileLines.push(`${rel}:${i + 1}: ${content}`);
          baseMatches++;
          totalMatches++;
          if (totalMatches >= config.maxSearchResults) {
            truncated = true;
            break;
          }
        }
      }
      if (bases.length > 1 || pathGiven) sectionsOut.push(`[in ${base}]`);
      if (fileLines.length === 0) sectionsOut.push("[no matches]");
      else sectionsOut.push(...fileLines);
      if (truncated) break;
    }

    const footer = truncated
      ? `[truncated: showing the first ${config.maxSearchResults} matches — narrow the pattern or the path for more]`
      : "";
    const skipNote =
      skippedBinary + skippedLarge > 0
        ? `[skipped: ${skippedBinary} binary, ${skippedLarge} oversized file(s)]`
        : "";
    return truncateResult(
      [sectionsOut.join("\n"), skipNote, footer].filter((s) => s.length > 0).join("\n"),
      config.maxResultChars,
    );
  }

  function opGlob(args: Record<string, unknown>): string {
    const pattern = strArg(args, "pattern");
    if (pattern === null) throw new Error("Missing required argument 'pattern'.");
    let re: RegExp;
    try {
      re = globToRegex(pattern);
    } catch (e) {
      throw new Error(`Invalid glob pattern '${pattern}': ${e instanceof Error ? e.message : String(e)}`);
    }
    // A pattern WITHOUT "/" matches the file's NAME at any depth; a pattern
    // WITH "/" matches the path RELATIVE to the search base (gitignore-style
    // semantics — the friendly reading for both "*.swift" and "src/*.ts").
    const byBasename = !pattern.includes("/");
    const { bases, pathGiven } = searchBases(args);
    const sectionsOut: string[] = [];
    let totalMatches = 0;
    let truncated = false;

    for (const base of bases) {
      if (!statSync(base).isDirectory()) {
        throw new Error(`'${base}' is not a directory — glob searches directories.`);
      }
      const { files, truncated: walkTruncated } = collectFiles(base, ignored);
      const matches: string[] = [];
      for (const file of files) {
        const rel = relative(base, file);
        const target = byBasename ? basename(rel) : rel;
        if (re.test(target)) matches.push(rel);
        if (matches.length >= config.maxSearchResults) {
          truncated = true;
          break;
        }
      }
      if (bases.length > 1 || pathGiven) sectionsOut.push(`[in ${base}]`);
      if (matches.length === 0) sectionsOut.push("[no matches]");
      else sectionsOut.push(...matches);
      if (walkTruncated && matches.length === 0) {
        sectionsOut.push("[note: the directory walk hit its file cap — results may be incomplete]");
      }
      if (truncated) break;
    }

    const footer = truncated
      ? `[truncated: showing the first ${config.maxSearchResults} matches — narrow the pattern or the path for more]`
      : "";
    return truncateResult(
      [sectionsOut.join("\n"), footer].filter((s) => s.length > 0).join("\n"),
      config.maxResultChars,
    );
  }

  function opListAllowedDirectories(): string {
    if (roots.length === 0) return noRootsMessage();
    const lines = [
      "Allowed roots (the accessible boundary — every path-bearing tool is scoped to these):",
      ...roots.map((r) => {
        let line = `* ${r.raw}`;
        if (r.canonical !== r.raw) line += ` -> ${r.canonical}`;
        if (!r.exists || !r.isDirectory) line += "  (MISSING or not a directory — unusable until fixed)";
        return line;
      }),
      "Paths may be absolute or relative to a root; relative paths resolve against each root (the first existing match wins).",
    ];
    return lines.join("\n");
  }

  // ── Dispatch ────────────────────────────────────────────────────────────

  function dispatch(handler: FsHandler, args: Record<string, unknown>): string {
    switch (handler) {
      case "read_file":
        return opReadFile(args);
      case "read_directory":
        return opReadDirectory(args);
      case "stat":
        return opStat(args);
      case "write_file":
        return opWriteFile(args);
      case "edit_file":
        return opEditFile(args);
      case "append_file":
        return opAppendFile(args);
      case "create_directory":
        return opCreateDirectory(args);
      case "move":
        return opMove(args);
      case "delete_file":
        return opDeleteFile(args);
      case "delete_directory":
        return opDeleteDirectory(args);
      case "grep":
        return opGrep(args);
      case "glob":
        return opGlob(args);
      case "list_allowed_directories":
        return opListAllowedDirectories();
      default: {
        const _exhaustive: never = handler;
        throw new Error(`Unknown handler: ${String(_exhaustive)}`);
      }
    }
  }

  async function run(
    handler: FsHandler,
    args: Record<string, unknown>,
    ctx: { status?: (s: string) => void } = {},
  ): Promise<string> {
    const t0 = Date.now();
    try {
      const out = dispatch(handler, args);
      const result = truncateResult(out, config.maxResultChars);
      ctx.status?.(`Done in ${Date.now() - t0} ms (${result.length} chars).`);
      return result;
    } catch (e) {
      ctx.status?.(`Failed after ${Date.now() - t0} ms.`);
      return `Error: ${e instanceof PathError ? e.message : friendlyError(e)}`;
    }
  }

  return { roots, run };
}