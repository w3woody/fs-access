/**
 * Glob pattern -> RegExp compilation.
 *
 * Supported syntax:
 *   *        — any run of characters WITHIN one path segment
 *   **       — any number of path segments, as a whole segment. A leading
 *              double-star segment followed by a slash (the globstar form)
 *              additionally matches ZERO directories, so it matches both
 *              "a.swift" and "src/deep/a.swift" for swift-file patterns.
 *   ?        — exactly one character (not a separator)
 *   [abc]    — character class; [a-z] ranges; leading `!` or `^` negates
 *              ([!abc] -> [^abc])
 *   {a,b}    — alternation (nesting supported; one level of commas at a
 *              time via recursion)
 *
 * (Docblock note: the literal globstar-slash sequence is deliberately NOT
 * written out here — a star-star-slash inside a block comment would
 * terminate the comment. The compiler below handles it normally.)
 *
 * Anything else is matched literally (regex metacharacters are escaped).
 * Matching is CASE-SENSITIVE and FULL-match anchored — the caller decides
 * WHAT string to test (a relative path, or a basename, depending on the
 * pattern's shape; see the glob tool's description for the semantics).
 */

interface ClassRead {
  regex: string;
  next: number;
}

interface AltRead {
  regex: string;
  next: number;
}

/** Escape a single regex metacharacter for literal matching. */
function escapeChar(c: string): string {
  return "\\^$.|*+?()[]{}".includes(c) ? `\\${c}` : c;
}

/**
 * Read a `[...]` character class starting at `start` (pattern[start] === "[").
 * Returns null when there is no closing `]` (the "[" is then literal).
 */
function readCharClass(pattern: string, start: number): ClassRead | null {
  let i = start + 1;
  let negated = false;
  if (pattern[i] === "!" || pattern[i] === "^") {
    negated = true;
    i++;
  }
  let body = "";
  let closed = false;
  while (i < pattern.length) {
    const c = pattern[i] as string;
    if (c === "]" && body.length > 0) {
      closed = true;
      i++;
      break;
    }
    if (c === "\\") {
      const nxt = pattern[i + 1];
      if (nxt === undefined) {
        body += "\\\\";
        i++;
        continue;
      }
      // Escape only what is meaningful inside a regex class; otherwise the
      // character stands for itself (JS Annex-B tolerance for `\a` etc.).
      body += "\\^]-[\\".includes(nxt) ? `\\${nxt}` : nxt;
      i += 2;
      continue;
    }
    body += c;
    i++;
  }
  if (!closed) return null;
  return { regex: `[${negated ? "^" : ""}${body}]`, next: i };
}

/**
 * Read a `{a,b,...}` alternation starting at `start` (pattern[start] === "{").
 * Returns null when there is no matching `}` (the "{" is then literal).
 */
function readAlternation(pattern: string, start: number): AltRead | null {
  let depth = 0;
  let end = -1;
  for (let i = start; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  if (end < 0) return null;
  const inner = pattern.slice(start + 1, end);
  // Split on top-level commas (respecting nested braces).
  const alts: string[] = [];
  let depth2 = 0;
  let cur = "";
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i] as string;
    if (c === "{") depth2++;
    else if (c === "}") depth2--;
    if (c === "," && depth2 === 0) {
      alts.push(cur);
      cur = "";
    } else {
      cur += c;
    }
  }
  alts.push(cur);
  const sources = alts.map((a) => globToSource(a));
  return { regex: `(?:${sources.join("|")})`, next: end + 1 };
}

/** Compile a glob pattern into its regex SOURCE (unanchored). */
function globToSource(pattern: string): string {
  let out = "";
  let i = 0;
  const n = pattern.length;
  while (i < n) {
    const c = pattern[i] as string;
    if (c === "*") {
      let stars = 0;
      while (pattern[i + stars] === "*") stars++;
      i += stars;
      if (stars >= 2) {
        if (pattern[i] === "/") {
          // Globstar followed by a slash: zero or more directory segments.
          out += "(?:[^/]*/)*";
          i++; // consume the slash
        } else {
          // Bare globstar (end of pattern, or adjacent to non-slash chars) —
          // match anything, separators included.
          out += ".*";
        }
      } else {
        out += "[^/]*";
      }
      continue;
    }
    if (c === "?") {
      out += "[^/]";
      i++;
      continue;
    }
    if (c === "[") {
      const cls = readCharClass(pattern, i);
      if (cls === null) {
        out += "\\[";
        i++;
        continue;
      }
      out += cls.regex;
      i = cls.next;
      continue;
    }
    if (c === "{") {
      const alt = readAlternation(pattern, i);
      if (alt === null) {
        out += "\\{";
        i++;
        continue;
      }
      out += alt.regex;
      i = alt.next;
      continue;
    }
    out += escapeChar(c);
    i++;
  }
  return out;
}

/** Compile a glob pattern into a full-match, case-sensitive RegExp. */
export function globToRegex(pattern: string): RegExp {
  const source = globToSource(pattern.trim());
  return new RegExp(`^(?:${source})$`);
}