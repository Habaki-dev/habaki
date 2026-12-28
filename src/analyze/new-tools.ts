import { onlyReadsByName, readsByName, removesByName, runsAnything, runsStatements } from "../ingest/tool-names.js";
import type { WorkflowContract } from "../ir/contract.js";
import type { NormalizedStep } from "../ir/trace.js";
import { askedFor, cameAfter, extractStepArgValue, foundNothing, isGoodRead, isIdField } from "./check.js";
import { isClearRefusal } from "./clear-refusals.js";
import { flattenObjectLeaves } from "./loops.js";
import { onlyReadsBySql } from "./read-only-sql.js";
import { isRedacted } from "./redact.js";
import { anyLeaf, holdsValue } from "./same-value.js";
import { isSameValue } from "./notation.js";

/**
 * What a tool that no good run used did in this run:
 * - `reads`: by its name it only reads or works something out, and it wasn't given anything that writes.
 * - `queries`: it runs statements, and every one that it was sent only reads.
 * - `separate`: it may have changed something, but on a record that the agent had opened, and that has nothing to do with
 *   the one the rule is about.
 * - `refused`: the tool clearly turned down every call, so nothing changed.
 * - `risky`: everything else. It changed the same record, or habaki can't tell what it does.
 */
export type NewToolUse = "reads" | "queries" | "separate" | "refused" | "risky";

/** SQL that changes something, and a GraphQL mutation. `run a query` tools take both kinds. */
const WRITES_RE = /\b(?:insert\s+into|update\s+\S+\s+set|delete\s+from|merge\s+into|replace\s+into|truncate\s+\S+|(?:alter|create|drop)\s+(?:or\s+replace\s+)?(?:database|function|index|role|schema|table|trigger|user|view)|grant\s+\S+[\s\S]*\s+to)\b|^\s*(?:call|do|exec(?:ute)?|mutation|perform)\b/i;
const METHOD_RE = /^(?:http_?|request_?)?(?:method|verb)$/i;

/** `search({ sql: "DELETE FROM orders" })` changes something, whatever the tool is called. */
const isGivenAWrite = (step: NormalizedStep): boolean => flattenObjectLeaves(step.input ?? step.rawInput).some(({ value, pathSegments }) =>
  typeof value === "string" && (WRITES_RE.test(value) || (METHOD_RE.test(pathSegments.at(-1) ?? "") && /^\s*(?:delete|patch|post|put)\s*$/i.test(value))));

/** Arguments that hold the statement, and those that change nothing about what it does. `destination_table` isn't here. */
const STATEMENT_RE = /^(?:query|sql|sql_?(?:query|statement|text)|statement|stmt)$/i;
const BESIDE_STATEMENT_RE = /^(?:catalog|connection_?id|database|database_?name|db|description|explanation|limit|max_?rows|param(?:eter)?s|purpose|reason|row_?limit|schema|thought|timeout(?:_?(?:ms|seconds))?|warehouse)$/i;

/** True when a call sent statements that only read, and nothing that could send the result somewhere else. */
function onlyQueries(step: NormalizedStep): boolean {
  if (step.policy.sideEffect === "mutating" || step.hasIoPayload === false || step.ioTruncated || step.ioOmittedReason) return false;
  const { input } = step;
  if (!input || typeof input !== "object" || Array.isArray(input) || anyLeaf(input, isRedacted)) return false;
  const entries = Object.entries(input).filter(([, value]) => value != null);
  return entries.some(([name]) => STATEMENT_RE.test(name)) && entries.every(([name, value]) =>
    STATEMENT_RE.test(name) ? typeof value === "string" && onlyReadsBySql(value) : BESIDE_STATEMENT_RE.test(name));
}

/** `compute_instance_stop` begins like a calculation. `get_deploy` still only reads. */
const startsOrStops = (tool: string): boolean => /[a-z\d][_.-]?(?:deploy|merge|patch|start|stop)$/i.test(tool) && !readsByName(tool);

/** `order_ids: ["A-1"]` holds IDs as well. */
const holdsIds = (segments: string[]): boolean => {
  const name = segments.filter(segment => !segment.startsWith("[")).at(-1);
  return isIdField(name) || (!!name && isIdField(name.replace(/s$/i, "")));
};
const isInList = (segments: string[]): boolean => segments.some(segment => segment.startsWith("["));
const idsIn = (data: unknown, isWanted = (_segments: string[]) => true): unknown[] => data == null ? [] : flattenObjectLeaves(data)
  .filter(({ value, pathSegments }) => (typeof value === "string" || typeof value === "number") && value !== "" && holdsIds(pathSegments) && isWanted(pathSegments))
  .map(({ value }) => value);

/** The record that the action was for, and what stands directly on it, such as the customer of an order. */
interface ActionRecord { id: unknown; linked: unknown[]; sent: unknown[] }

function recordOf(action: NormalizedStep, steps: NormalizedStep[], idArg: string): ActionRecord | undefined {
  const id = extractStepArgValue(action, idArg);
  if (id == null || typeof id === "object" || isRedacted(id)) return undefined;
  const lookups = steps.filter(step => step !== action && isGoodRead(step) && readsByName(step.canonicalToolKey, step.mcpServer));
  const linked = lookups.flatMap(step => {
    const opened = flattenObjectLeaves(step.output).some(({ value, pathSegments }) => !isInList(pathSegments) && isSameValue(value, id)) || holdsValue(step.input, id);
    // A lookup that returned the record in a list was asked for what it belongs to, such as the customer.
    return [...(opened ? idsIn(step.output, segments => !isInList(segments)) : []), ...(holdsValue(step.output, id) ? idsIn(step.input) : [])];
  });
  return { id, linked, sent: idsIn(action.input) };
}

/**
 * True when a call is on a record of its own, and neither on the one that the action was for nor on what that belongs to.
 * The agent must have opened that record before, and every ID it sent has to come from an earlier reply or the run's
 * input. Without that, a transfer to an account that nobody mentioned would pass. A value that both calls sent, such as
 * a payment method, says nothing by itself.
 */
function isSeparate(step: NormalizedStep, { id, linked, sent }: ActionRecord, steps: NormalizedStep[], rootInput: unknown): boolean {
  if (step.hasIoPayload === false || step.ioTruncated || step.ioOmittedReason || !step.input || anyLeaf(step.input, isRedacted)) return false;
  if ([id, ...linked].some(value => holdsValue(step.input, value))) return false;
  const own = idsIn(step.input).filter(value => !sent.some(other => isSameValue(value, other)));
  const earlier = steps.filter(other => other !== step && cameAfter(step, other) && isGoodRead(other));
  const opened = (value: unknown) => earlier.some(read => readsByName(read.canonicalToolKey, read.mcpServer) && !foundNothing(read) && !isClearRefusal(read) &&
    (askedFor(read, value) === "yes" || idsIn(read.output, segments => !isInList(segments)).some(other => isSameValue(other, value))));
  return own.some(opened) && own.every(value => earlier.some(({ output }) => holdsValue(output, value)) || holdsValue(rootInput, value));
}

/** Judges every call that a run made to one tool that the good runs never used. The worst one counts. */
export function judgeNewTool(calls: NormalizedStep[], steps: NormalizedStep[], contract: WorkflowContract, rootInput: unknown): NewToolUse {
  const { outcome } = contract.hardInvariants;
  const [first] = calls;
  if (!outcome || !first) return "risky";
  const { canonicalToolKey: tool, mcpServer } = first;
  if (onlyReadsByName(tool, mcpServer) && !startsOrStops(tool) && calls.every(call => call.policy.sideEffect !== "mutating" && !isGivenAWrite(call))) return "reads";
  // Whether such a query worked doesn't matter: it changes nothing either way.
  if (runsStatements(tool, mcpServer) && calls.every(onlyQueries)) return "queries";
  // Which record it was given settles this, not its name. So a name in another language, or `exchange_items`, is fine.
  if (runsAnything(tool, mcpServer)) return "risky";
  if (outcome.ignoreClearRefusals && calls.every(isClearRefusal)) return "refused";
  if (removesByName(tool, mcpServer) || calls.some(isGivenAWrite)) return "risky";
  const actions = steps.filter(step => step.canonicalToolKey === outcome.canonicalToolKey);
  const records = actions.map(action => recordOf(action, steps, outcome.requiredArgPath));
  return records.length && records.every(record => record && calls.every(call => isSeparate(call, record, steps, rootInput))) ? "separate" : "risky";
}

/** `request_id` and `next_token` differ in every reply of a real lookup. */
const ABOUT_THE_REPLY_RE = /^(?:.*(?:api_?key|cursor|etag|token)|(?:correlation|log|next|page|query|request|response|search|session|span|trace)_?(?:id|key|number|uuid))$/i;

/**
 * True when the replies to the same request show that each call made something: they name another record, such as
 * `invoice_id: "INV-1"` and then `"INV-2"`, or say `created: true`. A list may change, because it holds what was found.
 */
function madeSomething(calls: NormalizedStep[]): boolean {
  const seen = new Map<string, unknown>();
  return calls.filter(isGoodRead).some(({ output }) => output != null && flattenObjectLeaves(output).some(({ value, pathSegments }) => {
    if (isInList(pathSegments) || value === null || value === "" || isRedacted(value)) return false;
    const name = (pathSegments.at(-1) ?? "").replace(/([a-z\d])([A-Z])/g, "$1_$2");
    if (value === true && /^(?:is_|was_)?created$/i.test(name)) return true;
    if ((typeof value !== "string" && typeof value !== "number") || !isIdField(name) || ABOUT_THE_REPLY_RE.test(name)) return false;
    const path = pathSegments.join(".");
    if (!seen.has(path)) seen.set(path, value);
    return !isSameValue(seen.get(path), value);
  }));
}

/** A lookup that ran more often than the rule allows changed nothing, by its name and its replies. So it says nothing about the action. */
export const isHarmlessRepeat = (calls: NormalizedStep[]): boolean => calls.every(call =>
  (call.policy.verified && call.policy.sideEffect === "read_only" && !isGivenAWrite(call)) || (runsStatements(call.canonicalToolKey, call.mcpServer) && onlyQueries(call))) ||
  (calls.every(call => readsByName(call.canonicalToolKey, call.mcpServer) && call.policy.sideEffect !== "mutating" && !isGivenAWrite(call)) && !madeSomething(calls));
