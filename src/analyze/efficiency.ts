import { createHash } from "node:crypto";
import type { HabakiConfig } from "../config.js";
import type { BehavioralContractFile } from "../ir/contract.js";
import type { NormalizedTrace } from "../ir/trace.js";
import type { ScanCostSummary, ScanReport } from "../ir/workflow.js";
import { caseOf, isHiddenCaseLabel, isPublicCaseLabel, labelCases } from "./case-names.js";
import { checkTracesAgainstContract } from "./check.js";
import { compareCaseValues, describeCaseValues, type CaseCall, type ChangedValues } from "./case-values.js";
import { computeScanCostSummary, pricedTokenPct } from "./cost.js";
import { canonicalJson } from "./retries.js";

declare module "../ir/workflow.js" {
  interface EfficiencySummary {
    /**
     * Sorted digests binding each evaluation label to its input mix and eligibility. A case with a hidden name and no
     * input has none, because its digest would confirm a guess of the name alone.
     */
    caseInputFingerprints?: string[];
    /** Cases that have no digest, so nobody can tell whether they are the same ones next time. */
    uncomparedCases?: number;
    /** Count of forbidden/no-op branch traces checked and violated (when forbid rules exist). */
    forbiddenChecked?: number;
    forbiddenViolated?: number;
  }
}

export function completePricing(cost: ScanCostSummary | undefined, attempts: number): boolean {
  return !!cost && attempts > 0 && cost.pricedTraceCount === attempts && !cost.unmeteredTurns &&
    cost.estimatedTotalUsd !== null && !cost.unpricedModels.length &&
    cost.byModel.every(m => m.estimatedUsd !== null || m.inputTokens + m.outputTokens === 0);
}

// Display totals are rounded to four decimals. Retain sub-cent precision for
// thresholds and unit costs, with a fallback for older reports.
function spend(cost: ScanCostSummary | undefined): number | null {
  return cost?.usdPerPricedSession != null
    ? cost.usdPerPricedSession * cost.pricedTraceCount : cost?.estimatedTotalUsd ?? null;
}

/** The number in `t4`. These names have their own list, which older versions of habaki also read. */
function caseOrdinal(label: string): number | undefined {
  const match = /^case:t([1-9][0-9]{0,5})$/.exec(label);
  return match ? Number(match[1]) : undefined;
}

type CaseCounts = Pick<ScanEfficiency, "caseCounts" | "namedCaseCounts" | "hiddenCaseCounts">;
type ScanEfficiency = NonNullable<ScanReport["summary"]["efficiency"]>;

/** Attempts per case. Hidden names are left out, so only their counts are saved. */
function countCases(labels: string[]): CaseCounts & { distinct: number; labeled: number } {
  const counts = new Map<string, number>();
  for (const label of labels) if (!label.startsWith("Case #")) counts.set(label, (counts.get(label) ?? 0) + 1);
  const caseCounts: [number, number][] = [];
  const named: [string, number][] = [];
  const hidden: number[] = [];
  for (const [label, count] of counts) {
    const ordinal = caseOrdinal(label);
    if (ordinal !== undefined) caseCounts.push([ordinal, count]);
    else if (isHiddenCaseLabel(label)) hidden.push(count);
    else named.push([label, count]);
  }
  return {
    caseCounts: caseCounts.sort(([a], [b]) => a - b),
    ...(named.length ? { namedCaseCounts: named.sort(([a], [b]) => (a < b ? -1 : 1)) } : {}),
    ...(hidden.length ? { hiddenCaseCounts: hidden.sort((a, b) => a - b) } : {}),
    distinct: counts.size,
    labeled: [...counts.values()].reduce((a, b) => a + b, 0),
  };
}

const hasInput = (input: unknown): boolean =>
  input != null && (typeof input === "object" ? Object.keys(input).length > 0 : String(input).trim() !== "");

/** Bind labels to the reviewed inputs without persisting labels, prompts or trace IDs.
 * Include excluded and forbidden branches. Reordering and proportional reruns preserve the digests. */
function caseInputFingerprints(
  traces: NormalizedTrace[],
  selected: Set<number>,
  forbidden: Set<number>,
  includeForbiddenState: boolean,
  labels: string[],
): { digests: string[]; uncompared: number } {
  const cases = new Map<string, Map<string, number>>();
  const guessable = new Set<string>();
  const digest = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");
  for (const [index, trace] of traces.entries()) {
    const label = caseOf(trace.tags)?.id;
    if (label === undefined) continue;
    if (isHiddenCaseLabel(labels[index]!) && !hasInput(trace.rootInput)) guessable.add(label);
    const inputs = cases.get(label) ?? new Map<string, number>();
    const payload = includeForbiddenState
      ? [label, selected.has(index), forbidden.has(index), trace.rootInput]
      : [label, selected.has(index), trace.rootInput];
    const key = digest(payload);
    inputs.set(key, (inputs.get(key) ?? 0) + 1);
    cases.set(label, inputs);
  }
  const digests = [...cases].filter(([label]) => !guessable.has(label)).map(([, inputs]) => {
    const total = [...inputs.values()].reduce((a, b) => a + b, 0);
    return digest([...inputs.keys()].sort().map(key => [key, inputs.get(key)! / total]));
  }).sort();
  return { digests, uncompared: guessable.size };
}

/** Use the checker's per-input decisions so multiple rules never double-charge an attempt. */
export function attachEfficiency(
  report: ScanReport, traces: NormalizedTrace[], contract: BehavioralContractFile, config: HabakiConfig,
  /** Also describe what each case sent. `like` is the baseline to compare with, `earlier` one that this report replaces. */
  values?: { like?: ScanReport; earlier?: ScanReport },
): void {
  if (contract.schemaVersion < 2) throw new Error("Cost per completion requires an outcome contract, version 2 or 3.");
  const eligible: NormalizedTrace[] = [];
  const { labels } = labelCases(traces, contract.showCaseNames);
  const selected = new Set<number>();
  const forbidden = new Set<number>();
  const hasForbidRule = contract.contracts.some(c =>
    Boolean(c.hardInvariants.outcome?.forbidOnExcluded || c.hardInvariants.outcome?.forbidTagsAny?.length),
  );
  const passed = new Set<number>();
  const calls: Array<CaseCall & { index: number }> = [];
  const { outcomes } = checkTracesAgainstContract(traces, contract, {
    config,
    onOutcome(index, { status }) {
      selected.add(index);
      eligible.push(traces[index]!);
      if (status === "succeeded") passed.add(index);
    },
    onAction(index, action, steps, rule) {
      if (!values) return;
      const run = traces[index]!;
      const prepared = (rule.hardInvariants.preparingSteps ?? []).flatMap(({ tool }) => {
        const found = steps.filter(step => step.canonicalToolKey === tool && !step.isError);
        return found.length === 1 ? found : [];
      });
      for (const call of [action, ...prepared]) {
        calls.push({ index, id: caseOf(run.tags)?.id ?? "", label: labels[index]!, call, run: { ...run, steps }, contract: rule });
      }
    },
    onForbidden(index) {
      forbidden.add(index);
    },
  });
  if (!outcomes) throw new Error("An outcome rule is required.");
  const { distinct, labeled, ...counts } = countCases(labels.filter((_, index) => selected.has(index)));
  const excluded = countCases(labels.filter((_, index) => !selected.has(index)));
  const fingerprints = caseInputFingerprints(traces, selected, forbidden, hasForbidRule, labels);
  const cost = eligible.length === traces.length ? report.summary.cost : computeScanCostSummary(eligible, config, 0, 0);
  const total = spend(cost);
  // Fingerprint only the reviewed, public outcome rules. Exclude generation dates,
  // private policy overlays, raw trace data and unrelated timing thresholds.
  const rules = contract.contracts.filter(c => c.hardInvariants.outcome).map(c => ({
    scope: c.agentScopeId, selector: c.selector, outcome: c.hardInvariants.outcome,
    prerequisites: c.hardInvariants.writePreconditions,
  }));
  // Without an input anybody could try out values, and nothing says that it is the same case.
  const comparable = calls.filter(({ index, run }) => passed.has(index) && hasInput(run.rootInput));
  const caseValues = values && describeCaseValues(comparable, values.like && (values.like.summary.efficiency?.caseValues ?? []),
    tool => values.earlier?.summary.efficiency?.caseValues?.find(item => item.tool === tool)?.notCompared ?? []);
  report.summary.efficiency = {
    eligible: outcomes.eligible, succeeded: outcomes.succeeded, failed: outcomes.failed,
    unverified: outcomes.unverified, reasons: outcomes.reasons, pricedAttempts: cost?.pricedTraceCount ?? 0,
    pricedTokenPct: pricedTokenPct(cost),
    unmeteredTurns: cost?.unmeteredTurns ?? eligible.reduce((n, t) => n + (t.totals.unmeteredTurns ?? 0), 0),
    estimatedTotalUsd: cost?.estimatedTotalUsd ?? null,
    usdPerCompletion: total !== null && outcomes.succeeded && !outcomes.unverified && completePricing(cost, eligible.length)
      ? total / outcomes.succeeded : null,
    pricingBasis: cost?.pricingBasis,
    outcomeBasis: createHash("sha256").update(canonicalJson(rules)).digest("hex"),
    labeledAttempts: labeled, distinctCases: distinct, ...counts,
    caseInputFingerprints: fingerprints.digests,
    ...(fingerprints.uncompared ? { uncomparedCases: fingerprints.uncompared } : {}),
    ...(excluded.caseCounts.length ? { excludedCaseCounts: excluded.caseCounts } : {}),
    ...(excluded.namedCaseCounts ? { excludedNamedCaseCounts: excluded.namedCaseCounts } : {}),
    ...(excluded.hiddenCaseCounts ? { excludedHiddenCaseCounts: excluded.hiddenCaseCounts } : {}),
    ...(outcomes.forbidden ? {
      forbiddenChecked: outcomes.forbidden.checked,
      forbiddenViolated: outcomes.forbidden.violated,
    } : {}),
    ...(caseValues ? { caseValues } : {}),
  };
}

export interface CostComparison {
  unit: "completion" | "priced session";
  beforeUsd: number | null;
  afterUsd: number | null;
  /** Comparable unit-cost percentage change (null whenever comparability limitations exist). */
  changePct: number | null;
  /** Descriptive arithmetic unit-cost change even when limitations prevent a regression verdict. */
  rawChangePct?: number | null;
  completion?: { before: string; after: string };
  limitations: string[];
  regressions: string[];
  /** Baseline cases that are gone, by the name that results may show. */
  missingCases?: string[];
  /** Why habaki can't tell whether a case is missing. Printed even when nothing else is wrong. */
  casesNotCompared?: string;
  /** Cases that sent other values than their saved good run, with --strict-values. Names only. */
  changedValues?: ChangedValues[];
  /** Cases that sent another ID. A note, or part of `changedValues` with --strict-values. */
  otherIds?: ChangedValues[];
  /** Cases that sent the same IDs and another amount, date or choice. Reported the same way. */
  otherChoices?: ChangedValues[];
  /** Cases that only added or left out an argument. Reported, and never a failure. */
  addedOrLeftOut?: ChangedValues[];
  /** Why the values of the cases weren't compared at all. */
  valuesNotCompared?: string;
  maxTotalUsd?: number;
}

/** Every case a report holds, whichever list it is in. */
function savedCases(e: ScanEfficiency) {
  const ordinals = (pairs: [number, number][] = []) => pairs.map(([id, count]) => [`case:t${id}`, count] as [string, number]);
  // By lower-case name, because Gift-Card and gift-card are one case. The file may hold it as either.
  const names = new Map<string, string>();
  const byCase = (pairs: [string, number][]) => {
    const counts = new Map<string, number>();
    for (const [label, count] of pairs) {
      const id = label.toLowerCase();
      if (!names.has(id)) names.set(id, label);
      counts.set(id, (counts.get(id) ?? 0) + count);
    }
    return counts;
  };
  const eligible = byCase([...ordinals(e.caseCounts), ...(e.namedCaseCounts ?? [])]);
  const excluded = byCase([...ordinals(e.excludedCaseCounts), ...(e.excludedNamedCaseCounts ?? [])]);
  const hidden = e.hiddenCaseCounts ?? [];
  const excludedHidden = e.excludedHiddenCaseCounts ?? [];
  const sum = (counts: Iterable<number>) => [...counts].reduce((a, b) => a + b, 0);
  return {
    names, eligible, excluded, hidden, excludedHidden,
    hiddenCount: hidden.length + excludedHidden.length,
    labeledExcluded: sum(excluded.values()) + sum(excludedHidden),
    known: names.size + hidden.length + excludedHidden.length,
  };
}


/** Keep volume budgets independent of unit economics. Unknown coverage is never a saving. */
export function compareEfficiency(
  before: ScanReport, after: ScanReport, maxTotalUsd?: number, { strictValues = false }: { strictValues?: boolean } = {},
): CostComparison {
  if (maxTotalUsd !== undefined && (!Number.isFinite(maxTotalUsd) || maxTotalUsd < 0)) {
    throw new Error("--max-total-usd must be a finite non-negative amount.");
  }
  const a = before.summary.efficiency, b = after.summary.efficiency;
  const perOutcome = !!(a || b);
  const unitPrice = (s: ScanReport["summary"]) => perOutcome ? s.efficiency?.usdPerCompletion ?? null
    : s.cost?.usdPerPricedSession ?? (s.cost?.estimatedTotalUsd != null && s.cost.pricedTraceCount
      ? s.cost.estimatedTotalUsd / s.cost.pricedTraceCount : null);
  const beforeUsdVal = unitPrice(before.summary);
  const afterUsdVal = unitPrice(after.summary);
  const rawChangePct =
    beforeUsdVal !== null && afterUsdVal !== null && beforeUsdVal > 0
      ? Math.round(((afterUsdVal - beforeUsdVal) / beforeUsdVal) * 1000) / 10
      : null;
  const result: CostComparison = {
    unit: perOutcome ? "completion" : "priced session", beforeUsd: beforeUsdVal,
    afterUsd: afterUsdVal, changePct: null, rawChangePct, limitations: [], regressions: [], maxTotalUsd,
  };
  const { limitations, regressions, beforeUsd, afterUsd } = result;
  const previous = before.summary.cost, current = after.summary.cost;
  const metered = [previous, current].some(cost => cost && cost.totalInputTokens + cost.totalCachedInputTokens + cost.totalOutputTokens > 0);
  const coverage = metered ? "Usage or pricing coverage is incomplete." : "No token usage in these traces.";
  if (maxTotalUsd !== undefined) {
    if ((spend(current) ?? 0) > maxTotalUsd + Number.EPSILON * maxTotalUsd) regressions.push("total_budget_exceeded");
    else if (!completePricing(current, after.summary.tracesClosed)) regressions.push("total_budget_unverified");
  }
  if (before.source !== after.source) limitations.push("Trace source changed.");
  if (before.summary.telemetryMode !== after.summary.telemetryMode) limitations.push("Telemetry mode changed.");
  if (a && b) {
    result.completion = { before: `${a.succeeded}/${a.eligible}`, after: `${b.succeeded}/${b.eligible}` };
    if (!a.outcomeBasis || a.outcomeBasis !== b.outcomeBasis) {
      limitations.push("Reviewed outcome rules changed.");
      regressions.push("outcome_rules_changed");
    }
    if (!a.eligible || !b.eligible) limitations.push("No eligible attempts in one or both reports.");
    if (!b.eligible && a.eligible) regressions.push("outcome_coverage_lost");
    if (a.eligible && b.eligible && b.succeeded * a.eligible < a.succeeded * b.eligible) {
      regressions.push("completion_rate_dropped");
      limitations.push("Completion rate fell.");
    }
    if ((b.forbiddenViolated ?? 0) > 0) {
      regressions.push("forbidden_write_executed");
      limitations.push("A forbidden no-op branch executed the protected write.");
    }
    if (a.unverified || b.unverified) limitations.push("Some outcomes are unverified.");
    if (!a.succeeded || !b.succeeded) limitations.push("No verified completions in one or both reports.");
    const was = savedCases(a), now = savedCases(b);
    const oldPrints = a.caseInputFingerprints ?? [];
    const unlabeled = a.eligible - a.labeledAttempts;
    // Before 1.0, only t1 to t999999 were counted as names. The digests already covered every case tag.
    const savedByOlder = unlabeled > 0 && oldPrints.length > was.known;
    if (savedByOlder) limitations.push("An earlier version of habaki saved the baseline without these case names. Run habaki rebaseline on good runs.");
    else if (unlabeled || b.eligible !== b.labeledAttempts) limitations.push("Give each test case its own case tag, such as case:late-order.");
    if (unlabeled || b.eligible !== b.labeledAttempts) {
      if (b.eligible && b.eligible < a.eligible) regressions.push("outcome_coverage_lost");
      if (a.eligible && !unlabeled && b.eligible !== b.labeledAttempts) regressions.push("case_labels_lost");
    }
    if (unlabeled > 0 && !savedByOlder) {
      result.casesNotCompared = b.eligible === b.labeledAttempts
        ? "The baseline was saved without case names, so habaki can't tell whether a case is missing. Run habaki rebaseline on good runs."
        : "Not every run has a case name, so habaki can't tell whether a case is missing. Give each run a case tag, such as case:late-order, then run habaki rebaseline on good runs.";
    }
    const previousExcluded = before.summary.tracesClosed - a.eligible;
    const currentExcluded = after.summary.tracesClosed - b.eligible;
    const [oldGuessable, newGuessable] = [a.uncomparedCases ?? 0, b.uncomparedCases ?? 0];
    const newPrints = new Set(b.caseInputFingerprints);
    // An earlier version saved a digest for a case that now has none. That alone doesn't mean that the case is gone.
    const unmatched = oldPrints.filter(key => !newPrints.has(key)).length;
    const lost = Math.max(0, unmatched - Math.max(0, newGuessable - oldGuessable));
    // A digest covers the name, so it finds a case under any label. showCaseNames may differ between the two reports.
    const allFound = oldPrints.length > 0 && !lost && oldGuessable <= newGuessable;
    const missing = allFound ? [] : [...new Set([...was.eligible.keys()].filter(id => !now.eligible.has(id))
      .concat([...was.excluded.keys()].filter(id => !now.excluded.has(id))))];
    const fewer = !allFound && (savedByOlder ? oldPrints.length : was.known) > now.known;
    // With more names missing than digests, the names are only hidden now.
    // Only a name that is shown without showCaseNames can't be one of those, so it is gone for certain.
    const certain = unmatched || !oldPrints.length ? [...was.names.keys()].filter(id => !now.names.has(id) && isPublicCaseLabel(was.names.get(id)!)) : [];
    const gone = !oldPrints.length || missing.length <= lost ? [...new Set([...missing, ...certain])] : certain;
    // The names come from a file that somebody may have edited.
    const named = gone.map(id => was.names.get(id)!).filter(label => isPublicCaseLabel(label, true));
    if (gone.length || fewer || (previousExcluded > currentExcluded && previousExcluded > was.labeledExcluded)) {
      regressions.push("evaluation_cases_missing");
      if (named.length) result.missingCases = named;
      limitations.push(named.length
        ? `Candidate is missing baseline cases: ${named.slice(0, 5).join(", ")}${named.length > 5 ? ` and ${named.length - 5} more` : ""}.`
        : "Candidate is missing baseline cases.");
    } else if (lost) {
      regressions.push("case_inputs_changed");
      limitations.push(was.hiddenCount || savedByOlder
        ? "The input or eligibility of a case changed, or a case whose name the baseline leaves out is gone or was renamed."
        : "Candidate inputs or eligibility changed under baseline case labels.");
    } else {
      const guessable = Math.max(oldGuessable, newGuessable);
      if (guessable) {
        result.casesNotCompared = `${guessable === 1 ? "1 case has" : `${guessable} cases have`} a hidden name and no input, so habaki can't tell whether ${guessable === 1 ? "it is" : "they are"} the same as before. ` +
          "Record the input of each run, or use names that results can show.";
      }
      const sameMix = (x: number, y: number) => y * a.eligible === x * b.eligible;
      const sameNames = [...was.eligible].every(([id, count]) => now.eligible.has(id) && sameMix(count, now.eligible.get(id)!));
      // The same cases can be named in one report and hidden in the other.
      const everyCount = (e: ScanEfficiency) => [...e.caseCounts, ...(e.namedCaseCounts ?? [])].map(([, count]) => count).concat(e.hiddenCaseCounts ?? []).sort((x, y) => x - y);
      const [x, y] = [everyCount(a), everyCount(b)];
      const sameCounts = x.length === y.length && x.every((count, i) => sameMix(count, y[i]!));
      if (!savedByOlder && (!sameCounts || (was.hidden.length === now.hidden.length && !sameNames))) limitations.push("Evaluation case mix changed.");
    }
    const { changed: ids, otherwise, addedOrLeftOut } = compareCaseValues(a.caseValues ?? [], b.caseValues ?? []);
    if (strictValues && ids.length + otherwise.length) {
      result.changedValues = [...ids, ...otherwise];
      regressions.push("case_values_changed");
    } else {
      if (ids.length) result.otherIds = ids;
      if (otherwise.length) result.otherChoices = otherwise;
    }
    if (b.caseValues && !a.caseValues) result.valuesNotCompared = "An earlier version of habaki saved the baseline without them. Run habaki rebaseline on good runs.";
    else if (b.caseValues && !a.caseValues!.length) result.valuesNotCompared = "The saved good runs have no recorded input, so habaki can't tell which item each case is about.";
    if (a.caseValues?.length && !b.caseValues) result.valuesNotCompared = "The second report was saved without them. Pass --baseline to habaki scan.";
    if (addedOrLeftOut.length) result.addedOrLeftOut = addedOrLeftOut;
    if ([a, b].some(e => e.pricedAttempts !== e.eligible || e.pricedTokenPct !== 100 || e.unmeteredTurns)) {
      limitations.push(coverage);
    }
  } else if (perOutcome) {
    limitations.push("Supply the same outcome contract for both scans.");
    if (a) regressions.push("outcome_coverage_lost");
  } else if ((previous || current) && (!completePricing(previous, before.summary.tracesClosed) ||
    !completePricing(current, after.summary.tracesClosed))) {
    limitations.push(coverage);
  }
  const rateA = perOutcome ? a?.pricingBasis : previous?.pricingBasis;
  const rateB = perOutcome ? b?.pricingBasis : current?.pricingBasis;
  if (rateA === "custom" || rateB === "custom") {
    limitations.push("Private rates cannot be compared across saved reports.");
  } else if (rateA !== rateB) limitations.push("Pricing basis changed.");
  else if (!rateA && (previous || current)) limitations.push("Matching rates cannot be verified for older reports.");
  if (!limitations.length && beforeUsd !== null && afterUsd !== null) {
    const growth = beforeUsd > 0 ? (afterUsd - beforeUsd) / beforeUsd : null;
    if (growth !== null) result.changePct = Math.round(growth * 1000) / 10;
    if (afterUsd > beforeUsd && (growth === null || growth >= 0.2 - 1e-12)) {
      regressions.push(growth === null ? "cost_increase:from_zero" : `cost_increase:+${result.changePct}%`);
    }
  }
  return result;
}
