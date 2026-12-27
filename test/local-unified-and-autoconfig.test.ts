import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { analyzeTraces } from "../src/analyze/pipeline.js";
import { emptyConfig, resolveHabakiConfig } from "../src/config.js";
import { formatScanSummary, readScanReport } from "../src/emit/report.js";
import {
  ALL_LOCAL_AGENT_SOURCES,
  loadTracesFromAllLocalAgents,
  parseLocalAgentList,
} from "../src/ingest/local-all.js";
import { detectPresetNamesFromReport } from "../src/presets.js";

const execFileAsync = promisify(execFile);
const tmpDirs: string[] = [];

afterEach(async () => {
  while (tmpDirs.length > 0) {
    await rm(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

async function seedClaudeAndCodexProfiles(root: string): Promise<{
  claudeRoot: string;
  codexRoot: string;
}> {
  const claudeRoot = path.join(root, ".claude-test");
  const claudeProj = path.join(claudeRoot, "projects", "demo-app");
  await mkdir(claudeProj, { recursive: true });
  const claudeLines = [
    JSON.stringify({
      type: "user",
      sessionId: "claude-s1",
      cwd: "/workspace/demo-app",
      timestamp: "2026-12-08T10:00:00.000Z",
      message: { role: "user", content: "Check git status" },
    }),
    JSON.stringify({
      type: "assistant",
      sessionId: "claude-s1",
      timestamp: "2026-12-08T10:00:01.000Z",
      message: {
        role: "assistant",
        model: "claude-sonnet-4-20250514",
        usage: { input_tokens: 1000, cache_read_input_tokens: 4000, output_tokens: 200 },
        content: [
          { type: "tool_use", id: "tu-1", name: "Bash", input: { command: "git status --short" } },
        ],
      },
    }),
    JSON.stringify({
      type: "user",
      sessionId: "claude-s1",
      timestamp: "2026-12-08T10:00:01.200Z",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tu-1", content: " M README.md" }],
      },
    }),
  ];
  await writeFile(path.join(claudeProj, "session-1.jsonl"), claudeLines.join("\n") + "\n", "utf8");

  const codexRoot = path.join(root, ".codex-test");
  const codexSessDir = path.join(codexRoot, "sessions", "2026", "12", "08");
  await mkdir(codexSessDir, { recursive: true });
  const codexLines = [
    JSON.stringify({
      timestamp: "2026-12-08T11:00:00.000Z",
      type: "session_meta",
      payload: { id: "codex-s1", cwd: "/workspace/demo-app" },
    }),
    JSON.stringify({
      timestamp: "2026-12-08T11:00:00.100Z",
      type: "turn_context",
      payload: { model: "gpt-5-codex" },
    }),
    JSON.stringify({
      timestamp: "2026-12-08T11:00:00.200Z",
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Show git diff" }] },
    }),
    JSON.stringify({
      timestamp: "2026-12-08T11:00:01.000Z",
      type: "response_item",
      payload: {
        type: "function_call",
        call_id: "cx-1",
        name: "exec_command",
        arguments: JSON.stringify({ cmd: "git diff --stat | head -n 20" }),
      },
    }),
    JSON.stringify({
      timestamp: "2026-12-08T11:00:01.400Z",
      type: "response_item",
      payload: {
        type: "function_call_output",
        call_id: "cx-1",
        output: " README.md | 2 +-\n",
      },
    }),
    JSON.stringify({
      timestamp: "2026-12-08T11:00:02.000Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: {
            input_tokens: 5000,
            cached_input_tokens: 3000,
            output_tokens: 300,
          },
        },
      },
    }),
  ];
  await writeFile(path.join(codexSessDir, "rollout-1.jsonl"), codexLines.join("\n") + "\n", "utf8");

  return { claudeRoot, codexRoot };
}

describe("Unified Local Multi-Agent Scan (--local) & Auto-Config Detection", () => {
  it("probes all local agents gracefully, combines Claude + Codex traces with byAgentSource & cost breakdowns, and auto-detects presets", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "habaki-local-all-"));
    tmpDirs.push(tmp);
    const { claudeRoot, codexRoot } = await seedClaudeAndCodexProfiles(tmp);

    expect(parseLocalAgentList("claude-code, codex, cursor")).toEqual([
      "claude_code",
      "codex",
      "cursor",
    ]);
    expect(() => parseLocalAgentList("unknown-agent")).toThrow(/Unknown agent/);

    const loaded = await loadTracesFromAllLocalAgents(
      {
        rootOverrides: {
          ...Object.fromEntries(ALL_LOCAL_AGENT_SOURCES.map(agent => [agent, path.join(tmp, "missing-" + agent)])),
          claude_code: claudeRoot,
          codex: codexRoot,
        },
        nowMs: Date.parse("2026-12-09T12:00:00.000Z"),
      },
      emptyConfig(),
    );

    expect(loaded.traces).toHaveLength(2);
    expect(loaded.loadedByAgent).toEqual({ claude_code: 1, codex: 1 });

    const report = analyzeTraces(loaded.traces, {
      source: "local",
      config: emptyConfig(),
      minRuns: 2,
    });
    expect(report.source).toBe("local");
    expect(report.summary.byAgentSource?.map((a) => a.source).sort()).toEqual([
      "claude_code",
      "codex",
    ]);
    expect(report.summary.cost?.estimatedTotalUsd).toBeGreaterThan(0);

    // Pipe-classified `git diff --stat | head -n 20` became `cli:git:diff`!
    expect(report.toolsObserved.some((t) => t.canonicalToolKey === "cli:git:diff")).toBe(true);
    expect(report.toolsObserved.some((t) => t.canonicalToolKey === "cli:git:status")).toBe(true);

    // Auto-preset detection picks up BOTH claude-code and codex from byAgentSource
    expect(detectPresetNamesFromReport(report).sort()).toEqual(["claude-code", "codex"]);

    const summary = formatScanSummary(report);
    expect(summary).toContain("By Local Agent:");
    expect(summary).toContain("claude_code");
    expect(summary).toContain("codex");
  });

  it("auto-loads ./habaki.config.json from CWD, supports --no-config opt-out, and runs CLI --local end-to-end", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "habaki-autoconfig-"));
    tmpDirs.push(tmp);
    const { claudeRoot, codexRoot } = await seedClaudeAndCodexProfiles(tmp);

    // 1. Unit check resolveHabakiConfig
    const noneFound = await resolveHabakiConfig(undefined, { cwd: tmp });
    expect(noneFound.loadedFrom).toBeUndefined();

    const autoCfgPath = path.join(tmp, "habaki.config.json");
    await writeFile(
      autoCfgPath,
      JSON.stringify({
        version: 1,
        tools: {
          "cli:git:status": { sideEffect: "read_only", verified: true },
          "cli:git:diff": { sideEffect: "read_only", verified: true },
        },
      }),
      "utf8",
    );

    const found = await resolveHabakiConfig(undefined, { cwd: tmp });
    expect(found.loadedFrom).toBeDefined();
    expect(found.config.tools["cli:git:status"]?.verified).toBe(true);

    const optedOut = await resolveHabakiConfig(undefined, { cwd: tmp, noConfig: true });
    expect(optedOut.loadedFrom).toBeUndefined();
    expect(Object.keys(optedOut.config.tools)).toHaveLength(0);

    // 2. Real CLI subprocess run from `tmp` CWD with `CLAUDE_CONFIG_DIR` & `CODEX_HOME`
    const cliPath = path.resolve("dist/cli.js");
    const reportPath = path.join(tmp, "local-report.json");
    const { stdout } = await execFileAsync(
      process.execPath,
      [cliPath, "scan", "--local", "--agents", "claude-code,codex", "--offline", "--out", reportPath],
      {
        cwd: tmp,
        env: {
          ...process.env,
          CLAUDE_CONFIG_DIR: claudeRoot,
          CODEX_HOME: codexRoot,
        },
      },
    );
    expect(stdout).toContain("Using auto-detected config:");
    expect(stdout).toContain("Agents Scanned");

    const rep = await readScanReport(reportPath);
    expect(rep.source).toBe("local");
    expect(rep.summary.tracesClosed).toBe(2);
    // Auto-loaded ./habaki.config.json verified both CLI tools!
    expect(rep.toolsObserved.find((t) => t.canonicalToolKey === "cli:git:status")?.policy.verified).toBe(true);
    expect(rep.toolsObserved.find((t) => t.canonicalToolKey === "cli:git:diff")?.policy.verified).toBe(true);
  });

  it("allocates fair-share --local quotas across agents and compacts long CLI skeletons + multi-hour durations", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "habaki-fairshare-"));
    tmpDirs.push(tmp);

    const claudeRoot = path.join(tmp, ".claude-many");
    const claudeProj = path.join(claudeRoot, "projects", "demo");
    await mkdir(claudeProj, { recursive: true });
    for (let i = 0; i < 6; i++) {
      const ts = `2026-12-08T12:0${i}:00.000Z`;
      const lines = [
        JSON.stringify({ type: "user", sessionId: `cl-${i}`, timestamp: ts, message: { role: "user", content: "hi" } }),
        JSON.stringify({
          type: "assistant",
          sessionId: `cl-${i}`,
          timestamp: `2026-12-08T12:0${i}:01.000Z`,
          message: {
            id: `m-${i}`,
            role: "assistant",
            model: "claude-sonnet-4-20250514",
            content: [{ type: "tool_use", id: `t-${i}`, name: "Read", input: { file_path: "a.ts" } }],
          },
        }),
        JSON.stringify({
          type: "user",
          sessionId: `cl-${i}`,
          timestamp: `2026-12-08T12:0${i}:02.000Z`,
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: `t-${i}`, content: "ok" }] },
        }),
      ];
      await writeFile(path.join(claudeProj, `s-${i}.jsonl`), lines.join("\n") + "\n", "utf8");
    }

    // Codex sessions are strictly OLDER than all 6 Claude sessions; fair-share quota must still include 3!
    const codexRoot = path.join(tmp, ".codex-older");
    const codexDir = path.join(codexRoot, "sessions", "2026", "12", "07");
    await mkdir(codexDir, { recursive: true });
    for (let i = 0; i < 4; i++) {
      const ts = `2026-12-07T09:0${i}:00.000Z`;
      const lines = [
        JSON.stringify({ timestamp: ts, type: "session_meta", payload: { id: `cx-${i}` } }),
        JSON.stringify({ timestamp: ts, type: "turn_context", payload: { model: "gpt-5-codex" } }),
        JSON.stringify({
          timestamp: `2026-12-07T09:0${i}:01.000Z`,
          type: "response_item",
          payload: { type: "function_call", call_id: `c-${i}`, name: "exec_command", arguments: JSON.stringify({ cmd: "pwd" }) },
        }),
        JSON.stringify({
          timestamp: `2026-12-07T09:0${i}:02.000Z`,
          type: "response_item",
          payload: { type: "function_call_output", call_id: `c-${i}`, output: "/tmp" },
        }),
      ];
      await writeFile(path.join(codexDir, `r-${i}.jsonl`), lines.join("\n") + "\n", "utf8");
    }

    const loaded = await loadTracesFromAllLocalAgents(
      {
        agents: ["claude_code", "codex"],
        rootOverrides: { claude_code: claudeRoot, codex: codexRoot },
        limit: 6,
        nowMs: Date.parse("2026-12-09T00:00:00.000Z"),
      },
      emptyConfig(),
    );
    expect(loaded.traces).toHaveLength(6);
    expect(loaded.loadedByAgent).toEqual({ claude_code: 3, codex: 3 });

    // CLI summary compacts long >14 step skeletons and formats multi-hour durations cleanly
    const longSkeleton = Array.from({ length: 24 }, (_, idx) => `tool_${idx % 2 === 0 ? "a" : `b_${idx}`}`);
    const rep = analyzeTraces(loaded.traces, { source: "local", config: emptyConfig(), minRuns: 3 });
    rep.clusters = [
      {
        clusterId: "c_longdemo",
        agentScopeId: "root",
        enforcedTier: "manual_guards_required",
        tierReasons: ["demo"],
        traceCount: 4,
        nonQuarantinedCount: 4,
        quarantinedTraceIds: [],
        medoidTraceId: "t1",
        canonicalSkeleton: longSkeleton,
        latency: {
          medianTraceMs: 17_952_180,
          toolCriticalPathMs: 5_203_700,
          projectedToolCriticalPathMs: 5_203_700,
          projectionMode: "parallel_dag",
          llmTurnOverheadMs: 12_748_480,
          projectedLatencyDropPct: 71,
          spanTimedPct: 100,
        },
        retryWaste: { totalDroppedCalls: 0, totalWasteMs: 0, totalWasteBytes: 0 },
        slots: [],
        findings: [],
        constantPlaceholders: [],
      },
    ];
    const text = formatScanSummary(rep);
    expect(text).toContain("median 4h 59m");
    expect(text).toContain("... (+");
    expect(text).toContain('24 steps total; run "habaki inspect c_longdemo" for full flow');
  });
});
