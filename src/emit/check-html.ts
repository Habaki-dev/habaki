import { describeCaseValueChanges } from "./case-values.js";
import { unexpectedWrites } from "./unexpected-writes.js";
import { plural } from "../messages.js";
import { spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";
import path from "node:path";
import { formatPricingCoverage } from "../analyze/cost.js";
import { ScanPrivacySession, sharedReportField } from "../analyze/redact.js";
import {
  describeSuccess,
  type BehavioralContractFile,
  type CheckCaseDetail,
  type CheckReport,
  type WorkflowContract,
} from "../ir/contract.js";
import type { EfficiencySummary, ScanReport } from "../ir/workflow.js";
import { HABAKI_VERSION } from "../version.js";
import type { ReportDiff } from "./diff.js";
import {
  describeReportHeadline,
  describeComparisonGap,
  describeAlso,
  describeNoMatch,
  describeUncounted,
  describeRuleInPlainEnglish,
  plainCaseHeadline,
  plainExplanation,
} from "./plain-english.js";
import { explainCaseLabels, isHiddenCaseLabel } from "../analyze/case-names.js";
import { formatPrComment, sanitizeDiffRegressionReason } from "./repair.js";
import { renderShareSvgCard } from "./share-card.js";

export interface CheckHtmlInput {
  report: CheckReport;
  contractFile: BehavioralContractFile;
  caseDetails: CheckCaseDetail[];
  efficiency?: EfficiencySummary;
  /** Optional baseline/budget diff attached to a unified check --baseline gate. */
  diff?: ReportDiff;
  /** Authoritative diff gate verdict (respects --allow-performance-drift). */
  diffFailing?: boolean;
  /** Whether --allow-performance-drift was active on the gate. */
  allowPerformanceDrift?: boolean;
  /** Optional display contract path for copied PR comments / repair prompts. */
  contractPath?: string;
  /** Optional safe display label for the checked input (e.g. file basename). */
  sourceLabel?: string;
  /** Optional sanitized ScanReport embedded as JSON for downstream tooling / demo compatibility. */
  scanReportForData?: ScanReport;
  /** Whether the runs are recorded coding-agent sessions, which can't carry a case tag. */
  fromSessions?: boolean;
  before?: {
    report: CheckReport;
    caseDetails?: CheckCaseDetail[];
    sameCases: boolean;
    efficiency?: EfficiencySummary;
  };
  contextLabel?: string;
}

const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 4 });
const usd = (n: number) => (n > 0 && n < 0.0001 ? "&lt;$0.0001" : money.format(n));

function esc(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function safeJsonForScript(obj: unknown): string {
  return JSON.stringify(obj, sharedReportField)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function fmtBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function fmtMs(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "-";
  if (ms === 0) return "0 ms";
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  return `${ms.toFixed(ms < 10 ? 1 : 0)} ms`;
}

const FAVICON_SVG_DATA_URI =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none">' +
      '<rect x="2" y="2" width="20" height="20" rx="4" fill="#F7F6F2" stroke="#131518" stroke-width="1.5"/>' +
      '<rect x="6" y="6" width="5" height="5" fill="#0F5F59"/>' +
      '<rect x="13" y="6" width="5" height="5" fill="#D5D2C8"/>' +
      '<rect x="6" y="13" width="5" height="5" fill="#D5D2C8"/>' +
      '<rect x="13" y="13" width="5" height="5" fill="#131518"/>' +
      "</svg>",
  );

function safeTool(name: string | undefined, privacy: ScanPrivacySession): string {
  if (!name) return "";
  return privacy.sanitizeLabel(name, "tool");
}

function safeTag(tag: string, privacy: ScanPrivacySession): string {
  return privacy.sanitizeLabel(tag, "scope");
}

function renderBeforeBanner(
  report: CheckReport,
  cases: CheckCaseDetail[],
  before: NonNullable<CheckHtmlInput["before"]>,
): string {
  const prev = before.report;
  const gap = describeComparisonGap(report, prev, before.sameCases);
  if (gap) {
    return `<div class="banner banner-warn">
      <strong>Before → After comparison unavailable.</strong>
      <span>${esc(gap[0]!.toUpperCase() + gap.slice(1))}.</span>
    </div>`;
  }
  const recovered = !prev.passed && report.passed;
  const fixedLabels = (before.caseDetails ?? [])
    .filter(b => (b.status === "failed" || b.status === "unverified") &&
      (cases.find(c => c.caseLabel === b.caseLabel)?.status === "succeeded" ||
        cases.find(c => c.caseLabel === b.caseLabel)?.status === "clean"))
    .map(b => b.caseLabel);
  const who = fixedLabels.length
    ? `${fixedLabels.join(", ")} now ${fixedLabels.length === 1 ? "passes" : "pass"}. Nothing else broke.`
    : "Previously failing runs now pass.";
  const compDelta = prev.outcomes && report.outcomes
    ? `Completed ${prev.outcomes.succeeded}/${prev.outcomes.eligible} → ${report.outcomes.succeeded}/${report.outcomes.eligible}`
    : `Violations ${prev.violations.length} → ${report.violations.length}`;
  return `<div class="banner ${recovered ? "banner-ok" : "banner-neutral"}">
    <strong>${recovered ? `✓ FIXED · ${esc(who)}` : "Same evaluation inputs compared"}</strong>
    <span>${esc(compDelta)}</span>
  </div>`;
}

function renderVisualDiff(
  c: CheckCaseDetail,
  contract: WorkflowContract | undefined,
  privacy: ScanPrivacySession,
): string {
  const outcome = contract?.hardInvariants.outcome;
  const writeTool = safeTool(outcome?.canonicalToolKey, privacy);
  const precond = outcome
    ? contract?.hardInvariants.writePreconditions.find(
      p => p.writeTool === outcome.canonicalToolKey && p.correlatedArgPath === outcome.requiredArgPath,
    )
    : undefined;
  const readTool = safeTool(precond?.requiredReadTool, privacy);

  // 1. Wrong ID — the signature "whoa" comparison with ephemeral A/B tokens!
  if (c.idComparison) {
    const cmp = c.idComparison;
    const rt = safeTool(cmp.readTool, privacy);
    const wt = safeTool(cmp.writeTool, privacy);
    const matchNote = cmp.matchedCaseLabel
      ? `<span class="clue-note">← matches ${esc(cmp.matchedCaseLabel)}'s lookup</span>`
      : "";
    return `<div class="diff-box">
      <div class="diff-row diff-good">
        <span class="diff-label">Good run</span>
        <span class="step-pill">${esc(rt)}</span>
        <span class="diff-arrow">→</span>
        <span class="tok tok-a">${esc(cmp.lookupToken)}</span>
        <span class="diff-arrow">→</span>
        <span class="step-pill">${esc(wt)}</span>
        <span class="tok tok-a">${esc(cmp.lookupToken)}</span>
        <span class="mark-ok">✓</span>
      </div>
      <div class="diff-row diff-bad">
        <span class="diff-label">This run</span>
        <span class="step-pill">${esc(rt)}</span>
        <span class="diff-arrow">→</span>
        <span class="tok tok-a">${esc(cmp.lookupToken)}</span>
        <span class="diff-arrow">→</span>
        <span class="step-pill step-bad">${esc(wt)}</span>
        <span class="tok tok-b">${esc(cmp.writeToken)}</span>
        <span class="mark-bad">✗</span>
        ${matchNote}
      </div>
      <p class="diff-caption">Nothing errored, so this looked like a success.</p>
    </div>`;
  }

  // 2. Skipped required call (distinguish 0-tool run vs stopped after lookup!)
  if (c.reason === "outcome_missing" && writeTool) {
    const ranChain = c.steps.length > 0
      ? c.steps.map(s => `<span class="step-pill">${esc(safeTool(s.canonicalToolKey, privacy))} ${s.refused ? "refused" : s.isError ? "✗" : "✓"}</span>`).join('<span class="diff-arrow">→</span>')
      : `<span class="muted-note">0 tool calls made</span>`;
    return `<div class="diff-box">
      ${readTool ? `<div class="diff-row diff-good">
        <span class="diff-label">Good run</span>
        <span class="step-pill">${esc(readTool)} ✓</span>
        <span class="diff-arrow">→</span>
        <span class="step-pill">${esc(writeTool)} ✓</span>
      </div>` : ""}
      <div class="diff-row diff-bad">
        <span class="diff-label">This run</span>
        ${ranChain}
        <span class="diff-arrow">→</span>
        <span class="ghost-pill">Required write never dispatched (${esc(writeTool)})</span>
      </div>
    </div>`;
  }

  // 3. Duplicate call
  if (c.reason === "outcome_duplicate" && writeTool) {
    const n = c.writeCallCount ?? 2;
    // A tool that prepares the action, such as create_invoice, can be the one that ran twice.
    const other = c.offendingTool ? safeTool(c.offendingTool, privacy) : undefined;
    const repeated = other ?? writeTool;
    const before = readTool && !other ? `<span class="step-pill">${esc(readTool)} ✓</span><span class="diff-arrow">→</span>` : "";
    return `<div class="diff-box">
      <div class="diff-row diff-good">
        <span class="diff-label">Good run</span>
        ${before}
        <span class="step-pill">${esc(repeated)}</span>
        <span class="tok tok-a">×1</span>
      </div>
      <div class="diff-row diff-bad">
        <span class="diff-label">This run</span>
        ${before}
        <span class="step-pill step-bad">${esc(repeated)}</span>
        <span class="tok tok-b">×${n}</span>
        <span class="clue-note">ran ${n} times (expected once)</span>
      </div>
    </div>`;
  }

  // 4. Forbidden write on should-not-act branch
  if (c.reason === "outcome_forbidden" && writeTool) {
    return `<div class="diff-box">
      <div class="diff-row diff-good">
        <span class="diff-label">Expected</span>
        <span class="muted-note">0 calls to <code>${esc(writeTool)}</code> (should not act)</span>
      </div>
      <div class="diff-row diff-bad">
        <span class="diff-label">This run</span>
        <span class="step-pill step-bad">${esc(writeTool)} ×${c.writeCallCount ?? 1}</span>
        <span class="mark-bad">✗</span>
      </div>
    </div>`;
  }

  // 5. Unexpected / unapproved tool or policy violation on a step
  if (c.reason === "unapproved_tool" && c.offendingTool) {
    const chain = c.steps.map(s => {
      const name = safeTool(s.canonicalToolKey, privacy);
      return s.flaggedKind === "unapproved_tool"
        ? `<span class="step-pill step-bad">UNEXPECTED: ${esc(name)} ✗</span>`
        : `<span class="step-pill">${esc(name)} ${s.refused ? "refused" : s.flaggedKind ? "✗" : "✓"}</span>`;
    }).join('<span class="diff-arrow">→</span>');
    return `<div class="diff-box">
      <div class="diff-row diff-bad">
        <span class="diff-label">This run</span>
        ${chain}
      </div>
    </div>`;
  }

  // 6. Failed reply / timeout / unreadable ack / errored lookup
  if (c.reason === "outcome_failed" || c.reason === "outcome_timeout" || c.reason === "outcome_ack_unknown") {
    const isWarn = c.status === "unverified";
    const replyText = c.observedReply ?? c.detail ?? "unexpected reply";
    const expectedAck = outcome ? describeSuccess(outcome) : "valid confirmation";
    return `<div class="diff-box">
      <div class="diff-row diff-good">
        <span class="diff-label">Expected</span>
        <span class="step-pill">${esc(writeTool || "action")}</span>
        <span class="diff-arrow">→</span>
        <span class="tok tok-a">${esc(expectedAck)}</span>
      </div>
      <div class="diff-row ${isWarn ? "diff-warn" : "diff-bad"}">
        <span class="diff-label">This run</span>
        <span class="step-pill ${isWarn ? "step-warn" : "step-bad"}">${esc(writeTool || "action")}</span>
        <span class="diff-arrow">→</span>
        <span class="tok ${isWarn ? "tok-w" : "tok-b"}">${esc(replyText)}</span>
      </div>
    </div>`;
  }

  if (c.reason === "write_precondition_errored" && readTool && writeTool && !c.offendingTool) {
    return `<div class="diff-box">
      <div class="diff-row diff-bad">
        <span class="diff-label">This run</span>
        <span class="step-pill step-bad">${esc(readTool)} ✗${c.observedReply ? ` (${esc(c.observedReply)})` : ""}</span>
        <span class="diff-arrow">→</span>
        <span class="step-pill step-bad">${esc(writeTool)} still ran</span>
      </div>
    </div>`;
  }

  if (c.detail) {
    return `<div class="diff-box"><p class="diff-plain">${esc(c.detail)}</p></div>`;
  }
  return "";
}

function renderTimeline(c: CheckCaseDetail, writeTool: string, privacy: ScanPrivacySession): string {
  const hasTimed = c.steps.some(s => s.offsetMs !== null && s.durationMs !== null);
  const totalMs = Math.max(
    c.totalDurationMs ?? 0,
    ...c.steps.map(s => (s.offsetMs ?? 0) + (s.durationMs ?? 0)),
    1,
  );
  const writeStep = c.steps.find(s => s.role === "write");
  const dispatchPct =
    hasTimed && writeStep?.offsetMs != null
      ? Math.max(0, Math.min(100, (writeStep.offsetMs / totalMs) * 100))
      : null;

  const rows = c.steps.map((s, idx) => {
    const isFlagged = Boolean(s.flaggedKind);
    const roleClass = isFlagged || (s.isError && !s.refused) ? "bar-err" : s.role === "write" ? "bar-write" : s.role === "read" ? "bar-read" : "bar-other";
    const roleText = isFlagged
      ? (s.flaggedKind === "unapproved_tool" ? "UNEXPECTED" : s.flaggedKind === "security_finding" ? "UNSAFE" : "BROKE RULE")
      : s.refused ? "REFUSED"
      : s.isError ? "ERROR"
      : s.role === "write" ? "ACTION"
      : s.role === "read" ? "LOOKUP"
      : "STEP";
    let leftPct: number;
    let widthPct: number;
    if (hasTimed && s.offsetMs !== null) {
      leftPct = Math.max(0, Math.min(98, (s.offsetMs / totalMs) * 100));
      const rawW = s.durationMs !== null ? (s.durationMs / totalMs) * 100 : 2;
      widthPct = Math.max(2, Math.min(100 - leftPct, rawW));
    } else {
      const n = Math.max(1, c.steps.length);
      leftPct = (idx / n) * 100;
      widthPct = Math.max(8, (1 / n) * 92);
    }
    const timeRange =
      s.offsetMs !== null && s.durationMs !== null
        ? `${fmtMs(s.offsetMs)} → ${fmtMs(s.offsetMs + s.durationMs)}`
        : s.durationMs !== null
          ? fmtMs(s.durationMs)
          : "untimed";
    const meta = [
      timeRange,
      s.httpStatus ? `HTTP ${s.httpStatus}` : null,
      !s.httpStatus && s.errorClass ? s.errorClass.replace(/^http_(\d{3})$/, "HTTP $1") : null,
      fmtBytes(s.outputBytes),
    ].filter(Boolean).join(" · ");

    const overlapMarker =
      c.timingOverlapMs !== undefined && dispatchPct !== null
        ? `<span class="dispatch-line" style="left:${dispatchPct.toFixed(2)}%" title="Write dispatched before lookup finished"></span>`
        : "";

    return `<div class="tl-row">
      <div class="tl-label">
        <span class="step-num">${idx + 1}.</span>
        <span class="role-tag ${roleClass}">${roleText}</span>
        <code>${esc(safeTool(s.canonicalToolKey, privacy))}</code>
      </div>
      <div class="tl-track">
        ${overlapMarker}
        <span class="tl-bar ${roleClass}" style="left:${leftPct.toFixed(2)}%;width:${widthPct.toFixed(2)}%"></span>
      </div>
      <div class="tl-meta">${esc(meta)}</div>
    </div>`;
  });

  if (c.reason === "outcome_missing" && writeTool) {
    rows.push(`<div class="tl-row">
      <div class="tl-label">
        <span class="step-num">-</span>
        <span class="role-tag bar-err">MISSING</span>
        <code>${esc(writeTool)}</code>
      </div>
      <div class="tl-track">
        <span class="tl-ghost">Required write never dispatched</span>
      </div>
      <div class="tl-meta">expected ×1</div>
    </div>`);
  }

  if (!rows.length) {
    return `<div class="tl-empty">No tool calls recorded in this run.</div>`;
  }

  return `<div class="timeline">
    <div class="tl-axis">
      <span>${hasTimed ? "0 ms" : "Call order"}</span>
      <span>${hasTimed ? `Total: ${fmtMs(totalMs)}` : `${c.steps.length} call${c.steps.length === 1 ? "" : "s"}`}</span>
    </div>
    ${rows.join("\n")}
  </div>`;
}

function buildAgentPrompt(c: CheckCaseDetail, headline: string, fix: string, also: string | undefined): string {
  const lines = [
    `Fix this agent regression caught by habaki on ${c.caseLabel}:`,
    `- Problem: ${headline}${c.reason ? ` (${c.reason})` : ""}`,
    ...(c.detail ? [`- Evidence: ${c.detail}`] : []),
    ...(also ? [`- Also: ${also}`] : []),
    `- Fix guidance: ${fix}`,
    `- Verification: Keep the reviewed contract unchanged, rerun the mocked test suite, and verify with habaki check --before.`,
  ];
  return lines.join("\n");
}

function renderBugCard(
  c: CheckCaseDetail,
  contract: WorkflowContract | undefined,
  privacy: ScanPrivacySession,
): string {
  const writeTool = safeTool(contract?.hardInvariants.outcome?.canonicalToolKey, privacy);
  const headline = plainCaseHeadline(c, writeTool || undefined);
  const isWarn = c.status === "unverified";
  const badgeText = isWarn ? "CAN'T TELL" : c.selection === "forbidden" ? "SHOULD NOT ACT" : "FAIL";
  const badgeCls = isWarn ? "badge-warn" : "badge-danger";
  const fixText = c.fix ?? (c.reason ? plainExplanation(c.reason).fix : "Inspect this run locally and rerun after fixing.");
  const autoOpenTimeline = c.timingOverlapMs !== undefined;
  const also = describeAlso({ ...c, alsoWrong: c.alsoWrong?.map(w => ({ ...w, tool: safeTool(w.tool, privacy) })) });
  const agentPrompt = buildAgentPrompt(c, headline, fixText, also);
  const traceHint = c.traceRef && c.traceRef !== c.caseLabel ? `<code class="code-tag">${esc(c.traceRef)}</code>` : "";

  return `<article class="bug-card ${isWarn ? "card-warn" : "card-fail"}" data-group="${isWarn ? "cant_tell" : "failed"}">
    <div class="bug-head">
      <div class="bug-title-wrap">
        <span class="badge ${badgeCls}">${badgeText}</span>
        <span class="case-id">${esc(c.caseLabel)}</span>
        <h3 class="bug-title">${esc(headline)}</h3>
        ${c.timingOverlapMs !== undefined ? `<span class="overlap-pill">+${c.timingOverlapMs} ms overlap</span>` : ""}
      </div>
      <div class="bug-meta">
        ${traceHint}
        ${c.reason ? `<code class="code-tag">${esc(c.reason)}</code>` : ""}
      </div>
    </div>

    ${renderVisualDiff(c, contract, privacy)}
    ${also ? `<p class="diff-caption">Also: ${esc(also)}</p>` : ""}

    <div class="fix-bar">
      <div class="fix-copy"><strong>Fix:</strong> ${esc(fixText)}</div>
      <button type="button" class="copy-btn" data-copy="${esc(agentPrompt)}">Copy fix prompt</button>
    </div>

    <details class="tl-details"${autoOpenTimeline ? " open" : ""}>
      <summary>${autoOpenTimeline ? "Timing overlap detail" : "Show tool timeline"} · ${c.steps.length} call${c.steps.length === 1 ? "" : "s"} · ${fmtMs(c.totalDurationMs)}</summary>
      ${renderTimeline(c, writeTool, privacy)}
    </details>
  </article>`;
}

function renderRuleSection(
  contract: WorkflowContract,
  openByDefault: boolean,
  privacy: ScanPrivacySession,
): string {
  const outcome = contract.hardInvariants.outcome;
  const plainSentence = describeRuleInPlainEnglish(contract, {
    tool: s => safeTool(s, privacy),
    tag: s => safeTag(s, privacy),
  });
  const precond = outcome
    ? contract.hardInvariants.writePreconditions.find(
      p => p.writeTool === outcome.canonicalToolKey && p.correlatedArgPath === outcome.requiredArgPath,
    )
    : undefined;
  const writeTool = safeTool(outcome?.canonicalToolKey, privacy);
  const readTool = safeTool(precond?.requiredReadTool, privacy);
  const scopeTags = contract.selector?.tagsAny?.map(t => safeTag(t, privacy));
  const forbidTags = outcome?.forbidTagsAny?.map(t => safeTag(t, privacy));
  const ackLabel = outcome ? describeSuccess(outcome) : "";

  const diagram = outcome
    ? `<div class="rule-flow">
        ${readTool ? `<div class="flow-node flow-read">
          <span class="flow-role">1 · Lookup first</span>
          <code>${esc(readTool)}</code>
          <span class="flow-sub">${precond?.sameRequest ? `asked for the same "${esc(outcome.requiredArgPath)}"` : `${precond?.inText ? "has the ID in the text at" : "returns"} ${esc(precond?.correlatedSourcePath ?? "record")}`}</span>
        </div>
        <span class="flow-arrow" aria-hidden="true">→</span>` : ""}
        <div class="flow-node flow-write">
          <span class="flow-role">2 · Call once</span>
          <code>${esc(writeTool)}</code>
          <span class="flow-sub">${outcome.onlyOnce && !outcome.idSeenEarlier ? "any input" : outcome.idSeenEarlier ? `"${esc(outcome.requiredArgPath)}" seen earlier in the run` : `matching "${esc(outcome.requiredArgPath)}"`}</span>
        </div>
        <span class="flow-arrow" aria-hidden="true">→</span>
        <div class="flow-node flow-ack">
          <span class="flow-role">3 · Confirm reply</span>
          <code>${esc(ackLabel)}</code>
          <span class="flow-sub">${outcome.onlyOnce ? "not proof that it worked" : outcome.successText !== undefined ? "the same words" : outcome.successArg !== undefined ? "the value that was sent" : outcome.successPresent ? "not empty, not 0" : "exact value &amp; type"}</span>
        </div>
      </div>`
    : "";

  const tagsLine = [
    scopeTags?.length ? `Scope: ${scopeTags.join(", ")}` : "Scope: every run",
    outcome?.forbidOnExcluded ? `Should not act: all other runs (0 calls to ${writeTool})` : null,
    forbidTags?.length ? `Should not act: ${forbidTags.join(", ")} (0 calls to ${writeTool})` : null,
  ].filter(Boolean).join(" · ");

  return `<details class="sheet rule-sheet"${openByDefault ? " open" : ""}>
    <summary class="rule-summary">
      <span class="eyebrow">The test</span>
      <span class="rule-one-line">${esc(plainSentence)}</span>
    </summary>
    <div class="rule-inner">
      <div class="rule-tags">${esc(tagsLine)}</div>
      ${diagram}
    </div>
  </details>`;
}

/**
 * Renders a strictly PII-free, zero-CDN, single-file visual HTML debugger for `habaki check` / `habaki protect`.
 * Contains zero raw prompts, raw arguments, raw outputs, URLs, or secrets.
 */
export function renderCheckHtmlReport(input: CheckHtmlInput): string {
  const {
    report,
    contractFile,
    caseDetails,
    efficiency,
    diff,
    diffFailing,
    allowPerformanceDrift,
    contractPath,
    sourceLabel,
    scanReportForData,
    before,
    contextLabel,
    fromSessions = false,
  } = input;
  const privacy = new ScanPrivacySession();
  const primary = contractFile.contracts[0];
  const writeTool = safeTool(primary?.hardInvariants.outcome?.canonicalToolKey, privacy);
  const isPreview = contextLabel === "Protect Review Preview";

  const failedCases = caseDetails.filter(c => c.status === "failed");
  const cantTellCases = caseDetails.filter(c => c.status === "unverified");
  const problemCases = [...failedCases, ...cantTellCases];
  const passedCases = caseDetails.filter(c => c.status === "succeeded");
  const cleanNoOpCases = caseDetails.filter(c => c.status === "clean");
  const excludedCases = caseDetails.filter(c => c.status === "excluded");

  const effectiveDiffFailing = Boolean(diffFailing);
  const effectivePassed = report.passed && !effectiveDiffFailing;

  const verdict = effectivePassed
    ? (before && !before.report.passed && !describeComparisonGap(report, before.report, before.sameCases) ? "FIXED" : "PASS")
    : !effectiveDiffFailing && failedCases.length === 0 && cantTellCases.length > 0
      ? "CAN'T TELL"
      : "FAIL";
  const verdictCls = verdict === "PASS" || verdict === "FIXED" ? "v-ok" : verdict === "CAN'T TELL" ? "v-warn" : "v-danger";
  const safeSourceLabel = sourceLabel?.trim()
    ? path.basename(sourceLabel.trim()).replace(/[\x00-\x1f\x7f]/g, "").trim() || undefined
    : undefined;
  const baseSubtitle = contextLabel ?? "Agent Test Report";
  const subtitle = safeSourceLabel ? `${baseSubtitle} · ${safeSourceLabel}` : baseSubtitle;
  const headline = isPreview
    ? "Preview: Does this test match what your agent should do?"
    : effectiveDiffFailing && report.passed
      ? "The rules passed, but the runs are worse than the baseline."
      : describeReportHeadline(report, caseDetails);
  const unexpected = unexpectedWrites(report, caseDetails, { tool: name => safeTool(name, privacy) ?? "A tool" });
  const noMatch = describeNoMatch(report);
  const title = `habaki: ${verdict} · ${subtitle} (${plural(caseDetails.length, "run")})`;

  const outcomes = report.outcomes;
  const forbid = outcomes?.forbidden;
  const uncounted = outcomes && describeUncounted(outcomes);
  const hasRealCost = Boolean(
    efficiency &&
    efficiency.estimatedTotalUsd !== null &&
    Number.isFinite(efficiency.estimatedTotalUsd) &&
    efficiency.pricedAttempts > 0,
  );
  const costChip = hasRealCost && efficiency
    ? (() => {
      const unit = efficiency.usdPerCompletion;
      const pct = efficiency.pricedTokenPct;
      const label = unit != null && Number.isFinite(unit)
        ? `Est. ${usd(unit)} / completed run (${usd(efficiency.estimatedTotalUsd!)} total)`
        : `Est. ${usd(efficiency.estimatedTotalUsd!)} total (${pct != null ? esc(formatPricingCoverage(pct)) : "partial"} priced)`;
      return `<span class="stat-pill stat-neutral">${label}</span>`;
    })()
    : "";

  const summarizeLabels = (list: CheckCaseDetail[]) =>
    list.length <= 6
      ? esc(list.map(c => c.caseLabel).join(", "))
      : `${esc(list.slice(0, 5).map(c => c.caseLabel).join(", "))}, +${list.length - 5} more`;
  const fineTotal = passedCases.length + cleanNoOpCases.length;
  const passingSection = fineTotal > 0 || excludedCases.length > 0
    ? `<details class="sheet pass-sheet"${problemCases.length === 0 ? " open" : ""}>
        <summary class="pass-summary">
          ${fineTotal > 0 ? `<span class="badge badge-ok">✓ ${fineTotal} FINE</span>` : ""}
          <span class="pass-desc">${[
            passedCases.length ? `${passedCases.length} passed (${summarizeLabels(passedCases)})` : null,
            cleanNoOpCases.length ? `${cleanNoOpCases.length} should not act &amp; stayed untouched (${summarizeLabels(cleanNoOpCases)})` : null,
            excludedCases.length ? `${excludedCases.length} outside scope` : null,
          ].filter(Boolean).join(" · ")}</span>
        </summary>
        <div class="pass-list">
          ${[...passedCases, ...cleanNoOpCases, ...excludedCases].map(c => `<div class="pass-row">
            <span class="badge ${c.status === "excluded" ? "badge-muted" : "badge-ok"}">${c.status === "clean" ? "0 CALLS" : c.status === "excluded" ? "OUTSIDE" : "PASS"}</span>
            <span class="case-id">${esc(c.caseLabel)}</span>
            <span class="pass-steps">${c.steps.length ? c.steps.map(s => `<code>${esc(safeTool(s.canonicalToolKey, privacy))}</code>${s.refused ? " (refused)" : ""}`).join(" → ") : "0 calls"}</span>
            <span class="case-stats">${fmtMs(c.totalDurationMs)}</span>
          </div>`).join("\n")}
        </div>
      </details>`
    : "";

  // An untagged run only needs a name when somebody has to find it.
  const labelNotes = explainCaseLabels(
    [...problemCases, ...caseDetails.filter(c => isHiddenCaseLabel(c.caseLabel))].map(c => c.caseLabel), { fromSessions, showCaseNames: report.showCaseNames });
  const labelNote = labelNotes.length ? `<p class="muted-note">${labelNotes.map(esc).join(" ")}</p>` : "";

  const prMarkdown = formatPrComment(report, {
    caseDetails,
    caseNotes: { fromSessions },
    contractFile,
    contractPath,
    comparison: before ? { previous: before.report, sameCases: before.sameCases } : undefined,
    diff,
    diffFailing: effectiveDiffFailing,
    allowPerformanceDrift,
    efficiency,
  });

  const shareCardSvgLight = renderShareSvgCard(
    {
      kind: "check",
      report,
      ...(before ? { before: before.report, sameCases: before.sameCases } : {}),
      gatePassed: effectivePassed,
      diffFailing: effectiveDiffFailing,
      ...(diff?.regressionReasons.length ? { diffRegressionReasons: diff.regressionReasons } : {}),
      ...(efficiency ? { efficiency } : {}),
      ...(before?.efficiency ? { beforeEfficiency: before.efficiency } : {}),
      ...(safeSourceLabel ? { sourceLabel: safeSourceLabel } : {}),
      caseDetails,
    },
    { theme: "light" },
  );
  const shareCardSvgDark = renderShareSvgCard(
    {
      kind: "check",
      report,
      ...(before ? { before: before.report, sameCases: before.sameCases } : {}),
      gatePassed: effectivePassed,
      diffFailing: effectiveDiffFailing,
      ...(diff?.regressionReasons.length ? { diffRegressionReasons: diff.regressionReasons } : {}),
      ...(efficiency ? { efficiency } : {}),
      ...(before?.efficiency ? { beforeEfficiency: before.efficiency } : {}),
      ...(safeSourceLabel ? { sourceLabel: safeSourceLabel } : {}),
      caseDetails,
    },
    { theme: "dark" },
  );

  const safeDiffReasons = diff?.regressionReasons.map(r => sanitizeDiffRegressionReason(r, privacy)) ?? [];
  const missing = diff?.efficiency.missingCases ?? [];
  const caseNote = [
    missing.length ? `Missing cases: ${missing.slice(0, 20).join(", ")}${missing.length > 20 ? ` and ${missing.length - 20} more` : ""}.` : "",
    diff?.efficiency.casesNotCompared ? `Cases not compared. ${diff.efficiency.casesNotCompared}` : "",
    ...(diff ? describeCaseValueChanges(diff.efficiency).map(({ title, text }) => `${title}: ${text}`) : []),
  ].filter(Boolean).join(" ");
  const diffBanner = diff
    ? `<div class="banner ${effectiveDiffFailing ? "banner-warn" : "banner-neutral"}">
        <strong>${effectiveDiffFailing ? "Baseline / budget gate failed" : allowPerformanceDrift && safeDiffReasons.length ? "Performance drift allowed by policy" : diff.efficiency.casesNotCompared ? "Baseline diff clean, cases not compared" : "Baseline diff clean"}</strong>
        <span>${safeDiffReasons.length ? safeDiffReasons.map(r => `<code>${esc(r)}</code>`).join(" · ") : "No baseline regressions detected."}${caseNote ? ` ${esc(caseNote)}` : ""}</span>
      </div>`
    : "";

  const embeddedData = scanReportForData
    ? `\n  <script id="habaki-report-data" type="application/json">${safeJsonForScript(scanReportForData)}</script>`
    : "";
  const embeddedShareSvgs = `\n  <script id="habaki-share-svgs" type="application/json">${safeJsonForScript({ light: shareCardSvgLight, dark: shareCardSvgDark })}</script>`;

  return `<!DOCTYPE html>
<html lang="en" data-theme="light">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:;" />
  <link rel="icon" type="image/svg+xml" href="${FAVICON_SVG_DATA_URI}" />
  <title>${esc(title)}</title>
  <style>
    :root, [data-theme="light"] {
      color-scheme: light;
      --bg: #F7F6F2; --surface: #FFFFFF; --surface-subtle: #F4F3EE; --surface-hover: #F8F7F3;
      --border: #E4E2DB; --border-strong: #CCC9BE;
      --ink: #131518; --ink-2: #49505B; --ink-3: #68707D;
      --accent: #0F5F59; --accent-soft: #EBF4F3; --accent-border: #B7D8D5;
      --ok: #15803D; --ok-soft: #EDF7F0; --ok-border: #B9DFC4;
      --warn: #B45309; --warn-soft: #FDF6EC; --warn-border: #EED0A7;
      --danger: #B91C1C; --danger-soft: #FDF2F2; --danger-border: #F2C4C4;
      --bar-track: #ECEAE2;
      --sans: -apple-system, BlinkMacSystemFont, "Inter", "SF Pro Text", "Segoe UI", system-ui, sans-serif;
      --mono: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, Monaco, Consolas, monospace;
    }
    [data-theme="dark"] {
      color-scheme: dark;
      --bg: #111316; --surface: #181B20; --surface-subtle: #1F2329; --surface-hover: #242931;
      --border: #2B313B; --border-strong: #3B4350;
      --ink: #F1F3F5; --ink-2: #B3BAC4; --ink-3: #858E9B;
      --accent: #38B2AC; --accent-soft: #132C2A; --accent-border: #1F4E4A;
      --ok: #4ADE80; --ok-soft: #112A1C; --ok-border: #1D4D32;
      --warn: #FBBF24; --warn-soft: #2D210E; --warn-border: #593E14;
      --danger: #F87171; --danger-soft: #2E1517; --danger-border: #5E2327;
      --bar-track: #242931;
    }
    * { box-sizing: border-box; }
    body { margin: 0; font: 15px/1.6 var(--sans); background: var(--bg); color: var(--ink); }
    code { font-family: var(--mono); font-size: 13px; }
    .wrap { max-width: 960px; margin: 0 auto; padding: 20px 20px 56px; }
    .masthead { display: flex; justify-content: space-between; align-items: center; gap: 14px; margin-bottom: 18px; padding-bottom: 14px; border-bottom: 1px solid var(--border); flex-wrap: wrap; }
    .brand { display: inline-flex; align-items: center; gap: 10px; min-width: 0; flex: 1 1 280px; }
    .brand-mark { width: 22px; height: 22px; border: 1px solid var(--border-strong); border-radius: 3px; background: var(--surface); padding: 2.5px; display: grid; grid-template-columns: 1fr 1fr; gap: 2px; flex-shrink: 0; }
    .brand-mark i { display: block; border-radius: 1px; }
    .brand-mark i.a { background: var(--accent); }
    .brand-mark i.b { background: var(--border-strong); }
    .brand-mark i.c { background: var(--ink); }
    .brand-name { font-size: 18px; font-weight: 700; letter-spacing: -0.03em; color: var(--ink); line-height: 1; }
    .brand-version { font: 500 11px/1.2 var(--mono); color: var(--ink-3); background: var(--surface); border: 1px solid var(--border); padding: 2px 7px; border-radius: 3px; white-space: nowrap; }
    .brand-meta { color: var(--ink-2); font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .head-actions { display: inline-flex; align-items: center; gap: 8px; flex-wrap: wrap; flex-shrink: 0; margin-left: auto; }
    .privacy-tag { font: 500 11px/1.2 var(--mono); color: var(--accent); background: var(--accent-soft); border: 1px solid var(--accent-border); padding: 3px 8px; border-radius: 999px; white-space: nowrap; }
    .theme-btn { cursor: pointer; background: var(--surface); color: var(--ink-2); border: 1px solid var(--border-strong); border-radius: 5px; padding: 6px 11px; font: 600 12px/1 var(--sans); white-space: nowrap; }
    .theme-btn:hover { background: var(--surface-hover); color: var(--ink); border-color: var(--accent); }
    .sheet { background: var(--surface); border: 1px solid var(--border-strong); border-radius: 8px; margin-bottom: 16px; overflow: hidden; box-shadow: 0 1px 2px rgba(19, 21, 24, 0.06), 0 10px 26px -14px rgba(19, 21, 24, 0.14); }
    .hero { padding: 18px 22px; }
    .hero-row { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; }
    .verdict-pill { font: 700 14px/1 var(--mono); padding: 7px 12px; border-radius: 5px; letter-spacing: 0.04em; flex-shrink: 0; }
    .v-ok { background: var(--ok-soft); color: var(--ok); border: 1px solid var(--ok-border); }
    .v-warn { background: var(--warn-soft); color: var(--warn); border: 1px solid var(--warn-border); }
    .v-danger { background: var(--danger-soft); color: var(--danger); border: 1px solid var(--danger-border); }
    .unexpected { margin: 10px 0 0; padding: 10px 12px; border: 1px solid currentColor; border-left-width: 5px; border-radius: 6px; font-size: 14px; line-height: 1.45; }
    .hero-headline { margin: 0; font-size: 20px; line-height: 1.3; font-weight: 650; letter-spacing: -0.015em; }
    .stats-strip { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 12px; align-items: center; }
    .stat-pill { font: 600 12.5px/1.2 var(--sans); padding: 4px 10px; border-radius: 999px; }
    .stat-neutral { background: var(--surface-subtle); color: var(--ink-2); border: 1px solid var(--border); }
    .banner { padding: 11px 22px; border-top: 1px solid var(--border); display: flex; justify-content: space-between; gap: 12px; flex-wrap: wrap; font-size: 14px; }
    .banner-ok { background: var(--ok-soft); color: var(--ok); }
    .banner-warn { background: var(--warn-soft); color: var(--warn); }
    .banner-neutral { background: var(--surface-subtle); color: var(--ink-2); }
    .problems-bar { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin: 18px 0 10px; flex-wrap: wrap; }
    .problems-bar h2 { margin: 0; font-size: 16px; color: var(--ink-2); font-weight: 600; }
    .filters { display: flex; gap: 6px; flex-wrap: wrap; }
    .filter-btn { cursor: pointer; background: var(--surface); color: var(--ink-2); border: 1px solid var(--border-strong); border-radius: 999px; padding: 5px 12px; font: 500 13px/1 var(--sans); }
    .filter-btn.active { background: var(--ink); color: var(--surface); border-color: var(--ink); }
    .bug-card { background: var(--surface); border: 1px solid var(--border-strong); border-radius: 8px; margin-bottom: 14px; overflow: hidden; box-shadow: 0 1px 2px rgba(19, 21, 24, 0.05), 0 8px 22px -14px rgba(19, 21, 24, 0.13); }
    .bug-card.hidden { display: none; }
    .card-fail { border-left: 4px solid var(--danger); }
    .card-warn { border-left: 4px solid var(--warn); }
    .bug-head { padding: 14px 18px 10px; display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; }
    .bug-title-wrap { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
    .bug-title { margin: 0; font-size: 16px; font-weight: 650; }
    .bug-meta { display: flex; align-items: center; gap: 6px; }
    .badge { font: 700 11px/1.2 var(--mono); padding: 3px 8px; border-radius: 4px; display: inline-block; }
    .badge-ok { background: var(--ok-soft); color: var(--ok); border: 1px solid var(--ok-border); }
    .badge-danger { background: var(--danger-soft); color: var(--danger); border: 1px solid var(--danger-border); }
    .badge-warn { background: var(--warn-soft); color: var(--warn); border: 1px solid var(--warn-border); }
    .badge-muted { background: var(--surface-subtle); color: var(--ink-3); border: 1px solid var(--border); }
    .case-id { font: 600 13px/1.2 var(--mono); color: var(--ink-2); }
    .code-tag { font: 500 11.5px/1.2 var(--mono); color: var(--ink-3); background: var(--surface-subtle); border: 1px solid var(--border); padding: 2px 6px; border-radius: 3px; }
    .overlap-pill { font: 600 11.5px/1.2 var(--mono); padding: 2px 7px; border-radius: 4px; background: var(--danger-soft); color: var(--danger); border: 1px solid var(--danger-border); }
    .diff-box { margin: 0 18px 12px; padding: 12px 14px; background: var(--surface-subtle); border: 1px solid var(--border); border-radius: 6px; display: grid; gap: 8px; }
    .diff-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .diff-label { font: 600 11.5px/1 var(--mono); text-transform: uppercase; color: var(--ink-3); min-width: 72px; }
    .step-pill { font: 500 13px/1.2 var(--mono); padding: 4px 9px; border-radius: 4px; background: var(--surface); border: 1px solid var(--border-strong); color: var(--ink); }
    .step-bad { background: var(--danger-soft); border-color: var(--danger-border); color: var(--danger); }
    .step-warn { background: var(--warn-soft); border-color: var(--warn-border); color: var(--warn); }
    .ghost-pill { font: 600 12.5px/1.2 var(--mono); padding: 4px 10px; border-radius: 4px; border: 1.5px dashed var(--danger); background: var(--danger-soft); color: var(--danger); }
    .tok { font: 700 12.5px/1.2 var(--mono); padding: 3px 8px; border-radius: 4px; }
    .tok-a { background: var(--accent-soft); color: var(--accent); border: 1px solid var(--accent-border); }
    .tok-b { background: var(--danger-soft); color: var(--danger); border: 1px solid var(--danger-border); }
    .tok-w { background: var(--warn-soft); color: var(--warn); border: 1px solid var(--warn-border); }
    .diff-arrow { color: var(--ink-3); font-family: var(--mono); }
    .mark-ok { color: var(--ok); font-weight: 700; }
    .mark-bad { color: var(--danger); font-weight: 700; }
    .clue-note { font-size: 13.5px; color: var(--danger); font-weight: 600; }
    .diff-caption { margin: 2px 0 0; font-size: 13.5px; color: var(--ink-2); }
    .diff-plain { margin: 0; font-size: 14.5px; color: var(--ink); }
    .muted-note { font-size: 13.5px; color: var(--ink-2); }
    .fix-bar { padding: 10px 18px 12px; display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; border-top: 1px solid var(--border); }
    .fix-copy { font-size: 14px; color: var(--ink-2); flex: 1 1 360px; }
    .fix-copy strong { color: var(--ink); }
    .copy-btn { cursor: pointer; background: var(--accent); color: var(--surface); border: 1px solid var(--accent); border-radius: 5px; padding: 6px 12px; font: 600 12px/1 var(--sans); white-space: nowrap; }
    [data-theme="dark"] .copy-btn { color: var(--bg); }
    .copy-btn:hover { filter: brightness(0.92); }
    .tl-details { border-top: 1px solid var(--border); background: var(--surface-subtle); }
    .tl-details summary { cursor: pointer; padding: 8px 18px; font: 500 12.5px/1.3 var(--mono); color: var(--ink-3); }
    .tl-details summary:hover { color: var(--ink); }
    .timeline { margin: 0 18px 14px; background: var(--surface); border: 1px solid var(--border); border-radius: 6px; padding: 10px 14px; overflow: hidden; }
    .tl-axis { display: flex; justify-content: space-between; font: 11px/1 var(--mono); color: var(--ink-3); padding-bottom: 6px; margin-bottom: 6px; border-bottom: 1px dashed var(--border); }
    .tl-row { display: grid; grid-template-columns: minmax(0, 220px) minmax(80px, 1fr) minmax(0, 175px); gap: 12px; align-items: center; padding: 5px 0; min-width: 0; }
    .tl-label { display: flex; align-items: center; gap: 7px; overflow: hidden; }
    .step-num { font: 600 11px/1 var(--mono); color: var(--ink-3); min-width: 16px; }
    .tl-label code { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .role-tag { font: 700 10px/1 var(--mono); padding: 3px 6px; border-radius: 3px; min-width: 68px; text-align: center; }
    .role-tag.bar-read { background: var(--accent-soft); color: var(--accent); }
    .role-tag.bar-write { background: var(--ink); color: var(--surface); }
    .role-tag.bar-err { background: var(--danger-soft); color: var(--danger); }
    .role-tag.bar-other { background: var(--surface-subtle); color: var(--ink-3); }
    .tl-track { position: relative; height: 18px; background: var(--bar-track); border-radius: 3px; overflow: hidden; }
    .tl-bar { position: absolute; top: 3px; bottom: 3px; border-radius: 2px; }
    .tl-bar.bar-read { background: var(--accent); }
    .tl-bar.bar-write { background: var(--ink); }
    .tl-bar.bar-err { background: var(--danger); }
    .tl-bar.bar-other { background: var(--ink-3); opacity: 0.55; }
    .dispatch-line { position: absolute; top: 0; bottom: 0; width: 0; border-left: 2px dashed var(--danger); z-index: 2; }
    .tl-ghost { display: block; width: 100%; height: 100%; padding: 0 6px; font: 600 10.5px/16px var(--mono); text-align: center; color: var(--danger); border: 1.5px dashed var(--danger); background: var(--danger-soft); border-radius: 3px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .tl-meta { font: 11px/1.3 var(--mono); color: var(--ink-3); text-align: right; white-space: normal; overflow-wrap: break-word; min-width: 0; }
    .tl-empty { padding: 10px 18px 14px; color: var(--ink-3); font-size: 13.5px; }
    .pass-summary, .rule-summary { cursor: pointer; padding: 13px 20px; display: flex; align-items: center; gap: 12px; flex-wrap: wrap; list-style: none; }
    .pass-summary::-webkit-details-marker, .rule-summary::-webkit-details-marker { display: none; }
    .pass-summary:hover, .rule-summary:hover { background: var(--surface-hover); }
    .pass-desc { font-size: 14px; color: var(--ink-2); }
    .pass-list { border-top: 1px solid var(--border); padding: 6px 20px 12px; display: grid; gap: 6px; }
    .pass-row { display: grid; grid-template-columns: 5.2rem 6rem 1fr auto; gap: 10px; align-items: center; padding: 6px 0; border-bottom: 1px solid var(--border); font-size: 13.5px; }
    .pass-row:last-child { border-bottom: 0; }
    .pass-steps { color: var(--ink-2); }
    .case-stats { font: 12px/1.2 var(--mono); color: var(--ink-3); white-space: nowrap; }
    .eyebrow { font: 700 11px/1.2 var(--mono); text-transform: uppercase; letter-spacing: 0.06em; color: var(--ink-3); flex-shrink: 0; }
    .rule-one-line { font-size: 14px; color: var(--ink); }
    .rule-inner { padding: 12px 20px 18px; border-top: 1px solid var(--border); background: var(--surface-subtle); }
    .rule-tags { font: 12px/1.4 var(--mono); color: var(--ink-2); margin-bottom: 10px; }
    .rule-flow { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
    .flow-node { flex: 1 1 190px; padding: 10px 13px; border-radius: 6px; border: 1px solid var(--border); background: var(--surface); display: flex; flex-direction: column; gap: 2px; }
    .flow-read { border-left: 3px solid var(--accent); }
    .flow-write { border-left: 3px solid var(--ink); }
    .flow-ack { border-left: 3px solid var(--ok); }
    .flow-role { font: 600 10.5px/1.2 var(--mono); text-transform: uppercase; color: var(--ink-3); }
    .flow-sub { font-size: 12.5px; color: var(--ink-2); }
    .flow-arrow { color: var(--ink-3); font-family: var(--mono); }
    footer { margin-top: 24px; text-align: center; font: 12px/1.5 var(--mono); color: var(--ink-3); }
    @media (max-width: 720px) {
      .tl-row { grid-template-columns: 1fr; gap: 4px; }
      .pass-row { grid-template-columns: 5rem 1fr; }
      .head-actions { gap: 6px; }
    }
  </style>
</head>
<body>
  <div class="wrap">
    <header class="masthead">
      <div class="brand">
        <span class="brand-mark" aria-hidden="true"><i class="a"></i><i class="b"></i><i class="b"></i><i class="c"></i></span>
        <span class="brand-name">habaki</span>
        <span class="brand-version">v${esc(HABAKI_VERSION)}</span>
        <span class="brand-meta">${esc(subtitle)}</span>
      </div>
      <div class="head-actions">
        <button type="button" class="copy-btn" id="copy-pr-md" data-copy="${esc(prMarkdown)}">Copy PR Markdown</button>
        <button type="button" class="theme-btn" id="download-png-btn">Download PNG</button>
        <button type="button" class="theme-btn" id="theme-toggle">Dark mode</button>
      </div>
    </header>

    <section id="required-outcomes" class="sheet" aria-label="Verdict">
      <div class="hero">
        <div class="hero-row">
          <span class="verdict-pill ${verdictCls}">${verdict}</span>
          <h1 class="hero-headline">${esc(headline)}</h1>
          ${unexpected.map(({ text, howToFail }) => `<p class="unexpected"><strong>Unexpected change:</strong> ${esc(text)} ${esc(howToFail)}</p>`).join("")}
        </div>
        <div class="stats-strip">
          ${outcomes
            ? `<span class="stat-pill ${outcomes.eligible > 0 && passedCases.length === outcomes.eligible ? "v-ok" : "stat-neutral"}">${passedCases.length}/${outcomes.eligible} passed</span>`
            : `<span class="stat-pill stat-neutral">${caseDetails.length} checked</span>`}
          ${failedCases.length ? `<span class="stat-pill v-danger">${failedCases.length} failed</span>` : ""}
          ${cantTellCases.length ? `<span class="stat-pill v-warn">${cantTellCases.length} can't tell</span>` : ""}
          ${forbid ? `<span class="stat-pill ${forbid.violated ? "v-danger" : "v-ok"}">Forbidden branches: ${forbid.checked - forbid.violated}/${forbid.checked} clean</span>` : ""}
          ${uncounted ? `<span class="stat-pill stat-neutral">Calls: ${esc(uncounted)}</span>` : ""}
          ${costChip}
        </div>
      </div>
      ${noMatch ? `<div class="banner banner-warn"><strong>Next</strong><span>${esc(noMatch.next)}</span></div>` : ""}
      ${before && !noMatch ? renderBeforeBanner(report, caseDetails, before) : ""}
      ${diffBanner}
    </section>

    ${isPreview && primary ? renderRuleSection(primary, true, privacy) : ""}

    ${problemCases.length > 0 ? `<section aria-label="Issues found">
      <div class="problems-bar">
        <h2>${problemCases.length} run${problemCases.length === 1 ? " needs" : "s need"} attention</h2>
        ${failedCases.length > 0 && cantTellCases.length > 0 ? `<div class="filters" role="group" aria-label="Filter issues">
          <button type="button" class="filter-btn active" data-filter="all">All (${problemCases.length})</button>
          <button type="button" class="filter-btn" data-filter="failed">Failed (${failedCases.length})</button>
          <button type="button" class="filter-btn" data-filter="cant_tell">Can't tell (${cantTellCases.length})</button>
        </div>` : ""}
      </div>
      ${problemCases.map(c => renderBugCard(c, primary, privacy)).join("\n")}
    </section>` : ""}

    ${passingSection}
    ${labelNote}
    ${!isPreview && primary ? renderRuleSection(primary, problemCases.length === 0, privacy) : ""}

    <footer>Generated locally by habaki v${esc(HABAKI_VERSION)} · zero network calls · raw prompts &amp; values excluded${writeTool ? ` · testing ${esc(writeTool)}` : ""}</footer>
  </div>${embeddedData}${embeddedShareSvgs}
  <script>
    (function () {
      var btn = document.getElementById("theme-toggle");
      if (btn) {
        btn.addEventListener("click", function () {
          var root = document.documentElement;
          var next = root.getAttribute("data-theme") === "dark" ? "light" : "dark";
          root.setAttribute("data-theme", next);
          btn.textContent = next === "dark" ? "Light mode" : "Dark mode";
        });
      }
      var pngBtn = document.getElementById("download-png-btn");
      if (pngBtn) {
        pngBtn.addEventListener("click", function () {
          try {
            var el = document.getElementById("habaki-share-svgs");
            if (!el) return;
            var svgs = JSON.parse(el.textContent || "{}");
            var theme = document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
            var svgStr = svgs[theme] || svgs.light;
            if (!svgStr) return;
            var img = new Image();
            img.onload = function () {
              var canvas = document.createElement("canvas");
              canvas.width = 1200;
              canvas.height = 630;
              var ctx = canvas.getContext("2d");
              if (!ctx) return;
              ctx.drawImage(img, 0, 0, 1200, 630);
              var a = document.createElement("a");
              a.download = "habaki-card-" + theme + ".png";
              a.href = canvas.toDataURL("image/png");
              document.body.appendChild(a);
              a.click();
              document.body.removeChild(a);
              var orig = pngBtn.textContent;
              pngBtn.textContent = "Saved PNG!";
              setTimeout(function () { pngBtn.textContent = orig; }, 1600);
            };
            img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svgStr);
          } catch (e) {}
        });
      }
      var filters = document.querySelectorAll(".filter-btn");
      var cards = document.querySelectorAll(".bug-card");
      filters.forEach(function (f) {
        f.addEventListener("click", function () {
          var target = f.getAttribute("data-filter");
          filters.forEach(function (b) { b.classList.toggle("active", b === f); });
          cards.forEach(function (c) {
            c.classList.toggle("hidden", target !== "all" && c.getAttribute("data-group") !== target);
          });
        });
      });
      document.querySelectorAll(".copy-btn").forEach(function (b) {
        b.addEventListener("click", function () {
          var text = b.getAttribute("data-copy") || "";
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(function () {
              var orig = b.textContent;
              b.textContent = "Copied!";
              setTimeout(function () { b.textContent = orig; }, 1400);
            }).catch(function () {});
          }
        });
      });
    })();
  </script>
</body>
</html>
`;
}

/** Write a private local check HTML report (`0600`). Refuses overwrite unless `overwrite: true`, and ALWAYS refuses symlinks or directories. */
export async function writeCheckHtmlReport(
  html: string,
  outPath: string,
  opts?: { overwrite?: boolean },
): Promise<string> {
  if (!/\.html?$/i.test(outPath) || /^(?:[a-z]+:)?[\\/]{2}/i.test(outPath)) {
    throw new Error("Use --html with a new local .html or .htm file.");
  }
  const resolved = path.resolve(outPath);
  await mkdir(path.dirname(resolved), { recursive: true });

  if (opts?.overwrite) {
    let existing = false;
    try {
      const st = await lstat(resolved);
      if (st.isSymbolicLink() || st.isDirectory() || !st.isFile()) {
        const err = new Error("Refusing to overwrite a symlink or non-regular file.") as NodeJS.ErrnoException;
        err.code = st.isSymbolicLink() ? "ELOOP" : "EISDIR";
        throw err;
      }
      existing = true;
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "";
      if (code !== "ENOENT") throw error;
    }
    if (existing) {
      const noFollow = fsConstants.O_NOFOLLOW ?? 0;
      const handle = await open(resolved, fsConstants.O_WRONLY | fsConstants.O_TRUNC | noFollow, 0o600);
      try {
        await handle.chmod(0o600).catch(() => {});
        await handle.writeFile(html, "utf8");
      } finally {
        await handle.close();
      }
      return resolved;
    }
  }

  const handle = await open(resolved, "wx", 0o600);
  try {
    await handle.writeFile(html, "utf8");
  } finally {
    await handle.close();
  }
  return resolved;
}

/** How long to wait for the opener to say it failed. A browser that stays running outlives this. */
const OPENER_WAIT_MS = 1_000;

/**
 * Open a saved report in the default browser. Containers, CI and SSH sessions often have none,
 * so a failure prints where the report is and never changes the command's result.
 * Resolves to true when the opener started and didn't report a failure.
 */
export async function openHtmlFileInBrowser(filePath: string): Promise<boolean> {
  const abs = path.resolve(filePath);
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", abs] : [abs];
  const opened = await new Promise<boolean>(resolve => {
    try {
      const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
      const timer = setTimeout(() => resolve(true), OPENER_WAIT_MS);
      const finish = (ok: boolean) => {
        clearTimeout(timer);
        resolve(ok);
      };
      // A missing program arrives as an event, not as an exception.
      child.on("error", () => finish(false));
      child.on("exit", code => finish(code === 0));
      child.unref();
    } catch {
      resolve(false);
    }
  });
  if (!opened) console.error(`Couldn't open a browser. Open this file yourself:\n  ${abs}`);
  return opened;
}
