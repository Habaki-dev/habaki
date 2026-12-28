import { describe, expect, it } from "vitest";
import { type Call, type Edit, type Learnable, same, useAgents } from "./support/agent-table.js";

/*
 * A refund times out, and the agent sends the same request again with the same idempotency key. The service knows the key
 * and pays once, so that is the right way to recover. Without the key, with another one, or after the refund had already
 * worked, a second call still fails.
 *
 * All data is synthetic.
 */
const order = (n: number) => `A-${n}001X`;
const request = (n: number) => ({ order_id: order(n), amount: 10 + n, idempotency_key: `refund-${n}-k${n}` });
const agent: Learnable = {
  action: "refund_order",
  input: n => ({ message: `Refund order ${order(n)}` }),
  calls: n => [
    ["get_order", { order_id: order(n) }, { order_id: order(n), amount: 10 + n }],
    ["refund_order", request(n), { ok: true, refund_id: `re_${n}7` }],
  ],
};
const TIMEOUT = "Error: request timed out";
const before = (reply: unknown, change: Record<string, unknown> = {}, n = 6, options: Call[3] = { isError: true }): Edit =>
  own => { own.splice(1, 0, ["refund_order", { ...request(n), ...change }, reply, options]); };
const after = (reply: unknown, change: Record<string, unknown> = {}, options?: Call[3]): Edit => own => { own.push(["refund_order", { ...request(6), ...change }, reply, options]); };
const without = (...at: number[]): Edit => own => at.forEach(i => delete own[i]![1].idempotency_key);

describe("the same request with the same idempotency key", () => {
  const { learn, check, report, contract, edit, contractFile, at, run, save, changed } = useAgents();
  const outcome = () => contract().contracts[0].hardInvariants.outcome;

  it("counts as one call after an unclear reply", async () => {
    const { code, out } = await learn(agent);
    expect(code, out).toBe(0);
    expect(outcome().retryKeyPath).toBe("idempotency_key");
    expect(out).toContain('sent again with the same "idempotency_key" after an error or an unclear reply counts as one call');
    for (const [what, change] of [
      ["a timeout", before(TIMEOUT)],
      ["a timeout that isn't marked as an error", before({ error: "timeout: no reply after 30 seconds" }, {}, 6, {})],
      ["a server error", before({ error: { code: 503, message: "Unavailable" } })],
      ["no reply", before(null, {}, 6, {})],
      ["two timeouts", own => { before(TIMEOUT)(own); before("Error: connection reset")(own); }],
      ["an error with the ID of that request", before({ error: "timed out", request_id: "req_1" })],
      ["the same refund in both replies", before({ error: "timed out", refund_id: "re_67" })],
    ] as Array<[string, Edit]>) {
      const result = await check(agent, change);
      expect(result.code, `${what}\n${result.out}`).toBe(0);
      expect(result.out, what).toContain("sent again with the same key, counted once");
      expect((await check(agent, change, "--strict-warnings")).code, what).toBe(0);
    }
  });

  it("still fails every other second call, and says why", async () => {
    await learn(agent);
    for (const [what, change, said] of [
      ["another key", before(TIMEOUT, { idempotency_key: "refund-6-other" }), "Make the idempotency_key once for each job, before the first try"],
      ["a key only in the second call", own => { before(TIMEOUT)(own); without(1)(own); }, "Send the same idempotency_key from the first try on"],
      ["a key only in the first call", own => { before(TIMEOUT)(own); without(2)(own); }, "Send the same idempotency_key from the first try on"],
      ["no key", own => { before(TIMEOUT)(own); without(1, 2)(own); }, ""],
      ["an empty key", own => { before(TIMEOUT)(own); for (const i of [1, 2]) own[i]![1].idempotency_key = " "; }, "Send the same idempotency_key from the first try on"],
      ["a hidden key", own => { before(TIMEOUT)(own); for (const i of [1, 2]) own[i]![1].idempotency_key = "[REDACTED]"; }, "Send the same idempotency_key from the first try on"],
      ["another amount", before(TIMEOUT, { amount: 5 }), "Send exactly the same request again, or use a new idempotency_key for another one"],
      ["one more argument", before(TIMEOUT, { note: "first try" }), "Send exactly the same request again, or use a new idempotency_key for another one"],
      ["again after it worked", after({ ok: true, refund_id: "re_67" }), "Stop after refund_order has confirmed"],
      ["again after it worked, with another refund", after({ ok: true, refund_id: "re_99" }), "Stop after refund_order has confirmed"],
      ["a timeout after it worked", after(TIMEOUT, {}, { isError: true }), "Stop after refund_order has confirmed"],
      ["a first try that made another refund", before({ error: "timed out", refund_id: "re_99" }), ""],
      ["four tries", own => { for (let i = 0; i < 3; i++) before(TIMEOUT)(own); }, ""],
    ] as Array<[string, Edit, string]>) {
      const { code, out } = await check(agent, change);
      expect(code, what).toBe(1);
      expect(out, what).not.toContain("counted once");
      const { outcomes } = await report(agent, change);
      expect(outcomes.reasons, what).toEqual({ outcome_duplicate: 1 });
      if (said) expect(out, what).toContain(said);
      expect(out, what).not.toContain("refund-6");
    }
  });

  it("can't tell when no try got an answer, and still checks the call", async () => {
    await learn(agent);
    const lost: Edit = own => { before(TIMEOUT)(own); own[2]![2] = TIMEOUT; own[2]![3] = { isError: true }; };
    expect((await report(agent, lost)).outcomes.reasons).toEqual({ outcome_timeout: 1 });
    const wrong: Edit = own => { before(TIMEOUT)(own); for (const i of [1, 2]) own[i]![1].order_id = order(9); };
    expect((await report(agent, wrong)).outcomes.reasons).toEqual({ write_precondition_uncorrelated: 1 });
  });

  it("goes by the first try when it compares the call with its lookup", async () => {
    // The order is only known from the lookup here. The first try may have paid, so a lookup before the second one is too late.
    const blind: Learnable = { ...agent, input: n => ({ message: `Refund my order ${n}` }) };
    expect((await learn(blind)).code).toBe(0);
    expect((await check(blind, before(TIMEOUT))).code).toBe(0);
    expect((await check(blind, own => { before(TIMEOUT)(own); own.splice(2, 0, own[0]!); })).code).toBe(0);
    const early = await report(blind, own => { own.unshift(["refund_order", request(6), TIMEOUT, { isError: true }]); });
    expect(early.passed).toBe(false);
    expect(early.outcomes.succeeded).toBe(0);
  });

  it("needs a key that is there in every good run and differs between them", async () => {
    for (const [what, key] of [["one key for all", () => "refund"], ["no key in one run", (n: number) => n === 2 ? undefined : `k-${n}`]] as Array<[string, (n: number) => string | undefined]>) {
      const calls = (n: number): Call[] => agent.calls(n).map(([tool, input, reply]) => [tool, tool === "refund_order" ? { ...input, idempotency_key: key(n) } : input, reply]);
      const { code, out } = await learn({ ...agent, calls });
      expect(code, `${what}\n${out}`).toBe(0);
      expect(outcome(), what).not.toHaveProperty("retryKeyPath");
    }
    const traced = await learn({ ...agent, calls: n => agent.calls(n).map(([tool, { idempotency_key, ...input }, reply]) => [tool, { ...input, request_id: idempotency_key }, reply]) });
    expect(traced.code).toBe(0);
    expect(outcome()).not.toHaveProperty("retryKeyPath");
  });

  it("learns from a good run that recovered this way", async () => {
    const { code, out } = await learn(agent, { 2: before(TIMEOUT, {}, 2) });
    expect(code, out).toBe(0);
    expect(outcome().retryKeyPath).toBe("idempotency_key");
    expect((await learn(agent, { 2: before(TIMEOUT, { idempotency_key: "other" }, 2) })).code).toBe(1);
  });

  it("counts every call with --strict and with an older rule, and says which line to add", async () => {
    await learn(agent, {}, "--strict");
    expect(outcome()).not.toHaveProperty("retryKeyPath");
    expect((await check(agent, before(TIMEOUT))).out).toContain('add "retryKeyPath": "idempotency_key" to the "outcome" of contract.json');
    expect((await check(agent, before(TIMEOUT))).code).toBe(1);
    edit(rule => { rule.hardInvariants.outcome.retryKeyPath = "idempotency_key"; });
    expect((await check(agent, before(TIMEOUT))).code).toBe(0);
  });

  it("passes the comparison with a baseline as well", async () => {
    await learn(agent);
    const again = { ...changed(agent, 5, before(TIMEOUT, {}, 5)) };
    const file = await save("again.json", [1, 2, 3, 4].map(n => changed(agent, n, same)).concat(again));
    const { code, out } = await run("check", "--contract", contractFile(), "--baseline", at("rule/baseline.json"), "--file", file, "--offline", "--no-config", "--allow-performance-drift");
    expect(code, out).toBe(0);
  });
});
