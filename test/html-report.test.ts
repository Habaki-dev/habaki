import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { buildExecutiveBrief } from "../src/emit/brief.js";
import { renderHtmlReport, writeHtmlReport } from "../src/emit/html.js";
import { readScanReport } from "../src/emit/report.js";
import type { ScanReport } from "../src/ir/workflow.js";

const tmpDirs: string[] = [];

afterEach(async () => {
  while (tmpDirs.length > 0) {
    await rm(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Single-file interactive HTML X-Ray report (--html & habaki html)", () => {
  it("renders a self-contained, CSP-locked, XSS-safe, zero-CDN HTML report via scan --html and habaki html", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "habaki-html-"));
    tmpDirs.push(tmp);
    const jsonPath = path.join(tmp, "report.json");
    const htmlFromScan = path.join(tmp, "scan.html");
    const htmlFromCmd = path.join(tmp, "standalone.html");

    expect(
      await runCli([
        "scan",
        "--file",
        "test/fixtures/multi-provider-routines.json",
        "--offline",
        "--out",
        jsonPath,
        "--html",
        htmlFromScan,
      ]),
    ).toBe(0);

    expect(await runCli(["html", "--report", jsonPath, "--out", htmlFromCmd])).toBe(0);

    const html1 = await readFile(htmlFromScan, "utf8");
    const html2 = await readFile(htmlFromCmd, "utf8");
    expect(html1).toContain("<!DOCTYPE html>");
    expect(html1).toContain("default-src 'none'");
    expect(html1).toContain("habaki-report-data");
    expect(html1).toContain("Raw prompts and tool results excluded");
    // Zero external http/https script or stylesheet CDN links
    expect(html1).not.toMatch(/<(?:script|link)[^>]+https?:\/\//i);
    // Standalone `habaki html` reproduces identical HTML
    expect(html2).toBe(html1);
    expect(html1).toContain("habaki init --preset auto --from-report report.json");
    expect(html1).toContain("habaki protect --file train.json --holdout holdout.json --out ./review");
    // Exercise the exact snippet builder shipped in the offline page.
    const builder = html1.match(/function buildToolPolicySnippet\(t\)[\s\S]*?\n      \}/)?.[0];
    expect(builder).toBeDefined();
    const snippet = runInNewContext(`(${builder})`);
    const policyFor = (policy?: object) =>
      JSON.parse(snippet({ canonicalToolKey: "post_message", policy })).tools.post_message;
    const unknown = { sideEffect: "unknown", verified: false };
    expect(policyFor()).toEqual(unknown);
    expect(policyFor(unknown)).toEqual(unknown);
    expect(policyFor({ sideEffect: "unknown", verified: true })).toEqual(unknown);
    expect(policyFor({ sideEffect: "read_only", verified: false }).verified).toBe(false);
    expect(policyFor({ sideEffect: "read_only", verified: true, requiresAllowedOrigins: true }).verified).toBe(false);
    const write = { sideEffect: "mutating", verified: true, trustedBindingArgs: ["target"] };
    expect(policyFor(write)).toEqual(write);

    // Verify XSS escaping on embedded JSON script block
    const report = await readScanReport(jsonPath);
    const cluster = report.clusters[0]!;
    cluster.traceRefs = ["11111111-1111-4111-8111-111111111111"];
    const binding = cluster.slots.flatMap(s => s.bindings)[0]!;
    binding.literalValue = "private-allowlisted-value";
    binding.minorityTraceRefs = ["private-minority-trace"];
    expect(renderHtmlReport(report)).not.toMatch(/11111111-1111|private-allowlisted-value|private-minority-trace/);
    expect(binding.literalValue).toBe("private-allowlisted-value");
    const xssReport: ScanReport = {
      ...report,
      toolsObserved: [
        {
          canonicalToolKey: "</script><script>alert(1)</script>",
          callCount: 1,
          errorCount: 0,
          totalBytes: 10,
          p50Bytes: 10,
          p95Bytes: 10,
          p50Ms: 5,
          p95Ms: 5,
          policy: { sideEffect: "unknown", verified: false },
          advisoryHints: [],
        },
      ],
    };
    const renderedXss = renderHtmlReport(xssReport);
    expect(renderedXss).not.toContain("</script><script>alert(1)</script>");
    expect(renderedXss).toContain("\\u003c/script\\u003e");
    // Verify editorial workbench structure, executive brief payload, & offline data-URI icon
    expect(renderedXss).toContain('data-theme="light"');
    expect(renderedXss).toContain('data:image/svg+xml,');
    expect(renderedXss).toContain('id="navTabs"');
    expect(renderedXss).toContain('id="exportJsonBtn"');
    expect(renderedXss).toContain('id="habaki-brief-data"');
    expect(renderedXss).not.toMatch(/<(?:script|link|img)[^>]+https?:\/\//i);
  });

  it("builds plain-English executive briefs tailored to local coding agents, production telemetry, and clean baselines", () => {
    const codingReport: ScanReport = {
      schemaVersion: 1,
      generatedAt: "2026-12-09T10:00:00Z",
      source: "codex",
      summary: {
        tracesScanned: 20,
        tracesClosed: 20,
        tracesSkippedInFlight: 0,
        telemetryMode: "full_io",
        clustersFound: 0,
        unclusteredTraces: 20,
        quarantinedTraces: 0,
        truncationCount: 40,
      },
      toolsObserved: [
        {
          canonicalToolKey: "codemode:exec_command",
          callCount: 100,
          errorCount: 2,
          totalBytes: 3_200_000,
          p50Bytes: 32_000,
          p95Bytes: 40_155,
          p50Ms: 250,
          p95Ms: 1200,
          truncatedCalls: 40,
          policy: { sideEffect: "unknown", verified: false },
          advisoryHints: [],
        },
      ],
      bloatHotspots: [
        {
          canonicalToolKey: "codemode:exec_command",
          callSharePct: 100,
          byteSharePct: 100,
          p95Bytes: 40_155,
          truncatedCalls: 40,
        },
      ],
      toolReliabilityHotspots: [],
      empiricalSecurityFindings: [
        {
          kind: "non_simple_shell",
          severity: "high",
          canonicalToolKey: "codemode:exec_command",
          count: 95,
          metadata: { reason: "posix_simple_command_rejected" },
        },
      ],
      clusters: [],
    };
    const codingBrief = buildExecutiveBrief(codingReport);
    expect(codingBrief.statusTone).toBe("danger");
    expect(codingBrief.headline).toContain("40%");
    expect(codingBrief.contextNote).toContain("Local coding-agent context");
    expect(codingBrief.actions[0]?.category).toBe("Truncation & Context");
    expect(codingBrief.actions[0]?.meaning).toContain("~40 KB");

    const prodReport: ScanReport = {
      schemaVersion: 1,
      generatedAt: "2026-12-09T10:00:00Z",
      source: "langfuse",
      summary: {
        tracesScanned: 100,
        tracesClosed: 100,
        tracesSkippedInFlight: 0,
        telemetryMode: "metadata_only",
        clustersFound: 0,
        unclusteredTraces: 100,
        quarantinedTraces: 0,
        truncationCount: 0,
        contextOverhead: {
          p50ToolSchemaBytes: 450_000,
          p95ToolSchemaBytes: 900_000,
          maxContextTokens: 500_000,
          compactionTriggeredTraces: 2,
          p50ModelMs: 28_000,
          p50ToolMs: 2_000,
        },
      },
      toolsObserved: [
        {
          canonicalToolKey: "codex_mcp_startup",
          callCount: 25,
          errorCount: 25,
          totalBytes: 0,
          p50Bytes: 0,
          p95Bytes: 0,
          p50Ms: null,
          p95Ms: null,
          errorBreakdown: { unknown: 25 },
          policy: { sideEffect: "read_only", verified: true },
          advisoryHints: [],
        },
      ],
      bloatHotspots: [],
      toolReliabilityHotspots: [
        {
          canonicalToolKey: "codex_mcp_startup",
          callCount: 25,
          errorCount: 25,
          errorRatePct: 100,
          p50Ms: null,
          p95Ms: null,
          errorBreakdown: { unknown: 25 },
          reasons: ["high_error_rate", "startup_failure"],
        },
      ],
      empiricalSecurityFindings: [],
      clusters: [],
    };
    const prodBrief = buildExecutiveBrief(prodReport);
    expect(prodBrief.statusTone).toBe("danger");
    expect(prodBrief.contextNote).toContain("Metadata-only telemetry");
    expect(prodBrief.actions[0]?.category).toBe("Speed & Schema");
    expect(prodBrief.actions[1]?.category).toBe("Reliability & Errors");

    const cleanReport: ScanReport = {
      schemaVersion: 1,
      generatedAt: "2026-12-09T10:00:00Z",
      source: "file",
      summary: {
        tracesScanned: 10,
        tracesClosed: 10,
        tracesSkippedInFlight: 0,
        telemetryMode: "full_io",
        clustersFound: 0,
        unclusteredTraces: 10,
        quarantinedTraces: 0,
        truncationCount: 0,
      },
      toolsObserved: [
        {
          canonicalToolKey: "get_status",
          callCount: 10,
          errorCount: 0,
          totalBytes: 500,
          p50Bytes: 50,
          p95Bytes: 60,
          p50Ms: 40,
          p95Ms: 80,
          policy: { sideEffect: "read_only", verified: true },
          advisoryHints: [],
        },
      ],
      bloatHotspots: [],
      toolReliabilityHotspots: [],
      empiricalSecurityFindings: [],
      clusters: [],
    };
    const cleanBrief = buildExecutiveBrief(cleanReport);
    expect(cleanBrief.statusTone).toBe("ok");
    // Without a rule nobody checked what the agent did.
    expect(cleanBrief.statusLabel).toBe("Actions not checked");
    expect(cleanBrief.headline).not.toMatch(/clean|healthy/i);
    expect(cleanBrief.actions[0]?.command).toContain("habaki check");
  });

  it("embeds Token & Cost Economics and Local Coding Agents comparison panels cleanly", () => {
    const localReport: ScanReport = {
      schemaVersion: 1,
      generatedAt: "2026-12-09T12:00:00Z",
      source: "local",
      summary: {
        tracesScanned: 12,
        tracesClosed: 12,
        tracesSkippedInFlight: 0,
        telemetryMode: "full_io",
        clustersFound: 0,
        unclusteredTraces: 12,
        quarantinedTraces: 0,
        truncationCount: 0,
        cost: {
          totalInputTokens: 420_000,
          totalCachedInputTokens: 280_000,
          totalOutputTokens: 18_000,
          cacheHitRatePct: 66.7,
          estimatedTotalUsd: 0.72,
          estimatedCacheSavingsUsd: 0.76,
          estimatedRetryWasteUsd: null,
          estimatedSchemaOverheadUsd: null,
          estimatedToolResultContextUsd: 0.04,
          pricedTraceCount: 12,
          unpricedModels: [],
          byModel: [
            {
              model: "claude-sonnet-4-20250514",
              traceCount: 7,
              inputTokens: 250_000,
              cachedInputTokens: 180_000,
              outputTokens: 10_000,
              estimatedUsd: 0.41,
              rateSource: "builtin_list_rate",
            },
            {
              model: "gpt-5-codex",
              traceCount: 5,
              inputTokens: 170_000,
              cachedInputTokens: 100_000,
              outputTokens: 8_000,
              estimatedUsd: 0.31,
              rateSource: "builtin_list_rate",
            },
          ],
        },
        byAgentSource: [
          {
            source: "claude_code",
            traceCount: 7,
            toolCallCount: 42,
            errorCount: 1,
            totalBytes: 180_000,
            estimatedUsd: 0.41,
            medianTraceMs: 14_200,
          },
          {
            source: "codex",
            traceCount: 5,
            toolCallCount: 31,
            errorCount: 0,
            totalBytes: 112_000,
            estimatedUsd: 0.31,
            medianTraceMs: 11_500,
          },
        ],
      },
      toolsObserved: [],
      bloatHotspots: [],
      toolReliabilityHotspots: [],
      empiricalSecurityFindings: [],
      clusters: [],
    };
    const html = renderHtmlReport(localReport);
    expect(html).toContain("All Local Agents");
    expect(html).toContain("costEconomicsSection");
    expect(html).toContain("localAgentsSection");
    expect(html).toContain("claude-sonnet-4-20250514");
    expect(html).toContain("gpt-5-codex");
  });

  it("ships accessible keyboard navigation, inert closed guide drawer, and responsive anti-overflow rules", () => {
    const report: ScanReport = {
      schemaVersion: 1,
      generatedAt: "2026-12-15T12:00:00Z",
      source: "file",
      summary: {
        tracesScanned: 4,
        tracesClosed: 4,
        tracesSkippedInFlight: 0,
        telemetryMode: "full_io",
        clustersFound: 0,
        unclusteredTraces: 4,
        quarantinedTraces: 0,
        truncationCount: 0,
      },
      toolsObserved: [
        {
          canonicalToolKey: "mcp__slack__post_message",
          callCount: 4,
          errorCount: 1,
          totalBytes: 400,
          p50Bytes: 100,
          p95Bytes: 120,
          p50Ms: 80,
          p95Ms: 140,
          policy: { sideEffect: "unknown", verified: false },
          advisoryHints: [],
        },
      ],
      bloatHotspots: [],
      toolReliabilityHotspots: [],
      empiricalSecurityFindings: [],
      clusters: [],
    };
    const html = renderHtmlReport(report);

    // Closed Guide drawer is non-focusable and properly announced as a modal dialog
    expect(html).toContain('id="guideDrawer" role="dialog" aria-modal="true" aria-labelledby="guideTitle" aria-hidden="true" inert');
    expect(html).toContain('id="guideBtn" type="button" aria-expanded="false" aria-controls="guideDrawer"');
    expect(html).toContain("visibility: hidden;");

    // Semantic tabs/tabpanels, skip link, theme button accessibility, and modifier-key guards
    expect(html).toContain('href="#mainContent"');
    expect(html).toContain('id="tab-overview" data-tab="overview" role="tab" aria-selected="true" aria-controls="view-overview"');
    expect(html).toContain('id="view-tools" class="view" role="tabpanel" aria-labelledby="tab-tools"');
    expect(html).toContain('id="themeBtn" type="button" aria-label="Switch to dark theme" aria-pressed="false"');
    expect(html).toContain("color-scheme: light;");
    expect(html).toContain("color-scheme: dark;");
    expect(html).toContain("e.ctrlKey || e.metaKey || e.altKey");
    expect(html).toContain('class="row-toggle" type="button" aria-expanded=');
    expect(html).toContain('<button class="posture-col" type="button"');

    // Responsive anti-overflow & badge spacing rules
    expect(html).toMatch(/\.nav-item\s*\{[^}]*gap:\s*8px;/);
    expect(html).toContain(".kpi-strip, .kpi-strip.cols-3 { grid-template-columns: repeat(2, minmax(0, 1fr));");
    expect(html).toContain(".split-60-40, .auto-split, .row-detail { grid-template-columns: minmax(0, 1fr); }");
    expect(html).toMatch(/\.seg-group\s*\{[^}]*flex-wrap:\s*wrap;/);
    expect(html).toContain("container-type: inline-size;");
    expect(html).toContain("max-width: 100cqi;");
    expect(html).toContain('<span class="tag wrap">');

    // Offline CSP and zero external assets preserved
    expect(html).toContain("default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:;");
    expect(html).not.toMatch(/<(?:script|link|img)[^>]+https?:\/\//i);

    // Modal inertness on background shell/skip-link and Tab focus capture
    expect(html).toContain('document.querySelectorAll(".shell, .skip-link")');
    expect(html).toContain("if (!drawer.contains(document.activeElement))");
  });

  it("keeps zero-trace file reports offline-accurate in brief and HTML, and escapes untrusted projectedLatencyDropPct", () => {
    const emptyFileReport: ScanReport = {
      schemaVersion: 1,
      generatedAt: "2026-12-15T12:00:00Z",
      source: "file",
      summary: {
        tracesScanned: 0,
        tracesClosed: 0,
        tracesSkippedInFlight: 0,
        telemetryMode: "full_io",
        clustersFound: 0,
        unclusteredTraces: 0,
        quarantinedTraces: 0,
        truncationCount: 0,
      },
      toolsObserved: [],
      bloatHotspots: [],
      toolReliabilityHotspots: [],
      empiricalSecurityFindings: [],
      clusters: [],
    };
    const brief = buildExecutiveBrief(emptyFileReport);
    expect(brief.statusLabel).toBe("No Traces");
    expect(brief.headline).toBe("No supported traces found in this export.");
    expect(brief.plainSummary).not.toContain("local agent directories");
    expect(brief.actions.map((a) => a.command).join("\n")).not.toContain("habaki scan --since 30d");

    const html = renderHtmlReport(emptyFileReport);
    expect(html).toContain("No supported traces found in this export.");
    expect(html).not.toContain("habaki scan --since 30d --open");
    expect(html).toContain("const isLocalSource = LOCAL_SOURCES.has(REPORT.source);");
    expect(html).toContain("Number.isFinite(Number(lat.projectedLatencyDropPct))");
  });

  it.skipIf(process.platform === "win32")("keeps reports private, including overwritten files and new parent directories", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "habaki-html-mode-"));
    tmpDirs.push(tmp);
    const mode = async (name: string) => (await stat(path.join(tmp, name))).mode & 0o777;
    const jsonPath = path.join(tmp, "report.json");
    expect(await runCli(["scan", "--file", "examples/demo-traces.json", "--offline", "--no-config", "--out", jsonPath])).toBe(0);
    const report = await readScanReport(jsonPath);

    const previous = process.umask(0);
    try {
      await writeHtmlReport(report, path.join(tmp, "new/nested/report.html"));
    } finally {
      process.umask(previous);
    }
    expect([await mode("new"), await mode("new/nested"), await mode("new/nested/report.html")]).toEqual([0o700, 0o700, 0o600]);

    // Overwriting is still allowed, but an earlier world-readable report becomes private.
    const existing = path.join(tmp, "existing.html");
    await writeFile(existing, "old ".repeat(1_000_000));
    await chmod(existing, 0o644);
    await chmod(tmp, 0o755);
    await writeHtmlReport(report, existing);
    expect(await readFile(existing, "utf8")).toBe(renderHtmlReport(report));
    expect(await mode("existing.html")).toBe(0o600);
    expect(await mode(".")).toBe(0o755);
  });
});
