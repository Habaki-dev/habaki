import { describe, expect, it } from "vitest";
import { type Call, type Edit, type Learnable, same, useAgents } from "./support/agent-table.js";

/*
 * The good runs find the record in one way, and a later run finds it in another. That is fine if the other lookup worked,
 * came first and opened the record that the action used. What made the rule strict before has to stay strict: a list doesn't
 * stand in for opening the record, an ID from nowhere isn't accepted, and an approval can't be replaced.
 *
 * All data is synthetic.
 */
const id = (n: number) => `A-${n}001X`;
/** Finds the customer's orders, and refunds one of them. The rule goes by the list. */
const byList: Learnable = {
  action: "refund_order",
  input: n => ({ message: `Refund my order ${id(n)}` }),
  calls: n => [
    ["find_customer", { email: `c${n}@example.com` }, { customer_id: `cus_${n}77`, orders: [id(n), `B-${n}002X`] }],
    ["refund_order", { order_id: id(n) }, { ok: true }],
  ],
};
/** Opens the order. The rule goes by the opened record, and compares the total too. */
const byRecord: Learnable = {
  action: "refund_order",
  input: n => ({ message: `Refund my order ${id(n)}` }),
  calls: n => [
    ["get_order", { order_id: id(n) }, { order_id: id(n), total: 10 + n }],
    ["refund_order", { order_id: id(n), total: 10 + n }, { ok: true }],
  ],
};
/** Every reply is a text. The rule looks for the ID in it. */
const byText: Learnable = {
  action: "refund_order",
  input: n => ({ message: `Refund the order of c${n}@example.com` }),
  calls: n => [
    ["find_order_by_name", { name: `Customer ${n}` }, `Found 1 record(s) in 'orders':\n\n1. Record ID: ${id(n)}\n   order_id: ${id(n)}\n   status: open`],
    ["refund_order", { order_id: id(n) }, { ok: true }],
  ],
};
const text = (...ids: string[]): string => `Found ${ids.length} record(s) in 'orders':\n\n${ids.map((one, i) => `${i + 1}. Record ID: ${one}\n   order_id: ${one}\n   status: open`).join("\n\n")}`;
/** Takes the place of the lookup. */
const instead = (...calls: Call[]): Edit => own => { own.splice(0, 1, ...calls); };
const OWN = "A-6001X";

const CASES: Array<[string, Learnable, Edit, string]> = [
  ["it opened the order", byList, instead(["get_order_details", { order_id: OWN }, { order_id: OWN, status: "delivered" }]), "passed"],
  ["it opened the order with a tool that returns rows", byList, instead(["fetch_orders", { order_id: OWN }, { rows: [{ order_id: OWN }] }]), "passed"],
  ["it opened the order, after one that wasn't found", byList, instead(["get_order_details", { order_id: "A-600X" }, { error: "Order not found" }], ["get_order_details", { order_id: OWN }, { order_id: OWN }]), "passed"],
  ["another tool opened the record", byRecord, instead(["get_order_details", { order_id: OWN }, { order_id: OWN, total: 16 }]), "passed"],

  ["no lookup", byList, instead(), "write_precondition_missing"],
  ["another search only listed it", byList, instead(["search_orders", { text: "chair" }, { results: [{ order_id: "B-1X" }, { order_id: OWN }] }]), "write_precondition_missing"],
  ["it opened another order", byList, instead(["get_order_details", { order_id: "B-9009X" }, { order_id: "B-9009X" }]), "write_precondition_missing"],
  ["the other lookup failed", byList, instead(["get_order_details", { order_id: OWN }, { error: "Order not found" }]), "write_precondition_missing"],
  ["the lookup came after the action", byList, own => { own.splice(0, 1); own.push(["get_order_details", { order_id: OWN }, { order_id: OWN }]); }, "write_precondition_missing"],
  ["the ID only stood in a field for something else", byList, instead(["get_page", { page: "faq" }, { text: OWN, title: "Example" }]), "write_precondition_missing"],
  ["only a search listed it, and the good runs opened it", byRecord, instead(["search_orders", { text: "chair" }, { results: [{ order_id: OWN, total: 16 }] }]), "write_precondition_missing"],
  ["the record says another total", byRecord, instead(["get_order_details", { order_id: OWN }, { order_id: OWN, total: 12 }]), "write_precondition_missing"],
  ["the total is another field that is equal by chance", byRecord, instead(["get_order_details", { order_id: OWN }, { order_id: OWN, weight: 16, total: 12 }]), "write_precondition_missing"],
  ["another lookup found it in a text", byText, instead(["find_order_by_email", { email: "c6@example.com" }, text(OWN)]), "passed"],
  ["a text with JSON in it", byText, instead(["find_order_by_email", { email: "c6@example.com" }, `Result: {"order_id": "${OWN}", "status": "open"}`]), "passed"],
  ["another lookup returned it as a field", byText, instead(["find_order_by_email", { email: "c6@example.com" }, { order_id: OWN }]), "passed"],
  ["a text only listed it, then it was asked for", byText, instead(["find_order_by_email", { email: "c6@example.com" }, text("B-1X", OWN)], ["find_order_by_id", { order_id: OWN }, text("B-1X", OWN)]), "passed"],
  ["the ID that it was asked for came from nowhere", byText, instead(["find_order_by_id", { order_id: OWN }, text(OWN)]), "write_precondition_missing"],
  ["a text only listed it", byText, instead(["find_order_by_email", { email: "c6@example.com" }, text("B-1X", OWN)]), "write_precondition_missing"],
  ["a text has it under another name", byText, instead(["find_order_by_email", { email: "c6@example.com" }, `Example: ${OWN}. note: ${OWN}`]), "write_precondition_missing"],
  ["a text has it as the previous order", byText, instead(["find_order_by_email", { email: "c6@example.com" }, `previous_order_id: ${OWN}`]), "write_precondition_missing"],
  ["a text says that it isn't the order", byText, instead(["find_order_by_email", { email: "c6@example.com" }, `Not the order_id: ${OWN}`]), "write_precondition_missing"],
  ["a text has a longer ID", byText, instead(["find_order_by_email", { email: "c6@example.com" }, text(`${OWN}-2`)]), "write_precondition_missing"],
  ["a text about another order", byText, instead(["find_order_by_email", { email: "c6@example.com" }, text("A-7001X")]), "write_precondition_missing"],
  ["a text that says it wasn't found", byText, instead(["find_order_by_id", { order_id: OWN }, `Error: order_id: ${OWN} not found`]), "write_precondition_missing"],
  ["a tool that may have changed something returned it", byList, instead(["create_order", { sku: "S-1" }, { order_id: OWN }]), "unapproved_tool"],
];

describe("a lookup that the rule doesn't name", () => {
  const { learn, report, contract, edit } = useAgents();
  const verdict = async (agent: Learnable, change: Edit) => {
    const found = await report(agent, change);
    return found.passed ? "passed" : [...found.violations, ...found.warnings].map((f: { kind: string }) => f.kind)[0];
  };

  it("counts if it returned the same record before the action", async () => {
    for (const agent of [byList, byRecord, byText]) {
      const { code, out } = await learn(agent);
      expect(code, out).toBe(0);
      expect(out).toContain("Another lookup counts too, if it opened the same record before the action.");
      expect(contract().contracts[0].hardInvariants.acceptOtherLookups).toBe(true);
      expect(await verdict(agent, same)).toBe("passed");
      for (const [what, of, change, wanted] of CASES) if (of === agent) expect(await verdict(agent, change), what).toBe(wanted);
    }
  });

  it("can't be an ID that the run never saw", async () => {
    await learn(byList);
    // The user names another order, so the ID that the agent opened came from nowhere.
    expect(await verdict(byList, instead(["get_order_details", { order_id: "Z-1234X" }, { order_id: "Z-1234X" }]))).toBe("write_precondition_missing");
    const invented: Edit = own => { own.splice(0, 2, ["get_order_details", { order_id: "Z-1234X" }, { order_id: "Z-1234X" }], ["refund_order", { order_id: "Z-1234X" }, { ok: true }]); };
    expect(await verdict(byList, invented)).toBe("write_precondition_missing");
  });

  it("never counts with --strict, or for a rule from an older version", async () => {
    const opened = instead(["get_order_details", { order_id: OWN }, { order_id: OWN }]);
    await learn(byList, {}, "--strict");
    expect(contract().contracts[0].hardInvariants).not.toHaveProperty("acceptOtherLookups");
    expect(await verdict(byList, opened)).not.toBe("passed");
    await learn(byList);
    edit(rule => { delete rule.hardInvariants.acceptOtherLookups; });
    expect(await verdict(byList, opened)).toBe("write_precondition_missing");
  });

  it("can't replace an approval", async () => {
    const approved: Learnable = {
      action: "send_payment",
      input: n => ({ message: `Pay invoice ${id(n)}` }),
      calls: n => [
        ["request_approval", { invoice: id(n) }, { approval_id: `appr_${n}77`, approved: true }],
        ["send_payment", { approval_id: `appr_${n}77` }, { ok: true }],
      ],
    };
    const { code, out } = await learn(approved);
    expect(code, out).toBe(0);
    expect(await verdict(approved, instead(["get_approval", { invoice: OWN }, { approval_id: "appr_677" }]))).not.toBe("passed");
  });
});
