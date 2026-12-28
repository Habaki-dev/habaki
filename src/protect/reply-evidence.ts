import { extractStepArgValue, evaluateSanitizedJsonPath, isIdField } from "../analyze/check.js";
import { flattenObjectLeaves } from "../analyze/loops.js";
import { isRedacted } from "../analyze/redact.js";
import { echoes, isFailedWord, STATUS_KEY_RE, wasAskedFor } from "../analyze/reply.js";
import { leafKey, plainKey } from "../analyze/reply-fields.js";
import { identityOf, isScalar, recordIds, valueBefore, valueOfRecord, wasShownBefore } from "../analyze/shown-arguments.js";
import type { NormalizedStep, NormalizedTrace } from "../ir/trace.js";

/**
 * Whether a field in the reply says something new. A ticket that was "open" before the action and is "open" after it
 * says nothing about the action, and neither does an ID that the agent sent and got back.
 *
 * `writes` are the calls of the action in the good runs, and `runs` the runs they come from, in the same order.
 */
export interface Replies {
  writes: NormalizedStep[];
  runs: NormalizedTrace[];
  /** The argument with the ID of the record. When it isn't known yet, any argument that is an ID can be it. */
  arg?: string;
}

type Fields = Record<string, unknown>;

/** Whether the field belongs to the record that the action was for, to another one such as a new refund, or to none. */
function recordAt(output: unknown, path: string, ids: unknown[]): "same" | "other" | "none" {
  let found: "other" | "none" = "none";
  for (let at = path; at !== "$";) {
    // The field in question can't also say which record it belongs to.
    const from = leafKey(at);
    at = at.replace(/\.[^.]+$/, "");
    const object = evaluateSanitizedJsonPath(output, at).values[0];
    if (!object || typeof object !== "object" || Array.isArray(object)) continue;
    const identity = identityOf(object as Fields, from);
    if (identity.some(own => ids.some(id => echoes(own, id)))) return "same";
    if (identity.length) found = "other";
  }
  return found;
}

/** Words for how a call went. Every tool of an API can return them, so a lookup with the same word proves nothing against them. */
const CALL_WORD_RE = /^(?:ok|success)$/i;

/** True when the lookups already showed this field with the same value, and no good run shows that the action changed it. */
export function wasThereBefore({ writes, runs, arg }: Replies, path: string): boolean {
  if (path === "$") return false;
  const key = plainKey(leafKey(path));
  let same = false;
  for (const [i, write] of writes.entries()) {
    const value = evaluateSanitizedJsonPath(write.output, path).values[0];
    if (!isScalar(value) || (typeof value === "string" && CALL_WORD_RE.test(value))) return false;
    const ids = recordIds(write, arg);
    const record = recordAt(write.output, path, ids);
    // {"id": "re_1", "status": "succeeded"} is a new refund, whatever the charge said before.
    if (record === "other") return false;
    // Yes and no fields and "succeeded" are often about the call. They are old news only as part of the record.
    if (record === "none" && (typeof value === "boolean" || /^succeeded$/i.test(value as string))) return false;
    const before = wasShownBefore(write, runs[i], key, ids, value);
    if (before === false) return false;
    same ||= !!before;
  }
  return same;
}

/**
 * True when this is the status of the record that the action was for, and it had another one before in every good run:
 * "delivered" became "exchange requested". The tool then set it, whatever the word is. A word for a failure isn't one.
 */
export function hasChangedStatus({ writes, runs, arg }: Replies, path: string): boolean {
  const key = leafKey(path);
  return STATUS_KEY_RE.test(key) && writes.every((write, i) => {
    const value = evaluateSanitizedJsonPath(write.output, path).values[0];
    if (typeof value !== "string" || !value.trim() || isRestingStatus(path, value.trim()) || (isFailedWord(value) && !wasAskedFor(value, write))) return false;
    const ids = recordIds(write, arg);
    const before = recordAt(write.output, path, ids) === "same" ? valueOfRecord(write, runs[i], plainKey(key), ids) : undefined;
    return typeof before?.value === "string" && !!before.value.trim() && !echoes(before.value, value);
  });
}

/** True when the reply only repeats an ID that the agent sent, or text under the name of an argument, such as the body of a comment. */
export const wasSent = ({ writes, arg }: Replies, path: string): boolean => writes.every(write => {
  const value = evaluateSanitizedJsonPath(write.output, path).values[0];
  if (typeof value === "boolean" || !isScalar(value)) return false;
  const name = nameOf(leafKey(path));
  return recordIds(write, arg).some(id => echoes(id, value)) ||
    (typeof value === "string" && !STATUS_KEY_RE.test(leafKey(path)) && flattenObjectLeaves(write.input).some(leaf => nameOf(leaf.pathSegments.at(-1) ?? "") === name && echoes(value, leaf.value))) ||
    (isIdField(path) && flattenObjectLeaves(write.input).some(leaf => echoes(leaf.value, value)));
});

/** Words that a record has before and after most actions, so they say little about one action. */
export const isRestingStatus = (path: string, value: unknown): boolean =>
  STATUS_KEY_RE.test(leafKey(path)) && typeof value === "string" &&
  /^(?:open|opened|active|enabled|new|pending|processing|in[_-]?progress|draft|todo|unpaid|live|available)$/i.test(value);

/** "assignee_id", "assignees" and "new_assignee" all name the assignee. */
const nameOf = (key: string): string => key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase()
  .replace(/^(?:new|to|target|set|add)_/, "").replace(/_?(?:ids?|names?|keys?)$/, "").replace(/[^\p{L}\p{N}]/gu, "").replace(/s$/, "");

/** Whether a field of the reply has the name of this argument. "id" in {"assignee": {"id": 55}} is named by the object around it. */
export function namesArgument(keys: string[], arg: string): boolean {
  const named = [keys.at(-1)!, ...(/^(?:id|name|key|login|slug|value|email)$/i.test(keys.at(-1)!) ? keys.slice(-2, -1) : [])];
  return named.some(key => nameOf(key) && nameOf(key) === nameOf(leafKey(arg)));
}

export interface ProvenArgument { successPath: string; successArg: string; proves: boolean; asks: boolean }

/**
 * Fields of the reply that show what the agent sent, as in {"ticket": {"id": "TK-1", "assignee_id": 55}}. `proves` is
 * true when they are part of the record that was looked up, and the lookup showed something else or nothing there.
 * A new record often only copies the request, so there it proves nothing. `asks` is true when the reply doesn't say
 * which record it is about, so a person has to decide.
 */
export function shownArguments(replies: Replies, toPath: (segments: string[]) => string | null, toArg: (segments: string[]) => string | null): ProvenArgument[] {
  const { writes, runs, arg } = replies;
  const upToList = (segments: string[]) => {
    const list = segments.findIndex(segment => segment.startsWith("["));
    return list < 0 ? segments : segments.slice(0, list);
  };
  const unique = <T>(items: Array<T | null>) => [...new Set(items.filter((item): item is T => item !== null))];
  const args = unique(flattenObjectLeaves(writes[0]!.input).map(leaf => toArg(upToList(leaf.pathSegments)))).filter(name => name !== arg);
  const paths = unique(flattenObjectLeaves(writes[0]!.output).map(leaf => {
    const segments = upToList(leaf.pathSegments);
    return segments.length ? toPath(segments) : null;
  }));
  const found: Array<ProvenArgument & { rank: number }> = [];
  for (const successArg of args) {
    const sent = writes.map(write => extractStepArgValue(write, successArg));
    if (sent.some((value, i) => value == null || isRedacted(value) || recordIds(writes[i]!, arg).some(id => echoes(id, value)))) continue;
    for (const successPath of paths) {
      const keys = successPath.split(".").slice(1);
      if (!namesArgument(keys, successArg)) continue;
      const shown = writes.map(write => evaluateSanitizedJsonPath(write.output, successPath).values[0]);
      if (!shown.every((value, i) => echoes(value, sent[i]))) continue;
      const before = writes.map((write, i) => valueBefore(write, runs[i], plainKey(keys.at(-1)!), recordIds(write, arg)));
      const news = before.some((value, i) => !value || !echoes(value.value, sent[i]));
      const changed = before.some((value, i) => value && !echoes(value.value, sent[i]));
      const records = writes.map(write => recordAt(write.output, successPath, recordIds(write, arg)));
      const isText = sent.some(value => typeof value === "string" && /\s/.test(value.trim()));
      found.push({ successPath, successArg, proves: news && records.every(record => record === "same"), asks: news && !records.includes("other"), rank: (changed ? 0 : 2) + (isText ? 1 : 0) });
    }
  }
  return found.sort((a, b) => a.rank - b.rank).map(({ rank: _, ...item }) => item);
}
