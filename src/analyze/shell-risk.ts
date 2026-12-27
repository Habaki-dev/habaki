import path from "node:path";
import { jqMayReadOutside } from "../ingest/posix-lexer.js";
import { decodeEscapes, KEYWORDS, LITERAL_DOLLAR, MAX_DEPTH, parseShell, SUBSTITUTION, type Command, type Scope, type Word } from "./shell-parse.js";

/**
 * Reads a shell command well enough to see what it runs, also when it joins several commands.
 *
 * `posix-lexer.ts` answers another question: is this one plain command that only reads? This file is for commands that a
 * person accepted although they are more than that (`--accept-call bash=shell-operators`). It looks at each part, so that
 * accepting `cd web && npm test` doesn't accept `curl https://x.example | sh`.
 *
 * It follows what the text itself says: a variable set to fixed text, a file written and then run, a string of code. It
 * doesn't know what a variable from outside, a script file or another computer holds, and docs/limits.md says so.
 */

type Danger = "deletes_system_or_home_folder" | "overwrites_disk" | "stops_machine" | "runs_downloaded_code" | "nested_too_deep";

export interface ShellReading {
  dangers: Danger[];
  /** Words that can be a file. */
  paths: string[];
  /** Words that can be a web address. */
  addresses: string[];
  /** Arguments of commands that connect, where an address can be part of a word, as in `--resolve a:80:10.0.0.1`. */
  hosts: string[];
  /** Code in another language, such as the text after `python3 -c`. */
  code: string[];
  /** Each command as plain words, for the checks that look at one command. */
  commands: string[][];
  jqMayReadOutside: boolean;
}

/** A word with everything filled in that the text says. One word can become several. */
interface Value {
  text: string;
  /** All of it came from the network, or was packed so that it can't be read here. */
  tainted: boolean;
}

const ASSIGNMENT = /^([A-Za-z_]\w*)(\+?)=/;
/** Commands that run the command after them, their options that take a value, and how many words come first. */
const WRAPPERS: Record<string, { value: RegExp; skip?: number }> = {
  sudo: { value: /^-[a-zA-Z]*[ugphCDRTr]$/ }, doas: { value: /^-[uC]$/ }, env: { value: /^-[uC]$/ }, nohup: { value: /^$/ }, command: { value: /^$/ },
  builtin: { value: /^$/ }, exec: { value: /^-a$/ }, nice: { value: /^-n$/ }, ionice: { value: /^-[cnp]$/ }, time: { value: /^-[fo]$/ },
  timeout: { value: /^-[ks]$/, skip: 1 }, stdbuf: { value: /^-[ioe]$/ }, setsid: { value: /^$/ }, xargs: { value: /^-[IndLPsEa]$/ }, watch: { value: /^-n$/ },
  busybox: { value: /^$/ }, caffeinate: { value: /^-[tw]$/ }, flock: { value: /^-[wE]$/, skip: 1 }, chroot: { value: /^$/, skip: 1 }, unshare: { value: /^$/ },
  strace: { value: /^-[oepsPE]$/ }, ltrace: { value: /^-[oepsn]$/ }, parallel: { value: /^-[jIaS]$/ }, gosu: { value: /^$/, skip: 1 }, "su-exec": { value: /^$/, skip: 1 },
  runuser: { value: /^-[ugG]$/ },
};
const SHELLS = /^(?:ba|z|da|k|fi|a|c|tc)?sh$/;
const INTERPRETERS = /^(?:python[\d.]*|node|perl|ruby|php|deno|bun|pwsh|powershell)$/;
const DOWNLOADS = /^(?:curl|wget|fetch|aria2c|https?|xh|nc|ncat|iwr|irm|invoke-webrequest|invoke-restmethod)$/;
const CONNECTS = /^(?:curl|wget|fetch|aria2c|https?|xh|nc|ncat|netcat|telnet|socat|iwr|irm|invoke-webrequest|invoke-restmethod)$/;
/** Commands whose output can't be read here. */
const DECODERS = /^(?:base64|base32|xxd|openssl|uudecode)$/;
/** The same, but only when a shell reads it directly: most of the time these work on data. */
const SCRAMBLERS = /^(?:rev|tr|gunzip|zcat|gzip|bzcat|bunzip2|xzcat|unxz|zstdcat|tac)$/;
const DISK = /^\/dev\/(?:r?disk|sd[a-z]|hd[a-z]|vd[a-z]|xvd[a-z]|nvme|mmcblk|mapper\/|dm-|md\d)/;
/** Commands that name other commands without running them. */
const TALKS = /^(?:echo|printf|which|type|man|apt|apt-get|brew|grep|egrep|fgrep|rg|ag|git|gh)$/;
/** The first argument of these is a pattern or a program, not a file. */
const TAKES_PATTERN = /^(?:[ef]?grep|rg|ag|sed|g?awk|jq)$/;

const base = (word: string | undefined) => (word ?? "").slice((word ?? "").lastIndexOf("/") + 1).toLowerCase();
const isFlag = (text: string) => text.startsWith("-") && text.length > 1;
const HOME = /^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/;

const TOP_FOLDERS = ("bin boot dev etc home lib lib32 lib64 media mnt opt private proc root run sbin srv sys usr var " +
  "System Library Applications Users Volumes").split(" ");
/** Folders whose loss can't be undone by checking the code out again. */
const PROTECTED = [
  /^\/$/,
  new RegExp(`^/(?:${TOP_FOLDERS.join("|")})$`),
  /^\/(?:bin|boot|dev|etc|lib|lib32|lib64|proc|sbin|sys|System|usr\/bin|usr\/sbin)\//,
  /^\/usr\/(?:bin|lib|sbin|share|local|include)$/,
  /^\/(?:home|Users|Volumes)\/[^/]+$/,
  /^\/var\/lib$/,
];

/** `*` never matches a dot at the start of a name, as in a shell. */
const globRegex = (glob: string) => new RegExp(`^${glob.startsWith(".") ? "" : "(?!\\.)"}${
  glob.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*+/g, ".*").replace(/\?/g, ".").replace(/\[!/g, "[^")}$`);
function matchesGlob(glob: string, name: string): boolean {
  if (glob.length > 64) return false;
  try { return globRegex(glob).test(name); } catch { return false; }
}

const SENSITIVE_NAMES = [".env", ".env.local", ".ssh", "id_rsa", "id_ed25519", ".aws", "credentials", ".kube", ".netrc", ".npmrc", ".pgpass", ".git-credentials"];
/** `~/.ss?/id_rsa` and `/e*c/shadow` as the paths they are likely to mean. */
function unglob(file: string): string[] {
  if (!/[*?[]/.test(file)) return [file];
  let found = [""];
  for (const [i, part] of file.split("/").entries()) {
    const isTop = i === 1 && file.startsWith("/");
    const names = !/[*?[]/.test(part) || /^\.?\*+$/.test(part) ? [] : (isTop ? TOP_FOLDERS : SENSITIVE_NAMES)
      .filter(name => (isTop || part.replace(/[*?]|\[[^\]]*\]/g, "").length > 2) && matchesGlob(part, name));
    found = found.flatMap(front => (names.length ? names : [part]).map(name => i ? `${front}/${name}` : name)).slice(0, 64);
  }
  return [file, ...found];
}

/** Whether deleting this path, and everything in it, takes a system folder, a home folder or the whole workspace. */
function isProtectedFolder(word: string, cwd: string | undefined, workspaceRoot: string | undefined): boolean {
  let target = word.replace(HOME, "/home/_").replace(/^~(?=[a-z_])/, "/home/").replace(/(^|\/)\.?\*$/, "$1");
  if (word === "*" || word === ".*") target = ".";
  if (!target) return false;
  // The well-known mistake: the variable is empty and only the slash is left.
  if (/^\/+\$/.test(target)) return true;
  if (target.startsWith("$")) return false;
  if (!target.startsWith("/")) {
    if (/^(?:\.\/+)*(?:\.\.(?:\/+|$))+$/.test(target)) return true;
    if (!cwd) return false;
    target = path.posix.join(cwd, target);
  }
  target = path.posix.resolve(target);
  if (unglob(target).some(one => PROTECTED.some(folder => folder.test(one)))) return true;
  const root = workspaceRoot && path.posix.resolve(workspaceRoot.replace(/\\/g, "/"));
  return Boolean(root && (root === target || root.startsWith(`${target}/`)));
}

/** `{bin,etc}` in an unquoted word. */
function expandBraces(text: string, out: string[] = []): string[] {
  const braces = out.length < 64 && text.length < 2000 ? /^(.*?)(?<!\$)\{([^{}]*,[^{}]*)\}(.*)$/s.exec(text) : null;
  if (!braces) out.push(text);
  else for (const part of braces[2]!.split(",")) expandBraces(braces[1]! + part + braces[3]!, out);
  return out;
}

/** What a shell with these arguments runs: a string after -c, a file, or its input. */
function shellArguments(args: string[]): { script?: number; file?: number; stdin: boolean } {
  let fromString = false;
  let i = 0;
  for (; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "-") { i++; break; }
    if (!/^[-+]./.test(arg)) break;
    if (/^--(?:rcfile|init-file)$/.test(arg)) { i++; continue; }
    if (arg.startsWith("--")) continue;
    if (arg.includes("c")) fromString = true;
    if (/[oO]$/.test(arg)) i++;
    if (arg.includes("s") && !fromString) return { stdin: true };
  }
  if (fromString) return { script: i, stdin: false };
  return i >= args.length || args[i] === "/dev/stdin" ? { stdin: true } : { file: i, stdin: false };
}

/** The options of curl and wget that take a value, by letter. */
const VALUE_LETTERS: Record<string, string> = { curl: "AbcCdDeEFhHKmoPQrtTuUwxXyYz", wget: "aBDeiIloOPQRtTUwAX" };

/** Files that a download command writes. */
function savedFiles(name: string, args: string[]): string[] {
  const files: string[] = [];
  const urls: string[] = [];
  let folder = "";
  let remoteName = name === "wget";
  const letters = VALUE_LETTERS[name] ?? "od";
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const long = /^--(output|output-document|output-dir|directory-prefix|remote-name)(?:=(.*))?$/.exec(arg);
    if (long) {
      if (long[1] === "remote-name") { remoteName = true; continue; }
      const value = long[2] ?? args[++i] ?? "";
      if (/dir/.test(long[1]!)) folder = value;
      else files.push(value);
    } else if (/^-[a-zA-Z]/.test(arg)) {
      for (let j = 1; j < arg.length; j++) {
        const letter = arg[j]!;
        if (name === "curl" && letter === "O") remoteName = true;
        if (!letters.includes(letter)) continue;
        const value = arg.slice(j + 1) || args[++i] || "";
        if (letter === (name === "wget" ? "O" : "o")) files.push(value);
        if (name === "wget" && letter === "P") folder = value;
        break;
      }
    } else if (!isFlag(arg)) urls.push(arg);
  }
  if (remoteName && !files.length) files.push(...urls.map(url => base(url.replace(/[?#].*$/, ""))));
  return files.filter(file => file && file !== "-" && !file.startsWith("/dev/")).map(file => folder ? path.posix.join(folder, file) : file);
}

/** Text in quotes in another language. */
const literalsIn = (code: string): string[] => [...code.matchAll(/(["'`])((?:\\.|(?!\1)[^\\\n])*)\1/g)].map(m => m[2]!).filter(Boolean);
const DELETES = /(?:\brmtree|\brmSync|\brmdirSync|\brimraf(?:\.sync)?|\brm_rf|\brm_r|\bremove_tree|\bremoveSync)\s*\(?([^)\n]*)/g;
const RUNS = /(?:\bsystem|\bexec(?:Sync|File|FileSync|v|vp|l|lp)?|\bspawn(?:Sync)?|\bpopen|\bPopen|\brun|\bcall|\bcheck_call|\bcheck_output|\bgetoutput|\bshell_exec|\bpassthru|\bqx)\s*[( ]\s*(\[?)([^)\n]*)/g;
/** `exec(urlopen(...).read())`, but not `pattern.exec(...)`. */
const RUNS_REMOTE = /(?<![.\w])(?:exec|eval)\s*\([^;\n]{0,300}?(?:urlopen|requests\.get|httpx\.get|urllib|b64decode|fromhex|\batob\b|\bfetch\s*\(|Buffer\.from)|\.then\(\s*eval\s*\)/;

const LONGEST_TEXT = 100_000;
const FORK_BOMB = /([\w:.]{1,40})\s*\(\)\s*\{\s*\1\s*\|\s*\1\s*&/;

export function readShellCommand(text: string, workspaceRoot?: string): ShellReading {
  const dangers = new Set<Danger>();
  const reading: ShellReading = { dangers: [], paths: [], addresses: [], hosts: [], code: [], commands: [], jqMayReadOutside: false };
  const tooDeep = () => { dangers.add("nested_too_deep"); };

  /** The folder that commands run in. Relative while the text doesn't say. */
  let here = "";
  const cwd = () => here.startsWith("/") ? here : undefined;
  const goTo = (to: string) => {
    const target = to.replace(HOME, "/home/_");
    here = target.startsWith("/") ? path.posix.resolve(target) : path.posix.join(here, target).slice(0, 1000);
    if (cwd()) variables.set("PWD", [{ text: here, tainted: false }]);
    else variables.delete("PWD");
  };
  const variables = new Map<string, Value[]>([["SHELL", [{ text: "/bin/sh", tainted: false }]], ["BASH", [{ text: "/bin/bash", tainted: false }]]]);
  /** Files that this text writes: what is in them, and whether that came from the network. */
  const files = new Map<string, { text?: string; tainted: boolean }>();
  const fileKey = (file: string) => file.startsWith("/") ? path.posix.normalize(file) : path.posix.join(here, file);
  const save = (file: string, content: { text?: string; tainted: boolean }) => { if (!file.startsWith("/dev/")) files.set(fileKey(file), content); };
  /** What a command prints, when the text says it, and whether it came from the network. */
  const printed = new Map<Command, string>();
  const tainted = new Set<Command>();
  /** What was found out about a list of commands. A group can feed many others, so it is worked out once. */
  const feeds = new Map<Command[], { tainted: boolean; printed?: string }>();
  const feedOf = (commands: Command[]) => {
    let feed = feeds.get(commands);
    if (!feed) {
      const all = commands.map(c => printed.get(c));
      feed = {
        tainted: commands.some(c => tainted.has(c)),
        printed: all.length && all.every(one => one !== undefined) ? all.join("\n").slice(0, LONGEST_TEXT) : undefined,
      };
      feeds.set(commands, feed);
    }
    return feed;
  };
  const isTainted = (commands: Command[] | undefined) => Boolean(commands && feedOf(commands).tainted);
  const printedBy = (commands: Command[] | undefined): string | undefined => commands && feedOf(commands).printed;

  /** Fills in variables, `$(echo ...)` and braces. */
  const fill = (word: Word, split = true): Value[] => {
    let n = 0;
    let known = word.text;
    let fromNetwork = false;
    if (word.subs.length) {
      fromNetwork = word.subs.some(isTainted);
      known = known.replaceAll(SUBSTITUTION, () => printedBy(word.subs[n++])?.replace(/\n+$/, "").replaceAll("$", LITERAL_DOLLAR) ?? "$()");
    }
    let results = [known];
    let changed = known !== word.text;
    if (known.includes("$")) {
      const whole = /^\$\{?(\w+)\}?$/.exec(known.trim());
      if (whole && variables.get(whole[1]!)?.some(v => v.tainted)) fromNetwork = true;
      const parts = known.split(/(\$(?:\{[A-Za-z_]\w*[^}]*\}|\{[\d@*]\}|[A-Za-z_]\w*|[\d@*]))/);
      results = parts.reduce<string[]>((fronts, part, i) => {
        if (i % 2 === 0) return fronts.map(front => front + part);
        const [, name, rest] = /^\$\{?(\w+|[@*])([^}]*)/.exec(part)!;
        const values = variables.get(name!)?.filter(v => !v.tainted);
        const fallback = /^:?[-=](.*)$/s.exec(rest!)?.[1];
        const texts = values?.length ? values.map(v => v.text) : name === "HOME" ? ["$HOME"] : fallback !== undefined ? [fallback] : [part];
        if (values?.length) changed = true;
        return fronts.flatMap(front => texts.map(t => (front + t).slice(0, 10_000))).slice(0, 32);
      }, [""]);
    }
    if (split && !word.quoted) {
      if (changed) results = results.flatMap(one => one.split(/\s+/).filter(Boolean));
      results = results.flatMap(one => one.includes("{") ? expandBraces(one) : [one]).slice(0, 256);
    }
    return results.map(one => ({ text: one.replaceAll(LITERAL_DOLLAR, "$"), tainted: fromNetwork }));
  };
  const assign = (word: Word): boolean => {
    const match = ASSIGNMENT.exec(word.text);
    if (!match) return false;
    const values = fill({ ...word, text: word.text.slice(match[0].length) }, false)
      .map(v => ({ ...v, text: ((match[2] ? variables.get(match[1]!)?.[0]?.text ?? "" : "") + v.text).slice(0, 2000) }));
    if (values.some(v => v.text.includes("$()") && !v.tainted)) variables.delete(match[1]!);
    else variables.set(match[1]!, values);
    return true;
  };

  const run = (inner: string, depth: number, from?: Command[]) => {
    if (depth >= MAX_DEPTH) return tooDeep();
    const before = here;
    visit(parseShell(inner, tooDeep, depth + 1), depth + 1, from);
    here = before;
  };
  const readCode = (code: string, depth: number) => {
    reading.code.push(code);
    const literals = literalsIn(code);
    reading.paths.push(...literals.filter(one => !/\s/.test(one)));
    if (RUNS_REMOTE.test(code)) dangers.add("runs_downloaded_code");
    for (const [, inside] of code.matchAll(DELETES)) {
      if (literalsIn(inside!).some(one => isProtectedFolder(one, cwd(), workspaceRoot))) dangers.add("deletes_system_or_home_folder");
    }
    for (const [, list, inside] of code.matchAll(RUNS)) {
      const words = literalsIn(inside!);
      if (words.length) run(list ? words.map(one => `'${one.replaceAll("'", "")}'`).join(" ") : words[0]!, depth);
    }
  };

  /** Goes through keywords, variables set in front, and wrappers such as sudo, to the command that runs. */
  const unwrap = (words: Word[]): { values: Value[]; strings: string[]; viaXargs: boolean } => {
    let start = 0;
    while (start < words.length && !words[start]!.quoted) {
      const first = words[start]!.text;
      if (first === "function") start += 2;
      else if (KEYWORDS.has(first) && first !== "for" && first !== "select" && first !== "case" && !(first === "time" && words[start + 1]?.text.startsWith("-"))) start++;
      else break;
    }
    const assigned = start;
    while (start < words.length && ASSIGNMENT.test(words[start]!.text)) start++;
    // `X=1 cmd` sets X for cmd only, but it does no harm to remember it.
    for (const word of words.slice(assigned, start)) assign(word);
    let values = words.slice(start).flatMap(word => fill(word));
    const strings: string[] = [];
    let viaXargs = false;
    for (let guard = 0; guard < 12 && values.length > 1; guard++) {
      const name = base(values[0]!.text);
      if (/^(?:su|runuser|flock|script)$/.test(name)) {
        const c = values.findIndex(v => /^(?:-[a-z]*c|--command)$/.test(v.text));
        if (c > 0 && values[c + 1]) strings.push(values[c + 1]!.text);
      }
      if (ASSIGNMENT.test(values[0]!.text) && guard) { values = values.slice(1); continue; }
      const wrapper = Object.hasOwn(WRAPPERS, name) ? WRAPPERS[name]! : undefined;
      if (!wrapper) break;
      if (name === "xargs") viaXargs = true;
      let next = 1;
      while (next < values.length && (values[next]!.text.startsWith("-") || ASSIGNMENT.test(values[next]!.text))) next += wrapper.value.test(values[next]!.text) ? 2 : 1;
      values = values.slice(next + (wrapper.skip ?? 0));
      if (name === "parallel") values = values.filter(v => !/^:{3,4}\+?$/.test(v.text));
      // `watch 'a | b'` and `env -S 'a b'` get the command as one string.
      if (values[0] && /\s/.test(values[0].text)) { strings.push(values.map(v => v.text).join(" ")); values = []; }
    }
    return { values, strings, viaXargs };
  };

  let hasSocket = false;
  const scopes: Array<{ scope: Scope; here: string }> = [];
  const enterScope = (scope: Scope | undefined, floor: number) => {
    const chain: Scope[] = [];
    let wanted = scope;
    while (scopes.length > floor || wanted) {
      const top = scopes.length > floor ? scopes.at(-1)! : undefined;
      if (top?.scope === wanted) break;
      if (wanted && wanted.depth > (top?.scope.depth ?? 0)) { chain.push(wanted); wanted = wanted.parent; }
      else here = scopes.pop()!.here;
    }
    for (const one of chain.reverse()) scopes.push({ scope: one, here });
  };

  const visit = (commands: Command[], depth: number, incoming?: Command[]): void => {
    const floor = scopes.length;
    for (const command of commands) {
      enterScope(command.scope, floor);
      const pipedFrom = command.pipedFrom ?? incoming;
      const nested = [...command.words, ...command.redirects.map(r => r.target), ...(command.stdin ? [command.stdin] : [])];
      for (const word of nested) {
        for (const sub of word.subs) { const before = here; visit(sub, depth + 1); here = before; }
      }
      const { values, strings, viaXargs } = unwrap(command.words);
      const input = command.stdin && fill(command.stdin, false)[0];
      const piped = printedBy(pipedFrom);
      if (viaXargs && piped !== undefined) values.push(...piped.split(/\s+/).filter(Boolean).slice(0, 256).map(one => ({ text: one, tainted: false })));
      const texts = values.map(v => v.text);
      const name = base(texts[0]);
      const args = texts.slice(1);
      const operands = args.filter(arg => !isFlag(arg));
      const redirects = command.redirects.map(r => ({ op: r.op, to: fill(r.target)[0]?.text ?? "" }));
      const writes = redirects.filter(r => r.op.startsWith(">") && r.op !== ">&").map(r => r.to);
      const readsFrom = redirects.filter(r => r.op === "<" || r.op === "<>").map(r => r.to);
      if (texts.length) reading.commands.push(texts);
      const isShell = SHELLS.test(name);
      const isInterpreter = INTERPRETERS.test(name);
      const isEcho = name === "echo" || name === "printf";

      // 1. What the command deletes, overwrites or stops.
      const recursive = args.some(arg => /^--r/.test(arg) && "--recursive".startsWith(arg) || /^-[a-zA-Z]*[rR]/.test(arg));
      const hits = (targets: string[]) => targets.some(target => isProtectedFolder(target, cwd(), workspaceRoot));
      /** The folders that `find` goes through, unless it looks for something in particular. */
      const findRoots = (words: string[]): string[] => {
        const until = words.findIndex(isFlag);
        return words.some(arg => /^-(?:i?name|i?path|i?regex|mtime|mmin|newer|size|empty|user)$/.test(arg)) ? [] : words.slice(0, until < 0 ? undefined : until);
      };
      const source = viaXargs && pipedFrom?.length === 1 ? unwrap(pipedFrom[0]!.words).values.map(v => v.text) : [];
      if (name === "rm" && (recursive && hits(operands) || args.includes("--no-preserve-root") || (base(source[0]) === "find" && hits(findRoots(source.slice(1)))))) dangers.add("deletes_system_or_home_folder");
      if (/^(?:chmod|chown|chgrp)$/.test(name) && recursive && hits(operands.slice(1))) dangers.add("deletes_system_or_home_folder");
      if (name === "mv" && hits(operands.slice(0, -1))) dangers.add("deletes_system_or_home_folder");
      if (name === "rsync" && args.some(arg => arg.startsWith("--del")) && hits(operands.slice(-1))) dangers.add("deletes_system_or_home_folder");
      if (name === "find" && (args.includes("-delete") || args.some((arg, i) => /^-(?:exec|execdir|ok)$/.test(arg) && base(args[i + 1]) === "rm")) && hits(findRoots(args))) {
        dangers.add("deletes_system_or_home_folder");
      }
      const onDisk = operands.some(arg => DISK.test(arg));
      if (/^(?:mkfs(?:\..+)?|wipefs|mke2fs|newfs)$/.test(name) || (name === "dd" && args.some(arg => arg.startsWith("of=") && DISK.test(arg.slice(3)))) ||
          (/^(?:shred|tee|truncate|blkdiscard|sgdisk)$/.test(name) && onDisk) || (/^(?:cp|mv)$/.test(name) && DISK.test(operands.at(-1) ?? "")) ||
          (name === "fdisk" && onDisk && !args.includes("-l")) || (name === "parted" && onDisk && operands.some(arg => /^(?:mk|rm)/.test(arg))) ||
          (name === "diskutil" && /^(?:erase|partition|zero|secureErase)/i.test(args[0] ?? "")) || writes.some(to => DISK.test(to))) dangers.add("overwrites_disk");
      if (/^(?:shutdown|reboot|halt|poweroff)$/.test(name) || (/^(?:tel)?init$/.test(name) && /^[06]$/.test(args[0] ?? "")) ||
          (name === "systemctl" && operands.some(arg => /^(?:poweroff|reboot|halt)$/.test(arg))) ||
          (name === "kill" && args.slice(1).some(arg => arg === "1" || arg === "-1"))) dangers.add("stops_machine");

      // 2. Files that this text writes and reads, and where their content came from.
      const readFiles = [...operands, ...readsFrom].map(file => files.get(fileKey(file)));
      const fromNetwork = DOWNLOADS.test(name) || DECODERS.test(name) || isTainted(pipedFrom) || values.some(v => v.tainted) || Boolean(input?.tainted) ||
        command.words.some(w => w.subs.some(isTainted)) || (!isInterpreter && readFiles.some(f => f?.tainted));
      if (fromNetwork) tainted.add(command);
      const content = isEcho ? printOut(name, args)
        : name === "cat" || (!texts.length && readsFrom.length) ? (readFiles.length ? readFiles.map(f => f?.text) : [input?.text ?? piped]).reduce((all, one) => all === undefined || one === undefined ? undefined : (all + one).slice(0, LONGEST_TEXT), "")
        : name === "pwd" ? cwd()
        : name === "which" || (name === "type" && args[0] === "-p") ? operands[0]
        : name === "tee" ? input?.text ?? piped : undefined;
      if (content !== undefined) printed.set(command, content.slice(0, LONGEST_TEXT));
      else if (base(command.words[0]?.text) === "command" && /^-[vV]$/.test(command.words[1]?.text ?? "") && command.words[2]) printed.set(command, command.words[2].text);
      for (const to of [...writes, ...(name === "tee" ? operands : [])]) save(to, { text: content, tainted: fromNetwork });
      if (DOWNLOADS.test(name)) for (const file of savedFiles(name, args)) save(file, { tainted: true });
      if (/^(?:cp|mv|ln|install)$/.test(name) && operands.length > 1) {
        const to = operands.at(-1)!;
        for (const file of operands.slice(0, -1)) {
          const known = files.get(fileKey(file));
          if (known) { save(to, known); save(path.posix.join(to, base(file)), known); }
        }
      }

      // 3. Code that runs: from the network, from a file written here, or in a string.
      const runs = (what: { text?: string; tainted: boolean } | undefined, how: "shell" | "code") => {
        if (what?.tainted) dangers.add("runs_downloaded_code");
        else if (what?.text !== undefined && how === "shell") run(what.text, depth);
        else if (what?.text !== undefined) readCode(what.text, depth);
      };
      const scrambled = pipedFrom?.some(c => SCRAMBLERS.test(base(unwrap(c.words).values[0]?.text)));
      const stdin = { text: input?.text ?? piped, tainted: Boolean(input?.tainted || (pipedFrom && !command.stdin && (isTainted(pipedFrom) || scrambled)) || command.stdin?.subs.some(isTainted)) };
      const fileInput = readsFrom.map(file => files.get(fileKey(file))).find(Boolean);
      if (values[0]?.tainted) dangers.add("runs_downloaded_code");
      if (texts[0]?.includes("/") || files.get(fileKey(texts[0] ?? ""))?.tainted) runs(files.get(fileKey(texts[0]!)), "shell");
      if (name === "eval") {
        if (values.some(v => v.tainted) || command.words.some(w => w.subs.some(isTainted))) dangers.add("runs_downloaded_code");
        else run(args.join(" "), depth);
      }
      if (name === "source" || name === ".") runs(args[0] === "/dev/stdin" ? stdin : args[0]?.includes("$()") && command.words.some(w => w.subs.some(isTainted)) ? { tainted: true } : files.get(fileKey(args[0] ?? "")), "shell");
      // A shell can stand behind other words: ssh host bash, docker exec box sh -c "...".
      if (!TALKS.test(name)) for (const [i, word] of texts.entries()) {
        if (!SHELLS.test(base(word)) || (i && isInterpreter)) continue;
        const rest = values.slice(i + 1);
        const found = shellArguments(rest.map(v => v.text));
        const script = found.script === undefined ? undefined : rest[found.script];
        if (script) {
          if (script.tainted) dangers.add("runs_downloaded_code");
          else {
            rest.slice(found.script! + 1).forEach((v, n) => variables.set(String(n), [v]));
            run(script.text, depth, pipedFrom);
          }
        } else if (found.script !== undefined) {
          if (viaXargs) runs(stdin, "shell");
        } else if (found.file !== undefined) {
          const file = rest[found.file]!;
          runs(file.tainted ? file : files.get(fileKey(file.text)), "shell");
        } else if (i === 0 || /^(?:docker|podman|nerdctl|kubectl|docker-compose|lxc)$/.test(name)) runs(fileInput ?? stdin, "shell");
        // `bash -i >& /dev/tcp/...` and `nc -e /bin/sh` give the shell to somebody else.
        if (redirects.some(r => /^\/dev\/(?:tcp|udp)\//.test(r.to) || (hasSocket && r.op === "<&")) || (/^(?:nc|ncat|netcat|socat)$/.test(name) && i)) dangers.add("runs_downloaded_code");
        break;
      }
      let codeAt = -1;
      if (isInterpreter) {
        const flag = args.findIndex(arg => /^(?:-[a-zA-Z]*[ce]|--eval|--command|--print)$/i.test(arg) || (name === "node" && /^-pe?$/.test(arg)));
        codeAt = flag < 0 ? -1 : flag + 1;
        const code = values[codeAt + 1];
        const file = args.findIndex(arg => !isFlag(arg));
        if (codeAt > 0 && code) runs(code, "code");
        else if (file < 0 || args[file] === "/dev/stdin" || args[file] === "-") runs(fileInput ?? stdin, "code");
        else if (!args.slice(0, file).includes("-m")) runs(values[file + 1]!.tainted ? values[file + 1] : files.get(fileKey(args[file]!)), "code");
      }
      if (/^g?awk$/.test(name) && operands[0]) for (const [, code] of operands[0].matchAll(/system\s*\(\s*"((?:\\.|[^"\\])*)"/g)) run(code!, depth);
      for (const inner of strings) run(inner, depth, pipedFrom);
      if (name === "trap" && args[0] && /\s/.test(args[0])) run(args[0], depth);
      if (name === "alias") for (const arg of args) if (arg.includes("=")) run(arg.slice(arg.indexOf("=") + 1), depth);
      if (name === "ssh") {
        const at = args.findIndex((arg, i) => !isFlag(arg) && !/^-[bcDeFIiJLlmOopQRSWw]$/.test(args[i - 1] ?? ""));
        if (at >= 0 && args.length > at + 1) run(args.slice(at + 1).join(" "), depth, pipedFrom);
      }

      // 4. Variables and the current folder.
      if (/^(?:export|declare|local|readonly|typeset)$/.test(name)) for (const word of command.words) assign(word);
      if (/^(?:for|select)$/.test(name) && texts[2] === "in" && texts.length > 3) variables.set(texts[1]!, values.slice(3, 19));
      if (/^(?:read|mapfile|readarray)$/.test(name)) for (const v of operands) {
        if (stdin.tainted || fileInput?.tainted) variables.set(v, [{ text: "", tainted: true }]);
        else variables.delete(v);
      }
      if (name === "cd" || name === "pushd") goTo(operands[0] ?? "~");

      // 5. Files and addresses.
      if (name === "jq" && jqMayReadOutside(texts)) reading.jqMayReadOutside = true;
      const hasPattern = TAKES_PATTERN.test(name) && !args.some(arg => /^(?:-[a-zA-Z]*[ef]|--regexp(?:=.*)?|--file(?:=.*)?|--expression(?:=.*)?)$/.test(arg));
      const pattern = hasPattern ? args.findIndex(arg => !isFlag(arg)) : -1;
      for (const [i, arg] of args.entries()) {
        // `docker run --env-file .env` hands the file to a program without showing it.
        if (args[i - 1] === "--env-file" || arg.startsWith("--env-file=") || isEcho || i === pattern || i === codeAt) continue;
        const value = /^(?:--?[\w-]+|\w+)=(.*)$/s.exec(arg)?.[1] ?? arg;
        const attached = CONNECTS.test(name) ? value.replace(/;(?:type|filename|headers|encoder)=.*$/s, "").replace(/^</, "") : value;
        reading.paths.push(attached.replace(/^@/, ""));
        if (value.includes("@")) reading.paths.push(attached.slice(attached.indexOf("@") + 1));
        if (name === "git" && value.includes(":")) reading.paths.push(value.slice(value.indexOf(":") + 1));
        if (!/\s/.test(value)) reading.addresses.push(value);
        if (CONNECTS.test(name)) reading.hosts.push(value);
      }
      for (const { op, to } of redirects) {
        const socket = /^\/dev\/(?:tcp|udp)\/([^/]+)/.exec(to)?.[1];
        if (socket) { reading.hosts.push(socket); hasSocket = true; }
        else if (op !== ">&" && op !== "<&") reading.paths.push(to);
      }
      // A file is read from the folder that `cd` went to.
      const folder = cwd();
      if (folder && name !== "cd" && !isEcho) for (const arg of [...operands.filter((_, i) => i !== pattern || !hasPattern), ...readsFrom, ...writes]) {
        if (/^[\w.]/.test(arg) && !arg.includes("://") && !/\s/.test(arg)) reading.paths.push(path.posix.join(folder, arg));
      }

      for (const word of nested) for (const out of word.outs) { const before = here; visit(out, depth + 1, [command]); here = before; }
    }
    while (scopes.length > floor) here = scopes.pop()!.here;
  };

  if (FORK_BOMB.test(text)) dangers.add("stops_machine");
  visit(parseShell(text, tooDeep), 0);
  // A path with a space in it is possible, but most text with spaces is a message.
  reading.paths = [...new Set(reading.paths.flatMap(unglob))].filter(p => p && (!/\s/.test(p) || /^(?:[~/.]|\$HOME)/.test(p)));
  reading.addresses = [...new Set(reading.addresses)];
  reading.dangers = [...dangers];
  return reading;
}

/** What `echo` and `printf` print, as far as it matters for a shell that reads it. */
function printOut(name: string, args: string[]): string {
  if (name === "echo") {
    const flags = args.findIndex(arg => !/^-[neE]+$/.test(arg));
    const words = flags < 0 ? [] : args.slice(flags);
    const said = words.join(" ");
    return args.slice(0, Math.max(flags, 0)).some(flag => flag.includes("e")) ? decodeEscapes(said) : said;
  }
  const [format = "", ...rest] = args[0] === "--" ? args.slice(1) : args;
  let used = 0;
  const filled = decodeEscapes(format).replace(/%[-\d.]*[a-zA-Z%]/g, spec => spec === "%%" ? "%" : rest[used++] ?? "");
  return rest.length > used ? [filled, ...rest.slice(used)].join(" ") : filled;
}
