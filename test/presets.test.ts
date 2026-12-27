import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { HabakiConfigSchema, loadHabakiConfig } from "../src/config.js";
import { buildInitConfig } from "../src/emit/init-config.js";
import { readScanReport } from "../src/emit/report.js";
import type { ScanReport } from "../src/ir/workflow.js";
import {
  ATOMIC_POLICY_PRESET_NAMES,
  buildPresetTools,
  detectPresetNamesFromReport,
  formatPresetList,
  parsePresetNames,
} from "../src/presets.js";

const tmpDirs: string[] = [];

afterEach(async () => {
  while (tmpDirs.length > 0) {
    await rm(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function makeSyntheticClaudeReport(): ScanReport {
  return {
    schemaVersion: 1,
    generatedAt: "2026-12-09T12:00:00.000Z",
    source: "claude_code",
    summary: {
      tracesScanned: 3,
      tracesClosed: 3,
      tracesSkippedInFlight: 0,
      telemetryMode: "full_io",
      clustersFound: 1,
      unclusteredTraces: 0,
      quarantinedTraces: 0,
      truncationCount: 0,
    },
    toolsObserved: [
      {
        canonicalToolKey: "Grep",
        callCount: 6,
        errorCount: 0,
        totalBytes: 2400,
        p50Bytes: 400,
        p95Bytes: 500,
        p50Ms: 40,
        p95Ms: 80,
        policy: { sideEffect: "unknown", verified: false },
        advisoryHints: [],
      },
      {
        canonicalToolKey: "Read",
        callCount: 3,
        errorCount: 0,
        totalBytes: 6000,
        p50Bytes: 2000,
        p95Bytes: 2400,
        p50Ms: 20,
        p95Ms: 35,
        policy: { sideEffect: "unknown", verified: false },
        advisoryHints: [],
      },
      {
        canonicalToolKey: "mcp__github__get_pull_request",
        callCount: 3,
        errorCount: 0,
        totalBytes: 4500,
        p50Bytes: 1500,
        p95Bytes: 1800,
        p50Ms: 250,
        p95Ms: 420,
        policy: { sideEffect: "unknown", verified: false },
        advisoryHints: [],
      },
      {
        canonicalToolKey: "custom_internal_deployer",
        callCount: 2,
        errorCount: 0,
        totalBytes: 300,
        p50Bytes: 150,
        p95Bytes: 160,
        p50Ms: 500,
        p95Ms: 600,
        policy: { sideEffect: "unknown", verified: false },
        advisoryHints: [],
      },
    ],
    bloatHotspots: [],
    toolReliabilityHotspots: [],
    empiricalSecurityFindings: [],
    clusters: [],
  };
}

describe("Built-in Tool Policy Presets (habaki init --preset)", () => {
  it("validates every built-in preset against HabakiConfigSchema and expands 'all' cleanly", () => {
    for (const preset of ATOMIC_POLICY_PRESET_NAMES) {
      const { appliedPresets, tools } = buildPresetTools([preset]);
      expect(appliedPresets).toEqual([preset]);
      expect(Object.keys(tools).length).toBeGreaterThan(10);
      const parsed = HabakiConfigSchema.parse({ version: 1, tools });
      expect(Object.keys(parsed.tools).length).toBe(Object.keys(tools).length);
    }

    const allRes = buildPresetTools(["all"]);
    expect(allRes.appliedPresets).toHaveLength(ATOMIC_POLICY_PRESET_NAMES.length);
    expect(allRes.tools["Read"]).toEqual({ sideEffect: "read_only", verified: true });
    expect(allRes.tools["Bash"]).toEqual({ sideEffect: "mutating", verified: true });
    expect(allRes.tools["exec_command"]).toEqual({ sideEffect: "mutating", verified: true });
    expect(allRes.tools["cli:git:status"]).toEqual({ sideEffect: "read_only", verified: true });
    expect(allRes.tools["mcp__github__get_pull_request"]?.sideEffect).toBe("read_only");
    expect(allRes.tools["mcp__github__create_pull_request"]?.sideEffect).toBe("mutating");

    expect(parsePresetNames("claude-code, mcp-common")).toEqual(["claude-code", "mcp-common"]);
    expect(() => parsePresetNames("nonexistent")).toThrow(/Unknown preset/);
    expect(formatPresetList()).toContain("claude-code");
    expect(formatPresetList()).toContain("mcp-common");
  });

  it("auto-detects presets from a report, keeps unseen custom tools verified: false, and honors --merge overrides", () => {
    const report = makeSyntheticClaudeReport();
    expect(detectPresetNamesFromReport(report)).toEqual(["claude-code", "mcp-common"]);

    const existing = HabakiConfigSchema.parse({
      version: 1,
      workspaceRoot: "/workspace/app",
      tools: {
        // Explicit user override: must win over claude-code preset
        WebFetch: { sideEffect: "mutating", verified: true },
      },
    });

    const res = buildInitConfig({
      report,
      existing,
      autoDetectPresets: true,
    });

    expect(res.appliedPresets).toEqual(["claude-code", "mcp-common"]);
    expect(res.config.workspaceRoot).toBe("/workspace/app");
    // Preset entries applied
    expect(res.config.tools["Grep"]).toEqual({ sideEffect: "read_only", verified: true });
    expect(res.config.tools["Read"]).toEqual({ sideEffect: "read_only", verified: true });
    expect(res.config.tools["Bash"]).toEqual({ sideEffect: "mutating", verified: true });
    expect(res.config.tools["mcp__github__get_pull_request"]).toEqual({
      sideEffect: "read_only",
      verified: true,
      taintSource: true,
    });
    // Existing user override preserved
    expect(res.config.tools["WebFetch"]).toEqual({ sideEffect: "mutating", verified: true });
    // Custom unseen tool MUST remain default-closed verified: false!
    expect(res.config.tools["custom_internal_deployer"]).toEqual({
      sideEffect: "unknown",
      verified: false,
    });
    expect(res.unverifiedCount).toBe(1);
    expect(res.advisoryNotes.some((n) => n.includes("custom_internal_deployer"))).toBe(true);
  });

  it("promotes a read-only Claude Code workflow from manual_guards_required to auto_compilable_read_only via CLI habaki init --preset", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "habaki-presets-cli-"));
    tmpDirs.push(tmp);

    const sessionsDir = path.join(tmp, "claude-sessions");
    const traceFile = path.join(tmp, "claude-runs.json");
    const report1Path = path.join(tmp, "report-before.json");
    const report2Path = path.join(tmp, "report-after.json");
    const configPath = path.join(tmp, "habaki.config.json");

    // 3 identical deterministic read-only Claude Code runs (Grep -> Read -> StructuredOutput)
    const traces = [1, 2, 3].map((i) => ({
      traceId: `00000000-0000-4000-8000-00000000090${i}`,
      name: "code-lookup",
      input: { symbol: `Handler${i}` },
      observations: [
        {
          id: `g-${i}-1`,
          traceId: `00000000-0000-4000-8000-00000000090${i}`,
          type: "GENERATION",
          startTime: `2026-12-09T10:0${i}:00.000Z`,
          endTime: `2026-12-09T10:0${i}:01.000Z`,
        },
        {
          id: `t-${i}-1`,
          traceId: `00000000-0000-4000-8000-00000000090${i}`,
          type: "TOOL",
          name: "Grep",
          startTime: `2026-12-09T10:0${i}:01.000Z`,
          endTime: `2026-12-09T10:0${i}:01.050Z`,
          input: { pattern: `Handler${i}`, output_mode: "files_with_matches" },
          output: { files: [`src/h${i}.ts`] },
        },
        {
          id: `t-${i}-2`,
          traceId: `00000000-0000-4000-8000-00000000090${i}`,
          type: "TOOL",
          name: "Read",
          startTime: `2026-12-09T10:0${i}:02.000Z`,
          endTime: `2026-12-09T10:0${i}:02.040Z`,
          input: { file_path: `src/h${i}.ts` },
          output: { content: `export function Handler${i}() {}` },
        },
        {
          id: `t-${i}-3`,
          traceId: `00000000-0000-4000-8000-00000000090${i}`,
          type: "TOOL",
          name: "StructuredOutput",
          startTime: `2026-12-09T10:0${i}:03.000Z`,
          endTime: `2026-12-09T10:0${i}:03.010Z`,
          input: { matchedFile: `src/h${i}.ts`, format: "json" },
          output: { ok: true },
        },
      ],
    }));
    await writeFile(traceFile, JSON.stringify(traces, null, 2), "utf8");
    void sessionsDir;

    // 1. Scan without config -> manual_guards_required (3 unverified slots)
    expect(await runCli(["scan", "--file", traceFile, "--offline", "--out", report1Path])).toBe(0);
    const before = await readScanReport(report1Path);
    expect(before.clusters).toHaveLength(1);
    expect(before.clusters[0]!.enforcedTier).toBe("manual_guards_required");

    // 2. habaki init --preset auto --from-report -> auto-detects claude-code!
    expect(
      await runCli(["init", "--preset", "auto", "--from-report", report1Path, "--out", configPath]),
    ).toBe(0);
    const cfg = await loadHabakiConfig(configPath);
    expect(cfg.tools["Grep"]).toEqual({ sideEffect: "read_only", verified: true });
    expect(cfg.tools["Read"]).toEqual({ sideEffect: "read_only", verified: true });
    expect(cfg.tools["StructuredOutput"]).toEqual({ sideEffect: "read_only", verified: true });

    // 3. Re-scan with generated preset config -> promotes cleanly to auto_compilable_read_only!
    expect(
      await runCli([
        "scan",
        "--file",
        traceFile,
        "--config",
        configPath,
        "--offline",
        "--out",
        report2Path,
      ]),
    ).toBe(0);
    const after = await readScanReport(report2Path);
    expect(after.clusters).toHaveLength(1);
    expect(after.clusters[0]!.enforcedTier).toBe("auto_compilable_read_only");

    // 4. Standalone --preset without report & --list-presets & validation checks
    const standaloneCfgPath = path.join(tmp, "codex-only.json");
    expect(await runCli(["init", "--preset", "codex", "--out", standaloneCfgPath])).toBe(0);
    const codexRaw = JSON.parse(await readFile(standaloneCfgPath, "utf8")) as { tools: Record<string, unknown> };
    expect(codexRaw.tools["exec_command"]).toBeDefined();
    expect(await runCli(["init", "--list-presets"])).toBe(0);
    expect(await runCli(["init", "--preset", "auto"])).toBe(1);
    expect(await runCli(["init", "--preset", "bogus"])).toBe(1);
  });
});
