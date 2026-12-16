import { readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Directory enumeration for grep/glob.
 *
 * SAFETY RULES (both protect the roots boundary):
 *   - symlinks are NEVER followed: symlinked directories are not descended
 *     (a walk cannot escape the roots or loop forever through a cycle), and
 *     symlinked files are not collected (their targets may lie outside the
 *     roots). read_file/edit_file resolve symlinks explicitly with the
 *     roots guard; search walks deliberately do not.
 *   - ignored directory basenames are skipped at any depth.
 *
 * Deterministic: results are sorted by absolute path.
 */

export interface WalkResult {
  /** Absolute file paths (symlinks excluded). Sorted. */
  files: string[];
  /** True when the file cap was hit (the walk stopped early). */
  truncated: boolean;
}

/** Hard cap on enumerated files per base (defensive against pathological trees). */
const FILE_CAP = 100_000;

/**
 * Enumerate files under `base` (the base itself is always searched, even if
 * its name is in the ignore list — it was addressed explicitly).
 */
export function collectFiles(base: string, ignoredDirectories: Set<string>): WalkResult {
  const files: string[] = [];
  let truncated = false;
  const stack: string[] = [base];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue; // unreadable directory — skip (search degrades, never crashes)
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue; // never followed, never collected
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (ignoredDirectories.has(entry.name)) continue;
        stack.push(full);
        continue;
      }
      if (entry.isFile()) {
        files.push(full);
        if (files.length >= FILE_CAP) {
          truncated = true;
          stack.length = 0;
          break;
        }
      }
      // FIFOs, sockets, devices: skipped.
    }
  }
  files.sort();
  return { files, truncated };
}