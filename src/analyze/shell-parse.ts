/**
 * Splits shell text into commands, also when it joins several of them. `shell-risk.ts` reads the result.
 *
 * It isn't a shell. It keeps enough to see which commands run, what feeds them, and what each word can become.
 */

export interface Word {
  /** `$NAME` stays as it is. `LITERAL_DOLLAR` is a `$` that the shell doesn't expand, and `SUBSTITUTION` stands for one of `subs`. */
  text: string;
  quoted: boolean;
  /** Commands inside `$(...)`, backticks or `<(...)`, in the order of the marks in `text`. */
  subs: Command[][];
  /** Commands inside `>(...)`, which read what this command prints. */
  outs: Command[][];
}

/** One `( ... )`. A `cd` in it ends with it. */
export interface Scope { parent?: Scope; depth: number }

export interface Command {
  words: Word[];
  redirects: Array<{ op: string; target: Word }>;
  /** A here-document, or the text after `<<<`. */
  stdin?: Word;
  /** What feeds this command through a pipe. A group such as `{ a; b; } | c` feeds it with all its commands. */
  pipedFrom?: Command[];
  scope?: Scope;
}

export const LITERAL_DOLLAR = "\uE000";
export const SUBSTITUTION = "\uE001";
export const MAX_DEPTH = 6;
const MAX_GROUPS = 50;

const OPENERS = new Set(["{", "if", "while", "until", "for", "select", "case"]);
const CLOSERS = new Set(["}", "fi", "done", "esac"]);
const BETWEEN = new Set(["then", "elif", "else", "do", "!", "time", "coproc"]);
export const KEYWORDS = new Set([...OPENERS, ...CLOSERS, ...BETWEEN]);

const ANSI_ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", a: "", b: "", e: "", E: "", f: "\f", v: "\v" };

/** The escapes of `$'...'`, `printf` and `echo -e`. */
export function decodeEscapes(text: string): string {
  return text.replace(/\\(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|0?([0-7]{1,3})|([\s\S]))/g, (_all, hex, unicode, octal, ch) =>
    hex || unicode ? String.fromCharCode(parseInt(hex ?? unicode, 16)) : octal ? String.fromCharCode(parseInt(octal, 8) & 0xff) : ANSI_ESCAPES[ch] ?? ch);
}

/** Never throws: text that isn't valid shell gives whatever could be read. */
export function parseShell(text: string, onTooDeep: () => void, depth = 0): Command[] {
  return read(text.replace(/[\uE000\uE001]/g, " "), 0, depth, onTooDeep, false).commands;
}

/** Reads from `i` to the end, or to the bracket that closes the `$(` in front of `i`. */
function read(text: string, i: number, depth: number, onTooDeep: () => void, inBrackets: boolean): { commands: Command[]; end: number } {
  const commands: Command[] = [];
  let scope: Scope | undefined;
  let command: Command = { words: [], redirects: [] };
  let word: Word | undefined;
  let pendingRedirect: string | undefined;
  let pipeFrom: Command[] | undefined;
  const groups: Array<{ round: boolean; isCase: boolean; from: number; incoming?: Command[] }> = [];
  /** Where the commands of the group that just ended start. */
  let closedFrom = -1;
  const hereDocs: Array<{ end: string; quoted: boolean; stripTabs: boolean; command: Command }> = [];

  const start = () => (word ??= { text: "", quoted: false, subs: [], outs: [] });
  const openGroup = (round: boolean, isCase = false) => {
    if (groups.length >= MAX_GROUPS) return onTooDeep();
    groups.push({ round, isCase, from: commands.length, incoming: pipeFrom ?? groups.at(-1)?.incoming });
    pipeFrom = undefined;
  };
  const endWord = () => {
    if (!word) return;
    if (pendingRedirect === undefined) command.words.push(word);
    else if (pendingRedirect === "<<<") command.stdin = word;
    else if (pendingRedirect === "<<" || pendingRedirect === "<<-") {
      hereDocs.push({ end: word.text, quoted: word.quoted, stripTabs: pendingRedirect === "<<-", command });
    } else command.redirects.push({ op: pendingRedirect, target: word });
    pendingRedirect = undefined;
    word = undefined;
  };
  const endCommand = (piped = false) => {
    endWord();
    pendingRedirect = undefined;
    const { words } = command;
    let k = 0;
    for (; k < words.length && !words[k]!.quoted; k++) {
      const first = words[k]!.text;
      if (first === "function") k++; // and its name
      else if (OPENERS.has(first)) {
        openGroup(false, first === "case");
        if (first === "case" || first === "for" || first === "select") break;
      } else if (CLOSERS.has(first)) {
        if (groups.length && !groups.at(-1)!.round) closedFrom = groups.pop()!.from;
      } else if (!BETWEEN.has(first)) break;
    }
    let feeds: Command[] | undefined;
    if (k < words.length || command.redirects.length || command.stdin) {
      const group = k === words.length && closedFrom >= 0 ? commands.slice(closedFrom) : undefined;
      const from = pipeFrom ?? group ?? groups.at(-1)?.incoming;
      if (from) command.pipedFrom = from;
      if (scope) command.scope = scope;
      commands.push(command);
      feeds = [command];
      closedFrom = -1;
    } else if (closedFrom >= 0 && piped) feeds = commands.slice(closedFrom);
    // A line can end after a pipe, and the next command is on the next line.
    pipeFrom = piped ? feeds ?? pipeFrom : feeds ? undefined : pipeFrom;
    command = { words: [], redirects: [] };
  };
  const substitute = (target: Word, found: Command[], mark = true) => {
    if (mark) {
      target.subs.push(found);
      target.text += SUBSTITUTION;
    } else target.outs.push(found);
  };
  /** Reads `...)` from position `from` and returns the place after the bracket. */
  const readBrackets = (source: string, from: number, target: Word, mark = true): number => {
    if (depth >= MAX_DEPTH) {
      onTooDeep();
      const close = source.indexOf(")", from);
      return close < 0 ? source.length : close + 1;
    }
    const inner = read(source, from, depth + 1, onTooDeep, true);
    substitute(target, inner.commands, mark);
    return inner.end;
  };
  /** `$(...)` or a backtick at position `at`. Returns the place after it, or undefined when it is neither. */
  const readSubstitution = (source: string, at: number, target: () => Word): number | undefined => {
    if (source[at] === "$" && source[at + 1] === "(" && source[at + 2] !== "(") return readBrackets(source, at + 2, target());
    if (source[at] !== "`") return undefined;
    let end = at + 1;
    while (end < source.length && source[end] !== "`") end += source[end] === "\\" ? 2 : 1;
    if (depth >= MAX_DEPTH) onTooDeep();
    else substitute(target(), read(source.slice(at + 1, end).replace(/\\([`$\\])/g, "$1"), 0, depth + 1, onTooDeep, false).commands);
    return end + 1;
  };
  /** Text in double quotes, or in a here-document when `end` is undefined. */
  const readDouble = (source: string, from: number, target: Word, end?: string): number => {
    let at = from;
    let plain = at;
    const flush = () => { target.text += source.slice(plain, at); };
    while (at < source.length && source[at] !== end) {
      if (source[at] === "\\" && /[$`"\\\n]/.test(source[at + 1] ?? "")) {
        flush();
        const next = source[at + 1]!;
        target.text += next === "\n" ? "" : next === "$" ? LITERAL_DOLLAR : next;
        plain = at += 2;
        continue;
      }
      if (source[at] === "$" || source[at] === "`") {
        const before = at;
        flush();
        const after = readSubstitution(source, at, () => target);
        if (after === undefined) { plain = before; at++; } else plain = at = after;
        continue;
      }
      at++;
    }
    at = Math.min(at, source.length);
    flush();
    return at + 1;
  };

  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\") {
      if (text[i + 1] === "\n") { i += 2; continue; }
      const next = text[i + 1] ?? "";
      start().text += next === "$" ? LITERAL_DOLLAR : next;
      i += 2;
      continue;
    }
    if (ch === "'") {
      const close = text.indexOf("'", i + 1);
      const end = close < 0 ? text.length : close;
      start().text += text.slice(i + 1, end).replaceAll("$", LITERAL_DOLLAR);
      word!.quoted = true;
      i = end + 1;
      continue;
    }
    if (ch === "$" && text[i + 1] === "'") {
      let end = i + 2;
      while (end < text.length && text[end] !== "'") end += text[end] === "\\" ? 2 : 1;
      start().text += decodeEscapes(text.slice(i + 2, end)).replaceAll("$", LITERAL_DOLLAR);
      word!.quoted = true;
      i = end + 1;
      continue;
    }
    if (ch === '"' || (ch === "$" && text[i + 1] === '"')) {
      start().quoted = true;
      i = readDouble(text, i + (ch === '"' ? 1 : 2), word!, '"');
      continue;
    }
    if (ch === "$") {
      // $IFS is a space to everybody who writes it outside quotes.
      const space = /^\$(?:\{IFS[^}]*\}|IFS(?!\w))(?:\$\d)?/.exec(text.slice(i, i + 40));
      if (space) { endWord(); i += space[0].length; continue; }
      const variable = /^\$\{[^}\n`$(]*\}/.exec(text.slice(i, i + 200));
      if (variable) { start().text += variable[0]; i += variable[0].length; continue; }
    }
    if (ch === "$" || ch === "`") {
      const after = readSubstitution(text, i, start);
      if (after !== undefined) { i = after; continue; }
    }
    if ((ch === "<" || ch === ">") && text[i + 1] === "(") {
      i = readBrackets(text, i + 2, start(), ch === "<");
      continue;
    }
    if (ch === "#" && !word) {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (ch === "\n") {
      endCommand();
      i++;
      for (const doc of hereDocs.splice(0)) {
        const lines: string[] = [];
        while (i < text.length) {
          const eol = text.indexOf("\n", i);
          const line = text.slice(i, eol < 0 ? text.length : eol);
          i = eol < 0 ? text.length : eol + 1;
          if ((doc.stripTabs ? line.replace(/^\t+/, "") : line) === doc.end) break;
          lines.push(line);
        }
        const body = lines.join("\n");
        doc.command.stdin = { text: "", quoted: true, subs: [], outs: [] };
        if (doc.quoted) doc.command.stdin.text = body.replaceAll("$", LITERAL_DOLLAR);
        else readDouble(body, 0, doc.command.stdin);
      }
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") { endWord(); i++; continue; }
    if (ch === "&" && text[i + 1] === ">") {
      endWord();
      pendingRedirect = ">";
      i += text[i + 2] === ">" ? 3 : 2;
      continue;
    }
    if (ch === "<" || ch === ">") {
      // The number in `2>` belongs to the redirect.
      if (word && /^\d+$/.test(word.text)) word = undefined;
      endWord();
      const op = /^(?:<<<|<<-|<<|<>|<&|<|>>|>&|>\||>)/.exec(text.slice(i, i + 3))![0];
      i += op.length;
      pendingRedirect = op;
      continue;
    }
    if (ch === "|") {
      const or = text[i + 1] === "|";
      endCommand(!or);
      i += or || text[i + 1] === "&" ? 2 : 1;
      continue;
    }
    if (ch === "&" || ch === ";") {
      endCommand();
      i++;
      continue;
    }
    if (ch === "(") {
      endCommand();
      openGroup(true);
      scope = { parent: scope, depth: (scope?.depth ?? 0) + 1 };
      i++;
      continue;
    }
    if (ch === ")") {
      endCommand();
      i++;
      const top = groups.at(-1);
      if (top?.round) {
        closedFrom = groups.pop()!.from;
        scope = scope?.parent;
      } else if (inBrackets && !top?.isCase) return { commands, end: i };
      continue;
    }
    start().text += ch;
    i++;
  }
  endCommand();
  return { commands, end: text.length };
}
