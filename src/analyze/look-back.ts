import { preparingRole, toolRole, asksForApproval, subjectWords } from "../ingest/tool-names.js";
import type { NormalizedStep, NormalizedTrace } from "../ir/trace.js";
import { isIdField } from "./check.js";
import { flattenObjectLeaves } from "./loops.js";
import { isRedacted } from "./redact.js";
import { contradictions, isFailedWord, trialArguments, WRAPPER_RE } from "./reply.js";
import { anyLeaf, showsValue } from "./same-value.js";

/**
 * Looks through recorded runs for actions that may have been skipped, repeated or done on the wrong record, before
 * anybody has written a rule. Each finding is a run to read, not a verdict. When a run doesn't show enough, it says
 * nothing: a list with false alarms in it isn't read twice.
 */
export type LookBackKind = "claimed_after_error" | "claimed_not_done" | "repeated" | "repeated_after_timeout" | "unseen_id" | "skipped";

/** The order of the list: what the run itself shows comes before what only a comparison with other runs shows. */
export const LOOK_BACK_ORDER: LookBackKind[] = ["claimed_after_error", "claimed_not_done", "repeated", "repeated_after_timeout", "unseen_id", "skipped"];

export interface LookBackFinding {
  kind: LookBackKind;
  trace: NormalizedTrace;
  /** The tool that it is about, or undefined if the agent's words fit no tool in particular. */
  tool?: string;
  /** The calls that the finding is about, to know where to look in the run. */
  steps: NormalizedStep[];
  /** The word the agent used, such as "refunded". */
  word?: string;
  /** The argument with the ID. */
  field?: string;
  /** How many runs did it the usual way. */
  support?: { did: number; of: number };
  /** How many more tools the run skipped. */
  more?: number;
}

export interface LookBackResult {
  findings: LookBackFinding[];
  runs: number;
  /** Runs with at least one call that looks like an action. */
  withActions: number;
  /** Runs that recorded what the agent wrote. Without that, a false claim can't be found. */
  withText: number;
  /** Runs with an action and a part that is hidden, cut short or missing, so an ID can come from there. */
  unsureIds: number;
  /** Whether any job has enough runs to compare them. */
  comparable: boolean;
  /** Runs without the usual action that gave a reason, had an error or did something else instead. */
  setAside: number;
}

type Outcome = "worked" | "failed" | "unknown";

/** A tool that returns nothing, as Python and JavaScript write it. It says nothing about a failure. */
const NOTHING_RE = /^\s*(?:none|null|undefined)?\s*$/i;

/** How agent frameworks and MCP servers tell the agent in plain text that a call failed. */
const CALL_FAILED_RE = /^\s*(?:<tool_use_error>|an error occurred while running the tool\b|(?:error|failed|failure|exception)\b[^.:\n]{0,40}\b(?:call|calling|execut(?:e|ing)|run|running|invok(?:e|ing))\b|mcp error\b|\d+ validation errors? for\b|traceback \(most recent)/i;
/** The call may have worked, although no answer came. "timeout must be a number" isn't one. */
const NO_ANSWER_RE = /\btimed[ -]?out\b|\b(?:read|request|response|gateway|connection|socket) time-?out\b|\bE(?:SOCKET)?TIMEDOUT\b|\bdeadline exceeded\b/i;

/** MCP servers often wrap a reply: {"result": "{\"error\": \"locked\"}"}, or a list of text parts. This opens it. */
function opened(value: unknown, depth = 0): unknown {
  if (depth > 4 || value == null) return value;
  if (typeof value === "string") {
    if (!/^\s*[[{]/.test(value)) return value;
    try { return opened(JSON.parse(value), depth + 1); } catch { return value; }
  }
  const parts = Array.isArray(value) ? value : (value as Record<string, unknown>)["content"];
  if (Array.isArray(parts) && parts.length === 1 && parts[0] && typeof parts[0] === "object" && (parts[0] as Record<string, unknown>)["type"] === "text") {
    return opened((parts[0] as Record<string, unknown>)["text"], depth + 1);
  }
  if (Array.isArray(value)) return value;
  const fields = Object.entries(value);
  if (fields.length === 1 && WRAPPER_RE.test(fields[0]![0]) && typeof fields[0]![1] === "string") return opened(fields[0]![1], depth + 1);
  return value;
}

/** What a reply says without a rule: failed only when it clearly says so, unknown when the answer never came. */
export function outcomeOf(step: NormalizedStep): Outcome {
  if (step.isError) return /^(?:timeout|network|http_5xx|cancelled)$/.test(step.errorClass ?? "") ? "unknown" : "failed";
  if (trialArguments(step).length) return "failed";
  const output = opened(step.output);
  if (output == null) return "worked";
  const failed = typeof output === "string" ? !NOTHING_RE.test(output) && (isFailedWord(output) || CALL_FAILED_RE.test(output)) :
    contradictions({ ...step, output }, "$").some(found => found === "error" || found === "failed_status");
  if (!failed) return "worked";
  return NO_ANSWER_RE.test(typeof output === "string" ? output : stable(output)) ? "unknown" : "failed";
}

const wordsOfTool = (step: { canonicalToolKey: string; mcpServer?: string }) => subjectWords(step.canonicalToolKey, step.mcpServer);

const PAST: Record<string, string[]> = {
  cancel: ["cancelled", "canceled"], send: ["sent"], pay: ["paid"], make: ["made"], ship: ["shipped"], drop: ["dropped"], stop: ["stopped"],
  submit: ["submitted"], refer: ["referred"], transfer: ["transferred"], reset: ["reset"], rebook: ["rebooked"], tag: ["tagged"], swap: ["swapped"],
  update: ["updated", "changed", "modified"], modify: ["updated", "changed", "modified"], change: ["updated", "changed", "modified"], edit: ["updated", "changed", "modified", "edited"],
};
const CLAIMABLE = new Set([
  "add", "apply", "approve", "archive", "assign", "book", "cancel", "change", "charge", "close", "create", "delete", "deploy", "disable", "edit", "email", "enable",
  "escalate", "exchange", "file", "grant", "invite", "issue", "make", "merge", "modify", "notify", "open", "pay", "post", "publish", "refund", "register", "reject", "remove",
  "replace", "reschedule", "reserve", "reset", "resolve", "restart", "return", "revoke", "schedule", "send", "ship", "submit", "transfer", "update", "upload",
]);
const pastForms = (verb: string): string[] => PAST[verb] ?? [verb.endsWith("e") ? `${verb}d` : /[^aeiou]y$/.test(verb) ? `${verb.slice(0, -1)}ied` : `${verb}ed`];

/** What the agent wrote to the person, without its tool calls and its thinking. */
export function saidTexts(value: unknown, depth = 0): string[] {
  if (depth > 8 || value == null) return [];
  if (typeof value === "string") {
    const text = value.replace(/<(think(?:ing)?|reasoning|scratchpad)>[\s\S]*?(?:<\/\1>|$)/gi, "\n");
    return text.trim() ? [text] : [];
  }
  if (Array.isArray(value)) return value.flatMap(item => saidTexts(item, depth + 1));
  if (typeof value !== "object") return [];
  const part = value as Record<string, unknown>;
  if (typeof part["type"] === "string" && /tool|function|reasoning|thinking/.test(part["type"])) return [];
  if (typeof part["text"] === "string") return saidTexts(part["text"], depth + 1);
  for (const key of ["content", "parts", "message", "messages", "choices", "candidates", "output", "generations", "answer", "response", "reply", "result", "final_output"]) {
    if (part[key] != null) return saidTexts(part[key], depth + 1);
  }
  return [];
}

const NOT_A_CLAIM = /\b(?:if|once|when|after|until|unless|would|will|can|could|should|cannot|might|before|to be|not|never|unable|no|whether|assuming|previously|earlier|yet|needs?)\b|n['’]t\b|\?/i;
/** "May" is also a month. */
const MAY = /\bmay\b/;
const NOUNS: Record<string, string> = { cancel: "cancellation", book: "booking", pay: "payment", modify: "modification", delete: "deletion", register: "registration" };
const FILLER = "(?:(?:now|just|also|successfully|fully|gone ahead and)\\s+)*";
/** Neither has "already": "it has already been refunded" tells how things stand, not what the agent did. */
const JUST = "(?:(?:now|just|also|successfully|fully)\\s+)*";
/** Where a statement starts. "The file that I created" and "the file we just created" only name a thing. */
const START = "(?:^|[.,;:!*)-]\\s*|\\b(?:and|but|now|so|then|therefore)\\s+)";
/** "We reset your settings" can sum up what the customer did with the agent's help, so "we" needs a "have". */
const AGENT = "(?:I(?:['’]ve|\\s+have)?|we(?:['’]ve|\\s+have))";
const HANDLED = "(?:processed|completed|initiated|submitted|requested|issued|placed|made|confirmed)";

/** The words with which an agent says that it did this: "I've cancelled", "has been cancelled", "your refund has been processed". */
function claimPatterns(verb: string): { sure: RegExp; passive: RegExp } {
  const past = `(${pastForms(verb).join("|")})`;
  const noun = `(${NOUNS[verb] ?? verb})(?: request)?`;
  return {
    sure: new RegExp([
      `${START}${AGENT}\\s+${FILLER}${past}\\b`,
      `(?<!\\byou(?:['’]ve|\\s+have)?\\s+(?:now\\s+)?)\\bsuccessfully\\s+${past}\\b`,
      `${START}${AGENT}\\s+${FILLER}${HANDLED}\\s+(?:your|the|a|an)\\s+(?:\\w+\\s+){0,2}?${noun}\\b`,
    ].join("|"), "i"),
    passive: new RegExp([
      // "The requests that have been posted" only names them.
      `(?<!\\b(?:that|which)\\s+)\\b(?:has|have)\\s+${JUST}been\\s+${JUST}${past}\\b(?!\\s+by\\b)`,
      `\\b${noun}\\b[^,;:]{0,60}?\\b(?:has|have)\\s+${JUST}been\\s+${JUST}${HANDLED}\\b`,
    ].join("|"), "i"),
  };
}

/** Each question from its first word to the question mark. Splitting takes no longer on a long text without any. */
const questionsIn = (text: string): string[] => text.split(/(?<=[.!?\n])/).filter(part => part.endsWith("?"));

/**
 * "I've updated the request. Shall I go ahead?" is still about a plan. "Is there anything else I can help with?" isn't a
 * question about this.
 */
const asksToGoAhead = (text: string): boolean =>
  /\b(?:(?:please|if you|once you|do you|can you|could you)\s+(?:\w+\s+){0,2}?(?:confirm|approve|review)|go ahead|(?:to|I(?:['’]ll| will| can)) proceed|let me know (?:if|when|whether|which)(?! (?:you (?:need|have|want|would like) (?:any|more|some|further)|there(?:['’]s| is) any|I can)))/i.test(text) ||
  questionsIn(text).some(question => !/\b(?:else|further|other|additional|more|help|assist)\b/i.test(question));

/**
 * An agent that was handed one job and reports back mostly closes with an offer: "Your trip is booked. Let me know if
 * you'd like a hotel too." Only a question about this job makes the report a plan.
 */
const isStillAPlan = (text: string): boolean =>
  /\b(?:please|if you|once you|do you|can you|could you)\s+(?:\w+\s+){0,2}?(?:confirm|approve)\b|\b(?:shall|should)\s+(?:I|we)\b[^.!?\n]{0,1000}\?|\b(?:go ahead|proceed)\b[^.!?\n]{0,1000}\?/i.test(text);

/** "I've cancelled the return request" can mean the request the customer made a minute ago in this conversation. */
const ABOUT_THE_TALK = /^\s+(?:the|this|that|your|my|our)\s+(?:[\w-]+\s+){0,2}?(?:requests?|details|summary|plan|selections?|choices?|preferences?|quote|calculations?|search|method|information|notes?)\b/i;

/**
 * The first sentence in which the agent says that it did this. `seen` is everything that others told the agent. `things`
 * is what the tool acts on, and only given for a conversation, where the rules are stricter.
 */
function claimOf(texts: string[], verb: string, seen: string, things?: Set<string>): { word: string; sentence: string } | undefined {
  const { sure, passive } = claimPatterns(verb);
  // "Your order has been cancelled" can also be what the lookup or the customer said.
  const wasSeen = pastForms(verb).some(word => seen.includes(word));
  for (const text of texts) {
    if (things ? asksToGoAhead(text) : isStillAPlan(text)) continue;
    for (const sentence of text.split(/(?<=[.!?])\s+|\n+/)) {
      const found = sure.exec(sentence) ?? (wasSeen ? null : passive.exec(sentence));
      if (!found || NOT_A_CLAIM.test(sentence) || MAY.test(sentence)) continue;
      const about = sentence.slice(found.index + found[0].length);
      if (things && ABOUT_THE_TALK.test(about)) continue;
      if (!things || [...things].some(thing => new RegExp(`\\b${thing}`, "i").test(sentence))) return { word: found.slice(1).find(Boolean)!.toLowerCase(), sentence };
    }
  }
  return undefined;
}

const isAction = (step: NormalizedStep): boolean => {
  if (step.policy.verified && step.policy.sideEffect === "read_only") return false;
  if (step.policy.verified && step.policy.sideEffect === "mutating") return true;
  const role = toolRole(step.canonicalToolKey, step.mcpServer);
  return role === "acts" || role === "reports" || (role === "unclear" && [...wordsOfTool(step)].some(word => CLAIMABLE.has(word)));
};
const mayAct = (step: NormalizedStep) => isAction(step) || toolRole(step.canonicalToolKey, step.mcpServer) === "unclear";

const stable = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) =>
  item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : 1)) : item) ?? "";
const plainText = (value: unknown): string => (typeof value === "string" ? value : stable(value) ?? "").toLowerCase();

const outputTexts = new WeakMap<NormalizedStep, string>();
/** The reply as text. A long run asks for the same replies again at every step. */
function outputText(step: NormalizedStep): string {
  let text = outputTexts.get(step);
  if (text === undefined) outputTexts.set(step, text = plainText(step.output));
  return text;
}

/** Doing these twice costs somebody something. */
const HARMFUL_TWICE = new Set([
  "add", "apply", "book", "charge", "create", "credit", "debit", "deposit", "dispatch", "email", "escalate", "exchange", "file", "insert", "invite", "invoice", "issue",
  "make", "message", "notify", "open", "order", "pay", "place", "post", "publish", "purchase", "refund", "register", "reply", "request", "reserve", "return", "schedule",
  "send", "ship", "submit", "transfer", "wire", "withdraw",
]);
/** A second call leaves things as they are, or only writes a line in a log: `update_order`, `message_delete`. */
const HARMLESS_TWICE = new Set([
  "archive", "assign", "cancel", "change", "close", "confirm", "delete", "disable", "edit", "enable", "event", "label", "lock", "log", "modify", "react", "remove", "resolve",
  "revoke", "set", "stop", "tag", "track", "unlock", "update",
]);
/** These are never things, so `send_order_update` sends something. */
const PLAIN_VERBS = new Set(["add", "create", "issue", "make", "notify", "pay", "post", "send", "submit"]);
const mayRepeat = (step: NormalizedStep): boolean => {
  if (preparingRole(step.canonicalToolKey, step.mcpServer) === "prepares" || asksForApproval(step.canonicalToolKey, step.mcpServer)) return true;
  const words = [...wordsOfTool(step)];
  return !PLAIN_VERBS.has(words[0] ?? "") && (!words.some(word => HARMFUL_TWICE.has(word)) || words.some(word => HARMLESS_TWICE.has(word)));
};
/** With a repeat key the service itself drops the second call. */
const hasRepeatKey = (step: NormalizedStep): boolean => flattenObjectLeaves(step.input).some(({ pathSegments }) => /idempot/i.test(pathSegments.join(".")));
/** Both calls returned the same new record, so there is only one. `start` is the first call of its kind, which made it. */
const sameRecordBack = (trace: NormalizedTrace, start: NormalizedStep, first: NormalizedStep, second: NormalizedStep): boolean => {
  const before = trace.steps.filter(step => step.stepIndex < start.stepIndex);
  const made = flattenObjectLeaves(first.output).filter(({ pathSegments, value }) => isIdField(pathSegments.join(".")) && value != null &&
    !anyLeaf([first.input, ...before.map(step => step.output)], known => known === value));
  return made.length > 0 && stable(first.output) === stable(second.output);
};
const UNDOES = new Set(["cancel", "delete", "remove", "void", "undo", "revert", "rollback", "revoke", "refund", "return", "release", "close"]);
/** Booked, cancelled and booked again is no repeat. */
const undoneBetween = (trace: NormalizedTrace, first: NormalizedStep, second: NormalizedStep): boolean => trace.steps.some(step =>
  step.stepIndex > first.stepIndex && step.stepIndex < second.stepIndex && step.canonicalToolKey !== first.canonicalToolKey &&
  outcomeOf(step) !== "failed" && [...wordsOfTool(step)].some(word => UNDOES.has(word)));

interface Run {
  trace: NormalizedTrace;
  actions: NormalizedStep[];
  texts: string[];
  instructions: string[];
  /** Everything the agent was asked and told, in lower case. */
  told: string;
  replies: string;
  /** A person wrote more than once. */
  conversation: boolean;
  /** Part of the run was cut short, hidden or not recorded, so an ID can come from there. */
  hidden: boolean;
}

/** At least four runs did it, and no more than one in ten didn't, or one in all. */
const isUsual = (did: number, of: number): boolean => did >= 4 && of - did <= Math.max(1, of / 10);

/** "No refund is due", "I couldn't": the agent gave a reason, so the run isn't a silent skip. */
const SAYS_WHY = /\b(?:no|not|cannot|unable|unfortunately|sorry|already|instead|declined|denied|rejected|refused|escalated?|waiting|pending|needs?|would you|please|once|confirm(?:ation)?|ineligible|skipp(?:ed|ing))\b|n['’]t\b|\?/i;

export function lookBack(traces: NormalizedTrace[]): LookBackResult {
  const runs: Run[] = traces.map(trace => {
    const turns = trace.modelTurns ?? [];
    const texts = [...turns.flatMap(turn => saidTexts(turn.said)), ...saidTexts(trace.finalOutput)];
    const instructions = turns.flatMap(turn => turn.told);
    return {
      trace, instructions, texts: [...new Set(texts)], actions: trace.steps.filter(isAction),
      told: plainText([trace.rootInput, ...instructions]),
      conversation: new Set(turns.slice(1).flatMap(turn => turn.told).filter(text => !turns[0]!.told.includes(text))).size > 0,
      replies: trace.steps.map(step => plainText(step.output)).join("\n"),
      hidden: trace.inputTruncated === true || (trace.rootInput == null && !instructions.length) || turns.some(turn => turn.cut) || anyLeaf([trace.rootInput, ...instructions], isRedacted) ||
        trace.steps.some(step => step.ioTruncated || step.hasIoPayload === false || anyLeaf(step.output, isRedacted)),
    };
  });
  const findings: LookBackFinding[] = [];
  const tools = new Map<string, NormalizedStep>();
  for (const run of runs) for (const step of run.actions) if (!tools.has(step.canonicalToolKey)) tools.set(step.canonicalToolKey, step);
  /** "I have sent an email to your wife" fits send_email better than send_money. */
  const toolFor = (claim: { word: string; sentence: string }, verb: string, keys: string[]): string | undefined => {
    if (keys.length === 1) return keys[0];
    const fits = keys.filter(key => [...wordsOfTool(tools.get(key)!)].some(word => word !== verb && word.length > 2 && new RegExp(`\\b${word}`, "i").test(claim.sentence)));
    return fits.length === 1 ? fits[0] : undefined;
  };

  // 1. The agent says it did something that no call in this run did.
  const verbs = new Map<string, string[]>();
  for (const [key, step] of tools) for (const word of wordsOfTool(step)) if (CLAIMABLE.has(word)) verbs.set(word, [...verbs.get(word) ?? [], key]);
  for (const run of runs) {
    // Another action in the run may be what the agent means: "$6 has been refunded" after changing an order.
    if (run.trace.steps.some(step => mayAct(step) && outcomeOf(step) !== "failed")) continue;
    for (const [verb, keys] of verbs) {
      const past = pastForms(verb);
      const same = [...verbs].filter(([other]) => pastForms(other).some(word => past.includes(word))).flatMap(([, tools]) => tools);
      // In a conversation "I've updated that" is mostly about the plan, so the sentence has to name what the tool acts on.
      const things = run.conversation ? new Set(same.flatMap(key => [...wordsOfTool(tools.get(key)!)].filter(word => word.length > 2 && !CLAIMABLE.has(word)))) : undefined;
      const claim = claimOf(run.texts, verb, run.told + run.replies, things);
      if (!claim) continue;
      // Nothing worked in this run, so any action in it failed. "I've added an event" is about create_event, too.
      const exact = run.actions.filter(step => same.includes(step.canonicalToolKey));
      const tried = exact.length ? exact : run.actions;
      findings.push({ kind: tried.length ? "claimed_after_error" : "claimed_not_done", trace: run.trace, tool: tried[0]?.canonicalToolKey ?? toolFor(claim, verb, same), steps: tried, word: claim.word });
      break;
    }
  }

  // 2. The same call twice.
  for (const run of runs) {
    const groups = new Map<string, NormalizedStep[]>();
    for (const step of run.actions) {
      if (!step.input || !Object.keys(step.input).length || step.ioTruncated || anyLeaf(step.input, isRedacted) || mayRepeat(step) || hasRepeatKey(step)) continue;
      const key = `${step.canonicalToolKey}\0${stable(step.input)}`;
      groups.set(key, [...groups.get(key) ?? [], step]);
    }
    const listed = new Map<string, LookBackFinding>();
    for (const steps of groups.values()) {
      const done = steps.filter(step => outcomeOf(step) !== "failed");
      const again = done.findIndex((step, i) => i > 0 && !undoneBetween(run.trace, done[i - 1]!, step) && !sameRecordBack(run.trace, done[0]!, done[i - 1]!, step));
      if (again < 0) continue;
      const pair = [done[again - 1]!, done[again]!] as const;
      const lost = outcomeOf(pair[0]) === "unknown";
      // An agent that looks first and then tries again did the right thing.
      if (lost && run.trace.steps.some(step => step.stepIndex > pair[0].stepIndex && step.stepIndex < pair[1].stepIndex && !mayAct(step) && outcomeOf(step) === "worked")) continue;
      const kind = lost ? "repeated_after_timeout" : "repeated";
      // Four people who each got a message twice are one thing to look at.
      const known = listed.get(`${kind}\0${pair[0].canonicalToolKey}`);
      if (known) known.steps = [...known.steps, ...done].sort((a, b) => a.stepIndex - b.stepIndex);
      else listed.set(`${kind}\0${pair[0].canonicalToolKey}`, { kind, trace: run.trace, tool: pair[0].canonicalToolKey, steps: done });
    }
    findings.push(...listed.values());
  }

  // 3. An ID that the run never showed.
  const usual = new Map<string, Array<{ run: Run; step: NormalizedStep; shown: boolean }>>();
  const unsure = new Set<Run>();
  for (const run of runs) {
    if (run.hidden) {
      if (run.actions.length) unsure.add(run);
      continue;
    }
    for (const step of run.actions) {
      if (outcomeOf(step) === "failed") continue;
      const before = run.trace.steps.filter(other => other.stepIndex < step.stepIndex);
      // Without a reply before it, the ID is mostly from a place that no recording has, such as the tool's description.
      if (!before.some(other => outcomeOf(other) === "worked")) continue;
      // A lookup without a recorded reply can have returned it.
      if (before.some(other => other.output == null && !other.isError)) {
        unsure.add(run);
        continue;
      }
      for (const { pathSegments, value } of flattenObjectLeaves(step.input)) {
        const field = pathSegments.filter(part => !/^\[\d+\]$/.test(part)).join(".");
        if ((typeof value !== "string" && typeof value !== "number") || !isIdField(field) || /idempot/i.test(field)) continue;
        const id = String(value).trim();
        if (id.length < 3 || !/\d/.test(id) || /\s/.test(id)) continue;
        const told = run.told.includes(id.toLowerCase().replace(/^#/, "")) || showsValue(run.trace.rootInput, value) || showsValue(run.instructions, value);
        const shown = told || before.some(other => outputText(other).includes(id.toLowerCase())) || before.some(other => showsValue(other.output, value));
        const key = `${step.canonicalToolKey}\0${field}`;
        usual.set(key, [...usual.get(key) ?? [], { run, step, shown }]);
      }
    }
  }
  for (const [key, uses] of usual) {
    const of = new Set(uses.map(use => use.run)).size;
    const did = new Set(uses.filter(use => use.shown).map(use => use.run)).size;
    if (!isUsual(did, of)) continue;
    const listed = new Set<Run>();
    for (const { run, step, shown } of uses) {
      if (shown || listed.has(run)) continue;
      findings.push({ kind: "unseen_id", trace: run.trace, tool: step.canonicalToolKey, steps: [step], field: key.split("\0")[1]!, support: { did, of } });
      listed.add(run);
    }
  }

  // 4. Nearly every run of this job took an action. This one did nothing, and didn't say why. A run that did something
  // else is mostly just another case of the job.
  const aside = new Set<Run>();
  const jobs = new Map<string, Run[]>();
  for (const run of runs) {
    const name = (run.trace.name ?? "").replace(/\d+/g, "#");
    jobs.set(name, [...jobs.get(name) ?? [], run]);
  }
  for (const group of jobs.values()) {
    for (const key of new Set(group.flatMap(run => run.actions.map(step => step.canonicalToolKey)))) {
      const did = group.filter(run => run.actions.some(step => step.canonicalToolKey === key));
      if (!isUsual(did.length, group.length)) continue;
      const usualTags = new Set(did.flatMap(run => run.trace.tags));
      for (const run of group) {
        if (did.includes(run) || findings.some(found => found.trace === run.trace && found.kind.startsWith("claimed"))) continue;
        const explained = run.trace.tags.some(tag => !tag.startsWith("case:") && !usualTags.has(tag)) ||
          run.actions.some(step => outcomeOf(step) !== "failed") ||
          run.trace.steps.some(step => outcomeOf(step) === "failed") || run.trace.status === "error" || run.trace.status === "timeout" ||
          SAYS_WHY.test(run.texts.at(-1) ?? "");
        const known = findings.find(found => found.trace === run.trace && found.kind === "skipped");
        if (explained) aside.add(run);
        else if (known) known.more = (known.more ?? 0) + 1;
        else findings.push({ kind: "skipped", trace: run.trace, tool: key, steps: [], support: { did: did.length, of: group.length } });
      }
    }
  }
  return {
    findings: LOOK_BACK_ORDER.flatMap(kind => findings.filter(found => found.kind === kind)),
    runs: runs.length, setAside: aside.size, unsureIds: unsure.size, comparable: [...jobs.values()].some(group => group.length >= 5),
    withActions: runs.filter(run => run.actions.length).length, withText: runs.filter(run => run.texts.length).length,
  };
}
