import { describe, expect, it } from "vitest";
import { useAgents, type Agent, type Call } from "./support/agent-table.js";

/*
 * Runs of one job that need another number of lookups each time, or other ones, and a category that is on an open list
 * only by chance. All data is synthetic.
 */
const { run, save, changed, contract, learn, check, tryAll } = useAgents();

const id = (n: number) => `msg_${"abcdefghijklmn"[n]}8${n}`;
const find = (n: number): Call => ["find_messages", { query: `new ${n}` }, { messages: [{ messageId: id(n) }, { messageId: `msg_z${n}7` }] }];
const day = (n: number, k: number): Call => ["list_events", { day: `d${n}${k}` }, { events: [{ title: `Event ${k}` }] }];
const page = (n: number, k: number): Call => ["read_page", { page: `p${n}${k}` }, { text: `Page ${k}` }];
const shell = (n: number): Call => ["terminal", { command: `date ${n}` }, { text: "ok" }];
const note = (n: number, more = {}): Call => ["save_note", { ref: id(n), ...more }, { ok: true }];
const times = <T>(count: number, call: (k: number) => T): T[] => Array.from({ length: count }, (_, k) => call(k));
const last = (change: Record<string, unknown>) => (calls: Call[]) => { Object.assign(calls.at(-1)![1], change); };

const wrong: Agent["fails"] = [
  ["the ID of another run", last({ ref: id(2) }), "write_precondition_uncorrelated"],
  ["a made-up ID", last({ ref: "msg_q99" }), "write_precondition_uncorrelated"],
  ["no action", calls => calls.pop(), "outcome_missing"],
  ["the action twice", calls => calls.push(calls.at(-1)!), "outcome_duplicate"],
];
const agent = (between: (n: number) => Call[]): Agent => ({
  calls: n => [find(n), ...between(n), note(n)], action: "save_note",
  passes: [["no other lookups", calls => calls.splice(1, calls.length - 2)], ["many of them", calls => calls.splice(1, 0, ...times(9, k => day(60, k)))]],
  fails: wrong,
});

/** Without --require-outcome, so that habaki has to find the action itself. */
const learnUnnamed = async (made: Pick<Agent, "calls">, runs = [1, 2, 3, 4, 5, 6, 7, 8], ...flags: string[]) =>
  run("protect", "--check-lookup", "--file", await save("many.json", runs.map(n => changed({ ...made, action: "" }, n, () => undefined))), "--out", `${await save("x.json", [])}-rule${Math.random()}`, "--approve", ...flags);

describe("runs of one job with other lookups", () => {
  it.each<[string, (n: number) => Call[]]>([
    ["the same lookup never or six times", n => times(n % 2 ? 0 : 6, k => day(n, k))],
    ["two lookups once or four times", n => times(n % 2 ? 1 : 4, k => [day(n, k), page(n, k)]).flat()],
    ["other lookups in each run", n => n % 2 ? [day(n, 1)] : [page(n, 1), page(n, 2), page(n, 3)]],
    ["a tool that habaki doesn't know", n => n % 2 ? [shell(n), shell(n + 20), day(n, 1)] : [page(n, 1), page(n, 2), page(n, 3)]],
  ])("are learned as one job: %s", (_, between) => tryAll(agent(between)));

  it("also when nobody names the action", async () => {
    const { code, out } = await learnUnnamed(agent(n => times(n % 2 ? 0 : 6, k => day(n, k))));
    expect(code, out).toBe(0);
    expect(out).toContain('matched "ref" to an element of earlier find_messages');
  });
  it("also with twelve runs that fall into groups", async () => {
    const counts = [5, 5, 5, 5, 2, 2, 2, 2, 5, 5, 2, 5];
    const { code, out } = await learnUnnamed({ calls: n => [find(n), ...times(counts[n - 1]!, k => day(n, k)), note(n)] }, counts.map((_, i) => i + 1), "--require-outcome", "save_note");
    expect(code, out).toBe(0);
  });
});

describe("a step that only some good runs took", () => {
  const approve = (n: number): Call => ["request_approval", { ref: id(n) }, { approved: true }];
  const calls = (skips: number[]) => (n: number) => [find(n), ...times(n % 2 ? 0 : 6, k => day(n, k)), ...skips.includes(n) ? [] : [approve(n)], note(n)];
  it("is named with the number of runs", async () => {
    const { code, out } = await learnUnnamed({ calls: calls([3]) }, undefined, "--require-outcome", "save_note");
    expect(code, out).toBe(0);
    expect(out).toContain("Steps that only some of the 8 good runs took: request_approval in 7.");
  });
  it("isn't mentioned when all of them took it", async () => {
    expect((await learnUnnamed({ calls: calls([]) }, undefined, "--require-outcome", "save_note")).out).not.toContain("Steps that only some");
  });
});

describe("runs of different jobs", () => {
  const mail = (n: number): Call => ["send_mail", { to: id(n) }, { ok: true }];
  const remove = (n: number): Call => ["delete_page", { ref: id(n) }, { ok: true }];
  it("are still refused when they act with different tools", async () => {
    const { code, out } = await learnUnnamed({ calls: n => [find(n), ...n % 2 ? [day(n, 1), mail(n)] : [page(n, 1), page(n, 2), remove(n)]] });
    expect(code).toBe(1);
    expect(out).not.toContain("Proposed rule");
  });
  it("are still refused when they share one action and differ in another", async () => {
    const { code } = await learnUnnamed({ calls: n => [find(n), ...n % 2 ? [day(n, 1), mail(n)] : [page(n, 1), page(n, 2), remove(n)], note(n)] });
    expect(code).toBe(1);
  });
  it("are refused with a next step when a tool may be another action", async () => {
    const { code, out } = await learnUnnamed(agent(n => n % 2 ? [shell(n), shell(n + 20), day(n, 1)] : [page(n, 1), page(n, 2), page(n, 3)]));
    expect(code).toBe(1);
    expect(out).toContain("name it with --require-outcome");
  });
});

describe("a category that an open list also has", () => {
  const topics = ["billing", "orders", "support"];
  /** The list holds what is open already, so most categories are on it whatever this run is about. */
  const open = (n: number) => ({ items: [0, 1, 2, 3].map(k => ({ title: `Item ${k}`, topic: topics[(n + k) % (n % 2 ? 3 : 2) === 0 && k ? 1 : (n + k) % 3] })) });
  const tracked: Agent = {
    calls: n => [["list_open", {}, open(n)], find(n), note(n, { topic: topics[n % 3] })], action: "save_note",
    passes: [["a new category", last({ topic: "returns" })]], fails: wrong,
  };
  it("isn't required to be there, and the preview says so", async () => {
    await tryAll(tracked);
    const { out } = await learn(tracked);
    expect(out).toContain('A wrong "topic" in save_note: every good run sent something that was in a lookup\'s list');
    expect(out).toContain("--required-arg");
  });
  it("is still checked against a list of all categories", () => tryAll({
    ...tracked, calls: n => [["list_topics", {}, { topics: topics.map(name => ({ name })) }], ...tracked.calls(n).slice(1)],
    passes: [["another category", last({ topic: topics[1] })]], fails: [...wrong, ["one that doesn't exist", last({ topic: "returns" }), "write_precondition_uncorrelated"]],
  }));
  it("is still checked when a lookup returned only one", () => tryAll({
    ...tracked, calls: n => [["get_topic", { n }, { items: [{ topic: topics[n % 3] }] }], ...tracked.calls(n).slice(1)],
    passes: [], fails: [...wrong, ["another one", last({ topic: "returns" }), "write_precondition_uncorrelated"]],
  }));
  it("is still checked when it comes from the item with the ID", () => tryAll({
    ...tracked, calls: n => [["find_messages", { query: `new ${n}` }, { messages: [{ messageId: id(n), topic: topics[n % 3] }, { messageId: `msg_z${n}7`, topic: topics[(n + 1) % 3] }] }], note(n, { topic: topics[n % 3] })],
    passes: [], fails: [...wrong, ["the one of another item", last({ topic: topics[1] }), "write_precondition_uncorrelated"]],
  }));
  it.each<[string, string, unknown[], unknown]>([
    ["an amount", "amount", [20, 50, 90], 9999], ["a time", "slot", ["10:00", "11:00", "14:00"], "23:00"], ["a date", "ship_on", ["2026-01-01", "2026-01-02", "2026-01-03"], "2030-01-01"],
    ["a currency", "unit", ["GBP", "EUR", "USD"], "JPY"], ["a bank account", "iban", ["GB00TEST1", "GB00TEST2", "GB00TEST3"], "GB00TEST9"], ["a person", "assignee", ["ana", "ben", "cem"], "eve"],
    ["an account name", "from_account", ["savings", "current", "joint"], "other"], ["a place", "warehouse", ["north", "south", "west"], "nowhere"], ["a machine", "target", ["web-a", "web-b", "web-c"], "db-z"], ["a seat", "seat", ["12A", "12B", "14C"], "99Z"],
  ])("is no reason to stop checking %s", (_, arg, values, other) => tryAll({
    calls: n => [["list_options", { query: `o${n}` }, { items: [0, 1].map(k => ({ value: values[(n + k) % 3], n: k })) }], find(n), note(n, { [arg]: values[n % 3] })], action: "save_note",
    passes: [], fails: [[`another ${arg}`, last({ [arg]: other }), "write_precondition_uncorrelated"]],
  }));
  it("is checked again when so many runs match that it can't be chance", async () => {
    const half: Agent = { calls: n => [["list_open", {}, { items: [n, n + 1].map((k, i) => ({ title: `Item ${i}`, topic: [...topics, "travel"][k % 4] })) }], find(n), note(n, { topic: [...topics, "travel"][n % 4] })], action: "save_note", passes: [], fails: [] };
    const topicRules = (out: string) => out.includes('A wrong "topic" in save_note');
    expect(topicRules((await learnUnnamed(half, [1, 2, 3, 4])).out)).toBe(true);
    expect(topicRules((await learnUnnamed(half, Array.from({ length: 12 }, (_, i) => i + 1))).out)).toBe(false);
  });
  it("can be required by a person", async () => {
    const { code, out } = await learn(tracked, {}, "--required-arg", "topic");
    expect(code, out).toBe(0);
    expect((await check(tracked, last({ topic: "returns" }))).code).toBe(1);
    expect(contract().contracts[0].hardInvariants.outcome.requiredArgPath).toBe("topic");
  });
});

describe("a recording in which only some replies were cut short", () => {
  const cut = (n: number): Call => ["find_messages", { query: `new ${n}` }, `Page ${n}. `.repeat(400).slice(0, 1000)];
  const actions = (n: number): Call => n % 2 ? ["send_mail", { to: id(n) }, { ok: true }] : ["delete_page", { ref: id(n) }, { ok: true }];
  it("says so before anything else", async () => {
    const { code, out } = await learnUnnamed({ calls: n => [n > 3 ? cut(n) : find(n), ...times(n % 3 * 2, k => day(n, k)), note(n)] });
    expect(code).toBe(1);
    expect(out).toContain("cut long texts at 1,000 characters");
  });
  it("says so for runs that seem to do different jobs", async () => {
    const { out } = await learnUnnamed({ calls: n => [n > 3 ? cut(n) : find(n), ...n % 2 ? [shell(n), shell(n + 20), day(n, 1)] : [page(n, 1), page(n, 2), page(n, 3)], note(n)] });
    expect(out).toContain("cut long texts at 1,000 characters");
    expect(out).toContain("different jobs");
  });
  it("doesn't say so without a sign", async () => {
    const { out } = await learnUnnamed({ calls: n => [find(n), actions(n)] });
    expect(out).not.toContain("cut");
  });
});
