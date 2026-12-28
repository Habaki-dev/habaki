import type { NormalizedStep } from "../ir/trace.js";
import { cameAfter, extractStepArgValue, isIdField, LOOKUP_RETRIES } from "./check.js";
import { flattenObjectLeaves } from "./loops.js";
import { isSameValue } from "./notation.js";
import { anyLeaf } from "./same-value.js";
import { isHidden } from "./reply.js";
import { leafKey, plainKey } from "./reply-fields.js";
import { requestOf } from "./waits.js";

/** `idempotency_key`, `idempotencyToken`, `Idempotency-Key`, `dedup_id`. A `request_id` is often a new one for each try. */
export const isRetryKey = (path: string): boolean => /idempot|dedup/i.test(leafKey(path));

/** An ID that names the call and not what the call made. */
const NAMES_CALL_RE = /^(?:request|req|trace|span|correlation|log|event|error|session)_?ids?$/i;

export const retryKeyOf = (step: NormalizedStep, path: string): string | undefined => {
  const key = extractStepArgValue(step, path);
  return (typeof key === "string" && key.trim() && !isHidden(key)) || typeof key === "number" ? String(key) : undefined;
};

/** What each reply calls the thing that it made, such as {"refund_id": "re_1"}. */
const madeIn = (step: NormalizedStep) => flattenObjectLeaves(step.output).flatMap(({ pathSegments, value }) => {
  const name = pathSegments.filter(segment => !segment.startsWith("[")).at(-1) ?? "";
  return (typeof value === "string" || typeof value === "number") && isIdField(name) && !NAMES_CALL_RE.test(name) ? [{ name: plainKey(name), value }] : [];
});

/** Two replies that name two results: re_1 and then re_2. The service did the work twice, whatever the key says. */
function madeAnother(earlier: NormalizedStep, last: NormalizedStep): boolean {
  const made = madeIn(last);
  return madeIn(earlier).some(({ name, value }) => {
    const same = made.filter(other => other.name === name);
    return same.length > 0 && !same.some(other => isSameValue(other.value, value, [name]));
  });
}

/**
 * The calls before the last one, if all of them are one request that the agent sent again with the same key because it
 * didn't get a clear answer. A service that goes by the key does the work once. Empty if anything speaks against that:
 * another argument, a key that isn't there each time, a first call that had already worked, or two different results.
 */
export function earlierTries(calls: NormalizedStep[], keyPath: string, worked: (step: NormalizedStep) => boolean): NormalizedStep[] {
  const last = calls.at(-1);
  if (!last || calls.length < 2 || calls.length > LOOKUP_RETRIES + 1) return [];
  const request = requestOf(last);
  const isSameRequest = (step: NormalizedStep) => !!step.input && !step.ioTruncated && !step.ioOmittedReason && requestOf(step) === request && step.agentScopeId === last.agentScopeId;
  if (retryKeyOf(last, keyPath) === undefined || !calls.every(isSameRequest) || anyLeaf(last.input, isHidden)) return [];
  const earlier = calls.slice(0, -1);
  return earlier.every((step, i) => cameAfter(calls[i + 1]!, step) && !step.replyConflict && !step.responsePairingAmbiguous && !worked(step) && !madeAnother(step, last)) ? earlier : [];
}
