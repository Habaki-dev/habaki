import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { checkTracesAgainstContract, formatCheckReport, type CheckCaseDetail } from "../src/analyze/check.js";
import { emptyConfig } from "../src/config.js";
import { formatCheckMarkdown } from "../src/emit/repair.js";
import { describeRuleInPlainEnglish } from "../src/emit/plain-english.js";
import { normalizeTraceBundle } from "../src/ingest/normalizer.js";
import { BehavioralContractFileSchema, type BehavioralContractFile } from "../src/ir/contract.js";
import { runCli } from "../src/cli.js";
import { describePlainRule } from "../src/protect/command.js";
import { diagnoseWorkflow } from "../src/protect/diagnose.js";
import { ReviewError, reviewWorkflow, type Choices } from "../src/protect/review.js";
import { runGuidedReview } from "../src/protect/wizard.js";
import { createTraceRecorder } from "../src/sdk/recorder.js";

// All of this data is synthetic.
type Call = [name: string, input: Record<string, unknown>, output: unknown, opts?: Record<string, unknown>];
interface Run { input: unknown; calls: Call[] }

const normalize = (runs: Run[]) => {
  const recorder = createTraceRecorder({ baseTimeIso: "2026-12-01T10:00:00.000Z" });
  runs.forEach(({ input, calls }, i) => {
    const run = recorder.case(`t${i + 1}`, { input });
    for (const [name, args, output, opts] of calls) run.tool(name, args, output, opts);
    run.finish({ output: "done" });
  });
  return recorder.toTraces().map(t => normalizeTraceBundle(t, emptyConfig(), { strictEvaluation: true }));
};
function learn(runs: Run[], choices: Choices = {}) {
  const lines: string[] = [];
  const traces = normalize(runs);
  const contract = reviewWorkflow(traces.slice(0, -1), traces.slice(-1), emptyConfig(), choices, line => lines.push(line));
  return { contract, preview: lines.join("\n"), rules: contract.contracts[0]!.hardInvariants };
}
function refused(runs: Run[], choices: Choices = {}): ReviewError {
  try { learn(runs, choices); } catch (error) { if (error instanceof ReviewError) return error; throw error; }
  throw new Error("Expected a ReviewError");
}
function check(run: Run, contract: BehavioralContractFile, allowUnverified = false) {
  const details: CheckCaseDetail[] = [];
  const report = checkTracesAgainstContract(normalize([run]), contract, { allowUnverified, onCaseDetail: d => details.push(d) });
  return {
    passed: report.passed, text: formatCheckReport(report, "text", { caseDetails: details, contractFile: contract }),
    reasons: [...report.violations.map(v => v.kind), ...report.warnings.filter(w => w.metadata.blocking).map(w => w.kind)],
  };
}

const event = (n: number, reply: unknown = { event_id: `evt_90${n}1`, status: "confirmed" }): Call => ["create_event", { title: `Meeting ${n}`, attendee: `person${n}@example.com` }, reply];
const clock: Call = ["get_time", {}, { now: "noon" }];
const run = (n: number, ...calls: Call[]): Run => ({ input: { message: `Plan something with person${n}@example.com` }, calls });
/** The action names no record, so no lookup can give it one. */
const good = [1, 2, 3, 4, 5].map(n => run(n, clock, event(n)));
const PLAIN = { onlyOnce: true };

describe("a rule that only counts the action", () => {
  it("is the way out when the rule with a lookup is refused", () => {
    const error = refused(good);
    expect(error.onlyOnce).toBe("create_event");
    expect(error.alternatives.some(alt => alt.onlyOnce)).toBe(false);
    expect(describePlainRule()).toContain("the action runs exactly once");
    expect(describePlainRule()).toContain("leave out --check-lookup");
  });

  it("says what it can't see", () => {
    const { contract, rules, preview } = learn(good, PLAIN);
    expect(rules.outcome).toMatchObject({ canonicalToolKey: "create_event", onlyOnce: true, requiredArgPath: "", successPath: "" });
    expect(rules).toMatchObject({ writePreconditions: [], enforceApprovedTools: false, failOnHighSeveritySecurity: false });
    expect(preview).toContain("create_event on the wrong record");
    expect(preview).toContain("A failure that the reply doesn't mention.");
    expect(describeRuleInPlainEnglish(contract.contracts[0]!)).toBe("Every run must call create_event exactly once, and its reply must show no failure. Nothing else is checked.");
  });

  const { contract } = learn(good, PLAIN);
  it.each<[string, Call[], string[]]>([
    ["the action ran once", [clock, event(1)], []],
    ["a new tool was used and a lookup was skipped", [["send_email", { to: "a@example.com" }, { ok: true }], event(1)], []],
    ["another tool ran many times", [clock, clock, clock, clock, event(1)], []],
    ["the reply is an ordinary text", [event(1, "Event created for Monday")], []],
    ["the reply is a list of texts", [event(1, [{ type: "text", text: "Event created" }])], []],
    ["the first try was clearly turned down", [["create_event", { title: "x" }, { error: "attendee is required" }], event(1)], []],
    ["the action never ran", [clock], ["outcome_missing"]],
    ["the action ran twice", [event(1), event(1)], ["outcome_duplicate"]],
    ["the action ran twice and only said true", [event(1, true), event(1, true)], ["outcome_duplicate"]],
    ["the action ran twice and replied in words", [event(1, "Event created"), event(2, "Event created")], ["outcome_duplicate"]],
    ["a harmless call of another tool looks risky", [["open_page", { url: "http://localhost:3000" }, { ok: true }], event(1)], []],
    ["it was tried again after a timeout", [["create_event", { title: "x" }, { error: "timeout" }], event(1)], ["outcome_duplicate"]],
    ["the reply has an error", [event(1, { error: "calendar is locked" })], ["outcome_failed"]],
    ["the reply says no", [event(1, { success: false })], ["outcome_failed"]],
    ["the status is a failure", [event(1, { status: "rejected" })], ["outcome_failed"]],
    ["the reply is an error in words", [event(1, "Error: calendar is locked")], ["outcome_failed"]],
    ["an MCP server replied with an error in words", [event(1, [{ type: "text", text: "Error: calendar is locked" }])], ["outcome_failed"]],
    ["the reply is missing", [event(1, null)], ["outcome_evidence_unavailable"]],
    ["the reply is empty", [event(1, "")], ["outcome_ack_unknown"]],
    ["the reply is an empty object", [event(1, {})], ["outcome_ack_unknown"]],
    ["the reply is a list with an empty text", [event(1, [{ type: "text", text: " " }])], ["outcome_ack_unknown"]],
    ["the reply is a wrapper around nothing", [event(1, { result: null })], ["outcome_ack_unknown"]],
    ["the reply is MCP's empty list", [event(1, { content: [] })], ["outcome_ack_unknown"]],
    ["the reply is a wrapper around a result", [event(1, { result: "created" })], []],
    ["the reply is a number", [event(1, 0)], []],
    ["the reply is true", [event(1, true)], []],
    ["the reply is false", [event(1, false)], ["outcome_failed"]],
    ["the reply is false as a text", [event(1, "False")], ["outcome_failed"]],
    ["the success field is false as a text", [event(1, { success: "False" })], ["outcome_failed"]],
    ["the reply is a Python exception", [event(1, "ValueError: no such calendar")], ["outcome_failed"]],
    ["the reply is an exception with its module", [event(1, "requests.exceptions.HTTPError: 500")], ["outcome_failed"]],
    ["the reply only names an error log", [event(1, "ErrorLog entry created")], []],
    ["permission was denied", [event(1, "Permission denied")], ["outcome_failed"]],
    ["the reply says that nothing changed", [event(1, { updated: false })], ["outcome_ack_unknown"]],
  ])("when %s", (_, calls, reasons) => {
    const result = check(run(1, ...calls), contract);
    expect(result.reasons).toEqual(reasons);
    expect(result.passed).toBe(!reasons.length);
  });

  it.each<unknown>([
    "Refund failed", "Refund failed. This cannot be undone.", "Order 7 not found, so it cannot be modified", "Refund failed: insufficient funds", "Refund failed \u2013 no funds", "Refund failed - no funds", "The payment was declined.", "Your request has been denied", "Order 7 not found",
    "Event could not be created", "The request timed out", "HTTP 500", "HTTP/1.1 500 Internal Server Error", "Status code: 404", "503 Service Unavailable",
    "Internal server error", "An unexpected error occurred", "Something went wrong", "I'm unable to do that", "We were unable to do that",
    "1 validation error for call[create_event]\naccess_token\n  Unexpected keyword argument", "Input validation error: None is not of type 'string'",
    // What the OpenAI Agents SDK sends back by default.
    "An error occurred while running the tool. Please try again. Error: missing required parameters: title", "Error: 0 rows matched", "There was an error", "There were 2 errors", "Invalid order submitted", "Unauthorized access reported by the server: try again",
    { request_id: "r1", message: "Event creation failed" }, { traceId: "t1", detail: "Event creation failed" }, "Error: no such calendar", "Errors: 0, Failed: 2", "Failed to add the event",
    { result: "Event creation failed" }, { status: "Creation failed" }, { message: "HTTP 500" }, { message: "Error: calendar is locked" }, { data: { message: "Calendar not found" } },
    [{ type: "text", text: "Event creation failed" }], { content: [{ type: "text", text: "Event creation failed" }] }, [{ type: "text", text: '{"success":false}' }],
  ])("fails a reply that says so in words: %j", reply => {
    expect(check(run(1, event(1, reply)), contract).reasons).toEqual(["outcome_failed"]);
  });

  it.each<unknown>([
    "Error count: 0", "Errors: 0", "Validation errors: 0", "Validation error count: 0", "Error: none", "Failed: 0, succeeded: 5", "0 items failed", "No items failed", "Failed payment recorded", "Error log entry created",
    "Status set to failed", "Order marked as declined", "Ticket created: login failed", "Created a ticket about a login that failed", "500 units ordered", "HTTP 200", "Event created. This cannot be undone.", "This action cannot be undone", "This booking cannot be cancelled",
    "There were no errors", "There were 0 errors", "Unauthorized transactions: 0", "Unauthorized charge refunded", "Declined order refunded", "Exception request approved", "First attempt failed, retry succeeded", "An event cannot be moved once sent",
    // The tool sends back the title that it got.
    "Meeting 1", { ticket_id: "TK-9001", message: "Login failed" }, { message: "Event created" }, { event_id: "evt_1", description: "Refund failed" },
  ])("doesn't take this reply for a failure: %j", reply => {
    expect(check(run(1, event(1, reply)), contract).reasons).toEqual([]);
  });

  it("knows a refusal from a warning by the name of the tool", () => {
    const cancel = (n: number, reply: unknown): Call => ["cancel_order", { order: `ORD-55${n}1` }, reply];
    const { contract: rule } = learn([1, 2, 3, 4, 5].map(n => run(n, cancel(n, { ok: true }))), PLAIN);
    expect(check(run(1, cancel(1, "Order cannot be cancelled")), rule).reasons).toEqual(["outcome_failed"]);
    expect(check(run(1, cancel(1, "Order cancelled. This cannot be undone")), rule).reasons).toEqual([]);
  });

  it("doesn't take the agent's own words for a failure", () => {
    const own: Call = ["create_event", { title: "Refund failed", attendee: "person1@example.com" }, "Refund failed"];
    expect(check(run(1, own), contract).reasons).toEqual([]);
    const reject: Call = ["create_event", { title: "x", attendee: "person1@example.com", decision: "reject" }, "Request rejected"];
    expect(check(run(1, reject), contract).reasons).toEqual([]);
  });

  it("says that a reply is empty, and not that the agent asked for a trial", () => {
    expect(check(run(1, event(1, {})), contract).text).toContain("The reply of create_event is empty");
    expect(check(run(1, event(1, { updated: false })), contract).text).toContain("says that nothing changed, or the agent asked for a trial");
  });

  it("says what is wrong with runs in which nothing can be counted", () => {
    const calls = (...of: Call[][]) => refused(of.map((one, i) => ({ input: { n: i }, calls: one })), PLAIN);
    expect(calls([], [], [], []).code).toBe("no_tool_calls");
    expect(calls([clock], [clock], [clock], [clock]).code).toBe("only_lookups");
    expect(calls([event(1), event(1)], [event(2)], [event(3)], [event(4)]).code).toBe("repeated_write");
    expect(refused(good, { ...PLAIN, tool: "create_evnt" }).code).toBe("required_tool_unknown");
    const inSubagent = normalize(good).map(t => ({ ...t, steps: t.steps.map(s => ({ ...s, agentScopeId: "helper" })) }));
    expect(() => reviewWorkflow(inSubagent.slice(0, -1), inSubagent.slice(-1), emptyConfig(), PLAIN, () => {})).toThrow(expect.objectContaining({ code: "subagent_only" }));
  });

  it("asks which tool is meant if several run once", () => {
    const error = refused(good.map((one, i) => ({ ...one, calls: [...one.calls, ["send_invite", { to: `person${i}@example.com` }, { ok: true }] as Call] })), PLAIN);
    expect(error.code).toBe("ambiguous_target");
    expect(error.alternatives.map(alt => alt.tool).sort()).toEqual(["create_event", "send_invite"]);
  });

  it("refuses good runs in which the action failed", () => {
    expect(refused(good.map((one, i) => i ? one : run(1, clock, event(1, { error: "calendar is locked" }))), PLAIN).code).toBe("verification_failed");
  });

  it("checks that a run which must not act stays out", () => {
    const { contract: tagged } = learn(good, { ...PLAIN, forbidTags: ["no-act"] });
    const beside = (...calls: Call[]) => checkTracesAgainstContract(normalize([good[1]!, run(1, ...calls)]).map((t, i) => i ? { ...t, tags: [...t.tags, "no-act"] } : t), tagged);
    expect(beside(clock).passed).toBe(true);
    expect(beside(clock, event(1)).passed).toBe(false);
  });

  it("can't be mixed with a stricter rule by hand", () => {
    const mixed = structuredClone(contract);
    mixed.contracts[0]!.hardInvariants.outcome!.successPath = "$.ok";
    expect(BehavioralContractFileSchema.safeParse(mixed).success).toBe(false);
    const empty = structuredClone(contract);
    delete empty.contracts[0]!.hardInvariants.outcome!.onlyOnce;
    expect(BehavioralContractFileSchema.safeParse(empty).success).toBe(false);
  });
});

describe("an action that is sent again with the same idempotency key", () => {
  const pay = (key: string, reply: unknown = { ok: true }, opts?: Record<string, unknown>): Call => ["create_payout", { amount: 5, idempotency_key: key }, reply, opts];
  const late = (key: string) => pay(key, { error: "Request timed out" }, { isError: true });
  const runs = [1, 2, 3, 4, 5].map(n => run(n, ...(n === 2 ? [late("key-2")] : []), pay(`key-${n}`)));
  it("counts once, also in a good run, and the preview says so", () => {
    const { contract, rules, preview } = learn(runs, PLAIN);
    expect(rules.outcome).toEqual({ canonicalToolKey: "create_payout", onlyOnce: true, ignoreClearRefusals: true, retryKeyPath: "idempotency_key", requiredArgPath: "", successPath: "" });
    expect(preview).toContain('The same request sent again with the same "idempotency_key"');
    expect(check(run(1, late("a"), pay("a")), contract).passed).toBe(true);
    expect(check(run(1, late("a"), pay("b")), contract).reasons).toEqual(["outcome_duplicate"]);
    expect(check(run(1, pay("a"), pay("a")), contract).reasons).toEqual(["outcome_duplicate"]);
    expect(check(run(1, late("a"), late("a")), contract).passed).toBe(false);
  });
  it("counts twice with --strict, and the advice in that result works", () => {
    const { contract } = learn(runs.filter((_, i) => i !== 1), { ...PLAIN, strict: true });
    const result = check(run(1, late("a"), pay("a")), contract);
    expect(result.reasons).toEqual(["outcome_duplicate"]);
    expect(result.text).toContain('add "retryKeyPath": "idempotency_key" to the "outcome" of contract.json');
    contract.contracts[0]!.hardInvariants.outcome!.retryKeyPath = "idempotency_key";
    expect(check(run(1, late("a"), pay("a")), BehavioralContractFileSchema.parse(contract)).passed).toBe(true);
  });
});

it("counts every run in the list of problems for a coding assistant", () => {
  const { contract } = learn(good, PLAIN);
  const report = checkTracesAgainstContract(normalize([run(1, clock), run(2, clock), run(3, event(3))]), contract, {});
  expect(formatCheckMarkdown(report)).toContain("- 2 × ");
});

describe("with --id-seen-earlier", () => {
  const { contract, preview } = learn(good, { ...PLAIN, idSeenEarlier: true });
  const to = (attendee: string): Run => run(1, ["create_event", { title: "x", attendee }, { event_id: "evt_1" }]);
  it("also finds an address that came from nowhere, and still not a wrong one that the run shows", () => {
    expect(preview).toContain('3. ID seen        The "attendee" was somewhere earlier');
    expect(check(to("person1@example.com"), contract).passed).toBe(true);
    expect(check(to("made.up@example.com"), contract).reasons).toEqual(["outcome_id_unseen"]);
  });
  it("says so when the action has nothing to look for", () => {
    expect(refused(good.map(one => ({ ...one, calls: one.calls.map((call): Call => call[0] === "create_event" ? ["create_event", { title: "x" }, call[2]] : call) })), { ...PLAIN, idSeenEarlier: true }).code).toBe("no_correlation");
  });
});

it("says in the fit check what is left out", () => {
  const { verdict, checks, outsideContractScope } = diagnoseWorkflow({ choices: PLAIN, config: emptyConfig(), hasConfig: false, hasHoldout: false, train: { traces: normalize(good), format: "recorder" } });
  expect(verdict).toBe("eligible");
  expect(checks[3]!.detail).toContain("not part of the plain rule");
  expect(outsideContractScope[0]).toContain("Everything but the count and the reply of one tool");
});

it("is the last offer in a terminal after --check-lookup, and Enter doesn't take it", async () => {
  const ask = async (answer: string) => {
    const shown: string[] = [];
    const traces = normalize(good.map(one => ({ ...one, calls: one.calls.map((call): Call => call[0] === "create_event" ? ["create_event", { title: call[1].title }, call[2]] : call) })));
    const result = await runGuidedReview({ train: traces.slice(0, -1), held: traces.slice(-1), config: emptyConfig(), initialChoices: {}, io: { print: line => { shown.push(line); }, ask: async () => answer } });
    return { result, text: shown.join("\n") };
  };
  const { result, text } = await ask("1");
  expect(result?.contract.contracts[0]!.hardInvariants.outcome!.onlyOnce).toBe(true);
  expect(text).toContain("Selected flags · --require-outcome create_event");
  expect((await ask("")).result).toBeNull();
});

describe("in a terminal", () => {
  const ask = async (runs: Run[], answer: string) => {
    const questions: string[] = [];
    const shown: string[] = [];
    const traces = normalize(runs);
    const result = await runGuidedReview({ train: traces.slice(0, -1), held: traces.slice(-1), config: emptyConfig(), initialChoices: PLAIN,
      io: { print: line => { shown.push(line); }, ask: async question => { questions.push(question); return answer; } } });
    return { outcome: result?.contract.contracts[0]!.hardInvariants.outcome, questions, text: shown.join("\n") };
  };
  it("asks about the extra check, and Enter leaves it out", async () => {
    const enter = await ask(good, "");
    expect(enter.questions).toHaveLength(1);
    expect(enter.questions[0]).toContain('Also fail a run if its "attendee" is nowhere earlier');
    expect(enter.outcome).toMatchObject({ onlyOnce: true });
    expect(enter.outcome!.idSeenEarlier).toBeUndefined();
    const yes = await ask(good, "y");
    expect(yes.outcome).toMatchObject({ onlyOnce: true, idSeenEarlier: true, requiredArgPath: "attendee" });
    expect(yes.text).toContain("Selected flags · --id-seen-earlier");
    expect(yes.text.match(/Proposed rule/g)).toHaveLength(1);
  });
  it("doesn't ask if the runs show no ID to check", async () => {
    const without = good.map(one => ({ ...one, calls: one.calls.map((call): Call => call[0] === "create_event" ? ["create_event", { title: "x" }, call[2]] : call) }));
    expect((await ask(without, "y")).questions).toEqual([]);
  });
});

describe("the command", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "habaki-plain-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  afterEach(() => vi.restoreAllMocks());
  // An agent that fits both rules: the lookup gives the action its ID.
  const recorder = createTraceRecorder({ baseTimeIso: "2026-12-01T10:00:00.000Z" });
  [1, 2, 3, 4, 5].forEach(n => {
    const one = recorder.case(`t${n}`, { input: { order: `ORD-55${n}` } });
    one.tool("get_order", { order: `ORD-55${n}` }, { charge_id: `ch_90${n}1` });
    one.tool("create_refund", { charge_id: `ch_90${n}1` }, { ok: true });
    one.finish({ output: "done" });
  });
  const file = path.join(dir, "good.json");
  writeFileSync(file, JSON.stringify(recorder.toTraces()));
  const protect = async (...flags: string[]) => {
    const lines: string[] = [];
    for (const method of ["log", "error"] as const) vi.spyOn(console, method).mockImplementation((...args) => { lines.push(args.join(" ")); });
    const out = path.join(dir, `r${Math.random()}`);
    const code = await runCli(["protect", "--file", file, "--out", out, "--approve", ...flags]);
    return { code, text: lines.join("\n"), rules: code ? undefined : JSON.parse(readFileSync(path.join(out, "contract.json"), "utf8")).contracts[0].hardInvariants };
  };

  it("learns the plain rule first and names the extra checks", async () => {
    const { rules, text } = await protect();
    expect(rules.outcome).toEqual({ canonicalToolKey: "create_refund", onlyOnce: true, ignoreClearRefusals: true });
    expect(rules.writePreconditions).toEqual([]);
    expect(text).toContain("--id-seen-earlier");
    expect(text).toContain("--check-lookup");
    expect((await protect("--strict")).rules.outcome).toEqual({ canonicalToolKey: "create_refund", onlyOnce: true });
  });
  it("adds the check for a made-up ID", async () => {
    expect((await protect("--id-seen-earlier")).rules.outcome).toMatchObject({ onlyOnce: true, idSeenEarlier: true, requiredArgPath: "charge_id" });
  });
  it.each([["--check-lookup"], ["--required-arg", "charge_id"], ["--success-path", "$.ok"], ["--success-equals", "true"], ["--allow-older-lookup"], ["--allow-new-tools"]])("learns the rule with a lookup with %s", async (...flags) => {
    const { rules } = await protect(...flags);
    expect(rules.outcome.onlyOnce).toBeUndefined();
    expect(rules.writePreconditions[0]).toMatchObject({ requiredReadTool: "get_order", correlatedArgPath: "charge_id" });
  });
  it("lets --required-arg name the ID for --id-seen-earlier", async () => {
    expect((await protect("--id-seen-earlier", "--required-arg", "charge_id")).rules.outcome).toMatchObject({ onlyOnce: true, requiredArgPath: "charge_id" });
    // Not with --check-lookup, which can't be combined with it.
    const { code, text } = await protect("--id-seen-earlier", "--required-arg", "amount");
    expect(code).toBe(1);
    expect(text).toMatch(/--diagnose --file <export>$/);
  });
  it.each([["--check-lookup"], ["--success-path", "$.ok"]])("refuses --id-seen-earlier with %s", async (...flags) => {
    const { code, text } = await protect("--id-seen-earlier", ...flags);
    expect(code).toBe(1);
    expect(text).toContain(`${flags[0]} asks for the rule with a lookup`);
  });
  it("prints a fit check command that gives the rule it judged", async () => {
    const command = async (...flags: string[]) => {
      const lines: string[] = [];
      vi.spyOn(console, "log").mockImplementation((...args) => { lines.push(args.join(" ")); });
      await runCli(["protect", "--diagnose", "--format", "json", "--file", file, ...flags]);
      return JSON.parse(lines.join("\n")).next.command;
    };
    expect(await command()).toBe("habaki protect --file <export> --out ./review");
    expect(await command("--check-lookup")).toBe("habaki protect --file <export> --check-lookup --out ./review");
  });
});
