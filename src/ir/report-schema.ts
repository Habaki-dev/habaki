import { z } from "zod";
import { hasUnsafeChars } from "../safe-text.js";
import { SECURITY_FINDING_KINDS } from "./workflow.js";

/**
 * Checks a saved report before anything is rendered from it. Reports are passed between people and
 * CI jobs, and `blueprint` turns them into source code, so a file on disk is untrusted input.
 *
 * Unknown fields are kept, so a report from a newer minor version still loads.
 */
const text = z.string().refine(value => !hasUnsafeChars(value), "contains control characters or a line break.");
const count = z.number().min(0);
const measure = z.number().nullable();

const policy = z.looseObject({
  sideEffect: z.enum(["read_only", "mutating", "unknown"]),
  verified: z.boolean(),
  taintSource: z.boolean().optional(),
  trustedBindingArgs: z.array(text).optional(),
});

const loop = { slotId: text, toolKey: text };
const call = z.looseObject({ kind: z.literal("Call"), ...loop });
const microDecide = z.looseObject({
  kind: z.literal("MicroDecide"),
  slotId: text,
  reason: z.enum(["selected_from_list", "residual_llm"]),
  targetSlotId: text,
  targetArgPath: text,
});
const whilePaginate = z.looseObject({
  kind: z.literal("WhilePaginate"),
  ...loop,
  cursorArg: text,
  mode: z.enum(["cursor", "offset_page"]),
  nextCursorPath: text.optional(),
  minPages: count,
  medianPages: count,
  maxPages: count,
});
const forEach = z.looseObject({
  kind: z.literal("ForEach"),
  ...loop,
  itemArgPath: text,
  sourceSlotId: text,
  sourceArrayPath: text,
  observedParallel: z.boolean(),
  minItems: count,
  medianItems: count,
  maxItems: count,
});
const repeatedBurst = z.looseObject({
  kind: z.literal("RepeatedBurst"),
  ...loop,
  minCalls: count,
  medianCalls: count,
  maxCalls: count,
});
/** The analyzer only puts plain calls inside a parallel group. */
const par = z.looseObject({ kind: z.literal("Par"), slotId: text, children: z.array(call) });
const node = z.discriminatedUnion("kind", [call, par, whilePaginate, forEach, repeatedBurst, microDecide]);

const binding = z.looseObject({
  argPath: text,
  kind: z.enum(["constant", "run_input", "copied_output", "selected_from_list", "residual_llm"]),
  status: z.enum(["deterministic", "guarded_deterministic", "non_deterministic"]),
  counters: z.looseObject({ verified: count, skippedTruncated: count, missingStep: count, contradicted: count }),
  sourceSlotId: text.optional(),
  sourcePath: text.optional(),
  literalValue: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
  constantPlaceholder: text.optional(),
  minorityTraceRefs: z.array(text).optional(),
  trustedArgViolation: z.boolean().optional(),
});

const slot = z.looseObject({
  slotId: text,
  node,
  canonicalToolKey: text,
  supportCount: count,
  clusterSize: count,
  isOptional: z.boolean(),
  p50Ms: measure,
  p95Ms: measure,
  p50Bytes: count,
  p95Bytes: count,
  policy,
  bindings: z.array(binding),
  dependsOnSlotIds: z.array(text),
});

const finding = z.looseObject({
  kind: z.enum(SECURITY_FINDING_KINDS),
  severity: z.enum(["high", "medium", "low"]),
  canonicalToolKey: text,
  count,
  metadata: z.record(text, z.union([text, z.number(), z.boolean()])),
});

const cluster = z.looseObject({
  clusterId: text,
  clusterKind: z.enum(["compilable_workflow", "exploratory_session"]).optional(),
  clusterKindReason: text.optional(),
  canonicalSkeleton: z.array(text),
  agentScopeId: text,
  traceCount: count,
  nonQuarantinedCount: count,
  quarantinedCount: count,
  traceRefs: z.array(text),
  quarantinedTraceRefs: z.array(text),
  enforcedTier: z.enum([
    "auto_compilable_read_only", "read_fastpath_with_micro_decide", "manual_guards_required", "not_compilable",
  ]),
  tierReasons: z.array(text),
  workflow: z.array(node),
  slots: z.array(slot),
  latency: z.looseObject({
    medianTraceMs: measure,
    toolCriticalPathMs: measure,
    llmTurnOverheadMs: measure,
    projectedToolCriticalPathMs: measure,
    projectedLatencyDropPct: measure,
    projectionMode: z.enum(["parallel_dag", "sequential_tool_floor"]).optional(),
    spanTimedPct: z.number(),
  }),
  retryWaste: z.looseObject({ totalDroppedCalls: count, totalWasteMs: count, totalWasteBytes: count }),
  repeatLoops: z.array(z.looseObject({ canonicalToolKey: text, maxRepeatsInTrace: count, affectedTraces: count })),
  unfoldedNestedLoops: z.array(text),
  findings: z.array(finding),
  constantPlaceholders: z.array(z.looseObject({
    placeholder: text,
    argNames: z.array(text),
    valueType: z.enum(["string", "number", "object", "array"]),
    usageCount: count,
  })),
});

const errorBreakdown = z.record(text, count).optional();

const scanReport = z.looseObject({
  schemaVersion: z.literal(1),
  generatedAt: text,
  source: text,
  summary: z.looseObject({
    tracesScanned: count,
    tracesClosed: count,
    clustersFound: count,
    truncationCount: count,
    contextOverhead: z.looseObject({ p50ToolSchemaBytes: measure, p95ToolSchemaBytes: measure }).optional(),
    cost: z.looseObject({
      estimatedTotalUsd: measure,
      usdPerPricedSession: measure.optional(),
      pricingBasis: text.optional(),
    }).optional(),
    efficiency: z.looseObject({
      eligible: count,
      succeeded: count,
      failed: count,
      unverified: count,
      estimatedTotalUsd: measure,
      usdPerCompletion: measure,
      pricingBasis: text.optional(),
      outcomeBasis: text.optional(),
      caseValues: z.array(z.looseObject({
        tool: text,
        compared: z.array(text),
        notCompared: z.array(text),
        cases: z.array(z.looseObject({ case: text.optional(), key: text, calls: z.array(text) })),
      })).optional(),
    }).optional(),
  }),
  toolsObserved: z.array(z.looseObject({
    canonicalToolKey: text,
    callCount: count,
    errorCount: count,
    totalBytes: count,
    p50Bytes: count,
    p95Bytes: count,
    p50Ms: measure,
    p95Ms: measure,
    errorBreakdown,
    policy,
    advisoryHints: z.array(text),
  })),
  bloatHotspots: z.array(z.looseObject({
    canonicalToolKey: text, callSharePct: z.number(), byteSharePct: z.number(), p95Bytes: count, truncatedCalls: count,
  })),
  toolReliabilityHotspots: z.array(z.looseObject({
    canonicalToolKey: text,
    callCount: count,
    errorCount: count,
    errorRatePct: z.number(),
    p50Ms: measure,
    p95Ms: measure,
    errorBreakdown,
    reasons: z.array(text),
  })).optional(),
  empiricalSecurityFindings: z.array(finding),
  clusters: z.array(cluster),
});

/** Describes the first problem, or returns undefined for a valid report. Never quotes the file's text. */
export function findReportProblem(value: unknown): string | undefined {
  const result = scanReport.safeParse(value);
  if (result.success) return undefined;
  const issue = result.error.issues[0]!;
  const field = issue.path.map(part => typeof part === "number" ? `[${part}]` : `.${String(part)}`).join("").slice(1);
  const detail = issue.code === "custom" ? issue.message
    : issue.code === "invalid_type" && !fieldExists(value, issue.path) ? "is missing." : "has an unexpected value.";
  return `${/^[\w.[\]]{1,200}$/.test(field) ? field : "A field"} ${detail}`;
}

function fieldExists(value: unknown, path: PropertyKey[]): boolean {
  let current = value;
  for (const key of path) {
    if (!current || typeof current !== "object" || !Object.hasOwn(current, key)) return false;
    current = (current as Record<PropertyKey, unknown>)[key];
  }
  return true;
}
