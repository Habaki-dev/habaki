import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { type Call, type Edit, type Learnable, useAgents } from "./support/agent-table.js";

/*
 * A lookup that runs more often than in the good runs changes nothing, so a rule only shows it. An agent that is stuck
 * still fails, and so does a repeated call of anything else. All data is synthetic.
 */
const agent: Learnable = {
  action: "refund_order",
  input: n => ({ message: `Refund order A-${n}001`, order_id: `A-${n}001` }),
  calls: n => [
    ["get_order", { order_id: `A-${n}001` }, { order_id: `A-${n}001`, total: 10 + n }],
    ["add_note", { order_id: `A-${n}001`, text: "Refund asked for" }, { ok: true }],
    ["refund_order", { order_id: `A-${n}001` }, { ok: true }],
  ],
};
const again = (times: number, reply: (i: number) => object = () => ({})): Edit => own => {
  const [tool, input, output] = own[0]!;
  own.splice(1, 0, ...Array.from({ length: times }, (_, i): Call => [tool, input, { ...output, ...reply(i) }]));
};

describe("a lookup that runs too often", () => {
  const { learn, check, report, contract, edit, at, run, save, changed } = useAgents();

  it("is shown and passes, unless the agent is stuck", async () => {
    const { code, out } = await learn(agent);
    expect(code, out).toBe(0);
    expect(out).toContain("if it isn't a lookup or runs more than 10 times");
    expect(contract().contracts[0].hardInvariants.warnOnRepeatedLookups).toBe(true);
    expect((await report(agent, again(1))).warnings).toEqual([]);
    for (const change of [again(2), again(9), again(1, i => ({ viewed: i + 1 }))]) {
      const { passed, violations, warnings } = await report(agent, change);
      expect([passed, violations, warnings.map((w: { kind: string }) => w.kind)]).toEqual([true, [], ["repeated_lookup"]]);
      expect((await check(agent, change, "--strict-warnings")).code).toBe(1);
    }
    const shown = await check(agent, again(2));
    expect(shown.out).toContain('"get_order" looked up the same thing 3 times (the rule expects at most 2). (repeated_lookup)');
    expect(shown.out).not.toContain("A-6001");
    expect((await check(agent, again(10))).out).toContain("Repeated get_order in a loop");
  });

  it("still fails for anything that may change something, and for an action that ran twice", async () => {
    await learn(agent);
    for (const change of [
      (own: Call[]) => { own.splice(2, 0, own[1]!); },
      (own: Call[]) => { own.push(own[2]!); },
    ]) expect((await check(agent, change)).code).toBe(1);
  });

  it("fails if the replies show that each call made something, whatever its name", async () => {
    const invoice: Learnable = { ...agent, calls: n => [["get_invoice", { order_id: `A-${n}001` }, { invoice_id: `INV-${n}77`, total: 10 + n }], ...agent.calls(n)] };
    await learn(invoice);
    const asText = (value: object) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
    const table: Array<[string, Edit, boolean]> = [
      ["the same invoice", again(3), true],
      ["another invoice each time", again(3, i => ({ invoice_id: `INV-9${i}8` })), false],
      ["another invoice, once more", again(1, () => ({ invoice_id: "INV-998" })), false],
      ["says that it was created", again(3, () => ({ created: true })), false],
      ["another request ID", again(3, i => ({ request_id: `req-${i}`, next_token: `t${i}` })), true],
      ["another total", again(3, i => ({ total: i })), true],
      ["a list that changed", again(3, i => ({ items: [{ item_id: `I-${i}` }] })), true],
      ["another invoice, as an MCP reply", own => {
        const [tool, input] = own[0]!;
        own.splice(0, 1, ...[1, 2, 3].map((i): Call => [tool, input, asText({ invoice_id: `INV-9${i}8` })]));
      }, false],
    ];
    const results = [];
    for (const [what, change] of table) results.push([what, (await report(invoice, change)).passed]);
    expect(results).toEqual(table.map(([what, , passes]) => [what, passes]));
  });

  it("fails with --strict, and with a rule from an older version", async () => {
    await learn(agent, {}, "--strict");
    expect(contract().contracts[0].hardInvariants).not.toHaveProperty("warnOnRepeatedLookups");
    expect((await check(agent, again(2))).out).toContain("Repeated get_order in a loop");
    await learn(agent);
    edit(({ hardInvariants }) => { delete hardInvariants.warnOnRepeatedLookups; });
    expect((await check(agent, again(2))).code).toBe(1);
  });

  it("gives the same result in ci.sh, which also compares with the baseline", async () => {
    await learn(agent);
    writeFileSync(at("run-evals"), '#!/bin/sh\nfor last; do :; done\ncp new.json "$last"\n', { mode: 0o755 });
    mkdirSync(at("bin"));
    writeFileSync(at("bin/habaki"), `#!/bin/sh\nexec "${process.execPath}" "${path.resolve("dist/cli.js")}" "$@"\n`, { mode: 0o755 });
    const ci = async (change: Edit, more: Record<string, string> = {}) => {
      const file = await save("new.json", [1, 2, 3, 4, 5].map(n => changed(agent, n, n === 5 ? change : () => undefined)));
      const { code } = await run("check", "--offline", "--no-config", "--contract", at("rule/contract.json"), "--file", file);
      const { status, stdout, stderr } = spawnSync("bash", ["rule/ci.sh"], { cwd: at("."), encoding: "utf8", env: { HOME: at("."), PATH: `${at("bin")}${path.delimiter}${process.env.PATH}`, ...more } });
      return { code, status, text: stdout + stderr };
    };
    for (const [change, code] of [[again(2), 0], [again(1, i => ({ viewed: i + 1 })), 0], [again(12), 1]] as Array<[Edit, number]>) {
      const result = await ci(change);
      expect([result.code, result.status], result.text.slice(0, 1500)).toEqual([code, code]);
    }
    // A run that passes can hold a change that somebody has to see. On GitHub it is a warning on the run's page.
    const other: Edit = own => { own.unshift(["get_order", { order_id: "B-2002" }, { order_id: "B-2002", total: 5 }]); own.push(["cancel_order", { order_id: "B-2002" }, { ok: true }]); };
    const onGitHub = await ci(other, { GITHUB_ACTIONS: "true" });
    expect([onGitHub.code, onGitHub.status], onGitHub.text.slice(0, 1500)).toEqual([0, 0]);
    expect(onGitHub.text).toMatch(/^::warning title=Habaki unexpected change::cancel_order may have changed something else in 1 run/m);
    expect(onGitHub.text).not.toContain("B-2002");
    expect((await ci(other)).text).not.toContain("::warning");
  });
});
