import { isGoodRead, isIdField } from "../analyze/check.js";
import { flattenObjectLeaves } from "../analyze/loops.js";
import { checkPreparingStep, hasPrepared, usedCalls } from "../analyze/preparing-steps.js";
import { ScanPrivacySession } from "../analyze/redact.js";
import { countDistinct, isSameValue } from "../analyze/notation.js";
import { anyLeaf } from "../analyze/same-value.js";
import { withoutTurnedDown } from "../analyze/step-replies.js";
import { preparingRole, type PreparingRole } from "../ingest/tool-names.js";
import type { PreparingStep, WorkflowContract } from "../ir/contract.js";
import type { NormalizedStep, NormalizedTrace } from "../ir/trace.js";
import { inputArgumentsOf, isCorrelatableScalar, namesRecord, normalizeWildcardPath } from "./review.js";

/** A tool, other than a lookup, whose reply first showed a value that the action needs. */
export interface Preparer {
  tool: string;
  role: Exclude<PreparingRole, "reads">;
  resultPath: string;
  /** Its calls in each run that returned such a value. */
  calls: NormalizedStep[][];
}

const rootSteps = (run: NormalizedTrace): NormalizedStep[] => run.steps.filter(s => s.agentScopeId === "root");
const holds = (data: unknown, value: unknown): boolean => anyLeaf(data, leaf => isSameValue(leaf, value));

/** The config settles an unclear name. It doesn't overrule a clear one: marking `preview_transfer` as read-only lets it run twice, and it still has to preview the right transfer. */
function roleOf({ canonicalToolKey, mcpServer, policy: { sideEffect, verified } }: NormalizedStep): PreparingRole {
  const role = preparingRole(canonicalToolKey, mcpServer);
  if (sideEffect === "mutating") return role === "prepares" ? role : "makes";
  return role === "unclear" && verified && sideEffect === "read_only" ? "reads" : role;
}

/** Where a call's reply has a value that is new in this run and that one of the later calls sends. */
function newValues(call: NormalizedStep, earlier: NormalizedStep[], later: NormalizedStep[], run: NormalizedTrace, privacy: ScanPrivacySession): Map<string, unknown> {
  const found = new Map<string, unknown>();
  for (const { value, pathSegments } of flattenObjectLeaves(call.output, [], 6)) {
    if (!isCorrelatableScalar(value) || !later.some(step => holds(step.input, value))) continue;
    if (holds(call.input, value) || holds(run.rootInput, value) || earlier.some(step => holds(step.output, value))) continue;
    const path = normalizeWildcardPath(pathSegments, privacy);
    if (path && !found.has(path)) found.set(path, value);
  }
  return found;
}

/**
 * Every tool that the action depends on in all runs and that isn't a lookup: create_invoice before send_invoice, also
 * when get_invoice reads the new invoice in between.
 */
export function findPreparers(action: string, runs: NormalizedTrace[]): Preparer[] {
  const privacy = new ScanPrivacySession();
  const perRun = runs.map(run => {
    const steps = rootSteps(run);
    const at = steps.findIndex(s => s.canonicalToolKey === action);
    const needed = steps.slice(at, at + 1);
    const found = new Map<string, Map<string, unknown>>();
    for (let i = at - 1; i >= 0; i--) {
      const step = steps[i]!;
      if (step.canonicalToolKey === action || !isGoodRead(step)) continue;
      const values = newValues(step, steps.slice(0, i), needed, run, privacy);
      if (!values.size) continue;
      needed.push(step);
      found.set(step.canonicalToolKey, new Map([...values, ...found.get(step.canonicalToolKey) ?? []]));
    }
    return found;
  });
  return [...perRun[0]?.keys() ?? []].reverse().flatMap((tool): Preparer[] => {
    const first = rootSteps(runs[0]!).find(s => s.canonicalToolKey === tool)!;
    const role = roleOf(first);
    if (role === "reads" || privacy.sanitizeLabel(tool, "tool") !== tool) return [];
    const paths = [...perRun[0]!.get(tool)!.keys()].filter(path => {
      const values = perRun.map(found => found.get(tool)?.get(path));
      // A status such as "draft" that is passed on is the same in every run.
      return values.every(value => value !== undefined) && countDistinct(values) > 1;
    }).sort((a, b) => Number(isIdField(b)) - Number(isIdField(a)) || Number(a.includes("[*]")) - Number(b.includes("[*]")) || a.length - b.length);
    if (!paths.length) return [];
    const resultPath = paths[0]!;
    // A tool that writes a text, such as draft_reply, leaves no record behind, and a second text replaces the first.
    const isText = !isIdField(resultPath) && perRun.some(found => /\S\s+\S/.test(String(found.get(tool)!.get(resultPath))));
    return [{ tool, role: role === "makes" && isText ? "prepares" : role, resultPath, calls: runs.map(run => preparedCalls(run, tool, resultPath)) }];
  });
}

const preparedCalls = (run: NormalizedTrace, tool: string, resultPath: string): NormalizedStep[] =>
  rootSteps(run).filter(s => s.canonicalToolKey === tool && hasPrepared(s, { tool, resultPath, inputArguments: [] }));

const madeOne = ({ calls }: Pick<Preparer, "calls">): boolean => calls.every(found => found.length === 1);
/** A request that was denied, before another was approved, made nothing. */
const madeOneThatCounts = ({ calls }: Pick<Preparer, "calls">): boolean => madeOne({ calls: calls.map(found => withoutTurnedDown(found)) });

/**
 * The runs with one call of each tool that ran several times, which is the last one that a later step uses. What such a
 * call copied from a lookup can then be found as usual. Undefined if no tool ran several times.
 */
export function withOneCallEach(runs: NormalizedTrace[], preparers: Preparer[]): { runs: NormalizedTrace[]; tools: Set<string> } | undefined {
  const several = preparers.filter(preparer => !madeOne(preparer));
  if (!several.length) return undefined;
  return { tools: new Set(several.map(({ tool }) => tool)), runs: runs.map((run, i) => {
    const kept = new Map(several.map(({ tool, resultPath, calls }) => [tool, usedCalls({ tool, resultPath, inputArguments: [] }, calls[i]!, rootSteps(run)).at(-1)?.at(-1)]));
    return { ...run, steps: run.steps.filter(s => s.agentScopeId !== "root" || !kept.has(s.canonicalToolKey) || kept.get(s.canonicalToolKey) === s) };
  }) };
}

/**
 * What the rule asks of those tools. Their arguments are compared with the run's input by the same rules as the
 * action's, and what they copied from a lookup is in `writePreconditions` already. A tool with an unclear name is left
 * out, because a correct agent may well ask a lookup in another way. The preview names it.
 */
export function preparingSteps(contract: WorkflowContract, preparers: Preparer[], training: NormalizedTrace[], held: NormalizedTrace[]): PreparingStep[] {
  const action = contract.hardInvariants.outcome!.canonicalToolKey;
  return preparers.filter(({ role }) => role !== "unclear").map(({ tool, role, resultPath, calls }) => {
    const copied = new Set(contract.hardInvariants.writePreconditions.filter(p => p.writeTool === tool && p.correlatedSourcePath).map(p => p.correlatedArgPath));
    const once = role === "makes" && madeOneThatCounts({ calls }) && madeOneThatCounts({ calls: held.map(run => preparedCalls(run, tool, resultPath)) });
    const agrees = (argument: PreparingStep["inputArguments"][number], runs: NormalizedTrace[]): boolean => runs.every(run => {
      const steps = rootSteps(run);
      const { missing, wrong, unclear } = checkPreparingStep({ tool, resultPath, inputArguments: [argument] }, steps, steps.find(s => s.canonicalToolKey === action), run.rootInput);
      return !missing.length && !wrong.length && !unclear;
    });
    // An ID that differs in a held-back run fails the review, because that run may be the bug. A name or a date only may differ.
    const inputArguments = inputArgumentsOf(calls, training).filter(argument => !copied.has(argument.argPath) && agrees(argument, training) &&
      (namesRecord({ correlatedArgPath: argument.argPath, correlatedRootInputPath: argument.inputPath }) || agrees(argument, held)));
    return { tool, resultPath, inputArguments, ...(once ? { once: true as const } : {}) };
  });
}
