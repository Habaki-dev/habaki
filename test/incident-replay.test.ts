import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HABAKI_VERSION } from "../src/version.js";

const HARNESS_PATH = path.resolve("examples/pilot/incident-replay.mjs");
const DIST_CLI_PATH = path.resolve("dist/cli.js");

const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

interface ReplayJson {
  schemaVersion: number;
  mode: "byo" | "demo";
  synthetic: boolean;
  classification: "habaki-exclusive" | "both-caught" | "missed-by-habaki" | "unverified-catch" | "unknown-baseline";
  classificationReason: string;
  existingTests: "pass" | "fail" | "unknown";
  contract: {
    schemaVersion: number;
    selectorScope: "all-traces" | "selector-tag";
    selectorTagCount: number;
    allowNewTools: boolean;
    customConfigUsed: boolean;
    writeTool: string;
    requiredReadTool: string;
    requiredArgPath: string;
    correlatedSourcePath: string;
    successPath: string;
    successEquals: boolean;
  };
  before: {
    checkExitCode: number;
    passed: boolean;
    tracesChecked: number;
    violationsCount: number;
    warningsCount: number;
    violationKinds: string[];
    warningKinds: string[];
    outcomes: {
      eligible: number;
      succeeded: number;
      failed: number;
      unverified: number;
      reasons: Record<string, number>;
    } | null;
    repairGuidance: string[];
    baselineDiff: {
      exitCode: number;
      passed: boolean;
      hasRegressions: boolean;
      regressionReasons: string[];
      efficiencyRegressions: string[];
      limitations: string[];
    };
  };
  after: {
    provided: boolean;
    checkExitCode?: number;
    passed?: boolean;
    passedCleanly?: boolean;
    sameEvaluationInputs?: boolean;
    completionRecoveryConfirmed?: boolean;
    completionTransition?: string | null;
    outcomes?: {
      eligible: number;
      succeeded: number;
      failed: number;
      unverified: number;
      reasons: Record<string, number>;
    } | null;
    baselineDiff?: {
      exitCode: number;
      passed: boolean;
      hasRegressions: boolean;
      regressionReasons: string[];
      efficiencyRegressions: string[];
      limitations: string[];
    };
  };
  estimatedCost: {
    isEstimate: boolean;
    disclaimer: string;
    maxTotalUsd: number | null;
    before: {
      estimatedTotalUsd: number | null;
      usdPerCompletion: number | null;
      pricedAttempts: number;
      eligible: number;
      pricedTokenPct: number | null;
      unmeteredTurns: number;
      pricingBasis: "builtin" | "custom" | "unknown";
    };
    after: {
      estimatedTotalUsd: number | null;
      usdPerCompletion: number | null;
      pricedAttempts: number;
      eligible: number;
      pricedTokenPct: number | null;
      unmeteredTurns: number;
      pricingBasis: "builtin" | "custom" | "unknown";
    } | null;
    beforeToAfterDelta: {
      unit: string;
      beforeUsdPerCompletion: number | null;
      afterUsdPerCompletion: number | null;
      deltaUsdPerCompletion: number | null;
      changePct: number | null;
      comparable: boolean;
      limitations: string[];
    } | null;
  };
  limitations: string[];
  elapsedMs: number;
}

interface DemoJson {
  schemaVersion: number;
  mode: "demo";
  synthetic: boolean;
  notice: string;
  scenarios: Array<{
    id: string;
    title: string;
    synthetic: boolean;
    description: string;
    expectedClassification: string;
    replay: ReplayJson;
  }>;
  elapsedMs: number;
}

function shaHex(seed: string): string {
  return createHash("sha256").update(seed).digest("hex");
}

interface FixtureCase {
  n: number;
  reference: string;
  ticketId: string;
  routedId?: string;
  queue?: string;
  state: "submitted" | "draft";
  ack?: boolean | string;
  routeError?: string;
  writeToolName?: string;
  model?: string;
  promptSecret?: string;
  traceIdPrefix?: string;
}

function buildLangfuseExport(cases: FixtureCase[], day: number): string {
  const iso = (ms: number) => new Date(ms).toISOString();
  const data = cases.map((c) => {
    const traceId = c.traceIdPrefix
      ? `${c.traceIdPrefix}-${day}-${c.n}`
      : shaHex(`byo-test-${day}-${c.n}`).slice(0, 32);
    const startMs = Date.UTC(2026, 5, day, 11, c.n, 0, c.n * 11);
    const rootId = shaHex(`${traceId}-root`).slice(0, 16);
    const inputPayload = {
      reference: c.reference,
      state: c.state,
      ...(c.promptSecret ? { customerPrompt: c.promptSecret } : {}),
    };
    const observations: Record<string, unknown>[] = [
      {
        id: rootId,
        traceId,
        parentObservationId: null,
        type: "SPAN",
        name: "pilot-ticket-workflow",
        startTime: iso(startMs),
        endTime: iso(startMs + 400),
        input: inputPayload,
        output: { completed: c.state === "submitted" },
        level: "DEFAULT",
      },
      {
        id: shaHex(`${traceId}-gen`).slice(0, 16),
        traceId,
        parentObservationId: rootId,
        type: "GENERATION",
        name: "triage-model",
        model: c.model ?? "claude-sonnet-4-6",
        startTime: iso(startMs + 10),
        endTime: iso(startMs + 90),
        usage: { input: 10_000, output: 1_500 },
        level: "DEFAULT",
      },
    ];
    if (c.state === "submitted") {
      observations.push(
        {
          id: shaHex(`${traceId}-lookup`).slice(0, 16),
          traceId,
          parentObservationId: rootId,
          type: "TOOL",
          name: "tickets_lookup",
          startTime: iso(startMs + 110),
          endTime: iso(startMs + 170),
          input: { reference: c.reference },
          output: { ticket: { id: c.ticketId } },
          level: "DEFAULT",
        },
        {
          id: shaHex(`${traceId}-route`).slice(0, 16),
          traceId,
          parentObservationId: rootId,
          type: "TOOL",
          name: c.writeToolName ?? "tickets_route",
          startTime: iso(startMs + 200),
          endTime: iso(startMs + 280),
          input: { ticket_id: c.routedId ?? c.ticketId, queue: c.queue ?? "billing" },
          output: c.routeError ? null : { receipt: { acknowledged: c.ack ?? true } },
          level: c.routeError ? "ERROR" : "DEFAULT",
          ...(c.routeError ? { statusMessage: c.routeError } : {}),
        },
      );
    }
    return {
      id: traceId,
      name: "pilot-ticket-workflow",
      timestamp: iso(startMs),
      tags: ["pilot", `case:t${c.n}`, c.state === "submitted" ? "route-required" : "draft"],
      input: inputPayload,
      output: { completed: c.state === "submitted" },
      observations,
    };
  });
  return JSON.stringify({ data }, null, 2) + "\n";
}

function runHarness(args: string[]) {
  return spawnSync(process.execPath, [HARNESS_PATH, ...args], {
    encoding: "utf8",
  });
}

describe("Offline Incident Replay Harness (examples/pilot/incident-replay.mjs)", () => {
  it("runs --demo --json end-to-end with Incident A (habaki-exclusive + recovery) and Incident B (missed-by-habaki)", () => {
    const res = runHarness(["--demo", "--json"]);
    expect(res.status, res.stderr).toBe(0);
    const report = JSON.parse(res.stdout) as DemoJson;

    expect(report.schemaVersion).toBe(1);
    expect(report.mode).toBe("demo");
    expect(report.synthetic).toBe(true);
    expect(report.notice).toMatch(/SYNTHETIC DEMO ONLY/i);
    expect(report.scenarios).toHaveLength(2);

    const [incA, incB] = report.scenarios;
    expect(incA!.expectedClassification).toBe("habaki-exclusive");
    expect(incA!.replay.synthetic).toBe(true);
    expect(incA!.replay.classification).toBe("habaki-exclusive");
    expect(incA!.replay.existingTests).toBe("pass");
    expect(incA!.replay.before.passed).toBe(false);
    expect(incA!.replay.before.checkExitCode).toBe(1);
    expect(incA!.replay.before.violationKinds).toContain("write_precondition_uncorrelated");
    expect(incA!.replay.before.outcomes).toMatchObject({
      eligible: 4,
      succeeded: 3,
      failed: 1,
      unverified: 0,
    });
    expect(incA!.replay.before.repairGuidance.length).toBeGreaterThan(0);
    expect(incA!.replay.after.provided).toBe(true);
    expect(incA!.replay.after.passedCleanly).toBe(true);
    expect(incA!.replay.after.sameEvaluationInputs).toBe(true);
    expect(incA!.replay.after.completionRecoveryConfirmed).toBe(true);
    expect(incA!.replay.after.completionTransition).toBe("3/4 -> 4/4");
    expect(incA!.replay.after.baselineDiff?.passed).toBe(true);
    expect(incA!.replay.estimatedCost.isEstimate).toBe(true);
    expect(incA!.replay.estimatedCost.beforeToAfterDelta?.comparable).toBe(true);
    expect(incA!.replay.estimatedCost.beforeToAfterDelta?.changePct).toBe(-25);

    expect(incB!.expectedClassification).toBe("missed-by-habaki");
    expect(incB!.replay.synthetic).toBe(true);
    expect(incB!.replay.classification).toBe("missed-by-habaki");
    expect(incB!.replay.existingTests).toBe("fail");
    expect(incB!.replay.before.passed).toBe(true);
    expect(incB!.replay.before.checkExitCode).toBe(0);
    expect(incB!.replay.before.outcomes).toMatchObject({
      eligible: 4,
      succeeded: 4,
      failed: 0,
      unverified: 0,
    });
    expect(incB!.replay.after.completionRecoveryConfirmed).toBe(false);
    expect(incB!.replay.limitations.join(" ")).toMatch(/destination queue|excluded/i);
  }, 30_000);

  it("supports explicit --habaki-bin (including symlinked installed bin paths) in --demo mode", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "habaki-replay-bin-"));
    tmpDirs.push(tmp);
    const binLink = path.join(tmp, "habaki");
    symlinkSync(DIST_CLI_PATH, binLink);

    const res = runHarness(["--demo", "--habaki-bin", binLink]);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("Synthetic Demo Notice");
    expect(res.stdout).toContain("`habaki-exclusive`");
    expect(res.stdout).toContain("`missed-by-habaki`");
    expect(res.stdout).toContain("Confirmed (3/4 -> 4/4)");
    expect(res.stdout).toContain("Estimates Only");
    expect(res.stdout).not.toContain(tmp);
  }, 30_000);

  it("runs BYO mode with private --config, writes 0600 --out-summary, refuses overwrite/symlinks, and leaks zero sentinels", () => {
    const rootTmp = mkdtempSync(path.join(os.tmpdir(), "habaki-byo-test-"));
    tmpDirs.push(rootTmp);

    const secretDir = path.join(rootTmp, "SENTINEL_SECRET_DIR_771");
    mkdirSync(secretDir, { recursive: true, mode: 0o700 });

    const privateToolName = "sentinel_private_write_782";
    const privateModelName = "sentinel-model-783";
    const trainCases: FixtureCase[] = [
      { n: 1, reference: "REF-101", ticketId: "TK-101", state: "submitted", writeToolName: privateToolName, model: privateModelName, promptSecret: "SENTINEL_PROMPT_776_A", traceIdPrefix: "SENTINEL_TRACE_ID_775" },
      { n: 2, reference: "REF-102", ticketId: "TK-102", state: "submitted", writeToolName: privateToolName, model: privateModelName, promptSecret: "SENTINEL_PROMPT_776_B", traceIdPrefix: "SENTINEL_TRACE_ID_775" },
      { n: 3, reference: "REF-103", ticketId: "TK-103", state: "submitted", writeToolName: privateToolName, model: privateModelName, promptSecret: "SENTINEL_PROMPT_776_C", traceIdPrefix: "SENTINEL_TRACE_ID_775" },
    ];
    const holdoutCases: FixtureCase[] = [
      { n: 4, reference: "REF-104", ticketId: "TK-104", state: "submitted", writeToolName: privateToolName, model: privateModelName, promptSecret: "SENTINEL_PROMPT_776_D", traceIdPrefix: "SENTINEL_TRACE_ID_775" },
      { n: 5, reference: "REF-105", ticketId: "TK-105", state: "draft", writeToolName: privateToolName, model: privateModelName, promptSecret: "SENTINEL_CUSTOMER_EMAIL_777@secret.example", traceIdPrefix: "SENTINEL_TRACE_ID_775" },
    ];
    // Silent negative acknowledgement (acknowledged: false) passes basic error tests, caught by habaki
    const incidentCases: FixtureCase[] = [
      ...trainCases,
      { ...holdoutCases[0]!, ack: false },
      holdoutCases[1]!,
    ];
    const repairedCases: FixtureCase[] = [...trainCases, ...holdoutCases];

    const trainPath = path.join(secretDir, "SENTINEL_TRAIN_FILE_772.json");
    const holdoutPath = path.join(secretDir, "SENTINEL_HOLDOUT_FILE_772.json");
    const beforePath = path.join(secretDir, "SENTINEL_BEFORE_FILE_772.json");
    const afterPath = path.join(secretDir, "SENTINEL_AFTER_FILE_772.json");
    const configPath = path.join(secretDir, "SENTINEL_CONFIG_FILE_773.json");
    const outSummaryPath = path.join(secretDir, "SENTINEL_SUMMARY_FILE_774.md");

    writeFileSync(trainPath, buildLangfuseExport(trainCases, 1));
    writeFileSync(holdoutPath, buildLangfuseExport(holdoutCases, 2));
    writeFileSync(beforePath, buildLangfuseExport(incidentCases, 3));
    writeFileSync(afterPath, buildLangfuseExport(repairedCases, 4));
    writeFileSync(
      configPath,
      JSON.stringify(
        {
          version: 1,
          workspaceRoot: "/tmp/SENTINEL_WORKSPACE_779",
          toolAliases: { [privateToolName]: "tickets_route" },
          safeLiterals: ["SENTINEL_LITERAL_780"],
          tools: {
            tickets_lookup: { sideEffect: "read_only", verified: true },
            tickets_route: {
              sideEffect: "mutating",
              verified: true,
              allowedOrigins: ["https://sentinel-origin-781.internal"],
            },
          },
          pricing: {
            [privateModelName]: { inputPer1M: 2.0, outputPer1M: 8.0 },
          },
        },
        null,
        2,
      ),
    );

    const res = runHarness([
      "--train", trainPath,
      "--holdout", holdoutPath,
      "--before", beforePath,
      "--after", afterPath,
      "--selector-tag", "route-required",
      "--config", configPath,
      "--existing-tests", "pass",
      "--out-summary", outSummaryPath,
      "--json",
    ]);

    expect(res.status, res.stderr).toBe(0);
    const jsonOut = res.stdout;
    const parsed = JSON.parse(jsonOut) as ReplayJson;
    const mdOut = readFileSync(outSummaryPath, "utf8");

    expect(parsed.mode).toBe("byo");
    expect(parsed.synthetic).toBe(false);
    expect(parsed.classification).toBe("habaki-exclusive");
    expect(parsed.contract.customConfigUsed).toBe(true);
    expect(parsed.contract.writeTool).toBe("tickets_route");
    expect(parsed.before.violationKinds).toContain("outcome_failed");
    expect(parsed.after.provided).toBe(true);
    expect(parsed.after.passedCleanly).toBe(true);
    expect(parsed.after.completionRecoveryConfirmed).toBe(true);
    expect(parsed.after.completionTransition).toBe("3/4 -> 4/4");
    expect(parsed.after.baselineDiff?.passed).toBe(true);
    expect(parsed.estimatedCost.before.pricingBasis).toBe("custom");
    expect(parsed.estimatedCost.isEstimate).toBe(true);

    // File permissions must be strictly 0600 on POSIX
    if (process.platform !== "win32") {
      const mode = statSync(outSummaryPath).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    // Zero leaked sentinel paths, trace IDs, prompts, or private config secrets in EITHER JSON or Markdown
    const combinedOutput = `${jsonOut}\n${mdOut}`;
    for (const sentinel of [
      "SENTINEL_",
      "sentinel_private_write_782",
      "sentinel-model-783",
      "sentinel-origin-781",
      rootTmp,
      secretDir,
      trainPath,
      configPath,
      outSummaryPath,
    ]) {
      expect(combinedOutput).not.toContain(sentinel);
    }

    // Refuses to overwrite existing --out-summary file and preserves original content
    const originalBody = mdOut;
    const overwriteRes = runHarness([
      "--train", trainPath,
      "--holdout", holdoutPath,
      "--before", beforePath,
      "--selector-tag", "route-required",
      "--config", configPath,
      "--out-summary", outSummaryPath,
    ]);
    expect(overwriteRes.status).toBe(1);
    expect(overwriteRes.stderr).toMatch(/Refusing to overwrite/i);
    expect(overwriteRes.stderr).not.toContain("SENTINEL_");
    expect(readFileSync(outSummaryPath, "utf8")).toBe(originalBody);

    // Refuses to write through an existing symlink (even dangling)
    const danglingTarget = path.join(secretDir, "should-never-be-created.md");
    const symlinkSummary = path.join(secretDir, "summary-link.md");
    symlinkSync(danglingTarget, symlinkSummary);

    const symlinkRes = runHarness([
      "--train", trainPath,
      "--holdout", holdoutPath,
      "--before", beforePath,
      "--selector-tag", "route-required",
      "--config", configPath,
      "--out-summary", symlinkSummary,
    ]);
    expect(symlinkRes.status).toBe(1);
    expect(symlinkRes.stderr).toMatch(/symlink/i);
    expect(() => statSync(danglingTarget)).toThrow();
  }, 30_000);

  it("honestly classifies both-caught, unknown-baseline, unverified-catch, and enforces --max-total-usd", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "habaki-byo-classes-"));
    tmpDirs.push(tmp);

    const trainCases: FixtureCase[] = [
      { n: 1, reference: "C-1", ticketId: "TK-1", state: "submitted" },
      { n: 2, reference: "C-2", ticketId: "TK-2", state: "submitted" },
      { n: 3, reference: "C-3", ticketId: "TK-3", state: "submitted" },
    ];
    const holdoutCases: FixtureCase[] = [
      { n: 4, reference: "C-4", ticketId: "TK-4", state: "submitted" },
    ];
    const brokenCases: FixtureCase[] = [
      ...trainCases,
      { n: 4, reference: "C-4", ticketId: "TK-4", routedId: "TK-1", state: "submitted" },
    ];
    const timeoutCases: FixtureCase[] = [
      ...trainCases,
      { n: 4, reference: "C-4", ticketId: "TK-4", state: "submitted", routeError: "HTTP 504 Gateway Timeout" },
    ];

    const trainPath = path.join(tmp, "train.json");
    const holdoutPath = path.join(tmp, "holdout.json");
    const brokenPath = path.join(tmp, "broken.json");
    const timeoutPath = path.join(tmp, "timeout.json");
    const cleanPath = path.join(tmp, "clean.json");

    writeFileSync(trainPath, buildLangfuseExport(trainCases, 1));
    writeFileSync(holdoutPath, buildLangfuseExport(holdoutCases, 2));
    writeFileSync(brokenPath, buildLangfuseExport(brokenCases, 3));
    writeFileSync(timeoutPath, buildLangfuseExport(timeoutCases, 4));
    writeFileSync(cleanPath, buildLangfuseExport([...trainCases, ...holdoutCases], 5));

    // 1. both-caught
    const bothRes = runHarness([
      "--train", trainPath,
      "--holdout", holdoutPath,
      "--before", brokenPath,
      "--existing-tests", "fail",
      "--json",
    ]);
    expect(bothRes.status, bothRes.stderr).toBe(0);
    expect((JSON.parse(bothRes.stdout) as ReplayJson).classification).toBe("both-caught");

    // 2. unknown-baseline (default --existing-tests unknown)
    const unknownRes = runHarness([
      "--train", trainPath,
      "--holdout", holdoutPath,
      "--before", brokenPath,
      "--json",
    ]);
    expect(unknownRes.status, unknownRes.stderr).toBe(0);
    expect((JSON.parse(unknownRes.stdout) as ReplayJson).classification).toBe("unknown-baseline");

    // 3. unverified-catch (HTTP 504 timeout MUST NOT be inflated into habaki-exclusive even if --existing-tests pass)
    const timeoutRes = runHarness([
      "--train", trainPath,
      "--holdout", holdoutPath,
      "--before", timeoutPath,
      "--existing-tests", "pass",
      "--json",
    ]);
    expect(timeoutRes.status, timeoutRes.stderr).toBe(0);
    const timeoutJson = JSON.parse(timeoutRes.stdout) as ReplayJson;
    expect(timeoutJson.classification).toBe("unverified-catch");
    expect(timeoutJson.before.outcomes?.unverified).toBe(1);
    expect(timeoutJson.before.outcomes?.reasons).toMatchObject({ outcome_timeout: 1 });

    // 4. --max-total-usd cap enforcement triggers total_budget_exceeded on baselineDiff
    const capRes = runHarness([
      "--train", trainPath,
      "--holdout", holdoutPath,
      "--before", brokenPath,
      "--after", cleanPath,
      "--existing-tests", "pass",
      "--max-total-usd", "0.01",
      "--json",
    ]);
    expect(capRes.status, capRes.stderr).toBe(0);
    const capJson = JSON.parse(capRes.stdout) as ReplayJson;
    expect(capJson.after.baselineDiff?.passed).toBe(false);
    expect(capJson.after.baselineDiff?.efficiencyRegressions).toContain("total_budget_exceeded");
  }, 30_000);

  it("keeps incident-replay.mjs and pilot docs completely excluded from the npm tarball", () => {
    const raw = execFileSync("npm", ["pack", "--dry-run", "--json", "--offline", "--ignore-scripts"], {
      encoding: "utf8",
      env: { ...process.env, npm_config_update_notifier: "false" },
    });
    const parsed = JSON.parse(raw) as
      | Array<{ files?: Array<{ path: string }> }>
      | Record<string, { files?: Array<{ path: string }> }>;
    const packEntries = Array.isArray(parsed) ? parsed : Object.values(parsed);
    const packedPaths = new Set((packEntries[0]?.files ?? []).map((f) => f.path));

    expect(packedPaths.has("dist/cli.js"), "expected dist/cli.js in npm pack output").toBe(true);
    for (const excluded of [
      "examples/pilot/incident-replay.mjs",
      "docs/incident-replay-guide.md",
      "launch/archive/pilot-kit.md",
      "launch/archive/pilot-playbook.md",
      "test/incident-replay.test.ts",
    ]) {
      expect(packedPaths.has(excluded), `${excluded} must be excluded from npm tarball`).toBe(false);
    }
  });

  it("keeps the replay guide on the pinned version, its checksum and a pinned package", () => {
    const guide = readFileSync(path.resolve("docs/incident-replay-guide.md"), "utf8");
    expect(guide).toContain(`habaki-${HABAKI_VERSION}.tgz`);
    expect(guide).toMatch(/SHA-256/i);
    expect(guide).not.toMatch(/\b(?:npx|npm (?:install|i|exec))\s+(?:-\S+\s+)*["']?habaki\b(?!@\d)/);
  });
});
