import {
  classifyErrorText,
  classifyStructuredError,
  type IoOmittedReason,
  type NormalizedStep,
  type NormalizedTrace,
  type ModelUsage,
  type ProviderKind,
  type TimingSource,
} from "../ir/trace.js";
import { resolveToolPolicy, type HabakiConfig } from "../config.js";
import { parseJson } from "./exact-json.js";
import { analyzeShellInvocation, canonicalizeToolKey } from "./posix-lexer.js";
import {
  agentHistory,
  canonicalMessages,
  classifySpan,
  isGraphNode,
  isHandoff,
  langChainGenerations,
  looksLikeToolSpan,
  outputToolNames,
  parsePythonLiteral,
  saysNotExecuted,
  toolSpanCallId,
  toolSpanName,
  unwrapToolInput,
  unwrapToolOutput,
} from "./span-conventions.js";
import { isNativeMcpServer, normalizeObservedToolName } from "./tool-names.js";

function validTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export interface RawObservation {
  id: string;
  traceId: string;
  parentObservationId?: string | null;
  type?: string; // "GENERATION" | "SPAN" | "TOOL" | "AGENT" | "EVENT"
  name?: string | null;
  startTime?: string | null;
  endTime?: string | null;
  model?: string | null;
  level?: string | null;
  status?: string | null;
  statusMessage?: string | null;
  input?: unknown;
  output?: unknown;
  metadata?: Record<string, unknown> | null;
  usage?: {
    input?: number;
    output?: number;
    total?: number;
    cachedInput?: number;
    cacheCreationInput?: number;
    cacheCreation1hTokens?: number;
    inputTokens?: number;
    outputTokens?: number;
    cacheReadInputTokens?: number;
    cacheCreationInputTokens?: number;
  } | null;
  usageDetails?: Record<string, number> | null;
  isRootObservation?: boolean;
}

export interface RawTraceBundle {
  traceId: string;
  sessionId?: string | null;
  name?: string | null;
  tags?: string[] | null;
  timestamp?: string | null;
  status?: string | null;
  input?: unknown;
  output?: unknown;
  metadata?: Record<string, unknown> | null;
  /** Optional RAM-only session working directory for workspace confinement checks (never emitted). */
  workspaceRoot?: string | null;
  observations: RawObservation[];
}

export interface TruncationCheck {
  truncated: boolean;
  reason?: IoOmittedReason;
  parsed: unknown;
  rawBytes: number;
}

const LANGFUSE_MEDIA_RE = /@@@langfuseMedia:[^@]+@@@/;
const TRUNCATION_MARKER_RE =
  /\.\.\.\s*\[truncated\]|\[output truncated\]|<truncated>|(?:…|\.\.\.)\s*\d+\s+(?:chars?|characters?|tokens?|lines?)\s+(?:truncated|omitted)/i;

/** "[msg_7] Printer on fire" and "[INFO] Done" are texts. A list that was cut never closes its first bracket this way. */
const BRACKETED_LABEL_RE = /^\[[\p{L}\p{N}][^[\]{}"',]{0,80}\]/u;

export function inspectAndParseIo(raw: unknown): TruncationCheck {
  if (raw === undefined || raw === null) {
    return { truncated: false, parsed: null, rawBytes: 0 };
  }
  if (typeof raw === "string") {
    const rawBytes = Buffer.byteLength(raw, "utf8");
    if (LANGFUSE_MEDIA_RE.test(raw)) {
      return { truncated: true, reason: "media_ref", parsed: raw, rawBytes };
    }
    const trimmed = raw.trim();
    const looksLikeJson =
      (trimmed.startsWith("{") && !trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && !trimmed.endsWith("]"));
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const parsed: unknown = parseJson(trimmed);
        if (TRUNCATION_MARKER_RE.test(raw)) {
          return { truncated: true, reason: "truncated", parsed, rawBytes };
        }
        return { truncated: false, parsed, rawBytes };
      } catch {
        const python = TRUNCATION_MARKER_RE.test(raw) ? undefined : parsePythonLiteral(trimmed);
        if (python) return { truncated: false, parsed: python.value, rawBytes };
        if (BRACKETED_LABEL_RE.test(trimmed) && !TRUNCATION_MARKER_RE.test(raw)) return { truncated: false, parsed: raw, rawBytes };
        return {
          truncated: true,
          reason: looksLikeJson || TRUNCATION_MARKER_RE.test(raw) ? "truncated" : "unparseable",
          parsed: raw,
          rawBytes,
        };
      }
    }
    if (TRUNCATION_MARKER_RE.test(raw)) {
      return { truncated: true, reason: "truncated", parsed: raw, rawBytes };
    }
    return { truncated: false, parsed: raw, rawBytes };
  }

  let serialized = "";
  try {
    serialized = JSON.stringify(raw) ?? "";
  } catch {
    return { truncated: true, reason: "unparseable", parsed: raw, rawBytes: 0 };
  }
  const rawBytes = Buffer.byteLength(serialized, "utf8");
  if (LANGFUSE_MEDIA_RE.test(serialized)) {
    return { truncated: true, reason: "media_ref", parsed: raw, rawBytes };
  }
  if (TRUNCATION_MARKER_RE.test(serialized)) {
    return { truncated: true, reason: "truncated", parsed: raw, rawBytes };
  }
  return { truncated: false, parsed: raw, rawBytes };
}

export function unwrapMcpEnvelope(val: unknown): {
  unwrapped: unknown;
  wasMcpEnvelope: boolean;
  mcpIsError: boolean;
} {
  if (!val || typeof val !== "object" || Array.isArray(val)) {
    return { unwrapped: val, wasMcpEnvelope: false, mcpIsError: false };
  }
  const obj = val as Record<string, unknown>;
  const content = obj["content"];
  if (!Array.isArray(content) || content.length === 0) {
    return { unwrapped: val, wasMcpEnvelope: false, mcpIsError: false };
  }
  const allBlocks = content.every(
    (b) => b && typeof b === "object" && typeof (b as Record<string, unknown>)["type"] === "string",
  );
  if (!allBlocks) {
    return { unwrapped: val, wasMcpEnvelope: false, mcpIsError: false };
  }
  const mcpIsError = obj["isError"] === true;
  const textBlocks = content
    .filter((b) => (b as Record<string, unknown>)["type"] === "text")
    .map((b) => String((b as Record<string, unknown>)["text"] ?? ""));
  if (textBlocks.length === 0) {
    return { unwrapped: val, wasMcpEnvelope: true, mcpIsError };
  }
  const combined = textBlocks.join("\n").trim();
  if (combined.startsWith("{") || combined.startsWith("[")) {
    try {
      return { unwrapped: parseJson(combined), wasMcpEnvelope: true, mcpIsError };
    } catch {
      return { unwrapped: combined, wasMcpEnvelope: true, mcpIsError };
    }
  }
  return { unwrapped: combined, wasMcpEnvelope: true, mcpIsError };
}

function unwrapToolResultContent(content: unknown): {
  value: unknown;
  rawBytes: number;
  truncated: boolean;
  reason?: IoOmittedReason;
  mcpUnwrapped: boolean;
  mcpIsError: boolean;
} {
  const io = inspectAndParseIo(content);
  let val = io.parsed;
  let mcpUnwrapped = false;
  let mcpIsError = false;

  // Anthropic tool_result content can be array of { type: "text", text: "..." }
  if (Array.isArray(val) && val.length > 0) {
    const allBlocks = val.every(
      (b) => b && typeof b === "object" && typeof (b as Record<string, unknown>)["type"] === "string",
    );
    if (allBlocks) {
      const textParts = val
        .filter((b) => (b as Record<string, unknown>)["type"] === "text")
        .map((b) => String((b as Record<string, unknown>)["text"] ?? ""));
      if (textParts.length > 0) {
        mcpUnwrapped = true;
        const joined = textParts.join("\n").trim();
        if (joined.startsWith("{") || joined.startsWith("[")) {
          try {
            val = parseJson(joined);
          } catch {
            val = joined;
          }
        } else {
          val = joined;
        }
      }
    }
  }

  const mcp = unwrapMcpEnvelope(val);
  if (mcp.wasMcpEnvelope) {
    val = mcp.unwrapped;
    mcpUnwrapped = true;
    mcpIsError = mcp.mcpIsError;
  }

  return {
    value: val,
    rawBytes: io.rawBytes,
    truncated: io.truncated,
    reason: io.reason,
    mcpUnwrapped,
    mcpIsError,
  };
}

function toRecordOrNull(val: unknown): Record<string, unknown> | null {
  if (typeof val === "string") {
    const t = val.trim();
    if (t.startsWith("{")) {
      try {
        const parsed: unknown = parseJson(t);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        return null;
      }
    }
    return null;
  }
  if (val && typeof val === "object" && !Array.isArray(val)) {
    return val as Record<string, unknown>;
  }
  return null;
}

// Guard against unset/epoch-zero OTel/Langfuse sentinel timestamps (e.g. "1970-01-01T00:00:00.000Z")
const MIN_VALID_EPOCH_MS = Date.UTC(2000, 0, 1);
const NS_PER_MS = 1_000_000n;

/** Date.parse drops digits beyond milliseconds. Keep them until after subtraction. */
export function parseTimestampNs(iso?: string | null): bigint | null {
  if (!iso || typeof iso !== "string") return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms) || ms < MIN_VALID_EPOCH_MS) return null;
  const tail = /:\d{2}\.\d{3}(\d{1,6})/.exec(iso)?.[1];
  return BigInt(ms) * NS_PER_MS + (tail ? BigInt(tail.padEnd(6, "0")) : 0n);
}

export function timestampIso(ns: bigint): string {
  const iso = new Date(Number(ns / NS_PER_MS)).toISOString();
  const remainder = ns % NS_PER_MS;
  return remainder ? iso.slice(0, -1) + String(remainder).padStart(6, "0") + "Z" : iso;
}

function msBetween(start?: string | null, end?: string | null): number | null {
  const s = parseTimestampNs(start);
  const e = parseTimestampNs(end);
  if (s === null || e === null || e < s) return null;
  return Number(e - s) / 1e6;
}

function compareStart(a?: string | null, b?: string | null): number {
  const first = parseTimestampNs(a);
  const second = parseTimestampNs(b);
  // Stable sort preserves record order when there is no timing evidence.
  return first === null || second === null ? 0 : Number(first - second);
}

function normalizeAliasToolName(name: string, metadata?: Record<string, unknown> | null): string {
  const lower = name.toLowerCase();
  if (lower.startsWith("mcp__")) return lower;
  const server =
    typeof metadata?.["mcpServer"] === "string"
      ? metadata["mcpServer"]
      : typeof metadata?.["mcp_server"] === "string"
        ? metadata["mcp_server"]
        : undefined;
  if (server) {
    return `mcp__${server.toLowerCase()}__${lower}`;
  }
  if (lower.includes(".")) {
    const idx = lower.indexOf(".");
    return `mcp__${lower.slice(0, idx)}__${lower.slice(idx + 1)}`;
  }
  return lower;
}

function scalarEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (
    (typeof a === "number" && typeof b === "string" && String(a) === b) ||
    (typeof a === "string" && typeof b === "number" && a === String(b))
  ) {
    return true;
  }
  return false;
}

function subsetMatch(genArgs: Record<string, unknown> | null, spanArgs: Record<string, unknown> | null): boolean {
  if (!genArgs || !spanArgs) return false;
  const genKeys = Object.keys(genArgs);
  // Empty {} wildcard match is forbidden here (handled only for single unmatched candidate)
  if (genKeys.length === 0) return false;
  for (const k of genKeys) {
    if (!(k in spanArgs)) return false;
    const gv = genArgs[k];
    const sv = spanArgs[k];
    if (gv && sv && typeof gv === "object" && typeof sv === "object") {
      if (JSON.stringify(gv) !== JSON.stringify(sv)) return false;
    } else if (!scalarEqual(gv, sv)) {
      return false;
    }
  }
  return true;
}

interface ToolResultRecord {
  value: unknown;
  rawBytes: number;
  truncated: boolean;
  reason?: IoOmittedReason;
  mcpUnwrapped: boolean;
  isError: boolean;
  errorText?: string;
}

interface ExtractedGenCall {
  provider: ProviderKind;
  genObsId: string;
  agentScopeId: string;
  turnIndex: number;
  parallelGroupId?: string;
  toolCallId?: string;
  name: string;
  rawInput: unknown;
  input: Record<string, unknown> | null;
  output: unknown;
  outputBytes: number;
  ioTruncated: boolean;
  ioOmittedReason?: IoOmittedReason;
  responsePairingAmbiguous: boolean;
  mcpEnvelopeUnwrapped: boolean;
  isError: boolean;
  errorText?: string;
  genStartTime?: string | null;
  genEndTime?: string | null;
  /** Call IDs whose results the model already had when it asked for this call. */
  resultsSeen?: Set<string>;
  replyConflict?: boolean;
  /** The model gave this ID to more than one call. */
  reusedId?: boolean;
  /** Where the request is in the conversation that a single model request holds. */
  historyIndex?: number;
}

/**
 * Extracts flattened attribute view from Langfuse OTel ingestion envelopes (`metadata.attributes`)
 * merged with top-level `metadata` (without mutating the original object).
 */
function getObservationAttributes(obs: RawObservation): Record<string, unknown> {
  const meta = obs.metadata;
  if (!meta || typeof meta !== "object") return {};
  const nested = meta["attributes"];
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    return { ...meta, ...(nested as Record<string, unknown>) };
  }
  return meta;
}

function findNumericAttr(attrs: Record<string, unknown>, suffixRe: RegExp): number | undefined {
  for (const [k, v] of Object.entries(attrs)) {
    if (!suffixRe.test(k)) continue;
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  }
  return undefined;
}

function findBooleanAttr(attrs: Record<string, unknown>, suffixRe: RegExp): boolean | undefined {
  for (const [k, v] of Object.entries(attrs)) {
    if (!suffixRe.test(k)) continue;
    if (typeof v === "boolean") return v;
    if (v === "true" || v === 1) return true;
    if (v === "false" || v === 0) return false;
  }
  return undefined;
}

function findStringAttr(attrs: Record<string, unknown>, suffixRe: RegExp): string | undefined {
  for (const [k, v] of Object.entries(attrs)) {
    if (!suffixRe.test(k)) continue;
    if (typeof v === "string" && v.trim().length > 0) return v.trim();
  }
  return undefined;
}

const RESULT_BYTES_RE = /(?:^|[._])(?:result|output|response)_bytes$/i;
const RESULT_CHARS_RE = /(?:^|[._])(?:result|output|response)_chars$/i;
const RESULT_FULL_CHARS_RE = /(?:^|[._])(?:(?:result|output|response)_full_(?:chars|bytes)|preview\.output\.original_chars)$/i;
/** `preview.output.truncated` says that the span holds only the start of the text. */
const RESULT_TRUNCATED_RE = /(?:^|[._])(?:(?:result|output|response)_truncated|preview\.output\.truncated)$/i;
const INPUT_TRUNCATED_RE = /(?:^|[._])preview\.input\.truncated$/i;
const RESULT_ITEM_COUNT_RE = /(?:^|[._])(?:result|output|response)_item_count$/i;
const TOOL_STATUS_RE = /(?:^|[._])tool_status$/i;
const ERROR_TYPE_RE = /(?:^|[._])error_type$/i;
const ERROR_CODE_RE = /(?:^|[._])error_code$/i;
const HTTP_STATUS_RE = /(?:^|[._])(?:http[._]status|http\.response\.status_code)$/i;
const STARTUP_FAILURE_RE = /(?:^|[._])startup_failure$/i;
const INPUT_HASH_RE = /(?:^|[._])input_hash$/i;
const MCP_SERVER_RE = /(?:^|[._])mcp[._]?server(?:[._]name)?$/i;
const BILLING_MODE_RE = /(?:^|[._])billing_mode$/i;
const RUN_KIND_RE = /(?:^|[._])run_kind$/i;
const ROUTINE_ID_RE = /(?:^|[._])routine_id$/i;
const WAVE_COUNT_RE = /(?:^|[._])wave_count$/i;
const TOOL_SCHEMA_SENT_BYTES_RE = /(?:^|[._])tool_schema_sent_bytes$/i;
const TOOL_SCHEMA_BYTES_RE = /(?:^|[._])tool_schema_bytes$/i;
const CONTEXT_TOKENS_RE = /(?:^|[._])context_tokens_(?:last_request|peak|start)$/i;
const COMPACTION_TRIGGERED_RE = /(?:^|[._])compaction_triggered$/i;
const MODEL_MS_RE = /(?:^|[._])model_ms$/i;
const TOOL_MS_RE = /(?:^|[._])tool_ms$/i;

const SAFE_CLOSED_TOKEN_RE = /^[a-zA-Z0-9._-]{1,48}$/;
const SAFE_HASH_TOKEN_RE = /^[a-zA-Z0-9_-]{16,128}$/;

function sanitizeClosedToken(val?: string): string | undefined {
  if (!val) return undefined;
  const trimmed = val.trim();
  return SAFE_CLOSED_TOKEN_RE.test(trimmed) ? trimmed : undefined;
}

function sanitizeHashToken(val?: string): string | undefined {
  if (!val) return undefined;
  const trimmed = val.trim();
  return SAFE_HASH_TOKEN_RE.test(trimmed) ? trimmed : undefined;
}

function isToolSpan(obs: RawObservation): boolean {
  const attrs = getObservationAttributes(obs);
  const name = obs.name ?? "";
  const type = (obs.type ?? String(attrs["langfuse.observation.type"] ?? "")).toUpperCase();
  const described = classifySpan(type === "TOOL" ? { ...attrs, "langfuse.observation.type": "TOOL" } : attrs, name);
  return described === "TOOL" || (type === "SPAN" && looksLikeToolSpan(attrs, name));
}

function resolveToolSpanName(obs: RawObservation): string {
  const name = toolSpanName(getObservationAttributes(obs)) ?? (obs.name || "unknown_tool");
  return name === obs.name ? name.replace(/^tool[:.]/, "") : name;
}

function resolveToolSpanCallId(obs: RawObservation): string | undefined {
  return toolSpanCallId(getObservationAttributes(obs), obs.output);
}

/**
 * Derives agentScopeId per SPEC §4.3. A subagent is work that another agent handed off and then
 * carried on from: a tool that ran a model, or an agent inside a run that also calls tools itself.
 *
 * An agent span alone does not make a subagent. Frameworks wrap the only agent in workflow, crew or
 * request spans, run several agents one after another under one parent, and open a span for each
 * step or graph node. All of that is the main workflow and stays in "root".
 */
function computeAgentScopes(observations: RawObservation[]): Map<string, string> {
  const byId = new Map(observations.map(obs => [obs.id, obs]));
  const typeOf = (obs: RawObservation) => (obs.type ?? "").toUpperCase();
  const isRoot = (obs: RawObservation) => obs.isRootObservation === true || !obs.parentObservationId;
  // A file can nest thousands of spans, so no step below may walk the same parents again for each span.
  /** Adds everything above a span to `marked`. Once a parent is marked, so is everything above it. */
  const markAbove = (obs: RawObservation, marked: Set<string>): void => {
    for (let id = obs.parentObservationId; id && id !== obs.id && !marked.has(id); ) {
      const parent = byId.get(id);
      if (!parent) return;
      marked.add(id);
      id = parent.parentObservationId;
    }
  };
  /** Finds the closest parent that is in `wanted`, and remembers the answer for every span it passed. */
  const closestIn = (wanted: ReadonlySet<string>): ((obs: RawObservation) => string | undefined) => {
    const known = new Map<string, string | undefined>();
    return ({ id: start }) => {
      if (known.has(start)) return known.get(start);
      const passed = new Set([start]);
      let id = byId.get(start)?.parentObservationId;
      let found: string | undefined;
      while (id && byId.has(id)) {
        if (passed.has(id)) {
          // Parents that lead back to the start. The others on the way do have the start above them.
          if (id === start && wanted.has(start)) found = start;
          break;
        }
        if (wanted.has(id) || known.has(id)) {
          found = wanted.has(id) ? id : known.get(id);
          break;
        }
        passed.add(id);
        id = byId.get(id)!.parentObservationId;
      }
      for (const span of passed) known.set(span, found);
      if (found === start) known.set(start, undefined);
      return known.get(start);
    };
  };

  const tools = new Set(observations.filter(isToolSpan).map(obs => obs.id));
  const runsModel = new Set<string>(); // has a model call or an agent anywhere inside
  const runsTool = new Set<string>(); // has a tool call anywhere inside
  const directModelCalls = new Map<string, number>();
  for (const obs of observations) {
    const isModel = typeOf(obs) === "GENERATION";
    if (isModel && obs.parentObservationId) {
      directModelCalls.set(obs.parentObservationId, (directModelCalls.get(obs.parentObservationId) ?? 0) + 1);
    }
    if (!isModel && typeOf(obs) !== "AGENT" && !tools.has(obs.id)) continue;
    markAbove(obs, tools.has(obs.id) ? runsTool : runsModel);
  }

  // Candidates: a tool that runs a model, and an agent that has a working loop of its own.
  // A graph node that makes one model call and leaves its tools to another node is only a step. So is
  // a node that runs the tools another node's model asked for.
  const isAgent = (obs: RawObservation) => typeOf(obs) === "AGENT";
  const isCandidate = (obs: RawObservation) => {
    if (isRoot(obs)) return false;
    if (tools.has(obs.id)) return runsModel.has(obs.id);
    if (!runsModel.has(obs.id) && isGraphNode(getObservationAttributes(obs), obs.name ?? "")) return false;
    const calls = directModelCalls.get(obs.id) ?? 0;
    return typeOf(obs) !== "GENERATION" && (isAgent(obs) || calls > 0) && (runsTool.has(obs.id) || calls > 1);
  };
  const candidates = new Set(observations.filter(isCandidate).map(obs => obs.id));

  // What each agent does itself, outside the candidates below it. "" is the top of the trace.
  const callsTools = new Set<string>();
  const callsModel = new Set<string>();
  const candidateAbove = closestIn(candidates);
  const agentOrCandidateAbove = closestIn(new Set([...candidates, ...observations.filter(isAgent).map(obs => obs.id)]));
  for (const obs of observations) {
    const isTool = tools.has(obs.id);
    if (!isTool && typeOf(obs) !== "GENERATION") continue;
    const owner = candidateAbove(obs) ?? "";
    if (isTool) callsTools.add(owner);
    else {
      const agent = byId.get(agentOrCandidateAbove(obs) ?? "");
      if (agent && isAgent(agent) && (isRoot(agent) || candidates.has(agent.id))) callsModel.add(owner);
    }
  }

  const isSubagent = (obs: RawObservation) => {
    if (!candidates.has(obs.id)) return false;
    if (tools.has(obs.id)) return true;
    const owner = candidateAbove(obs) ?? "";
    return callsTools.has(owner) || (isAgent(obs) && callsModel.has(owner));
  };
  const subagents = new Set(observations.filter(isSubagent).map(obs => obs.id));
  const subagentAbove = closestIn(subagents);
  return new Map(observations.map(obs => [obs.id, subagentAbove(obs) ?? "root"]));
}

function getMessagesFromPayload(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return canonicalMessages(payload);
  if (!payload || typeof payload !== "object") return [];
  const obj = payload as Record<string, unknown>;
  for (const key of ["messages", "contents", "input", "output", "candidates", "choices"]) {
    if (Array.isArray(obj[key])) return canonicalMessages(obj[key]);
  }
  return canonicalMessages([obj]);
}

/**
 * What a model call was told: its system prompt and the user's messages, as text. Tool replies and the model's own
 * messages are left out, because those can repeat a value that the model made up.
 */
function instructionTexts(input: unknown, attrs: Record<string, unknown>): string[] {
  const texts: string[] = [];
  const add = (content: unknown, depth = 0): void => {
    // Too deep for a message. The depth check that follows normalizing names the trace.
    if (depth > 8) return;
    if (typeof content === "string") {
      if (content.trim()) texts.push(content);
    } else if (Array.isArray(content)) {
      for (const part of content) add(part, depth + 1);
    } else if (content && typeof content === "object") {
      const { type, text, content: inner, parts } = content as Record<string, unknown>;
      if (typeof text === "string") add(text);
      else if (type === "text") add(inner, depth + 1);
      else if (Array.isArray(parts)) add(parts, depth + 1);
    }
  };
  const system = attrs["gen_ai.system_instructions"];
  if (system != null) add(inspectAndParseIo(system).parsed);
  if (typeof input === "string") add(input);
  if (!input || typeof input !== "object") return texts;
  if (!Array.isArray(input)) {
    const payload = input as Record<string, unknown>;
    for (const key of ["system", "instructions", "system_instruction", "systemInstruction", "prompt"]) add(payload[key]);
    const nested = payload["config"];
    if (nested && typeof nested === "object") for (const key of ["system_instruction", "systemInstruction"]) add((nested as Record<string, unknown>)[key]);
    if (typeof payload["input"] === "string") add(payload["input"]);
  }
  for (const message of getMessagesFromPayload(input)) {
    if (typeof message === "string") add(message);
    if (!message || typeof message !== "object") continue;
    const m = message as Record<string, unknown>;
    if (["system", "developer", "user", "human"].includes(String(m["role"]).toLowerCase())) add(m["content"] ?? m["parts"] ?? m["blocks"]);
  }
  return texts;
}

/** The main agent's model calls in order, each with the instructions that the ones before it didn't have. */
function modelTurnsOf(generations: RawObservation[]): NonNullable<NormalizedTrace["modelTurns"]> {
  const known = new Set<string>();
  return [...generations].sort((a, b) => compareStart(a.startTime, b.startTime)).map(gen => {
    const input = inspectAndParseIo(gen.input);
    const told = instructionTexts(input.parsed, getObservationAttributes(gen)).filter(text => !known.has(text) && known.add(text));
    const said = gen.output == null ? undefined : inspectAndParseIo(gen.output).parsed;
    const started = parseTimestampNs(gen.startTime);
    return { ...(started === null ? {} : { startedAt: timestampIso(started) }), told, ...(said === undefined ? {} : { said }), ...(input.truncated ? { cut: true as const } : {}) };
  });
}

function extractAssistantItemsFromOutput(output: unknown): unknown[] {
  if (!output) return [];
  if (Array.isArray(output)) return canonicalMessages(output);
  if (typeof output !== "object") return [];
  const obj = output as Record<string, unknown>;
  if (Array.isArray(obj["output"])) return obj["output"]; // OpenAI Responses API
  if (Array.isArray(obj["choices"])) {
    return obj["choices"].map((c) =>
      c && typeof c === "object" ? (c as Record<string, unknown>)["message"] ?? c : c,
    );
  }
  if (Array.isArray(obj["candidates"])) {
    return obj["candidates"].map((c) =>
      c && typeof c === "object" ? (c as Record<string, unknown>)["content"] ?? c : c,
    );
  }
  return langChainGenerations(obj) ?? canonicalMessages([obj]);
}

/** Tool replies inside one message, in any of the provider formats. */
function toolReplies(message: unknown): Array<{ id: string; recorded: unknown; result: ToolResultRecord }> {
  const replies: Array<{ id: string; recorded: unknown; result: ToolResultRecord }> = [];
  if (!message || typeof message !== "object") return replies;
  const m = message as Record<string, unknown>;
  const add = (id: string, recorded: unknown, result: ToolResultRecord) => { replies.push({ id, recorded, result }); };

  // 1. Anthropic tool_result inside user content blocks
  if (Array.isArray(m["content"])) {
    for (const block of m["content"]) {
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      if (b["type"] === "tool_result" && typeof b["tool_use_id"] === "string") {
        const unwrapped = unwrapToolResultContent(b["content"]);
        add(b["tool_use_id"], b["content"], {
          value: unwrapped.value,
          rawBytes: unwrapped.rawBytes,
          truncated: unwrapped.truncated,
          reason: unwrapped.reason,
          mcpUnwrapped: unwrapped.mcpUnwrapped,
          isError: b["is_error"] === true || unwrapped.mcpIsError,
          errorText:
            b["is_error"] === true || unwrapped.mcpIsError
              ? typeof unwrapped.value === "string"
                ? unwrapped.value
                : JSON.stringify(unwrapped.value)
              : undefined,
        });
      }
    }
  }

  // 2. OpenAI Chat role: "tool"
  if (m["role"] === "tool" && typeof m["tool_call_id"] === "string") {
    const unwrapped = unwrapToolResultContent(m["content"]);
    add(m["tool_call_id"], m["content"], {
      value: unwrapped.value,
      rawBytes: unwrapped.rawBytes,
      truncated: unwrapped.truncated,
      reason: unwrapped.reason,
      mcpUnwrapped: unwrapped.mcpUnwrapped,
      isError: unwrapped.mcpIsError || m["status"] === "error",
      errorText: unwrapped.mcpIsError || m["status"] === "error" ? String(unwrapped.value) : undefined,
    });
  }

  // 3. OpenAI Responses API function_call_output / shell_call_output / custom_tool_call_output
  const mType = typeof m["type"] === "string" ? m["type"] : "";
  if (mType.endsWith("_call_output") && typeof m["call_id"] === "string") {
    const unwrapped = unwrapToolResultContent(m["output"]);
    const statusErr = m["status"] === "failed" || m["status"] === "error";
    add(m["call_id"], m["output"], {
      value: unwrapped.value,
      rawBytes: unwrapped.rawBytes,
      truncated: unwrapped.truncated,
      reason: unwrapped.reason,
      mcpUnwrapped: unwrapped.mcpUnwrapped,
      isError: statusErr || unwrapped.mcpIsError,
      errorText: statusErr || unwrapped.mcpIsError ? String(unwrapped.value) : undefined,
    });
  }

  // 4. OTel GenAI tool_call_response inside parts
  if (Array.isArray(m["parts"])) {
    for (const p of m["parts"]) {
      if (!p || typeof p !== "object") continue;
      const part = p as Record<string, unknown>;
      if (part["type"] === "tool_call_response" && typeof part["id"] === "string") {
        const unwrapped = unwrapToolResultContent(part["response"] ?? part["result"]);
        add(part["id"], part["response"] ?? part["result"], {
          value: unwrapped.value,
          rawBytes: unwrapped.rawBytes,
          truncated: unwrapped.truncated,
          reason: unwrapped.reason,
          mcpUnwrapped: unwrapped.mcpUnwrapped,
          isError: part["is_error"] === true || unwrapped.mcpIsError,
          errorText: part["is_error"] === true ? String(unwrapped.value) : undefined,
        });
      }
      // Gemini functionResponse with id
      if (part["functionResponse"] && typeof part["functionResponse"] === "object") {
        const fr = part["functionResponse"] as Record<string, unknown>;
        if (typeof fr["id"] === "string") {
          const unwrapped = unwrapToolResultContent(fr["response"]);
          add(fr["id"], fr["response"], {
            value: unwrapped.value,
            rawBytes: unwrapped.rawBytes,
            truncated: unwrapped.truncated,
            reason: unwrapped.reason,
            mcpUnwrapped: unwrapped.mcpUnwrapped,
            isError: unwrapped.mcpIsError,
          });
        }
      }
    }
  }
  return replies;
}

/** Call IDs that one message asks for, in any of the provider formats. */
function requestedCallIds(message: unknown): string[] {
  if (!message || typeof message !== "object") return [];
  const m = message as Record<string, unknown>;
  const records = (value: unknown) => (Array.isArray(value) ? value : [])
    .filter((v): v is Record<string, unknown> => v !== null && typeof v === "object");
  const ids: unknown[] = [
    ...records(m["content"]).filter(b => b["type"] === "tool_use").map(b => b["id"]),
    ...records(m["tool_calls"]).map(c => c["id"]),
    ...records(m["parts"]).map(p => p["type"] === "tool_call" ? p["id"] : (p["functionCall"] as Record<string, unknown> | undefined)?.["id"]),
  ];
  if (typeof m["type"] === "string" && m["type"].endsWith("_call")) ids.push(m["call_id"] ?? m["id"]);
  return [...new Set(ids.filter((id): id is string => typeof id === "string"))];
}

/** How many separate calls in one conversation carry this ID. A second request counts once the first has a reply. */
function callRounds(messages: unknown[], callId: string): { calls: number; answered: boolean; last?: ToolResultRecord } {
  let calls = 0;
  let answered = false;
  let last: ToolResultRecord | undefined;
  for (const message of messages) {
    if (requestedCallIds(message).includes(callId) && (calls === 0 || answered)) {
      calls++;
      answered = false;
    }
    for (const reply of toolReplies(message)) {
      if (reply.id !== callId) continue;
      last = reply.result;
      if (calls > 0) answered = true;
    }
  }
  return { calls, answered, last };
}

/**
 * Two layers can record the same model request, one inside the other. Two requests that follow each other, or that
 * only partly overlap, are separate, even when the model gave both calls the same ID.
 */
function sameModelRequest(a: RawObservation, b: RawObservation): boolean {
  if (a.id === b.id || a.parentObservationId === b.id || b.parentObservationId === a.id) return true;
  const [aStart, aEnd, bStart, bEnd] = [a.startTime, a.endTime, b.startTime, b.endTime].map(parseTimestampNs);
  if (aStart == null || bStart == null) return false;
  if (aStart === bStart) return true;
  const [outerEnd, innerStart, innerEnd] = aStart < bStart ? [aEnd, bStart, bEnd] : [bEnd, aStart, aEnd];
  // Start times can be cut to a whole millisecond, so a request in the last millisecond of another came after it.
  return outerEnd != null && innerStart! + NS_PER_MS <= outerEnd && (innerEnd == null || innerEnd <= outerEnd);
}

/**
 * Gives each call that shares an ID the reply that followed it, not the latest reply with that ID. The reply is
 * settled when the next model request holds every earlier call with the ID. Otherwise a conflict stays marked.
 */
function pairReusedCallId(uses: ExtractedGenCall[], sortedGens: RawObservation[], resultsSeenBy: Map<string, Set<string>>): void {
  const callId = uses[0]!.toolCallId!;
  const inputOf = (gen: RawObservation) => getMessagesFromPayload(inspectAndParseIo(gen.input).parsed);
  const position = new Map(sortedGens.map((gen, i) => [gen.id, i]));
  for (const [i, use] of uses.entries()) {
    const next = uses[i + 1];
    const from = position.get(use.genObsId)!;
    let reply: ToolResultRecord | undefined;
    let settled = false;
    if (use.historyIndex !== undefined) {
      reply = callRounds(inputOf(sortedGens[from]!).slice(use.historyIndex, next?.historyIndex), callId).last;
      settled = true;
    } else {
      const to = next ? position.get(next.genObsId)! : sortedGens.length - 1;
      const holder = sortedGens.slice(from + 1, to + 1).find(gen => resultsSeenBy.get(gen.id)?.has(callId));
      if (holder) {
        const rounds = callRounds(inputOf(holder), callId);
        reply = rounds.last;
        settled = rounds.answered && rounds.calls === i + 1;
      }
    }
    use.reusedId = true;
    use.output = reply?.value ?? null;
    use.outputBytes = reply?.rawBytes ?? 0;
    use.ioTruncated = reply?.truncated ?? false;
    use.ioOmittedReason = reply?.reason;
    use.mcpEnvelopeUnwrapped = reply?.mcpUnwrapped ?? false;
    use.isError = reply?.isError ?? false;
    use.errorText = reply?.errorText;
    if (settled) delete use.replyConflict;
  }
}

function extractCallsFromGenerationHistory(
  genObsList: RawObservation[],
  agentScopeId: string,
  childToolSpans: RawObservation[],
): { calls: ExtractedGenCall[]; providers: Set<ProviderKind>; rootPrompt?: unknown; finalAssistant?: unknown } {
  const providers = new Set<ProviderKind>();
  const calls: ExtractedGenCall[] = [];
  let rootPrompt: unknown;
  let finalAssistant: unknown;

  // Sort generations chronologically
  const sortedGens = [...genObsList].sort((a, b) => compareStart(a.startTime, b.startTime));

  // Collect tool results across ALL turns in this scope keyed by call id
  const resultsById = new Map<string, ToolResultRecord>();

  const resultsSeenBy = new Map<string, Set<string>>();

  // Some models number their calls from zero in every turn, so one ID can carry replies to several calls.
  const conflictingIds = new Set<string>();
  const recordedById = new Map<string, string>();

  // Count each request once, though later turns and outer layers can repeat it. An ID that the model
  // gives to another call in a later turn is a new use.
  const usesById = new Map<string, Array<{ gen: RawObservation; message?: number }>>();
  const isNewUse = (callId: string, gen: RawObservation, output: unknown[], history?: { messages: unknown[]; index: number }): boolean => {
    const uses = usesById.get(callId);
    if (!uses) {
      usesById.set(callId, [{ gen, message: history?.index }]);
      return true;
    }
    const last = uses[uses.length - 1]!;
    if (last.gen === gen && last.message === history?.index) return false;
    let isNew: boolean;
    if (history) {
      isNew = history.messages.slice(last.message, history.index).some(m => toolReplies(m).some(r => r.id === callId));
    } else if (last.gen === gen) {
      isNew = callRounds(getMessagesFromPayload(inspectAndParseIo(gen.input).parsed), callId).answered;
    } else if (output.some(m => toolReplies(m).some(r => r.id === callId))) {
      // An output that repeats the conversation.
      isNew = callRounds(output, callId).calls > uses.length;
    } else {
      // The model already had a reply to every earlier call with this ID. Its times can't show that when both
      // requests started in the same millisecond.
      const known = callRounds(getMessagesFromPayload(inspectAndParseIo(gen.input).parsed), callId);
      const recorded = known.answered && known.calls >= uses.length ? undefined : uses.find(use => sameModelRequest(use.gen, gen));
      // Go by the inner request from here on, because an outer one can span several turns.
      if (recorded && compareStart(gen.endTime, recorded.gen.endTime) < 0) recorded.gen = gen;
      isNew = !recorded;
    }
    if (isNew) uses.push({ gen, message: history?.index });
    return isNew;
  };
  const seenSyntheticSignatures = new Set<string>();

  // Pre-scan all generation inputs/outputs for tool results by ID + root/final messages
  for (const gen of sortedGens) {
    const inIo = inspectAndParseIo(gen.input);
    const outIo = inspectAndParseIo(gen.output);
    const inMsgs = getMessagesFromPayload(inIo.parsed);
    const outItems = extractAssistantItemsFromOutput(outIo.parsed);
    const seen = new Set<string>();
    resultsSeenBy.set(gen.id, seen);
    const addResult = (callId: string, recorded: unknown, result: ToolResultRecord) => {
      // Every later turn repeats the earlier replies. Comparing them as recorded is far cheaper than comparing the values.
      const text = typeof recorded === "string" ? recorded : JSON.stringify(recorded);
      const earlier = recordedById.get(callId);
      if (earlier === undefined) recordedById.set(callId, text);
      else if (earlier !== text) conflictingIds.add(callId);
      resultsById.set(callId, result);
      seen.add(callId);
    };

    for (const msg of inMsgs) {
      if (!msg || typeof msg !== "object") continue;
      const m = msg as Record<string, unknown>;
      if (rootPrompt === undefined && m["role"] === "user") {
        const content = m["content"] ?? m["parts"];
        if (typeof content === "string") rootPrompt = content;
        else if (Array.isArray(content)) {
          const textPart = content.find(
            (p) => p && typeof p === "object" && ((p as Record<string, unknown>)["type"] === "text" || typeof (p as Record<string, unknown>)["text"] === "string"),
          );
          if (textPart) {
            const part = textPart as Record<string, unknown>;
            rootPrompt = part["text"] ?? part["content"];
          }
        }
      }

      for (const { id, recorded, result } of toolReplies(m)) addResult(id, recorded, result);
    }

    if (outItems.length > 0) {
      finalAssistant = outItems[outItems.length - 1];
    }
  }

  // Now walk each generation turn in order and extract ONLY newly issued calls from generation.output
  // (plus fallback to cumulative history on single-terminal-generation hydrated traces)
  for (let turnIdx = 0; turnIdx < sortedGens.length; turnIdx++) {
    const gen = sortedGens[turnIdx]!;
    const outIo = inspectAndParseIo(gen.output);
    const inIo = inspectAndParseIo(gen.input);
    const outItems = extractAssistantItemsFromOutput(outIo.parsed);
    const nextGen = sortedGens[turnIdx + 1];
    const nextInMsgs = nextGen ? getMessagesFromPayload(inspectAndParseIo(nextGen.input).parsed) : [];

    // If this is the ONLY hydrated generation and input contains full history, also scan input history turns
    const shouldScanInputHistory = sortedGens.length === 1;
    const sourcesToScan: Array<{
      items: unknown[];
      nextItems: unknown[];
      effectiveTurn: number;
      fromHistory: boolean;
      history?: { messages: unknown[]; index: number };
    }> = [];

    if (shouldScanInputHistory) {
      const histMsgs = getMessagesFromPayload(inIo.parsed);
      let histTurn = 0;
      for (let hi = 0; hi < histMsgs.length; hi++) {
        const hm = histMsgs[hi];
        if (!hm || typeof hm !== "object") continue;
        const role = (hm as Record<string, unknown>)["role"];
        const type = (hm as Record<string, unknown>)["type"];
        const isAssistantOrCall =
          role === "assistant" ||
          role === "model" ||
          (typeof type === "string" && type.endsWith("_call"));
        if (isAssistantOrCall) {
          const nextMsg = histMsgs[hi + 1];
          sourcesToScan.push({
            items: [hm],
            nextItems: nextMsg ? [nextMsg] : [],
            effectiveTurn: histTurn++,
            fromHistory: true,
            history: { messages: histMsgs, index: hi },
          });
        }
      }
      sourcesToScan.push({
        items: outItems,
        nextItems: [],
        effectiveTurn: histTurn,
        fromHistory: false,
      });
    } else {
      sourcesToScan.push({
        items: outItems,
        nextItems: nextInMsgs,
        effectiveTurn: turnIdx,
        fromHistory: false,
      });
    }

    for (const src of sourcesToScan) {
      const turnCalls: ExtractedGenCall[] = [];

      // Collect Gemini functionResponses from immediate next user/function turn for un-ID'd pairing
      const adjacentGeminiResponses: Array<{ name: string; response: unknown; id?: string }> = [];
      const lastNextMsg = src.nextItems[src.nextItems.length - 1];
      const nextMsgsToCheck = src.fromHistory
        ? src.nextItems
        : lastNextMsg
          ? [lastNextMsg]
          : [];
      for (const nm of nextMsgsToCheck) {
        if (!nm || typeof nm !== "object") continue;
        const parts = (nm as Record<string, unknown>)["parts"];
        if (!Array.isArray(parts)) continue;
        for (const p of parts) {
          if (p && typeof p === "object" && (p as Record<string, unknown>)["functionResponse"]) {
            const fr = (p as Record<string, unknown>)["functionResponse"] as Record<string, unknown>;
            if (typeof fr["name"] === "string") {
              adjacentGeminiResponses.push({
                name: fr["name"],
                response: fr["response"],
                id: typeof fr["id"] === "string" ? fr["id"] : undefined,
              });
            }
          }
        }
      }

      // First collect all Gemini functionCalls in this turn so we can detect un-ID'd duplicate names
      const turnGeminiCalls: Array<{ name: string; args: unknown; id?: string }> = [];

      for (const item of src.items) {
        if (!item || typeof item !== "object") continue;
        const obj = item as Record<string, unknown>;

        // (A) Anthropic content[].type === "tool_use"
        if (Array.isArray(obj["content"])) {
          for (const block of obj["content"]) {
            if (!block || typeof block !== "object") continue;
            const b = block as Record<string, unknown>;
            if (b["type"] === "tool_use" && typeof b["name"] === "string") {
              providers.add("anthropic");
              const callId = typeof b["id"] === "string" ? b["id"] : undefined;
              if (callId && !isNewUse(callId, gen, outItems, src.history)) continue;
              const res = callId ? resultsById.get(callId) : undefined;
              turnCalls.push({
                provider: "anthropic",
                genObsId: gen.id,
                agentScopeId,
                turnIndex: src.effectiveTurn,
                toolCallId: callId,
                name: b["name"],
                rawInput: b["input"],
                input: toRecordOrNull(b["input"]),
                output: res?.value ?? null,
                outputBytes: res?.rawBytes ?? 0,
                ioTruncated: res?.truncated ?? false,
                ioOmittedReason: res?.reason,
                responsePairingAmbiguous: false,
                mcpEnvelopeUnwrapped: res?.mcpUnwrapped ?? false,
                isError: res?.isError ?? false,
                errorText: res?.errorText,
                genStartTime: gen.startTime,
                genEndTime: gen.endTime,
                resultsSeen: resultsSeenBy.get(gen.id),
              });
            }
          }
        }

        // (B) OpenAI Chat Completions tool_calls
        if (Array.isArray(obj["tool_calls"])) {
          for (const tc of obj["tool_calls"]) {
            if (!tc || typeof tc !== "object") continue;
            const t = tc as Record<string, unknown>;
            const fn = t["function"] as Record<string, unknown> | undefined;
            if (!fn || typeof fn["name"] !== "string") continue;
            providers.add("openai_chat");
            const callId = typeof t["id"] === "string" ? t["id"] : undefined;
            if (callId && !isNewUse(callId, gen, outItems, src.history)) continue;
            const res = callId ? resultsById.get(callId) : undefined;
            turnCalls.push({
              provider: "openai_chat",
              genObsId: gen.id,
              agentScopeId,
              turnIndex: src.effectiveTurn,
              toolCallId: callId,
              name: fn["name"],
              rawInput: fn["arguments"],
              input: toRecordOrNull(fn["arguments"]),
              output: res?.value ?? null,
              outputBytes: res?.rawBytes ?? 0,
              ioTruncated: res?.truncated ?? false,
              ioOmittedReason: res?.reason,
              responsePairingAmbiguous: false,
              mcpEnvelopeUnwrapped: res?.mcpUnwrapped ?? false,
              isError: res?.isError ?? false,
              errorText: res?.errorText,
              genStartTime: gen.startTime,
              genEndTime: gen.endTime,
              resultsSeen: resultsSeenBy.get(gen.id),
            });
          }
        }

        // (C) OpenAI Responses API (Codex CLI): function_call / shell_call / local_shell_call / apply_patch_call / *_call
        const itemType = typeof obj["type"] === "string" ? obj["type"] : "";
        if (itemType.endsWith("_call")) {
          providers.add("openai_responses");
          const callId =
            typeof obj["call_id"] === "string"
              ? obj["call_id"]
              : typeof obj["id"] === "string"
                ? obj["id"]
                : undefined;
          if (callId && !isNewUse(callId, gen, outItems, src.history)) continue;
          const name = typeof obj["name"] === "string" ? obj["name"] : itemType;
          const rawArg = obj["arguments"] ?? obj["action"] ?? obj["input"] ?? obj;
          const res = callId ? resultsById.get(callId) : undefined;
          turnCalls.push({
            provider: "openai_responses",
            genObsId: gen.id,
            agentScopeId,
            turnIndex: src.effectiveTurn,
            toolCallId: callId,
            name,
            rawInput: rawArg,
            input: toRecordOrNull(rawArg),
            output: res?.value ?? null,
            outputBytes: res?.rawBytes ?? 0,
            ioTruncated: res?.truncated ?? false,
            ioOmittedReason: res?.reason,
            responsePairingAmbiguous: false,
            mcpEnvelopeUnwrapped: res?.mcpUnwrapped ?? false,
            isError: res?.isError ?? false,
            errorText: res?.errorText,
            genStartTime: gen.startTime,
            genEndTime: gen.endTime,
            resultsSeen: resultsSeenBy.get(gen.id),
          });
        }

        // (D) Vertex AI / Gemini parts[].functionCall & OTel GenAI parts[].type === "tool_call"
        if (Array.isArray(obj["parts"])) {
          for (const p of obj["parts"]) {
            if (!p || typeof p !== "object") continue;
            const part = p as Record<string, unknown>;
            if (part["functionCall"] && typeof part["functionCall"] === "object") {
              const fc = part["functionCall"] as Record<string, unknown>;
              if (typeof fc["name"] === "string") {
                providers.add("gemini");
                turnGeminiCalls.push({
                  name: fc["name"],
                  args: fc["args"],
                  id: typeof fc["id"] === "string" ? fc["id"] : undefined,
                });
              }
            } else if (part["type"] === "tool_call" && typeof part["name"] === "string") {
              providers.add("otel_genai");
              const callId = typeof part["id"] === "string" ? part["id"] : undefined;
              if (callId && !isNewUse(callId, gen, outItems, src.history)) continue;
              const res = callId ? resultsById.get(callId) : undefined;
              turnCalls.push({
                provider: "otel_genai",
                genObsId: gen.id,
                agentScopeId,
                turnIndex: src.effectiveTurn,
                toolCallId: callId,
                name: part["name"],
                rawInput: part["arguments"],
                input: toRecordOrNull(part["arguments"]),
                output: res?.value ?? null,
                outputBytes: res?.rawBytes ?? 0,
                ioTruncated: res?.truncated ?? false,
                ioOmittedReason: res?.reason,
                responsePairingAmbiguous: false,
                mcpEnvelopeUnwrapped: res?.mcpUnwrapped ?? false,
                isError: res?.isError ?? false,
                errorText: res?.errorText,
                genStartTime: gen.startTime,
                genEndTime: gen.endTime,
                resultsSeen: resultsSeenBy.get(gen.id),
              });
            }
          }
        }
      }

      // Resolve Gemini calls for this turn with un-ID'd parallel ambiguity guard (SPEC §4.3)
      if (turnGeminiCalls.length > 0) {
        const unIdCounts = new Map<string, number>();
        for (const gc of turnGeminiCalls) {
          if (!gc.id) {
            unIdCounts.set(gc.name, (unIdCounts.get(gc.name) ?? 0) + 1);
          }
        }
        const usedAdjIdx = new Set<number>();

        for (let gi = 0; gi < turnGeminiCalls.length; gi++) {
          const gc = turnGeminiCalls[gi]!;
          if (gc.id && !isNewUse(gc.id, gen, outItems, src.history)) continue;
          else {
            const sig = `${src.effectiveTurn}:${gi}:${gc.name}:${JSON.stringify(gc.args ?? null)}`;
            if (seenSyntheticSignatures.has(sig)) continue;
            seenSyntheticSignatures.add(sig);
          }

          let ambiguous = false;
          let matchedRes: ToolResultRecord | undefined;

          if (gc.id && resultsById.has(gc.id)) {
            matchedRes = resultsById.get(gc.id);
          } else if (!gc.id && (unIdCounts.get(gc.name) ?? 0) > 1) {
            // Multiple un-ID'd parallel calls with the same tool name in one Gemini turn!
            // Reconcile via child TOOL spans later; if no child TOOL span matches, mark ambiguous.
            const hasMatchingToolSpan = childToolSpans.some(
              (ts) =>
                normalizeAliasToolName(resolveToolSpanName(ts), ts.metadata) ===
                normalizeAliasToolName(gc.name),
            );
            ambiguous = !hasMatchingToolSpan;
          } else {
            // Unique name in this turn -> safe turn-adjacent pairing
            const idx = adjacentGeminiResponses.findIndex(
              (ar, idx2) => !usedAdjIdx.has(idx2) && ar.name === gc.name,
            );
            if (idx !== -1) {
              usedAdjIdx.add(idx);
              const unwrapped = unwrapToolResultContent(adjacentGeminiResponses[idx]!.response);
              matchedRes = {
                value: unwrapped.value,
                rawBytes: unwrapped.rawBytes,
                truncated: unwrapped.truncated,
                reason: unwrapped.reason,
                mcpUnwrapped: unwrapped.mcpUnwrapped,
                isError: unwrapped.mcpIsError,
              };
            }
          }

          turnCalls.push({
            provider: "gemini",
            genObsId: gen.id,
            agentScopeId,
            turnIndex: src.effectiveTurn,
            toolCallId: gc.id,
            name: gc.name,
            rawInput: gc.args,
            input: toRecordOrNull(gc.args),
            output: ambiguous ? null : (matchedRes?.value ?? null),
            outputBytes: ambiguous ? 0 : (matchedRes?.rawBytes ?? 0),
            ioTruncated: matchedRes?.truncated ?? false,
            ioOmittedReason: matchedRes?.reason,
            responsePairingAmbiguous: ambiguous,
            mcpEnvelopeUnwrapped: matchedRes?.mcpUnwrapped ?? false,
            isError: matchedRes?.isError ?? false,
            errorText: matchedRes?.errorText,
            genStartTime: gen.startTime,
            genEndTime: gen.endTime,
            resultsSeen: resultsSeenBy.get(gen.id),
          });
        }
      }

      for (const tc of turnCalls) {
        if (src.history) tc.historyIndex = src.history.index;
        if (tc.toolCallId && conflictingIds.has(tc.toolCallId)) tc.replyConflict = true;
      }
      if (turnCalls.length > 1) {
        const pgId = `${agentScopeId}:t${src.effectiveTurn}`;
        for (const tc of turnCalls) {
          tc.parallelGroupId = pgId;
        }
      }
      calls.push(...turnCalls);
    }
  }

  for (const [callId, uses] of usesById) {
    if (uses.length > 1) pairReusedCallId(calls.filter(c => c.toolCallId === callId), sortedGens, resultsSeenBy);
  }

  return { calls, providers, rootPrompt, finalAssistant };
}

/**
 * LangChain records a tool's only argument as bare text. The model's own request for the same call
 * has its name. Without one, or when the values differ, the argument is called "input".
 */
function namedArgument(value: unknown, requested?: Record<string, unknown> | null): Record<string, unknown> | null {
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return null;
  if (value === "") return null;
  const names = Object.keys(requested ?? {});
  return names.length === 1 && scalarEqual(requested![names[0]!], value) ? { [names[0]!]: value } : { input: value };
}

/**
 * OpenTelemetry for JavaScript cuts a span's start to a whole millisecond and then adds an exact
 * duration, so a call can appear to start up to 1 ms before the one it followed. When the model
 * already had the earlier result as it asked for this call, the order is known. Move the call just
 * after that result. Larger overlaps, and calls without that proof, keep their recorded times.
 */
function afterKnownResults(
  span: RawObservation,
  requested: ExtractedGenCall | undefined,
  earlier: NormalizedStep[],
): { startedAt?: string; endedAt?: string } {
  const start = parseTimestampNs(span.startTime);
  const end = parseTimestampNs(span.endTime);
  const recorded = {
    ...(start !== null ? { startedAt: span.startTime! } : {}),
    ...(end !== null ? { endedAt: span.endTime! } : {}),
  };
  if (start === null || start % NS_PER_MS !== 0n || !requested?.resultsSeen?.size) return recorded;
  let after = start;
  for (const step of earlier) {
    if (!step.toolCallId || !requested.resultsSeen.has(step.toolCallId)) continue;
    const finished = parseTimestampNs(step.endedAt);
    if (finished !== null && finished > after && finished - start < NS_PER_MS) after = finished;
  }
  if (after === start) return recorded;
  return { startedAt: timestampIso(after), ...(end !== null ? { endedAt: timestampIso(end + after - start) } : {}) };
}

/** Calls the framework itself recorded as requested but not run. */
function notExecutedCallIds(observations: RawObservation[]): Set<string> {
  const ids = new Set<string>();
  const note = (id: unknown, result: unknown) => {
    if (typeof id === "string" && saysNotExecuted(result)) ids.add(id);
  };
  for (const obs of observations) {
    if (obs.parentObservationId && (obs.type ?? "").toUpperCase() !== "AGENT") continue;
    for (const message of agentHistory(getObservationAttributes(obs), obs.output) as Array<Record<string, unknown> | null>) {
      if (message?.["role"] === "tool") note(message["tool_call_id"], message["content"]);
      const parts = message?.["parts"];
      if (!Array.isArray(parts)) continue;
      for (const part of parts as Array<Record<string, unknown> | null>) {
        if (part?.["type"] === "tool_call_response") note(part["id"], part["result"] ?? part["response"]);
      }
    }
  }
  return ids;
}

const OBSERVATION_TYPES = new Set([
  "GENERATION", "SPAN", "TOOL", "AGENT", "EVENT", "CHAIN", "RETRIEVER", "EMBEDDING", "EVALUATOR", "GUARDRAIL",
]);

function validateObservations(bundle: RawTraceBundle): void {
  if (typeof bundle.traceId !== "string" || !bundle.traceId.trim() || !Array.isArray(bundle.observations)) {
    throw new Error("Invalid trace bundle. Include a traceId and an observations array.");
  }
  for (const obs of bundle.observations) {
    if (!obs || typeof obs.id !== "string" || !obs.id.trim() ||
        typeof obs.type !== "string" || !OBSERVATION_TYPES.has(obs.type.toUpperCase())) {
      throw new TypeError("Invalid observation. Include a non-empty id and a supported observation type on every record.");
    }
    // Nested exports may omit traceId and inherit it from the containing trace.
    if (obs.traceId !== undefined && obs.traceId !== bundle.traceId) {
      throw new Error("Invalid observation. Its traceId conflicts with the parent traceId.");
    }
  }
}

export function normalizeTraceBundle(
  bundle: RawTraceBundle,
  config: HabakiConfig,
  options: { strictEvaluation?: boolean } = {},
): NormalizedTrace {
  if (options.strictEvaluation ?? true) validateObservations(bundle);
  const obsList = bundle.observations ?? [];
  const scopeMap = computeAgentScopes(obsList);
  const providers = new Set<ProviderKind>();
  const models = new Set<string>();

  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let cacheCreationInputTokens = 0;
  let cacheCreation1hTokens = 0;
  const usageByModel = new Map<string, ModelUsage>();
  const tokensByModel = new Map<string, number>();
  let llmTurns = 0;
  let unmeteredTurns = 0;
  let maxToolSchemaBytes: number | undefined;
  let maxContextTokens: number | undefined;
  let compactionCount = 0;
  let totalModelMs = 0;
  let totalToolMs = 0;
  let hasModelMs = false;
  let hasToolMs = false;
  let maxWaveCount: number | undefined;
  let rawProviderLabel: string | undefined;
  let rawBillingMode: string | undefined;
  let runKind: string | undefined;
  let routineId: string | undefined;

  // Flat exports can list a tool first, even when it ran last. A tool's own
  // arguments or a model's accumulated message history cannot establish that a
  // restricted argument came from the caller. Only a workflow wrapper can.
  const isWrapper = (obs: RawObservation) => {
    const type = (obs.type ?? String(getObservationAttributes(obs)["langfuse.observation.type"] ?? "")).toUpperCase();
    return type !== "GENERATION" && type !== "EVENT" && !isToolSpan(obs);
  };
  const workflowRoot =
    obsList.find((o) => o.isRootObservation === true && isWrapper(o)) ??
    obsList.find((o) => !o.parentObservationId && isWrapper(o));
  // A standalone tool or generation can still carry the trace's name, result
  // and error status even when it provides no trusted caller input. In a flat
  // multi-observation export with no wrapper span, do not treat the first
  // sibling tool call as the trace root (or a retried read would poison trace status).
  const parentlessObs = obsList.filter((o) => !o.parentObservationId);
  const rootObs = workflowRoot ??
    obsList.find((o) => o.isRootObservation === true) ??
    (parentlessObs.length === 1 ? parentlessObs[0] : undefined);

  // Group observations by agentScopeId
  const gensByScope = new Map<string, RawObservation[]>();
  const toolSpansByScope = new Map<string, RawObservation[]>();

  for (const obs of obsList) {
    const scopeId = scopeMap.get(obs.id) ?? "root";
    const attrs = getObservationAttributes(obs);
    const type = (obs.type ?? String(attrs["langfuse.observation.type"] ?? "")).toUpperCase();
    const rawAttrModel =
      obs.model ??
      (typeof attrs["langfuse.observation.model.name"] === "string"
        ? (attrs["langfuse.observation.model.name"] as string)
        : findStringAttr(attrs, /(?:^|[._])model$/i));
    const attrModel =
      typeof rawAttrModel === "string" &&
      rawAttrModel.trim() &&
      rawAttrModel.trim().toLowerCase() !== "unknown" &&
      !/^<[^>]+>$/.test(rawAttrModel.trim())
        ? rawAttrModel.trim()
        : undefined;
    if (attrModel) models.add(attrModel);

    const attrProvider = findStringAttr(attrs, /(?:^|[._])provider(?:[._]name)?$/i)?.toLowerCase();
    if (attrProvider) {
      const safeProv = sanitizeClosedToken(attrProvider);
      if (safeProv && !rawProviderLabel) rawProviderLabel = safeProv;
      if (attrProvider.includes("claude") || attrProvider.includes("anthropic")) providers.add("anthropic");
      else if (attrProvider.includes("gemini") || attrProvider.includes("google") || attrProvider.includes("vertex")) providers.add("gemini");
      else if (attrProvider.includes("codex") || attrProvider.includes("responses")) providers.add("openai_responses");
      else if (attrProvider.includes("openai")) providers.add("openai_chat");
    }

    const attrBilling = sanitizeClosedToken(findStringAttr(attrs, BILLING_MODE_RE)?.toLowerCase());
    if (attrBilling && !rawBillingMode) rawBillingMode = attrBilling;

    const attrRunKind = sanitizeClosedToken(findStringAttr(attrs, RUN_KIND_RE)?.toLowerCase());
    if (attrRunKind && !runKind) runKind = attrRunKind;

    const attrRoutineId = sanitizeClosedToken(findStringAttr(attrs, ROUTINE_ID_RE));
    if (attrRoutineId && !routineId) routineId = attrRoutineId;

    const attrWaves = findNumericAttr(attrs, WAVE_COUNT_RE);
    if (attrWaves !== undefined && attrWaves >= 0) {
      maxWaveCount = Math.max(maxWaveCount ?? 0, Math.trunc(attrWaves));
    }

    if (type === "GENERATION") {
      llmTurns++;
      const u = obs.usage;
      const attrUsageRaw = attrs["langfuse.observation.usage_details"];
      const attrUsage =
        typeof attrUsageRaw === "string"
          ? toRecordOrNull(attrUsageRaw)
          : attrUsageRaw && typeof attrUsageRaw === "object"
            ? (attrUsageRaw as Record<string, unknown>)
            : null;
      const ud = obs.usageDetails;
      const reportedIn =
        u?.input ??
        u?.inputTokens ??
        ud?.["input"] ??
        ud?.["prompt_tokens"] ??
        attrUsage?.["input"];
      const reportedOut =
        u?.output ??
        u?.outputTokens ??
        ud?.["output"] ??
        ud?.["completion_tokens"] ??
        attrUsage?.["output"];
      const reportedCached =
        u?.cachedInput ??
        u?.cacheReadInputTokens ??
        ud?.["cache_read_input_tokens"] ??
        ud?.["cached_input_tokens"] ??
        (typeof attrUsage?.["cache_read_input_tokens"] === "number"
          ? attrUsage["cache_read_input_tokens"]
          : 0);
      const reportedCacheCreate =
        u?.cacheCreationInput ??
        u?.cacheCreationInputTokens ??
        ud?.["cache_creation_input_tokens"] ??
        (typeof attrUsage?.["cache_creation_input_tokens"] === "number"
          ? attrUsage["cache_creation_input_tokens"]
          : 0);
      // Preserve any usable counters for estimates. A missing direction is
      // different from an explicit zero and cannot support a cost comparison.
      const genIn = validTokenCount(reportedIn) ? reportedIn : 0;
      const genOut = validTokenCount(reportedOut) ? reportedOut : 0;
      const genCached = validTokenCount(reportedCached) ? reportedCached : 0;
      const genCacheCreate = validTokenCount(reportedCacheCreate) ? reportedCacheCreate : 0;
      const reportedHour = u?.cacheCreation1hTokens ?? 0;
      const oneHour = validTokenCount(reportedHour) ? Math.min(genCacheCreate, reportedHour) : 0;
      if (!validTokenCount(reportedIn) || !validTokenCount(reportedOut) ||
          !validTokenCount(reportedCached) || !validTokenCount(reportedCacheCreate) ||
          !validTokenCount(reportedHour) || !(genIn || genOut || genCached || genCacheCreate)) {
        unmeteredTurns++;
      }
      cacheCreation1hTokens += oneHour;
      if (genIn || genOut || genCached || genCacheCreate) {
        const model = attrModel ?? "unknown";
        const usage = usageByModel.get(model) ?? {
          model, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0,
          cacheCreationInputTokens: 0, cacheCreation1hTokens: 0,
        };
        usage.inputTokens += genIn;
        usage.outputTokens += genOut;
        usage.cachedInputTokens += genCached;
        usage.cacheCreationInputTokens += genCacheCreate;
        usage.cacheCreation1hTokens += oneHour;
        usageByModel.set(model, usage);
      }
      inputTokens += genIn;
      outputTokens += genOut;
      cachedInputTokens += genCached;
      cacheCreationInputTokens += genCacheCreate;
      if (attrModel) {
        tokensByModel.set(
          attrModel,
          (tokensByModel.get(attrModel) ?? 0) + genIn + genOut + genCached + genCacheCreate,
        );
      }

      const schemaBytes =
        findNumericAttr(attrs, TOOL_SCHEMA_SENT_BYTES_RE) ??
        findNumericAttr(attrs, TOOL_SCHEMA_BYTES_RE);
      if (schemaBytes !== undefined) {
        maxToolSchemaBytes = Math.max(maxToolSchemaBytes ?? 0, schemaBytes);
      }
      const ctxTok = findNumericAttr(attrs, CONTEXT_TOKENS_RE);
      if (ctxTok !== undefined) {
        maxContextTokens = Math.max(maxContextTokens ?? 0, ctxTok);
      }
      if (findBooleanAttr(attrs, COMPACTION_TRIGGERED_RE) === true) {
        compactionCount++;
      }
      const mMs = findNumericAttr(attrs, MODEL_MS_RE);
      if (mMs !== undefined) {
        totalModelMs += mMs;
        hasModelMs = true;
      }
      const tMs = findNumericAttr(attrs, TOOL_MS_RE);
      if (tMs !== undefined) {
        totalToolMs += tMs;
        hasToolMs = true;
      }

      const arr = gensByScope.get(scopeId) ?? [];
      arr.push(obs);
      gensByScope.set(scopeId, arr);
    } else if (isToolSpan(obs)) {
      const arr = toolSpansByScope.get(scopeId) ?? [];
      arr.push(obs);
      toolSpansByScope.set(scopeId, arr);
    } else if (obs === rootObs) {
      // Some OTLP exporters attach schema/context/timing metrics to the root SPAN rather than GENERATION
      const schemaBytes =
        findNumericAttr(attrs, TOOL_SCHEMA_SENT_BYTES_RE) ??
        findNumericAttr(attrs, TOOL_SCHEMA_BYTES_RE);
      if (schemaBytes !== undefined) {
        maxToolSchemaBytes = Math.max(maxToolSchemaBytes ?? 0, schemaBytes);
      }
      const ctxTok = findNumericAttr(attrs, CONTEXT_TOKENS_RE);
      if (ctxTok !== undefined) {
        maxContextTokens = Math.max(maxContextTokens ?? 0, ctxTok);
      }
      if (findBooleanAttr(attrs, COMPACTION_TRIGGERED_RE) === true) {
        compactionCount++;
      }
      if (!hasModelMs) {
        const mMs = findNumericAttr(attrs, MODEL_MS_RE);
        if (mMs !== undefined) {
          totalModelMs += mMs;
          hasModelMs = true;
        }
      }
      if (!hasToolMs) {
        const tMs = findNumericAttr(attrs, TOOL_MS_RE);
        if (tMs !== undefined) {
          totalToolMs += tMs;
          hasToolMs = true;
        }
      }
    }
  }

  const allScopes = new Set<string>(["root", ...gensByScope.keys(), ...toolSpansByScope.keys()]);

  const callIds = new Map<string, string | undefined>();
  const spansByCallId = new Map<string, Array<{ scopeId: string; alias: string }>>();
  for (const [scopeId, spans] of toolSpansByScope) {
    for (const span of spans) {
      const callId = resolveToolSpanCallId(span);
      callIds.set(span.id, callId);
      if (!callId) continue;
      const sameId = spansByCallId.get(callId) ?? [];
      sameId.push({ scopeId, alias: normalizeAliasToolName(resolveToolSpanName(span), span.metadata) });
      spansByCallId.set(callId, sameId);
    }
  }
  const requestedIn = new Map([...allScopes].map(scopeId => {
    const spans = [...(toolSpansByScope.get(scopeId) ?? [])].sort((a, b) => compareStart(a.startTime, b.startTime));
    return [scopeId, extractCallsFromGenerationHistory(gensByScope.get(scopeId) ?? [], scopeId, spans)] as const;
  }));
  const notExecuted = notExecutedCallIds(obsList);
  const handsOff = obsList.some(obs => isHandoff(getObservationAttributes(obs), obs.name ?? ""));
  const outputTools = new Set(obsList.flatMap(obs => outputToolNames(getObservationAttributes(obs))));
  /** Model requests that are not tool calls, or that the trace says never ran, are not evidence of a call. */
  const isToolCall = (call: ExtractedGenCall): boolean => {
    const spans = call.toolCallId ? spansByCallId.get(call.toolCallId) : undefined;
    if (spans?.some(span => span.scopeId === call.agentScopeId)) return true;
    // A step or graph node can ask for a tool that its parent runs. Count it where it ran. Two agents can also give
    // the same ID to different tools. Then the other agent asked for its own tool, and this call counts here.
    const alias = normalizeAliasToolName(call.name);
    if (spans?.some(span => span.alias === alias || !requestedIn.get(span.scopeId)!.calls.some(other =>
      other.toolCallId === call.toolCallId && normalizeAliasToolName(other.name) === span.alias))) return false;
    if (outputTools.has(call.name) || saysNotExecuted(call.output)) return false;
    // With a reused ID, only the call's own reply says whether it ran.
    if (call.toolCallId && !call.reusedId && notExecuted.has(call.toolCallId)) return false;
    return !(handsOff && call.name.startsWith("transfer_to_"));
  };
  const steps: NormalizedStep[] = [];
  let inferredRootInput: unknown;
  let inferredFinalOutput: unknown;

  for (const scopeId of allScopes) {
    const scopeGens = gensByScope.get(scopeId) ?? [];
    const scopeToolSpans = [...(toolSpansByScope.get(scopeId) ?? [])]
      .sort((a, b) => compareStart(a.startTime, b.startTime));

    const { calls: requestedCalls, providers: scopeProviders, rootPrompt, finalAssistant } = requestedIn.get(scopeId)!;
    const genCalls = requestedCalls.filter(isToolCall);
    for (const p of scopeProviders) providers.add(p);
    if (scopeId === "root") {
      if (inferredRootInput === undefined) inferredRootInput = rootPrompt;
      if (inferredFinalOutput === undefined) inferredFinalOutput = finalAssistant;
    }

    // Reconcile genCalls 1:1 against explicit child TOOL spans in the same scope
    const matchedSpanIds = new Set<string>();
    const sortedGens = [...scopeGens].sort((a, b) => compareStart(a.startTime, b.startTime));

    const emitStepFromToolSpan = (
      ts: RawObservation,
      turnIndex: number,
      parallelGroupId?: string,
      requested?: ExtractedGenCall,
    ) => {
      const attrs = getObservationAttributes(ts);
      const rawName = resolveToolSpanName(ts);
      const mcpServer = findStringAttr(attrs, MCP_SERVER_RE);
      if (rawName.toLowerCase().startsWith("mcp__") || mcpServer) providers.add("mcp");
      if (attrs["gen_ai.operation.name"] === "execute_tool") providers.add("otel_genai");

      const rawIn = ts.input ?? attrs["gen_ai.tool.call.arguments"];
      const inIo = inspectAndParseIo(rawIn);
      const outRaw = ts.output ?? attrs["gen_ai.tool.call.result"];
      const recorded = unwrapToolResultContent(outRaw);
      const framework = unwrapToolOutput(recorded.value);
      const content = framework.value === recorded.value ? recorded : unwrapToolResultContent(framework.value);
      const unwrapped = {
        ...content,
        rawBytes: recorded.rawBytes,
        truncated: recorded.truncated || content.truncated,
        reason: recorded.reason ?? content.reason,
        isError: recorded.mcpIsError || content.mcpIsError || framework.isError,
      };

      // Privacy-stripped OTel support: fall back to numeric *_result_bytes / *_result_chars attribute when output is null
      const attrBytes =
        findNumericAttr(attrs, RESULT_BYTES_RE) ?? findNumericAttr(attrs, RESULT_CHARS_RE);
      const effectiveOutputBytes = unwrapped.rawBytes > 0 ? unwrapped.rawBytes : (attrBytes ?? 0);
      const attrFullChars = findNumericAttr(attrs, RESULT_FULL_CHARS_RE);
      const attrTruncatedFlag = findBooleanAttr(attrs, RESULT_TRUNCATED_RE);
      const attrItemCount = findNumericAttr(attrs, RESULT_ITEM_COUNT_RE);
      const attrInputHash = sanitizeHashToken(findStringAttr(attrs, INPUT_HASH_RE));
      const hostCutResult =
        attrTruncatedFlag === true ||
        (attrFullChars !== undefined && attrFullChars > effectiveOutputBytes);
      const hasIoPayload =
        (rawIn !== undefined && rawIn !== null) || (outRaw !== undefined && outRaw !== null);

      const recordedArgs = unwrapToolInput(inIo.parsed);
      const shell = analyzeShellInvocation(rawName, toRecordOrNull(recordedArgs), inIo.parsed);
      const parsedInput = toRecordOrNull(recordedArgs) ??
        (shell.cliInvocation ? null : namedArgument(recordedArgs, requested?.input));
      const baseKey = canonicalizeToolKey(rawName, shell.cliInvocation);
      const canonicalKey = normalizeObservedToolName(baseKey, {
        mcpServer: shell.cliInvocation?.allowlistedReadOnly ? undefined : mcpServer,
        toolAliases: config.toolAliases,
        stripToolPrefixes: config.stripToolPrefixes,
      });
      const nativePrefixHint =
        mcpServer && isNativeMcpServer(mcpServer) ? [`${mcpServer.trim()}_`] : undefined;
      const policy = resolveToolPolicy(canonicalKey, config, nativePrefixHint);

      const attrToolStatus = findStringAttr(attrs, TOOL_STATUS_RE)?.toLowerCase();
      const statusIsErr =
        attrToolStatus !== undefined &&
        ["error", "failed", "failure", "timeout", "refused", "denied"].includes(attrToolStatus);
      const attrErrorType = sanitizeClosedToken(findStringAttr(attrs, ERROR_TYPE_RE));
      const attrErrorCode = sanitizeClosedToken(findStringAttr(attrs, ERROR_CODE_RE));
      const attrHttpStatus = findNumericAttr(attrs, HTTP_STATUS_RE);
      const attrStartupFailure = findBooleanAttr(attrs, STARTUP_FAILURE_RE);
      const errorTypeIsErr =
        attrErrorType !== undefined && !["none", "ok", "success"].includes(attrErrorType.toLowerCase());
      const httpStatusIsErr = attrHttpStatus !== undefined && attrHttpStatus >= 400;
      const obsLevel = (ts.level ?? String(attrs["langfuse.observation.level"] ?? "")).toUpperCase();
      const isErr =
        obsLevel === "ERROR" ||
        attrs["otel.status_code"] === "ERROR" ||
        unwrapped.isError ||
        statusIsErr ||
        errorTypeIsErr ||
        httpStatusIsErr ||
        attrStartupFailure === true;
      const errText = isErr
        ? ts.statusMessage ??
          attrToolStatus ??
          (typeof unwrapped.value === "string" ? unwrapped.value : JSON.stringify(unwrapped.value))
        : undefined;
      const dur = msBetween(ts.startTime, ts.endTime);
      const times = afterKnownResults(ts, requested, steps);
      const hostCutInput = findBooleanAttr(attrs, INPUT_TRUNCATED_RE) === true;
      const ioTruncated = inIo.truncated || unwrapped.truncated || hostCutResult || hostCutInput;

      steps.push({
        stepIndex: steps.length,
        turnIndex,
        agentScopeId: scopeId,
        parallelGroupId,
        spanId: ts.id,
        parentSpanId: ts.parentObservationId ?? undefined,
        toolCallId: callIds.get(ts.id) ?? requested?.toolCallId,
        rawToolName: rawName,
        canonicalToolKey: canonicalKey,
        cliInvocation: shell.cliInvocation,
        rawInput: inIo.parsed,
        input: parsedInput,
        output: unwrapped.value,
        outputBytes: effectiveOutputBytes,
        ...(attrFullChars !== undefined && attrFullChars > 0
          ? { outputFullChars: Math.trunc(attrFullChars) }
          : {}),
        ...(attrItemCount !== undefined && attrItemCount >= 0
          ? { outputItemCount: Math.trunc(attrItemCount) }
          : {}),
        hasIoPayload,
        ...(attrInputHash ? { inputHash: attrInputHash } : {}),
        mcpServer,
        ioTruncated,
        ioOmittedReason: unwrapped.reason ?? inIo.reason ?? (hostCutResult || hostCutInput ? "truncated" : undefined),
        responsePairingAmbiguous: false,
        mcpEnvelopeUnwrapped: unwrapped.mcpUnwrapped,
        startedAt: times.startedAt,
        endedAt: times.endedAt,
        durationMs: dur,
        timingSource: dur !== null ? "span" : "unknown",
        isError: isErr,
        ...(attrStartupFailure === true ? { isStartupFailure: true } : {}),
        errorClass: isErr
          ? classifyStructuredError({
              errorType: attrErrorType,
              errorCode: attrErrorCode,
              httpStatus: attrHttpStatus,
              startupFailure: attrStartupFailure,
              fallbackText: errText,
            })
          : undefined,
        ...(isErr && attrErrorType ? { errorType: attrErrorType } : {}),
        ...(isErr && attrErrorCode ? { errorCode: attrErrorCode } : {}),
        ...(attrHttpStatus !== undefined && attrHttpStatus > 0
          ? { httpStatus: Math.trunc(attrHttpStatus) }
          : {}),
        policy,
      });
    };

    const genIndexById = new Map(sortedGens.map((g, i) => [g.id, i]));
    const nextGenOf = (gc: ExtractedGenCall): RawObservation | undefined => {
      const index = genIndexById.get(gc.genObsId);
      return index === undefined ? undefined : sortedGens[index + 1];
    };
    const argsMatch = (gc: ExtractedGenCall, ts: RawObservation): boolean => {
      const args = unwrapToolInput(inspectAndParseIo(ts.input ?? ts.metadata?.["gen_ai.tool.call.arguments"]).parsed);
      return subsetMatch(gc.input, toRecordOrNull(args) ?? namedArgument(args, gc.input));
    };
    const spanCallIds = new Set(scopeToolSpans.map((ts) => callIds.get(ts.id)));
    /**
     * Which call each span belongs to when several calls share its ID: the latest one for the same tool that was
     * asked for before the span started. A model request can start in the same millisecond as a span and still come
     * after it, so then the earlier call goes first, unless it already has a span or was made with other arguments.
     */
    const ownerOfReusedId = new Map<string, ExtractedGenCall>();
    const owned = new Set<ExtractedGenCall>();
    for (const ts of scopeToolSpans) {
      const start = parseTimestampNs(ts.startTime);
      const sameId = genCalls.filter((gc) => gc.reusedId && gc.toolCallId === callIds.get(ts.id));
      if (start === null || !sameId.length) continue;
      const alias = normalizeAliasToolName(resolveToolSpanName(ts), ts.metadata);
      const sameTool = sameId.filter((gc) => normalizeAliasToolName(gc.name) === alias);
      const asked = (sameTool.length ? sameTool : sameId).flatMap((gc) => {
        const from = parseTimestampNs(gc.genStartTime);
        return from !== null && from <= start ? [{ gc, unsure: from % NS_PER_MS === 0n && start - from < NS_PER_MS }] : [];
      });
      const possible = asked.slice(Math.max(0, asked.findLastIndex((c) => !c.unsure))).map((c) => c.gc);
      const free = possible.filter((gc) => !owned.has(gc));
      const owner = free.find((gc) => argsMatch(gc, ts)) ?? free[0] ?? possible.at(-1);
      if (!owner) continue;
      ownerOfReusedId.set(ts.id, owner);
      owned.add(owner);
    }
    /**
     * A model can ask for the same call in two turns, the first of which was never run. When the turns are close
     * together the time window below fits both, so leave a span to the turn in which it started. A turn whose start
     * is a whole millisecond may have been rounded down, so a span in that millisecond can belong to the turn before.
     */
    const startedInLaterTurn = (ts: RawObservation, tsStart: bigint, index: number): boolean => {
      const alias = normalizeAliasToolName(genCalls[index]!.name);
      for (let i = index + 1; i < genCalls.length; i++) {
        const other = genCalls[i]!;
        const from = parseTimestampNs(other.genStartTime);
        if (from === null) continue;
        if (from > tsStart || (from % NS_PER_MS === 0n && tsStart - from < NS_PER_MS)) return false;
        if (other.genObsId === genCalls[index]!.genObsId || normalizeAliasToolName(other.name) !== alias) continue;
        if (other.toolCallId && spanCallIds.has(other.toolCallId)) continue;
        const to = parseTimestampNs(nextGenOf(other)?.startTime);
        if ((to === null || tsStart < to) && argsMatch(other, ts)) return true;
      }
      return false;
    };

    for (const [genCallIndex, gc] of genCalls.entries()) {
      const nextGen = nextGenOf(gc);
      const windowStart = parseTimestampNs(gc.genStartTime);
      const windowEnd = parseTimestampNs(nextGen?.startTime);

      const gcAlias = normalizeAliasToolName(gc.name);

      // 1. Exact toolCallId match
      let matchedSpan: RawObservation | undefined;
      if (gc.toolCallId) {
        const sameId = scopeToolSpans.filter((ts) => !matchedSpanIds.has(ts.id) && callIds.get(ts.id) === gc.toolCallId);
        matchedSpan = !gc.reusedId ? sameId[0] : sameId.find((ts) => {
          const owner = ownerOfReusedId.get(ts.id);
          return owner ? owner === gc : normalizeAliasToolName(resolveToolSpanName(ts), ts.metadata) === gcAlias;
        });
      }

      // 2. Fallback: time-bracketed same-alias + subsetMatch (forbidding empty {} wildcard unless unique candidate)
      if (!matchedSpan) {
        const candidates = scopeToolSpans.filter((ts) => {
          if (matchedSpanIds.has(ts.id)) return false;
          const tsAlias = normalizeAliasToolName(resolveToolSpanName(ts), ts.metadata);
          if (tsAlias !== gcAlias) return false;
          // Two different call IDs are two different calls, even with the same arguments.
          if (gc.toolCallId && callIds.get(ts.id)) return false;
          const tsStart = parseTimestampNs(ts.startTime);
          if (tsStart === null) return true;
          if (windowStart !== null && tsStart < windowStart - 1_000_000_000n) return false;
          if (windowEnd === null || tsStart < windowEnd) return true;
          return tsStart <= windowEnd + 1_000_000_000n && !startedInLaterTurn(ts, tsStart, genCallIndex);
        });

        const hasNonEmptyGenArgs = gc.input !== null && Object.keys(gc.input).length > 0;
        if (hasNonEmptyGenArgs) {
          matchedSpan = candidates.find((ts) => argsMatch(gc, ts));
        } else if (candidates.length === 1) {
          matchedSpan = candidates[0];
        }
      }

      if (matchedSpan) {
        matchedSpanIds.add(matchedSpan.id);
        emitStepFromToolSpan(matchedSpan, gc.turnIndex, gc.parallelGroupId, gc);
      } else {
        // Emit directly from GENERATION call
        const shell = analyzeShellInvocation(gc.name, gc.input, gc.rawInput);
        const baseKey = canonicalizeToolKey(gc.name, shell.cliInvocation);
        const canonicalKey = normalizeObservedToolName(baseKey, {
          toolAliases: config.toolAliases,
          stripToolPrefixes: config.stripToolPrefixes,
        });
        const policy = resolveToolPolicy(canonicalKey, config);

        let durationMs: number | null = null;
        let timingSource: TimingSource = "unknown";
        if (!gc.parallelGroupId && gc.genEndTime && nextGen?.startTime) {
          const gap = msBetween(gc.genEndTime, nextGen.startTime);
          if (gap !== null) {
            durationMs = gap;
            timingSource = "turn_gap_estimate";
          }
        }

        steps.push({
          stepIndex: steps.length,
          turnIndex: gc.turnIndex,
          agentScopeId: scopeId,
          parallelGroupId: gc.parallelGroupId,
          spanId: `${gc.genObsId}#${gc.toolCallId ?? steps.length}${gc.reusedId && gc.historyIndex !== undefined ? `@${gc.historyIndex}` : ""}`,
          parentSpanId: gc.genObsId,
          toolCallId: gc.toolCallId,
          rawToolName: gc.name,
          canonicalToolKey: canonicalKey,
          cliInvocation: shell.cliInvocation,
          rawInput: gc.rawInput,
          input: gc.input,
          output: gc.output,
          outputBytes: gc.outputBytes,
          hasIoPayload: (gc.rawInput !== undefined && gc.rawInput !== null) || gc.output !== null,
          ioTruncated: gc.ioTruncated,
          ioOmittedReason: gc.ioOmittedReason,
          responsePairingAmbiguous: gc.responsePairingAmbiguous,
          ...(gc.replyConflict ? { replyConflict: true } : {}),
          mcpEnvelopeUnwrapped: gc.mcpEnvelopeUnwrapped,
          startedAt: gc.genEndTime ?? gc.genStartTime ?? undefined,
          endedAt: nextGen?.startTime ?? undefined,
          durationMs,
          timingSource,
          isError: gc.isError,
          errorClass: gc.isError ? classifyErrorText(gc.errorText) : undefined,
          policy,
        });
      }
    }

    // Emit any remaining explicit TOOL spans that had no matching GENERATION call (e.g., pure TOOL/OTel/SQLite traces)
    let orphanTurn = sortedGens.length;
    for (const ts of scopeToolSpans) {
      if (matchedSpanIds.has(ts.id)) continue;
      const attrs = getObservationAttributes(ts);
      const explicitTurn = findNumericAttr(attrs, /(?:^|[._])(?:turn_?index|model_request_index)$/i);
      const explicitPar = findStringAttr(attrs, /(?:^|[._])parallel_?group(?:_?id)?$/i);
      const turnIdx = explicitTurn !== undefined ? Math.trunc(explicitTurn) : orphanTurn++;
      emitStepFromToolSpan(ts, turnIdx, explicitPar);
    }
  }

  // Re-index steps chronologically by startedAt where available, preserving insertion order on ties
  steps.sort((a, b) => {
    if (a.agentScopeId !== b.agentScopeId) {
      return a.agentScopeId === "root" ? -1 : b.agentScopeId === "root" ? 1 : a.agentScopeId.localeCompare(b.agentScopeId);
    }
    return compareStart(a.startedAt, b.startedAt) || a.turnIndex - b.turnIndex || a.stepIndex - b.stepIndex;
  });
  steps.forEach((s, i) => {
    s.stepIndex = i;
  });

  // Root I/O fallback chain (SPEC §4.2)
  const rootObsIn = workflowRoot?.input != null ? inspectAndParseIo(workflowRoot.input).parsed : undefined;
  const rootObsOut = rootObs?.output !== undefined && rootObs.output !== null ? inspectAndParseIo(rootObs.output).parsed : undefined;
  const traceIn = bundle.input !== undefined && bundle.input !== null ? inspectAndParseIo(bundle.input).parsed : undefined;
  const traceOut = bundle.output !== undefined && bundle.output !== null ? inspectAndParseIo(bundle.output).parsed : undefined;

  const rootInput = rootObsIn ?? traceIn ?? inferredRootInput ?? null;
  const inputTruncated = rootObsIn !== undefined && findBooleanAttr(getObservationAttributes(workflowRoot!), INPUT_TRUNCATED_RE) === true;
  const finalOutput = rootObsOut ?? traceOut ?? inferredFinalOutput ?? null;

  // Compute trace start/end/duration (ignoring epoch-0 / pre-2000 sentinel timestamps)
  let minStart: bigint | null = null;
  let maxEnd: bigint | null = null;
  for (const obs of obsList) {
    const start = parseTimestampNs(obs.startTime);
    const end = parseTimestampNs(obs.endTime) ?? start;
    if (start !== null && (minStart === null || start < minStart)) minStart = start;
    if (end !== null && (maxEnd === null || end > maxEnd)) maxEnd = end;
  }
  minStart ??= parseTimestampNs(bundle.timestamp);
  const startedAt = timestampIso(minStart ?? 0n);
  const endedAt = maxEnd === null ? undefined : timestampIso(maxEnd);
  const durationMs = minStart !== null && maxEnd !== null && maxEnd >= minStart
    ? Number(maxEnd - minStart) / 1e6 : null;

  const rootAttrs = rootObs ? getObservationAttributes(rootObs) : {};
  const statuses = [bundle.status, rootObs?.level, rootObs?.status,
    rootAttrs["langfuse.observation.level"], rootAttrs["otel.status_code"]]
    .map(value => String(value ?? "").toUpperCase());
  const status = statuses.includes("TIMEOUT") ? "timeout"
    : statuses.some(value => ["ERROR", "FAILED", "FAILURE", "STATUS_CODE_ERROR"].includes(value)) ? "error"
    : statuses.includes("UNKNOWN") ? "unknown" : "ok";

  const stepsWithIo = steps.filter(
    (s) => s.hasIoPayload !== false && (s.rawInput !== null || s.output !== null),
  ).length;
  const telemetryMode: "full_io" | "metadata_only" | "mixed" =
    steps.length === 0
      ? rootInput !== null || finalOutput !== null
        ? "full_io"
        : "metadata_only"
      : stepsWithIo === 0
        ? "metadata_only"
        : stepsWithIo === steps.length
          ? "full_io"
          : "mixed";

  const backendPath =
    rawProviderLabel && rawBillingMode
      ? `${rawProviderLabel}/${rawBillingMode}`
      : rawProviderLabel ?? rawBillingMode;

  return {
    traceId: bundle.traceId,
    sessionId: bundle.sessionId ?? undefined,
    name: bundle.name ?? rootObs?.name ?? undefined,
    tags: Array.isArray(bundle.tags) ? bundle.tags : [],
    startedAt,
    endedAt,
    durationMs,
    providers: [...providers].sort(),
    ...(usageByModel.size > 1 ? { usageByModel: [...usageByModel.values()] } : {}),
    models: [...models].sort(
      (a, b) => (tokensByModel.get(b) ?? 0) - (tokensByModel.get(a) ?? 0) || a.localeCompare(b),
    ),
    rootInput,
    ...(inputTruncated ? { inputTruncated } : {}),
    // Only when asked for, because a scan of many sessions would hold every message in memory.
    ...(options.strictEvaluation && gensByScope.get("root")?.length ? { modelTurns: modelTurnsOf(gensByScope.get("root")!) } : {}),
    finalOutput,
    status,
    totals: {
      llmTurns,
      ...(unmeteredTurns ? { unmeteredTurns } : {}),
      toolCalls: steps.length,
      inputTokens,
      outputTokens,
      cachedInputTokens,
      ...(cacheCreationInputTokens > 0 ? { cacheCreationInputTokens } : {}),
      ...(cacheCreation1hTokens > 0 ? { cacheCreation1hTokens } : {}),
      toolResultBytes: steps.reduce((acc, s) => acc + s.outputBytes, 0),
      ...(maxToolSchemaBytes !== undefined ? { maxToolSchemaBytes } : {}),
      ...(maxContextTokens !== undefined ? { maxContextTokens } : {}),
      ...(compactionCount > 0 ? { compactionCount } : {}),
      ...(hasModelMs ? { totalModelMs } : {}),
      ...(hasToolMs ? { totalToolMs } : {}),
      ...(maxWaveCount !== undefined ? { waveCount: maxWaveCount } : {}),
    },
    telemetryMode,
    ...(backendPath ? { backendPath } : {}),
    ...(runKind ? { runKind } : {}),
    ...(routineId ? { routineId } : {}),
    ...(bundle.workspaceRoot ? { workspaceRoot: bundle.workspaceRoot } : {}),
    agentScopes: [...allScopes],
    steps,
  };
}
