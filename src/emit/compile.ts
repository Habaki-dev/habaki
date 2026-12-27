import { writePrivateFile, writePrivateJson } from "../private-file.js";
import path from "node:path";
import type {
  ArgBindingReport,
  ClusterReport,
  ConstantPlaceholderEntry,
  ScanReport,
  WorkflowSlotReport,
} from "../ir/workflow.js";
import { commentText } from "../safe-text.js";
import { renderClusterBlueprint, resolveBlueprintOutPath } from "./blueprint.js";

export type BlueprintFormat = "all" | "md" | "ts" | "py" | "mcp" | "manifest";

export interface CompileWorkflowOptions {
  /** Optional custom snake_case MCP tool name (defaults to `habaki_workflow_<clusterId>`). */
  toolName?: string;
}

export interface CompiledWorkflowManifest {
  schemaVersion: 1;
  clusterId: string;
  toolName: string;
  agentScopeId: string;
  enforcedTier: ClusterReport["enforcedTier"];
  tierReasons: string[];
  canonicalSkeleton: string[];
  latency: ClusterReport["latency"];
  hasGuardedSlots: boolean;
  hasMicroDecideHops: boolean;
  executionWaves: string[][];
  inputPaths: string[];
  requiredConstants: Array<{
    placeholder: string;
    envVar: string;
    valueType: ConstantPlaceholderEntry["valueType"];
    argNames: string[];
  }>;
  slots: Array<{
    slotId: string;
    canonicalToolKey: string;
    nodeKind: WorkflowSlotReport["node"]["kind"];
    stage: "stage1_read" | "stage3_guarded";
    isOptional: boolean;
    dependsOnSlotIds: string[];
  }>;
}

export interface CompiledBlueprintBundle {
  clusterId: string;
  toolName: string;
  markdown: string;
  typescript: string;
  python: string;
  mcpTool: string;
  mcpRuntime: string;
  manifest: CompiledWorkflowManifest;
}

export interface WrittenBlueprintBundle {
  outDir: string;
  files: string[];
}

export function sanitizeWorkflowToolName(clusterId: string, customName?: string): string {
  const raw = (customName?.trim() || `habaki_workflow_${clusterId}`)
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const safe = raw.length > 0 ? raw : `habaki_workflow_${clusterId.replace(/[^a-z0-9_]/gi, "_")}`;
  return /^[a-z]/.test(safe) ? safe.slice(0, 64) : `w_${safe.slice(0, 62)}`;
}

export function placeholderToEnvKey(placeholder: string): string {
  const inner = placeholder.replace(/^\$\{/, "").replace(/\}$/, "");
  const clean = inner.replace(/[^A-Za-z0-9_]/g, "_").replace(/^_+|_+$/g, "").toUpperCase();
  return clean.length > 0 ? clean : "CONST_VALUE";
}

function isStage1ReadSlot(slot: WorkflowSlotReport): boolean {
  return slot.policy.verified && slot.policy.sideEffect === "read_only";
}

function describeWaves(manifest: CompiledWorkflowManifest): string {
  return commentText(
    manifest.executionWaves.map((w) => (w.length > 1 ? `par(${w.join(", ")})` : w[0])).join(" -> "),
  );
}

/**
 * Where an argument path stops naming real keys. Reports hide keys that may be recorded data, so
 * `merge_fields[*]` can't be set by name. Returns the path of the object that holds those keys, or
 * undefined when every key in the path is known.
 */
function hiddenKeysParent(argPath: string): string | undefined {
  const at = argPath.search(/\[(?:\*|\$\{)/);
  return at === -1 ? undefined : argPath.slice(0, at);
}

/** A source path with a hidden key can't be followed in generated code. */
function hasHiddenSource(b: ArgBindingReport): boolean {
  return b.sourcePath?.includes("[${") === true;
}

function needsDecision(b: ArgBindingReport): boolean {
  return b.kind === "selected_from_list" || b.kind === "residual_llm" ||
    hiddenKeysParent(b.argPath) !== undefined || hasHiddenSource(b);
}

/** One request covers every hidden key of an object, so later bindings on it are dropped. */
function bindingsToEmit(slot: WorkflowSlotReport): ArgBindingReport[] {
  const loopArg = slot.node.kind === "ForEach" ? slot.node.itemArgPath
    : slot.node.kind === "WhilePaginate" ? slot.node.cursorArg : undefined;
  const parents = new Set<string>();
  return slot.bindings.filter((b) => {
    if (b.argPath === loopArg) return false;
    const parent = hiddenKeysParent(b.argPath);
    if (parent === undefined) return true;
    if (parents.has(parent)) return false;
    parents.add(parent);
    return true;
  });
}

function safeIdentifier(raw: string, prefix = "fn"): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_]/g, "_");
  return /^[a-zA-Z_]/.test(cleaned) ? `${prefix}_${cleaned}` : `${prefix}_${cleaned}`;
}

/**
 * Partitions workflow slots into provably safe topological parallel waves respecting
 * every causal `dependsOnSlotIds` edge and conservative write/optional/unverified barrier.
 */
export function computeExecutionWaves(slots: WorkflowSlotReport[]): WorkflowSlotReport[][] {
  const slotById = new Map<string, WorkflowSlotReport>();
  const orderIndex = new Map<string, number>();
  slots.forEach((s, i) => {
    slotById.set(s.slotId, s);
    orderIndex.set(s.slotId, i);
  });

  const remaining = new Set(slots.map((s) => s.slotId));
  const completed = new Set<string>();
  const waves: WorkflowSlotReport[][] = [];

  while (remaining.size > 0) {
    const ready: WorkflowSlotReport[] = [];
    for (const id of remaining) {
      const slot = slotById.get(id)!;
      const depsMet = slot.dependsOnSlotIds.every(
        (dep) => !slotById.has(dep) || completed.has(dep),
      );
      if (depsMet) ready.push(slot);
    }

    if (ready.length === 0) {
      // Defensive fallback if an upstream report contains cyclic deps
      const fallback = [...remaining]
        .map((id) => slotById.get(id)!)
        .sort((a, b) => (orderIndex.get(a.slotId) ?? 0) - (orderIndex.get(b.slotId) ?? 0));
      for (const s of fallback) {
        waves.push([s]);
      }
      break;
    }

    ready.sort((a, b) => (orderIndex.get(a.slotId) ?? 0) - (orderIndex.get(b.slotId) ?? 0));
    waves.push(ready);
    for (const s of ready) {
      remaining.delete(s.slotId);
      completed.add(s.slotId);
    }
  }

  return waves;
}

function collectInputPaths(cluster: ClusterReport): string[] {
  const paths = new Set<string>();
  for (const slot of cluster.slots) {
    for (const b of slot.bindings) {
      if (b.kind === "run_input") {
        paths.add(b.sourcePath ?? "$");
      }
    }
  }
  return [...paths].sort();
}

function collectConstantSpecs(cluster: ClusterReport): CompiledWorkflowManifest["requiredConstants"] {
  const seenEnv = new Set<string>();
  const out: CompiledWorkflowManifest["requiredConstants"] = [];
  for (const c of cluster.constantPlaceholders) {
    let envVar = placeholderToEnvKey(c.placeholder);
    let suffix = 2;
    while (seenEnv.has(envVar)) {
      envVar = `${placeholderToEnvKey(c.placeholder)}_${suffix++}`;
    }
    seenEnv.add(envVar);
    out.push({
      placeholder: c.placeholder,
      envVar,
      valueType: c.valueType,
      argNames: c.argNames,
    });
  }
  return out;
}

function deriveRootInputSchema(inputPaths: string[]): {
  mode: "scalar" | "object" | "empty";
  properties: Record<string, { type?: string; description: string }>;
  required: string[];
} {
  if (inputPaths.length === 0) {
    return { mode: "empty", properties: {}, required: [] };
  }
  const fields = new Set<string>();
  let hasWholeRoot = false;
  for (const p of inputPaths) {
    if (p === "$") {
      hasWholeRoot = true;
      continue;
    }
    const m = /^\$\.([a-zA-Z0-9_$-]+)/.exec(p);
    if (m) {
      fields.add(m[1]!);
    } else {
      hasWholeRoot = true;
    }
  }
  if (fields.size === 0 && hasWholeRoot) {
    return {
      mode: "scalar",
      properties: {
        input: {
          type: "string",
          description: "Input value for the entire workflow.",
        },
      },
      required: ["input"],
    };
  }
  const sortedFields = [...fields].sort();
  const properties: Record<string, { type?: string; description: string }> = {};
  for (const f of sortedFields) {
    properties[f] = {
      description: `Value for the workflow input field ${f}.`,
    };
  }
  return {
    mode: "object",
    properties,
    required: sortedFields,
  };
}

export function buildWorkflowManifest(
  cluster: ClusterReport,
  options?: CompileWorkflowOptions,
): CompiledWorkflowManifest {
  const toolName = sanitizeWorkflowToolName(cluster.clusterId, options?.toolName);
  const waves = computeExecutionWaves(cluster.slots);
  const inputPaths = collectInputPaths(cluster);
  const requiredConstants = collectConstantSpecs(cluster);
  const hasGuardedSlots = cluster.slots.some((s) => !isStage1ReadSlot(s));
  const hasMicroDecideHops = cluster.slots.some((s) =>
    s.bindings.some(needsDecision),
  );

  return {
    schemaVersion: 1,
    clusterId: cluster.clusterId,
    toolName,
    agentScopeId: cluster.agentScopeId,
    enforcedTier: cluster.enforcedTier,
    tierReasons: [...cluster.tierReasons],
    canonicalSkeleton: [...cluster.canonicalSkeleton],
    latency: { ...cluster.latency },
    hasGuardedSlots,
    hasMicroDecideHops,
    executionWaves: waves.map((w) => w.map((s) => s.slotId)),
    inputPaths,
    requiredConstants,
    slots: cluster.slots.map((s) => ({
      slotId: s.slotId,
      canonicalToolKey: s.canonicalToolKey,
      nodeKind: s.node.kind,
      stage: isStage1ReadSlot(s) ? "stage1_read" : "stage3_guarded",
      isOptional: s.isOptional,
      dependsOnSlotIds: [...s.dependsOnSlotIds],
    })),
  };
}

function tsValueTypeForConstant(t: ConstantPlaceholderEntry["valueType"]): string {
  if (t === "number") return "number";
  if (t === "array") return "unknown[]";
  if (t === "object") return "Record<string, unknown>";
  return "string";
}

function pyValueTypeForConstant(t: ConstantPlaceholderEntry["valueType"]): string {
  if (t === "number") return "float | int";
  if (t === "array") return "list[Any]";
  if (t === "object") return "dict[str, Any]";
  return "str";
}

function emitTsBindingExpr(
  slot: WorkflowSlotReport,
  b: ArgBindingReport,
  envByPlaceholder: Map<string, string>,
): string[] {
  const lines: string[] = [];
  const argKeyJson = JSON.stringify(b.argPath);
  const parent = hiddenKeysParent(b.argPath);

  if (parent !== undefined) {
    lines.push(`  // Key names here can differ between runs and are not in the report. microDecide returns them as an object.`);
  } else if (b.kind === "constant") {
    if (b.literalValue !== undefined) {
      lines.push(`  setByArgPath(args, ${argKeyJson}, ${JSON.stringify(b.literalValue)});`);
    } else if (b.constantPlaceholder) {
      const envKey = envByPlaceholder.get(b.constantPlaceholder) ?? placeholderToEnvKey(b.constantPlaceholder);
      lines.push(`  setByArgPath(args, ${argKeyJson}, constants.${envKey});`);
    } else {
      lines.push(`  // Unbound constant placeholder for ${commentText(b.argPath)}`);
    }
    return lines;
  } else if (hasHiddenSource(b)) {
    lines.push(`  // The recorded source of this value has a key name that is not in the report.`);
  } else if (b.kind === "run_input") {
    const srcPath = JSON.stringify(b.sourcePath ?? "$");
    lines.push(`  setByArgPath(args, ${argKeyJson}, getByJsonPath(options.input, ${srcPath}));`);
    return lines;
  } else if (b.kind === "copied_output" && b.sourceSlotId) {
    const srcSlot = JSON.stringify(b.sourceSlotId);
    const srcPath = JSON.stringify(b.sourcePath ?? "$");
    lines.push(
      `  setByArgPath(args, ${argKeyJson}, getByJsonPath(slotOutputs[${srcSlot}], ${srcPath}));`,
    );
    return lines;
  } else if (b.kind === "selected_from_list") {
    const srcSlot = JSON.stringify(b.sourceSlotId ?? "");
    const srcPath = JSON.stringify(b.sourcePath ?? "$[*]");
    lines.push(`  {`);
    lines.push(`    const rawCandidates = getByJsonPath(slotOutputs[${srcSlot}], ${srcPath});`);
    lines.push(
      `    const allowedValues = Array.isArray(rawCandidates) ? rawCandidates : rawCandidates !== undefined ? [rawCandidates] : [];`,
    );
    lines.push(`    if (!options.microDecide) {`);
    lines.push(
      `      throw new Error(${JSON.stringify(`Slot ${slot.slotId} (${slot.canonicalToolKey}) requires options.microDecide to choose a value from the list for "${b.argPath}".`)});`,
    );
    lines.push(`    }`);
    lines.push(`    const chosen = await options.microDecide({`);
    lines.push(`      slotId: ${JSON.stringify(slot.slotId)},`);
    lines.push(`      toolKey: ${JSON.stringify(slot.canonicalToolKey)},`);
    lines.push(`      argPath: ${argKeyJson},`);
    lines.push(`      reason: "selected_from_list",`);
    lines.push(`      allowedValues,`);
    lines.push(`      context: { input: options.input, slotOutputs },`);
    lines.push(`    });`);
    lines.push(`    if (!isAllowedSelection(chosen, allowedValues)) {`);
    lines.push(
      `      throw new Error(${JSON.stringify(`Closed-set validation failed on ${slot.slotId}.${b.argPath}: choose a value from the list returned by the previous step.`)});`,
    );
    lines.push(`    }`);
    lines.push(`    setByArgPath(args, ${argKeyJson}, chosen);`);
    lines.push(`  }`);
    return lines;
  }

  // residual_llm
  lines.push(`  {`);
  lines.push(`    if (!options.microDecide) {`);
  lines.push(
    `      throw new Error(${JSON.stringify(`Slot ${slot.slotId} (${slot.canonicalToolKey}) requires options.microDecide to determine the value of "${b.argPath}".`)});`,
  );
  lines.push(`    }`);
  lines.push(`    const decided = await options.microDecide({`);
  lines.push(`      slotId: ${JSON.stringify(slot.slotId)},`);
  lines.push(`      toolKey: ${JSON.stringify(slot.canonicalToolKey)},`);
  lines.push(`      argPath: ${argKeyJson},`);
  lines.push(`      reason: "residual_llm",`);
  lines.push(`      context: { input: options.input, slotOutputs },`);
  lines.push(`    });`);
  lines.push(
    parent === undefined
      ? `    setByArgPath(args, ${argKeyJson}, decided);`
      : `    mergeAtArgPath(args, ${JSON.stringify(parent)}, decided);`,
  );
  lines.push(`  }`);
  return lines;
}

/**
 * Compiles a ClusterReport into a zero-dependency, strict TypeScript ESM module (`workflow.ts`).
 */
export function renderTypescriptWorkflow(
  cluster: ClusterReport,
  _report: ScanReport,
  options?: CompileWorkflowOptions,
): string {
  const manifest = buildWorkflowManifest(cluster, options);
  const waves = computeExecutionWaves(cluster.slots);
  const envByPlaceholder = new Map(manifest.requiredConstants.map((c) => [c.placeholder, c.envVar]));
  const hasConstants = manifest.requiredConstants.length > 0;

  const lines: string[] = [];
  lines.push(`/**`);
  lines.push(` * Deterministic Workflow Module: Cluster ${commentText(cluster.clusterId)}`);
  lines.push(` * Generated by \`habaki blueprint\` (no trace values except safe literals, zero-dependency TypeScript ESM).`);
  lines.push(` *`);
  lines.push(` * Enforced Readiness Tier: ${commentText(cluster.enforcedTier)}`);
  lines.push(` * Canonical Skeleton:      ${commentText(cluster.canonicalSkeleton.join(" -> "))}`);
  lines.push(` * Execution Waves:         ${describeWaves(manifest)}`);
  lines.push(` */`);
  lines.push(``);
  lines.push(`export interface ToolRuntime {`);
  lines.push(`  callTool(toolKey: string, args: Record<string, unknown>): Promise<unknown>;`);
  lines.push(`}`);
  lines.push(``);
  lines.push(`export interface MicroDecideRequest {`);
  lines.push(`  slotId: string;`);
  lines.push(`  toolKey: string;`);
  lines.push(`  argPath: string;`);
  lines.push(`  reason: "selected_from_list" | "residual_llm";`);
  lines.push(`  allowedValues?: unknown[];`);
  lines.push(`  context: {`);
  lines.push(`    input: unknown;`);
  lines.push(`    slotOutputs: Record<string, unknown>;`);
  lines.push(`  };`);
  lines.push(`}`);
  lines.push(``);
  lines.push(`export type MicroDecideHandler = (request: MicroDecideRequest) => Promise<unknown>;`);
  lines.push(``);
  lines.push(`export interface ApprovalGuardRequest {`);
  lines.push(`  slotId: string;`);
  lines.push(`  toolKey: string;`);
  lines.push(`  sideEffect: "read_only" | "mutating" | "unknown";`);
  lines.push(`  verified: boolean;`);
  lines.push(`  args: Record<string, unknown>;`);
  lines.push(`}`);
  lines.push(``);
  lines.push(`export type ApprovalGuard = (request: ApprovalGuardRequest) => boolean | Promise<boolean>;`);
  lines.push(``);
  lines.push(`export type OptionalSlotPredicate = (`);
  lines.push(`  slotId: string,`);
  lines.push(`  toolKey: string,`);
  lines.push(`  slotOutputs: Record<string, unknown>,`);
  lines.push(`) => boolean | Promise<boolean>;`);
  lines.push(``);
  lines.push(`export class ApprovalDeniedError extends Error {`);
  lines.push(`  readonly slotId: string;`);
  lines.push(`  readonly toolKey: string;`);
  lines.push(`  constructor(slotId: string, toolKey: string, message?: string) {`);
  lines.push(`    super(message ?? \`Stage 3 approval denied or missing for guarded slot \${slotId} (\${toolKey}).\`);`);
  lines.push(`    this.name = "ApprovalDeniedError";`);
  lines.push(`    this.slotId = slotId;`);
  lines.push(`    this.toolKey = toolKey;`);
  lines.push(`  }`);
  lines.push(`}`);
  lines.push(``);
  lines.push(`export class OutcomeUnknownError extends Error {`);
  lines.push(`  readonly slotId: string;`);
  lines.push(`  readonly toolKey: string;`);
  lines.push(`  override readonly cause: unknown;`);
  lines.push(`  constructor(slotId: string, toolKey: string, cause: unknown) {`);
  lines.push(`    super(\`Guarded slot \${slotId} (\${toolKey}) failed with indeterminate outcome; halted closed without retry.\`);`);
  lines.push(`    this.name = "OutcomeUnknownError";`);
  lines.push(`    this.slotId = slotId;`);
  lines.push(`    this.toolKey = toolKey;`);
  lines.push(`    this.cause = cause;`);
  lines.push(`  }`);
  lines.push(`}`);
  lines.push(``);

  // WorkflowConstants interface
  if (hasConstants) {
    lines.push(`export interface WorkflowConstants {`);
    for (const c of manifest.requiredConstants) {
      lines.push(`  /** Placeholder ${commentText(c.placeholder)} (bound args: ${commentText(c.argNames.join(", "))}) */`);
      lines.push(`  ${c.envVar}: ${tsValueTypeForConstant(c.valueType)};`);
    }
    lines.push(`}`);
  } else {
    lines.push(`export type WorkflowConstants = Record<string, never>;`);
  }
  lines.push(``);
  lines.push(`export interface WorkflowLimits {`);
  lines.push(`  maxPages?: number;`);
  lines.push(`  maxForEachItems?: number;`);
  lines.push(`  maxConcurrency?: number;`);
  lines.push(`}`);
  lines.push(``);
  lines.push(`export interface WorkflowRunOptions {`);
  lines.push(`  runtime: ToolRuntime;`);
  lines.push(`  input: unknown;`);
  lines.push(`  constants${hasConstants ? "" : "?"}: WorkflowConstants;`);
  lines.push(`  microDecide?: MicroDecideHandler;`);
  lines.push(`  approvalGuard?: ApprovalGuard;`);
  lines.push(`  shouldRunOptionalSlot?: OptionalSlotPredicate;`);
  lines.push(`  limits?: WorkflowLimits;`);
  lines.push(`}`);
  lines.push(``);
  lines.push(`export interface WorkflowResult {`);
  lines.push(`  clusterId: string;`);
  lines.push(`  enforcedTier: string;`);
  lines.push(`  executedSlotIds: string[];`);
  lines.push(`  skippedSlotIds: string[];`);
  lines.push(`  slotOutputs: Record<string, unknown>;`);
  lines.push(`  finalOutput: unknown;`);
  lines.push(`}`);
  lines.push(``);
  lines.push(`export const WORKFLOW_METADATA = ${JSON.stringify(
    {
      clusterId: manifest.clusterId,
      toolName: manifest.toolName,
      enforcedTier: manifest.enforcedTier,
      canonicalSkeleton: manifest.canonicalSkeleton,
      executionWaves: manifest.executionWaves,
      hasGuardedSlots: manifest.hasGuardedSlots,
      hasMicroDecideHops: manifest.hasMicroDecideHops,
      requiredConstants: manifest.requiredConstants.map((c) => c.envVar),
    },
    null,
    2,
  )} as const;`);
  lines.push(``);

  // loadConstantsFromEnv helper (runtime-agnostic: works in Node, Bun, Deno, or Workers without @types/node)
  lines.push(`export function loadConstantsFromEnv(`);
  lines.push(`  env: Record<string, string | undefined> = ((globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {}),`);
  lines.push(`): WorkflowConstants {`);
  if (!hasConstants) {
    lines.push(`  void env;`);
    lines.push(`  return {} as WorkflowConstants;`);
  } else {
    lines.push(`  const missing: string[] = [];`);
    for (const c of manifest.requiredConstants) {
      lines.push(`  const raw_${c.envVar} = env[${JSON.stringify(c.envVar)}];`);
      lines.push(`  if (raw_${c.envVar} === undefined || raw_${c.envVar} === "") missing.push(${JSON.stringify(c.envVar)});`);
    }
    lines.push(`  if (missing.length > 0) {`);
    lines.push(`    throw new Error(\`Set the following workflow environment variables: \${missing.join(", ")}\`);`);
    lines.push(`  }`);
    lines.push(`  return {`);
    for (const c of manifest.requiredConstants) {
      if (c.valueType === "number") {
        lines.push(`    ${c.envVar}: Number(raw_${c.envVar}!),`);
      } else if (c.valueType === "array" || c.valueType === "object") {
        lines.push(`    ${c.envVar}: JSON.parse(raw_${c.envVar}!) as ${tsValueTypeForConstant(c.valueType)},`);
      } else {
        lines.push(`    ${c.envVar}: raw_${c.envVar}!,`);
      }
    }
    lines.push(`  };`);
  }
  lines.push(`}`);
  lines.push(``);

  // Runtime path / helper utilities
  lines.push(`const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);`);
  lines.push(``);
  lines.push(`export function getByJsonPath(root: unknown, expr: string): unknown {`);
  lines.push(`  if (!expr || expr === "$") return root;`);
  lines.push(`  const tokens: Array<string | number | "*"> = [];`);
  lines.push(`  const stripped = expr.startsWith("$") ? expr.slice(1) : expr;`);
  lines.push(`  const re = /\\.([^.\\[\\]]+)|\\[(\\d+|\\*)\\]|\\["([^"]+)"\\]|\\['([^']+)'\\]/g;`);
  lines.push(`  let m: RegExpExecArray | null;`);
  lines.push(`  while ((m = re.exec(stripped)) !== null) {`);
  lines.push(`    if (m[1] !== undefined) tokens.push(m[1]);`);
  lines.push(`    else if (m[2] !== undefined) tokens.push(m[2] === "*" ? "*" : Number(m[2]));`);
  lines.push(`    else if (m[3] !== undefined) tokens.push(m[3]);`);
  lines.push(`    else if (m[4] !== undefined) tokens.push(m[4]);`);
  lines.push(`  }`);
  lines.push(`  if (tokens.length === 0) return root;`);
  lines.push(`  const walk = (curr: unknown, idx: number): unknown => {`);
  lines.push(`    if (curr === null || curr === undefined) return undefined;`);
  lines.push(`    if (idx >= tokens.length) return curr;`);
  lines.push(`    const tok = tokens[idx]!;`);
  lines.push(`    if (tok === "*") {`);
  lines.push(`      const items = Array.isArray(curr) ? curr : typeof curr === "object" ? Object.values(curr as Record<string, unknown>) : [];`);
  lines.push(`      const mapped: unknown[] = [];`);
  lines.push(`      for (const item of items) {`);
  lines.push(`        const res = walk(item, idx + 1);`);
  lines.push(`        if (Array.isArray(res) && tokens.slice(idx + 1).includes("*")) mapped.push(...res);`);
  lines.push(`        else if (res !== undefined) mapped.push(res);`);
  lines.push(`      }`);
  lines.push(`      return mapped;`);
  lines.push(`    }`);
  lines.push(`    if (typeof tok === "number") {`);
  lines.push(`      return Array.isArray(curr) ? walk(curr[tok], idx + 1) : undefined;`);
  lines.push(`    }`);
  lines.push(`    if (typeof curr === "object" && !Array.isArray(curr) && !FORBIDDEN_KEYS.has(tok)) {`);
  lines.push(`      return walk((curr as Record<string, unknown>)[tok], idx + 1);`);
  lines.push(`    }`);
  lines.push(`    return undefined;`);
  lines.push(`  };`);
  lines.push(`  return walk(root, 0);`);
  lines.push(`}`);
  lines.push(``);
  lines.push(`export function setByArgPath(target: Record<string, unknown>, argPath: string, value: unknown): void {`);
  lines.push(`  if (value === undefined) return;`);
  lines.push(`  if (/\\[(?:\\*|\\$\\{)/.test(argPath)) {`);
  lines.push(`    throw new Error(\`The report hides the key name in "\${argPath}". Replace that path in this file with the real argument name.\`);`);
  lines.push(`  }`);
  lines.push(`  const parts: Array<string | number> = [];`);
  lines.push(`  const re = /([^.\\[\\]]+)|\\[(\\d+)\\]/g;`);
  lines.push(`  let m: RegExpExecArray | null;`);
  lines.push(`  while ((m = re.exec(argPath)) !== null) {`);
  lines.push(`    if (m[1] !== undefined) parts.push(m[1]);`);
  lines.push(`    else if (m[2] !== undefined) parts.push(Number(m[2]));`);
  lines.push(`  }`);
  lines.push(`  if (parts.length === 0) return;`);
  lines.push(`  let curr: Record<string, unknown> | unknown[] = target;`);
  lines.push(`  for (let i = 0; i < parts.length - 1; i++) {`);
  lines.push(`    const seg = parts[i]!;`);
  lines.push(`    const next = parts[i + 1]!;`);
  lines.push(`    if (typeof seg === "string" && FORBIDDEN_KEYS.has(seg)) return;`);
  lines.push(`    const existing = (curr as Record<string | number, unknown>)[seg];`);
  lines.push(`    if (existing && typeof existing === "object") {`);
  lines.push(`      curr = existing as Record<string, unknown> | unknown[];`);
  lines.push(`    } else {`);
  lines.push(`      const container: Record<string, unknown> | unknown[] = typeof next === "number" ? [] : {};`);
  lines.push(`      (curr as Record<string | number, unknown>)[seg] = container;`);
  lines.push(`      curr = container;`);
  lines.push(`    }`);
  lines.push(`  }`);
  lines.push(`  const last = parts[parts.length - 1]!;`);
  lines.push(`  if (typeof last === "string" && FORBIDDEN_KEYS.has(last)) return;`);
  lines.push(`  (curr as Record<string | number, unknown>)[last] = value;`);
  lines.push(`}`);
  lines.push(``);
  lines.push(`export function mergeAtArgPath(target: Record<string, unknown>, parentPath: string, values: unknown): void {`);
  lines.push(`  if (!values || typeof values !== "object" || Array.isArray(values)) {`);
  lines.push(`    throw new Error(\`microDecide must return an object of named values for "\${parentPath || "the tool input"}".\`);`);
  lines.push(`  }`);
  lines.push(`  let parent = parentPath ? getByJsonPath(target, \`$.\${parentPath}\`) : target;`);
  lines.push(`  if (!parent || typeof parent !== "object") {`);
  lines.push(`    parent = {};`);
  lines.push(`    setByArgPath(target, parentPath, parent);`);
  lines.push(`  }`);
  lines.push(`  for (const [key, value] of Object.entries(values)) {`);
  lines.push(`    if (!FORBIDDEN_KEYS.has(key)) (parent as Record<string, unknown>)[key] = value;`);
  lines.push(`  }`);
  lines.push(`}`);
  lines.push(``);
  lines.push(`export function isAllowedSelection(chosen: unknown, allowedValues: readonly unknown[]): boolean {`);
  lines.push(`  const norm = JSON.stringify(chosen);`);
  lines.push(`  return allowedValues.some((v) => v === chosen || String(v) === String(chosen) || JSON.stringify(v) === norm);`);
  lines.push(`}`);
  lines.push(``);
  lines.push(`export async function runBoundedParallel<T, R>(`);
  lines.push(`  items: readonly T[],`);
  lines.push(`  concurrency: number,`);
  lines.push(`  fn: (item: T, index: number) => Promise<R>,`);
  lines.push(`): Promise<R[]> {`);
  lines.push(`  const out = new Array<R>(items.length);`);
  lines.push(`  let nextIdx = 0;`);
  lines.push(`  const workers = Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, async () => {`);
  lines.push(`    while (true) {`);
  lines.push(`      const idx = nextIdx++;`);
  lines.push(`      if (idx >= items.length) break;`);
  lines.push(`      out[idx] = await fn(items[idx]!, idx);`);
  lines.push(`    }`);
  lines.push(`  });`);
  lines.push(`  await Promise.all(workers);`);
  lines.push(`  return out;`);
  lines.push(`}`);
  lines.push(``);
  lines.push(`export function extractNextCursor(pageResult: unknown, nextCursorPath?: string): unknown {`);
  lines.push(`  if (nextCursorPath) {`);
  lines.push(`    return getByJsonPath(pageResult, nextCursorPath);`);
  lines.push(`  }`);
  lines.push(`  for (const candidate of ["$.next_cursor", "$.nextCursor", "$.cursor", "$.nextPageToken", "$.meta.cursor", "$.response_metadata.next_cursor"]) {`);
  lines.push(`    const found = getByJsonPath(pageResult, candidate);`);
  lines.push(`    if (found !== undefined && found !== null && found !== "") return found;`);
  lines.push(`  }`);
  lines.push(`  return undefined;`);
  lines.push(`}`);
  lines.push(``);
  lines.push(`async function invokeSlot(`);
  lines.push(`  options: WorkflowRunOptions,`);
  lines.push(`  slotId: string,`);
  lines.push(`  toolKey: string,`);
  lines.push(`  sideEffect: "read_only" | "mutating" | "unknown",`);
  lines.push(`  verified: boolean,`);
  lines.push(`  args: Record<string, unknown>,`);
  lines.push(`): Promise<unknown> {`);
  lines.push(`  const isGuarded = !verified || sideEffect !== "read_only";`);
  lines.push(`  if (isGuarded) {`);
  lines.push(`    if (!options.approvalGuard) {`);
  lines.push(`      throw new ApprovalDeniedError(slotId, toolKey);`);
  lines.push(`    }`);
  lines.push(`    const approved = await options.approvalGuard({ slotId, toolKey, sideEffect, verified, args });`);
  lines.push(`    if (!approved) {`);
  lines.push(`      throw new ApprovalDeniedError(slotId, toolKey);`);
  lines.push(`    }`);
  lines.push(`    try {`);
  lines.push(`      return await options.runtime.callTool(toolKey, args);`);
  lines.push(`    } catch (err) {`);
  lines.push(`      // Fail closed on indeterminate write outcomes: never auto-retry mutating/unverified slots.`);
  lines.push(`      throw new OutcomeUnknownError(slotId, toolKey, err);`);
  lines.push(`    }`);
  lines.push(`  }`);
  lines.push(`  return options.runtime.callTool(toolKey, args);`);
  lines.push(`}`);
  lines.push(``);

  // Per-slot functions
  for (const slot of cluster.slots) {
    const fnName = safeIdentifier(slot.slotId, "exec");
    const isRead = isStage1ReadSlot(slot);
    lines.push(`async function ${fnName}(`);
    lines.push(`  options: WorkflowRunOptions,`);
    lines.push(`  constants: WorkflowConstants,`);
    lines.push(`  slotOutputs: Record<string, unknown>,`);
    lines.push(`  executedSlotIds: string[],`);
    lines.push(`  skippedSlotIds: string[],`);
    lines.push(`): Promise<void> {`);
    lines.push(`  void constants;`);
    lines.push(`  void slotOutputs;`);

    if (slot.isOptional) {
      lines.push(`  const shouldRun = options.shouldRunOptionalSlot`);
      lines.push(`    ? await options.shouldRunOptionalSlot(${JSON.stringify(slot.slotId)}, ${JSON.stringify(slot.canonicalToolKey)}, slotOutputs)`);
      lines.push(`    : ${isRead ? "true" : "false"};`);
      lines.push(`  if (!shouldRun) {`);
      lines.push(`    skippedSlotIds.push(${JSON.stringify(slot.slotId)});`);
      lines.push(`    return;`);
      lines.push(`  }`);
    } else {
      lines.push(`  void skippedSlotIds;`);
    }

    lines.push(`  const args: Record<string, unknown> = {};`);
    // The loop argument is set on each iteration, so it is not part of the base args.
    for (const b of bindingsToEmit(slot)) {
      lines.push(...emitTsBindingExpr(slot, b, envByPlaceholder));
    }

    if (slot.node.kind === "WhilePaginate") {
      const defaultMaxPages = Math.max(slot.node.maxPages * 2, 10);
      lines.push(`  const maxPages = options.limits?.maxPages ?? ${defaultMaxPages};`);
      lines.push(`  const pages: unknown[] = [];`);
      if (slot.node.mode === "offset_page") {
        lines.push(`  for (let page = 0; page < maxPages; page++) {`);
        lines.push(`    const pageArgs: Record<string, unknown> = structuredClone(args);`);
        lines.push(`    setByArgPath(pageArgs, ${JSON.stringify(slot.node.cursorArg)}, page + 1);`);
        lines.push(
          `    const res = await invokeSlot(options, ${JSON.stringify(slot.slotId)}, ${JSON.stringify(slot.canonicalToolKey)}, ${JSON.stringify(slot.policy.sideEffect)}, ${slot.policy.verified === true}, pageArgs);`,
        );
        lines.push(`    pages.push(res);`);
        lines.push(`    if (res === null || res === undefined || (Array.isArray(res) && res.length === 0)) break;`);
        lines.push(`    const nextToken = extractNextCursor(res, ${slot.node.nextCursorPath ? JSON.stringify(slot.node.nextCursorPath) : "undefined"});`);
        lines.push(`    if (nextToken === undefined || nextToken === null || nextToken === false) break;`);
        lines.push(`  }`);
      } else {
        lines.push(`  const seenCursors = new Set<string>();`);
        lines.push(`  let cursor: unknown = undefined;`);
        lines.push(`  for (let page = 0; page < maxPages; page++) {`);
        lines.push(`    const pageArgs: Record<string, unknown> = structuredClone(args);`);
        lines.push(`    if (cursor !== undefined) {`);
        lines.push(`      setByArgPath(pageArgs, ${JSON.stringify(slot.node.cursorArg)}, cursor);`);
        lines.push(`    }`);
        lines.push(
          `    const res = await invokeSlot(options, ${JSON.stringify(slot.slotId)}, ${JSON.stringify(slot.canonicalToolKey)}, ${JSON.stringify(slot.policy.sideEffect)}, ${slot.policy.verified === true}, pageArgs);`,
        );
        lines.push(`    pages.push(res);`);
        lines.push(`    const nextCursor = extractNextCursor(res, ${slot.node.nextCursorPath ? JSON.stringify(slot.node.nextCursorPath) : "undefined"});`);
        lines.push(`    if (nextCursor === undefined || nextCursor === null || nextCursor === "") break;`);
        lines.push(`    const cursorKey = String(nextCursor);`);
        lines.push(`    if (seenCursors.has(cursorKey)) {`);
        lines.push(`      throw new Error(${JSON.stringify(`Pagination cursor cycle detected on ${slot.slotId} (${slot.canonicalToolKey}).`)});`);
        lines.push(`    }`);
        lines.push(`    seenCursors.add(cursorKey);`);
        lines.push(`    cursor = nextCursor;`);
        lines.push(`  }`);
      }
      lines.push(`  slotOutputs[${JSON.stringify(slot.slotId)}] = pages;`);
    } else if (slot.node.kind === "ForEach") {
      const defaultMaxItems = Math.max(slot.node.maxItems * 2, 25);
      lines.push(`  const rawItems = getByJsonPath(slotOutputs[${JSON.stringify(slot.node.sourceSlotId)}], ${JSON.stringify(slot.node.sourceArrayPath)});`);
      lines.push(`  const itemList = Array.isArray(rawItems) ? rawItems : rawItems !== undefined ? [rawItems] : [];`);
      lines.push(`  const maxItems = options.limits?.maxForEachItems ?? ${defaultMaxItems};`);
      lines.push(`  const boundedItems = itemList.slice(0, maxItems);`);
      lines.push(`  const concurrency = ${slot.node.observedParallel && isRead ? "options.limits?.maxConcurrency ?? 4" : "1"};`);
      lines.push(`  const results = await runBoundedParallel(boundedItems, concurrency, async (item) => {`);
      lines.push(`    const iterArgs: Record<string, unknown> = structuredClone(args);`);
      lines.push(`    setByArgPath(iterArgs, ${JSON.stringify(slot.node.itemArgPath)}, item);`);
      lines.push(
        `    return invokeSlot(options, ${JSON.stringify(slot.slotId)}, ${JSON.stringify(slot.canonicalToolKey)}, ${JSON.stringify(slot.policy.sideEffect)}, ${slot.policy.verified === true}, iterArgs);`,
      );
      lines.push(`  });`);
      lines.push(`  slotOutputs[${JSON.stringify(slot.slotId)}] = results;`);
    } else {
      if (slot.node.kind === "RepeatedBurst") {
        lines.push(
          `  // Observed RepeatedBurst (${Number(slot.node.minCalls)}..${Number(slot.node.maxCalls)} calls, median ${Number(slot.node.medianCalls)}). Refine into a typed ForEach/WhilePaginate loop after scanning with full I/O.`,
        );
      }
      lines.push(
        `  slotOutputs[${JSON.stringify(slot.slotId)}] = await invokeSlot(options, ${JSON.stringify(slot.slotId)}, ${JSON.stringify(slot.canonicalToolKey)}, ${JSON.stringify(slot.policy.sideEffect)}, ${slot.policy.verified === true}, args);`,
      );
    }

    lines.push(`  executedSlotIds.push(${JSON.stringify(slot.slotId)});`);
    lines.push(`}`);
    lines.push(``);
  }

  // Main runWorkflow entrypoint
  lines.push(`export async function runWorkflow(options: WorkflowRunOptions): Promise<WorkflowResult> {`);
  lines.push(`  const constants = (options.constants ?? {}) as WorkflowConstants;`);
  if (hasConstants) {
    lines.push(`  for (const key of WORKFLOW_METADATA.requiredConstants) {`);
    lines.push(`    if ((constants as unknown as Record<string, unknown>)[key] === undefined) {`);
    lines.push(`      throw new Error(\`Missing required workflow constant: \${key}\`);`);
    lines.push(`    }`);
    lines.push(`  }`);
  } else {
    lines.push(`  void constants;`);
  }
  lines.push(`  const slotOutputs: Record<string, unknown> = {};`);
  lines.push(`  const executedSlotIds: string[] = [];`);
  lines.push(`  const skippedSlotIds: string[] = [];`);
  lines.push(``);

  waves.forEach((wave, idx) => {
    lines.push(`  // Wave ${idx + 1}: ${commentText(wave.map((s) => `${s.slotId} (${s.canonicalToolKey})`).join(" | "))}`);
    if (wave.length === 1) {
      const fnName = safeIdentifier(wave[0]!.slotId, "exec");
      lines.push(`  await ${fnName}(options, constants, slotOutputs, executedSlotIds, skippedSlotIds);`);
    } else {
      lines.push(`  await Promise.all([`);
      for (const s of wave) {
        const fnName = safeIdentifier(s.slotId, "exec");
        lines.push(`    ${fnName}(options, constants, slotOutputs, executedSlotIds, skippedSlotIds),`);
      }
      lines.push(`  ]);`);
    }
    lines.push(``);
  });

  lines.push(`  const lastSlotId = executedSlotIds[executedSlotIds.length - 1];`);
  lines.push(`  return {`);
  lines.push(`    clusterId: WORKFLOW_METADATA.clusterId,`);
  lines.push(`    enforcedTier: WORKFLOW_METADATA.enforcedTier,`);
  lines.push(`    executedSlotIds,`);
  lines.push(`    skippedSlotIds,`);
  lines.push(`    slotOutputs,`);
  lines.push(`    finalOutput: lastSlotId !== undefined ? slotOutputs[lastSlotId] : undefined,`);
  lines.push(`  };`);
  lines.push(`}`);
  lines.push(``);

  return lines.join("\n");
}

function pyLiteral(val: unknown): string {
  if (val === null) return "None";
  if (val === true) return "True";
  if (val === false) return "False";
  if (typeof val === "number") return String(val);
  return JSON.stringify(val);
}

function emitPyBindingExpr(
  slot: WorkflowSlotReport,
  b: ArgBindingReport,
  envByPlaceholder: Map<string, string>,
): string[] {
  const lines: string[] = [];
  const argKey = JSON.stringify(b.argPath);
  const parent = hiddenKeysParent(b.argPath);

  if (parent !== undefined) {
    lines.push(`    # Key names here can differ between runs and are not in the report. micro_decide returns them as a dict.`);
  } else if (b.kind === "constant") {
    if (b.literalValue !== undefined) {
      lines.push(`    set_by_arg_path(args, ${argKey}, ${pyLiteral(b.literalValue)})`);
    } else if (b.constantPlaceholder) {
      const envKey = envByPlaceholder.get(b.constantPlaceholder) ?? placeholderToEnvKey(b.constantPlaceholder);
      lines.push(`    set_by_arg_path(args, ${argKey}, constants.${envKey})`);
    }
    return lines;
  } else if (hasHiddenSource(b)) {
    lines.push(`    # The recorded source of this value has a key name that is not in the report.`);
  } else if (b.kind === "run_input") {
    const srcPath = JSON.stringify(b.sourcePath ?? "$");
    lines.push(`    set_by_arg_path(args, ${argKey}, get_by_json_path(options.input, ${srcPath}))`);
    return lines;
  } else if (b.kind === "copied_output" && b.sourceSlotId) {
    const srcSlot = JSON.stringify(b.sourceSlotId);
    const srcPath = JSON.stringify(b.sourcePath ?? "$");
    lines.push(
      `    set_by_arg_path(args, ${argKey}, get_by_json_path(slot_outputs.get(${srcSlot}), ${srcPath}))`,
    );
    return lines;
  } else if (b.kind === "selected_from_list") {
    const srcSlot = JSON.stringify(b.sourceSlotId ?? "");
    const srcPath = JSON.stringify(b.sourcePath ?? "$[*]");
    lines.push(`    raw_candidates = get_by_json_path(slot_outputs.get(${srcSlot}), ${srcPath})`);
    lines.push(
      `    allowed_values = raw_candidates if isinstance(raw_candidates, list) else ([raw_candidates] if raw_candidates is not None else [])`,
    );
    lines.push(`    if options.micro_decide is None:`);
    lines.push(
      `        raise ValueError(${JSON.stringify(`Slot ${slot.slotId} (${slot.canonicalToolKey}) requires options.micro_decide to choose a value from the list for "${b.argPath}".`)})`,
    );
    lines.push(`    chosen = await options.micro_decide(`);
    lines.push(`        MicroDecideRequest(`);
    lines.push(`            slot_id=${JSON.stringify(slot.slotId)},`);
    lines.push(`            tool_key=${JSON.stringify(slot.canonicalToolKey)},`);
    lines.push(`            arg_path=${argKey},`);
    lines.push(`            reason="selected_from_list",`);
    lines.push(`            allowed_values=allowed_values,`);
    lines.push(`            input_value=options.input,`);
    lines.push(`            slot_outputs=slot_outputs,`);
    lines.push(`        )`);
    lines.push(`    )`);
    lines.push(`    if not is_allowed_selection(chosen, allowed_values):`);
    lines.push(
      `        raise ValueError(${JSON.stringify(`Closed-set validation failed on ${slot.slotId}.${b.argPath}: choose a value from the list returned by the previous step.`)})`,
    );
    lines.push(`    set_by_arg_path(args, ${argKey}, chosen)`);
    return lines;
  }

  // residual_llm
  lines.push(`    if options.micro_decide is None:`);
  lines.push(
    `        raise ValueError(${JSON.stringify(`Slot ${slot.slotId} (${slot.canonicalToolKey}) requires options.micro_decide to determine the value of "${b.argPath}".`)})`,
  );
  lines.push(`    decided = await options.micro_decide(`);
  lines.push(`        MicroDecideRequest(`);
  lines.push(`            slot_id=${JSON.stringify(slot.slotId)},`);
  lines.push(`            tool_key=${JSON.stringify(slot.canonicalToolKey)},`);
  lines.push(`            arg_path=${argKey},`);
  lines.push(`            reason="residual_llm",`);
  lines.push(`            allowed_values=None,`);
  lines.push(`            input_value=options.input,`);
  lines.push(`            slot_outputs=slot_outputs,`);
  lines.push(`        )`);
  lines.push(`    )`);
  lines.push(
    parent === undefined
      ? `    set_by_arg_path(args, ${argKey}, decided)`
      : `    merge_at_arg_path(args, ${JSON.stringify(parent)}, decided)`,
  );
  return lines;
}

/**
 * Compiles a ClusterReport into a zero-dependency Python 3.11+ async module (`workflow.py`).
 */
export function renderPythonWorkflow(
  cluster: ClusterReport,
  _report: ScanReport,
  options?: CompileWorkflowOptions,
): string {
  const manifest = buildWorkflowManifest(cluster, options);
  const waves = computeExecutionWaves(cluster.slots);
  const envByPlaceholder = new Map(manifest.requiredConstants.map((c) => [c.placeholder, c.envVar]));
  const hasConstants = manifest.requiredConstants.length > 0;

  const lines: string[] = [];
  lines.push(`"""Deterministic Workflow Module: Cluster ${commentText(cluster.clusterId)}`);
  lines.push(``);
  lines.push(`Generated by \`habaki blueprint\` (no trace values except safe literals, zero-dependency Python 3.11+ async).`);
  lines.push(`Enforced Readiness Tier: ${commentText(cluster.enforcedTier)}`);
  lines.push(`Canonical Skeleton:      ${commentText(cluster.canonicalSkeleton.join(" -> "))}`);
  lines.push(`Execution Waves:         ${describeWaves(manifest)}`);
  lines.push(`"""`);
  lines.push(``);
  lines.push(`from __future__ import annotations`);
  lines.push(``);
  lines.push(`import asyncio`);
  lines.push(`import copy`);
  lines.push(`import json`);
  lines.push(`import os`);
  lines.push(`import re`);
  lines.push(`from dataclasses import dataclass, field`);
  lines.push(`from typing import Any, Awaitable, Callable, Mapping, Protocol`);
  lines.push(``);
  lines.push(``);
  lines.push(`class ToolRuntime(Protocol):`);
  lines.push(`    async def call_tool(self, tool_key: str, args: dict[str, Any]) -> Any: ...`);
  lines.push(``);
  lines.push(``);
  lines.push(`@dataclass(frozen=True)`);
  lines.push(`class MicroDecideRequest:`);
  lines.push(`    slot_id: str`);
  lines.push(`    tool_key: str`);
  lines.push(`    arg_path: str`);
  lines.push(`    reason: str`);
  lines.push(`    allowed_values: list[Any] | None`);
  lines.push(`    input_value: Any`);
  lines.push(`    slot_outputs: dict[str, Any]`);
  lines.push(``);
  lines.push(``);
  lines.push(`@dataclass(frozen=True)`);
  lines.push(`class ApprovalGuardRequest:`);
  lines.push(`    slot_id: str`);
  lines.push(`    tool_key: str`);
  lines.push(`    side_effect: str`);
  lines.push(`    verified: bool`);
  lines.push(`    args: dict[str, Any]`);
  lines.push(``);
  lines.push(``);
  lines.push(`MicroDecideHandler = Callable[[MicroDecideRequest], Awaitable[Any]]`);
  lines.push(`ApprovalGuard = Callable[[ApprovalGuardRequest], bool | Awaitable[bool]]`);
  lines.push(`OptionalSlotPredicate = Callable[[str, str, dict[str, Any]], bool | Awaitable[bool]]`);
  lines.push(``);
  lines.push(``);
  lines.push(`class ApprovalDeniedError(RuntimeError):`);
  lines.push(`    def __init__(self, slot_id: str, tool_key: str, message: str | None = None) -> None:`);
  lines.push(`        super().__init__(message or f"Stage 3 approval denied or missing for guarded slot {slot_id} ({tool_key}).")`);
  lines.push(`        self.slot_id = slot_id`);
  lines.push(`        self.tool_key = tool_key`);
  lines.push(``);
  lines.push(``);
  lines.push(`class OutcomeUnknownError(RuntimeError):`);
  lines.push(`    def __init__(self, slot_id: str, tool_key: str, cause: BaseException) -> None:`);
  lines.push(`        super().__init__(f"Guarded slot {slot_id} ({tool_key}) failed with indeterminate outcome; halted closed without retry.")`);
  lines.push(`        self.slot_id = slot_id`);
  lines.push(`        self.tool_key = tool_key`);
  lines.push(`        self.cause = cause`);
  lines.push(``);
  lines.push(``);
  lines.push(`@dataclass(frozen=True)`);
  lines.push(`class WorkflowConstants:`);
  if (!hasConstants) {
    lines.push(`    pass`);
  } else {
    for (const c of manifest.requiredConstants) {
      lines.push(`    # Placeholder ${commentText(c.placeholder)} (bound args: ${commentText(c.argNames.join(", "))})`);
      lines.push(`    ${c.envVar}: ${pyValueTypeForConstant(c.valueType)}`);
    }
  }
  lines.push(``);
  lines.push(``);
  lines.push(`@dataclass(frozen=True)`);
  lines.push(`class WorkflowLimits:`);
  lines.push(`    max_pages: int | None = None`);
  lines.push(`    max_for_each_items: int | None = None`);
  lines.push(`    max_concurrency: int = 4`);
  lines.push(``);
  lines.push(``);
  lines.push(`@dataclass`);
  lines.push(`class WorkflowRunOptions:`);
  lines.push(`    runtime: ToolRuntime`);
  lines.push(`    input: Any`);
  if (hasConstants) {
    lines.push(`    constants: WorkflowConstants | None = None`);
  } else {
    lines.push(`    constants: WorkflowConstants = field(default_factory=WorkflowConstants)`);
  }
  lines.push(`    micro_decide: MicroDecideHandler | None = None`);
  lines.push(`    approval_guard: ApprovalGuard | None = None`);
  lines.push(`    should_run_optional_slot: OptionalSlotPredicate | None = None`);
  lines.push(`    limits: WorkflowLimits = field(default_factory=WorkflowLimits)`);
  lines.push(``);
  lines.push(``);
  lines.push(`@dataclass`);
  lines.push(`class WorkflowResult:`);
  lines.push(`    cluster_id: str`);
  lines.push(`    enforced_tier: str`);
  lines.push(`    executed_slot_ids: list[str]`);
  lines.push(`    skipped_slot_ids: list[str]`);
  lines.push(`    slot_outputs: dict[str, Any]`);
  lines.push(`    final_output: Any`);
  lines.push(``);
  lines.push(``);
  lines.push(`WORKFLOW_METADATA: dict[str, Any] = {`);
  lines.push(`    "cluster_id": ${JSON.stringify(manifest.clusterId)},`);
  lines.push(`    "tool_name": ${JSON.stringify(manifest.toolName)},`);
  lines.push(`    "enforced_tier": ${JSON.stringify(manifest.enforcedTier)},`);
  lines.push(`    "canonical_skeleton": ${JSON.stringify(manifest.canonicalSkeleton)},`);
  lines.push(`    "execution_waves": ${JSON.stringify(manifest.executionWaves)},`);
  lines.push(`    "has_guarded_slots": ${manifest.hasGuardedSlots ? "True" : "False"},`);
  lines.push(`    "has_micro_decide_hops": ${manifest.hasMicroDecideHops ? "True" : "False"},`);
  lines.push(`    "required_constants": ${JSON.stringify(manifest.requiredConstants.map((c) => c.envVar))},`);
  lines.push(`}`);
  lines.push(``);
  lines.push(``);
  lines.push(`def load_constants_from_env(env: Mapping[str, str] | None = None) -> WorkflowConstants:`);
  if (!hasConstants) {
    lines.push(`    _ = env`);
    lines.push(`    return WorkflowConstants()`);
  } else {
    lines.push(`    source = os.environ if env is None else env`);
    lines.push(`    missing: list[str] = []`);
    for (const c of manifest.requiredConstants) {
      lines.push(`    raw_${c.envVar} = source.get(${JSON.stringify(c.envVar)})`);
      lines.push(`    if raw_${c.envVar} is None or raw_${c.envVar} == "":`);
      lines.push(`        missing.append(${JSON.stringify(c.envVar)})`);
    }
    lines.push(`    if missing:`);
    lines.push(`        raise ValueError(f"Set the following workflow environment variables: {', '.join(missing)}")`);
    lines.push(`    return WorkflowConstants(`);
    for (const c of manifest.requiredConstants) {
      if (c.valueType === "number") {
        lines.push(`        ${c.envVar}=(float(raw_${c.envVar}) if "." in str(raw_${c.envVar}) else int(str(raw_${c.envVar}))),`);
      } else if (c.valueType === "array" || c.valueType === "object") {
        lines.push(`        ${c.envVar}=json.loads(str(raw_${c.envVar})),`);
      } else {
        lines.push(`        ${c.envVar}=str(raw_${c.envVar}),`);
      }
    }
    lines.push(`    )`);
  }
  lines.push(``);
  lines.push(``);
  lines.push(`_JSONPATH_RE = re.compile(r"""\\.([^.\\[\\]]+)|\\[(\\d+|\\*)\\]|\\["([^"]+)"\\]|\\['([^']+)'\\]""")`);
  lines.push(`_ARGPATH_RE = re.compile(r"([^.\\[\\]]+)|\\[(\\d+)\\]")`);
  lines.push(`_FORBIDDEN_KEYS = {"__proto__", "constructor", "prototype"}`);
  lines.push(``);
  lines.push(``);
  lines.push(`def get_by_json_path(root: Any, expr: str) -> Any:`);
  lines.push(`    if not expr or expr == "$":`);
  lines.push(`        return root`);
  lines.push(`    stripped = expr[1:] if expr.startswith("$") else expr`);
  lines.push(`    tokens: list[str | int] = []`);
  lines.push(`    for m in _JSONPATH_RE.finditer(stripped):`);
  lines.push(`        if m.group(1) is not None:`);
  lines.push(`            tokens.append(m.group(1))`);
  lines.push(`        elif m.group(2) is not None:`);
  lines.push(`            tokens.append("*" if m.group(2) == "*" else int(m.group(2)))`);
  lines.push(`        elif m.group(3) is not None:`);
  lines.push(`            tokens.append(m.group(3))`);
  lines.push(`        elif m.group(4) is not None:`);
  lines.push(`            tokens.append(m.group(4))`);
  lines.push(`    if not tokens:`);
  lines.push(`        return root`);
  lines.push(``);
  lines.push(`    def walk(curr: Any, idx: int) -> Any:`);
  lines.push(`        if curr is None:`);
  lines.push(`            return None`);
  lines.push(`        if idx >= len(tokens):`);
  lines.push(`            return curr`);
  lines.push(`        tok = tokens[idx]`);
  lines.push(`        if tok == "*":`);
  lines.push(`            items = curr if isinstance(curr, list) else (list(curr.values()) if isinstance(curr, dict) else [])`);
  lines.push(`            mapped: list[Any] = []`);
  lines.push(`            has_nested_star = "*" in tokens[idx + 1 :]`);
  lines.push(`            for item in items:`);
  lines.push(`                res = walk(item, idx + 1)`);
  lines.push(`                if isinstance(res, list) and has_nested_star:`);
  lines.push(`                    mapped.extend(res)`);
  lines.push(`                elif res is not None:`);
  lines.push(`                    mapped.append(res)`);
  lines.push(`            return mapped`);
  lines.push(`        if isinstance(tok, int):`);
  lines.push(`            return walk(curr[tok], idx + 1) if isinstance(curr, list) and 0 <= tok < len(curr) else None`);
  lines.push(`        if isinstance(curr, dict) and tok not in _FORBIDDEN_KEYS:`);
  lines.push(`            return walk(curr.get(tok), idx + 1)`);
  lines.push(`        return None`);
  lines.push(``);
  lines.push(`    return walk(root, 0)`);
  lines.push(``);
  lines.push(``);
  lines.push(`def set_by_arg_path(target: dict[str, Any], arg_path: str, value: Any) -> None:`);
  lines.push(`    if value is None:`);
  lines.push(`        return`);
  lines.push(`    if "[*]" in arg_path or "[\${" in arg_path:`);
  lines.push(`        raise ValueError(f"The report hides the key name in {arg_path!r}. Replace that path in this file with the real argument name.")`);
  lines.push(`    parts: list[str | int] = []`);
  lines.push(`    for m in _ARGPATH_RE.finditer(arg_path):`);
  lines.push(`        if m.group(1) is not None:`);
  lines.push(`            parts.append(m.group(1))`);
  lines.push(`        elif m.group(2) is not None:`);
  lines.push(`            parts.append(int(m.group(2)))`);
  lines.push(`    if not parts:`);
  lines.push(`        return`);
  lines.push(`    curr: Any = target`);
  lines.push(`    for i in range(len(parts) - 1):`);
  lines.push(`        seg = parts[i]`);
  lines.push(`        nxt = parts[i + 1]`);
  lines.push(`        if isinstance(seg, str) and seg in _FORBIDDEN_KEYS:`);
  lines.push(`            return`);
  lines.push(`        if isinstance(curr, list) and isinstance(seg, int):`);
  lines.push(`            while len(curr) <= seg:`);
  lines.push(`                curr.append(None)`);
  lines.push(`            if not isinstance(curr[seg], (dict, list)):`);
  lines.push(`                curr[seg] = [] if isinstance(nxt, int) else {}`);
  lines.push(`            curr = curr[seg]`);
  lines.push(`        elif isinstance(curr, dict):`);
  lines.push(`            if not isinstance(curr.get(seg), (dict, list)):`);
  lines.push(`                curr[seg] = [] if isinstance(nxt, int) else {}`);
  lines.push(`            curr = curr[seg]`);
  lines.push(`    last = parts[-1]`);
  lines.push(`    if isinstance(last, str) and last in _FORBIDDEN_KEYS:`);
  lines.push(`        return`);
  lines.push(`    if isinstance(curr, list) and isinstance(last, int):`);
  lines.push(`        while len(curr) <= last:`);
  lines.push(`            curr.append(None)`);
  lines.push(`        curr[last] = value`);
  lines.push(`    elif isinstance(curr, dict):`);
  lines.push(`        curr[last] = value`);
  lines.push(``);
  lines.push(``);
  lines.push(`def merge_at_arg_path(target: dict[str, Any], parent_path: str, values: Any) -> None:`);
  lines.push(`    if not isinstance(values, dict):`);
  lines.push(`        raise ValueError(f"micro_decide must return a dict of named values for {parent_path or 'the tool input'!r}.")`);
  lines.push(`    parent = get_by_json_path(target, "$." + parent_path) if parent_path else target`);
  lines.push(`    if not isinstance(parent, dict):`);
  lines.push(`        parent = {}`);
  lines.push(`        set_by_arg_path(target, parent_path, parent)`);
  lines.push(`    for key, value in values.items():`);
  lines.push(`        if key not in _FORBIDDEN_KEYS:`);
  lines.push(`            parent[key] = value`);
  lines.push(``);
  lines.push(``);
  lines.push(`def is_allowed_selection(chosen: Any, allowed_values: list[Any]) -> bool:`);
  lines.push(`    chosen_json = json.dumps(chosen, sort_keys=True, default=str)`);
  lines.push(`    return any(v == chosen or str(v) == str(chosen) or json.dumps(v, sort_keys=True, default=str) == chosen_json for v in allowed_values)`);
  lines.push(``);
  lines.push(``);
  lines.push(`def extract_next_cursor(page_result: Any, next_cursor_path: str | None = None) -> Any:`);
  lines.push(`    if next_cursor_path:`);
  lines.push(`        return get_by_json_path(page_result, next_cursor_path)`);
  lines.push(`    for candidate in ("$.next_cursor", "$.nextCursor", "$.cursor", "$.nextPageToken", "$.meta.cursor", "$.response_metadata.next_cursor"):`);
  lines.push(`        found = get_by_json_path(page_result, candidate)`);
  lines.push(`        if found is not None and found != "":`);
  lines.push(`            return found`);
  lines.push(`    return None`);
  lines.push(``);
  lines.push(``);
  lines.push(`async def _maybe_await(val: Any) -> Any:`);
  lines.push(`    if hasattr(val, "__await__"):`);
  lines.push(`        return await val`);
  lines.push(`    return val`);
  lines.push(``);
  lines.push(``);
  lines.push(`async def _invoke_slot(`);
  lines.push(`    options: WorkflowRunOptions,`);
  lines.push(`    slot_id: str,`);
  lines.push(`    tool_key: str,`);
  lines.push(`    side_effect: str,`);
  lines.push(`    verified: bool,`);
  lines.push(`    args: dict[str, Any],`);
  lines.push(`) -> Any:`);
  lines.push(`    is_guarded = (not verified) or (side_effect != "read_only")`);
  lines.push(`    if is_guarded:`);
  lines.push(`        if options.approval_guard is None:`);
  lines.push(`            raise ApprovalDeniedError(slot_id, tool_key)`);
  lines.push(`        approved = await _maybe_await(`);
  lines.push(`            options.approval_guard(`);
  lines.push(`                ApprovalGuardRequest(`);
  lines.push(`                    slot_id=slot_id,`);
  lines.push(`                    tool_key=tool_key,`);
  lines.push(`                    side_effect=side_effect,`);
  lines.push(`                    verified=verified,`);
  lines.push(`                    args=args,`);
  lines.push(`                )`);
  lines.push(`            )`);
  lines.push(`        )`);
  lines.push(`        if not approved:`);
  lines.push(`            raise ApprovalDeniedError(slot_id, tool_key)`);
  lines.push(`        try:`);
  lines.push(`            return await options.runtime.call_tool(tool_key, args)`);
  lines.push(`        except BaseException as exc:`);
  lines.push(`            raise OutcomeUnknownError(slot_id, tool_key, exc) from exc`);
  lines.push(`    return await options.runtime.call_tool(tool_key, args)`);
  lines.push(``);
  lines.push(``);

  // Per-slot functions
  for (const slot of cluster.slots) {
    const fnName = safeIdentifier(slot.slotId, "_exec");
    const isRead = isStage1ReadSlot(slot);
    lines.push(`async def ${fnName}(`);
    lines.push(`    options: WorkflowRunOptions,`);
    lines.push(`    constants: WorkflowConstants,`);
    lines.push(`    slot_outputs: dict[str, Any],`);
    lines.push(`    executed_slot_ids: list[str],`);
    lines.push(`    skipped_slot_ids: list[str],`);
    lines.push(`) -> None:`);
    lines.push(`    _ = constants`);

    if (slot.isOptional) {
      lines.push(`    if options.should_run_optional_slot is not None:`);
      lines.push(`        should_run = bool(await _maybe_await(options.should_run_optional_slot(${JSON.stringify(slot.slotId)}, ${JSON.stringify(slot.canonicalToolKey)}, slot_outputs)))`);
      lines.push(`    else:`);
      lines.push(`        should_run = ${isRead ? "True" : "False"}`);
      lines.push(`    if not should_run:`);
      lines.push(`        skipped_slot_ids.append(${JSON.stringify(slot.slotId)})`);
      lines.push(`        return`);
    } else {
      lines.push(`    _ = skipped_slot_ids`);
    }

    lines.push(`    args: dict[str, Any] = {}`);
    for (const b of bindingsToEmit(slot)) {
      lines.push(...emitPyBindingExpr(slot, b, envByPlaceholder));
    }

    if (slot.node.kind === "WhilePaginate") {
      const defaultMaxPages = Math.max(slot.node.maxPages * 2, 10);
      lines.push(`    max_pages = options.limits.max_pages if options.limits.max_pages is not None else ${defaultMaxPages}`);
      lines.push(`    pages: list[Any] = []`);
      if (slot.node.mode === "offset_page") {
        lines.push(`    for page in range(max_pages):`);
        lines.push(`        page_args = copy.deepcopy(args)`);
        lines.push(`        set_by_arg_path(page_args, ${JSON.stringify(slot.node.cursorArg)}, page + 1)`);
        lines.push(
          `        res = await _invoke_slot(options, ${JSON.stringify(slot.slotId)}, ${JSON.stringify(slot.canonicalToolKey)}, ${JSON.stringify(slot.policy.sideEffect)}, ${slot.policy.verified ? "True" : "False"}, page_args)`,
        );
        lines.push(`        pages.append(res)`);
        lines.push(`        if res is None or (isinstance(res, list) and len(res) == 0):`);
        lines.push(`            break`);
        lines.push(`        next_token = extract_next_cursor(res, ${slot.node.nextCursorPath ? JSON.stringify(slot.node.nextCursorPath) : "None"})`);
        lines.push(`        if next_token is None or next_token is False:`);
        lines.push(`            break`);
      } else {
        lines.push(`    seen_cursors: set[str] = set()`);
        lines.push(`    cursor: Any = None`);
        lines.push(`    for _page in range(max_pages):`);
        lines.push(`        page_args = copy.deepcopy(args)`);
        lines.push(`        if cursor is not None:`);
        lines.push(`            set_by_arg_path(page_args, ${JSON.stringify(slot.node.cursorArg)}, cursor)`);
        lines.push(
          `        res = await _invoke_slot(options, ${JSON.stringify(slot.slotId)}, ${JSON.stringify(slot.canonicalToolKey)}, ${JSON.stringify(slot.policy.sideEffect)}, ${slot.policy.verified ? "True" : "False"}, page_args)`,
        );
        lines.push(`        pages.append(res)`);
        lines.push(`        next_cursor = extract_next_cursor(res, ${slot.node.nextCursorPath ? JSON.stringify(slot.node.nextCursorPath) : "None"})`);
        lines.push(`        if next_cursor is None or next_cursor == "":`);
        lines.push(`            break`);
        lines.push(`        cursor_key = str(next_cursor)`);
        lines.push(`        if cursor_key in seen_cursors:`);
        lines.push(`            raise RuntimeError(${JSON.stringify(`Pagination cursor cycle detected on ${slot.slotId} (${slot.canonicalToolKey}).`)})`);
        lines.push(`        seen_cursors.add(cursor_key)`);
        lines.push(`        cursor = next_cursor`);
      }
      lines.push(`    slot_outputs[${JSON.stringify(slot.slotId)}] = pages`);
    } else if (slot.node.kind === "ForEach") {
      const defaultMaxItems = Math.max(slot.node.maxItems * 2, 25);
      lines.push(`    raw_items = get_by_json_path(slot_outputs.get(${JSON.stringify(slot.node.sourceSlotId)}), ${JSON.stringify(slot.node.sourceArrayPath)})`);
      lines.push(`    item_list = raw_items if isinstance(raw_items, list) else ([raw_items] if raw_items is not None else [])`);
      lines.push(`    max_items = options.limits.max_for_each_items if options.limits.max_for_each_items is not None else ${defaultMaxItems}`);
      lines.push(`    bounded_items = item_list[:max_items]`);
      if (slot.node.observedParallel && isRead) {
        lines.push(`    sem = asyncio.Semaphore(max(1, options.limits.max_concurrency))`);
        lines.push(`    async def _run_item(item: Any) -> Any:`);
        lines.push(`        async with sem:`);
        lines.push(`            iter_args = copy.deepcopy(args)`);
        lines.push(`            set_by_arg_path(iter_args, ${JSON.stringify(slot.node.itemArgPath)}, item)`);
        lines.push(
          `            return await _invoke_slot(options, ${JSON.stringify(slot.slotId)}, ${JSON.stringify(slot.canonicalToolKey)}, ${JSON.stringify(slot.policy.sideEffect)}, ${slot.policy.verified ? "True" : "False"}, iter_args)`,
        );
        lines.push(`    slot_outputs[${JSON.stringify(slot.slotId)}] = list(await asyncio.gather(*(_run_item(it) for it in bounded_items)))`);
      } else {
        lines.push(`    results: list[Any] = []`);
        lines.push(`    for item in bounded_items:`);
        lines.push(`        iter_args = copy.deepcopy(args)`);
        lines.push(`        set_by_arg_path(iter_args, ${JSON.stringify(slot.node.itemArgPath)}, item)`);
        lines.push(
          `        results.append(await _invoke_slot(options, ${JSON.stringify(slot.slotId)}, ${JSON.stringify(slot.canonicalToolKey)}, ${JSON.stringify(slot.policy.sideEffect)}, ${slot.policy.verified ? "True" : "False"}, iter_args))`,
        );
        lines.push(`    slot_outputs[${JSON.stringify(slot.slotId)}] = results`);
      }
    } else {
      lines.push(
        `    slot_outputs[${JSON.stringify(slot.slotId)}] = await _invoke_slot(options, ${JSON.stringify(slot.slotId)}, ${JSON.stringify(slot.canonicalToolKey)}, ${JSON.stringify(slot.policy.sideEffect)}, ${slot.policy.verified ? "True" : "False"}, args)`,
      );
    }

    lines.push(`    executed_slot_ids.append(${JSON.stringify(slot.slotId)})`);
    lines.push(``);
    lines.push(``);
  }

  lines.push(`async def run_workflow(options: WorkflowRunOptions) -> WorkflowResult:`);
  if (hasConstants) {
    lines.push(`    if options.constants is None:`);
    lines.push(`        raise ValueError("Missing required WorkflowConstants on options.constants (use load_constants_from_env()).")`);
    lines.push(`    constants = options.constants`);
  } else {
    lines.push(`    constants = options.constants`);
  }
  lines.push(`    slot_outputs: dict[str, Any] = {}`);
  lines.push(`    executed_slot_ids: list[str] = []`);
  lines.push(`    skipped_slot_ids: list[str] = []`);
  lines.push(``);

  waves.forEach((wave, idx) => {
    lines.push(`    # Wave ${idx + 1}: ${commentText(wave.map((s) => `${s.slotId} (${s.canonicalToolKey})`).join(" | "))}`);
    if (wave.length === 1) {
      const fnName = safeIdentifier(wave[0]!.slotId, "_exec");
      lines.push(`    await ${fnName}(options, constants, slot_outputs, executed_slot_ids, skipped_slot_ids)`);
    } else {
      lines.push(`    await asyncio.gather(`);
      for (const s of wave) {
        const fnName = safeIdentifier(s.slotId, "_exec");
        lines.push(`        ${fnName}(options, constants, slot_outputs, executed_slot_ids, skipped_slot_ids),`);
      }
      lines.push(`    )`);
    }
    lines.push(``);
  });

  lines.push(`    final_output = slot_outputs.get(executed_slot_ids[-1]) if executed_slot_ids else None`);
  lines.push(`    return WorkflowResult(`);
  lines.push(`        cluster_id=WORKFLOW_METADATA["cluster_id"],`);
  lines.push(`        enforced_tier=WORKFLOW_METADATA["enforced_tier"],`);
  lines.push(`        executed_slot_ids=executed_slot_ids,`);
  lines.push(`        skipped_slot_ids=skipped_slot_ids,`);
  lines.push(`        slot_outputs=slot_outputs,`);
  lines.push(`        final_output=final_output,`);
  lines.push(`    )`);
  lines.push(``);

  return lines.join("\n");
}

/**
 * Generates a ready-to-register MCP tool wrapper (`mcp-tool.ts`) around `./workflow.js`
 * that turns a repeating multi-turn agent loop into a single deterministic MCP tool call.
 */
export function renderMcpToolWrapper(
  cluster: ClusterReport,
  _report: ScanReport,
  options?: CompileWorkflowOptions,
): string {
  const manifest = buildWorkflowManifest(cluster, options);
  const inputSchema = deriveRootInputSchema(manifest.inputPaths);
  const allReadOnly = !manifest.hasGuardedSlots;
  const hasConstants = manifest.requiredConstants.length > 0;
  const dropNote =
    cluster.latency.projectedLatencyDropPct !== null
      ? ` (projected -${cluster.latency.projectedLatencyDropPct}% latency vs. LLM loop)`
      : "";

  const lines: string[] = [];
  lines.push(`/**`);
  lines.push(` * Ready-to-register MCP Tool Wrapper: Cluster ${commentText(cluster.clusterId)}`);
  lines.push(` * Generated by \`habaki blueprint\` (no trace values, zero-dependency TypeScript ESM).`);
  lines.push(` * Exposes the compiled deterministic workflow as a single MCP tool call.`);
  lines.push(` */`);
  lines.push(``);
  lines.push(`import {`);
  if (hasConstants) {
    lines.push(`  loadConstantsFromEnv,`);
  }
  lines.push(`  runWorkflow,`);
  lines.push(`  WORKFLOW_METADATA,`);
  lines.push(`  type ApprovalGuard,`);
  lines.push(`  type MicroDecideHandler,`);
  lines.push(`  type OptionalSlotPredicate,`);
  lines.push(`  type ToolRuntime,`);
  lines.push(`  type WorkflowConstants,`);
  lines.push(`  type WorkflowLimits,`);
  lines.push(`  type WorkflowResult,`);
  lines.push(`} from "./workflow.js";`);
  lines.push(``);
  lines.push(`export interface McpToolCallResult {`);
  lines.push(`  content: Array<{ type: "text"; text: string }>;`);
  lines.push(`  structuredContent?: WorkflowResult;`);
  lines.push(`  isError?: boolean;`);
  lines.push(`}`);
  lines.push(``);
  lines.push(`export const MCP_TOOL_DEFINITION = {`);
  lines.push(`  name: ${JSON.stringify(manifest.toolName)},`);
  lines.push(
    `  description: ${JSON.stringify(
      `Run workflow ${cluster.clusterId} (${cluster.canonicalSkeleton.join(" -> ")})${dropNote}. ${allReadOnly ? "All steps are verified read-only." : "Some steps require approval."}`,
    )},`,
  );
  lines.push(`  annotations: {`);
  lines.push(`    readOnlyHint: ${allReadOnly ? "true" : "false"},`);
  lines.push(`    destructiveHint: ${allReadOnly ? "false" : "true"},`);
  lines.push(`    idempotentHint: ${allReadOnly ? "true" : "false"},`);
  lines.push(`    openWorldHint: false,`);
  lines.push(`  },`);
  lines.push(`  inputSchema: ${JSON.stringify(
    {
      type: "object",
      additionalProperties: inputSchema.mode === "empty",
      ...(inputSchema.required.length > 0 ? { required: inputSchema.required } : {}),
      properties: inputSchema.properties,
    },
    null,
    4,
  ).replace(/\n/g, "\n  ")},`);
  lines.push(`} as const;`);
  lines.push(``);
  lines.push(`export interface CreateMcpWorkflowToolDeps {`);
  lines.push(`  runtime: ToolRuntime;`);
  lines.push(`  constants?: WorkflowConstants;`);
  lines.push(`  microDecide?: MicroDecideHandler;`);
  lines.push(`  approvalGuard?: ApprovalGuard;`);
  lines.push(`  shouldRunOptionalSlot?: OptionalSlotPredicate;`);
  lines.push(`  limits?: WorkflowLimits;`);
  lines.push(`}`);
  lines.push(``);
  lines.push(`export function createMcpWorkflowTool(deps: CreateMcpWorkflowToolDeps): {`);
  lines.push(`  definition: typeof MCP_TOOL_DEFINITION;`);
  lines.push(`  metadata: typeof WORKFLOW_METADATA;`);
  lines.push(`  handler: (rawArgs: Record<string, unknown>) => Promise<McpToolCallResult>;`);
  lines.push(`} {`);
  lines.push(`  return {`);
  lines.push(`    definition: MCP_TOOL_DEFINITION,`);
  lines.push(`    metadata: WORKFLOW_METADATA,`);
  lines.push(`    handler: async (rawArgs: Record<string, unknown>): Promise<McpToolCallResult> => {`);
  lines.push(`      try {`);
  lines.push(
    `        const constants = deps.constants ?? ${hasConstants ? "loadConstantsFromEnv()" : "({} as WorkflowConstants)"};`,
  );
  if (inputSchema.mode === "scalar") {
    lines.push(`        const workflowInput = rawArgs["input"];`);
  } else {
    lines.push(`        const workflowInput = rawArgs ?? {};`);
  }
  lines.push(`        const result = await runWorkflow({`);
  lines.push(`          runtime: deps.runtime,`);
  lines.push(`          input: workflowInput,`);
  lines.push(`          constants,`);
  lines.push(`          microDecide: deps.microDecide,`);
  lines.push(`          approvalGuard: deps.approvalGuard,`);
  lines.push(`          shouldRunOptionalSlot: deps.shouldRunOptionalSlot,`);
  lines.push(`          limits: deps.limits,`);
  lines.push(`        });`);
  lines.push(`        return {`);
  lines.push(`          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],`);
  lines.push(`          structuredContent: result,`);
  lines.push(`        };`);
  lines.push(`      } catch (err) {`);
  lines.push(`        return {`);
  lines.push(`          content: [{ type: "text", text: \`Workflow \${WORKFLOW_METADATA.clusterId} failed: \${(err as Error).message}\` }],`);
  lines.push(`          isError: true,`);
  lines.push(`        };`);
  lines.push(`      }`);
  lines.push(`    },`);
  lines.push(`  };`);
  lines.push(`}`);
  lines.push(``);

  return lines.join("\n");
}

function inferClusterRuntimeTargets(cluster: ClusterReport): {
  mcpServers: string[];
  cliTools: string[];
  otherTools: string[];
} {
  const mcpServers = new Set<string>();
  const cliTools = new Set<string>();
  const otherTools = new Set<string>();

  for (const slot of cluster.slots) {
    const key = slot.canonicalToolKey;
    if (key.startsWith("cli:")) {
      cliTools.add(key);
    } else if (key.startsWith("mcp__")) {
      const rest = key.slice(5);
      const sep = rest.indexOf("__");
      if (sep > 0) mcpServers.add(rest.slice(0, sep));
      else otherTools.add(key);
    } else {
      otherTools.add(key);
    }
  }
  return {
    mcpServers: [...mcpServers].sort(),
    cliTools: [...cliTools].sort(),
    otherTools: [...otherTools].sort(),
  };
}

/**
 * Generates a standalone, zero-dependency MCP runtime wiring file (`mcp-runtime.ts`)
 * pre-populated with the exact MCP servers and local tool keys referenced by the cluster.
 */
export function renderMcpRuntimeAdapter(
  cluster: ClusterReport,
  _report: ScanReport,
  options?: CompileWorkflowOptions,
): string {
  const manifest = buildWorkflowManifest(cluster, options);
  const targets = inferClusterRuntimeTargets(cluster);
  const allToolKeys = [...new Set(cluster.slots.map((s) => s.canonicalToolKey))].sort();

  const lines: string[] = [];
  lines.push(`/**`);
  lines.push(` * Standalone MCP ToolRuntime Adapter: Cluster ${commentText(cluster.clusterId)}`);
  lines.push(` * Generated by \`habaki blueprint\` (no trace values, zero external dependencies).`);
  lines.push(` *`);
  lines.push(` * Wire your Streamable HTTP MCP endpoints or custom local handlers here to execute`);
  lines.push(` * \`workflow.ts\` / \`mcp-tool.ts\` directly (or import \`createMultiServerMcpRuntime\` from "habaki").`);
  lines.push(` */`);
  lines.push(``);
  lines.push(`import type { ToolRuntime } from "./workflow.js";`);
  lines.push(``);
  lines.push(`export interface HttpMcpEndpointConfig {`);
  lines.push(`  url: string;`);
  lines.push(`  headers?: Record<string, string>;`);
  lines.push(`  timeoutMs?: number;`);
  lines.push(`}`);
  lines.push(``);
  lines.push(`export interface WorkflowRuntimeConfig {`);
  lines.push(`  /** Streamable HTTP MCP endpoints keyed by server name (e.g. ${targets.mcpServers.length > 0 ? targets.mcpServers.map((s) => `"${commentText(s)}"`).join(", ") : '"default"'}). */`);
  lines.push(`  mcpServers?: Record<string, HttpMcpEndpointConfig>;`);
  lines.push(`  /** Direct async handlers for local/non-MCP tools (${allToolKeys.map((k) => `"${commentText(k)}"`).join(", ")}). */`);
  lines.push(`  localHandlers?: Record<string, (args: Record<string, unknown>) => Promise<unknown>>;`);
  lines.push(`  /** Explicit canonical toolKey -> { server, remoteToolName } overrides. */`);
  lines.push(`  toolRouteMap?: Record<string, { server: string; remoteToolName: string }>;`);
  lines.push(`}`);
  lines.push(``);
  lines.push(`export const EXPECTED_WORKFLOW_TOOLS = ${JSON.stringify(
    {
      toolName: manifest.toolName,
      mcpServers: targets.mcpServers,
      cliTools: targets.cliTools,
      otherTools: targets.otherTools,
      allToolKeys,
    },
    null,
    2,
  )} as const;`);
  lines.push(``);
  lines.push(`function unwrapMcpResult(raw: unknown, serverName: string, toolName: string): unknown {`);
  lines.push(`  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;`);
  lines.push(`  const obj = raw as Record<string, unknown>;`);
  lines.push(`  const content = Array.isArray(obj["content"]) ? obj["content"] : [];`);
  lines.push(`  const texts = content`);
  lines.push(`    .filter((b) => b && typeof b === "object" && (b as Record<string, unknown>)["type"] === "text")`);
  lines.push(`    .map((b) => String((b as Record<string, unknown>)["text"] ?? ""));`);
  lines.push(`  const joined = texts.join("\\n").trim();`);
  lines.push(`  if (obj["isError"] === true) {`);
  lines.push(`    throw new Error(\`MCP tool "\${toolName}" on "\${serverName}" failed: \${joined || "isError=true"}\`);`);
  lines.push(`  }`);
  lines.push(`  if ("structuredContent" in obj && obj["structuredContent"] !== undefined) {`);
  lines.push(`    return obj["structuredContent"];`);
  lines.push(`  }`);
  lines.push(`  if (texts.length > 0) {`);
  lines.push(`    if (joined.startsWith("{") || joined.startsWith("[")) {`);
  lines.push(`      try { return JSON.parse(joined); } catch { return joined; }`);
  lines.push(`    }`);
  lines.push(`    return joined;`);
  lines.push(`  }`);
  lines.push(`  return raw;`);
  lines.push(`}`);
  lines.push(``);
  lines.push(`export function createWorkflowHttpRuntime(config: WorkflowRuntimeConfig): ToolRuntime {`);
  lines.push(`  const servers = config.mcpServers ?? {};`);
  lines.push(`  const sessions = new Map<string, string>();`);
  lines.push(`  let rpcId = 1;`);
  lines.push(``);
  lines.push(`  async function callHttpMcp(serverName: string, remoteTool: string, args: Record<string, unknown>): Promise<unknown> {`);
  lines.push(`    const endpoint = servers[serverName];`);
  lines.push(`    if (!endpoint) {`);
  lines.push(`      throw new Error(\`No MCP endpoint configured for server "\${serverName}".\`);`);
  lines.push(`    }`);
  lines.push(`    const headers: Record<string, string> = {`);
  lines.push(`      "Content-Type": "application/json",`);
  lines.push(`      Accept: "application/json",`);
  lines.push(`      ...(endpoint.headers ?? {}),`);
  lines.push(`    };`);
  lines.push(`    const sid = sessions.get(serverName);`);
  lines.push(`    if (sid) headers["Mcp-Session-Id"] = sid;`);
  lines.push(`    const res = await fetch(endpoint.url, {`);
  lines.push(`      method: "POST",`);
  lines.push(`      redirect: "error",`);
  lines.push(`      headers,`);
  lines.push(`      body: JSON.stringify({`);
  lines.push(`        jsonrpc: "2.0",`);
  lines.push(`        id: rpcId++,`);
  lines.push(`        method: "tools/call",`);
  lines.push(`        params: { name: remoteTool, arguments: args },`);
  lines.push(`      }),`);
  lines.push(`      signal: AbortSignal.timeout(endpoint.timeoutMs ?? 30_000),`);
  lines.push(`    });`);
  lines.push(`    const nextSid = res.headers.get("mcp-session-id");`);
  lines.push(`    if (nextSid) sessions.set(serverName, nextSid);`);
  lines.push(`    if (!res.ok) {`);
  lines.push(`      throw new Error(\`MCP HTTP call to "\${serverName}/\${remoteTool}" failed with HTTP \${res.status}.\`);`);
  lines.push(`    }`);
  lines.push(`    const envelope = (await res.json()) as { result?: unknown; error?: { message?: string } };`);
  lines.push(`    if (envelope.error) {`);
  lines.push(`      throw new Error(\`MCP request failed on "\${serverName}": \${envelope.error.message ?? "unknown"}\`);`);
  lines.push(`    }`);
  lines.push(`    return unwrapMcpResult(envelope.result, serverName, remoteTool);`);
  lines.push(`  }`);
  lines.push(``);
  lines.push(`  return {`);
  lines.push(`    async callTool(toolKey: string, args: Record<string, unknown>): Promise<unknown> {`);
  lines.push(`      const local = config.localHandlers?.[toolKey];`);
  lines.push(`      if (local) return local(args);`);
  lines.push(`      const explicit = config.toolRouteMap?.[toolKey];`);
  lines.push(`      if (explicit) return callHttpMcp(explicit.server, explicit.remoteToolName, args);`);
  lines.push(`      if (toolKey.startsWith("mcp__")) {`);
  lines.push(`        const rest = toolKey.slice(5);`);
  lines.push(`        const sep = rest.indexOf("__");`);
  lines.push(`        if (sep > 0) {`);
  lines.push(`          return callHttpMcp(rest.slice(0, sep), rest.slice(sep + 2), args);`);
  lines.push(`        }`);
  lines.push(`      }`);
  lines.push(`      for (const srv of Object.keys(servers)) {`);
  lines.push(`        if (toolKey.startsWith(\`\${srv}_\`) || toolKey.startsWith(\`\${srv}-\`)) {`);
  lines.push(`          return callHttpMcp(srv, toolKey.slice(srv.length + 1), args);`);
  lines.push(`        }`);
  lines.push(`      }`);
  lines.push(`      throw new Error(\`No handler or MCP server configured for tool "\${toolKey}".\`);`);
  lines.push(`    },`);
  lines.push(`  };`);
  lines.push(`}`);
  lines.push(``);
  return lines.join("\n");
}

/**
 * Compiles the full PII-free blueprint & runnable code bundle for a cluster in memory.
 */
export function compileClusterBlueprintBundle(
  cluster: ClusterReport,
  report: ScanReport,
  options?: CompileWorkflowOptions,
): CompiledBlueprintBundle {
  const manifest = buildWorkflowManifest(cluster, options);
  return {
    clusterId: cluster.clusterId,
    toolName: manifest.toolName,
    markdown: renderClusterBlueprint(cluster, report),
    typescript: renderTypescriptWorkflow(cluster, report, options),
    python: renderPythonWorkflow(cluster, report, options),
    mcpTool: renderMcpToolWrapper(cluster, report, options),
    mcpRuntime: renderMcpRuntimeAdapter(cluster, report, options),
    manifest,
  };
}

/**
 * Writes selected blueprint artifact(s) to disk.
 * - When `outArg` ends with `.md` and format is `"md"` (or omitted), writes that single `.md` file.
 * - When `outArg` ends with `.ts`, `.py`, or `.json` matching an explicit single format, writes that single file.
 * - Otherwise treats `outArg` as an output directory and writes the requested artifact(s) inside it.
 */
export async function writeBlueprintBundle(
  bundle: CompiledBlueprintBundle,
  outArg: string,
  format: BlueprintFormat = "all",
): Promise<WrittenBlueprintBundle> {
  const lower = outArg.toLowerCase();

  if (format === "md" || (format === "all" && lower.endsWith(".md"))) {
    const target = resolveBlueprintOutPath(outArg);
    const dir = path.dirname(target);
    await writePrivateFile(target, bundle.markdown);
    return { outDir: dir, files: [target] };
  }

  if (format === "ts" && lower.endsWith(".ts")) {
    const dir = path.dirname(outArg);
    await writePrivateFile(outArg, bundle.typescript);
    return { outDir: dir, files: [outArg] };
  }

  if (format === "py" && lower.endsWith(".py")) {
    const dir = path.dirname(outArg);
    await writePrivateFile(outArg, bundle.python);
    return { outDir: dir, files: [outArg] };
  }

  if (format === "manifest" && lower.endsWith(".json")) {
    const dir = path.dirname(outArg);
    await writePrivateJson(outArg, bundle.manifest);
    return { outDir: dir, files: [outArg] };
  }

  const files: string[] = [];

  const writeOne = async (filename: string, content: string) => {
    const target = path.join(outArg, filename);
    await writePrivateFile(target, content);
    files.push(target);
  };

  if (format === "all") {
    await writeOne("BLUEPRINT.md", bundle.markdown);
    await writeOne("workflow.ts", bundle.typescript);
    await writeOne("workflow.py", bundle.python);
    await writeOne("mcp-tool.ts", bundle.mcpTool);
    await writeOne("mcp-runtime.ts", bundle.mcpRuntime);
    await writeOne("manifest.json", JSON.stringify(bundle.manifest, null, 2) + "\n");
  } else if (format === "ts") {
    await writeOne("workflow.ts", bundle.typescript);
  } else if (format === "py") {
    await writeOne("workflow.py", bundle.python);
  } else if (format === "mcp") {
    await writeOne("workflow.ts", bundle.typescript);
    await writeOne("mcp-tool.ts", bundle.mcpTool);
    await writeOne("mcp-runtime.ts", bundle.mcpRuntime);
  } else if (format === "manifest") {
    await writeOne("manifest.json", JSON.stringify(bundle.manifest, null, 2) + "\n");
  }

  return { outDir: outArg, files };
}
