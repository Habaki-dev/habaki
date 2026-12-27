import { isStatusCheckName, namesJob, toolRole } from "../ingest/tool-names.js";
import { isSafeStaticJsonPath, SAFE_SUCCESS_STRING_RE, type WaitRule, type WorkflowContract } from "../ir/contract.js";
import type { NormalizedStep, NormalizedTrace } from "../ir/trace.js";
import { cameAfter, evaluateSanitizedJsonPath, extractStepArgValue, incompleteRead, isGoodRead, isIdField, isLookupHere, LOOKUP_RETRIES } from "./check.js";
import { flattenObjectLeaves, type LeafEntry } from "./loops.js";
import { isSameValue } from "./notation.js";
import { ScanPrivacySession } from "./redact.js";
import { leafKey, plainKey } from "./reply-fields.js";
import { canonicalJson } from "./retries.js";
import { APPROVAL_WORD_RE, passesItOn, show } from "./step-replies.js";

/**
 * An agent that waits for a slow job makes the same call until the reply says that the job is done. How often depends
 * on the job, so the number of calls says nothing about the agent. What counts is that the reply went from "not yet" to
 * "done", for the same job. A call that is made again after that, or that never gets there, is still a loop.
 */

const STATE_KEY_RE = /^(?:\w*(?:status|state|phase|stage)|conclusion|result|outcome)$/;
const FINISHED_KEY_RE = /^(?:is)?(?:done|finished|completed?|ready|succeeded|available|live)$/;
const UNFINISHED_KEY_RE = /^(?:is)?(?:running|pending|inprogress|processing|queued|busy)$/;
const PROGRESS_KEY_RE = /^(?:percent(?:age)?|pct|progress|fraction|completion)(?:complete[d]?|done|percent(?:age)?|pct)?$/;
/** Clocks and counters move in every reply, so they don't show that the job got any further. */
const CLOCK_KEY_RE = /(?:at|time|timestamp|date|elapsed|elapsed(?:s|ms|seconds)|duration(?:s|ms|seconds)?|uptime|age|ttl|eta|remaining(?:s|ms|seconds)?|attempts?|polls?|tries|requestid|traceid|correlationid|nonce|etag)$/;
const TIME_VALUE_RE = /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d/;
const BUSY_WORD_RE = /^(?:queued|pending|scheduled|started|in[ _-]?progress|in[ _-]?queue|not[ _-](?:ready|started|finished|done)|incomplete|unfinished|submitted|enqueued|waiting[ _-]\w+(?:[ _-]\w+)?|pending[ _-]\w+|[a-z]+[ _-]?(?:in[ _-]progress|pending)|(?!missing$|outstanding$|existing$|nothing$|warning$|string$)(?:re-?)?[a-z]{2,}ing(?:[ _-]?out)?)$/i;

/** What a reply says when the job went well. "open" or "approved" says something about a record instead. */
const FINISHED_WORD_RE = /^(?:complete|completed|done|ended|finished|succeeded|success|successful|passed|ready|live|deployed|built|exported|imported|processed)$/i;

/** Requests are the same when the tool gets the same input, whatever the order of the fields. */
export function requestOf(step: NormalizedStep): string | undefined {
  if (step.cliInvocation?.allowlistedReadOnly) return canonicalJson([step.cliInvocation.fixedFlags, step.cliInvocation.extractedArgs]);
  if (step.hasIoPayload !== false && (step.input !== null || step.rawInput !== null)) return canonicalJson(step.input ?? step.rawInput);
  return step.inputHash ? `hash:${step.inputHash}` : undefined;
}

const nameOf = ({ pathSegments }: LeafEntry): string => plainKey(pathSegments.filter(s => !s.startsWith("[")).at(-1) ?? "");
const inList = ({ pathSegments }: LeafEntry): boolean => pathSegments.some(s => s.startsWith("["));
const leavesOf = (output: unknown): LeafEntry[] => flattenObjectLeaves(output, [], 6);

/** The reply without what a clock or a counter changes in it. That a time was filled in still counts. */
const stateIn = (output: unknown): string => canonicalJson(leavesOf(output).map(leaf => {
  const { value } = leaf;
  const moves = typeof value === "number" ? !PROGRESS_KEY_RE.test(nameOf(leaf)) : typeof value === "string" && (CLOCK_KEY_RE.test(nameOf(leaf)) || TIME_VALUE_RE.test(value));
  return [leaf.pathSegments, moves ? "moves" : value ?? null];
}));

/** How many calls at the end got the reply that the last one got. The job had stopped moving by then. */
function repeatedAtTheEnd(calls: NormalizedStep[]): number {
  const last = stateIn(calls.at(-1)?.output);
  let count = 0;
  while (count < calls.length && stateIn(calls.at(-1 - count)!.output) === last) count++;
  return count;
}

/** What a reply says about the job by the names of its fields: still busy, or anything else that a state can say. */
export function workState(output: unknown): "busy" | "settled" | undefined {
  const read = (leaves: LeafEntry[]): "busy" | "settled" | undefined => {
    let found: "settled" | undefined;
    let progress: "busy" | "settled" | undefined;
    for (const leaf of leaves) {
      const { value } = leaf;
      const key = nameOf(leaf);
      if (typeof value === "string" && (STATE_KEY_RE.test(key) || !leaf.pathSegments.length)) {
        if (BUSY_WORD_RE.test(value.trim())) return "busy";
        found = "settled";
      } else if (typeof value === "boolean" && (FINISHED_KEY_RE.test(key) || UNFINISHED_KEY_RE.test(key))) {
        if (value === UNFINISHED_KEY_RE.test(key)) return "busy";
        found = "settled";
      } else if (typeof value === "number" && PROGRESS_KEY_RE.test(key)) {
        progress = value < 1 || (value > 1 && value < 100) ? "busy" : "settled";
      }
    }
    return found ?? progress;
  };
  const leaves = leavesOf(output);
  return read(leaves.filter(leaf => !inList(leaf))) ?? read(leaves.filter(inList));
}

/** False when an ID changed between two replies. `get_next_ticket` gives another ticket each time, and isn't waiting for anything. */
function aboutTheSame(first: unknown, last: unknown): boolean {
  const ids = (output: unknown) => new Map(leavesOf(output).filter(leaf => leaf.value != null && !CLOCK_KEY_RE.test(nameOf(leaf)) && isIdField(leaf.pathSegments.at(-1)))
    .map(leaf => [canonicalJson(leaf.pathSegments), leaf.value]));
  const before = ids(first);
  return [...ids(last)].every(([path, value]) => !before.has(path) || isSameValue(before.get(path), value));
}

const isVerifiedRead = ({ policy }: NormalizedStep): boolean => policy.verified && policy.sideEffect === "read_only";

/**
 * Whether a tool can be a status check: by the config or by its name. A name such as `query_build` is enough only when
 * the good runs waited with it. One that says nothing, such as `capture_card`, never is, whatever the good runs did,
 * because each call may change something. The preview and the failure then ask for the setting.
 */
export function mayWaitOn(step: Pick<NormalizedStep, "canonicalToolKey" | "policy" | "mcpServer">, contract: WorkflowContract): boolean {
  const { outcome, waits } = contract.hardInvariants;
  if (!outcome || outcome.canonicalToolKey === step.canonicalToolKey || step.policy.sideEffect === "mutating") return false;
  return isLookupHere(step, contract) || isStatusCheckName(step.canonicalToolKey, step.mcpServer) ||
    (!!waits?.some(({ tool }) => tool === step.canonicalToolKey) && toolRole(step.canonicalToolKey, step.mcpServer) === "reads");
}

/** Words for one state. "Completed" isn't in a group with "succeeded", because a job that failed can be completed. */
const sameStates = (): RegExp[] => [/^(?:success|succeeded|successful)$/i, /^(?:completed?|done|finished)$/i, APPROVAL_WORD_RE];

const isDone = (step: NormalizedStep, { donePath, doneValues }: WaitRule): boolean => {
  const state = evaluateSanitizedJsonPath(step.output, donePath).values[0];
  return doneValues.some(done => done === state || (typeof done === "string" && typeof state === "string" &&
    (done.toLowerCase() === state.trim().toLowerCase() || sameStates().some(words => words.test(done) && words.test(state.trim())))));
};

/**
 * How many of these calls nothing explains, or undefined when the agent didn't wait with them, or stopped before the
 * wait had ended. The calls got the same request, and are all from before the action or all from after it. The one
 * that said "done" counts, and so does every call after it.
 */
function afterWaiting(calls: NormalizedStep[], contract: WorkflowContract, beforeAction: boolean): number | undefined {
  const [first, last] = [calls[0], calls.at(-1)];
  if (calls.length < 2 || !first || !last || !mayWaitOn(first, contract) || calls.some(call => call.isError || incompleteRead(call))) return undefined;
  const same = repeatedAtTheEnd(calls);
  const rule = contract.hardInvariants.waits?.find(({ tool }) => tool === first.canonicalToolKey);
  const from = (isOver: (call: NormalizedStep) => boolean): number | undefined => {
    let count = 0;
    while (count < calls.length && isOver(calls.at(-1 - count)!)) count++;
    return count > 0 && count < calls.length ? Math.max(count, same) : undefined;
  };
  const ended = (rule && from(call => isDone(call, rule))) ??
    (workState(first.output) === "busy" ? from(call => workState(call.output) === "settled") : undefined);
  // A person has said that the tool changes nothing. Then any change in the reply came from somewhere else.
  if (isVerifiedRead(first)) return ended ?? (same < calls.length && !(beforeAction && workState(last.output) === "busy") ? same : undefined);
  return aboutTheSame(first.output, last.output) ? ended : undefined;
}

export interface Repeats {
  /** Identical calls, without those that a wait explains. */
  count: number;
  allowed: number;
  /** Some of the calls belong to a wait and aren't in `count`. */
  waited: boolean;
  /** A lookup that may run twice, if its reply hadn't changed before the action. */
  changedEarly: boolean;
  /** The last of these calls before the action, or else after it, still said that the work was going on. */
  stillBusy?: "before" | "after";
}

/** How often the same call was made, and how often it may be. `calls` got the same request, in the order they ran. */
export function judgeRepeats(calls: NormalizedStep[], contract: WorkflowContract, action: NormalizedStep | undefined, nothingMade = false): Repeats {
  const first = calls[0]!;
  const tool = first.canonicalToolKey;
  const { outcome, preparingSteps } = contract.hardInvariants;
  const learned = contract.tools[tool]?.maxExactRepeats ?? 1;
  const isAfter = (call: NormalizedStep) => action !== undefined && cameAfter(call, action);
  const parts = [calls.filter(call => !isAfter(call)), calls.filter(isAfter)] as const;
  const [kept, keptAfter] = parts.map((part, i) => afterWaiting(part, contract, i === 0));
  const before = parts[0];
  const count = (kept ?? before.length) + (keptAfter ?? parts[1].length);
  // The action changes the record, so an agent that reads it again to check its own work sees another reply.
  const sameReply = kept !== undefined || before.every((call, i) => i === 0 || (!incompleteRead(call) && canonicalJson(call.output) === canonicalJson(before[0]!.output)));
  // One more look at a record is harmless. Without a verified policy, nothing but the action may have changed the
  // reply. The reply alone proves nothing: a mocked or idempotent create returns the same record twice, and that
  // must fail.
  const mayRepeat = preparingSteps?.some(step => step.tool === tool && !step.once);
  const reads = mayWaitOn(first, contract);
  const harmless = !!outcome && (mayRepeat || (reads && (sameReply || isVerifiedRead(first))));
  const state = parts.map(part => part.length > 0 && workState(part.at(-1)!.output) === "busy");
  return {
    count, allowed: nothingMade ? Math.max(learned, LOOKUP_RETRIES) : harmless ? Math.max(learned, 2) : learned,
    waited: count < calls.length, changedEarly: !!outcome && !harmless && reads,
    ...(action && state[0] ? { stillBusy: "before" as const } : state[1] ? { stillBusy: "after" as const } : {}),
  };
}

/** What would make these repeats pass, if they are right. Only advice that works is worth printing. */
export interface RepeatFix {
  /** Marking the tool as read-only in the settings is enough. */
  markRead: boolean;
  /** `maxExactRepeats` that is. Undefined when the tool changes something, by its name or by the settings. */
  limit?: number;
  /** `safeToRetry` for the tool is enough, because the repeats came after a timeout or a similar error. */
  safeRetry?: true;
  /** habaki doesn't know whether the tool only reads. */
  unclear: boolean;
  stillBusy?: "before" | "after";
}

/** `groups` are all calls of one tool, those with the same request together. */
export function fixForRepeats(groups: NormalizedStep[][], contract: WorkflowContract, action: NormalizedStep | undefined): RepeatFix {
  const step = groups[0]![0]!;
  const passes = (group: NormalizedStep[]) => { const { count, allowed } = judgeRepeats(group, contract, action); return count <= allowed; };
  const asRead = groups.map(group => group.map(call => ({ ...call, policy: { ...call.policy, verified: true, sideEffect: "read_only" as const } })));
  // A second record fails by a rule of its own, whatever the settings say about repeats.
  const makesOne = contract.hardInvariants.preparingSteps?.some(({ tool, once }) => once && tool === step.canonicalToolKey);
  const canBeRead = !makesOne && step.policy.sideEffect !== "mutating" && !isVerifiedRead(step) && contract.hardInvariants.outcome?.canonicalToolKey !== step.canonicalToolKey;
  const changes = makesOne || step.policy.sideEffect === "mutating" || (!mayWaitOn(step, contract) && ["acts", "reports"].includes(toolRole(step.canonicalToolKey, step.mcpServer)));
  const over = groups.filter(group => !passes(group));
  const stillBusy = over.map(group => judgeRepeats(group, contract, action).stillBusy).find(Boolean);
  return {
    markRead: canBeRead && asRead.every(passes),
    ...(changes || !contract.tools[step.canonicalToolKey] || contract.hardInvariants.outcome?.canonicalToolKey === step.canonicalToolKey ? {}
      : { limit: Math.max(...over.map(group => judgeRepeats(group, contract, action).count)) }),
    unclear: !changes && !mayWaitOn(step, contract),
    ...(stillBusy ? { stillBusy } : {}),
  };
}

/** The IDs of the jobs that this run may wait for, or undefined when the rule or the recording doesn't show any. */
function jobsOf({ job }: WaitRule, steps: NormalizedStep[], rootInput: unknown): unknown[] | undefined {
  if (!job) return undefined;
  const sources = job.from === undefined ? [rootInput] : steps.filter(s => s.canonicalToolKey === job.from && isGoodRead(s)).map(s => s.output);
  const ids = sources.flatMap(source => evaluateSanitizedJsonPath(source, job.path).values).filter(value => value != null && typeof value !== "object");
  return ids.length ? ids : undefined;
}

/**
 * The most times in a row that a call failed. A long wait can hit a short outage more than once, so an answer that the
 * job is still running starts the count again.
 */
export function failuresInARow(failed: NormalizedStep[], steps: NormalizedStep[], contract: WorkflowContract): number {
  const tool = failed[0]!.canonicalToolKey;
  const rule = contract.hardInvariants.waits?.find(wait => wait.tool === tool);
  let [most, count] = [0, 0];
  for (const step of steps.filter(s => s.canonicalToolKey === tool)) {
    if (failed.includes(step)) most = Math.max(most, ++count);
    else if (!step.isError && mayWaitOn(step, contract) && (workState(step.output) === "busy" || (rule && !isDone(step, rule)))) count = 0;
  }
  return most;
}

export type WaitProblem = "unfinished" | "skipped" | "other_job" | "unclear";

export interface FoundWaitProblem {
  problem: WaitProblem;
  /** What the job had ended with, such as `status: "failed"`. Missing while it was still running. */
  ended?: string;
}

/** Calls for the same job, in the order in which each job was last asked about. */
function byJob(calls: NormalizedStep[], { job }: Pick<WaitRule, "job">): NormalizedStep[][] {
  const groups = new Map<string, NormalizedStep[]>();
  for (const call of calls) {
    const key = `${call.canonicalToolKey}\0${(job && extractStepArgValue(call, job.argPath)) ?? requestOf(call)}`;
    const known = groups.get(key) ?? [];
    groups.delete(key);
    groups.set(key, [...known, call]);
  }
  return [...groups.values()];
}

const argumentsOf = (step: NormalizedStep): unknown[] => step.input == null ? [] : leavesOf(step.input).map(leaf => leaf.value).filter(value => value != null);

/** An agent that tells somebody that the job is still running, or that it failed, has read the reply. */
function tellsState(action: NormalizedStep, { output }: NormalizedStep, { donePath }: WaitRule): boolean {
  const state = evaluateSanitizedJsonPath(output, donePath).values[0];
  // An email can say "unfortunately" without the word that the tool used. While the job runs, only that word counts.
  const isBusy = workState(output) === "busy";
  if (!(isBusy && toolRole(action.canonicalToolKey, action.mcpServer) === "reports")) {
    const shown = show(donePath, state);
    if (passesItOn(action, { says: "no", path: donePath, ...(shown ? { shown } : {}) })) return true;
  }
  if (typeof state !== "string" || !state.trim() || toolRole(action.canonicalToolKey, action.mcpServer) !== "reports") return false;
  const inWords = (text: string) => ` ${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
  return argumentsOf(action).some(value => typeof value === "string" && inWords(value).includes(inWords(state)));
}

/** What is wrong with how a run waited, by a rule from the good runs. `steps` are the calls of the main agent. */
export function checkWait(rule: WaitRule, steps: NormalizedStep[], action: NormalizedStep, rootInput: unknown): FoundWaitProblem | undefined {
  const calls = steps.filter(s => s.canonicalToolKey === rule.tool && isGoodRead(s) && (rule.beforeAction ? cameAfter(action, s) : cameAfter(s, action)));
  if (!calls.length) return rule.required ? { problem: "skipped" } : undefined;
  const jobs = jobsOf(rule, steps, rootInput);
  const own = jobs ? calls.filter(call => jobs.some(id => isSameValue(extractStepArgValue(call, rule.job!.argPath), id))) : calls;
  if (!own.length) return rule.beforeAction && !rule.required ? undefined : { problem: "other_job" };
  if (!rule.beforeAction) return undefined;
  const last = byJob(own, rule).map(group => group.at(-1)!);
  const used = argumentsOf(action);
  const isUsed = (id: unknown) => used.some(value => isSameValue(value, id));
  // A job that failed may be started again, if the action doesn't use the one that failed. One that is still running
  // when the agent acts was not waited for.
  const open = last.filter((call, i) => !isDone(call, rule) && !tellsState(action, call, rule) &&
    (i === last.length - 1 || workState(call.output) === "busy" || (rule.job && isUsed(extractStepArgValue(call, rule.job.argPath)))));
  // The agent started two jobs, uses both, and asked about one.
  if (!open.length && rule.required && rule.job?.from && jobs?.some(id => isUsed(id) && !own.some(call => isSameValue(extractStepArgValue(call, rule.job!.argPath), id)))) return { problem: "skipped" };
  if (!open.length) return undefined;
  if (open.every(incompleteRead)) return { problem: "unclear" };
  const over = open.every(call => workState(call.output) === "settled") ? open.at(-1)! : undefined;
  const ended = over && show(rule.donePath, evaluateSanitizedJsonPath(over.output, rule.donePath).values[0]);
  return { problem: "unfinished", ...(ended ? { ended } : {}) };
}

/** Fields that say what became of a job, best first. */
const rankOf = (path: string, value: unknown): number => {
  const key = plainKey(leafKey(path));
  // GitHub says status "completed" with conclusion "failure". How it ended counts, not that it did.
  if (typeof value === "string") return /^(?:conclusion|result|outcome)$/.test(key) ? -1 : STATE_KEY_RE.test(key) ? 0 : path === "$" ? 1 : 4;
  if (typeof value === "boolean") return FINISHED_KEY_RE.test(key) || UNFINISHED_KEY_RE.test(key) ? 2 : 5;
  return PROGRESS_KEY_RE.test(key) ? 3 : 9;
};

/** The field that changed when the job was done, and what it said then. `waits` holds, for each run, the calls for its last job. */
function doneField(waits: NormalizedStep[][], privacy: ScanPrivacySession): Pick<WaitRule, "donePath" | "doneValues"> | undefined {
  const paths = leavesOf(waits[0]!.at(-1)!.output).flatMap(leaf => pathOf(leaf, privacy).map(path => ({ path, rank: rankOf(path, leaf.value) })))
    .filter(({ rank }) => rank < 9).sort((a, b) => a.rank - b.rank);
  for (const { path } of paths) {
    const at = (call: NormalizedStep) => evaluateSanitizedJsonPath(call.output, path).values[0];
    const done = [...new Set(waits.map(calls => at(calls.at(-1)!)))];
    const isStatus = STATE_KEY_RE.test(plainKey(leafKey(path))) || path === "$";
    if (done.length > (isStatus ? 4 : 1) || !done.every(value => typeof value === "string"
      ? SAFE_SUCCESS_STRING_RE.test(value) && privacy.sanitizeLabel(value, "scope") === value : typeof value === "boolean" || typeof value === "number")) continue;
    // Once it says "done" it keeps saying so, and at least one run saw it say something else first.
    const settles = waits.every(calls => {
      const from = calls.findIndex(call => done.includes(at(call)));
      return calls.slice(from).every(call => done.includes(at(call)));
    });
    if (settles && waits.some(calls => !done.includes(at(calls[0]!)))) return { donePath: path, doneValues: done as WaitRule["doneValues"] };
  }
  return undefined;
}

/** The path of a field, or nothing if it is in a list or its name can't go into a rule. */
function pathOf(leaf: LeafEntry, privacy: ScanPrivacySession): string[] {
  if (inList(leaf)) return [];
  const path = privacy.sanitizeJsonPath(leaf.pathSegments);
  return isSafeStaticJsonPath(path, privacy, { allowWildcard: false, requireDollar: true }) ? [path] : [];
}

/** Which argument names the job, and where the run got it: from the tool that started it, or from the run's input. */
function jobField(waits: NormalizedStep[][], runs: NormalizedStep[][], inputs: unknown[], privacy: ScanPrivacySession): WaitRule["job"] {
  const args = leavesOf(waits[0]![0]!.input).flatMap(leaf => pathOf(leaf, privacy)).filter(path => path !== "$").map(path => path.slice(2))
    .sort((a, b) => Number(isIdField(b)) - Number(isIdField(a)));
  for (const argPath of args) {
    const ids = waits.map(calls => extractStepArgValue(calls.at(-1)!, argPath));
    if (ids.some(id => id == null || typeof id === "object" || typeof id === "boolean") || new Set(ids.map(String)).size < 2) continue;
    const fieldsWith = (data: unknown, id: unknown): string[] => data == null ? [] : leavesOf(data).filter(leaf => isSameValue(leaf.value, id)).flatMap(leaf => pathOf(leaf, privacy));
    const shared = (perRun: string[][]): string | undefined => perRun[0]?.find(path => perRun.every(paths => paths.includes(path)));
    const inInput = shared(inputs.map((input, i) => fieldsWith(input, ids[i])));
    if (inInput) return { argPath, path: inInput };
    // The first tool that returned it is the one that knows which job this is about.
    const before = runs.map((steps, i) => steps.filter(s => s.stepIndex < waits[i]![0]!.stepIndex && s.canonicalToolKey !== waits[i]![0]!.canonicalToolKey && isGoodRead(s)));
    for (const from of new Set(before[0]!.map(s => s.canonicalToolKey))) {
      const path = shared(before.map((steps, i) => [...new Set(steps.filter(s => s.canonicalToolKey === from).flatMap(s => fieldsWith(s.output, ids[i])))]));
      if (path) return { argPath, from, path };
    }
  }
  return undefined;
}

/** True when the agent itself changed what it was looking at: it read a ticket, set its status and read it again. */
function changedItself(calls: NormalizedStep[], steps: NormalizedStep[]): boolean {
  const from = calls.length - repeatedAtTheEnd(calls);
  const [before, after] = [calls[from - 1], calls[from]];
  if (!before || !after) return false;
  const asked = argumentsOf(before);
  return steps.some(s => s.stepIndex > before.stepIndex && s.stepIndex < after.stepIndex && s.canonicalToolKey !== before.canonicalToolKey &&
    !["reads", "reports"].includes(toolRole(s.canonicalToolKey, s.mcpServer)) &&
    (workState(before.output) !== "busy" || argumentsOf(s).some(value => asked.some(id => isSameValue(value, id)))));
}

/**
 * The field that said that the job was done, if each good run asked once and got that answer. Nothing shows what the
 * tool says before that, so only words that mean "finished" count.
 */
export function finishedField(calls: NormalizedStep[], privacy = new ScanPrivacySession()): Pick<WaitRule, "donePath" | "doneValues"> | undefined {
  if (!calls.length) return undefined;
  const paths = leavesOf(calls[0]!.output).flatMap(leaf => pathOf(leaf, privacy).map(path => ({ path, rank: rankOf(path, leaf.value) })))
    .filter(({ rank }) => rank < 4).sort((a, b) => a.rank - b.rank);
  for (const { path } of paths) {
    const key = plainKey(leafKey(path));
    const done = [...new Set(calls.map(call => evaluateSanitizedJsonPath(call.output, path).values[0]))];
    if (done.every(value => typeof value === "string" ? FINISHED_WORD_RE.test(value)
      : typeof value === "boolean" ? value === FINISHED_KEY_RE.test(key) : value === 100)) return { donePath: path, doneValues: done as WaitRule["doneValues"] };
  }
  return undefined;
}

/**
 * The tools that the good runs waited with, and how each says that the job is done. A tool that changes something by
 * its name or by the config is left out, however often the good runs called it.
 */
export function learnWaits(contract: WorkflowContract, traces: NormalizedTrace[]): WaitRule[] {
  const action = contract.hardInvariants.outcome?.canonicalToolKey;
  if (!action) return [];
  const privacy = new ScanPrivacySession();
  const runs = traces.map(trace => trace.steps.filter(s => s.agentScopeId === contract.agentScopeId));
  const actions = runs.map(steps => steps.find(s => s.canonicalToolKey === action));
  if (!actions.every(step => step !== undefined)) return [];
  const preparing = new Set(contract.hardInvariants.preparingSteps?.map(step => step.tool));
  return [...new Set(runs.flat().map(s => s.canonicalToolKey))].flatMap((tool): WaitRule[] => {
    const example = runs.flat().find(s => s.canonicalToolKey === tool)!;
    const acts = !isStatusCheckName(tool, example.mcpServer) && !isVerifiedRead(example) && ["acts", "reports"].includes(toolRole(tool, example.mcpServer));
    if (tool === action || preparing.has(tool) || acts || example.policy.sideEffect === "mutating" || privacy.sanitizeLabel(tool, "tool") !== tool) return [];
    for (const beforeAction of [true, false]) {
      const found = runs.map((steps, i) => byJob(steps.filter(s => s.canonicalToolKey === tool && isGoodRead(s) &&
        (beforeAction ? cameAfter(actions[i]!, s) : cameAfter(s, actions[i]!))), {}).at(-1) ?? []);
      const kept = found.flatMap((calls, i) => calls.length ? [i] : []);
      const waits = kept.map(i => found[i]!);
      if (!waits.length || waits.flat().some(incompleteRead)) continue;
      const waited = waits.some((calls, i) => repeatedAtTheEnd(calls) < calls.length && aboutTheSame(calls[0]!.output, calls.at(-1)!.output) && !changedItself(calls, runs[kept[i]!]!));
      const once = !waited && beforeAction && waits.every(calls => repeatedAtTheEnd(calls) === calls.length);
      const done = waited ? doneField(waits, privacy) : once ? finishedField(waits.map(calls => calls.at(-1)!), privacy) : undefined;
      if (!done) continue;
      const job = jobField(waits, kept.map(i => runs[i]!), kept.map(i => traces[i]!.rootInput), privacy);
      // If no good run had to wait, it has to be clear that this is a job: the agent started it, or the name says so.
      const starter = job?.from && runs.flat().find(s => s.canonicalToolKey === job.from);
      if (once && (!mayWaitOn(example, contract) || !job || !(namesJob(tool, example.mcpServer) || (starter && !isLookupHere(starter, contract) && toolRole(starter.canonicalToolKey, starter.mcpServer) !== "reads")))) continue;
      const rule: WaitRule = { tool, ...done, ...(beforeAction ? { beforeAction: true as const } : {}), ...(job ? { job } : {}) };
      const fits = (candidate: WaitRule) => runs.every((steps, i) => !checkWait(candidate, steps, actions[i]!, traces[i]!.rootInput));
      const required: WaitRule = { ...rule, required: true };
      // The rule has to fit the runs that it comes from.
      if (waited && beforeAction && kept.length === runs.length && fits(required)) return [required];
      if (fits(rule)) return [rule];
    }
    return [];
  });
}

/**
 * Status checks before the action whose answer no rule judges, for the preview. `unreadable` ones were asked until the
 * reply changed, but nothing in it says "done" in a way that habaki can save.
 */
export function uncheckedWaits(contract: WorkflowContract, traces: NormalizedTrace[]): Array<{ tool: string; unreadable: boolean }> {
  const { outcome, waits, preparingSteps } = contract.hardInvariants;
  const known = new Set([outcome?.canonicalToolKey, ...(waits ?? []).filter(wait => wait.beforeAction).map(wait => wait.tool), ...(preparingSteps ?? []).map(step => step.tool)]);
  const found = new Map<string, boolean>();
  for (const trace of traces) {
    const steps = trace.steps.filter(s => s.agentScopeId === contract.agentScopeId && isGoodRead(s));
    const action = steps.find(s => s.canonicalToolKey === outcome?.canonicalToolKey);
    for (const calls of action ? byJob(steps.filter(s => !known.has(s.canonicalToolKey) && cameAfter(action, s)), {}) : []) {
      const { canonicalToolKey: tool, mcpServer, output } = calls.at(-1)!;
      if (!["reads", "unclear"].includes(toolRole(tool, mcpServer)) && !isStatusCheckName(tool, mcpServer)) continue;
      const waited = repeatedAtTheEnd(calls) < calls.length && aboutTheSame(calls[0]!.output, output) && !changedItself(calls, steps);
      if (waited || ((namesJob(tool, mcpServer) || isStatusCheckName(tool, mcpServer)) && workState(output))) found.set(tool, waited || !!found.get(tool));
    }
  }
  return [...found].map(([tool, unreadable]) => ({ tool, unreadable }));
}
