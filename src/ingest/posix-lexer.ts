import type { CliInvocation } from "../ir/trace.js";

export interface ShellParseResult {
  isShellTool: boolean;
  rawCommandPresent: boolean;
  cliInvocation?: CliInvocation;
  /** True when a shell tool call failed strict POSIX SimpleCommand or allowlist checks. */
  nonSimpleShell: boolean;
  /** True when `jq` invoked env/$ENV or file-reading flags. */
  jqEnvOrFileRisk: boolean;
  /** Extracted path-like args for workspace confinement checks (never emitted raw). */
  candidatePaths: string[];
}

const SHELL_TOOL_NAMES = new Set([
  "bash",
  "shell",
  "shell_call",
  "shell_command",
  "local_shell_call",
  "exec",
  "execute",
  "exec_command",
  "script",
  "run_command",
  "run_shell",
  "run_shell_command",
  "run_terminal_cmd",
  "terminal",
]);

const BANNED_BINARIES = new Set([
  "jq",
  "curl",
  "wget",
  "sh",
  "bash",
  "zsh",
  "dash",
  "fish",
  "python",
  "python3",
  "node",
  "deno",
  "bun",
  "ruby",
  "perl",
  "php",
  "find",
  "tar",
  "rsync",
  "awk",
  "gawk",
  "sed",
  "psql",
  "mysql",
  "sqlite3",
  "env",
  "xargs",
  "sudo",
  "su",
  "chmod",
  "chown",
  "rm",
  "mv",
  "cp",
  "dd",
  "tee",
  "eval",
]);

const UNQUOTED_METACHARS = new Set([
  "|",
  ">",
  "<",
  "&",
  ";",
  "(",
  ")",
  "{",
  "}",
  "$",
  "`",
  "*",
  "?",
  "[",
  "]",
  "~",
  "#",
  "!",
]);

interface FlagSpec {
  /** Flags that take NO argument (bare boolean flags). */
  booleanFlags: Set<string>;
  /** Flags that consume the next argv token as a value. */
  valueFlags: Set<string>;
  /** Optional custom value validator per flag. */
  validators?: Record<string, (val: string) => boolean>;
  /** Marks command as network-egress / external taint source (advisory). */
  advisoryTaintSource?: boolean;
  /** Whether positional arguments may be local file/directory paths. */
  positionalArgsArePaths?: boolean;
}

const GH_REPO_RE = /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/;

const GIT_READ_FLAGS: Record<string, FlagSpec> = {
  status: {
    booleanFlags: new Set(["-s", "--short", "-b", "--branch", "--porcelain", "-z", "--ignored"]),
    valueFlags: new Set(["-u", "--untracked-files"]),
    positionalArgsArePaths: true,
  },
  diff: {
    booleanFlags: new Set([
      "--stat",
      "--numstat",
      "--shortstat",
      "--name-only",
      "--name-status",
      "--cached",
      "--staged",
      "--summary",
      "--no-color",
      "-w",
      "--ignore-all-space",
      "--no-patch",
      "-s",
    ]),
    valueFlags: new Set(["-U", "--unified"]),
    positionalArgsArePaths: true,
  },
  log: {
    booleanFlags: new Set([
      "--oneline",
      "--stat",
      "--name-only",
      "--name-status",
      "--graph",
      "--decorate",
      "--no-merges",
      "--first-parent",
      "--reverse",
    ]),
    valueFlags: new Set([
      "-n",
      "--max-count",
      "--format",
      "--pretty",
      "--since",
      "--after",
      "--until",
      "--before",
      "--author",
      "--grep",
    ]),
    positionalArgsArePaths: true,
  },
  show: {
    booleanFlags: new Set(["--stat", "--name-only", "--name-status", "--oneline", "--no-patch", "-s"]),
    valueFlags: new Set(["--format", "--pretty"]),
    positionalArgsArePaths: true,
  },
  branch: {
    booleanFlags: new Set([
      "-a",
      "--all",
      "-r",
      "--remotes",
      "-v",
      "--verbose",
      "-vv",
      "--list",
      "--show-current",
      "--no-color",
    ]),
    valueFlags: new Set(["--format", "--sort"]),
  },
  "rev-parse": {
    booleanFlags: new Set([
      "--short",
      "--show-toplevel",
      "--git-dir",
      "--is-inside-work-tree",
      "--verify",
      "--quiet",
      "-q",
    ]),
    valueFlags: new Set(["--abbrev-ref"]),
  },
};

const GH_READ_FLAGS: Record<string, FlagSpec> = {
  "pr:view": {
    booleanFlags: new Set(["--comments"]),
    valueFlags: new Set(["--json", "-R", "--repo"]),
    validators: {
      "-R": (v) => GH_REPO_RE.test(v),
      "--repo": (v) => GH_REPO_RE.test(v),
    },
    advisoryTaintSource: true,
  },
  "pr:diff": {
    booleanFlags: new Set(["--name-only", "--patch"]),
    valueFlags: new Set(["--color", "-R", "--repo"]),
    validators: {
      "-R": (v) => GH_REPO_RE.test(v),
      "--repo": (v) => GH_REPO_RE.test(v),
    },
    advisoryTaintSource: true,
  },
  "pr:checks": {
    booleanFlags: new Set(["--required"]),
    valueFlags: new Set(["--json", "-R", "--repo"]),
    validators: {
      "-R": (v) => GH_REPO_RE.test(v),
      "--repo": (v) => GH_REPO_RE.test(v),
    },
    advisoryTaintSource: true,
  },
  "pr:list": {
    booleanFlags: new Set(["--draft"]),
    valueFlags: new Set([
      "--json",
      "-L",
      "--limit",
      "-s",
      "--state",
      "-l",
      "--label",
      "-A",
      "--author",
      "-a",
      "--assignee",
      "-B",
      "--base",
      "-H",
      "--head",
      "-R",
      "--repo",
    ]),
    validators: {
      "-R": (v) => GH_REPO_RE.test(v),
      "--repo": (v) => GH_REPO_RE.test(v),
    },
    advisoryTaintSource: true,
  },
  "issue:view": {
    booleanFlags: new Set(["--comments"]),
    valueFlags: new Set(["--json", "-R", "--repo"]),
    validators: {
      "-R": (v) => GH_REPO_RE.test(v),
      "--repo": (v) => GH_REPO_RE.test(v),
    },
    advisoryTaintSource: true,
  },
  "issue:list": {
    booleanFlags: new Set([]),
    valueFlags: new Set([
      "--json",
      "-L",
      "--limit",
      "-s",
      "--state",
      "-l",
      "--label",
      "-A",
      "--author",
      "-a",
      "--assignee",
      "-R",
      "--repo",
    ]),
    validators: {
      "-R": (v) => GH_REPO_RE.test(v),
      "--repo": (v) => GH_REPO_RE.test(v),
    },
    advisoryTaintSource: true,
  },
};

const RG_READ_FLAGS: FlagSpec = {
  booleanFlags: new Set([
    "-i",
    "--ignore-case",
    "-n",
    "--line-number",
    "-l",
    "--files-with-matches",
    "-c",
    "--count",
    "-F",
    "--fixed-strings",
    "-w",
    "--word-regexp",
    "--json",
    "--files",
    "-S",
    "--smart-case",
  ]),
  valueFlags: new Set(["-e", "--regexp", "-t", "--type", "-g", "--glob", "-m", "--max-count", "-A", "-B", "-C"]),
  positionalArgsArePaths: true,
};

const POS_INT_RE = /^\+?\d+$/;

const STANDALONE_READ_BINARIES: Record<string, FlagSpec> = {
  ls: {
    booleanFlags: new Set([
      "-l",
      "-a",
      "-A",
      "-la",
      "-al",
      "-lh",
      "-lah",
      "-alh",
      "-1",
      "-h",
      "-d",
      "-t",
      "-r",
      "-S",
      "-R",
      "--all",
      "--almost-all",
      "--human-readable",
    ]),
    valueFlags: new Set([]),
    positionalArgsArePaths: true,
  },
  cat: {
    booleanFlags: new Set(["-n", "-b", "-s"]),
    valueFlags: new Set([]),
    positionalArgsArePaths: true,
  },
  head: {
    booleanFlags: new Set(["-q", "-v"]),
    valueFlags: new Set(["-n", "--lines", "-c", "--bytes"]),
    validators: {
      "-n": (v) => POS_INT_RE.test(v),
      "--lines": (v) => POS_INT_RE.test(v),
      "-c": (v) => POS_INT_RE.test(v),
      "--bytes": (v) => POS_INT_RE.test(v),
    },
    positionalArgsArePaths: true,
  },
  tail: {
    booleanFlags: new Set(["-q", "-v"]),
    valueFlags: new Set(["-n", "--lines", "-c", "--bytes"]),
    validators: {
      "-n": (v) => POS_INT_RE.test(v),
      "--lines": (v) => POS_INT_RE.test(v),
      "-c": (v) => POS_INT_RE.test(v),
      "--bytes": (v) => POS_INT_RE.test(v),
    },
    positionalArgsArePaths: true,
  },
  wc: {
    booleanFlags: new Set(["-l", "-w", "-c", "-m", "-L", "--lines", "--words", "--bytes", "--chars"]),
    valueFlags: new Set([]),
    positionalArgsArePaths: true,
  },
  pwd: {
    booleanFlags: new Set(["-L", "-P"]),
    valueFlags: new Set([]),
  },
};

/**
 * Strictly pure stdin-only pipeline filters allowed ONLY as downstream stages (`cmd | filter`)
 * with ZERO file operands and zero output/file-writing flags (e.g. `sort -o` is forbidden).
 */
const STDIN_ONLY_PIPE_FILTERS: Record<string, FlagSpec & { maxPositionals: number }> = {
  head: {
    booleanFlags: new Set(["-q", "-v"]),
    valueFlags: new Set(["-n", "--lines", "-c", "--bytes"]),
    validators: {
      "-n": (v) => POS_INT_RE.test(v),
      "--lines": (v) => POS_INT_RE.test(v),
      "-c": (v) => POS_INT_RE.test(v),
      "--bytes": (v) => POS_INT_RE.test(v),
    },
    maxPositionals: 0,
  },
  tail: {
    booleanFlags: new Set(["-q", "-v"]),
    valueFlags: new Set(["-n", "--lines", "-c", "--bytes"]),
    validators: {
      "-n": (v) => POS_INT_RE.test(v),
      "--lines": (v) => POS_INT_RE.test(v),
      "-c": (v) => POS_INT_RE.test(v),
      "--bytes": (v) => POS_INT_RE.test(v),
    },
    maxPositionals: 0,
  },
  wc: {
    booleanFlags: new Set(["-l", "-w", "-c", "-m", "-L", "--lines", "--words", "--bytes", "--chars"]),
    valueFlags: new Set([]),
    maxPositionals: 0,
  },
  sort: {
    booleanFlags: new Set(["-r", "-n", "-u", "-f", "-h", "-V", "-b", "--reverse", "--numeric-sort", "--unique"]),
    valueFlags: new Set(["-k", "--key", "-t", "--field-separator"]),
    maxPositionals: 0,
  },
  uniq: {
    booleanFlags: new Set(["-c", "-d", "-u", "-i", "--count", "--repeated", "--unique", "--ignore-case"]),
    valueFlags: new Set([]),
    maxPositionals: 0,
  },
  cut: {
    booleanFlags: new Set(["-s", "--only-delimited"]),
    valueFlags: new Set(["-d", "--delimiter", "-f", "--fields", "-c", "--characters", "-b", "--bytes"]),
    maxPositionals: 0,
  },
  tr: {
    booleanFlags: new Set(["-d", "-s", "-c", "-C", "--delete", "--squeeze-repeats", "--complement"]),
    valueFlags: new Set([]),
    maxPositionals: 2,
  },
};

export function isShellToolName(rawName: string): boolean {
  const lower = rawName.toLowerCase();
  if (SHELL_TOOL_NAMES.has(lower)) return true;
  if (lower.startsWith("codemode:")) {
    const innerParts = lower.slice("codemode:".length).split("+");
    return innerParts.some((part) => SHELL_TOOL_NAMES.has(part) || SHELL_TOOL_NAMES.has(part.split(/[:.__/]/).pop() ?? ""));
  }
  const parts = lower.split(/[:.__/]/);
  const last = parts[parts.length - 1] ?? "";
  return SHELL_TOOL_NAMES.has(last);
}

interface LexOutcome {
  ok: boolean;
  tokens?: string[];
  reason?: string;
}

/**
 * Strict POSIX SimpleCommand lexer:
 * - Rejects control chars, newlines, and unquoted metacharacters.
 * - Rejects unescaped `$` and `` ` `` INSIDE double quotes (CWE-78).
 * - Rejects unclosed quotes.
 */
export function lexPosixSimpleCommand(command: string): LexOutcome {
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let mode: "none" | "single" | "double" = "none";

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    const code = ch.charCodeAt(0);

    // Reject control characters including \n, \r, \0, DEL
    if (code < 0x20 || code === 0x7f) {
      if (ch === "\t" && mode === "none") {
        if (inToken) {
          tokens.push(current);
          current = "";
          inToken = false;
        }
        continue;
      }
      return { ok: false, reason: "control_char_or_newline" };
    }

    if (mode === "single") {
      if (ch === "'") {
        mode = "none";
      } else {
        current += ch;
        inToken = true;
      }
      continue;
    }

    if (mode === "double") {
      if (ch === "\\") {
        const next = command[i + 1];
        if (next === undefined) {
          return { ok: false, reason: "trailing_backslash" };
        }
        // In POSIX double quotes, backslash escapes $, `, ", \, or newline
        if (next === "$" || next === "`" || next === '"' || next === "\\") {
          current += next;
          inToken = true;
          i++;
          continue;
        }
        current += ch;
        inToken = true;
        continue;
      }
      if (ch === "$" || ch === "`") {
        // CWE-78: POSIX expands $VAR, $(cmd), and `cmd` inside double quotes
        return { ok: false, reason: "double_quote_expansion" };
      }
      if (ch === '"') {
        mode = "none";
      } else {
        current += ch;
        inToken = true;
      }
      continue;
    }

    // mode === "none"
    if (ch === " ") {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    if (ch === "'") {
      mode = "single";
      inToken = true;
      continue;
    }
    if (ch === '"') {
      mode = "double";
      inToken = true;
      continue;
    }
    if (ch === "\\") {
      const next = command[i + 1];
      if (next === undefined || next.charCodeAt(0) < 0x20 || next.charCodeAt(0) === 0x7f) {
        return { ok: false, reason: "invalid_escape" };
      }
      current += next;
      inToken = true;
      i++;
      continue;
    }
    if (UNQUOTED_METACHARS.has(ch)) {
      return { ok: false, reason: `metachar_${ch}` };
    }
    current += ch;
    inToken = true;
  }

  if (mode !== "none") {
    return { ok: false, reason: "unclosed_quote" };
  }
  if (inToken) {
    tokens.push(current);
  }
  if (tokens.length === 0) {
    return { ok: false, reason: "empty_command" };
  }
  return { ok: true, tokens };
}

export interface PipelineLexOutcome {
  ok: boolean;
  stages?: string[][];
  reason?: string;
}

/**
 * Splits a POSIX pipeline strictly on unquoted single `|` into individual simple-command token arrays.
 * Rejects `||`, `|&`, empty stages, redirects, chains, subshells, control chars, and double-quote expansions.
 */
export function lexPosixPipeline(command: string): PipelineLexOutcome {
  const rawStages: string[] = [];
  let stageStart = 0;
  let mode: "none" | "single" | "double" = "none";

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (mode === "single") {
      if (ch === "'") mode = "none";
      continue;
    }
    if (mode === "double") {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === '"') mode = "none";
      continue;
    }
    if (ch === "'") {
      mode = "single";
      continue;
    }
    if (ch === '"') {
      mode = "double";
      continue;
    }
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "|") {
      const next = command[i + 1];
      if (next === "|" || next === "&") {
        return { ok: false, reason: `disallowed_operator:|${next}` };
      }
      rawStages.push(command.slice(stageStart, i).trim());
      stageStart = i + 1;
    }
  }

  if (mode !== "none") {
    return { ok: false, reason: "unclosed_quote" };
  }
  rawStages.push(command.slice(stageStart).trim());

  if (rawStages.length < 2) {
    return { ok: false, reason: "not_a_pipeline" };
  }
  if (rawStages.length > 6) {
    return { ok: false, reason: "pipeline_too_deep" };
  }

  const stages: string[][] = [];
  for (const rawStage of rawStages) {
    if (!rawStage) {
      return { ok: false, reason: "empty_pipeline_stage" };
    }
    const lexed = lexPosixSimpleCommand(rawStage);
    if (!lexed.ok || !lexed.tokens) {
      return { ok: false, reason: lexed.reason ?? "invalid_pipeline_stage" };
    }
    stages.push(lexed.tokens);
  }
  return { ok: true, stages };
}

const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

function detectJqRisk(rawCommand: string, tokens?: string[]): boolean {
  const haystack = tokens ? tokens.join(" ") : rawCommand;
  const binary = tokens?.[0]?.toLowerCase() ?? rawCommand.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  if (binary !== "jq" && !/(?:^|[\s|;&])jq(?:\s|$)/.test(rawCommand)) {
    return false;
  }
  return readsOutside(haystack);
}

/** `env` as a function reads the environment. `.env` and `.["env"]` are fields. */
const readsOutside = (command: string): boolean =>
  /\$ENV|(?:^|[^A-Za-z0-9_."'])env\b/.test(command) ||
  /(?:^|\s)(?:--rawfile|--slurpfile|--argfile|-f|--from-file|-L)(?:\s|=|$)/.test(command);

/** The same question for one `jq` command that was already split into words. */
export const jqMayReadOutside = (words: string[]): boolean => readsOutside(words.join(" "));

/**
 * Trims ONLY outer horizontal whitespace and trailing/leading line breaks so a freeform
 * single-line tool input like `"git status\n"` is not misclassified as multi-line, while
 * preserving all internal newlines and all non-whitespace control characters (e.g. `\0`).
 */
function trimOuterLineWhitespace(s: string): string {
  // A regular expression for the trailing part takes minutes on a command with a long run of spaces inside.
  const isOuter = (ch: string | undefined) => ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
  let start = 0;
  let end = s.length;
  while (start < end && isOuter(s[start])) start++;
  while (end > start && isOuter(s[end - 1])) end--;
  return s.slice(start, end);
}

/**
 * Unwraps shell tool inputs from Claude (`Bash.command`), Codex (`shell_call.commands`,
 * `local_shell_call.action.command` / `["bash", "-lc", "..."]`, `exec_command.cmd`),
 * or generic `cmd`/`argv`.
 */
export function extractShellInput(
  input: Record<string, unknown> | null,
  rawInput: unknown,
): { kind: "string"; command: string } | { kind: "argv"; argv: string[] } | null {
  const obj = input ?? (typeof rawInput === "object" && rawInput !== null ? (rawInput as Record<string, unknown>) : null);
  if (!obj) {
    if (typeof rawInput === "string") {
      const cleaned = trimOuterLineWhitespace(rawInput);
      if (cleaned.length > 0) {
        return { kind: "string", command: cleaned };
      }
    }
    return null;
  }

  // Codex local_shell_call nested action.command
  const action = obj["action"];
  if (action && typeof action === "object" && !Array.isArray(action)) {
    const nested = extractShellInput(action as Record<string, unknown>, action);
    if (nested) return nested;
  }

  for (const key of ["command", "cmd", "script", "CommandLine", "commandLine", "command_line"]) {
    const val = obj[key];
    if (typeof val === "string") {
      const cleaned = trimOuterLineWhitespace(val);
      if (cleaned.length > 0) {
        return { kind: "string", command: cleaned };
      }
    }
    if (Array.isArray(val) && val.length > 0 && val.every((x) => typeof x === "string")) {
      return unwrapArgvShell(val as string[]);
    }
  }

  const commands = obj["commands"];
  if (Array.isArray(commands) && commands.length > 0 && commands.every((x) => typeof x === "string")) {
    if (commands.length === 1) {
      const cleaned = trimOuterLineWhitespace(commands[0]!);
      return cleaned.length > 0 ? { kind: "string", command: cleaned } : null;
    }
    // Multiple shell commands in one tool call -> reject as non-simple
    return { kind: "string", command: commands.join(" ; ") };
  }

  const argv = obj["argv"] ?? obj["args"];
  if (Array.isArray(argv) && argv.length > 0 && argv.every((x) => typeof x === "string")) {
    return unwrapArgvShell(argv as string[]);
  }

  return null;
}

function unwrapArgvShell(argv: string[]): { kind: "string"; command: string } | { kind: "argv"; argv: string[] } {
  const bin = argv[0] ?? "";
  const baseBin = bin.includes("/") ? bin.slice(bin.lastIndexOf("/") + 1) : bin;
  if (
    (baseBin === "sh" || baseBin === "bash" || baseBin === "zsh") &&
    argv.length === 3 &&
    (argv[1] === "-c" || argv[1] === "-lc" || argv[1] === "-cl")
  ) {
    return { kind: "string", command: trimOuterLineWhitespace(argv[2]!) };
  }
  return { kind: "argv", argv };
}

function parseWithSpec(
  binary: string,
  subcommandPath: string[],
  restTokens: string[],
  spec: FlagSpec,
): { invocation: CliInvocation; candidatePaths: string[] } {
  const fixedFlags: string[] = [];
  const extractedArgs: Record<string, string> = {};
  const candidatePaths: string[] = [];
  let allowlistedReadOnly = true;
  let rejectedReason: string | undefined;
  let afterDoubleDash = false;
  let positionalIdx = 0;

  for (let i = 0; i < restTokens.length; i++) {
    const tok = restTokens[i]!;
    if (!afterDoubleDash && tok === "--") {
      afterDoubleDash = true;
      continue;
    }

    if (!afterDoubleDash && tok.startsWith("-") && tok.length > 1) {
      // Allow numeric count shorthand (`head -20`, `tail -50`) on head/tail
      if ((binary === "head" || binary === "tail") && /^-\d+$/.test(tok)) {
        extractedArgs["flag:-n"] = tok.slice(1);
        continue;
      }
      // Split `--flag=value` carefully
      const eqIdx = tok.indexOf("=");
      if (eqIdx !== -1) {
        const flagName = tok.slice(0, eqIdx);
        const flagVal = tok.slice(eqIdx + 1);
        if (!spec.valueFlags.has(flagName)) {
          allowlistedReadOnly = false;
          rejectedReason = `disallowed_flag:${flagName}`;
          break;
        }
        const validator = spec.validators?.[flagName];
        if (validator && !validator(flagVal)) {
          allowlistedReadOnly = false;
          rejectedReason = `invalid_flag_value:${flagName}`;
          break;
        }
        extractedArgs[`flag:${flagName}`] = flagVal;
        continue;
      }

      if (spec.booleanFlags.has(tok)) {
        fixedFlags.push(tok);
        continue;
      }

      if (spec.valueFlags.has(tok)) {
        const next = restTokens[i + 1];
        if (next === undefined) {
          allowlistedReadOnly = false;
          rejectedReason = `missing_flag_value:${tok}`;
          break;
        }
        const validator = spec.validators?.[tok];
        if (validator && !validator(next)) {
          allowlistedReadOnly = false;
          rejectedReason = `invalid_flag_value:${tok}`;
          break;
        }
        extractedArgs[`flag:${tok}`] = next;
        i++;
        continue;
      }

      allowlistedReadOnly = false;
      rejectedReason = `disallowed_flag:${tok}`;
      break;
    }

    // Positional argument
    extractedArgs[`arg${positionalIdx}`] = tok;
    if (spec.positionalArgsArePaths) {
      // For `rg`, arg0 is pattern unless `-e`/`--regexp`/`--files` was supplied
      const isRgPattern =
        binary === "rg" &&
        positionalIdx === 0 &&
        !fixedFlags.includes("--files") &&
        extractedArgs["flag:-e"] === undefined &&
        extractedArgs["flag:--regexp"] === undefined;
      if (!isRgPattern) {
        candidatePaths.push(tok);
      }
    }
    positionalIdx++;
  }

  return {
    invocation: {
      binary,
      subcommandPath,
      fixedFlags: [...new Set(fixedFlags)].sort(),
      extractedArgs,
      allowlistedReadOnly,
      advisoryTaintSource: spec.advisoryTaintSource,
      rejectedReason,
    },
    candidatePaths,
  };
}

function parseAllowlistedSimpleTokens(tokens: string[], rawCmdStr: string): ShellParseResult {
  const jqRisk = detectJqRisk(rawCmdStr, tokens);
  const first = tokens[0]!;

  // Reject leading NAME=VALUE env assignment, binary paths (./git, /tmp/git), or banned binaries
  if (ENV_ASSIGN_RE.test(first) || first.includes("/") || first.includes("\\")) {
    return {
      isShellTool: true,
      rawCommandPresent: true,
      nonSimpleShell: true,
      jqEnvOrFileRisk: jqRisk,
      candidatePaths: [],
    };
  }

  const binary = first;
  if (BANNED_BINARIES.has(binary)) {
    return {
      isShellTool: true,
      rawCommandPresent: true,
      cliInvocation: {
        binary,
        subcommandPath: [],
        fixedFlags: [],
        extractedArgs: {},
        allowlistedReadOnly: false,
        rejectedReason: `banned_binary:${binary}`,
      },
      nonSimpleShell: false,
      jqEnvOrFileRisk: jqRisk,
      candidatePaths: [],
    };
  }

  // Strictly allowlisted binaries & subcommands
  if (binary === "git") {
    const sub = tokens[1];
    // Reject any global git flags before subcommand (e.g., `git -c ... status`)
    if (!sub || sub.startsWith("-") || !GIT_READ_FLAGS[sub]) {
      return {
        isShellTool: true,
        rawCommandPresent: true,
        cliInvocation: {
          binary: "git",
          subcommandPath: sub && !sub.startsWith("-") ? [sub] : [],
          fixedFlags: [],
          extractedArgs: {},
          allowlistedReadOnly: false,
          rejectedReason: sub?.startsWith("-") ? "git_global_flag_forbidden" : "disallowed_git_subcommand",
        },
        nonSimpleShell: false,
        jqEnvOrFileRisk: false,
        candidatePaths: [],
      };
    }
    const parsed = parseWithSpec("git", [sub], tokens.slice(2), GIT_READ_FLAGS[sub]!);
    return {
      isShellTool: true,
      rawCommandPresent: true,
      cliInvocation: parsed.invocation,
      nonSimpleShell: false,
      jqEnvOrFileRisk: false,
      candidatePaths: parsed.candidatePaths,
    };
  }

  if (binary === "gh") {
    const sub1 = tokens[1];
    const sub2 = tokens[2];
    const key = sub1 && sub2 && !sub1.startsWith("-") && !sub2.startsWith("-") ? `${sub1}:${sub2}` : "";
    const spec = GH_READ_FLAGS[key];
    if (!spec) {
      return {
        isShellTool: true,
        rawCommandPresent: true,
        cliInvocation: {
          binary: "gh",
          subcommandPath: [],
          fixedFlags: [],
          extractedArgs: {},
          allowlistedReadOnly: false,
          rejectedReason: "disallowed_gh_subcommand",
        },
        nonSimpleShell: false,
        jqEnvOrFileRisk: false,
        candidatePaths: [],
      };
    }
    const parsed = parseWithSpec("gh", [sub1!, sub2!], tokens.slice(3), spec);
    return {
      isShellTool: true,
      rawCommandPresent: true,
      cliInvocation: parsed.invocation,
      nonSimpleShell: false,
      jqEnvOrFileRisk: false,
      candidatePaths: parsed.candidatePaths,
    };
  }

  if (binary === "rg") {
    const parsed = parseWithSpec("rg", [], tokens.slice(1), RG_READ_FLAGS);
    return {
      isShellTool: true,
      rawCommandPresent: true,
      cliInvocation: parsed.invocation,
      nonSimpleShell: false,
      jqEnvOrFileRisk: false,
      candidatePaths: parsed.candidatePaths,
    };
  }

  const standaloneSpec = STANDALONE_READ_BINARIES[binary];
  if (standaloneSpec) {
    const parsed = parseWithSpec(binary, [], tokens.slice(1), standaloneSpec);
    return {
      isShellTool: true,
      rawCommandPresent: true,
      cliInvocation: parsed.invocation,
      nonSimpleShell: false,
      jqEnvOrFileRisk: false,
      candidatePaths: parsed.candidatePaths,
    };
  }

  // Unrecognized binary -> default-closed, non-allowlisted
  return {
    isShellTool: true,
    rawCommandPresent: true,
    cliInvocation: {
      binary,
      subcommandPath: [],
      fixedFlags: [],
      extractedArgs: {},
      allowlistedReadOnly: false,
      rejectedReason: `unlisted_binary:${binary}`,
    },
    nonSimpleShell: false,
    jqEnvOrFileRisk: jqRisk,
    candidatePaths: [],
  };
}

function validateStdinOnlyPipeFilter(tokens: string[]): string | null {
  const first = tokens[0];
  if (!first || ENV_ASSIGN_RE.test(first) || first.includes("/") || first.includes("\\")) {
    return null;
  }
  const spec = STDIN_ONLY_PIPE_FILTERS[first];
  if (!spec) return null;
  const parsed = parseWithSpec(first, [], tokens.slice(1), spec);
  if (!parsed.invocation.allowlistedReadOnly) return null;
  const positionalCount = Object.keys(parsed.invocation.extractedArgs).filter((k) =>
    k.startsWith("arg"),
  ).length;
  if (positionalCount > spec.maxPositionals) {
    return null;
  }
  return first;
}

/**
 * Quote-aware stripper for strictly harmless stderr-only redirection idioms
 * (`2>&1`, `2>/dev/null`, `2> /dev/null`) outside quotes at token boundaries.
 * Any other redirect (`>`, `>>`, `2>file`, `&>`, `<`, etc.) is left untouched.
 * Callers MUST only accept the stripped result if the resulting command still
 * passes strict allowlisted read-only verification.
 */
function stripBenignStderrRedirects(raw: string): string {
  let out = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let i = 0;

  const isBoundary = (ch: string | undefined): boolean =>
    ch === undefined || ch === " " || ch === "\t" || ch === "|";

  while (i < raw.length) {
    const ch = raw[i]!;
    if (escaped) {
      out += ch;
      escaped = false;
      i++;
      continue;
    }
    if (inSingle) {
      out += ch;
      if (ch === "'") inSingle = false;
      i++;
      continue;
    }
    if (inDouble) {
      out += ch;
      if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
      i++;
      continue;
    }
    if (ch === "\\") {
      out += ch;
      escaped = true;
      i++;
      continue;
    }
    if (ch === "'") {
      out += ch;
      inSingle = true;
      i++;
      continue;
    }
    if (ch === '"') {
      out += ch;
      inDouble = true;
      i++;
      continue;
    }

    if (ch === "2" && isBoundary(i > 0 ? raw[i - 1] : undefined)) {
      const rest = raw.slice(i);
      const match = /^2>(?:&1|\s*\/dev\/null)(?=$|[ \t|])/.exec(rest);
      if (match) {
        out += " ";
        i += match[0].length;
        continue;
      }
    }

    out += ch;
    i++;
  }

  return out;
}

function tryParseAllowlistedReadOnlyPipeline(
  command: string,
  rawCmdStr: string,
): ShellParseResult | null {
  const piped = lexPosixPipeline(command);
  if (!piped.ok || !piped.stages || piped.stages.length < 2) return null;
  const headResult = parseAllowlistedSimpleTokens(piped.stages[0]!, rawCmdStr);
  if (headResult.nonSimpleShell || !headResult.cliInvocation?.allowlistedReadOnly) {
    return null;
  }
  const filters: string[] = [];
  for (const stageTokens of piped.stages.slice(1)) {
    const filterBin = validateStdinOnlyPipeFilter(stageTokens);
    if (!filterBin) return null;
    filters.push(filterBin);
  }
  return {
    isShellTool: true,
    rawCommandPresent: true,
    cliInvocation: {
      ...headResult.cliInvocation,
      pipelineFilters: filters,
    },
    nonSimpleShell: false,
    jqEnvOrFileRisk: false,
    candidatePaths: headResult.candidatePaths,
  };
}

export function analyzeShellInvocation(
  rawToolName: string,
  input: Record<string, unknown> | null,
  rawInput: unknown,
): ShellParseResult {
  if (!isShellToolName(rawToolName)) {
    return {
      isShellTool: false,
      rawCommandPresent: false,
      nonSimpleShell: false,
      jqEnvOrFileRisk: false,
      candidatePaths: [],
    };
  }

  const extracted = extractShellInput(input, rawInput);
  if (!extracted) {
    return {
      isShellTool: true,
      rawCommandPresent: false,
      nonSimpleShell: true,
      jqEnvOrFileRisk: false,
      candidatePaths: [],
    };
  }

  let tokens: string[];
  let rawCmdStr: string;

  if (extracted.kind === "string") {
    rawCmdStr = extracted.command;
    const lexed = lexPosixSimpleCommand(extracted.command);
    if (!lexed.ok || !lexed.tokens) {
      // 1. If rejected solely on single-pipe `|`, check strictly allowlisted pure read-only pipelines
      if (lexed.reason === "metachar_|") {
        const pipeRes = tryParseAllowlistedReadOnlyPipeline(extracted.command, rawCmdStr);
        if (pipeRes) return pipeRes;
      }

      // 2. If command uses harmless stderr-only redirection (`2>&1` or `2>/dev/null`), accept ONLY
      //    when the underlying command (or read-only pipeline) is strictly allowlisted read-only.
      if (lexed.reason === "metachar_>" || lexed.reason === "metachar_|") {
        const cleaned = stripBenignStderrRedirects(extracted.command);
        if (cleaned !== extracted.command) {
          const cleanSimple = lexPosixSimpleCommand(cleaned);
          if (cleanSimple.ok && cleanSimple.tokens) {
            const parsed = parseAllowlistedSimpleTokens(cleanSimple.tokens, rawCmdStr);
            if (!parsed.nonSimpleShell && parsed.cliInvocation?.allowlistedReadOnly) {
              return parsed;
            }
          } else if (cleanSimple.reason === "metachar_|") {
            const pipeRes = tryParseAllowlistedReadOnlyPipeline(cleaned, rawCmdStr);
            if (pipeRes) return pipeRes;
          }
        }
      }

      return {
        isShellTool: true,
        rawCommandPresent: true,
        nonSimpleShell: true,
        jqEnvOrFileRisk: detectJqRisk(rawCmdStr),
        candidatePaths: [],
      };
    }
    tokens = lexed.tokens;
  } else {
    tokens = extracted.argv;
    rawCmdStr = tokens.join(" ");
    // Reject control chars in pre-tokenized argv elements
    if (tokens.length === 0 || tokens.some((t) => /[\x00-\x1f\x7f]/.test(t))) {
      return {
        isShellTool: true,
        rawCommandPresent: true,
        nonSimpleShell: true,
        jqEnvOrFileRisk: detectJqRisk(rawCmdStr, tokens),
        candidatePaths: [],
      };
    }
  }

  return parseAllowlistedSimpleTokens(tokens, rawCmdStr);
}

/**
 * Builds canonicalToolKey strictly from static allowlisted `(binary, subcommand)` —
 * NEVER embeds positional arguments or flag values.
 */
export function canonicalizeToolKey(rawToolName: string, cliInvocation?: CliInvocation): string {
  if (cliInvocation && cliInvocation.allowlistedReadOnly) {
    const suffix =
      cliInvocation.subcommandPath.length > 0 ? `:${cliInvocation.subcommandPath.join(":")}` : "";
    return `cli:${cliInvocation.binary}${suffix}`;
  }
  return rawToolName;
}
