import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkTracesAgainstContract } from "../src/analyze/check.js";
import { runCli } from "../src/cli.js";
import { emptyConfig } from "../src/config.js";
import { readContractFile } from "../src/emit/contract.js";
import { loadTracesFromFile } from "../src/ingest/file.js";
import { OutcomeRuleSchema } from "../src/ir/contract.js";
import { runGuidedReview, type WizardIo } from "../src/protect/wizard.js";

let dir: string;
let stdout: string[];
let stderr: string[];
const file = (name: string) => path.join(dir, name);
const save = (name: string, data: unknown) =>
  writeFileSync(file(name), typeof data === "string" ? data : JSON.stringify(data, null, 2));

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "habaki-wow-"));
  stdout = [];
  stderr = [];
  vi.spyOn(console, "log").mockImplementation(line => { stdout.push(String(line)); });
  vi.spyOn(console, "error").mockImplementation(line => { stderr.push(String(line)); });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function iso(sec: number, ms = 0): string {
  return new Date(Date.UTC(2026, 11, 1, 10, 0, sec, ms)).toISOString();
}

function stripeTrace(n: number, opts: {
  charge?: string;
  lookupCharge?: string;
  refundCharge?: string;
  skipLookup?: boolean;
  lookupError?: boolean;
  status?: unknown;
  amount?: number;
} = {}) {
  const charge = opts.charge ?? `ch_synth_${n}`;
  const amount = opts.amount ?? (1000 + n * 250);
  const obs: any[] = [];
  if (!opts.skipLookup) {
    obs.push({
      id: `read_${n}`, type: "TOOL", name: "stripe_retrieve_charge",
      input: { charge },
      output: { id: opts.lookupCharge ?? charge, amount, paid: true },
      level: opts.lookupError ? "ERROR" : "DEFAULT",
      startTime: iso(n * 10, 100), endTime: iso(n * 10, 400),
    });
  }
  obs.push({
    id: `write_${n}`, type: "TOOL", name: "stripe_create_refund",
    input: { charge: opts.refundCharge ?? charge, amount },
    output: { id: `re_synth_${n}`, charge: opts.refundCharge ?? charge, amount, status: opts.status ?? "succeeded" },
    startTime: iso(n * 10, 600), endTime: iso(n * 10, 900),
  });
  return {
    traceId: `stripe-trace-${n}`,
    tags: [`case:t${n}`, "refund"],
    input: { type: "charge.dispute.created", data: { object: { charge, amount } } },
    observations: obs,
  };
}

function listSearchTrace(n: number, opts: { index?: number; writeId?: string; emptyList?: boolean } = {}) {
  const id = `cnt_${n}00`;
  const idx = opts.index ?? 0;
  const items = opts.emptyList
    ? []
    : idx === 0
      ? [{ contact_id: id, plan: "pro" }, { contact_id: "cnt_other_a", plan: "free" }]
      : [{ contact_id: "cnt_other_a", plan: "free" }, { contact_id: "cnt_other_b", plan: "free" }, { contact_id: id, plan: "pro" }];
  return {
    traceId: `list-trace-${n}`,
    tags: [`case:t${n}`],
    input: { email: `person${n}@example.com` },
    observations: [
      {
        id: `s_${n}`, type: "TOOL", name: "crm_search_contacts",
        input: { query: `person${n}` },
        output: { contacts: items },
        startTime: iso(n * 10, 100), endTime: iso(n * 10, 350),
      },
      {
        id: `e_${n}`, type: "TOOL", name: "crm_enroll_contact",
        input: { contact_id: opts.writeId ?? id, sequence: "onboarding" },
        output: { status: "created", enrollment_id: `enr_${n}` },
        startTime: iso(n * 10, 500), endTime: iso(n * 10, 800),
      },
    ],
  };
}

function routingTrace(n: number, opts: {
  draft?: boolean;
  mutatedDraft?: boolean;
  overlapMs?: number;
  staleId?: string;
  skipWrite?: boolean;
  timeout?: boolean;
} = {}) {
  const id = `TK-${1000 + n}`;
  const isDraft = Boolean(opts.draft);
  const obs: any[] = [];
  if (!isDraft || opts.mutatedDraft) {
    obs.push({
      id: `l_${n}`, type: "TOOL", name: "tickets_lookup",
      input: { ref: `REF-${n}` },
      output: { ticket: { id } },
      startTime: iso(n * 10, 100),
      endTime: iso(n * 10, opts.overlapMs ? 500 + opts.overlapMs : 300),
    });
    if (!opts.skipWrite) {
      obs.push({
        id: `r_${n}`, type: "TOOL", name: "tickets_route",
        input: { ticket_id: opts.staleId ?? id, queue: "billing" },
        output: opts.timeout ? null : { receipt: { acknowledged: true } },
        level: opts.timeout ? "ERROR" : "DEFAULT",
        statusMessage: opts.timeout ? "HTTP 504 Gateway Timeout" : undefined,
        startTime: iso(n * 10, 500),
        endTime: iso(n * 10, 800),
      });
    }
  }
  return {
    traceId: `secret-trace-id-${n}`,
    tags: [`case:t${n}`, isDraft ? "draft" : "route-required"],
    input: { prompt: `PRIVATE-USER-PROMPT-${n}@secret.example`, ref: `REF-${n}` },
    observations: obs,
  };
}

describe("real-world acknowledgements, root_input_and_read, and list membership", () => {
  it("approves Stripe webhook root_input_and_read + status ack and catches skipped lookup, wrong charge, and failed status", async () => {
    save("stripe-all.json", [1, 2, 3, 4].map(n => stripeTrace(n)));
    // Single-file auto-holdout: no --holdout needed!
    expect(await runCli([
      "protect", "--check-lookup", "--file", file("stripe-all.json"), "--out", file("stripe-review"), "--approve",
    ])).toBe(0);
    expect(stdout.join("\n")).toContain("auto-holdout from --file");

    const contract = await readContractFile(file("stripe-review/contract.json"));
    const rule = contract.contracts[0]!;
    expect(rule.hardInvariants.outcome).toMatchObject({
      canonicalToolKey: "stripe_create_refund",
      requiredArgPath: "charge",
      successPath: "$.status",
      successEquals: "succeeded",
    });
    const precond = rule.hardInvariants.writePreconditions.find(p => p.writeTool === "stripe_create_refund");
    expect(precond).toMatchObject({
      requiredReadTool: "stripe_retrieve_charge",
      correlatedArgPath: "charge",
      correlatedSourcePath: "$.id",
      correlatedRootInputPath: "$.data.object.charge",
    });

    // Verify all failure modes on candidate exports:
    const checkOne = async (trace: any) => {
      save("cand.json", [trace]);
      const loaded = await loadTracesFromFile(file("cand.json"), emptyConfig(), { strictEvaluation: true });
      return checkTracesAgainstContract(loaded.traces, contract);
    };
    expect((await checkOne(stripeTrace(5))).passed).toBe(true);
    expect((await checkOne(stripeTrace(6, { skipLookup: true }))).outcomes?.reasons).toEqual({ write_precondition_missing: 1 });
    expect((await checkOne(stripeTrace(7, { lookupError: true }))).outcomes?.reasons).toEqual({ write_precondition_errored: 1 });
    expect((await checkOne(stripeTrace(8, { refundCharge: "ch_stale" }))).outcomes?.reasons).toEqual({ write_precondition_uncorrelated: 1 });
    // Even if lookup and refund match EACH OTHER, mismatching the webhook rootInput charge ID is caught!
    expect((await checkOne(stripeTrace(9, { charge: "ch_webhook", lookupCharge: "ch_other", refundCharge: "ch_other" }))).outcomes?.reasons)
      .toEqual({ write_precondition_uncorrelated: 1 });
    // Failed status string -> outcome_failed; non-string status -> outcome_ack_unknown
    expect((await checkOne(stripeTrace(10, { status: "failed" }))).outcomes?.reasons).toEqual({ outcome_failed: 1 });
    expect((await checkOne(stripeTrace(11, { status: 200 }))).outcomes?.reasons).toEqual({ outcome_ack_unknown: 1 });
  });

  it("supports list-membership correlation ([*]) regardless of matched array index and rejects hallucinated IDs", async () => {
    save("list-all.json", [1, 2, 3, 4].map(n => listSearchTrace(n, { index: 0 })));
    expect(await runCli([
      "protect", "--check-lookup", "--file", file("list-all.json"), "--out", file("list-review"), "--approve",
    ])).toBe(0);
    const contract = await readContractFile(file("list-review/contract.json"));
    expect(contract.contracts[0]!.hardInvariants.writePreconditions[0]).toMatchObject({
      writeTool: "crm_enroll_contact",
      requiredReadTool: "crm_search_contacts",
      correlatedArgPath: "contact_id",
      correlatedSourcePath: "$.contacts[*].contact_id",
    });

    const evalTrace = async (t: any) => {
      save("list-cand.json", [t]);
      const loaded = await loadTracesFromFile(file("list-cand.json"), emptyConfig(), { strictEvaluation: true });
      return checkTracesAgainstContract(loaded.traces, contract);
    };
    // Index 2 (different from training's index 0) passes cleanly!
    expect((await evalTrace(listSearchTrace(5, { index: 2 }))).passed).toBe(true);
    // Hallucinated / stale ID not in returned list fails!
    expect((await evalTrace(listSearchTrace(6, { index: 2, writeId: "cnt_hallucinated" }))).outcomes?.reasons)
      .toEqual({ write_precondition_uncorrelated: 1 });
    // Empty search results fail!
    expect((await evalTrace(listSearchTrace(7, { emptyList: true }))).outcomes?.reasons)
      .toEqual({ write_precondition_uncorrelated: 1 });
  });

  it("supports opt-in --success-present for receipt fields and rejects text, empty/null and boolean-typo strings", async () => {
    // Rejects boolean-coercion string tokens in schema
    for (const bad of ["true", "false", "TRUE", "yes", "no"]) {
      expect(OutcomeRuleSchema.safeParse({
        canonicalToolKey: "post", requiredArgPath: "id", successPath: "$.status", successEquals: bad,
      }).success).toBe(false);
    }

    const receiptTrace = (n: number, out: any) => ({
      traceId: `zd-${n}`,
      tags: [`case:t${n}`],
      input: { question: `Help ${n}` },
      observations: [
        { id: `a${n}`, type: "TOOL", name: "zd_lookup", input: { q: n }, output: { ticket_id: 900 + n },
          startTime: iso(n * 10, 100), endTime: iso(n * 10, 300) },
        { id: `b${n}`, type: "TOOL", name: "zd_reply", input: { ticket_id: 900 + n }, output: out,
          startTime: iso(n * 10, 500), endTime: iso(n * 10, 700) },
      ],
    });
    save("zd.json", [1, 2, 3, 4].map(n => receiptTrace(n, { output: `cmt_${n}7` })));
    expect(await runCli([
      "protect", "--check-lookup", "--file", file("zd.json"), "--out", file("zd-review"), "--success-present", "$.output", "--approve",
    ])).toBe(0);
    const contract = await readContractFile(file("zd-review/contract.json"));
    expect(contract.contracts[0]!.hardInvariants.outcome).toMatchObject({
      successPath: "$.output",
      successPresent: true,
    });

    const evalOut = async (out: any) => {
      save("zd-cand.json", [receiptTrace(9, out)]);
      const loaded = await loadTracesFromFile(file("zd-cand.json"), emptyConfig(), { strictEvaluation: true });
      return checkTracesAgainstContract(loaded.traces, contract);
    };
    expect((await evalOut({ output: "cmt_91" })).passed).toBe(true);
    // Any sentence is present, and so is an error message. Neither proves that the comment was added.
    for (const text of ["Reply posted", "Error: ticket is locked", "FAILED"]) {
      expect((await evalOut({ output: text })).outcomes?.reasons).toEqual({ outcome_ack_unknown: 1 });
    }
    expect((await evalOut({ output: "   " })).outcomes?.reasons).toEqual({ outcome_failed: 1 });
    expect((await evalOut({ output: false })).outcomes?.reasons).toEqual({ outcome_failed: 1 });
    expect((await evalOut({ output: null })).outcomes?.reasons).toEqual({ outcome_ack_unknown: 1 });
    expect((await evalOut({})).outcomes?.reasons).toEqual({ outcome_ack_unknown: 1 });
  });
});

describe("forbidden-write protection (--forbid-tag / --forbid-excluded)", () => {
  it("catches accidental writes on excluded drafts without inflating eligible completion counts", async () => {
    save("suite.json", [
      routingTrace(1), routingTrace(2), routingTrace(3), routingTrace(4),
      routingTrace(5, { draft: true }), routingTrace(6, { draft: true }),
    ]);
    expect(await runCli([
      "protect", "--check-lookup", "--file", file("suite.json"), "--out", file("route-review"),
      "--selector-tag", "route-required", "--forbid-tag", "draft", "--approve",
    ])).toBe(0);

    const contract = await readContractFile(file("route-review/contract.json"));
    expect(contract.contracts[0]!.hardInvariants.outcome?.forbidTagsAny).toEqual(["draft"]);

    // Clean candidate: 2 eligible pass + 1 clean draft -> PASS, eligible stays 2 (not 3!)
    save("clean-cand.json", [routingTrace(10), routingTrace(11), routingTrace(12, { draft: true })]);
    stdout.length = 0;
    expect(await runCli([
      "check", "--offline", "--no-config", "--contract", file("route-review/contract.json"),
      "--file", file("clean-cand.json"), "--format", "json",
    ])).toBe(0);
    const cleanJson = JSON.parse(stdout.at(-1)!);
    expect(cleanJson.outcomes).toMatchObject({
      eligible: 2, succeeded: 2, failed: 0, unverified: 0,
      forbidden: { checked: 1, violated: 0 },
    });

    // Broken candidate: draft accidentally calls tickets_route -> FAIL with outcome_forbidden!
    save("mutated-draft.json", [
      routingTrace(10), routingTrace(11),
      routingTrace(12, { draft: true, mutatedDraft: true }),
    ]);
    stdout.length = 0;
    expect(await runCli([
      "check", "--offline", "--no-config", "--contract", file("route-review/contract.json"),
      "--file", file("mutated-draft.json"), "--format", "markdown",
    ])).toBe(1);
    expect(stdout.at(-1)).toContain("outcome_forbidden");
    expect(stdout.at(-1)).toContain("0/1 forbidden branches clean");
  });
});

describe("interactive TTY guided protect wizard", () => {
  it("guides single-file export with drafts through selector-tag, auto-resplit, and forbid-tag", async () => {
    save("mixed.json", [
      routingTrace(1), routingTrace(2), routingTrace(3), routingTrace(4),
      routingTrace(5, { draft: true }), routingTrace(6, { draft: true }),
    ]);
    const loaded = (await loadTracesFromFile(file("mixed.json"), emptyConfig(), { strictEvaluation: true })).traces;
    const answers = ["1"]; // 1: route-required must act, draft must never act
    const printed: string[] = [];
    const prompts: string[] = [];
    const io: WizardIo = {
      async ask(q) { prompts.push(q); return answers.shift() ?? ""; },
      print(line) { printed.push(line); },
    };
    const res = await runGuidedReview({
      allSingleFile: loaded,
      train: loaded.slice(0, 5),
      held: loaded.slice(5),
      config: emptyConfig(),
      initialChoices: { successEquals: true },
      io,
    });
    expect(res).not.toBeNull();
    expect(res!.usedWizard).toBe(true);
    expect(res!.choices.selectorTags).toEqual(["route-required"]);
    expect(res!.choices.forbidTags).toEqual(["draft"]);
    expect(res!.contract.contracts[0]!.hardInvariants.outcome?.forbidTagsAny).toEqual(["draft"]);
    expect(printed.join("\n")).toContain("--selector-tag route-required --forbid-tag draft");
    expect(prompts).toHaveLength(1);
  });

  it("guides a plain-text reply through --success-text confirmation and respects cancel", async () => {
    const traces = [1, 2, 3, 4].map(n => ({
      traceId: `z-${n}`, tags: [`case:t${n}`], input: { q: `q${n}` },
      observations: [
        { id: `a${n}`, type: "TOOL", name: "zd_get", input: { q: n }, output: { tid: `T${n}` },
          startTime: iso(n * 10, 100), endTime: iso(n * 10, 300) },
        { id: `b${n}`, type: "TOOL", name: "zd_comment", input: { tid: `T${n}` }, output: { output: `Posted ${n}` },
          startTime: iso(n * 10, 500), endTime: iso(n * 10, 700) },
      ],
    }));
    save("zd-wiz.json", traces);
    const loaded = (await loadTracesFromFile(file("zd-wiz.json"), emptyConfig(), { strictEvaluation: true })).traces;
    const ok = await runGuidedReview({
      train: loaded.slice(0, 3),
      held: loaded.slice(3),
      config: emptyConfig(),
      initialChoices: { successEquals: true },
      io: { async ask() { return "1"; }, print() {} },
    });
    expect(ok?.contract.contracts[0]!.hardInvariants.outcome).toMatchObject({
      successPath: "$.output", successText: "Posted #",
    });

    // Enter must not accept a reply that nobody read.
    const entered = await runGuidedReview({
      train: loaded.slice(0, 3), held: loaded.slice(3), config: emptyConfig(), initialChoices: {},
      io: { async ask() { return ""; }, print() {} },
    });
    expect(entered).toBeNull();

    const cancelled = await runGuidedReview({
      train: loaded.slice(0, 3),
      held: loaded.slice(3),
      config: emptyConfig(),
      initialChoices: { successEquals: true },
      io: { async ask() { return "2"; }, print() {} },
    });
    expect(cancelled).toBeNull();
  });
});

describe("visual local HTML debugger for check and protect", () => {
  it("renders case timelines, 1ms timing overlap callout, forbidden violations, --before repair verification, 0600 perms, and zero PII leaks", async () => {
    save("base.json", [
      routingTrace(1), routingTrace(2), routingTrace(3), routingTrace(4),
      routingTrace(5, { draft: true }), routingTrace(6, { draft: true }),
    ]);
    const previewHtml = file("protect-preview.html");
    expect(await runCli([
      "protect", "--check-lookup", "--file", file("base.json"), "--out", file("rev"),
      "--selector-tag", "route-required", "--forbid-tag", "draft",
      "--html", previewHtml, "--approve",
    ])).toBe(0);
    expect(statSync(previewHtml).mode & 0o777).toBe(0o600);
    const previewBody = readFileSync(previewHtml, "utf8");
    expect(previewBody).toContain("Protect Review Preview");
    expect(previewBody).toContain("tickets_lookup");
    expect(previewBody).toContain("tickets_route");
    expect(previewBody).not.toMatch(/PRIVATE-USER-PROMPT|secret\.example|secret-trace-id/);

    // Failing candidate with: 1 clean, 1 race overlap (+1 ms), 1 missing write, 1 timeout, 1 mutated draft!
    save("broken-cand.json", [
      routingTrace(10),
      routingTrace(11, { overlapMs: 1 }),
      routingTrace(12, { skipWrite: true }),
      routingTrace(13, { timeout: true }),
      routingTrace(14, { draft: true, mutatedDraft: true }),
    ]);
    const failHtml = file("check-fail.html");
    expect(await runCli([
      "check", "--offline", "--no-config",
      "--contract", file("rev/contract.json"),
      "--file", file("broken-cand.json"),
      "--html", failHtml,
    ])).toBe(1);
    expect(statSync(failHtml).mode & 0o777).toBe(0o600);
    const html = readFileSync(failHtml, "utf8");
    expect(html).toContain("Content-Security-Policy");
    expect(html).not.toMatch(/<(?:script|link|img)[^>]+https?:\/\//i);
    expect(html).toContain("1/4");
    expect(html).toContain("case:t11");
    expect(html).toContain("+1 ms overlap");
    expect(html).toContain("race overlap");
    expect(html).toContain("Required write never dispatched");
    expect(html).toContain("outcome_timeout");
    expect(html).toContain("outcome_forbidden");
    expect(html).toContain("Forbidden branches: 0/1 clean");
    // Zero raw trace IDs, prompts, or secrets leaked!
    expect(html).not.toMatch(/PRIVATE-USER-PROMPT|secret\.example|secret-trace-id|TK-10/);

    // Refuses to overwrite an existing HTML file
    expect(await runCli([
      "check", "--offline", "--no-config",
      "--contract", file("rev/contract.json"),
      "--file", file("broken-cand.json"),
      "--html", failHtml,
    ])).toBe(1);

    // Repaired export with --before renders repair verification banner!
    save("fixed-cand.json", [
      routingTrace(10),
      routingTrace(11),
      routingTrace(12),
      routingTrace(13),
      routingTrace(14, { draft: true }),
    ]);
    const repairedHtml = file("check-fixed.html");
    expect(await runCli([
      "check", "--offline", "--no-config",
      "--contract", file("rev/contract.json"),
      "--file", file("fixed-cand.json"),
      "--before", file("broken-cand.json"),
      "--html", repairedHtml,
    ])).toBe(0);
    const fixedBody = readFileSync(repairedHtml, "utf8");
    expect(fixedBody).toContain("4/4");
    expect(fixedBody).toContain("Forbidden branches: 1/1 clean");
    expect(fixedBody).not.toMatch(/PRIVATE-USER-PROMPT|secret\.example|secret-trace-id/);
  });
});

describe("adversarial UX, soundness, and privacy overhaul", () => {
  it("marks unexpected-tool runs as FAIL everywhere (never PASS) and flags the offending step", async () => {
    save("base.json", [routingTrace(1), routingTrace(2), routingTrace(3), routingTrace(4)]);
    expect(await runCli([
      "protect", "--check-lookup", "--file", file("base.json"), "--out", file("rev"),
      "--all-traces", "--approve",
    ])).toBe(0);

    const mutated = routingTrace(6);
    mutated.observations.push({
      id: "obs-del",
      traceId: mutated.id,
      parentObservationId: null,
      type: "TOOL",
      name: "tickets_delete",
      startTime: "2026-04-01T10:00:00.300Z",
      endTime: "2026-04-01T10:00:00.380Z",
      input: { ticket_id: "TK-1006" },
      output: { deleted: true },
    });
    save("unapproved.json", [mutated, routingTrace(7)]);
    const outHtml = file("unapproved.html");
    stdout.length = 0;
    expect(await runCli([
      "check", "--offline", "--no-config",
      "--contract", file("rev/contract.json"),
      "--file", file("unapproved.json"),
      "--html", outHtml,
    ])).toBe(1);

    const cliOut = stdout.join("\n");
    expect(cliOut).toContain("1 of 2 runs had issues: 1 failed.");
    expect(cliOut).toContain("case:t6");
    expect(cliOut).toContain("Called unexpected tool tickets_delete");
    expect(cliOut).toContain("1 passed (case:t7)");

    const html = readFileSync(outHtml, "utf8");
    expect(html).toContain("1/2 passed");
    expect(html).toContain("1 failed");
    expect(html).toContain("Called unexpected tool tickets_delete");
    expect(html).toContain("UNEXPECTED: tickets_delete");
    expect(html).not.toContain("2/2 passed");
  });

  it("shows ephemeral A/B ID clues and context-aware zero-tool advice without leaking raw IDs", async () => {
    save("base.json", [routingTrace(1), routingTrace(2), routingTrace(3), routingTrace(4)]);
    expect(await runCli([
      "protect", "--check-lookup", "--file", file("base.json"), "--out", file("rev"),
      "--all-traces", "--approve",
    ])).toBe(0);

    const goodT6 = routingTrace(6);
    const wrongT9 = routingTrace(9);
    // Reuse case:t6's ticket ID on case:t9's write (cross-run shared state bug).
    wrongT9.observations[1]!.input = { ticket_id: "TK-1006", queue: "billing" };
    const zeroToolsT15 = {
      id: "secret-trace-id-15",
      name: "ticket-routing",
      tags: ["route-required", "case:t15"],
      input: { prompt: "PRIVATE-USER-PROMPT 15", ticket_ref: "APP-15" },
      output: { status: "done" },
      observations: [],
    };
    save("bugs.json", [goodT6, wrongT9, zeroToolsT15]);

    const bugsHtml = file("bugs.html");
    stdout.length = 0;
    expect(await runCli([
      "check", "--offline", "--no-config",
      "--contract", file("rev/contract.json"),
      "--file", file("bugs.json"),
      "--html", bugsHtml,
    ])).toBe(1);

    const cliOut = stdout.join("\n");
    expect(cliOut).toContain("case:t9");
    expect(cliOut).toContain("ID A");
    expect(cliOut).toContain("ID B");
    expect(cliOut).toContain("matches case:t6's lookup");
    expect(cliOut).toContain("Nothing errored, so this looked like a success.");
    expect(cliOut).toContain("case:t15");
    expect(cliOut).toContain("Made 0 tool calls");
    expect(cliOut).toContain("without starting the workflow");
    expect(cliOut).not.toContain("early return");
    expect(cliOut).not.toMatch(/TK-1006|TK-1009|PRIVATE-USER-PROMPT/);

    const html = readFileSync(bugsHtml, "utf8");
    expect(html).toContain("ID A");
    expect(html).toContain("ID B");
    expect(html).toContain("matches case:t6&#39;s lookup");
    expect(html).toContain("Copy fix prompt");
    expect(html).not.toContain("Unavailable");
    expect(html).not.toMatch(/TK-1006|TK-1009|PRIVATE-USER-PROMPT|secret-trace-id/);
  });

  it("reports --before repair verification and mismatches in default terminal mode", async () => {
    save("base.json", [routingTrace(1), routingTrace(2), routingTrace(3), routingTrace(4)]);
    expect(await runCli([
      "protect", "--check-lookup", "--file", file("base.json"), "--out", file("rev"),
      "--all-traces", "--approve",
    ])).toBe(0);

    save("before.json", [routingTrace(6), routingTrace(8, { skipWrite: true })]);
    save("repaired.json", [routingTrace(6), routingTrace(8)]);
    save("different.json", [routingTrace(6), routingTrace(99)]);

    stdout.length = 0;
    expect(await runCli([
      "check", "--offline", "--no-config",
      "--contract", file("rev/contract.json"),
      "--before", file("before.json"),
      "--file", file("repaired.json"),
    ])).toBe(0);
    const fixedCli = stdout.join("\n");
    expect(fixedCli).toContain("FIXED");
    expect(fixedCli).toContain("case:t8 now passes. Nothing else broke.");
    expect(fixedCli).toContain("1/2 → 2/2");

    stdout.length = 0;
    expect(await runCli([
      "check", "--offline", "--no-config",
      "--contract", file("rev/contract.json"),
      "--before", file("before.json"),
      "--file", file("different.json"),
    ])).toBe(0);
    expect(stdout.join("\n")).toContain("Before → After comparison unavailable");
  });

  it("flags forbidden_write_executed in habaki diff --fail-on-regression", async () => {
    save("base.json", [
      routingTrace(1), routingTrace(2), routingTrace(3), routingTrace(4),
      routingTrace(5, { draft: true }), routingTrace(6, { draft: true }),
    ]);
    expect(await runCli([
      "protect", "--check-lookup", "--file", file("base.json"), "--out", file("rev"),
      "--selector-tag", "route-required", "--forbid-tag", "draft", "--approve",
    ])).toBe(0);

    save("cand-bad-draft.json", [
      routingTrace(1), routingTrace(2), routingTrace(3), routingTrace(4),
      routingTrace(5, { draft: true, mutatedDraft: true }),
      routingTrace(6, { draft: true }),
    ]);
    expect(await runCli([
      "scan", "--offline", "--no-config",
      "--contract", file("rev/contract.json"),
      "--file", file("cand-bad-draft.json"),
      "--out", file("cand-report.json"),
    ])).toBe(0);
    const candReport = JSON.parse(readFileSync(file("cand-report.json"), "utf8"));
    expect(candReport.summary.efficiency).toMatchObject({ forbiddenChecked: 2, forbiddenViolated: 1 });

    stdout.length = 0;
    expect(await runCli([
      "diff", file("rev/baseline.json"), file("cand-report.json"),
      "--fail-on-regression",
    ])).toBe(1);
    expect(stdout.join("\n")).toContain("forbidden_write_executed");
  });

  it("proves 3 synthetic bug classes in protect and summarizes loaded runs before wizard prompts", async () => {
    save("base.json", [routingTrace(1), routingTrace(2), routingTrace(3), routingTrace(4)]);
    stdout.length = 0;
    expect(await runCli([
      "protect", "--check-lookup", "--file", file("base.json"), "--out", file("rev"),
      "--all-traces", "--approve",
    ])).toBe(0);
    const protectOut = stdout.join("\n");
    expect(protectOut).toContain("Synthetic omission caught (outcome_missing)");
    expect(protectOut).toContain("Wrong \"ticket_id\" from another run caught (write_precondition_uncorrelated)");
    expect(protectOut).toContain("Duplicate tickets_route call caught (outcome_duplicate)");

    const raw = [
      routingTrace(1), routingTrace(2), routingTrace(3),
      { id: "t-zero", name: "ticket-routing", tags: ["draft", "case:t5"], input: {}, output: {}, observations: [] },
      routingTrace(4),
    ];
    save("wiz-summary.json", raw);
    const loaded = (await loadTracesFromFile(file("wiz-summary.json"), emptyConfig(), { strictEvaluation: true })).traces;
    const printed: string[] = [];
    const answers = ["1", "2"];
    await runGuidedReview({
      allSingleFile: loaded,
      train: loaded.slice(0, 4),
      held: loaded.slice(4),
      config: emptyConfig(),
      initialChoices: { successEquals: true },
      io: {
        async ask(prompt) {
          printed.push(`ASK:${prompt}`);
          return answers.shift() ?? "";
        },
        print(line) { printed.push(line); },
      },
    });
    const summaryIdx = printed.findIndex(l => l.includes("Read 5 runs"));
    const firstAskIdx = printed.findIndex(l => l.startsWith("ASK:"));
    expect(summaryIdx).toBeGreaterThanOrEqual(0);
    expect(firstAskIdx).toBeGreaterThan(summaryIdx);
    expect(printed[summaryIdx]).toContain("case:t5");
  });

  it("sanitizes raw URLs or paths in hand-edited v1 contracts when rendering check HTML", async () => {
    save("base.json", [routingTrace(1), routingTrace(2), routingTrace(3), routingTrace(4)]);
    expect(await runCli([
      "protect", "--check-lookup", "--file", file("base.json"), "--out", file("rev"),
      "--all-traces", "--approve",
    ])).toBe(0);
    const contract = JSON.parse(readFileSync(file("rev/contract.json"), "utf8"));
    contract.schemaVersion = 1;
    delete contract.contracts[0].selector;
    delete contract.contracts[0].hardInvariants.outcome;
    contract.contracts[0].canonicalSkeleton.push("https://secret-internal.corp/api/delete");
    writeFileSync(file("rev/hand-edited.json"), JSON.stringify(contract, null, 2));

    const outHtml = file("sanitized.html");
    expect(await runCli([
      "check", "--offline", "--no-config",
      "--contract", file("rev/hand-edited.json"),
      "--file", file("base.json"),
      "--html", outHtml,
    ])).toBe(0);
    const html = readFileSync(outHtml, "utf8");
    expect(html).not.toContain("secret-internal.corp");
  });
});
