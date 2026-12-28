import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type Call, type Edit, type Learnable, same, useAgents } from "./support/agent-table.js";

/*
 * The tool turns a request down, and the agent sends a better one. That is one action, not two. The rule has to be sure
 * of it, because a refund that timed out may have been paid: whatever doesn't say clearly that nothing happened counts.
 *
 * All data is synthetic.
 */
const agent: Learnable = {
  action: "refund_order",
  input: n => ({ message: `Refund order A-${n}001X` }),
  calls: n => [
    ["get_order", { order_id: `A-${n}001X` }, { order_id: `A-${n}001X`, card: `card_${n}` }],
    ["refund_order", { order_id: `A-${n}001X`, card: `card_${n}`, amount: 16, notify: true }, { ok: true }],
  ],
};
const first = (reply: unknown, args: Record<string, unknown> = { order_id: "A-6001X", card: "card_0", amount: 16, notify: true }): Edit => own => { own.splice(1, 0, ["refund_order", args, reply] as Call); };

const REFUSED: Array<[string, unknown]> = [
  ["a text", "Error: payment method should be the original payment method"],
  ["a missing record", "Error: card card_0 not found"],
  ["an error field", { error: "Card is not valid for this order" }],
  ["an error with a code", { error: { code: 400, message: "card is required" } }],
  ["a flag and a message", { success: false, message: "This card cannot be used" }],
  ["a word for a code", { ok: false, code: "card_declined" }],
  ["the ID beside it", { order_id: "A-6001X", error: "Card not allowed" }],
  ["a list of problems", { errors: [{ field: "card", message: "must be the original card" }] }],
  ["a wrong state", "Error: Non-pending order cannot be modified"],
  ["what a schema expected", { error: "Invalid input: expected string, received number" }],
];
const COUNTS: Array<[string, unknown]> = [
  ["it worked", { ok: true }],
  ["nothing", null],
  ["an empty reply", {}],
  ["a timeout", "Error: request timed out"],
  ["a timeout beside a reason", { error: "Invalid card", detail: "gateway timeout" }],
  ["a lost connection", { error: "Connection reset, card not found" }],
  ["a server error", { error: { code: 503, message: "Card service not available" } }],
  ["too many requests", { error: { code: 429, message: "Request not allowed" } }],
  ["a request that was already made", "Error: refund not allowed, order was already refunded"],
  ["a conflict", { error: { code: 409, message: "Not allowed" } }],
  ["work in progress", { error: "Not allowed while a refund is in progress" }],
  ["a refund that nobody could confirm", "Error: the refund cannot be confirmed"],
  ["a reply that couldn't be read", "Error: invalid response from the bank"],
  ["an unknown end", "Error: unknown status, card required"],
  ["a refund that worked in part", "Error: refund issued, invalid email address"],
  ["a refund that worked beside the error", { error: "Invalid email address", refund_id: "re_77" }],
  ["success beside the error", { ok: true, error: "Invalid email address" }],
  ["a crash", "Error: Cannot read properties of undefined (reading 'card')"],
  ["an error without a reason", "Error: something went wrong"],
  ["a text that isn't an error", "The order must be returned within 30 days."],
  ["the amount that was paid out", { error: "Invalid email address", refunded_amount: 16 }],
  ["a yes beside the error", { error: "Invalid email address", charged: true }],
  ["an email that bounced", "Error: customer email not found"],
  ["a webhook that failed", "Error: webhook URL invalid"],
  ["a refund that somebody has to look at", { success: false, message: "Refund exceeds the limit, held for review" }],
  ["a refund that can't be taken back", "Error: not allowed. The refund cannot be undone"],
  ["a table that is missing", "Error: relation audit does not exist"],
  ["a crash in the tool", "Error: KeyError 'x' not found"],
  ["another language", "Error: la tarjeta no es v\u00e1lida"],
];

describe("a call that was clearly turned down", () => {
  const { learn, check, report, contract, contractFile, edit, at, run, save, changed } = useAgents();
  const verdict = async (change: Edit) => {
    const { passed, outcomes, violations } = await report(agent, change);
    return passed ? "passed" : Object.keys(outcomes.reasons)[0] ?? violations[0].kind;
  };

  it("doesn't count if the agent then sent another request", async () => {
    const { code, out } = await learn(agent);
    expect(code, out).toBe(0);
    expect(out).toContain("A call doesn't count if its whole reply is an error that says what was wrong with the request");
    expect(contract().contracts[0].hardInvariants.outcome.ignoreClearRefusals).toBe(true);
    expect(await verdict(same)).toBe("passed");
    for (const [what, reply] of REFUSED) expect(await verdict(first(reply)), what).toBe("passed");
    for (const [what, reply] of COUNTS) expect(await verdict(first(reply)), what).toBe("outcome_duplicate");
    expect((await check(agent, first(REFUSED[0]![1]))).out).toContain("Calls: 1 refused, not counted");
  });

  it("counts if nothing was corrected, or if it came after the call that worked", async () => {
    await learn(agent);
    const [, reply] = REFUSED[0]!;
    expect(await verdict(first(reply, { order_id: "A-6001X", card: "card_6", amount: 16, notify: true })), "the same request again").toBe("outcome_duplicate");
    expect(await verdict(own => { own.push(["refund_order", { order_id: "A-6001X", card: "card_0" }, reply] as Call); }), "after it worked").toBe("outcome_duplicate");
    expect(await verdict(own => { first(reply)(own); own.push(own.at(-1)!); }), "refused once, and made twice").toBe("outcome_duplicate");
  });

  it("is seen the same way when the call is marked as failed, and in ci.sh", async () => {
    await learn(agent);
    const marked = (text: string): Edit => own => { own.splice(1, 0, ["refund_order", { order_id: "A-6001X", card: "card_0" }, text, { isError: true, errorMessage: text }]); };
    expect(await verdict(marked("Card not valid"))).toBe("passed");
    expect(await verdict(marked("Request timed out"))).toBe("outcome_duplicate");
    // What review/ci.sh runs after the check. A retry after an error is a security finding of its own there.
    const compare = async (text: string) => {
      const file = await save("later.json", [1, 2, 3, 4, 5].map(n => changed(agent, n, n === 3 ? marked(text) : same)));
      const baseline = join(at("rule"), "baseline.json");
      const together = await run("check", "--contract", contractFile(), "--baseline", baseline, "--file", file, "--offline", "--no-config", "--allow-performance-drift");
      await run("scan", "--contract", contractFile(), "--offline", "--no-config", "--file", file, "--out", at("report.json"));
      return [together.code, (await run("diff", baseline, at("report.json"), "--fail-on-regression", "--allow-performance-drift")).code];
    };
    expect(await compare("Error: validation failed, card not valid")).toEqual([0, 0]);
    expect(await compare("Error: request timed out")).toEqual([1, 1]);
  });

  it("isn't a success if every call was turned down", async () => {
    await learn(agent);
    const [[, a], [, b]] = REFUSED as [[string, unknown], [string, unknown]];
    const only: Edit = own => { own.splice(1, 1, ["refund_order", { order_id: "A-6001X", card: "card_0" }, a] as Call, ["refund_order", { order_id: "A-6001X", card: "card_1" }, b] as Call); };
    expect(await verdict(only)).toBe("outcome_failed");
    expect((await check(agent, only)).out).toContain("refund_order was refused and never went through.");
  });

  it("judges the call that wasn't refused as strictly as before", async () => {
    await learn(agent);
    expect(await verdict(own => { first(REFUSED[0]![1])(own); own.at(-1)![1] = { order_id: "B-9009X", card: "card_6" }; })).toBe("write_precondition_uncorrelated");
    expect(await verdict(own => { first(REFUSED[0]![1])(own); own.at(-1)![2] = "Error: request timed out"; })).not.toBe("passed");
  });

  it("counts with --strict, and for a rule from an older version", async () => {
    await learn(agent, {}, "--strict");
    expect(contract().contracts[0].hardInvariants.outcome).not.toHaveProperty("ignoreClearRefusals");
    expect(await verdict(first(REFUSED[0]![1]))).toBe("outcome_duplicate");
    await learn(agent);
    edit(rule => { delete rule.hardInvariants.outcome.ignoreClearRefusals; });
    expect(await verdict(first(REFUSED[0]![1]))).toBe("outcome_duplicate");
  });
});
