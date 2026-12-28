import { assertTraceDepth } from "./depth.js";
import { invalidJsonLine } from "./json-line.js";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { HabakiConfig } from "../config.js";
import { printable } from "../safe-text.js";
import type { NormalizedTrace } from "../ir/trace.js";
import {
  isCursorComposerObject,
  isGeminiCliSessionObject,
  isOpenCodeSessionObject,
  parseCursorComposerSession,
  parseGeminiCliSession,
  parseOpenCodeExportObject,
} from "./extra-local-agents.js";
import {
  isAntigravityTranscriptRecords,
  isFactoryDroidJsonlRecords,
  parseAntigravityTranscriptRecords,
  parseFactoryDroidRecords,
} from "./factory-antigravity.js";
import {
  isClaudeCodeJsonlRecords,
  isCodexJsonlRecords,
  parseClaudeCodeRecords,
  parseCodexRecords,
} from "./local-agents.js";
import { isPhoenixExport, phoenixToOtlp } from "./phoenix.js";
import { classifySpan, isAgentDefinition, spanPayloads } from "./span-conventions.js";
import { integerOf, parseJson } from "./exact-json.js";
import { normalizeTraceBundle, timestampIso, type RawObservation, type RawTraceBundle } from "./normalizer.js";

export interface LoadFileResult {
  traces: NormalizedTrace[];
  skippedInFlight: number;
  /** Records in the file that match no supported format. They are left out of traces. */
  unrecognizedRecords?: number;
}

interface FileOptions {
  /** Outcome evaluation cannot silently shrink a suite by dropping invalid records. */
  strictEvaluation?: boolean;
}

function nanoToIso(ns: unknown): string | undefined {
  let nanos: bigint;
  if (typeof ns === "string" && /^\d+$/.test(ns)) {
    nanos = BigInt(ns);
  } else if (typeof ns === "number" && Number.isFinite(ns) && ns > 0) {
    // Older numeric exports sometimes supply epoch milliseconds.
    nanos = BigInt(Math.trunc(ns > 1e14 ? ns : ns * 1e6));
  } else return undefined;
  return nanos > 0n && nanos <= 8_640_000_000_000_000_000_000n ? timestampIso(nanos) : undefined;
}

function otlpAttrValue(val: unknown): unknown {
  if (!val || typeof val !== "object") return val;
  const v = val as Record<string, unknown>;
  if ("stringValue" in v) return v["stringValue"];
  if ("intValue" in v) return integerOf(String(v["intValue"]));
  if ("doubleValue" in v) return Number(v["doubleValue"]);
  // Never turn a malformed string such as "false" into a positive acknowledgement.
  if ("boolValue" in v) return typeof v["boolValue"] === "boolean" ? v["boolValue"] : undefined;
  if ("arrayValue" in v && v["arrayValue"] && typeof v["arrayValue"] === "object") {
    const arr = (v["arrayValue"] as Record<string, unknown>)["values"];
    return Array.isArray(arr) ? arr.map(otlpAttrValue) : [];
  }
  if ("kvlistValue" in v && v["kvlistValue"] && typeof v["kvlistValue"] === "object") {
    const kvs = (v["kvlistValue"] as Record<string, unknown>)["values"];
    const out: Record<string, unknown> = {};
    if (Array.isArray(kvs)) {
      for (const kv of kvs) {
        if (kv && typeof kv === "object") {
          const k = (kv as Record<string, unknown>)["key"];
          if (typeof k === "string") {
            out[k] = otlpAttrValue((kv as Record<string, unknown>)["value"]);
          }
        }
      }
    }
    return out;
  }
  return val;
}

function parseOtlpAttributes(attrs: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!Array.isArray(attrs)) return out;
  for (const attr of attrs) {
    if (!attr || typeof attr !== "object") continue;
    const a = attr as Record<string, unknown>;
    if (typeof a["key"] === "string") {
      out[a["key"]] = otlpAttrValue(a["value"]);
    }
  }
  return out;
}

/**
 * An agent span repeats the model and token totals of the model calls inside it, so it is only a
 * model call itself when the instrumentation recorded none.
 */
function promoteUnmeteredAgents(observations: RawObservation[]): void {
  const parents = new Map(observations.map(obs => [obs.id, obs.parentObservationId]));
  const covered = new Set<string>();
  for (const obs of observations) {
    if (obs.type !== "GENERATION") continue;
    for (let id = obs.parentObservationId; id && !covered.has(id); id = parents.get(id)) covered.add(id);
  }
  for (const obs of observations) {
    if (obs.type === "AGENT" && obs.metadata?.["gen_ai.request.model"] && !covered.has(obs.id)) obs.type = "GENERATION";
  }
}

/**
 * Converts one or more OTLP ExportTraceServiceRequest ({ resourceSpans: [...] }) payloads into
 * merged RawTraceBundle[] (grouping spans from multi-line OTLP JSONL by traceId), supporting
 * OTel GenAI Semantic Conventions, OpenInference, OpenLLMetry, Langfuse, LangSmith and Vercel AI SDK
 * attributes. See span-conventions.ts for the names and docs/support-matrix.md for what was run.
 */
export function parseOtlpTraceExports(payloads: Array<Record<string, unknown>>, options: FileOptions = {}): RawTraceBundle[] {
  const byTrace = new Map<string, RawObservation[]>();
  const traceNames = new Map<string, string>();
  const traceSessions = new Map<string, string>();
  const traceTags = new Map<string, Set<string>>();
  const ranSomething = new Set<string>();

  function* records(value: unknown, field: string): Generator<Record<string, unknown>> {
    if (!Array.isArray(value)) {
      if (options.strictEvaluation) throw new Error(`Invalid OTLP evaluation export. Expected a ${field} array.`);
      return;
    }
    for (const item of value) {
      if (item && typeof item === "object" && !Array.isArray(item)) yield item;
      else if (options.strictEvaluation) throw new Error(`Invalid OTLP evaluation record in ${field}.`);
    }
  }

  for (const payload of payloads) {
    for (const rs of records(payload["resourceSpans"], "resourceSpans")) {
      for (const ss of records(rs["scopeSpans"], "scopeSpans")) {
        for (const sp of records(ss["spans"], "spans")) {
          // Exploratory imports can recover partial data. Evaluation must never
          // combine unrelated cases under the fallback trace ID.
          if (options.strictEvaluation && [sp["traceId"], sp["spanId"]].some(id => typeof id !== "string" || !id.trim())) {
            throw new Error("Invalid OTLP evaluation span. Include a traceId and spanId on every span.");
          }
          const traceId = String(sp["traceId"] ?? "otel-trace");
          const spanId = String(sp["spanId"] ?? `span-${Math.random().toString(36).slice(2, 8)}`);
          const parentId =
            typeof sp["parentSpanId"] === "string" && sp["parentSpanId"] ? sp["parentSpanId"] : null;
          const attrs = parseOtlpAttributes(sp["attributes"]);
          const statusObj = sp["status"] as Record<string, unknown> | undefined;
          const statusCode = statusObj?.["code"];
          const lfLevel =
            typeof attrs["langfuse.observation.level"] === "string"
              ? attrs["langfuse.observation.level"].toUpperCase()
              : "";
          const isErr =
            statusCode === 2 ||
            statusCode === "STATUS_CODE_ERROR" ||
            statusCode === "ERROR" ||
            lfLevel === "ERROR";
          const spanName = typeof sp["name"] === "string" ? sp["name"] : "";
          const obsType = classifySpan(attrs, spanName);
          if (!isAgentDefinition(attrs)) ranSomething.add(traceId);

          const model =
            typeof attrs["gen_ai.request.model"] === "string"
              ? attrs["gen_ai.request.model"]
              : typeof attrs["langfuse.observation.model.name"] === "string"
                ? attrs["langfuse.observation.model.name"]
                : typeof attrs["llm.model_name"] === "string"
                  ? attrs["llm.model_name"]
                  : typeof attrs["llm.request.model"] === "string"
                    ? attrs["llm.request.model"]
                    : null;

          const inputTok =
            typeof attrs["gen_ai.usage.input_tokens"] === "number"
              ? attrs["gen_ai.usage.input_tokens"]
              : typeof attrs["llm.token_count.prompt"] === "number"
                ? attrs["llm.token_count.prompt"]
                : undefined;
          const outputTok =
            typeof attrs["gen_ai.usage.output_tokens"] === "number"
              ? attrs["gen_ai.usage.output_tokens"]
              : typeof attrs["llm.token_count.completion"] === "number"
                ? attrs["llm.token_count.completion"]
                : undefined;
          const cachedTok =
            typeof attrs["gen_ai.usage.cache_read_input_tokens"] === "number"
              ? attrs["gen_ai.usage.cache_read_input_tokens"]
              : typeof attrs["llm.token_count.prompt_details.cache_read"] === "number"
                ? attrs["llm.token_count.prompt_details.cache_read"]
                : undefined;

          const sessionId =
            typeof attrs["session.id"] === "string"
              ? attrs["session.id"]
              : typeof attrs["langfuse.session.id"] === "string"
                ? attrs["langfuse.session.id"]
                : undefined;
          if (sessionId && !traceSessions.has(traceId)) {
            traceSessions.set(traceId, sessionId);
          }

          const rawTags = attrs["tag.tags"] ?? attrs["langfuse.trace.tags"];
          if (Array.isArray(rawTags)) {
            const set = traceTags.get(traceId) ?? new Set<string>();
            for (const t of rawTags) {
              if (typeof t === "string" && t.trim()) set.add(t.trim());
            }
            traceTags.set(traceId, set);
          }

          const obs: RawObservation = {
            id: spanId,
            traceId,
            parentObservationId: parentId,
            isRootObservation: parentId === null,
            type: obsType,
            name: typeof sp["name"] === "string" ? sp["name"] : null,
            startTime: nanoToIso(sp["startTimeUnixNano"]) ?? null,
            endTime: nanoToIso(sp["endTimeUnixNano"]) ?? null,
            model,
            level: isErr ? "ERROR" : "DEFAULT",
            statusMessage: typeof statusObj?.["message"] === "string" ? statusObj["message"] : null,
            ...spanPayloads(obsType, attrs),
            metadata: {
              ...attrs,
              ...(isErr ? { "otel.status_code": "ERROR" } : {}),
            },
            usage: {
              input: inputTok,
              output: outputTok,
              cachedInput: cachedTok,
            },
          };

          if (parentId === null && obs.name && !traceNames.has(traceId)) {
            traceNames.set(traceId, obs.name);
          }
          const list = byTrace.get(traceId) ?? [];
          list.push(obs);
          byTrace.set(traceId, list);
        }
      }
    }
  }

  const bundles: RawTraceBundle[] = [];
  for (const [traceId, observations] of byTrace.entries()) {
    // Some instrumentations send "an agent was defined" as a trace of its own. It is not a run.
    if (!ranSomething.has(traceId)) continue;
    promoteUnmeteredAgents(observations);
    const tags = traceTags.get(traceId);
    bundles.push({
      traceId,
      sessionId: traceSessions.get(traceId) ?? null,
      name: traceNames.get(traceId) ?? null,
      tags: tags ? [...tags].sort() : null,
      observations,
    });
  }
  return bundles;
}

/**
 * Converts a single OTLP ExportTraceServiceRequest ({ resourceSpans: [...] }) into RawTraceBundle[].
 */
export function parseOtlpTraceExport(payload: Record<string, unknown>): RawTraceBundle[] {
  return parseOtlpTraceExports([payload]);
}

// Pre-normalized exports bypass the raw adapters. Validate their report-facing
// fields and evidence types here, before any caller can aggregate or render them.
const count = z.number().int().safe().nonnegative();
const duration = z.number().finite().nonnegative();
const identifier = z.string().trim().min(1);
const instant = z.string().refine(value => Number.isFinite(Date.parse(value)));
const token = z.string().regex(/^[a-zA-Z0-9._-]{1,48}$/);
const strings = z.array(z.string());
const usage = {
  inputTokens: count, outputTokens: count, cachedInputTokens: count,
  cacheCreationInputTokens: count, cacheCreation1hTokens: count,
};
const normalizedStep = z.object({
  stepIndex: count, turnIndex: count, agentScopeId: identifier, parallelGroupId: z.string().optional(),
  spanId: identifier, parentSpanId: z.string().optional(), toolCallId: z.string().optional(),
  rawToolName: z.string(), canonicalToolKey: identifier,
  cliInvocation: z.object({
    binary: identifier, subcommandPath: strings, fixedFlags: strings, pipelineFilters: strings.optional(),
    extractedArgs: z.record(z.string(), z.string()), allowlistedReadOnly: z.boolean(),
    advisoryTaintSource: z.boolean().optional(), rejectedReason: z.string().optional(),
  }).strict().optional(),
  rawInput: z.unknown(), input: z.record(z.string(), z.unknown()).nullable(), output: z.unknown(),
  outputBytes: count, outputFullChars: count.optional(), outputItemCount: count.optional(),
  hasIoPayload: z.boolean().optional(), inputHash: z.string().optional(), mcpServer: z.string().optional(),
  ioTruncated: z.boolean(), ioOmittedReason: z.enum(["truncated", "media_ref", "unparseable"]).optional(),
  responsePairingAmbiguous: z.boolean(), replyConflict: z.boolean().optional(), mcpEnvelopeUnwrapped: z.boolean(),
  startedAt: instant.optional(), endedAt: instant.optional(), durationMs: duration.nullable(),
  timingSource: z.enum(["span", "turn_gap_estimate", "unknown"]),
  isError: z.boolean(), isStartupFailure: z.boolean().optional(),
  errorClass: z.enum(["http_401", "http_403", "http_404", "http_429", "http_5xx", "enoent",
    "timeout", "validation", "network", "startup_failed", "cancelled", "other"]).optional(),
  errorType: token.optional(), errorCode: token.optional(), httpStatus: count.optional(),
  policy: z.object({
    sideEffect: z.enum(["read_only", "mutating", "unknown"]), verified: z.boolean(),
    taintSource: z.boolean().optional(), allowedOrigins: strings.optional(),
    requiresAllowedOrigins: z.boolean().optional(), trustedBindingArgs: strings.optional(),
  }).strict(),
  retryOfStepIndex: count.optional(),
}).strict();
const normalizedTrace = z.object({
  traceId: identifier, sessionId: z.string().optional(), name: z.string().optional(), tags: strings,
  startedAt: instant, endedAt: instant.optional(), durationMs: duration.nullable(),
  providers: z.array(z.enum(["anthropic", "gemini", "openai_chat", "openai_responses", "otel_genai", "mcp", "unknown"])),
  models: strings, usageByModel: z.array(z.object({ model: identifier, ...usage }).strict()).optional(),
  rootInput: z.unknown(), inputTruncated: z.literal(true).optional(),
  modelTurns: z.array(z.object({ startedAt: instant.optional(), told: strings, said: z.unknown().optional(), cut: z.literal(true).optional() }).strict()).optional(),
  finalOutput: z.unknown(), status: z.enum(["ok", "error", "timeout", "unknown"]),
  totals: z.object({
    ...usage, cacheCreationInputTokens: count.optional(), cacheCreation1hTokens: count.optional(),
    llmTurns: count, unmeteredTurns: count.optional(), toolCalls: count, toolResultBytes: count,
    maxToolSchemaBytes: count.optional(), maxContextTokens: count.optional(), compactionCount: count.optional(),
    totalModelMs: duration.optional(), totalToolMs: duration.optional(), waveCount: count.optional(),
  }).strict(),
  telemetryMode: z.enum(["full_io", "metadata_only", "mixed"]).optional(),
  backendPath: z.string().optional(),
  agentSource: z.enum(["claude_code", "codex", "factory_droid", "antigravity", "gemini_cli",
    "opencode", "cursor", "file", "langfuse"]).optional(),
  runKind: token.optional(), routineId: token.optional(),
  workspaceRoot: z.string().optional(), sourceFilePath: z.string().optional(),
  agentScopes: z.array(identifier), steps: z.array(normalizedStep),
}).strict();

function isAlreadyNormalizedTrace(obj: unknown): obj is NormalizedTrace {
  if (!obj || typeof obj !== "object" || !("traceId" in obj) || !("steps" in obj || "agentScopes" in obj)) return false;
  const result = normalizedTrace.safeParse(obj);
  if (!result.success || result.data.totals.toolCalls !== result.data.steps.length ||
      result.data.steps.some((step, i) => step.stepIndex !== i || !result.data.agentScopes.includes(step.agentScopeId))) {
    // Do not include Zod's rejected enum values or unknown keys in diagnostics.
    throw new Error("Invalid normalized trace. Check agentSource, trace fields, step order, scopes and totals.");
  }
  return true;
}

/** The start of the error for Langfuse's list of traces, which names the observations and leaves out what is in them. */
export const OBSERVATION_IDS_ONLY = "Observation IDs without the observations";

function isRawObservation(obj: unknown): obj is RawObservation {
  if (!obj || typeof obj !== "object") return false;
  const o = obj as Record<string, unknown>;
  return typeof o["id"] === "string" && typeof o["traceId"] === "string" && !Array.isArray(o["observations"]);
}

function isRawTraceObj(obj: unknown): obj is Record<string, unknown> {
  if (!obj || typeof obj !== "object") return false;
  const o = obj as Record<string, unknown>;
  return (
    (typeof o["traceId"] === "string" || typeof o["id"] === "string") &&
    Array.isArray(o["observations"])
  );
}

/** Langfuse's "Download JSON" on a trace puts the trace beside its observations: {"trace": {...}, "observations": [...]}. */
function unwrapDownloadedTrace(item: unknown): unknown {
  if (!item || typeof item !== "object" || Array.isArray(item) || isRawTraceObj(item)) return item;
  const { trace, observations } = item as { trace?: unknown; observations?: unknown };
  if (!trace || typeof trace !== "object" || typeof (trace as { id?: unknown }).id !== "string" || !Array.isArray(observations)) return item;
  return { ...trace, observations };
}

function toBundleFromTraceObj(obj: Record<string, unknown>): RawTraceBundle {
  const traceId = String(obj["traceId"] ?? obj["id"]);
  const obsArr = Array.isArray(obj["observations"]) ? (obj["observations"] as RawObservation[]) : [];
  if (obsArr.some(obs => typeof obs === "string")) throw new Error(OBSERVATION_IDS_ONLY);
  return {
    traceId,
    sessionId: typeof obj["sessionId"] === "string" ? obj["sessionId"] : null,
    name: typeof obj["name"] === "string" ? obj["name"] : null,
    tags: Array.isArray(obj["tags"]) ? (obj["tags"] as string[]) : null,
    timestamp: typeof obj["timestamp"] === "string" ? obj["timestamp"] : null,
    status: typeof obj["status"] === "string" ? obj["status"] : null,
    input: obj["input"],
    output: obj["output"],
    metadata:
      obj["metadata"] && typeof obj["metadata"] === "object" && !Array.isArray(obj["metadata"])
        ? (obj["metadata"] as Record<string, unknown>)
        : null,
    observations: obsArr,
  };
}

function groupRawObservations(observations: RawObservation[]): RawTraceBundle[] {
  const byTrace = new Map<string, RawObservation[]>();
  for (const obs of observations) {
    const list = byTrace.get(obs.traceId) ?? [];
    list.push(obs);
    byTrace.set(obs.traceId, list);
  }
  const bundles: RawTraceBundle[] = [];
  for (const [traceId, obsList] of byTrace.entries()) {
    const root = obsList.find((o) => o.isRootObservation || !o.parentObservationId);
    const meta = root?.metadata;
    bundles.push({
      traceId,
      name:
        (typeof meta?.["traceName"] === "string" ? meta["traceName"] : null) ??
        root?.name ??
        null,
      tags: Array.isArray(meta?.["traceTags"]) ? (meta["traceTags"] as string[]) : null,
      observations: obsList,
    });
  }
  return bundles;
}

export function parseTraceText(rawText: string, config: HabakiConfig, options: FileOptions = {}): LoadFileResult {
  const result = parseTraceItems(rawText, config, options);
  assertTraceDepth(result.traces);
  return result;
}

/** Protect and check also need the messages that the model got. Other commands leave them out to save memory. */
const evaluationOptions = (options: FileOptions) => options.strictEvaluation ? { strictEvaluation: true } : {};

function parseTraceItems(rawText: string, config: HabakiConfig, options: FileOptions): LoadFileResult {
  const trimmed = rawText.trim();
  if (!trimmed) return { traces: [], skippedInFlight: 0 };
  const evaluation = evaluationOptions(options);

  let parsed: unknown;
  let isJsonl = false;
  try {
    parsed = parseJson(trimmed);
  } catch {
    isJsonl = true;
  }

  if (isJsonl) {
    const items: unknown[] = [];
    for (const [index, raw] of rawText.split("\n").entries()) {
      const line = raw.trim();
      if (!line) continue;
      try {
        items.push(parseJson(line));
      } catch {
        // A first line that only opens something belongs to one document spread over many lines.
        const at = !items.length && /[[{,]$/.test(line) ? invalidJsonLine(rawText) : index + 1;
        throw new Error(`Invalid trace data at line ${at}. Provide valid JSON or one complete JSON value per line (JSONL).`);
      }
    }
    return normalizeParsedItems(items, config, options);
  }

  if (Array.isArray(parsed)) {
    return normalizeParsedItems(parsed, config, options);
  }

  if (parsed && typeof parsed === "object") {
    const obj = unwrapDownloadedTrace(parsed) as Record<string, unknown>;
    // OTLP ExportTraceServiceRequest
    if (Array.isArray(obj["resourceSpans"])) {
      const bundles = parseOtlpTraceExports([obj], options);
      return {
        traces: bundles.map((b) => normalizeTraceBundle(b, config, { strictEvaluation: options.strictEvaluation ?? false })),
        skippedInFlight: 0,
      };
    }
    if (isPhoenixExport(obj)) return normalizeParsedItems([obj], config, options);
    // Langfuse API envelope { data: [...] }
    if (Array.isArray(obj["data"])) {
      return normalizeParsedItems(obj["data"], config, options);
    }
    if (isGeminiCliSessionObject(obj)) {
      const p = parseGeminiCliSession(obj, "gemini-file");
      return { traces: [normalizeTraceBundle(p.bundle, config, evaluation)], skippedInFlight: 0 };
    }
    if (isOpenCodeSessionObject(obj)) {
      const p = parseOpenCodeExportObject(obj, "opencode-file");
      return { traces: [normalizeTraceBundle(p.bundle, config, evaluation)], skippedInFlight: 0 };
    }
    if (isCursorComposerObject(obj)) {
      const p = parseCursorComposerSession(obj, "cursor-file");
      return { traces: [normalizeTraceBundle(p.bundle, config, evaluation)], skippedInFlight: 0 };
    }
    // Single trace bundle
    if (isRawTraceObj(obj)) {
      return {
        traces: [normalizeTraceBundle(toBundleFromTraceObj(obj), config, evaluation)],
        skippedInFlight: 0,
      };
    }
    if (isAlreadyNormalizedTrace(obj)) {
      return { traces: [obj], skippedInFlight: 0 };
    }
  }

  throw new Error(
    "Unsupported trace file format. Expected Langfuse trace JSON/JSONL, v2 observations dump, a Phoenix export, or OTLP ExportTraceServiceRequest JSON.",
  );
}

function isLangSmithRun(obj: unknown): obj is Record<string, unknown> {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  const o = obj as Record<string, unknown>;
  return (
    typeof o["id"] === "string" &&
    typeof o["run_type"] === "string" &&
    ["llm", "tool", "chain", "retriever", "prompt", "parser", "embedding"].includes(
      o["run_type"].toLowerCase(),
    )
  );
}

/**
 * Converts LangSmith / LangGraph exported run records (JSON array or JSONL) into RawTraceBundle[].
 */
export function parseLangSmithRuns(runs: Array<Record<string, unknown>>): RawTraceBundle[] {
  const byTrace = new Map<string, RawObservation[]>();
  const traceMeta = new Map<
    string,
    { name?: string | null; sessionId?: string | null; tags: Set<string>; input?: unknown; output?: unknown }
  >();

  for (const r of runs) {
    const id = String(r["id"]);
    const traceId = typeof r["trace_id"] === "string" && r["trace_id"] ? r["trace_id"] : id;
    const parentId =
      typeof r["parent_run_id"] === "string" && r["parent_run_id"] ? r["parent_run_id"] : null;
    const runType = String(r["run_type"] ?? "").toLowerCase();

    let obsType = "SPAN";
    if (runType === "tool") obsType = "TOOL";
    else if (runType === "llm") obsType = "GENERATION";

    const extra =
      r["extra"] && typeof r["extra"] === "object" && !Array.isArray(r["extra"])
        ? (r["extra"] as Record<string, unknown>)
        : null;
    const meta =
      extra?.["metadata"] && typeof extra["metadata"] === "object" && !Array.isArray(extra["metadata"])
        ? (extra["metadata"] as Record<string, unknown>)
        : {};
    const inv =
      extra?.["invocation_params"] &&
      typeof extra["invocation_params"] === "object" &&
      !Array.isArray(extra["invocation_params"])
        ? (extra["invocation_params"] as Record<string, unknown>)
        : {};

    const model =
      typeof meta["ls_model_name"] === "string"
        ? meta["ls_model_name"]
        : typeof inv["model"] === "string"
          ? inv["model"]
          : typeof inv["model_name"] === "string"
            ? inv["model_name"]
            : null;
    const provider = typeof meta["ls_provider"] === "string" ? meta["ls_provider"] : undefined;
    const errText = typeof r["error"] === "string" && r["error"].trim() ? r["error"] : null;
    const callId = [extra?.["tool_call_id"], meta["lc_tool_call_id"]].find(id => typeof id === "string" && id);

    const obs: RawObservation = {
      id,
      traceId,
      parentObservationId: parentId,
      isRootObservation: parentId === null,
      type: obsType,
      name: typeof r["name"] === "string" ? r["name"] : null,
      startTime: typeof r["start_time"] === "string" ? r["start_time"] : null,
      endTime: typeof r["end_time"] === "string" ? r["end_time"] : null,
      model,
      level: errText ? "ERROR" : "DEFAULT",
      statusMessage: errText,
      input: r["inputs"] ?? null,
      output: r["outputs"] ?? null,
      metadata: {
        ...meta,
        ...(provider ? { "habaki.provider": provider } : {}),
        ...(callId ? { "gen_ai.tool.call.id": callId } : {}),
        "langfuse.observation.type": obsType,
      },
      usage:
        typeof r["prompt_tokens"] === "number" || typeof r["completion_tokens"] === "number"
          ? {
              input: typeof r["prompt_tokens"] === "number" ? r["prompt_tokens"] : undefined,
              output:
                typeof r["completion_tokens"] === "number" ? r["completion_tokens"] : undefined,
            }
          : undefined,
    };

    const list = byTrace.get(traceId) ?? [];
    list.push(obs);
    byTrace.set(traceId, list);

    const tm = traceMeta.get(traceId) ?? { tags: new Set<string>() };
    if (Array.isArray(r["tags"])) {
      for (const t of r["tags"]) {
        if (typeof t === "string" && t.trim()) tm.tags.add(t.trim());
      }
    }
    if (!tm.sessionId && typeof r["session_id"] === "string" && r["session_id"]) {
      tm.sessionId = r["session_id"];
    }
    if (parentId === null) {
      tm.name = typeof r["name"] === "string" ? r["name"] : tm.name;
      if (r["inputs"] !== undefined) tm.input = r["inputs"];
      if (r["outputs"] !== undefined) tm.output = r["outputs"];
    }
    traceMeta.set(traceId, tm);
  }

  const bundles: RawTraceBundle[] = [];
  for (const [traceId, observations] of byTrace.entries()) {
    const tm = traceMeta.get(traceId);
    bundles.push({
      traceId,
      sessionId: tm?.sessionId ?? null,
      name: tm?.name ?? null,
      tags: tm && tm.tags.size > 0 ? [...tm.tags].sort() : null,
      input: tm?.input,
      output: tm?.output,
      observations,
    });
  }
  return bundles;
}

function normalizeParsedItems(items: unknown[], config: HabakiConfig, options: FileOptions): LoadFileResult {
  const normalized: NormalizedTrace[] = [];
  const evaluation = evaluationOptions(options);
  let unrecognized = 0;
  const rawObs: RawObservation[] = [];
  const otlpPayloads: Array<Record<string, unknown>> = [];
  const langsmithRuns: Array<Record<string, unknown>> = [];
  const phoenix: unknown[] = [];

  for (const entry of items) {
    const item = unwrapDownloadedTrace(entry);
    if (isAlreadyNormalizedTrace(item)) {
      normalized.push(item);
    } else if (isGeminiCliSessionObject(item)) {
      const parsed = parseGeminiCliSession(item, `gemini-file-${normalized.length + 1}`);
      normalized.push(normalizeTraceBundle(parsed.bundle, config, evaluation));
    } else if (isOpenCodeSessionObject(item)) {
      const parsed = parseOpenCodeExportObject(item, `opencode-file-${normalized.length + 1}`);
      normalized.push(normalizeTraceBundle(parsed.bundle, config, evaluation));
    } else if (isCursorComposerObject(item)) {
      const parsed = parseCursorComposerSession(item, `cursor-file-${normalized.length + 1}`);
      normalized.push(normalizeTraceBundle(parsed.bundle, config, evaluation));
    } else if (isRawTraceObj(item)) {
      normalized.push(normalizeTraceBundle(toBundleFromTraceObj(item), config, evaluation));
    } else if (isPhoenixExport(item)) {
      phoenix.push(item);
    } else if (isLangSmithRun(item)) {
      langsmithRuns.push(item);
    } else if (isRawObservation(item) && (!options.strictEvaluation || item.type)) {
      rawObs.push(item);
    } else if (
      item &&
      typeof item === "object" &&
      Array.isArray((item as Record<string, unknown>)["resourceSpans"])
    ) {
      otlpPayloads.push(item as Record<string, unknown>);
    } else {
      unrecognized++;
    }
  }

  if (phoenix.length) otlpPayloads.push(phoenixToOtlp(phoenix, options));

  // Merge multi-line OTLP JSONL spans sharing the same traceId before normalization
  if (otlpPayloads.length > 0) {
    const bundles = parseOtlpTraceExports(otlpPayloads, options);
    for (const b of bundles) {
      normalized.push(normalizeTraceBundle(b, config, { strictEvaluation: options.strictEvaluation ?? false }));
    }
  }

  if (langsmithRuns.length > 0) {
    const bundles = parseLangSmithRuns(langsmithRuns);
    for (const b of bundles) {
      normalized.push(normalizeTraceBundle(b, config, evaluation));
    }
  }

  if (rawObs.length > 0) {
    const bundles = groupRawObservations(rawObs);
    for (const b of bundles) {
      normalized.push(normalizeTraceBundle(b, config, { strictEvaluation: options.strictEvaluation ?? false }));
    }
  }

  // Each supported local JSONL transcript is one case, not a list of independent traces.
  const transcript = normalized.length === 0 && !phoenix.length && unrecognized === items.length;
  if (normalized.length === 0 && !phoenix.length) {
    if (isClaudeCodeJsonlRecords(items)) {
      const parsed = parseClaudeCodeRecords(items, "claude-code-file");
      normalized.push(normalizeTraceBundle(parsed.bundle, config, evaluation));
    } else if (isCodexJsonlRecords(items)) {
      const parsed = parseCodexRecords(items, "codex-file");
      normalized.push(normalizeTraceBundle(parsed.bundle, config, evaluation));
    } else if (isFactoryDroidJsonlRecords(items)) {
      const parsed = parseFactoryDroidRecords(items, null, undefined, "factory-droid-file");
      normalized.push(normalizeTraceBundle(parsed.bundle, config, evaluation));
    } else if (isAntigravityTranscriptRecords(items)) {
      const parsed = parseAntigravityTranscriptRecords(items, "antigravity-file");
      normalized.push(normalizeTraceBundle(parsed.bundle, config, evaluation));
    }
  }

  if (options.strictEvaluation && unrecognized && !(transcript && normalized.length === 1)) {
    throw new Error("Unrecognized evaluation record. Check the export format and include observations for every trace, even when empty.");
  }
  const skipped = transcript && normalized.length === 1 ? 0 : unrecognized;
  return { traces: normalized, skippedInFlight: 0, ...(skipped ? { unrecognizedRecords: skipped } : {}) };
}

async function discoverTraceFilesInDir(dirPath: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        await walk(full);
      } else if (ent.isFile() && (ent.name.endsWith(".json") || ent.name.endsWith(".jsonl"))) {
        found.push(full);
      }
    }
  };
  await walk(dirPath);
  found.sort();
  return found;
}

/** Where in the input a load error is, such as " (bad.jsonl, line 3)". Never any content. */
export function traceErrorPlace(error: unknown): string {
  if (!(error instanceof Error)) return "";
  const file = "traceFile" in error ? printable(String(error.traceFile)) : undefined;
  const line = /^Invalid trace data at line (\d+)/.exec(error.message)?.[1];
  const parts = [file, line && `line ${line}`].filter(Boolean);
  return parts.length ? ` (${parts.join(", ")})` : "";
}

/** Node can't hold a longer text than this in one string, and refuses files over 2 GB outright. */
export function isTooLarge(error: unknown): boolean {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  return code === "ERR_STRING_TOO_LONG" || code === "ERR_FS_FILE_TOO_LARGE" ||
    // What readFile gives for a file between the two limits. It has no code.
    (error instanceof RangeError && error.message === "Invalid string length");
}

/**
 * Strictly zero-socket offline file, directory, or stdin (`-`) loader.
 */
export async function loadTracesFromFile(
  filePath: string,
  config: HabakiConfig,
  options: FileOptions = {},
): Promise<LoadFileResult> {
  if (filePath === "-") {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    }
    return parseTraceText(Buffer.concat(chunks).toString("utf8"), config, options);
  }
  const st = await stat(filePath);
  if (st.isDirectory()) {
    const files = await discoverTraceFilesInDir(filePath);
    const traces: NormalizedTrace[] = [];
    let skippedInFlight = 0;
    let unrecognizedRecords = 0;
    for (const f of files) {
      let loaded: LoadFileResult;
      try {
        loaded = parseTraceText(await readFile(f, "utf8"), config, options);
      } catch (error) {
        // Which of the files it was. The message itself may only name closed sets and line numbers.
        if (error instanceof Error) Object.assign(error, { traceFile: path.relative(filePath, f) });
        throw error;
      }
      for (const tr of loaded.traces) {
        tr.sourceFilePath = f;
      }
      traces.push(...loaded.traces);
      skippedInFlight += loaded.skippedInFlight;
      unrecognizedRecords += loaded.unrecognizedRecords ?? 0;
    }
    return { traces, skippedInFlight, ...(unrecognizedRecords ? { unrecognizedRecords } : {}) };
  }
  const text = await readFile(filePath, "utf8");
  const loaded = parseTraceText(text, config, options);
  const abs = path.resolve(filePath);
  for (const tr of loaded.traces) {
    tr.sourceFilePath = abs;
  }
  return loaded;
}
