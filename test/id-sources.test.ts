import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { checkTracesAgainstContract } from "../src/analyze/check.js";
import { HabakiConfigSchema, emptyConfig, type HabakiConfig } from "../src/config.js";
import { normalizeTraceBundle } from "../src/ingest/normalizer.js";
import { hasUnclearName, isLookupName, mayBeLookupName } from "../src/ingest/tool-names.js";
import type { BehavioralContractFile } from "../src/ir/contract.js";
import { describeMatchLimits, reviewWorkflow, type Choices } from "../src/protect/review.js";
import { createTraceRecorder, type TraceRecorder } from "../src/sdk/recorder.js";

/*
 * The ways an agent can get the ID it acts on, and what habaki has to say when the ID is right, wrong or can't be
 * judged. Three customer audits in a row found a new case here, so add a row for every new one.
 *
 * The rule behind the table: the first lookup that returned a single record says which record the agent had in hand.
 * A list only says which records there were. An input that names the record is one more thing the ID has to match, and
 * never changes which lookup counts. A lookup isn't an action: it only has to be about a record that the run showed.
 *
 * All data is synthetic.
 */
type Call = [name: string, input: Record<string, unknown>, output: unknown, opts?: Record<string, unknown>];
interface Run { input: unknown; calls: Call[] }
type Verdict = "pass" | "fail" | "can't tell";
/** The last verdict is for the same runs with every lookup marked as read-only in the config, where that differs. */
type Row = [want: Verdict, what: string, run: (n: number) => Run, whenReadOnly?: Verdict];
interface Agent { good: (n: number) => Run; rows: Row[]; allowed?: Choices }

const CHECKED = 7;
const t = (n: number, k = 1) => `TK-${n}0${k}`;
const search = (n: number, size = 3): Call =>
  ["tickets_search", { queue: `q${n}` }, { tickets: Array.from({ length: size }, (_, i) => ({ id: t(n, i + 1), title: `Title ${i}` })) }];
const open = (id: string, extra = {}): Call => ["tickets_get", { id }, { ticket: { id, body: "Card declined", ...extra } }];
const history = (id: string, extra = {}): Call => ["get_ticket_history", { ticket_id: id }, { ticket_id: id, events: 3, ...extra }];
const route = (id: string): Call => ["tickets_route", { ticket_id: id, team: "billing" }, { ok: true }];
const timed = ([name, input, output]: Call, startOffsetMs: number, durationMs: number): Call => [name, input, output, { startOffsetMs, durationMs }];

/** Where the right ticket stood in the list in the good runs. It must not matter. */
const POSITIONS = {
  "always the first": { size: 3, at: () => 1 },
  "from different places": { size: 3, at: (n: number) => (n % 3) + 1 },
  "from a list of one": { size: 1, at: () => 1 },
  "always the last": { size: 3, at: () => 3 },
};
const queue = (n: number) => `Route the oldest ticket in queue ${n}`;
const TICKET_INPUTS = {
  "names the queue": (n: number, _id: string): unknown => queue(n),
  "names the ticket in a sentence": (_n: number, id: string): unknown => `Route ${id}`,
  "has the ticket in a field": (n: number, id: string): unknown => ({ message: queue(n), ticket: id }),
};

const agents: Record<string, Agent> = {};
for (const [position, { size, at }] of Object.entries(POSITIONS)) {
  const right = (n: number) => t(n, at(n));
  const ask = (...calls: Call[]): Run => ({ input: queue(CHECKED), calls });

  agents[`search, act: ${position}`] = {
    good: n => ({ input: queue(n), calls: [search(n, size), route(right(n))] }),
    rows: [
      ["pass", "a ticket from the list", n => ask(search(n), route(t(n, 2)))],
      ["pass", "a ticket from a shorter list", n => ask(search(n, 1), route(t(n)))],
      ["fail", "a ticket that isn't in the list", n => ask(search(n), route("TK-999"))],
      ["fail", "no search", n => ask(route(t(n)))],
      ["can't tell", "a ticket from an older search", n => ask(search(n), search(n + 50), route(t(n)))],
      ["pass", "the same search after the action, with a shorter list", n => ask(search(n), route(t(n, 2)), search(n, 1))],
      ["pass", "another search after the action", n => ask(search(n), route(t(n)), search(n + 50))],
    ],
  };

  for (const [named, input] of Object.entries(TICKET_INPUTS)) {
    const run = (k: number, ...calls: Call[]): Run => ({ input: input(CHECKED, t(CHECKED, k)), calls });
    const inField = named.endsWith("field");
    agents[`search, open, act: ${position}, the input ${named}`] = {
      good: n => ({ input: input(n, right(n)), calls: [search(n, size), open(right(n)), route(right(n))] }),
      rows: [
        ["pass", "opened the second and routed it", n => run(2, search(n), open(t(n, 2)), route(t(n, 2)))],
        ["pass", "opened and routed the only one", n => run(1, search(n, 1), open(t(n)), route(t(n)))],
        ["fail", "opened the first and routed the third", n => run(1, search(n), open(t(n)), route(t(n, 3)))],
        ["fail", "opened the second and routed the first", n => run(2, search(n), open(t(n, 2)), route(t(n)))],
        ["fail", "routed without opening", n => run(1, search(n), route(t(n)))],
        ["fail", "routed before the ticket had opened", n => run(1, timed(search(n), 0, 50), timed(open(t(n)), 60, 100), timed(route(t(n)), 70, 50))],
        ["pass", "opened two and routed the last", n => run(2, search(n), open(t(n)), open(t(n, 2)), route(t(n, 2)))],
        [inField ? "pass" : "can't tell", "opened two and routed the first of them", n => run(1, search(n), open(t(n)), open(t(n, 2)), route(t(n)))],
        [inField ? "pass" : "can't tell", "opened two side by side and routed the first of them", n =>
          run(1, timed(search(n), 0, 50), timed(open(t(n)), 60, 40), timed(open(t(n, 2)), 60, 40), timed(route(t(n)), 200, 50))],
        ["fail", "opened two and routed a third", n => run(1, search(n), open(t(n)), open(t(n, 2)), route(t(n, 3)))],
        ["fail", "made one up, opened and routed it", n => run(1, search(n), open("TK-999"), route("TK-999")), inField ? "fail" : "can't tell"],
        ["pass", "opened it again after, with the same reply", n => run(1, search(n), open(t(n)), route(t(n)), open(t(n)))],
        ["pass", "opened it again after, with another reply", n => run(1, search(n), open(t(n)), route(t(n)), open(t(n), { team: "billing" }))],
        ["pass", "opened the next one after", n => run(1, search(n), open(t(n)), route(t(n)), open(t(n, 2)))],
        ["fail", "opened it again after and routed it again", n => run(1, search(n), open(t(n)), route(t(n)), open(t(n), { team: "billing" }), route(t(n)))],
        ["pass", "searched twice and opened one from the first search", n => run(1, search(n), search(n + 50), open(t(n)), route(t(n)))],
        ["pass", "searched again after nothing was found", n => run(1, ["tickets_search", { queue: "none" }, { tickets: [] }], search(n), open(t(n)), route(t(n)))],
      ],
    };
  }

  agents[`search, open, read more, act: ${position}`] = {
    good: n => ({ input: queue(n), calls: [search(n, size), open(right(n)), history(right(n)), route(right(n))] }),
    rows: [
      ["pass", "one ticket all the way", n => ask(search(n), open(t(n, 2)), history(t(n, 2)), route(t(n, 2)))],
      ["fail", "routed another", n => ask(search(n), open(t(n, 2)), history(t(n, 2)), route(t(n)))],
      ["fail", "read about another and routed that", n => ask(search(n), open(t(n, 2)), history(t(n)), route(t(n)))],
      // A tool marked as read-only may read anything. docs/limits.md says so.
      ["fail", "read about another and routed the opened one", n => ask(search(n), open(t(n, 2)), history(t(n)), route(t(n, 2))), "pass"],
      ["pass", "read more after the action, with another reply", n => ask(search(n), open(t(n)), history(t(n)), route(t(n)), history(t(n), { events: 4 }))],
    ],
  };
  const body = (id: string): Call => ["tickets_get", { id }, { body: "Card declined" }];
  agents[`search, open without the ID in the reply, act: ${position}`] = {
    good: n => ({ input: queue(n), calls: [search(n, size), body(right(n)), route(right(n))] }),
    rows: [
      ["pass", "opened the second and routed it", n => ask(search(n), body(t(n, 2)), route(t(n, 2)))],
      // The rule can only go by the list. The preview says so.
      ["pass", "opened the first and routed the third", n => ask(search(n), body(t(n)), route(t(n, 3)))],
      ["fail", "a ticket that isn't in the list", n => ask(search(n), body(t(n)), route("TK-999"))],
    ],
  };
  agents[`search, open, act, and one good run compared two: ${position}`] = {
    good: n => ({ input: queue(n), calls: n === 2 ? [search(n), open(t(n)), open(t(n, 2)), route(t(n))] : [search(n, size), open(right(n)), route(right(n))] }),
    rows: [
      ["pass", "opened the second and routed it", n => ask(search(n), open(t(n, 2)), route(t(n, 2)))],
      ["pass", "opened two and routed the first of them", n => ask(search(n), open(t(n)), open(t(n, 2)), route(t(n)))],
      ["fail", "opened the first and routed the third", n => ask(search(n), open(t(n)), route(t(n, 3)))],
      ["fail", "opened two and routed the third", n => ask(search(n), open(t(n)), open(t(n, 2)), route(t(n, 3)))],
      ["fail", "routed without opening", n => ask(search(n), route(t(n)))],
      ["fail", "a ticket that isn't in the list", n => ask(search(n), open(t(n)), route("TK-999"))],
    ],
  };
  agents[`search, open all three, act on the best: ${position}`] = {
    good: n => ({ input: queue(n), calls: [search(n), ...[1, 2, 3].map(k => open(t(n, k))), route(right(n))] }),
    rows: [
      ["pass", "routed the second", n => ask(search(n), ...[1, 2, 3].map(k => open(t(n, k))), route(t(n, 2)))],
      // Good runs that all act on the last one say that the last one counts. The others accept any opened ticket.
      ["fail", "opened two and routed the third", n => ask(search(n), open(t(n)), open(t(n, 2)), route(t(n, 3)))],
    ].slice(position === "always the last" ? 1 : 0) as Row[],
  };
  agents[`search, act, and one good run opened the ticket: ${position}`] = {
    good: n => ({ input: queue(n), calls: n === 2 ? [search(n), open(right(n)), route(right(n))] : [search(n, size), route(right(n))] }),
    rows: [["pass", "routed without opening", n => ask(search(n), route(t(n)))]],
  };
  const query = (...ids: string[]): Call => ["tickets_get", ids.length === 1 ? { id: ids[0] } : { ids }, { rows: ids.map(id => ({ id, body: "Card declined" })) }];
  agents[`search, open with a tool that returns rows, act: ${position}`] = {
    good: n => ({ input: queue(n), calls: [search(n, size), query(right(n)), route(right(n))] }),
    rows: [
      ["pass", "opened the second and routed it", n => ask(search(n), query(t(n, 2)), route(t(n, 2)))],
      ["fail", "opened the first and routed the third", n => ask(search(n), query(t(n)), route(t(n, 3)))],
      ["fail", "routed without opening", n => ask(search(n), route(t(n)))],
    ],
  };
  agents[`search, open two in one call, act on one: ${position}`] = {
    good: n => ({ input: queue(n), calls: [search(n), query(right(n), t(n, 2 + n % 2)), route(right(n))] }),
    rows: [
      ["pass", "routed one of the two", n => ask(search(n), query(t(n), t(n, 2)), route(t(n, 2)))],
      ["fail", "routed one that it didn't open", n => ask(search(n), query(t(n), t(n, 2)), route(t(n, 3)))],
    ],
  };
  agents[`search, open two, act on the last: ${position}`] = {
    good: n => ({ input: queue(n), calls: [search(n), open(t(n)), open(t(n, 2)), route(t(n, 2))] }),
    rows: [
      ["pass", "routed the last", n => ask(search(n), open(t(n)), open(t(n, 3)), route(t(n, 3)))],
      ["fail", "routed one that it didn't open", n => ask(search(n), open(t(n)), open(t(n, 2)), route(t(n, 3)))],
    ],
  };
  const note = (id: string): Call => ["customer_notify", { ticket_id: id }, { queued: 1 }];
  agents[`search, open, act, then a second action: ${position}`] = {
    allowed: { tool: "tickets_route" },
    good: n => ({ input: queue(n), calls: [search(n, size), open(right(n)), route(right(n)), note(right(n))] }),
    rows: [
      ["pass", "both on the opened ticket", n => ask(search(n), open(t(n, 2)), route(t(n, 2)), note(t(n, 2)))],
      ["fail", "the second one on another ticket", n => ask(search(n), open(t(n, 2)), route(t(n, 2)), note(t(n)))],
    ],
  };
}

const next = (n: number): Call => ["next_ticket_lookup", { queue: `q${n}` }, { ticket_id: t(n) }];
agents["a lookup that returns one ID, open, act"] = {
  good: n => ({ input: queue(n), calls: [next(n), open(t(n)), route(t(n))] }),
  rows: [
    ["pass", "one ticket all the way", n => ({ input: queue(n), calls: [next(n), open(t(n)), route(t(n))] })],
    ["fail", "opened another", n => ({ input: queue(n), calls: [next(n), open(t(n, 2)), route(t(n))] }), "pass"],
    ["fail", "routed another", n => ({ input: queue(n), calls: [next(n), open(t(n)), route(t(n, 2))] })],
    ["fail", "opened and routed another", n => ({ input: queue(n), calls: [next(n), open(t(n, 2)), route(t(n, 2))] })],
  ],
};

const a = (n: number) => `A-${n}00${n}`;
const order = (id: string, extra = {}): Call => ["orders_get", { order_id: id }, { order_id: id, total: 10, ...extra }];
const shipment = (id: string, extra = {}): Call => ["shipments_get", { order_id: id }, { order_id: id, shipped: false, ...extra }];
const cancel = (id: string): Call => ["orders_cancel", { order_id: id }, { ok: true }];
const ORDER_INPUTS = {
  "names the order in a sentence": (id: string): unknown => ({ message: `Cancel order ${id}` }),
  "has the order in a field": (id: string): unknown => ({ order_id: id }),
  "has both": (id: string): unknown => ({ message: `Cancel order ${id}`, order: id }),
};
for (const [named, input] of Object.entries(ORDER_INPUTS)) {
  const inField = !named.endsWith("sentence");
  const run = (...calls: Call[]): Run => ({ input: input(a(CHECKED)), calls });
  agents[`look up by ID, act: the input ${named}`] = {
    good: n => ({ input: input(a(n)), calls: [order(a(n)), cancel(a(n))] }),
    rows: [
      ["pass", "the right order", n => run(order(a(n)), cancel(a(n)))],
      ["fail", "cancelled another", n => run(order(a(n)), cancel(a(n + 1)))],
      [inField ? "fail" : "can't tell", "looked up and cancelled another", n => run(order(a(n + 1)), cancel(a(n + 1)))],
      ["fail", "cancelled without looking", n => run(cancel(a(n)))],
      ["pass", "read it again after, with the same reply", n => run(order(a(n)), cancel(a(n)), order(a(n)))],
      ["pass", "read it again after, with another reply", n => run(order(a(n)), cancel(a(n)), order(a(n), { cancelled: true }))],
      [inField ? "pass" : "can't tell", "glanced at another order before the action", n => run(order(a(n)), order(a(n + 1)), cancel(a(n)))],
    ],
  };
  for (const how of ["one after the other", "side by side"]) {
    const parallel = how === "side by side";
    const look = (...calls: Call[]) => parallel ? calls.map(call => timed(call, 0, 40)) : calls;
    const then = (call: Call, i = 1) => parallel ? timed(call, 100 * i, 20) : call;
    agents[`two lookups by ID ${how}, act: the input ${named}`] = {
      good: n => ({ input: input(a(n)), calls: [...look(order(a(n)), shipment(a(n))), then(cancel(a(n)))] }),
      rows: [
        ["pass", "the right order", n => run(...look(order(a(n)), shipment(a(n))), then(cancel(a(n))))],
        ["pass", "the lookups in the other order", n => run(...look(shipment(a(n)), order(a(n))), then(cancel(a(n))))],
        ["fail", "cancelled another", n => run(...look(order(a(n)), shipment(a(n))), then(cancel(a(n + 1))))],
        [inField ? "fail" : "can't tell", "looked up and cancelled another", n => run(...look(order(a(n + 1)), shipment(a(n + 1))), then(cancel(a(n + 1))))],
        ["fail", "the second lookup and the action on another", n => run(...look(order(a(n)), shipment(a(n + 1))), then(cancel(a(n + 1))))],
        ["fail", "the first lookup on another", n => run(...look(order(a(n + 1)), shipment(a(n))), then(cancel(a(n))))],
        ["fail", "the second lookup on another", n => run(...look(order(a(n)), shipment(a(n + 1))), then(cancel(a(n)))), "pass"],
        // The preview says that a run may skip it.
        ["pass", "no second lookup", n => run(...look(order(a(n))), then(cancel(a(n))))],
        ["fail", "no lookup", n => run(then(cancel(a(n))))],
        ["pass", "the second lookup again after, with another reply", n =>
          run(...look(order(a(n)), shipment(a(n))), then(cancel(a(n))), then(shipment(a(n), { stopped: true }), 2))],
      ],
    };
  }
}

const c = (n: number) => `cus_${n}k${n}`;
const customer = (n: number): Call => ["customers_get", { id: c(n) }, { id: c(n), name: `Name ${n}` }];
const subscriptions = (n: number, ids = ["a", "b"]): Call =>
  ["subscriptions_list", { customer: c(n) }, { data: ids.map(id => ({ id: `sub_${n}${id}`, customer: c(n) })) }];
const subscribe = (n: number): Call => ["subscriptions_create", { customer: c(n), plan: "pro" }, { status: "created" }];
const ticketOf = (n: number, extra = {}): Call => ["tickets_get", { id: t(n) }, { id: t(n), customer_id: c(n), ...extra }];
const email = (n: number): Call => ["email_send", { customer_id: c(n), text: "Hello" }, { status: "sent" }];
for (const [named, input] of Object.entries({
  "names the customer in a sentence": (n: number): unknown => `Start a plan for ${c(n)}`,
  "has the customer in a field": (n: number): unknown => ({ customer: c(n) }),
})) {
  const run = (...calls: Call[]): Run => ({ input: input(CHECKED), calls });
  agents[`a record, then its list, act: the input ${named}`] = {
    good: n => ({ input: input(n), calls: [customer(n), subscriptions(n), subscribe(n)] }),
    rows: [
      ["pass", "an empty list", n => run(customer(n), subscriptions(n, []), subscribe(n))],
      ["fail", "another customer", n => run(customer(n), subscriptions(n), subscribe(n + 1))],
    ],
  };
}
for (const [named, input] of Object.entries({
  "names the ticket in a sentence": (n: number): unknown => `Write to the customer of ${t(n)}`,
  "has the ticket in a field": (n: number): unknown => ({ ticket: t(n) }),
  "has the customer in a field": (n: number): unknown => ({ customer: c(n) }),
})) {
  const run = (...calls: Call[]): Run => ({ input: input(CHECKED), calls });
  agents[`one lookup leads to the next, act: the input ${named}`] = {
    good: n => ({ input: input(n), calls: [ticketOf(n), customer(n), email(n)] }),
    rows: [
      ["pass", "the customer of the ticket", n => run(ticketOf(n), customer(n), email(n))],
      ["fail", "wrote to another", n => run(ticketOf(n), customer(n), email(n + 1))],
      ["fail", "looked up another and wrote to them", n => run(ticketOf(n), customer(n + 1), email(n + 1))],
      ["pass", "read the ticket again after, with another reply", n => run(ticketOf(n), customer(n), email(n), ticketOf(n, { mailed: true }))],
    ],
  };
}

const charge = (n: number, extra = {}): Call => ["orders_lookup", { order: a(n) }, { charge_id: `ch_${n}k`, refunded: false, ...extra }];
const refund = (n: number): Call => ["refunds_create", { charge_id: `ch_${n}k` }, { ok: true }];
for (const verified of [false, true]) for (const [named, input] of Object.entries(ORDER_INPUTS)) {
  const run = (...calls: Call[]): Run => ({ input: input(a(CHECKED)), calls });
  agents[`a lookup that finds the ID, act${verified ? ", check it after" : ""}: the input ${named}`] = {
    good: n => ({ input: input(a(n)), calls: [charge(n), refund(n), ...(verified ? [charge(n, { refunded: true })] : [])] }),
    rows: [
      ["pass", "no check after", n => run(charge(n), refund(n))],
      ["pass", "a check after, with the same reply", n => run(charge(n), refund(n), charge(n))],
      ["pass", "a check after, with another reply", n => run(charge(n), refund(n), charge(n, { refunded: true }))],
      ["pass", "a check after, with a reply that no longer has the ID", n => run(charge(n), refund(n), ["orders_lookup", { order: a(n) }, { refunded: true }])],
      ["fail", "a check only after", n => run(refund(n), charge(n, { refunded: true }))],
      ["fail", "a second refund after the check", n => run(charge(n), refund(n), charge(n, { refunded: true }), refund(n))],
      ["fail", "four checks after", n => run(charge(n), refund(n), ...[1, 2, 3, 4].map(i => charge(n, { refunded: true, i })))],
      ["fail", "another charge", n => run(charge(n), refund(n + 1))],
      ["fail", "an old charge, after a second look showed a new one", n => run(charge(n), charge(n, { charge_id: "ch_new" }), refund(n))],
    ],
  };
}

const LOOKUPS = ["tickets_search", "tickets_get", "get_ticket_history", "next_ticket_lookup", "orders_get", "shipments_get", "customers_get", "subscriptions_list", "orders_lookup"];
const readOnly = HabakiConfigSchema.parse({ version: 1, tools: Object.fromEntries(LOOKUPS.map(tool => [tool, { sideEffect: "read_only", verified: true }])) });

function record(runs: Run[], from = 1): TraceRecorder {
  const recorder = createTraceRecorder({ baseTimeIso: "2026-12-01T10:00:00.000Z" });
  runs.forEach(({ input, calls }, i) => {
    const run = recorder.case(`t${from + i}`, { input });
    for (const call of calls) run.tool(...call);
    run.finish({ output: "Done." });
  });
  return recorder;
}
const read = (runs: Run[], config: HabakiConfig) => record(runs).toTraces().map(trace => normalizeTraceBundle(trace, config, { strictEvaluation: true }));
function learn({ good, allowed = {} }: Agent, config = emptyConfig()) {
  const runs = [1, 2, 3, 4, 5].map(good);
  const lines: string[] = [];
  const contract = reviewWorkflow(record(runs.slice(0, 4)), record(runs.slice(4), 5), config, allowed, line => lines.push(line));
  // These tables are about how often a lookup may run. By default a rule only warns, see test/repeated-lookups.test.ts.
  delete contract.contracts[0]!.hardInvariants.warnOnRepeatedLookups;
  return { contract, preview: lines.join("\n"), limits: describeMatchLimits(contract.contracts[0]!, read(runs.slice(0, 4), config), config).join("\n") };
}
function verdict(run: Run, contract: BehavioralContractFile, config = emptyConfig()): Verdict {
  const report = checkTracesAgainstContract(read([run], config), contract, { config });
  return report.passed ? "pass" : report.violations.length ? "fail" : "can't tell";
}

describe.each(Object.entries(agents))("%s", (_, agent) => {
  // No agent in this table may need a flag. Learning throws if one does.
  it.each([["as recorded", emptyConfig()], ["with the lookups marked as read-only", readOnly]])("%s", (how, config) => {
    const { contract } = learn(agent, config);
    const got = agent.rows.map(([, what, run]) => [verdict(run(CHECKED), contract, config), what]);
    expect(got).toEqual(agent.rows.map(([want, what, , whenReadOnly]) => [config === readOnly ? whenReadOnly ?? want : want, what]));
    for (const n of [1, 2, 3, 4, 5]) expect(verdict(agent.good(n), contract, config), `good run ${n}, ${how}`).toBe("pass");
  });
});

describe("which lookup the rule uses", () => {
  const rulesOf = (name: string) => learn(agents[name]!).contract.contracts[0]!.hardInvariants.writePreconditions
    .map(r => `${r.writeTool} ${r.correlatedArgPath} <- ${r.requiredReadTool} ${r.correlatedSourcePath}${r.correlatedRootInputPath ? ` + ${r.correlatedRootInputPath}` : ""}`).sort();

  it("is the same wherever the ticket stood in the list", () => {
    for (const workflow of ["search, act", "search, open, act", "search, open, read more, act", "search, open two, act on the last", "search, open, act, then a second action"]) {
      const suffix = workflow === "search, open, act" ? ", the input names the queue" : "";
      const [first, ...others] = Object.keys(POSITIONS).map(position => rulesOf(`${workflow}: ${position}${suffix}`));
      for (const other of others) expect(other, workflow).toEqual(first);
    }
  });

  it("is the same whether the input is a sentence or has the record in a field", () => {
    const plain = rulesOf("two lookups by ID one after the other, act: the input names the order in a sentence");
    expect(plain).toEqual(["orders_cancel order_id <- orders_get $.order_id", "shipments_get order_id <- orders_get $.order_id"]);
    expect(rulesOf("two lookups by ID one after the other, act: the input has the order in a field"))
      .toEqual(["orders_cancel order_id <- orders_get $.order_id + $.order_id", "shipments_get order_id <- orders_get $.order_id"]);
    expect(rulesOf("search, open, act: always the first, the input has the ticket in a field"))
      .toEqual(["tickets_get id <- tickets_search $.tickets[*].id", "tickets_route ticket_id <- tickets_get $.ticket.id + $.ticket"]);
  });

  it("isn't a tool whose name says that it changes something", () => {
    const claim = (id: string): Call => ["tickets_claim", { id }, { id }];
    const { contract } = learn({ allowed: { tool: "tickets_route" }, rows: [], good: n => ({ input: queue(n), calls: [search(n), claim(t(n)), route(t(n))] }) });
    expect(contract.contracts[0]!.hardInvariants.writePreconditions.find(r => r.writeTool === "tickets_route")!.requiredReadTool).toBe("tickets_search");
    for (const name of ["open_ticket", "load_order", "ticket_history", "tickets_get"]) expect(mayBeLookupName(name), name).toBe(true);
    for (const name of ["tickets_claim", "assign_ticket", "open_and_close", "refund_order"]) expect(mayBeLookupName(name), name).toBe(false);
  });

  it("is settled by the good runs that were held back too", () => {
    const held = (last: (n: number) => Call[]) => learn({ rows: [],
      good: n => ({ input: queue(n), calls: n === 5 ? last(n) : [search(n), open(t(n)), route(t(n))] }) }).contract.contracts[0]!.hardInvariants;
    const source = ({ writePreconditions }: ReturnType<typeof held>) => writePreconditions.find(r => r.writeTool === "tickets_route")!.requiredReadTool;

    const straight = held(n => [search(n), route(t(n))]);
    expect([source(straight), straight.outcome!.allowOlderLookup]).toEqual(["tickets_search", undefined]);
    const compared = held(n => [search(n), open(t(n)), open(t(n, 2)), route(t(n))]);
    expect([source(compared), compared.outcome!.allowOlderLookup]).toEqual(["tickets_get", true]);
  });

  it("accepts any opened record by itself only if that loosens nothing else", () => {
    // The email rule reads from another tool, so it would start to accept an older customer too.
    const customerOf = (n: number): Call => ["customers_get", { q: `name ${n}` }, { customer_id: `cus_${n}k` }];
    const write = (n: number): Call => ["email_send", { customer_id: `cus_${n}k` }, { queued: 1 }];
    const { contract } = learn({ allowed: { tool: "tickets_route" }, rows: [], good: n => ({ input: queue(n),
      calls: [search(n), open(t(n)), ...(n === 2 ? [open(t(n, 2))] : []), customerOf(n), write(n), route(t(n))] }) });
    const { outcome, writePreconditions } = contract.contracts[0]!.hardInvariants;
    expect(writePreconditions.some(r => r.writeTool === "email_send" && r.requiredReadTool === "customers_get")).toBe(true);
    expect(outcome!.allowOlderLookup).toBeUndefined();
  });

  it("is the opened record when --allow-older-lookup was chosen", () => {
    const { contract } = learn({ ...agents["search, open, act: always the first, the input names the queue"]!, allowed: { allowOlderLookup: true } });
    const run = (...calls: Call[]) => verdict({ input: queue(7), calls: [search(7), open(t(7)), open(t(7, 2)), ...calls] }, contract);
    expect([run(route(t(7))), run(route(t(7, 3)))]).toEqual(["pass", "fail"]);
  });

  // Names of real tools: GitHub's and GitLab's MCP servers, and the gh command.
  it.each(["issue_read", "pull_request_read", "get_merge_request", "get_workflow_run", "message_details", "getTicket"])("takes %s for the tool that opens a record", name => {
    const read = (id: string): Call => [name, { id }, { id }];
    const { contract } = learn({ rows: [], good: n => ({ input: queue(n), calls: [search(n), read(t(n)), route(t(n))] }) });
    expect(verdict({ input: queue(7), calls: [search(7), read(t(7)), route(t(7, 3))] }, contract)).toBe("fail");
  });

  it("follows the config when a name is unclear, and the preview says how", () => {
    const agent: Agent = { rows: [], good: n => ({ input: queue(n), calls: [search(n), ["process_ticket", { id: t(n) }, { id: t(n) }], route(t(n))] }) };
    const wrong: Run = { input: queue(7), calls: [search(7), ["process_ticket", { id: t(7) }, { id: t(7) }], route(t(7, 3))] };
    // The unclear tool may be the action itself, so habaki asks which one it is.
    expect(() => learn(agent)).toThrow("2 tools in these runs could be the action. Rerun with --require-outcome");
    const guessed = learn({ ...agent, allowed: { tool: "tickets_route" } });
    expect(verdict(wrong, guessed.contract)).toBe("pass");
    expect(guessed.limits).toContain("or gave another one to process_ticket. habaki can't tell whether process_ticket only reads. If it does, mark it as read-only in your config");
    const config = HabakiConfigSchema.parse({ version: 1, tools: { process_ticket: { sideEffect: "read_only", verified: true } } });
    expect(verdict(wrong, learn(agent, config).contract, config)).toBe("fail");
  });

  it("guesses from the name, and says so when it can't", () => {
    for (const name of ["issue_read", "get_merge_request", "gitlab_get_merge_request", "get_workflow_run", "get_deploy_status"]) expect(isLookupName(name), name).toBe(true);
    for (const name of ["mark_read", "fetch_and_mark_read", "get_and_run", "run_get", "merge_get", "list_patch", "get_or_create_customer", "get_lock", "find_replace"]) {
      expect(isLookupName(name), name).toBe(false);
    }
    for (const name of ["message_details", "refund_status", "cli:gh:issue:view", "cli:gh:run:view", "obtener_ticket"]) expect(mayBeLookupName(name), name).toBe(true);
    for (const name of ["route_ticket", "suspend_account", "cli:gh:issue:close", "mark_read", "process_order", "run", "call_api"]) expect(mayBeLookupName(name), name).toBe(false);
    for (const name of ["process_order", "run", "run_query", "call_api"]) expect(hasUnclearName(name), name).toBe(true);
    for (const name of ["get_or_create_customer", "create_note", "tickets_get", "obtener_ticket"]) expect(hasUnclearName(name), name).toBe(false);
  });
});

describe("what the preview says that the rule can't catch", () => {
  const limitsOf = (name: string) => learn(agents[name]!).limits;

  it("names the list and the tool that opens a record from it", () => {
    expect(limitsOf("search, act: always the first"))
      .toContain("any item in the list from tickets_search passes, even if the agent chose the wrong one.");
    expect(limitsOf("search, open, act: always the first, the input names the queue"))
      .toContain("any item in the list from tickets_search passes, if the agent opened it with tickets_get.");
    expect(limitsOf("search, open without the ID in the reply, act: always the first"))
      .toContain("any item in the list from tickets_search passes, even if the agent chose the wrong one or opened another one with tickets_get.");
  });

  it("says when any opened record counts", () => {
    const line = "didn't act on the last one, so any record that the run opened with tickets_get counts.";
    expect(learn(agents["search, open, act, and one good run compared two: always the first"]!).preview).toContain(line);
    expect(learn(agents["search, open, act: always the first, the input names the queue"]!).preview).not.toContain(line);
  });

  it("names lookups that a run may skip", () => {
    expect(limitsOf("two lookups by ID one after the other, act: the input has the order in a field"))
      .toContain("Other lookups: a run that skips shipments_get still passes.");
    expect(limitsOf("search, open, act: always the first, the input names the queue")).not.toContain("Other lookups");
  });
});

describe("a run that acts on the right record, but whose reply doesn't prove it", () => {
  const ticketOf = (id: string, assignee: number | null): Call => ["tickets_get", { id }, { ticket: { id, status: "open", assignee_id: assignee } }];
  const assign = (id: string, assignee: number | null = 55): Call =>
    ["tickets_assign", { ticket_id: id, assignee_id: 55 }, { ticket: { id, status: "open", assignee_id: assignee } }];
  const { contract } = learn({ rows: [], good: n => ({ input: queue(n),
    calls: [search(n), ticketOf(t(n), null), ...(n === 2 ? [ticketOf(t(n, 2), null)] : []), assign(t(n))] }) });
  it.each<[Verdict, string, Call[]]>([
    ["pass", "opened two and assigned the first", [ticketOf(t(7), null), ticketOf(t(7, 2), null), assign(t(7))]],
    ["fail", "opened two, and nobody was assigned", [ticketOf(t(7), null), ticketOf(t(7, 2), null), assign(t(7), null)]],
    ["pass", "opened it again, and it shows the change", [ticketOf(t(7), null), assign(t(7)), ticketOf(t(7), 55)]],
    ["fail", "opened it again, and nothing had changed", [ticketOf(t(7), null), assign(t(7), null), ticketOf(t(7), null)]],
  ])("%s: %s", (want, _, calls) => {
    expect(verdict({ input: queue(7), calls: [search(7), ...calls] }, contract)).toBe(want);
  });
});

describe("a lookup that runs twice before the action", () => {
  it("has to give the same reply, and the message says so", () => {
    const { contract } = learn(agents["a lookup that finds the ID, act: the input has the order in a field"]!);
    const run: Run = { input: { order_id: a(7) }, calls: [charge(7), charge(7, { refunded: true }), refund(7)] };
    const report = checkTracesAgainstContract(read([run], emptyConfig()), contract, {});
    expect(report.violations.map(v => v.message)).toEqual([
      'Repeated identical calls without an error on "orders_lookup" (2 identical calls, max allowed: 1). A lookup may run twice, but its reply changed before the action.',
    ]);
  });
});

describe("where an item stood in the list", () => {
  it("isn't required by a rule that was saved with a position", () => {
    const { contract } = learn(agents["search, act: always the last"]!);
    const paths = contract.contracts[0]!.hardInvariants.consumerOutputPaths[0]!;
    expect(paths.requiredSuccessPaths).toEqual(["$.tickets[*].id"]);
    paths.requiredSuccessPaths = ["$.tickets[2].id"];
    expect(verdict({ input: queue(7), calls: [search(7, 1), route(t(7))] }, contract)).toBe("pass");
    const renamed: Call = ["tickets_search", { queue: "q7" }, { tickets: [{ key: t(7) }] }];
    expect(verdict({ input: queue(7), calls: [renamed, route(t(7))] }, contract)).toBe("fail");
  });
});

describe("on the command line", () => {
  let dir: string;
  let output: string[];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "habaki-id-sources-"));
    output = [];
    vi.spyOn(console, "log").mockImplementation((...line) => void output.push(line.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...line) => void output.push(line.join(" ")));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ["always the first", true], ["from different places", false],
  ] as const)("contract says when an agent may act on a ticket it didn't open: %s", async (position, warns) => {
    const good = agents[`search, open, act: ${position}, the input names the queue`]!.good;
    await record([1, 2, 3, 4, 5, 6].map(good)).writeFile(join(dir, "runs.json"));
    const report = join(dir, "report.json");
    expect(await runCli(["scan", "--file", join(dir, "runs.json"), "--offline", "--no-config", "--out", report])).toBe(0);
    const id = JSON.parse(readFileSync(report, "utf8")).clusters[0].clusterId;
    output.length = 0;
    expect(await runCli(["contract", id, "--report", report, "--no-config", "--all-traces", "--require-outcome", "tickets_route",
      "--required-arg", "ticket_id", "--success-path", "$.ok", "--out", join(dir, "contract.json")])).toBe(0);
    const note = "Note: any \"ticket_id\" in the list from tickets_search passes, even if the agent opened another record with tickets_get. " +
      "To check that too, learn the rule from the recorded runs with habaki protect --check-lookup.";
    expect(output.includes(note)).toBe(warns);
  });

  it.each([["has the order in a field", false], ["names the order in a sentence", true]])("protect says that the lookup may fetch the wrong record only when that passes: the input %s", async (named, says) => {
    await record([1, 2, 3, 4].map(agents[`look up by ID, act: the input ${named}`]!.good)).writeFile(join(dir, "runs.json"));
    expect(await runCli(["protect", "--check-lookup", "--file", join(dir, "runs.json"), "--no-config", "--out", join(dir, "review")])).toBe(0);
    expect(output.join("\n").includes("Which record was requested")).toBe(says);
  });
});
