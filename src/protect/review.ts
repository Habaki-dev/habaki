import { plural, quoted } from "../messages.js";
import { print } from "../terminal.js";
import { createHash } from "node:crypto";
import {
  checkTracesAgainstContract, evaluateSanitizedJsonPath, extractStepArgValue, sourceValues, isGoodRead, isIdField, isLookupHere, isRefusedCall, LOOKUP_RETRIES, mayAskAgain,
  askedFor, foundNothing, incompleteRead, repeatsRequest, repeatsWithError, reportsError, returnedBefore, sourcedRules, valueSource, withoutSingleLists,
} from "../analyze/check.js";
import { labelCases } from "../analyze/case-names.js";
import { MAX_ARRAY_ITEMS, MAX_PATH_DEPTH } from "../analyze/key-shape.js";
import { flattenObjectLeaves } from "../analyze/loops.js";
import { analyzeTraces } from "../analyze/pipeline.js";
import { contradictions, echoes, isOn, isTrialField, receiptDoubt, STATUS_KEY_RE } from "../analyze/reply.js";
import { isCodeField, isCountField, readCode } from "../analyze/reply-fields.js";
import { amountsOf, compareValues, countDistinct, isSameValue, type Notations } from "../analyze/notation.js";
import { anyLeaf, hasExactly, holdsValue, isTextId, isWorkedOut, standsInText } from "../analyze/same-value.js";
import { fixedWords, learnSuccessText, matchesSuccessText } from "../analyze/success-text.js";
import { isRedacted, ScanPrivacySession } from "../analyze/redact.js";
import { canonicalJson, collapseScopeRetries } from "../analyze/retries.js";
import { emptyConfig, resolveToolPolicy, withObservedPolicies, type HabakiConfig } from "../config.js";
import { buildContractFileFromReport } from "../emit/contract.js";
import { normalizeTraceBundle, parseTimestampNs, type RawTraceBundle } from "../ingest/normalizer.js";
import { describeShownLimits, fixedValue, learnShownArguments, unusableNames } from "./sent-values.js";
import { describeOtherRules } from "../emit/plain-english.js";
import type { TraceRecorder } from "../sdk/recorder.js";
import { addsToOne, detectEmpiricalNativePrefixes, hasUnclearName, isHardToUndo, isLookupName, isStatusCheckName, readsByName, mayBeLookupName, normalizeObservedToolName, runsAnything, subjectWords, toolRole, type ToolRole } from "../ingest/tool-names.js";
import {
  BehavioralContractFileSchema,
  describeDone,
  describeSuccess,
  isSafeStaticJsonPath,
  isFromMany,
  needsVersion3,
  preparingTools,
  OutcomeRuleSchema,
  SAFE_SUCCESS_STRING_RE,
  type BehavioralContractFile,
  type OutcomeRule,
  type PreparingStep,
  type ReplyException,
  type ToolContractSpec,
  type WorkflowContract,
  type WritePreconditionRule,
} from "../ir/contract.js";
import type { NormalizedStep, NormalizedTrace } from "../ir/trace.js";
import type { ClusterReport, EmpiricalSecurityFinding } from "../ir/workflow.js";
import { ACCEPTED_CALL_KINDS, acceptedKindOf, describeAcceptedCalls, describeDanger, isAcceptedCall, type AcceptedCall, type AcceptedCallKind } from "../analyze/accepted-calls.js";
import { runEmpiricalSecurityAudit } from "../analyze/security.js";
import { findingTitles } from "../emit/labels.js";

import { learnWaits, mayWaitOn, requestOf, uncheckedWaits } from "../analyze/waits.js";
import { findPreparers, preparingSteps, withOneCallEach, type Preparer } from "./preparing.js";
import { copiesOf, isBesideArgument, learnSameItems, listPathsOf, mayBeChance } from "./same-items.js";
import { describeCutTexts, findCutTexts } from "./cut-text.js";
import { describeStepReplies, learnStepReplies } from "./step-replies.js";
import { correctedBeside, correctedCalls, isClearRefusal } from "../analyze/clear-refusals.js";
import { earlierTries, isRetryKey, retryKeyOf } from "../analyze/same-key.js";
import { hasChangedStatus, isRestingStatus, shownArguments, wasSent, wasThereBefore, type Replies } from "./reply-evidence.js";

/** Closed set of rejection causes. Safe to print, unlike the values that triggered them. */
export type ReviewCode =
  | "unclassified"
  | "no_training_cases" | "no_holdout_cases" | "too_few_cases" | "selector_mismatch"
  | "trace_id_missing" | "case_label_invalid" | "overlapping_cases"
  | "evidence_missing"
  | "no_tool_calls" | "noop_cases" | "mixed_workflows" | "inconsistent_workflow" | "subagent_only" | "divergent_cases" | "skipped_action"
  | "required_tool_unknown" | "required_tool_read_only" | "tool_name_redacted"
  | "no_earlier_read" | "only_lookups" | "target_read_only" | "root_input_and_read" | "root_input_only" | "list_selection"
  | "constant_argument" | "id_not_matched" | "no_correlation" | "unclear_notation" | "dynamic_field" | "list_argument" | "prerequisite_mutating"
  | "required_arg_constant" | "required_arg_root_input" | "required_arg_unknown"
  | "ambiguous_target" | "ambiguous_acknowledgement"
  | "repeated_write" | "older_lookup" | "other_lookup" | "flagged_call"
  | "ack_output_missing" | "ack_inverted" | "ack_path_string" | "ack_path_mismatch"
  | "ack_other_field" | "ack_negative_field" | "ack_string" | "ack_text" | "ack_text_varies" | "ack_present_only" | "ack_unchanged" | "ack_not_boolean"
  | "verification_failed";

/** Good runs that never called the tool that the others called. They may be right, or that may be the bug. */
export interface SkippedAction {
  tool: string;
  acted: number;
  /** The case: tag of each run that didn't act, or its trace ID. */
  runs: string[];
  /** How many of them got a reply that reports an error. They may have stopped because of it. */
  sawError: number;
}

/** One kind of finding on one tool, over all good runs. */
export interface FlaggedCall {
  tool: string;
  finding: EmpiricalSecurityFinding;
  /** What --accept-call would take, or undefined when nothing accepts it. */
  kind?: AcceptedCallKind;
  runs: number;
  /** Where the first one is: the run in the file, and the call in that run. Both count from 1. */
  first: { file: "--file" | "--holdout"; run: number; call: number };
}

export class ReviewError extends Error {
  constructor(
    message: string,
    readonly code: ReviewCode = "unclassified",
    /** Flag choices that may resolve the rejection. RAM only. These hold private names, so never print them. */
    readonly alternatives: Array<Partial<Choices>> = [],
    /** Closed-set check kinds behind a failed verification. */
    readonly reasons: string[] = [],
    /** Set when the only problem is that some runs never took the action. RAM only, like the alternatives. */
    readonly skipped?: SkippedAction,
    /** The tool that the question is about. RAM only: the fit check and piped output never name it. */
    readonly tool?: string,
    /** Calls that the safety checks stopped, by tool. RAM only, because it has tool names. */
    readonly flagged?: FlaggedCall[],
  ) {
    super(message);
    this.name = "ReviewError";
  }

  /**
   * The runs that this error is about, when the others were fine. RAM only: their case names go to a terminal and nowhere
   * else. A private field, because Node.js prints every other one when nobody catches the error.
   */
  #runs?: NormalizedTrace[];
  get runs(): NormalizedTrace[] | undefined { return this.#runs; }
  about(runs: NormalizedTrace[]): this {
    this.#runs = runs;
    return this;
  }

  /** The action that the plain rule could check, when the rule with a lookup was refused. RAM only, like the alternatives. */
  onlyOnce?: string;

  /** What the fit check says instead of the usual finding and next step for this code. Never holds a name or a value. */
  advice?: { finding: string; action: string };

  withAdvice(finding: string, action: string): this {
    this.advice = { finding, action };
    return this;
  }
}

export interface Choices {
  selectorTags?: string[];
  /** Static tags on which calling the protected write tool is forbidden (zero calls allowed). */
  forbidTags?: string[];
  /** Forbid calling the protected write tool on any trace excluded by selectorTags. */
  forbidExcluded?: boolean;
  tool?: string;
  arg?: string;
  successPath?: string;
  successEquals?: boolean | string;
  /** Opt-in: accept any ID or other single value at successPath (for APIs without boolean/status acks). Never text. */
  successPresent?: boolean;
  /** Opt-in: the wording of a plain-text reply that worked, such as "Ticket # assigned". successPath defaults to "$". */
  successText?: string;
  /** Opt-in: the reply shows the value of this argument at successPath, such as the assignee on the ticket. */
  successArg?: string;
  /** Opt-in, needs `tool`: a reply with this value at this path says the write was turned down before it ran. */
  refusedPath?: string;
  /** The value that means refused. Defaults to true. */
  refusedEquals?: boolean | string;
  /** Opt-in: accept a write on any record that the run looked up before it, not only the latest. */
  allowOlderLookup?: boolean;
  /**
   * Opt-in, an extra step for `onlyOnce`, which it turns on: the ID also has to be somewhere earlier in the run.
   * A made-up ID is then "can't tell", and a wrong one that the run shows passes.
   */
  idSeenEarlier?: boolean;
  /**
   * The plain rule: the action runs once and its reply shows no failure. No lookup and no other tool. `habaki protect`
   * sets it unless a flag asks for more. Here it is off by default, so code that calls this gets the rule it always got.
   */
  onlyOnce?: boolean;
  /** Opt-in: a kind of call that the safety checks stop, accepted for one tool. The contract and every check show it. */
  acceptCalls?: AcceptedCall[];
  /** Opt-in: arguments of the action that have to have the value that every good run sent. */
  fixedArgs?: string[];
  /** Warn on tools absent from training, including writes, instead of blocking them. */
  allowNewTools?: boolean;
  /** Leaves out every setting that lets a run pass with a warning or by another way than the good runs took. */
  strict?: boolean;
  /** Opt-in: results may show every case name, not only names made of everyday test words. */
  showCaseNames?: boolean;
}

export interface AckOption {
  successPath: string;
  successEquals?: boolean | string;
  successPresent?: true;
  successText?: string;
  successArg?: string;
}

interface Candidate {
  outcome: OutcomeRule;
  read: string;
  /** Undefined if the lookup's reply leaves the value out. */
  source?: string;
  rootInputPath?: string;
  distinct: number;
  rule: WritePreconditionRule;
}

const STANDARD_ACK_RE = /^(ok|success|succeeded|acknowledged)$/i;
const STANDARD_STATUS_VALUES = new Set([
  "ok", "done", "success", "succeeded", "created", "sent", "posted",
  "updated", "completed", "accepted", "published", "routed", "resolved",
  "approved", "queued", "delivered", "committed",
]);

export function eligible(
  traces: NormalizedTrace[],
  tags?: string[],
  forbidTags?: string[],
): NormalizedTrace[] {
  const forbidSet = forbidTags?.length ? new Set(forbidTags.map(t => t.toLowerCase())) : null;
  if (!tags) {
    if (!forbidSet) return traces;
    return traces.filter(trace => !trace.tags.some(tag => forbidSet.has(tag.toLowerCase())));
  }
  const selected = new Set(tags.map(t => t.toLowerCase()));
  return traces.filter(trace => {
    const matchesSel = trace.tags.some(tag => selected.has(tag.toLowerCase()));
    const matchesForbid = forbidSet ? trace.tags.some(tag => forbidSet.has(tag.toLowerCase())) : false;
    return matchesSel && !matchesForbid;
  });
}

function traceStartEpochMs(t: NormalizedTrace): number {
  const candidates = [t.startedAt, ...t.steps.map(s => s.startedAt)].filter(
    (v): v is string => typeof v === "string" && v.length > 0,
  );
  let best = Number.POSITIVE_INFINITY;
  for (const iso of candidates) {
    const ms = Date.parse(iso);
    if (Number.isFinite(ms) && ms < best) best = ms;
  }
  return Number.isFinite(best) ? best : Number.NEGATIVE_INFINITY;
}

/** Deterministic single-file auto-holdout: holds out the chronologically latest ~25% of eligible cases (min 1, keeping >=3 training). */
export function splitAutoHoldout(
  traces: NormalizedTrace[],
  selectorTags?: string[],
  forbidTags?: string[],
): { train: NormalizedTrace[]; held: NormalizedTrace[] } {
  if (!traces.length) {
    throw new ReviewError(
      "--file has no runs in it. habaki needs at least 4 good runs, in which the agent did the right thing. It learns the rule from 3 of them and tests it on the fourth. To see how it works first, run habaki protect --demo.",
      "no_training_cases",
    );
  }
  const selected = selectorTags ? new Set(selectorTags.map(t => t.toLowerCase())) : null;
  const forbidSet = forbidTags?.length ? new Set(forbidTags.map(t => t.toLowerCase())) : null;
  const isEligible = (t: NormalizedTrace) => {
    const matchesForbid = forbidSet ? t.tags.some(tag => forbidSet.has(tag.toLowerCase())) : false;
    if (matchesForbid) return false;
    return !selected || t.tags.some(tag => selected.has(tag.toLowerCase()));
  };
  const eligibleIndices: number[] = [];
  const excludedIndices: number[] = [];
  traces.forEach((t, idx) => {
    if (isEligible(t)) eligibleIndices.push(idx);
    else excludedIndices.push(idx);
  });
  if (eligibleIndices.length < 4) {
    if (selectorTags) {
      throw new ReviewError(
        `--selector-tag fits ${eligibleIndices.length} of ${traces.length} runs in --file. habaki needs at least 4: it learns the rule from 3 and tests it on the fourth. You can also pass the runs to test on as a file of their own with --holdout.`,
        "selector_mismatch",
      );
    }
    throw new ReviewError(
      `--file has ${plural(eligibleIndices.length, "run")} to learn from. habaki needs at least 4 good runs: it learns the rule from 3 and tests it on the fourth. You can also pass the runs to test on as a file of their own with --holdout.`,
      "too_few_cases",
    );
  }
  const byTime = (a: number, b: number) => {
    const ta = traceStartEpochMs(traces[a]!);
    const tb = traceStartEpochMs(traces[b]!);
    if (ta !== tb) return ta - tb;
    return a - b;
  };
  eligibleIndices.sort(byTime);
  excludedIndices.sort(byTime);
  const holdoutEligible = Math.max(1, Math.min(eligibleIndices.length - 3, Math.floor(eligibleIndices.length * 0.25)));
  const heldSet = new Set<number>(eligibleIndices.slice(-holdoutEligible));
  if (excludedIndices.length >= 2) {
    const holdoutExcluded = Math.max(1, Math.floor(excludedIndices.length * 0.25));
    for (const idx of excludedIndices.slice(-holdoutExcluded)) heldSet.add(idx);
  }
  const train: NormalizedTrace[] = [];
  const held: NormalizedTrace[] = [];
  traces.forEach((t, idx) => {
    if (heldSet.has(idx)) held.push(t);
    else train.push(t);
  });
  return { train, held };
}

const NO_CONTENT = "The export has tool calls but not their inputs or outputs, so habaki cannot tell the runs apart or match a lookup to a write. " +
  "Turn content capture on in your tracing setup and export again. In PydanticAI this is InstrumentationSettings(include_content=True). From the Langfuse API, ask for fields=core,basic,io.";

// Compare identities in RAM only. A new trace ID alone does not make a rerun independent.
function assertIndependent(traces: NormalizedTrace[]): void {
  const privacy = new ScanPrivacySession();
  const seen = new Set<string>();
  for (const trace of traces) {
    const cases = trace.tags.map(t => t.trim().toLowerCase()).filter(t => t.startsWith("case:"));
    if (!trace.traceId.trim()) {
      throw new ReviewError("A run in the export has no ID. Give every run a traceId of its own.", "trace_id_missing");
    }
    if (cases.length > 1 || cases[0] === "case:") {
      throw new ReviewError("A run has an empty case: tag or more than one. Give a run at most one, for example case:t1.", "case_label_invalid");
    }
    const input = trace.rootInput;
    const hasInput = input != null && (typeof input === "object" ? Object.keys(input).length : String(input).trim());
    const keys: Array<[string, string]> = [
      [`trace:${trace.traceId.trim()}`, "Two of the good runs have the same trace ID. Give every run its own traceId."],
      ...cases.map(tag => [tag, "Two of the good runs have the same case: tag. Learn the rule from one run of each case, and give every case its own tag, for example case:t1 to case:t4."] as [string, string]),
    ];
    if (hasInput) {
      keys.push([
        "input:" + privacy.hmacHex(canonicalJson(input)),
        "Two of the good runs have the same input. habaki tests the rule on runs that it didn't learn from, so each run needs its own input. " +
          "If they repeat a case, learn the rule from one run of each case. If your agent always gets the same instruction, " +
          "record what was different as another field of the input, such as the name of the inbox.",
      ]);
    } else if (trace.steps.length) {
      const calls = trace.steps.map(s => [s.canonicalToolKey, s.input, s.output]);
      keys.push([
        "calls:" + privacy.hmacHex(canonicalJson(calls)),
        "Two of the good runs made the same tool calls, and neither has an input. Record the input of every run, and learn the rule from one run of each case.",
      ]);
    }
    for (const [key, message] of keys) {
      if (seen.has(key)) {
        // Without inputs and outputs every run of a workflow looks the same, so blame the export and not the runs.
        if (key.startsWith("calls:") && trace.steps.every(s => s.input == null && s.output == null)) {
          throw new ReviewError(NO_CONTENT, "evidence_missing");
        }
        throw new ReviewError(message, "overlapping_cases");
      }
      seen.add(key);
    }
  }
}

/** The rule's argument is settled before this, so only the field that proves success can still be open. */
function describeAmbiguity(candidates: Candidate[]): ReviewError {
  const allBool = candidates.every(c => !c.outcome.successPresent && typeof (c.outcome.successEquals ?? true) === "boolean");
  return new ReviewError(
    `${candidates.length} fields in the reply could each say that the action worked. Rerun with --success-path '$.field' to name the one that means success${allBool ? "" : ", and with --success-equals and its value if it isn't true or false"}.`,
    "ambiguous_acknowledgement",
    candidates.map(({ outcome: o }) => ({
      tool: o.canonicalToolKey,
      arg: o.requiredArgPath,
      successPath: o.successPath,
      ...(o.successArg !== undefined ? { successArg: o.successArg, successEquals: undefined }
        : o.successText !== undefined ? { successText: o.successText, successEquals: undefined }
        : o.successPresent ? { successPresent: true, successEquals: undefined } : { successEquals: o.successEquals ?? true }),
    })),
    [], undefined, candidates[0]!.outcome.canonicalToolKey,
  );
}

const isListRule = isFromMany;

/** Where a tool is first called, summed over all runs, to put the tools in order. */
const usualPosition = (tool: string, runs: NormalizedTrace[]): number => runs.reduce((sum, run) =>
  sum + run.steps.findIndex(s => s.agentScopeId === "root" && s.canonicalToolKey === tool), 0);

/** Whether a tool can be what opened a record. The person's own config decides, and otherwise its name. */
function mayBeLookup(tool: string, config: HabakiConfig): boolean {
  const { sideEffect, verified } = resolveToolPolicy(tool, config);
  return sideEffect !== "mutating" && ((verified && sideEffect === "read_only") || mayBeLookupName(tool));
}

/**
 * Several lookups can hold the ID that a tool was sent: a search, the ticket opened from it, then its history. The one
 * rule for all of them: take the first lookup that returned a single record. A list only shows which records there
 * were, and the lookups after the first repeat an ID that the agent already had.
 */
function chooseLookup<T extends { rule: WritePreconditionRule }>(items: T[], runs: NormalizedTrace[], config: HabakiConfig): T {
  const rank = ({ rule }: T) =>
    [Number(isListRule(rule)), Number(!mayBeLookup(rule.requiredReadTool, config)), usualPosition(rule.requiredReadTool, runs)];
  return [...items].sort((a, b) => {
    const [x, y] = [rank(a), rank(b)];
    const at = x.findIndex((n, i) => n !== y[i]);
    return at < 0 ? 0 : x[at]! - y[at]!;
  })[0]!;
}

/** Leaves one lookup for each argument, so the person never has to choose between two that return the same ID. */
function oneLookupEach<T extends { rule: WritePreconditionRule }>(items: T[], runs: NormalizedTrace[], config: HabakiConfig): T[] {
  const byArgument = new Map<string, T[]>();
  for (const item of items) {
    const key = `${item.rule.writeTool}\0${item.rule.correlatedArgPath}`;
    byArgument.set(key, [...(byArgument.get(key) ?? []), item]);
  }
  return [...byArgument.values()].map(group => chooseLookup(group, runs, config));
}

function isNonEmptyPresentScalar(val: unknown): boolean {
  if (val === undefined || val === null || typeof val === "object" || val === false || isRedacted(val)) return false;
  if (typeof val === "string") return val.trim().length > 0;
  // 0 rows changed means that nothing happened, and exit code 1 that it failed.
  if (typeof val === "number") return Number.isFinite(val) && val !== 0;
  return val === true;
}

export function isCorrelatableScalar(val: unknown): val is string | number {
  if (typeof val === "string") return val.trim().length > 0 && !isRedacted(val);
  if (typeof val === "number") return Number.isFinite(val);
  return false;
}

export function normalizeWildcardPath(segments: string[], privacy: ScanPrivacySession): string | null {
  if (segments.length === 0) return "$";
  const normalized = segments.map(seg => (/^\[\d+\]$/.test(seg) ? "[*]" : seg));
  const path = privacy.sanitizeJsonPath(normalized);
  return isSafeStaticJsonPath(path, privacy, { allowWildcard: true, requireDollar: true }) ? path : null;
}

export function normalizeConcretePath(segments: string[], privacy: ScanPrivacySession): string | null {
  if (segments.length === 0) return "$";
  if (segments.some(seg => seg.startsWith("["))) return null;
  const path = privacy.sanitizeJsonPath(segments);
  return isSafeStaticJsonPath(path, privacy, { allowWildcard: false, requireDollar: true }) ? path : null;
}

function reconcileTrainingTraces(training: NormalizedTrace[], config: HabakiConfig): NormalizedTrace[] {
  const allSteps = training.flatMap(t => t.steps);
  const empiricalNativePrefixes = detectEmpiricalNativePrefixes(allSteps);
  const policy = withObservedPolicies(config, allSteps);
  const privacy = new ScanPrivacySession();
  return training.map(trace => ({
    ...trace,
    steps: trace.steps.map(step => {
      const nextKey = normalizeObservedToolName(step.canonicalToolKey, {
        mcpServer: step.cliInvocation?.allowlistedReadOnly ? undefined : step.mcpServer,
        toolAliases: policy.toolAliases,
        stripToolPrefixes: policy.stripToolPrefixes,
        extraStripPrefixes: empiricalNativePrefixes,
      });
      return privacy.sanitizeStep({
        ...step,
        canonicalToolKey: nextKey,
        policy: resolveToolPolicy(nextKey, policy, empiricalNativePrefixes),
      });
    }),
  }));
}

/** Every completed lookup before the write, for runs that looked at more than one record. */
function precedingGoodReads(write: NormalizedStep, reads: NormalizedStep[]): NormalizedStep[] {
  return reads.filter(read => latestPrecedingGoodRead(write, [read]) !== null);
}

function latestPrecedingGoodRead(
  write: NormalizedStep, reads: NormalizedStep[], roundedStarts = false,
): NormalizedStep | null {
  const dispatch = write.timingSource === "span" ? parseTimestampNs(write.startedAt) : null;
  let best: NormalizedStep | null = null;
  let bestEnd: bigint | null = null;
  for (const read of reads) {
    if (read.parallelGroupId && read.parallelGroupId === write.parallelGroupId) continue;
    if (read.isError || (read.httpStatus ?? 0) >= 400 || read.errorClass) continue;
    if (read.output == null || read.ioTruncated || read.hasIoPayload === false) continue;
    if (dispatch !== null) {
      const start = parseTimestampNs(read.startedAt);
      const end = read.timingSource === "span" ? parseTimestampNs(read.endedAt) : null;
      if (start !== null && start > dispatch) continue;
      if (end !== null && !returnedBefore(start, end, dispatch, roundedStarts)) continue;
      if (start === dispatch && read.stepIndex >= write.stepIndex) continue;
      if (end !== null) {
        if (bestEnd === null || end > bestEnd) {
          bestEnd = end;
          best = read;
        }
        continue;
      }
    }
    if (read.stepIndex < write.stepIndex && bestEnd === null) best = read;
  }
  return best ?? (roundedStarts ? null : latestPrecedingGoodRead(write, reads, true));
}

interface DiscoveredCorrelation {
  rule: WritePreconditionRule;
  kind: "read_only" | "root_input_and_read";
  writes: NormalizedStep[];
  distinct: number;
  argIsString: boolean;
}

/** The arguments of a call that a rule can name. */
export function argumentPaths(write: NormalizedStep, privacy: ScanPrivacySession): string[] {
  if (write.cliInvocation?.allowlistedReadOnly) return Object.keys(write.cliInvocation.extractedArgs);
  const paths = new Set<string>();
  for (const leaf of write.input ? flattenObjectLeaves(write.input) : []) {
    if (!leaf.pathSegments.length || leaf.pathSegments.some(s => s.startsWith("["))) continue;
    const path = privacy.sanitizeJsonPath(leaf.pathSegments).replace(/^\$\.?/, "");
    if (isSafeStaticJsonPath(path, privacy, { allowWildcard: false, requireDollar: false })) paths.add(path);
  }
  return [...paths];
}

/** Fields that hold an amount of money: `amount`, `refundAmount`, `total_usd`, `items.unit_price`. A `max_price` is only a wish. */
export function isAmountField(path: string): boolean {
  const words = path.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split(/[^a-z0-9]+/);
  return words.some(word => /^(?:amount|total|subtotal|price|fee)$/.test(word)) && !words.some(word => /^(?:max|min|maximum|minimum|count)$/.test(word));
}
export const isSameAmount = (a: unknown, b: unknown): boolean => isSameValue(a, b, ["amount"]) && amountsOf(a).some(amount => amount !== 0);

const fieldOf = (leaf: { pathSegments: string[] }): string => leaf.pathSegments.join(".");

/** The field of the run's input that has the value of this argument in every run, if there is one. */
function inputPathOf(values: unknown[], argPath: string, runs: NormalizedTrace[], privacy: ScanPrivacySession, matches = isSameValue, isWanted = (_path: string) => true): string | undefined {
  let shared: string[] | undefined;
  for (const [i, { rootInput }] of runs.entries()) {
    const matched = rootInput == null ? [] : flattenObjectLeaves(rootInput)
      .filter(leaf => matches(leaf.value, values[i], [argPath, fieldOf(leaf)])).flatMap(leaf => normalizeConcretePath(leaf.pathSegments, privacy) ?? []).filter(isWanted);
    shared = shared ? shared.filter(path => matched.includes(path)) : [...new Set(matched)];
    if (!shared.length) return undefined;
  }
  return shared?.[0];
}

/**
 * Directly mines single-write read->write correlations across training traces (independent of MSA clustering).
 * Supports concrete read fields, list-membership ([*]) fields, and root-input + read dual correlations.
 */
function discoverDirectCorrelations(
  reconciled: NormalizedTrace[],
  config: HabakiConfig,
): DiscoveredCorrelation[] {
  const latest = correlationsWith(reconciled, config, latestReadOnly);
  // Some good runs look at another record before they act. Whether the rule may allow that is decided when the
  // finished rule is checked against these runs, not here.
  const known = new Set(latest.map(({ rule }) => argumentKey(rule)));
  return [...latest, ...correlationsWith(reconciled, config, precedingGoodReads).filter(({ rule }) => !known.has(argumentKey(rule)))];
}

/**
 * Adds IDs that a lookup returned only inside a text, such as "msg_7 · open". A field of its own says more, so a text is
 * used only for an argument that nothing else matches. If the run's input names the record and the lookup was asked for
 * it, that says more too.
 */
function withTextMatches(direct: DiscoveredCorrelation[], requested: Match[], reconciled: NormalizedTrace[], config: HabakiConfig): DiscoveredCorrelation[] {
  const known = new Set([
    ...direct.map(({ rule }) => argumentKey(rule)),
    ...requested.filter(({ rule }) => !direct.some(other => other.rule.writeTool === rule.writeTool)).map(({ rule }) => argumentKey(rule)),
  ]);
  const found = [...direct];
  for (const readsBefore of [latestReadOnly, precedingGoodReads]) {
    const next = correlationsWith(reconciled, config, readsBefore, true).filter(({ rule }) => !known.has(argumentKey(rule)));
    found.push(...next);
    for (const { rule } of next) known.add(argumentKey(rule));
  }
  return found;
}

const argumentKey = (rule: WritePreconditionRule): string => `${rule.writeTool}\0${rule.correlatedArgPath}`;

const latestReadOnly = (write: NormalizedStep, reads: NormalizedStep[]): NormalizedStep[] => {
  const read = latestPrecedingGoodRead(write, reads);
  return read ? [read] : [];
};

function correlationsWith(
  reconciled: NormalizedTrace[],
  config: HabakiConfig,
  readsBefore: (write: NormalizedStep, reads: NormalizedStep[]) => NormalizedStep[],
  inText = false,
): DiscoveredCorrelation[] {
  const privacy = new ScanPrivacySession();
  const rootByTrace = reconciled.map(t => t.steps.filter(s => s.agentScopeId === "root"));
  if (!rootByTrace.length || rootByTrace.some(steps => steps.length < 2)) return [];

  const commonSingleWriteTools = [...new Set(rootByTrace[0]!.map(s => s.canonicalToolKey))].filter(toolKey => {
    if (toolKey.startsWith("redacted_tool_")) return false;
    if (privacy.sanitizeLabel(toolKey, "tool") !== toolKey) return false;
    const pol = resolveToolPolicy(toolKey, config);
    if (pol.sideEffect === "read_only") return false;
    return rootByTrace.every(steps => steps.filter(s => s.canonicalToolKey === toolKey).length === 1);
  });

  const discovered: DiscoveredCorrelation[] = [];
  for (const writeTool of commonSingleWriteTools) {
    const preparers = new Set(findPreparers(writeTool, reconciled).map(({ tool }) => tool));
    const writes = rootByTrace.map(steps => steps.find(s => s.canonicalToolKey === writeTool)!);
    if (writes.some(w => w.isError || (w.httpStatus ?? 0) >= 400 || w.hasIoPayload === false || w.ioTruncated || !w.input)) continue;

    const argPaths = argumentPaths(writes[0]!, privacy);

    // Preceding candidate read tools present before writeTool in every trace.
    const precedingTools = [...new Set(rootByTrace[0]!.map(s => s.canonicalToolKey))].filter(readTool => {
      if (readTool === writeTool || readTool.startsWith("redacted_tool_")) return false;
      if (privacy.sanitizeLabel(readTool, "tool") !== readTool) return false;
      if (resolveToolPolicy(readTool, config).sideEffect === "mutating" && !preparers.has(readTool)) return false;
      return rootByTrace.every((steps, i) =>
        readsBefore(writes[i]!, steps.filter(s => s.canonicalToolKey === readTool)).length > 0,
      );
    });
    if (!precedingTools.length) continue;

    for (const argPath of argPaths) {
      const argVals = writes.map(w => extractStepArgValue(w, argPath));
      if (!argVals.every(isCorrelatableScalar)) continue;
      const distinct = countDistinct(argVals, [argPath]);
      if (distinct < 2) continue;
      if (inText && (isAmountField(argPath) || !argVals.every(value => isTextId(value, isIdField(argPath))))) continue;

      // Check whether argPath also matches a concrete path in rootInput across all traces.
      const correlatedRootInputPath = inputPathOf(argVals, argPath, reconciled, privacy);

      for (const readTool of precedingTools) {
        const reads = rootByTrace.map((steps, i) =>
          readsBefore(writes[i]!, steps.filter(s => s.canonicalToolKey === readTool)),
        );
        let sourcePaths: string[] | null = null;
        for (let i = 0; i < reads.length; i++) {
          const matched = new Set<string>();
          for (const leaf of reads[i]!.flatMap(read => flattenObjectLeaves(read.output))) {
            if (inText ? !standsInText(leaf.value, argVals[i]) : !isSameValue(leaf.value, argVals[i], [argPath, fieldOf(leaf)])) continue;
            const p = normalizeWildcardPath(leaf.pathSegments, privacy);
            if (p) matched.add(p);
          }
          sourcePaths = sourcePaths === null ? [...matched] : sourcePaths.filter(p => matched.has(p));
          if (!sourcePaths.length) break;
        }
        if (!sourcePaths?.length) continue;
        // Prefer non-wildcard concrete path if both exist; tie-break stably by shortest path.
        sourcePaths.sort((a, b) => Number(a.includes("[*]")) - Number(b.includes("[*]")) || a.length - b.length || a.localeCompare(b));
        const sourcePath = sourcePaths[0]!;
        discovered.push({
          rule: {
            writeTool,
            requiredReadTool: readTool,
            correlatedArgPath: argPath,
            correlatedSourcePath: sourcePath,
            ...(correlatedRootInputPath ? { correlatedRootInputPath } : {}),
            ...(inText ? { inText: true as const } : {}),
          },
          kind: correlatedRootInputPath ? "root_input_and_read" : "read_only",
          writes,
          distinct,
          argIsString: typeof argVals[0] === "string",
        });
      }
    }
  }
  return discovered;
}

/**
 * When the input names the record, the analysis ties every lookup to the input and none to another lookup. If several
 * of them hold the ID, these rules say that they have to be about the same record, as they do for an input in words.
 */
function sameRecordRules(chosen: WritePreconditionRule, direct: DiscoveredCorrelation[], reconciled: NormalizedTrace[], config: HabakiConfig): WritePreconditionRule[] {
  const holders = new Map(direct
    .filter(({ rule }) => rule.writeTool === chosen.writeTool && rule.correlatedArgPath === chosen.correlatedArgPath)
    .map(({ rule }) => [rule.requiredReadTool, rule.correlatedSourcePath]));
  if (holders.size < 2) return [];
  // Lookups may run side by side, so what counts is the order they usually have, not which one finished first.
  const between = correlationsWith(reconciled, config, (_, reads) => reads.filter(isGoodRead)).filter(({ rule }) =>
    holders.has(rule.writeTool) && holders.get(rule.requiredReadTool) === rule.correlatedSourcePath &&
    usualPosition(rule.requiredReadTool, reconciled) < usualPosition(rule.writeTool, reconciled));
  return oneLookupEach(between, reconciled, config).map(({ rule: { correlatedRootInputPath: _, ...rule } }) => rule);
}

function percentileNum(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]!;
}

/**
 * How often a good run made the same call, by tool. Three disputes about three payments don't show that one may be filed
 * three times, so only the same request counts. A try that `check` won't count must not raise the limit either.
 */
function learnRepeatLimits(runs: NormalizedTrace[], action: string, { strict }: Choices): Map<string, number> {
  const limits = new Map<string, number>();
  for (const run of runs) {
    const steps = run.steps.filter(s => s.agentScopeId === "root");
    const corrected = strict ? new Set<number>() : correctedBeside(steps, action);
    const calls = new Map<string, number>();
    for (const step of collapseScopeRetries(steps).cleanSteps) {
      const request = requestOf(step);
      if (!request || step.isError || corrected.has(step.stepIndex)) continue;
      const key = `${step.canonicalToolKey}::${request}`;
      const count = (calls.get(key) ?? 0) + 1;
      calls.set(key, count);
      limits.set(step.canonicalToolKey, Math.max(limits.get(step.canonicalToolKey) ?? 1, count));
    }
  }
  return limits;
}

function buildDirectContract(
  reconciled: NormalizedTrace[],
  config: HabakiConfig,
  choices: Choices,
  /** Undefined for a rule without a lookup. */
  precond: WritePreconditionRule | undefined,
  outcome: OutcomeRule,
  others: WritePreconditionRule[],
  held: NormalizedTrace[],
): BehavioralContractFile {
  const allSteps = reconciled.flatMap(t => t.steps.filter(s => s.agentScopeId === "root"));
  const policy = withObservedPolicies(config, allSteps);
  const approvedTools = [...new Set(allSteps.map(s => s.canonicalToolKey))].sort();
  const byteHeadroom = config.bloat?.p95HeadroomMultiplier ?? 1.5;
  const latencyHeadroom = 1.5;
  // The runs that the rule is tested on are good runs too, so a call that one of them repeats may be repeated.
  const repeatLimits = learnRepeatLimits([...reconciled, ...held], outcome.canonicalToolKey, choices);
  const tools: Record<string, ToolContractSpec> = {};
  for (const tk of approvedTools) {
    const steps = allSteps.filter(s => s.canonicalToolKey === tk);
    const observedPolicy = steps[0]?.policy;
    const pol = resolveToolPolicy(tk, policy, undefined, observedPolicy);
    const safeRead = pol.verified && pol.sideEffect === "read_only";
    const p95Bytes = percentileNum(steps.map(s => s.outputBytes), 95);
    const p95Ms = percentileNum(steps.map(s => s.durationMs).filter((d): d is number => d !== null && d > 0), 95);
    const softMaxBytes = p95Bytes && p95Bytes > 0
      ? Math.max(1024, Math.ceil(p95Bytes * byteHeadroom))
      : null;
    const hardCap = config.bloat?.maxToolBytes;
    const trusted = new Set([
      ...(observedPolicy?.trustedBindingArgs ?? []),
      ...(pol.trustedBindingArgs ?? []),
    ]);
    tools[tk] = {
      canonicalToolKey: tk,
      sideEffect: pol.sideEffect,
      verified: pol.verified,
      maxExactRepeats: repeatLimits.get(tk) ?? 1,
      maxTransientRetries: safeRead ? 2 : 0,
      softMaxBytes: softMaxBytes !== null && hardCap !== undefined ? Math.min(softMaxBytes, hardCap) : softMaxBytes,
      softMaxMs: p95Ms && p95Ms > 0 ? Math.max(1000, Math.ceil(p95Ms * latencyHeadroom)) : null,
      ...(pol.allowedOrigins || pol.requiresAllowedOrigins || observedPolicy?.allowedOrigins || observedPolicy?.requiresAllowedOrigins
        ? { requiresAllowedOrigins: true } : {}),
      ...(trusted.size ? { trustedBindingArgs: [...trusted].sort() } : {}),
    };
  }
  const clusterId = "c_" + createHash("sha256").update(precond ? `${precond.requiredReadTool}->${precond.writeTool}` : outcome.canonicalToolKey).digest("hex").slice(0, 8);
  return BehavioralContractFileSchema.parse({
    schemaVersion: precond?.sameRequest || [precond, ...others].some(rule => rule?.inText) ? 3 : 2,
    generatedAt: new Date().toISOString(),
    contracts: [{
      contractId: `contract_${clusterId}`,
      clusterId,
      agentScopeId: "root",
      canonicalSkeleton: precond ? [precond.requiredReadTool, precond.writeTool] : [outcome.canonicalToolKey],
      selector: {
        agentScopeId: "root",
        ...(choices.selectorTags?.length ? { tagsAny: [...choices.selectorTags] } : { allTraces: true }),
      },
      hardInvariants: {
        enforceApprovedTools: !choices.allowNewTools,
        approvedTools,
        writePreconditions: precond ? [precond, ...others] : others,
        outcome,
        consumerOutputPaths: precond?.correlatedSourcePath && precond.correlatedSourcePath !== "$"
          ? [{ canonicalToolKey: precond.requiredReadTool, requiredSuccessPaths: [precond.correlatedSourcePath], emptyArrayTolerant: true }]
          : [],
        failOnHighSeveritySecurity: true,
        failOnRepeatLoops: true,
        failOnUnverifiedRetry: true,
      },
      parallelGroups: [],
      tools,
      softDrift: {
        byteHeadroomMultiplier: byteHeadroom,
        latencyHeadroomMultiplier: latencyHeadroom,
        warnOnNewOptionalTools: true,
      },
    }],
  });
}

function matchesEarlierReadOutput(training: NormalizedTrace[], targetTool: string, argPath: string): boolean {
  for (const trace of training) {
    const rootSteps = trace.steps.filter(s => s.agentScopeId === "root");
    const writeIdx = rootSteps.findIndex(s => s.canonicalToolKey === targetTool);
    if (writeIdx <= 0) return false;
    const writeStep = rootSteps[writeIdx]!;
    const argVal = evaluateSanitizedJsonPath(writeStep.input, "$." + argPath).values[0];
    if (argVal === undefined || argVal === null || typeof argVal === "object") return false;
    const matched = rootSteps.slice(0, writeIdx).some(step =>
      step.canonicalToolKey !== targetTool && !step.isError &&
      flattenObjectLeaves(step.output).some(leaf => isSameValue(leaf.value, argVal, [argPath, fieldOf(leaf)])),
    );
    if (!matched) return false;
  }
  return true;
}

const LIST_SELECTION = "The action sends a value from a list that a lookup returned, but habaki can't find it in the same field of that list in every run. Have the lookup return the ID under the same field name each time, for example items[].id. If the action has another argument that the lookup returns, name it with --required-arg.";
const ONLY_SUBAGENTS = "Only subagents called tools in these runs. habaki checks the main agent's own calls. To protect what a subagent does, record runs that start that agent directly.";
const ONLY_IN_SUBAGENT = "Only a subagent called the tool after --require-outcome. habaki checks the main agent's own calls. To protect what the subagent does, record runs that start that agent directly.";
const TOOL_UNKNOWN = "None of these runs calls the tool after --require-outcome. Check how the runs spell its name. If you renamed it with toolAliases in --config, use the new name.";
const ONLY_LOOKUPS = "Every tool in these runs reads as a lookup, so there may be no action to protect. If one of them changes something, name it with --require-outcome <tool>.";
const PRIVATE_TOOL_NAME = "A tool's name looks private, or has characters other than a to z, digits and _ . : -. The saved rule needs a name it can show, so give the tool a plain one under toolAliases in a file that you pass with --config.";
const REPEATED_WRITE = "The action runs more than once in some of these good runs. A habaki rule covers one action per run. If the second call was a mistake, take that run out. If two parts of your tracing setup record the same call, turn one of them off. If one run rightly does several, protect another tool that runs once with --require-outcome.";

function callsRepeat(training: NormalizedTrace[], tool: string): boolean {
  return training.some(t => t.steps.filter(s => s.agentScopeId === "root" && s.canonicalToolKey === tool).length > 1);
}

const MARKED_MUTATING = "The tool that returned the ID is marked as mutating in --config, so habaki doesn't take it for a lookup. If it only reads, correct the mark. Otherwise name an argument that a lookup returns with --required-arg.";
const isListInList = (path: string): boolean => path.split("[*]").length > 2;
const listInList = (): ReviewError => new ReviewError(
  "The action sends a value from a list that is inside another list in the lookup's reply. habaki can look into one list, but not into a list inside a list.", "list_selection")
  .withAdvice("the lookup returns the ID in a list inside another list", "Have the lookup return one list of records, for example items[].id. Then record the runs again.");

/** How close a value that the action sends came to a match. The first ones say most about what to change. */
const NEAR_MISSES = ["other_field", "too_deep", "in_text", "field_name", "some_runs", "asked", "in_input", "nowhere"] as const;
type NearMiss = typeof NEAR_MISSES[number];
/** Whether a reply has this value as the name of a field, as {"nodes": {"node-40": {}}} has node-40. */
function hasFieldNamed(data: unknown, value: unknown): boolean {
  const pending: unknown[] = [data];
  while (pending.length) {
    const item = pending.pop();
    if (!item || typeof item !== "object") continue;
    // The names in a list are its positions.
    if (!Array.isArray(item) && Object.keys(item).some(name => isSameValue(name, value))) return true;
    for (const child of Object.values(item)) pending.push(child);
  }
  return false;
}
/** A field of a tool's reply that held the value in every run. */
interface Found { step: NormalizedStep; path: string }

/**
 * Says why nothing that the action sends could be matched, from what the runs themselves show. Only when the runs share
 * one action, because without it nobody can say what should have matched. Never names a tool, a field or a value.
 */
const sameRecord = () => new ReviewError("All of these runs act on the same record, so habaki can't tell whether the agent used the ID that it looked up or one that never changes. Record good runs on at least 2 different records.", "constant_argument");
const sameValues = () => new ReviewError("The action sends the same values in every one of these runs, so habaki can't tell whether they came from a lookup. Record good runs on at least 2 different records.", "constant_argument");

function explainNoMatch(runs: NormalizedTrace[], choices: Choices): ReviewError | undefined {
  const privacy = new ScanPrivacySession();
  const once = [...new Set(runs[0]!.steps.filter(s => s.agentScopeId === "root").map(s => s.canonicalToolKey))]
    .filter(tool => (choices.tool ? tool === choices.tool : !onlyReads(tool, runs)) && actionCalls(runs, tool));
  // A mark in --config can make find_ticket look like an action. It is one only if nothing else could be.
  const shared = once.some(tool => !isLookupName(tool)) ? once.filter(tool => !isLookupName(tool)) : once;
  const first = Math.min(...shared.map(tool => ROLES.indexOf(roleOf(tool, runs))));
  /** An argument that never changes: true if it is an ID that a lookup returned. */
  const constant: boolean[] = [];
  let otherId = false;
  let best: { miss: NearMiss; count: number; inInput: boolean; nothing: boolean; where: Found[]; noLookup: number } | undefined;
  for (const tool of shared.filter(name => ROLES.indexOf(roleOf(name, runs)) === first)) {
    const writes = actionCalls(runs, tool)!;
    for (const arg of argumentPaths(writes[0]!, privacy)) {
      const values = writes.map(write => extractStepArgValue(write, arg));
      if ((choices.arg && arg !== choices.arg) || !values.every(isCorrelatableScalar)) continue;
      if (countDistinct(values, [arg]) < 2) {
        constant.push(isIdField(arg) && matchesEarlierReadOutput(runs, tool, arg));
        continue;
      }
      otherId ||= isIdField(arg);
      const inWords = (text: unknown, i: number) => typeof text === "string" && hasExactly(text, String(values[i]));
      const isIn = (data: unknown, i: number) => data != null && flattenObjectLeaves(data).some(leaf => isSameValue(leaf.value, values[i], [arg, fieldOf(leaf)]));
      const isInText = (data: unknown, i: number) => data != null && flattenObjectLeaves(data).some(leaf => inWords(leaf.value, i));
      const seen = writes.map((write, i) => {
        const reads = precedingGoodReads(write, runs[i]!.steps.filter(s => s.agentScopeId === "root" && s.canonicalToolKey !== tool));
        return {
          returned: reads.some(read => isIn(read.output, i)),
          inText: reads.some(read => isInText(read.output, i)),
          deep: reads.some(read => anyLeaf(read.output, leaf => isSameValue(leaf, values[i], [arg]))),
          isName: reads.some(read => hasFieldNamed(read.output, values[i])),
          asked: reads.some(read => repeatsRequest(read, values[i])),
          nothing: isIn(runs[i]!.rootInput, i) && reads.filter(read => repeatsRequest(read, values[i])).every(read => incompleteRead(read) || foundNothing(read)),
          inInput: isIn(runs[i]!.rootInput, i) || isInText(runs[i]!.rootInput, i),
        };
      });
      const returned = seen.filter(run => run.returned).length;
      const sources = new Set(writes.flatMap((write, i) => seen[i]!.returned ? precedingGoodReads(write, runs[i]!.steps.filter(s => s.agentScopeId === "root" && s.canonicalToolKey !== tool))
        .filter(read => isIn(read.output, i)).map(read => read.canonicalToolKey) : []));
      const noLookup = writes.filter((write, i) => !seen[i]!.returned && !runs[i]!.steps.some(s => s.agentScopeId === "root" && s.stepIndex < write.stepIndex && sources.has(s.canonicalToolKey))).length;
      const where = writes.map((write, i) => runs[i]!.steps.filter(s => s.agentScopeId === "root" && s.canonicalToolKey !== tool && s.stepIndex < write.stepIndex && !s.isError)
        .flatMap(step => flattenObjectLeaves(step.output).filter(leaf => isSameValue(leaf.value, values[i], [arg, fieldOf(leaf)]))
          .map((leaf): Found => ({ step, path: leaf.pathSegments.map(part => part.startsWith("[") ? "[*]" : `.${part}`).join("") }))))
        .reduce((all, next) => all.filter(a => next.some(b => b.step.canonicalToolKey === a.step.canonicalToolKey && b.path === a.path)));
      const miss: NearMiss = returned === runs.length ? "other_field"
        : seen.every(run => run.returned || (run.deep && !run.isName)) ? "too_deep"
        : seen.every(run => run.returned || run.inText) ? "in_text"
        : seen.every(run => run.returned || run.isName) ? "field_name"
        : returned * 2 >= runs.length ? "some_runs"
        : seen.every(run => run.asked) ? "asked"
        : seen.every(run => run.inInput) ? "in_input" : "nowhere";
      if (!best || NEAR_MISSES.indexOf(miss) < NEAR_MISSES.indexOf(best.miss)) best = { miss, count: returned, inInput: seen.every(run => run.inInput), nothing: seen.some(run => run.nothing), where, noLookup };
    }
  }
  if (best?.where.length && best.where.every(({ step }) => step.policy.sideEffect === "mutating")) return new ReviewError(MARKED_MUTATING, "prerequisite_mutating");
  if (best?.where.length && best.where.every(({ path }) => isListInList(path))) return listInList();
  if (best?.miss === "some_runs" && best.noLookup === runs.length - best.count) {
    return new ReviewError(`In ${best.noLookup} of ${plural(runs.length, "run")} the action ran without the lookup that the others made first. If that lookup is needed, those runs show the mistake that habaki should catch, so take them out. ` +
      "If it isn't, habaki has no lookup to go by.", "inconsistent_workflow").withAdvice("in some runs the action ran without the lookup",
      "Check the runs that acted without the lookup. If they are wrong, take them out, or record them again after a fix.");
  }
  // An amount or a text also differs between runs about one customer. Another ID shows that only the account is the same.
  if (constant.includes(true) && !otherId && best?.miss !== "other_field") return sameRecord();
  if (constant.length && !best) return sameValues();
  switch (best?.miss) {
    case "other_field": return new ReviewError(
      "The action sends a value that a lookup returned, but not in the same field of the same lookup's reply in every run, so habaki can't say where to look for it.",
      "no_correlation").withAdvice("the lookup returns the ID in a different field from run to run",
      "Have one lookup return the ID under the same field name in every run, for example ticket_id. Then record the runs again.");
    case "too_deep": return new ReviewError(
      `The value that the action sends is in the lookup's reply, but in a place that habaki doesn't read: more than ${MAX_PATH_DEPTH} levels deep, or after the first ${MAX_ARRAY_ITEMS} entries of a list.`,
      "no_correlation").withAdvice("the lookup's reply has the ID too deep, or too far down a long list",
      "Have the lookup return fewer levels or shorter lists, for example items[].id. Then record the runs again.");
    case "in_text": return new ReviewError(
      "The value that the action sends is in the lookup's reply, but in the middle of a text. habaki finds a value inside a text only if it looks like an ID, with a digit and at least 4 characters, and stands in the same text field in every run.",
      "no_correlation").withAdvice("the lookup's reply has the ID only inside a text",
      'Have the lookup return the ID as a field of its own, for example {"ticket_id": "...", "text": "..."}. Then record the runs again.');
    case "field_name": return new ReviewError(
      "The value that the action sends is in the lookup's reply as the name of a field. habaki compares what fields hold, not what they are called.",
      "no_correlation").withAdvice("the lookup's reply has the ID as the name of a field",
      'Have the lookup return the ID as the value of a field, for example {"nodes": [{"id": "...", "cpu": 4}]}. Then record the runs again.');
    case "some_runs": return new ReviewError(
      `A lookup returned what the action sends in ${best!.count} of ${runs.length} runs. In the others it isn't in any earlier reply, so habaki can't tell whether those runs are right.`,
      "no_correlation").withAdvice("in some runs the ID isn't in any lookup's reply",
      "Check the runs in which the action used something else. If they are wrong, take them out. If they are right, have the lookup return the ID in every run.");
    case "asked": if (best!.nothing) return new ReviewError(
      "A lookup was asked for the ID that the action sends, but in at least one run its reply is empty, says that nothing was found, or isn't in the recording. So nothing shows that the lookup worked.",
      "no_correlation").withAdvice("a lookup's reply is empty or missing",
      "Check that the runs were recorded with the lookup's reply. Have it return the record with its ID, also when you use a pretend one. Then record the runs again.");
      return new ReviewError(
      "A lookup was asked for the same value that the action sends, but its reply leaves that value out. " +
        (best!.inInput ? "The run's input has it only inside a text, so habaki can't take it from there either." : "The run's input doesn't have it either, so nothing shows that it is the right one."),
      "no_correlation").withAdvice("the lookup's reply leaves out the ID that it was asked for",
      best!.inInput
        ? "Have the lookup's reply include the ID, or give the ID a field of its own in the run's input. Then record the runs again."
        : "Have the lookup's reply include the ID, or put the ID in the run's input as a field of its own. Then record the runs again.");
    case "in_input": return new ReviewError(
      "Everything that the action sends was in the run's input or written by the agent. No lookup returned it in every run or was asked for it, so nothing shows that the agent looked before it acted.",
      "root_input_only").withAdvice(NOTHING_SENT,
      "Choose an action that uses something a lookup returns, such as an ID. If this agent should look the record up first, have it do so and send what it found, then record the runs again.");
    case "nowhere": if (shared.some(tool => doesSeveralJobs(actionCalls(runs, tool)!))) return new ReviewError(
      "The action does different jobs in these runs, such as creating and updating, and sends other fields for each. habaki found no ID that all of them send. " + ONE_RULE_EACH,
      "no_correlation").withAdvice("the action does different jobs in the good runs", ONE_RULE_EACH);
      return new ReviewError(
      "Nothing that the action sends was in an earlier lookup's reply or in the run's input, so habaki has nothing to compare.",
      "no_correlation").withAdvice(NOTHING_SENT,
      "Choose an action that sends something a lookup returned, such as an ID. If this one should, give it an argument for that ID, then record the runs again.");
    default: return undefined;
  }
}

function diagnoseNoCorrelatedRule(
  training: NormalizedTrace[],
  cluster: ClusterReport,
  workflow: WorkflowContract,
  choices: Choices,
): ReviewError {
  const rootCalls = training.map(t => t.steps.filter(s => s.agentScopeId === "root"));
  if (rootCalls.some(calls =>
    calls.some(s => s.hasIoPayload === false || s.ioTruncated || Boolean(s.ioOmittedReason)) ||
    (calls.length > 1 && calls.slice(0, -1).every(s => s.output == null && !s.isError)),
  )) {
    return new ReviewError("Some tool calls in the export have no input or no reply, or one that was cut off. habaki compares what a lookup returned with what the action sent, so it needs both in full. Turn on full content capture in your tracing setup and export again.", "evidence_missing");
  }
  if (Object.keys(workflow.tools).length < 2) {
    if (training.some(t => t.steps.some(s => s.agentScopeId !== "root"))) {
      return new ReviewError(
        "The main agent called only one tool, and a subagent made the other calls. protect covers the main agent's own calls. To protect what the subagent does, record runs that start that agent directly.",
        "subagent_only",
      );
    }
    if (training.every(t => t.steps.length > 1)) {
      return new ReviewError(
        "Every run calls the same tool several times and no other tool. habaki goes by tool names, so it can't tell which call looks something up and which one acts. " +
          "Give the two kinds of call names of their own, for example lookup_order and cancel_order around one run_sql or http_request tool, and record the runs again.",
        "no_earlier_read", [], ["one_tool"],
      );
    }
    return new ReviewError("These runs call only one tool. habaki checks that the action uses an ID that a lookup returned before, so it needs a lookup and an action in the same run.", "no_earlier_read");
  }
  const noAction = !choices.tool && rootCalls.every(calls => calls.every(s => onlyReads(s.canonicalToolKey, training)));
  const laterSlots = cluster.slots.filter((slot, idx) => idx > 0 && (!choices.tool || slot.canonicalToolKey === choices.tool));
  const actionSlots = laterSlots.filter(slot => !onlyReads(slot.canonicalToolKey, training));
  const targetSlots = !choices.tool && actionSlots.length ? actionSlots : laterSlots;
  if (targetSlots.some(slot =>
    workflow.tools[slot.canonicalToolKey]?.sideEffect === "read_only" &&
    slot.bindings.some(b =>
      b.kind === "copied_output" && (b.status === "deterministic" || b.status === "guarded_deterministic"),
    ),
  )) {
    return new ReviewError("The tool that acts on what the lookup returned is marked read_only in --config, so habaki doesn't take it for the action. If it changes something, mark it as mutating there. Otherwise name the tool that acts with --require-outcome.", "target_read_only");
  }
  if (noAction) {
    return new ReviewError(
      ONLY_LOOKUPS,
      "only_lookups",
    );
  }
  const bindings = targetSlots.flatMap(slot =>
    slot.bindings
      .filter(b => !choices.arg || b.argPath === choices.arg)
      .map(b => ({ tool: slot.canonicalToolKey, binding: b })),
  );
  if (bindings.some(({ tool, binding }) =>
    binding.kind === "run_input" && matchesEarlierReadOutput(training, tool, binding.argPath),
  )) {
    const explained = explainNoMatch(training, choices);
    if (explained && explained.code !== "no_correlation" && explained.code !== "root_input_only") return explained;
    return new ReviewError("The action sends a value that is in the run's input and in a lookup's reply, but not in the same field of the same lookup's reply in every run, so habaki can't say where to look for it. Have one lookup return it under the same field name in every run. If the action has another argument that only the lookup returns, name it with --required-arg.", "root_input_and_read");
  }
  if (bindings.some(({ tool, binding }) =>
    binding.kind === "constant" && matchesEarlierReadOutput(training, tool, binding.argPath),
  )) {
    return sameRecord();
  }
  if (bindings.some(({ binding }) => binding.kind === "selected_from_list")) {
    return new ReviewError(LIST_SELECTION, "list_selection");
  }
  if (bindings.some(({ binding }) => binding.kind === "run_input")) {
    return explainNoMatch(training, choices) ?? new ReviewError("What the action sends was in the run's input, and habaki found no lookup that returned it or was asked for it in every run, so there is nothing that shows the agent looked first.", "root_input_only");
  }
  const otherForm = writtenAnotherWay(training, choices);
  if (otherForm) {
    return new ReviewError(
      `The action sends a value that an earlier lookup returned, but in ${otherForm.unclear} of the ${training.length} good runs it is written in another form. The lookup has ${otherForm.forms!.first}, and the action gets ${otherForm.forms!.second}. ` +
        "habaki can't tell whether they mean the same, so it has nothing to compare.",
      "unclear_notation",
    );
  }
  if (Object.keys(workflow.tools).some(t => t.startsWith("redacted_tool_"))) {
    return new ReviewError(PRIVATE_TOOL_NAME, "tool_name_redacted");
  }
  // Loop lifting binds the repeated argument to the loop, so no single-call rule survives.
  const last = rootCalls.map(calls => calls.at(-1)?.canonicalToolKey);
  if (callsRepeat(training, choices.tool ?? last[0]!) && (choices.tool || last.every(tool => tool === last[0]))) {
    return new ReviewError(REPEATED_WRITE, "repeated_write");
  }
  // A failed write is not evidence, so one bad run can hide a match in the others.
  const failed = training.filter((t, i) => t.status !== "ok" || rootCalls[i]!.at(-1)?.isError).length;
  if (failed) {
    return new ReviewError(`${failed} of ${plural(training.length, "run")} failed or ended on a call that failed. habaki learns from good runs only. Take the failed ones out, or record them again after a fix.`, "divergent_cases");
  }
  if (bindings.length > 0 && bindings.every(({ binding }) => binding.kind === "constant")) {
    return sameValues();
  }
  return explainNoMatch(training, choices) ?? new ReviewError("Nothing that the action sends was in an earlier lookup's reply in every run, so habaki has nothing to compare.", "no_correlation");
}

/** Only infer conventional boolean or status-enum acknowledgements automatically. Presence checks are opt-in. */
export function acknowledgementOptions(replies: Replies, choices: Choices): AckOption[] {
  const { writes } = replies;
  const privacy = new ScanPrivacySession();
  if (choices.successPresent) {
    if (!choices.successPath) return [];
    if (!isSafeStaticJsonPath(choices.successPath, privacy, { allowWildcard: false, requireDollar: true })) return [];
    return provesByPresence(writes, choices.successPath)
      ? [{ successPath: choices.successPath, successPresent: true }]
      : [];
  }
  if (choices.successText !== undefined) {
    const successPath = choices.successPath ?? "$";
    if (!isSafeStaticJsonPath(successPath, privacy, { allowWildcard: false, requireDollar: true })) return [];
    return writes.every(w => {
      const reply = evaluateSanitizedJsonPath(w.output, successPath).values[0];
      return typeof reply === "string" && matchesSuccessText(choices.successText!, reply);
    }) ? [{ successPath, successText: choices.successText }] : [];
  }
  if (choices.successArg !== undefined) {
    const { successPath, successArg } = choices;
    if (!successPath || !isSafeStaticJsonPath(successPath, privacy, { allowWildcard: false, requireDollar: true })) return [];
    return writes.every(w => echoes(evaluateSanitizedJsonPath(w.output, successPath).values[0], extractStepArgValue(w, successArg)))
      ? [{ successPath, successArg }] : [];
  }
  const expected = choices.successEquals ?? true;
  if (choices.successPath) {
    if (!isSafeStaticJsonPath(choices.successPath, privacy, { allowWildcard: false, requireDollar: true })) return [];
    return writes.every(w => evaluateSanitizedJsonPath(w.output, choices.successPath!).values[0] === expected)
      ? [{ successPath: choices.successPath, successEquals: expected }]
      : [];
  }

  // 1. Standard boolean positive acknowledgements (highest priority, backwards compatible)
  if (expected === true) {
    const boolPaths = flattenObjectLeaves(writes[0]!.output)
      .filter(leaf => leaf.value === true && (!leaf.pathSegments.length ||
        STANDARD_ACK_RE.test(leaf.pathSegments.at(-1)!)))
      .map(leaf => normalizeConcretePath(leaf.pathSegments, privacy))
      .filter((p): p is string => Boolean(p))
      .filter(path => writes.every(w => evaluateSanitizedJsonPath(w.output, path).values[0] === true))
      // An alert that was acknowledged before says nothing about this call. "ok" and "success" are always about the call.
      .filter(path => !/\.acknowledged$/i.test(path) || !wasThereBefore(replies, path));
    if (boolPaths.length) {
      return [...new Set(boolPaths)].map(successPath => ({ successPath, successEquals: true }));
    }
  }

  // 2. Standard status-enum acknowledgements (e.g. Stripe $.status="succeeded", Jira $.status="created").
  // Only fall back to status enums when the user did NOT explicitly require a boolean via --success-equals true/false.
  if (choices.successEquals === undefined || typeof choices.successEquals === "string") {
    const statusOpts: AckOption[] = [];
    const seen = new Set<string>();
    for (const leaf of flattenObjectLeaves(writes[0]!.output)) {
      if (typeof leaf.value !== "string") continue;
      if (!leaf.pathSegments.length || !STATUS_KEY_RE.test(leaf.pathSegments.at(-1)!)) continue;
      const path = normalizeConcretePath(leaf.pathSegments, privacy);
      if (!path || seen.has(path)) continue;
      if (typeof expected === "string") {
        if (leaf.value !== expected) continue;
      } else {
        if (!STANDARD_STATUS_VALUES.has(leaf.value.toLowerCase()) || wasThereBefore(replies, path)) continue;
      }
      if (!SAFE_SUCCESS_STRING_RE.test(leaf.value) || privacy.sanitizeLabel(leaf.value, "scope") !== leaf.value) continue;
      if (writes.every(w => evaluateSanitizedJsonPath(w.output, path).values[0] === leaf.value)) {
        seen.add(path);
        statusOpts.push({ successPath: path, successEquals: leaf.value });
      }
    }
    if (statusOpts.length) return statusOpts;
  }

  // 3. The record comes back and shows the change, as in {"ticket": {"id": "TK-1", "assignee_id": 55}}.
  if (choices.successEquals === undefined) {
    const shown = shownIn(replies).find(item => item.proves);
    if (shown) return [{ successPath: shown.successPath, successArg: shown.successArg }];
    // 4. The record had another status before, in every good run. Its word can be any, so it is saved as it is.
    const changed = changedStatus(replies);
    if (changed) return [changed];
  }

  return [];
}

/** The status that the action gave the record, if it is the same in every good run. */
function changedStatus(replies: Replies): AckOption | undefined {
  const privacy = new ScanPrivacySession();
  const [first] = replies.writes;
  for (const { pathSegments, value } of flattenObjectLeaves(first!.output)) {
    const path = typeof value === "string" ? normalizeConcretePath(pathSegments, privacy) : null;
    if (!path || !replies.writes.every(w => evaluateSanitizedJsonPath(w.output, path).values[0] === value) || !hasChangedStatus(replies, path)) continue;
    const word = String(value);
    if (SAFE_SUCCESS_STRING_RE.test(word) && !/^(?:yes|no|true|false)$/i.test(word) && privacy.sanitizeLabel(word, "scope") === word) return { successPath: path, successEquals: word };
    const successText = learnSuccessText([word]);
    // Several plain words, such as "exchange requested". A pattern would let another status through.
    if (successText === word && !/[#*]|\.\.\./.test(word) && word.length <= 60) return { successPath: path, successText };
  }
  return undefined;
}

function shownIn(replies: Replies) {
  const privacy = new ScanPrivacySession();
  return shownArguments(replies, segments => normalizeConcretePath(segments, privacy), segments => {
    const path = privacy.sanitizeJsonPath(segments).replace(/^\$\./, "");
    return isSafeStaticJsonPath(path, privacy, { allowWildcard: false, requireDollar: false }) ? path : null;
  });
}

/** One lowercase, uppercase or capitalized word, or several joined by _ or -. A state reads like this, and so does an error code. */
const WORDS_ONLY_RE = /^(?:[a-z]+|[A-Z]+|[A-Z][a-z]+)(?:[_-](?:[a-z]+|[A-Z]+|[A-Z][a-z]+))*$/;

/** Whether an ID or a similar value sits at this path in every reply. Text is there when the action fails too. */
function provesByPresence(writes: NormalizedStep[], path: string): boolean {
  const values = writes.map(w => evaluateSanitizedJsonPath(w.output, path).values[0]);
  // A code of 0 is a success, unlike a count of 0. Any other number in the field of a code has to be a success code.
  return values.every((value, i) => {
    const code = readCode(path, value);
    return (code ? code === "worked" : !isCodeField(path) && isNonEmptyPresentScalar(value)) && !receiptDoubt(path, value) &&
      !contradictions(writes[i]!, path).includes("error");
  }) &&
    !values.every(value => typeof value === "string" && WORDS_ONLY_RE.test(value.trim()));
}

const TEXT_FIELD_RE = /^(?:message|msg|result|output|text|content|response|detail|details|summary)$/i;

interface TextReplies { learned: Array<Partial<Choices>>; unclear: boolean }

/** Text fields in the replies of a write, each with the wording that every good run shares. */
/** What each run had before the write replied. A name from here can differ between runs. A word that is new may be the result. */
function textBeforeReply(writes: NormalizedStep[], runs: NormalizedTrace[]): string[] {
  return writes.map((write, i) => {
    const run = runs[i];
    const earlier = run?.steps.slice(0, Math.max(0, run.steps.indexOf(write))) ?? [];
    return canonicalJson([run?.rootInput ?? null, earlier.map(step => [step.input, step.output]), write.input]);
  });
}

function textReplies(writeGroups: NormalizedStep[][], runs: NormalizedTrace[], only?: string): TextReplies {
  const privacy = new ScanPrivacySession();
  const found = new Map<string, Partial<Choices>>();
  let unclear = false;
  for (const writes of writeGroups) {
    const known = textBeforeReply(writes, runs);
    for (const leaf of flattenObjectLeaves(writes[0]!.output)) {
      const path = normalizeConcretePath(leaf.pathSegments, privacy);
      if (!path || (only && path !== only)) continue;
      const values = writes.map(w => evaluateSanitizedJsonPath(w.output, path).values[0]);
      const texts = values.filter((v): v is string => typeof v === "string" && v.trim().length > 0 && !isRedacted(v));
      if (texts.length !== writes.length || provesByPresence(writes, path)) continue;
      const successText = learnSuccessText(texts, known);
      if (successText) found.set(path, { successPath: path, successText, successPresent: undefined, successEquals: undefined });
      else unclear = true;
    }
  }
  return { learned: [...found.values()], unclear };
}

/** A count that was 0 in a good run. Then habaki can't tell that run from one where the action found nothing. */
function hasZeroCount(writes: NormalizedStep[], only?: string): boolean {
  const privacy = new ScanPrivacySession();
  return flattenObjectLeaves(writes[0]!.output).some(leaf => {
    const path = normalizeConcretePath(leaf.pathSegments, privacy);
    if (!path || (only && path !== only) || !isCountField(path)) return false;
    const values = writes.map(w => evaluateSanitizedJsonPath(w.output, path).values[0]);
    return values.every(value => typeof value === "number") && values.includes(0);
  });
}

const ZERO_COUNT = "The reply only has a count of changed rows, and it is 0 in one or more of these runs. habaki can't tell such a run from one where the action found nothing. " +
  'If the action failed there, take the run out. If 0 can be right, have the tool return a field such as {"ok": true}.';

const TEXT_VARIES = "The reply is text, and the good runs don't share enough wording, so habaki can't tell a success from an error message. " +
  "If you know words that only a good reply has, pass them with --success-text. Otherwise have the tool " +
  'return a field that says it worked, such as {"ok": true}, or one that has an ID only on success.';
const TEXT_ONLY = "The reply says in words that the action worked, with no true or false field and no status. " +
  "Rerun with --success-text to require the wording that every good run shares. Any other reply then fails.";

/** Backwards-compatible wrapper used by diagnose.ts. */
export function acknowledgementPaths(replies: Replies, choices: Choices): string[] {
  return acknowledgementOptions(replies, choices).map(o => o.successPath);
}

const saysItFailed = (write: NormalizedStep): boolean => contradictions(write, "$").some(kind => kind !== "no_change" && kind !== "dry_run");

function failedActions(failed: NormalizedTrace[], runs: NormalizedTrace[]): ReviewError {
  const one = failed.length === 1;
  return new ReviewError(`In ${failed.length} of ${plural(runs.length, "run")} the reply to the action says that it failed. habaki learns from good runs only. Take ${one ? "that run" : "those runs"} out, or record ${one ? "it" : "them"} again after a fix.`, "divergent_cases")
    .withAdvice("in some runs the action's reply says that it failed", "Take the runs in which the action failed out of the export, or record them again after a fix.").about(failed);
}

/** When the field after --success-path is right in some runs, its name is right too, and the other runs are the news. */
function describeOddReplies(groups: Array<{ writes: NormalizedStep[] }>, runs: NormalizedTrace[], path: string, expected: boolean | string): ReviewError | undefined {
  for (const { writes } of groups) {
    const odd = writes.flatMap((write, i) => evaluateSanitizedJsonPath(write.output, path).values[0] === expected ? [] : [i]);
    if (!odd.length || odd.length === writes.length) continue;
    const oddRuns = odd.flatMap(i => runs[i] ?? []);
    if (odd.every(i => saysItFailed(writes[i]!))) return failedActions(oddRuns, runs);
    const one = odd.length === 1;
    return new ReviewError(`In ${odd.length} of ${plural(runs.length, "run")} the field after --success-path isn't ${JSON.stringify(expected)}. In the others it is, so its name is right. ` +
      `If the action failed in ${one ? "that run, take it" : "those runs, take them"} out, or record ${one ? "it" : "them"} again after a fix. If it worked there too, choose a field that every good reply has.`, "ack_path_mismatch", [{ successPath: undefined, successEquals: true }])
      .withAdvice("the reply doesn't have what you asked for in every run", "Look at the runs without it first, because the action may have failed there. If it worked, choose a field that every good reply has.").about(oddRuns);
  }
  return undefined;
}

/** `runs` are the runs that the writes come from, in the same order. */
export function diagnoseMissingAcknowledgement(groups: Array<{ writes: NormalizedStep[]; arg?: string }>, choices: Choices, runs: NormalizedTrace[]): ReviewError {
  const writeGroups = groups.map(group => group.writes);
  const privacy = new ScanPrivacySession();
  if (writeGroups.some(writes => writes.some(w => w.output == null || w.hasIoPayload === false))) {
    return new ReviewError("In at least one of these runs the export has no reply to the action. habaki reads the reply to see whether the action worked. Export the full reply. If the tool returns nothing, have it return a field such as {\"ok\": true} or {\"status\": \"succeeded\"}.", "ack_output_missing");
  }
  if (choices.successText !== undefined) {
    return new ReviewError(`The reply at ${choices.successPath ?? "$"} doesn't have the wording of --success-text in every good run. In that wording, # stands for a number or an ID, * for one word or part of one, and ... at the end for any text after it. If the text is in a field of the reply, name the field with --success-path.`, "ack_path_mismatch", [{ successPath: undefined, successText: undefined, successEquals: true }]);
  }
  if (choices.successArg !== undefined) {
    return new ReviewError(`The reply doesn't have the value of ${choices.successArg} at ${choices.successPath ?? "$"} in every good run. Name the field of the reply with --success-path and the argument with --success-arg.`, "ack_path_mismatch", [{ successPath: undefined, successArg: undefined, successEquals: true }]);
  }
  if (choices.successPath) {
    if (choices.successPresent) {
      const { learned, unclear } = textReplies(writeGroups, runs, choices.successPath);
      if (learned.length) {
        return new ReviewError(`--success-present needs an ID or a similar value. The value at ${choices.successPath} is text, and an error message would be text too. Rerun with --success-text to require the wording that every good run shares.`, "ack_text", learned);
      }
      if (unclear) return new ReviewError(TEXT_VARIES, "ack_text_varies");
      if (writeGroups.some(writes => hasZeroCount(writes, choices.successPath))) return new ReviewError(ZERO_COUNT, "ack_not_boolean");
      return new ReviewError(`In at least one good run the reply has no single value at ${choices.successPath}, or an empty one. Check the name of the field after --success-present, for example '$.id'.`, "ack_path_mismatch", [{ successPath: undefined, successPresent: undefined, successEquals: true }]);
    }
    const expected = choices.successEquals ?? true;
    const evalValues = writeGroups.map(writes =>
      writes.map(w => evaluateSanitizedJsonPath(w.output, choices.successPath!).values[0]),
    );
    if (typeof expected === "boolean" && evalValues.some(vals => vals.every(v => v === !expected))) {
      return new ReviewError(`In these good runs the field after --success-path is ${!expected}, not ${expected}. If ${!expected} means that the action worked, add --success-equals ${!expected}.`, "ack_inverted", [{ successEquals: !expected }]);
    }
    if (typeof expected === "boolean" && evalValues.some(vals => vals.some(v => v === "true" || v === "false"))) {
      return new ReviewError('The field after --success-path holds the word "true" or "false" as text. habaki needs a real true or false, because it won\'t guess what a text means. Have the tool return true without quotes.', "ack_path_string");
    }
    const oddRuns = describeOddReplies(groups, runs, choices.successPath, expected);
    if (oddRuns) return oddRuns;
    return new ReviewError(`In at least one good run the field after --success-path isn't ${JSON.stringify(expected)}. Check the name of the field, for example '$.ok' or '$.status', and the value after --success-equals.`, "ack_path_mismatch", [{ successPath: undefined, successEquals: true }]);
  }
  const failed = writeGroups.map(writes => runs.filter((_, i) => writes[i] && saysItFailed(writes[i]))).sort((a, b) => b.length - a.length)[0];
  if (failed?.length) return failedActions(failed, runs);
  const foundBool = new Map<string, boolean>();
  const foundStatus = new Map<string, string>();
  const foundPresent = new Set<string>();
  const foundShown: Array<Partial<Choices>> = [];
  /** Fields that say nothing about the action: the lookup had them before, or the agent sent them. */
  const old = new Set<string>();
  let hasStringBool = false;
  /** Status fields with the same word in every run, where the word looks like an ID, so no rule may hold it. */
  const hiddenStatus = new Map<string, string>();
  for (const { writes, arg } of groups) {
    const replies = { writes, runs, arg };
    foundShown.push(...shownIn(replies).filter(item => item.asks).map(({ successPath, successArg }) => ({ successPath, successArg, successEquals: undefined })));
    const leaves = flattenObjectLeaves(writes[0]!.output);
    for (const leaf of leaves) {
      const path = normalizeConcretePath(leaf.pathSegments, privacy);
      if (!path) continue;
      if (path !== "$" && (wasThereBefore(replies, path) || wasSent(replies, path))) old.add(path);
      if (leaf.value === true && writes.every(w => evaluateSanitizedJsonPath(w.output, path).values[0] === true)) {
        foundBool.set(path, true);
      } else if (leaf.value === false && writes.every(w => evaluateSanitizedJsonPath(w.output, path).values[0] === false)) {
        if (!foundBool.has(path)) foundBool.set(path, false);
      } else if (
        typeof leaf.value === "string" &&
        leaf.value.toLowerCase() !== "true" &&
        leaf.value.toLowerCase() !== "false" &&
        !/^(?:yes|no)$/i.test(leaf.value) && // A saved rule can't hold these, so don't offer them.
        SAFE_SUCCESS_STRING_RE.test(leaf.value) &&
        privacy.sanitizeLabel(leaf.value, "scope") === leaf.value &&
        writes.every(w => evaluateSanitizedJsonPath(w.output, path).values[0] === leaf.value)
      ) {
        foundStatus.set(path, leaf.value);
      } else if (
        typeof leaf.value === "string" && /^[A-Z]+$/.test(leaf.value) && STATUS_KEY_RE.test(path.split(".").at(-1)!) &&
        privacy.sanitizeLabel(leaf.value, "scope") !== leaf.value &&
        writes.every(w => evaluateSanitizedJsonPath(w.output, path).values[0] === leaf.value)
      ) {
        hiddenStatus.set(path, leaf.value);
      } else if (
        !(typeof leaf.value === "string" && (leaf.value.toLowerCase() === "true" || leaf.value.toLowerCase() === "false")) &&
        provesByPresence(writes, path)
      ) {
        foundPresent.add(path);
      }
    }
    if (writes.some(w => flattenObjectLeaves(w.output).some(leaf =>
      (leaf.value === "true" || leaf.value === "false") &&
      (!leaf.pathSegments.length || STANDARD_ACK_RE.test(leaf.pathSegments.at(-1)!)),
    ))) {
      hasStringBool = true;
    }
  }
  if (hasStringBool) {
    return new ReviewError('The reply says "true" or "false" as text. habaki needs a real true or false, because it won\'t guess what a text means. Have the tool return true without quotes.', "ack_string");
  }
  const text = textReplies(writeGroups, runs);
  const isNew = (choice: Partial<Choices>) => !old.has(choice.successPath!);
  const learnedText = text.learned.filter(t => !foundStatus.has(t.successPath!) && isNew(t));
  // A field such as $.message describes the result. Other text is often an echo of what was sent.
  const isReplyText = ({ successPath }: Partial<Choices>) => successPath === "$" || TEXT_FIELD_RE.test(successPath!.split(".").at(-1)!);
  const replyText = learnedText.filter(isReplyText);
  const trueFields = [...foundBool].filter(([, v]) => v === true).map(([successPath]) => ({ successPath, successEquals: true }));
  if (trueFields.some(isNew)) {
    return new ReviewError("habaki needs to know which reply means that the action worked. One field is true in every run, but it isn't called ok, success, succeeded or acknowledged. If it means that the action worked, rerun with --success-path '$.field' and that field.", "ack_other_field", [...trueFields.filter(isNew), ...replyText]);
  }
  const falseFields = [...foundBool].filter(([, v]) => v === false).map(([successPath]) => ({ successPath, successEquals: false }));
  if (falseFields.some(isNew)) {
    return new ReviewError("The reply has a field that is false in every run and none that is true. If false means that nothing went wrong, as in isError, rerun with --success-path '$.field' --success-equals false.", "ack_negative_field", [...falseFields.filter(isNew), ...replyText]);
  }
  // The best evidence first: a code or a count, a status word, an ID, and then words that a record always has.
  const rank = (choice: Partial<Choices>): number => {
    const path = choice.successPath!;
    if (choice.successPresent) return readCode(path, 200) !== undefined || isCountField(path) || path === "$" ? 0 : isIdField(path) ? 2 : 3;
    return STATUS_KEY_RE.test(path.split(".").at(-1)!) && !isRestingStatus(path, choice.successEquals) ? 1 : 4;
  };
  const fields: Array<Partial<Choices>> = [
    ...[...foundStatus].map(([successPath, successEquals]) => ({ successPath, successEquals })),
    ...[...foundPresent].map(successPath => ({ successPath, successPresent: true, successEquals: undefined })),
  ];
  const newFields = [...foundShown, ...fields.filter(field => isNew(field) && !foundShown.some(shown => shown.successPath === field.successPath)).sort((x, y) => rank(x) - rank(y))];
  const hidden = [...hiddenStatus].map(([successPath, successText]) => ({ successPath, successText, successEquals: undefined })).filter(isNew);
  if (hidden.length && newFields.every(field => field.successPresent)) {
    return new ReviewError("The reply has a status field with the same word in every run, but the word has the shape of an ID, so --success-equals can't hold it. " +
      "If the word means success, rerun with --success-path and that word as --success-text.", "ack_text", [...hidden, ...newFields]);
  }
  if (replyText.length || (learnedText.length && !newFields.length)) {
    return new ReviewError(TEXT_ONLY, "ack_text",
      [...replyText, ...newFields, ...learnedText.filter(t => !isReplyText(t))]);
  }
  if (newFields.length && !newFields[0]!.successPresent) {
    return new ReviewError("habaki needs to know which reply means that the action worked. One field, such as a status, has the same word in every run. If that word means success, rerun with --success-path '$.field' --success-equals and that word.", "ack_other_field", newFields);
  }
  if (newFields.length) {
    return new ReviewError("The reply has an ID, a count or a code, and no field that says the action worked. If the tool only returns that value when the action worked, rerun with --success-present '$.field'.", "ack_present_only", [...newFields, ...learnedText]);
  }
  const oldFields = [...trueFields, ...falseFields, ...fields.sort((x, y) => rank(x) - rank(y)), ...text.learned.filter(t => !foundStatus.has(t.successPath!))];
  if (oldFields.length) {
    return new ReviewError("The reply doesn't show that the action worked. It only has values that the agent sent or that the lookup returned before. " +
      'Have the tool return a field about the change, such as {"ok": true} or the new value. To save a rule that checks the call but not its result, choose one of the fields with --success-path or --success-present.', "ack_unchanged", oldFields);
  }
  if (text.unclear) return new ReviewError(TEXT_VARIES, "ack_text_varies");
  if (writeGroups.some(writes => hasZeroCount(writes))) return new ReviewError(ZERO_COUNT, "ack_not_boolean");
  return new ReviewError('The reply has no field that shows whether the action worked in every run. Have the tool return one, such as {"ok": true} or {"status": "succeeded"}, and record the runs again. If it has such a field under another name, point to it with --success-path or --success-present.', "ack_not_boolean");
}

function buildOutcomeRule(
  writeTool: string,
  arg: string,
  ack: AckOption,
  choices: Choices,
  writes: NormalizedStep[],
): OutcomeRule {
  // Good runs decide what is normal beside a success, so an agent that restarts failed jobs isn't refused.
  const acceptDespite = (["error", "failed_status", "no_change", "dry_run"] as const)
    .filter(kind => writes.some(write => contradictions(write, ack.successPath).includes(kind)));
  return {
    canonicalToolKey: writeTool,
    requiredArgPath: arg,
    successPath: ack.successPath,
    ...(ack.successArg !== undefined ? { successArg: ack.successArg }
      : ack.successText !== undefined ? { successText: ack.successText }
      : ack.successPresent ? { successPresent: true } : { successEquals: ack.successEquals ?? true }),
    ...(acceptDespite.length ? { acceptDespite } : {}),
    ...(choices.forbidTags?.length ? { forbidTagsAny: choices.forbidTags } : {}),
    ...(choices.forbidExcluded ? { forbidOnExcluded: true } : {}),
    ...refusalRule(choices),
    ...(choices.allowOlderLookup ? { allowOlderLookup: true as const } : {}),
  };
}

/** Says that habaki took the action by its name, when another tool could be it, and how to name that one instead. */
function describeActionChoice(tool: string, contract: WorkflowContract, runs: NormalizedTrace[]): string[] {
  const others = uncoveredTools(contract).filter(name => roleOf(name, runs) !== "reads");
  const change = `rerun with --require-outcome ${others.length === 1 ? others[0]! : "<tool>"}`;
  if (roleOf(tool, runs) === "acts") return others.length ? [`Chosen by its name. If ${others.length === 1 ? `${others[0]!} is` : `${others.slice(0, -1).join(", ")} or ${others.at(-1)!} is`} the action, ${change}.`] : [];
  if (roleOf(tool, runs) === "reports") return others.length ? [`Chosen by its name. If another tool is the action, ${change}.`] : [];
  return [`habaki can't tell from its name that ${tool} changes something. If it only reads, ${others.length ? change : "name the action with --require-outcome <tool>"}.`];
}

/** What the person approving a rule should know about a reply that has no true or false field. */
function describeReplyLimits(outcome: OutcomeRule, training: NormalizedTrace[]): string[] {
  const { canonicalToolKey: tool, successPath: path } = outcome;
  const writes = training.flatMap(t => t.steps.find(s => s.canonicalToolKey === tool) ?? []);
  const replies = { writes, runs: training, arg: outcome.requiredArgPath };
  const isOld = !outcome.successArg && writes.length === training.length && path !== "$" &&
    (wasThereBefore(replies, path) || wasSent(replies, path));
  const seen: Record<ReplyException, string> = {
    error: "Some of these runs had an error beside it, so a reply that also reports an error passes.",
    failed_status: "Some of these runs had a failed status beside it, so a reply with one passes.",
    dry_run: "Some of these runs asked for a trial, with an argument such as dry_run, so a run that changes nothing passes.",
    no_change: "In some of these runs the reply said that nothing changed, so an action that changes nothing passes.",
  };
  return [
    ...describeOwnLimits(outcome, training),
    ...(isOld ? ["Not proof: the agent sent this value, or the lookup had returned it before. Whether the action worked isn't checked."] : []),
    ...(!isOld && isRestingStatus(path, outcome.successEquals) ? [`A record can be ${JSON.stringify(outcome.successEquals)} before the action too. Approve this only if a failed call replies with something else.`] : []),
    ...(typeof outcome.successEquals === "string" && /^(?:queued|accepted|scheduled|pending|processing)$/i.test(outcome.successEquals)
      ? [`${JSON.stringify(outcome.successEquals)} says that the tool took the request. Whether the work was done later isn't checked.`] : []),
    ...(outcome.acceptDespite ?? []).map(kind => seen[kind]),
  ];
}

function describeOwnLimits(outcome: OutcomeRule, training: NormalizedTrace[]): string[] {
  if (outcome.successText !== undefined) {
    const inputs = training.map(t => new Set(t.steps.filter(s => s.canonicalToolKey === outcome.canonicalToolKey)
      .flatMap(s => flattenObjectLeaves(s.input)).flatMap(leaf => typeof leaf.value === "string" ? leaf.value.toLowerCase().split(/\s+/) : [])));
    const sent = [...new Set(fixedWords(outcome.successText))].filter(word => inputs.every(input => input.has(word)));
    return [
      "Any other reply fails. These words are saved in the rule. Check that a reply about a failure could never fit them.",
      ...(outcome.successText.includes("#") ? [`# is a number other than 0, an ID, an address or a link.${/#0(?!\d)/.test(outcome.successText) ? " #0 is any number." : ""}`] : []),
      ...(outcome.successText.includes("* *") ? ["* * is one to six words that can differ, such as a name."]
        : outcome.successText.includes("*") ? ["* is one word, or part of one, that can differ."] : []),
      ...(sent.length ? [
        `The agent sent ${sent.slice(0, 3).map(word => `"${word}"`).join(", ")} in every training run. If it may send something else, add a good run that does and learn again. The rule then accepts any word there.`,
      ] : []),
      ...(outcome.successText.endsWith(" ...") ? ["... is any text. A reply that only reports a failure there still passes."] : []),
    ];
  }
  if (outcome.successArg !== undefined) {
    return [`The record that comes back has to show the "${outcome.successArg}" that was sent. If the tool only repeats its input, this doesn't show that it was saved.`];
  }
  if (outcome.successPresent && isCodeField(outcome.successPath) && readCode(outcome.successPath, 200) === "worked") return ["200 to 299 is a success. Any other code fails."];
  if (outcome.successPresent && readCode(outcome.successPath, 200) === "worked") return ["0 and 200 to 299 are a success, and so is any code with letters in it, because that can be an ID. Any other number fails."];
  if (outcome.successPresent && readCode(outcome.successPath, 0) === "worked") return ["0 is a success. Any other code fails."];
  if (outcome.successPresent && isCountField(outcome.successPath)) return ["0 fails, because then nothing changed. Approve this only if the tool changes something. A search can return a count too."];
  return outcome.successPresent
    ? [`Any single value at ${outcome.successPath} counts as success. Approve this only if the tool leaves it out when the action fails.`]
    : [];
}

function refusalRule({ refusedPath, refusedEquals }: Choices): Pick<OutcomeRule, "refusedPath" | "refusedEquals"> {
  return refusedPath ? { refusedPath, refusedEquals: refusedEquals ?? true } : {};
}

/** Learn only from writes that were attempted. The checks that follow still read the runs as they were recorded. */
function dropRefusedWrites(training: NormalizedTrace[], config: HabakiConfig, choices: Choices): NormalizedTrace[] {
  if (!choices.refusedPath) return training;
  if (!choices.tool) {
    throw new ReviewError("--refused-path needs --require-outcome, so habaki knows which tool's replies can say that a call was refused.");
  }
  // The acknowledgement may not be known yet. A reply that also confirms success fails the training check later.
  const rule = {
    canonicalToolKey: choices.tool, requiredArgPath: choices.arg ?? "id", successPath: choices.successPath ?? "$",
    ...(choices.successArg !== undefined ? { successArg: choices.successArg }
      : choices.successText !== undefined ? { successText: choices.successText }
      : choices.successPresent ? { successPresent: true as const } : { successEquals: choices.successEquals ?? true }),
    ...refusalRule(choices),
  };
  const named = reconcileTrainingTraces(training, config);
  return training.map((trace, i) => {
    const steps = trace.steps.filter((_, j) => !isRefusedCall(named[i]!.steps[j]!, rule));
    return steps.length === trace.steps.length ? trace : { ...trace, steps };
  });
}

const callFailed = (step: NormalizedStep): boolean => step.isError || (step.httpStatus ?? 0) >= 400;

/**
 * Good runs have calls that fail too: a lookup finds nothing, or a tool clearly turns a request down.
 * The rule is learned from the other calls, and then has to fit the runs as they were recorded. Any other failed call
 * leaves open what happened, so it stays and the run counts as failed.
 */
function dropHarmlessFailures(runs: NormalizedTrace[], config: HabakiConfig, { strict, tool: action }: Choices): NormalizedTrace[] {
  if (strict || !runs.some(run => run.steps.some(callFailed))) return runs;
  const named = reconcileTrainingTraces(runs, config);
  return runs.map((run, i) => {
    const calls = named[i]!.steps.filter(step => step.agentScopeId === "root");
    // Without --require-outcome any tool may be the action, and a run in which that one never worked isn't a good run.
    const refused = new Set([...new Set(calls.map(step => step.canonicalToolKey))]
      .filter(tool => !runsAnything(tool, calls.find(step => step.canonicalToolKey === tool)?.mcpServer))
      .flatMap(tool => action && tool !== action ? calls.filter(step => step.canonicalToolKey === tool && isClearRefusal(step)) : correctedCalls(calls, tool)));
    // The same request with the same key is one call. The rule for it is learned too, see findRetryKey.
    for (const tool of new Set(calls.map(step => step.canonicalToolKey))) {
      const tries = calls.filter(step => step.canonicalToolKey === tool && !refused.has(step));
      const key = tries.length > 1 && !runsAnything(tool, tries[0]!.mcpServer) ? argumentPaths(tries[0]!, new ScanPrivacySession()).find(isRetryKey) : undefined;
      if (key && (!action || tool === action)) for (const step of earlierTries(tries, key, step => !callFailed(step))) refused.add(step);
    }
    const steps = run.steps.filter((_, j) => {
      const step = named[i]!.steps[j]!;
      return !(step.agentScopeId === "root" && callFailed(step) && (refused.has(step) || onlyReads(step.canonicalToolKey, named)));
    });
    return steps.length === run.steps.length || !steps.length ? run : { ...run, steps };
  });
}

/** The argument with an idempotency key: named after one, there in every run, and another one in each. */
function findRetryKey(runs: NormalizedTrace[], tool: string): string | undefined {
  const calls = runs.flatMap(run => run.steps.filter(step => step.agentScopeId === "root" && step.canonicalToolKey === tool).slice(-1));
  return calls.length ? argumentPaths(calls[0]!, new ScanPrivacySession()).find(path => {
    const keys = calls.map(call => retryKeyOf(call, path));
    return isRetryKey(path) && !keys.includes(undefined) && new Set(keys).size === keys.length;
  }) : undefined;
}

/** What a new rule tolerates unless the person asked for --strict. Rules from older versions don't have these keys. */
const tolerances = ({ strict, allowNewTools }: Choices): Pick<WorkflowContract["hardInvariants"], "warnOnNewReads" | "warnOnSeparateWork" | "warnOnRepeatedLookups" | "ignoreRefusalsBeside" | "acceptOtherLookups"> =>
  strict ? {} : { ...(allowNewTools ? {} : { warnOnNewReads: true, warnOnSeparateWork: true }), warnOnRepeatedLookups: true, ignoreRefusalsBeside: true, acceptOtherLookups: true };

/** The same rule as with --strict. */
export function makeStrict({ contracts }: BehavioralContractFile): void {
  for (const { hardInvariants } of contracts) {
    for (const key of ["warnOnNewReads", "warnOnSeparateWork", "warnOnRepeatedLookups", "ignoreRefusalsBeside", "acceptOtherLookups"] as const) delete hardInvariants[key];
    delete hardInvariants.outcome?.ignoreClearRefusals;
    delete hardInvariants.outcome?.retryKeyPath;
  }
}

interface Match { rule: WritePreconditionRule; writes: NormalizedStep[]; distinct: number }

/** Whether a tool only reads: the config decides, and otherwise its name. Such a tool is never taken for the action. */
function onlyReads(tool: string, runs: NormalizedTrace[]): boolean {
  const step = runs.flatMap(run => run.steps).find(s => s.agentScopeId === "root" && s.canonicalToolKey === tool);
  if (!step || step.policy.sideEffect === "mutating") return false;
  return (step.policy.verified && step.policy.sideEffect === "read_only") || readsByName(tool, step.mcpServer);
}

function roleOf(tool: string, runs: NormalizedTrace[]): ToolRole {
  const step = runs.flatMap(run => run.steps).find(s => s.agentScopeId === "root" && s.canonicalToolKey === tool);
  const role = toolRole(tool, step?.mcpServer);
  return step?.policy.sideEffect === "mutating" && role !== "reports" ? "acts" : role;
}

/** The order in which tools are offered when habaki has to ask. */
const ROLES: ToolRole[] = ["acts", "unclear", "reports", "reads"];

/**
 * Settles which tool is the action before anything else, and only by what the tools are. A reply with "ok": true says
 * that a call worked, not that it is the one that matters. habaki settles it only if the names do: one tool acts, and the
 * others read or report on the work. A name that says nothing, or that is in another language, is never passed over in
 * silence, because it may be the action. Then a person has to say.
 */
function pickAction(found: Match[], choices: Choices, runs: NormalizedTrace[]): Match[] {
  if (choices.tool) return found;
  const role = (tool: string) => roleOf(tool, runs);
  const tools = [...new Set(found.map(item => item.rule.writeTool))]
    .sort((a, b) => ROLES.indexOf(role(a)) - ROLES.indexOf(role(b)) || usualPosition(a, runs) - usualPosition(b, runs));
  const alternatives = tools.map(tool => ({ tool }));
  const [first, ...others] = tools;
  if (others.some(tool => role(tool) === role(first!) || role(tool) === "unclear" || (role(first!) === "unclear" && role(tool) === "reports"))) {
    throw new ReviewError(
      `${tools.length} tools in these runs could be the action. Rerun with --require-outcome and the name of the one that must happen.`,
      "ambiguous_target", alternatives,
    );
  }
  // A Slack message is no stand-in for a refund that habaki can't tie to a lookup. A receipt for a charge is, because
  // it needs the ID that the charge returned.
  const needed = found.filter(item => item.rule.writeTool === first).map(item => item.rule.requiredReadTool);
  const always = [...new Set(runs[0]!.steps.map(s => s.canonicalToolKey))]
    .filter(tool => runs.every(run => run.steps.some(s => s.agentScopeId === "root" && s.canonicalToolKey === tool)));
  // What runs before every lookup that the message needs is probably a lookup too, if its name doesn't say.
  const lookedUp = Math.min(...needed.map(tool => usualPosition(tool, runs)));
  const unchecked = always.find(tool => !tools.includes(tool) && !needed.includes(tool) && !onlyReads(tool, runs) &&
    (role(tool) === "acts" || (role(tool) === "unclear" && usualPosition(tool, runs) > lookedUp)));
  if (role(first!) !== "acts" && unchecked) {
    throw new ReviewError(
      "habaki can't tell which tool is the action. One tool looks like it, but no rule can cover it, because nothing that it sends comes from a lookup or because it runs more than once. " +
        "If another tool in these runs is the one that must happen, rerun with --require-outcome and its name.",
      "ambiguous_target", alternatives, [], undefined, unchecked,
    );
  }
  return found.filter(item => item.rule.writeTool === first);
}

/**
 * An action on an ID that the run's input has, after a lookup that was asked for the same ID and whose reply leaves it
 * out, as in get_ticket({ ticket_id }) with only the status in the reply.
 */
function requestedRecords(runs: NormalizedTrace[], config: HabakiConfig, choices: Choices): Match[] {
  const privacy = new ScanPrivacySession();
  const tools = [...new Set(runs[0]!.steps.filter(s => s.agentScopeId === "root").map(s => s.canonicalToolKey))]
    .filter(tool => !tool.startsWith("redacted_tool_") && privacy.sanitizeLabel(tool, "tool") === tool);
  return tools.filter(tool => choices.tool ? tool === choices.tool : !onlyReads(tool, runs) && resolveToolPolicy(tool, config).sideEffect !== "read_only").flatMap(writeTool => {
    const writes = actionCalls(runs, writeTool);
    if (!writes || writes.some(w => w.isError || (w.httpStatus ?? 0) >= 400 || w.hasIoPayload === false || w.ioTruncated || !w.input)) return [];
    const matches = inputArgumentsOf(writes.map(write => [write]), runs).filter(({ argPath, inputPath, atMost }) =>
      !atMost && namesRecord({ correlatedArgPath: argPath, correlatedRootInputPath: inputPath }))
      .flatMap(({ argPath, inputPath }) => tools.filter(tool => tool !== writeTool && mayBeLookup(tool, config)).flatMap((requiredReadTool): Match[] => {
        const rule = { writeTool, requiredReadTool, correlatedArgPath: argPath, correlatedRootInputPath: inputPath, sameRequest: true as const };
        const isAsked = runs.every((run, i) => precedingGoodReads(writes[i]!, run.steps.filter(s => s.agentScopeId === "root" && s.canonicalToolKey === requiredReadTool))
          .some(read => askedFor(read, extractStepArgValue(writes[i]!, argPath)) === "yes" && !incompleteRead(read) && !foundNothing(read) && !repeatsWithError(writes[i]!, read, [rule])));
        return isAsked ? [{ rule, writes, distinct: countDistinct(writes.map(write => extractStepArgValue(write, argPath)), [argPath]) }] : [];
      }));
    return !choices.arg || matches.some(({ rule }) => rule.correlatedArgPath === choices.arg) ? matches : [];
  });
}

/** Adds them only where nothing that acts was copied from a lookup, so that they never compete with a stricter rule. */
function withRequestedRecords(found: Match[], requested: Match[], choices: Choices, runs: NormalizedTrace[]): Match[] {
  if (found.some(({ rule }) => choices.tool || roleOf(rule.writeTool, runs) === "acts")) return found;
  return [...found, ...requested.filter(({ rule }) => !found.length || roleOf(rule.writeTool, runs) === "acts")];
}

/** Names of people and accounts. An action on an order often sends them too, and they rarely say which order. */
const PARTY_RE = /(?:^|[._])(?:account|assignee|author|company|contact|customer|member|org|organization|owner|recipient|requester|sender|team|tenant|user|workspace)(?:_?id)?$/i;
export const isParty = (arg: string): boolean => PARTY_RE.test(arg.replace(/([a-z0-9])([A-Z])/g, "$1_$2"));

/**
 * The argument that the preview and the messages call the ID. Every other argument that was copied is checked as well,
 * so this choice can't make the rule weaker, and nobody has to be asked. An argument of the latest lookup comes first:
 * a transfer that looks up both accounts takes `to_iban` from the last one, and a rule about `from_iban` would fail.
 */
function pickArgument(found: Match[], runs: NormalizedTrace[], config: HabakiConfig): Match {
  const latest = new Set(correlationsWith(runs, config, latestReadOnly).map(({ rule }) => argumentKey(rule)));
  const rank = ({ rule, writes }: Match): number[] => {
    const arg = rule.correlatedArgPath!;
    const leaf = arg.split(".").at(-1)!;
    const subject = subjectWords(rule.writeTool, writes[0]!.mcpServer);
    const isId = isIdField(arg) || isIdField(rule.correlatedSourcePath);
    const sameSubject = isId && [...subjectWords(leaf)].some(word => subject.has(word));
    return [
      // "source": "msg_81" says more about the record than "category": "billing".
      isId ? 0 : COPIED_NAME_RE.test(leaf) ? 1 : writes.every(write => isPlainWord(extractStepArgValue(write, arg))) ? 3 : 2,
      Number(!latest.has(argumentKey(rule))),
      Number(!sameSubject),
      Number(isParty(arg)),
      Number(!rule.correlatedRootInputPath),
      Number(isListRule(rule)),
      Number(typeof extractStepArgValue(writes[0]!, arg) !== "string"),
    ];
  };
  return found.map(item => ({ item, rank: rank(item) })).sort((a, b) => {
    const at = a.rank.findIndex((n, i) => n !== b.rank[i]);
    return at < 0 ? 0 : a.rank[at]! - b.rank[at]!;
  })[0]!.item;
}

function finalizeCandidates(found: Match[], choices: Choices, runs: NormalizedTrace[], config: HabakiConfig): Candidate {
  const action = oneLookupEach(pickAction(found, choices, runs), runs, config);
  const named = choices.arg ? action.filter(item => item.rule.correlatedArgPath === choices.arg) : action;
  if (!named.length) {
    throw new ReviewError("The argument after --required-arg has the same value in every one of these runs, or a name that a saved rule can't show. Name another argument that the lookup returns.", "required_arg_constant", [{ arg: undefined }]);
  }
  return proveSuccess(pickArgument(named, runs, config), choices, runs);
}

/** Settles which field of the action's reply proves that it worked, or throws the question about it. */
function proveSuccess({ rule, writes, distinct }: Match, choices: Choices, runs: NormalizedTrace[]): Candidate {
  const { writeTool, requiredReadTool, correlatedArgPath, correlatedSourcePath, correlatedRootInputPath } = rule;
  const arg = correlatedArgPath!;
  const candidates: Candidate[] = [];
  let sameField = false;
  for (const ack of acknowledgementOptions({ writes, runs, arg }, choices)) {
    const outcome = buildOutcomeRule(writeTool, arg, ack, choices, writes);
    if (!OutcomeRuleSchema.safeParse(outcome).success) {
      sameField ||= choices.refusedPath === ack.successPath;
      continue;
    }
    candidates.push({ outcome, read: requiredReadTool, source: correlatedSourcePath, rootInputPath: correlatedRootInputPath, distinct, rule });
  }
  if (candidates.length > 1) throw describeAmbiguity(candidates);
  if (candidates.length) return candidates[0]!;
  if (sameField) {
    throw new ReviewError("--refused-path is the field that proves success. A reply that isn't a success doesn't show that nothing happened. Have your code return a separate field, such as refused: true.");
  }
  const { message, code, alternatives, reasons, advice, runs: oddRuns } = diagnoseMissingAcknowledgement([{ writes, arg }], choices, runs);
  // The answer to a question about this reply only makes sense together with the tool.
  const problem = new ReviewError(message, code, alternatives.map(choice => ({ ...choice, tool: writeTool })), reasons, undefined, writeTool);
  problem.advice = advice;
  if (oddRuns) problem.about(oddRuns);
  throw problem;
}

/**
 * Every other argument that the good runs copied. The analysis leaves out what the run's input holds too, so moving an
 * ID from a sentence to a field of its own would otherwise drop it from the rule. Covers the action, and the other
 * tools as far as the input has their values.
 */
function otherArguments(
  chosen: WritePreconditionRule, known: WritePreconditionRule[], direct: DiscoveredCorrelation[], runs: NormalizedTrace[], config: HabakiConfig,
): WritePreconditionRule[] {
  const taken = new Set([chosen, ...known].filter(rule => rule.correlatedArgPath && rule.correlatedSourcePath).map(argumentKey));
  const found = findPreparers(chosen.writeTool, runs);
  const preparers = new Set(found.map(({ tool }) => tool));
  // If one good run wrote a second draft, the customer of a draft still has to come from the lookup.
  const single = withOneCallEach(runs, found);
  const repeated = single ? correlationsWith(single.runs, config, precedingGoodReads).filter(({ rule }) => single.tools.has(rule.writeTool)) : [];
  const missing = [...direct, ...repeated].filter(({ rule }) => !taken.has(argumentKey(rule)) && !onlyReads(rule.writeTool, runs) &&
    (rule.writeTool === chosen.writeTool || preparers.has(rule.writeTool) || rule.correlatedRootInputPath));
  return oneLookupEach(missing, single?.runs ?? runs, config).map(({ rule }) => rule)
    // Any number in a list can fit by chance, but not beside the ID in every run. The preview names what is left out here.
    .filter(rule => !isListRule(rule) || namesRecord(rule) || (!rule.correlatedRootInputPath && rule.writeTool === chosen.writeTool && isBesideArgument(rule, chosen.correlatedArgPath!, runs)));
}

/** Whether a rule is about an ID, or a name that is copied like one, and not about an amount, a date or a status. */
export const namesRecord = (rule: Pick<WritePreconditionRule, "correlatedArgPath" | "correlatedSourcePath" | "correlatedRootInputPath">): boolean =>
  [rule.correlatedArgPath, rule.correlatedSourcePath, rule.correlatedRootInputPath].some(path => isIdField(path) || COPIED_NAME_RE.test(path ?? ""));

/**
 * Arguments that the input names in every good run, such as {"order_id": "A-1003"}. Next to IDs that covers any single
 * word, such as a service or a date. An amount of money may be less, as in a part refund, but not more. Other numbers and
 * sentences are left out, because a correct run may well send another quantity or word a subject differently. If a run
 * made several calls, as for the items of a cart, a value counts only if it is the same in all of them.
 */
export function inputArgumentsOf(calls: NormalizedStep[][], runs: NormalizedTrace[]): PreparingStep["inputArguments"] {
  const privacy = new ScanPrivacySession();
  return argumentPaths(calls[0]![0]!, privacy).flatMap((argPath): PreparingStep["inputArguments"] => {
    const values = calls.map(found => {
      const sent = found.map(call => extractStepArgValue(call, argPath)).filter(value => value != null);
      return sent.every(value => isSameValue(value, sent[0], [argPath])) ? sent[0] : undefined;
    });
    if (!values.every(isCorrelatableScalar) || countDistinct(values, [argPath]) < 2) return [];
    const amountPath = isAmountField(argPath) ? inputPathOf(values, argPath, runs, privacy, isSameAmount, isAmountField) : undefined;
    if (amountPath) return [{ argPath, inputPath: amountPath, atMost: true }];
    const inputPath = inputPathOf(values, argPath, runs, privacy);
    // "+44 7700 900123" for "+447700900123" is still one word. A sentence has spaces in both places.
    const isWord = !!inputPath && values.every((value, i) => typeof value === "string" &&
      [value, evaluateSanitizedJsonPath(runs[i]!.rootInput, inputPath).values[0]].some(text => !/\s/.test(String(text).trim()))) &&
      (new Set(values).size > 2 || inputPath.split(".").at(-1) === argPath.split(".").at(-1));
    return inputPath && (isWord || namesRecord({ correlatedArgPath: argPath, correlatedRootInputPath: inputPath })) ? [{ argPath, inputPath }] : [];
  });
}

/** The arguments of the action that no lookup returned and that the input names. */
function inputArguments(contract: WorkflowContract, { writeTool, requiredReadTool }: WritePreconditionRule, runs: NormalizedTrace[]): WritePreconditionRule[] {
  const writes = actionCalls(runs, writeTool);
  if (!writes) return [];
  const taken = new Set(contract.hardInvariants.writePreconditions.filter(rule => rule.correlatedArgPath).map(argumentKey));
  return inputArgumentsOf(writes.map(write => [write]), runs)
    .map(({ argPath, inputPath, atMost }) => ({ writeTool, requiredReadTool, correlatedArgPath: argPath, correlatedRootInputPath: inputPath, ...(atMost ? { atMost } : {}) }))
    .filter(rule => !taken.has(argumentKey(rule)));
}

/**
 * Whether the rule catches a lookup of the wrong record, because the input names the right one. Arguments that share a
 * lookup have to come from the same call of it, so any of them will do. A customer's ID doesn't say which order.
 */
export function inputNamesRecord(contract: WorkflowContract): boolean {
  const { outcome, writePreconditions } = contract.hardInvariants;
  const rules = writePreconditions.filter(p => p.writeTool === outcome?.canonicalToolKey && p.correlatedSourcePath);
  const reviewed = rules.find(p => p.correlatedArgPath === outcome?.requiredArgPath);
  const preparers = preparingTools(contract);
  if (reviewed && preparers.has(reviewed.requiredReadTool)) {
    // The invoice is new, so only what it was made from can be the wrong record. Without a lookup, the input says it all.
    const copied = writePreconditions.filter(p => preparers.has(p.writeTool) && p.correlatedSourcePath && !preparers.has(p.requiredReadTool));
    return !copied.length || copied.some(p => p.correlatedRootInputPath && namesRecord(p));
  }
  if (writePreconditions.some(p => p.sameRequest)) return true;
  return rules.some(p => p.correlatedRootInputPath && (p === reviewed ||
    (p.requiredReadTool === reviewed?.requiredReadTool && !isListRule(p) && namesRecord(p) && !isParty(p.correlatedArgPath!))));
}

/** The one call of the action in each run, or undefined when a run has none or several. */
function actionCalls(runs: NormalizedTrace[], tool: string): NormalizedStep[] | undefined {
  const calls = runs.map(run => run.steps.filter(s => s.agentScopeId === "root" && s.canonicalToolKey === tool));
  return calls.every(found => found.length === 1) ? calls.map(found => found[0]!) : undefined;
}

/**
 * Takes out an added rule that a good run contradicts. An amount, a date or a status that differs in a held-back run
 * only shows that it may differ. An ID that differs there still fails the review, because that run may be the bug.
 */
function dropUnfitRules(
  file: BehavioralContractFile, added: WritePreconditionRule[], training: NormalizedTrace[], held: NormalizedTrace[], config: HabakiConfig,
): void {
  const contract = file.contracts[0]!;
  const problems = (runs: NormalizedTrace[], writePreconditions: WritePreconditionRule[]): number => {
    if (!runs.length) return 0;
    const { outcomes, violations } = checkTracesAgainstContract(runs, {
      ...file, contracts: [{ ...contract, hardInvariants: { ...contract.hardInvariants, writePreconditions } }],
    }, { config });
    return outcomes!.eligible - outcomes!.succeeded + violations.filter(v => v.traceRef !== "aggregate").length;
  };
  for (const { writeTool, correlatedArgPath } of added) {
    const { writePreconditions } = contract.hardInvariants;
    const rule = writePreconditions.find(r => r.writeTool === writeTool && r.correlatedArgPath === correlatedArgPath);
    if (!rule) continue;
    const without = writePreconditions.filter(r => r !== rule);
    const runs = namesRecord(rule) ? training : [...training, ...held];
    if (problems(runs, writePreconditions) > problems(runs, without)) contract.hardInvariants.writePreconditions = without;
  }
}

/** `to: ["a@example.com"]` is learned as `to`, and check reads it the same way. */
const plainLists = (trace: NormalizedTrace): NormalizedTrace => ({ ...trace, steps: trace.steps.map(step => step.input && !step.cliInvocation
  ? { ...step, input: withoutSingleLists(step.input) as Record<string, unknown> } : step) });

/** The result, or undefined if there is a reason why there is none. */
function attempt<T>(run: () => T): T | undefined {
  try {
    return run();
  } catch (error) {
    if (error instanceof ReviewError) return undefined;
    throw error;
  }
}

/**
 * Whether all runs do the same job, however many lookups each of them needs: every run took the action that a person
 * named, once, or the tools that act are the same in every run.
 */
function sharesAction(runs: NormalizedTrace[], choices: Choices): boolean {
  if (choices.tool) return actionCalls(runs, choices.tool) !== undefined;
  const called = runs.map(run => [...new Set(run.steps.filter(step => step.agentScopeId === "root").map(step => step.canonicalToolKey))].sort());
  const acts = (tool: string) => roleOf(tool, runs) === "acts";
  // A tool whose name says nothing may be another action, so without one that clearly acts it has to be in every run.
  const counts = called.flat().some(acts) ? acts : (tool: string) => !onlyReads(tool, runs);
  const sets = called.map(tools => tools.filter(counts).join("\n"));
  return sets[0] !== "" && sets.every(set => set === sets[0]);
}

/** Sets one argument of a call and leaves the rest of it as it was. */
function setNestedArg(obj: Record<string, unknown>, dotPath: string, val: unknown): Record<string, unknown> {
  const segs = dotPath.split(".").filter(Boolean);
  const [head, ...rest] = segs;
  // A list with one entry reads as that entry.
  const set = (child: unknown): unknown => Array.isArray(child) && child.length === 1 ? [set(child[0])]
    : !rest.length ? val
    : setNestedArg(child && typeof child === "object" && !Array.isArray(child) ? child as Record<string, unknown> : {}, rest.join("."), val);
  return { ...obj, [head!]: set(obj[head!]) };
}

const withArgument = (step: NormalizedStep, arg: string, value: unknown): NormalizedStep =>
  ({ ...step, input: setNestedArg((step.input ?? {}) as Record<string, unknown>, arg, value) as NormalizedStep["input"] });

/** An ID or an address, which nobody writes by chance. A short number or a plain word is in many texts. */
const isTelling = (value: unknown, arg: string): boolean => isTextId(value, isIdField(arg)) || (typeof value === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value));

const MADE_UP = "habaki-made-up-90417";

/** The arguments with an ID or an address that every good run showed before the action. */
function shownIds(runs: NormalizedTrace[], writeTool: string, only: string | undefined, privacy: ScanPrivacySession): Match[] {
  const writes = actionCalls(runs, writeTool);
  if (!writes || writes.some(write => callFailed(write))) return [];
  return argumentPaths(writes[0]!, privacy).filter(arg => !only || arg === only).flatMap((arg): Match[] => {
    const values = writes.map(write => extractStepArgValue(write, arg));
    const distinct = countDistinct(values, [arg]);
    // A made-up ID has to stand out in every run, or the rule would check nothing there.
    const isShown = values.every((value, i) => isCorrelatableScalar(value) && isTelling(value, arg) && valueSource(runs[i]!, writes[i]!, writes[i]!, value) === "seen" &&
      valueSource(runs[i]!, withArgument(writes[i]!, arg, MADE_UP), withArgument(writes[i]!, arg, MADE_UP), MADE_UP) === "unseen");
    return isShown && distinct >= 2 ? [{ rule: { writeTool, requiredReadTool: writeTool, correlatedArgPath: arg }, writes, distinct }] : [];
  });
}

function infer(training: NormalizedTrace[], held: NormalizedTrace[], config: HabakiConfig, choices: Choices) {
  training = training.map(plainLists);
  const zeroToolCount = training.filter(t => t.steps.length === 0).length;
  if (zeroToolCount === training.length) {
    throw noToolCalls(training);
  }
  if (zeroToolCount > 0) {
    throw new ReviewError(
      `${zeroToolCount} of ${plural(training.length, "run")} never called a tool. If they were right to do nothing, keep them. Have your test tag every run with what should happen, record the runs again, and pass the tags with --selector-tag and --forbid-tag.`,
      "noop_cases",
    );
  }

  const report = analyzeTraces(training, { source: "file", config });
  const reconciled = reconcileTrainingTraces(training, config);
  const oneJob = report.clusters.length > 1 && sharesAction(reconciled, choices);
  // Runs that differ this much only in their lookups have no order in common, so the action alone is matched below.
  const cluster = oneJob ? report.clusters.find(found => found.agentScopeId === "root") : report.clusters[0];

  // Exploratory-read tolerance: if optional helper reads prevented single-cluster MSA alignment,
  // still succeed whenever every training run succeeded and shares a core read->write correlation.
  // Never collapse runs that act differently (-> mixed_workflows).
  if (report.clusters.length > 1 && !oneJob) {
    throw new ReviewError(
      `These runs do ${report.clusters.length} different jobs, and a rule covers one. Put the runs of each job in a file of their own, or pick one job with --selector-tag. ` +
        "If all of them take the same action once, name it with --require-outcome.",
      "mixed_workflows",
    );
  }
  if (!cluster || oneJob || cluster.nonQuarantinedCount !== training.length) {
    if (!oneJob && cluster && cluster.agentScopeId !== "root") {
      throw new ReviewError(ONLY_SUBAGENTS, "subagent_only");
    }
    const failedIndices: string[] = [];
    const { labels } = labelCases(reconciled);
    reconciled.forEach((t, idx) => {
      const bad = t.status !== "ok" || t.steps.some(s => s.agentScopeId === "root" && (s.isError || (s.httpStatus ?? 0) >= 400));
      if (bad) {
        failedIndices.push(labels[idx]!.replace(/^Case #/, "run #"));
      }
    });
    if (failedIndices.length > 0) {
      // Recording those runs again wouldn't help.
      const explained = explainNoMatch(reconciled, choices);
      if (explained?.code === "constant_argument") throw explained;
      throw new ReviewError(
        `${failedIndices.length} of ${plural(training.length, "run")} failed or had a call that failed: ${failedIndices.join(", ")}. habaki learns from good runs only. Take them out, or record them again after a fix.`,
        "divergent_cases",
      );
    }
    const requested = requestedRecords(reconciled, config, choices);
    const direct = withTextMatches(discoverDirectCorrelations(reconciled, config), requested, reconciled, config);
    const found = direct.filter(({ rule }) => (choices.tool ? rule.writeTool === choices.tool : !onlyReads(rule.writeTool, reconciled)) &&
      (!choices.arg || direct.some(d => d.rule.writeTool === rule.writeTool && d.rule.correlatedArgPath === choices.arg)));
    const matches = withRequestedRecords(found, requested, choices, reconciled);
    if (matches.length > 0) {
      const candidate = finalizeCandidates(matches, choices, reconciled, config);
      const added = otherArguments(candidate.rule, [], direct, reconciled, config);
      const contract = buildDirectContract(reconciled, config, choices, candidate.rule, candidate.outcome,
        [...added, ...sameRecordRules(candidate.rule, direct, reconciled, config)], reconcileTrainingTraces(held.map(plainLists), config));
      finishRules(contract, candidate.rule, added, training, held.map(plainLists), reconciled, config, choices);
      const { outcome, writePreconditions } = contract.contracts[0]!.hardInvariants;
      refuseWordForId(contract.contracts[0]!, outcome!, reconciled, choices);
      const rule = writePreconditions.find(rule => rule.requiredReadTool === candidate.read && argumentKey(rule) === argumentKey(candidate.rule)) ?? candidate.rule;
      return { ...candidate, outcome: outcome!, rule, source: rule.correlatedSourcePath ?? candidate.source, contract, contradicted: [] };
    }
    // Runs may differ in how often they search and still share one action. Then say why that action has no match.
    const explained = writtenAnotherWay(reconciled, choices) ? undefined : explainNoMatch(reconciled, choices);
    if (explained) throw explained;
    if (!cluster) {
      throw new ReviewError(
        `No tool that acts was called once in all ${training.length} runs, so habaki can't tell which action they share. Use runs that do the same job, or pick them with --selector-tag.`,
        "inconsistent_workflow",
      );
    }
    const mismatched = training.length - cluster.nonQuarantinedCount;
    throw new ReviewError(
      `${mismatched} of ${plural(training.length, "run")} ${mismatched === 1 ? "makes" : "make"} other calls than the rest, and habaki found no lookup and action that all of them share. Use runs that do the same job, or pick them with --selector-tag.`,
      "divergent_cases",
    );
  }
  if (cluster.agentScopeId !== "root") {
    throw new ReviewError(ONLY_SUBAGENTS, "subagent_only");
  }

  // Use the same approved tools, read prerequisites and safety gates as habaki contract.
  const options = {
    config,
    selectorTags: choices.selectorTags,
    allTraces: !choices.selectorTags,
    enforceApprovedTools: !choices.allowNewTools,
  };
  const workflow = buildContractFileFromReport(report, { config: options.config }).contracts[0]!;

  if (choices.tool) {
    if (!workflow.tools[choices.tool]) {
      if (training.some(t => t.steps.some(s => s.agentScopeId !== "root" && s.canonicalToolKey === choices.tool))) {
        throw new ReviewError(
          ONLY_IN_SUBAGENT,
          "subagent_only",
        );
      }
      throw new ReviewError(
        TOOL_UNKNOWN,
        "required_tool_unknown", [{ tool: undefined }],
      );
    }
    if (workflow.tools[choices.tool]?.sideEffect === "read_only") {
      throw new ReviewError(
        "The tool after --require-outcome is marked read_only in --config, so it can't be the action. Name the tool that changes something, or correct the mark.",
        "required_tool_read_only", [{ tool: undefined }],
      );
    }
  }

  if (Object.keys(workflow.tools).some(t => t.startsWith("redacted_tool_"))) {
    throw new ReviewError(
      PRIVATE_TOOL_NAME,
      "tool_name_redacted",
    );
  }

  const analysed = workflow.hardInvariants.writePreconditions.filter(
    (rule): rule is WritePreconditionRule & { correlatedArgPath: string; correlatedSourcePath: string } =>
      Boolean(rule.correlatedArgPath && rule.correlatedSourcePath),
  );
  // The analysis ties an argument to the run's input first. The runs themselves show which lookup confirmed it.
  const requested = requestedRecords(reconciled, config, choices);
  const direct = withTextMatches(discoverDirectCorrelations(reconciled, config), requested, reconciled, config);
  const inputPaths = new Map(direct.map(({ rule }) => [argumentKey(rule), rule.correlatedRootInputPath]));
  const correlatedRules = [
    ...analysed.map(rule => {
      const inputPath = inputPaths.get(argumentKey(rule));
      return inputPath && namesRecord(rule) ? { ...rule, correlatedRootInputPath: inputPath } : rule;
    }),
    ...direct.map(d => d.rule as (typeof analysed)[number]).filter(rule => !analysed.some(known => argumentKey(known) === argumentKey(rule))),
  ];
  const byTool = correlatedRules.filter(rule => choices.tool ? rule.writeTool === choices.tool : !onlyReads(rule.writeTool, reconciled));
  /** The matches that a rule can hold. Throws the reason if there are none. */
  const usable = (): Match[] => {
    if (!byTool.length) throw diagnoseNoCorrelatedRule(reconciled, cluster, workflow, choices);

    // The other arguments of the same tool stay, because the rule checks them too.
    const byArg = choices.arg ? byTool.filter(rule => byTool.some(r => r.writeTool === rule.writeTool && r.correlatedArgPath === choices.arg)) : byTool;
    if (!byArg.length) {
      const slotBindings = cluster.slots
        .filter(s => !choices.tool || s.canonicalToolKey === choices.tool)
        .flatMap(s => s.bindings.filter(b => b.argPath === choices.arg));
      if (slotBindings.some(b => b.kind === "constant")) {
        throw new ReviewError(
          "The argument after --required-arg has the same value in every one of these runs, so habaki can't tell whether it came from a lookup. Name another argument that the lookup returns, or record good runs on at least 2 different records.",
          "required_arg_constant", [{ arg: undefined }],
        );
      }
      if (slotBindings.some(b => b.kind === "run_input")) {
        throw new ReviewError(
          "The argument after --required-arg was in the run's input, and no lookup returned it. Name an argument that a lookup returns.",
          "required_arg_root_input", [{ arg: undefined }],
        );
      }
      throw new ReviewError(
        "The action has no argument with the name after --required-arg that a lookup returned in every run. Check how the runs spell it.",
        "required_arg_unknown", [{ arg: undefined }],
      );
    }

    // create_invoice changes something, and send_invoice still needs the ID that it returned.
    const preparers = new Set(findPreparers(byArg[0]!.writeTool, reconciled).map(({ tool }) => tool));
    const nonMutatingRead = byArg.filter(r => workflow.tools[r.requiredReadTool]?.sideEffect !== "mutating" || preparers.has(r.requiredReadTool));
    if (!nonMutatingRead.length) {
      throw new ReviewError(
        MARKED_MUTATING,
        "prerequisite_mutating",
      );
    }

    const privacy = new ScanPrivacySession();
    const safeRules: typeof nonMutatingRead = [];
    let sawRedactedTool = false;
    for (const rule of nonMutatingRead) {
      const { writeTool, requiredReadTool, correlatedArgPath: arg, correlatedSourcePath: source } = rule;
      if (writeTool.startsWith("redacted_tool_") || requiredReadTool.startsWith("redacted_tool_")) {
        sawRedactedTool = true;
        continue;
      }
      if (privacy.sanitizeLabel(writeTool, "tool") !== writeTool ||
          privacy.sanitizeLabel(requiredReadTool, "tool") !== requiredReadTool ||
          !isSafeStaticJsonPath(arg, privacy, { allowWildcard: false, requireDollar: false }) ||
          !isSafeStaticJsonPath(source, privacy, { allowWildcard: true, requireDollar: true })) continue;
      safeRules.push(rule);
    }
    if (!safeRules.length) {
      if (sawRedactedTool) {
        throw new ReviewError(
          PRIVATE_TOOL_NAME,
          "tool_name_redacted",
        );
      }
      if (nonMutatingRead.every(r => callsRepeat(reconciled, r.writeTool))) throw new ReviewError(REPEATED_WRITE, "repeated_write");
      if (nonMutatingRead.every(r => /\[/.test(r.correlatedArgPath))) {
        throw new ReviewError(
          "The action takes a list with several entries, and habaki can't match an ID inside such a list. It can check an action that takes one ID, also as a list with one entry. If the action has another argument that the lookup returns, name it with --required-arg.",
          "list_argument",
        );
      }
      if (nonMutatingRead.every(r => isListInList(r.correlatedSourcePath))) throw listInList();
      throw new ReviewError(
        "The field that holds the ID has a name that changes from run to run or that looks private, such as an email address, so a saved rule can't show it. Have the tool return the ID under a fixed field name, such as id. If it's a tool's name that looks private, rename it with toolAliases in --config.",
        "dynamic_field",
      );
    }

    const singleCall: Array<{ rule: (typeof safeRules)[number]; writes: NormalizedStep[] }> = [];
    for (const rule of safeRules) {
      const calls = reconciled.map(t => t.steps.filter(s => s.agentScopeId === "root" && s.canonicalToolKey === rule.writeTool));
      if (calls.some(matches => matches.length !== 1)) continue;
      singleCall.push({ rule, writes: calls.map(matches => matches[0]!) });
    }
    if (!singleCall.length) {
      throw new ReviewError(REPEATED_WRITE, "repeated_write");
    }

    const varying: Array<{ rule: (typeof safeRules)[number]; writes: NormalizedStep[]; distinct: number }> = [];
    for (const item of singleCall) {
      const distinct = countDistinct(item.writes.map(w => extractStepArgValue(w, item.rule.correlatedArgPath)), [item.rule.correlatedArgPath]);
      if (distinct < 2) continue;
      varying.push({ ...item, distinct });
    }
    if (!varying.length) {
      throw new ReviewError(
        "All of these runs act on the same record, so habaki can't tell whether the agent used the ID that it looked up or one that never changes. Record good runs on at least 2 different records.",
        "constant_argument",
      );
    }
    return varying;
  };
  const copied = requested.length && !byTool.some(rule => choices.tool || roleOf(rule.writeTool, reconciled) === "acts") ? attempt(usable) ?? [] : usable();
  const varying = withRequestedRecords(copied, requested, choices, reconciled);

  const candidate = finalizeCandidates(varying, choices, reconciled, config);
  const isAnalysed = analysed.some(rule => ruleKey(rule) === ruleKey(candidate.rule));
  const contract = buildContractFileFromReport(report, { ...options, outcome: candidate.outcome, extraWritePreconditions: isAnalysed ? undefined : [candidate.rule] });
  const { hardInvariants } = contract.contracts[0]!;
  const added = otherArguments(candidate.rule, analysed, direct, reconciled, config);
  hardInvariants.writePreconditions = [
    ...hardInvariants.writePreconditions.map(rule => {
      const known = correlatedRules.find(r => ruleKey(r) === ruleKey(rule));
      return known ? { ...rule, ...known } : rule;
    }),
    ...added,
  ];
  if (hardInvariants.writePreconditions.some(rule => rule.inText)) contract.schemaVersion = 3;
  if (!isAnalysed) {
    const taken = new Set(hardInvariants.writePreconditions.map(ruleKey));
    hardInvariants.writePreconditions.push(...sameRecordRules(candidate.rule, direct, reconciled, config).filter(rule => !taken.has(ruleKey(rule))));
  }
  const reviewedRule = hardInvariants.writePreconditions.find(rule => ruleKey(rule) === ruleKey(candidate.rule))!;
  const opened = useOpenedRecords(contract, [...training, ...held.map(plainLists)], reviewedRule, config);
  const rule = copyFromLatestReply(contract, training, reconciled, opened, config);
  const contradicted = dropContradictedRules(contract, training, reconciled, rule, config);
  finishRules(contract, rule, added, training, held.map(plainLists), reconciled, config, choices);
  const { outcome = candidate.outcome } = hardInvariants;
  refuseWordForId(contract.contracts[0]!, outcome, reconciled, choices);
  return { ...candidate, outcome, rule, read: rule.requiredReadTool, source: rule.correlatedSourcePath ?? candidate.source, contract, contradicted };
}

/**
 * Two approvals that finished in another order from run to run both look like the latest one in some runs. No single
 * reply can have both IDs, so one of the rules has to go. Whose ID belongs where is learned from the replies, in `sends`.
 * A rule that `sends` can't replace stays, or its ID would go unchecked.
 */
function dropRivalIds(contract: WorkflowContract, reviewed: WritePreconditionRule, runs: NormalizedTrace[], heldRuns: NormalizedTrace[]): void {
  const { hardInvariants } = contract;
  const actions = actionCalls(runs, reviewed.writeTool);
  if (!actions) return;
  const isRival = (a: WritePreconditionRule, b: WritePreconditionRule): boolean => a !== b && ruleKey(a) !== ruleKey(b) &&
    a.requiredReadTool === b.requiredReadTool && !!a.correlatedSourcePath && !a.correlatedSourcePath.includes("[*]") && a.correlatedSourcePath === b.correlatedSourcePath &&
    a.correlatedArgPath !== b.correlatedArgPath && actions.every(call => !isSameValue(extractStepArgValue(call, a.correlatedArgPath!), extractStepArgValue(call, b.correlatedArgPath!)));
  const ofAction = hardInvariants.writePreconditions.filter(rule => rule.writeTool === reviewed.writeTool && rule.correlatedArgPath &&
    !runs.some(run => run.steps.some(s => s.canonicalToolKey === rule.requiredReadTool && isLookupHere(s, contract))));
  const kept: WritePreconditionRule[] = [];
  for (const rule of [...ofAction].sort((a, b) => Number(ruleKey(b) === ruleKey(reviewed)) - Number(ruleKey(a) === ruleKey(reviewed)))) {
    if (!kept.some(other => isRival(rule, other))) kept.push(rule);
  }
  if (kept.length === ofAction.length) return;
  const without = (rules: WritePreconditionRule[]) => hardInvariants.writePreconditions.filter(rule => !rules.includes(rule));
  const rivals = ofAction.filter(rule => !kept.includes(rule));
  const replies = learnStepReplies({ ...contract, hardInvariants: { ...hardInvariants, writePreconditions: without(rivals) } }, runs, heldRuns);
  hardInvariants.writePreconditions = without(rivals.filter(rule =>
    replies.some(({ tool, sends = [] }) => tool === rule.requiredReadTool && sends.some(({ argPath }) => argPath === rule.correlatedArgPath))));
}

/** Learns which values come from one item of a list, unless that fails a good run that passed without it. */
function learnItems(file: BehavioralContractFile, reconciled: NormalizedTrace[], training: NormalizedTrace[], held: NormalizedTrace[], config: HabakiConfig): void {
  const contract = file.contracts[0]!;
  const runs = [...training, ...held];
  const problems = (rules: WritePreconditionRule[]): number => {
    const { outcomes, violations } = checkTracesAgainstContract(runs, {
      ...file, schemaVersion: 3, contracts: [{ ...contract, hardInvariants: { ...contract.hardInvariants, writePreconditions: rules } }],
    }, { config });
    return outcomes!.eligible - outcomes!.succeeded + violations.filter(v => v.traceRef !== "aggregate").length;
  };
  const before = structuredClone(contract.hardInvariants.writePreconditions);
  learnSameItems(contract, [...reconciled, ...reconcileTrainingTraces(held, config)]);
  const learned = contract.hardInvariants.writePreconditions;
  if (!learned.some(rule => rule.sameItem?.length)) return;
  const base = problems(before);
  // Usually they all fit. Trying them one by one takes a while with long lists.
  if (problems(learned) <= base) return;
  for (const [i, rule] of learned.entries()) {
    if (!rule.sameItem?.length) continue;
    const next = before.map((old, at) => at === i ? rule : old);
    if (problems(next) > base) Object.assign(rule, before[i], { sameItem: [] });
  }
}

/** Adds what only the run's input shows, and takes out what the good runs don't bear out. */
function finishRules(
  file: BehavioralContractFile, reviewed: WritePreconditionRule, added: WritePreconditionRule[],
  training: NormalizedTrace[], held: NormalizedTrace[], reconciled: NormalizedTrace[], config: HabakiConfig, choices: Choices,
): void {
  const contract = file.contracts[0]!;
  dropRivalIds(contract, reviewed, reconciled, reconcileTrainingTraces(held, config));
  const fromInput = inputArguments(contract, reviewed, reconciled);
  contract.hardInvariants.writePreconditions.push(...fromInput);
  if (fromInput.length) file.schemaVersion = 3;
  // Settle first which values may come from anywhere, or a rule would look unfit only for that.
  noteRepeatedValues(contract, reconciled);
  dropUnfitRules(file, [...added, ...fromInput], training, held, config);
  learnItems(file, reconciled, training, held, config);
  const everyRun = [...reconciled, ...reconcileTrainingTraces(held, config)];
  contract.hardInvariants.writePreconditions = contract.hardInvariants.writePreconditions.filter(rule =>
    !isListRule(rule) || rule.inText || rule.sameItem?.length || rule.correlatedRootInputPath || namesRecord(rule) ||
    argumentKey(rule) === argumentKey(reviewed) || contract.hardInvariants.writePreconditions.some(other => other.sameItem?.some(tied => tied.argPath === rule.correlatedArgPath) && other.writeTool === rule.writeTool) ||
    !mayBeChance(copiesOf(everyRun, rule.writeTool, rule.requiredReadTool), rule.correlatedArgPath!, rule.correlatedSourcePath!));
  const preparing = preparingSteps(contract, findPreparers(reviewed.writeTool, reconciled), reconciled, reconcileTrainingTraces(held, config));
  if (preparing.length) contract.hardInvariants.preparingSteps = preparing;
  finishOutcome(file, reconciled, held, config, choices);
}

/** What a rule learns apart from where the ID comes from. */
function finishOutcome(file: BehavioralContractFile, reconciled: NormalizedTrace[], held: NormalizedTrace[], config: HabakiConfig, choices: Choices): void {
  const contract = file.contracts[0]!;
  const waits = learnWaits(contract, [...reconciled, ...reconcileTrainingTraces(held, config)]);
  if (waits.length) contract.hardInvariants.waits = waits;
  const replies = learnStepReplies(contract, reconciled, reconcileTrainingTraces(held, config));
  if (replies.length) contract.hardInvariants.stepReplies = replies;
  Object.assign(contract.hardInvariants, tolerances(choices));
  file.schemaVersion = needsVersion3(contract) ? 3 : 2;
  const { outcome } = contract.hardInvariants;
  if (!outcome) return;
  if (!choices.strict) {
    outcome.ignoreClearRefusals = true;
    const limits = learnRepeatLimits([...reconciled, ...reconcileTrainingTraces(held, config)], outcome.canonicalToolKey, choices);
    for (const [tool, spec] of Object.entries(contract.tools)) spec.maxExactRepeats = Math.min(spec.maxExactRepeats, limits.get(tool) ?? 1);
    const keyPath = findRetryKey([...reconciled, ...reconcileTrainingTraces(held, config)], outcome.canonicalToolKey);
    if (keyPath) outcome.retryKeyPath = keyPath;
  }
  // Held-back runs are good runs too. One that differs shows that the value may differ.
  const runs = [...reconciled, ...reconcileTrainingTraces(held, config)];
  const shown = learnShownArguments(runs, outcome, pathNames(new ScanPrivacySession()));
  if (shown.length) outcome.shownArguments = shown;
  const fixed = [...new Set(choices.fixedArgs ?? [])].map(argPath => {
    if (contract.hardInvariants.writePreconditions.some(rule => rule.writeTool === outcome.canonicalToolKey && rule.correlatedArgPath === argPath)) {
      throw new ReviewError(`habaki already compares "${argPath}" with ${argPath === outcome.requiredArgPath ? "the lookup" : "where it comes from"}. Leave it out of --fixed-arg.`);
    }
    const found = fixedValue(runs, outcome, argPath);
    if ("problem" in found) throw new ReviewError(`--fixed-arg can't use this field. ${found.problem}`);
    return { argPath, value: found.value };
  });
  if (fixed.length) outcome.fixedArguments = fixed;
}

/** How a rule names a field of a reply and an argument. Null for a name that can't be saved. */
const pathNames = (privacy: ScanPrivacySession) => ({
  toPath: (segments: string[]) => normalizeConcretePath(segments, privacy),
  toArg: (segments: string[]) => normalizeConcretePath(segments, privacy)?.replace(/^\$\.?/, "") ?? null,
});

/**
 * An agent searches, opens one ticket and acts on it. Whether the analysis ties the action to the list or to the
 * opened ticket depends on where the tickets stood in the list. Only the opened one shows which ticket the agent had in
 * hand, so every rule that takes its ID from a list is moved to it, if that fits every good run, also the held-back
 * ones. Returns the reviewed rule, changed or not.
 *
 * Some agents open several tickets and don't act on the last one. For them the rule accepts any opened ticket. It is
 * the only case where habaki sets `allowOlderLookup` by itself: the rule it replaces accepts the whole list.
 */
function useOpenedRecords(
  file: BehavioralContractFile, runs: NormalizedTrace[], reviewed: WritePreconditionRule, config: HabakiConfig,
): WritePreconditionRule {
  const contract = file.contracts[0]!;
  const invariants = contract.hardInvariants;
  if (!invariants.writePreconditions.some(isListRule)) return reviewed;
  const problems = (writePreconditions: WritePreconditionRule[], outcome = invariants.outcome): number => {
    const { outcomes, violations } = checkTracesAgainstContract(runs, {
      ...file, contracts: [{ ...contract, hardInvariants: { ...invariants, writePreconditions, outcome, consumerOutputPaths: [] } }],
    }, { config });
    return outcomes!.eligible - outcomes!.succeeded + violations.filter(v => v.traceRef !== "aggregate").length;
  };
  const reconciled = reconcileTrainingTraces(runs, config);
  const move = (readsBefore: typeof latestReadOnly, outcome = invariants.outcome) => {
    // A tool that was asked for this ID opened the record, also when it replies with a list of rows.
    const fields = correlationsWith(reconciled, config, readsBefore);
    // An ID that the list has only in a text may be in the text of the opened record as well.
    const texts = !invariants.writePreconditions.some(rule => rule.inText) ? [] : correlationsWith(reconciled, config, readsBefore, true)
      .filter(({ rule }) => !fields.some(field => argumentKey(field.rule) === argumentKey(rule)));
    const found = [...fields, ...texts].filter(({ rule, writes }) => mayBeLookup(rule.requiredReadTool, config) &&
      (!isListRule(rule) || reconciled.every((run, i) =>
        readsBefore(writes[i]!, run.steps.filter(s => s.agentScopeId === "root" && s.canonicalToolKey === rule.requiredReadTool))
          .some(read => repeatsRequest(read, extractStepArgValue(writes[i]!, rule.correlatedArgPath!))))));
    let [current, moved] = [invariants.writePreconditions, reviewed];
    for (const rule of current.filter(isListRule)) {
      const opened = found.filter(d => d.rule.writeTool === rule.writeTool && d.rule.correlatedArgPath === rule.correlatedArgPath);
      if (!opened.length || (!rule.inText && opened.every(d => d.rule.inText)) || opened.some(d => d.rule.requiredReadTool === rule.requiredReadTool)) continue;
      const { correlatedRootInputPath: _, ...source } = chooseLookup(opened, reconciled, config).rule;
      const { inText: _text, ...kept } = rule;
      const better = { ...kept, ...source };
      const next = current.some(r => ruleKey(r) === ruleKey(better)) ? current.filter(r => r !== rule) : current.map(r => r === rule ? better : r);
      if (problems(next, outcome) > problems(current, outcome)) continue;
      current = next;
      if (ruleKey(rule) === ruleKey(reviewed)) moved = better;
    }
    return { current, moved };
  };

  let { current, moved } = move(latestReadOnly);
  if (moved === reviewed && isListRule(moved) && invariants.outcome) {
    const anyOpened = { ...invariants.outcome, allowOlderLookup: true as const };
    const compared = move(precedingGoodReads, anyOpened);
    // The setting covers every action in the run, so it may not loosen a rule that reads from another tool.
    const loosens = !invariants.outcome.allowOlderLookup && compared.current.some(rule => rule.correlatedSourcePath &&
      rule.requiredReadTool !== compared.moved.requiredReadTool && !isLookupName(rule.writeTool));
    if (compared.moved !== reviewed && !loosens) {
      ({ current, moved } = compared);
      invariants.outcome = anyOpened;
    }
  }
  invariants.writePreconditions = current;
  return moved;
}

/**
 * One tool can return the same ID twice: in the order's `invoice_id`, and then as the `id` of the invoice it opens
 * next. If the first field makes the good runs look as if they used an older lookup, the rule takes the field of the
 * latest reply. Returns the reviewed rule, changed or not.
 */
function copyFromLatestReply(
  file: BehavioralContractFile, training: NormalizedTrace[], reconciled: NormalizedTrace[], reviewed: WritePreconditionRule, config: HabakiConfig,
): WritePreconditionRule {
  const contract = file.contracts[0]!;
  const usesOlder = (rules: WritePreconditionRule[]) => !!checkTracesAgainstContract(training, {
    ...file, contracts: [{ ...contract, hardInvariants: { ...contract.hardInvariants, writePreconditions: rules } }],
  }, { config }).outcomes?.reasons.outcome_read_older;
  const rules = contract.hardInvariants.writePreconditions;
  if (!usesOlder(rules)) return reviewed;
  const privacy = new ScanPrivacySession();
  const fromLatest = (rule: WritePreconditionRule): WritePreconditionRule => {
    if (!rule.correlatedArgPath || !rule.correlatedSourcePath) return rule;
    let common: string[] | undefined;
    for (const trace of reconciled) {
      const steps = trace.steps.filter(s => s.agentScopeId === "root");
      const at = steps.findIndex(s => s.canonicalToolKey === rule.writeTool);
      const latest = steps.slice(0, Math.max(at, 0)).filter(s => s.canonicalToolKey === rule.requiredReadTool && !s.isError).at(-1);
      if (!latest || latest.ioTruncated) return rule;
      const sent = extractStepArgValue(steps[at]!, rule.correlatedArgPath);
      const paths = flattenObjectLeaves(latest.output).filter(leaf => isSameValue(leaf.value, sent, [rule.correlatedArgPath, fieldOf(leaf)]))
        .map(leaf => normalizeWildcardPath(leaf.pathSegments, privacy)).filter((path): path is string => path !== null);
      common = common ? common.filter(path => paths.includes(path)) : [...new Set(paths)];
    }
    if (!common?.length || common.includes(rule.correlatedSourcePath)) return rule;
    const [best] = common.sort((a, b) => Number(a.includes("[*]")) - Number(b.includes("[*]")) || a.length - b.length || a.localeCompare(b));
    return { ...rule, correlatedSourcePath: best! };
  };
  const changed = rules.map(fromLatest);
  if (usesOlder(changed)) return reviewed;
  contract.hardInvariants.writePreconditions = changed;
  return changed[rules.findIndex(rule => ruleKey(rule) === ruleKey(reviewed))] ?? reviewed;
}

/**
 * Tools from the good runs that a later run can skip, or call again with other input, and still pass. One rule covers
 * one action. Tools that read as lookups are left out, and so are those that must finish before the action.
 */
export function uncoveredTools(contract: WorkflowContract): string[] {
  const { outcome, writePreconditions } = contract.hardInvariants;
  if (!outcome) return [];
  const needed = new Set(writePreconditions.filter(p => p.writeTool === outcome.canonicalToolKey).map(p => p.requiredReadTool));
  for (const tool of preparingTools(contract)) needed.add(tool);
  for (const { tool } of contract.hardInvariants.waits ?? []) needed.add(tool);
  return Object.values(contract.tools).filter(t => t.canonicalToolKey !== outcome.canonicalToolKey && !needed.has(t.canonicalToolKey) &&
    t.sideEffect !== "read_only" && !isLookupName(t.canonicalToolKey) && !isStatusCheckName(t.canonicalToolKey)).map(t => t.canonicalToolKey);
}

/** Names the steps that some good runs took and others didn't. One of those runs may have forgotten it. */
function describeRunsThatDiffer(contract: WorkflowContract, runs: NormalizedTrace[]): string[] {
  const some = uncoveredTools(contract)
    .map(tool => ({ tool, count: runs.filter(run => run.steps.some(step => step.agentScopeId === "root" && step.canonicalToolKey === tool)).length }))
    .filter(({ count }) => count > 0 && count < runs.length).sort((a, b) => b.count - a.count);
  if (!some.length) return [];
  const names = some.slice(0, 4).map(({ tool, count }) => `${tool} in ${count}`).join(", ") + (some.length > 4 ? ` and ${some.length - 4} more` : "");
  return [`Steps that only some of the ${runs.length} good runs took: ${names}. If the other runs left ${some.length === 1 ? "it" : "one"} out by mistake, take them out and learn the rule again.`];
}

/** Tools that a good run called several times with the same input, unless the name says that they change something. */
function repeatedTools(runs: NormalizedTrace[]): string[] {
  const found = new Set<string>();
  for (const { steps } of runs) {
    const seen = new Set<string>();
    for (const step of steps.filter(s => s.agentScopeId === "root" && !s.isError)) {
      const request = `${step.canonicalToolKey}\0${requestOf(step)}`;
      if (seen.has(request) && !["acts", "reports"].includes(toolRole(step.canonicalToolKey, step.mcpServer))) found.add(step.canonicalToolKey);
      seen.add(request);
    }
  }
  return [...found];
}

interface RepeatedValue {
  arg: string; read: string;
  /** Good runs that don't show where the value came from. */
  unseenRuns: number;
  /** The agent may work such a value out itself, such as a date for "tomorrow", so it can differ from what the run shows. */
  workedOut: boolean;
}

/** Names of accounts and things that are copied, though they may be plain words. */
const COPIED_NAME_RE = /(?:user_?name|login|handle|repo(?:sitory)?|branch|sku|e_?mail|domain|host(?:_?name)?)$/i;

/**
 * Finds the values that the agent gave to the lookup itself, so that a match with its reply proves little. When a good
 * run doesn't show where such a value came from, or the agent may work it out, the rule can't ask later runs to show it.
 */
function noteRepeatedValues(contract: WorkflowContract, training: NormalizedTrace[]): RepeatedValue[] {
  const { outcome, writePreconditions } = contract.hardInvariants;
  if (!outcome) return [];
  const repeated: RepeatedValue[] = [];
  for (const rule of sourcedRules(writePreconditions.filter(p => p.writeTool === outcome.canonicalToolKey))) {
    const { correlatedArgPath: arg, correlatedSourcePath: source, requiredReadTool: read } = rule as Required<WritePreconditionRule>;
    const isId = isIdField(arg) || isIdField(source) || COPIED_NAME_RE.test(arg);
    let workedOut = false;
    const sources = training.flatMap(trace => {
      const steps = trace.steps.filter(s => s.agentScopeId === "root");
      const write = steps.find(s => s.canonicalToolKey === rule.writeTool);
      const sent = write && extractStepArgValue(write, arg);
      if (!write || sent == null) return [];
      const reads = precedingGoodReads(write, steps.filter(s => s.canonicalToolKey === read))
        .filter(step => sourceValues(step.output, rule, sent).some(value => isSameValue(value, sent, [arg, source])));
      if (reads.length && reads.every(step => repeatsWithError(write, step, [rule]))) rule.allowErrorReply = true;
      const found = reads.map(step => valueSource(trace, write, step, sent));
      if (found.length && !found.includes("reply")) workedOut ||= isWorkedOut(sent, isId);
      return found.length ? [found.find(from => from === "reply" || from === "seen") ?? "unseen"] : [];
    });
    if (sources.every(from => from === "reply")) continue;
    const unseenRuns = sources.filter(from => from === "unseen").length;
    if (unseenRuns || workedOut) rule.allowUnseenValue = true;
    repeated.push({ arg, read, unseenRuns, workedOut });
  }
  return repeated;
}

/** What the match between lookup and action can't show, in words for the "Not checked" list. */
export function describeMatchLimits(contract: WorkflowContract, training: NormalizedTrace[], config: HabakiConfig, held: NormalizedTrace[] = []): string[] {
  const { outcome, writePreconditions } = contract.hardInvariants;
  if (!outcome) return [];
  const rules = sourcedRules(writePreconditions.filter(p => p.writeTool === outcome.canonicalToolKey));
  const reconciled = reconcileTrainingTraces(training, config);
  const repeated = noteRepeatedValues(contract, reconciled);
  const noteOf = (rule: WritePreconditionRule) => repeated.find(r => r.arg === rule.correlatedArgPath && r.read === rule.requiredReadTool);
  const isList = isFromMany;
  const lines: string[] = [];
  const known = new Map<string, Set<string>>();
  for (const rule of rules) {
    const { correlatedArgPath: arg, requiredReadTool: read } = rule as Required<WritePreconditionRule>;
    if (rule.allowErrorReply) {
      lines.push(`A failed ${read}: some of these runs acted on a reply with only the "${arg}" and an error, so such a reply passes.`);
    }
    // The input, or a lookup that returned only this one, already says which it has to be.
    if (rules.some(r => r.correlatedArgPath === arg && (r.correlatedRootInputPath || (!isList(r) && !noteOf(r))))) continue;
    const note = noteOf(rule);
    if (note?.unseenRuns) {
      lines.push(`A made-up "${arg}": the agent gives it to ${read} and gets it back, so if it invents one and uses it in both calls, the run passes. ` +
        "To catch that, record where it comes from (the run's input, the model's messages or another tool's reply) and learn the rule again.");
    } else if (note?.workedOut) {
      lines.push(`A wrong "${arg}": the agent gives it to ${read} and gets it back, so any "${arg}" passes if both calls get the same one. ` +
        "habaki can't tell which was meant, because agents often work out a date or a name from other words.");
    } else if (note) {
      const list = sourcedRules(writePreconditions).find(p => p.writeTool === read && isList(p));
      if (list) lines.push(`Which result was picked: any item in the list from ${list.requiredReadTool} passes, if the agent opened it with ${read}.`);
      else known.set(read, (known.get(read) ?? new Set()).add(arg));
    } else if (isList(rule)) {
      const opener = openedWith(rule, reconciled, config);
      if (rule.inText) lines.push(`Which ID in the text: any ID in the text from ${read} passes as "${arg}", also one of another kind, such as a conversation instead of a message, and so does any number if the ID is one` +
        (opener ? `, or one that the agent didn't ${opener.reads ? "open with" : "give to"} ${opener.tool}` : "") + `. To check that, have ${read} return the "${arg}" as a field of its own.`);
      else lines.push(`Which result was picked: any item in the list from ${read} passes, even if the agent chose the wrong one` +
        (opener ? ` or ${opener.reads ? "opened another one with" : "gave another one to"} ${opener.tool}.` : ".") +
        (opener?.unclear ? ` habaki can't tell whether ${opener.tool} only reads. If it does, mark it as read-only in your config and learn the rule again. The action then has to be on the same record.` : ""));
    }
  }
  for (const { writeTool, correlatedArgPath: arg, requiredReadTool: read, sameItem } of writePreconditions) {
    if (sameItem && !sameItem.length) {
      lines.push(`Which item the "${arg}" in ${writeTool} is from: the good runs don't tie it to the other values from ${read}, so the "${arg}" of any item in the list passes.`);
    }
  }
  const requested = writePreconditions.filter(p => p.sameRequest);
  if (requested.length) {
    const { requiredReadTool: read, correlatedArgPath: arg } = requested[0]!;
    lines.push(`What ${read} returned: its reply leaves the "${arg}" out, so a reply about another record passes. To check that, have ${read} return the "${arg}" and learn the rule again.`);
    // The input has a second record, and nothing requires that the agent looked at it.
    const others = writePreconditions.filter(p => p.writeTool === outcome.canonicalToolKey && p.requiredReadTool === read && !p.sameRequest && !p.correlatedSourcePath && !p.atMost &&
      p.correlatedArgPath && p.correlatedRootInputPath && namesRecord(p)).map(p => p.correlatedArgPath!);
    if (others.length) lines.push(`Whether the agent looked up the ${quoted(others)}: habaki only compares ${others.length === 1 ? "it" : "them"} with the run's input.`);
  }
  for (const [read, args] of known) {
    lines.push(`Which ${quoted([...args])} was meant: ${read} only repeats what it is given, so any value from the run's input, the model's instructions or an earlier reply passes.`);
  }
  const skippable = optionalLookups(contract);
  if (skippable.length) lines.push(`Other lookups: a run that skips ${skippable.join(" or ")} still passes.`);
  for (const wait of contract.hardInvariants.waits ?? []) {
    if (!wait.beforeAction) lines.push(`Whether the work was finished at the end: a run that skips ${wait.tool}, or asks once or twice and stops before it says ${describeDone(wait)}, still passes.`);
  }
  for (const { tool, unreadable } of uncheckedWaits(contract, [...reconciled, ...reconcileTrainingTraces(held, config)])) {
    lines.push(`Whether the agent waited for ${tool}: a run that calls ${outcome.canonicalToolKey} while ${tool} still says that something is going on passes. ` + (unreadable
      ? `The good runs waited, but habaki found no field in the reply that says when the work is done. Have ${tool} return one, such as "state": "completed", and learn the rule again.`
      : `To check that, add a good run that asked ${tool} until its answer changed, and learn the rule again.`));
  }
  // The source of an ID is only looked for in the action itself, so say when another action's match proves little.
  const others = sourcedRules(writePreconditions.filter(p => p.writeTool !== outcome.canonicalToolKey && !isLookupName(p.writeTool)));
  for (const rule of others) {
    const { writeTool, requiredReadTool: read, correlatedArgPath: arg, correlatedSourcePath: source } = rule;
    if (others.some(r => r.writeTool === writeTool && r.correlatedArgPath === arg && r.correlatedRootInputPath)) continue;
    const onlyRepeated = reconciled.some(trace => {
      const steps = trace.steps.filter(s => s.agentScopeId === "root");
      const write = steps.find(s => s.canonicalToolKey === writeTool);
      const sent = write && extractStepArgValue(write, arg!);
      if (!write || sent == null) return false;
      const found = precedingGoodReads(write, steps.filter(s => s.canonicalToolKey === read))
        .filter(step => sourceValues(step.output, rule, sent).some(value => isSameValue(value, sent, [arg, source])))
        .map(step => valueSource(trace, write, step, sent));
      return found.length > 0 && !found.includes("reply");
    });
    if (onlyRepeated) lines.push(`A made-up "${arg}" in ${writeTool}: ${read} only repeats the one it is given, so if the agent invents one and uses it in both calls, the run passes.`);
  }
  const heldBack = held.length ? reconcileTrainingTraces(held, config) : [];
  return [...new Set([
    ...describeStepReplies(contract, reconciled),
    ...describeRunsThatDiffer(contract, [...reconciled, ...heldBack]),
    ...describeUncheckedArguments(contract, reconciled, heldBack),
    ...describeShownLimits([...reconciled, ...heldBack], outcome, pathNames(new ScanPrivacySession())),
    ...lines,
  ])];
}

/** Arguments that hold a list with several entries. "differs" are those that aren't the same in all runs, such as the lines of an invoice. */
function listArguments(calls: NormalizedStep[], privacy: ScanPrivacySession, kind: "differs" | "same" = "differs"): string[] {
  const lists = calls.map(call => {
    const found = new Map<string, unknown[]>();
    for (const { pathSegments, value } of call.input ? flattenObjectLeaves(call.input) : []) {
      const at = pathSegments.findIndex(segment => segment.startsWith("["));
      if (at < 1) continue;
      const path = privacy.sanitizeJsonPath(pathSegments.slice(0, at)).replace(/^\$\.?/, "");
      if (isSafeStaticJsonPath(path, privacy, { allowWildcard: false, requireDollar: false })) found.set(path, [...found.get(path) ?? [], value]);
    }
    return found;
  });
  const paths = new Set(lists.flatMap(found => [...found.keys()]));
  return [...paths].filter(path => (new Set(lists.map(found => canonicalJson(found.get(path) ?? null))).size > 1) === (kind === "differs"));
}

interface PartialMatch {
  /** Where the value comes from, such as "get_order $.phone" or "the run's input at $.phone". */
  source: string;
  same: number;
  /** Runs in which it is written in such a way that it may be another value. */
  unclear: number;
  forms?: Notations;
}

/**
 * The field that an argument was copied from in some of these runs, but not clearly in all of them. Undefined if it was
 * in all, or in so few that it may be a coincidence.
 */
function partialMatch(tool: string, arg: string, calls: NormalizedStep[], runs: NormalizedTrace[], privacy: ScanPrivacySession): PartialMatch | undefined {
  const found = new Map<string, PartialMatch & { values: unknown[] }>();
  for (const [i, run] of runs.entries()) {
    const sent = extractStepArgValue(calls[i]!, arg);
    if (!isCorrelatableScalar(sent)) return undefined;
    const inRun = new Map<string, "same" | Notations>();
    const places: Array<[string, unknown]> = [["the run's input at", run.rootInput], ...precedingGoodReads(calls[i]!, run.steps.filter(s =>
      s.agentScopeId === "root" && s.canonicalToolKey !== tool)).map((read): [string, unknown] => [read.canonicalToolKey, read.output])];
    for (const [place, data] of places) {
      for (const leaf of data == null ? [] : flattenObjectLeaves(data)) {
        const compared = compareValues(leaf.value, sent, [arg, fieldOf(leaf)]);
        if (compared.result === "different") continue;
        const path = normalizeWildcardPath(leaf.pathSegments, privacy);
        const source = `${place} ${path}`;
        if (path && inRun.get(source) !== "same") inRun.set(source, compared.result === "unclear" ? compared : "same");
      }
    }
    for (const [source, match] of inRun) {
      const item = found.get(source) ?? { source, same: 0, unclear: 0, values: [] };
      if (match === "same") { item.same++; item.values.push(sent); } else { item.unclear++; item.forms ??= { first: match.first, second: match.second }; }
      found.set(source, item);
    }
  }
  const all = [...found.values()];
  if (all.some(({ same }) => same === runs.length)) return undefined;
  const [best] = all.filter(({ same, unclear, values }) => same + unclear === runs.length || (same * 2 >= runs.length && countDistinct(values, [arg]) > 1))
    .sort((a, b) => b.same + b.unclear - a.same - a.unclear || b.same - a.same);
  return best;
}

/** An argument of the action that has the right value in every run, if only it weren't written in another form in some. */
function writtenAnotherWay(runs: NormalizedTrace[], choices: Choices): PartialMatch | undefined {
  const privacy = new ScanPrivacySession();
  const tools = choices.tool ? [choices.tool] : [...new Set(runs[0]!.steps.filter(s => s.agentScopeId === "root").map(s => s.canonicalToolKey))]
    .filter(tool => !onlyReads(tool, runs));
  for (const tool of tools) {
    const calls = actionCalls(runs, tool);
    for (const arg of calls ? argumentPaths(calls[0]!, privacy) : []) {
      const match = choices.arg && arg !== choices.arg ? undefined : partialMatch(tool, arg, calls!, runs, privacy);
      if (match && match.same + match.unclear === runs.length && !match.source.startsWith("the run's input") &&
          countDistinct(calls!.map(call => extractStepArgValue(call, arg)), [arg]) > 1) return match;
    }
  }
  return undefined;
}

const NOTHING_SENT = "nothing that the action sends comes from a lookup";

/** One word such as "billing" or "in_progress", as a category, a status or a queue has. */
export const isPlainWord = (value: unknown): boolean => typeof value === "string" && /^[\p{L}_-]{1,32}$/u.test(value.trim());

/** Letters and digits with - _ : / or #, so not a price, a file name, an address or a time span such as 72h. */
const looksLikeId = (value: unknown): boolean => isTextId(value, false) && /^[\p{L}\p{N}_:/#-]+$/u.test(String(value)) && !/^\d+\p{L}{1,3}\d*$/u.test(String(value));

/**
 * The action sends an ID that nothing earlier shows, and all that a lookup returned is a word such as "billing". A rule
 * about that word would look like a check of the right record and pass on any other. Only a person can want that rule.
 */
function refuseWordForId(contract: WorkflowContract, outcome: OutcomeRule, runs: NormalizedTrace[], choices: Choices): void {
  const { canonicalToolKey: tool, requiredArgPath } = outcome;
  const { writePreconditions, stepReplies = [] } = contract.hardInvariants;
  const calls = actionCalls(runs, tool);
  const rule = writePreconditions.find(p => p.writeTool === tool && p.correlatedArgPath === requiredArgPath);
  if (choices.arg || !calls || !rule || namesRecord(rule) || !calls.every(call => isPlainWord(extractStepArgValue(call, requiredArgPath)))) return;
  const checked = new Set([...writePreconditions.filter(p => p.writeTool === tool).map(p => p.correlatedArgPath), ...stepReplies.flatMap(({ sends = [] }) => sends.map(({ argPath }) => argPath))]);
  const leaf = requiredArgPath.split(".").at(-1)!;
  const subject = subjectWords(tool, calls[0]!.mcpServer);
  const namesTarget = /^name$/i.test(leaf) || [...subjectWords(leaf)].some(word => subject.has(word));
  const lost = argumentPaths(calls[0]!, new ScanPrivacySession()).find(arg => {
    const values = calls.map(call => extractStepArgValue(call, arg));
    // archive_repo({"name": "api", "change": "CHG-12"}) acts on the repo, so its name is no category.
    if (namesTarget && !isIdField(arg)) return false;
    return !checked.has(arg) && !RANDOM_KEY_RE.test(arg) && !TIMESTAMP_RE.test(arg) && values.every(isCorrelatableScalar) && countDistinct(values, [arg]) > 1 &&
      (isIdField(arg) || (new Set(values).size === values.length && values.every(looksLikeId)));
  });
  if (lost === undefined) return;
  const found = explainNoMatch(runs, { ...choices, tool, arg: lost });
  // Without a trace of the ID, that text says that nothing at all matched, which isn't so here: the word did.
  const reason = found?.advice?.finding === NOTHING_SENT ? undefined : found;
  throw new ReviewError(
    "habaki found no source for an ID that the action sends. What it could match is only a word, such as a category, so a run that acts on the wrong record would pass. " +
      `${reason ? `About the ID: ${reason.message}` : "The ID isn't in the same field of an earlier reply in every run."} If that word is what you want to check, name its argument with --required-arg.`,
    "id_not_matched").withAdvice("the action's ID can't be matched, only a word such as a category",
    reason?.advice?.action ?? "Have a lookup return the ID under the same field name in every run, for example ticket_id. Then record the runs again.");
}

const ONE_RULE_EACH = "Tag each run with its job and make one rule for each job with --selector-tag.";

/** One call says "create" and another "update", and they don't send the same fields. */
const doesSeveralJobs = (calls: NormalizedStep[]): boolean => {
  const sent = calls.map(call => argumentPaths(call, new ScanPrivacySession()));
  return new Set(sent.map(args => [...args].sort().join("\n"))).size > 1 &&
    sent[0]!.some(arg => JOB_RE.test(arg) && new Set(calls.map(call => extractStepArgValue(call, arg))).size > 1 && calls.every(call => isPlainWord(extractStepArgValue(call, arg))));
};

/** An argument that says which of several jobs a tool should do. */
const JOB_RE = /(?:^|[._])(?:action|operation|op|mode|method|command|verb)$/i;

/** Random on purpose, so a value that nothing in the run shows is right. */
const RANDOM_KEY_RE = /idempot|nonce|dedup|uuid|(?:^|[._])(?:client|request|trace|correlation|transaction)_?(?:token|id)$/i;
const TIMESTAMP_RE = /(?:^|[._])(?:timestamp|time|\w*_at)$/i;

/**
 * Arguments that a reader may think are checked, because they are IDs or amounts or because every good run copied them.
 * Covers the action and the tools that prepare it. Text that the agent writes itself is left to the line about other
 * fields.
 */
function describeUncheckedArguments(contract: WorkflowContract, recorded: NormalizedTrace[], held: NormalizedTrace[]): string[] {
  const runs = recorded.map(plainLists);
  const everyRun = [...runs, ...held.map(plainLists)];
  const partial: string[] = [];
  const { outcome, writePreconditions, preparingSteps: steps = [] } = contract.hardInvariants;
  const action = outcome!.canonicalToolKey;
  const privacy = new ScanPrivacySession();
  type Unchecked = Record<"noSource" | "workedOut" | "differs" | "constant" | "fixable" | "unheld" | "inList" | "chosen" | "byChance", string[]>;
  const inListByChance = (tool: string, arg: string): boolean => !isIdField(arg) &&
    [...new Set(everyRun.flatMap(run => run.steps.map(step => step.canonicalToolKey)))].filter(read => read !== tool).some(read => {
      const copies = copiesOf(everyRun, tool, read);
      return listPathsOf(copies, arg).some(path => mayBeChance(copies, arg, path));
    });
  const uncheckedIn = (tool: string, calls: NormalizedStep[]): Unchecked => {
    const checked = new Set([
      ...writePreconditions.filter(p => p.writeTool === tool).map(p => p.correlatedArgPath),
      ...steps.filter(step => step.tool === tool).flatMap(step => step.inputArguments.map(({ argPath }) => argPath)),
      ...(tool === action ? (contract.hardInvariants.stepReplies ?? []).flatMap(({ sends = [] }) => sends.map(({ argPath }) => argPath)) : []),
      ...(tool === action ? [outcome!.requiredArgPath, ...(outcome!.fixedArguments ?? []).map(({ argPath }) => argPath)] : []),
    ]);
    const everyCall = actionCalls(everyRun, tool);
    const found: Unchecked = { noSource: [], workedOut: [], differs: [], constant: [], fixable: [], chosen: [], byChance: [], unheld: tool === action ? listArguments(everyCall ?? [], privacy, "same").filter(arg => !checked.has(arg)) : [], inList: listArguments(calls, privacy) };
    for (const arg of argumentPaths(calls[0]!, privacy)) {
      if (checked.has(arg)) continue;
      const values = calls.map(call => extractStepArgValue(call, arg));
      const held = tool === action ? fixedValue(everyRun, outcome!, arg) : undefined;
      // A trial is "can't tell" anyway, so a dry_run that is always off doesn't need the flag.
      if (held && "value" in held) { if (!isTrialField(arg) || isOn(held.value)) found.fixable.push(arg); continue; }
      if (held?.isSame && typeof values[0] === "boolean") found.unheld.push(arg);
      if (!values.every(isCorrelatableScalar)) continue;
      const varies = new Set(values.map(String)).size > 1;
      const copied = inputPathOf(values, arg, runs, privacy) !== undefined || runs.every((run, i) => anyLeaf(run.rootInput, leaf => isSameValue(leaf, values[i], [arg]))) || runs.every((run, i) =>
        precedingGoodReads(calls[i]!, run.steps.filter(s => s.agentScopeId === "root" && s.canonicalToolKey !== tool)).some(read => holdsValue(read.output, values[i])));
      const isNumber = values.every(value => String(value).trim() !== "" && Number.isFinite(Number(value)));
      // In a sentence of the input, "from acc_1 to acc_9" names two records as well as a field called from_id would.
      const inSentence = values.every((value, i) => !/\s/.test(String(value).trim()) && /\p{N}/u.test(String(value)) && holdsValue(runs[i]!.rootInput, value));
      const some = varies && everyCall ? partialMatch(tool, arg, everyCall, everyRun, privacy) : undefined;
      if (some) partial.push(describePartialMatch(tool, arg, some, everyRun.length));
      else if (varies && inListByChance(tool, arg)) found.byChance.push(arg);
      else if (copied) found[varies ? "differs" : "constant"].push(arg);
      else if (!varies) { if (held?.isSame) found.unheld.push(arg); }
      else if (RANDOM_KEY_RE.test(arg)) continue;
      else if (isIdField(arg) || (inSentence && !isNumber)) found.noSource.push(arg);
      else if (isNumber && !TIMESTAMP_RE.test(arg)) found.workedOut.push(arg);
      else if (values.every(isPlainWord)) found.chosen.push(arg);
    }
    return found;
  };
  const preparers = findPreparers(action, runs);
  const actions = actionCalls(runs, action);
  const lists = [
    ...(actions ? [{ tool: action, ...uncheckedIn(action, actions) }] : []),
    ...preparers.flatMap(({ tool, role, calls }) => role !== "unclear" ? [{ tool, ...uncheckedIn(tool, calls.map(found => found[0]!)) }] : []),
  ];
  // One entry can be a list itself, and then its commas stay.
  const and = (items: string[]) => items.length < 2 ? items.join("") : items.join(", ").replace(/, ([^,]*)$/, " and $1");
  /** `"amount" in create_invoice`, or `"amount" in create_invoice and "channel" in send_invoice`. */
  const all = (kind: keyof Unchecked) => {
    const parts = lists.filter(list => list[kind].length);
    const count = parts.reduce((sum, list) => sum + list[kind].length, 0);
    return count ? { names: and(parts.map(list => `${and(list[kind].map(name => `"${name}"`))} in ${list.tool}`)), it: count === 1 ? "it" : "them", one: count === 1 } : undefined;
  };
  const [noSource, workedOut, differs, constant, fixable, unheld, inList, chosen, byChance] = [all("noSource"), all("workedOut"), all("differs"), all("constant"), all("fixable"), all("unheld"), all("inList"), all("chosen"), all("byChance")];
  const fixedNames = lists.flatMap(list => list.fixable);
  const jobs = lists.filter(list => list.tool === action).flatMap(list => [...list.fixable, ...list.unheld, ...list.constant]).filter(arg => JOB_RE.test(arg));
  const unclear = preparers.filter(({ role }) => role === "unclear");
  const unusable = actions ? unusableNames(actions, privacy) : 0;
  return [
    ...partial,
    ...(noSource ? [`A wrong ${noSource.names}: no lookup returned ${noSource.it} and no field of the run's input holds ${noSource.it}, so any value passes. ` +
      `To check ${noSource.one ? "it, add it" : "them, add them"} to the input ${noSource.one ? "as a field of its own" : "as fields of their own"}, or have a lookup return ${noSource.it}, and learn the rule again.`] : []),
    ...(workedOut ? [`A wrong ${workedOut.names}: the good runs don't show the same number anywhere before, so any value passes.`] : []),
    ...(chosen ? [`A wrong ${chosen.names}: the agent picked the word${chosen.one ? "" : "s"} itself, and nothing earlier in the good runs shows ${chosen.it}, so any value passes.`] : []),
    ...(byChance ? [`A wrong ${byChance.names}: every good run sent something that was in a lookup's list, but the lists of other runs had it too, so that may be chance, and any value passes. ` +
      `If ${byChance.one ? "it has" : "they have"} to be in the list, name ${byChance.one ? "it" : "one of them"} with --required-arg.`] : []),
    ...(differs ? [`A wrong ${differs.names}: every good run copied ${differs.it} from the run's input or an earlier reply, but a correct run may differ there, so any value passes.`] : []),
    ...(fixable ? [`Another ${fixable.names}: every good run sent the same one, so any value passes. If no other can be right, add --fixed-arg ${fixedNames.join(",")}. ` +
      "The rule then holds the value. If it should follow the input or a lookup, add good runs where it differs."] : []),
    ...(unheld ? [`Another ${unheld.names}: every good run sent the same one, so any value passes. A rule can't hold ${unheld.it}, because it takes only true, false, a short number or one word that isn't private. Keep your own test for ${unheld.it}.`] : []),
    ...(unusable ? [`${unusable === 1 ? "One field" : `${unusable} fields`} of ${action} whose name habaki can't use, such as one with a hyphen or a space: any value passes.`] : []),
    ...(constant ? [`Another ${constant.names}: every good run sent the same one, so any value passes. To check it, add good runs where it differs.`] : []),
    ...(jobs.length ? [`Runs in which ${action} does another job: "${jobs[0]}" was the same in every good run. A run that sends another value there and leaves out "${outcome!.requiredArgPath}" fails, even if it was right. ` +
      "If the tool has several jobs, such as creating and updating, tag each run with its job and make one rule for each job with --selector-tag."] : []),
    ...(inList ? [`What is inside ${inList.names}: habaki doesn't compare the entries of a list, so a wrong amount or product there passes.`] : []),
    ...describeRepeatedPreparers(preparers, contract),
    ...(unclear.length ? [`What ${and(unclear.map(({ tool }) => tool))} was given: habaki can't tell from the name whether it makes a record or only reads, so a wrong customer or amount there passes. ` +
      'If it makes one, set "sideEffect": "mutating" for the tool in a policy file, pass it with --config and learn the rule again.'] : []),
  ];
}

/** Names an argument that isn't compared because the good runs don't agree, so that no field drops out in silence. */
function describePartialMatch(tool: string, arg: string, { source, same, unclear, forms }: PartialMatch, runs: number): string {
  if (same + unclear < runs) {
    return `A wrong "${arg}" in ${tool}: in ${same} of ${runs} good runs it is the value from ${source}, and in the others it isn't, so any value passes. ` +
      "If those others are wrong, remove them and learn the rule again.";
  }
  return `A wrong "${arg}" in ${tool}: in ${unclear} of ${runs} good runs it isn't written as in ${source}. One is ${forms!.first} and the other ${forms!.second}. ` +
    "habaki can't tell whether they mean the same, so any value passes. To check it, have every good run send it as it stands there, and learn the rule again.";
}

function describeRepeatedPreparers(preparers: Preparer[], contract: WorkflowContract): string[] {
  const action = contract.hardInvariants.outcome!.canonicalToolKey;
  const steps = contract.hardInvariants.preparingSteps ?? [];
  return preparers.flatMap(({ tool, role }) => {
    const step = steps.find(item => item.tool === tool);
    if (!step || step.once) return [];
    if (addsToOne(tool)) return [`A second ${tool}: it passes, whatever it adds, as long as one of them matches.`];
    const each = contract.hardInvariants.stepReplies?.find(reply => reply.tool === tool)?.each;
    return [`A second ${tool}: it passes${role === "makes" ? ", because a good run made two" : ""}. ${each ? `habaki reads the answer for each "${each}", but what the call was given is compared only for` : "Only"} the one whose result ${action} or another later step uses${each ? "" : " is checked"}.`];
  });
}

/** The tool that these runs gave the ID to before they acted on it, when the rule still goes by the list. */
function openedWith(
  { writeTool, correlatedArgPath, requiredReadTool }: WritePreconditionRule, runs: NormalizedTrace[], config: HabakiConfig,
): { tool: string; reads: boolean; unclear: boolean } | undefined {
  const openers = runs.map(run => {
    const steps = run.steps.filter(s => s.agentScopeId === "root");
    const at = steps.findIndex(s => s.canonicalToolKey === writeTool);
    const sent = at < 0 ? undefined : extractStepArgValue(steps[at]!, correlatedArgPath!);
    return new Map(steps.slice(0, Math.max(at, 0)).filter(s => s.canonicalToolKey !== requiredReadTool && repeatsRequest(s, sent))
      .map(s => [s.canonicalToolKey, holdsValue(s.output, sent)]));
  });
  const shared = [...openers[0]?.keys() ?? []].filter(tool => openers.every(tools => tools.has(tool)));
  const reader = shared.find(tool => mayBeLookup(tool, config));
  const tool = reader ?? shared[0];
  return tool === undefined ? undefined
    : { tool, reads: reader !== undefined, unclear: !reader && hasUnclearName(tool) && openers.every(tools => tools.get(tool)) };
}

/** Lookups from the good runs that neither the action nor another needed tool copies from. */
function optionalLookups(contract: WorkflowContract): string[] {
  const { outcome, writePreconditions } = contract.hardInvariants;
  const waits = contract.hardInvariants.waits ?? [];
  const needed = new Set([outcome!.canonicalToolKey, ...waits.filter(wait => wait.required).map(wait => wait.tool)]);
  for (let size = 0; size < needed.size;) {
    size = needed.size;
    for (const rule of writePreconditions) if (needed.has(rule.writeTool)) needed.add(rule.requiredReadTool);
  }
  // A wait after the action has a line of its own.
  return Object.values(contract.tools).filter(t => !needed.has(t.canonicalToolKey) && t.sideEffect !== "mutating" && !waits.some(wait => wait.tool === t.canonicalToolKey && !wait.beforeAction) &&
    (isLookupName(t.canonicalToolKey) || isStatusCheckName(t.canonicalToolKey) || (t.verified && t.sideEffect === "read_only"))).map(t => t.canonicalToolKey);
}

const ruleKey = (rule: WritePreconditionRule) =>
  [rule.writeTool, rule.requiredReadTool, rule.correlatedArgPath, rule.correlatedSourcePath].join("\0");

/**
 * Inference accepts a match that a few runs contradict. A known-good run that differs shows that the field may
 * differ, so only the lookup's place before the write stays. The reviewed rule is kept, and training then fails on it.
 */
function dropContradictedRules(
  file: BehavioralContractFile, training: NormalizedTrace[], reconciled: NormalizedTrace[], reviewed: WritePreconditionRule, config: HabakiConfig,
): string[] {
  const contract = file.contracts[0]!;
  const rules = contract.hardInvariants.writePreconditions;
  const dropped = new Map<WritePreconditionRule, number>();
  const problems = (writePreconditions: WritePreconditionRule[]) => checkTracesAgainstContract(training, {
    ...file, contracts: [{ ...contract, hardInvariants: { ...contract.hardInvariants, writePreconditions, consumerOutputPaths: [] } }],
  }, { config });
  const unclearIn = (found: ReturnType<typeof problems>) => found.outcomes?.reasons.outcome_value_unclear ?? 0;
  const unclearAnyway = unclearIn(problems([reviewed]));
  for (const rule of rules) {
    if (!rule.correlatedArgPath || !rule.correlatedSourcePath || ruleKey(rule) === ruleKey(reviewed)) continue;
    const both = problems([reviewed, rule]);
    const differing = both.violations
      .filter(v => v.kind === "write_precondition_uncorrelated" && v.canonicalToolKey === rule.writeTool &&
        String(v.metadata.mismatchedArgs ?? v.metadata.correlatedArgPath).split(", ").includes(rule.correlatedArgPath!));
    // The check can't tell about an argument that is absent. In a known-good run that means it is optional.
    const absent = reconciled.filter(t => t.steps.some(s =>
      s.agentScopeId === "root" && s.canonicalToolKey === rule.writeTool && s.input && s.hasIoPayload !== false && !s.ioTruncated &&
      extractStepArgValue(s, rule.correlatedArgPath!) == null)).length;
    const runs = absent + Math.max(0, unclearIn(both) - unclearAnyway) + (differing.length ? Number(differing[0]!.metadata.count ?? new Set(differing.map(v => v.traceRef)).size) : 0);
    if (runs) dropped.set(rule, runs);
  }
  const kept = rules.filter(rule => !dropped.has(rule));
  for (const { writeTool, requiredReadTool } of dropped.keys()) {
    if (!kept.some(r => r.writeTool === writeTool && r.requiredReadTool === requiredReadTool)) kept.push({ writeTool, requiredReadTool });
  }
  contract.hardInvariants.writePreconditions = kept;
  // An agent that looks up two users for one transfer is right, although only the last lookup is compared. Nothing
  // differs in those runs, and the preview lists the argument with the others that aren't compared.
  const fromEarlierCall = (rule: WritePreconditionRule) => reconciled.every(run => {
    const steps = run.steps.filter(s => s.agentScopeId === "root");
    const write = steps.find(s => s.canonicalToolKey === rule.writeTool)!;
    const sent = extractStepArgValue(write, rule.correlatedArgPath!);
    return sent != null && steps.slice(0, steps.indexOf(write)).some(s => s.canonicalToolKey === rule.requiredReadTool && isGoodRead(s) &&
      sourceValues(s.output, rule, sent).some(value => isSameValue(value, sent, [rule.correlatedArgPath, rule.correlatedSourcePath])));
  });
  return [...dropped].filter(([rule]) => !fromEarlierCall(rule)).map(([rule, runs]) =>
    `${rule.writeTool} "${rule.correlatedArgPath}" doesn't match ${rule.requiredReadTool} ${rule.correlatedSourcePath} in ${runs} of ${training.length} training runs`);
}

/** Replaces a value in every form that it may have. */
function replaceValue(data: unknown, from: unknown, to: unknown): unknown {
  if (Array.isArray(data)) return data.map(child => replaceValue(child, from, to));
  if (data && typeof data === "object") return Object.fromEntries(Object.entries(data).map(([key, child]) => [key, replaceValue(child, from, to)]));
  return compareValues(data, from).result === "different" ? data : to;
}

/** A held-back run teaches the rule nothing until it is one of the runs that habaki learns from. */
const LEARN_FROM_IT = "have habaki learn from it too: keep it in --file and pass other good runs with --holdout. Without --holdout, habaki holds back the newest runs in --file";

function verifyHint(label: string, reasons: Set<string>, hasSelectorTags: boolean, traces: NormalizedTrace[], contractUsesText: boolean, seenEarlier: boolean): string {
  if (reasons.has("outcome_read_unknown") && traces.some(t => t.steps.some(s => s.timingSource !== "span"))) {
    return " The export has the model's requests for tools but no record of when each tool ran, so habaki can't tell whether the lookup finished before the action. " +
      "Record a span around every tool call. docs/trace-export-cookbook.md shows how.";
  }
  if (reasons.has("outcome_read_unknown")) {
    return " If a run looks up several records at the same time, the trace can't show which was meant. If those runs are right, rerun with --allow-older-lookup, " +
      "which accepts any record that the run looked up.";
  }
  if (reasons.has("outcome_id_unseen") && seenEarlier) {
    return " Nothing earlier in that run shows the ID that the action got, so the agent may have made it up. If the run is wrong, remove it. If it is right, record the run's input, the model's messages and every reply in full.";
  }
  if (reasons.has("outcome_id_unseen")) {
    return " The lookup only repeated the ID that the agent gave it, and nothing in the run shows where that ID came from. If the run is wrong, remove it. " +
      `If it is right, record the run's input, the model's messages and every reply in full, or ${LEARN_FROM_IT}. habaki then stops looking for made-up IDs.`;
  }
  if (reasons.has("outcome_value_unclear")) {
    return ` In one of these runs, a value that the other runs copy is written in another form, such as a time without its time zone, and habaki can't tell whether it is the same value. ` +
      "Have the agent send it as the lookup or the run's input has it, or convert it in the tool's own code after the call is recorded. Then record that run again.";
  }
  if (reasons.has("outcome_step_refused")) {
    return " In at least one run an earlier step, such as an approval, replied with a no and the action still ran. If that was a mistake, take the run out. " +
      `If it is right, ${LEARN_FROM_IT}. The rule then stops checking that reply, in every run, and the preview says so.`;
  }
  if (reasons.has("outcome_argument_missing")) {
    return " In some of these runs the action gets no value where the others have the ID, or a list with several entries. habaki can check one value per call. " +
      "Leave those runs out, or name another argument that the lookup returns with --required-arg. " +
      "If the tool does two jobs, such as creating and updating, tag each run with its job and make one rule for each job with --selector-tag.";
  }
  if (reasons.has("outcome_missing") && !hasSelectorTags) {
    return " At least one run never took the action. If that was right, have your test tag every run with what should happen, and pass the tags with --selector-tag and --forbid-tag. If not, take the run out.";
  }
  if (reasons.has("outcome_failed") && contractUsesText) {
    return ` In at least one run the tool replied in other words. If that reply means it worked, ${LEARN_FROM_IT}. habaki then learns the wording from it too.`;
  }
  if (reasons.has("outcome_ack_unknown")) {
    return ` In at least one run the reply doesn't clearly say that the action worked: the field is missing, or there is an error, a failed status or a count of 0 beside it. If that run is right, ${LEARN_FROM_IT}. Otherwise take it out.`;
  }
  if (reasons.has("outcome_forbidden")) {
    return " A run whose tag says that it must not act did take the action. Fix the agent, or the tag if it is wrong.";
  }
  if (reasons.has("write_precondition_uncorrelated") && label === "Training") {
    return " In at least one of them the action sends something else than the lookup returned. If that run is wrong, take it out. If it is right, name another argument with --required-arg.";
  }
  if (reasons.has("write_precondition_uncorrelated")) {
    return " The action sends something else there than the lookup returned. In the runs that habaki learned from, the two were always the same. If the run is wrong, take it out. " +
      `If it is right, ${LEARN_FROM_IT}. The rule then stops checking that argument, in every run, and the preview names it.`;
  }
  if (reasons.has("unapproved_tool")) {
    return ` A run calls a tool that none of the runs has that habaki learned from. If that is fine, ${LEARN_FROM_IT}. ` +
      "To get a warning instead of a failure for every new tool, add --allow-new-tools. If the call is wrong, take the run out.";
  }
  if (reasons.has("trusted_arg_violation")) {
    return " An argument that your --config policy lists under trustedBindingArgs didn't come from the run's input. Fix the run or the policy.";
  }
  if (reasons.has("security_finding")) {
    return " The safety checks stopped a call. docs/troubleshooting.md lists what they stop and what you can accept.";
  }
  if (reasons.has("outcome_duplicate")) {
    return " In at least one run the action ran twice. If that was a mistake, take the run out. A habaki rule covers one action per run.";
  }
  if (reasons.has("outcome_failed")) {
    return " In at least one run the reply says that the action failed. Take that run out, or record it again after a fix.";
  }
  return "";
}

function verify(
  label: string,
  traces: NormalizedTrace[],
  expected: number,
  contract: BehavioralContractFile,
  config: HabakiConfig,
  hasSelectorTags: boolean,
) {
  // Match the CI default. Violations and uncertainty block. Performance and read-only drift warn.
  const checked = checkTracesAgainstContract(traces, contract, { config });
  if (!checked.passed || checked.outcomes?.succeeded !== expected || checked.outcomes.eligible !== expected) {
    const blocking = checked.warnings.filter(w => w.metadata.blocking || w.kind === "no_matching_traces");
    const reasons = new Set([...checked.violations, ...blocking].map(f => f.kind));
    if (reasons.has("outcome_read_older")) {
      const n = checked.outcomes?.reasons.outcome_read_older ?? 1;
      throw new ReviewError(
        `${label === "Training" ? "In" : `${label}: in`} ${n} of ${expected} good runs, the action used a record from an earlier lookup, not from the latest one, and the run's input doesn't show which was meant. Nothing saved. ` +
          "If those runs are right, rerun with --allow-older-lookup, which accepts any record that the run looked up. If they are wrong, replace them.",
        "older_lookup", [{ allowOlderLookup: true }],
      );
    }
    if (reasons.has("outcome_read_other")) {
      const n = checked.outcomes?.reasons.outcome_read_other ?? 1;
      throw new ReviewError(
        `${label === "Training" ? "In" : `${label}: in`} ${n} of ${expected} good runs, the run's input names the record of one lookup and the action used a record from another. Nothing saved. ` +
          "If those runs are right, add the record to act on to their input as a field of its own, or rerun with --allow-older-lookup, which accepts any record that the run looked up. If they are wrong, replace them.",
        "other_lookup", [{ allowOlderLookup: true }],
      );
    }
    const hint = verifyHint(label, reasons, hasSelectorTags, traces, contract.contracts.some(c => c.hardInvariants.outcome?.successText !== undefined), contract.contracts.some(c => c.hardInvariants.outcome?.idSeenEarlier));
    const failed = expected - (checked.outcomes?.succeeded ?? 0);
    const which = failed > 0 ? `${failed} of the ${expected}` : "all the";
    throw new ReviewError(`${label === "Training" ? `The rule doesn't fit ${which} good runs that habaki learned it from`
      : `The rule fits the good runs that habaki learned it from, but not ${expected === 1 ? "the run" : `${which} runs`} that it held back to test it on`} (${[...reasons].join(", ")}). Nothing saved.${hint}`, "verification_failed", [], [...reasons]);
  }
  return checked.warnings;
}

export type ReviewTraceInput = NormalizedTrace[] | RawTraceBundle[] | TraceRecorder;

function isTraceRecorderLike(value: unknown): value is TraceRecorder {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as TraceRecorder).toTraces === "function" &&
    typeof (value as TraceRecorder).case === "function"
  );
}

function isRawTraceBundle(value: unknown): value is RawTraceBundle {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    "observations" in value &&
    Array.isArray((value as Record<string, unknown>)["observations"])
  );
}

function normalizeReviewInput(
  input: ReviewTraceInput,
  config: HabakiConfig,
): NormalizedTrace[] {
  const items = isTraceRecorderLike(input) ? input.toTraces() : input;
  return items.map((item) =>
    isRawTraceBundle(item)
      ? normalizeTraceBundle(item, config, { strictEvaluation: true })
      : item,
  );
}

/**
 * Learns a contract from known-good runs, or throws `ReviewError` saying why it can't.
 *
 * Pass at least 3 training cases and 1 separate holdout case. Without a holdout the contract is only a
 * preview, because nothing independent has tested it. The review is printed with `console.log` unless you
 * pass your own `log`, such as `() => {}`.
 */
export function reviewWorkflow(
  trainInput: ReviewTraceInput,
  heldInput: ReviewTraceInput | undefined,
  config: HabakiConfig = emptyConfig(),
  choices: Choices = {},
  log: (line: string) => void = print,
): BehavioralContractFile {
  const train = normalizeReviewInput(trainInput, config);
  const held = heldInput === undefined ? undefined : normalizeReviewInput(heldInput, config);
  const lines: string[] = [];
  const flush = () => lines.forEach(line => log(line));
  try {
    const contract = reviewRuns(train, held, config, choices, line => { lines.push(line); });
    flush();
    return contract;
  } catch (error) {
    const explained = error instanceof ReviewError ? explainSkippedAction(error, train, held, config, choices) : error;
    // A rule learned from the runs that acted isn't on offer yet, so its preview would only confuse.
    if (!(explained instanceof ReviewError) || explained.code !== "skipped_action") flush();
    if (explained instanceof ReviewError) {
      explained.message += describeLooseCalls([...train, ...(held ?? [])]);
      if (!NOTHING_TO_COUNT.has(explained.code) && !choices.onlyOnce && !choices.idSeenEarlier) explained.onlyOnce = findOnlyOnce(train, held, config, choices);
    }
    throw explained;
  }
}

/**
 * A tracing setup that loses its context, for example in a thread, stores every call of a run as a trace of its own.
 * Then one call looks like a run that did nothing else. This only explains a refusal. It never leaves a run out.
 */
function describeLooseCalls(runs: NormalizedTrace[]): string {
  const single = runs.filter(({ steps }) => steps.length === 1 && !steps[0]!.parentSpanId);
  const loose = single.length;
  // Some formats never say what a call belongs to. A trace that has the name of its only call is a call by itself.
  if (!runs.some(({ steps }) => steps.some(step => step.parentSpanId)) && !single.some(({ name, steps }) => name === steps[0]!.rawToolName)) return "";
  if (!loose) return "";
  return ` ${loose} of the ${plural(runs.length, "run")} ${loose === 1 ? "is a single tool call" : "are single tool calls"} with nothing around ${loose === 1 ? "it" : "them"}. ` +
    "That happens when a tracing setup stores one run in pieces. docs/troubleshooting.md says what to do.";
}

/** The errors that a run without the action can cause. Any other error has its own, more exact advice. */
const MAY_BE_SKIPPED: ReadonlySet<ReviewCode> = new Set([
  "noop_cases", "mixed_workflows", "inconsistent_workflow", "divergent_cases", "repeated_write", "no_correlation", "no_earlier_read",
]);

/**
 * A normal suite has cases where the agent looks something up and rightly doesn't act. If the runs that did act teach a
 * rule by themselves, the others are the only problem, and this error says so. It never decides that they were right:
 * a run that skipped the action by mistake looks the same, so a person has to say which cases must not act.
 */
function explainSkippedAction(
  error: ReviewError, train: NormalizedTrace[], held: NormalizedTrace[] | undefined, config: HabakiConfig, choices: Choices,
): ReviewError {
  if (!MAY_BE_SKIPPED.has(error.code) && !(error.code === "verification_failed" && error.reasons.includes("outcome_missing"))) return error;
  const all = [...train, ...(held ?? [])];
  const expected = new Set(eligible(all, choices.selectorTags, choices.forbidTags));
  const runs = reconcileTrainingTraces(all, config).filter((_, i) => expected.has(all[i]!));
  const original = all.filter(trace => expected.has(trace));
  const calls = runs.map(run => run.steps.filter(s => s.agentScopeId === "root"));
  // A failed run is no evidence of what the agent should do.
  if (runs.some((run, i) => run.status !== "ok" || calls[i]!.some(s => s.isError || (s.httpStatus ?? 0) >= 400))) return error;

  const callers = new Map<string, number[]>();
  calls.forEach((steps, i) => {
    for (const tool of new Set(steps.map(s => s.canonicalToolKey))) callers.set(tool, [...(callers.get(tool) ?? []), i]);
  });
  let replyProblem: ReviewError | undefined;
  const teaches = (tool: string, acted: number[]) => {
    try {
      // The tags are left out here: they are what the person still has to choose.
      reviewRuns(acted.map(i => original[i]!), undefined, config, { ...choices, tool, selectorTags: undefined, forbidTags: undefined, forbidExcluded: undefined }, () => {});
      return true;
    } catch (e) {
      // A question about the reply or the ID comes next. It doesn't change which runs acted.
      if (!(e instanceof ReviewError)) return false;
      if (e.alternatives.some(a => a.tool ?? a.arg ?? a.successPath ?? a.allowOlderLookup)) return true;
      if (e.code.startsWith("ack_") || e.runs) replyProblem ??= e;
      return false;
    }
  };
  const [action] = [...callers]
    .filter(([tool, acted]) => acted.length >= 3 && acted.length < runs.length && (choices.tool ? tool === choices.tool : !isLookupName(tool)))
    .sort(([, a], [, b]) => b.length - a.length).slice(0, 5)
    .filter(([tool, acted]) => teaches(tool, acted));
  const actors = calls.filter(steps => steps.some(s => !isLookupName(s.canonicalToolKey) && s.policy.sideEffect !== "read_only")).length;
  if (!action && actors > 0 && actors < 3 && actors < runs.length) {
    return new ReviewError(
      `Only ${actors} of ${plural(runs.length, "run")} ${actors === 1 ? "calls" : "call"} a tool that doesn't read as a lookup. ` +
        "habaki learns from the runs that act, so it needs at least 4 of them: 3 to learn from and 1 to test the rule on. Keep the others, and tag them as runs that must not act.",
      "too_few_cases",
    );
  }
  // Tags wouldn't help while the reply of the action can't be judged, so say that first.
  if (!action) return replyProblem ?? error;

  const [tool, acted] = action;
  const idle = original.map((_, i) => i).filter(i => !acted.includes(i));
  const skipped: SkippedAction = {
    tool, acted: acted.length,
    sawError: idle.filter(i => calls[i]!.some(step => reportsError(step.output))).length,
    runs: idle.map(i => original[i]!.tags.map(t => t.trim()).find(t => /^case:./i.test(t)) ?? `trace ${original[i]!.traceId}`),
  };
  const chosen = Boolean(choices.selectorTags?.length || choices.forbidTags?.length);
  const labels = original.map(labelsOf);
  const splits = chosen ? [] : tagsThatSplit(acted.map(i => labels[i]!), idle.map(i => labels[i]!));
  const tooFew = acted.length < 4;
  // Tags can't be accepted yet when too few runs act, so asking about them would lead nowhere.
  const alternatives = tooFew ? [] : splits;
  const otherJob = !chosen && idle.every(i => calls[i]!.some(s => !isLookupName(s.canonicalToolKey) && s.policy.sideEffect !== "read_only" && !acted.some(j => calls[j]!.some(c => c.canonicalToolKey === s.canonicalToolKey))));
  const tagged = labels.some(tags => [...tags.keys()].some(tag => !labels.every(other => other.has(tag))));
  return new ReviewError(
    `${idle.length} of ${plural(runs.length, "run")}${chosen ? " that your tags say must act" : ""} never called the tool that the other ${acted.length} acted with${describeStopped(skipped)} ` +
      (chosen ? "Either a tag is wrong, or a run skipped the action by mistake."
        : splits.length
        ? "If they were right not to act, pass the tags that say so, and habaki checks both kinds of run."
        : tagged
          ? "The tags don't set all of them apart from the runs that acted, so a tag is missing or wrong, or a run skipped the action by mistake."
          : "If they were right not to act, have your test tag every run with what should happen, record the runs again, and pass the tags with --selector-tag and --forbid-tag.") +
      (chosen ? "" : " If one of them should have acted, that is a bug to fix first.") +
      (otherJob ? " If they do another job, put them in a file of their own and learn a rule for each job." : "") +
      (tooFew ? ` habaki also needs at least 4 runs that act, 3 to learn from and 1 to test the rule on, and this export has ${acted.length}.` : "") +
      " docs/tutorials/must-not-act.md shows how.",
    "skipped_action", alternatives, [], skipped,
  );
}

/** Ends the sentence that says how many runs didn't act. A run that stopped at an error needs a look before anyone calls it right. */
export function describeStopped({ sawError, runs }: SkippedAction): string {
  if (!sawError) return ", and nothing failed in them.";
  return `. In ${sawError === runs.length ? (sawError === 1 ? "it" : "each of them") : `${sawError} of them`}, a tool replied with an error, so check first that stopping was right.`;
}

type Labels = Map<string, string>;

/** Tags that could be saved in a rule, by their lower-case form. */
function labelsOf(trace: NormalizedTrace): Labels {
  const privacy = new ScanPrivacySession();
  return new Map(trace.tags.map(t => t.trim())
    .filter(t => t && !t.includes(",") && !/^case:/i.test(t) && privacy.sanitizeLabel(t, "scope") === t)
    .map(t => [t.toLowerCase(), t]));
}

/**
 * Tags that every run on one side has and no run on the other side has. Whichever side has none is still checked: runs
 * without the tag must act, or must never act. No choice leaves a run out of the check.
 */
function tagsThatSplit(acted: Labels[], idle: Labels[]): Array<Partial<Choices>> {
  const onlyOn = (these: Labels[], those: Labels[]) => {
    const others = new Set(those.flatMap(tags => [...tags.keys()]));
    return [...new Map(these.flatMap(tags => [...tags]))].filter(([key]) => !others.has(key));
  };
  const onAll = (these: Labels[], tags: Array<[string, string]>) => tags.filter(([key]) => these.every(run => run.has(key))).map(([, tag]) => tag);
  const act = onAll(acted, onlyOn(acted, idle));
  const idleTags = onlyOn(idle, acted);
  const dont = onAll(idle, idleTags);
  if (!act.length && !dont.length) {
    // One tag per reason, such as "draft" and "shipped".
    const needed: string[] = [];
    let left = idle;
    for (const [key, tag] of idleTags) {
      const rest = left.filter(run => !run.has(key));
      if (rest.length < left.length) needed.push(tag);
      left = rest;
    }
    return needed.length <= 5 && !left.length ? [{ forbidTags: needed }] : [];
  }
  if (!act.length) return dont.slice(0, 5).map(tag => ({ forbidTags: [tag] }));
  if (!dont.length) return act.slice(0, 5).map(tag => ({ selectorTags: [tag], forbidExcluded: true }));
  return act.flatMap(a => dont.map(d => ({ selectorTags: [a], forbidTags: [d] }))).slice(0, 5);
}

const FINDING_NOUNS: Partial<Record<EmpiricalSecurityFinding["kind"], string>> = {
  non_simple_shell: "a shell command that joins commands or uses a variable",
  private_ip_or_special_url: "an address that isn't a public website",
  path_traversal: "a path with ..",
  sensitive_path_access: "a path to credentials, keys or system files",
  disallowed_origin: "an address outside allowedOrigins",
  secret_or_pii_flow: "a secret or personal data passed from one tool to another",
  jq_env_or_file_access: "a jq program that can read files or the environment",
};

/** What was found, from closed sets only. No tool, address or command, so it may be printed anywhere. */
function describeFinding({ kind, metadata }: EmpiricalSecurityFinding): string {
  const accept = acceptedKindOf({ kind, metadata });
  if (accept === "localhost") return "an address on this computer (localhost)";
  if (accept === "private-network") return "a private network address";
  if (kind === "private_ip_or_special_url" && metadata.class === "cloud_metadata") return "the address of a cloud metadata service";
  if (kind === "non_simple_shell" && !accept) return "a shell call without its command in the recording";
  if (kind === "dangerous_shell") return describeDanger(metadata.risk);
  return FINDING_NOUNS[kind] ?? findingTitles[kind];
}

/** Saves what the person accepted with --accept-call, and counts the good runs that need it. */
function acceptCalls(contract: WorkflowContract, wanted: AcceptedCall[], runs: NormalizedTrace[], config: HabakiConfig): Array<{ call: AcceptedCall; runs: number }> {
  const calls = [...new Map(wanted.map(call => [`${call.kind} ${call.tool}`, call])).values()];
  if (calls.some(({ kind }) => !ACCEPTED_CALL_KINDS.includes(kind))) {
    throw new ReviewError(`Accept only these kinds of call: ${ACCEPTED_CALL_KINDS.join(", ")}.`);
  }
  if (calls.some(({ tool }) => !Object.hasOwn(contract.tools, tool))) {
    throw new ReviewError(
      "--accept-call names a tool that the training runs never call. Use the tool's name as the runs have it, or its alias from toolAliases in --config.",
    );
  }
  for (const { tool, kind } of calls) contract.tools[tool]!.acceptedCalls = [...new Set([...(contract.tools[tool]!.acceptedCalls ?? []), kind])].sort();
  const policy = withObservedPolicies(config, runs.flatMap(t => t.steps));
  const found = calls.length ? reconcileTrainingTraces(runs, config).map(run => runEmpiricalSecurityAudit([run], policy, new ScanPrivacySession())) : [];
  return calls.map(call => ({ call, runs: found.filter(list => list.some(f => f.canonicalToolKey === call.tool && acceptedKindOf(f) === call.kind)).length }));
}

/**
 * A good run with a call that the safety checks stop would fail every check, so there is no rule to save. This says
 * what was found, where, and which flag accepts it. It looks at all runs at once, or each fix would reveal the next.
 */
function refuseFlaggedCalls(
  contract: WorkflowContract, train: NormalizedTrace[], held: NormalizedTrace[], runs: NormalizedTrace[], config: HabakiConfig, choices: Choices,
): void {
  const policy = withObservedPolicies(config, runs.flatMap(t => t.steps));
  const found = new Map<string, FlaggedCall>();
  reconcileTrainingTraces(runs, config).forEach((run, i) => {
    const audit = (trace: NormalizedTrace) => runEmpiricalSecurityAudit([trace], policy, new ScanPrivacySession())
      .filter(f => f.severity === "high" && f.kind !== "retry_after_error_unverified" && !isAcceptedCall(f, contract.tools));
    const seen = new Set<string>();
    for (const finding of audit(run)) {
      const key = [finding.canonicalToolKey, finding.kind, describeFinding(finding)].join("\0");
      if (seen.has(key)) continue;
      seen.add(key);
      const known = found.get(key);
      if (known) { known.runs++; continue; }
      const same = (f: EmpiricalSecurityFinding) => [f.canonicalToolKey, f.kind, describeFinding(f)].join("\0") === key;
      const at = run.steps.findIndex((_, n) => audit({ ...run, steps: run.steps.slice(0, n + 1) }).some(same));
      const where = (list: NormalizedTrace[]) => list.findIndex(t => t.traceId === runs[i]!.traceId);
      const inTrain = where(train);
      found.set(key, {
        tool: finding.canonicalToolKey, finding, kind: acceptedKindOf(finding), runs: 1,
        first: { file: inTrain >= 0 ? "--file" : "--holdout", run: (inTrain >= 0 ? inTrain : where(held)) + 1, call: Math.max(at, 0) + 1 },
      });
    }
  });
  if (!found.size) return;
  const flagged = [...found.values()].sort((a, b) => Number(!!a.kind) - Number(!!b.kind) || b.runs - a.runs);
  const stuck = flagged.filter(f => !f.kind);
  const kinds = [...new Set(flagged.flatMap(f => f.kind ?? []))];
  const list = flagged.slice(0, 4).map(f => `${describeFinding(f.finding)} in ${f.runs} of ${runs.length} runs (first: run ${f.first.run}, call ${f.first.call})`);
  const origins = stuck.some(f => f.finding.kind === "disallowed_origin");
  throw new ReviewError(
    `The safety checks stop a call in the good runs (security_finding): ${list.join("; ")}${flagged.length > 4 ? `; and ${flagged.length - 4} more` : ""}. ` +
      "Every check would fail on it, so nothing was saved. " +
      (stuck.length
        ? `${stuck.length === flagged.length ? "That" : `The first${stuck.length === 1 ? "" : ` ${stuck.length}`}`} can't be accepted. Fix the agent, or leave those runs out.${origins ? " For an address of your own, add it to allowedOrigins for the tool in your --config policy." : ""}`
        : `If the ${flagged.length === 1 ? "call is" : "calls are"} right for this agent, accept ${flagged.length === 1 ? "it" : "them"} for that tool with ${kinds.map(kind => `--accept-call TOOL=${kind}`).join(" and ")}.`) +
      " docs/troubleshooting.md says what is stopped and why.",
    "flagged_call",
    stuck.length ? [] : [{ acceptCalls: [...(choices.acceptCalls ?? []), ...flagged.map(f => ({ tool: f.tool, kind: f.kind! }))]
      .filter((call, i, all) => all.findIndex(c => c.tool === call.tool && c.kind === call.kind) === i) }],
    ["security_finding"], undefined, undefined, flagged,
  );
}

/** The same without the tool, for the fit check. */
export const describePlaces = (flagged: FlaggedCall[]): string =>
  flagged.map(({ finding, first }) => `${describeFinding(finding)} (first: run ${first.run}, call ${first.call})`).join("; ");

/** Names the tool behind each stopped call, for a terminal. */
export function describeFlagged(flagged: FlaggedCall[]): string[] {
  return flagged.map(({ tool, finding, kind, runs, first }) =>
    `${tool}: ${describeFinding(finding)} in ${plural(runs, "run")}, first in run ${first.run} of ${first.file}, call ${first.call}. ${kind ? `Accept with --accept-call ${tool}=${kind}` : "Can't be accepted"}`);
}

/** The review itself. Errors from here don't yet say whether runs without the action are the only problem. */
/** What a recording that keeps only the start of long texts can look like. */
const MAY_BE_CUT: ReadonlySet<ReviewCode> = new Set(["overlapping_cases", "evidence_missing", "id_not_matched", "no_correlation", "root_input_only", "root_input_and_read", "list_selection", "mixed_workflows", "inconsistent_workflow"]);

/** If the recording was cut short, says that first. The other reason may only be what the cut left behind. */
function orCutTexts<T>(runs: NormalizedTrace[], run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (!(error instanceof ReviewError) || !MAY_BE_CUT.has(error.code)) throw error;
    const cut = findCutTexts(runs);
    if (!cut) throw error;
    throw new ReviewError(`${describeCutTexts(cut)}${error.code === "evidence_missing" ? "" : ` With the texts as they are, habaki stops at this: ${error.message}`}`, "evidence_missing")
      .withAdvice("the recording has long texts that were cut short", "Turn off the length limit or the preview mode in your tracing setup, then record the runs again.");
  }
}

/** Refusals that the plain rule can't get around, or that ask a question that comes first. */
const NOTHING_TO_COUNT: ReadonlySet<ReviewCode> = new Set([
  "unclassified", "no_training_cases", "no_holdout_cases", "too_few_cases", "selector_mismatch", "skipped_action", "ambiguous_target", "flagged_call", "older_lookup", "other_lookup",
]);

/** Whether a command with these choices has to say --check-lookup. The flags for the ID and the reply already ask for that rule. */
export const needsLookupFlag = (choices: Choices): boolean => !choices.onlyOnce && !choices.idSeenEarlier && !choices.arg && choices.successPath === undefined && choices.successEquals === undefined &&
  choices.successText === undefined && choices.refusedPath === undefined && !choices.fixedArgs?.length && !choices.allowOlderLookup && !choices.allowNewTools && !choices.acceptCalls?.length;

/** The action of the plain rule that these runs could give, for a person who asked for more than they show. */
function findOnlyOnce(train: NormalizedTrace[], held: NormalizedTrace[] | undefined, config: HabakiConfig, choices: Choices): string | undefined {
  const { selectorTags, forbidTags, forbidExcluded, tool, strict } = choices;
  try {
    return reviewRuns(train, held, config, { selectorTags, forbidTags, forbidExcluded, tool, strict, onlyOnce: true }, () => {})
      .contracts[0]!.hardInvariants.outcome!.canonicalToolKey;
  } catch {
    return undefined;
  }
}

function noToolCalls(runs: NormalizedTrace[]): ReviewError {
  const modelCalls = runs.reduce((sum, t) => sum + t.totals.llmTurns, 0);
  return new ReviewError(
    `These runs have no tool calls${modelCalls ? `, only ${plural(modelCalls, "call")} to a model` : ""}. habaki checks what an agent does with its tools. ` +
      "If your agent uses tools, export their calls too, with inputs and replies. " +
      "docs/support-matrix.md lists the frameworks and formats that were tested.",
    "no_tool_calls",
  );
}

/** The more exact reasons why the plain rule finds no action, for the refusal below. */
function whyNoneRunsOnce(runs: NormalizedTrace[], tool: string | undefined): ReviewError | undefined {
  if (runs.every(run => !run.steps.length)) return noToolCalls(runs);
  const isCalled = (name: string, inRoot: boolean) => runs.some(run => run.steps.some(s => s.canonicalToolKey === name && (s.agentScopeId === "root") === inRoot));
  if (tool && !isCalled(tool, true)) {
    return isCalled(tool, false) ? new ReviewError(ONLY_IN_SUBAGENT, "subagent_only") : new ReviewError(TOOL_UNKNOWN, "required_tool_unknown", [{ tool: undefined }]);
  }
  const root = runs.map(run => run.steps.filter(s => s.agentScopeId === "root").map(s => s.canonicalToolKey));
  if (root.every(calls => !calls.length)) return new ReviewError(ONLY_SUBAGENTS, "subagent_only");
  const inEvery = root[0]!.filter(name => root.every(calls => calls.includes(name)));
  if (!tool && inEvery.some(name => name.startsWith("redacted_tool_"))) return new ReviewError(PRIVATE_TOOL_NAME, "tool_name_redacted");
  if ((tool ? [tool] : inEvery.filter(name => !onlyReads(name, runs))).some(name => callsRepeat(runs, name))) return new ReviewError(REPEATED_WRITE, "repeated_write");
  return !tool && root.flat().every(name => onlyReads(name, runs)) ? new ReviewError(ONLY_LOOKUPS, "only_lookups") : undefined;
}

/** The tool that runs once in every good run. It is a person's choice if there are several. */
function pickOnlyOnce(runs: NormalizedTrace[], config: HabakiConfig, choices: Choices): string {
  const privacy = new ScanPrivacySession();
  const once = [...new Set(runs[0]!.steps.filter(s => s.agentScopeId === "root").map(s => s.canonicalToolKey))]
    .filter(tool => !tool.startsWith("redacted_tool_") && privacy.sanitizeLabel(tool, "tool") === tool && actionCalls(runs, tool) &&
      (choices.tool ? tool === choices.tool : !onlyReads(tool, runs) && resolveToolPolicy(tool, config).sideEffect !== "read_only"));
  if (once.length === 1) return once[0]!;
  if (once.length) {
    const tools = once.sort((a, b) => ROLES.indexOf(roleOf(a, runs)) - ROLES.indexOf(roleOf(b, runs)));
    throw new ReviewError(`${tools.length} tools run once in every good run. Rerun with --require-outcome and the name of the one that must happen.`, "ambiguous_target", tools.map(tool => ({ tool })));
  }
  throw whyNoneRunsOnce(runs, choices.tool) ?? new ReviewError(
    choices.tool ? "The tool in --require-outcome doesn't run exactly once in every good run, so habaki can't count it. Leave out the runs that are wrong, or tag the runs that must not act."
      : "No tool that acts runs exactly once in every good run, so habaki has nothing to count. If some runs are right not to act, tag them and pass --forbid-tag.",
    "inconsistent_workflow",
  );
}

/** Learns the rule that a person could write in five lines, and says what it doesn't check. */
function reviewOnlyOnce(
  train: NormalizedTrace[], held: NormalizedTrace[] | undefined, training: NormalizedTrace[], holdout: NormalizedTrace[],
  config: HabakiConfig, choices: Choices, log: (line: string) => void,
): BehavioralContractFile {
  const good = reconcileTrainingTraces(dropHarmlessFailures([...training, ...holdout], config, choices), config);
  const tool = pickOnlyOnce(good, config, choices);
  const runs = good.slice(0, training.length);
  const shown = choices.idSeenEarlier ? shownIds(good, tool, choices.arg, new ScanPrivacySession()) : [];
  if (choices.idSeenEarlier && !shown.length) {
    throw new ReviewError("The action sends no ID or address that every good run shows before it, so --id-seen-earlier has nothing to check. Leave it out.", "no_correlation");
  }
  // The extra step is only named if these runs allow it.
  const canSeeId = !choices.idSeenEarlier && shownIds(good, tool, undefined, new ScanPrivacySession()).length > 0;
  const id = shown.length ? pickArgument(shown, good, config).rule.correlatedArgPath : undefined;
  const retryKeyPath = choices.strict ? undefined : findRetryKey(good, tool);
  const contract = buildDirectContract(runs, config, { ...choices, allowNewTools: true }, undefined, OutcomeRuleSchema.parse({
    canonicalToolKey: tool, onlyOnce: true, ...(id ? { requiredArgPath: id, idSeenEarlier: true } : {}), ...(choices.strict ? {} : { ignoreClearRefusals: true, ...(retryKeyPath ? { retryKeyPath } : {}) }),
    ...(choices.forbidTags?.length ? { forbidTagsAny: [...choices.forbidTags] } : {}),
    ...(choices.forbidExcluded ? { forbidOnExcluded: true } : {}),
  }), [], good.slice(training.length));
  const { hardInvariants, tools } = contract.contracts[0]!;
  // One tool is all that it looks at. The safety checks look at every call, so they aren't part of this rule either.
  Object.assign(hardInvariants, { approvedTools: [tool], failOnRepeatLoops: false, failOnUnverifiedRetry: false, failOnHighSeveritySecurity: false });
  contract.contracts[0]!.tools = { [tool]: tools[tool]! };
  contract.contracts[0]!.softDrift.warnOnNewOptionalTools = false;
  const hasTags = Boolean(choices.selectorTags?.length);
  verify("Training", train, training.length, contract, config, hasTags);
  log([
    "",
    "habaki protect: Learned a plain rule from your known-good runs",
    "",
    "Proposed rule",
    `  1. Action         ${tool} runs exactly once.`,
    "  2. Reply          It shows no failure. An empty, cut or hidden reply is \"can't tell\", and that fails the check.",
    ...(id ? [`  3. ID seen        The "${id}" was somewhere earlier in the run, as in ${training.length}/${training.length} training runs. If it wasn't, the check fails.`] : []),
    `  Scope             ${choices.selectorTags ? `runs tagged ${choices.selectorTags.map(tag => `"${tag}"`).join(" or ")}` : "the whole suite (--all-traces)"}${choices.forbidExcluded ? ` · ${tool} never runs in the others`
      : choices.forbidTags?.length ? ` · ${tool} never runs in runs tagged ${choices.forbidTags.map(tag => `"${tag}"`).join(" or ")}` : ""}`,
    ...(choices.strict ? [] : ["  Doesn't count     A call that was clearly turned down, if the agent then sent another request. To count every call, add --strict."]),
    ...(retryKeyPath ? [
      `                    The same request sent again with the same "${retryKeyPath}" after an error or an unclear reply counts as one call.`,
      `                    Approve this only if the service does the work once for each key. If it doesn't, add --strict or take "retryKeyPath" out of contract.json.`,
    ] : []),
    "",
    "What this rule can't see",
    `  - ${tool} on the wrong record, or with a wrong amount or address${id ? `, if the run shows that "${id}" somewhere` : ""}.`,
    "  - A lookup that was skipped, or another tool that did harm. The safety checks, such as the one for dangerous commands, are off.",
    "  - A failure that the reply doesn't mention.",
    "",
    "Extra checks you can turn on",
    ...(canSeeId ? ["  --id-seen-earlier  An ID that nothing earlier in the run shows fails too. That finds a made-up ID."] : []),
    "  --check-lookup     The ID has to match an earlier lookup, and new tools and unsafe calls fail too. It finds more wrong IDs, but fits fewer agents and stops more runs that were right.",
    "",
    "Self-check",
  ].join("\n"));
  const example = dropHarmlessFailures(training, config, choices)[0]!;
  const named = reconcileTrainingTraces([example], config)[0]!.steps;
  const call = example.steps[named.findIndex(s => s.agentScopeId === "root" && s.canonicalToolKey === tool)]!;
  const probe = (steps: NormalizedStep[], reason: "outcome_missing" | "outcome_duplicate" | "outcome_failed" | "outcome_id_unseen", what: string) => {
    const found = checkTracesAgainstContract([{ ...example, steps }], contract, { config: withObservedPolicies(config, training.flatMap(t => t.steps)) });
    if (found.passed || found.outcomes?.reasons[reason] !== 1) throw new ReviewError(`A copy of a good run with a planted mistake didn't fail (${reason}). Nothing saved.`);
    log(`  ✓ ${what} caught (${reason})`);
  };
  probe(example.steps.filter(s => s !== call), "outcome_missing", `Left out ${tool}`);
  probe([...example.steps, { ...call, stepIndex: example.steps.length }], "outcome_duplicate", `Second ${tool}`);
  probe(example.steps.map(s => s === call ? { ...s, isError: true, output: { error: "synthetic" } } : s), "outcome_failed", `Failed ${tool}`);
  if (id) probe(example.steps.map(s => s === call ? withArgument(s, id, MADE_UP) : s), "outcome_id_unseen", `Made-up "${id}"`);
  if (held) {
    verify("Holdout", held, holdout.length, contract, config, hasTags);
    verify("Combined evaluation", [...train, ...held], training.length + holdout.length, contract, config, hasTags);
    log(`  ✓ Holdout ${holdout.length}/${holdout.length} passed`);
  }
  return contract;
}

export function reviewRuns(
  train: NormalizedTrace[],
  held: NormalizedTrace[] | undefined,
  config: HabakiConfig,
  choices: Choices,
  log: (line: string) => void,
): BehavioralContractFile {
  if (!train.length) {
    throw new ReviewError(
      "--file has no runs in it. habaki needs at least 3 good runs there, in which the agent did the right thing. To see how it works first, run habaki protect --demo.",
      "no_training_cases",
    );
  }
  if (held && !held.length) {
    throw new ReviewError(
      "--holdout has no runs in it. Put at least 1 good run there that isn't in --file. habaki tests the rule on it.",
      "no_holdout_cases",
    );
  }
  let training = eligible(train, choices.selectorTags, choices.forbidTags);
  const holdout = eligible(held ?? [], choices.selectorTags, choices.forbidTags);
  if (training.length < 3 || (held && !holdout.length)) {
    if (choices.selectorTags) {
      throw new ReviewError(
        `--selector-tag fits ${training.length} of ${plural(train.length, "run")} in --file and ${holdout.length} of ${held?.length ?? 0} in --holdout. habaki needs at least 3 and 1. Check that your test gives the tag to every run that must act. To use all runs, leave --selector-tag out.`,
        "selector_mismatch",
      );
    }
    throw new ReviewError(
      `--file has ${plural(training.length, "run")} to learn from. habaki needs at least 3 good runs there, and 1 more in --holdout to test the rule on.`,
      "too_few_cases",
    );
  }
  const everyRun = [...train, ...(held ?? [])];
  orCutTexts(everyRun, () => assertIndependent(everyRun));
  training = dropRefusedWrites(training, config, choices);
  if (choices.onlyOnce || choices.idSeenEarlier) return reviewOnlyOnce(train, held, training, holdout, config, choices, log);
  const learnedFrom = dropHarmlessFailures(training, config, choices);
  const { outcome, read, source, rootInputPath, distinct, contract, contradicted } = orCutTexts(training, () => infer(learnedFrom, dropHarmlessFailures(dropRefusedWrites(holdout, config, choices), config, choices), config, choices));
  const hasSelectorTags = Boolean(choices.selectorTags?.length);
  const repeated = noteRepeatedValues(contract.contracts[0]!, reconcileTrainingTraces(training, config))
    .find(value => value.arg === outcome.requiredArgPath && value.read === read);
  const anyValue = Boolean(repeated && (repeated.unseenRuns || repeated.workedOut));
  const accepted = acceptCalls(contract.contracts[0]!, choices.acceptCalls ?? [], [...training, ...holdout], config);
  refuseFlaggedCalls(contract.contracts[0]!, train, held ?? [], [...training, ...holdout], config, choices);
  verify("Training", train, training.length, contract, config, hasSelectorTags);
  const { canonicalToolKey: tool, requiredArgPath: arg, forbidTagsAny, forbidOnExcluded } = outcome;
  const tools = Object.values(contract.contracts[0]!.tools);
  const formatTagList = (tags: string[]) =>
    tags.length <= 3 ? tags.map(t => `"${t}"`).join(" or ") : `any of ${tags.length} tags`;
  const scope = choices.selectorTags
    ? `runs tagged ${formatTagList(choices.selectorTags)}`
    : "the whole suite (--all-traces)";
  const excluded = train.length + (held?.length ?? 0) - training.length - holdout.length;
  const forbidSummary = forbidOnExcluded
    ? " · 0 writes on excluded cases"
    : forbidTagsAny?.length
      ? ` · 0 writes on ${formatTagList(forbidTagsAny)}`
      : "";
  const sourceSummary = source === undefined
    ? `root input ${rootInputPath} and to what ${read} was asked for`
    : contract.contracts[0]!.hardInvariants.writePreconditions.some(rule => rule.inText && rule.writeTool === tool && rule.correlatedArgPath === arg)
    ? `the text of earlier ${read} ${source}`
    : source.includes("[*]")
    ? `an element of earlier ${read} ${source}`
    : rootInputPath
      ? `earlier ${read} ${source} and root input ${rootInputPath}`
      : `earlier ${read} ${source}`;
  const others = describeOtherRules(contract.contracts[0]!, undefined, false);
  const steps = reconcileTrainingTraces(training, config).flatMap(t => t.steps);
  const waits = contract.contracts[0]!.hardInvariants.waits ?? [];
  const isLookup = (name: string) => steps.some(s => s.canonicalToolKey === name && (isLookupHere(s, contract.contracts[0]!) || mayWaitOn(s, contract.contracts[0]!)));
  const lookups = tools.map(t => t.canonicalToolKey).filter(isLookup);
  const asks = tools.map(t => t.canonicalToolKey).filter(name => !isLookup(name) && steps.some(s => s.canonicalToolKey === name && mayAskAgain(s, contract.contracts[0]!)));
  const unsure = [...new Set([...contract.contracts[0]!.hardInvariants.writePreconditions.map(p => p.requiredReadTool), ...repeatedTools(reconcileTrainingTraces(training, config))])]
    // The preview says elsewhere what a tool that prepares the action may do.
    .filter(name => name !== tool && !isLookup(name) && !preparingTools(contract.contracts[0]!).has(name) && contract.contracts[0]!.tools[name]?.sideEffect !== "mutating");
  const preparing = contract.contracts[0]!.hardInvariants.preparingSteps?.find(step => step.tool === read);
  const canDiffer = others.some(rule => rule.includes(" must equal ") || rule.includes(" must be one of ") || rule.includes(" must reply "));
  log([
    "",
    "habaki protect: Learned an offline regression test from your known-good runs",
    "",
    "Proposed rule",
    preparing
      ? `  1. Run first      ${read} (${source})${preparing.once ? `. It makes what ${tool} uses, so a second one fails.` : ""}`
      : source === undefined ? `  1. Look up first  ${read}, asked for the same "${arg}". Its reply leaves the "${arg}" out, so habaki goes by the run's input.`
      : `  1. Look up first  ${read} (${source}${rootInputPath ? ` + root ${rootInputPath}` : ""})`,
    `  2. Action & reply Require exactly one ${tool} call with ${describeSuccess(outcome)}.`,
    ...(choices.tool ? [] : describeActionChoice(tool, contract.contracts[0]!, reconcileTrainingTraces(training, config))).map(line => `                    ${line}`),
    ...describeReplyLimits(outcome, training).map(line => `                    ${line}`),
    ...(outcome.refusedPath
      ? [`                    Calls that reply ${outcome.refusedPath} = ${JSON.stringify(outcome.refusedEquals ?? true)} were refused and don't count.`]
      : []),
    ...(outcome.ignoreClearRefusals
      ? ["                    A call doesn't count if its whole reply is an error that says what was wrong with the request, and the agent then sent another one.",
        `                    A timeout, a lost connection or an unclear error ${outcome.retryKeyPath ? "counts, unless the next line applies" : "always counts"}. To count every call, add --strict.`]
      : []),
    ...(outcome.retryKeyPath
      ? [`                    The same request sent again with the same "${outcome.retryKeyPath}" after an error or an unclear reply counts as one call.`,
        `                    Approve this only if the service does the work once for each key. If it doesn't, add --strict or take "retryKeyPath" out of contract.json.`]
      : []),
    ...(anyValue ? [
      `  3. Same value     Training · ${training.length}/${training.length} gave ${read} and ${tool} the same "${arg}" · ${plural(distinct, "distinct value")}`,
      repeated!.unseenRuns
        ? `                    A made-up "${arg}" passes. ${read} only repeats it, and ${repeated!.unseenRuns} of ${training.length} runs don't show where it came from.`
        : `                    A wrong "${arg}" passes if both get it. ${read} only repeats it, and an agent may work it out from other words.`,
    ] : [
      `  3. ID match       Training · ${training.length}/${training.length} matched "${arg}" to ${sourceSummary} · ${plural(distinct, "distinct value")}`,
      ...(repeated ? [`                    ${read} only repeats it, so it must also be in the run's input, the model's instructions or an earlier reply.`] : []),
    ]),
    ...(!outcome.allowOlderLookup ? [] : choices.allowOlderLookup
      ? [`                    Any record that the run looked up counts, not only the latest${rootInputPath ? "" : ", even if the run's input names another"} (--allow-older-lookup).`]
      : [`                    Some of these runs opened several records and didn't act on the last one, so any record that the run opened with ${read} counts.`]),
    ...(others.length ? [
      `  4. Also checked   ${others[0]}`,
      ...others.slice(1).map(rule => `                    ${rule}`),
      ...(canDiffer ? ["                    True in every training run. If a correct run can differ, add one to the training cases and learn again. habaki then stops checking what differs there."] : []),
    ] : []),
    ...(contradicted.length ? [
      `  Not checked       ${contradicted[0]}`,
      ...contradicted.slice(1).map(rule => `                    ${rule}`),
      "                    If those runs are wrong, remove them and learn again.",
    ] : []),
    `  Scope             ${scope}, including future zero-tool cases · ${excluded} excluded${forbidSummary}`,
    `  Allowed tools     ${choices.allowNewTools
      ? `Only warn on tools outside the ${tools.length} in training, including writes (--allow-new-tools)`
      : `${choices.strict ? "Allow only" : "Any of"} the ${plural(tools.length, "training tool")}`} · ${tools.filter(t => !t.verified).length} unverified · confirm the target is a write`,
    ...(choices.allowNewTools || choices.strict ? [] : [
      "                    A new tool only warns if its name says that it reads, or if it was used on another record that the agent had opened.",
      "                    Any other new tool fails the run, and so does one that deletes. To fail on every new tool, add --strict.",
      ...(isHardToUndo(tool, training[0]?.steps.find(s => s.canonicalToolKey === tool)?.mcpServer) ? [
        `  Suggested         --strict, because ${tool} may move money or be hard to undo. Then a run fails if it changes anything with a tool that the good runs never used.${outcome.retryKeyPath ? ` A second try with the same "${outcome.retryKeyPath}" then fails too.` : ""}`,
      ] : []),
    ]),
    `  Always fails on   ${choices.strict ? "The same call repeated more often than in training" : "The same call repeated more often than in training, if it isn't a lookup or runs more than 10 times"}, a retry after an error on a tool that isn't a lookup${asks.length ? " and doesn't only ask" : ""}, or a high-severity security finding`,
    ...(contract.contracts[0]!.hardInvariants.ignoreRefusalsBeside ? [
      "                    A call of another tool doesn't count if it was clearly turned down, the agent did something about it, and it then went through.",
    ] : []),
    ...accepted.map(({ call, runs }, i) => `  ${(i ? "" : "Accepted").padEnd(17)} ${describeAcceptedCalls([call])} (--accept-call ${call.tool}=${call.kind}) · ` +
      (runs ? `needed in ${runs} of ${training.length + holdout.length} runs` : "no good run needs it, so leave it out")),
    ...(accepted.length ? ["                    habaki doesn't judge what such a call does. Common destructive commands, credential files and cloud metadata still fail. Other dangerous commands, such as terraform destroy, don't."] : []),
    ...(lookups.length ? [
      `  Lookups           ${lookups.join(", ")} may run twice, and be tried again up to ${LOOKUP_RETRIES} times after an error`,
      ...(lookups.every(name => tools.some(t => t.canonicalToolKey === name && t.verified)) ? []
        : ["                    Before the action, the second reply has to be the same. After it, the reply may have changed."]),
      ...(contract.contracts[0]!.hardInvariants.acceptOtherLookups ? ["                    Another lookup counts too, if it opened the same record before the action. To require these ones, add --strict."] : []),
    ] : []),
    ...(asks.length ? [
      `  Asks again        ${asks.join(", ")} may be tried again up to ${LOOKUP_RETRIES} times after an error, because by ${asks.length === 1 ? "its name it only asks" : "their names they only ask"} for a yes`,
      "                    The answer still has to be a yes. If a second request does harm, mark the tool as mutating with --config.",
    ] : []),
    ...waits.filter(wait => isLookup(wait.tool)).map(({ tool: name, donePath, doneValues }, i) =>
      `  ${(i ? "" : "Waiting").padEnd(17)} ${name} may be asked as often as it takes, until it says ${describeDone({ donePath, doneValues })}`),
    ...(unsure.length ? [
      `  Not a lookup?     habaki can't tell whether ${unsure.join(", ")} only ${unsure.length === 1 ? "reads" : "read"}, so a repeat or a retry fails the run.`,
      '                    If so, add {"sideEffect": "read_only", "verified": true} for the tool in a policy file and pass it with --config.',
    ] : []),
    "",
    "Self-check",
  ].join("\n"));

  const example = learnedFrom[0]!;
  const omitted = { ...example, steps: example.steps.filter(s => s.canonicalToolKey !== tool) };
  // The omitted call may be the only trace of a native server's policy alias.
  const probeConfig = withObservedPolicies(config, training.flatMap(t => t.steps));
  const probe = checkTracesAgainstContract([omitted], contract, { config: probeConfig, strictWarnings: true });
  if (probe.passed || probe.outcomes?.reasons.outcome_missing !== 1) {
    throw new ReviewError("Synthetic omission did not trigger outcome_missing. Nothing saved.");
  }
  log("  ✓ Synthetic omission caught (outcome_missing)");

  // Prove the contract also catches wrong-ID and duplicate-write bugs on copies of the user's own runs.
  // Everything beside the value stays as it was, or the run would fail for another reason than the wrong ID.
  // A value that the example run looked up itself isn't a wrong ID from another run.
  const lookedUp = example.steps.filter(s => s.canonicalToolKey === read).flatMap(s => flattenObjectLeaves(s.output).map(leaf => leaf.value));
  const isInText = Boolean(contract.contracts[0]!.hardInvariants.writePreconditions.find(rule => rule.writeTool === tool && rule.requiredReadTool === read && rule.correlatedArgPath === arg)?.inText);
  const writeStep0 = example.steps.find(s => s.agentScopeId === "root" && s.canonicalToolKey === tool);
  if (writeStep0) {
    const otherWrite = learnedFrom.slice(1)
      .map(t => t.steps.find(s => s.agentScopeId === "root" && s.canonicalToolKey === tool))
      .find(w => w && !(isInText && lookedUp.some(text => holdsValue(text, extractStepArgValue(w, arg)))) && [extractStepArgValue(writeStep0, arg), ...lookedUp].every(value => compareValues(value, extractStepArgValue(w, arg), [arg, source]).result === "different"));
    if (otherWrite && writeStep0.input && otherWrite.input) {
      const otherVal = extractStepArgValue(otherWrite, arg);
      if (otherVal !== undefined) {
        const wrongIdTrace: NormalizedTrace = {
          ...example,
          steps: example.steps.map(s =>
            s === writeStep0 ? { ...s, input: setNestedArg(s.input as Record<string, unknown>, arg, otherVal) } : s,
          ),
        };
        const wrongProbe = checkTracesAgainstContract([wrongIdTrace], contract, { config: probeConfig });
        if (wrongProbe.passed || wrongProbe.outcomes?.reasons.write_precondition_uncorrelated !== 1) {
          throw new ReviewError(`Synthetic wrong-${arg} probe did not trigger write_precondition_uncorrelated. Nothing saved.`);
        }
        if (anyValue) {
          log(`  ✓ Different "${arg}" in ${read} and ${tool} caught (write_precondition_uncorrelated)`);
          log(`  ! Not caught: a ${repeated!.unseenRuns ? "made-up" : "wrong"} "${arg}", when both tools get the same one`);
        } else log(`  ✓ Wrong "${arg}" from another run caught (write_precondition_uncorrelated)`);
        const sent = extractStepArgValue(writeStep0, arg);
        if (repeated && !anyValue && sent !== undefined) {
          // The same mistake one call earlier: the lookup gets the wrong value too, and gives it back.
          const bothWrong = wrongIdTrace.steps.map(s => s.canonicalToolKey === read && repeatsRequest(s, sent)
            ? { ...s, input: replaceValue(s.input, sent, otherVal) as typeof s.input, output: replaceValue(s.output, sent, otherVal) } : s);
          const bothProbe = checkTracesAgainstContract([{ ...wrongIdTrace, steps: bothWrong }], contract, { config: probeConfig });
          if (bothProbe.outcomes?.reasons.outcome_id_unseen === 1) log(`  ✓ The same wrong "${arg}" in ${read} and ${tool} caught (outcome_id_unseen)`);
        }
      }
    }
    const dupTrace: NormalizedTrace = {
      ...example,
      steps: [...example.steps, { ...writeStep0, stepIndex: example.steps.length }],
    };
    const dupProbe = checkTracesAgainstContract([dupTrace], contract, { config: probeConfig });
    if (dupProbe.passed || dupProbe.outcomes?.reasons.outcome_duplicate !== 1) {
      throw new ReviewError(`Synthetic duplicate-${tool} probe did not trigger outcome_duplicate. Nothing saved.`);
    }
    log(`  ✓ Duplicate ${tool} call caught (outcome_duplicate)`);
  }

  if (!held) return contract;
  verify("Holdout", held, holdout.length, contract, config, hasSelectorTags);
  // Check the exact batch CI will see, since tool name reconciliation is batch-dependent.
  const drift = verify("Combined evaluation", [...train, ...held], training.length + holdout.length, contract, config, hasSelectorTags);
  log(`  ✓ Holdout ${holdout.length}/${holdout.length} passed`);
  if (drift.length) {
    log(`  ! Warnings that will not block CI · ${[...new Set(drift.map(w => w.kind))].join(", ")}`);
  }
  return contract;
}
