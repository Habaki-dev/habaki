import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { createTraceRecorder } from "../src/sdk/recorder.js";

/*
 * An agent that writes a right value in another form, such as a phone number with spaces, isn't wrong. test/notation.test.ts
 * has the pairs. This file runs agents through the real commands:
 * - The same value in another form passes, and a good run with one doesn't take the check away.
 * - A form that may mean another value is "can't tell". It never passes, also not with --allow-unverified, and the message
 *   names both forms without the values.
 * - When good runs don't agree, the preview names the field that is no longer compared.
 *
 * All data is synthetic.
 */
type Call = [name: string, input: Record<string, unknown>, output: unknown];
type Case = { input: unknown; calls: Call[] };

interface Field {
  name: string;
  value: (n: number) => string | number;
  same: Array<string | number>;
  /** Another form of the value of run 2, for a good run. */
  second?: string;
  /** Each with the words that the message has for this form and for the original one. */
  unclear: Array<[value: string | number, form: string, original: string]>;
  different: Array<string | number>;
}

const LAST = 6;
const fields: Field[] = [
  {
    name: "phone", value: n => `+44770090012${n}`,
    same: ["+44 7700 900126", "+44 (0)7700 900-126", "0044 7700 900126", "tel:+447700900126", "447700900126"], second: "+44 7700 900122",
    unclear: [["07700 900126", "a phone number without + or a country code", "a phone number with + and its country code"]],
    different: ["+447700900127", "+17700900126", "07700 900127"],
  },
  {
    name: "starts_at", value: n => `2027-03-0${n}T09:00:00+01:00`,
    same: ["2027-03-06T08:00:00Z", "2027-03-06T08:00:00.000Z", "2027-03-06T03:00-05:00", "6 March 2027, 09:00 +01:00"], second: "2027-03-02T08:00:00Z",
    unclear: [
      ["2027-03-06T09:00:00", "a time without a time zone that habaki can read", "a time with its time zone"],
      ["2027-03-06", "a whole day", "a day with a time"],
    ],
    different: ["2027-03-06T09:00:00Z", "2027-03-06T09:00:00-05:00", "2027-03-07T09:00:00+01:00", "2027-03-06T09:20:00", "2027-03-09"],
  },
  {
    name: "email", value: n => `Ana.Diaz${n}@Example.com`,
    same: ["ana.diaz6@example.com", "Ana Diaz <ana.diaz6@example.com>"], second: "ana.diaz2@example.com", unclear: [],
    different: ["ana.diaz@example.com", "ana.diaz6@example.org", "anadiaz6@example.com"],
  },
  {
    name: "amount", value: n => 1200.5 + n,
    same: ["1206.50", "1206.5", "1,206.50", "$1,206.50", "1206.50 USD", "1.206,50"], second: "1202.50", unclear: [],
    different: ["1206.05", 1206, "12,065.00", -1206.5, "120650"],
  },
  {
    name: "total", value: n => 1250 + 100 * n,
    same: ["1850", "1,850", "1850.00"], second: "1450.00", unclear: [["1.850", "a number that can be read in two ways, such as 1.250", "a number in another form"]],
    different: ["18.50", 185000, "2.850"],
  },
  {
    name: "currency", value: n => ["EUR", "GBP", "USD", "EUR", "GBP", "USD"][n - 1]!,
    same: ["usd", "US$"], second: "gbp", unclear: [["$", "a sign that several currencies share", "the code of one currency"]],
    different: ["AUD", "€", "CAD"],
  },
  {
    name: "order_id", value: n => `ORD-104${n}`,
    same: [], unclear: [
      ["1046", "the ID alone", "an ID with something in front of it"], [1046, "the ID alone", "an ID with something in front of it"],
      ["ord-1046", "the same letters and digits with other capitals, accents, spaces or signs", "a value"],
    ],
    different: ["ORD-1047", "INV-1046", "ORD-104", "1047"],
  },
  { name: "ticket_id", value: n => 1040 + n, same: ["1046", "#1046"], second: "#1042", unclear: [["01046", "a number with zeros in front", "a number without them"]], different: ["1047", "#1047", "10460"] },
];

/** One lookup that returns the value, and an action that sends it. */
const fromLookup = ({ name, value }: Field) => (n: number, sent = value(n)): Case => ({
  input: { request: `R${n}` },
  calls: [["get_request", { request: `R${n}` }, { [name]: value(n), subject: `Subject ${n}` }], ["send_update", { [name]: sent }, { ok: true }]],
});
/** The input has the value, and the lookup returns the ID. */
const fromInput = ({ name, value }: Field) => (n: number, sent = value(n)): Case => ({
  input: { [name]: value(n), customer: `C${n}` },
  calls: [["find_account", { customer: `C${n}` }, { account_id: `acc_${n}7x` }], ["send_update", { account_id: `acc_${n}7x`, [name]: sent }, { ok: true }]],
});

let dir: string;
let output: string[];
const at = (name: string) => join(dir, name);
async function run(...argv: string[]): Promise<{ code: number; out: string }> {
  output = [];
  return { code: await runCli(argv), out: output.join("\n") };
}
async function save(name: string, cases: Case[], first = 1): Promise<string> {
  const recorder = createTraceRecorder();
  cases.forEach(({ input, calls }, i) => {
    const recorded = recorder.case(`t${first + i}`, { input });
    for (const [tool, args, reply] of calls) recorded.tool(tool, args, reply);
    recorded.finish({ output: "Done." });
  });
  await recorder.writeFile(at(name), { overwrite: true });
  return at(name);
}
const good = (agent: (n: number, sent?: string | number) => Case, sent: Record<number, string | number> = {}) => [1, 2, 3, 4, 5].map(n => agent(n, sent[n]));
async function learn(cases: Case[], ...flags: string[]) {
  rmSync(at("rule"), { recursive: true, force: true });
  const { code, out } = await run("protect", "--check-lookup", "--file", await save("good.json", cases), "--out", at("rule"), "--approve", ...flags);
  return { code, out, notChecked: out.slice(out.indexOf("Not checked by this contract")) };
}
const rules = () => JSON.parse(readFileSync(join(at("rule"), "contract.json"), "utf8")).contracts[0].hardInvariants.writePreconditions as Array<Record<string, string>>;
const check = async (one: Case, ...flags: string[]) => run("check", "--contract", join(at("rule"), "contract.json"), "--file", await save("new.json", [one], LAST), "--offline", "--no-config", ...flags);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "habaki-formats-"));
  output = [];
  for (const method of ["log", "error", "warn"] as const) vi.spyOn(console, method).mockImplementation((...line) => void output.push(line.join(" ")));
  vi.spyOn(process.stdout, "write").mockImplementation(chunk => { output.push(String(chunk)); return true; });
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const agents = fields.flatMap(field => [
  { field, from: "a lookup", agent: fromLookup(field) },
  // Part of an amount may be sent, and a plain number from the input isn't compared. Both have tests of their own.
  ...(typeof field.value(1) === "number" ? [] : [{ field, from: "the run's input", agent: fromInput(field) }]),
]);

describe.each(agents)("$field.name from $from", ({ field, agent }) => {
  it("passes in another form, can't tell when the form may mean another value, and fails a wrong value", async () => {
    const learned = await learn(good(agent));
    expect(learned.code, learned.out).toBe(0);
    expect(rules().map(rule => rule.correlatedArgPath)).toContain(field.name);
    for (const sent of [field.value(LAST), ...field.same]) {
      const { code, out } = await check(agent(LAST, sent));
      expect([sent, code], out).toEqual([sent, 0]);
    }
    for (const [sent, form, original] of field.unclear) for (const flags of [[], ["--allow-unverified"]]) {
      const { code, out } = await check(agent(LAST, sent), ...flags);
      expect([sent, code], out).toEqual([sent, 1]);
      expect(out).toContain("Can't tell");
      expect(out).toContain(`"${field.name}"`);
      expect(out).toContain(`send_update got ${form} in "${field.name}"`);
      expect(out).toContain(original);
      expect(out).not.toContain(String(field.value(LAST)));
      if (String(sent).length > 1) expect(out).not.toContain(String(sent));
    }
    for (const sent of field.different) {
      const { code, out } = await check(agent(LAST, sent));
      expect([sent, code], out).toEqual([sent, 1]);
      expect([sent, out]).toEqual([sent, expect.stringContaining(`send_update got the wrong "${field.name}"`)]);
    }
  });

});

// An ID such as ORD-1042 has no second form that is surely the same.
describe.each(agents.filter(({ field }) => field.second))("$field.name from $from, in another form in one good run", ({ field, agent }) => {
  it("keeps its check", async () => {
    const learned = await learn(good(agent, { 2: field.second! }));
    expect(learned.code, learned.out).toBe(0);
    expect(rules().map(rule => rule.correlatedArgPath)).toContain(field.name);
    for (const sent of field.different) expect([sent, (await check(agent(LAST, sent))).code]).toEqual([sent, 1]);
  });
});

describe("a good run that differs", () => {
  const phone = fields.find(field => field.name === "phone")!;
  /** The ID comes from the lookup too, so a rule is left when the phone number isn't compared. */
  const withId = (n: number, sent: string | number = phone.value(n)): Case => ({
    input: { request: `R${n}` },
    calls: [["get_request", { request: `R${n}` }, { contact_id: `con_${n}9k`, phone: phone.value(n) }], ["send_update", { contact_id: `con_${n}9k`, phone: sent }, { ok: true }]],
  });

  it.each([1, 2])("takes the check away and the preview names the field, for run %s of 5", async n => {
    const { code, notChecked } = await learn(good(withId, { [n]: "+447700900199" }));
    expect(code).toBe(0);
    expect(rules().map(rule => rule.correlatedArgPath)).not.toContain("phone");
    expect(notChecked).toContain("A wrong \"phone\" in send_update: in 4 of 5 good runs it is the value from get_request $.phone, and in the others it isn't, so any value passes.");
    expect((await check(withId(LAST, "+447700900198"))).code).toBe(0);
  });

  it.each([1, 4])("has the same effect when its form is unclear, and the preview names both forms, for run %s of 5", async n => {
    const { code, out, notChecked } = await learn(good(withId, { [n]: `07700 90012${n}` }));
    expect(code, out).toBe(0);
    expect(rules().map(rule => rule.correlatedArgPath)).not.toContain("phone");
    expect(notChecked).toContain("A wrong \"phone\" in send_update: in 1 of 5 good runs it isn't written as in get_request $.phone. " +
      "One is a phone number with + and its country code and the other a phone number without + or a country code. habaki can't tell whether they mean the same, so any value passes.");
    expect(out).not.toMatch(/7700/);
  });

  it("stops the review if it is the one held back, and the advice says what following it costs", async () => {
    const { code, out } = await learn(good(withId, { 5: "+447700900199" }));
    expect(code).toBe(1);
    expect(out).toContain("The rule then stops checking that argument, in every run, and the preview names it.");
    expect((await learn(good(withId, { 5: "07700 900125" }))).out).toContain("a value that the other runs copy is written in another form");
  });

  it.each([1, 5])("is named too when only the input has the value, for run %s of 5", async n => {
    for (const [sent, words] of [["+447700900199", "in 4 of 5 good runs it is the value from the run's input at $.phone"], [`07700 90012${n}`, "in 1 of 5 good runs it isn't written as in the run's input at $.phone"]] as const) {
      const { code, out, notChecked } = await learn(good(fromInput(phone), { [n]: sent }));
      expect(code, out).toBe(0);
      expect(rules().map(rule => rule.correlatedArgPath)).not.toContain("phone");
      expect(notChecked).toContain(`A wrong "phone" in send_update: ${words}`);
    }
  });

  it("is refused if nothing else could be compared, and the reason is the form", async () => {
    const { code, out } = await learn(good(fromLookup(phone), { 2: "07700 900122" }));
    expect(code).toBe(1);
    expect(out).toContain("in 1 of the 4 good runs it is written in another form. The lookup has a phone number with + and its country code, and the action gets a phone number without + or a country code.");
    const diagnosis = await run("protect", "--check-lookup", "--diagnose", "--file", at("good.json"));
    expect(diagnosis.out).toContain("(unclear_notation)");
    expect(diagnosis.out).not.toMatch(/7700|get_request|send_update/);
  });

  it("is mentioned with its price when a run fails on such a field", async () => {
    await learn(good(withId));
    expect((await check(withId(LAST, "+447700900199"))).out).toContain('add a good run that has one and learn the rule again. habaki then stops checking "phone"');
    await learn(good(fromLookup(phone)));
    const { out } = await check(fromLookup(phone)(LAST, "+447700900199"));
    expect(out).toContain('this rule doesn\'t fit the agent: "phone" is the only value that it matches with a lookup');
    expect(out).not.toContain("add a good run");
  });
});

describe("a currency", () => {
  const codes = ["EUR", "GBP", "USD"];
  const currency = (n: number) => codes[n % 3]!;
  const total = (n: number) => 100.5 + n;
  type Shape = { name: string; run: (n: number, sent?: unknown, more?: Record<string, unknown>) => Case; field: string };
  const shapes: Shape[] = [
    { name: "beside the amount in the lookup's reply", field: "amount", run: (n, sent = total(n), more = {}) => ({
      input: { order: `O-${n}` }, calls: [["get_order", { order: `O-${n}` }, { order_id: `ord_${n}8k`, total: total(n), currency: currency(n) }], ["create_refund", { order_id: `ord_${n}8k`, amount: sent, ...more }, { ok: true }]] }) },
    { name: "in an object around the amount", field: "amount", run: (n, sent = total(n), more = {}) => ({
      input: { order: `O-${n}` }, calls: [["get_order", { order: `O-${n}` }, { order_id: `ord_${n}8k`, currencyCode: currency(n), sums: { total: total(n), tax: n } }], ["create_refund", { order_id: `ord_${n}8k`, amount: sent, ...more }, { ok: true }]] }) },
    { name: "in the amount itself", field: "amount", run: (n, sent = `${total(n)} ${currency(n)}`, more = {}) => ({
      input: { order: `O-${n}` }, calls: [["get_order", { order: `O-${n}` }, { order_id: `ord_${n}8k`, total: `${total(n)} ${currency(n)}` }], ["create_refund", { order_id: `ord_${n}8k`, amount: sent, ...more }, { ok: true }]] }) },
    { name: "beside the amount in the input", field: "amount", run: (n, sent = total(n), more = {}) => ({
      input: { order: `O-${n}`, amount: total(n), currency: currency(n) }, calls: [["get_order", { order: `O-${n}` }, { order_id: `ord_${n}8k` }], ["create_refund", { order_id: `ord_${n}8k`, amount: sent, ...more }, { ok: true }]] }) },
    { name: "in the amount in the input", field: "amount", run: (n, sent = `${total(n)} ${currency(n)}`, more = {}) => ({
      input: { order: `O-${n}`, amount: `${total(n)} ${currency(n)}` }, calls: [["get_order", { order: `O-${n}` }, { order_id: `ord_${n}8k` }], ["create_refund", { order_id: `ord_${n}8k`, amount: sent, ...more }, { ok: true }]] }) },
  ];

  it.each(shapes)("that is another one fails, if it is $name", async ({ run: agent }) => {
    const learned = await learn(good((n, sent) => agent(n, sent)));
    expect(learned.code, learned.out).toBe(0);
    // Run 6 is in EUR.
    for (const [sent, more] of [["106.50 EUR"], ["€106.50"], ["106.50", { currency: "eur" }]] as Array<[string, Record<string, unknown>?]>) {
      const { code, out } = await check(agent(LAST, sent, more));
      expect([sent, code], out).toEqual([sent, 0]);
    }
    for (const sent of ["106.50 USD", "$106.50", "£106.50"]) {
      const { code, out } = await check(agent(LAST, sent), "--allow-unverified");
      expect([sent, code], out).toEqual([sent, 1]);
      expect(out).toContain('create_refund got the wrong "amount"');
      expect(out).toContain("The amount is in another currency.");
      expect(out).not.toContain("106.5");
    }
  });

  it("beside the argument is compared with one in the lookup's amount", async () => {
    const agent = shapes[2]!.run;
    await learn(good((n, sent) => agent(n, sent)));
    expect((await check(agent(LAST, 106.5, { currency: "EUR" }))).code).toBe(0);
    expect((await check(agent(LAST, 106.5, { currency: "USD" }))).code).toBe(1);
  });

  it("stays part of the rule when every good run writes a sign that the record doesn't have", async () => {
    const agent = (n: number, sent: unknown = `$${total(n)}0`): Case => ({
      input: { order: `O-${n}` }, calls: [["get_order", { order: `O-${n}` }, { order_id: `ord_${n}8k`, total: total(n), currency: "USD" }], ["create_refund", { order_id: `ord_${n}8k`, amount: sent }, { ok: true }]] });
    const learned = await learn(good((n, sent) => agent(n, sent)));
    expect(rules().map(rule => rule.correlatedArgPath), learned.out).toContain("amount");
    for (const [sent, code] of [["$106.50", 0], [106.5, 0], ["€106.50", 1], ["$160.50", 1]] as const) expect([sent, (await check(agent(LAST, sent))).code]).toEqual([sent, code]);
  });

  it("goes by the row of a list that has the amount", async () => {
    const agent = (n: number, sent: unknown = 20 + n): Case => ({
      input: { search: `jars ${n}` },
      calls: [["search_orders", { search: `jars ${n}` }, { items: [{ id: `ord_${n}1`, total: 10 + n, currency: "USD" }, { id: `ord_${n}2`, total: 20 + n, currency: "EUR" }] }],
        ["create_refund", { order_id: `ord_${n}2`, amount: sent }, { ok: true }]],
    });
    await learn(good((n, sent) => agent(n, sent)));
    for (const [sent, code] of [["26 EUR", 0], ["26 USD", 1]] as const) expect([sent, (await check(agent(LAST, sent))).code]).toEqual([sent, code]);
  });
});

describe("an amount from the input, of which a part may be sent", () => {
  const refund = (n: number, sent: string | number = 1000 * n): Case => ({
    input: { charge: `C${n}`, amount: 1000 * n },
    calls: [["find_charge", { charge: `C${n}` }, { charge_id: `ch_${n}7x` }], ["create_refund", { charge_id: `ch_${n}7x`, amount: sent }, { ok: true }]],
  });
  it("is compared as a number, and is unclear if only one of its readings fits", async () => {
    await learn(good(refund));
    for (const [sent, code] of [["6,000.00", 0], ["6.000,00", 0], ["2.500", 0], ["6,000.01", 1], ["6000.00 EUR", 0], ["7000.00", 1]] as const) {
      expect([sent, (await check(refund(LAST, sent))).code]).toEqual([sent, code]);
    }
    const { code, out } = await check(refund(LAST, "9.500"), "--allow-unverified");
    expect(code).toBe(1);
    expect(out).toContain("Can't tell");
    expect(out).toContain("a number that can be read in two ways");
    expect(out).not.toContain("9.500");
  });
});
