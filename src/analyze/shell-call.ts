import { extractShellInput, isShellToolName } from "../ingest/posix-lexer.js";
import { isRedacted } from "./redact.js";
import { readShellCommand, type ShellReading } from "./shell-risk.js";

/** Commands that tell a shell from another tool with a `command` argument, such as a game or a database. */
const KNOWN_COMMANDS = new Set(("sh bash zsh dash ksh fish python python2 python3 node deno bun ruby perl php pwsh powershell " +
  "cd ls cat head tail pwd echo printf cp mv rm mkdir rmdir touch ln chmod chown chgrp find grep egrep fgrep rg sed awk gawk sort uniq wc cut tr tee xargs diff patch " +
  "tar zip unzip gzip gunzip curl wget ssh scp rsync nc ncat git gh glab svn hg npm npx pnpm yarn pip pip3 pipx uv uvx poetry conda cargo rustc go java javac mvn gradle make cmake " +
  "docker docker-compose podman kubectl helm terraform tofu ansible aws gcloud az psql mysql sqlite3 redis-cli mongosh jq yq base64 openssl env export source eval exec sudo su doas " +
  "kill pkill killall ps top df du mount umount dd mkfs shutdown reboot systemctl service journalctl crontab nohup timeout which whoami uname id hostname date sleep test true false " +
  "pytest jest vitest tsc eslint prettier ruff mypy black apt apt-get yum dnf apk brew less more vim vi nano shred wipefs poweroff halt trap alias unset read [ [[").split(" "));
/** Commands that are also ordinary words. "go; test" is no evidence of a shell without an option, a file or a variable. */
const ENGLISH = new Set(("cat head tail touch find sort cut diff patch split make go kill date sleep test true false service watch time less more which source env export " +
  "read [ echo export host top trap alias").split(" "));
const plainKey = (key: string) => key.toLowerCase().replace(/[_-]/g, "");
/** Keys that hold a command, without capitals and underscores. */
const COMMAND_KEYS = new Set(["command", "cmd", "commandline", "cmdline", "shellcommand", "bashcommand", "commandstring", "commandtext", "cmdstring"]);
/** The same in some tools, and a script in another language in others. */
const SCRIPT_KEYS = new Set(["script", "shell", "bash", "exec", "run"]);
/** Keys that hold a command in some tools and plain text or another language in most. */
const LOOSE_KEYS = new Set(["code", "input", "source", "snippet", "line", "textinput", "keys"]);
/** The same, in a tool that is named after a terminal. */
const TERMINAL_KEYS = new Set([...LOOSE_KEYS, "text", "data", "chars", "stdin"]);
const PROGRAM_KEYS = ["command", "cmd", "program", "executable", "binary", "file"];
/** Keys that only wrap the arguments of a call. */
const WRAPPER_KEYS = new Set(["params", "parameters", "arguments", "args", "input", "payload", "request", "options", "action", "kwargs"]);
const SQL = /^\s*(?:\(\s*)?(?:select|insert|update|delete|with|create|alter|drop|truncate|merge|begin|explain|show|pragma|call|grant|set)\s/i;
/** Names that only a shell has. Others, such as `workflow_execute` and `get_terminal`, need a command in the arguments. */
const SURE_NAME = /(?:^|[:._/])(?:(?:bash|shell|zsh|powershell)(?:_(?:tool|exec|execute|call|command|run|\d+))?|sh|local_shell_call|exec_command|execute_command|(?:run|exec|execute)_(?:shell|bash|command|shell_command|bash_command|terminal_cmd|in_terminal|terminal_command))$/i;
const TERMINAL_NAME = /terminal|(?:^|[^a-z])(?:shell|stdin|tty|pty|repl|console|exec|execute|sandbox)(?:[^a-z]|$)/i;

/** Capitals count: `SET a b` is for Redis. */
const base = (word: string) => word.slice(word.lastIndexOf("/") + 1);
/** `/usr/bin/x` and `./x` run a program. `/remind` is for a chat. */
const isKnown = (word: string) => /^(?:\.{1,2}\/|~\/|\/[\w.-]+\/)[\w./-]+$/.test(word) ||
  (!word.includes("/") && KNOWN_COMMANDS.has(word.replace(/\.(?:exe|cmd|bat|\d+)$/, "")));
const LONGEST = 100_000;

let last: { text: string; reading: ShellReading } | undefined;
/** The same text is asked about several times in a row. */
const read = (text: string): ShellReading => {
  if (last?.text !== text) last = { text, reading: readShellCommand(text.slice(0, LONGEST)) };
  return last.reading;
};
const firstCommand = (text: string): string => read(text).commands.find(words => words[0] !== "set" || !words[1]?.startsWith("-"))?.[0] ?? "";
const startsKnown = (text: string) => isKnown(firstCommand(text));

/** Text that only makes sense in a shell: joined commands, a known command at the start of each, and something that prose doesn't have. */
function readsAsShell(text: string): boolean {
  if (!/&&|\|\||[|;<>`\n]|\$\(/.test(text) || text.length > LONGEST) return false;
  const { commands } = read(text);
  return commands.length > 0 && commands.every(words => isKnown(words[0]!)) &&
    (/&&|\|\||\$/.test(text) || commands.some(words => !ENGLISH.has(base(words[0]!)) || words.slice(1).some(word => /^-|\/|\.\w/.test(word))));
}

const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0 && value.every(one => typeof one === "string");

export interface FoundCommand {
  text: string;
  /** Set when the tool got a list of words, which no shell splits again. */
  argv?: string[];
}

export interface ShellCall {
  commands: FoundCommand[];
  /** The tool is a shell, and the recording doesn't show what it ran. */
  unreadable: boolean;
}

/**
 * The shell commands in a call, usually none or one. A name alone is no evidence: `workflow_execute` can start a named
 * workflow. And a real shell can have any name, so every tool's arguments are read.
 */
export function findShellCall(rawToolName: string, input: Record<string, unknown> | null, rawInput: unknown): ShellCall {
  const sure = SURE_NAME.test(rawToolName);
  const maybe = isShellToolName(rawToolName);
  const codeMode = maybe && rawToolName.toLowerCase().startsWith("codemode:");
  const terminal = sure || maybe || TERMINAL_NAME.test(rawToolName);
  const found = new Map<string, FoundCommand>();
  const add = (text: string, argv?: string[]) => {
    const clean = text.trim();
    if (clean) found.set(clean, argv ? { text: clean, argv } : { text: clean });
  };
  let hidden = false;

  const look = (value: unknown, depth: number): void => {
    if (isStrings(value) && (sure || isKnown(value[0]!))) { fromExtracted(null, { argv: value }); return; }
    if (typeof value === "string") {
      if (sure || (maybe && (codeMode || !SQL.test(value))) || readsAsShell(value) || (terminal && startsKnown(value))) add(value);
      return;
    }
    if (Array.isArray(value)) {
      if (terminal && depth < 3) for (const one of value.slice(0, 50)) if (one && typeof one === "object") look(one, depth + 1);
      return;
    }
    if (!value || typeof value !== "object") return;
    const fields = value as Record<string, unknown>;

    // {"command": "rm", "args": ["-rf", "x"]}
    const program = PROGRAM_KEYS.map(key => fields[key]).find((one): one is string => typeof one === "string" && Boolean(one.trim()) && !/\s/.test(one.trim()));
    const args = [fields.args, fields.arguments, fields.argv].find(isStrings);
    if (program && args && (sure || isKnown(program))) fromExtracted(null, { argv: [program, ...args] });
    else fromExtracted(fields, fields);

    for (const [key, one] of Object.entries(fields)) {
      const name = plainKey(key);
      if (typeof one === "string") {
        if (!one.trim()) continue;
        if ((COMMAND_KEYS.has(name) || (terminal && SCRIPT_KEYS.has(name))) && isRedacted(one)) hidden = true;
        else if (COMMAND_KEYS.has(name) || SCRIPT_KEYS.has(name)) {
          if (startsKnown(one) || (COMMAND_KEYS.has(name) && /&&|\|\|/.test(one) && !SQL.test(one)) || read(one).dangers.length) add(one);
        } else if (LOOSE_KEYS.has(name) || (terminal && TERMINAL_KEYS.has(name))) {
          if (readsAsShell(one) || (terminal && read(one).dangers.length)) add(one);
        }
      } else if (COMMAND_KEYS.has(name) && (one === null || typeof one === "number")) hidden = true;
      else if (depth < 3 && one && typeof one === "object" && (WRAPPER_KEYS.has(name) || terminal) && !isStrings(one)) look(one, depth + 1);
    }
  };
  /** The shapes that Claude, Codex and others use. */
  const fromExtracted = (fields: Record<string, unknown> | null, raw: unknown) => {
    const extracted = extractShellInput(fields, raw);
    if (!extracted) return;
    const text = extracted.kind === "argv" ? extracted.argv.join(" ") : extracted.command;
    if (isRedacted(text)) return;
    const known = extracted.kind === "argv" ? isKnown(extracted.argv[0]!) : startsKnown(text);
    if (sure || (maybe && (codeMode || !SQL.test(text))) || known) add(text, extracted.kind === "argv" ? extracted.argv : undefined);
  };

  const value = input ?? rawInput;
  if (typeof value === "string" && isRedacted(value)) hidden = true;
  else look(value, 0);
  const commands = [...found.values()];
  if (!sure && !codeMode) return { commands, unreadable: false };
  if (commands.length || hidden) return { commands, unreadable: hidden };
  if (!value || typeof value !== "object" || Array.isArray(value)) return { commands, unreadable: true };
  // `bash({"restart": true})` runs nothing. Text under a name we don't know may be the command.
  const texts = Object.entries(value).filter(([key, v]) => typeof v === "string" && v.trim() && !/^(?:description|cwd|workdir|dir|directory|id|session_?id|name|title|reason)$/i.test(key));
  if (texts.length) return { commands: [{ text: texts.map(([, v]) => String(v).trim()).join("\n") }], unreadable: false };
  return { commands, unreadable: Object.values(value).some(v => v && typeof v === "object") };
}
