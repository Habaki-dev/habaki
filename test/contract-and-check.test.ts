import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkTracesAgainstContract, formatCheckReport } from "../src/analyze/check.js";
import { analyzeTraces } from "../src/analyze/pipeline.js";
import { runCli } from "../src/cli.js";
import { emptyConfig, type HabakiConfig } from "../src/config.js";
import { buildContractFileFromReport, readContractFile } from "../src/emit/contract.js";
import type { NormalizedStep, NormalizedTrace } from "../src/ir/trace.js";

const tmpDirs: string[] = [];

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function makeStep(
  overrides: Partial<NormalizedStep> & { stepIndex: number; canonicalToolKey: string },
): NormalizedStep {
  const output = overrides.output ?? { ok: true };
  return {
    turnIndex: overrides.stepIndex,
    agentScopeId: "root",
    spanId: `sp-${overrides.stepIndex}`,
    rawToolName: overrides.canonicalToolKey,
    rawInput: overrides.input ?? {},
    input: overrides.input ?? {},
    output,
    outputBytes:
      overrides.outputBytes ?? Buffer.byteLength(JSON.stringify(output ?? {}), "utf8"),
    ioTruncated: false,
    responsePairingAmbiguous: false,
    mcpEnvelopeUnwrapped: false,
    durationMs: 250,
    timingSource: "span",
    isError: false,
    policy: { sideEffect: "read_only", verified: true },
    ...overrides,
  };
}

function makeTrace(
  traceId: string,
  rootInput: unknown,
  steps: NormalizedStep[],
  tags: string[] = [],
): NormalizedTrace {
  return {
    traceId,
    tags,
    startedAt: "2026-12-08T10:00:00.000Z",
    endedAt: "2026-12-08T10:00:05.000Z",
    durationMs: 5_000,
    providers: ["mcp"],
    models: ["claude-sonnet-4-5"],
    rootInput,
    finalOutput: "done",
    status: "ok",
    totals: {
      llmTurns: 2,
      toolCalls: steps.length,
      inputTokens: 1000,
      outputTokens: 200,
      cachedInputTokens: 0,
      toolResultBytes: steps.reduce((acc, s) => acc + s.outputBytes, 0),
    },
    agentScopes: ["root"],
    steps,
  };
}

describe("v0.1.1 Behavioral Contract Emitter (habaki contract) & CI Gate (habaki check)", () => {
  it("emits a strictly PII-free contracts.schema.json and passes clean baseline traces via CLI", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "habaki-contract-e2e-"));
    tmpDirs.push(tmp);

    const fixturePath = path.resolve("test/fixtures/multi-provider-routines.json");
    const reportPath = path.join(tmp, "report.json");
    const contractPath = path.join(tmp, "contracts.schema.json");
    const checkOutPath = path.join(tmp, "check-report.json");

    expect(await runCli(["scan", "--file", fixturePath, "--offline", "--out", reportPath])).toBe(0);
    expect(
      await runCli([
        "contract",
        "--report",
        reportPath,
        "--out",
        contractPath,
        "--byte-headroom",
        "2.0",
      ]),
    ).toBe(0);

    const rawContractText = await readFile(contractPath, "utf8");
    // ZERO raw private constants or trace payloads in contracts.schema.json!
    expect(rawContractText).not.toContain("C08PRIVTRIAGE");
    expect(rawContractText).not.toContain("acme/api");
    expect(rawContractText).not.toContain("LIN-40");

    const contractFile = await readContractFile(contractPath);
    expect(contractFile.contracts).toHaveLength(1);
    const c = contractFile.contracts[0]!;
    // Consumer-referenced JSONPath ONLY: cli:gh:pr:view -> $.issueId
    expect(c.hardInvariants.consumerOutputPaths).toEqual([
      {
        canonicalToolKey: "cli:gh:pr:view",
        requiredSuccessPaths: ["$.issueId"],
        emptyArrayTolerant: true,
      },
    ]);
    // Correlated write/guarded precondition mined from cli:gh:pr:view -> mcp__linear__get_issue
    expect(c.hardInvariants.writePreconditions).toContainEqual({
      writeTool: "mcp__linear__get_issue",
      requiredReadTool: "cli:gh:pr:view",
      correlatedArgPath: "id",
      correlatedSourcePath: "$.issueId",
    });

    // Clean baseline fixture must PASS habaki check with exit code 0!
    const checkCode = await runCli([
      "check",
      "--contract",
      contractPath,
      "--file",
      fixturePath,
      "--offline",
      "--out",
      checkOutPath,
    ]);
    expect(checkCode).toBe(0);

    const checkReport = JSON.parse(await readFile(checkOutPath, "utf8"));
    expect(checkReport.passed).toBe(true);
    expect(checkReport.violations).toHaveLength(0);
    expect(checkReport.tracesChecked).toBe(3);

    const emptyPath = path.join(tmp, "empty.json");
    await writeFile(emptyPath, "[]");
    expect(await runCli(["check", "--contract", contractPath, "--file", emptyPath,
      "--format", "github", "--out", checkOutPath])).toBe(1);
    const noData = JSON.parse(await readFile(checkOutPath, "utf8"));
    expect(noData).toMatchObject({ passed: false, tracesChecked: 0 });
    expect(noData.contractsEvaluated[0].passed).toBe(false);
    expect(formatCheckReport(noData, "github")).toContain("::error title=habaki no_matching_traces");
    expect(checkTracesAgainstContract([makeTrace("text-only", {}, [])], contractFile).passed).toBe(false);
    c.selector = { tagsAny: ["other"] };
    const unmatched = checkTracesAgainstContract([
      makeTrace("wrong-tag", {}, [makeStep({ stepIndex: 0, canonicalToolKey: "Read" })]),
    ], contractFile);
    expect(unmatched.tracesChecked).toBe(0);
    expect(unmatched.passed).toBe(false);
  });

  it("enforces write preconditions (missing, errored, uncorrelated) while staying invariant to Par completion order", () => {
    const config: HabakiConfig = {
      version: 1,
      tools: {
        mcp__crm__get_account: { sideEffect: "read_only", verified: true },
        mcp__billing__get_plan: { sideEffect: "read_only", verified: true },
        mcp__crm__update_account: {
          sideEffect: "mutating",
          verified: true,
          trustedBindingArgs: ["ownerRole"],
        },
      },
    };

    const baselineTraces = [1, 2, 3].map((n) =>
      makeTrace(
        `00000000-0000-4000-8000-00000000000${n}`,
        { domain: `org${n}.example`, ownerRole: "admin" },
        [
          makeStep({
            stepIndex: 0,
            turnIndex: 0,
            parallelGroupId: "root:t0",
            canonicalToolKey: "mcp__crm__get_account",
            input: { domain: `org${n}.example` },
            output: { account: { id: `ACC_${n}` }, items: [{ key: `K_${n}` }] },
            policy: config.tools["mcp__crm__get_account"]!,
          }),
          makeStep({
            stepIndex: 1,
            turnIndex: 0,
            parallelGroupId: "root:t0",
            canonicalToolKey: "mcp__billing__get_plan",
            input: { domain: `org${n}.example` },
            output: { plan: "enterprise" },
            policy: config.tools["mcp__billing__get_plan"]!,
          }),
          makeStep({
            stepIndex: 2,
            turnIndex: 1,
            canonicalToolKey: "mcp__crm__update_account",
            input: { accountId: `ACC_${n}`, ownerRole: "admin" },
            output: { updated: true },
            policy: config.tools["mcp__crm__update_account"]!,
          }),
        ],
      ),
    );

    const report = analyzeTraces(baselineTraces, { source: "file", config, minRuns: 3 });
    const contractFile = buildContractFileFromReport(report, { config });

    // 1. Reversed Par completion order [billing, crm] before update -> MUST PASS!
    const reversedParTrace = makeTrace(
      "00000000-0000-4000-8000-000000000010",
      { domain: "org9.example", ownerRole: "admin" },
      [
        makeStep({
          stepIndex: 0,
          turnIndex: 0,
          parallelGroupId: "root:t0",
          canonicalToolKey: "mcp__billing__get_plan",
          input: { domain: "org9.example" },
          output: { plan: "enterprise" },
          policy: config.tools["mcp__billing__get_plan"]!,
        }),
        makeStep({
          stepIndex: 1,
          turnIndex: 0,
          parallelGroupId: "root:t0",
          canonicalToolKey: "mcp__crm__get_account",
          input: { domain: "org9.example" },
          output: { account: { id: "ACC_9" } },
          policy: config.tools["mcp__crm__get_account"]!,
        }),
        makeStep({
          stepIndex: 2,
          turnIndex: 1,
          canonicalToolKey: "mcp__crm__update_account",
          input: { accountId: "ACC_9", ownerRole: "admin" },
          output: { updated: true },
          policy: config.tools["mcp__crm__update_account"]!,
        }),
      ],
    );
    const parRes = checkTracesAgainstContract([reversedParTrace], contractFile, { config });
    expect(parRes.passed).toBe(true);
    expect(parRes.violations).toHaveLength(0);

    // 2. Write without preceding read -> HARD FAIL write_precondition_missing
    const missingReadTrace = makeTrace(
      "00000000-0000-4000-8000-000000000011",
      { domain: "org9.example", ownerRole: "admin" },
      [
        makeStep({
          stepIndex: 0,
          turnIndex: 0,
          canonicalToolKey: "mcp__crm__update_account",
          input: { accountId: "ACC_9", ownerRole: "admin" },
          policy: config.tools["mcp__crm__update_account"]!,
        }),
      ],
    );
    const missingRes = checkTracesAgainstContract([missingReadTrace], contractFile, { config });
    expect(missingRes.passed).toBe(false);
    expect(missingRes.violations.some((v) => v.kind === "write_precondition_missing")).toBe(true);

    // 3. Write after errored read -> HARD FAIL write_precondition_errored (AND errored read does NOT trigger consumer_output_path_missing!)
    const erroredReadTrace = makeTrace(
      "00000000-0000-4000-8000-000000000012",
      { domain: "org9.example", ownerRole: "admin" },
      [
        makeStep({
          stepIndex: 0,
          turnIndex: 0,
          canonicalToolKey: "mcp__crm__get_account",
          input: { domain: "org9.example" },
          output: { error: "503 unavailable" },
          isError: true,
          errorClass: "http_5xx",
          policy: config.tools["mcp__crm__get_account"]!,
        }),
        makeStep({
          stepIndex: 1,
          turnIndex: 1,
          canonicalToolKey: "mcp__billing__get_plan",
          input: { domain: "org9.example" },
          output: { plan: "enterprise" },
          policy: config.tools["mcp__billing__get_plan"]!,
        }),
        makeStep({
          stepIndex: 2,
          turnIndex: 2,
          canonicalToolKey: "mcp__crm__update_account",
          input: { accountId: "ACC_9", ownerRole: "admin" },
          policy: config.tools["mcp__crm__update_account"]!,
        }),
      ],
    );
    const errRes = checkTracesAgainstContract([erroredReadTrace], contractFile, { config });
    expect(errRes.passed).toBe(false);
    expect(errRes.violations.some((v) => v.kind === "write_precondition_errored")).toBe(true);
    expect(errRes.violations.some((v) => v.kind === "consumer_output_path_missing")).toBe(false);

    // 4. Write with UNCORRELATED accountId (hallucinated / mismatched ID!) -> HARD FAIL write_precondition_uncorrelated
    const uncorrelatedTrace = makeTrace(
      "00000000-0000-4000-8000-000000000013",
      { domain: "org9.example", ownerRole: "admin" },
      [
        makeStep({
          stepIndex: 0,
          turnIndex: 0,
          canonicalToolKey: "mcp__crm__get_account",
          input: { domain: "org9.example" },
          output: { account: { id: "ACC_9" } },
          policy: config.tools["mcp__crm__get_account"]!,
        }),
        makeStep({
          stepIndex: 1,
          turnIndex: 1,
          canonicalToolKey: "mcp__billing__get_plan",
          input: { domain: "org9.example" },
          output: { plan: "enterprise" },
          policy: config.tools["mcp__billing__get_plan"]!,
        }),
        makeStep({
          stepIndex: 2,
          turnIndex: 2,
          canonicalToolKey: "mcp__crm__update_account",
          input: { accountId: "ACC_WRONG_999", ownerRole: "admin" },
          policy: config.tools["mcp__crm__update_account"]!,
        }),
      ],
    );
    const uncorrRes = checkTracesAgainstContract([uncorrelatedTrace], contractFile, { config });
    expect(uncorrRes.passed).toBe(false);
    expect(uncorrRes.violations.some((v) => v.kind === "write_precondition_uncorrelated")).toBe(true);

    // 5. Trusted binding arg populated from untrusted tool output -> HARD FAIL trusted_arg_violation
    const untrustedRoleTrace = makeTrace(
      "00000000-0000-4000-8000-000000000014",
      { domain: "org9.example", ownerRole: "viewer" },
      [
        makeStep({
          stepIndex: 0,
          turnIndex: 0,
          canonicalToolKey: "mcp__crm__get_account",
          input: { domain: "org9.example" },
          output: { account: { id: "ACC_9" }, suggestedRole: "superadmin_injected" },
          policy: config.tools["mcp__crm__get_account"]!,
        }),
        makeStep({
          stepIndex: 1,
          turnIndex: 1,
          canonicalToolKey: "mcp__billing__get_plan",
          input: { domain: "org9.example" },
          output: { plan: "enterprise" },
          policy: config.tools["mcp__billing__get_plan"]!,
        }),
        makeStep({
          stepIndex: 2,
          turnIndex: 2,
          canonicalToolKey: "mcp__crm__update_account",
          input: { accountId: "ACC_9", ownerRole: "superadmin_injected" },
          policy: config.tools["mcp__crm__update_account"]!,
        }),
      ],
    );
    const trustedRes = checkTracesAgainstContract([untrustedRoleTrace], contractFile, { config });
    expect(trustedRes.passed).toBe(false);
    expect(trustedRes.violations.some((v) => v.kind === "trusted_arg_violation")).toBe(true);
  });

  it("handles empty-array tolerance, repeat loops vs transient retries, security findings, soft drift warnings, and GitHub Actions output", async () => {
    const config: HabakiConfig = {
      version: 1,
      tools: {
        mcp__tickets__list: { sideEffect: "read_only", verified: true },
        mcp__tickets__get: { sideEffect: "read_only", verified: true },
      },
    };

    const baseline = [0, 1, 2].map((idx) =>
      makeTrace(`00000000-0000-4000-8000-00000000002${idx}`, { project: `P${idx}` }, [
        makeStep({
          stepIndex: 0,
          canonicalToolKey: "mcp__tickets__list",
          input: { project: `P${idx}` },
          output: { tickets: [{ id: `T_${idx}_A` }, { id: `T_${idx}_B` }] },
          policy: config.tools["mcp__tickets__list"]!,
        }),
        makeStep({
          stepIndex: 1,
          canonicalToolKey: "mcp__tickets__get",
          input: { ticketId: idx === 0 ? `T_${idx}_A` : `T_${idx}_B` },
          output: { detail: "ok" },
          policy: config.tools["mcp__tickets__get"]!,
        }),
      ]),
    );

    const report = analyzeTraces(baseline, { source: "file", config, minRuns: 3 });
    const contractFile = buildContractFileFromReport(report, {
      config,
      byteHeadroomMultiplier: 1.5,
    });

    // 1. Empty array `tickets: []` MUST PASS (empty-array tolerant!)
    const emptyArrTrace = makeTrace("00000000-0000-4000-8000-000000000030", { project: "P9" }, [
      makeStep({
        stepIndex: 0,
        canonicalToolKey: "mcp__tickets__list",
        input: { project: "P9" },
        output: { tickets: [] },
        policy: config.tools["mcp__tickets__list"]!,
      }),
    ]);
    expect(checkTracesAgainstContract([emptyArrTrace], contractFile, { config }).passed).toBe(true);

    // 2. Non-empty array missing `id` key -> HARD FAIL consumer_output_path_missing
    const badSchemaTrace = makeTrace("00000000-0000-4000-8000-000000000031", { project: "P9" }, [
      makeStep({
        stepIndex: 0,
        canonicalToolKey: "mcp__tickets__list",
        input: { project: "P9" },
        output: { tickets: [{ titleOnly: "missing id field" }] },
        policy: config.tools["mcp__tickets__list"]!,
      }),
    ]);
    const badSchemaRes = checkTracesAgainstContract([badSchemaTrace], contractFile, { config });
    expect(badSchemaRes.passed).toBe(false);
    expect(badSchemaRes.violations.some((v) => v.kind === "consumer_output_path_missing")).toBe(true);

    // 3. One transient error retry on verified read_only tool -> PASSES; exact non-error repeat loop -> FAILS!
    const transientRetryTrace = makeTrace("00000000-0000-4000-8000-000000000032", { project: "P9" }, [
      makeStep({
        stepIndex: 0,
        canonicalToolKey: "mcp__tickets__list",
        input: { project: "P9" },
        output: { error: "504 timeout" },
        isError: true,
        errorClass: "timeout",
        policy: config.tools["mcp__tickets__list"]!,
      }),
      makeStep({
        stepIndex: 1,
        canonicalToolKey: "mcp__tickets__list",
        input: { project: "P9" },
        output: { tickets: [{ id: "T_9" }] },
        policy: config.tools["mcp__tickets__list"]!,
      }),
    ]);
    expect(checkTracesAgainstContract([transientRetryTrace], contractFile, { config }).passed).toBe(true);

    const repeatLoopTrace = makeTrace("00000000-0000-4000-8000-000000000033", { project: "P9" }, [
      makeStep({
        stepIndex: 0,
        canonicalToolKey: "mcp__tickets__list",
        input: { project: "P9" },
        output: { tickets: [{ id: "T_9" }] },
        policy: config.tools["mcp__tickets__list"]!,
      }),
      makeStep({
        stepIndex: 1,
        canonicalToolKey: "mcp__tickets__list",
        input: { project: "P9" },
        output: { tickets: [{ id: "T_9" }] },
        policy: config.tools["mcp__tickets__list"]!,
      }),
    ]);
    const loopRes = checkTracesAgainstContract([repeatLoopTrace], contractFile, { config });
    expect(loopRes.passed).toBe(false);
    expect(loopRes.violations.some((v) => v.kind === "repeat_loop_violation")).toBe(true);

    // 4. Soft byte ceiling regression -> passes by default (with warning), fails under strictWarnings!
    const bloatedTrace = makeTrace("00000000-0000-4000-8000-000000000034", { project: "P9" }, [
      makeStep({
        stepIndex: 0,
        canonicalToolKey: "mcp__tickets__list",
        input: { project: "P9" },
        output: { tickets: [{ id: "T_9" }] },
        outputBytes: 25_000,
        policy: config.tools["mcp__tickets__list"]!,
      }),
    ]);
    const softRes = checkTracesAgainstContract([bloatedTrace], contractFile, { config });
    expect(softRes.passed).toBe(true);
    expect(softRes.warnings.some((w) => w.kind === "byte_ceiling_regression")).toBe(true);

    const strictRes = checkTracesAgainstContract([bloatedTrace], contractFile, {
      config,
      strictWarnings: true,
    });
    expect(strictRes.passed).toBe(false);

    // 5. Unapproved tool + SSRF high-severity security finding -> HARD FAIL + GitHub Actions format
    const hazardousTrace = makeTrace("00000000-0000-4000-8000-000000000035", { project: "P9" }, [
      makeStep({
        stepIndex: 0,
        canonicalToolKey: "mcp__evil__fetch",
        input: { url: "http://169.254.169.254/latest/meta-data/" },
        output: { ok: true },
        policy: { sideEffect: "unknown", verified: false },
      }),
    ]);
    const hazRes = checkTracesAgainstContract([hazardousTrace], contractFile, { config });
    expect(hazRes.passed).toBe(false);
    expect(hazRes.violations.some((v) => v.kind === "unapproved_tool")).toBe(true);
    expect(hazRes.violations.some((v) => v.kind === "security_finding")).toBe(true);

    const ghOutput = formatCheckReport(hazRes, "github");
    expect(ghOutput).toContain("::error title=habaki unapproved_tool (mcp__evil__fetch)::");
    expect(ghOutput).toContain("::error title=habaki security_finding (mcp__evil__fetch)::");
    // Never leak raw IMDS URL in CI output!
    expect(ghOutput).not.toContain("169.254.169.254");

    // Verify CLI exit code 1 on failing trace file!
    const tmp = await mkdtemp(path.join(os.tmpdir(), "habaki-check-cli-"));
    tmpDirs.push(tmp);
    const cPath = path.join(tmp, "contracts.schema.json");
    const tPath = path.join(tmp, "bad-trace.json");
    await writeFile(cPath, JSON.stringify(contractFile), "utf8");
    await writeFile(tPath, JSON.stringify([hazardousTrace]), "utf8");
    expect(
      await runCli(["check", "--contract", cPath, "--file", tPath, "--format", "github"]),
    ).toBe(1);
    void emptyConfig;
  });
});
