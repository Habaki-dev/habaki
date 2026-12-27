import { closestName } from "./cli-args.js";
import { describeError, readJsonInput } from "./messages.js";
import { access } from "node:fs/promises";
import path from "node:path";
import type { PriceRule } from "./analyze/prices.js";
import { z, ZodError } from "zod";
import { DEFAULT_TOOL_POLICY, type ToolPolicyEntry } from "./ir/trace.js";
import { detectEmpiricalNativePrefixes, isNativeMcpServer, normalizeObservedToolName } from "./ingest/tool-names.js";

export const ToolPolicyEntrySchema = z.object({
  sideEffect: z.enum(["read_only", "mutating", "unknown"]).default("unknown"),
  verified: z.boolean().default(false),
  taintSource: z.boolean().optional(),
  allowedOrigins: z.array(z.string().url()).optional(),
  trustedBindingArgs: z.array(z.string().min(1)).optional(),
});

export const ModelPricingEntrySchema = z.object({
  inputPer1M: z.number().min(0),
  cachedInputPer1M: z.number().min(0).optional(),
  outputPer1M: z.number().min(0),
  cacheWritePer1M: z.number().finite().min(0).optional(),
  cacheWrite1hPer1M: z.number().finite().min(0).optional(),
});

export type ModelPricingEntry = z.infer<typeof ModelPricingEntrySchema>;

export const HabakiConfigSchema = z.object({
  version: z.literal(1),
  workspaceRoot: z.string().min(1).optional(),
  tools: z.record(z.string(), ToolPolicyEntrySchema).default({}),
  toolAliases: z.record(z.string().min(1), z.string().min(1)).optional(),
  stripToolPrefixes: z.array(z.string().min(1)).optional(),
  safeLiterals: z.array(z.string().min(1)).optional(),
  bloat: z
    .object({
      maxToolBytes: z.number().int().positive().optional(),
      p95HeadroomMultiplier: z.number().positive().optional(),
    })
    .optional(),
  pricing: z.record(z.string().min(1), ModelPricingEntrySchema).optional(),
});

export type HabakiConfig = z.infer<typeof HabakiConfigSchema> & {
  /** Resolved local catalog. Excluded from generated policy configs. */
  priceRules?: PriceRule[];
};

export const McpCatalogToolSchema = z.object({
  name: z.string().min(1),
  inputSchema: z
    .object({
      properties: z
        .record(
          z.string(),
          z
            .object({
              enum: z.array(z.unknown()).optional(),
            })
            .passthrough(),
        )
        .optional(),
    })
    .passthrough()
    .optional(),
  annotations: z
    .object({
      readOnlyHint: z.boolean().optional(),
      destructiveHint: z.boolean().optional(),
      openWorldHint: z.boolean().optional(),
    })
    .passthrough()
    .optional(),
});

export const McpCatalogSchema = z.object({
  tools: z.array(McpCatalogToolSchema),
});

export type McpCatalogFile = z.infer<typeof McpCatalogSchema>;

export function emptyConfig(): HabakiConfig {
  return {
    version: 1,
    tools: {},
  };
}

/**
 * Reads and validates one config file. With no path it returns the empty config. It does not look for
 * `./habaki.config.json` the way the CLI does, so pass that path to apply the same settings in a test.
 */
export async function loadHabakiConfig(filePath?: string): Promise<HabakiConfig> {
  return filePath ? (await readHabakiConfig(filePath)).config : emptyConfig();
}

/** loadHabakiConfig, plus one sentence for each setting that habaki doesn't know and so ignores. */
export async function readHabakiConfig(filePath: string): Promise<{ config: HabakiConfig; ignored: string[] }> {
  const raw = await readJsonInput(filePath, "configuration file");
  return { config: HabakiConfigSchema.parse(raw), ignored: describeUnknownSettings(raw as Record<string, unknown>) };
}

/**
 * A misspelled setting has no effect, so say so. The key is repeated only when it is close to a real one.
 * Any other key could be a private tool name in the wrong place, and warnings end up in CI logs.
 */
function describeUnknownSettings(raw: Record<string, unknown>): string[] {
  const found = new Set<string>();
  const look = (value: unknown, known: string[], place: string) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    for (const key of Object.keys(value)) {
      // "$schema" and "_note" are common ways to annotate JSON.
      if (known.includes(key) || /^[$_/]/.test(key)) continue;
      const close = closestName(key, known.map(name => name.toLowerCase()));
      const meant = known.find(name => name.toLowerCase() === close);
      found.add(meant ? `ignored "${key}"${place}. Did you mean "${meant}"?`
        : `ignored an unknown setting${place}. The settings there are ${known.join(", ")}.`);
    }
  };
  look(raw, Object.keys(HabakiConfigSchema.shape), "");
  look(raw.bloat, ["maxToolBytes", "p95HeadroomMultiplier"], " under bloat");
  for (const [section, schema] of [["tools", ToolPolicyEntrySchema], ["pricing", ModelPricingEntrySchema]] as const) {
    for (const entry of Object.values(raw[section] ?? {})) look(entry, Object.keys(schema.shape), ` under ${section}`);
  }
  return [...found];
}

/** What is wrong with a config that doesn't match the schema. Tool and model names are private, so they are left out. */
export function describeConfigProblem(error: unknown): string | undefined {
  if (!(error instanceof ZodError)) return undefined;
  const issues = error.issues.slice(0, 3).map(issue => ({
    ...issue,
    path: issue.path.map((part, i) => i === 1 && ["tools", "pricing", "toolAliases"].includes(String(issue.path[0])) ? "<name>" : part),
  }));
  return describeError(new ZodError(issues)).replace(/(?<!\.)$/, ".");
}

/**
 * Resolves explicit `--config <path>` or auto-detects `./habaki.config.json` in `cwd`
 * unless `noConfig` is true. Never fails when no default file is present.
 */
export async function resolveHabakiConfig(
  explicitPath?: string,
  opts?: { noConfig?: boolean; cwd?: string },
): Promise<{ config: HabakiConfig; loadedFrom?: string; ignored?: string[] }> {
  if (explicitPath) {
    return {
      ...await readHabakiConfig(explicitPath),
      loadedFrom: explicitPath,
    };
  }
  if (opts?.noConfig) {
    return { config: emptyConfig() };
  }
  const cwd = opts?.cwd ?? process.cwd();
  const candidate = path.join(cwd, "habaki.config.json");
  try {
    await access(candidate);
  } catch {
    return { config: emptyConfig() };
  }
  return {
    ...await readHabakiConfig(candidate),
    loadedFrom: path.relative(process.cwd(), candidate) || "habaki.config.json",
  };
}

export async function loadMcpCatalog(filePath?: string): Promise<McpCatalogFile | undefined> {
  if (!filePath) return undefined;
  const parsed = await readJsonInput(filePath, "MCP catalog");
  return McpCatalogSchema.parse(parsed);
}

function mergeToolPoliciesFailClosed(entries: ToolPolicyEntry[]): ToolPolicyEntry {
  if (entries.length === 1) {
    const only = entries[0]!;
    return {
      sideEffect: only.sideEffect,
      verified: only.verified,
      taintSource: only.taintSource,
      allowedOrigins: only.allowedOrigins,
      trustedBindingArgs: only.trustedBindingArgs,
    };
  }

  const sideEffect: ToolPolicyEntry["sideEffect"] = entries.some((e) => e.sideEffect === "mutating")
    ? "mutating"
    : entries.some((e) => e.sideEffect === "unknown")
      ? "unknown"
      : "read_only";
  const verified = entries.every((e) => e.verified === true);
  const taintSource = entries.some((e) => e.taintSource === true) ? true : undefined;

  const originLists = entries
    .map((e) => e.allowedOrigins)
    .filter((o): o is string[] => Array.isArray(o));
  let allowedOrigins: string[] | undefined;
  if (originLists.length === 1) {
    allowedOrigins = [...originLists[0]!];
  } else if (originLists.length > 1) {
    allowedOrigins = originLists[0]!.filter((o) => originLists.every((list) => list.includes(o)));
  }

  const trustedSet = new Set<string>();
  for (const e of entries) {
    for (const arg of e.trustedBindingArgs ?? []) trustedSet.add(arg);
  }
  const trustedBindingArgs = trustedSet.size > 0 ? [...trustedSet].sort() : undefined;

  return {
    sideEffect,
    verified,
    ...(taintSource ? { taintSource } : {}),
    ...(allowedOrigins ? { allowedOrigins } : {}),
    ...(trustedBindingArgs ? { trustedBindingArgs } : {}),
  };
}

/**
 * Default-closed policy resolver.
 * Never auto-trusts tool names or MCP annotations.
 * Matches both direct canonical keys and any configured alias/prefix variant that normalizes
 * to `canonicalToolKey`, merging multiple matching entries fail-closed (`mutating > unknown > read_only`,
 * `verified` only if all matching entries are verified).
 */
export function resolveToolPolicy(
  canonicalToolKey: string,
  config: HabakiConfig,
  extraStripPrefixes?: Iterable<string>,
  fallback: ToolPolicyEntry = DEFAULT_TOOL_POLICY,
): ToolPolicyEntry {
  const matches: ToolPolicyEntry[] = [];
  // A recorded tool can be called "constructor" or "__proto__".
  const exact = Object.hasOwn(config.tools, canonicalToolKey) ? config.tools[canonicalToolKey] : undefined;
  if (exact) {
    matches.push(exact);
  }

  for (const [k, entry] of Object.entries(config.tools)) {
    if (k === canonicalToolKey) continue;
    const norm = normalizeObservedToolName(k, {
      toolAliases: config.toolAliases,
      stripToolPrefixes: config.stripToolPrefixes,
      extraStripPrefixes,
    });
    if (norm === canonicalToolKey) {
      matches.push(entry);
    }
  }

  if (matches.length === 0) {
    return { ...fallback };
  }
  return mergeToolPoliciesFailClosed(matches);
}

/** A native server may have already stripped its prefix during ingestion.
 * Resolve the corresponding policy on the observed tool only. Never treat
 * metadata from one native tool as a prefix rule for an unrelated tool. */
export function withObservedPolicies(
  config: HabakiConfig,
  steps: Array<{ canonicalToolKey: string; mcpServer?: string }>,
  empiricalPrefixes = detectEmpiricalNativePrefixes(steps),
): HabakiConfig {
  if (!Object.keys(config.tools).length) return config;
  const tools = { ...config.tools };
  const hints = new Map<string, Set<string>>();
  for (const step of steps) {
    if (!step.mcpServer || !isNativeMcpServer(step.mcpServer)) continue;
    const key = normalizeObservedToolName(step.canonicalToolKey, {
      mcpServer: step.mcpServer, toolAliases: config.toolAliases,
      stripToolPrefixes: config.stripToolPrefixes, extraStripPrefixes: empiricalPrefixes,
    });
    const prefixes = hints.get(key) ?? new Set(empiricalPrefixes);
    prefixes.add(step.mcpServer.trim() + "_");
    hints.set(key, prefixes);
  }
  for (const [key, prefixes] of hints) {
    if (!Object.hasOwn(Object.prototype, key)) {
      tools[key] = resolveToolPolicy(key, config, prefixes);
    }
  }
  return { ...config, tools };
}

export function extractCatalogEnums(catalog?: McpCatalogFile): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  if (!catalog) return out;
  for (const tool of catalog.tools) {
    const props = tool.inputSchema?.properties;
    if (!props) continue;
    const vals = new Set<string>();
    for (const prop of Object.values(props)) {
      if (Array.isArray(prop.enum)) {
        for (const v of prop.enum) {
          if (typeof v === "string") vals.add(v);
        }
      }
    }
    if (vals.size > 0) {
      out.set(tool.name, vals);
    }
  }
  return out;
}

/** Argument names each tool declares. The catalog is a schema, so these are never trace data. */
export function extractCatalogArgs(catalog?: McpCatalogFile): Map<string, Set<string>> {
  return new Map(catalog?.tools.map(tool => [tool.name, new Set(Object.keys(tool.inputSchema?.properties ?? {}))]));
}

export function extractCatalogHints(catalog?: McpCatalogFile): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (!catalog) return out;
  for (const tool of catalog.tools) {
    const hints: string[] = [];
    if (tool.annotations?.readOnlyHint === true) hints.push("mcp:readOnlyHint=true (advisory)");
    if (tool.annotations?.destructiveHint === true) hints.push("mcp:destructiveHint=true (advisory)");
    if (tool.annotations?.openWorldHint === true) hints.push("mcp:openWorldHint=true (advisory)");
    if (hints.length > 0) out.set(tool.name, hints);
  }
  return out;
}
