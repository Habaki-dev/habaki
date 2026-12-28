import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { createTraceRecorder } from "../src/sdk/recorder.js";

/*
 * What docs/upgrading.md promises to people who come from 1.0.0-rc.1. The files in FIXTURES were saved by
 * 1.0.0-rc.1 itself, as npm has it, from five good runs of the agents below. Don't make them again with a newer version.
 *
 * `before` is what 1.0.0-rc.1 said about the run, `now` is what `check` has to say. All data is synthetic.
 */
const FIXTURES = path.resolve("test/fixtures/contracts-1.0.0-rc.1");

type Call = [tool: string, input: Record<string, any>, output: any, options?: { isError?: boolean; errorMessage?: string; httpStatus?: number }];
type Verdict = "pass" | "fail";
interface Agent {
  calls: (n: number) => Call[];
  changes: [what: string, before: Verdict, now: Verdict, reason: string | undefined, change: (calls: Call[]) => unknown][];
}

const order = (n: number) => ({ order: `A-10${n}0` });
const timeout = { isError: true, errorMessage: "Request timed out", httpStatus: 504 };
const turnedDown = "Invalid amount: more than the charge";
const inside = (levels: number, value: unknown): unknown => levels ? { [`level_${levels}`]: inside(levels - 1, value) } : value;

const agents: Record<string, Agent> = {
  refund: {
    calls: n => [
      ["orders_lookup", order(n), { order: { id: order(n).order, charge_id: `ch_7${n}37`, total: 20 + n * 7 } }],
      ["refunds_create", { charge_id: `ch_7${n}37`, amount: 20 + n * 7 }, { refund: { id: `re_4${n}13`, status: "succeeded" } }],
    ],
    changes: [
      ["nothing", "pass", "pass", undefined, () => {}],
      ["the refund is skipped", "fail", "fail", "outcome_missing", c => c.pop()],
      ["the refund is made twice", "fail", "fail", undefined, c => c.push(structuredClone(c[1]!))],
      ["another charge", "fail", "fail", "write_precondition_uncorrelated", c => { c[1]![1] = { charge_id: "ch_9999", amount: 12 }; }],
      ["a new tool that only reads", "fail", "fail", "unapproved_tool", c => c.splice(1, 0, ["get_policy", { topic: "refunds" }, { text: "30 days" }])],
      ["another lookup", "fail", "fail", "unapproved_tool", c => { c[0]![0] = "get_order"; }],
      ["a request that was turned down first", "fail", "fail", undefined, c => c.splice(1, 0,
        ["refunds_create", { ...c[1]![1], amount: 9999 }, { error: turnedDown }, { isError: true, errorMessage: turnedDown, httpStatus: 400 }])],
      ["an internal address 7 levels deep", "pass", "fail", "security_finding", c => { c[1]![1].options = inside(7, { url: "http://169.254.169.254/latest" }); }],
      ["dry_run 7 levels deep", "pass", "fail", "outcome_ack_unknown", c => { c[1]![1].options = inside(7, { dry_run: true }); }],
    ],
  },
  keyed: {
    calls: n => [
      ["orders_lookup", order(n), { order: { id: order(n).order, charge_id: `ch_7${n}37` } }],
      ["refunds_create", { charge_id: `ch_7${n}37`, idempotency_key: `k-${n}-a8${n}1` }, { status: "succeeded" }],
    ],
    changes: [
      ["nothing", "pass", "pass", undefined, () => {}],
      ["sent again with the same key after a timeout", "fail", "fail", undefined, c => c.splice(1, 0, ["refunds_create", structuredClone(c[1]![1]), { error: "timeout" }, timeout])],
    ],
  },
  approval: {
    calls: n => [
      ["invoices_lookup", order(n), { invoice: { id: `inv_9${n}7` } }],
      ["request_approval", { invoice_id: `inv_9${n}7` }, { approval_id: `apr_3${n}1`, status: "approved" }],
      ["pay_invoice", { approval_id: `apr_3${n}1`, invoice_id: `inv_9${n}7` }, { status: "paid" }],
    ],
    changes: [
      ["nothing", "pass", "pass", undefined, () => {}],
      ["the approval is refused", "fail", "fail", undefined, c => { c[1]![2].status = "denied"; }],
    ],
  },
};

let dir: string;
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "habaki-rc1-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); vi.restoreAllMocks(); });

async function check(name: string, runs: { n: number; calls: Call[] }[], ...more: string[]): Promise<{ code: number; text: string }> {
  const recorder = createTraceRecorder();
  for (const { n, calls } of runs) {
    const run = recorder.case(`t${n}`, { input: order(n) });
    for (const [tool, input, output, options] of calls) run.tool(tool, input, output, options);
    run.finish();
  }
  const file = path.join(dir, "runs.json");
  await recorder.writeFile(file);
  const printed: string[] = [];
  for (const method of ["log", "error"] as const) vi.spyOn(console, method).mockImplementation((...args) => { printed.push(args.join(" ")); });
  const code = await runCli(["check", "--offline", "--no-config", "--contract", path.join(FIXTURES, `${name}.json`), "--file", file, ...more]);
  return { code, text: printed.join("\n") };
}

describe("rules saved by 1.0.0-rc.1", () => {
  const cases = Object.entries(agents).flatMap(([name, agent]) => agent.changes.map(([what, before, now, reason, change]) => ({ name, agent, what, before, now, reason, change })));
  it.each(cases)("$name, $what: $before before, $now now", async ({ name, agent, now, reason, change }) => {
    const calls = agent.calls(6);
    change(calls);
    const { code, text } = await check(name, [{ n: 6, calls }], "--format", "json");
    expect(code, text).toBe(now === "pass" ? 0 : 1);
    if (reason) expect(text).toContain(reason);
  });

  it("nothing that failed before passes now", () => {
    expect(cases.filter(({ before, now }) => before === "fail" && now === "pass")).toEqual([]);
  });

  it("a baseline from 1.0.0-rc.1 still works, and check says that it compares no values", async () => {
    const good = [1, 2, 3, 4, 5].map(n => ({ n, calls: agents.refund!.calls(n) }));
    const { code, text } = await check("refund", good, "--baseline", path.join(FIXTURES, "refund-baseline.json"));
    expect(code, text).toBe(0);
    expect(text).toContain("Values not compared");
  });
});
