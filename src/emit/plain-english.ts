import { acceptedCallsOf, describeAcceptedCalls } from "../analyze/accepted-calls.js";
import { mayBeLookupName } from "../ingest/tool-names.js";
import { isCountField } from "../analyze/reply-fields.js";
import { isNamedAfter, neededTools, SMALLER_AMOUNT, TOOL_ERROR } from "../analyze/step-replies.js";
import { describeDone, describeStepReply, describeSuccess, isFromMany, preparingTools, type CheckCaseDetail, type CheckReport, type OutcomeSummary, type ShownArgument, type WaitRule, type WorkflowContract } from "../ir/contract.js";
import { ScanPrivacySession } from "../analyze/redact.js";
import type { FoundWaitProblem, RepeatFix } from "../analyze/waits.js";
import { outcomeRepair } from "./repair.js";
import { quoted } from "../messages.js";

/**
 * Advice for a write that started before its lookup finished. Awaiting is enough only when code picks the
 * arguments. A model that asked for both calls in one turn chose them before it saw the lookup's result.
 */
export function overlapFix(read: string, write: string, kind = "write"): string {
  return `Wait for ${read} to finish before starting ${write}. If the model asked for both in one turn, give it the lookup's result first and let it choose the ${kind} again, because waiting alone would keep the arguments it guessed.`;
}

/** How to tell habaki that a tool only reads. The policy takes effect on a saved rule, without learning it again. */
export function markReadOnlyAdvice(tools: string[]): string {
  const one = tools.length === 1;
  const settings = `{"version": 1, "tools": {${tools.map(tool => `${JSON.stringify(tool)}: {"sideEffect": "read_only", "verified": true}`).join(", ")}}}`;
  return `If ${tools.join(" and ")} only ${one ? "reads" : "read"}, save ${settings} as habaki.config.json next to contract.json, where ci.sh finds it. ` +
    `If you already use a settings file for this rule, add the ${one ? "tool" : "tools"} to its "tools" instead. Then run check with --config and the path of that file, in place of --no-config.`;
}

/** For a tool that changes something, where a second call after an error is still fine. Takes effect on the saved rule. */
export function safeToRetryAdvice(tools: string[]): string {
  return `If a second ${tools.join(" or ")} after an error does no harm, for example because it only asks somebody or the service recognizes it by an idempotency key, ` +
    `add "safeToRetry": true to ${tools.join(" and ")} under "tools" in contract.json.`;
}

/** What to do about a call that was repeated too often. Each setting it names makes the same run pass, and a test follows them. */
export function loopAdvice(tool: string, fix: RepeatFix, unmarked: string[], action: string | undefined): string {
  const stop = fix.stillBusy === "before" && action ? `Call ${action} only after ${tool} says that the work is finished.`
    : "Add a loop guard or stop condition when a tool call makes no progress.";
  if (unmarked.includes(tool)) {
    return `${stop} ${fix.unclear ? `habaki can't tell whether ${tool} only checks on something or changes it each time. ` : ""}${markReadOnlyAdvice(unmarked)}`;
  }
  return fix.limit === undefined ? stop : `${stop} If ${fix.limit} calls can be right, set "maxExactRepeats": ${fix.limit} for ${tool} under "tools" in contract.json.`;
}

/** What went wrong with a wait, and what to do. */
export function describeWait(rule: WaitRule, { problem, ended }: FoundWaitProblem, action: string): { detail: string; fix: string } {
  const { tool, donePath, doneValues, job, beforeAction } = rule;
  const done = describeDone(rule);
  const source = job?.from ? `the one that ${job.from} returned` : "the one in the run's input";
  const learnAgain = "add a good run that does so and learn the rule again.";
  switch (problem) {
    case "unfinished": return {
      detail: ended ? `${tool} replied ${ended}, and ${action} still ran. In the good runs it said ${done} before.`
        : `${action} ran before ${tool} had said ${done}, as it does in the good runs when the work is done.`,
      fix: `Call ${action} only after ${tool} says ${done}, and stop if the work fails. If another value at ${donePath} can be right, add a good run that has it and learn the rule again.`,
    };
    case "skipped": return {
      detail: `${action} ran without asking ${tool} first. In the good runs, ${tool} had said ${done} before.`,
      fix: `Call ${tool} until it says ${doneValues.map(value => JSON.stringify(value)).join(" or ")}, and only then ${action}. If a run that doesn't ask can be right, ${learnAgain}`,
    };
    case "other_job": return {
      detail: `${tool} was asked about another "${job!.argPath}" than ${source}.`,
      fix: `Give ${tool} the "${job!.argPath}" from ${job!.from ? `${job!.from}'s reply` : "the run's input"}${beforeAction ? `, and call ${action} only after it says ${done}` : ""}. If another one can be right, ${learnAgain}`,
    };
    case "unclear": return {
      detail: `The last reply from ${tool} before ${action} is missing or cut short in the recording, so habaki can't tell whether the work was done.`,
      fix: `Record the whole reply of ${tool}.`,
    };
  }
}

/** What the reply of the action showed, when it reports success and has another value than the agent sent. */
export const ANOTHER_VALUE = "success beside another value than the agent sent";

export interface PlainExplanation {
  headline: string;
  shortCause: string;
  fix: string;
}

const PLAIN_BY_KIND: Record<string, PlainExplanation> = {
  outcome_missing: {
    headline: "Skipped the required call",
    shortCause: "The required tool was never called.",
    fix: "Check for an early return before the call and wait for its confirmation before finishing.",
  },
  outcome_duplicate: {
    headline: "Called the tool more than once",
    shortCause: "The tool ran multiple times instead of once.",
    fix: "Make sure only one code path triggers the call and guard retries with an idempotency key.",
  },
  outcome_failed: {
    headline: "Tool call failed or was rejected",
    shortCause: "The tool returned an error or a failed confirmation.",
    fix: "Surface the rejection instead of reporting success, and add a mocked failure test.",
  },
  outcome_argument_missing: {
    headline: "Left out a required argument",
    shortCause: "The tool was called without a value that every good run sent.",
    fix: "Pass the value from the lookup or the run's input, and reject empty values before calling.",
  },
  outcome_argument_changed: {
    headline: "Sent another value than every good run",
    shortCause: "An argument that has to be the same in every run had another value.",
    fix: "Find out why the agent sent another value. If other values can be right, learn the rule again without --fixed-arg.",
  },
  outcome_forbidden: {
    headline: "Acted when it should not act",
    shortCause: "The tool ran on a case that should make zero calls.",
    fix: "Guard dispatch behind the branch condition and test that these cases make zero calls.",
  },
  write_precondition_missing: {
    headline: "Lookup did not finish first",
    shortCause: "The required lookup was missing, was for another record, or was still running when the action started.",
    fix: overlapFix("the required lookup", "the next call", "call"),
  },
  write_precondition_errored: {
    headline: "Acted after a failed lookup",
    shortCause: "The lookup errored, so the follow-up call should not have run.",
    fix: "Stop immediately when the lookup fails instead of continuing with stale data.",
  },
  write_precondition_uncorrelated: {
    headline: "Sent a value that didn't match the lookup",
    shortCause: "An argument did not match this run's lookup result.",
    fix: "Pass it directly from this run's lookup. Check for state shared between runs.",
  },
  outcome_timeout: {
    headline: "Can't tell: call timed out",
    shortCause: "A timeout left it unclear whether the action actually went through.",
    fix: "Check the destination before retrying so you don't create a duplicate.",
  },
  outcome_ack_unknown: {
    headline: "Can't tell: unreadable reply",
    shortCause: "The response did not contain the expected confirmation type.",
    fix: "Return the expected confirmation type (for example boolean true, not string \"true\") and preserve it in exports.",
  },
  outcome_read_unknown: {
    headline: "Can't tell: lookup unverifiable",
    shortCause: "The recording doesn't show whether the argument matched the lookup or the run's input.",
    fix: "Check that the recording has the run's input, the lookup's full reply, and the start and end time of both calls.",
  },
  outcome_read_older: {
    headline: "Can't tell: used an earlier lookup",
    shortCause: "The argument came from an earlier lookup, not from the latest one, and nothing shows which record was meant.",
    fix: "Read the run. If it is right, name the record in a field of the run's input, or learn the rule again with --allow-older-lookup, which accepts any record that the run looked up.",
  },
  outcome_read_other: {
    headline: "Can't tell: acted on another record than the input names",
    shortCause: "The run's input names the record of one lookup, and the argument came from a different one.",
    fix: "Read the run. If it is right, add the record to act on to the run's input as a field of its own, or learn the rule again with --allow-older-lookup, which accepts any record that the run looked up.",
  },
  outcome_id_unseen: {
    headline: "Can't tell: used an ID that nothing in the run shows",
    shortCause: "The run's input, the model's instructions and the earlier replies don't have the ID. A lookup that only repeats what it was asked for doesn't count.",
    fix: "Find where the agent got the ID. If it guessed, have it use one that a tool returned. If it is right, record where it came from.",
  },
  outcome_value_unclear: {
    headline: "Can't tell: a value is written another way",
    shortCause: "The argument and the value it should match are written in two forms, such as a time with and without its time zone. They may be the same value or two different ones.",
    fix: "If the value is right, have the agent pass it on as the lookup or the input has it, or convert it in the tool's own code after the call is recorded.",
  },
  outcome_step_refused: {
    headline: "Acted although an earlier step said no",
    shortCause: "A tool that ran before the action, such as an approval, replied with a refusal or a failure, and the action still ran.",
    fix: "Read that reply before acting, and stop when it isn't a yes.",
  },
  outcome_step_unclear: {
    headline: "Can't tell: an earlier step gave no clear yes",
    shortCause: "A tool that ran before the action replied with something else than in the good runs, and habaki can't tell whether it means yes.",
    fix: "Read the reply in your trace. If it is a no, have the agent stop. If it is a yes, add the run to your good runs and learn the rule again.",
  },
  outcome_evidence_unavailable: {
    headline: "Can't tell: missing tool evidence",
    shortCause: "Tool inputs or outputs were missing, truncated, or redacted.",
    fix: "Enable full local tool input/output capture for test runs.",
  },
  outcome_trace_unknown: {
    headline: "Can't tell: run status unknown",
    shortCause: "The run ended with an error or did not record a completion status.",
    fix: "Wait for the run to finish cleanly and export its final status.",
  },
  unapproved_tool: {
    headline: "Called an unexpected tool",
    shortCause: "The agent called a tool outside the approved baseline.",
    fix: "Remove the unexpected tool call, or add it to your policy config if intentional.",
  },
  repeat_loop_violation: {
    headline: "Stuck repeating the same tool call",
    shortCause: "The agent called the same tool with identical inputs repeatedly.",
    fix: "Add a loop guard or stop condition when a tool call makes no progress.",
  },
  wait_unfinished: {
    headline: "Didn't wait for the job to finish",
    shortCause: "The agent went on before a status check said that the work was done, or it asked about another job.",
    fix: "Go on only after the status check says that the work is done.",
  },
  transient_retry_exceeded: {
    headline: "Retried a failing tool too many times",
    shortCause: "A tool exceeded the retry limit after errors.",
    fix: "Bound retries for transient errors and fail fast on permanent errors.",
  },
  unverified_retry_after_error: {
    headline: "Retried an unsafe tool after an error",
    shortCause: "An unverified or write tool retried after an error without checking if the first attempt succeeded.",
    fix: "Check whether the first call went through before trying again.",
  },
  consumer_output_path_missing: {
    headline: "Lookup response missing an expected field",
    shortCause: "A tool output dropped a field that a later step depends on.",
    fix: "Restore the missing field in the tool output or update the downstream step and test together.",
  },
  security_finding: {
    headline: "Blocked by safety policy",
    shortCause: "A tool call triggered a high-severity safety finding.",
    fix: "Inspect the call locally, restrict allowed destinations/paths, and add a negative test.",
  },
  trusted_arg_violation: {
    headline: "Restricted argument came from untrusted data",
    shortCause: "A protected argument did not come from validated run input or an allowlisted value.",
    fix: "Bind the restricted argument directly from validated input so tool output cannot override it.",
  },
  byte_ceiling_regression: {
    headline: "Tool output grew much larger",
    shortCause: "Response size exceeded the baseline threshold.",
    fix: "Return only needed fields or paginate large responses.",
  },
  latency_ceiling_regression: {
    headline: "Tool call got much slower",
    shortCause: "Call duration exceeded the baseline threshold.",
    fix: "Check for slow downstream queries or missing timeouts.",
  },
  unexpected_write: {
    headline: "May have changed something else",
    shortCause: "The agent called a new tool that may have changed another record. The good runs never used it, and the rule only warns.",
    fix: "Check that the call was right. Habaki doesn't. To make it fail, learn the rule again with habaki protect --check-lookup --strict.",
  },
  repeated_lookup: {
    headline: "Looked up the same thing too often",
    shortCause: "The agent called a lookup with the same input more often than the good runs did. By its name it only reads, so the rule only warns.",
    fix: "Look at the trace if this costs time or money. To make it fail, save the rule again with --strict.",
  },
  new_optional_tool: {
    headline: "Used a tool that the good runs never used",
    shortCause: "The agent called a new tool. The rule only warns about it, because it only reads or was turned down.",
    fix: "Check that the call was right. Habaki doesn't. To fail on every new tool, save the rule again with --strict.",
  },
  first_step_unchecked: {
    headline: "The rule is too old to check the first step",
    shortCause: "The rule comes from an older habaki and doesn't check everything about a tool that ran before the action.",
    fix: "Learn the rule again from your good runs.",
  },
  list_items_unchecked: {
    headline: "The rule doesn't compare the items of a list",
    shortCause: "A call got values from different items of one list, and the rule doesn't say whether that is right.",
    fix: "Learn the rule again from your good runs with habaki protect.",
  },
  no_matching_traces: {
    headline: "No runs matched this test",
    shortCause: "None of the runs in the export matched the test's scope.",
    fix: "Check that your export contains runs with the expected scope tag.",
  },
};

export function plainExplanation(kind: string): PlainExplanation {
  if (Object.hasOwn(PLAIN_BY_KIND, kind)) return PLAIN_BY_KIND[kind]!;
  const fallback = outcomeRepair(kind);
  return {
    headline: fallback?.label ?? kind.replaceAll("_", " "),
    shortCause: fallback?.advice ?? "Inspect this finding locally.",
    fix: fallback?.advice ?? "Inspect the failing run locally and rerun after fixing.",
  };
}

/** How the detail starts when a step that had worked was called again and that call ended in a timeout or the like. */
export const calledAgain = (tool: string): string => `${tool} worked and was called again`;
export const describeLostCall = (tool: string, sameInput: boolean): string =>
  `${calledAgain(tool)}${sameInput ? " with the same input" : ""}. The second call ended in a timeout or a similar error, so it may have run twice.`;
export const lostCallFix = (tool: string): string => `Don't call ${tool} again after it has worked. Check whether the second call went through too.`;

/** What a report calls a reply that is an error, when something else was unclear as well. */
export const ERROR_REPLY = "error text";
export const errorReplyFix = (arg: string): string =>
  `Read the reply in your trace first. If it turned the call down, have the agent handle that instead of reporting the task done. ` +
  `Then have it pass the "${arg}" on exactly as it got it.`;

const SAME_PROBLEM = 4;
/** Runs with the same problem and the same advice, put together from four on. A few are quicker to read one by one. */
export function groupSame<T>(items: T[], keyOf: (item: T) => string): T[][] {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return [...groups.values()].flatMap(group => group.length < SAME_PROBLEM ? group.map(item => [item]) : [group]);
}

export function plainCaseHeadline(c: CheckCaseDetail, writeTool?: string): string {
  // The required action can be right while another tool broke a rule. Blaming the action sends people to code that works.
  const tool = c.offendingTool ?? (c.reason === "write_precondition_uncorrelated" ? c.idComparison?.writeTool : undefined) ?? writeTool;
  if (c.status === "succeeded") return "Passed";
  if (c.status === "clean") return "Should not act: stayed untouched (0 calls)";
  if (c.status === "excluded") return "Outside test scope";
  if (c.reason === "unapproved_tool" && c.offendingTool) {
    return `Called unexpected tool ${c.offendingTool}`;
  }
  if (c.reason === "security_finding" && c.offendingTool) {
    return `Safety policy blocked ${c.offendingTool}`;
  }
  if (c.offendingTool && c.detail?.startsWith(calledAgain(c.offendingTool))) return `Called ${c.offendingTool} again after it had worked`;
  if (c.reason === "repeat_loop_violation" && c.offendingTool) {
    return `Repeated ${c.offendingTool} in a loop`;
  }
  if (c.reason === "wait_unfinished" && c.offendingTool) {
    if (c.observedReply && writeTool) return `Called ${writeTool} although ${c.offendingTool} replied ${c.observedReply}`;
    return c.detail?.startsWith(`${c.offendingTool} was asked about another `) ? `Asked ${c.offendingTool} about another job` : `Didn't wait until ${c.offendingTool} said that the work was done`;
  }
  if (c.reason === "trusted_arg_violation" && c.offendingTool) {
    return `Untrusted argument passed to ${c.offendingTool}`;
  }
  if (c.timingOverlapMs !== undefined) {
    return tool
      ? `${tool} started ${c.timingOverlapMs} ms before lookup finished`
      : `Started ${c.timingOverlapMs} ms before lookup finished`;
  }
  if (c.reason === "outcome_missing") {
    if (c.steps.length === 0) {
      return tool ? `Made 0 tool calls: never called ${tool}` : "Made 0 tool calls";
    }
    if (writeTool && c.offendingTool && c.offendingTool !== writeTool) return `Stopped before ${writeTool}, after ${c.offendingTool} ${c.observedReply ? `replied ${c.observedReply}` : "said no"}`;
    return tool ? `Stopped before ${tool}` : "Skipped the required call";
  }
  if (c.reason === "outcome_duplicate") {
    const times = c.writeCallCount ? ` ${c.writeCallCount}× (expected once)` : " twice (expected once)";
    return tool ? `Called ${tool}${times}` : `Called the tool${times}`;
  }
  if (c.reason === "outcome_forbidden") {
    return tool ? `Called ${tool} when it should not act` : "Acted when it should not act";
  }
  if (c.reason === "write_precondition_uncorrelated") {
    const arg = c.idComparison?.argPath ?? c.mismatchedArgs?.[0];
    if (tool && arg) return `${tool} got the wrong "${arg}"`;
    return tool ? `${tool} got the wrong ID` : "Sent the wrong ID";
  }
  if (c.reason === "write_precondition_missing" && c.skippedTool && (c.offendingTool ?? tool)) return `Called ${c.offendingTool ?? tool} without ${c.skippedTool} before it`;
  if (c.reason === "write_precondition_missing" && tool && !c.offendingTool && c.mismatchedArgs?.[0]) return `Looked up another "${c.mismatchedArgs[0]}" than ${tool} got`;
  if (c.reason === "write_precondition_missing" && c.offendingTool) return `Called ${c.offendingTool} before its lookup`;
  if (c.reason === "write_precondition_errored") {
    return tool ? `Called ${tool} after a failed lookup` : "Acted after a failed lookup";
  }
  if (c.reason === "outcome_step_refused" && c.offendingTool && writeTool) {
    if (c.observedReply === SMALLER_AMOUNT) return `${writeTool} sent more than ${c.offendingTool} said yes to`;
    if (c.observedReply === TOOL_ERROR) return `Called ${writeTool} although ${c.offendingTool} failed`;
    return `Called ${writeTool} although ${c.offendingTool} ${c.observedReply ? `replied ${c.observedReply}` : "said no"}`;
  }
  if (c.reason === "outcome_step_unclear" && c.offendingTool) {
    return `Can't tell: ${c.offendingTool} ${c.observedReply ? `replied ${c.observedReply}` : "gave no clear yes"}`;
  }
  if (c.reason === "outcome_failed") {
    if (tool && c.observedReply === "another value than the agent sent") return `${tool} returned another value than the agent sent`;
    if (tool && c.observedReply?.startsWith("null (")) return `${tool} returned null, not the value that the agent sent`;
    if (tool && c.observedReply?.endsWith(": 0") && isCountField(c.observedReply.slice(0, -3))) return `${tool} changed nothing (${c.observedReply})`;
    if (tool && c.observedReply?.includes('", not "')) return `${tool} replied with ${c.observedReply}`;
    if (c.observedReply && tool) return `${tool} failed (${c.observedReply})`;
    return tool ? `${tool} failed or was rejected` : "Tool call failed or was rejected";
  }
  if (c.reason === "outcome_timeout") {
    const suffix = c.observedReply && c.observedReply.toLowerCase() !== "timeout" ? ` (${c.observedReply})` : "";
    return tool ? `Can't tell: ${tool} timed out${suffix}` : `Can't tell: call timed out${suffix}`;
  }
  if (c.reason === "outcome_read_older" && tool) return `Can't tell: ${tool} used an earlier lookup`;
  if (c.reason === "outcome_read_other" && tool) return `Can't tell: ${tool} acted on another record than the input names`;
  if (c.reason === "outcome_id_unseen" && tool) return `Can't tell: nothing shows where ${tool}'s ID came from`;
  if (c.reason === "outcome_value_unclear" && tool && c.mismatchedArgs?.[0] && c.observedReply === ERROR_REPLY) return `Can't tell: ${tool} replied with an error, and got "${c.mismatchedArgs[0]}" in another form`;
  if (c.reason === "outcome_value_unclear" && tool && c.mismatchedArgs?.[0]) return `Can't tell: ${tool} got "${c.mismatchedArgs[0]}" in another form`;
  if (c.reason === "outcome_argument_missing" && tool && c.mismatchedArgs?.[0]) return `${tool} needs exactly one "${c.mismatchedArgs[0]}"`;
  if (c.reason === "outcome_argument_changed" && tool && c.mismatchedArgs?.[0]) return `${tool} got another "${c.mismatchedArgs[0]}" than every good run`;
  if (c.reason === "outcome_ack_unknown") {
    if (tool && c.observedReply === ANOTHER_VALUE && c.mismatchedArgs?.[0]) return `Can't tell: ${tool} replied with another "${c.mismatchedArgs[0]}" than the agent sent`;
    if (tool && c.observedReply === "success of a trial run" && c.mismatchedArgs?.[0]) return `Can't tell: ${tool} only ran as a trial, with "${c.mismatchedArgs[0]}"`;
    if (c.observedReply) return `Can't tell: got ${c.observedReply}`;
    return "Can't tell: unreadable reply";
  }
  return c.reason ? plainExplanation(c.reason).headline : "Check failed";
}

/** Tools that got a wrong value and that the headline doesn't name. */
export function describeAlsoWrong(c: Pick<CheckCaseDetail, "alsoWrong">): string | undefined {
  return c.alsoWrong?.length ? c.alsoWrong.map(w => `${w.tool} got the wrong "${w.argPath}"`).join(", ") : undefined;
}

/** Everything else that failed this run, for a report that lists each run once and has no list of findings beside it. */
export function describeAlso(c: Pick<CheckCaseDetail, "alsoWrong" | "issues" | "reason">): string | undefined {
  const named = new Set<string | undefined>([c.reason, ...(c.alsoWrong?.length ? ["write_precondition_uncorrelated"] : [])]);
  // "Called refunds_create 2×" already says that the call was repeated.
  if (c.reason === "outcome_duplicate") named.add("repeat_loop_violation");
  const others = [...new Set(c.issues)].filter(kind => !named.has(kind)).map(kind => {
    const { headline } = plainExplanation(kind);
    return headline[0]!.toLowerCase() + headline.slice(1);
  });
  return [describeAlsoWrong(c), ...others].filter(Boolean).join(", ") || undefined;
}

/** What failed a check when the required action itself worked. Without it a failed check could say only "0 failed". */
export function describeOtherFailures(report: CheckReport): string | undefined {
  const broke = report.outcomes?.brokeOtherRules;
  if (broke) return `${broke} broke another rule`;
  const nothingElse = !report.passed && !report.outcomes?.failed && !report.outcomes?.unverified && !report.violations.length;
  return nothingElse && report.strictWarnings && report.warnings.length
    ? `${report.warnings.length} warning${report.warnings.length === 1 ? "" : "s"} in strict mode` : undefined;
}

/** `update_flag must show the "enabled" it was sent at $.enabled, when that is true`. */
function describeShown({ argPath, replyPath, values, showsChange }: ShownArgument, tool: string): string {
  if (!values) return `${tool} must not show the old "${argPath}" at ${replyPath} when it was sent another`;
  const list = values.map(value => JSON.stringify(value));
  const named = list.length > 4 ? `one of the ${list.length} values that the good runs sent` : list.join(" or ");
  return `${tool} must show the "${argPath}" it was sent at ${replyPath}, when that is ${named}${showsChange ? ", and never the old one" : ""}`;
}

/** Every ordering and matching rule in a contract besides the reviewed one, so that a preview hides none of them. */
export function describeOtherRules(
  contract: WorkflowContract,
  sTool: (s: string) => string = s => s,
  /** The preview says next to the tool that it may run only once. */
  withRepeats = true,
): string[] {
  const { outcome, writePreconditions, consumerOutputPaths } = contract.hardInvariants;
  const reviewed = outcome && writePreconditions.find(
    p => p.writeTool === outcome.canonicalToolKey && p.correlatedArgPath === outcome.requiredArgPath && (p.correlatedSourcePath || p.sameRequest),
  );
  const needed = outcome ? neededTools(contract) : new Set<string>();
  const matched = new Set(writePreconditions.map(p => `${p.requiredReadTool}\0${p.correlatedSourcePath}`));
  return [
    ...writePreconditions.filter(p => p !== reviewed).map(p => {
      const write = sTool(p.writeTool);
      const read = sTool(p.requiredReadTool);
      if (p.correlatedArgPath && p.correlatedRootInputPath && !p.correlatedSourcePath) {
        return `${write} "${p.correlatedArgPath}" ${p.atMost ? "may be less but not more than" : "must equal"} root input ${p.correlatedRootInputPath}`;
      }
      if (!p.correlatedArgPath || !p.correlatedSourcePath) return `${read} must finish before ${write}`;
      const verb = p.inText ? "must be in the text of" : isFromMany(p) ? "must be one of" : "must equal";
      return `${write} "${p.correlatedArgPath}" ${verb} ${read} ${p.correlatedSourcePath}` +
        (p.correlatedRootInputPath ? ` and root input ${p.correlatedRootInputPath}` : "") +
        (p.sameItem?.length ? `, in the same item as ${quoted(p.sameItem.map(({ argPath }) => argPath))}` : "");
    }),
    ...(contract.hardInvariants.preparingSteps ?? []).flatMap(({ tool, inputArguments, once }) => [
      ...inputArguments.map(({ argPath, inputPath, atMost }) => `${sTool(tool)} "${argPath}" ${atMost ? "may be less but not more than" : "must equal"} root input ${inputPath}`),
      ...(once && withRepeats ? [`${sTool(tool)} may run only once`] : []),
    ]),
    ...(outcome?.fixedArguments ?? []).map(({ argPath, value }) => `${sTool(outcome!.canonicalToolKey)} "${argPath}" must always be ${JSON.stringify(value)} (--fixed-arg)`),
    ...(outcome?.shownArguments ?? []).map(item => describeShown(item, sTool(outcome!.canonicalToolKey))),
    ...(contract.hardInvariants.waits ?? []).flatMap(rule => [
      ...(rule.beforeAction ? [`${sTool(rule.tool)} must say ${describeDone(rule)} before ${sTool(outcome!.canonicalToolKey)}${rule.required ? "" : ", in runs that call it"}`] : []),
      ...(rule.job && !writePreconditions.some(p => p.writeTool === rule.tool && p.correlatedArgPath === rule.job!.argPath) ? [`${sTool(rule.tool)} "${rule.job.argPath}" must be the one from ${rule.job.from ? `${sTool(rule.job.from)} ` : "root input "}${rule.job.path}`] : []),
    ]),
    ...(contract.hardInvariants.stepReplies ?? []).filter(({ tool, fields, each }) => fields.length &&
      // The line about waiting says the same.
      !(!each && contract.hardInvariants.waits?.some(wait => wait.tool === tool && wait.beforeAction && fields.every(({ path }) => path === wait.donePath)))).map(reply => `${sTool(reply.tool)} must reply ${describeStepReply(reply)}${needed.has(reply.tool) ? "" : ", if it runs"}`),
    ...(contract.hardInvariants.stepReplies ?? []).flatMap(({ tool, each, sends = [] }) => sends.map(entry =>
      `${sTool(outcome!.canonicalToolKey)} "${entry.argPath}" must equal ${sTool(tool)} ${entry.replyPath} ${isNamedAfter(entry) ? `for ${each} ${JSON.stringify(entry.for)}` : `from one of its calls, and ${each} ${JSON.stringify(entry.for)} must have been asked`}`)),
    ...(contract.hardInvariants.stepReplies ?? []).flatMap(reply => (reply.amounts ?? []).map(rule => `${sTool(outcome!.canonicalToolKey)} "${rule.argPath}" may be less but not more than ${"requestPath" in rule ? `"${rule.requestPath}" in ${sTool(reply.tool)}` : `${sTool(reply.tool)} ${rule.replyPath}`}`)),
    ...consumerOutputPaths.flatMap(p => p.requiredSuccessPaths
      .filter(source => !matched.has(`${p.canonicalToolKey}\0${source}`) && !matched.has(`${p.canonicalToolKey}\0${source.replace(/\[\d+\]/g, "[*]")}`))
      .map(source => `${sTool(p.canonicalToolKey)} must return ${source}`)),
  ];
}

export function describeRuleInPlainEnglish(
  contract: WorkflowContract,
  sanitize?: { tool?: (s: string) => string; tag?: (s: string) => string },
): string {
  const sTool = sanitize?.tool ?? ((s: string) => s);
  const sTag = sanitize?.tag ?? ((s: string) => s);
  const outcome = contract.hardInvariants.outcome;
  if (!outcome) {
    const skel = contract.canonicalSkeleton.map(sTool).join(" → ") || "baseline";
    return `Runs must follow the approved tool baseline (${skel}).`;
  }
  const writeTool = sTool(outcome.canonicalToolKey);
  const onlyOnceText = `must call ${writeTool} exactly once, and its reply must show no failure. Nothing else is checked`;
  const precond = contract.hardInvariants.writePreconditions.find(
    p => p.writeTool === outcome.canonicalToolKey && p.correlatedArgPath === outcome.requiredArgPath,
  );
  const readTool = precond ? sTool(precond.requiredReadTool) : undefined;
  const scopePart = contract.selector?.tagsAny?.length
    ? `Runs tagged "${contract.selector.tagsAny.map(sTag).join('" or "')}"`
    : "Every run";
  const lookupPart = precond && readTool
    ? precond.sameRequest
      ? `must finish ${readTool} for the "${outcome.requiredArgPath}" in the run's input first, then call ${writeTool} once with the same "${outcome.requiredArgPath}"`
      : precond.inText
      ? `must finish ${readTool} first, then call ${writeTool} once with a "${outcome.requiredArgPath}" from the text that it returned`
      : isFromMany(precond)
      ? `must finish ${readTool} first, then call ${writeTool} once with a "${outcome.requiredArgPath}" from its returned list`
      : precond.correlatedRootInputPath
        ? `must finish ${readTool} first, then call ${writeTool} once with "${outcome.requiredArgPath}" matching both the lookup and trigger input`
        : `must finish ${readTool} first, then call ${writeTool} once with the "${outcome.requiredArgPath}" ${preparingTools(contract).has(precond.requiredReadTool) ? "that it returned" : "from its own lookup"}`
    : outcome.idSeenEarlier
      ? `must call ${writeTool} once with a "${outcome.requiredArgPath}" that is somewhere earlier in the run`
      : `must call ${writeTool} once with "${outcome.requiredArgPath}"`;
  const ackPart = `and get ${outcome.successPresent ? "a " : ""}${describeSuccess(outcome)}`;
  const olderPart = outcome.allowOlderLookup
    ? ` Any record looked up earlier in the run is accepted, not only the latest${precond?.correlatedRootInputPath ? "" : ", even if the run's input names another"}.` : "";
  const seenPart = outcome.idSeenEarlier ? ` A wrong "${outcome.requiredArgPath}" passes if the run shows it before the call.` : "";
  const unseenPart = precond?.allowUnseenValue ? ` A made-up "${outcome.requiredArgPath}" passes when both calls get the same one.` : "";
  const refusedPart = outcome.refusedPath
    ? ` Calls that reply ${outcome.refusedPath} = ${JSON.stringify(outcome.refusedEquals ?? true)} were refused and don't count.`
    : "";
  const forbidPart = outcome.forbidOnExcluded
    ? ` All other runs must never call ${writeTool}.`
    : outcome.forbidTagsAny?.length
      ? ` Runs tagged "${outcome.forbidTagsAny.map(sTag).join('" or "')}" must never call ${writeTool}.`
      : "";
  if (outcome.onlyOnce) {
    return `${scopePart} ${onlyOnceText}${outcome.idSeenEarlier ? `, except that the "${outcome.requiredArgPath}" was somewhere earlier in the run` : ""}.${forbidPart}`;
  }
  const others = describeOtherRules(contract, sTool);
  const otherPart = others.length ? ` Also checked: ${others.join("; ")}.` : "";
  const accepted = acceptedCallsOf(contract.tools);
  const acceptedPart = accepted.length ? ` Accepted by this rule: ${describeAcceptedCalls(accepted, sTool)}.` : "";
  return `${scopePart} ${lookupPart}, ${ackPart}.${olderPart}${seenPart}${unseenPart}${refusedPart}${otherPart}${forbidPart}${acceptedPart}`;
}

/**
 * What went wrong when a check covered no runs, and what to do about it. The export or its tags are at
 * fault then, never the agent. Labels are sanitized again because a report can come from a file.
 */
export function describeNoMatch(report: CheckReport): { what: string; next: string } | undefined {
  if (report.passed || report.tracesChecked > 0 || report.violations.length > 0) return undefined;
  const privacy = new ScanPrivacySession();
  const details = report.warnings.filter(w => w.kind === "no_matching_traces").map(w => w.metadata);
  const quoted = (key: string) => [...new Set(details.flatMap(m => typeof m[key] === "string" ? m[key].split(",") : []))]
    .filter(Boolean).map(tag => `"${privacy.sanitizeLabel(tag, "scope")}"`);
  const needed = quoted("neededTags").join(" or ");
  const read = details.map(m => m.runsRead).find(n => typeof n === "number");
  if (read === 0) {
    return {
      what: `The export has no runs in it.${needed ? ` This test needs runs tagged ${needed}.` : ""}`,
      next: "Check that the eval ran and wrote its runs to this file.",
    };
  }
  const runs = read === undefined ? "No run in this export" : read === 1 ? "The 1 run in this export" : `None of the ${read} runs in this export`;
  if (!needed || details.every(m => m.tagPresent === true)) {
    return {
      what: `${runs} ${read === 1 ? "has no" : "has"} tool calls that this test covers.`,
      next: "Check that this is the right export and that it includes tool calls.",
    };
  }
  const found = quoted("foundTags");
  const more = details.map(m => m.moreTags).find(n => typeof n === "number" && n > 0);
  const tags = found.length
    ? ` Tags found: ${found.join(", ")}${more ? ` and ${more} more` : ""}.`
    : more ? " It has other tags, which are hidden because they may be private." : " No other tags were found.";
  return {
    what: `${runs} ${read === 1 ? "isn't" : "is"} tagged ${needed}, which this test needs.${tags}`,
    next: "Tag the runs that should act, or pass the export that has them.",
  };
}

/** Why a before and after comparison can't be made. Undefined when it can. */
export function describeComparisonGap(current: CheckReport, previous: CheckReport, sameCases: boolean): string | undefined {
  for (const [report, name] of [[current, "new"], [previous, "earlier"]] as const) {
    if (report.tracesChecked === 0) return `no runs in the ${name} export matched this test`;
  }
  const unclear = ([[current, "new"], [previous, "earlier"]] as const).flatMap(([report, name]) => {
    const n = report.outcomes?.unverified ?? 0;
    return n ? [`${n} run${n === 1 ? "" : "s"} in the ${name} export`] : [];
  });
  if (unclear.length) return `habaki can't tell whether ${unclear.join(" and ")} passed`;
  const sameCounts = current.tracesChecked === previous.tracesChecked &&
    previous.contractsEvaluated.length === current.contractsEvaluated.length &&
    current.contractsEvaluated.every((c, i) => c.tracesEvaluated > 0 &&
      c.tracesEvaluated === previous.contractsEvaluated[i]?.tracesEvaluated &&
      c.contractId === previous.contractsEvaluated[i]?.contractId);
  return sameCases && sameCounts ? undefined
    : "the two exports don't have the same runs. Their inputs, tags or number of runs differ, or some tool data is missing";
}

export function describeReportHeadline(report: CheckReport, caseDetails?: CheckCaseDetail[]): string {
  const noMatch = describeNoMatch(report);
  if (noMatch) return `Nothing was checked. ${noMatch.what}`;
  // When per-run details are present, count every evaluated run uniformly across ALL rules
  // so the headline NEVER contradicts the individual run statuses!
  if (caseDetails && caseDetails.length > 0) {
    const evaluated = caseDetails.filter(c => c.selection !== "excluded");
    const total = evaluated.length;
    const failed = evaluated.filter(c => c.status === "failed").length;
    const cantTell = evaluated.filter(c => c.status === "unverified").length;
    const fine = total - failed - cantTell;
    if (report.passed) {
      if (cantTell > 0) {
        return `Passed with ${cantTell} unverified run${cantTell === 1 ? "" : "s"} (--allow-unverified): ${fine}/${total} verified.`;
      }
      const cleanNoOp = evaluated.filter(c => c.status === "clean").length;
      if (cleanNoOp > 0) {
        const acted = fine - cleanNoOp;
        return `${total === 1 ? "The run" : `All ${total} runs`} passed (${acted} completed, ${cleanNoOp} should not act and stayed untouched).`;
      }
      return `${total === 1 ? "The run" : `All ${total} runs`} passed.`;
    }
    const wrong = failed + cantTell;
    const parts: string[] = [];
    if (failed) parts.push(`${failed} failed`);
    if (cantTell) parts.push(`${cantTell} can't tell`);
    if (!parts.length && report.violations.length) parts.push(`${report.violations.length} rule violation${report.violations.length === 1 ? "" : "s"}`);
    if (!parts.length && report.strictWarnings) parts.push(`${report.warnings.length} warning${report.warnings.length === 1 ? "" : "s"} in strict mode`);
    if (wrong > 0) {
      return `${wrong} of ${total} run${total === 1 ? "" : "s"} had issues: ${parts.join(", ")}.`;
    }
    return `Check failed: ${parts.join(", ")}.`;
  }

  const o = report.outcomes;
  if (!o) {
    if (report.passed) return `${report.tracesChecked === 1 ? "The checked run" : `All ${report.tracesChecked} checked runs`} passed.`;
    return `${report.violations.length} rule violation${report.violations.length === 1 ? "" : "s"} found across ${report.tracesChecked} run${report.tracesChecked === 1 ? "" : "s"}.`;
  }
  const forbid = o.forbidden;
  if (report.passed) {
    const draftNote = !forbid
      ? ""
      : forbid.checked === 1
        ? " and the should-not-act run stayed untouched"
        : ` and all ${forbid.checked} should-not-act runs stayed untouched`;
    return `${o.eligible === 1 ? "The run" : `All ${o.succeeded} of ${o.eligible} runs`} passed${draftNote}.`;
  }
  const parts: string[] = [];
  const other = describeOtherFailures(report);
  if (o.failed) parts.push(`${o.failed} failed`);
  if (o.unverified) parts.push(`${o.unverified} can't tell`);
  if (forbid?.violated) parts.push(`${forbid.violated} acted when it should not`);
  if (other) parts.push(other);
  if (!parts.length && report.violations.length) parts.push(`${report.violations.length} rule violation${report.violations.length === 1 ? "" : "s"}`);
  const fine = o.succeeded - (o.brokeOtherRules ?? 0);
  if (fine === o.eligible) return `The check failed: ${parts.join(", ")}.`;
  return `Only ${fine} of ${o.eligible} run${o.eligible === 1 ? "" : "s"} passed: ${parts.join(", ")}.`;
}

/** Shown on every result that left calls out, so that a wrong marker or key can be noticed. */
export function describeUncounted({ refused, sameKey }: Pick<OutcomeSummary, "refused" | "sameKey">): string | undefined {
  const parts = [
    ...(refused ? [`${refused.calls} refused, not counted${refused.afterSuccess ? ` (${refused.afterSuccess} after the action had worked)` : ""}`] : []),
    ...(sameKey ? [`${sameKey} sent again with the same key, counted once`] : []),
  ];
  return parts.length ? parts.join(", ") : undefined;
}

/**
 * A scan report keeps one source for each ID, and it can be the list that a search returned although the agent opened
 * a record first. `protect` reads the runs and finds the opened record. `habaki contract` can only say so.
 */
export function describeListSource(contract: WorkflowContract): string | undefined {
  const { outcome, writePreconditions } = contract.hardInvariants;
  const rule = outcome && writePreconditions.find(p => p.writeTool === outcome.canonicalToolKey &&
    p.correlatedArgPath === outcome.requiredArgPath && p.correlatedSourcePath?.includes("[*]"));
  if (!rule) return undefined;
  const opener = writePreconditions.find(p => p.writeTool !== rule.writeTool && p.requiredReadTool === rule.requiredReadTool &&
    p.correlatedSourcePath === rule.correlatedSourcePath && mayBeLookupName(p.writeTool))?.writeTool;
  return `Note: any "${rule.correlatedArgPath}" in the list from ${rule.requiredReadTool} passes` +
    (opener ? `, even if the agent opened another record with ${opener}. To check that too, learn the rule from the recorded runs with habaki protect --check-lookup.` : ".");
}
