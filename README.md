# fs-access

File read/write/edit/search tools for LM Studio, scoped to a configured set
of **allowed roots** with a line-based read/edit contract built for arbitrarily 
large files and local models. The model gets numbered chunked reads, precise 
line-range edits, directory operations, grep, and glob over exactly the 
directories you allow — nothing else.

The same package also doubles as a stand-alone **stdio MCP server** for Goose
and other MCP clients — one curated core, two entry points (the same
architecture as xcode-readonly).

Developed by Qwen 4 and William Woody. Designed because I was watching Qwen 4
struggle to load in an entire multi-hundred line file to modify and write it
out again; it seemed absurd and risky. By using chunked reading and line-range
edits, an LLM can find precisely what it needs and modify precisely what needs
to be changed without the risk of loss of fidelity during editing.

```
LM Studio chat                          Goose / any MCP client
   │  in-process plugin API (@lmstudio/sdk)     │  stdio (bin)
   ▼                                             ▼
fs-access plugin                         dist/mcp/bin.js
   │  settings sidebar: roots + caps + toggles   │  FSA_* env vars
   └────────────────┬────────────────────────────┘
                    ▼
        src/core (shared, client-agnostic)
        roots guard · line-based read/edit · caps · truncation
                    ▼
              the filesystem (allowed roots only)
```

## What it does

- **Numbered chunked reads.** `read_file` returns lines as `  12| content`
  — the numbers are exactly what `edit_file` addresses. The result header
  reports the file's total line count, so a model can page through a file
  far larger than the context window (`startLine=401`, and so on) without
  ever holding all of it.
- **Precise line-range edits.** `edit_file` replaces line ranges
  (inclusive, 1-based), inserts before a line, deletes a range, or applies
  several non-overlapping edits in one call (applied bottom-up, so earlier
  edits never invalidate later line numbers). The result echoes the new
  content of each edited region so the model can verify. Line-ending style
  (LF/CRLF) and the trailing-newline state are preserved; writes are atomic
  (temp + rename) with file modes preserved. Each edit may also declare
  `startText`/`endText` anchors — the expected content of the addressed
  lines, verified all-or-nothing before any edit is applied (the guard
  against stale line numbers).
- **The rest of the surface.** `read_directory`, `write_file`,
  `create_directory`, `delete_file`, `delete_directory`, `grep`
  (regex, `path:line: content` output), `glob`, and
  `list_allowed_directories` (the boundary report).
- **Allowed roots are the access boundary.** Every path-bearing argument is
  canonicalized (realpath — symlinks resolved, `..` collapsed) and
  prefix-checked against the configured roots. Empty roots = fail closed:
  every file tool refuses until you configure at least one.
- **Truncated output.** All results are capped (per-call line cap for
  reads, per-line character cap, global character cap, search-result cap)
  to keep context use under control.

## Safety model

- **Fail-closed boundary.** The accessible set is exactly the configured
  allowed roots — a filesystem plugin with write access must never widen
  its own scope by accident. `list_allowed_directories` reports the
  boundary (and flags roots that are missing or not directories).
- **Path scoping.** Absolute paths are canonicalized as-is; relative paths
  resolve against each root (the first existing match wins; not-yet-created
  targets resolve under the first root). Because the check runs on the fully
  canonical path, `..` traversal, symlink escapes, and even **dangling
  symlinks** whose targets lie outside the roots are refused. Symlink chains
  are followed with a hop limit (loop defense).
- **Searches never follow symlinks.** grep/glob walks skip symlinked files
  and directories entirely, so a walk cannot escape the roots or loop.
- **Enforcement by omission.** `delete_file`/`delete_directory` are
  registered only when the *Delete tools* toggle is ON — with it off they
  are absent from the tool list, so no client can see or call them. Even
  when on: `delete_directory` requires an explicit `recursive=true` for
  non-empty directories (symlinks inside are removed as links, never
  followed), and an allowed root itself can never be deleted.
- **Binary + size guards.** Files with a NUL byte in the first 8 KB are
  refused as text; files over the size limit are refused (read/edit) or
  skipped (grep/glob).
- **Known limitation (inherent to any realpath-based guard):** TOCTOU —
  the guard validates a path, then the operation opens it; a hostile
  process swapping a component for a symlink in between would not be
  caught. The threat model here is a local model, not a remote attacker.

## Requirements

- macOS/Linux/Windows with Node.js (bundled with LM Studio for the plugin
  path)
- A recent LM Studio with plugin support

## Installation

```bash
cd ~/Documents/LMStudio/plugins/fs-access
npm install
lms dev -i        # build + install into LM Studio; hot-reloads on code changes
```

Then in LM Studio:

1. In any chat, click the **tools button** (bottom-right of the chat input)
   and enable **fs-access**.
2. Open the plugin settings and add at least one **Allowed root**
   (e.g. `~/Development/MyProject`). With no roots configured, every file
   tool refuses (fail closed).
3. Flip on *Delete tools* if you want the destructive tools (off by
   default).
4. Ask something like: *"Find every TODO in the project, read the biggest
   file in chunks, and fix the comment on line 42."*

## The line-based contract (why reads and edits line up)

- `read_file` output lines are `  <number>| <content>`; the number IS the
  line number `edit_file` expects (1-based, inclusive).
- `grep` output is `path:line: content` — the line number feeds
  `edit_file` directly.
- `edit_file` edits:
  - replace a range: `{startLine: 10, endLine: 12, newText: "..."}`
  - replace one line: `{startLine: 10, newText: "..."}`
  - insert before a line: `{startLine: 10, endLine: 9, newText: "..."}`
    (`endLine = startLine - 1` is the empty range "before line 10")
  - delete a range: `{startLine: 10, endLine: 12, newText: ""}`
- Each edit may also declare **anchors** — `startText` / `endText`: the
  expected content of line `startLine` / `endLine` (compared trimmed;
  empty = not provided). When provided, every anchor is verified BEFORE
  any edit is applied; a mismatch refuses the whole call and reports the
  actual line content — the guard against stale line numbers. For an
  insertion, `endText` names the line before the point and `startText`
  the line after it.
- A `newText` trailing newline is a block terminator, not an extra line
  (`"x\n"` is one line; `"x\n\n"` is two).
- After an edit, line numbers shift — the result reports the new total and
  echoes the edited regions at their FINAL line numbers; re-read a region
  before editing it again.

## Stand-alone MCP server (Goose and other stdio MCP clients)

The same package runs as a stand-alone **stdio MCP server** — one package,
two entry points over a shared, client-agnostic core (`src/core/`). The tool
surface is byte-identical to the LM Studio plugin: the same curated tool
table, the same roots scoping, caps, truncation, and error wording.
Configuration comes from environment variables instead of the sidebar.

### Install / run

```bash
cd ~/Documents/LMStudio/plugins/fs-access
npm run build
# ad-hoc:
FSA_ALLOWED_ROOTS="$HOME/Development/MyProject" node dist/mcp/bin.js
```

Register it in your MCP client as a stdio server:

- **Command:** `node`
- **Arguments:** absolute path to `dist/mcp/bin.js`
- **Env:** `FSA_ALLOWED_ROOTS` (required — `;`-separated; empty = fail closed)

Parity notes (inherited from xcode-readonly): tool errors are ordinary text
content (no MCP `isError`); truncation wording is the plugin's verbatim;
`stdout` carries JSON-RPC only (diagnostics go to stderr —
`FSA_DEBUG=1`).

### Configuration (env vars)

| Env var | Equivalent setting | Default |
|---|---|---|
| `FSA_ALLOWED_ROOTS` | Allowed roots (`;`-separated) | empty (fail closed) |
| `FSA_MAX_READ_LINES` | Max read lines | `400` |
| `FSA_MAX_RESULT_CHARS` | Max result characters | `12000` |
| `FSA_MAX_LINE_CHARS` | Max characters per line | `500` |
| `FSA_MAX_FILE_SIZE_MB` | Max file size (MB) | `10` |
| `FSA_MAX_SEARCH_RESULTS` | Max search results | `100` |
| `FSA_IGNORED_DIRECTORIES` | Ignored directories (`;`-separated) | `node_modules;.git;dist;build` |
| `FSA_ENABLE_DELETE` | Delete tools (`1`/`true`/`yes`/`on`) | off |
| `FSA_DEBUG` | runner status + config dump → stderr | off |

Numbers go through the same validation as the plugin (unparsable or
non-positive → default, silently). A `;` inside a path is unsupported.
`FSA_IGNORED_DIRECTORIES` unset = the default list; explicitly empty =
ignore nothing.

## Config (sidebar) reference

| Field | Type | Default | Notes |
|---|---|---|---|
| Allowed roots | string list | empty | THE boundary. Empty = every file tool refuses (fail closed). |
| Max read lines | numeric (slider) | 400 | Per-call line cap for `read_file` (paging via startLine/endLine). |
| Max result characters | numeric (slider) | 12000 | Hard cap on any single result. |
| Max characters per line | numeric (slider) | 500 | Per-line truncation in read_file/grep output. |
| Max file size (MB) | numeric (slider) | 10 | read_file/edit_file refuse larger files; grep/glob skip them. |
| Max search results | numeric (slider) | 100 | Cap on grep matches / glob results per call. |
| Ignored directories (grep/glob) | string list | node_modules, .git, dist, build | Matched by basename at any depth. |
| Delete tools (destructive) | boolean | off | Exposes delete_file + delete_directory. Off = never registered. |

Config is **per-chat** and is read when the tools provider is built —
expect a change to apply on the next chat/generation, not necessarily
mid-conversation. Roots are canonicalized at the same time (a root created
mid-session is picked up on the next chat).

## Tool reference

| Tool | Purpose | Gated by |
|---|---|---|
| `read_file` | Numbered chunked text reads (`startLine`/`endLine`) | always |
| `read_directory` | Directory listing (omit path = all roots) | always |
| `write_file` | Create/overwrite a whole file (parent must exist) | always |
| `edit_file` | Line-range edits (replace/insert/delete; multi-edit; anchors) | always |
| `create_directory` | mkdir (recursive by default) | always |
| `delete_file` | Delete a file | Delete tools toggle |
| `delete_directory` | Delete a directory (`recursive=true` for non-empty) | Delete tools toggle |
| `grep` | Regex content search (`path:line: content`) | always |
| `glob` | Glob pattern file search | always |
| `list_allowed_directories` | The boundary report | always |

## Troubleshooting

- **"No allowed roots are configured"** → the settings list is empty; add
  at least one absolute directory path (fail closed by design).
- **"resolves outside the allowed roots"** → the path is not inside any
  allowed root (or escapes via `..`/symlinks). Use `list_allowed_directories`
  to see the boundary.
- **"None of the configured allowed roots are usable directories"** → a
  configured root is missing or is not a directory; fix it in the settings.
- **A file is refused as "binary"** → it has a NUL byte in the first 8 KB;
  this plugin handles text files only.
- **A huge file is refused ("over the … MB limit")** → raise *Max file
  size (MB)*, or read it in chunks with startLine/endLine (the cap applies
  per call, but the file itself is loaded per call — the limit protects the
  plugin's memory, not the context window).
- **Edits rejected as "overlapping"** → merge the edits (one edit per
  region, or one edit whose `newText` covers both).
- **No tools appear in chat** → plugin not enabled via the tools button. If
  even `list_allowed_directories` is missing, the plugin failed to load;
  watch `lms dev` output.

## License

[MIT.](LICENSE.md)
