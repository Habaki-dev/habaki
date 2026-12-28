import type { OutcomeRule, ReplyException } from "../ir/contract.js";
import type { NormalizedStep } from "../ir/trace.js";
import { evaluateSanitizedJsonPath, extractStepArgValue, isIdField } from "./check.js";
import { flattenObjectLeaves } from "./loops.js";
import { plainReply } from "./plain-reply.js";
import { isRedacted } from "./redact.js";
import { COUNT_KEY_RE, HTTP_KEY_RE, isCodeField, isCountField, isExitKey, leafKey, plainKey, readCode } from "./reply-fields.js";
import { compareValues, isSameValue } from "./notation.js";
import { anyLeaf } from "./same-value.js";
import { matchesSuccessText } from "./success-text.js";

/**
 * What a tool's reply says about the action. test/support/reply-shapes.ts lists the common shapes and what each has to
 * lead to, and docs/reference/contract.md says it in words.
 *
 * A rule names the one field that proves success. The rest of the reply can still contradict it: `{"ok": true,
 * "error": "ticket locked"}`, or `{"acknowledged": true, "modifiedCount": 0}`. Then habaki can't tell.
 */
export type Reply = "worked" | "failed" | "unknown";

const NO_ERROR_RE = /^\s*(?:|none|null|no|false|ok|success|n\/a|no errors?|0+)\s*$/i;
export const ERROR_KEY_RE = /^errors?(?:_?(?:message|msg|code|type|details?))?$/i;
/** True when a field holds something, and not only a word such as "none". */
export const isFilled = (value: unknown): boolean =>
  typeof value === "string" ? !NO_ERROR_RE.test(value) : value && typeof value === "object" ? Object.values(value).some(isFilled) : !!value;

/** Yes or no fields that say whether anything changed. "created: false" is missing, because an upsert says that when it updated. */
const CHANGED_FLAG_RE = /^(?:changed|updated|modified|applied)$/;
const DID_FLAG_RE = /^(?:changed|updated|modified|applied|created|inserted|upserted|deleted|removed|added)$/;
const FAILED_COUNT_KEY_RE = /^(?:failed|failures?)(?:count|rows|records|items|entries)?$|^errors?count$|^num(?:ber)?(?:of)?(?:errors|failures|failed)$/;
/** Other names for an error beside a success: err, userErrors, errorDescription, failureReason, failedIds. */
const FAILURE_KEY_RE = /^(?:user|field|validation)?(?:err|errors?|exceptions?|failure)(?:message|msg|code|type|details?|description|reason|text|info|list)?$|^errno$|^failed(?:ids?|keys?|tickets?)$/;
/** `isError` and `partial` are true or false, so only true counts. */
export const FAILED_FLAG_RE = /^(?:(?:is|has|had)(?:an?)?(?:errors?|failed|failures?)|failed|partial|incomplete)$/;
export const SUCCESS_KEY_RE = /^(?:ok|success|succeeded|successful)$/;
/** The outcome of each part of a batch. Any other list can hold records with an old error. */
const PARTS_RE = /^(?:results?|responses|outcomes)$/;
export const STATUS_KEY_RE = /^(status|state|result|outcome)$/i;
const FAILED_WORD_RE = /^(?:fail(?:ed|ure)?|error(?:ed)?|rejected|refused|denied|declined|invalid|forbidden|unauthori[sz]ed|not[ _-]?found|timed?[ _-]?out|aborted|partial(?:[ _-]?(?:success|failure))?|partially[ _-](?:completed?|succeeded|failed|applied)|(?:completed|succeeded|finished)[ _-]with[ _-](?:errors?|failures?)|(?:error|failed|failure)\s*:.*)$/i;
const UNCHANGED_WORD_RE = /^(?:no[ _-]?op|unchanged|not[ _-]?modified|no[ _-]?changes?|skipped|ignored)$/i;
/** A wrapper around the result. A record under another name can have an old error or status of its own. */
export const WRAPPER_RE = /^(?:data|result|response|body|payload|output)$/i;

type Fields = Record<string, unknown>;
const isFields = (value: unknown): value is Fields => !!value && typeof value === "object" && !Array.isArray(value);
const parentOf = (path: string) => path.replace(/\.[^.]+$/, "");

/** A wrapped object with an ID is a record, and its status can be an old one: {"ok": true, "data": {"id": 7, "status": "failed"}}. */
export const isRecord = (part: Fields): boolean => Object.entries(part).some(([key, value]) => value != null && typeof value !== "object" && isIdField(key));

/** The reply, every object around the field, and what a wrapper such as `data` holds. `calls` leaves wrapped records out. */
function partsOf(output: unknown, path: string): { calls: Fields[]; all: Fields[] } {
  const around: unknown[] = [output];
  for (let at = path; at !== "$";) {
    at = parentOf(at);
    around.push(evaluateSanitizedJsonPath(output, at).values[0]);
  }
  const near = [...new Set(around)].filter(isFields);
  const wrapped = near.flatMap(part => Object.entries(part).filter(([key]) => WRAPPER_RE.test(key)).map(([, child]) => child)).filter(isFields);
  return { calls: [...new Set([...near, ...wrapped.filter(part => !isRecord(part))])], all: [...new Set([...near, ...wrapped])] };
}

const saysFailed = (part: Fields, isWrappedRecord = false): boolean => Object.entries(part).some(([name, value]) => {
  const key = plainKey(name);
  // {"successful": [...], "failed": []} is how a batch answers.
  if (FAILED_COUNT_KEY_RE.test(key) && (typeof value === "number" ? value > 0 : isFilled(value))) return true;
  if (ERROR_KEY_RE.test(name) && isFilled(value)) return true;
  return !isWrappedRecord && ((FAILED_FLAG_RE.test(key) && value === true) || (SUCCESS_KEY_RE.test(key) && value === false) || (FAILURE_KEY_RE.test(key) && isFilled(value)));
});

/** Undefined when the parts have no such field. Otherwise whether any of them says that something changed. */
function saysChanged(parts: Fields[]): boolean | undefined {
  let unchanged = false;
  for (const [name, value] of parts.flatMap(part => Object.entries(part))) {
    const key = plainKey(name);
    if (/^(?:noop|unchanged|dryrun)$/.test(key) && value === true) return false;
    if (DID_FLAG_RE.test(key) && typeof value === "boolean") {
      if (value) return true;
      unchanged ||= CHANGED_FLAG_RE.test(key);
    } else if (COUNT_KEY_RE.test(key) && (typeof value === "number" || Array.isArray(value))) {
      const count = Array.isArray(value) ? value.length : value;
      if (count > 0) return true;
      unchanged ||= count === 0;
    } else if (/^(?:data|rows|records)$/.test(key) && Array.isArray(value)) {
      // An update can return the rows it changed, as Supabase and "RETURNING *" do.
      unchanged ||= !value.length;
    }
  }
  return unchanged ? false : undefined;
}

/** What to call each contradiction in a report. src/emit/repair.ts lists these as safe to print. */
export const DOUBTS: Record<ReplyException, { seen: string; detail: string }> = {
  error: { seen: "success beside an error", detail: "also reports an error" },
  failed_status: { seen: "success beside a failed status", detail: "also has a status that says it failed" },
  no_change: { seen: "success, but nothing changed", detail: "also says that nothing changed" },
  dry_run: { seen: "success of a trial run", detail: "is the reply to a trial, which changes nothing" },
};

/** An agent that rejects an application gets "rejected" back when it worked, whether it sent "rejected", sent "reject" or called reject_application. */
export function wasAskedFor(word: string, step: Pick<NormalizedStep, "input" | "canonicalToolKey">): boolean {
  if (anyLeaf(step.input, sent => typeof sent === "string" && echoes(word, sent))) return true;
  const stem = /^(reject|den|declin|refus|abort)(?:ied|ed)$/i.exec(word)?.[1]?.toLowerCase();
  if (!stem) return false;
  const verb = new RegExp(`^${stem === "den" ? "deny" : `${stem}e?`}$`, "i");
  return anyLeaf(step.input, sent => typeof sent === "string" && verb.test(sent.trim())) ||
    step.canonicalToolKey.replace(/([a-z])([A-Z])/g, "$1_$2").split(/[^a-zA-Z]+/).some(part => verb.test(part));
}

const TRIAL_KEY_RE = /^(?:is)?dryrun$|^(?:validate|preview|simulate|check|test)only$|^simulat(?:e|ion)$|^whatif$/;
export const isTrialField = (path: string): boolean => TRIAL_KEY_RE.test(plainKey(path.split(".").at(-1) ?? ""));
export const isOn = (value: unknown): boolean => value === true || value === 1 || value === "true";
/** Arguments with which the agent asked the tool to change nothing, such as `dry_run: true`. */
export const trialArguments = (step: Pick<NormalizedStep, "input">): string[] => [...new Set(flattenObjectLeaves(step.input)
  .filter(({ pathSegments, value }) => isOn(value) && isTrialField(pathSegments.at(-1) ?? ""))
  .map(({ pathSegments }) => pathSegments.at(-1)!))];

/** What the rest of the reply, or the request itself, says against a field that reports success. */
export function contradictions(step: Pick<NormalizedStep, "input" | "output" | "canonicalToolKey">, path: string): ReplyException[] {
  const { calls, all } = partsOf(step.output, path);
  const found = new Set<ReplyException>();
  const own = path === "$" ? undefined : evaluateSanitizedJsonPath(step.output, parentOf(path)).values[0];
  // The field in the rule is judged by itself. It can be `isError` or `failed`, where false is the good answer.
  const others = (part: Fields): Fields => part === own ? Object.fromEntries(Object.entries(part).filter(([name]) => name !== leafKey(path))) : part;
  for (const whole of all) {
    const part = others(whole);
    if (saysFailed(part, !calls.includes(whole))) found.add("error");
    const items = Object.entries(part).filter(([name, value]) => PARTS_RE.test(plainKey(name)) && Array.isArray(value)).flatMap(([, value]) => value as unknown[]);
    if (items.some(item => isFields(item) && saysFailed(item))) found.add("error");
  }
  for (const part of calls.map(others)) {
    for (const [name, value] of Object.entries(part)) {
      const key = plainKey(name);
      if ((HTTP_KEY_RE.test(key) || key === "code") && typeof value !== "object" && Number(value) >= 400 && Number(value) < 600) found.add("failed_status");
      if (isExitKey(key) && typeof value === "number" && value !== 0) found.add("failed_status");
      if (!STATUS_KEY_RE.test(name) || typeof value !== "string") continue;
      const word = value.trim();
      if (FAILED_WORD_RE.test(word) && !wasAskedFor(word, step)) found.add("failed_status");
      if (UNCHANGED_WORD_RE.test(word)) found.add("no_change");
    }
  }
  if (saysChanged(all) === false) found.add("no_change");
  if (trialArguments(step).length) found.add("dry_run");
  return [...found];
}

/** Two different addresses can both have become "[REDACTED_EMAIL]". */
export const isHidden = (value: unknown): boolean => isRedacted(value) || (typeof value === "string" && /^\s*[<\[{(]*(?:redacted|masked)/i.test(value));

/** True when a reply shows the value that was sent: the same, in other capitals, as another number format, or in a list. */
export function echoes(shown: unknown, sent: unknown): boolean {
  if (Array.isArray(sent)) return sent.length > 0 && Array.isArray(shown) && sent.every(item => echoes(shown, item));
  if (Array.isArray(shown)) {
    return shown.some(entry => isFields(entry) ? Object.values(entry).some(value => !Array.isArray(value) && echoes(value, sent)) : echoes(entry, sent));
  }
  if (shown == null || sent == null || typeof shown === "object" || typeof sent === "object" || isHidden(shown) || isHidden(sent)) return false;
  if (isSameValue(shown, sent)) return true;
  if (typeof shown === "string" && typeof sent === "string") {
    const [back, out] = [shown, sent].map(text => text.trim().replace(/\s+/g, " ").toLowerCase()) as [string, string];
    if (back === out) return true;
    // A long note often comes back cut off.
    const cut = /^(.{20,}?)\s*(?:\.\.\.|…)$/.exec(back)?.[1];
    if (cut && out.startsWith(cut)) return true;
  }
  // 45.5 and "45.50" are one amount. "0123" and 123 can be two records.
  const amount = (value: unknown) => typeof value === "number" || (typeof value === "string" && /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value.trim())) ? Number(value) : NaN;
  const number = amount(shown);
  if (number !== amount(sent)) return false;
  // Two long IDs can be one number in JavaScript. A reply that only looks rounded still shows the right one.
  return Math.abs(number) <= Number.MAX_SAFE_INTEGER || compareValues(shown, sent).result !== "different";
}

/** A code such as `error` or `FAILED_TO_LOCK` where an ID belongs. This is only a safety net: a list of words is never complete. */
const ERROR_WORD_RE = /^(?:error|err|exception|fail|failed|failure|denied|rejected|refused|invalid|forbidden|unauthorized|null|none|undefined)(?![a-z0-9])/i;

/**
 * Why a value that is present doesn't show that the action worked. An ID does, because a tool can only return one
 * for a record it made. A sentence doesn't: "Error: account suspended" is present too.
 */
export function receiptDoubt(path: string, value: unknown): "text that could be an error" | "error text" | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  // IDs, codes and web addresses have no spaces and only plain letters. "失败" in that place is a message.
  if (path === "$" || /\s/.test(value.trim()) || (/(?![a-z])\p{L}/iu.test(value) && !/^https?:/i.test(value.trim()))) return "text that could be an error";
  return ERROR_WORD_RE.test(value.trim()) ? "error text" : undefined;
}

type SuccessRule = Pick<OutcomeRule, "successPath" | "successEquals" | "successPresent" | "successText" | "successArg" | "acceptDespite" | "onlyOnce">;

/** What the field that the rule names says by itself. */
function readField(step: NormalizedStep, rule: SuccessRule): Reply {
  const ack = evaluateSanitizedJsonPath(step.output, rule.successPath).values[0];
  if (rule.successArg !== undefined) {
    const sent = extractStepArgValue(step, rule.successArg);
    if (ack === undefined || sent == null || anyLeaf(sent, isHidden) || anyLeaf(ack, isHidden)) return "unknown";
    return echoes(ack, sent) ? "worked" : "failed";
  }
  if (ack === undefined || ack === null || typeof ack === "object" || isRedacted(ack)) return "unknown";
  if (rule.successText !== undefined) {
    if (typeof ack !== "string") return ack === false ? "failed" : "unknown";
    return matchesSuccessText(rule.successText, ack) ? "worked" : "failed";
  }
  if (rule.successPresent) {
    if (ack === false || (typeof ack === "string" && (!ack.trim() || /^(?:false|0)$/i.test(ack.trim())))) return "failed";
    // "404" as text is a code too, and a word in the field of a status code isn't one.
    if (typeof ack === "string" && isCodeField(rule.successPath)) return readCode(rule.successPath, ack) ?? "unknown";
    // Some database drivers return -1 when they don't know the count.
    if (typeof ack === "number") {
      return readCode(rule.successPath, ack) ?? (!Number.isFinite(ack) || ack === 0 ? "failed" : ack < 0 && isCountField(rule.successPath) ? "unknown" : "worked");
    }
    return receiptDoubt(rule.successPath, ack) ? "unknown" : "worked";
  }
  if (typeof rule.successEquals === "string") {
    if (typeof ack !== "string" || !ack.trim()) return "unknown";
  } else if (typeof ack !== "boolean") return "unknown";
  return ack === (rule.successEquals ?? true) ? "worked" : "failed";
}

/** The first thing in the reply that speaks against the field, unless good runs had it too. */
export function replyDoubt(step: NormalizedStep, rule: SuccessRule): ReplyException | undefined {
  if (rule.onlyOnce) return contradictions(step, "$")[0];
  return contradictions(step, rule.successPath).find(doubt => !rule.acceptDespite?.includes(doubt));
}

/** True when the field that the rule names reports success, whatever the rest of the reply says. */
export const fieldSaysWorked = (step: NormalizedStep, rule: SuccessRule): boolean => !rule.onlyOnce && readField(step, rule) === "worked";

/** What the reply says about the action, by the rule's own definition of success. */
export function readReply(step: NormalizedStep, rule: SuccessRule): Reply {
  if (rule.onlyOnce) {
    // There is no field that proves success, so the most it can say is that nothing speaks against it.
    const seen = plainReply(step);
    return seen === "no_failure" ? "worked" : seen;
  }
  const reply = readField(step, rule);
  return reply === "worked" && replyDoubt(step, rule) ? "unknown" : reply;
}

/** True for a word that says that an action failed. Any other word only differs from the good runs. */
export const isFailedWord = (word: string): boolean => FAILED_WORD_RE.test(word.trim()) || ERROR_WORD_RE.test(word.trim());
