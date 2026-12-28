import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { emptyConfig } from "../src/config.js";
import { normalizeTraceBundle } from "../src/ingest/normalizer.js";
import { splitAutoHoldout } from "../src/protect/review.js";
import { describeSkipped, runGuidedReview } from "../src/protect/wizard.js";
import { createTraceRecorder, type TraceRecorder } from "../src/sdk/recorder.js";

// Every order and payment here is invented.
type Kind =
  | "act" // looks up the order and cancels it
  | "look" // looks up the order and rightly stops
  | "skip" // must cancel, but stopped by mistake
  | "none" // makes no tool call
  | "other"; // looks up the order and escalates it
interface Run { kind: Kind; tags?: string[]; failed?: boolean; /** What the lookup or the action replies. */ found?: unknown; reply?: unknown }

const run = (kind: Kind, ...tags: string[]): Run => ({ kind, tags });
const untagged = (...kinds: Kind[]) => kinds.map(kind => run(kind));
/** The test decides the tag, so a run that stops by mistake is still tagged "open". */
const tagged = (...kinds: Kind[]) => kinds.map(kind => run(kind, kind === "act" || kind === "skip" ? "open" : "shipped"));
const MIXED: Kind[] = ["act", "act", "look", "act", "act", "look", "act", "act"];
const MISTAKE: Kind[] = ["act", "skip", "look", "act", "act", "look", "act", "act"];

function record(runs: Run[]): TraceRecorder {
  const recorder = createTraceRecorder({ baseTimeIso: "2026-12-01T10:00:00.000Z" });
  runs.forEach(({ kind, tags, failed, found, reply = { ok: true } }, i) => {
    const order = `A${101 + i}`;
    const payment = `pay_${i * 37 + 11}`;
    const c = recorder.case(`t${i + 1}`, { input: { order }, tags });
    if (kind !== "none") {
      c.tool("get_order", { order }, failed ? null : found ?? { status: kind === "act" || kind === "skip" ? "open" : "shipped", payment_id: payment },
        failed ? { isError: true, errorMessage: "Service Unavailable" } : undefined);
    }
    if (kind === "act") c.tool("cancel_order", { payment_id: payment }, reply);
    if (kind === "other") c.tool("escalate", { payment_id: payment }, { ok: true });
    c.finish({ output: "Done." });
  });
  return recorder;
}

let dir: string;
let out: string[];
const file = (name: string) => path.join(dir, name);
const ttys = [process.stdout, process.stderr] as const;
const ttyBefore = ttys.map(stream => Object.getOwnPropertyDescriptor(stream, "isTTY"));

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "habaki-no-act-"));
  out = [];
  vi.spyOn(console, "log").mockImplementation(line => { out.push(String(line)); });
  vi.spyOn(console, "error").mockImplementation(line => { out.push(String(line)); });
  terminal(false);
});

afterEach(() => {
  vi.restoreAllMocks();
  ttys.forEach((stream, i) => {
    if (ttyBefore[i]) Object.defineProperty(stream, "isTTY", ttyBefore[i]);
    else delete (stream as { isTTY?: boolean }).isTTY;
  });
  rmSync(dir, { recursive: true, force: true });
});

const terminal = (on: boolean) => ttys.forEach(stream => Object.defineProperty(stream, "isTTY", { value: on, configurable: true, writable: true }));
async function cli(...args: string[]) {
  out.length = 0;
  const code = await runCli(args);
  return { code, text: out.join("\n") };
}
async function diagnose(runs: Run[], ...flags: string[]) {
  await record(runs).writeFile(file("runs.json"), { overwrite: true });
  const { text } = await cli("protect", "--check-lookup", "--diagnose", "--file", file("runs.json"), "--format", "json", ...flags);
  return JSON.parse(text);
}
/** Answers the questions in the terminal, and returns null when the person cancelled. */
async function guided(runs: Run[], ...answers: string[]) {
  const traces = record(runs).toTraces().map(t => normalizeTraceBundle(t, emptyConfig(), { strictEvaluation: true }));
  const printed: string[] = [];
  const asked: string[] = [];
  const result = await runGuidedReview({
    allSingleFile: traces, ...splitAutoHoldout(traces), config: emptyConfig(), initialChoices: {},
    io: { ask: async question => { asked.push(question); return answers.shift() ?? ""; }, print: line => { printed.push(line); } },
  });
  return { result, asked, printed: printed.join("\n") };
}

describe("runs that look something up and don't act", () => {
  it("are never called unsupported", async () => {
    const suites: Kind[][] = [
      MIXED, ["act", "act", "act", "act", "act", "look"], ["look", "look", "look", "act", "act", "act", "act"],
      ["act", "act", "act", "act", "look", "look", "look", "look", "look", "look"], ["act", "act", "act", "look", "look", "look"],
      ["act", "act", "act", "act", "look", "none"], ["act", "act", "act", "act", "other", "none"],
    ];
    for (const kinds of suites) {
      for (const runs of [untagged(...kinds), tagged(...kinds)]) {
        const d = await diagnose(runs);
        expect(d, kinds.join(" ")).toMatchObject({ verdict: "needs_flags", reason: "skipped_action" });
      }
    }
  });

  it("are counted, with the flags and the guide to use", async () => {
    const d = await diagnose(untagged(...MIXED));
    expect(d.message).toBe(
      "2 of 8 runs never called the tool that the other 6 acted with, and nothing failed in them. If they were right not to act, " +
      "have your test tag every run with what should happen, record the runs again, and pass the tags with --selector-tag and --forbid-tag. " +
      "If one of them should have acted, that is a bug to fix first. docs/tutorials/must-not-act.md shows how.",
    );
    // No tag in this export tells the runs apart, so the export has to change first.
    expect(d.next).toMatchObject({ fix: "export", flags: [] });
    expect(d.next.command).toContain("--selector-tag TAG --forbid-tag NO_ACTION_TAG");
    // Throwing those cases away would lose the test for them.
    expect(`${d.message} ${d.next.action}`).not.toMatch(/only good runs|remove/i);
  });

  it("fit once the tags are passed", async () => {
    expect((await diagnose(tagged(...MIXED))).next).toMatchObject({ fix: "flags", flags: ["--selector-tag", "--forbid-tag"] });
    expect(await diagnose(tagged(...MIXED), "--selector-tag", "open", "--forbid-tag", "shipped")).toMatchObject({ verdict: "eligible" });
  });

  it("are named by protect in a terminal, and nowhere else", async () => {
    await record(untagged(...MIXED)).writeFile(file("runs.json"));
    const protect = ["protect", "--check-lookup", "--file", file("runs.json"), "--approve", "--out", file("review")];
    const piped = await cli(...protect);
    expect(piped.code).toBe(1);
    expect(piped.text).toContain("2 of 8 runs never called the tool");
    expect(piped.text).not.toMatch(/case:t|cancel_order/);
    terminal(true);
    const shown = await cli(...protect);
    expect(shown.code).toBe(1);
    expect(shown.text).toContain("Never called cancel_order: case:t3, case:t6");
    // We ask people to send us the fit check, and say that it holds no names. It says where to see them instead.
    for (const format of ["text", "json"]) {
      expect((await cli("protect", "--check-lookup", "--diagnose", "--file", file("runs.json"), "--format", format)).text).not.toMatch(/case:t|cancel_order/);
    }
    expect((await cli("protect", "--check-lookup", "--diagnose", "--file", file("runs.json"))).text)
      .toContain("Tip: run habaki protect --file <export> --out ./review in a terminal to see which runs these are.");
  });

  it("don't send people from protect to --diagnose and back", async () => {
    await record(untagged(...MIXED)).writeFile(file("runs.json"));
    const { text } = await cli("protect", "--check-lookup", "--file", file("runs.json"), "--approve", "--out", file("review"));
    expect(text).toContain("docs/tutorials/must-not-act.md");
    expect(text).not.toContain("--diagnose");
    // No preview of a rule that can't be saved.
    expect(text).not.toContain("Proposed rule");
    expect(readdirSync(dir)).toEqual(["runs.json"]);
  });

  it("say how many runs must act when too few do", async () => {
    const three = await diagnose(tagged("act", "act", "act", "look", "look", "look"));
    expect(three.message).toContain("needs at least 4 runs that act, 3 to learn from and 1 to test the rule on, and this export has 3.");
    const one = await diagnose(untagged("act", "look", "look", "look", "look"));
    expect(one.reason).toBe("too_few_cases");
    expect(one.message).toContain("Only 1 of 5 runs calls a tool that doesn't read as a lookup.");
    expect(one.message).toContain("Keep the others, and tag them as runs that must not act.");
  });

  it("aren't called fine when a tool replied with an error before they stopped", async () => {
    const runs = untagged("act", "act", "look", "act", "act", "look", "act");
    runs[2]!.found = { error: "upstream timeout" };
    const { message } = await diagnose(runs);
    expect(message).toContain("In 1 of them, a tool replied with an error, so check first that stopping was right.");
    expect(message).not.toContain("nothing failed");
    runs[5]!.found = { ok: false };
    expect((await diagnose(runs)).message).toContain("In each of them, a tool replied with an error");
    // An empty error field is no error.
    runs[2]!.found = runs[5]!.found = { status: "shipped", error: null, errors: [] };
    expect((await diagnose(runs)).message).toContain("and nothing failed in them.");
  });

  it("are named by their trace ID when they have no case tag", async () => {
    const { result, printed } = await guided(tagged(...MIXED), "2");
    expect(result).toBeNull();
    expect(printed).toContain("case:t3");
    const traces = record(tagged(...MIXED)).toTraces().map(t => normalizeTraceBundle(t, emptyConfig(), { strictEvaluation: true }))
      .map(t => ({ ...t, tags: t.tags.filter(tag => !tag.startsWith("case:")) }));
    const lines: string[] = [];
    await runGuidedReview({
      allSingleFile: traces, ...splitAutoHoldout(traces), config: emptyConfig(), initialChoices: {},
      io: { ask: async () => "", print: line => { lines.push(line); } },
    });
    expect(lines.join("\n")).toContain(`Never called cancel_order: trace ${traces[2]!.traceId}, trace ${traces[5]!.traceId}`);
  });

  it("keep the usual advice when a run failed, because a failed run shows nothing about what should happen", async () => {
    const runs = untagged(...MIXED);
    runs[2] = { kind: "look", failed: true };
    expect((await diagnose(runs)).reason).not.toBe("skipped_action");
  });
});

describe("the question about those runs in a terminal", () => {
  it("offers tags that split the runs, and saves a rule for both kinds", async () => {
    const { result, printed } = await guided(tagged(...MIXED), "1");
    expect(printed).toContain("2 of 8 runs never called cancel_order, and nothing failed in them.\nNever called cancel_order: case:t3, case:t6");
    expect(printed).toContain('  1. Yes, runs tagged "open" must call cancel_order, and runs tagged "shipped" must never call it\n  2. Cancel');
    expect(printed).toContain("Selected flags · --selector-tag open --forbid-tag shipped");
    expect(result!.choices).toMatchObject({ selectorTags: ["open"], forbidTags: ["shipped"] });
  });

  it("chooses nothing by itself", async () => {
    const { result, asked } = await guided(tagged(...MIXED), "");
    expect(asked).toEqual(["Choice [cancel] > "]);
    expect(result).toBeNull();
  });

  it("is the same for runs that made no tool call, and Enter never accepts them", async () => {
    const none = tagged("act", "act", "none", "act", "act", "none", "act");
    const { result, printed, asked } = await guided(none, "1");
    expect(asked).toEqual(["Choice [cancel] > "]);
    expect(printed).toContain("2 of 7 runs never called cancel_order, and nothing failed in them.\nNever called cancel_order: case:t3, case:t6");
    expect(result!.choices).toMatchObject({ selectorTags: ["open"], forbidTags: ["shipped"] });
    expect((await guided(none, "")).result).toBeNull();
    // A tag that has nothing to do with the action could split the runs too. It must not turn a mistake into a rule by itself.
    const byRegion = ["act", "act", "none", "act", "act", "act"].map(kind => run(kind as Kind, kind === "none" ? "eu" : "us"));
    expect((await guided(byRegion, "", "", "")).result).toBeNull();
    // One of them is tagged like those that acted, so no tag may be offered.
    none[2]!.tags = ["open"];
    await expect(guided(none, "1", "1")).rejects.toThrow("The tags don't set all of them apart from the runs that acted");
  });

  it("isn't asked while no answer could lead to a rule", async () => {
    await expect(guided(tagged("act", "act", "act", "look"), "1")).rejects.toThrow("habaki also needs at least 4 runs that act");
  });

  it("only offers a confirmation that a rule can hold", async () => {
    const runs = tagged(...MIXED).map(r => ({ ...r, reply: { confirmed: "yes", state: "cancelled" } }));
    const { result, printed } = await guided(runs, "1", "1");
    expect(printed).not.toContain('$.confirmed = "yes"');
    expect(result!.choices).toMatchObject({ successPath: "$.state", successEquals: "cancelled" });
  });

  it("offers no choice that leaves runs unchecked", async () => {
    // Only the runs that must act have a tag, so the others are covered as "all other runs".
    const selectorOnly = MIXED.map(kind => run(kind, ...(kind === "act" ? ["open"] : [])));
    const first = await guided(selectorOnly, "1");
    expect(first.printed).toContain('runs tagged "open" must call cancel_order, and all other runs must never call it');
    expect(first.result!.choices).toMatchObject({ selectorTags: ["open"], forbidExcluded: true });

    const forbidOnly = MIXED.map(kind => run(kind, ...(kind === "look" ? ["shipped"] : [])));
    const second = await guided(forbidOnly, "1");
    expect(second.printed).toContain('runs tagged "shipped" must never call cancel_order, and all other runs must call it');
    expect(second.result!.choices.forbidTags).toEqual(["shipped"]);
    expect(second.result!.choices.selectorTags).toBeUndefined();

    const reasons = MIXED.map((kind, i) => run(kind, ...(kind === "look" ? [i === 2 ? "shipped" : "draft"] : [])));
    const third = await guided(reasons, "1");
    expect(third.printed).toContain('runs tagged "shipped" or "draft" must never call cancel_order, and all other runs must call it');
    expect(third.result!.choices.forbidTags).toEqual(["shipped", "draft"]);
  });

  it("can't move the cursor or fill the screen with names from the export", () => {
    const runs = ["case:t1\u001b[2J\r\u202e", ...Array.from({ length: 14 }, (_, i) => `case:x${i}`)];
    const line = describeSkipped({ tool: "cancel_order", acted: 6, runs });
    expect(line).toMatch(/^Never called cancel_order: case:t1\[2J, case:x0,/);
    expect(line).toMatch(/case:x8 and 5 more$/);
  });
});

describe("the commands that protect prints for these runs", () => {
  it.each(["look", "none"] as const)("lead to a saved rule that checks every run (%s)", async kind => {
    const runs = tagged(...MIXED).map(r => ({ ...r, kind: r.kind === "look" ? kind : r.kind, reply: { state: "cancelled_ok" } }));
    await record(runs).writeFile(file("runs.json"));
    terminal(true);
    let args = ["protect", "--check-lookup", "--file", file("runs.json"), "--approve", "--out", file("review")];
    const tried: string[] = [];
    for (;;) {
      const { code, text } = await cli(...args);
      if (code === 0) break;
      const command = /^ +habaki (protect .*)$/m.exec(text)?.[1];
      expect(command, text).toBeTruthy();
      expect(tried).not.toContain(command);
      tried.push(command!);
      args = [...command!.matchAll(/'([^']*)'|(\S+)/g)].map(m => m[1] ?? m[2]!);
    }
    expect(tried).toHaveLength(2);
    const checked = await cli("check", "--contract", file("review/contract.json"), "--file", file("runs.json"), "--offline", "--no-config");
    expect(checked.code).toBe(0);
    expect(checked.text).toContain("6 eligible, 6 succeeded, 0 failed, 0 unverified | Should not act: 2/2 untouched");
  });
});

describe("a run that skipped the action by mistake", () => {
  it("is never offered as a run that may skip it", async () => {
    // The tags say that t2 must act, and it didn't.
    await expect(guided(tagged(...MISTAKE), "1")).rejects.toThrow(
      "3 of 8 runs never called the tool that the other 5 acted with, and nothing failed in them. The tags don't set all of them apart from the runs " +
      "that acted, so a tag is missing or wrong, or a run skipped the action by mistake. If one of them should have acted, that is a bug to fix first.",
    );
    const only = await diagnose(tagged("act", "act", "act", "act", "act", "skip"));
    expect(only).toMatchObject({ verdict: "needs_flags", reason: "skipped_action", next: { flags: [] } });
  });

  it("can't get into a rule, with or without the tags", async () => {
    await record(tagged(...MISTAKE)).writeFile(file("runs.json"));
    const tags = ["--selector-tag", "open", "--forbid-tag", "shipped"];
    for (const flags of [[], tags, ["--selector-tag", "open"], ["--forbid-tag", "shipped"]]) {
      const { code, text } = await cli("protect", "--check-lookup", "--file", file("runs.json"), "--approve", "--out", file("review"), ...flags);
      expect(code, flags.join(" ")).toBe(1);
      expect(text).not.toContain("Saved");
      expect(readdirSync(dir)).toEqual(["runs.json"]);
    }
    const chosen = await cli("protect", "--check-lookup", "--file", file("runs.json"), "--approve", "--out", file("review"), ...tags);
    expect(chosen.text).toContain("1 of 6 runs that your tags say must act never called the tool that the other 5 acted with");
    expect(chosen.text).toContain("Either a tag is wrong, or a run skipped the action by mistake.");
  });

  it("fails the check of a rule that was saved with the offered tags", async () => {
    await record(tagged(...MIXED)).writeFile(file("good.json"));
    const saved = await cli("protect", "--check-lookup", "--file", file("good.json"), "--approve", "--out", file("review"), "--selector-tag", "open", "--forbid-tag", "shipped");
    expect(saved.code).toBe(0);
    const check = async (runs: Run[]) => {
      await record(runs).writeFile(file("new.json"), { overwrite: true });
      return cli("check", "--contract", file("review/contract.json"), "--file", file("new.json"), "--offline", "--no-config");
    };
    expect((await check(tagged(...MIXED))).code).toBe(0);
    const skipped = await check(tagged(...MISTAKE));
    expect(skipped.code).toBe(1);
    expect(skipped.text).toContain("case:t2  Stopped before cancel_order");
    // The other way round: a shipped order is cancelled.
    const acted = tagged(...MIXED);
    acted[2] = run("act", "shipped");
    const wrong = await check(acted);
    expect(wrong.code).toBe(1);
    expect(wrong.text).toContain("case:t3  Called cancel_order when it should not act");
  });
});
