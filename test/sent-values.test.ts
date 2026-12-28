import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { createTraceRecorder } from "../src/sdk/recorder.js";

/*
 * What the agent sends beside the ID, through the real commands:
 * - The reply says `"ok": true` and shows another value than the agent sent. That is "can't tell", but only where the good
 *   runs prove that the tool sends this value back. A tool that rounds, shortens, limits or renames a value is right.
 * - Every good run sent the same value and a later run sends another. That passes, because another value can be right. The
 *   preview names the field, and --fixed-arg holds the value.
 * - The request or the reply says that it was a trial run.
 *
 * All data is synthetic.
 */
type Fields = Record<string, unknown>;
type Call = [name: string, input: Fields, output: unknown];
type Case = { input: unknown; calls: Call[] };

const LAST = 6;
const id = (n: number) => `TK-${4000 + n * 37}`;
/** Reads a ticket and updates it. The tool sends the ticket back. */
function ticket(n: number, { was = {}, sent = {}, reply = {} }: { was?: Fields; sent?: Fields; reply?: Fields }): Case {
  return {
    input: { ticket: id(n) },
    calls: [["get_ticket", { ticket_id: id(n) }, { ticket_id: id(n), ...was }], ["update_ticket", { ticket_id: id(n), ...sent }, { ok: true, ticket_id: id(n), ...reply }]],
  };
}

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
async function learn(cases: Case[], ...flags: string[]) {
  rmSync(at("rule"), { recursive: true, force: true });
  const { code, out } = await run("protect", "--check-lookup", "--file", await save("good.json", cases), "--out", at("rule"), "--approve", "--require-outcome", "update_ticket", ...flags);
  return { code, out, notChecked: out.slice(out.indexOf("Not checked by this contract")).split("\n\nSaved ")[0]! };
}
const text = () => readFileSync(join(at("rule"), "contract.json"), "utf8");
const outcome = () => JSON.parse(text()).contracts[0].hardInvariants.outcome as { shownArguments?: Fields[]; fixedArguments?: Fields[]; acceptDespite?: string[] };
const check = async (one: Case, ...flags: string[]) => run("check", "--contract", join(at("rule"), "contract.json"), "--file", await save("new.json", [one], LAST), "--offline", "--no-config", ...flags);
const five = (make: (n: number) => Case) => [1, 2, 3, 4, 5].map(make);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "habaki-sent-"));
  output = [];
  for (const method of ["log", "error", "warn"] as const) vi.spyOn(console, method).mockImplementation((...line) => void output.push(line.join(" ")));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

interface Tool {
  name: string;
  /** What the good runs had before, sent and got back. */
  good: (n: number) => { was?: Fields; sent: Fields; reply: Fields };
  /** Later runs. "pass" is for an agent that did nothing wrong, or that nothing in the good runs speaks against. */
  later: Array<[what: string, run: { was?: Fields; sent: Fields; reply: Fields }, result: "pass" | "unclear"]>;
}

const pick = <T>(list: T[], n: number): T => list[n % list.length]!;
const words = ["Printer jams", "Slow export", "Login loop", "Wrong total", "Missing logo", "Blank page"];
const tools: Tool[] = [
  {
    name: "a switch that is always turned on",
    good: () => ({ was: { enabled: false }, sent: { enabled: true }, reply: { enabled: true } }),
    later: [
      ["the reply says it is still off", { was: { enabled: false }, sent: { enabled: true }, reply: { enabled: false } }, "unclear"],
      ["the reply says so in a word", { was: { enabled: false }, sent: { enabled: true }, reply: { enabled: "off" } }, "unclear"],
      ["another spelling of on", { was: { enabled: false }, sent: { enabled: true }, reply: { enabled: "on" } }, "pass"],
      ["it was on already", { was: { enabled: true }, sent: { enabled: true }, reply: { enabled: true } }, "pass"],
      ["the reply leaves it out", { was: { enabled: false }, sent: { enabled: true }, reply: {} }, "pass"],
      ["the agent leaves it out and the server fills it in", { was: { enabled: false }, sent: {}, reply: { enabled: false } }, "pass"],
      ["the value is hidden", { was: { enabled: false }, sent: { enabled: true }, reply: { enabled: "[REDACTED]" } }, "pass"],
    ],
  },
  {
    name: "a status that is always the same",
    good: () => ({ was: { status: "open" }, sent: { status: "closed" }, reply: { status: "closed" } }),
    later: [
      ["the ticket is still open", { was: { status: "open" }, sent: { status: "closed" }, reply: { status: "open" } }, "unclear"],
      ["the reply writes it in capitals", { was: { status: "open" }, sent: { status: "closed" }, reply: { status: "CLOSED" } }, "pass"],
      // Nothing shows what this tool answers to another status. A mock may have one fixed reply.
      ["another status, and a mock with a fixed reply", { was: { status: "open" }, sent: { status: "solved" }, reply: { status: "closed" } }, "pass"],
    ],
  },
  {
    name: "a status that varies",
    good: n => { const status = pick(["in_progress", "on_hold", "closed"], n); return { was: { status: "new" }, sent: { status }, reply: { status } }; },
    later: [
      ["one of them, and the reply has the old one", { was: { status: "new" }, sent: { status: "closed" }, reply: { status: "new" } }, "unclear"],
      ["one of them, and the reply has another", { was: { status: "new" }, sent: { status: "closed" }, reply: { status: "on_hold" } }, "unclear"],
      ["the reply writes it for people", { was: { status: "new" }, sent: { status: "in_progress" }, reply: { status: "In Progress" } }, "pass"],
      ["a new one that the tool calls something else", { was: { status: "new" }, sent: { status: "wontfix" }, reply: { status: "closed" } }, "pass"],
      ["a new one, and the reply has the old one", { was: { status: "new" }, sent: { status: "wontfix" }, reply: { status: "new" } }, "unclear"],
    ],
  },
  {
    name: "text that the agent writes",
    good: n => ({ was: { title: "Untitled" }, sent: { title: words[n]! }, reply: { title: words[n]! } }),
    later: [
      ["the tool shortens it", { was: { title: "Untitled" }, sent: { title: "Export takes ten minutes for large teams" }, reply: { title: "Export takes ten..." } }, "pass"],
      ["the tool trims it", { was: { title: "Untitled" }, sent: { title: " Slow export " }, reply: { title: "Slow export" } }, "pass"],
      ["the tool masks a word", { was: { title: "Untitled" }, sent: { title: "Call 555 0100" }, reply: { title: "Call ***" } }, "pass"],
      ["the reply still has the old title", { was: { title: "Untitled" }, sent: { title: "Slow import" }, reply: { title: "Untitled" } }, "unclear"],
    ],
  },
  {
    name: "a number that the tool may change",
    good: n => ({ was: { hours: 0 }, sent: { hours: n + 0.5 }, reply: { hours: n + 0.5 } }),
    later: [
      ["it rounds", { was: { hours: 0 }, sent: { hours: 7.123 }, reply: { hours: 7.12 } }, "pass"],
      ["it has an upper limit", { was: { hours: 0 }, sent: { hours: 500 }, reply: { hours: 100 } }, "pass"],
      ["nothing changed", { was: { hours: 0 }, sent: { hours: 8 }, reply: { hours: 0 } }, "unclear"],
    ],
  },
  {
    name: "a number that the tool adds to",
    good: () => ({ was: { quantity: 0 }, sent: { quantity: 1 }, reply: { quantity: 1 } }),
    later: [["there were two already", { was: { quantity: 2 }, sent: { quantity: 1 }, reply: { quantity: 3 } }, "pass"]],
  },
  {
    name: "credits that are added to what was there",
    good: () => ({ was: { credits: 0 }, sent: { credits: 50 }, reply: { credits: 50 } }),
    later: [
      ["there were 100 already", { was: { credits: 100 }, sent: { credits: 50 }, reply: { credits: 150 } }, "pass"],
      ["nothing was added", { was: { credits: 100 }, sent: { credits: 50 }, reply: { credits: 100 } }, "unclear"],
      ["nothing was there and nothing was added", { was: { credits: 0 }, sent: { credits: 50 }, reply: { credits: 0 } }, "unclear"],
    ],
  },
  {
    name: "credits, and nothing shows how many there were",
    good: () => ({ sent: { credits: 50 }, reply: { credits: 50 } }),
    later: [["there were some already", { sent: { credits: 50 }, reply: { credits: 150 } }, "pass"]],
  },
  {
    name: "hours that vary and are added",
    good: n => ({ was: { hours: 0 }, sent: { hours: n }, reply: { hours: n } }),
    later: [
      ["there were 3 already", { was: { hours: 3 }, sent: { hours: 2 }, reply: { hours: 5 } }, "pass"],
      ["rounded to what was there", { was: { hours: 2 }, sent: { hours: 2.04 }, reply: { hours: 2 } }, "pass"],
      ["not rounded, but still what was there", { was: { hours: 2 }, sent: { hours: 4.04 }, reply: { hours: 2 } }, "unclear"],
    ],
  },
  {
    name: "a priority that the tool may choose",
    good: n => { const priority = pick(["high", "urgent"], n); return { was: { priority: "low" }, sent: { priority }, reply: { priority } }; },
    later: [
      ["auto, and the tool leaves it as it was", { was: { priority: "low" }, sent: { priority: "auto" }, reply: { priority: "low" } }, "pass"],
      ["empty, and the tool fills it in", { was: { priority: "low" }, sent: { priority: "" }, reply: { priority: "low" } }, "pass"],
      ["high, and the tool leaves it as it was", { was: { priority: "low" }, sent: { priority: "high" }, reply: { priority: "low" } }, "unclear"],
    ],
  },
  {
    name: "a field of something else with the same name, further inside the reply",
    good: () => ({ was: { enabled: false }, sent: { enabled: true }, reply: { enabled: true, project: { enabled: true } } }),
    later: [
      ["the project is off", { was: { enabled: false }, sent: { enabled: true }, reply: { enabled: true, project: { enabled: false } } }, "pass"],
      ["the switch is off", { was: { enabled: false }, sent: { enabled: true }, reply: { enabled: false, project: { enabled: true } } }, "unclear"],
    ],
  },
  {
    name: "a reply that shows the ticket before the change",
    good: n => ({ was: { status: "open" }, sent: { status: pick(["closed", "on_hold"], n) }, reply: { status: "open" } }),
    later: [["as in the good runs", { was: { status: "open" }, sent: { status: "closed" }, reply: { status: "open" } }, "pass"]],
  },
  {
    name: "a reply that names the state before under its own key",
    good: n => { const status = pick(["closed", "on_hold"], n); return { was: { status: "open" }, sent: { status }, reply: { status, previous: { status: "open" }, old_status: "open" } }; },
    later: [
      ["as in the good runs", { was: { status: "new" }, sent: { status: "closed" }, reply: { status: "closed", previous: { status: "new" }, old_status: "new" } }, "pass"],
      ["the change wasn't made", { was: { status: "new" }, sent: { status: "closed" }, reply: { status: "new", previous: { status: "new" }, old_status: "new" } }, "unclear"],
    ],
  },
  {
    name: "a tool that calls the values something else",
    good: n => ({ was: { priority: "P3" }, sent: { priority: pick(["high", "low"], n) }, reply: { priority: pick(["P1", "P4"], n) } }),
    later: [["as in the good runs", { was: { priority: "P3" }, sent: { priority: "high" }, reply: { priority: "P1" } }, "pass"]],
  },
  {
    name: "a good run in which the tool answered with another value",
    good: n => ({ was: { status: "open" }, sent: { status: "closed" }, reply: { status: n === 3 ? "closing" : "closed" } }),
    later: [["the same again", { was: { status: "open" }, sent: { status: "closed" }, reply: { status: "closing" } }, "pass"]],
  },
  {
    name: "a held-back run in which the tool answered with another value",
    good: n => ({ was: { status: "open" }, sent: { status: "closed" }, reply: { status: n === 5 ? "closing" : "closed" } }),
    later: [["the same again", { was: { status: "open" }, sent: { status: "closed" }, reply: { status: "closing" } }, "pass"]],
  },
];

describe("a reply that shows another value than the agent sent", () => {
  for (const { name, good, later } of tools) {
    it(name, async () => {
      const learned = await learn(five(n => ticket(n, good(n))));
      expect(learned.code, learned.out).toBe(0);
      for (const [what, one, result] of later) {
        const { code, out } = await check(ticket(LAST, one));
        expect([what, code], out).toEqual([what, result === "pass" ? 0 : 1]);
        if (result === "unclear") expect(out, what).toMatch(/Can't tell: update_ticket replied with another "\w+" than the agent sent/);
      }
    });
  }

  it("shows in the preview what is compared, and when", async () => {
    const { out } = await learn(five(n => ticket(n, { was: { status: "open" }, sent: { status: "closed" }, reply: { status: "closed" } })));
    expect(out).toContain('update_ticket must show the "status" it was sent at $.status, when that is "closed"');
    expect(outcome().shownArguments).toEqual([{ argPath: "status", replyPath: "$.status", values: ["closed"] }]);
  });

  it("names a field in the preview that good runs contradict", async () => {
    const { notChecked } = await learn(five(n => ticket(n, { was: { status: "open" }, sent: { status: "closed" }, reply: { status: n === 3 ? "closing" : "closed" } })));
    expect(notChecked).toMatch(/Another "status" in the reply of update_ticket: in 1 of 5 good runs, \$\.status isn't what the agent sent/);
  });

  it("saves no value that can be private", async () => {
    const secret = { owner: "Marisol", note: "Refund for Marisol Quintero", email: "marisol@example.com", phone: "+447700900123", pin: 4821, code: "XK42B" };
    const { code, out } = await learn(five(n => ticket(n, { was: { status: "open" }, sent: { status: "closed", ...secret }, reply: { status: "closed", ...secret } })));
    expect(code, out).toBe(0);
    for (const value of Object.values(secret)) {
      expect(text()).not.toContain(String(value));
      expect(out).not.toContain(String(value));
    }
    expect(outcome().shownArguments).toEqual([{ argPath: "status", replyPath: "$.status", values: ["closed"] }]);
  });

  it("saves no short number or everyday word from a field that can be private", async () => {
    const secret = { cvv: 123, card_pin: 482, patientAge: 42, salary: 95, religion: "none", home_city: "reading", pregnant: true };
    const { code, out, notChecked } = await learn(five(n => ticket(n, { sent: { status: "closed", capacity: 5, ...secret }, reply: { status: "closed", capacity: 5, ...secret } })));
    expect(code, out).toBe(0);
    // "capacity" ends in "city" and isn't private.
    expect(outcome().shownArguments?.map(item => item.argPath)).toEqual(["status", "capacity"]);
    expect(notChecked).toContain("--fixed-arg status,capacity.");
    for (const name of Object.keys(secret)) {
      const refused = await learn(five(n => ticket(n, { sent: secret, reply: {} })), "--fixed-arg", name);
      expect([name, refused.code]).toEqual([name, 1]);
      expect(refused.out).toContain(`A value in "${name}" can be private`);
    }
  });

  it("doesn't put the values in the result", async () => {
    await learn(five(n => ticket(n, { was: { title: "Untitled" }, sent: { title: words[n]! }, reply: { title: words[n]! } })));
    for (const format of ["text", "json"]) {
      const { out } = await check(ticket(LAST, { was: { title: "Marisol's account" }, sent: { title: "Quintero refund" }, reply: { title: "Marisol's account" } }), "--format", format);
      expect(out).not.toMatch(/Marisol|Quintero/);
      expect(out).toContain("title");
    }
  });
});

describe("a value that was the same in every good run", () => {
  const good = five(n => ticket(n, { was: { status: "open" }, sent: { status: "closed", notify: true, environment: "staging" }, reply: {} }));
  const later = (sent: Fields) => ticket(LAST, { was: { status: "open" }, sent: { status: "closed", notify: true, environment: "staging", ...sent }, reply: {} });

  it("is named in the preview, before the general lines, with the flag that holds it", async () => {
    const { notChecked } = await learn(good);
    expect(notChecked).toMatch(/Another "status", "notify" and "environment" in update_ticket: every good run sent the same one, so any value passes\. .*--fixed-arg status,notify,environment/);
    expect(notChecked.indexOf('"status"')).toBeLessThan(notChecked.indexOf("Other fields"));
    // Another value can be right, so without the flag the run passes.
    expect((await check(later({ status: "solved" }))).code).toBe(0);
  });

  it("is named when a rule can't hold it, so that no field is left out in silence", async () => {
    const sent = { queue: "Tier 2 Support", due: "2026-03-01", team_id: "grp-774411", labels: ["bug", "ui"], cvv: 123, "custom-field": "on", dry_run: false };
    const { code, out, notChecked } = await learn(five(n => ticket(n, { sent, reply: {} })));
    expect(code, out).toBe(0);
    const line = notChecked.split("\n").find(text => text.includes("A rule can't hold them"))!;
    for (const name of ["queue", "due", "team_id", "labels", "cvv"]) expect(line).toContain(`"${name}"`);
    for (const value of ["Tier 2", "2026-03-01", "774411", "123"]) expect(line).not.toContain(value);
    expect(notChecked).toContain("One field of update_ticket whose name habaki can't use, such as one with a hyphen or a space: any value passes.");
    // Nothing here can be held, and a dry_run that is on is "can't tell" without the flag.
    expect(notChecked).not.toContain("--fixed-arg");
    expect(notChecked).not.toContain("dry_run");
  });

  it("is held by the flag exactly as the preview prints it", async () => {
    const sent = { status: "closed", notify: true, fields: { stage: "done" }, labels: ["bug"], limit: 20 };
    const cases = five(n => ticket(n, { sent, reply: {} }));
    const flag = /--fixed-arg (\S+)\. /.exec((await learn(cases)).notChecked)![1]!;
    expect(flag.split(",").sort()).toEqual(["fields.stage", "labels", "limit", "notify", "status"]);
    const { code, out } = await learn(cases, "--fixed-arg", flag);
    expect(code, out).toBe(0);
    expect((await check(ticket(LAST, { sent, reply: {} }))).code).toBe(0);
    for (const change of [{ status: "open" }, { notify: false }, { fields: { stage: "new" } }, { labels: ["ui"] }, { limit: 30 }]) {
      expect((await check(ticket(LAST, { sent: { ...sent, ...change }, reply: {} }))).code, JSON.stringify(change)).toBe(1);
    }
  });

  it("is held by --fixed-arg", async () => {
    const { code, out, notChecked } = await learn(good, "--fixed-arg", "status,notify", "--fixed-arg", "environment");
    expect(code, out).toBe(0);
    expect(notChecked).not.toContain("--fixed-arg");
    expect(outcome().fixedArguments).toEqual([{ argPath: "status", value: "closed" }, { argPath: "notify", value: true }, { argPath: "environment", value: "staging" }]);
    expect((await check(later({}))).code).toBe(0);
    expect((await check(later({ status: "Closed", notify: "true" }))).code).toBe(0);
    for (const [name, value] of [["status", "open"], ["notify", false], ["environment", "production"]] as const) {
      const failed = await check(later({ [name]: value }), "--allow-unverified");
      expect(failed.code, failed.out).toBe(1);
      expect(failed.out).toContain(`got another "${name}" than every good run`);
      expect(failed.out).not.toContain("production");
    }
  });

  it("fails when the agent leaves it out, and is can't tell when the recording hides it", async () => {
    await learn(good, "--fixed-arg", "status");
    const json = async (sent: Fields) => JSON.parse((await check(later(sent), "--format", "json")).out);
    expect(JSON.stringify(await json({ status: undefined }))).toContain("outcome_argument_missing");
    expect(JSON.stringify(await json({ status: "" }))).toContain("outcome_argument_missing");
    expect(JSON.stringify(await json({ status: "open" }))).toContain("outcome_argument_changed");
    const hidden = await check(later({ status: "[REDACTED]" }));
    expect(hidden.code).toBe(1);
    expect(hidden.out).toContain("CAN'T TELL");
  });

  it("reports a wrong ID before a wrong fixed value", async () => {
    await learn(good, "--fixed-arg", "status");
    const both = later({ status: "open" });
    both.calls[1]![1].ticket_id = id(1);
    const { out } = await check(both, "--format", "json");
    expect(out).toContain("write_precondition_uncorrelated");
    expect(out).not.toContain("outcome_argument_changed");
  });

  it("refuses a field that has no fixed value, and saves nothing", async () => {
    const vary = five(n => ticket(n, { was: { status: "open" }, sent: { status: pick(["closed", "on_hold"], n), note: "Closed for Marisol Quintero" }, reply: {} }));
    for (const [flag, message] of [["status", /send different values in "status"/], ["colour", /Not every good run sends one value in "colour"/], ["note", /The value in "note" can't be saved/]] as const) {
      const { code, out } = await learn(vary, "--fixed-arg", flag);
      expect([flag, code]).toEqual([flag, 1]);
      expect(out).toMatch(message);
      expect(out).not.toContain("Marisol");
      expect(() => text()).toThrow();
    }
  });
});

describe("an approval that says no, together with a wrong value or a reply that contradicts it", () => {
  const paid = (n: number, { approval = "approved", method = "card", shown = method, ok = true } = {}): Case => ({
    input: { ticket: id(n) },
    calls: [
      ["get_ticket", { ticket_id: id(n) }, { ticket_id: id(n) }],
      ["request_approval", { ticket_id: id(n) }, { approval_id: `apr-${900 + n}`, status: approval }],
      ["update_ticket", { ticket_id: id(n), approval_id: `apr-${900 + n}`, method }, { ok, method: shown }],
    ],
  });
  const refused = "Called update_ticket although request_approval replied";
  const contradicted = 'Can\'t tell: update_ticket replied with another "method" than the agent sent';

  it.each([
    ["denied", { approval: "denied" }, "outcome_step_refused", refused],
    ["denied, and the reply contradicts the action", { approval: "denied", shown: "cash" }, "outcome_step_refused", refused],
    ["denied, and another value than the rule holds", { approval: "denied", method: "cash" }, "outcome_step_refused", refused],
    ["approved, and another value than the rule holds", { method: "cash" }, "outcome_argument_changed", 'update_ticket got another "method" than every good run'],
    ["approved, and the reply contradicts the action", { shown: "cash" }, "outcome_ack_unknown", contradicted],
    ["an unknown answer, and the reply contradicts the action", { approval: "parked", shown: "cash" }, "outcome_step_unclear", "request_approval"],
  ])("gives one reason: %s", async (_, change, reason, headline) => {
    const learned = await learn(five(n => paid(n)), "--fixed-arg", "method");
    expect(learned.code, learned.out).toBe(0);
    expect((await check(paid(LAST))).code).toBe(0);
    const { code, out } = await check(paid(LAST, change));
    expect(code).toBe(1);
    const lines = out.split("\n").filter(line => /^  [✗?] case:/.test(line));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(headline);
    expect(out).not.toContain("Also:");
    const { out: json } = await check(paid(LAST, change), "--format", "json");
    expect(Object.keys(JSON.parse(json).outcomes.reasons)).toEqual([reason]);
    // Only the contradiction by itself may be let through.
    expect((await check(paid(LAST, change), "--allow-unverified")).code).toBe(reason === "outcome_ack_unknown" ? 0 : 1);
  });
});

describe("a rule from another version", () => {
  it("says which setting this habaki doesn't know, and what to do", async () => {
    await learn(five(n => ticket(n, { sent: { status: "closed" }, reply: {} })));
    const contract = JSON.parse(text());
    const checkWith = async (key: string) => {
      const changed = structuredClone(contract);
      changed.contracts[0].hardInvariants.outcome[key] = [];
      writeFileSync(join(at("rule"), "contract.json"), JSON.stringify(changed));
      return check(ticket(LAST, { sent: { status: "closed" }, reply: {} }));
    };
    const { code, out } = await checkWith("laterArguments");
    expect(code).toBe(1);
    expect(out).toContain(`Invalid behavioral contract. It has a setting that this habaki doesn't know: "laterArguments". If a newer habaki made the contract, use the same version here. Otherwise check the spelling.`);
    expect((await checkWith("marisol@example.com")).out).not.toContain("marisol");
  });
});

describe("a trial run", () => {
  const plain = five(n => ticket(n, {}));
  it.each([["dry_run", true], ["dryRun", true], ["dry_run", "true"], ["validate_only", true], ["simulate", 1]])("is can't tell when the agent sends %s: %j", async (key, value) => {
    await learn(plain);
    const { code, out } = await check(ticket(LAST, { sent: { [key]: value } }));
    expect(code).toBe(1);
    expect(out).toContain(`Can't tell: update_ticket only ran as a trial, with "${key}"`);
  });

  it("isn't one when the field says no", async () => {
    await learn(plain);
    for (const value of [false, "false", 0, null]) expect((await check(ticket(LAST, { sent: { dry_run: value } }))).code).toBe(0);
  });

  it("notices one that good runs turned off", async () => {
    await learn(five(n => ticket(n, { sent: { dry_run: false } })));
    expect((await check(ticket(LAST, { sent: { dry_run: false } }))).code).toBe(0);
    expect((await check(ticket(LAST, { sent: {} }))).code).toBe(0);
    expect((await check(ticket(LAST, { sent: { dry_run: true } }))).code).toBe(1);
  });

  it("is accepted when the good runs were trial runs, and the preview says so", async () => {
    const { code, out } = await learn(five(n => ticket(n, { sent: { dry_run: true } })));
    expect(code, out).toBe(0);
    expect(out).toContain("Some of these runs asked for a trial, with an argument such as dry_run, so a run that changes nothing passes.");
    expect(outcome().acceptDespite).toEqual(["dry_run"]);
    expect((await check(ticket(LAST, { sent: { dry_run: true } }))).code).toBe(0);
  });
});
