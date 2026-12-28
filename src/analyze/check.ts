import { plainReply, saysNothing } from "./plain-reply.js";
import { findingTitles } from "../emit/labels.js";
import {
  ANOTHER_VALUE, overlapFix,
  describeAlso, describeComparisonGap, describeNoMatch, describeOtherFailures, describeUncounted, describeReportHeadline, describeWait, ERROR_REPLY, errorReplyFix, groupSame, loopAdvice, markReadOnlyAdvice, plainCaseHeadline, plainExplanation, safeToRetryAdvice,
  describeLostCall, lostCallFix,
} from "../emit/plain-english.js";
import { writePrivateJson } from "../private-file.js";
import { ciLog, githubLogText, printable } from "../safe-text.js";
import { emptyConfig, resolveToolPolicy, withObservedPolicies, type HabakiConfig } from "../config.js";
import { parseTimestampNs } from "../ingest/normalizer.js";
import { asksForApproval, detectEmpiricalNativePrefixes, isLookupName, preparingRole, readsByName, normalizeObservedToolName, toolRole } from "../ingest/tool-names.js";
import { checkPreparingStep, hasPrepared, uncheckedMaker } from "./preparing-steps.js";
import { callsBehindIds, checkStepReplies, isLostReply, refusedBefore, STOPPED_AFTER_NO, unreadRefusal, wasTurnedDown } from "./step-replies.js";
import { BehavioralContractFileSchema, describeSuccess, isFromMany, isInputRule, preparingTools, SAFE_SUCCESS_STRING_RE, type InputRule, type WaitRule } from "../ir/contract.js";
import type {
  BehavioralContractFile,
  CheckCaseDetail,
  CheckCaseIdComparison,
  CheckCaseStepDetail,
  CheckReport,
  CheckViolation,
  CheckViolationKind,
  CheckWarning,
  ContractCheckSummary,
  OutcomeFailureReason,
  OutcomeResult,
  OutcomeRule,
  OutcomeSummary,
  OutcomeUnverifiedReason,
  WorkflowContract,
  WritePreconditionRule,
} from "../ir/contract.js";
import { classifyErrorText, type ErrorClass, type NormalizedStep, type NormalizedTrace } from "../ir/trace.js";
import type { EmpiricalSecurityFinding } from "../ir/workflow.js";
import { flattenObjectLeaves } from "./loops.js";
import { isRedacted, ScanPrivacySession } from "./redact.js";
import { explainCaseLabels, labelCases, type CaseLabelNotes } from "./case-names.js";
import { canonicalJson, collapseScopeRetries } from "./retries.js";
import { mixesItems, valuesInItem } from "./same-item.js";
import { parseSanitizedJsonPath } from "./json-path.js";
import { checkWait, failuresInARow, fixForRepeats, judgeRepeats, mayWaitOn, requestOf, type FoundWaitProblem, type RepeatFix } from "./waits.js";
import { runEmpiricalSecurityAudit } from "./security.js";
import { acceptedCallsOf, acceptedKindOf, describeAcceptedCalls, describeDanger, isAcceptedCall } from "./accepted-calls.js";
import type { SecurityFindingKind } from "../ir/workflow.js";
import { amountsOf, compareValues, isCurrency, isCurrencyName, isOtherCurrency, isSameValue, type Beside, type Comparison } from "./notation.js";
import { anyLeaf, hasExactly, holdsValue, isNameable, isSameThing, isTextId, mentions, showsValue, standsInText } from "./same-value.js";
import { isCodeField, isCountField, readCode } from "./reply-fields.js";
import { contradictedArgument, readFixed } from "./shown-arguments.js";
import { trialArguments, DOUBTS, ERROR_KEY_RE, isFailedWord, fieldSaysWorked, isFilled, readReply, receiptDoubt, replyDoubt } from "./reply.js";
import { quoteArg, quoted } from "../messages.js";
import { unexpectedWrites } from "../emit/unexpected-writes.js";
import { isHarmlessRepeat, judgeNewTool } from "./new-tools.js";
import { otherLookups } from "./other-lookups.js";
import { earlierTries, isRetryKey, retryKeyOf } from "./same-key.js";
import { correctedBeside, correctedCalls, isClearRefusal } from "./clear-refusals.js";

export interface CheckTracesOptions {
  config?: HabakiConfig;
  /** Treat every warning as blocking, including explicitly allowed uncertainty. */
  strictWarnings?: boolean;
  /** Keep uncertain outcomes advisory. Hard violations always block. */
  allowUnverified?: boolean;
  /** Additional explicitly authorized trusted argument values, matched without coercion. */
  allowedLiterals?: readonly (string | number | boolean)[];
  includeTraceIds?: boolean;
  /** RAM-only hook, once per eligible input index after merging overlapping rules. */
  onOutcome?: (traceIndex: number, result: OutcomeResult) => void;
  /** RAM-only hook, for every run in the scope of an outcome rule that has the action: the call, and the steps of its scope. */
  onAction?: (traceIndex: number, action: NormalizedStep, steps: NormalizedStep[], contract: WorkflowContract) => void;
  /** RAM-only hook, once per forbidden-branch input index evaluated against forbid rules. */
  onForbidden?: (traceIndex: number, violated: boolean) => void;
  /** RAM-only privacy-safe per-case breakdown for local visual inspection (--html). */
  onCaseDetail?: (detail: CheckCaseDetail) => void;
}

export function evaluateSanitizedJsonPath(
  root: unknown,
  jsonPath: string,
): { values: unknown[]; found: boolean; hitEmptyArray: boolean } {
  const segs = parseSanitizedJsonPath(jsonPath);
  if (segs.length === 0) {
    return {
      values: root !== undefined ? [root] : [],
      found: root !== undefined,
      hitEmptyArray: false,
    };
  }

  let frontier: unknown[] = [root];
  let hitEmptyArray = false;

  for (const seg of segs) {
    const next: unknown[] = [];
    for (const cur of frontier) {
      if (cur === null || cur === undefined) continue;
      if (seg.kind === "wildcard") {
        if (Array.isArray(cur)) {
          if (cur.length === 0) {
            hitEmptyArray = true;
          } else {
            next.push(...cur);
          }
        } else if (typeof cur === "object") {
          const vals = Object.values(cur as Record<string, unknown>);
          if (vals.length === 0) {
            hitEmptyArray = true;
          } else {
            next.push(...vals);
          }
        }
      } else if (seg.kind === "index") {
        if (Array.isArray(cur)) {
          if (cur.length === 0) {
            hitEmptyArray = true;
          } else if (seg.index >= 0 && seg.index < cur.length) {
            next.push(cur[seg.index]);
          }
        }
      } else {
        if (typeof cur === "object" && !Array.isArray(cur)) {
          const obj = cur as Record<string, unknown>;
          if (Object.hasOwn(obj, seg.name) && obj[seg.name] !== undefined) {
            next.push(obj[seg.name]);
          }
        }
      }
    }
    frontier = next;
    if (frontier.length === 0) break;
  }

  const values = frontier.filter((v) => v !== undefined);
  return {
    values,
    found: values.length > 0,
    hitEmptyArray,
  };
}

/** The currency that the data names beside the value at this path: in the same object, or in one around it. */
function currencyBeside(data: unknown, path: string, value: unknown): string | undefined {
  const segs = parseSanitizedJsonPath(path);
  const found = new Set<string | undefined>();
  const walk = (at: unknown, i: number, currency: string | undefined): void => {
    if (i === segs.length) {
      if (at === value) found.add(currency);
      return;
    }
    if (!at || typeof at !== "object") return;
    const seg = segs[i]!;
    const own = Array.isArray(at) ? undefined : Object.entries(at).find(([name, child]) => isCurrencyName(name) && isCurrency(child))?.[1] as string | undefined;
    const next = seg.kind === "wildcard" ? Object.values(at) : seg.kind === "index" ? [Array.isArray(at) ? at[seg.index] : undefined]
      : [Object.hasOwn(at, seg.name) ? (at as Record<string, unknown>)[seg.name] : undefined];
    for (const child of next) walk(child, i + 1, own ?? currency);
  };
  walk(data, 0, undefined);
  // The same amount twice in a list, in two currencies, says nothing.
  return found.size === 1 ? [...found][0] : undefined;
}

/** For a value at `path` in `data` and the argument of a call. */
const currenciesOf = (data: unknown, path: string, value: unknown, write: NormalizedStep, argPath: string): Beside => () => [
  currencyBeside(data, path, value),
  currencyBeside(write.cliInvocation?.allowlistedReadOnly ? write.cliInvocation.extractedArgs : withoutSingleLists(write.input), `$.${argPath}`, extractStepArgValue(write, argPath)),
];

/** Lists with one entry become that entry, so that `to: ["a@example.com"]` reads the same as `to: "a@example.com"`. */
export function withoutSingleLists(value: unknown): unknown {
  if (Array.isArray(value)) return value.length === 1 ? withoutSingleLists(value[0]) : value.map(withoutSingleLists);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, withoutSingleLists(child)]));
}

/** The value of an argument. A list with several entries has no single value, so it comes back as the list or as undefined. */
export function extractStepArgValue(step: NormalizedStep, argPath: string): unknown {
  const value = recordedArgValue(step, argPath);
  if (step.cliInvocation?.allowlistedReadOnly || !step.input || (value !== undefined && !Array.isArray(value))) return value;
  return evaluateSanitizedJsonPath(withoutSingleLists(step.input), `$.${argPath}`).values[0] ?? value;
}

function recordedArgValue(step: NormalizedStep, argPath: string): unknown {
  if (step.cliInvocation?.allowlistedReadOnly) {
    const args = step.cliInvocation.extractedArgs;
    return Object.hasOwn(args, argPath) ? args[argPath] : undefined;
  }
  if (!step.input) return undefined;
  // A literal key named "target.id" must not shadow the configured nested field.
  const res = evaluateSanitizedJsonPath(step.input, `$.${argPath}`);
  return res.values[0];
}

/** What a lookup returned where a rule takes its value from. For an ID inside a text, that is the ID if the text has it, and otherwise the text. */
export const sourceValues = (output: unknown, rule: Pick<WritePreconditionRule, "correlatedSourcePath" | "inText">, sent: unknown): unknown[] =>
  evaluateSanitizedJsonPath(output, rule.correlatedSourcePath!).values.map(value => rule.inText && standsInText(value, sent) ? sent : value);

/** How many entries the list has that stands where the argument should be, or undefined when there is no such list. */
function listLength(step: NormalizedStep, argPath: string): number | undefined {
  const parts = argPath.split(".");
  for (let n = parts.length; n > 0; n--) {
    const found = evaluateSanitizedJsonPath(withoutSingleLists(step.input), `$.${parts.slice(0, n).join(".")}`).values[0];
    if (found !== undefined) return Array.isArray(found) ? found.length : undefined;
  }
  return undefined;
}

function authorizedArgument(
  step: NormalizedStep, argPath: string, rootInput: unknown, allowedLiterals: ReadonlySet<unknown>,
): boolean {
  const value = recordedArgValue(step, argPath);
  if (incompleteIo(step) || isRedacted(value)) return false;
  if (typeof value === "string" ? !value.trim() : typeof value !== "boolean" && !Number.isFinite(value)) return false;
  if (allowedLiterals.has(value)) return true;
  // A trusted binding names a concrete path on both sides. Never search the
  // whole prompt, match a wildcard or coerce a different scalar type.
  if (!/^[\w-]+(?:\.[\w-]+|\[\d+\])*$/.test(argPath)) return false;
  return evaluateSanitizedJsonPath(rootInput, `$.${argPath}`).values[0] === value;
}

function buildEffectiveConfigForContract(
  contract: WorkflowContract,
  runtimeConfig?: HabakiConfig,
): HabakiConfig {
  const base = runtimeConfig ?? emptyConfig();
  const mergedTools = { ...base.tools };
  for (const [tk, spec] of Object.entries(contract.tools)) {
    if (spec.requiresAllowedOrigins && !resolveToolPolicy(tk, base).allowedOrigins) {
      throw new Error(`Contract requires allowedOrigins for "${tk}". Supply the original private policy with --config.`);
    }
    if (!mergedTools[tk]) {
      mergedTools[tk] = {
        sideEffect: spec.sideEffect,
        verified: spec.verified,
        ...(spec.allowedOrigins ? { allowedOrigins: spec.allowedOrigins } : {}),
        ...(spec.trustedBindingArgs ? { trustedBindingArgs: spec.trustedBindingArgs } : {}),
      };
    } else {
      mergedTools[tk] = {
        ...mergedTools[tk]!,
        allowedOrigins: mergedTools[tk]!.allowedOrigins ?? spec.allowedOrigins,
        trustedBindingArgs: [...new Set([
          ...(mergedTools[tk]!.trustedBindingArgs ?? []), ...(spec.trustedBindingArgs ?? []),
        ])],
      };
    }
  }
  return {
    ...base,
    tools: mergedTools,
  };
}

function reconcileTracesForCheck(
  traces: NormalizedTrace[],
  config: HabakiConfig,
  privacy: ScanPrivacySession,
  hasOutcome: boolean,
): NormalizedTrace[] {
  const allSteps = traces.flatMap((t) => t.steps);
  const empiricalNativePrefixes = detectEmpiricalNativePrefixes(allSteps);
  // A pre-normalized candidate cannot classify a new tool as a verified read.
  const useReviewedPolicy = hasOutcome || Object.keys(config.tools).length > 0;

  return traces.map((trace) => ({
    ...trace,
    steps: trace.steps.map((step) => {
      const nextKey = normalizeObservedToolName(step.canonicalToolKey, {
        mcpServer: step.cliInvocation?.allowlistedReadOnly ? undefined : step.mcpServer,
        toolAliases: config.toolAliases,
        stripToolPrefixes: config.stripToolPrefixes,
        extraStripPrefixes: empiricalNativePrefixes,
      });
      const nextPolicy = useReviewedPolicy
        ? resolveToolPolicy(nextKey, config, empiricalNativePrefixes)
        : step.policy;
      return privacy.sanitizeStep({
        ...step,
        canonicalToolKey: nextKey,
        policy: nextPolicy,
      });
    }),
  }));
}

function traceMatchesContract(
  trace: NormalizedTrace,
  contract: WorkflowContract,
  totalContracts: number,
): boolean {
  const sel = contract.selector;
  if (sel?.tagsAny && sel.tagsAny.length > 0) {
    const traceTagSet = new Set(trace.tags.map((t) => t.toLowerCase()));
    const anyTagMatch = sel.tagsAny.some((t) => traceTagSet.has(t.toLowerCase()));
    if (!anyTagMatch) return false;
  }

  const scopeSteps = trace.steps.filter((s) => s.agentScopeId === contract.agentScopeId);
  if (contract.hardInvariants.outcome) {
    // Selection must survive missing writes, missing reads and even a completely empty run.
    return contract.agentScopeId === "root" || trace.agentScopes.includes(contract.agentScopeId) || scopeSteps.length > 0;
  }
  if (scopeSteps.length === 0) return false;
  if (sel?.requiredTools && sel.requiredTools.length > 0) {
    const present = new Set(scopeSteps.map((s) => s.canonicalToolKey));
    if (!sel.requiredTools.every((t) => present.has(t))) return false;
  }

  // Single-contract files check every trace passing explicit selector filters
  // (never silently skip a broken trace that dropped a required read!)
  if (totalContracts === 1) return true;

  // Multi-contract files: route by tag match (already checked) or tool overlap
  if (sel?.tagsAny && sel.tagsAny.length > 0) return true;
  const approved = new Set(contract.hardInvariants.approvedTools);
  return scopeSteps.some((s) => approved.has(s.canonicalToolKey));
}

function traceMatchesExplicitForbidTag(
  trace: NormalizedTrace,
  contract: WorkflowContract,
): boolean {
  const outcome = contract.hardInvariants.outcome;
  if (!outcome?.forbidTagsAny?.length) return false;
  const scopeOk = contract.agentScopeId === "root" || trace.agentScopes.includes(contract.agentScopeId) ||
    trace.steps.some((s) => s.agentScopeId === contract.agentScopeId);
  if (!scopeOk) return false;
  const traceTagSet = new Set(trace.tags.map((t) => t.toLowerCase()));
  return outcome.forbidTagsAny.some((t) => traceTagSet.has(t.toLowerCase()));
}

function traceMatchesForbiddenBranch(
  trace: NormalizedTrace,
  contract: WorkflowContract,
): boolean {
  const outcome = contract.hardInvariants.outcome;
  if (!outcome) return false;
  if (!outcome.forbidOnExcluded && !outcome.forbidTagsAny?.length) return false;
  const scopeOk = contract.agentScopeId === "root" || trace.agentScopes.includes(contract.agentScopeId) ||
    trace.steps.some((s) => s.agentScopeId === contract.agentScopeId);
  if (!scopeOk) return false;
  if (outcome.forbidOnExcluded) return true;
  return traceMatchesExplicitForbidTag(trace, contract);
}

function buildCaseStepsDetail(
  steps: NormalizedStep[],
  outcome: OutcomeRule | undefined,
  preconditions: WritePreconditionRule[],
  flaggedTools?: Map<string, string>,
): { steps: CheckCaseStepDetail[]; totalDurationMs: number | null } {
  const readTools = new Set(preconditions.map((p) => p.requiredReadTool));
  const refusedCalls = outcome && refusedCallsIn(steps, outcome);
  let minStart: bigint | null = null;
  let maxEnd: bigint | null = null;
  const parsedTimes = steps.map((s) => {
    const start = s.timingSource === "span" ? parseTimestampNs(s.startedAt) : null;
    const end = s.timingSource === "span" ? parseTimestampNs(s.endedAt) : null;
    if (start !== null && (minStart === null || start < minStart)) minStart = start;
    if (end !== null && (maxEnd === null || end > maxEnd)) maxEnd = end;
    if (start !== null && (maxEnd === null || start > maxEnd)) maxEnd = start;
    return { start, end };
  });
  const totalDurationMs =
    minStart !== null && maxEnd !== null && maxEnd >= minStart
      ? Math.round((Number(maxEnd - minStart) / 1_000_000) * 10) / 10
      : null;
  const detailSteps: CheckCaseStepDetail[] = steps.map((s, idx) => {
    const { start, end } = parsedTimes[idx]!;
    const offsetMs =
      minStart !== null && start !== null
        ? Math.round((Number(start - minStart) / 1_000_000) * 10) / 10
        : null;
    const durationMs =
      start !== null && end !== null && end >= start
        ? Math.round((Number(end - start) / 1_000_000) * 10) / 10
        : s.durationMs !== null
          ? Math.round(s.durationMs * 10) / 10
          : null;
    const role: CheckCaseStepDetail["role"] =
      outcome && s.canonicalToolKey === outcome.canonicalToolKey
        ? "write"
        : readTools.has(s.canonicalToolKey)
          ? "read"
          : "other";
    const refused = !!refusedCalls?.has(s);
    const flaggedKind = refused ? undefined : flaggedTools?.get(s.canonicalToolKey);
    return {
      stepIndex: s.stepIndex,
      canonicalToolKey: s.canonicalToolKey,
      role: refused ? "other" : role,
      ...(refused ? { refused: true as const } : {}),
      ...(flaggedKind ? { flaggedKind } : {}),
      offsetMs,
      durationMs,
      isError: s.isError,
      httpStatus: s.httpStatus ?? null,
      errorClass: s.errorClass ?? null,
      outputBytes: s.outputBytes,
      timingSource: s.timingSource,
    };
  });
  return { steps: detailSteps, totalDurationMs };
}

function formatErrorStatusLabel(step: NormalizedStep): string {
  if (step.httpStatus) return `HTTP ${step.httpStatus}`;
  if (step.errorClass) {
    const httpMatch = /^http_(\d{3}|\dxx)$/i.exec(step.errorClass);
    if (httpMatch) return `HTTP ${httpMatch[1]}`;
    if (step.errorClass === "other") return "tool error";
    return step.errorClass.replaceAll("_", " ");
  }
  return "tool error";
}

function indexToLetter(n: number): string {
  let out = "";
  let x = n;
  do {
    out = String.fromCharCode(65 + (x % 26)) + out;
    x = Math.floor(x / 26) - 1;
  } while (x >= 0);
  return out;
}

/**
 * Ephemeral per-report RAM-only lookup index for wrong-ID clues.
 * Assigns sequential letters (ID A, ID B, ...) strictly by encounter order, never derived from raw values.
 */
interface EphemeralLookupIndex {
  /** Maps lookup tool, source path and scalar -> first caseLabel whose completed lookup returned that value. */
  lookupOwners: Map<string, string>;
}

const ownerKey = (rule: WritePreconditionRule, value: string) =>
  [rule.requiredReadTool, rule.correlatedSourcePath, value].join("\0");

const ID_NAME = "id|key|ref|uuid|token|charge|ticket|issue|pr|order|user|account|customer|contact|record|incident|number|slug";
const ID_FIELD_RE = new RegExp(`(?:^|_)(?:${ID_NAME})$`, "i");
const CAMEL_ID_FIELD_RE = /[a-z0-9](?:Id|ID|Key|Ref|Uuid|UUID|Token|Number|Slug)$/;

/** Whether a field path names an identifier, such as `charge_id` or `$.order.id`, and not a quantity such as `amount`. */
export function isIdField(path: string | undefined): boolean {
  const leaf = path?.replace(/\[\*\]/g, "").split(".").filter(Boolean).at(-1) ?? "";
  return ID_FIELD_RE.test(leaf) || CAMEL_ID_FIELD_RE.test(leaf);
}

function buildEphemeralLookupIndex(
  traces: NormalizedTrace[],
  contract: WorkflowContract,
  labels: string[],
): EphemeralLookupIndex {
  const lookupOwners = new Map<string, string>();
  const outcome = contract.hardInvariants.outcome;
  if (!outcome) return { lookupOwners };
  const rules = contract.hardInvariants.writePreconditions.filter(
    p => p.correlatedSourcePath && isIdField(p.correlatedArgPath),
  );
  for (const rule of rules) for (const [idx, trace] of traces.entries()) {
    const label = labels[idx]!;
    const reads = trace.steps.filter(
      s => s.agentScopeId === contract.agentScopeId && s.canonicalToolKey === rule.requiredReadTool && !s.isError && s.output != null && !incompleteRead(s),
    );
    for (const r of reads) {
      const found = evaluateSanitizedJsonPath(r.output, rule.correlatedSourcePath!).values;
      const vals = rule.inText ? found.flatMap(text => String(text).match(/[\p{L}\p{N}_][\p{L}\p{N}_-]*/gu)?.filter(word => isTextId(word, true)) ?? []) : found;
      for (const v of vals) {
        if ((typeof v === "string" && v.trim() && !isRedacted(v)) || (typeof v === "number" && Number.isFinite(v))) {
          const key = ownerKey(rule, String(v));
          if (!lookupOwners.has(key)) lookupOwners.set(key, label);
        }
      }
    }
  }
  return { lookupOwners };
}

const NS_PER_MS = 1_000_000n;

/**
 * True when a read had returned by the time the write was sent.
 *
 * The OpenTelemetry JavaScript SDK rounds a span's start down to the millisecond and
 * then adds a duration in microseconds. A lookup that took 0.03 ms can so appear to
 * end just after the write that waited for it. With `roundedStarts`, an overlap under
 * 1 ms is put down to that rounding, provided both starts are whole milliseconds.
 */
export function returnedBefore(
  start: bigint | null, end: bigint, dispatch: bigint, roundedStarts = false,
): boolean {
  if (end <= dispatch) return true;
  return roundedStarts && start !== null && start <= dispatch && end - dispatch < NS_PER_MS &&
    start % NS_PER_MS === 0n && dispatch % NS_PER_MS === 0n;
}

function latestGoodReadForStep(
  write: NormalizedStep, reads: NormalizedStep[], roundedStarts = false,
): NormalizedStep | undefined {
  const dispatch = write.timingSource === "span" ? parseTimestampNs(write.startedAt) : null;
  let best: NormalizedStep | undefined;
  let bestEnd: bigint | null = null;
  for (const r of reads) {
    if (r.isError || (r.httpStatus ?? 0) >= 400 || r.errorClass) continue;
    if (r.parallelGroupId && r.parallelGroupId === write.parallelGroupId) continue;
    const end = r.timingSource === "span" ? parseTimestampNs(r.endedAt) : null;
    if (dispatch !== null && end !== null &&
        !returnedBefore(parseTimestampNs(r.startedAt), end, dispatch, roundedStarts)) continue;
    if (end !== null) {
      if (bestEnd === null || end > bestEnd) { bestEnd = end; best = r; }
    } else if (r.stepIndex < write.stepIndex && bestEnd === null) {
      best = r;
    }
  }
  return best ?? (roundedStarts ? undefined : latestGoodReadForStep(write, reads, true));
}

function measureTimingOverlapMs(write: NormalizedStep, reads: NormalizedStep[]): number | undefined {
  const dispatch = write.timingSource === "span" ? parseTimestampNs(write.startedAt) : null;
  if (dispatch === null) return undefined;
  let maxOverlapNs: bigint | null = null;
  for (const read of reads) {
    if (read.isError || (read.httpStatus ?? 0) >= 400 || read.errorClass) continue;
    const start = read.timingSource === "span" ? parseTimestampNs(read.startedAt) : null;
    const end = read.timingSource === "span" ? parseTimestampNs(read.endedAt) : null;
    if (start !== null && end !== null && start <= dispatch && end > dispatch) {
      const overlap = end - dispatch;
      if (maxOverlapNs === null || overlap > maxOverlapNs) maxOverlapNs = overlap;
    }
  }
  return maxOverlapNs !== null ? Math.round((Number(maxOverlapNs) / 1_000_000) * 100) / 100 : undefined;
}

const CASE_STATUS_RANK: Record<CheckCaseDetail["status"], number> = {
  excluded: 0,
  clean: 1,
  succeeded: 2,
  unverified: 3,
  failed: 4,
};

function mergeCaseDetail(
  existing: CheckCaseDetail | undefined,
  next: CheckCaseDetail,
): CheckCaseDetail {
  if (!existing) return next;
  if (CASE_STATUS_RANK[next.status] > CASE_STATUS_RANK[existing.status]) {
    const issues = [...new Set([...(next.issues ?? []), ...(existing.issues ?? [])])];
    return { ...next, ...(issues.length ? { issues } : {}) };
  }
  if (existing.issues?.length || next.issues?.length) {
    return { ...existing, issues: [...new Set([...(existing.issues ?? []), ...(next.issues ?? [])])] };
  }
  return existing;
}

/** The command that makes this rule again with its other choices. It needs a terminal, where it asks about the reply. */
function relearnCommand({ selector, hardInvariants, tools }: WorkflowContract, outcome: OutcomeRule): string {
  return [
    "habaki protect --file good.jsonl",
    ...(selector?.tagsAny?.length ? ["--selector-tag", quoteArg(selector.tagsAny.join(","))] : []),
    ...(outcome.forbidTagsAny?.length ? ["--forbid-tag", quoteArg(outcome.forbidTagsAny.join(","))] : []),
    ...(outcome.forbidOnExcluded ? ["--forbid-excluded"] : []),
    "--require-outcome", quoteArg(outcome.canonicalToolKey), ...(outcome.onlyOnce ? outcome.idSeenEarlier ? ["--id-seen-earlier", "--required-arg", quoteArg(outcome.requiredArgPath)] : [] : ["--required-arg", quoteArg(outcome.requiredArgPath)]),
    ...(outcome.refusedPath ? ["--refused-path", quoteArg(outcome.refusedPath), "--refused-equals", String(outcome.refusedEquals ?? true)] : []),
    ...(outcome.allowOlderLookup ? ["--allow-older-lookup"] : []),
    ...(outcome.fixedArguments ? ["--fixed-arg", quoteArg(outcome.fixedArguments.map(({ argPath }) => argPath).join(","))] : []),
    ...acceptedCallsOf(tools).flatMap(({ tool, kind }) => ["--accept-call", quoteArg(`${tool}=${kind}`)]),
    ...(outcome.onlyOnce ? outcome.ignoreClearRefusals ? [] : ["--strict"] : hardInvariants.enforceApprovedTools ? hardInvariants.warnOnNewReads || hardInvariants.warnOnSeparateWork ? [] : ["--strict"] : ["--allow-new-tools"]),
    "--out ./review-new",
  ].join(" ");
}

type CopiedRule = WritePreconditionRule & { correlatedArgPath: string; correlatedSourcePath: string };
const isCopiedRule = (rule: WritePreconditionRule): rule is CopiedRule => !!rule.correlatedArgPath && !!rule.correlatedSourcePath;

/** A tool other than the required action that got a value that its lookup, or the run's input, doesn't have. */
type WrongElsewhere = { write: NormalizedStep; missing?: true } & ({ rule: CopiedRule; read: NormalizedStep } | { rule: InputRule; read?: undefined });

/** A good run that differs takes the check away, so the advice has to say so. */
function addDifferingRun({ writeTool, correlatedArgPath: arg }: CopiedRule | InputRule, { hardInvariants: { outcome, writePreconditions } }: WorkflowContract): string {
  return writeTool === outcome?.canonicalToolKey && arg === outcome.requiredArgPath && !writePreconditions.some(p => p.writeTool === writeTool && p.correlatedSourcePath && p.correlatedArgPath !== arg)
    ? ` If a different value can be right, this rule doesn't fit the agent: "${arg}" is the only value that it matches with a lookup.`
    : ` If a different value can be right, add a good run that has one and learn the rule again. habaki then stops checking "${arg}", because any value may be right.`;
}

/** Starts the fix for an amount whose number may be right. The text report shows the fix and not the detail. */
const ANOTHER_CURRENCY = "The amount is in another currency.";

/** Says that a tool got another value than the run's input names. `others` are its other wrong arguments. */
function describeWrongInput(write: NormalizedStep, rule: InputRule, others: string[], contract: WorkflowContract, rootInput: unknown) {
  const { writeTool, correlatedArgPath: arg, correlatedRootInputPath: inputPath, atMost } = rule;
  const [named, sent] = [evaluateSanitizedJsonPath(rootInput, inputPath).values[0], extractStepArgValue(write, arg)];
  if (isOtherCurrency(named, sent, currenciesOf(rootInput, inputPath, named, write, arg))) return {
    detail: `${writeTool} got another value in "${arg}" than the run's input has at ${inputPath}.${others.length ? ` ${quoted(others)} did not match either.` : ""}`,
    fix: `${ANOTHER_CURRENCY} Pass ${inputPath} from the run's input into ${writeTool}.${arg} with its own currency. If the tool needs another one, convert the amount in the tool's own code, after the call is recorded.`,
    mismatchedArgs: [arg, ...others],
  };
  const varies = isIdField(arg) ? "" : addDifferingRun(rule, contract);
  if (atMost) return {
    detail: `${writeTool} got more in "${arg}" than the run's input has at ${inputPath}.${others.length ? ` ${quoted(others)} did not match either.` : ""}`,
    fix: `Pass ${inputPath} from the run's input into ${writeTool}.${arg}, and check the unit, such as cents. If more can be right, for example with tax, add a good run that has it and learn the rule again. habaki then stops checking "${arg}".`,
    mismatchedArgs: [arg, ...others],
  };
  return {
    detail: (isIdField(arg) ? `The run's input names one record at ${inputPath}, and ${writeTool} got another "${arg}".`
      : `${writeTool} got another value in "${arg}" than the run's input has at ${inputPath}.`) + `${others.length ? ` ${quoted(others)} did not match either.` : ""}`,
    fix: `Pass ${inputPath} from the run's input into ${writeTool}.${arg}. Check for state shared between runs.${varies}`,
    mismatchedArgs: [arg, ...others],
  };
}

/** Says which tool got which wrong value. `rule` leads, and `broken` holds every rule about that tool that the run broke. */
function describeWrongValue(
  write: NormalizedStep,
  rule: CopiedRule,
  broken: WritePreconditionRule[],
  latestRead: NormalizedStep | undefined,
  reads: NormalizedStep[],
  caseLabel: string,
  lookupIndex: EphemeralLookupIndex,
  contract: WorkflowContract,
): { detail: string; fix: string; idComparison?: CheckCaseIdComparison; mismatchedArgs: string[] } {
  const writeVal = extractStepArgValue(write, rule.correlatedArgPath);
  const readVals = latestRead ? valuesInItem(write, latestRead, rule) : [];
  const readVal = readVals.find(v => (typeof v === "string" && v.trim() && !isRedacted(v)) || (typeof v === "number" && Number.isFinite(v)));

  const noun = isIdField(rule.correlatedArgPath) ? "ID" : "value";
  const others = [...new Set(broken.flatMap(p => p.correlatedArgPath ?? []))].filter(a => a !== rule.correlatedArgPath);
  const also = others.length ? ` ${quoted(others)} did not match either.` : "";
  const varies = noun === "value" ? addDifferingRun(rule, contract) : "";
  let idComparison: CheckCaseIdComparison | undefined;
  if (readVal !== undefined && writeVal != null && !isRedacted(writeVal) && (typeof writeVal === "string" || typeof writeVal === "number")) {
    const readStr = String(readVal);
    const writeStr = String(writeVal);
    // Only build lookup-vs-write ID comparison when they actually differ; when they match under
    // correlatedRootInputPath, the mismatch is against the trigger/root input instead.
    if (readStr !== writeStr) {
      const tokenMap = new Map<string, string>();
      const tokenFor = (val: string) => {
        if (!tokenMap.has(val)) tokenMap.set(val, `${noun} ${indexToLetter(tokenMap.size)}`);
        return tokenMap.get(val)!;
      };
      const lookupToken = tokenFor(readStr);
      const writeToken = tokenFor(writeStr);
      const owner = rule.sameItem?.length ? undefined : lookupIndex.lookupOwners.get(ownerKey(rule, writeStr));
      const matchedCaseLabel = owner && owner !== caseLabel ? owner : undefined;
      idComparison = {
        readTool: rule.requiredReadTool,
        readPath: rule.correlatedSourcePath,
        writeTool: rule.writeTool,
        argPath: rule.correlatedArgPath,
        lookupToken,
        writeToken,
        ...(matchedCaseLabel ? { matchedCaseLabel } : {}),
      };
    }
  }
  const { correlatedRootInputPath: _, ...copied } = rule;
  const mixed = latestRead && isFromAnotherItem(write, latestRead, copied, undefined) ? rule.sameItem!.map(({ argPath }) => argPath) : undefined;
  if (mixed) {
    const list = `the list from ${rule.requiredReadTool}`;
    return {
      detail: `${rule.writeTool} got the "${rule.correlatedArgPath}" of one item in ${list} and the ${quoted(mixed)} of another. Nothing errored, so this looked like a success.${also}`,
      fix: `Take ${rule.correlatedSourcePath} from the same item as the ${quoted(mixed)}. If they can rightly come from two items, add a good run where they do and learn the rule again. ` +
        `habaki then accepts the "${rule.correlatedArgPath}" of any item.`,
      idComparison, mismatchedArgs: [rule.correlatedArgPath, ...others],
    };
  }
  const inText = rule.inText && idComparison;
  const detail = inText
    ? `The "${rule.correlatedArgPath}" that ${rule.writeTool} got isn't in the text that ${rule.requiredReadTool} returned${idComparison!.matchedCaseLabel ? ` (it is in ${idComparison!.matchedCaseLabel}'s lookup)` : ""}. Nothing errored, so this looked like a success.`
    : idComparison
    ? `${rule.requiredReadTool} returned ${idComparison.lookupToken}, but ${rule.writeTool} received ${idComparison.writeToken}${idComparison.matchedCaseLabel ? ` (matches ${idComparison.matchedCaseLabel}'s lookup)` : ""}. Nothing errored, so this looked like a success.`
    : rule.correlatedRootInputPath
      ? `${rule.writeTool} argument "${rule.correlatedArgPath}" did not match both ${rule.requiredReadTool} (${rule.correlatedSourcePath}) and trigger input (${rule.correlatedRootInputPath}).`
      : `${rule.writeTool} argument "${rule.correlatedArgPath}" did not match ${rule.requiredReadTool} output at ${rule.correlatedSourcePath}.`;
  const fix = inText
    ? `Pass a "${rule.correlatedArgPath}" from this run's ${rule.requiredReadTool} into ${rule.writeTool}. ${idComparison!.matchedCaseLabel ? "Check for state shared between runs." : "If the model wrote the value itself, tell it to copy the one that the lookup returned."}`
    : idComparison?.matchedCaseLabel
    ? `Pass ${rule.correlatedSourcePath} from this run's ${rule.requiredReadTool} into ${rule.writeTool}.${rule.correlatedArgPath}. Check for state shared between runs.`
    : !idComparison && rule.correlatedRootInputPath
      ? `Verify that ${rule.writeTool}.${rule.correlatedArgPath} matches both trigger input ${rule.correlatedRootInputPath} and ${rule.requiredReadTool} (${rule.correlatedSourcePath}).`
      : `Pass ${rule.correlatedSourcePath} directly from ${rule.requiredReadTool} into ${rule.writeTool}.${rule.correlatedArgPath}.`;
  const elsewhere = reads.some(r => r !== latestRead && isGoodRead(r) &&
    sourceValues(r.output, rule, writeVal).some(v => isSameValue(v, writeVal, [rule.correlatedArgPath, rule.correlatedSourcePath])))
    ? ` Another ${rule.requiredReadTool} call in this run returned the ${noun} it sent, but not for the same record, or a newer reply replaced it.` : "";
  const currency = latestRead && readVals.some(value => amountsOf(value).some(amount => amountsOf(writeVal).includes(amount)) &&
    isOtherCurrency(value, writeVal, currenciesOf(latestRead.output, rule.correlatedSourcePath, value, write, rule.correlatedArgPath))) ? `${ANOTHER_CURRENCY} ` : "";
  // A text has many values, so "the lookup returned ID A" would be untrue. The sentence above is shown instead.
  return { detail: detail + also + elsewhere, fix: currency + fix + varies + elsewhere, idComparison: inText ? undefined : idComparison, mismatchedArgs: [rule.correlatedArgPath, ...others] };
}

/** Where a value should have come from: "$.total from get_order", or "$.order_id from the run's input". */
const sourceOf = (rule: WritePreconditionRule): string => isInputRule(rule)
  ? `${rule.correlatedRootInputPath} from the run's input` : `${rule.correlatedSourcePath} from ${rule.requiredReadTool}`;

/**
 * The call was recorded in full, and the agent sent nothing where the good runs have a value. Without the ID, the
 * tool may have done another job, such as an update where the good runs create. One rule can't cover both.
 */
function describeLeftOut(tool: string, rules: WritePreconditionRule[], idArg?: string): { detail: string; fix: string } {
  const byArg = [...new Map(rules.map(rule => [rule.correlatedArgPath!, rule])).values()];
  const names = quoted(byArg.map(rule => rule.correlatedArgPath!));
  return {
    detail: `${tool} ran with ${names} empty or missing. Every good run sent ${byArg.length === 1 ? "it" : "them"}.`,
    fix: `Pass ${byArg.map(rule => `${sourceOf(rule)} into ${tool}.${rule.correlatedArgPath}`).join(", and ")}. Check that the field wasn't renamed. ` +
      (byArg.some(rule => rule.correlatedArgPath === idArg)
        ? `If this call was right because ${tool} did another job here, such as an update where the good runs create something, tag each run with its job and make one rule for each job with --selector-tag.`
        : `If a call without ${byArg.length === 1 ? "it" : "them"} can be right, add a good run that has none and learn the rule again. habaki then stops checking ${byArg.length === 1 ? "it" : "them"} in every run.`),
  };
}

/** Says which piece of evidence is missing, so nobody looks for a fault in a recording that is complete. */
function describeUnknownRead(
  write: NormalizedStep, rule: WritePreconditionRule, read: NormalizedStep | undefined, rootInput: unknown,
): { detail: string; fix: string } | undefined {
  const { writeTool, requiredReadTool, correlatedArgPath: arg, correlatedSourcePath: source, correlatedRootInputPath: inputPath } = rule;
  if (!arg) return undefined;
  if (isRedacted(extractStepArgValue(write, arg))) {
    return { detail: `The "${arg}" that ${writeTool} got is redacted in the recording, so habaki can't compare it.`, fix: "Export the tool calls without redaction, on your own machine." };
  }
  if (rule.sameRequest && read && incompleteRead(read) && !incompleteIo(read)) {
    return {
      detail: `The recording has no reply for ${requiredReadTool}, or null. So habaki can't tell whether it found the record that ${writeTool} acted on.`,
      fix: `Check what ${requiredReadTool} returned. If it found nothing, stop before calling ${writeTool}. If it did return a record, make sure that the recording has the reply.`,
    };
  }
  if (source && read && !incompleteRead(read)) {
    const { values } = evaluateSanitizedJsonPath(read.output, source);
    if (values.some(isRedacted)) {
      return { detail: `The value at ${source} in ${requiredReadTool}'s reply is redacted in the recording, so habaki can't compare "${arg}" with it.`, fix: "Export the tool replies without redaction, on your own machine." };
    }
    if (values.some(value => value === null)) {
      return {
        detail: `${requiredReadTool} returned null at ${source}, so habaki can't tell where the "${arg}" that ${writeTool} got came from.`,
        fix: `Check why ${requiredReadTool} has no value there. If null is normal, the agent needs another source for "${arg}".`,
      };
    }
  }
  if (inputPath) {
    const named = rootInput == null ? undefined : evaluateSanitizedJsonPath(rootInput, inputPath).values[0];
    if (named == null || isRedacted(named)) {
      return {
        detail: `The run's input has no ${isRedacted(named) ? "readable " : ""}value at ${inputPath}, so habaki can't tell whether ${writeTool} got the right "${arg}".`,
        fix: `Record the run with ${inputPath.replace(/^\$\./, "")} in its input, as in the good runs. If your inputs no longer have that field, learn the rule again.`,
      };
    }
  }
  return undefined;
}

/** Names both forms of a value that may be the same one or not. Neither value is shown. */
function describeUnclearValue(
  write: NormalizedStep, rule: WritePreconditionRule, read: NormalizedStep | undefined, rootInput: unknown,
): { detail: string; fix: string; mismatchedArgs: string[] } | undefined {
  const { writeTool: tool, requiredReadTool, correlatedArgPath: arg, correlatedSourcePath: source, correlatedRootInputPath: inputPath } = rule;
  if (!arg) return undefined;
  const sent = extractStepArgValue(write, arg);
  if (rule.sameRequest && checkInputValue(write, rule as InputRule, true, rootInput) === "matched") {
    return {
      detail: `${tool} got the "${arg}" from the run's input, and ${requiredReadTool} was asked for it in another form, such as without its prefix. That may be another record, so habaki can't tell.`,
      fix: `Call ${requiredReadTool} with ${inputPath} from the run's input as it is, or have its reply include the "${arg}" and learn the rule again.`,
      mismatchedArgs: [],
    };
  }
  const places = [
    ...(read && source ? evaluateSanitizedJsonPath(read.output, source).values.map(value => ({ value, path: source, where: `${requiredReadTool} returned` })) : []),
    ...(inputPath && rootInput != null ? evaluateSanitizedJsonPath(rootInput, inputPath).values.slice(0, 1).map(value => ({ value, path: inputPath, where: "the run's input has" })) : []),
  ];
  if (rule.inText && read) return {
    detail: `The text that ${requiredReadTool} returned has the "${arg}" that ${tool} got only in another form, such as with other capitals or as a part of something longer. That may be another record, so habaki can't tell.`,
    fix: `Pass the "${arg}" on exactly as ${requiredReadTool} returned it. If you can, have ${requiredReadTool} return it as a field of its own, and learn the rule again.`,
    mismatchedArgs: [arg],
  };
  for (const { value, path, where } of places) {
    const found = compareValues(value, sent, [arg, path]);
    if (found.result !== "unclear" && !rule.atMost) continue;
    const forms = found.result === "unclear" ? found : { first: "one number", second: "a number that can be read in two ways, such as 1.250" };
    return {
      detail: `${tool} got ${forms.second} in "${arg}", and ${where} ${forms.first} at ${path}. They may be the same value or two different ones, so habaki can't tell.`,
      fix: `If the value is right, write it the same way in both places: pass ${path} on as it is, or convert it in the code of ${tool}, after the call is recorded. ` +
        `Adding this run to your good runs doesn't help, because habaki would then stop checking "${arg}".`,
      mismatchedArgs: [arg],
    };
  }
  return undefined;
}

function describeCaseDiagnosis(
  result: OutcomeResult,
  trace: NormalizedTrace,
  caseLabel: string,
  steps: NormalizedStep[],
  outcome: OutcomeRule,
  preconditions: WritePreconditionRule[],
  failed: RuleResult[],
  lookupIndex: EphemeralLookupIndex,
  contract: WorkflowContract,
): {
  detail?: string;
  fix?: string;
  timingOverlapMs?: number;
  idComparison?: CheckCaseIdComparison;
  observedReply?: string;
  writeCallCount?: number;
  mismatchedArgs?: string[];
} {
  if (result.status === "succeeded") return {};
  const write = steps.find((s) => s.canonicalToolKey === outcome.canonicalToolKey);
  const targetRules = preconditions.filter((p) => p.writeTool === outcome.canonicalToolKey);
  // Blame a rule that failed. The reviewed argument can be right while another copied field is wrong.
  const blamed = failed.length ? failed.map(f => f.rule) : targetRules;
  const primaryRule = blamed.find(p => p.correlatedArgPath === outcome.requiredArgPath) ??
    blamed.find(p => isIdField(p.correlatedArgPath)) ?? blamed[0];
  const reqRead = primaryRule?.requiredReadTool;

  if (result.reason === "outcome_missing") {
    if (steps.length === 0) {
      return {
        detail: `Finished without calling any tools: ${outcome.canonicalToolKey} was never called.`,
        fix: `Check why the agent answered without starting the workflow (prompt, routing, or tool-choice issue).`,
      };
    }
    const hadRead = reqRead && steps.some(s => s.canonicalToolKey === reqRead && !s.isError);
    if (hadRead) {
      // Name the call where the run stopped. That is often a later one than the lookup that the rule names.
      const last = steps.at(-1)!;
      const stoppedAfter = last.isError ? reqRead : last.canonicalToolKey;
      return {
        detail: `Completed ${reqRead}, then stopped without calling ${outcome.canonicalToolKey}.`,
        fix: `Check for an early return or missing tool dispatch after ${stoppedAfter}, and wait for the acknowledgement before reporting success.`,
      };
    }
    return {
      detail: `${outcome.canonicalToolKey} was never called (${steps.length} other tool call${steps.length === 1 ? "" : "s"} ran).`,
      fix: `Ensure this branch reaches ${outcome.canonicalToolKey} and waits for its confirmation before finishing.`,
    };
  }
  if (result.reason === "outcome_duplicate") {
    const calls = trace.steps.filter((s) => s.canonicalToolKey === outcome.canonicalToolKey);
    const count = calls.length;
    const doubt = calls.filter(s => hasRefusalMarker(s, outcome)).map(s => refusalDoubt(s, outcome)).find(Boolean);
    if (doubt) {
      return {
        writeCallCount: count,
        detail: `${outcome.canonicalToolKey} was called ${count} times (expected exactly once). A call marked as refused was counted, because its reply ${doubt}.`,
        fix: `A call marked as refused was counted, because its reply ${doubt}. Check whether it went through. ` +
          `Set ${outcome.refusedPath} only where your own code turns a call down before anything is sent.`,
      };
    }
    const keys = describeKeys(calls, outcome);
    if (keys) return { writeCallCount: count, ...keys };
    if (calls.filter(s => confirmsSuccess(s, outcome)).length === 1) {
      return {
        writeCallCount: count,
        detail: `${outcome.canonicalToolKey} was called ${count} times (expected exactly once). Only one call has a reply that confirms it worked.`,
        fix: `Check whether the ${count === 2 ? "other call" : "other calls"} may have gone through, and guard retries with an idempotency key. ` +
          `If your own code turned ${count === 2 ? "it" : "them"} down before anything ran, ` + (outcome.refusedPath
            ? `the reply has to say ${outcome.refusedPath} = ${JSON.stringify(outcome.refusedEquals ?? true)}.`
            : "return a field that says so and name it with refusedPath in the rule.") +
          (outcome.ignoreClearRefusals ? " An error that only says what was wrong with the request isn't counted, if the agent then sends another request." : ""),
      };
    }
    return {
      writeCallCount: count,
      detail: `${outcome.canonicalToolKey} ran ${count} times (expected exactly once).`,
      fix: `Ensure only one code path calls ${outcome.canonicalToolKey}, and guard retries with an idempotency key.`,
    };
  }
  if (result.reason === "outcome_timeout") {
    const status = write ? formatErrorStatusLabel(write) : "timeout";
    return {
      observedReply: status !== "tool error" ? status : undefined,
      detail: `${outcome.canonicalToolKey} timed out${status !== "timeout" && status !== "tool error" ? ` (${status})` : ""}; the external action may already have happened.`,
      fix: `Check the destination before retrying ${outcome.canonicalToolKey} so you don't trigger a duplicate.`,
    };
  }
  if (outcome.onlyOnce && result.reason === "outcome_ack_unknown") {
    if (write && saysNothing(write.output)) return {
      detail: `The reply of ${outcome.canonicalToolKey} is empty, so nothing shows whether it worked.`,
      fix: `Have ${outcome.canonicalToolKey} reply with something when it worked, such as an ID or a status, and check that the recording keeps the reply.`,
    };
    return {
      detail: `The reply of ${outcome.canonicalToolKey} says that nothing changed, or the agent asked for a trial.`,
      fix: `Read the run. If ${outcome.canonicalToolKey} did its work, have its reply say so.`,
    };
  }
  if (outcome.onlyOnce && result.reason === "outcome_failed" && write && !write.isError) {
    return {
      detail: `The reply of ${outcome.canonicalToolKey} reports a failure.`,
      fix: `Check why ${outcome.canonicalToolKey} failed, and don't report the task done when it does.`,
    };
  }
  if (result.reason === "outcome_ack_unknown" && write) {
    const ack = evaluateSanitizedJsonPath(write.output, outcome.successPath).values[0];
    const doubt = outcome.successPresent ? receiptDoubt(outcome.successPath, ack) : undefined;
    if (doubt) {
      const at = `at ${outcome.successPath}`;
      return doubt === "text that could be an error" ? {
        observedReply: doubt,
        detail: `The reply of ${outcome.canonicalToolKey} is text, and this rule accepts any value ${at}. An error message would look the same.`,
        fix: "Learn the rule again from at least four good runs. Run this in a terminal and pick the wording that it shows: " +
          relearnCommand(contract, outcome),
      } : {
        observedReply: doubt,
        detail: `The reply of ${outcome.canonicalToolKey} has an error word ${at}, where this rule expects an ID.`,
        fix: "Read the reply in your trace. If the action failed, handle that instead of reporting the task done.",
      };
    }
    const contradiction = replyDoubt(write, outcome);
    const disagrees = !contradiction && contradictedArgument(write, trace, outcome);
    if (disagrees && fieldSaysWorked(write, outcome)) {
      const { argPath, replyPath } = disagrees;
      return {
        observedReply: ANOTHER_VALUE,
        detail: `The reply of ${outcome.canonicalToolKey} has ${describeSuccess(outcome)}, but its ${replyPath} isn't the "${argPath}" that the agent sent.`,
        fix: "Read the reply in your trace. If the change wasn't made, handle that instead of reporting the task done. " +
          `If the tool may answer with another value, add this run to your good runs and learn the rule again. habaki then stops comparing "${argPath}" with the reply.`,
        mismatchedArgs: [argPath],
      };
    }
    if (contradiction && fieldSaysWorked(write, outcome)) {
      return {
        ...(contradiction === "dry_run" ? { mismatchedArgs: trialArguments(write) } : {}),
        observedReply: outcome.successPresent && contradiction === "error" ? "an ID beside an error" : DOUBTS[contradiction].seen,
        detail: `The reply of ${outcome.canonicalToolKey} has ${describeSuccess(outcome)}, but it ${DOUBTS[contradiction].detail}.`,
        fix: contradiction === "dry_run" ? `Find out why the agent asked for a trial with ${quoted(trialArguments(write))}. A trial changes nothing, so don't report the task done. ` +
          "If your tests always run like that, add this run to your good runs and learn the rule again. Every later run may then be a trial."
          : "Read the reply in your trace. If the action failed or did nothing, handle that instead of reporting the task done. " +
          "If such a reply is normal here, add this run to your good runs and learn the rule again. Every later run may then reply like that.",
      };
    }
    if (outcome.successArg !== undefined && ack != null && extractStepArgValue(write, outcome.successArg) == null) {
      return {
        observedReply: "a record, but the agent sent no value to compare",
        detail: `The agent didn't send "${outcome.successArg}", so the reply at ${outcome.successPath} can't be compared with it.`,
        fix: `If ${outcome.canonicalToolKey} works without "${outcome.successArg}", have it return a field such as {"ok": true} and learn the rule again.`,
      };
    }
    const isStringBool = ack === "true" || ack === "false";
    const gotType = ack === undefined ? "missing" : ack === null ? "null" : isRedacted(ack) ? "redacted" : typeof ack;
    const expected = outcome.successPresent
      ? isCodeField(outcome.successPath) ? "a success code" : "a non-empty value"
      : outcome.successArg !== undefined
      ? "the value that was sent"
      : outcome.successText !== undefined
      ? "text"
      : typeof outcome.successEquals === "string"
        ? `string "${outcome.successEquals}"`
        : `boolean ${outcome.successEquals ?? true}`;
    const observedReply = isStringBool ? `string "${ack}" (expected boolean)` : `${gotType} (expected ${expected})`;
    return {
      observedReply,
      detail: `Expected ${expected} at ${outcome.successPath}, got ${isStringBool ? `string "${ack}"` : gotType}.`,
      fix: isStringBool
        ? `Return a JSON boolean (true/false) instead of string "${ack}" at ${outcome.successPath}.`
        : outcome.successText !== undefined
        ? `Have ${outcome.canonicalToolKey} return the text that the rule expects at ${outcome.successPath}, or learn the rule again if the reply changed on purpose.`
        : outcome.successArg !== undefined
        ? `Check that the agent sends "${outcome.successArg}" and that ${outcome.canonicalToolKey} returns the changed record with ${outcome.successPath}.`
        : `Preserve ${outcome.successPath} with ${expected} in ${outcome.canonicalToolKey}'s response.`,
    };
  }
  if (result.reason === "outcome_failed" && (!write || (outcome.ignoreClearRefusals && trace.steps.filter(s => s.canonicalToolKey === outcome.canonicalToolKey).length > 1))) {
    return {
      observedReply: "refused",
      detail: `${outcome.canonicalToolKey} was refused and never went through.`,
      fix: `Check why the agent did not ask for ${outcome.canonicalToolKey} again. If stopping was right, this run should not be one that requires the call.`,
    };
  }
  if (result.reason === "outcome_failed" && write) {
    if (write.isError || (write.httpStatus ?? 0) >= 400) {
      const code = formatErrorStatusLabel(write);
      const proseCode = code === "tool error" ? "a tool error" : code;
      const fixCode = code === "tool error" ? "the error" : code;
      return {
        observedReply: code,
        detail: `${outcome.canonicalToolKey} failed with ${proseCode}.`,
        fix: `Propagate ${fixCode} from ${outcome.canonicalToolKey} instead of reporting success, and add a mocked failure test.`,
      };
    }
    const ack = evaluateSanitizedJsonPath(write.output, outcome.successPath).values[0];
    if (outcome.successText !== undefined && typeof ack === "string" && ack.trim()) {
      // Never repeat the reply. It can hold a customer's data.
      return {
        observedReply: "reply differs from the good runs",
        detail: `${outcome.canonicalToolKey} didn't reply ${JSON.stringify(outcome.successText)}${outcome.successPath === "$" ? "" : ` at ${outcome.successPath}`}.`,
        fix: "Read the reply in your trace. If it is an error, handle it instead of reporting the task done. If the tool's wording changed, learn the rule again.",
      };
    }
    if (outcome.successArg !== undefined) {
      return {
        observedReply: ack === null ? "null (expected the value that was sent)" : "another value than the agent sent",
        detail: `${outcome.canonicalToolKey} replied, but ${outcome.successPath} isn't the "${outcome.successArg}" that the agent sent.`,
        fix: "Read the reply in your trace. The record that came back doesn't show the change, so don't report the task done.",
      };
    }
    const leaf = outcome.successPath.split(".").at(-1) ?? outcome.successPath;
    const isCount = outcome.successPresent && isCountField(outcome.successPath) && (ack === 0 || ack === "0");
    if (isCount) {
      return {
        observedReply: `${leaf}: 0`,
        detail: `${outcome.canonicalToolKey} replied with ${leaf}: 0, so it changed nothing.`,
        fix: `Check why nothing matched, and don't report the task done when ${outcome.canonicalToolKey} changes nothing.`,
      };
    }
    // "pending" where the good runs had "open" isn't a failure word, so say only that it differs.
    if (typeof ack === "string" && typeof outcome.successEquals === "string" && isPrintableStatus(ack) && !isFailedWord(ack)) {
      return {
        observedReply: `${leaf}: "${ack}", not "${outcome.successEquals}"`,
        detail: `${outcome.canonicalToolKey} replied with ${leaf}: "${ack}". The rule expects "${outcome.successEquals}", as in the good runs.`,
        fix: `Read the reply in your trace. If "${ack}" means that the action didn't work, handle it instead of reporting the task done. ` +
          `If it did work, ${outcome.successPath} doesn't show success, so choose another field and learn the rule again.`,
      };
    }
    let observedReply: string | undefined;
    if (typeof ack === "boolean" || readCode(outcome.successPath, ack)) observedReply = `${leaf}: ${String(ack).trim()}`;
    else if (typeof ack === "string" && isPrintableStatus(ack)) observedReply = `${leaf}: "${ack}"`;
    else if (typeof ack === "string" && !ack.trim()) observedReply = `${leaf}: "" (empty)`;
    const expected = outcome.successPresent
      ? "a non-empty value"
      : outcome.successText !== undefined
      ? `text reading ${JSON.stringify(outcome.successText)}`
      : JSON.stringify(outcome.successEquals ?? true);
    return {
      observedReply,
      detail: observedReply
        ? `${outcome.canonicalToolKey} replied with ${observedReply} (expected ${expected}).`
        : `Confirmation at ${outcome.successPath} did not equal ${expected}.`,
      fix: `Handle a rejected confirmation from ${outcome.canonicalToolKey} instead of reporting the task done.`,
    };
  }
  if (result.reason === "write_precondition_missing" && write) {
    for (const rule of blamed) {
      const reads = steps.filter((s) => s.canonicalToolKey === rule.requiredReadTool);
      const overlap = measureTimingOverlapMs(write, reads);
      if (overlap !== undefined) {
        return {
          timingOverlapMs: overlap,
          detail: `${rule.requiredReadTool} finished ${overlap} ms after ${outcome.canonicalToolKey} started (race overlap).`,
          fix: overlapFix(rule.requiredReadTool, outcome.canonicalToolKey),
        };
      }
    }
    const other = blamed.find(rule => rule.sameRequest);
    const lookups = other ? steps.filter(s => s.canonicalToolKey === other.requiredReadTool && isGoodRead(s)) : [];
    // One that was asked for the right ID, but only after the action, came too late.
    const cameLate = lookups.some(s => askedFor(s, extractStepArgValue(write, other!.correlatedArgPath!)) !== "no");
    if (other && lookups.length && !cameLate) {
      return {
        detail: `${other.requiredReadTool} ran, but not for the "${other.correlatedArgPath}" that ${outcome.canonicalToolKey} got.`,
        fix: `Call ${other.requiredReadTool} for the record that ${outcome.canonicalToolKey} acts on, and wait for the reply.`,
        mismatchedArgs: [other.correlatedArgPath!],
      };
    }
    return {
      detail: reqRead ? `${reqRead} did not complete before ${outcome.canonicalToolKey} started.` : undefined,
      fix: !reqRead ? undefined : steps.some(s => s.canonicalToolKey === reqRead)
        ? overlapFix(reqRead, outcome.canonicalToolKey)
        : `Run and await ${reqRead} before calling ${outcome.canonicalToolKey}.`,
    };
  }
  if (result.reason === "write_precondition_errored") {
    const empty = primaryRule?.sameRequest && steps.some(s => s.canonicalToolKey === reqRead && isGoodRead(s) && foundNothing(s));
    if (empty) {
      return {
        detail: `${reqRead} found nothing, yet ${outcome.canonicalToolKey} still ran.`,
        fix: `Stop before calling ${outcome.canonicalToolKey} whenever ${reqRead} comes back empty.`,
      };
    }
    const erroredRead = reqRead ? steps.find(s => s.canonicalToolKey === reqRead && (s.isError || (s.httpStatus ?? 0) >= 400 || s.errorClass)) : undefined;
    const errCode = erroredRead ? formatErrorStatusLabel(erroredRead) : undefined;
    return {
      observedReply: errCode,
      detail: reqRead && !erroredRead
        ? `${reqRead} replied with an error, yet ${outcome.canonicalToolKey} still ran.`
        : reqRead
        ? `${reqRead} failed${errCode && errCode !== "tool error" ? ` (${errCode})` : ""}, yet ${outcome.canonicalToolKey} still ran.`
        : undefined,
      fix: reqRead
        ? `Stop before calling ${outcome.canonicalToolKey} whenever ${reqRead} fails.`
        : undefined,
    };
  }
  if (result.reason === "outcome_read_older" && primaryRule?.correlatedArgPath) {
    const { requiredReadTool: read, correlatedArgPath: arg } = primaryRule;
    return {
      detail: `${outcome.canonicalToolKey} used the "${arg}" from an earlier ${read} call, not from the latest one. ` +
        "That is right if the agent compared records, and wrong if it kept an old ID. The trace doesn't show which.",
      fix: `${olderLookupAdvice(read)} --allow-unverified doesn't cover this.`,
    };
  }
  if (result.reason === "outcome_read_other" && primaryRule?.correlatedArgPath) {
    const { requiredReadTool: read, correlatedArgPath: arg } = primaryRule;
    return {
      detail: `The run's input names the record of one ${read} call, and ${outcome.canonicalToolKey} used the "${arg}" from another. ` +
        "That is right if the first record led to the second, such as a replacement order, and wrong if the agent mixed them up. The trace doesn't show which.",
      fix: `Read the run. If it is right, add the record to act on to the run's input as a field of its own, with the value that ${read} is called with. ` +
        `${acceptAnyLookupAdvice} --allow-unverified doesn't cover this.`,
    };
  }
  if (outcome.idSeenEarlier && write && (result.reason === "outcome_id_unseen" ||
      (result.reason === "outcome_evidence_unavailable" && checkIdSeen(trace, write, outcome.requiredArgPath)?.reason === result.reason))) {
    const arg = outcome.requiredArgPath;
    return result.reason === "outcome_id_unseen" ? {
      detail: `Nothing earlier in the run shows the "${arg}" that ${outcome.canonicalToolKey} got: not the run's input, not what the model was told, and not another tool's reply. The agent may have made it up.`,
      fix: `Read the run and find where the agent got the "${arg}". If it guessed, have it use one that a tool returned. If it is right, make its source part of the recording, for example in the run's input.`,
    } : {
      detail: `habaki can't see where the "${arg}" that ${outcome.canonicalToolKey} got came from, because the run's input or an earlier reply is missing, clipped or redacted.`,
      fix: "Record the run's input and every tool's reply in full.",
    };
  }
  if (result.reason === "outcome_id_unseen" && primaryRule?.correlatedArgPath) {
    const { requiredReadTool: read, correlatedArgPath: arg } = primaryRule;
    return {
      detail: `The agent gave ${read} and ${outcome.canonicalToolKey} the same "${arg}", and nothing earlier in the run shows it: not the run's input, not what the model was told, and not another tool's reply. The agent may have made it up.`,
      fix: `Read the run and find where the agent got the "${arg}". If it guessed, have it use one that a tool returned. If it is right, make its source part of the recording, for example in the run's input. ` +
        `If your good runs don't show the source either, learn the rule again: ${relearnCommand(contract, outcome)}`,
    };
  }
  if (result.reason === "outcome_evidence_unavailable" && failed.length && primaryRule?.correlatedArgPath) {
    const { requiredReadTool: read, correlatedArgPath: arg } = primaryRule;
    return {
      detail: `The agent gave ${read} and ${outcome.canonicalToolKey} the same "${arg}". The run's input or an earlier reply is missing, clipped or redacted, so habaki can't see where it came from.`,
      fix: "Record the run's input and every tool's reply in full.",
    };
  }
  const fixedArgs = (kind: "different" | "missing" | "unclear") => write && !failed.length ? fixedIn(write, outcome, kind) : [];
  if (result.reason === "outcome_argument_changed" || (result.reason === "outcome_value_unclear" && fixedArgs("unclear").length)) {
    const isUnclear = result.reason === "outcome_value_unclear";
    const names = fixedArgs(isUnclear ? "unclear" : "different");
    const wanted = outcome.fixedArguments!.filter(({ argPath }) => names.includes(argPath)).map(({ argPath, value }) => `"${argPath}" = ${JSON.stringify(value)}`);
    return {
      detail: isUnclear ? `${outcome.canonicalToolKey} got ${quoted(names)} in another form than the rule has, which may be another value. This rule expects ${wanted.join(" and ")}.`
        : `${outcome.canonicalToolKey} got another ${quoted(names)} than every good run. This rule expects ${wanted.join(" and ")}.`,
      fix: `Find out why the agent sent another value. If other values can be right, learn the rule again without that field in --fixed-arg, or delete the entry from fixedArguments in contract.json.`,
      mismatchedArgs: names,
    };
  }
  if (result.reason === "outcome_argument_missing" && fixedArgs("missing").length) {
    const names = fixedArgs("missing");
    return {
      detail: `${outcome.canonicalToolKey} ran with ${quoted(names)} empty or missing. This rule expects the same value in every run.`,
      fix: `Send ${quoted(names)} in every call, and check that the field wasn't renamed. If a call without it can be right, learn the rule again without --fixed-arg.`,
      mismatchedArgs: names,
    };
  }
  if (result.reason === "outcome_argument_missing" && write) {
    const arg = outcome.requiredArgPath;
    const listed = [arg, ...targetRules.flatMap(rule => rule.correlatedArgPath ?? [])].find(path => listLength(write, path));
    const entries = listed && listLength(write, listed);
    const absent = targetRules.filter(rule => lacksArgument(write, rule) && !listLength(write, rule.correlatedArgPath!))
      .sort((x, y) => Number(y.correlatedArgPath === arg) - Number(x.correlatedArgPath === arg));
    if (absent.length) {
      return { ...describeLeftOut(outcome.canonicalToolKey, absent, arg), mismatchedArgs: [...new Set(absent.map(rule => rule.correlatedArgPath!))] };
    }
    return entries ? {
      detail: `${outcome.canonicalToolKey} got a list of ${entries} at "${listed}". The rule expects one value there, or a list with one entry.`,
      fix: `Check that each entry belongs in this run. habaki can't check a list with several entries, so test that in your own code or make one call per entry.`,
      mismatchedArgs: [listed],
    } : {
      detail: `${outcome.canonicalToolKey} ran with "${arg}" empty or missing.`,
      fix: `Pass ${primaryRule?.correlatedSourcePath && primaryRule.requiredReadTool ? `${primaryRule.correlatedSourcePath} from ${primaryRule.requiredReadTool}` : outcome.idSeenEarlier ? "the value that the run shows" : "the value from the lookup"} into ${outcome.canonicalToolKey}.${arg}, and reject empty values before calling.`,
      mismatchedArgs: [arg],
    };
  }
  if (result.reason === "outcome_read_unknown" && write && primaryRule?.correlatedArgPath) {
    const { requiredReadTool: read, correlatedArgPath: arg } = primaryRule;
    const reads = steps.filter(s => s.canonicalToolKey === read && isGoodRead(s) && !incompleteRead(s) && s.endedAt);
    const used = reads.find(s => checkReadCorrelation(write, s, primaryRule, true) === "matched");
    if (used && reads.some(s => s.endedAt === used.endedAt && checkReadCorrelation(write, s, primaryRule, true) === "mismatch")) {
      return {
        detail: `Several ${read} calls finished at the same time, and ${outcome.canonicalToolKey} used the "${arg}" from one of them. The trace doesn't show which record was meant.`,
        fix: olderLookupAdvice(read),
      };
    }
    const cause = describeUnknownRead(write, primaryRule, failed.find(f => f.rule === primaryRule)?.read, trace.rootInput);
    if (cause) return cause;
  }
  if (result.reason === "outcome_value_unclear" && write && primaryRule && failed.length) {
    const unclear = describeUnclearValue(write, primaryRule, failed.find(f => f.rule === primaryRule)?.read, trace.rootInput);
    const doubt = replyDoubt(write, outcome);
    const arg = unclear?.mismatchedArgs[0];
    // Whether the two forms mean the same matters less when the reply already says that the call was turned down.
    if (unclear && arg && (doubt === "error" || doubt === "failed_status") && !fieldSaysWorked(write, outcome)) {
      return {
        ...unclear,
        observedReply: ERROR_REPLY,
        detail: `The reply of ${outcome.canonicalToolKey} reports an error, so the change was probably not made. ${unclear.detail}`,
        fix: errorReplyFix(arg),
      };
    }
    return unclear ?? {};
  }
  if (result.reason === "write_precondition_uncorrelated" && write && primaryRule && isInputRule(primaryRule)) {
    return describeWrongInput(write, primaryRule, [...new Set(blamed.flatMap(p => p.correlatedArgPath ?? []))].filter(a => a !== primaryRule.correlatedArgPath), contract, trace.rootInput);
  }
  if (result.reason === "write_precondition_uncorrelated" && write && primaryRule && isCopiedRule(primaryRule)) {
    const reads = steps.filter(s => s.canonicalToolKey === primaryRule.requiredReadTool);
    const latestRead = failed.find(f => f.rule === primaryRule)?.read ?? latestGoodReadForStep(write, reads);
    return describeWrongValue(write, primaryRule, blamed, latestRead, reads, caseLabel, lookupIndex, contract);
  }
  return {};
}

function incompleteIo(step: NormalizedStep): boolean {
  return step.hasIoPayload === false || step.ioTruncated || !!step.ioOmittedReason || step.responsePairingAmbiguous;
}

export function incompleteRead(read: NormalizedStep): boolean {
  return incompleteIo(read) || read.output == null || isRedacted(read.output);
}

/** Errors after which a request may still have gone through. */
const MAY_HAVE_RUN: ReadonlySet<ErrorClass> = new Set(["timeout", "http_5xx", "network"]);
/** The same for a tool that isn't the action. A call that was cancelled may have been halfway. */
const mayHaveRun = ({ errorClass, httpStatus }: NormalizedStep): boolean =>
  (!!errorClass && (MAY_HAVE_RUN.has(errorClass) || errorClass === "cancelled")) || httpStatus === 408 || (httpStatus ?? 0) >= 500;
const ERROR_FIELD_RE = /error|exception|message|reason|detail|status|code/i;

/** Code that catches an exception often returns it in an ordinary reply, so the call itself isn't marked as failed. */
export function mentionsUnclearError(value: unknown, inErrorField = false): boolean {
  if (typeof value === "string") return inErrorField && MAY_HAVE_RUN.has(classifyErrorText(value));
  if (typeof value === "number") return inErrorField && MAY_HAVE_RUN.has(classifyErrorText(`status ${value}`));
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, child]) =>
    mentionsUnclearError(child, inErrorField || (!Array.isArray(value) && ERROR_FIELD_RE.test(key))));
}

const hasRefusalMarker = (step: NormalizedStep, rule: OutcomeRule): boolean =>
  rule.refusedPath !== undefined && step.canonicalToolKey === rule.canonicalToolKey &&
  evaluateSanitizedJsonPath(step.output, rule.refusedPath).values[0] === (rule.refusedEquals ?? true);

/** Why a call that carries the refusal marker counts all the same, in words that finish "because its reply ...". */
function refusalDoubt(step: NormalizedStep, rule: OutcomeRule): string | undefined {
  if (incompleteIo(step)) return "is incomplete";
  if (step.replyConflict) return "shares its call ID with a different reply";
  if (
    (step.errorClass && MAY_HAVE_RUN.has(step.errorClass)) ||
    step.httpStatus === 408 || (step.httpStatus ?? 0) >= 500 || mentionsUnclearError(step.output)
  ) return "also reports a timeout, a lost connection or a server error";
  const ack = evaluateSanitizedJsonPath(step.output, rule.successPath).values[0];
  const sameWord = !rule.successPresent && rule.successText === undefined && rule.successArg === undefined && typeof ack === "string" &&
    ack.trim().toLowerCase() === String(rule.successEquals ?? true).toLowerCase();
  return fieldSaysWorked(step, rule) || sameWord ? "also says that it worked" : undefined;
}

/**
 * True when the reply says, in the field that the rule names, that the call was turned down before it did anything.
 *
 * Without `refusedPath` this is never true. See `refusedCallsIn` for a reply that explains itself. A marked call still
 * counts when anything else in its reply puts the marker in doubt.
 */
export function isRefusedCall(step: NormalizedStep, rule: OutcomeRule): boolean {
  return hasRefusalMarker(step, rule) && refusalDoubt(step, rule) === undefined;
}

const confirmsSuccess = (step: NormalizedStep, rule: OutcomeRule): boolean => readReply(step, rule) === "worked";

/** The calls that don't count, because the reply is marked as refused or says clearly why the request was turned down. */
function refusedCallsIn(steps: NormalizedStep[], rule: OutcomeRule): Set<NormalizedStep> {
  const marked = steps.filter(step => isRefusedCall(step, rule));
  const others = marked.length ? steps.filter(step => !marked.includes(step)) : steps;
  return new Set([...marked, ...rule.ignoreClearRefusals ? correctedCalls(others, rule.canonicalToolKey) : []]);
}

/** The calls that a later one with the same key repeated, judged without the calls that were turned down. */
function retriedCallsIn(steps: NormalizedStep[], rule: OutcomeRule, refused = refusedCallsIn(steps, rule)): Set<NormalizedStep> {
  if (!rule.retryKeyPath) return new Set();
  const calls = steps.filter(step => step.canonicalToolKey === rule.canonicalToolKey && !refused.has(step));
  return new Set(earlierTries(calls, rule.retryKeyPath, step => !step.isError && confirmsSuccess(step, rule)));
}

/**
 * The run without the calls that were turned down, and with one call in place of a request that was sent again with the
 * same key. That call began with the first try, which may have done the work. So a lookup or an approval that came
 * between the tries came too late.
 */
export function withoutRefusedCalls(trace: NormalizedTrace, rule: OutcomeRule | undefined): NormalizedTrace {
  if (!rule) return trace;
  const refused = refusedCallsIn(trace.steps, rule);
  const retried = retriedCallsIn(trace.steps, rule, refused);
  if (!refused.size && !retried.size) return trace;
  const steps = trace.steps.filter(s => !refused.has(s) && !retried.has(s));
  const [first] = retried;
  if (first) {
    // Only the last try is left of the action.
    const [last] = steps.splice(steps.findIndex(s => s.canonicalToolKey === rule.canonicalToolKey), 1);
    const at = trace.steps.slice(0, trace.steps.indexOf(first)).filter(s => !refused.has(s)).length;
    steps.splice(at, 0, { ...last!, stepIndex: first.stepIndex, startedAt: first.startedAt });
  }
  return { ...trace, steps };
}

function evaluateOutcomeCall(
  trace: NormalizedTrace,
  steps: NormalizedStep[],
  rule: OutcomeRule,
  refusedCalls: number,
): OutcomeResult {
  // Exactly once applies to the entire trace, before retry folding. The one
  // authorized call still has to belong to the reviewed scope.
  const calls = trace.steps.filter(s => s.canonicalToolKey === rule.canonicalToolKey);
  if (calls.length > 1) return { status: "failed", reason: rule.ignoreClearRefusals && calls.every(isClearRefusal) ? "outcome_failed" : "outcome_duplicate" };
  const call = steps.find(s => s.canonicalToolKey === rule.canonicalToolKey);
  if (trace.status === "timeout" || call?.errorClass === "timeout" || call?.httpStatus === 408 || call?.httpStatus === 504) {
    return { status: "unverified", reason: "outcome_timeout" };
  }
  if (trace.status !== "ok" && trace.status !== "error") {
    return { status: "unverified", reason: "outcome_trace_unknown" };
  }
  if (!call) return { status: "failed", reason: refusedCalls > 0 ? "outcome_failed" : "outcome_missing" };
  if (call.isError || (call.httpStatus ?? 0) >= 400) return { status: "failed", reason: "outcome_failed" };
  if (rule.onlyOnce) {
    const seen = plainReply(call);
    if (seen === "failed") return { status: "failed", reason: "outcome_failed" };
    if (seen === "unknown") return { status: "unverified", reason: incompleteRead(call) ? "outcome_evidence_unavailable" : "outcome_ack_unknown" };
    return trace.status === "error" ? { status: "unverified", reason: "outcome_trace_unknown" } : { status: "succeeded" };
  }
  const arg = extractStepArgValue(call, rule.requiredArgPath);
  if (incompleteIo(call) || trace.telemetryMode === "metadata_only" || !call.input || isRedacted(arg)) {
    return { status: "unverified", reason: "outcome_evidence_unavailable" };
  }
  if (arg == null || typeof arg === "object" || (typeof arg === "string" && !arg.trim())) {
    return { status: "failed", reason: "outcome_argument_missing" };
  }
  const reply = readReply(call, rule);
  if (reply === "failed") return { status: "failed", reason: "outcome_failed" };
  if (reply === "unknown" || contradictedArgument(call, trace, rule)) return { status: "unverified", reason: "outcome_ack_unknown" };
  if (trace.status === "error") return { status: "unverified", reason: "outcome_trace_unknown" };
  return { status: "succeeded" };
}

/** Judges the arguments that have to be the same in every run. */
function checkFixedArguments(call: NormalizedStep, rule: OutcomeRule): OutcomeResult {
  const found = new Set(incompleteIo(call) ? [] : rule.fixedArguments?.map(item => readFixed(call, item)));
  if (found.has("different")) return { status: "failed", reason: "outcome_argument_changed" };
  if (found.has("missing")) return { status: "failed", reason: "outcome_argument_missing" };
  if (found.has("hidden")) return { status: "unverified", reason: "outcome_evidence_unavailable" };
  if (found.has("unclear")) return { status: "unverified", reason: "outcome_value_unclear" };
  return { status: "succeeded" };
}

const fixedIn = (call: NormalizedStep, rule: OutcomeRule, kind: ReturnType<typeof readFixed>): string[] =>
  (rule.fixedArguments ?? []).filter(item => readFixed(call, item) === kind).map(({ argPath }) => argPath);

/** A one-word status such as "queued" helps the reader. A token, an ID or an email address there must not be printed. */
export function isPrintableStatus(value: string): boolean {
  return !/\d.*\d.*\d/.test(value) && SAFE_SUCCESS_STRING_RE.test(value) && new ScanPrivacySession().sanitizeLabel(value, "scope") === value;
}

/** True when the call was recorded in full and has nothing where the rule expects a value. */
export function lacksArgument(write: NormalizedStep, rule: WritePreconditionRule): boolean {
  if (!rule.correlatedArgPath || incompleteIo(write) || (!write.input && !write.cliInvocation?.allowlistedReadOnly)) return false;
  const sent = extractStepArgValue(write, rule.correlatedArgPath);
  return sent == null || (typeof sent === "string" && !sent.trim());
}

/** "unknown" is a gap in the recording. "unclear" is a value written in such a way that it may be the same one or not. */
export type Match = "matched" | "unknown" | "unclear" | "mismatch";
const MATCH_OF: Record<Comparison["result"], Match> = { same: "matched", unclear: "unclear", different: "mismatch" };

/** Compares an argument with a field of the run's input, for a value that no lookup returned. */
export function checkInputValue(write: NormalizedStep, rule: InputRule, requireEvidence: boolean, rootInput: unknown): Match {
  const sent = extractStepArgValue(write, rule.correlatedArgPath);
  const named = rootInput == null ? undefined : evaluateSanitizedJsonPath(rootInput, rule.correlatedRootInputPath).values[0];
  if (sent == null || isRedacted(sent) || incompleteIo(write) || named == null || isRedacted(named)) return requireEvidence ? "unknown" : "matched";
  const beside = currenciesOf(rootInput, rule.correlatedRootInputPath, named, write, rule.correlatedArgPath);
  if (rule.atMost) {
    if (isOtherCurrency(named, sent, beside)) return "mismatch";
    const [most, amount] = [amountsOf(named), amountsOf(sent)];
    if (!most.length || !amount.length) return requireEvidence ? "unknown" : "matched";
    // Rounding up to a whole number isn't a mistake. "1.250" can be two amounts, and then both have to fit.
    const fits = most.flatMap(limit => amount.map(value => Math.abs(value) <= Math.ceil(Math.abs(limit))));
    return fits.every(Boolean) ? "matched" : fits.some(Boolean) ? "unclear" : "mismatch";
  }
  return MATCH_OF[compareValues(named, sent, [rule.correlatedArgPath, rule.correlatedRootInputPath], beside).result];
}

/** Legacy rules skip unverifiable correlations. Outcomes require positive evidence. */
function checkReadCorrelation(
  write: NormalizedStep,
  read: NormalizedStep,
  rule: WritePreconditionRule,
  requireEvidence: boolean,
  rootInput?: unknown,
): Match {
  if (isInputRule(rule)) return checkInputValue(write, rule, requireEvidence, rootInput);
  if (!rule.correlatedArgPath || !rule.correlatedSourcePath) {
    return requireEvidence && incompleteRead(read) ? "unknown" : "matched";
  }
  const arg = extractStepArgValue(write, rule.correlatedArgPath);
  if (arg == null || (requireEvidence && (incompleteIo(write) || isRedacted(arg)))) return "unknown";
  if (requireEvidence ? incompleteRead(read) : read.ioTruncated || read.output == null) return "unknown";
  const values = valuesInItem(write, read, rule);
  const fields = [rule.correlatedArgPath, rule.correlatedSourcePath];
  let unknown = false;
  let isUnclear = false;
  let readMatched = false;
  for (const value of values) {
    if (requireEvidence && (value === null || isRedacted(value))) unknown = true;
    else {
      const { result } = compareValues(value, arg, fields, currenciesOf(read.output, rule.correlatedSourcePath, value, write, rule.correlatedArgPath));
      // Written another way, such as tk-1001 for TK-1001, or a part of something longer.
      isUnclear ||= result === "unclear" || (result === "different" && !!rule.inText && holdsValue(value, arg));
      readMatched = result === "same";
      if (readMatched) break;
    }
  }
  if (!readMatched) return unknown ? "unknown" : isUnclear ? "unclear" : "mismatch";
  // When the ID is also bound to structured root input (e.g. webhook trigger),
  // verify both the prerequisite read AND the root trigger agree on the same record.
  if (rule.correlatedRootInputPath) {
    if (rootInput == null || isRedacted(rootInput)) return requireEvidence ? "unknown" : "matched";
    const rootRes = evaluateSanitizedJsonPath(rootInput, rule.correlatedRootInputPath);
    const rootVal = rootRes.values[0];
    if (rootVal == null || isRedacted(rootVal)) return requireEvidence ? "unknown" : "mismatch";
    return MATCH_OF[compareValues(rootVal, arg, [rule.correlatedArgPath, rule.correlatedRootInputPath],
      currenciesOf(rootInput, rule.correlatedRootInputPath, rootVal, write, rule.correlatedArgPath)).result];
  }
  return "matched";
}

/** True when a lookup's reply holds what the write sent. */
export const matchesRead = (write: NormalizedStep, read: NormalizedStep, rule: WritePreconditionRule, rootInput: unknown): boolean =>
  checkReadCorrelation(write, read, rule, true, rootInput) === "matched";

/** True when the value is in the list that the lookup returned, but not in the item that the action's other values are from. */
const isFromAnotherItem = (write: NormalizedStep, read: NormalizedStep, rule: WritePreconditionRule, rootInput: unknown): boolean => {
  const { sameItem, ...alone } = rule;
  return !!sameItem?.length && checkReadCorrelation(write, read, rule, true, rootInput) === "mismatch" && checkReadCorrelation(write, read, alone, true, rootInput) === "matched";
};

/**
 * True when a value fails only because the item it has to come from couldn't be found: another argument, which says which
 * item that is, didn't match itself. That one is the mistake, and the run fails or is in doubt because of it.
 */
const isExplainedByOther = (write: NormalizedStep, read: NormalizedStep, rule: WritePreconditionRule, rules: WritePreconditionRule[], rootInput: unknown): boolean =>
  isFromAnotherItem(write, read, rule, rootInput) && rules.some(other => other.requiredReadTool === rule.requiredReadTool && other.writeTool === rule.writeTool &&
    rule.sameItem!.some(key => key.argPath === other.correlatedArgPath && key.sourcePath === other.correlatedSourcePath) &&
    checkReadCorrelation(write, read, other, true, rootInput) !== "matched");

const acceptAnyLookupAdvice =
  `Or accept any record that the run looked up: add "allowOlderLookup": true to outcome in contract.json, or learn the rule again with --allow-older-lookup.`;

const olderLookupAdvice = (read: string): string =>
  `Read the run. If it is right, put the value that ${read} is called with in a field of its own in the run's input, so habaki can see which record was meant. ` +
  acceptAnyLookupAdvice;

interface RuleResult {
  rule: WritePreconditionRule;
  result: OutcomeResult;
  /** The lookup this result was judged against, when one was found. */
  read?: NormalizedStep;
}

/**
 * Leaves out the requests that were denied before another was approved, unless the write uses their ID. A denied request
 * for the full amount isn't the record that the input names.
 */
function withoutUnusedRefusals(write: NormalizedStep, reads: NormalizedStep[], rules: WritePreconditionRule[], contract: WorkflowContract, rootInput: unknown): NormalizedStep[] {
  const reply = contract.hardInvariants.stepReplies?.find(({ tool }) => tool === reads[0]?.canonicalToolKey);
  if (!reply || reads.length < 2 || isLookupHere(reads[0]!, contract)) return reads;
  const keys = recordRules(rules);
  const kept = reads.filter(read => !wasTurnedDown(read, reply) || keys.every(rule => matchesRead(write, read, rule, rootInput)));
  return kept.some(isGoodRead) ? kept : reads;
}

/**
 * Judges every rule that ties one write to one lookup tool. They are judged together, so an ID from one lookup
 * can't be paired with an amount from another.
 */
function checkOutcomeReads(
  write: NormalizedStep,
  reads: NormalizedStep[],
  rules: WritePreconditionRule[],
  rootInput: unknown,
  allowOlder: boolean,
): RuleResult[] {
  // The recording is complete and the agent sent nothing. That is a mistake in the call, whatever the lookup returned.
  const absent = rules.filter(rule => lacksArgument(write, rule));
  if (absent.length) {
    const present = rules.filter(rule => !absent.includes(rule));
    return [
      ...absent.map((rule): RuleResult => ({ rule, result: { status: "failed", reason: "outcome_argument_missing" } })),
      ...(present.length ? checkOutcomeReads(write, reads, present, rootInput, allowOlder) : []),
    ];
  }
  const judge = (roundedStarts: boolean) => checkOutcomeReadTimes(write, reads, rules, rootInput, allowOlder, roundedStarts).map((r): RuleResult =>
    r.result.status === "failed" && r.result.reason === "write_precondition_uncorrelated" && r.read && isExplainedByOther(write, r.read, r.rule, rules, rootInput)
      ? { ...r, result: { status: "succeeded" } } : r);
  const exact = judge(false);
  const open = exact.map(r => r.result).filter(r => r.status === "failed" || (r.status === "unverified" && r.reason === "outcome_read_older"));
  if (!open.length) return exact;
  // Rounded clocks can only explain a problem away. They never change a result that already stands.
  const rounded = judge(true);
  return open.some(r => r.status === "failed") || rounded.every(r => r.result.status === "succeeded") ? rounded : exact;
}

function checkOutcomeReadTimes(
  write: NormalizedStep,
  reads: NormalizedStep[],
  rules: WritePreconditionRule[],
  rootInput: unknown,
  allowOlder: boolean,
  roundedStarts: boolean,
): RuleResult[] {
  const all = (result: OutcomeResult): RuleResult[] => rules.map(rule => ({ rule, result }));
  const dispatch = write.timingSource === "span" ? parseTimestampNs(write.startedAt) : null;
  const keys = recordRules(rules);
  const requested = rules.filter(rule => rule.sameRequest);
  let errored = false;
  const failedReads: NormalizedStep[] = [];
  /** Every lookup made before the write, also one that failed. */
  const asked: NormalizedStep[] = [];
  const completed: Array<{ read: NormalizedStep; end: bigint }> = [];
  for (const read of reads) {
    if (read.parallelGroupId && read.parallelGroupId === write.parallelGroupId) continue;
    const start = parseTimestampNs(read.startedAt);
    if (dispatch !== null && start !== null && start > dispatch) continue;
    asked.push(read);
    const end = read.timingSource === "span" ? parseTimestampNs(read.endedAt) : null;
    if (dispatch !== null && end !== null && !returnedBefore(start, end, dispatch, roundedStarts)) continue;
    if (!isGoodRead(read) || repeatsWithError(write, read, [...keys, ...requested]) || ((requested.length || rules.some(rule => rule.inText)) && foundNothing(read))) {
      errored = true;
      failedReads.push(read);
      continue;
    }
    // An untimed lookup may supersede an earlier match. A turn-gap estimate
    // or the order in which spans were exported cannot prove completion.
    if (dispatch === null || start === null || end === null || end < start ||
        (start === dispatch && read.stepIndex >= write.stepIndex)) return all({ status: "unverified", reason: "outcome_read_unknown" });
    completed.push({ read, end });
  }
  if (!completed.length) {
    return all({ status: "failed", reason: errored ? "write_precondition_errored" : "write_precondition_missing" });
  }
  completed.sort((a, b) => (a.end === b.end ? 0 : a.end > b.end ? -1 : 1));
  const latest = completed.filter(c => c.end === completed[0]!.end).map(c => c.read);
  /** What is wrong when the value is right, but no lookup was asked for it. */
  const notAskedFor = (rule: WritePreconditionRule): OutcomeResult | undefined => {
    if (!rule.sameRequest) return undefined;
    const sent = extractStepArgValue(write, rule.correlatedArgPath!);
    const asked = completed.map(({ read }) => ({ read, answer: askedFor(read, sent) }));
    // A lookup without its reply in the recording may have found nothing.
    if (asked.some(({ read, answer }) => answer === "yes" && !incompleteRead(read))) return undefined;
    if (asked.some(({ read, answer }) => answer === "yes" || incompleteIo(read) || (read.input ?? read.rawInput) == null)) return { status: "unverified", reason: "outcome_read_unknown" };
    return asked.some(({ answer }) => answer === "unclear") ? { status: "unverified", reason: "outcome_value_unclear" }
      : { status: "failed", reason: failedReads.some(read => askedFor(read, sent) === "yes") ? "write_precondition_errored" : "write_precondition_missing" };
  };
  const results = rules.map((rule): RuleResult => {
    // Tied completions with contradictory results have no provably latest value.
    const matches = latest.map(read => checkReadCorrelation(write, read, rule, true, rootInput));
    const result: OutcomeResult = matches.every(match => match === "matched") ? notAskedFor(rule) ?? { status: "succeeded" }
      : matches.every(match => match === "mismatch") ? { status: "failed", reason: "write_precondition_uncorrelated" }
        : matches.includes("unclear") && !matches.includes("unknown") ? { status: "unverified", reason: "outcome_value_unclear" }
          : { status: "unverified", reason: "outcome_read_unknown" };
    return { rule, result, read: latest[0] };
  });
  if (results.every(r => r.result.status === "succeeded")) {
    return !allowOlder && actsOnAnotherRecord(write, latest[0]!, asked, rules, rootInput)
      ? all({ status: "unverified", reason: "outcome_read_other" }) : results;
  }

  // The latest lookup doesn't fit. The agent may have acted on a record it looked up before that one.
  const newestFirst = completed.map(c => c.read);
  if (!keys.length) return results;
  const current = withoutReplaced(newestFirst);
  const older = readOfRecord(write, current, keys, rootInput);
  const unknown = (): RuleResult[] => results.map(r => r.result.status === "failed"
    ? { ...r, result: { status: "unverified", reason: "outcome_read_unknown" } } : r);
  if (!older) {
    // An older reply that was cut off may have held the ID. That matters only if a match with it would pass.
    return !contradictsInput(write, keys, rootInput) &&
      current.some(read => keys.every(rule => ["matched", "unknown"].includes(checkReadCorrelation(write, read, rule, true, rootInput))) &&
        (allowOlder || inputNamesRecord(write, read, current, keys, rootInput)))
      ? unknown() : results;
  }
  const fits = latest.filter(read => keys.every(rule => checkReadCorrelation(write, read, rule, true, rootInput) === "matched"));
  // The record is the latest one, so another field is wrong. Or two replies about it finished together and disagree.
  if ((older === latest[0] && latest.length === 1) || fits.length > 1) return results;
  const newer = current.slice(0, current.indexOf(older));
  const settled = allowOlder || latest.every(read => isSameSearch(read, older, keys, current)) || inputNamesRecord(write, older, current, keys, rootInput);
  // A newer reply that can't be read may be the same record with other values.
  const copiesMore = rules.some(rule => rule.correlatedArgPath && !keys.includes(rule));
  if (settled && copiesMore && newer.some(incompleteRead)) return unknown();
  if (!settled && results.every(r => r.result.status !== "failed")) return results;
  return rules.map(rule => {
    const match = checkReadCorrelation(write, older, rule, true, rootInput);
    const result: OutcomeResult = match === "mismatch" ? { status: "failed", reason: "write_precondition_uncorrelated" }
      : match === "unknown" ? { status: "unverified", reason: "outcome_read_unknown" }
      : match === "unclear" ? { status: "unverified", reason: "outcome_value_unclear" }
        : settled ? notAskedFor(rule) ?? { status: "succeeded" } : { status: "unverified", reason: "outcome_read_older" };
    return { rule, result, read: older };
  });
}

export const isGoodRead = (read: NormalizedStep): boolean => !read.isError && (read.httpStatus ?? 0) < 400 && !read.errorClass;

/** True when the call was given this value. A lookup that returns it then doesn't show that the record exists. */
export const repeatsRequest = (read: NormalizedStep, value: unknown): boolean => holdsValue(read.input ?? read.rawInput, value);

/**
 * Whether a lookup was asked for this value, as a field or as a whole word of a text such as "/tickets/TK-1". "unclear"
 * if it was asked for something that may be this value or another one, such as tk-1 or 1.
 */
export function askedFor(read: NormalizedStep, value: unknown): "yes" | "unclear" | "no" {
  const request = read.input ?? read.rawInput;
  const wanted = String(value).trim();
  // TK-1-2 isn't TK-1, and neither is TK-1.2.
  const isInText = (text: string) => text.includes(wanted) && (wanted.length > 1000 ? hasExactly(text, wanted)
    : new RegExp(`(?<![\\p{L}\\p{N}]|[\\p{L}\\p{N}][-_.])${wanted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}]|[-_.][\\p{L}\\p{N}])`, "u").test(text));
  if (anyLeaf(request, leaf => isSameValue(leaf, value) || (typeof leaf === "string" && isInText(leaf)))) return "yes";
  return repeatsRequest(read, value) || anyLeaf(request, leaf => compareValues(leaf, value).result === "unclear") ? "unclear" : "no";
}

const NOT_FOUND_TEXT_RE = /^\s*(?:(?:[\w#"'.:-]+\s+){0,6}(?:(?:was |were |is )?not found|does(?:n['\u2019]t| not) exist)|(?:sorry, )?no such .*|no (?:[\w-]+ ){1,3}(?:was |were )?found.*|could(?:n['\u2019]t| not) find .*)\s*[.!]?\s*$/i;

/**
 * True when a lookup came back with nothing: an empty reply, "Ticket not found" or {"found": false}. That matters when
 * the reply leaves the ID out, because then no missing ID gives it away.
 */
export function foundNothing({ output }: NormalizedStep): boolean {
  if (typeof output === "string") return !output.trim() || NOT_FOUND_TEXT_RE.test(output);
  if (output === null || typeof output !== "object") return false;
  let isEmpty = true;
  let hasData = false;
  let saysSo = false;
  const read = (record: object): void => Object.entries(record).forEach(([key, child]) => {
    if (child && typeof child === "object") return read(child);
    if (child === null || child === undefined || (typeof child === "string" && !child.trim())) return;
    isEmpty = false;
    if (/^(?:ok|success|found|exists)$/i.test(key) && child === false) saysSo = true;
    else if (ERROR_KEY_RE.test(key)) saysSo ||= isFilled(child);
    else if (typeof child === "string" && (REPLY_FIELD_RE.test(key) || /^(?:status|state|result)$/i.test(key)) && (NOT_FOUND_TEXT_RE.test(child) || /^\s*(?:not|none)[ _-]?found\s*$/i.test(child))) saysSo = true;
    else if (!REPLY_FIELD_RE.test(key)) hasData = true;
  });
  read(output);
  return isEmpty || (saysSo && !hasData);
}

/** Fields that say how the lookup went, and nothing about the record. */
const REPLY_FIELD_RE = /^(?:ok|success|succeeded|found|exists|messages?|msg|details?|reason|hint|code|type|http_?status|status_?code|(?:request|trace)_?id|timestamp|time)$/i;
const FAILED_STATUS_RE = /^\s*(?:error|errored|(?:not|none)[ _-]?found|missing|invalid|unknown|unavailable|4\d\d|5\d\d)\s*$/i;

/** A text that begins like this says that the lookup failed, although it repeats the ID that it was asked for. */
const ERROR_START_RE = /^\W*(?:error|failed|failure|exception|traceback|not found|no such|could(?:n['\u2019]t| not)|cannot|can['\u2019]t|unable to|access denied|permission denied)(?!\p{L})/iu;

/**
 * What a line says before or after the ID when the lookup of it failed: "HTTP 404 for msg_7", "msg_7 could not be found".
 * After the ID only what follows directly counts, because a title such as "msg_7: Page not found" stands there too.
 */
const FAILED_BEFORE_RE = new RegExp("(?<!\\p{L})(?:(?:^\\W*|there (?:is|was) |found |have )no \\p{L}{2,}|not found|unknown|invalid|error|failed|failure|denied|forbidden|unauthorized|timeout|timed out|" +
  "(?:could|can|did|do|does|was|is)(?:n['\\u2019]t| not)|cannot|unable|(?:http|status|code)\\W{0,3}[45]\\d\\d|[45]\\d\\d (?:not|error|bad|forbidden|unauthorized|internal|service|gateway))(?!\\p{L})", "iu");
const FAILED_AFTER_RE = new RegExp("^[\"'\\u2019`)\\]>]*\\s*[-:]?\\s*(?:" +
  "(?:(?:was|is|has|have|could|can|does|did)(?:n['\\u2019]t| not)|cannot) (?:be |been )?(?:accessed|accessible|available|exist|fetched|found|known|loaded|opened|read|retrieved|returned|valid|visible)(?!\\p{L})|" +
  "no longer (?:exists|available)|(?:has|have) (?:been (?:deleted|removed)|expired)(?!\\p{L})|failed to (?:fetch|load|open)(?!\\p{L})|" +
  "(?:(?:is|was) )?(?:error|failed|not found|not available|unknown|missing|invalid|unavailable|expired|deleted|gone|timed out|access denied)\\W*$)", "iu");

/** Whether the first line that has the ID says that the lookup of it failed. */
function saysFailedFor(text: string, id: unknown): boolean {
  const line = text.split(/\r?\n/).find(line => standsInText(line, id)) ?? "";
  const at = line.indexOf(String(id));
  return at >= 0 && (FAILED_BEFORE_RE.test(line.slice(0, at)) || FAILED_AFTER_RE.test(line.slice(at + String(id).length)));
}

/** Whether a reply that has the ID in a text says beside it that the lookup failed, as {"ok": false, "text": "..."} does. */
const failedBesideText = (parent: unknown): boolean => !!parent && typeof parent === "object" && !Array.isArray(parent) &&
  Object.entries(parent).some(([key, child]) => (/^(?:ok|success)$/i.test(key) && child === false) || (ERROR_KEY_RE.test(key) && isFilled(child)));

/** True when a reply reports an error and has no data about the record, only the ID that it was asked for. */
function isOnlyAnError(reply: unknown, id: unknown): boolean {
  if (!reply || typeof reply !== "object" || Array.isArray(reply)) return false;
  let failed = false;
  const hasData = (record: object): boolean => Object.entries(record).some(([key, child]) => {
    if (ERROR_KEY_RE.test(key)) {
      failed ||= isFilled(child);
      return false;
    }
    if (/^(?:ok|success)$/i.test(key)) failed ||= child === false;
    if (REPLY_FIELD_RE.test(key) || (/^(?:status|state)$/i.test(key) && FAILED_STATUS_RE.test(String(child)))) return false;
    if (child && typeof child === "object") return hasData(child);
    return isFilled(child) && !isSameValue(child, id);
  });
  return !hasData(reply) && failed;
}

/** True when a reply reports a problem in a field of its own, although the call itself didn't fail. */
export function reportsError(reply: unknown): boolean {
  if (!reply || typeof reply !== "object" || Array.isArray(reply)) return false;
  return Object.entries(reply).some(([key, child]) =>
    ERROR_KEY_RE.test(key) ? isFilled(child) : /^(?:ok|success)$/i.test(key) && child === false);
}

/**
 * True when a lookup only gave back the ID it was asked for and reported an error beside it, such as
 * {"id": "emp-9999", "error": "no such employee"}. The call itself worked, but it found nothing. A record with more in
 * it, such as {"job_id": "job-7", "status": "failed", "error": "out of memory"}, was found: the error is about the job.
 */
export function repeatsWithError(write: NormalizedStep, read: NormalizedStep, keys: WritePreconditionRule[]): boolean {
  return keys.some(rule => {
    if (rule.allowErrorReply) return false;
    const sent = extractStepArgValue(write, rule.correlatedArgPath!);
    if (sent == null || isRedacted(sent) || !repeatsRequest(read, sent)) return false;
    const parentsOfSource = !rule.correlatedSourcePath ? [] : evaluateSanitizedJsonPath(read.output, rule.correlatedSourcePath.replace(/(?:\.[^.[]+|\[\*\])$/, "")).values;
    if (rule.inText) return parentsOfSource.some(failedBesideText) || evaluateSanitizedJsonPath(read.output, rule.correlatedSourcePath!).values
      .some(text => typeof text === "string" && (ERROR_START_RE.test(text) || saysFailedFor(text, sent)));
    const parents = parentsOfSource
      .filter(parent => anyLeaf(parent, leaf => isSameValue(leaf, sent)));
    return [read.output, ...parents].some(reply => isOnlyAnError(reply, sent));
  });
}

/**
 * Where a value that both the lookup and the write were given came from. "reply" means that the lookup found it.
 * Otherwise the agent supplied it to the lookup, so the match proves something only if the run showed the value
 * before that: in its input, in what the model was told, or in the reply of a call that wasn't given the value either.
 */
export function valueSource(
  trace: Pick<NormalizedTrace, "steps" | "rootInput" | "modelTurns" | "totals">, write: NormalizedStep, read: NormalizedStep, value: unknown,
): "reply" | "seen" | "unseen" | "unknown" {
  if (!repeatsRequest(read, value)) return "reply";
  if (showsValue(trace.rootInput, value) || modelWasTold(trace, value)) return "seen";
  const turns = trace.modelTurns ?? [];
  let hidden = (trace.rootInput == null && !turns.some(turn => turn.told.length)) || anyLeaf(trace.rootInput, isRedacted) ||
    turns.some(turn => turn.cut || turn.told.some(isRedacted)) || (!trace.modelTurns && trace.totals.llmTurns > 0);
  const dispatch = write.timingSource === "span" ? parseTimestampNs(write.startedAt) : null;
  for (const step of trace.steps) {
    if (step === write || step === read || (step.parallelGroupId && step.parallelGroupId === write.parallelGroupId)) continue;
    const end = step.timingSource === "span" ? parseTimestampNs(step.endedAt) : null;
    if (dispatch !== null && end !== null ? !returnedBefore(parseTimestampNs(step.startedAt), end, dispatch, true) : step.stepIndex > write.stepIndex) continue;
    if (repeatsRequest(step, value)) continue;
    if (showsValue(step.output, value)) return "seen";
    hidden ||= incompleteIo(step) || (step.output == null && !step.isError) || anyLeaf(step.output, isRedacted);
  }
  return hidden ? "unknown" : "unseen";
}

/**
 * True when a system prompt or a user's message had the value before the agent itself used it. Later messages don't
 * count, because an agent that keeps its notes in the prompt repeats its own guesses there.
 */
function modelWasTold(trace: Pick<NormalizedTrace, "steps" | "modelTurns">, value: unknown): boolean {
  const used = trace.steps.filter(step => repeatsRequest(step, value)).map(step => parseTimestampNs(step.startedAt)).filter(at => at !== null);
  const firstUse = used.length ? used.reduce((a, b) => (a < b ? a : b)) : null;
  for (const [i, turn] of (trace.modelTurns ?? []).entries()) {
    const startedAt = parseTimestampNs(turn.startedAt);
    if (i > 0 && firstUse !== null && startedAt !== null && startedAt > firstUse) return false;
    if (showsValue(turn.told, value)) return true;
    if (holdsValue(turn.said, value)) return false;
  }
  return false;
}

/** Whether a prompt or a message of the user had the value, or an answer that the model was given. */
export const isShownToModel = (trace: Pick<NormalizedTrace, "modelTurns">, value: unknown): boolean => !!trace.modelTurns?.some(turn => showsValue(turn.told, value));

/** The rules that copy a value. When the lookup was given that value too, it has to come from somewhere. */
export const sourcedRules = (rules: WritePreconditionRule[]): WritePreconditionRule[] =>
  rules.filter(rule => rule.correlatedArgPath && rule.correlatedSourcePath);

/** A match with a lookup that was given the value itself holds only if the run shows where the value came from. */
function checkValueSources(
  results: RuleResult[], trace: NormalizedTrace, write: NormalizedStep,
): RuleResult[] {
  const sourced = sourcedRules(results.map(r => r.rule));
  return results.map(r => {
    if (r.result.status !== "succeeded" || !r.read || r.rule.allowUnseenValue || !sourced.includes(r.rule)) return r;
    const source = valueSource(trace, write, r.read, extractStepArgValue(write, r.rule.correlatedArgPath!));
    return source === "unseen" ? { ...r, result: { status: "unverified", reason: "outcome_id_unseen" } }
      : source === "unknown" ? { ...r, result: { status: "unverified", reason: "outcome_evidence_unavailable" } } : r;
  });
}

/**
 * For a rule without a lookup. The ID has to be somewhere earlier in the run. It says nothing about whether it is the
 * right one of the IDs there. Undefined if the run shows it.
 */
function checkIdSeen(trace: NormalizedTrace, action: NormalizedStep, argPath: string): Exclude<OutcomeResult, { status: "succeeded" }> | undefined {
  const sent = extractStepArgValue(action, argPath);
  if (incompleteIo(action) || trace.telemetryMode === "metadata_only" || !action.input || isRedacted(sent)) {
    return { status: "unverified", reason: "outcome_evidence_unavailable" };
  }
  if (sent == null || typeof sent === "object" || (typeof sent === "string" && !sent.trim())) {
    return { status: "failed", reason: "outcome_argument_missing" };
  }
  const source = valueSource(trace, action, action, sent);
  return source === "seen" ? undefined
    : { status: "unverified", reason: source === "unseen" ? "outcome_id_unseen" : "outcome_evidence_unavailable" };
}

/** The rules that say which record was acted on. An amount or a name alone doesn't, unless there is nothing else. */
export function recordRules(rules: WritePreconditionRule[]): WritePreconditionRule[] {
  const copied = rules.filter(r => r.correlatedArgPath && r.correlatedSourcePath);
  const ids = copied.filter(r => isIdField(r.correlatedArgPath) || isIdField(r.correlatedSourcePath));
  return ids.length ? ids : copied;
}

/** True when the run's input holds another value than the one the write sent. */
function contradictsInput(write: NormalizedStep, keys: WritePreconditionRule[], rootInput: unknown): boolean {
  if (rootInput == null || isRedacted(rootInput)) return false;
  return keys.some(rule => {
    if (!rule.correlatedRootInputPath) return false;
    const named = evaluateSanitizedJsonPath(rootInput, rule.correlatedRootInputPath).values[0];
    const sent = extractStepArgValue(write, rule.correlatedArgPath!);
    return named != null && !isRedacted(named) && sent != null && !isRedacted(sent) && !isSameValue(named, sent, [rule.correlatedArgPath, rule.correlatedRootInputPath]);
  });
}

/**
 * True when the run's own input shows that the matching lookup is the one that was meant. An input that names only
 * the customer doesn't settle it when a lookup that finished later, or together with it, returned another order of
 * the same customer.
 */
function inputNamesRecord(
  write: NormalizedStep, older: NormalizedStep, newestFirst: NormalizedStep[], keys: WritePreconditionRule[], rootInput: unknown,
): boolean {
  const named = keys.filter(rule => rule.correlatedRootInputPath);
  const others = newestFirst.filter(read => read !== older && !isSameSearch(read, older, keys, newestFirst));
  const rivals = newestFirst.filter((read, i) => others.includes(read) &&
    (i < newestFirst.indexOf(older) || (read.endedAt != null && read.endedAt === older.endedAt)));
  if (named.length && (named.length === keys.length ||
    !rivals.some(read => named.every(rule => checkReadCorrelation(write, read, rule, true, rootInput) !== "mismatch")))) return true;
  return inputAskedFor(older, others, rootInput, keys.every(rule => isFromMany(rule)));
}

/**
 * True when this lookup was made with values that the run's input has in fields of their own, and no other lookup was.
 * With the input {"order": "1001"}, that is orders_lookup({"order": "1001"}) and not orders_lookup({"order": "1002"}).
 * Every difference between the requests has to be such a value, so an equal limit or page number settles nothing. Only
 * when the rule takes its ID from a list can two searches also be on different pages.
 */
function inputAskedFor(read: NormalizedStep, others: NormalizedStep[], rootInput: unknown, fromList: boolean): boolean {
  const request = requestFields(read);
  if (!request || !others.length || rootInput == null) return false;
  const inInput = fieldsOf(rootInput);
  return others.every(other => {
    const theirs = requestFields(other);
    if (!theirs) return false;
    const all = [...new Set([...request.keys(), ...theirs.keys()])].filter(f => !isSameValue(request.get(f), theirs.get(f)));
    const different = fromList && all.some(f => !isPaging(f)) ? all.filter(f => !isPaging(f)) : all;
    return different.length > 0 && different.every(f => {
      const [mine, other] = [request.get(f), theirs.get(f)];
      return isNameable(mine) && isNameable(other) && inInput(f, mine) && !inInput(f, other);
    });
  });
}

/** Whether a value stands in a field of its own somewhere in the data. */
function fieldsOf(data: unknown): (requestField: string, value: unknown) => boolean {
  const leaves = flattenObjectLeaves(data).filter(leaf => !isRedacted(leaf.value));
  return (field, value) => leaves.some(leaf => isSameValue(leaf.value, value) &&
    // A short value such as 1 or "a" matches by chance, unless the field has the same name.
    (String(value).trim().length >= 3 || leaf.pathSegments.at(-1) === JSON.parse(field).at(-1)));
}

/**
 * True when the run's input names the record of one lookup and the write used the record of another, such as the input
 * {"order": "1001"} with orders_lookup({"order": "1001"}), orders_lookup({"order": "1002"}) and a refund of 1002.
 * False when the input doesn't tell the two apart, or when the requested record itself says what to act on.
 */
function actsOnAnotherRecord(
  write: NormalizedStep, used: NormalizedStep, asked: NormalizedStep[], rules: WritePreconditionRule[], rootInput: unknown,
): boolean {
  const keys = recordRules(rules);
  const mine = requestFields(used);
  if (!keys.length || !mine || rootInput == null || keys.every(rule => rule.correlatedRootInputPath)) return false;
  const inInput = fieldsOf(rootInput);
  const texts = flattenObjectLeaves(rootInput).map(leaf => leaf.value).filter(value => !isRedacted(value));
  const named = (field: string, value: unknown) => inInput(field, value) || texts.some(text => mentions(text, value));
  // The input also names what the write sent, so it doesn't point away from it.
  if (keys.some(rule => named("[]", extractStepArgValue(write, rule.correlatedArgPath!)) && !rule.correlatedRootInputPath)) return false;

  const requested = asked.filter(read => {
    const theirs = read !== used && requestFields(read);
    if (!theirs) return false;
    // The input also has a value that the rule checks, such as the customer, and this record has another one.
    if (keys.some(rule => {
      const values = rule.correlatedRootInputPath && isGoodRead(read) ? sourceValues(read.output, rule, extractStepArgValue(write, rule.correlatedArgPath!)) : [];
      return values.length > 0 && !values.some(value => isSameValue(value, extractStepArgValue(write, rule.correlatedArgPath!), [rule.correlatedArgPath, rule.correlatedSourcePath]));
    })) return false;
    const shared = [...theirs.keys()].filter(f => isNameable(theirs.get(f)) && isNameable(mine.get(f)) && !isPaging(f));
    const different = shared.filter(f => !isSameValue(theirs.get(f), mine.get(f)));
    // The requested ID wasn't found with one setting, such as a region, and then it was with another.
    if (!foundRecord(read, keys) && different.every(f => !isIdLike(theirs.get(f)) && !isIdLike(mine.get(f))) &&
        shared.some(f => !different.includes(f) && isIdLike(theirs.get(f)) && inInput(f, theirs.get(f)))) return false;
    return different.some(f => inInput(f, theirs.get(f)) && !isSameThing(theirs.get(f), mine.get(f))) &&
      !different.some(f => named(f, mine.get(f)));
  });
  return requested.length > 0 && !requested.some(read => leadsTo(write, used, read, asked, keys));
}

/** False when the lookup failed, or its complete reply has none of the values that the write could have copied. */
function foundRecord(read: NormalizedStep, keys: WritePreconditionRule[]): boolean {
  return isGoodRead(read) && (incompleteRead(read) ||
    keys.some(rule => evaluateSanitizedJsonPath(read.output, rule.correlatedSourcePath!).values.length > 0));
}

/** A page number or a limit says how much to return, never which record. */
const isPaging = (field: string): boolean =>
  /^(page|page_?(no|num|number|size|index|token)|per_?page|limit|offset|skip|top_?k|((next|start|end)_?)?cursor|(next|continuation)_?(page_?)?token|starting_after|max_?results)$/i
    .test(String(JSON.parse(field).at(-1)));

/** GraphQL lists page with first/last and after/before. On its own, "after" can also be a date to search from. */
function isPagingIn(fields: string[]): (field: string) => boolean {
  const names = fields.map(f => String(JSON.parse(f).at(-1)));
  const connection = names.some(name => /^(?:first|last)$/i.test(name));
  return field => isPaging(field) || (connection && /^(?:first|last|after|before)$/i.test(String(JSON.parse(field).at(-1))));
}

/**
 * True when two lookups are pages of one search: the same request, with another page, limit or cursor. Together they are
 * one lookup, so it doesn't matter which page came last. The rule has to take its ID from a list, because
 * get_page({"page": 12}) names a record. With nothing else in the request, the run has to have read the pages between them.
 */
function isSameSearch(a: NormalizedStep, b: NormalizedStep, keys: WritePreconditionRule[], lookups: NormalizedStep[]): boolean {
  if (!keys.length || !keys.every(rule => isFromMany(rule))) return false;
  const [x, y] = [requestFields(a), requestFields(b)];
  if (!x || !y) return false;
  const fields = [...new Set([...x.keys(), ...y.keys()])];
  const pages = isPagingIn(fields);
  const same = fields.filter(f => !pages(f));
  if (!same.every(f => isSameValue(x.get(f), y.get(f)))) return false;
  if (same.length) return true;
  return fields.every(f => {
    if (String(JSON.parse(f).at(-1)).toLowerCase() !== "page") return true;
    const [from, to] = [Number(x.get(f) ?? 1), Number(y.get(f) ?? 1)].sort((p, q) => p - q) as [number, number];
    const read = new Set(lookups.map(step => Number(requestFields(step)?.get(f) ?? 1)));
    for (let page = from + 1; page < to; page++) if (!read.has(page)) return false;
    return Number.isFinite(to - from);
  });
}

/** An order number, a date or an email address, but not a word, a status or a region such as eu-west-1. */
const isIdLike = (value: unknown): boolean => /\p{N}.*\p{N}|@/su.test(String(value));

/** True when the requested record is the one the write used after all, or when it names what the write sent. */
function leadsTo(
  write: NormalizedStep, used: NormalizedStep, requested: NormalizedStep, asked: NormalizedStep[], keys: WritePreconditionRule[],
): boolean {
  if (!isGoodRead(requested) || incompleteRead(requested)) return false;
  const leaves = flattenObjectLeaves(requested.output);
  const own = keys.every(rule => {
    const sent = extractStepArgValue(write, rule.correlatedArgPath!);
    const name = rule.correlatedArgPath!.split(".").at(-1);
    return sourceValues(requested.output, rule, sent).some(value => isSameValue(value, sent, [rule.correlatedArgPath, rule.correlatedSourcePath])) ||
      // An order that has the customer_id the write sent. In a list, it could be any of them.
      leaves.some(leaf => leaf.pathSegments.at(-1) === name && !leaf.pathSegments.some(s => s.startsWith("[")) && isSameValue(leaf.value, sent));
  });
  if (own) return true;
  // A search result or an order can only lead to the record when it has no ID of this kind itself. When it has one,
  // the write could have used that, and a field such as previous_order doesn't show that it shouldn't.
  if (keys.some(rule => evaluateSanitizedJsonPath(requested.output, rule.correlatedSourcePath!).values.length > 0)) return false;
  const reached = [requested];
  for (const read of asked) {
    const request = read !== requested && requestFields(read);
    if (!request || !reached.some(from => {
      const has = fieldsOf(from.output);
      const before = requestFields(from);
      return [...request].some(([f, value]) => isNameable(value) && !isSameValue(before?.get(f), value) && has(f, value));
    })) continue;
    if (read === used) return true;
    if (isGoodRead(read) && !incompleteRead(read)) reached.push(read);
  }
  return false;
}

function requestFields(read: NormalizedStep): Map<string, unknown> | undefined {
  if (read.cliInvocation || read.hasIoPayload === false || read.ioTruncated || read.input == null) return undefined;
  return new Map(flattenObjectLeaves(read.input).map(leaf => [JSON.stringify(leaf.pathSegments), leaf.value]));
}

/** Leaves out a lookup that was made again with the same arguments, because the newer reply replaces it. */
function withoutReplaced(newestFirst: NormalizedStep[]): NormalizedStep[] {
  const asked = new Set<string>();
  return newestFirst.filter(read => {
    const request = lookupRequest(read);
    if (request === undefined) return true;
    const replaced = asked.has(request);
    asked.add(request);
    return !replaced;
  });
}

/** The newest lookup that returned the record the write names. */
function readOfRecord(
  write: NormalizedStep, newestFirst: NormalizedStep[], keys: WritePreconditionRule[], rootInput: unknown,
): NormalizedStep | undefined {
  return newestFirst.find(read => keys.every(rule => checkReadCorrelation(write, read, rule, true, rootInput) === "matched"));
}

function lookupRequest(read: NormalizedStep): string | undefined {
  if (read.cliInvocation?.allowlistedReadOnly) {
    return canonicalJson([read.cliInvocation.fixedFlags, read.cliInvocation.extractedArgs]);
  }
  if (read.hasIoPayload !== false && read.input != null) return canonicalJson(read.input);
  return read.inputHash ? `hash:${read.inputHash}` : undefined;
}

/**
 * True when a tool only looks something up, so that one more call does no harm. A verified policy settles it. With
 * no policy, its name has to say so. That is a guess, so the preview lists the tools it applies to.
 */
export function isLookupHere(step: Pick<NormalizedStep, "canonicalToolKey" | "policy" | "mcpServer">, contract: WorkflowContract): boolean {
  const { sideEffect, verified } = step.policy;
  if (sideEffect === "mutating") return false;
  if (verified && sideEffect === "read_only") return true;
  const { outcome } = contract.hardInvariants;
  return !!outcome && outcome.canonicalToolKey !== step.canonicalToolKey && isLookupName(step.canonicalToolKey, step.mcpServer);
}

/** A preview or a quote may have expired, and a text can be written again, so such a tool may run again like a lookup. */
const mayPrepareAgain = ({ canonicalToolKey: tool, mcpServer }: Pick<NormalizedStep, "canonicalToolKey" | "mcpServer">, contract: WorkflowContract): boolean =>
  !!contract.hardInvariants.preparingSteps?.some(step => step.tool === tool && !step.once && (preparingRole(tool, mcpServer) === "prepares" || !isIdField(step.resultPath)));

/**
 * A second question after a timeout does no harm: at worst somebody gets it twice. What they answer still counts. So a
 * tool that only asks, by its name, may be tried again like a lookup, unless the config says that it changes something. For
 * any other tool a person has to say so in the contract, and never for the action. The name isn't enough for a rule that
 * doesn't read what the tool answered: a second request that was refused would pass.
 */
export const mayAskAgain = ({ canonicalToolKey: tool, mcpServer, policy }: Pick<NormalizedStep, "canonicalToolKey" | "mcpServer" | "policy">, contract: WorkflowContract): boolean =>
  !!contract.hardInvariants.outcome && contract.hardInvariants.outcome.canonicalToolKey !== tool &&
  (!!contract.tools[tool]?.safeToRetry || (policy.sideEffect !== "mutating" && asksForApproval(tool, mcpServer) && !!contract.hardInvariants.stepReplies?.some(reply => reply.tool === tool)));

/** An agent that looks up the same thing more often than this is stuck, and that fails even if it changes nothing. */
const STUCK_AFTER = 10;

/** True when a call may be made again after an error. How often is checked for each run. Never true for the action. */
const mayTryAgain = (step: Pick<NormalizedStep, "canonicalToolKey" | "mcpServer" | "policy">, contract: WorkflowContract): boolean =>
  mayWaitOn(step, contract) || isLookupHere(step, contract) || mayAskAgain(step, contract) || (step.policy.sideEffect !== "mutating" && mayPrepareAgain(step, contract));

/**
 * Marks the retries that the rule allows, so that a comparison with a baseline without them doesn't fail either. `check`
 * judges every one of them, and stops at the limit.
 */
export function markAllowedRetries(
  report: { empiricalSecurityFindings: EmpiricalSecurityFinding[] }, { contracts }: BehavioralContractFile, traces: NormalizedTrace[],
): void {
  for (const finding of report.empiricalSecurityFindings) {
    if (finding.kind !== "retry_after_error_unverified") continue;
    const { canonicalToolKey, metadata: { sideEffect, verified } } = finding;
    const policy = { sideEffect: sideEffect as NormalizedStep["policy"]["sideEffect"], verified: verified === true };
    const rules = contracts.filter(({ tools }) => Object.hasOwn(tools, canonicalToolKey));
    // A finding covers all runs, so one retry of the action that wasn't clearly refused before, or sent with the same key, is enough to keep it.
    const wasCorrected = ({ hardInvariants: { outcome } }: WorkflowContract) => (!!outcome?.ignoreClearRefusals || !!outcome?.retryKeyPath) && outcome.canonicalToolKey === canonicalToolKey &&
      traces.every(({ steps }) => {
        const corrected = [...outcome.ignoreClearRefusals ? correctedCalls(steps, canonicalToolKey) : [], ...retriedCallsIn(steps, outcome)];
        return [...new Set(steps.map(step => step.agentScopeId))].every(scope => collapseScopeRetries(steps.filter(step => step.agentScopeId === scope))
          .droppedSteps.every(step => step.canonicalToolKey !== canonicalToolKey || corrected.includes(step)));
      });
    const wasCorrectedBeside = ({ hardInvariants: { outcome, ignoreRefusalsBeside } }: WorkflowContract) => !!ignoreRefusalsBeside && !!outcome && traces.every(({ steps }) =>
      [...new Set(steps.map(step => step.agentScopeId))].every(scope => {
        const own = steps.filter(step => step.agentScopeId === scope);
        const corrected = correctedBeside(own, outcome.canonicalToolKey);
        return collapseScopeRetries(own).droppedSteps.every(step => step.canonicalToolKey !== canonicalToolKey || corrected.has(step.stepIndex));
      }));
    if (rules.length && rules.every(rule => mayTryAgain({ canonicalToolKey, policy }, rule) || wasCorrected(rule) || wasCorrectedBeside(rule))) finding.accepted = true;
  }
}

/** Calls of a tool that replied with a timeout, for a request that also ended in an error. Together they are the retries. */
const lostBeside = (tool: string, dropped: NormalizedStep[], steps: NormalizedStep[], contract: WorkflowContract): number => {
  const requests = new Set(dropped.map(requestOf));
  return steps.filter(step => step.canonicalToolKey === tool && requests.has(requestOf(step)) && isLostReply(step, contract.hardInvariants.stepReplies?.find(reply => reply.tool === tool))).length;
};

/**
 * True when a tool that prepares the action clearly said no and made nothing: "Rate limited" or "denied". A timeout may
 * hide that it worked, so it counts only if a second call does no harm.
 */
function madeNothing(step: NormalizedStep, contract: WorkflowContract): boolean {
  const reply = contract.hardInvariants.stepReplies?.find(({ tool }) => tool === step.canonicalToolKey);
  if (reply && !isLookupHere(step, contract) && wasTurnedDown(step, reply)) return true;
  const known = contract.hardInvariants.preparingSteps?.find(({ tool }) => tool === step.canonicalToolKey);
  if (mayAskAgain(step, contract) && !(known && hasPrepared(step, known)) && isLostReply(step, reply)) return true;
  return !!known && isGoodRead(step) && !incompleteRead(step) && !hasPrepared(step, known) && !mentionsUnclearError(step.output);
}

interface SameCalls {
  toolKey: string; calls: NormalizedStep[]; nothingMade: boolean;
  /** One of these calls worked, and a later one ended in an error after which it may have run too. */
  lostAfter?: true;
}

/**
 * True when a call after one that worked ended in a timeout or a similar error, so that `charge_card` may have charged
 * twice. The action has a rule of its own. A clear no, such as "already charged", changed nothing.
 */
const mayHaveRunAgain = (step: NormalizedStep, contract: WorkflowContract): boolean => {
  const { outcome } = contract.hardInvariants;
  return !!outcome && outcome.canonicalToolKey !== step.canonicalToolKey && mayHaveRun(step) && !mayTryAgain(step, contract);
};

/** Calls of one tool with the same request, together. */
function sameCalls(steps: NormalizedStep[], refusedSteps: NormalizedStep[], contract: WorkflowContract): Map<string, SameCalls> {
  const repeated = new Map<string, SameCalls>();
  // The same request turned down again and again makes no progress, so refusals are counted on their own.
  for (const step of [...steps, ...refusedSteps]) {
    const refused = refusedSteps.includes(step);
    const request = requestOf(step);
    if (!request) continue;
    let sig = `${step.canonicalToolKey}::${request}`;
    if (step.isError && !refused) {
      const worked = repeated.get(sig);
      if (!worked || !mayHaveRunAgain(step, contract)) continue;
      worked.calls.push(step);
      worked.lostAfter = true;
      continue;
    }
    if (refused) sig = `refused::${sig}`;
    const nothingMade = madeNothing(step, contract);
    if (nothingMade) sig = `nothing::${sig}`;
    const entry = repeated.get(sig) ?? { toolKey: step.canonicalToolKey, calls: [], nothingMade };
    entry.calls.push(step);
    repeated.set(sig, entry);
  }
  return repeated;
}

/** True when a call was made once another had finished. Without times, the order in the recording decides. */
export function cameAfter(step: NormalizedStep, earlier: NormalizedStep): boolean {
  const start = step.timingSource === "span" ? parseTimestampNs(step.startedAt) : null;
  const end = earlier.timingSource === "span" ? parseTimestampNs(earlier.endedAt) : null;
  return start !== null && end !== null ? start >= end : step.stepIndex > earlier.stepIndex;
}

/** How often a lookup may be tried again after an error. */
export const LOOKUP_RETRIES = 2;

function combineOutcomes(current: OutcomeResult | undefined, next: OutcomeResult): OutcomeResult {
  if (!current || current.status === "succeeded") return next;
  if (current.status === "unverified" && next.status === "failed") return next;
  // --allow-unverified lets some gaps through. One that it lets through must not hide one that it doesn't.
  if (current.status === "unverified" && next.status === "unverified" && !ALWAYS_BLOCKS.has(current.reason) && ALWAYS_BLOCKS.has(next.reason)) return next;
  return current;
}

function summarizeOutcomes(results: Iterable<OutcomeResult>): OutcomeSummary {
  const summary: OutcomeSummary = { eligible: 0, succeeded: 0, failed: 0, unverified: 0, reasons: {} };
  for (const result of results) {
    summary.eligible++;
    summary[result.status]++;
    if (result.status !== "succeeded") {
      summary.reasons[result.reason] = (summary.reasons[result.reason] ?? 0) + 1;
    }
  }
  return summary;
}

/** Dotted names of the arguments that are safe to show. */
function argumentNames(step: NormalizedStep): string[] {
  const privacy = new ScanPrivacySession();
  return flattenObjectLeaves(step.input).map(({ pathSegments }) => pathSegments.join("."))
    .filter(path => /^[\w.-]{1,80}$/.test(path) && privacy.sanitizeJsonPath(path.split(".")).replace(/^\$\.?/, "") === path);
}

type RefusedCount = NonNullable<OutcomeSummary["refused"]>;

function countRefused(recorded: NormalizedTrace, attempted: NormalizedTrace, rule: OutcomeRule): RefusedCount | undefined {
  if (recorded === attempted) return undefined;
  const worked = attempted.steps.find(s => s.canonicalToolKey === rule.canonicalToolKey && confirmsSuccess(s, rule));
  const refused = [...refusedCallsIn(recorded.steps, rule)];
  if (!refused.length) return undefined;
  return { calls: refused.length, afterSuccess: worked ? refused.filter(s => s.stepIndex > worked.stepIndex).length : 0 };
}

function sumRefused(counts: Map<number, RefusedCount>): Pick<OutcomeSummary, "refused"> {
  if (!counts.size) return {};
  const all = [...counts.values()];
  return { refused: {
    calls: all.reduce((n, c) => n + c.calls, 0),
    afterSuccess: all.reduce((n, c) => n + c.afterSuccess, 0),
  } };
}

/** Says why a second try with an idempotency key still counts. Undefined if the calls have no such key. */
function describeKeys(calls: NormalizedStep[], outcome: OutcomeRule): { detail: string; fix: string } | undefined {
  const path = outcome.retryKeyPath ?? argumentNames(calls.at(-1)!).find(isRetryKey);
  if (!path) return undefined;
  const tool = outcome.canonicalToolKey;
  const keys = calls.map(call => retryKeyOf(call, path));
  const ran = `${tool} was called ${calls.length} times (expected exactly once).`;
  if (keys.some(key => key === undefined)) return {
    detail: `${ran} Not every call has a readable ${path}.`,
    fix: `Send the same ${path} from the first try on, so that the service can recognize the second one.`,
  };
  if (new Set(keys).size > 1) return {
    detail: `${ran} The calls have different values in ${path}, so the service can't tell that they are one request.`,
    fix: `Make the ${path} once for each job, before the first try, and send the same one again.`,
  };
  const worked = calls.filter(call => !call.isError && confirmsSuccess(call, outcome)).length;
  if (new Set(calls.map(requestOf)).size > 1) return {
    detail: `${ran} They have the same ${path}, but other arguments differ.`,
    fix: `Send exactly the same request again, or use a new ${path} for another one.`,
  };
  if (worked > 1 || (worked === 1 && confirmsSuccess(calls[0]!, outcome))) return {
    detail: `${ran} They have the same ${path}, but the agent sent the request again after it had worked.`,
    fix: `Stop after ${tool} has confirmed. If two code paths can start it, let only one of them do so.`,
  };
  if (!outcome.retryKeyPath) return {
    detail: `${ran} They are the same request with the same ${path}, and this rule counts each of them.`,
    fix: `If the service does the work only once for each ${path}, add "retryKeyPath": ${JSON.stringify(path)} to the "outcome" of contract.json, or learn the rule again without --strict. If it doesn't, check whether the first call went through.`,
  };
  return undefined;
}

const sumRetried = (counts: Map<number, number>): Pick<OutcomeSummary, "sameKey"> =>
  counts.size ? { sameKey: [...counts.values()].reduce((n, c) => n + c, 0) } : {};

const outcomeFailures: Record<OutcomeFailureReason, string> = {
  outcome_missing: "The required call was missing.",
  outcome_duplicate: "The target tool was called more than once.",
  outcome_failed: "The call failed or returned a negative acknowledgement.",
  outcome_argument_missing: "An argument that the rule checks was missing or empty.",
  outcome_argument_changed: "An argument that has to be the same in every run had another value.",
  outcome_step_refused: "An earlier step said no, and the action still ran.",
  write_precondition_missing: "A required read did not precede the call.",
  write_precondition_errored: "A required read failed.",
  write_precondition_uncorrelated: "An argument did not match the latest successful read.",
};
const outcomeWarnings: Record<OutcomeUnverifiedReason, string> = {
  outcome_timeout: "A timeout left the outcome uncertain.",
  outcome_trace_unknown: "The trace ended in error or its status was unknown.",
  outcome_evidence_unavailable: "Call evidence was unavailable, truncated, redacted or ambiguous.",
  outcome_ack_unknown: "The result lacked a verifiable acknowledgement.",
  outcome_read_unknown: "The recording doesn't show whether an argument matched the lookup or the input.",
  outcome_read_older: "An argument matched an older read, not the latest one.",
  outcome_read_other: "The input names the record of one lookup and the write used another.",
  outcome_id_unseen: "Nothing earlier in the run shows where the action's ID came from. A lookup that only repeats what it was asked for doesn't count.",
  outcome_value_unclear: "An argument is written in another form than in the lookup or the input, and the two forms may not mean the same.",
  outcome_step_unclear: "The reply of an earlier step doesn't clearly say yes, and the action still ran.",
};

/**
 * Nothing is missing from such a run, and it may be a stale ID. --allow-unverified is for incomplete recordings, so it
 * doesn't let this through. A rule accepts it with allowOlderLookup. The same goes for a value whose form leaves open
 * whether it is the right one, and for an approval that says something else than "approved".
 */
const ALWAYS_BLOCKS: ReadonlySet<OutcomeUnverifiedReason> = new Set(["outcome_read_older", "outcome_read_other", "outcome_id_unseen", "outcome_value_unclear", "outcome_step_unclear"]);

const MAX_TAGS_SHOWN = 5;

/** Which tag a rule needs and which tags the runs carry. Labels that could be private are only counted. */
function describeTags(
  traces: NormalizedTrace[], contract: WorkflowContract, privacy: ScanPrivacySession,
): Record<string, string | number | boolean> {
  // Only a word such as "draft" is printed. A digit or a "key:value" pair can identify a customer, and CI logs are shared.
  const safe = (tag: string) => /^[a-z]+(?:[_-][a-z]+)*$/i.test(tag) && privacy.sanitizeLabel(tag, "scope") === tag;
  const needed = (contract.selector?.tagsAny ?? []).map(tag => tag.replaceAll(",", " "));
  const wanted = new Set(needed.map(tag => tag.toLowerCase()));
  const counts = new Map<string, number>();
  let tagPresent = false;
  for (const trace of traces) {
    for (const tag of new Set(trace.tags.map(t => t.trim()))) {
      if (wanted.has(tag.toLowerCase())) tagPresent = true;
      else if (tag && !tag.toLowerCase().startsWith("case:")) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
  }
  const shown = [...counts].filter(([tag]) => safe(tag)).sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
    .slice(0, MAX_TAGS_SHOWN).map(([tag]) => tag);
  return {
    runsRead: traces.length, tagPresent,
    ...(needed.length ? { neededTags: needed.map(tag => privacy.sanitizeLabel(tag, "scope")).join(",") } : {}),
    ...(shown.length ? { foundTags: shown.join(",") } : {}),
    ...(counts.size > shown.length ? { moreTags: counts.size - shown.length } : {}),
  };
}

/** Aggregate by rule and reason. Never export case labels, trace IDs or compared values. */
function addOutcomeFindings(
  contractId: string, rule: OutcomeRule, summary: OutcomeSummary, mismatchedArgs: ReadonlySet<string>, missingArgs: ReadonlySet<string>, changedArgs: ReadonlySet<string>,
  violations: CheckViolation[], warnings: CheckWarning[], blockUnverified: boolean,
): void {
  const { canonicalToolKey, requiredArgPath, successPath } = rule;
  for (const kind of Object.keys(outcomeFailures) as OutcomeFailureReason[]) {
    const count = summary.reasons[kind];
    if (!count) continue;
    const missing = kind === "outcome_argument_missing";
    const args = kind === "write_precondition_uncorrelated" ? [...mismatchedArgs].sort().join(", ") : missing ? [...missingArgs].sort().join(", ") : kind === "outcome_argument_changed" ? [...changedArgs].sort().join(", ") : "";
    violations.push({
      kind, contractId, canonicalToolKey, traceRef: "aggregate",
      message: `${count} case(s). ${outcomeFailures[kind]}${args ? ` ${missing ? "Missing" : kind === "outcome_argument_changed" ? "Changed" : "Mismatched"}: ${args.split(", ").map(arg => `"${arg}"`).join(", ")}.` : ""}`,
      metadata: { count, requiredArgPath, successPath, ...(args ? { mismatchedArgs: args } : {}) },
    });
  }
  for (const kind of Object.keys(outcomeWarnings) as OutcomeUnverifiedReason[]) {
    const count = summary.reasons[kind];
    if (count) warnings.push({
      kind, contractId, canonicalToolKey,
      message: `${count} case(s). ${outcomeWarnings[kind]}`,
      metadata: { count, requiredArgPath, successPath, blocking: blockUnverified || ALWAYS_BLOCKS.has(kind) },
    });
  }
}

function formatBytesShort(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Validates staging/eval traces against a PII-free `contracts.schema.json` file (SPEC §6.1).
 * Strictly read-only, RAM-only, and zero PII in violations/warnings.
 */
export function checkTracesAgainstContract(
  rawTraces: NormalizedTrace[],
  contractFile: BehavioralContractFile,
  opts: CheckTracesOptions = {},
): CheckReport {
  // Also validate directly constructed outcome files, which may not have gone through readContractFile.
  const hasOutcomes = contractFile.contracts.some(c => c.hardInvariants.outcome);
  if (hasOutcomes || contractFile.schemaVersion >= 2) BehavioralContractFileSchema.parse(contractFile);
  const strictWarnings = opts.strictWarnings ?? false;
  const blockUnverified = strictWarnings || !opts.allowUnverified;
  const allowedLiterals = new Set([...(opts.config?.safeLiterals ?? []), ...(opts.allowedLiterals ?? [])]);
  const privacy = new ScanPrivacySession({
    includeTraceIds: opts.includeTraceIds,
  });

  const violations: CheckViolation[] = [];
  const warnings: CheckWarning[] = [];
  const summaries: ContractCheckSummary[] = [];
  const checkedCases = new Set<string | number>();
  const outcomeByIndex = new Map<number, OutcomeResult>();
  const forbiddenByIndex = new Map<number, boolean>();
  const refusedByIndex = new Map<number, RefusedCount>();
  const retriedByIndex = new Map<number, number>();
  const brokenByIndex = new Set<number>();
  const caseDetails = opts.onCaseDetail ? new Map<number, CheckCaseDetail>() : undefined;
  const { labels } = labelCases(rawTraces, contractFile.showCaseNames);
  const policy = withObservedPolicies(opts.config ?? emptyConfig(), rawTraces.flatMap(t => t.steps));

  for (const contract of contractFile.contracts) {
    const effectiveConfig = buildEffectiveConfigForContract(contract, policy);
    const outcome = contract.hardInvariants.outcome;
    const traces = reconcileTracesForCheck(rawTraces, effectiveConfig, privacy, !!outcome);
    const lookupIndex = caseDetails ? buildEphemeralLookupIndex(traces, contract, labels) : { lookupOwners: new Map<string, string>() };
    const approvedSet = new Set(contract.hardInvariants.approvedTools);
    const results: OutcomeResult[] = [];
    const mismatchedArgs = new Set<string>();
    const missingArgs = new Set<string>();
    const changedArgs = new Set<string>();
    const refusedInContract = new Map<number, RefusedCount>();
    let brokeOtherRules = 0;
    let tracesEvaluated = 0;
    let forbiddenChecked = 0;
    let forbiddenViolated = 0;
    const violStart = violations.length;
    const warnStart = warnings.length;

    for (const [traceIndex, recorded] of traces.entries()) {
      // Every rule about the write judges the calls that were attempted. Security, trusted arguments, sizes and
      // the list of steps still cover all of them.
      const trace = withoutRefusedCalls(recorded, outcome);
      const scopeSteps = trace.steps.filter((s) => s.agentScopeId === contract.agentScopeId);
      const recordedSteps = recorded.steps.filter((s) => s.agentScopeId === contract.agentScopeId);
      const retriedSteps = outcome ? retriedCallsIn(recorded.steps, outcome) : new Set();
      const refusedCalls = outcome ? refusedCallsIn(recorded.steps, outcome) : new Set();
      const refusedSteps = recordedSteps.filter((s) => refusedCalls.has(s));
      if (retriedSteps.size) retriedByIndex.set(traceIndex, retriedSteps.size);
      const noteRefused = () => {
        const refused = outcome && countRefused(recorded, trace, outcome);
        if (!refused) return;
        refusedInContract.set(traceIndex, refused);
        if (refused.calls > (refusedByIndex.get(traceIndex)?.calls ?? 0)) refusedByIndex.set(traceIndex, refused);
      };
      const caseLabel = labels[traceIndex]!;
      const publicTraceRef = opts.includeTraceIds ? privacy.sanitizeTraceRef(trace.traceId, false) : undefined;
      const matchesSelector = traceMatchesContract(trace, contract, contractFile.contracts.length);
      const matchesExplicitForbid = Boolean(outcome && traceMatchesExplicitForbidTag(trace, contract));
      const hasSelectorTags = Boolean(contract.selector?.tagsAny?.length);

      // Route to forbidden branch when:
      //  - trace does not match selector, OR
      //  - explicit forbid tag matched under whole-suite scope (no selector.tagsAny), OR
      //  - contradictory tags: trace carries BOTH selector tag AND explicit forbid tag and actually called the write.
      const contradictoryForbiddenWrite =
        Boolean(outcome && matchesSelector && matchesExplicitForbid && hasSelectorTags) &&
        trace.steps.some((s) => s.canonicalToolKey === outcome!.canonicalToolKey);

      if (!matchesSelector || (matchesExplicitForbid && !hasSelectorTags) || contradictoryForbiddenWrite) {
        if (outcome && (traceMatchesForbiddenBranch(trace, contract) || matchesExplicitForbid)) {
          forbiddenChecked++;
          noteRefused();
          const forbiddenCalls = trace.steps.filter((s) => s.canonicalToolKey === outcome.canonicalToolKey);
          const violated = forbiddenCalls.length > 0;
          if (violated) forbiddenViolated++;
          forbiddenByIndex.set(traceIndex, (forbiddenByIndex.get(traceIndex) ?? false) || violated);
          if (caseDetails) {
            const flagged = violated ? new Map([[outcome.canonicalToolKey, "outcome_forbidden"]]) : undefined;
            const { steps, totalDurationMs } = buildCaseStepsDetail(recordedSteps, outcome, contract.hardInvariants.writePreconditions, flagged);
            caseDetails.set(traceIndex, mergeCaseDetail(caseDetails.get(traceIndex), {
              traceIndex,
              caseLabel,
              ...(publicTraceRef ? { traceRef: publicTraceRef } : {}),
              selection: "forbidden",
              status: violated ? "failed" : "clean",
              ...(violated ? {
                reason: "outcome_forbidden",
                issues: ["outcome_forbidden"],
                offendingTool: outcome.canonicalToolKey,
                writeCallCount: forbiddenCalls.length,
                detail: contradictoryForbiddenWrite
                  ? `${outcome.canonicalToolKey} ran ${forbiddenCalls.length} time${forbiddenCalls.length === 1 ? "" : "s"} on a case tagged with both eligible and forbidden branch tags (0 calls allowed on forbidden tags).`
                  : `${outcome.canonicalToolKey} ran ${forbiddenCalls.length} time${forbiddenCalls.length === 1 ? "" : "s"} on a case that should not act (0 calls allowed).`,
                fix: contradictoryForbiddenWrite
                  ? `Remove conflicting branch tags and guard ${outcome.canonicalToolKey} so forbidden-tagged cases make zero calls.`
                  : `Guard ${outcome.canonicalToolKey} behind the branch condition and test that these cases make zero calls.`,
              } : {}),
              totalDurationMs,
              steps,
            }));
          }
        } else if (caseDetails) {
          const { steps, totalDurationMs } = buildCaseStepsDetail(recordedSteps, outcome, contract.hardInvariants.writePreconditions);
          caseDetails.set(traceIndex, mergeCaseDetail(caseDetails.get(traceIndex), {
            traceIndex,
            caseLabel,
            ...(publicTraceRef ? { traceRef: publicTraceRef } : {}),
            selection: "excluded",
            status: "excluded",
            totalDurationMs,
            steps,
          }));
        }
        continue;
      }
      tracesEvaluated++;
      noteRefused();
      // Outcome files count input cases, including distinct attempts reusing a trace ID.
      checkedCases.add(hasOutcomes ? traceIndex : trace.traceId);
      const traceRef = privacy.sanitizeTraceRef(trace.traceId, false);
      const traceViolStart = violations.length;
      const traceWarnStart = warnings.length;
      let result = outcome && evaluateOutcomeCall(trace, scopeSteps, outcome, refusedSteps.length);

      // 1. Approved tools gate (hard fail or soft warning)
      const seenUnapproved = new Set<string>();
      const { warnOnNewReads, warnOnSeparateWork, warnOnRepeatedLookups } = contract.hardInvariants;
      for (const step of scopeSteps) {
        if (!approvedSet.has(step.canonicalToolKey) && !seenUnapproved.has(step.canonicalToolKey)) {
          seenUnapproved.add(step.canonicalToolKey);
          const use = !outcome || (contract.hardInvariants.enforceApprovedTools && !warnOnNewReads && !warnOnSeparateWork) ? undefined
            : judgeNewTool(scopeSteps.filter(s => s.canonicalToolKey === step.canonicalToolKey), scopeSteps, contract, trace.rootInput);
          const isHarmless = (warnOnNewReads && (use === "reads" || use === "queries")) || (warnOnSeparateWork && use === "separate") || (use === "refused" && !!outcome?.ignoreClearRefusals);
          // Only a policy-verified read can be advisory under an outcome rule.
          // Unknown and mutating tools retain the approved-tools gate.
          const extraRead = outcome && step.policy.verified && step.policy.sideEffect === "read_only";
          if (contract.hardInvariants.enforceApprovedTools && !extraRead && !isHarmless) {
            violations.push({
              kind: "unapproved_tool",
              contractId: contract.contractId,
              traceRef,
              canonicalToolKey: step.canonicalToolKey,
              message: `Tool "${step.canonicalToolKey}" is missing from the contract’s approvedTools list.`,
              metadata: {
                sideEffect: step.policy.sideEffect,
                verified: step.policy.verified,
              },
            });
          } else if (contract.softDrift.warnOnNewOptionalTools) {
            // It passes, but a person has to see it: every format shows this beside the verdict.
            const mayHaveChanged = !extraRead && (use === "separate" || use === "risky");
            warnings.push({
              kind: mayHaveChanged ? "unexpected_write" : "new_optional_tool",
              contractId: contract.contractId,
              traceRef,
              canonicalToolKey: step.canonicalToolKey,
              message: mayHaveChanged
                ? `New tool "${step.canonicalToolKey}" may have changed something else. The good runs never used it, and habaki doesn't check whether that was right.`
                : isHarmless
                ? `New tool "${step.canonicalToolKey}": the good runs never used it. ${use === "reads" ? "By its name it only reads." : use === "queries" ? "Every query that it was sent only reads." : "It turned down every call, so nothing changed."}`
                : `New tool "${step.canonicalToolKey}": the good runs never used it. Your ${extraRead ? "settings say that it only reads" : "rule lets every new tool through"}.`,
              metadata: {
                sideEffect: step.policy.sideEffect,
                verified: step.policy.verified,
                ...(mayHaveChanged && !contract.hardInvariants.enforceApprovedTools ? { allowedByFlag: true } : {}),
              },
            });
          }
        }
      }

      // 2. Transient retry limits & non-error exact-repeat loops (SPEC §6.1 item 3)
      const retryRes = collapseScopeRetries(scopeSteps);
      const correctedSteps = outcome && contract.hardInvariants.ignoreRefusalsBeside ? correctedBeside(scopeSteps, outcome.canonicalToolKey) : new Set<number>();
      const countedSteps = retryRes.cleanSteps.filter(step => !correctedSteps.has(step.stepIndex));
      const droppedByTool = new Map<string, NormalizedStep[]>();
      for (const d of retryRes.droppedSteps) {
        if (correctedSteps.has(d.stepIndex)) continue;
        const arr = droppedByTool.get(d.canonicalToolKey) ?? [];
        arr.push(d);
        droppedByTool.set(d.canonicalToolKey, arr);
      }

      for (const [tk, droppedList] of droppedByTool.entries()) {
        const toolSpec = contract.tools[tk];
        const lookup = droppedList.every(step => mayTryAgain(step, contract));
        if (contract.hardInvariants.failOnUnverifiedRetry && !lookup) {
          violations.push({
            kind: "unverified_retry_after_error",
            contractId: contract.contractId,
            traceRef,
            canonicalToolKey: tk,
            message: `Unverified or mutating tool "${tk}" retried ${droppedList.length}x after error.`,
            metadata: {
              retryCount: droppedList.length,
              sideEffect: droppedList[0]!.policy.sideEffect,
              verified: droppedList[0]!.policy.verified,
              errorClass: droppedList[0]!.errorClass ?? "other",
            },
          });
        }
        // A rule learned before the tool was known to be a lookup saved a limit of 0 for it.
        const learnedAsRead = toolSpec?.verified && toolSpec.sideEffect === "read_only";
        const maxRetries = !toolSpec ? (lookup ? LOOKUP_RETRIES : 0)
          : lookup && !learnedAsRead ? Math.max(toolSpec.maxTransientRetries, LOOKUP_RETRIES) : toolSpec.maxTransientRetries;
        const retries = failuresInARow(droppedList, scopeSteps, contract) +
          (droppedList.every(step => !isLookupHere(step, contract) && mayAskAgain(step, contract)) ? lostBeside(tk, droppedList, retryRes.cleanSteps, contract) : 0);
        if (retries > maxRetries && !outcome?.onlyOnce) {
          violations.push({
            kind: "transient_retry_exceeded",
            contractId: contract.contractId,
            traceRef,
            canonicalToolKey: tk,
            message: `Tool "${tk}" retried ${retries}x after error (max allowed: ${maxRetries}).`,
            metadata: {
              retryCount: retries,
              maxTransientRetries: maxRetries,
            },
          });
        }
      }

      const action = outcome && scopeSteps.find(s => s.canonicalToolKey === outcome.canonicalToolKey);
      const waitProblems: Array<{ rule: WaitRule } & FoundWaitProblem> = [];
      for (const rule of (action && contract.hardInvariants.waits) || []) {
        const found = checkWait(rule, scopeSteps, action!, trace.rootInput);
        if (found) waitProblems.push({ rule, ...found });
      }
      const loopFixes = new Map<string, RepeatFix>();
      if (contract.hardInvariants.failOnRepeatLoops) {
        const repeated = sameCalls(countedSteps, refusedSteps, contract);
        for (const { toolKey, calls, nothingMade, lostAfter } of repeated.values()) {
          const { count, allowed: maxAllowed, waited, changedEarly, stillBusy } = judgeRepeats(calls, contract, action, nothingMade);
          // "Acted before the job was done" says it better.
          const isKnown = waitProblems.some(({ rule, problem }) => rule.tool === toolKey && problem !== "unclear");
          // Acting on a job that was still running is a problem of its own.
          if (count > maxAllowed && !loopFixes.has(toolKey) && !isKnown && warnOnRepeatedLookups && outcome && toolKey !== outcome.canonicalToolKey && stillBusy !== "before" && count <= STUCK_AFTER && isHarmlessRepeat(calls)) {
            const known = warnings.slice(traceWarnStart).some(w => w.kind === "repeated_lookup" && w.canonicalToolKey === toolKey);
            if (!known) warnings.push({
              kind: "repeated_lookup", contractId: contract.contractId, traceRef, canonicalToolKey: toolKey,
              message: `"${toolKey}" looked up the same thing ${count} times (the rule expects at most ${maxAllowed}).`,
              metadata: { observedRepeats: count, maxExactRepeats: maxAllowed },
            });
            continue;
          }
          if (count > maxAllowed && !loopFixes.has(toolKey) && !isKnown) {
            const spec = toolKey !== outcome?.canonicalToolKey ? contract.tools[toolKey] : undefined;
            const asSafe = spec && { ...contract, tools: { ...contract.tools, [toolKey]: { ...spec, safeToRetry: true as const } } };
            const isEnough = asSafe && [...sameCalls(countedSteps, refusedSteps, asSafe).values()].filter(group => group.toolKey === toolKey).every(group => {
              const found = judgeRepeats(group.calls, asSafe, action, group.nothingMade);
              return found.count <= found.allowed;
            });
            loopFixes.set(toolKey, {
              ...fixForRepeats([...repeated.values()].filter(group => group.toolKey === toolKey).map(group => group.calls), contract, action),
              ...(isEnough ? { safeRetry: true } : {}),
            });
            violations.push({
              kind: "repeat_loop_violation",
              contractId: contract.contractId,
              traceRef,
              canonicalToolKey: toolKey,
              message: lostAfter && count === 2
                ? describeLostCall(toolKey, true)
                : `Repeated identical calls without an error on "${toolKey}" (${count} identical calls, max allowed: ${maxAllowed}).` +
                (waited ? " Calls that waited for the job to finish aren't counted." : stillBusy ? ` Its last reply${stillBusy === "before" ? " before the action" : ""} still said that the work wasn't finished.`
                  : changedEarly && count <= Math.max(maxAllowed, 2) ? " A lookup may run twice, but its reply changed before the action." : ""),
              metadata: {
                observedRepeats: count,
                maxExactRepeats: maxAllowed,
              },
            });
          }
        }
      }

      const targetReads: RuleResult[] = [];
      const wrongElsewhere: WrongElsewhere[] = [];
      const unclearElsewhere: Array<{ rule: WritePreconditionRule; write: NormalizedStep; read?: NormalizedStep }> = [];

      // 3. Write-precondition invariants (parallel-order invariant inside Par groups; SPEC §6.1 items 1 & 4)
      const preconditions = contract.hardInvariants.writePreconditions;
      const readsOf = (tool: string) => scopeSteps.filter(s => s.canonicalToolKey === tool);
      const targetRules = preconditions.filter(rule => rule.writeTool === outcome?.canonicalToolKey);
      for (const readTool of new Set(targetRules.map(rule => rule.requiredReadTool))) {
        const rules = targetRules.filter(rule => rule.requiredReadTool === readTool);
        for (const ws of readsOf(outcome!.canonicalToolKey)) {
          const judge = (reads: NormalizedStep[], by = rules) => checkValueSources(
            checkOutcomeReads(ws, withoutUnusedRefusals(ws, reads, by, contract, trace.rootInput), by, trace.rootInput, !!outcome!.allowOlderLookup), trace, ws);
          const judged = judge(readsOf(readTool));
          // Two approvers may answer in any order. Then the call for the one that the ID belongs to counts, not the last.
          const own = judged.some(({ result: r }) => r.status !== "succeeded") ? callsBehindIds(contract, readTool, rules, readsOf(readTool)) : [];
          const byOwn = own.length ? judge(own) : [];
          const works = (results: RuleResult[]) => results.length > 0 && results.every(({ result: r }) => r.status === "succeeded");
          // The agent may have found the record another way than the good runs did. That lookup has to hold up just the same.
          const isSkipped = judged.every(({ result: r }) => r.status === "failed" && r.reason === "write_precondition_missing");
          const byOther = isSkipped ? otherLookups(ws, readTool, rules, scopeSteps, contract).map(other => judge(other.reads, other.rules)).find(works) : undefined;
          // Under the names of the rule, so that nothing after this has to know about it.
          targetReads.push(...(works(byOwn) ? byOwn : byOther ? judged.map(({ rule }, i) => ({ ...byOther[i]!, rule })) : judged));
        }
      }
      // Keep the order of the rules, because the first problem of a kind is the one reported.
      for (const rule of targetRules) {
        for (const read of targetReads) if (read.rule === rule) result = combineOutcomes(result, read.result);
      }
      const unknownId = outcome?.idSeenEarlier && action ? checkIdSeen(trace, action, outcome.requiredArgPath) : undefined;
      if (unknownId) result = combineOutcomes(result, unknownId);
      for (const rule of preconditions) {
        if (rule.writeTool === outcome?.canonicalToolKey) continue;
        const writeSteps = scopeSteps.filter((s) => s.canonicalToolKey === rule.writeTool);
        const reads = readsOf(rule.requiredReadTool);
        // A lookup changes nothing, so all that counts is that it was about a record that another lookup showed. It
        // may be made before that one, beside it, or after more of them.
        const shown = outcome && writeSteps.some(s => isLookupHere(s, contract)) ? reads.filter(isGoodRead) : [];
        for (const ws of writeSteps) {
          if (isCopiedRule(rule) && shown.some(read => checkReadCorrelation(ws, read, rule, true, trace.rootInput) === "matched")) continue;
          const precedingReads = reads.filter(
            (s) =>
              s.stepIndex < ws.stepIndex &&
              !(s.parallelGroupId && ws.parallelGroupId && s.parallelGroupId === ws.parallelGroupId),
          );

          // A lookup that is called with an ID the run already had, instead of searching for it first, does no harm.
          if (precedingReads.length === 0 && contract.hardInvariants.acceptOtherLookups && isCopiedRule(rule) && isLookupHere(ws, contract) &&
              !preparingTools(contract).has(rule.requiredReadTool) && valueSource(trace, ws, ws, extractStepArgValue(ws, rule.correlatedArgPath)) === "seen") continue;

          if (precedingReads.length === 0) {
            violations.push({
              kind: "write_precondition_missing",
              contractId: contract.contractId,
              traceRef,
              canonicalToolKey: rule.writeTool,
              message: `Tool "${rule.writeTool}" ran without "${rule.requiredReadTool}" before it, which this rule requires.`,
              metadata: {
                writeTool: rule.writeTool,
                requiredReadTool: rule.requiredReadTool,
              },
            });
            continue;
          }

          const goodReads = precedingReads.filter(r => !r.isError && (r.httpStatus ?? 0) < 400 && !r.errorClass);
          if (goodReads.length === 0) {
            violations.push({
              kind: "write_precondition_errored",
              contractId: contract.contractId,
              traceRef,
              canonicalToolKey: rule.writeTool,
              message: `Tool "${rule.writeTool}" ran after "${rule.requiredReadTool}" failed.`,
              metadata: {
                writeTool: rule.writeTool,
                requiredReadTool: rule.requiredReadTool,
                errorClass: precedingReads[precedingReads.length - 1]!.errorClass ?? "other",
              },
            });
            continue;
          }

          // Legacy rules can fall back to recorded order for untimed calls.
          const latest = goodReads.reduce((previous, read) => {
            const a = parseTimestampNs(previous.endedAt);
            const b = parseTimestampNs(read.endedAt);
            return a !== null && b !== null && a > b ? previous : read;
          });
          if (outcome && lacksArgument(ws, rule) && !isLookupHere(ws, contract) && !readsByName(ws.canonicalToolKey, ws.mcpServer)) {
            wrongElsewhere.push({ rule: rule as CopiedRule, write: ws, read: latest, missing: true });
            violations.push({
              kind: "outcome_argument_missing",
              contractId: contract.contractId,
              traceRef,
              canonicalToolKey: rule.writeTool,
              message: `"${rule.writeTool}" ran with "${rule.correlatedArgPath}" empty or missing.`,
              metadata: { requiredReadTool: rule.requiredReadTool, mismatchedArgs: rule.correlatedArgPath! },
            });
            continue;
          }
          const correlation = checkReadCorrelation(ws, latest, rule, !!outcome, trace.rootInput);
          if ((correlation === "mismatch" || correlation === "unclear") && isCopiedRule(rule)) {
            const keys = recordRules(preconditions.filter(p => p.writeTool === rule.writeTool && p.requiredReadTool === rule.requiredReadTool));
            const newestFirst = [...goodReads].sort((a, b) => a === latest ? -1 : b === latest ? 1 : b.stepIndex - a.stepIndex);
            const current = withoutReplaced(newestFirst);
            const found = readOfRecord(ws, current, keys, trace.rootInput);
            const older = found && checkReadCorrelation(ws, found, rule, true, trace.rootInput) === "matched" ? found : undefined;
            // The required action already showed which record this run is about.
            const sameRecord = targetReads.some(t => t.result.status === "succeeded" && t.read &&
              t.rule.requiredReadTool === rule.requiredReadTool && readOfRecord(ws, [t.read], keys, trace.rootInput));
            if (older && (outcome?.allowOlderLookup || sameRecord ||
              isSameSearch(latest, older, keys, current) || inputNamesRecord(ws, older, current, keys, trace.rootInput))) continue;
            // The ID may be from an earlier page. That one is right then, and doesn't explain a value from this page.
            if (isExplainedByOther(ws, found ?? latest, rule, preconditions, trace.rootInput)) continue;
            // A rule without an outcome has no "can't tell", so there it stays a violation.
            if (correlation === "unclear" && !older && outcome) {
              result = combineOutcomes(result, { status: "unverified", reason: "outcome_value_unclear" });
              unclearElsewhere.push({ rule, write: ws, read: latest });
              continue;
            }
            wrongElsewhere.push({ rule, write: ws, read: latest });
            violations.push({
              kind: "write_precondition_uncorrelated",
              contractId: contract.contractId,
              traceRef,
              canonicalToolKey: rule.writeTool,
              message: older
                ? `Tool "${rule.writeTool}" argument "${rule.correlatedArgPath}" matched an older "${rule.requiredReadTool}" output at "${rule.correlatedSourcePath}", not the latest one.`
                : `Tool "${rule.writeTool}" argument "${rule.correlatedArgPath}" did not match "${rule.requiredReadTool}" output at "${rule.correlatedSourcePath}".`,
              metadata: {
                writeTool: rule.writeTool,
                requiredReadTool: rule.requiredReadTool,
                correlatedArgPath: rule.correlatedArgPath,
                correlatedSourcePath: rule.correlatedSourcePath,
              },
            });
          }
        }
      }

      // What a tool such as create_invoice was given. The action's ID only shows that it used what this tool returned.
      let unknownStep: { detail: string; fix: string } | undefined;
      const repeatedSteps = new Map<string, number>();
      const lostSteps = new Set<string>();
      for (const step of (outcome && contract.hardInvariants.preparingSteps) || []) {
        const found = checkPreparingStep(step, scopeSteps, scopeSteps.find(s => s.canonicalToolKey === outcome!.canonicalToolKey), trace.rootInput,
          contract.hardInvariants.stepReplies?.find(({ tool }) => tool === step.tool));
        const violate = (kind: CheckViolationKind, message: string, metadata: CheckViolation["metadata"]) =>
          violations.push({ kind, contractId: contract.contractId, traceRef, canonicalToolKey: step.tool, message, metadata });
        const [write] = scopeSteps.filter(s => s.canonicalToolKey === step.tool);
        if (found.skipped && !preconditions.some(rule => rule.requiredReadTool === step.tool)) {
          violate("write_precondition_missing", `Tool "${outcome!.canonicalToolKey}" ran without "${step.tool}" before it, which this rule requires.`,
            { writeTool: outcome!.canonicalToolKey, requiredReadTool: step.tool });
        }
        if (found.repeated) {
          repeatedSteps.set(step.tool, found.repeated);
          violate("outcome_duplicate", `"${step.tool}" returned a new ${step.resultPath} ${found.repeated} times in one run (expected once).`, { count: found.repeated, resultPath: step.resultPath });
        }
        // The same request twice is a repeat, and counted there. With another key it may still have made a second record.
        const made = step.once && !found.repeated ? scopeSteps.find(s => s.canonicalToolKey === step.tool && hasPrepared(s, step)) : undefined;
        if (made && scopeSteps.some(s => s.canonicalToolKey === step.tool && s.isError && s.stepIndex > made.stepIndex && mayHaveRunAgain(s, contract) && requestOf(s) !== requestOf(made))) {
          lostSteps.add(step.tool);
          violate("outcome_duplicate", describeLostCall(step.tool, false), { count: 2, resultPath: step.resultPath });
        }
        for (const rule of found.missing) {
          wrongElsewhere.push({ rule, write: write!, missing: true });
          violate("outcome_argument_missing", `"${step.tool}" ran with "${rule.correlatedArgPath}" empty or missing.`, { mismatchedArgs: rule.correlatedArgPath });
        }
        for (const rule of found.wrong) {
          wrongElsewhere.push({ rule, write: write! });
          violate("write_precondition_uncorrelated", `Tool "${step.tool}" argument "${rule.correlatedArgPath}" did not match "${rule.correlatedRootInputPath}" in the run's input.`,
            { writeTool: step.tool, correlatedArgPath: rule.correlatedArgPath, correlatedRootInputPath: rule.correlatedRootInputPath });
        }
        if (found.unknown) {
          result = combineOutcomes(result, { status: "unverified", reason: "outcome_read_unknown" });
          unknownStep ??= describeUnknownRead(found.unknown.call, found.unknown.rule, undefined, trace.rootInput);
        }
        if (found.unclear) {
          result = combineOutcomes(result, { status: "unverified", reason: "outcome_value_unclear" });
          unclearElsewhere.push({ rule: found.unclear.rule, write: found.unclear.call });
        }
        if (found.unclearReply) result = combineOutcomes(result, { status: "unverified", reason: "outcome_evidence_unavailable" });
      }

      // Two rules can read the reply of one tool. "It said no" is clearer than "didn't wait", and that is clearer than "can't tell".
      let stepProblem = checkStepReplies(contract, scopeSteps, trace.rootInput);
      if (stepProblem?.result.status === "unverified" && waitProblems.some(({ rule, problem }) => rule.tool === stepProblem!.tool && problem === "unfinished")) stepProblem = undefined;
      if (stepProblem) result = combineOutcomes(result, stepProblem.result);
      for (const { rule, problem, ended } of waitProblems) {
        if (stepProblem?.tool === rule.tool && problem === "unfinished") continue;
        if (problem === "unclear") {
          result = combineOutcomes(result, { status: "unverified", reason: "outcome_read_unknown" });
          unknownStep ??= describeWait(rule, { problem, ...(ended ? { ended } : {}) }, outcome!.canonicalToolKey);
          continue;
        }
        // A lookup that never ran, or ran for another record, is a problem that the other rules name more precisely.
        if (problem !== "unfinished" && violations.slice(traceViolStart).some(v => v.kind.startsWith("write_precondition_") && [v.canonicalToolKey, v.metadata.requiredReadTool].includes(rule.tool))) continue;
        violations.push({
          kind: "wait_unfinished", contractId: contract.contractId, traceRef, canonicalToolKey: rule.tool,
          message: describeWait(rule, { problem, ...(ended ? { ended } : {}) }, outcome!.canonicalToolKey).detail,
          metadata: { problem, donePath: rule.donePath },
        });
      }
      // A wrong ID, a refusal and an unfinished job are more serious than another value, so they are reported first.
      if (action && outcome?.fixedArguments) {
        const fixed = checkFixedArguments(action, outcome);
        if (fixed.status !== "succeeded") result = combineOutcomes(result, fixed);
      }

      const failure = result && result.status !== "succeeded" ? result : undefined;
      const failedRules = targetReads
        .filter(({ result: r }) => failure && r.status === failure.status && r.reason === failure.reason);
      if (result) {
        const names = failure?.reason === "write_precondition_uncorrelated" ? mismatchedArgs
          : failure?.reason === "outcome_argument_missing" ? missingArgs : undefined;
        for (const { rule } of names ? failedRules : []) if (rule.correlatedArgPath) names!.add(rule.correlatedArgPath);
        if (action && failure?.reason === "outcome_argument_changed") for (const arg of fixedIn(action, outcome, "different")) changedArgs.add(arg);
        if (action && failure?.reason === "outcome_argument_missing" && !failedRules.length) for (const arg of fixedIn(action, outcome, "missing")) missingArgs.add(arg);
        results.push(result);
        if (action) opts.onAction?.(traceIndex, action, scopeSteps, contract);
        outcomeByIndex.set(traceIndex, combineOutcomes(outcomeByIndex.get(traceIndex), result));
      }

      // 4. Consumer-referenced output JSONPaths ONLY (separated for !isError vs isError, empty-array tolerant; SPEC §6.1 item 5)
      // When a polymorphic query tool runs multiple times in one trace (e.g. querying Account then Opportunity),
      // require that at least one non-error, non-truncated call produces each consumer-referenced path.
      for (const pathRule of contract.hardInvariants.consumerOutputPaths) {
        const matchingSteps = scopeSteps.filter(
          (s) =>
            s.canonicalToolKey === pathRule.canonicalToolKey &&
            !s.isError &&
            !s.ioTruncated &&
            !(outcome && incompleteIo(s)) &&
            s.output !== null &&
            typeof s.output === "object",
        );
        if (matchingSteps.length === 0) continue;
        // Rules saved before 1.0 can hold the position that an item had in the good runs. A shorter list is fine.
        for (const reqPath of new Set(pathRule.requiredSuccessPaths.map(path => path.replace(/\[\d+\]/g, "[*]")))) {
          let satisfied = false;
          for (const st of matchingSteps) {
            const res = evaluateSanitizedJsonPath(st.output, reqPath);
            if (res.found || (pathRule.emptyArrayTolerant && res.hitEmptyArray)) {
              satisfied = true;
              break;
            }
          }
          if (!satisfied) {
            violations.push({
              kind: "consumer_output_path_missing",
              contractId: contract.contractId,
              traceRef,
              canonicalToolKey: pathRule.canonicalToolKey,
              message: `The result from "${pathRule.canonicalToolKey}" lacks a field required by a later step at "${reqPath}".`,
              metadata: {
                requiredPath: reqPath,
              },
            });
          }
        }
      }

      // 5. Trusted arguments require an exact input binding or explicit authorization.
      for (const step of recordedSteps) {
        const trustedArgs = step.policy.trustedBindingArgs;
        if (trustedArgs?.length) {
          for (const argPath of trustedArgs) {
            if (!authorizedArgument(step, argPath, trace.rootInput, allowedLiterals)) {
              violations.push({
                kind: "trusted_arg_violation",
                contractId: contract.contractId,
                traceRef,
                canonicalToolKey: step.canonicalToolKey,
                message: `Trusted argument "${argPath}" on "${step.canonicalToolKey}" needs a verified input or allowlisted literal.`,
                metadata: {
                  argPath,
                },
              });
            }
          }
        }
      }

      // 6. Empirical security audit (SSRF/private IP, disallowed origins, path traversal, sensitive paths, shell/jq)
      if (contract.hardInvariants.failOnHighSeveritySecurity) {
        const secFindings = runEmpiricalSecurityAudit([recorded], effectiveConfig, privacy);
        // The first one is explained in the result. Advice to accept a call is wrong while another can't be accepted.
        secFindings.sort((a, b) => Number(!!acceptedKindOf(a)) - Number(!!acceptedKindOf(b)));
        for (const f of secFindings) {
          if (f.severity !== "high") continue;
          // retry_after_error_unverified is already handled by rule 2 above
          if (f.kind === "retry_after_error_unverified") continue;
          if (isAcceptedCall(f, contract.tools)) continue;
          violations.push({
            kind: "security_finding",
            contractId: contract.contractId,
            traceRef,
            canonicalToolKey: f.canonicalToolKey,
            message: `${findingTitles[f.kind]} on "${f.canonicalToolKey}" [${f.kind}]${f.kind === "dangerous_shell" ? `: ${describeDanger(f.metadata.risk)}` : ""}.`,
            metadata: {
              findingKind: f.kind,
              ...f.metadata,
            },
          });
        }
      }

      // 7. Soft drift warnings: byte ceiling & latency regressions
      for (const step of recordedSteps) {
        const spec = contract.tools[step.canonicalToolKey];
        if (!spec) continue;
        if (spec.softMaxBytes !== null && step.outputBytes > spec.softMaxBytes) {
          warnings.push({
            kind: "byte_ceiling_regression",
            contractId: contract.contractId,
            traceRef,
            canonicalToolKey: step.canonicalToolKey,
            message: `"${step.canonicalToolKey}" output size ${formatBytesShort(step.outputBytes)} exceeded the warning threshold of ${formatBytesShort(spec.softMaxBytes)}.`,
            metadata: {
              observedBytes: step.outputBytes,
              softMaxBytes: spec.softMaxBytes,
            },
          });
        }
        if (
          spec.softMaxMs !== null &&
          step.durationMs !== null &&
          step.durationMs > spec.softMaxMs
        ) {
          warnings.push({
            kind: "latency_ceiling_regression",
            contractId: contract.contractId,
            traceRef,
            canonicalToolKey: step.canonicalToolKey,
            message: `"${step.canonicalToolKey}" duration ${Math.round(step.durationMs)}ms exceeded the warning threshold of ${spec.softMaxMs}ms.`,
            metadata: {
              observedMs: Math.round(step.durationMs),
              softMaxMs: spec.softMaxMs,
            },
          });
        }
      }

      if (violations.length > traceViolStart) {
        brokenByIndex.add(traceIndex);
        if (result?.status === "succeeded") brokeOtherRules++;
      }

      // Build unified per-run diagnosis covering ALL rules (outcome + structural/policy violations).
      // A run can NEVER show PASS when any violation (e.g. unapproved_tool or security_finding) hit it.
      if (caseDetails) {
        const traceViolations = violations.slice(traceViolStart);
        const traceWarnings = warnings.slice(traceWarnStart);
        const strictTraceWarnings = strictWarnings ? traceWarnings : [];
        const flaggedTools = new Map<string, string>();
        for (const v of traceViolations) {
          if (v.canonicalToolKey && !flaggedTools.has(v.canonicalToolKey)) {
            flaggedTools.set(v.canonicalToolKey, v.kind);
          }
        }
        const { steps, totalDurationMs } = buildCaseStepsDetail(
          recordedSteps,
          outcome,
          contract.hardInvariants.writePreconditions,
          flaggedTools,
        );
        const outcomeDiag = result && outcome
          ? describeCaseDiagnosis(result, trace, caseLabel, scopeSteps, outcome, contract.hardInvariants.writePreconditions, failedRules, lookupIndex, contract)
          : {};
        const issueKinds: string[] = [];
        if (result && result.status !== "succeeded") issueKinds.push(result.reason);
        for (const v of traceViolations) if (!issueKinds.includes(v.kind)) issueKinds.push(v.kind);
        for (const w of strictTraceWarnings) if (!issueKinds.includes(w.kind)) issueKinds.push(w.kind);

        let unifiedStatus: CheckCaseDetail["status"] = result?.status ?? "succeeded";
        let primaryReason: string | undefined = result && result.status !== "succeeded" ? result.reason : undefined;
        let offendingTool: string | undefined;
        let { detail, fix, idComparison, mismatchedArgs: wrongArgs, writeCallCount } = outcomeDiag;
        const neverRan = (needed: unknown): needed is string => typeof needed === "string" && preparingTools(contract).has(needed) && !readsOf(needed).length;
        const describeSkipped = (tool: string, needed: string) => ({
          detail: `${tool} needs what ${needed} returns, and ${needed} never ran.`,
          fix: `Call ${needed} first and use its result in ${tool}. If a run without ${needed} can be right, add a good run that has none and learn the rule again. Every later run may then skip it.`,
        });
        let skippedTool = primaryReason === "write_precondition_missing" ? failedRules.map(({ rule }) => rule.requiredReadTool).find(neverRan) : undefined;
        if (skippedTool) ({ detail, fix } = describeSkipped(outcome!.canonicalToolKey, skippedTool));
        if (unknownStep && primaryReason === "outcome_read_unknown" && !failedRules.length) ({ detail, fix } = unknownStep);
        let stepReply: string | undefined;
        const refused = primaryReason === "outcome_missing" ? refusedBefore(contract, scopeSteps) : undefined;
        if (refused) {
          offendingTool = refused.tool;
          stepReply = refused.shown;
          detail = `${refused.tool} ${refused.shown ? `replied ${refused.shown}` : "said no"}, and ${outcome!.canonicalToolKey} was never called.`;
          fix = STOPPED_AFTER_NO;
        }
        if (stepProblem && result === stepProblem.result) {
          ({ detail, fix, observedReply: stepReply, tool: offendingTool, mismatchedArgs: wrongArgs } = stepProblem);
          idComparison = undefined;
        }
        const [unclearAt] = unclearElsewhere;
        if (unclearAt && primaryReason === "outcome_value_unclear" && !failedRules.length) {
          offendingTool = unclearAt.rule.writeTool;
          ({ detail, fix, mismatchedArgs: wrongArgs } = describeUnclearValue(unclearAt.write, unclearAt.rule, unclearAt.read, trace.rootInput) ?? {});
        }

        if (traceViolations.length > 0) {
          unifiedStatus = "failed";
          // Acting on an unfinished job is more serious than another fixed value, as a refusal is.
          const waitFirst = action && !failedRules.length && (primaryReason === "outcome_argument_changed" || (primaryReason === "outcome_argument_missing" && fixedIn(action, outcome!, "missing").length))
            ? traceViolations.find(v => v.kind === "wait_unfinished") : undefined;
          const firstViol = waitFirst ?? traceViolations[0]!;
          if (!primaryReason || result?.status === "unverified" || waitFirst) {
            primaryReason = firstViol.kind;
            offendingTool = firstViol.canonicalToolKey || undefined;
            const exp = plainExplanation(firstViol.kind);
            // Every tool that needs the mark goes into one file, or the next check fails on the second one.
            const unmarked = [...new Set(traceViolations.flatMap(v => {
              const tool = v.canonicalToolKey;
              if (!tool || tool === outcome?.canonicalToolKey) return [];
              if (v.kind === "repeat_loop_violation") return loopFixes.get(tool)?.markRead ? [tool] : [];
              return v.kind === "unverified_retry_after_error" && Number(v.metadata.retryCount) <= LOOKUP_RETRIES && (loopFixes.get(tool)?.markRead ?? true) &&
                scopeSteps.some(s => s.canonicalToolKey === tool && s.policy.sideEffect !== "mutating" && !(s.policy.verified && s.policy.sideEffect === "read_only")) ? [tool] : [];
            }))];
            // One that changes something can't be marked like that. A person can still know that a second call does no harm.
            const retried = [...new Set(traceViolations.flatMap(({ kind, canonicalToolKey: tool, metadata }) =>
              tool && tool !== outcome?.canonicalToolKey && contract.tools[tool] && lostBeside(tool, droppedByTool.get(tool) ?? [], retryRes.cleanSteps, contract) + (droppedByTool.get(tool)?.length ?? 0) <= LOOKUP_RETRIES && (loopFixes.get(tool)?.safeRetry ?? kind === "unverified_retry_after_error") &&
                (kind === "repeat_loop_violation" || (kind === "unverified_retry_after_error" && Number(metadata.retryCount) <= LOOKUP_RETRIES)) ? [tool] : []))];
            const onlyReads = unmarked.filter(tool => !(retried.includes(tool) && ["acts", "reports"].includes(toolRole(tool, scopeSteps.find(s => s.canonicalToolKey === tool)?.mcpServer))));
            const retryAdvice = [...(onlyReads.length ? [markReadOnlyAdvice(onlyReads)] : []), ...(retried.length ? [safeToRetryAdvice(retried)] : [])];
            const loop = firstViol.kind === "repeat_loop_violation" ? loopFixes.get(offendingTool!) : undefined;
            detail = firstViol.kind === "unapproved_tool" && offendingTool
              ? `Called unexpected tool "${offendingTool}", which is not in the approved test baseline.`
              : firstViol.message;
            fix = detail === describeLostCall(offendingTool!, true) ? [lostCallFix(offendingTool!), ...retryAdvice].join(" ")
              : loop?.safeRetry ? [plainExplanation("unverified_retry_after_error").fix, ...retryAdvice].join(" ")
              : loop ? loopAdvice(offendingTool!, loop, unmarked, outcome?.canonicalToolKey)
                : firstViol.kind === "unverified_retry_after_error" && [...onlyReads, ...retried].includes(offendingTool!) ? [exp.fix, ...retryAdvice].join(" ") : exp.fix;
            const wait = firstViol.kind === "wait_unfinished" && waitProblems.find(({ rule }) => rule.tool === offendingTool);
            if (wait) {
              ({ detail, fix } = describeWait(wait.rule, wait, outcome!.canonicalToolKey));
              stepReply = wait.ended;
            }
            const acceptable = firstViol.kind === "security_finding" && acceptedKindOf({ kind: firstViol.metadata.findingKind as SecurityFindingKind, metadata: firstViol.metadata as Record<string, string> });
            if (acceptable) {
              fix = `Read the call. If it is right for this agent, learn the rule again with --accept-call ${offendingTool}=${acceptable}, ` +
                `or add "acceptedCalls": ["${acceptable}"] to this tool under tools in contract.json. If not, fix the agent.`;
            }
            idComparison = undefined;
            wrongArgs = undefined;
            writeCallCount = undefined;
            if (firstViol.kind === "outcome_duplicate" && lostSteps.has(offendingTool!)) {
              fix = `${lostCallFix(offendingTool!)} ${safeToRetryAdvice([offendingTool!])}`;
            } else if (firstViol.kind === "outcome_duplicate") {
              writeCallCount = repeatedSteps.get(offendingTool!);
              detail = `${offendingTool} made ${writeCallCount} records in one run, and the good runs made one. ${outcome!.canonicalToolKey} used only one of them.`;
              fix = `Make sure that only one code path calls ${offendingTool}, and that a second attempt uses the first record. If a second one can be right, add a good run that makes two and learn the rule again. Every later run may then make several.`;
            }
            const needed = firstViol.metadata.requiredReadTool;
            if (firstViol.kind === "write_precondition_missing" && neverRan(needed)) {
              skippedTool = needed;
              offendingTool = String(firstViol.metadata.writeTool);
              ({ detail, fix } = describeSkipped(offendingTool, needed));
            }
            const wrong = firstViol.kind === "write_precondition_uncorrelated" ? wrongElsewhere.filter(w => w.rule.writeTool === offendingTool && !w.missing) : [];
            const left = firstViol.kind === "outcome_argument_missing" ? wrongElsewhere.filter(w => w.rule.writeTool === offendingTool && w.missing) : [];
            if (left[0]) {
              ({ detail, fix } = describeLeftOut(offendingTool!, left.map(w => w.rule)));
              wrongArgs = left.map(w => w.rule.correlatedArgPath);
            }
            const lead = wrong.find(w => isIdField(w.rule.correlatedArgPath)) ?? wrong[0];
            if (lead && !lead.read) {
              ({ detail, fix, mismatchedArgs: wrongArgs } = describeWrongInput(lead.write, lead.rule,
                [...new Set(wrong.map(w => w.rule.correlatedArgPath))].filter(arg => arg !== lead.rule.correlatedArgPath), contract, trace.rootInput));
            } else if (lead) {
              ({ detail, fix, idComparison, mismatchedArgs: wrongArgs } = describeWrongValue(lead.write, lead.rule, wrong.map(w => w.rule), lead.read,
                readsOf(lead.rule.requiredReadTool), caseLabel, lookupIndex, contract));
            }
          }
        } else if (strictTraceWarnings.length > 0 && unifiedStatus === "succeeded") {
          unifiedStatus = "failed";
          const firstWarn = strictTraceWarnings[0]!;
          primaryReason = firstWarn.kind;
          offendingTool = firstWarn.canonicalToolKey || undefined;
          detail = firstWarn.message;
          fix = plainExplanation(firstWarn.kind).fix;
        }

        // The headline has room for one tool. Name the others too, or the reader repairs only the first.
        const led = primaryReason === "write_precondition_uncorrelated" || primaryReason === "outcome_argument_missing" ? offendingTool : undefined;
        const alsoWrong = [...new Map(wrongElsewhere.filter(w => w.rule.writeTool !== led)
          .map(({ rule }) => [`${rule.writeTool}\0${rule.correlatedArgPath}`, { tool: rule.writeTool, argPath: rule.correlatedArgPath }])).values()];

        caseDetails.set(traceIndex, mergeCaseDetail(caseDetails.get(traceIndex), {
          traceIndex,
          caseLabel,
          ...(publicTraceRef ? { traceRef: publicTraceRef } : {}),
          selection: "eligible",
          status: unifiedStatus,
          ...(primaryReason ? { reason: primaryReason } : {}),
          ...(issueKinds.length ? { issues: issueKinds } : {}),
          ...(offendingTool ? { offendingTool } : {}),
          ...(detail ? { detail } : {}),
          ...(fix ? { fix } : {}),
          ...(idComparison ? { idComparison } : {}),
          ...(wrongArgs ? { mismatchedArgs: wrongArgs } : {}),
          ...(alsoWrong.length ? { alsoWrong } : {}),
          ...(outcomeDiag.observedReply ?? stepReply ? { observedReply: outcomeDiag.observedReply ?? stepReply } : {}),
          ...(writeCallCount !== undefined ? { writeCallCount } : {}),
          ...(skippedTool ? { skippedTool } : {}),
          ...(outcomeDiag.timingOverlapMs !== undefined ? { timingOverlapMs: outcomeDiag.timingOverlapMs } : {}),
          totalDurationMs,
          steps,
        }));
      }
    }

    const outcomes = outcome && summarizeOutcomes(results);
    if (outcome && outcomes) {
      if (forbiddenChecked > 0) {
        outcomes.forbidden = { checked: forbiddenChecked, violated: forbiddenViolated };
      }
      Object.assign(outcomes, sumRefused(refusedInContract));
      if (brokeOtherRules) outcomes.brokeOtherRules = brokeOtherRules;
      addOutcomeFindings(contract.contractId, outcome, outcomes, mismatchedArgs, missingArgs, changedArgs, violations, warnings, blockUnverified);
      if (forbiddenViolated > 0) {
        violations.push({
          kind: "outcome_forbidden",
          contractId: contract.contractId,
          canonicalToolKey: outcome.canonicalToolKey,
          traceRef: "aggregate",
          message: `${forbiddenViolated} of ${forbiddenChecked} forbidden/excluded case(s) called "${outcome.canonicalToolKey}". Zero calls allowed.`,
          metadata: {
            count: forbiddenViolated,
            checked: forbiddenChecked,
            requiredArgPath: outcome.requiredArgPath,
            successPath: outcome.successPath,
          },
        });
      }
    }

    // Files from before version 3 have no preparing steps, and can't say that they lack one.
    const unchecked = contractFile.schemaVersion < 3 && outcome ? traces.filter(trace => traceMatchesContract(trace, contract, contractFile.contracts.length))
      .map(trace => uncheckedMaker(contract, trace.steps.filter(s => s.agentScopeId === contract.agentScopeId), trace.rootInput)).find(Boolean) : undefined;
    const unread = contractFile.schemaVersion < 3 && outcome ? traces.filter(trace => traceMatchesContract(trace, contract, contractFile.contracts.length))
      .map(trace => unreadRefusal(contract, trace.steps.filter(s => s.agentScopeId === contract.agentScopeId), trace.rootInput)).find(Boolean) : undefined;
    // If the rule compares what the tool was given, all that is left to say is that it doesn't read the reply.
    if (unchecked && !(unchecked.compared.length && unread === unchecked.tool)) {
      const { tool, compared } = unchecked;
      warnings.push({
        kind: "first_step_unchecked", contractId: contract.contractId, canonicalToolKey: tool,
        message: compared.length
          ? `This rule comes from an older habaki. It compares only ${quoted(compared)} of ${tool} and doesn't read its reply, so a run passes if ${tool} says no and ${outcome!.canonicalToolKey} still runs. Learn the rule again from your good runs.`
          : `This rule comes from an older habaki and doesn't compare what ${tool} was given, so a wrong value there passes. Learn the rule again from your good runs.`,
        metadata: { schemaVersion: contractFile.schemaVersion },
      });
    }
    // `habaki contract` and older versions don't save which values belong to one item.
    const mixed = outcome && contract.hardInvariants.writePreconditions.filter(rule => isCopiedRule(rule) && !rule.sameItem);
    const mixing = mixed && traces.filter(trace => traceMatchesContract(trace, contract, contractFile.contracts.length))
      .map(trace => mixesItems(mixed, trace.steps.filter(s => s.agentScopeId === contract.agentScopeId))).find(Boolean);
    if (mixing) {
      warnings.push({
        kind: "list_items_unchecked", contractId: contract.contractId, canonicalToolKey: mixing.tool,
        message: `In at least one run ${mixing.tool} got ${quoted(mixing.args)} from different items of the list from ${mixing.read}. This rule doesn't compare which item they come from, so it doesn't fail the run. Learn the rule again with habaki protect.`,
        metadata: { mismatchedArgs: mixing.args.join(", ") },
      });
    }
    if (unread) {
      warnings.push({
        kind: "first_step_unchecked", contractId: contract.contractId, canonicalToolKey: unread,
        message: `In at least one run ${unread} said no and ${outcome!.canonicalToolKey} still ran. This rule comes from an older habaki and doesn't read that reply, so it doesn't fail the run. Learn the rule again from your good runs.`,
        metadata: { schemaVersion: contractFile.schemaVersion },
      });
    }

    if (tracesEvaluated === 0) {
      warnings.push({
        kind: "no_matching_traces",
        contractId: contract.contractId,
        message: `No traces matched contract "${contract.contractId}" (scope=${contract.agentScopeId}).`,
        metadata: { agentScopeId: contract.agentScopeId, ...describeTags(rawTraces, contract, privacy) },
      });
    }

    const contractViolations = violations.length - violStart;
    const contractWarnings = warnings.length - warnStart;
    summaries.push({
      contractId: contract.contractId,
      clusterId: contract.clusterId,
      tracesEvaluated,
      passed: contractViolations === 0 && !warnings.slice(warnStart).some(w => w.metadata.blocking) &&
        (!strictWarnings || contractWarnings === 0),
      violationCount: contractViolations,
      warningCount: contractWarnings,
      ...(outcomes ? { outcomes } : {}),
    });
  }

  // Individual selectors may intentionally miss a batch, but an entirely
  // unevaluated gate must never produce a passing CI result.
  if (checkedCases.size === 0) {
    for (const summary of summaries) summary.passed = false;
    for (const warning of warnings) if (warning.kind === "no_matching_traces") warning.metadata.blocking = true;
  }
  const passed = checkedCases.size > 0 && summaries.every(summary => summary.passed);
  const outcomes = hasOutcomes ? summarizeOutcomes(outcomeByIndex.values()) : undefined;
  if (outcomes && forbiddenByIndex.size > 0) {
    let violated = 0;
    for (const v of forbiddenByIndex.values()) if (v) violated++;
    outcomes.forbidden = { checked: forbiddenByIndex.size, violated };
  }
  if (outcomes) {
    Object.assign(outcomes, sumRefused(refusedByIndex), sumRetried(retriedByIndex));
    const broke = [...brokenByIndex].filter(index => outcomeByIndex.get(index)?.status === "succeeded").length;
    if (broke) outcomes.brokeOtherRules = broke;
  }
  if (opts.onOutcome) {
    for (const [index, result] of outcomeByIndex) opts.onOutcome(index, result);
  }
  if (opts.onForbidden) {
    for (const [index, violated] of forbiddenByIndex) opts.onForbidden(index, violated);
  }
  if (opts.onCaseDetail && caseDetails) {
    for (let i = 0; i < rawTraces.length; i++) {
      const d = caseDetails.get(i);
      if (d) opts.onCaseDetail(d);
    }
  }

  const accepted = [...new Map(contractFile.contracts.flatMap(c => acceptedCallsOf(c.tools)).map(call => [`${call.kind}\0${call.tool}`, call])).values()];
  const report: CheckReport = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    passed,
    strictWarnings,
    ...(contractFile.showCaseNames ? { showCaseNames: true as const } : {}),
    tracesChecked: checkedCases.size,
    ...(outcomes ? { outcomes } : {}),
    contractsEvaluated: summaries,
    violations,
    warnings,
    ...(accepted.length ? { acceptedCalls: accepted } : {}),
  };
  const noMatch = describeNoMatch(report);
  if (noMatch) {
    for (const warning of warnings) if (warning.kind === "no_matching_traces") warning.message = `${noMatch.what} ${noMatch.next}`;
  }
  return report;
}

/** In an annotation log, where each case is a few words. */
const MAX_CASES_LISTED = 50;

export interface FormatCheckOptions {
  caseDetails?: CheckCaseDetail[];
  contractFile?: BehavioralContractFile;
  color?: boolean;
  /** Safe display label for the checked input (e.g. file basename). */
  sourceLabel?: string;
  caseNotes?: CaseLabelNotes;
  /** The rules may pass while the comparison with a baseline fails. The first line reports both. */
  diffFailing?: boolean;
  before?: {
    report: CheckReport;
    caseDetails?: CheckCaseDetail[];
    sameCases: boolean;
  };
}

function fmtMsShort(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "-";
  if (ms === 0) return "0 ms";
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;
  return `${ms.toFixed(ms < 10 ? 1 : 0)} ms`;
}

export function formatCheckReport(
  report: CheckReport,
  format: "text" | "json" | "github" = "text",
  formatOpts: FormatCheckOptions = {},
): string {
  if (format === "json") {
    return JSON.stringify(report, null, 2);
  }

  const lines: string[] = [];
  const passed = report.passed && !formatOpts.diffFailing;
  const noMatch = describeNoMatch(report);
  const verdict = passed
    ? "PASS"
    : !report.passed && report.violations.length === 0 && (report.outcomes?.unverified ?? 0) > 0
      ? "CAN'T TELL"
      : "FAIL";

  if (format === "github") {
    if (report.outcomes) {
      const { eligible, succeeded, failed, unverified, reasons, forbidden } = report.outcomes;
      const uncounted = describeUncounted(report.outcomes);
      const other = describeOtherFailures(report);
      const forbidPart = forbidden
        ? ` | Forbidden branches: ${forbidden.checked - forbidden.violated}/${forbidden.checked} clean${forbidden.violated ? `, ${forbidden.violated} violated` : ""}`
        : "";
      lines.push(`Outcomes: ${eligible} eligible, ${succeeded} succeeded, ${failed} failed, ${unverified} unverified${other ? `, ${other}` : ""}${forbidPart}${uncounted ? ` | Calls: ${uncounted}` : ""}`);
      const counts = Object.entries(reasons).map(([reason, count]) => `${reason}=${count}`);
      if (counts.length) lines.push(`Outcome reasons: ${counts.join(", ")}`);
    }
    const listed = (formatOpts.caseDetails ?? []).filter(c => c.status === "failed" || c.status === "unverified");
    if (listed.length) {
      const some = listed.slice(0, MAX_CASES_LISTED).map(c => `${c.caseLabel}${c.reason ? ` (${c.reason})` : ""}`);
      lines.push(`Cases: ${some.join(", ")}${listed.length > some.length ? ` and ${listed.length - some.length} more` : ""}`);
      lines.push(...explainCaseLabels(listed.map(c => c.caseLabel), { ...formatOpts.caseNotes, showCaseNames: report.showCaseNames }));
    }
    if (report.acceptedCalls) lines.push(`Accepted by this rule: ${describeAcceptedCalls(report.acceptedCalls)}`);
    if (noMatch) lines.push(`::error title=habaki no_matching_traces::${githubLogText(`${noMatch.what} ${noMatch.next}`)}`);
    for (const v of report.violations) {
      lines.push(
        `::error title=habaki ${v.kind} (${githubLogText(v.canonicalToolKey, true)})::${githubLogText(`[${v.contractId} ${v.traceRef}] ${v.message}`)}`,
      );
    }
    for (const w of report.warnings) {
      if (noMatch && w.kind === "no_matching_traces") continue;
      const toolPart = w.canonicalToolKey ? ` (${w.canonicalToolKey})` : "";
      const refPart = w.traceRef ? ` ${w.traceRef}` : "";
      lines.push(
        `::${w.metadata.blocking ? "error" : "warning"} title=habaki ${w.kind}${githubLogText(toolPart, true)}::${githubLogText(`[${w.contractId}${refPart}] ${w.message}`)}`,
      );
    }
    lines.push(
      `habaki check ${passed ? "PASSED" : "FAILED"}: ${report.tracesChecked} trace(s), ` +
        `${report.violations.length} violation(s), ${report.warnings.length} warning(s).` +
        unexpectedWrites(report, formatOpts.caseDetails).map(({ text, howToFail }) => ` UNEXPECTED CHANGE: ${text} ${howToFail}`).join(""),
    );
    // A log is read from the top, so the verdict comes first.
    return [lines.pop()!, ...lines].map(line => ciLog(printable(line))).join("\n");
  }

  const useColor = Boolean(formatOpts.color);
  const paint = (code: string, s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
  const red = (s: string) => paint("31", s);
  const green = (s: string) => paint("32", s);
  const yellow = (s: string) => paint("33", s);
  const dim = (s: string) => paint("2", s);
  const bold = (s: string) => paint("1", s);

  const cases = formatOpts.caseDetails;
  const writeTool = formatOpts.contractFile?.contracts[0]?.hardInvariants.outcome?.canonicalToolKey;
  const before = formatOpts.before;

  // A fix leads the output. Any other comparison follows the verdict, so the first line matches the exit code.
  const comparison: string[] = [];
  if (before) {
    const prev = before.report;
    const gap = describeComparisonGap(report, prev, before.sameCases);
    if (gap) {
      if (!noMatch) comparison.push(yellow(`! Before → After comparison unavailable: ${gap}.`));
    } else if (!prev.passed && passed) {
      const fixedLabels = (before.caseDetails ?? [])
        .filter(b => (b.status === "failed" || b.status === "unverified") &&
          (cases?.find(c => c.caseLabel === b.caseLabel)?.status === "succeeded" ||
            cases?.find(c => c.caseLabel === b.caseLabel)?.status === "clean"))
        .map(b => b.caseLabel);
      const who = fixedLabels.length
        ? `${fixedLabels.join(", ")} now ${fixedLabels.length === 1 ? "passes" : "pass"}. Nothing else broke.`
        : "Previously failing runs now pass.";
      lines.push(`${green(bold("✓ FIXED"))}  ${who}`);
      if (prev.outcomes && report.outcomes) {
        lines.push(dim(`  Verified completions: ${prev.outcomes.succeeded}/${prev.outcomes.eligible} → ${report.outcomes.succeeded}/${report.outcomes.eligible} (same evaluation inputs)`));
      }
    } else {
      const compPart = prev.outcomes && report.outcomes
        ? `Completions ${prev.outcomes.succeeded}/${prev.outcomes.eligible} → ${report.outcomes.succeeded}/${report.outcomes.eligible}`
        : "";
      comparison.push(dim(`Before → After (same inputs): ${[compPart, `violations ${prev.violations.length} → ${report.violations.length}`].filter(Boolean).join(" · ")}`));
    }
  }

  const verdictBadge = passed
    ? green(bold("✓ PASS"))
    : verdict === "CAN'T TELL"
      ? yellow(bold("? CAN'T TELL"))
      : red(bold("✗ FAIL"));
  const headline = report.passed && !passed
    ? "The rules passed, but the runs are worse than the baseline."
    : describeReportHeadline(report, cases);
  lines.push(`${verdictBadge}  ${bold(headline)}${report.strictWarnings ? dim(" (strict warnings)") : ""}`);

  // Beside the verdict, so that nobody reads the pass and stops there.
  const unexpected = unexpectedWrites(report, cases);
  for (const { text, howToFail } of unexpected) lines.push(`${yellow(bold("! UNEXPECTED CHANGE"))}  ${bold(text)}`, `    ${howToFail}`);

  lines.push(...comparison);

  if (report.outcomes && !noMatch) {
    const { eligible, succeeded, failed, unverified, forbidden } = report.outcomes;
    const uncounted = describeUncounted(report.outcomes);
    const other = describeOtherFailures(report);
    const forbidPart = forbidden
      ? ` | Should not act: ${forbidden.checked - forbidden.violated}/${forbidden.checked} untouched${forbidden.violated ? `, ${forbidden.violated} acted` : ""}`
      : "";
    lines.push(dim(`Outcomes: ${eligible} eligible, ${succeeded} succeeded, ${failed} failed, ${unverified} unverified${other ? `, ${other}` : ""}${forbidPart}${uncounted ? ` | Calls: ${uncounted}` : ""}`));
  }
  if (report.acceptedCalls && !noMatch) lines.push(dim(`Accepted by this rule: ${describeAcceptedCalls(report.acceptedCalls)}`));
  if (formatOpts.sourceLabel) {
    lines.push(dim(`Checked: ${formatOpts.sourceLabel}`));
  }
  if (noMatch) {
    lines.push("", `  Next: ${noMatch.next}`);
    return lines.join("\n");
  }

  // Per-run named breakdown when caseDetails are available (the default for CLI check!)
  if (cases && cases.length > 0) {
    const failedCases = cases.filter(c => c.status === "failed");
    const uncertainCases = cases.filter(c => c.status === "unverified");
    const passedCases = cases.filter(c => c.status === "succeeded");
    const cleanNoOpCases = cases.filter(c => c.status === "clean");
    const excludedCases = cases.filter(c => c.status === "excluded");

    const describeRun = (c: CheckCaseDetail): string[] => {
      const lines: string[] = [];
      if (c.idComparison) {
        const cmp = c.idComparison;
        lines.push(`      ${cmp.readTool}  returned  ${cmp.lookupToken}`);
        lines.push(`      ${cmp.writeTool}  received  ${red(cmp.writeToken)}${cmp.matchedCaseLabel ? `  ${red(`← matches ${cmp.matchedCaseLabel}'s lookup`)}` : ""}`);
        const others = c.mismatchedArgs?.slice(1) ?? [];
        if (others.length) lines.push(`      ${quoted(others)} did not match either`);
        lines.push(dim("      Nothing errored, so this looked like a success."));
      } else if (c.timingOverlapMs !== undefined) {
        const readStep = c.steps.find(s => s.role === "read");
        const writeStep = c.steps.find(s => s.role === "write");
        if (readStep && writeStep && readStep.offsetMs !== null && readStep.durationMs !== null && writeStep.offsetMs !== null && writeStep.durationMs !== null) {
          lines.push(`      ${readStep.canonicalToolKey}  ${fmtMsShort(readStep.offsetMs)} → ${fmtMsShort(readStep.offsetMs + readStep.durationMs)}`);
          lines.push(`      ${writeStep.canonicalToolKey}  ${fmtMsShort(writeStep.offsetMs)} → ${fmtMsShort(writeStep.offsetMs + writeStep.durationMs)}  ${red(`← ${c.timingOverlapMs} ms overlap`)}`);
        } else if (c.detail) {
          lines.push(`      ${c.detail}`);
        }
      } else if (c.reason === "outcome_missing" && c.steps.length > 0) {
        const chain = c.steps.map(s => `${s.canonicalToolKey}${s.isError ? " ✗" : " ✓"}`).join(" → ");
        lines.push(`      ${chain} → ${red(`${writeTool ?? "required tool"} never called`)}`);
      } else if (c.reason === "outcome_duplicate" && writeTool && (c.writeCallCount !== undefined || !c.detail)) {
        lines.push(`      ${c.offendingTool ?? writeTool} called ${red(`${c.writeCallCount ?? 2}×`)} (expected once)`);
      } else if (c.detail) {
        lines.push(`      ${c.detail}`);
      }

      if (c.fix) {
        lines.push(`      ${dim("Fix:")} ${c.fix}`);
      }
      const also = describeAlso(c);
      if (also) lines.push(`      Also: ${also}`);
      return lines;
    };
    const renderRuns = (runs: CheckCaseDetail[], mark: string) => {
      const described = runs.map(c => ({ c, headline: plainCaseHeadline(c, writeTool), body: describeRun(c) }));
      for (const group of groupSame(described, ({ headline, body }) => [headline, ...body].join("\n"))) {
        const { headline, body } = group[0]!;
        const names = group.map(({ c }) => ({ label: c.caseLabel, ref: c.traceRef && c.traceRef !== c.caseLabel ? dim(` [${c.traceRef}]`) : "" }));
        lines.push("", group.length === 1 ? `  ${mark} ${bold(names[0]!.label)}  ${bold(headline)}${names[0]!.ref}` : `  ${mark} ${bold(`${group.length} runs`)}  ${bold(headline)}`);
        if (group.length > 1) lines.push(`      ${names.map(({ label, ref }) => label + ref).join(", ")}`);
        lines.push(...body);
      }
    };

    renderRuns(failedCases, red("✗"));
    renderRuns(uncertainCases, yellow("?"));

    const fineParts: string[] = [];
    if (passedCases.length > 0) {
      const sample = passedCases.length <= 6
        ? ` (${passedCases.map(c => c.caseLabel).join(", ")})`
        : "";
      fineParts.push(`${passedCases.length} passed${sample}`);
    }
    if (cleanNoOpCases.length > 0) {
      const sample = cleanNoOpCases.length <= 4
        ? ` (${cleanNoOpCases.map(c => c.caseLabel).join(", ")}, 0 calls)`
        : "";
      fineParts.push(`${cleanNoOpCases.length} should not act${sample}`);
    }
    if (excludedCases.length > 0) {
      fineParts.push(`${excludedCases.length} outside scope`);
    }
    if (fineParts.length > 0) {
      lines.push("");
      lines.push(`  ${green("✓")} ${fineParts.join(" · ")}`);
    }

    // Only labels that are printed above need explaining, and an untagged run only when it needs attention.
    const attention = [...failedCases, ...uncertainCases];
    const quiet = [...(passedCases.length <= 6 ? passedCases : []), ...(cleanNoOpCases.length <= 4 ? cleanNoOpCases : [])];
    const notes = explainCaseLabels([
      ...attention.flatMap(c => [c.caseLabel, ...(c.idComparison?.matchedCaseLabel ? [c.idComparison.matchedCaseLabel] : [])]),
      ...quiet.map(c => c.caseLabel).filter(label => !label.startsWith("Case #")),
    ], { ...formatOpts.caseNotes, showCaseNames: report.showCaseNames });
    if (notes.length) lines.push("", ...notes.map(note => dim(`  ${note}`)));

    const advisoryWarnings = report.warnings.filter(w => !w.metadata.blocking && w.kind !== "no_matching_traces" && w.kind !== "unexpected_write");
    if (advisoryWarnings.length > 0) {
      lines.push("");
      lines.push(dim(report.strictWarnings ? "Warnings (strict mode, blocks CI):" : "Advisory warnings (does not block CI):"));
      // The same new tool in fifty runs is one thing to look at.
      const sentences = new Map<string, { count: number; kind: string }>();
      for (const w of advisoryWarnings) {
        const inFull = ["first_step_unchecked", "list_items_unchecked", "new_optional_tool", "repeated_lookup"].includes(w.kind);
        const text = inFull ? w.message : `${plainExplanation(w.kind).headline}${w.canonicalToolKey ? ` on ${w.canonicalToolKey}` : ""}`;
        sentences.set(text, { count: (sentences.get(text)?.count ?? 0) + 1, kind: w.kind });
      }
      for (const [text, { count, kind }] of sentences) {
        lines.push(`  ${yellow("!")} ${count > 1 ? `${count} times: ` : ""}${text} ${dim(`(${kind})`)}`);
      }
    }
    return lines.join("\n");
  }

  // Fallback when called without per-run caseDetails (direct programmatic callers)
  const formatEntry = (
    mark: string,
    kind: string,
    tool: string | undefined,
    traceRef: string | undefined,
    count: number | undefined,
    fallbackMsg: string,
  ) => {
    const exp = plainExplanation(kind);
    const countLabel = count !== undefined ? `${count} run${count === 1 ? "" : "s"} · ` : "";
    const toolLabel = tool ? ` on ${tool}` : "";
    const refLabel = traceRef && traceRef !== "aggregate" ? ` [${traceRef}]` : "";
    const detail = count !== undefined ? exp.shortCause : fallbackMsg;
    return [
      `  ${mark} ${countLabel}${exp.headline}${toolLabel} (${kind})${refLabel}`,
      `      ${detail}`,
    ];
  };

  if (report.violations.length > 0) {
    lines.push("");
    lines.push("What broke:");
    for (const v of report.violations) {
      const count = typeof v.metadata.count === "number" ? v.metadata.count : undefined;
      lines.push(...formatEntry(red("✗"), v.kind, v.canonicalToolKey, v.traceRef, count, v.message));
    }
  }

  const blockingWarnings = report.warnings.filter(w => Boolean(w.metadata.blocking));
  const advisoryWarnings = report.warnings.filter(w => !w.metadata.blocking && w.kind !== "unexpected_write");

  if (blockingWarnings.length > 0) {
    lines.push("");
    lines.push("Can't tell (blocks CI):");
    for (const w of blockingWarnings) {
      const count = typeof w.metadata.count === "number" ? w.metadata.count : undefined;
      lines.push(...formatEntry(yellow("?"), w.kind, w.canonicalToolKey, w.traceRef, count, w.message));
    }
  }

  if (advisoryWarnings.length > 0) {
    lines.push("");
    lines.push(report.strictWarnings ? "Warnings (strict mode, blocks CI):" : "Advisory warnings (does not block CI):");
    for (const w of advisoryWarnings) {
      const count = typeof w.metadata.count === "number" ? w.metadata.count : undefined;
      lines.push(...formatEntry(yellow("!"), w.kind, w.canonicalToolKey, w.traceRef, count, w.message));
    }
  }

  return lines.join("\n");
}

export async function writeCheckReport(report: CheckReport, outPath: string): Promise<string> {
  return writePrivateJson(outPath, report);
}
