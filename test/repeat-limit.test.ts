import { describe, expect, it } from "vitest";
import { type Call, type Edit, type Learnable, looksAround, useAgents } from "./support/agent-table.js";

/*
 * How often a tool may be called with the same input is learned from calls with the same input. Three disputes about three
 * payments don't show that one payment may be disputed three times. Runs whose lookups vary are learned in another way, so
 * both kinds are tried. All data is synthetic.
 */
const dispute = (n: number, i: number): Call => ["file_dispute", { payment: `pay_${n}${i}7` }, { ok: true }];
const agent: Learnable = {
  action: "close_card",
  input: n => ({ message: `Close the card of A-${n}001`, account_id: `A-${n}001` }),
  calls: n => [
    ["get_account", { account_id: `A-${n}001` }, { account_id: `A-${n}001`, payments: [1, 2, 3].map(i => `pay_${n}${i}7`) }],
    dispute(n, 1), dispute(n, 2), dispute(n, 3),
    ["close_card", { account_id: `A-${n}001` }, { ok: true }],
  ],
};

const varying: Learnable = { ...agent, calls: n => looksAround(n, agent.calls(n)) };
/** Files the first dispute once more. */
const again: Edit = own => { const at = own.findIndex(([tool]) => tool === "file_dispute"); own.splice(at, 0, own[at]!); };
const twice = ({ calls, ...rest }: Learnable): Learnable => ({ ...rest, calls: n => { const own = calls(n); again(own); return own; } });

describe.each([["runs with the same lookups", agent], ["runs whose lookups vary", varying]])("how often the same call may be made, learned from %s", (_, runs) => {
  const { learn, check, contract } = useAgents();
  const limit = () => contract().contracts[0].tools.file_dispute.maxExactRepeats;

  it("is learned from calls with the same input", async () => {
    const { code, out } = await learn(runs);
    expect(code, out).toBe(0);
    expect(limit()).toBe(1);
    expect((await check(runs, () => undefined)).code).toBe(0);
    const result = await check(runs, again);
    expect(result.code).toBe(1);
    expect(result.out).toContain("Repeated file_dispute in a loop");
  });

  it("allows what a good run did", async () => {
    await learn(twice(runs));
    expect(limit()).toBe(2);
    expect((await check(twice(runs), () => undefined)).code).toBe(0);
    expect((await check(twice(runs), again)).code).toBe(1);
  });
});
