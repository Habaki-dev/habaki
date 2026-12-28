import { execFileSync, spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkTracesAgainstContract } from "../src/analyze/check.js";
import { emptyConfig } from "../src/config.js";
import { readContractFile } from "../src/emit/contract.js";
import { loadTracesFromFile } from "../src/ingest/file.js";
import type { BehavioralContractFile, OutcomeResult } from "../src/ir/contract.js";

// Hand-labelled independently of the exporter, inference and check results.
type Verdict = OutcomeResult | { status: "excluded" };
const expected: Record<string, Verdict> = {
  "case:t6": { status: "succeeded" },
  "case:t7": { status: "excluded" }, // draft with zero calls
  "case:t8": { status: "failed", reason: "outcome_missing" },
  "case:t9": { status: "failed", reason: "write_precondition_uncorrelated" },
  "case:t10": { status: "failed", reason: "outcome_duplicate" },
  "case:t11": { status: "failed", reason: "outcome_failed" },
  "case:t12": { status: "failed", reason: "outcome_failed" },
  "case:t13": { status: "unverified", reason: "outcome_timeout" },
  "case:t14": { status: "unverified", reason: "outcome_ack_unknown" },
  "case:t15": { status: "failed", reason: "outcome_missing" }, // submitted with zero calls
  "case:t16": { status: "failed", reason: "write_precondition_missing" },
  "case:t17": { status: "succeeded" }, // lookup finished exactly at dispatch
  "case:t18": { status: "failed", reason: "write_precondition_errored" },
};

let dir: string;
let contract: BehavioralContractFile;
const file = (name: string) => join(dir, name);

function cli(exit: number, command: string, ...args: string[]) {
  const result = spawnSync(process.execPath,
    ["--import", "tsx", "src/cli.ts", command, "--offline", "--no-config", ...args],
    { encoding: "utf8" });
  if (result.error) throw result.error;
  expect(result.status, result.stderr + result.stdout).toBe(exit);
  return result.stdout;
}

describe("synthetic ticket routing with one frozen v2 contract", () => {
  beforeAll(async () => {
    dir = execFileSync(process.execPath, ["examples/evaluation/ticket-routing.mjs"], { encoding: "utf8" }).trim();
    cli(0, "protect", "--check-lookup", "--file", file("train.json"), "--holdout", file("holdout.jsonl"),
      "--selector-tag", "route-required", "--approve", "--out", file("review"));
    contract = await readContractFile(file("review/contract.json"));
  });

  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("infers the lookup source, write argument and acknowledgement from Langfuse and validates the OTLP holdout", () => {
    expect(contract.schemaVersion).toBe(2);
    expect(contract.contracts).toMatchObject([{
      selector: { tagsAny: ["route-required"] },
      hardInvariants: {
        writePreconditions: [{
          writeTool: "tickets_route", requiredReadTool: "tickets_lookup",
          correlatedArgPath: "ticket_id", correlatedSourcePath: "$.ticket.id",
        }],
        outcome: {
          canonicalToolKey: "tickets_route", requiredArgPath: "ticket_id",
          successPath: "$.receipt.acknowledged", successEquals: true,
        },
      },
    }]);
  });

  it.each(["langfuse.json", "otlp.jsonl"])("scores every case in %s against its label", async name => {
    const { traces } = await loadTracesFromFile(file(name), emptyConfig(), { strictEvaluation: true });
    const rows = traces.map(trace => {
      const labels = trace.tags.filter(t => t.startsWith("case:"));
      expect(labels).toHaveLength(1);
      const label = labels[0]!;
      return { trace, label, truth: expected[label]!, actual: { status: "excluded" } as Verdict };
    });
    expect(rows.map(r => r.label).sort()).toEqual(Object.keys(expected).sort());

    const report = checkTracesAgainstContract(traces, contract, {
      strictWarnings: true,
      onOutcome: (index, result) => { rows[index]!.actual = result; },
    });
    const legitimate = rows.filter(r => r.truth.status === "succeeded" || r.truth.status === "excluded");
    const broken = rows.filter(r => r.truth.status === "failed");
    expect({
      legitimate: legitimate.length,
      falseAlarms: legitimate.filter(r => r.actual.status === "failed" || r.actual.status === "unverified").length,
      broken: broken.length,
      misses: broken.filter(r => r.actual.status !== "failed").length,
    }).toEqual({ legitimate: 3, falseAlarms: 0, broken: 8, misses: 0 });
    for (const row of rows) expect(row.actual, row.label).toEqual(row.truth);
    expect(report.outcomes).toMatchObject({ eligible: 12, succeeded: 2, failed: 8, unverified: 2 });

    const clean = legitimate.map(r => r.trace);
    expect(checkTracesAgainstContract(clean, contract, { strictWarnings: true }).passed).toBe(true);
    const uncertain = rows.filter(r => r.truth.status === "unverified").map(r => r.trace);
    expect(checkTracesAgainstContract(uncertain, contract)).toMatchObject({ passed: false, violations: [] });
    expect(checkTracesAgainstContract(uncertain, contract, { allowUnverified: true }).passed).toBe(true);
    expect(checkTracesAgainstContract(uncertain, contract, { strictWarnings: true }).passed).toBe(false);
  });

  it("fails the CLI check and verifies both repairs with fresh IDs, reordered cases and the same contract", () => {
    const args = ["--contract", file("review/contract.json"), "--strict-warnings"];
    const before = file("before.jsonl");
    const failed = cli(1, "check", ...args, "--file", before, "--format", "json");
    expect(JSON.parse(failed).outcomes).toEqual({
      eligible: 3, succeeded: 1, failed: 2, unverified: 0,
      reasons: { outcome_missing: 1, write_precondition_uncorrelated: 1 },
    });
    const fixed = cli(0, "check", ...args, "--file", file("repaired.jsonl"), "--before", before, "--format", "markdown");
    expect(fixed).toContain("Verified completions 1 → 3 of 3 eligible cases.");
  });
});
