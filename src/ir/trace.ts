export type ProviderKind =
  | "anthropic"
  | "gemini"
  | "openai_chat"
  | "openai_responses"
  | "otel_genai"
  | "mcp"
  | "unknown";

export type ErrorClass =
  | "http_401"
  | "http_403"
  | "http_404"
  | "http_429"
  | "http_5xx"
  | "enoent"
  | "timeout"
  | "validation"
  | "network"
  | "startup_failed"
  | "cancelled"
  | "other";

export type SideEffectClass = "read_only" | "mutating" | "unknown";

export interface ToolPolicyEntry {
  sideEffect: SideEffectClass;
  verified: boolean;
  taintSource?: boolean;
  allowedOrigins?: string[];
  /** Report-only marker. Check must load the private allowlist from config. */
  requiresAllowedOrigins?: boolean;
  trustedBindingArgs?: string[];
}

export const DEFAULT_TOOL_POLICY: ToolPolicyEntry = {
  sideEffect: "unknown",
  verified: false,
};

export interface CliInvocation {
  binary: string;
  subcommandPath: string[];
  /** Bare allowlisted boolean flags only (never contains `=value` suffixes). */
  fixedFlags: string[];
  /** Pure stdin-only read-only pipeline filters if command was an allowlisted pipeline (e.g. `["head", "wc"]`). */
  pipelineFilters?: string[];
  /** Positional or flag-value args extracted for internal def-use (never emitted raw). */
  extractedArgs: Record<string, string>;
  /** Strictly advisory — NEVER overrides policy.verified. */
  allowlistedReadOnly: boolean;
  advisoryTaintSource?: boolean;
  /** Non-empty when a shell command failed strict POSIX or flag allowlist checks. */
  rejectedReason?: string;
}

export type TimingSource = "span" | "turn_gap_estimate" | "unknown";
export type IoOmittedReason = "truncated" | "media_ref" | "unparseable";

export interface NormalizedStep {
  stepIndex: number;
  turnIndex: number;
  agentScopeId: string;
  parallelGroupId?: string;
  spanId: string;
  parentSpanId?: string;
  toolCallId?: string;
  rawToolName: string;
  /** Strictly the tool name or static allowlisted `cli:<bin>:<subcmd>` (never positional args). */
  canonicalToolKey: string;
  cliInvocation?: CliInvocation;
  rawInput: unknown;
  input: Record<string, unknown> | null;
  output: unknown;
  /** Pre-unwrap UTF-8 byte size of serialized output (or numeric OTel result_bytes attribute in metadata-only mode). */
  outputBytes: number;
  /** Optional full pre-truncation size when the host truncated a tool result (e.g. `tool.result_full_chars`). */
  outputFullChars?: number;
  /** Optional top-level item/row count from structured OTel telemetry (e.g. `tool.result_item_count`). */
  outputItemCount?: number;
  /** True when step had actual input/output payload rather than privacy-stripped null I/O. */
  hasIoPayload?: boolean;
  /** Optional per-trace salted HMAC of canonicalized input args (e.g. `tool.input_hash`). */
  inputHash?: string;
  /** Optional MCP server name extracted from OTel/tool metadata. */
  mcpServer?: string;
  ioTruncated: boolean;
  ioOmittedReason?: IoOmittedReason;
  responsePairingAmbiguous: boolean;
  /** The model was sent different replies under this call's ID, so the reply here may belong to another call. */
  replyConflict?: boolean;
  mcpEnvelopeUnwrapped: boolean;
  startedAt?: string;
  endedAt?: string;
  durationMs: number | null;
  timingSource: TimingSource;
  isError: boolean;
  /** True when span explicitly marks an MCP/connector startup failure (e.g. `tool.startup_failure`). */
  isStartupFailure?: boolean;
  /** Structured error class only; raw error messages are discarded before emission. */
  errorClass?: ErrorClass;
  /** Optional closed-set safe error type token from OTel metadata (e.g. `tool.error_type`). */
  errorType?: string;
  /** Optional closed-set safe error code token from OTel metadata (e.g. `tool.error_code`). */
  errorCode?: string;
  /** Optional HTTP status code from OTel metadata (e.g. `http.response.status_code`). */
  httpStatus?: number;
  policy: ToolPolicyEntry;
  retryOfStepIndex?: number;
}

export interface ModelUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheCreationInputTokens: number;
  cacheCreation1hTokens: number;
}

export interface NormalizedTrace {
  traceId: string;
  sessionId?: string;
  name?: string;
  tags: string[];
  startedAt: string;
  endedAt?: string;
  durationMs: number | null;
  providers: ProviderKind[];
  models: string[];
  /** RAM-only breakdown when more than one model contributed usage. */
  usageByModel?: ModelUsage[];
  /** Supports plain prompt string (path "$") or structured JSON object. */
  rootInput: unknown;
  /** The tracing setup says that it kept only the start of the input. */
  inputTruncated?: true;
  /**
   * RAM-only. The main agent's model calls in order: the system prompt and user messages that each one added, and its
   * answer. Only filled in for protect and check, which ask where an ID came from. `cut` means the input was clipped.
   */
  modelTurns?: Array<{ startedAt?: string; told: string[]; said?: unknown; cut?: true }>;
  finalOutput: unknown;
  status: "ok" | "error" | "timeout" | "unknown";
  totals: {
    llmTurns: number;
    /** Generation spans with absent, invalid or incomplete token usage. */
    unmeteredTurns?: number;
    toolCalls: number;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    cacheCreationInputTokens?: number;
    /** Subset of cacheCreationInputTokens with a one-hour lifetime. */
    cacheCreation1hTokens?: number;
    toolResultBytes: number;
    /** Optional numeric OTel context/schema metrics (works even in privacy-stripped metadata-only traces). */
    maxToolSchemaBytes?: number;
    maxContextTokens?: number;
    compactionCount?: number;
    totalModelMs?: number;
    totalToolMs?: number;
    waveCount?: number;
  };
  telemetryMode?: "full_io" | "metadata_only" | "mixed";
  /** Optional backend path from provider + billing_mode (e.g. `anthropic/subscription`, `openai/api`). */
  backendPath?: string;
  /** Optional origin agent source when traces are combined across multiple local agents (`--local`). */
  agentSource?:
    | "claude_code"
    | "codex"
    | "factory_droid"
    | "antigravity"
    | "gemini_cli"
    | "opencode"
    | "cursor"
    | "file"
    | "langfuse";
  /** Optional closed-set run kind from OTel metadata (e.g. `interactive`, `routine`, `scheduled`). */
  runKind?: string;
  /** Optional opaque routine/workflow ID from OTel metadata (e.g. `agent.routine_id`). */
  routineId?: string;
  /** Optional RAM-only session working directory (e.g. Claude Code / Codex `cwd`) for workspace confinement checks; NEVER emitted into reports or blueprints. */
  workspaceRoot?: string;
  /** Optional RAM-only local source file path used strictly by stdout-only `habaki locate`; NEVER emitted into reports, blueprints, or contracts. */
  sourceFilePath?: string;
  agentScopes: string[];
  steps: NormalizedStep[];
}

export function classifyErrorText(text: string | undefined | null): ErrorClass {
  if (!text) return "other";
  const lower = text.toLowerCase();
  const trimmed = lower.trim();
  if (/startup[_ ]?fail|mcp[_ ]?startup|failed to start/.test(lower)) {
    return "startup_failed";
  }
  if (
    /timed? ?out|etimedout|deadline[_ ]?exceeded|(?:http(?:\/\d(?:\.\d)?)?|status(?:[_ ]?code)?|error|err|code)\s*[:=#]?\s*(?:408|504)\b|\b(?:408\s+request\s+timeout|504\s+gateway\s+time[- ]?out)\b/.test(
      lower,
    ) ||
    trimmed === "408" ||
    trimmed === "504"
  ) {
    return "timeout";
  }
  if (/cancell?ed|context_canceled|aborted|abort/.test(lower)) {
    return "cancelled";
  }
  if (
    /(?:http(?:\/\d(?:\.\d)?)?|status(?:[_ ]?code)?|error|err|code)\s*[:=#]?\s*401\b|\b401\s+unauthorized\b|unauthoriz|invalid[_ ]?token|auth(?:entication)?[_ ]?(?:fail|expired|error)|unauthenticated/.test(
      lower,
    ) ||
    trimmed === "401" ||
    trimmed === "http_401"
  ) {
    return "http_401";
  }
  if (
    /(?:http(?:\/\d(?:\.\d)?)?|status(?:[_ ]?code)?|error|err|code)\s*[:=#]?\s*403\b|\b403\s+forbidden\b|forbidden|permission[_ ]?denied|access[_ ]?denied/.test(
      lower,
    ) ||
    trimmed === "403" ||
    trimmed === "http_403"
  ) {
    return "http_403";
  }
  if (/enoent|no such file or directory|file (?:does not exist|not found)/.test(lower)) {
    return "enoent";
  }
  if (/(?:string to replace|old_string|substring|pattern|match) not found/.test(lower)) {
    return "validation";
  }
  if (
    /(?:http(?:\/\d(?:\.\d)?)?|status(?:[_ ]?code)?|error|err|code)\s*[:=#]?\s*404\b|\b404\s+not\s+found\b|not[_ ]?found/.test(
      lower,
    ) ||
    trimmed === "404" ||
    trimmed === "http_404"
  ) {
    return "http_404";
  }
  if (
    /(?:http(?:\/\d(?:\.\d)?)?|status(?:[_ ]?code)?|error|err|code)\s*[:=#]?\s*429\b|\b429\s+too\s+many\s+requests\b|rate[-_ ]?limit|too many requests|quota[_ ]?exceeded|throttl/.test(
      lower,
    ) ||
    trimmed === "429" ||
    trimmed === "http_429"
  ) {
    return "http_429";
  }
  if (
    /(?:http(?:\/\d(?:\.\d)?)?|status(?:[_ ]?code)?|error|err|code)\s*[:=#]?\s*50[0-9]\b|\b50[0234]\s+(?:internal\s+server\s+error|bad\s+gateway|service\s+unavailable|gateway\s+time[- ]?out)\b|internal[_ ]?server[_ ]?error|bad[_ ]?gateway|service[_ ]?unavailable|upstream[_ ]?5xx|server[_ ]?error/.test(
      lower,
    ) ||
    /^50[0-9]$/.test(trimmed) ||
    trimmed === "http_5xx"
  ) {
    return "http_5xx";
  }
  if (
    /validation|invalid[_ ]?(?:arg|param|request|field)|no such column|unexpected token|schema|bad[_ ]?request|(?:http(?:\/\d(?:\.\d)?)?|status(?:[_ ]?code)?|error|err|code)\s*[:=#]?\s*(?:400|422)\b|\b(?:400\s+bad\s+request|422\s+unprocessable)\b|parse[_ ]?error|syntax[_ ]?error|missing[_ ]?required/.test(
      lower,
    ) ||
    trimmed === "400" ||
    trimmed === "422"
  ) {
    return "validation";
  }
  // "fetch failed" is all that Node's fetch says. The rest is from the OpenAI and Anthropic SDKs, httpx and urllib3.
  if (/network|econnrefused|econnreset|enotfound|epipe|eai_again|dns|socket|connection[_ ]?(?:refused|reset|failed|closed|aborted|lost|error)|fetch failed|other side closed|(?:server|remote end) (?:disconnected|closed)|eof/.test(lower)) {
    return "network";
  }
  return "other";
}

export function classifyStructuredError(opts: {
  errorType?: string;
  errorCode?: string;
  httpStatus?: number;
  startupFailure?: boolean;
  fallbackText?: string;
}): ErrorClass {
  if (opts.startupFailure === true) {
    return "startup_failed";
  }
  if (typeof opts.httpStatus === "number" && Number.isFinite(opts.httpStatus) && opts.httpStatus >= 400) {
    const code = Math.trunc(opts.httpStatus);
    if (code === 401) return "http_401";
    if (code === 403) return "http_403";
    if (code === 404) return "http_404";
    if (code === 408 || code === 504) return "timeout";
    if (code === 429) return "http_429";
    if (code === 400 || code === 422) return "validation";
    if (code >= 500 && code <= 599) return "http_5xx";
  }

  for (const candidate of [opts.errorType, opts.errorCode]) {
    if (!candidate) continue;
    const norm = candidate.trim().toLowerCase();
    if (norm === "auth" || norm === "authentication") return "http_401";
    const cls = classifyErrorText(candidate);
    if (cls !== "other") return cls;
  }

  return classifyErrorText(opts.fallbackText);
}
