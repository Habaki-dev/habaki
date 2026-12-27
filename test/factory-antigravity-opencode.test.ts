import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isHumanWaitTool } from "../src/analyze/bloat.js";
import { analyzeTraces } from "../src/analyze/pipeline.js";
import { runCli } from "../src/cli.js";
import { emptyConfig } from "../src/config.js";
import { renderHtmlReport } from "../src/emit/html.js";
import { formatScanSummary, readScanReport } from "../src/emit/report.js";
import { loadTracesFromOpenCode } from "../src/ingest/extra-local-agents.js";
import {
  loadTracesFromAntigravity,
  loadTracesFromFactoryDroid,
} from "../src/ingest/factory-antigravity.js";
import { loadTracesFromFile } from "../src/ingest/file.js";
import { loadTracesFromAllLocalAgents, parseLocalAgentList } from "../src/ingest/local-all.js";
import { buildPresetTools } from "../src/presets.js";

const tmpDirs: string[] = [];

afterEach(async () => {
  while (tmpDirs.length > 0) {
    await rm(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v0.5.2 — Factory Droid, Antigravity, OpenCode SQLite v2, Human-Wait & Text-Only Accounting", () => {
  it("ingests Factory.ai Droid sessions + sibling settings.json + customModels map without leaking secrets", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "habaki-factory-"));
    tmpDirs.push(tmp);

    const factoryRoot = path.join(tmp, ".factory");
    const sessDir = path.join(factoryRoot, "sessions", "demo-proj");
    await mkdir(sessDir, { recursive: true });

    // Custom model catalog with dummy credentials that must NEVER leak into reports
    await writeFile(
      path.join(factoryRoot, "settings.json"),
      JSON.stringify({
        customModels: [
          {
            displayName: "Demo Opus Proxy",
            model: "claude-opus-4-5",
            provider: "anthropic",
            apiKey: "sk-secret-never-emit-1234567890",
            baseUrl: "https://private-proxy.example.internal/v1",
          },
        ],
      }),
      "utf8",
    );

    const sessionId = "11111111-2222-4333-8444-555555555501";
    const jsonlPath = path.join(sessDir, `${sessionId}.jsonl`);
    const lines = [
      {
        type: "session_start",
        id: sessionId,
        title: "Check repo status and inspect config",
        cwd: "/workspace/demo-app",
        version: 3,
      },
      {
        type: "message",
        id: "m-1",
        seq: 1,
        timestamp: "2026-12-05T10:00:00.000Z",
        message: { role: "user", content: [{ type: "text", text: "Check git status and read README" }] },
      },
      {
        type: "message",
        id: "m-2",
        parentId: "m-1",
        seq: 2,
        timestamp: "2026-12-05T10:00:02.000Z",
        message: {
          role: "assistant",
          content: [
            { type: "tool_use", id: "tu-1", name: "Execute", input: { command: "git status" } },
            { type: "tool_use", id: "tu-2", name: "Read", input: { file_path: "/workspace/demo-app/README.md" } },
          ],
        },
      },
      {
        type: "message",
        id: "m-3",
        parentId: "m-2",
        seq: 3,
        timestamp: "2026-12-05T10:00:03.000Z",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "tu-1", content: "On branch main\nnothing to commit" },
            { type: "tool_result", tool_use_id: "tu-2", content: "# Demo App\n... (output truncated)" },
          ],
        },
      },
      {
        type: "message",
        id: "m-4",
        parentId: "m-3",
        seq: 4,
        timestamp: "2026-12-05T10:00:05.000Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Workspace is clean." }],
        },
      },
    ];
    await writeFile(jsonlPath, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");
    await writeFile(
      path.join(sessDir, `${sessionId}.settings.json`),
      JSON.stringify({
        model: "custom:Demo-Opus-Proxy-0",
        providerLock: "anthropic",
        assistantActiveTimeMs: 4800,
        tokenUsage: {
          inputTokens: 5_000,
          outputTokens: 600,
          cacheCreationTokens: 1_000,
          cacheReadTokens: 45_000,
        },
      }),
      "utf8",
    );

    const loaded = await loadTracesFromFactoryDroid(
      { rootPath: factoryRoot, nowMs: Date.parse("2026-12-09T12:00:00.000Z") },
      emptyConfig(),
    );
    expect(loaded.traces).toHaveLength(1);
    const tr = loaded.traces[0]!;
    expect(tr.traceId).toBe(sessionId);
    expect(tr.models).toEqual(["claude-opus-4-5"]);
    expect(tr.workspaceRoot).toBe("/workspace/demo-app");
    expect(tr.totals.cachedInputTokens).toBe(45_000);
    expect(tr.steps.map((s) => s.canonicalToolKey)).toEqual(["cli:git:status", "Read"]);
    expect(tr.steps[1]!.ioTruncated).toBe(true);

    // Also auto-detects via --file
    const fromFile = await loadTracesFromFile(jsonlPath, emptyConfig());
    expect(fromFile.traces).toHaveLength(1);

    // Report must price claude-opus-4-5 and NEVER leak apiKey or baseUrl
    const report = analyzeTraces(loaded.traces, { source: "factory_droid", config: emptyConfig() });
    expect(report.summary.cost?.estimatedTotalUsd).toBeGreaterThan(0);
    const serialized = JSON.stringify(report) + renderHtmlReport(report);
    expect(serialized).not.toContain("sk-secret-never-emit");
    expect(serialized).not.toContain("private-proxy.example.internal");
  });

  it("ingests Google Antigravity transcripts, pairs tool calls 1-to-1 with GENERIC results, and skips RUNNING conversations", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "habaki-agy-"));
    tmpDirs.push(tmp);

    const brainDir = path.join(tmp, "brain");
    const closedLogs = path.join(brainDir, "conv-closed-001", ".system_generated", "logs");
    const runningLogs = path.join(brainDir, "conv-running-002", ".system_generated", "logs");
    await mkdir(closedLogs, { recursive: true });
    await mkdir(runningLogs, { recursive: true });

    const closedLines = [
      {
        step_index: 0,
        type: "USER_INPUT",
        source: "USER",
        status: "DONE",
        created_at: "2026-12-06T09:00:00.000Z",
        content: "Inspect git status and read package.json",
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        created_at: "2026-12-06T09:00:01.000Z",
        model: "gemini-2.5-pro",
        input_tokens: 12_000,
        cache_read_tokens: 48_000,
        output_tokens: 450,
        tool_calls: [
          { name: "run_command", args: { CommandLine: "git status" } },
          { name: "read_file", args: { Path: "/workspace/demo/package.json" } },
        ],
      },
      {
        step_index: 2,
        type: "GENERIC",
        source: "MODEL",
        status: "DONE",
        created_at: "2026-12-06T09:00:02.000Z",
        content: "On branch main",
      },
      {
        step_index: 3,
        type: "GENERIC",
        source: "MODEL",
        status: "ERROR",
        created_at: "2026-12-06T09:00:03.000Z",
        content: "",
        error: "ENOENT: no such file",
      },
    ];
    await writeFile(
      path.join(closedLogs, "transcript_full.jsonl"),
      closedLines.map((l) => JSON.stringify(l)).join("\n") + "\n",
      "utf8",
    );

    const runningLines = [
      {
        step_index: 0,
        type: "USER_INPUT",
        source: "USER",
        status: "DONE",
        created_at: "2026-12-06T10:00:00.000Z",
        content: "Still running",
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "RUNNING",
        created_at: "2026-12-06T10:00:01.000Z",
        model: "gemini-2.5-pro",
      },
    ];
    await writeFile(
      path.join(runningLogs, "transcript_full.jsonl"),
      runningLines.map((l) => JSON.stringify(l)).join("\n") + "\n",
      "utf8",
    );

    const loaded = await loadTracesFromAntigravity(
      { rootPath: brainDir, nowMs: Date.parse("2026-12-09T12:00:00.000Z") },
      emptyConfig(),
    );
    expect(loaded.traces).toHaveLength(1);
    expect(loaded.skippedInFlight).toBe(1);
    const tr = loaded.traces[0]!;
    expect(tr.traceId).toBe("conv-closed-001");
    expect(tr.models).toEqual(["gemini-2.5-pro"]);
    expect(tr.totals.inputTokens).toBe(12_000);
    expect(tr.totals.cachedInputTokens).toBe(48_000);
    expect(tr.steps.map((s) => s.canonicalToolKey)).toEqual(["cli:git:status", "read_file"]);
    // Antigravity logs turn-start rather than tool-start, so durationMs stays null instead of misattributing LLM streaming time
    expect(tr.steps[0]!.durationMs).toBeNull();
    expect(tr.steps[1]!.isError).toBe(true);
    expect(tr.steps[1]!.errorClass).toBe("enoent");

    // Additive cache accounting yields 80% cache hit (48k / (12k + 48k))
    const report = analyzeTraces(loaded.traces, { source: "antigravity", config: emptyConfig() });
    expect(report.summary.cost?.cacheHitRatePct).toBe(80);
  });

  it("reads modern OpenCode SQLite v2 databases (opencode.db) and combines all agents in --local", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "habaki-oc-sqlite-"));
    tmpDirs.push(tmp);

    const dbPath = path.join(tmp, "opencode.db");
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY,
        directory TEXT NOT NULL,
        title TEXT,
        model TEXT,
        tokens_input INTEGER DEFAULT 0,
        tokens_output INTEGER DEFAULT 0,
        tokens_cache_read INTEGER DEFAULT 0,
        tokens_cache_write INTEGER DEFAULT 0,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL
      );
      CREATE TABLE session_message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        type TEXT NOT NULL,
        seq INTEGER NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE TABLE session_part (
        message_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        type TEXT NOT NULL,
        call_id TEXT,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        data TEXT NOT NULL
      );
    `);

    const t0 = Date.parse("2026-12-07T08:00:00.000Z");
    const t1 = Date.parse("2026-12-07T08:00:05.000Z");
    db.prepare(
      "INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      "ses_demo_sqlite_01",
      "/workspace/demo",
      "Check status",
      JSON.stringify({ id: "claude-sonnet-4-5", providerID: "anthropic" }),
      1200,
      300,
      9000,
      0,
      t0,
      t1,
    );
    db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "msg_1",
      "ses_demo_sqlite_01",
      "user",
      1,
      t0,
      t0,
      JSON.stringify({ text: "List files" }),
    );
    db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "msg_2",
      "ses_demo_sqlite_01",
      "assistant",
      2,
      t0 + 1000,
      t1,
      JSON.stringify({ content: "Done", model: { id: "claude-sonnet-4-5", providerID: "anthropic" } }),
    );
    db.prepare("INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
      "msg_2",
      "ses_demo_sqlite_01",
      0,
      "tool",
      "call_1",
      t0 + 1000,
      t0 + 2000,
      JSON.stringify({
        type: "tool",
        tool: "read",
        state: {
          status: "completed",
          input: { filePath: "/workspace/demo/index.ts" },
          output: "export const ok = true;",
          time: { start: t0 + 1000, end: t0 + 1250 },
        },
      }),
    );
    db.close();

    const loaded = await loadTracesFromOpenCode(
      { rootPath: tmp, nowMs: Date.parse("2026-12-09T12:00:00.000Z") },
      emptyConfig(),
    );
    expect(loaded.traces).toHaveLength(1);
    expect(loaded.traces[0]!.traceId).toBe("ses_demo_sqlite_01");
    expect(loaded.traces[0]!.models).toEqual(["claude-sonnet-4-5"]);
    expect(loaded.traces[0]!.steps.map((s) => s.canonicalToolKey)).toEqual(["read"]);

    // Agent list parser & presets include factory-droid and antigravity
    expect(parseLocalAgentList("droid,antigravity,opencode")).toEqual([
      "factory_droid",
      "antigravity",
      "opencode",
    ]);
    const presets = buildPresetTools(["factory-droid", "antigravity"]);
    expect(presets.tools["Execute"]?.sideEffect).toBe("mutating");
    expect(presets.tools["Read"]?.sideEffect).toBe("read_only");
    expect(presets.tools["run_command"]?.sideEffect).toBe("mutating");
    expect(presets.tools["read_file"]?.sideEffect).toBe("read_only");

    // Unified loader works with rootOverrides
    const unified = await loadTracesFromAllLocalAgents(
      {
        agents: ["opencode"],
        rootOverrides: { opencode: tmp },
        nowMs: Date.parse("2026-12-09T12:00:00.000Z"),
      },
      emptyConfig(),
    );
    expect(unified.traces).toHaveLength(1);
    expect(unified.traces[0]!.agentSource).toBe("opencode");
  });

  it("excludes human-in-the-loop wait tools from extreme_tail_latency alerts and tracks textOnlyTraces cleanly", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "habaki-human-wait-"));
    tmpDirs.push(tmp);
    const traceFile = path.join(tmp, "traces.json");
    const reportPath = path.join(tmp, "report.json");

    const raw = [
      // Trace 1: AskUserQuestion waits 2 hours for a human reply -> MUST NOT trigger extreme_tail_latency
      {
        traceId: "cccccccc-cccc-4ccc-8ccc-cccccccccc01",
        input: "Should I proceed?",
        observations: [
          {
            id: "ask-1",
            traceId: "cccccccc-cccc-4ccc-8ccc-cccccccccc01",
            type: "TOOL",
            name: "AskUserQuestion",
            startTime: "2026-12-08T10:00:00.000Z",
            endTime: "2026-12-08T12:00:00.000Z",
            input: { question: "Deploy?" },
            output: { answer: "yes" },
          },
        ],
      },
      // Traces 2 & 3: Text-only Q&A turns with 0 tool calls
      {
        traceId: "cccccccc-cccc-4ccc-8ccc-cccccccccc02",
        input: "What is 2 + 2?",
        output: "4",
        observations: [
          {
            id: "g-2",
            traceId: "cccccccc-cccc-4ccc-8ccc-cccccccccc02",
            type: "GENERATION",
            model: "claude-haiku-4-5",
            startTime: "2026-12-08T12:05:00.000Z",
            endTime: "2026-12-08T12:05:01.000Z",
          },
        ],
      },
      {
        traceId: "cccccccc-cccc-4ccc-8ccc-cccccccccc03",
        input: "Explain HTTP 429",
        output: "Too Many Requests",
        observations: [
          {
            id: "g-3",
            traceId: "cccccccc-cccc-4ccc-8ccc-cccccccccc03",
            type: "GENERATION",
            model: "claude-haiku-4-5",
            startTime: "2026-12-08T12:06:00.000Z",
            endTime: "2026-12-08T12:06:01.000Z",
          },
        ],
      },
    ];
    await writeFile(traceFile, JSON.stringify(raw), "utf8");
    expect(await runCli(["scan", "--file", traceFile, "--offline", "--out", reportPath])).toBe(0);

    const report = await readScanReport(reportPath);
    expect(isHumanWaitTool("AskUserQuestion")).toBe(true);
    expect(isHumanWaitTool("ask_question")).toBe(true);
    expect(isHumanWaitTool("Bash")).toBe(false);

    // AskUserQuestion must NOT trigger extreme_tail_latency
    expect(report.toolReliabilityHotspots).toHaveLength(0);
    const askTool = report.toolsObserved.find((t) => t.canonicalToolKey === "AskUserQuestion")!;
    expect(askTool.advisoryHints).toContain("human_in_the_loop_wait (advisory)");

    // Text-only traces accounted for explicitly in JSON, CLI summary, and HTML
    expect(report.summary.tracesClosed).toBe(3);
    expect(report.summary.unclusteredTraces).toBe(1);
    expect(report.summary.textOnlyTraces).toBe(2);
    expect(formatScanSummary(report)).toContain("Text-only: 2");
    expect(renderHtmlReport(report)).toContain("text-only");
  });
});
