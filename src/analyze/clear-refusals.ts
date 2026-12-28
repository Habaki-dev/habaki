import type { ErrorClass, NormalizedStep } from "../ir/trace.js";
import { readsByName, runsAnything } from "../ingest/tool-names.js";
import { cameAfter, incompleteRead, isGoodRead } from "./check.js";
import { flattenObjectLeaves } from "./loops.js";
import { isRedacted } from "./redact.js";
import { ERROR_KEY_RE } from "./reply.js";
import { plainKey } from "./reply-fields.js";
import { isSameValue } from "./notation.js";
import { requestOf } from "./waits.js";

/** Any other class, such as a timeout or too many requests, leaves open whether the call went through. */
const TURNED_DOWN: ReadonlySet<ErrorClass> = new Set(["validation", "http_401", "http_403", "http_404", "other"]);

/** What a tool says when it checked the request and didn't like it. */
const REASON_RE = /\b(?:not found|no such|not exist|does(?:n['\u2019]t| not) exist|invalid|not valid|malformed|must|should|required|cannot be|can['\u2019]t be|may not be|not (?:allowed|permitted|eligible|enough|available|supported|authorized|authorised)|insufficient|unsupported|unauthorized|unauthorised|forbidden|denied|declined|rejected|too (?:few|high|large|long|low|many|short|small)|exceeds?|unknown \w+)\b/i;

/**
 * Words that go with a request whose end nobody saw, that was already made, or that worked in part: "cannot be
 * confirmed", "invalid response", "already refunded", "sent, but the receipt address is invalid".
 */
const DOUBT_RE = /\b(?:acknowledg\w*|again|already|although|but|confirm\w*|conflict\w*|connect\w*|crash\w*|database|(?:attribute|index|key|name|reference|runtime|type)error|determin\w*|duplicat\w*|exception|exists|gateway|however|in progress|internal|interrupt\w*|later|lock(?:ed)?|lost|may have|maybe|might|network|partial\w*|possibl[ey]|probably|proxy|quota|rate limit\w*|receipt|repl(?:y|ies|ied)|response|respond\w*|retr(?:y|ies|ied|ying)|server|service|socket|system|temporar\w*|throttl\w*|timed|timeout|traceback|undefined|unexpected|unknown (?:error|outcome|reason|result|state|status)|unreachable|upstream|verif\w*|while)\b/i;
/**
 * The same doubt from a step beside the action or after it, or from the tool itself: the refund may be out when its email
 * bounces, when a manager still has to look at it, or when the audit table is missing. "Cannot be undone" is said after it was done.
 */
const BESIDE_RE = /\b(?:await\w*|begun|callback|column|directory|e-?mails?|file|finished|held|initiated|insert(?:ed)?|manual\w*|notif\w*|on hold|phone|relation|result|returned|review\w*|sms|sql|started|table|template|triggered|webhook\w*)\b/i;
const NO_WAY_BACK_RE = /\b(?:cannot|can['\u2019]t|can no longer) be (?:recalled|reversed|reverted|stopped|undone)\b/i;
/** What a tool says about something that it did. In "cannot be refunded" and "non-pending" it didn't. */
const DONE_RE = /\b(?:accepted|added|applied|approved|booked|canceled|cancelled|captured|changed|charged|closed|completed?|created|credited|debited|deleted|dispatched|done|executed|issued|made|modified|ok|paid|pending|placed|posted|processed|processing|queued|recorded|refunded|removed|reserved|saved|scheduled|sent|shipped|stored|submitted|succeeded|success\w*|transferred|updated|went through|written)\b/i;
/**
 * "Only ACTIVE or PENDING cards can be closed" is a condition, and says nothing about what was done. "Only the first item
 * was refunded and the rest can be refunded" does, so nothing else that was done may stand inside it.
 */
const CONDITION_RE = /\bonly\b((?:\s+[\w'"-]+){1,8}?)\s+can be \w+/gi;
const withoutConditions = (text: string): string => text.replace(CONDITION_RE, (whole, inside: string) =>
  DONE_RE.test(inside.replace(/\bpending\b/gi, " ")) || /\b(?:are|did|got|had|has|have|is|was|were)\b/i.test(inside) ? whole : " ");
const NOT_DONE_RE = /\b(?:cannot|can['\u2019]t|must|must not|may not|should|should not|needs to|has to) be \w+|\b(?:non|not|no longer)[- ](?:be |been )?\w+/gi;

const TEXT_KEY_RE = /^(?:messages?|msg|details?|reason|hint|code|type|title|http_?status|status_?code|field|param|path|loc|(?:request|trace)_?id|timestamp)$/i;
const FAILED_FLAG_RE = /^(?:ok|success|succeeded|successful)$/i;
const FAILED_WORD_RE = /^(?:bad[ _-]?request|denied|error|errored|failed|failure|invalid|not[ _-]?found|refused|rejected)$/i;
const isStatus = (key: string): boolean => /^(?:status|state|result|outcome)$/i.test(key);
const isBadCode = (value: number): boolean => value === 408 || value === 409 || value === 425 || value === 429 || (value >= 500 && value < 600);

/** `refunded_amount: 16` may be what was paid out, also if the agent sent 16. So the field has to have the name that was sent. */
const isSentBack = (input: unknown, key: string, value: unknown): boolean => input != null && flattenObjectLeaves(input)
  .some(sent => plainKey(sent.pathSegments.filter(segment => !segment.startsWith("[")).at(-1) ?? "") === plainKey(key) && isSameValue(sent.value, value));

/**
 * True when a call's whole reply is an error that turns the request down, such as "Error: the item isn't available" or
 * {"error": {"code": 400, "message": "Invalid quantity"}}. A reply that may be about something else than the request, such
 * as a lost connection, isn't one, and neither is one with anything more in it. It only knows English.
 */
export function isClearRefusal(step: NormalizedStep): boolean {
  if (incompleteRead(step) || step.replyConflict || !TURNED_DOWN.has(step.errorClass ?? "other")) return false;
  if (step.httpStatus !== undefined && (step.httpStatus < 400 || isBadCode(step.httpStatus))) return false;
  let failed = step.isError || step.httpStatus !== undefined;
  const texts: string[] = [];
  for (const { pathSegments, value } of flattenObjectLeaves(step.output)) {
    if (isRedacted(value)) return false;
    const names = pathSegments.filter(segment => !segment.startsWith("["));
    const key = names.at(-1) ?? "";
    if (value === null || value === undefined || value === "") continue;
    if (FAILED_FLAG_RE.test(key) && value === false) failed = true;
    else if (/^is_?error$/i.test(key) && value === true) failed = true;
    else if (isStatus(key) && typeof value === "string" && FAILED_WORD_RE.test(value.trim())) failed = true;
    else if (typeof value === "number" && (TEXT_KEY_RE.test(key) || ERROR_KEY_RE.test(key))) {
      if (isBadCode(value)) return false;
    } else if (typeof value === "string" && (!names.length || TEXT_KEY_RE.test(key) || names.some(name => ERROR_KEY_RE.test(name)))) {
      if (names.length ? names.some(name => ERROR_KEY_RE.test(name)) : /^\W*(?:error|failed|invalid|not found|rejected|refused|declined|denied)\b/i.test(value)) failed = true;
      texts.push(value);
    } else if (!isSentBack(step.input, key, value)) return false;
  }
  // Codes such as card_declined are words too.
  const text = texts.join(". ").replace(/_/g, " ");
  const claims = withoutConditions(text).replace(NOT_DONE_RE, " ");
  return failed && text.length > 0 && text.length <= 500 && REASON_RE.test(text) && !DOUBT_RE.test(text) && !NO_WAY_BACK_RE.test(text) && !BESIDE_RE.test(claims) && !DONE_RE.test(claims);
}

/**
 * The calls of the action that were clearly turned down before the agent sent another request. The same request again
 * doesn't show that anything was corrected, and a call after one that may have worked is a second attempt, so both count.
 */
export function correctedCalls(steps: NormalizedStep[], tool: string): NormalizedStep[] {
  const calls = steps.filter(step => step.canonicalToolKey === tool);
  if (calls.length < 2) return [];
  const refused = calls.filter(isClearRefusal);
  const others = calls.filter(step => !refused.includes(step));
  return others.length ? refused.filter(step => others.every(other => cameAfter(other, step) && requestOf(other) !== requestOf(step))) : [];
}

const wentThrough = (step: NormalizedStep): boolean => isGoodRead(step) && !isClearRefusal(step) &&
  !(typeof step.output === "string" && /^\W*(?:error|failed)\b/i.test(step.output));

/** True when a call may have changed what the refusal was about, such as unfreezing a card before it is closed. */
const mayHaveHelped = (step: NormalizedStep, tool: string): boolean => step.canonicalToolKey !== tool && wentThrough(step) && !readsByName(step.canonicalToolKey, step.mcpServer);

/** An agent that is turned down more often than this with the same request is stuck. */
const STUCK_AFTER = 10;

/**
 * The same for tools that the rule isn't about, by step index: `close_card` was turned down because the card was frozen,
 * the agent unfroze it and sent the same request again. A refusal still counts if nothing was done about it before the
 * request went through, if it never went through, or if it had gone through before.
 */
export function correctedBeside(steps: NormalizedStep[], action: string): Set<number> {
  const corrected = new Set<number>();
  for (const step of steps) {
    const { canonicalToolKey: tool, mcpServer } = step;
    const request = requestOf(step);
    if (tool === action || !request || runsAnything(tool, mcpServer) || !isClearRefusal(step)) continue;
    const calls = steps.filter(other => other !== step && other.canonicalToolKey === tool);
    const same = calls.filter(other => requestOf(other) === request);
    const worked = (same.length ? same : calls).filter(other => !isClearRefusal(other));
    if (!worked.some(wentThrough) || same.length > STUCK_AFTER || !worked.every(other => cameAfter(other, step))) continue;
    if (!same.length || steps.some(between => cameAfter(between, step) && cameAfter(worked[0]!, between) && mayHaveHelped(between, tool))) corrected.add(step.stepIndex);
  }
  return corrected;
}
