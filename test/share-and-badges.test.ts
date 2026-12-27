import { mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SchemaAuditReport } from "../src/analyze/schema-audit.js";
import {
  badgeMarkdownSnippet,
  escapeXml,
  renderBadgeSvg,
  renderShareSvgCard,
  renderShareTerminalCard,
  SHARE_CARD_PALETTES,
  writeSafeTextFile,
  type ShareCardInput,
} from "../src/emit/share-card.js";
import { handleShare, SHARE_HELP } from "../src/emit/share-command.js";
import type { CheckCaseDetail, CheckReport } from "../src/ir/contract.js";
import type { EfficiencySummary, ScanReport } from "../src/ir/workflow.js";
import { HABAKI_VERSION } from "../src/version.js";

const tmpDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (tmpDirs.length > 0) {
    await rm(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "habaki-share-test-"));
  tmpDirs.push(dir);
  return dir;
}

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, "");
}

/** Verify SVG is structurally well-formed XML with zero external https:// URLs. */
function assertValidStandaloneSvg(svg: string, expectedViewBox?: string): void {
  expect(svg.startsWith("<svg ")).toBe(true);
  expect(svg.trimEnd().endsWith("</svg>")).toBe(true);
  expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"');
  expect(svg).not.toContain("https://");
  if (expectedViewBox) {
    expect(svg).toContain(`viewBox="${expectedViewBox}"`);
  }
  // Check there are no raw unescaped ampersands (only valid XML entities allowed)
  const rawAmp = svg.match(/&(?!amp;|lt;|gt;|quot;|#39;|#\d+;)/g);
  expect(rawAmp).toBeNull();
  // Check tag balance for container tags (<svg>, <g>, <clipPath>)
  const openG = (svg.match(/<g[\s>]/g) ?? []).length;
  const closeG = (svg.match(/<\/g>/g) ?? []).length;
  expect(openG).toBe(closeG);
  const openText = (svg.match(/<text[\s>]/g) ?? []).length;
  const closeText = (svg.match(/<\/text>/g) ?? []).length;
  expect(openText).toBe(closeText);
}

function assertCrispTerminalCard(card: string, expectAnsi = false): void {
  if (expectAnsi) {
    expect(card).toContain("\x1b[");
  } else {
    expect(card).not.toContain("\x1b[");
  }
  const plain = stripAnsi(card);
  const lines = plain.split("\n");
  expect(lines.length).toBeGreaterThanOrEqual(11);
  expect(lines.length).toBeLessThanOrEqual(21);
  const widths = lines.map((l) => l.length);
  const firstWidth = widths[0]!;
  expect(firstWidth).toBeLessThanOrEqual(76);
  for (const w of widths) {
    expect(w).toBe(firstWidth);
    expect(w).toBeLessThanOrEqual(76);
  }
  expect(plain).toContain("0 raw data leaked · offline");
  expect(plain).toContain(`habaki v${HABAKI_VERSION}`);
}

// ─── Fixtures ────────────────────────────────────────────────────────────────

function sampleCheckPass(): CheckReport {
  return {
    schemaVersion: 1,
    generatedAt: "2026-12-17T12:00:00.000Z",
    passed: true,
    strictWarnings: false,
    tracesChecked: 4,
    outcomes: {
      eligible: 4,
      succeeded: 4,
      failed: 0,
      unverified: 0,
      reasons: {},
      forbidden: { checked: 1, violated: 0 },
    },
    contractsEvaluated: [
      {
        contractId: "contract_c1",
        clusterId: "c1",
        tracesEvaluated: 4,
        passed: true,
        violationCount: 0,
        warningCount: 0,
      },
    ],
    violations: [],
    warnings: [],
  };
}

function sampleCheckFail(): CheckReport {
  return {
    schemaVersion: 1,
    generatedAt: "2026-12-17T11:00:00.000Z",
    passed: false,
    strictWarnings: false,
    tracesChecked: 4,
    outcomes: {
      eligible: 4,
      succeeded: 3,
      failed: 1,
      unverified: 0,
      reasons: { outcome_missing: 1 },
    },
    contractsEvaluated: [
      {
        contractId: "contract_c1",
        clusterId: "c1",
        tracesEvaluated: 4,
        passed: false,
        violationCount: 1,
        warningCount: 0,
      },
    ],
    violations: [
      {
        kind: "outcome_missing",
        contractId: "contract_c1",
        traceRef: "trace_01",
        canonicalToolKey: "slack_post",
        message: "Required write missing",
        metadata: { count: 1 },
      },
    ],
    warnings: [],
  };
}

function sampleCheckUnverified(): CheckReport {
  return {
    schemaVersion: 1,
    generatedAt: "2026-12-17T11:30:00.000Z",
    passed: false,
    strictWarnings: false,
    tracesChecked: 4,
    outcomes: {
      eligible: 4,
      succeeded: 3,
      failed: 0,
      unverified: 1,
      reasons: { outcome_timeout: 1 },
    },
    contractsEvaluated: [
      {
        contractId: "contract_c1",
        clusterId: "c1",
        tracesEvaluated: 4,
        passed: false,
        violationCount: 0,
        warningCount: 1,
      },
    ],
    violations: [],
    warnings: [
      {
        kind: "outcome_timeout",
        contractId: "contract_c1",
        traceRef: "trace_04",
        canonicalToolKey: "slack_post",
        message: "Timeout left outcome unverified",
        metadata: { blocking: true, count: 1 },
      },
    ],
  };
}

function sampleEfficiency(overrides: Partial<EfficiencySummary> = {}): EfficiencySummary {
  return {
    eligible: 4,
    succeeded: 4,
    failed: 0,
    unverified: 0,
    pricedAttempts: 4,
    pricedTokenPct: 100,
    unmeteredTurns: 0,
    estimatedTotalUsd: 0.048,
    usdPerCompletion: 0.012,
    labeledAttempts: 4,
    distinctCases: 4,
    caseCounts: [
      [1, 1],
      [2, 1],
      [3, 1],
      [4, 1],
    ],
    ...overrides,
  };
}

function sampleScanReport(overrides?: {
  sessions?: number;
  calls?: number;
  errors?: number;
  clipped?: number;
  spend?: number;
  cachePct?: number;
  cacheSavings?: number;
  speedupPct?: number;
}): ScanReport {
  const sessions = overrides?.sessions ?? 24;
  const calls = overrides?.calls ?? 312;
  const errors = overrides?.errors ?? 2;
  const clipped = overrides?.clipped ?? 0;
  const spend = overrides?.spend ?? 4.82;
  const cachePct = overrides?.cachePct ?? 61;
  const cacheSavings = overrides?.cacheSavings ?? 3.15;
  const speedupPct = overrides?.speedupPct ?? 95;

  return {
    schemaVersion: 1,
    generatedAt: "2026-12-17T12:00:00.000Z",
    source: "claude_code",
    summary: {
      tracesScanned: sessions,
      tracesClosed: sessions,
      tracesSkippedInFlight: 0,
      telemetryMode: "full_io",
      clustersFound: 2,
      unclusteredTraces: 4,
      quarantinedTraces: 0,
      truncationCount: clipped,
      cost: {
        totalInputTokens: 450_000,
        totalCachedInputTokens: Math.round(450_000 * (cachePct / 100)),
        totalOutputTokens: 32_000,
        cacheHitRatePct: cachePct,
        estimatedTotalUsd: spend,
        estimatedCacheSavingsUsd: cacheSavings,
        estimatedRetryWasteUsd: 0,
        estimatedSchemaOverheadUsd: 0.4,
        estimatedToolResultContextUsd: 0.5,
        pricedTraceCount: sessions,
        usdPerPricedSession: spend / sessions,
        unpricedModels: [],
        byModel: [
          {
            model: "claude-sonnet-4-5",
            traceCount: sessions,
            inputTokens: 450_000,
            cachedInputTokens: Math.round(450_000 * (cachePct / 100)),
            outputTokens: 32_000,
            estimatedUsd: spend,
            rateSource: "builtin_list_rate",
          },
        ],
      },
    },
    toolsObserved: [
      {
        canonicalToolKey: "Read",
        callCount: calls,
        errorCount: errors,
        totalBytes: 420_000,
        p50Bytes: 1200,
        p95Bytes: 4200,
        p50Ms: 120,
        p95Ms: 420,
        truncatedCalls: clipped,
        policy: { sideEffect: "read_only", verified: true },
        advisoryHints: [],
      },
    ],
    bloatHotspots: [],
    toolReliabilityHotspots:
      errors > 20
        ? [
            {
              canonicalToolKey: "Bash",
              callCount: calls,
              errorCount: errors,
              errorRatePct: Math.round((errors / calls) * 1000) / 10,
              p50Ms: 1500,
              p95Ms: 9000,
              reasons: ["high_error_rate"],
            },
          ]
        : [],
    clusters: [
      {
        clusterId: "cluster_1",
        clusterKind: "compilable_workflow",
        canonicalSkeleton: ["Read", "Grep"],
        agentScopeId: "root",
        traceCount: 10,
        nonQuarantinedCount: 10,
        quarantinedCount: 0,
        traceRefs: ["trace_01"],
        quarantinedTraceRefs: [],
        enforcedTier: "auto_compilable_read_only",
        tierReasons: ["all_slots_verified_read_only_and_100pct_deterministic"],
        workflow: [],
        slots: [],
        latency: {
          medianTraceMs: 12000,
          toolCriticalPathMs: 600,
          llmTurnOverheadMs: 11400,
          projectedToolCriticalPathMs: 600,
          projectedLatencyDropPct: speedupPct,
          projectionMode: "parallel_dag",
          spanTimedPct: 100,
        },
        retryWaste: { totalDroppedCalls: 0, totalWasteMs: 0, totalWasteBytes: 0 },
        repeatLoops: [],
        unfoldedNestedLoops: [],
        findings: [],
        constantPlaceholders: [],
      },
    ],
    empiricalSecurityFindings: [],
  };
}

function sampleSchemaAudit(overrides?: {
  grade?: SchemaAuditReport["grade"];
  score?: number;
  toolCount?: number;
  tokPerTurn?: number;
  annotated?: number;
  highFindings?: number;
}): SchemaAuditReport {
  const grade = overrides?.grade ?? "A";
  const score = overrides?.score ?? 96;
  const toolCount = overrides?.toolCount ?? 8;
  const tokPerTurn = overrides?.tokPerTurn ?? 420;
  const annotated = overrides?.annotated ?? toolCount;
  const highFindings = overrides?.highFindings ?? 0;

  return {
    schemaVersion: 1,
    generatedAt: "2026-12-17T12:00:00.000Z",
    source: "catalog",
    grade,
    score,
    referenceInputRatePer1M: 3.0,
    totals: {
      toolCount,
      totalBytes: tokPerTurn * 4,
      estimatedTokensPerTurn: tokPerTurn,
      tokensOver10Turns: tokPerTurn * 10,
      tokensOver30Turns: tokPerTurn * 30,
      tokensOver60Turns: tokPerTurn * 60,
      estUsdPer1kSessionsUncached: Number((((tokPerTurn * 30 * 1000) / 1_000_000) * 3.0).toFixed(2)),
      estUsdPer1kSessionsCached: Number((((tokPerTurn * 30 * 1000) / 1_000_000) * 0.3).toFixed(2)),
      annotatedCount: annotated,
      readOnlyHintCount: Math.max(0, annotated - 1),
      destructiveHintCount: annotated > 0 ? 1 : 0,
      missingAnnotationsCount: Math.max(0, toolCount - annotated),
      highRiskSurfaceCount: highFindings,
    },
    bloatHotspots: [
      {
        name: "read_issue",
        bytes: 400,
        sharePct: 24,
        estimatedTokens: 100,
        descriptionBytes: 120,
        paramCount: 2,
        maxNestingDepth: 1,
        hasAnnotations: annotated > 0,
        readOnlyHint: true,
        flags: [],
      },
    ],
    findings:
      highFindings > 0
        ? [
            {
              kind: "unbounded_shell_or_code_param",
              severity: "high",
              count: highFindings,
              affectedTools: ["run_script"],
              detail: "Unbounded command parameter detected",
            },
          ]
        : [],
    recommendations: ["Keep schemas lean and annotated."],
  };
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe("Share cards, 1200×630 social SVGs, and README badges", () => {
  it("renders check PASS, FIXED (with before delta & savings), FAIL (with paradox + failure classes), and UNVERIFIED", () => {
    // 1. PASS
    const passInput: ShareCardInput = { kind: "check", report: sampleCheckPass() };
    const passTerm = renderShareTerminalCard(passInput);
    assertCrispTerminalCard(passTerm, false);
    expect(passTerm).toContain("[ PASS ]");
    expect(passTerm).toContain("4/4");

    const passSvg = renderShareSvgCard(passInput, { theme: "light" });
    assertValidStandaloneSvg(passSvg, "0 0 1200 630");
    expect(passSvg).toContain(SHARE_CARD_PALETTES.light.bg);
    expect(passSvg).toContain(SHARE_CARD_PALETTES.light.surface);
    expect(passSvg).toContain(SHARE_CARD_PALETTES.light.ink);
    expect(passSvg).toContain(SHARE_CARD_PALETTES.light.accent);
    expect(passSvg).toContain(SHARE_CARD_PALETTES.light.ok);
    expect(passSvg).toContain(`Verified offline by habaki v${HABAKI_VERSION} · zero raw prompts or secrets`);

    const passBadge = renderBadgeSvg(passInput);
    assertValidStandaloneSvg(passBadge);
    expect(passBadge).toContain("Agent Contract");
    expect(passBadge).toContain("4/4 Verified");
    expect(passBadge).toContain("#146C34");

    // 2. FIXED with before -> after delta + cost/completion savings
    const fixedInput: ShareCardInput = {
      kind: "check",
      report: sampleCheckPass(),
      before: sampleCheckFail(),
      beforeEfficiency: sampleEfficiency({ succeeded: 3, failed: 1, estimatedTotalUsd: 0.0438, usdPerCompletion: 0.0146 }),
      efficiency: sampleEfficiency({ succeeded: 4, failed: 0, estimatedTotalUsd: 0.048, usdPerCompletion: 0.012 }),
    };
    const fixedTerm = renderShareTerminalCard(fixedInput, { color: true });
    assertCrispTerminalCard(fixedTerm, true);
    expect(stripAnsi(fixedTerm)).toContain("[ FIXED ]");
    expect(stripAnsi(fixedTerm)).toContain("3/4 → 4/4");
    expect(stripAnsi(fixedTerm)).toContain("UNIT SAVINGS");

    const fixedSvg = renderShareSvgCard(fixedInput, { theme: "dark" });
    assertValidStandaloneSvg(fixedSvg, "0 0 1200 630");
    expect(fixedSvg).toContain(SHARE_CARD_PALETTES.dark.bg);
    expect(fixedSvg).toContain(SHARE_CARD_PALETTES.dark.surface);
    expect(fixedSvg).toContain(SHARE_CARD_PALETTES.dark.ink);
    expect(fixedSvg).toContain(SHARE_CARD_PALETTES.dark.accent);
    expect(fixedSvg).toContain("FIXED");
    expect(fixedSvg).toContain("3/4 → 4/4");
    expect(fixedSvg).toContain("Skipped required call");

    // 3. FAIL with Cost-per-Verified-Completion PARADOX + multiple closed-set failure classes
    const caseDetails: CheckCaseDetail[] = [
      {
        traceIndex: 0,
        caseLabel: "case:t1",
        selection: "eligible",
        status: "failed",
        reason: "outcome_missing",
        totalDurationMs: 500,
        steps: [],
      },
      {
        traceIndex: 1,
        caseLabel: "case:t2",
        selection: "eligible",
        status: "failed",
        reason: "write_precondition_uncorrelated",
        idComparison: {
          readTool: "linear_get",
          readPath: "$.id",
          writeTool: "slack_post",
          argPath: "issue_id",
          lookupToken: "ID A",
          writeToken: "ID B",
          matchedCaseLabel: "case:t6",
        },
        totalDurationMs: 600,
        steps: [],
      },
      {
        traceIndex: 2,
        caseLabel: "case:t3",
        selection: "eligible",
        status: "failed",
        reason: "write_precondition_missing",
        timingOverlapMs: 1,
        totalDurationMs: 400,
        steps: [],
      },
      {
        traceIndex: 3,
        caseLabel: "case:t4",
        selection: "eligible",
        status: "unverified",
        reason: "outcome_timeout",
        totalDurationMs: 1200,
        steps: [],
      },
    ];
    const paradoxInput: ShareCardInput = {
      kind: "check",
      report: sampleCheckFail(),
      before: sampleCheckPass(),
      beforeEfficiency: sampleEfficiency({ succeeded: 4, failed: 0, estimatedTotalUsd: 0.048, usdPerCompletion: 0.012 }),
      efficiency: sampleEfficiency({ succeeded: 3, failed: 1, estimatedTotalUsd: 0.0438, usdPerCompletion: 0.0146 }),
      caseDetails,
    };
    const paradoxTerm = renderShareTerminalCard(paradoxInput);
    assertCrispTerminalCard(paradoxTerm);
    expect(paradoxTerm).toContain("[ FAIL ]");
    expect(paradoxTerm).toContain("COST PARADOX");
    expect(paradoxTerm).toContain("-8.8%");
    expect(paradoxTerm).toContain("+21.7%");

    const paradoxSvg = renderShareSvgCard(paradoxInput, { theme: "light" });
    assertValidStandaloneSvg(paradoxSvg, "0 0 1200 630");
    expect(paradoxSvg).toContain(SHARE_CARD_PALETTES.light.danger);
    expect(paradoxSvg).toContain("COST PARADOX");
    expect(paradoxSvg).toContain("Skipped required call");
    expect(paradoxSvg).toContain("Wrong ID from another run");
    expect(paradoxSvg).toContain("Timing overlap");
    expect(paradoxSvg).toContain("Write timeout");

    const failBadge = renderBadgeSvg(paradoxInput);
    assertValidStandaloneSvg(failBadge);
    expect(failBadge).toContain("FAIL · 3/4");
    expect(failBadge).toContain("#B41B1B");

    // 4. UNVERIFIED
    const unverifiedInput: ShareCardInput = { kind: "check", report: sampleCheckUnverified() };
    const unvTerm = renderShareTerminalCard(unverifiedInput);
    assertCrispTerminalCard(unvTerm);
    expect(unvTerm).toContain("[ UNVERIFIED ]");
    expect(unvTerm).toContain("Write timeout");

    const unvSvg = renderShareSvgCard(unverifiedInput, { theme: "light" });
    assertValidStandaloneSvg(unvSvg, "0 0 1200 630");
    expect(unvSvg).toContain(SHARE_CARD_PALETTES.light.warn);

    const unvBadge = renderBadgeSvg(unverifiedInput);
    assertValidStandaloneSvg(unvBadge);
    expect(unvBadge).toContain("UNVERIFIED");
    expect(unvBadge).toContain("#9A4406");
  });

  it("renders scan / coding-agent X-ray cards with and without before deltas", () => {
    const healthyInput: ShareCardInput = { kind: "scan", report: sampleScanReport() };
    const term = renderShareTerminalCard(healthyInput);
    assertCrispTerminalCard(term);
    expect(term).toContain("[ HEALTHY ]");
    expect(term).toContain("24 sessions");
    expect(term).toContain("312 tool calls");
    expect(term).toContain("61% cache");
    expect(term).toContain("-95%");

    const svg = renderShareSvgCard(healthyInput, { theme: "light" });
    assertValidStandaloneSvg(svg, "0 0 1200 630");
    expect(svg).toContain("CODING-AGENT X-RAY");
    expect(svg).toContain("WORKFLOW SPEEDUP");
    expect(svg).toContain("-95%");

    const badge = renderBadgeSvg(healthyInput);
    assertValidStandaloneSvg(badge);
    expect(badge).toContain("Agent X-Ray");
    expect(badge).toContain("Healthy · 61% cache");
    expect(badge).toContain("#146C34");

    // Degraded scan with critical priority issues
    const degradedInput: ShareCardInput = {
      kind: "scan",
      report: sampleScanReport({ errors: 90, calls: 200, clipped: 45, cachePct: 18 }),
    };
    const degradedBadge = renderBadgeSvg(degradedInput);
    assertValidStandaloneSvg(degradedBadge);
    expect(degradedBadge).toContain("Agent X-Ray");
    expect(degradedBadge).toMatch(/priorit(?:y|ies)/);
    expect(degradedBadge).toContain("#B41B1B");

    // Before -> After delta scan
    const deltaScan: ShareCardInput = {
      kind: "scan",
      before: sampleScanReport({ sessions: 20, calls: 400, spend: 9.5, cachePct: 22, errors: 40, clipped: 25 }),
      report: sampleScanReport({ sessions: 20, calls: 250, spend: 4.1, cachePct: 74, errors: 1, clipped: 0 }),
    };
    const deltaTerm = renderShareTerminalCard(deltaScan);
    assertCrispTerminalCard(deltaTerm);
    expect(deltaTerm).toContain("[ IMPROVED ]");
    expect(deltaTerm).toContain("$9.50 → $4.10");

    const deltaSvg = renderShareSvgCard(deltaScan, { theme: "dark" });
    assertValidStandaloneSvg(deltaSvg, "0 0 1200 630");
    expect(deltaSvg).toContain("22% → 74%");
  });

  it("renders MCP schema-audit cards and color-coded badges (A/B green, C amber, D/F red) + D->A delta", () => {
    // Grade A
    const gradeA: ShareCardInput = { kind: "schema-audit", report: sampleSchemaAudit({ grade: "A", score: 96, tokPerTurn: 420 }) };
    const badgeA = renderBadgeSvg(gradeA);
    assertValidStandaloneSvg(badgeA);
    expect(badgeA).toContain("MCP Schema");
    expect(badgeA).toContain("A (96/100) · 420 tok/turn");
    expect(badgeA).toContain("#146C34");

    // Grade C
    const gradeC: ShareCardInput = { kind: "schema-audit", report: sampleSchemaAudit({ grade: "C", score: 72, tokPerTurn: 3800, annotated: 4 }) };
    const badgeC = renderBadgeSvg(gradeC);
    assertValidStandaloneSvg(badgeC);
    expect(badgeC).toContain("C (72/100)");
    expect(badgeC).toContain("#9A4406");

    // Grade D
    const gradeDReport = sampleSchemaAudit({ grade: "D", score: 42, toolCount: 24, tokPerTurn: 9400, annotated: 4, highFindings: 3 });
    const badgeD = renderBadgeSvg({ kind: "schema-audit", report: gradeDReport });
    assertValidStandaloneSvg(badgeD);
    expect(badgeD).toContain("D (42/100)");
    expect(badgeD).toContain("#B41B1B");

    // Before D (42) -> After A (95) delta
    const improvedAudit: ShareCardInput = {
      kind: "schema-audit",
      before: gradeDReport,
      report: sampleSchemaAudit({ grade: "A", score: 95, toolCount: 12, tokPerTurn: 980, annotated: 12, highFindings: 0 }),
    };
    const term = renderShareTerminalCard(improvedAudit);
    assertCrispTerminalCard(term);
    expect(term).toContain("D (42) → A (95)");

    const svg = renderShareSvgCard(improvedAudit, { theme: "light" });
    assertValidStandaloneSvg(svg, "0 0 1200 630");
    expect(svg).toContain("D (42) → A (95)");
    expect(svg).toContain("BEFORE → AFTER AUDIT SCORE");

    const deltaBadge = renderBadgeSvg(improvedAudit);
    assertValidStandaloneSvg(deltaBadge);
    expect(deltaBadge).toContain("D→A (95/100) · 980 tok/turn");
    expect(deltaBadge).toContain("#146C34");
  });

  it("properly XML-escapes special characters (<>&\"') and builds safe Markdown badge snippets", () => {
    expect(escapeXml(`<tag attr="a&b" single='c'>`)).toBe(
      "&lt;tag attr=&quot;a&amp;b&quot; single=&#39;c&#39;&gt;",
    );
    expect(badgeMarkdownSnippet("badges/mcp-schema.svg", "habaki MCP Schema")).toBe(
      "![habaki MCP Schema](./badges/mcp-schema.svg)",
    );
    expect(badgeMarkdownSnippet("./my badge (v1).svg", "Alt [with] brackets\nline2")).toBe(
      "![Alt with brackets line2](./my%20badge%20%28v1%29.svg)",
    );
  });

  it("Round 2 QA regressions: clipPath-free badges, whole-tag terminal wrapping, semantic pill tones, stacked bar order, and dynamic scan categories", () => {
    // 1. P0 #2: Badges must NEVER emit <clipPath>, clip-path=, or id= attributes so 2+ inline badges never collide
    const badges = [
      renderBadgeSvg({ kind: "check", report: sampleCheckPass() }),
      renderBadgeSvg({ kind: "check", report: sampleCheckFail() }),
      renderBadgeSvg({ kind: "scan", report: sampleScanReport() }),
      renderBadgeSvg({ kind: "schema-audit", report: sampleSchemaAudit({ grade: "D", score: 42, tokPerTurn: 1653 }) }),
    ];
    for (const badge of badges) {
      assertValidStandaloneSvg(badge);
      expect(badge).not.toContain("<clipPath");
      expect(badge).not.toContain("clip-path=");
      expect(badge).not.toMatch(/\bid=/);
    }

    // 2. P1 #1 & P1 #2 (scan): dynamic category, "Clean calls" never clipped, blank row before callout,
    //    no dangling "·" on wrapped headline, positive highlights styled teal/green even on danger status!
    const fileDegraded = sampleScanReport({
      sessions: 8,
      calls: 21,
      errors: 10,
      clipped: 2,
      spend: 4.87,
      cachePct: 48,
      cacheSavings: 3.4,
      speedupPct: 96,
    });
    fileDegraded.source = "file";
    const fileScanInput: ShareCardInput = { kind: "scan", report: fileDegraded };

    const fileTerm = renderShareTerminalCard(fileScanInput);
    assertCrispTerminalCard(fileTerm);
    expect(fileTerm).toContain("TRACE EXPORT X-RAY");
    expect(fileTerm).toContain("Clean calls");
    expect(fileTerm).not.toContain("Clean cal…");
    expect(fileTerm).toContain("48% prompt cache hit.");
    expect(fileTerm).not.toContain("48%…");
    expect(fileTerm).not.toContain("(1 w…");
    // Blank separator line inside box directly before WORKFLOW SPEEDUP
    const termLines = fileTerm.split("\n");
    const speedupLineIdx = termLines.findIndex((l) => l.includes("WORKFLOW SPEEDUP:"));
    expect(speedupLineIdx).toBeGreaterThan(2);
    expect(termLines[speedupLineIdx - 1]).toMatch(/^│\s+│$/);
    // Zero dangling "·" at end of any headline line inside box
    for (const line of termLines.slice(3, 6)) {
      expect(line.replace(/^│\s*|\s*│$/g, "")).not.toMatch(/·$/);
    }

    const fileSvg = renderShareSvgCard(fileScanInput, { theme: "light" });
    assertValidStandaloneSvg(fileSvg, "0 0 1200 630");
    expect(fileSvg).toContain("TRACE EXPORT X-RAY");
    expect(fileSvg).not.toContain("CODING-AGENT X-RAY");
    // Positive pills ("Top workflow -96%", "$3.40 cache savings") must NOT get red danger fill (#FDF2F2)
    const topWorkflowIdx = fileSvg.indexOf("Top workflow -96%");
    expect(topWorkflowIdx).toBeGreaterThan(0);
    const topWorkflowRect = fileSvg.slice(Math.max(0, topWorkflowIdx - 300), topWorkflowIdx);
    expect(topWorkflowRect).toContain(SHARE_CARD_PALETTES.light.accentSoft);
    expect(topWorkflowRect).not.toContain(SHARE_CARD_PALETTES.light.dangerSoft);

    const cacheSavingsIdx = fileSvg.indexOf("$3.40 cache savings");
    expect(cacheSavingsIdx).toBeGreaterThan(0);
    const cacheSavingsRect = fileSvg.slice(Math.max(0, cacheSavingsIdx - 300), cacheSavingsIdx);
    expect(cacheSavingsRect).toContain(SHARE_CARD_PALETTES.light.okSoft);
    expect(cacheSavingsRect).not.toContain(SHARE_CARD_PALETTES.light.dangerSoft);

    // Zero dangling "·" in wrapped SVG headline <text>
    const textMatches = [...fileSvg.matchAll(/<text[^>]*>([^<]+)<\/text>/g)].map((m) => m[1]!);
    for (const t of textMatches) {
      expect(t.trim()).not.toMatch(/·$/);
    }

    // Langfuse dynamic category
    const lfScan = sampleScanReport();
    lfScan.source = "langfuse";
    expect(renderShareSvgCard({ kind: "scan", report: lfScan })).toContain("LANGFUSE TRACE X-RAY");

    // 3. P1 #1 & P1 #2 (check): whole-tag (+N more) in terminal AND Green -> Red -> Amber stacked bar order matching legend
    const multiFailReport: CheckReport = {
      schemaVersion: 1,
      generatedAt: "2026-12-17T12:00:00.000Z",
      passed: false,
      strictWarnings: false,
      tracesChecked: 12,
      outcomes: {
        eligible: 12,
        succeeded: 2,
        failed: 8,
        unverified: 2,
        reasons: {
          write_precondition_errored: 2,
          write_precondition_missing: 2,
          outcome_ack_unknown: 1,
          outcome_timeout: 1,
        },
      },
      contractsEvaluated: [
        { contractId: "c1", clusterId: "c1", tracesEvaluated: 12, passed: false, violationCount: 6, warningCount: 2 },
      ],
      violations: [],
      warnings: [],
    };
    const multiFailCases: CheckCaseDetail[] = [
      { traceIndex: 0, caseLabel: "case:t1", selection: "eligible", status: "failed", reason: "write_precondition_errored", totalDurationMs: 200, steps: [] },
      { traceIndex: 1, caseLabel: "case:t2", selection: "eligible", status: "failed", reason: "write_precondition_missing", timingOverlapMs: 1, totalDurationMs: 200, steps: [] },
      { traceIndex: 2, caseLabel: "case:t3", selection: "eligible", status: "unverified", reason: "outcome_ack_unknown", totalDurationMs: 200, steps: [] },
      { traceIndex: 3, caseLabel: "case:t4", selection: "eligible", status: "unverified", reason: "outcome_timeout", totalDurationMs: 200, steps: [] },
    ];
    const multiFailInput: ShareCardInput = { kind: "check", report: multiFailReport, caseDetails: multiFailCases };
    const multiFailTerm = renderShareTerminalCard(multiFailInput);
    assertCrispTerminalCard(multiFailTerm);
    expect(multiFailTerm).toContain("(+2 more)");
    expect(multiFailTerm).not.toContain("Unreadable c…");

    const multiFailSvg = renderShareSvgCard(multiFailInput, { theme: "dark" });
    assertValidStandaloneSvg(multiFailSvg, "0 0 1200 630");
    // Stacked bar order must match legend "2 ok · 8 fail · 2 unverified": Green -> Red -> Amber
    const barSection = multiFailSvg.slice(
      multiFailSvg.indexOf("OUTCOME VERIFICATION BREAKDOWN"),
      multiFailSvg.indexOf("2 ok · 8 fail · 2 unverified"),
    );
    const okPos = barSection.indexOf(`fill="${SHARE_CARD_PALETTES.dark.ok}"`);
    const failPos = barSection.indexOf(`fill="${SHARE_CARD_PALETTES.dark.danger}"`);
    const warnPos = barSection.indexOf(`fill="${SHARE_CARD_PALETTES.dark.warn}"`);
    expect(okPos).toBeGreaterThan(0);
    expect(failPos).toBeGreaterThan(okPos);
    expect(warnPos).toBeGreaterThan(failPos);

    // 4. P1 #2 (schema-audit): all 4 finding pills fit with zero "…" clipping ("Missing destructiveHint")
    const fourFindingAudit = sampleSchemaAudit({ grade: "D", score: 42, toolCount: 12, tokPerTurn: 1653, annotated: 5, highFindings: 2 });
    fourFindingAudit.findings = [
      { kind: "contradictory_read_only_hint", severity: "high", count: 1, affectedTools: ["t1"], detail: "x" },
      { kind: "unbounded_shell_or_code_param", severity: "high", count: 1, affectedTools: ["t2"], detail: "x" },
      { kind: "unbounded_url_or_path_param", severity: "medium", count: 1, affectedTools: ["t3"], detail: "x" },
      { kind: "mutating_without_destructive_hint", severity: "medium", count: 1, affectedTools: ["t4"], detail: "x" },
    ];
    const fourFindingSvg = renderShareSvgCard({ kind: "schema-audit", report: fourFindingAudit }, { theme: "light" });
    assertValidStandaloneSvg(fourFindingSvg, "0 0 1200 630");
    expect(fourFindingSvg).toContain("Conflicting readOnlyHint");
    expect(fourFindingSvg).toContain("Unbounded shell/code param");
    expect(fourFindingSvg).toContain("Unbounded URL/path param");
    expect(fourFindingSvg).toContain("Missing destructiveHint");
    expect(fourFindingSvg).not.toContain("destructiveHi…");
    expect(fourFindingSvg).not.toContain("Write missing destructiveHint");
  });

  it("adversarial PII sentinel test: ZERO sentinels leak into terminal card, 1200×630 SVG, or badge SVG across all 3 kinds", () => {
    const sentinels = [
      "SECRET-PROMPT-999",
      "private@corp.example",
      "sk-live-secret123",
      "ENG-412",
      "/Users/alice/.ssh/id_rsa",
      "internal.corp.example",
    ];

    // 1. Poisoned check input
    const poisonedCheckReport: CheckReport = {
      schemaVersion: 1,
      generatedAt: "2026-12-17T12:00:00.000Z",
      passed: false,
      strictWarnings: false,
      tracesChecked: 4,
      outcomes: {
        eligible: 4,
        succeeded: 2,
        failed: 1,
        unverified: 1,
        reasons: {
          outcome_missing: 1,
          outcome_timeout: 1,
          ["SECRET-PROMPT-999" as unknown as "outcome_missing"]: 1,
        },
      },
      contractsEvaluated: [
        {
          contractId: "SECRET-PROMPT-999",
          clusterId: "ENG-412",
          tracesEvaluated: 4,
          passed: false,
          violationCount: 1,
          warningCount: 1,
        },
      ],
      violations: [
        {
          kind: "outcome_missing",
          contractId: "SECRET-PROMPT-999",
          traceRef: "ENG-412",
          canonicalToolKey: "private@corp.example",
          message: "Failed with sk-live-secret123 and /Users/alice/.ssh/id_rsa at https://internal.corp.example",
          metadata: { secret: "SECRET-PROMPT-999", ticket: "ENG-412" },
        },
      ],
      warnings: [
        {
          kind: "outcome_timeout",
          contractId: "ENG-412",
          traceRef: "sk-live-secret123",
          canonicalToolKey: "SECRET-PROMPT-999",
          message: "private@corp.example timed out on ENG-412",
          metadata: { blocking: true, raw: "sk-live-secret123" },
        },
      ],
    };

    const poisonedCaseDetails: CheckCaseDetail[] = [
      {
        traceIndex: 0,
        caseLabel: "ENG-412",
        traceRef: "SECRET-PROMPT-999",
        selection: "eligible",
        status: "failed",
        reason: "write_precondition_uncorrelated",
        offendingTool: "private@corp.example",
        detail: "Leaked sk-live-secret123 from /Users/alice/.ssh/id_rsa",
        fix: "Never send SECRET-PROMPT-999 to https://internal.corp.example",
        observedReply: "ENG-412 private@corp.example",
        idComparison: {
          readTool: "SECRET-PROMPT-999",
          readPath: "$.ENG-412",
          writeTool: "private@corp.example",
          argPath: "sk-live-secret123",
          lookupToken: "ID A",
          writeToken: "ID B",
          matchedCaseLabel: "ENG-412",
        },
        totalDurationMs: 400,
        steps: [],
      },
    ];

    const poisonedCheck: ShareCardInput = {
      kind: "check",
      report: poisonedCheckReport,
      before: poisonedCheckReport,
      caseDetails: poisonedCaseDetails,
    };

    // 2. Poisoned scan input
    const poisonedScanReport = sampleScanReport({ errors: 40, calls: 100, clipped: 12 });
    poisonedScanReport.toolsObserved[0]!.canonicalToolKey = "SECRET-PROMPT-999";
    poisonedScanReport.toolsObserved[0]!.advisoryHints = ["private@corp.example", "sk-live-secret123"];
    poisonedScanReport.toolReliabilityHotspots[0]!.canonicalToolKey = "ENG-412";
    poisonedScanReport.clusters[0]!.clusterId = "SECRET-PROMPT-999";
    poisonedScanReport.clusters[0]!.canonicalSkeleton = ["ENG-412", "private@corp.example"];
    poisonedScanReport.clusters[0]!.traceRefs = ["sk-live-secret123"];
    poisonedScanReport.summary.cost!.unpricedModels = ["SECRET-PROMPT-999", "private@corp.example"];
    poisonedScanReport.summary.cost!.byModel[0]!.model = "sk-live-secret123";
    poisonedScanReport.empiricalSecurityFindings = [
      {
        kind: "secret_or_pii_flow",
        severity: "high",
        canonicalToolKey: "private@corp.example",
        count: 3,
        metadata: {
          raw: "SECRET-PROMPT-999",
          token: "sk-live-secret123",
          ticket: "ENG-412",
          url: "https://internal.corp.example/path",
        },
      },
    ];
    const poisonedScan: ShareCardInput = {
      kind: "scan",
      report: poisonedScanReport,
      before: poisonedScanReport,
    };

    // 3. Poisoned schema-audit input
    const poisonedAuditReport = sampleSchemaAudit({ grade: "D", score: 41, highFindings: 2 });
    poisonedAuditReport.bloatHotspots[0]!.name = "SECRET-PROMPT-999";
    poisonedAuditReport.bloatHotspots[0]!.serverName = "private@corp.example";
    poisonedAuditReport.findings[0]!.affectedTools = ["ENG-412", "sk-live-secret123"];
    poisonedAuditReport.findings[0]!.detail =
      "SECRET-PROMPT-999 private@corp.example sk-live-secret123 ENG-412 /Users/alice/.ssh/id_rsa https://internal.corp.example";
    poisonedAuditReport.recommendations = [
      "Fix SECRET-PROMPT-999 for private@corp.example using sk-live-secret123 on ENG-412",
    ];
    const poisonedAudit: ShareCardInput = {
      kind: "schema-audit",
      report: poisonedAuditReport,
      before: poisonedAuditReport,
    };

    for (const input of [poisonedCheck, poisonedScan, poisonedAudit]) {
      const outputs = [
        renderShareTerminalCard(input, { color: false }),
        renderShareTerminalCard(input, { color: true }),
        renderShareSvgCard(input, { theme: "light" }),
        renderShareSvgCard(input, { theme: "dark" }),
        renderBadgeSvg(input),
      ];
      for (const out of outputs) {
        for (const sentinel of sentinels) {
          expect(out).not.toContain(sentinel);
        }
      }
      assertValidStandaloneSvg(outputs[2]!, "0 0 1200 630");
      assertValidStandaloneSvg(outputs[3]!, "0 0 1200 630");
      assertValidStandaloneSvg(outputs[4]!);
    }
  });
});

describe("writeSafeTextFile & handleShare CLI end-to-end", () => {
  it("enforces 0o600 permissions, refuses overwrite without overwrite:true, and strictly refuses symlinks", async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, "nested", "card.svg");

    const written = await writeSafeTextFile("<svg>v1</svg>\n", filePath);
    expect(written).toBe(path.resolve(filePath));
    expect((await stat(written)).mode & 0o777).toBe(0o600);
    expect(await readFile(written, "utf8")).toBe("<svg>v1</svg>\n");

    // Refuses overwrite by default
    await expect(writeSafeTextFile("<svg>v2</svg>\n", filePath)).rejects.toThrow(/Refusing to overwrite/);
    expect(await readFile(written, "utf8")).toBe("<svg>v1</svg>\n");

    // Allows overwrite when explicitly enabled
    await writeSafeTextFile("<svg>v2</svg>\n", filePath, { overwrite: true });
    expect(await readFile(written, "utf8")).toBe("<svg>v2</svg>\n");
    expect((await stat(written)).mode & 0o777).toBe(0o600);

    // Strictly refuses symlink pointing to an existing file (even with overwrite: true!)
    const targetFile = path.join(dir, "secret.txt");
    await writeFile(targetFile, "untouched", "utf8");
    const linkPath = path.join(dir, "link.svg");
    await symlink(targetFile, linkPath);
    await expect(writeSafeTextFile("<svg>bad</svg>", linkPath)).rejects.toThrow(/symbolic link/);
    await expect(writeSafeTextFile("<svg>bad</svg>", linkPath, { overwrite: true })).rejects.toThrow(/symbolic link/);
    expect(await readFile(targetFile, "utf8")).toBe("untouched");

    // Strictly refuses dangling symlink (even with overwrite: true!)
    const danglingLink = path.join(dir, "dangling.svg");
    await symlink(path.join(dir, "nonexistent.txt"), danglingLink);
    await expect(writeSafeTextFile("<svg>bad</svg>", danglingLink, { overwrite: true })).rejects.toThrow(
      /symbolic link/,
    );
  });

  it("runs handleShare end-to-end for check, scan, and schema-audit with --before, --svg, --badge, --theme, --force", async () => {
    const dir = await makeTempDir();
    const checkAfterPath = path.join(dir, "check-after.json");
    const checkBeforePath = path.join(dir, "check-before.json");
    const scanPath = path.join(dir, "report.json");
    const auditBeforePath = path.join(dir, "audit-before.json");
    const auditAfterPath = path.join(dir, "audit-after.json");

    await writeFile(checkAfterPath, JSON.stringify(sampleCheckPass(), null, 2));
    await writeFile(checkBeforePath, JSON.stringify(sampleCheckFail(), null, 2));
    await writeFile(scanPath, JSON.stringify(sampleScanReport(), null, 2));
    await writeFile(
      auditBeforePath,
      JSON.stringify(sampleSchemaAudit({ grade: "D", score: 42, tokPerTurn: 8000, annotated: 2, highFindings: 2 }), null, 2),
    );
    await writeFile(
      auditAfterPath,
      JSON.stringify(sampleSchemaAudit({ grade: "A", score: 95, tokPerTurn: 420, annotated: 8, highFindings: 0 }), null, 2),
    );

    const outLines: string[] = [];
    const errLines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => outLines.push(a.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => errLines.push(a.join(" ")));

    // --help
    expect(await handleShare(["--help"])).toBe(0);
    expect(outLines.join("\n")).toContain("habaki share");
    expect(SHARE_HELP).toContain("--from-check");

    // 1. Check with --before, --svg (dark), --badge
    outLines.length = 0;
    const svgOut = path.join(dir, "impact.svg");
    const badgeOut = path.join(dir, "badge.svg");
    const rc1 = await handleShare([
      "--from-check",
      checkAfterPath,
      "--before",
      checkBeforePath,
      "--svg",
      svgOut,
      "--badge",
      badgeOut,
      "--theme",
      "dark",
      "--no-color",
    ]);
    expect(rc1).toBe(0);
    expect(errLines).toEqual([]);
    const stdout1 = outLines.join("\n");
    expect(stdout1).toContain("[ FIXED ]");
    expect(stdout1).toContain("3/4 → 4/4");
    expect(stdout1).toContain("Markdown embed:");
    expect(stdout1).toContain("![habaki Agent Contract](");

    const writtenSvg = await readFile(svgOut, "utf8");
    const writtenBadge = await readFile(badgeOut, "utf8");
    assertValidStandaloneSvg(writtenSvg, "0 0 1200 630");
    assertValidStandaloneSvg(writtenBadge);
    expect(writtenSvg).toContain(SHARE_CARD_PALETTES.dark.bg);
    expect((await stat(svgOut)).mode & 0o777).toBe(0o600);
    expect((await stat(badgeOut)).mode & 0o777).toBe(0o600);

    // Overwrite refusal without --force
    errLines.length = 0;
    const rcRefuse = await handleShare(["--from-report", scanPath, "--svg", svgOut, "--no-color"]);
    expect(rcRefuse).toBe(1);
    expect(errLines.join("\n")).toContain("Refusing to overwrite");
    expect(await readFile(svgOut, "utf8")).toBe(writtenSvg);

    // Overwrite success with --force
    errLines.length = 0;
    outLines.length = 0;
    const rcForce = await handleShare([
      "--from-report",
      scanPath,
      "--svg",
      svgOut,
      "--theme",
      "light",
      "--force",
      "--no-color",
    ]);
    expect(rcForce).toBe(0);
    const updatedSvg = await readFile(svgOut, "utf8");
    assertValidStandaloneSvg(updatedSvg, "0 0 1200 630");
    expect(updatedSvg).toContain("CODING-AGENT X-RAY");
    expect(updatedSvg).toContain(SHARE_CARD_PALETTES.light.bg);

    // Symlink refusal via CLI even with --force
    const realTarget = path.join(dir, "do-not-overwrite.txt");
    await writeFile(realTarget, "safe-content");
    const symBadge = path.join(dir, "sym-badge.svg");
    await symlink(realTarget, symBadge);
    errLines.length = 0;
    const rcSym = await handleShare([
      "--from-schema-audit",
      auditAfterPath,
      "--badge",
      symBadge,
      "--force",
      "--no-color",
    ]);
    expect(rcSym).toBe(1);
    expect(errLines.join("\n")).toContain("symbolic link");
    expect(await readFile(realTarget, "utf8")).toBe("safe-content");

    // Schema audit with --before delta
    outLines.length = 0;
    errLines.length = 0;
    const auditBadgeOut = path.join(dir, "mcp-badge.svg");
    const rcAudit = await handleShare([
      "--from-schema-audit",
      auditAfterPath,
      "--before",
      auditBeforePath,
      "--badge",
      auditBadgeOut,
      "--no-color",
    ]);
    expect(rcAudit).toBe(0);
    expect(outLines.join("\n")).toContain("D (42) → A (95)");
    const auditBadge = await readFile(auditBadgeOut, "utf8");
    assertValidStandaloneSvg(auditBadge);
    expect(auditBadge).toContain("D→A (95/100) · 420 tok/turn");
  });

  it("rejects missing, conflicting, or invalid flags cleanly", async () => {
    const dir = await makeTempDir();
    const checkPath = path.join(dir, "c.json");
    const scanPath = path.join(dir, "s.json");
    await writeFile(checkPath, JSON.stringify(sampleCheckPass()));
    await writeFile(scanPath, JSON.stringify(sampleScanReport()));

    const errLines: string[] = [];
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => errLines.push(a.join(" ")));

    // Missing source
    expect(await handleShare([])).toBe(1);
    expect(errLines.pop()).toContain("Missing required source flag");

    // Conflicting sources
    expect(await handleShare(["--from-check", checkPath, "--from-report", scanPath])).toBe(1);
    expect(errLines.pop()).toContain("Conflicting source flags");

    // Invalid theme
    expect(await handleShare(["--from-check", checkPath, "--theme", "neon"])).toBe(1);
    expect(errLines.pop()).toContain("Invalid --theme");

    // Unknown flag
    expect(await handleShare(["--from-check", checkPath, "--bogus"])).toBe(1);
    expect(errLines.pop()).toContain("Unrecognized flag");

    // Malformed check JSON
    const badJson = path.join(dir, "bad.json");
    await writeFile(badJson, JSON.stringify({ schemaVersion: 999 }));
    expect(await handleShare(["--from-check", badJson])).toBe(1);
    expect(errLines.pop()).toContain("Invalid check report");

    // Contradictory check JSON (passed=true with violations) must be rejected
    const forgedJson = path.join(dir, "forged.json");
    await writeFile(forgedJson, JSON.stringify({ ...sampleCheckFail(), passed: true }));
    expect(await handleShare(["--from-check", forgedJson])).toBe(1);
    expect(errLines.pop()).toContain("Inconsistent check report");
  });

  it("never awards FIXED on mismatched case sets, handles 0 runs honestly, avoids 1999/2000 rounding to 100%, and renders failing baseline gates as FAIL", () => {
    // 1. Mismatched before/after (sameCases=false or 3/4 -> 1/1) must NOT award FIXED
    const shrunkPass = sampleCheckPass();
    shrunkPass.tracesChecked = 1;
    shrunkPass.outcomes = { eligible: 1, succeeded: 1, failed: 0, unverified: 0, reasons: {} };
    const shrunkCard = stripAnsi(renderShareTerminalCard({
      kind: "check",
      report: shrunkPass,
      before: sampleCheckFail(),
      sameCases: false,
    }));
    expect(shrunkCard).not.toContain("[ FIXED ]");
    expect(shrunkCard).toContain("[ PASS ]");

    // 2. Zero runs checked must render NO RUNS, never PASS 100%
    const zeroRuns = sampleCheckPass();
    zeroRuns.tracesChecked = 0;
    zeroRuns.outcomes = { eligible: 0, succeeded: 0, failed: 0, unverified: 0, reasons: {} };
    const zeroCard = stripAnsi(renderShareTerminalCard({ kind: "check", report: zeroRuns }));
    expect(zeroCard).toContain("[ NO RUNS ]");
    expect(zeroCard).not.toContain("100%");
    expect(renderBadgeSvg({ kind: "check", report: zeroRuns })).toContain("NO RUNS");

    // 3. 1,999/2,000 must show 99%, NEVER 100%, and keep a visible danger bar slice
    const nearPass = sampleCheckFail();
    nearPass.tracesChecked = 2000;
    nearPass.outcomes = { eligible: 2000, succeeded: 1999, failed: 1, unverified: 0, reasons: { outcome_missing: 1 } };
    const nearSvg = renderShareSvgCard({ kind: "check", report: nearPass });
    expect(nearSvg).toContain("99% pass rate");
    expect(nearSvg).not.toContain("100% pass rate");
    expect(nearSvg).toContain(SHARE_CARD_PALETTES.light.danger);

    // 4. Budget/baseline gate failure with clean contract renders FAIL badge & card
    const budgetFailBadge = renderBadgeSvg({
      kind: "check",
      report: sampleCheckPass(),
      gatePassed: false,
      diffFailing: true,
      diffRegressionReasons: ["total_budget_exceeded"],
    });
    expect(budgetFailBadge).toContain("FAIL");
    expect(budgetFailBadge).not.toContain("4/4 Verified");
  });
});

describe("Sticky GitHub PR comment workflow template (examples/github-actions-pr-comment.yml)", () => {
  it("enforces fork-PR safety, trusted-base SHA-256 verification, minimal permissions, and sticky comment updates", async () => {
    const yml = await readFile("examples/github-actions-pr-comment.yml", "utf8");

    expect(yml).toContain("on: pull_request");
    expect(yml).not.toContain("pull_request_target");
    expect(yml).toContain("permissions:\n  contents: read\n  pull-requests: write");
    expect(yml).toContain(`HABAKI_VERSION: "${HABAKI_VERSION}"`);
    expect(yml).toContain("HABAKI_TARBALL_SHA256");
    expect(yml).toContain("sha256sum");
    expect(yml).toContain("ref: ${{ github.event.pull_request.base.sha }}\n          path: base\n          persist-credentials: false");
    expect(yml).toContain("ref: ${{ github.event.pull_request.head.sha }}\n          path: candidate\n          persist-credentials: false");
    expect(yml).toContain(
      'habaki check --contract "$review/contract.json" --baseline "$review/baseline.json" --file "$run/traces.json" --offline --no-config --format pr-comment',
    );
    expect(yml).toContain("<!-- habaki-pr-comment -->");
    expect(yml).toMatch(/uses: actions\/github-script@[0-9a-f]{40} # v\d/);
    expect(yml).toContain("updateComment");
    expect(yml).toContain("createComment");
    expect(yml).toContain("github.event.pull_request.head.repo.full_name == github.repository");
    expect(yml).toContain('c.user?.login === "github-actions[bot]"');
    expect(yml).not.toContain('c.user?.type === "Bot"');
    expect(yml).toContain("bash review/ci.sh");
    expect(yml).toContain("stage:");
    expect(yml).not.toContain("Diagnostics saved locally to .habaki/pr-comment-error.log.");
    expect(yml).not.toMatch(/\b(?:npx|npm (?:install|i|exec))\s+(?:-\S+\s+)*["']?habaki\b(?!@\d)/);
  });
});
