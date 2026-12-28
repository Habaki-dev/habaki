import { isSameValue } from "./notation.js";
import { isRedacted } from "./redact.js";

/** Lower case and without accents. */
const plain = (value: unknown): string => String(value).normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

/** True when two lookups asked for the same thing and only wrote it differently, such as 42 and ORD-0042. */
export function isSameThing(a: unknown, b: unknown): boolean {
  if (mentions(a, b) || mentions(b, a)) return true;
  const [x, y] = [plain(a), plain(b)];
  if (/\p{N}/u.test(x) !== /\p{N}/u.test(y)) return false;
  return /\p{N}/u.test(x) ? isSameNumber(x, y) || isSamePhone(x, y) : hasSameWords(x, y);
}

/** One number with or without its letters, "#" and leading zeros. ORD-42 and INV-42 differ, and so do 42 and 42b. */
function isSameNumber(a: string, b: string): boolean {
  const [x, y] = [a, b].map(text => /^(\P{N}*)(\p{N}+)(\P{N}*)$/u.exec(text));
  if (!x || !y) return false;
  const letters = (text: string) => text.replace(/\P{L}/gu, "");
  const [before, otherBefore] = [letters(x[1]!), letters(y[1]!)];
  return x[2]!.replace(/^0+(?=.)/, "") === y[2]!.replace(/^0+(?=.)/, "") && letters(x[3]!) === letters(y[3]!) &&
    (before === otherBefore || !before || !otherBefore);
}

/** One phone number with or without its country code. The longer one has to start with "+" or "00". */
function isSamePhone(a: string, b: string): boolean {
  if (![a, b].every(text => /^\s*\+?[\d\s().\/-]+$/.test(text))) return false;
  const [short, long] = [a, b].map(text => ({ digits: text.replace(/\D/g, "").replace(/^0+/, ""), full: /^\s*(\+|00)/.test(text) }))
    .sort((x, y) => x.digits.length - y.digits.length);
  const extra = long!.digits.length - short!.digits.length;
  return short!.digits.length >= 7 && extra <= 3 && long!.full && (extra === 0 || !short!.full) && long!.digits.endsWith(short!.digits);
}

/** The same words in any order, with or without a few more. In a name with as many words, "A." can stand for "Ada". */
function hasSameWords(a: string, b: string): boolean {
  const words = (text: string): string[] => text.match(/\p{L}+/gu) ?? [];
  const [few, many] = words(a).length <= words(b).length ? [words(a), words(b)] : [words(b), words(a)];
  const initial = (x: string, y: string) => few.length === many.length && (x.length === 1 || y.length === 1) && x[0] === y[0];
  return few.length <= 40 && few.some(word => word.length >= 3 && many.includes(word)) &&
    few.every(word => many.some(other => word === other || initial(word, other)));
}

/** True when a text or an ID contains the value as a whole word, whatever its case, accents and separators. */
export function mentions(text: unknown, value: unknown): boolean {
  if (!isNameable(text) || !isNameable(value)) return false;
  const words = plain(value).match(/\p{L}+|\p{N}+/gu);
  return !!words && words.join("").length >= 3 && words.length <= 40 && lazyWords(words)(plain(text));
}

/** These words in this order, whole, with at most three signs or spaces between them. */
function wordsPattern(words: string[]): RegExp {
  const edge = (word: string, side: "<" | "") => `(?${side}!${/\p{N}/u.test(word) ? "\\p{N}" : "\\p{L}"})`;
  return new RegExp(edge(words[0]!, "<") + words.join("[^\\p{L}\\p{N}]{0,3}") + edge(words.at(-1)!, ""), "u");
}

export const isNameable = (value: unknown): boolean =>
  !isRedacted(value) && ((typeof value === "string" && value.trim() !== "") || (typeof value === "number" && Number.isFinite(value)));

/** The pattern is built only once a text has all of its words, because building one takes longer than most searches. */
function lazyWords(words: string[]): (text: string) => boolean {
  let pattern: RegExp | undefined;
  const isLong = words.join("").length > LONG;
  return text => words.every(word => text.includes(word)) && (isLong || (pattern ??= wordsPattern(words)).test(text));
}

/** A regular expression made from a longer value can be too large to build. */
const LONG = 1000;

/** A quick yes for a value that a text has letter for letter, with no letter or digit next to it. */
export function hasExactly(text: string, wanted: string): boolean {
  if (!wanted) return false;
  for (let at = text.indexOf(wanted); at >= 0; at = text.indexOf(wanted, at + 1)) {
    if (!/[\p{L}\p{N}]$/u.test(text.slice(Math.max(0, at - 2), at)) && !/^[\p{L}\p{N}]/u.test(text.slice(at + wanted.length, at + wanted.length + 2))) return true;
  }
  return false;
}

const TEXT_BEFORE = "(?:(?<![\\p{L}\\p{N}_])(?<![\\p{L}\\p{N}_][-.@+]+)(?<!\\p{Sc})|(?<=\\\\[nrt])|(?<=\\\\u00[0-9a-f]{2}))";
/** Signs that go on to the rest of a longer ID, and the dots or stars that stand for a rest that isn't shown. */
const TEXT_AFTER = "(?![\\p{L}\\p{N}_]|[-.@+~]+[\\p{L}\\p{N}_]|\\s?\\[?(?:…|\\.{2})|\\*{3}|=(?:[=\\s\"']|$))";
/** In a link, "/" and "#" end an ID. Elsewhere they are a part of it, as in acme/repo#12, and so is a colon before a digit. */
const NOT_IN_LINK = "(?:(?<=[/=]ID)|(?![/#][\\p{L}\\p{N}]|:\\p{N}))";

/**
 * Whether an ID stands in a text letter for letter and on its own, as in "msg_7 · open" or {"id": "msg_7"}. It isn't
 * there when it is only a part of a longer one: msg_7 isn't in "msg_70", "msg_7-b", "msg_7.2", "msg_7/2" or "msg_7…".
 */
export function standsInText(text: unknown, value: unknown): boolean {
  if (typeof text !== "string" || !isNameable(value)) return false;
  const wanted = String(value);
  if (!text.includes(wanted)) return false;
  if (wanted.length > LONG) return hasExactly(text, wanted);
  const id = wanted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(TEXT_BEFORE + id + TEXT_AFTER + NOT_IN_LINK.replace("ID", () => id), "u").test(text);
}

/**
 * Whether a value is distinctive enough to look for in a text. A word, a date or a short number can stand there by
 * chance. A bare number needs a field that is named like an ID.
 */
export const isTextId = (value: unknown, isId: boolean): boolean => {
  const text = String(value);
  return isNameable(value) && text.length >= 4 && !/\s/.test(text) && /\p{N}/u.test(text) && !DATE_RE.test(text) && (isId || !Number.isFinite(Number(text)));
};

/** True when the data holds this value itself: as a field, a key, or whole words in a text such as "/employees/emp-2230". */
export function holdsValue(data: unknown, value: unknown): boolean {
  if (!isNameable(value)) return false;
  const words = plain(value).match(/\p{L}+|\p{N}+/gu);
  const hasWords = words && words.length <= 40 ? lazyWords(words) : undefined;
  return anyLeaf(data, leaf => isSameValue(leaf, value) || (typeof leaf === "string" && !!hasWords?.(plain(leaf))));
}

/**
 * True when the data shows this value somewhere: in a field, as a key, or in the middle of a sentence. It is generous
 * on purpose. A value written another way, such as "order 42" for ORD-0042, counts, because the reader is an agent
 * that may have rewritten it.
 */
export function showsValue(data: unknown, value: unknown): boolean {
  if (!isNameable(value)) return false;
  const wanted = plain(value);
  const words = wanted.match(/\p{L}+|\p{N}+/gu);
  if (!words) return anyLeaf(data, leaf => isSameValue(leaf, value));
  // The last number of an ID, such as 42 in ORD-0042 and in INV-2026-0042.
  const numbered = wanted.length > LONG ? null : /^(\P{N}*)0*(\p{N}{2,})$/u.exec(wanted) ?? /^(\p{L}\P{N}*)\p{N}.*[^\p{L}\p{N}]0*(\p{N}{2,})$/u.exec(wanted);
  const letters = numbered?.[1]!.replace(/\P{L}/gu, "");
  // Bare digits, or digits with letters right in front of them, as in "order 42", "#42" and "ord-0042".
  let numberPattern: RegExp | undefined;
  const hasNumber = (text: string): boolean => {
    if (!numbered || !text.includes(numbered[2]!)) return false;
    numberPattern ??= new RegExp(`(?<!\\p{N})(\\p{L}+)[-_]?0*${numbered[2]}(?![\\p{L}\\p{N}])|(?<![\\p{L}\\p{N}]|\\p{L}[-_]|\\p{N}[.,])0*${numbered[2]}(?![\\p{L}\\p{N}]|[.,]\\p{N})`, "gu");
    return [...text.matchAll(numberPattern)].some(m => !m[1] || !letters || m[1] === letters);
  };
  const digits = /^\+?[\d\s().\/-]{10,}$/.test(wanted) ? wanted.replace(/\D/g, "") : "";
  // A phrase such as "Paris, France" for "Paris". An address or a number has to be there in full.
  const phrase = !/[\p{N}@]/u.test(wanted) && /\s/.test(wanted) ? words.filter(word => word.length >= 4) : [];
  // "two glass jars" for glass-jar. Names of things change their form and order in a sentence.
  let namePatterns: RegExp[] | undefined;
  const hasNames = (text: string): boolean => !/[\p{N}@]/u.test(wanted) && words.length > 1 && words.length <= 40 && wanted.length <= LONG &&
    words.every(word => text.includes(word)) &&
    (namePatterns ??= words.map(word => new RegExp(`(?<!\\p{L})${word}(?:e?s)?(?!\\p{L})`, "u"))).every(pattern => pattern.test(text));
  const phrases = [...(words.length <= 40 ? [words] : []), ...phrase.map(word => [word])].map(lazyWords);
  return anyLeaf(data, leaf => {
    if (isSameValue(leaf, value)) return true;
    if (typeof leaf !== "string" && typeof leaf !== "number") return false;
    const text = plain(leaf);
    return hasExactly(text, wanted) || phrases.some(has => has(text)) || hasNames(text) || (words.length > 40 && text.includes(wanted)) || hasNumber(text) ||
      // The last nine digits are the same with and without a country code.
      (digits.length >= 10 && text.replace(/[\s().\/-]/g, "").includes(digits.slice(-9)));
  });
}

const DATE_RE = /^\s*(?:\d{4}-\d{1,2}(?:-\d{1,2})?(?:[T ]\d{1,2}:\d{2}.*)?|\d{1,2}[/.]\d{1,2}[/.]\d{2,4}|\d{1,2}:\d{2}(?::\d{2})?(?:\s*[ap]m)?)\s*$/i;

/**
 * True for a value that an agent often works out from other words: a date or time ("tomorrow"), or a plain name
 * ("NYC" for New York). An ID, an address or an account name has to be copied, so its source can be asked for.
 */
export const isWorkedOut = (value: unknown, isId: boolean): boolean =>
  DATE_RE.test(String(value)) || (!isId && !/[\p{N}@]/u.test(String(value)));

/** Whether any value or key in the data passes the test, however deep it is. */
export function anyLeaf(data: unknown, test: (leaf: unknown) => boolean): boolean {
  const open: unknown[] = [data];
  while (open.length) {
    const next = open.pop();
    if (next === null || typeof next !== "object") {
      if (test(next)) return true;
    } else if (Array.isArray(next)) {
      for (const child of next) open.push(child);
    } else {
      for (const [key, child] of Object.entries(next)) {
        if (test(key)) return true;
        open.push(child);
      }
    }
  }
  return false;
}
