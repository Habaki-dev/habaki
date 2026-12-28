import { preparingTools, type WorkflowContract, type WritePreconditionRule } from "../ir/contract.js";
import type { NormalizedStep } from "../ir/trace.js";
import { askedFor, extractStepArgValue, isGoodRead, isIdField, isLookupHere, recordRules } from "./check.js";
import { flattenObjectLeaves } from "./loops.js";
import { isRedacted } from "./redact.js";
import { isSameValue } from "./notation.js";
import { plainKey } from "./reply-fields.js";
import { hasExactly, standsInText } from "./same-value.js";

/** The rules of the action for the lookup that didn't run, rewritten for another lookup that did. */
export interface OtherLookup { reads: NormalizedStep[]; rules: WritePreconditionRule[] }

const nameOf = (path: string): string => path.replace(/\[\*\]/g, "").split(".").at(-1)!.replace(/^\$/, "").toLowerCase();
const toPath = (segments: string[]): string => segments.reduce((path, segment) => segment.startsWith("[") ? `${path}[*]` : `${path}.${segment}`, "$");

/**
 * Whether a field that holds the same value holds the same thing. An amount or a plain number can be equal by chance, so
 * then the field has to have the name that it has in the rule.
 */
function isSameField(path: string, value: unknown, rule: WritePreconditionRule, isKey: boolean): boolean {
  const name = nameOf(path);
  if (name === nameOf(rule.correlatedArgPath!) || name === nameOf(rule.correlatedSourcePath!)) return true;
  if (!isKey || /^[\d\s.,#-]*$/.test(String(value)) || String(value).trim().length < 4) return false;
  return isIdField(name) || isIdField(name.replace(/s$/, ""));
}

/** Where a lookup returned the value that the action sent. A field of the record itself comes before an entry of a list. */
function sourceOf(write: NormalizedStep, read: NormalizedStep, rule: WritePreconditionRule, isKey: boolean, mayBeInRows: boolean): string | undefined {
  const sent = extractStepArgValue(write, rule.correlatedArgPath!);
  if (sent == null || typeof sent === "object" || isRedacted(sent) || !String(sent).trim()) return undefined;
  const paths = flattenObjectLeaves(read.output)
    .filter(({ value }) => value != null && value !== "" && !isRedacted(value) && isSameValue(value, sent))
    .map(({ pathSegments }) => toPath(pathSegments))
    .filter(path => (mayBeInRows || !path.includes("[*]")) && isSameField(path, sent, rule, isKey));
  return paths.find(path => !path.includes("[*]")) ?? paths[0];
}

/** `user_id: u_7`, `"user_id": "u_7"` and `User ID: u_7`. */
const LABELLED_RE = /(?:^|[\n\r\t,;{([|"'*\x60]|[.:)-]\s)\s*([\p{L}][\p{L}\p{N}_ -]{0,40}?)["'*\x60]{0,3}\s?[:=]\s?["'*\x60]{0,3}([\p{L}\p{N}][^\s"',;\x60*()[\]{}]*)/gu;

/**
 * The same for a reply that is a text. The ID has to stand there under the name that it has in the action, such as
 * `user_id: u_7`. The name has to begin a line or follow a sign, because `previous_user_id` and "not the user ID" are about
 * something else. If the text has another one under that name, it is a list, and then the lookup must have asked for this one.
 */
function textSourceOf(write: NormalizedStep, read: NormalizedStep, rule: WritePreconditionRule): string | undefined {
  const sent = extractStepArgValue(write, rule.correlatedArgPath!);
  if ((typeof sent !== "string" && typeof sent !== "number") || isRedacted(sent) || !String(sent).trim()) return undefined;
  const wanted = plainKey(nameOf(rule.correlatedArgPath!));
  const isAskedFor = askedFor(read, sent) === "yes";
  for (const { value, pathSegments } of flattenObjectLeaves(read.output)) {
    if (typeof value !== "string" || !standsInText(value, sent)) continue;
    const labelled = [...value.matchAll(LABELLED_RE)].filter(([, label]) => plainKey(label!) === wanted).map(([, , found]) => found!.replace(/[.!?]+$/, ""));
    if (labelled.some(found => hasExactly(found, String(sent))) && (isAskedFor || labelled.every(found => found === String(sent)))) return toPath(pathSegments);
  }
  return undefined;
}

/**
 * The lookups that can stand in for one that the rule names and that never ran. The good runs show one way to find the
 * record, and an agent may take another. The new lookup is then judged like the old one, so this only says where to look:
 * - It has to open the record: return it by itself, or be asked for its ID and return it. A list of results isn't enough,
 *   because the lookup in the rule may be the one that opened the record from that list.
 * - Several values have to come from one record, so then rows don't count at all.
 * - A tool that makes something or asks for approval, and a job that the agent waits for, can't be replaced.
 */
export function otherLookups(write: NormalizedStep, readTool: string, rules: WritePreconditionRule[], steps: NormalizedStep[], contract: WorkflowContract): OtherLookup[] {
  const { acceptOtherLookups, stepReplies, waits } = contract.hardInvariants;
  if (!acceptOtherLookups || rules.some(rule => !rule.correlatedArgPath || !rule.correlatedSourcePath || rule.atMost)) return [];
  if (preparingTools(contract).has(readTool) || stepReplies?.some(({ tool }) => tool === readTool) || waits?.some(({ tool }) => tool === readTool)) return [];
  const policy = { verified: false, sideEffect: "unknown", ...contract.tools[readTool] } as NormalizedStep["policy"];
  if (!isLookupHere({ canonicalToolKey: readTool, policy }, contract)) return [];
  const keys = recordRules(rules);
  const tools = [...new Set(steps.filter(step => step.canonicalToolKey !== readTool && isLookupHere(step, contract)).map(step => step.canonicalToolKey))];
  return tools.flatMap((tool): OtherLookup[] => {
    const reads = steps.filter(step => step.canonicalToolKey === tool);
    for (const read of reads.filter(step => step.stepIndex < write.stepIndex && isGoodRead(step)).reverse()) {
      const sources = rules.map(rule => {
        const isKey = keys.includes(rule);
        const mayBeInRows = isKey ? rules.length === 1 && askedFor(read, extractStepArgValue(write, rule.correlatedArgPath!)) === "yes" : rule.correlatedSourcePath!.includes("[*]");
        const path = sourceOf(write, read, rule, isKey, mayBeInRows);
        return path ? { path } : rule.inText && isIdField(nameOf(rule.correlatedArgPath!)) ? { path: textSourceOf(write, read, rule), inText: true as const } : {};
      });
      if (sources.some(({ path }) => !path)) continue;
      return [{ reads, rules: rules.map(({ sameItem: _, inText: _text, ...rule }, i) => ({
        ...rule, requiredReadTool: tool, correlatedSourcePath: sources[i]!.path!, ...(sources[i]!.inText ? { inText: true as const } : {}),
      })) }];
    }
    return [];
  });
}
