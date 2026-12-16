#!/usr/bin/env node
/**
 * Stand-alone MCP server executable — the package's `bin` entry.
 *
 * src/mcp/server.ts guards auto-start behind `require.main === module`, so
 * importing that module has NO side effects (the headless tests and any
 * embedder rely on this). This wrapper is the one place that DOES start the
 * server: it calls `main()` explicitly, with the same fatal-error handling
 * as the guard (stderr + exit 1), so behavior is identical whether the
 * module is executed directly (`node dist/mcp/server.js`, `npx tsx
 * src/mcp/server.ts`) or through the installed bin (`fs-access`, or
 * `node .../dist/mcp/bin.js`).
 *
 * The shebang on line 1 is preserved verbatim by tsc, so the compiled
 * dist/mcp/bin.js is directly executable.
 *
 * stdout carries JSON-RPC ONLY (parity invariant — all diagnostics go to
 * stderr; set FSA_DEBUG=1 for engine status + a config dump). Env config:
 * see src/mcp/configEnv.ts and the README env-var table.
 */
import { main } from "./server";

main().catch((e: unknown) => {
  process.stderr.write(
    `[fs-access] fatal: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`,
  );
  process.exit(1);
});