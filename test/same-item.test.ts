import { describe, expect, it } from "vitest";
import { both, FRESH, same, sends, useAgents, type Agent, type Call, type Change, type Edit, type Learnable } from "./support/agent-table.js";

/*
 * Agents that search and then copy several values from the result.
 *
 * The rule behind the table: values that came from one item of a list in every good run have to come from one item in
 * later runs. Values that came from two items, as in a merge, may do so again.
 *
 * All data is synthetic.
 */
const F = FRESH;
const id = (n: number, of = "a") => `con_${n}1${of}`;
const mail = (n: number, of = "a") => `${of === "a" ? "flo" : "ana"}${n}@acme.example`;
const contact = (n: number, of = "a") => ({ contact_id: id(n, of), email: mail(n, of) });
/** The good runs pick the first and the second item in turn. */
const pick = (n: number) => n % 2 ? "a" : "b";
const search = (n: number): Call => ["contacts_search", { company: `Acme ${n}` }, { contacts: [contact(n), contact(n, "b")] }];
const send = (input: Record<string, unknown>): Call => ["invoice_email_send", input, { status: "sent" }];
const reply = (at: number, change: (output: any) => unknown): Edit => calls => { change(calls[at]![2]); };
const secondPage: Edit = calls => calls.splice(1, 0, ["contacts_search", { company: `Acme ${F}`, page: 2 }, { contacts: [contact(77)] }]);
/** Three people who are each other's managers, so every ID is in two fields of the list. */
const person = (n: number, i: number) => ({ user_id: `u_${n}${i}k`, email: `p${n}${i}@acme.example`, manager_id: `u_${n}${(i + 1) % 3}k` });
const WRONG = "write_precondition_uncorrelated";
const UNKNOWN = "outcome_read_unknown";

const contacts: Agent = {
  action: "invoice_email_send", calls: n => [search(n), send(contact(n, pick(n)))],
  passes: [
    ["the other contact", sends(1, contact(F))],
    ["only one contact", both(reply(0, out => out.contacts.shift()))],
    ["the contacts in another order", reply(0, out => out.contacts.reverse())],
    ["both contacts share the address", both(reply(0, out => { out.contacts[0].email = out.contacts[1].email; }), sends(1, { contact_id: id(F) }))],
    ["the contact is in the list twice, with an old address", reply(0, out => out.contacts.push({ contact_id: id(F, "b"), email: "old@acme.example" }))],
    ["the address in capitals", sends(1, { email: mail(F, "b").toUpperCase() })],
    ["the other contact has no address", reply(0, out => { out.contacts[0].email = null; })],
    ["searched twice", calls => calls.unshift(structuredClone(calls[0]!))],
    ["another search in between", both(calls => calls.splice(1, 0, ["contacts_search", { company: `Acme ${F}`, page: 2 }, { contacts: [contact(77)] }]))],
  ],
  fails: [
    ["the address of the other contact", sends(1, { email: mail(F) }), WRONG],
    ["the ID of the other contact", sends(1, { contact_id: id(F) }), WRONG],
    ["the address from another page", both(calls => calls.splice(1, 0, ["contacts_search", { company: `Acme ${F}`, page: 2 }, { contacts: [contact(77)] }]), sends(2, { email: mail(77) })), WRONG],
    ["the contact has no address in the reply", both(reply(0, out => { delete out.contacts[1].email; }), sends(1, { email: mail(F) })), WRONG],
    ["the address of the contact is hidden", both(reply(0, out => { out.contacts[1].email = null; }), sends(1, { email: mail(F) })), UNKNOWN],
    ["a made-up address", sends(1, { email: "x@acme.example" }), WRONG],
    ["a made-up ID", sends(1, { contact_id: "con_999z" }), WRONG],
  ],
};
/** What each argument was, for a merge of two contacts. */
const merge = (n: number, more: Record<string, unknown> = {}): Call => ["contacts_merge",
  { keep_id: id(n, pick(n)), remove_id: id(n, pick(n + 1)), keep_email: mail(n, pick(n)), ...more }, { ok: true }];

const agents: Record<string, Agent> = {
  "emails one of several contacts": contacts,
  "only ever found one contact": { ...contacts, calls: n => n === F ? contacts.calls(n) : [["contacts_search", { company: `Acme ${n}` }, { contacts: [contact(n)] }], send(contact(n))] },
  "is told the contact in the input": { ...contacts, input: n => ({ contact: id(n, pick(n)) }),
    passes: contacts.passes.filter(([what]) => !["the other contact", "both contacts share the address"].includes(what)) },
  "refunds one line of an order": {
    action: "refund_create",
    calls: n => [["get_order", { order_id: `ORD-${n}1` }, { order_id: `ORD-${n}1`, lines: [{ line_id: `ln_${n}1a`, price: 40 + n, sku: `S-${n}1` }, { line_id: `ln_${n}1b`, price: 900 + n, sku: `S-${n}2` }] }],
      ["refund_create", n % 2 ? { line_id: `ln_${n}1a`, amount: 40 + n } : { line_id: `ln_${n}1b`, amount: 900 + n }, { status: "succeeded" }]],
    passes: [["the other line", sends(1, { line_id: `ln_${F}1a`, amount: 40 + F })], ["two lines at one price", both(reply(0, out => { out.lines[0].price = 900 + F; }), sends(1, { line_id: `ln_${F}1a` }))],
      ["the price as text", reply(0, out => { out.lines[1].price = `${900 + F}.00`; })]],
    fails: [["the price of the other line", sends(1, { line_id: `ln_${F}1a` }), WRONG], ["the lower price of the other line", sends(1, { amount: 40 + F }), WRONG]],
  },
  "opens the contact, and takes the address from the list": {
    action: "invoice_email_send",
    calls: n => [search(n), ["get_contact", { contact_id: id(n, pick(n)) }, { contact_id: id(n, pick(n)), plan: "pro" }], send(contact(n, pick(n)))],
    passes: [["the other contact", both(sends(1, { contact_id: id(F) }), reply(1, out => { out.contact_id = id(F); }), sends(2, contact(F)))]],
    fails: [["the address of the other contact", sends(2, { email: mail(F) }), WRONG],
      ["a contact that wasn't in the list, with an address from it", both(sends(1, { contact_id: "con_88x" }), reply(1, out => { out.contact_id = "con_88x"; }), sends(2, { contact_id: "con_88x" })), WRONG]],
  },
  "books a slot, and sends no ID": {
    action: "event_create",
    calls: n => [["list_slots", { day: `2026-03-0${n}` }, { slots: [9, 14].map(hour => ({ start: `2026-03-0${n}T${hour === 9 ? "09" : hour}:00:00Z`, end: `2026-03-0${n}T${hour + 1}:30:00Z` })) }],
      ["event_create", { start: `2026-03-0${n}T${n % 2 ? "09" : "14"}:00:00Z`, end: `2026-03-0${n}T${n % 2 ? 10 : 15}:30:00Z` }, { ok: true }]],
    passes: [["the other slot", sends(1, { start: `2026-03-0${F}T09:00:00Z`, end: `2026-03-0${F}T10:30:00Z` })]],
    fails: [["the start of one slot and the end of another", sends(1, { start: `2026-03-0${F}T09:00:00Z` }), WRONG]],
  },
  "copies from lists inside a list": {
    action: "return_create",
    calls: n => [["list_orders", { customer: `cus_${n}` }, { orders: ["a", "b"].map(of => ({ order_id: `ord_${n}1${of}`, lines: [1, 2].map(line => ({ sku: `SKU-${n}${line}${of}`, price: n * 10 + line })) })) }],
      ["return_create", { order_id: `ord_${n}1${pick(n)}`, sku: `SKU-${n}${n % 2 + 1}${pick(n)}` }, { status: "created" }]],
    passes: [["another line of the order", sends(1, { sku: `SKU-${F}2b` })], ["the other order", sends(1, { order_id: `ord_${F}1a`, sku: `SKU-${F}1a` })]],
    fails: [["a product from the other order", sends(1, { order_id: `ord_${F}1a` }), WRONG]],
  },
  "reads a list as GraphQL returns it": {
    action: "issue_assign",
    calls: n => [["search_issues", { q: `crash ${n}` }, { data: { search: { edges: ["a", "b"].map(of => ({ node: { id: `iss_${n}2${of}`, login: `dev-${of}${n}` } })) } } }],
      ["issue_assign", { issue_id: `iss_${n}2${pick(n)}`, login: `dev-${pick(n)}${n}` }, { ok: true }]],
    passes: [["the other issue", sends(1, { issue_id: `iss_${F}2a`, login: `dev-a${F}` })]],
    fails: [["the author of the other issue", sends(1, { login: `dev-a${F}` }), WRONG]],
  },
  "finds the address in a second list too": {
    ...contacts, calls: n => { const calls = contacts.calls(n); calls[0]![2].to = [mail(n), mail(n, "b")]; return calls; },
    passes: [["the other contact", sends(1, contact(F))]], fails: [["the address of the other contact", sends(1, { email: mail(F) }), WRONG]],
  },
  "gives two values from the list to a tool that makes the invoice": {
    action: "invoice_send",
    calls: n => [search(n), ["create_invoice", contact(n, pick(n)), { invoice_id: `in_${n}4q` }], ["invoice_send", { invoice_id: `in_${n}4q` }, { ok: true }]],
    passes: [["the other contact", sends(1, contact(F))], ["a contact from the first of two pages", secondPage]],
    fails: [["the address of the other contact", sends(1, { email: mail(F) }), WRONG],
      ["an address from the second page, with an ID from the first", both(secondPage, sends(2, { email: mail(77) })), WRONG],
      ["an ID from the second page, with an address from the first", both(secondPage, sends(2, { contact_id: id(77) })), WRONG]],
  },
  "asks a manager who is in the same list": {
    action: "request_access",
    calls: n => [["search_directory", { q: `x${n}` }, { people: [0, 1, 2].map(i => person(n, i)) }], ["request_access", person(n, n % 3), { ok: true }]],
    passes: [["another person", sends(1, person(F, 1))]],
    fails: [["the manager of another person", sends(1, { manager_id: person(F, 1).manager_id }), WRONG], ["the address of another person", sends(1, { email: person(F, 1).email }), WRONG]],
  },
  "merges two contacts": {
    action: "contacts_merge", calls: n => [search(n), merge(n)],
    passes: [["the other way round", sends(1, { keep_id: id(F), remove_id: id(F, "b"), keep_email: mail(F) })]],
    fails: [["keeps the address of the contact that goes", sends(1, { keep_email: mail(F) }), WRONG]],
  },
  "merges two contacts and sends both addresses": {
    action: "contacts_merge", calls: n => [search(n), merge(n, { remove_email: mail(n, pick(n + 1)) })],
    passes: [["the other way round", sends(1, { keep_id: id(F), remove_id: id(F, "b"), keep_email: mail(F), remove_email: mail(F, "b") })]],
    fails: [["the addresses swapped", sends(1, { keep_email: mail(F), remove_email: mail(F, "b") }), WRONG]],
  },
  "merges two contacts and sends the owner that both had": {
    action: "contacts_merge",
    calls: n => { const [found, act] = [search(n), merge(n, { owner: `own_${n}` })]; for (const item of found[2].contacts) item.owner = `own_${n}`; return [found, act]; },
    passes: [0, 1].map((other): Change => [`only contact ${other + 1} has this owner`, reply(0, out => { out.contacts[other].owner = "own_x"; })]),
    fails: [["an owner that neither has", sends(1, { owner: "own_z" }), WRONG]],
  },
  "moves money between two accounts of a list": {
    action: "transfer_create",
    calls: n => [["list_accounts", { customer: `cus_${n}` }, { accounts: ["a", "b", "c"].map((of, i) => ({ account_id: `acc_${n}5${of}`, name: `Pot ${of}${n}`, balance: 100 * n + i })) }],
      ["transfer_create", { from_account: `acc_${n}5${pick(n)}`, to_account: `acc_${n}5c`, amount: 7 + n }, { status: "completed" }]],
    passes: [["two other accounts", sends(1, { from_account: `acc_${F}5c`, to_account: `acc_${F}5a` })]], fails: [["an account that isn't in the list", sends(1, { to_account: "acc_0z" }), WRONG]],
  },
  "writes to one contact and copies in another": {
    action: "mail_send", calls: n => [search(n), ["mail_send", { to: mail(n, pick(n)), cc: mail(n, pick(n + 1)) }, { status: "sent" }]],
    passes: [["the other way round", sends(1, { to: mail(F), cc: mail(F, "b") })]], fails: [["an address that isn't in the list", sends(1, { cc: "z@acme.example" }), WRONG]],
  },
  "takes the values from two searches": {
    action: "ticket_assign",
    calls: n => [["search_tickets", { q: `q${n}` }, { tickets: ["a", "b"].map(of => ({ ticket_id: `TK-${n}0${of}` })) }], ["search_agents", { team: `t${n}` }, { agents: ["a", "b"].map(of => ({ agent_id: `ag_${n}0${of}` })) }],
      ["ticket_assign", { ticket_id: `TK-${n}0${pick(n)}`, agent_id: `ag_${n}0${pick(n)}` }, { ok: true }]],
    passes: [["another agent for the ticket", sends(2, { agent_id: `ag_${F}0a` })]], fails: [["an agent that nobody found", sends(2, { agent_id: "ag_zz9" }), WRONG]],
  },
};

const { contract, learn, check, report, edit, tryAll } = useAgents();

describe.each(Object.entries(agents))("an agent that %s", (_, agent) => {
  it("passes when it is right and fails when it isn't", () => tryAll(agent));
});

describe("values from one item of a list", () => {
  const mix = sends(1, { email: mail(F) });

  it("are named in the preview and in the failure", async () => {
    expect((await learn(contacts)).out).toContain('invoice_email_send "email" must be one of contacts_search $.contacts[*].email, in the same item as "contact_id"');
    const { out } = await check(contacts, mix);
    expect(out).toContain('invoice_email_send got the wrong "email"');
    expect(out).toContain('Take $.contacts[*].email from the same item as the "contact_id".');
    const { violations } = await report(contacts, mix);
    expect(violations).toMatchObject([{ kind: WRONG, metadata: { mismatchedArgs: "email" } }]);
    // One mistake, one name: the address is right for the contact that was meant.
    expect((await report(contacts, sends(1, { contact_id: "con_999z" }))).violations[0].metadata.mismatchedArgs).toBe("contact_id");
    for (const format of ["markdown", "pr-comment", "prompt", "junit"]) expect((await check(contacts, mix, "--format", format)).code, format).toBe(1);
    expect(JSON.stringify(violations)).not.toContain("acme.example");
  });

  it.each([1, 2, 3, 4, 5])("may come from any item if good run %i took them from two, as the failure says", async n => {
    const { code, out } = await learn(contacts, { [n]: sends(1, { email: mail(n, pick(n + 1)) }) });
    expect(code, out).toBe(0);
    expect(out).toContain('Which item the "email" in invoice_email_send is from');
    expect(contract().contracts[0].hardInvariants.writePreconditions.find((rule: any) => rule.correlatedArgPath === "email").sameItem).toEqual([]);
    const result = await check(contacts, mix);
    expect(result.code).toBe(0);
    expect(result.out).not.toContain("list_items_unchecked");
    expect((await check(contacts, sends(1, { email: "x@acme.example" }))).code).toBe(1);
  });

  it("aren't compared by a rule from an older habaki, which says so", async () => {
    await learn(contacts);
    edit((rules, file) => { file.schemaVersion = 2; for (const rule of rules.hardInvariants.writePreconditions) delete rule.sameItem; });
    const { code, out } = await check(contacts, mix);
    expect(code, out).toBe(0);
    expect(out).toContain('invoice_email_send got "contact_id" and "email" from different items of the list from contacts_search.');
    expect((await check(contacts)).out).not.toContain("list_items_unchecked");
    expect((await check(contacts, mix, "--strict-warnings")).code).toBe(1);
  });

  it("need version 3 of the contract, and another field of the same list", async () => {
    await learn(contacts);
    const rule = (rules: any) => rules.hardInvariants.writePreconditions.find((item: any) => item.sameItem);
    edit((_, file) => { file.schemaVersion = 2; });
    expect((await check(contacts)).out).toContain("Use version 3 for a contract with sameItem");
    edit((rules, file) => { file.schemaVersion = 3; rule(rules).sameItem[0].sourcePath = "$.other[*].id"; });
    expect((await check(contacts)).code).toBe(1);
  });

  it("can be numbers, which habaki otherwise doesn't look for in a list", async () => {
    // The runs differ in their steps, so the amount isn't found by comparing them step by step.
    const refund = agents["refunds one line of an order"]!;
    const varied: Learnable = { ...refund, calls: n => [...(n % 2 ? [["get_policy", { region: `r${n}` }, { days: 30 }] as Call] : []), ...refund.calls(n)] };
    const { code, out } = await learn(varied);
    expect(code, out).toBe(0);
    expect((await check(varied)).code).toBe(0);
    expect((await check(varied, sends(1, { line_id: `ln_${F}1a` }))).code).toBe(1);
  });
});
