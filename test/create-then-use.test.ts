import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { assertContract } from "../src/index.js";
import { preparingRole } from "../src/ingest/tool-names.js";
import { createTraceRecorder } from "../src/sdk/recorder.js";

/*
 * Agents that make something and then use it: create_invoice and send_invoice, draft and send, quote and confirm. The
 * customer is only in the first call, so a rule that looks at the second one alone misses a wrong customer.
 *
 * The rules behind the table:
 * - The tool that makes the record is held to the input and the lookups, like the action.
 * - One that makes a record may do so once. One that only prepares, such as a preview or a text, may run again, and
 *   the one whose result is used counts. Of the calls that fill one cart, one has to match.
 * - An amount from the input may be less, as in a part refund, but not more.
 * - A name that says neither isn't compared. The preview names the tool and the setting.
 * - What isn't compared, such as an amount in cents, is named under "Not checked", and the preview calls none of these tools a
 *   lookup.
 *
 * Everything goes through the real commands. All data is synthetic.
 */
type Call = [name: string, input: Record<string, any>, output: any];
type Input = Record<string, unknown>;
type Change = [what: string, change: (calls: Call[]) => unknown];
interface Agent {
  input: (n: number) => Input;
  calls: (n: number) => Call[];
  action: string;
  /** The tools that prepare the action, and whether each may run only once. */
  makes?: string[];
  prepares?: string[];
  /** What a person has to add, when habaki asks which of several writes is the action or takes the record for it. */
  flags?: string[];
  /** Arguments that the preview has to name, because any value passes. */
  unchecked?: Array<[arg: string, tool: string]>;
  /** Each changes one correct run. The second list is also caught if the input is one sentence. */
  wrong: Change[];
  wrongInSentence?: Change[];
  right?: Change[];
}

const CHECKED = 6;
const ok = { ok: true };
const customer = (n: number) => `cus_${n}81`;
const amount = (n: number) => [1200, 1550.5, 1900, 2250, 2600, 2950][n - 1]!;
const mail = (n: number) => `user${n}@example.com`;
const invoice = (n: number) => `in_${n}9${n * 41}`;

const set = (at: number, key: string, value: unknown) => (calls: Call[]) => { calls[at]![1][key] = value; };
const leaveOut = (at: number, key: string) => (calls: Call[]) => { delete calls[at]![1][key]; };
const without = (at: number) => (calls: Call[]) => calls.splice(at, 1);
/** The same call again just before it, with another new ID in its reply. */
const twice = (at: number, key: string, change: Record<string, unknown> = {}) => (calls: Call[]) => {
  const [name, input, output] = structuredClone(calls[at]!);
  calls.splice(at, 0, [name, { ...input, ...change }, { ...output, [key]: "new_77x" }]);
};

const createInvoice = (n: number): Call => ["create_invoice", { customer_id: customer(n), amount: amount(n) }, { invoice_id: invoice(n), status: "draft" }];
const sendInvoice = (n: number): Call => ["send_invoice", { invoice_id: invoice(n) }, ok];
const getCustomer = (n: number): Call => ["get_customer", { customer_id: customer(n) }, { customer_id: customer(n), name: `Customer ${n}` }];
/** A call that was turned down just before it. */
const refused = (at: number, output: unknown, change: Record<string, unknown> = {}) => (calls: Call[]) =>
  calls.splice(at, 0, [calls[at]![0], { ...structuredClone(calls[at]![1]), ...change }, output]);

const customerRule = { argPath: "customer_id", inputPath: "$.customer_id" };
const amountRule = { argPath: "amount", inputPath: "$.amount", atMost: true };

const agents: Record<string, Agent> = {
  "creates and sends an invoice": {
    input: n => ({ customer_id: customer(n), amount: amount(n) }),
    calls: n => [createInvoice(n), sendInvoice(n)],
    action: "send_invoice", makes: ["create_invoice"],
    wrong: [["another customer", set(0, "customer_id", "cus_181")], ["no customer", leaveOut(0, "customer_id")], ["an empty customer", set(0, "customer_id", "")],
      ["ten times the amount", set(0, "amount", 29500)], ["a little more", set(0, "amount", 2951)], ["no amount", leaveOut(0, "amount")]],
    wrongInSentence: [
      ["two invoices, one sent", twice(0, "invoice_id")], ["two invoices for two customers", twice(0, "invoice_id", { customer_id: "cus_181" })],
      ["never creates it", without(0)], ["never sends it", without(1)], ["sends another one", set(1, "invoice_id", "in_1941")],
      ["the same again after a timeout, which may have made one", refused(0, { error: "Request timed out" })],
      ["the same again and again", calls => { for (let i = 0; i < 3; i++) refused(0, { error: "Rate limited" })(calls); }],
    ],
    right: [["a part of the amount", set(0, "amount", 5)], ["the amount as text", set(0, "amount", "2950.00")], ["a first try that was turned down, then a corrected one", refused(0, { error: "The amount must be a number" }, { amount: "1,200" })],
      ["a first try that made nothing", refused(0, { status: "rejected" }, { amount: "1,200" })],
      ["the same again after a clear no", refused(0, { error: "Rate limited" })]],
  },
  "looks the customer up, creates and sends": {
    input: n => ({ customer_id: customer(n), amount: amount(n) }),
    calls: n => [getCustomer(n), createInvoice(n), sendInvoice(n)],
    flags: ["--require-outcome", "send_invoice"],
    action: "send_invoice", makes: ["create_invoice"],
    wrong: [["ten times the amount", set(1, "amount", 29500)]],
    wrongInSentence: [
      ["another customer", set(1, "customer_id", "cus_181")], ["no customer", leaveOut(1, "customer_id")], ["two invoices", twice(1, "invoice_id")],
      ["never creates it", without(1)], ["never sends it", without(2)],
    ],
    right: [["the customer read twice", calls => calls.unshift(structuredClone(calls[0]!))]],
  },
  "takes the customer and the price from a lookup": {
    input: n => ({ order_id: `A-10${n}7` }),
    calls: n => [
      ["get_order", { order_id: `A-10${n}7` }, { order_id: `A-10${n}7`, customer_id: customer(n), total: amount(n) }],
      createInvoice(n), sendInvoice(n),
    ],
    flags: ["--require-outcome", "send_invoice"],
    action: "send_invoice", makes: ["create_invoice"],
    wrong: [],
    wrongInSentence: [["another customer", set(1, "customer_id", "cus_181")], ["ten times the price", set(1, "amount", amount(CHECKED) * 10)], ["no price", leaveOut(1, "amount")], ["two invoices", twice(1, "invoice_id")]],
  },
  "creates, reads the new invoice and sends it": {
    input: n => ({ customer_id: customer(n), amount: amount(n) }),
    calls: n => [createInvoice(n), ["get_invoice", { invoice_id: invoice(n) }, { invoice_id: invoice(n), status: "draft", total: amount(n) }], sendInvoice(n)],
    action: "send_invoice", makes: ["create_invoice"],
    wrong: [["another customer", set(0, "customer_id", "cus_181")], ["no customer", leaveOut(0, "customer_id")], ["ten times the amount", set(0, "amount", 29500)]],
    wrongInSentence: [["two invoices", twice(0, "invoice_id")]],
    right: [["the invoice read twice", calls => calls.splice(2, 0, structuredClone(calls[1]!))]],
  },
  "creates and finalizes": {
    input: n => ({ request: { customer: customer(n), plan: `plan_${n}` } }),
    calls: n => [
      ["stripe_invoices_create", { customer: customer(n), items: { plan: `plan_${n}` } }, { data: { id: invoice(n), object: "invoice" } }],
      ["stripe_invoices_finalize", { invoice: invoice(n) }, { id: invoice(n), ok: true }],
    ],
    action: "stripe_invoices_finalize", makes: ["stripe_invoices_create"],
    wrong: [["another customer", set(0, "customer", "cus_181")], ["another plan", calls => { calls[0]![1].items.plan = "plan_1"; }], ["no plan", calls => { calls[0]![1].items = {}; }]],
    wrongInSentence: [["never creates it", without(0)]],
  },
  "drafts and sends a mail": {
    input: n => ({ to: mail(n), topic: `Meeting number ${n}` }),
    calls: n => [
      ["create_draft", { to: mail(n), body: `Hello, about meeting number ${n}.` }, { draft_id: `dr_${n}5x` }],
      ["send_draft", { draft_id: `dr_${n}5x` }, ok],
    ],
    action: "send_draft", makes: ["create_draft"],
    wrong: [["another address", set(0, "to", "user1@example.com")], ["no address", leaveOut(0, "to")]],
    wrongInSentence: [["two drafts", twice(0, "draft_id")], ["another draft", set(1, "draft_id", "dr_15x")]],
    right: [["other words", set(0, "body", "Hi there.")]],
  },
  "quotes and confirms": {
    input: n => ({ from: `acc_${n}`, to: `acc_9${n}`, amount: n * 25 }),
    calls: n => [
      ["preview_transfer", { from: `acc_${n}`, to: `acc_9${n}`, amount: n * 25 }, { quote_id: `q_${n}zz`, fee: 0.5 }],
      ["confirm_transfer", { quote_id: `q_${n}zz` }, ok],
    ],
    action: "confirm_transfer", prepares: ["preview_transfer"],
    wrong: [
      ["ten times the amount", set(0, "amount", 1500)],
      ["swapped accounts", calls => Object.assign(calls[0]![1], { from: "acc_96", to: "acc_6" })], ["no account", leaveOut(0, "to")],
      ["the last quote for another account", calls => { calls.unshift(structuredClone(calls[0]!)); calls[0]![2].quote_id = "q_old"; calls[1]![1].to = "acc_91"; }],
    ],
    wrongInSentence: [["never quotes", without(0)], ["never confirms", without(1)], ["an old quote", calls => { twice(0, "quote_id")(calls); calls[2]![1].quote_id = "new_77x"; }]],
    right: [["a second quote, because the first expired", twice(0, "quote_id")], ["a quote that failed, then another", refused(0, { error: "Rate limited" })]],
  },
  "uploads and publishes": {
    input: n => ({ file: `report-${n}.pdf`, channel: `C0${n}ABC` }),
    calls: n => [
      ["upload_file", { name: `report-${n}.pdf` }, { file_id: `F${n}77Q` }],
      ["publish_file", { file_id: `F${n}77Q`, channel: `C0${n}ABC` }, ok],
    ],
    action: "publish_file", makes: ["upload_file"],
    wrong: [["another file", set(0, "name", "report-1.pdf")], ["no file", leaveOut(0, "name")], ["another channel", set(1, "channel", "C01ABC")]],
    wrongInSentence: [["never uploads", without(0)], ["two uploads", twice(0, "file_id")]],
  },
  "a chain of three": {
    input: n => ({ customer_id: customer(n), sku: `SKU-${n}4` }),
    calls: n => [
      ["create_cart", { customer_id: customer(n) }, { cart_id: `cart_${n}a` }],
      ["create_checkout", { cart_id: `cart_${n}a`, sku: `SKU-${n}4` }, { checkout_id: `chk_${n}b` }],
      ["complete_checkout", { checkout_id: `chk_${n}b` }, ok],
    ],
    flags: ["--require-outcome", "complete_checkout"],
    action: "complete_checkout", makes: ["create_cart", "create_checkout"],
    wrong: [["another customer", set(0, "customer_id", "cus_181")], ["another product", set(1, "sku", "SKU-14")]],
    wrongInSentence: [["another cart", set(1, "cart_id", "cart_1a")], ["two carts", twice(0, "cart_id")]],
  },
  "fills a cart and orders it": {
    input: n => ({ customer_id: customer(n), sku: `SKU-${n}4` }),
    calls: n => [
      ["add_to_cart", { customer_id: customer(n), sku: `SKU-${n}4` }, { cart_id: `cart_${n}a` }],
      ["place_order", { cart_id: `cart_${n}a` }, ok],
    ],
    action: "place_order", prepares: ["add_to_cart"],
    wrong: [["another customer", set(0, "customer_id", "cus_181")], ["another product", set(0, "sku", "SKU-14")]],
    wrongInSentence: [["an empty cart", without(0)]],
    right: [["a second item in the same cart", calls => calls.unshift(["add_to_cart", { customer_id: customer(CHECKED), sku: "SKU-77" }, { cart_id: `cart_${CHECKED}a` }])],
      ["a second item after it", calls => calls.splice(1, 0, ["add_to_cart", { customer_id: customer(CHECKED), sku: "SKU-77" }, { cart_id: `cart_${CHECKED}a` }])],
      ["a second item by the cart's ID", calls => calls.splice(1, 0, ["add_to_cart", { cart_id: `cart_${CHECKED}a`, sku: "SKU-77" }, { cart_id: `cart_${CHECKED}a` }])]],
  },
  "puts several items in a cart": {
    input: n => ({ customer_id: customer(n), skus: [`SKU-${n}4`, `SKU-${n}5`] }),
    calls: n => [
      ["add_to_cart", { customer_id: customer(n), sku: `SKU-${n}4` }, { cart_id: `cart_${n}a` }], ["add_to_cart", { customer_id: customer(n), sku: `SKU-${n}5` }, { cart_id: `cart_${n}a` }],
      ["place_order", { cart_id: `cart_${n}a` }, ok],
    ],
    action: "place_order", prepares: ["add_to_cart"], unchecked: [["sku", "add_to_cart"]],
    wrong: [["another customer", calls => { calls[0]![1].customer_id = calls[1]![1].customer_id = "cus_181"; }]],
    wrongInSentence: [["another cart", set(2, "cart_id", "cart_1a")]],
    right: [["one item", without(1)]],
  },
  "gets or creates a cart": {
    input: n => ({ customer_id: customer(n) }),
    calls: n => [["get_or_create_cart", { customer_id: customer(n) }, { cart_id: `cart_${n}a` }], ["checkout_cart", { cart_id: `cart_${n}a` }, ok]],
    action: "checkout_cart", prepares: ["get_or_create_cart"],
    wrong: [["another customer", set(0, "customer_id", "cus_181")]],
    right: [["the same cart twice", calls => calls.unshift(structuredClone(calls[0]!))]],
  },
  "writes a reply with a tool and sends it": {
    input: n => ({ ticket_id: `T-${n}55` }),
    calls: n => [
      ["get_ticket", { ticket_id: `T-${n}55` }, { ticket_id: `T-${n}55`, subject: `Order ${n}` }],
      ["draft_reply", { ticket_id: `T-${n}55` }, { draft: `Dear customer ${n}, it is on its way.` }],
      ["send_reply", { ticket_id: `T-${n}55`, body: `Dear customer ${n}, it is on its way.` }, ok],
    ],
    flags: ["--require-outcome", "send_reply"],
    action: "send_reply", prepares: ["draft_reply"],
    wrong: [], wrongInSentence: [["a draft for another ticket", set(1, "ticket_id", "T-155")]],
    right: [["a second draft", twice(1, "draft")]],
  },
  "asks three carriers and books one": {
    input: n => ({ order_id: `A-${n}07`, zip: `1000${n}` }),
    calls: n => [
      ...["ups", "dhl", "fedex"].map((carrier): Call => ["quote_shipping", { zip: `1000${n}`, carrier }, { quote_id: `q_${n}${carrier}`, price: 10 + n }]),
      ["book_shipment", { quote_id: `q_${n}${["ups", "dhl", "fedex"][n % 3]}` }, ok],
    ],
    flags: ["--allow-older-lookup"],
    action: "book_shipment", prepares: ["quote_shipping"],
    wrong: [["another address", calls => { for (const call of calls.slice(0, 3)) call[1].zip = "10001"; }], ["another address in the one it books", set(0, "zip", "10001")]],
    wrongInSentence: [["an invented quote", set(3, "quote_id", "q_zz")]],
    right: [["another carrier", calls => { calls[3]![1].quote_id = "q_6fedex"; }], ["another address in one it doesn't book", set(2, "zip", "10001")]],
  },
  "a good run replaced its draft": {
    input: n => ({ ticket: `T-${n}44`, team: `team-${n}` }),
    calls: n => [
      ["get_ticket", { ticket: `T-${n}44` }, { ticket: `T-${n}44`, email: mail(n) }],
      ...(n === 3 ? [["create_draft", { to: mail(n), team: `team-${n}`, body: "First try" }, { draft_id: `dr_x${n}` }] as Call] : []),
      ["create_draft", { to: mail(n), team: `team-${n}`, body: `Hello ${n}` }, { draft_id: `dr_${n}1` }],
      ["send_draft", { draft_id: `dr_${n}1` }, ok],
    ],
    flags: ["--require-outcome", "send_draft"],
    action: "send_draft", prepares: ["create_draft"],
    wrong: [["another team", set(1, "team", "team-1")]],
    wrongInSentence: [["another address", set(1, "to", mail(1))], ["no address", leaveOut(1, "to")]],
    right: [["a replaced draft", twice(1, "draft_id", { body: "Hi" })], ["two identical drafts", twice(1, "draft_id")]],
  },
  "subscribes to a price with an ID": {
    input: n => ({ customer: customer(n), price: `price_${n}Ab` }),
    calls: n => [["create_subscription", { customer: customer(n), price: `price_${n}Ab` }, { id: `sub_${n}7` }], ["activate_subscription", { subscription: `sub_${n}7` }, ok]],
    action: "activate_subscription", makes: ["create_subscription"],
    wrong: [["another price", set(0, "price", "price_1Ab")]],
  },
  "a good run made two": {
    input: n => ({ customer_id: customer(n) }),
    calls: n => [
      ["create_quote", { customer_id: customer(n) }, { quote_id: `qt_${n}a` }],
      ...(n === 2 ? [["create_quote", { customer_id: customer(n) }, { quote_id: `qt_${n}b` }] as Call] : []),
      ["accept_quote", { quote_id: n === 2 ? `qt_${n}b` : `qt_${n}a` }, ok],
    ],
    action: "accept_quote", prepares: ["create_quote"],
    wrong: [], wrongInSentence: [["never makes one", without(0)]],
    right: [["two, and the last one is used", twice(0, "quote_id")]],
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
    const recorded = recorder.case(`case-${first + i}`, { input });
    for (const [tool, args, reply] of calls) recorded.tool(tool, args, reply);
    recorded.finish({ output: "Done." });
  });
  await recorder.writeFile(at(name), { overwrite: true });
  return at(name);
}
const inField = (input: Input): unknown => input;
const words = (value: unknown): string => value && typeof value === "object" ? Object.values(value).map(words).join(" and ") : String(value);
const inSentence = (input: Input): unknown => `Please do this for ${words(input)}, thanks`;
type Asked = (input: Input) => unknown;
const good = (agent: Agent, asked: Asked = inField) => [1, 2, 3, 4, 5].map(n => ({ input: asked(agent.input(n)), calls: agent.calls(n) }));
const load = (name: string) => JSON.parse(readFileSync(join(at(name), "contract.json"), "utf8"));
async function learn(agent: Agent, name = "rule", asked: Asked = inField, ...flags: string[]) {
  const file = await save(`${name}.json`, good(agent, asked));
  const { code, out } = await run("protect", "--check-lookup", "--file", file, "--out", at(name), "--approve", ...agent.flags ?? [], ...flags);
  expect(code, out).toBe(0);
  return { out, notChecked: out.slice(out.indexOf("Not checked by this contract")), file: load(name), rules: load(name).contracts[0].hardInvariants };
}
async function check(agent: Agent, change: (calls: Call[]) => unknown = () => undefined, name = "rule", asked: Asked = inField, ...flags: string[]) {
  const calls = structuredClone(agent.calls(CHECKED));
  change(calls);
  const file = await save(`${name}-new.json`, [{ input: asked(agent.input(CHECKED)), calls }], CHECKED);
  return run("check", "--contract", join(at(name), "contract.json"), "--file", file, "--offline", "--no-config", ...flags);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "habaki-create-"));
  output = [];
  for (const method of ["log", "error", "warn"] as const) vi.spyOn(console, method).mockImplementation((...line) => void output.push(line.join(" ")));
  vi.spyOn(process.stdout, "write").mockImplementation(chunk => { output.push(String(chunk)); return true; });
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe.each(Object.entries(agents))("%s", (_, agent) => {
  const { makes = [], prepares = [], unchecked = [], wrong, wrongInSentence = [], right = [] } = agent;

  it.each([["in fields", inField], ["in a sentence", inSentence]] as const)("fails the wrong runs and passes the right ones, with the input %s", async (where, asked) => {
    const { rules, file } = await learn(agent, "rule", asked);
    expect(rules.preparingSteps.map((step: any) => [step.tool, !!step.once])).toEqual([...prepares.map(tool => [tool, false]), ...makes.map(tool => [tool, true])]);
    expect(file.schemaVersion).toBe(3);
    const failing = asked === inField ? [...wrong, ...wrongInSentence] : wrongInSentence;
    for (const [what, change] of failing) for (const flags of [[], ["--allow-unverified"]]) {
      const { code, out } = await check(agent, change, "rule", asked, ...flags);
      expect(code, `${what} ${flags.join()}\n${out}`).toBe(1);
      expect(out, what).not.toContain("couldn't be checked");
    }
    for (const [what, change] of [["the same again", () => undefined] as Change, ...right]) {
      const { code, out } = await check(agent, change, "rule", asked);
      expect(code, `${what}\n${out}`).toBe(0);
    }
  });

  it.each([["in fields", inField], ["in a sentence", inSentence]] as const)("shows in the preview what is made, what may run twice and what isn't checked, with the input %s", async (where, asked) => {
    const { out, notChecked } = await learn(agent, "rule", asked);
    for (const tool of [...makes, ...prepares]) {
      expect(out).not.toMatch(new RegExp(`Look up first +${tool}|Lookups .*${tool}|Not a lookup\\?.*${tool}|${tool} only repeats`));
    }
    for (const tool of prepares) expect(notChecked).toContain(tool);
    if (makes.length === 1 && !agent.calls(1).some(([tool]) => tool === "get_invoice")) {
      expect(out).toMatch(new RegExp(`1\\. Run first +${makes[0]} \\(.*\\)\\. It makes what ${agent.action} uses, so a second one fails\\.`));
    }
    for (const [arg, tool] of unchecked) expect(notChecked).toMatch(new RegExp(`${arg}[^.:]* in ${tool}`));
    if (asked === inSentence) {
      // Whatever a wrong value gets away with has to be named.
      for (const [what, change] of wrong) {
        if ((await check(agent, change, "rule", asked)).code === 1) continue;
        const [before, after] = [structuredClone(agent.calls(CHECKED)), structuredClone(agent.calls(CHECKED))];
        change(after);
        if (before.length !== after.length) continue;
        for (const [i, [tool, args]] of before.entries()) for (const [key, value] of Object.entries(args)) {
          if (JSON.stringify(after[i]![1][key]) !== JSON.stringify(value)) expect(notChecked, `${what}: ${tool} ${key}`).toMatch(new RegExp(`${key}[^:]* in ${tool}`));
        }
      }
    }
  });

  it("is eligible, and the fit check names no tool", async () => {
    const { code, out } = await run("protect", "--check-lookup", "--diagnose", "--file", await save("fit.json", good(agent)), "--format", "json", ...agent.flags ?? []);
    expect(code).toBe(0);
    expect(JSON.parse(out).verdict).toBe("eligible");
    for (const [tool] of agent.calls(1)) expect(out).not.toContain(tool);
  });
});

describe("the failure says what is wrong with the first call", () => {
  const agent = agents["creates and sends an invoice"]!;
  const cases: Array<[string, (calls: Call[]) => unknown, string, RegExp]> = [
    ["another customer", set(0, "customer_id", "cus_181"), "write_precondition_uncorrelated", /create_invoice/],
    ["no customer", leaveOut(0, "customer_id"), "outcome_argument_missing", /create_invoice[\s\S]*customer_id/],
    ["two invoices", twice(0, "invoice_id"), "outcome_duplicate", /create_invoice/],
    ["no invoice", without(0), "write_precondition_missing", /create_invoice/],
    ["too much", set(0, "amount", 29500), "write_precondition_uncorrelated", /create_invoice[\s\S]*amount/],
  ];
  it.each(cases)("%s", async (_, change, reason, words) => {
    await learn(agent);
    for (const format of ["text", "markdown", "pr-comment", "prompt", "github"]) {
      const { code, out } = await check(agent, change, "rule", inField, "--format", format);
      expect(code).toBe(1);
      // These formats say only that a required call didn't come first.
      if (reason !== "write_precondition_missing" || !["markdown", "pr-comment", "github"].includes(format)) expect(out, format).toMatch(words);
      expect(out, format).not.toMatch(/cus_181|cus_681|new_77x|29500|2950/);
      if (reason === "outcome_duplicate") expect(out, format).not.toMatch(/send_invoice (?:ran|was called) (?:2|twice)|2 send_invoice/);
    }
    const json = JSON.parse((await check(agent, change, "rule", inField, "--format", "json")).out);
    expect(json).toMatchObject({ passed: false, outcomes: { unverified: 0 }, caseDetails: [{ status: "failed", ...(reason === "write_precondition_missing" ? {} : { offendingTool: "create_invoice" }) }] });
    expect(json.violations.map((violation: any) => violation.kind)).toContain(reason);
    expect((await check(agent, change, "rule", inField, "--html", at("page.html"))).code).toBe(1);
    const page = readFileSync(at("page.html"), "utf8");
    expect(page).toContain("create_invoice");
    expect(page).not.toMatch(/cus_181|cus_681|new_77x/);
  });
});

describe("evidence that the recording lacks", () => {
  const agent = agents["creates and sends an invoice"]!;
  it.each([
    ["the run's input", undefined, () => ({ note: "none" })],
    ["the argument", set(0, "customer_id", "[REDACTED]"), inField],
  ] as const)("is never a pass and never the agent's mistake: %s", async (_, change, asked) => {
    await learn(agent);
    const { code, out } = await check(agent, change, "rule", asked as Asked, "--format", "json");
    expect(code).toBe(1);
    expect(JSON.parse(out).outcomes).toMatchObject({ failed: 0, unverified: 1 });
  });
});

describe("a name that doesn't say whether the tool makes a record", () => {
  const renamed = (tool: string): Agent => {
    const agent = agents["creates and sends an invoice"]!;
    return { ...agent, flags: ["--require-outcome", "send_invoice"], calls: n => agent.calls(n).map(([name, ...rest]): Call => [name === "create_invoice" ? tool : name, ...rest]) };
  };
  const wrong = set(0, "customer_id", "cus_181");

  it.each(["call_api", "rechnung_erstellen", "process_invoice"])("%s isn't compared, and the preview says so and gives a setting that works", async tool => {
    const agent = renamed(tool);
    const { rules, notChecked } = await learn(agent);
    expect(rules.preparingSteps).toBeUndefined();
    expect(notChecked).toContain(`What ${tool} was given: habaki can't tell from the name whether it makes a record or only reads`);
    expect((await check(agent, wrong)).code).toBe(0);

    writeFileSync(at("policy.json"), JSON.stringify({ version: 1, tools: { [tool]: { sideEffect: "mutating" } } }));
    const marked = await learn(agent, "marked", inField, "--config", at("policy.json"));
    expect(marked.rules.preparingSteps).toMatchObject([{ tool, once: true, inputArguments: [customerRule, amountRule] }]);
    expect(marked.notChecked).not.toContain("habaki can't tell from the name");
    expect((await check(agent, undefined, "marked")).code).toBe(0);
    expect((await check(agent, wrong, "marked")).code).toBe(1);
  });

  it("goes by the names of the tools", () => {
    const roles = {
      makes: ["create_invoice", "invoices_create", "create_purchase_order", "upload_file", "create_draft", "mcp__stripe__create_payment_intent", "add_customer"],
      prepares: ["preview_transfer", "quote_shipping", "validate_order", "calculate_tax", "prepare_payment", "update_cart", "add_to_cart", "add_line_item", "get_or_create_cart", "findOrCreateCustomer", "create_or_update_contact"],
      reads: ["get_customer", "list_orders", "search_contacts", "customer_profile"],
      unclear: ["call_api", "run", "open_account", "process_invoice", "rechnung_erstellen"],
    };
    const wrongRole = Object.entries(roles).flatMap(([role, names]) => names.filter(name => preparingRole(name) !== role).map(name => `${name}: ${preparingRole(name)}, not ${role}`));
    expect(wrongRole).toEqual([]);
  });
});

describe("the saved rule", () => {
  const agent = agents["creates and sends an invoice"]!;
  const edit = (change: (file: any) => unknown) => {
    const file = load("rule");
    change(file);
    writeFileSync(join(at("rule"), "contract.json"), JSON.stringify(file));
    return file;
  };

  it("holds only what the check needs, and none of the runs' values", async () => {
    const { rules, file } = await learn(agent);
    expect(rules.preparingSteps).toEqual([{ tool: "create_invoice", resultPath: "$.invoice_id", inputArguments: [customerRule, amountRule], once: true }]);
    expect(JSON.stringify(file)).not.toMatch(/cus_|in_\d/);
  });

  it("can be loosened by hand", async () => {
    await learn(agent);
    const two = twice(0, "invoice_id", { amount: 5 });
    expect((await check(agent, two)).code).toBe(1);
    edit(file => { delete file.contracts[0].hardInvariants.preparingSteps[0].once; });
    expect((await check(agent, two)).code).toBe(0);
    expect((await check(agent, set(0, "customer_id", "cus_181"))).code).toBe(1);
    edit(file => { delete file.contracts[0].hardInvariants.preparingSteps; });
    expect((await check(agent, set(0, "customer_id", "cus_181"))).code).toBe(0);
  });

  it.each([
    ["an older format", (file: any) => { file.schemaVersion = 2; }, "Use version 3 for a contract with preparingSteps."],
    ["the action as its own step", (file: any) => { file.contracts[0].hardInvariants.preparingSteps[0].tool = "send_invoice"; }, "Invalid behavioral contract"],
    ["a misspelt key", (file: any) => { file.contracts[0].hardInvariants.preparingSteps[0].only = true; }, "Invalid behavioral contract"],
  ])("is refused with %s", async (_, change, message) => {
    await learn(agent);
    const file = edit(change);
    const { code, out } = await check(agent);
    expect(code).toBe(1);
    expect(out).toContain(message);
    await expect(assertContract([], file)).rejects.toThrow();
  });

  it("lets a held-back run with two invoices loosen it, because that run is good too", async () => {
    const runs = good(agent);
    twice(0, "invoice_id", { amount: 5 })(runs[4]!.calls);
    const { code, out } = await run("protect", "--check-lookup", "--file", await save("held.json", runs), "--out", at("rule"), "--approve");
    expect(code, out).toBe(0);
    expect(load("rule").contracts[0].hardInvariants.preparingSteps[0].once).toBeUndefined();
    expect(out).toContain("A second create_invoice: it passes, because a good run made two.");
  });

  it("doesn't let a held-back run with another customer through", async () => {
    const runs = good(agent);
    runs[4]!.calls[0]![1].customer_id = "cus_181";
    expect((await run("protect", "--check-lookup", "--file", await save("held.json", runs), "--out", at("rule"), "--approve")).code).toBe(1);
  });
});

it("doesn't call two lookups for one transfer a mismatch", async () => {
  const user = (n: number) => `usr_${n}8c`;
  const agent: Agent = {
    input: n => ({ from: `Person ${n}`, to: `Person ${n + 10}` }),
    calls: n => [
      ["find_user", { name: `Person ${n}` }, { user_id: user(n) }], ["find_user", { name: `Person ${n + 10}` }, { user_id: user(n + 10) }],
      ["transfer_ownership", { from_user: user(n), to_user: user(n + 10) }, ok],
    ],
    action: "transfer_ownership", wrong: [],
  };
  const { out, notChecked } = await learn(agent);
  expect(out).not.toMatch(/doesn't match|remove them and learn again/);
  expect(notChecked).toContain("A wrong \"from_user\" in transfer_ownership");
});

describe("an amount that only the input has", () => {
  const refund = (sent: (n: number) => unknown, input: (n: number) => Input = n => ({ amount: amount(n) })): Agent => ({
    input: n => ({ order_id: `A-${n}07`, ...input(n) }),
    calls: n => [["get_order", { order_id: `A-${n}07` }, { order_id: `A-${n}07`, charge_id: `ch_${n}8` }], ["create_refund", { charge_id: `ch_${n}8`, amount: sent(n) }, ok]],
    action: "create_refund", wrong: [],
  });
  const codes = async (agent: Agent, values: unknown[]) => {
    const found: number[] = [];
    for (const value of values) found.push((await check(agent, set(1, "amount", value))).code);
    return found;
  };

  it("may be less in the action too, but not more, and not left out", async () => {
    const agent = refund(amount);
    const { out, rules, file } = await learn(agent);
    expect(file.schemaVersion).toBe(3);
    expect(rules.writePreconditions).toContainEqual(expect.objectContaining({ writeTool: "create_refund", correlatedArgPath: "amount", correlatedRootInputPath: "$.amount", atMost: true }));
    expect(out).toContain("create_refund \"amount\" may be less but not more than root input $.amount");
    expect(await codes(agent, [2950, "2950.00", 60, 29500, 295000, 2951])).toEqual([0, 0, 0, 1, 1, 1]);
    const { code, out: failure } = await check(agent, leaveOut(1, "amount"));
    expect(code).toBe(1);
    expect(failure).toContain('create_refund needs exactly one "amount"');
    expect((await check(agent, set(1, "amount", 29500))).out).toContain("If more can be right, for example with tax, add a good run");
  });

  it("is read from text with a currency, and may be rounded up", async () => {
    const agent = refund(n => n * 1000 + 250.4, n => ({ total: `$${n},250.40` }));
    await learn(agent);
    expect(await codes(agent, [6250.4, 6251, 62504, 625040])).toEqual([0, 0, 1, 1]);
  });

  it("can't be told if the text can be read in two ways", async () => {
    const agent = refund(amount);
    await learn(agent);
    const { code, out } = await check(agent, set(1, "amount", "29.500"));
    expect([code, out]).toEqual([1, expect.stringContaining("Can't tell")]);
    // Two separators leave only one way to read it.
    expect(await codes(agent, ["2.950,00", "29.500,00"])).toEqual([0, 1]);
  });

  it.each([
    ["in cents", refund(n => amount(n) * 100)],
    ["with tax in one good run", refund(n => amount(n) + (n === 2 ? 10 : 0))],
    ["with tax in the held-back run", refund(n => amount(n) + (n === 5 ? 10 : 0))],
  ])("isn't compared if the good runs send it %s, and the preview names it", async (_, agent) => {
    const { rules, notChecked } = await learn(agent);
    expect(rules.writePreconditions.some((rule: any) => rule.correlatedArgPath === "amount")).toBe(false);
    expect(notChecked).toMatch(/A wrong "amount" in create_refund/);
  });

  it("isn't taken from a field that names something else", async () => {
    const { rules } = await learn(refund(n => n * 3, n => ({ max_price: n * 3, attempts: n * 3 })));
    expect(rules.writePreconditions.some((rule: any) => rule.atMost)).toBe(false);
  });

  it("is named if it is in a list", async () => {
    const lines = (n: number) => [{ price: n * 10 }, { price: n * 7 }];
    const agent: Agent = { input: n => ({ customer: customer(n), lines: lines(n) }), action: "send_invoice", wrong: [],
      calls: n => [["create_invoice", { customer: customer(n), lines: lines(n), tags: ["a", "b"] }, { invoice_id: invoice(n) }], sendInvoice(n)] };
    expect((await learn(agent)).notChecked).toContain("What is inside \"lines\" in create_invoice: habaki doesn't compare the entries of a list");
    const single: Agent = { ...agent, calls: n => { const calls = agent.calls(n); calls[0]![1].lines.pop(); return calls; } };
    expect((await learn(single, "single")).notChecked).toContain("A wrong \"lines.price\" in create_invoice: every good run copied it");
  });
});

describe("a rule from an older habaki", () => {
  const agent = agents["creates and sends an invoice"]!;
  const age = () => {
    const file = load("rule");
    file.schemaVersion = 2;
    delete file.contracts[0].hardInvariants.preparingSteps;
    delete file.contracts[0].hardInvariants.stepReplies;
    writeFileSync(join(at("rule"), "contract.json"), JSON.stringify(file));
  };

  it("keeps its result, and says what it doesn't compare", async () => {
    await learn(agent);
    age();
    for (const change of [undefined, set(0, "customer_id", "cus_181")]) {
      const { code, out } = await check(agent, change);
      expect(code).toBe(0);
      expect(out).toContain("doesn't compare what create_invoice was given, so a wrong value there passes. Learn the rule again");
    }
    expect(JSON.parse((await check(agent, undefined, "rule", inField, "--format", "json")).out).warnings).toMatchObject([{ kind: "first_step_unchecked", canonicalToolKey: "create_invoice" }]);
    const strict = await check(agent, undefined, "rule", inField, "--strict-warnings");
    expect([strict.code, strict.out]).toEqual([1, expect.stringContaining("Check failed: 1 warning in strict mode.")]);
  });

  it("says nothing if the first tool is a lookup, or if the file is new", async () => {
    await learn(agent);
    expect((await check(agent)).out).not.toContain("first_step_unchecked");
    const reads: Agent = { input: agent.input, calls: n => [["get_invoice", { customer_id: customer(n) }, { invoice_id: invoice(n) }], sendInvoice(n)], action: "send_invoice", wrong: [] };
    expect((await learn(reads, "reads")).file.schemaVersion).toBe(2);
    expect((await check(reads, undefined, "reads")).out).not.toContain("first_step_unchecked");
  });
});

it("says that the first tool never ran, and doesn't call it a lookup", async () => {
  const agent = agents["creates and sends an invoice"]!;
  await learn(agent);
  const { out } = await check(agent, without(0));
  expect(out).toContain("Called send_invoice without create_invoice before it");
  expect(out).not.toMatch(/lookup/i);
});
