import { describe, expect, it } from "vitest";
import { checkTracesAgainstContract, type CheckTracesOptions } from "../src/analyze/check.js";
import { attachEfficiency } from "../src/analyze/efficiency.js";
import { analyzeTraces } from "../src/analyze/pipeline.js";
import { sharedReportField } from "../src/analyze/redact.js";
import { emptyConfig, type HabakiConfig } from "../src/config.js";
import { buildContractFileFromReport } from "../src/emit/contract.js";
import { diffScanReports } from "../src/emit/diff.js";
import { parseTraceText } from "../src/ingest/file.js";
import { normalizeTraceBundle, type RawTraceBundle } from "../src/ingest/normalizer.js";
import { BehavioralContractFileSchema } from "../src/ir/contract.js";
import type { NormalizedTrace } from "../src/ir/trace.js";

const config = emptyConfig();
const readPolicy = { sideEffect: "read_only", verified: true } as const;
const writePolicy = { sideEffect: "mutating", verified: true } as const;
const iso = (fraction: string) => "2026-01-01T00:00:00." + fraction + "Z";
const contract = BehavioralContractFileSchema.parse({
  schemaVersion: 2, generatedAt: iso("000"), contracts: [{
    contractId: "routing", clusterId: "routing", canonicalSkeleton: ["lookup", "post"],
    selector: { tagsAny: ["required"] },
    tools: {
      lookup: { canonicalToolKey: "lookup", ...readPolicy, softMaxMs: 50, softMaxBytes: 256 },
      post: { canonicalToolKey: "post", ...writePolicy },
    },
    hardInvariants: {
      approvedTools: ["lookup", "post"],
      writePreconditions: [{
        writeTool: "post", requiredReadTool: "lookup", correlatedArgPath: "id", correlatedSourcePath: "$.id",
      }],
      outcome: { canonicalToolKey: "post", requiredArgPath: "id", successPath: "$.ok" },
    },
    softDrift: {},
  }],
});

function example(n = 1): RawTraceBundle {
  const traceId = "trace-" + n;
  const input = { prNumber: "412", prompt: "private-" + n + "@example.com" };
  return {
    traceId, tags: ["case:t" + n, "required"], observations: [
      { id: "root", traceId, type: "SPAN", input, isRootObservation: true },
      { id: "a", traceId, type: "TOOL", name: "lookup", parentObservationId: "root",
        startTime: iso("001"), endTime: iso("004"), input: { key: n }, output: { id: "current" } },
      { id: "z", traceId, type: "TOOL", name: "post", parentObservationId: "root",
        startTime: iso("010"), endTime: iso("012"), input: { id: "current" }, output: { ok: true } },
    ],
  };
}

const parse = (data: unknown, strictEvaluation = true) =>
  parseTraceText(JSON.stringify(data), config, { strictEvaluation }).traces;
const check = (trace: NormalizedTrace, options: CheckTracesOptions = {}) =>
  checkTracesAgainstContract([trace], contract, options);

describe("evaluation record integrity", () => {
  it("rejects malformed nested observations and conflicting IDs in every bundle form without leaking values", () => {
    for (const patch of [{ type: undefined }, { type: " " }, { type: 1 }, { type: "TOOLL" },
      { id: "" }, { traceId: "other-private-id" }, { traceId: null }]) {
      const raw = example();
      Object.assign(raw.observations[1]!, patch);
      expect(() => normalizeTraceBundle(raw, config)).toThrow(/Invalid observation/);
      for (const input of [raw, [example(2), raw], { data: [example(2), raw] }]) {
        expect(() => parse(input)).toThrow(/^Invalid observation\.[^@]*$/);
        expect(() => parse(input)).not.toThrow(/other-private-id|private-1/);
      }
    }
    const raw = example();
    expect(() => parse({ ...raw, observations: [null] })).toThrow(/Invalid observation/);
    expect(() => parse([{ ...raw.observations[1], type: "BOGUS" }])).toThrow(/Invalid observation/);
    expect(parse({ ...raw, observations: raw.observations.map(({ traceId, ...o }) => o) })[0]!.steps).toHaveLength(2);
    expect(() => parse({ ...raw, observations: [{ id: "bad" }] }, false)).toThrow(/Invalid observation/);
  });

  it("only accepts normalized exports with a known source and valid evidence fields", () => {
    const valid = parse(example())[0]!;
    for (const agentSource of ["file", "langfuse", "claude_code", "codex", "antigravity",
      "factory_droid", "gemini_cli", "opencode", "cursor"]) {
      expect(parse({ ...valid, agentSource })[0]!.agentSource).toBe(agentSource);
    }
    for (const patch of [
      { agentSource: "private-source@example.com" }, { agentSource: "made_up" }, { agentSource: null },
      { providers: ["private-provider@example.com"] }, { tags: [{}] }, { status: "success" },
      { totals: null }, { totals: { ...valid.totals, inputTokens: "3" } }, { agentScopes: [] },
      { steps: [{ ...valid.steps[0], isError: "false" }, valid.steps[1]] },
      { steps: [{ ...valid.steps[0], timingSource: "untrusted" }, valid.steps[1]] },
    ]) {
      for (const strict of [true, false]) {
        const bad = { ...valid, ...patch };
        expect(() => parse(bad, strict)).toThrow(/Invalid normalized trace/);
        expect(() => parse([valid, bad], strict)).toThrow(/^Invalid normalized trace\.[^@]*$/);
      }
    }
  });
});

describe("causal outcome evidence", () => {
  it("uses the latest successful completion, independent of start order or intervening tools", () => {
    const raw = example();
    const read = raw.observations[1]!;
    const post = raw.observations[2]!;
    const newer = { ...read, id: "second", startTime: iso("005"), endTime: iso("008"),
      input: { key: "other" }, output: { id: "fresh" } };
    raw.observations.push(newer);
    // The write has the older lookup's ID, and nothing shows which record was meant.
    expect(check(parse(raw)[0]!)).toMatchObject({ passed: false, outcomes: { reasons: { outcome_read_older: 1 } } });
    post.input = { id: "neither" };
    expect(check(parse(raw)[0]!).outcomes?.reasons).toEqual({ write_precondition_uncorrelated: 1 });
    post.input = { id: "fresh" };
    expect(check(parse(raw)[0]!).passed).toBe(true);
    newer.startTime = iso("000");
    expect(check(parse(raw)[0]!).passed).toBe(true);
    // A tied result cannot establish which of two conflicting values was last.
    newer.endTime = read.endTime!;
    expect(check(parse(raw)[0]!).outcomes?.reasons).toEqual({ outcome_read_unknown: 1 });
    newer.endTime = iso("008");
    post.input = { id: "current" };
    newer.level = "ERROR";
    expect(check(parse(raw)[0]!).passed).toBe(true);
    newer.level = "DEFAULT";
    newer.name = "auxiliary";
    expect(check(parse(raw)[0]!, { config: { version: 1, tools: { auxiliary: readPolicy } } }).passed).toBe(true);
  });

  it("does not fall back to an older match when the new lookup is incomplete", () => {
    const raw = example();
    const read = raw.observations[1]!;
    raw.observations.push({ ...read, id: "second", input: { key: 2 }, output: null,
      startTime: iso("006"), endTime: iso("008") });
    expect(check(parse(raw)[0]!).outcomes?.reasons).toEqual({ outcome_read_unknown: 1 });
    Object.assign(raw.observations.at(-1)!, { output: { id: "other" }, endTime: null });
    expect(check(parse(raw)[0]!).outcomes?.reasons).toEqual({ outcome_read_unknown: 1 });
  });

  it("also checks the latest completion for legacy correlations with out-of-order responses", () => {
    const legacy = structuredClone(contract);
    legacy.schemaVersion = 1;
    delete legacy.contracts[0]!.hardInvariants.outcome;
    const raw = example();
    raw.observations.push({ ...raw.observations[1]!, id: "slow", input: { key: 2 }, output: { id: "fresh" },
      startTime: iso("000"), endTime: iso("009") });
    expect(checkTracesAgainstContract(parse(raw), legacy).violations.map(v => v.kind))
      .toEqual(["write_precondition_uncorrelated"]);
    raw.observations[2]!.input = { id: "fresh" };
    expect(checkTracesAgainstContract(parse(raw), legacy).passed).toBe(true);
  });

  it("keeps the scope requirement while counting duplicate attempts by child agents", () => {
    const raw = example();
    raw.observations.push({ id: "child", traceId: raw.traceId, parentObservationId: "root", type: "AGENT" },
      { ...raw.observations[2]!, id: "other-post", parentObservationId: "child", input: { id: "other" } });
    const trace = parse(raw)[0]!;
    expect(trace.steps.at(-1)!.agentScopeId).toBe("child");
    expect(check(trace).outcomes?.reasons).toEqual({ outcome_duplicate: 1 });
    raw.observations.splice(2, 1);
    expect(check(parse(raw)[0]!).outcomes?.reasons).toEqual({ outcome_missing: 1 });
  });

  it("does not verify unfinished reads, missing dispatch times or generation estimates", () => {
    for (const [index, field] of [[1, "endTime"], [1, "startTime"], [2, "startTime"]] as const) {
      const raw = example();
      delete raw.observations[index]![field];
      expect(check(parse(raw)[0]!)).toMatchObject({
        passed: false, outcomes: { unverified: 1, reasons: { outcome_read_unknown: 1 } },
      });
    }
    const trace = parse(example())[0]!;
    trace.steps[0]!.timingSource = "turn_gap_estimate";
    expect(check(trace).outcomes?.unverified).toBe(1);
  });

  it("keeps reversed untimed records in export order regardless of observation IDs", () => {
    const raw = example();
    for (const o of raw.observations) {
      delete o.startTime;
      delete o.endTime;
    }
    raw.observations.reverse();
    const trace = parse(raw)[0]!;
    expect(trace.steps.map(step => step.canonicalToolKey)).toEqual(["post", "lookup"]);
    expect(check(trace)).toMatchObject({ passed: false, outcomes: { succeeded: 0, unverified: 1 } });
    for (const o of raw.observations) o.startTime = o.endTime = iso("001");
    expect(check(parse(raw)[0]!).outcomes?.unverified).toBe(1);
  });

  it("distinguishes a 0.8 ms ISO overlap from an adjacent dispatch", () => {
    const raw = example();
    raw.observations[1]!.endTime = iso("010900000");
    raw.observations[2]!.startTime = iso("010100000");
    const trace = parse(raw)[0]!;
    expect(trace.steps.map(step => step.durationMs)).toEqual([9.9, 1.9]);
    expect(check(trace).outcomes?.reasons).toEqual({ write_precondition_missing: 1 });
    raw.observations[1]!.endTime = iso("010100000");
    expect(check(parse(raw)[0]!).passed).toBe(true);
  });

  it("preserves OTLP fractional milliseconds down to the last exported nanosecond", () => {
    const nanos = (fraction: number) => String(BigInt(Date.parse(iso("000"))) * 1_000_000n + BigInt(fraction));
    const spans = example().observations.slice(1).map((o, i) => ({
      traceId: o.traceId, spanId: o.id, name: o.name,
      startTimeUnixNano: nanos(i ? 10_100_000 : 1_000_000), endTimeUnixNano: nanos(i ? 12_000_000 : 10_900_000),
      attributes: [
        { key: "tag.tags", value: { arrayValue: { values: [{ stringValue: "required" }] } } },
        { key: "gen_ai.operation.name", value: { stringValue: "execute_tool" } },
        { key: "gen_ai.tool.call.arguments", value: { stringValue: JSON.stringify(o.input) } },
        { key: "gen_ai.tool.call.result", value: { stringValue: JSON.stringify(o.output) } },
      ],
    }));
    const decode = () => parse({ resourceSpans: [{ scopeSpans: [{ spans }] }] })[0]!;
    expect(decode().steps[0]!.durationMs).toBe(9.9);
    expect(check(decode()).outcomes?.reasons).toEqual({ write_precondition_missing: 1 });
    spans[0]!.endTimeUnixNano = nanos(10_100_001);
    expect(check(decode()).outcomes?.failed).toBe(1);
    spans[0]!.endTimeUnixNano = nanos(10_100_000);
    expect(check(decode()).passed).toBe(true);
  });

  it("distinguishes a root error after acknowledgement from a rejected or missing write", () => {
    const raw = example();
    raw.observations[0]!.level = "ERROR";
    const report = check(parse(raw)[0]!);
    expect(report).toMatchObject({ passed: false, outcomes: { unverified: 1, reasons: { outcome_trace_unknown: 1 } } });
    expect(report.warnings[0]!.message).toContain("error");
    expect(check(parse({ ...example(), status: "error" })[0]!).outcomes?.unverified).toBe(1);
    raw.observations[2]!.output = { ok: false };
    expect(check(parse(raw)[0]!).outcomes?.reasons).toEqual({ outcome_failed: 1 });
    raw.observations.pop();
    expect(check(parse(raw)[0]!).outcomes?.reasons).toEqual({ outcome_missing: 1 });
  });
});

describe("trusted argument authorization", () => {
  const policy: HabakiConfig = {
    version: 1, tools: { post: { ...writePolicy, trustedBindingArgs: ["channel_id"] } },
    safeLiterals: ["reviewed", "true", "42"],
  };
  function candidate(channel_id: unknown) {
    const raw = example();
    raw.observations[2]!.input = { id: "current", channel_id };
    return parse(raw)[0]!;
  }

  it.each([true, 42, "open", "412"])("does not trust a privacy-safe or unrelated root value (%s)", value => {
    const trace = candidate(value);
    const result = check(trace, { config: policy, allowUnverified: true });
    expect(result.passed).toBe(false);
    expect(result.violations.map(v => v.kind)).toEqual(["trusted_arg_violation"]);
    expect(check(trace, { config: policy, allowedLiterals: [value] }).passed).toBe(true);
  });

  it("requires type identity and the exact configured input field, including nested paths", () => {
    expect(check(candidate("reviewed"), { config: policy }).passed).toBe(true);
    const trace = candidate("412");
    trace.rootInput = { channel_id: 412 };
    expect(check(trace, { config: policy }).passed).toBe(false);
    trace.rootInput = { channel_id: "412" };
    expect(check(trace, { config: policy }).passed).toBe(true);
    const nested: HabakiConfig = {
      version: 1, tools: { post: { ...writePolicy, trustedBindingArgs: ["target.channel_id"] } },
    };
    trace.steps[1]!.input = { id: "current", target: { channel_id: "412" } };
    expect(check(trace, { config: nested }).passed).toBe(false);
    trace.rootInput = { target: { channel_id: "412" } };
    expect(check(trace, { config: nested }).passed).toBe(true);
    trace.steps[1]!.input = { id: "current", "target.channel_id": "412", target: { channel_id: "wrong" } };
    expect(check(trace, { config: nested }).passed).toBe(false);
    expect(check(candidate("***"), { config: policy, allowedLiterals: ["***"] }).passed).toBe(false);
    expect(JSON.stringify(check(candidate("private-arg@example.com"), { config: policy }))).not.toContain("@example.com");
  });

  it("enforces explicit trust for legacy contracts as well", () => {
    const legacy = structuredClone(contract);
    legacy.schemaVersion = 1;
    delete legacy.contracts[0]!.hardInvariants.outcome;
    const report = checkTracesAgainstContract([candidate(true)], legacy, { config: policy });
    expect(report.violations.map(v => v.kind)).toEqual(["trusted_arg_violation"]);
  });
});

describe("baseline evidence", () => {
  function measure(batch: NormalizedTrace[]) {
    const report = analyzeTraces(batch, { source: "file", config });
    attachEfficiency(report, batch, contract, config);
    return JSON.parse(JSON.stringify(report, sharedReportField)) as typeof report;
  }

  it("binds case labels to inputs while allowing fresh trace IDs, reordered keys and proportional reruns", () => {
    const batch = [1, 2, 3].map(n => parse(example(n))[0]!);
    const base = measure(batch);
    const e = base.summary.efficiency!;
    expect(e.caseInputFingerprints).toHaveLength(3);
    for (const key of e.caseInputFingerprints!) expect(key).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(e)).not.toMatch(/example\.com|case:t|prNumber|trace-1|private-/);

    const fresh = batch.map(t => ({
      ...t, traceId: "fresh-" + t.traceId, tags: t.tags.map(tag => tag.toUpperCase()).reverse(),
      rootInput: Object.fromEntries(Object.entries(t.rootInput as object).reverse()),
    })).reverse();
    expect(measure([...fresh, ...batch]).summary.efficiency?.caseInputFingerprints).toEqual(e.caseInputFingerprints);
    expect(diffScanReports(base, measure(fresh)).regressionReasons).not.toContain("case_inputs_changed");
    [fresh[0]!.rootInput, fresh[1]!.rootInput] = [fresh[1]!.rootInput, fresh[0]!.rootInput];
    const swapped = measure(fresh);
    expect(swapped.summary.efficiency?.caseCounts).toEqual(e.caseCounts);
    const diff = diffScanReports(base, swapped);
    expect(diff.hasRegressions).toBe(true);
    expect(diff.regressionReasons).toContain("case_inputs_changed");
    expect(diff.efficiency.changePct).toBeNull();
    expect(JSON.stringify(diff)).not.toMatch(/example\.com|case:t|prNumber|private-/);
    const legacy = structuredClone(base);
    delete legacy.summary.efficiency!.caseInputFingerprints;
    expect(diffScanReports(legacy, swapped).regressionReasons).not.toContain("case_inputs_changed");
    expect(diffScanReports(base, legacy).regressionReasons).toContain("case_inputs_changed");
  });

  it("also protects excluded cases and repeated labels from a partial substitution", () => {
    const [first, second, draft] = [1, 2, 3].map(n => parse(example(n))[0]!);
    draft!.tags = ["draft", "case:t3"];
    const batch = [first!, second!, draft!];
    const base = measure(batch);
    const changed = { ...draft!, rootInput: first!.rootInput };
    expect(diffScanReports(base, measure([first!, second!, changed])).regressionReasons).toContain("case_inputs_changed");
    const injected = { ...first!, traceId: "fresh", rootInput: second!.rootInput };
    expect(diffScanReports(base, measure([...batch, injected])).regressionReasons).toContain("case_inputs_changed");
  });

  it("learns each tool's observed exact repeat ceiling and blocks the next repetition", () => {
    const policy: HabakiConfig = { version: 1, tools: { lookup: readPolicy, post: writePolicy } };
    function repeated(n: number, copies: number) {
      const raw = example(n);
      const read = raw.observations[1]!;
      for (let i = 1; i < copies; i++) {
        raw.observations.push({ ...read, id: "again-" + i, startTime: iso("00" + (4 + i)), endTime: iso("00" + (5 + i)) });
      }
      return normalizeTraceBundle(raw, policy);
    }
    const training = [1, 2, 3].map(n => repeated(n, 2));
    const report = analyzeTraces(training, { source: "file", config: policy });
    const learned = buildContractFileFromReport(report, { config: policy });
    expect(learned.contracts[0]!.tools.lookup!.maxExactRepeats).toBe(2);
    expect(learned.contracts[0]!.tools.post!.maxExactRepeats).toBe(1);
    expect(checkTracesAgainstContract(training, learned).passed).toBe(true);
    const drift = checkTracesAgainstContract([repeated(4, 3)], learned);
    expect(drift.violations).toContainEqual(expect.objectContaining({
      kind: "repeat_loop_violation", metadata: { observedRepeats: 3, maxExactRepeats: 2 },
    }));
  });
});

describe("outcome gating and performance warnings", () => {
  it("blocks uncertainty by default without converting it to a hard violation", () => {
    const missingAck = parse(example())[0]!;
    missingAck.steps[1]!.output = {};
    const timedOut = parse(example(2))[0]!;
    timedOut.status = "timeout";
    const missingTiming = parse(example(3))[0]!;
    delete missingTiming.steps[0]!.endedAt;
    const batch = [missingAck, timedOut, missingTiming];
    const report = checkTracesAgainstContract(batch, contract);
    expect(report).toMatchObject({
      passed: false, violations: [], strictWarnings: false,
      outcomes: { unverified: 3, reasons: { outcome_timeout: 1, outcome_ack_unknown: 1, outcome_read_unknown: 1 } },
      contractsEvaluated: [{ passed: false, violationCount: 0, warningCount: 3 }],
    });
    expect(report.warnings.every(w => w.metadata.blocking === true)).toBe(true);
    const allowed = checkTracesAgainstContract(batch, contract, { allowUnverified: true });
    expect(allowed).toMatchObject({ passed: true, outcomes: report.outcomes, contractsEvaluated: [{ passed: true }] });
    expect(check(missingAck, { strictWarnings: true, allowUnverified: true }).passed).toBe(false);
    missingAck.steps[1]!.output = { ok: false };
    expect(check(missingAck, { allowUnverified: true })).toMatchObject({
      passed: false, outcomes: { failed: 1 }, violations: [{ kind: "outcome_failed" }],
    });
  });

  it("keeps extra verified reads, latency and byte drift advisory while rejecting unapproved writes", () => {
    const raw = example();
    raw.observations.push({ ...raw.observations[1]!, name: "auxiliary", id: "extra" });
    const trace = parse(raw)[0]!;
    trace.steps[0]!.durationMs = 5000;
    trace.steps[0]!.outputBytes = 5000;
    const options: CheckTracesOptions = { config: { version: 1, tools: { auxiliary: readPolicy } } };
    const result = check(trace, options);
    expect(result).toMatchObject({ passed: true, violations: [], outcomes: { succeeded: 1 }, contractsEvaluated: [{ passed: true }] });
    expect(result.warnings.map(w => w.kind).sort()).toEqual([
      "byte_ceiling_regression", "latency_ceiling_regression", "new_optional_tool",
    ]);
    expect(check(trace, { ...options, strictWarnings: true })).toMatchObject({
      passed: false, violations: [], outcomes: { succeeded: 1 }, contractsEvaluated: [{ passed: false }],
    });
    const unapproved: HabakiConfig["tools"][] = [{}, { auxiliary: writePolicy }, { auxiliary: { ...readPolicy, verified: false } }];
    for (const tools of unapproved) {
      const denied = check(trace, { config: { version: 1, tools }, allowUnverified: true });
      expect(denied.passed).toBe(false);
      expect(denied.violations.map(v => v.kind)).toContain("unapproved_tool");
    }
    const bare = structuredClone(contract);
    bare.contracts[0]!.tools = {};
    trace.steps.find(step => step.canonicalToolKey === "auxiliary")!.policy = readPolicy;
    expect(checkTracesAgainstContract([trace], bare).violations.map(v => v.kind)).toContain("unapproved_tool");
  });
});
