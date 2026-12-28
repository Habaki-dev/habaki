import type { OutcomeSummary } from "./contract.js";
import type { ToolPolicyEntry } from "./trace.js";

export type WorkflowNode =
  | {
      kind: "Call";
      slotId: string;
      toolKey: string;
      supportCount: number;
      clusterSize: number;
    }
  | {
      kind: "Par";
      slotId: string;
      children: WorkflowNode[];
    }
  | {
      kind: "WhilePaginate";
      slotId: string;
      toolKey: string;
      cursorArg: string;
      mode: "cursor" | "offset_page";
      nextCursorPath?: string;
      minPages: number;
      medianPages: number;
      maxPages: number;
    }
  | {
      kind: "ForEach";
      slotId: string;
      toolKey: string;
      itemArgPath: string;
      sourceSlotId: string;
      sourceArrayPath: string;
      observedParallel: boolean;
      minItems: number;
      medianItems: number;
      maxItems: number;
    }
  | {
      kind: "RepeatedBurst";
      slotId: string;
      toolKey: string;
      minCalls: number;
      medianCalls: number;
      maxCalls: number;
    }
  | {
      kind: "MicroDecide";
      slotId: string;
      reason: "selected_from_list" | "residual_llm";
      targetSlotId: string;
      targetArgPath: string;
    };

export interface BindingCounters {
  verified: number;
  skippedTruncated: number;
  missingStep: number;
  contradicted: number;
}

export type BindingKind =
  | "constant"
  | "run_input"
  | "copied_output"
  | "selected_from_list"
  | "residual_llm";

export type BindingStatus =
  | "deterministic"
  | "guarded_deterministic"
  | "non_deterministic";

export type SafeLiteralValue = boolean | null | number | string;

export interface ArgBindingReport {
  argPath: string;
  kind: BindingKind;
  status: BindingStatus;
  counters: BindingCounters;
  sourceSlotId?: string;
  /** Sanitized JSONPath (dynamic map keys collapsed to `[*]` or `[${CONST_KEY_N}]`). */
  sourcePath?: string;
  /** Only populated when constant passed Strict Safe-Literal Allowlist. */
  literalValue?: SafeLiteralValue;
  /** Populated for parameterized non-safe constants, e.g. `${CONST_CHANNEL_1}`. */
  constantPlaceholder?: string;
  /** Sanitized minority trace refs (e.g. `trace_03`) for guarded_deterministic bindings. */
  minorityTraceRefs?: string[];
  /** True when arg is in policy.trustedBindingArgs and provenance violates trust rules. */
  trustedArgViolation?: boolean;
}

export interface WorkflowSlotReport {
  slotId: string;
  node: WorkflowNode;
  canonicalToolKey: string;
  supportCount: number;
  clusterSize: number;
  isOptional: boolean;
  p50Ms: number | null;
  p95Ms: number | null;
  p50Bytes: number;
  p95Bytes: number;
  timingCoverage: {
    span: number;
    estimate: number;
    unknown: number;
  };
  policy: ToolPolicyEntry;
  bindings: ArgBindingReport[];
  dependsOnSlotIds: string[];
}

export type ReadinessTier =
  | "auto_compilable_read_only"
  | "read_fastpath_with_micro_decide"
  | "manual_guards_required"
  | "not_compilable";

export const SECURITY_FINDING_KINDS = [
  "private_ip_or_special_url",
  "observed_multi_origin_url",
  "disallowed_origin",
  "sensitive_path_access",
  "out_of_workspace_path",
  "path_traversal",
  "non_simple_shell",
  "dangerous_shell",
  "jq_env_or_file_access",
  "secret_or_pii_flow",
  "retry_after_error_unverified",
  "trusted_arg_violation",
  "anomalous_outlier_trace",
] as const;
export type SecurityFindingKind = typeof SECURITY_FINDING_KINDS[number];

export interface EmpiricalSecurityFinding {
  kind: SecurityFindingKind;
  severity: "high" | "medium" | "low";
  canonicalToolKey: string;
  count: number;
  /** Strictly privacy-safe metadata: zero raw URLs, hostnames, paths, or secret snippets. */
  metadata: Record<string, string | number | boolean>;
  /** Set by a scan with --contract when that rule accepts such a call (--accept-call). */
  accepted?: true;
}

export interface RepeatLoopReport {
  canonicalToolKey: string;
  maxRepeatsInTrace: number;
  affectedTraces: number;
}

export interface ConstantPlaceholderEntry {
  placeholder: string;
  argNames: string[];
  valueType: "string" | "number" | "object" | "array";
  usageCount: number;
}

export interface ClusterCostSummary {
  medianTraceUsd: number | null;
  totalClusterUsd: number | null;
  projectedCompiledTraceUsd: number | null;
  projectedSavingsPer1kRunsUsd: number | null;
}

export type ClusterKind = "compilable_workflow" | "exploratory_session";

export interface ClusterReport {
  clusterId: string;
  /** Distinguishes genuine repeatable workflows from freeform coding/exploratory session patterns. */
  clusterKind?: ClusterKind;
  clusterKindReason?: string;
  canonicalSkeleton: string[];
  agentScopeId: string;
  traceCount: number;
  nonQuarantinedCount: number;
  quarantinedCount: number;
  /** Sanitized trace refs (opaque UUID/hex if allowed, otherwise `trace_NN`). */
  traceRefs: string[];
  quarantinedTraceRefs: string[];
  enforcedTier: ReadinessTier;
  tierReasons: string[];
  workflow: WorkflowNode[];
  slots: WorkflowSlotReport[];
  latency: {
    medianTraceMs: number | null;
    toolCriticalPathMs: number | null;
    llmTurnOverheadMs: number | null;
    projectedToolCriticalPathMs: number | null;
    projectedLatencyDropPct: number | null;
    projectionMode: "parallel_dag" | "sequential_tool_floor";
    spanTimedPct: number;
  };
  cost?: ClusterCostSummary;
  retryWaste: {
    totalDroppedCalls: number;
    totalWasteMs: number;
    totalWasteBytes: number;
  };
  repeatLoops: RepeatLoopReport[];
  unfoldedNestedLoops: string[];
  findings: EmpiricalSecurityFinding[];
  constantPlaceholders: ConstantPlaceholderEntry[];
}

export interface ToolObservedSummary {
  canonicalToolKey: string;
  callCount: number;
  errorCount: number;
  totalBytes: number;
  p50Bytes: number;
  p95Bytes: number;
  p50Ms: number | null;
  p95Ms: number | null;
  truncatedCalls?: number;
  p95ItemCount?: number | null;
  startupFailureCount?: number;
  errorBreakdown?: Record<string, number>;
  policy: ToolPolicyEntry;
  advisoryHints: string[];
}

export interface BloatHotspot {
  canonicalToolKey: string;
  callSharePct: number;
  byteSharePct: number;
  p95Bytes: number;
  truncatedCalls: number;
}

export interface ToolReliabilityHotspot {
  canonicalToolKey: string;
  callCount: number;
  errorCount: number;
  errorRatePct: number;
  p50Ms: number | null;
  p95Ms: number | null;
  startupFailureCount?: number;
  errorBreakdown?: Record<string, number>;
  reasons: Array<"high_error_rate" | "extreme_tail_latency" | "startup_failure">;
}

export interface BackendContextOverhead {
  backendPath: string;
  traceCount: number;
  p50ToolSchemaBytes: number | null;
  p95ToolSchemaBytes: number | null;
  p50ModelMs: number | null;
  p50ToolMs: number | null;
}

export interface ModelCostBreakdown {
  model: string;
  traceCount: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  estimatedUsd: number | null;
  rateSource: "config" | "catalog" | "builtin_list_rate" | "unpriced";
}

export interface ScanCostSummary {
  totalInputTokens: number;
  totalCachedInputTokens: number;
  totalOutputTokens: number;
  cacheHitRatePct: number | null;
  estimatedTotalUsd: number | null;
  estimatedCacheSavingsUsd: number | null;
  estimatedRetryWasteUsd: number | null;
  estimatedSchemaOverheadUsd: number | null;
  estimatedToolResultContextUsd: number | null;
  pricedTraceCount: number;
  usdPerPricedSession?: number | null;
  /** Built-in rate card version, or "custom" when private rates were used. */
  pricingBasis?: string;
  unmeteredTurns?: number;
  unpricedModels: string[];
  byModel: ModelCostBreakdown[];
}

/** What each case of a baseline sent to one tool, as parts of digests. See src/analyze/case-values.ts. */
export interface CaseValues {
  tool: string;
  /** The arguments that a later run of the same case has to repeat. */
  compared: string[];
  /** Arguments that may differ, such as free text. */
  notCompared: string[];
  cases: Array<{
    /** The name of the case without `case:`, if results may show it. In a new report also "Hidden case 2" or "Case #3". */
    case?: string;
    key: string;
    /**
     * One text for each right answer: a fingerprint for each name in `compared`, with spaces between them. "-" stands for
     * an argument that wasn't sent, "*" for one that may have any value, and "hidden" for one that wasn't recorded.
     */
    calls: string[];
  }>;
}

export interface EfficiencySummary {
  eligible: number;
  succeeded: number;
  failed: number;
  unverified: number;
  reasons?: OutcomeSummary["reasons"];
  pricedAttempts: number;
  pricedTokenPct: number | null;
  unmeteredTurns: number;
  estimatedTotalUsd: number | null;
  usdPerCompletion: number | null;
  pricingBasis?: string;
  outcomeBasis?: string;
  labeledAttempts: number;
  distinctCases: number;
  /** Attempts of each case called `t1`, `t2` and so on, sorted numerically. */
  caseCounts: [number, number][];
  /** Attempts of each case with another name that results may show, such as `case:late-order`. */
  namedCaseCounts?: [string, number][];
  /** Attempts of each case whose name could be private, without the name. */
  hiddenCaseCounts?: number[];
  /** Keep no-op branches in the reviewed suite without charging them to the outcome. */
  excludedCaseCounts?: [number, number][];
  excludedNamedCaseCounts?: [string, number][];
  excludedHiddenCaseCounts?: number[];
  caseValues?: CaseValues[];
}

export interface AgentSourceSummary {
  source: Exclude<ScanSource, "local">;
  traceCount: number;
  toolCallCount: number;
  errorCount: number;
  totalBytes: number;
  estimatedUsd: number | null;
  medianTraceMs: number | null;
}

export interface DailyActivityBucket {
  /** UTC calendar date (`YYYY-MM-DD`). */
  date: string;
  traceCount: number;
  toolCallCount: number;
  errorCount: number;
  estimatedUsd: number | null;
}

export type ScanSource =
  | "file"
  | "langfuse"
  | "local"
  | "claude_code"
  | "codex"
  | "factory_droid"
  | "antigravity"
  | "gemini_cli"
  | "opencode"
  | "cursor";

export interface ScanReport {
  schemaVersion: 1;
  generatedAt: string;
  source: ScanSource;
  summary: {
    tracesScanned: number;
    tracesClosed: number;
    tracesSkippedInFlight: number;
    telemetryMode: "full_io" | "metadata_only" | "mixed";
    clustersFound: number;
    unclusteredTraces: number;
    textOnlyTraces?: number;
    quarantinedTraces: number;
    truncationCount: number;
    contextOverhead?: {
      p50ToolSchemaBytes: number | null;
      p95ToolSchemaBytes: number | null;
      maxContextTokens: number | null;
      compactionTriggeredTraces: number;
      p50ModelMs: number | null;
      p50ToolMs: number | null;
      byBackend?: BackendContextOverhead[];
    };
    cost?: ScanCostSummary;
    efficiency?: EfficiencySummary;
    byAgentSource?: AgentSourceSummary[];
    dailyActivity?: DailyActivityBucket[];
  };
  toolsObserved: ToolObservedSummary[];
  bloatHotspots: BloatHotspot[];
  toolReliabilityHotspots: ToolReliabilityHotspot[];
  empiricalSecurityFindings: EmpiricalSecurityFinding[];
  clusters: ClusterReport[];
}
