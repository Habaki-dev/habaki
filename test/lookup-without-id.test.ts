import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { createTraceRecorder } from "../src/sdk/recorder.js";

/*
 * The input names a ticket, the lookup is asked for it, and the reply leaves the ID out. That is an ordinary agent, so
 * habaki learns a rule from it: the action has to use the ID from the input, and a lookup has to have been asked for it.
 * Each agent runs through the real commands. All data is synthetic.
 */
type Call = [name: string, input: Record<string, unknown>, output: unknown];
type Case = { input: unknown; calls: Call[] };
interface Agent {
  name: string;
  run: (n: number) => Case;
  flags?: string[];
  /** Versions of run 6 that are right, and versions that are wrong with the words that the result has for them. */
  right?: Record<string, (run: Case) => void>;
  wrong?: Record<string, [change: (run: Case) => void, says: string]>;
}
const LAST = 6;
const id = (n: number) => `TCK-10${n}`;
const OTHER = "TCK-900";
const get = (ticket: string, n: number): Call => ["get_ticket", { ticket_id: ticket }, { status: "open", title: `Title ${n}` }];
const close = (ticket: string, n: number): Call => ["close_ticket", { ticket_id: ticket, note: `Note ${n}` }, { ok: true }];
const input = (n: number) => ({ ticket_id: id(n), message: "Close it" });
const asks = (run: Case, tool: string) => run.calls.find(([name]) => name === tool)!;

const WRONG_ID = 'got the wrong "ticket_id"';
const wrong: NonNullable<Agent["wrong"]> = {
  "looks up and closes another ticket": [run => { asks(run, "get_ticket")[1] = { ticket_id: OTHER }; asks(run, "close_ticket")[1] = { ticket_id: OTHER, note: "Note" }; }, WRONG_ID],
  "closes another ticket": [run => { asks(run, "close_ticket")[1] = { ticket_id: OTHER, note: "Note" }; }, WRONG_ID],
  "looks up another ticket": [run => { asks(run, "get_ticket")[1] = { ticket_id: OTHER }; }, 'Looked up another "ticket_id" than close_ticket got'],
  "closes it after the lookup failed": [run => { asks(run, "get_ticket")[2] = { error: "not found" }; }, "Called close_ticket after a failed lookup"],
  "skips the lookup": [run => { run.calls = run.calls.filter(([name]) => name !== "get_ticket"); }, "Lookup did not finish first"],
  "looks it up only after closing it": [run => { run.calls.reverse(); }, "Lookup did not finish first"],
  "never closes it": [run => { run.calls = run.calls.filter(([name]) => name !== "close_ticket"); }, "Stopped before close_ticket"],
  "closes it twice": [run => { run.calls.push(asks(run, "close_ticket")); }, "close_ticket"],
  "leaves the ID out": [run => { asks(run, "close_ticket")[1] = { note: "Note" }; }, "ticket_id"],
};
const right: NonNullable<Agent["right"]> = {
  "does the same again": () => {},
  "writes another note": run => { asks(run, "close_ticket")[1] = { ticket_id: id(LAST), note: "Closed as asked." }; },
  "looks it up twice": run => { run.calls.unshift(asks(run, "get_ticket")); },
};

const agents: Agent[] = [
  { name: "one lookup and one action", run: n => ({ input: input(n), calls: [get(id(n), n), close(id(n), n)] }), right, wrong },
  {
    name: "the ID has other names in the input and in the request",
    run: n => ({ input: { ticket: { key: id(n) } }, calls: [["read_issue", { key: id(n) }, { body: `Text ${n}` }], ["close_ticket", { ticket_id: id(n) }, { ok: true }]] }),
    wrong: { "closes another ticket": [run => { asks(run, "close_ticket")[1] = { ticket_id: OTHER }; }, WRONG_ID] },
  },
  {
    name: "a second lookup in some runs",
    run: n => ({ input: input(n), calls: [get(id(n), n), ...(n % 2 ? [["get_history", { ticket_id: id(n) }, { entries: n }] as Call] : []), close(id(n), n)] }),
    right, wrong: { "closes another ticket": wrong["closes another ticket"]!, "looks up and closes another ticket": wrong["looks up and closes another ticket"]! },
  },
  {
    name: "a message to the team afterwards",
    run: n => ({ input: input(n), calls: [get(id(n), n), close(id(n), n), ["send_slack_message", { channel: "support", text: `Closed number ${n}` }, { ok: true }]] }),
    right, wrong: { "closes another ticket": wrong["closes another ticket"]!, "never closes it": wrong["never closes it"]! },
  },
  { name: "with --require-outcome", run: n => ({ input: input(n), calls: [get(id(n), n), close(id(n), n)] }), flags: ["--require-outcome", "close_ticket"], wrong },
  { name: "with --required-arg", run: n => ({ input: input(n), calls: [get(id(n), n), close(id(n), n)] }), flags: ["--required-arg", "ticket_id"], wrong },
];

let dir: string;
let output: string[];
const at = (name: string) => join(dir, name);
async function run(...argv: string[]): Promise<{ code: number; out: string }> {
  output = [];
  return { code: await runCli(argv), out: output.join("\n") };
}
async function save(name: string, cases: Case[], first = 1): Promise<string> {
  const recorder = createTraceRecorder();
  cases.forEach(({ input: given, calls }, i) => {
    const recorded = recorder.case(`t${first + i}`, { input: given });
    for (const [tool, args, reply] of calls) recorded.tool(tool, args, reply);
    recorded.finish({ output: "Done." });
  });
  await recorder.writeFile(at(name), { overwrite: true });
  return at(name);
}
const good = (agent: Agent["run"]) => [1, 2, 3, 4, 5].map(agent);
const learn = async (agent: Agent) => run("protect", "--check-lookup", "--file", await save("good.json", good(agent.run)), "--out", at("rule"), "--approve", ...agent.flags ?? []);
const check = async (one: Case, ...flags: string[]) => run("check", "--contract", join(at("rule"), "contract.json"), "--file", await save("new.json", [one], LAST), "--offline", "--no-config", ...flags);
const changed = (agent: Agent, change: (run: Case) => void) => { const one = structuredClone(agent.run(LAST)); change(one); return one; };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "habaki-no-id-"));
  output = [];
  for (const method of ["log", "error", "warn"] as const) vi.spyOn(console, method).mockImplementation((...line) => void output.push(line.join(" ")));
  vi.spyOn(process.stdout, "write").mockImplementation(chunk => { output.push(String(chunk)); return true; });
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("a lookup whose reply leaves out the ID that it was asked for", () => {
  it.each(agents)("fits: $name", async agent => {
    const file = await save("good.json", good(agent.run));
    const fit = await run("protect", "--check-lookup", "--diagnose", "--file", file, ...agent.flags ?? []);
    expect(fit.out).toContain("Verdict: eligible");
    expect(fit.out).not.toMatch(/TCK-|get_ticket|close_ticket \w/);

    const learned = await learn(agent);
    expect(learned.code, learned.out).toBe(0);
    expect(learned.out).toContain("so habaki goes by the run's input");
    expect(learned.out).not.toContain("TCK-");
    const saved = JSON.parse(readFileSync(join(at("rule"), "contract.json"), "utf8"));
    expect(saved.contracts[0].schemaVersion ?? saved.schemaVersion).toBe(3);

    for (const [name, change] of Object.entries({ "is unchanged": () => {}, ...agent.right })) {
      const { code, out } = await check(changed(agent, change));
      expect([name, code], out).toEqual([name, 0]);
    }
    for (const [name, [change, says]] of Object.entries(agent.wrong ?? {})) for (const flags of [[], ["--allow-unverified"]]) {
      const { code, out } = await check(changed(agent, change), ...flags);
      expect([name, code], out).toEqual([name, 1]);
      expect([name, out]).toEqual([name, expect.stringContaining(says)]);
      expect(out).not.toMatch(/TCK-/);
    }
  });

  it.each(["json", "github", "markdown", "pr-comment", "prompt"])("names the lookup of another ticket in the %s format", async format => {
    await learn(agents[0]!);
    const { code, out } = await check(changed(agents[0]!, wrong["looks up another ticket"]![0]), "--format", format);
    expect(code).toBe(1);
    expect(out).toContain("write_precondition_missing");
    // GitHub's one line and the JSON have the code only.
    if (!["json", "github"].includes(format)) expect(out).toContain('Looked up another "ticket_id" than close_ticket got');
    expect(out).not.toMatch(/TCK-/);
  });

  it("names it in the HTML report", async () => {
    await learn(agents[0]!);
    await check(changed(agents[0]!, wrong["looks up another ticket"]![0]), "--html", at("report.html"));
    const page = readFileSync(at("report.html"), "utf8").replace(/<[^>]+>/g, "").replaceAll("&quot;", '"');
    expect(page).toContain('Looked up another "ticket_id" than close_ticket got');
    expect(page).toContain('asked for the same "ticket_id"');
  });

  it("isn't enough when the ID is only in a sentence, and the reason says what the reply has to have", async () => {
    const file = await save("good.json", good(n => ({ input: { message: `Close ${id(n)}` }, calls: [get(id(n), n), close(id(n), n)] })));
    const { out } = await run("protect", "--check-lookup", "--diagnose", "--file", file);
    expect(out).toContain("(no_correlation)");
    expect(out).toContain("the lookup's reply leaves out the ID that it was asked for");
    expect(out).toContain("Have the lookup's reply include the ID, or give the ID a field of its own in the run's input.");
    expect(out).not.toMatch(/not supported|TCK-/i);
  });
});

/*
 * Nothing in the reply shows which record came back, so what the lookup was asked for has to be the ID itself, and a
 * reply that found nothing can't count.
 */
describe("a lookup that doesn't show the record", () => {
  const agent = (key: (n: number) => string) => (n: number, asked = key(n), reply: unknown = { status: "open", title: `Title ${n}` }): Case => ({
    input: { invoice_id: key(n) }, calls: [["get_invoice", { invoice_id: asked }, reply], ["void_invoice", { invoice_id: key(n) }, { ok: true }]],
  });
  const invoices = agent(n => `INV-2026-004${n}`);
  const learnFrom = async (runs: Case[]) => run("protect", "--check-lookup", "--file", await save("good.json", runs), "--out", at("rule"), "--approve");

  it.each([
    [invoices, "INV-2025-0046", "✗", 'Looked up another "invoice_id" than void_invoice got'], [invoices, "46", "✗", "Looked up another"], [invoices, "INV-2026-0046-2", "?", "Can't tell"],
    [invoices, "inv-2026-0046", "?", "Can't tell: a value is written another way"], [agent(n => `cus_A${n}bXy`), "cus_a6bxy", "?", "Can't tell: a value is written another way"],
  ] as const)("fails when it was asked for a similar ID (%#, %s)", async (one, asked, mark, says) => {
    const learned = await learnFrom(good(n => one(n)));
    expect(learned.code, learned.out).toBe(0);
    for (const right of [undefined, `/invoices/${(one(LAST).input as { invoice_id: string }).invoice_id}?full=1`]) expect((await check(one(LAST, right))).code).toBe(0);
    for (const flags of [[], ["--allow-unverified"]]) {
      const { code, out } = await check(one(LAST, asked), ...flags);
      expect(code, out).toBe(1);
      expect(out).toContain(`${mark} case:t6`);
      expect(out).toContain(says);
      expect(out).toMatch(/Fix: +Call get_invoice/);
      expect(out).not.toContain(asked);
    }
  });

  it.each([
    [{}], [[]], [""], [{ items: [] }], [{ status: null, title: "" }], [{ found: false }], [{ message: "Invoice not found" }], ["Invoice INV-2026-0046 not found."], [{ status: "not_found" }], [{ error: "no such invoice" }], ["No such invoice"],
  ])("fails when it found nothing: %j", async reply => {
    await learnFrom(good(n => invoices(n)));
    const { code, out } = await check(invoices(LAST, undefined, reply));
    expect(code, out).toBe(1);
    expect(out).toContain("Called void_invoice after a failed lookup");
    // Another lookup before it doesn't hide that.
    const both = invoices(LAST, undefined, reply);
    both.calls.unshift(["get_invoice", { invoice_id: "INV-2026-0041" }, { status: "open" }]);
    expect((await check(both)).out).toContain("Called void_invoice after a failed lookup");
  });

  it.each([[{ paid: false }], [{ total: 0 }], ["Customer says that the parcel was not found at the door, please check."], [{ message: "Parcel not found", queue: "post" }]])("passes when it did return something: %j", async reply => {
    await learnFrom(good(n => invoices(n)));
    const { code, out } = await check(invoices(LAST, undefined, reply));
    expect(code, out).toBe(0);
  });

  it("can't tell without the reply, and says what to do", async () => {
    await learnFrom(good(n => invoices(n)));
    const { code, out } = await check(invoices(LAST, undefined, null));
    expect(code).toBe(1);
    expect(out).toContain("Can't tell");
    expect(out).toContain("Check what get_invoice returned.");
  });

  it.each([[{}], [{ error: "not found" }]])("isn't learned from good runs with the reply %j, and the reason says so", async reply => {
    const file = await save("good.json", good(n => invoices(n, undefined, n === 2 ? reply : undefined)));
    const { out } = await run("protect", "--check-lookup", "--diagnose", "--file", file);
    expect(out).toContain("(no_correlation)");
    expect(out).toContain("a lookup's reply is empty or missing");
    expect(out).not.toContain("only inside a text");
  });

  it("is named under what isn't checked, with a second record that needs no lookup", async () => {
    const { code, out } = await learnFrom(good(n => ({
      input: { from_ticket: id(n), into_ticket: `TCK-20${n}` },
      calls: [get(id(n), n), get(`TCK-20${n}`, n), ["merge_tickets", { source: id(n), target: `TCK-20${n}` }, { ok: true }]],
    })));
    expect(code, out).toBe(0);
    const notChecked = out.slice(out.indexOf("Not checked by this contract"));
    expect(notChecked).toContain('What get_ticket returned: its reply leaves the "source" out, so a reply about another record passes.');
    expect(notChecked).toContain('Whether the agent looked up the "target": habaki only compares it with the run\'s input.');
  });
});

/* Backlog CF7. The searches differ in number, but that isn't why habaki has no rule: the address is in the input. */
describe("an agent that searches and then writes to the person in the input", () => {
  it.each([[[1, 2, 3, 1, 2]], [[1, 1, 1, 1, 1]]])("is told that nothing it sends comes from a lookup, with %j searches", async searches => {
    const file = await save("good.json", searches.map((times, i) => ({
      input: { question: `Question ${i}`, reply_to: `person${i}@example.com` },
      calls: [
        ...Array.from({ length: times }, (_, k): Call => ["search_docs", { query: `Question ${i} part ${k}` }, { results: [{ title: `Page ${i}${k}`, text: `Answer ${k}` }] }]),
        ["send_email", { to: `person${i}@example.com`, body: `Written answer ${i}` }, { ok: true }],
      ],
    })));
    const { out } = await run("protect", "--check-lookup", "--diagnose", "--file", file);
    expect(out).toContain("Verdict: unsupported as exported (root_input_only)");
    expect(out).toContain("nothing that the action sends comes from a lookup");
    expect(out).not.toMatch(/sequence|do not share|don't share|search_docs|example\.com/);
  });
});

/* Backlog CF10. "The rule stops checking to" reads like a cut sentence. */
describe("an argument called to", () => {
  const agent = (n: number, to = `person${n}@example.com`): Case => ({
    input: { order: `O-${n}`, amount: 10 * n },
    calls: [["get_order", { order: `O-${n}` }, { order_id: `ord_${n}8k`, email: `person${n}@example.com` }], ["send_receipt", { order_id: `ord_${n}8k`, to }, { ok: true }]],
  });
  /** A field name that stands in a sentence without quotes. */
  const BARE = /(?:wrong|another|checks|checking|compare|compares|got|of|in|argument|field|mismatched:) to(?=[\s.,;:]|$)(?! (?:the|a|an|be|come|say|tell|learn|have|\w+ (?:it|the)))/i;

  it.each(["text", "github", "markdown", "pr-comment", "prompt"])("has quotes in the %s format", async format => {
    await run("protect", "--check-lookup", "--file", await save("good.json", good(n => agent(n))), "--out", at("rule"), "--approve");
    for (const to of ["other@example.com", "person6"]) {
      const { code, out } = await check(agent(LAST, to), "--format", format);
      expect(code).toBe(1);
      expect(out).toContain('"to"');
      expect(out).not.toMatch(BARE);
    }
  });

  it("has quotes in the preview and in what it doesn't check", async () => {
    const learned = await run("protect", "--check-lookup", "--file", await save("good.json", good(n => agent(n, n === 2 ? "team@example.com" : undefined))), "--out", at("rule"), "--approve");
    expect(learned.code, learned.out).toBe(0);
    expect(learned.out).toContain('A wrong "to" in send_receipt');
    expect(learned.out).not.toMatch(BARE);
    const same = await run("protect", "--check-lookup", "--file", await save("good.json", good(n => agent(n))), "--out", at("rule2"), "--approve");
    expect(same.out).toContain('"to"');
    expect(same.out).not.toMatch(BARE);
  });
});
