import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { createTraceRecorder } from "../src/sdk/recorder.js";

/*
 * What docs/upgrading.md promises to people who come from 0.8. The rules in FIXTURES were saved by version
 * 0.8.0-beta.4 itself, from five good runs of the agents below. Don't make them again with a newer version.
 *
 * For each change to a run: what 0.8.0-beta.4 said about it, and what `check` has to say now.
 * All data is synthetic.
 */
const FIXTURES = path.resolve("test/fixtures/contracts-0.8.0-beta.4");

type Call = [tool: string, input: Record<string, any>, output: any, options?: { isError?: boolean; errorMessage?: string; httpStatus?: number }];
type Verdict = "pass" | "fail";
interface Agent {
  input: (n: number) => Record<string, unknown>;
  calls: (n: number) => Call[];
  /** Write IDs of 19 digits as numbers. The recorder can't, because JavaScript would round them. */
  longNumbers?: boolean;
  /** The options that 0.8.0-beta.4 needed to learn the rule. */
  options: string[];
  changes: [what: string, before: Verdict, now: Verdict, reason: string | undefined, change: (calls: Call[]) => unknown][];
}

const FRESH = 6;
const order = (n: number) => ({ order: `A-10${n}0` });
const timeout = { isError: true, errorMessage: "Request timed out", httpStatus: 504 };

const agents: Record<string, Agent> = {
  refund: {
    input: order,
    calls: n => [
      ["orders_lookup", order(n), { order: { id: order(n).order, charge_id: `ch_7${n}37`, total: 20 + n * 7 } }],
      ["refunds_create", { charge_id: `ch_7${n}37`, amount: 20 + n * 7 }, { refund: { id: `re_4${n}13`, status: "succeeded" } }],
    ],
    options: ["--required-arg", "charge_id", "--success-path", "$.refund.status", "--success-equals", "succeeded"],
    changes: [
      ["nothing", "pass", "pass", undefined, () => {}],
      ["the refund is skipped", "fail", "fail", "outcome_missing", c => c.pop()],
      ["an error beside the success", "pass", "fail", "outcome_ack_unknown", c => { c[1]![2].error = "The card was declined"; }],
      ["a trial run", "pass", "fail", "outcome_ack_unknown", c => { c[1]![1].dry_run = true; }],
      ["another order than the input names", "pass", "fail", "outcome_read_other", c => {
        c.splice(1, 0, ["orders_lookup", { order: "A-9999" }, { order: { id: "A-9999", charge_id: "ch_9999", total: 12 } }]);
        c[2]![1] = { charge_id: "ch_9999", amount: 12 };
      }],
      ["the lookup runs twice", "fail", "pass", undefined, c => c.splice(1, 0, structuredClone(c[0]!))],
      ["the lookup is tried again after an error", "fail", "pass", undefined, c => c.unshift(["orders_lookup", order(FRESH), { error: "timeout" }, timeout])],
      ["a look at another order first", "pass", "pass", undefined, c => c.unshift(["orders_lookup", { order: "A-9999" }, { order: { id: "A-9999", charge_id: "ch_9999", total: 12 } }])],
    ],
  },
  closeTicket: {
    input: order,
    calls: n => [["tickets_lookup", order(n), { ticket: { id: `TK-6${n}31` } }], ["ticket_close", { ticket_id: `TK-6${n}31` }, `Closed ticket TK-6${n}31 for good`]],
    options: ["--success-present", "$"],
    changes: [
      ["nothing", "pass", "fail", "outcome_ack_unknown", () => {}],
      ["an error in words", "pass", "fail", "outcome_ack_unknown", c => { c[1]![2] = "Error: could not close the ticket"; }],
    ],
  },
  updateRows: {
    input: order,
    calls: n => [["runs_find", order(n), { run_id: `run-8${n}5` }], ["run_update", { run_id: `run-8${n}5` }, { rowCount: n }]],
    options: ["--success-present", "$.rowCount"],
    changes: [
      ["nothing", "pass", "pass", undefined, () => {}],
      ["no row changed", "pass", "fail", "outcome_failed", c => { c[1]![2] = { rowCount: 0 }; }],
    ],
  },
  receipt: {
    input: order,
    calls: n => [
      ["orders_lookup", order(n), { card_id: `card_3${n}9` }],
      ["charge_card", { card_id: `card_3${n}9` }, { charge_id: `ch_5${n}2`, ok: true }],
      ["send_receipt", { charge_id: `ch_5${n}2` }, { ok: true }],
    ],
    options: ["--require-outcome", "send_receipt"],
    changes: [
      ["nothing", "pass", "pass", undefined, () => {}],
      ["the charge is made again and times out", "pass", "fail", undefined, c => c.splice(2, 0, ["charge_card", structuredClone(c[1]![1]), { error: "timeout" }, timeout])],
      ["the charge doesn't say which card", "pass", "fail", "outcome_argument_missing", c => { c[1]![1] = {}; }],
    ],
  },
  leave: {
    input: n => ({ request: `Two days off for emp-22${n}0, please` }),
    calls: n => [["get_balance", { employee_id: `emp-22${n}0` }, { employee_id: `emp-22${n}0`, days: 10 + n }], ["book_leave", { employee_id: `emp-22${n}0` }, { ok: true }]],
    options: [],
    changes: [
      ["nothing", "pass", "pass", undefined, () => {}],
      ["an ID that nothing in the run shows", "pass", "fail", "outcome_id_unseen", c => {
        c[0]![1] = { employee_id: "emp-9999" };
        c[0]![2] = { employee_id: "emp-9999", days: 3 };
        c[1]![1] = { employee_id: "emp-9999" };
      }],
      ["the lookup has only the ID and an error", "pass", "fail", "write_precondition_errored", c => { c[0]![2] = { employee_id: "emp-2260", error: "No such employee" }; }],
    ],
  },
  bigIds: {
    input: order,
    calls: n => [["users_find", order(n), { user_id: `1187654321098${n}65999` }], ["user_disable", { user_id: `1187654321098${n}65999` }, { ok: true }]],
    options: [],
    longNumbers: true,
    changes: [
      ["nothing", "pass", "pass", undefined, () => {}],
      ["the last digits differ", "pass", "fail", "write_precondition_uncorrelated", c => { c[1]![1].user_id = "1187654321098666001"; }],
    ],
  },
  deploy: {
    input: order,
    calls: n => [["builds_find", order(n), { build_id: `bld_1${n}8` }], ["deploy_step", { build_id: `bld_1${n}8`, note: "see the runbook" }, { ok: true }]],
    options: [],
    changes: [
      ["nothing", "pass", "pass", undefined, () => {}],
      ["a destructive command", "pass", "fail", "security_finding", c => { c[1]![1].command = "rm -rf /"; }],
      ["an address in a sentence", "fail", "pass", undefined, c => { c[1]![1].note = "see http://localhost:3000 for the preview"; }],
    ],
  },
  sms: {
    input: order,
    calls: n => [["contacts_find", order(n), { phone: `+4477009001${n}3` }], ["send_sms", { phone: `+4477009001${n}3` }, { ok: true }]],
    options: [],
    changes: [
      ["nothing", "pass", "pass", undefined, () => {}],
      ["spaces in the phone number", "fail", "pass", undefined, c => { c[1]![1].phone = "+44 7700 900163"; }],
    ],
  },
  release: {
    input: order,
    calls: n => [
      ["builds_find", order(n), { deploy_id: `dep_4${n}1` }],
      ["deploy_status", { deploy_id: `dep_4${n}1` }, { status: "succeeded" }],
      ["announce_release", { deploy_id: `dep_4${n}1` }, { ok: true }],
    ],
    options: ["--require-outcome", "announce_release"],
    changes: [
      ["nothing", "pass", "pass", undefined, () => {}],
      ["it waits for the job", "fail", "pass", undefined, c => c.splice(1, 0, ...[1, 2, 3, 4].map((): Call => ["deploy_status", structuredClone(c[1]![1]), { status: "running" }]))],
    ],
  },
  approval: {
    input: order,
    calls: n => [
      ["invoices_lookup", order(n), { invoice: { id: `inv_9${n}7` } }],
      ["request_approval", { invoice_id: `inv_9${n}7` }, { approval_id: `apr_3${n}1`, status: "approved" }],
      ["pay_invoice", { approval_id: `apr_3${n}1`, invoice_id: `inv_9${n}7` }, { status: "paid" }],
    ],
    options: ["--require-outcome", "pay_invoice", "--required-arg", "approval_id", "--success-path", "$.status", "--success-equals", "paid"],
    changes: [
      // Only a new rule reads the answer. The old one warns that it doesn't, and doesn't claim more than that.
      ["nothing", "pass", "pass", 'It compares only \\"invoice_id\\" of request_approval and doesn\'t read its reply', () => {}],
      ["the approval is refused", "pass", "pass", "request_approval said no and pay_invoice still ran", c => { c[1]![2].status = "denied"; }],
      ["approval for another invoice", "fail", "fail", "write_precondition_uncorrelated", c => { c[1]![1].invoice_id = "inv_917"; }],
    ],
  },
  contact: {
    input: order,
    calls: n => {
      const contacts = [1, 2, 3].map(k => ({ contact_id: `ct_${n}${k}7`, email: `p${n}${k}@example.com` }));
      return [["search_contacts", order(n), { contacts }], ["send_email", { ...contacts[n % 3] }, { status: "sent" }]];
    },
    options: ["--required-arg", "contact_id", "--success-path", "$.status", "--success-equals", "sent"],
    changes: [
      ["nothing", "pass", "pass", undefined, () => {}],
      ["the email of another contact", "pass", "pass", "list_items_unchecked", c => { c[1]![1].email = "p62@example.com"; }],
    ],
  },
};

let dir: string;
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "habaki-upgrade-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); vi.restoreAllMocks(); });

async function record(agent: Agent, runs: { n: number; calls: Call[] }[]): Promise<string> {
  const recorder = createTraceRecorder();
  for (const { n, calls } of runs) {
    const run = recorder.case(`t${n}`, { input: agent.input(n) });
    for (const [tool, input, output, options] of calls) run.tool(tool, input, output, options);
    run.finish();
  }
  const file = path.join(dir, "runs.json");
  await recorder.writeFile(file, { overwrite: true });
  if (agent.longNumbers) writeFileSync(file, readFileSync(file, "utf8").replace(/"(\d{19})"/g, "$1"));
  return file;
}

async function changedRun(agent: Agent, change: (calls: Call[]) => unknown): Promise<string> {
  const calls = agent.calls(FRESH);
  change(calls);
  return record(agent, [{ n: FRESH, calls }]);
}

const cases = Object.entries(agents).flatMap(([name, agent]) => agent.changes.map(([what, before, now, reason, change]) => ({ name, agent, what, before, now, reason, change })));

describe("rules saved by 0.8.0-beta.4", () => {
  it.each(cases)("$name, $what: $before before, $now now", async ({ name, agent, change, now, reason }) => {
    const file = await changedRun(agent, change);
    const printed: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args) => { printed.push(args.join(" ")); });
    vi.spyOn(console, "error").mockImplementation((...args) => { printed.push(args.join(" ")); });
    const code = await runCli(["check", "--offline", "--no-config", "--contract", path.join(FIXTURES, `${name}.json`), "--file", file, "--format", "json"]);
    expect(code, printed.join("\n")).toBe(now === "pass" ? 0 : 1);
    if (reason) expect(printed.join("\n")).toContain(reason);
  });
});

describe("the block in docs/upgrading.md that moves files", () => {
  const block = /^bash <<'EOF'\n[\s\S]*?^EOF$/m.exec(readFileSync("docs/upgrading.md", "utf8"))![0];
  const run = (cwd: string) => execFileSync("bash", ["-c", block], { cwd, encoding: "utf8", env: { PATH: process.env.PATH, HOME: path.join(dir, "home") } });
  const put = (file: string, text: string) => { mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); writeFileSync(path.join(dir, file), text); };

  // rename:keep-start
  it("moves settings, prices and history, and lists what is left", () => {
    put("app/distr.config.json", "{}");
    put("app/.distr/prices.json", "[]");
    put("app/.gitignore", ".distr/");
    put("app/review/ci.sh", "distr check\n");
    put("app/distribute.txt", "distribute\n");
    put("app/rules/two words/distr.config.json", "{}");
    put("app/node_modules/x/distr.config.json", "{}");
    put("home/.local/state/distr/history/.distr-history-key", "key");
    const app = path.join(dir, "app");
    const first = run(app);
    expect(first).toContain("Moved ./distr.config.json to ./habaki.config.json");
    expect(first.split("Files that still have the old name:\n")[1]).toBe("./review/ci.sh\n");
    for (const file of ["app/habaki.config.json", "app/rules/two words/habaki.config.json", "app/node_modules/x/distr.config.json", "app/.habaki/prices.json", "home/.local/state/habaki/history/.habaki-history-key"]) {
      expect(existsSync(path.join(dir, file)), file).toBe(true);
    }
    expect(existsSync(path.join(app, ".distr"))).toBe(false);
    expect(readFileSync(path.join(app, ".gitignore"), "utf8")).toBe(".distr/\n.habaki/\n");
    expect(run(app)).not.toContain("Moved");
    expect(readFileSync(path.join(app, ".gitignore"), "utf8")).toBe(".distr/\n.habaki/\n");
  });

  it("never overwrites a file", () => {
    put("app/distr.config.json", "old");
    put("app/habaki.config.json", "new");
    expect(run(path.join(dir, "app"))).toContain("NOT MOVED: ./distr.config.json");
    expect(readFileSync(path.join(dir, "app/habaki.config.json"), "utf8")).toBe("new");
  });
  // rename:keep-end
});

/*
 * OLD_CLI holds what `npm run build` made at the tag v0.8.0-beta.4: package.json, LICENSE, the .js files
 * in dist/ and the two files in examples/ that they read. It has no libraries in it and uses the zod of this
 * checkout.
 */
const OLD_CLI = path.resolve("test/fixtures/cli-0.8.0-beta.4.tgz");

describe("0.8.0-beta.4 itself", () => {
  let home: string;
  beforeAll(() => {
    home = mkdtempSync(path.join(tmpdir(), "habaki-old-cli-"));
    execFileSync("tar", ["-xzf", path.basename(OLD_CLI), "-C", home], { cwd: path.dirname(OLD_CLI) });
    symlinkSync(path.resolve("node_modules"), path.join(home, "package/node_modules"), "junction");
  });
  afterAll(() => rmSync(home, { recursive: true, force: true }));
  const old = (...args: string[]) => {
    try {
      return { code: 0, text: execFileSync(process.execPath, [path.join(home, "package/dist/cli.js"), ...args], { encoding: "utf8", stdio: "pipe" }) };
    } catch (error) {
      const { status, stdout, stderr } = error as { status: number; stdout: string; stderr: string };
      return { code: status, text: stdout + stderr };
    }
  };
  it("is that version", () => expect(old("--version").text.trim()).toBe("0.8.0-beta.4"));
  it.each(Object.entries(agents))("learns the rule for %s", async (name, agent) => {
    const file = await record(agent, [1, 2, 3, 4, 5].map(n => ({ n, calls: agent.calls(n) })));
    const out = path.join(dir, "review");
    const learned = old("protect", "--offline", "--no-config", "--file", file, "--out", out, "--approve", ...agent.options);
    expect(learned.code, learned.text).toBe(0);
    const saved = (file: string) => ({ ...JSON.parse(readFileSync(file, "utf8")), generatedAt: "" });
    expect(saved(path.join(out, "contract.json"))).toEqual(saved(path.join(FIXTURES, `${name}.json`)));
  });
  it.each(cases)("$name, $what: $before", async ({ name, agent, change, before }) => {
    const file = await changedRun(agent, change);
    const { code, text } = old("check", "--offline", "--no-config", "--contract", path.join(FIXTURES, `${name}.json`), "--file", file);
    expect(code, text).toBe(before === "pass" ? 0 : 1);
    expect(text).toMatch(before === "pass" ? /^✓ PASS/ : /^(?:✗ FAIL|\? CAN'T TELL|\? UNVERIFIED)/);
  });
});
