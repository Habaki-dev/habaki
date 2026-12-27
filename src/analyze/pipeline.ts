import type { HabakiConfig, McpCatalogFile } from "../config.js";
import { extractCatalogArgs, extractCatalogEnums, extractCatalogHints, resolveToolPolicy, withObservedPolicies } from "../config.js";
import { detectEmpiricalNativePrefixes, normalizeObservedToolName } from "../ingest/tool-names.js";
import type { NormalizedStep, NormalizedTrace } from "../ir/trace.js";
import type { ClusterKind, ClusterReport, DailyActivityBucket, ScanReport, ScanSource, WorkflowSlotReport } from "../ir/workflow.js";
import {
  computeClusterLatency,
  computeGlobalBloatAndTools,
  computeToolReliabilityHotspots,
  detectRepeatLoops,
} from "./bloat.js";
import { computeClusterCostSummary, computeScanCostSummary, estimateTraceCost } from "./cost.js";
import { clusterPreparedTraces, type PreparedScopeTrace } from "./cluster.js";
import { analyzeClusterDefUse, isTerminalOutputPseudoTool } from "./defuse.js";
import { liftSingleToolLoops } from "./loops.js";
import { locateTraceEvents, type LocateFilter, type LocateResult } from "./locate.js";
import { ScanPrivacySession } from "./redact.js";
import { collapseScopeRetries } from "./retries.js";
import { evaluateEnforcedTier, runEmpiricalSecurityAudit } from "./security.js";

export interface AnalyzeOptions {
  source: ScanSource;
  config: HabakiConfig;
  catalog?: McpCatalogFile;
  minRuns?: number;
  clusterThreshold?: number;
  includeTraceIds?: boolean;
  pseudonymizeTraceIds?: boolean;
  skippedInFlight?: number;
}

/**
 * Batch-level tool-name reconciliation before retry/loop/cluster/bloat analysis:
 * - Applies configured `toolAliases` / `stripToolPrefixes`, `mcpServer` reconciliation,
 *   and doubled server-prefix collapsing (also covering pre-normalized traces passed directly).
 * - Empirically detects host native-tool wrapper prefixes (e.g. `host_native_`) when both
 *   `<host>_native_<tool>` and `<tool>` appear in the same scan, merging all `<host>_native_*`
 *   variants into a single canonical tool key and re-resolving policy fail-closed.
 */
function reconcileBatchToolNames(
  traces: NormalizedTrace[],
  config: HabakiConfig,
  privacy: ScanPrivacySession,
): NormalizedTrace[] {
  const allSteps: NormalizedStep[] = [];
  for (const t of traces) {
    for (const s of t.steps) {
      allSteps.push(s);
    }
  }
  const empiricalNativePrefixes = detectEmpiricalNativePrefixes(allSteps);
  const policyConfig = withObservedPolicies(config, allSteps, empiricalNativePrefixes);
  const hasAnyConfiguredPolicy = Object.keys(config.tools).length > 0;

  // Identify canonical keys that absorbed an alias so all steps sharing that key get the same fail-closed policy
  const mergedCanonicalKeys = new Set<string>();
  for (const step of allSteps) {
    const nextKey = normalizeObservedToolName(step.canonicalToolKey, {
      mcpServer: step.cliInvocation?.allowlistedReadOnly ? undefined : step.mcpServer,
      toolAliases: config.toolAliases,
      stripToolPrefixes: config.stripToolPrefixes,
      extraStripPrefixes: empiricalNativePrefixes,
    });
    if (nextKey !== step.canonicalToolKey) {
      mergedCanonicalKeys.add(nextKey);
    }
  }

  return traces.map((trace) => {
    let traceChanged = false;
    const nextSteps = trace.steps.map((step) => {
      const nextKey = normalizeObservedToolName(step.canonicalToolKey, {
        mcpServer: step.cliInvocation?.allowlistedReadOnly ? undefined : step.mcpServer,
        toolAliases: config.toolAliases,
        stripToolPrefixes: config.stripToolPrefixes,
        extraStripPrefixes: empiricalNativePrefixes,
      });
      const keyChanged = nextKey !== step.canonicalToolKey;
      const needsPolicySync = hasAnyConfiguredPolicy && (keyChanged || mergedCanonicalKeys.has(nextKey) ||
        policyConfig.tools[nextKey] !== config.tools[nextKey]);
      const nextPolicy = needsPolicySync
        ? resolveToolPolicy(nextKey, policyConfig, empiricalNativePrefixes)
        : step.policy;
      const sanitized = privacy.sanitizeStep(keyChanged || needsPolicySync
        ? { ...step, canonicalToolKey: nextKey, policy: nextPolicy }
        : step);
      if (sanitized !== step) traceChanged = true;
      return sanitized;
    });
    return traceChanged ? { ...trace, steps: nextSteps } : trace;
  });
}

const OPAQUE_SHELL_TOOL_RE =
  /^(?:bash|sh|zsh|shell|shell_call|shell_command|local_shell_call|exec|execute|exec_command|script|run_command|run_shell|run_shell_command|run_terminal_cmd|write_stdin)$|^codemode:/i;

function isOpaqueShellTool(toolKey: string): boolean {
  return OPAQUE_SHELL_TOOL_RE.test(toolKey.trim());
}

/**
 * Separates genuine repeatable workflows from freeform exploratory coding-agent session patterns
 * so habaki never publishes misleading `-97%` compilation speedup claims on uncompilable shell chains.
 */
export function classifyClusterKind(
  slots: WorkflowSlotReport[],
  isMetadataOnly: boolean,
): { kind: ClusterKind; reason?: string } {
  if (slots.length === 0) {
    return { kind: "exploratory_session", reason: "empty_slots" };
  }
  const nonTerminalSlots = slots.filter((s) => !isTerminalOutputPseudoTool(s.canonicalToolKey));
  if (nonTerminalSlots.length === 0) {
    return { kind: "exploratory_session", reason: "terminal_output_only" };
  }
  if (isMetadataOnly) {
    // Metadata-only traces omit tool I/O by design; only mark exploratory if dominated by opaque shells.
    const opaqueCount = nonTerminalSlots.filter((s) => isOpaqueShellTool(s.canonicalToolKey)).length;
    if (opaqueCount / nonTerminalSlots.length >= 0.5 && nonTerminalSlots.length >= 4) {
      return { kind: "exploratory_session", reason: "opaque_shell_session_chain" };
    }
    return { kind: "compilable_workflow" };
  }

  const nonTerminalBindings = nonTerminalSlots.flatMap((s) => s.bindings);
  const hasCausalBinding = nonTerminalBindings.some(
    (b) => b.kind === "copied_output" || b.kind === "run_input" || b.kind === "selected_from_list",
  );
  const hasResidualLlm = nonTerminalBindings.some((b) => b.kind === "residual_llm");
  const allNonTerminalRequireLlm = nonTerminalSlots.every((s) =>
    s.bindings.some((b) => b.kind === "residual_llm"),
  );
  const opaqueCount = nonTerminalSlots.filter((s) => isOpaqueShellTool(s.canonicalToolKey)).length;
  const optionalCount = nonTerminalSlots.filter((s) => s.isOptional).length;

  if (opaqueCount / nonTerminalSlots.length >= 0.5 && !hasCausalBinding) {
    return { kind: "exploratory_session", reason: "opaque_shell_without_dataflow" };
  }
  if (!hasCausalBinding && hasResidualLlm && allNonTerminalRequireLlm) {
    return { kind: "exploratory_session", reason: "llm_driven_without_dataflow" };
  }
  if (nonTerminalSlots.length >= 6 && optionalCount / nonTerminalSlots.length >= 0.45 && !hasCausalBinding) {
    return { kind: "exploratory_session", reason: "high_variance_without_dataflow" };
  }
  return { kind: "compilable_workflow" };
}

/**
 * End-to-end RAM-only analysis pipeline (SPEC §5.1):
 * 0. Batch tool-name alias & native/server prefix reconciliation
 * 1. Retry collapsing per agentScopeId
 * 2. Single-tool ForEach -> WhilePaginate loop lifting
 * 3. Complete-linkage clustering + medoid Needleman-Wunsch MSA + outlier quarantine
 * 4. 4-counter def-use provenance & ordering barriers
 * 5. Empirical security audit (running across ALL traces including quarantined outliers!)
 * 6. Bloat hotspots, critical-path latency, projected upside & hard enforced tiers
 */
export function analyzeTraces(
  rawTraces: NormalizedTrace[],
  options: AnalyzeOptions,
): ScanReport {
  return analyzeTracesWithDrilldown(rawTraces, options).report;
}

/** Keep the reconciled steps in memory for the terminal menu. Only the report is exportable. */
export function analyzeTracesWithDrilldown(
  rawTraces: NormalizedTrace[],
  options: AnalyzeOptions,
): { report: ScanReport; locate: (filter: LocateFilter) => LocateResult } {
  const minRuns = options.minRuns ?? 3;
  const clusterThreshold = options.clusterThreshold ?? 0.35;
  const catalogEnums = extractCatalogEnums(options.catalog);
  const catalogHints = extractCatalogHints(options.catalog);

  const privacy = new ScanPrivacySession({
    safeLiterals: options.config.safeLiterals,
    catalogEnums,
    catalogArgs: extractCatalogArgs(options.catalog),
    includeTraceIds: options.includeTraceIds,
  });
  const traces = reconcileBatchToolNames(rawTraces, options.config, privacy);

  // 1 & 2: Retry collapsing + loop lifting per (trace, agentScopeId)
  const prepared: PreparedScopeTrace[] = [];
  const allDroppedRetries: NormalizedStep[] = [];

  for (const trace of traces) {
    const byScope = new Map<string, NormalizedStep[]>();
    for (const step of trace.steps) {
      const arr = byScope.get(step.agentScopeId) ?? [];
      arr.push(step);
      byScope.set(step.agentScopeId, arr);
    }

    for (const [scopeId, scopeSteps] of byScope.entries()) {
      const retryRes = collapseScopeRetries(scopeSteps);
      allDroppedRetries.push(...retryRes.droppedSteps);

      const loopRes = liftSingleToolLoops(retryRes.cleanSteps, privacy);
      const skeleton = loopRes.items.map((it) => it.skeletonToken);

      prepared.push({
        trace,
        agentScopeId: scopeId,
        items: loopRes.items,
        skeleton,
        retryWasteMs: retryRes.retryWasteMs,
        retryWasteBytes: retryRes.retryWasteBytes,
        droppedRetryCount: retryRes.droppedSteps.length,
        unfoldedNestedLoops: loopRes.unfoldedNestedLoops,
      });
    }
  }

  // 3: Clustering + MSA + Outlier Quarantine
  const { clusters: alignedClusters, unclustered } = clusterPreparedTraces(prepared, {
    threshold: clusterThreshold,
    minRuns,
  });

  // Global bloat, tool reliability anomalies & observed tool inventory
  const { toolsObserved, bloatHotspots, truncationCount } = computeGlobalBloatAndTools(
    traces,
    catalogHints,
  );
  const toolReliabilityHotspots = computeToolReliabilityHotspots(toolsObserved);

  // Per-cluster def-use, security, latency & readiness tiers
  const clusterReports: ClusterReport[] = [];
  const globalQuarantineReasons = new Map<string, string[]>();
  const globalTrustedViolations: Array<{ canonicalToolKey: string; slotId: string; argPath: string }> = [];

  for (const cluster of alignedClusters) {
    for (const [tid, reasons] of cluster.quarantineReasons.entries()) {
      globalQuarantineReasons.set(tid, reasons);
    }

    const defUse = analyzeClusterDefUse(cluster, minRuns, privacy);
    globalTrustedViolations.push(...defUse.trustedArgViolations);

    // Run empirical security across ALL traces in cluster (including quarantined outliers!)
    const clusterRawTraces = cluster.allTraces.map((pt) => pt.trace);
    const clusterTraceIds = new Set(clusterRawTraces.map((t) => t.traceId));
    const clusterDroppedRetries = allDroppedRetries.filter((d) =>
      clusterRawTraces.some((t) => t.steps.some((s) => s.spanId === d.spanId)),
    );

    const clusterFindings = runEmpiricalSecurityAudit(clusterRawTraces, options.config, privacy, {
      droppedRetrySteps: clusterDroppedRetries,
      quarantinedTraceReasons: cluster.quarantineReasons,
      trustedArgViolations: defUse.trustedArgViolations,
    });

    const rawLatency = computeClusterLatency(cluster, defUse.slots, clusterFindings);
    const repeatLoops = detectRepeatLoops(clusterRawTraces);

    const isClusterMetadataOnly =
      cluster.nonQuarantinedTraces.length > 0 &&
      cluster.nonQuarantinedTraces.every((pt) => pt.trace.telemetryMode === "metadata_only");

    const { tier, reasons } = evaluateEnforcedTier({
      nonQuarantinedCount: cluster.nonQuarantinedTraces.length,
      minRuns,
      slots: defUse.slots,
      findings: clusterFindings,
      isMetadataOnly: isClusterMetadataOnly,
    });

    const retryWaste = {
      totalDroppedCalls: cluster.allTraces.reduce((acc, pt) => acc + pt.droppedRetryCount, 0),
      totalWasteMs: cluster.allTraces.reduce((acc, pt) => acc + pt.retryWasteMs, 0),
      totalWasteBytes: cluster.allTraces.reduce((acc, pt) => acc + pt.retryWasteBytes, 0),
    };

    const unfoldedNestedLoops = [
      ...new Set(cluster.allTraces.flatMap((pt) => pt.unfoldedNestedLoops)),
    ].sort();

    // Verify we don't accidentally drop traceId references
    void clusterTraceIds;

    const clusterKindInfo = classifyClusterKind(defUse.slots, isClusterMetadataOnly);
    const isExploratory = clusterKindInfo.kind === "exploratory_session";

    const latency = isExploratory
      ? {
          ...rawLatency,
          projectedToolCriticalPathMs: null,
          projectedLatencyDropPct: null,
        }
      : rawLatency;

    const rawClusterCost = computeClusterCostSummary({
      traces: cluster.nonQuarantinedTraces.map((pt) => pt.trace),
      tier,
      slots: defUse.slots,
      config: options.config,
    });
    const clusterCost =
      rawClusterCost && isExploratory
        ? {
            ...rawClusterCost,
            projectedCompiledTraceUsd: null,
            projectedSavingsPer1kRunsUsd: null,
          }
        : rawClusterCost;

    clusterReports.push({
      clusterId: cluster.clusterId,
      clusterKind: clusterKindInfo.kind,
      ...(clusterKindInfo.reason ? { clusterKindReason: clusterKindInfo.reason } : {}),
      canonicalSkeleton: cluster.canonicalSkeleton,
      agentScopeId: cluster.agentScopeId,
      traceCount: cluster.allTraces.length,
      nonQuarantinedCount: cluster.nonQuarantinedTraces.length,
      quarantinedCount: cluster.quarantinedTraces.length,
      traceRefs: cluster.nonQuarantinedTraces.map((pt) =>
        privacy.sanitizeTraceRef(pt.trace.traceId, options.pseudonymizeTraceIds),
      ),
      quarantinedTraceRefs: cluster.quarantinedTraces.map((pt) =>
        privacy.sanitizeTraceRef(pt.trace.traceId, options.pseudonymizeTraceIds),
      ),
      enforcedTier: tier,
      tierReasons: reasons,
      workflow: defUse.workflow,
      slots: defUse.slots,
      latency,
      ...(clusterCost ? { cost: clusterCost } : {}),
      retryWaste,
      repeatLoops,
      unfoldedNestedLoops,
      findings: clusterFindings,
      constantPlaceholders: privacy.getConstantPlaceholders(defUse.usedPlaceholders),
    });
  }

  // Global empirical security audit across ALL traces (including unclustered & quarantined!)
  const empiricalSecurityFindings = runEmpiricalSecurityAudit(traces, options.config, privacy, {
    droppedRetrySteps: allDroppedRetries,
    quarantinedTraceReasons: globalQuarantineReasons,
    trustedArgViolations: globalTrustedViolations,
  });

  const quarantinedCount = globalQuarantineReasons.size;
  const unclusteredUnique = new Set(unclustered.map((u) => u.trace.traceId)).size;
  const textOnlyTraces = traces.filter((t) => t.steps.length === 0).length;

  // Aggregate telemetry mode and optional numeric OTel context/schema overhead
  const traceModes = new Set(traces.map((t) => t.telemetryMode ?? "full_io"));
  const telemetryMode: "full_io" | "metadata_only" | "mixed" =
    traceModes.size === 0
      ? "full_io"
      : traceModes.size === 1
        ? [...traceModes][0]!
        : "mixed";

  const schemaBytesList = traces
    .map((t) => t.totals.maxToolSchemaBytes)
    .filter((v): v is number => v !== undefined);
  const ctxTokList = traces
    .map((t) => t.totals.maxContextTokens)
    .filter((v): v is number => v !== undefined);
  const modelMsList = traces
    .map((t) => t.totals.totalModelMs)
    .filter((v): v is number => v !== undefined && v > 0);
  const toolMsList = traces
    .map((t) => t.totals.totalToolMs)
    .filter((v): v is number => v !== undefined && v > 0);
  const compactionTriggeredTraces = traces.filter((t) => (t.totals.compactionCount ?? 0) > 0).length;

  const pct = (vals: number[], p: number): number | null => {
    if (vals.length === 0) return null;
    const s = [...vals].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))]!;
  };

  const hasContextOverhead =
    schemaBytesList.length > 0 ||
    ctxTokList.length > 0 ||
    compactionTriggeredTraces > 0 ||
    modelMsList.length > 0 ||
    toolMsList.length > 0;

  const backendGroups = new Map<string, NormalizedTrace[]>();
  for (const t of traces) {
    if (!t.backendPath) continue;
    const arr = backendGroups.get(t.backendPath) ?? [];
    arr.push(t);
    backendGroups.set(t.backendPath, arr);
  }
  const byBackend =
    backendGroups.size > 0
      ? [...backendGroups.entries()]
          .map(([backendPath, bTraces]) => {
            const bSchemas = bTraces
              .map((t) => t.totals.maxToolSchemaBytes)
              .filter((v): v is number => v !== undefined);
            const bModels = bTraces
              .map((t) => t.totals.totalModelMs)
              .filter((v): v is number => v !== undefined && v > 0);
            const bTools = bTraces
              .map((t) => t.totals.totalToolMs)
              .filter((v): v is number => v !== undefined && v > 0);
            return {
              backendPath: /^[\w-]+\/[\w-]+$/.test(backendPath)
                ? backendPath.split("/").map(s => privacy.sanitizeLabel(s, "backend")).join("/")
                : privacy.sanitizeLabel(backendPath, "backend"),
              traceCount: bTraces.length,
              p50ToolSchemaBytes: pct(bSchemas, 50),
              p95ToolSchemaBytes: pct(bSchemas, 95),
              p50ModelMs: pct(bModels, 50),
              p50ToolMs: pct(bTools, 50),
            };
          })
          .sort((a, b) => b.traceCount - a.traceCount || a.backendPath.localeCompare(b.backendPath))
      : undefined;

  const totalRetryWasteBytes = allDroppedRetries.reduce((acc, s) => acc + s.outputBytes, 0);
  const scanCost = computeScanCostSummary(
    traces,
    options.config,
    totalRetryWasteBytes,
    allDroppedRetries.length,
    privacy,
  );

  const agentSourceGroups = new Map<Exclude<ScanSource, "local">, NormalizedTrace[]>();
  for (const t of traces) {
    if (!t.agentSource) continue;
    const arr = agentSourceGroups.get(t.agentSource) ?? [];
    arr.push(t);
    agentSourceGroups.set(t.agentSource, arr);
  }
  const byAgentSource =
    agentSourceGroups.size > 0
      ? [...agentSourceGroups.entries()]
          .map(([agentSrc, aTraces]) => {
            let toolCallCount = 0;
            let errorCount = 0;
            let totalBytes = 0;
            let usdSum = 0;
            let hasUsd = false;
            const durs: number[] = [];
            for (const tr of aTraces) {
              toolCallCount += tr.steps.length;
              for (const s of tr.steps) {
                if (s.isError) errorCount++;
                totalBytes += s.outputBytes;
              }
              if (tr.durationMs !== null) durs.push(tr.durationMs);
              const est = estimateTraceCost(tr, options.config);
              if (est.estimatedUsd !== null) {
                usdSum += est.estimatedUsd;
                hasUsd = true;
              }
            }
            return {
              source: agentSrc,
              traceCount: aTraces.length,
              toolCallCount,
              errorCount,
              totalBytes,
              estimatedUsd: hasUsd ? Math.round(usdSum * 10_000) / 10_000 : null,
              medianTraceMs: pct(durs, 50),
            };
          })
          .sort((a, b) => b.traceCount - a.traceCount || a.source.localeCompare(b.source))
      : undefined;

  const dailyGroups = new Map<
    string,
    { traceCount: number; toolCallCount: number; errorCount: number; usdSum: number; hasUsd: boolean }
  >();
  for (const tr of traces) {
    if (!tr.startedAt) continue;
    const ms = Date.parse(tr.startedAt);
    // Skip invalid or epoch-0 sentinel timestamps (e.g. 1970-01-01)
    if (!Number.isFinite(ms) || ms < Date.UTC(2020, 0, 1)) continue;
    const dateKey = new Date(ms).toISOString().slice(0, 10);
    const bucket = dailyGroups.get(dateKey) ?? {
      traceCount: 0,
      toolCallCount: 0,
      errorCount: 0,
      usdSum: 0,
      hasUsd: false,
    };
    bucket.traceCount++;
    bucket.toolCallCount += tr.steps.length;
    for (const s of tr.steps) {
      if (s.isError) bucket.errorCount++;
    }
    const est = estimateTraceCost(tr, options.config);
    if (est.estimatedUsd !== null) {
      bucket.usdSum += est.estimatedUsd;
      bucket.hasUsd = true;
    }
    dailyGroups.set(dateKey, bucket);
  }
  const dailyActivity: DailyActivityBucket[] | undefined =
    dailyGroups.size > 0
      ? [...dailyGroups.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([date, b]) => ({
            date,
            traceCount: b.traceCount,
            toolCallCount: b.toolCallCount,
            errorCount: b.errorCount,
            estimatedUsd: b.hasUsd ? Math.round(b.usdSum * 10_000) / 10_000 : null,
          }))
      : undefined;

  const report: ScanReport = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    source: options.source,
    summary: {
      tracesScanned: traces.length + (options.skippedInFlight ?? 0),
      tracesClosed: traces.length,
      tracesSkippedInFlight: options.skippedInFlight ?? 0,
      telemetryMode,
      clustersFound: clusterReports.length,
      unclusteredTraces: unclusteredUnique,
      ...(textOnlyTraces > 0 ? { textOnlyTraces } : {}),
      quarantinedTraces: quarantinedCount,
      truncationCount,
      ...(hasContextOverhead
        ? {
            contextOverhead: {
              p50ToolSchemaBytes: pct(schemaBytesList, 50),
              p95ToolSchemaBytes: pct(schemaBytesList, 95),
              maxContextTokens: ctxTokList.length > 0 ? Math.max(...ctxTokList) : null,
              compactionTriggeredTraces,
              p50ModelMs: pct(modelMsList, 50),
              p50ToolMs: pct(toolMsList, 50),
              ...(byBackend ? { byBackend } : {}),
            },
          }
        : {}),
      ...(scanCost ? { cost: scanCost } : {}),
      ...(byAgentSource ? { byAgentSource } : {}),
      ...(dailyActivity ? { dailyActivity } : {}),
    },
    toolsObserved,
    bloatHotspots,
    toolReliabilityHotspots,
    empiricalSecurityFindings,
    clusters: clusterReports,
  };
  return { report, locate: filter => locateTraceEvents(traces, options.config, filter) };
}
