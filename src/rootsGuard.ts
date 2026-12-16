import { existsSync, lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

/**
 * Filesystem scoping for path-bearing tool arguments — the security core of
 * fs-access.
 *
 * Strategy (same guarantees as the zexigh/filesystem plugin, reimplemented
 * from scratch — do not copy its code, it is PolyForm-Noncommercial):
 *   1. the configured allowed roots are canonicalised once per engine
 *      (realpath — symlinks resolved, case normalised on case-insensitive
 *      volumes); roots that do not exist (or are not directories) are
 *      recorded and reported, but never usable
 *   2. absolute paths are canonicalised as-is; relative paths resolve
 *      against EACH root in order (the first candidate that EXISTS on disk
 *      wins; if none exists, the first in-root candidate is kept so
 *      not-yet-created paths — write_file / create_directory targets —
 *      still resolve, under the FIRST root)
 *   3. canonicalisation is DEEP (see deepCanonical): the deepest existing
 *      ancestor is realpath'd and the not-yet-existing tail is re-joined
 *      lexically; symlink chains (including DANGLING ones) are followed
 *      manually with a hop limit
 *   4. the canonical path is prefix-checked against every usable root
 *
 * Because the check runs on the fully canonical path, '..' traversal,
 * symlink escapes, and dangling-symlink tricks are all refused. This guard
 * is stricter than a plain realpath-and-prefix check: fs operations follow
 * symlinks, so a lexical check on a not-yet-existing path could be escaped
 * via a dangling symlink whose target lies outside the roots — deepCanonical
 * resolves those too, and the prefix check then refuses them.
 *
 * KNOWN LIMITATION (inherent, same class as any realpath-based guard):
 * TOCTOU — the guard validates the path, then the operation opens it; a
 * hostile process that swaps a component for a symlink in between would not
 * be caught. Accepted: the threat model is a local model, not a remote
 * attacker, and the roots are the user's own directories.
 */

export class PathError extends Error {}

/** Symlink chains longer than this are treated as loops and refused. */
const MAX_SYMLINK_HOPS = 40;
/** Path depth beyond this is refused (defensive; real paths are ~tens). */
const MAX_DEPTH = 512;

function deepCanonicalRec(p: string, hops: number, depth: number): string {
  if (depth > MAX_DEPTH) {
    throw new PathError(`Path is too deep to canonicalize safely: ${p}`);
  }
  let st;
  try {
    st = lstatSync(p);
  } catch {
    // The path itself does not exist — climb to the deepest existing
    // ancestor and re-join the missing tail lexically. Nothing in the tail
    // can be a symlink (it does not exist), so the joined result is exact.
    const parent = dirname(p);
    if (parent === p) return p; // filesystem root — always exists
    return join(deepCanonicalRec(parent, hops, depth + 1), basename(p));
  }
  if (st.isSymbolicLink()) {
    if (hops >= MAX_SYMLINK_HOPS) {
      throw new PathError(`Refusing to resolve '${p}': too many symlink hops (loop?).`);
    }
    const target = readlinkSync(p);
    return deepCanonicalRec(resolve(dirname(p), target), hops + 1, depth + 1);
  }
  // Exists and is not a symlink: realpath resolves symlinked ANCESTOR
  // components and normalises case on case-insensitive volumes.
  return realpathSync(p);
}

/**
 * Fully canonical path: every symlink component resolved (including
 * dangling ones), case-normalised, '..' collapsed. The result is what the
 * prefix check compares against the roots — and, for not-yet-existing
 * paths, exactly where a create/write would land.
 */
export function deepCanonical(p: string): string {
  return deepCanonicalRec(resolve(p), 0, 0);
}

/** A configured allowed root, canonicalised once at engine build time. */
export interface CanonicalRoot {
  /** the raw config entry (trimmed), for reporting */
  raw: string;
  /** canonical (realpath'd) form — or lexical resolution when missing */
  canonical: string;
  /** true when the canonical path exists on disk */
  exists: boolean;
  /** true when the canonical path exists AND is a directory */
  isDirectory: boolean;
}

/**
 * Canonicalise the configured root entries: trim, drop empties, realpath
 * each (falling back to lexical resolution for missing roots, which are
 * then reported as unusable), dedupe by canonical form, order preserved.
 */
export function canonicalizeRoots(rawEntries: string[]): CanonicalRoot[] {
  const out: CanonicalRoot[] = [];
  const seen = new Set<string>();
  for (const entry of rawEntries) {
    const raw = typeof entry === "string" ? entry.trim() : "";
    if (raw.length === 0) continue;
    let canonical: string;
    let exists = false;
    let isDirectory = false;
    try {
      canonical = realpathSync(raw);
      exists = true;
      try {
        isDirectory = statSync(canonical).isDirectory();
      } catch {
        isDirectory = false;
      }
    } catch {
      canonical = resolve(raw); // lexical — recorded, reported as missing
    }
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    out.push({ raw, canonical, exists, isDirectory });
  }
  return out;
}

/** Roots that can actually be used for scoping right now. */
export function usableRoots(roots: CanonicalRoot[]): CanonicalRoot[] {
  return roots.filter((r) => r.exists && r.isDirectory);
}

function isInside(candidate: string, dir: string): boolean {
  return candidate === dir || candidate.startsWith(dir.endsWith(sep) ? dir : dir + sep);
}

export function isInsideAnyRoot(candidate: string, roots: CanonicalRoot[]): boolean {
  return roots.some((r) => isInside(candidate, r.canonical));
}

/**
 * The fail-closed message for "no roots configured" — shared by the guard's
 * refusals and the list_allowed_directories report, so the model always
 * sees the SAME wording and the same remedy.
 */
export function noRootsMessage(): string {
  return (
    "No allowed roots are configured, so every file tool is refused — the accessible " +
    "boundary is the set of allowed roots. Add roots in the plugin settings (\"Allowed " +
    'roots") and retry.'
  );
}

/** The message for "roots configured, but none usable" (missing / not dirs). */
export function noUsableRootsMessage(roots: CanonicalRoot[]): string {
  const listed = roots
    .map((r) => `${r.raw}${r.canonical !== r.raw ? ` -> ${r.canonical}` : ""} (missing or not a directory)`)
    .join(", ");
  return (
    `None of the configured allowed roots are usable directories: ${listed}. ` +
    "Fix the roots in the plugin settings and retry."
  );
}

function outsideRootsError(input: string, roots: CanonicalRoot[]): PathError {
  return new PathError(
    `Path '${input}' resolves outside the allowed roots (${roots.map((r) => r.canonical).join(", ")}). ` +
      `Requests are refused even if they escape via '..' traversal or symlinks.`,
  );
}

/**
 * Returns the canonical absolute path if `input` resolves inside one of the
 * usable (canonical) allowed roots; throws PathError otherwise. Empty
 * roots configuration = fail closed (every call refuses).
 */
export function assertScopedPath(input: string, roots: CanonicalRoot[]): string {
  const trimmed = input.trim();
  if (trimmed.length === 0) throw new PathError("Empty path.");
  if (roots.length === 0) throw new PathError(noRootsMessage());
  const usable = usableRoots(roots);
  if (usable.length === 0) throw new PathError(noUsableRootsMessage(roots));

  if (isAbsolute(trimmed)) {
    const candidate = deepCanonical(trimmed);
    if (isInsideAnyRoot(candidate, usable)) return candidate;
    throw outsideRootsError(input, usable);
  }

  // Relative input: try each root as base in order; the first candidate that
  // EXISTS on disk wins (that disambiguates multiple roots without
  // guessing). If none of the candidates exist, keep the first in-root
  // candidate — so a not-yet-created path still resolves (under the FIRST
  // root) instead of producing a scoping refusal. Every candidate is
  // prefix-checked against every canonical root, so '..' traversal and
  // symlink escapes (including dangling ones) stay refused.
  let firstInside: string | null = null;
  for (const root of usable) {
    const candidate = deepCanonical(resolve(root.canonical, trimmed));
    if (!isInsideAnyRoot(candidate, usable)) continue;
    if (existsSync(candidate)) return candidate;
    if (firstInside === null) firstInside = candidate;
  }

  if (firstInside !== null) return firstInside;
  throw outsideRootsError(input, usable);
}