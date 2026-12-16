import { createConfigSchematics } from "@lmstudio/sdk";
import { DEFAULT_IGNORED_DIRECTORIES } from "./core/types";

/**
 * Per-chat configuration — LM Studio renders this as the plugin's settings UI
 * (the sidebar). Toggles gate which tools the model can even SEE: tools for
 * disabled features are never registered (enforcement by omission), not
 * merely refused at call time.
 *
 * Unlike xcode-readonly (whose boundary is "the projects open in Xcode"),
 * this plugin's boundary is CONFIGURED: the allowed roots. That inverts the
 * failure mode — an EMPTY roots list is not "everything accessible" but
 * "nothing accessible" (fail closed), because a filesystem plugin with write
 * access must never widen its own scope by accident.
 *
 * Field shapes mirror the zexigh/filesystem plugin (LM Studio Hub), which is
 * known to build and run against @lmstudio/sdk ^1.5.0.
 */
export const configSchematics = createConfigSchematics()
  .field(
    "allowedRoots",
    "stringArray",
    {
      displayName: "Allowed roots",
      hint: "The accessible boundary: directories the model may read, search, and write. EVERY path-bearing tool is scoped to these roots — '..' traversal and symlink escapes are refused. Relative paths resolve against the roots (the first existing match wins). EMPTY (default) = every file tool is refused (fail closed). Entries: absolute directory paths.",
    },
    [],
  )
  .field(
    "maxReadLines",
    "numeric",
    {
      displayName: "Max read lines",
      hint: "read_file returns at most this many lines per call. Large files are paged with startLine/endLine — the result header reports the file's total line count.",
      slider: { min: 50, max: 2000, step: 50 },
      int: true,
    },
    400,
  )
  .field(
    "maxResultChars",
    "numeric",
    {
      displayName: "Max result characters",
      hint: "Hard character cap on any single tool result, regardless of tool.",
      slider: { min: 2000, max: 40000, step: 2000 },
      int: true,
    },
    12000,
  )
  .field(
    "maxLineChars",
    "numeric",
    {
      displayName: "Max characters per line",
      hint: "Individual lines longer than this are truncated in read_file/grep output — protects context from minified or generated files.",
      slider: { min: 100, max: 2000, step: 100 },
      int: true,
    },
    500,
  )
  .field(
    "maxFileSizeMB",
    "numeric",
    {
      displayName: "Max file size (MB)",
      hint: "Files larger than this are refused by read_file/edit_file and skipped by grep/glob.",
      slider: { min: 1, max: 100, step: 1 },
      int: true,
    },
    10,
  )
  .field(
    "maxSearchResults",
    "numeric",
    {
      displayName: "Max search results",
      hint: "Cap on grep matches / glob results per call.",
      slider: { min: 10, max: 1000, step: 10 },
      int: true,
    },
    100,
  )
  .field(
    "ignoredDirectories",
    "stringArray",
    {
      displayName: "Ignored directories (grep/glob)",
      hint: "Directory names skipped by grep/glob at any depth (matched by basename). Default: node_modules, .git, dist, build.",
    },
    DEFAULT_IGNORED_DIRECTORIES,
  )
  .field(
    "enableDelete",
    "boolean",
    {
      displayName: "Delete tools (destructive)",
      hint: "Expose delete_file + delete_directory. Off by default — when off, the destructive tools are never registered (enforcement by omission). Even when on, delete_directory requires an explicit recursive=true for non-empty directories and refuses to delete an allowed root itself.",
    },
    false,
  )
  .build();