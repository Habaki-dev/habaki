import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ticketRoutingCases } from "../../examples/evaluation/ticket-routing.mjs";
import { checkTracesAgainstContract, formatCheckReport } from "../analyze/check.js";
import { parseCommandArgs } from "../cli-args.js";
import { emptyConfig } from "../config.js";
import { openHtmlFileInBrowser, renderCheckHtmlReport, writeCheckHtmlReport } from "../emit/check-html.js";
import { describeRuleInPlainEnglish } from "../emit/plain-english.js";
import { sameEvaluationCases } from "../emit/repair.js";
import { parseTraceText } from "../ingest/file.js";
import type { CheckCaseDetail } from "../ir/contract.js";
import { startSteps } from "../next-steps.js";
import { print } from "../terminal.js";
import { ReviewError, reviewWorkflow } from "./review.js";

const SHOWCASE_CASE_TAGS = new Set([
  "case:t6",  // clean pass (provides lookup owner for case:t9 cross-run clue)
  "case:t7",  // clean draft (should not act, 0 calls)
  "case:t8",  // skipped write (outcome_missing)
  "case:t9",  // wrong ID reused from case:t6 (ID A vs ID B)
  "case:t10", // duplicate write (outcome_duplicate)
  "case:t13", // HTTP 504 timeout (outcome_timeout -> unverified)
  "case:t14", // string "true" ack (outcome_ack_unknown -> unverified)
  "case:t16", // 1 ms read/write timing overlap (write_precondition_missing)
]);

export async function runShowcase(args: string[]): Promise<number> {
  const { values } = parseCommandArgs("showcase", {
    args,
    strict: true,
    options: {
      html: { type: "string" },
      open: { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      "no-color": { type: "boolean", default: false },
    },
  });

  if (values.html !== undefined && (!/\.html?$/i.test(values.html) || /^(?:[a-z]+:)?[\\/]{2}/i.test(values.html))) {
    throw new ReviewError("Use --html with a local .html or .htm file.");
  }

  const config = emptyConfig();
  const raw = ticketRoutingCases();
  const load = (bundles: unknown[]) =>
    parseTraceText(JSON.stringify({ data: bundles }), config, { strictEvaluation: true }).traces;
  const train = load(raw.train);
  const holdout = load(raw.holdout);
  const evaluationAll = load(raw.evaluation);
  const showcaseBatch = evaluationAll.filter(t => t.tags.some(tag => SHOWCASE_CASE_TAGS.has(tag)));
  const falseReplies = raw.evaluation
    .filter(run => run.output && run.tags?.some(tag => SHOWCASE_CASE_TAGS.has(tag)))
    .map(run => run.output);
  const beforeTraces = load(raw.before);
  const repairedTraces = load(raw.repaired);

  const useColor = !values["no-color"] && Boolean(process.stdout.isTTY && !process.env.NO_COLOR);
  const paint = (code: string, s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
  const bold = (s: string) => paint("1", s);
  const dim = (s: string) => paint("2", s);
  const cyan = (s: string) => paint("36", s);

  print(bold("habaki showcase: agent failures that raise no error"));
  print(dim("Synthetic ticket desk · runs offline in RAM · changes none of your files"));

  print("");
  print("What the agent told four customers (made-up replies)");
  for (const reply of falseReplies) print(`  "${reply}"`);
  print("");
  print("All four runs went wrong. No tool call returned an error, so nothing was raised. This is what habaki finds:");
  print(dim("4 failures · 2 can't tell · 1 clean pass · 1 draft guard · then a repair (1/3 → 3/3)"));

  print("");
  print(bold("Step 1 of 3 · Learn one behavioral contract from 3 good runs + 2 holdout runs"));
  const contract = reviewWorkflow(
    train,
    holdout,
    config,
    {
      selectorTags: ["route-required"],
      forbidTags: ["draft"],
      successEquals: true,
    },
    () => {},
  );
  const primaryRule = contract.contracts[0]!;
  print(`  Rule: ${describeRuleInPlainEnglish(primaryRule)}`);

  print("");
  print(bold("Step 2 of 3 · Check 8 candidate runs (4 failures, 2 can't tell, 1 clean pass, 1 draft guard)"));
  const evalDetails: CheckCaseDetail[] = [];
  const evalReport = checkTracesAgainstContract(showcaseBatch, contract, {
    config,
    onCaseDetail: detail => evalDetails.push(detail),
  });
  print(formatCheckReport(evalReport, "text", {
    caseDetails: evalDetails,
    contractFile: contract,
    color: useColor,
  }));

  print("");
  print(bold("Step 3 of 3 · Verify the before → repaired fix on the 4-case recovery pair (case:t8 skipped write & case:t9 stale ID)"));
  const beforeDetails: CheckCaseDetail[] = [];
  const beforeReport = checkTracesAgainstContract(beforeTraces, contract, {
    config,
    onCaseDetail: detail => beforeDetails.push(detail),
  });
  const repairedDetails: CheckCaseDetail[] = [];
  const repairedReport = checkTracesAgainstContract(repairedTraces, contract, {
    config,
    onCaseDetail: detail => repairedDetails.push(detail),
  });
  const sameCases = sameEvaluationCases(beforeTraces, repairedTraces);
  if (!sameCases || beforeReport.passed || !repairedReport.passed) {
    throw new ReviewError("Could not verify the showcase recovery on the bundled synthetic cases.");
  }
  print(formatCheckReport(repairedReport, "text", {
    caseDetails: repairedDetails,
    contractFile: contract,
    color: useColor,
    before: {
      report: beforeReport,
      caseDetails: beforeDetails,
      sameCases,
    },
  }));

  if (values.html || values.open) {
    const targetPath =
      values.html ??
      path.join(mkdtempSync(path.join(os.tmpdir(), "habaki-showcase-")), "habaki-showcase.html");
    const html = renderCheckHtmlReport({
      report: evalReport,
      contractFile: contract,
      caseDetails: evalDetails,
      contextLabel: "Sample: failures that raise no error",
    });
    const written = await writeCheckHtmlReport(html, targetPath, { overwrite: Boolean(values.force) }).catch(err => {
      const code = err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : "";
      if (code === "ELOOP" || code === "EISDIR") {
        throw new ReviewError("Cannot write --html to a symlink or directory. Choose a regular local .html file.");
      }
      if (code === "EEXIST") {
        throw new ReviewError("Choose a new --html file or pass --force to overwrite an existing regular file.");
      }
      throw new ReviewError("Could not write --html file. Check directory permissions and try again.");
    });
    if (values.open) {
      if (await openHtmlFileInBrowser(written)) print(`\nOpened visual showcase debugger: ${written}`);
    } else {
      print(`\nSaved visual showcase debugger to ${written}`);
    }
  }

  print("");
  print(startSteps(cyan));
  if (!values.open) print(`\nSee these runs as a timeline: ${cyan("habaki showcase --open")}`);

  return 0;
}
