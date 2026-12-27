/** What the name of a reply field says about the number in it. Kept apart from reply.ts, because the contract needs it too. */

/** A key without case and separators, so that rowCount, row_count and "Row Count" are one name. */
export const plainKey = (key: string) => key.replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();
export const leafKey = (path: string) => path.split(".").at(-1)!;

const THING = "(?:rows?|records?|documents?|docs?|items?|entries|entry|objects?|tickets?|issues?)";
const CHANGE = "(?:affected|updated|modified|changed|changes|matched|deleted|inserted|upserted|removed|added)";
/** The number of rows or records that the action touched: rowCount, affectedRows, modifiedCount, changes, updated. */
export const COUNT_KEY_RE = new RegExp(`^(?:num(?:ber)?(?:of)?|n|total)?(?:${THING}?${CHANGE}${THING}?(?:count)?|rows?count|recordcount)$`);
export const HTTP_KEY_RE = /^(?:http)?status(?:code)?$/;

/** True for the field of a row count, where 0 says that the action found nothing to change. */
export const isCountField = (path: string): boolean => COUNT_KEY_RE.test(plainKey(leafKey(path)));

export const isExitKey = (key: string): boolean => /^(?:exit|return)(?:code|status)$|^err(?:or)?(?:no|code)$/.test(key);

/** True for a field that only holds a code. `code` isn't one of them, because it can also be the code of a voucher. */
export const isCodeField = (path: string): boolean => {
  const key = plainKey(leafKey(path));
  return path !== "$" && (HTTP_KEY_RE.test(key) || isExitKey(key));
};

/** What a number says in a field such as statusCode or exit_code, also when it is text. Undefined when the field or the value isn't a code. */
export function readCode(path: string, value: unknown): "worked" | "failed" | undefined {
  if (path === "$" || !(typeof value === "number" || (typeof value === "string" && /^\s*-?\d+\s*$/.test(value)))) return undefined;
  const code = Number(value);
  const key = plainKey(leafKey(path));
  if (isExitKey(key)) return code === 0 ? "worked" : "failed";
  // `code` can also be the number of a voucher, so protect doesn't offer that field when it holds anything else.
  if (HTTP_KEY_RE.test(key) || (key === "code" && typeof value === "number")) return (code === 0 && key === "code") || (code >= 200 && code < 300) ? "worked" : "failed";
  return undefined;
}
