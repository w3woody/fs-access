import type { ResolvedConfig } from "../core/types";
import { DEFAULT_IGNORED_DIRECTORIES } from "../core/types";
import { numOr } from "../core/util";

/**
 * Environment-variable → ResolvedConfig adapter for the standalone MCP
 * server (the Goose-facing frontend).
 *
 * The LM Studio frontend reads its config from the plugin settings UI
 * (src/config.ts); this file is the MCP frontend's equivalent — the same
 * knobs expressed as environment variables, so a stdio client (Goose, MCP
 * Inspector, …) can configure the server without a settings UI:
 *
 *   FSA_ALLOWED_ROOTS          `;`-separated allowed roots      (default: empty — fail closed)
 *   FSA_MAX_READ_LINES         read_file per-call line cap      (default 400)
 *   FSA_MAX_RESULT_CHARS       hard per-result char cap         (default 12000)
 *   FSA_MAX_LINE_CHARS         per-line char cap                (default 500)
 *   FSA_MAX_FILE_SIZE_MB       per-file size cap                (default 10)
 *   FSA_MAX_SEARCH_RESULTS     grep/glob result cap             (default 100)
 *   FSA_IGNORED_DIRECTORIES    `;`-separated ignore list        (default: node_modules;.git;dist;build)
 *   FSA_ENABLE_DELETE          1/true/yes/on → delete tools     (default off)
 *   FSA_DEBUG                  1/true/yes/on → status + config dump → stderr
 *
 * Defaults mirror the LM Studio plugin's defaults (src/config.ts) exactly —
 * including the fail-closed roots default and the all-off delete toggle
 * (enforcement by omission: a disabled feature's tools are never registered,
 * never merely refused at call time).
 *
 * Numeric values go through the core's `numOr`: an unparsable, non-positive,
 * or non-finite value silently falls back to the default, matching the
 * plugin's tolerance. (The plugin UI's slider ranges are UI constraints, not
 * core constraints; env values are validated only as "positive finite
 * number".) Plain decimal integers/floats only — `Number()` semantics.
 *
 * List entries are absolute directory paths; entries are `;`-separated (a
 * `;` inside a path is pathological and unsupported — documented
 * limitation). For FSA_IGNORED_DIRECTORIES, UNSET means the default list;
 * an explicitly empty value means "ignore nothing".
 *
 * This module is pure (no I/O; the env record is a parameter), so it is
 * directly unit-testable — see test/selfcheck.ts.
 */

/** Mirrors the plugin default (src/config.ts: maxReadLines). */
export const DEFAULT_MAX_READ_LINES = 400;
/** Mirrors the plugin default (src/config.ts: maxResultChars). */
export const DEFAULT_MAX_RESULT_CHARS = 12_000;
/** Mirrors the plugin default (src/config.ts: maxLineChars). */
export const DEFAULT_MAX_LINE_CHARS = 500;
/** Mirrors the plugin default (src/config.ts: maxFileSizeMB). */
export const DEFAULT_MAX_FILE_SIZE_MB = 10;
/** Mirrors the plugin default (src/config.ts: maxSearchResults). */
export const DEFAULT_MAX_SEARCH_RESULTS = 100;

/** Truthy flag parsing for env vars: 1/true/yes/on (case-insensitive, trimmed). Anything else (including unset) is false. */
export function envFlag(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const v = raw.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

/** Numeric env parsing with the core's numOr fallback semantics. */
function envNum(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  return numOr(Number(raw), fallback);
}

/** `;`-separated list parsing; empty/whitespace entries are dropped. */
function envList(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  return raw
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** Build the core's ResolvedConfig from an env record (default: process.env). */
export function resolveConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): ResolvedConfig {
  const ignoredRaw = env.FSA_IGNORED_DIRECTORIES;
  return {
    allowedRoots: envList(env.FSA_ALLOWED_ROOTS),
    maxReadLines: envNum(env.FSA_MAX_READ_LINES, DEFAULT_MAX_READ_LINES),
    maxResultChars: envNum(env.FSA_MAX_RESULT_CHARS, DEFAULT_MAX_RESULT_CHARS),
    maxLineChars: envNum(env.FSA_MAX_LINE_CHARS, DEFAULT_MAX_LINE_CHARS),
    maxFileSizeBytes: envNum(env.FSA_MAX_FILE_SIZE_MB, DEFAULT_MAX_FILE_SIZE_MB) * 1024 * 1024,
    maxSearchResults: envNum(env.FSA_MAX_SEARCH_RESULTS, DEFAULT_MAX_SEARCH_RESULTS),
    // UNSET → the default list; explicitly empty → ignore nothing.
    ignoredDirectories:
      ignoredRaw === undefined ? [...DEFAULT_IGNORED_DIRECTORIES] : envList(ignoredRaw),
    enableDelete: envFlag(env.FSA_ENABLE_DELETE),
  };
}