import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { checkTracesAgainstContract, formatCheckReport } from "../src/analyze/check.js";
import { analyzeTraces } from "../src/analyze/pipeline.js";
import { runCli } from "../src/cli.js";
import { emptyConfig, type HabakiConfig } from "../src/config.js";
import { buildContractFileFromReport, readContractFile } from "../src/emit/contract.js";
import { buildInitConfig } from "../src/emit/init-config.js";
import { normalizeTraceBundle, type RawTraceBundle } from "../src/ingest/normalizer.js";
import { BehavioralContractFileSchema, OutcomeRuleSchema, type OutcomeResult } from "../src/ir/contract.js";
import { describeError } from "../src/messages.js";
import type { NormalizedStep, NormalizedTrace } from "../src/ir/trace.js";

const demo = (JSON.parse(readFileSync("examples/demo-traces.json", "utf8")) as RawTraceBundle[])
  .filter(trace => trace.name === "pr-triage-routine");
const normalize = (cfg: HabakiConfig) => demo.map(trace => normalizeTraceBundle(trace, cfg));
const seed = analyzeTraces(normalize(emptyConfig()), { source: "file", config: emptyConfig(), minRuns: 3 });
const { config } = buildInitConfig({ report: seed, autoDetectPresets: true });
const baseline = normalize(config);
const report = analyzeTraces(baseline, { source: "file", config, minRuns: 3 });
const outcome = {
  canonicalToolKey: "mcp__slack__post_message",
  requiredArgPath: "issue_id",
  successPath: "$.ok",
};
const contract = buildContractFileFromReport(report, { config, outcome, allTraces: true });

function variant(edit: (trace: NormalizedTrace, post: NormalizedStep) => void): NormalizedTrace {
  const trace = structuredClone(baseline[0]!);
  edit(trace, trace.steps.at(-1)!);
  trace.totals.toolCalls = trace.steps.length;
  return trace;
}

describe("successful outcome contracts", () => {
  it("keeps unknown fields and rejected values out of validation diagnostics", () => {
    const rule = OutcomeRuleSchema.safeParse({ ...outcome, "private@example.com": "private-value" });
    expect(rule.success).toBe(false);
    if (!rule.success) expect(describeError(rule.error)).toBe("input contains an unknown field.");
    const parsed = z.object({ version: z.literal(1), path: z.string() }).safeParse({ version: "private-value" });
    expect(parsed.success).toBe(false);
    if (!parsed.success) expect(describeError(parsed.error)).toBe("version must be 1. path is required.");
  });

  it("requires positive acknowledgement and keeps the inferred ID binding and Linear prerequisite", () => {
    const checked = checkTracesAgainstContract(baseline, contract, { config, strictWarnings: true });
    expect(checked.passed).toBe(true);
    expect(checked.outcomes).toEqual({ eligible: 4, succeeded: 4, failed: 0, unverified: 0, reasons: {} });
    expect(checked.contractsEvaluated[0]!.outcomes).toEqual(checked.outcomes);
    const failures = [
      variant(t => t.steps.pop()),
      variant(t => { t.steps = []; }),
      variant((_, p) => { p.isError = true; p.httpStatus = 503; }),
      variant((_, p) => { p.output = { ok: false }; }),
      variant((_, p) => { delete p.input!.issue_id; }),
      variant((_, p) => { p.input!.issue_id = "wrong-private-id"; }),
      variant(t => t.steps.splice(1, 1)),
      variant(t => { t.steps[1]!.isError = true; }),
      variant((t, p) => {
        t.steps.push({ ...p, stepIndex: 3, input: { ...p.input, state: "closed" } });
      }),
    ];
    const result = checkTracesAgainstContract(failures, contract, { config });
    expect(result.passed).toBe(false);
    expect(result.tracesChecked).toBe(failures.length);
    expect(result.outcomes).toEqual({
      eligible: 9, succeeded: 0, failed: 9, unverified: 0,
      reasons: {
        outcome_missing: 2, outcome_failed: 2, outcome_argument_missing: 1,
        write_precondition_uncorrelated: 1, write_precondition_missing: 1,
        write_precondition_errored: 1, outcome_duplicate: 1,
      },
    });
    expect(result.violations.map(v => v.kind).sort()).toEqual(Object.keys(result.outcomes!.reasons).sort());
    expect(result.violations.find(v => v.kind === "outcome_missing")?.metadata.count).toBe(2);
    expect(formatCheckReport(result, "text")).toContain("9 eligible, 0 succeeded, 9 failed, 0 unverified");
    expect(formatCheckReport(result, "github")).toContain("::error title=habaki outcome_duplicate");
  });

  it("counts all attempts before retry folding and respects parallel group boundaries", () => {
    const retried = variant((t, p) => {
      t.steps.push({ ...p, stepIndex: 3 });
      p.isError = true;
      p.errorClass = "timeout";
    });
    const parallel = variant((t, p) => { t.steps[0]!.parallelGroupId = p.parallelGroupId = "same"; });
    const result = checkTracesAgainstContract([retried, parallel], contract);
    expect(result.outcomes?.reasons).toEqual({ outcome_duplicate: 1, write_precondition_missing: 1 });
    expect(result.violations.some(v => v.kind === "unverified_retry_after_error")).toBe(true);
  });

  it("requires a successful read to finish by dispatch when both tool spans are timed", () => {
    const overlap = variant((t, p) => { t.steps[0]!.endedAt = p.endedAt; });
    const adjacent = variant((t, p) => { t.steps[0]!.endedAt = p.startedAt; });
    const failed = variant(t => { t.steps[0]!.httpStatus = 503; });
    expect(checkTracesAgainstContract([overlap, adjacent, failed], contract).outcomes).toMatchObject({
      eligible: 3, succeeded: 1, failed: 2,
      reasons: { write_precondition_missing: 1, write_precondition_errored: 1 },
    });
  });

  it("keeps aliased restrictions in manual contracts and rejects unknown argument sources", () => {
    const cfg: HabakiConfig = {
      version: 1,
      tools: {
        [outcome.canonicalToolKey]: { sideEffect: "mutating", verified: true, trustedBindingArgs: ["channel_id"] },
        notify: { sideEffect: "mutating", verified: true, trustedBindingArgs: ["state"] },
      },
      toolAliases: { [outcome.canonicalToolKey]: "notify" },
      safeLiterals: ["C01TRIAGE99", "open"],
    };
    const clean = normalize(cfg);
    const scan = analyzeTraces(clean, { source: "file", config: cfg });
    const rules = buildContractFileFromReport(scan, {
      outcome: { ...outcome, canonicalToolKey: "notify" }, config: cfg, allTraces: true,
    });
    expect(rules.contracts[0]!.tools.notify?.trustedBindingArgs).toEqual(["channel_id", "state"]);
    expect(checkTracesAgainstContract(clean, rules, { config: cfg }).passed).toBe(true);
    const candidate = structuredClone(clean[0]!);
    const post = candidate.steps.at(-1)!;
    const runtime = { ...cfg, tools: { notify: cfg.tools.notify! } };
    for (const channel of ["unreviewed", undefined, "[REDACTED]"]) {
      post.input!.channel_id = channel;
      const check = checkTracesAgainstContract([candidate], rules, { config: runtime });
      expect(check.passed).toBe(false);
      expect(check.violations.some(f => f.kind === "trusted_arg_violation")).toBe(true);
    }
    post.input!.channel_id = "copied";
    candidate.steps[0]!.output = { ...candidate.steps[0]!.output as object, channel: "copied" };
    expect(checkTracesAgainstContract([candidate], rules, { config: runtime }).passed).toBe(false);
    candidate.rootInput = { channel: "copied" };
    expect(checkTracesAgainstContract([candidate], rules, { config: runtime }).passed).toBe(false);
    candidate.rootInput = { channel_id: "copied" };
    expect(checkTracesAgainstContract([candidate], rules, { config: runtime }).passed).toBe(true);
  });

  it("does not trust a tool's own arguments or a generation history in an unordered flat export", () => {
    const raw = structuredClone(demo[0]!);
    const write = raw.observations.pop()!;
    const key = outcome.canonicalToolKey;
    const policy: HabakiConfig = {
      version: 1,
      tools: { [key]: { sideEffect: "mutating", verified: true, trustedBindingArgs: ["channel_id"] } },
    };
    raw.observations[0]!.input = [{ role: "tool", content: "unreviewed" }];
    write.input = { ...write.input as object, channel_id: "unreviewed" };
    raw.observations.unshift(write);
    for (const observations of [raw.observations, raw.observations.slice(1).concat(write)]) {
      const trace = normalizeTraceBundle({ ...raw, observations }, policy);
      expect(trace.rootInput).toEqual(raw.input);
      const result = checkTracesAgainstContract([trace], contract, { config: policy });
      expect(result.violations.map(v => v.kind)).toContain("trusted_arg_violation");
    }
    raw.input = { channel_id: "unreviewed" };
    const trusted = normalizeTraceBundle(raw, policy);
    expect(checkTracesAgainstContract([trusted], contract, { config: policy }).passed).toBe(true);
  });

  it("blocks incomplete, redacted, ambiguous and timed-out evidence unless explicitly allowed", () => {
    const cases = [
      variant((_, p) => { p.isError = true; p.errorClass = "timeout"; p.output = null; }),
      variant((_, p) => { p.httpStatus = 504; }),
      variant(t => { t.status = "timeout"; }),
      variant(t => { t.status = "unknown"; t.steps = []; }),
      variant((_, p) => { p.output = null; }),
      variant((_, p) => { p.output = { ok: "true" }; }),
      variant((_, p) => { p.output = {}; }),
      variant((_, p) => { p.output = { ok: "[REDACTED]" }; }),
      variant((_, p) => { p.input!.issue_id = "***"; }),
      variant((_, p) => { p.input = null; }),
      variant((_, p) => { p.ioTruncated = true; }),
      variant((_, p) => { p.responsePairingAmbiguous = true; }),
      variant((_, p) => { p.hasIoPayload = false; }),
      variant((_, p) => { p.ioOmittedReason = "media_ref"; }),
      variant(t => { t.steps[0]!.output = { issueId: "<redacted>" }; }),
      variant(t => { t.steps[0]!.output = null; }),
      variant(t => { t.steps[0]!.ioTruncated = true; }),
      variant(t => { t.steps[0]!.responsePairingAmbiguous = true; }),
      variant(t => { t.steps[0]!.output = {}; t.steps[0]!.hasIoPayload = false; }),
      variant(t => { t.steps[1]!.ioTruncated = true; }),
    ];
    const result = checkTracesAgainstContract(cases, contract);
    expect(result.outcomes).toEqual({
      eligible: cases.length, succeeded: 0, failed: 0, unverified: cases.length,
      reasons: {
        outcome_timeout: 3, outcome_trace_unknown: 1, outcome_ack_unknown: 4,
        outcome_evidence_unavailable: 6, outcome_read_unknown: 6,
      },
    });
    expect(result.passed).toBe(false);
    expect(result.violations).toEqual([]);
    expect(checkTracesAgainstContract(cases, contract, { strictWarnings: true }).passed).toBe(false);
    expect(formatCheckReport(result, "github")).toContain("::error title=habaki outcome_timeout");
    const advisory = checkTracesAgainstContract(cases, contract, { allowUnverified: true });
    expect(advisory.passed).toBe(true);
    expect(formatCheckReport(advisory, "github")).toContain("::warning title=habaki outcome_timeout");
  });

  it("checks the declared boolean path and value without coercion", () => {
    const nested = buildContractFileFromReport(report, {
      outcome: { ...outcome, successPath: "$.receipt.isError", successEquals: false },
      allTraces: true,
    });
    const traces = [false, true, "false"].map(isError =>
      variant((_, p) => { p.output = { receipt: { isError } }; }));
    expect(checkTracesAgainstContract(traces, nested).outcomes).toMatchObject({
      eligible: 3, succeeded: 1, failed: 1, unverified: 1,
    });
  });

  it("routes by explicit tags or scope, including no-tool cases and allowing declared no-ops", () => {
    const tagged = buildContractFileFromReport(report, { outcome, selectorTags: ["PR-triage"] });
    const optional = variant(t => { t.tags = ["no-post"]; t.steps = []; });
    const skipped = variant(t => { t.steps = []; });
    const ok = checkTracesAgainstContract([optional, ...baseline], tagged, { strictWarnings: true });
    expect(ok.passed).toBe(true);
    expect(ok.outcomes?.eligible).toBe(4);
    const missing = checkTracesAgainstContract([optional, skipped], tagged);
    expect(missing.tracesChecked).toBe(1);
    expect(missing.outcomes?.reasons).toEqual({ outcome_missing: 1 });
    const none = checkTracesAgainstContract([optional], tagged);
    expect(none.passed).toBe(false);
    expect(none.outcomes?.eligible).toBe(0);
    expect(none.warnings[0]?.kind).toBe("no_matching_traces");
    const child = structuredClone(contract);
    child.contracts[0]!.agentScopeId = child.contracts[0]!.selector!.agentScopeId = "child";
    skipped.agentScopes.push("child");
    expect(checkTracesAgainstContract([optional, skipped], child).outcomes).toMatchObject({ eligible: 1, failed: 1 });
  });

  it("merges overlapping selections once per input with failure taking priority and no IDs in the hook", () => {
    const mixed = structuredClone(contract);
    const other = structuredClone(mixed.contracts[0]!);
    other.contractId = "negative-ack";
    other.hardInvariants.outcome!.successEquals = false;
    mixed.contracts.push(other);
    const seen: [number, OutcomeResult][] = [];
    const checked = checkTracesAgainstContract([baseline[0]!, variant(t => { t.steps = []; })], mixed, {
      onOutcome: (index, result) => seen.push([index, result]),
    });
    expect(checked.outcomes).toMatchObject({ eligible: 2, succeeded: 0, failed: 2 });
    expect(checked.contractsEvaluated.map(c => c.outcomes!.succeeded)).toEqual([1, 0]);
    expect(seen).toEqual([
      [0, { status: "failed", reason: "outcome_failed" }],
      [1, { status: "failed", reason: "outcome_missing" }],
    ]);
  });

  it("emits v2 only when required and rejects downgrade, unsafe fields and ambiguous selectors", () => {
    const legacy = buildContractFileFromReport(report, { config });
    const oldVersionGate = z.object({ schemaVersion: z.literal(1) });
    expect(oldVersionGate.safeParse(legacy).success).toBe(true);
    expect(oldVersionGate.safeParse(contract).success).toBe(false);
    expect(contract.schemaVersion).toBe(2);
    expect(BehavioralContractFileSchema.safeParse({ ...contract, schemaVersion: 1 }).success).toBe(false);
    expect(BehavioralContractFileSchema.safeParse({ ...legacy, schemaVersion: 2 }).success).toBe(false);
    const legacyResult = checkTracesAgainstContract([
      variant(t => t.steps.pop()), variant(t => { t.steps = []; }),
      variant((_, p) => { delete p.input!.issue_id; p.output = { ok: false }; }),
    ], legacy);
    expect(legacyResult).toMatchObject({ passed: true, tracesChecked: 1 });
    expect(legacyResult).not.toHaveProperty("outcomes");
    expect(legacyResult.contractsEvaluated[0]).not.toHaveProperty("outcomes");
    expect(() => buildContractFileFromReport(report, { outcome })).toThrow(/selector-tag/);
    expect(() => buildContractFileFromReport(report, { outcome, allTraces: true, selectorTags: ["triage"] })).toThrow();
    expect(() => buildContractFileFromReport(report, { outcome, selectorTags: ["private@example.com"] })).toThrow();
    for (const bad of [
      { requiredArgPath: "unbound" }, { successPath: "$.person@example.com" },
      { successPath: "$.items[*].ok" }, { successPath: "$.__proto__" },
      { canonicalToolKey: "unobserved" },
    ]) {
      expect(() => buildContractFileFromReport(report, { outcome: { ...outcome, ...bad }, allTraces: true })).toThrow();
    }
    const routed = structuredClone(contract);
    routed.contracts[0]!.selector!.requiredTools = [outcome.canonicalToolKey];
    expect(() => checkTracesAgainstContract(baseline, routed)).toThrow(/Tool selectors/);
  });

  it("exports aggregate reasons without raw arguments, results, tags or trace IDs", () => {
    const secret = "private@example.com";
    const trace = variant((t, p) => {
      t.traceId = secret;
      t.tags.push(secret);
      p.input!.issue_id = secret;
      p.output = { ok: true, comment: secret };
    });
    const checked = checkTracesAgainstContract([trace], contract, { includeTraceIds: true });
    expect(checked.outcomes?.failed).toBe(1);
    const output = [JSON.stringify(contract), ...(["text", "github", "json"] as const)
      .map(format => formatCheckReport(checked, format))].join("\n");
    expect(output).not.toMatch(/private@example|ENG-412|C01TRIAGE99|api-gateway|pr-triage/);
  });
});

describe("outcome CLI", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("round trips the demo contract and checks positive, negative and uncertain raw traces offline", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "habaki-outcomes-"));
    const scan = path.join(dir, "report.json");
    const rules = path.join(dir, "contract.json");
    const traces = path.join(dir, "eval.json");
    const out = path.join(dir, "check.json");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await writeFile(scan, JSON.stringify(report));
      const create = ["contract", "--no-config", "--report", scan, "--out", rules,
        "--require-outcome", outcome.canonicalToolKey, "--required-arg", "issue_id", "--success-path", "$.ok"];
      expect(await runCli(create)).toBe(1);
      expect(error.mock.calls.at(-1)?.[0]).toContain("--selector-tag");
      expect(await runCli([...create, "--all-traces", "--success-equals", "yes"])).toBe(1);
      expect(await runCli([...create, "--selector-tag", "pr-triage"])).toBe(0);
      const file = await readContractFile(rules);
      expect(file.schemaVersion).toBe(2);
      expect(file.contracts[0]!.hardInvariants.outcome).toMatchObject(outcome);
      const check = ["check", "--no-config", "--offline", "--contract", rules, "--file", traces, "--out", out];
      await writeFile(traces, JSON.stringify(demo));
      expect(await runCli([...check, "--strict-warnings", "--format", "json"])).toBe(0);
      expect(log.mock.calls.at(-1)![0]).toBe(`PASS: 4 of 4 completed. Saved JSON to ${out}`);
      const saved = JSON.parse(await readFile(out, "utf8"));
      // Without --out the same JSON goes to standard output.
      expect(await runCli([...check.slice(0, -2), "--strict-warnings", "--format", "json"])).toBe(0);
      const json = JSON.parse(log.mock.calls.at(-1)![0]);
      expect(json.outcomes).toEqual({ eligible: 4, succeeded: 4, failed: 0, unverified: 0, reasons: {} });
      expect(saved).toEqual({ ...json, generatedAt: saved.generatedAt });

      const broken = structuredClone(demo);
      broken[0]!.observations = broken[0]!.observations.filter(o => o.type !== "TOOL");
      Object.assign(broken[1]!.observations.at(-1)!, { level: "ERROR", statusMessage: "HTTP 503", output: { ok: false } });
      await writeFile(traces, JSON.stringify(broken));
      expect(await runCli([...check, "--format", "github"])).toBe(1);
      expect(log.mock.calls.at(-1)![0]).toContain("4 eligible, 2 succeeded, 2 failed, 0 unverified");
      expect(JSON.parse(await readFile(out, "utf8")).outcomes.reasons).toEqual({ outcome_missing: 1, outcome_failed: 1 });

      const timeout = structuredClone(demo);
      Object.assign(timeout[0]!.observations.at(-1)!, { level: "ERROR", statusMessage: "HTTP 504", output: null });
      await writeFile(traces, JSON.stringify(timeout));
      expect(await runCli(check)).toBe(1);
      expect(log.mock.calls.at(-1)![0]).toContain("4 eligible, 3 succeeded, 0 failed, 1 unverified");
      expect(await runCli([...check, "--strict-warnings"])).toBe(1);
      expect(JSON.parse(await readFile(out, "utf8")).outcomes.reasons).toEqual({ outcome_timeout: 1 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
