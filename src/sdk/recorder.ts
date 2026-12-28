import { unexpectedWrites } from "../emit/unexpected-writes.js";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { publicCaseName } from "../analyze/case-names.js";
import { checkTracesAgainstContract, formatCheckReport } from "../analyze/check.js";
import { emptyConfig, type HabakiConfig } from "../config.js";
import { readContractFile } from "../emit/contract.js";
import { loadTracesFromFile } from "../ingest/file.js";
import {
  normalizeTraceBundle,
  type RawObservation,
  type RawTraceBundle,
} from "../ingest/normalizer.js";
import {
  parseContract,
  type BehavioralContractFile,
  type CheckCaseDetail,
  type CheckReport,
} from "../ir/contract.js";
import type { NormalizedTrace } from "../ir/trace.js";

const DEFAULT_BASE_TIME_ISO = "2026-01-01T00:00:00.000Z";
const MIN_VALID_EPOCH_MS = Date.UTC(2000, 0, 1);
const FALLBACK_CASE_LABEL_RE = /^Case #[1-9][0-9]*$/;
const DEFAULT_TOOL_DURATION_MS = 100;
const DEFAULT_TOOL_GAP_MS = 10;
const DEFAULT_CASE_INTERVAL_MS = 60_000;

export interface TraceRecorderOptions {
  defaultTags?: string[];
  defaultModel?: string;
  baseTimeIso?: string;
}

export interface TraceCaseUsage {
  input?: number;
  output?: number;
  cachedInput?: number;
}

export interface TraceCaseOptions {
  tags?: string[];
  input?: unknown;
  model?: string;
  usage?: TraceCaseUsage;
  startTime?: string;
  output?: unknown;
}

export interface ToolCallOptions {
  durationMs?: number;
  startOffsetMs?: number;
  isError?: boolean;
  errorMessage?: string;
  httpStatus?: number;
}

export interface FinishCaseOptions {
  output?: unknown;
  status?: "ok" | "error" | "timeout";
}

export interface TraceCaseHandle {
  readonly traceId: string;
  readonly caseId: string;
  tool(
    name: string,
    input: Record<string, unknown>,
    output: unknown,
    opts?: ToolCallOptions,
  ): TraceCaseHandle;
  finish(opts?: FinishCaseOptions): RawTraceBundle;
  toBundle(): RawTraceBundle;
}

export interface TraceRecorder {
  case(caseId: string, opts?: TraceCaseOptions): TraceCaseHandle;
  toTraces(): RawTraceBundle[];
  toNormalizedTraces(config?: HabakiConfig): NormalizedTrace[];
  toJson(): string;
  writeFile(filePath: string, opts?: { overwrite?: boolean }): Promise<string>;
}

export type TraceInput = RawTraceBundle[] | NormalizedTrace[] | TraceRecorder | string;

export interface AssertContractOptions {
  config?: HabakiConfig;
  strictWarnings?: boolean;
  allowUnverified?: boolean;
}

export interface AssertContractResult {
  passed: true;
  report: CheckReport;
  caseDetails: CheckCaseDetail[];
}

export class HabakiContractError extends Error {
  readonly report: CheckReport;
  readonly caseDetails: CheckCaseDetail[];

  constructor(message: string, report: CheckReport, caseDetails: CheckCaseDetail[]) {
    super(message);
    this.name = "HabakiContractError";
    this.report = report;
    this.caseDetails = caseDetails;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

interface RecordedToolCall {
  name: string;
  input: Record<string, unknown>;
  output: unknown;
  startMs: number;
  endMs: number;
  isError: boolean;
  errorMessage?: string;
  httpStatus?: number;
}

function errorCode(error: unknown): string {
  return error && typeof error === "object" && "code" in error
    ? String((error as { code?: unknown }).code)
    : "";
}

function deepClone<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value)) as T;
  }
}

function parseValidIsoMs(iso: string, fieldName: string): number {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms) || ms < MIN_VALID_EPOCH_MS) {
    throw new Error(`${fieldName} must be a valid ISO-8601 timestamp on or after 2000-01-01T00:00:00.000Z.`);
  }
  return ms;
}

function dedupeTags(rawTags: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tag of rawTags) {
    const trimmed = tag.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

async function writeSafePrivateFile(
  filePath: string,
  content: string,
  overwrite: boolean,
): Promise<string> {
  if (!filePath || !filePath.trim() || filePath === "-") {
    throw new Error('Invalid filePath. Supply an explicit local file path (not "-").');
  }

  const resolvedPath = path.resolve(filePath);
  const parentDir = path.dirname(resolvedPath);
  if (parentDir && parentDir !== ".") {
    await mkdir(parentDir, { recursive: true });
  }

  let existing: Awaited<ReturnType<typeof lstat>> | undefined;
  try {
    existing = await lstat(resolvedPath);
  } catch (err) {
    if (errorCode(err) !== "ENOENT") {
      throw new Error("Could not inspect output path. Check directory permissions and try again.");
    }
  }

  if (existing) {
    if (existing.isSymbolicLink()) {
      throw new Error("Refusing to write through a symbolic link. Choose a regular local file path.");
    }
    if (existing.isDirectory()) {
      throw new Error("Output path is a directory, not a file.");
    }
    if (!existing.isFile()) {
      throw new Error("Output path must be a regular local file.");
    }
    if (!overwrite) {
      throw new Error("Output file already exists. Pass { overwrite: true } to replace it.");
    }
  }

  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  const flags = overwrite
    ? fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | noFollow
    : fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow;

  let handle;
  try {
    handle = await open(resolvedPath, flags, 0o600);
  } catch (err) {
    const code = errorCode(err);
    if (code === "ELOOP") {
      throw new Error("Refusing to write through a symbolic link. Choose a regular local file path.");
    }
    if (code === "EEXIST") {
      throw new Error("Output file already exists. Pass { overwrite: true } to replace it.");
    }
    if (code === "EISDIR") {
      throw new Error("Output path is a directory, not a file.");
    }
    if (code === "EACCES" || code === "EROFS") {
      throw new Error("Cannot write output file (permission denied or read-only filesystem).");
    }
    throw new Error("Could not open output file for writing.");
  }

  try {
    try {
      await handle.chmod(0o600);
    } catch {
      // Non-POSIX filesystems may ignore chmod.
    }
    const buf = Buffer.from(content, "utf8");
    let offset = 0;
    while (offset < buf.length) {
      const { bytesWritten } = await handle.write(buf, offset, buf.length - offset);
      if (bytesWritten <= 0) {
        throw new Error("Short write to output file.");
      }
      offset += bytesWritten;
    }
  } finally {
    await handle.close();
  }

  return resolvedPath;
}

/**
 * In-process TypeScript SDK for recording evaluation traces directly into
 * Langfuse-compatible `RawTraceBundle` records (valid under `strictEvaluation: true`).
 */
export function createTraceRecorder(opts: TraceRecorderOptions = {}): TraceRecorder {
  const defaultTags = opts.defaultTags ? [...opts.defaultTags] : [];
  const defaultModel = opts.defaultModel;
  const baseTimeMs = parseValidIsoMs(opts.baseTimeIso ?? DEFAULT_BASE_TIME_ISO, "baseTimeIso");

  const cases: TraceCaseHandle[] = [];
  const seenCaseIds = new Set<string>();

  const recordCase = (caseId: string, caseOpts: TraceCaseOptions = {}): TraceCaseHandle => {
    if (typeof caseId !== "string" || !caseId.trim()) {
      throw new Error("caseId must be a non-empty string.");
    }
    const cleanCaseId = caseId.trim();
    if (seenCaseIds.has(cleanCaseId)) {
      throw new Error(`Duplicate caseId "${cleanCaseId}" in trace recorder. Each case must have a unique caseId.`);
    }
    seenCaseIds.add(cleanCaseId);

    const caseIndex = cases.length;
    const traceId = randomUUID();

    const tags = dedupeTags([...defaultTags, ...(caseOpts.tags ?? [])]);
    if (!tags.some((t) => t.toLowerCase().startsWith("case:"))) {
      tags.push(/^case:/i.test(cleanCaseId) ? cleanCaseId : `case:${cleanCaseId}`);
    }

    const caseStartMs =
      caseOpts.startTime !== undefined
        ? parseValidIsoMs(caseOpts.startTime, "startTime")
        : baseTimeMs + caseIndex * DEFAULT_CASE_INTERVAL_MS;

    const caseInput = deepClone(caseOpts.input);
    const effectiveModel = caseOpts.model ?? defaultModel;
    const effectiveUsage = caseOpts.usage !== undefined ? deepClone(caseOpts.usage) : undefined;

    let caseOutput: unknown = deepClone(caseOpts.output);
    let caseStatus: "ok" | "error" | "timeout" = "ok";
    let cursorMs = caseStartMs;
    let finished = false;
    const tools: RecordedToolCall[] = [];

    const toBundle = (): RawTraceBundle => {
      const rootStartMs =
        tools.length > 0 ? Math.min(caseStartMs, ...tools.map((t) => t.startMs)) : caseStartMs;
      const rootEndMs =
        tools.length > 0
          ? Math.max(caseStartMs + DEFAULT_TOOL_GAP_MS, cursorMs, ...tools.map((t) => t.endMs))
          : caseStartMs + DEFAULT_TOOL_GAP_MS;

      const rootId = `${traceId}-root`;
      const rootStartIso = new Date(rootStartMs).toISOString();
      const rootEndIso = new Date(rootEndMs).toISOString();

      const observations: RawObservation[] = [
        {
          id: rootId,
          traceId,
          parentObservationId: null,
          isRootObservation: true,
          type: "SPAN",
          name: cleanCaseId,
          startTime: rootStartIso,
          endTime: rootEndIso,
          level: caseStatus === "error" ? "ERROR" : "DEFAULT",
          status:
            caseStatus === "timeout"
              ? "TIMEOUT"
              : caseStatus === "error"
                ? "ERROR"
                : "OK",
          ...(caseInput !== undefined ? { input: deepClone(caseInput) } : {}),
          ...(caseOutput !== undefined ? { output: deepClone(caseOutput) } : {}),
        },
      ];

      if (effectiveModel !== undefined || effectiveUsage !== undefined) {
        const usagePayload =
          effectiveUsage !== undefined
            ? {
                ...(effectiveUsage.input !== undefined ? { input: effectiveUsage.input } : {}),
                ...(effectiveUsage.output !== undefined ? { output: effectiveUsage.output } : {}),
                ...(effectiveUsage.cachedInput !== undefined
                  ? { cachedInput: effectiveUsage.cachedInput }
                  : {}),
              }
            : null;
        observations.push({
          id: `${traceId}-gen-1`,
          traceId,
          parentObservationId: rootId,
          type: "GENERATION",
          name: "llm",
          startTime: rootStartIso,
          endTime: rootEndIso,
          model: effectiveModel ?? null,
          level: "DEFAULT",
          usage: usagePayload,
        });
      }

      tools.forEach((toolCall, idx) => {
        observations.push({
          id: `${traceId}-tool-${idx + 1}`,
          traceId,
          parentObservationId: rootId,
          type: "TOOL",
          name: toolCall.name,
          startTime: new Date(toolCall.startMs).toISOString(),
          endTime: new Date(toolCall.endMs).toISOString(),
          level: toolCall.isError ? "ERROR" : "DEFAULT",
          ...(toolCall.errorMessage !== undefined ? { statusMessage: toolCall.errorMessage } : {}),
          input: deepClone(toolCall.input),
          output: deepClone(toolCall.output),
          ...(toolCall.httpStatus !== undefined
            ? { metadata: { "http.response.status_code": toolCall.httpStatus } }
            : {}),
        });
      });

      return {
        traceId,
        name: cleanCaseId,
        tags: [...tags],
        timestamp: rootStartIso,
        status: caseStatus,
        ...(caseInput !== undefined ? { input: deepClone(caseInput) } : {}),
        ...(caseOutput !== undefined ? { output: deepClone(caseOutput) } : {}),
        observations,
      };
    };

    const handle: TraceCaseHandle = {
      traceId,
      caseId: cleanCaseId,
      tool(
        name: string,
        input: Record<string, unknown>,
        output: unknown,
        toolOpts: ToolCallOptions = {},
      ): TraceCaseHandle {
        if (finished) {
          throw new Error(`Cannot call .tool() after .finish() on case "${cleanCaseId}".`);
        }
        if (typeof name !== "string" || !name.trim()) {
          throw new Error("Tool name must be a non-empty string.");
        }
        const durationMs = toolOpts.durationMs ?? DEFAULT_TOOL_DURATION_MS;
        if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) {
          throw new Error("durationMs must be a non-negative finite number.");
        }

        let startMs: number;
        if (toolOpts.startOffsetMs !== undefined) {
          if (typeof toolOpts.startOffsetMs !== "number" || !Number.isFinite(toolOpts.startOffsetMs)) {
            throw new Error("startOffsetMs must be a finite number.");
          }
          startMs = caseStartMs + toolOpts.startOffsetMs;
          if (startMs < MIN_VALID_EPOCH_MS) {
            throw new Error("Computed tool start time precedes 2000-01-01T00:00:00.000Z.");
          }
        } else {
          startMs = tools.length === 0 ? caseStartMs : cursorMs + DEFAULT_TOOL_GAP_MS;
        }
        const endMs = startMs + durationMs;
        cursorMs = Math.max(cursorMs, endMs);

        const effectiveIsError = Boolean(
          toolOpts.isError || (toolOpts.httpStatus !== undefined && toolOpts.httpStatus >= 400),
        );

        tools.push({
          name: name.trim(),
          input: deepClone(input),
          output: deepClone(output),
          startMs,
          endMs,
          isError: effectiveIsError,
          ...(toolOpts.errorMessage !== undefined ? { errorMessage: toolOpts.errorMessage } : {}),
          ...(toolOpts.httpStatus !== undefined ? { httpStatus: toolOpts.httpStatus } : {}),
        });

        return handle;
      },
      finish(finishOpts: FinishCaseOptions = {}): RawTraceBundle {
        if (finished) {
          throw new Error(`Cannot call .finish() more than once on case "${cleanCaseId}".`);
        }
        if (finishOpts.output !== undefined) {
          caseOutput = deepClone(finishOpts.output);
        }
        if (finishOpts.status !== undefined) {
          caseStatus = finishOpts.status;
        }
        finished = true;
        return toBundle();
      },
      toBundle,
    };

    cases.push(handle);
    return handle;
  };

  const toTraces = (): RawTraceBundle[] => cases.map((c) => c.toBundle());
  const toNormalizedTraces = (config: HabakiConfig = emptyConfig()): NormalizedTrace[] =>
    toTraces().map((bundle) => normalizeTraceBundle(bundle, config, { strictEvaluation: true }));
  const toJson = (): string => `${JSON.stringify(toTraces(), null, 2)}\n`;

  return {
    case: recordCase,
    toTraces,
    toNormalizedTraces,
    toJson,
    async writeFile(filePath: string, writeOpts?: { overwrite?: boolean }): Promise<string> {
      return writeSafePrivateFile(filePath, toJson(), Boolean(writeOpts?.overwrite));
    },
  };
}

// Strict pre-normalized trace validation matching strict file ingestion in src/ingest/file.ts.
const countSchema = z.number().int().safe().nonnegative();
const durationSchema = z.number().finite().nonnegative();
const identifierSchema = z.string().trim().min(1);
const instantSchema = z.string().refine((value) => Number.isFinite(Date.parse(value)));
const tokenSchema = z.string().regex(/^[a-zA-Z0-9._-]{1,48}$/);
const stringsSchema = z.array(z.string());
const usageSchema = {
  inputTokens: countSchema,
  outputTokens: countSchema,
  cachedInputTokens: countSchema,
  cacheCreationInputTokens: countSchema,
  cacheCreation1hTokens: countSchema,
};

const normalizedStepSchema = z
  .object({
    stepIndex: countSchema,
    turnIndex: countSchema,
    agentScopeId: identifierSchema,
    parallelGroupId: z.string().optional(),
    spanId: identifierSchema,
    parentSpanId: z.string().optional(),
    toolCallId: z.string().optional(),
    rawToolName: z.string(),
    canonicalToolKey: identifierSchema,
    cliInvocation: z
      .object({
        binary: identifierSchema,
        subcommandPath: stringsSchema,
        fixedFlags: stringsSchema,
        pipelineFilters: stringsSchema.optional(),
        extractedArgs: z.record(z.string(), z.string()),
        allowlistedReadOnly: z.boolean(),
        advisoryTaintSource: z.boolean().optional(),
        rejectedReason: z.string().optional(),
      })
      .strict()
      .optional(),
    rawInput: z.unknown(),
    input: z.record(z.string(), z.unknown()).nullable(),
    output: z.unknown(),
    outputBytes: countSchema,
    outputFullChars: countSchema.optional(),
    outputItemCount: countSchema.optional(),
    hasIoPayload: z.boolean().optional(),
    inputHash: z.string().optional(),
    mcpServer: z.string().optional(),
    ioTruncated: z.boolean(),
    ioOmittedReason: z.enum(["truncated", "media_ref", "unparseable"]).optional(),
    responsePairingAmbiguous: z.boolean(),
    replyConflict: z.boolean().optional(),
    mcpEnvelopeUnwrapped: z.boolean(),
    startedAt: instantSchema.optional(),
    endedAt: instantSchema.optional(),
    durationMs: durationSchema.nullable(),
    timingSource: z.enum(["span", "turn_gap_estimate", "unknown"]),
    isError: z.boolean(),
    isStartupFailure: z.boolean().optional(),
    errorClass: z
      .enum([
        "http_401",
        "http_403",
        "http_404",
        "http_429",
        "http_5xx",
        "enoent",
        "timeout",
        "validation",
        "network",
        "startup_failed",
        "cancelled",
        "other",
      ])
      .optional(),
    errorType: tokenSchema.optional(),
    errorCode: tokenSchema.optional(),
    httpStatus: countSchema.optional(),
    policy: z
      .object({
        sideEffect: z.enum(["read_only", "mutating", "unknown"]),
        verified: z.boolean(),
        taintSource: z.boolean().optional(),
        allowedOrigins: stringsSchema.optional(),
        requiresAllowedOrigins: z.boolean().optional(),
        trustedBindingArgs: stringsSchema.optional(),
      })
      .strict(),
    retryOfStepIndex: countSchema.optional(),
  })
  .strict();

const normalizedTraceSchema = z
  .object({
    traceId: identifierSchema,
    sessionId: z.string().optional(),
    name: z.string().optional(),
    tags: stringsSchema,
    startedAt: instantSchema,
    endedAt: instantSchema.optional(),
    durationMs: durationSchema.nullable(),
    providers: z.array(
      z.enum(["anthropic", "gemini", "openai_chat", "openai_responses", "otel_genai", "mcp", "unknown"]),
    ),
    models: stringsSchema,
    usageByModel: z.array(z.object({ model: identifierSchema, ...usageSchema }).strict()).optional(),
    rootInput: z.unknown(),
    inputTruncated: z.literal(true).optional(),
    modelTurns: z.array(z.object({
      startedAt: instantSchema.optional(), told: stringsSchema, said: z.unknown().optional(), cut: z.literal(true).optional(),
    }).strict()).optional(),
    finalOutput: z.unknown(),
    status: z.enum(["ok", "error", "timeout", "unknown"]),
    totals: z
      .object({
        ...usageSchema,
        cacheCreationInputTokens: countSchema.optional(),
        cacheCreation1hTokens: countSchema.optional(),
        llmTurns: countSchema,
        unmeteredTurns: countSchema.optional(),
        toolCalls: countSchema,
        toolResultBytes: countSchema,
        maxToolSchemaBytes: countSchema.optional(),
        maxContextTokens: countSchema.optional(),
        compactionCount: countSchema.optional(),
        totalModelMs: durationSchema.optional(),
        totalToolMs: durationSchema.optional(),
        waveCount: countSchema.optional(),
      })
      .strict(),
    telemetryMode: z.enum(["full_io", "metadata_only", "mixed"]).optional(),
    backendPath: z.string().optional(),
    agentSource: z
      .enum([
        "claude_code",
        "codex",
        "factory_droid",
        "antigravity",
        "gemini_cli",
        "opencode",
        "cursor",
        "file",
        "langfuse",
      ])
      .optional(),
    runKind: tokenSchema.optional(),
    routineId: tokenSchema.optional(),
    workspaceRoot: z.string().optional(),
    sourceFilePath: z.string().optional(),
    agentScopes: z.array(identifierSchema),
    steps: z.array(normalizedStepSchema),
  })
  .strict();

function validateNormalizedTrace(item: unknown): NormalizedTrace {
  const result = normalizedTraceSchema.safeParse(item);
  if (
    !result.success ||
    result.data.totals.toolCalls !== result.data.steps.length ||
    result.data.steps.some((step, i) => step.stepIndex !== i || !result.data.agentScopes.includes(step.agentScopeId))
  ) {
    throw new Error("Invalid normalized trace. Check agentSource, trace fields, step order, scopes and totals.");
  }
  return item as NormalizedTrace;
}

function isTraceRecorderLike(value: unknown): value is TraceRecorder {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    typeof (value as TraceRecorder).toTraces === "function" &&
    typeof (value as TraceRecorder).case === "function"
  );
}

function isRawTraceBundleItem(value: unknown): value is RawTraceBundle {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof (value as Record<string, unknown>)["traceId"] === "string" &&
    Array.isArray((value as Record<string, unknown>)["observations"])
  );
}

function isNormalizedTraceCandidate(value: unknown): boolean {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    ("steps" in (value as Record<string, unknown>) || "agentScopes" in (value as Record<string, unknown>))
  );
}

async function resolveNormalizedTraces(
  tracesOrRaw: TraceInput,
  config: HabakiConfig,
): Promise<NormalizedTrace[]> {
  if (typeof tracesOrRaw === "string") {
    const loaded = await loadTracesFromFile(tracesOrRaw, config, { strictEvaluation: true });
    return loaded.traces;
  }
  if (isTraceRecorderLike(tracesOrRaw)) {
    return tracesOrRaw
      .toTraces()
      .map((bundle) => normalizeTraceBundle(bundle, config, { strictEvaluation: true }));
  }
  if (!Array.isArray(tracesOrRaw)) {
    throw new Error("Expected traces as RawTraceBundle[], NormalizedTrace[], TraceRecorder, or a file path.");
  }

  return tracesOrRaw.map((item) => {
    if (isRawTraceBundleItem(item)) {
      return normalizeTraceBundle(item, config, { strictEvaluation: true });
    }
    if (isNormalizedTraceCandidate(item)) {
      return validateNormalizedTrace(item);
    }
    throw new Error("Invalid trace record. Expected RawTraceBundle (with observations) or NormalizedTrace (with steps).");
  });
}

/**
 * A run without a case tag may still have a name, for example in a file that an earlier recorder saved. Use it when results
 * may show it and no other run has it. Many exporters give every run the name of the agent.
 */
function useRunNames(caseDetails: CheckCaseDetail[], traces: NormalizedTrace[], showCaseNames?: boolean): void {
  const names = traces.map((trace) => trace.name?.trim() ?? "");
  const renamed = new Map<string, string>();
  for (const detail of caseDetails) {
    const raw = names[detail.traceIndex];
    if (!FALLBACK_CASE_LABEL_RE.test(detail.caseLabel) || !raw || names.indexOf(raw) !== names.lastIndexOf(raw)) continue;
    const name = publicCaseName(raw.replace(/^case:/i, ""), showCaseNames);
    if (!name) continue;
    renamed.set(detail.caseLabel, `case:${name}`);
    detail.caseLabel = `case:${name}`;
  }
  for (const detail of caseDetails) {
    const matched = renamed.get(detail.idComparison?.matchedCaseLabel ?? "");
    if (matched) detail.idComparison = { ...detail.idComparison!, matchedCaseLabel: matched };
  }
}

/**
 * Checks recorded traces (raw bundles, normalized traces, a TraceRecorder, or a file path)
 * against a reviewed `BehavioralContractFile` (object or path to `contract.json`).
 *
 * Returns `{ passed: true, report, caseDetails }` on success, or throws `HabakiContractError`
 * whose `.message` is the plain-English check report (ANSI-free).
 */
export async function assertContract(
  tracesOrRaw: TraceInput,
  contractOrPath: BehavioralContractFile | string,
  options: AssertContractOptions = {},
): Promise<AssertContractResult> {
  const config = options.config ?? emptyConfig();
  const [traces, contractFile] = await Promise.all([
    resolveNormalizedTraces(tracesOrRaw, config),
    typeof contractOrPath === "string"
      ? readContractFile(contractOrPath)
      : Promise.resolve(parseContract(contractOrPath)),
  ]);

  const caseDetails: CheckCaseDetail[] = [];
  const report = checkTracesAgainstContract(traces, contractFile, {
    config,
    strictWarnings: options.strictWarnings,
    allowUnverified: options.allowUnverified,
    onCaseDetail: (detail) => {
      caseDetails.push(detail);
    },
  });

  useRunNames(caseDetails, traces, contractFile.showCaseNames);

  if (report.passed) {
    // A unit test that passes prints nothing else, so this would go unseen.
    for (const { text, howToFail } of unexpectedWrites(report, caseDetails)) console.warn(`habaki: unexpected change. ${text} ${howToFail}`);
    return {
      passed: true,
      report,
      caseDetails,
    };
  }

  const message = formatCheckReport(report, "text", {
    caseDetails,
    contractFile,
    color: false,
  });
  throw new HabakiContractError(message, report, caseDetails);
}
