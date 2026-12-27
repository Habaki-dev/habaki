import type { NormalizedTrace } from "../ir/trace.js";
import type {
  BloatHotspot,
  EmpiricalSecurityFinding,
  RepeatLoopReport,
  ToolObservedSummary,
  ToolReliabilityHotspot,
  WorkflowSlotReport,
} from "../ir/workflow.js";
import type { AlignedCluster } from "./cluster.js";
import { canonicalJson } from "./retries.js";
import { reportPolicy } from "./redact.js";

const HUMAN_WAIT_TOOL_RE =
  /^(?:askuserquestion|askuser|ask_user|ask_question|request_user_input|exitplanmode|enterplanmode|exit_plan_mode|enter_plan_mode)$/i;

export function isHumanWaitTool(toolKey: string): boolean {
  const leaf = toolKey.split(/(?:[:./]|__)/).pop() ?? toolKey;
  return HUMAN_WAIT_TOOL_RE.test(leaf.trim());
}

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

export function computeGlobalBloatAndTools(
  traces: NormalizedTrace[],
  catalogHints?: Map<string, string[]>,
): {
  toolsObserved: ToolObservedSummary[];
  bloatHotspots: BloatHotspot[];
  truncationCount: number;
} {
  const byTool = new Map<
    string,
    {
      callCount: number;
      errorCount: number;
      totalBytes: number;
      bytesList: number[];
      durations: number[];
      itemCounts: number[];
      truncatedCalls: number;
      startupFailureCount: number;
      errorBreakdown: Map<string, number>;
      policy: NormalizedTrace["steps"][number]["policy"];
      hints: Set<string>;
    }
  >();

  let totalCalls = 0;
  let totalBytes = 0;
  let truncationCount = 0;

  for (const trace of traces) {
    for (const step of trace.steps) {
      totalCalls++;
      totalBytes += step.outputBytes;
      if (step.ioTruncated) truncationCount++;

      let entry = byTool.get(step.canonicalToolKey);
      if (!entry) {
        entry = {
          callCount: 0,
          errorCount: 0,
          totalBytes: 0,
          bytesList: [],
          durations: [],
          itemCounts: [],
          truncatedCalls: 0,
          startupFailureCount: 0,
          errorBreakdown: new Map<string, number>(),
          policy: step.policy,
          hints: new Set<string>(),
        };
        byTool.set(step.canonicalToolKey, entry);
      }

      entry.callCount++;
      if (step.isError) {
        entry.errorCount++;
        const errLabel =
          step.errorClass && step.errorClass !== "other"
            ? step.errorClass
            : step.errorType
              ? step.errorType.toLowerCase()
              : "other";
        entry.errorBreakdown.set(errLabel, (entry.errorBreakdown.get(errLabel) ?? 0) + 1);
      }
      if (step.isStartupFailure) entry.startupFailureCount++;
      entry.totalBytes += step.outputBytes;
      entry.bytesList.push(step.outputBytes);
      if (step.durationMs !== null) entry.durations.push(step.durationMs);
      if (step.outputItemCount !== undefined) entry.itemCounts.push(step.outputItemCount);
      if (step.ioTruncated) entry.truncatedCalls++;

      if (step.cliInvocation?.allowlistedReadOnly) {
        entry.hints.add("cli:allowlisted_read_only (advisory)");
      }
      if (step.cliInvocation?.advisoryTaintSource) {
        entry.hints.add("cli:network_taint_source (advisory)");
      }
      if (isHumanWaitTool(step.canonicalToolKey)) {
        entry.hints.add("human_in_the_loop_wait (advisory)");
      }
      for (const h of catalogHints?.get(step.rawToolName) ?? []) {
        entry.hints.add(h);
      }
      if (step.canonicalToolKey !== step.rawToolName) {
        for (const h of catalogHints?.get(step.canonicalToolKey) ?? []) {
          entry.hints.add(h);
        }
      }
    }
  }

  const toolsObserved: ToolObservedSummary[] = [];
  const bloatHotspots: BloatHotspot[] = [];

  for (const [toolKey, stats] of byTool.entries()) {
    const p50Bytes = percentile(stats.bytesList, 50) ?? 0;
    const p95Bytes = percentile(stats.bytesList, 95) ?? 0;
    const sortedErrEntries = [...stats.errorBreakdown.entries()].sort(
      (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
    );
    const errorBreakdown =
      sortedErrEntries.length > 0 ? Object.fromEntries(sortedErrEntries) : undefined;
    const p95ItemCount = stats.itemCounts.length > 0 ? percentile(stats.itemCounts, 95) : undefined;
    toolsObserved.push({
      canonicalToolKey: toolKey,
      callCount: stats.callCount,
      errorCount: stats.errorCount,
      totalBytes: stats.totalBytes,
      p50Bytes,
      p95Bytes,
      p50Ms: percentile(stats.durations, 50),
      p95Ms: percentile(stats.durations, 95),
      ...(stats.truncatedCalls > 0 ? { truncatedCalls: stats.truncatedCalls } : {}),
      ...(p95ItemCount !== undefined ? { p95ItemCount } : {}),
      ...(stats.startupFailureCount > 0 ? { startupFailureCount: stats.startupFailureCount } : {}),
      ...(errorBreakdown ? { errorBreakdown } : {}),
      policy: reportPolicy(stats.policy),
      advisoryHints: [...stats.hints].sort(),
    });

    const callSharePct = totalCalls > 0 ? Math.round((stats.callCount / totalCalls) * 1000) / 10 : 0;
    const byteSharePct = totalBytes > 0 ? Math.round((stats.totalBytes / totalBytes) * 1000) / 10 : 0;
    if (byteSharePct >= 15 || stats.truncatedCalls > 0 || p95Bytes >= 16_384) {
      bloatHotspots.push({
        canonicalToolKey: toolKey,
        callSharePct,
        byteSharePct,
        p95Bytes,
        truncatedCalls: stats.truncatedCalls,
      });
    }
  }

  toolsObserved.sort((a, b) => b.callCount - a.callCount || a.canonicalToolKey.localeCompare(b.canonicalToolKey));
  bloatHotspots.sort((a, b) => b.byteSharePct - a.byteSharePct || b.p95Bytes - a.p95Bytes);

  return { toolsObserved, bloatHotspots, truncationCount };
}

/**
 * Surfaces tools with high empirical failure rates (>= 15% across >= 2 calls)
 * and/or extreme tail latency (p95 >= 10s).
 */
export function computeToolReliabilityHotspots(
  toolsObserved: ToolObservedSummary[],
): ToolReliabilityHotspot[] {
  const hotspots: ToolReliabilityHotspot[] = [];

  for (const t of toolsObserved) {
    const errorRatePct =
      t.callCount > 0 ? Math.round((t.errorCount / t.callCount) * 1000) / 10 : 0;
    const startupFailures = t.startupFailureCount ?? 0;
    const nonStartupCalls = t.callCount - startupFailures;
    const nonStartupErrors = Math.max(0, t.errorCount - startupFailures);
    const nonStartupErrPct =
      nonStartupCalls > 0 ? Math.round((nonStartupErrors / nonStartupCalls) * 1000) / 10 : 0;

    const reasons: Array<"high_error_rate" | "extreme_tail_latency" | "startup_failure"> = [];
    if (startupFailures > 0) {
      reasons.push("startup_failure");
      if (nonStartupCalls >= 2 && nonStartupErrPct >= 15) {
        reasons.push("high_error_rate");
      }
    } else if (t.callCount >= 2 && errorRatePct >= 15) {
      reasons.push("high_error_rate");
    }
    if (t.p95Ms !== null && t.p95Ms >= 10_000 && !isHumanWaitTool(t.canonicalToolKey)) {
      reasons.push("extreme_tail_latency");
    }
    if (reasons.length > 0) {
      hotspots.push({
        canonicalToolKey: t.canonicalToolKey,
        callCount: t.callCount,
        errorCount: t.errorCount,
        errorRatePct,
        p50Ms: t.p50Ms,
        p95Ms: t.p95Ms,
        ...(startupFailures > 0 ? { startupFailureCount: startupFailures } : {}),
        ...(t.errorBreakdown ? { errorBreakdown: t.errorBreakdown } : {}),
        reasons,
      });
    }
  }

  hotspots.sort((a, b) => {
    const aHasErr = a.reasons.includes("high_error_rate") ? 1 : 0;
    const bHasErr = b.reasons.includes("high_error_rate") ? 1 : 0;
    if (aHasErr !== bHasErr) return bHasErr - aHasErr;
    if (aHasErr === 1) {
      return (
        b.errorCount - a.errorCount ||
        b.errorRatePct - a.errorRatePct ||
        (b.p95Ms ?? 0) - (a.p95Ms ?? 0) ||
        b.callCount - a.callCount ||
        a.canonicalToolKey.localeCompare(b.canonicalToolKey)
      );
    }
    const aStartup = a.reasons.includes("startup_failure") ? 1 : 0;
    const bStartup = b.reasons.includes("startup_failure") ? 1 : 0;
    if (aStartup !== bStartup) return bStartup - aStartup;
    if (aStartup === 1) {
      return (
        (b.startupFailureCount ?? b.errorCount) - (a.startupFailureCount ?? a.errorCount) ||
        a.canonicalToolKey.localeCompare(b.canonicalToolKey)
      );
    }
    const aMulti = a.callCount >= 2 ? 1 : 0;
    const bMulti = b.callCount >= 2 ? 1 : 0;
    return (
      bMulti - aMulti ||
      (b.p95Ms ?? 0) - (a.p95Ms ?? 0) ||
      b.callCount - a.callCount ||
      a.canonicalToolKey.localeCompare(b.canonicalToolKey)
    );
  });
  return hotspots;
}

/**
 * Detects non-error exact-repeat loops (identical toolKey + identical canonical input called >1 time
 * without an intervening error in the same trace & scope).
 */
export function detectRepeatLoops(traces: NormalizedTrace[]): RepeatLoopReport[] {
  const toolStats = new Map<string, { maxRepeats: number; affectedTraces: Set<string> }>();

  for (const trace of traces) {
    const countsByKey = new Map<string, { toolKey: string; count: number }>();
    for (const step of trace.steps) {
      if (step.isError || step.retryOfStepIndex !== undefined) continue;
      // Use observed raw input when present, or per-trace salted `inputHash` in metadata-only mode;
      // NEVER false-flag null-input calls without `inputHash` as exact repeat loops.
      let inputSig: string | null = null;
      if (
        step.hasIoPayload !== false &&
        (step.input !== null || (step.rawInput !== null && step.rawInput !== undefined))
      ) {
        inputSig = canonicalJson(step.input ?? step.rawInput);
      } else if (step.inputHash) {
        inputSig = `hash:${step.inputHash}`;
      }
      if (inputSig === null) continue;
      const sig = `${step.agentScopeId}::${step.canonicalToolKey}::${inputSig}`;
      const entry = countsByKey.get(sig) ?? { toolKey: step.canonicalToolKey, count: 0 };
      entry.count++;
      countsByKey.set(sig, entry);
    }

    for (const { toolKey, count } of countsByKey.values()) {
      if (count <= 1) continue;
      const agg = toolStats.get(toolKey) ?? { maxRepeats: 0, affectedTraces: new Set<string>() };
      if (count > agg.maxRepeats) agg.maxRepeats = count;
      agg.affectedTraces.add(trace.traceId);
      toolStats.set(toolKey, agg);
    }
  }

  return [...toolStats.entries()]
    .map(([canonicalToolKey, s]) => ({
      canonicalToolKey,
      maxRepeatsInTrace: s.maxRepeats,
      affectedTraces: s.affectedTraces.size,
    }))
    .sort((a, b) => b.affectedTraces - a.affectedTraces || b.maxRepeatsInTrace - a.maxRepeatsInTrace);
}

/**
 * Computes longest weighted path in the slot DAG (toolCriticalPathMs),
 * LLM turn overhead, and Projected Parallelization Upside (relaxing ONLY `sideEffect === "unknown"`
 * barriers on tools with zero empirical security findings — SPEC §5.3).
 */
export function computeClusterLatency(
  cluster: AlignedCluster,
  slots: WorkflowSlotReport[],
  clusterFindings: EmpiricalSecurityFinding[],
): {
  medianTraceMs: number | null;
  toolCriticalPathMs: number | null;
  llmTurnOverheadMs: number | null;
  projectedToolCriticalPathMs: number | null;
  projectedLatencyDropPct: number | null;
  projectionMode: "parallel_dag" | "sequential_tool_floor";
  spanTimedPct: number;
} {
  const isMetadataOnly =
    cluster.nonQuarantinedTraces.length > 0 &&
    cluster.nonQuarantinedTraces.every((pt) => pt.trace.telemetryMode === "metadata_only");
  const projectionMode: "parallel_dag" | "sequential_tool_floor" = isMetadataOnly
    ? "sequential_tool_floor"
    : "parallel_dag";

  const traceDurs = cluster.nonQuarantinedTraces
    .map((pt) => pt.trace.durationMs)
    .filter((d): d is number => d !== null);
  const medianTraceMs = percentile(traceDurs, 50);

  let spanCount = 0;
  let totalTimingSamples = 0;
  for (const s of slots) {
    spanCount += s.timingCoverage.span;
    totalTimingSamples += s.timingCoverage.span + s.timingCoverage.estimate + s.timingCoverage.unknown;
  }
  const spanTimedPct =
    totalTimingSamples > 0 ? Math.round((spanCount / totalTimingSamples) * 1000) / 10 : 0;

  const hasAnySlotDuration = slots.some((s) => s.p50Ms !== null);
  if (!hasAnySlotDuration) {
    return {
      medianTraceMs,
      toolCriticalPathMs: null,
      llmTurnOverheadMs: null,
      projectedToolCriticalPathMs: null,
      projectedLatencyDropPct: null,
      projectionMode,
      spanTimedPct,
    };
  }

  const slotIndexMap = new Map<string, number>();
  slots.forEach((s, idx) => slotIndexMap.set(s.slotId, idx));

  const longestPath = (depsForSlot: (s: WorkflowSlotReport) => string[]): number => {
    const dp = new Array<number>(slots.length).fill(0);
    for (let i = 0; i < slots.length; i++) {
      const s = slots[i]!;
      let maxPred = 0;
      for (const depId of depsForSlot(s)) {
        const predIdx = slotIndexMap.get(depId);
        if (predIdx !== undefined && predIdx < i && dp[predIdx]! > maxPred) {
          maxPred = dp[predIdx]!;
        }
      }
      dp[i] = maxPred + (s.p50Ms ?? 0);
    }
    return Math.round(Math.max(0, ...dp));
  };

  // Sum of p50 tool durations across slots (sequential tool floor)
  const sumToolMs = Math.round(slots.reduce((acc, s) => acc + (s.p50Ms ?? 0), 0));

  // Enforced critical path (uses full conservative barriers in slot.dependsOnSlotIds;
  // in metadata_only mode, never drop below the sequential tool sum since I/O is absent)
  const rawCriticalPathMs = longestPath((s) => s.dependsOnSlotIds);
  const toolCriticalPathMs = isMetadataOnly
    ? Math.max(rawCriticalPathMs, sumToolMs)
    : rawCriticalPathMs;

  const llmTurnOverheadMs =
    medianTraceMs !== null ? Math.max(0, Math.round(medianTraceMs - toolCriticalPathMs)) : null;

  // Map expanded Par child IDs ("slot_4_2" -> "slot_4") to their aligned stage so
  // optional/barrier rules never serialize parallel siblings against each other.
  const alignedStageOf = (slotId: string): string => {
    const m = /^(slot_\d+)(?:_\d+)?$/.exec(slotId);
    return m ? m[1]! : slotId;
  };

  // Projected Parallelization Upside:
  // - In metadata_only mode (null I/O), we cannot prove cross-step data independence,
  //   so report the honest sequential tool floor (toolCriticalPathMs == sumToolMs).
  // - In full_io / mixed mode, relax ONLY `sideEffect === "unknown"` barriers on tools
  //   with ZERO empirical security findings (SPEC §5.3).
  let projectedToolCriticalPathMs: number;
  if (isMetadataOnly) {
    projectedToolCriticalPathMs = toolCriticalPathMs;
  } else {
    const toolsWithFindings = new Set(clusterFindings.map((f) => f.canonicalToolKey));
    const projectedDeps = (s: WorkflowSlotReport): string[] => {
      const deps = new Set<string>();
      const currStage = alignedStageOf(s.slotId);
      // Keep true data-flow dependencies (def-use + ForEach source)
      if (s.node.kind === "ForEach") deps.add(s.node.sourceSlotId);
      for (const b of s.bindings) {
        if (b.sourceSlotId) deps.add(b.sourceSlotId);
      }
      // Keep optional step ordering barrier against the immediately preceding aligned stage (never Par siblings)
      const idx = slotIndexMap.get(s.slotId) ?? 0;
      if (s.isOptional && idx > 0) {
        let prevStage: string | null = null;
        for (let pi = idx - 1; pi >= 0; pi--) {
          const st = alignedStageOf(slots[pi]!.slotId);
          if (st === currStage) continue;
          if (prevStage === null) prevStage = st;
          if (st !== prevStage) break;
          deps.add(slots[pi]!.slotId);
        }
      }

      // Keep barriers ONLY for mutating tools OR unknown tools that triggered security findings
      // (strictly across distinct aligned stages, never serializing same-turn Par siblings)
      const isHardBarrier = (slot: WorkflowSlotReport) =>
        slot.policy.sideEffect === "mutating" ||
        (slot.policy.sideEffect === "unknown" && toolsWithFindings.has(slot.canonicalToolKey));

      if (isHardBarrier(s)) {
        for (let pi = 0; pi < idx; pi++) {
          if (alignedStageOf(slots[pi]!.slotId) !== currStage) {
            deps.add(slots[pi]!.slotId);
          }
        }
      } else {
        let barrierStage: string | null = null;
        for (let pi = idx - 1; pi >= 0; pi--) {
          const pred = slots[pi]!;
          const predStage = alignedStageOf(pred.slotId);
          if (predStage === currStage) continue;
          if (barrierStage !== null && predStage !== barrierStage) break;
          if (isHardBarrier(pred)) {
            barrierStage = predStage;
            deps.add(pred.slotId);
          }
        }
      }
      return [...deps];
    };
    projectedToolCriticalPathMs = Math.min(toolCriticalPathMs, longestPath(projectedDeps));
  }

  const projectedLatencyDropPct =
    medianTraceMs && medianTraceMs > 0
      ? Math.max(0, Math.round(((medianTraceMs - projectedToolCriticalPathMs) / medianTraceMs) * 1000) / 10)
      : null;

  return {
    medianTraceMs,
    toolCriticalPathMs,
    llmTurnOverheadMs,
    projectedToolCriticalPathMs,
    projectedLatencyDropPct,
    projectionMode,
    spanTimedPct,
  };
}
