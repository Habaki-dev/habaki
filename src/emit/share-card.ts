import { plural } from "../messages.js";
import { randomBytes } from "node:crypto";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { formatUsd } from "../analyze/cost.js";
import { detectSecretOrPiiKinds, ScanPrivacySession } from "../analyze/redact.js";
import type { SchemaAuditGrade, SchemaAuditReport } from "../analyze/schema-audit.js";
import type { CheckCaseDetail, CheckReport } from "../ir/contract.js";
import type { EfficiencySummary, ScanReport } from "../ir/workflow.js";
import { HABAKI_VERSION } from "../version.js";
import { buildExecutiveBrief } from "./brief.js";

export type ShareCardTheme = "light" | "dark";
export type ShareCardTone = "ok" | "warn" | "danger" | "accent";

export type ShareCardInput =
  | {
      kind: "check";
      report: CheckReport;
      before?: CheckReport;
      /** Explicit input-equality verdict from sameEvaluationCases(); prevents false FIXED/savings claims. */
      sameCases?: boolean;
      /** Authoritative combined gate verdict (contract + baseline/budget diff). */
      gatePassed?: boolean;
      /** True when an attached baseline/budget diff failed the gate. */
      diffFailing?: boolean;
      /** Optional sanitized baseline/budget diff regression reason tokens. */
      diffRegressionReasons?: string[];
      efficiency?: EfficiencySummary;
      beforeEfficiency?: EfficiencySummary;
      caseDetails?: CheckCaseDetail[];
      /** Safe display label for the checked input (e.g. file basename). */
      sourceLabel?: string;
    }
  | {
      kind: "scan";
      report: ScanReport;
      before?: ScanReport;
    }
  | {
      kind: "schema-audit";
      report: SchemaAuditReport;
      before?: SchemaAuditReport;
    };

interface Palette {
  bg: string;
  bgRecessed: string;
  surface: string;
  surfaceSubtle: string;
  border: string;
  borderStrong: string;
  ink: string;
  ink2: string;
  ink3: string;
  accent: string;
  accentSoft: string;
  accentBorder: string;
  ok: string;
  okSoft: string;
  okBorder: string;
  warn: string;
  warnSoft: string;
  warnBorder: string;
  danger: string;
  dangerSoft: string;
  dangerBorder: string;
  barTrack: string;
  markDim: string;
}

/** Swiss Editorial Engineering tokens matching docs/private-launch/index.html (WCAG AA >= 4.5:1). */
export const SHARE_CARD_PALETTES: Record<ShareCardTheme, Palette> = {
  light: {
    bg: "#F7F6F2",
    bgRecessed: "#F0EFE9",
    surface: "#FFFFFF",
    surfaceSubtle: "#F4F3EE",
    border: "#E3E1DA",
    borderStrong: "#C9C5B9",
    ink: "#131518",
    ink2: "#444B55",
    ink3: "#59616D",
    accent: "#0F5F59",
    accentSoft: "#EBF4F3",
    accentBorder: "#A8CFCB",
    ok: "#146C34",
    okSoft: "#EDF7F0",
    okBorder: "#B3DCB9",
    warn: "#9A4406",
    warnSoft: "#FDF6EC",
    warnBorder: "#E8C596",
    danger: "#B41B1B",
    dangerSoft: "#FDF2F2",
    dangerBorder: "#EEBCBC",
    barTrack: "#E7E4DC",
    markDim: "#D5D2C8",
  },
  dark: {
    bg: "#0E1114",
    bgRecessed: "#13171C",
    surface: "#161B20",
    surfaceSubtle: "#1C2229",
    border: "#272F38",
    borderStrong: "#3C4755",
    ink: "#ECEFF3",
    ink2: "#B4BDC7",
    ink3: "#909AA6",
    accent: "#4DC4B8",
    accentSoft: "#132829",
    accentBorder: "#285C57",
    ok: "#5EE58F",
    okSoft: "#13261C",
    okBorder: "#275B3D",
    warn: "#F4B04F",
    warnSoft: "#2A2012",
    warnBorder: "#63471E",
    danger: "#F6878D",
    dangerSoft: "#2B1618",
    dangerBorder: "#6C2D32",
    barTrack: "#242C35",
    markDim: "#3C4755",
  },
};

/** Solid shields-style badge backgrounds paired with #FFFFFF text (WCAG AA >= 4.5:1). */
const BADGE_COLORS: Record<ShareCardTone, string> = {
  ok: "#146C34",
  warn: "#9A4406",
  danger: "#B41B1B",
  accent: "#0F5F59",
};

const BADGE_LABEL_BG = "#1B1F24";

const FONT_SANS = "-apple-system, BlinkMacSystemFont, 'Inter', 'SF Pro Text', 'Segoe UI', system-ui, sans-serif";
const FONT_MONO = "'JetBrains Mono', 'SF Mono', ui-monospace, Menlo, Monaco, Consolas, monospace";

const UNVERIFIED_OUTCOME_KINDS = new Set([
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

/** Strictly closed-set plain-English failure/warning labels — never interpolates arbitrary input strings. */
const CLOSED_CHECK_LABELS: Record<string, string> = {
  outcome_missing: "Skipped required call",
  outcome_duplicate: "Duplicate write call",
  outcome_failed: "Rejected write call",
  outcome_argument_missing: "Left out a required value",
  outcome_argument_changed: "Sent another value",
  outcome_forbidden: "Write on no-op branch",
  write_precondition_missing: "Missing lookup before write",
  write_precondition_errored: "Acted after failed lookup",
  write_precondition_uncorrelated: "Wrong ID from lookup",
  outcome_timeout: "Write timeout",
  outcome_ack_unknown: "Unreadable confirmation",
  outcome_read_unknown: "Unverifiable lookup",
  outcome_read_older: "Used an earlier lookup",
  outcome_read_other: "Acted on another record",
  outcome_id_unseen: "ID of unknown origin",
  outcome_value_unclear: "Value in another form",
  outcome_step_refused: "Acted after a refusal",
  outcome_step_unclear: "No clear yes before acting",
  outcome_evidence_unavailable: "Missing tool evidence",
  outcome_trace_unknown: "Unknown run status",
  unapproved_tool: "Unapproved tool call",
  repeat_loop_violation: "Repeated tool loop",
  wait_unfinished: "Didn't wait for a job",
  transient_retry_exceeded: "Retry limit exceeded",
  unverified_retry_after_error: "Unsafe retry after error",
  consumer_output_path_missing: "Missing output field",
  security_finding: "Safety policy finding",
  trusted_arg_violation: "Untrusted argument",
  byte_ceiling_regression: "Output size regression",
  latency_ceiling_regression: "Latency regression",
  new_optional_tool: "New optional tool",
  unexpected_write: "Unexpected change",
  repeated_lookup: "Repeated lookup",
  first_step_unchecked: "First step not checked",
  list_items_unchecked: "Items of a list not compared",
  no_matching_traces: "No matching traces",
};

const CLOSED_SCHEMA_FINDING_LABELS: Record<string, string> = {
  oversized_schema_overhead: "Oversized schema",
  missing_mcp_annotations: "Missing annotations",
  contradictory_read_only_hint: "Conflicting readOnlyHint",
  mutating_without_destructive_hint: "Missing destructiveHint",
  unbounded_shell_or_code_param: "Unbounded shell/code param",
  unbounded_url_or_path_param: "Unbounded URL/path param",
  verbose_tool_description: "Verbose descriptions",
};

const CLOSED_SCAN_SOURCE_LABELS: Record<string, string> = {
  claude_code: "Claude Code",
  codex: "Codex CLI",
  factory_droid: "Factory Droid",
  antigravity: "Antigravity",
  gemini_cli: "Gemini CLI",
  opencode: "OpenCode",
  cursor: "Cursor",
  local: "Local Coding Agents",
  file: "Trace Export",
  langfuse: "Langfuse Export",
};

const VALID_GRADES = new Set<SchemaAuditGrade>(["A", "B", "C", "D", "F"]);

interface CardKpi {
  label: string;
  value: string;
  sub: string;
  tone?: ShareCardTone;
}

interface BarRow {
  label: string;
  pct: number;
  valueText: string;
  tone: ShareCardTone;
  segments?: Array<{ pct: number; tone: ShareCardTone }>;
}

type TagTone = ShareCardTone | "neutral";

interface CardTag {
  text: string;
  tone: TagTone;
}

interface ShareCardModel {
  category: string;
  verdict: string;
  tone: ShareCardTone;
  headline: string;
  kpis: CardKpi[];
  barTitle: string;
  bars: BarRow[];
  callout?: { label: string; text: string; tone: ShareCardTone };
  tagsLabel?: string;
  tags: CardTag[];
  terminalRows: Array<{ label: string; value: string; tone?: ShareCardTone; tags?: string[] }>;
  badgeLabel: string;
  badgeValue: string;
  badgeTone: ShareCardTone;
}

function safeNonNeg(n: unknown): number {
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : 0;
}

function safeNullableNum(n: unknown): number | null {
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

function clampPct(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, n));
}

function fmtInt(n: number): string {
  const v = Math.round(n);
  if (Math.abs(v) >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(v % 1_000_000_000 === 0 ? 0 : 1)}B`;
  if (Math.abs(v) >= 1_000_000) return `${(v / 1_000_000).toFixed(v % 1_000_000 === 0 ? 0 : 1)}M`;
  if (Math.abs(v) >= 100_000) return `${(v / 1_000).toFixed(0)}K`;
  return v.toLocaleString("en-US");
}

function fmtPassPct(succeeded: number, eligible: number, fallbackPassed: boolean): number {
  if (eligible <= 0) return fallbackPassed ? 100 : 0;
  if (succeeded >= eligible) return 100;
  if (succeeded <= 0) return 0;
  return Math.min(99, Math.floor((succeeded / eligible) * 100));
}

function fmtCompactTokens(n: number): string {
  const v = safeNonNeg(n);
  if (v < 1_000) return `${Math.round(v)}`;
  if (v < 1_000_000) return `${(v / 1_000).toFixed(v < 10_000 ? 1 : 0)}K`;
  return `${(v / 1_000_000).toFixed(2)}M`;
}

function fmtSignedPct(pct: number): string {
  const rounded = Math.round(pct * 10) / 10;
  const text = Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`;
  return rounded > 0 ? `+${text}` : text;
}

function fmtCompactUsd(usd: number | null): string {
  if (usd === null || !Number.isFinite(usd)) return "n/a";
  if (usd === 0) return "$0.00";
  const abs = Math.abs(usd);
  const sign = usd < 0 ? "-" : "";
  // Retain 4 decimals below $0.10 so unit deltas like $0.0120 -> $0.0146 stay distinct.
  if (abs < 0.1) return `${sign}$${abs.toFixed(4)}`;
  return formatUsd(usd);
}

/** Escape XML text nodes and attribute values cleanly (`&`, `<`, `>`, `"`, `'`). */
export function escapeXml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Defense-in-depth sanitizer for any tool label that might ever be displayed.
 * Preserves only safe structural tool identifiers via ScanPrivacySession and strips secrets/PII.
 */
export function sanitizeShareToolName(rawName: string, privacy = new ScanPrivacySession()): string {
  if (!rawName || detectSecretOrPiiKinds(rawName).length > 0) {
    return privacy.sanitizeLabel(rawName || "tool", "tool");
  }
  return privacy.sanitizeLabel(rawName, "tool");
}

function gradeTone(grade: SchemaAuditGrade): ShareCardTone {
  if (grade === "A" || grade === "B") return "ok";
  if (grade === "C") return "warn";
  return "danger";
}

function safeGrade(raw: unknown): SchemaAuditGrade {
  return typeof raw === "string" && VALID_GRADES.has(raw as SchemaAuditGrade)
    ? (raw as SchemaAuditGrade)
    : "F";
}

function collectClosedCheckFailureClasses(
  report: CheckReport,
  caseDetails?: CheckCaseDetail[],
): CardTag[] {
  const tags: CardTag[] = [];
  const add = (text: string, tone: TagTone) => {
    if (!tags.some((t) => t.text === text)) tags.push({ text, tone });
  };

  // Detect richer closed-set diagnostics from caseDetails without ever reading free-text fields.
  const hasTimingOverlap = Boolean(
    caseDetails?.some(
      (c) =>
        c.reason === "write_precondition_missing" &&
        typeof c.timingOverlapMs === "number" &&
        Number.isFinite(c.timingOverlapMs) &&
        c.timingOverlapMs > 0,
    ),
  );
  const hasCrossRunId = Boolean(
    caseDetails?.some(
      (c) =>
        c.reason === "write_precondition_uncorrelated" &&
        Boolean(c.idComparison?.matchedCaseLabel),
    ),
  );

  const toneForKind = (kind: string): TagTone => {
    if (UNVERIFIED_OUTCOME_KINDS.has(kind)) return "warn";
    if (
      kind === "byte_ceiling_regression" ||
      kind === "latency_ceiling_regression" ||
      kind === "new_optional_tool" ||
      kind === "unexpected_write" ||
      kind === "repeated_lookup" ||
      kind === "first_step_unchecked" ||
      kind === "list_items_unchecked" ||
      kind === "no_matching_traces"
    ) {
      return "warn";
    }
    return "danger";
  };

  const mapKind = (kind: string) => {
    if (kind === "write_precondition_missing" && hasTimingOverlap) {
      add("Timing overlap", "danger");
      return;
    }
    if (kind === "write_precondition_uncorrelated" && hasCrossRunId) {
      add("Wrong ID from another run", "danger");
      return;
    }
    if (Object.hasOwn(CLOSED_CHECK_LABELS, kind)) {
      add(CLOSED_CHECK_LABELS[kind]!, toneForKind(kind));
    }
  };

  if (caseDetails) {
    for (const c of caseDetails) {
      if (c.status === "failed" || c.status === "unverified") {
        if (c.reason) mapKind(c.reason);
        if (Array.isArray(c.issues)) {
          for (const issue of c.issues) mapKind(issue);
        }
      }
    }
  }

  if (report.outcomes?.reasons) {
    for (const [k, count] of Object.entries(report.outcomes.reasons)) {
      if (typeof count === "number" && count > 0) mapKind(k);
    }
  }
  if ((report.outcomes?.forbidden?.violated ?? 0) > 0) {
    mapKind("outcome_forbidden");
  }
  for (const v of report.violations) {
    mapKind(v.kind);
  }
  for (const w of report.warnings) {
    if (Boolean(w.metadata?.blocking) || UNVERIFIED_OUTCOME_KINDS.has(w.kind)) {
      mapKind(w.kind);
    }
  }

  return tags.slice(0, 4);
}

function buildCheckModel(
  input: Extract<ShareCardInput, { kind: "check" }>,
): ShareCardModel {
  const { report, before, efficiency, beforeEfficiency, caseDetails } = input;
  const o = report.outcomes;
  const bo = before?.outcomes;

  const unverifiedWarnings = report.warnings.filter(
    (w) => Boolean(w.metadata?.blocking) || UNVERIFIED_OUTCOME_KINDS.has(w.kind),
  );
  const advisoryWarnings = report.warnings.filter(
    (w) => !w.metadata?.blocking && !UNVERIFIED_OUTCOME_KINDS.has(w.kind) && w.kind !== "no_matching_traces",
  );

  const hasContradictoryFailures =
    report.violations.length > 0 ||
    (o?.failed ?? 0) > 0 ||
    (o?.forbidden?.violated ?? 0) > 0 ||
    Boolean(caseDetails?.some((c) => c.status === "failed"));

  const diffFailing = Boolean(input.diffFailing);
  const effectivePassed = (input.gatePassed ?? report.passed) && !diffFailing && !hasContradictoryFailures;

  const hasHardFail = !effectivePassed && (hasContradictoryFailures || diffFailing);

  const unverifiedCount =
    o?.unverified ??
    (caseDetails ? caseDetails.filter((c) => c.status === "unverified").length : unverifiedWarnings.length);

  const tracesChecked = safeNonNeg(report.tracesChecked);
  const eligible = o ? safeNonNeg(o.eligible) : 0;
  const succeeded = o ? safeNonNeg(o.succeeded) : 0;
  const failed = o ? safeNonNeg(o.failed) : 0;
  const unverified = o ? safeNonNeg(o.unverified) : unverifiedCount;
  const noRunsChecked = tracesChecked === 0 && (!o || (eligible === 0 && !(o.forbidden?.checked ?? 0)));

  const prevEligible = bo ? safeNonNeg(bo.eligible) : 0;
  const prevSucceeded = bo ? safeNonNeg(bo.succeeded) : 0;
  const prevTracesChecked = before ? safeNonNeg(before.tracesChecked) : null;

  // Verify before -> after comparability before ever claiming FIXED or quantified unit savings.
  const contractsMatch = Boolean(
    before &&
    before.contractsEvaluated.length === report.contractsEvaluated.length &&
    report.contractsEvaluated.every((c, i) => c.contractId === before.contractsEvaluated[i]?.contractId),
  );
  const comparableBefore = Boolean(
    before &&
    input.sameCases !== false &&
    !noRunsChecked &&
    before.tracesChecked > 0 &&
    before.tracesChecked === report.tracesChecked &&
    (!o || !bo || bo.eligible === o.eligible) &&
    contractsMatch,
  );
  const activeBefore = comparableBefore ? before : undefined;
  const activeBo = comparableBefore ? bo : undefined;

  let verdict: "PASS" | "FIXED" | "FAIL" | "UNVERIFIED" | "NO RUNS";
  let tone: ShareCardTone;
  if (noRunsChecked) {
    verdict = "NO RUNS";
    tone = "warn";
  } else if (effectivePassed) {
    verdict = activeBefore && !activeBefore.passed ? "FIXED" : "PASS";
    tone = unverified > 0 ? "warn" : "ok";
  } else if (!hasHardFail && unverifiedCount > 0) {
    verdict = "UNVERIFIED";
    tone = "warn";
  } else {
    verdict = "FAIL";
    tone = "danger";
  }

  const passPct = fmtPassPct(succeeded, eligible, effectivePassed && !noRunsChecked);
  const prevPassPct = fmtPassPct(prevSucceeded, prevEligible, Boolean(activeBefore?.passed));

  // Cost per verified completion analysis (only compare when before/after are comparable!)
  const curUnit = safeNullableNum(efficiency?.usdPerCompletion);
  const prevUnit = comparableBefore ? safeNullableNum(beforeEfficiency?.usdPerCompletion) : null;
  const curTotal = safeNullableNum(efficiency?.estimatedTotalUsd);
  const prevTotal = comparableBefore ? safeNullableNum(beforeEfficiency?.estimatedTotalUsd) : null;

  const totalDeltaPct =
    comparableBefore && prevTotal !== null && curTotal !== null && prevTotal > 0
      ? ((curTotal - prevTotal) / prevTotal) * 100
      : null;
  const unitDeltaPct =
    comparableBefore && prevUnit !== null && curUnit !== null && prevUnit > 0
      ? ((curUnit - prevUnit) / prevUnit) * 100
      : null;

  const isParadox =
    totalDeltaPct !== null &&
    unitDeltaPct !== null &&
    totalDeltaPct < -0.5 &&
    unitDeltaPct > 0.5;
  const isUnitSavings = unitDeltaPct !== null && unitDeltaPct < -0.5 && effectivePassed;

  // Headline
  let headline: string;
  if (verdict === "NO RUNS") {
    headline = "0 runs checked: no contract outcomes were verified.";
  } else if (verdict === "FIXED") {
    if (o && activeBo) {
      headline = `Verified completions recovered ${fmtInt(prevSucceeded)}/${fmtInt(prevEligible)} → ${fmtInt(succeeded)}/${fmtInt(eligible)} with zero violations.`;
    } else {
      headline = `Previously failing contract now passes across ${plural(tracesChecked, "checked run")}.`;
    }
  } else if (verdict === "PASS") {
    if (o && unverified > 0) {
      headline = `Passed with ${plural(unverified, "unverified run")} (${fmtInt(succeeded)}/${fmtInt(eligible)} verified).`;
    } else if (o) {
      const forbidNote =
        o.forbidden && o.forbidden.checked > 0
          ? ` and ${fmtInt(o.forbidden.checked - o.forbidden.violated)}/${fmtInt(o.forbidden.checked)} no-op branches stayed clean`
          : "";
      headline = `All ${fmtInt(succeeded)}/${fmtInt(eligible)} required outcomes verified${forbidNote}.`;
    } else {
      headline = `${tracesChecked === 1 ? "The checked run" : `All ${fmtInt(tracesChecked)} checked runs`} passed contract invariants offline.`;
    }
  } else if (verdict === "UNVERIFIED") {
    headline = o
      ? `${fmtInt(unverified)} of ${fmtInt(eligible)} outcomes could not be verified; CI blocked safely.`
      : `Uncertain tool evidence left verification incomplete; CI blocked safely.`;
  } else if (diffFailing && !hasContradictoryFailures && report.passed) {
    headline = `Contract passed, but baseline/budget gate failed across ${plural(tracesChecked, "checked run")}.`;
  } else {
    if (o) {
      const parts: string[] = [];
      if (failed > 0) parts.push(`${fmtInt(failed)} failed`);
      if (unverified > 0) parts.push(`${fmtInt(unverified)} unverified`);
      if ((o.forbidden?.violated ?? 0) > 0) {
        parts.push(plural(o.forbidden!.violated, "forbidden write"));
      }
      const broke = safeNonNeg(o.brokeOtherRules);
      if (broke > 0) parts.push(`${fmtInt(broke)} broke another rule`);
      const tail = parts.length > 0 ? ` (${parts.join(", ")})` : "";
      headline = broke > 0 && succeeded === eligible
        ? `${fmtInt(broke)} of ${plural(eligible, "run")} did the required action but broke another rule.`
        : `Only ${fmtInt(succeeded)}/${fmtInt(eligible)} required outcomes verified${tail}.`;
    } else {
      headline = `${plural(report.violations.length, "contract violation")} caught across ${plural(tracesChecked, "run")}.`;
    }
  }

  // Closed-set failure classes
  const currentClasses = collectClosedCheckFailureClasses(report, caseDetails);
  if (diffFailing && input.diffRegressionReasons?.length) {
    const addDiffTag = (text: string) => {
      if (currentClasses.length < 4 && !currentClasses.some(t => t.text === text)) {
        currentClasses.push({ text, tone: "danger" });
      }
    };
    for (const r of input.diffRegressionReasons) {
      if (r === "total_budget_exceeded") addDiffTag("Budget cap exceeded");
      else if (r === "total_budget_unverified") addDiffTag("Budget unverified");
      else if (r === "completion_rate_dropped") addDiffTag("Completion rate dropped");
      else if (r === "evaluation_cases_missing") addDiffTag("Missing baseline cases");
      else if (r === "case_inputs_changed") addDiffTag("Case inputs changed");
      else if (r === "case_values_changed") addDiffTag("Other values than the good run");
      else if (r.startsWith("cost_increase:")) addDiffTag("Unit cost increased");
      else if (r === "forbidden_write_executed") addDiffTag("Write on no-op branch");
    }
  }
  const fixedClasses: CardTag[] =
    verdict === "FIXED" && activeBefore
      ? collectClosedCheckFailureClasses(activeBefore).map((t) => ({ text: t.text, tone: "ok" }))
      : [];
  const tagsLabel = currentClasses.length > 0 ? "Caught" : fixedClasses.length > 0 ? "Fixed" : undefined;
  const tags: CardTag[] = currentClasses.length > 0 ? currentClasses : fixedClasses;

  // Callout for Cost-per-Verified-Completion Paradox or Post-Fix Unit Savings
  let callout: ShareCardModel["callout"];
  if (isParadox && totalDeltaPct !== null && unitDeltaPct !== null) {
    callout = {
      label: "COST PARADOX",
      text: `Total spend ${fmtSignedPct(totalDeltaPct)}, yet cost/verified rose ${fmtSignedPct(unitDeltaPct)}`,
      tone: "danger",
    };
  } else if (isUnitSavings && unitDeltaPct !== null) {
    callout = {
      label: "UNIT SAVINGS",
      text: `Cost/verified dropped ${fmtSignedPct(unitDeltaPct)} (${fmtCompactUsd(prevUnit)} → ${fmtCompactUsd(curUnit)})`,
      tone: "ok",
    };
  }

  // KPI tiles
  const kpis: CardKpi[] = [];
  const hasEfficiency = curUnit !== null || curTotal !== null || prevUnit !== null || prevTotal !== null;

  if (o) {
    kpis.push({
      label: "VERIFIED COMPLETIONS",
      value: activeBo
        ? `${fmtInt(prevSucceeded)}/${fmtInt(prevEligible)} → ${fmtInt(succeeded)}/${fmtInt(eligible)}`
        : `${fmtInt(succeeded)}/${fmtInt(eligible)}`,
      sub: activeBo
        ? `${prevPassPct}% → ${passPct}% verified`
        : noRunsChecked
          ? "No runs evaluated"
          : `${passPct}% pass rate${o.forbidden ? ` · ${fmtInt(o.forbidden.checked - o.forbidden.violated)}/${fmtInt(o.forbidden.checked)} no-op` : ""}`,
      tone: noRunsChecked ? "warn" : passPct === 100 && effectivePassed ? "ok" : verdict === "UNVERIFIED" ? "warn" : "danger",
    });
  } else {
    kpis.push({
      label: "RUNS CHECKED",
      value: activeBefore && prevTracesChecked !== null ? `${fmtInt(prevTracesChecked)} → ${fmtInt(tracesChecked)}` : fmtInt(tracesChecked),
      sub: `${plural(report.contractsEvaluated.length, "contract")} evaluated`,
      tone,
    });
  }

  if (hasEfficiency) {
    kpis.push({
      label: "COST / VERIFIED",
      value:
        prevUnit !== null && curUnit !== null
          ? `${fmtCompactUsd(prevUnit)} → ${fmtCompactUsd(curUnit)}`
          : curUnit !== null
            ? fmtCompactUsd(curUnit)
            : "Unverified",
      sub:
        unitDeltaPct !== null
          ? `${fmtSignedPct(unitDeltaPct)} per verified run`
          : curTotal !== null
            ? `Eligible ${fmtCompactUsd(curTotal)}`
            : "Incomplete pricing",
      tone: isParadox
        ? "danger"
        : isUnitSavings
          ? "ok"
          : unitDeltaPct !== null && unitDeltaPct > 10
            ? "warn"
            : "accent",
    });

    kpis.push({
      label: "ELIGIBLE SPEND",
      value:
        prevTotal !== null && curTotal !== null
          ? `${fmtCompactUsd(prevTotal)} → ${fmtCompactUsd(curTotal)}`
          : fmtCompactUsd(curTotal),
      sub:
        totalDeltaPct !== null
          ? `${fmtSignedPct(totalDeltaPct)} across eligible`
          : `${plural(efficiency?.pricedAttempts ?? 0, "priced attempt")}`,
      tone: isParadox ? "warn" : "accent",
    });

    kpis.push({
      label: "VIOLATIONS",
      value: activeBefore ? `${fmtInt(activeBefore.violations.length)} → ${fmtInt(report.violations.length)}` : fmtInt(report.violations.length),
      sub: `${fmtInt(unverified)} unverified · ${fmtInt(advisoryWarnings.length)} soft`,
      tone: report.violations.length === 0 && !diffFailing ? (unverified > 0 ? "warn" : "ok") : "danger",
    });
  } else {
    kpis.push({
      label: "VIOLATIONS",
      value: activeBefore ? `${fmtInt(activeBefore.violations.length)} → ${fmtInt(report.violations.length)}` : fmtInt(report.violations.length),
      sub: diffFailing ? "Baseline/budget failed" : "Hard invariant checks",
      tone: report.violations.length === 0 && !diffFailing ? "ok" : "danger",
    });

    kpis.push({
      label: "UNVERIFIED",
      value: activeBo ? `${fmtInt(safeNonNeg(activeBo.unverified))} → ${fmtInt(unverified)}` : fmtInt(unverified),
      sub: unverified > 0 ? "Uncertain evidence" : `${plural(advisoryWarnings.length, "soft warning")}`,
      tone: unverified > 0 ? "warn" : "ok",
    });

    if (o?.forbidden) {
      const clean = Math.max(0, o.forbidden.checked - o.forbidden.violated);
      kpis.push({
        label: "NO-OP GUARDS",
        value: `${fmtInt(clean)}/${fmtInt(o.forbidden.checked)}`,
        sub: o.forbidden.violated > 0 ? plural(o.forbidden.violated, "forbidden write") : "0 forbidden writes",
        tone: o.forbidden.violated > 0 ? "danger" : "ok",
      });
    } else {
      kpis.push({
        label: "PRIVACY",
        value: "0 leaked",
        sub: "Offline · local only",
        tone: "accent",
      });
    }
  }

  // Visual bars
  const bars: BarRow[] = [];
  let barTitle = "VERIFICATION PROGRESS";
  if (o && activeBo) {
    barTitle = "BEFORE → AFTER VERIFIED COMPLETIONS";
    bars.push({
      label: "Before",
      pct: prevPassPct,
      valueText: `${fmtInt(prevSucceeded)}/${fmtInt(prevEligible)} (${prevPassPct}%)`,
      tone: prevPassPct === 100 && activeBefore!.passed ? "ok" : activeBo.failed > 0 ? "danger" : "warn",
    });
    bars.push({
      label: "After",
      pct: passPct,
      valueText: `${fmtInt(succeeded)}/${fmtInt(eligible)} (${passPct}%)`,
      tone: passPct === 100 && effectivePassed ? "ok" : failed > 0 || diffFailing ? "danger" : "warn",
    });
  } else if (o && eligible > 0) {
    barTitle = "OUTCOME VERIFICATION BREAKDOWN";
    const okPct = clampPct((succeeded / eligible) * 100);
    const warnPct = clampPct((unverified / eligible) * 100);
    const failPct = clampPct((failed / eligible) * 100);
    bars.push({
      label: "Outcomes",
      pct: okPct,
      valueText: `${fmtInt(succeeded)} ok · ${fmtInt(failed)} fail · ${fmtInt(unverified)} unverified`,
      tone,
      segments: [
        { pct: okPct, tone: "ok" },
        { pct: failPct, tone: "danger" },
        { pct: warnPct, tone: "warn" },
      ],
    });
  } else {
    barTitle = "CONTRACT STATUS";
    bars.push({
      label: "Checked",
      pct: noRunsChecked
        ? 0
        : effectivePassed
          ? 100
          : Math.max(8, Math.round((1 - Math.min(1, report.violations.length / Math.max(1, tracesChecked))) * 100)),
      valueText: noRunsChecked
        ? "0 runs checked"
        : effectivePassed
          ? `${fmtInt(tracesChecked)}/${fmtInt(tracesChecked)} clean`
          : diffFailing && report.violations.length === 0
            ? "baseline/budget failed"
            : plural(report.violations.length, "violation"),
      tone,
    });
  }

  // Terminal rows
  const terminalRows: ShareCardModel["terminalRows"] = [];
  if (o) {
    terminalRows.push({
      label: "Verified",
      value: noRunsChecked
        ? "0/0 (no runs checked)"
        : activeBo
          ? `${fmtInt(prevSucceeded)}/${fmtInt(prevEligible)} → ${fmtInt(succeeded)}/${fmtInt(eligible)} (${prevPassPct}% → ${passPct}%)`
          : `${fmtInt(succeeded)}/${fmtInt(eligible)} (${passPct}%)${o.forbidden ? ` · ${fmtInt(o.forbidden.checked - o.forbidden.violated)}/${fmtInt(o.forbidden.checked)} no-op clean` : ""}`,
      tone: passPct === 100 && effectivePassed && !noRunsChecked ? "ok" : tone,
    });
  } else {
    terminalRows.push({
      label: "Checked",
      value: `${plural(tracesChecked, "run")} · ${plural(report.contractsEvaluated.length, "contract")}`,
      tone,
    });
  }

  if (hasEfficiency) {
    if (prevUnit !== null && curUnit !== null) {
      const unitStr = `${fmtCompactUsd(prevUnit)} → ${fmtCompactUsd(curUnit)}${unitDeltaPct !== null ? ` (${fmtSignedPct(unitDeltaPct)})` : ""}`;
      terminalRows.push({
        label: "Cost/ok",
        value: unitStr,
        tone: isParadox ? "danger" : isUnitSavings ? "ok" : undefined,
      });
    } else if (curUnit !== null) {
      terminalRows.push({
        label: "Cost/ok",
        value: `${fmtCompactUsd(curUnit)} per verified completion`,
      });
    }
    if (prevTotal !== null && curTotal !== null) {
      const totalStr = `${fmtCompactUsd(prevTotal)} → ${fmtCompactUsd(curTotal)}${totalDeltaPct !== null ? ` (${fmtSignedPct(totalDeltaPct)})` : ""}${isParadox ? " [paradox]" : ""}`;
      terminalRows.push({
        label: "Spend",
        value: totalStr,
        tone: isParadox ? "warn" : undefined,
      });
    } else if (curTotal !== null) {
      terminalRows.push({
        label: "Spend",
        value: `${fmtCompactUsd(curTotal)} eligible`,
      });
    }
  }

  terminalRows.push({
    label: "Issues",
    value: activeBefore
      ? `${fmtInt(activeBefore.violations.length)} → ${plural(report.violations.length, "violation")} · ${fmtInt(unverified)} unverified`
      : `${plural(report.violations.length, "violation")} · ${fmtInt(unverified)} unverified · ${fmtInt(advisoryWarnings.length)} soft`,
    tone: report.violations.length > 0 || diffFailing ? "danger" : unverified > 0 ? "warn" : "ok",
  });

  if (tags.length > 0 && tagsLabel) {
    terminalRows.push({
      label: tagsLabel,
      value: tags.map((t) => t.text).join(" · "),
      tags: tags.map((t) => t.text),
      tone: tagsLabel === "Fixed" ? "ok" : tone,
    });
  }

  // Badge text
  let badgeValue: string;
  if (verdict === "NO RUNS") {
    badgeValue = "NO RUNS · 0 Checked";
  } else if (verdict === "FIXED") {
    badgeValue = o ? `FIXED · ${fmtInt(succeeded)}/${fmtInt(eligible)} Verified` : `FIXED · ${fmtInt(tracesChecked)} Runs`;
  } else if (verdict === "PASS") {
    badgeValue = o
      ? unverified > 0
        ? `PASS · ${fmtInt(succeeded)}/${fmtInt(eligible)} (${fmtInt(unverified)} Unverified)`
        : `${fmtInt(succeeded)}/${fmtInt(eligible)} Verified`
      : `PASS · ${fmtInt(tracesChecked)} Runs`;
  } else if (verdict === "UNVERIFIED") {
    badgeValue = o ? `UNVERIFIED · ${fmtInt(succeeded)}/${fmtInt(eligible)}` : "UNVERIFIED";
  } else if (diffFailing && report.violations.length === 0 && report.passed) {
    badgeValue = "FAIL · Baseline/Budget";
  } else {
    badgeValue = o
      ? `FAIL · ${fmtInt(succeeded)}/${fmtInt(eligible)}`
      : `FAIL · ${plural(report.violations.length, "violation")}`;
  }

  const safeSource = (() => {
    const raw = input.sourceLabel?.trim();
    if (!raw) return undefined;
    const cleaned = path.basename(raw).replace(/[\x00-\x1f\x7f]/g, "").trim();
    if (!cleaned || detectSecretOrPiiKinds(cleaned).length > 0) return undefined;
    return cleaned.length > 48 ? `${cleaned.slice(0, 45)}...` : cleaned;
  })();
  const baseCategory = activeBefore ? "AGENT REPAIR IMPACT" : "AGENT CONTRACT CHECK";

  return {
    category: safeSource ? `${baseCategory} · ${safeSource}` : baseCategory,
    verdict,
    tone,
    headline,
    kpis,
    barTitle,
    bars,
    callout,
    tagsLabel,
    tags,
    terminalRows,
    badgeLabel: "Agent Contract",
    badgeValue,
    badgeTone: tone,
  };
}

function scanMetrics(report: ScanReport) {
  const s = report.summary;
  const sessions = safeNonNeg(s.tracesScanned || s.tracesClosed);
  const tools = report.toolsObserved ?? [];
  const toolCalls = tools.reduce((acc, t) => acc + safeNonNeg(t.callCount), 0);
  const toolErrors = tools.reduce((acc, t) => acc + safeNonNeg(t.errorCount), 0);
  const errorRatePct = toolCalls > 0 ? Math.round((toolErrors / toolCalls) * 1000) / 10 : 0;
  const clipped = safeNonNeg(s.truncationCount);
  const spendUsd = safeNullableNum(s.cost?.estimatedTotalUsd);
  const cacheHitPct = safeNullableNum(s.cost?.cacheHitRatePct);
  const cacheSavingsUsd = safeNullableNum(s.cost?.estimatedCacheSavingsUsd);

  const repeatable = (report.clusters ?? []).filter(
    (c) =>
      c.clusterKind !== "exploratory_session" &&
      typeof c.latency?.projectedLatencyDropPct === "number" &&
      Number.isFinite(c.latency.projectedLatencyDropPct) &&
      c.latency.projectedLatencyDropPct > 0,
  );
  const topSpeedupPct = repeatable.reduce<number | null>(
    (best, c) =>
      best === null || (c.latency.projectedLatencyDropPct ?? 0) > best
        ? (c.latency.projectedLatencyDropPct ?? 0)
        : best,
    null,
  );

  // Use buildExecutiveBrief strictly for closed-set tone + priority counts (never free-text headline!)
  const brief = buildExecutiveBrief(report);
  const criticalCount = brief.actions.filter((a) => a.severity === "critical").length;
  const warningCount = brief.actions.filter((a) => a.severity === "warning").length;

  return {
    sessions,
    toolCalls,
    toolErrors,
    errorRatePct,
    clipped,
    spendUsd,
    cacheHitPct,
    cacheSavingsUsd,
    repeatableCount: repeatable.length,
    topSpeedupPct,
    tone: brief.statusTone as ShareCardTone,
    criticalCount,
    warningCount,
  };
}

function buildScanModel(
  input: Extract<ShareCardInput, { kind: "scan" }>,
): ShareCardModel {
  const { report, before } = input;
  const cur = scanMetrics(report);
  const prev = before ? scanMetrics(before) : null;

  const sourceLabel = Object.hasOwn(CLOSED_SCAN_SOURCE_LABELS, report.source)
    ? CLOSED_SCAN_SOURCE_LABELS[report.source]!
    : "Agent Sessions";

  let verdict: string;
  if (cur.tone === "ok") {
    verdict = prev && prev.tone !== "ok" ? "IMPROVED" : "HEALTHY";
  } else if (cur.tone === "warn") {
    verdict = `${cur.warningCount} TO REVIEW`;
  } else {
    verdict = `${cur.criticalCount} PRIORIT${cur.criticalCount === 1 ? "Y" : "IES"}`;
  }

  const headlineParts: string[] = [
    `${fmtInt(cur.sessions)} sessions`,
    plural(cur.toolCalls, "tool call"),
  ];
  if (cur.spendUsd !== null) headlineParts.push(`${fmtCompactUsd(cur.spendUsd)} est. API spend`);
  if (cur.cacheHitPct !== null) headlineParts.push(`${Math.round(cur.cacheHitPct)}% prompt cache hit`);
  const headline = `${sourceLabel}: ${headlineParts.join(" · ")}.`;

  const kpis: CardKpi[] = [
    {
      label: "SESSIONS · CALLS",
      value: prev ? `${fmtInt(prev.sessions)} → ${fmtInt(cur.sessions)}` : `${fmtInt(cur.sessions)}`,
      sub: prev
        ? `${fmtInt(prev.toolCalls)} → ${plural(cur.toolCalls, "tool call")}`
        : `${plural(cur.toolCalls, "tool call")} analyzed`,
      tone: "accent",
    },
    {
      label: "EST. API SPEND",
      value:
        prev && prev.spendUsd !== null && cur.spendUsd !== null
          ? `${fmtCompactUsd(prev.spendUsd)} → ${fmtCompactUsd(cur.spendUsd)}`
          : cur.spendUsd !== null
            ? fmtCompactUsd(cur.spendUsd)
            : "Unpriced",
      sub:
        cur.cacheSavingsUsd !== null && cur.cacheSavingsUsd > 0
          ? `Saved ${fmtCompactUsd(cur.cacheSavingsUsd)} via cache`
          : `${fmtInt(cur.repeatableCount)} repeatable workflow${cur.repeatableCount === 1 ? "" : "s"}`,
      tone: "accent",
    },
    {
      label: "PROMPT CACHE",
      value:
        prev && prev.cacheHitPct !== null && cur.cacheHitPct !== null
          ? `${Math.round(prev.cacheHitPct)}% → ${Math.round(cur.cacheHitPct)}%`
          : cur.cacheHitPct !== null
            ? `${Math.round(cur.cacheHitPct)}%`
            : "n/a",
      sub:
        cur.cacheSavingsUsd !== null && cur.cacheSavingsUsd > 0
          ? `${fmtCompactUsd(cur.cacheSavingsUsd)} saved`
          : "Prompt cache hit rate",
      tone: cur.cacheHitPct !== null && cur.cacheHitPct >= 50 ? "ok" : cur.cacheHitPct !== null && cur.cacheHitPct < 25 ? "warn" : "accent",
    },
    {
      label: "ERRORS · CLIPPED",
      value: prev
        ? `${prev.errorRatePct.toFixed(1)}% → ${cur.errorRatePct.toFixed(1)}%`
        : `${cur.errorRatePct.toFixed(1)}%`,
      sub: prev
        ? `${fmtInt(prev.clipped)} → ${fmtInt(cur.clipped)} clipped`
        : `${fmtInt(cur.clipped)} clipped · ${fmtInt(cur.toolErrors)} err`,
      tone: cur.errorRatePct >= 10 ? "danger" : cur.errorRatePct >= 3 || cur.clipped >= 10 ? "warn" : "ok",
    },
  ];

  // Visual bars
  const bars: BarRow[] = [];
  let barTitle = "EFFICIENCY & RELIABILITY";
  if (prev && prev.cacheHitPct !== null && cur.cacheHitPct !== null) {
    barTitle = "BEFORE → AFTER PROMPT CACHE HIT RATE";
    bars.push({
      label: "Before",
      pct: clampPct(prev.cacheHitPct),
      valueText: `${Math.round(prev.cacheHitPct)}% cache · ${prev.errorRatePct.toFixed(1)}% err`,
      tone: prev.cacheHitPct >= 50 ? "ok" : "warn",
    });
    bars.push({
      label: "After",
      pct: clampPct(cur.cacheHitPct),
      valueText: `${Math.round(cur.cacheHitPct)}% cache · ${cur.errorRatePct.toFixed(1)}% err`,
      tone: cur.cacheHitPct >= 50 ? "ok" : "warn",
    });
  } else {
    if (cur.cacheHitPct !== null) {
      bars.push({
        label: "Cache hit",
        pct: clampPct(cur.cacheHitPct),
        valueText: `${Math.round(cur.cacheHitPct)}%${cur.cacheSavingsUsd ? ` (saved ${fmtCompactUsd(cur.cacheSavingsUsd)})` : ""}`,
        tone: cur.cacheHitPct >= 50 ? "ok" : cur.cacheHitPct >= 25 ? "accent" : "warn",
      });
    }
    const cleanCallPct = clampPct(100 - cur.errorRatePct);
    bars.push({
      label: "Clean calls",
      pct: cleanCallPct,
      valueText: `${cleanCallPct.toFixed(1)}% ok · ${fmtInt(cur.clipped)} clipped`,
      tone: cur.errorRatePct >= 10 ? "danger" : cur.errorRatePct >= 3 ? "warn" : "ok",
    });
  }

  let callout: ShareCardModel["callout"];
  if (cur.topSpeedupPct !== null) {
    callout = {
      label: "WORKFLOW SPEEDUP",
      text: `Top workflow projected -${Math.round(cur.topSpeedupPct)}% latency (${fmtInt(cur.repeatableCount)} repeatable)`,
      tone: "accent",
    };
  }

  const tags: CardTag[] = [];
  if (cur.topSpeedupPct !== null) {
    tags.push({ text: `Top workflow -${Math.round(cur.topSpeedupPct)}%`, tone: "accent" });
  }
  if (cur.clipped > 0) {
    tags.push({ text: `${fmtInt(cur.clipped)} clipped outputs`, tone: cur.clipped >= 20 ? "danger" : "warn" });
  }
  if (cur.cacheSavingsUsd !== null && cur.cacheSavingsUsd > 0) {
    tags.push({ text: `${fmtCompactUsd(cur.cacheSavingsUsd)} cache savings`, tone: "ok" });
  }

  const terminalRows: ShareCardModel["terminalRows"] = [
    {
      label: "Activity",
      value: prev
        ? `${fmtInt(prev.sessions)} → ${plural(cur.sessions, "session")} · ${fmtInt(prev.toolCalls)} → ${plural(cur.toolCalls, "call")}`
        : `${plural(cur.sessions, "session")} · ${plural(cur.toolCalls, "tool call")}`,
    },
    {
      label: "Spend",
      value:
        cur.spendUsd !== null
          ? `${prev && prev.spendUsd !== null ? `${fmtCompactUsd(prev.spendUsd)} → ` : ""}${fmtCompactUsd(cur.spendUsd)}${cur.cacheHitPct !== null ? ` · ${Math.round(cur.cacheHitPct)}% cache` : ""}${cur.cacheSavingsUsd ? ` (saved ${fmtCompactUsd(cur.cacheSavingsUsd)})` : ""}`
          : cur.cacheHitPct !== null
            ? `${Math.round(cur.cacheHitPct)}% prompt cache hit`
            : "Unpriced (no token cost metadata)",
    },
    {
      label: "Health",
      value: `${cur.errorRatePct.toFixed(1)}% error rate · ${fmtInt(cur.clipped)} clipped outputs`,
      tone: cur.errorRatePct >= 10 ? "danger" : cur.errorRatePct >= 3 || cur.clipped > 0 ? "warn" : "ok",
    },
  ];
  if (cur.topSpeedupPct !== null) {
    terminalRows.push({
      label: "Speedup",
      value: `-${Math.round(cur.topSpeedupPct)}% projected latency on top workflow`,
      tone: "accent",
    });
  }

  // Badge value
  let badgeValue: string;
  if (cur.tone === "ok") {
    badgeValue =
      cur.cacheHitPct !== null
        ? `Healthy · ${Math.round(cur.cacheHitPct)}% cache`
        : `Healthy · ${fmtInt(cur.sessions)} sessions`;
  } else if (cur.tone === "warn") {
    badgeValue = `${cur.warningCount} to review${cur.cacheHitPct !== null ? ` · ${Math.round(cur.cacheHitPct)}% cache` : ""}`;
  } else {
    badgeValue = `${cur.criticalCount} priorit${cur.criticalCount === 1 ? "y" : "ies"}${cur.cacheHitPct !== null ? ` · ${Math.round(cur.cacheHitPct)}% cache` : ""}`;
  }

  const category =
    report.source === "file"
      ? "TRACE EXPORT X-RAY"
      : report.source === "langfuse"
        ? "LANGFUSE TRACE X-RAY"
        : "CODING-AGENT X-RAY";

  return {
    category,
    verdict,
    tone: cur.tone,
    headline,
    kpis,
    barTitle,
    bars,
    callout,
    tagsLabel: tags.length > 0 ? "Highlights" : undefined,
    tags,
    terminalRows,
    badgeLabel: "Agent X-Ray",
    badgeValue,
    badgeTone: cur.tone,
  };
}

function buildSchemaAuditModel(
  input: Extract<ShareCardInput, { kind: "schema-audit" }>,
): ShareCardModel {
  const { report, before } = input;
  const grade = safeGrade(report.grade);
  const score = Math.round(clampPct(safeNonNeg(report.score)));
  const tone = gradeTone(grade);

  const prevGrade = before ? safeGrade(before.grade) : null;
  const prevScore = before ? Math.round(clampPct(safeNonNeg(before.score))) : null;

  const t = report.totals;
  const bt = before?.totals;

  const toolCount = safeNonNeg(t.toolCount);
  const prevToolCount = bt ? safeNonNeg(bt.toolCount) : null;
  const tokPerTurn = Math.round(safeNonNeg(t.estimatedTokensPerTurn));
  const prevTokPerTurn = bt ? Math.round(safeNonNeg(bt.estimatedTokensPerTurn)) : null;
  const tok30 = Math.round(safeNonNeg(t.tokensOver30Turns));
  const prevTok30 = bt ? Math.round(safeNonNeg(bt.tokensOver30Turns)) : null;
  const usd1kUncached = safeNonNeg(t.estUsdPer1kSessionsUncached);
  const usd1kCached = safeNonNeg(t.estUsdPer1kSessionsCached);
  const annotated = safeNonNeg(t.annotatedCount);
  const annPct = toolCount > 0 ? Math.round((annotated / toolCount) * 100) : 100;
  const prevAnnPct = bt && bt.toolCount > 0 ? Math.round((safeNonNeg(bt.annotatedCount) / bt.toolCount) * 100) : null;

  const highFindings = (report.findings ?? []).filter((f) => f.severity === "high").length;
  const prevHighFindings = before ? (before.findings ?? []).filter((f) => f.severity === "high").length : null;
  const highRiskSurfaces = safeNonNeg(t.highRiskSurfaceCount);

  const verdict =
    prevGrade !== null && prevScore !== null
      ? `${prevGrade} (${prevScore}) → ${grade} (${score})`
      : `GRADE ${grade} · ${score}/100`;

  let headline: string;
  if (prevGrade !== null && prevScore !== null && score > prevScore) {
    const tokDrop =
      prevTokPerTurn !== null && prevTokPerTurn > 0 && tokPerTurn < prevTokPerTurn
        ? ` (-${Math.round(((prevTokPerTurn - tokPerTurn) / prevTokPerTurn) * 100)}% tokens, ${plural(toolCount, "tool")})`
        : ` across ${plural(toolCount, "tool")}`;
    headline = `Schema grade improved ${prevGrade} (${prevScore}) → ${grade} (${score})${tokDrop}.`;
  } else {
    headline = `${fmtInt(toolCount)} MCP tools · ~${fmtInt(tokPerTurn)} tok/turn · ${annPct}% annotated · ${highFindings} high.`;
  }

  const kpis: CardKpi[] = [
    {
      label: "TOKENS / TURN",
      value:
        prevTokPerTurn !== null
          ? `${fmtCompactTokens(prevTokPerTurn)} → ${fmtCompactTokens(tokPerTurn)}`
          : `${fmtInt(tokPerTurn)}`,
      sub:
        prevToolCount !== null && prevToolCount !== toolCount
          ? `${fmtInt(prevToolCount)} → ${plural(toolCount, "tool")}`
          : `${plural(toolCount, "tool")} audited`,
      tone: tokPerTurn > 8_000 ? "danger" : tokPerTurn > 3_000 ? "warn" : "ok",
    },
    {
      label: "30-TURN TAX",
      value:
        prevTok30 !== null
          ? `${fmtCompactTokens(prevTok30)} → ${fmtCompactTokens(tok30)}`
          : `${fmtCompactTokens(tok30)} tok`,
      sub: `$${usd1kUncached.toFixed(2)}/1k · $${usd1kCached.toFixed(2)} cached`,
      tone: usd1kUncached >= 50 ? "danger" : usd1kUncached >= 15 ? "warn" : "accent",
    },
    {
      label: "ANNOTATIONS",
      value: prevAnnPct !== null ? `${prevAnnPct}% → ${annPct}%` : `${annotated}/${toolCount}`,
      sub: `${annPct}% MCP safety coverage`,
      tone: annPct >= 90 ? "ok" : annPct >= 50 ? "warn" : "danger",
    },
    {
      label: "HIGH FINDINGS",
      value: prevHighFindings !== null ? `${prevHighFindings} → ${highFindings}` : `${highFindings}`,
      sub: highRiskSurfaces > 0 ? `${fmtInt(highRiskSurfaces)} risky surfaces` : "0 high-risk findings",
      tone: highFindings > 0 ? "danger" : "ok",
    },
  ];

  // Visual bars
  const bars: BarRow[] = [];
  let barTitle = "SCHEMA HEALTH SCORE";
  if (prevGrade !== null && prevScore !== null) {
    barTitle = "BEFORE → AFTER AUDIT SCORE";
    bars.push({
      label: "Before",
      pct: prevScore,
      valueText: `Grade ${prevGrade} (${prevScore}/100)`,
      tone: gradeTone(prevGrade),
    });
    bars.push({
      label: "After",
      pct: score,
      valueText: `Grade ${grade} (${score}/100)`,
      tone,
    });
  } else {
    bars.push({
      label: "Score",
      pct: score,
      valueText: `Grade ${grade} (${score}/100)`,
      tone,
    });
    bars.push({
      label: "Safety",
      pct: annPct,
      valueText: `${annotated}/${toolCount} annotated (${annPct}%)`,
      tone: annPct >= 90 ? "ok" : annPct >= 50 ? "warn" : "danger",
    });
  }

  // Closed-set finding tags (NEVER emit finding.detail, affectedTools, or recommendations!)
  const tags: CardTag[] = [];
  for (const f of report.findings ?? []) {
    if (Object.hasOwn(CLOSED_SCHEMA_FINDING_LABELS, f.kind)) {
      const text = CLOSED_SCHEMA_FINDING_LABELS[f.kind]!;
      const fTone: TagTone = f.severity === "high" ? "danger" : f.severity === "medium" ? "warn" : "accent";
      if (!tags.some((t) => t.text === text)) tags.push({ text, tone: fTone });
    }
  }
  const topTags = tags.slice(0, 4);

  let callout: ShareCardModel["callout"];
  if (report.deferredLoadingProjection && report.deferredLoadingProjection.byteReductionPct > 0) {
    const p = report.deferredLoadingProjection;
    callout = {
      label: "DEFERRAL",
      text: `Deferred loading cuts schema -${Math.round(p.byteReductionPct)}% (~$${safeNonNeg(p.estUsdSavedPer1kSessionsUncached).toFixed(2)} saved / 1k sessions)`,
      tone: "accent",
    };
  }

  const terminalRows: ShareCardModel["terminalRows"] = [
    {
      label: "Grade",
      value:
        prevGrade !== null && prevScore !== null
          ? `${prevGrade} (${prevScore}/100) → ${grade} (${score}/100) · ${plural(toolCount, "tool")}`
          : `${grade} (${score}/100) · ${plural(toolCount, "tool")} audited`,
      tone,
    },
    {
      label: "Context",
      value:
        prevTokPerTurn !== null
          ? `${fmtInt(prevTokPerTurn)} → ${fmtInt(tokPerTurn)} tok/turn · ${fmtCompactTokens(tok30)} tok/30t`
          : `${fmtInt(tokPerTurn)} tok/turn · ${fmtCompactTokens(tok30)} tok over 30 turns`,
    },
    {
      label: "Cost/1k",
      value: `$${usd1kUncached.toFixed(2)} uncached · $${usd1kCached.toFixed(2)} cached (30-turn)`,
    },
    {
      label: "Safety",
      value: `${annotated}/${toolCount} annotated (${annPct}%) · ${highFindings} high finding${highFindings === 1 ? "" : "s"}`,
      tone: highFindings > 0 ? "danger" : annPct < 80 ? "warn" : "ok",
    },
  ];

  const badgeValue =
    prevGrade !== null && prevGrade !== grade
      ? `${prevGrade}→${grade} (${score}/100) · ${fmtInt(tokPerTurn)} tok/turn`
      : `${grade} (${score}/100) · ${fmtInt(tokPerTurn)} tok/turn`;

  return {
    category: "MCP SCHEMA AUDIT",
    verdict,
    tone,
    headline,
    kpis,
    barTitle,
    bars,
    callout,
    tagsLabel: topTags.length > 0 ? "Findings" : undefined,
    tags: topTags,
    terminalRows,
    badgeLabel: "MCP Schema",
    badgeValue,
    badgeTone: tone,
  };
}

function buildShareCardModel(input: ShareCardInput): ShareCardModel {
  if (input.kind === "check") return buildCheckModel(input);
  if (input.kind === "scan") return buildScanModel(input);
  return buildSchemaAuditModel(input);
}

// ─── Terminal Card Renderer ──────────────────────────────────────────────────

const ANSI_RE = /\x1b\[[0-9;]*m/g;

function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, "");
}

function truncateVisible(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  if (maxLen <= 1) return text.slice(0, maxLen);
  return `${text.slice(0, maxLen - 1)}…`;
}

function ansiWrap(text: string, code: string, enabled: boolean): string {
  return enabled ? `\x1b[${code}m${text}\x1b[0m` : text;
}

function toneAnsi(text: string, tone: ShareCardTone | undefined, color: boolean): string {
  if (!color || !tone) return text;
  const code =
    tone === "ok" ? "32" : tone === "warn" ? "33" : tone === "danger" ? "31" : "36";
  return ansiWrap(text, code, true);
}

function renderUnicodeBar(pct: number, width = 16): string {
  const filled = Math.max(0, Math.min(width, Math.round((clampPct(pct) / 100) * width)));
  return "█".repeat(filled) + "░".repeat(width - filled);
}

function joinWholeTags(tags: string[], maxLen: number): string {
  if (tags.length === 0) return "";
  const allJoined = tags.join(" · ");
  if (allJoined.length <= maxLen) return allJoined;
  for (let k = tags.length - 1; k >= 1; k--) {
    const rem = tags.length - k;
    const candidate = `${tags.slice(0, k).join(" · ")} (+${rem} more)`;
    if (candidate.length <= maxLen) return candidate;
  }
  const rem = tags.length - 1;
  const suffix = rem > 0 ? ` (+${rem} more)` : "";
  return `${truncateVisible(tags[0]!, Math.max(4, maxLen - suffix.length))}${suffix}`;
}

function cleanWrapBoundary(line: string, isFirst: boolean): string {
  let s = line.trim();
  if (isFirst) {
    s = s.replace(/\s*[·—-]+\s*$/, "").trim();
  } else {
    s = s.replace(/^\s*[·—-]+\s*/, "").trim();
  }
  return s;
}

function wrapLines(text: string, maxChars: number, maxLines = 2): string[] {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return [trimmed];

  // Prefer breaking cleanly on " · " clauses so line 1 never ends with a dangling separator.
  if (maxLines === 2 && trimmed.includes(" · ")) {
    const clauses = trimmed.split(" · ").map((c) => c.trim()).filter(Boolean);
    if (clauses.length >= 2) {
      let line1 = clauses[0]!;
      let splitIdx = 1;
      while (splitIdx < clauses.length && line1.length + 3 + clauses[splitIdx]!.length <= maxChars) {
        line1 += ` · ${clauses[splitIdx]!}`;
        splitIdx++;
      }
      if (splitIdx < clauses.length && line1.length <= maxChars) {
        const line2 = clauses.slice(splitIdx).join(" · ");
        return [line1, truncateVisible(line2, maxChars)];
      }
    }
  }

  const words = trimmed.split(/\s+/);
  const out: string[] = [];
  let cur = "";
  let idx = 0;
  while (idx < words.length) {
    const w = words[idx]!;
    if (!cur) {
      cur = w;
      idx++;
    } else if (cur.length + 1 + w.length <= maxChars) {
      cur += ` ${w}`;
      idx++;
    } else {
      out.push(cur);
      cur = "";
      if (out.length === maxLines - 1) break;
    }
  }
  if (cur && out.length < maxLines) {
    out.push(cur);
  }
  if (idx < words.length) {
    const remaining = words.slice(idx).join(" ");
    if (out.length < maxLines) {
      out.push(truncateVisible(remaining, maxChars));
    } else {
      const merged = `${out[out.length - 1]!} ${remaining}`.trim();
      out[out.length - 1] = truncateVisible(merged, maxChars);
    }
  }

  if (out.length >= 2) {
    out[0] = cleanWrapBoundary(out[0]!, true);
    out[1] = truncateVisible(cleanWrapBoundary(out[1]!, false), maxChars);
  }
  return out.filter(Boolean);
}

function wrapPrefixedLines(prefix: string, text: string, width: number, maxLines = 2): [string, ...string[]] {
  const firstBudget = Math.max(12, width - prefix.length);
  if (text.length <= firstBudget) {
    return [text];
  }
  const words = text.trim().split(/\s+/);
  let line1 = "";
  let idx = 0;
  while (idx < words.length) {
    const w = words[idx]!;
    if (!line1) {
      if (w.length <= firstBudget) {
        line1 = w;
        idx++;
      } else {
        break;
      }
    } else if (line1.length + 1 + w.length <= firstBudget) {
      line1 += ` ${w}`;
      idx++;
    } else {
      break;
    }
  }
  if (idx >= words.length) {
    return [line1];
  }
  const rest = words.slice(idx).join(" ");
  if (maxLines <= 1) {
    return [truncateVisible(`${line1} ${rest}`.trim(), firstBudget)];
  }
  const contIndent = "  ";
  const contBudget = Math.max(12, width - contIndent.length);
  const line2 = truncateVisible(cleanWrapBoundary(rest, false), contBudget);
  return [cleanWrapBoundary(line1, true), `${contIndent}${line2}`];
}

/**
 * Renders a crisp, screenshot-ready Unicode box-drawn terminal card (~12–18 lines, max 76 cols).
 * Guaranteed zero raw prompts, trace IDs, file paths, or secrets.
 */
export function renderShareTerminalCard(
  input: ShareCardInput,
  opts?: { color?: boolean },
): string {
  const color = opts?.color === true;
  const model = buildShareCardModel(input);
  const BOX_WIDTH = 74; // Total visible width = 74 <= 76 columns
  const INNER = BOX_WIDTH - 4; // "│ " + content + " │"

  const dim = (s: string) => ansiWrap(s, "2", color);
  const bold = (s: string) => ansiWrap(s, "1", color);
  const border = (s: string) => dim(s);

  const row = (styledContent: string): string => {
    const visibleLen = stripAnsi(styledContent).length;
    const pad = Math.max(0, INNER - visibleLen);
    return `${border("│")} ${styledContent}${" ".repeat(pad)} ${border("│")}`;
  };

  const sep = () => `${border("├")}${border("─".repeat(BOX_WIDTH - 2))}${border("┤")}`;
  const top = `${border("╭")}${border("─".repeat(BOX_WIDTH - 2))}${border("╮")}`;
  const bottom = `${border("╰")}${border("─".repeat(BOX_WIDTH - 2))}${border("╯")}`;

  const lines: string[] = [top];

  // Header line: "▪ habaki · CATEGORY          [ VERDICT ]"
  const leftPlain = `▪ habaki · ${model.category}`;
  const rightPlain = `[ ${model.verdict} ]`;
  const maxLeft = Math.max(12, INNER - rightPlain.length - 2);
  const leftClipped = truncateVisible(leftPlain, maxLeft);
  const gap = Math.max(1, INNER - leftClipped.length - rightPlain.length);
  const headerStyled =
    `${toneAnsi("▪", "accent", color)} ${bold("habaki")} ${dim("·")} ${bold(leftClipped.slice("▪ habaki · ".length))}` +
    " ".repeat(gap) +
    toneAnsi(bold(rightPlain), model.tone, color);
  lines.push(row(headerStyled));
  lines.push(sep());

  // Headline lines (wraps cleanly up to 2 lines with zero dangling separators)
  for (const hLine of wrapLines(model.headline, INNER, 2)) {
    lines.push(row(bold(hLine)));
  }
  lines.push(row(""));

  // Tabular KPI rows (LABEL_W = 12 so "Clean calls" and all metric labels never clip)
  const LABEL_W = 12;
  const VALUE_W = INNER - LABEL_W - 2;
  for (const r of model.terminalRows) {
    const lbl = truncateVisible(r.label, LABEL_W).padEnd(LABEL_W);
    const val = r.tags ? joinWholeTags(r.tags, VALUE_W) : truncateVisible(r.value, VALUE_W);
    lines.push(row(`${dim(lbl)}  ${r.tone ? toneAnsi(bold(val), r.tone, color) : val}`));
  }

  // Visual progress bars (1–2 lines)
  if (model.bars.length > 0) {
    lines.push(row(""));
    for (const b of model.bars.slice(0, 2)) {
      const lbl = truncateVisible(b.label, LABEL_W).padEnd(LABEL_W);
      const barStr = renderUnicodeBar(b.pct, 16);
      const valMax = Math.max(8, INNER - LABEL_W - 2 - 16 - 2);
      const val = truncateVisible(b.valueText, valMax);
      lines.push(
        row(`${dim(lbl)}  ${toneAnsi(barStr, b.tone, color)}  ${val}`),
      );
    }
  }

  // Optional callout (paradox / unit savings / workflow speedup) separated cleanly from bars
  if (model.callout) {
    lines.push(row(""));
    const prefix = `${model.callout.label}: `;
    const wrapped = wrapPrefixedLines(prefix, model.callout.text, INNER, 2);
    lines.push(row(`${toneAnsi(bold(prefix), model.callout.tone, color)}${wrapped[0]}`));
    if (wrapped[1]) {
      lines.push(row(wrapped[1]));
    }
  }

  // Footer
  lines.push(sep());
  const footerLeft = `habaki v${HABAKI_VERSION}`;
  const footerRight = "0 raw data leaked · offline";
  const footerGap = Math.max(1, INNER - footerLeft.length - footerRight.length);
  lines.push(row(`${dim(footerLeft)}${" ".repeat(footerGap)}${dim(footerRight)}`));
  lines.push(bottom);

  return lines.join("\n");
}

// ─── 1200×630 SVG Social Card Renderer ───────────────────────────────────────

function toneColors(tone: TagTone, p: Palette): { fg: string; soft: string; border: string } {
  if (tone === "ok") return { fg: p.ok, soft: p.okSoft, border: p.okBorder };
  if (tone === "warn") return { fg: p.warn, soft: p.warnSoft, border: p.warnBorder };
  if (tone === "danger") return { fg: p.danger, soft: p.dangerSoft, border: p.dangerBorder };
  if (tone === "neutral") return { fg: p.ink2, soft: p.surfaceSubtle, border: p.border };
  return { fg: p.accent, soft: p.accentSoft, border: p.accentBorder };
}

function approxTextWidth(text: string, fontSize: number, mono = false): number {
  if (mono) return text.length * fontSize * 0.62;
  let units = 0;
  for (const ch of text) {
    if ("ilI1.,:;|!·' ".includes(ch)) units += 0.34;
    else if ("mwMW@%#".includes(ch)) units += 0.85;
    else if (ch >= "A" && ch <= "Z") units += 0.68;
    else units += 0.56;
  }
  return units * fontSize;
}

/**
 * Renders a standalone, zero-external-URL 1200×630 OpenGraph / X / LinkedIn SVG social card
 * using habaki's Swiss Editorial Engineering visual tokens (WCAG AA >= 4.5:1).
 */
export function renderShareSvgCard(
  input: ShareCardInput,
  opts?: { theme?: ShareCardTheme },
): string {
  const theme: ShareCardTheme = opts?.theme === "dark" ? "dark" : "light";
  const p = SHARE_CARD_PALETTES[theme];
  const model = buildShareCardModel(input);
  const vCol = toneColors(model.tone, p);

  const W = 1200;
  const H = 630;
  const PAD = 56;
  const CONTENT_W = W - PAD * 2; // 1088

  const parts: string[] = [];
  const ariaLabel = `habaki ${model.category}: ${model.verdict}. ${model.headline}`;

  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${escapeXml(ariaLabel)}">`,
  );
  parts.push(`  <title>${escapeXml(ariaLabel)}</title>`);

  // Paper canvas + outer hairline border + subtle top accent rail
  parts.push(`  <rect x="0" y="0" width="${W}" height="${H}" fill="${p.bg}"/>`);
  parts.push(`  <rect x="0" y="0" width="${W}" height="5" fill="${vCol.fg}"/>`);
  parts.push(
    `  <rect x="20" y="20" width="${W - 40}" height="${H - 40}" rx="12" fill="${p.bg}" stroke="${p.border}" stroke-width="1"/>`,
  );

  // ── Header: 4-square brand mark + habaki wordmark + category tag + verdict pill ──
  const headerY = 52;
  // 4-square brand mark (matching check-html.ts / docs/private-launch/index.html)
  parts.push(`  <g transform="translate(${PAD}, ${headerY})">`);
  parts.push(
    `    <rect x="0" y="0" width="32" height="32" rx="6" fill="${p.surface}" stroke="${p.borderStrong}" stroke-width="1.5"/>`,
  );
  parts.push(`    <rect x="6" y="6" width="8.5" height="8.5" rx="1.5" fill="${p.accent}"/>`);
  parts.push(`    <rect x="17.5" y="6" width="8.5" height="8.5" rx="1.5" fill="${p.markDim}"/>`);
  parts.push(`    <rect x="6" y="17.5" width="8.5" height="8.5" rx="1.5" fill="${p.markDim}"/>`);
  parts.push(`    <rect x="17.5" y="17.5" width="8.5" height="8.5" rx="1.5" fill="${p.ink}"/>`);
  parts.push(
    `    <text x="44" y="23" font-family="${FONT_SANS}" font-size="24" font-weight="700" letter-spacing="-0.6" fill="${p.ink}">habaki</text>`,
  );
  // Category pill next to wordmark
  const catText = model.category;
  const catW = Math.ceil(approxTextWidth(catText, 12, true) + 22);
  const catX = 44 + Math.ceil(approxTextWidth("habaki", 24)) + 10; // after the wordmark, whatever its length
  parts.push(
    `    <rect x="${catX}" y="4" width="${catW}" height="24" rx="4" fill="${p.surfaceSubtle}" stroke="${p.border}" stroke-width="1"/>`,
  );
  parts.push(
    `    <text x="${catX + catW / 2}" y="20" text-anchor="middle" font-family="${FONT_MONO}" font-size="11.5" font-weight="600" letter-spacing="0.6" fill="${p.ink2}">${escapeXml(catText)}</text>`,
  );
  parts.push("  </g>");

  // Verdict pill on right
  const verdictText = model.verdict;
  const verdictW = Math.max(116, Math.ceil(approxTextWidth(verdictText, 15, true) + 36));
  const verdictX = W - PAD - verdictW;
  parts.push(
    `  <rect x="${verdictX}" y="${headerY - 2}" width="${verdictW}" height="36" rx="6" fill="${vCol.soft}" stroke="${vCol.border}" stroke-width="1.5"/>`,
  );
  parts.push(
    `  <text x="${verdictX + verdictW / 2}" y="${headerY + 21}" text-anchor="middle" font-family="${FONT_MONO}" font-size="15" font-weight="700" letter-spacing="0.4" fill="${vCol.fg}">${escapeXml(verdictText)}</text>`,
  );

  // Subtle horizontal rule under masthead
  parts.push(`  <line x1="${PAD}" y1="104" x2="${W - PAD}" y2="104" stroke="${p.border}" stroke-width="1"/>`);

  // ── Headline (1–2 crisp editorial lines) ──
  const headLines = wrapLines(model.headline, 66, 2);
  if (headLines.length === 1) {
    parts.push(
      `  <text x="${PAD}" y="156" font-family="${FONT_SANS}" font-size="28" font-weight="700" letter-spacing="-0.5" fill="${p.ink}">${escapeXml(headLines[0]!)}</text>`,
    );
  } else {
    parts.push(
      `  <text x="${PAD}" y="146" font-family="${FONT_SANS}" font-size="25" font-weight="700" letter-spacing="-0.4" fill="${p.ink}">${escapeXml(headLines[0]!)}</text>`,
    );
    parts.push(
      `  <text x="${PAD}" y="178" font-family="${FONT_SANS}" font-size="25" font-weight="700" letter-spacing="-0.4" fill="${p.ink}">${escapeXml(headLines[1]!)}</text>`,
    );
  }

  // ── KPI Tile Grid (3–4 tiles) ──
  const tiles = model.kpis.slice(0, 4);
  const tileGap = 18;
  const tileCount = Math.max(1, tiles.length);
  const tileW = Math.floor((CONTENT_W - tileGap * (tileCount - 1)) / tileCount);
  const tileH = 120;
  const tileY = 196;

  tiles.forEach((kpi, idx) => {
    const x = PAD + idx * (tileW + tileGap);
    const tc = kpi.tone ? toneColors(kpi.tone, p) : { fg: p.ink, soft: p.surfaceSubtle, border: p.border };
    const valClipped = truncateVisible(kpi.value, 20);
    const valFontSize = valClipped.length > 15 ? 20 : valClipped.length > 10 ? 24 : 30;
    const subClipped = truncateVisible(kpi.sub, 32);

    parts.push(
      `  <rect x="${x}" y="${tileY}" width="${tileW}" height="${tileH}" rx="8" fill="${p.surface}" stroke="${p.border}" stroke-width="1"/>`,
    );
    parts.push(
      `  <rect x="${x}" y="${tileY}" width="${tileW}" height="3" rx="1.5" fill="${kpi.tone ? tc.fg : p.borderStrong}"/>`,
    );
    parts.push(
      `  <text x="${x + 18}" y="${tileY + 30}" font-family="${FONT_MONO}" font-size="11.5" font-weight="600" letter-spacing="0.7" fill="${p.ink3}">${escapeXml(kpi.label)}</text>`,
    );
    parts.push(
      `  <text x="${x + 18}" y="${tileY + 72}" font-family="${FONT_MONO}" font-size="${valFontSize}" font-weight="700" fill="${kpi.tone ? tc.fg : p.ink}">${escapeXml(valClipped)}</text>`,
    );
    parts.push(
      `  <text x="${x + 18}" y="${tileY + 100}" font-family="${FONT_SANS}" font-size="13.5" font-weight="500" fill="${p.ink2}">${escapeXml(subClipped)}</text>`,
    );
  });

  // ── Visual Bar + Callout + Tags Panel ──
  const panelY = 334;
  const panelH = 220;
  parts.push(
    `  <rect x="${PAD}" y="${panelY}" width="${CONTENT_W}" height="${panelH}" rx="8" fill="${p.surface}" stroke="${p.border}" stroke-width="1"/>`,
  );
  parts.push(
    `  <text x="${PAD + 22}" y="${panelY + 28}" font-family="${FONT_MONO}" font-size="11.5" font-weight="600" letter-spacing="0.8" fill="${p.ink3}">${escapeXml(model.barTitle)}</text>`,
  );

  const barLabelX = PAD + 22;
  const barTrackX = PAD + 132;
  const barTrackW = 672;
  const barValX = barTrackX + barTrackW + 20;
  const visibleBars = model.bars.slice(0, 2);

  visibleBars.forEach((b, idx) => {
    const rowY = panelY + 44 + idx * 34;
    const bc = toneColors(b.tone, p);
    parts.push(
      `  <text x="${barLabelX}" y="${rowY + 14}" font-family="${FONT_SANS}" font-size="14" font-weight="600" fill="${p.ink2}">${escapeXml(truncateVisible(b.label, 12))}</text>`,
    );
    parts.push(
      `  <rect x="${barTrackX}" y="${rowY + 1}" width="${barTrackW}" height="15" rx="4" fill="${p.barTrack}"/>`,
    );
    if (b.segments && b.segments.length > 0) {
      const nonZero = b.segments.filter((s) => clampPct(s.pct) > 0);
      const totalPct = nonZero.reduce((acc, s) => acc + clampPct(s.pct), 0);
      let curX = barTrackX;
      nonZero.forEach((seg, segIdx) => {
        const isLast = segIdx === nonZero.length - 1;
        const reservedAfter = (nonZero.length - 1 - segIdx) * 6;
        const maxEnd = barTrackX + barTrackW - reservedAfter;
        const rawW = Math.round((clampPct(seg.pct) / 100) * barTrackW);
        const targetEnd =
          isLast && totalPct >= 99.5
            ? barTrackX + barTrackW
            : Math.min(maxEnd, curX + Math.max(6, rawW));
        const segW = Math.max(0, targetEnd - curX);
        if (segW <= 0) return;
        const sc = toneColors(seg.tone, p);
        const rx = nonZero.length === 1 ? 4 : segIdx === 0 || isLast ? 3 : 0;
        parts.push(
          `  <rect x="${curX}" y="${rowY + 1}" width="${segW}" height="15" rx="${rx}" fill="${sc.fg}"/>`,
        );
        // Square off interior seams on rounded first/last segments when adjacent to another segment
        if (nonZero.length > 1 && segIdx === 0 && segW > 4) {
          parts.push(`  <rect x="${curX + segW - 3}" y="${rowY + 1}" width="3" height="15" fill="${sc.fg}"/>`);
        } else if (nonZero.length > 1 && isLast && segW > 4) {
          parts.push(`  <rect x="${curX}" y="${rowY + 1}" width="3" height="15" fill="${sc.fg}"/>`);
        }
        curX += segW;
      });
    } else {
      const fillW = b.pct > 0 ? Math.max(8, Math.round((clampPct(b.pct) / 100) * barTrackW)) : 0;
      if (fillW > 0) {
        parts.push(
          `  <rect x="${barTrackX}" y="${rowY + 1}" width="${fillW}" height="15" rx="4" fill="${bc.fg}"/>`,
        );
      }
    }
    parts.push(
      `  <text x="${barValX}" y="${rowY + 14}" font-family="${FONT_MONO}" font-size="13.5" font-weight="600" fill="${p.ink}">${escapeXml(truncateVisible(b.valueText, 28))}</text>`,
    );
  });

  // Lower bands inside panel: render callout AND failure/finding pills cleanly without hiding either
  const hasCallout = Boolean(model.callout);
  const hasTags = model.tags.length > 0;
  const dividerY = panelY + 122;
  parts.push(
    `  <line x1="${PAD + 22}" y1="${dividerY}" x2="${PAD + CONTENT_W - 22}" y2="${dividerY}" stroke="${p.border}" stroke-width="1"/>`,
  );

  const renderCalloutRow = (y: number) => {
    if (!model.callout) return;
    const cc = toneColors(model.callout.tone, p);
    const badgeW = Math.ceil(approxTextWidth(model.callout.label, 11.5, true) + 18);
    parts.push(
      `  <rect x="${PAD + 22}" y="${y}" width="${badgeW}" height="26" rx="4" fill="${cc.soft}" stroke="${cc.border}" stroke-width="1"/>`,
    );
    parts.push(
      `  <text x="${PAD + 22 + badgeW / 2}" y="${y + 17}" text-anchor="middle" font-family="${FONT_MONO}" font-size="11.5" font-weight="700" fill="${cc.fg}">${escapeXml(model.callout.label)}</text>`,
    );
    parts.push(
      `  <text x="${PAD + 22 + badgeW + 14}" y="${y + 18}" font-family="${FONT_SANS}" font-size="14" font-weight="600" fill="${p.ink}">${escapeXml(truncateVisible(model.callout.text, 82))}</text>`,
    );
  };

  const renderTagsRow = (y: number) => {
    const lbl = `${model.tagsLabel ?? "Signals"}:`;
    parts.push(
      `  <text x="${PAD + 22}" y="${y + 18}" font-family="${FONT_MONO}" font-size="12" font-weight="600" fill="${p.ink3}">${escapeXml(lbl)}</text>`,
    );
    let chipX = PAD + 22 + Math.ceil(approxTextWidth(lbl, 12, true)) + 14;
    const maxChipRight = PAD + CONTENT_W - 22;
    for (const tag of model.tags.slice(0, 4)) {
      const chipText = truncateVisible(tag.text, 28);
      const chipW = Math.ceil(approxTextWidth(chipText, 12.5, false) + 22);
      if (chipX + chipW > maxChipRight) break;
      const tc = toneColors(tag.tone, p);
      parts.push(
        `  <rect x="${chipX}" y="${y}" width="${chipW}" height="26" rx="4" fill="${tc.soft}" stroke="${tc.border}" stroke-width="1"/>`,
      );
      parts.push(
        `  <text x="${chipX + chipW / 2}" y="${y + 17}" text-anchor="middle" font-family="${FONT_SANS}" font-size="12.5" font-weight="600" fill="${tc.fg}">${escapeXml(chipText)}</text>`,
      );
      chipX += chipW + 10;
    }
  };

  if (hasCallout && hasTags) {
    renderCalloutRow(dividerY + 14);
    renderTagsRow(dividerY + 52);
  } else if (hasCallout) {
    renderCalloutRow(dividerY + 32);
  } else if (hasTags) {
    renderTagsRow(dividerY + 32);
  } else if (model.tone === "ok") {
    parts.push(
      `  <text x="${PAD + 22}" y="${dividerY + 50}" font-family="${FONT_MONO}" font-size="13" font-weight="500" fill="${p.ink2}">All checked invariants clean · deterministic offline evaluation</text>`,
    );
  } else {
    parts.push(
      `  <text x="${PAD + 22}" y="${dividerY + 50}" font-family="${FONT_MONO}" font-size="13" font-weight="500" fill="${p.ink2}">Inspect local report for full details · deterministic offline evaluation</text>`,
    );
  }

  // ── Footer ──
  const footerY = 588;
  parts.push(
    `  <text x="${PAD}" y="${footerY}" font-family="${FONT_MONO}" font-size="13" font-weight="500" fill="${p.ink3}">${escapeXml(`Verified offline by habaki v${HABAKI_VERSION} · zero raw prompts or secrets`)}</text>`,
  );
  const privacyTag = "0 raw data leaked · offline";
  parts.push(
    `  <text x="${W - PAD}" y="${footerY}" text-anchor="end" font-family="${FONT_MONO}" font-size="13" font-weight="600" fill="${p.accent}">${escapeXml(privacyTag)}</text>`,
  );

  parts.push("</svg>");
  return parts.join("\n") + "\n";
}

// ─── Shields-Style Flat SVG Badge Renderer ───────────────────────────────────

function badgeSegmentWidth(text: string): number {
  let units = 0;
  for (const ch of text) {
    if ("ilI1.,:;|!·' ".includes(ch)) units += 4.4;
    else if ("mwMW%@#→".includes(ch)) units += 9.8;
    else if (ch >= "A" && ch <= "Z") units += 8.0;
    else if (ch >= "0" && ch <= "9") units += 7.1;
    else units += 6.7;
  }
  return Math.ceil(units) + 20;
}

/**
 * Renders a crisp, auto-sized, zero-external-URL shields-style flat SVG badge
 * suitable for GitHub READMEs and engineering status pages.
 * Uses a clipPath-free 3-rect geometry (zero `id=` attributes) so multiple badges
 * embedded inline in the same HTML document never collide or clip each other.
 */
export function renderBadgeSvg(input: ShareCardInput): string {
  const model = buildShareCardModel(input);
  const label = model.badgeLabel;
  const value = model.badgeValue;
  const rightBg = BADGE_COLORS[model.badgeTone];

  const leftW = Math.max(72, badgeSegmentWidth(label));
  const rightW = Math.max(68, badgeSegmentWidth(value));
  const totalW = leftW + rightW;
  const H = 20;
  const ariaLabel = `${label}: ${value}`;

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${totalW}" height="${H}" viewBox="0 0 ${totalW} ${H}" role="img" aria-label="${escapeXml(ariaLabel)}">`,
    `  <title>${escapeXml(ariaLabel)}</title>`,
    `  <rect x="0" width="${leftW + 4}" height="${H}" rx="4" fill="${BADGE_LABEL_BG}"/>`,
    `  <rect x="${leftW}" width="${rightW}" height="${H}" rx="4" fill="${rightBg}"/>`,
    `  <rect x="${leftW}" width="4" height="${H}" fill="${rightBg}"/>`,
    `  <g fill="#FFFFFF" text-anchor="middle" font-family="${FONT_SANS}" font-size="11" font-weight="600">`,
    `    <text x="${(leftW / 2).toFixed(1)}" y="14">${escapeXml(label)}</text>`,
    `    <text x="${(leftW + rightW / 2).toFixed(1)}" y="14">${escapeXml(value)}</text>`,
    `  </g>`,
    `</svg>`,
    "",
  ].join("\n");
}

/** Returns a copyable Markdown image embed snippet for a local SVG badge path. */
export function badgeMarkdownSnippet(badgePath: string, altText: string): string {
  const cleanAlt = altText.replace(/[\r\n]+/g, " ").replace(/[[\]]/g, "").trim() || "habaki badge";
  let norm = badgePath.replaceAll("\\", "/").trim();
  if (norm && !norm.startsWith("./") && !norm.startsWith("../") && !norm.startsWith("/")) {
    norm = `./${norm}`;
  }
  const encodedPath = norm
    .replaceAll(" ", "%20")
    .replaceAll("(", "%28")
    .replaceAll(")", "%29");
  return `![${cleanAlt}](${encodedPath})`;
}

// ─── Safe Symlink-Refusing Text File Writer ──────────────────────────────────

function errCode(err: unknown): string {
  return err && typeof err === "object" && "code" in err
    ? String((err as { code?: unknown }).code)
    : "";
}

async function assertNotSymlinkOrDir(resolved: string, displayPath: string): Promise<"missing" | "file"> {
  try {
    const st = await lstat(resolved);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to write through symbolic link "${displayPath}".`);
    }
    if (st.isDirectory()) {
      throw new Error(`Expected a file path, but "${displayPath}" is a directory.`);
    }
    return "file";
  } catch (err) {
    if (errCode(err) === "ENOENT") return "missing";
    throw err;
  }
}

/**
 * Safely writes a UTF-8 text file:
 * - Strictly refuses symbolic links (`lstat`), even when `overwrite: true`.
 * - Refuses to overwrite existing files unless `overwrite: true`.
 * - Creates parent directories automatically.
 * - Writes atomically with private mode (`opts.mode ?? 0o600`).
 */
export async function writeSafeTextFile(
  content: string,
  outPath: string,
  opts?: { overwrite?: boolean; mode?: number },
): Promise<string> {
  if (!outPath || outPath.trim() === "" || outPath === "-" || /^(?:[a-z]+:)?[\\/]{2}/i.test(outPath)) {
    throw new Error(`Invalid local output path "${outPath}".`);
  }
  const mode = opts?.mode ?? 0o600;
  const overwrite = opts?.overwrite === true;
  const resolved = path.resolve(outPath);
  const parent = path.dirname(resolved);
  await mkdir(parent, { recursive: true });

  const state = await assertNotSymlinkOrDir(resolved, outPath);
  if (state === "file" && !overwrite) {
    throw new Error(
      `Refusing to overwrite existing file "${outPath}". Pass --force to replace an existing regular file.`,
    );
  }

  if (!overwrite) {
    // Kernel-enforced O_CREAT | O_EXCL prevents both overwrites and dangling-symlink races.
    const handle = await open(resolved, "wx", mode);
    try {
      await handle.writeFile(content, "utf8");
      await handle.chmod(mode);
    } finally {
      await handle.close();
    }
    return resolved;
  }

  // Atomic temp-file write + rename for safe overwrite of an existing regular file.
  const tmpPath = path.join(parent, `.habaki-share-${process.pid}-${randomBytes(8).toString("hex")}.tmp`);
  let tmpCreated = false;
  try {
    const handle = await open(tmpPath, "wx", mode);
    tmpCreated = true;
    try {
      await handle.writeFile(content, "utf8");
      await handle.chmod(mode);
    } finally {
      await handle.close();
    }
    // Re-check right before rename so a symlink swapped in cannot be silently replaced.
    await assertNotSymlinkOrDir(resolved, outPath);
    await rename(tmpPath, resolved);
    tmpCreated = false;
    return resolved;
  } finally {
    if (tmpCreated) {
      await unlink(tmpPath).catch(() => {});
    }
  }
}
