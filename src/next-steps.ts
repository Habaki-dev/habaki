import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The public address for help, pilots and security reports. */
export const CONTACT: string = "adam@inroad.agency";

/**
 * Lines that name the contact are left out unless it is an email address or a web link, so nobody is told to write to
 * a placeholder.
 */
export function hasContact(contact = CONTACT): boolean {
  return /@|^https?:\/\//.test(contact);
}

/** Where this copy of habaki is installed. Its docs match the version and can be read offline. */
export const PACKAGE_FOLDER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const RECORD_GOOD = "habaki capture --out good.jsonl -- npm run eval";
export const recordCandidate = (file = "candidate.jsonl") => `habaki capture --out ${file} --force -- npm run eval`;
/**
 * A name for the next recording that no file here has yet. The printed command has --force, so it must not name the
 * good runs that a rule was just learned from.
 */
export function unusedCandidate(): string {
  for (let n = 1; ; n++) {
    const name = n === 1 ? "candidate.jsonl" : `candidate-${n}.jsonl`;
    if (!existsSync(name)) return name;
  }
}
export const PROTECT_GOOD = "habaki protect --file good.jsonl";

/** Where `protect` saves and `check` looks when no folder is named. */
export const REVIEW_FOLDER = "review";

/** Two recordings never take the same time, so tool latency alone must not fail a first check. */
export function checkCommand(opts: { file?: string; review?: string; baseline?: boolean; policy?: string } = {}): string {
  const review = opts.review ?? REVIEW_FOLDER;
  const baseline = opts.baseline ?? true;
  // `check` finds this folder itself and then adds the other flags, so the short command does the same.
  if (review === REVIEW_FOLDER && opts.policy === undefined) return `habaki check --file ${opts.file ?? "candidate.jsonl"}`;
  return [
    `habaki check --contract ${review}/contract.json`,
    ...(baseline ? [`--baseline ${review}/baseline.json`] : []),
    `--file ${opts.file ?? "candidate.jsonl"} ${opts.policy ?? "--no-config"}`,
    ...(baseline ? ["--allow-performance-drift"] : []),
  ].join(" ");
}

/** The path from a demo to a check on the user's own agent. Each command makes the files the next one reads. */
export function startSteps(paint: (command: string) => string = command => command): string {
  return `Set it up for your own agent (use mocked tools and test data)
  1. Record at least four good runs. "npm run eval" stands for your own command
     ${paint(RECORD_GOOD)}
  2. Review the rule habaki finds, then save it
     ${paint(PROTECT_GOOD)}
  3. Change a prompt or model, record the same cases again, and check them
     ${paint(recordCandidate())}
     ${paint(checkCommand())}

  Does your agent send its traces to Langfuse? Add --langfuse after "capture".
  Already have a trace export? Skip the recording and pass that file.
  Not sure your traces fit? Add --diagnose to step 2. It saves nothing.`;
}

export function helpFooter(contact = CONTACT): string {
  return `
Guides   ${path.join(PACKAGE_FOLDER, "README.md")}
${hasContact(contact) ? `Help     ${contact}
Pilot    Want it set up with you? Ask about the design-partner pilot at the same address.
` : ""}`;
}

/** After "Could not find --file". The name itself stays out of the message because errors end up in CI logs. */
export const MISSING_TRACE_HELP = `Check the path, or make the file first.
Record one with: habaki capture --out traces.jsonl -- npm run eval
Or pass a trace export you already have (JSON or JSONL).`;
