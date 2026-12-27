import type { WritePreconditionRule } from "../ir/contract.js";
import type { NormalizedStep } from "../ir/trace.js";
import { extractStepArgValue, isGoodRead } from "./check.js";
import { parseSanitizedJsonPath, sharedLists } from "./json-path.js";
import { compareValues } from "./notation.js";
import { isRedacted } from "./redact.js";
import { standsInText } from "./same-value.js";

/**
 * A search returns several contacts, and the action copies an ID and an email address. Each value can be in the list
 * and the pair still wrong, because the two belong to different contacts. A rule with `sameItem` therefore looks for
 * its value only in the items that hold the other values that the action sent.
 */

/** A value and where it stands: the position in each list on the way to it, outermost first. */
interface Place { value: unknown; at: string[] }

function placesOf(root: unknown, path: string): Place[] {
  let places: Place[] = [{ value: root, at: [] }];
  for (const segment of parseSanitizedJsonPath(path)) {
    places = places.flatMap(({ value, at }): Place[] => {
      if (!value || typeof value !== "object") return [];
      if (segment.kind === "wildcard") return Object.entries(value).map(([key, child]) => ({ value: child, at: [...at, key] }));
      if (segment.kind === "index") return Array.isArray(value) ? [{ value: value[segment.index], at }] : [];
      return !Array.isArray(value) && Object.hasOwn(value, segment.name) ? [{ value: (value as Record<string, unknown>)[segment.name], at }] : [];
    });
  }
  return places.filter(({ value }) => value !== undefined);
}

type ItemRule = Pick<WritePreconditionRule, "correlatedArgPath" | "correlatedSourcePath" | "sameItem" | "inText">;

/**
 * The values that a rule may match: all at its path or, with `sameItem`, those in an item that holds the other values
 * too. Empty when no item holds them. An item whose ID can't be read may be the one, so it then counts as `null`.
 */
export function valuesInItem(write: NormalizedStep, read: NormalizedStep, { correlatedArgPath, correlatedSourcePath: path, sameItem, inText }: ItemRule): unknown[] {
  let places = placesOf(read.output, path!);
  for (const { argPath, sourcePath } of sameItem ?? []) {
    const sent = extractStepArgValue(write, argPath);
    // Without it nothing says which item was meant. Where a rule needs it, the missing argument fails on its own.
    if (sent == null || isRedacted(sent)) continue;
    const depth = sharedLists(path!, sourcePath);
    const keys = placesOf(read.output, sourcePath);
    const results = keys.map(({ value }) => value === null || isRedacted(value) ? "hidden" : compareValues(value, sent, [argPath, sourcePath]).result);
    const kind = (["same", "unclear", "hidden"] as const).find(result => results.includes(result));
    const items = new Set(keys.filter((_, i) => results[i] === kind).map(({ at }) => JSON.stringify(at.slice(0, depth))));
    places = kind === undefined ? [] : places.filter(({ at }) => items.has(JSON.stringify(at.slice(0, depth))))
      .map(place => kind === "hidden" ? { ...place, value: null } : place);
  }
  const sent = inText ? extractStepArgValue(write, correlatedArgPath!) : undefined;
  return places.map(({ value }) => inText && standsInText(value, sent) ? sent : value);
}

/** Whether some item of the reply holds every one of these values. */
export const isInOneItem = (write: NormalizedStep, read: NormalizedStep, argPath: string, rule: ItemRule): boolean => {
  const sent = extractStepArgValue(write, argPath);
  return sent != null && valuesInItem(write, read, rule).some(value => compareValues(value, sent, [argPath, rule.correlatedSourcePath]).result === "same");
};

/**
 * Two arguments that a call copied from different items of one list, for rules that don't say whether they may be. Only
 * a reply that has both values shows it, and none may have them in one item.
 */
export function mixesItems(rules: WritePreconditionRule[], steps: NormalizedStep[]): { tool: string; read: string; args: string[] } | undefined {
  for (const [i, a] of rules.entries()) for (const b of rules.slice(i + 1)) {
    if (a.writeTool !== b.writeTool || a.requiredReadTool !== b.requiredReadTool || a.correlatedArgPath === b.correlatedArgPath ||
      !sharedLists(a.correlatedSourcePath!, b.correlatedSourcePath!)) continue;
    const key = [{ argPath: a.correlatedArgPath!, sourcePath: a.correlatedSourcePath! }];
    for (const write of steps.filter(s => s.canonicalToolKey === a.writeTool)) {
      const reads = steps.filter(s => s.canonicalToolKey === a.requiredReadTool && s.stepIndex < write.stepIndex && isGoodRead(s));
      const holdsBoth = reads.some(read => isInOneItem(write, read, a.correlatedArgPath!, { correlatedSourcePath: a.correlatedSourcePath }) &&
        isInOneItem(write, read, b.correlatedArgPath!, { correlatedSourcePath: b.correlatedSourcePath }));
      if (holdsBoth && !reads.some(read => isInOneItem(write, read, b.correlatedArgPath!, { correlatedSourcePath: b.correlatedSourcePath, sameItem: key }))) {
        return { tool: a.writeTool, read: a.requiredReadTool, args: [a.correlatedArgPath!, b.correlatedArgPath!] };
      }
    }
  }
  return undefined;
}
