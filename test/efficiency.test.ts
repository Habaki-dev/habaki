import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { attachEfficiency } from "../src/analyze/efficiency.js";
import { analyzeTraces } from "../src/analyze/pipeline.js";
import { runCli } from "../src/cli.js";
import { emptyConfig } from "../src/config.js";
import { buildContractFileFromReport } from "../src/emit/contract.js";
import { buildExecutiveBrief } from "../src/emit/brief.js";
import { diffScanReports, formatReportDiff } from "../src/emit/diff.js";
import { formatCliBrief } from "../src/emit/report.js";
import { normalizeTraceBundle, type RawTraceBundle } from "../src/ingest/normalizer.js";
import type { NormalizedTrace } from "../src/ir/trace.js";
import { handleMcpRequest } from "../src/mcp/server.js";

const config = emptyConfig();
const raw = (JSON.parse(readFileSync("examples/demo-traces.json", "utf8")) as RawTraceBundle[])
  .filter(t => t.name === "pr-triage-routine");
const traces = raw.map((t, i) => {
  const row = normalizeTraceBundle(t, config);
  row.tags = ["triage", "case:t" + (i + 1)];
  return row;
});
const training = analyzeTraces(traces, { source: "file", config });
const contract = buildContractFileFromReport(training, {
  selectorTags: ["triage"],
  outcome: { canonicalToolKey: "mcp__slack__post_message", requiredArgPath: "issue_id", successPath: "$.ok" },
});
function measure(batch: NormalizedTrace[], rules = contract) {
  const report = analyzeTraces(batch, { source: "file", config });
  attachEfficiency(report, batch, rules, config);
  return report;
}
const base = measure(traces);
const copy = () => structuredClone(traces);
const fresh = () => copy().map(t => ({ ...t, traceId: t.traceId + "-copy" }));

describe("Cost per verified completion", () => {
  it("distinguishes an absent action from a tool error in the report summary", () => {
    const cases = copy();
    cases[0]!.steps.pop();
    const summary = () => buildExecutiveBrief(measure(cases)).plainSummary;
    expect(summary()).toContain("The required action is missing from 1 eligible case.");
    expect(summary()).toContain("11 recorded tool calls showed no errors");
    expect(summary()).not.toContain("completed sessions");
    cases[1]!.status = "timeout";
    expect(summary()).toContain("Confirm delivery");
    cases[2]!.steps.at(-1)!.isError = true;
    expect(summary()).not.toContain("showed no errors");
    expect(buildExecutiveBrief(base).plainSummary).toContain("Every eligible case");
    expect(buildExecutiveBrief(measure(traces.map(t => ({ ...t, tags: [] })))).plainSummary).toContain("case labels");
  });

  it("keeps file-based next steps on the chosen export without directing users to scan personal sessions", () => {
    const guide = formatCliBrief(training);
    expect(guide).toContain("habaki protect --demo");
    expect(guide).toContain("habaki protect --file traces.json --out ./review");
    expect(guide).toContain("--html report.html");
    const reviewed = formatCliBrief(base, { htmlPath: "ready.html" });
    expect(reviewed).toContain("--format markdown");
    expect(reviewed).not.toContain("--strict-warnings");
    expect(reviewed).not.toContain("--html report.html");
    const emptyFile = formatCliBrief(analyzeTraces([], { source: "file", config }));
    expect(emptyFile).toContain("No supported traces found in this export.");
    expect(emptyFile).toContain("habaki protect --demo");
    expect(emptyFile).not.toMatch(/--since 30d|--html report\.html|claude-work/);
    expect(guide + reviewed + emptyFile).not.toMatch(/habaki --open|habaki scan --verbose|habaki locate --finding any/);
  });

  it("charges failed and skipped attempts, excludes ineligible cases, and counts overlapping rules once", () => {
    const batch = copy();
    batch[0]!.steps = [];
    batch.push({ ...fresh()[0]!, tags: ["draft"] });
    const twice = structuredClone(contract);
    twice.contracts.push({ ...twice.contracts[0]!, contractId: "second" });
    const e = measure(batch, twice).summary.efficiency!;
    expect(e).toMatchObject({ eligible: 4, succeeded: 3, failed: 1, pricedAttempts: 4 });
    expect(e.estimatedTotalUsd).toBe(base.summary.cost?.estimatedTotalUsd);
    expect(e.usdPerCompletion).toBeCloseTo(0.6102);
    expect(JSON.stringify(e)).not.toMatch(/case:t|triage|ENG-/);
    const stopped = copy().map(t => ({ ...t, steps: t.steps.slice(0, -1) }));
    const after = measure(stopped);
    expect(after.summary.efficiency?.usdPerCompletion).toBeNull();
    const diff = diffScanReports(base, after);
    expect(diff.regressionReasons).toContain("completion_rate_dropped");
    expect(diff.efficiency.changePct).toBeNull();
    expect(formatReportDiff(diff, "markdown")).toContain("4/4 → 0/4");
    expect(formatCliBrief(after)).toContain("0/4 completed");
    expect(formatCliBrief(after)).toContain("0/4 required outcomes verified");
    expect(formatCliBrief(after)).not.toContain("Healthy Baseline");
    const excluded = measure(traces.map(t => ({ ...t, tags: ["draft"] })));
    expect(formatCliBrief(excluded)).toContain("No cases matched");
  });

  it("separates volume, total budgets and token inflation on a matched suite", () => {
    const more = measure([...traces, ...fresh().reverse()]);
    expect(diffScanReports(base, more).hasRegressions).toBe(false);
    expect(diffScanReports(base, more).efficiency.changePct).toBe(0);
    expect(diffScanReports(base, more, { maxTotalUsd: 2 }).regressionReasons).toEqual(["total_budget_exceeded"]);
    const costly = copy();
    for (const t of costly) {
      t.totals.inputTokens *= 2;
      t.totals.outputTokens *= 2;
      t.totals.cachedInputTokens *= 2;
    }
    const diff = diffScanReports(base, measure(costly));
    expect(diff.regressionReasons).toContain("cost_increase:+100%");
    expect(formatReportDiff(diff)).toContain("Cost per completion");
    const untargeted = analyzeTraces([...traces, ...fresh()], { source: "file", config });
    expect(diffScanReports(training, untargeted).hasRegressions).toBe(false);
    expect(diffScanReports(training, untargeted).efficiency.unit).toBe("priced session");
  });

  it("blocks missing cases and reports changed proportions or missing labels", () => {
    expect(diffScanReports(base, measure(traces.slice(1))).regressionReasons).toContain("evaluation_cases_missing");
    const extra = measure([...traces, fresh()[0]!]);
    expect(diffScanReports(base, extra).efficiency.limitations.join()).toContain("mix changed");
    const unlabelled = measure(traces.map(t => ({ ...t, tags: ["triage"] })));
    expect(diffScanReports(base, unlabelled).regressionReasons).toContain("case_labels_lost");
    expect(diffScanReports(unlabelled, unlabelled).efficiency.changePct).toBeNull();
    expect(formatReportDiff(diffScanReports(unlabelled, unlabelled), "markdown"))
      .toContain("No regressions. Cost not compared: give each test case its own case tag, such as case:late-order.");
    const fewer = measure(traces.slice(1).map(t => ({ ...t, tags: ["triage"] })));
    expect(diffScanReports(unlabelled, fewer).regressionReasons).toContain("outcome_coverage_lost");
    const hidden = measure(traces.map(t => ({ ...t, tags: ["triage", "case:personal@example.com"] })));
    expect(hidden.summary.efficiency).toMatchObject({ caseCounts: [], hiddenCaseCounts: [4], distinctCases: 1, labeledAttempts: 4 });
    expect(JSON.stringify(hidden.summary.efficiency)).not.toContain("personal");
    expect(diffScanReports(base, hidden).regressionReasons).toContain("evaluation_cases_missing");
    expect(diffScanReports(base, training).regressionReasons).toContain("outcome_coverage_lost");
  });

  it("keeps optional cases in suite coverage and out of the outcome denominator", () => {
    const optional = { ...fresh()[0]!, tags: ["draft", "case:t5"], steps: [] };
    const approved = measure([...traces, optional]);
    expect(approved.summary.efficiency).toMatchObject({
      eligible: 4, succeeded: 4, excludedCaseCounts: [[5, 1]], usdPerCompletion: base.summary.efficiency!.usdPerCompletion,
    });
    expect(diffScanReports(approved, base).regressionReasons).toContain("evaluation_cases_missing");
    const swapped = measure([...traces, { ...optional, tags: ["draft", "case:t6"] }]);
    expect(diffScanReports(approved, swapped).regressionReasons).toContain("evaluation_cases_missing");
    const repeated = measure([...traces, ...fresh(), optional, { ...optional, traceId: "another" }]);
    expect(diffScanReports(approved, repeated).hasRegressions).toBe(false);
    expect(diffScanReports(repeated, approved).hasRegressions).toBe(false);
  });

  it("retains sub-cent precision for both completion prices and absolute budgets", () => {
    function tiny(tokens: number) {
      const batch = copy();
      for (const t of batch) {
        t.models = ["gpt-4o-mini"];
        t.totals.inputTokens = tokens;
        t.totals.outputTokens = t.totals.cachedInputTokens = 0;
      }
      return measure(batch);
    }
    const first = tiny(1), second = tiny(2);
    expect(first.summary.cost?.estimatedTotalUsd).toBe(0);
    expect(first.summary.efficiency?.usdPerCompletion).toBeGreaterThan(0);
    expect(diffScanReports(first, second, { maxTotalUsd: 0 }).regressionReasons)
      .toEqual(["total_budget_exceeded", "cost_increase:+100%"]);
  });

  it("withholds savings on missing turns, mixed pricing, unknown outcomes or changed rules", () => {
    const examples = structuredClone(raw);
    delete examples[0]!.observations[0]!.usage;
    const partial = copy();
    partial[0] = { ...normalizeTraceBundle(examples[0]!, config), tags: traces[0]!.tags };
    const missing = measure(partial);
    expect(missing.summary.efficiency).toMatchObject({ unmeteredTurns: 1, usdPerCompletion: null });
    expect(diffScanReports(base, missing, { maxTotalUsd: 10 }).regressionReasons).toContain("total_budget_unverified");
    const mixed = copy();
    mixed[0]!.usageByModel = ["claude-sonnet-4-5", "unpriced-model"].map(model => ({
      model, inputTokens: 2000, outputTokens: 1000, cachedInputTokens: 0,
      cacheCreationInputTokens: 0, cacheCreation1hTokens: 0,
    }));
    const noPrice = measure(mixed);
    expect(noPrice.summary.efficiency?.pricedTokenPct).toBeLessThan(100);
    expect(noPrice.summary.efficiency?.usdPerCompletion).toBeNull();
    const uncertain = copy();
    uncertain[0]!.steps.at(-1)!.ioTruncated = true;
    const pending = measure(uncertain);
    expect(pending.summary.efficiency?.usdPerCompletion).toBeNull();
    expect(formatCliBrief(pending)).toContain("Outcome unverified");
    const changed = structuredClone(base);
    expect(changed.summary.efficiency?.pricingBasis).toMatch(/^[0-9a-f]{64}$/);
    changed.summary.efficiency!.pricingBasis = "different-rate-card";
    expect(diffScanReports(base, changed).efficiency.limitations).toContain("Pricing basis changed.");
    changed.summary.efficiency!.pricingBasis = "custom";
    expect(diffScanReports(base, changed).efficiency.changePct).toBeNull();
    changed.summary.efficiency!.outcomeBasis = "different";
    expect(diffScanReports(base, changed).regressionReasons).toContain("outcome_rules_changed");
    expect(() => attachEfficiency(training, traces, buildContractFileFromReport(training), config)).toThrow(/version 2/);
  });

  it("distinguishes missing or invalid token counters from a reported zero", () => {
    const sample = structuredClone(raw[0]!);
    const usage = sample.observations[0]!.usage!;
    for (const value of [undefined, -1, "300", 0]) {
      Object.assign(usage, { output: value });
      const trace = normalizeTraceBundle(sample, config);
      trace.tags = traces[0]!.tags;
      const candidate = measure([trace, ...traces.slice(1)]);
      const diff = diffScanReports(base, candidate, { maxTotalUsd: 10 });
      if (value === 0) {
        expect(diff.efficiency.changePct).not.toBeNull();
        expect(diff.hasRegressions).toBe(false);
      } else {
        expect(candidate.summary.efficiency?.usdPerCompletion).toBeNull();
        expect(diff.efficiency.changePct).toBeNull();
        expect(diff.summary.estimatedTotalUsd.deltaPct).toBeNull();
        expect(diff.regressionReasons).toContain("total_budget_unverified");
      }
    }
  });

  it("exercises scan and diff options on real JSON files", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "habaki-unit-cost-"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const file = path.join(dir, "cases.json");
      const out = path.join(dir, "current.json");
      const rules = path.join(dir, "rules.json");
      await writeFile(file, JSON.stringify(raw.map((t, i) => ({ ...t, tags: traces[i]!.tags }))));
      await writeFile(rules, JSON.stringify(contract));
      expect(await runCli(["scan", "--contract", rules, "--file", file, "--no-config", "--offline", "--out", out])).toBe(0);
      expect(readFileSync(out, "utf8")).not.toContain(traces[0]!.traceId);
      const args = ["diff", out, out, "--format", "json", "--fail-on-regression"];
      expect(await runCli(args)).toBe(0);
      expect(JSON.parse(log.mock.lastCall![0]).efficiency.changePct).toBe(0);
      expect(await runCli([...args, "--max-total-usd", "0.05"])).toBe(1);
      expect(JSON.parse(log.mock.lastCall![0]).regressionReasons).toContain("total_budget_exceeded");
      expect(await runCli(["diff", out, out, "--max-total-usd", "0.05"])).toBe(1);
      expect(await runCli(["diff", out, out, "--max-total-usd", "2"])).toBe(0);
      expect(await runCli([...args, "--max-total-usd", "NaN"])).toBeGreaterThan(0);
      expect(err.mock.lastCall![0]).toContain("--max-total-usd");
      const invoke = async (name: string, params: object) => (await handleMcpRequest({
        jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: params },
      }))?.result;
      const request = { contractPath: rules, source: "file", path: file };
      expect(await invoke("habaki_scan", request)).toMatchObject({
        structuredContent: { summary: { efficiency: { succeeded: 4 } } },
      });
      expect(await invoke("habaki_diff", { beforeReportPath: out, afterReportPath: out, maxTotalUsd: 0.1 }))
        .toMatchObject({ structuredContent: { regressionReasons: ["total_budget_exceeded"] } });
      await writeFile(file, JSON.stringify({ data: [...raw, { traceId: "private-broken-row" }] }));
      for (const command of ["check", "scan"]) {
        expect(await runCli([command, "--contract", rules, "--offline", "--file", file])).toBe(1);
        expect(err.mock.lastCall![0]).toContain("Unrecognized evaluation record");
        const result = await invoke("habaki_" + command, request);
        expect(result).toMatchObject({ isError: true });
        expect(JSON.stringify(result)).not.toContain("private-broken-row");
      }
    } finally {
      vi.restoreAllMocks();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
