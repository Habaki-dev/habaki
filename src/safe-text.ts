/**
 * Characters that can move the cursor, change colours, start a new line or reorder text when
 * printed: C0 and C1 controls, line separators, and bidirectional overrides.
 */
const UNSAFE_CHARS = "\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069";
const UNSAFE_RE = new RegExp(`[${UNSAFE_CHARS}]`);
const UNSAFE_ALL_RE = new RegExp(`[${UNSAFE_CHARS}]`, "g");

export function hasUnsafeChars(text: string): boolean {
  return UNSAFE_RE.test(text);
}

/** Recorded text made safe to print on one terminal line. */
export function printable(text: string): string {
  return text.replace(UNSAFE_ALL_RE, "\ufffd");
}

/** Text that can't close a block comment or a Python docstring in generated code. */
export function commentText(text: string): string {
  return printable(text).replace(/\*\//g, "* /").replace(/\\/g, "/").replace(/"/g, "'");
}

/** Text that can't leave the Markdown code span it is printed in. */
export function markdownCode(text: string): string {
  return printable(text).replace(/`/g, "'");
}

/** Copies plain JSON data with every string, including object keys, passed through `change`. */
export function mapStrings<T>(value: T, change: (text: string) => string): T {
  if (typeof value === "string") return change(value) as T;
  if (Array.isArray(value)) return value.map(item => mapStrings(item, change)) as T;
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [change(key), mapStrings(item, change)]),
  ) as T;
}
