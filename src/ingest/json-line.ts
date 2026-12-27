/** One JSON token at the current position. For a string this is only its opening quote. */
const TOKEN = /[ \t\r\n]*(?:([{}[\]:,])|(")|(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)(?![\w.+-]))/y;
/** The next character in a string that isn't plain text. */
const STRING_STOP = /["\\\u0000-\u001f]/g;
const ESCAPE = /\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})/y;

/**
 * Where a string that opened just before `at` ends, or undefined when it isn't valid. A string can't contain a
 * raw line break. One regular expression for the whole string runs out of stack on a tool output of many MB.
 */
function endOfString(text: string, at: number): number | undefined {
  for (;;) {
    STRING_STOP.lastIndex = at;
    const stop = STRING_STOP.exec(text);
    if (!stop) return undefined;
    if (stop[0] === '"') return stop.index + 1;
    ESCAPE.lastIndex = stop.index;
    if (!ESCAPE.test(text)) return undefined;
    at = ESCAPE.lastIndex;
  }
}

/**
 * The line where a JSON document stops being valid. JSON.parse often gives no position, and its message
 * quotes the document. Used on the error path only.
 */
export function invalidJsonLine(text: string): number {
  const open: string[] = [];
  let expect: "value" | "first value" | "key" | "first key" | "colon" | "comma" = "value";
  // Windows tools often start a file with a byte order mark.
  const start = text.startsWith("\uFEFF") ? 1 : 0;
  let at = start;
  while (at === start || open.length) {
    TOKEN.lastIndex = at;
    const token = TOKEN.exec(text);
    if (!token) break;
    const [, mark, string] = token;
    const end = string ? endOfString(text, TOKEN.lastIndex) : TOKEN.lastIndex;
    if (end === undefined) break;
    if (mark === "}" || mark === "]") {
      const empty = expect === (mark === "]" ? "first value" : "first key");
      if (open.at(-1) !== mark || !(empty || expect === "comma")) break;
      open.pop();
      expect = "comma";
    } else if (expect === "comma") {
      if (mark !== ",") break;
      expect = open.at(-1) === "}" ? "key" : "value";
    } else if (expect === "colon") {
      if (mark !== ":") break;
      expect = "value";
    } else if (expect === "key" || expect === "first key") {
      if (string === undefined) break;
      expect = "colon";
    } else if (mark === "{" || mark === "[") {
      open.push(mark === "{" ? "}" : "]");
      expect = mark === "{" ? "first key" : "first value";
    } else if (mark) {
      break;
    } else {
      expect = "comma";
    }
    at = end;
  }
  // Point at the character that doesn't fit, not at the line break before it.
  while (at < text.length && " \t\r\n".includes(text[at]!)) at++;
  return text.slice(0, Math.min(at, text.trimEnd().length)).split("\n").length;
}
