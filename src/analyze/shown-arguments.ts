import type { OutcomeRule, ShownArgument } from "../ir/contract.js";
import type { NormalizedStep, NormalizedTrace } from "../ir/trace.js";
import { evaluateSanitizedJsonPath, extractStepArgValue, isIdField } from "./check.js";
import { flattenObjectLeaves } from "./loops.js";
import { compareValues } from "./notation.js";
import { echoes, isHidden, STATUS_KEY_RE } from "./reply.js";
import { leafKey, plainKey } from "./reply-fields.js";

/**
 * Whether a reply agrees with what the agent sent, as in `enabled: true` sent and `"enabled": false` returned.
 *
 * Good runs say which fields a tool sends back. That alone isn't enough to judge another value: a tool may round an
 * amount, shorten a title, cap a limit or call "wontfix" "closed". So a reply disagrees only if the good runs had this very
 * value and got it back, or if the reply still has the value from before the action.
 */

type Fields = Record<string, unknown>;
type Scalar = string | number | boolean;
export const isScalar = (value: unknown): value is Scalar =>
  (typeof value === "string" && value.trim() !== "") || typeof value === "number" || typeof value === "boolean";

const FLAG_WORDS = new Map<string, boolean>([
  ...["true", "yes", "on", "1", "enabled"].map((word): [string, boolean] => [word, true]),
  ...["false", "no", "off", "0", "disabled"].map((word): [string, boolean] => [word, false]),
]);
const flagOf = (value: Scalar): boolean | undefined => FLAG_WORDS.get(String(value).trim().toLowerCase());
const plainWord = (value: Scalar): string => String(value).toLowerCase().replace(/[\s_-]+/g, "");

/** "unknown" is for a value that can't be compared: hidden, missing, a list, or in a form that may mean the same. */
export function compareSent(sent: unknown, shown: unknown, fields: string[]): "same" | "different" | "unknown" {
  if (!isScalar(sent) || !isScalar(shown) || isHidden(sent) || isHidden(shown)) return "unknown";
  if (typeof sent === "boolean" || typeof shown === "boolean") {
    const [out, back] = [flagOf(sent), flagOf(shown)];
    return out === undefined || back === undefined ? "unknown" : out === back ? "same" : "different";
  }
  if (echoes(shown, sent)) return "same";
  const { result } = compareValues(shown, sent, fields);
  if (result !== "different") return result === "same" ? "same" : "unknown";
  // "in_progress" and "In Progress" are one status.
  const [out, back] = [plainWord(sent), plainWord(shown)];
  return out !== "" && out === back ? "same" : "different";
}

const OWN_ID_RE = /^(?:id|uuid|guid|sid|key|number|ref|reference|slug)$/;

/** The values that say which record an object is: `id` and the like, or else the first field that is an ID. */
export function identityOf(object: Fields, except?: string): unknown[] {
  const fields = Object.entries(object).filter(([key, value]) => key !== except && isScalar(value));
  const own = fields.filter(([key]) => OWN_ID_RE.test(plainKey(key)));
  return (own.length ? own : fields.filter(([key]) => isIdField(key) && !/request|trace|correlation/i.test(key)).slice(0, 1)).map(([, value]) => value);
}

export function recordIds(write: NormalizedStep, arg: string | undefined): unknown[] {
  if (arg) return [extractStepArgValue(write, arg)].filter(isScalar);
  return flattenObjectLeaves(write.input).filter(leaf => isScalar(leaf.value) && isIdField(leaf.pathSegments.filter(s => !s.startsWith("[")).join("."))).map(leaf => leaf.value);
}

function objectsIn(value: unknown, out: Fields[] = []): Fields[] {
  if (value && typeof value === "object") {
    if (!Array.isArray(value)) out.push(value as Fields);
    for (const child of Object.values(value)) objectsIn(child, out);
  }
  return out;
}

const earlierReplies = (write: NormalizedStep, run: Pick<NormalizedTrace, "steps"> | undefined): unknown[] =>
  (run?.steps.slice(0, Math.max(0, run.steps.indexOf(write))) ?? [])
    .filter(step => step.canonicalToolKey !== write.canonicalToolKey && !step.isError).map(step => step.output);

const fieldOf = (object: Fields, key: string): unknown => object[Object.keys(object).find(name => plainKey(name) === key)!];
const holdersOf = (write: NormalizedStep, run: Pick<NormalizedTrace, "steps"> | undefined, key: string): Fields[] =>
  earlierReplies(write, run).flatMap(reply => objectsIn(reply)).filter(object => Object.keys(object).some(name => plainKey(name) === key));

/** The same, but only from an earlier reply that names the record. */
export function valueOfRecord(write: NormalizedStep, run: Pick<NormalizedTrace, "steps"> | undefined, key: string, ids: unknown[]): { value: unknown } | undefined {
  const last = holdersOf(write, run, key).filter(object => identityOf(object).some(value => ids.some(id => echoes(id, value)))).at(-1);
  return last && { value: fieldOf(last, key) };
}

/** What the latest earlier reply had under this name, for the same record when a reply names it. */
export function valueBefore(write: NormalizedStep, run: Pick<NormalizedTrace, "steps"> | undefined, key: string, ids: unknown[]): { value: unknown } | undefined {
  const own = valueOfRecord(write, run, key, ids);
  if (own) return own;
  const last = holdersOf(write, run, key).at(-1);
  return last && { value: fieldOf(last, key) };
}

/**
 * Whether an earlier reply already had this value under this name. An address inside an order has no ID of its own, so
 * when no reply names the record right there, any part without an ID counts: it may be the order's or the customer's.
 */
export function wasShownBefore(write: NormalizedStep, run: Pick<NormalizedTrace, "steps"> | undefined, key: string, ids: unknown[], value: unknown): boolean | undefined {
  const found = valueBefore(write, run, key, ids);
  if (!found || echoes(found.value, value)) return found && true;
  if (STATUS_KEY_RE.test(key) || valueOfRecord(write, run, key, ids)) return false;
  return holdersOf(write, run, key).some(object => !identityOf(object).length && echoes(fieldOf(object, key), value));
}

/** Words with which the agent leaves the choice to the tool. "auto" may well become the value that was there before. */
const CHOSEN_BY_TOOL = new Set("any auto automatic current default inherit inherited keep me myself same self unchanged".split(" "));

const numberOf = (value: unknown): number | undefined => {
  if (typeof value !== "number" && (typeof value !== "string" || !/^\s*-?\d+(?:\.\d+)?\s*$/.test(value))) return undefined;
  return Number(value);
};
const isNear = (a: number, b: number): boolean => Math.abs(a - b) < 1e-6 * Math.max(1, Math.abs(a), Math.abs(b));

/** 100 credits before, 50 sent and 150 in the reply: the tool added them. The same goes for one that takes them off. */
function isRunningTotal(sent: unknown, shown: unknown, old: unknown): boolean {
  const [change, now, was] = [numberOf(sent), numberOf(shown), numberOf(old)];
  return change !== undefined && now !== undefined && was !== undefined && change !== 0 && was !== 0 && (isNear(now, was + change) || isNear(now, was - change));
}

/** 2.04 sent and 2 in the reply. If it was 2 before, nothing changed, and that is right. */
function isRounded(sent: unknown, shown: unknown): boolean {
  const [exact, short] = [numberOf(sent), numberOf(shown)];
  if (exact === undefined || short === undefined) return false;
  const decimals = (value: number) => /\.(\d+)$/.exec(String(value))?.[1]!.length ?? 0;
  // Up, down or to the nearest.
  return decimals(short) < decimals(exact) && Math.abs(exact - short) < 10 ** -decimals(short);
}

const before = (write: NormalizedStep, run: Pick<NormalizedTrace, "steps">, { replyPath }: Pick<ShownArgument, "replyPath">, arg: string): unknown =>
  valueBefore(write, run, plainKey(leafKey(replyPath)), recordIds(write, arg))?.value;

/** What one call shows about an argument that the reply repeats. */
export function readShown(write: NormalizedStep, run: Pick<NormalizedTrace, "steps">, at: Pick<ShownArgument, "argPath" | "replyPath">, arg: string) {
  const fields = [at.argPath, at.replyPath];
  const sent = extractStepArgValue(write, at.argPath);
  const shown = evaluateSanitizedJsonPath(write.output, at.replyPath).values[0];
  const old = before(write, run, at, arg);
  const reply = compareSent(sent, shown, fields);
  return {
    sent, shown,
    reply: reply === "different" && isRunningTotal(sent, shown, old) ? "unknown" as const : reply,
    /** Whether the record had the sent value already. Then the reply doesn't show that the tool sends new values back. */
    sentBefore: compareSent(sent, old, fields),
    shownBefore: compareSent(old, shown, fields),
  };
}

/** The first argument for which the reply has another value than the agent sent. */
export function contradictedArgument(write: NormalizedStep, run: Pick<NormalizedTrace, "steps">, rule: OutcomeRule): ShownArgument | undefined {
  return rule.shownArguments?.find(item => {
    const { sent, shown, reply, shownBefore } = readShown(write, run, item, rule.requiredArgPath);
    if (reply !== "different") return false;
    if (item.values?.some(value => compareSent(value, sent, [item.argPath]) === "same")) return true;
    // The old value is right if the agent left the choice to the tool, or if the tool rounds.
    return !!item.showsChange && shownBefore === "same" && !CHOSEN_BY_TOOL.has(String(sent).trim().toLowerCase()) && !isRounded(sent, shown);
  });
}

/** What the agent sent for an argument that has to be the same in every run. */
export function readFixed(write: NormalizedStep, { argPath, value }: NonNullable<OutcomeRule["fixedArguments"]>[number]): "same" | "different" | "unclear" | "missing" | "hidden" {
  const sent = extractStepArgValue(write, argPath);
  if (sent == null || (typeof sent === "string" && !sent.trim())) return "missing";
  if (isHidden(sent)) return "hidden";
  if (!isScalar(sent)) return "different";
  const found = compareSent(sent, value, [argPath]);
  return found !== "unknown" ? found : typeof value === "boolean" ? "different" : "unclear";
}
