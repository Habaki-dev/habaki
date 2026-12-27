import { describe, expect, it } from "vitest";
import { checkTracesAgainstContract } from "../src/analyze/check.js";
import { echoes } from "../src/analyze/reply.js";
import { emptyConfig } from "../src/config.js";
import { plainCaseHeadline } from "../src/emit/plain-english.js";
import { sanitizeCaseSummary } from "../src/emit/repair.js";
import { ScanPrivacySession } from "../src/analyze/redact.js";
import { describeSuccess, type BehavioralContractFile, type CheckCaseDetail } from "../src/ir/contract.js";
import { ReviewError, reviewWorkflow, type Choices } from "../src/protect/review.js";
import { JUDGED, REPLY_SHAPES, replyTraces, ticket, type ReplyShape } from "./support/reply-shapes.js";

const shape = (worked: ReplyShape["worked"], before?: ReplyShape["before"]): ReplyShape => ({ name: "", worked, before, learns: "alone" });
const learn = (s: ReplyShape, choices: Choices = {}, log: (line: string) => void = () => {}): BehavioralContractFile =>
  reviewWorkflow(replyTraces(s, [1, 2, 3].map(n => [n, s.worked(n)])), replyTraces(s, [[4, s.worked(4)]]), emptyConfig(), choices, log);
const attempt = (s: ReplyShape, choices?: Choices): BehavioralContractFile | ReviewError => {
  try { return learn(s, choices); } catch (error) { if (error instanceof ReviewError) return error; throw error; }
};
const outcomeOf = (file: BehavioralContractFile) => file.contracts[0]!.hardInvariants.outcome!;
const judge = (s: ReplyShape, file: BehavioralContractFile, reply: unknown) => {
  const details: CheckCaseDetail[] = [];
  const report = checkTracesAgainstContract(replyTraces(s, [[JUDGED, reply]]), file, { onCaseDetail: d => details.push(d) });
  return { passed: report.passed, reasons: Object.keys(report.outcomes!.reasons), detail: details[0]!, headline: plainCaseHeadline(details[0]!, "assign_ticket") };
};

describe("what each common reply shape proves", () => {
  it.each(REPLY_SHAPES.map(s => [s.name, s] as const))("%s", (_name, s) => {
    const first = attempt(s);
    const learned = first instanceof ReviewError ? (first.alternatives.length ? "asks" : "refuses") : "alone";
    expect(learned).toBe(s.learns);
    if (first instanceof ReviewError) expect(first.code === "ack_unchanged").toBe(s.unproven === true);
    // Every choice that habaki offers has to be a rule that it accepts, and none may let a failure through.
    const files = first instanceof ReviewError ? first.alternatives.map(choice => learn(s, choice)) : [first];
    if (files.length) expect(describeSuccess(outcomeOf(files[0]!))).toBe(s.rule);
    for (const reply of [s.worked(JUDGED), ...(s.alsoWorked ?? [])]) {
      if (files.length) expect(judge(s, files[0]!, reply), `should pass: ${JSON.stringify(reply)}`).toMatchObject({ passed: true });
    }
    for (const file of files) {
      for (const reply of [...(s.failed ?? []), ...(s.didNothing ?? [])]) {
        expect(judge(s, file, reply), `${describeSuccess(outcomeOf(file))} should fail: ${JSON.stringify(reply)}`).toMatchObject({ passed: false });
      }
      for (const reply of s.missed ?? []) expect(judge(s, file, reply), `habaki sees this now, so move it: ${JSON.stringify(reply)}`).toMatchObject({ passed: true });
    }
  });
});

describe("the message for a reply that isn't a success", () => {
  const flag = shape(() => ({ ok: true }));
  const status = shape(() => ({ status: "created" }));
  const record = shape(n => ({ ticket: { id: ticket(n), status: "open", assignee_id: 55 } }));
  const count = shape(() => ({ rowCount: 1 }));
  const exit = shape(() => ({ exit_code: 0 }));
  it.each<[string, ReplyShape, Choices, unknown, string]>([
    ["another status", status, {}, { status: "pending" }, 'assign_ticket replied with status: "pending", not "created"'],
    ["a failed status", status, {}, { status: "rejected" }, 'assign_ticket failed (status: "rejected")'],
    ["false", flag, {}, { ok: false }, "assign_ticket failed (ok: false)"],
    ["an error beside the flag", flag, {}, { ok: true, error: "customer ada@example.com is locked" }, "Can't tell: got success beside an error"],
    ["a failed status beside the flag", flag, {}, { ok: true, status: "failed" }, "Can't tell: got success beside a failed status"],
    ["no rows beside the flag", flag, {}, { ok: true, rowCount: 0 }, "Can't tell: got success, but nothing changed"],
    ["the old value", record, {}, { ticket: { id: ticket(5), status: "open", assignee_id: 12 } }, "assign_ticket returned another value than the agent sent"],
    ["no value", record, {}, { ticket: { id: ticket(5), status: "open", assignee_id: null } }, "assign_ticket returned null, not the value that the agent sent"],
    ["no rows", count, { successPath: "$.rowCount", successPresent: true }, { rowCount: 0 }, "assign_ticket changed nothing (rowCount: 0)"],
    ["an exit code", exit, { successPath: "$.exit_code", successPresent: true }, { exit_code: 1 }, "assign_ticket failed (exit_code: 1)"],
  ])("%s", (_name, s, choices, reply, headline) => {
    const file = learn(s, choices);
    const got = judge(s, file, reply);
    expect(got.headline).toBe(headline);
    // The same words have to reach the PR comment, which only prints what it knows to be safe.
    expect(sanitizeCaseSummary(got.detail, file, new ScanPrivacySession()).headline).toBe(headline);
    expect(JSON.stringify(got.detail)).not.toContain("ada@");
  });

  it("never says that an unknown status was rejected", () => {
    const { detail } = judge(status, learn(status), { status: "pending" });
    expect(`${detail.detail} ${detail.fix}`).not.toMatch(/reject|failed/i);
  });
});

describe("agents that are right although their reply looks odd", () => {
  it.each<[string, ReplyShape["worked"], string, unknown]>([
    ["restarts a failed job", n => ({ ok: true, status: "failed", job: n }), "failed_status", { ok: true, status: "failed", job: 5 }],
    ["gets an old error back", n => ({ ok: true, error: "out of memory", job: n }), "error", { ok: true, error: "disk full", job: 5 }],
    ["finds nothing to change", n => ({ ok: true, changed: n === 2 }), "no_change", { ok: true, changed: false }],
  ])("%s", (_name, worked, kind, reply) => {
    const s = shape(worked);
    const lines: string[] = [];
    const file = learn(s, {}, line => lines.push(line));
    expect(outcomeOf(file).acceptDespite).toEqual([kind]);
    expect(lines.join("\n")).toMatch(/[Ss]ome of these runs/);
    expect(judge(s, file, reply).passed).toBe(true);
    // Only what the good runs had is accepted.
    if (kind !== "no_change") expect(judge(s, file, { ok: true, rowCount: 0 }).passed).toBe(false);
  });

  it.each([["Rejected", "rejected", true], ["reject", "rejected", true], ["deny", "denied", true], ["decline", "declined", true], ["approve", "rejected", false], ["reject", "failed", false], ["The bank will reject it", "rejected", false]])("sends %s and gets %s back", (decision, status, passes) => {
    const s = { ...shape(() => ({ ok: true })) };
    const file = learn(s);
    const traces = replyTraces(s, [[JUDGED, { ok: true, status }]]);
    traces[0]!.steps[1]!.input = { ...traces[0]!.steps[1]!.input, decision };
    expect(checkTracesAgainstContract(traces, file).passed).toBe(passes);
  });

  it("keeps passing a note that comes back with other spaces, or cut off", () => {
    const s = shape(n => ({ ticket_id: ticket(n), assignee_id: 55 }));
    const file = learn(s);
    const long = "The customer called about the second invoice of this month";
    for (const [sent, shown, passes] of [["two  words\n", "two words", true], [long, `${long.slice(0, 40)}...`, true], [long, "The customer...", false], [long, "Another note about the invoice...", false]] as const) {
      const traces = replyTraces(s, [[JUDGED, { ticket_id: ticket(JUDGED), assignee_id: shown }]]);
      traces[0]!.steps[1]!.input = { ...traces[0]!.steps[1]!.input, assignee_id: sent };
      expect(checkTracesAgainstContract(traces, file).passed, shown).toBe(passes);
    }
  });

  it("says so when the agent left the compared value out", () => {
    const s = shape(n => ({ ticket_id: ticket(n), assignee_id: 55 }));
    const file = learn(s);
    const traces = replyTraces(s, [[JUDGED, { ticket_id: ticket(JUDGED), assignee_id: 60 }]]);
    traces[0]!.steps[1]!.input = { ticket_id: ticket(JUDGED) };
    const details: CheckCaseDetail[] = [];
    expect(checkTracesAgainstContract(traces, file, { onCaseDetail: d => details.push(d) }).passed).toBe(false);
    expect(details[0]!.detail).toBe("The agent didn't send \"assignee_id\", so the reply at $.assignee_id can't be compared with it.");
    expect(sanitizeCaseSummary(details[0]!, file, new ScanPrivacySession()).headline).toBe("Can't tell: got a record, but the agent sent no value to compare");
  });
});

describe("the preview", () => {
  const preview = (s: ReplyShape, choices: Choices = {}) => { const lines: string[] = []; learn(s, choices, line => lines.push(line)); return lines.join("\n"); };
  it("says when a chosen status was there before", () => {
    const s = shape(n => ({ ticket_id: ticket(n), status: "open" }), () => ({ status: "open" }));
    expect(attempt(s)).toMatchObject({ code: "ack_unchanged" });
    expect(preview(s, { successPath: "$.status", successEquals: "open" })).toContain("Whether the action worked isn't checked.");
  });
  it("warns about open when the lookup has no status", () => {
    expect(preview(shape(n => ({ ticket_id: ticket(n), status: "open" })), { successPath: "$.status", successEquals: "open" })).toContain('A record can be "open" before the action too.');
  });
  it("says what a returned record and a count prove", () => {
    expect(preview(shape(n => ({ ticket: { id: ticket(n), assignee_id: 55 } })))).toContain("The record that comes back has to show the \"assignee_id\" that was sent.");
    expect(preview(shape(() => ({ rowCount: 1 })), { successPath: "$.rowCount", successPresent: true })).toContain("0 fails, because then nothing changed.");
  });
  it("says that a tool only took the request", () => {
    expect(preview(shape(() => ({ status: "queued" })))).toContain('"queued" says that the tool took the request.');
  });
  it("says when a good run changed nothing", () => {
    const zero = shape(n => ({ rowCount: n === 2 ? 0 : 1 }));
    for (const choices of [{}, { successPath: "$.rowCount", successPresent: true }]) expect((attempt(zero, choices) as ReviewError).message).toContain("it is 0 in one or more of these runs");
  });
  it("adds nothing for a plain flag", () => {
    expect(preview(shape(() => ({ ok: true })))).not.toMatch(/Not proof|Some of these runs|has to show/);
  });
});

it("compares what was sent with what came back", () => {
  for (const [shown, sent] of [[55, "55"], ["45.50", 45.5], ["High", "high "], [["a", "b"], "b"], [[{ name: "bug" }], ["bug"]], [["a", "b"], ["b", "a"]]]) expect(echoes(shown, sent), JSON.stringify([shown, sent])).toBe(true);
  for (const [shown, sent] of [[null, null], ["0123", 123], ["", ""], [[], []], [["a"], ["a", "b"]], [{ a: 1 }, 1], ["55a", 55], ["[REDACTED_EMAIL]", "[REDACTED_EMAIL]"]]) {
    if (shown === "") continue;
    expect(echoes(shown, sent), JSON.stringify([shown, sent])).toBe(false);
  }
});
