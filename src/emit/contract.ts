import { readJsonInput } from "../messages.js";
import { writePrivateJson } from "../private-file.js";
import { resolveToolPolicy, type HabakiConfig } from "../config.js";
import {
  BehavioralContractFileSchema,
  parseContract,
  type BehavioralContractFile,
  type ConsumerOutputPathRule,
  type OutcomeRule,
  type ParallelGroupRule,
  type ToolContractSpec,
  type WorkflowContract,
  type WritePreconditionRule,
} from "../ir/contract.js";
import type { ClusterReport, ScanReport, WorkflowSlotReport } from "../ir/workflow.js";

/**
 * The analysis joins calls that one tool made in a row as `$.pages[n]` or `$.items[n]`. A contract is checked against
 * the reply of each call, which doesn't have that part.
 */
function recordedPath(producer: WorkflowSlotReport, path: string | undefined): string | undefined {
  const joined = producer.node.kind === "WhilePaginate" ? "pages" : producer.node.kind === "Call" ? undefined : "items";
  return joined ? path?.replace(new RegExp(`^\\$\\.${joined}\\[(?:\\d+|\\*)\\]`), "$") : path;
}

export interface BuildContractOptions {
  /** Emit contract for a specific clusterId (if omitted, emits contracts for all clusters in the report). */
  clusterId?: string;
  /** Headroom multiplier applied to observed p95 bytes for soft drift warnings (default: config.bloat.p95HeadroomMultiplier ?? 1.5). */
  byteHeadroomMultiplier?: number;
  /** Headroom multiplier applied to observed p95 latency for soft drift warnings (default: 1.5). */
  latencyHeadroomMultiplier?: number;
  /** Static user-defined tag selector(s) for CI trace routing (never populated from raw trace PII). */
  selectorTags?: string[];
  /** Require one acknowledged call per case. Select one cluster and either selectorTags or allTraces. */
  outcome?: OutcomeRule;
  /** Explicitly opt the entire scoped evaluation set into the outcome. */
  allTraces?: boolean;
  /** If true, fail CI on any tool not observed in the baseline cluster (default: true). */
  enforceApprovedTools?: boolean;
  /** Policy overlay. Origin restrictions are referenced without embedding private URLs. */
  config?: HabakiConfig;
  /** Additional validated write preconditions (e.g. root-input + read correlations). */
  extraWritePreconditions?: WritePreconditionRule[];
}

const MIN_SOFT_BYTE_CEILING = 1024;
const MIN_SOFT_MS_CEILING = 1000;

function isWriteOrGuardedSlot(slot: WorkflowSlotReport, config?: HabakiConfig): boolean {
  const cfgPolicy = config?.tools[slot.canonicalToolKey];
  const sideEffect = cfgPolicy?.sideEffect ?? slot.policy.sideEffect;
  const verified = cfgPolicy?.verified ?? slot.policy.verified;
  if (sideEffect === "mutating") return true;
  if (!verified && sideEffect === "unknown") return true;
  return false;
}

function isVerifiedReadSlot(slot: WorkflowSlotReport, config?: HabakiConfig): boolean {
  const cfgPolicy = config?.tools[slot.canonicalToolKey];
  const sideEffect = cfgPolicy?.sideEffect ?? slot.policy.sideEffect;
  const verified = cfgPolicy?.verified ?? slot.policy.verified;
  return verified && sideEffect === "read_only";
}

function buildWorkflowContract(
  cluster: ClusterReport,
  report: ScanReport,
  opts: BuildContractOptions,
): WorkflowContract {
  const byteHeadroom =
    opts.byteHeadroomMultiplier ?? opts.config?.bloat?.p95HeadroomMultiplier ?? 1.5;
  const latencyHeadroom = opts.latencyHeadroomMultiplier ?? 1.5;

  const slotById = new Map<string, WorkflowSlotReport>();
  for (const s of cluster.slots) {
    slotById.set(s.slotId, s);
  }

  const globalToolByKey = new Map(report.toolsObserved.map((t) => [t.canonicalToolKey, t]));
  const approvedToolsSet = new Set<string>();
  const tools: Record<string, ToolContractSpec> = {};

  // Aggregate max p95 bytes / p95 ms per canonicalToolKey across all slots in the cluster
  const maxBytesByTool = new Map<string, number>();
  const maxMsByTool = new Map<string, number>();
  const repeatCeilingByTool = new Map<string, number>();

  for (const rl of cluster.repeatLoops) {
    repeatCeilingByTool.set(
      rl.canonicalToolKey,
      Math.max(repeatCeilingByTool.get(rl.canonicalToolKey) ?? 1, rl.maxRepeatsInTrace),
    );
  }

  for (const slot of cluster.slots) {
    const tk = slot.canonicalToolKey;
    approvedToolsSet.add(tk);
    maxBytesByTool.set(tk, Math.max(maxBytesByTool.get(tk) ?? 0, slot.p95Bytes));
    if (slot.p95Ms !== null) {
      maxMsByTool.set(tk, Math.max(maxMsByTool.get(tk) ?? 0, slot.p95Ms));
    }
    const cfgPolicy = opts.config?.tools[tk];
    const trusted = new Set([...(slot.policy.trustedBindingArgs ?? []), ...(cfgPolicy?.trustedBindingArgs ?? [])]);
    const sideEffect = cfgPolicy?.sideEffect ?? slot.policy.sideEffect;
    const verified = cfgPolicy?.verified ?? slot.policy.verified;
    const safeRead = verified && sideEffect === "read_only";

    if (!tools[tk]) {
      tools[tk] = {
        canonicalToolKey: tk,
        sideEffect,
        verified,
        maxExactRepeats: repeatCeilingByTool.get(tk) ?? 1,
        maxTransientRetries: safeRead ? 2 : 0,
        softMaxBytes: null,
        softMaxMs: null,
        ...(cfgPolicy?.allowedOrigins || slot.policy.requiresAllowedOrigins || slot.policy.allowedOrigins
          ? { requiresAllowedOrigins: true } : {}),
        ...(trusted.size ? { trustedBindingArgs: [...trusted].sort() } : {}),
      };
    }
  }

  // Compute headroom-padded soft byte & latency ceilings
  for (const [tk, spec] of Object.entries(tools)) {
    const slotBytes = maxBytesByTool.get(tk) ?? 0;
    const globalBytes = globalToolByKey.get(tk)?.p95Bytes ?? 0;
    const p95Bytes = Math.max(slotBytes, globalBytes);
    if (p95Bytes > 0) {
      const computed = Math.max(MIN_SOFT_BYTE_CEILING, Math.ceil(p95Bytes * byteHeadroom));
      const hardCap = opts.config?.bloat?.maxToolBytes;
      spec.softMaxBytes = hardCap !== undefined ? Math.min(computed, hardCap) : computed;
    }

    const slotMs = maxMsByTool.get(tk);
    const globalMs = globalToolByKey.get(tk)?.p95Ms ?? undefined;
    const p95Ms = slotMs ?? globalMs;
    if (p95Ms !== undefined && p95Ms > 0) {
      spec.softMaxMs = Math.max(MIN_SOFT_MS_CEILING, Math.ceil(p95Ms * latencyHeadroom));
    }
  }

  // 1. Write-precondition invariants:
  //    tool(W) => requiredRead(R) preceded W && !R.isError (+ correlated key check when copied_output bound them)
  const writePreconditions: WritePreconditionRule[] = [];
  const seenPrecond = new Set<string>();

  for (const slot of cluster.slots) {
    if (!isWriteOrGuardedSlot(slot, opts.config)) continue;

    // (a) Direct data-flow dependencies (copied_output / selected_from_list) into this write/guarded slot
    for (const b of slot.bindings) {
      if (
        (b.kind === "copied_output" || b.kind === "selected_from_list") &&
        (b.status === "deterministic" || b.status === "guarded_deterministic") &&
        b.sourceSlotId
      ) {
        const prodSlot = slotById.get(b.sourceSlotId);
        if (!prodSlot || prodSlot.canonicalToolKey === slot.canonicalToolKey) continue;
        const correlatedArgPath = b.argPath;
        const correlatedSourcePath = recordedPath(prodSlot, b.sourcePath)?.replace(/\[\d+\]/g, "[*]");
        const dedup = `${slot.canonicalToolKey}::${prodSlot.canonicalToolKey}::${correlatedArgPath ?? ""}::${correlatedSourcePath ?? ""}`;
        if (!seenPrecond.has(dedup)) {
          seenPrecond.add(dedup);
          writePreconditions.push({
            writeTool: slot.canonicalToolKey,
            requiredReadTool: prodSlot.canonicalToolKey,
            ...(correlatedArgPath ? { correlatedArgPath } : {}),
            ...(correlatedSourcePath ? { correlatedSourcePath } : {}),
          });
        }
      }
    }

    // (b) Explicit mutating write slots ALSO require every non-optional upstream verified read in dependsOnSlotIds
    const cfgPolicy = opts.config?.tools[slot.canonicalToolKey];
    const effectiveSideEffect = cfgPolicy?.sideEffect ?? slot.policy.sideEffect;
    if (effectiveSideEffect === "mutating") {
      for (const depId of slot.dependsOnSlotIds) {
        const depSlot = slotById.get(depId);
        if (!depSlot || depSlot.isOptional) continue;
        if (depSlot.canonicalToolKey === slot.canonicalToolKey) continue;
        const depEffectiveSideEffect =
          opts.config?.tools[depSlot.canonicalToolKey]?.sideEffect ?? depSlot.policy.sideEffect;
        if (!isVerifiedReadSlot(depSlot, opts.config) && depEffectiveSideEffect === "mutating") continue;
        // Skip if we already have a stronger correlated rule for this (writeTool, requiredReadTool) pair
        const hasAnyForPair = writePreconditions.some(
          (r) =>
            r.writeTool === slot.canonicalToolKey &&
            r.requiredReadTool === depSlot.canonicalToolKey,
        );
        if (!hasAnyForPair) {
          const dedup = `${slot.canonicalToolKey}::${depSlot.canonicalToolKey}::::`;
          if (!seenPrecond.has(dedup)) {
            seenPrecond.add(dedup);
            writePreconditions.push({
              writeTool: slot.canonicalToolKey,
              requiredReadTool: depSlot.canonicalToolKey,
            });
          }
        }
      }
    }
  }

  for (const extra of opts.extraWritePreconditions ?? []) {
    const dedup = `${extra.writeTool}::${extra.requiredReadTool}::${extra.correlatedArgPath ?? ""}::${extra.correlatedSourcePath ?? ""}::${extra.correlatedRootInputPath ?? ""}`;
    if (!seenPrecond.has(dedup)) {
      seenPrecond.add(dedup);
      writePreconditions.push(extra);
    }
  }

  // 2. Consumer-referenced output JSONPaths ONLY (SPEC §6.1 item 5)
  const pathsByProducerTool = new Map<string, Set<string>>();
  const addProducerPath = (toolKey: string, jsonPath: string | undefined) => {
    if (!jsonPath || jsonPath === "$") return;
    // Only emit strictly sanitized JSONPaths (defuse.ts already passed them through the JSONPath key gate)
    const set = pathsByProducerTool.get(toolKey) ?? new Set<string>();
    // Good runs that always took the third ticket don't mean that every list has three.
    set.add(jsonPath.replace(/\[\d+\]/g, "[*]"));
    pathsByProducerTool.set(toolKey, set);
  };

  for (const slot of cluster.slots) {
    // Bindings consuming an upstream slot's output
    for (const b of slot.bindings) {
      if (
        (b.kind === "copied_output" || b.kind === "selected_from_list") &&
        (b.status === "deterministic" || b.status === "guarded_deterministic") &&
        b.sourceSlotId &&
        b.sourcePath
      ) {
        const prodSlot = slotById.get(b.sourceSlotId);
        if (prodSlot) {
          addProducerPath(prodSlot.canonicalToolKey, recordedPath(prodSlot, b.sourcePath));
        }
      }
    }
    // ForEach source array path on producer slot
    if (slot.node.kind === "ForEach") {
      const prodSlot = slotById.get(slot.node.sourceSlotId);
      if (prodSlot) {
        addProducerPath(prodSlot.canonicalToolKey, recordedPath(prodSlot, slot.node.sourceArrayPath));
      }
    }
    // WhilePaginate nextCursorPath on self (optional on final page, so do NOT require on every page)
  }

  for (const extra of opts.extraWritePreconditions ?? []) {
    if (extra.correlatedSourcePath) {
      addProducerPath(extra.requiredReadTool, extra.correlatedSourcePath);
    }
  }

  const consumerOutputPaths: ConsumerOutputPathRule[] = [...pathsByProducerTool.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([canonicalToolKey, pathSet]) => ({
      canonicalToolKey,
      requiredSuccessPaths: [...pathSet].sort(),
      emptyArrayTolerant: true,
    }));

  // 3. Parallel-order invariance groups (from Par workflow nodes)
  const parallelGroups: ParallelGroupRule[] = [];
  for (const wfNode of cluster.workflow) {
    if (wfNode.kind === "Par" && wfNode.children.length >= 2) {
      const groupTools = wfNode.children
        .map((c) => (c.kind === "Call" ? c.toolKey : null))
        .filter((t): t is string => Boolean(t));
      if (groupTools.length >= 2) {
        parallelGroups.push({
          stageId: wfNode.slotId,
          tools: [...new Set(groupTools)].sort(),
        });
      }
    }
  }

  return {
    contractId: `contract_${cluster.clusterId}`,
    clusterId: cluster.clusterId,
    agentScopeId: cluster.agentScopeId,
    canonicalSkeleton: [...cluster.canonicalSkeleton],
    selector: {
      agentScopeId: cluster.agentScopeId,
      ...(opts.selectorTags?.length ? { tagsAny: [...opts.selectorTags] } : {}),
      ...(opts.allTraces ? { allTraces: true } : {}),
    },
    hardInvariants: {
      enforceApprovedTools: opts.enforceApprovedTools ?? true,
      approvedTools: [...approvedToolsSet].sort(),
      writePreconditions,
      ...(opts.outcome ? { outcome: opts.outcome } : {}),
      consumerOutputPaths,
      failOnHighSeveritySecurity: true,
      failOnRepeatLoops: true,
      failOnUnverifiedRetry: true,
    },
    parallelGroups,
    tools,
    softDrift: {
      byteHeadroomMultiplier: byteHeadroom,
      latencyHeadroomMultiplier: latencyHeadroom,
      warnOnNewOptionalTools: true,
    },
  };
}

/**
 * Generates a strictly PII-free BehavioralContractFile (`contracts.schema.json`) from a ScanReport.
 * Contains ZERO raw trace payloads, URLs, hostnames, file paths, traceIds, or secrets.
 */
export function buildContractFileFromReport(
  report: ScanReport,
  opts: BuildContractOptions = {},
): BehavioralContractFile {
  const targetClusters = opts.clusterId
    ? report.clusters.filter((c) => c.clusterId === opts.clusterId)
    : report.clusters;

  if (targetClusters.length === 0) {
    if (opts.clusterId) {
      const available = report.clusters.map((c) => c.clusterId).join(", ") || "(none)";
      throw new Error(`Cluster "${opts.clusterId}" not found in report. Available: ${available}`);
    }
    throw new Error("Cannot generate a contract. The report contains no workflow clusters. Scan more completed traces or lower --min-runs.");
  }

  if (opts.outcome && targetClusters.length !== 1) {
    throw new Error("Select a single workflow cluster for the outcome with habaki contract <clusterId>.");
  }
  // Resolve aliases exactly as the scan did. The saved policy preserves
  // restrictions that depended on native wrapper metadata in the original traces.
  const config = opts.config;
  const tools = config && Object.fromEntries(report.toolsObserved.map(t => [
    t.canonicalToolKey, resolveToolPolicy(t.canonicalToolKey, config, undefined, t.policy),
  ]));
  const options = config && tools ? { ...opts, config: { ...config, tools } } : opts;
  const contracts = targetClusters.map((cluster) => buildWorkflowContract(cluster, report, options));
  return BehavioralContractFileSchema.parse({
    schemaVersion: !opts.outcome ? 1 : opts.extraWritePreconditions?.some(rule => rule.sameRequest || rule.inText) ? 3 : 2,
    generatedAt: new Date().toISOString(),
    contracts,
  });
}

export async function writeContractFile(
  contractFile: BehavioralContractFile,
  outPath: string,
): Promise<string> {
  const validated = BehavioralContractFileSchema.parse(contractFile);
  return writePrivateJson(outPath, validated);
}

export async function readContractFile(filePath: string): Promise<BehavioralContractFile> {
  const parsed = await readJsonInput(filePath, "workflow contract");
  return parseContract(parsed);
}
