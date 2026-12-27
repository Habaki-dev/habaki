import { parseArgs, type ParseArgsConfig } from "node:util";

function errorCode(error: unknown): string {
  return error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "";
}

/** Edit distance that counts a swap of two neighbouring letters as one change. */
function editDistance(a: string, b: string): number {
  const rows = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j++) rows[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let best = Math.min(rows[i - 1]![j]! + 1, rows[i]![j - 1]! + 1, rows[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, rows[i - 2]![j - 2]! + 1);
      }
      rows[i]![j] = best;
    }
  }
  return rows[a.length]![b.length]!;
}

/** The known name someone most likely meant, or undefined when nothing is close. */
export function closestName(typed: string, known: Iterable<string>): string | undefined {
  // A very long word can't be a typo of a command or flag.
  if (typed.length < 2 || typed.length > 40) return undefined;
  const word = typed.toLowerCase();
  let best: string | undefined;
  let bestDistance = Infinity;
  for (const name of known) {
    const distance = editDistance(word, name);
    if (distance < bestDistance) {
      best = name;
      bestDistance = distance;
    }
  }
  const allowed = Math.min(2, Math.max(1, Math.floor(word.length / 3)));
  return bestDistance <= allowed ? best : undefined;
}

/**
 * Errors end up in CI logs, and a misplaced argument can be a secret or a private name.
 * Repeat what was typed only when it is a plain lower-case word, as commands and flags are.
 */
function isSafeToRepeat(word: string): boolean {
  return /^(?:--?)?[a-z]+(?:-[a-z]+)*$/.test(word) && word.length <= 32;
}

export function unknownCommandMessage(typed: string, commands: Iterable<string>): string {
  if (/[\\/]|\.(?:jsonl?|ndjson)$/i.test(typed)) {
    return 'Expected a command, not a file. To read a trace file, run "habaki scan --file <file>" or "habaki protect --file <file> --out ./review".';
  }
  const named = isSafeToRepeat(typed) ? `Unknown command "${typed}".` : "Unknown command.";
  const match = closestName(typed, commands);
  return match
    ? `${named} Did you mean "habaki ${match}"?\nRun "habaki help" for the list, or "habaki help ${match}" for that command.`
    : `${named} Run "habaki help" for the list.`;
}

/** Turn a Node argument error into one that names the flag and the way out. */
export function describeParseArgsError(error: unknown, command: string, knownFlags: string[] = []): Error {
  const help = `Run "habaki ${command} --help" for supported options.`;
  const code = errorCode(error);
  const message = error instanceof Error ? error.message : "";
  // Node writes: Unknown option '--x', Option '-h, --help' ... and Option '--file <value>' ...
  const flag = /'(?:-\w, )?(--?[^\s'=]+)/.exec(message)?.[1];
  const named = flag && (isSafeToRepeat(flag) || knownFlags.includes(flag.replace(/^--/, ""))) ? ` "${flag}"` : "";
  if (code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
    const match = flag?.startsWith("--") ? closestName(flag.slice(2), knownFlags) : undefined;
    return new Error(`Unrecognized flag${named} for ${command}.${match ? ` Did you mean "--${match}"?` : ""} ${help}`);
  }
  if (code === "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL") {
    return new Error(`Unexpected positional argument for ${command}. ${help}`);
  }
  if (code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE") {
    return new Error(/does not take an argument/.test(message)
      ? `The flag${named} for ${command} does not take a value. ${help}`
      : `The flag${named} for ${command} is missing its value. ${help}`);
  }
  return new Error(`Could not parse flags for ${command}. ${help}`);
}

export const listFlags = (names: string[]) => {
  const flags = names.map(name => `--${name}`);
  return flags.length > 1 ? `${flags.slice(0, -1).join(", ")} and ${flags.at(-1)}` : flags.join("");
};

/** An unset shell variable arrives as "". Dropping it could scan the wrong place, skip a gate or leave out the policy. */
function rejectEmptyValues(values: Record<string, unknown>): void {
  const blank = Object.keys(values).filter(name => [values[name]].flat().some(value => typeof value === "string" && !value.trim()));
  if (blank.length) {
    throw new Error(`${listFlags(blank)} ${blank.length === 1 ? "has" : "have"} an empty value. Check that the variable you passed is set.`);
  }
}

/** parseArgs with the same readable errors for every command. No option of any command may be empty. */
export function parseCommandArgs<T extends ParseArgsConfig>(
  command: string,
  config: T,
): ReturnType<typeof parseArgs<T>> {
  let parsed: ReturnType<typeof parseArgs<T>>;
  try {
    parsed = parseArgs(config);
  } catch (error) {
    throw describeParseArgsError(error, command, Object.keys(config.options ?? {}));
  }
  rejectEmptyValues(parsed.values);
  return parsed;
}
