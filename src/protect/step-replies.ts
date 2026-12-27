import { evaluateSanitizedJsonPath, extractStepArgValue, isGoodRead, isLookupHere } from "../analyze/check.js";
import { flattenObjectLeaves } from "../analyze/loops.js";
import { countDistinct, isSameValue } from "../analyze/notation.js";
import { ScanPrivacySession } from "../analyze/redact.js";
import { leafKey, plainKey } from "../analyze/reply-fields.js";
import { isFailedWord, SUCCESS_KEY_RE } from "../analyze/reply.js";
import {
  amountOf, answeringCalls, answerParts, asFlag, decidingAnswer, doubtIn, isApprovalField, looksForVerdict, looksUpDecision, neededCalls, neededTools, readAnswer, wasTurnedDown, yesIn, yesInBare,
  type AnswerKind, type NeededCalls,
} from "../analyze/step-replies.js";
import { readsByName } from "../ingest/tool-names.js";
import { isSafeStaticJsonPath, isSafeStatusWord, isSavableValue, type StepReply, type WorkflowContract } from "../ir/contract.js";
import type { NormalizedStep, NormalizedTrace } from "../ir/trace.js";
import { argumentPaths, isAmountField, isCorrelatableScalar, isSameAmount, normalizeConcretePath } from "./review.js";

type Field = StepReply["fields"][number];

/** One good run: the action, and the calls that it depends on. */
interface GoodRun { steps: NormalizedStep[]; action: NormalizedStep; needed: Map<string, NeededCalls> }

function goodRuns(contract: WorkflowContract, runs: NormalizedTrace[]): GoodRun[] {
  return runs.flatMap(run => {
    const steps = run.steps.filter(s => s.agentScopeId === "root");
    const action = steps.find(s => s.canonicalToolKey === contract.hardInvariants.outcome!.canonicalToolKey);
    return action ? [{ steps, action, needed: neededCalls(contract, action, steps, run.rootInput) }] : [];
  });
}

/** The calls of a tool that say whether the action was right, newest first. */
const callsOf = (tool: string, isNeeded: boolean, { steps, action, needed }: GoodRun): NormalizedStep[] =>
  answeringCalls(tool, isNeeded, undefined, action, needed, steps)[0]?.calls.filter(isGoodRead) ?? [];

/** Whether habaki may learn from this kind of answer, or only name it in the preview. */
function mayLearn({ kind, equals }: FoundField, tool: string, isLookup: boolean, isNeeded: boolean): boolean {
  if (kind === "call") return isNeeded;
  // {"verified": true} from verify_identity is its verdict. "status" can be the one of the record that it checked.
  if (looksForVerdict(tool) && typeof equals === "boolean") return true;
  // An order that says "approved" is a record. Acting on one that says "denied" can be right.
  if (isLookup && !looksUpDecision(tool)) return false;
  return kind === "approval" || (isNeeded && !isLookup);
}

type FoundField = Field & { kind: AnswerKind };

/** The fields that said yes in all of these calls, one from each good run. */
function yesFields(calls: NormalizedStep[], source: string | undefined, isLookup: boolean, privacy: ScanPrivacySession): FoundField[] {
  const bare = calls.map(({ output, canonicalToolKey }) => ({ value: output, kind: yesInBare(output, canonicalToolKey) }));
  if (bare[0]!.kind) return toField("$", bare, privacy);
  const known = new Set(answerParts(calls[0]!.output, source).map(({ path }) => path));
  return answerParts(calls[0]!.output, source, true).flatMap(({ path: parent, part }) => Object.keys(part).flatMap((key): FoundField[] => {
    const path = `${parent}.${key}`;
    if (!isSafeStaticJsonPath(path, privacy, { allowWildcard: false, requireDollar: true })) return [];
    const found = calls.map(call => {
      const value = evaluateSanitizedJsonPath(call.output, path).values[0];
      const at = answerParts(call.output, source, true).find(item => item.path === parent);
      const kind = at && yesIn(key, value, isLookup && holdsRecord(at.part, key));
      // {"manager": {"status": "approved"}} is an answer. {"printer": {"status": "ok"}} is about something else.
      return { value, kind: known.has(parent) || kind === "approval" ? kind : undefined };
    });
    return toField(path, found, privacy);
  }));
}

/** One field, if it said the same kind of yes in every run. */
function toField(path: string, found: Array<{ value: unknown; kind: AnswerKind | undefined }>, privacy: ScanPrivacySession): FoundField[] {
  const kind = found[0]!.kind;
  if (!kind || found.some(item => item.kind !== kind)) return [];
  const values = [...new Set(found.map(({ value }) => asFlag(value) ?? String(value).trim()))];
  if (values.every(value => typeof value === "boolean")) return values.length === 1 ? [{ path, equals: values[0] as boolean, kind }] : [];
  if (!values.every((value): value is string => typeof value === "string" && isSafeStatusWord(value, privacy))) return [];
  return [{ path, equals: values.length === 1 ? values[0]! : values.sort(), kind }];
}

/** {"status": "success", "build_id": "b-1"} is a build. {"status": "success", "data": {...}} is about the call. */
const holdsRecord = (part: Record<string, unknown>, except: string): boolean =>
  Object.entries(part).some(([key, value]) => key !== except && value != null && typeof value !== "object" && !/^(?:messages?|msg|error|code|(?:request|trace)_?id)$/i.test(key));

const sourceOf = (tool: string, { hardInvariants: { writePreconditions, preparingSteps } }: WorkflowContract): string | undefined =>
  preparingSteps?.find(step => step.tool === tool)?.resultPath ?? writePreconditions.find(rule => rule.requiredReadTool === tool && rule.correlatedSourcePath)?.correlatedSourcePath;

const isLookup = (call: NormalizedStep, contract: WorkflowContract): boolean => isLookupHere(call, contract) || readsByName(call.canonicalToolKey, call.mcpServer);

/** Tools that ran before the action in every good run, in the order of the first one. */
function toolsBefore(runs: GoodRun[]): string[] {
  const before = runs.map(({ steps, action }) => new Set(steps.filter(s => s.stepIndex < action.stepIndex && isGoodRead(s) && s.canonicalToolKey !== action.canonicalToolKey).map(s => s.canonicalToolKey)));
  return [...before[0] ?? []].filter(tool => before.every(tools => tools.has(tool)));
}

/**
 * What the steps before the action replied in the good runs. A held-back run that says something else takes a field
 * out, and one that says no keeps it, because that run may be the bug. The review then fails and says so.
 */
export function learnStepReplies(contract: WorkflowContract, training: NormalizedTrace[], held: NormalizedTrace[]): StepReply[] {
  const [runs, heldRuns] = [goodRuns(contract, training), goodRuns(contract, held)];
  const needed = neededTools(contract);
  const privacy = new ScanPrivacySession();
  return toolsBefore(runs).flatMap((tool): StepReply[] => {
    if (privacy.sanitizeLabel(tool, "tool") !== tool) return [];
    const isNeeded = needed.has(tool);
    const calls = runs.map(run => callsOf(tool, isNeeded, run));
    if (calls.some(found => !found.length)) return [];
    const reads = isLookup(calls[0]![0]!, contract);
    const newest = calls.map(found => found[0]!);
    const fields = yesFields(newest, sourceOf(tool, contract), reads, privacy).filter(field => mayLearn(field, tool, reads, isNeeded)).map(({ path, equals }): Field => ({ path, equals }));
    const heldCalls = heldRuns.map(run => callsOf(tool, isNeeded, run)).filter(found => found.length);
    const kept = fields.filter(field => heldCalls.every(found => ["yes", "no", "failed", "hidden"].includes(decidingAnswer(found, { fields: [field] }, true)!.says)));
    if (!kept.length && (reads || !isNeeded)) return [];
    const despite = reads ? [] : [...new Set(newest.flatMap(call => ["no", "failed", "error"].includes(readAnswer(call, { fields: kept }, false).says) ? doubtIn(call) ?? [] : []))].sort();
    const each = kept.some(field => saysMoreThanOk(field, tool)) ? askedPer(tool, isNeeded, runs, heldRuns) : undefined;
    const amounts = kept.some(isApprovalField) || looksUpDecision(tool) ? sameAmounts(contract, newest, runs, heldRuns, isNeeded) : [];
    const sends = each ? sentIds(tool, each, [...runs, ...heldRuns], privacy) : [];
    return [{ tool, fields: kept, ...(each ? { each } : {}), ...(sends.length ? { sends } : {}), ...(amounts.length ? { amounts } : {}), ...(despite.length ? { acceptDespite: despite } : {}) }];
  });
}

/** `ok` says that the call worked, and nothing about the answer. */
const isCallField = ({ path, equals }: Field): boolean => SUCCESS_KEY_RE.test(plainKey(leafKey(path))) || [equals].flat().every(word => typeof word === "string" && /^(?:ok|success)$/i.test(word));
const saysMoreThanOk = (field: Field, tool: string): boolean => !isCallField(field) && (isApprovalField(field) || looksUpDecision(tool) || looksForVerdict(tool));

/** Arguments that differ when the same question is asked again. */
const NO_QUESTION_RE = /note|reason|comment|message|justification|description|title|text|query|prompt|attempt|retr(?:y|ies)|idempot|nonce|request_?id|trace_?id|time|date|_at$/i;

/**
 * The argument that differs between the calls of one run, such as `role` when a manager and the finance team both have
 * to approve. A request that was denied and asked again has the same value, so it doesn't count as another question.
 */
function askedPer(tool: string, isNeeded: boolean, runs: GoodRun[], held: GoodRun[]): string | undefined {
  const callsPer = (path: string, { steps, action, needed }: GoodRun) => answeringCalls(tool, isNeeded, path, action, needed, steps).map(({ calls }) => calls);
  const first = runs[0]!.steps.find(s => s.canonicalToolKey === tool)!;
  const all = [...runs, ...held].map(run => run.steps.filter(s => s.canonicalToolKey === tool && s.stepIndex < run.action.stepIndex && isGoodRead(s)));
  if (!all.some(calls => calls.length > 1)) return undefined;
  const values = (path: string, calls: NormalizedStep[]): unknown[] => calls.map(call => extractStepArgValue(call, path));
  const paths = argumentPaths(first, new ScanPrivacySession()).filter(path => !NO_QUESTION_RE.test(path) && !isAmountField(path) && all.every(calls => {
    const accepted = values(path, calls.filter(call => !wasTurnedDown(call)));
    return values(path, calls).every(value => (typeof value === "number" || (typeof value === "string" && value.trim() && value.length <= 40)) && accepted.includes(value)) &&
      new Set(accepted).size === accepted.length;
  }) && runs.some(run => callsPer(path, run).length > 1));
  // `role` has the same few values in every run, and an ID beside it is new each time.
  return paths.sort((a, b) => new Set(all.flatMap(calls => values(a, calls))).size - new Set(all.flatMap(calls => values(b, calls))).size)[0];
}

/**
 * The arguments of the action that always came from the call for the same approver: `finance_approval_id` from the one
 * with the role "finance". An approver whose name differs from run to run can't go into a rule.
 */
function sentIds(tool: string, each: string, runs: GoodRun[], privacy: ScanPrivacySession): NonNullable<StepReply["sends"]> {
  const from = ({ steps, action }: GoodRun, argPath: string): Map<string, unknown> => {
    const sent = extractStepArgValue(action, argPath);
    const found = new Map<string, unknown>();
    if (!isCorrelatableScalar(sent)) return found;
    const calls = steps.filter(s => s.canonicalToolKey === tool && s.stepIndex < action.stepIndex && isGoodRead(s));
    const hits = calls.map(call => ({ call, leaves: flattenObjectLeaves(call.output, [], 6).filter(({ value }) => isSameValue(value, sent)) })).filter(({ leaves }) => leaves.length);
    // Every reply can repeat the ID of the invoice, and that says nothing about the approver.
    if (hits.length !== 1) return found;
    for (const { pathSegments } of hits[0]!.leaves) {
      const path = normalizeConcretePath(pathSegments, privacy);
      if (path) found.set(path, extractStepArgValue(hits[0]!.call, each));
    }
    return found;
  };
  return argumentPaths(runs[0]!.action, privacy).flatMap(argPath => {
    if (countDistinct(runs.map(({ action }) => extractStepArgValue(action, argPath)), [argPath]) < 2) return [];
    const found = runs.map(run => from(run, argPath));
    for (const [replyPath, value] of found[0]!) {
      if ((typeof value === "string" || typeof value === "number") && isSavableValue(value) && found.every(paths => paths.get(replyPath) === value)) return [{ argPath, replyPath, for: value }];
    }
    return [];
  });
}

/** The amounts of an approval that were the same as one of the action's in every good run, unless a lookup already ties both down. */
function sameAmounts({ hardInvariants: { writePreconditions } }: WorkflowContract, calls: NormalizedStep[], runs: GoodRun[], held: GoodRun[], isNeeded: boolean): NonNullable<StepReply["amounts"]> {
  const privacy = new ScanPrivacySession();
  const [tool, action] = [calls[0]!.canonicalToolKey, runs[0]!.action];
  const isTied = (writeTool: string, arg: string) => writePreconditions.some(rule => rule.writeTool === writeTool && rule.correlatedArgPath === arg && rule.correlatedSourcePath);
  const replyPaths = flattenObjectLeaves(calls[0]!.output, [], 6).flatMap(({ pathSegments }) => normalizeConcretePath(pathSegments, privacy) ?? []).filter(isAmountField);
  return argumentPaths(action, privacy).filter(isAmountField).flatMap(argPath => {
    const rules = [
      ...replyPaths.map(path => ({ argPath, replyPath: path })),
      ...argumentPaths(calls[0]!, privacy).filter(path => isAmountField(path) && !(isTied(tool, path) && isTied(action.canonicalToolKey, argPath))).map(requestPath => ({ argPath, requestPath })),
    ];
    const fits = (rule: (typeof rules)[number], call: NormalizedStep | undefined, run: GoodRun) => !call || isSameAmount(amountOf(call, rule), extractStepArgValue(run.action, argPath));
    return countDistinct(runs.map(run => extractStepArgValue(run.action, argPath)), [argPath]) < 2 ? []
      : rules.filter(rule => calls.every((call, i) => fits(rule, call, runs[i]!)) && held.every(run => fits(rule, callsOf(tool, isNeeded, run)[0], run)));
  });
}

const and = (items: string[]): string => items.join(", ").replace(/, ([^,]*)$/, " and $1");

/** What the rule can't tell about the earlier replies, in words for the "Not checked" list. */
export function describeStepReplies(contract: WorkflowContract, training: NormalizedTrace[]): string[] {
  const { outcome, stepReplies = [] } = contract.hardInvariants;
  const action = outcome!.canonicalToolKey;
  const runs = goodRuns(contract, training);
  const needed = neededTools(contract);
  const privacy = new ScanPrivacySession();
  const has = (tool: string) => stepReplies.find(reply => reply.tool === tool);
  const entry = (tool: string, fields: Field[]) => `{"tool": "${tool}", "fields": [${fields.map(({ path, equals }) => `{"path": "${path}", "equals": ${JSON.stringify(equals)}}`).join(", ")}]}`;
  const add = (tool: string, fields: Field[]) => `add ${entry(tool, fields)} to "stepReplies" under hardInvariants in contract.json, with "schemaVersion": 3`;
  /** An approval that replies {"ok": true, "decision": "GO"} can be a no with the same `ok`. */
  const onlyOk = (tool: string, { fields }: StepReply, calls: NormalizedStep[]): string[] => {
    if (!(looksUpDecision(tool) || looksForVerdict(tool)) || !fields.every(isCallField)) return [];
    const word = sameWord(calls, sourceOf(tool, contract), privacy, fields.map(({ path }) => path));
    const reads = `the rule reads only ${and(fields.map(({ path }) => path))}, which can say that the call worked and not what the answer was.`;
    return [`What ${tool} answers: ${reads} ` + (word ? `${word.path} was ${JSON.stringify(word.equals)} in every good run, and another word there passes. If that is its yes, replace its entry in "stepReplies" in contract.json with ${entry(tool, [...fields, word])}.`
      : 'A no in another field or in a sentence passes. To check it, have the tool return a field such as "approved": true.')];
  };
  const silent: string[] = [];
  const optional: string[] = [];
  const lines: string[] = [];
  for (const tool of toolsBefore(runs)) {
    if (privacy.sanitizeLabel(tool, "tool") !== tool) continue;
    const isNeeded = needed.has(tool);
    const calls = runs.map(run => callsOf(tool, isNeeded, run));
    if (calls.some(found => !found.length)) continue;
    const newest = calls.map(found => found[0]!);
    const reads = isLookup(newest[0]!, contract);
    const reply = has(tool);
    // The rule about waiting already reads this answer.
    if (contract.hardInvariants.waits?.some(wait => wait.tool === tool && wait.beforeAction)) continue;
    if (reads) {
      // Every good run acted on a record that says yes. That can be what the action needs, or chance.
      const record = reply ? [] : yesFields(newest, sourceOf(tool, contract), true, privacy).filter(({ kind, equals }) => kind === "approval" || (kind === "done" && typeof equals === "boolean")).map(({ path, equals }): Field => ({ path, equals }));
      if (record.length) {
        lines.push(`What the record from ${tool} says: ${and(record.map(({ path, equals }) => `${path} was ${[equals].flat().map(value => JSON.stringify(value)).join(" or ")}`))} in every good run, and a run that acts on a record with another value passes. ` +
          `If ${action} needs it, ${add(tool, record)}.`);
      } else if (!reply && (looksUpDecision(tool) || looksForVerdict(tool))) {
        optional.push(tool);
      } else if (reply) {
        lines.push(...onlyOk(tool, reply, newest));
      }
      continue;
    }
    const refused = newest.filter(call => ["no", "failed"].includes(readAnswer(call, { fields: [] }, false).says)).length;
    if (refused) {
      lines.push(`A no from ${tool}: ${refused} of ${runs.length} good runs went on after one, so a run that does passes. If ${refused === 1 ? "that run is" : "those runs are"} wrong, remove ${refused === 1 ? "it" : "them"} and learn the rule again.`);
    } else if (reply && !reply.fields.length && isNeeded) {
      const word = sameWord(newest, sourceOf(tool, contract), privacy);
      // "pending" is what a request says before get_approval says yes.
      if (word && /^(?:pending|requested|submitted|queued|waiting|awaiting)/i.test(String(word.equals)) && stepReplies.some(other => other !== reply && looksUpDecision(other.tool) && other.fields.length)) continue;
      if (word) lines.push(`What ${tool} answers: habaki can't tell whether ${word.path} = ${JSON.stringify(word.equals)}, as in every good run, is its yes. Only a plain no, such as "denied" or "ok": false, fails a run. If it is, ${add(tool, [word])}.`);
      // An answer in a list is one of several, and habaki doesn't look for the right one.
      else (sourceOf(tool, contract)?.includes("[") ? optional : silent).push(tool);
    } else if (!reply && (looksUpDecision(tool) || looksForVerdict(tool))) {
      optional.push(tool);
    } else if (reply?.fields.length) {
      lines.push(...onlyOk(tool, reply, newest));
    }
  }
  if (optional.length) {
    lines.push(`What ${and(optional)} ${optional.length === 1 ? "answers" : "answer"}: nothing in the reply says yes in a way that habaki knows, so a run that goes on after a no passes. ` +
      'To check it, have the tool return a field such as "approved": true.');
  }
  if (silent.length) {
    lines.push(`What ${and(silent)} ${silent.length === 1 ? "answers" : "answer"}: no field in the reply says yes in a way that habaki knows, so only a plain no, such as "status": "denied" or "ok": false, fails a run that goes on. ` +
      `To check more, have the tool return a field such as "ok" or "approved", or make a second rule with --require-outcome ${silent[0]}.`);
  }
  return lines;
}

/** A status that was the same in every good run, in a word that habaki doesn't know as a yes. */
function sameWord(calls: NormalizedStep[], source: string | undefined, privacy: ScanPrivacySession, except: string[] = []): Field | undefined {
  for (const { path: parent, part } of answerParts(calls[0]!.output, source)) {
    for (const [key, value] of Object.entries(part)) {
      if (typeof value !== "string" || !/(?:status|state|result|outcome|decision|verdict|resolution|approval)$/i.test(key) || !isSafeStatusWord(value.trim(), privacy) || isFailedWord(value)) continue;
      const path = `${parent}.${key}`;
      if (except.includes(path)) continue;
      if (isSafeStaticJsonPath(path, privacy, { allowWildcard: false, requireDollar: true }) && calls.every(call => evaluateSanitizedJsonPath(call.output, path).values[0] === value)) return { path, equals: value.trim() };
    }
  }
  return undefined;
}
