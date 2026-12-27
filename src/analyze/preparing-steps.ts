import { addsToOne, preparingRole } from "../ingest/tool-names.js";
import type { InputRule, PreparingStep, StepReply, WorkflowContract } from "../ir/contract.js";
import type { NormalizedStep } from "../ir/trace.js";
import { checkInputValue, evaluateSanitizedJsonPath, extractStepArgValue, incompleteRead, isGoodRead, lacksArgument } from "./check.js";
import { isSameValue } from "./notation.js";
import { anyLeaf } from "./same-value.js";
import { withoutTurnedDown } from "./step-replies.js";

/** An entry of a preparing step in the form that the other checks and messages use. */
export const inputRulesOf = ({ tool, inputArguments }: PreparingStep): InputRule[] => inputArguments.map(({ argPath, inputPath, atMost }) => ({
  writeTool: tool, requiredReadTool: tool, correlatedArgPath: argPath, correlatedRootInputPath: inputPath, ...(atMost ? { atMost } : {}),
}));

const resultsOf = (call: NormalizedStep, resultPath: string): unknown[] =>
  evaluateSanitizedJsonPath(call.output, resultPath).values.filter(value => value !== null && value !== "" && typeof value !== "object" && value !== false);

/** Whether a call of a preparing step returned the value that later calls use. One that was turned down prepared nothing. */
export const hasPrepared = (call: NormalizedStep, { resultPath }: PreparingStep): boolean => isGoodRead(call) && resultsOf(call, resultPath).length > 0;

/**
 * The calls whose result a later step uses, grouped by that result. Items added to one cart share a group, and two
 * quotes don't. If no step uses any, that is the last call.
 */
export function usedCalls({ resultPath }: PreparingStep, calls: NormalizedStep[], steps: NormalizedStep[]): NormalizedStep[][] {
  const groups = new Map<string, NormalizedStep[]>();
  for (const call of calls) {
    const later = steps.filter(s => s.stepIndex > call.stepIndex && s.canonicalToolKey !== call.canonicalToolKey);
    const used = resultsOf(call, resultPath).find(value => later.some(s => anyLeaf(s.input, leaf => isSameValue(leaf, value))));
    if (used !== undefined) groups.set(String(used), [...groups.get(String(used)) ?? [], call]);
  }
  return groups.size ? [...groups.values()] : calls.length ? [calls.slice(-1)] : [];
}

/**
 * The tool that made the ID which the action used, if the rule takes it for a lookup. Rules from an older habaki do, and
 * so don't read its reply. `compared` lists the arguments that the rule compares anyway, because it also takes the tool
 * for a write.
 */
export function uncheckedMaker({ hardInvariants: { outcome, writePreconditions } }: WorkflowContract, steps: NormalizedStep[], rootInput: unknown): { tool: string; compared: string[] } | undefined {
  const action = steps.find(s => s.canonicalToolKey === outcome?.canonicalToolKey);
  const rule = writePreconditions.find(p => p.writeTool === action?.canonicalToolKey && p.correlatedArgPath === outcome?.requiredArgPath && p.correlatedSourcePath);
  const id = action && rule && extractStepArgValue(action, rule.correlatedArgPath!);
  if (id == null) return undefined;
  const holds = (data: unknown): boolean => anyLeaf(data, leaf => isSameValue(leaf, id));
  const first = holds(rootInput) ? undefined : steps.find(s => holds(s.input) || holds(s.output));
  if (!first || holds(first.input) || first.canonicalToolKey !== rule!.requiredReadTool || first.policy.sideEffect === "read_only") return undefined;
  const tool = first.canonicalToolKey;
  if (!["makes", "prepares"].includes(preparingRole(tool, first.mcpServer))) return undefined;
  return { tool, compared: [...new Set(writePreconditions.flatMap(p => p.writeTool === tool && p.correlatedArgPath && p.correlatedSourcePath ? [p.correlatedArgPath] : []))] };
}

export interface PreparingResult {
  /** More than one call returned a new value, and the rule allows one. */
  repeated?: number;
  /** The action ran, and this step never did. */
  skipped?: true;
  missing: InputRule[];
  wrong: InputRule[];
  /** An argument that the recording doesn't let us compare. */
  unknown?: { rule: InputRule; call: NormalizedStep };
  /** An argument that may be the right value in another form, or another value. */
  unclear?: { rule: InputRule; call: NormalizedStep };
  /** A reply was cut off or left out, so it isn't clear how many calls returned a value. */
  unclearReply?: true;
}

/**
 * Judges what a tool such as create_invoice was given. If it may run once, every call that made something counts. If it
 * may run again, as a preview may when it has expired, only those count whose result a later step uses. A request that
 * was denied before another was approved doesn't count.
 */
export function checkPreparingStep(step: PreparingStep, steps: NormalizedStep[], action: NormalizedStep | undefined, rootInput: unknown, reply?: StepReply): PreparingResult {
  const calls = steps.filter(s => s.canonicalToolKey === step.tool && isGoodRead(s));
  const prepared = withoutTurnedDown(calls.filter(call => hasPrepared(call, step)), reply);
  const unclear = calls.filter(call => !hasPrepared(call, step) && incompleteRead(call));
  const before = prepared.filter(call => !action || call.stepIndex < action.stepIndex);
  const judged = step.once ? prepared.map(call => [call]) : usedCalls(step, before.length ? before : prepared, steps);
  const result: PreparingResult = { missing: [], wrong: [] };
  for (const rule of inputRulesOf(step)) {
    for (const group of judged) {
      // The second item may go to the cart by the cart's ID, without the customer.
      const given = group.filter(call => !lacksArgument(call, rule));
      if (!given.length) {
        if (!result.missing.includes(rule)) result.missing.push(rule);
        continue;
      }
      const matches = given.map(call => checkInputValue(call, rule, true, rootInput));
      const match = addsToOne(step.tool, given[0]!.mcpServer) && matches.includes("matched") ? "matched" : matches.at(-1)!;
      if (match === "mismatch" && !result.wrong.includes(rule)) result.wrong.push(rule);
      else if (match === "unknown") result.unknown ??= { rule, call: given.at(-1)! };
      else if (match === "unclear") result.unclear ??= { rule, call: given.at(-1)! };
    }
  }
  if (step.once && prepared.length > 1) result.repeated = prepared.length;
  else if (step.once && prepared.length + unclear.length > 1) result.unclearReply = true;
  if (action && !prepared.length && !unclear.length) result.skipped = true;
  return result;
}
