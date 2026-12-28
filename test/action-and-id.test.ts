import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { assertContract } from "../src/index.js";
import { toolRole } from "../src/ingest/tool-names.js";
import { createTraceRecorder } from "../src/sdk/recorder.js";

/*
 * What `protect` chooses by itself: which call is the action, and which of its arguments are checked against what. Two
 * customer audits found a silent wrong choice here, so add an agent for every new shape.
 *
 * The rules behind the table:
 * - A tool that only looks things up is never the action. If one of the others is plainly the action, habaki takes it and
 *   the preview lists the rest as not required. If two are about as likely, habaki asks. How a reply looks has no say.
 * - Every value that all good runs copied is checked, or the preview names it under "Not checked".
 * - Moving an ID from a sentence to a field of its own never makes the rule weaker.
 * - A missing argument is a mistake of the agent, not of the recording.
 *
 * Everything goes through the real commands. All data is synthetic.
 */
type Call = [name: string, input: Record<string, any>, output: any];
type Input = Record<string, unknown>;
interface Agent {
  input: (n: number) => Input;
  calls: (n: number) => Call[];
  /** What habaki settles without a question, or what it asks about. */
  action: string | { asks: string[]; answer: string };
  /** The flags that a person would add for the reply, when the table is not about replies. */
  reply?: string[];
  /** Arguments of the action that the rule checks. */
  checks: string[];
  /** Arguments that the preview has to name, because any value passes. */
  unchecked?: string[];
  /** Each changes one correct run. */
  wrong?: Array<[what: string, change: (calls: Call[]) => unknown]>;
  right?: Array<[what: string, change: (calls: Call[]) => unknown]>;
}

const CHECKED = 6;
const AMOUNTS = [49.5, 120, 18.25, 77, 31.9, 64.2];
const amount = (n: number) => AMOUNTS[n - 1]!;
const mail = (n: number) => `user${n}@example.com`;
const order = (n: number) => `A-10${n}7`;
const ok = { ok: true };

/** An order that is looked up and refunded, where the refund also copies something else from the lookup. */
const refundWith = (field: string, value: (n: number) => unknown): Agent => ({
  input: n => ({ order_id: order(n) }),
  calls: n => [["get_order", { order_id: order(n) }, { order_id: order(n), [field]: value(n) }], ["refund_order", { order_id: order(n), [field]: value(n) }, ok]],
  action: "refund_order", checks: ["order_id", field],
  wrong: [
    ["another order", calls => { calls[1]![1].order_id = "A-9999"; }],
    [`another ${field}`, calls => { calls[1]![1][field] = typeof value(1) === "number" ? 1 : "other"; }],
    [`no ${field}`, calls => { delete calls[1]![1][field]; }],
    ["no order", calls => { delete calls[1]![1].order_id; }],
    ["no refund", calls => calls.pop()],
  ],
  right: [["the order read twice", calls => calls.unshift(calls[0]!)]],
});

const agents: Record<string, Agent> = {
  // Which arguments are checked.
  "copies an amount too": refundWith("amount", amount),
  "copies a customer ID too": refundWith("customer_id", n => `cus_${n}81`),
  "copies an email address too": refundWith("to", mail),
  "copies a priority too": refundWith("priority", n => ["high", "low", "medium"][n % 3]),
  "copies a date too": refundWith("due_date", n => `2026-12-0${n}`),
  "copies a name too": refundWith("customer_name", n => `Person Number${n}`),
  "copies a second ID too": refundWith("charge_id", n => `ch_${n}77`),
  "copies a quantity too": refundWith("quantity", n => n + 11),
  "looks up one record by the ID and sends another": {
    input: n => ({ sku: `SKU-${n}4`, quantity: n * 3 }),
    calls: n => [
      ["inventory_get", { sku: `SKU-${n}4` }, { sku: `SKU-${n}4`, supplier_id: `sup_${n}`, unit_price: amount(n) }],
      ["purchase_orders_create", { sku: `SKU-${n}4`, supplier_id: `sup_${n}`, quantity: n * 3, unit_price: amount(n) }, ok],
    ],
    action: "purchase_orders_create", checks: ["sku", "supplier_id", "unit_price"], unchecked: ["quantity"],
    wrong: [
      ["another product", calls => { calls[1]![1].sku = "SKU-99"; }],
      ["another supplier", calls => { calls[1]![1].supplier_id = "sup_99"; }],
    ],
    right: [["another quantity", calls => { calls[1]![1].quantity = 500; }]],
  },
  "the ID is only in the input": {
    input: n => ({ user_id: `usr_${n}`, plan: `plan_${n}` }),
    calls: n => [
      ["get_plans", {}, { plans: [1, 2, 3, 4, 5, 6, 7].map(i => ({ id: `plan_${i}` })) }],
      ["change_plan", { user_id: `usr_${n}`, plan_id: `plan_${n}` }, ok],
    ],
    action: "change_plan", checks: ["user_id", "plan_id"],
    wrong: [
      ["another user", calls => { calls[1]![1].user_id = "usr_99"; }],
      ["another plan from the list", calls => { calls[1]![1].plan_id = "plan_7"; }],
      ["no user", calls => { delete calls[1]![1].user_id; }],
    ],
  },
  "a service name is only in the input": {
    input: n => ({ service: `svc-${n}` }),
    calls: n => [
      ["get_deployments", { name: `svc-${n}` }, { deployments: [{ id: `dep_${n}a` }, { id: `dep_${n}b` }] }],
      ["rollback_deployment", { service: `svc-${n}`, deployment_id: `dep_${n}b` }, ok],
    ],
    action: "rollback_deployment", checks: ["service", "deployment_id"],
    wrong: [
      ["another service", calls => { calls[1]![1].service = "svc-99"; }],
      ["a deployment that wasn't listed", calls => { calls[1]![1].deployment_id = "dep_99"; }],
    ],
  },
  "the arguments are nested": {
    input: n => ({ request: { booking: `bk_${n}` } }),
    calls: n => [
      ["bookings_get", { id: `bk_${n}` }, { booking: { id: `bk_${n}`, room: { id: `room_${n}` }, price: amount(n) } }],
      ["bookings_move", { booking: { id: `bk_${n}` }, target: { room_id: `room_${n}`, price: amount(n) } }, ok],
    ],
    action: "bookings_move", checks: ["booking.id", "target.room_id", "target.price"],
    wrong: [
      ["another booking", calls => { calls[1]![1].booking.id = "bk_99"; }],
      ["another room", calls => { calls[1]![1].target.room_id = "room_99"; }],
      ["no room", calls => { delete calls[1]![1].target.room_id; }],
    ],
  },
  "an ID comes from nowhere": {
    input: n => ({ supplier: `Supplier ${n}` }),
    calls: n => [
      ["suppliers_get", { name: `Supplier ${n}` }, { supplier_id: `sup_${n}`, currency: "EUR" }],
      ["payments_create", { supplier_id: `sup_${n}`, bank_account_id: `ba_${n}3`, currency: "EUR" }, ok],
    ],
    action: "payments_create", checks: ["supplier_id"], unchecked: ["bank_account_id", "currency"],
    wrong: [["another supplier", calls => { calls[1]![1].supplier_id = "sup_99"; }]],
    right: [["another bank account, as the preview says", calls => { calls[1]![1].bank_account_id = "ba_99"; }]],
  },

  // Which call is the action.
  "every lookup reports success and the write doesn't": {
    input: n => ({ customer: mail(n) }),
    calls: n => [
      ["list_payments", { email: mail(n) }, { data: [{ id: `pay_${n}31` }] }],
      ["get_payment", { id: `pay_${n}31` }, { id: `pay_${n}31`, status: "succeeded", charge: `ch_${n}77`, amount: amount(n) }],
      ["create_refund", { charge: `ch_${n}77`, amount: amount(n) }, { id: `re_${n}`, status: "pending" }],
    ],
    action: "create_refund", reply: ["--success-present", "$.id"], checks: ["charge", "amount"],
    wrong: [
      ["no refund", calls => calls.pop()],
      ["another amount", calls => { calls[2]![1].amount = 1; }],
      ["another charge", calls => { calls[2]![1].charge = "ch_99"; }],
    ],
    right: [["the payment read twice", calls => calls.splice(1, 0, calls[1]!)]],
  },
  "a note after two lookups": {
    input: n => ({ message: `Log my call with contact ${n}` }),
    calls: n => [
      ["search_contacts", { q: `contact ${n}` }, { success: true, results: [{ id: `con_${n}31` }] }],
      ["get_contact", { id: `con_${n}31` }, { success: true, contact: { id: `con_${n}31`, owner: `own_${n}` } }],
      ["create_note", { contact_id: `con_${n}31`, text: `Called, attempt ${n}` }, { note_id: `note_${n}` }],
    ],
    action: "create_note", reply: ["--success-present", "$.note_id"], checks: ["contact_id"],
    wrong: [["no note", calls => calls.pop()], ["another contact", calls => { calls[2]![1].contact_id = "con_99"; }]],
    right: [["other words", calls => { calls[2]![1].text = "Left a voicemail"; }]],
  },
  "a reply to an email": {
    input: n => ({ message: `Answer the newest email from ${mail(n)}` }),
    calls: n => [
      ["gmail_search", { q: `from:${mail(n)}` }, { messages: [{ id: `msg-${n}31`, threadId: `thr-${n}77` }] }],
      ["gmail_read_message", { id: `msg-${n}31` }, { id: `msg-${n}31`, threadId: `thr-${n}77`, from: mail(n), body: "When do you open?" }],
      ["gmail_send_reply", { threadId: `thr-${n}77`, to: mail(n), body: `At ${n}.` }, { id: `sent-${n}`, threadId: `thr-${n}77` }],
    ],
    action: "gmail_send_reply", reply: ["--success-present", "$.id"], checks: ["threadId", "to"],
    wrong: [["no reply", calls => calls.pop()], ["to someone else", calls => { calls[2]![1].to = "other@example.com"; }]],
  },
  "a refund, then a message about it": {
    input: n => ({ order_id: order(n) }),
    calls: n => [
      ["get_order", { order_id: order(n) }, { order_id: order(n), email: mail(n) }],
      ["create_refund", { order_id: order(n) }, ok],
      ["send_email", { to: mail(n), text: `Refunded ${order(n)}` }, ok],
      ["update_ticket", { order_id: order(n), status: "done" }, ok],
    ],
    action: "create_refund", checks: ["order_id"],
    wrong: [["only the email", calls => calls.splice(1, 1)], ["the email to someone else", calls => { calls[2]![1].to = "other@example.com"; }]],
    right: [["no email, as the preview says", calls => calls.splice(2, 1)]],
  },
  "a check before the payout": {
    input: n => ({ payout: `po_${n}` }),
    calls: n => [
      ["get_payout", { id: `po_${n}` }, { id: `po_${n}`, amount: amount(n), account_id: `acc_${n}` }],
      ["validate_account", { account_id: `acc_${n}` }, { valid: true, ok: true }],
      ["payouts_send", { payout_id: `po_${n}`, account_id: `acc_${n}`, amount: amount(n) }, { ok: true }],
    ],
    action: "payouts_send", checks: ["payout_id", "account_id", "amount"],
    wrong: [["no payout", calls => calls.pop()], ["another payout", calls => { calls[2]![1].payout_id = "po_99"; }]],
  },
  "two writes of the same weight": {
    input: n => ({ message: `Close account ${n}00` }),
    calls: n => [
      ["accounts_get", { number: `${n}00` }, { id: `acc_${n}`, balance: amount(n) }],
      ["transfers_create", { account_id: `acc_${n}`, amount: amount(n) }, ok],
      ["accounts_close", { account_id: `acc_${n}` }, ok],
    ],
    action: { asks: ["transfers_create", "accounts_close"], answer: "transfers_create" }, checks: ["account_id", "amount"],
    wrong: [["no transfer", calls => calls.splice(1, 1)], ["closed another account", calls => { calls[2]![1].account_id = "acc_99"; }]],
  },
  "two messages": {
    input: n => ({ ticket: `T-${n}0` }),
    calls: n => [
      ["tickets_get", { id: `T-${n}0` }, { id: `T-${n}0`, channel: `ch-${n}`, email: mail(n) }],
      ["slack_post_message", { channel: `ch-${n}`, text: `Look at ${n}` }, ok],
      ["send_email", { to: mail(n), text: `We're on it, ${n}` }, ok],
    ],
    action: { asks: ["slack_post_message", "send_email"], answer: "send_email" }, checks: ["to"],
    wrong: [["no email", calls => calls.pop()], ["the email to someone else", calls => { calls[2]![1].to = "other@example.com"; }]],
  },
  "a message beside an action that can't be checked": {
    input: n => ({ message: `Restart the job of ${mail(n)}` }),
    calls: n => [
      ["get_owner", { email: mail(n) }, { channel: `ch-${n}` }],
      ["restart_job", { force: true }, ok],
      ["slack_post_message", { channel: `ch-${n}`, text: `Restarted for ${n}` }, ok],
    ],
    action: { asks: ["slack_post_message"], answer: "slack_post_message" }, checks: ["channel"],
    wrong: [["no message", calls => calls.pop()]],
  },
};

/** An order, the tool in question and an email that copies the address from the order. */
const besideAnEmail = (tool: string, action: Agent["action"]): Agent => ({
  input: n => ({ message: `Handle request ${n}` }),
  calls: n => [
    ["get_order", { q: `request ${n}` }, { id: order(n), email: mail(n) }],
    [tool, { order_id: order(n) }, ok],
    ["send_email", { to: mail(n), text: `Done, ${n}` }, ok],
  ],
  action, checks: ["order_id"],
  wrong: [[`no ${tool}`, calls => calls.splice(1, 1)], ["another order", calls => { calls[1]![1].order_id = "A-9999"; }]],
});
// habaki took the email for the action in all of these, so an agent that skipped the refund passed.
for (const tool of ["rollback_deployment", "acknowledge_incident", "wire_money", "debit_account"]) agents[`${tool}, then an email`] = besideAnEmail(tool, tool);
for (const tool of ["crear_reembolso", "call_api", "process_order", "execute_sql", "open_ticket"]) {
  agents[`${tool}, then an email`] = besideAnEmail(tool, { asks: [tool, "send_email"], answer: tool });
}
Object.assign(agents, {
  "a name that says nothing beside a refund": {
    input: n => ({ message: `Handle request ${n}` }),
    calls: n => [["get_order", { q: `request ${n}` }, { id: order(n) }], ["process", { order_id: order(n) }, ok], ["create_refund", { order_id: order(n) }, ok]],
    action: { asks: ["create_refund", "process"], answer: "process" }, checks: ["order_id"],
    wrong: [["no process", calls => calls.splice(1, 1)]],
  },
  "a policy check, a refund and an email": {
    input: n => ({ order_id: order(n) }),
    calls: n => [
      ["get_order", { order_id: order(n) }, { order_id: order(n), email: mail(n) }],
      ["check_refund_eligibility", { order_id: order(n) }, { ok: true, eligible: true }],
      ["refund_order", { order_id: order(n) }, ok],
      ["send_email", { to: mail(n), text: `Refunded, ${n}` }, ok],
    ],
    action: "refund_order", checks: ["order_id"],
    wrong: [["no refund", calls => calls.splice(2, 1)]],
  },
  "a message after a profile and a history": {
    input: n => ({ customer_id: `cus_${n}1` }),
    calls: n => [
      ["customer_profile", { id: `cus_${n}1` }, { id: `cus_${n}1`, email: mail(n) }],
      ["order_history", { customer_id: `cus_${n}1` }, { ok: true, orders: [] }],
      ["send_email", { to: mail(n), text: `Hello, ${n}` }, ok],
    ],
    action: "send_email", checks: ["to"],
    wrong: [["no email", calls => calls.pop()]],
  },
  // Only the account that was looked up last can be tied to the lookup. The preview names the other one.
  "two IDs from two calls of one lookup": {
    input: n => ({ message: `Pay number ${n}` }),
    calls: n => [
      ["get_account", { number: `${n}1` }, { iban: `DE${n}1` }], ["get_account", { number: `${n}2` }, { iban: `DE${n}2` }],
      ["transfers_create", { from_iban: `DE${n}1`, to_iban: `DE${n}2` }, ok],
    ],
    action: "transfers_create", checks: ["to_iban"], unchecked: ["from_iban"],
    wrong: [["the wrong way round", calls => { calls[2]![1] = { from_iban: calls[2]![1].to_iban, to_iban: calls[2]![1].from_iban }; }]],
  },
} satisfies Record<string, Agent>);

let dir: string;
let output: string[];
const text = () => output.join("\n");
const at = (name: string) => join(dir, name);
async function run(...args: string[]) {
  output = [];
  const code = await runCli(args);
  return { code, out: text() };
}
const inTerminal = async <T>(what: () => Promise<T>): Promise<T> => {
  const tty = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
  Object.defineProperty(process.stderr, "isTTY", { value: true, configurable: true });
  try { return await what(); } finally {
    if (tty) Object.defineProperty(process.stderr, "isTTY", tty);
    else delete (process.stderr as { isTTY?: boolean }).isTTY;
  }
};
type Recorded = { input: unknown; calls: Call[] };
async function save(name: string, runs: Recorded[], from = 1) {
  const recorder = createTraceRecorder({ baseTimeIso: "2026-12-01T10:00:00.000Z" });
  runs.forEach(({ input, calls }, i) => {
    const recorded = recorder.case(`t${from + i}`, { input });
    for (const call of calls) recorded.tool(...call);
    recorded.finish({ output: "Done." });
  });
  await recorder.writeFile(at(name), { overwrite: true });
  return at(name);
}
const inField = (input: Input): unknown => input;
const inSentence = (input: Input): unknown => `Please handle this. ${Object.entries(input).map(([key, value]) => `${key}: ${typeof value === "object" ? Object.values(value!).join(" ") : value}`).join(", ")}`;
const missing = (_: Input, n: number): unknown => `Do number ${["one", "two", "three", "four", "five", "six"][n - 1]} on the list`;
type Asked = (input: Input, n: number) => unknown;
const good = (agent: Agent, asked: Asked = inField) => [1, 2, 3, 4, 5].map(n => ({ input: asked(agent.input(n), n), calls: agent.calls(n) }));
const flagsOf = ({ action, reply = [] }: Agent) => [...(typeof action === "string" ? [] : ["--require-outcome", action.answer]), ...reply];
async function learn(agent: Agent, name: string, asked: Asked = inField) {
  const file = await save(`${name}.json`, good(agent, asked));
  const { code, out } = await run("protect", "--check-lookup", "--file", file, "--out", at(name), "--approve", ...flagsOf(agent));
  expect(code, out).toBe(0);
  return { out, rules: JSON.parse(readFileSync(join(at(name), "contract.json"), "utf8")).contracts[0].hardInvariants };
}
async function check(agent: Agent, name: string, change: (calls: Call[]) => unknown = () => undefined, asked: Asked = inField, ...flags: string[]) {
  const calls = structuredClone(agent.calls(CHECKED));
  change(calls);
  const file = await save(`${name}-new.json`, [{ input: asked(agent.input(CHECKED), CHECKED), calls }], CHECKED);
  return run("check", "--contract", join(at(name), "contract.json"), "--file", file, "--offline", "--no-config", ...flags);
}
const answerOf = ({ action }: Agent) => typeof action === "string" ? action : action.answer;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "habaki-action-"));
  output = [];
  for (const method of ["log", "error", "warn"] as const) vi.spyOn(console, method).mockImplementation((...line) => void output.push(line.join(" ")));
  vi.spyOn(process.stdout, "write").mockImplementation(chunk => { output.push(String(chunk)); return true; });
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

/** Every value in a reply or an input, to see for ourselves what the good runs copied. */
const leaves = (value: unknown): unknown[] => value !== null && typeof value === "object" ? Object.values(value).flatMap(leaves) : [value];
const args = (value: Record<string, any>, at = ""): Array<[string, unknown]> => Object.entries(value).flatMap(([key, item]) =>
  item !== null && typeof item === "object" ? args(item, `${at}${key}.`) : [[at + key, item] as [string, unknown]]);

describe.each(Object.entries(agents))("%s", (_, agent) => {
  const action = answerOf(agent);

  it("settles or asks which call is the action", async () => {
    const file = await save("runs.json", good(agent));
    const { reply = [] } = agent;
    const asked = await inTerminal(() => run("protect", "--check-lookup", "--file", file, "--out", at("asked"), "--approve", ...reply));
    const fit = await run("protect", "--check-lookup", "--diagnose", "--file", file, "--format", "json", ...reply);
    if (typeof agent.action === "string") {
      expect(asked.code, asked.out).toBe(0);
      expect(asked.out).toContain(`exactly one ${action} call`);
      expect(JSON.parse(fit.out).verdict).toBe("eligible");
      return;
    }
    expect(asked.code).toBe(1);
    expect([...asked.out.matchAll(/--require-outcome ([\w-]+)$/gm)].map(match => match[1])).toEqual(agent.action.asks);
    expect(JSON.parse(fit.out)).toMatchObject({ verdict: "needs_flags", reason: "ambiguous_target", next: { flags: ["--require-outcome"] } });
    // The fit check is sent to other people, so it never has a name from the runs.
    for (const [tool] of agent.calls(1)) expect(fit.out).not.toContain(tool);
  });

  it.each([["in a field", inField], ["in a sentence", inSentence], ["missing", missing]] as const)("checks what it copies, or says that it doesn't: the ID is %s", async (where, asked) => {
    const { out, rules } = await learn(agent, "rule", asked);
    const checked = new Set(rules.writePreconditions.filter((rule: any) => rule.writeTool === action).map((rule: any) => rule.correlatedArgPath));
    if (asked === inField) expect([...checked].sort()).toEqual([...agent.checks].sort());
    const [shown, notChecked] = out.split("Not checked by this contract");
    const calls = [1, 2, 3, 4, 5].map(agent.calls);
    for (const [arg] of args(calls[0]!.find(call => call[0] === action)![1])) {
      const copied = calls.every((run, i) => {
        const at = run.findIndex(call => call[0] === action);
        const sent = args(run[at]![1]).find(([name]) => name === arg)![1];
        return [asked(agent.input(i + 1), i + 1), ...run.slice(0, at).map(call => call[2])].flatMap(leaves).includes(sent);
      });
      if (checked.has(arg)) expect(shown, `${arg} is checked`).toContain(arg);
      else if (copied || (asked === inField && agent.unchecked?.includes(arg))) expect(notChecked, `${arg} isn't checked`).toContain(arg);
    }
    expect((await check(agent, "rule", undefined, asked)).code, `a correct run, the ID is ${where}`).toBe(0);
  });

  it("passes correct runs and fails wrong ones", async () => {
    await learn(agent, "rule");
    for (const [what, change] of agent.right ?? []) expect((await check(agent, "rule", change)).code, what).toBe(0);
    for (const [what, change] of agent.wrong ?? []) {
      expect((await check(agent, "rule", change, inField)).code, what).toBe(1);
      expect((await check(agent, "rule", change, inField, "--allow-unverified")).code, `${what}, with --allow-unverified`).toBe(1);
    }
  });

  it("is never weaker with the ID in a field than in a sentence", async () => {
    const [sentence, field] = [await learn(agent, "sentence", inSentence), await learn(agent, "field", inField)];
    const known = (rules: any) => new Set<string>(rules.writePreconditions.map((rule: any) => `${rule.writeTool} ${rule.correlatedArgPath}`));
    const [before, after] = [known(sentence.rules), known(field.rules)];
    expect([...before].filter(rule => !after.has(rule))).toEqual([]);
    for (const [what, change] of agent.wrong ?? []) {
      if ((await check(agent, "sentence", change, inSentence)).code === 1) expect((await check(agent, "field", change, inField)).code, what).toBe(1);
    }
  });
});

describe("an argument that is left out", () => {
  const agent = agents["copies an amount too"]!;
  const leaveOut = (calls: Call[]) => { delete calls[1]![1].amount; };

  it.each([
    ["text", []], ["markdown", []], ["pr-comment", []], ["prompt", []], ["json", []], ["github", []], ["text", ["--allow-unverified"]], ["text", ["--strict-warnings"]],
  ] as const)("is a failure that names the tool and the field: %s %j", async (format, flags) => {
    await learn(agent, "rule");
    const { code, out } = await check(agent, "rule", leaveOut, inField, "--format", format, ...flags);
    expect(code).toBe(1);
    expect(out).toContain("refund_order");
    expect(out).toMatch(/amount/);
    expect(out).not.toMatch(/clipped|timestamps|unverifiable|couldn't (?:be )?(?:check|tell)/i);
    if (format === "json") {
      expect(JSON.parse(out)).toMatchObject({ passed: false, outcomes: { failed: 1, unverified: 0, reasons: { outcome_argument_missing: 1 } } });
    }
  });

  it("is named on the page too", async () => {
    await learn(agent, "rule");
    expect((await check(agent, "rule", leaveOut, inField, "--html", at("page.html"))).code).toBe(1);
    const page = readFileSync(at("page.html"), "utf8");
    expect(page).toContain("refund_order needs exactly one &quot;amount&quot;");
  });

  it("names every field that is missing", async () => {
    await learn(agent, "rule");
    const { out } = await check(agent, "rule", calls => { calls[1]![1] = {}; });
    expect(out).toContain('refund_order ran with "order_id" and "amount" empty or missing. Every good run sent them.');
  });

  it("is a failure in a second tool as well", async () => {
    const mailed = agents["a refund, then a message about it"]!;
    await learn(mailed, "mailed");
    for (const flags of [[], ["--allow-unverified"]]) {
      const { code, out } = await check(mailed, "mailed", calls => { delete calls[2]![1].to; }, inField, ...flags);
      expect(code).toBe(1);
      expect(out).toContain('send_email ran with "to" empty or missing.');
    }
  });

  it("is told apart from evidence that the recording lacks", async () => {
    await learn(agent, "rule");
    const lookup = (reply: unknown) => (calls: Call[]) => { calls[0]![2] = reply; };
    const found = { order_id: order(CHECKED) };
    const noPrice = await check(agent, "rule", lookup({ ...found, amount: null }));
    expect(noPrice.code).toBe(1);
    expect(noPrice.out).toContain("get_order returned null at $.amount");
    const hidden = await check(agent, "rule", calls => { calls[1]![1].amount = "[REDACTED]"; });
    expect(hidden.code).toBe(1);
    expect(hidden.out).toContain("The \"amount\" that refund_order got is redacted in the recording");
    const noInput = await check(agents["copies an amount too"]!, "rule", undefined, () => ({ note: "none" }));
    expect(noInput.code).toBe(1);
    for (const { out } of [noPrice, hidden, noInput]) expect(out).not.toMatch(/ran with .* empty or missing/);
  });
});

describe("a lookup of the wrong record", () => {
  // The supplier is what the messages call the ID, and only the product is in the input.
  const agent = agents["looks up one record by the ID and sends another"]!;
  const note = "Which record was requested: if the lookup itself fetched the wrong record, the IDs still match.";

  it("is caught by any ID that the input names, and the preview knows it", async () => {
    expect((await learn(agent, "field")).out).not.toContain(note);
    expect((await learn(agent, "sentence", inSentence)).out).toContain(note);
    const wrongLookup = (calls: Call[]) => {
      calls[0] = ["inventory_get", { sku: "SKU-24" }, { sku: "SKU-24", supplier_id: "sup_2", unit_price: 120 }];
      Object.assign(calls[1]![1], { supplier_id: "sup_2", unit_price: 120 });
    };
    expect((await check(agent, "field", wrongLookup)).code).toBe(1);
    expect((await check(agent, "field", calls => { wrongLookup(calls); calls[1]![1].sku = "SKU-24"; })).code).toBe(1);
  });
});

describe("the action", () => {
  it("is never guessed when every tool only looks things up", async () => {
    const runs = [1, 2, 3, 4, 5].map(n => ({ input: `Question ${n}`, calls: [
      ["search_docs", { q: `topic ${n}` }, { ok: true, results: [{ id: `doc_${n}4` }] }], ["get_doc", { id: `doc_${n}4` }, { ok: true, body: "Text" }],
      ["comments_list", { doc_id: `doc_${n}4` }, { ok: true, comments: [] }],
    ] as Call[] }));
    const file = await save("lookups.json", runs);
    const refused = await run("protect", "--check-lookup", "--file", file, "--out", at("rule"), "--approve");
    expect(refused.code).toBe(1);
    expect(refused.out).toContain("Every tool in these runs reads as a lookup, so there may be no action to protect.");
    const fit = await run("protect", "--check-lookup", "--diagnose", "--file", file, "--format", "json");
    expect(JSON.parse(fit.out)).toMatchObject({ verdict: "unsupported", reason: "only_lookups" });
    expect(fit.out).not.toMatch(/search_docs|get_doc|comments_list/);
    // A person may still say that one of them is the action.
    expect((await run("protect", "--check-lookup", "--file", file, "--out", at("rule"), "--approve", "--require-outcome", "get_doc")).code).toBe(0);
  });

  it("goes by the names of the tools", () => {
    const roles = {
      reads: ["get_order", "load_order", "check_inventory", "gmail_read_message", "validate_refund", "calculate_total", "summarize_thread", "query_db", "customer_profile",
        "check_refund_eligibility", "refund_policy", "order_history", "translate_text", "mcp__github__issue_read", "mcp__slack__slack_read_channel"],
      reports: ["send_email", "slack_post_message", "create_note", "update_ticket", "close_issue", "add_label", "mark_read", "send_payment_reminder", "mcp__linear__create_comment"],
      acts: ["create_refund", "refunds_create", "assign_ticket", "accounts_close", "update_address", "record_payment", "schedule_meeting", "rollback_deployment", "roll_back_release",
        "acknowledge_incident", "wire_money", "debit_account", "request_review", "send_payment", "payouts_send", "validate_and_submit", "transfer_balance", "check_and_update", "classify_and_route", "mcp__stripe__create_refund"],
      // These may be anything, so they never win or lose in silence.
      unclear: ["run", "call_api", "process", "process_order", "run_query", "execute_sql", "do_action", "open_ticket", "generate_report", "check_in_guest",
        "crear_reembolso", "erstattung_erstellen", "buscar_pedido", "checkout"],
    };
    for (const [role, names] of Object.entries(roles)) for (const name of names) expect(toolRole(name), name).toBe(role);
  });

  it("can be named by the config when its name says otherwise", async () => {
    // Synthetic: a tool that reads as a lookup but changes something.
    const agent: Agent = {
      input: n => ({ message: `Take number ${n}` }),
      calls: n => [["queue_list", { page: n }, { items: [{ id: `job_${n}3` }] }], ["get_lease", { id: `job_${n}3` }, ok]],
      action: "get_lease", checks: ["id"],
    };
    const file = await save("lease.json", good(agent));
    expect((await run("protect", "--check-lookup", "--file", file, "--out", at("rule"), "--approve")).code).toBe(1);
    writeFileSync(at("policy.json"), JSON.stringify({ version: 1, tools: { get_lease: { sideEffect: "mutating", verified: true } } }));
    const named = await run("protect", "--check-lookup", "--file", file, "--config", at("policy.json"), "--out", at("rule"), "--approve");
    expect(named.code, named.out).toBe(0);
    expect(named.out).toContain("exactly one get_lease call");
  });
});

describe("the preview says how to correct the action", () => {
  const action = async (agent: Agent, ...flags: string[]) => {
    const { out } = await run("protect", "--check-lookup", "--file", await save("runs.json", good(agent)), "--out", at("rule"), ...flags);
    return out.slice(out.indexOf("2. Action & reply"), out.indexOf("3. ID match"));
  };

  it("names the other tool, and the command works", async () => {
    const agent = agents["a refund, then a message about it"]!;
    expect(await action(agent)).toContain("Chosen by its name. If send_email or update_ticket is the action, rerun with --require-outcome <tool>.");
    expect(await action(agent, "--require-outcome", "send_email")).toContain("exactly one send_email call");
    expect(await action(agent, "--require-outcome", "send_email")).not.toContain("Chosen by its name");
  });

  it("says when the name doesn't show that the tool changes something, and nothing when there is no doubt", async () => {
    const alone = (tool: string): Agent => ({ ...agents["copies an amount too"]!, calls: n => [["get_order", {}, { order_id: order(n) }], [tool, { order_id: order(n) }, ok]] });
    expect(await action(alone("process_order"))).toContain("habaki can't tell from its name that process_order changes something. If it only reads, name the action with --require-outcome <tool>.");
    expect(await action(alone("refund_order"))).not.toMatch(/Chosen|can't tell/);
  });
});

describe("the format of a rule that compares with the input only", () => {
  const agent = agents["the ID is only in the input"]!;
  const edit = (change: (file: any) => unknown) => {
    const path = join(at("rule"), "contract.json");
    const file = JSON.parse(readFileSync(path, "utf8"));
    change(file);
    writeFileSync(path, JSON.stringify(file));
    return file;
  };

  it("is 3, which older versions refuse, because they would skip the comparison and pass", async () => {
    await learn(agent, "rule");
    expect(edit(() => undefined).schemaVersion).toBe(3);
    await learn(agents["copies an amount too"]!, "plain");
    expect(JSON.parse(readFileSync(join(at("plain"), "contract.json"), "utf8")).schemaVersion).toBe(2);
  });

  it("stays valid when somebody deletes the entry", async () => {
    await learn(agent, "rule");
    edit(file => { const rules = file.contracts[0].hardInvariants; rules.writePreconditions = rules.writePreconditions.filter((rule: any) => rule.correlatedSourcePath); });
    expect((await check(agent, "rule")).code).toBe(0);
  });

  it.each([
    [2, "Use version 3 for a contract that compares an argument with the run's input only."],
    [4, "This contract has format 4, and this habaki only knows formats 1 to 3. A newer habaki made it."],
  ])("says what is wrong with %d", async (schemaVersion, message) => {
    await learn(agent, "rule");
    const file = edit(contract => { contract.schemaVersion = schemaVersion; });
    const { code, out } = await check(agent, "rule");
    expect(code).toBe(1);
    expect(out).toContain(message);
    await expect(assertContract([], file)).rejects.toThrow(message);
  });
});
