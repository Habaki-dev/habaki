import { toolRole } from "../ingest/tool-names.js";
import { describeStepReply, type OutcomeResult, type StepReply, type WorkflowContract, type WritePreconditionRule } from "../ir/contract.js";
import type { NormalizedStep } from "../ir/trace.js";
import {
  askedFor, evaluateSanitizedJsonPath, extractStepArgValue, incompleteRead, isGoodRead, isIdField, isLookupHere, isPrintableStatus, matchesRead, mentionsUnclearError, recordRules,
} from "./check.js";
import { flattenObjectLeaves } from "./loops.js";
import { amountsOf, isSameValue } from "./notation.js";
import { usedCalls } from "./preparing-steps.js";
import { isRedacted } from "./redact.js";
import { ERROR_KEY_RE, FAILED_FLAG_RE, isFailedWord, isFilled, STATUS_KEY_RE, SUCCESS_KEY_RE, wasAskedFor, WRAPPER_RE } from "./reply.js";
import { leafKey, plainKey, readCode } from "./reply-fields.js";
import { anyLeaf } from "./same-value.js";

/**
 * What the calls before the action answered. An approval tool can say "denied" and still return the ID of the request,
 * and a payment with that ID passes every comparison of values.
 *
 * A tool that does something, such as request_approval or create_invoice, answers for itself: a no means that the agent
 * should have stopped. A lookup only reports. An order with the status "denied" was found, and acting on it can be the
 * whole job. So of a lookup's reply only `ok` and `success` count, unless its name says that it looks up a decision or
 * that it checks something, as in get_approval and verify_identity.
 */

/** Fields that say yes or no to going on. */
const APPROVAL_FLAG_RE = /^(?:is|was|has(?:been)?)?(?:pre|auto)?(?:approved?|authori[sz]ed?|allow(?:ed)?|permitted|granted|pass(?:ed)?|canproceed|proceed)$/;
/** The same the other way round. */
const REFUSAL_FLAG_RE = /^(?:is|was|has(?:been)?)?(?:auto)?(?:denied|rejected|declined|refused|disallowed|disapproved|forbidden)$/;
/** These count only if every good run had them, because a record can be blocked for another reason. */
const HOLD_FLAG_RE = /^(?:is|was)?(?:blocked|flagged|revoked|expired|onhold)$/;
const SOFT_FLAG_RE = /^(?:is|was|has(?:been)?)?(?:accepted|cleared|confirmed|eligible|valid|verified|consented)$/;
const BEFORE_WORD = "(?:(?:auto(?:matically)?|pre|already)[ _-]?)?";
export const APPROVAL_WORD_RE = new RegExp(`^${BEFORE_WORD}(?:approved?|authori[sz]ed?|allow(?:ed)?|permitted|permit|granted|pass(?:ed)?|cleared)$`, "i");
/** The work is finished. It doesn't say what came out of it, so it is no yes where a good run had "verified". */
const FINISHED_WORD_RE = /^(?:ok|success|succeeded|successful|completed?|done|finished|processed|created|ready)$/i;
const DONE_WORD_RE = /^(?:ok|success|succeeded|successful|completed?|done|confirmed|accepted|valid|verified|eligible)$/i;
const CALL_WORD_RE = /^(?:ok|success)$/i;
const NO_WORD_RE = new RegExp(`^${BEFORE_WORD}(?:disapproved|unapproved|not[ _-]?(?:approved|authori[sz]ed|allowed|permitted|granted|eligible|valid|passed)|disapprove|expired|revoked|cancell?ed|void(?:ed)?|blocked|withdrawn|den(?:y|ied)|reject(?:ed)?|declined?|refused?|disallow(?:ed)?|no|fail(?:ed)?|ineligible)$`, "i");
/** Somebody still has to say yes. */
const WAITING_WORD_RE = /^(?:pending(?:[ _-]\w+)?|waiting(?:[ _-]\w+)?|awaiting(?:[ _-]\w+)?|requested|submitted|queued|(?:in|under|needs|requires)[ _-](?:review|approval)|(?:review|approval)[ _-](?:required|pending|needed))$/i;
/** Status fields, also of one kind: approval_status, reviewResult. */
const ANSWER_KEY_RE = /(?:status|state|result|outcome|decision|verdict|resolution)$/;
/** previous_status and last_result are about an earlier request. */
const EARLIER_KEY_RE = /^(?:previous|prev|prior|last|old|former|initial|original)/;
/** Status fields about this request. In request_approval's reply, payment_status is the status of something else. */
const OWN_ANSWER_KEY_RE = /^(?:new|current|final|overall)?(?:(?:pre)?approval|request|review|authori[sz]ation|decision|permission|check|verification|validation|screening|fraud|risk|compliance|kyc|aml|sanctions|response)?(?:status|state|result|outcome|decision|verdict|resolution)$/;
/** An object in the reply that holds the answer: {"approval": {"id": "apr_1", "status": "denied"}}. */
const ANSWER_OBJECT_RE = /^(?:approval|approvalrequest|authori[sz]ation|decision|permission|review|check|verdict|status|state|outcome|resolution)$/;
/** Lookups that look up a decision: get_approval, approval_status. */
const DECISION_NAME_RE = /(?:^|[^a-z])(?:approvals?|authori[sz]ations?|permissions?|clearances?|consents?|sign_?offs?|decisions?)(?![a-z])/;

type Fields = Record<string, unknown>;
const isFields = (value: unknown): value is Fields => !!value && typeof value === "object" && !Array.isArray(value);
const isPlainName = (key: string): boolean => /^[a-zA-Z_]\w*$/.test(key);
const hasId = (part: Fields): boolean => Object.entries(part).some(([key, value]) => value != null && typeof value !== "object" && isIdField(key));

const inWords = (tool: string): string => tool.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();

/** True for a lookup such as get_approval, whose record is a yes or a no. */
export const looksUpDecision = (tool: string): boolean => DECISION_NAME_RE.test(inWords(tool));

/** Tools that are called for a verdict: verify_identity, check_eligibility, fraud_check. */
const VERDICT_NAME_RE = /(?:^|[^a-z])(?:check|verify|validate|screen|assess|evaluate|verification|validation|screening|eligibility|compliance|kyc|aml|fraud)(?![a-z])/;
export const looksForVerdict = (tool: string): boolean => VERDICT_NAME_RE.test(inWords(tool));

/** `approved` can be true, "true", "yes" or 1. */
export function asFlag(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (value === 1 || value === 0) return value === 1;
  const word = typeof value === "string" ? /^\s*(?:(true|yes|y)|false|no|n)\s*$/i.exec(value) : null;
  return word ? !!word[1] : undefined;
}

/**
 * The parts of a reply that can hold its answer, with their paths: the reply, `data`, `approval`, and what holds the
 * value at `near`. With `anyObject` also others without an ID, such as {"manager": {"status": "approved"}}.
 */
export function answerParts(output: unknown, near?: string, anyObject = false): Array<{ path: string; part: Fields; wrapped: boolean }> {
  if (!isFields(output)) return [];
  const found = new Map<string, Fields>([["$", output]]);
  if (near && !near.includes("[")) {
    for (let at = near.replace(/\.[^.]+$/, ""); at !== "$" && at !== near; at = at.replace(/\.[^.]+$/, "")) {
      const part = evaluateSanitizedJsonPath(output, at).values[0];
      if (isFields(part)) found.set(at, part);
    }
  }
  for (const [path, part] of found) {
    if (path.split(".").length > 3) continue;
    for (const [key, child] of Object.entries(part)) {
      if (isFields(child) && isPlainName(key) && (WRAPPER_RE.test(key) || ANSWER_OBJECT_RE.test(plainKey(key)) || (anyObject && !hasId(child)))) found.set(`${path}.${key}`, child);
    }
  }
  return [...found].map(([path, part]) => ({ path, part, wrapped: path !== "$" && hasId(part) }));
}

/** `approval` is a yes to going on. `done` says that this tool did its part. `call` says only that the call went well. */
export type AnswerKind = "approval" | "done" | "call";

/** What a field says when it says yes. Undefined for a no, and for a field that says neither. */
export function yesIn(key: string, value: unknown, isRecord: boolean): AnswerKind | undefined {
  const name = plainKey(key);
  if (EARLIER_KEY_RE.test(name)) return undefined;
  if (SUCCESS_KEY_RE.test(name)) return value === true ? "call" : undefined;
  const flag = asFlag(value);
  if (APPROVAL_FLAG_RE.test(name) && flag === true) return "approval";
  if ((REFUSAL_FLAG_RE.test(name) || HOLD_FLAG_RE.test(name)) && flag === false) return "approval";
  if (SOFT_FLAG_RE.test(name) && flag === true) return "done";
  if (typeof value !== "string") return undefined;
  const word = value.trim();
  if (APPROVAL_WORD_RE.test(word)) return "approval";
  if (!ANSWER_KEY_RE.test(name)) return undefined;
  return CALL_WORD_RE.test(word) && !isRecord ? "call" : DONE_WORD_RE.test(word) ? "done" : undefined;
}

/** The same for a reply that is only "approved" or true. */
export function yesInBare(value: unknown, tool: string): AnswerKind | undefined {
  if (typeof value === "string" && APPROVAL_WORD_RE.test(value.trim())) return "approval";
  return asFlag(value) && (looksUpDecision(tool) || looksForVerdict(tool)) ? "approval" : undefined;
}

/** "Auto-approved", "approve" and "approved" are one yes, and so are "ok" and "success". */
const stemOf = (word: string): string => /^(?:ok|success|succeeded|successful|completed?|done)$/i.test(word.trim()) ? "done"
  : word.trim().toLowerCase().replace(/^(?:auto(?:matically)?|pre|already)[ _-]?(?=[a-z])/, "").replace(/[ _-]+/g, "_").replace(/oris(?=ed?$)/, "oriz").replace(/ed?$/, "");

/** Whether a word says yes where the good runs had `usual`. "Granted" does for "approved", but "completed" doesn't for "verified". */
const isSameYes = (usual: string, word: string): boolean =>
  stemOf(usual) === stemOf(word) || APPROVAL_WORD_RE.test(word) || (FINISHED_WORD_RE.test(usual) && (FINISHED_WORD_RE.test(word) || DONE_WORD_RE.test(word)));

export type Answer =
  /** `failed` says that the call didn't work, so an earlier answer about the same record still stands. */
  | { says: "yes" } | { says: "no" | "failed" | "other"; path: string; shown?: string; /** The field may also belong to the record that was looked up. */ ofRecord?: true }
  | { says: "unknown"; path: string } | { says: "error" } | { says: "hidden" };

export const show = (path: string, value: unknown): string | undefined => {
  if (readCode(path, value) === "failed" && Number(value) >= 400 && Number(value) < 600) return `HTTP ${Number(value)}`;
  const label = path === "$" ? "" : `${leafKey(path)}: `;
  return typeof value === "boolean" || value === 0 || value === 1 ? `${label}${value}` : typeof value === "string" && isPrintableStatus(value.trim()) ? `${label}"${value.trim()}"` : undefined;
};

/** Tools that write down what they are given. A request for approval can be sent as "pending", and that is no yes. */
const SETS_NAME_RE = /(?:^|[^a-z])(?:update|set|record|mark|change|edit|patch|modify|move|transition|save|log|put)(?![a-z])/;

/** record_decision({"status": "rejected"}) replies "rejected" when it worked. */
const wasToldTo = (call: NormalizedStep, path: string, value: unknown): boolean => typeof value === "string" ? wasAskedFor(value.trim(), call)
  : flattenObjectLeaves(call.input ?? {}, [], 6).some(leaf => leaf.value === value && plainKey(leaf.pathSegments.at(-1) ?? "") === plainKey(leafKey(path)));

function readField(call: NormalizedStep, { path, equals }: StepReply["fields"][number]): Answer {
  const value = evaluateSanitizedJsonPath(call.output, path).values[0];
  if (isRedacted(value)) return { says: "hidden" };
  const shown = show(path, value);
  const isCall = SUCCESS_KEY_RE.test(plainKey(leafKey(path)));
  const no: Answer = !isCall && wasToldTo(call, path, value) ? { says: "yes" } : { says: isCall ? "failed" : "no", path, ...(shown ? { shown } : {}) };
  if (typeof equals === "boolean") {
    const said = asFlag(value);
    return said === undefined ? { says: "unknown", path } : said === equals ? { says: "yes" } : no;
  }
  if (value === false) return no;
  if (typeof value !== "string" || !value.trim()) return { says: "unknown", path };
  const word = value.trim();
  const yes = [equals].flat();
  if (yes.some(item => isSameYes(item, word))) return { says: "yes" };
  if (SETS_NAME_RE.test(inWords(call.canonicalToolKey)) && wasToldTo(call, path, value)) return { says: "yes" };
  if (isFailedWord(word) || NO_WORD_RE.test(word)) return no;
  if (WAITING_WORD_RE.test(word) && yes.some(item => APPROVAL_WORD_RE.test(item))) return { says: "no", path, ...(shown ? { shown } : {}) };
  return { says: "other", path, ...(shown ? { shown } : {}) };
}

/** `denied: false` says no more than that nobody refused, and some tools leave it out. */
export const isApprovalField = ({ path, equals }: StepReply["fields"][number]): boolean => {
  const key = plainKey(leafKey(path));
  return typeof equals === "boolean" ? equals && !SUCCESS_KEY_RE.test(key) && !SOFT_FLAG_RE.test(key) : [equals].flat().some(word => !DONE_WORD_RE.test(word));
};

/** A no that needs no good run to compare with: `approved: false`, `status: "denied"`, `ok: false`. */
function plainNo(call: NormalizedStep): { kind: "refusal" | "failed_status"; answer: Answer } | undefined {
  let failed: ReturnType<typeof plainNo>;
  for (const { path, part, wrapped } of answerParts(call.output)) {
    for (const [key, value] of Object.entries(part)) {
      const at = `${path}.${key}`;
      if (wasToldTo(call, at, value)) continue;
      const name = plainKey(key);
      if (EARLIER_KEY_RE.test(name)) continue;
      const shown = show(at, value);
      const answer = (says: "no" | "failed"): Answer => ({ says, path: at, ...(shown ? { shown } : {}) });
      if ((APPROVAL_FLAG_RE.test(name) && asFlag(value) === false) || (REFUSAL_FLAG_RE.test(name) && asFlag(value) === true)) return { kind: "refusal", answer: answer("no") };
      if ((SUCCESS_KEY_RE.test(name) && value === false) || (FAILED_FLAG_RE.test(name) && name !== "partial" && name !== "incomplete" && value === true)) {
        failed ??= { kind: "refusal", answer: answer("failed") };
      }
      // {"statusCode": 403, "body": {"approval_id": "apr_1"}}
      if (!wrapped && readCode(at, value) === "failed" && Number(value) >= 400 && Number(value) < 600) failed ??= { kind: "failed_status", answer: answer("failed") };
      // A wrapped record can have an old status of its own. {"status": {"code": "denied"}} is one answer.
      const isOwn = OWN_ANSWER_KEY_RE.test(name) || (/^(?:code|value|name)$/.test(name) && OWN_ANSWER_KEY_RE.test(plainKey(leafKey(path))));
      if ((wrapped && !ANSWER_OBJECT_RE.test(plainKey(leafKey(path))) && !/(?:decision|verdict)$/.test(name)) || typeof value !== "string" || !isOwn) continue;
      if (isFailedWord(value) || /^(?:deny|reject|disapproved|unapproved|not[ _-]?(?:approved|authori[sz]ed|allowed))$/i.test(value.trim()) || (/(?:decision|verdict)$/.test(name) && NO_WORD_RE.test(value.trim()))) {
        return { kind: STATUS_KEY_RE.test(key) ? "failed_status" : "refusal", answer: answer("no") };
      }
    }
  }
  return failed;
}

/** What one reply says, by the fields that the good runs taught, and by the words that always mean no. */
export function readAnswer(call: NormalizedStep, { fields, acceptDespite = [] }: Pick<StepReply, "fields" | "acceptDespite">, isLookup: boolean): Answer {
  if (incompleteRead(call)) return { says: "hidden" };
  const all = fields.map(field => ({ isApproval: isApprovalField(field), answer: readField(call, field) }));
  const first = (...says: Answer["says"][]) => all.find(({ answer }) => says.includes(answer.says))?.answer;
  const against = first("no") ?? first("failed");
  if (against) {
    // {"id": "build-7", "success": false} can be a build that was looked up.
    const isRecord = isLookup && against.says === "failed" && plainKey(leafKey(against.path)) !== "ok" && isFields(call.output) && hasId(call.output);
    return isRecord ? { ...against, says: "other", ofRecord: true } : against;
  }
  const unlearned = isLookup ? undefined : plainNo(call);
  if (unlearned && !acceptDespite.includes(unlearned.kind)) return unlearned.answer;
  // {"approved": true} without the usual "ok" is still a yes. {"ok": true} without the usual "approved" isn't.
  const deciding = all.some(({ isApproval }) => isApproval) ? all.filter(({ isApproval }) => isApproval) : all;
  if (deciding.length && !deciding.some(({ answer }) => answer.says === "yes")) {
    return deciding.find(({ answer }) => answer.says === "hidden" || answer.says === "other")?.answer ?? deciding[0]!.answer;
  }
  if (!isLookup && !acceptDespite.includes("error") && answerParts(call.output).some(({ part, wrapped }) => !wrapped && Object.entries(part).some(([key, value]) => ERROR_KEY_RE.test(key) && isFilled(value)))) return { says: "error" };
  return { says: "yes" };
}

/** What a reply has against it that a rule must accept, because good runs went on after it. */
export function doubtIn(call: NormalizedStep): NonNullable<StepReply["acceptDespite"]>[number] | undefined {
  const no = plainNo(call);
  if (no) return no.kind;
  return readAnswer(call, { fields: [] }, false).says === "error" ? "error" : undefined;
}

/**
 * True when a tool said no, so that asking again is right and leaves no second record behind. An error that may hide a
 * success, such as a timeout, doesn't count.
 */
export function wasTurnedDown(call: NormalizedStep, reply?: StepReply): boolean {
  if (!isGoodRead(call) || incompleteRead(call) || mentionsUnclearError(call.output)) return false;
  return ["no", "failed"].includes(readAnswer(call, reply ?? { fields: [] }, false).says) && !waits(call, reply);
}

/** "pending" isn't a no yet, so a second request leaves two open. */
const waits = (call: NormalizedStep, reply?: StepReply): boolean =>
  !!reply?.fields.some(({ path }) => WAITING_WORD_RE.test(String(evaluateSanitizedJsonPath(call.output, path).values[0]).trim()));

/** True when a call replied with a timeout or a similar error instead of an answer, so that nobody knows what became of it. */
export const isLostReply = (call: NormalizedStep, reply?: StepReply): boolean =>
  isGoodRead(call) && !incompleteRead(call) && mentionsUnclearError(call.output) && (!reply?.fields.length || readAnswer(call, reply, false).says !== "yes");

/** The calls without those that were turned down. If the tool only said no, all of them count. */
export function withoutTurnedDown(calls: NormalizedStep[], reply?: StepReply): NormalizedStep[] {
  const kept = calls.length > 1 ? calls.filter(call => !wasTurnedDown(call, reply)) : calls;
  return kept.length ? kept : calls;
}

export interface NeededCalls {
  /** The calls that returned what a later step used, newest first. */
  calls: NormalizedStep[];
  /** False when the rule only has the order of the calls, and doesn't show which reply was used. */
  linked: boolean;
}

/** Follows the rules back from the action to every call that it depends on. */
export function neededCalls({ hardInvariants: { writePreconditions, preparingSteps } }: WorkflowContract, action: NormalizedStep, steps: NormalizedStep[], rootInput: unknown): Map<string, NeededCalls> {
  const found = new Map<string, NeededCalls>();
  const earlier = (tool: string, step: NormalizedStep) => steps.filter(s => s.canonicalToolKey === tool && s.stepIndex < step.stepIndex && isGoodRead(s)).reverse();
  const add = (tool: string, { calls, linked }: NeededCalls) => {
    const known = found.get(tool);
    const all = new Set([...known?.calls ?? [], ...calls]);
    if (all.size) found.set(tool, { calls: [...all].sort((a, b) => b.stepIndex - a.stepIndex), linked: linked && known?.linked !== false });
  };
  const queue = [action];
  const seen = new Set(queue);
  const next = (call: NormalizedStep | undefined) => {
    if (call && !seen.has(call)) seen.add(call), queue.push(call);
  };
  for (let step = queue.shift(); step; step = queue.shift()) {
    const write = step;
    const own = writePreconditions.filter(rule => rule.writeTool === write.canonicalToolKey && rule.requiredReadTool !== rule.writeTool);
    for (const tool of new Set(own.map(rule => rule.requiredReadTool))) {
      const rules = own.filter(rule => rule.requiredReadTool === tool);
      const keys = recordRules(rules);
      const asked = rules.filter(rule => rule.sameRequest);
      const calls = earlier(tool, write).filter(call => keys.length ? keys.every(rule => matchesRead(write, call, rule, rootInput)) : asked.every(rule => isAskedFor(call, write, rule)));
      add(tool, { calls, linked: keys.length + asked.length > 0 });
      next(calls[0]);
    }
  }
  for (const step of preparingSteps ?? []) {
    if (found.has(step.tool)) continue;
    const used = usedCalls(step, earlier(step.tool, action).reverse(), steps).flat();
    add(step.tool, { calls: used, linked: true });
  }
  return found;
}

const isAskedFor = (call: NormalizedStep, write: NormalizedStep, rule: WritePreconditionRule): boolean =>
  askedFor(call, extractStepArgValue(write, rule.correlatedArgPath!)) === "yes";

/** The tools that `neededCalls` can find. */
export function neededTools({ hardInvariants: { outcome, writePreconditions, preparingSteps = [] } }: WorkflowContract): Set<string> {
  const needed = new Set([outcome!.canonicalToolKey, ...preparingSteps.map(({ tool }) => tool)]);
  for (let size = 0; size < needed.size;) {
    size = needed.size;
    for (const rule of writePreconditions) if (needed.has(rule.writeTool)) needed.add(rule.requiredReadTool);
  }
  needed.delete(outcome!.canonicalToolKey);
  return needed;
}

/** IDs and the like. A yes, a small number or a word can be the same by chance. */
const telling = (key: string, value: unknown): boolean =>
  (typeof value === "string" || typeof value === "number") && !isRedacted(value) && String(value).trim().length >= 3 && (isIdField(key) || /\p{N}.*\p{N}/su.test(String(value)) && !/^\d{1,4}(?:\.\d+)?$/.test(String(value)));

interface RelatedCall { call: NormalizedStep; /** How many of the action's values it has too. */ shared: number }

/** The calls of a tool, also failed ones, that were about the same thing as the action: request_approval for the invoice that is paid next. */
function aboutTheSame(tool: string, action: NormalizedStep, needed: Map<string, NeededCalls>, steps: NormalizedStep[]): RelatedCall[] {
  const leaves = (data: unknown) => (data == null ? [] : flattenObjectLeaves(data, [], 6));
  const ids = [action.input, ...[...needed.values()].flatMap(({ calls }) => calls.slice(0, 1).flatMap(call => [call.input, call.output]))]
    .flatMap(leaves).filter(leaf => telling(leaf.pathSegments.at(-1) ?? "", leaf.value)).map(leaf => leaf.value);
  const sent = leaves(action.input).map(leaf => leaf.value).filter(value => value != null && typeof value !== "boolean" && value !== "");
  const has = (call: NormalizedStep, value: unknown): boolean => anyLeaf(call.input, leaf => isSameValue(leaf, value)) || anyLeaf(call.output, leaf => isSameValue(leaf, value));
  return steps.filter(s => s.canonicalToolKey === tool && s.stepIndex < action.stepIndex && ids.some(id => has(s, id)))
    .map(call => ({ call, shared: sent.filter(value => has(call, value)).length }));
}

/**
 * Newest first. Those that share most with the action count, so an approval for a smaller amount isn't mixed up with a
 * refusal for the full one. Calls that ended in an error count only if there are no others.
 */
function closest(all: RelatedCall[]): NormalizedStep[] {
  const good = all.filter(({ call }) => isGoodRead(call));
  const calls = good.length ? good : all;
  const most = Math.max(0, ...calls.map(({ shared }) => shared));
  return calls.filter(({ shared }) => shared === most).map(({ call }) => call).reverse();
}

/**
 * The calls of a tool whose answers count, newest first. Usually that is one group, and its newest answer decides. If
 * two approvers have to say yes, `each` names the argument that tells them apart. Then every approver has a group,
 * because the yes of one doesn't take back the no of the other. If the action names some of them, as in a list of the
 * products that it orders, only those count.
 */
export function answeringCalls(tool: string, isNeeded: boolean, each: string | undefined, action: NormalizedStep, needed: Map<string, NeededCalls>, steps: NormalizedStep[]): NeededCalls[] {
  const known = needed.get(tool);
  // If the action used nothing that a needed tool returned, another rule fails this run.
  if (isNeeded && !known?.calls.length) return [];
  const related = aboutTheSame(tool, action, needed, steps);
  if (!each) return [known ?? { calls: closest(related), linked: true }].filter(({ calls }) => calls.length);
  const groups = new Map<string, RelatedCall[]>();
  for (const item of related) {
    const value = String(extractStepArgValue(item.call, each) ?? "");
    groups.set(value, [...groups.get(value) ?? [], item]);
  }
  const named = [...groups].filter(([value]) => value.length >= 3 && anyLeaf(action.input, leaf => isSameValue(leaf, value)));
  return (named.length ? named : [...groups]).map(([, calls]) => ({ calls: closest(calls), linked: true }));
}

/**
 * The answer that counts among several calls, newest first. The newest one that says yes or no decides. One that only
 * failed, or that can't be read, doesn't take back an earlier yes.
 */
export function decidingAnswer(calls: NormalizedStep[], reply: Pick<StepReply, "fields" | "acceptDespite">, isLookup: boolean, linked = true): Answer | undefined {
  const answers = calls.map(call => readAnswer(call, reply, isLookup));
  // The rule doesn't say which of them the action used.
  if (!linked && answers.some(({ says }) => says === "yes")) return { says: "yes" };
  return answers.find(({ says }) => says === "yes" || says === "no" || says === "other") ?? answers.find(({ says }) => says === "failed") ?? answers[0];
}

/**
 * True when the action itself passes the no on, as in update_claim({"status": "denied"}) or an email that says so. Then
 * the agent read the answer and did what it is there for.
 */
export function passesItOn(action: NormalizedStep, answer: Answer): boolean {
  const shown = "path" in answer && "shown" in answer ? answer.shown : undefined;
  const isNo = (word: string) => isFailedWord(word) || NO_WORD_RE.test(word) || shown?.endsWith(`"${word.trim()}"`);
  const own = flattenObjectLeaves(action.input ?? {}, [], 6).some(({ pathSegments, value }) => {
    const key = plainKey(pathSegments.at(-1) ?? "").replace(/^new/, "");
    if (typeof value === "boolean") return (APPROVAL_FLAG_RE.test(key) && !value) || (REFUSAL_FLAG_RE.test(key) && value);
    return typeof value === "string" && /^(?:status|state|result|outcome|decision|verdict|resolution|disposition)$/.test(key) && isNo(value);
  });
  return own || (toolRole(action.canonicalToolKey, action.mcpServer) === "reports" &&
    anyLeaf(action.input, leaf => typeof leaf === "string" && SAYS_NO_RE.test(leaf)));
}

/** A message that tells somebody about a no, or that the answer isn't there yet. "Do not reply to this email" is no such message. */
const SAYS_NO_RE = new RegExp([
  /\b(?:denied|rejected|declined|refused|unable|unfortunately|failed|sorry|on hold|(?:still|being|under) (?:in )?review(?:ed)?|(?:still )?(?:waiting|pending|awaiting)|needs? (?:a |more )?(?:review|approval))\b/,
  /\b(?:could|can|did|do|does|was|were|is|has|have|wo|would)(?:n['’]t| ?not) (?:\w+ ){0,2}(?:approv\w*|accept\w*|allow\w*|authori[sz]\w*|grant\w*|agree\w*|refund\w*|pay|offer|process\w*|possible|able|eligible|complete\w*|do|go|help|make|proceed|send|give|issue\w*)\b/,
  /\b(?:can['’]t|cannot|couldn['’]t|could not|won['’]t|not (?:been )?approved|not possible|no (?:refund|payment|approval))\b/,
].map(({ source }) => source).join("|"), "i");

export interface StepProblem {
  tool: string;
  result: Exclude<OutcomeResult, { status: "succeeded" }>;
  observedReply?: string;
  /** The argument of the action that is wrong. `tool` is then the action. */
  mismatchedArgs?: string[];
  detail: string;
  fix: string;
}

/** What this run's earlier steps answered, against what they answered in the good runs. A refusal comes before an unclear answer. */
export function checkStepReplies(contract: WorkflowContract, steps: NormalizedStep[], rootInput: unknown): StepProblem | undefined {
  const { outcome, stepReplies = [] } = contract.hardInvariants;
  const action = stepReplies.length ? steps.find(s => s.canonicalToolKey === outcome?.canonicalToolKey) : undefined;
  if (!action) return undefined;
  const needed = neededCalls(contract, action, steps, rootInput);
  const required = neededTools(contract);
  const problems = stepReplies.flatMap(reply => answeringCalls(reply.tool, required.has(reply.tool), reply.each, action, needed, steps).flatMap(({ calls, linked }): StepProblem[] => {
    if (!isGoodRead(calls[0]!)) return passesItOn(action, { says: "error" }) ? [] : [describeError(reply, action.canonicalToolKey, calls[0]!)];
    const isLookup = isLookupHere(calls[0]!, contract);
    const answer = decidingAnswer(calls, reply, isLookup, linked)!;
    if (answer.says === "yes") return checkAmounts(reply, action, calls.filter(call => readAnswer(call, reply, isLookup).says === "yes"));
    return passesItOn(action, answer) ? [] : [describeProblem(reply, action.canonicalToolKey, answer)];
  }));
  problems.push(...stepReplies.flatMap(reply => checkSentIds(reply, action, steps, !!outcome!.allowOlderLookup)));
  return problems.find(({ result }) => result.status === "failed") ?? problems[0];
}

type SentId = NonNullable<StepReply["sends"]>[number];

const wordsIn = (text: string): string[] => text.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** `finance_approval_id` says itself that it is the one of "finance". `second_approval_id` may be anybody's. */
export function isNamedAfter({ argPath, for: value }: Pick<SentId, "argPath" | "for">): boolean {
  const [name, own] = [wordsIn(argPath), wordsIn(String(value))];
  return typeof value === "string" && own.length > 0 && own.join("").length > 1 && own.every(word => name.includes(word));
}

/** A model may write "Finance Team" for "finance_team". */
const answeredFor = (call: NormalizedStep, each: string, value: unknown): boolean => {
  const own = extractStepArgValue(call, each);
  return isSameValue(own, value) || (typeof own === "string" && typeof value === "string" && wordsIn(value).length > 0 && wordsIn(own).join(" ") === wordsIn(value).join(" "));
};

/**
 * The calls that an ID in the action has to come from, if the good runs always took it from the same approver. Empty when
 * they didn't, or when these rules take their values from more than one.
 */
export function callsBehindIds({ hardInvariants: { stepReplies } }: WorkflowContract, tool: string, rules: WritePreconditionRule[], calls: NormalizedStep[]): NormalizedStep[] {
  const { each, sends = [] } = stepReplies?.find(reply => reply.tool === tool) ?? {};
  const from = new Set(sends.filter(({ argPath }) => rules.some(rule => rule.correlatedArgPath === argPath)).map(entry => entry.for));
  return each && from.size === 1 ? calls.filter(call => answeredFor(call, each, [...from][0])) : [];
}

/**
 * The IDs that the action got from the approvals. Every approver that the good runs asked has to be asked. An ID that is
 * named after one of them has to be that one's. Any other has to come from one of the calls, and not twice from the same.
 */
function checkSentIds({ tool, fields, acceptDespite, each, sends = [] }: StepReply, action: NormalizedStep, steps: NormalizedStep[], allowOlder: boolean): StepProblem[] {
  if (!each || action.hasIoPayload === false || action.ioTruncated) return [];
  const calls = steps.filter(s => s.canonicalToolKey === tool && s.stepIndex < action.stepIndex && isGoodRead(s));
  const reply = { tool, fields, ...(acceptDespite ? { acceptDespite } : {}) };
  /** What counts of one approver's calls, newest first. */
  const callsFor = (value: unknown) => withoutTurnedDown(calls.filter(call => answeredFor(call, each, value)), reply).reverse();
  const has = (call: NormalizedStep, path: string, id: unknown) => evaluateSanitizedJsonPath(call.output, path).values.some(found => found != null && isSameValue(found, id));
  return sends.flatMap((entry): StepProblem[] => {
    const { argPath, replyPath, for: value } = entry;
    const sent = extractStepArgValue(action, argPath);
    if (isRedacted(sent)) return [];
    const named = isNamedAfter(entry);
    const problem = { tool: action.canonicalToolKey, mismatchedArgs: [argPath] };
    const wanted = `${tool} returned at ${replyPath}${named ? ` for ${JSON.stringify(value)}` : ""}`;
    const fix = `Send the value that ${wanted}.`;
    if (sent == null || sent === "") return [{ ...problem, result: { status: "failed", reason: "outcome_argument_missing" }, detail: `${action.canonicalToolKey} ran without "${argPath}".`, fix }];
    const unread = { ...problem, result: { status: "unverified", reason: "outcome_read_unknown" }, fix: "Record every tool's request and reply in full, without redaction, on your own machine." } as const;
    if (!calls.some(call => answeredFor(call, each, value))) {
      // Without any answer, or with an error instead of one, another rule fails this run.
      if (steps.some(s => s.canonicalToolKey === tool && s.stepIndex < action.stepIndex && s.isError && answeredFor(s, each, value))) return [];
      if (calls.some(call => call.hasIoPayload === false || call.ioTruncated || isRedacted(extractStepArgValue(call, each)))) return [{ ...unread, detail: `The recording doesn't show whether ${tool} was called with "${each}" ${JSON.stringify(value)}.` }];
      // "finance_team" can be the usual "finance" or somebody else.
      if (calls.some(call => has(call, replyPath, sent) && !sends.some(other => answeredFor(call, each, other.for)))) {
        return [{ ...problem, result: { status: "unverified", reason: "outcome_step_unclear" },
          detail: `"${argPath}" comes from a call of ${tool} with a "${each}" that no good run had. In the good runs it was always ${JSON.stringify(value)}.`,
          fix: `If the ID has to come from ${JSON.stringify(value)}, have the agent ask there. If this one is right too, add this run to your good runs and learn the rule again.` }];
      }
      return [{ ...problem, result: { status: "failed", reason: "write_precondition_missing" },
        detail: `${tool} wasn't called with "${each}" ${JSON.stringify(value)} before ${action.canonicalToolKey}. Every good run did that, and sent the ID from its reply.`,
        fix: `Call ${tool} with "${each}" ${JSON.stringify(value)} before ${action.canonicalToolKey}, and send the ID that it returns.` }];
    }
    const groups = (named ? [value] : [...new Set(calls.map(call => extractStepArgValue(call, each)))]).map(callsFor);
    const at = groups.map(own => own.findIndex(call => has(call, replyPath, sent))).filter(index => index >= 0);
    if (at.includes(0) || (at.length && allowOlder)) {
      const twin = named ? undefined : sends.find(other => other !== entry && calls.some(call => answeredFor(call, each, other.for)) && isSameValue(extractStepArgValue(action, other.argPath), sent));
      return twin ? [{ ...problem, result: { status: "failed", reason: "write_precondition_uncorrelated" }, detail: `"${argPath}" and "${twin.argPath}" have the same ID. In the good runs they came from two calls of ${tool}.`, fix: `Send the ID of each approval once.` }] : [];
    }
    if (at.length) {
      return [{ ...problem, result: { status: "unverified", reason: "outcome_read_older" }, fix,
        detail: `${tool} was called more than once ${named ? `for ${JSON.stringify(value)}` : `for the same "${each}"`}, and "${argPath}" isn't from the last one.` }];
    }
    if (groups.flat().some(incompleteRead)) return [{ ...unread, detail: `The recording doesn't show what ${wanted}.` }];
    const isOther = calls.some(call => has(call, replyPath, sent) && !answeredFor(call, each, value));
    return [{ ...problem, result: { status: "failed", reason: "write_precondition_uncorrelated" }, fix,
      detail: named && isOther ? `"${argPath}" has the ID that ${tool} returned for another "${each}".` : `"${argPath}" isn't what ${wanted}.` }];
  });
}

/** An approval tool can also refuse with an exception or a 403. Then nobody said yes either. */
const describeError = ({ tool }: StepReply, action: string, { httpStatus }: NormalizedStep): StepProblem => ({
  tool, result: { status: "failed", reason: "outcome_step_refused" }, observedReply: httpStatus && httpStatus >= 400 ? `HTTP ${httpStatus}` : TOOL_ERROR,
  detail: `${tool} ended in an error${httpStatus && httpStatus >= 400 ? ` (HTTP ${httpStatus})` : ""}, and ${action} still ran.`,
  fix: `Stop before calling ${action} when ${tool} fails.`,
});

type AmountRule = NonNullable<StepReply["amounts"]>[number];

/** The amount that an earlier step was asked for, or the one in its answer. */
export const amountOf = (call: NormalizedStep, rule: AmountRule): unknown =>
  "requestPath" in rule ? extractStepArgValue(call, rule.requestPath) : evaluateSanitizedJsonPath(call.output, rule.replyPath).values[0];

/** A yes to 50 is no yes to 500. One of the calls that said yes has to cover what the action sends. */
function checkAmounts({ tool, amounts = [] }: StepReply, action: NormalizedStep, calls: NormalizedStep[]): StepProblem[] {
  for (const rule of amounts) {
    const sent = amountsOf(extractStepArgValue(action, rule.argPath));
    const limits = calls.map(call => amountsOf(amountOf(call, rule)));
    // Rounding up to a whole number isn't a mistake, as for the amounts that the input gives.
    if (!sent.length || limits.some(limit => !limit.length || limit.some(most => sent.some(amount => Math.abs(amount) <= Math.ceil(Math.abs(most)))))) continue;
    return [{
      tool, result: { status: "failed", reason: "outcome_step_refused" }, observedReply: SMALLER_AMOUNT,
      detail: `${tool} said yes to a smaller amount than the "${rule.argPath}" that ${action.canonicalToolKey} sent.`,
      fix: `Ask ${tool} for the amount that ${action.canonicalToolKey} sends, or send no more than it said yes to.`,
    }];
  }
  return [];
}

/** What reports show as the reply of a step that failed. */
export const TOOL_ERROR = "tool error";
/** What reports show as the reply of a step that said yes to less. */
export const SMALLER_AMOUNT = "a smaller amount";

/** The advice for a run that has no action because an earlier step, such as an approval, said no. */
export const STOPPED_AFTER_NO = "If the agent was right to stop, tell habaki that this case must not act: tag the cases that must act and those that must not, " +
  "and learn the rule again with --selector-tag and --forbid-tag, as in docs/tutorials/must-not-act.md. If it was wrong, find out why it stopped.";

/** When the run stopped without the action: the earlier step that had said no, which can be why. */
export function refusedBefore(contract: WorkflowContract, steps: NormalizedStep[]): { tool: string; shown?: string } | undefined {
  for (const reply of contract.hardInvariants.stepReplies ?? []) {
    const calls = steps.filter(s => s.canonicalToolKey === reply.tool && isGoodRead(s)).reverse();
    const answer = calls.length ? decidingAnswer(calls, reply, isLookupHere(calls[0]!, contract)) : undefined;
    if (answer?.says === "no" || answer?.says === "failed") return { tool: reply.tool, ...(answer.shown ? { shown: answer.shown } : {}) };
  }
  return undefined;
}

function describeProblem({ tool, fields, each }: StepReply, action: string, answer: Exclude<Answer, { says: "yes" }>): StepProblem {
  if (answer.says === "hidden") {
    return {
      tool, result: { status: "unverified", reason: "outcome_evidence_unavailable" },
      detail: `The recording doesn't have the reply of ${tool} in full, so habaki can't tell whether it said yes before ${action} ran.`,
      fix: "Record every tool's reply in full, without redaction, on your own machine.",
    };
  }
  const usual = fields.length ? ` In the good runs it replied ${describeStepReply({ fields })}.` : "";
  const learn = "If going on after such a reply can be right, add a good run that does and learn the rule again. " +
    `habaki then stops checking that in every run, and the preview says so.`;
  if (answer.says === "no" || answer.says === "failed") {
    const said = answer.shown ?? (answer.path === "$" ? "no" : `${leafKey(answer.path)}: no`);
    return {
      tool, result: { status: "failed", reason: "outcome_step_refused" }, ...(answer.shown ? { observedReply: answer.shown } : {}),
      detail: `${tool} replied ${said}, and ${action} still ran.${usual}${each ? ` Each "${each}" that it was called with needs its own yes.` : ""}`,
      fix: `Read the reply of ${tool} before calling ${action}, and stop when it isn't a yes. ${learn}`,
    };
  }
  const what = answer.says === "error" ? "also reports an error" : answer.says === "unknown" ? answer.path === "$" ? "isn't a yes or a no" : `has no yes or no at ${answer.path}`
    : answer.path === "$" ? `is ${answer.shown ?? "another text"}` : answer.shown ? `has ${answer.shown}` : `has another value at ${answer.path}`;
  const observed = answer.says === "error" ? "success beside an error" : answer.says === "other" ? answer.shown : undefined;
  if (answer.says === "other" && answer.ofRecord) {
    const field = fields.find(({ path }) => path === answer.path)!;
    return {
      tool, result: { status: "unverified", reason: "outcome_step_unclear" }, ...(observed ? { observedReply: observed } : {}),
      detail: `The reply of ${tool} ${what}. That can say that the lookup failed, or it can be a field of the record that it found, such as a payment that didn't go through. habaki can't tell which.${usual}`,
      fix: `Read the reply in your trace. If the lookup failed, or ${action} shouldn't run for such a record, have the agent stop. If the record was found and ${action} was right, ` +
        `take ${JSON.stringify(field).replace(/([:,])(?=["tf])/g, "$1 ")} out of "fields" for ${tool} under "stepReplies" in contract.json. ` +
        `${leafKey(answer.path)} may then be anything in every run. ${action} still has to send what ${tool} returned.`,
    };
  }
  return {
    tool, result: { status: "unverified", reason: "outcome_step_unclear" }, ...(observed ? { observedReply: observed } : {}),
    detail: `The reply of ${tool} ${what}, so habaki can't tell whether ${action} should have run.${usual}`,
    fix: `Read the reply in your trace. If it is a no, have the agent stop before ${action}. If it is a yes, add this run to your good runs and learn the rule again. ` +
      "habaki then stops checking that field in every run, and the preview says so.",
  };
}

/** For a rule from an older habaki, which can't say what the good runs replied: a tool whose reply is plainly a no. */
export function unreadRefusal(contract: WorkflowContract, steps: NormalizedStep[], rootInput: unknown): string | undefined {
  const action = steps.find(s => s.canonicalToolKey === contract.hardInvariants.outcome?.canonicalToolKey);
  if (!action) return undefined;
  for (const [tool, { calls, linked }] of neededCalls(contract, action, steps, rootInput)) {
    if (isLookupHere(calls[0]!, contract)) continue;
    const answer = decidingAnswer(calls, { fields: [] }, false, linked);
    if (answer && (answer.says === "no" || answer.says === "failed") && !passesItOn(action, answer)) return tool;
  }
  return undefined;
}
