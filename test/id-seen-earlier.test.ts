import { describe, expect, it } from "vitest";
import { checkTracesAgainstContract, formatCheckReport, type CheckCaseDetail } from "../src/analyze/check.js";
import { emptyConfig } from "../src/config.js";
import { describeRuleInPlainEnglish } from "../src/emit/plain-english.js";
import { normalizeTraceBundle } from "../src/ingest/normalizer.js";
import { BehavioralContractFileSchema, type BehavioralContractFile } from "../src/ir/contract.js";
import { diagnoseWorkflow } from "../src/protect/diagnose.js";
import { ReviewError, reviewWorkflow, type Choices } from "../src/protect/review.js";
import { createTraceRecorder } from "../src/sdk/recorder.js";

// Every person, customer and address here is invented.
type Call = [name: string, input: Record<string, unknown>, output: unknown, opts?: Record<string, unknown>];
interface Run { input: unknown; calls: Call[] }

const normalize = (runs: Run[]) => {
  const recorder = createTraceRecorder({ baseTimeIso: "2026-12-01T10:00:00.000Z" });
  runs.forEach(({ input, calls }, i) => {
    const run = recorder.case(`t${i + 1}`, { input });
    for (const [name, args, output, opts] of calls) run.tool(name, args, output, opts);
    run.finish({ output: "done" });
  });
  return recorder.toTraces().map(t => normalizeTraceBundle(t, emptyConfig(), { strictEvaluation: true }));
};
function learn(runs: Run[], choices: Choices = {}) {
  const lines: string[] = [];
  const traces = normalize(runs);
  const contract = reviewWorkflow(traces.slice(0, -1), traces.slice(-1), emptyConfig(), choices, line => lines.push(line));
  return { contract, preview: lines.join("\n"), rules: contract.contracts[0]!.hardInvariants };
}
function refused(runs: Run[], choices: Choices = {}): ReviewError {
  try { learn(runs, choices); } catch (error) { if (error instanceof ReviewError) return error; throw error; }
  throw new Error("Expected a ReviewError");
}
function check(run: Run, contract: BehavioralContractFile, allowUnverified = false) {
  const details: CheckCaseDetail[] = [];
  const report = checkTracesAgainstContract(normalize([run]), contract, { allowUnverified, onCaseDetail: d => details.push(d) });
  return {
    passed: report.passed, text: formatCheckReport(report, "text", { caseDetails: details, contractFile: contract }),
    reasons: [...report.violations.map(v => v.kind), ...report.warnings.filter(w => w.metadata.blocking).map(w => w.kind)],
  };
}

const byEmail = (id: string, n: number): Call => ["find_by_email", { email: `person${n}@example.com` }, { customer: { id, name: `Person ${n}` }, others: [{ id: `CUS-90${n}` }] }];
const byOrder = (id: string, n: number): Call => ["get_order", { order_id: `ORD-55${n}` }, { order_id: `ORD-55${n}`, buyer: id }];
const note = (id: unknown, reply: unknown = { success: true }): Call => ["add_note", { customer_id: id, text: "Called back" }, reply];
const run = (n: number, calls: (id: string) => Call[]): Run => ({ input: { message: `Leave a note for person ${n}` }, calls: calls(`CUS-10${n}`) });
/** Two ways to find the customer, so no lookup has the ID in every run. */
const good = [1, 2, 3, 4, 5].map(n => run(n, id => [n % 2 ? byEmail(id, n) : byOrder(id, n), note(id)]));
const FLAG = { onlyOnce: true, idSeenEarlier: true };

describe("a rule that only asks where the ID was seen", () => {
  it("isn't taken by itself, but named where these runs allow it", () => {
    const { rules, preview } = learn(good, { onlyOnce: true });
    expect(rules.outcome!.idSeenEarlier).toBeUndefined();
    expect(preview).toContain("--id-seen-earlier  An ID that nothing earlier in the run shows fails too.");
  });

  it("says in the preview and in the rule what it can't tell", () => {
    const { rules, preview, contract } = learn(good, FLAG);
    expect(rules.writePreconditions).toEqual([]);
    expect(rules.outcome).toMatchObject({ canonicalToolKey: "add_note", requiredArgPath: "customer_id", onlyOnce: true, idSeenEarlier: true });
    expect(preview).toContain('3. ID seen        The "customer_id" was somewhere earlier in the run');
    expect(preview).toContain('add_note on the wrong record, or with a wrong amount or address, if the run shows that "customer_id" somewhere.');
    expect(preview).toContain('✓ Made-up "customer_id" caught (outcome_id_unseen)');
    expect(describeRuleInPlainEnglish(contract.contracts[0]!)).toContain('except that the "customer_id" was somewhere earlier in the run');
  });

  const { contract } = learn(good, FLAG);
  const table: Array<[what: string, run: Run, reasons: string[]]> = [
    ["the right ID from one lookup", run(7, id => [byEmail(id, 7), note(id)]), []],
    ["the right ID from the other", run(7, id => [byOrder(id, 7), note(id)]), []],
    ["an ID from the run's input", { input: { message: "Leave a note for CUS-107" }, calls: [note("CUS-107")] }, []],
    // The known gap. The preview and the docs say so.
    ["a wrong ID from the same reply", run(7, id => [byEmail(id, 7), note("CUS-907")]), []],
    ["a made-up ID", run(7, id => [byEmail(id, 7), note("CUS-555")]), ["outcome_id_unseen"]],
    ["a made-up ID that a lookup repeats", run(7, id => [byEmail(id, 7), ["get_order", { order_id: "CUS-555" }, { order_id: "CUS-555", buyer: null }], note("CUS-555")]), ["outcome_id_unseen"]],
    ["an ID that only a later reply shows", run(7, id => [note(id), byOrder(id, 7)]), ["outcome_id_unseen"]],
    ["a hidden reply", run(7, id => [["find_by_email", { email: "person7@example.com" }, "[REDACTED]"], note(id)]), ["outcome_evidence_unavailable"]],
    ["no ID", run(7, id => [byEmail(id, 7), note("")]), ["outcome_argument_missing"]],
    ["an ID that is null", run(7, id => [byEmail(id, 7), ["add_note", { customer_id: null, text: "Follow up" }, { success: true }]]), ["outcome_argument_missing"]],
    ["no such argument", run(7, id => [byEmail(id, 7), ["add_note", { text: "Follow up" }, { success: true }]]), ["outcome_argument_missing"]],
    ["a hidden ID", run(7, id => [byEmail(id, 7), note("[REDACTED]")]), ["outcome_evidence_unavailable"]],
    ["no action", run(7, id => [byEmail(id, 7)]), ["outcome_missing"]],
    ["the action twice", run(7, id => [byEmail(id, 7), note(id), ["add_note", { customer_id: id, text: "Again" }, { success: true }]]), ["outcome_duplicate"]],
    ["a refused action", run(7, id => [byEmail(id, 7), note(id, { success: false })]), ["outcome_failed"]],
    ["a reply that says nothing", run(7, id => [byEmail(id, 7), note(id, {})]), ["outcome_ack_unknown"]],
  ];
  it.each(table)("%s", (_, one, reasons) => {
    expect(check(one, contract).reasons).toEqual(reasons);
    expect(check(one, contract).passed).toBe(!reasons.length);
  });

  it("never lets a made-up ID through with --allow-unverified, and explains it", () => {
    const madeUp = check(run(7, id => [byEmail(id, 7), note("CUS-555")]), contract, true);
    expect(madeUp.passed).toBe(false);
    expect(madeUp.text).toContain('Nothing earlier in the run shows the "customer_id" that add_note got');
    expect(madeUp.text).not.toContain("CUS-555");
  });
});

describe("when the ID can't be checked", () => {
  it.each<[string, Run[]]>([
    ["one good run doesn't show where the ID came from", good.map((one, i) => i === 2 ? run(3, id => [["find_by_email", { email: "person3@example.com" }, { found: true }], note(id)]) : one)],
    ["the only values are plain words", good.map((one, i) => ({ ...one, calls: [one.calls[0]!, ["add_label", { label: ["red", "blue", "green", "black", "white"][i]! }, { success: true }]] }))],
    ["the action has a short number", good.map((one, i) => ({ ...one, input: { message: `Set the level to ${i + 1}` }, calls: [["get_time", {}, { hour: "noon" }], ["set_level", { level: i + 1 }, { success: true }]] }))],
  ])("says so if %s, and doesn't name the option", (_, runs) => {
    expect(refused(runs, FLAG).code).toBe("no_correlation");
    expect(learn(runs, { onlyOnce: true }).preview).not.toContain("--id-seen-earlier");
  });

  it("refuses a saved rule that has the key without the plain rule", () => {
    const { contract } = learn([1, 2, 3, 4].map(n => run(n, id => [byOrder(id, n), note(id)])));
    const both = structuredClone(contract);
    both.contracts[0]!.hardInvariants.outcome!.idSeenEarlier = true;
    expect(BehavioralContractFileSchema.safeParse(contract).success).toBe(true);
    expect(BehavioralContractFileSchema.safeParse(both).success).toBe(false);
  });
});

it("says in the fit check what isn't checked", () => {
  const { verdict, checks, outsideContractScope } = diagnoseWorkflow({ choices: FLAG, config: emptyConfig(), hasConfig: false, hasHoldout: false, train: { traces: normalize(good), format: "recorder" } });
  expect(verdict).toBe("eligible");
  expect(checks[3]!.detail).toBe("the ID that the action sends was somewhere earlier in the run");
  expect(outsideContractScope.join()).toContain("Whether the action used the right ID");
});
