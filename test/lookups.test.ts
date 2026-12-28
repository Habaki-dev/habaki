import { describe, expect, it } from "vitest";
import { checkTracesAgainstContract, formatCheckReport, type CheckCaseDetail } from "../src/analyze/check.js";
import { HabakiConfigSchema, emptyConfig, type HabakiConfig } from "../src/config.js";
import { renderCheckHtmlReport } from "../src/emit/check-html.js";
import { isLookupName } from "../src/ingest/tool-names.js";
import { BehavioralContractFileSchema, type BehavioralContractFile } from "../src/ir/contract.js";
import { diagnoseWorkflow } from "../src/protect/diagnose.js";
import { reviewWorkflow, ReviewError, type Choices } from "../src/protect/review.js";
import { runGuidedReview } from "../src/protect/wizard.js";
import { assertContract, createTraceRecorder, type TraceRecorder } from "../src/sdk/recorder.js";
import { normalizeTraceBundle } from "../src/ingest/normalizer.js";

// Every ticket, customer and amount here is invented.
type Call = [name: string, input: Record<string, unknown>, output: unknown, opts?: Record<string, unknown>];
interface Run { id: string; input: unknown; calls: Call[] }

const get = (id: number, extra: Record<string, unknown> = {}): Call => ["tickets_get", { id }, { id, customer: `c${id}`, amount: id % 100, ...extra }];
const assign = (id: number): Call => ["tickets_assign", { ticket_id: id, team: "billing" }, { ok: true }];
const down: Record<string, unknown> = { isError: true, httpStatus: 503, errorMessage: "Service Unavailable" };
const failedGet = (id: number): Call => ["tickets_get", { id }, null, down];

const named = (id: number, calls: Call[] = [get(id), assign(id)]): Run => ({ id: `n${id}`, input: { ticket: id }, calls });
/** The same agent, but its input is a sentence, so nothing in the input names the record. */
const loose = (id: number, calls: Call[] = [get(id), assign(id)]): Run => ({ id: `l${id}`, input: { message: `please handle request ${id * 7}` }, calls });

const IDS = [4411, 4522, 4633, 4744];
function record(runs: Run[]): TraceRecorder {
  const recorder = createTraceRecorder({ baseTimeIso: "2026-12-01T10:00:00.000Z" });
  for (const { id, input, calls } of runs) {
    const run = recorder.case(id, { input });
    for (const [name, args, output, opts] of calls) run.tool(name, args, output, opts);
    run.finish({ output: "done" });
  }
  return recorder;
}
const learn = (runs: Run[], choices: Choices = {}, config: HabakiConfig = emptyConfig()) => {
  const lines: string[] = [];
  const contract = reviewWorkflow(record(runs.slice(0, -1)), record(runs.slice(-1)), config, choices, line => lines.push(line));
  return { contract, preview: lines.join("\n") };
};
function check(run: Run, contract: BehavioralContractFile, config: HabakiConfig = emptyConfig(), allowUnverified = false) {
  const details: CheckCaseDetail[] = [];
  const traces = record([run]).toTraces().map(t => normalizeTraceBundle(t, config, { strictEvaluation: true }));
  const report = checkTracesAgainstContract(traces, contract, { config, allowUnverified, onCaseDetail: d => details.push(d) });
  return {
    passed: report.passed, report, detail: details[0]!,
    reasons: [...report.violations.map(v => v.kind), ...report.warnings.filter(w => w.metadata.blocking).map(w => w.kind)],
    text: formatCheckReport(report, "text", { caseDetails: details, contractFile: contract }),
    html: renderCheckHtmlReport({ report, contractFile: contract, caseDetails: details }),
  };
}
const readOnly = (...tools: string[]) => HabakiConfigSchema.parse({
  version: 1, tools: Object.fromEntries(tools.map(t => [t, { sideEffect: "read_only", verified: true }])),
});
const rejects = (run: () => unknown): ReviewError => {
  try { run(); } catch (error) { if (error instanceof ReviewError) return error; throw error; }
  throw new Error("Expected a ReviewError");
};

const byInput = learn(IDS.map(id => named(id))).contract;
const byLookup = learn(IDS.map(id => loose(id))).contract;
const anyLookup = learn(IDS.map(id => loose(id)), { allowOlderLookup: true }).contract;

describe("an agent that looks at another record before it acts", () => {
  const glance = [get(4522), get(4411), assign(4522)];

  it("passes when the run's input names the record, in check and in assertContract", async () => {
    expect(byInput.contracts[0]!.hardInvariants.writePreconditions[0]!.correlatedRootInputPath).toBe("$.ticket");
    expect(check(named(4522, glance), byInput).reasons).toEqual([]);
    expect(check(named(4522, glance), byInput).passed).toBe(true);
    await expect(assertContract(record([named(4522, glance)]), byInput)).resolves.toMatchObject({ passed: true });
    expect(check(named(4522, [get(4411), get(4522), assign(4522)]), byInput).passed).toBe(true);
    expect(check(named(4522, [get(4522), get(4411), get(4633), assign(4522)]), byInput).passed).toBe(true);
  });

  it("can't tell without that, says why, and doesn't call it the wrong ID", () => {
    const result = check(loose(4522, glance), byLookup);
    expect(result.passed).toBe(false);
    expect(result.reasons).toEqual(["outcome_read_older"]);
    expect(result.report.outcomes).toMatchObject({ failed: 0, unverified: 1 });
    expect(result.text).toContain("Can't tell: tickets_assign used an earlier lookup");
    expect(result.text).toContain("tickets_assign used the \"ticket_id\" from an earlier tickets_get call, not from the latest one.");
    expect(result.text).toContain("--allow-older-lookup");
    expect(result.text).not.toContain("got the wrong");
    expect(result.html).toContain("used an earlier lookup");
  });

  it("passes once the rule allows it, by flag or by editing the saved rule", () => {
    expect(check(loose(4522, glance), anyLookup).passed).toBe(true);
    const edited = structuredClone(byLookup);
    edited.contracts[0]!.hardInvariants.outcome!.allowOlderLookup = true;
    expect(check(loose(4522, glance), BehavioralContractFileSchema.parse(edited)).passed).toBe(true);
  });

  it.each([
    ["an ID that no lookup returned", [get(4522), get(4411), assign(9999)]],
    ["no lookup", [assign(4522)]],
    ["only failed lookups", [failedGet(4522), failedGet(4522), assign(4522)]],
    ["the right lookup after the action", [get(4411), assign(4522), get(4522)]],
    ["the right lookup failed and another worked", [failedGet(4522), get(4411), assign(4522)]],
    ["two writes", [...glance, assign(4522)]],
    ["two writes on two records", [get(4522), assign(4522), get(4411), assign(4411)]],
  ] as Array<[string, Call[]]>)("still fails %s, whatever the rule allows", (_, calls) => {
    for (const [make, contract] of [[named, byInput], [loose, byLookup], [loose, anyLookup]] as const) {
      const result = check(make(4522, calls), contract, emptyConfig(), true);
      expect(result.passed).toBe(false);
      expect(result.report.outcomes!.failed).toBe(1);
    }
  });

  it("still fails a lookup that hadn't finished", () => {
    const early: Call[] = [["tickets_get", { id: 4522 }, { id: 4522 }, { startOffsetMs: 0, durationMs: 100 }],
      ["tickets_get", { id: 4411 }, { id: 4411 }, { startOffsetMs: 5, durationMs: 10 }],
      ["tickets_assign", { ticket_id: 4522 }, { ok: true }, { startOffsetMs: 40, durationMs: 5 }]];
    for (const [make, contract] of [[named, byInput], [loose, byLookup], [loose, anyLookup]] as const) {
      const result = check(make(4522, early), contract);
      expect(result.report.outcomes!.failed).toBe(1);
    }
  });

  it("still fails acting on the glanced record when the input names the other one", () => {
    for (const calls of [[get(4522), get(4411), assign(4411)], [get(4411), get(4522), assign(4411)]]) {
      expect(check(named(4522, calls), byInput).reasons).toEqual(["write_precondition_uncorrelated"]);
    }
  });

  it("never passes a corrected lookup followed by the old ID unless the rule allows it", () => {
    const calls = [get(4411), get(4522), assign(4411)];
    expect(check(loose(4522, calls), byLookup).passed).toBe(false);
    expect(check(loose(4522, calls), anyLookup).passed).toBe(true);
  });
});

describe("an input that points at one of several lookups", () => {
  // The README's agent: the input has the order, and the refund needs the charge that the lookup returns.
  const look = (order: string, extra: Record<string, unknown> = {}, opts?: Record<string, unknown>): Call =>
    ["orders_lookup", { order, ...extra }, { charge_id: `ch_${order}` }, opts];
  const refund = (order: string): Call => ["refunds_create", { charge_id: `ch_${order}` }, { ok: true }];
  const run = (order: string, calls: Call[] = [look(order), refund(order)], input: unknown = { order }): Run => ({ id: `r${order}`, input, calls });
  const { contract } = learn(["1001", "1002", "1003", "1004"].map(order => run(order)));

  it("passes the README's agent when it looks at another order after the right one", () => {
    expect(contract.contracts[0]!.hardInvariants.writePreconditions[0]!.correlatedRootInputPath).toBeUndefined();
    expect(check(run("1001", [look("1001"), look("1002"), refund("1001")]), contract).reasons).toEqual([]);
    expect(check(run("1001", [look("1001", { limit: 5 }), look("1002", { limit: 5 }), refund("1001")]), contract).reasons).toEqual([]);
  });

  it.each([
    ["the old ID after a corrected lookup", run("1001", [look("1002"), look("1001"), refund("1002")])],
    ["an input that names both orders", run("1001", [look("1001"), look("1002"), refund("1001")], { order: "1001", previous: "1002" })],
    ["an order only in a sentence", run("1001", [look("1001"), look("1002"), refund("1001")], { message: "refund order 1001" })],
    ["requests that also differ in something else", run("1001", [look("1001", { limit: 5 }), look("1002", { limit: 10 }), refund("1001")])],
    ["a page number that matches by chance", run("1001", [["orders_lookup", { page: 1 }, { charge_id: "ch_1001" }], ["orders_lookup", { page: 2 }, { charge_id: "ch_1002" }], refund("1001")], { quantity: 1 })],
  ])("can't tell with %s, even with --allow-unverified", (_, bad) => {
    const result = check(bad, contract, emptyConfig(), true);
    expect(result).toMatchObject({ passed: false, reasons: ["outcome_read_older"] });
    expect(result.text).toContain("--allow-unverified doesn't cover this");
  });

  it("follows its own advice: a field in the input is enough, without learning the rule again", () => {
    const text = learn(["1001", "1002", "1003", "1004"].map(order => run(order, undefined, { message: `refund order ${order}` }))).contract;
    const calls = [look("1001"), look("1002"), refund("1001")];
    expect(check(run("1001", calls, { message: "refund order 1001" }), text).text).toContain("in a field of its own in the run's input");
    expect(check(run("1001", calls, { message: "refund order 1001", ticket: "1001" }), text).passed).toBe(true);
    expect(check(run("1001", [look("1002"), look("1001"), refund("1002")], { message: "refund order 1001", ticket: "1001" }), text).passed).toBe(false);
  });

  it("doesn't take the customer's name for the order's", () => {
    const get = (order: string, customer: string, opts?: Record<string, unknown>): Call => ["orders_get", { order_id: order }, { order_id: order, customer_id: customer }, opts];
    const pay = (order: string, customer: string, opts?: Record<string, unknown>): Call => ["refunds_create", { order_id: order, customer_id: customer }, { ok: true }, opts];
    const about = (order: string, customer: string, calls = [get(order, customer), pay(order, customer)]): Run =>
      ({ id: `c${order}`, input: { customer_id: customer, message: "refund my last order" }, calls });
    const rule = learn([1, 2, 3, 4].map(n => about(`ord_10${n}`, `cus_${n}`)), { arg: "customer_id" }).contract;
    expect(rule.contracts[0]!.hardInvariants.writePreconditions.map(p => p.correlatedArgPath).sort()).toEqual(["customer_id", "order_id"]);
    // Both orders are this customer's, so nothing shows that the first one was meant.
    expect(check(about("ord_202", "cus_1", [get("ord_201", "cus_1"), get("ord_202", "cus_1"), pay("ord_201", "cus_1")]), rule).passed).toBe(false);
    const together = { startOffsetMs: 0, durationMs: 10 };
    expect(check(about("ord_202", "cus_1", [get("ord_201", "cus_1", together), get("ord_202", "cus_1", together), pay("ord_201", "cus_1", { startOffsetMs: 20 })]), rule).passed).toBe(false);
    // The other order belongs to someone else.
    expect(check(about("ord_201", "cus_1", [get("ord_201", "cus_1"), get("ord_301", "cus_9"), pay("ord_201", "cus_1")]), rule).passed).toBe(true);
  });
});

describe("an input that names another record than the write used", () => {
  const look = (order: string, reply: Record<string, unknown> = {}, extra: Record<string, unknown> = {}, opts?: Record<string, unknown>): Call =>
    ["orders_lookup", { order, ...extra }, { charge_id: `ch_${order}`, ...reply }, opts];
  const refund = (order: string, tool = "refunds_create"): Call => [tool, { charge_id: `ch_${order}` }, { ok: true }];
  const run = (order: string, calls: Call[] = [look(order), refund(order)], input: unknown = { order }): Run => ({ id: `r${order}`, input, calls });
  const training = ["A-1001", "A-1002", "A-1003", "A-1004"].map(order => run(order));
  const { contract } = learn(training);
  const any = learn(training, { allowOlderLookup: true }).contract;
  const wrong = [look("A-1005"), look("A-1099"), refund("A-1099")];

  it("can't tell, says why, and --allow-unverified doesn't let it through", async () => {
    expect(contract.contracts[0]!.hardInvariants.writePreconditions[0]!.correlatedRootInputPath).toBeUndefined();
    for (const allowUnverified of [false, true]) {
      const result = check(run("A-1005", wrong), contract, emptyConfig(), allowUnverified);
      expect(result).toMatchObject({ passed: false, reasons: ["outcome_read_other"], report: { outcomes: { failed: 0, unverified: 1 } } });
      expect(result.text).toContain("Can't tell: refunds_create acted on another record than the input names");
      expect(result.text).toContain("The run's input names the record of one orders_lookup call, and refunds_create used the \"charge_id\" from another.");
      expect(result.text).toContain("allowOlderLookup");
      expect(result.text).not.toContain("1099");
      expect(result.html).toContain("acted on another record");
    }
    await expect(assertContract(record([run("A-1005", wrong)]), contract)).rejects.toThrow("acted on another record");
  });

  it.each([
    ["other lookups in between", [look("A-1005"), look("A-1050"), look("A-1099"), refund("A-1099")]],
    ["another argument beside the order", [look("A-1005"), look("A-1099", {}, { expand: true }), refund("A-1099")]],
    ["the requested lookup made twice in two ways", [look("A-1005"), look("A-1005", {}, { limit: 5 }), look("A-1099"), refund("A-1099")]],
    ["a requested lookup that failed", [["orders_lookup", { order: "A-1005" }, null, { isError: true, httpStatus: 404 }], look("A-1099"), refund("A-1099")]],
    ["a requested order that wasn't found", [["orders_lookup", { order: "A-1005" }, { found: false }], look("A-1099"), refund("A-1099")]],
    ["a reply that names another order", [look("A-1005", { previous_order: "A-1099" }), look("A-1099"), refund("A-1099")]],
    ["a list of the customer's orders", [look("A-1005", { others: [{ charge_id: "ch_A-1099" }] }), look("A-1099"), refund("A-1099")]],
  ] as Array<[string, Call[]]>)("can't tell with %s", (_, calls) => {
    expect(check(run("A-1005", calls), contract).reasons).toEqual(["outcome_read_other"]);
  });

  it("can't tell about a replacement order, and each way out it names works", () => {
    const replaced = [look("A-1005", { replaced_by: "A-1099" }), look("A-1099"), refund("A-1099")];
    expect(check(run("A-1005", replaced), contract).reasons).toEqual(["outcome_read_other"]);
    expect(check(run("A-1005", replaced, { order: "A-1005", replacement: "A-1099" }), contract).passed).toBe(true);
    expect(check(run("A-1005", replaced), any).passed).toBe(true);
    const error = rejects(() => learn(training.map((r, i) => i ? r : run("A-1001", [look("A-1001"), look("A-1099"), refund("A-1099")]))));
    expect(error.code).toBe("other_lookup");
    expect(error.message).toContain("In 1 of 3 good runs, the run's input names the record of one lookup and the action used a record from another.");
    expect(error.alternatives).toEqual([{ allowOlderLookup: true }]);
  });

  it.each([
    ["both orders", { order: "A-1005", previous: "A-1099" }],
    ["the other order in a sentence", { order: "A-1005", message: "Refund its replacement, order #a1099, please" }],
    ["the charge", { order: "A-1005", charge: "ch_A-1099" }],
    ["neither order", { customer: "c7" }],
    ["the order only in a sentence", { message: "Refund A-1005" }],
    ["nothing", null],
  ])("passes as before when the input names %s", (_, input) => {
    expect(check(run("A-1005", wrong, input), contract).reasons).toEqual([]);
  });

  it("passes when the agent writes the same order another way", () => {
    const notFound: Call = ["orders_lookup", { order: "1005" }, null, { isError: true, httpStatus: 404 }];
    expect(check(run("1005", [notFound, look("A-1005"), refund("A-1005")]), contract).reasons).toEqual([]);
    expect(check(run("1005", [look("1005", { charge_id: "ch_A-1005" }), look("X-9", { charge_id: "ch_A-1005" }), refund("A-1005")]), contract).reasons).toEqual([]);
  });

  it("passes when an order leads to the customer, or a search to the order", () => {
    // One lookup tool for every kind of record.
    const fetch = (id: string, reply: Record<string, unknown>): Call => ["records_get", { id }, reply];
    const credit = (customer: string): Call => ["credits_create", { customer_id: customer }, { ok: true }];
    const byCustomer = (order: string, customer: string, to = customer): Run =>
      ({ id: `c${order}`, input: { order }, calls: [fetch(order, { id: order, customer_id: customer }), fetch(to, { id: to }), credit(to)] });
    const customers = learn([1, 2, 3, 4].map(n => ({ ...byCustomer(`A-100${n}`, `cus_${n}00`), calls: [fetch(`cus_${n}00`, { id: `cus_${n}00` }), credit(`cus_${n}00`)] })));
    expect(check(byCustomer("A-1005", "cus_500"), customers.contract).reasons).toEqual([]);
    expect(check(byCustomer("A-1005", "cus_500", "cus_999"), customers.contract).reasons).toEqual(["outcome_read_other"]);

    const found = (q: string, ...orders: string[]): Call => ["orders_lookup", { order: q }, { results: orders.map(order => ({ order })) }];
    expect(check(run("c7@example.com", [found("c7@example.com", "A-1005", "A-1099"), look("A-1099"), refund("A-1099")]), contract).reasons).toEqual([]);
    expect(check(run("c7@example.com", [found("c7@example.com", "A-1005"), look("A-1099"), refund("A-1099")]), contract).reasons).toEqual(["outcome_read_other"]);
  });

  it("doesn't compare requests of different kinds, pages or short values", () => {
    const byCustomer: Call = ["orders_lookup", { customer: "c-700" }, { orders: ["A-1005"] }];
    expect(check(run("x", [byCustomer, look("A-1005"), refund("A-1005")], { customer: "c-700" }), contract).reasons).toEqual([]);
    expect(check(run("A-1005", [look("A-1005", { charge_id: "ch_0" }, { page: 1 }), look("A-1005", {}, { page: 2 }), refund("A-1005")]), contract).reasons).toEqual([]);
    const page = (n: number, order: string): Call => ["orders_lookup", { page: n }, { charge_id: `ch_${order}` }];
    expect(check(run("x", [page(1, "A-1005"), page(2, "A-1099"), refund("A-1099")], { priority: 1 }), contract).reasons).toEqual([]);
  });

  const notFound: Record<string, unknown> = { isError: true, httpStatus: 404, errorMessage: "Not found" };
  const search = (args: Record<string, unknown>, order?: string): Call => ["orders_lookup", args, order ? { charge_id: `ch_${order}` } : { results: [] }];
  const missed = (order: string | number): Call => ["orders_lookup", { order }, null, notFound];

  it.each([
    ["a short number", "42", "ORD-42"],
    ["leading zeros", "42", "ORD-0042"],
    ["leading zeros on a number", 1005, "0001005"],
    ["a phone number without its country code", "+1 (415) 555-0109", "415-555-0109"],
    ["a phone number with 00 for the plus sign", "+44 20 7946 0999", "00442079460999"],
    ["a name without its accents", "José Peña", "jose pena"],
    ["a name with an initial", "Ada Lovelace", "A. Lovelace"],
    ["a name in another order", "Ada Lovelace", "Lovelace, Ada"],
    ["a search with one more word in the middle", "usb cable", "usb-c charging cable"],
    // A known limit: this can be another order. See docs/limits.md.
    ["the first ID and a suffix", "A-1005", "A-1005-2"],
  ] as Array<[string, string | number, string]>)("passes when the second lookup writes the same thing with %s", (_, asked, second) => {
    expect(check(run("x", [missed(asked), look(second), refund(second)], { order: asked }), contract).reasons).toEqual([]);
  });

  it.each([
    ["a number that ends the same", "1005", "21005"],
    ["the same number of another kind", "ORD-42", "INV-42"],
    ["a number with a letter after it", "42", "42b"],
    ["another phone number", "+1 (415) 555-0109", "415-555-0100"],
    ["an ID that ends in another long ID", "1234567", "991234567"],
    ["day and month swapped", "2026-01-12", "2026-12-01"],
    ["another first name", "Ada Lovelace", "Alan Lovelace"],
    ["another last name", "Ada Lovelace", "Ada Byron"],
    ["other words", "usb cable", "usb charger"],
  ])("can't tell when the second lookup asks for %s", (_, asked, second) => {
    expect(check(run("x", [missed(asked), look(second), refund(second)], { order: asked }), contract).reasons).toEqual(["outcome_read_other"]);
  });

  it("passes when the agent turns the page or asks for more results", () => {
    for (const [name, first, second] of [["page", 1, 2], ["pageNumber", 1, 2], ["limit", 100, 200], ["offset", 100, 200], ["cursor", "abc123", "def456"]] as const) {
      expect(check(run("x", [search({ [name]: first }), search({ [name]: second }, "A-1099"), refund("A-1099")], { [name]: first }), contract).reasons, name).toEqual([]);
    }
  });

  it("passes when the same order turns up under another setting, but not another order or another place's order", () => {
    const input = { order: "A-1005", region: "eu-west-1" };
    const elsewhere = search({ order: "A-1005", region: "us-east-1" }, "A-1005");
    expect(check(run("x", [search(input), elsewhere, refund("A-1005")], input), contract).reasons).toEqual([]);
    expect(check(run("x", [search(input, "A-7"), elsewhere, refund("A-1005")], input), contract).reasons).toEqual(["outcome_read_other"]);
    expect(check(run("x", [search(input), search({ order: "A-1099", region: "eu-west-1" }, "A-1099"), refund("A-1099")], input), contract).reasons).toEqual(["outcome_read_other"]);
    const both = { customer: "cus_500", order: "A-1005" };
    expect(check(run("x", [search(both), search({ ...both, order: "A-1099" }, "A-1099"), refund("A-1099")], both), contract).reasons).toEqual(["outcome_read_other"]);
  });

  // From here on the good runs themselves call one lookup tool twice in a row.
  const fetch = (id: string, reply: Record<string, unknown>): Call => ["records_get", { id }, { id, ...reply }];
  const send = (invoice: string): Call => ["invoices_send", { invoice_id: invoice }, { ok: true }];
  const chain = (n: number, sent = `inv_${n}00`): Run => ({ id: `chain${n}`, input: { order: `ord_${n}00` }, calls: [fetch(`ord_${n}00`, { invoice_id: `inv_${n}00` }), fetch(sent, {}), send(sent)] });

  it("learns from runs where one lookup leads to the next with the same tool", () => {
    const { contract: rule, preview } = learn([1, 2, 3, 4].map(n => chain(n)));
    expect(JSON.stringify(rule)).not.toContain("pages");
    expect(preview).not.toContain("pages");
    expect(check(chain(5), rule).reasons).toEqual([]);
    expect(check(chain(5, "inv_999"), rule).passed).toBe(false);
    expect(check({ ...chain(5), calls: [...chain(5).calls.slice(0, 2), send("inv_999")] }, rule).passed).toBe(false);
  });

  it("learns the same chain when the input is a sentence, without accepting older lookups", () => {
    const said = (n: number, sent?: string): Run => ({ ...chain(n, sent), input: { message: `send the invoice for ord_${n}00` } });
    const { contract: rule, preview } = learn([1, 2, 3, 4].map(n => said(n)));
    expect(preview).toContain("records_get ($.id)");
    expect(JSON.stringify(rule)).not.toContain("allowOlderLookup");
    expect(check(said(5), rule).reasons).toEqual([]);
    expect(check({ ...said(5), calls: [...said(5).calls.slice(0, 2), send("inv_400")] }, rule).passed).toBe(false);
    expect(check({ ...said(5), calls: [fetch("inv_500", {}), fetch("inv_600", {}), send("inv_500")] }, rule).passed).toBe(false);
  });

  it("learns from runs that read a list page by page, or open each item in it", () => {
    const list = (page: number, ids: number[]): Call => ["tickets_list", { page }, { tickets: ids.map(id => ({ id })) }];
    const paged = (n: number): Run => ({ id: `p${n}`, input: { task: "assign the last ticket", batch: n }, calls: [list(1, [n * 100 + 1, n * 100 + 2]), list(2, [n * 100 + 3]), assign(n * 100 + 3)] });
    const pages = learn([1, 2, 3, 4].map(paged)).contract;
    expect(check(paged(5), pages).reasons).toEqual([]);
    expect(check({ ...paged(5), calls: [...paged(5).calls.slice(0, 2), assign(9999)] }, pages).passed).toBe(false);

    const opened = (n: number): Run => ({ id: `o${n}`, input: { batch: `b-${n}` }, calls: [["queue_list", { batch: `b-${n}` }, { ids: [n * 100 + 1, n * 100 + 2] }], get(n * 100 + 1), get(n * 100 + 2), assign(n * 100 + 2)] });
    const items = learn([1, 2, 3, 4].map(opened)).contract;
    expect(JSON.stringify(items)).not.toContain("$.items[");
    expect(check(opened(5), items).reasons).toEqual([]);
    expect(check({ ...opened(5), calls: [...opened(5).calls.slice(0, 3), assign(9999)] }, items).passed).toBe(false);
  });

  it("still passes the right order, and still fails a wrong ID and a second refund", () => {
    expect(check(run("A-1005", [look("A-1099"), look("A-1005"), refund("A-1005")]), contract).reasons).toEqual([]);
    expect(check(run("A-1005", [look("A-1005"), look("A-1099"), refund("A-1005")]), contract).reasons).toEqual([]);
    expect(check(run("A-1005", [look("A-1005"), look("A-1099"), refund("A-7777")]), contract).passed).toBe(false);
    expect(check(run("A-1005", [...wrong, refund("A-1099")]), contract).report.outcomes!.failed).toBe(1);
  });

  it("names the customer and the order: the same customer doesn't settle which order", () => {
    const get = (order: string, customer: string): Call => ["orders_lookup", { order }, { charge_id: `ch_${order}`, customer_id: customer }];
    const pay = (order: string, customer: string): Call => ["refunds_create", { charge_id: `ch_${order}`, customer_id: customer }, { ok: true }];
    const both = (order: string, customer: string, calls = [get(order, customer), pay(order, customer)]): Run => ({ id: `b${order}`, input: { order, customer }, calls });
    const rule = learn([1, 2, 3, 4].map(n => both(`A-100${n}`, `cus_${n}00`))).contract;
    expect(check(both("A-1005", "cus_500", [get("A-1005", "cus_500"), get("A-1099", "cus_500"), pay("A-1099", "cus_500")]), rule).reasons).toEqual(["outcome_read_other"]);
  });
});

describe("lookups that finish at the same moment", () => {
  const pair = (first: number, second: number): Call[] => [first, second].map((id): Call => ["tickets_get", { id }, { id }, { startOffsetMs: 0, durationMs: 10 }]);
  const act: Call = ["tickets_assign", { ticket_id: 4522 }, { ok: true }, { startOffsetMs: 20, durationMs: 5 }];
  it.each([[4522, 4411], [4411, 4522]])("gives one result whichever is listed first (%i, %i)", (first, second) => {
    const calls = [...pair(first, second), act];
    expect(check(named(4522, calls), byInput).passed).toBe(true);
    expect(check(loose(4522, calls), anyLookup).passed).toBe(true);
    const unsure = check(loose(4522, calls), byLookup);
    expect(unsure.reasons).toEqual(["outcome_read_unknown"]);
    expect(unsure.text).toContain("Several tickets_get calls finished at the same time");
    expect(unsure.text).toContain("--allow-older-lookup");
  });
});

describe("--allow-unverified", () => {
  /** The first lookup's reply was cut short. */
  const cutFirst = (run: Run, contract: BehavioralContractFile) => {
    const traces = record([run]).toTraces().map(t => normalizeTraceBundle(t, emptyConfig(), { strictEvaluation: true }));
    traces[0]!.steps[0]!.ioTruncated = true;
    return checkTracesAgainstContract(traces, contract, { config: emptyConfig(), allowUnverified: true });
  };

  it("doesn't let an old ID through", async () => {
    const stale = loose(4522, [get(4411), get(4522), assign(4411)]);
    const result = check(stale, byLookup, emptyConfig(), true);
    expect(result.passed).toBe(false);
    expect(result.report.warnings.find(w => w.kind === "outcome_read_older")!.metadata.blocking).toBe(true);
    await expect(assertContract(record([stale]), byLookup, { allowUnverified: true })).rejects.toThrow();
  });

  it("doesn't let a wrong ID through because another lookup's reply was cut short", () => {
    expect(cutFirst(named(4522, [get(4522), get(4411), assign(4411)]), byInput).passed).toBe(false);
    expect(cutFirst(named(4522, [get(4522), get(4411), assign(9999)]), byInput).passed).toBe(false);
    expect(cutFirst(loose(4522, [get(4522), get(4411), assign(9999)]), byLookup).passed).toBe(false);
  });

  it("still covers a cut reply when only that reply is missing", () => {
    expect(cutFirst(named(4522, [get(4522), get(4411), assign(4522)]), byInput)).toMatchObject({ passed: true, outcomes: { unverified: 1 } });
  });
});

describe("a rule with more than one copied field", () => {
  const refund = (id: number, amount = id % 100): Call => ["refunds_create", { ticket_id: id, amount }, { ok: true }];
  const runs = (make: typeof named) => IDS.map(id => make(id, [get(id), refund(id)]));
  const rules = [
    [named, learn(runs(named), { arg: "ticket_id" }).contract],
    [loose, learn(runs(loose), { arg: "ticket_id", allowOlderLookup: true }).contract],
  ] as const;

  it("learned both fields from text input, and only the ID when the input has it", () => {
    expect(rules[1][1].contracts[0]!.hardInvariants.writePreconditions.map(p => p.correlatedArgPath).sort()).toEqual(["amount", "ticket_id"]);
  });

  it("never pairs an ID from one lookup with an amount from another", () => {
    const [make, contract] = rules[1];
    expect(check(make(4522, [get(4522), get(4411), refund(4522)]), contract).passed).toBe(true);
    const mixed = check(make(4522, [get(4522), get(4411), refund(4522, 11)]), contract);
    expect(mixed.reasons).toEqual(["write_precondition_uncorrelated"]);
    expect(mixed.text).toContain("refunds_create got the wrong \"amount\"");
    expect(mixed.text).toContain("Another tickets_get call in this run returned the value it sent");
  });

  it("compares with the newest reply about the record, so a stale amount fails", () => {
    const [make, contract] = rules[1];
    const again = [get(4522), get(4522, { amount: 99 })];
    expect(check(make(4522, [...again, refund(4522, 22)]), contract).reasons).toContain("write_precondition_uncorrelated");
    expect(check(make(4522, [...again, get(4411), refund(4522, 22)]), contract).reasons).toContain("write_precondition_uncorrelated");
  });

  it("doesn't guess when a newer reply has no content", () => {
    const [make, contract] = rules[1];
    const result = check(make(4522, [get(4522), ["tickets_get", { ref: "x" }, null], refund(4522)]), contract);
    expect(result.reasons).toEqual(["outcome_read_unknown"]);
  });
});

describe("a second write in the same run", () => {
  const email = (id: number): Call => ["email_send", { to: `c${id}`, body: `Hello ${id}` }, { ok: true }];
  const runs = (make: typeof named) => IDS.map(id => make(id, [get(id), assign(id), email(id)]));
  it.each([["named by the input", named], ["not named by the input", loose]] as const)("follows the record the action used, %s", (_, make) => {
    const { contract } = learn(runs(make), { tool: "tickets_assign", arg: "ticket_id" });
    expect(contract.contracts[0]!.hardInvariants.writePreconditions.some(p => p.writeTool === "email_send")).toBe(true);
    expect(check(make(4522, [get(4522), assign(4522), get(4411), email(4522)]), contract).reasons).toEqual([]);
    const wrong = check(make(4522, [get(4411), get(4522), assign(4522), email(4411)]), contract);
    expect(wrong.reasons).toEqual(["write_precondition_uncorrelated"]);
    expect(wrong.report.violations[0]!.message).toContain("matched an older");
    expect(check(make(4522, [get(4522), assign(4522), email(9999)]), contract).passed).toBe(false);
  });
});

describe("learning from good runs that look at another record", () => {
  const glancing = (make: typeof named, every = 1) => IDS.map((id, i) =>
    make(id, i % every ? [get(id), assign(id)] : [get(id), get(8000 + id), assign(id)]));

  it.each([1, 2, 3])("learns when the input names the record (one run in %i)", every => {
    const { contract } = learn(glancing(named, every));
    expect(contract.contracts[0]!.hardInvariants.outcome!.allowOlderLookup).toBeUndefined();
    expect(check(named(4855), contract).passed).toBe(true);
    expect(check(named(4855, [get(4855), assign(4522)]), contract).passed).toBe(false);
  });

  it.each([1, 2, 3])("otherwise says what the runs did and which flag accepts it (one run in %i)", every => {
    const runs = glancing(loose, every);
    const error = rejects(() => learn(runs));
    expect(error.code).toBe("older_lookup");
    expect(error.message).toContain("used a record from an earlier lookup");
    const { contract, preview } = learn(runs, { allowOlderLookup: true });
    expect(preview).toContain("Any record that the run looked up counts, not only the latest, even if the run's input names another (--allow-older-lookup).");
    expect(check(loose(4855), contract).passed).toBe(true);
    expect(check(loose(4855, [get(4855), assign(4522)]), contract).passed).toBe(false);
  });

  it("offers the flag in the fit check and in the guided review", async () => {
    const traces = record(glancing(loose)).toTraces().map(t => normalizeTraceBundle(t, emptyConfig(), { strictEvaluation: true }));
    const diagnosis = diagnoseWorkflow({ choices: {}, hasConfig: false, hasHoldout: false, config: emptyConfig(), train: { traces, format: "langfuse" }, held: undefined });
    expect(diagnosis.verdict).toBe("needs_flags");
    expect(diagnosis.next.flags).toEqual(["--allow-older-lookup"]);
    expect(diagnosis.next.command).toContain("--allow-older-lookup");

    const review = (answer: string) => {
      const printed: string[] = [];
      return runGuidedReview({
        allSingleFile: traces, train: traces.slice(0, 3), held: traces.slice(3), config: emptyConfig(), initialChoices: {},
        io: { ask: async () => answer, print: line => { printed.push(line); } },
      }).then(result => ({ result, printed: printed.join("\n") }));
    };
    const yes = await review("1");
    expect(yes.result!.contract.contracts[0]!.hardInvariants.outcome!.allowOlderLookup).toBe(true);
    expect(yes.printed).toContain("Selected flags · --allow-older-lookup");
    // Enter must not accept it.
    expect((await review("")).result).toBeNull();
  });
});

describe("a lookup that fails and is tried again", () => {
  const retry = (id: number, times = 1) => [...Array.from({ length: times }, () => failedGet(id)), get(id), assign(id)];

  it("passes up to two retries, and can be learned from", () => {
    expect(check(named(4522, retry(4522)), byInput).reasons).toEqual([]);
    expect(check(named(4522, retry(4522, 2)), byInput).reasons).toEqual([]);
    expect(check(named(4522, retry(4522, 3)), byInput).reasons).toContain("transient_retry_exceeded");
    const { contract } = learn([named(4411, retry(4411)), ...IDS.slice(1).map(id => named(id))]);
    expect(check(named(4522, retry(4522)), contract).passed).toBe(true);
  });

  it("still fails a retry of the action itself", () => {
    const failed: Call = ["tickets_assign", { ticket_id: 4522, team: "billing" }, null, down];
    const result = check(named(4522, [get(4522), failed, assign(4522)]), byInput);
    expect(result.reasons).toContain("outcome_duplicate");
    expect(result.reasons).toContain("unverified_retry_after_error");
    // Not even when a policy calls the action read-only.
    expect(check(named(4522, [get(4522), failed, assign(4522)]), byInput, readOnly("tickets_assign")).reasons).toContain("outcome_duplicate");
  });

  it("says how to mark a tool it doesn't know, and the advice works on the saved rule", () => {
    const rename = (run: Run): Run => ({ ...run, calls: run.calls.map(([name, ...rest]) => [name === "tickets_get" ? "query_db" : name, ...rest]) });
    const { contract, preview } = learn(IDS.map(id => rename(named(id))));
    expect(preview).toContain("habaki can't tell whether query_db only reads");
    for (const calls of [retry(4522), [get(4522), get(4522), assign(4522)]]) {
      const run = rename(named(4522, calls));
      const before = check(run, contract);
      expect(before.passed).toBe(false);
      expect(before.text).toContain('If query_db only reads, save {"version": 1, "tools": {"query_db": {"sideEffect": "read_only", "verified": true}}} as habaki.config.json');
      expect(before.text).toContain("run check with --config and the path of that file");
      expect(check(run, contract, readOnly("query_db")).reasons).toEqual([]);
    }
  });

  it("doesn't suggest that for a tool marked as mutating", () => {
    const config = HabakiConfigSchema.parse({ version: 1, tools: { tickets_get: { sideEffect: "mutating", verified: true } } });
    const result = check(named(4522, retry(4522)), byInput, config);
    expect(result.passed).toBe(false);
    expect(result.text).not.toContain("only reads");
  });
});

describe("which tools count as lookups", () => {
  it.each(["crm_get_customer", "billing_get_invoice", "googleCalendarFindEvent", "mcp__crm__contacts_search_all", "order_status", "ticket_details"])("%s", name => {
    expect(isLookupName(name)).toBe(true);
  });
  it.each(["get_and_delete", "crm_get_and_delete", "post_search_result", "slack_post_search_result", "charge_get_fee", "post_status", "set_status", "order_status_update",
    "crm_get_or_create_customer", "budget", "load_order", "query_db", "check_inventory", "crm_create_customer", "email_details", "queue_dequeue_get_job", "redeem_get_voucher"])("not %s", name => {
    expect(isLookupName(name)).toBe(false);
  });

  it("names them in the preview, and lets them run twice with the same reply only", () => {
    const rename = (run: Run): Run => ({ ...run, calls: run.calls.map(([name, ...rest]) => [name === "tickets_get" ? "crm_get_ticket" : name, ...rest]) });
    const { contract, preview } = learn(IDS.map(id => rename(named(id))));
    expect(preview).toContain("Lookups           crm_get_ticket may run twice, and be tried again up to 2 times after an error");
    expect(preview).not.toContain("Not a lookup?");
    // By default a rule only warns, see test/repeated-lookups.test.ts.
    delete contract.contracts[0]!.hardInvariants.warnOnRepeatedLookups;
    const again = (...calls: Call[]) => check(rename(named(4522, [...calls, assign(4522)])), contract).reasons;
    expect(again(get(4522), get(4522))).toEqual([]);
    expect(again(get(4522), get(4522), get(4522))).toEqual(["repeat_loop_violation"]);
    expect(again(get(4522), get(4522, { amount: 1 }))).toEqual(["repeat_loop_violation"]);
  });

  it("still fails a create that runs twice before the action, even with the same reply", () => {
    const create = (id: number): Call => ["crm_create_ticket", { for: id }, { id }];
    const { contract } = learn(IDS.map(id => loose(id, [create(id), assign(id)])));
    expect(check(loose(4522, [create(4522), create(4522), assign(4522)]), contract).reasons).toEqual(["repeat_loop_violation"]);
    expect(check(loose(4522, [["crm_create_ticket", { for: 4522 }, null, down], create(4522), assign(4522)]), contract).reasons)
      .toContain("unverified_retry_after_error");
  });
});
