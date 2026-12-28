import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { emptyConfig } from "../src/config.js";
import { normalizeTraceBundle } from "../src/ingest/normalizer.js";
import { detectExportFormat } from "../src/protect/diagnose.js";
import { runGuidedReview } from "../src/protect/wizard.js";

const HARNESS = "examples/evaluation/fit-harness.mjs";
const REPORT = "docs/fit-test-report.md";
const SENTINEL = /zqx/i;
let dir: string;
let stdout: string[];
let stderr: string[];
const file = (name: string) => path.join(dir, name);

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "habaki-zqxpath-"));
  stdout = [];
  stderr = [];
  vi.spyOn(console, "log").mockImplementation(line => { stdout.push(String(line)); });
  vi.spyOn(console, "error").mockImplementation(line => { stderr.push(String(line)); });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

type Trace = ReturnType<typeof trace>;
function trace(n: number, change: (t: any, n: number) => void = () => {}) {
  const t = {
    traceId: `zqxtrace-${n}`, name: "zqxname", input: { title: `zqxprompt ${n}` }, tags: ["zqxtag", `case:t${n}`],
    observations: [
      { id: `zqxa${n}`, type: "TOOL", name: "zqxlookup", input: { title: `zqxprompt ${n}` }, output: { zqxsource: `zqxid-${n}` },
        startTime: "2026-12-01T10:00:00Z", endTime: "2026-12-01T10:00:00.500Z" },
      { id: `zqxb${n}`, type: "TOOL", name: "zqxwrite", input: { zqxarg: `zqxid-${n}` }, output: { ok: true } as any,
        startTime: "2026-12-01T10:00:02Z", endTime: "2026-12-01T10:00:02.500Z" },
    ],
  };
  change(t, n);
  return t;
}
const cases = (ns: number[], change?: (t: any, n: number) => void) => ns.map(n => trace(n, change));
const draft = (n: number) => trace(n, t => { t.observations = []; t.tags = ["zqxdraft"]; });
const save = (name: string, data: unknown) => writeFileSync(file(name), typeof data === "string" ? data : JSON.stringify(data));

/** Run both formats, and check that neither leaks a sentinel nor changes the directory. */
async function diagnose(train: Trace[] | string, held?: Trace[] | string, ...flags: string[]) {
  save("zqxtrain.json", train);
  if (held) save("zqxheld.json", held);
  const args = ["protect", "--check-lookup", "--file", file("zqxtrain.json"), ...(held ? ["--holdout", file("zqxheld.json")] : []), ...flags];
  const before = readdirSync(dir).sort();
  const run = async (...extra: string[]) => {
    stdout.length = stderr.length = 0;
    const code = await runCli([...args, ...extra]);
    return { code, text: stdout.join("\n"), errors: stderr.join("\n") };
  };
  const text = await run("--diagnose");
  const json = await run("--diagnose", "--format", "json");
  expect(text.code).toBe(json.code);
  expect(text.errors + json.errors).toBe("");
  expect(text.text).not.toMatch(SENTINEL);
  expect(json.text).not.toMatch(SENTINEL);
  expect(readdirSync(dir).sort()).toEqual(before);
  const d = JSON.parse(json.text);
  expect(json.code).toBe(d.verdict === "eligible" ? 0 : 1);
  expect(d.checks.map((c: any) => c.id)).toEqual(["export", "samples", "workflow", "correlation", "write"]);
  expect(text.text).toContain("What the rule doesn't check");
  expect(text.text).toContain(d.next.command);
  // The preview must never promise more, or less, than the real review accepts.
  if (held) {
    const out = file("review");
    const approval = await run("--out", out, "--approve");
    expect(approval.code === 0, approval.errors).toBe(d.verdict === "eligible");
    rmSync(out, { recursive: true, force: true });
  }
  const status = (id: string) => d.checks.find((c: any) => c.id === id).status;
  return { ...d, status, text: text.text };
}

describe("protect --diagnose", () => {
  it("reports an eligible workflow with counts and the review command", async () => {
    const d = await diagnose(cases([1, 2, 3]), cases([4]));
    expect(d).toMatchObject({
      schemaVersion: 1, verdict: "eligible", reason: null, message: null, scope: "training_and_holdout",
      formats: { training: "langfuse", holdout: "langfuse" },
      counts: { training: { closed: 3, eligible: 3, excluded: 0 }, holdout: { closed: 1, eligible: 1, excluded: 0 } },
      next: { fix: null, flags: [], command: "habaki protect --file <export> --holdout <holdout> --check-lookup --out ./review" },
    });
    expect(d.checks.every((c: any) => c.status === "pass")).toBe(true);
    expect(d.next.action).toContain("check that it names the right action");
  });

  it("aligns single-file --diagnose with auto-holdout: rejects 3 cases and accepts 4+ cases", async () => {
    // 3 traces without --holdout must NOT claim eligible (single-file protect requires >= 4)
    const tooFew = await diagnose(cases([1, 2, 3]));
    expect(tooFew).toMatchObject({
      verdict: "unsupported",
      reason: "too_few_cases",
      scope: "training_only",
      counts: { holdout: null },
    });
    expect(tooFew.status("samples")).toBe("fail");
    expect(tooFew.next.action).toContain("4 runs");
    expect(tooFew.next.action).toContain("--holdout");

    // 4 traces without --holdout auto-splits (3 train + 1 holdout) and reports eligible
    const singleFileOk = await diagnose(cases([1, 2, 3, 4]));
    expect(singleFileOk).toMatchObject({
      verdict: "eligible",
      reason: null,
      scope: "training_only",
      counts: { training: { closed: 4, eligible: 4, excluded: 0 }, holdout: null },
      next: { command: "habaki protect --file <export> --check-lookup --out ./review" },
    });
    expect(singleFileOk.text).toContain("habaki learns from 3 and tests the rule on the newest");
  });

  it("keeps non-TTY --out privacy-safe with clear replacement hint, accurate --all-traces limits, named unknown flags, and wizard cancel on forbid prompt", async () => {
    save("suite.json", cases([1, 2, 3, 4]));
    const customOut = file("custom dir");
    stdout.length = stderr.length = 0;
    expect(await runCli(["protect", "--check-lookup", "--file", file("suite.json"), "--out", customOut, "--approve"])).toBe(0);
    const outText = stdout.join("\n");
    expect(outText).toContain("replace review/ with your --out directory");
    expect(outText).toContain("--contract review/contract.json --baseline review/baseline.json");
    expect(outText).not.toContain(customOut);
    expect(outText).toContain("Excluded branches: none (all traces in the suite are checked under --all-traces)");
    expect(outText).not.toContain("runs outside --selector-tag are not checked");

    // Unknown flag names the offending flag cleanly
    stdout.length = stderr.length = 0;
    expect(await runCli(["protect", "--check-lookup", "--file", file("suite.json"), "--out", customOut, "--no-interactive"])).toBe(1);
    expect(stderr.join("\n")).toContain('Unrecognized flag "--no-interactive"');

    // Wizard: Cancel on the optional forbidden-branch prompt aborts instead of advancing to approval
    const cfg = emptyConfig();
    const mixedRaw = [...cases([1, 2, 3, 4]), draft(5)];
    const mixedNorm = mixedRaw.map((b) => normalizeTraceBundle(b as any, cfg, { strictEvaluation: true }));

    // The person already passed --selector-tag, so only the question about the other run is left.
    const answersCancel = ["4"]; // options: 1=forbid-tag, 2=forbid-excluded, 3=No, 4=Cancel
    const cancelled = await runGuidedReview({
      allSingleFile: mixedNorm,
      train: mixedNorm.slice(0, 3),
      held: mixedNorm.slice(3),
      config: cfg,
      initialChoices: { selectorTags: ["zqxtag"] },
      io: {
        ask: async () => answersCancel.shift() ?? "",
        print: () => {},
      },
    });
    expect(cancelled).toBeNull();

    // Enter means Cancel here too, because the other run may have skipped the action by mistake.
    expect(await runGuidedReview({
      allSingleFile: mixedNorm, train: mixedNorm.slice(0, 3), held: mixedNorm.slice(3), config: cfg,
      initialChoices: { selectorTags: ["zqxtag"] }, io: { ask: async () => "", print: () => {} },
    })).toBeNull();

    // Choosing "3. No — leave other runs unchecked" proceeds cleanly without forbid rule
    const answersNo = ["3"];
    const keptUnchecked = await runGuidedReview({
      allSingleFile: mixedNorm,
      train: mixedNorm.slice(0, 3),
      held: mixedNorm.slice(3),
      config: cfg,
      initialChoices: { selectorTags: ["zqxtag"] },
      io: {
        ask: async () => answersNo.shift() ?? "",
        print: () => {},
      },
    });
    expect(keptUnchecked).not.toBeNull();
    expect(keptUnchecked!.choices.forbidTags).toBeUndefined();
    expect(keptUnchecked!.choices.forbidExcluded).toBeUndefined();
  });

  it("suggests only flags that make the same export pass", async () => {
    const custom = (t: any) => { t.observations[1].output = { zqxposted: true }; };
    const both = await diagnose([...cases([1, 2, 3], custom), draft(5)], cases([4], custom));
    expect(both).toMatchObject({ verdict: "needs_flags", reason: "skipped_action", next: { fix: "flags", flags: ["--selector-tag", "--forbid-tag", "--success-path"] } });
    expect(both.next.command).toContain("--selector-tag TAG --forbid-tag NO_ACTION_TAG --success-path '$.FIELD'");
    const fixed = await diagnose([...cases([1, 2, 3], custom), draft(5)], cases([4], custom),
      "--selector-tag", "zqxtag", "--success-path", "$.zqxposted");
    expect(fixed).toMatchObject({ verdict: "eligible", counts: { training: { closed: 4, eligible: 3, excluded: 1 } } });

    const holdoutDraft = await diagnose(cases([1, 2, 3]), [...cases([4]), draft(5)]);
    expect(holdoutDraft).toMatchObject({ verdict: "needs_flags", reason: "skipped_action", next: { flags: ["--selector-tag", "--forbid-tag"] } });

    // No tag separates these cases, so no flag can help until the export has tags. The workflow itself still fits.
    const untagged = await diagnose([...cases([1, 2, 3], t => { t.tags = []; }), { ...draft(5), tags: [] }], cases([4]));
    expect(untagged).toMatchObject({ verdict: "needs_flags", reason: "skipped_action", next: { fix: "export", flags: [] } });

    const negative = await diagnose(cases([1, 2, 3], t => { t.observations[1].output = { zqxerr: false }; }),
      cases([4], t => { t.observations[1].output = { zqxerr: false }; }));
    expect(negative.next.flags).toEqual(["--success-path", "--success-equals"]);
    const double = (t: any) => { t.observations[1].output = { ok: true, success: true }; };
    expect(await diagnose(cases([1, 2, 3], double), cases([4], double)))
      .toMatchObject({ verdict: "needs_flags", reason: "ambiguous_acknowledgement", next: { flags: ["--success-path"] } });
  });

  it("points at a mistyped flag without echoing it", async () => {
    for (const [flag, value, reason] of [
      ["--selector-tag", "zqxtypo", "selector_mismatch"], ["--require-outcome", "zqxtypo", "required_tool_unknown"],
      ["--required-arg", "zqxtypo", "required_arg_unknown"], ["--success-path", "$.zqxtypo", "ack_path_mismatch"],
    ] as const) {
      const d = await diagnose(cases([1, 2, 3]), cases([4]), flag, value);
      expect(d).toMatchObject({ verdict: "needs_flags", reason, next: { flags: [], removeFlags: [flag] } });
    }
  });

  it("names one distinct cause and failed check for each unsupported export", async () => {
    const all = async (change: (t: any, n: number) => void) => diagnose(cases([1, 2, 3], change), cases([4], change));
    const expected: Array<[string, string, ReturnType<typeof diagnose>]> = [];
    const add = async (reason: string, check: string, run: ReturnType<typeof diagnose>) => { await run; expected.push([reason, check, run]); };
    await add("too_few_cases", "samples", diagnose(cases([1, 2]), cases([4])));
    await add("no_training_cases", "samples", diagnose([], cases([4])));
    await add("no_holdout_cases", "samples", diagnose(cases([1, 2, 3]), []));
    await add("overlapping_cases", "samples", diagnose(cases([1, 2, 3]), cases([3])));
    await add("evidence_missing", "export", all(t => { t.observations[0].output = null; }));
    await add("divergent_cases", "workflow", diagnose(cases([1, 2, 3], (t, n) => { if (n === 2) t.observations[1].level = "ERROR"; }), cases([4])));
    await add("inconsistent_workflow", "workflow", diagnose(cases([1, 2, 3], (t, n) => { if (n === 2) t.observations.shift(); }), cases([4])));
    await add("no_earlier_read", "correlation", all(t => { t.observations.shift(); }));
    await add("constant_argument", "correlation", all(t => { t.observations[0].output.zqxsource = t.observations[1].input.zqxarg = "zqxsame"; }));
    await add("root_input_only", "correlation", all(t => { t.input.zqxarg = t.observations[1].input.zqxarg; t.observations[0].output = { found: true }; }));
    await add("verification_failed", "correlation", diagnose(cases([1, 2, 3]), cases([4], t => { t.observations[1].input.zqxarg = "zqxwrong"; })));
    await add("ack_string", "write", all(t => { t.observations[1].output = { ok: "true" }; }));
    for (const [reason, check, run] of expected) {
      const d = await run;
      expect(d, reason).toMatchObject({ verdict: "unsupported", reason });
      expect(d.status(check), reason).toBe("fail");
      expect(d.next.action.length).toBeGreaterThan(0);
    }
    // Search/list lookups and status-enum acks are now supported automatically!
    const listLookup = await all((t, n) => { t.observations[0].output = { zqxhits: [{ id: `zqxid-${n}` }, { id: "zqxother" }] }; });
    expect(listLookup).toMatchObject({ verdict: "eligible", reason: null });
    const statusAck = await all(t => { t.observations[1].output = { id: "zqxrec", status: "created" }; });
    expect(statusAck).toMatchObject({ verdict: "eligible", reason: null });
    const presentOnly = await all((t, n) => { t.observations[1].output = { zqxreceipt: `zqxurl-${n}` }; });
    expect(presentOnly).toMatchObject({ verdict: "needs_flags", reason: "ack_present_only", next: { fix: "flags", flags: ["--success-present"] } });
    const sensitive = await diagnose(cases([1, 2, 3], t => { t.observations[1].name = "zqxsecret.internal.corp/post"; }), cases([4]));
    expect(sensitive).toMatchObject({ verdict: "needs_flags", reason: "tool_name_redacted", next: { fix: "config" } });
  });

  it("reports unreadable exports and policies without paths or contents", async () => {
    for (const bad of ["{zqxbroken", JSON.stringify([{ traceId: "zqx", zqxcalls: [] }])]) {
      for (const [train, held] of [[bad, cases([4])], [cases([1, 2, 3]), bad]] as const) {
        const d = await diagnose(train as Trace[], held as Trace[]);
        expect(d).toMatchObject({ verdict: "unsupported", reason: "invalid_export", counts: { training: null } });
        expect(d.message).toContain(train === bad ? "--file" : "--holdout");
      }
    }
    expect(await runCli(["protect", "--check-lookup", "--diagnose", "--file", file("zqxmissing.json"), "--format", "json"])).toBe(1);
    expect(JSON.parse(stdout.at(-1)!)).toMatchObject({ reason: "invalid_export" });

    save("zqxpolicy.json", { version: 1, tools: { zqxwrite: { sideEffect: "read_only", verified: true, allowedOrigins: ["https://zqx.example"] } } });
    const readOnly = await diagnose(cases([1, 2, 3]), cases([4]), "--config", file("zqxpolicy.json"));
    expect(readOnly).toMatchObject({ verdict: "needs_flags", reason: "target_read_only", next: { fix: "config" } });
    expect(readOnly.next.command).toContain("--config <policy>");
    save("zqxbad.json", "{zqx");
    stdout.length = stderr.length = 0;
    expect(await runCli(["protect", "--check-lookup", "--diagnose", "--file", file("zqxtrain.json"), "--config", file("zqxbad.json")])).toBe(1);
    expect(stderr.join()).toContain("--config");
    expect([...stdout, ...stderr].join()).not.toMatch(SENTINEL);
  });

  it("never saves, prompts or loads local config", async () => {
    save("zqxtrain.json", cases([1, 2, 3]));
    save("zqxheld.json", cases([4]));
    // An auto-loaded policy would change the verdict, and an invalid one would fail the run.
    save("habaki.config.json", "{zqx");
    const before = readdirSync(dir).sort();
    const result = spawnSync(process.execPath, [path.resolve("dist/cli.js"), "protect", "--check-lookup", "--diagnose", "--file", "zqxtrain.json",
      "--holdout", "zqxheld.json", "--out", "zqxreview"], { cwd: dir, input: "approve\n", encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Verdict: eligible");
    expect(result.stdout + result.stderr).not.toMatch(/zqx|approve \[cancel\]/i);
    expect(readdirSync(dir).sort()).toEqual(before);

    const args = ["protect", "--check-lookup", "--file", file("zqxtrain.json"), "--holdout", file("zqxheld.json"), "--out", file("zqxreview")];
    for (const [flags, message] of [
      [["--diagnose", "--approve"], "Remove --approve"], [["--diagnose", "--format", "zqx"], "--format text or json"],
      [["--format", "json"], "only available with habaki protect --diagnose"],
    ] as const) {
      stderr.length = 0;
      expect(await runCli([...args, ...flags])).toBe(1);
      expect(stderr.join()).toContain(message);
      expect(stderr.join()).not.toMatch(SENTINEL);
    }
    expect(await runCli(["protect", "--check-lookup", "--diagnose"])).toBe(1);
    expect(stderr.at(-1)).toContain("Missing required flag: --file");
    expect(existsSync(file("zqxreview"))).toBe(false);
  });

  it("labels each export format", () => {
    const otlp = (key: string) => JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [{ attributes: [{ key }] }] }] }] });
    expect(detectExportFormat(otlp("gen_ai.tool.name"))).toBe("otlp");
    expect(detectExportFormat(otlp("openinference.span.kind"))).toBe("openinference");
    expect(detectExportFormat('{"id":"a","run_type":"tool"}\n{"id":"b","run_type":"llm"}')).toBe("langsmith");
    expect(detectExportFormat('{"data":[{"id":"a","observations":[]}]}')).toBe("langfuse");
    expect(detectExportFormat('[{"traceId":"a","steps":[]}]')).toBe("normalized");
    expect(detectExportFormat("")).toBe("empty");
  });
});

describe("workflow fit harness", () => {
  it("measures all ten synthetic archetypes, matches the report and agrees with real approval", () => {
    const { label, synthetic, archetypes, variants, summary } = JSON.parse(
      execFileSync(process.execPath, [HARNESS, "--json"], { encoding: "utf8" }));
    expect(synthetic).toBe(true);
    expect(label).toMatch(/SYNTHETIC.*Not customer evidence/);
    expect([...archetypes, ...variants].map(({ id, unedited: r }: any) => [id, r.verdict, r.reason, r.approved])).toEqual([
      [1, "eligible", null, true],
      [2, "needs_flags", "skipped_action", false],
      [3, "eligible", null, true],
      [4, "eligible", null, true],
      [5, "needs_flags", "ack_text", false],
      [6, "eligible", null, true],
      [7, "unsupported", "repeated_write", false],
      [8, "eligible", null, true],
      [9, "unsupported", "only_lookups", false],
      [10, "unsupported", "no_tool_calls", false],
      ["3b", "eligible", null, true],
      ["6b", "eligible", null, true],
      ["8b", "eligible", null, true],
      ["9b", "unsupported", "only_lookups", false],
    ]);
    expect(archetypes[1].unedited.suggestedFlags).toEqual(["--selector-tag", "--forbid-tag"]);
    expect(archetypes[1].withFlags).toMatchObject({ verdict: "eligible", approved: true });
    expect(archetypes[4].unedited.suggestedFlags).toEqual(["--success-path", "--success-text"]);
    expect(archetypes[4].withFlags).toMatchObject({ verdict: "eligible", approved: true });
    expect(summary).toMatchObject({
      total: 10, approvedWithoutFlags: 5, approvedWithFlags: 2, unsupported: 3, previewAgreesWithApproval: true,
    });

    const report = readFileSync(REPORT, "utf8");
    expect(report).toContain("It is not customer evidence");
    expect(report).toMatch(/\*\*5 of 10\*\*[\s\S]*\*\*2 more\*\*[\s\S]*\*\*3\*\* are unsupported/);
    for (const { id, unedited: r } of archetypes) {
      const row = report.split("\n").find(line => line.startsWith(`| ${id} |`))!;
      expect(row).toContain(`| ${r.verdict} |`);
      if (r.reason) expect(row).toContain(`\`${r.reason}\``);
      // The first line is the reason. The second points to --diagnose, unless the first already holds all of its advice.
      if (r.approveError && r.reason === "skipped_action") expect(r.approveError).toContain("docs/tutorials/must-not-act.md");
      else if (r.approveError) expect(r.approveError).toMatch(/\nSee what fits and what doesn't: habaki protect --diagnose --file <export> --check-lookup$/);
      if (r.approveError) expect(report).toContain(r.approveError.split("\n")[0].replace(/^Error: /, ""));
    }
  }, 60_000);

  it("stays out of the npm package", () => {
    const parsed = JSON.parse(
      execFileSync("npm", ["pack", "--dry-run", "--json", "--offline", "--ignore-scripts"], { encoding: "utf8" }),
    ) as Array<{ files?: Array<{ path: string }> }> | Record<string, { files?: Array<{ path: string }> }>;
    const entries = Array.isArray(parsed) ? parsed : Object.values(parsed);
    const packed = (entries[0]?.files ?? []).map((f) => f.path);
    expect(packed).toContain("dist/cli.js");
    expect(packed).toContain("dist/protect/diagnose.js");
    expect(packed).not.toContain(REPORT);
    expect(packed).not.toContain(HARNESS);
    expect(existsSync(REPORT) && existsSync(HARNESS)).toBe(true);
  });
});
