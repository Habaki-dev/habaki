import { CASE_PHRASES, CASE_WORDS } from "./case-words.js";
import { detectSecretOrPiiKinds } from "./secrets.js";
import { printable } from "../safe-text.js";

/**
 * What a test case is called in results.
 *
 * Results are posted on pull requests, and a case name can hold a customer's name, email address or number. So a name is
 * shown only when it is made of everyday test words and short numbers. Any other name becomes "Hidden case 2": the second
 * hidden name in alphabetical order. That is the same in every run of the same cases, whichever started first, and it
 * gives nothing away. A hash would, because anyone who guesses a customer's name could compute it and compare.
 */

/** Longer names are cut. */
const MAX_LABEL = 100;
/** `t1` to `t999999`, which was once the only form that was kept. */
const ORDINAL_RE = /^t[1-9][0-9]{0,5}$/i;
const HIDDEN_RE = /^Hidden case [1-9][0-9]{0,5}$/;
const POSITION_RE = /^Case #[1-9][0-9]{0,5}$/;
/** After one of these, a number of three digits is as likely to be somebody's ID as a count. */
const RECORD_WORDS = new Set((
  "account booking buyer caller case client customer employee guest id invoice member order passenger patient person reservation seller student subscriber supplier tenant ticket user vendor"
).split(" "));
/** A single letter after one of these is a label, as in "variant b" or "customer c". Elsewhere it can be an initial, as in "j price". */
const LETTERED = new Set((
  "agent answer appendix arm attempt bucket candidate category class document email example experiment file flow grade group input item " +
  "message model option page part path payment phase plan product prompt question refund region release request response route run " +
  "sample scenario section segment set size stage step suite task team test tier tool type value variant variation version vitamin"
).split(" ").concat([...RECORD_WORDS]));
/** Surnames that look like a listed word with an ending. */
const SURNAMES = new Set("billings browning burns downing gates harding powers redding rushing wells".split(" "));

export interface CaseIdentity {
  /** Lower case, so `Gift-Card` and `gift-card` are one case. In memory only: it can be private. */
  id: string;
  /** As written in the trace, without `case:`. In memory only. */
  name: string;
}

/** The case a run belongs to: its one non-empty `case:` tag. */
export function caseOf(tags: readonly string[]): CaseIdentity | undefined {
  const cases = tags.map(tag => tag.trim()).filter(tag => /^case:/i.test(tag));
  if (cases.length !== 1) return undefined;
  const name = cases[0]!.slice("case:".length).trim();
  return name ? { id: `case:${name.toLowerCase()}`, name } : undefined;
}

/** Whether a word is listed, or a listed word with an everyday ending: refunds, expired, shipping. */
function isCaseWord(word: string): boolean {
  if (CASE_WORDS.has(word)) return true;
  if (SURNAMES.has(word)) return false;
  const known = (base: string) => base.length >= 3 && CASE_WORDS.has(base);
  if (/ies$/.test(word)) return known(`${word.slice(0, -3)}y`);
  if (/(?:s|x|z|ch|sh|o)es$/.test(word) && known(word.slice(0, -2))) return true;
  if (/[^s]s$/.test(word)) return known(word.slice(0, -1));
  const verb = /^(.{3,}?)(?:ed|ing)$/.exec(word)?.[1];
  return verb !== undefined && (known(verb) || known(`${verb}e`) || (/([bdfgklmnprt])\1$/.test(verb) && known(verb.slice(0, -1))) ||
    (/i$/.test(verb) && known(`${verb.slice(0, -1)}y`)));
}

/** Words and numbers, with camelCase and letters next to digits taken apart. */
function parts(name: string): string[] {
  return name
    .replace(/['\u2019]/g, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
    .replace(/([A-Za-z])(?=[0-9])/g, "$1 ").replace(/([0-9])(?=[A-Za-z])/g, "$1 ")
    .toLowerCase().split(/[^\p{L}\p{N}\p{M}]+/u).filter(Boolean);
}

/** Whether a single letter is a label or a word. Otherwise it can be somebody's initial beside a surname such as Price or Long. */
function isLabelLetter(list: string[], i: number): boolean {
  const letter = list[i]!;
  const before = list[i - 1];
  const after = list[i + 1];
  const isNumber = (part: string | undefined) => part !== undefined && /^[0-9]+$/.test(part);
  // t1, p0, step 3b, or a name that is only a letter
  if (list.length === 1 || isNumber(before) || isNumber(after)) return true;
  if (before && LETTERED.has(before)) return after === undefined || /[abcxyz]/.test(letter);
  // a refund twice, what if i cancel
  if (letter === "a" || letter === "i") return list.length > 2 && after !== undefined;
  // late order b, from a to b
  return after === undefined && list.length > 2;
}

/** Whether a name is only everyday test words and short numbers. Anything unknown counts as private. */
function readsAsOrdinary(name: string): boolean {
  if (ORDINAL_RE.test(name)) return true;
  // An address, a mention or a path to a file says more than its words do.
  if (/[@\\~$%]|:\/\/|\/\//.test(name)) return false;
  let list = parts(name);
  if (!list.length) return false;
  let text = ` ${list.join(" ")} `;
  for (const phrase of CASE_PHRASES) text = text.replaceAll(` ${phrase} `, " ");
  list = text.split(" ").filter(Boolean);
  let digits = 0;
  let letters = 0;
  for (const [i, part] of list.entries()) {
    if (/^[0-9]+$/.test(part)) digits += part.length;
    else if (/^[a-z]$/.test(part)) {
      if (!isLabelLetter(list, i)) return false;
      letters += part === "a" ? 0 : 1;
    }
    // 3rd, 10k, 5min
    else if (!isCaseWord(part) && !(digits && /^(?:st|nd|rd|th|kb|mb|gb|ms|min|px)$/.test(part))) return false;
  }
  // One letter is "variant b". Two can be somebody's initials.
  if (letters > 1) return false;
  return digits <= (letters || list.some(part => RECORD_WORDS.has(part) || RECORD_WORDS.has(part.replace(/s$/, ""))) ? 2 : 3);
}

/** What stays private even when the rule says that the names are safe to show. */
function alwaysHidden(name: string): boolean {
  return detectSecretOrPiiKinds(name).length > 0 || /@/.test(name) || (name.match(/\p{N}/gu)?.length ?? 0) > 6;
}

/** A name with nothing in it that Markdown, HTML, a terminal or a chat could act on, in any place it is printed. */
function plainName(name: string): string {
  const text = printable(name).replace(/['\u2019]/g, "").replace(/[^\p{L}\p{N}\p{M} _.:/[\]-]+/gu, " ").replace(/\/{2,}/g, "/").replace(/ {2,}/g, " ").trim();
  // Cut between words, so what is left still reads as a name.
  return text.length > MAX_LABEL ? `${text.slice(0, MAX_LABEL - 3).replace(/[^ _.:/[\]-]+$/, "")}...` : text;
}

/** The name as results may show it, or undefined when it could be private. `showAll` is the rule's `showCaseNames`. */
export function publicCaseName(name: string, showAll = false): string | undefined {
  if (!(showAll ? !alwaysHidden(name) : readsAsOrdinary(name) && !alwaysHidden(name))) return undefined;
  if (ORDINAL_RE.test(name)) return name.toLowerCase();
  return plainName(name) || undefined;
}

export interface CaseLabels {
  /** One per run, in the order given: `case:gift-card`, `Hidden case 2`, or `Case #4` for a run without a case tag. */
  labels: string[];
  /** The real name behind each `Hidden case N`. In memory only, for a terminal. */
  hidden: Map<string, string>;
}

/** Names every run of one file. All runs are needed, because a hidden name is numbered among the others. */
export function labelCases(runs: ReadonlyArray<{ tags: readonly string[] }>, showAll = false): CaseLabels {
  const cases = runs.map(run => caseOf(run.tags));
  const shown = new Map<string, string>();
  const private_ = new Map<string, string>();
  for (const item of cases) {
    if (!item || shown.has(item.id) || private_.has(item.id)) continue;
    const name = publicCaseName(item.name, showAll);
    if (name) shown.set(item.id, `case:${name}`);
    else private_.set(item.id, item.name);
  }
  const hidden = new Map<string, string>();
  // Code point order, because alphabetical order in the machine's language could differ between a laptop and CI.
  [...private_.keys()].sort((a, b) => (a < b ? -1 : 1)).forEach((id, i) => {
    const label = `Hidden case ${i + 1}`;
    hidden.set(label, private_.get(id)!);
    shown.set(id, label);
  });
  return { labels: cases.map((item, i) => (item && shown.get(item.id)) ?? `Case #${i + 1}`), hidden };
}

export const isHiddenCaseLabel = (label: string): boolean => HIDDEN_RE.test(label);

/** Checks a label again where it leaves habaki, so a report that somebody edited can't publish more than habaki would. */
export function isPublicCaseLabel(label: string, showAll = false): boolean {
  if (HIDDEN_RE.test(label) || POSITION_RE.test(label)) return true;
  if (!label.startsWith("case:")) return false;
  const name = label.slice("case:".length);
  return publicCaseName(name, showAll) === name;
}

const ORDER = ["first", "second", "third"];
const nth = (n: number): string => ORDER[n - 1] ?? `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] ?? "th"}`;

export interface CaseLabelNotes {
  /** The names behind `Hidden case N`, only when a person's own terminal shows the output (`isPrivateTerminal`). */
  revealed?: Map<string, string>;
  /** Recorded coding-agent sessions can't carry a case tag, so there is nothing to advise. */
  fromSessions?: boolean;
  /** The rule already shows every name that it can, so advice to switch that on would lead nowhere. */
  showCaseNames?: boolean;
}

/** Longer lists are cut. */
const MAX_NAMES = 50;

export function listHiddenNames(names: ReadonlyMap<string, string>, describe: (label: string, name: string) => string): string {
  const some = [...names].slice(0, MAX_NAMES).map(([label, name]) => describe(label, printable(name).slice(0, MAX_LABEL)));
  return `${some.join(", ")}${names.size > some.length ? ` and ${names.size - some.length} more` : ""}`;
}

/** What a reader needs to find the run behind a label that isn't a name. Empty when every label is a name. */
export function explainCaseLabels(labels: Iterable<string>, { revealed, fromSessions, showCaseNames }: CaseLabelNotes = {}): string[] {
  const all = [...new Set(labels)];
  const hidden = all.filter(isHiddenCaseLabel);
  const untagged = all.find(label => POSITION_RE.test(label));
  const lines: string[] = [];
  // Also when no label is printed: the number may come from a CI run that failed where this one passed.
  if (revealed?.size) lines.push(`${listHiddenNames(revealed, (label, name) => `${label} is ${name}`)}. Only this terminal shows that.`);
  if (hidden.length) {
    if (!revealed?.size) {
      lines.push(`${hidden[0]} is the ${nth(Number(hidden[0]!.slice("Hidden case ".length)))} hidden name in alphabetical order. ` +
        "To see each name, check a recording of the same cases in your own terminal.");
    }
    lines.push(showCaseNames
      ? "A case name with an email address, a long number or a key stays hidden, even with showCaseNames. Rename the case to see it."
      : "habaki hides a case name that could be private, such as a person's name or a customer number. " +
        `If yours are safe to show, add "showCaseNames": true at the top of contract.json.`);
  }
  if (untagged && !fromSessions) {
    lines.push(`${untagged} has no case tag, so its number can change from run to run. Tag each run with its test case, such as case:late-order.`);
  }
  return lines;
}
