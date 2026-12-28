import { ciLog } from "./safe-text.js";

const ANSI = /\x1b\[[0-9;]*m/g;
const visible = (text: string) => text.replace(ANSI, "");

/** Below this, wrapping breaks up a line more than the terminal would. */
const MIN_COLUMNS = 40;
const MAX_HANG = 24;

/** The column where a wrapped line continues: under the text, after its indent, marker and label. */
function hangingIndent(line: string, columns: number): number {
  const indent = /^\s*/.exec(line)![0].length;
  const marker = /^\s*(?:[-•✗✓?!]|\d+\.)\s+/.exec(line)?.[0].length ?? indent;
  // Labels end in two or more spaces, or in "Fix: ".
  const label = /^\s*(?:Fix: |\S(?:.*?\S)?\s{2,})/.exec(line)?.[0].length ?? 0;
  const hang = [label, marker].find(n => n > 0 && n <= Math.min(MAX_HANG, columns / 2));
  return hang ?? indent;
}

/** Commands are copied and rules are drawn, so both stay on one line. */
const keepWhole = (line: string) => /^\s*(?:→ |\$ )?habaki [a-z-]+(?:\s|$)|^\s*[─=]+\s*$/.test(line);

/** Breaks long lines between words. Colours carry over a break because nothing resets them. */
export function wrapText(text: string, columns: number | undefined): string {
  if (!columns || columns < MIN_COLUMNS) return text;
  return text.split("\n").flatMap(line => {
    const plain = visible(line);
    if (plain.length <= columns || keepWhole(plain)) return [line];
    const hang = hangingIndent(plain, columns);
    const out: string[] = [];
    let current = "";
    let width = 0;
    // Each piece is a word with the spaces before it, so spacing inside a line is kept.
    for (const piece of line.match(/\s*\S+/g) ?? []) {
      const size = visible(piece).length;
      if (width > hang && width + size > columns) {
        out.push(current);
        current = " ".repeat(hang) + piece.trimStart();
        width = hang + visible(piece.trimStart()).length;
      } else {
        current += piece;
        width += size;
      }
    }
    return [...out, current];
  }).join("\n");
}

/** Fits text to the terminal it goes to. Pipes and files keep the long lines, so logs and scripts don't change. */
export function fitTerminal(text: string, stream: { isTTY?: boolean; columns?: number } = process.stdout): string {
  return stream.isTTY ? wrapText(text, stream.columns) : text;
}

export function print(text: string): void {
  console.log(fitTerminal(ciLog(text)));
}

/**
 * Whether only the person at this terminal reads the output, so it may show names that could be private. Some CI services
 * give each step a terminal too, and keep what it prints in a log. Most set CI. Azure Pipelines, Jenkins and TeamCity don't.
 */
export function isPrivateTerminal(stream: { isTTY?: boolean } = process.stdout): boolean {
  const { CI, TF_BUILD, JENKINS_URL, TEAMCITY_VERSION } = process.env;
  return Boolean(stream.isTTY) && (!CI || CI === "false") && !TF_BUILD && !JENKINS_URL && !TEAMCITY_VERSION;
}
