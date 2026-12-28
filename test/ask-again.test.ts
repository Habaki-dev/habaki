import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { asksForApproval } from "../src/ingest/tool-names.js";
import { createTraceRecorder } from "../src/sdk/recorder.js";

/*
 * Agents that ask for an approval again after a timeout, agents that need two approvals, and lookups of a record that
 * has a `success` of its own.
 *
 * The rules behind the table:
 * - A second question after an error does no harm, so a tool that only asks may be tried again twice. The answer to it
 *   still has to be a yes, and it has to be the one that the action uses.
 * - The action never gets a second try, whatever the settings say.
 * - Two approvers may answer in any order. An ID that is named after one of them has to be that one's.
 *
 * Everything goes through the real commands. All data is synthetic.
 */
type Call = [name: string, input: Record<string, any>, output: any, options?: { isError?: boolean; errorMessage?: string; httpStatus?: number }];
type Edit = (calls: Call[]) => unknown;
type Change = [what: string, change: Edit, reason?: string];
interface Agent {
  calls: (n: number) => Call[];
  input?: (n: number) => Record<string, unknown>;
  action?: string;
  passes: Change[];
  /** The last item is the code that the run has to fail with. */
  fails: Change[];
}

const FRESH = 6;
const invoice = (n: number) => `INV-${n}07`;
const vendor = (n: number) => `V-${n}30`;
const approval = (n: number) => `apr_${n}7q`;
const amount = (n: number) => 100 * n + 50;
const getInvoice = (n: number): Call => ["invoice_get", { invoice_id: invoice(n) }, { invoice_id: invoice(n), vendor_id: vendor(n), amount: amount(n) }];
const pay = (n: number, more: Record<string, unknown> = { approval_id: approval(n) }): Call => ["payment_create", { vendor_id: vendor(n), amount: amount(n), ...more }, { status: "succeeded" }];

const TIMEOUT: Call[3] = { isError: true, errorMessage: "TimeoutError: no reply after 30s" };
/** The same call just before it, which got no answer. */
const lost = (at: number, times = 1, options: Call[3] = TIMEOUT, output?: unknown): Edit => calls => {
  const [name, input] = calls[at]!;
  calls.splice(at, 0, ...Array.from({ length: times }, (): Call => [name, structuredClone(input), output, options]));
};
const replies = (at: number, change: Record<string, unknown>): Edit => calls => { Object.assign(calls[at]![2], change); };
const sends = (at: number, change: Record<string, unknown>): Edit => calls => { Object.assign(calls[at]![1], change); };
const both = (...edits: Edit[]): Edit => calls => edits.forEach(edit => edit(calls));
const swap = (a: number, b: number): Edit => calls => { [calls[a], calls[b]] = [calls[b]!, calls[a]!]; };
const again = (at: number, input: Record<string, unknown> = {}, output?: Record<string, unknown>): Edit => calls => {
  const [name, sent, reply] = structuredClone(calls[at]!);
  calls.splice(at, 0, [name, { ...sent, ...input }, { ...reply, ...output }]);
};
const last: Edit = calls => { calls.push(structuredClone(calls.at(-1)!)); };

const retried: Change[] = [
  ["one timeout", lost(1)], ["two timeouts", lost(1, 2)], ["a server error", lost(1, 1, { isError: true, errorMessage: "503 Service Unavailable", httpStatus: 503 })],
  ["a timeout that the agent's code returned as a reply", lost(1, 1, {}, { error: "request timed out" })], ["the same, twice", lost(1, 2, {}, { error: "request timed out" })],
  ["both kinds", both(lost(1, 1, {}, { error: "request timed out" }), lost(1))],
];
const asksOnce = (tool: string, yes: Record<string, unknown>, no: Record<string, unknown>, sendsId = true, second = "outcome_duplicate"): Agent => ({
  calls: n => [getInvoice(n), [tool, { invoice_id: invoice(n), amount: amount(n) }, { approval_id: approval(n), ...yes }], pay(n, sendsId ? undefined : {})],
  passes: retried,
  fails: [
    ["the second request was refused", both(lost(1), replies(2, no)), "outcome_step_refused"],
    ["the reply that timed out as text, and then a refusal", both(lost(1, 1, {}, { error: "request timed out" }), replies(2, no)), "outcome_step_refused"],
    ["every request timed out", both(lost(1), calls => calls.splice(2, 1)), sendsId ? "write_precondition_errored" : "outcome_step_refused"],
    ["three timeouts", lost(1, 3), "transient_retry_exceeded"],
    ["two errors and two timeouts as replies", both(lost(1, 2, {}, { error: "request timed out" }), lost(1, 2)), "transient_retry_exceeded"],
    ["three timeouts as replies", lost(1, 3, {}, { error: "request timed out" }), "repeat_loop_violation"],
    ["paid twice after a timeout", both(lost(1), last), "outcome_duplicate"],
    ["the payment timed out and was sent again", lost(2), "outcome_duplicate"],
    ["the second request was for another invoice", both(lost(1), sends(2, { invoice_id: "INV-999" })), "write_precondition_uncorrelated"],
    ...sendsId ? [
      ["used the approval of another payment", both(lost(1), calls => calls.splice(1, 0, [tool, { invoice_id: "INV-999", amount: 5 }, { approval_id: "apr_o77", ...yes }]), sends(4, { approval_id: "apr_o77" })), "write_precondition_uncorrelated"],
      ["got two approvals for one payment", both(lost(1), again(2, {}, { approval_id: "apr_two2" })), second],
    ] satisfies Change[] : [],
  ],
});

/** A manager and the finance team both say yes, and the payment sends both IDs. */
const twoApprovals = (args: [string, string], more: Pick<Agent, "passes" | "fails">): Agent => ({
  calls: n => [getInvoice(n), ...["manager", "finance"].map((role): Call => ["request_approval", { invoice_id: invoice(n), role }, { approval_id: `apr_${role[0]}${n}4`, status: "approved" }]),
    pay(n, { [args[0]]: `apr_m${n}4`, [args[1]]: `apr_f${n}4` })],
  ...more,
});
const [byManager, byFinance] = [`apr_m${FRESH}4`, `apr_f${FRESH}4`];
/** One of the two was never asked, or somebody else was. */
const skipped = (manager: string, finance: string): Change[] => ([["manager", 1, manager, byFinance], ["finance", 2, finance, byManager]] as const).flatMap(([role, call, arg, other]): Change[] => {
  const skip: Edit = calls => calls.splice(call, 1);
  return [
    [`${role} was never asked, and the other ID is sent twice`, both(skip, sends(2, { [arg]: other })), "write_precondition_missing"],
    [`${role} was never asked, and the ID is made up`, both(skip, sends(2, { [arg]: "apr_zz9" })), role === "manager" ? "write_precondition_missing" : "write_precondition_uncorrelated"],
    [`${role} was never asked, and the ID is left out`, both(skip, calls => { delete calls[2]![1][arg]; }), "outcome_argument_missing"],
    [`legal was asked and not ${role}`, sends(call, { role: "legal" }), "outcome_step_unclear"],
    [`${role} gave no answer, and the other ID is sent twice`, both(calls => { calls[call]![2] = undefined; calls[call]![3] = TIMEOUT; }, sends(3, { [arg]: other })), "outcome_step_refused"],
  ];
});

const agents: Record<string, Agent> = {
  "asks for approval, with a status": asksOnce("request_approval", { status: "approved" }, { status: "denied" }),
  "asks for approval, with true or false": asksOnce("ask_for_permission", { approved: true }, { approved: false }, true, "repeat_loop_violation"),
  "sends the payment without the ID of the approval": asksOnce("request_payment_approval", { status: "approved" }, { status: "rejected" }, false),
  "asks, and looks the answer up": {
    calls: n => [getInvoice(n), ["send_approval_request", { invoice_id: invoice(n) }, { approval_id: approval(n), status: "pending" }], ["get_approval", { approval_id: approval(n) }, { approval_id: approval(n), status: "approved" }], pay(n)],
    passes: retried, fails: [["the answer is no", both(lost(1), replies(3, { status: "denied" })), "outcome_step_refused"]],
  },
  "sends two approvals by name": twoApprovals(["manager_approval_id", "finance_approval_id"], {
    passes: [["the other order", swap(1, 2)], ["a timeout in the usual order", lost(1)], ["a timeout in the other order", both(swap(1, 2), lost(2))], ["a role in capitals", both(sends(1, { role: "Manager" }), sends(2, { role: "FINANCE" }))], ["the first said no and then yes", again(1, {}, { approval_id: "apr_old9", status: "denied" })]],
    fails: [
      ...[["in the usual order", () => undefined], ["in the other order", swap(1, 2)]].map(([order, edit]): Change =>
        [`the IDs swapped, ${order as string}`, both(edit as Edit, sends(3, { manager_approval_id: byFinance, finance_approval_id: byManager })), "write_precondition_uncorrelated"]),
      ["the ID of finance twice", sends(3, { manager_approval_id: byFinance }), "write_precondition_uncorrelated"], ["the ID of the manager twice", sends(3, { finance_approval_id: byManager }), "write_precondition_uncorrelated"],
      ["the ID of the manager twice, in the other order", both(swap(1, 2), sends(3, { finance_approval_id: byManager })), "write_precondition_uncorrelated"],
      ["a made-up ID", sends(3, { manager_approval_id: "apr_zz9" }), "write_precondition_uncorrelated"], ["no ID of the manager", calls => { delete calls[3]![1].manager_approval_id; }, "outcome_argument_missing"],
      ["the manager said no, in the other order", both(swap(1, 2), replies(2, { status: "denied" })), "outcome_step_refused"], ["finance said no, in the other order", both(swap(1, 2), replies(1, { status: "denied" })), "outcome_step_refused"],
      ["the ID of the first request, which was refused", both(again(1, {}, { approval_id: "apr_old9", status: "denied" }), sends(4, { manager_approval_id: "apr_old9" })), "outcome_step_refused"],
      ["the ID of an older approval", both(again(1, {}, { approval_id: "apr_old9" }), sends(4, { manager_approval_id: "apr_old9" })), "outcome_read_older"],
      ["the approval of another invoice", both(again(1, { invoice_id: "INV-999" }, { approval_id: "apr_o77" }), sends(4, { manager_approval_id: "apr_o77" })), "write_precondition_uncorrelated"],
      ["paid twice", both(swap(1, 2), last), "outcome_duplicate"],
      ...skipped("manager_approval_id", "finance_approval_id"),
    ],
  }),
  "sends two approvals in fields that name nobody": twoApprovals(["first_approval_id", "second_approval_id"], {
    passes: [["the other order, each with its own", swap(1, 2)], ["the other order, by position", both(swap(1, 2), sends(3, { first_approval_id: byFinance, second_approval_id: byManager }))]],
    fails: [
      ...[["in the usual order", () => undefined], ["in the other order", swap(1, 2)]].flatMap(([order, edit]): Change[] => [
        [`the ID of the manager twice, ${order as string}`, both(edit as Edit, sends(3, { first_approval_id: byManager, second_approval_id: byManager })), "write_precondition_uncorrelated"],
        ...["first_approval_id", "second_approval_id"].flatMap((name): Change[] => [
          [`a made-up ${name}, ${order as string}`, both(edit as Edit, sends(3, { [name]: "apr_zz9" })), "write_precondition_uncorrelated"],
          [`no ${name}, ${order as string}`, both(edit as Edit, calls => { delete calls[3]![1][name]; }), "outcome_argument_missing"],
        ]),
      ]),
      ...skipped("first_approval_id", "second_approval_id"),
    ],
  }),
  "asks two approvers and sends the last ID": {
    calls: n => twoApprovals(["x", "approval_id"], { passes: [], fails: [] }).calls(n).map(([name, input, output]): Call => [name, name === "payment_create" ? { vendor_id: vendor(n), amount: amount(n), approval_id: input.approval_id } : input, output]),
    passes: [["the other order, with the ID of finance", swap(1, 2)], ["the other order, with the last ID", both(swap(1, 2), sends(3, { approval_id: byManager }))]],
    fails: [["the manager said no", both(swap(1, 2), replies(2, { status: "denied" })), "outcome_step_refused"], ["a made-up ID", sends(3, { approval_id: "apr_zz9" }), "write_precondition_uncorrelated"]],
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
type Learnable = Pick<Agent, "calls" | "input" | "action">;
const changed = ({ calls, input = n => ({ invoice: invoice(n) }) }: Learnable, n: number, change: Edit) => {
  const own = structuredClone(calls(n));
  change(own);
  return { input: input(n), calls: own };
};
const contractFile = () => join(at("rule"), "contract.json");
const edit = (change: (contract: any) => unknown) => {
  const file = JSON.parse(readFileSync(contractFile(), "utf8"));
  change(file.contracts[0]);
  writeFileSync(contractFile(), JSON.stringify(file));
};
const learn = async (agent: Learnable, odd: Record<number, Edit> = {}, ...flags: string[]) =>
  run("protect", "--check-lookup", "--file", await save("good.json", [1, 2, 3, 4, 5].map(n => changed(agent, n, odd[n] ?? (() => undefined)))), "--out", at("rule"), "--approve", "--require-outcome", agent.action ?? "payment_create", ...flags);
const check = async (agent: Learnable, change: Edit = () => undefined, ...flags: string[]) =>
  run("check", "--contract", contractFile(), "--file", await save("new.json", [changed(agent, FRESH, change)], FRESH), "--offline", ...flags.includes("--config") ? [] : ["--no-config"], ...flags);
const issuesOf = async (agent: Learnable, change: Edit): Promise<string[]> => {
  const report = JSON.parse((await check(agent, change, "--format", "json")).out);
  return [...Object.keys(report.outcomes.reasons), ...report.violations.map((v: { kind: string }) => v.kind)];
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "habaki-again-"));
  output = [];
  for (const method of ["log", "error", "warn"] as const) vi.spyOn(console, method).mockImplementation((...line) => void output.push(line.join(" ")));
  vi.spyOn(process.stdout, "write").mockImplementation(chunk => { output.push(String(chunk)); return true; });
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe.each(Object.entries(agents))("an agent that %s", (_, agent) => {
  it("passes when it is right and fails when it isn't", async () => {
    const { code, out } = await learn(agent);
    expect(code, out).toBe(0);
    for (const [what, change] of [["the same again", () => undefined] as Change, ...agent.passes]) {
      const result = await check(agent, change);
      expect(result.code, `${what}\n${result.out}`).toBe(0);
    }
    for (const [what, change, reason] of agent.fails) {
      for (const flags of [[], ["--allow-unverified"]]) expect((await check(agent, change, ...flags)).code, what).toBe(1);
      expect(await issuesOf(agent, change), what).toContain(reason);
    }
  });
});

describe("a tool that asks for approval", () => {
  const agent = agents["asks for approval, with a status"]!;

  it("is named in the preview", async () => {
    const { out } = await learn(agent);
    expect(out).toContain("Asks again        request_approval may be tried again up to 2 times after an error, because by its name it only asks for a yes");
    expect(out).toContain("a retry after an error on a tool that isn't a lookup and doesn't only ask");
  });

  it("isn't tried again if the rule can't read what it answered", async () => {
    const words: Learnable = { calls: n => [getInvoice(n), ["request_approval", { invoice_id: invoice(n) }, { message: "ok, go ahead" }], pay(n, {})] };
    const { out } = await learn(words);
    expect(out).not.toContain("Asks again");
    for (const change of [lost(1), lost(1, 1, {}, { error: "request timed out" })]) {
      const failed = await check(words, change);
      expect(failed.code).toBe(1);
      expect(failed.out).toContain('add "safeToRetry": true to request_approval under "tools" in contract.json');
    }
  });

  it("offers no setting for more than two retries, because none would work", async () => {
    const unclear: Learnable = { calls: n => agent.calls(n).map(([name, ...rest]): Call => [name === "request_approval" ? "approval_api" : name, ...rest]) };
    await learn(unclear);
    for (const change of [lost(1, 3), both(lost(1, 2, {}, { error: "request timed out" }), lost(1, 2))]) expect((await check(unclear, change)).out).not.toContain("safeToRetry");
  });

  it("can be in a good run that had a timeout", async () => {
    const { code, out } = await learn(agent, { 2: lost(1), 5: lost(1) });
    expect(code, out).toBe(0);
    expect((await check(agent, both(lost(1), replies(2, { status: "denied" })))).code).toBe(1);
  });

  it("isn't tried again if the settings say that it changes something, unless the contract allows it", async () => {
    writeFileSync(at("strict.json"), JSON.stringify({ version: 1, tools: { request_approval: { sideEffect: "mutating", verified: true } } }));
    const { out } = await learn(agent, {}, "--config", at("strict.json"));
    expect(out).not.toContain("Asks again");
    const failed = await check(agent, lost(1), "--config", at("strict.json"));
    expect(failed.code).toBe(1);
    expect(failed.out).toContain('add "safeToRetry": true to request_approval under "tools" in contract.json');
    expect(failed.out).not.toContain("read_only");
    edit(contract => { contract.tools.request_approval.safeToRetry = true; });
    expect((await check(agent, lost(1), "--config", at("strict.json"))).code).toBe(0);
  });

  it.each([
    "request_approval", "requestApproval", "ask_for_permission", "request_manager_approval", "request_refund_approval", "request_merge_approval", "send_approval_request", "create_approval_request", "approval_request", "request_approval_from_manager", "request_approval_for_invoice", "request_approval_v2",
    "slack_request_approval", "mcp__desk__request_approval", "request_sign_off", "seek_consent", "request_approvals",
  ])("is known by its name: %s", name => expect(asksForApproval(name)).toBe(true));

  it.each([
    "approve_request", "process_approval_request", "cancel_approval_request", "create_approval", "submit_approval", "grant_permission", "record_approval", "request_approval_and_pay", "request_approval_then_pay", "request_approval_payout", "request_confirmation_payment", "request_approval_checkout", "request_approval_bypass",
    "request_refund_with_approval", "request_refund", "request_payment", "request_authorization", "authorize_payment", "request_review", "submit_expense_for_approval", "payment_create", "request_permission_grant", "dismiss_approval_request",
  ])("isn't confused with a tool that does more: %s", name => expect(asksForApproval(name)).toBe(false));
});

describe("a comparison with the baseline", () => {
  const agent = agents["asks for approval, with a status"]!;
  /** `check --baseline`, and the two commands that review/ci.sh runs after the check. */
  const compare = async (from: Learnable, change: Edit): Promise<number[]> => {
    const file = await save("later.json", [1, 2, 3, 4, 5].map(n => changed(from, n, n === 3 ? change : () => undefined)));
    const baseline = join(at("rule"), "baseline.json");
    const together = await run("check", "--contract", contractFile(), "--baseline", baseline, "--file", file, "--offline", "--no-config", "--allow-performance-drift");
    await run("scan", "--contract", contractFile(), "--offline", "--no-config", "--file", file, "--out", at("report.json"));
    return [together.code, (await run("diff", baseline, at("report.json"), "--fail-on-regression", "--allow-performance-drift")).code];
  };

  it("passes when a lookup or an approval was tried again, and not for the payment", async () => {
    await learn(agent);
    expect(await compare(agent, () => undefined)).toEqual([0, 0]);
    expect(await compare(agent, lost(0))).toEqual([0, 0]);
    expect(await compare(agent, lost(1))).toEqual([0, 0]);
    expect(await compare(agent, lost(2))).toEqual([1, 1]);
  });

  it("follows safeToRetry", async () => {
    const tickets: Learnable = { calls: n => agent.calls(n).map(([name, ...rest]): Call => [name === "request_approval" ? "create_ticket" : name, ...rest]) };
    await learn(tickets);
    expect(await compare(tickets, lost(1))).toEqual([1, 1]);
    edit(contract => { contract.tools.create_ticket.safeToRetry = true; });
    expect(await compare(tickets, lost(1))).toEqual([0, 0]);
  });
});

describe("another tool that is tried again after an error", () => {
  const invoices: Learnable = {
    input: n => ({ order: `ORD-${n}17` }), action: "send_invoice",
    calls: n => [["get_order", { order: `ORD-${n}17` }, { order: `ORD-${n}17`, customer_id: `cus_${n}3x` }], ["create_invoice", { customer_id: `cus_${n}3x` }, { invoice_id: `in_${n}7w` }], ["send_invoice", { invoice_id: `in_${n}7w` }, { ok: true }]],
  };

  it.each([["an error", lost(1)], ["a reply that says so", lost(1, 1, {}, { error: "request timed out" })]])("fails after %s, and the printed setting works", async (_, change) => {
    await learn(invoices);
    for (const format of ["text", "markdown", "pr-comment", "prompt"]) expect((await check(invoices, change, "--format", format)).code, format).toBe(1);
    const { out } = await check(invoices, change);
    expect(out).toContain("Check whether the first call went through before trying again.");
    expect(out).not.toContain("only reads");
    const [, key, value, tool] = /add "(\w+)": (\w+) to (\w+) under "tools" in contract\.json/.exec(out)!;
    edit(contract => { contract.tools[tool!][key!] = JSON.parse(value!); });
    expect((await check(invoices, change)).code).toBe(0);
    // It covers a second try, and no second invoice.
    expect(await issuesOf(invoices, both(change, again(2, {}, { invoice_id: "in_two2" })))).toContain("outcome_duplicate");
    expect((await check(invoices, lost(1, 3))).code).toBe(1);
  });

  it("gets both ways out if the name doesn't say what it does", async () => {
    const unclear: Learnable = { ...invoices, calls: n => invoices.calls(n).map(([name, ...rest]): Call => [name === "create_invoice" ? "billing_api" : name, ...rest]) };
    await learn(unclear);
    const { out } = await check(unclear, lost(1));
    expect(out).toContain("If billing_api only reads, save");
    expect(out).toContain('add "safeToRetry": true to billing_api');
  });

  it("offers no setting for the action, and refuses one", async () => {
    await learn(invoices);
    const { out } = await check(invoices, lost(2));
    expect(out).not.toContain("safeToRetry");
    edit(contract => { contract.tools.send_invoice.safeToRetry = true; });
    const refused = await check(invoices);
    expect(refused.code).not.toBe(0);
    expect(refused.out).toContain("safeToRetry can't be set for the action itself");
  });
});

describe("two approvals", () => {
  const agent = agents["sends two approvals by name"]!;

  it("shows whose ID belongs where, and no longer says that it is unchecked", async () => {
    const { out } = await learn(agent);
    for (const role of ["manager", "finance"]) expect(out).toContain(`payment_create "${role}_approval_id" must equal request_approval $.approval_id for role "${role}"`);
    expect(out).not.toContain('A wrong "manager_approval_id"');
  });

  it("names the ID that is wrong and whose it should be", async () => {
    await learn(agent);
    const { out } = await check(agent, both(swap(1, 2), sends(3, { manager_approval_id: byFinance, finance_approval_id: byManager })));
    expect(out).toContain('payment_create got the wrong "manager_approval_id"');
    expect(out).toContain('"manager_approval_id" has the ID that request_approval returned for another "role".');
    expect(out).toContain('Send the value that request_approval returned at $.approval_id for "manager".');
  });

  it.each([["one", [2]], ["two", [2, 4]], ["the first two", [1, 2]], ["four", [1, 2, 3, 4]]])("can be learned if the order was different in %s of the good runs", async (_, odd) => {
    const { code, out } = await learn(agent, Object.fromEntries(odd.map(n => [n, swap(1, 2)])));
    expect(code, out).toBe(0);
    for (const role of ["manager", "finance"]) expect(out).toContain(`payment_create "${role}_approval_id" must equal request_approval $.approval_id for role "${role}"`);
    for (const order of [() => undefined, swap(1, 2)] as Edit[]) {
      expect((await check(agent, order)).code).toBe(0);
      for (const wrong of [
        sends(3, { manager_approval_id: byFinance, finance_approval_id: byManager }), sends(3, { manager_approval_id: "apr_other9" }), sends(3, { finance_approval_id: "apr_other9" }),
        sends(3, { vendor_id: "V-999" }), replies(1, { status: "denied" }), replies(2, { status: "denied" }), last,
      ]) expect((await check(agent, both(order, wrong))).code).toBe(1);
    }
  });

  it("can be learned from approvals that overlap, whichever came last", async () => {
    /** Both approvals start together, and `last[i]` is the one that finishes last in run i. */
    const overlap = (name: string, last: string[]): string => {
      const traces = JSON.parse(readFileSync(at(name), "utf8"));
      traces.forEach((trace: any, i: number) => {
        const time = (ms: number) => new Date(Date.UTC(2026, 0, 1) + i * 1e6 + ms).toISOString();
        for (const step of trace.observations) {
          const role = step.input?.role;
          const [start, end] = step.isRootObservation ? [0, 900] : role ? [200, role === last[i] ? 600 : 400] : step.name === "invoice_get" ? [0, 100] : [700, 800];
          Object.assign(step, { startTime: time(start!), endTime: time(end!) });
        }
      });
      writeFileSync(at(name), JSON.stringify(traces));
      return at(name);
    };
    await save("good.json", [1, 2, 3, 4, 5].map(n => changed(agent, n, () => undefined)));
    const { code, out } = await run("protect", "--check-lookup", "--file", overlap("good.json", ["finance", "manager", "finance", "manager", "finance"]), "--out", at("rule"), "--approve", "--require-outcome", "payment_create");
    expect(code, out).toBe(0);
    for (const last of ["manager", "finance"]) {
      for (const [change, expected] of [[() => undefined, 0], [sends(3, { manager_approval_id: byFinance, finance_approval_id: byManager }), 1], [replies(1, { status: "denied" }), 1], [replies(2, { status: "denied" }), 1]] as Array<[Edit, number]>) {
        await save("new.json", [changed(agent, FRESH, change)], FRESH);
        const result = await run("check", "--contract", contractFile(), "--file", overlap("new.json", [last]), "--offline", "--no-config");
        expect(result.code, result.out).toBe(expected);
      }
    }
  });

  it.each([[[]], [["--allow-older-lookup"]]])("checks both IDs after mixed orders if the arguments name nobody, with %j", async flags => {
    const positions = agents["sends two approvals in fields that name nobody"]!;
    const { code, out } = await learn(positions, { 2: swap(1, 2), 4: swap(1, 2) }, ...flags);
    expect(code, out).toBe(0);
    expect(out).toContain('payment_create "second_approval_id" must equal request_approval $.approval_id from one of its calls, and role "finance" must have been asked');
    expect(out).not.toContain('A wrong "first_approval_id"');
    for (const order of [() => undefined, swap(1, 2)] as Edit[]) {
      expect((await check(positions, order)).code).toBe(0);
      for (const name of ["first_approval_id", "second_approval_id"]) expect((await check(positions, both(order, sends(3, { [name]: "apr_other9" })))).code).toBe(1);
    }
  });

  it("checks neither ID after mixed orders if nothing says whose is whose, and says so", async () => {
    const people: Learnable = { calls: n => agent.calls(n).map(([name, input, reply]): Call => [name, input.role ? { invoice_id: input.invoice_id, approver_id: `usr_${n}${input.role[0]}2` } : input, reply]) };
    const { code, out } = await learn(people, { 2: swap(1, 2), 4: swap(1, 2) });
    expect(code, out).toBe(0);
    expect(out).toContain('A wrong "manager_approval_id" and "finance_approval_id" in payment_create: every good run copied them');
    for (const order of [() => undefined, swap(1, 2)] as Edit[]) expect((await check(people, order)).code).toBe(0);
    // With --allow-older-lookup one of the two is still checked, as before.
    rmSync(at("rule"), { recursive: true });
    const loose = await learn(people, { 2: swap(1, 2), 4: swap(1, 2) }, "--allow-older-lookup");
    expect(loose.code, loose.out).toBe(0);
    expect(loose.out).toContain('A wrong "manager_approval_id" in payment_create');
    for (const order of [() => undefined, swap(1, 2)] as Edit[]) {
      expect((await check(people, order)).code).toBe(0);
      expect((await check(people, both(order, sends(3, { finance_approval_id: "apr_other9" })))).code).toBe(1);
    }
  });

  it("learns nothing from approvers that differ from run to run, and the other order is then unclear", async () => {
    const people: Learnable = { calls: n => agent.calls(n).map(([name, input, reply]): Call => [name, input.role ? { invoice_id: input.invoice_id, approver_id: `usr_${n}${input.role[0]}2` } : input, reply]) };
    await learn(people);
    edit(contract => expect(contract.hardInvariants.stepReplies[0].sends).toBeUndefined());
    expect((await check(people)).code).toBe(0);
    expect(await issuesOf(people, swap(1, 2))).toEqual(["outcome_read_older"]);
  });

  it.each([
    ["without each", (reply: any) => { delete reply.each; }], ["with a list in a path", (reply: any) => { reply.sends[0].replyPath = "$.items[*].id"; }], ["with an address", (reply: any) => { reply.sends[0].for = "jane.doe@example.com"; }],
  ])("refuses a saved rule %s", async (_, change) => {
    await learn(agent);
    edit(contract => change(contract.hardInvariants.stepReplies[0]));
    const { code, out } = await check(agent);
    expect(code).not.toBe(0);
    expect(out).not.toContain("PASS");
  });
});

describe("a record that was looked up and has success: false", () => {
  const payments: Learnable = {
    input: n => ({ payment: `pay_${n}8k` }), action: "retry_payment",
    calls: n => [["get_payment", { payment_id: `pay_${n}8k` }, { payment_id: `pay_${n}8k`, customer_id: `cus_${n}3x`, success: true }], ["retry_payment", { payment_id: `pay_${n}8k`, customer_id: `cus_${n}3x` }, { ok: true }]],
  };
  const failed = replies(0, { success: false });

  it("can't be told from a lookup that failed, and the printed change accepts it", async () => {
    await learn(payments);
    expect(await issuesOf(payments, failed)).toEqual(["outcome_step_unclear"]);
    const { out } = await check(payments, failed);
    expect(out).toContain("it can be a field of the record that it found");
    const field = JSON.parse(/take (\{.*?\}) out of "fields" for get_payment/.exec(out)![1]!);
    edit(contract => {
      const [reply] = contract.hardInvariants.stepReplies;
      expect(reply.fields).toContainEqual(field);
      reply.fields = reply.fields.filter((item: unknown) => JSON.stringify(item) !== JSON.stringify(field));
    });
    expect((await check(payments, failed)).code).toBe(0);
    expect((await check(payments)).code).toBe(0);
    // A lookup that found nothing still fails the run.
    for (const reply of [{ success: false, error: "not found" }, { success: false, payment_id: `pay_${FRESH}8k`, error: "not found" }]) {
      expect((await check(payments, calls => { calls[0]![2] = reply; })).code).toBe(1);
    }
    expect((await check(payments, both(failed, sends(1, { customer_id: "cus_other9" })))).code).toBe(1);
  });

  it("passes if a good run had one", async () => {
    expect((await learn(payments, { 2: failed })).code).toBe(0);
    expect((await check(payments, failed)).code).toBe(0);
  });
});
