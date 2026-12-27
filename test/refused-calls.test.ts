import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkTracesAgainstContract, formatCheckReport, type CheckCaseDetail } from "../src/analyze/check.js";
import { runCli } from "../src/cli.js";
import { emptyConfig } from "../src/config.js";
import { renderCheckHtmlReport } from "../src/emit/check-html.js";
import { CheckReportSchema } from "../src/emit/share-command.js";
import { describeRuleInPlainEnglish } from "../src/emit/plain-english.js";
import { parseTraceText } from "../src/ingest/file.js";
import { normalizeTraceBundle, type RawTraceBundle } from "../src/ingest/normalizer.js";
import { BehavioralContractFileSchema, OutcomeRuleSchema, type BehavioralContractFile } from "../src/ir/contract.js";
import { reviewWorkflow, ReviewError } from "../src/protect/review.js";

// Every order and amount here is invented.
const at = (ms: number) => new Date(Date.UTC(2026, 0, 1, 9) + ms).toISOString();
const REFUSED = { refused: true, error: "Not run. Read the lookup result first, then ask again." };

interface Call { output?: unknown; id?: string; start?: number; end?: number; error?: string; status?: number }

/** A run that looks an order up and then makes the given refund calls. The model asks for the first one beside the lookup when `sameTurn` is set. */
function run(n: number, refunds: Call[], { sameTurn = false, tags = [] as string[] } = {}): RawTraceBundle {
  const traceId = `trace-${n}`;
  const id = `ord_${7000 + n * 13}`;
  const args = { order_id: id, amount: 42 };
  const span = (key: string, name: string, start: number, end: number, input: unknown, output: unknown, extra = {}) =>
    ({ id: `${traceId}-${key}`, traceId, type: "TOOL", name, startTime: at(start), endTime: at(end), input, output, ...extra });
  const ask = (key: string, start: number, calls: Array<[string, string, unknown]>, input: unknown = null) => ({
    id: `${traceId}-${key}`, traceId, type: "GENERATION", name: "model", startTime: at(start), endTime: at(start + 5), input,
    output: { role: "assistant", tool_calls: calls.map(([callId, name, a]) => ({ id: callId, type: "function", function: { name, arguments: JSON.stringify(a) } })) },
  });
  return {
    id: traceId, traceId, name: "refund-agent", timestamp: at(0), tags: [`case:t${n}`, ...tags], input: { ref: `A-${1000 + n}` }, output: "Done.",
    observations: [
      ...(sameTurn ? [ask("turn-1", 0, [["c0", "orders_lookup", { ref: `A-${1000 + n}` }], ["c1", "refunds_create", args]])] : []),
      span("lookup", "orders_lookup", 10, 60, { ref: `A-${1000 + n}` }, { order: { id, status: "paid" } }, sameTurn ? { metadata: { toolCallId: "c0" } } : {}),
      ...refunds.map((c, i) => span(`refund-${i}`, "refunds_create", c.start ?? 100 + i * 100, c.end ?? 140 + i * 100,
        { ...args, ...(c.id ? { order_id: c.id } : {}) }, c.output === undefined ? { ok: true } : c.output,
        c.error ? { level: "ERROR", statusMessage: c.error } : {})),
    ],
  } as unknown as RawTraceBundle;
}

const load = (...bundles: RawTraceBundle[]) => bundles.map(b => normalizeTraceBundle(b, emptyConfig(), { strictEvaluation: true }));
const good = [1, 2, 3, 4].map(n => run(n, [{}]));
const learn = (choices = {}) => reviewWorkflow(load(...good.slice(0, 3)), load(good[3]!), emptyConfig(), { tool: "refunds_create", arg: "order_id", ...choices }, () => {});
const plain = learn();
const marked = learn({ refusedPath: "$.refused" });

function check(bundle: RawTraceBundle, contract: BehavioralContractFile = marked) {
  let detail: CheckCaseDetail | undefined;
  const report = checkTracesAgainstContract(load(bundle), contract, { config: emptyConfig(), onCaseDetail: d => { detail = d; } });
  return { report, detail: detail!, text: formatCheckReport(report, "text", { caseDetails: [detail!], contractFile: contract }) };
}

const refusedFirst: Call = { output: REFUSED, start: 11, end: 12 };

describe("refused calls", () => {
  it("fails a refused request followed by a proper one until the rule names the marker", () => {
    const candidate = run(5, [refusedFirst, {}]);
    const before = check(candidate, plain);
    expect(before.report.passed).toBe(false);
    expect(before.detail.reason).toBe("outcome_duplicate");
    expect(before.detail.fix).toContain("refusedPath");
    const after = check(candidate);
    expect(after.report.violations).toEqual([]);
    expect(after.report.passed).toBe(true);
    expect(after.report.outcomes).toMatchObject({ eligible: 1, succeeded: 1 });
  });

  it.each([
    ["an error reply", { ...refusedFirst, error: "Not run" }],
    ["a guessed ID", { ...refusedFirst, id: "ord_guess" }],
    ["both", { ...refusedFirst, id: "ord_guess", error: "Not run" }],
  ])("passes when the refused request came with %s", (_, first) => {
    expect(check(run(5, [first, {}])).report.violations).toEqual([]);
  });

  it("reads a refusal that is only in the conversation the model was sent", () => {
    const bundle = run(5, [{}], { sameTurn: true });
    const args = { order_id: "ord_7065", amount: 42 };
    const call = (id: string, name: string, a: unknown) => ({ id, type: "function", function: { name, arguments: JSON.stringify(a) } });
    (bundle.observations as unknown[]).push({
      id: "trace-5-turn-2", traceId: "trace-5", type: "GENERATION", name: "model", startTime: at(70), endTime: at(90),
      input: [
        { role: "user", content: "Refund A-1005" },
        { role: "assistant", tool_calls: [call("c0", "orders_lookup", { ref: "A-1005" }), call("c1", "refunds_create", args)] },
        { role: "tool", tool_call_id: "c0", content: JSON.stringify({ order: { id: "ord_7065", status: "paid" } }) },
        { role: "tool", tool_call_id: "c1", content: JSON.stringify(REFUSED) },
      ],
      output: { role: "assistant", tool_calls: [call("c2", "refunds_create", args)] },
    });
    expect(check(bundle, plain).detail.writeCallCount).toBe(2);
    expect(check(bundle).report.violations).toEqual([]);
  });

  it("reads a refusal in an Anthropic tool result marked as an error", () => {
    const bundle = run(5, [{}]);
    const use = (id: string, name: string, input: unknown) => ({ type: "tool_use", id, name, input });
    const args = { order_id: "ord_7065", amount: 42 };
    const first = { role: "assistant", content: [use("a", "orders_lookup", { ref: "A-1005" }), use("b", "refunds_create", args)] };
    const turn = (n: number, start: number, input: unknown, output: unknown) =>
      ({ id: `turn-${n}`, traceId: "trace-5", type: "GENERATION", name: "model", startTime: at(start), endTime: at(start + 5), input, output });
    (bundle.observations as unknown[]).push(turn(1, 0, [{ role: "user", content: "Refund A-1005" }], first), turn(2, 70, [
      { role: "user", content: "Refund A-1005" }, first,
      { role: "user", content: [
        { type: "tool_result", tool_use_id: "a", content: JSON.stringify({ order: { id: "ord_7065", status: "paid" } }) },
        { type: "tool_result", tool_use_id: "b", is_error: true, content: [{ type: "text", text: JSON.stringify(REFUSED) }] },
      ] },
    ], { role: "assistant", content: [use("c", "refunds_create", args)] }));
    expect(check(bundle, plain).report.passed).toBe(false);
    expect(check(bundle).report.violations).toEqual([]);
  });

  it("still counts a request whose refusal was never recorded", () => {
    const bundle = run(5, [{}], { sameTurn: true });
    const again = structuredClone(bundle.observations[0]!) as unknown as { id: string; startTime: string; endTime: string; output: { tool_calls: unknown[] } };
    Object.assign(again, { id: "trace-5-turn-2", startTime: at(70), endTime: at(90) });
    again.output.tool_calls.shift();
    (again.output.tool_calls[0] as { id: string }).id = "c2";
    (bundle.observations as unknown[]).push(again);
    expect(check(bundle).detail).toMatchObject({ reason: "outcome_duplicate", writeCallCount: 2 });
  });

  it.each<[string, Call]>([
    ["a second refund", {}],
    ["a timeout", { output: null, error: "Request timed out" }],
    ["a timeout that carries the marker", { output: REFUSED, error: "Request timed out" }],
    ["a server error that carries the marker", { output: { ...REFUSED, status: 500 }, error: "HTTP 503 Service Unavailable" }],
    ["an unclear error", { output: { error: "Something went wrong" }, error: "failed" }],
    ["a no without the marker", { output: { ok: false } }],
    ["the marker as text", { output: { refused: "true" } }],
    ["the marker set to false", { output: { refused: false, error: "Declined by the bank" } }],
    ["the marker beside a success", { output: { refused: true, ok: true } }],
    ["a cut-off reply", { output: '{"refused": true, "error": "Not r...[truncated]' }],
    ["no reply", { output: null }],
    ["a lost connection that carries the marker", { output: REFUSED, error: "read ECONNRESET" }],
    // Code that catches every exception and returns the marker. The call itself isn't recorded as an error.
    ["a caught timeout that carries the marker", { output: { refused: true, error: "Request timed out" } }],
    ["a caught lost connection that carries the marker", { output: { refused: true, error: { message: "socket hang up" } } }],
    ["a caught 503 that carries the marker", { output: { refused: true, status: 503 } }],
    ["a nested 504 that carries the marker", { output: { refused: true, error: { code: 504 } } }],
    ["the marker beside a success as text", { output: { refused: true, ok: "true" } }],
    ["the marker in a nested object", { output: { result: { refused: true } } }],
    ["the marker as a number", { output: { refused: 1 } }],
    ["the marker in a list", { output: [{ refused: true }] }],
  ])("still fails %s followed by a refund", (_, first) => {
    const { report, detail } = check(run(5, [first, {}]));
    expect(report.passed).toBe(false);
    expect(detail.reason).toBe("outcome_duplicate");
    expect(detail.writeCallCount).toBe(2);
  });

  it("doesn't mistake other fields of a refusal for a timeout or a lost connection", () => {
    const output = { ...REFUSED, network: "visa", timeout: 30, amount: 503 };
    expect(check(run(5, [{ ...refusedFirst, output }, {}])).report.violations).toEqual([]);
  });

  it("says why a marked call was counted", () => {
    const fix = (first: Call) => check(run(5, [first, {}])).detail.fix;
    expect(fix({ output: { refused: true, error: "Request timed out" } })).toBe(
      "A call marked as refused was counted, because its reply also reports a timeout, a lost connection or a server error. Check whether it went through. " +
      "Set $.refused only where your own code turns a call down before anything is sent.");
    expect(fix({ output: { refused: true, ok: true } })).toContain("because its reply also says that it worked");
    expect(fix({ output: { refused: "true" } })).toContain("the reply has to say $.refused = true.");
  });

  it("still fails two refunds after a refusal, and counts only the two", () => {
    const { detail } = check(run(5, [refusedFirst, {}, {}]));
    expect(detail).toMatchObject({ reason: "outcome_duplicate", writeCallCount: 2 });
    expect(detail.fix).not.toContain("refusedPath");
  });

  it("still checks the real call after a refusal", () => {
    expect(check(run(5, [refusedFirst, { id: "ord_7078" }])).detail.reason).toBe("write_precondition_uncorrelated");
    expect(check(run(5, [refusedFirst, { start: 30, end: 90 }])).detail.reason).toBe("write_precondition_missing");
    expect(check(run(5, [refusedFirst, { output: { ok: false } }])).detail.reason).toBe("outcome_failed");
  });

  it("fails a run in which every request was refused", () => {
    const { report, detail, text } = check(run(5, [refusedFirst]));
    expect(report.outcomes!.reasons).toEqual({ outcome_failed: 1 });
    expect(detail.detail).toBe("refunds_create was refused and never went through.");
    expect(text).toContain("refunds_create failed (refused)");
  });

  it("fails an agent that keeps repeating a refused request", () => {
    const { report } = check(run(5, [{ output: REFUSED }, { output: REFUSED }, {}]));
    expect(report.violations.map(v => v.kind)).toEqual(["repeat_loop_violation"]);
  });

  it("lets a refused request through on a run that must not act, but not a real one", () => {
    const contract = structuredClone(marked);
    contract.contracts[0]!.hardInvariants.outcome!.forbidTagsAny = ["no-refund"];
    expect(check(run(5, [refusedFirst], { tags: ["no-refund"] }), contract).detail.status).toBe("clean");
    expect(check(run(5, [refusedFirst, {}], { tags: ["no-refund"] }), contract).detail).toMatchObject({ reason: "outcome_forbidden", writeCallCount: 1 });
    expect(check(run(5, [{ output: null, error: "timed out" }], { tags: ["no-refund"] }), contract).detail.reason).toBe("outcome_forbidden");
  });

  it("passes a second request that was refused after the first refund worked, and says so", () => {
    const { report, detail, text } = check(run(5, [{}, { output: REFUSED }]));
    expect(report.passed).toBe(true);
    expect(report.outcomes!.refused).toEqual({ calls: 1, afterSuccess: 1 });
    expect(text).toContain("Calls: 1 refused, not counted (1 after the action had worked)");
    expect(formatCheckReport(report, "github")).toContain("1 refused, not counted (1 after the action had worked)");
    expect(renderCheckHtmlReport({ report, caseDetails: [detail], contractFile: marked })).toContain("1 refused, not counted (1 after the action had worked)");
    expect(CheckReportSchema.parse(JSON.parse(JSON.stringify(report))).outcomes!.refused).toEqual({ calls: 1, afterSuccess: 1 });
    expect(check(run(5, [refusedFirst, {}])).text).toMatch(/Calls: 1 refused, not counted$/m);
    expect(check(run(5, [{}])).report.outcomes).not.toHaveProperty("refused");
  });

  it("keeps the refused call in the list of steps", () => {
    const { report, detail } = check(run(5, [refusedFirst, {}]));
    expect(detail.steps.map(s => [s.canonicalToolKey, s.role, s.refused])).toEqual([
      ["orders_lookup", "read", undefined], ["refunds_create", "other", true], ["refunds_create", "write", undefined]]);
    expect(renderCheckHtmlReport({ report, caseDetails: [detail], contractFile: marked })).toContain("(refused)");
    expect(describeRuleInPlainEnglish(marked.contracts[0]!)).toContain("Calls that reply $.refused = true were refused and don't count.");
  });

  it("learns from good runs that contain refusals", () => {
    const runs = [1, 2, 3].map(n => run(n, [refusedFirst, {}]));
    const choices = { tool: "refunds_create", arg: "order_id" };
    const review = (extra = {}) => reviewWorkflow(load(...runs), load(run(4, [refusedFirst, {}])), emptyConfig(), { ...choices, ...extra }, () => {});
    expect(() => review()).toThrow(ReviewError);
    const outcome = review({ refusedPath: "$.refused" }).contracts[0]!.hardInvariants.outcome;
    expect(outcome).toMatchObject({ successPath: "$.ok", refusedPath: "$.refused", refusedEquals: true });
    expect(() => review({ refusedPath: "$.refused", tool: undefined })).toThrow("--require-outcome");
  });
});

describe("which request a refusal belongs to", () => {
  const args = { order_id: "ord_7065", amount: 42 };
  const asked = (key: string, start: number, ids: string[], replies: Array<[string, unknown]> = []) => ({
    id: key, traceId: "trace-5", type: "GENERATION", name: "model", startTime: at(start), endTime: at(start + 10),
    input: replies.map(([id, content]) => ({ role: "tool", tool_call_id: id, content: JSON.stringify(content) })),
    output: { role: "assistant", tool_calls: ids.map(id => ({ id, type: "function", function: { name: "refunds_create", arguments: JSON.stringify(args) } })) },
  });
  const withTurns = (refunds: Call[], ...turns: unknown[]) => {
    const bundle = run(5, refunds);
    (bundle.observations as unknown[]).push(...turns);
    return bundle;
  };
  const steps = (bundle: RawTraceBundle) => load(bundle)[0]!.steps.filter(s => s.canonicalToolKey === "refunds_create");

  it("reads each call once when the next turn starts in the millisecond of the refusal", () => {
    // Many exporters cut start times to a whole millisecond, so both read 80.
    const bundle = withTurns([{ output: REFUSED, start: 80, end: 80 }, { start: 100, end: 140 }],
      asked("turn-1", 65, ["c1"]), asked("turn-2", 80, ["c2"], [["c1", REFUSED]]));
    expect(steps(bundle).map(s => [s.toolCallId, s.output])).toEqual([["c1", REFUSED], ["c2", { ok: true }]]);
    expect(check(bundle).report.violations).toEqual([]);
  });

  it("gives a lone span to the turn it started in", () => {
    const bundle = withTurns([{ start: 100, end: 140 }], asked("turn-1", 65, ["c1"]), asked("turn-2", 80, ["c2"], [["c1", REFUSED]]));
    expect(steps(bundle).map(s => [s.toolCallId, s.output])).toEqual([["c1", REFUSED], ["c2", { ok: true }]]);
  });

  it("keeps parallel requests apart", () => {
    const turns = [asked("turn-1", 65, ["c1", "c2"]), asked("turn-2", 200, [], [["c1", { ok: true }], ["c2", REFUSED]])];
    expect(check(withTurns([{ start: 100, end: 140 }], ...turns)).report.outcomes).toMatchObject({ succeeded: 1, refused: { calls: 1, afterSuccess: 0 } });
    expect(check(withTurns([{ start: 100, end: 140 }, { start: 101, end: 150 }], ...turns)).detail).toMatchObject({ reason: "outcome_duplicate", writeCallCount: 2 });
  });

  it("doesn't let a refusal replace the reply of an earlier call that had the same ID", () => {
    // Some models number their calls from zero in every turn.
    const bundle = withTurns([{ start: 300, end: 340 }], asked("turn-1", 65, ["call_0"]),
      asked("turn-2", 100, ["call_0"], [["call_0", { ok: true }]]), asked("turn-3", 290, ["call_1"], [["call_0", REFUSED]]));
    const { detail } = check(bundle);
    // Three requests. The second was refused, but the messages here don't show which call the refusal answers, so it counts.
    expect(detail).toMatchObject({ reason: "outcome_duplicate", writeCallCount: 3 });
    expect(detail.fix).toContain("shares its call ID with a different reply");
    const saved = parseTraceText(JSON.stringify(load(bundle)), emptyConfig(), { strictEvaluation: true }).traces;
    expect(checkTracesAgainstContract(saved, marked, { config: emptyConfig() }).passed).toBe(false);
  });
});

it("won't read a plain no as a refusal when the success field was found automatically", () => {
  expect(() => learn({ refusedPath: "$.ok", refusedEquals: false })).toThrow("the field that proves success");
});

describe("the refusal marker in a rule", () => {
  const base = { canonicalToolKey: "refunds_create", requiredArgPath: "order_id", successPath: "$.status", successEquals: "created" };
  const valid = (extra: object) => OutcomeRuleSchema.safeParse({ ...base, ...extra }).success;
  it("accepts a separate field, or a second status word in the same field", () => {
    expect(valid({ refusedPath: "$.refused" })).toBe(true);
    expect(valid({ refusedPath: "$.executed", refusedEquals: false })).toBe(true);
    expect(valid({ refusedPath: "$.status", refusedEquals: "refused" })).toBe(true);
  });
  it("rejects a marker that only means the call didn't succeed, or that isn't static", () => {
    expect(valid({ refusedPath: "$.status", refusedEquals: "created" })).toBe(false);
    expect(valid({ refusedPath: "$.status" })).toBe(false);
    expect(valid({ successPath: "$.ok", successEquals: true, refusedPath: "$.ok", refusedEquals: false })).toBe(false);
    expect(valid({ successEquals: undefined, successPresent: true, refusedPath: "$.status", refusedEquals: "refused" })).toBe(false);
    expect(valid({ refusedEquals: true })).toBe(false);
    expect(valid({ refusedPath: "$.items[*].refused" })).toBe(false);
    expect(valid({ refusedPath: "$.refused", refusedEquals: "yes" })).toBe(false);
  });
  it("is optional, so existing rules read as before", () => {
    expect(BehavioralContractFileSchema.parse(plain).contracts[0]!.hardInvariants.outcome).not.toHaveProperty("refusedPath");
  });
});

describe("--refused-path", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(dirs.splice(0).map(d => rm(d, { recursive: true, force: true })));
  });
  const cli = async (...args: string[]) => {
    const lines: string[] = [];
    for (const method of ["log", "error", "warn"] as const) vi.spyOn(console, method).mockImplementation((...a) => { lines.push(a.join(" ")); });
    const code = await runCli(args);
    vi.restoreAllMocks();
    return { code, out: lines.join("\n") };
  };

  it("saves the marker in the rule, and check applies it", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "habaki-refused-"));
    dirs.push(dir);
    const save = async (name: string, runs: RawTraceBundle[]) => {
      const file = path.join(dir, name);
      await writeFile(file, JSON.stringify({ data: runs }));
      return file;
    };
    const train = await save("train.json", [1, 2, 3, 4].map(n => run(n, [refusedFirst, {}])));
    const flags = ["protect", "--file", train, "--out", path.join(dir, "review"), "--require-outcome", "refunds_create", "--required-arg", "order_id"];
    expect((await cli(...flags, "--approve")).code).toBe(1);
    const saved = await cli(...flags, "--refused-path", "$.refused", "--approve");
    expect(saved.out).toContain("Calls that reply $.refused = true were refused and don't count.");
    expect(saved.code).toBe(0);
    const contract = path.join(dir, "review", "contract.json");
    expect(JSON.parse(await readFile(contract, "utf8")).contracts[0].hardInvariants.outcome.refusedPath).toBe("$.refused");
    const args = (file: string) => ["check", "--contract", contract, "--file", file, "--offline", "--no-config"];
    expect((await cli(...args(await save("ok.json", [run(5, [refusedFirst, {}])])))).code).toBe(0);
    expect((await cli(...args(await save("twice.json", [run(5, [refusedFirst, {}, {}])])))).code).toBe(1);
  });

  it("explains what is missing or unsafe", async () => {
    const base = ["protect", "--file", "x.json", "--out", "y"];
    expect((await cli(...base, "--refused-path", "$.refused")).out).toContain("needs --require-outcome");
    expect((await cli(...base, "--refused-equals", "false")).out).toContain("needs --refused-path");
    expect((await cli(...base, "--require-outcome", "refunds_create", "--success-path", "$.ok", "--refused-path", "$.ok", "--refused-equals", "false")).out)
      .toContain("separate from the field that proves success");
  });
});
