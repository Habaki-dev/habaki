import type { NormalizedStep, NormalizedTrace } from "../ir/trace.js";
import type {
  ArgBindingReport,
  BindingCounters,
  BindingKind,
  BindingStatus,
  WorkflowNode,
  WorkflowSlotReport,
} from "../ir/workflow.js";
import type { AlignedCluster } from "./cluster.js";
import { KeyShape } from "./key-shape.js";
import { flattenObjectLeaves, type LiftedItem } from "./loops.js";
import { reportPolicy, type ScanPrivacySession } from "./redact.js";
import { canonicalJson } from "./retries.js";

export interface DefUseClusterResult {
  workflow: WorkflowNode[];
  slots: WorkflowSlotReport[];
  trustedArgViolations: Array<{ canonicalToolKey: string; slotId: string; argPath: string }>;
  usedPlaceholders: Set<string>;
}

function getRepresentativeStep(item: LiftedItem): NormalizedStep | null {
  if (item.kind === "Call") return item.step;
  if (item.kind === "ForEach" || item.kind === "WhilePaginate" || item.kind === "RepeatedBurst") {
    return item.steps[0] ?? null;
  }
  if (item.kind === "Par") {
    for (const c of item.children) {
      const rep = getRepresentativeStep(c);
      if (rep) return rep;
    }
  }
  return null;
}

function getItemSteps(item: LiftedItem): NormalizedStep[] {
  if (item.kind === "Call") return [item.step];
  if (item.kind === "Par") return item.children.flatMap(getItemSteps);
  return item.steps;
}

/** Which keys in these recorded values are field names. Errors have their own shape, so skip them. */
function observeShape(
  instances: Array<{ trace: NormalizedTrace; item: LiftedItem | null }>,
  side: "input" | "output",
): KeyShape {
  const shape = new KeyShape();
  for (const { trace, item } of instances) {
    for (const step of item ? getItemSteps(item) : []) {
      if (!step.isError && !step.responsePairingAmbiguous) shape.observe(trace.traceId, step[side]);
    }
  }
  return shape;
}

/** Field names a person has already typed into the policy for this tool. */
function declaredFields(step: NormalizedStep | null): { toolKey?: string; fields?: string[] } {
  return { toolKey: step?.canonicalToolKey, fields: step?.policy.trustedBindingArgs };
}

/** Loops over CLI commands use the parser's own labels (`arg0`, `flag:--repo`), never trace text. */
function loopArgPath(
  argKey: string,
  parserLabel: string,
  step: NormalizedStep | null,
  shape: KeyShape,
  privacy: ScanPrivacySession,
): string {
  if (step?.cliInvocation && Object.hasOwn(step.cliInvocation.extractedArgs, argKey)) return parserLabel;
  return privacy.sanitizeObservedPath([argKey], shape, declaredFields(step)).replace(/^\$\.?/, "");
}

function getItemOutputForDefUse(item: LiftedItem): {
  value: unknown;
  /** Path segments that habaki added around the recorded outputs, such as `pages[0]`. */
  wrapperDepth: number;
  truncated: boolean;
  ambiguous: boolean;
} {
  if (item.kind === "Call") {
    return {
      value: item.step.output,
      wrapperDepth: 0,
      truncated: item.step.ioTruncated,
      ambiguous: item.step.responsePairingAmbiguous,
    };
  }
  if (item.kind === "WhilePaginate") {
    return {
      value: item.mergedPagesOutput,
      wrapperDepth: 2,
      truncated: item.steps.some((s) => s.ioTruncated),
      ambiguous: item.steps.some((s) => s.responsePairingAmbiguous),
    };
  }
  if (item.kind === "ForEach" || item.kind === "RepeatedBurst") {
    return {
      value: { items: item.steps.map((s) => s.output) },
      wrapperDepth: 2,
      truncated: item.steps.some((s) => s.ioTruncated),
      ambiguous: item.steps.some((s) => s.responsePairingAmbiguous),
    };
  }
  return { value: null, wrapperDepth: 0, truncated: false, ambiguous: false };
}

const TERMINAL_OUTPUT_PSEUDO_TOOLS = new Set([
  "structuredoutput",
  "structured_output",
  "attemptcompletion",
  "attempt_completion",
  "final_answer",
  "finalanswer",
  "return_result",
  "submit_final_answer",
]);

export function isTerminalOutputPseudoTool(canonicalToolKey: string): boolean {
  const norm = canonicalToolKey.trim().toLowerCase();
  if (TERMINAL_OUTPUT_PSEUDO_TOOLS.has(norm)) return true;
  const tail = norm.split(/[.:/]|__/).pop() ?? norm;
  return TERMINAL_OUTPUT_PSEUDO_TOOLS.has(tail);
}

function extractConsumerArgLeaves(step: NormalizedStep, shape: KeyShape, privacy: ScanPrivacySession): Array<{ argPath: string; value: unknown; isAllowlistedCliFlag: boolean }> {
  const out: Array<{ argPath: string; value: unknown; isAllowlistedCliFlag: boolean }> = [];
  // Terminal output pseudo-tools (e.g. Claude `StructuredOutput`) carry the model's final answer
  // payload, not external tool inputs; skip mining them to avoid bogus `${CONST_*}` placeholders.
  if (isTerminalOutputPseudoTool(step.canonicalToolKey)) {
    return out;
  }
  if (step.cliInvocation && step.cliInvocation.allowlistedReadOnly) {
    for (const [k, v] of Object.entries(step.cliInvocation.extractedArgs)) {
      out.push({ argPath: k, value: v, isAllowlistedCliFlag: false });
    }
    return out;
  }
  if (!step.input) return out;
  const leaves = flattenObjectLeaves(step.input, [], 6);
  for (const leaf of leaves) {
    if (leaf.pathSegments.length === 0) continue;
    const argPath = privacy.sanitizeObservedPath(leaf.pathSegments, shape, declaredFields(step)).replace(/^\$\.?/, "");
    out.push({ argPath, value: leaf.value, isAllowlistedCliFlag: false });
  }
  return out;
}

function leafKeyName(path: string): string {
  const parts = path.split(/[.:[\]]/).filter(Boolean);
  return (parts[parts.length - 1] ?? "").toLowerCase();
}

function isLowEntropyScalar(val: unknown): boolean {
  return val === null || typeof val === "boolean" || val === "";
}

function matchScalarValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (
    (typeof a === "number" && typeof b === "string" && String(a) === b) ||
    (typeof a === "string" && typeof b === "number" && a === String(b))
  ) {
    return true;
  }
  return false;
}

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

interface ProducerMatches {
  /** Paths that name every key. */
  concretePaths: string[];
  listPaths: Array<{ listPath: string; index: number; hiddenKey?: boolean }>;
}

/** Long enough that finding it under some unnamed key is unlikely to be a coincidence. */
function isDistinctive(value: unknown): boolean {
  return (typeof value === "string" || typeof value === "number") && String(value).length >= 4;
}

/**
 * Finds all matching concrete paths in `producerOutput` for `targetVal`,
 * plus wildcard list-selection paths (`items[*].field`) when array index varies.
 *
 * A path through a hidden key (`accounts[*].id`) stands for every key of that object, so it is a
 * selection too. Dropping it instead would lose the rule that ties a write to its lookup.
 */
function findProducerMatches(
  producerOutput: unknown,
  targetVal: unknown,
  consumerArgPath: string,
  shape: KeyShape,
  privacy: ScanPrivacySession,
  wrapperDepth = 0,
): ProducerMatches {
  const concretePaths: string[] = [];
  const listPaths: ProducerMatches["listPaths"] = [];
  if (targetVal === undefined) return { concretePaths, listPaths };

  const consumerKey = leafKeyName(consumerArgPath);
  const lowEntropy = isLowEntropyScalar(targetVal);

  // Plain string rootInput -> path "$"
  if (typeof producerOutput === "string") {
    if (matchScalarValue(producerOutput, targetVal) && (!lowEntropy || producerOutput.length >= 4)) {
      concretePaths.push("$");
    }
    return { concretePaths, listPaths };
  }

  const toPath = (segments: string[]): string => {
    const wrapper = segments.slice(0, wrapperDepth);
    const recorded = privacy.sanitizeObservedPath(segments.slice(wrapperDepth), shape);
    return privacy.sanitizeJsonPath(wrapper) + recorded.slice(1);
  };
  const leaves = flattenObjectLeaves(producerOutput, [], 6);
  for (const leaf of leaves) {
    if (!matchScalarValue(leaf.value, targetVal)) continue;
    const prodKey = leaf.pathSegments.length > 0 ? leafKeyName(leaf.pathSegments[leaf.pathSegments.length - 1]!) : "";
    if (lowEntropy && prodKey !== consumerKey) continue;
    const path = toPath(leaf.pathSegments);
    const hiddenKey = path.includes("[*]");
    if (hiddenKey && !isDistinctive(targetVal)) continue;

    // Check if path traverses an array index `[k]`
    const arrIdxPos = leaf.pathSegments.findIndex((seg) => /^\[\d+\]$/.test(seg));
    if (arrIdxPos !== -1) {
      const idxNum = Number(leaf.pathSegments[arrIdxPos]!.slice(1, -1));
      const wildcardSegs = leaf.pathSegments.map((seg, i) => (i === arrIdxPos ? "[*]" : seg));
      listPaths.push({
        listPath: toPath(wildcardSegs),
        index: idxNum,
      });
    }
    if (hiddenKey) listPaths.push({ listPath: path, index: 0, hiddenKey });
    else concretePaths.push(path);
  }

  return {
    concretePaths: [...new Set(concretePaths)],
    listPaths,
  };
}

function evaluate4CounterStatus(
  counters: BindingCounters,
  minRuns: number,
): BindingStatus {
  const { verified, skippedTruncated, missingStep, contradicted } = counters;
  if (
    missingStep === 0 &&
    contradicted === 0 &&
    verified >= minRuns &&
    verified + skippedTruncated > 0 &&
    verified / (verified + skippedTruncated) >= 0.8
  ) {
    return "deterministic";
  }
  if (
    (missingStep > 0 || contradicted > 0) &&
    verified >= minRuns &&
    verified + skippedTruncated + contradicted > 0 &&
    verified / (verified + skippedTruncated + contradicted) >= 0.8
  ) {
    return "guarded_deterministic";
  }
  return "non_deterministic";
}

interface ProducerSource {
  slotId: string;
  alignedIdx: number;
  taintSource: boolean;
  isBarrier: boolean;
  outputShape: KeyShape;
  getOutputForTrace: (traceIndex: number) => {
    present: boolean;
    value: unknown;
    wrapperDepth: number;
    truncated: boolean;
    ambiguous: boolean;
  };
}

interface AlignedParChild {
  slotId: string;
  toolKey: string;
  canonicalToken: string;
  instancesByTrace: Array<{ trace: NormalizedTrace; traceIndex: number; item: LiftedItem | null }>;
  supportCount: number;
}

function alignParSlotChildren(
  slot: AlignedCluster["slots"][number],
): AlignedParChild[] {
  const baseKey = (tok: string) => (tok.endsWith("+") ? tok.slice(0, -1) : tok);
  const perTraceKeyed = slot.instances.map((inst) => {
    const map = new Map<string, LiftedItem>();
    if (!inst.item) return map;
    const rawChildren: LiftedItem[] = inst.item.kind === "Par" ? inst.item.children : [inst.item];
    const occByTool = new Map<string, number>();
    for (const ch of rawChildren) {
      const tk = baseKey(ch.skeletonToken);
      const occ = occByTool.get(tk) ?? 0;
      occByTool.set(tk, occ + 1);
      map.set(`${tk}#${occ}`, ch);
    }
    return map;
  });

  const keySet = new Map<string, { toolKey: string; occ: number }>();
  for (const m of perTraceKeyed) {
    for (const k of m.keys()) {
      if (!keySet.has(k)) {
        const sep = k.lastIndexOf("#");
        keySet.set(k, { toolKey: k.slice(0, sep), occ: Number(k.slice(sep + 1)) });
      }
    }
  }

  const ordered = [...keySet.entries()].sort(([, a], [, b]) => {
    if (a.toolKey !== b.toolKey) return a.toolKey < b.toolKey ? -1 : 1;
    return a.occ - b.occ;
  });

  return ordered.map(([key, meta], ci) => {
    const instancesByTrace = slot.instances.map((inst, ti) => ({
      trace: inst.trace,
      traceIndex: inst.traceIndex,
      item: perTraceKeyed[ti]!.get(key) ?? null,
    }));
    const supportCount = instancesByTrace.filter((x) => x.item !== null).length;
    return {
      slotId: `${slot.slotId}_${ci + 1}`,
      toolKey: meta.toolKey,
      canonicalToken: meta.toolKey,
      instancesByTrace,
      supportCount,
    };
  });
}

export function analyzeClusterDefUse(
  cluster: AlignedCluster,
  minRuns: number,
  privacy: ScanPrivacySession,
): DefUseClusterResult {
  const traces = cluster.nonQuarantinedTraces;
  const clusterSize = traces.length;
  const slotReports: WorkflowSlotReport[] = [];
  const workflowNodes: WorkflowNode[] = [];
  const trustedArgViolations: Array<{ canonicalToolKey: string; slotId: string; argPath: string }> = [];
  const usedPlaceholders = new Set<string>();

  // Pre-align any Par slots by tool key so both stepIndex->slotId mapping and slot reports share one canonical child layout
  const alignedParBySlotId = new Map<string, AlignedParChild[]>();
  for (const s of cluster.slots) {
    if (s.instances.some((inst) => inst.item?.kind === "Par")) {
      alignedParBySlotId.set(s.slotId, alignParSlotChildren(s));
    }
  }

  // Helper to resolve original stepIndex -> slotId for ForEach sourceSlotId linkage
  const stepIndexToSlotByTrace = new Map<string, Map<number, string>>();
  const recordItemStepIndices = (traceId: string, item: LiftedItem, slotId: string) => {
    let m = stepIndexToSlotByTrace.get(traceId);
    if (!m) {
      m = new Map<number, string>();
      stepIndexToSlotByTrace.set(traceId, m);
    }
    if (item.kind === "Call") m.set(item.step.stepIndex, slotId);
    else if (
      item.kind === "ForEach" ||
      item.kind === "WhilePaginate" ||
      item.kind === "RepeatedBurst"
    ) {
      for (const st of item.steps) m.set(st.stepIndex, slotId);
    }
  };
  for (const s of cluster.slots) {
    const parChildren = alignedParBySlotId.get(s.slotId);
    if (parChildren) {
      for (const ch of parChildren) {
        for (const inst of ch.instancesByTrace) {
          if (inst.item) recordItemStepIndices(inst.trace.traceId, inst.item, ch.slotId);
        }
      }
      continue;
    }
    for (const inst of s.instances) {
      if (inst.item) recordItemStepIndices(inst.trace.traceId, inst.item, s.slotId);
    }
  }

  const isMetadataOnlyCluster =
    cluster.nonQuarantinedTraces.length > 0 &&
    cluster.nonQuarantinedTraces.every((pt) => pt.trace.telemetryMode === "metadata_only");

  const rootInputShape = new KeyShape();
  for (const { trace } of traces) rootInputShape.observe(trace.traceId, trace.rootInput);

  const priorProducers: ProducerSource[] = [];
  const emittedSlotIdsByAlignedIdx: string[][] = [];

  const analyzeSingleSlotUnit = (params: {
    alignedIdx: number;
    slotId: string;
    node: WorkflowNode;
    canonicalToken: string;
    supportCount: number;
    isOptional: boolean;
    instancesByTrace: Array<{ trace: NormalizedTrace; traceIndex: number; item: LiftedItem | null }>;
    baseDependsOn?: Iterable<string>;
  }): { report: WorkflowSlotReport; producer: ProducerSource } => {
    const {
      alignedIdx,
      slotId,
      node,
      canonicalToken,
      supportCount,
      isOptional,
      instancesByTrace,
      baseDependsOn,
    } = params;
    const presentInstances = instancesByTrace.filter((inst) => inst.item !== null);
    const repItem = presentInstances[0]?.item;
    const repStep = repItem ? getRepresentativeStep(repItem) : null;
    const canonicalToolKey =
      repStep?.canonicalToolKey ??
      (canonicalToken.endsWith("+") ? canonicalToken.slice(0, -1) : canonicalToken);
    const policy = repStep?.policy ?? { sideEffect: "unknown", verified: false };
    const dependsOn = new Set<string>(baseDependsOn ?? []);

    // Timing & byte metrics for this slot
    const durations: number[] = [];
    const bytesList: number[] = [];
    const timingCoverage = { span: 0, estimate: 0, unknown: 0 };

    for (const inst of presentInstances) {
      const item = inst.item!;
      const stepList =
        item.kind === "Call"
          ? [item.step]
          : item.kind === "ForEach" || item.kind === "WhilePaginate" || item.kind === "RepeatedBurst"
            ? item.steps
            : item.children.flatMap((c) => (c.kind === "Call" ? [c.step] : []));
      let slotDur = 0;
      let anyDur = false;
      let slotBytes = 0;
      for (const st of stepList) {
        slotBytes += st.outputBytes;
        if (st.timingSource === "span") timingCoverage.span++;
        else if (st.timingSource === "turn_gap_estimate") timingCoverage.estimate++;
        else timingCoverage.unknown++;
        if (st.durationMs !== null) {
          anyDur = true;
          slotDur =
            item.kind === "Par" ||
            (item.kind === "ForEach" && item.observedParallel) ||
            (item.kind === "RepeatedBurst" && item.observedParallel === true)
              ? Math.max(slotDur, st.durationMs)
              : slotDur + st.durationMs;
        }
      }
      if (anyDur) durations.push(slotDur);
      bytesList.push(slotBytes);
    }

    // Collect consumer arg paths across non-error, non-ambiguous instances
    const validExecutions = presentInstances
      .map((inst) => ({ inst, step: inst.item ? getRepresentativeStep(inst.item) : null }))
      .filter(
        (x): x is { inst: (typeof presentInstances)[number]; step: NormalizedStep } =>
          x.step !== null && !x.step.isError && !x.step.responsePairingAmbiguous,
      );

    const inputShape = observeShape(presentInstances, "input");
    const allArgPaths = new Set<string>();
    const perExecArgs = new Map<string, Map<string, unknown>>();
    for (const { inst, step } of validExecutions) {
      const m = new Map<string, unknown>();
      for (const leaf of extractConsumerArgLeaves(step, inputShape, privacy)) {
        // Skip the iterator argument of ForEach (already bound by the enclosing loop)
        if (node.kind === "ForEach" && leaf.argPath === node.itemArgPath) continue;
        // Skip the cursor argument of WhilePaginate (bound by pagination state)
        if (node.kind === "WhilePaginate" && leaf.argPath === node.cursorArg) continue;
        allArgPaths.add(leaf.argPath);
        m.set(leaf.argPath, leaf.value);
      }
      perExecArgs.set(inst.trace.traceId, m);
    }

    const upstreamProducers = priorProducers.filter((p) => p.alignedIdx < alignedIdx);
    const bindings: ArgBindingReport[] = [];

    for (const argPath of [...allArgPaths].sort()) {
      const observedValues: Array<{ trace: NormalizedTrace; traceIndex: number; value: unknown }> = [];
      for (const { inst } of validExecutions) {
        const m = perExecArgs.get(inst.trace.traceId);
        if (m && m.has(argPath)) {
          observedValues.push({
            trace: inst.trace,
            traceIndex: inst.traceIndex,
            value: m.get(argPath),
          });
        }
      }

      const distinctSerialized = new Set(observedValues.map((ov) => canonicalJson(ov.value)));
      const binding = resolveArgBinding(
        upstreamProducers,
        argPath,
        canonicalToolKey,
        observedValues,
        distinctSerialized.size,
        minRuns,
        rootInputShape,
        privacy,
      );

      // Record causal dependency edge if producer slot matched
      if (binding.sourceSlotId) {
        dependsOn.add(binding.sourceSlotId);
      }
      if (binding.constantPlaceholder) {
        usedPlaceholders.add(binding.constantPlaceholder);
      }

      // Check policy.trustedBindingArgs (SPEC §5.3):
      // Must bind ONLY to run_input or explicitly allowlisted constant (safe literal)
      const isTrustedArg =
        policy.trustedBindingArgs?.some(
          (ta) => ta === argPath || leafKeyName(argPath) === ta.toLowerCase(),
        ) ?? false;
      if (isTrustedArg) {
        const trustedOk =
          binding.status === "deterministic" &&
          (binding.kind === "run_input" ||
            (binding.kind === "constant" && binding.literalValue !== undefined));
        if (!trustedOk) {
          binding.trustedArgViolation = true;
          trustedArgViolations.push({ canonicalToolKey, slotId, argPath });
        }
      }

      bindings.push(binding);

      if (binding.kind === "selected_from_list" || binding.kind === "residual_llm") {
        workflowNodes.push({
          kind: "MicroDecide",
          slotId: `decide_${slotId}_${argPath.replace(/[^a-zA-Z0-9_]/g, "_")}`,
          reason: binding.kind === "selected_from_list" ? "selected_from_list" : "residual_llm",
          targetSlotId: slotId,
          targetArgPath: argPath,
        });
      }
    }

    // Conservative Ordering Barriers (SPEC §5.2):
    const prevAlignedSlotIds = alignedIdx > 0 ? (emittedSlotIdsByAlignedIdx[alignedIdx - 1] ?? []) : [];
    // 0. Metadata-only barrier: without I/O payloads we cannot prove steps are data-independent
    if (isMetadataOnlyCluster && prevAlignedSlotIds.length > 0) {
      for (const id of prevAlignedSlotIds) dependsOn.add(id);
    }
    // 1. Optional step (<100%) stays ordered after all preceding steps (never hoisted)
    if (isOptional && prevAlignedSlotIds.length > 0) {
      for (const id of prevAlignedSlotIds) dependsOn.add(id);
    }
    // 2. Write / unverified barrier: never reorder across a non-verified-read_only step
    for (let pi = alignedIdx - 1; pi >= 0; pi--) {
      const barriersAtPi = upstreamProducers.filter((p) => p.alignedIdx === pi && p.isBarrier);
      if (barriersAtPi.length > 0) {
        for (const bp of barriersAtPi) dependsOn.add(bp.slotId);
        break;
      }
    }
    const currIsBarrier = !policy.verified || policy.sideEffect !== "read_only";
    if (currIsBarrier && alignedIdx > 0) {
      for (const up of upstreamProducers) {
        dependsOn.add(up.slotId);
      }
    }

    const report: WorkflowSlotReport = {
      slotId,
      node,
      canonicalToolKey,
      supportCount,
      clusterSize,
      isOptional,
      p50Ms: percentile(durations, 50),
      p95Ms: percentile(durations, 95),
      p50Bytes: percentile(bytesList, 50) ?? 0,
      p95Bytes: percentile(bytesList, 95) ?? 0,
      timingCoverage,
      policy: reportPolicy(policy),
      bindings,
      dependsOnSlotIds: [...dependsOn].sort(),
    };

    const producer: ProducerSource = {
      slotId,
      alignedIdx,
      taintSource: Boolean(policy.taintSource),
      isBarrier: currIsBarrier,
      outputShape: observeShape(presentInstances, "output"),
      getOutputForTrace: (traceIndex: number) => {
        const inst = instancesByTrace[traceIndex];
        if (!inst?.item) {
          return { present: false, value: null, wrapperDepth: 0, truncated: false, ambiguous: false };
        }
        const out = getItemOutputForDefUse(inst.item);
        return { present: true, ...out };
      },
    };

    return { report, producer };
  };

  for (let slotIdx = 0; slotIdx < cluster.slots.length; slotIdx++) {
    const slot = cluster.slots[slotIdx]!;
    const presentInstances = slot.instances.filter((inst) => inst.item !== null);
    const supportCount = presentInstances.length;
    const isOptional = supportCount < clusterSize;

    // Build WorkflowNode for this slot (handling 1-vs-N unification!)
    const whileItems = presentInstances
      .map((i) => i.item)
      .filter((it): it is Extract<LiftedItem, { kind: "WhilePaginate" }> => it?.kind === "WhilePaginate");
    const forEachItems = presentInstances
      .map((i) => i.item)
      .filter((it): it is Extract<LiftedItem, { kind: "ForEach" }> => it?.kind === "ForEach");
    const parItems = presentInstances
      .map((i) => i.item)
      .filter((it): it is Extract<LiftedItem, { kind: "Par" }> => it?.kind === "Par");
    const burstItems = presentInstances
      .map((i) => i.item)
      .filter((it): it is Extract<LiftedItem, { kind: "RepeatedBurst" }> => it?.kind === "RepeatedBurst");

    if (parItems.length > 0) {
      const alignedChildren = alignedParBySlotId.get(slot.slotId) ?? alignParSlotChildren(slot);
      const childNodes = alignedChildren.map((ch) => ({
        kind: "Call" as const,
        slotId: ch.slotId,
        toolKey: ch.toolKey,
        supportCount: ch.supportCount,
        clusterSize,
      }));
      const parNode: WorkflowNode = {
        kind: "Par",
        slotId: slot.slotId,
        children: childNodes,
      };
      const childIds: string[] = [];
      const childProducers: ProducerSource[] = [];

      for (let ci = 0; ci < alignedChildren.length; ci++) {
        const ch = alignedChildren[ci]!;
        const childNode = childNodes[ci]!;
        const { report, producer } = analyzeSingleSlotUnit({
          alignedIdx: slotIdx,
          slotId: ch.slotId,
          node: childNode,
          canonicalToken: ch.canonicalToken,
          supportCount: ch.supportCount,
          isOptional: ch.supportCount < clusterSize,
          instancesByTrace: ch.instancesByTrace,
        });
        slotReports.push(report);
        childIds.push(ch.slotId);
        childProducers.push(producer);
      }

      workflowNodes.push(parNode);
      priorProducers.push(...childProducers);
      emittedSlotIdsByAlignedIdx.push(childIds);
      continue;
    }

    const repItem = presentInstances[0]?.item;
    const repStep = repItem ? getRepresentativeStep(repItem) : null;
    const canonicalToolKey =
      repStep?.canonicalToolKey ??
      (slot.canonicalToken.endsWith("+") ? slot.canonicalToken.slice(0, -1) : slot.canonicalToken);

    let node: WorkflowNode;
    const baseDependsOn = new Set<string>();

    if (forEachItems.length > 0) {
      const sample = forEachItems[0]!;
      const counts = presentInstances.map((inst) =>
        inst.item?.kind === "ForEach" ? inst.item.steps.length : 1,
      );
      const firstTrace = presentInstances.find((i) => i.item === sample)?.trace;
      const sourceSlotId =
        (firstTrace ? stepIndexToSlotByTrace.get(firstTrace.traceId)?.get(sample.sourceStepIndex) : undefined) ??
        "slot_1";
      baseDependsOn.add(sourceSlotId);
      const sourceShape = priorProducers.find(p => p.slotId === sourceSlotId)?.outputShape ?? new KeyShape();
      node = {
        kind: "ForEach",
        slotId: slot.slotId,
        toolKey: sample.toolKey,
        itemArgPath: loopArgPath(
          sample.itemArgKey, sample.itemArgPath, repStep, observeShape(presentInstances, "input"), privacy,
        ),
        sourceSlotId,
        sourceArrayPath: privacy.sanitizeObservedPath(sample.sourceArraySegments, sourceShape),
        observedParallel: forEachItems.some((f) => f.observedParallel),
        minItems: Math.min(...counts),
        medianItems: median(counts),
        maxItems: Math.max(...counts),
      };
    } else if (whileItems.length > 0) {
      const sample = whileItems[0]!;
      const counts = presentInstances.map((inst) =>
        inst.item?.kind === "WhilePaginate" ? inst.item.steps.length : 1,
      );
      // A run with a single page may record no cursor, so only runs that paged can show its name.
      const paged = presentInstances.filter((inst) => inst.item?.kind === "WhilePaginate");
      node = {
        kind: "WhilePaginate",
        slotId: slot.slotId,
        toolKey: sample.toolKey,
        cursorArg: loopArgPath(
          sample.cursorArgKey, sample.cursorArg, repStep, observeShape(paged, "input"), privacy,
        ),
        mode: sample.mode,
        nextCursorPath: sample.nextCursorSegments &&
          privacy.sanitizeObservedPath(sample.nextCursorSegments, observeShape(paged, "output")),
        minPages: Math.min(...counts),
        medianPages: median(counts),
        maxPages: Math.max(...counts),
      };
    } else if (burstItems.length > 0) {
      const sample = burstItems[0]!;
      const counts = presentInstances.map((inst) =>
        inst.item?.kind === "RepeatedBurst" ? inst.item.steps.length : 1,
      );
      node = {
        kind: "RepeatedBurst",
        slotId: slot.slotId,
        toolKey: sample.toolKey,
        minCalls: Math.min(...counts),
        medianCalls: median(counts),
        maxCalls: Math.max(...counts),
      };
    } else {
      node = {
        kind: "Call",
        slotId: slot.slotId,
        toolKey: canonicalToolKey,
        supportCount,
        clusterSize,
      };
    }

    const { report, producer } = analyzeSingleSlotUnit({
      alignedIdx: slotIdx,
      slotId: slot.slotId,
      node,
      canonicalToken: slot.canonicalToken,
      supportCount,
      isOptional,
      instancesByTrace: slot.instances,
      baseDependsOn,
    });
    workflowNodes.push(node);
    slotReports.push(report);
    priorProducers.push(producer);
    emittedSlotIdsByAlignedIdx.push([slot.slotId]);
  }

  return {
    workflow: workflowNodes,
    slots: slotReports,
    trustedArgViolations,
    usedPlaceholders,
  };
}

function resolveArgBinding(
  producerSlots: ProducerSource[],
  argPath: string,
  canonicalToolKey: string,
  observedValues: Array<{ trace: NormalizedTrace; traceIndex: number; value: unknown }>,
  distinctCount: number,
  minRuns: number,
  rootInputShape: KeyShape,
  privacy: ScanPrivacySession,
): ArgBindingReport {
  const totalExecs = observedValues.length;

  // `[*]` hides keys that differ from run to run, so generated code can't set them from a known
  // source. Leave them to the caller instead of guessing.
  if (argPath.includes("[*]")) {
    return {
      argPath,
      kind: "residual_llm",
      status: "non_deterministic",
      counters: { verified: 0, skippedTruncated: 0, missingStep: 0, contradicted: totalExecs },
    };
  }

  // Helper to evaluate rootInput match across observedValues
  const tryRunInput = (requireKeyOrLen4: boolean): ArgBindingReport | null => {
    const pathHits = new Map<string, { verified: number; contradicted: number; minorityRefs: string[] }>();
    for (const ov of observedValues) {
      const m = findProducerMatches(ov.trace.rootInput, ov.value, argPath, rootInputShape, privacy);
      const validPaths = m.concretePaths.filter((p) => {
        if (!requireKeyOrLen4) return true;
        if (leafKeyName(p) === leafKeyName(argPath)) return true;
        return typeof ov.value === "string" && ov.value.length >= 4;
      });
      for (const p of validPaths) {
        const entry = pathHits.get(p) ?? { verified: 0, contradicted: 0, minorityRefs: [] };
        entry.verified++;
        pathHits.set(p, entry);
      }
    }

    let bestPath: string | null = null;
    let bestVerified = -1;
    for (const [p, stats] of pathHits.entries()) {
      if (stats.verified > bestVerified) {
        bestVerified = stats.verified;
        bestPath = p;
      }
    }
    if (!bestPath) return null;

    const minorityRefs: string[] = [];
    for (const ov of observedValues) {
      const m = findProducerMatches(ov.trace.rootInput, ov.value, argPath, rootInputShape, privacy);
      if (!m.concretePaths.includes(bestPath)) {
        minorityRefs.push(privacy.sanitizeTraceRef(ov.trace.traceId, true));
      }
    }

    const counters: BindingCounters = {
      verified: bestVerified,
      skippedTruncated: 0,
      missingStep: 0,
      contradicted: totalExecs - bestVerified,
    };
    const status = evaluate4CounterStatus(counters, minRuns);
    if (status === "non_deterministic") return null;

    return {
      argPath,
      kind: "run_input",
      status,
      counters,
      sourcePath: bestPath,
      ...(minorityRefs.length > 0 ? { minorityTraceRefs: minorityRefs } : {}),
    };
  };

  // CASE A: Invariant across runs (distinctValues === 1) -> precedence: run_input (key match or len >= 4) > constant
  if (distinctCount === 1 && totalExecs > 0) {
    const ri = tryRunInput(true);
    if (ri && ri.status === "deterministic") return ri;

    const constVal = observedValues[0]!.value;
    const counters: BindingCounters = {
      verified: totalExecs,
      skippedTruncated: 0,
      missingStep: 0,
      contradicted: 0,
    };
    const status = evaluate4CounterStatus(counters, minRuns);
    const classified = privacy.classifyConstant(constVal, argPath, canonicalToolKey, false);

    return {
      argPath,
      kind: "constant",
      status,
      counters,
      ...(classified.isSafeLiteral
        ? { literalValue: classified.literalValue }
        : { constantPlaceholder: classified.placeholder }),
    };
  }

  // CASE B: Varies across runs (distinctValues >= 2) -> precedence: run_input > copied_output > selected_from_list > residual_llm
  const ri = tryRunInput(false);
  if (ri && ri.status === "deterministic") return ri;

  // Evaluate upstream producers in earliest-first order (preferring non-tainted producers)
  const nonTaintedFirst = [
    ...producerSlots.filter((ps) => !ps.taintSource),
    ...producerSlots.filter((ps) => ps.taintSource),
  ];

  let bestGuarded: ArgBindingReport | null = null;
  let bestListSelection: ArgBindingReport | null = null;

  for (const prodSlot of nonTaintedFirst) {
    // 1. Try concrete JSONPath copied_output
    const concreteCounts = new Map<string, { verified: number; skippedTruncated: number; missingStep: number; contradicted: number; minorityRefs: string[] }>();
    const listCounts = new Map<string, { verified: number; skippedTruncated: number; missingStep: number; contradicted: number; indices: Set<number>; hiddenKey: boolean; minorityRefs: string[] }>();

    // Discover candidate paths from the first matching execution
    const candidateConcretePaths = new Set<string>();
    const candidateListPaths = new Set<string>();

    for (const ov of observedValues) {
      const po = prodSlot.getOutputForTrace(ov.traceIndex);
      if (!po.present || po.truncated || po.ambiguous) continue;
      const matches = findProducerMatches(
        po.value, ov.value, argPath, prodSlot.outputShape, privacy, po.wrapperDepth,
      );
      for (const cp of matches.concretePaths) candidateConcretePaths.add(cp);
      for (const lp of matches.listPaths) candidateListPaths.add(lp.listPath);
    }

    for (const cp of candidateConcretePaths) {
      const stat = { verified: 0, skippedTruncated: 0, missingStep: 0, contradicted: 0, minorityRefs: [] as string[] };
      for (const ov of observedValues) {
        const po = prodSlot.getOutputForTrace(ov.traceIndex);
        if (!po.present) {
          stat.missingStep++;
          stat.minorityRefs.push(privacy.sanitizeTraceRef(ov.trace.traceId, true));
          continue;
        }
        if (po.truncated || po.ambiguous) {
          stat.skippedTruncated++;
          continue;
        }
        const matches = findProducerMatches(
        po.value, ov.value, argPath, prodSlot.outputShape, privacy, po.wrapperDepth,
      );
        if (matches.concretePaths.includes(cp)) {
          stat.verified++;
        } else {
          stat.contradicted++;
          stat.minorityRefs.push(privacy.sanitizeTraceRef(ov.trace.traceId, true));
        }
      }
      concreteCounts.set(cp, stat);
    }

    for (const [cp, stat] of concreteCounts.entries()) {
      const counters: BindingCounters = {
        verified: stat.verified,
        skippedTruncated: stat.skippedTruncated,
        missingStep: stat.missingStep,
        contradicted: stat.contradicted,
      };
      const status = evaluate4CounterStatus(counters, minRuns);
      if (status === "deterministic") {
        return {
          argPath,
          kind: "copied_output",
          status,
          counters,
          sourceSlotId: prodSlot.slotId,
          sourcePath: cp,
        };
      }
      if (status === "guarded_deterministic" && !bestGuarded) {
        bestGuarded = {
          argPath,
          kind: "copied_output",
          status,
          counters,
          sourceSlotId: prodSlot.slotId,
          sourcePath: cp,
          minorityTraceRefs: stat.minorityRefs,
        };
      }
    }

    // 2. Try selected_from_list (array index varies across runs -> closed-set MicroDecide!)
    for (const lp of candidateListPaths) {
      const stat = {
        verified: 0,
        skippedTruncated: 0,
        missingStep: 0,
        contradicted: 0,
        indices: new Set<number>(),
        hiddenKey: false,
        minorityRefs: [] as string[],
      };
      for (const ov of observedValues) {
        const po = prodSlot.getOutputForTrace(ov.traceIndex);
        if (!po.present) {
          stat.missingStep++;
          stat.minorityRefs.push(privacy.sanitizeTraceRef(ov.trace.traceId, true));
          continue;
        }
        if (po.truncated || po.ambiguous) {
          stat.skippedTruncated++;
          continue;
        }
        const matches = findProducerMatches(
        po.value, ov.value, argPath, prodSlot.outputShape, privacy, po.wrapperDepth,
      );
        const hit = matches.listPaths.find((x) => x.listPath === lp);
        if (hit) {
          stat.verified++;
          stat.indices.add(hit.index);
          stat.hiddenKey ||= hit.hiddenKey === true;
        } else {
          stat.contradicted++;
          stat.minorityRefs.push(privacy.sanitizeTraceRef(ov.trace.traceId, true));
        }
      }
      listCounts.set(lp, stat);
    }

    for (const [lp, stat] of listCounts.entries()) {
      // A fixed index would have matched concrete copied_output above, unless a key on the way is hidden.
      if (stat.indices.size < 2 && !stat.hiddenKey) continue;
      const counters: BindingCounters = {
        verified: stat.verified,
        skippedTruncated: stat.skippedTruncated,
        missingStep: stat.missingStep,
        contradicted: stat.contradicted,
      };
      const status = evaluate4CounterStatus(counters, minRuns);
      if (status === "deterministic" && !bestListSelection) {
        bestListSelection = {
          argPath,
          kind: "selected_from_list",
          status,
          counters,
          sourceSlotId: prodSlot.slotId,
          sourcePath: lp,
        };
      } else if (status === "guarded_deterministic" && !bestListSelection) {
        bestListSelection = {
          argPath,
          kind: "selected_from_list",
          status,
          counters,
          sourceSlotId: prodSlot.slotId,
          sourcePath: lp,
          minorityTraceRefs: stat.minorityRefs,
        };
      }
    }
  }

  if (bestListSelection && bestListSelection.status === "deterministic") return bestListSelection;
  if (ri && ri.status === "guarded_deterministic") return ri;
  if (bestGuarded) return bestGuarded;
  if (bestListSelection) return bestListSelection;

  return {
    argPath,
    kind: "residual_llm",
    status: "non_deterministic",
    counters: {
      verified: 0,
      skippedTruncated: 0,
      missingStep: 0,
      contradicted: totalExecs,
    },
  };
}
