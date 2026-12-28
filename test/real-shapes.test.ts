import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { findCutTexts } from "../src/protect/cut-text.js";
import { useAgents, type Agent, type Call } from "./support/agent-table.js";

/*
 * Shapes that agents record and that simpler made-up ones don't have: an ID and a category in one list, an ID
 * seven levels deep, and texts that the tracing setup cut short. All data is synthetic.
 */
const { at, run, learn, check, contract, tryAll } = useAgents();

const id = (n: number) => `msg_${"abcdefgh"[n]}8${n}`;
const queue = (n: number) => ["billing", "orders", "support"][n % 3]!;
const save = (n: number, more: Record<string, unknown> = {}): Call => ["save_note", { items: [{ ref: id(n), queue: queue(n), ...more }] }, { ok: true }];
const item = (change: Record<string, unknown>) => (calls: Call[]) => { Object.assign(calls.at(-1)![1].items[0], change); };
const wrongId: Agent["fails"] = [
  ["the ID of another run", item({ ref: id(2) }), "write_precondition_uncorrelated"],
  ["a made-up ID", item({ ref: "msg_q99" }), "write_precondition_uncorrelated"],
];
const messages = (n: number) => ({ messages: [{ messageId: id(n) }, { messageId: `msg_z${n}7` }] });
const deep = (n: number) => ({ results: [{ response: { data: messages(n) } }] });
const levels = (data: unknown, count: number): unknown => count ? { a: levels(data, count - 1) } : data;

describe("an ID and another checked field in one list", () => {
  const agent: Agent = {
    calls: n => [["list_queues", {}, { items: [{ queue: queue(n) }] }], ["find_messages", { query: `new ${n}` }, messages(n)], save(n)], action: "save_note",
    passes: [["another message", item({ ref: "msg_z67" })]],
    fails: [...wrongId, ["another queue", item({ queue: "returns" }), "write_precondition_uncorrelated"], ["no queue", item({ queue: "" }), "outcome_argument_missing"]],
  };
  it("is learned, and both fields are checked", async () => {
    await tryAll(agent);
    const { out } = await learn(agent);
    expect(out).toContain('Wrong "items.ref" from another run caught');
  });
  it("also when both come from one entry of the reply", () => tryAll({
    ...agent, calls: n => [["find_messages", { query: `new ${n}` }, { messages: [{ messageId: id(n), queue: queue(n) }, { messageId: `msg_z${n}7`, queue: "other" }] }], save(n)],
    passes: [["another entry", item({ ref: "msg_z67", queue: "other" })]],
    fails: [...wrongId, ["the queue of another entry", item({ queue: "other" }), "write_precondition_uncorrelated"]],
  }));
});

describe("an ID that is deep in the reply", () => {
  const agent = (reply: (n: number) => unknown): Agent => ({ calls: n => [["find_messages", { query: `new ${n}` }, reply(n)], save(n)], action: "save_note", passes: [], fails: wrongId });
  it("is found seven levels down", async () => {
    await tryAll(agent(deep));
    expect(contract().contracts[0].hardInvariants.outcome.requiredArgPath).toBe("items.ref");
  });
  it("is found at the last level that habaki reads", () => tryAll(agent(n => levels(messages(n), 9))));
  it("is refused with the true reason one level further down", async () => {
    const { code, out } = await learn(agent(n => levels(messages(n), 10)));
    expect(code).toBe(1);
    expect(out).toContain("more than 12 levels deep");
  });
});

describe("a word that would be taken for the ID", () => {
  const lost: Agent = {
    calls: n => [["list_queues", {}, { items: [{ queue: queue(n) }] }], ["find_messages", { query: `new ${n}` }, { count: 1 }], save(n)], action: "save_note", passes: [],
    fails: [["another queue", item({ queue: "returns" }), "write_precondition_uncorrelated"]],
  };
  it("isn't saved, even with --approve", async () => {
    const { code, out } = await learn(lost);
    expect(code).toBe(1);
    expect(out).toContain("found no source for an ID that the action sends");
    expect(out).toContain("--required-arg");
    expect(out).not.toContain("Proposed rule");
    expect(out).not.toContain("Nothing that the action sends");
  });
  it("is refused under a field name that doesn't say ID", async () => {
    const { code } = await learn({ ...lost, calls: n => lost.calls(n).map(([tool, input, output]) => [tool, tool === "save_note" ? { origin: id(n), queue: queue(n) } : input, output]) });
    expect(code).toBe(1);
  });
  it("is checked when a person names it, and the preview says that the ID isn't", async () => {
    const { code, out } = await learn(lost, {}, "--required-arg", "items.queue");
    expect(code, out).toBe(0);
    expect(out).toMatch(/A wrong "items\.ref" in save_note: no lookup returned it/);
    expect((await check(lost, item({ queue: "returns" }))).code).toBe(1);
  });
  it("is still a rule of its own when the action sends no ID", async () => {
    const { code, out } = await learn({ ...lost, calls: n => [["list_queues", {}, { items: [{ queue: queue(n) }] }], ["set_queue", { queue: queue(n), note: `Hello ${n}` }, { ok: true }]], action: "set_queue" });
    expect(code, out).toBe(0);
  });
});

describe("the preview", () => {
  it("names a category that the agent chose itself", async () => {
    const { out } = await learn({ calls: n => [["find_messages", { query: `new ${n}` }, messages(n)], save(n)], action: "save_note" });
    expect(out).toContain('A wrong "items.queue" in save_note: the agent picked the word itself, and nothing earlier in the good runs shows it, so any value passes.');
  });
});

describe("one tool that creates and updates", () => {
  const create = (n: number): Call[] => [["find_messages", { query: `new ${n}` }, { messages: [{ messageId: id(n), noteId: `note_${n}5k` }] }], ["save_note", { action: "create", ref: id(n) }, { ok: true }]];
  const update = (calls: Call[]) => { calls.at(-1)![1] = { action: "update", note_id: calls[0]![2].messages[0].noteId }; };
  const agent = { calls: create, action: "save_note" };
  const advice = "make one rule for each job with --selector-tag";

  it("is pointed out in the preview and in the failed check, and nothing new passes", async () => {
    const { code, out } = await learn(agent);
    expect(code, out).toBe(0);
    expect(out).toContain('Runs in which save_note does another job: "action" was the same in every good run.');
    expect(out).toContain(advice);
    const failed = await check(agent, update);
    expect(failed.code).toBe(1);
    expect(failed.out).toContain(advice);
    expect(failed.out).not.toContain("add a good run that has none");
  });
  it("is named when both kinds are learned at once", async () => {
    const { code, out } = await learn(agent, { 2: update, 4: update });
    expect(code).toBe(1);
    expect(out).toContain("The action does different jobs in these runs");
    expect(out).toContain(advice);
  });
  it("isn't mentioned for a tool with one job", async () => {
    const { out } = await learn({ ...agent, calls: n => create(n).map(([tool, input, output]) => [tool, tool === "save_note" ? { ref: input.ref, status: "open" } : input, output]) });
    expect(out).not.toContain("another job");
  });
});

describe("a word that is no stand-in for an ID", () => {
  const routes = (more: (n: number) => Record<string, unknown>, tool = "route", arg = "queue"): Agent => ({
    calls: n => [["get_policy", { topic: `t${n}` }, { [arg]: queue(n) }], [tool, { [arg]: queue(n), ...more(n) }, { ok: true }]], action: tool, passes: [], fails: [],
  });
  it.each([
    ["a price", routes(n => ({ limit: `£${n}2.50` }))],
    ["a file name", routes(n => ({ report: `report-${n}.pdf` }))],
    ["a time span", routes(n => ({ within: `${n * 24}h00` }))],
    ["a change number beside the thing that the tool acts on", routes(n => ({ change: `CHG00${n}` }), "drain_node", "node")],
  ])("doesn't refuse the rule because of %s", async (_, agent) => {
    const { code, out } = await learn(agent);
    expect(code, out).toBe(0);
  });
  it("still refuses it when a real ID has no source", async () => {
    const { code, out } = await learn(routes(n => ({ order_id: id(n) }), "drain_node", "node"));
    expect(code).toBe(1);
    expect(out).toContain("found no source for an ID");
  });
});

describe("a recording that was cut short", () => {
  const long = (n: number) => `Page ${n}. `.repeat(400);
  const agent = (reply: (n: number) => unknown, input?: Agent["input"]) => ({ calls: (n: number): Call[] => [["find_messages", { query: `new ${n}` }, reply(n)], save(n)], action: "save_note", ...(input ? { input } : {}) });

  it("is named when every long reply stops at one length", async () => {
    const { code, out } = await learn(agent(n => long(n).slice(0, 1000)));
    expect(code).toBe(1);
    expect(out).toContain("seems to cut long texts at 1,000 characters: a call before the action or its reply in 4 of 4 runs");
  });
  it("is named before inputs that only look the same because of it", async () => {
    const { out } = await learn(agent(messages, () => ({ prompt: `${"Check the tickets. ".repeat(100).slice(0, 997)}...` })));
    expect(out).toContain("the run's input in 5 of 5 runs");
    expect(out).toContain("Two of the good runs have the same input");
  });
  it("is named when a JSON reply stops in the middle", async () => {
    const { out } = await learn(agent(n => JSON.stringify({ messages: Array.from({ length: 60 }, (_, i) => ({ messageId: `x${n}${i}`, text: "Example" })) }).slice(0, 900 + n)));
    expect(out).toContain("has texts that were cut short");
  });
  it("isn't suspected without a sign", async () => {
    const { out } = await learn(agent(n => long(n).slice(0, 1100 + n * 7)));
    expect(out).not.toContain("cut");
    const { out: repeated } = await learn(agent(messages, () => ({ prompt: "Check the tickets" })));
    expect(repeated).toContain("the same input");
    expect(repeated).not.toContain("cut long texts");
  });
  it("doesn't stop a rule that never needed the cut text", async () => {
    const { code, out } = await learn({ ...agent(messages), calls: n => [["read_page", { page: n }, long(n).slice(0, 1000)], ["find_messages", { query: `new ${n}` }, messages(n)], save(n)] });
    expect(code, out).toBe(0);
  });

  /** An OpenTelemetry export in which the spans say that they hold only the start of a text. */
  const span = (n: number, at: number, name: string, attributes: Record<string, unknown>) => ({
    traceId: String(n).padStart(32, "0"), spanId: `${n}${at}`.padStart(16, "0"), ...(at ? { parentSpanId: `${n}0`.padStart(16, "0") } : {}), name,
    startTimeUnixNano: `${1764583200000 + n * 10000 + at * 100}000000`, endTimeUnixNano: `${1764583200000 + n * 10000 + (at ? at * 100 + 50 : 5000)}000000`,
    attributes: Object.entries(attributes).map(([key, value]) => ({ key, value: typeof value === "boolean" ? { boolValue: value } : typeof value === "number" ? { intValue: String(value) } : { stringValue: String(value) } })),
  });
  const exported = (marks: Record<string, unknown>, rootMarks: Record<string, unknown>, prompt: (n: number) => string) => {
    const tool = (n: number, at: number, name: string, input: unknown, output: string, more = {}) => span(n, at, `execute_tool ${name}`, {
      "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": name, "gen_ai.tool.call.arguments": JSON.stringify(input), "gen_ai.tool.call.result": output, ...more });
    writeFileSync(at("otlp.json"), JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [1, 2, 3, 4, 5].flatMap(n => [
      span(n, 0, "agent", { "gen_ai.operation.name": "invoke_agent", "input.value": prompt(n), ...rootMarks }),
      tool(n, 1, "find_messages", { query: `new ${n}` }, `Example text ${n}, and then`, marks),
      tool(n, 2, "save_note", save(n)[1], '{"ok":true}'),
    ]) }] }] }));
    return run("protect", "--check-lookup", "--file", at("otlp.json"), "--out", at("rule"), "--approve", "--require-outcome", "save_note");
  };
  it("is named when the spans say so, whatever the length", async () => {
    const { code, out } = await exported({ "example.preview.output.truncated": true, "example.preview.output.original_chars": 4000 }, {}, n => `Job ${n}`);
    expect(code).toBe(1);
    expect(out).toContain("has texts that were cut short: a call before the action or its reply in 4 of 4 runs");
  });
  it("is named when the span of the run says so about its input", async () => {
    const { out } = await exported({}, { "example.preview.input.truncated": true }, () => "Check the tickets");
    expect(out).toContain("the run's input in 5 of 5 runs");
  });
  it("needs a round length and three texts, or one that ends in dots", () => {
    const runs = (texts: string[]) => texts.map(text => ({ rootInput: "x", steps: [{ agentScopeId: "root", input: {}, output: text }, { agentScopeId: "root", input: {}, output: "ok" }] })) as never;
    const text = (letter: string, length: number, end = "") => letter.repeat(length - end.length) + end;
    expect(findCutTexts(runs([text("a", 500), text("b", 500), text("c", 500)]))?.length).toBe(500);
    expect(findCutTexts(runs([text("a", 4096), text("b", 4096), text("c", 4096)]))?.length).toBe(4096);
    expect(findCutTexts(runs([text("a", 500, "..."), "short"]))?.length).toBe(500);
    for (const texts of [[text("a", 500), text("b", 500)], [text("a", 503), text("b", 503), text("c", 503)], [text("a", 500), text("b", 500), text("c", 500), text("d", 501)], [text("a", 100), text("b", 100), text("c", 100)]]) {
      expect(findCutTexts(runs(texts))).toBeUndefined();
    }
  });
});
