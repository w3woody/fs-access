/**
 * Result truncation — the point is to keep local-model context small.
 * Head-truncation with an explicit marker: for code work the beginning of a
 * file / the first matches usually matter most. (Mid/tail-biased truncation
 * is a possible future refinement.)
 *
 * Wording mirrors xcode-readonly's truncate.ts deliberately (the setting
 * names it references — 'Max read lines' / 'Max result characters' — exist
 * in this plugin's settings too), so both plugins' truncation markers read
 * identically to the model.
 */
export function truncateResult(text: string, maxChars: number, maxLines?: number): string {
  let out = text ?? "";

  if (maxLines !== undefined && maxLines > 0 && out.length > 0) {
    const lines = out.split("\n");
    if (lines.length > maxLines) {
      out =
        lines.slice(0, maxLines).join("\n") +
        `\n… [truncated: ${lines.length - maxLines} more lines — raise 'Max read lines' in the plugin settings if you need them]`;
    }
  }

  if (out.length > maxChars) {
    out =
      out.slice(0, maxChars) +
      `\n… [truncated: ${out.length - maxChars} more characters — raise 'Max result characters' in the plugin settings if you need them]`;
  }

  return out;
}