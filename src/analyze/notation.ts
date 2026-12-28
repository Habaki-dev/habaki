/**
 * One value can be written in several ways: "+44 7700 900123" and "+447700900123", 14:00Z and 15:00+01:00, 49.5 and
 * "49.50". An agent that rewrites a value isn't wrong. This file decides whether two values are the same one.
 *
 * "same" is only for notations that can't mean two things. "unclear" is for a pair that may be one value or two, such
 * as 14:00 with and without a time zone. It never counts as a match.
 */
import { isRedacted } from "./redact.js";

/** How the two values are written, in words that hold nothing from the values. */
export interface Notations { first: string; second: string }
export type Comparison = { result: "same" | "different" } | ({ result: "unclear" } & Notations);

const SAME: Comparison = { result: "same" };
const DIFFERENT: Comparison = { result: "different" };
const unclear = (first: string, second: string): Comparison => ({ result: "unclear", first, second });
/** For a pair of which one has a property and the other hasn't. */
const oneOf = (firstHas: boolean, having: string, lacking: string): Comparison => firstHas ? unclear(having, lacking) : unclear(lacking, having);

/** Longer texts are sentences or documents. Those only match when they are equal. */
const MAX_LENGTH = 120;

/** The words of the last two parts of a path: `$.order.unitPrice` gives order, unit and price. */
const wordsOf = (path: string | undefined): string[] =>
  (path ?? "").replace(/\[[^\]]*\]/g, "").split(".").slice(-2).join("_").replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

const NUMBER_WORD_RE = /^(?:amount|total|subtotal|price|fee|fees|cost|balance|tax|vat|discount|refund|payment|credit|debit|sum|budget|percent|percentage|quantity|qty|count|units|weight|hours|minutes|days)$/;
const ID_WORD_RE = /^(?:id|ids|key|ref|reference|uuid|token|number|no|code|slug|version|sku)$/;
const PHONE_WORD_RE = /^(?:phone|telephone|tel|mobile|cell|cellphone|msisdn|whatsapp|sms|fax)$/;
const CURRENCY_WORD_RE = /^(?:currency|ccy)$/;
/** Measures often have three decimals, so "1,250" can be one and a quarter there. */
const MEASURE_WORD_RE = /^(?:weight|percent|percentage|hours)$/;

type Fields = ReadonlyArray<string | undefined>;
const isNumberField = (fields: Fields): boolean => {
  const paths = fields.filter((field): field is string => !!field).map(wordsOf);
  return paths.some(words => words.some(word => NUMBER_WORD_RE.test(word))) && !paths.some(words => ID_WORD_RE.test(words.at(-1) ?? ""));
};
const isPhoneField = (fields: Fields): boolean => fields.some(field => wordsOf(field).some(word => PHONE_WORD_RE.test(word)));
const isCurrencyField = (fields: Fields): boolean => fields.some(field => wordsOf(field).some(word => CURRENCY_WORD_RE.test(word)));

// ---------------------------------------------------------------------------------------------------------------------
// Email addresses and UUIDs

const EMAIL_RE = /^(?:mailto:)?([^\s<>@,;"]+@[^\s<>@,;"]+\.[^\s<>@,;".]+)$/i;
/** "Ana Diaz <Ana@x.test>" and "ana@x.test" are one address. Mail servers don't tell capitals apart. */
const emailOf = (text: string): string | undefined => EMAIL_RE.exec(/^[^<>@]*<([^<>]+)>$/.exec(text)?.[1]?.trim() ?? text)?.[1]?.toLowerCase();

const UUID_RE = /^(?:urn:uuid:)?\{?([0-9a-f]{8}(-?)[0-9a-f]{4}\2[0-9a-f]{4}\2[0-9a-f]{4}\2[0-9a-f]{12})\}?$/i;
const uuidOf = (text: string): string | undefined => UUID_RE.exec(text)?.[1]?.replace(/-/g, "").toLowerCase();

// ---------------------------------------------------------------------------------------------------------------------
// Dates and times

interface Clock {
  /** Milliseconds since midnight. */
  ms: number;
  /** Minutes ahead of UTC, the name of a zone that isn't looked up, or undefined without a zone. */
  zone?: number | string;
}
interface Moment {
  /** Midnight UTC of the day, in milliseconds. Two entries when day and month can be swapped, the day first. */
  days?: number[];
  clock?: Clock;
}

const DAY = 86_400_000;
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

function dayOf(year: number, month: number, day: number): number | undefined {
  const ms = Date.UTC(year, month - 1, day);
  const back = new Date(ms);
  return year >= 1000 && back.getUTCMonth() === month - 1 && back.getUTCDate() === day ? ms : undefined;
}

function clockOf(text: string): Clock | undefined {
  const found = /^(\d{1,2})(?::(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?)?\s*([ap]\.?m\.?)?\s*(\S.*)?$/i.exec(text.trim());
  if (!found || (found[2] === undefined && !found[5])) return undefined;
  const [, h, min = "0", s = "0", fraction = "", half, rest] = found;
  let hour = Number(h);
  if (half ? hour < 1 || hour > 12 : hour > 23) return undefined;
  if (half) hour = (hour % 12) + (/^p/i.test(half) ? 12 : 0);
  if (Number(min) > 59 || Number(s) > 59) return undefined;
  const ms = ((hour * 60 + Number(min)) * 60 + Number(s)) * 1000 + Number(`0.${fraction || 0}`) * 1000;
  if (!rest) return { ms };
  if (/^(?:z|utc|gmt)$/i.test(rest)) return { ms, zone: 0 };
  const offset = /^(?:utc|gmt)?([+\-\u2212])(\d{1,2})(?::?(\d{2}))?(?:\[[^\]]+\])?$/i.exec(rest);
  if (offset && Number(offset[2]) <= 14 && Number(offset[3] ?? 0) <= 59) {
    return { ms, zone: (offset[1] === "+" ? 1 : -1) * (Number(offset[2]) * 60 + Number(offset[3] ?? 0)) };
  }
  // "CET", "[Europe/Berlin]" or "(Eastern Time)". What they mean depends on the day and the place.
  return /^[[(]?[a-z][a-z_/ ]{1,40}[\])]?$/i.test(rest) ? { ms, zone: rest.toLowerCase() } : undefined;
}

function momentOf(text: string): Moment | undefined {
  if (!/\d/.test(text)) return undefined;
  const make = (days: Array<number | undefined>, rest: string | undefined): Moment | undefined => {
    const valid = [...new Set(days.filter((day): day is number => day !== undefined))];
    if (!valid.length) return undefined;
    const time = rest?.trim();
    if (!time) return { days: valid };
    const clock = clockOf(time);
    return clock && { days: valid, clock };
  };
  const iso = /^(\d{4})([-/.])(\d{1,2})\2(\d{1,2})(?:(?:t|,?\s+)(\d.*))?$/i.exec(text);
  if (iso) return make([dayOf(+iso[1]!, +iso[3]!, +iso[4]!)], iso[5]);
  const compact = /^(\d{4})(\d{2})(\d{2})(?:t(\d{2}):?(\d{2}):?(\d{2})?(z|[+-]\d{2}:?\d{2})?)?$/i.exec(text);
  if (compact) return make([dayOf(+compact[1]!, +compact[2]!, +compact[3]!)], compact[4] && `${compact[4]}:${compact[5]}:${compact[6] ?? "00"}${compact[7] ?? ""}`);
  const short = /^(\d{1,2})([-/.])(\d{1,2})\2(\d{4})(?:,?\s+(?:at\s+)?(\d.*))?$/i.exec(text);
  if (short) {
    const dayFirst = dayOf(+short[4]!, +short[3]!, +short[1]!);
    // With dots the day always comes first.
    return make(short[2] === "." ? [dayFirst] : [dayFirst, dayOf(+short[4]!, +short[1]!, +short[3]!)], short[5]);
  }
  const words = text.replace(/^(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?,?\s+/i, "");
  const named = /^(?:(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?([a-z]{3,9})\.?|([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?),?\s+(\d{4})(?:,?\s+(?:at\s+)?(\d.*))?$/i.exec(words);
  if (named) {
    const name = (named[2] ?? named[3])!.toLowerCase();
    const month = MONTHS.findIndex(full => full === name || full.slice(0, 3) === name || (name === "sept" && full === "september"));
    return month < 0 ? undefined : make([dayOf(+named[5]!, month + 1, +(named[1] ?? named[4])!)], named[6]);
  }
  const clock = clockOf(text);
  return clock && { clock };
}

const WITH_ZONE = "a time with its time zone";
const NO_ZONE = "a time without a time zone that habaki can read";
const SWAPPABLE = "a date in which day and month can be swapped, such as 01/02/2027";

/** Whether two wall clocks can show one moment in two places. All zones differ by quarters of an hour. */
const mayBeZonesApart = (ms: number): boolean => ms % 900_000 === 0 && Math.abs(ms) <= 14 * 3_600_000;

function compareMoments(a: Moment, b: Moment): Comparison {
  const [x, y] = [a.clock, b.clock];
  if (!a.days || !b.days) {
    // The hour of an appointment and its full date and time.
    if (a.days || b.days) return x && y && x.ms === y.ms ? oneOf(!!a.days, "a date with a time", "only a time") : DIFFERENT;
    if (typeof x!.zone === "number" && typeof y!.zone === "number") {
      return (x!.ms - x!.zone * 60_000 - y!.ms + y!.zone * 60_000) % DAY === 0 ? SAME : DIFFERENT;
    }
    if (x!.ms !== y!.ms) return DIFFERENT;
    return x!.zone === y!.zone ? SAME : zones(x!, y!);
  }
  const swapped = a.days.length > 1 || b.days.length > 1;
  const best = (compare: (p: number, q: number) => Comparison): Comparison => {
    // Both have the short form, so they were most likely written in the same order.
    if (a.days!.length > 1 && b.days!.length > 1) {
      if (a.days!.every((day, i) => compare(day, b.days![i]!).result === "same")) return SAME;
    }
    const results = a.days!.flatMap(p => b.days!.map(q => compare(p, q)));
    if (!swapped) return results[0]!;
    const open = results.find(r => r.result !== "different");
    return !open ? DIFFERENT : open.result === "unclear" ? open
      : a.days!.length > 1 && b.days!.length > 1 ? unclear(SWAPPABLE, SWAPPABLE) : oneOf(a.days!.length > 1, SWAPPABLE, "a date in another form");
  };
  if (!x && !y) return best((p, q) => p === q ? SAME : DIFFERENT);
  if (!x || !y) {
    const clock = (x ?? y)!;
    return best((p, q) => {
      const [day, other] = x ? [q, p] : [p, q];
      if (day === other && clock.ms === 0 && clock.zone === undefined) return SAME;
      // The same day on the page, or somewhere on earth.
      return day === other || (typeof clock.zone === "number" && somewhereOn(day, other + clock.ms - clock.zone * 60_000))
        ? oneOf(!x, "a whole day", "a day with a time") : DIFFERENT;
    });
  }
  return best((p, q) => {
    const walls = p + x.ms - q - y.ms;
    if (typeof x.zone === "number" && typeof y.zone === "number") {
      const apart = walls - (x.zone - y.zone) * 60_000;
      return apart === 0 ? SAME : cutSeconds(x, y, apart);
    }
    if (x.zone === y.zone) return walls === 0 ? SAME : cutSeconds(x, y, walls);
    return mayBeZonesApart(walls) ? zones(x, y) : DIFFERENT;
  });
}

const zones = (x: Clock, y: Clock): Comparison => unclear(typeof x.zone === "number" ? WITH_ZONE : NO_ZONE, typeof y.zone === "number" ? WITH_ZONE : NO_ZONE);

/** Whether a moment falls on this day in any time zone. */
const somewhereOn = (day: number, instant: number): boolean => instant + 14 * 3_600_000 >= day && instant - 12 * 3_600_000 < day + DAY;

function cutSeconds(x: Clock, y: Clock, apart: number): Comparison {
  return Math.abs(apart) < 1000 && (x.ms % 1000 === 0) !== (y.ms % 1000 === 0)
    ? oneOf(x.ms % 1000 !== 0, "a time with fractions of a second", "a time without them") : DIFFERENT;
}

/** Seconds or milliseconds since 1970, next to a time that has a zone. */
function compareEpoch(text: string, other: Moment): Comparison | undefined {
  if (!/^\d{10}(?:\d{3})?$/.test(text) || other.days?.length !== 1 || typeof other.clock?.zone !== "number") return undefined;
  const instant = other.days[0]! + other.clock.ms - other.clock.zone * 60_000;
  return Number(text) * (text.length === 10 ? 1000 : 1) === instant ? SAME : DIFFERENT;
}

// ---------------------------------------------------------------------------------------------------------------------
// Phone numbers

interface Phone { digits: string; international: boolean }

function phoneOf(text: string): Phone | undefined {
  const number = text.replace(/^tel:/i, "").trim();
  if (!/^\+?[\d\s().\/-]+$/.test(number) || /^\d+[.]\d+$/.test(number)) return undefined;
  const plus = number.startsWith("+");
  const digits = (plus ? number.replace(/\(0\)/, "") : number).replace(/\D/g, "");
  const international = plus || digits.startsWith("00");
  const bare = international && !plus ? digits.slice(2) : digits;
  return bare.length >= 7 && bare.length <= 15 ? { digits: bare, international } : undefined;
}

const COUNTRY = "a phone number with + and its country code";
const NO_COUNTRY = "a phone number without + or a country code";

function comparePhones(a: Phone, b: Phone): Comparison {
  if (a.international && b.international) return a.digits === b.digits ? SAME : DIFFERENT;
  if (!a.international && !b.international && a.digits === b.digits) return SAME;
  const [long, short] = a.international || (!b.international && a.digits.length >= b.digits.length) ? [a, b] : [b, a];
  if (long.digits === short.digits) {
    // No country has numbers this long without the country code. A shorter one can be another country's own number.
    return short.digits.length >= 12 && !short.digits.startsWith("0") ? SAME : oneOf(long === a, COUNTRY, NO_COUNTRY);
  }
  const own = short.digits.replace(/^0/, "");
  const extra = long.digits.length - own.length;
  return own.length >= 6 && extra >= 1 && extra <= 3 && long.digits.endsWith(own) ? oneOf(long === a, COUNTRY, NO_COUNTRY) : DIFFERENT;
}

// ---------------------------------------------------------------------------------------------------------------------
// Currencies and numbers

const SIGNS: Record<string, string> = { "€": "EUR", "£": "GBP", "₹": "INR", "₩": "KRW", "₪": "ILS", "₺": "TRY", "₴": "UAH", "₫": "VND", "₦": "NGN", "₱": "PHP", "US$": "USD", "A$": "AUD", "AU$": "AUD", "C$": "CAD", "CA$": "CAD", "NZ$": "NZD", "HK$": "HKD", "S$": "SGD", "R$": "BRL" };
/** Signs that several currencies share. */
const SHARED_SIGNS: Record<string, RegExp> = { "$": /^(?:USD|AUD|CAD|NZD|SGD|HKD|MXN|ARS|CLP|COP|TWD)$/, "¥": /^(?:JPY|CNY)$/ };
const codes = new Set(Intl.supportedValuesOf("currency"));

function compareCurrencies(a: string, b: string): Comparison {
  const [x, y] = [a, b].map(text => SIGNS[text.toUpperCase()] ?? text.toUpperCase()) as [string, string];
  if (x === y) return SAME;
  const [sharedX, sharedY] = [SHARED_SIGNS[x], SHARED_SIGNS[y]];
  return sharedX?.test(y) || sharedY?.test(x) ? oneOf(!!sharedX, "a sign that several currencies share", "the code of one currency") : DIFFERENT;
}

interface Amount {
  /** In a fixed form without extra zeros. Two entries for "1.250", the usual reading first if there is one. */
  readings: string[];
  /** Whether the first reading is the usual one, as 1250 is for "1,250". */
  usual: boolean;
  currency?: string;
  /** Written with a sign such as $ or €, so it can only be an amount. */
  signed: boolean;
  padded: boolean;
}

const fixed = (whole: string, part = ""): string => {
  const [w, p] = [whole.replace(/^0+(?=\d)/, ""), part.replace(/0+$/, "")];
  return p ? `${w}.${p}` : w;
};

function readingsOf(body: string): string[] {
  const spaced = /^\d{1,3}(?:([ '\u2019\u00a0\u202f])\d{3})(?:\1\d{3})*(?:[.,]\d+)?$/.exec(body);
  if (spaced) {
    const [whole, part] = body.replace(/[ '\u2019\u00a0\u202f]/g, "").split(/[.,]/);
    return [fixed(whole!, part)];
  }
  const signs = body.match(/[.,]/g) ?? [];
  if (!/^\d+(?:[.,]\d+)*$/.test(body)) return [];
  if (!signs.length) return [fixed(body)];
  const last = signs.at(-1)!;
  const grouped = (text: string, sign: string) => text.split(sign).every((group, i) => i ? group.length === 3 : group.length <= 3);
  if (signs.length > 1) {
    const at = body.lastIndexOf(last);
    if (signs.every(sign => sign === last)) return grouped(body, last) ? [fixed(body.replace(/[.,]/g, ""))] : [];
    return !signs.slice(0, -1).includes(last) && grouped(body.slice(0, at), signs[0]!) ? [fixed(body.slice(0, at).replace(/[.,]/g, ""), body.slice(at + 1))] : [];
  }
  const [whole, part] = body.split(last) as [string, string];
  if (part.length !== 3 || !/^[1-9]\d{0,2}$/.test(whole)) return [fixed(whole, part)];
  return last === "," ? [fixed(whole + part), fixed(whole, part)] : [fixed(whole, part), fixed(whole + part)];
}

const MARK = "(?:[A-Za-z]{0,2}\\p{Sc}|[A-Za-z]{3})";
const AMOUNT_RE = new RegExp(`^([-\\u2212])?\\s*(${MARK})?\\s*([-\\u2212])?\\s*(\\d[\\d.,' \\u2019\\u00a0\\u202f]*?)\\s*(${MARK})?$`, "u");

function numberOf(value: string | number): Amount | undefined {
  if (typeof value === "number") {
    const text = String(Math.abs(value));
    if (!/^\d+(?:\.\d+)?$/.test(text)) return undefined;
    const [whole, part] = text.split(".");
    return { readings: [(value < 0 ? "-" : "") + fixed(whole!, part)], usual: true, signed: false, padded: false };
  }
  const found = AMOUNT_RE.exec(value);
  if (!found || (found[1] && found[3]) || (found[2] && found[5])) return undefined;
  const mark = (found[2] ?? found[5])?.toUpperCase();
  const isSign = mark !== undefined && /\p{Sc}/u.test(mark);
  if (mark && !isSign && !codes.has(mark)) return undefined;
  const readings = readingsOf(found[4]!);
  if (!readings.length) return undefined;
  const currency = mark && (SIGNS[mark] ?? mark);
  // Some currencies have three decimals, so 1,250 can be one and a quarter there.
  const usual = readings.length === 1 || (found[4]!.includes(",") && !/^(?:KWD|BHD|OMR|JOD|TND|IQD|LYD)$/.test(currency ?? ""));
  return {
    readings: readings.map(reading => (found[1] || found[3]) && reading !== "0" ? `-${reading}` : reading),
    usual, currency, signed: isSign, padded: /^0\d/.test(found[4]!),
  };
}

const TWO_READINGS = "a number that can be read in two ways, such as 1.250";

/**
 * The currencies that stand in a field of their own beside each of the two values, as in {"total": 120, "currency": "EUR"}.
 * A function, because they are needed only if one of the values is written with a currency.
 */
export type Beside = () => readonly [first: string | undefined, second: string | undefined];

/** Compares the currencies of two amounts. One that nothing names can't be compared, so it counts as the same. */
function compareCurrenciesOf(a: Amount, b: Amount, beside?: Beside): Comparison {
  if (a.currency && b.currency) return compareCurrencies(a.currency, b.currency);
  if (!a.currency && !b.currency) return SAME;
  const [first, second] = beside?.() ?? [];
  const [x, y] = [a.currency ?? first, b.currency ?? second];
  // "$100" fits a record in USD and one in CAD. The agent wrote the sign that the record's own currency has.
  return x && y && compareCurrencies(x, y).result === "different" ? DIFFERENT : SAME;
}

function compareNumbers(a: Amount, b: Amount, fields: Fields, beside?: Beside): Comparison | undefined {
  const isNumber = isNumberField(fields);
  const shared = a.readings.filter(reading => b.readings.includes(reading));
  if (!shared.length) return DIFFERENT;
  const currency = compareCurrenciesOf(a, b, beside);
  if (currency.result !== "same") return currency;
  if (a.padded !== b.padded) return oneOf(a.padded, "a number with zeros in front", "a number without them");
  // "1.10" can be a version, and "TOP 10" a list. Only a field for amounts, or a sign, says that it is a quantity.
  if (!isNumber && !a.signed && !b.signed && !(a.currency && b.currency)) return unclear("a number", "the same number in another form, such as 1.10 for 1.1");
  const isMeasure = fields.some(field => wordsOf(field).some(word => MEASURE_WORD_RE.test(word)));
  if (a.usual && b.usual && !isMeasure && a.readings[0] === b.readings[0]) return SAME;
  if (a.readings.length === 1 && b.readings.length === 1) return SAME;
  return a.readings.length > 1 && b.readings.length > 1 ? unclear(TWO_READINGS, TWO_READINGS) : oneOf(a.readings.length > 1, TWO_READINGS, "a number in another form");
}

// ---------------------------------------------------------------------------------------------------------------------
// IDs and names

/** Letters and digits in lower case, split where one follows the other. */
const partsOf = (text: string): string[] => text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().match(/\p{L}+|\p{N}+/gu) ?? [];

/** The one with letters in front, when that is the only difference: ORD-1042 and 1042, or a link that ends in the ID. */
function hasPrefix(long: string, short: string): boolean {
  const [l, s] = [long, short].map(text => text.toLowerCase()) as [string, string];
  if (!/\d/.test(s) || !l.endsWith(s) || l.length === s.length) return false;
  const front = l.slice(0, -s.length);
  return /^\p{L}{1,12}[-_:#.\s]*$/u.test(front) ? !/^\p{L}/u.test(s) || /[^\p{L}]$/u.test(front) : /[/:=]$/.test(front) && /^[a-z]+:/.test(front);
}

/**
 * A program that keeps numbers as JavaScript does writes 1187654321098765999 as 1187654321098766000. If one of two long
 * numbers may have been rounded like that, it can stand for the other one. Two IDs that end differently are two IDs.
 */
function compareLongNumbers(a: string | number, b: string | number): Comparison | undefined {
  const [x, y] = [a, b].map(value => typeof value === "number" ? value : /^-?\d{16,}$/.test(value.trim()) ? Number(value) : NaN) as [number, number];
  if (x !== y || !Number.isInteger(x) || Number.isSafeInteger(x)) return undefined;
  // JavaScript writes 1e+21 for a number that others write in full.
  if (typeof a !== typeof b && [a, b].some(value => typeof value === "string" && value.trim() === String(BigInt(x)))) return SAME;
  const [first, second] = [a, b].map(value => typeof value === "number" || [String(x), String(BigInt(x))].includes(value.trim())) as [boolean, boolean];
  return first || second ? oneOf(first, "a long number that looks rounded", "a number that differs only in the last digits") : DIFFERENT;
}

/** The hash of a commit or an image, and its first characters, as git and Docker accept them. */
function isShortHash(long: string, short: string): boolean {
  if (long.length < 40 || short.length < 7) return false;
  const hash = /^(?:sha(?:1|256):)?([0-9a-f]{40}|[0-9a-f]{64})$/i.exec(long)?.[1]?.toLowerCase();
  return !!hash && /[a-f]/.test(hash) && /^[0-9a-f]+$/i.test(short) && short.length < hash.length && hash.startsWith(short.toLowerCase());
}

function compareNames(a: string, b: string): Comparison {
  const [x, y] = [partsOf(a), partsOf(b)];
  if (x.length && x.join("\0") === y.join("\0")) return unclear("a value", "the same letters and digits with other capitals, accents, spaces or signs");
  const [long, short] = a.length > b.length ? [a, b] : [b, a];
  if (hasPrefix(long, short)) return oneOf(long === a, "an ID with something in front of it", "the ID alone");
  // ORD-0042 and ORD-42.
  const bare = (parts: string[]) => parts.map(part => part.replace(/^0+(?=\p{N})/u, "")).join("\0");
  if (x.length && bare(x) === bare(y)) return oneOf(a.length > b.length, "an ID with zeros in front of a number", "the ID without them");
  // "GB29 NWBK 6016" and "GB29NWBK6016". With signs in both, 12-345 and 1-2345 are two IDs.
  const joined = [a, b].map(text => text.toLowerCase().replace(/[\s-]/g, "")) as [string, string];
  if (joined[0].length >= 6 && joined[0] === joined[1] && [a, b].some(text => !/[\s-]/.test(text))) {
    return oneOf(/[\s-]/.test(a), "an ID with spaces or dashes in it", "the ID without them");
  }
  return DIFFERENT;
}

// ---------------------------------------------------------------------------------------------------------------------

interface Parsed {
  text: string; hasDigit: boolean;
  email?: string; uuid?: string; moment?: Moment; phone?: Phone; number?: Amount;
}

/** A long run compares one value with thousands of others, so what was read is kept for a while, in memory only. */
const seen = new Map<string | number, Parsed>();

function parse(value: string | number): Parsed {
  const known = seen.get(value);
  if (known) return known;
  const text = String(value).normalize("NFC").trim();
  const hasDigit = /\d/.test(text);
  const isShort = text.length <= MAX_LENGTH;
  const parsed: Parsed = {
    text, hasDigit,
    ...(isShort && text.includes("@") ? { email: emailOf(text) } : {}),
    ...(isShort && hasDigit ? { uuid: uuidOf(text), moment: typeof value === "string" ? momentOf(text) : undefined, phone: phoneOf(text), number: numberOf(typeof value === "string" ? text : value) } : {}),
  };
  if (seen.size >= 4000) seen.clear();
  seen.set(value, parsed);
  return parsed;
}

const isScalar = (value: unknown): value is string | number => typeof value === "string" || (typeof value === "number" && Number.isFinite(value));

/**
 * Whether two values are the same one. `fields` are the paths that they come from: "49.50" and 49.5 are one amount,
 * but in a field called `version` they may be two versions. `beside` gives the currencies that the records name.
 */
export function compareValues(a: unknown, b: unknown, fields: Fields = [], beside?: Beside): Comparison {
  if (a === b) return SAME;
  if (!isScalar(a) || !isScalar(b) || isRedacted(a) || isRedacted(b)) return DIFFERENT;
  if (typeof a !== typeof b && String(a) === String(b)) return SAME;
  const [x, y] = [parse(a), parse(b)];
  if (!x.text || !y.text) return DIFFERENT;
  if (x.text === y.text) return SAME;
  if (x.text.length > MAX_LENGTH || y.text.length > MAX_LENGTH) return DIFFERENT;
  if (x.email && y.email) return x.email === y.email ? SAME : DIFFERENT;
  if ([x, y].some(({ text }) => SHARED_SIGNS[text] ?? SIGNS[text]) || (isCurrencyField(fields) && [x, y].every(({ text }) => /^[a-z]{3}$/i.test(text)))) {
    return compareCurrencies(x.text, y.text);
  }
  if (isShortHash(x.text, y.text) || isShortHash(y.text, x.text)) return oneOf(x.text.length > y.text.length, "a full hash", "the first characters of that hash");
  if (x.hasDigit !== y.hasDigit) return DIFFERENT;
  if (!x.hasDigit) return compareNames(x.text, y.text);
  if (x.uuid && y.uuid) return x.uuid === y.uuid ? SAME : DIFFERENT;
  if (x.moment && y.moment) return compareMoments(x.moment, y.moment);
  const epoch = x.moment ? compareEpoch(y.text, x.moment) : y.moment ? compareEpoch(x.text, y.moment) : undefined;
  if (epoch) return epoch;
  if (x.phone && y.phone && (x.text.includes("+") || y.text.includes("+") || isPhoneField(fields))) return comparePhones(x.phone, y.phone);
  const long = compareLongNumbers(a, b);
  if (long) return long;
  // "#1042" is how people write the number of a ticket.
  const [p, q] = [x.text, y.text].map(text => text.replace(/^#\s*(?=\p{N})/u, "")) as [string, string];
  if (p === q) return SAME;
  const numbers = x.number && y.number ? compareNumbers(x.number, y.number, fields, beside) : undefined;
  return numbers ?? compareNames(p, q);
}

/** How many different values there are, whatever their notation. */
export function countDistinct(values: unknown[], fields?: Fields): number {
  const texts = [...new Map(values.map(value => [String(value), value])).values()];
  // Comparing each with each takes long for thousands of runs, and nobody needs the exact number then.
  return texts.length > 300 ? texts.length : texts.filter((value, i) => !texts.slice(0, i).some(other => isSameValue(other, value, fields))).length;
}

/** The amounts that a value can stand for: one for 12.5 or "$1,200", two for "1.250", none for a text. */
export const amountsOf = (value: unknown): number[] => isScalar(value) ? (parse(value).number?.readings ?? []).map(Number) : [];

/** True for a value that names a currency, such as "EUR" or "€". */
export const isCurrency = (value: unknown): value is string => typeof value === "string" &&
  (codes.has(value.trim().toUpperCase()) || Object.hasOwn(SIGNS, value.trim().toUpperCase()) || Object.hasOwn(SHARED_SIGNS, value.trim()));
/** True for the name of a field that holds one, such as `currency` or `currencyCode`. */
export const isCurrencyName = (name: string): boolean => isCurrencyField([name]);

/** True when both amounts have a currency, written with them or beside them, and it isn't the same one. */
export function isOtherCurrency(a: unknown, b: unknown, beside: Beside): boolean {
  if (!isScalar(a) || !isScalar(b)) return false;
  const [x, y] = [parse(a).number, parse(b).number];
  return !!x && !!y && compareCurrenciesOf(x, y, beside).result === "different";
}

/** True when two values are one value, in the same or another notation. Never true for a pair that isn't clear. */
export const isSameValue = (a: unknown, b: unknown, fields?: Fields, beside?: Beside): boolean => compareValues(a, b, fields, beside).result === "same";

/** Whether a value is a date or a time. */
export const isMoment = (value: string): boolean => !!parse(value).moment;

/**
 * One text for all notations of a value, for a comparison in which only a digest is left. Capitals, signs and zeros in
 * front of a number don't count, so it takes a little more for the same than `compareValues` does.
 */
export function plainForm(value: string | number | boolean): string {
  if (typeof value === "boolean") return String(value);
  const { text, email, uuid, moment, phone, number } = parse(value);
  if (email) return email;
  if (uuid) return uuid;
  if (moment?.days) {
    const { ms, zone } = moment.clock ?? { ms: 0 };
    return typeof zone === "string" ? `${moment.days[0]! + ms} ${zone}` : `day ${moment.days[0]! + ms - (zone ?? 0) * 60_000}`;
  }
  if (number) return number.readings[0]!;
  if (phone && phone.digits.length >= 7) return phone.digits.replace(/^0+/, "");
  return partsOf(text).map(part => part.replace(/^0+(?=\p{N})/u, "")).join(" ") || text;
}
