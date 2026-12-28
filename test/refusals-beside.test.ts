import { mkdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { type Call, type Edit, type Learnable, looksAround, useAgents } from "./support/agent-table.js";
import { isClearRefusal } from "../src/analyze/clear-refusals.js";

/*
 * A tool that the rule isn't about turns a request down. The agent does something about it and sends the same request
 * again. That is one change, not two. Whatever leaves open what happened still counts. All data is synthetic.
 */
const agent: Learnable = {
  action: "order_card",
  input: n => ({ message: `Replace the card of account A-${n}001`, account_id: `A-${n}001` }),
  calls: n => [
    ["get_account", { account_id: `A-${n}001` }, { account_id: `A-${n}001`, card: `card_${n}` }],
    ["unfreeze_card", { card: `card_${n}` }, { ok: true }],
    ["close_card", { card: `card_${n}` }, { ok: true, status: "closed" }],
    ["order_card", { account_id: `A-${n}001` }, { ok: true }],
  ],
};
const FROZEN = "Error: Card 'card_6' cannot be closed. Current status: FROZEN. Only ACTIVE or PENDING cards can be closed.";
const close = (own: Call[], reply: unknown, at: number, isError = false): void => {
  own.splice(at, 0, ["close_card", own.find(([tool]) => tool === "close_card")![1], reply, { isError }] as Call);
};
const refusedFirst = (reply: unknown): Edit => own => close(own, reply, 1);

const TABLE: Array<[string, Edit, boolean]> = [
  ["refused, unfrozen, closed", refusedFirst(FROZEN), true],
  ["refused as a field", refusedFirst({ error: "Card must be active" }), true],
  ["refused, and recorded as an error", own => close(own, FROZEN, 1, true), true],
  ["recorded as an error, then corrected", own => own.splice(2, 0, ["close_card", { card: "card_6", reason: "Lost" }, "Error: 'Lost' is not a valid reason", { isError: true }]), true],
  ["a timeout, recorded as an error", own => close(own, "Error: request timed out", 2, true), false],
  ["refused twice, unfrozen, closed", own => { close(own, FROZEN, 1); close(own, FROZEN, 1); }, true],
  ["closed twice", own => close(own, { ok: true, status: "closed" }, 4), false],
  ["closed twice after a refusal", own => { close(own, FROZEN, 1); close(own, { ok: true, status: "closed" }, 4); }, false],
  ["closed, then refused", own => close(own, FROZEN, 3), false],
  ["refused, then closed at once", own => close(own, FROZEN, 2), false],
  ["refused, looked up again, then closed", own => { close(own, FROZEN, 2); own.splice(3, 0, own[0]!); }, false],
  ["never closed", own => { own.splice(2, 1); own.splice(2, 0, ["close_card", { card: "card_6" }, FROZEN], ["unfreeze_card", { card: "card_6" }, { ok: true }], ["close_card", { card: "card_6" }, FROZEN]); own.splice(1, 1); }, false],
  ["a timeout first", refusedFirst("Error: request timed out"), false],
  ["a server error first", refusedFirst({ error: { code: 503, message: "Card not available" } }), false],
  ["already closed", refusedFirst("Error: card not allowed, it was already closed"), false],
  ["it may have worked", refusedFirst("Error: card closed, invalid email address. Only ACTIVE cards can be notified."), false],
  ["refused, unfrozen, then it timed out", own => { close(own, FROZEN, 1); own[3]![2] = "Error: request timed out"; }, false],
  ["stuck", own => { for (let i = 0; i < 12; i++) close(own, FROZEN, 1); }, false],
  ["the action itself, with the same request", own => { own.splice(1, 0, ["order_card", { account_id: "A-6001" }, "Error: Only ACTIVE accounts can be used"]); }, false],
];

it("doesn't take a condition for a refusal if something was done", () => {
  const isRefusal = (output: string) => isClearRefusal({ canonicalToolKey: "refund_order", output, isError: false, input: { order: 1 } } as never);
  for (const text of [
    "Error: card cannot be closed. Only ACTIVE or PENDING cards can be closed.", "Error: amount too large. Only 20 can be refunded.",
  ]) expect(isRefusal(text), text).toBe(true);
  for (const text of [
    "Error: invalid amount. Only the first item was refunded and the rest can be refunded with another call",
    "Error: not enough seats, only 3 booked and 2 can be booked", "Error: limit exceeded, only 50 paid and 20 can be paid on request",
    "Error: invalid. Only one order can be placed per day and this one was placed",
  ]) expect(isRefusal(text), text).toBe(false);
});

describe("another tool that turned a request down", () => {
  const { learn, check, report, contract, edit, at, run, save, changed } = useAgents();

  it("doesn't count if the agent did something about it and the request then went through", async () => {
    const { code, out } = await learn(agent);
    expect(code, out).toBe(0);
    expect(contract().contracts[0].hardInvariants.ignoreRefusalsBeside).toBe(true);
    const results = [];
    for (const [what, change] of TABLE) results.push([what, (await report(agent, change)).passed]);
    expect(results).toEqual(TABLE.map(([what, , passes]) => [what, passes]));
  });

  it("doesn't raise the limit when a good run has such a refusal", async () => {
    const calls = (n: number): Call[] => { const own = agent.calls(n); if (n === 2) own.splice(1, 0, ["close_card", { card: "card_2" }, FROZEN.replace("card_6", "card_2")]); return own; };
    for (const runs of [{ ...agent, calls }, { ...agent, calls: (n: number) => looksAround(n, calls(n)) }]) {
      const { code, out } = await learn(runs);
      expect(code, out).toBe(0);
      expect(contract().contracts[0].tools.close_card.maxExactRepeats).toBe(1);
      expect((await check(runs, own => { const at = own.findIndex(([tool]) => tool === "close_card"); own.splice(at, 0, own[at]!); })).code).toBe(1);
    }
  });

  it("counts with --strict, and with a rule from an older version", async () => {
    await learn(agent, {}, "--strict");
    expect(contract().contracts[0].hardInvariants).not.toHaveProperty("ignoreRefusalsBeside");
    expect((await check(agent, refusedFirst(FROZEN))).code).toBe(1);
    await learn(agent);
    edit(({ hardInvariants }) => { delete hardInvariants.ignoreRefusalsBeside; });
    expect((await check(agent, refusedFirst(FROZEN))).code).toBe(1);
  });

  it("gives the same result in ci.sh, which also compares with the baseline", async () => {
    await learn(agent);
    writeFileSync(at("run-evals"), '#!/bin/sh\nfor last; do :; done\ncp new.json "$last"\n', { mode: 0o755 });
    mkdirSync(at("bin"));
    writeFileSync(at("bin/habaki"), `#!/bin/sh\nexec "${process.execPath}" "${path.resolve("dist/cli.js")}" "$@"\n`, { mode: 0o755 });
    for (const [, change, passes] of TABLE.slice(0, 8)) {
      const file = await save("new.json", [1, 2, 3, 4, 5, 6].map(n => changed(agent, n, n === 6 ? change : () => undefined)));
      const { code } = await run("check", "--offline", "--no-config", "--contract", at("rule/contract.json"), "--file", file);
      const { status, stdout, stderr } = spawnSync("bash", ["rule/ci.sh"], { cwd: at("."), encoding: "utf8", env: { HOME: at("."), PATH: `${at("bin")}${path.delimiter}${process.env.PATH}` } });
      expect([code, status], (stdout + stderr).slice(0, 1500)).toEqual(passes ? [0, 0] : [1, 1]);
    }
  });
});
