import { describe, expect, it } from "vitest";
import { type Call, type Edit, type Learnable, looksAround, useAgents } from "./support/agent-table.js";

/* If all good runs are about one record, nothing shows that the agent used the ID that it looked up. All data is synthetic. */
const adds = (at: number, ...call: Call): Edit => own => { own.splice(at, 0, call); };

describe("runs that are all about one record", () => {
  const { learn } = useAgents();
  const top = (n: number): Learnable["calls"] => m => [
    ["get_line", { phone: "555-0100" }, { customer_id: "cus_17", line_id: `line_${n || m}7`, used_gb: 10 + m }],
    ["add_data", { customer_id: "cus_17", line_id: `line_${n || m}7`, gb: m, note: `Asked for ${m} GB` }, { ok: true }],
  ];
  const ONE = "All of these runs act on the same record";

  it("says so, whatever else differs between the runs", async () => {
    const extra = (tool: string): Edit => own => { own.splice(1, 0, [tool, { line_id: "line_17" }, { speed: "fast" }]); };
    const one = { action: "add_data", calls: (n: number) => looksAround(n, top(1)(n)) };
    for (const [what, odd] of [
      ["the same steps", {}],
      ["other lookups", { 1: extra("get_speed"), 2: extra("get_signal"), 3: extra("list_plans") }],
      ["a call that failed", { 1: extra("get_speed"), 2: adds(1, "restart_line", { line_id: "line_17" }, "Error: timed out", { isError: true }) }],
    ] as Array<[string, Record<number, Edit>]>) {
      const { code, out } = await learn(one, odd);
      expect(code, what).toBe(1);
      expect(out, `${what}\n${out}`).toContain(ONE);
      expect(out, what).toContain("Record good runs on at least 2 different records");
    }
  });

  it("doesn't say so when one ID differs", async () => {
    const { code, out } = await learn({ action: "add_data", calls: top(0) });
    expect(code, out).toBe(0);
    // Only the account is the same here. The ticket comes from the run's input.
    const ticket = await learn({
      action: "close_ticket", input: n => ({ ticket_id: `TK-${n}001` }),
      calls: n => looksAround(n, [["get_account", {}, { account_id: "acc_17" }], ["close_ticket", { account_id: "acc_17", ticket_id: `TK-${n}001` }, { ok: true }]]),
    });
    expect(ticket.code).toBe(1);
    expect(ticket.out).not.toContain(ONE);
  });
});
