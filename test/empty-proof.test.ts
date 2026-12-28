import { describe, expect, it } from "vitest";
import { type Call, type Edit, type Learnable, same, useAgents } from "./support/agent-table.js";

/*
 * Many tools send the whole record back, also when nothing happened. What the lookup had already shown proves nothing
 * then, wherever it stands in the record. A status that the action changed does, whatever its word is.
 *
 * All data is synthetic.
 */
const id = (n: number) => `A-${n}001X`;
const address = (n: number) => ({ line: `${n} Example Street`, unit: `Suite ${n}0${n}`, zip: `9${n}00${n}` });
const order = (n: number, status: string) => ({ order_id: id(n), status, address: address(n), total: 10 + n });
/** The customer has another address than the order, and that is the last one the agent saw. */
const customer = (n: number): Call => ["get_customer", { customer: `c${n}` }, { name: "Example", address: address(n + 20) }];
const exchange = (before: string, after: string | ((n: number) => string), reply = (n: number, status: string): unknown => order(n, status)): Learnable => ({
  action: "exchange_order",
  input: n => ({ message: `Exchange my order ${id(n)}`, order: id(n) }),
  calls: n => [
    ["get_order", { order_id: id(n) }, order(n, before)],
    customer(n),
    ["exchange_order", { order_id: id(n) }, reply(n, typeof after === "string" ? after : after(n))],
  ],
});

describe("what a reply proves", () => {
  const { learn, check, contract } = useAgents();
  const outcome = () => contract().contracts[0].hardInvariants.outcome;
  const replies = (reply: unknown): Edit => own => { own.at(-1)![2] = reply; };

  it("takes a status that changed in every good run, and requires that word", async () => {
    for (const [before, after, saved] of [
      ["delivered", "exchange requested", { successPath: "$.status", successText: "exchange requested" }],
      ["pending", "cancelled", { successPath: "$.status", successEquals: "cancelled" }],
      ["open", "in_review", { successPath: "$.status", successEquals: "in_review" }],
    ] as const) {
      const agent = exchange(before, after);
      const { code, out } = await learn(agent);
      expect(code, out).toBe(0);
      expect(outcome()).toMatchObject(saved);
      expect((await check(agent, same)).code).toBe(0);
      expect((await check(agent, replies(order(6, before)))).code, `${after}, but still ${before}`).toBe(1);
      expect((await check(agent, replies(order(6, `not ${after}`)))).code, `not ${after}`).toBe(1);
      expect((await check(agent, replies({ error: "Not possible" }))).code).toBe(1);
    }
  });

  it("asks a person when the status didn't change, says that it failed, or belongs to something else", async () => {
    for (const [what, agent] of [
      ["the same as before", exchange("requested", "requested")],
      ["another word in one run", exchange("delivered", n => n === 2 ? "exchange held" : "exchange requested")],
      ["a failure", exchange("pending", "declined")],
      ["a status that records often have", exchange("draft", "open")],
      ["a new record with a status of its own", exchange("delivered", "requested", (n, status) => ({ exchange_id: `ex_${n}7`, status }))],
    ] as const) {
      const { code, out } = await learn(agent);
      expect(code, `${what}\n${out}`).toBe(1);
    }
  });

  it("never offers a field that the lookup had shown, also inside the record", async () => {
    const { code, out } = await learn(exchange("requested", "requested"));
    expect(code).toBe(1);
    expect(out).toContain("It only has values that the agent sent or that the lookup returned before.");
    const chosen = await learn(exchange("requested", "requested"), {}, "--success-path", "$.address.unit", "--success-text", "Suite #");
    expect(chosen.code, chosen.out).toBe(0);
    expect(chosen.out).toContain("Not proof: the agent sent this value, or the lookup had returned it before.");
  });
});
