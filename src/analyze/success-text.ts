import { detectSecretOrPiiKinds } from "./secrets.js";

/**
 * The words that a tool's plain-text reply uses when it worked, such as `Ticket # assigned to *`.
 *
 * - `#` is a number, an ID, an address or a link. An ordinary word never fits, so "Ticket not assigned" fails. Zero
 *   doesn't fit either, so "0 rows updated" fails. `#0` is the same with zero allowed, as in "# rows updated, #0 errors".
 * - `*` is one word, or the part of a word that changes, as in `PO-*`. Two or more in a row are one to six words, for
 *   names and titles.
 * - A last word `...` is anything that follows, or nothing.
 *
 * The rest must be the same, so a reply that says something else never counts as success. That is safer than looking
 * for words that mean failure, because no list of those is complete.
 */
export const SUCCESS_TEXT_MAX = 200;
const MAX_WORDS = 24;
const MAX_GAP = 6;
const OPEN_END = "...";

/** Chinese, Japanese and Thai don't put spaces between words, so a number or an ID ends the text before it. */
const NO_SPACES = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Thai}\\p{Script=Lao}\\p{Script=Khmer}ー、。";
const UNSPACED_EDGE_RE = new RegExp(`(?<=[${NO_SPACES}])(?=[A-Za-z0-9#*])|(?<=[A-Za-z0-9#*])(?=[${NO_SPACES}])`, "gu");

const words = (text: string) => text.replace(UNSPACED_EDGE_RE, " ").trim().split(/\s+/).filter(Boolean);
/** A plain word with punctuation around it. IDs, amounts, addresses and links never match, so they stay out of the rule. */
const PLAIN_WORD_RE = /^[^\p{L}\p{N}\p{M}*@/\\]*\p{L}[\p{L}\p{M}]*(?:['’-]\p{L}[\p{L}\p{M}]*)*[^\p{L}\p{N}*@/\\]*$/u;
const PUNCTUATION_RE = /^[^\p{L}\p{N}*]+$/u;
/** A digit, a capital inside a word, or a sign that addresses, links and paths have. */
const ID_RE = /\p{N}|\p{Ll}\p{Lu}|[@/\\]/u;
/** Zero, also as an amount: 0, $0.00 or 0%. */
const ZERO_RE = /^[^\p{L}\p{N}]*0+(?:[.,]0+)*[^\p{L}\p{N}]*$/u;
/** Only a safety net for `*`. A list of words that mean failure is never complete, which is why `#` exists. */
const NO_VALUE_RE = /^(?:not|cannot|never|no|none|nobody|nothing|null|undefined|nan|n\/a|error|failed|failure|rejected|declined|denied|.*n['’]t)$/i;
const CLAUSE_END_RE = /[.!;。！][)"'”’]*$/u;
const letters = (word: string) => word.replace(/[^\p{L}]/gu, "").length;
const bare = (word: string) => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase();

/** Months, days and AM or PM change without saying anything about the result. */
const CALENDAR = (() => {
  const found = new Set("jan feb mar apr jun jul aug sep sept oct nov dec mon tue tues wed thu thur thurs fri sat sun am pm today tonight tomorrow".split(" "));
  for (const locale of ["en", "de", "fr", "es", "it", "pt", "nl"]) {
    const month = new Intl.DateTimeFormat(locale, { month: "long", timeZone: "UTC" });
    const day = new Intl.DateTimeFormat(locale, { weekday: "long", timeZone: "UTC" });
    for (let i = 0; i < 12; i++) found.add(bare(month.format(Date.UTC(2024, i, 1))));
    for (let i = 1; i <= 7; i++) found.add(bare(day.format(Date.UTC(2024, 0, i))));
  }
  return found;
})();
const isCalendar = (word: string) => CALENDAR.has(bare(word)) || /^[^\p{L}]*[ap]\.m\.[^\p{L}]*$/iu.test(word);

/** "1 unit" and "10 units" say the same. */
const singular = (word: string) => word.replace(/(?<=\p{L}{2})s(?=[^\p{L}\p{N}]*$)/iu, "");

interface Part { wild?: "#" | "*"; before: string; after: string; zero?: true }

function parsePart(word: string): Part {
  // Next to a star, # is only the sign, as in `#*`.
  const sign = word.includes("*") ? "*" : word.split("#").length === 2 ? "#" : undefined;
  if (!sign) return { before: word, after: "" };
  const at = word.indexOf(sign);
  if (sign === "#" && /^0(?!\p{N})/u.test(word.slice(at + 1))) return { wild: sign, before: word.slice(0, at), after: word.slice(at + 2), zero: true };
  return { wild: sign, before: word.slice(0, at), after: word.slice(at + 1) };
}

const isStar = (part: Part | undefined) => part?.wild === "*" && !/[\p{L}\p{N}#]/u.test(part.before + part.after);

/** The part of the text that a wildcard stands for, or undefined when the text around it differs. */
function wildValue({ before, after }: Part, text: string): string | undefined {
  return text.length > before.length + after.length && text.startsWith(before) && text.endsWith(after)
    ? text.slice(before.length, text.length - after.length) : undefined;
}

function partFits(part: Part, word: string, afterNumber: boolean): boolean {
  if (!part.wild) return part.before === word || (afterNumber && singular(part.before) === singular(word));
  if (part.wild === "#" && `${part.before}#${part.after}` === word) return true;
  const value = wildValue(part, word);
  return value !== undefined && !NO_VALUE_RE.test(value) && (part.wild === "*" || (ID_RE.test(value) && (part.zero || !ZERO_RE.test(value))));
}

/** Markdown stars in a reply are only formatting, and * has its own meaning in a pattern. */
const replyWords = (text: string) => words(text.replaceAll("*", ""));

export function matchesSuccessText(pattern: string, text: string): boolean {
  const parts = words(pattern).map(parsePart);
  const actual = replyWords(text);
  const open = parts.at(-1)?.before === OPEN_END;
  if (open) parts.pop();
  const failed = new Set<number>();
  const from = (p: number, w: number): boolean => {
    if (p === parts.length) return open || w === actual.length;
    if (w >= actual.length) return false;
    const key = p * (actual.length + 1) + w;
    if (failed.has(key)) return false;
    let end = p;
    while (isStar(parts[end])) end++;
    let fits = false;
    if (end - p >= 2) {
      const gap = { before: parts[p]!.before, after: parts[end - 1]!.after };
      // A title in quotes can hold any word, such as "Printer not working".
      const quoted = /["'“‘«`]/.test(gap.before) && /["'”’»`]/.test(gap.after);
      for (let size = 1; size <= Math.max(MAX_GAP, end - p) && w + size <= actual.length && !fits; size++) {
        const inside = actual.slice(w, w + size);
        const value = wildValue(gap, inside.join(" "));
        fits = value !== undefined && (quoted || !value.split(" ").some(word => NO_VALUE_RE.test(bare(word)))) && from(end, w + size);
      }
    } else {
      fits = partFits(parts[p]!, actual[w]!, parts[p - 1]?.wild === "#") && from(p + 1, w + 1);
    }
    if (!fits) failed.add(key);
    return fits;
  };
  return from(0, 0);
}

/** Why a pattern can't be used, or undefined when it can. The sentence never repeats the pattern. */
export function successTextProblem(pattern: string): string | undefined {
  const parts = pattern.trim().split(/\s+/).filter(Boolean);
  if (!parts.length || pattern !== parts.join(" ") || pattern.length > SUCCESS_TEXT_MAX || /\p{C}/u.test(pattern)) {
    return `Use one line of at most ${SUCCESS_TEXT_MAX} characters, with single spaces.`;
  }
  if (words(pattern).some(word => word.split("*").length > 2)) return "Use * at most once in each word.";
  if (parts.slice(0, -1).includes(OPEN_END)) return "Use ... only at the end.";
  if (!parts.some(word => letters(word) >= 2)) return "Include at least one word that a good reply always has.";
  if (detectSecretOrPiiKinds(pattern).length) return "Leave out names, addresses and keys. Put * or # in their place.";
  return undefined;
}

/** The start of a word that never changes and says nothing private: `#`, `(`, `PO-` or `sup_`. */
function sharedStart(values: string[]): string {
  let shared = values[0]!;
  for (const value of values) while (!value.startsWith(shared)) shared = shared.slice(0, -1);
  return /^[^\p{L}\p{N}*]*(?:\p{L}{1,12}[_-])?/u.exec(shared)![0];
}

function sharedEnd(values: string[]): string {
  let shared = values[0]!;
  for (const value of values) while (!value.endsWith(shared)) shared = shared.slice(1);
  return /[^\p{L}\p{N}*]*$/u.exec(shared)![0];
}

function wildcard(values: string[], sign: "#" | "#0" | "*"): string {
  const start = sharedStart(values);
  const end = sharedEnd(values.map(value => value.slice(start.length)));
  if (values.some(value => value.length <= start.length + end.length)) return sign;
  // `PO-*` and `#*` already say what comes first.
  return `${start}${/[\p{L}#]/u.test(start) || end.includes("#") ? "*" : sign}${end}`;
}

const isFixed = (word: string) => PLAIN_WORD_RE.test(word) && !parsePart(word).wild;

/** The words of a pattern that never change, in lower case and without punctuation. */
export const fixedWords = (pattern: string): string[] => words(pattern).filter(isFixed).map(bare);

/**
 * What one word of the reply has to look like, or undefined when it may carry the result. "placed" and "accepted" in
 * the same place mean that "rejected" could be there as well. A word that the run already had, such as a name, can't.
 */
function learnWord(values: string[], previous: string | undefined, isKnown: (value: string, run: number) => boolean): string | undefined {
  const first = values[0]!;
  const same = values.every(value => value === first);
  if (values.every(isCalendar)) return wildcard(values, "*");
  if (same && (PUNCTUATION_RE.test(first) || PLAIN_WORD_RE.test(first)) && !detectSecretOrPiiKinds(first).length) return first;
  if (values.every(value => ID_RE.test(value) && !NO_VALUE_RE.test(bare(value)))) return wildcard(values, values.some(value => ZERO_RE.test(value)) ? "#0" : "#");
  if (previous && parsePart(previous).wild === "#" && values.every(value => PLAIN_WORD_RE.test(value) && singular(value) === singular(first))) {
    return values.reduce((a, b) => b.length > a.length ? b : a);
  }
  return same || values.every(isKnown) ? wildcard(values, "*") : undefined;
}

/**
 * The wording that every good reply shares, or undefined when they share too little to tell a success by.
 * `known` has, for each reply, the text that the run had before it: the request, what lookups returned and the input.
 */
export function learnSuccessText(replies: string[], known: string[] = []): string | undefined {
  const split = replies.map(replyWords);
  const shortest = Math.min(...split.map(reply => reply.length));
  if (!split.length || !shortest) return undefined;
  const knownWords = known.map(text => new Set(text.toLowerCase().split(/[^\p{L}\p{N}\p{M}'’-]+/u)));
  const isKnown = (value: string, run: number) => !bare(value) || Boolean(knownWords[run]?.has(bare(value)));
  const fixedIn = (list: string[]) => list.filter(isFixed).length;
  const finish = (learned: string[]) => {
    // "Order 1 placed" and "Order 2 accepted" share only "Order". A rejection would fit that too.
    if (learned.some(word => isStar(parsePart(word)) || word === OPEN_END) && fixedIn(learned) < 2) return undefined;
    const pattern = learned.join(" ");
    return !successTextProblem(pattern) && replies.every(reply => matchesSuccessText(pattern, reply)) ? pattern : undefined;
  };

  const learned: string[] = [];
  let size = 0;
  while (learned.length < shortest) {
    const at = learned.length;
    const word = learnWord(split.map(reply => reply[at]!), learned.at(-1), isKnown);
    if (word === undefined) break;
    size += word.length + 1;
    if (at === MAX_WORDS || size > SUCCESS_TEXT_MAX - OPEN_END.length) {
      while (learned.length && !isFixed(learned.at(-1)!)) learned.pop();
      return finish([...learned, OPEN_END]);
    }
    learned.push(word);
  }
  if (split.every(reply => reply.length === learned.length)) return finish(learned);

  // Names and titles have different lengths. Find where the replies agree again.
  const start = [...learned];
  while (start.length && isStar(parsePart(start.at(-1)!))) start.pop();
  const end: string[] = [];
  while (start.length + end.length < shortest) {
    const word = learnWord(split.map(reply => reply.at(-1 - end.length)!), undefined, isKnown);
    if (word === undefined) break;
    end.unshift(word);
  }
  while (end.length && !isFixed(end[0]!)) end.shift();
  const middle = split.map(reply => reply.slice(start.length, reply.length - end.length));
  if (middle.every((part, run) => part.length && part.every(word => isKnown(word, run)))) {
    // A name at the end has few words. A title can have many, and any of them can be "not".
    const isName = middle.every(part => part.length <= 3);
    if (!end.length) return (isName ? finish([...start, "*", "*"]) : undefined) ?? finish([...start, OPEN_END]);
    const before = sharedStart(middle.map(part => part[0]!)).replace(/[\p{L}#].*/u, "");
    const after = sharedEnd(middle.map(part => part.at(-1)!)).replaceAll("#", "");
    if (middle.every(part => part.length <= MAX_GAP)) return finish([...start, `${before}*`, `*${after}`, ...end]);
  }

  // Keep the first part if it is a whole reply in one run, or ends a sentence.
  while (learned.length && !(isFixed(learned.at(-1)!) && (CLAUSE_END_RE.test(learned.at(-1)!) || split.some(reply => reply.length === learned.length)))) learned.pop();
  return learned.length ? finish([...learned, OPEN_END]) : undefined;
}
