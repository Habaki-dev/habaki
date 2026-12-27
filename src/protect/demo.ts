import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { triageCases } from "../../docs/protect-demo.mjs";
import { checkTracesAgainstContract } from "../analyze/check.js";
import { attachEfficiency } from "../analyze/efficiency.js";
import { analyzeTraces } from "../analyze/pipeline.js";
import { emptyConfig } from "../config.js";
import { renderCheckHtmlReport } from "../emit/check-html.js";
import { sameEvaluationCases } from "../emit/repair.js";
import { normalizeTraceBundle, type RawTraceBundle } from "../ingest/normalizer.js";
import type { CheckCaseDetail } from "../ir/contract.js";
import { print } from "../terminal.js";
import { ReviewError, reviewWorkflow } from "./review.js";

function demoHtmlPath(args: string[]): string | undefined {
  // Keep this list separate so a new review or approval flag cannot opt into the demo.
  let html: string | undefined;
  try {
    const { values } = parseArgs({
      args, strict: true,
      options: {
        demo: { type: "boolean", multiple: true }, html: { type: "string", multiple: true },
        offline: { type: "boolean" }, "no-config": { type: "boolean" },
      },
    });
    if (values.demo?.length !== 1 || (values.html?.length ?? 0) > 1) throw new Error();
    html = values.html?.[0];
  } catch {
    throw new ReviewError("Use habaki protect --demo [--html report.html] without inputs, config, review or approval flags.");
  }
  if (html !== undefined && (!/\.html?$/i.test(html) || /^(?:[a-z]+:)?[\\/]{2}/i.test(html))) {
    throw new ReviewError("Use --html with a new local .html or .htm file.");
  }
  return html;
}

export async function runProtectDemo(args: string[]): Promise<number> {
  const html = demoHtmlPath(args);
  const config = emptyConfig();
  const cases = triageCases();
  const normalize = (trace: RawTraceBundle) => normalizeTraceBundle(trace, config);
  const train = cases.train.map(normalize);
  const held = cases.holdout.map(normalize);
  const stopped = cases.stopped.map(normalize);
  const clean = [...train, ...held];
  const useColor = Boolean(process.stdout.isTTY && !process.env.NO_COLOR);
  const paint = (c: string, s: string) => (useColor ? `\x1b[${c}m${s}\x1b[0m` : s);

  print("PR triage demo · synthetic traces · offline · no tools run or approvals saved");
  print("\nStep 1 of 3 · Learn what \"done\" looks like from 3 good runs + 1 unseen holdout");
  const contract = reviewWorkflow(train, held, config, { successEquals: true });
  const stoppedDetails: CheckCaseDetail[] = [];
  const options = { config, strictWarnings: true };
  const broken = checkTracesAgainstContract(stopped, contract, {
    ...options,
    onCaseDetail: d => stoppedDetails.push(d),
  });
  const missing = broken.violations[0];
  if (broken.passed || missing?.kind !== "outcome_missing" || broken.violations.length !== 1 ||
      broken.warnings.length || broken.outcomes?.eligible !== clean.length ||
      broken.outcomes.succeeded !== clean.length - 1 || broken.outcomes.reasons.outcome_missing !== 1) {
    throw new ReviewError("The demo expected exactly one missing post. Check the bundled examples.");
  }
  const failingRun = stoppedDetails.find(d => d.status === "failed");
  const goodRun = stoppedDetails.find(d => d.status === "succeeded");
  const goodChain = goodRun?.steps.map(s => s.canonicalToolKey).join(" → ");
  const badChain = failingRun?.steps.map(s => s.canonicalToolKey).join(" → ");
  const repairLine = failingRun?.fix ?? "Check for an early return after the lookup, and wait for the acknowledgement before reporting success.";
  print([
    "\nStep 2 of 3 · Catch a silent failure (agent returns early and skips the Slack post)",
    `  ${paint("31", "✗ FAIL")} · ${broken.outcomes.succeeded}/${broken.outcomes.eligible} completed · ${missing.kind}`,
    ...(goodChain && badChain ? [
      `  ${paint("32", "Good run")}  ${goodChain} ${paint("32", "✓")}`,
      `  ${paint("31", "This run")}  ${badChain} → ${paint("31", "✗ mcp__slack__post_message never called")}`,
    ] : []),
    `  Why    ${failingRun?.detail ?? "Stopped without calling mcp__slack__post_message."}`,
    `  Repair ${repairLine}`,
  ].join("\n"));

  const fixed = checkTracesAgainstContract(clean, contract, options);
  if (!sameEvaluationCases(stopped, clean) || !fixed.passed ||
      fixed.outcomes?.eligible !== clean.length || fixed.outcomes.succeeded !== clean.length) {
    throw new ReviewError("Could not verify the repaired demo on the same cases and contract.");
  }
  print([
    "\nStep 3 of 3 · Restore the post and verify the fix against the same contract",
    `  ${paint("32", "✓ PASS")} · ${fixed.outcomes.succeeded}/${fixed.outcomes.eligible} completed · Verified completions ${broken.outcomes.succeeded} → ${fixed.outcomes.succeeded}`,
  ].join("\n"));

  if (html) {
    const report = analyzeTraces(stopped, { source: "file", config });
    attachEfficiency(report, stopped, contract, config);
    const rendered = renderCheckHtmlReport({
      report: broken,
      contractFile: contract,
      caseDetails: stoppedDetails,
      efficiency: report.summary.efficiency,
      scanReportForData: report,
      contextLabel: "PR Triage Demo · Simulated Failure",
    });
    await writeFile(html, rendered, { flag: "wx", mode: 0o600 }).catch(() => {
      throw new ReviewError("Choose a new --html file in a writable directory. Existing files are never overwritten.");
    });
    print("Saved the simulated failing scan to the requested HTML file.");
  }

  print([
    "\nNext: explore the interactive walkthrough or capture and protect your own workflow:",
    "  habaki showcase --open",
    "  habaki capture --out traces.jsonl -- <your-eval-command>",
    "Review a single export (4+ cases auto-split into 3+ training + 1+ holdout, or pass --holdout):",
    "  habaki protect --file traces.json --out ./review",
    "Then check a candidate export against the frozen contract and baseline:",
    "  habaki check --offline --no-config --format markdown --contract review/contract.json --baseline review/baseline.json --file candidate.json",
  ].join("\n"));
  return 0;
}
