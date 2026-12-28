import { isPhoenixExport } from "../ingest/phoenix.js";
import { CONTACT, hasContact } from "../next-steps.js";
import { ScanPrivacySession } from "../analyze/redact.js";
import type { HabakiConfig } from "../config.js";
import type { BehavioralContractFile } from "../ir/contract.js";
import type { NormalizedStep, NormalizedTrace } from "../ir/trace.js";
import {
  acknowledgementPaths, diagnoseMissingAcknowledgement, eligible, ReviewError, reviewRuns, reviewWorkflow, splitAutoHoldout, uncoveredTools,
  type Choices, type ReviewCode,
  describePlaces, inputNamesRecord, needsLookupFlag } from "./review.js";

type CheckId = "export" | "samples" | "workflow" | "correlation" | "write";
type CheckStatus = "pass" | "needs_flags" | "fail" | "not_checked";
type Verdict = "eligible" | "needs_flags" | "unsupported";
type Reason = ReviewCode | "invalid_export";
type ExportFormat = "recorder" | "langfuse" | "otlp" | "openinference" | "phoenix" | "langsmith" | "normalized" | "agent_transcript" | "mixed" | "empty";
/** Where the change belongs. Only `flags` and `config` can work on the same export. */
type Fix = "flags" | "config" | "export" | "workflow";

interface CaseCounts { closed: number; eligible: number; excluded: number }

/** Contains only closed-set strings, counts and flag names. Never add a name, path, ID or value from an input. */
export interface Diagnosis {
  schemaVersion: 1;
  verdict: Verdict;
  reason: Reason | null;
  message: string | null;
  /** Without a holdout, an eligible verdict covers the training cases only. */
  scope: "training_and_holdout" | "training_only";
  formats: { training: ExportFormat | null; holdout: ExportFormat | null };
  counts: { training: CaseCounts | null; holdout: CaseCounts | null };
  checks: Array<{ id: CheckId; status: CheckStatus; detail: string }>;
  outsideContractScope: string[];
  next: { fix: Fix | null; flags: string[]; removeFlags: string[]; action: string; command: string };
}

interface Shared { choices: Choices; hasConfig: boolean; hasHoldout: boolean }
interface LoadedExport { traces: NormalizedTrace[]; format: ExportFormat }

const FORMAT_LABELS: Record<ExportFormat, string> = {
  recorder: "habaki recorder", langfuse: "Langfuse", otlp: "OTLP", openinference: "OpenInference", phoenix: "Phoenix", langsmith: "LangSmith",
  normalized: "Normalized traces", agent_transcript: "Agent transcript", mixed: "Mixed formats", empty: "No records",
};

const CHECKS: Array<[CheckId, string]> = [
  ["export", "Export"], ["samples", "Good runs"], ["workflow", "Same job"],
  ["correlation", "Lookup to action"], ["write", "Action and reply"],
];

function outsideScopeFor(choices: Choices, approved?: BehavioralContractFile): string[] {
  const excludedLine = choices.forbidTags?.length || choices.forbidExcluded
    ? "What the runs that must not act do otherwise. The rule only checks that they don't take this action"
    : choices.selectorTags?.length ? "Runs without the tag after --selector-tag" : "Which runs were right not to act. Tag them, or every run has to act";
  const writePreconditions = approved?.contracts.flatMap(c => c.hardInvariants.writePreconditions) ?? [];
  return [
    ...(approved?.contracts.some(c => uncoveredTools(c).length)
      ? ["Other tools that these runs call. A run that skips one still passes, so give each action you need its own rule"] : []),
    ...(approved?.contracts.some(c => c.hardInvariants.outcome?.onlyOnce)
      ? ["Everything but the count and the reply of one tool. A wrong amount or a skipped lookup passes, and so does harm by another tool"] : []),
    ...(approved?.contracts.some(c => c.hardInvariants.outcome?.idSeenEarlier)
      ? ["Whether the action used the right ID. Any ID that the run shows before the action passes, and so does a run that skips a lookup"] : []),
    ...(writePreconditions.some(p => p.allowUnseenValue)
      ? ["An ID that the agent makes up and gives to both the lookup and the action. These runs don't show where the ID comes from"] : []),
    ...(writePreconditions.some(p => p.sameRequest)
      ? ["What the lookup's reply says. It leaves out the ID, so the rule checks that the lookup was asked about the ID in the run's input"] : []),
    "What the action sends that no lookup returned, such as a text that the agent wrote. The preview names what is checked",
    ...(approved?.contracts.every(inputNamesRecord) ? []
      : ["Whether the agent looked up the record it was asked about, or picked the right one from a list"]),
    excludedLine,
    "What happens after the tool replies. habaki reads the reply and doesn't ask the other service",
  ];
}

/** One row per rejection cause: the failed check, a short finding, and the single next step. */
const CAUSES: Record<Exclude<Reason, "verification_failed">, [check: CheckId, fix: Fix, finding: string, action: string]> = {
  invalid_export: ["export", "export", "the file can't be read as complete runs", "Fix the file as described above, then rerun."],
  unclassified: ["workflow", "export", "habaki couldn't judge these runs", "Check that every run in the file is complete and finished, then rerun."],
  no_training_cases: ["samples", "export", "no runs in the file", "Export at least 3 runs in which the agent did the right thing."],
  no_holdout_cases: ["samples", "export", "no runs in the --holdout file", "Put at least 1 good run in the --holdout file. It can't be one that is in --file too."],
  too_few_cases: ["samples", "export", "fewer than 3 good runs", "Export at least 3 runs of the same job in which the agent did the right thing."],
  selector_mismatch: ["samples", "flags", "--selector-tag leaves too few runs", "Check how the runs spell the tag after --selector-tag, or export more runs that have it."],
  trace_id_missing: ["samples", "export", "a run has no ID", "Give every run a traceId of its own."],
  case_label_invalid: ["samples", "export", "a run has an empty case: tag or more than one", "Give each run at most one case: tag, for example case:t1."],
  overlapping_cases: ["samples", "export", "two runs repeat the same case", "Keep one run of each case, and give every run its own trace ID, case: tag and input."],
  evidence_missing: ["export", "export", "the inputs or replies of tool calls are missing or cut off", "Turn on full content capture in your tracing setup, then export again."],
  no_tool_calls: ["workflow", "workflow", "the runs have no tool calls", "Choose an agent that changes something with a tool. If this one does, export its tool calls too."],
  noop_cases: ["workflow", "export", "some runs never call a tool", "Keep them if they were right to do nothing. Have your test tag every run with what should happen, record the runs again, then pass --selector-tag and --forbid-tag."],
  mixed_workflows: ["workflow", "export", "the runs do more than one job", "Put the runs of each job in a file of their own, and learn a rule for each. If all of them take the same action once, name it with --require-outcome."],
  inconsistent_workflow: ["workflow", "export", "the runs share no action", "Export runs of one job, in which the same tool acts once in every run."],
  subagent_only: ["workflow", "workflow", "the calls to protect happen inside a subagent", "Record runs that start that agent directly. habaki doesn't check calls inside a subagent."],
  divergent_cases: ["workflow", "export", "some runs failed, or do something else than the rest", "Take out the runs that failed, and keep to one job. Good runs that rightly didn't act can stay if your test tags them. See docs/tutorials/must-not-act.md."],
  skipped_action: ["workflow", "export", "some runs never took the action", "Check that those runs were right not to act. Then have your test tag every run with what should happen, record the runs again, and rerun with those tags."],
  required_tool_unknown: ["correlation", "flags", "no run calls the tool after --require-outcome", "Correct the tool name after --require-outcome."],
  required_tool_read_only: ["correlation", "config", "the tool after --require-outcome is marked read-only", "Name the tool that changes something, or correct its sideEffect in your --config file."],
  tool_name_redacted: ["workflow", "config", "a tool's name can't be shown in a saved rule", "Give that tool a plain name under toolAliases in a file that you pass with --config."],
  no_earlier_read: ["correlation", "workflow", "no lookup before the action", "Choose an agent that looks something up before it acts. If this one does, check that the lookup is in the export too."],
  only_lookups: ["correlation", "workflow", "every tool only seems to look things up", "Choose an agent that changes something. If one of these tools does, name it with --require-outcome."],
  target_read_only: ["correlation", "config", "the tool that acts is marked read-only", "Correct that tool's sideEffect in your --config file, or name another tool with --require-outcome."],
  root_input_and_read: ["correlation", "workflow", "the lookup returns the ID in a different field from run to run", "Have one lookup return the ID under the same field name in every run, for example ticket_id. Then record the runs again."],
  root_input_only: ["correlation", "workflow", "nothing that the action sends comes from a lookup", "Choose an action that uses something a lookup returns, such as an ID, or have the lookup asked for the ID that the action uses."],
  list_selection: ["correlation", "workflow", "the ID isn't in the same field of the lookup's list in every run", "Have the lookup return the ID under the same field name in every run, for example items[].id. Then record the runs again."],
  constant_argument: ["correlation", "export", "all runs act on the same record", "Record good runs on at least 2 different records."],
  id_not_matched: ["correlation", "workflow", "the action's ID can't be matched, only a word such as a category", "Have a lookup return the ID under the same field name in every run, for example ticket_id. Then record the runs again."],
  no_correlation: ["correlation", "workflow", "nothing that the action sends comes from a lookup", "Choose an action that sends something a lookup returned, such as an ID."],
  unclear_notation: ["correlation", "export", "a value is written in another form than in the lookup's reply", "Have the agent send the value as the lookup returned it, in every run, or convert it in the tool's own code after the call is recorded. Then record the runs again."],
  dynamic_field: ["correlation", "export", "the field that holds the ID has a name that can't be saved", "Have the tool return the ID under a fixed field name, such as id. Rename a tool whose name looks private with toolAliases in a --config file."],
  list_argument: ["correlation", "workflow", "the action takes a list with several IDs", "Choose an action that takes one ID, or a list with one entry. habaki can't match IDs inside a longer list."],
  prerequisite_mutating: ["correlation", "config", "the tool that returned the ID is marked as mutating", "If that tool only reads, correct its sideEffect in your --config file."],
  required_arg_constant: ["correlation", "flags", "the argument after --required-arg is the same in every run", "Name another argument with --required-arg, or record runs on at least 2 different records."],
  required_arg_root_input: ["correlation", "flags", "no lookup returned the argument after --required-arg", "Name an argument that a lookup returns with --required-arg, or leave it out and habaki chooses."],
  required_arg_unknown: ["correlation", "flags", "no lookup returned an argument with the name after --required-arg", "Correct the name after --required-arg, or leave it out and habaki chooses."],
  ambiguous_target: ["correlation", "flags", "habaki can't tell which tool is the action", "Name the tool that must run with --require-outcome."],
  ambiguous_acknowledgement: ["write", "flags", "more than one field could say that it worked", "Name the field that means success with --success-path."],
  flagged_call: ["workflow", "workflow", "the safety checks stop a call in these runs", "Fix the agent, or leave out the runs with that call. It is of a kind that can't be accepted."],
  other_lookup: ["correlation", "flags", "a run acts on another record than its input names", "If those runs are right, rerun with --allow-older-lookup. If they are wrong, take them out."],
  older_lookup: ["correlation", "flags", "a run acts on a record from an earlier lookup", "If those runs are right, rerun with --allow-older-lookup. If they are wrong, take them out."],
  repeated_write: ["write", "workflow", "the action runs more than once in a run", "Choose an action that runs once per run. If the second call was a mistake, take that run out."],
  ack_output_missing: ["write", "export", "the export has no reply to the action", "Export the full reply of the tool that acts. If the tool returns nothing, have it return a field that says it worked, such as {\"ok\": true}."],
  ack_inverted: ["write", "flags", "the field after --success-path has the opposite value", "If that value means success, change --success-equals."],
  ack_path_string: ["write", "export", "the field after --success-path is text, not true or false", "Have the tool return true, not \"true\" as text."],
  ack_path_mismatch: ["write", "flags", "the reply doesn't have what you asked for in every run", "Correct the name of the field or the value that you gave."],
  ack_other_field: ["write", "flags", "a field is true in every run, but its name doesn't say success", "If that field means success, name it with --success-path."],
  ack_negative_field: ["write", "flags", "the reply only has a field that is false", "If false means no error, use --success-path with --success-equals false."],
  ack_string: ["write", "export", "the reply says \"true\" as text, not true", "Have the tool return true, not \"true\" as text."],
  ack_text: ["write", "flags", "the reply says in words that it worked", "Rerun with --success-text and the wording that every good reply shares."],
  ack_text_varies: ["write", "workflow", "the reply is text, and the good runs share too little wording to tell an error from a success", "Have the tool return a field that says it worked, such as {\"ok\": true}, then record the runs again. If you know words that only a good reply has, use --success-text instead."],
  ack_present_only: ["write", "flags", "the reply has an ID, a count or a code, and nothing that says it worked", "If the tool only returns that value when the action worked, rerun with --success-present '$.FIELD'."],
  ack_unchanged: ["write", "flags", "the reply only has values that were sent or were there before the action", "Have the tool return a field about the change. To check the call but not its result, name a field with --success-path or --success-present."],
  ack_not_boolean: ["write", "workflow", "the reply doesn't show whether the action worked", "Have the tool return a field that says so, such as {\"ok\": true}, then record the runs again."],
};

// The rule fits the runs that taught it, but another run breaks it. Closed-set check kinds only.
const VERIFICATION: Array<[CheckId, RegExp, finding: string, action: string]> = [
  ["export", /^outcome_(timeout|trace_unknown|evidence_unavailable)$/, "a run is incomplete, or its result isn't recorded", "Record that run again in full. docs/trace-export-cookbook.md shows how."],
  ["workflow", /^(security_finding|trusted_arg_violation)$/, "the safety checks stop a call in a run", "Fix the agent, or take that run out."],
  ["workflow", /^outcome_forbidden$/, "a run acts although its tag says it must not", "Fix the agent, or the tag if it is wrong. Then record that run again."],
  ["workflow", /^(outcome_missing|no_matching_traces)$/, "a run never took the action", "If that run was right not to act, have your test tag every run with what should happen, and rerun with those tags. If not, take it out."],
  ["workflow", /^unapproved_tool$/, "a run calls a tool that the other runs don't", "If that is fine, let habaki learn from that run too, or add --allow-new-tools. If the call is wrong, take the run out."],
  ["workflow", /^outcome_step_refused$/, "a run acts although an earlier step, such as an approval, said no", "Take that run out, or fix the agent and record it again."],
  ["correlation", /^outcome_value_unclear$/, "a run writes a value in another form than the lookup's reply or its input", "Have the agent send the value as it got it, in every run. Then record that run again."],
  ["correlation", /^(write_precondition_|outcome_argument_missing|outcome_read_unknown|outcome_read_older|outcome_read_other|outcome_id_unseen|consumer_output_path_missing)/, "a run acts without a lookup that matches", "If that run is wrong, take it out. If it is right, let habaki learn from it too, as described above."],
  ["write", /^(outcome_duplicate|repeat_loop_violation)$/, "a run repeats a call", "If the repeat was a mistake, take that run out. A rule covers one action per run."],
  ["write", /./, "a run's reply doesn't show that the action worked", "If the action failed there, take that run out. If it worked, let habaki learn from that run too."],
];

const PLAIN_WAY_OUT = "Or leave out --check-lookup and the flags for the ID and the reply. The plain rule only checks that the action runs once and that its reply shows no failure.";

const FLAG_NOTES: Record<string, string> = {
  "--selector-tag": "Use a tag that your test gives, before the run, to every run that must act.",
  "--forbid-tag": "Use a tag that your test gives to every run that must not act.",
  "--forbid-excluded": "Runs without the tag must then not take the action.",
  "--require-outcome": "Name the tool that must run.",
  "--required-arg": "Name the argument that the action gets from the lookup.",
  "--allow-older-lookup": "Check the runs first. The rule then accepts any record that a run looked up before the action, not only the latest, even if the run's input names another.",
  "--accept-call": "Read the calls first. habaki then accepts every call of that kind by that tool, and the rule and every check result say so.",
  "--success-path": "Name a field of the reply that means the action worked.",
  "--success-equals": "Check that this value means success.",
  "--success-present": "Check that this tool is the action, and that the field is empty or 0 when it fails.",
  "--success-arg": "Check that the tool returns the record as it was saved, not a copy of what it was sent.",
  "--success-text": "Use the wording that every good reply shares, with # for a number or an ID and * for a word that changes. Any other reply then fails.",
};

/** The export already loaded, so this only labels its shape. */
export function detectExportFormat(text: string): ExportFormat {
  const label = (item: unknown): ExportFormat => {
    const o = (item ?? {}) as Record<string, any>;
    if (Array.isArray(o.resourceSpans)) {
      const spans = o.resourceSpans.flatMap(r => r.scopeSpans ?? []).flatMap(s => s.spans ?? []);
      return spans.some(s => Array.isArray(s.attributes) &&
        s.attributes.some((a: any) => String(a?.key).startsWith("openinference."))) ? "openinference" : "otlp";
    }
    if (isPhoenixExport(o)) return "phoenix";
    if (typeof o.run_type === "string") return "langsmith";
    if (Array.isArray(o.steps)) return "normalized";
    // The recorder writes Langfuse's fields, but only it builds a run's first ID from the trace ID.
    const first = Array.isArray(o.observations) ? o.observations[0] : undefined;
    if (first?.isRootObservation === true && first.id === `${o.traceId}-root`) return "recorder";
    if (Array.isArray(o.observations) || (typeof o.traceId === "string" && typeof o.type === "string")) return "langfuse";
    return "agent_transcript";
  };
  try {
    const trimmed = text.trim();
    let items: unknown[];
    try {
      const parsed = JSON.parse(trimmed || "[]");
      items = Array.isArray(parsed) ? parsed : isPhoenixExport(parsed) ? [parsed] : Array.isArray(parsed?.data) ? parsed.data : [parsed];
    } catch {
      items = trimmed.split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line));
    }
    const labels = new Set(items.map(label));
    return labels.size > 1 ? "mixed" : [...labels][0] ?? "empty";
  } catch {
    return "mixed";
  }
}

const FLAG_KEYS = [
  ["selectorTags", "--selector-tag", "TAG"], ["forbidTags", "--forbid-tag", "NO_ACTION_TAG"],
  ["tool", "--require-outcome", "WRITE_TOOL"], ["arg", "--required-arg", "FIELD"],
] as const;

function flagsOf(choices: Choices): string[] {
  const out: string[] = [
    ...FLAG_KEYS.filter(([key]) => choices[key] !== undefined).map(([, flag]) => flag),
    ...(choices.forbidExcluded ? ["--forbid-excluded"] : []),
    ...(choices.allowOlderLookup ? ["--allow-older-lookup"] : []),
    ...(choices.idSeenEarlier ? ["--id-seen-earlier"] : []),
    ...(choices.acceptCalls?.length ? ["--accept-call"] : []),
    ...(choices.fixedArgs?.length ? ["--fixed-arg"] : []),
  ];
  if (choices.successArg !== undefined) {
    if (choices.successPath !== undefined) out.push("--success-path");
    out.push("--success-arg");
  } else if (choices.successText !== undefined) {
    if (choices.successPath !== undefined && choices.successPath !== "$") out.push("--success-path");
    out.push("--success-text");
  } else if (choices.successPresent && choices.successPath !== undefined) {
    out.push("--success-present");
  } else {
    if (choices.successPath !== undefined) out.push("--success-path");
    if (choices.successEquals === false || typeof choices.successEquals === "string") out.push("--success-equals");
  }
  return out;
}

/** Placeholders only. Echoing the supplied values could leak names and paths into shared logs. */
function command(choices: Choices, { hasConfig, hasHoldout }: Shared, preview: boolean, includeHoldout = hasHoldout): string {
  const ackFlags = choices.successArg !== undefined
    ? [...(choices.successPath !== undefined ? ["--success-path '$.FIELD'"] : []), "--success-arg FIELD"]
    : choices.successText !== undefined
    ? [...(choices.successPath !== undefined && choices.successPath !== "$" ? ["--success-path '$.FIELD'"] : []), "--success-text 'WORDING'"]
    : choices.successPresent && choices.successPath !== undefined
    ? ["--success-present '$.FIELD'"]
    : [
        ...(choices.successPath !== undefined ? ["--success-path '$.FIELD'"] : []),
        ...(choices.successEquals === false
          ? ["--success-equals false"]
          : typeof choices.successEquals === "string"
            ? ["--success-equals VALUE"]
            : []),
      ];
  return [
    "habaki protect", ...(preview ? ["--diagnose"] : []),
    includeHoldout ? "--file <export> --holdout <holdout>" : "--file <export>",
    ...FLAG_KEYS.filter(([key]) => choices[key] !== undefined).map(([, flag, value]) => `${flag} ${value}`),
    ...(choices.forbidExcluded ? ["--forbid-excluded"] : []),
    ...ackFlags,
    ...(choices.refusedPath !== undefined ? ["--refused-path '$.FIELD'"] : []),
    ...(choices.refusedPath === undefined || (choices.refusedEquals ?? true) === true ? []
      : [`--refused-equals ${choices.refusedEquals === false ? "false" : "VALUE"}`]),
    ...(choices.allowOlderLookup ? ["--allow-older-lookup"] : []),
    ...(choices.idSeenEarlier ? ["--id-seen-earlier"] : []),
    ...(needsLookupFlag(choices) ? ["--check-lookup"] : []),
    ...(choices.fixedArgs?.length ? ["--fixed-arg FIELD"] : []),
    // The kinds are a closed set, so they may be shown. The tool may not.
    ...[...new Set(choices.acceptCalls?.map(call => call.kind))].map(kind => `--accept-call TOOL=${kind}`),
    ...(choices.allowNewTools ? ["--allow-new-tools"] : choices.strict ? ["--strict"] : []),
    ...(choices.showCaseNames ? ["--show-case-names"] : []),
    ...(hasConfig ? ["--config <policy>"] : []),
    ...(preview ? [] : ["--out ./review"]),
  ].join(" ");
}

type Attempt = (choices: Choices) => ReviewError | null;

/** Static labels that split the training cases. The CLI rejects anything else as a selector. */
function selectableTags(traces: NormalizedTrace[], minEligible: number): string[] {
  const privacy = new ScanPrivacySession();
  const counts = new Map<string, number>();
  for (const trace of traces) {
    for (const tag of new Set(trace.tags.map(t => t.toLowerCase()))) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  }
  return [...counts].filter(([tag, count]) => count >= minEligible && !tag.startsWith("case:") && !tag.includes(",") &&
      tag === tag.trim() && privacy.sanitizeLabel(tag, "scope") === tag)
    .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1)).map(([tag]) => tag);
}

/**
 * Suggest flags only after the full review passes with them in RAM. This never invents a rule:
 * each option is one the user could type, and a person still has to confirm what it means.
 */
function findFlags(
  first: ReviewError,
  initial: Choices,
  traces: NormalizedTrace[],
  attempt: Attempt,
  hasHoldout: boolean,
): Choices | null {
  let budget = 40;
  const minEligible = hasHoldout ? 3 : 4;
  const passes = (choices: Choices) => budget-- > 0 ? attempt(choices) : first;
  const search = (error: ReviewError, choices: Choices, depth: number): Choices | null => {
    if (!depth) return null;
    const selectable = error.code === "selector_mismatch" || error.code === "verification_failed" ||
      causeOf(error, hasHoldout).check === "workflow";
    const options: Array<Partial<Choices>> = [...error.alternatives];
    // For a skipped action the alternatives already hold every tag that leaves no run unchecked.
    if (selectable && !choices.selectorTags && error.code !== "skipped_action") options.push(...selectableTags(traces, minEligible).map(tag => ({ selectorTags: [tag] })));
    if (error.code === "selector_mismatch") options.push({ selectorTags: undefined });
    for (const option of options) {
      if (budget <= 0) return null;
      const next = { ...choices, ...option };
      const result = passes(next);
      if (!result) return next;
      // Continue only when this option moved the review past the original cause.
      const found = result.code === error.code ? null : search(result, next, depth - 1);
      if (found) return found;
    }
    return null;
  };
  const found = search(first, initial, 3);
  if (!found) return null;
  // Drop choices that were not needed, so the advice names the fewest flags.
  let minimal = found;
  // Try without the reply field first. When two tools match, naming the one to protect is the real choice, and
  // a status word that only one of them returns would settle it by accident.
  for (const key of ["successPath", "arg", "tool"] as const) {
    if (minimal[key] === initial[key]) continue;
    const without = key === "successPath"
      ? { ...minimal, successPath: initial.successPath, successPresent: initial.successPresent, successText: initial.successText, successArg: initial.successArg, successEquals: initial.successEquals }
      : { ...minimal, [key]: initial[key] };
    if (!attempt(without)) minimal = without;
  }
  return minimal;
}

function causeOf(error: ReviewError, hasHoldout = true): { check: CheckId; fix: Fix; finding: string; action: string } {
  if (!hasHoldout && error.code === "too_few_cases") {
    return {
      check: "samples",
      fix: "export",
      finding: "fewer than 4 good runs",
      action: "Export at least 4 runs in which the agent took the action and did the right thing. Or keep 3 in --file and pass another one with --holdout.",
    };
  }
  if (!hasHoldout && error.code === "no_training_cases") {
    return {
      check: "samples",
      fix: "export",
      finding: "no runs in --file",
      action: "Export at least 4 runs in which the agent did the right thing.",
    };
  }
  if (error.code !== "verification_failed") {
    const [check, fix, finding, action] = CAUSES[error.code];
    if (error.code === "ack_other_field" && typeof error.alternatives[0]?.successEquals === "string") {
      return { check, fix, finding: "the reply has a word instead of true or false", action: "If that word means success, select it with --success-path and --success-equals." };
    }
    if (error.reasons.includes("one_tool")) {
      return { check, fix, finding: "one tool does both the lookup and the action", action: "Give the lookup and the action tool names of their own, then record the runs again. A small function around the general tool is enough." };
    }
    return { check, fix, ...(error.advice ?? { finding, action }) };
  }
  const [check, , finding, action] = VERIFICATION.find(([, kinds]) => error.reasons.some(r => kinds.test(r))) ?? VERIFICATION.at(-1)!;
  return { check, fix: "export", finding, action };
}

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** What the write looks like when no rule exists yet. Informational, and never part of the verdict. */
function observeWrite(training: NormalizedTrace[], choices: Choices): { status: CheckStatus; detail: string } {
  const root = training.map(t => t.steps.filter(s => s.agentScopeId === "root"));
  const tool = choices.tool ?? root[0]?.at(-1)?.canonicalToolKey;
  const calls = root.map(steps => steps.filter(s => s.canonicalToolKey === tool));
  const basis = choices.tool ? "the tool after --require-outcome" : "each run's last call, which may not be the action";
  if (!tool || calls.some(c => !c.length)) return { status: "not_checked", detail: "habaki doesn't know yet which tool is the action" };
  if (calls.some(c => c.length > 1)) return { status: "fail", detail: `it runs more than once in a run (${basis})` };
  const writes = calls.map(c => c[0]!) as NormalizedStep[];
  if (acknowledgementPaths({ writes, runs: training, arg: choices.arg }, choices).length) {
    return { status: "pass", detail: `one call per run, and its reply says that it worked (${basis})` };
  }
  const { finding } = causeOf(diagnoseMissingAcknowledgement([{ writes, arg: choices.arg }], choices, training));
  return { status: "fail", detail: `${finding} (${basis})` };
}

function count(traces: NormalizedTrace[], { selectorTags, forbidTags }: Choices): CaseCounts {
  const selected = eligible(traces, selectorTags, forbidTags).length;
  return { closed: traces.length, eligible: selected, excluded: traces.length - selected };
}

export function diagnoseInvalidExport(message: string, shared: Shared): Diagnosis {
  const [, fix, finding, action] = CAUSES.invalid_export;
  return {
    schemaVersion: 1, verdict: "unsupported", reason: "invalid_export", message,
    scope: shared.hasHoldout ? "training_and_holdout" : "training_only",
    formats: { training: null, holdout: null }, counts: { training: null, holdout: null },
    checks: CHECKS.map(([id]) => id === "export" ? { id, status: "fail", detail: finding }
      : { id, status: "not_checked", detail: "needs a file that can be read" }),
    outsideContractScope: outsideScopeFor(shared.choices),
    next: { fix, flags: [], removeFlags: [], action, command: command(shared.choices, shared, true) },
  };
}

export function diagnoseWorkflow(input: Shared & { config: HabakiConfig; train: LoadedExport; held?: LoadedExport }): Diagnosis {
  const { choices, config, train, held } = input;
  const hasHoldout = held !== undefined;
  let approved: BehavioralContractFile | undefined;
  const attemptWith = (review: typeof reviewRuns, candidate: Choices): ReviewError | null => {
    try {
      // The same engine that saves a review, so the preview cannot promise more than approval accepts.
      if (held) {
        approved = review(train.traces, held.traces, config, candidate, () => {});
      } else {
        const split = splitAutoHoldout(train.traces, candidate.selectorTags, candidate.forbidTags);
        approved = review(split.train, split.held, config, candidate, () => {});
      }
      return null;
    } catch (error) {
      return error instanceof ReviewError ? error : new ReviewError("habaki couldn't judge these runs. Check that every run in the file is complete and finished.");
    }
  };
  // Looking for runs without the action takes several reviews, so only the first attempt does it.
  const attempt: Attempt = candidate => attemptWith(reviewRuns, candidate);
  const error = attemptWith(reviewWorkflow, choices);
  const resolved = error ? findFlags(error, choices, train.traces, attempt, hasHoldout) : choices;
  const cause = error && causeOf(error, hasHoldout);
  const verdict: Verdict = !error ? "eligible" : resolved || cause!.fix === "config" || error.skipped ? "needs_flags" : "unsupported";

  // Show the rest of the checklist with the flags that work, or with the supplied ones if none do.
  const effective = resolved ?? choices;
  const training = eligible(train.traces, effective.selectorTags, effective.forbidTags);
  const supplied = flagsOf(choices);
  const wanted = flagsOf(effective);
  const changed = (a: Choices, b: Choices, key: keyof Choices) => a[key] !== b[key] && b[key] !== undefined;
  const flags = wanted.filter(flag => !supplied.includes(flag) ||
    FLAG_KEYS.some(([key, name]) => name === flag && changed(choices, effective, key)) ||
    (flag === "--accept-call" && changed(choices, effective, "acceptCalls")) ||
    (flag === "--success-path" && changed(choices, effective, "successPath")) ||
    (flag === "--success-present" && (changed(choices, effective, "successPath") || changed(choices, effective, "successPresent"))) ||
    (flag === "--success-arg" && changed(choices, effective, "successArg")) ||
    (flag === "--success-text" && changed(choices, effective, "successText")) ||
    (flag === "--success-equals" && changed(choices, effective, "successEquals")));
  const removeFlags = supplied.filter(flag => !wanted.includes(flag));

  const counts = { training: count(train.traces, choices), holdout: held ? count(held.traces, choices) : null };
  const describe = ({ closed, eligible: n, excluded }: CaseCounts) => plural(closed, "run") + (excluded ? `, ${n} used, ${excluded} left out by the tags` : "");
  const everyCase = training.map(t => new Set(t.steps.filter(s => s.agentScopeId === "root").map(s => s.canonicalToolKey)));
  const optional = [...new Set(everyCase.flatMap(tools => [...tools]))].filter(tool => !everyCase.every(tools => tools.has(tool))).length;

  let autoSplitSummary = `${plural(training.length, "run")} in --file, and habaki needs 4`;
  if (!held && training.length >= 4) {
    try {
      const split = splitAutoHoldout(train.traces, effective.selectorTags, effective.forbidTags);
      const splitTrain = eligible(split.train, effective.selectorTags, effective.forbidTags).length;
      const splitHeld = eligible(split.held, effective.selectorTags, effective.forbidTags).length;
      autoSplitSummary = `${plural(training.length, "run")}: habaki learns from ${splitTrain} and tests the rule on ${splitHeld === 1 ? "the newest" : `the newest ${splitHeld}`}`;
    } catch {
      // Fall back to default message
    }
  }

  const passing: Record<CheckId, string> = {
    export: [FORMAT_LABELS[train.format], (held ? "--file " : "") + describe(counts.training),
      counts.holdout && `--holdout ${held!.format === train.format ? "" : FORMAT_LABELS[held!.format] + " "}${describe(counts.holdout)}`,
    ].filter(Boolean).join(" · "),
    samples: held
      ? `habaki learns from ${training.length} (needs 3) and tests the rule on ${eligible(held.traces, effective.selectorTags, effective.forbidTags).length} (needs 1)`
      : autoSplitSummary,
    workflow: "every run does the same job" + (optional ? ` · ${plural(optional, "tool")} ${optional === 1 ? "runs" : "run"} in only some of them` : ""),
    correlation: choices.onlyOnce ? choices.idSeenEarlier ? "the ID that the action sends was somewhere earlier in the run" : "not part of the plain rule (add --id-seen-earlier or --check-lookup to check it)"
      : approved?.contracts.some(c => c.hardInvariants.writePreconditions.some(p => p.sameRequest)) && (!error || resolved)
      ? "the lookup was asked for the ID that the action sends" : "the action sends what an earlier lookup returned",
    write: choices.onlyOnce ? "one action per run, and its reply shows no failure" : "one action per run, and its reply says that it worked",
  };

  const order = CHECKS.map(([id]) => id);
  const blockedAt = cause ? order.indexOf(cause.check) : order.length;
  const flagged = new Set<CheckId>(flags.map(flag =>
    ["--selector-tag", "--forbid-tag", "--forbid-excluded", "--accept-call"].includes(flag) ? "workflow" : flag.startsWith("--success") ? "write" : "correlation"));
  const checks = order.map((id, i): Diagnosis["checks"][number] => {
    if (id === cause?.check) {
      return { id, status: verdict === "needs_flags" ? "needs_flags" : "fail", detail: cause.finding };
    }
    if (resolved && error) {
      return { id, status: flagged.has(id) ? "needs_flags" : "pass", detail: passing[id] + (id === "export" ? "" : " (with the options below)") };
    }
    if (id === "correlation" && error?.code === "repeated_write") {
      return { id, status: "not_checked", detail: "needs one action per run first" };
    }
    if (i < blockedAt) return { id, status: "pass", detail: passing[id] };
    if (id === "write" && cause?.check === "correlation") return { id, ...observeWrite(training, choices) };
    return { id, status: "not_checked", detail: "not checked until the problem above is fixed" };
  });

  // With another problem in front, nothing has said yet which calls --accept-call is about.
  const stopped = error?.code !== "flagged_call" && flags.includes("--accept-call") && resolved
    ? attempt({ ...resolved, acceptCalls: choices.acceptCalls })?.flagged : undefined;
  /** The option that settles the first question can lead to a problem that no option settles. Say so now, not one run later. */
  const behind = (): string => {
    if (cause!.fix !== "flags") return "";
    const later = error!.alternatives.slice(0, 5).map(option => attempt({ ...choices, ...option })).find(next => next && next.code !== error!.code);
    if (!later) return "";
    const { finding, action: step } = causeOf(later, hasHoldout);
    return ` That leaves one more problem: ${finding}. ${step}`;
  };
  const action = !error
    ? "Run this to see the rule. Before you save it, check that it names the right action, and that the reply it wants means the action worked."
    : error.code === "ack_unchanged" && resolved ? // No field proves the change, so the flags only help to check the call.
      `Have the tool return a field about the change, such as {"ok": true}, then record the runs again. If you can't change the tool, rerun with ${flags.join(" and ")}. That rule checks the call, not its result.`
    : resolved ? [
      error.code === "skipped_action" ? "Check that those runs were right not to act." : "",
      removeFlags.length ? `Remove or correct ${removeFlags.join(" and ")}.` : "",
      flags.length ? `Rerun with ${flags.join(" and ")}.` : "",
      ...flags.map(flag => (flag === "--accept-call" && stopped ? `The safety checks stop ${describePlaces(stopped)}. ` : "") + FLAG_NOTES[flag]),
    ].filter(Boolean).join(" ")
    : error.code === "skipped_action" && (choices.selectorTags || choices.forbidTags)
      ? "Correct the tag if that run must not act. If it must, fix the agent. Then record the runs again."
      : cause!.action + behind() + (error.onlyOnce ? ` ${PLAIN_WAY_OUT}` : "");
  const untagged = !resolved && error?.code === "skipped_action" && !choices.selectorTags && !choices.forbidTags;
  const includeHoldoutInCmd = hasHoldout || (!resolved && (error?.code === "too_few_cases" || error?.code === "no_training_cases"));
  return {
    schemaVersion: 1, verdict, reason: error?.code ?? null, message: error?.message ?? null,
    scope: held ? "training_and_holdout" : "training_only",
    formats: { training: train.format, holdout: held?.format ?? null }, counts, checks,
    outsideContractScope: outsideScopeFor(choices, error ? undefined : approved),
    next: {
      fix: !error ? null : resolved ? "flags" : cause!.fix,
      flags: error ? flags : [], removeFlags, action,
      command: command(untagged ? { ...choices, selectorTags: ["TAG"], forbidTags: ["NO_ACTION_TAG"] } : effective, { ...input, hasConfig: input.hasConfig || cause?.fix === "config" }, !!error, includeHoldoutInCmd),
    },
  };
}

const MARKS: Record<CheckStatus, string> = { pass: "ok  ", needs_flags: "flag", fail: "FAIL", not_checked: "--  " };
const VERDICTS: Record<Verdict, string> = {
  eligible: "eligible", needs_flags: "needs flags", unsupported: "unsupported as exported",
};

export function formatDiagnosis(d: Diagnosis): string {
  return [
    "habaki protect --diagnose · read-only, offline, nothing saved",
    "",
    ...d.checks.map((check, i) => `  ${MARKS[check.status]}  ${i + 1}. ${CHECKS[i]![1].padEnd(17)} ${check.detail}`),
    "",
    "  6. What the rule doesn't check, so keep your own tests for it",
    ...d.outsideContractScope.map(line => `     - ${line}`),
    "",
    `Verdict: ${VERDICTS[d.verdict]}${d.reason ? ` (${d.reason})` : ""}`,
    ...(d.verdict === "eligible" && d.scope === "training_only" ? ["habaki can learn a rule from these runs."] : []),
    ...(d.message ? [d.message] : []),
    "",
    `Next: ${d.next.action}`,
    `  ${d.next.command}`,
    // People send this checklist to others, so it holds no names, not even in a terminal.
    ...(d.reason === "skipped_action"
      ? ["Tip: run habaki protect --file <export> --out ./review in a terminal to see which runs these are."]
      : d.reason === "flagged_call"
        ? ["Tip: run habaki protect --file <export> --out ./review in a terminal to see which tool it is."]
      : d.verdict === "needs_flags" && !(d.next.fix === "export" || d.next.fix === "workflow")
        ? ["Tip: run habaki protect --file <export> --out ./review in a terminal, and habaki asks you what it needs to know."]
        : []),
    ...(d.verdict === "unsupported" && hasContact()
      ? ["", `Think it should fit? Send this checklist to ${CONTACT}. It has no names, IDs or values from your traces.`]
      : []),
  ].join("\n");
}
