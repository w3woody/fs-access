import type { ZodTypeAny } from "zod";

/**
 * Client-agnostic resolved configuration.
 *
 * Both frontends — the LM Studio tools provider and the standalone MCP
 * server — build one of these from their native config source (LM Studio
 * settings UI / environment variables) and hand it to the core. The core
 * never reads config directly; it only consumes this shape. That is what
 * keeps the core (and therefore the MCP server) free of any host-SDK
 * dependency, notably `@lmstudio/sdk`.
 *
 * Numeric fields are expected to be pre-validated positive numbers (the
 * frontends apply `numOr` when building this). Toggle fields are plain
 * booleans; gating is enforcement-by-omission — a disabled feature's tools
 * are never registered (see `selectTools`), not merely refused at call time.
 */
export interface ResolvedConfig {
  /**
   * Raw allowed-root entries (absolute directory paths). THE ACCESSIBLE
   * BOUNDARY: every path-bearing tool is scoped to these roots. Empty =
   * fail closed (every file tool refuses with a clear message).
   */
  allowedRoots: string[];
  /** read_file per-call line cap (paging via startLine/endLine). */
  maxReadLines: number;
  /** Hard character cap on any single tool result, regardless of tool. */
  maxResultChars: number;
  /** Per-line character cap in read_file/grep output. */
  maxLineChars: number;
  /** Files larger than this are refused (read/edit) or skipped (grep/glob). */
  maxFileSizeBytes: number;
  /** Cap on grep matches / glob results per call. */
  maxSearchResults: number;
  /** Directory basenames skipped by grep/glob at any depth. */
  ignoredDirectories: string[];
  /** Gates delete_file + delete_directory (enforcement by omission). */
  enableDelete: boolean;
}

/** Config keys that gate an optional tool (all boolean toggles). */
export type ToggleKey = "enableDelete";

/**
 * The local operation the engine dispatches on — one handler per tool.
 * Unlike xcode-readonly (which maps tools onto an upstream bridge), every
 * fs-access tool is implemented locally; the handler name is the stable
 * contract between the tool table and the engine.
 */
export type FsHandler =
  | "read_file"
  | "read_directory"
  | "stat"
  | "write_file"
  | "edit_file"
  | "append_file"
  | "create_directory"
  | "move"
  | "delete_file"
  | "delete_directory"
  | "grep"
  | "glob"
  | "list_allowed_directories";

/**
 * One model-facing tool definition — the single source of truth shared by
 * both frontends. The description is a function of config because several
 * tools interpolate the result caps.
 */
export interface ToolSpec {
  name: string;
  description: (config: ResolvedConfig) => string;
  /** zod parameter schemas; `{}` (required, not omitted) for arg-less tools */
  parameters: Record<string, ZodTypeAny>;
  /** if set, the tool is registered only when this toggle is true */
  gatedBy?: ToggleKey;
  /** the engine operation this tool dispatches to */
  handler: FsHandler;
}

/**
 * Default grep/glob directory-ignore list (matched by basename at any
 * depth). Deliberately non-empty — search hygiene for typical project
 * trees out of the box; users can replace the list in the settings.
 */
export const DEFAULT_IGNORED_DIRECTORIES: string[] = ["node_modules", ".git", "dist", "build"];