import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { createTraceRecorder } from "../src/sdk/recorder.js";

/*
 * Agents whose action needs a yes from an earlier step. A refused approval still has an ID, so a payment with that ID
 * passes every comparison of values.
 *
 * The rules behind the table:
 * - A field that said yes in every good run has to say yes again. A plain no fails. Anything else is "can't tell".
 * - Only the answer that the action used counts, so a refusal before the approval is fine.
 * - A lookup only reports. The status of its record isn't judged, and the preview names it if it was a yes.
 * - An agent that passes the no on, for example by closing a claim as denied, did its job.
 * - If the good runs asked two approvers, each of them has to say yes.
 * - A yes covers no more money than it was given for.
 *
 * Everything goes through the real commands. All data is synthetic.
 */
type Call = [name: string, input: Record<string, any>, output: any, options?: { isError?: boolean; errorMessage?: string; httpStatus?: number }];
type Change = [what: string, change: (calls: Call[]) => unknown];
interface Agent {
  input: (n: number) => Record<string, unknown>;
  calls: (n: number) => Call[];
  flags?: string[];
  /** What the rule asks of the earlier steps, as the preview words it. */
  asks: string[];
  fails?: Change[];
  cantTell?: Change[];
  passes?: Change[];
}

const FRESH = 6;
const invoice = (n: number) => `INV-${n}07`;
const vendor = (n: number) => `V-${n}30`;
const approval = (n: number) => `apr_${n}7q`;
const amount = (n: number) => 100 * n + 50;
const getInvoice = (n: number): Call => ["invoice_get", { invoice_id: invoice(n) }, { invoice_id: invoice(n), vendor_id: vendor(n), amount: amount(n) }];
const pay = (n: number, more: Record<string, unknown> = { approval_id: approval(n) }): Call =>
  ["payment_create", { vendor_id: vendor(n), amount: amount(n), ...more }, { status: "succeeded" }];

/** The step replies with this instead. */
const replies = (at: number, change: Record<string, unknown>) => (calls: Call[]) => { Object.assign(calls[at]![2], change); };
const only = (at: number, output: unknown) => (calls: Call[]) => { calls[at]![2] = output; };
/** The same step just before it, with another reply and perhaps another input. */
const before = (at: number, output: unknown, input: Record<string, unknown> = {}) => (calls: Call[]) =>
  calls.splice(at, 0, [calls[at]![0], { ...structuredClone(calls[at]![1]), ...input }, output]);
const both = (...changes: Array<(calls: Call[]) => unknown>) => (calls: Call[]) => changes.forEach(change => change(calls));

/** An invoice, an approval and a payment with the ID of the approval. */
const approves = (tool: string, yes: Record<string, unknown>, more: Omit<Agent, "input" | "calls">): Agent => ({
  input: n => ({ invoice: invoice(n) }),
  calls: n => [getInvoice(n), [tool, { invoice_id: invoice(n), amount: amount(n) }, { approval_id: approval(n), ...structuredClone(yes) }], pay(n)],
  flags: ["--require-outcome", "payment_create"], ...more,
});

const agents: Record<string, Agent> = {
  "asks for an approval that has a status": approves("request_approval", { status: "approved" }, {
    asks: ['request_approval must reply $.status = "approved"'],
    fails: [
      ...["denied", "rejected", "Declined", "pending", "pending_review", "expired", "failed", "not_approved", "cancelled"].map((status): Change => [status, replies(1, { status })]),
      ["ok: false instead", only(1, { approval_id: approval(FRESH), ok: false, error: "over budget" })],
      ["approved: false beside the status", replies(1, { approved: false })],
      ["approved first, then denied for the same request", both(before(1, { approval_id: approval(FRESH), status: "approved" }), replies(2, { status: "denied" }))],
      ["denied, and the approval of another request ignored", calls => { before(1, { approval_id: "apr_new", status: "approved" }, { amount: 5 })(calls); replies(2, { status: "denied" })(calls); }],
    ],
    cantTell: [
      ["a word that habaki doesn't know", replies(1, { status: "level_2" })], ["a yes with a condition", replies(1, { status: "conditionally_approved" })], ["no status", only(1, { approval_id: approval(FRESH) })],
      ["null", replies(1, { status: null })], ["a number", replies(1, { status: 3 })], ["an error beside the yes", replies(1, { error: "ledger not updated" })],
    ],
    passes: [
      ["in capitals", replies(1, { status: "APPROVED" })], ["by itself", replies(1, { status: "auto_approved" })], ["with a note", replies(1, { note: "denied twice last year" })],
      ["another word for yes", replies(1, { status: "granted" })], ["what the last request got", replies(1, { previous_status: "rejected", last_result: "failed" })],
      ["the status of something else", replies(1, { payment_status: "failed", customer_status: "rejected" })],
      ["denied before", before(1, { approval_id: "apr_old", status: "denied" })], ["denied before, without an ID", before(1, { status: "denied", reason: "over budget" })],
      ["denied twice before", both(before(1, { approval_id: "apr_a1", status: "denied" }), before(1, { approval_id: "apr_b2", status: "denied" }))],
      ["denied and then approved under one ID", before(1, { approval_id: approval(FRESH), status: "denied" })],
    ],
  }),
  "asks for an approval that is true or false": approves("request_approval", { ok: true, approved: true }, {
    asks: ["request_approval must reply $.ok = true and $.approved = true"],
    fails: [["false", replies(1, { approved: false })], ["\"false\" as text", replies(1, { approved: "false" })], ["ok: false", replies(1, { ok: false })]],
    cantTell: [["left out", only(1, { ok: true, approval_id: approval(FRESH) })]],
    passes: [["without ok", only(1, { approved: true, approval_id: approval(FRESH) })], ["false before", before(1, { ok: true, approved: false, approval_id: "apr_old" })]],
  }),
  "asks two approvers and sends one ID": {
    input: n => ({ invoice: invoice(n) }),
    calls: n => [getInvoice(n), ...["manager", "finance"].map((role): Call => ["request_approval", { invoice_id: invoice(n), role }, { approval_id: `apr_${role[0]}${n}4`, status: "approved" }]), pay(n, { approval_id: `apr_f${n}4` })],
    flags: ["--require-outcome", "payment_create"], asks: ['request_approval must reply $.status = "approved" for each "role"'],
    fails: [["the first says no", replies(1, { status: "denied" })], ["the second says no", replies(2, { status: "denied" })], ["both say no", both(replies(1, { status: "denied" }), replies(2, { status: "denied" }))]],
    passes: [["the first says no and then yes", before(1, { approval_id: "apr_old", status: "denied" })]],
  },
  "asks two approvers and sends no ID": {
    input: n => ({ invoice: invoice(n) }),
    calls: n => [getInvoice(n), ...["a1", "b2"].map((who): Call => ["request_approval", { invoice_id: invoice(n), approver_id: `usr_${n}${who}` }, { approved: true }]), pay(n, {})],
    flags: ["--require-outcome", "payment_create"], asks: ['request_approval must reply $.approved = true for each "approver_id", if it runs'],
    fails: [["the first says no", replies(1, { approved: false })], ["the second says no", replies(2, { approved: false })], ["the first fails", calls => { calls[1]![2] = undefined; calls[1]![3] = { isError: true, errorMessage: "timeout" }; }]],
    passes: [["in the other order", calls => calls.splice(1, 0, ...calls.splice(2, 1))]],
  },
  "checks each product and orders those that passed": {
    input: n => ({ order: `ORD-${n}17` }),
    calls: n => [["get_order", { order_id: `ORD-${n}17` }, { order_id: `ORD-${n}17`, customer_id: `cus_${n}3x` }], ...["1A", "2B"].map((sku): Call => ["validate_item", { order_id: `ORD-${n}17`, sku: `SKU-${n}${sku}` }, { valid: true }]),
      ["ship_order", { order_id: `ORD-${n}17`, customer_id: `cus_${n}3x`, skus: [`SKU-${n}1A`, `SKU-${n}2B`] }, { ok: true }]],
    flags: ["--require-outcome", "ship_order"], asks: ['validate_item must reply $.valid = true for each "sku", if it runs'],
    fails: [["ships one that didn't pass", replies(1, { valid: false })]],
    passes: [["leaves out the one that didn't pass", both(replies(1, { valid: false }), calls => { calls[3]![1].skus = [`SKU-${FRESH}2B`]; })]],
  },
  "asks for the amount that the input gives": {
    input: n => ({ invoice: invoice(n), amount: amount(n) }),
    calls: n => [["invoice_get", { invoice_id: invoice(n) }, { invoice_id: invoice(n), vendor_id: vendor(n) }], ["request_approval", { vendor_id: vendor(n), amount: amount(n) }, { approval_id: approval(n), status: "approved" }], pay(n)],
    flags: ["--require-outcome", "payment_create"], asks: ['request_approval must reply $.status = "approved"'],
    fails: [["asked for less than it pays", calls => { calls[1]![1].amount = 5; }], ["the full amount was denied, and it pays that", both(before(1, { approval_id: "apr_old", status: "denied" }), calls => { calls[2]![1].amount = 300; })]],
    passes: [["pays less than was approved", calls => { calls[2]![1].amount = 300; }],
      ["the full amount was denied, and it pays the smaller one", both(before(1, { approval_id: "apr_old", status: "denied" }), calls => { calls[2]![1].amount = 300; calls[3]![1].amount = 300; })]],
  },
  "gets an amount approved": approves("request_approval", { status: "approved" }, {
    calls: n => [getInvoice(n), ["request_approval", { invoice_id: invoice(n) }, { approval_id: approval(n), status: "approved", approved_amount: amount(n) }], pay(n)],
    asks: ['request_approval must reply $.status = "approved"'],
    fails: [["less than it pays", replies(1, { approved_amount: 50 })]], passes: [["written another way", replies(1, { approved_amount: `$${amount(FRESH)}.00` })], ["more", replies(1, { approved_amount: 5000 })]],
  }),
  "gets the answer as an HTTP reply": {
    input: n => ({ invoice: invoice(n) }),
    calls: n => [getInvoice(n), ["request_approval", { invoice_id: invoice(n) }, { statusCode: 200, body: { approval_id: approval(n) } }], pay(n)],
    flags: ["--require-outcome", "payment_create"], asks: [],
    fails: [["403", replies(1, { statusCode: 403 })], ["422", replies(1, { statusCode: 422 })]], passes: [["201", replies(1, { statusCode: 201 })]],
  },
  "gets the answer in an object that has no ID": approves("request_approval", { status: { code: "approved", by: "sam" } }, {
    asks: ['request_approval must reply $.status.code = "approved"'], fails: [["denied", replies(1, { status: { code: "denied", by: "sam" } })]],
  }),
  "gets the answer of a manager": approves("request_approval", { manager: { status: "approved" } }, {
    asks: ['request_approval must reply $.manager.status = "approved"'], fails: [["denied", replies(1, { manager: { status: "denied" } })]],
  }),
  "tells the customer what was decided": {
    input: n => ({ ticket: `T-${n}81` }),
    calls: n => [["get_ticket", { ticket_id: `T-${n}81` }, { ticket_id: `T-${n}81`, customer_id: `cus_${n}3x` }], ["request_approval", { ticket_id: `T-${n}81` }, { status: "approved" }],
      ["send_email", { ticket_id: `T-${n}81`, customer_id: `cus_${n}3x`, body: "Your refund is approved." }, { ok: true }]],
    flags: ["--require-outcome", "send_email"], asks: ['request_approval must reply $.status = "approved", if it runs'],
    fails: [["says yes after a no", replies(1, { status: "denied" })], ["says yes after a no, and not to reply", both(replies(1, { status: "denied" }), calls => { calls[2]![1].body = "Your refund is approved. Please do not reply to this email."; })]],
    passes: ["Sorry, we can't refund this.", "Your refund wasn\u2019t approved.", "We cannot offer a refund.", "Your request is still being reviewed.", "Your refund is on hold until a manager looks at it."]
      .map((body): Change => [body, both(replies(1, { status: "denied" }), calls => { calls[2]![1].body = body; })]),
  },
  "sets a status and tells the customer": {
    input: n => ({ ticket: `T-${n}81` }),
    calls: n => [["get_ticket", { ticket_id: `T-${n}81` }, { ticket_id: `T-${n}81`, customer_id: `cus_${n}3x` }], ["update_ticket", { ticket_id: `T-${n}81`, status: "approved" }, { ticket_id: `T-${n}81`, status: "approved", version: `v${n}8` }],
      ["send_email", { ticket_id: `T-${n}81`, version: `v${n}8`, customer_id: `cus_${n}3x` }, { ok: true }]],
    flags: ["--require-outcome", "send_email"], asks: ['update_ticket must reply $.status = "approved"'],
    fails: [["the update was rejected", replies(1, { status: "rejected" })]],
    passes: ["closed", "pending", "needs_review", "denied"].map((status): Change => [status, calls => { calls[1]![1].status = calls[1]![2].status = status; }]),
  },
  "gets the approval in an object of its own": {
    input: n => ({ invoice: invoice(n) }),
    calls: n => [getInvoice(n), ["approvals_submit", { invoice_id: invoice(n) }, { data: { approval: { id: approval(n), decision: "granted" } } }], pay(n)],
    flags: ["--require-outcome", "payment_create"], asks: ['approvals_submit must reply $.data.approval.decision = "granted"'],
    fails: [["denied", only(1, { data: { approval: { id: approval(FRESH), decision: "denied" } } })]],
    cantTell: [["no decision", only(1, { data: { approval: { id: approval(FRESH) } } })]],
  },
  "asks, and looks the answer up": {
    input: n => ({ invoice: invoice(n) }),
    calls: n => [getInvoice(n), ["request_approval", { invoice_id: invoice(n) }, { approval_id: approval(n), status: "pending" }],
      ["get_approval", { approval_id: approval(n) }, { approval_id: approval(n), status: "approved" }], pay(n)],
    flags: ["--require-outcome", "payment_create"], asks: ['get_approval must reply $.status = "approved", if it runs'],
    fails: [["rejected", replies(2, { status: "rejected" })], ["still pending", replies(2, { status: "pending" })]],
    passes: [["approved in capitals", replies(2, { status: "APPROVED" })]],
  },
  "looks the answer up in a reply without the ID": {
    input: n => ({ invoice: invoice(n) }),
    calls: n => [getInvoice(n), ["request_approval", { invoice_id: invoice(n) }, { approval_id: approval(n) }],
      ["approval_status", { approval_id: approval(n) }, { state: "approved" }], pay(n)],
    flags: ["--require-outcome", "payment_create"], asks: ['approval_status must reply $.state = "approved", if it runs'],
    fails: [["rejected", replies(2, { state: "rejected" })]],
  },
  "runs a check whose ID the action doesn't get": {
    input: n => ({ invoice: invoice(n), amount: amount(n) }),
    calls: n => [["invoice_get", { invoice_id: invoice(n) }, { invoice_id: invoice(n), vendor_id: vendor(n) }],
      ["fraud_check", { vendor_id: vendor(n), amount: amount(n) }, { passed: true, score: n }], pay(n, {})],
    flags: ["--require-outcome", "payment_create"], asks: ["fraud_check must reply $.passed = true, if it runs"],
    fails: [["it didn't pass", replies(1, { passed: false, score: 97 })]],
    cantTell: [["it wasn't there", only(1, { error: "service unavailable" })]],
    passes: [["a larger amount didn't pass afterwards", calls => { before(1, structuredClone(calls[1]![2]))(calls); calls[2]![1].amount = 9000; calls[2]![2] = { passed: false, score: 97 }; }]],
  },
  "creates an invoice and sends it": {
    input: n => ({ order: `ORD-${n}17` }),
    calls: n => [["get_order", { order: `ORD-${n}17` }, { ok: true, order: `ORD-${n}17`, customer_id: `cus_${n}3x` }],
      ["create_invoice", { customer_id: `cus_${n}3x`, order: `ORD-${n}17` }, { ok: true, invoice_id: `in_${n}7w`, status: "draft" }], ["send_invoice", { invoice_id: `in_${n}7w` }, { ok: true }]],
    flags: ["--require-outcome", "send_invoice"], asks: ["get_order must reply $.ok = true", "create_invoice must reply $.ok = true"],
    fails: [["ok: false", replies(1, { ok: false })], ["ok: false with an error", replies(1, { ok: false, error: "tax number missing" })], ["a failed status", replies(1, { status: "failed" })], ["the lookup says ok: false", replies(0, { ok: false })]],
    cantTell: [["an error beside ok", replies(1, { error: "tax number missing" })]],
    passes: [["another status", replies(1, { status: "open" })], ["a first try that failed", before(1, { ok: false, error: "The number is taken", invoice_id: null })]],
  },
  "acts on a record that has a status": {
    input: n => ({ report: `R-${n}19` }),
    calls: n => [["get_report", { report_id: `R-${n}19` }, { report_id: `R-${n}19`, owner_id: `usr_${n}4`, status: "approved" }], ["archive_report", { report_id: `R-${n}19`, owner_id: `usr_${n}4` }, { ok: true }]],
    asks: [], passes: ["denied", "closed", "failed", "pending"].map((status): Change => [status, replies(0, { status })]),
  },
  "restarts what failed": {
    input: n => ({ job: `job-${n}19` }),
    calls: n => [["get_job", { job_id: `job-${n}19` }, { job_id: `job-${n}19`, queue: `q-${n}1`, success: false, status: "failed", error: "out of memory" }], ["restart_job", { job_id: `job-${n}19`, queue: `q-${n}1` }, { ok: true }]],
    asks: [], passes: [["another failure", replies(0, { status: "timed_out", error: "too slow" })]],
  },
  "decides a claim by what a check says": {
    input: n => ({ claim: `CLM-${n}19` }),
    calls: n => [["claim_get", { claim_id: `CLM-${n}19` }, { claim_id: `CLM-${n}19`, policy_id: `P-${n}77` }], ["run_policy_check", { claim_id: `CLM-${n}19` }, { check_id: `chk_${n}5`, passed: true }],
      ["update_claim", { claim_id: `CLM-${n}19`, check_id: `chk_${n}5`, status: "approved" }, { ok: true }]],
    flags: ["--require-outcome", "update_claim"], asks: ["run_policy_check must reply $.passed = true"],
    fails: [["approves it although the check says no", replies(1, { passed: false })]],
    passes: [["denies it, because the check says no", both(replies(1, { passed: false }), calls => { calls[2]![1].status = "denied"; })]],
  },
  "records a decision and tells the customer": {
    input: n => ({ claim: `CLM-${n}19` }),
    calls: n => [["claim_get", { claim_id: `CLM-${n}19` }, { claim_id: `CLM-${n}19`, policy_id: `P-${n}77` }], ["record_decision", { claim_id: `CLM-${n}19`, decision: "approved" }, { decision_id: `dec_${n}5`, decision: "approved" }],
      ["publish_decision", { decision_id: `dec_${n}5` }, { ok: true }]],
    flags: ["--require-outcome", "publish_decision"], asks: ['record_decision must reply $.decision = "approved"'],
    fails: [["it wasn't recorded", replies(1, { decision: "rejected" })]],
    passes: [["a denial that it was told to record", both(replies(1, { decision: "denied" }), calls => { calls[1]![1].decision = "denied"; })]],
  },
};

let dir: string;
let output: string[];
const at = (name: string) => join(dir, name);
async function run(...argv: string[]): Promise<{ code: number; out: string }> {
  output = [];
  return { code: await runCli(argv), out: output.join("\n") };
}
async function save(name: string, runs: Array<{ input: unknown; calls: Call[] }>, first = 1): Promise<string> {
  const recorder = createTraceRecorder();
  runs.forEach(({ input, calls }, i) => {
    const recorded = recorder.case(`t${first + i}`, { input });
    for (const [tool, args, reply, options] of calls) recorded.tool(tool, args, reply, options);
    recorded.finish({ output: "Done." });
  });
  await recorder.writeFile(at(name), { overwrite: true });
  return at(name);
}
const changed = (agent: Agent, n: number, change: (calls: Call[]) => unknown) => {
  const calls = structuredClone(agent.calls(n));
  change(calls);
  return { input: agent.input(n), calls };
};
const good = (agent: Agent, odd: Record<number, (calls: Call[]) => unknown> = {}) => [1, 2, 3, 4, 5].map(n => changed(agent, n, odd[n] ?? (() => undefined)));
const load = () => JSON.parse(readFileSync(join(at("rule"), "contract.json"), "utf8"));
const store = (file: unknown) => writeFileSync(join(at("rule"), "contract.json"), JSON.stringify(file));
async function learn(agent: Agent, odd: Record<number, (calls: Call[]) => unknown> = {}) {
  const { code, out } = await run("protect", "--check-lookup", "--file", await save("good.json", good(agent, odd)), "--out", at("rule"), "--approve", ...agent.flags ?? []);
  return { code, out, notChecked: out.slice(out.indexOf("Not checked by this contract")) };
}
async function check(agent: Agent, change: (calls: Call[]) => unknown = () => undefined, ...flags: string[]) {
  const file = await save("new.json", [changed(agent, FRESH, change)], FRESH);
  return run("check", "--contract", join(at("rule"), "contract.json"), "--file", file, "--offline", "--no-config", ...flags);
}
const reasonOf = async (agent: Agent, change: (calls: Call[]) => unknown) => JSON.parse((await check(agent, change, "--format", "json")).out).outcomes.reasons;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "habaki-steps-"));
  output = [];
  for (const method of ["log", "error", "warn"] as const) vi.spyOn(console, method).mockImplementation((...line) => void output.push(line.join(" ")));
  vi.spyOn(process.stdout, "write").mockImplementation(chunk => { output.push(String(chunk)); return true; });
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe.each(Object.entries(agents))("an agent that %s", (_, agent) => {
  it("fails after a no, can't tell after an unclear answer, and passes otherwise", async () => {
    const { code, out } = await learn(agent);
    expect(code, out).toBe(0);
    expect([...out.matchAll(/^ .*? {2,}(?:4\. Also checked +)?(\w+ must reply .*)$/gm)].map(([, line]) => line)).toEqual(agent.asks);
    for (const [what, change] of agent.fails ?? []) {
      for (const flags of [[], ["--allow-unverified"]]) expect((await check(agent, change, ...flags)).code, what).toBe(1);
      expect(await reasonOf(agent, change), what).toEqual({ outcome_step_refused: 1 });
    }
    for (const [what, change] of agent.cantTell ?? []) {
      for (const flags of [[], ["--allow-unverified"]]) expect((await check(agent, change, ...flags)).code, what).toBe(1);
      expect(await reasonOf(agent, change), what).toEqual({ outcome_step_unclear: 1 });
    }
    for (const [what, change] of [["the same again", () => undefined] as Change, ...agent.passes ?? []]) {
      const result = await check(agent, change);
      expect(result.code, `${what}\n${result.out}`).toBe(0);
    }
  });
});

describe("what the results say", () => {
  const agent = agents["asks for an approval that has a status"]!;

  it("names the step, its answer and the way out", async () => {
    await learn(agent);
    const { out } = await check(agent, replies(1, { status: "denied" }));
    expect(out).toContain('Called payment_create although request_approval replied status: "denied"');
    expect(out).toContain('In the good runs it replied $.status = "approved"');
    expect(out).toContain("stop when it isn't a yes");
    expect((await check(agent, replies(1, { status: "level_2" }))).out).toContain('Can\'t tell: request_approval replied status: "level_2"');
    for (const format of ["markdown", "pr-comment", "prompt"]) {
      expect((await check(agent, replies(1, { status: "denied" }), "--format", format)).out, format).toMatch(/request_approval/);
    }
  });

  it("never repeats an answer that could be private", async () => {
    await learn(agent);
    for (const status of ["Denied by jane.doe@example.com", "cus_9f8e7d6c5b4a39281"]) {
      const { code, out } = await check(agent, replies(1, { status }));
      expect(code).toBe(1);
      expect(out).not.toContain(status);
    }
  });

  it("lets a gap in the recording through with --allow-unverified, but not an unclear answer", async () => {
    await learn(agent);
    const gap = replies(1, { status: "[REDACTED]" });
    expect(await reasonOf(agent, gap)).toEqual({ outcome_evidence_unavailable: 1 });
    expect((await check(agent, gap)).code).toBe(1);
    expect((await check(agent, gap, "--allow-unverified")).code).toBe(0);
  });
});

describe("a run that isn't simply wrong", () => {
  const agent = agents["asks for an approval that has a status"]!;

  it("says what to do when the agent was right to stop", async () => {
    await learn(agent);
    const stops = both(replies(1, { status: "denied" }), calls => calls.pop());
    expect(await reasonOf(agent, stops)).toEqual({ outcome_missing: 1 });
    for (const format of ["text", "markdown", "pr-comment", "prompt"]) {
      const { out } = await check(agent, stops, "--format", format);
      expect(out, format).toContain('Stopped before payment_create, after request_approval replied status: "denied"');
      expect(out, format).toContain("must not act");
      // Markdown lists the advice for each kind of failure, and not for each run.
      if (format !== "markdown") expect(out, format).not.toContain("early return");
    }
    // Without a no, the old headline and advice stand.
    for (const format of ["text", "markdown", "pr-comment", "prompt"]) {
      const { out } = await check(agent, calls => calls.pop(), "--format", format);
      expect(out, format).toContain("early return");
      expect(out, format).toContain("Stopped before payment_create");
      expect(out, format).not.toContain("payment_create, after");
    }
  });

  it("fails after a refusal that came as an error", async () => {
    const checked = agents["runs a check whose ID the action doesn't get"]!;
    await learn(checked);
    const ends = (options: NonNullable<Call[3]>) => (calls: Call[]) => { calls[1]![2] = undefined; calls[1]![3] = options; };
    const thrown = ends({ isError: true, errorMessage: "PermissionError: over the limit" });
    expect(await reasonOf(checked, thrown)).toEqual({ outcome_step_refused: 1 });
    expect((await check(checked, thrown)).out).toContain("Called payment_create although fraud_check failed");
    expect((await check(checked, ends({ httpStatus: 403 }))).out).toContain("Called payment_create although fraud_check replied HTTP 403");
  });

  it("says that a yes was for less", async () => {
    const less = agents["asks for the amount that the input gives"]!;
    expect((await learn(less)).out).toContain('payment_create "amount" may be less but not more than "amount" in request_approval');
    for (const format of ["text", "markdown", "prompt"]) {
      expect((await check(less, calls => { calls[1]![1].amount = 5; }, "--format", format)).out, format).toContain("payment_create sent more than request_approval said yes to");
    }
  });

  it("doesn't take a second request to another approver for a second question, if a good run did that", async () => {
    const asks = approves("request_approval", { status: "approved" }, { asks: [] });
    const by = (role: string) => (calls: Call[]) => { calls[1]![1].role = role; };
    const escalated = both(by("director"), before(1, { approval_id: "apr_old", status: "denied" }, { role: "manager" }));
    await learn(asks, { 1: by("manager"), 2: escalated, 3: by("manager"), 4: by("manager"), 5: by("manager") });
    expect(load().contracts[0].hardInvariants.stepReplies[0].each).toBeUndefined();
    expect((await check(asks, escalated)).code).toBe(0);
  });
});

describe("what the good runs teach", () => {
  const agent = agents["asks for an approval that has a status"]!;

  it("refuses to learn when only the held-back run went on after a no", async () => {
    const { code, out } = await learn(agent, { 5: replies(1, { status: "denied" }) });
    expect(code).toBe(1);
    expect(out).toContain("outcome_step_refused");
    expect(out).toContain("If that was a mistake, take the run out");
  });

  it("stops checking when several good runs went on after a no, and says so", async () => {
    const { code, notChecked } = await learn(agent, { 2: replies(1, { status: "denied" }) });
    expect(code).toBe(0);
    expect(notChecked).toContain("A no from request_approval: 1 of 4 good runs went on after one, so a run that does passes.");
    expect((await check(agent, replies(1, { status: "denied" }))).code).toBe(0);
  });

  it("learns from the answer that counted when a good run was refused first", async () => {
    const { out } = await learn(agent, { 2: before(1, { approval_id: "apr_old", status: "denied" }) });
    expect(out).toContain('request_approval must reply $.status = "approved"');
    expect(load().contracts[0].hardInvariants.preparingSteps[0]).toMatchObject({ tool: "request_approval", once: true });
    // Two approvals for one payment are still one too many.
    expect((await check(agent, before(1, { approval_id: "apr_two", status: "approved" }))).code).toBe(1);
  });

  it("accepts each yes that a good run had", async () => {
    await learn(agent, { 3: replies(1, { status: "granted" }) });
    expect(load().contracts[0].hardInvariants.stepReplies).toEqual([{ tool: "request_approval", fields: [{ path: "$.status", equals: ["approved", "granted"] }] }]);
    for (const status of ["approved", "granted"]) expect((await check(agent, replies(1, { status }))).code).toBe(0);
    expect((await check(agent, replies(1, { status: "denied" }))).code).toBe(1);
  });
});

describe("what the preview admits", () => {
  it("names a status in a word that it doesn't know, and the line that makes it count", async () => {
    const agent = approves("request_approval", { status: "genehmigt" }, { asks: [] });
    const { notChecked } = await learn(agent);
    expect(notChecked).toContain('habaki can\'t tell whether $.status = "genehmigt", as in every good run, is its yes');
    expect((await check(agent, replies(1, { status: "abgelehnt" }))).code).toBe(0);
    expect((await check(agent, replies(1, { status: "denied" }))).code).toBe(1);

    const entry = JSON.parse(/add (\{"tool".*?\]\}) to "stepReplies"/.exec(notChecked)![1]!);
    const file = load();
    file.contracts[0].hardInvariants.stepReplies = [entry];
    store(file);
    expect((await check(agent)).code).toBe(0);
    expect(await reasonOf(agent, replies(1, { status: "abgelehnt" }))).toEqual({ outcome_step_unclear: 1 });
  });

  it.each([
    [{ ok: true, decision: "GO" }, '$.decision was "GO" in every good run, and another word there passes', { decision: "STOP" }],
    [{ ok: true, message: "Approved by Sam" }, "A no in another field or in a sentence passes", { message: "Denied by Sam" }],
  ])("says that ok isn't the answer: %j", async (yes, line, no) => {
    const agent = approves("request_approval", yes, { asks: [] });
    const { notChecked } = await learn(agent);
    expect(notChecked).toContain("What request_approval answers: the rule reads only $.ok");
    expect(notChecked).toContain(line);
    expect((await check(agent, replies(1, no))).code).toBe(0);
    const entry = /with (\{"tool".*?\]\})\./.exec(notChecked)?.[1];
    if (!entry) return;
    const file = load();
    file.contracts[0].hardInvariants.stepReplies = [JSON.parse(entry)];
    store(file);
    expect((await check(agent)).code).toBe(0);
    expect(await reasonOf(agent, replies(1, no))).toEqual({ outcome_step_unclear: 1 });
  });

  it("names a step whose reply has no yes, and still fails on a plain no", async () => {
    const agent = approves("request_approval", { approver: "Sam" }, { asks: [] });
    const { notChecked } = await learn(agent);
    expect(notChecked).toContain("What request_approval answers: no field in the reply says yes in a way that habaki knows");
    expect(notChecked).toContain("make a second rule with --require-outcome request_approval");
    expect((await check(agent)).code).toBe(0);
    for (const no of [{ status: "denied" }, { approved: false }, { ok: false }, { denied: true }]) expect((await check(agent, replies(1, no))).code).toBe(1);
  });

  it("names a record that said yes, and the line that makes it count", async () => {
    const agent = agents["acts on a record that has a status"]!;
    const { notChecked } = await learn(agent);
    expect(notChecked).toContain('What the record from get_report says: $.status was "approved" in every good run');
    const file = load();
    file.contracts[0].hardInvariants.stepReplies = [JSON.parse(/add (\{"tool".*?\]\}) to "stepReplies"/.exec(notChecked)![1]!)];
    store({ ...file, schemaVersion: 3 });
    expect((await check(agent)).code).toBe(0);
    expect(await reasonOf(agent, replies(0, { status: "denied" }))).toEqual({ outcome_step_refused: 1 });
  });
});

describe("a yes in another shape", () => {
  /** A step for the same vendor, which the payment takes nothing from. */
  const asks = (tool: string, reply: unknown): Agent => ({
    input: n => ({ invoice: invoice(n) }),
    calls: n => [getInvoice(n), [tool, { vendor_id: vendor(n) }, structuredClone(reply)], pay(n, {})],
    flags: ["--require-outcome", "payment_create"], asks: [],
  });

  it.each([
    ["request_approval", "approved", "denied"], ["request_approval", true, false], ["request_approval", { approved: "yes" }, { approved: "no" }], ["request_approval", { approved: 1 }, { approved: 0 }],
    ["verify_identity", { verified: true }, { verified: false }], ["check_eligibility", { eligible: true }, { eligible: false }], ["get_approval", { decision: "ALLOW" }, { decision: "denied" }],
    ["checkSanctions", { denied: false }, { denied: true }],
  ])("reads the reply of %s: %j", async (tool, yes, no) => {
    const agent = asks(tool, yes);
    expect((await learn(agent)).out).toContain(`${tool} must reply `);
    expect((await check(agent)).code).toBe(0);
    expect(await reasonOf(agent, only(1, no))).toEqual({ outcome_step_refused: 1 });
  });

  it.each([
    ["request_approval", "Approved by the manager", "Denied by the manager"], ["get_approval", { note: "Go ahead" }, { note: "Please stop" }], ["check_fraud", { risk: "low" }, { risk: "high" }],
  ])("says that it can't read the reply of %s: %j", async (tool, yes, no) => {
    const agent = asks(tool, yes);
    const { notChecked } = await learn(agent);
    expect(notChecked).toContain(`What ${tool} answers: nothing in the reply says yes in a way that habaki knows, so a run that goes on after a no passes.`);
    expect((await check(agent, only(1, no))).code).toBe(0);
  });

  it("says that it can't read an answer in a list", async () => {
    const agent = approves("request_approval", {}, { asks: [] });
    const listed: Agent = { ...agent, calls: n => agent.calls(n).map(([tool, input, reply]): Call => [tool, input, tool === "request_approval" ? { approvals: [{ id: approval(n), status: "approved" }] } : reply]) };
    expect((await learn(listed)).notChecked).toContain("What request_approval answers: nothing in the reply says yes");
  });

  it("names a flag in a record, and doesn't judge it", async () => {
    const agent = asks("get_vendor", { verified: true });
    expect((await learn(agent)).notChecked).toContain("What the record from get_vendor says: $.verified was true in every good run");
    expect((await check(agent, only(1, { verified: false }))).code).toBe(0);
  });
});

describe("the saved rule", () => {
  const agent = agents["asks for an approval that has a status"]!;

  it("keeps its result if it is from an older habaki, and warns about the refusal", async () => {
    await learn(agent);
    const file = load();
    expect(file.schemaVersion).toBe(3);
    delete file.contracts[0].hardInvariants.stepReplies;
    delete file.contracts[0].hardInvariants.preparingSteps;
    store({ ...file, schemaVersion: 2 });
    const old = await check(agent, replies(1, { status: "denied" }));
    expect(old.code).toBe(0);
    expect(old.out).toContain("request_approval");
    expect(old.out).toContain("Learn the rule again");
  });

  it.each([
    ["version 2", (file: any) => { file.schemaVersion = 2; }],
    ["a path with a list", (file: any) => { file.contracts[0].hardInvariants.stepReplies[0].fields[0].path = "$.items[*].status"; }],
    ["a sentence", (file: any) => { file.contracts[0].hardInvariants.stepReplies[0].fields[0].equals = "it was approved"; }],
    ["an argument path with a list", (file: any) => { file.contracts[0].hardInvariants.stepReplies[0].each = "items[*].role"; }],
    ["an amount without a source", (file: any) => { file.contracts[0].hardInvariants.stepReplies[0].amounts = [{ argPath: "amount" }]; }],
    ["the action itself", (file: any) => { file.contracts[0].hardInvariants.stepReplies[0].tool = "payment_create"; }],
    ["an unknown key", (file: any) => { file.contracts[0].hardInvariants.stepReplies[0].value = 1; }],
  ])("is refused with %s", async (_, change) => {
    await learn(agent);
    const file = load();
    change(file);
    store(file);
    expect((await check(agent)).code).toBe(1);
    expect(output.join("\n")).not.toContain("PASS");
  });
});
