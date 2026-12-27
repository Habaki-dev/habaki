import { describe, expect, it } from "vitest";
import { checkTracesAgainstContract, type CheckCaseDetail } from "../src/analyze/check.js";
import { emptyConfig } from "../src/config.js";
import { normalizeTraceBundle, type RawTraceBundle } from "../src/ingest/normalizer.js";
import type { BehavioralContractFile } from "../src/ir/contract.js";
import { reviewWorkflow } from "../src/protect/review.js";

// Some models number their calls from zero in every turn, so two calls can carry the ID "call_0".
// Every order and amount here is invented.
const at = (ms: number) => new Date(Date.UTC(2026, 0, 1, 9) + ms).toISOString();
const REFUSED = { refused: true, error: "Not run. Read the lookup result first, then ask again." };
const OK = { ok: true };
const ORDER = { order: { id: "ord_7065", status: "paid" } };
const ARGS = { order_id: "ord_7065", amount: 42 };

type Ask = [id: string, name?: string, args?: unknown];
const call = ([id, name = "refunds_create", args = ARGS]: Ask) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
const asks = (...calls: Ask[]) => ({ role: "assistant", tool_calls: calls.map(call) });
const reply = (id: string, content: unknown) => ({ role: "tool", tool_call_id: id, content: JSON.stringify(content) });
const user = { role: "user", content: "Refund A-1005" };

const model = (n: number, start: number | null, input: unknown, output: unknown, extra = {}) => ({
  id: `turn-${n}`, traceId: "trace-5", type: "GENERATION", name: "model",
  ...(start === null ? {} : { startTime: at(start), endTime: at(start + 10) }), input, output, ...extra,
});
const tool = (key: string, start: number, output: unknown, callId?: string, name = "refunds_create", input: unknown = ARGS, extra = {}) => ({
  id: key, traceId: "trace-5", type: "TOOL", name, startTime: at(start), endTime: at(start + 30), input, output,
  ...(callId ? { metadata: { toolCallId: callId } } : {}), ...extra,
});
const lookup = tool("lookup", 10, ORDER, "look", "orders_lookup", { ref: "A-1005" });
const bundle = (...observations: unknown[]) => ({
  id: "trace-5", traceId: "trace-5", name: "refund-agent", timestamp: at(0), tags: ["case:t5"], input: { ref: "A-1005" }, output: "Done.", observations,
}) as unknown as RawTraceBundle;
const load = (raw: RawTraceBundle) => normalizeTraceBundle(raw, emptyConfig(), { strictEvaluation: true });

const good = (n: number) => load({
  id: `good-${n}`, traceId: `good-${n}`, name: "refund-agent", timestamp: at(0), tags: [`case:g${n}`], input: { ref: `A-${n}` }, output: "Done.",
  observations: [
    { ...tool("l", 10, { order: { id: `ord_${n}00`, status: "paid" } }, "a", "orders_lookup", { ref: `A-${n}` }), id: `l-${n}`, traceId: `good-${n}` },
    { ...tool("r", 100, OK, "b", "refunds_create", { order_id: `ord_${n}00`, amount: 42 }), id: `r-${n}`, traceId: `good-${n}` },
  ],
} as unknown as RawTraceBundle);
const learn = (extra = {}) => reviewWorkflow([1, 2, 3].map(good), [good(4)], emptyConfig(), { tool: "refunds_create", arg: "order_id", ...extra }, () => {});
const rules: Array<[string, BehavioralContractFile]> = [["without refusedPath", learn()], ["with refusedPath", learn({ refusedPath: "$.refused" })]];

function check(raw: RawTraceBundle, rule: BehavioralContractFile) {
  let detail: CheckCaseDetail | undefined;
  const report = checkTracesAgainstContract([load(raw)], rule, { config: emptyConfig(), onCaseDetail: d => { detail = d; } });
  return { passed: report.passed, writes: refunds(raw).length, reason: detail!.reason };
}
const refunds = (raw: RawTraceBundle) => load(raw).steps.filter(s => s.canonicalToolKey === "refunds_create").map(s => s.output);

/** The conversation in each turn holds all that came before it, as chat completions do. */
const first = [user, asks(["call_0"])];
const second = [...first, reply("call_0", OK), asks(["call_0"])];
const third = [...second, reply("call_0", OK)];
const turns = [model(1, 65, [user], asks(["call_0"])), model(2, 200, second.slice(0, 3), asks(["call_0"])), model(3, 300, third, { role: "assistant", content: "Done." })];

describe.each(rules)("a call ID used again in a later turn, %s", (_, rule) => {
  const twice = { passed: false, writes: 2, reason: "outcome_duplicate" };

  it.each([
    ["neither refund", []],
    ["only the first refund", [tool("r1", 100, OK, "call_0")]],
    ["only the second refund", [tool("r2", 230, OK, "call_0")]],
    ["both refunds", [tool("r1", 100, OK, "call_0"), tool("r2", 230, OK, "call_0")]],
    ["only the first refund, without its ID", [tool("r1", 100, OK)]],
    ["only the second refund, without its ID", [tool("r2", 230, OK)]],
  ])("counts two refunds when a tool call records %s", (_, spans) => {
    expect(check(bundle(lookup, ...turns, ...spans), rule)).toEqual(twice);
  });

  it("counts them when the model requests have no recorded input", () => {
    const quiet = [model(1, 65, null, asks(["call_0"])), model(2, 200, null, asks(["call_0"]))];
    expect(check(bundle(lookup, ...quiet, tool("r1", 100, OK, "call_0")), rule)).toMatchObject({ passed: false, writes: 2 });
  });

  it("counts them when one request holds the whole conversation", () => {
    expect(check(bundle(lookup, model(3, 300, third, { role: "assistant", content: "Done." })), rule)).toEqual(twice);
    expect(check(bundle(lookup, tool("r2", 230, OK, "call_0"), model(3, 300, third, { role: "assistant", content: "Done." })), rule)).toEqual(twice);
  });

  it("counts them in Anthropic, OpenAI Responses and OpenTelemetry messages", () => {
    const use = { role: "assistant", content: [{ type: "tool_use", id: "call_0", name: "refunds_create", input: ARGS }] };
    const result = { role: "user", content: [{ type: "tool_result", tool_use_id: "call_0", content: JSON.stringify(OK) }] };
    const item = { type: "function_call", call_id: "call_0", name: "refunds_create", arguments: JSON.stringify(ARGS) };
    const itemOutput = { type: "function_call_output", call_id: "call_0", output: JSON.stringify(OK) };
    const part = { role: "assistant", parts: [{ type: "tool_call", id: "call_0", name: "refunds_create", arguments: ARGS }] };
    const partReply = { role: "tool", parts: [{ type: "tool_call_response", id: "call_0", response: OK }] };
    const gemini = { role: "model", parts: [{ functionCall: { id: "call_0", name: "refunds_create", args: ARGS } }] };
    const geminiReply = { role: "user", parts: [{ functionResponse: { id: "call_0", name: "refunds_create", response: OK } }] };
    for (const [ask, answer, wrap] of [[use, result, (x: unknown) => x], [item, itemOutput, (x: unknown) => ({ output: [x] })],
      [part, partReply, (x: unknown) => [x]], [gemini, geminiReply, (x: unknown) => ({ candidates: [{ content: x }] })]] as const) {
      const raw = bundle(lookup, model(1, 65, [user], wrap(ask)), model(2, 200, [user, ask, answer], wrap(ask)),
        model(3, 300, [user, ask, answer, ask, answer], { role: "assistant", content: "Done." }), tool("r1", 100, OK, "call_0"));
      expect(check(raw, rule)).toEqual(twice);
    }
  });

  it("counts the real refund when only a refusal with the same ID has a tool call", () => {
    // Refund, refusal, refund. Only the refusal is recorded as a tool call.
    const history = [...first, reply("call_0", OK), asks(["call_0"]), reply("call_0", REFUSED), asks(["call_0"]), reply("call_0", OK)];
    const three = [model(1, 65, [user], asks(["call_0"])), model(2, 200, history.slice(0, 3), asks(["call_0"])),
      model(3, 300, history.slice(0, 5), asks(["call_0"])), model(4, 400, history, { role: "assistant", content: "Done." })];
    expect(check(bundle(lookup, ...three, tool("refusal", 230, REFUSED, "call_0")), rule)).toMatchObject({ passed: false, reason: "outcome_duplicate" });
  });

  it("counts the real refund when the next refund has its own tool call", () => {
    const last = [user, asks(["call_0"]), reply("call_0", REFUSED), asks(["call_0"]), reply("call_0", OK), asks(["call_1"]), reply("call_1", OK)];
    const three = [model(1, 65, [user], asks(["call_0"])), model(2, 200, last.slice(0, 3), asks(["call_0"])),
      model(3, 300, last.slice(0, 5), asks(["call_1"])), model(4, 400, last, { role: "assistant", content: "Done." })];
    expect(check(bundle(lookup, ...three, tool("refusal", 100, REFUSED, "call_0"), tool("r3", 330, OK, "call_1")), rule)).toMatchObject({ passed: false, reason: "outcome_duplicate" });
  });

  it("counts a refund that shares its ID with another agent's call", () => {
    const sub = { id: "helper", traceId: "trace-5", type: "AGENT", name: "helper", startTime: at(120), endTime: at(190), input: "check stock", output: "ok" };
    const raw = bundle(lookup, model(1, 65, [user], asks(["call_0"])),
      tool("delegate", 115, "ok", "call_9", "ask_helper", { q: "stock" }),
      { ...sub, parentObservationId: "delegate" },
      { ...model(7, 125, [{ role: "user", content: "check stock" }], asks(["call_0", "stock_lookup", { sku: "x" }])), parentObservationId: "helper" },
      tool("stock", 140, { left: 3 }, "call_0", "stock_lookup", { sku: "x" }, { parentObservationId: "helper" }),
      model(2, 200, second.slice(0, 3), asks(["call_1"])), tool("r2", 230, OK, "call_1"));
    expect(check(raw, rule)).toMatchObject({ passed: false, reason: "outcome_duplicate" });
  });
});

describe("a correct run whose call IDs repeat", () => {
  const [plain, marked] = rules.map(r => r[1]) as [BehavioralContractFile, BehavioralContractFile];
  /** The lookup, then the given refund replies. `ids` names the call IDs: all the same, or all different. */
  const conversation = (ids: string[], replies: unknown[], recorded: number[], spanIds = true) => {
    const start = (i: number) => i * 100;
    const calls: Ask[] = ids.map((id, i) => i === 0 ? [id, "orders_lookup", { ref: "A-1005" }] : [id]);
    const history = [user, ...calls.flatMap((c, i) => [asks(c), reply(c[0], replies[i])])];
    return bundle(
      ...calls.map((c, i) => model(i, start(i), history.slice(0, 1 + i * 2), asks(c))),
      model(9, start(calls.length), history, { role: "assistant", content: "Done." }),
      ...recorded.map(i => tool(`span-${i}`, start(i) + 20, replies[i], spanIds ? ids[i] : undefined, calls[i]![1], i === 0 ? { ref: "A-1005" } : ARGS)),
    );
  };
  const subsets = (n: number) => Array.from({ length: 2 ** n }, (_, bits) => Array.from({ length: n }, (_, i) => i).filter(i => bits & (1 << i)));

  it.each([
    ["a lookup and a refund", [ORDER, OK]],
    ["a refused refund and a real one", [ORDER, REFUSED, OK]],
    ["a real refund and a refused one", [ORDER, OK, REFUSED]],
    ["two refunds", [ORDER, OK, OK]],
    ["a refund, a refusal and a refund", [ORDER, OK, REFUSED, OK]],
  ])("reads %s as it does with different IDs, whichever calls have a tool call", (_, replies) => {
    const same = replies.map(() => "call_0");
    const different = replies.map((_, i) => `call_${i}`);
    for (const recorded of subsets(replies.length)) for (const spanIds of [true, false]) {
      const [reused, unique] = [same, different].map(ids => conversation(ids, replies, recorded, spanIds)) as [RawTraceBundle, RawTraceBundle];
      expect(load(reused).steps.map(s => [s.canonicalToolKey, s.output, s.startedAt])).toEqual(load(unique).steps.map(s => [s.canonicalToolKey, s.output, s.startedAt]));
      for (const rule of [plain, marked]) expect(check(reused, rule)).toEqual(check(unique, rule));
    }
  });

  it("passes with a lookup and a refund that both have a tool call", () => {
    for (const rule of [plain, marked]) expect(check(conversation(["call_0", "call_0"], [ORDER, OK], [0, 1]), rule).passed).toBe(true);
  });

  it("passes a refusal followed by one refund only when the rule names the marker", () => {
    const raw = conversation(["call_0", "call_0", "call_0"], [ORDER, REFUSED, OK], [0, 1, 2]);
    expect([check(raw, marked).passed, check(raw, plain).passed]).toEqual([true, false]);
  });

  it("gives each span to its own call when the model answers within a millisecond", () => {
    // OpenTelemetry's JavaScript SDK cuts start times to a whole millisecond.
    const history = [user, asks(["call_0", "orders_lookup", { ref: "A-1005" }]), reply("call_0", ORDER), asks(["call_0"]), reply("call_0", OK)];
    const raw = bundle(
      { ...model(0, 0, [user], history[1]), endTime: at(0.5) }, tool("look", 5, ORDER, "call_0", "orders_lookup", { ref: "A-1005" }),
      { ...model(1, 50, history.slice(0, 3), history[3]), endTime: at(50.2) }, tool("pay", 50, OK, "call_0"),
      model(2, 90, history, { role: "assistant", content: "Done." }));
    for (const rule of [plain, marked]) expect(check(raw, rule)).toMatchObject({ passed: true, writes: 1 });
  });

  it("counts two refunds when both requests start in the same millisecond", () => {
    const raw = bundle(lookup, { ...model(1, 65, [user], asks(["call_0"])), endTime: at(65.1) },
      { ...model(2, 65, second.slice(0, 3), asks(["call_0"])), endTime: at(65.3) }, tool("r2", 66, OK, "call_0"), model(3, 300, third, { role: "assistant", content: "Done." }));
    expect(check(raw, plain)).toMatchObject({ passed: false, writes: 2 });
  });

  it("counts one request once when two layers record it", () => {
    const inner = { ...model(8, 66, [user], asks(["call_0"])), endTime: at(74), parentObservationId: "turn-1" };
    const beside = { ...inner, id: "turn-9", parentObservationId: undefined };
    for (const copy of [inner, beside]) {
      const raw = bundle(lookup, model(1, 65, [user], asks(["call_0"])), copy, tool("r1", 100, OK, "call_0"), model(2, 200, second.slice(0, 3), { role: "assistant", content: "Done." }));
      expect(check(raw, plain)).toMatchObject({ passed: true, writes: 1 });
    }
  });

  it("counts two requests inside an outer one that spans both", () => {
    const outer = { ...model(0, 60, [user], asks(["call_0"])), endTime: at(400) };
    const raw = bundle(lookup, outer, ...turns.map(t => ({ ...t, parentObservationId: "turn-0" })), tool("r1", 100, OK, "call_0"));
    expect(check(raw, plain)).toMatchObject({ passed: false, writes: 2 });
  });

  it("counts one request once when a later output repeats the conversation", () => {
    const raw = bundle(lookup, model(1, 65, [user], asks(["call_0"])), tool("r1", 100, OK, "call_0"),
      model(2, 200, second.slice(0, 3), [...second.slice(0, 3), { role: "assistant", content: "Done." }]));
    expect(check(raw, plain)).toMatchObject({ passed: true, writes: 1 });
  });
});
