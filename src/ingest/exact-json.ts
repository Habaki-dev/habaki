import { noteLongNumber } from "../analyze/secrets.js";

/**
 * JavaScript rounds integers above 2^53, so JSON.parse makes 1187654321098765999 and 1187654321098766001 one number.
 * IDs on Discord and X are that long. A number like that is kept as text here, with every digit.
 */
export function integerOf(digits: string): number | string {
  const number = Number(digits);
  if (Number.isSafeInteger(number) || !/^-?\d+$/.test(digits)) return number;
  noteLongNumber(digits);
  return digits;
}

/** Whether a text may have such a number outside of quotes. Reading each number on its own takes several times as long. */
const LONG_NUMBER_RE = /(?:^|[:,[\s])-?[1-9]\d{15,}(?:$|[\],}\s])/;

type Reviver = (key: string, value: unknown, context?: { source?: string }) => unknown;
const keepDigits: Reviver = (_, value, context) =>
  typeof value === "number" && !Number.isSafeInteger(value) && context?.source ? integerOf(context.source) : value;

/** JSON.parse for recorded data. Integers that JavaScript would round come back as text. */
export function parseJson(text: string): unknown {
  if (!LONG_NUMBER_RE.test(text)) return JSON.parse(text);
  try {
    return JSON.parse(text, keepDigits as Parameters<typeof JSON.parse>[1]);
  } catch (error) {
    // Data that is nested too deep for this. The caller has its own limit and message for that.
    if (error instanceof RangeError) return JSON.parse(text);
    throw error;
  }
}
