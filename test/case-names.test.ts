// What a test case is called in results, and whether --baseline notices a case that is gone.
// All names, IDs and traces here are invented.
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { explainCaseLabels, isPublicCaseLabel, labelCases, publicCaseName } from "../src/analyze/case-names.js";
import { attachEfficiency } from "../src/analyze/efficiency.js";
import { analyzeTraces } from "../src/analyze/pipeline.js";
import { emptyConfig } from "../src/config.js";
import { diffScanReports, formatReportDiff } from "../src/emit/diff.js";
import { isPrivateTerminal } from "../src/terminal.js";
import type { BehavioralContractFile } from "../src/ir/contract.js";
import type { ScanReport } from "../src/ir/workflow.js";
import { assertContract, createTraceRecorder, HabakiContractError } from "../src/sdk/recorder.js";

const ORDINARY = `t1 t42 T7 late-order gift-card partial-refund refund_over_limit duplicateCharge PartialRefund
  case-insensitive no-refund-after-30-days order-not-found missing-order-id empty-cart expired-card two-items
  cancel-subscription angry-customer wrong-address out-of-stock happy-path edge-case-1 smoke-test regression-12
  refund/partial billing.late-fee vip-customer first-order returns-policy shipping-delay variant-b case-a new-case
  password-reset unknown-user invalid-token timeout-then-retry escalate-to-human wrong-language
  user-a customer-b refund-b plan-b-2 step-3b p0-bug q1 b a-b-test x-ray e-mail-bounce type-c-cable late-order-b route-a-to-b what-if-i-cancel`.split(/\s+/)
  .concat("late order", "Refund: late order", "order 3 of 5", "What's my order status", "customer asks for a refund twice");

const PRIVATE = `jane-doe john.smith JaneDoe jane mohammed-khan maria_garcia o-connor acme-corp globex initech-renewal
  jane@example.com user+test@corp.example +44-7700-900123 07700900123 555-0100 cust_8842 customer-88213 order-10023
  cus_Nf1x2y3z ORD-55121 INV-2026-0042 1985-04-12 4111111111111111 AB123456C k7f3q9x2 jd ab-cd 192.168.1.20 @janedoe
  https://example.com/u/42 /home/jane/case C:\\Users\\jane sk-live-4eC39HqLyjWDarjtT1zdp7dc 3f2504e0-4f89-11d3-9a0c-0305e82c3301
  j-price price-j a-long i-day customer-j-price refund-for-m-banks
  refund-for-jane-doe late-order-smith-ltd дмитрий 山田太郎 müller`.split(/\s+/)
  .concat("Jane Doe", "refund for Mrs Patel", "call 020 7946 0958", "patient 4471", "12 Acacia Avenue");

/** Runs of a small refund agent. A case is its name, or its name and a number for its input. */
type Case = string | [name: string, number: number];
const numberOf = (c: Case) => (typeof c === "string" ? [...c.toLowerCase()].reduce((sum, letter) => (sum * 31 + letter.charCodeAt(0)) % 99_991, 7) : c[1]);
const nameOf = (c: Case) => (typeof c === "string" ? c : c[0]);

function record(cases: Case[], { skips = [], inputs = true, tagged = true }: { skips?: string[]; inputs?: boolean; tagged?: boolean } = {}) {
  const recorder = createTraceRecorder({ baseTimeIso: "2026-12-01T10:00:00.000Z" });
  cases.forEach((c, i) => {
    const n = numberOf(c);
    const run = recorder.case(`run ${i}`, { tags: tagged ? [`case:${nameOf(c)}`] : ["case:x"], ...(inputs ? { input: { ticket: `T-${n}` } } : {}) });
    run.tool("lookup_order", { ticket: `T-${n}` }, { order_id: `ORD-${n}` });
    if (!skips.includes(nameOf(c))) run.tool("refund_order", { order_id: `ORD-${n}` }, { ok: true });
    run.finish({ output: "Done." });
  });
  const traces = recorder.toTraces();
  if (!tagged) for (const trace of traces) trace.tags = [];
  return traces;
}

const config = emptyConfig();
const contract = JSON.parse(readFileSync("test/fixtures/case-names/contract.json", "utf8")) as BehavioralContractFile;
const showing: BehavioralContractFile = { ...contract, showCaseNames: true };

async function measure(cases: Case[], options: Parameters<typeof record>[1] & { rule?: BehavioralContractFile } = {}): Promise<ScanReport> {
  const { rule = contract, ...recorded } = options;
  const recorder = record(cases, recorded);
  const { normalizeTraceBundle } = await import("../src/ingest/normalizer.js");
  const traces = recorder.map(trace => normalizeTraceBundle(trace, config, { strictEvaluation: true }));
  const report = analyzeTraces(traces, { source: "file", config });
  attachEfficiency(report, traces, rule, config);
  // As saved and read again.
  return JSON.parse(JSON.stringify(report)) as ScanReport;
}

describe("which case names results show", () => {
  it.each(ORDINARY)("shows %s", name => {
    const shown = publicCaseName(name);
    expect(shown).toBeDefined();
    expect(shown!.toLowerCase()).toBe(name.toLowerCase().replaceAll("'", ""));
    expect(isPublicCaseLabel(`case:${shown}`)).toBe(true);
  });

  it.each(PRIVATE)("hides %s", name => {
    expect(publicCaseName(name)).toBeUndefined();
    expect(isPublicCaseLabel(`case:${name}`)).toBe(false);
    expect(labelCases([{ tags: [`case:${name}`] }]).labels).toEqual(["Hidden case 1"]);
  });

  it("shows other names when the rule says they are safe, but never an address, a long number or a key", () => {
    for (const name of ["acme-corp", "jane-doe", "order-10023", "дмитрий"]) expect(publicCaseName(name, true)).toBe(name);
    for (const name of ["jane@example.com", "07700900123", "4111111111111111", "sk-live-4eC39HqLyjWDarjtT1zdp7dc", "@janedoe"]) {
      expect(publicCaseName(name, true), name).toBeUndefined();
    }
  });

  it("leaves nothing in a name that Markdown, HTML or a terminal could act on", () => {
    const name = publicCaseName("a <img src=x> `code` **b** [x](http://e.example) \u001b[31m| $(rm) \u202eabc\nnext", true)!;
    expect(name).not.toMatch(/[<>`*()|$\u001b\u202e\n]|:\/\//);
    expect(publicCaseName("late order ".repeat(30))!.length).toBeLessThanOrEqual(100);
  });

  it("numbers hidden names the same way whichever run starts first, and repeated runs share a label", () => {
    const runs = ["jane-doe", "late-order", "acme-corp", "JANE-DOE", "zoe"].map(name => ({ tags: [`case:${name}`] }));
    const { labels, hidden } = labelCases(runs);
    expect(labels).toEqual(["Hidden case 2", "case:late-order", "Hidden case 1", "Hidden case 2", "Hidden case 3"]);
    expect(labelCases([...runs].reverse()).labels).toEqual([...labels].reverse());
    expect(hidden.get("Hidden case 1")).toBe("acme-corp");
  });

  it("gives the position of a run that has no case tag, an empty one or two of them", () => {
    expect(labelCases([{ tags: [] }, { tags: ["case:"] }, { tags: ["case:a", "case:b"] }]).labels).toEqual(["Case #1", "Case #2", "Case #3"]);
    expect(explainCaseLabels(["Case #1"]).join()).toContain("has no case tag");
    expect(explainCaseLabels(["Case #1"], { fromSessions: true })).toEqual([]);
    expect(explainCaseLabels(["case:late-order"])).toEqual([]);
    expect(explainCaseLabels(["Hidden case 1"], { showCaseNames: true }).join()).toContain("stays hidden, even with showCaseNames");
  });
});

const sets: Record<string, Case[]> = {
  numbered: ["t1", "t2", "t3", "t4"],
  ordinary: ["late-order", "gift-card", "partial-refund", "expired-card"],
  private: ["jane-doe", "acme-corp", "customer-88213", "ana@example.com"],
  mixed: ["t1", "late-order", "jane-doe", "acme-corp"],
};
const extra: Record<string, string> = { numbered: "t9", ordinary: "empty-cart", private: "john-smith", mixed: "john-smith" };

describe.each(Object.entries(sets))("--baseline with %s case names", (kind, cases) => {
  const other = extra[kind]!;
  const [first, second, third, last] = cases as string[];
  it.each<[string, Case[], boolean]>([
    ["the same cases", cases, true],
    ["the same cases in another order", [...cases].reverse(), true],
    ["every case twice", [...cases, ...cases], true],
    ["one more case", [...cases, other], true],
    ["one case gone", [first!, second!, third!], false],
    ["one case gone and a new one", [first!, second!, third!, other], false],
    ["one case gone and another repeated", [first!, second!, third!, third!], false],
    ["one case renamed, with the same input", [first!, second!, third!, [other, numberOf(last!)]], false],
    ["one case with another input", [first!, second!, third!, [last!, 5]], false],
  ])("%s", async (_, after, clean) => {
    for (const rule of [contract, showing]) {
      const diff = diffScanReports(await measure(cases, { rule }), await measure(after, { rule }));
      expect(diff.hasRegressions).toBe(!clean);
      expect(diff.efficiency.casesNotCompared).toBeUndefined();
    }
  });

  it("still misses a named case that is gone when a hidden case without an input was added", async () => {
    // Each of these has no digest, and none of them can be the case that is gone.
    const before = await measure(cases);
    const now = await measure(cases.slice(1));
    const added = (await measure(["john-smith"], { inputs: false })).summary.efficiency!;
    const e = now.summary.efficiency!;
    e.hiddenCaseCounts = [...(e.hiddenCaseCounts ?? []), 1];
    e.uncomparedCases = added.uncomparedCases;
    Object.assign(e, { eligible: cases.length, succeeded: cases.length, labeledAttempts: cases.length });
    const { efficiency, regressionReasons } = diffScanReports(before, now);
    if (kind === "private") {
      expect(regressionReasons).toEqual([]);
      expect(efficiency.casesNotCompared).toContain("1 case has a hidden name and no input");
    } else {
      expect(regressionReasons).toEqual(["evaluation_cases_missing"]);
      expect(efficiency.missingCases).toEqual([`case:${first}`]);
    }
  });

  it("without inputs, fails or says that it can't compare", async () => {
    const before = await measure(cases, { inputs: false });
    expect(diffScanReports(before, await measure([...cases].reverse(), { inputs: false })).hasRegressions).toBe(false);
    expect(diffScanReports(before, await measure(cases.slice(0, 3), { inputs: false })).regressionReasons).toContain("evaluation_cases_missing");
    const swapped = diffScanReports(before, await measure([...cases.slice(0, 3), other], { inputs: false }));
    if (kind === "private" || kind === "mixed") {
      expect(swapped.hasRegressions).toBe(false);
      expect(formatReportDiff(swapped)).toMatch(/Cases not compared\. .*hidden name and no input, so habaki can't tell/);
    } else {
      expect(swapped.regressionReasons).toContain("evaluation_cases_missing");
    }
  });

  it("compares the same cases when showCaseNames was switched on or off in between", async () => {
    const [hiding, shown] = [await measure(cases), await measure(cases, { rule: showing })];
    expect(diffScanReports(hiding, shown).regressionReasons).toEqual([]);
    expect(diffScanReports(shown, hiding).regressionReasons).toEqual([]);
    const swapped = [...cases.slice(0, 3), other];
    expect(diffScanReports(hiding, await measure(swapped, { rule: showing })).hasRegressions).toBe(true);
    expect(diffScanReports(shown, await measure(swapped)).hasRegressions).toBe(true);
  });
});

it("names the missing cases, and the baseline holds no hidden name", async () => {
  const before = await measure(["late-order", "gift-card", "jane-doe", "ana@example.com"]);
  const diff = diffScanReports(before, await measure(["late-order", "empty-cart", "jane-doe", "ana@example.com"]));
  expect(diff.efficiency.missingCases).toEqual(["case:gift-card"]);
  expect(formatReportDiff(diff)).toContain("Missing cases · case:gift-card");
  expect(before.summary.efficiency).toMatchObject({
    caseCounts: [], namedCaseCounts: [["case:gift-card", 1], ["case:late-order", 1]], hiddenCaseCounts: [1, 1], distinctCases: 4,
  });
  expect(JSON.stringify(before)).not.toMatch(/jane|ana@/);
});

it("treats a name in other capitals as the same case", async () => {
  const before = await measure(["Late-Order", "gift-card", "partial-refund"]);
  const same = diffScanReports(before, await measure(["late-order", "gift-card", "partial-refund"]));
  expect(same.regressionReasons).toEqual([]);
  expect(same.efficiency.limitations.join()).not.toContain("case mix");
  expect(diffScanReports(before, await measure(["late-order", ["gift-card", 5], "partial-refund"])).regressionReasons).toEqual(["case_inputs_changed"]);
  expect(diffScanReports(before, await measure(["late-order", "partial-refund", "empty-cart"])).efficiency.missingCases).toEqual(["case:gift-card"]);
});

it("names a case that is gone when showCaseNames was switched off in between", async () => {
  const cases = ["late-order", "gift-card", "acme-corp", "jane-doe"];
  const diff = diffScanReports(await measure(cases, { rule: showing }), await measure([...cases.slice(1), "globex"]));
  expect(diff.efficiency.missingCases).toEqual(["case:late-order"]);
});

it("doesn't print a name that somebody wrote into the baseline by hand", async () => {
  const before = await measure(["t1", "t2", "t3"]);
  before.summary.efficiency!.namedCaseCounts = [["case:ana@example.com", 1], ["case:`x` <b>", 1]];
  const diff = diffScanReports(before, await measure(["t1", "t2", "t9"]));
  expect(diff.regressionReasons).toContain("evaluation_cases_missing");
  delete before.summary.efficiency!.caseInputFingerprints;
  const old = diffScanReports(before, await measure(["t1", "t2", "t9"]));
  expect(old.efficiency.missingCases).toEqual(["case:t3"]);
  expect(formatReportDiff(diff) + formatReportDiff(old, "markdown")).not.toMatch(/ana@|<b>/);
});

it("saves no digest for a hidden name without an input, because a guess of the name could be confirmed", async () => {
  const e = (await measure(["late-order", "jane-doe"], { inputs: false })).summary.efficiency!;
  expect(e.caseInputFingerprints).toHaveLength(1);
  expect(e.uncomparedCases).toBe(1);
});

// Made with the CLI at commit a0e3b02, which kept only the names t1 to t999999:
//   habaki protect --file good.json --out review --approve
describe("a baseline that an earlier version saved", () => {
  const saved = (name: string) => JSON.parse(readFileSync(`test/fixtures/case-names/baseline-${name}.json`, "utf8")) as ScanReport;
  const numbered: Case[] = [["t1", 1], ["t2", 2], ["t3", 3], ["t4", 4]];
  const named: Case[] = [["late-order", 1], ["gift-card", 2], ["partial-refund", 3], ["jane-doe", 4]];

  it("with numbered cases, still passes and still misses a case that is gone", async () => {
    expect(diffScanReports(saved("numbered"), await measure(numbered)).regressionReasons).toEqual([]);
    expect(diffScanReports(saved("numbered"), await measure([...numbered.slice(0, 3), ["t9", 9]])).efficiency.missingCases).toEqual(["case:t4"]);
  });

  it("with other names, finds a case that is gone and asks for a new baseline", async () => {
    const same = diffScanReports(saved("named"), await measure(named));
    expect(same.regressionReasons).toEqual([]);
    expect(same.efficiency.limitations.join(" ")).toContain("An earlier version of habaki saved the baseline without these case names. Run habaki rebaseline on good runs.");
    for (const after of [named.slice(1), [...named.slice(1), ["empty-cart", 9] as Case], [...named.slice(0, 3), ["john-smith", 9] as Case]]) {
      expect(diffScanReports(saved("named"), await measure(after)).hasRegressions).toBe(true);
    }
  });

  it("with numbered cases, isn't fooled by a new case with a hidden name and no input", async () => {
    const now = await measure(numbered.slice(0, 3));
    const e = now.summary.efficiency!;
    Object.assign(e, { eligible: 4, succeeded: 4, labeledAttempts: 4, hiddenCaseCounts: [1], uncomparedCases: 1 });
    expect(diffScanReports(saved("numbered"), now).efficiency.missingCases).toEqual(["case:t4"]);
  });

  it("without case tags, says that it can't compare the cases", async () => {
    const now = diffScanReports(saved("untagged"), await measure(named));
    expect(now.regressionReasons).toEqual([]);
    expect(now.efficiency.casesNotCompared).toContain("The baseline was saved without case names");
    const still = diffScanReports(saved("untagged"), await measure(named, { tagged: false }));
    expect(still.regressionReasons).toEqual([]);
    expect(still.efficiency.casesNotCompared).toContain("Give each run a case tag, such as case:late-order");
  });
});

describe("who sees the names behind hidden cases", () => {
  const terminal = { isTTY: true };
  const settings = ["CI", "TF_BUILD", "JENKINS_URL", "TEAMCITY_VERSION"];
  afterEach(() => { for (const name of settings) delete process.env[name]; });

  it("a person's own terminal, and nothing else", () => {
    expect(isPrivateTerminal(terminal)).toBe(true);
    expect(isPrivateTerminal({})).toBe(false);
    process.env.CI = "false";
    expect(isPrivateTerminal(terminal)).toBe(true);
  });

  it.each(settings)("not a terminal that a CI service gave the step (%s)", name => {
    process.env[name] = "1";
    expect(isPrivateTerminal(terminal)).toBe(false);
  });

  it("all of them, also when no failure prints one, so a number from CI can be looked up", () => {
    const revealed = new Map(Array.from({ length: 60 }, (_, i) => [`Hidden case ${i + 1}`, `name ${i + 1}`] as [string, string]));
    const [names] = explainCaseLabels([], { revealed });
    expect(names).toContain("Hidden case 1 is name 1, Hidden case 2 is name 2");
    expect(names).toContain("Hidden case 50 is name 50 and 10 more. Only this terminal shows that.");
    expect(explainCaseLabels([])).toEqual([]);
    expect(explainCaseLabels(["Hidden case 2"]).join(" ")).toContain("Hidden case 2 is the second hidden name in alphabetical order. To see each name, check a recording of the same cases in your own terminal.");
  });
});

describe("the recorder", () => {
  it("tags each run with its case ID, unless the run has a case tag", () => {
    const recorder = createTraceRecorder();
    recorder.case("late-order");
    recorder.case("case:gift-card");
    recorder.case("three", { tags: ["case:own"] });
    expect(recorder.toTraces().map(t => t.tags)).toEqual([["case:late-order"], ["case:gift-card"], ["case:own"]]);
  });

  it("uses a run's name only when no other run has it", async () => {
    const traces = record(["a", "b"], { skips: ["a", "b"], tagged: false });
    const error = async () => assertContract(traces, contract).then(() => undefined, (e: HabakiContractError) => e);
    traces[0]!.name = "late-order";
    traces[1]!.name = "gift-card";
    expect((await error())!.caseDetails.map(d => d.caseLabel)).toEqual(["case:late-order", "case:gift-card"]);
    traces[1]!.name = "late-order";
    expect((await error())!.caseDetails.map(d => d.caseLabel)).toEqual(["Case #1", "Case #2"]);
    traces[1]!.name = "jane-doe";
    expect((await error())!.message).not.toContain("jane");
  });
});

describe("every output of the command line", () => {
  let dir: string;
  const good: Case[] = ["late-order", "gift-card", "Jane Doe", "ana@example.com", "customer-88213", "partial refund"];
  const secret = /jane|ana@|88213/i;
  const habaki = (...args: string[]) => new Promise<{ code: number; text: string }>(resolve => {
    execFile(process.execPath, [path.resolve("dist/cli.js"), ...args], { cwd: dir, env: { PATH: process.env.PATH, HOME: dir, NO_COLOR: "1" } },
      (error, stdout, stderr) => resolve({ code: error ? Number(error.code) : 0, text: stdout + stderr }));
  });
  const save = (name: string, cases: Case[], options?: Parameters<typeof record>[1]) => writeFileSync(path.join(dir, name), JSON.stringify(record(cases, options)));
  const read = (name: string) => readFileSync(path.join(dir, name), "utf8");

  beforeAll(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "habaki-case-names-"));
    save("good.json", good);
    save("bad.json", [...good].reverse(), { skips: ["gift-card", "Jane Doe"] });
    save("swapped.json", [...good.slice(1), "empty-cart"]);
    const { code, text } = await habaki("protect", "--file", "good.json", "--out", "review", "--approve");
    expect(code, text).toBe(0);
    expect(text).toContain("3 case names will be hidden");
    expect(text).toContain("--show-case-names");
    expect(text + read("review/contract.json") + read("review/baseline.json")).not.toMatch(secret);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it.each(["text", "json", "github", "markdown", "pr-comment", "prompt"])("names the failing cases in %s", async format => {
    const { code, text } = await habaki("check", "--contract", "review/contract.json", "--file", "bad.json", "--format", format);
    expect(code).toBe(1);
    expect(text).toContain("case:gift-card");
    expect(text).toContain("Hidden case 3");
    expect(text).not.toMatch(secret);
    if (format === "prompt") expect(text).toMatch(/Hidden case 3 \(run \d in the trace file\)/);
    else if (format !== "json") expect(text).toContain('add "showCaseNames": true at the top of contract.json');
  });

  it("names them in the HTML report, against an earlier run and with --dir", async () => {
    const page = await habaki("check", "--contract", "review/contract.json", "--file", "bad.json", "--html", "report.html", "--baseline", "review/baseline.json");
    expect(page.code).toBe(1);
    expect(read("report.html")).toContain("case:gift-card");
    expect(read("report.html")).toContain("Hidden case 3 is the third hidden name in alphabetical order.");
    expect(read("report.html")).not.toMatch(secret);
    const before = await habaki("check", "--contract", "review/contract.json", "--file", "good.json", "--before", "bad.json", "--html", "fixed.html");
    expect(before.code).toBe(0);
    expect(read("fixed.html")).toContain("now pass");
    expect(before.text + read("fixed.html")).not.toMatch(secret);
    for (const format of ["text", "markdown", "github", "json"]) {
      const { code, text } = await habaki("check", "--dir", ".", "--file", "bad.json", "--format", format);
      expect(code, text).toBe(1);
      expect(text).toContain("case:gift-card");
      expect(text).not.toMatch(secret);
    }
  });

  it.each(["text", "json", "markdown", "pr-comment"])("names a missing case with --baseline in %s", async format => {
    const { code, text } = await habaki("check", "--contract", "review/contract.json", "--baseline", "review/baseline.json", "--file", "swapped.json", "--format", format);
    expect(code).toBe(1);
    expect(text).toContain("evaluation_cases_missing");
    expect(text).toContain("case:late-order");
    expect(text).not.toMatch(secret);
  });

  it("names a missing case in habaki diff and habaki rebaseline", async () => {
    const scan = await habaki("scan", "--file", "swapped.json", "--contract", "review/contract.json", "--out", "now.json", "--no-config");
    expect(scan.code, scan.text).toBe(0);
    expect(read("now.json")).not.toMatch(secret);
    const diff = await habaki("diff", "review/baseline.json", "now.json", "--fail-on-regression");
    expect(diff.code).toBe(1);
    expect(diff.text).toContain("Missing cases · case:late-order");
    writeFileSync(path.join(dir, "copy.json"), read("review/baseline.json"));
    const again = await habaki("rebaseline", "--contract", "review/contract.json", "--file", "swapped.json", "--out", "copy.json", "--no-config", "--force");
    expect(again.text).toContain("1 prior baseline case removed: case:late-order");
  });

  it("names the failing cases through the MCP server", async () => {
    const { handleMcpRequest } = await import("../src/mcp/server.js");
    const call = async (args: object) => JSON.stringify(await handleMcpRequest({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "habaki_check", arguments: { contractPath: path.join(dir, "review/contract.json"), source: "file", path: path.join(dir, "bad.json"), ...args } },
    }));
    for (const text of [await call({}), await call({ format: "markdown" })]) expect(text).not.toMatch(secret);
    expect(await call({})).toMatch(/case:gift-card.*Hidden case 3|Hidden case 3.*case:gift-card/s);
  });

  it("shows every name that isn't an address or a long number with --show-case-names", async () => {
    const { code, text } = await habaki("protect", "--file", "good.json", "--out", "open", "--approve", "--show-case-names");
    expect(code, text).toBe(0);
    expect(JSON.parse(read("open/contract.json"))).toMatchObject({ showCaseNames: true });
    expect(text).toContain("1 case name will be hidden");
    for (const format of ["text", "json", "github", "markdown", "pr-comment", "prompt"]) {
      const check = await habaki("check", "--contract", "open/contract.json", "--file", "bad.json", "--format", format);
      expect(check.text).toContain("case:Jane Doe");
      expect(check.text).not.toContain("ana@");
      expect(check.text).not.toContain('add "showCaseNames"');
    }
  });
});
