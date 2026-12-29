import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { createTraceRecorder } from "../src/sdk/recorder.js";

/*
 * What docs/upgrading.md promises to people who come from 1.0.0-rc.2. The files in FIXTURES were saved by
 * 1.0.0-rc.2 itself, as npm has it, from five good runs of the agents below. Don't make them again with a newer version.
 *
 * `before` is what 1.0.0-rc.2 said about the run, `now` is what `check` has to say. All data is synthetic.
 */
const FIXTURES = path.resolve("test/fixtures/contracts-1.0.0-rc.2");

type Call = [tool: string, input: Record<string, any>, output: any, options?: { isError?: boolean; errorMessage?: string; httpStatus?: number }];
type Verdict = "pass" | "fail";
interface Agent {
  /** What `protect` got besides --file and --out. */
  flags: string[];
  calls: (n: number) => Call[];
  changes: [what: string, before: Verdict, now: Verdict, reason: string | undefined, change: (calls: Call[]) => unknown][];
}

const order = (n: number) => ({ order: `A-10${n}0` });
const refused = (text: string): [any, Call[3]] => [{ error: text }, { isError: true, errorMessage: text, httpStatus: 400 }];

const refund = (n: number): Call[] => [
  ["orders_lookup", order(n), { order: { id: order(n).order, charge_id: `ch_7${n}37`, total: 20 + n * 7 } }],
  ["refunds_create", { charge_id: `ch_7${n}37`, amount: 20 + n * 7 }, { refund: { id: `re_4${n}13`, status: "succeeded" } }],
];

const agents: Record<string, Agent> = {
  refund: {
    flags: [],
    calls: refund,
    changes: [
      ["nothing", "pass", "pass", undefined, () => {}],
      ["the refund is skipped", "fail", "fail", "outcome_missing", c => c.pop()],
      ["the refund is made twice", "fail", "fail", undefined, c => c.push(structuredClone(c[1]!))],
      ["another charge", "fail", "fail", "write_precondition_uncorrelated", c => { c[1]![1] = { charge_id: "ch_9999", amount: 12 }; }],
      ["the refund fails", "fail", "fail", undefined, c => { c[1]![2] = { refund: { id: "re_1", status: "failed" } }; }],
      ["a new tool that only reads", "pass", "pass", undefined, c => c.splice(1, 0, ["get_policy", { topic: "refunds" }, { text: "30 days" }])],
      ["another lookup", "pass", "pass", undefined, c => { c[0]![0] = "get_order"; }],
    ],
  },
  "refund-strict": {
    flags: ["--strict"],
    calls: refund,
    changes: [
      ["nothing", "pass", "pass", undefined, () => {}],
      ["a new tool that only reads", "fail", "fail", "unapproved_tool", c => c.splice(1, 0, ["get_policy", { topic: "refunds" }, { text: "30 days" }])],
      ["another lookup", "fail", "fail", "unapproved_tool", c => { c[0]![0] = "get_order"; }],
    ],
  },
  "text-lookup": {
    flags: ["--success-path", "$.status", "--success-equals", "closed"],
    calls: n => [
      ["find_user", order(n), `Name: Customer ${n}\nuser_id: u_7${n}1`],
      ["close_account", { user_id: `u_7${n}1` }, { status: "closed" }],
    ],
    changes: [
      ["nothing", "pass", "pass", undefined, () => {}],
      ["another lookup that replies with a text", "fail", "pass", undefined, c => { c[0]![0] = "get_user"; }],
      ["another user", "fail", "fail", undefined, c => { c[1]![1] = { user_id: "u_9999" }; }],
    ],
  },
  card: {
    flags: ["--success-path", "$.status", "--success-equals", "closed"],
    calls: n => [
      ["get_card", order(n), { card: { id: `crd_5${n}2`, state: "ACTIVE" } }],
      ["close_card", { card_id: `crd_5${n}2`, note: `Asked in chat ${n}` }, { status: "closed" }],
    ],
    changes: [
      ["nothing", "pass", "pass", undefined, () => {}],
      ["closed with a corrected request, after a refusal that names the state it needs", "fail", "pass", undefined, c => c.splice(1, 0,
        ["close_card", { ...c[1]![1], note: "" }, ...refused("The card cannot be closed. Only ACTIVE cards can be closed")])],
      ["closed twice", "fail", "fail", undefined, c => c.push(structuredClone(c[1]!))],
    ],
  },
};

let dir: string;
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "habaki-rc2-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); vi.restoreAllMocks(); });

async function save(file: string, runs: { n: number; calls: Call[] }[]): Promise<void> {
  const recorder = createTraceRecorder();
  for (const { n, calls } of runs) {
    const run = recorder.case(`t${n}`, { input: order(n) });
    for (const [tool, input, output, options] of calls) run.tool(tool, input, output, options);
    run.finish();
  }
  await recorder.writeFile(file);
}

async function check(name: string, runs: { n: number; calls: Call[] }[], ...more: string[]): Promise<{ code: number; text: string }> {
  const file = path.join(dir, "runs.json");
  await save(file, runs);
  const printed: string[] = [];
  for (const method of ["log", "error"] as const) vi.spyOn(console, method).mockImplementation((...args) => { printed.push(args.join(" ")); });
  const code = await runCli(["check", "--offline", "--no-config", "--contract", path.join(FIXTURES, `${name}.json`), "--file", file, ...more]);
  return { code, text: printed.join("\n") };
}

describe("rules saved by 1.0.0-rc.2", () => {
  const cases = Object.entries(agents).flatMap(([name, agent]) => agent.changes.map(([what, before, now, reason, change]) => ({ name, agent, what, before, now, reason, change })));
  it.each(cases)("$name, $what: $before before, $now now", async ({ name, agent, now, reason, change }) => {
    const calls = agent.calls(6);
    change(calls);
    const { code, text } = await check(name, [{ n: 6, calls }], "--format", "json");
    expect(code, text).toBe(now === "pass" ? 0 : 1);
    expect(text).not.toMatch(/^Error:/);
    if (reason) expect(text).toContain(reason);
  });

  it("a baseline from 1.0.0-rc.2 still works", async () => {
    const good = [1, 2, 3, 4, 5].map(n => ({ n, calls: agents.refund!.calls(n) }));
    const { code, text } = await check("refund", good, "--baseline", path.join(FIXTURES, "refund-baseline.json"));
    expect(code, text).toBe(0);
    expect(text).not.toContain("Values not compared");
  });
});
