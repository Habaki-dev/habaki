import { evaluateSanitizedJsonPath, extractStepArgValue, isGoodRead, isIdField } from "../analyze/check.js";
import { sharedLists } from "../analyze/json-path.js";
import { flattenObjectLeaves } from "../analyze/loops.js";
import { isCurrency, isSameValue } from "../analyze/notation.js";
import { ScanPrivacySession } from "../analyze/redact.js";
import { isInOneItem } from "../analyze/same-item.js";
import { readsByName } from "../ingest/tool-names.js";
import type { WorkflowContract, WritePreconditionRule } from "../ir/contract.js";
import type { NormalizedStep, NormalizedTrace } from "../ir/trace.js";
import { argumentPaths, isCorrelatableScalar, isParty, isPlainWord, normalizeWildcardPath } from "./review.js";

/*
 * Learns which values of a call come from one item of a list. If the ID and the email address were from the same contact
 * in every good run, a later run has to take them from one contact too. An agent that merges two contacts takes its
 * values from two items, and then the rule says only which of them belong together.
 */

type SameItem = NonNullable<WritePreconditionRule["sameItem"]>;
type ListRule = WritePreconditionRule & { correlatedArgPath: string; correlatedSourcePath: string };
const isListRule = (rule: WritePreconditionRule): rule is ListRule => !!rule.correlatedArgPath && !!rule.correlatedSourcePath?.includes("[*]") && !rule.inText;

/** One call that copies from a list, with the lookups of one tool that finished before it. */
export interface Copy { write: NormalizedStep; reads: NormalizedStep[] }

export function copiesOf(runs: NormalizedTrace[], writeTool: string, readTool: string): Copy[] {
  return runs.flatMap(run => {
    const steps = run.steps.filter(s => s.agentScopeId === "root");
    return steps.filter(s => s.canonicalToolKey === writeTool).map(write =>
      ({ write, reads: steps.filter(s => s.canonicalToolKey === readTool && s.stepIndex < write.stepIndex && isGoodRead(s)) }));
  });
}

/** Whether every call took the value from an item that also holds the others. */
export const areTogether = (copies: Copy[], argPath: string, correlatedSourcePath: string, sameItem: SameItem): boolean =>
  copies.length > 0 && copies.every(({ write, reads }) => reads.some(read => isInOneItem(write, read, argPath, { correlatedSourcePath, sameItem })));

/** The list fields that hold this argument in every call. */
export function listPathsOf(copies: Copy[], argPath: string): string[] {
  const privacy = new ScanPrivacySession();
  let shared: string[] | undefined;
  for (const { write, reads } of copies) {
    const sent = extractStepArgValue(write, argPath);
    if (!isCorrelatableScalar(sent)) return [];
    const paths = new Set(reads.flatMap(read => flattenObjectLeaves(read.output))
      .filter(({ value, pathSegments }) => isSameValue(value, sent, [argPath, pathSegments.join(".")]))
      .flatMap(({ pathSegments }) => normalizeWildcardPath(pathSegments, privacy) ?? []).filter(path => path.includes("[*]")));
    shared = shared ? shared.filter(path => paths.has(path)) : [...paths];
    if (!shared.length) return [];
  }
  return (shared ?? []).sort((a, b) => a.length - b.length || a.localeCompare(b));
}

/** Fills in `sameItem` for every rule that copies from a list. Held-back runs are good runs too, and count. */
export function learnSameItems(contract: WorkflowContract, runs: NormalizedTrace[]): void {
  const { outcome, writePreconditions } = contract.hardInvariants;
  const rank = (rule: ListRule) => rule.writeTool === outcome?.canonicalToolKey && rule.correlatedArgPath === outcome.requiredArgPath ? 0 : isIdField(rule.correlatedArgPath) ? 1 : 2;
  const lists = writePreconditions.filter(isListRule).filter(rule => !readsByName(rule.writeTool)).sort((a, b) => rank(a) - rank(b));
  const pairs = new Map(lists.map(rule => [`${rule.writeTool}\0${rule.requiredReadTool}`, [rule.writeTool, rule.requiredReadTool] as const]));
  for (const [writeTool, readTool] of pairs.values()) {
    const copies = copiesOf(runs, writeTool, readTool);
    if (!copies.length) continue;
    const rules = lists.filter(rule => rule.writeTool === writeTool && rule.requiredReadTool === readTool);
    // The agent may have opened the contact, so that the rule takes the ID from there. The list still says whose email it is.
    const opened: SameItem = argumentPaths(copies[0]!.write, new ScanPrivacySession())
      .filter(argPath => isIdField(argPath) && !rules.some(rule => rule.correlatedArgPath === argPath))
      .flatMap(argPath => listPathsOf(copies, argPath).slice(0, 1).map(sourcePath => ({ argPath, sourcePath })));
    const [first, ...others] = rules as [ListRule, ...ListRule[]];
    // Where people have managers from the same list, the ID of a manager is also the ID of a person further down. Which
    // of the two fields the rule names is then chance, and only one of them stands beside the other values.
    const options = [first.correlatedSourcePath, ...listPathsOf(copies, first.correlatedArgPath).filter(path => others.length && path !== first.correlatedSourcePath)]
      .map(path => tie(copies, rules, opened, path));
    const ties = (option: Tied[]) => option.filter(({ sameItem }) => sameItem?.length).length;
    for (const { rule, path, sameItem } of options.reduce((best, option) => ties(option) > ties(best) ? option : best)) {
      rule.correlatedSourcePath = path;
      if (sameItem) rule.sameItem = sameItem;
    }
  }
}

interface Tied { rule: ListRule; path: string; sameItem?: SameItem }

/** Which item each of these rules takes its value from, if the first one copies from this path. */
function tie(copies: Copy[], rules: ListRule[], opened: SameItem, firstPath: string): Tied[] {
  const earlier = [...opened];
  return rules.map((rule, i): Tied => {
    const argPath = rule.correlatedArgPath;
    const usual = i ? rule.correlatedSourcePath : firstPath;
    const beside = (path: string) => earlier.filter(key => sharedLists(path, key.sourcePath) > 0);
    const alone = (path: string) => beside(path).filter(key => areTogether(copies, argPath, path, [key]));
    // The same address can also stand in another list, such as one of all recipients. Next to the ID says more.
    const path = alone(usual).length ? usual : listPathsOf(copies, argPath).find(other => alone(other).length) ?? usual;
    const keys = alone(path);
    const isTied = keys.length > 0 && areTogether(copies, argPath, path, keys);
    const isBeside = beside(path).length > 0;
    earlier.push({ argPath, sourcePath: path });
    // A value that fits two different items, such as the company of both contacts, doesn't show which one it is from.
    return { rule, path, ...(isTied ? { sameItem: keys } : isBeside ? { sameItem: [] } : {}) };
  });
}

/** Whether a value stands beside this other argument of the call, in one item, in every run. */
export function isBesideArgument({ writeTool, requiredReadTool, correlatedArgPath, correlatedSourcePath }: WritePreconditionRule, argPath: string, runs: NormalizedTrace[]): boolean {
  const copies = copiesOf(runs, writeTool, requiredReadTool);
  return listPathsOf(copies, argPath).some(sourcePath => sharedLists(correlatedSourcePath!, sourcePath) > 0 && areTogether(copies, correlatedArgPath!, correlatedSourcePath!, [{ argPath, sourcePath }]));
}

/** With a smaller chance than this, the good runs didn't all match by accident. */
const CHANCE = 0.01;
/** Who or where something goes to, which has to be right even if it is written as a word. */
const PLACE_RE = /(?:^|[._])(?:address|bank|bin|city|cluster|country|currency|database|depot|destination|device|driver|env|environment|from|host|instance|location|machine|node|person|place|receiver|region|room|server|service|shop|site|source|store|supplier|table|target|to|vendor|warehouse|zone)(?:_?(?:code|name))?$/i;
/** A word that sorts things, such as "billing" or "in_progress". A code in capitals, such as LON or GBP, names one thing. */
const isCategory = (argPath: string, value: unknown): boolean => {
  const path = argPath.replace(/([a-z0-9])([A-Z])/g, "$1_$2");
  return isPlainWord(value) && !isParty(argPath) && !PLACE_RE.test(path) && !isCurrency(value) && !/^\p{Lu}{2,5}$/u.test(String(value).trim()) &&
    !/(?:^|_)(?:from|to)_/i.test(path.split(".").at(-1)!);
};

/**
 * Whether a match with a list shows nothing. A list of open tasks often holds every category there is, so the category
 * of a new task is in it by chance, and a new category that is right would fail the check. habaki asks how often the
 * value of one good run is in the list of another, and how likely all of them were in their own list if that was chance.
 * A list with one value is as good as a field, and a list that is the same in every run, with each value once, says
 * which values exist. Only words such as "billing" are left out: a wrong price, time or account has to fail.
 */
export function mayBeChance(copies: Copy[], argPath: string, sourcePath: string): boolean {
  const field = [argPath, sourcePath];
  const sent = copies.map(({ write }) => extractStepArgValue(write, argPath));
  if (copies.length < 2 || !sent.every(value => isCategory(argPath, value))) return false;
  const lists = copies.map(({ reads }) => evaluateSanitizedJsonPath(reads.at(-1)?.output, sourcePath).values.filter(isCorrelatableScalar));
  const distinct = lists.map(list => new Set(list.map(String)).size);
  if (distinct.every(count => count === 1)) return false;
  const listsAll = lists.every((list, i) => list.length === distinct[i]) && new Set(lists.map(list => JSON.stringify(list.map(String).sort()))).size === 1;
  if (listsAll) return false;
  const others = sent.flatMap((value, i) => lists.filter((_, j) => j !== i).map(list => list.some(held => isSameValue(held, value, field))));
  return (others.filter(Boolean).length / others.length) ** copies.length >= CHANCE;
}
