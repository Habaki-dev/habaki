import { describe, expect, it } from "vitest";
import { type Call, type Edit, type Learnable, looksAround, same, useAgents } from "./support/agent-table.js";

/*
 * Good runs have calls that fail too. A lookup finds nothing and the agent asks another way, or a tool turns a request
 * down and the agent corrects it. `protect` learns from the other calls then. A call that may have done something, such
 * as a refund that timed out, still makes the run one to look at first.
 *
 * All data is synthetic.
 */
const id = (n: number) => `A-${n}001X`;
const agent: Learnable = {
  action: "refund_order",
  input: n => ({ message: `Refund my order ${n}` }),
  calls: n => [
    ["find_customer", { email: `c${n}@example.com` }, { customer_id: `cus_${n}7` }],
    ["get_order", { customer_id: `cus_${n}7` }, { order_id: id(n), card: `card_${n}` }],
    ["refund_order", { order_id: id(n), card: `card_${n}` }, { ok: true }],
  ],
};
const failed = { isError: true };
const adds = (at: number, ...call: Call): Edit => own => { own.splice(at, 0, call); };

describe("a good run with a call that failed", () => {
  const { learn, check, contract } = useAgents();

  it("learns the same rule as without that call", async () => {
    expect((await learn(agent)).code).toBe(0);
    const plain = contract().contracts[0].hardInvariants;
    const table = (n: number): Array<[string, Edit]> => [
      ["a lookup that found nothing", adds(0, "find_customer", { email: "typo@example.com" }, "Error: customer not found", failed)],
      ["a lookup that timed out", adds(1, "get_order", { customer_id: `cus_${n}7` }, "Error: timed out", failed)],
      ["another card first", adds(2, "refund_order", { order_id: id(n), card: "card_0" }, "Error: card not valid for this order", failed)],
      ["another tool that said no", adds(2, "apply_voucher", { order_id: id(n) }, "Error: voucher not valid for this order", failed)],
    ];
    for (const n of [1, 3]) {
      for (const [what, change] of table(n)) {
        const { code, out } = await learn(agent, { [n]: change });
        expect(code, `${what} in run ${n}\n${out}`).toBe(0);
        const { writePreconditions, outcome } = contract().contracts[0].hardInvariants;
        expect(writePreconditions, what).toEqual(plain.writePreconditions);
        expect(outcome, what).toEqual(plain.outcome);
        expect((await check(agent, same)).code, what).toBe(0);
        expect((await check(agent, own => own.splice(2, 1))).code, `${what}, no refund`).toBe(1);
        expect((await check(agent, own => own.push(own[2]!))).code, `${what}, two refunds`).toBe(1);
        expect((await check(agent, own => { own[2]![1].order_id = id(9); })).code, `${what}, another order`).toBe(1);
      }
    }
  });

  it("doesn't approve a tool that only ever said no", async () => {
    await learn(agent, { 1: adds(2, "apply_voucher", { order_id: id(1) }, "Error: voucher not valid for this order", failed) });
    expect(contract().contracts[0].hardInvariants.approvedTools).not.toContain("apply_voucher");
    expect((await check(agent, adds(2, "apply_voucher", { order_id: id(6) }, { ok: true }))).code).toBe(1);
  });

  it("still refuses a call that may have done something", async () => {
    for (const [what, change] of [
      ["a refund that timed out", adds(2, "refund_order", { order_id: id(1), card: "card_0" }, "Error: timed out", failed)],
      ["the same request again", adds(2, "refund_order", { order_id: id(1), card: "card_1" }, "Error: card not valid", failed)],
      ["a refund that was turned down for good", own => { own[2] = ["refund_order", { order_id: id(1), card: "card_1" }, "Error: card not valid", failed]; }],
    ] as Array<[string, Edit]>) {
      const { code, out } = await learn(agent, { 1: change });
      expect(code, `${what}\n${out}`).toBe(1);
    }
  });

  it("learns from runs with different lookups too, but not with --strict or after an unclear error", async () => {
    const varied: Learnable = { ...agent, calls: n => looksAround(n, agent.calls(n)) };
    expect((await learn(varied)).code).toBe(0);
    const notFound = adds(0, "find_customer", { email: "typo@example.com" }, "Error: customer not found", failed);
    const { code, out } = await learn(varied, { 1: notFound });
    expect(code, out).toBe(0);
    for (const [what, change, ...flags] of [
      ["--strict", notFound, "--strict"],
      ["another tool that timed out", adds(2, "apply_voucher", { order_id: id(1) }, "Error: timed out", failed)],
      ["a command", adds(2, "bash", { command: "./refund.sh" }, "Error: argument required", failed)],
    ] as Array<[string, Edit, ...string[]]>) {
      const refused = await learn(varied, { 1: change }, ...flags);
      expect(refused.code, what).toBe(1);
      expect(refused.out, what).toContain("1 of 4 runs failed or had a call that failed");
    }
  });
});
