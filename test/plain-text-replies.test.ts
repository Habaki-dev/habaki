import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { checkTracesAgainstContract } from "../src/analyze/check.js";
import { learnSuccessText, matchesSuccessText, successTextProblem } from "../src/analyze/success-text.js";
import { runCli } from "../src/cli.js";
import { emptyConfig } from "../src/config.js";
import { describeRuleInPlainEnglish } from "../src/emit/plain-english.js";
import { OutcomeRuleSchema, type CheckCaseDetail } from "../src/ir/contract.js";
import { handleProtect } from "../src/protect/command.js";
import { diagnoseWorkflow } from "../src/protect/diagnose.js";
import { ReviewError, reviewWorkflow, type Choices } from "../src/protect/review.js";
import { normalizeTraceBundle } from "../src/ingest/normalizer.js";
import { createTraceRecorder } from "../src/sdk/recorder.js";

const dir = mkdtempSync(path.join(os.tmpdir(), "habaki-text-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Call = [tool: string, input: Record<string, unknown>, output: unknown];
const numbers = [1, 2, 3, 4];
/** A synthetic stock agent: find a supplier, then place the order. */
const stock = (n: number, reply: unknown): Call[] => [
  ["suppliers_find", { part: `part ${n}` }, { supplier: `sup_${n}k` }],
  ["orders_place", { supplier: `sup_${n}k`, units: n * 10 }, reply],
];
const placed = (n: number) => `Purchase order placed with sup_${n}k for ${n * 10} units`;
const record = (runs: Call[][]) => {
  const recorder = createTraceRecorder();
  runs.forEach((calls, i) => {
    const run = recorder.case(`t${i + 1}`, { input: { message: `restock ${i + 1}` } });
    for (const call of calls) run.tool(...call);
    run.finish({ output: "All set." });
  });
  return recorder;
};
const traces = (runs: Call[][]) => record(runs).toTraces().map(t => normalizeTraceBundle(t, emptyConfig(), { strictEvaluation: true }));
const learn = (reply: (n: number) => unknown, choices: Choices = {}, log: (line: string) => void = () => {}) =>
  reviewWorkflow(record(numbers.slice(0, 3).map(n => stock(n, reply(n)))),
    [record([[], [], [], stock(4, reply(4))]).toTraces()[3]!], emptyConfig(), choices, log);
const refusal = (run: () => unknown): ReviewError => {
  try { run(); } catch (error) { if (error instanceof ReviewError) return error; throw error; }
  throw new Error("Expected a refusal.");
};
const judge = (contract: ReturnType<typeof learn>, reply: unknown) => {
  const details: CheckCaseDetail[] = [];
  const report = checkTracesAgainstContract(traces([stock(5, reply)]), contract, { onCaseDetail: d => details.push(d) });
  return { passed: report.passed, reasons: report.outcomes!.reasons, detail: details[0]! };
};

describe("the wording of a good reply", () => {
  it.each([
    [["Order 1 placed.", "Order 22 placed."], "Order # placed."],
    [["Created PO-17 for sup_3k", "Created PO-18 for sup_9z"], "Created PO-* for sup_*"],
    [["Comment added: https://crm.example.com/t/1", "Comment added: https://crm.example.com/t/2"], "Comment added: #"],
    [["Email sent to ada@example.com", "Email sent to lin@example.com"], "Email sent to #"],
    [["Email sent to ada@example.com", "Email sent to ada@example.com"], "Email sent to #"],
    [["**Done** #5", "**Done** #6"], "Done #*"],
    [["PO-1", "PO-2"], "PO-*"],
    [["Commande 5 passée", "Commande 6 passée"], "Commande # passée"],
  ])("learns from %j", (replies, pattern) => {
    expect(learnSuccessText(replies)).toBe(pattern);
    expect(successTextProblem(pattern)).toBeUndefined();
    for (const reply of replies) expect(matchesSuccessText(pattern, reply)).toBe(true);
  });

  // Each run looked the names up, so they can't be what the tool found out.
  it.each([
    [["Assigned to Ada Lovelace", "Assigned to Bo"], ["Ada Lovelace", "Bo"], "Assigned to * *", ["Assigned to Cy", "Assigned to Mary Ann Smith"], ["Not assigned to Bo", "Assigned to Bo failed", "Assigned to nobody"]],
    [["Created issue: Printer is not working", "Created issue: VPN down"], ["Printer is not working", "VPN down"], "Created issue: ...", ["Created issue: Error when a new user signs in for the first time"], ["Not created: VPN down"]],
    [["Ticket 1 assigned to billing", "Ticket 2 assigned to returns"], ["billing", "returns"], "Ticket # assigned to *",
      ["Ticket 3 assigned to sales"], ["Ticket 3 not assigned to billing", "Ticket 3 assigned to nobody"]],
    [["Refund issued to Ada Lovelace for $20.00", "Refund issued to Cher for $3.50"], ["Ada Lovelace", "Cher"], "Refund issued to * * for $#",
      ["Refund issued to Mary Ann van der Berg for $1,200.00"], ["Refund not issued to Cher for $3.50", "Refund issued to nobody for $3.50"]],
    [['Issue "Printer not working" created', 'Issue "VPN down" created'], ["Printer not working", "VPN down"], 'Issue "* *" created',
      ['Issue "Error on login after an update" created'], ['Issue "VPN down" not created']],
  ])("lets a name that the run already had differ: %j", (replies, known, pattern, good, bad) => {
    expect(learnSuccessText(replies, known)).toBe(pattern);
    expect(learnSuccessText(replies)).toBeUndefined();
    for (const reply of [...replies, ...good]) expect(matchesSuccessText(pattern, reply), reply).toBe(true);
    for (const reply of bad) expect(matchesSuccessText(pattern, reply), reply).toBe(false);
  });

  it.each([
    [["Ticket 4411 assigned", "Ticket 4522 assigned"], ["Ticket 9 assigned"], ["Ticket not assigned", "Ticket never assigned", "Ticket can't assigned"]],
    [["Order 8841", "Order 8842"], ["Order 8843"], ["Order rejected", "Order failed", "Order on-hold"]],
    [["Created PO-17", "Created PO-18"], ["Created PO-19"], ["Created PO-undefined", "Created nothing"]],
    [["Placed for 10 units", "Placed for 20 units"], ["Placed for 1 unit"], ["Placed for no units"]],
    [["Placed for 10 units", "Placed for 1 unit"], ["Placed for 7 units"], ["Placed for no units"]],
    [["Booked for 24 December 2026 at 3:00 PM", "Booked for 27 December 2026 at 4:30 PM"], ["Booked for 4 January 2027 at 9:15 AM"], ["Booked for never"]],
    [["Order 1 placed. Ships Monday from Leeds.", "Order 2 placed. We will write to you."], ["Order 3 placed. Thanks!"], ["Order 3 failed. We will write to you."]],
    [["订单123已创建", "订单456已创建"], ["订单789已创建"], ["订单789创建失败", "订单789未创建"]],
    [["注文 12 を受け付けました", "注文 13 を受け付けました"], ["注文 14 を受け付けました"], ["注文 14 を受け付けませんでした"]],
    [["ऑर्डर 12 बनाया गया", "ऑर्डर 13 बनाया गया"], ["ऑर्डर 14 बनाया गया"], ["ऑर्डर 14 नहीं बनाया गया"]],
  ])("fits the next good reply and not a failure, learned from %j", (replies, good, bad) => {
    const pattern = learnSuccessText(replies)!;
    for (const reply of [...replies, ...good]) expect(matchesSuccessText(pattern, reply), `${pattern} / ${reply}`).toBe(true);
    for (const reply of bad) expect(matchesSuccessText(pattern, reply), `${pattern} / ${reply}`).toBe(false);
  });

  it("stays quick on a very long reply", () => {
    expect(matchesSuccessText("a * * b * * c * * d * * e", "a b c d ".repeat(50_000))).toBe(false);
  });

  it.each([
    // The changing word is the result, so "rejected" could be there next time.
    [["Order 1 was placed", "Order 2 was accepted"]],
    [["Order 1 was placed today", "Order 2 was accepted"]],
    [["Your order has been placed", "Your order has been accepted and ships Monday"]],
    [["Payment status: Approved", "Payment status: Captured"]],
    [["8841", "9120"]],
    [["a81f", "99c0"]],
    // "Order 3 rejected" would fit anything that these two share.
    [["Order 1 placed", "Order 2 accepted"]],
    [["All good", "It worked fine"]],
    [[""]],
    [[]],
  ])("learns nothing from %j", replies => expect(learnSuccessText(replies)).toBeUndefined());

  it("doesn't fit a reply with an extra word, so a negated sentence fails", () => {
    for (const bad of ["Order 5 not placed", "Order 5 was not placed", "Error: Order 5 placed", "Order 5 placed twice", "order 5 placed", "Order  placed", ""]) {
      expect(matchesSuccessText("Order * placed", bad), bad).toBe(false);
    }
    expect(matchesSuccessText("Order * placed", "Order 5\n placed ")).toBe(true);
    expect(matchesSuccessText("Assigned to ...", "Assigned to")).toBe(true);
    expect(matchesSuccessText("Assigned to ...", "Not assigned to Ada")).toBe(false);
  });

  it.each(["*", "...", "* 12", "Order ** placed", "Order ... placed", " Order placed", "a\nb", "x".repeat(201), "Sent to ada@example.com"])(
    "refuses %j as a rule", pattern => {
      expect(successTextProblem(pattern)).toBeTruthy();
      expect(OutcomeRuleSchema.safeParse({ canonicalToolKey: "send", requiredArgPath: "id", successPath: "$", successText: pattern }).success).toBe(false);
    });
});

describe("a tool that replies in plain text", () => {
  it("fails the audit's case: an error returned as text", () => {
    const offered = refusal(() => learn(placed));
    expect(offered.code).toBe("ack_text");
    expect(offered.alternatives).toEqual([expect.objectContaining({ successPath: "$", successText: "Purchase order placed with sup_* for # units" })]);

    const lines: string[] = [];
    const contract = learn(placed, offered.alternatives[0], line => lines.push(line));
    expect(lines.join("\n")).toContain('Require exactly one orders_place call with $ reading "Purchase order placed with sup_* for # units".');
    expect(lines.join("\n")).toContain("Any other reply fails.");
    expect(describeRuleInPlainEnglish(contract.contracts[0]!)).toContain('and get $ reading "Purchase order placed');

    expect(judge(contract, placed(5)).passed).toBe(true);
    const bad = judge(contract, "Error: supplier account is suspended, order not placed");
    expect(bad).toMatchObject({ passed: false, reasons: { outcome_failed: 1 } });
    expect(JSON.stringify(bad.detail)).not.toContain("suspended");
    // No list of failure words is involved, so these fail as well.
    for (const reply of ["Supplier on hold", "Queued for a manager", "0", ""]) expect(judge(contract, reply).passed, reply).toBe(false);
    for (const reply of [null, {}, 17, true]) expect(judge(contract, reply).reasons, String(reply)).toEqual({ outcome_ack_unknown: 1 });
  });

  it("refuses to accept any text, and says when no rule can work", () => {
    const anyText = refusal(() => learn(placed, { successPath: "$", successPresent: true }));
    expect(anyText.code).toBe("ack_text");
    expect(anyText.message).toContain("an error message would be text too");

    const varied = ["Order placed", "All good here", "Accepted", "Yes"];
    for (const choices of [{}, { successPath: "$", successPresent: true }]) {
      const error = refusal(() => learn(n => varied[n - 1], choices));
      expect(error.code).toBe("ack_text_varies");
      expect(error.message).toContain("can't tell a success from an error message");
    }
    // A state is always there, whether the action worked or not.
    const states = ["placed", "accepted", "sent", "queued-up"];
    expect(refusal(() => learn(n => ({ stage: states[n - 1] }), { successPath: "$.stage", successPresent: true })).code).toBe("ack_text_varies");
  });

  it("offers the wording and the ID when a reply has both, and never the region alone", () => {
    const both = refusal(() => learn(n => ({ id: `PO-${n}`, message: placed(n) })));
    expect(both.alternatives.map(a => [a.successPath, a.successText ?? a.successPresent])).toEqual([
      ["$.message", "Purchase order placed with sup_* for # units"], ["$.id", true],
    ]);
    const region = refusal(() => learn(n => ({ message: placed(n), region: "eu" })));
    expect(region).toMatchObject({ code: "ack_text" });
    expect(region.alternatives[0]).toMatchObject({ successPath: "$.message" });
  });

  it("can't tell when an old rule accepts any text, or an ID comes with an error", () => {
    const contract = learn(n => ({ id: `PO-${n}` }), { successPath: "$.id", successPresent: true });
    expect(judge(contract, { id: "PO-5" }).passed).toBe(true);
    expect(judge(contract, { id: "PO-5", error: "" , errors: [] }).passed).toBe(true);
    for (const reply of [{ id: "PO-5", error: "supplier on hold" }, { id: "PO-5", errors: [{ message: "on hold" }] }, { id: "FAILED" }, { id: "not placed" }]) {
      expect(judge(contract, reply).reasons, JSON.stringify(reply)).toEqual({ outcome_ack_unknown: 1 });
    }

    const old = structuredClone(contract);
    old.contracts[0]!.hardInvariants.outcome!.successPath = "$";
    for (const reply of [placed(5), "Error: supplier account is suspended", "FAILED"]) {
      const { reasons, detail } = judge(old, reply);
      expect(reasons).toEqual({ outcome_ack_unknown: 1 });
      expect(detail.fix).toContain("Learn the rule again");
      expect(detail.fix).toMatch(/: habaki protect --file good\.jsonl --require-outcome orders_place --required-arg supplier --out \.\/review-new$/);
    }
    // The command keeps the scope and the guards of the old rule.
    old.contracts[0]!.selector = { tagsAny: ["must-act"] };
    Object.assign(old.contracts[0]!.hardInvariants.outcome!, { forbidTagsAny: ["draft"], forbidOnExcluded: true, refusedPath: "$.refused", allowOlderLookup: true });
    old.contracts[0]!.hardInvariants.enforceApprovedTools = false;
    const scoped = traces([stock(5, placed(5))]).map(t => ({ ...t, tags: [...t.tags, "must-act"] }));
    const details: CheckCaseDetail[] = [];
    checkTracesAgainstContract(scoped, old, { onCaseDetail: d => details.push(d) });
    expect(details[0]!.fix).toContain("habaki protect --file good.jsonl --selector-tag must-act --forbid-tag draft --forbid-excluded " +
      "--require-outcome orders_place --required-arg supplier --refused-path '$.refused' --refused-equals true --allow-older-lookup --allow-new-tools --out ./review-new");
  });

  it("says when a fixed word is only what the agent sent", () => {
    const reply = (n: number) => `Order ${n} placed for depot leeds`;
    const calls = (n: number): Call[] => {
      const run = stock(n, reply(n));
      run[1]![1].depot = "Leeds";
      return run;
    };
    const lines: string[] = [];
    reviewWorkflow(record(numbers.slice(0, 3).map(calls)), undefined, emptyConfig(), { successText: "Order # placed for depot leeds" }, line => lines.push(line));
    expect(lines.join("\n")).toContain('The agent sent "leeds" in every training run. If it may send something else, add a good run that does and learn again.');
  });

  it("takes the flag on the command line and stops on a wording that can't work", async () => {
    const file = path.join(dir, "good.json");
    await record(numbers.map(n => stock(n, placed(n)))).writeFile(file);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const protect = (...flags: string[]) => handleProtect(["--check-lookup", "--file", file, "--out", path.join(dir, "review"), ...flags]);
    try {
      await expect(protect("--success-text", "*")).rejects.toThrow("Include at least one word");
      await expect(protect("--success-text", "Order placed", "--success-present", "$.id")).rejects.toThrow("It replaces");
      await expect(protect("--success-text", "Order placed")).rejects.toThrow("The reply at $ doesn't have the wording of --success-text");
      expect(await protect("--success-text", "Purchase order placed with ...", "--approve")).toBe(0);
      expect(log.mock.calls.flat().join("\n")).toContain("A reply that only reports a failure there still passes.");
      expect(await runCli(["contract", "--report", "none.json", "--require-outcome", "a", "--required-arg", "id", "--success-present", "$"])).toBe(1);
      expect(error.mock.calls.flat().join("\n")).toContain("would accept an error message as a success");
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });
});

describe("a text reply together with lookups and refused calls", () => {
  const get = (n: number): Call => ["orders_get", { order: `${1000 + n}` }, { id: `ord_${n}a` }];
  const refund = (n: number, reply: unknown = `Refund ${900 + n} created`): Call => ["refunds_create", { order_id: `ord_${n}a` }, reply];
  const refused = (n: number) => refund(n, { refused: true });
  const failedGet: Call = ["orders_get", { order: "1005" }, null];
  const rule = (choices: Choices = {}) => reviewWorkflow(record(numbers.map(n => [get(n), refund(n)])), undefined, emptyConfig(),
    { tool: "refunds_create", successText: "Refund # created", refusedPath: "$.refused", ...choices }, () => {});
  const check = (contract: ReturnType<typeof rule>, calls: Call[], allowUnverified = false) => {
    const recorder = createTraceRecorder();
    const run = recorder.case("t5", { input: { message: "please refund it" } });
    for (const call of calls) run.tool(...call, call === failedGet ? { isError: true, httpStatus: 503, errorMessage: "Service Unavailable" } : {});
    run.finish({ output: "All set." });
    const report = checkTracesAgainstContract(recorder.toTraces().map(t => normalizeTraceBundle(t, emptyConfig(), { strictEvaluation: true })), contract, { allowUnverified });
    return [report.passed, ...Object.keys(report.outcomes!.reasons)];
  };
  const strict = rule();
  const older = rule({ allowOlderLookup: true });
  const bad = "Refund not created";

  it("passes a good reply after a failed lookup, a refused call or an allowed older lookup, and fails a bad one", () => {
    for (const before of [[failedGet, get(5)], [refused(5), get(5)], [refused(5), failedGet, get(5)]]) {
      expect(check(strict, [...before, refund(5)])).toEqual([true]);
      expect(check(strict, [...before, refund(5, bad)], true)).toEqual([false, "outcome_failed"]);
    }
    expect(check(older, [refused(5), failedGet, get(5), get(9), refund(5)])).toEqual([true]);
    expect(check(older, [refused(5), failedGet, get(5), get(9), refund(5, bad)])).toEqual([false, "outcome_failed"]);
  });

  it("still can't tell which record was meant, whatever the reply says", () => {
    expect(check(strict, [get(5), get(9), refund(5)], true)).toEqual([false, "outcome_read_older"]);
    expect(check(strict, [get(5), get(9), refund(5, bad)], true)).toEqual([false, "outcome_failed"]);
  });

  it("counts a text error as a call, so a second try is a duplicate", () => {
    expect(check(strict, [get(5), refund(5, bad), refund(5)])).toEqual([false, "outcome_duplicate"]);
  });
});

describe("other tools in the same runs", () => {
  const withEmail = (n: number): Call[] => [...stock(n, { ok: true }), ["email_send", { to: `sup_${n}k`, body: `Order ${n}` }, { ok: true }]];
  const preview = async (runs: (n: number) => Call[], ...flags: string[]) => {
    const file = path.join(mkdtempSync(path.join(dir, "p-")), "good.json");
    await record(numbers.map(runs)).writeFile(file);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await handleProtect(["--check-lookup", "--file", file, "--out", path.join(dir, "none"), ...flags]);
      return log.mock.calls.flat().join("\n");
    } finally {
      log.mockRestore();
    }
  };

  it("says in the preview that a second action isn't protected, with the command for its rule", async () => {
    const text = await preview(withEmail, "--require-outcome", "orders_place");
    const notChecked = text.slice(text.indexOf("Not checked by this contract"));
    expect(notChecked).toContain("Other tools: email_send isn't required. A run that skips it, or calls it again with different input, still passes.");
    expect(notChecked).toContain("habaki protect --file <export> --check-lookup --require-outcome email_send --out ./review-email_send");
    // The claim is true, and the command works on the same runs.
    const contract = reviewWorkflow(record(numbers.slice(0, 3).map(withEmail)), undefined, emptyConfig(), { tool: "orders_place" }, () => {});
    const check = (calls: Call[]) => checkTracesAgainstContract(traces([calls]), contract).passed;
    expect(check(withEmail(5).slice(0, 2))).toBe(true);
    expect(check([...withEmail(5), ["email_send", { to: "sup_5k", body: "Again" }, { ok: true }]])).toBe(true);
    expect(await preview(withEmail, "--require-outcome", "email_send")).toContain("Require exactly one email_send call");
  });

  it("stays quiet when the only other calls are lookups", async () => {
    const text = await preview(n => [["list_orders", { page: n }, { orders: [n] }], ...stock(n, { ok: true })]);
    expect(text).toContain("Not checked by this contract");
    expect(text).not.toContain("Other tools:");
  });

  it("says so in the fit check without naming a tool", () => {
    const run = (choices: Choices) => diagnoseWorkflow({
      choices, hasConfig: false, hasHoldout: false, config: emptyConfig(),
      train: { traces: traces(numbers.map(withEmail)), format: "langfuse" },
    });
    const d = run({ tool: "orders_place" });
    expect(d.verdict).toBe("eligible");
    expect(d.outsideContractScope[0]).toContain("Other tools that these runs call");
    expect(JSON.stringify(d)).not.toContain("email_send");
  });
});

describe("the fit check with two possible writes", () => {
  // Synthetic. The status words differ, so a status flag alone would also pick one.
  const credit = (n: number): Call[] => [
    ["crm_get_customer", { email: `u${n}@example.test` }, { customer_id: `cus_${n}` }],
    ["billing_reopen_invoice", { customer_id: `cus_${n}` }, { invoice: { id: `inv_${n}` }, status: "approved" }],
    ["billing_issue_credit", { invoice_id: `inv_${n}` }, { status: "created" }],
  ];
  it("names the same flag in the reason and in the next step", () => {
    const d = diagnoseWorkflow({
      choices: {}, hasConfig: false, hasHoldout: false, config: emptyConfig(),
      train: { traces: traces(numbers.map(credit)), format: "langfuse" },
    });
    expect(d).toMatchObject({ verdict: "needs_flags", reason: "ambiguous_target", next: { flags: ["--require-outcome"] } });
    expect(d.message!.match(/--[a-z-]+/g)).toEqual(["--require-outcome"]);
    expect(d.next.action.match(/--[a-z-]+/g)).toEqual(["--require-outcome"]);
    expect(d.next.command).toBe("habaki protect --diagnose --file <export> --require-outcome WRITE_TOOL --check-lookup");
    expect(d.next.action).not.toContain("unsupported");
  });
});
