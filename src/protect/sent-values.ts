import { publicCaseName } from "../analyze/case-names.js";
import { extractStepArgValue, isIdField, withoutRefusedCalls } from "../analyze/check.js";
import { countDistinct, isCurrency } from "../analyze/notation.js";
import { flattenObjectLeaves } from "../analyze/loops.js";
import { echoes } from "../analyze/reply.js";
import { plainKey } from "../analyze/reply-fields.js";
import { compareSent, isScalar, readShown } from "../analyze/shown-arguments.js";
import type { ScanPrivacySession } from "../analyze/redact.js";
import { isSafeStaticJsonPath, isSavableValue, type OutcomeRule, type ShownArgument } from "../ir/contract.js";
import type { NormalizedStep, NormalizedTrace } from "../ir/trace.js";
import { namesArgument } from "./reply-evidence.js";

/**
 * What the good runs show about the values that the agent sends besides the ID: which ones the reply repeats, and which
 * were the same every time. src/analyze/shown-arguments.ts says how a later run is judged by it.
 */

type Paths = { toPath: (segments: string[]) => string | null; toArg: (segments: string[]) => string | null };

interface GoodCall { write: NormalizedStep; run: NormalizedTrace }

const MAX_VALUES = 10;
const MAX_FIELDS = 20;
/** The reply can hold the record as it was: {"previous": {"status": "open"}, "status": "closed"}. */
const EARLIER_RE = /^(?:prev|previous|prior|before|old|original|was|from)(?![a-z])/i;
/** A field that can hold a person's or a company's name, so its values stay out of the rule. */
const NAME_FIELD_RE = /(?:account|assignee|author|company|contact|customer|email|login|member|name|organi[sz]ation|owner|recipient|requester|sender|tenant|user)$/;
/** A number that a tool adds to, as in a cart that already has two. */
const RUNNING_FIELD_RE = /(?:quantity|qty|count|stock|balance|total|units|seats|version|revision|position|credits?|points|hours|minutes|seconds|usage|used|spent|votes)$/;
/** A field that can hold something private in a short number or an everyday word, such as a card's security code. */
const PRIVATE_FIELD_RE = /cv[cnv]2?$|securitycode|passw|passcode|pincode|secret|salary|creditscore|religio|ethnic|nationality|gender|diagnos|medical|allerg|disability|pregnan|marital|birth|postcode|zipcode|postalcode|address/;
/** Short names that are part of harmless ones: "age" is in "message". */
const PRIVATE_WORDS = new Set("age city dob income otp pin race sex sin ssn street town wage zip".split(" "));

export function isPrivateField(arg: string): boolean {
  const name = arg.split(".").at(-1)!;
  return PRIVATE_FIELD_RE.test(plainKey(name)) || name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split(/[^a-z]+/).some(word => PRIVATE_WORDS.has(word));
}

/** The one call of the action in each run, or undefined when a run has none or several. */
export function goodCalls(runs: NormalizedTrace[], outcome: OutcomeRule): GoodCall[] | undefined {
  const calls = runs.map(recorded => {
    const run = withoutRefusedCalls(recorded, outcome);
    const found = run.steps.filter(step => step.agentScopeId === "root" && step.canonicalToolKey === outcome.canonicalToolKey);
    return found.length === 1 ? { write: found[0]!, run } : undefined;
  });
  return calls.every(call => call !== undefined) ? calls : undefined;
}

/** Values are saved without a question only if they can't be private: true, a short number, a currency or an everyday word. */
function mayKeep(arg: string, value: unknown, knowsOld: boolean): value is string | number | boolean {
  if (typeof value === "boolean") return !isPrivateField(arg);
  const key = plainKey(arg.split(".").at(-1)!);
  if (!isSavableValue(value) || isIdField(arg) || NAME_FIELD_RE.test(key) || isPrivateField(arg)) return false;
  if (typeof value === "number") return String(Math.abs(value)).length <= 3 && (knowsOld || !RUNNING_FIELD_RE.test(key));
  return typeof value === "string" && (isCurrency(value) || (!/\d/.test(value) && publicCaseName(value) !== undefined));
}

function distinct(values: unknown[], arg: string): unknown[] {
  const found: unknown[] = [];
  for (const value of values) if (!found.some(known => compareSent(known, value, [arg]) === "same")) found.push(value);
  return found;
}

interface Repeated {
  /** The reply had the sent value in every good run. */
  always: ShownArgument[];
  /** It had another value in some of them. */
  sometimes: Array<{ argPath: string; replyPath: string; differs: number }>;
}

function findRepeated(calls: GoodCall[], outcome: OutcomeRule, { toPath, toArg }: Paths): Repeated {
  const result: Repeated = { always: [], sometimes: [] };
  const [first] = calls;
  const single = (value: unknown, name: (segments: string[]) => string | null) => [...new Set(flattenObjectLeaves(value, [], 6)
    .filter(leaf => leaf.pathSegments.length && !leaf.pathSegments.some(segment => segment.startsWith("[")))
    .flatMap(leaf => name(leaf.pathSegments) ?? []))];
  const args = single(first!.write.input, toArg).filter(arg => arg !== outcome.requiredArgPath && arg !== outcome.successArg);
  const paths = single(first!.write.output, toPath).filter(path => path !== outcome.successPath);
  for (const argPath of args) {
    const sent = calls.map(({ write }) => extractStepArgValue(write, argPath));
    // The ID under another name. The rule checks what the agent sent there.
    if (!sent.every(isScalar) || calls.every(({ write }, i) => echoes(extractStepArgValue(write, outcome.requiredArgPath), sent[i]))) continue;
    const found: ShownArgument[] = [];
    for (const replyPath of paths) {
      const keys = replyPath.split(".").slice(1);
      if (!namesArgument(keys, argPath) || keys.some(key => EARLIER_RE.test(key))) continue;
      const read = calls.map(({ write, run }) => readShown(write, run, { argPath, replyPath }, outcome.requiredArgPath));
      const differs = read.filter(({ reply }) => reply === "different").length;
      if (differs && read.filter(({ reply }) => reply === "same").length * 2 >= read.length) result.sometimes.push({ argPath, replyPath, differs });
      if (!read.every(({ reply }) => reply === "same")) continue;
      // If the record had the value before, the reply may only show the old state.
      const values = distinct(read.filter(({ sentBefore }) => sentBefore !== "same").map(item => item.sent), argPath);
      // With the old value at hand, a sum isn't taken for a contradiction.
      const knowsOld = read.every(({ sentBefore }) => sentBefore !== "unknown");
      const kept = values.length <= MAX_VALUES ? values.filter(value => mayKeep(argPath, value, knowsOld)) : [];
      // A mocked tool often has one fixed reply. Two different ones show that it answers with what it got.
      const showsChange = countDistinct(sent, [argPath]) > 1 && read.some(({ sentBefore }) => sentBefore === "different");
      found.push({ argPath, replyPath, ...(kept.length ? { values: kept as ShownArgument["values"] } : {}), ...(showsChange ? { showsChange } : {}) });
    }
    // In {"enabled": true, "project": {"enabled": true}} the inner one belongs to something else.
    const depth = Math.min(...found.map(item => item.replyPath.split(".").length));
    result.always.push(...found.filter(item => item.replyPath.split(".").length === depth));
  }
  return result;
}

/** The arguments that a later reply has to agree with. */
export function learnShownArguments(runs: NormalizedTrace[], outcome: OutcomeRule, paths: Paths): ShownArgument[] {
  const calls = goodCalls(runs, outcome);
  return calls ? findRepeated(calls, outcome, paths).always.filter(item => item.values || item.showsChange).slice(0, MAX_FIELDS) : [];
}

/** What the reply can say against the agent without failing the run, for the "Not checked" list. */
export function describeShownLimits(runs: NormalizedTrace[], outcome: OutcomeRule, paths: Paths): string[] {
  const calls = goodCalls(runs, outcome);
  if (!calls) return [];
  const { always, sometimes } = findRepeated(calls, outcome, paths);
  const tool = outcome.canonicalToolKey;
  const compared = new Set(outcome.shownArguments?.map(item => item.argPath));
  const names = [...new Set(always.map(item => item.argPath))].filter(arg => !compared.has(arg));
  const list = names.map(name => `"${name}"`).join(", ").replace(/, ([^,]*)$/, " or $1");
  const different = [...new Map(sometimes.filter(item => !compared.has(item.argPath)).map(item => [item.argPath, item])).values()];
  return [
    ...different.map(({ argPath, replyPath, differs }) => `Another "${argPath}" in the reply of ${tool}: in ${differs} of ${runs.length} good runs, ${replyPath} isn't what the agent sent, so habaki doesn't compare them. ` +
      "If the change wasn't made in those runs, remove them and learn the rule again."),
    ...(names.length ? [`Another ${list} in the reply of ${tool}: good runs got back what they sent, but a tool may round, shorten or limit a value, so a reply with another one passes.`] : []),
  ];
}

/**
 * The value that every good run sent, or why the argument after --fixed-arg can't be used. `isSame` means that it had one
 * value in every run and the rule may not hold it.
 */
export function fixedValue(runs: NormalizedTrace[], outcome: OutcomeRule, arg: string): { value: string | number | boolean } | { problem: string; isSame: boolean } {
  const sent = goodCalls(runs, outcome)?.map(({ write }) => extractStepArgValue(write, arg)) ?? [];
  if (!sent.length || !sent.every(isScalar)) return { problem: `Not every good run sends one value in "${arg}". Check how the runs spell it. A field inside another one is written as in fields.status.`, isSame: false };
  const [value] = sent;
  if (distinct(sent, arg).length > 1) return { problem: `The good runs send different values in "${arg}", so it has no fixed one.`, isSame: false };
  if (isPrivateField(arg)) return { problem: `A value in "${arg}" can be private, so habaki doesn't save it in a rule. Keep your own test for it.`, isSame: true };
  if (!isSavableValue(value) || (typeof value === "string" && /\d{4}/.test(value))) return { problem: `The value in "${arg}" can't be saved in a rule. That takes true, false, a short number or one word of up to 32 letters, digits, _ and -, and nothing that looks like an ID or a secret.`, isSame: true };
  return { value: value! };
}

/** How many arguments have a name that can't stand in a rule or in the preview, such as "custom-field" or "Status Name". */
export function unusableNames(calls: NormalizedStep[], privacy: ScanPrivacySession): number {
  return Math.max(0, ...calls.map(({ input }) => new Set(flattenObjectLeaves(input, [], 6)
    .map(({ pathSegments }) => pathSegments.some(segment => segment.startsWith("[")) ? pathSegments.slice(0, pathSegments.findIndex(segment => segment.startsWith("["))) : pathSegments)
    .filter(segments => segments.length && !isSafeStaticJsonPath(privacy.sanitizeJsonPath(segments).replace(/^\$\.?/, ""), privacy, { allowWildcard: false, requireDollar: false }))
    .map(segments => JSON.stringify(segments))).size));
}
