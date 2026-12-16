import { z } from "zod";
import type { ResolvedConfig, ToolSpec } from "./types";
import { templateText } from "./util";

/**
 * The curated tool table — the single source of truth for which tools exist,
 * their names, parameters, and descriptions. Both frontends (LM Studio +
 * MCP) consume this, so the tool surface is byte-identical everywhere.
 *
 * Enforcement by omission — the destructive tools (delete_file,
 * delete_directory) are registered ONLY when the settings toggle is ON
 * (selectTools below); with the toggle off they are ABSENT from the tool
 * list, so no client can see or call them.
 *
 * ORDER MATTERS: this array order is the registration order the model sees.
 * Read/search/write/edit first (the everyday surface), the boundary report
 * last.
 */
export const TOOL_SPECS: ToolSpec[] = [
  {
    name: "read_file",
    description: (config) =>
      templateText(`
Read a text file from the allowed roots. Returns NUMBERED lines — the numbers are what edit_file uses.
Files are capped per call (${config.maxReadLines} lines / ${config.maxResultChars} chars); the header reports the file's total line count, so page through large files with startLine/endLine (e.g. startLine=401). Lines longer than ${config.maxLineChars} chars are truncated.
Use grep or glob to locate files first. list_allowed_directories shows the accessible roots.
`),
    parameters: {
      path: z.string().min(1).describe("Path to the file — absolute, or relative to an allowed root."),
      startLine: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe("First line to return (1-based). Omit to start at line 1. Implies a chunk of up to 'Max read lines' lines unless endLine is given."),
      endLine: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe("Last line to return (inclusive). Omit to read to the end of the chunk/file."),
    },
    handler: "read_file",
  },

  {
    name: "read_directory",
    description: () =>
      templateText(`
List the entries of a directory (directories first, then files with their sizes).
Omit path to list every allowed root. Paths are scoped to the allowed roots (list_allowed_directories).
`),
    parameters: {
      path: z.string().optional().describe("Directory to list. Omit to list every allowed root."),
    },
    handler: "read_directory",
  },

  {
    name: "stat",
    description: () =>
      templateText(`
Report filesystem metadata for a file or directory: type, size, permissions (mode), and modified/accessed/created timestamps (directories also report their entry count).
The path is canonicalized before reporting (symlinks resolve to their targets); paths outside the allowed roots are refused.
`),
    parameters: {
      path: z.string().min(1).describe("Path to stat — absolute, or relative to an allowed root."),
    },
    handler: "stat",
  },

  {
    name: "write_file",
    description: () =>
      templateText(`
Create or overwrite a text file with the given content. The parent directory must already exist (use create_directory first).
This REPLACES the whole file — for targeted changes use edit_file instead.
`),
    parameters: {
      path: z.string().min(1).describe("Path to the file — absolute, or relative to an allowed root."),
      content: z.string().describe("The full new file content."),
    },
    handler: "write_file",
  },

  {
    name: "edit_file",
    description: () =>
      templateText(`
Edit specific line ranges of a text file — the precise way to change part of a file.
Each edit replaces lines startLine–endLine (1-based, INCLUSIVE; endLine defaults to startLine) with newText:
  replace a range: {startLine: 10, endLine: 12, newText: "..."}
  replace one line: {startLine: 10, newText: "..."}
  insert before a line: {startLine: 10, endLine: 9, newText: "..."} (endLine = startLine - 1)
  delete a range: {startLine: 10, endLine: 12, newText: ""}
Line numbers come from read_file / grep output — read the region first if unsure. Multiple non-overlapping edits are applied bottom-up in one call. The file's line-ending style (LF/CRLF) and trailing newline are preserved; the result reports the new content of each edited region so you can verify.
`),
    parameters: {
      path: z.string().min(1).describe("Path to the file — absolute, or relative to an allowed root."),
      edits: z
        .array(
          z.object({
            startLine: z.number().int().min(1).describe("First line of the range (1-based, inclusive)."),
            endLine: z
              .number()
              .int()
              .min(0)
              .optional()
              .describe("Last line of the range (inclusive). Defaults to startLine. Use startLine - 1 to insert before line startLine."),
            newText: z.string().describe("Replacement lines (a trailing newline is optional). Empty string deletes the range."),
          }),
        )
        .min(1)
        .describe("One or more non-overlapping edits, in any order."),
    },
    handler: "edit_file",
  },

  {
    name: "append_file",
    description: () =>
      templateText(`
Append text to the END of a text file — creates the file if it does not exist (the parent directory must exist).
The appended text follows the same convention as edit_file's newText: a trailing newline is a block terminator, not an extra line; the file's EOL style (LF/CRLF) is re-applied and the file ends with a trailing newline.
Binary and oversized files are refused (the same guards as read_file). Nothing else in the file is touched — for changes elsewhere use edit_file.
`),
    parameters: {
      path: z.string().min(1).describe("Path to the file — absolute, or relative to an allowed root."),
      content: z.string().describe("The text to append (an empty string leaves the file unchanged)."),
    },
    handler: "append_file",
  },

  {
    name: "create_directory",
    description: () =>
      templateText(`
Create a directory. Recursive by default — missing parents are created too.
`),
    parameters: {
      path: z.string().min(1).describe("Directory to create — absolute, or relative to an allowed root."),
      recursive: z.boolean().optional().describe("Create missing parents too (default true)."),
    },
    handler: "create_directory",
  },

  {
    name: "move",
    description: () =>
      templateText(`
Rename or move a file or directory (the same operation — renaming is moving within one directory).
Both paths are scoped to the allowed roots. The destination must NOT exist (move never overwrites) and its parent directory must exist (use create_directory first).
An allowed root itself can never be moved, and a directory cannot be moved into itself.
`),
    parameters: {
      path: z.string().min(1).describe("The file or directory to move — absolute, or relative to an allowed root."),
      newPath: z
        .string()
        .min(1)
        .describe("Destination path — absolute, or relative to an allowed root. Must not exist."),
    },
    handler: "move",
  },

  // ── Destructive tools (registered only when the toggle is ON) ───────────
  //
  // Chat-F fix preserved: arg-less tools MUST declare `parameters: {}` (an
  // omitted field crashes the SDK's tool() wrapper at call time). The `{}`
  // entries below are load-bearing, not cosmetic.

  {
    name: "delete_file",
    description: () =>
      templateText(`
Delete a file. Refuses directories (use delete_directory) and anything outside the allowed roots.
`),
    parameters: {
      path: z.string().min(1).describe("File to delete — absolute, or relative to an allowed root."),
    },
    gatedBy: "enableDelete",
    handler: "delete_file",
  },

  {
    name: "delete_directory",
    description: () =>
      templateText(`
Delete a directory. Non-empty directories require recursive=true, which deletes everything inside — this cannot be undone. Refuses to delete an allowed root itself. Symlinks inside are removed as links (never followed).
`),
    parameters: {
      path: z.string().min(1).describe("Directory to delete — absolute, or relative to an allowed root."),
      recursive: z.boolean().optional().describe("Delete non-empty directories too (default false)."),
    },
    gatedBy: "enableDelete",
    handler: "delete_directory",
  },

  {
    name: "grep",
    description: (config) =>
      templateText(`
Search file contents under the allowed roots for a regular expression. Returns 'path:line: content' matches (capped at ${config.maxSearchResults} per call; long lines truncated).
Skips ignored directories (node_modules, .git, …), binary files, and files over the size limit. Symlinks are never followed.
Omit path to search every allowed root; pass include (a glob, e.g. '*.swift') to filter which files are searched.
`),
    parameters: {
      pattern: z.string().min(1).describe("Regular expression to search for."),
      path: z
        .string()
        .optional()
        .describe("File or directory to search. Omit to search every allowed root."),
      ignoreCase: z.boolean().optional().describe("Case-insensitive matching (default false)."),
      include: z
        .string()
        .optional()
        .describe("Optional glob to filter files, e.g. '*.swift' (name match at any depth) or 'src/**/*.ts' (path match)."),
    },
    handler: "grep",
  },

  {
    name: "glob",
    description: (config) =>
      templateText(`
Find files whose paths match a glob pattern (e.g. '**/*.swift', 'src/*.ts'). Supports *, **, ?, [class], {a,b}.
A pattern WITHOUT '/' matches the file's name at any depth; a pattern WITH '/' matches the path relative to the search base. Case-sensitive.
Omit path to search every allowed root. Results capped (${config.maxSearchResults} per call).
`),
    parameters: {
      pattern: z.string().min(1).describe("Glob pattern, e.g. '**/*.swift'."),
      path: z.string().optional().describe("Directory to search. Omit to search every allowed root."),
    },
    handler: "glob",
  },

  // Boundary report: the allowed roots ARE the accessible boundary. Always
  // registered (it is how the model discovers the boundary).
  {
    name: "list_allowed_directories",
    description: () =>
      templateText(`
List the allowed roots — the accessible boundary every path-bearing tool is scoped to. Call this when you need to know what is accessible, or to pick which root to search.
`),
    parameters: {},
    handler: "list_allowed_directories",
  },
];

/**
 * The tools a given config activates, in registration order. Core tools
 * (no `gatedBy`) are always included; gated tools are included only when
 * their toggle is true. This is the enforcement-by-omission filter — a
 * disabled feature's tool is ABSENT from the returned list, so the model
 * cannot see or call it.
 */
export function selectTools(config: ResolvedConfig): ToolSpec[] {
  return TOOL_SPECS.filter((spec) => spec.gatedBy === undefined || config[spec.gatedBy] === true);
}