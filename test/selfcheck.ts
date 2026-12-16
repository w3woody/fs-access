/**
 * Headless structural + behavioral self-check for the fs-access core.
 *
 * This verifies the invariants a refactor can break silently:
 *   - the curated tool list, its names, registration order, and gating
 *     (enforcement by omission: the delete tools are ABSENT when the toggle
 *     is off)
 *   - the parameter schemas (including the chat-F `parameters: {}` fix)
 *   - the parameter schemas — key sets AND types/required-ness (zod type
 *     names, optional-ness, the edits[] item shape), including the chat-F
 *     `parameters: {}` invariant for `list_allowed_directories`
 *   - description shape (single-line, trimmed) and the config interpolation
 *     (every caps-interpolating tool: read_file, grep, glob)
 *   - the roots guard: inside/outside, '..' traversal, symlink escapes
 *     (including DANGLING symlinks), multi-root relative resolution, and
 *     the fail-closed empty-roots behavior
 *   - every engine operation against temp-filesystem fixtures: numbered
 *     chunked reads, multi-chunk paging exhaustiveness, line-range edits
 *     (replace/insert/delete/mixed-multi/bottom-up/overlap-rejected), EOL +
 *     trailing-newline preservation, atomic writes with mode preservation,
    the global result cap, directory ops, stat/append/move ops, grep/glob filters and caps,
 *     search walks never following symlinks, multibyte truncation, and the
 *     boundary report
 *   - the MCP frontend's env-config adapter (pure)
 *
 * It deliberately imports ONLY the client-agnostic core (src/core/*), the
 * pure path-guard module (src/rootsGuard.ts — node builtins only), and the
 * pure MCP env adapter (src/mcp/configEnv.ts) — never @lmstudio/sdk and
 * never the MCP SDK — so it runs anywhere Node runs.
 *
 * NOTE: this package is CommonJS, so there is NO top-level await — the whole
 * check body runs inside an async IIFE (engine.run is async).
 *
 * Run from the plugin root:
 *     npx tsx test/selfcheck.ts
 *
 * Exits 0 if every check passes, 1 otherwise.
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ZodTypeAny } from "zod";
import { TOOL_SPECS, selectTools } from "../src/core/toolSpecs";
import { createFsEngine } from "../src/core/fsEngine";
import { globToRegex } from "../src/core/glob";
import {
  assertScopedPath,
  canonicalizeRoots,
  deepCanonical,
  PathError,
} from "../src/rootsGuard";
import { envFlag, resolveConfigFromEnv } from "../src/mcp/configEnv";
import type { FsHandler, ResolvedConfig, ToggleKey } from "../src/core/types";

// ── Tiny assertion harness (mirrors xcode-readonly's selfcheck) ────────────

let passed = 0;
let failed = 0;

function check(name: string, ok: boolean, detail = ""): void {
  if (ok) {
    passed++;
    console.log(`  ok    ${name}`);
  } else {
    failed++;
    console.log(`  FAIL  ${name}${detail ? `\n          ${detail}` : ""}`);
  }
}

function section(title: string): void {
  console.log(`\n${title}`);
}

/** Order-insensitive deep equality for the plain objects/arrays used here. */
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  if (a !== null && b !== null && typeof a === "object" && typeof b === "object") {
    const ka = Object.keys(a).sort();
    const kb = Object.keys(b).sort();
    if (ka.length !== kb.length || ka.some((k, i) => k !== kb[i])) return false;
    return ka.every((k) => deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
  }
  return false;
}

/**
 * Unwrap ZodOptional wrappers and report the underlying schema's type name
 * ("ZodString", "ZodNumber?", …) — the type + required-ness the model sees,
 * which the key-name check cannot see.
 */
function schemaKind(schema: ZodTypeAny): string {
  let s: ZodTypeAny = schema;
  let optional = false;
  while ((s._def.typeName as string) === "ZodOptional") {
    optional = true;
    s = (s._def as { innerType: ZodTypeAny }).innerType;
  }
  return optional ? `${s._def.typeName}?` : (s._def.typeName as string);
}

// ── Expected structural invariants ─────────────────────────────────────────

const EXPECTED_ORDER = [
  "read_file",
  "read_directory",
  "stat",
  "write_file",
  "edit_file",
  "append_file",
  "create_directory",
  "move",
  "delete_file",
  "delete_directory",
  "grep",
  "glob",
  "list_allowed_directories",
];

const EXPECTED_GATED: Record<string, ToggleKey | undefined> = {
  read_file: undefined,
  read_directory: undefined,
  stat: undefined,
  write_file: undefined,
  edit_file: undefined,
  append_file: undefined,
  create_directory: undefined,
  move: undefined,
  delete_file: "enableDelete",
  delete_directory: "enableDelete",
  grep: undefined,
  glob: undefined,
  list_allowed_directories: undefined,
};

const EXPECTED_PARAM_KEYS: Record<string, string[]> = {
  read_file: ["path", "startLine", "endLine"],
  read_directory: ["path"],
  stat: ["path"],
  write_file: ["path", "content"],
  edit_file: ["path", "edits"],
  append_file: ["path", "content"],
  create_directory: ["path", "recursive"],
  move: ["path", "newPath"],
  delete_file: ["path"],
  delete_directory: ["path", "recursive"],
  grep: ["pattern", "path", "ignoreCase", "include"],
  glob: ["pattern", "path"],
  list_allowed_directories: [],
};

const EXPECTED_DESCRIPTION_PHRASES: Record<string, string> = {
  read_file: "Read a text file from the allowed roots",
  read_directory: "List the entries of a directory",
  stat: "Report filesystem metadata",
  write_file: "Create or overwrite a text file",
  edit_file: "Edit specific line ranges",
  append_file: "Append text to the END of a text file",
  create_directory: "Create a directory",
  move: "Rename or move a file or directory",
  delete_file: "Delete a file",
  delete_directory: "Delete a directory",
  grep: "Search file contents",
  glob: "Find files whose paths match a glob pattern",
  list_allowed_directories: "List the allowed roots",
};

function makeConfig(overrides: Partial<ResolvedConfig> = {}): ResolvedConfig {
  return {
    allowedRoots: [],
    maxReadLines: 400,
    maxResultChars: 100_000, // generous for tests; cap tests override
    maxLineChars: 500,
    maxFileSizeBytes: 10 * 1024 * 1024,
    maxSearchResults: 100,
    ignoredDirectories: ["node_modules", ".git", "dist", "build"],
    enableDelete: false,
    ...overrides,
  };
}

// ── The check body (async: engine.run returns promises) ────────────────────

(async () => {
  // ── Checks: tool table ─────────────────────────────────────────────────

  section("Tool list & order");
  check("exactly 13 tools", TOOL_SPECS.length === 13, `got ${TOOL_SPECS.length}`);
  const actualOrder = TOOL_SPECS.map((t) => t.name);
  check(
    "names in expected registration order",
    deepEqual(actualOrder, EXPECTED_ORDER),
    `got [${actualOrder.join(", ")}]`,
  );

  section("Enforcement by omission (gating)");
  for (const spec of TOOL_SPECS) {
    const expected = EXPECTED_GATED[spec.name];
    check(
      `${spec.name} -> ${expected === undefined ? "core (no gate)" : `gated by ${expected}`}`,
      spec.gatedBy === expected,
      `got gatedBy=${String(spec.gatedBy)}`,
    );
  }
  check(
    "every spec's handler matches its name",
    TOOL_SPECS.every((spec) => spec.handler === (spec.name as FsHandler)),
  );

  section("selectTools");
  const defaultTools = selectTools(makeConfig());
  check(
    "delete toggle off -> 11 tools (delete tools ABSENT)",
    defaultTools.length === 11 && !defaultTools.some((t) => t.name.startsWith("delete_")),
    `got [${defaultTools.map((t) => t.name).join(", ")}]`,
  );
  const deleteOn = selectTools(makeConfig({ enableDelete: true }));
  check(
    "delete toggle on -> all 13",
    deepEqual(deleteOn.map((t) => t.name), EXPECTED_ORDER),
    `got ${deleteOn.length} tools`,
  );

  section("Parameter schemas (chat-F: arg-less tools must be {})");
  for (const spec of TOOL_SPECS) {
    const expected = [...(EXPECTED_PARAM_KEYS[spec.name] as string[])].sort();
    const actual = Object.keys(spec.parameters).sort();
    check(
      `${spec.name} params [${expected.join(", ") || "(none)"}]`,
      deepEqual(actual, expected),
      `got [${actual.join(", ")}]`,
    );
  }

  section("Parameter schema types (the model-facing contract, not just key names)");
  const EXPECTED_PARAM_TYPES: Record<string, Record<string, string>> = {
    read_file: { path: "ZodString", startLine: "ZodNumber?", endLine: "ZodNumber?" },
    read_directory: { path: "ZodString?" },
    stat: { path: "ZodString" },
    write_file: { path: "ZodString", content: "ZodString" },
    edit_file: { path: "ZodString", edits: "ZodArray" },
    append_file: { path: "ZodString", content: "ZodString" },
    create_directory: { path: "ZodString", recursive: "ZodBoolean?" },
    move: { path: "ZodString", newPath: "ZodString" },
    delete_file: { path: "ZodString" },
    delete_directory: { path: "ZodString", recursive: "ZodBoolean?" },
    grep: { pattern: "ZodString", path: "ZodString?", ignoreCase: "ZodBoolean?", include: "ZodString?" },
    glob: { pattern: "ZodString", path: "ZodString?" },
    list_allowed_directories: {},
  };
  for (const spec of TOOL_SPECS) {
    const expectedTypes = EXPECTED_PARAM_TYPES[spec.name] as Record<string, string>;
    for (const [param, expected] of Object.entries(expectedTypes)) {
      const actual = schemaKind(spec.parameters[param] as ZodTypeAny);
      check(`${spec.name}.${param} -> ${expected}`, actual === expected, `got ${actual}`);
    }
  }
  {
    // edit_file's array element shape — the edits[] object contract.
    const editSpec = TOOL_SPECS.find((t) => t.name === "edit_file")!;
    const item = (editSpec.parameters["edits"] as unknown as { _def: { type: ZodTypeAny } })._def.type;
    const shape = (item as unknown as { shape: Record<string, ZodTypeAny> }).shape;
    check(
      "edit_file edits[] items: {startLine: ZodNumber, endLine: ZodNumber?, newText: ZodString}",
      deepEqual(Object.keys(shape).sort(), ["endLine", "newText", "startLine"]) &&
        schemaKind(shape["startLine"] as ZodTypeAny) === "ZodNumber" &&
        schemaKind(shape["endLine"] as ZodTypeAny) === "ZodNumber?" &&
        schemaKind(shape["newText"] as ZodTypeAny) === "ZodString",
    );
  }

  section("Descriptions");
  const defaultConfig = makeConfig();
  for (const spec of TOOL_SPECS) {
    const desc = spec.description(defaultConfig);
    check(`${spec.name} single-line`, !desc.includes("\n"));
    check(`${spec.name} trimmed`, desc === desc.trim());
    const phrase = EXPECTED_DESCRIPTION_PHRASES[spec.name];
    check(`${spec.name} contains key phrase`, desc.includes(phrase), `missing "${phrase}"`);
  }
  const readSpec = TOOL_SPECS.find((t) => t.name === "read_file")!;
  check(
    "read_file interpolates the configured caps",
    readSpec
      .description(makeConfig({ maxReadLines: 500, maxResultChars: 9000, maxLineChars: 300 }))
      .includes("500 lines / 9000 chars") &&
      readSpec.description(makeConfig({ maxLineChars: 300 })).includes("300 chars"),
  );
  const grepSpec = TOOL_SPECS.find((t) => t.name === "grep")!;
  check(
    "grep interpolates the configured search cap",
    grepSpec.description(makeConfig({ maxSearchResults: 42 })).includes("capped at 42 per call"),
  );
  const globSpec = TOOL_SPECS.find((t) => t.name === "glob")!;
  check(
    "glob interpolates the configured search cap",
    globSpec.description(makeConfig({ maxSearchResults: 7 })).includes("Results capped (7 per call)"),
  );

  // ── Checks: glob compiler ──────────────────────────────────────────────

  section("glob compiler");
  const globCases: Array<[string, string, boolean]> = [
    ["**/*.swift", "src/a.swift", true],
    ["**/*.swift", "a.swift", true], // **/ matches ZERO directories
    ["**/*.swift", "src/deep/a.swift", true],
    ["**/*.swift", "src/a.ts", false],
    ["*.swift", "a.swift", true],
    ["*.swift", "src/a.swift", false], // * never crosses a separator
    ["src/*.ts", "src/a.ts", true],
    ["src/*.ts", "src/sub/a.ts", false],
    ["file?.txt", "file1.txt", true],
    ["file?.txt", "file12.txt", false],
    ["[ab].txt", "a.txt", true],
    ["[ab].txt", "c.txt", false],
    ["[!ab].txt", "c.txt", true],
    ["[!ab].txt", "a.txt", false],
    ["{a,b}/*.md", "b/x.md", true],
    ["{a,b}/*.md", "c/x.md", false],
    ["a.txt", "a.txt", true],
    ["a.txt", "axtxt", false], // dots are literal
    ["a.txt", "xa.txt", false], // full-match anchored
    ["**", "anything/at/all.txt", true],
    ["src/**", "src/a/b", true],
    ["src/**", "other/a", false],
  ];
  for (const [pattern, target, expected] of globCases) {
    check(
      `glob ${JSON.stringify(pattern)} ~ ${JSON.stringify(target)} = ${expected}`,
      globToRegex(pattern).test(target) === expected,
    );
  }

  // ── Fixtures ───────────────────────────────────────────────────────────

  const tmpBase = realpathSync(mkdtempSync(join(tmpdir(), "fs-access-selfcheck-")));

  try {
    // ── Checks: roots guard ──────────────────────────────────────────────
    section("roots guard");

    const guardRoot = join(tmpBase, "guard");
    const rootA = join(guardRoot, "alpha");
    const rootB = join(guardRoot, "beta");
    mkdirSync(rootA, { recursive: true });
    mkdirSync(rootB, { recursive: true });
    mkdirSync(join(guardRoot, "elsewhere"), { recursive: true });
    writeFileSync(join(rootA, "file.txt"), "alpha\n");
    writeFileSync(join(rootB, "file.txt"), "beta\n");
    writeFileSync(join(guardRoot, "outside.txt"), "outside\n");
    // Symlinks: file escape, dir escape, cross-root (allowed), dangling, chain.
    symlinkSync(join(guardRoot, "outside.txt"), join(rootA, "link-out"));
    symlinkSync(join(guardRoot, "elsewhere"), join(rootA, "dirlink"));
    symlinkSync(join(rootB, "file.txt"), join(rootA, "link-in"));
    symlinkSync(join(guardRoot, "missing-target"), join(rootA, "dangle"));
    symlinkSync(join(rootA, "link-in"), join(rootA, "chain")); // chain -> link-in -> rootB/file.txt

    const roots = canonicalizeRoots([rootA, rootB]);
    check(
      "canonicalizeRoots: both roots exist as directories",
      roots.length === 2 && roots.every((r) => r.exists && r.isDirectory),
    );

    const tryScoped = (input: string, rs: ReturnType<typeof canonicalizeRoots> = roots): string => {
      try {
        return assertScopedPath(input, rs);
      } catch (e) {
        const kind = e instanceof PathError ? "PathError" : e instanceof Error ? e.name : typeof e;
        return `THREW ${kind}: ${e instanceof Error ? e.message : String(e)}`;
      }
    };

    check(
      "absolute path inside -> canonical path returned",
      tryScoped(join(rootA, "file.txt")) === join(rootA, "file.txt"),
      `got "${tryScoped(join(rootA, "file.txt"))}"`,
    );
    const absOutside = tryScoped(join(guardRoot, "outside.txt"));
    check(
      "absolute path outside -> PathError",
      absOutside.startsWith("THREW PathError:") && absOutside.includes("resolves outside the allowed roots"),
      `got "${absOutside}"`,
    );
    const traversal = tryScoped("../outside.txt");
    check(
      "traversal out of every root -> PathError",
      traversal.startsWith("THREW PathError:"),
      `got "${traversal}"`,
    );
    const symlinkOut = tryScoped(join(rootA, "link-out"));
    check(
      "file symlink escaping the roots -> PathError",
      symlinkOut.startsWith("THREW PathError:") && symlinkOut.includes("resolves outside the allowed roots"),
      `got "${symlinkOut}"`,
    );
    const dirLinkOut = tryScoped(join(rootA, "dirlink"));
    check(
      "directory symlink escaping the roots -> PathError",
      dirLinkOut.startsWith("THREW PathError:"),
      `got "${dirLinkOut}"`,
    );
    check(
      "symlink into ANOTHER allowed root -> allowed (canonical target)",
      tryScoped(join(rootA, "link-in")) === join(rootB, "file.txt"),
      `got "${tryScoped(join(rootA, "link-in"))}"`,
    );
    const dangling = tryScoped(join(rootA, "dangle"));
    check(
      "dangling symlink whose target is outside -> PathError",
      dangling.startsWith("THREW PathError:"),
      `got "${dangling}"`,
    );
    check(
      "symlink chain resolves through links",
      deepCanonical(join(rootA, "chain")) === join(rootB, "file.txt"),
      `got "${deepCanonical(join(rootA, "chain"))}"`,
    );
    check(
      "relative path resolves against the FIRST root that has it",
      tryScoped("file.txt") === join(rootA, "file.txt") &&
        tryScoped("file.txt", canonicalizeRoots([rootB, rootA])) === join(rootB, "file.txt"),
    );
    check(
      "relative not-yet-existing path -> first root's candidate (create targets resolve)",
      tryScoped("new/deep/file.txt") === join(rootA, "new/deep/file.txt"),
    );
    const noRoots = tryScoped("x", []);
    check(
      "empty roots -> fail closed",
      noRoots.startsWith("THREW PathError:") && noRoots.includes("No allowed roots are configured"),
      `got "${noRoots}"`,
    );
    const missingRoot = canonicalizeRoots([join(guardRoot, "nope")]);
    check("missing root recorded as unusable", missingRoot.length === 1 && !missingRoot[0]!.exists);
    const missingScoped = tryScoped("x", missingRoot);
    check(
      "configured-but-missing roots -> PathError",
      missingScoped.startsWith("THREW PathError:") && missingScoped.includes("None of the configured allowed roots"),
      `got "${missingScoped}"`,
    );

    // ── Engine fixtures ──────────────────────────────────────────────────
    section("engine: read_file");

    const fsRoot = join(tmpBase, "engine");
    mkdirSync(fsRoot, { recursive: true });
    writeFileSync(join(fsRoot, "file1.txt"), "alpha\nbeta\ngamma\n");
    writeFileSync(join(fsRoot, "crlf.txt"), "one\r\ntwo\r\n");
    writeFileSync(join(fsRoot, "notrailing.txt"), "x\ny");
    writeFileSync(join(fsRoot, "empty.txt"), "");
    writeFileSync(join(fsRoot, "longline.txt"), "abcdefghij\n");
    writeFileSync(join(fsRoot, "readme.md"), "# TODO: readme\n");
    writeFileSync(join(fsRoot, "bin.dat"), Buffer.from([0x61, 0x00, 0x62]));
    mkdirSync(join(fsRoot, "node_modules"), { recursive: true });
    writeFileSync(join(fsRoot, "node_modules", "dep.js"), "TODO: dep\n");
    mkdirSync(join(fsRoot, "src"), { recursive: true });
    writeFileSync(join(fsRoot, "src", "app.swift"), "let a = 1\n// TODO: fix\n");

    const engine = createFsEngine(makeConfig({ allowedRoots: [fsRoot] }));
    const run = (handler: FsHandler, args: Record<string, unknown> = {}): Promise<string> =>
      engine.run(handler, args, {});

    {
      const out = await run("read_file", { path: "file1.txt" });
      check(
        "read_file: header reports path + total lines",
        out.includes("[file:") && out.includes("— 3 lines,"),
        out.slice(0, 120),
      );
      check("read_file: numbered lines", out.includes("  1| alpha") && out.includes("  3| gamma"), out.slice(0, 200));
      check(
        "read_file: no paging line for a full small read",
        !out.includes("[showing lines"),
        out.slice(0, 120),
      );
    }
    {
      const out = await run("read_file", { path: "file1.txt", startLine: 2, endLine: 3 });
      check(
        "read_file: explicit range",
        out.includes("  2| beta") && out.includes("  3| gamma") && !out.includes("  1| alpha"),
      );
    }
    {
      const beyond = await run("read_file", { path: "file1.txt", startLine: 99 });
      check(
        "read_file: startLine beyond EOF -> error",
        beyond.startsWith("Error:") && beyond.includes("beyond the end"),
        beyond,
      );
    }
    {
      const reversed = await run("read_file", { path: "file1.txt", startLine: 2, endLine: 1 });
      check(
        "read_file: endLine < startLine -> error",
        reversed.startsWith("Error:") && reversed.includes("endLine must be >= startLine"),
        reversed,
      );
    }
    {
      const out = await run("read_file", { path: "empty.txt" });
      check("read_file: empty file", out.includes("0 lines") && out.includes("[file is empty]"), out);
    }
    {
      const out = await run("read_file", { path: "bin.dat" });
      check("read_file: binary refused", out.startsWith("Error:") && out.includes("binary"), out);
    }
    {
      const out = await run("read_file", { path: "src" });
      check("read_file: directory refused", out.startsWith("Error:") && out.includes("is a directory"), out);
    }
    {
      const out = await run("read_file", { path: "nonexistent.txt" });
      check(
        "read_file: missing file -> Error string (never throws)",
        out.startsWith("Error:") && out.includes("No such file"),
        out,
      );
    }

    // Capped engines: per-call line cap + paging hint.
    const pagingEngine = createFsEngine(makeConfig({ allowedRoots: [fsRoot], maxReadLines: 2 }));
    {
      const out = await pagingEngine.run("read_file", { path: "file1.txt", startLine: 1 }, {});
      check(
        "read_file: chunk capped + continue hint",
        out.includes("[showing lines 1–2 of 3 — continue with startLine=3]") &&
          out.includes("  2| beta") &&
          !out.includes("  3| gamma"),
        out,
      );
      const out2 = await pagingEngine.run("read_file", { path: "file1.txt", startLine: 3 }, {});
      check(
        "read_file: last chunk (no continue hint at EOF)",
        out2.includes("[showing lines 3–3 of 3]") && !out2.includes("continue with"),
        out2,
      );
    }
    {
      // An explicit endLine is still bounded by the per-call line cap.
      const out = await pagingEngine.run("read_file", { path: "file1.txt", startLine: 1, endLine: 3 }, {});
      check(
        "read_file: endLine beyond the cap is clipped + continue hint",
        out.includes("[showing lines 1–2 of 3 — continue with startLine=3]"),
        out,
      );
    }
    {
      const lineCapEngine = createFsEngine(makeConfig({ allowedRoots: [fsRoot], maxLineChars: 5 }));
      const out = await lineCapEngine.run("read_file", { path: "longline.txt" }, {});
      check("read_file: per-line cap with marker", out.includes("abcde… [+5 chars]"), out);
    }
    {
      const sizeEngine = createFsEngine(makeConfig({ allowedRoots: [fsRoot], maxFileSizeBytes: 5 }));
      const out = await sizeEngine.run("read_file", { path: "file1.txt" }, {});
      check("read_file: oversized file refused", out.startsWith("Error:") && out.includes("over the"), out);
    }
    {
      // The global result cap (the shared test config keeps it generous;
      // override it here — no other check exercises this path).
      const resultCapEngine = createFsEngine(makeConfig({ allowedRoots: [fsRoot], maxResultChars: 60 }));
      const out = await resultCapEngine.run("read_file", { path: "file1.txt" }, {});
      check(
        "read_file: global result cap truncates with the settings-name marker",
        out.includes("raise 'Max result characters'"),
        out,
      );
    }

    section("engine: paging exhaustiveness (multi-chunk walk reproduces the file)");
    {
      const pageRoot = join(tmpBase, "paging");
      mkdirSync(pageRoot, { recursive: true });
      const expected = Array.from({ length: 25 }, (_, i) => `line ${i + 1}`);
      writeFileSync(join(pageRoot, "big.txt"), `${expected.join("\n")}\n`);
      const pageEngine = createFsEngine(makeConfig({ allowedRoots: [pageRoot], maxReadLines: 10 }));
      const collected: string[] = [];
      let totalsOk = true;
      let start = 1;
      for (let guard = 0; guard < 100; guard++) {
        const out = await pageEngine.run("read_file", { path: "big.txt", startLine: start }, {});
        const header = out.match(/— (\d+) lines,/);
        if (!header || header[1] !== "25") {
          totalsOk = false;
          break;
        }
        for (const line of out.split("\n")) {
          const m = line.match(/^\s*(\d+)\| (.*)$/);
          if (m) collected.push(`${m[1]}=${m[2]}`);
        }
        const hint = out.match(/continue with startLine=(\d+)/);
        if (!hint) break;
        start = Number(hint[1]);
      }
      // Every collected entry must be line i+1 with exactly the fixture's
      // content — no gaps, no duplicates, no reordering across chunk seams.
      const walked = collected.map((entry, i) => {
        const eq = entry.indexOf("=");
        const n = Number(entry.slice(0, eq));
        const content = entry.slice(eq + 1);
        return n === i + 1 && content === expected[i] ? (content as string) : `MISMATCH(${entry})`;
      });
      check(
        "paging: chunks concatenate to the exact file, in order",
        deepEqual(walked, expected),
        `collected ${collected.length} of 25 lines`,
      );
      check("paging: header total is constant across chunks", totalsOk);
    }

    section("engine: read_directory");
    {
      const out = await run("read_directory", {});
      check("read_directory: no path -> lists the root", out.includes(`[dir: ${fsRoot}`), out.slice(0, 120));
      check(
        "read_directory: entries with types/sizes",
        out.includes("src/") && out.includes("file1.txt ("),
        out,
      );
    }
    {
      const out = await run("read_directory", { path: "src" });
      check("read_directory: explicit path", out.includes("[dir:") && out.includes("app.swift"), out);
    }
    {
      const notDir = await run("read_directory", { path: "file1.txt" });
      check(
        "read_directory: file path -> error",
        notDir.startsWith("Error:") && notDir.includes("not a directory"),
        notDir,
      );
    }

    section("engine: write_file");
    {
      const out = await run("write_file", { path: "written.txt", content: "hello\nworld\n" });
      check(
        "write_file: created",
        out.startsWith("Wrote") && readFileSync(join(fsRoot, "written.txt"), "utf8") === "hello\nworld\n",
        out,
      );
      const out2 = await run("write_file", { path: "written.txt", content: "replaced\n" });
      check(
        "write_file: overwritten",
        out2.startsWith("Wrote") && readFileSync(join(fsRoot, "written.txt"), "utf8") === "replaced\n",
      );
    }
    {
      const out = await run("write_file", { path: "nodir/x.txt", content: "x" });
      check(
        "write_file: missing parent -> error naming create_directory",
        out.startsWith("Error:") && out.includes("create_directory first"),
        out,
      );
    }
    {
      const out = await run("write_file", { path: "src", content: "x" });
      check("write_file: directory target refused", out.startsWith("Error:") && out.includes("not a regular file"), out);
    }
    {
      // Mode preservation (atomic write must not drop the executable bit).
      writeFileSync(join(fsRoot, "script.sh"), "#!/bin/sh\necho hi\n");
      chmodSync(join(fsRoot, "script.sh"), 0o755);
      await run("write_file", { path: "script.sh", content: "#!/bin/sh\necho bye\n" });
      check(
        "write_file: mode preserved across overwrite",
        (statSync(join(fsRoot, "script.sh")).mode & 0o777) === 0o755,
      );
    }
    {
      // A write through an in-root symlink lands on the canonical TARGET
      // (the roots guard resolves links before scoping); the link survives.
      writeFileSync(join(fsRoot, "link-target.txt"), "old\n");
      symlinkSync(join(fsRoot, "link-target.txt"), join(fsRoot, "link-alias.txt"));
      const out = await run("write_file", { path: "link-alias.txt", content: "new\n" });
      check(
        "write_file: in-root symlink resolves to the canonical target",
        out.startsWith("Wrote") &&
          readFileSync(join(fsRoot, "link-target.txt"), "utf8") === "new\n" &&
          existsSync(join(fsRoot, "link-alias.txt")),
        out,
      );
    }

    section("engine: edit_file");
    const editFixture = (name: string, content: string): string => {
      const p = join(fsRoot, name);
      writeFileSync(p, content);
      return p;
    };
    {
      editFixture("edit1.txt", "a\nb\nc\n");
      const out = await run("edit_file", { path: "edit1.txt", edits: [{ startLine: 2, newText: "B" }] });
      check("edit_file: single-line replace", readFileSync(join(fsRoot, "edit1.txt"), "utf8") === "a\nB\nc\n");
      check(
        "edit_file: summary + verification region",
        out.includes("1 edit applied") && out.includes("now has 3 lines (was 3)") && out.includes("  2| B"),
        out,
      );
    }
    {
      editFixture("edit2.txt", "1\n2\n3\n4\n5\n");
      const out = await run("edit_file", {
        path: "edit2.txt",
        edits: [{ startLine: 2, endLine: 4, newText: "x\ny\nz\n" }],
      });
      check(
        "edit_file: range replace (trailing-newline artifact popped)",
        readFileSync(join(fsRoot, "edit2.txt"), "utf8") === "1\nx\ny\nz\n5\n",
      );
      check("edit_file: line count updated", out.includes("now has 5 lines (was 5)"), out);
    }
    {
      editFixture("edit3.txt", "a\nb\n");
      const out = await run("edit_file", {
        path: "edit3.txt",
        edits: [{ startLine: 1, endLine: 0, newText: "first\n" }],
      });
      check("edit_file: insert before line 1", readFileSync(join(fsRoot, "edit3.txt"), "utf8") === "first\na\nb\n");
      check(
        "edit_file: insertion verification numbered at final position",
        out.includes("  1| first"),
        out,
      );
    }
    {
      editFixture("edit4.txt", "a\nb\nc\n");
      const out = await run("edit_file", { path: "edit4.txt", edits: [{ startLine: 2, endLine: 3, newText: "" }] });
      check("edit_file: range delete", readFileSync(join(fsRoot, "edit4.txt"), "utf8") === "a\n");
      check("edit_file: deletion reported", out.includes("(deleted lines 2–3)"), out);
    }
    {
      editFixture("edit5.txt", "1\n2\n3\n4\n5\n");
      await run("edit_file", {
        path: "edit5.txt",
        edits: [
          { startLine: 1, newText: "ONE" },
          { startLine: 3, endLine: 5, newText: "THREE" },
        ],
      });
      check(
        "edit_file: multiple edits apply bottom-up",
        readFileSync(join(fsRoot, "edit5.txt"), "utf8") === "ONE\n2\nTHREE\n",
      );
    }
    {
      // Overlap refusal — ranges must fit INSIDE the file, or the bounds
      // check fires first and this pins the wrong error.
      editFixture("edit6.txt", "a\nb\nc\n");
      const out = await run("edit_file", {
        path: "edit6.txt",
        edits: [
          { startLine: 1, endLine: 2, newText: "x" },
          { startLine: 2, endLine: 3, newText: "y" },
        ],
      });
      check("edit_file: overlapping edits refused", out.startsWith("Error:") && out.includes("overlap"), out);
      check(
        "edit_file: refused edit left the file untouched",
        readFileSync(join(fsRoot, "edit6.txt"), "utf8") === "a\nb\nc\n",
      );
    }
    {
      editFixture("edit7.txt", "a\nb\nc\n");
      const out = await run("edit_file", { path: "edit7.txt", edits: [{ startLine: 99, newText: "x" }] });
      check("edit_file: out-of-range startLine refused", out.startsWith("Error:") && out.includes("beyond the end"), out);
    }
    {
      // Reversed range: endLine below startLine - 1 is nonsense.
      editFixture("edit10.txt", "a\nb\nc\n");
      const out = await run("edit_file", { path: "edit10.txt", edits: [{ startLine: 3, endLine: 1, newText: "x" }] });
      check(
        "edit_file: reversed range (endLine < startLine - 1) refused",
        out.startsWith("Error:") && out.includes("must be >="),
        out,
      );
      check(
        "edit_file: reversed-range edit left the file untouched",
        readFileSync(join(fsRoot, "edit10.txt"), "utf8") === "a\nb\nc\n",
      );
    }
    {
      // Append after the last line: startLine = total + 1 with endLine = total
      // (the empty range AFTER the final line).
      editFixture("edit11.txt", "a\nb\n");
      const out = await run("edit_file", {
        path: "edit11.txt",
        edits: [{ startLine: 3, endLine: 2, newText: "c\n" }],
      });
      check(
        "edit_file: append after the last line",
        readFileSync(join(fsRoot, "edit11.txt"), "utf8") === "a\nb\nc\n",
        out,
      );
    }
    {
      editFixture("edit8.txt", "a\nb\n");
      const out = await run("edit_file", {
        path: "edit8.txt",
        edits: [
          { startLine: 2, endLine: 1, newText: "p" },
          { startLine: 2, endLine: 1, newText: "q" },
        ],
      });
      check(
        "edit_file: two insertions at the same point refused",
        out.startsWith("Error:") && out.includes("Two insertions"),
        out,
      );
    }
    {
      const p = editFixture("crlf-edit.txt", "one\r\ntwo\r\n");
      await run("edit_file", { path: "crlf-edit.txt", edits: [{ startLine: 2, newText: "TWO" }] });
      check("edit_file: CRLF endings preserved", readFileSync(p).toString("utf8") === "one\r\nTWO\r\n");
    }
    {
      const p = editFixture("notrailing-edit.txt", "x\ny");
      await run("edit_file", { path: "notrailing-edit.txt", edits: [{ startLine: 1, newText: "X" }] });
      check("edit_file: missing trailing newline preserved", readFileSync(p).toString("utf8") === "X\ny");
    }
    {
      editFixture("edit9.txt", "a\n");
      await run("edit_file", { path: "edit9.txt", edits: [{ startLine: 1, newText: "B\n" }] });
      check(
        "edit_file: newText trailing newline is a terminator, not a line",
        readFileSync(join(fsRoot, "edit9.txt"), "utf8") === "B\n",
      );
    }
    {
      // Mid-file insertion: verification numbers at the FINAL position.
      editFixture("edit12.txt", "1\n2\n3\n4\n5\n");
      const out = await run("edit_file", {
        path: "edit12.txt",
        edits: [{ startLine: 3, endLine: 2, newText: "x\ny\n" }],
      });
      check(
        "edit_file: mid-file insertion",
        readFileSync(join(fsRoot, "edit12.txt"), "utf8") === "1\n2\nx\ny\n3\n4\n5\n",
      );
      check(
        "edit_file: insertion verified at final line numbers",
        out.includes("  3| x") && out.includes("  4| y"),
        out,
      );
    }
    {
      // Mixed multi-edit in one call: insertion + replace + delete, given in
      // arbitrary (here: descending) order.
      editFixture("edit13.txt", "1\n2\n3\n4\n5\n");
      const out = await run("edit_file", {
        path: "edit13.txt",
        edits: [
          { startLine: 5, endLine: 5, newText: "" }, // delete line 5
          { startLine: 4, newText: "D" }, // replace line 4
          { startLine: 2, endLine: 1, newText: "A" }, // insert before line 2
        ],
      });
      check(
        "edit_file: mixed insert+replace+delete in one call",
        readFileSync(join(fsRoot, "edit13.txt"), "utf8") === "1\nA\n2\n3\nD\n",
        out,
      );
      check(
        "edit_file: mixed call reports the edit count + new total",
        out.includes("3 edits applied") && out.includes("now has 5 lines (was 5)"),
        out,
      );
    }
    {
      // Whole-file range replace.
      editFixture("edit14.txt", "a\nb\nc\n");
      await run("edit_file", { path: "edit14.txt", edits: [{ startLine: 1, endLine: 3, newText: "z\n" }] });
      check(
        "edit_file: whole-file range replace",
        readFileSync(join(fsRoot, "edit14.txt"), "utf8") === "z\n",
      );
    }
    {
      // endLine beyond EOF is refused (startLine beyond EOF is pinned above).
      editFixture("edit15.txt", "a\nb\n");
      const out = await run("edit_file", { path: "edit15.txt", edits: [{ startLine: 1, endLine: 99, newText: "x" }] });
      check(
        "edit_file: endLine beyond EOF refused",
        out.startsWith("Error:") && out.includes("endLine 99 is beyond the end"),
        out,
      );
    }
    {
      // Single-line replace with empty newText deletes that line.
      editFixture("edit16.txt", "a\nb\nc\n");
      const out = await run("edit_file", { path: "edit16.txt", edits: [{ startLine: 2, newText: "" }] });
      check(
        "edit_file: single-line empty newText deletes the line",
        readFileSync(join(fsRoot, "edit16.txt"), "utf8") === "a\nc\n" && out.includes("(deleted lines 2–2)"),
        out,
      );
    }

    section("engine: create_directory / delete");
    {
      const out = await run("create_directory", { path: "new/a/b" });
      check("create_directory: recursive by default", out.startsWith("Created") && existsSync(join(fsRoot, "new/a/b")), out);
      const out2 = await run("create_directory", { path: "new/a/b" });
      check("create_directory: existing -> already exists", out2.includes("already exists"), out2);
      const out3 = await run("create_directory", { path: "x/y", recursive: false });
      check(
        "create_directory: recursive=false with missing parent -> error",
        out3.startsWith("Error:") && out3.includes("does not exist"),
        out3,
      );
    }
    {
      // Delete tools with the toggle ON (a separate engine; gating itself is
      // a registration-time concern verified in the tool-table checks).
      const delEngine = createFsEngine(makeConfig({ allowedRoots: [fsRoot], enableDelete: true }));
      writeFileSync(join(fsRoot, "del.txt"), "bye\n");
      const out = await delEngine.run("delete_file", { path: "del.txt" }, {});
      check("delete_file: deletes", out.startsWith("Deleted file") && !existsSync(join(fsRoot, "del.txt")), out);
      const missing = await delEngine.run("delete_file", { path: "del.txt" }, {});
      check("delete_file: missing -> error", missing.startsWith("Error:") && missing.includes("No such file"), missing);
      const dirTarget = await delEngine.run("delete_file", { path: "src" }, {});
      check("delete_file: directory refused", dirTarget.startsWith("Error:") && dirTarget.includes("is a directory"), dirTarget);
    }
    {
      const delEngine = createFsEngine(makeConfig({ allowedRoots: [fsRoot], enableDelete: true }));
      mkdirSync(join(fsRoot, "emptydir"), { recursive: true });
      const out = await delEngine.run("delete_directory", { path: "emptydir" }, {});
      check(
        "delete_directory: empty -> deleted",
        out.startsWith("Deleted directory") && !existsSync(join(fsRoot, "emptydir")),
        out,
      );
      const nonEmpty = await delEngine.run("delete_directory", { path: "src" }, {});
      check(
        "delete_directory: non-empty without recursive -> error",
        nonEmpty.startsWith("Error:") && nonEmpty.includes("not empty"),
        nonEmpty,
      );
    }
    {
      const delEngine = createFsEngine(makeConfig({ allowedRoots: [fsRoot], enableDelete: true }));
      // Security: a recursive delete must remove a symlink as a LINK, never
      // follow it (the outside file must survive).
      const outsideFile = join(guardRoot, "outside.txt");
      mkdirSync(join(fsRoot, "recdir", "sub"), { recursive: true });
      writeFileSync(join(fsRoot, "recdir", "f.txt"), "x\n");
      writeFileSync(join(fsRoot, "recdir", "sub", "g.txt"), "y\n");
      symlinkSync(outsideFile, join(fsRoot, "recdir", "link"));
      const out = await delEngine.run("delete_directory", { path: "recdir", recursive: true }, {});
      check(
        "delete_directory: recursive removes contents, symlink not followed",
        out.startsWith("Deleted directory") && !existsSync(join(fsRoot, "recdir")) && existsSync(outsideFile),
        out,
      );
      const rootTarget = await delEngine.run("delete_directory", { path: ".", recursive: true }, {});
      check(
        "delete_directory: refuses to delete an allowed root itself",
        rootTarget.startsWith("Error:") && rootTarget.includes("allowed root itself"),
        rootTarget,
      );
    }

    section("engine: stat");
    {
      const out = await run("stat", { path: "file1.txt" });
      check(
        "stat: file metadata (type, size, mode, timestamps)",
        out.includes("type: file") && out.includes("size:") && out.includes("mode: 0o") && out.includes("modified:"),
        out,
      );
      const dirOut = await run("stat", { path: "src" });
      check(
        "stat: directory reports type + entry count",
        dirOut.includes("type: directory") && dirOut.includes("entries:"),
        dirOut,
      );
      const missing = await run("stat", { path: "nope.txt" });
      check("stat: missing -> error", missing.startsWith("Error:") && missing.includes("No such file"), missing);
    }

    section("engine: append_file");
    {
      writeFileSync(join(fsRoot, "app1.txt"), "alpha\nbeta\n");
      const out = await run("append_file", { path: "app1.txt", content: "gamma\n" });
      check(
        "append_file: appends lines to an existing file",
        out.startsWith("Appended") && readFileSync(join(fsRoot, "app1.txt"), "utf8") === "alpha\nbeta\ngamma\n",
        out,
      );
    }
    {
      // A file WITHOUT a trailing newline gets the EOL separator it lacked:
      // "x\ny" + "z\n" -> "x\ny\nz\n" (not "x\nyz\n" — y is a full line).
      writeFileSync(join(fsRoot, "app2.txt"), "x\ny");
      await run("append_file", { path: "app2.txt", content: "z\n" });
      check(
        "append_file: missing trailing newline gets one",
        readFileSync(join(fsRoot, "app2.txt"), "utf8") === "x\ny\nz\n",
      );
    }
    {
      writeFileSync(join(fsRoot, "app3.txt"), "one\r\ntwo\r\n");
      await run("append_file", { path: "app3.txt", content: "three\r\n" });
      check(
        "append_file: CRLF style preserved",
        readFileSync(join(fsRoot, "app3.txt")).toString("utf8") === "one\r\ntwo\r\nthree\r\n",
      );
    }
    {
      const out = await run("append_file", { path: "app-new.txt", content: "fresh\n" });
      check(
        "append_file: creates a missing file",
        out.startsWith("Appended") && readFileSync(join(fsRoot, "app-new.txt"), "utf8") === "fresh\n",
        out,
      );
      const noParent = await run("append_file", { path: "nodir/x.txt", content: "x" });
      check(
        "append_file: missing parent -> error naming create_directory",
        noParent.startsWith("Error:") && noParent.includes("create_directory first"),
        noParent,
      );
    }
    {
      const dirTarget = await run("append_file", { path: "src", content: "x" });
      check(
        "append_file: directory refused",
        dirTarget.startsWith("Error:") && dirTarget.includes("is a directory"),
        dirTarget,
      );
      const binTarget = await run("append_file", { path: "bin.dat", content: "x" });
      check("append_file: binary refused", binTarget.startsWith("Error:") && binTarget.includes("binary"), binTarget);
      const empty = await run("append_file", { path: "app1.txt", content: "" });
      check(
        "append_file: empty content -> unchanged",
        empty.includes("unchanged") && readFileSync(join(fsRoot, "app1.txt"), "utf8") === "alpha\nbeta\ngamma\n",
        empty,
      );
    }

    section("engine: move (rename / move)");
    {
      writeFileSync(join(fsRoot, "move-me.txt"), "payload\n");
      const out = await run("move", { path: "move-me.txt", newPath: "moved.txt" });
      check(
        "move: rename within the root",
        out.startsWith("Moved file") &&
          readFileSync(join(fsRoot, "moved.txt"), "utf8") === "payload\n" &&
          !existsSync(join(fsRoot, "move-me.txt")),
        out,
      );
    }
    {
      mkdirSync(join(fsRoot, "move-dir"), { recursive: true });
      writeFileSync(join(fsRoot, "move-dir", "inner.txt"), "in\n");
      const out = await run("move", { path: "move-dir", newPath: "src/moved-dir" });
      check(
        "move: directory moves with its contents",
        out.startsWith("Moved directory") &&
          readFileSync(join(fsRoot, "src", "moved-dir", "inner.txt"), "utf8") === "in\n" &&
          !existsSync(join(fsRoot, "move-dir")),
        out,
      );
    }
    {
      writeFileSync(join(fsRoot, "keep.txt"), "keep\n");
      writeFileSync(join(fsRoot, "taken.txt"), "taken\n");
      const out = await run("move", { path: "keep.txt", newPath: "taken.txt" });
      check(
        "move: existing destination refused (never overwrites)",
        out.startsWith("Error:") &&
          out.includes("already exists") &&
          readFileSync(join(fsRoot, "keep.txt"), "utf8") === "keep\n" &&
          readFileSync(join(fsRoot, "taken.txt"), "utf8") === "taken\n",
        out,
      );
      const escaped = await run("move", { path: "keep.txt", newPath: "../escaped.txt" });
      check(
        "move: destination outside the roots refused",
        escaped.startsWith("Error:") && escaped.includes("outside the allowed roots"),
        escaped,
      );
      const noParent = await run("move", { path: "keep.txt", newPath: "nodir/x.txt" });
      check(
        "move: missing destination parent -> error naming create_directory",
        noParent.startsWith("Error:") && noParent.includes("create_directory first"),
        noParent,
      );
      const rootTarget = await run("move", { path: ".", newPath: "moved-root" });
      check(
        "move: refuses to move an allowed root itself",
        rootTarget.startsWith("Error:") && rootTarget.includes("allowed root itself"),
        rootTarget,
      );
      const selfTarget = await run("move", { path: "src", newPath: "src/inside" });
      check(
        "move: refuses to move a directory into itself",
        selfTarget.startsWith("Error:") && selfTarget.includes("into itself"),
        selfTarget,
      );
      const missing = await run("move", { path: "ghost.txt", newPath: "anywhere.txt" });
      check("move: missing source -> error", missing.startsWith("Error:") && missing.includes("No such file"), missing);
    }

    section("engine: grep / glob");
    {
      const out = await run("grep", { pattern: "TODO" });
      check(
        "grep: finds matches as path:line: content",
        out.includes("src/app.swift:2: // TODO: fix") && out.includes("readme.md:1: # TODO: readme"),
        out,
      );
      check("grep: ignored directories skipped", !out.includes("node_modules"), out);
    }
    {
      const out = await run("grep", { pattern: "todo" });
      check("grep: case-sensitive by default", out.includes("[no matches]"), out);
      const out2 = await run("grep", { pattern: "todo", ignoreCase: true });
      check(
        "grep: ignoreCase works",
        out2.includes("src/app.swift:2:") && out2.includes("readme.md:1:"),
        out2,
      );
    }
    {
      const out = await run("grep", { pattern: "TODO", include: "*.md" });
      check("grep: include glob filters files", out.includes("readme.md:1:") && !out.includes("app.swift"), out);
    }
    {
      const out = await run("grep", { pattern: "TODO", path: "src" });
      check(
        "grep: explicit path gets an [in ...] header",
        out.includes(`[in ${join(fsRoot, "src")}]`) && out.includes("app.swift:2:"),
        out,
      );
    }
    {
      const out = await run("grep", { pattern: "alpha", path: "file1.txt" });
      check("grep: single-file path works", out.includes("file1.txt:1: alpha"), out);
    }
    {
      const capEngine = createFsEngine(makeConfig({ allowedRoots: [fsRoot], maxSearchResults: 1 }));
      const out = await capEngine.run("grep", { pattern: "TODO" }, {});
      check("grep: result cap + truncation marker", out.includes("[truncated:"), out);
    }
    {
      const out = await run("grep", { pattern: "[" });
      check("grep: invalid regex -> clear error", out.startsWith("Error:") && out.includes("Invalid regular expression"), out);
    }
    {
      const out = await run("grep", { pattern: "a" });
      check("grep: binary files skipped with a note", out.includes("[skipped:") && out.includes("binary"), out);
    }
    {
      const out = await run("glob", { pattern: "**/*.swift" });
      check("glob: ** matches across directories", out.includes("src/app.swift"), out);
    }
    {
      const out = await run("glob", { pattern: "*.txt" });
      check(
        "glob: name-only pattern matches at any depth (basename mode)",
        out.includes("file1.txt") && !out.includes("app.swift"),
        out,
      );
    }
    {
      const out = await run("glob", { pattern: "*.md" });
      check("glob: matches in the root", out.includes("readme.md"), out);
    }
    {
      const out = await run("glob", { pattern: "*", path: "src" });
      check("glob: explicit path", out.includes("app.swift"), out);
    }
    {
      const out = await run("glob", { pattern: "**/*.nomatch" });
      check("glob: no matches reported", out.includes("[no matches]"), out);
    }
    {
      const out = await run("glob", { pattern: "*", path: "file1.txt" });
      check("glob: non-directory base refused", out.startsWith("Error:") && out.includes("not a directory"), out);
    }

    section("engine: search walks never follow symlinks + search caps");
    const searchRoot = join(tmpBase, "searchroot");
    mkdirSync(join(searchRoot, "sub"), { recursive: true });
    writeFileSync(join(searchRoot, "real.txt"), "UNIQUEMARK\n");
    writeFileSync(join(searchRoot, "sub", "real2.txt"), "UNIQUEMARK\n");
    {
      // Targets OUTSIDE the root, each containing the marker: a file link
      // and a directory link. The walk must never collect or descend them.
      const outsideDir = join(tmpBase, "search-outside");
      mkdirSync(outsideDir, { recursive: true });
      writeFileSync(join(outsideDir, "linked.txt"), "UNIQUEMARK\n");
      writeFileSync(join(outsideDir, "nested.txt"), "UNIQUEMARK\n");
      symlinkSync(join(outsideDir, "linked.txt"), join(searchRoot, "filelink.txt"));
      symlinkSync(outsideDir, join(searchRoot, "dirlink"));

      const sEngine = createFsEngine(makeConfig({ allowedRoots: [searchRoot] }));
      const gout = await sEngine.run("grep", { pattern: "UNIQUEMARK" }, {});
      check(
        "grep: collects real files at every depth",
        gout.includes("real.txt:1:") && gout.includes("sub/real2.txt:1:"),
        gout,
      );
      check(
        "grep: symlinked entries are never collected (walk safety)",
        !gout.includes("linked.txt") && !gout.includes("nested.txt") && !gout.includes("filelink"),
        gout,
      );
      const gout2 = await sEngine.run("glob", { pattern: "**/*" }, {});
      check(
        "glob: symlinked entries are not collected",
        gout2.includes("real.txt") && !gout2.includes("filelink.txt") && !gout2.includes("dirlink"),
        gout2,
      );
      const dout = await sEngine.run("read_directory", {}, {});
      check(
        "read_directory: symlinks render as (symlink), not stat'd through",
        dout.includes("filelink.txt (symlink)") && dout.includes("dirlink (symlink)"),
        dout,
      );
    }
    {
      // grep skips oversized files (with a note) instead of reading them.
      const skipEngine = createFsEngine(makeConfig({ allowedRoots: [searchRoot], maxFileSizeBytes: 5 }));
      const out = await skipEngine.run("grep", { pattern: "UNIQUEMARK" }, {});
      check(
        "grep: oversized files skipped with a note",
        out.includes("[skipped:") && out.includes("oversized"),
        out,
      );
    }
    {
      // The per-line cap applies to grep match content too.
      const grepLineCapEngine = createFsEngine(makeConfig({ allowedRoots: [fsRoot], maxLineChars: 5 }));
      const out = await grepLineCapEngine.run("grep", { pattern: "abcdefghij" }, {});
      check("grep: per-line cap truncates matched content", out.includes("abcde… [+5 chars]"), out);
    }
    {
      // The glob result cap + truncation marker (grep's cap is pinned above).
      const globCapEngine = createFsEngine(makeConfig({ allowedRoots: [searchRoot], maxSearchResults: 1 }));
      const out = await globCapEngine.run("glob", { pattern: "**/*" }, {});
      check("glob: result cap + truncation marker", out.includes("[truncated:"), out);
    }

    section("engine: multibyte content");
    {
      const uniRoot = join(tmpBase, "unicode");
      mkdirSync(uniRoot, { recursive: true });
      writeFileSync(join(uniRoot, "jp.txt"), "日本語の行之外\n", "utf8");
      const uEngine = createFsEngine(makeConfig({ allowedRoots: [uniRoot], maxLineChars: 5 }));
      const out = await uEngine.run("read_file", { path: "jp.txt" }, {});
      // clipLine counts UTF-16 code units; all-BMP text truncates cleanly.
      // (A surrogate pair straddling the cap would split — known behavior,
      // deliberately NOT pinned here; the BMP case proves char- not byte-.
      // based counting.)
      check(
        "read_file: per-line cap counts characters, not bytes",
        out.includes("日本語の行… [+2 chars]"),
        out,
      );
    }

    section("engine: list_allowed_directories + error wrapping");
    {
      const out = await run("list_allowed_directories");
      check("boundary report lists the root", out.includes("Allowed roots") && out.includes(fsRoot), out);
    }
    {
      const emptyEngine = createFsEngine(makeConfig());
      const out = await emptyEngine.run("list_allowed_directories", {}, {});
      check("boundary report: empty config explains fail-closed", out.includes("No allowed roots are configured"), out);
      const readOut = await emptyEngine.run("read_file", { path: "anything" }, {});
      check(
        "empty roots: every path-bearing call refuses",
        readOut.startsWith("Error:") && readOut.includes("No allowed roots are configured"),
        readOut,
      );
    }

    // ── Checks: MCP env config ───────────────────────────────────────────
    section("mcp configEnv");
    {
      const cfg = resolveConfigFromEnv({});
      check(
        "defaults mirror the plugin defaults",
        cfg.allowedRoots.length === 0 &&
          cfg.maxReadLines === 400 &&
          cfg.maxResultChars === 12_000 &&
          cfg.maxLineChars === 500 &&
          cfg.maxFileSizeBytes === 10 * 1024 * 1024 &&
          cfg.maxSearchResults === 100 &&
          deepEqual(cfg.ignoredDirectories, ["node_modules", ".git", "dist", "build"]) &&
          cfg.enableDelete === false,
        JSON.stringify(cfg),
      );
      const cfg2 = resolveConfigFromEnv({
        FSA_ALLOWED_ROOTS: "/a;/b;",
        FSA_MAX_READ_LINES: "100",
        FSA_MAX_FILE_SIZE_MB: "abc",
        FSA_IGNORED_DIRECTORIES: "",
        FSA_ENABLE_DELETE: "yes",
      });
      check(
        "env overrides parse (invalid numbers fall back; empty ignore list is explicit)",
        deepEqual(cfg2.allowedRoots, ["/a", "/b"]) &&
          cfg2.maxReadLines === 100 &&
          cfg2.maxFileSizeBytes === 10 * 1024 * 1024 &&
          deepEqual(cfg2.ignoredDirectories, []) &&
          cfg2.enableDelete === true,
        JSON.stringify(cfg2),
      );
      check("envFlag", envFlag("on") && envFlag("TRUE") && !envFlag("0") && !envFlag(undefined));
    }
  } finally {
    rmSync(tmpBase, { recursive: true, force: true });
  }

  // ── Summary ────────────────────────────────────────────────────────────
  console.log(`\n${"=".repeat(64)}`);
  console.log(`${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.log("SELF-CHECK FAILED");
    process.exit(1);
  } else {
    console.log("SELF-CHECK PASSED — structural + behavioral invariants intact.");
    console.log("(This does not replace the TESTING.md live suite; run that separately.)");
    process.exit(0);
  }
})().catch((e: unknown) => {
  console.error("SELF-CHECK CRASHED:", e);
  process.exit(1);
});