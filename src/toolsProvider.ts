import { tool, type ToolsProviderController } from "@lmstudio/sdk";
import { configSchematics } from "./config";
import { createFsEngine } from "./core/fsEngine";
import { selectTools } from "./core/toolSpecs";
import type { ResolvedConfig } from "./core/types";
import { asStringArray, numOr } from "./core/util";

/**
 * LM Studio tools provider — a thin adapter over the client-agnostic core.
 *
 * The curated tool table (`src/core/toolSpecs.ts`) and the execution engine
 * (`src/core/fsEngine.ts`) are shared with the standalone MCP server. This
 * file only does the LM Studio-specific wiring:
 *
 *   1. Read the per-chat config from the LM Studio settings UI and normalize
 *      it into the core's `ResolvedConfig`.
 *   2. Build the engine for that config (the allowed roots are canonicalised
 *      here, once).
 *   3. Register the config-selected tools — `selectTools` applies the
 *      enforcement-by-omission gating — as LM Studio `tool()` objects, each
 *      implementation delegating to the engine.
 *
 * The roots scoping, symlink defenses, caps, truncation, and line-based
 * read/edit contract all live in the core and are unchanged by this wiring.
 * Config is read once at provider-build time; toggles apply when the
 * provider is rebuilt (next chat / next generation, per LM Studio's plugin
 * lifecycle).
 */
export async function toolsProvider(ctl: ToolsProviderController) {
  const raw = ctl.getPluginConfig(configSchematics);

  const config: ResolvedConfig = {
    allowedRoots: asStringArray(raw.get("allowedRoots")),
    maxReadLines: numOr(raw.get("maxReadLines"), 400),
    maxResultChars: numOr(raw.get("maxResultChars"), 12_000),
    maxLineChars: numOr(raw.get("maxLineChars"), 500),
    maxFileSizeBytes: numOr(raw.get("maxFileSizeMB"), 10) * 1024 * 1024,
    maxSearchResults: numOr(raw.get("maxSearchResults"), 100),
    ignoredDirectories: asStringArray(raw.get("ignoredDirectories")),
    enableDelete: raw.get("enableDelete") === true,
  };

  const engine = createFsEngine(config);

  return selectTools(config).map((spec) =>
    tool({
      name: spec.name,
      description: spec.description(config),
      parameters: spec.parameters,
      implementation: (args, ctx) => engine.run(spec.handler, args, ctx),
    }),
  );
}