/**
 * Post-build frontend-parity check — the mechanical enforcement of
 * TESTING.md's parity invariant: the stand-alone MCP server must advertise
 * a tool surface IDENTICAL to the curated tool table (src/core/toolSpecs.ts)
 * that both frontends consume.
 *
 * Unlike test/selfcheck.ts (core-only, no SDK, no build needed), this script
 * exercises the BUILT MCP frontend end to end over real stdio:
 *
 *   1. spawns `node dist/mcp/bin.js` with a NON-DEFAULT env config (so the
 *      check also proves description interpolation parity),
 *   2. performs the JSON-RPC handshake + tools/list,
 *   3. diffs names, ORDER, descriptions (byte-for-byte), and input schemas
 *      (property keys, JSON types, required list) against TOOL_SPECS +
 *      selectTools for the SAME resolved config,
 *   4. pins the stdout-purity invariant (every stdout line is JSON) and the
 *      no-isError contract (an out-of-roots call returns an "Error: …"
 *      string as ORDINARY text content),
 *   5. repeats tools/list with FSA_ENABLE_DELETE=1 — 13 tools over the wire
 *      (enforcement by omission, observed from the client side).
 *
 * Requires a prior `npm run build` (it runs dist/mcp/bin.js). Run:
 *     npx tsx test/parity.ts
 * Exits 0 on success, 1 otherwise.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { TOOL_SPECS, selectTools } from "../src/core/toolSpecs";
import { resolveConfigFromEnv } from "../src/mcp/configEnv";
import type { ToolSpec } from "../src/core/types";
import type { ZodTypeAny } from "zod";

// ── Tiny assertion harness (selfcheck.ts's, deliberately duplicated: this
// script must stay runnable without the selfcheck module graph) ────────────

let passed = 0;
let failed = 0;

function check(name: string, ok: boolean, detail = ""): void {
  if (ok) {
    passed++;
    console.log(`  ok    ${name}`);
  } else {
    failed++;
    console.log(`  FAIL  ${name}${detail ? `\n          ${detail}` : ""}`);
  }
}

function section(title: string): void {
  console.log(`\n${title}`);
}

/** Order-insensitive deep equality for the plain objects/arrays used here. */
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  if (a !== null && b !== null && typeof a === "object" && typeof b === "object") {
    const ka = Object.keys(a).sort();
    const kb = Object.keys(b).sort();
    if (ka.length !== kb.length || ka.some((k, i) => k !== kb[i])) return false;
    return ka.every((k) => deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
  }
  return false;
}

/** True when the zod schema is (wrapped in) ZodOptional — i.e. not required. */
function isOptionalSchema(schema: ZodTypeAny): boolean {
  let s: ZodTypeAny = schema;
  let optional = false;
  while ((s._def.typeName as string) === "ZodOptional") {
    optional = true;
    s = (s._def as { innerType: ZodTypeAny }).innerType;
  }
  return optional;
}

/** The sorted parameter names that MUST appear in the JSON-schema required list. */
function requiredParamNames(spec: ToolSpec): string[] {
  return Object.entries(spec.parameters)
    .filter(([, schema]) => !isOptionalSchema(schema))
    .map(([name]) => name)
    .sort();
}

/**
 * Expected JSON-Schema type per parameter name (the zod→JSON-Schema mapping
 * the MCP SDK applies). Keyed by parameter name — the names are consistent
 * across the tool table.
 */
const EXPECTED_JSON_TYPES: Record<string, string> = {
  path: "string",
  content: "string",
  newPath: "string",
  pattern: "string",
  include: "string",
  startLine: "integer",
  endLine: "integer",
  recursive: "boolean",
  ignoreCase: "boolean",
  edits: "array",
};

// ── A minimal stdio JSON-RPC client (no MCP SDK — the wire IS the contract) ─

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number;
  result?: Record<string, unknown>;
  error?: { message?: string };
}

interface McpTool {
  name: string;
  description?: string;
  inputSchema?: {
    type?: string;
    properties?: Record<string, { type?: string }>;
    required?: string[];
  };
}

interface McpCallResult {
  content?: Array<{ type?: string; text?: string }>;
  isError?: boolean;
}

class StdioMcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private buf = "";
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (m: JsonRpcResponse) => void; reject: (e: Error) => void }>();
  /** False if ANY stdout line failed to parse as JSON (the purity invariant). */
  stdoutPure = true;

  constructor(binPath: string, env: NodeJS.ProcessEnv) {
    this.child = spawn(process.execPath, [binPath], { env, stdio: ["pipe", "pipe", "pipe"] });
    this.child.stdout.on("data", (chunk: Buffer) => this.onStdout(chunk.toString("utf8")));
    // stderr carries diagnostics (FSA_DEBUG) — discarded; purity is about stdout.
    this.child.stderr.on("data", () => {});
    this.child.on("exit", () => {
      for (const p of this.pending.values()) p.reject(new Error("server exited before responding"));
      this.pending.clear();
    });
  }

  private onStdout(text: string): void {
    this.buf += text;
    let nl: number;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      if (line.trim() === "") continue;
      let msg: JsonRpcResponse;
      try {
        msg = JSON.parse(line) as JsonRpcResponse;
      } catch {
        this.stdoutPure = false; // stdout carried non-JSON-RPC — invariant broken
        continue;
      }
      const id = msg.id;
      if (typeof id === "number" && this.pending.has(id)) {
        this.pending.get(id)!.resolve(msg);
        this.pending.delete(id);
      }
    }
  }

  private write(obj: unknown): void {
    this.child.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  request(method: string, params: unknown): Promise<JsonRpcResponse> {
    const id = this.nextId++;
    return new Promise((res, rej) => {
      this.pending.set(id, { resolve: res, reject: rej });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string): void {
    this.write({ jsonrpc: "2.0", method });
  }

  /** initialize + initialized + tools/list; returns the advertised tools. */
  async handshakeAndList(): Promise<{ tools: McpTool[]; serverName: string }> {
    const init = await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "fs-access-parity", version: "0.0.0" },
    });
    if (init.error) throw new Error(`initialize failed: ${init.error.message}`);
    const serverName =
      ((init.result as { serverInfo?: { name?: string } } | undefined)?.serverInfo?.name) ?? "";
    this.notify("notifications/initialized");
    const list = await this.request("tools/list", {});
    if (list.error) throw new Error(`tools/list failed: ${list.error.message}`);
    const tools = ((list.result as { tools?: McpTool[] } | undefined)?.tools) ?? [];
    return { tools, serverName };
  }

  async call(name: string, args: Record<string, unknown>): Promise<McpCallResult> {
    const res = await this.request("tools/call", { name, arguments: args });
    if (res.error) throw new Error(`tools/call ${name} failed: ${res.error.message}`);
    return (res.result as McpCallResult | undefined) ?? {};
  }

  close(): void {
    this.child.stdin.end();
    this.child.kill();
  }
}

// ── The check body ─────────────────────────────────────────────────────────

const timeout = setTimeout(() => {
  console.error("\nPARITY CHECK TIMED OUT (20s) — is dist/mcp/bin.js current?");
  process.exit(1);
}, 20_000);

(async () => {
  const binPath = resolve(__dirname, "..", "dist", "mcp", "bin.js");
  if (!existsSync(binPath)) {
    console.error("dist/mcp/bin.js not found — run `npm run build` first (parity checks the BUILT frontend).");
    process.exit(1);
  }

  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "fs-access-parity-")));
  writeFileSync(join(scratch, "file.txt"), "hello\n");

  try {
    // NON-DEFAULT caps: the expected descriptions are built from the SAME
    // resolved config, so this also proves interpolation parity.
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      FSA_ALLOWED_ROOTS: scratch,
      FSA_MAX_READ_LINES: "123",
      FSA_MAX_SEARCH_RESULTS: "7",
    };
    const config = resolveConfigFromEnv(env);

    section("MCP frontend: default config (delete toggle off)");
    const client = new StdioMcpClient(binPath, env);
    const { tools, serverName } = await client.handshakeAndList();

    check("server identity", serverName === "fs-access", `got "${serverName}"`);
    check(
      "advertises exactly the selected tools (11, delete ABSENT)",
      tools.length === 11 && !tools.some((t) => t.name.startsWith("delete_")),
      `got [${tools.map((t) => t.name).join(", ")}]`,
    );

    const expected = selectTools(config);
    check(
      "names in the same registration order",
      deepEqual(tools.map((t) => t.name), expected.map((s) => s.name)),
      `got [${tools.map((t) => t.name).join(", ")}]`,
    );

    for (const spec of expected) {
      const t = tools.find((x) => x.name === spec.name);
      check(
        `${spec.name}: description byte-identical to TOOL_SPECS`,
        t?.description === spec.description(config),
        `got ${JSON.stringify(t?.description?.slice(0, 80))}`,
      );
      const schema = t?.inputSchema;
      check(`${spec.name}: inputSchema is an object schema`, schema?.type === "object", `got "${schema?.type}"`);
      const props = schema?.properties ?? {};
      check(
        `${spec.name}: property keys match the zod parameters`,
        deepEqual(Object.keys(props).sort(), Object.keys(spec.parameters).sort()),
        `got [${Object.keys(props).join(", ")}]`,
      );
      for (const [pname, jsonType] of Object.entries(EXPECTED_JSON_TYPES)) {
        if (!(pname in spec.parameters)) continue;
        check(
          `${spec.name}.${pname}: JSON type '${jsonType}'`,
          props[pname]?.type === jsonType,
          `got '${props[pname]?.type}'`,
        );
      }
      check(
        `${spec.name}: required list matches the non-optional parameters`,
        deepEqual([...(schema?.required ?? [])].sort(), requiredParamNames(spec)),
        `got [${(schema?.required ?? []).join(", ")}]`,
      );
    }

    section("MCP frontend: error-content + stdout-purity contracts");
    const callRes = await client.call("read_file", { path: join(tmpdir(), "definitely-outside-fs-access.txt") });
    const text = callRes.content?.[0]?.text ?? "";
    check("out-of-roots call returns an 'Error: …' string", text.startsWith("Error:"), text.slice(0, 120));
    check("no MCP isError — errors are ordinary text content", callRes.isError !== true);
    check("stdout carried JSON-RPC only (every line parsed)", client.stdoutPure);
    client.close();

    section("MCP frontend: delete toggle on (enforcement by omission, over the wire)");
    const delClient = new StdioMcpClient(binPath, { ...env, FSA_ENABLE_DELETE: "1" });
    const { tools: delTools } = await delClient.handshakeAndList();
    check(
      "FSA_ENABLE_DELETE=1 -> all 13 tools, in TOOL_SPECS order",
      deepEqual(delTools.map((t) => t.name), TOOL_SPECS.map((t) => t.name)),
      `got [${delTools.map((t) => t.name).join(", ")}]`,
    );
    delClient.close();
  } catch (e) {
    console.error("PARITY CHECK CRASHED:", e);
    process.exitCode = 1;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    clearTimeout(timeout);
  }

  console.log(`\n${"=".repeat(64)}`);
  console.log(`${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.log("PARITY CHECK FAILED — the built MCP frontend has drifted from the tool table.");
    process.exit(1);
  } else {
    console.log("PARITY CHECK PASSED — the built MCP frontend matches the curated tool table.");
  }
  process.exit(process.exitCode ?? 0);
})().catch((e: unknown) => {
  console.error("PARITY CHECK CRASHED:", e);
  process.exit(1);
});