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

/** The same for a message that may have several lines. */
export function printableLines(text: string): string {
  return ciLog(text.split(/\r?\n/).map(printable).join("\n"));
}

/** GitHub Actions also reads an older form of command, `##[error]`, anywhere in a line. A space makes it plain text. */
export function ciLog(text: string): string {
  return text.replaceAll("##[", "## [");
}

/**
 * Text for one line of a GitHub Actions log. `property` is for a title, where a colon or a comma would end the value.
 */
export function githubLogText(text: string, property = false): string {
  const escaped = ciLog(printable(text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")));
  return property ? escaped.replaceAll(":", "%3A").replaceAll(",", "%2C") : escaped;
}

/** Signs that GitHub turns into HTML, a link, a mention or a link to an issue. Ordinary rules have none of them. */
const MARKUP_RE = /[<@\\]|\]\s*[([:]|:\/\/|www\.|#\d/i;

/** Text from a file for a sentence in Markdown. A sentence with markup in it is shown as code, where nothing is rendered. */
export function markdownSentence(text: string): string {
  return MARKUP_RE.test(text) ? `\`${markdownCode(text)}\`` : markdownCode(text);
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
