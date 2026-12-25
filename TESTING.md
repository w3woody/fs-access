# TESTING.md — fs-access

Two layers, mirroring xcode-readonly's testing model:

1. **Headless self-check** (`test/selfcheck.ts`) — structural + behavioral,
   no LM Studio, no Xcode, no client. Runs anywhere Node runs.
2. **Live suite** (this document) — the real tool surface driven through
   LM Studio (and optionally the standalone MCP server), with pinned
   expectations to diff against.

## 1. Headless self-check

```bash
cd ~/Documents/LMStudio/plugins/fs-access
npx tsx test/selfcheck.ts
```

Exits 0 on success. What it pins:

- **Tool table**: the 10 tool names + registration order; gating
  (enforcement by omission — `delete_file`/`delete_directory` ABSENT when
  the toggle is off); parameter schemas — key sets AND types/required-ness
  (zod type names, optional-ness, the `edits[]` item shape), including the
  chat-F `parameters: {}` invariant for `list_allowed_directories`;
  description shape (single-line, trimmed) and cap interpolation for every
  caps-interpolating tool (read_file, grep, glob).
- **Glob compiler**: `**`/`*`/`?`/`[class]`/`{a,b}` semantics, zero-directory
  `**/`, full-match anchoring, literal dots.
- **Roots guard**: inside/outside, `..` traversal, file/dir symlink escapes,
  dangling-symlink escapes, symlink chains, cross-root symlinks (allowed),
  multi-root relative resolution (first-existing-wins), not-yet-existing
  create targets, fail-closed empty roots, missing-root reporting.
- **Engine** (temp-filesystem fixtures): numbered chunked reads + paging
  hints + per-line/size/binary guards; multi-chunk paging exhaustiveness (a
  full chunk walk reproduces the file exactly — no gaps/dupes at seams,
  constant header totals); `endLine` refusals (reversed range, beyond EOF,
  cap-clipped); the global result-cap marker; line-range edits
  (single-line/range replace, insert-before-line — first and mid-file,
  append-after-last-line, delete, mixed insert+replace+delete multi-edit,
  whole-file replace, single-line empty-newText delete, multi-edit
  bottom-up, overlap + out-of-range + double-insertion refusals, anchor
  verification (matching anchors apply; mismatch refuses all-or-nothing and
  names the actual line; trimmed comparison; anchor on a nonexistent line
  fails closed; whitespace-only anchor = not provided; insertion anchors
  bracket the point), CRLF and trailing-newline preservation, newText
  terminator semantics, verification output); write_file
  (create/overwrite/missing-parent/mode preservation/
  in-root symlink resolving to the canonical target); create_directory;
  delete_file/delete_directory (including the symlink-not-followed
  recursive-delete security pin and the refuse-to-delete-a-root pin);
  grep (path:line output, ignore list, include filter, ignoreCase, caps,
  per-line truncation of match content, oversized-file skip note, invalid-
  regex error, binary skip, single-file base); glob (basename vs path
  semantics, scoping, result cap); **search walks never collect or descend
  symlinks** (the README's walk-safety claim, pinned with file + directory
  links whose targets contain a marker); multibyte per-line truncation
  (char- not byte-based); read_directory symlink rendering; the
  `Error: …`-string contract (run never throws).
- **MCP env config**: defaults mirror the plugin defaults; overrides parse;
  invalid numbers fall back; the empty-vs-unset ignore-list distinction.

After any change to the core, re-run it. A failing pin is a deliberate
behavior change — update the pin AND the doc comments together.

## 2. Build verification

```bash
npm run build                 # tsc, strict — must be clean
head -1 dist/mcp/bin.js       # must be: #!/usr/bin/env node
node -e "require('./dist/index.js')"   # plugin entry loads without side effects
```

## 2b. Frontend parity (post-build)

```bash
npx tsx test/parity.ts        # requires the build above
```

The mechanical enforcement of the parity invariant (bottom of this document):
spawns the BUILT `dist/mcp/bin.js` over real stdio and diffs its `tools/list`
against `TOOL_SPECS` + `selectTools` for the same resolved config — names,
registration order, byte-identical descriptions (with a NON-DEFAULT env
config, so interpolation parity is proven too), and input schemas (property
keys, JSON types, required lists). It also pins, over the wire: the
stdout-purity invariant (every stdout line parses as JSON-RPC), the
no-`isError` contract (an out-of-roots call returns an `Error: …` string as
ordinary text content), and delete gating (8 tools by default, 10 with
`FSA_ENABLE_DELETE=1` — enforcement by omission, observed client-side).

A parity failure means a frontend-side change leaked past the core — see the
parity invariant below; fix the core, not the frontend.

## 3. Live suite (LM Studio)

Prereq: `lms dev -i` (or an installed build); a scratch directory with a
few known files (e.g. a 3-line file, one CRLF file, one file with a NUL
byte, a `node_modules/` subdir with a match).

### 3.1 Boundary

- [ ] Settings: no roots → `list_allowed_directories` explains fail-closed;
      `read_file` on any path refuses with the same wording.
- [ ] Add one root → the report lists it; a relative path resolves against
      it; an absolute path outside refuses ("resolves outside the allowed
      roots"); `../` traversal refuses.
- [ ] Add a second root → a relative path that exists under the second root
      resolves there; `list_allowed_directories` lists both.
- [ ] Point a root at a missing path → the report flags it MISSING; calls
      refuse with "None of the configured allowed roots…".

### 3.2 Read/edit round-trip (the core contract)

- [ ] `read_file` on the 3-line file → header reports 3 lines; lines
      numbered `  1| …`.
- [ ] Chunked read (startLine past the first chunk) → `[showing lines …]`
      line + `continue with startLine=…` hint; the next chunk picks up
      exactly where the previous ended.
- [ ] grep a known string → `path:line: content`; feed that line number to
      `edit_file` → the edit lands on the right line; the result echoes the
      edited region at its final line numbers.
- [ ] Insert-before-line and range-delete round-trips; re-read after each
      to confirm.
- [ ] CRLF file edit → the file on disk still uses CRLF (check with
      `file` or `xxd`); a file without a trailing newline stays that way.
- [ ] Binary file → refused; oversized file (temporarily lower the cap) →
      refused with the limit named.

### 3.3 Mutations + gating

- [ ] Delete toggle OFF → `delete_file`/`delete_directory` are absent from
      the tool list (the model cannot call them).
- [ ] Delete toggle ON (next chat) → both tools appear; delete_file works;
      delete_directory on a non-empty dir refuses without `recursive=true`;
      with `recursive=true` it succeeds; deleting an allowed root itself
      refuses.
- [ ] write_file with a missing parent → names `create_directory`; after
      create_directory (recursive), write_file succeeds; an executable
      file's mode survives an overwrite (`ls -l`).

### 3.4 MCP frontend (optional)

```bash
FSA_ALLOWED_ROOTS="/path/to/scratch" FSA_DEBUG=1 node dist/mcp/bin.js
```

- [ ] stderr shows the config dump + tool list (delete tools absent).
- [ ] An MCP client (Inspector/Goose) lists the 8 core tools; a read call
      returns text content; an out-of-roots path returns an `Error: …`
      string as ORDINARY content (no `isError`).
- [ ] `FSA_ENABLE_DELETE=1` → 10 tools.

## Parity invariant

Any behavior change must land in the CORE (`src/core/*`, `src/rootsGuard.ts`)
so both frontends inherit it byte-for-byte; the frontends
(`src/toolsProvider.ts`, `src/mcp/*`) only wire config and registration.
If a change cannot be made core-side, it is a bug — fix the core.

This invariant is enforced mechanically by `test/parity.ts` (§2b) for the
tool surface (names, order, descriptions, schemas, gating, error content);
behavioral parity is inherited by construction from the shared core, which
`test/selfcheck.ts` (§1) pins directly.