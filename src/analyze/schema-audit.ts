import { plural, readJsonInput } from "../messages.js";
import { writePrivateJson } from "../private-file.js";
import path from "node:path";
import { ScanPrivacySession } from "./redact.js";
import { createMcpHttpClient, createMcpStdioClient, type McpListedTool } from "../runtime/mcp-client.js";

export interface RawSchemaToolDef {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
    [key: string]: unknown;
  };
  serverName?: string;
}

export type SchemaAuditGrade = "A" | "B" | "C" | "D" | "F";

export interface SchemaToolHotspot {
  name: string;
  serverName?: string;
  bytes: number;
  sharePct: number;
  estimatedTokens: number;
  descriptionBytes: number;
  paramCount: number;
  maxNestingDepth: number;
  hasAnnotations: boolean;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  flags: string[];
}

export interface SchemaAuditFinding {
  kind:
    | "oversized_schema_overhead"
    | "missing_mcp_annotations"
    | "contradictory_read_only_hint"
    | "mutating_without_destructive_hint"
    | "unbounded_shell_or_code_param"
    | "unbounded_url_or_path_param"
    | "verbose_tool_description";
  severity: "high" | "medium" | "low";
  count: number;
  affectedTools: string[];
  detail: string;
}

export interface SchemaAuditReport {
  schemaVersion: 1;
  generatedAt: string;
  source: "catalog" | "mcp_stdio" | "mcp_http";
  grade: SchemaAuditGrade;
  score: number;
  referenceInputRatePer1M: number;
  totals: {
    toolCount: number;
    totalBytes: number;
    estimatedTokensPerTurn: number;
    tokensOver10Turns: number;
    tokensOver30Turns: number;
    tokensOver60Turns: number;
    estUsdPer1kSessionsUncached: number;
    estUsdPer1kSessionsCached: number;
    annotatedCount: number;
    readOnlyHintCount: number;
    destructiveHintCount: number;
    missingAnnotationsCount: number;
    highRiskSurfaceCount: number;
  };
  deferredLoadingProjection?: {
    coreToolCount: number;
    projectedBytes: number;
    projectedTokensPerTurn: number;
    byteReductionPct: number;
    estUsdSavedPer1kSessionsUncached: number;
  };
  bloatHotspots: SchemaToolHotspot[];
  findings: SchemaAuditFinding[];
  recommendations: string[];
}

const MUTATING_VERB_RE =
  /(?:^|[_.:/-])(?:delete|remove|drop|destroy|purge|truncate|write|edit|patch|update|upsert|insert|create|post|send|publish|merge|deploy|exec|execute|run|shell|bash|terminal|eval|kill|terminate|approve|revoke|charge|refund|transfer|modify|set)(?:$|[_.:/-])/i;

const SHELL_OR_CODE_PARAM_RE =
  /^(?:cmd|command|commands|shell|script|code|sql|soql|query_sql|bash|expression|eval|program)$/i;

const URL_OR_PATH_PARAM_RE =
  /^(?:url|uri|href|endpoint|webhook|webhook_url|base_url|target_url|path|file|file_path|filepath|dir|directory|cwd|workdir|destination|dest)$/i;

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

/**
 * Extracts normalized tool definitions from standard MCP `tools/list`, OpenAI function schemas,
 * Anthropic tool arrays, or multi-server catalog bundles.
 */
export function normalizeRawToolCatalog(raw: unknown): RawSchemaToolDef[] {
  const out: RawSchemaToolDef[] = [];

  const pushOne = (item: unknown, serverName?: string): void => {
    if (!isRecord(item)) return;
    // OpenAI `{ type: "function", function: { name, description, parameters } }`
    if (item["type"] === "function" && isRecord(item["function"])) {
      const fn = item["function"];
      if (typeof fn["name"] === "string" && fn["name"].trim()) {
        out.push({
          name: fn["name"].trim(),
          description: typeof fn["description"] === "string" ? fn["description"] : undefined,
          inputSchema: isRecord(fn["parameters"]) ? fn["parameters"] : undefined,
          ...(serverName ? { serverName } : {}),
        });
      }
      return;
    }

    const name = typeof item["name"] === "string" ? item["name"].trim() : "";
    if (!name) return;
    const description = typeof item["description"] === "string" ? item["description"] : undefined;
    const inputSchema = isRecord(item["inputSchema"])
      ? item["inputSchema"]
      : isRecord(item["input_schema"])
        ? item["input_schema"]
        : isRecord(item["parameters"])
          ? item["parameters"]
          : undefined;
    const annotations = isRecord(item["annotations"])
      ? (item["annotations"] as RawSchemaToolDef["annotations"])
      : undefined;
    const srv =
      serverName ?? (typeof item["serverName"] === "string" ? item["serverName"].trim() : undefined);

    out.push({
      name,
      ...(description !== undefined ? { description } : {}),
      ...(inputSchema !== undefined ? { inputSchema } : {}),
      ...(annotations !== undefined ? { annotations } : {}),
      ...(srv ? { serverName: srv } : {}),
    });
  };

  if (Array.isArray(raw)) {
    for (const item of raw) pushOne(item);
    return out;
  }

  if (isRecord(raw)) {
    if (Array.isArray(raw["tools"])) {
      for (const item of raw["tools"]) pushOne(item);
      return out;
    }
    if (isRecord(raw["result"]) && Array.isArray(raw["result"]["tools"])) {
      for (const item of raw["result"]["tools"]) pushOne(item);
      return out;
    }
    if (isRecord(raw["servers"])) {
      for (const [srvName, srvVal] of Object.entries(raw["servers"])) {
        if (Array.isArray(srvVal)) {
          for (const item of srvVal) pushOne(item, srvName);
        } else if (isRecord(srvVal) && Array.isArray(srvVal["tools"])) {
          for (const item of srvVal["tools"]) pushOne(item, srvName);
        }
      }
      return out;
    }
  }

  throw new Error(
    "Unsupported tool catalog format. Expected MCP `{ tools: [...] }`, `{ result: { tools: [...] } }`, `{ servers: { name: { tools: [...] } } }`, or a JSON array of tool definitions.",
  );
}

function measureSchemaDepth(obj: unknown, depth = 0): number {
  if (!obj || typeof obj !== "object") return depth;
  if (depth >= 16) return depth;
  if (Array.isArray(obj)) {
    let maxD = depth;
    for (const item of obj) {
      const d = measureSchemaDepth(item, depth + 1);
      if (d > maxD) maxD = d;
    }
    return maxD;
  }
  const rec = obj as Record<string, unknown>;
  let maxD = depth;
  for (const [k, v] of Object.entries(rec)) {
    if (k === "properties" && isRecord(v)) {
      for (const propVal of Object.values(v)) {
        const d = measureSchemaDepth(propVal, depth + 1);
        if (d > maxD) maxD = d;
      }
    } else if (k === "items" || k === "additionalProperties" || k === "anyOf" || k === "oneOf" || k === "allOf") {
      const d = measureSchemaDepth(v, depth + 1);
      if (d > maxD) maxD = d;
    }
  }
  return maxD;
}

function isStringUnbounded(prop: unknown): boolean {
  if (!isRecord(prop)) return false;
  const type = prop["type"];
  if (type !== "string" && !(Array.isArray(type) && type.includes("string"))) {
    return false;
  }
  if (Array.isArray(prop["enum"]) && prop["enum"].length > 0) return false;
  if (typeof prop["const"] === "string") return false;
  if (typeof prop["pattern"] === "string" && prop["pattern"].length > 0) return false;
  if (typeof prop["maxLength"] === "number" && prop["maxLength"] <= 512) return false;
  return true;
}

function roundTo(n: number, decimals: number): number {
  const m = 10 ** decimals;
  return Math.round(n * m) / m;
}

export interface AuditToolSchemaOptions {
  source: "catalog" | "mcp_stdio" | "mcp_http";
  /** Reference uncached input token price in USD per 1M tokens (default: $3.00). */
  referenceInputRatePer1M?: number;
}

/**
 * Audits an MCP/LLM tool catalog strictly for token/schema overhead, annotation hygiene,
 * and dangerous unbounded parameter surfaces. Zero customer PII is touched or emitted.
 */
export function auditToolSchemas(
  tools: RawSchemaToolDef[],
  options: AuditToolSchemaOptions,
): SchemaAuditReport {
  const rate = options.referenceInputRatePer1M ?? 3.0;
  const privacy = new ScanPrivacySession();
  const measured = tools.map((t) => {
    const wireObj = {
      name: t.name,
      ...(t.description !== undefined ? { description: t.description } : {}),
      ...(t.inputSchema !== undefined ? { inputSchema: t.inputSchema } : {}),
      ...(t.annotations !== undefined ? { annotations: t.annotations } : {}),
    };
    const bytes = Buffer.byteLength(JSON.stringify(wireObj), "utf8");
    const descriptionBytes = t.description ? Buffer.byteLength(t.description, "utf8") : 0;
    const props = isRecord(t.inputSchema?.["properties"])
      ? (t.inputSchema!["properties"] as Record<string, unknown>)
      : {};
    const paramNames = Object.keys(props);
    const maxNestingDepth = measureSchemaDepth(t.inputSchema ?? {});

    const hasAnnotations = Boolean(
      t.annotations &&
        (typeof t.annotations.readOnlyHint === "boolean" ||
          typeof t.annotations.destructiveHint === "boolean"),
    );

    const flags: string[] = [];
    if (descriptionBytes >= 600) flags.push("verbose_description");
    if (maxNestingDepth >= 4) flags.push("deep_schema");
    if (bytes >= 3_500) flags.push("heavy_schema");
    if (!hasAnnotations) flags.push("missing_annotations");

    let hasUnboundedShell = false;
    let hasUnboundedUrlOrPath = false;
    for (const [pName, pSchema] of Object.entries(props)) {
      if (SHELL_OR_CODE_PARAM_RE.test(pName) && isStringUnbounded(pSchema)) {
        hasUnboundedShell = true;
      }
      if (URL_OR_PATH_PARAM_RE.test(pName) && isStringUnbounded(pSchema)) {
        hasUnboundedUrlOrPath = true;
      }
    }
    if (hasUnboundedShell) flags.push("unbounded_shell_or_code");
    if (hasUnboundedUrlOrPath) flags.push("unbounded_url_or_path");

    const nameLooksMutating = MUTATING_VERB_RE.test(t.name);
    const contradictoryReadOnly =
      t.annotations?.readOnlyHint === true &&
      (t.annotations?.destructiveHint === true || nameLooksMutating);
    if (contradictoryReadOnly) flags.push("contradictory_read_only_hint");

    const mutatingWithoutDestructiveHint =
      nameLooksMutating &&
      t.annotations?.readOnlyHint !== true &&
      t.annotations?.destructiveHint !== true;
    if (mutatingWithoutDestructiveHint) flags.push("mutating_without_destructive_hint");

    return {
      tool: {
        ...t,
        name: privacy.sanitizeLabel(t.name, "tool"),
        serverName: t.serverName && privacy.sanitizeLabel(t.serverName, "server"),
      },
      bytes,
      descriptionBytes,
      paramCount: paramNames.length,
      maxNestingDepth,
      hasAnnotations,
      flags,
      hasUnboundedShell,
      hasUnboundedUrlOrPath,
      contradictoryReadOnly,
      mutatingWithoutDestructiveHint,
    };
  });

  const totalBytes = measured.reduce((acc, m) => acc + m.bytes, 0);
  const estimatedTokensPerTurn = Math.ceil(totalBytes / 4);
  const tokensOver10Turns = estimatedTokensPerTurn * 10;
  const tokensOver30Turns = estimatedTokensPerTurn * 30;
  const tokensOver60Turns = estimatedTokensPerTurn * 60;
  // Uncached: 30 turns * per-turn tokens * 1,000 sessions
  const estUsdPer1kSessionsUncached = roundTo((tokensOver30Turns * 1000 * rate) / 1_000_000, 2);
  // Cached: turn 1 full + 29 turns at 10% cache-read rate
  const cachedTokensPer30 = estimatedTokensPerTurn * (1 + 29 * 0.1);
  const estUsdPer1kSessionsCached = roundTo((cachedTokensPer30 * 1000 * rate) / 1_000_000, 2);

  const annotatedCount = measured.filter((m) => m.hasAnnotations).length;
  const readOnlyHintCount = measured.filter((m) => m.tool.annotations?.readOnlyHint === true).length;
  const destructiveHintCount = measured.filter((m) => m.tool.annotations?.destructiveHint === true).length;
  const missingAnnotationsCount = measured.length - annotatedCount;
  const highRiskSurfaceCount = measured.filter(
    (m) => m.hasUnboundedShell || m.hasUnboundedUrlOrPath || m.contradictoryReadOnly,
  ).length;

  const bloatHotspots: SchemaToolHotspot[] = measured
    .slice()
    .sort((a, b) => b.bytes - a.bytes || a.tool.name.localeCompare(b.tool.name))
    .slice(0, 12)
    .map((m) => ({
      name: m.tool.name,
      ...(m.tool.serverName ? { serverName: m.tool.serverName } : {}),
      bytes: m.bytes,
      sharePct: totalBytes > 0 ? roundTo((m.bytes / totalBytes) * 100, 1) : 0,
      estimatedTokens: Math.ceil(m.bytes / 4),
      descriptionBytes: m.descriptionBytes,
      paramCount: m.paramCount,
      maxNestingDepth: m.maxNestingDepth,
      hasAnnotations: m.hasAnnotations,
      ...(typeof m.tool.annotations?.readOnlyHint === "boolean"
        ? { readOnlyHint: m.tool.annotations.readOnlyHint }
        : {}),
      ...(typeof m.tool.annotations?.destructiveHint === "boolean"
        ? { destructiveHint: m.tool.annotations.destructiveHint }
        : {}),
      flags: m.flags,
    }));

  const findings: SchemaAuditFinding[] = [];

  if (totalBytes >= 25_000) {
    const severity: "high" | "medium" = totalBytes >= 100_000 ? "high" : "medium";
    findings.push({
      kind: "oversized_schema_overhead",
      severity,
      count: measured.length,
      affectedTools: bloatHotspots.slice(0, 5).map((h) => h.name),
      detail: `Full catalog is ${(totalBytes / 1024).toFixed(1)} KB (~${estimatedTokensPerTurn.toLocaleString("en-US")} tokens per turn, ~$${estUsdPer1kSessionsUncached.toFixed(2)} uncached / $${estUsdPer1kSessionsCached.toFixed(2)} cached per 1,000 30-turn sessions).`,
    });
  }

  const contradictory = measured.filter((m) => m.contradictoryReadOnly).map((m) => m.tool.name);
  if (contradictory.length > 0) {
    findings.push({
      kind: "contradictory_read_only_hint",
      severity: "high",
      count: contradictory.length,
      affectedTools: contradictory.slice(0, 10),
      detail: `The tool name or destructiveHint suggests that a tool marked read-only may change data.`,
    });
  }

  const unboundedShell = measured.filter((m) => m.hasUnboundedShell).map((m) => m.tool.name);
  if (unboundedShell.length > 0) {
    findings.push({
      kind: "unbounded_shell_or_code_param",
      severity: "high",
      count: unboundedShell.length,
      affectedTools: unboundedShell.slice(0, 10),
      detail: `These inputs lack an enum, pattern, or maximum length. Restrict accepted commands or queries.`,
    });
  }

  const unboundedUrlPath = measured.filter((m) => m.hasUnboundedUrlOrPath).map((m) => m.tool.name);
  if (unboundedUrlPath.length > 0) {
    findings.push({
      kind: "unbounded_url_or_path_param",
      severity: "medium",
      count: unboundedUrlPath.length,
      affectedTools: unboundedUrlPath.slice(0, 10),
      detail: `Restrict URL and path inputs using allowedOrigins and workspaceRoot in habaki.config.json.`,
    });
  }

  const mutNoHint = measured.filter((m) => m.mutatingWithoutDestructiveHint).map((m) => m.tool.name);
  if (mutNoHint.length > 0) {
    findings.push({
      kind: "mutating_without_destructive_hint",
      severity: "medium",
      count: mutNoHint.length,
      affectedTools: mutNoHint.slice(0, 10),
      detail: `Review tools whose names suggest writes. Set destructiveHint=true if they can make destructive changes.`,
    });
  }

  const missingAnn = measured.filter((m) => !m.hasAnnotations).map((m) => m.tool.name);
  if (missingAnn.length > 0) {
    const missingPct = measured.length > 0 ? Math.round((missingAnn.length / measured.length) * 100) : 0;
    findings.push({
      kind: "missing_mcp_annotations",
      severity: missingPct >= 50 && measured.length >= 3 ? "medium" : "low",
      count: missingAnn.length,
      affectedTools: missingAnn.slice(0, 10),
      detail: `${missingAnn.length}/${measured.length} tools (${missingPct}%) omit MCP readOnlyHint/destructiveHint annotations.`,
    });
  }

  const verboseDesc = measured.filter((m) => m.descriptionBytes >= 600).map((m) => m.tool.name);
  if (verboseDesc.length > 0) {
    findings.push({
      kind: "verbose_tool_description",
      severity: "low",
      count: verboseDesc.length,
      affectedTools: verboseDesc.slice(0, 10),
      detail: `Descriptions of 600 bytes or more increase input token usage whenever the model receives the tool definitions.`,
    });
  }

  // Deterministic 0-100 score & letter grade
  let score = 100;
  if (totalBytes >= 250_000) score -= 42;
  else if (totalBytes >= 100_000) score -= 30;
  else if (totalBytes >= 50_000) score -= 20;
  else if (totalBytes >= 25_000) score -= 12;

  if (measured.length > 0) {
    const missingRatio = missingAnnotationsCount / measured.length;
    score -= Math.round(missingRatio * 22);
  }
  score -= Math.min(20, contradictory.length * 10);
  score -= Math.min(18, unboundedShell.length * 6);
  score -= Math.min(12, unboundedUrlPath.length * 3);
  score -= Math.min(10, mutNoHint.length * 2);
  score -= Math.min(8, verboseDesc.length * 2);
  score = Math.max(0, Math.min(100, score));

  const grade: SchemaAuditGrade =
    score >= 90 ? "A" : score >= 75 ? "B" : score >= 60 ? "C" : score >= 40 ? "D" : "F";

  // Deferred tool loading projection when catalog exceeds 25 KB and has > 6 tools
  let deferredLoadingProjection: SchemaAuditReport["deferredLoadingProjection"];
  if (totalBytes >= 25_000 && measured.length > 6) {
    const coreCount = Math.min(5, measured.length);
    const avgToolBytes = totalBytes / measured.length;
    // 5 concise core tools (capped at 1.2 KB each) + 1 tool_search meta-tool (~900 B)
    const projectedBytes = Math.round(coreCount * Math.min(avgToolBytes, 1_200) + 900);
    if (projectedBytes < totalBytes) {
      const byteReductionPct = roundTo(((totalBytes - projectedBytes) / totalBytes) * 100, 1);
      const projectedTokensPerTurn = Math.ceil(projectedBytes / 4);
      const savedTokensPer30 = Math.max(0, (estimatedTokensPerTurn - projectedTokensPerTurn) * 30);
      deferredLoadingProjection = {
        coreToolCount: coreCount,
        projectedBytes,
        projectedTokensPerTurn,
        byteReductionPct,
        estUsdSavedPer1kSessionsUncached: roundTo((savedTokensPer30 * 1000 * rate) / 1_000_000, 2),
      };
    }
  }

  const recommendations: string[] = [];
  if (deferredLoadingProjection) {
    recommendations.push(
      `Enable deferred/on-demand tool loading: sending ${deferredLoadingProjection.coreToolCount} core tools + tool_search cuts upfront schema bytes by ${deferredLoadingProjection.byteReductionPct}% (~${(totalBytes / 1024).toFixed(1)} KB -> ${(deferredLoadingProjection.projectedBytes / 1024).toFixed(1)} KB; saves ~$${deferredLoadingProjection.estUsdSavedPer1kSessionsUncached.toFixed(2)} per 1,000 uncached sessions 30-turn sessions).`,
    );
  }
  if (verboseDesc.length > 0) {
    recommendations.push(
      `Trim verbose descriptions on ${verboseDesc.slice(0, 3).join(", ")} (keep descriptions under ~300 bytes and move examples into docs).`,
    );
  }
  if (contradictory.length > 0) {
    recommendations.push(
      `Verify readOnlyHint=true on ${contradictory.slice(0, 3).join(", ")} before running calls in parallel.`,
    );
  }
  if (missingAnnotationsCount > 0) {
    recommendations.push(
      `Add explicit MCP annotations (readOnlyHint, destructiveHint, openWorldHint) to ${missingAnnotationsCount} tools missing annotations and define their permissions in habaki.config.json.`,
    );
  }
  if (unboundedShell.length > 0 || unboundedUrlPath.length > 0) {
    recommendations.push(
      `Limit shell commands, SQL, URLs, and paths with enums or patterns. Review allowedOrigins, workspaceRoot, and trustedBindingArgs in habaki.config.json.`,
    );
  }
  if (recommendations.length === 0) {
    recommendations.push("Tool catalog is lean, well-annotated, and cleanly bounded. Keep gating schema drift in CI.");
  }

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    source: options.source,
    grade,
    score,
    referenceInputRatePer1M: rate,
    totals: {
      toolCount: measured.length,
      totalBytes,
      estimatedTokensPerTurn,
      tokensOver10Turns,
      tokensOver30Turns,
      tokensOver60Turns,
      estUsdPer1kSessionsUncached,
      estUsdPer1kSessionsCached,
      annotatedCount,
      readOnlyHintCount,
      destructiveHintCount,
      missingAnnotationsCount,
      highRiskSurfaceCount,
    },
    ...(deferredLoadingProjection ? { deferredLoadingProjection } : {}),
    bloatHotspots,
    findings,
    recommendations,
  };
}

/** A catalog with nothing in it would score 100 and pass every gate, when it usually means a broken export. */
function requireTools(tools: RawSchemaToolDef[], source: string): RawSchemaToolDef[] {
  if (tools.length) return tools;
  throw new Error(`${source} lists no named tools, so there is nothing to grade. Check that the export or the server is complete.`);
}

export async function auditCatalogFile(
  catalogPath: string,
  opts?: { referenceInputRatePer1M?: number },
): Promise<SchemaAuditReport> {
  const raw = await readJsonInput(catalogPath, "tool catalog");
  const tools = requireTools(normalizeRawToolCatalog(raw), "The catalog");
  return auditToolSchemas(tools, {
    source: "catalog",
    referenceInputRatePer1M: opts?.referenceInputRatePer1M,
  });
}

export async function auditLiveMcpStdio(
  command: string,
  args: string[],
  opts?: { cwd?: string; timeoutMs?: number; referenceInputRatePer1M?: number; onTools?(tools: McpListedTool[]): Promise<void> },
): Promise<SchemaAuditReport> {
  // The audited server is often someone else's program, so it doesn't get habaki's trace credentials.
  const withoutTraceCredentials = Object.fromEntries(
    Object.keys(process.env).filter(name => /^LANGFUSE_/i.test(name)).map(name => [name, undefined]),
  );
  const client = await createMcpStdioClient({
    serverName: path.basename(command) || "mcp-stdio",
    command,
    args,
    env: withoutTraceCredentials,
    cwd: opts?.cwd,
    timeoutMs: opts?.timeoutMs ?? 20_000,
  });
  try {
    const listed = await client.listTools();
    const normalized = listed.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
      annotations: t.annotations,
    }));
    requireTools(normalized, "The MCP server");
    await opts?.onTools?.(listed);
    return auditToolSchemas(normalized, {
      source: "mcp_stdio",
      referenceInputRatePer1M: opts?.referenceInputRatePer1M,
    });
  } finally {
    await client.close();
  }
}

export async function auditLiveMcpHttp(
  url: string,
  opts?: { allowInsecureHttp?: boolean; timeoutMs?: number; referenceInputRatePer1M?: number; onTools?(tools: McpListedTool[]): Promise<void> },
): Promise<SchemaAuditReport> {
  if (!URL.canParse(url)) throw new Error("Invalid MCP server URL. Provide a complete URL with a scheme and host.");
  const parsed = new URL(url);
  const isLoopback =
    parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "::1";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && (isLoopback || opts?.allowInsecureHttp))) {
    throw new Error(
      `Refusing non-HTTPS MCP URL "${parsed.origin}". Use https:// or pass --allow-insecure-http explicitly.`,
    );
  }
  const client = await createMcpHttpClient({
    serverName: parsed.hostname || "mcp-http",
    url,
    allowInsecureHttp: opts?.allowInsecureHttp,
    timeoutMs: opts?.timeoutMs ?? 20_000,
  });
  try {
    const listed = await client.listTools();
    const normalized = listed.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
      annotations: t.annotations,
    }));
    requireTools(normalized, "The MCP server");
    await opts?.onTools?.(listed);
    return auditToolSchemas(normalized, {
      source: "mcp_http",
      referenceInputRatePer1M: opts?.referenceInputRatePer1M,
    });
  } finally {
    await client.close();
  }
}

export async function writeSchemaAuditReport(report: SchemaAuditReport, outPath: string): Promise<void> {
  await writePrivateJson(outPath, report);
}

export async function readSchemaAuditReport(filePath: string): Promise<SchemaAuditReport> {
  const raw = await readJsonInput(filePath, "schema audit") as Partial<SchemaAuditReport>;
  if (raw?.schemaVersion !== 1 || !raw.totals || !Array.isArray(raw.bloatHotspots)) {
    throw new Error(`Invalid schema audit in "${filePath}". Supply the JSON report from habaki schema-audit.`);
  }
  return raw as SchemaAuditReport;
}

function ansiWrap(text: string, code: string, enabled: boolean): string {
  return enabled ? `\x1b[${code}m${text}\x1b[0m` : text;
}

function unicodeBar(ratio: number, width = 12): string {
  const filled = Math.max(1, Math.min(width, Math.round(ratio * width)));
  return "█".repeat(filled) + "░".repeat(width - filled);
}

const SCHEMA_FLAG_SHORT: Record<string, string> = {
  verbose_description: "long description",
  deep_schema: "deep nesting",
  missing_annotations: "missing annotations",
  unbounded_shell_or_code: "unrestricted code",
  unbounded_url_or_path: "unrestricted URL or path",
  mutating_without_destructive_hint: "possible write",
  contradictory_read_only_hint: "conflicting readOnlyHint",
};

const SCHEMA_FINDING_TITLE: Record<string, string> = {
  oversized_schema_overhead: "Oversized upfront tool schema",
  contradictory_read_only_hint: "Possible conflict with readOnlyHint",
  unbounded_shell_or_code_param: "Unbounded shell, code, or SQL parameter",
  unbounded_url_or_path_param: "Unbounded URL or filesystem path parameter",
  mutating_without_destructive_hint: "Possible write without destructiveHint=true",
  missing_mcp_annotations: "Missing MCP safety annotations",
  verbose_tool_description: "Long tool description",
};

export function formatSchemaAuditText(
  report: SchemaAuditReport,
  opts?: { color?: boolean },
): string {
  const color = opts?.color === true;
  const bold = (s: string) => ansiWrap(s, "1", color);
  const dim = (s: string) => ansiWrap(s, "2", color);
  const cyan = (s: string) => ansiWrap(s, "36", color);
  const green = (s: string) => ansiWrap(s, "32", color);
  const yellow = (s: string) => ansiWrap(s, "33", color);
  const red = (s: string) => ansiWrap(s, "31", color);

  const gradeColor =
    report.grade === "A" || report.grade === "B"
      ? green
      : report.grade === "C"
        ? yellow
        : red;

  const t = report.totals;
  const lines: string[] = [];
  lines.push(
    `${bold("habaki schema-audit")}  ${dim("·")}  ${bold("Tool schema costs and safety annotations")} ${dim("(read-only)")}`,
  );
  lines.push(dim("─".repeat(68)));
  lines.push(
    `${dim("Grade")}        ${gradeColor(bold(`${report.grade} (${report.score}/100)`))}  ${dim("·")}  ${plural(t.toolCount, "tool")}  ${dim("·")}  ${bold(`${(t.totalBytes / 1024).toFixed(1)} KB`)} ${dim(`(~${t.estimatedTokensPerTurn.toLocaleString("en-US")} tokens per turn)`)}`,
  );
  lines.push(
    `${dim("30 turns")}     ${t.tokensOver30Turns.toLocaleString("en-US")} tokens per session  ${dim("·")}  $${t.estUsdPer1kSessionsUncached.toFixed(2)} per 1,000 uncached sessions ${dim("·")} $${t.estUsdPer1kSessionsCached.toFixed(2)} per 1,000 cached sessions ${dim(`(@ $${report.referenceInputRatePer1M}/1M)`)}`,
  );
  lines.push(
    `${dim("Safety")}       ${t.annotatedCount}/${t.toolCount} annotated ${dim(`(readOnly=${t.readOnlyHintCount}, destructive=${t.destructiveHintCount}, missing=${t.missingAnnotationsCount})`)}  ${dim("·")}  ${t.highRiskSurfaceCount > 0 ? yellow(`${t.highRiskSurfaceCount} tools with unrestricted inputs or conflicting annotations`) : green("0 tools with unrestricted inputs or conflicting annotations")}`,
  );

  if (report.deferredLoadingProjection) {
    const p = report.deferredLoadingProjection;
    lines.push(
      `${dim("Deferral")}     ${(t.totalBytes / 1024).toFixed(1)} KB → ${green(bold(`${(p.projectedBytes / 1024).toFixed(1)} KB (-${p.byteReductionPct}%)`))}  ${dim("·")}  saves ~$${p.estUsdSavedPer1kSessionsUncached.toFixed(2)} per 1,000 uncached sessions`,
    );
  }

  if (report.bloatHotspots.length > 0) {
    lines.push("");
    lines.push(bold("Largest tool definitions"));
    const maxBytes = Math.max(1, ...report.bloatHotspots.map((h) => h.bytes));
    const nameW = Math.min(28, Math.max(18, ...report.bloatHotspots.slice(0, 8).map((h) => h.name.length + 2)));
    for (const h of report.bloatHotspots.slice(0, 8)) {
      const display = h.name.length > nameW - 1 ? `${h.name.slice(0, nameW - 2)}…` : h.name;
      const bar = cyan(unicodeBar(h.bytes / maxBytes, 10));
      const kb = `${(h.bytes / 1024).toFixed(1)} KB`.padStart(8);
      const share = `(${h.sharePct}%)`.padStart(7);
      const tok = `~${h.estimatedTokens.toLocaleString("en-US")} tok`.padStart(11);
      const shortFlags = h.flags.map((fl) => SCHEMA_FLAG_SHORT[fl] ?? fl);
      const flags = shortFlags.length > 0 ? `  ${yellow(`[${shortFlags.join(", ")}]`)}` : "";
      lines.push(`  ${display.padEnd(nameW)} ${bar} ${kb} ${dim(share)} ${dim(tok)}${flags}`);
    }
  }

  if (report.findings.length > 0) {
    lines.push("");
    lines.push(bold(`Findings (${report.findings.length})`));
    for (const f of report.findings) {
      const sevLabel = `[${f.severity.toUpperCase()}]`.padEnd(8);
      const sevCol = f.severity === "high" ? red(sevLabel) : f.severity === "medium" ? yellow(sevLabel) : dim(sevLabel);
      const title = SCHEMA_FINDING_TITLE[f.kind] ?? f.kind;
      lines.push(`  ${sevCol} ${bold(title)} ${dim(`(×${f.count})`)}`);
      lines.push(`           ${dim(f.detail)}`);
    }
  }

  if (report.recommendations.length > 0) {
    lines.push("");
    lines.push(bold("What to Fix First"));
    report.recommendations.forEach((r, idx) => {
      lines.push(`  ${cyan(`${idx + 1}.`)} ${r}`);
    });
  }

  return lines.join("\n");
}

export function formatSchemaAuditMarkdown(report: SchemaAuditReport): string {
  const t = report.totals;
  const lines: string[] = [];
  lines.push(`# Tool schema costs and safety annotations: Grade **${report.grade}** (${report.score}/100)`);
  lines.push("");
  lines.push("| Metric | Value |");
  lines.push("| :--- | :--- |");
  lines.push(`| Tools Audited | ${t.toolCount} |`);
  lines.push(`| Total Schema Size | ${(t.totalBytes / 1024).toFixed(1)} KB (~${t.estimatedTokensPerTurn.toLocaleString("en-US")} tokens per turn) |`);
  lines.push(`| Schema tokens over 30 turns | ${t.tokensOver30Turns.toLocaleString("en-US")} tokens per session |`);
  lines.push(`| Est. Cost / 1k 30-Turn Sessions | $${t.estUsdPer1kSessionsUncached.toFixed(2)} uncached / $${t.estUsdPer1kSessionsCached.toFixed(2)} cached |`);
  lines.push(`| MCP Annotation Coverage | ${t.annotatedCount}/${t.toolCount} (${t.missingAnnotationsCount} missing) |`);
  lines.push(`| Tools with unrestricted inputs or conflicting annotations | ${t.highRiskSurfaceCount} |`);

  if (report.deferredLoadingProjection) {
    const p = report.deferredLoadingProjection;
    lines.push(
      `| Deferred Loading Projection | ${(p.projectedBytes / 1024).toFixed(1)} KB (**-${p.byteReductionPct}%** bytes) |`,
    );
  }

  if (report.bloatHotspots.length > 0) {
    lines.push("");
    lines.push("## Largest tool definitions");
    lines.push("");
    lines.push("| Tool | Size | Share | Est. Tokens | Parameters | Depth | Flags |");
    lines.push("| :--- | ---: | ---: | ---: | ---: | ---: | :--- |");
    for (const h of report.bloatHotspots.slice(0, 10)) {
      lines.push(
        `| \`${h.name}\` | ${(h.bytes / 1024).toFixed(1)} KB | ${h.sharePct}% | ${h.estimatedTokens} | ${h.paramCount} | ${h.maxNestingDepth} | ${h.flags.map(flag => SCHEMA_FLAG_SHORT[flag] ?? flag).join(", ") || "clean"} |`,
      );
    }
  }

  if (report.findings.length > 0) {
    lines.push("");
    lines.push("## Findings");
    lines.push("");
    for (const f of report.findings) {
      lines.push(`- **[${f.severity.toUpperCase()}] ${SCHEMA_FINDING_TITLE[f.kind] ?? f.kind} \`${f.kind}\` (x${f.count}):** ${f.detail}`);
    }
  }

  lines.push("");
  lines.push("## Recommendations");
  lines.push("");
  report.recommendations.forEach((r, idx) => {
    lines.push(`${idx + 1}. ${r}`);
  });

  return lines.join("\n") + "\n";
}
