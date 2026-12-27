import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import type { HabakiConfig } from "../src/config.js";
import { readContractFile } from "../src/emit/contract.js";
import { readScanReport } from "../src/emit/report.js";
import type { RawTraceBundle } from "../src/ingest/normalizer.js";

const tmpDirs: string[] = [];

afterEach(async () => {
  while (tmpDirs.length > 0) {
    await rm(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function buildPrTriageTraces(): RawTraceBundle[] {
  return [1, 2, 3, 4].map((n) => {
    const tid = `00000000-0000-4000-8000-00000000aa0${n}`;
    const pr = String(500 + n);
    const issueId = `ENG-${100 + n}`;
    return {
      traceId: tid,
      tags: ["pr-triage"],
      timestamp: `2026-12-09T0${n}:00:00.000Z`,
      input: { command: "/triage-pr", pr },
      output: "Triage complete",
      observations: [
        {
          id: `root-${n}`,
          traceId: tid,
          parentObservationId: null,
          isRootObservation: true,
          type: "SPAN",
          name: "pr_triage",
          startTime: `2026-12-09T0${n}:00:00.000Z`,
          endTime: `2026-12-09T0${n}:00:18.000Z`,
        },
        {
          id: `t1-${n}`,
          traceId: tid,
          parentObservationId: `root-${n}`,
          type: "TOOL",
          name: "Bash",
          startTime: `2026-12-09T0${n}:00:01.000Z`,
          endTime: `2026-12-09T0${n}:00:01.600Z`,
          input: { command: `gh pr view ${pr} --json title,state -R acme/core` },
          output: { title: `Fix bug ${n}`, state: "OPEN", issueId },
          metadata: { turnIndex: 0 },
        },
        {
          id: `t2-${n}`,
          traceId: tid,
          parentObservationId: `root-${n}`,
          type: "TOOL",
          name: "mcp__linear__get_issue",
          startTime: `2026-12-09T0${n}:00:04.000Z`,
          endTime: `2026-12-09T0${n}:00:04.500Z`,
          input: { id: issueId },
          output: { id: issueId, priority: "high" },
          metadata: { turnIndex: 1, parallelGroupId: `p-${n}` },
        },
        {
          id: `t3-${n}`,
          traceId: tid,
          parentObservationId: `root-${n}`,
          type: "TOOL",
          name: "mcp__github__list_reviews",
          startTime: `2026-12-09T0${n}:00:04.000Z`,
          endTime: `2026-12-09T0${n}:00:04.400Z`,
          input: { pr },
          output: { reviews: [{ state: "APPROVED" }] },
          metadata: { turnIndex: 1, parallelGroupId: `p-${n}` },
        },
      ],
    };
  });
}

function buildGuardedWriteOpsTraces(opts?: {
  dropRead?: boolean;
  wrongOppId?: boolean;
  renameOutputField?: boolean;
  injectUnapprovedTool?: boolean;
  injectRepeatLoop?: boolean;
}): RawTraceBundle[] {
  return [1, 2, 3, 4].map((n) => {
    const tid = `00000000-0000-4000-8000-00000000bb0${n}`;
    const acctId = `001ACCT0000${n}`;
    const oppId = `006OPP0000${n}`;
    const obs: RawTraceBundle["observations"] = [
      {
        id: `root-${n}`,
        traceId: tid,
        parentObservationId: null,
        isRootObservation: true,
        type: "SPAN",
        name: "deal_update",
        startTime: `2026-12-09T1${n}:00:00.000Z`,
        endTime: `2026-12-09T1${n}:00:25.000Z`,
      },
    ];

    if (!opts?.dropRead) {
      // Polymorphic call 1: Account lookup
      obs.push({
        id: `sf1-${n}`,
        traceId: tid,
        parentObservationId: `root-${n}`,
        type: "TOOL",
        name: "salesforce_query",
        startTime: `2026-12-09T1${n}:00:01.000Z`,
        endTime: `2026-12-09T1${n}:00:01.800Z`,
        input: { entity: "Account", accountId: acctId },
        output: { accountId: acctId, ownerName: "secret-rep@acme.example" },
        metadata: { turnIndex: 0 },
      });
      // Polymorphic call 2: Opportunity lookup (different output schema from Account!)
      obs.push({
        id: `sf2-${n}`,
        traceId: tid,
        parentObservationId: `root-${n}`,
        type: "TOOL",
        name: "salesforce_query",
        startTime: `2026-12-09T1${n}:00:03.000Z`,
        endTime: `2026-12-09T1${n}:00:03.900Z`,
        input: { entity: "Opportunity", accountId: acctId },
        output: opts?.renameOutputField
          ? { opp_id_renamed: oppId, stage: "Discovery" }
          : { opportunityId: oppId, stage: "Discovery" },
        metadata: { turnIndex: 1 },
      });
    }

    if (opts?.injectRepeatLoop) {
      // Exact duplicate non-error call to salesforce_query
      obs.push({
        id: `sf2-dup-${n}`,
        traceId: tid,
        parentObservationId: `root-${n}`,
        type: "TOOL",
        name: "salesforce_query",
        startTime: `2026-12-09T1${n}:00:04.100Z`,
        endTime: `2026-12-09T1${n}:00:04.400Z`,
        input: { entity: "Opportunity", accountId: acctId },
        output: { opportunityId: oppId, stage: "Discovery" },
        metadata: { turnIndex: 2 },
      });
    }

    if (opts?.injectUnapprovedTool) {
      obs.push({
        id: `surprise-${n}`,
        traceId: tid,
        parentObservationId: `root-${n}`,
        type: "TOOL",
        name: "slack_delete_channel",
        startTime: `2026-12-09T1${n}:00:05.000Z`,
        endTime: `2026-12-09T1${n}:00:05.200Z`,
        input: { channel: "C999" },
        output: { ok: true },
        metadata: { turnIndex: 3 },
      });
    }

    obs.push({
      id: `write-${n}`,
      traceId: tid,
      parentObservationId: `root-${n}`,
      type: "TOOL",
      name: "salesforce_update_opportunity",
      startTime: `2026-12-09T1${n}:00:06.000Z`,
      endTime: `2026-12-09T1${n}:00:06.600Z`,
      input: {
        opportunityId: opts?.wrongOppId ? "006HALLUCINATED" : oppId,
        stage: "Qualified",
      },
      output: { updated: true },
      metadata: { turnIndex: 4 },
    });

    return {
      traceId: tid,
      tags: ["deal-update"],
      timestamp: `2026-12-09T1${n}:00:00.000Z`,
      input: { accountId: acctId },
      output: { ok: true },
      observations: obs,
    };
  });
}

describe("End-to-End Hardening Lifecycle (scan -> init-config -> verify -> blueprint -> contract -> check -> diff -> html)", () => {
  it("promotes a verified read-only parallel workflow from manual_guards_required to auto_compilable_read_only across the full CLI loop", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "habaki-lifecycle-ro-"));
    tmpDirs.push(tmp);

    const tracesPath = path.join(tmp, "pr-triage.json");
    const reportV1Path = path.join(tmp, "report-v1.json");
    const configPath = path.join(tmp, "habaki.config.json");
    const reportV2Path = path.join(tmp, "report-v2.json");
    const htmlV2Path = path.join(tmp, "report-v2.html");
    const blueprintDir = path.join(tmp, "bp");
    const contractPath = path.join(tmp, "contracts.schema.json");
    const diffPath = path.join(tmp, "diff.md");

    await writeFile(tracesPath, JSON.stringify(buildPrTriageTraces()), "utf8");

    // 1. Initial zero-config scan -> default-closed manual_guards_required
    expect(await runCli(["scan", "--file", tracesPath, "--offline", "--out", reportV1Path])).toBe(0);
    const rep1 = await readScanReport(reportV1Path);
    expect(rep1.clusters).toHaveLength(1);
    expect(rep1.clusters[0]!.enforcedTier).toBe("manual_guards_required");
    expect(rep1.clusters[0]!.canonicalSkeleton).toEqual([
      "cli:gh:pr:view",
      "par(mcp__github__list_reviews,mcp__linear__get_issue)",
    ]);

    // 2. Scaffold habaki.config.json (must default-close every tool with verified: false)
    expect(await runCli(["init-config", "--from-report", reportV1Path, "--out", configPath])).toBe(0);
    const cfg = JSON.parse(await readFile(configPath, "utf8")) as HabakiConfig;
    for (const entry of Object.values(cfg.tools)) {
      expect(entry.verified).toBe(false);
    }

    // 3. Human verifies all three read-only tools -> re-scan promotes to auto_compilable_read_only
    cfg.tools["cli:gh:pr:view"] = { sideEffect: "read_only", verified: true, taintSource: true };
    cfg.tools["mcp__linear__get_issue"] = { sideEffect: "read_only", verified: true };
    cfg.tools["mcp__github__list_reviews"] = { sideEffect: "read_only", verified: true };
    await writeFile(configPath, JSON.stringify(cfg, null, 2), "utf8");

    expect(
      await runCli([
        "scan",
        "--file",
        tracesPath,
        "--config",
        configPath,
        "--offline",
        "--out",
        reportV2Path,
        "--html",
        htmlV2Path,
      ]),
    ).toBe(0);
    const rep2 = await readScanReport(reportV2Path);
    const cluster = rep2.clusters[0]!;
    expect(cluster.enforcedTier).toBe("auto_compilable_read_only");

    // 4. Inspect, Blueprint, Contract, Check, Diff
    expect(await runCli(["inspect", cluster.clusterId, "--report", reportV2Path])).toBe(0);
    expect(await runCli(["blueprint", cluster.clusterId, "--report", reportV2Path, "--out", blueprintDir])).toBe(0);
    const bpText = await readFile(path.join(blueprintDir, "BLUEPRINT.md"), "utf8");
    expect(bpText).toContain("`auto_compilable_read_only`");
    expect(bpText).toContain("Stage 1: Run verified reads and loops in code");
    expect(bpText).toContain("cli:gh:pr:view");
    expect(bpText).not.toContain("acme/core");

    expect(
      await runCli([
        "contract",
        cluster.clusterId,
        "--report",
        reportV2Path,
        "--config",
        configPath,
        "--selector-tag",
        "pr-triage",
        "--out",
        contractPath,
      ]),
    ).toBe(0);
    expect(
      await runCli([
        "check",
        "--contract",
        contractPath,
        "--file",
        tracesPath,
        "--config",
        configPath,
        "--offline",
        "--strict-warnings",
      ]),
    ).toBe(0);

    expect(
      await runCli([
        "diff",
        reportV1Path,
        reportV2Path,
        "--format",
        "markdown",
        "--fail-on-regression",
        "--out",
        diffPath,
      ]),
    ).toBe(0);
    const diffMd = await readFile(diffPath, "utf8");
    expect(diffMd).toContain("`manual_guards_required` → `auto_compilable_read_only`");
    expect(await readFile(htmlV2Path, "utf8")).toContain("auto_compilable_read_only");
  });

  it("enforces guarded write contracts on polymorphic multi-call read workflows and catches all 5 CI regressions with zero PII leakage", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "habaki-lifecycle-write-"));
    tmpDirs.push(tmp);

    const baselinePath = path.join(tmp, "baseline.json");
    const reportPath = path.join(tmp, "report.json");
    const configPath = path.join(tmp, "habaki.config.json");
    const contractPath = path.join(tmp, "contracts.schema.json");
    const blueprintPath = path.join(tmp, "BLUEPRINT.md");
    const htmlPath = path.join(tmp, "report.html");

    await writeFile(baselinePath, JSON.stringify(buildGuardedWriteOpsTraces()), "utf8");

    expect(await runCli(["scan", "--file", baselinePath, "--offline", "--out", reportPath])).toBe(0);
    expect(await runCli(["init-config", "--from-report", reportPath, "--out", configPath])).toBe(0);

    const cfg = JSON.parse(await readFile(configPath, "utf8")) as HabakiConfig;
    cfg.tools["salesforce_query"] = { sideEffect: "read_only", verified: true };
    cfg.tools["salesforce_update_opportunity"] = { sideEffect: "mutating", verified: true };
    await writeFile(configPath, JSON.stringify(cfg, null, 2), "utf8");

    // Re-scan with verified config & emit blueprint + contract + html
    expect(
      await runCli([
        "scan",
        "--file",
        baselinePath,
        "--config",
        configPath,
        "--offline",
        "--out",
        reportPath,
        "--html",
        htmlPath,
      ]),
    ).toBe(0);
    const report = await readScanReport(reportPath);
    const cluster = report.clusters[0]!;
    expect(cluster.enforcedTier).toBe("manual_guards_required"); // mutating write MUST keep manual_guards_required!

    expect(await runCli(["blueprint", cluster.clusterId, "--report", reportPath, "--out", blueprintPath])).toBe(0);
    expect(
      await runCli([
        "contract",
        cluster.clusterId,
        "--report",
        reportPath,
        "--config",
        configPath,
        "--out",
        contractPath,
      ]),
    ).toBe(0);

    const contractFile = await readContractFile(contractPath);
    const wf = contractFile.contracts[0]!;
    expect(
      wf.hardInvariants.writePreconditions.some(
        (r) =>
          r.writeTool === "salesforce_update_opportunity" &&
          r.requiredReadTool === "salesforce_query" &&
          r.correlatedArgPath === "opportunityId",
      ),
    ).toBe(true);

    // Clean baseline passes even though salesforce_query is called twice with different schemas (Account + Opportunity)!
    expect(
      await runCli(["check", "--contract", contractPath, "--file", baselinePath, "--config", configPath, "--offline"]),
    ).toBe(0);

    // All 5 intentional regressions MUST fail CI with exit code 1
    const regressions: Array<{ name: string; opts: Parameters<typeof buildGuardedWriteOpsTraces>[0]; expectedKind: string }> = [
      { name: "drop-read", opts: { dropRead: true }, expectedKind: "write_precondition_missing" },
      { name: "wrong-opp", opts: { wrongOppId: true }, expectedKind: "write_precondition_uncorrelated" },
      { name: "schema-drift", opts: { renameOutputField: true }, expectedKind: "consumer_output_path_missing" },
      { name: "unapproved", opts: { injectUnapprovedTool: true }, expectedKind: "unapproved_tool" },
      { name: "repeat-loop", opts: { injectRepeatLoop: true }, expectedKind: "repeat_loop_violation" },
    ];

    for (const reg of regressions) {
      const regFile = path.join(tmp, `${reg.name}.json`);
      const checkOut = path.join(tmp, `check-${reg.name}.json`);
      await writeFile(regFile, JSON.stringify(buildGuardedWriteOpsTraces(reg.opts)), "utf8");
      const code = await runCli([
        "check",
        "--contract",
        contractPath,
        "--file",
        regFile,
        "--config",
        configPath,
        "--offline",
        "--format",
        "json",
        "--out",
        checkOut,
      ]);
      expect(code, `expected regression ${reg.name} to fail with exit 1`).toBe(1);
      const checkJson = await readFile(checkOut, "utf8");
      expect(checkJson, `expected ${reg.expectedKind} in ${reg.name}`).toContain(reg.expectedKind);
      expect(checkJson).not.toContain("secret-rep@acme.example");
      expect(checkJson).not.toContain("006HALLUCINATED");
    }

    // Zero PII in EVERY emitted artifact
    for (const p of [reportPath, configPath, contractPath, blueprintPath, htmlPath]) {
      const content = await readFile(p, "utf8");
      expect(content, `${p} leaked email`).not.toContain("secret-rep@acme.example");
      expect(content, `${p} leaked accountId`).not.toContain("001ACCT00001");
      expect(content, `${p} leaked oppId`).not.toContain("006OPP00001");
    }
  });
});
