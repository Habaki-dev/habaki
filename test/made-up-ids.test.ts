import { describe, expect, it } from "vitest";
import { checkTracesAgainstContract, formatCheckReport, type CheckCaseDetail } from "../src/analyze/check.js";
import { isWorkedOut, showsValue } from "../src/analyze/same-value.js";
import { emptyConfig } from "../src/config.js";
import { describeRuleInPlainEnglish } from "../src/emit/plain-english.js";
import { parseTraceText } from "../src/ingest/file.js";
import { normalizeTraceBundle } from "../src/ingest/normalizer.js";
import { BehavioralContractFileSchema, type BehavioralContractFile } from "../src/ir/contract.js";
import { diagnoseWorkflow } from "../src/protect/diagnose.js";
import { describeMatchLimits, ReviewError, reviewWorkflow, type Choices } from "../src/protect/review.js";
import { createTraceRecorder, type TraceRecorder } from "../src/sdk/recorder.js";

// Every person, item and address here is invented.
type Call = [name: string, input: Record<string, unknown>, output: unknown, opts?: Record<string, unknown>];
interface Run { input: unknown; calls: Call[] }

function record(runs: Run[]): TraceRecorder {
  const recorder = createTraceRecorder({ baseTimeIso: "2026-12-01T10:00:00.000Z" });
  runs.forEach(({ input, calls }, i) => {
    const run = recorder.case(`t${i + 1}`, { input });
    for (const [name, args, output, opts] of calls) run.tool(name, args, output, opts);
    run.finish({ output: "done" });
  });
  return recorder;
}
const normalize = (runs: Run[]) => record(runs).toTraces().map(t => normalizeTraceBundle(t, emptyConfig(), { strictEvaluation: true }));
function learn(runs: Run[], choices: Choices = {}) {
  const lines: string[] = [];
  // The last run is the holdout, recorded with the others so that every case has its own label.
  const traces = normalize(runs);
  const contract = reviewWorkflow(traces.slice(0, -1), traces.slice(-1), emptyConfig(), choices, line => lines.push(line));
  return {
    contract, preview: lines.join("\n"), rule: contract.contracts[0]!.hardInvariants.writePreconditions[0]!,
    limits: describeMatchLimits(contract.contracts[0]!, traces.slice(0, -1), emptyConfig()).join("\n"),
  };
}
function check(run: Run, contract: BehavioralContractFile, allowUnverified = false) {
  const details: CheckCaseDetail[] = [];
  const report = checkTracesAgainstContract(normalize([run]), contract, { allowUnverified, onCaseDetail: d => details.push(d) });
  return {
    passed: report.passed, detail: details[0]!, text: formatCheckReport(report, "text", { caseDetails: details, contractFile: contract }),
    reasons: [...report.violations.map(v => v.kind), ...report.warnings.filter(w => w.metadata.blocking).map(w => w.kind)],
  };
}
const rejects = (run: () => unknown): ReviewError => {
  try { run(); } catch (error) { if (error instanceof ReviewError) return error; throw error; }
  throw new Error("Expected a ReviewError");
};

const PEOPLE: Array<[string, string]> = [
  ["Maya Ortiz", "emp-2201"], ["Tom Reed", "emp-2214"], ["Li Wen", "emp-2230"], ["Ana Silva", "emp-2247"], ["Raj Patel", "emp-2259"],
];
const find = (name: string, reply: unknown): Call => ["find_employee", { name }, reply];
const balance = (id: string, more: Record<string, unknown> = {}): Call => ["get_balance", { employee_id: id }, { employee_id: id, days_left: 9, ...more }];
const book = (id: string): Call => ["book_leave", { employee_id: id, days: 2 }, { ok: true }];
const leave = (name: string, id: string, sent = id): Run => ({
  input: `Book 2 days off for ${name}`, calls: [find(name, `${name}, employee id ${id}, London`), balance(sent), book(sent)],
});
const good = PEOPLE.map(([name, id]) => leave(name, id));

describe("a lookup that only repeats the ID it was given", () => {
  const { contract, preview, rule, limits } = learn(good);

  it("learns the rule and says what the match rests on", () => {
    expect(rule).toMatchObject({ requiredReadTool: "get_balance", correlatedArgPath: "employee_id" });
    expect(rule.allowUnseenValue).toBeUndefined();
    expect(preview).toContain("get_balance only repeats it, so it must also be in the run's input, the model's instructions or an earlier reply.");
    expect(preview).toContain("✓ The same wrong \"employee_id\" in get_balance and book_leave caught (outcome_id_unseen)");
    expect(limits).toContain("any value from the run's input, the model's instructions or an earlier reply passes");
  });

  it("passes the right ID", () => {
    for (const run of good) expect(check(run, contract).reasons).toEqual([]);
  });

  it("doesn't pass an invented ID or somebody else's, even with --allow-unverified", () => {
    for (const sent of ["emp-9999", "emp-2214"]) {
      const result = check(leave("Maya Ortiz", "emp-2201", sent), contract, true);
      expect(result).toMatchObject({ passed: false, reasons: ["outcome_id_unseen"] });
      expect(result.text).toContain("nothing shows where book_leave's ID came from");
      expect(result.text).not.toContain(sent);
    }
  });

  it("doesn't let one repeating tool vouch for another", () => {
    const run = leave("Maya Ortiz", "emp-2201", "emp-9999");
    run.calls.splice(1, 0, ["get_profile", { id: "emp-9999" }, { id: "emp-9999", team: "sales" }]);
    const wide = learn(PEOPLE.map(([name, id]) => {
      const each = leave(name, id);
      each.calls.splice(1, 0, ["get_profile", { id }, { id, team: "sales" }]);
      return each;
    }), { arg: "employee_id" }).contract;
    expect(check(run, wide).reasons).toEqual(["outcome_id_unseen"]);
  });

  it("doesn't count a reply that came after the action", () => {
    const run = leave("Maya Ortiz", "emp-2201", "emp-9999");
    run.calls.push(["find_employee", { name: "Someone" }, "Someone, employee id emp-9999"]);
    expect(check(run, contract).reasons).toEqual(["outcome_id_unseen"]);
  });

  it.each([
    ["the input as a field", { employee: "emp-2288" }, null],
    ["the input as a sentence", "Book 2 days off for employee EMP-2288.", null],
    ["the input, written another way", "Book leave for employee 2288", null],
    ["a chat message in the input", { messages: [{ role: "user", content: "it's emp-2288, thanks" }] }, null],
    ["a structured reply", "Book leave for Zoe", { matches: [{ id: "emp-2288" }] }],
    ["a key of a reply", "Book leave for Zoe", { "emp-2288": "Zoe" }],
    ["JSON inside a text reply", "Book leave for Zoe", "[{\"id\":\"emp-2288\"}]"],
  ])("passes when the ID is in %s", (_, input, reply) => {
    expect(check({ input, calls: [find("Zoe", reply ?? "one match"), balance("emp-2288"), book("emp-2288")] }, contract).reasons).toEqual([]);
  });

  it("fails when the lookup repeats the ID beside an error", () => {
    for (const error of ["no such employee", { code: 404 }, ["missing"], true]) {
      const run: Run = { input: "Book leave for emp-9999", calls: [find("Zoe", "?"), balance("emp-9999", { days_left: null, error }), book("emp-9999")] };
      const result = check(run, contract);
      expect(result.reasons).toEqual(["write_precondition_errored"]);
      expect(result.text).toContain("get_balance replied with an error, yet book_leave still ran.");
    }
    for (const error of [null, "", "none", [], {}, false, 0]) {
      const run = leave("Maya Ortiz", "emp-2201");
      run.calls[1] = balance("emp-2201", { error });
      expect(check(run, contract).reasons).toEqual([]);
    }
  });

  it("says that evidence is missing when the input wasn't recorded, and --allow-unverified covers that", () => {
    const run = { ...leave("Maya Ortiz", "emp-2201", "emp-9999"), input: null };
    expect(check(run, contract).reasons).toEqual(["outcome_evidence_unavailable"]);
    expect(check(run, contract, true).passed).toBe(true);
  });
});

describe("good runs that don't show where the ID came from", () => {
  const NOTES: Record<string, string> = { "emp-2201": "red", "emp-2214": "blue", "emp-2230": "green", "emp-2247": "black", "emp-2259": "white" };
  const silent = (id: string, sent = id): Run => ({ input: `Book leave as agreed, folder ${NOTES[id]}`, calls: [find(id, "found"), balance(sent), book(sent)] });
  // find_employee is called with the ID here, so it repeats it as well.
  const { contract, preview, rule, limits } = learn(PEOPLE.map(([, id]) => silent(id)));

  it("learns the rule, but never says that a wrong ID is caught", () => {
    expect(rule.allowUnseenValue).toBe(true);
    expect(BehavioralContractFileSchema.parse(JSON.parse(JSON.stringify(contract)))).toEqual(contract);
    expect(preview).toContain("A made-up \"employee_id\" passes. get_balance only repeats it, and 4 of 4 runs don't show where it came from.");
    expect(preview).toContain("! Not caught: a made-up \"employee_id\", when both tools get the same one");
    expect(preview).not.toMatch(/ID match|Wrong employee_id/);
    expect(limits).toContain("A made-up \"employee_id\":");
    expect(describeRuleInPlainEnglish(contract.contracts[0]!)).toContain("A made-up \"employee_id\" passes");
    const diagnosis = diagnoseWorkflow({
      choices: {}, config: emptyConfig(), hasConfig: false, hasHoldout: false,
      train: { traces: normalize(PEOPLE.map(([, id]) => silent(id))), format: "normalized" },
    });
    expect(diagnosis.verdict).toBe("eligible");
    expect(diagnosis.outsideContractScope.join("\n")).toContain("An ID that the agent makes up");
  });

  it("still catches two different IDs", () => {
    expect(check(silent("emp-2201"), contract).passed).toBe(true);
    const run = silent("emp-2201");
    run.calls[2] = book("emp-2214");
    expect(check(run, contract).reasons).toEqual(["write_precondition_uncorrelated"]);
  });

  it("can't tell with a rule saved before this, and prints how to learn it again", () => {
    const old = structuredClone(contract);
    delete old.contracts[0]!.hardInvariants.writePreconditions[0]!.allowUnseenValue;
    const result = check(silent("emp-2201"), old);
    expect(result.reasons).toEqual(["outcome_id_unseen"]);
    expect(result.text).toContain("habaki protect --file good.jsonl --require-outcome book_leave --required-arg employee_id --out ./review-new");
  });

  it("refuses when only the holdout doesn't show it", () => {
    const error = rejects(() => learn([...good.slice(0, 4), silent("emp-2259")]));
    expect(error.reasons).toEqual(["outcome_id_unseen"]);
    expect(error.message).toContain("nothing in the run shows where that ID came from");
  });
});

describe("an ID that only the model's messages show", () => {
  type Message = Record<string, unknown>;
  interface Chat { system?: string; before?: Message[]; user: string; id: string; sent?: string; note?: (made: string) => string }
  /** An agent with recorded model calls: get_order, then cancel_order. */
  function chat(n: number, { system = "You are a shop agent.", before = [], user, id, sent = id, note }: Chat) {
    const traceId = `chat-${n}`;
    let ms = Date.UTC(2026, 11, 1, 10, n);
    const time = () => new Date(ms += 100).toISOString();
    const observations: Message[] = [{ id: `${traceId}-0`, traceId, type: "AGENT", name: "agent", input: user, output: "done", startTime: time() }];
    const add = (type: string, name: string, input: unknown, output: unknown) =>
      observations.push({ id: `${traceId}-${observations.length}`, traceId, parentObservationId: `${traceId}-0`, type, name, input, output, startTime: time(), endTime: time() });
    const messages: Message[] = [{ role: "system", content: system }, ...before, { role: "user", content: user }];
    const call = (name: string, args: Message, reply: Message) => {
      const asked = { role: "assistant", content: null, tool_calls: [{ id: `c-${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] };
      add("GENERATION", "model", [...messages], asked);
      add("TOOL", name, args, reply);
      messages.push(asked, { role: "tool", tool_call_id: `c-${name}`, content: JSON.stringify(reply) }, ...(note ? [{ role: "user", content: note(sent) }] : []));
    };
    call("get_order", { order_id: sent }, { order_id: sent, status: "open" });
    call("cancel_order", { order_id: sent }, { ok: true });
    add("GENERATION", "model", [...messages], { role: "assistant", content: "Cancelled." });
    observations[0]!.endTime = time();
    return { id: traceId, traceId, tags: [`case:t${n}`], input: user, output: "done", observations };
  }
  const load = (chats: Chat[]) => parseTraceText(chats.map((c, i) => JSON.stringify(chat(i + 1, c))).join("\n"), emptyConfig(), { strictEvaluation: true }).traces;
  const IDS = ["ORD-48213", "ORD-48250", "ORD-48287", "ORD-48324", "ORD-48361"];
  const learnFrom = (chats: Chat[]) => {
    const traces = load(chats);
    return reviewWorkflow(traces.slice(0, -1), traces.slice(-1), emptyConfig(), {}, () => {});
  };
  const reasons = (one: Chat, contract: BehavioralContractFile) => checkTracesAgainstContract(load([one]), contract, {}).outcomes!.reasons;
  const id = "ORD-51007";
  const inMessage = learnFrom(IDS.map(each => ({ user: `Please cancel ${each}`, id: each })));

  it.each<[string, Chat]>([
    ["the system prompt", { system: `The customer has one open order: ${id}.`, user: "Cancel my order", id }],
    ["the chat history", { before: [{ role: "user", content: `Where is ${id}?` }, { role: "assistant", content: "It ships tomorrow." }], user: "Then cancel it", id }],
    ["a retrieved text", { before: [{ role: "user", content: [{ type: "text", text: `Mail from Ada: "please cancel ${id}"` }] }], user: "Do what the mail asks", id }],
  ])("passes when it is in %s, though the good runs had it in the user's message", (_, one) => {
    expect(reasons(one, inMessage)).toEqual({});
  });

  it("doesn't count what the model or a tool said, or notes that repeat it later", () => {
    const user = "Cancel my order";
    expect(reasons({ user, id, sent: "ORD-99999" }, inMessage)).toEqual({ outcome_id_unseen: 1 });
    expect(reasons({ user, id, before: [{ role: "assistant", content: `Is it ${id}?` }] }, inMessage)).toEqual({ outcome_id_unseen: 1 });
    const result = { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: id }] };
    expect(reasons({ user, id, before: [result] }, inMessage)).toEqual({ outcome_id_unseen: 1 });
    expect(reasons({ user, id, sent: "ORD-99999", note: made => `Notes so far: looked up ${made}` }, inMessage)).toEqual({ outcome_id_unseen: 1 });
  });

  it("learns a strict rule when the good runs have it only in the system prompt", () => {
    const contract = learnFrom(IDS.map((each, i) => ({ system: `Open order: ${each}.`, user: `Cancel my order, ${"abcde"[i]}`, id: each })));
    expect(contract.contracts[0]!.hardInvariants.writePreconditions[0]!.allowUnseenValue).toBeUndefined();
    expect(reasons({ system: `Open order: ${id}.`, user: "Cancel it", id }, contract)).toEqual({});
    expect(reasons({ system: `Open order: ${id}.`, user: "Cancel it", id, sent: "ORD-99999" }, contract)).toEqual({ outcome_id_unseen: 1 });
  });

  it("keeps the messages out of a normal scan", () => {
    const text = JSON.stringify(chat(1, { user: `Cancel ${id}`, id }));
    expect(parseTraceText(text, emptyConfig(), { strictEvaluation: true }).traces[0]!.modelTurns).toHaveLength(3);
    const scanned = parseTraceText(text, emptyConfig()).traces;
    expect(scanned[0]!.modelTurns).toBeUndefined();
    // Without them, habaki can't say that nothing shows the ID.
    const unread = parseTraceText(JSON.stringify(chat(1, { user: "Cancel my order", id })), emptyConfig()).traces;
    expect(checkTracesAgainstContract(unread, inMessage, {}).outcomes!.reasons).toEqual({ outcome_evidence_unavailable: 1 });
  });

  it("reads normalized traces back with their messages", () => {
    const traces = load([{ user: `Cancel ${id}`, id }]);
    expect(parseTraceText(JSON.stringify(traces), emptyConfig(), { strictEvaluation: true }).traces[0]!.modelTurns).toEqual(traces[0]!.modelTurns);
  });
});

describe("a value that the agent works out", () => {
  const slot = (text: string, date: string): Run => ({ input: text, calls: [["get_slots", { date }, { date, slots: ["09:00"] }], ["book_slot", { date }, { ok: true }]] });
  const alert = (text: string, city: string): Run => ({ input: text, calls: [["get_weather", { city }, { city, temp: 3 }], ["create_alert", { city }, { ok: true }]] });

  it.each([
    ["date", [4, 5, 6, 7, 8].map(d => slot(`Book a slot on 2027-01-0${d}`, `2027-01-0${d}`)), slot("Book a slot tomorrow", "2026-12-02")],
    ["city", ["Paris", "Rome", "Oslo", "Berlin", "Madrid"].map(c => alert(`Alert me about ${c}`, c)), alert("Alert me about NYC", "New York")],
  ])("accepts another %s and says that a wrong one passes", (arg, runs, other) => {
    const { contract, rule, preview, limits } = learn(runs);
    expect(rule.allowUnseenValue).toBe(true);
    expect(preview).toContain(`A wrong "${arg}" passes if both get it.`);
    expect(preview).toContain(`! Not caught: a wrong "${arg}", when both tools get the same one`);
    expect(limits).toContain(`A wrong "${arg}": the agent gives it to`);
    expect(check(other, contract).reasons).toEqual([]);
  });

  it("still asks for the source of a repository or an account name", () => {
    const label = (text: string, repo: string, number: number): Run => ({ input: text, calls: [["get_pr", { repo, number }, { repo, number, title: "t" }], ["add_label", { repo, number, label: "x" }, { ok: true }]] });
    const { contract, limits } = learn(["web", "api", "ops", "ios", "doc"].map((name, i) => label(`Triage acme/${name}#${12 + i * 7}`, `acme/${name}`, 12 + i * 7)));
    expect(limits).toMatch(/^Which ("number" and "repo"|"repo" and "number") was meant: get_pr only repeats what it is given/m);
    expect(check(label("Triage https://github.com/acme/web/pull/88", "acme/web", 88), contract).reasons).toEqual([]);
    expect(check(label("Triage acme/web#88", "acme/web", 89), contract).reasons).toEqual(["outcome_id_unseen"]);
    expect(check(label("Triage acme/web#88", "acme/wab", 88), contract).reasons).toEqual(["outcome_id_unseen"]);
  });

  it.each([["2027-01-04", true, true], ["2027-01-04T09:00:00Z", true, true], ["14:30", true, true], ["Paris", false, true], ["Paris", true, false],
    ["ORD-42", false, false], ["ada@example.com", false, false], ["20270104", false, false]])("%s, ID field %s: %s", (value, isId, expected) =>
    expect(isWorkedOut(value, isId)).toBe(expected));
});

describe("a lookup that returns a record with an error of its own", () => {
  const retry = (n: number, more: Record<string, unknown>): Run => ({
    input: `Retry job-${n}`, calls: [["get_job", { job_id: `job-${n}` }, { job_id: `job-${n}`, ...more }], ["retry_job", { job_id: `job-${n}` }, { ok: true }]],
  });
  const JOBS = [701, 712, 723, 734, 745];
  const full = { status: "failed", exit_code: 1, error: "out of memory" };

  it("learns from an agent that retries failed jobs", () => {
    const { contract, rule, limits } = learn(JOBS.map(n => retry(n, full)));
    expect(rule.allowErrorReply).toBeUndefined();
    expect(limits).not.toContain("error");
    expect(check(retry(760, full), contract).reasons).toEqual([]);
    expect(check(retry(760, { status: "not_found", exit_code: null, error: "no such job" }), contract).reasons).toEqual(["write_precondition_errored"]);
    for (const reply of [{ error_message: "no such job" }, { ok: false }, { success: false, message: "no such job" }]) {
      expect(check(retry(760, reply), contract).reasons).toEqual(["write_precondition_errored"]);
    }
  });

  it("accepts replies with only an error when good runs acted on them, and says so", () => {
    const { contract, rule, limits } = learn(JOBS.map((n, i) => retry(n, i % 2 ? { error: "out of memory" } : { error: null })));
    expect(rule.allowErrorReply).toBe(true);
    expect(BehavioralContractFileSchema.parse(JSON.parse(JSON.stringify(contract)))).toEqual(contract);
    expect(limits).toContain("A failed get_job: some of these runs acted on a reply with only the \"job_id\" and an error, so such a reply passes.");
    expect(check(retry(760, { error: "out of memory" }), contract).reasons).toEqual([]);
  });
});

describe("a lookup that found the ID", () => {
  it("isn't affected when the ID contains what was asked for", () => {
    const refund = (order: string): Run => ({
      input: `Refund the order from table ${Number(order) % 100}`, calls: [["orders_get", { order }, { charge_id: `ch_${order}` }], ["refunds_create", { charge_id: `ch_${order}` }, { ok: true }]],
    });
    const { contract, preview, limits } = learn(["1001", "1002", "1003", "1004"].map(refund));
    expect(preview).toContain("✓ Wrong \"charge_id\" from another run caught");
    expect(preview).not.toContain("only repeats");
    expect(limits).toBe("");
    expect(check(refund("1009"), contract).passed).toBe(true);
  });
});

describe("showsValue", () => {
  it.each([
    ["Refund order 42", "ORD-0042"], ["ticket #42.", 42], ["ORD-42", "42"], ["order ord_42, please", "ORD-42"], ["call (415) 555-0109", "+14155550109"],
    ["Ship to Paris", "Paris, France"], ["for Acme Corp", "acme-corp"], ["José Peña", "jose pena"], ["Send invoice 42 again", "INV-2026-0042"], ["two glass jars", "glass-jar"], ["a jar made of glass", "glass-jar"], ["line one\nemp-7 here", "emp-7"],
  ])("finds %j as %j", (text, value) => expect(showsValue({ a: [text] }, value)).toBe(true));
  it.each([
    ["Refund INV-42", "ORD-42"], ["Refund order 421", "ORD-42"], ["it costs 13.42", "ORD-42"], ["emp-22011", "emp-2201"], ["ada@example.com", "bob@example.com"],
    ["Book 2 days off", "emp-0002"], ["", "x"], ["42b", "ORD-42"], ["Send invoice 43", "INV-2026-0042"], ["a glass table", "glass-jar"], ["about 67 items", "a1b2c3d4e5f67"],
  ])("doesn't find %j as %j", (text, value) => expect(showsValue({ a: [text] }, value)).toBe(false));
  it("finds a long token inside a text", () => {
    const token = Array.from({ length: 60 }, (_, i) => `a${i}`).join("");
    expect(showsValue(`use ${token} now`, token)).toBe(true);
    expect(showsValue("use another now", token)).toBe(false);
  });
});

const items = (sku: string, page: number) => [0, 1, 2].map(k => ({ id: `it-${sku}-${page}${k}`, sku: page === 1 && k === 1 ? sku : `alt${k}` }));
const search = (sku: string, args: Record<string, unknown>, page = 1): Call => ["search_items", { q: sku, ...args }, { items: items(sku, page) }];
const reserve = (id: string): Call => ["reserve_item", { item_id: id }, { ok: true }];
const SKUS = ["K40", "K41", "K42", "K43", "K44"];

describe("a lookup that returns a list", () => {
  const shop = (sku: string, calls: Call[] = [search(sku, { page: 1 }), reserve(`it-${sku}-11`)], input: unknown = { sku }): Run => ({ input, calls });
  const { contract, limits } = learn(SKUS.map(sku => shop(sku)));

  it("says that a wrong pick from the list passes", () => {
    expect(limits).toBe("Which result was picked: any item in the list from search_items passes, even if the agent chose the wrong one.");
    expect(check(shop("K40", [search("K40", { page: 1 }), reserve("it-K40-12")]), contract).passed).toBe(true);
  });

  it("doesn't say so when the run's input settles it", () => {
    const { limits: none } = learn(SKUS.map(sku => shop(sku, undefined, { sku, item: `it-${sku}-11` })));
    expect(none).toBe("");
  });

  it.each([
    ["the next page", [{ page: 1 }, { page: 2 }]],
    ["an earlier page again", [{ page: 2 }, { page: 1 }, { page: 3 }].slice(1)],
    ["a cursor", [{}, { cursor: "c2" }, { cursor: "c3" }]],
    ["more results", [{ limit: 3 }, { limit: 50 }]],
    ["a GraphQL cursor", [{ first: 3 }, { first: 3, after: "c2" }]],
    ["page tokens and sizes", [{ page_size: 3 }, { page_size: 3, pageToken: "t2" }]],
  ])("treats %s as one lookup", (_, pages) => {
    for (const input of [{ sku: "K40" }, "reserve one K40", null]) {
      const calls = [...pages.map((args, i) => search("K40", args, i + 1)), reserve("it-K40-11")];
      expect(check(shop("K40", calls, input), contract).reasons).toEqual([]);
    }
  });

  it("still can't tell with an ID from a search for something else", () => {
    const calls = [search("K40", { page: 1 }), search("K41", { page: 1 }), search("K41", { page: 2 }, 2), reserve("it-K40-11")];
    expect(check(shop("K41", calls), contract).reasons).toEqual(["outcome_read_older"]);
    expect(check(shop("K41", calls, "reserve one"), contract).reasons).toEqual(["outcome_read_older"]);
    // The input asked for the first search, which has several pages.
    const named = [search("K40", { page: 1 }), search("K40", { page: 2 }, 2), search("K41", { page: 3 }, 3), reserve("it-K40-11")];
    expect(check(shop("K40", named), contract).reasons).toEqual([]);
  });

  it("doesn't take a start date for a page", () => {
    const calls = [search("K40", { after: "2026-01-01" }), search("K40", { after: "2026-06-01" }, 2), reserve("it-K40-11")];
    expect(check(shop("K40", calls), contract).reasons).toEqual(["outcome_read_older"]);
  });

  it("doesn't pass an ID from none of the pages", () => {
    const calls = [search("K40", { page: 1 }), search("K40", { page: 2 }, 2), reserve("it-K99-11")];
    expect(check(shop("K40", calls), contract).reasons).toEqual(["write_precondition_uncorrelated"]);
  });

  it("doesn't take the number of a record for the page of a search", () => {
    const wiki = (page: number): Call => ["get_page", { page }, { blocks: [{ id: `b${page}x` }, { id: `b${page}y` }] }];
    const edit = (page: number, calls: Call[]): Run => ({ input: `tidy up ${page * 7}`, calls: [...calls, ["edit_block", { block_id: `b${page}x` }, { ok: true }]] });
    const rule = learn([12, 57, 83, 140].map(page => edit(page, [wiki(page)]))).contract;
    expect(check(edit(12, [wiki(12), wiki(57)]), rule).reasons).toEqual(["outcome_read_older"]);
    expect(check(edit(1, [wiki(1), wiki(2)]), rule).reasons).toEqual([]);
    expect(check(edit(1, [wiki(1), wiki(2), wiki(3), wiki(4)]), rule).reasons).toEqual([]);
    expect(check(edit(1, [wiki(1), wiki(2), wiki(4)]), rule).reasons).toEqual(["outcome_read_older"]);
  });
});

describe("an action that takes a list", () => {
  const mail = (n: number, args: (email: string) => Record<string, unknown>): Run => ({
    input: { account: `AC${n}` },
    calls: [["get_account", { account: `AC${n}` }, { owner_email: `ac${n}@example.com` }], ["send_email", args(`ac${n}@example.com`), { ok: true }]],
  });
  const NUMBERS = [100, 113, 126, 139];
  const one = (email: string) => ({ to: [email], subject: "Renewal" });
  const plain = (email: string) => ({ to: email, subject: "Renewal" });

  it.each([["a list with one entry", one], ["plain text", plain]])("learns from %s and accepts both", (_, args) => {
    const { contract, rule, preview } = learn(NUMBERS.map(n => mail(n, args)));
    expect(rule.correlatedArgPath).toBe("to");
    expect(preview).toContain("✓ Wrong \"to\" from another run caught");
    for (const sent of [one, plain]) expect(check(mail(152, sent), contract).reasons).toEqual([]);
    expect(check(mail(152, () => ({ to: ["other@example.com"] })), contract).reasons).toEqual(["write_precondition_uncorrelated"]);
    const several = check(mail(152, email => ({ to: [email, "other@example.com"] })), contract);
    expect(several.reasons).toEqual(["outcome_argument_missing"]);
    expect(several.text).toContain('send_email got a list of 2 at "to". The rule expects one value there, or a list with one entry.');
    expect(several.text).not.toContain("example.com");
    for (const to of [[], [""], "", undefined]) {
      const empty = check(mail(152, () => ({ to })), contract);
      expect(empty.reasons).toEqual(["outcome_argument_missing"]);
      expect(empty.text).toContain('send_email ran with "to" empty or missing.');
    }
  });

  it("learns a field of an object in a list with one entry", () => {
    const { contract, rule } = learn(NUMBERS.map(n => mail(n, email => ({ updates: [{ to: email, note: "hi" }] }))));
    expect(rule.correlatedArgPath).toBe("updates.to");
    expect(check(mail(152, email => ({ updates: [{ to: email }] })), contract).passed).toBe(true);
    const two = check(mail(152, email => ({ updates: [{ to: email }, { to: "other@example.com" }] })), contract);
    expect(two.reasons).toEqual(["outcome_argument_missing"]);
    expect(two.text).toContain('a list of 2 at "updates.to"');
  });

  it("names the real reason when the list has several entries", () => {
    const error = rejects(() => learn(NUMBERS.map(n => mail(n, email => ({ to: [email, "archive@example.com"] })))));
    expect(error.code).toBe("list_argument");
    expect(error.message).toContain("can't match an ID inside such a list");
    expect(error.message).not.toContain("dynamic");
    const mixed = rejects(() => learn([...NUMBERS, 152].map((n, i) => mail(n, email => ({ to: i === 1 ? [email, "archive@example.com"] : [email] })))));
    expect(mixed.message).toContain("or a list with several entries");
  });
});
