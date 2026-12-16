/**
 * Pure, client-agnostic helpers shared by the core and both frontends.
 * Nothing here imports a host SDK.
 */

/**
 * Validate a numeric config value: a positive finite number, else fallback.
 */
export function numOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * Normalize a multi-line description template into the single-line form the
 * model sees (strip leading/trailing whitespace, collapse internal
 * whitespace runs — including newlines — to single spaces). Local
 * equivalent of the @lmstudio/sdk `text` tag, kept out of the core's
 * dependency graph so the MCP path depends only on
 * `@modelcontextprotocol/sdk` + `zod`.
 */
export function templateText(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

/** Human-readable byte size for listings and headers. */
export function humanBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

/** Coerce a config value to a string array (defensive). */
export function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

/**
 * Required non-empty string argument, or null. NOTE: for arguments where
 * the EMPTY string is meaningful (write_file content, edit_file newText)
 * check `typeof args[key] === "string"` directly instead.
 */
export function strArg(args: Record<string, unknown>, key: string): string | null {
  const v = args[key];
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t.length > 0 ? t : null;
}

/**
 * Integer argument (any integer — range validation belongs to the caller),
 * or null when absent/not an integer.
 */
export function intArg(args: Record<string, unknown>, key: string): number | null {
  const v = args[key];
  return typeof v === "number" && Number.isInteger(v) ? v : null;
}

/** Boolean argument, or undefined when absent/not a boolean. */
export function boolArg(args: Record<string, unknown>, key: string): boolean | undefined {
  const v = args[key];
  return typeof v === "boolean" ? v : undefined;
}