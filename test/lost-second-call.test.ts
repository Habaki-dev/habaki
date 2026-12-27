import { describe, expect, it } from "vitest";
import { both, useAgents, type Agent, type Call, type Change, type Edit, type Learnable } from "./support/agent-table.js";

/*
 * A step before the action worked, and the agent calls it again. If the second call ends in a timeout, it may have run
 * all the same, so `charge_card` may have charged twice. It counts like a second call that worked.
 *
 * All data is synthetic.
 */
const TIMEOUT: Call[3] = { isError: true, errorMessage: "TimeoutError: no reply after 30s" };
/** The same call once more, right after it. */
const again = (at: number, options: Call[3] = TIMEOUT, input: Record<string, unknown> = {}): Edit => calls => {
  const [name, sent] = structuredClone(calls[at]!);
  calls.splice(at + 1, 0, [name, { ...sent, ...input }, undefined, options]);
};
const atTheEnd = (at: number): Edit => calls => { calls.push([calls[at]![0], structuredClone(calls[at]![1]), undefined, TIMEOUT]); };

const order = (n: number): Call => ["get_order", { order_id: `ORD-${n}17` }, { order_id: `ORD-${n}17`, customer_id: `cus_${n}3x`, total: 10 * n + 5 }];
const REPEAT = "repeat_loop_violation";
const shop: Agent = {
  action: "send_receipt", input: n => ({ order: `ORD-${n}17` }),
  calls: n => [order(n), ["charge_card", { customer_id: `cus_${n}3x`, amount: 10 * n + 5 }, { charge_id: `ch_${n}8k`, status: "succeeded" }], ["send_receipt", { order_id: `ORD-${n}17`, charge_id: `ch_${n}8k` }, { ok: true }]],
  passes: [
    ["the lookup timed out the second time", again(0)],
    ["the second charge was refused", again(1, { isError: true, errorMessage: "409 Conflict: already charged", httpStatus: 409 })],
    ["the second charge had a wrong field", again(1, { isError: true, errorMessage: "422 invalid amount", httpStatus: 422 })],
  ],
  fails: [
    ["a timeout", again(1), REPEAT], ["a server error", again(1, { isError: true, errorMessage: "503 Service Unavailable", httpStatus: 503 }), REPEAT],
    ["a lost connection", again(1, { isError: true, errorMessage: "ECONNRESET: socket hang up" }), REPEAT],
    // What Node's fetch, the OpenAI SDK, httpx and Python's http.client say when the connection is lost.
    ...["fetch failed", "Connection error.", "Server disconnected without sending a response.", "Remote end closed connection without response"]
      .map((errorMessage): Change => [errorMessage, again(1, { isError: true, errorMessage }), REPEAT]),
    ["a call that was cancelled", again(1, { isError: true, errorMessage: "Request aborted" }), REPEAT],
    ["a timeout after the receipt", atTheEnd(1), REPEAT], ["two timeouts", both(again(1), again(1)), REPEAT],
    ["a timeout with another key", again(1, TIMEOUT, { idempotency_key: "k2" }), "outcome_duplicate"],
    ["the receipt timed out the second time", again(2), "outcome_duplicate"],
  ],
};
const agents: Record<string, Agent> = {
  "charges a card and sends a receipt with the charge": shop,
  "charges a card, and the receipt doesn't need the charge": {
    ...shop, calls: n => shop.calls(n).map(([name, input, output]): Call => [name, name === "send_receipt" ? { order_id: input.order_id } : input, output]),
    fails: shop.fails.filter(([what]) => what !== "a timeout with another key"),
  },
  "asks for approval": {
    action: "payment_create", calls: n => [order(n), ["request_approval", { order_id: `ORD-${n}17` }, { approval_id: `apr_${n}2`, status: "approved" }], ["payment_create", { customer_id: `cus_${n}3x`, approval_id: `apr_${n}2` }, { ok: true }]],
    passes: [["the approval was asked for again, and timed out", again(1)]], fails: [["the payment timed out the second time", again(2), "outcome_duplicate"]],
  },
};
const { learn, check, edit, tryAll } = useAgents();

describe.each(Object.entries(agents))("an agent that %s", (_, agent) => {
  it("fails when a step that worked was called again and may have run twice", () => tryAll(agent));
});

describe("a second call that may have run", () => {
  it("is explained, and safeToRetry lets it through", async () => {
    for (const change of [again(1), again(1, TIMEOUT, { idempotency_key: "k2" })]) {
      await learn(shop);
      const { out } = await check(shop, change);
      expect(out).toMatch(/charge_card/);
      expect(out).toContain('add "safeToRetry": true to charge_card under "tools" in contract.json');
      expect(out).not.toMatch(/without an error|made 2 records/);
      edit(rules => { rules.tools.charge_card.safeToRetry = true; });
      const result = await check(shop, change);
      expect(result.code, result.out).toBe(0);
    }
  });

  it("offers the read-only mark if the name doesn't say what the tool does", async () => {
    const unclear: Learnable = { ...shop, calls: n => shop.calls(n).map(([name, ...rest]): Call => [name === "charge_card" ? "billing_api" : name, ...rest]) };
    await learn(unclear);
    const { code, out } = await check(unclear, again(1));
    expect(code).toBe(1);
    expect(out).toContain("If billing_api only reads, save");
  });

  it("doesn't change a call that failed first and then worked", async () => {
    const first = (keys: Record<string, unknown> = {}): Edit => calls => { calls.splice(1, 0, ["charge_card", { ...calls[1]![1], ...keys }, undefined, TIMEOUT]); };
    await learn(shop);
    expect((await check(shop, first())).out).toContain("Retried an unsafe tool after an error");
    edit(rules => { rules.tools.charge_card.safeToRetry = true; });
    expect((await check(shop, first())).code).toBe(0);
  });
});

