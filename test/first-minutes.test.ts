import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { drill, HabakiDrillError, pretend } from "../src/index.js";

// What somebody types in the first minutes: no folder names, and a tracing setup that sends somewhere else. Synthetic data.
const home = process.cwd();
let dir: string;
let printed: string[];

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "habaki-first-"));
  process.chdir(dir);
  printed = [];
  for (const stream of ["log", "error"] as const) {
    vi.spyOn(console, stream).mockImplementation((...parts: unknown[]) => { printed.push(parts.join(" ")); });
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  process.chdir(home);
  rmSync(dir, { recursive: true, force: true });
});

async function run(...args: string[]) {
  printed = [];
  const code = await runCli(args);
  return { code, text: printed.join("\n") };
}

interface Options { reply?: unknown; skip?: boolean }
const at = (n: number, ms: number) => new Date(Date.UTC(2026, 11, 1, 10, n, 0, ms)).toISOString();
const trace = (n: number, { reply = { ok: true }, skip = false }: Options = {}) => ({
  id: `trace-${n}`, name: "refund", tags: [`case:t${n}`], timestamp: at(n, 0), input: { order: `100${n}` },
  observations: [
    { id: `a${n}`, traceId: `trace-${n}`, type: "TOOL", name: "orders_lookup", startTime: at(n, 10), endTime: at(n, 20), input: { order: `100${n}` }, output: { charge_id: `ch_a8${n}` } },
    ...(skip ? [] : [{ id: `b${n}`, traceId: `trace-${n}`, type: "TOOL", name: "refunds_create", startTime: at(n, 30), endTime: at(n, 40), input: { charge_id: `ch_a8${n}` }, output: reply }]),
  ],
});
const runs = (options: (n: number) => Options = () => ({})) => [1, 2, 3, 4].map(n => trace(n, options(n)));
const save = (name: string, value: unknown) => writeFileSync(name, JSON.stringify(value));

it("saves the rule in review/ and checks against it without naming a folder", async () => {
  save("good.json", runs());
  const learned = await run("protect", "--check-lookup", "--file", "good.json", "--approve");
  expect(learned.code, learned.text).toBe(0);
  expect(learned.text).toContain("Saved to review:");
  expect(learned.text).toContain("     habaki check --file candidate.jsonl\n");
  expect(existsSync("review/contract.json")).toBe(true);

  const good = await run("check", "--file", "good.json");
  expect(good.code, good.text).toBe(0);
  expect(good.text).toContain("Using the rule in review/, compared with its baseline.");

  save("new.json", runs(n => ({ skip: n === 3 })));
  const bad = await run("check", "--file", "new.json");
  expect(bad.code).toBe(1);
  expect(bad.text).toContain("case:t3  Stopped before refunds_create");
});

it("gives the same result as the long command, and leaves ./habaki.config.json out", async () => {
  save("good.json", runs());
  await run("protect", "--check-lookup", "--file", "good.json", "--approve");
  writeFileSync("habaki.config.json", "{broken");
  save("three.json", runs().slice(0, 3));
  const long = await run("check", "--contract", "review/contract.json", "--baseline", "review/baseline.json", "--file", "three.json", "--no-config", "--allow-performance-drift");
  const short = await run("check", "--file", "three.json");
  expect(long.code).toBe(1); // A case is missing.
  expect(short.code).toBe(long.code);
  expect(short.text.replace("Using the rule in review/, compared with its baseline.\n", "")).toBe(long.text);
});

it("fails when there is no saved rule, and says how to make one", async () => {
  save("good.json", runs());
  const { code, text } = await run("check", "--file", "good.json");
  expect(code).toBe(1);
  expect(text).toContain("There is no saved rule in review/. Save one with habaki protect --file <good runs>");
});

it("still refuses an empty --contract when review/ has a rule", async () => {
  save("good.json", runs());
  await run("protect", "--check-lookup", "--file", "good.json", "--approve");
  expect((await run("check", "--contract", "", "--file", "good.json")).code).toBe(1);
});

it("says that a rule exists before it shows another one", async () => {
  save("good.json", runs());
  await run("protect", "--check-lookup", "--file", "good.json", "--approve");
  const before = readFileSync("review/contract.json", "utf8");
  const { code, text } = await run("protect", "--check-lookup", "--file", "good.json", "--approve");
  expect(code).toBe(1);
  expect(text).toContain("The folder for the rule already exists (--out, or review/ without it), and habaki never overwrites a saved rule. To learn the rule again, move or delete");
  expect(text).not.toContain("Proposed rule");
  expect(readFileSync("review/contract.json", "utf8")).toBe(before);
});

it("shows the choices outside a terminal only with --show-names", async () => {
  save("good.json", runs(() => ({ reply: "Refund created" })));
  const quiet = await run("protect", "--check-lookup", "--file", "good.json");
  expect(quiet.code).toBe(1);
  expect(quiet.text).toContain("Or add --show-names");
  expect(quiet.text).not.toContain("refunds_create");
  const named = await run("protect", "--check-lookup", "--file", "good.json", "--show-names");
  expect(named.code).toBe(1);
  const command = /^ +habaki (protect .*--success-text .*)$/m.exec(named.text)?.[1];
  expect(command).toContain("--require-outcome refunds_create");
  expect(command).not.toContain("--show-names");
});

it("reads the file that Langfuse's Download JSON gives, alone and in a list", async () => {
  const downloaded = runs().map(({ observations, ...rest }) => ({ trace: rest, observations, scores: [] }));
  save("one.json", downloaded[0]);
  expect((await run("protect", "--check-lookup", "--diagnose", "--file", "one.json")).text).toContain("Langfuse · 1 run");
  save("all.json", downloaded);
  expect((await run("protect", "--check-lookup", "--diagnose", "--file", "all.json")).text).toContain("Verdict: eligible");
});

it("says what is missing from Langfuse's list of traces, without repeating it", async () => {
  save("list.json", { data: runs().map(t => ({ ...t, observations: ["PRIVATE-1"] })) });
  const { code, text } = await run("protect", "--check-lookup", "--diagnose", "--file", "list.json");
  expect(code).toBe(1);
  expect(text).toContain("only the IDs of their observations");
  expect(text).not.toContain("PRIVATE");
});

it("records what the Langfuse SDK sends, and never gives it the real keys", async () => {
  vi.stubEnv("LANGFUSE_SECRET_KEY", "sk-real");
  vi.stubEnv("LANGFUSE_TRACING_ENABLED", "false"); // Common in tests.
  const payload = { resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: "a".repeat(32), spanId: "b".repeat(16), name: "refund", startTimeUnixNano: "1", endTimeUnixNano: "2" }] }] }] };
  writeFileSync("agent.mjs", `
if (process.env.LANGFUSE_SECRET_KEY === "sk-real") process.exit(9);
if (process.env.LANGFUSE_TRACING_ENABLED !== "true" || process.env.LANGFUSE_SAMPLE_RATE !== "1") process.exit(7);
const reply = await fetch(process.env.LANGFUSE_BASE_URL + "/api/public/otel/v1/traces", { method: "POST", headers: { "content-type": "application/json" }, body: ${JSON.stringify(JSON.stringify(payload))} });
process.exit(reply.ok ? 0 : 8);`);
  try {
    const { code, text } = await run("capture", "--out", "good.jsonl", "--langfuse", "--", process.execPath, "agent.mjs");
    expect(code, text).toBe(0);
    expect(text).toContain("1 trace, 0 tool spans");
  } finally {
    vi.unstubAllEnvs();
  }
});

it("names Langfuse when nothing arrived", async () => {
  const { text } = await run("capture", "--out", "good.jsonl", "--", process.execPath, "-e", "0");
  expect(text).toContain("Run this again with --langfuse");
  const again = await run("capture", "--out", "good.jsonl", "--langfuse", "--", process.execPath, "-e", "0");
  expect(again.text).toContain("No traces arrived from the Langfuse SDK.");
});

it("says so when the agent used none of drill's tools", async () => {
  const error = await drill({
    agent: async () => "done", action: "refunds_create", reply: { ok: true },
    tools: { orders_lookup: pretend(() => ({ charge_id: "ch_a81" })) },
  }).catch(e => e as HabakiDrillError);
  expect(String(error)).toContain("The agent called none of the tools that drill gave it");
  expect(String(error)).toContain("probably imports its own tools");
});

const flags = ["--require-outcome", "refunds_create", "--success-path", "$.ok", "--approve"];
const six = (options: (n: number) => Options = () => ({})) => [1, 2, 3, 4, 5, 6].map(n => trace(n, options(n)));

it("says in how many good runs the action failed, and doesn't blame the name of the field", async () => {
  save("good.json", six(n => ([2, 3].includes(n) ? { reply: { ok: false, error: "Refused" } } : {})));
  const piped = await run("protect", "--check-lookup", "--file", "good.json", ...flags).catch((error: Error) => ({ text: error.message }));
  expect(piped.text).toContain("In 2 of 5 runs the reply to the action says that it failed.");
  expect(piped.text).toContain("Case names are left out of piped output.");
  expect(piped.text).not.toMatch(/name of the field|case:t|Refused/);
  const named = await run("protect", "--check-lookup", "--file", "good.json", ...flags, "--show-names").catch((error: Error) => ({ text: error.message }));
  expect(named.text).toContain("Look at: case:t2, case:t3");
  const fit = await run("protect", "--check-lookup", "--diagnose", "--file", "good.json", ...flags.slice(0, 4));
  expect(fit.text).toContain("In 2 of 5 runs");
  expect(fit.text).not.toContain("case:t");
});

it("doesn't call it a failure when the field is only missing in some runs", async () => {
  save("good.json", six(n => (n === 2 ? { reply: { done: 1 } } : {})));
  const { text } = await run("protect", "--check-lookup", "--file", "good.json", ...flags, "--show-names").catch((error: Error) => ({ text: error.message }));
  expect(text).toContain("In 1 of 5 runs the field after --success-path isn't true. In the others it is, so its name is right.");
  expect(text).toContain("Look at: case:t2");
});

it("puts a refused call before a value in another form, and still can't tell", async () => {
  save("good.json", six());
  await run("protect", "--check-lookup", "--file", "good.json", ...flags);
  const typo = (reply: unknown) => six().map(one => one.id !== "trace-3" ? one : { ...one, observations: one.observations.map(o => o.name === "refunds_create" ? { ...o, input: { charge_id: "ch_a_83" }, output: reply } : o) });
  save("refused.json", typo({ error: "No charge with that ID" }));
  const refused = await run("check", "--file", "refused.json");
  expect(refused.code).toBe(1);
  expect(refused.text).toContain(`? case:t3  Can't tell: refunds_create replied with an error, and got "charge_id" in another form`);
  expect(refused.text).toContain("Fix: Read the reply in your trace first.");
  expect(refused.text).not.toContain("No charge with that ID");
  const comment = await run("check", "--file", "refused.json", "--format", "pr-comment");
  expect(comment.text).toContain("Replied with an error, and `charge_id` is written in another form than its source");

  save("worked.json", typo({ ok: true }));
  const worked = await run("check", "--file", "worked.json");
  expect(worked.code).toBe(1);
  expect(worked.text).toContain(`? case:t3  Can't tell: refunds_create got "charge_id" in another form`);
});

it("shows the same problem once from four runs on, with every case, and keeps each run in JSON", async () => {
  save("good.json", six());
  await run("protect", "--check-lookup", "--file", "good.json", ...flags);
  save("three.json", six(n => ({ skip: n > 3 })));
  expect((await run("check", "--file", "three.json")).text.match(/Stopped before/g)).toHaveLength(3);

  save("four.json", six(n => (n > 2 ? { skip: true } : n === 1 ? { reply: { ok: false } } : {})));
  const { code, text } = await run("check", "--file", "four.json");
  expect(code).toBe(1);
  expect(text).toContain("  ✗ 4 runs  Stopped before refunds_create\n      case:t3, case:t4, case:t5, case:t6\n");
  expect(text).toContain("  ✗ case:t1  refunds_create failed");
  expect(text.match(/Fix: Check for an early return/g)).toHaveLength(1);
  const comment = (await run("check", "--file", "four.json", "--format", "pr-comment")).text;
  expect(comment).toContain("| **4 runs:** `case:t3`, `case:t4`, `case:t5`, `case:t6` | FAIL |");
  expect(comment).toContain("4 runs [FAIL] Stopped before refunds_create (outcome_missing)\n   Runs: case:t3, case:t4, case:t5, case:t6\n");
  const json = (await run("check", "--file", "four.json", "--format", "json")).text;
  for (const n of [3, 4, 5, 6]) expect(json).toContain(`"caseLabel": "case:t${n}"`);
});

it("keeps the runs out of what Node.js prints for an error that nobody catches", async () => {
  const { ReviewError } = await import("../src/protect/review.js");
  const { inspect } = await import("node:util");
  const error = new ReviewError("In 1 of 2 runs the action failed.").about([{ rootInput: "synthetic private text" } as never]);
  expect(error.runs).toHaveLength(1);
  expect(inspect(error, { depth: 9 }) + JSON.stringify(error)).not.toContain("synthetic private text");
});
