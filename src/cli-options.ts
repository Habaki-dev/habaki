import { listFlags } from "./cli-args.js";
import type { ShareCardTheme } from "./emit/share-card.js";
import { parseSinceToMs } from "./ingest/local-agents.js";

type Values = Record<string, unknown>;

const AGENT_FLAGS = ["claude-code", "codex", "factory-droid", "droid", "antigravity", "gemini-cli", "opencode", "cursor"];

/** Which kinds of source each option changes. Anywhere else it would be ignored. */
const APPLIES_TO: Record<string, Array<"local" | "agent" | "langfuse">> = {
  "sessions-dir": ["agent"],
  agents: ["local"],
  since: ["local", "agent", "langfuse"],
  limit: ["local", "agent", "langfuse"],
  match: ["local", "agent"],
  "session-id": ["local", "agent"],
  tags: ["langfuse"],
  environment: ["langfuse"],
  name: ["langfuse"],
  "allow-insecure-http": ["langfuse"],
};

/** `true` and `false` on the command line mean the JSON booleans. Anything else is a status word. */
export function parseExpectedValue(raw: string | undefined): boolean | string | undefined {
  return raw === "true" ? true : raw === "false" ? false : raw;
}

/**
 * Stops before any work when an option is malformed or has no effect on the chosen source.
 * Ignoring it would answer a different question from the one that was asked.
 */
export function checkSourceOptions(values: Values): void {
  const agent = AGENT_FLAGS.find(name => values[name]);
  const source = values.file !== undefined ? "file" : agent ? "agent" : values.langfuse ? "langfuse" : "local";
  const unused = Object.keys(APPLIES_TO).filter(name => values[name] !== undefined && values[name] !== false &&
    !(APPLIES_TO[name] as string[]).includes(source) &&
    // --weekly caps each week, whatever the source.
    !(name === "limit" && values.weekly));
  if (source === "local" && unused.includes("sessions-dir")) {
    throw new Error("--sessions-dir needs one agent, so habaki knows which format to read. For example, add --claude-code or --codex.");
  }
  if (unused.length) {
    const chosen = source === "file" ? "--file" : source === "agent" ? `--${agent}` : source === "langfuse" ? "--langfuse" : "local sessions";
    throw new Error(`${listFlags(unused)} ${unused.length === 1 ? "has" : "have"} no effect with ${chosen}. Remove ${unused.length === 1 ? "it" : "them"} and run again.`);
  }
  if (typeof values.since === "string") parseSinceToMs(values.since, Date.now());
}

/** Checks the share card flags before the scan, so a typo doesn't cost the whole run. */
export function checkShareOptions(values: Values): ShareCardTheme {
  for (const name of ["share-svg", "badge"]) {
    if (values[name] === "-") throw new Error(`Use a local file path with --${name} (stdin/stdout "-" is not supported).`);
  }
  const theme = values.theme ?? "light";
  if (theme !== "light" && theme !== "dark") throw new Error('Invalid --theme value. Expected "light" or "dark".');
  return theme;
}

/** npm only warns about an old Node during install, and npx hides even that. */
export function oldNodeWarning(version: string): string | undefined {
  return Number(version.split(".")[0]) < 22
    ? `Warning: habaki needs Node.js 22 or newer. You have ${version}, so some commands may fail.`
    : undefined;
}
