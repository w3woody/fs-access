import { createFsEngine } from "../core/fsEngine";
import { selectTools } from "../core/toolSpecs";
import type { ResolvedConfig } from "../core/types";
import { envFlag, resolveConfigFromEnv } from "./configEnv";

/**
 * Standalone stdio MCP server frontend — the Goose-facing entry point.
 *
 * One package, two entry points, shared client-agnostic core (the settled
 * architecture, inherited from xcode-readonly): this file is the MCP twin of
 * src/toolsProvider.ts. Both frontends consume the SAME curated tool table
 * (src/core/toolSpecs.ts) and the SAME execution engine
 * (src/core/fsEngine.ts), so the roots scoping, symlink defenses, caps,
 * truncation, and every pinned wording are inherited byte-for-byte — the
 * security-critical curation is never forked.
 *
 * Frontend parity decisions (inherited from xcode-readonly):
 *   - Tool errors are returned as ORDINARY text content (the engine returns
 *     "Error: …" strings and never throws) — MCP `isError` is deliberately
 *     NOT used, exactly as in the LM Studio frontend.
 *   - Truncation wording is the plugin's verbatim ("raise 'Max read lines'
 *     in the plugin settings") — not branched per client.
 *
 * Import style: the SDK is imported DYNAMICALLY (type-check-clean under
 * module: NodeNext; the package stays CommonJS). stdout carries JSON-RPC
 * ONLY. Diagnostics (FSA_DEBUG=1) go to stderr.
 */

/** Advertised MCP server identity (keep SERVER_VERSION in sync with package.json). */
export const SERVER_NAME = "fs-access";
export const SERVER_VERSION = "1.0.0";

/** Optional runner status sink (LM Studio parity: progress reporting). */
export interface RunnerCtx {
  status?: (s: string) => void;
}

/**
 * Build an McpServer with the curated tool set registered for `config`.
 *
 * Registration mirrors src/toolsProvider.ts exactly:
 *   - `selectTools(config)` — the enforcement-by-omission filter (a disabled
 *     feature's tool is ABSENT from the list, never merely refused).
 *   - `spec.description(config)` — the same config-interpolated descriptions.
 *   - Every tool dispatches through the same engine `run()`.
 *
 * `inputSchema` is ALWAYS passed — `{}` for arg-less tools — preserving the
 * chat-F invariant (every tool gets an explicit, possibly-empty, input
 * schema; the SDK then always invokes the handler with `(args, extra)`).
 */
export async function buildServer(config: ResolvedConfig, ctx: RunnerCtx = {}) {
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");

  const engine = createFsEngine(config);
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  for (const spec of selectTools(config)) {
    const { name, parameters, handler } = spec;
    const description = spec.description(config);

    server.registerTool(name, { description, inputSchema: parameters }, async (args) => {
      // The engine never throws (it returns "Error: …" strings — every
      // failure path is a caught exception turned into text), so results
      // flatten to ordinary text content with no isError: exact LM Studio
      // parity.
      const out = await engine.run(handler, args, ctx);
      return { content: [{ type: "text" as const, text: out }] };
    });
  }

  return server;
}

/**
 * stdio entry point: env config → buildServer → StdioServerTransport.
 *
 * With FSA_DEBUG=1 the resolved config and the selected tool list are dumped
 * to stderr at startup, and the engine's status messages stream there.
 *
 * Lifecycle: `connect` resolves once the transport is listening; the process
 * then lives as long as the client keeps the stdio pipes open. When the
 * client closes them, stdin hits EOF, the transport closes, and the event
 * loop drains — the process exits naturally.
 */
export async function main(): Promise<void> {
  const config = resolveConfigFromEnv();
  const debug = envFlag(process.env.FSA_DEBUG);
  const ctx: RunnerCtx = debug
    ? { status: (s) => process.stderr.write(`[fs-access] ${s}\n`) }
    : {};

  if (debug) {
    process.stderr.write(`[fs-access] config: ${JSON.stringify(config)}\n`);
    process.stderr.write(
      `[fs-access] tools: ${selectTools(config).map((t) => t.name).join(", ")}\n`,
    );
  }

  const server = await buildServer(config, ctx);

  const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
  await server.connect(new StdioServerTransport());
}

// Direct execution (`node dist/mcp/server.js`, `npx tsx src/mcp/server.ts`):
// start the server. Importing this module (tests, the bin wrapper) does NOT
// auto-start.
if (require.main === module) {
  main().catch((e: unknown) => {
    process.stderr.write(
      `[fs-access] fatal: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`,
    );
    process.exit(1);
  });
}