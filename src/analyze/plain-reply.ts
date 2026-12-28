import type { NormalizedStep } from "../ir/trace.js";
import { incompleteRead } from "./check.js";
import { contradictions, echoes, isFailedWord, isRecord, STATUS_KEY_RE, SUCCESS_KEY_RE, wasAskedFor, WRAPPER_RE } from "./reply.js";
import { anyLeaf } from "./same-value.js";

/** How a text starts when a tool turns a request down. It only knows English. */
const FAILED_TEXT_RE = /^\W*(?:error|failed|failure|invalid|denied|declined|rejected|refused|forbidden|unauthori[sz]ed|unable to|(?:access|permission) denied|(?:\d+ |input |output |schema )?validation errors?|cannot|can['\u2019]t|could(?: not|n['\u2019]t)|not found|exception|traceback|timed? ?out)\b/i;
/** How Python and JavaScript write an exception: "ValueError: no such order". */
const EXCEPTION_RE = /^\W*(?:\w+\.)*[A-Z]\w*(?:Error|Exception)(?::|\s*$)/;

/** "Error count: 0", "Errors: none". The failure is counted, and there was none. */
const NO_FAILURES_RE = /^\W*(?:validation )?(?:errors?|failed|failures?|exceptions?|invalid|rejected|declined|unauthori[sz]ed)\b[\w ]{0,20}[:=]\s*(?:0|none|no|null|false|n\/a)\s*(?:$|[,;.|)\n])/i;
/** "Failed payment recorded": the first word describes a record, and the last one says what was done with it. */
const ABOUT_FAILURE_RE = /^\W*(?:error|failed|failure|exception|invalid|declined|rejected|denied|refused|unauthori[sz]ed)(?: (?!to |not |no |never |already )[\w-]+){1,3} (?:created|logged|saved|recorded|added|updated|resolved|cleared|retried|sent|queued|refunded|voided|opened|reopened|closed|filed|reported|approved|granted|removed|replaced|rescheduled|resubmitted)(?: successfully)?\W*$/i;
/** Whole sentences that tools and servers use for a failure, and the names of HTTP errors with or without the code. */
const FAILED_PHRASE_RE = /^\W*(?:(?:http(?:\/\d(?:\.\d)?)?|(?:http )?status(?: code)?)\W{1,3}[45]\d\d\b|(?:[45]\d\d\W{1,3})?(?:bad request|bad gateway|gateway time-?out|internal (?:server )?error|service (?:temporarily )?unavailable|too many requests|rate limit exceeded|insufficient (?:funds|balance|permissions?|privileges|stock)|unauthori[sz]ed|forbidden|not (?:found|authori[sz]ed|allowed|permitted|implemented)|conflict\W*$)|an? (?:\w+ )?(?:error|exception) (?:has )?(?:occurred|happened)|there (?:was|were) (?:an? )?(?!(?:no|0|zero|never)\b)(?:\w+ )?(?:errors?|problem)|something went wrong|(?:i['\u2019]m|i am|we (?:are|were)) (?:unable|not able) to|unknown (?:tool|function)\b)/i;
/** "Refund failed", "The payment was declined: no funds", "Order 7 not found". */
const SUBJECT_FAILED_RE = /^\W*((?:[\w#'\u2019-]+ ){1,6}?)(?:(?:has|have|had|was|were|is|are|been) )*(failed|declined|denied|rejected|refused|aborted|not found|timed out|unsuccessful|could ?n['\u2019]t|could not|cannot|can['\u2019]t)(?=\s*(?:$|[.:;,!()\n\p{Pd}])| (?:to|with|because|due|after|as|on|in|at|for|by|be)\b)(?! be \w+ (?:once|after|later|anymore)\b)/iu;
/** "This action cannot be undone" is a warning beside a success, unless undoing it was the job of the tool. */
const CANNOT_BE_RE = /^(?:cannot|can['\u2019]t) be (undo|revers|chang|cancel|refund|modif|edit)/i;
/** In front of the word, these mean that the sentence isn't about a failure of this call: "Status set to failed", "None failed". */
const OTHER_SUBJECT_RE = /\b(?:to|as|of|if|no|none|not|never|nothing|0|zero|any|when|status|previously|first|earlier|sent|set|made|\w+ed)\b/i;

function showsFailure(text: string, step: NormalizedStep): boolean {
  for (let counted; (counted = NO_FAILURES_RE.exec(text));) text = text.slice(counted[0].length);
  if (!text.trim() || ABOUT_FAILURE_RE.test(text)) return false;
  if (FAILED_TEXT_RE.test(text) || EXCEPTION_RE.test(text) || isFailedWord(text)) return true;
  // A tool that sends back the note or the title that it got.
  if (anyLeaf(step.input, sent => echoes(text, sent))) return false;
  if (FAILED_PHRASE_RE.test(text)) return true;
  const said = SUBJECT_FAILED_RE.exec(text);
  if (!said) return false;
  // Only this part of the text, because "Refund failed. This cannot be undone." has a failure in front of the warning.
  const warned = CANNOT_BE_RE.exec(text.slice(said.index + said[0].length - said[2]!.length))?.[1]?.toLowerCase();
  if (warned && /^can/i.test(said[2]!) && !step.canonicalToolKey.toLowerCase().includes(warned)) return false;
  return !OTHER_SUBJECT_RE.test(said[1]!) && !wasAskedFor(said[2]!, step);
}

/** A reply that is a text, or a list of texts as MCP servers send it. */
const textsOf = (output: unknown): string[] => [output].flat().flatMap(part =>
  typeof part === "string" ? [part] : part && typeof part === "object" && "text" in part && typeof part.text === "string" ? [part.text] : []);

/** The ID of the request, which servers send beside an error too. It doesn't make the reply a record. */
const REQUEST_ID_KEY_RE = /^(?:x[_-]?)?(?:request|trace|correlation)[_-]?id$/i;

/**
 * What the reply says in words: the text itself, or a status, a message or a wrapper around one. In an object with an
 * ID the message can be a part of the record, such as the text of a ticket, so only its status counts.
 */
function messagesOf(output: unknown): string[] {
  if (!output || typeof output !== "object" || Array.isArray(output)) return textsOf(output);
  const mayBeRecord = isRecord(Object.fromEntries(Object.entries(output).filter(([key]) => !REQUEST_ID_KEY_RE.test(key))));
  return Object.entries(output).flatMap(([key, value]) => {
    if (STATUS_KEY_RE.test(key) && typeof value === "string") return [value];
    if (WRAPPER_RE.test(key) || key === "content") return value && typeof value === "object" && !Array.isArray(value) && isRecord(value as Record<string, unknown>) ? [] : mayBeRecord && typeof value === "string" ? [] : messagesOf(value);
    return !mayBeRecord && typeof value === "string" && /^(?:message|msg|detail|text)$/i.test(key) ? [value] : [];
  });
}

/** Nothing at all, as in "", {}, [], a list of empty texts, or a wrapper around one of these such as {"result": null}. */
export const saysNothing = (output: unknown): boolean => output === null || output === undefined || (typeof output === "string" ? !output.trim()
  : typeof output === "object" && (Array.isArray(output) ? textsOf(output).length === output.length && textsOf(output).every(text => !text.trim())
    : Object.entries(output).every(([key, value]) => (WRAPPER_RE.test(key) || key === "content") && saysNothing(value))));

/** The whole reply is "no", or its success field says so in a text, as Python's str(False) does. */
const isNo = (value: unknown): boolean => value === false || (typeof value === "string" && /^\s*false\s*$/i.test(value));
const saysNo = (output: unknown): boolean => isNo(output) || textsOf(output).some(isNo) ||
  (!!output && typeof output === "object" && Object.entries(output).some(([key, value]) => SUCCESS_KEY_RE.test(key) && isNo(value)));

/**
 * For a rule with `onlyOnce`, which doesn't know what a good reply looks like. It can only say whether the reply shows a
 * failure. "no failure" isn't proof that the action worked: a tool that hides its errors looks the same.
 */
export function plainReply(step: NormalizedStep): "no_failure" | "failed" | "unknown" {
  if (step.isError || (step.httpStatus ?? 0) >= 400) return "failed";
  // An empty reply is no evidence. Neither is one that was cut short or hidden.
  if (incompleteRead(step) || saysNothing(step.output)) return "unknown";
  const against = contradictions(step, "$");
  if (against.includes("error") || against.includes("failed_status")) return "failed";
  if (saysNo(step.output) || messagesOf(step.output).some(text => showsFailure(text, step))) return "failed";
  // It says that nothing changed, or the agent asked for a trial.
  return against.length ? "unknown" : "no_failure";
}
