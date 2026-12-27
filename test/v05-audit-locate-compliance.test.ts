import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { formatDoctorReport, runDoctorCheck } from "../src/analyze/doctor.js";
import { formatLocateResult, locateTraceEvents } from "../src/analyze/locate.js";
import { analyzeTraces } from "../src/analyze/pipeline.js";
import {
  auditCatalogFile,
  auditToolSchemas,
  formatSchemaAuditMarkdown,
  formatSchemaAuditText,
  normalizeRawToolCatalog,
} from "../src/analyze/schema-audit.js";
import { runCli } from "../src/cli.js";
import { emptyConfig, loadHabakiConfig } from "../src/config.js";
import {
  buildComplianceEvidencePack,
  formatComplianceMarkdown,
  formatComplianceText,
} from "../src/emit/compliance.js";
import { buildExecutiveBrief } from "../src/emit/brief.js";
import { renderHtmlReport } from "../src/emit/html.js";
import { buildInitConfig } from "../src/emit/init-config.js";
import { formatScanSummary, readScanReport } from "../src/emit/report.js";
import { loadTracesFromFile } from "../src/ingest/file.js";

const tmpDirs: string[] = [];

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("v0.5.0 — Cluster Honesty, Daily Activity, Config Pricing Merge, Locate, Schema-Audit & Compliance", () => {
  it("does not grant readiness credit or passing controls for missing trace evidence", async () => {
    const config = emptyConfig();
    const empty = buildComplianceEvidencePack({ report: analyzeTraces([], { source: "file", config }) });
    expect(empty.readinessSummary).toMatchObject({
      passingControls: 0, readinessScorePct: 0, policyCoveragePct: 0, overallStatus: "WARN",
    });
    expect(empty.vantaDrataTests.every(t => t.status === "WARN")).toBe(true);
    expect(formatComplianceMarkdown(empty)).toContain("Insufficient evidence");

    const { traces } = await loadTracesFromFile("examples/demo-traces.json", config);
    const report = analyzeTraces(traces, { source: "file", config });
    const clean = { ...report, empiricalSecurityFindings: [] };
    const ioControls = (r: typeof report) => buildComplianceEvidencePack({ report: r }).controls
      .filter(c => c.criteria.includes("CC6.3") || c.criteria.includes("CC6.5"));
    expect(ioControls(clean).map(c => c.status)).toEqual(["PASS", "PASS"]);
    for (const mode of ["metadata_only", "mixed"] as const) {
      report.summary.telemetryMode = mode;
      expect(ioControls(clean).map(c => c.status)).toEqual(["WARN", "WARN"]);
      expect(ioControls(clean).every(c => c.metrics.insufficientEvidence)).toBe(true);
      expect(ioControls(report).some(c => c.status === "FAIL")).toBe(true);
    }
  });

  it("separates repeatable workflows from exploratory shell clusters, avoids StructuredOutput CONST bloat, and computes dailyActivity", async () => {
    const demoPath = path.resolve("examples/demo-traces.json");
    const loaded = await loadTracesFromFile(demoPath, emptyConfig());
    expect(loaded.traces.length).toBe(8);
    expect(loaded.traces[0]!.sourceFilePath).toBe(demoPath);

    const report = analyzeTraces(loaded.traces, {
      source: "file",
      config: emptyConfig(),
      minRuns: 3,
    });

    // Multi-day UTC activity trend
    expect(report.summary.dailyActivity).toBeDefined();
    expect(report.summary.dailyActivity!.length).toBe(5);
    expect(report.summary.dailyActivity!.map((d) => d.date)).toEqual([
      "2026-12-01",
      "2026-12-02",
      "2026-12-03",
      "2026-12-04",
      "2026-12-05",
    ]);

    // 1 real repeatable PR triage workflow + 1 exploratory Bash session cluster
    const compilable = report.clusters.filter((c) => c.clusterKind === "compilable_workflow");
    const exploratory = report.clusters.filter((c) => c.clusterKind === "exploratory_session");
    expect(compilable.length).toBe(1);
    expect(exploratory.length).toBe(1);

    // Repeatable workflow retains projected speedup; exploratory suppresses misleading projections
    expect(compilable[0]!.latency.projectedLatencyDropPct).not.toBeNull();
    expect(compilable[0]!.latency.projectedLatencyDropPct!).toBeGreaterThan(70);
    expect(exploratory[0]!.latency.projectedLatencyDropPct).toBeNull();
    expect(exploratory[0]!.latency.projectedToolCriticalPathMs).toBeNull();
    expect(exploratory[0]!.clusterKindReason).toBe("opaque_shell_without_dataflow");

    // CLI summary separates the two sections cleanly
    const text = formatScanSummary(report);
    expect(text).toContain("Discovered Workflow Clusters:");
    expect(text).toContain("Exploratory Session Patterns (1, diagnostic only, not compilable):");

    // HTML workbench renders daily chart + exploratory patterns split + locate cmd chips
    const html = renderHtmlReport(report);
    expect(html).toContain("Daily Tool Activity");
    expect(html).toContain("EXPLORATORY PATTERNS");
    expect(html).toContain("habaki locate");
  });

  it("ignores StructuredOutput terminal payload fields as tool inputs and marks StructuredOutput-only clusters exploratory", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "habaki-v05-so-"));
    tmpDirs.push(tmp);
    const traceFile = path.join(tmp, "so.json");
    const traces = [1, 2, 3].map((i) => ({
      traceId: `aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa${i}`,
      input: `summarize ${i}`,
      observations: [
        {
          id: `t-${i}`,
          traceId: `aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa${i}`,
          type: "TOOL",
          name: "StructuredOutput",
          startTime: `2026-12-06T10:0${i}:00.000Z`,
          endTime: `2026-12-06T10:0${i}:01.000Z`,
          input: {
            summary: `Unique prose summary ${i}`,
            staticTag: "never_mint_const_placeholder",
            nested: { bullet: `Item ${i}` },
          },
          output: { ok: true },
        },
      ],
    }));
    await writeFile(traceFile, JSON.stringify(traces), "utf8");
    const loaded = await loadTracesFromFile(traceFile, emptyConfig());
    const report = analyzeTraces(loaded.traces, { source: "file", config: emptyConfig(), minRuns: 3 });

    expect(report.clusters).toHaveLength(1);
    expect(report.clusters[0]!.clusterKind).toBe("exploratory_session");
    expect(report.clusters[0]!.clusterKindReason).toBe("terminal_output_only");
    expect(report.clusters[0]!.constantPlaceholders).toHaveLength(0);
    expect(report.clusters[0]!.slots[0]!.bindings).toHaveLength(0);
  });

  it("preserves existing pricing on habaki init --merge and surfaces advisory notes for unpricedModels", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "habaki-v05-init-"));
    tmpDirs.push(tmp);

    const existingCfg = {
      version: 1 as const,
      tools: { custom_read: { sideEffect: "read_only" as const, verified: true } },
      pricing: {
        "custom-model-x": { inputPer1M: 2.5, cachedInputPer1M: 0.25, outputPer1M: 10 },
      },
    };
    const fakeReport = {
      schemaVersion: 1 as const,
      generatedAt: "2026-12-09T00:00:00.000Z",
      source: "file" as const,
      summary: {
        tracesScanned: 1,
        tracesClosed: 1,
        tracesSkippedInFlight: 0,
        telemetryMode: "full_io" as const,
        clustersFound: 0,
        unclusteredTraces: 1,
        quarantinedTraces: 0,
        truncationCount: 0,
        cost: {
          totalInputTokens: 1000,
          totalCachedInputTokens: 0,
          totalOutputTokens: 100,
          cacheHitRatePct: 0,
          estimatedTotalUsd: null,
          estimatedCacheSavingsUsd: null,
          estimatedRetryWasteUsd: null,
          estimatedSchemaOverheadUsd: null,
          estimatedToolResultContextUsd: null,
          pricedTraceCount: 0,
          unpricedModels: ["custom-model-x", "mystery-model-9"],
          byModel: [],
        },
      },
      toolsObserved: [],
      bloatHotspots: [],
      toolReliabilityHotspots: [],
      empiricalSecurityFindings: [],
      clusters: [],
    };

    const res = buildInitConfig({ report: fakeReport, existing: existingCfg });
    expect(res.config.pricing).toEqual(existingCfg.pricing);
    expect(res.advisoryNotes.some((n) => n.includes("mystery-model-9"))).toBe(true);
    expect(res.advisoryNotes.some((n) => n.includes("custom-model-x"))).toBe(false);
  });

  it("habaki locate pinpoints exact sessions/turns for findings, errors, and truncation while refusing --out/--html", async () => {
    const demoPath = path.resolve("examples/demo-traces.json");
    const loaded = await loadTracesFromFile(demoPath, emptyConfig());

    const credLoc = locateTraceEvents(loaded.traces, emptyConfig(), {
      finding: "embedded_url_userinfo",
    });
    expect(credLoc.totalMatches).toBe(1);
    expect(credLoc.matches[0]!.traceId).toBe("22222222-2222-4222-8222-222222222201");
    expect(credLoc.matches[0]!.canonicalToolKey).toBe("Bash");
    expect(credLoc.matches[0]!.sourceFilePath).toBe(demoPath);

    const jqLoc = locateTraceEvents(loaded.traces, emptyConfig(), {
      finding: "jq_env_or_file_access",
    });
    expect(jqLoc.totalMatches).toBe(1);

    const piiLoc = locateTraceEvents(loaded.traces, emptyConfig(), {
      finding: "secret_or_pii_flow",
    });
    expect(piiLoc.totalMatches).toBe(1);
    expect(piiLoc.matches[0]!.traceId).toBe("33333333-3333-4333-8333-333333333301");

    const timeoutLoc = locateTraceEvents(loaded.traces, emptyConfig(), {
      error: "timeout",
    });
    expect(timeoutLoc.totalMatches).toBe(1);

    const truncLoc = locateTraceEvents(loaded.traces, emptyConfig(), {
      truncated: true,
    });
    expect(truncLoc.totalMatches).toBe(2);

    // CLI refuses --out and --html to protect local path/session privacy
    expect(
      await runCli(["locate", "--file", demoPath, "--finding", "any", "--out", "/tmp/leak.txt"]),
    ).toBe(1);
    expect(
      await runCli(["locate", "--file", demoPath, "--finding", "any", "--html", "/tmp/leak.html"]),
    ).toBe(1);
    expect(
      await runCli(["locate", "--file", demoPath, "--finding", "embedded_url_userinfo"]),
    ).toBe(0);
  });

  it("habaki schema-audit grades MCP tool catalogs, detects contradictory/unbounded surfaces, and enforces --fail-below", async () => {
    const catalogPath = path.resolve("examples/demo-mcp-catalog.json");
    const audit = await auditCatalogFile(catalogPath);

    expect(audit.totals.toolCount).toBe(12);
    expect(audit.totals.totalBytes).toBeGreaterThan(5_000);
    expect(audit.findings.some((f) => f.kind === "contradictory_read_only_hint")).toBe(true);
    expect(audit.findings.some((f) => f.kind === "unbounded_shell_or_code_param")).toBe(true);
    expect(audit.findings.some((f) => f.kind === "unbounded_url_or_path_param")).toBe(true);
    expect(audit.findings.some((f) => f.kind === "missing_mcp_annotations")).toBe(true);
    expect(audit.findings.some((f) => f.kind === "verbose_tool_description")).toBe(true);
    expect(["C", "D", "F"]).toContain(audit.grade);

    expect(formatSchemaAuditText(audit)).toContain("habaki schema-audit");
    expect(formatSchemaAuditMarkdown(audit)).toContain("# Tool schema costs and safety annotations");

    // Clean, lean catalog gets Grade A
    const cleanAudit = auditToolSchemas(
      normalizeRawToolCatalog({
        tools: [
          {
            name: "get_status",
            description: "Return service health.",
            inputSchema: { type: "object", properties: { service: { type: "string", enum: ["api", "db"] } } },
            annotations: { readOnlyHint: true, destructiveHint: false },
          },
        ],
      }),
      { source: "catalog" },
    );
    expect(cleanAudit.grade).toBe("A");
    expect(cleanAudit.score).toBe(100);

    // CLI E2E + --fail-below CI gate
    const tmp = await mkdtemp(path.join(os.tmpdir(), "habaki-v05-schema-"));
    tmpDirs.push(tmp);
    const outJson = path.join(tmp, "schema-audit.json");
    expect(await runCli(["schema-audit", "--catalog", catalogPath, "--out", outJson])).toBe(0);
    expect(await runCli(["schema-audit", "--catalog", catalogPath, "--fail-below", "A"])).toBe(1);
    const saved = JSON.parse(await readFile(outJson, "utf8")) as { grade: string; totals: { toolCount: number } };
    expect(saved.totals.toolCount).toBe(12);
  });

  it("habaki compliance emits zero-PII SOC 2 / ISO 42001 readiness evidence + Vanta/Drata custom test JSON", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "habaki-v05-comp-"));
    tmpDirs.push(tmp);

    const demoPath = path.resolve("examples/demo-traces.json");
    const catalogPath = path.resolve("examples/demo-mcp-catalog.json");
    const reportPath = path.join(tmp, "report.json");
    const schemaPath = path.join(tmp, "schema.json");
    const compDir = path.join(tmp, "compliance");

    expect(await runCli(["scan", "--file", demoPath, "--offline", "--out", reportPath])).toBe(0);
    expect(await runCli(["schema-audit", "--catalog", catalogPath, "--out", schemaPath])).toBe(0);

    // Before verification/contracts, compliance pack fails strict CI gate (--fail-on-fail)
    const exitCode = await runCli([
      "compliance",
      "--report",
      reportPath,
      "--schema-audit",
      schemaPath,
      "--org",
      "Acme Engineering",
      "--out",
      compDir,
      "--fail-on-fail",
    ]);
    expect(exitCode).toBe(1);

    const md = await readFile(path.join(compDir, "compliance-summary.md"), "utf8");
    const vanta = JSON.parse(await readFile(path.join(compDir, "vanta-drata-tests.json"), "utf8")) as Array<{
      testId: string;
      status: string;
    }>;
    const full = JSON.parse(await readFile(path.join(compDir, "compliance-evidence.json"), "utf8")) as {
      disclaimer: string;
      controls: Array<{ testId: string }>;
    };

    expect(md).toContain("Acme Engineering");
    expect(md).toContain("not a licensed CPA firm");
    expect(md).toContain("CC6.1");
    expect(md).toContain("CC8.1");
    expect(vanta.length).toBe(6);
    expect(full.controls.length).toBe(6);

    // Strict zero-PII verification: none of the demo credentials, URLs, or emails leaked!
    const combined = md + JSON.stringify(vanta) + JSON.stringify(full);
    expect(combined).not.toContain("demo_user");
    expect(combined).not.toContain("demo_pass");
    expect(combined).not.toContain("staging.example.test");
    expect(combined).not.toContain("alice.owner@northwind.example");

    // Direct API formatter coverage
    const report = await readScanReport(reportPath);
    const pack = buildComplianceEvidencePack({ report, organization: "Acme" });
    expect(formatComplianceText(pack)).toContain("habaki compliance");
    expect(formatComplianceMarkdown(pack)).toContain("Control Evaluation Matrix");

    // Verify loadHabakiConfig still handles merged pricing cleanly end-to-end
    const cfgPath = path.join(tmp, "habaki.config.json");
    await writeFile(
      cfgPath,
      JSON.stringify({
        version: 1,
        tools: {},
        pricing: { "demo-custom": { inputPer1M: 1, outputPer1M: 4 } },
      }),
      "utf8",
    );
    expect(
      await runCli(["init", "--from-report", reportPath, "--merge", cfgPath, "--out", cfgPath]),
    ).toBe(0);
    const merged = await loadHabakiConfig(cfgPath);
    expect(merged.pricing?.["demo-custom"]).toEqual({ inputPer1M: 1, outputPer1M: 4 });
  });

  it("classifies all-residual_llm clusters without causal dataflow as exploratory_session and enriches brief + HTML for all knowledge levels", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "habaki-v051-polish-"));
    tmpDirs.push(tmp);
    const traceFile = path.join(tmp, "ad-hoc-reads.json");

    // 3 ad-hoc coding traces where the AI picks completely different files each run (no causal dataflow)
    const files = ["src/alpha.ts", "src/beta.ts", "src/gamma.ts"];
    const prompts = ["explain authentication", "summarize retry logic", "check database pool"];
    const traces = [0, 1, 2].map((i) => ({
      traceId: `bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb0${i}`,
      input: prompts[i],
      observations: [
        {
          id: `g-${i}`,
          traceId: `bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb0${i}`,
          type: "GENERATION",
          model: i === 0 ? "custom-unpriced-model" : "claude-sonnet-4-20250514",
          startTime: `2026-12-0${i + 1}T10:00:00.000Z`,
          endTime: `2026-12-0${i + 1}T10:00:05.000Z`,
          usage: { input: 20_000, output: 800, cachedInput: 15_000 },
        },
        {
          id: `r-${i}`,
          traceId: `bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb0${i}`,
          type: "TOOL",
          name: "Read",
          startTime: `2026-12-0${i + 1}T10:00:05.000Z`,
          endTime: `2026-12-0${i + 1}T10:00:05.040Z`,
          input: { file_path: files[i], limit: (i + 1) * 50 },
          output: { text: `contents of ${files[i]}` },
        },
        {
          id: `s-${i}`,
          traceId: `bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb0${i}`,
          type: "TOOL",
          name: "StructuredOutput",
          startTime: `2026-12-0${i + 1}T10:00:08.000Z`,
          endTime: `2026-12-0${i + 1}T10:00:08.010Z`,
          input: { answer: `Summary ${i}` },
          output: { ok: true },
        },
      ],
    }));
    await writeFile(traceFile, JSON.stringify(traces), "utf8");
    const loaded = await loadTracesFromFile(traceFile, emptyConfig());
    const report = analyzeTraces(loaded.traces, { source: "local", config: emptyConfig(), minRuns: 3 });

    // All-residual_llm Read -> StructuredOutput MUST be exploratory_session with no bogus speedup/savings!
    expect(report.clusters).toHaveLength(1);
    const c = report.clusters[0]!;
    expect(c.clusterKind).toBe("exploratory_session");
    expect(c.clusterKindReason).toBe("llm_driven_without_dataflow");
    expect(c.enforcedTier).toBe("not_compilable");
    expect(c.latency.projectedLatencyDropPct).toBeNull();
    expect(c.latency.projectedToolCriticalPathMs).toBeNull();
    expect(c.cost?.projectedSavingsPer1kRunsUsd).toBeNull();

    // CLI summary clearly distinguishes 0 compilable workflows + 1 exploratory
    const summary = formatScanSummary(report);
    expect(summary).toContain("Clusters: 0 (+1 exploratory)");
    expect(summary).toContain("The model chose new arguments at each step.");

    // Executive brief provides 3-pillar health scorecard and actionable copyable commands
    const demoLoaded = await loadTracesFromFile(path.resolve("examples/demo-traces.json"), emptyConfig());
    const demoReport = analyzeTraces(demoLoaded.traces, { source: "local", config: emptyConfig(), minRuns: 3 });
    const demoBrief = buildExecutiveBrief(demoReport);
    expect(demoBrief.healthPillars).toHaveLength(3);
    expect(demoBrief.healthPillars.map((p) => p.id)).toEqual(["efficiency", "reliability", "security"]);
    expect(demoBrief.actions.length).toBeGreaterThan(0);
    expect(demoBrief.actions.every((a) => typeof a.command === "string" && a.command.length > 0)).toBe(true);
    expect(demoBrief.actions.some((a) => a.command!.includes("habaki locate"))).toBe(true);

    // HTML workbench embeds Guide Drawer, Posture Summary, unpriced daily hatch, plain-English bindings & fix hints
    const html = renderHtmlReport(report);
    expect(html).toContain("How to Read This Report");
    expect(html).toContain('id="guideDrawer"');
    expect(html).toContain("POSTURE SUMMARY");
    expect(html).toContain("habakiHatch");
    expect(html).toContain("AI-chosen");
    expect(html).toContain("EXPLORATORY PATTERNS");
    expect(html).toContain("habaki compliance --report report.json --out ./evidence");
    expect(html).toContain("RULE_FIXES");
  });

  it("supports habaki demo, per-command --help, and concise default CLI brief with --verbose opt-in", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "habaki-v06-cli-"));
    tmpDirs.push(tmp);
    const demoHtml = path.join(tmp, "demo.html");
    const demoJson = path.join(tmp, "demo.json");

    expect(await runCli(["demo", "--html", demoHtml, "--out", demoJson])).toBe(0);
    expect(await runCli(["doctor", "--help"])).toBe(0);
    expect(await runCli(["scan", "--help"])).toBe(0);
    expect(await runCli(["locate", "--help"])).toBe(0);
    expect(await runCli(["schema-audit", "--help"])).toBe(0);

    const html = await readFile(demoHtml, "utf8");
    expect(html).toContain("habaki-report-data");
    expect(html).toContain("WHAT TO FIX FIRST");
    const rep = await readScanReport(demoJson);
    expect(rep.summary.tracesClosed).toBeGreaterThan(0);

    // habaki doctor probes all 7 local coding agents cleanly in an isolated env
    const fakeHome = path.join(tmp, "empty-home");
    const doc = await runDoctorCheck({
      cwd: tmp,
      since: "30d",
      env: {
        HOME: fakeHome,
        CLAUDE_CONFIG_DIR: path.join(fakeHome, ".claude"),
        CODEX_HOME: path.join(fakeHome, ".codex"),
        FACTORY_HOME: path.join(fakeHome, ".factory"),
        ANTIGRAVITY_HOME: path.join(fakeHome, ".antigravity"),
        GEMINI_CLI_HOME: path.join(fakeHome, ".gemini"),
        XDG_DATA_HOME: path.join(fakeHome, ".local/share"),
        CURSOR_DATA_DIR: path.join(fakeHome, ".cursor"),
      },
    });
    expect(doc.agents).toHaveLength(7);
    expect(doc.cwdConfigPath).toBeNull();
    const docText = formatDoctorReport(doc);
    expect(docText).toContain("Local Environment Check");
    expect(docText).toContain("Factory Droid");
    expect(docText).toContain("Antigravity");
    expect(docText).toContain("habaki demo --open");
    expect(docText).toContain("last 30d");
    expect(docText).not.toContain("last 14d");
    expect(docText).toContain("habaki init --preset auto --from-report report.json");
    expect(doc.agents.every(agent => !agent.found)).toBe(true);
    expect(formatDoctorReport({ ...doc, since: "2026-12-01" })).toContain("since 2026-12-01");
    await expect(runDoctorCheck({ since: "invalid-window" })).rejects.toThrow(/Invalid --since/);

    // Verify polished locate & schema-audit editorial formatters
    const locOut = formatLocateResult(
      locateTraceEvents(
        (await loadTracesFromFile(path.resolve("examples/demo-traces.json"), emptyConfig())).traces,
        emptyConfig(),
        { finding: "embedded_url_userinfo" },
      ),
    );
    expect(locOut).toContain("habaki locate");
    expect(locOut).toContain("Local Session Drilldown");
    expect(locOut).toContain("Standard output only");
  });
});
