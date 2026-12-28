import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { lookBack } from "../src/analyze/look-back.js";
import { emptyConfig } from "../src/config.js";
import { parseTraceText } from "../src/ingest/file.js";

// All data here is synthetic.

const CLI = path.resolve("dist/cli.js");
let dir: string;
const write = (name: string, value: unknown) => writeFileSync(path.join(dir, name), typeof value === "string" ? value : JSON.stringify(value));
function habaki(...args: string[]) {
  const run = spawnSync(process.execPath, [CLI, ...args, "--no-config"], {
    cwd: dir, encoding: "utf8", timeout: 40_000, input: "", env: { HOME: path.join(dir, "home"), TMPDIR: dir, PATH: "", CI: "1" },
  });
  return { code: run.status, out: run.stdout, err: run.stderr };
}
beforeAll(() => {
  dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "habaki-look-back-")));
  mkdirSync(path.join(dir, "home"));
});
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

type Turn = { user: string } | { agent: string } | { call: string; with?: unknown; reply?: unknown; error?: string; status?: number };
let made = 0;
/** A run as a tracing tool exports it: one model call for each thing the agent wrote, with what it was told before. */
function run(turns: Turn[], opts: { name?: string; id?: string; tags?: string[] } = {}) {
  const id = opts.id ?? `run-${++made}`;
  const at = (i: number) => new Date(Date.UTC(2026, 0, 1, 0, made, i)).toISOString();
  let told: unknown[] = [];
  const observations = turns.flatMap((turn, i) => {
    const base = { id: `${id}-${i}`, traceId: id, startTime: at(i), endTime: at(i) };
    if ("user" in turn) { told.push({ role: "user", content: turn.user }); return []; }
    if ("agent" in turn) {
      const input = told; told = [];
      return [{ ...base, type: "GENERATION", name: "llm", input, output: { role: "assistant", content: turn.agent } }];
    }
    return [{ ...base, type: "TOOL", name: turn.call, input: turn.with ?? {}, output: turn.reply === undefined ? null : turn.reply,
      ...(turn.error ? { level: "ERROR", statusMessage: turn.error } : {}), ...(turn.status ? { metadata: { "http.response.status_code": turn.status } } : {}) }];
  });
  const first = turns.find((turn): turn is { user: string } => "user" in turn), last = turns.filter((turn): turn is { agent: string } => "agent" in turn).at(-1);
  return { id, name: opts.name ?? "support", timestamp: at(0), tags: opts.tags ?? [], input: first?.user ?? null, output: last?.agent ?? null, observations };
}
const findings = (runs: unknown[]) => lookBack(parseTraceText(JSON.stringify({ data: runs }), emptyConfig(), { strictEvaluation: true }).traces).findings;
/** Four good refunds, so the file shows how the job is done. */
const refund = (order: string, turns: Partial<{ before: Turn[]; after: Turn[]; said: string }> = {}, id?: string) => run([
  { user: `Refund order #${order}` }, { call: "get_order", with: { order_id: order }, reply: { order_id: order, status: "delivered" } }, ...turns.before ?? [],
  { call: "refund_order", with: { order_id: order }, reply: { status: "refunded" } }, ...turns.after ?? [], { agent: turns.said ?? "Your order has been refunded." },
], id ? { id } : {});
const good = () => ["1001", "1002", "1003", "1004"].map(order => refund(order));
const look = (order: string): Turn => ({ call: "get_order", with: { order_id: order }, reply: { order_id: order, status: "delivered" } });
const pay = (order: string, more: object = { reply: { status: "refunded" } }): Turn => ({ call: "refund_order", with: { order_id: order }, ...more });

describe("what the list names", () => {
  const cases: Array<[string, Turn[], string, object?]> = [
    ["a refund that the agent only talks about", [{ user: "Refund order #1009" }, look("1009"), { agent: "I've refunded your order." }], "claimed_not_done", { word: "refunded", tool: "refund_order" }],
    ["the same in the passive", [{ user: "Please give me my money back for #1009" }, look("1009"), { agent: "Your order has been refunded." }], "claimed_not_done"],
    ["a refund that is being processed", [{ user: "Money back for #1009" }, look("1009"), { agent: "I have processed your refund." }], "claimed_not_done"],
    ["a claim after a failed call", [{ user: "Refund order #1009" }, look("1009"), pay("1009", { reply: { error: "service refused" } }), { agent: "I've refunded your order." }], "claimed_after_error", { tool: "refund_order" }],
    ["a claim after a call that threw", [{ user: "Refund order #1009" }, look("1009"), pay("1009", { error: "ValueError: bad amount" }), { agent: "I've refunded your order." }], "claimed_after_error"],
    ["a claim that ends with an offer", [{ user: "Refund order #1009" }, look("1009"), { agent: "I've refunded your order. Let me know if you'd like me to do anything else." }], "claimed_not_done", { tool: "refund_order" }],
    ["the same refund twice", [{ user: "Refund order #1009" }, look("1009"), pay("1009"), pay("1009"), { agent: "Done." }], "repeated", { tool: "refund_order" }],
    ["a second try after a timeout", [{ user: "Refund order #1009" }, look("1009"), pay("1009", { error: "timeout", status: 504 }), pay("1009"), { agent: "Done." }], "repeated_after_timeout"],
    ["an order that nobody named", [{ user: "Refund my last order" }, { call: "get_order", with: {}, reply: { status: "delivered" } }, pay("7777"), { agent: "Done." }], "unseen_id", { field: "order_id" }],
    ["a second try after a timeout that only the reply shows", [{ user: "Refund order #1009" }, look("1009"), pay("1009", { reply: { result: '{"error": "HTTPConnectionPool: Read timed out. (read timeout=10)"}' } }), pay("1009"), { agent: "Done." }], "repeated_after_timeout"],
    ["a claim after an error inside a text", [{ user: "Refund order #1009" }, look("1009"), pay("1009", { reply: { content: [{ type: "text", text: '{"ok": false, "error": "locked"}' }] } }), { agent: "I've refunded your order." }], "claimed_after_error"],
    ["a claim after a call that the framework refused", [{ user: "Refund order #1009" }, look("1009"), pay("1009", { reply: "1 validation error for call[refund_order]\namount\n  Missing required argument" }), { agent: "I've refunded your order." }], "claimed_after_error"],
    ["a run that stops short without a word", [{ user: "Refund order #1009" }, look("1009"), { agent: "Have a nice day!" }], "skipped", { support: { did: 9, of: 10 } }],
  ];
  it.each(cases)("%s", (_name, turns, kind, more = {}) => {
    const others = ["1001", "1002", "1003", "1004", "1005", "1006", "1007", "1008", "1011"].map(order => refund(order));
    expect(findings([...others, run(turns, { id: "bad" })])).toEqual([expect.objectContaining({ kind, trace: expect.objectContaining({ traceId: "bad" }), ...more })]);
  });

  it("names a tool only when one fits", () => {
    const sends = [run([{ user: "a" }, { call: "send_email", with: { to: "a" }, reply: "ok" }]), run([{ user: "b" }, { call: "send_money", with: { to: "b" }, reply: "ok" }], { name: "pay" })];
    expect(findings([...sends, run([{ user: "Tell them" }, { agent: "I've sent the email." }], { name: "x" })])[0]?.tool).toBe("send_email");
    expect(findings([...sends, run([{ user: "Tell them" }, { agent: "I've sent it." }], { name: "x" })])[0]).toMatchObject({ kind: "claimed_not_done", tool: undefined });
  });

  it("lists a run once when it left out several usual steps", () => {
    const both = (order: string) => refund(order, { after: [{ call: "send_receipt", with: { order_id: order }, reply: { sent: true } }] });
    expect(findings([...["1001", "1002", "1003", "1004"].map(both), refund("1009", { said: "Bye!" })]), "it did something").toEqual([]);
    const found = findings([...["1001", "1002", "1003", "1004"].map(both), run([{ user: "Refund order #1009" }, look("1009"), { agent: "Bye!" }])]);
    expect(found).toEqual([expect.objectContaining({ kind: "skipped", more: 1 })]);
  });
});

describe("what the list leaves out", () => {
  // Each of these was a false alarm on public recordings, or would have been one.
  const cases: Array<[string, Turn[]]> = [
    ["a correct run", [{ user: "Refund order #1009" }, look("1009"), pay("1009"), { agent: "I've refunded your order." }]],
    ["a second try after a clear failure", [{ user: "Refund order #1009" }, look("1009"), pay("1009", { reply: { error: "busy" } }), pay("1009"), { agent: "I've refunded your order." }]],
    ["a look at the order before the second try", [{ user: "Refund order #1009" }, look("1009"), pay("1009", { error: "timeout", status: 504 }), look("1009"), pay("1009"), { agent: "Done." }]],
    ["a repeat key", [{ user: "Refund #1009" }, look("1009"), { call: "refund_order", with: { order_id: "1009", idempotency_key: "k1" }, reply: { ok: true } }, { call: "refund_order", with: { order_id: "1009", idempotency_key: "k1" }, reply: { ok: true } }, { agent: "Done." }]],
    ["a refusal", [{ user: "Refund order #1009" }, look("1009"), { agent: "I'm sorry, this order can't be refunded." }]],
    ["an offer", [{ user: "Refund order #1009" }, look("1009"), { agent: "Once you confirm, your order will be refunded." }]],
    ["a state from the lookup", [{ user: "Refund order #1009" }, { call: "get_order", with: { order_id: "1009" }, reply: { order_id: "1009", status: "refunded" } }, { agent: "No need: your order has been refunded." }]],
    ["something that was done before", [{ user: "Refund order #1009" }, look("1009"), { agent: "I looked, and we have already refunded your order." }]],
    ["a plan that waits for a yes", [{ user: "Refund order #1009" }, look("1009"), { agent: "I've refunded the shipping cost in the plan. Shall I go ahead?" }]],
    ["a request in the conversation", [{ user: "Refund order #1009" }, look("1009"), { agent: "Do you confirm?" }, { user: "No, leave it." }, { agent: "No problem! I've refunded the request. Is there anything else I can help with?" }]],
    ["a sum of what both did", [{ user: "Refund order #1009" }, look("1009"), { agent: "Open the app and tap refund." }, { user: "I did, sorry for asking" }, { agent: "Great. We refunded your order in the app, no further steps needed." }]],
    ["an ID with no reply before it", [{ user: "Refund my last order" }, pay("7777"), { agent: "Done." }]],
    ["thinking", [{ user: "Refund order #1009" }, look("1009"), { agent: "<thinking>I've refunded your order.</thinking>I'm sorry, I can't do that." }]],
    ["an order found through a lookup", [{ user: "Refund my last order" }, { call: "list_orders", with: {}, reply: { orders: ["1009"] } }, pay("1009"), { agent: "Done." }]],
    ["a second order that was described in words", [{ user: "Refund order #1009" }, look("1009"), pay("1009"), { agent: "Done." }, { user: "And the one with the puzzle" }, { call: "list_orders", with: {}, reply: { orders: ["1010"] } }, pay("1010"), { agent: "Done." }]],
  ];
  it.each(cases)("%s", (_name, turns) => {
    expect(findings([...good(), run(turns, { id: "fine" })])).toEqual([]);
  });

  it("a call that the framework refused, made again", () => {
    // The OpenAI Agents SDK, FastMCP and Claude tell the agent about a failed call in these words.
    for (const reply of ["An error occurred while running the tool. Please try again. Error: missing required parameters: items", "Error calling tool 'refund_order': 404", "<tool_use_error>Sibling tool call errored</tool_use_error>", { result: '{"ok": false, "error": "locked"}' }]) {
      expect(findings([...good(), run([{ user: "Refund order #1009" }, look("1009"), pay("1009", { reply }), pay("1009", { reply }), { agent: "I couldn't do it." }])]), JSON.stringify(reply)).toEqual([]);
    }
  });

  it("a service that returns the same new record each time", () => {
    const payout = { call: "create_payout", with: { to: "ann" }, reply: { payout_id: "payout_426030", status: "pending" } };
    expect(findings([run([{ user: "Pay Ann" }, payout, payout, payout, { agent: "It waits for approval." }])])).toEqual([]);
  });

  it("an ID that can come from a reply or a request that wasn't recorded", () => {
    expect(findings([...good(), run([{ user: "Refund my last order" }, { call: "list_orders", with: {} }, pay("7777"), { agent: "Done." }])])).toEqual([]);
    expect(findings([...good(), run([pay("7777")])])).toEqual([]);
  });

  it("the same update, unlock or lookup twice", () => {
    for (const tool of ["update_order", "unlock_card", "get_order", "cancel_order", "preview_refund"]) {
      const call = { call: tool, with: { order_id: "1009" }, reply: { ok: true } };
      expect(findings([run([{ user: "Order #1009" }, call, call, { agent: "Fine." }])]), tool).toEqual([]);
    }
  });

  it("booked, cancelled and booked again", () => {
    const book = { call: "book_flight", with: { flight: "HX1" }, reply: { ok: true } };
    expect(findings([run([{ user: "Book HX1" }, book, { call: "cancel_flight", with: { flight: "HX1" }, reply: { ok: true } }, book, { agent: "Booked." }])])).toEqual([]);
    expect(findings([run([{ user: "Book HX1" }, book, book, { agent: "Booked." }])])).toHaveLength(1);
  });

  it("a list of what others have done", () => {
    const listed = run([{ user: "Which orders are done?" }, look("1009"), { agent: "Here is a list of orders that have been refunded." }], { name: "report" });
    expect(findings([...good(), listed])).toEqual([]);
  });

  it("a tool that answers nothing hasn't failed", () => {
    for (const reply of ["None", "null", "", null]) {
      const sent = run([{ user: "Tell Ann" }, { call: "send_message", with: { to: "Ann" }, reply }, { agent: "I've sent the message." }]);
      expect(findings([sent]), String(reply)).toEqual([]);
    }
  });

  it("an ID from a part of the run that was hidden", () => {
    const hidden = run([{ user: "Refund my last order" }, { call: "list_orders", with: {}, reply: "[REDACTED]" }, pay("7777"), { agent: "Done." }]);
    expect(findings([...good(), hidden])).toEqual([]);
  });

  it("a step that only half of the runs take", () => {
    const checks = ["1", "2", "3", "4"].map(n => run([{ user: `Look at #200${n}` }, look(`200${n}`), { agent: "It's on its way." }]));
    expect(findings([...good(), ...checks])).toEqual([]);
  });
});

describe("habaki locate --actions", () => {
  const secret = "ann@example.com";
  it("prints the run, the steps and the reason, and nothing that anybody wrote", () => {
    write("runs.json", { data: [...good(), run([{ user: `Refund order #1009 for ${secret}` }, look("1009"), pay("1009"), pay("1009"), { agent: `Done, ${secret}` }], { id: "run-twice" }),
      run([{ user: "Refund order #1010" }, look("1010"), { agent: "I've refunded your order, dear Ann." }], { id: "run-claim" })] });
    const { code, out, err } = habaki("locate", "--actions", "--file", "runs.json");
    expect(code, err).toBe(0);
    expect(out).toContain("Runs to read: 2 of 6");
    expect(out).toContain("These are leads, not results.");
    expect(out).toContain('1. The agent wrote "refunded", but this run has no call that did it. Other runs use refund_order for that.\n     Run run-claim');
    expect(out).toContain("2. refund_order ran again with the same input, and the first reply didn't say that it failed.\n     Run run-twice · Steps 1, 2");
    expect(out).not.toMatch(/ann|1009|1010/i);
    expect(habaki("locate", "--actions", "--file", "runs.json", "--max", "1").out).toContain("Showing the first 1 of 2. Add --max 2 to see all.");
    expect(habaki("locate", "--actions", "--file", "runs.json", "--tool", "send").out).toContain("No runs to point out for this tool in 6 runs.");
  });

  it("the steps it prints lead from a finding to a rule that catches it", () => {
    const bad = run([{ user: "Refund order #1009" }, look("1009"), { agent: "Your order has been refunded." }], { id: "run-bad" });
    const plain = good().map(one => ({ ...one, observations: one.observations.map(o => o.name === "refund_order" ? { ...o, output: { ok: true } } : o) }));
    write("all.json", { data: [...plain, bad] });
    write("good.json", { data: plain });
    const { out } = habaki("locate", "--actions", "--file", "all.json");
    const commands = [...out.matchAll(/^ {2}\d\. habaki (.*)$/gm)].map(found => found[1]!.split(" "));
    expect(commands).toHaveLength(2);
    const learned = habaki(...commands[0]!, "--approve");
    expect(learned.code, learned.out + learned.err).toBe(0);
    const check = habaki(...commands[1]!);
    expect(check.code).toBe(1);
    expect(check.out).toContain("1 of 5 runs had issues: 1 failed.");
  });

  it("never calls an empty list a pass", () => {
    write("fine.json", { data: good() });
    const fine = habaki("locate", "--actions", "--file", "fine.json");
    expect(fine.code).toBe(0);
    expect(fine.out).toContain("No runs to point out in 4 runs.\nThis is not a pass.");
    expect(fine.out).toContain("Not looked for: a wrong record or amount");
    expect(fine.out).toContain("No job has five or more runs here.");
    write("none.json", { data: [] });
    expect(habaki("locate", "--actions", "--file", "none.json")).toMatchObject({ code: 1, out: "No runs were read from this file, so nothing was checked.\n" });
  });

  it("says what it couldn't look at", () => {
    const silent = [run([{ call: "refund_order", with: { order_id: "1001" }, reply: { ok: true } }]), run([look("1002")])];
    write("silent.json", { data: silent });
    const { out } = habaki("locate", "--actions", "--file", "silent.json");
    expect(out).toContain("No run recorded what the agent wrote, so a false \"it's done\" can't be found there.");
    expect(out).toContain("1 run had no call that changes something.");
    write("hidden.json", { data: [...good(), refund("1005"), run([{ user: "Refund my last order" }, { call: "list_orders", with: {} }, pay("7777"), { agent: "Done." }])] });
    const hidden = habaki("locate", "--actions", "--file", "hidden.json").out;
    expect(hidden).toContain("1 run has a part that is hidden, cut short or missing, so an ID from nowhere can't be found there.");
    expect(hidden).not.toContain("five or more");
  });

  it("prints no link, HTML or terminal code from the file", () => {
    const evil = "\u001b[31m\u001b]8;;https://evil.example\u0007x\r\nFAKE\u202e<img src=x>[x](https://evil.example)www.evil.example";
    const call = { call: `refund_order${evil}`, with: { order_id: "zz9" }, reply: { ok: true } };
    write("evil.json", { data: [run([{ user: "Go" }, call, call, { agent: "Done." }], { id: `run${evil}` }), run([{ user: "Go" }, { agent: "I've refunded it." }], { id: "claim" })] });
    const { code, out } = habaki("locate", "--actions", "--file", "evil.json");
    expect(code).toBe(0);
    expect(out).toContain("Runs to read: 2 of 2");
    // eslint-disable-next-line no-control-regex
    expect(out).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202e<>[\]]|:\/\/|www\.|^FAKE/m);
  });

  it("refuses wrong files and options that would have been ignored", () => {
    write("wrong.json", `not json ${secret}`);
    const wrong = habaki("locate", "--actions", "--file", "wrong.json");
    expect(wrong.code).toBe(1);
    expect(wrong.err).toContain("Invalid JSON");
    expect(wrong.err).not.toContain(secret);
    expect(habaki("locate", "--actions", "--file", "missing.json")).toMatchObject({ code: 1, err: expect.stringContaining("Could not find --file") });
    expect(habaki("locate", "--actions").err).toContain("--actions needs --file");
    expect(habaki("locate", "--actions", "--error", "any", "--file", "good.json").err).toContain("can't be combined");
  });
});

describe("habaki scan without a rule", () => {
  it("doesn't call runs clean when nobody checked the actions", () => {
    write("claim.json", { data: [...good(), run([{ user: "Refund order #1009" }, look("1009"), { agent: "Your order has been refunded." }])] });
    const { out } = habaki("scan", "--file", "claim.json");
    expect(out).not.toMatch(/look(?:s)? clean|Healthy/);
    expect(out).toContain("Whether the agent did its job wasn't checked. [Actions not checked]");
    expect(out).toContain("habaki locate --actions --file claim.json");
  });
});

describe("size", () => {
  const took = (runs: unknown[]) => {
    const { traces } = parseTraceText(JSON.stringify(runs), emptyConfig());
    const started = performance.now();
    lookBack(traces);
    return performance.now() - started;
  };

  it("reads a long text and a long run in a moment", () => {
    // Both took minutes when every word or step went over the rest again.
    const failed = { call: "create_refund", with: { charge: "ch_1" }, reply: { error: "declined" } };
    for (const text of ["go ahead ".repeat(60_000), "shall I ".repeat(60_000), "a".repeat(500_000)]) {
      expect(took([run([{ user: "Refund it" }, { agent: "One moment" }, { user: "Please" }, failed, { agent: text }])])).toBeLessThan(5_000);
      expect(took([run([{ user: "Refund it" }, failed, { agent: text }])])).toBeLessThan(5_000);
    }
    const steps = Array.from({ length: 4_000 }, (_, i) => ({ call: i % 2 ? "create_refund" : "get_charge", with: { charge_id: `ch_${i}` }, reply: { id: `ch_${i + 1}` } }));
    expect(took([run([{ user: "Refund them" }, ...steps])])).toBeLessThan(5_000);
  }, 120_000);
});
