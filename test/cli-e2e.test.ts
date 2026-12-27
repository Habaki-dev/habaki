import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { readScanReport } from "../src/emit/report.js";
import { loadHabakiConfig } from "../src/config.js";

const tmpDirs: string[] = [];

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("End-to-End CLI: scan -> init-config -> inspect -> blueprint", () => {
  it("runs the full v0.1 workflow offline and produces PII-free artifacts", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "habaki-e2e-"));
    tmpDirs.push(tmp);

    const fixturePath = path.resolve("test/fixtures/multi-provider-routines.json");
    const reportPath = path.join(tmp, "report.json");
    const configPath = path.join(tmp, "habaki.config.json");
    const blueprintDir = path.join(tmp, "blueprints", "nightly-pr");

    // 1. scan --file --offline
    const scanCode = await runCli(["scan", "--file", fixturePath, "--offline", "--out", reportPath]);
    expect(scanCode).toBe(0);

    const report = await readScanReport(reportPath);
    expect(report.summary.tracesClosed).toBe(3);
    expect(report.clusters).toHaveLength(1);
    const cluster = report.clusters[0]!;
    expect(cluster.canonicalSkeleton).toEqual([
      "cli:gh:pr:view",
      "mcp__linear__get_issue",
      "mcp__slack__post_message",
    ]);
    // Unverified tools on Day 1 -> enforced manual_guards_required, BUT projected latency drop is already computed!
    expect(cluster.enforcedTier).toBe("manual_guards_required");
    expect(cluster.latency.projectedLatencyDropPct).not.toBeNull();
    expect(cluster.latency.projectedLatencyDropPct!).toBeGreaterThan(50);

    // Verify def-use mined `prNumber` from rootInput and `issueId` from slot_1 -> slot_2!
    const slot1PrArg = cluster.slots[0]!.bindings.find((b) => b.argPath === "arg0");
    expect(slot1PrArg?.kind).toBe("run_input");
    expect(slot1PrArg?.status).toBe("deterministic");

    const slot2IdArg = cluster.slots[1]!.bindings.find((b) => b.argPath === "id");
    expect(slot2IdArg?.kind).toBe("copied_output");
    expect(slot2IdArg?.sourceSlotId).toBe("slot_1");
    expect(slot2IdArg?.sourcePath).toBe("$.issueId");

    // 2. init-config --from-report
    const initCode = await runCli(["init-config", "--from-report", reportPath, "--out", configPath]);
    expect(initCode).toBe(0);

    const generatedCfg = await loadHabakiConfig(configPath);
    expect(Object.keys(generatedCfg.tools).sort()).toEqual([
      "cli:gh:pr:view",
      "mcp__linear__get_issue",
      "mcp__slack__post_message",
    ]);
    // Every entry MUST start default-closed verified: false!
    for (const entry of Object.values(generatedCfg.tools)) {
      expect(entry.verified).toBe(false);
      expect(entry.sideEffect).toBe("unknown");
    }

    // 3. inspect <clusterId>
    const inspectCode = await runCli(["inspect", cluster.clusterId, "--report", reportPath]);
    expect(inspectCode).toBe(0);

    // 4. blueprint <clusterId> --out <dir> -> writes <dir>/BLUEPRINT.md
    const bpCode = await runCli(["blueprint", cluster.clusterId, "--report", reportPath, "--out", blueprintDir]);
    expect(bpCode).toBe(0);

    const bpText = await readFile(path.join(blueprintDir, "BLUEPRINT.md"), "utf8");
    expect(bpText).toContain(`Cluster \`${cluster.clusterId}\``);
    expect(bpText).toContain("mcp__linear__get_issue");
    // Private Slack channel ID MUST be parameterized, NEVER leaked verbatim!
    expect(bpText).not.toContain("C08PRIVTRIAGE");
    expect(bpText).toContain("${CONST_CHANNEL_");
  });

  it("refuses --offline --langfuse and refuses credentials passed on CLI flags", async () => {
    expect(await runCli(["scan", "--offline", "--langfuse"])).toBe(1);
    expect(await runCli(["scan", "--langfuse", "--secret-key=sk-lf-leak"])).toBe(1);
  });
});
