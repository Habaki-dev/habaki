import { createHash } from "node:crypto";
import type { WorkflowContract } from "../ir/contract.js";
import type { NormalizedStep, NormalizedTrace } from "../ir/trace.js";
import type { CaseValues } from "../ir/workflow.js";
import { isPublicCaseLabel } from "./case-names.js";
import { isIdField, isShownToModel } from "./check.js";
import { isGenericFieldName, KeyShape, MAX_ARRAY_ITEMS, MAX_PATH_DEPTH } from "./key-shape.js";
import { isMoment, plainForm } from "./notation.js";
import { isRedacted, ScanPrivacySession } from "./redact.js";
import { canonicalJson } from "./retries.js";
import { holdsValue, showsValue } from "./same-value.js";
import { detectSecretOrPiiKinds } from "./secrets.js";
import { exceedsNestingDepth } from "../ingest/depth.js";
import { isLookupName } from "../ingest/tool-names.js";

/*
 * A run can pick the wrong item from the right list, and nothing else in that run shows it. A good run of the same case
 * does. So the baseline remembers what each case sent, and `check --baseline` compares.
 *
 * The file is committed, so it holds no value. For each argument it has four characters of a digest that also covers the
 * whole input of the case, or two if it isn't an ID. Whoever knows or guesses that input can try out values, so what
 * describes a person is left out.
 */

/** One call of the action, or of a tool that prepared it, in a run that passed. */
export interface CaseCall {
  /** The case tag in lower case, or "" for a run without one. */
  id: string;
  /** What results may call the case. */
  label: string;
  call: NormalizedStep;
  run: NormalizedTrace;
  contract: WorkflowContract;
}

/** A case with more right answers than this has no expected one. */
const MAX_ANSWERS = 10;
/** Names of arguments that hold what the agent wrote itself. */
const WRITTEN_RE = /(?:^|_)(?:body|caption|comments?|content|description|details|explanation|html|instructions|justification|markdown|memo|messages?|notes?|prompt|query|rationale|reasoning|remarks?|subject|summary|text|title)$/;
/** Names of arguments that are new in every run. */
const MADE_UP_RE = /(?:^|_)(?:idempotency(?:_key|_token)?|idem_key|nonce|request_id|correlation_id|trace_id|span_id|client_token|dedup(?:e|lication)?_(?:id|key)|timestamp|now)$/;
/** Too few possible values, or too private, for even a part of a digest. */
const SECRET_RE = /(?:^|_)(?:passw(?:or)?d|passcode|password|pin|otp|cv[cnv]2?|security_code|ssn|sin|secret|token|api_key|access_key|private_key|card_number|credit_card)$/;

/** What describes a person. With so few possible values, part of a digest and the input would give away a date of birth. */
const PERSONAL_RE = /(?:^|_)(?:e?_?mails?|recipients?|participants?|attendees?|guests?|invitees?|cc|bcc|phones?|mobile|fax|tel(?:ephone)?|(?:first|last|full|given|family|middle|user|display|customer|contact|patient|account_holder)_?names?|name|surname|birth_?(?:date|day|place)?|date_of_birth|dob|age|gender|sex|nationality|religion|ethnicity|diagnos[ie]s|salary|income|address(?:es)?(?:_?(?:line_?)?\d)?|street|city|town|zip(?:_code)?|post(?:al_)?code|postcode|iban|bic|passport(?:_number)?|tax_id|national_id|licen[cs]e_(?:number|plate)|ip(?:_address)?|latitude|longitude|lat|lng|lon)$/;
/** Names that can stand for an ID or for somebody's name. */
const PERSON_OR_ID_RE = /(?:^|_)(?:user|account|customer|contact|key)s?$/;

/** Another ID is another record. Another amount, date or choice can be a second right answer. */
const isId = (path: string): boolean => isIdField(nameOf(path).replace(/((?:^|_)(?:id|key|ref|uuid|number|slug))s$/, "$1"));

function isPersonal(name: string, value: unknown): boolean {
  if (typeof value !== "string") return false;
  return detectSecretOrPiiKinds(value).length > 0 || /^\s*(?:\+|00|\()\s*\d[\d\s().\/-]{6,}$/.test(value) || (PERSON_OR_ID_RE.test(name) && !/\d/.test(value));
}

/** In place of a digest: the recording left the value out. */
const HIDDEN = "hidden";
/** In place of a digest: nothing in the good run shows where the value came from, so another run may have another one. */
const FREE = "*";
/** In place of a digest: the call didn't have the argument. */
const NOT_SENT = "-";
/** In place of a digest: false. Leaving the argument out means the same, and true doesn't. */
const NO = "no";
/** The name of the arguments as a whole, for a tool that takes a text, or a key that isn't the name of a field. */
const ROOT = "$";

/** The cell of one argument in a saved call. */
const cellOf = ({ compared }: CaseValues, call: string, name: string): string => call.split(" ")[compared.indexOf(name)] ?? NOT_SENT;

const nameOf = (path: string): string => path.replace(/\[\*\]/g, "").split(".").at(-1)!.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
/** Leaving an argument out and sending nothing mean the same. */
const isNothing = (value: unknown): boolean => value === null || value === undefined || (typeof value === "string" && !value.trim()) ||
  (Array.isArray(value) ? value.length === 0 : isObject(value) && Object.values(value).every(isNothing));

/** Some tools take a list or an object as a text. */
function unpacked(value: unknown): unknown {
  if (typeof value !== "string" || !/^\s*[[{]/.test(value)) return value;
  try {
    const data: unknown = JSON.parse(value);
    return exceedsNestingDepth(data) ? value : data;
  } catch { return value; }
}

type Leaf = { path: string; value: unknown };
/** Whether a key inside an argument is the name of a field. Any other key can be somebody's name, so it only counts as a value. */
type IsField = (path: string) => boolean;

/** The values in one item, sorted by path. A list inside has its rows in a fixed order, because the order says nothing. */
function leavesOf(value: unknown, path: string, isField: IsField, skip: (path: string) => boolean, depth = 0): Leaf[] {
  const data = unpacked(value);
  if (isNothing(data) || skip(path || ROOT)) return [];
  if (depth >= MAX_PATH_DEPTH || typeof data !== "object") return [{ path: path || ROOT, value: data }];
  if (Array.isArray(data)) {
    const rows = data.slice(0, MAX_ARRAY_ITEMS).map(item => leavesOf(item, `${path}[*]`, isField, skip, depth + 1));
    return rows.sort(byContent).flat();
  }
  const object = data as Record<string, unknown>;
  const names = Object.keys(object).sort();
  const at = (name: string) => path ? `${path}.${name}` : name;
  // Two lists of one length belong together, as in {"item_ids": [1, 2], "new_item_ids": [8, 9]}.
  const lists = names.filter(name => { const list = unpacked(object[name]); return Array.isArray(list) && list.length > 1 && !list.some(item => item && typeof item === "object") && isField(at(name)) && !skip(at(name)); });
  const beside = lists.filter(name => (unpacked(object[name]) as unknown[]).length === (unpacked(object[lists[0]!]) as unknown[]).length);
  const paired = beside.length > 1 ? beside : [];
  const rows = !paired.length ? [] : (unpacked(object[paired[0]!]) as unknown[]).slice(0, MAX_ARRAY_ITEMS)
    .map((_, i) => paired.map(name => ({ path: `${at(name)}[*]`, value: (unpacked(object[name]) as unknown[])[i] }))).sort(byContent).flat();
  return [...rows, ...names.filter(name => !paired.includes(name)).flatMap((name): Leaf[] => {
    if (isField(at(name))) return leavesOf(object[name], at(name), isField, skip, depth + 1);
    return isNothing(object[name]) || skip(at(name)) ? [] : [{ path: path || ROOT, value: [name, object[name]] }];
  })];
}
const formOf = (value: unknown): string => value && typeof value === "object" ? canonicalJson(value) : plainForm(value as string);
const contentOf = (row: Leaf[]): string => row.map(({ path, value }) => `${path}=${formOf(value)}`).join("\n");
const byContent = (a: Leaf[], b: Leaf[]): number => { const [x, y] = [contentOf(a), contentOf(b)]; return x < y ? -1 : x > y ? 1 : 0; };

function byPath(leaves: Leaf[]): Map<string, unknown[]> {
  const found = new Map<string, unknown[]>();
  for (const { path, value } of leaves) found.set(path, [...(found.get(path) ?? []), value]);
  return found;
}

function groupBy<T>(list: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of list) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

const words = (value: unknown): number => String(value).trim().split(/\s+/).length;

/** The values in a reply as they stand there. Nearly every copied value is one of them, and a set is much faster to ask. */
const plainValues = new WeakMap<object, Set<unknown>>();
function returned({ output }: NormalizedStep, value: unknown): boolean {
  if (!output || typeof output !== "object") return holdsValue(output, value);
  let values = plainValues.get(output);
  if (!values) {
    values = new Set();
    const rest: unknown[] = [output];
    while (rest.length) {
      const item = rest.pop();
      if (item && typeof item === "object") for (const inner of Object.values(item)) rest.push(inner);
      else values.add(item);
    }
    plainValues.set(output, values);
  }
  return values.has(value) || holdsValue(output, value);
}

/**
 * Whether a value is likely to be another one in the next good run: a time, a new key, or words of the agent's own. What
 * the run showed before the call was copied, so it stays the same.
 */
function mayDiffer(value: unknown, { call, run }: CaseCall): boolean {
  if (typeof value !== "string" && typeof value !== "number") return false;
  const text = String(value);
  const isLoose = /\s/.test(text.trim()) || isMoment(text) || (/\d/.test(text) && /\p{L}/u.test(text)) || text.replace(/\D/g, "").length >= 10;
  if (!isLoose) return false;
  return !run.steps.some(step => step.stepIndex < call.stepIndex && !step.isError && returned(step, value)) &&
    !showsValue(run.rootInput, value) && !isShownToModel(run, value);
}

/** Whether the value is an ID that another tool made in this run, as a draft or an approval has. The next run gets a new one. */
function isMadeInRun(value: unknown, { call, run, contract }: CaseCall): boolean {
  if ((typeof value !== "string" && typeof value !== "number") || !/\d/.test(String(value))) return false;
  const makes = (step: NormalizedStep) => contract.hardInvariants.preparingSteps?.some(({ tool }) => tool === step.canonicalToolKey) || !isLookupName(step.canonicalToolKey, step.mcpServer);
  // A lookup that has the value settles it, so the other steps need no search.
  const earlier = run.steps.filter(step => step.stepIndex < call.stepIndex && !step.isError);
  if (!earlier.some(makes) || earlier.some(step => !makes(step) && returned(step, value))) return false;
  return earlier.some(step => makes(step) && returned(step, value)) && !showsValue(run.rootInput, value);
}

const idOf = ({ id, run }: CaseCall): string => canonicalJson([id, run.rootInput]);
const digest = (...parts: unknown[]): string => createHash("sha256").update(canonicalJson(parts)).digest("hex");
/** Finds the case again. The values are mixed with another digest, so this one doesn't help to try them out. */
const keyOf = (call: CaseCall): string => digest("case", idOf(call)).slice(0, 16);

const PLAIN_NAME_RE = /^[\p{L}\p{N}_$.:/@[\]*-]{1,200}$/u;
/** GitHub makes a link or a mention of these. No name that habaki saves has them. */
const isPlainName = (name: string): boolean => PLAIN_NAME_RE.test(name) && !/:\/\/|@|\bwww\./i.test(name);

interface Names {
  notCompared: string[];
  isField: IsField;
  /** Arguments with one text in every case, or with the choices of a list. Another text there isn't a chance. */
  choices: Set<string>;
}

function chooseNames(calls: CaseCall[], keep: readonly string[]): Names {
  const shape = new KeyShape();
  calls.forEach(({ call }, i) => shape.observe(String(i), Object.fromEntries(Object.entries(call.input ?? {}).map(([key, value]) => [key, unpacked(value)]))));
  const privacy = new ScanPrivacySession();
  const isField: IsField = path => {
    const segments = path.split(".").flatMap(part => part.endsWith("[*]") ? [part.slice(0, -3), "[*]"] : [part]);
    const name = segments.at(-1)!;
    return privacy.sanitizePathSegment(name) === name && (segments.length === 1 || isGenericFieldName(name) || shape.classify(segments).at(-1)!);
  };
  const choices = new Set<string>();
  const all = calls.map(call => byPath(leavesOf(call.call.input, "", isField, () => false)));
  const notCompared = [...new Set(all.flatMap(found => [...found.keys()]))].filter(path => {
    const name = nameOf(path);
    if (keep.includes(path) || SECRET_RE.test(name) || PERSONAL_RE.test(name) || MADE_UP_RE.test(name)) return true;
    const having = calls.flatMap((call, i) => all[i]!.has(path) ? [{ call, values: all[i]!.get(path)! }] : []);
    if (having.some(({ values }) => values.some(value => isPersonal(name, value) || detectSecretOrPiiKinds(value).length))) return true;
    const inHalf = (test: (value: unknown, call: CaseCall) => boolean) => having.filter(({ call, values }) => values.some(value => test(value, call))).length * 2 >= having.length;
    if (inHalf(isMadeInRun)) return true;
    // A few texts that come back again and again are the choices of a list, such as "ordered by mistake".
    const texts = having.map(({ values }) => values.map(formOf).join("\n"));
    const isChoice = new Set(texts).size > 1 && texts.length >= 2 * new Set(texts).size && having.every(({ values }) => values.every(value => words(value) <= 6));
    // The same in every case, such as the name of a team: it won't be another one in the next run.
    const isFixed = new Set(texts).size === 1 && new Set(having.map(({ call }) => idOf(call))).size >= 3 && !WRITTEN_RE.test(name);
    if (isChoice || isFixed) choices.add(path);
    else if (WRITTEN_RE.test(name) || inHalf(mayDiffer)) return true;
    // Good runs of one case that disagree show that the value is free.
    const byCase = groupBy(having, ({ call }) => idOf(call));
    const repeated = [...byCase.values()].filter(list => list.length > 1);
    const free = repeated.filter(list => new Set(list.map(({ values }) => values.map(formOf).sort().join("\n"))).size > 1).length;
    return free > 1 && free * 2 >= repeated.length;
  });
  return { notCompared: [...new Set([...notCompared, ...keep])].sort(), isField, choices };
}

/** The tool as a shared file may name it, and the same in every file. */
function sharedToolName(tool: string): string {
  return new ScanPrivacySession().sanitizeLabel(tool, "tool") === tool ? tool : `redacted_tool_${digest("tool", tool).slice(0, 8)}`;
}

/** Whether a path is one of these, or inside one. */
const isIn = (paths: readonly string[], path: string): boolean => paths.some(known => path === known || path.startsWith(`${known}.`) || path.startsWith(`${known}[`));

/**
 * What each case sent. With `like`, the values are listed as in that baseline, so that the two can be compared. `keep`
 * are arguments that a person has taken out of the comparison.
 */
export function describeCaseValues(calls: CaseCall[], like?: CaseValues[], keep: (tool: string) => readonly string[] = () => []): CaseValues[] {
  const result: CaseValues[] = [];
  for (const [tool, list] of [...groupBy(calls, ({ call }) => sharedToolName(call.canonicalToolKey))].sort(([a], [b]) => a < b ? -1 : 1)) {
    const known = like?.find(item => item.tool === tool);
    if (like && !known) continue;
    const { notCompared, isField, choices } = known ? withNamesOf(known) : chooseNames(list, keep(tool));
    const skip = (path: string) => isIn(notCompared, path) || (!!known && !isIn(known.compared, path) && !leadsTo(known.compared, path) && [SECRET_RE, PERSONAL_RE, MADE_UP_RE, WRITTEN_RE].some(re => re.test(nameOf(path))));
    const read = list.map(item => ({ item, found: byPath(leavesOf(item.call.input, "", isField, skip)) }));
    const names = [...new Set([...(known?.compared ?? []), ...read.flatMap(({ found }) => [...found.keys()])])].sort();
    const cases = new Map<string, CaseValues["cases"][number]>();
    for (const { item, found } of read) {
      const key = keyOf(item);
      const entry = cases.get(key) ?? { ...(nameFor(item.label, !!like) ?? {}), key, calls: [] };
      const secret = digest("values", idOf(item));
      const row = names.map(name => {
        const values = found.get(name);
        if (!values) return NOT_SENT;
        if (values.some(value => isRedacted(value))) return HIDDEN;
        // Only a good run says which values are free. A later run that shows another source for its value is no excuse.
        if (!known && !choices.has(name) && values.some(value => mayDiffer(value, item) || isMadeInRun(value, item))) return FREE;
        if (values.every(value => value === false)) return NO;
        return digest(secret, tool, name, values.map(formOf)).slice(0, isId(name) ? 4 : 2);
      }).join(" ");
      if (!entry.calls.includes(row)) entry.calls.push(row);
      cases.set(key, entry);
    }
    const sorted = [...cases.values()].map(entry => ({ ...entry, calls: entry.calls.sort() }))
      .sort((a, b) => (a.case ?? "~").localeCompare(b.case ?? "~", "en", { numeric: true }) || (a.key < b.key ? -1 : 1));
    result.push({ tool, compared: names, notCompared, cases: sorted });
  }
  return result;
}

/** A baseline only keeps real names. "Hidden case 2" is another case in the next file, so it only helps in a new result. */
function nameFor(label: string, isNewRun: boolean): { case: string } | undefined {
  if (!isPublicCaseLabel(label, true)) return undefined;
  if (label.startsWith("case:")) return { case: label.slice("case:".length) };
  return isNewRun ? { case: label } : undefined;
}

/** Whether one of these paths starts with this one. */
const leadsTo = (paths: readonly string[], path: string): boolean => paths.some(known => isIn([path], known));

/** The names in a baseline say which keys are fields, so a later run is read in the same way. */
function withNamesOf({ compared, notCompared }: CaseValues): Names {
  const privacy = new ScanPrivacySession();
  const known = [...compared, ...notCompared];
  return { notCompared, choices: new Set(), isField: path => leadsTo(known, path) || (!/[.[]/.test(path) && privacy.sanitizePathSegment(path) === path) };
}

export interface ChangedValues {
  /** As results may show it. Left out for a run without a case name. */
  case?: string;
  tool: string;
  /** Arguments with another value than in the good run that is closest. */
  arguments: string[];
  /** The recording left the values out, so nobody can tell whether they are the same. */
  hidden?: true;
}

export interface CaseValueComparison {
  /** Cases that sent another ID than every good run of the same case. */
  changed: ChangedValues[];
  /**
   * Cases that sent the same IDs and another amount, date or choice. On public agent runs that belonged to a correct run
   * more often than to a wrong one, so it's reported and fails only if somebody asks for it.
   */
  otherwise: ChangedValues[];
  /**
   * Cases that only sent an argument that the good run left out, or the other way round. That is a difference, but
   * agents do it in correct runs more often than in wrong ones, so it's reported and doesn't fail.
   */
  addedOrLeftOut: ChangedValues[];
}

export function compareCaseValues(before: CaseValues[], after: CaseValues[]): CaseValueComparison {
  const result: CaseValueComparison = { changed: [], otherwise: [], addedOrLeftOut: [] };
  for (const now of after) {
    const was = before.find(({ tool }) => tool === now.tool);
    if (!was) continue;
    const saved = new Map(was.cases.map(item => [item.key, item]));
    const names = [...new Set([...was.compared, ...now.compared])].filter(name => !isIn(was.notCompared, name) && !isIn(now.notCompared, name));
    for (const { key, case: label, calls } of now.cases) {
      const known = saved.get(key);
      if (!known || known.calls.length > MAX_ANSWERS) continue;
      const rows = calls.map(row => known.calls.map(good => {
        const differing = names.filter(name => {
          const [expected, sent] = [cellOf(was, good, name), cellOf(now, row, name)];
          if ([expected, sent].every(value => value === NO || value === NOT_SENT)) return false;
          return expected !== sent && expected !== HIDDEN && expected !== FREE && sent !== FREE;
        });
        const other = differing.filter(name => cellOf(was, good, name) !== NOT_SENT && cellOf(now, row, name) !== NOT_SENT);
        return { row, other, ids: other.filter(isId), optional: differing.filter(name => !other.includes(name)) };
      }).sort((a, b) => a.ids.length - b.ids.length || a.other.length - b.other.length || a.optional.length - b.optional.length)[0]!);
      // Both reports are files that somebody may have edited.
      const about = (list: string[]) => ({
        ...(label && isPublicCaseLabel(label) ? { case: label } : label && isPublicCaseLabel(`case:${label}`, true) ? { case: `case:${label}` } : {}), tool: isPlainName(now.tool) ? now.tool : "a tool",
        arguments: [...new Set(list.map(name => isPlainName(name) ? name : "another argument"))].sort(),
      });
      const wrong = rows.filter(({ other }) => other.length);
      if (wrong.length) {
        const hidden = wrong.every(({ row, other }) => other.every(name => cellOf(now, row, name) === HIDDEN));
        result[wrong.some(({ ids }) => ids.length) ? "changed" : "otherwise"].push({ ...about(wrong.flatMap(({ other }) => other)), ...(hidden ? { hidden: true as const } : {}) });
      }
      else if (rows.some(({ optional }) => optional.length)) result.addedOrLeftOut.push(about(rows.flatMap(({ optional }) => optional)));
    }
  }
  return result;
}

/** Adds the answers of an older baseline to a new one, for the cases that both have. */
export function withEarlierAnswers(next: CaseValues[], earlier: CaseValues[]): CaseValues[] {
  return next.map(now => {
    const was = earlier.find(({ tool }) => tool === now.tool);
    if (!was) return now;
    const saved = new Map(was.cases.map(item => [item.key, item]));
    const moved = (row: string) => now.compared.map(name => cellOf(was, row, name)).join(" ");
    return { ...now, cases: now.cases.map(item => {
      const rows = [...item.calls, ...(saved.get(item.key)?.calls ?? []).map(moved)];
      return { ...item, calls: [...new Set(rows)].sort() };
    }) };
  });
}
