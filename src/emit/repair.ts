import { describeCaseValueChanges, listCases } from "./case-values.js";
import { unexpectedWrites } from "./unexpected-writes.js";
import { describeAcceptedCalls } from "../analyze/accepted-calls.js";
import { explainCaseLabels, isHiddenCaseLabel, isPublicCaseLabel, type CaseLabelNotes } from "../analyze/case-names.js";
import { plural } from "../messages.js";
import { markdownSentence, printable } from "../safe-text.js";
import { formatUsd } from "../analyze/cost.js";
import { isRedacted, ScanPrivacySession } from "../analyze/redact.js";
import { canonicalJson } from "../analyze/retries.js";
import { SMALLER_AMOUNT, STOPPED_AFTER_NO } from "../analyze/step-replies.js";
import { inspectAndParseIo } from "../ingest/normalizer.js";
import type {
  BehavioralContractFile,
  CheckCaseDetail,
  CheckReport,
  CheckViolation,
  CheckWarning,
  OutcomeFailureReason,
  OutcomeUnverifiedReason,
} from "../ir/contract.js";
import type { NormalizedTrace } from "../ir/trace.js";
import type { EfficiencySummary } from "../ir/workflow.js";
import type { ReportDiff } from "./diff.js";
import { findingTitles } from "./labels.js";
import {
  describeAlsoWrong, describeComparisonGap, describeNoMatch, describeOtherFailures, describeRuleInPlainEnglish, ERROR_REPLY, errorReplyFix, groupSame, overlapFix, plainCaseHeadline, plainExplanation,
} from "./plain-english.js";

function hasMaskedInput(value: unknown): boolean {
  if (value == null || typeof value !== "object") return isRedacted(value);
  return Object.values(value).some(hasMaskedInput);
}

// Match case inputs in memory. Never persist the inputs, tags or equality keys.
// Reordered JSON keys and reruns with fresh trace IDs should compare equally.
export function sameEvaluationCases(before: NormalizedTrace[], after: NormalizedTrace[]): boolean {
  if (before.length === 0 || before.length !== after.length) return false;
  const privacy = new ScanPrivacySession();
  const counts = new Map<string, number>();
  function key(t: NormalizedTrace) {
    if (t.rootInput == null || t.telemetryMode !== "full_io" ||
        hasMaskedInput(t.rootInput) || inspectAndParseIo(t.rootInput).truncated ||
        t.steps.some(s => s.ioTruncated || s.ioOmittedReason || s.responsePairingAmbiguous || s.hasIoPayload === false) ||
        (typeof t.rootInput === "string" && !t.rootInput.trim()) ||
        (typeof t.rootInput === "object" && Object.keys(t.rootInput).length === 0)) return null;
    return privacy.hmacHex(canonicalJson([t.rootInput, [...t.tags].sort()]));
  }
  for (const t of before) {
    const id = key(t);
    if (!id) return false;
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  for (const t of after) {
    const id = key(t);
    if (!id || !counts.has(id)) return false;
    const remaining = counts.get(id)! - 1;
    if (remaining === 0) counts.delete(id);
    else counts.set(id, remaining);
  }
  return counts.size === 0;
}

type Finding = CheckViolation | CheckWarning;

const repairs: Record<Finding["kind"], string> = {
  outcome_missing: "Check for an early return after the lookup. Await the required call before reporting completion and test the branch that skipped it. If the agent was right to stop, tag the run as one that must not act.",
  outcome_duplicate: "Ensure only one branch dispatches the action. Use an idempotency key where supported and test two triggers for the same case.",
  outcome_failed: "Propagate a failed acknowledgement to the caller. Mock a rejection and verify that the agent reports an incomplete task.",
  outcome_argument_missing: "Pass the argument from the lookup or the run's input, and check that the field wasn't renamed. Reject empty values before dispatch.",
  outcome_argument_changed: "Find out why the agent sent another value. If other values can be right, learn the rule again without --fixed-arg.",
  outcome_step_refused: "Read the reply of the earlier step, such as an approval, and stop when it isn't a yes. Test the agent with a refusal.",
  outcome_forbidden: "Guard the write behind the branch condition so excluded/no-op cases (such as drafts) never invoke it, and test zero writes on those cases.",
  outcome_timeout: "The write may have committed. Verify the destination before any retry. Test a timeout after a successful commit.",
  outcome_trace_unknown: "Wait for the evaluation to finish and export the completed trace with a status.",
  outcome_evidence_unavailable: "Confirm the exporter pairs calls with results and preserves the required fields locally. Keep sensitive values out of shared artifacts.",
  outcome_ack_unknown: "Compare the tool's reply with what the rule expects. If the rule accepts any text there, learn it again with habaki protect, because an error is text too. Otherwise have the mocked tool return the expected field, and keep it in the local export.",
  outcome_read_unknown: "Run the check locally to see which part of the recording is missing: the lookup's reply, the run's input, or the start and end times.",
  outcome_read_older: "Check which record the run was about. If the earlier lookup is right, name the record in a field of the run's input, or learn the rule again with --allow-older-lookup.",
  outcome_read_other: "Check which record the run was about. If the write is right, add its record to the run's input as a field of its own, or learn the rule again with --allow-older-lookup.",
  outcome_id_unseen: "Find where the agent got the ID. If it guessed, have it use one that a tool returned. If it is right, record where it came from, such as in the run's input.",
  outcome_value_unclear: "Write the value in the same form as the lookup or the input has it, or convert it in the tool's own code after the call is recorded.",
  outcome_step_unclear: "Read the reply of the earlier step in the trace. If it is a no, have the agent stop. If it is a yes, add the run to the good runs and learn the rule again.",
  write_precondition_missing: "Run the required lookup before the call that needs its result. Test that the call isn't made without it.",
  write_precondition_errored: "Stop when a required lookup fails. Add a failing lookup to the mock evaluation.",
  write_precondition_uncorrelated: "Bind the argument to the successful lookup result. Test with two different record IDs to catch stale values.",
  unapproved_tool: "Find the new tool call in the agent or connector. Remove it or have its permissions reviewed separately.",
  repeat_loop_violation: "Add a stop condition for repeated requests with identical arguments. Test a result that makes no progress. If the tool only reads, mark it read-only and verified in the --config policy, or raise maxExactRepeats for it in the contract.",
  wait_unfinished: "Poll the job until its status check reports the finished state, and stop when the job fails. Test a mock that stays unfinished for several polls.",
  transient_retry_exceeded: "Bound retries for transient errors and stop on permanent failures. Simulate a persistent error.",
  unverified_retry_after_error: "Check whether the first attempt committed before issuing another write. Test a timeout after a successful commit. If the tool only reads, mark it read-only and verified in the --config policy.",
  consumer_output_path_missing: "Restore the expected response field or update the consumer and its tests together. Check the schema on successful responses.",
  security_finding: "Review the affected call locally, restrict what the connector may access, and add a negative test for this policy.",
  trusted_arg_violation: "Take the restricted argument from validated input. Test that tool output cannot override it.",
  byte_ceiling_regression: "Project only consumed fields or paginate large results. Verify that the consumer still receives each required field.",
  latency_ceiling_regression: "Use a timed mock to isolate stalls. Bound waits and test that a timeout leaves the task incomplete.",
  unexpected_write: "Check in the trace whether this call was right. If it wasn't, fix the agent. To make such a call fail, learn the rule again with habaki protect --check-lookup --strict.",
  repeated_lookup: "Keep the first reply and use it again. Stop a loop after a fixed number of tries.",
  new_optional_tool: "Review why this path now uses another tool and whether its permissions are necessary.",
  first_step_unchecked: "Learn the rule again from the good runs, so that it also covers the tool that makes the record.",
  list_items_unchecked: "Learn the rule again with habaki protect --check-lookup, so that it compares which item of the list each value comes from. Test a mock that returns two items.",
  no_matching_traces: "Check the evaluation export, case selection and agent scope. Include a known eligible case.",
};

const outcomeLabels = {
  outcome_missing: ["failed", "Required call missing"],
  outcome_duplicate: ["failed", "Required call repeated"],
  outcome_failed: ["failed", "Call failed or returned a negative acknowledgement"],
  outcome_argument_missing: ["failed", "Required argument missing or empty"],
  outcome_argument_changed: ["failed", "An argument that never changes had another value"],
  outcome_step_refused: ["failed", "An earlier step said no, and the action still ran"],
  write_precondition_missing: ["failed", "Required lookup missing before the write"],
  write_precondition_errored: ["failed", "Required lookup failed"],
  write_precondition_uncorrelated: ["failed", "Write argument did not match the lookup"],
  outcome_timeout: ["unverified", "Timeout left the result uncertain"],
  outcome_trace_unknown: ["unverified", "Trace status unknown"],
  outcome_evidence_unavailable: ["unverified", "Call evidence missing, incomplete or ambiguous"],
  outcome_ack_unknown: ["unverified", "The reply doesn't show whether it worked"],
  outcome_read_unknown: ["unverified", "Could not verify the required lookup"],
  outcome_read_older: ["unverified", "Write argument came from an earlier lookup, not the latest"],
  outcome_read_other: ["unverified", "Write argument came from a lookup that the run's input didn't ask for"],
  outcome_id_unseen: ["unverified", "Nothing in the run shows where the write argument came from"],
  outcome_value_unclear: ["unverified", "Write argument is in another form than its source, and may be another value"],
  outcome_step_unclear: ["unverified", "An earlier step's reply doesn't clearly say yes"],
} satisfies Record<OutcomeFailureReason, ["failed", string]> & Record<OutcomeUnverifiedReason, ["unverified", string]>;

/** Saved reports may contain arbitrary keys. Only reviewed outcome reasons have guidance. */
export function outcomeRepair(key: string) {
  if (!Object.hasOwn(outcomeLabels, key)) return;
  const kind = key as keyof typeof outcomeLabels;
  const [status, label] = outcomeLabels[kind];
  return { kind, status, label, advice: repairs[kind] };
}

function findingName(f: Finding): string {
  const kind = f.metadata.findingKind;
  if (f.kind === "security_finding" && typeof kind === "string" && Object.hasOwn(findingTitles, kind)) {
    return findingTitles[kind as keyof typeof findingTitles];
  }
  return f.kind;
}

export interface CheckComparison {
  previous: CheckReport;
  sameCases: boolean;
}

export interface CheckMarkdownOptions {
  caseDetails?: CheckCaseDetail[];
  contractFile?: BehavioralContractFile;
  /** Optional display path for the verify snippet (defaults to "review/contract.json"). */
  contractPath?: string;
  /** Optional baseline diff attached to a unified check --baseline gate. */
  diff?: ReportDiff;
  /** Authoritative diff gate verdict (respects --allow-performance-drift). */
  diffFailing?: boolean;
  /** Whether --allow-performance-drift was active on the gate. */
  allowPerformanceDrift?: boolean;
  caseNotes?: CaseLabelNotes;
  /** Optional extra verify CLI flags (e.g. "--config policy.json" or "--no-config"). */
  verifyPolicyFlag?: string;
}

export interface CheckPrCommentOptions extends CheckMarkdownOptions {
  comparison?: CheckComparison;
  diff?: ReportDiff;
  diffFailing?: boolean;
  allowPerformanceDrift?: boolean;
  efficiency?: EfficiencySummary;
}

/** Privacy-safe sanitizer for diff regression reasons (redacts sensitive tool names). */
export function sanitizeDiffRegressionReason(
  reason: string,
  privacy = new ScanPrivacySession(),
): string {
  if (reason.startsWith("tool:")) {
    const parts = reason.split(":");
    const tool = parts[1] ? privacy.sanitizeLabel(parts[1], "tool") : "tool";
    return `tool:${tool}:${parts.slice(2).join(":")}`;
  }
  if (reason.startsWith("new_high_security:")) {
    const parts = reason.split(":");
    const tool = parts[2] ? privacy.sanitizeLabel(parts[2], "tool") : "tool";
    return `new_high_security:${parts[1] ?? "finding"}:${tool}`;
  }
  return reason;
}

export interface SanitizedCaseSummary {
  traceIndex: number;
  caseLabel: string;
  selection: CheckCaseDetail["selection"];
  status: CheckCaseDetail["status"];
  reason?: string;
  headline: string;
  evidence?: string;
  timingOverlapMs?: number;
  idComparison?: {
    readTool: string;
    writeTool: string;
    argPath?: string;
    lookupToken: string;
    writeToken: string;
    matchedCaseLabel?: string;
  };
  fix?: string;
}

const UNVERIFIED_OUTCOME_KINDS = new Set<string>([
  "outcome_timeout",
  "outcome_trace_unknown",
  "outcome_evidence_unavailable",
  "outcome_ack_unknown",
  "outcome_read_unknown",
  "outcome_read_older",
  "outcome_read_other",
  "outcome_id_unseen",
  "outcome_value_unclear",
  "outcome_step_unclear",
]);

const SAFE_ID_TOKEN_RE = /^(?:ID|value) [A-Z]{1,3}$/;
const SAFE_FIELD_PATH_RE = /^[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*$/;
const SAFE_OBSERVED_REPLY_RE =
  /^(?:HTTP [1-5]\d{2}|refused|reply differs from the good runs|text that could be an error|error text|an ID beside an error|success beside an error|success beside another value than the agent sent|success beside a failed status|success, but nothing changed|success of a trial run|another value than the agent sent|a smaller amount|a record, but the agent sent no value to compare|timeout|tool error|rate limit|auth error|validation error|network error|permission error|not found|conflict|string "(?:true|false)" \(expected [a-zA-Z0-9 _"-]{1,40}\)|(?:missing|null|redacted|string|number|boolean|object|undefined) \(expected [a-zA-Z0-9 _"-]{1,40}\)|[a-zA-Z_]\w*: (?:true|false|-?\d{1,6}|"" \(empty\)|"[a-zA-Z][a-zA-Z0-9_-]{0,31}"(?:, not "[a-zA-Z][a-zA-Z0-9_-]{0,31}")?))$/;

function isBlockingUnverified(w: CheckWarning): boolean {
  return UNVERIFIED_OUTCOME_KINDS.has(w.kind) && w.metadata.blocking !== false;
}

/** The label again if results may show it, or else the run's position. Never leak raw trace IDs or PII. */
export function safePublicCaseLabel(label: string | undefined, traceIndex: number, showCaseNames = false): string {
  if (label && isPublicCaseLabel(label, showCaseNames)) return label;
  return `Case #${Math.max(1, Math.trunc(traceIndex) + 1)}`;
}

function safeObservedReply(reply: string | undefined, privacy: ScanPrivacySession): string | undefined {
  if (!reply || !SAFE_OBSERVED_REPLY_RE.test(reply)) return undefined;
  const colonIdx = reply.indexOf(":");
  if (colonIdx > 0) {
    const field = reply.slice(0, colonIdx);
    if (privacy.sanitizePathSegment(field) !== field) return undefined;
  }
  return reply;
}

/** A field path that is safe to publish, or undefined. */
export function safeArgPath(argPath: string | undefined, privacy: ScanPrivacySession): string | undefined {
  if (!argPath || !SAFE_FIELD_PATH_RE.test(argPath)) return undefined;
  for (const part of argPath.split(".")) {
    if (privacy.sanitizePathSegment(part) !== part) return undefined;
  }
  return argPath;
}

/** Produce a strictly privacy-safe summary of one case detail for Markdown, prompts, PR comments, and MCP. */
export function sanitizeCaseSummary(
  c: CheckCaseDetail,
  contractFile: BehavioralContractFile | undefined,
  privacy: ScanPrivacySession,
): SanitizedCaseSummary {
  const primary = contractFile?.contracts[0];
  const outcome = primary?.hardInvariants.outcome;
  const writeTool = outcome?.canonicalToolKey ? privacy.sanitizeLabel(outcome.canonicalToolKey, "tool") : undefined;
  const caseLabel = safePublicCaseLabel(c.caseLabel, c.traceIndex, contractFile?.showCaseNames);
  const reason = c.reason && Object.hasOwn(repairs, c.reason) ? (c.reason as Finding["kind"]) : undefined;
  const offendingTool = c.offendingTool ? privacy.sanitizeLabel(c.offendingTool, "tool") : undefined;
  const alsoWrong = c.alsoWrong?.map(w => ({ tool: privacy.sanitizeLabel(w.tool, "tool"), argPath: safeArgPath(w.argPath, privacy) ?? "value" }));
  const observedReply = safeObservedReply(c.observedReply, privacy);
  const timingOverlapMs =
    typeof c.timingOverlapMs === "number" && Number.isFinite(c.timingOverlapMs) && c.timingOverlapMs > 0
      ? c.timingOverlapMs
      : undefined;
  const writeCallCount =
    typeof c.writeCallCount === "number" && Number.isFinite(c.writeCallCount) && c.writeCallCount > 0
      ? Math.trunc(c.writeCallCount)
      : undefined;

  let idComparison: SanitizedCaseSummary["idComparison"];
  if (
    c.idComparison &&
    SAFE_ID_TOKEN_RE.test(c.idComparison.lookupToken) &&
    SAFE_ID_TOKEN_RE.test(c.idComparison.writeToken)
  ) {
    const matched =
      c.idComparison.matchedCaseLabel && isPublicCaseLabel(c.idComparison.matchedCaseLabel, contractFile?.showCaseNames)
        ? c.idComparison.matchedCaseLabel
        : undefined;
    const arg = safeArgPath(c.idComparison.argPath, privacy);
    idComparison = {
      readTool: privacy.sanitizeLabel(c.idComparison.readTool, "tool"),
      writeTool: privacy.sanitizeLabel(c.idComparison.writeTool, "tool"),
      ...(arg ? { argPath: arg } : {}),
      lookupToken: c.idComparison.lookupToken,
      writeToken: c.idComparison.writeToken,
      ...(matched ? { matchedCaseLabel: matched } : {}),
    };
  }

  const mismatchedArgs = c.mismatchedArgs?.flatMap(arg => safeArgPath(arg, privacy) ?? []);

  const sanitizedSteps = c.steps.map(s => ({
    ...s,
    canonicalToolKey: privacy.sanitizeLabel(s.canonicalToolKey, "tool"),
  }));

  const sanitizedDetail: CheckCaseDetail = {
    traceIndex: c.traceIndex,
    caseLabel,
    selection: c.selection,
    status: c.status,
    ...(reason ? { reason } : {}),
    ...(offendingTool ? { offendingTool } : {}),
    ...(alsoWrong?.length ? { alsoWrong } : {}),
    ...(observedReply ? { observedReply } : {}),
    ...(writeCallCount !== undefined ? { writeCallCount } : {}),
    ...(timingOverlapMs !== undefined ? { timingOverlapMs } : {}),
    ...(idComparison
      ? {
          idComparison: {
            readTool: idComparison.readTool,
            readPath: "",
            writeTool: idComparison.writeTool,
            argPath: idComparison.argPath ?? "id",
            lookupToken: idComparison.lookupToken,
            writeToken: idComparison.writeToken,
            ...(idComparison.matchedCaseLabel ? { matchedCaseLabel: idComparison.matchedCaseLabel } : {}),
          },
        }
      : {}),
    ...(mismatchedArgs?.length ? { mismatchedArgs } : {}),
    totalDurationMs: c.totalDurationMs,
    steps: sanitizedSteps,
  };

  const headline = plainCaseHeadline(sanitizedDetail, writeTool);

  let evidence: string | undefined;
  let fix: string | undefined;
  if (c.status === "failed" || c.status === "unverified") {
    if (idComparison) {
      const clue = idComparison.matchedCaseLabel ? ` ← matches ${idComparison.matchedCaseLabel}'s lookup` : "";
      evidence = `\`${idComparison.readTool}\` returned **${idComparison.lookupToken}**, \`${idComparison.writeTool}\` received **${idComparison.writeToken}**${clue}${mismatchedArgs?.[1] ? ` (${mismatchedArgs.slice(1).join(" and ")} did not match either)` : ""}`;
      fix = idComparison.matchedCaseLabel
        ? `Bind \`${idComparison.writeTool}${idComparison.argPath ? `.${idComparison.argPath}` : ""}\` to this run's \`${idComparison.readTool}\` result. Check for state shared across runs.`
        : `Bind \`${idComparison.writeTool}${idComparison.argPath ? `.${idComparison.argPath}` : ""}\` directly to \`${idComparison.readTool}\`'s result.`;
    } else if (timingOverlapMs !== undefined) {
      const readStep = sanitizedSteps.find(s => s.role === "read");
      const writeStep = sanitizedSteps.find(s => s.role === "write");
      const rt = readStep?.canonicalToolKey;
      const wt = writeStep?.canonicalToolKey ?? writeTool;
      evidence = `**${timingOverlapMs} ms overlap** (${wt ? `\`${wt}\`` : "write"} started before ${rt ? `\`${rt}\`` : "lookup"} finished)`;
      fix = rt && wt
        ? overlapFix(`\`${rt}\``, `\`${wt}\``)
        : plainExplanation("write_precondition_missing").fix;
    } else if (reason === "outcome_missing") {
      if (sanitizedSteps.length === 0) {
        evidence = `Made 0 tool calls (${writeTool ? `\`${writeTool}\`` : "required tool"} never called)`;
        fix = "Check why the agent answered without starting the workflow (prompt, routing, or tool-choice issue).";
      } else {
        const chain = sanitizedSteps.map(s => `\`${s.canonicalToolKey}\` ${s.isError ? "✗" : "✓"}`).join(" → ");
        evidence = `${chain} → ${writeTool ? `\`${writeTool}\`` : "required call"} never called`;
        fix = offendingTool && offendingTool !== writeTool ? STOPPED_AFTER_NO : repairs.outcome_missing;
      }
    } else if (reason === "outcome_duplicate") {
      const n = writeCallCount ?? 2;
      const repeated = offendingTool ?? writeTool;
      evidence = `${repeated ? `\`${repeated}\`` : "Required tool"} called ${n}× (expected once)`;
      fix = repairs.outcome_duplicate;
    } else if (reason === "outcome_forbidden") {
      const n = writeCallCount ?? 1;
      evidence = `${writeTool ? `\`${writeTool}\`` : "Protected write"} called ${n}× on a should-not-act branch`;
      fix = repairs.outcome_forbidden;
    } else if (reason === "unapproved_tool" && offendingTool) {
      evidence = `Called unexpected tool \`${offendingTool}\``;
      fix = repairs.unapproved_tool;
    } else if (reason === "outcome_timeout") {
      evidence = observedReply ? `Timed out (${observedReply}), outcome uncertain` : "Timed out, outcome uncertain";
      fix = repairs.outcome_timeout;
    } else if (reason === "outcome_ack_unknown") {
      evidence = observedReply ? `Observed ${observedReply}` : "Unreadable or missing confirmation";
      fix = repairs.outcome_ack_unknown;
    } else if (reason === "outcome_failed") {
      evidence = observedReply ? `Observed ${observedReply}` : "Call failed or returned a negative confirmation";
      fix = observedReply?.includes('", not "')
        ? "Read the reply in the trace. If that status means that the action didn't work, handle it. If it did work, the field doesn't show success, so choose another and learn the rule again."
        : repairs.outcome_failed;
    } else if (reason === "write_precondition_errored") {
      evidence = observedReply ? `Required lookup failed (${observedReply}), yet write still ran` : "Required lookup failed before write";
      fix = repairs.write_precondition_errored;
    } else if ((reason === "outcome_step_refused" || reason === "outcome_step_unclear") && offendingTool) {
      evidence = observedReply === SMALLER_AMOUNT ? `\`${offendingTool}\` said yes to a smaller amount than ${writeTool ? `\`${writeTool}\`` : "the action"} sent` : `\`${offendingTool}\` ${observedReply ? `replied ${observedReply}` : reason === "outcome_step_refused" ? "said no" : "gave no clear yes"}, and ${writeTool ? `\`${writeTool}\`` : "the action"} still ran`;
      fix = repairs[reason];
    } else if (reason === "outcome_argument_missing" && mismatchedArgs?.length && (offendingTool ?? writeTool)) {
      evidence = `\`${offendingTool ?? writeTool}\` got no single value for ${mismatchedArgs.map(arg => `\`${arg}\``).join(" and ")}`;
      fix = repairs.outcome_argument_missing;
    } else if (reason === "outcome_argument_changed" && mismatchedArgs?.length && writeTool) {
      evidence = `\`${writeTool}\` got another value for ${mismatchedArgs.map(arg => `\`${arg}\``).join(" and ")} than every good run`;
      fix = repairs.outcome_argument_changed;
    } else if (reason === "outcome_value_unclear" && observedReply === ERROR_REPLY && mismatchedArgs?.[0]) {
      evidence = `Replied with an error, and \`${mismatchedArgs[0]}\` is written in another form than its source`;
      fix = errorReplyFix(mismatchedArgs[0]);
    } else if (reason) {
      const unnamed = offendingTool && !headline.includes(offendingTool) ? `\`${offendingTool}\`: ` : "";
      evidence = unnamed + plainExplanation(reason).shortCause;
      fix = repairs[reason];
    } else {
      evidence = "Check failed";
      fix = "Inspect this run locally and rerun after fixing.";
    }
    const also = describeAlsoWrong(sanitizedDetail);
    if (also) evidence = `${evidence.replace(/\.$/, "")}. Also: ${also}`;
  }

  return {
    traceIndex: c.traceIndex,
    caseLabel,
    selection: c.selection,
    status: c.status,
    ...(reason ? { reason } : {}),
    headline,
    ...(evidence ? { evidence } : {}),
    ...(timingOverlapMs !== undefined ? { timingOverlapMs } : {}),
    ...(idComparison ? { idComparison } : {}),
    ...(fix ? { fix } : {}),
  };
}

function renderGroupedFindings(findings: readonly Finding[], privacy: ScanPrivacySession): string[] {
  const groups = new Map<string, number>();
  for (const f of findings) {
    const arg = f.kind === "write_precondition_uncorrelated" && typeof f.metadata.correlatedArgPath === "string"
      ? safeArgPath(f.metadata.correlatedArgPath, privacy) : undefined;
    const tool = f.canonicalToolKey ? " on `" + privacy.sanitizeLabel(f.canonicalToolKey, "tool") + (arg ? `.${arg}` : "") + "`" : "";
    const action = `**${findingName(f)}**${tool}: ${repairs[f.kind]}`;
    // The checker aggregates outcome findings by rule. Legacy entries are individual events.
    const count = typeof f.metadata.count === "number" && f.metadata.requiredArgPath !== undefined ? f.metadata.count : 1;
    groups.set(action, (groups.get(action) ?? 0) + count);
  }
  const out: string[] = [];
  for (const [action, count] of groups) out.push(`- ${count} × ${action}`);
  return out;
}

/** A case name can hold underscores and square brackets, which Markdown would read as emphasis or a link. */
const markdownText = (text: string): string => text.replace(/[_[\]]/g, "\\$&");

/** Everything that a report says about a run, apart from which run it is. */
const sameProblem = ({ caseLabel: _, traceIndex: __, ...rest }: SanitizedCaseSummary): string => JSON.stringify(rest);

function escapeTableCell(text: string): string {
  return text.replaceAll("|", "\\|").replaceAll("\n", " ");
}

function fmtSignedPct(pct: number | null): string {
  if (pct === null) return "";
  return pct > 0 ? ` (+${pct}%)` : ` (${pct}%)`;
}

/** GitHub shows this as a coloured box. It comes before everything but the verdict, also when that is a pass. */
function alertUnexpectedWrites(current: CheckReport, opts: CheckMarkdownOptions | undefined, privacy: ScanPrivacySession): string[] {
  const found = unexpectedWrites(current, opts?.caseDetails, {
    tool: name => privacy.sanitizeLabel(name, "tool"),
    label: detail => markdownText(safePublicCaseLabel(detail.caseLabel, detail.traceIndex, opts?.contractFile?.showCaseNames)),
  });
  return found.length ? ["> [!WARNING]", ...found.flatMap(({ text, howToFail }, i) => [...(i ? [">"] : []), `> **Unexpected change:** ${text} ${howToFail}`]), ""] : [];
}

/** A shareable repair brief for a developer or coding agent. Never interpolate raw
 * diagnostic messages, trace references, contract names, or arbitrary metadata. */
export function formatCheckMarkdown(
  current: CheckReport,
  comparison?: CheckComparison,
  opts?: CheckMarkdownOptions,
): string {
  const noMatch = describeNoMatch(current);
  if (noMatch) {
    return ["# Workflow check · Fail", "", `Nothing was checked. ${noMatch.what}`, "", noMatch.next].join("\n");
  }
  const passed = current.passed && !opts?.diffFailing;
  const privacy = new ScanPrivacySession();
  const blockingUnverified = current.warnings.filter(isBlockingUnverified);
  const softWarnings = current.warnings.filter(w => !isBlockingUnverified(w));
  const summaryParts = [`${plural(current.tracesChecked, "trace")} checked`];
  if (current.outcomes) {
    if (current.outcomes.failed > 0 || current.violations.length === 0) {
      summaryParts.push(`${current.outcomes.failed} failed`);
    } else {
      summaryParts.push(`${current.violations.length} violation${current.violations.length === 1 ? "" : "s"}`);
    }
    if (current.outcomes.unverified > 0) {
      const blocksNote = blockingUnverified.length > 0 ? " (blocks CI)" : " (advisory)";
      summaryParts.push(`${current.outcomes.unverified} unverified${blocksNote}`);
    }
    if (softWarnings.length > 0) {
      summaryParts.push(`${softWarnings.length} soft warning${softWarnings.length === 1 ? "" : "s"}`);
    }
  } else {
    summaryParts.push(`${current.violations.length} violation${current.violations.length === 1 ? "" : "s"}`);
    if (blockingUnverified.length > 0) {
      summaryParts.push(`${blockingUnverified.length} unverified (blocks CI)`);
    }
    summaryParts.push(`${softWarnings.length} soft warning${softWarnings.length === 1 ? "" : "s"}`);
  }
  const lines = [
    `# Workflow check · ${passed ? "Pass" : "Fail"}`,
    "",
    ...alertUnexpectedWrites(current, opts, privacy),
    ...(current.passed && !passed ? ["The rules passed, but the runs are worse than the baseline.", ""] : []),
    summaryParts.join(" · "),
  ];
  if (current.outcomes) {
    const { eligible, succeeded, failed, unverified, forbidden } = current.outcomes;
    const forbidNote = forbidden
      ? ` · ${forbidden.checked - forbidden.violated}/${forbidden.checked} forbidden branches clean`
      : "";
    const other = describeOtherFailures(current);
    lines.push("", `**${succeeded}/${eligible} completed** · ${failed} failed · ${unverified} unverified${other ? ` · ${other}` : ""}${forbidNote}`);
  }
  if (current.acceptedCalls) {
    lines.push("", `Accepted by this rule: ${describeAcceptedCalls(current.acceptedCalls, tool => privacy.sanitizeLabel(tool, "tool"))}`);
  }
  const previous = comparison?.previous;
  if (previous) {
    const gap = describeComparisonGap(current, previous, comparison.sameCases);
    lines.push("", "## Verification", "");
    if (gap) {
      lines.push(`Comparison unavailable: ${gap}.`);
    } else {
      lines.push(`Same evaluation inputs. Violations ${previous.violations.length} → ${current.violations.length}. Warnings ${previous.warnings.length} → ${current.warnings.length}.`);
      if (previous.outcomes && current.outcomes) {
        lines.push(`Verified completions ${previous.outcomes.succeeded} → ${current.outcomes.succeeded} of ${current.outcomes.eligible} eligible cases.`);
      }
      if (!previous.passed && current.passed && !current.warnings.length) {
        lines.push("The previously failing evaluation now passes all checked rules.");
      }
    }
  }

  for (const [heading, findings] of [
    ["Violations", current.violations],
    ["Unverified (blocks CI)", blockingUnverified],
    [current.strictWarnings ? "Warnings (strict mode, blocks CI)" : "Soft Warnings (advisory)", softWarnings],
  ] as const) {
    if (!findings.length) continue;
    lines.push("", "## " + heading, "", ...renderGroupedFindings(findings, privacy));
  }

  if (opts?.caseDetails?.length) {
    const affected = opts.caseDetails
      .filter(c => c.status === "failed" || c.status === "unverified")
      .map(c => sanitizeCaseSummary(c, opts.contractFile, privacy));
    if (affected.length > 0) {
      lines.push("", "### Affected Cases", "");
      for (const c of affected) {
        const badge = c.status === "unverified" ? "UNVERIFIED" : c.selection === "forbidden" ? "FORBIDDEN" : "FAIL";
        const evidencePart = c.evidence ? `: ${c.evidence}` : "";
        const reasonPart = c.reason ? ` (\`${c.reason}\`)` : "";
        lines.push(`- **${markdownText(c.caseLabel)}** [${badge}] ${c.headline}${reasonPart}${evidencePart}`);
      }
      const notes = explainCaseLabels(affected.map(c => c.caseLabel), { ...opts.caseNotes, showCaseNames: current.showCaseNames });
      if (notes.length) lines.push("", notes.join(" "));
    }
  }

  const verifyContract = opts?.contractPath?.trim() || "review/contract.json";
  const quotedContract = /\s/.test(verifyContract) ? JSON.stringify(verifyContract) : verifyContract;
  if (current.violations.length || current.warnings.length) {
    lines.push("", "## Repair and verify", "",
      "Keep the reviewed contract unchanged. Reproduce the failure with simulated tool responses. Fix the agent or connector, then run the same cases again with external writes disabled.",
      "", "Compare the fresh export with the failing one using your original contract and policy settings.", "",
      "```sh", `habaki check --contract ${quotedContract} --file after.json --before before.json --offline ${opts?.verifyPolicyFlag ?? "--no-config"}`, "```");
  }
  return lines.join("\n");
}

/** Crisp, copy-pasteable coding-agent repair brief (Claude Code / Codex / Cursor) with zero PII. */
export function formatCheckPrompt(
  current: CheckReport,
  opts?: CheckMarkdownOptions,
): string {
  const privacy = new ScanPrivacySession();
  const primary = opts?.contractFile?.contracts[0];
  const diff = opts?.diff;
  const effectiveDiffFailing = opts?.diffFailing ?? Boolean(diff?.hasRegressions);
  const affected = (opts?.caseDetails ?? [])
    .filter(c => c.status === "failed" || c.status === "unverified")
    .map(c => sanitizeCaseSummary(c, opts?.contractFile, privacy));

  if (
    current.passed &&
    !effectiveDiffFailing &&
    current.violations.length === 0 &&
    current.warnings.length === 0 &&
    affected.length === 0
  ) {
    const countPart = current.outcomes
      ? `${current.outcomes.succeeded}/${current.outcomes.eligible} eligible cases verified`
      : `${current.tracesChecked} trace(s) checked`;
    return `All habaki contract checks passed (${countPart}). No repairs needed.`;
  }

  const noMatch = describeNoMatch(current);
  if (noMatch) {
    return [
      `habaki checked nothing. ${noMatch.what}`,
      noMatch.next,
      "The export or its tags are the problem. Leave the agent's code and the reviewed contract as they are.",
    ].join("\n");
  }

  const lines: string[] = [
    "Fix the agent workflow issues caught by habaki:",
  ];
  if (primary) {
    const rule = describeRuleInPlainEnglish(primary, {
      tool: s => privacy.sanitizeLabel(s, "tool"),
      tag: s => privacy.sanitizeLabel(s, "scope"),
    });
    lines.push(`Rule: ${printable(rule)}`);
  }
  if (current.outcomes) {
    const { eligible, succeeded, failed, unverified, forbidden } = current.outcomes;
    const forbidNote = forbidden
      ? ` | ${forbidden.checked - forbidden.violated}/${forbidden.checked} forbidden branches clean`
      : "";
    const other = describeOtherFailures(current);
    lines.push(`Status: ${succeeded}/${eligible} completed | ${failed} failed | ${unverified} unverified${other ? ` | ${other}` : ""}${forbidNote}`);
  } else {
    lines.push(`Status: ${plural(current.tracesChecked, "trace")} checked | ${plural(current.violations.length, "violation")} | ${plural(current.warnings.length, "warning")}`);
  }

  for (const { text } of unexpectedWrites(current, [], { tool: name => privacy.sanitizeLabel(name, "tool") })) lines.push(`Unexpected change: ${text}`);

  if (affected.length > 0) {
    lines.push("", "Failing / unverified cases:");
    groupSame(affected, sameProblem).forEach((group, idx) => {
      const c = group[0]!;
      const tag = c.status === "unverified" ? "UNVERIFIED" : c.selection === "forbidden" ? "FORBIDDEN" : "FAIL";
      const plainEvidence = c.evidence?.replaceAll("`", "").replaceAll("**", "");
      // A coding agent must not get the advice to accept the call. Only a person can say that it is right.
      const plainFix = c.reason === "security_finding" ? undefined : c.fix?.replaceAll("`", "");
      // A coding agent can't look up a hidden name, but it can count the runs in the file.
      const names = group.map(({ caseLabel, traceIndex }) => caseLabel + (isHiddenCaseLabel(caseLabel) ? ` (run ${traceIndex + 1} in the trace file)` : ""));
      lines.push(`${idx + 1}. ${group.length > 1 ? `${group.length} runs` : names[0]} [${tag}] ${c.headline}${c.reason ? ` (${c.reason})` : ""}`);
      if (group.length > 1) lines.push(`   Runs: ${names.join(", ")}`);
      if (plainEvidence) lines.push(`   Evidence: ${plainEvidence}`);
      if (plainFix) lines.push(`   Fix: ${plainFix}`);
    });
  }

  const coveredReasons = new Set(affected.map(c => c.reason).filter((r): r is string => Boolean(r)));
  const blocking = current.warnings.filter(isBlockingUnverified);
  const soft = current.warnings.filter(w => !isBlockingUnverified(w));
  const extraFindings: Finding[] = affected.length === 0
    ? [...current.violations, ...blocking, ...soft]
    : [...current.violations, ...blocking, ...(current.strictWarnings ? soft : [])].filter(
      f => !coveredReasons.has(f.kind),
    );
  if (extraFindings.length > 0) {
    lines.push("", affected.length > 0 ? "Additional contract findings:" : "Findings:");
    for (const item of renderGroupedFindings(extraFindings, privacy)) {
      lines.push(item.replaceAll("**", "").replaceAll("`", ""));
    }
  }

  if (diff && effectiveDiffFailing && diff.regressionReasons.length > 0) {
    const safeReasons = diff.regressionReasons.map(r => sanitizeDiffRegressionReason(r, privacy));
    lines.push("", "Baseline / budget diff regressions:");
    for (const r of safeReasons) {
      lines.push(`- ${r}`);
    }
    if (diff.efficiency.changedValues?.length) lines.push(`Sent another value than the saved good run: ${listCases(diff.efficiency.changedValues)}`);
  }

  const verifyContract = opts?.contractPath?.trim() || "review/contract.json";
  const quotedContract = /\s/.test(verifyContract) ? JSON.stringify(verifyContract) : verifyContract;
  const policyFlag = opts?.verifyPolicyFlag ?? "--no-config";
  lines.push(
    "",
    "Constraints:",
    "- Keep the reviewed contract unchanged; fix the agent, prompt, or tool wrapper.",
    "- Reproduce with mocked tools (external writes disabled) and add regression tests for each failure mode.",
    "",
    "Verify after fixing:",
    `  habaki check --contract ${quotedContract} --file after.json --before before.json --offline ${policyFlag}`.trimEnd(),
  );
  return lines.join("\n");
}

/** Sticky GitHub PR comment formatter (starts with <!-- habaki-pr-comment -->) with zero PII. */
export function formatPrComment(
  current: CheckReport,
  opts?: CheckPrCommentOptions,
): string {
  const privacy = new ScanPrivacySession();
  const comparison = opts?.comparison;
  const diff = opts?.diff;
  const effectiveDiffFailing = opts?.diffFailing ?? Boolean(diff?.hasRegressions);
  const allowPerfDrift = Boolean(opts?.allowPerformanceDrift);
  const efficiency = opts?.efficiency;
  const primary = opts?.contractFile?.contracts[0];
  const gap = comparison && describeComparisonGap(current, comparison.previous, comparison.sameCases);

  const affected = (opts?.caseDetails ?? [])
    .filter(c => c.status === "failed" || c.status === "unverified")
    .map(c => sanitizeCaseSummary(c, opts?.contractFile, privacy));

  let verdict: "PASS" | "FIXED" | "FAIL" | "UNVERIFIED";
  if (!current.passed) {
    verdict = current.violations.length === 0 && (current.outcomes?.unverified ?? 0) > 0 ? "UNVERIFIED" : "FAIL";
  } else if (effectiveDiffFailing) {
    verdict = "FAIL";
  } else if (comparison && !comparison.previous.passed && !gap) {
    verdict = "FIXED";
  } else {
    verdict = "PASS";
  }
  const unexpected = alertUnexpectedWrites(current, opts, privacy);
  const verdictEmoji = verdict === "PASS" || verdict === "FIXED" ? unexpected.length ? "⚠️" : "✅" : verdict === "UNVERIFIED" ? "⚠️" : "❌";

  const lines: string[] = [
    "<!-- habaki-pr-comment -->",
    `## ${verdictEmoji} habaki check · ${verdict}${unexpected.length && current.passed && !effectiveDiffFailing ? ", but look at an unexpected change" : ""}`,
    "",
    ...unexpected,
  ];

  const noMatch = describeNoMatch(current);
  const statsParts: string[] = [];
  if (current.outcomes) {
    const { eligible, succeeded, failed, unverified, forbidden } = current.outcomes;
    statsParts.push(`**${succeeded}/${eligible} completed**`, `${failed} failed`, `${unverified} unverified`);
    const other = describeOtherFailures(current);
    if (other) statsParts.push(other);
    if (forbidden) {
      statsParts.push(`${forbidden.checked - forbidden.violated}/${forbidden.checked} forbidden branches clean`);
    }
  } else {
    statsParts.push(`${plural(current.tracesChecked, "trace")} checked`, plural(current.violations.length, "violation"), plural(current.warnings.length, "warning"));
  }
  lines.push(noMatch ? `Nothing was checked. ${noMatch.what} ${noMatch.next}`
    : current.passed && effectiveDiffFailing ? `The rules passed, but the runs are worse than the baseline. ${statsParts.join(" · ")}`
      : statsParts.join(" · "));

  if (primary) {
    const rule = describeRuleInPlainEnglish(primary, {
      tool: s => privacy.sanitizeLabel(s, "tool"),
      tag: s => privacy.sanitizeLabel(s, "scope"),
    });
    lines.push("", `**Rule:** ${markdownSentence(rule)}`);
  }

  if (comparison && !noMatch) {
    lines.push("", "### Verification", "");
    if (gap) {
      lines.push(`Comparison unavailable: ${gap}.`);
    } else {
      const prev = comparison.previous;
      lines.push(`Same evaluation inputs · Violations ${prev.violations.length} → ${current.violations.length} · Warnings ${prev.warnings.length} → ${current.warnings.length}`);
      if (prev.outcomes && current.outcomes) {
        lines.push(`Verified completions **${prev.outcomes.succeeded} → ${current.outcomes.succeeded}** of ${current.outcomes.eligible} eligible cases.`);
      }
      if (!prev.passed && current.passed && !current.warnings.length) {
        lines.push("The previously failing evaluation now passes all checked rules.");
      }
    }
  }

  if (affected.length > 0) {
    lines.push(
      "",
      "### Affected Cases",
      "",
      "| Case | Status | Issue | Evidence | Fix |",
      "| :--- | :--- | :--- | :--- | :--- |",
    );
    for (const group of groupSame(affected, sameProblem)) {
      const c = group[0]!;
      const badge = c.status === "unverified" ? "UNVERIFIED" : c.selection === "forbidden" ? "FORBIDDEN" : "FAIL";
      const names = group.map(({ caseLabel }) => `\`${escapeTableCell(caseLabel)}\``).join(", ");
      const issue = c.reason ? `${c.headline} (\`${c.reason}\`)` : c.headline;
      lines.push(
        `| ${group.length > 1 ? `**${group.length} runs:** ` : ""}${names} | ${badge} | ${escapeTableCell(issue)} | ${escapeTableCell(c.evidence ?? "-")} | ${escapeTableCell(c.fix ?? "-")} |`,
      );
    }
    const notes = explainCaseLabels(affected.map(c => c.caseLabel), { ...opts?.caseNotes, showCaseNames: current.showCaseNames });
    if (notes.length) lines.push("", notes.join(" "));
  }

  const blockingUnverified = current.warnings.filter(isBlockingUnverified);
  const softWarnings = current.warnings.filter(w => !isBlockingUnverified(w));
  const coveredReasons = new Set(affected.map(c => c.reason).filter((r): r is string => Boolean(r)));

  const extraViolations = affected.length === 0
    ? current.violations
    : current.violations.filter(v => !coveredReasons.has(v.kind));
  const extraBlocking = affected.length === 0
    ? blockingUnverified
    : blockingUnverified.filter(w => !coveredReasons.has(w.kind));

  for (const [heading, findings] of [
    [affected.length > 0 ? "Additional Violations" : "Violations", extraViolations],
    ["Unverified (blocks CI)", extraBlocking],
  ] as const) {
    if (!findings.length) continue;
    lines.push("", `### ${heading}`, "", ...renderGroupedFindings(findings, privacy));
  }
  if (softWarnings.length > 0 && !noMatch) {
    const softHeading = current.strictWarnings ? "Warnings (strict, blocks CI)" : "Soft Warnings (advisory)";
    lines.push("", `### ${softHeading}`, "", ...renderGroupedFindings(softWarnings, privacy));
  }

  if (diff) {
    const e = diff.efficiency;
    const hasUnitCost = e.beforeUsd !== null || e.afterUsd !== null;
    const hasTotalSpend =
      diff.summary.estimatedTotalUsd.before !== null || diff.summary.estimatedTotalUsd.after !== null;
    const hasCostData = hasUnitCost || hasTotalSpend;
    lines.push("", hasCostData ? "### Cost per Verified Completion & Diff" : "### Baseline Comparison", "");
    const rows: string[] = [];
    if (e.completion) {
      const compDelta =
        e.completion.before === e.completion.after ? "unchanged" : `${e.completion.before} → ${e.completion.after}`;
      rows.push(`| Verified completions | ${e.completion.before} | ${e.completion.after} | ${compDelta} |`);
    }
    if (hasUnitCost) {
      const barePct = (v: number) => (v > 0 ? `+${v}%` : `${v}%`);
      let unitDeltaStr: string;
      if (e.changePct !== null) {
        unitDeltaStr = barePct(e.changePct);
      } else if (e.rawChangePct !== null && e.rawChangePct !== undefined) {
        unitDeltaStr = `${barePct(e.rawChangePct)} *(not comparable)*`;
      } else {
        unitDeltaStr = "n/a";
      }
      rows.push(
        `| Cost per ${e.unit} | ${formatUsd(e.beforeUsd)} | ${formatUsd(e.afterUsd)} | ${unitDeltaStr} |`,
      );
    }
    if (hasTotalSpend) {
      rows.push(
        `| Estimated total spend | ${formatUsd(diff.summary.estimatedTotalUsd.before)} | ${formatUsd(diff.summary.estimatedTotalUsd.after)} | ${formatUsd(diff.summary.estimatedTotalUsd.delta)}${fmtSignedPct(diff.summary.estimatedTotalUsd.deltaPct)} |`,
      );
    }
    if (e.maxTotalUsd !== undefined) {
      rows.push(`| Total budget cap | - | ${formatUsd(e.maxTotalUsd)} | - |`);
    }
    if (rows.length > 0) {
      lines.push("| Metric | Before | After | Delta |");
      lines.push("| :--- | ---: | ---: | ---: |");
      lines.push(...rows);
    }
    if (diff.regressionReasons.length > 0) {
      const safeReasons = diff.regressionReasons.map(r => sanitizeDiffRegressionReason(r, privacy));
      if (effectiveDiffFailing) {
        lines.push("", `**Diff regressions:** ${safeReasons.map(r => `\`${r}\``).join(", ")}`);
      } else if (allowPerfDrift) {
        lines.push("", `**Performance drift (allowed by \`--allow-performance-drift\`):** ${safeReasons.map(r => `\`${r}\``).join(", ")}`);
      } else {
        lines.push("", `**Diff advisory:** ${safeReasons.map(r => `\`${r}\``).join(", ")}`);
      }
    } else {
      lines.push("", "**Diff status:** No regressions detected.");
    }
    if (e.missingCases?.length) {
      const names = e.missingCases.slice(0, 20);
      lines.push("", `**Missing cases:** ${names.map(name => `\`${name}\``).join(", ")}${e.missingCases.length > names.length ? ` and ${e.missingCases.length - names.length} more` : ""}`);
    }
    if (e.casesNotCompared) lines.push("", `**Cases not compared:** ${e.casesNotCompared}`);
    for (const { title, text } of describeCaseValueChanges(e)) lines.push("", `**${title}:** ${text}`);
    if (e.limitations.length > 0) {
      lines.push("", `**Unit cost note:** ${e.limitations.join(" ")}`);
    }
  } else if (efficiency && efficiency.estimatedTotalUsd !== null && efficiency.pricedAttempts > 0) {
    lines.push("", "### Cost per Verified Completion", "");
    const unitPart = efficiency.usdPerCompletion != null
      ? `**${formatUsd(efficiency.usdPerCompletion)}** per verified completion`
      : "unit cost pending full verification";
    lines.push(`${unitPart} · ${formatUsd(efficiency.estimatedTotalUsd)} estimated total spend across ${efficiency.pricedAttempts} priced attempt(s).`);
  }

  if (!noMatch && (
    !current.passed ||
    effectiveDiffFailing ||
    current.violations.length > 0 ||
    current.warnings.length > 0 ||
    affected.length > 0
  )) {
    const promptText = formatCheckPrompt(current, {
      caseDetails: opts?.caseDetails,
      contractFile: opts?.contractFile,
      contractPath: opts?.contractPath,
      diff,
      diffFailing: effectiveDiffFailing,
      allowPerformanceDrift: allowPerfDrift,
      verifyPolicyFlag: opts?.verifyPolicyFlag,
    });
    lines.push(
      "",
      "<details>",
      "<summary>Copy fix prompt for Claude Code / Codex / Cursor</summary>",
      "",
      "```text",
      promptText,
      "```",
      "",
      "</details>",
    );
  }

  lines.push("", "<sub>Generated offline by habaki · zero raw prompts, trace IDs, or payload values</sub>");
  return lines.join("\n");
}
