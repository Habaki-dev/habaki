import { describe, expect, it } from "vitest";
import { attachEfficiency } from "../src/analyze/efficiency.js";
import { analyzeTraces } from "../src/analyze/pipeline.js";
import { emptyConfig } from "../src/config.js";
import { buildContractFileFromReport } from "../src/emit/contract.js";
import { renderHtmlReport } from "../src/emit/html.js";
import { loadTracesFromFile } from "../src/ingest/file.js";
import type { EfficiencySummary } from "../src/ir/workflow.js";

const config = emptyConfig();
const outcome = { canonicalToolKey: "mcp__slack__post_message", requiredArgPath: "issue_id", successPath: "$.ok" };
const { traces } = await loadTracesFromFile("examples/demo-traces.json", config);
const cases = traces.filter(t => t.steps.at(-1)?.canonicalToolKey === outcome.canonicalToolKey);
const training = analyzeTraces(cases, { source: "file", config });
const contract = buildContractFileFromReport(training, { selectorTags: ["required"], outcome });

function evaluation() {
  const batch = structuredClone(cases);
  for (const trace of batch) trace.tags = ["required"];
  batch[0]!.steps = [];
  batch[1]!.status = "timeout";
  batch[2]!.tags = ["optional"];
  const report = analyzeTraces(batch, { source: "file", config, skippedInFlight: 2 });
  attachEfficiency(report, batch, contract, config);
  return report;
}

function panel(changes: Partial<EfficiencySummary>) {
  const report = evaluation();
  Object.assign(report.summary.efficiency!, changes);
  return renderHtmlReport(report).match(/<section id="required-outcomes"[\s\S]*?<\/section>/)![0]
    .replace(/<[^>]*>/g, "").replace(/\s+/g, " ");
}

describe("Offline Overview for v2 outcomes", () => {
  it("renders actual checker counts, eligible spend and expandable repair guidance before any scripts run", () => {
    const report = evaluation();
    expect(report.summary.efficiency?.reasons).toEqual({ outcome_missing: 1, outcome_timeout: 1 });
    const html = renderHtmlReport(report);
    const overview = html.split('id="view-overview"')[1]!.split('id="view-tools"')[0]!;
    expect(overview).toContain('aria-labelledby="outcome-title"');
    expect(overview).toContain('id="outcome-title"');
    expect(overview.replace(/<[^>]*>/g, "")).toContain("1/3 completed");
    expect(overview).toContain("3 eligible · 1 excluded from 4 closed traces");
    expect(overview).toMatch(/<details open>\s*<summary>.*1 failed.*Required call missing/);
    expect(overview).toContain("Check for an early return after the lookup.");
    expect(overview).toMatch(/<details>\s*<summary>.*1 unverified.*Timeout/);
    expect(overview).toContain("Verify the destination before any retry.");
    expect(overview).toContain("Unavailable");
    expect(overview).toContain(`$${report.summary.efficiency!.estimatedTotalUsd} across all eligible attempts`);
    expect(overview).not.toContain(String(report.summary.cost!.estimatedTotalUsd));
    expect(html).not.toMatch(/<(?:script|link|img)[^>]+https?:\/\//i);
    expect(html).not.toContain('getElementById("view-overview").innerHTML');
    expect(renderHtmlReport(training)).not.toContain('id="required-outcomes"');
  });

  it("uses the saved unit estimate, includes failed attempts and distinguishes tiny costs from zero", () => {
    const result = panel({ succeeded: 2, unverified: 0, reasons: { outcome_missing: 1 }, usdPerCompletion: 0.6861 });
    expect(result).toContain("Estimated cost per completion $0.6861");
    expect(result).toContain("including failures");
    const complete = { succeeded: 3, failed: 0, unverified: 0, reasons: {}, estimatedTotalUsd: 0 };
    const tiny = panel({ ...complete, usdPerCompletion: 0.00000015 });
    expect(tiny).toContain("All eligible attempts met the outcome rules");
    expect(tiny).toContain("&lt;$0.0001");
    expect(tiny).not.toMatch(/\$0\.00 |Unavailable|Reasons and next steps/);
    expect(panel({ ...complete, usdPerCompletion: 0, pricingBasis: "custom" })).toContain("Custom rates");
    expect(panel({ ...complete, usdPerCompletion: 0 })).toContain("Estimated cost per completion $0.00");
  });

  it("explains partial pricing, missing usage, no completions and empty selections without inventing a unit cost", () => {
    const partial = panel({ succeeded: 3, failed: 0, unverified: 0, reasons: {}, pricedAttempts: 2,
      pricedTokenPct: 99.999, unmeteredTurns: 1, usdPerCompletion: 42 });
    expect(partial).toContain("Unavailable");
    expect(partial).toContain("for priced usage in eligible attempts only");
    expect(partial).toContain("2/3 attempts with pricing · &gt;99.9% of recorded tokens priced · 1 unmetered turn");
    expect(partial).toContain("Add rates for unpriced models");
    expect(partial).not.toMatch(/100\.0%|\$42/);
    const unpriced = panel({ pricedAttempts: 0, estimatedTotalUsd: null, pricedTokenPct: null });
    expect(unpriced).toContain("No measured token usage");
    expect(unpriced).not.toContain("$");
    const failed = panel({ succeeded: 0, failed: 3, unverified: 0, reasons: { write_precondition_uncorrelated: 3 } });
    expect(failed).toContain("No verified completions");
    expect(failed).toContain("Bind the argument to the successful lookup result");
    const empty = panel({ eligible: 0, succeeded: 0, failed: 0, unverified: 0, reasons: {} });
    expect(empty).toContain("No eligible attempts");
    expect(empty).toContain("4 excluded");
    expect(empty).toContain("Check the contract selector");
    expect(empty).not.toMatch(/0\/0|NaN|Infinity|\$/);
  });

  it("handles legacy reports and filters unexpected keys and invalid counts from markup and the JSON download", () => {
    const legacy = panel({ reasons: undefined });
    expect(legacy).toContain("1 failed");
    expect(legacy).toContain("1 unverified");
    expect(legacy).toContain("Run habaki check with the same contract");
    expect(legacy).not.toContain("Required call missing");
    const report = evaluation();
    const reasons = { outcome_timeout: 1, outcome_duplicate: -1, outcome_missing: 0.5, outcome_argument_missing: 777,
      outcome_failed: "private-count", ["__proto__"]: 1, constructor: 1, toString: 1, security_finding: 1,
      ["</script><script>private-key</script>"]: 1 };
    Object.assign(report.summary.efficiency!, { reasons });
    const html = renderHtmlReport(report);
    expect(html).not.toMatch(/private-key|private-count|Required call repeated|Required argument missing/);
    const json = html.match(/<script id="habaki-report-data"[^>]*>([\s\S]*?)<\/script>/)![1]!;
    expect(JSON.parse(json).summary.efficiency.reasons).toEqual({ outcome_timeout: 1 });
    expect(report.summary.efficiency!.reasons).toEqual(reasons);
  });

  it("includes responsive small-screen rules and accessible summary disclosure styling for outcomes", () => {
    const html = renderHtmlReport(evaluation());
    expect(html).toContain("list-style:none");
    expect(html).toContain("@media (max-width:480px)");
    expect(html).toContain("@media (prefers-reduced-motion:reduce)");
    expect(html).toContain(".outcomes .bar-fill {border-radius:0}");
  });
});
