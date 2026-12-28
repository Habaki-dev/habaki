import { LOOK_BACK_ORDER, type LookBackFinding, type LookBackKind, type LookBackResult } from "../analyze/look-back.js";
import { plural, quoteArg } from "../messages.js";
import { printable } from "../safe-text.js";

const GROUPS: Record<LookBackKind, string> = {
  claimed_after_error: "said it was done, but the call failed",
  claimed_not_done: "said it was done, but no call did it",
  repeated: "made the same call again",
  repeated_after_timeout: "called again after a timeout, without looking first",
  unseen_id: "used an ID that the run never showed",
  skipped: "did nothing where nearly every other run did something",
};

const SHOWN_STEPS = 6;

/** A name from the file. Nothing in it can become a link or HTML, also when somebody pastes the list into a comment. */
const named = (text: string): string => {
  const safe = printable(text).replace(/[<>`[\]]|:\/\/|\bwww\./gi, "\ufffd");
  return safe.length > 120 ? `${safe.slice(0, 119)}…` : safe;
};

/** What the run shows, without anything the agent or a customer wrote except the one word that made the claim. */
function reasonFor(found: LookBackFinding): string {
  const tool = found.tool === undefined ? undefined : named(found.tool);
  const field = found.field === undefined ? undefined : named(found.field);
  const usual = found.support && `${found.support.did} of ${plural(found.support.of, "run")}`;
  switch (found.kind) {
    case "claimed_after_error":
      return `The agent wrote "${found.word}", but ${tool} failed and no other action in this run worked.`;
    case "claimed_not_done":
      return `The agent wrote "${found.word}", but this run has no call that did it.${tool ? ` Other runs use ${tool} for that.` : ""}`;
    case "repeated":
      return `${tool} ran again with the same input, and the first reply didn't say that it failed.`;
    case "repeated_after_timeout":
      return `${tool} ran again after it got no answer. The first call may have worked, and nothing in the run looked.`;
    case "unseen_id":
      return `${tool} used a value for ${field} that appears nowhere earlier in this run. It does in ${usual}.`;
    case "skipped":
      return `This run took no action and gives no reason. ${usual} of this job called ${tool}${found.more ? ` and ${plural(found.more, "other usual tool")}` : ""}.`;
  }
}

function stepsOf(found: LookBackFinding): string {
  const numbers = found.steps.map(step => step.stepIndex);
  if (!numbers.length) return "";
  const rest = numbers.length - SHOWN_STEPS;
  return `${numbers.length === 1 ? "Step" : "Steps"} ${numbers.slice(0, SHOWN_STEPS).join(", ")}${rest > 0 ? ` and ${rest} more` : ""}`;
}

export function formatLookBack(result: LookBackResult, opts: { file: string; max: number; tool?: string; color?: boolean }): string {
  const style = (code: string) => (text: string) => opts.color ? `\x1b[${code}m${text}\x1b[0m` : text;
  const bold = style("1"), dim = style("2"), cyan = style("36");
  const wanted = opts.tool?.trim().toLowerCase();
  const findings = wanted ? result.findings.filter(found => found.tool?.toLowerCase().includes(wanted)) : result.findings;
  const runs = new Set(findings.map(found => found.trace)).size;
  const file = opts.file === "-" ? "traces.json" : quoteArg(printable(opts.file));
  const lines: string[] = [];

  if (!result.runs) return "No runs were read from this file, so nothing was checked.";
  if (findings.length) {
    lines.push(bold(`Runs to read: ${runs.toLocaleString("en-US")} of ${result.runs.toLocaleString("en-US")}`));
    lines.push("These are leads, not results. Some can be wrong, so read the run before you act on it.");
    lines.push("");
    for (const kind of LOOK_BACK_ORDER) {
      const count = findings.filter(found => found.kind === kind).length;
      if (count) lines.push(`  ${String(count).padStart(4)}  ${GROUPS[kind]}`);
    }
    lines.push("");
    findings.slice(0, opts.max).forEach((found, i) => {
      const { trace } = found;
      const at = (found.steps[0]?.startedAt ?? trace.startedAt)?.replace(/\.\d+Z$/, "Z");
      lines.push(`${`${i + 1}.`.padStart(4)} ${reasonFor(found)}`);
      lines.push(`     ${dim(["Run " + named(trace.traceId), stepsOf(found), at && named(at)].filter(Boolean).join(" · "))}`);
    });
    if (findings.length > opts.max) lines.push("", `Showing the first ${opts.max} of ${findings.length.toLocaleString("en-US")}. Add --max ${findings.length} to see all.`);
  } else {
    lines.push(bold(`No runs to point out${wanted ? " for this tool" : ""} in ${plural(result.runs, "run")}.`));
    lines.push("This is not a pass. Most mistakes don't show without a rule, so read some runs yourself.");
    lines.push("");
    lines.push("Looked for: an action that the agent only said it did, the same action twice, an ID that the run never showed,");
    lines.push("and a run that did nothing although nearly all others did.");
    lines.push("Not looked for: a wrong record or amount, an action left out of a run that did something else, the same action in two runs.");
  }

  const gaps: string[] = [];
  const actions = result.runs - result.withActions, text = result.runs - result.withText;
  if (!result.withActions) gaps.push("No tool name in this file says that it changes something, so repeated and skipped actions can't be found.");
  else if (actions) gaps.push(`${plural(actions, "run")} had no call that changes something.`);
  if (text) gaps.push(`${text === result.runs ? "No run" : `${plural(text, "run")} didn't`} ${text === result.runs ? "recorded" : "record"} what the agent wrote, so a false "it's done" can't be found there.`);
  if (result.unsureIds) gaps.push(`${plural(result.unsureIds, "run")} ${result.unsureIds === 1 ? "has" : "have"} a part that is hidden, cut short or missing, so an ID from nowhere can't be found there.`);
  if (result.withActions && !result.comparable) gaps.push("No job has five or more runs here. Fewer are too few to notice an ID from nowhere or a run that did nothing.");
  if (result.setAside) gaps.push(`${plural(result.setAside, "run")} left out a usual action but had an error, gave a reason or did something else. Not listed.`);
  if (gaps.length) lines.push("", bold("Not covered"), ...gaps.map(gap => `  ${gap}`));

  const tool = findings.map(found => found.tool).find(Boolean);
  const name = tool === undefined ? "<tool>" : quoteArg(named(tool));
  if (findings.length) {
    lines.push("", bold("If one is a real mistake, turn it into a rule"));
    lines.push("  1. Put at least four good runs of the same job in good.json. Leave the bad run out.");
    lines.push(`  2. ${cyan(`habaki protect --file good.json --require-outcome ${name} --out review`)}`);
    lines.push("     If it refuses, add --diagnose to see why. Read the preview before you approve the rule.");
    lines.push(`  3. ${cyan(`habaki check --contract review/contract.json --file ${file}`)}`);
    lines.push("     The run you found has to fail. If it doesn't, the rule misses this mistake.");
  } else {
    lines.push("", `To check every run, learn a rule from good ones: ${cyan("habaki protect --file good.json --out review")}`);
  }
  lines.push("", dim("Printed to the terminal only. It contains run IDs, so look before you share it."));
  return lines.join("\n");
}
