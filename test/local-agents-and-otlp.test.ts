import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { emptyConfig } from "../src/config.js";
import { readScanReport } from "../src/emit/report.js";
import { parseTraceText } from "../src/ingest/file.js";
import {
  loadTracesFromCursor,
  loadTracesFromGeminiCli,
  loadTracesFromOpenCode,
} from "../src/ingest/extra-local-agents.js";
import { loadTracesFromClaudeCode, loadTracesFromCodex } from "../src/ingest/local-agents.js";

const tmpDirs: string[] = [];

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Local coding-agent session ingestors (--claude-code, --codex) and OTLP JSONL / OpenInference", () => {
  it("loads Claude Code JSONL sessions read-only, isolates sidechains, skips in-flight & subagents/, and works via CLI and --file", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "habaki-claude-"));
    tmpDirs.push(root);

    const projDir = path.join(root, "-home-dev-api");
    const subagentsDir = path.join(projDir, "subagents");
    await mkdir(subagentsDir, { recursive: true });

    const nowMs = Date.now();
    const HOUR = 3_600_000;

    // 3 closed /triage-pr sessions (mix of XML command-name wrapper and plain slash syntax)
    for (let i = 0; i < 3; i++) {
      const sid = `cc-sess-${i + 1}`;
      const prNum = String(401 + i);
      const t0 = nowMs - (10 - i) * HOUR;
      const userPrompt =
        i === 0
          ? `<command-name>/triage-pr</command-name><command-args>${prNum}</command-args>`
          : `/triage-pr ${prNum}`;

      const lines = [
        // Leading isMeta caveat line (real Claude Code injects these; MUST be ignored for rootInput/match!)
        {
          type: "user",
          isMeta: true,
          sessionId: sid,
          uuid: `${sid}-meta`,
          timestamp: new Date(t0 - 100).toISOString(),
          message: { role: "user", content: "<local-command-caveat>Caveat: local command</local-command-caveat>" },
        },
        {
          type: "user",
          sessionId: sid,
          uuid: `${sid}-u1`,
          timestamp: new Date(t0).toISOString(),
          message: { role: "user", content: userPrompt },
        },
        // Turn 1: Bash `gh pr view <prNum> --json title`
        {
          type: "assistant",
          sessionId: sid,
          uuid: `${sid}-a1`,
          timestamp: new Date(t0 + 1_000).toISOString(),
          message: {
            id: `${sid}-m1`,
            role: "assistant",
            model: "claude-sonnet-4-5",
            usage: { input_tokens: 1800, output_tokens: 210, cache_read_input_tokens: 900 },
            content: [
              {
                type: "tool_use",
                id: `${sid}-tu1`,
                name: "Bash",
                input: { command: `gh pr view ${prNum} --json title` },
              },
            ],
          },
        },
        {
          type: "user",
          sessionId: sid,
          uuid: `${sid}-tr1`,
          timestamp: new Date(t0 + 1_800).toISOString(),
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: `${sid}-tu1`,
                content: JSON.stringify({ issueId: `LIN-${401 + i}`, title: "Fix auth" }),
              },
            ],
          },
        },
        // Sidechain subagent tool call (MUST stay isolated in agent-sub1, NOT pollute root!)
        {
          type: "assistant",
          sessionId: sid,
          isSidechain: true,
          agentId: "sub1",
          uuid: `${sid}-sc1`,
          timestamp: new Date(t0 + 2_000).toISOString(),
          message: {
            id: `${sid}-ms1`,
            role: "assistant",
            model: "claude-haiku-4-5",
            content: [
              {
                type: "tool_use",
                id: `${sid}-tu-sub`,
                name: "Read",
                input: { file_path: "src/auth.ts" },
              },
            ],
          },
        },
        {
          type: "user",
          sessionId: sid,
          isSidechain: true,
          agentId: "sub1",
          uuid: `${sid}-sc2`,
          timestamp: new Date(t0 + 2_100).toISOString(),
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: `${sid}-tu-sub`, content: "export const ok = true;" }],
          },
        },
        // Turn 2: Parallel pair (same message.id -> Par!)
        {
          type: "assistant",
          sessionId: sid,
          uuid: `${sid}-a2`,
          timestamp: new Date(t0 + 3_000).toISOString(),
          message: {
            id: `${sid}-m2`,
            role: "assistant",
            model: "claude-sonnet-4-5",
            content: [
              {
                type: "tool_use",
                id: `${sid}-tu2`,
                name: "mcp__linear__get_issue",
                input: { id: `LIN-${401 + i}` },
              },
              {
                type: "tool_use",
                id: `${sid}-tu3`,
                name: "mcp__github__list_reviews",
                input: { pr: prNum },
              },
            ],
          },
        },
        {
          type: "user",
          sessionId: sid,
          uuid: `${sid}-tr2`,
          timestamp: new Date(t0 + 3_600).toISOString(),
          message: {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: `${sid}-tu2`, content: JSON.stringify({ state: "open" }) },
              { type: "tool_result", tool_use_id: `${sid}-tu3`, content: JSON.stringify({ count: 2 }) },
            ],
          },
        },
      ];
      await writeFile(
        path.join(projDir, `${sid}.jsonl`),
        lines.map((l) => JSON.stringify(l)).join("\n") + "\n",
        "utf8",
      );
    }

    // In-flight live session (15s ago -> MUST be skipped)
    await writeFile(
      path.join(projDir, "cc-inflight.jsonl"),
      JSON.stringify({
        type: "user",
        sessionId: "cc-inflight",
        timestamp: new Date(nowMs - 15_000).toISOString(),
        message: { role: "user", content: "/triage-pr 999" },
      }) + "\n",
      "utf8",
    );

    // Nested subagents/ file (MUST be skipped as standalone session)
    await writeFile(
      path.join(subagentsDir, "agent-nested.jsonl"),
      JSON.stringify({
        type: "user",
        sessionId: "agent-nested",
        timestamp: new Date(nowMs - 5 * HOUR).toISOString(),
        message: { role: "user", content: "/triage-pr 888" },
      }) + "\n",
      "utf8",
    );

    const loaded = await loadTracesFromClaudeCode(
      { rootPath: root, match: "/triage-pr", nowMs },
      emptyConfig(),
    );
    expect(loaded.skippedInFlight).toBe(1);
    expect(loaded.traces).toHaveLength(3);

    const first = loaded.traces.find((t) => t.traceId === "cc-sess-1")!;
    expect(first.telemetryMode).toBe("full_io");
    expect(first.rootInput).toEqual({ command: "/triage-pr", args: "401", prompt: "/triage-pr 401" });
    expect(first.agentScopes).toContain("root");
    expect(first.agentScopes).toContain("agent-sub1");

    const rootSteps = first.steps.filter((s) => s.agentScopeId === "root");
    expect(rootSteps).toHaveLength(3);
    expect(rootSteps[0]!.canonicalToolKey).toBe("cli:gh:pr:view");
    expect(rootSteps[0]!.durationMs).toBe(800);
    expect(rootSteps[1]!.parallelGroupId).toBeDefined();
    expect(rootSteps[1]!.parallelGroupId).toBe(rootSteps[2]!.parallelGroupId);

    // End-to-end CLI scan --claude-code --sessions-dir --offline
    const reportPath = path.join(root, "report-cc.json");
    expect(
      await runCli([
        "scan",
        "--claude-code",
        "--sessions-dir",
        root,
        "--offline",
        "--match",
        "/triage-pr",
        "--min-runs",
        "3",
        "--out",
        reportPath,
      ]),
    ).toBe(0);

    const report = await readScanReport(reportPath);
    expect(report.source).toBe("claude_code");
    expect(report.summary.tracesClosed).toBe(3);
    expect(report.summary.tracesSkippedInFlight).toBe(1);
    const rootCluster = report.clusters.find((c) => c.agentScopeId === "root")!;
    expect(rootCluster.canonicalSkeleton).toEqual([
      "cli:gh:pr:view",
      "par(mcp__github__list_reviews,mcp__linear__get_issue)",
    ]);
    const linearSlot = rootCluster.slots.find((s) => s.canonicalToolKey === "mcp__linear__get_issue")!;
    expect(linearSlot.bindings.find((b) => b.argPath === "id")?.kind).toBe("copied_output");

    // Auto-detection via --file on a single Claude Code JSONL file
    const singleFileReport = path.join(root, "single-cc-report.json");
    expect(
      await runCli([
        "scan",
        "--file",
        path.join(projDir, "cc-sess-1.jsonl"),
        "--offline",
        "--min-runs",
        "1",
        "--out",
        singleFileReport,
      ]),
    ).toBe(0);
    const singleRep = await readScanReport(singleFileReport);
    expect(singleRep.summary.tracesClosed).toBe(1);

    // End-to-end Claude Code contract -> check loop
    const ccContractPath = path.join(root, "cc-contracts.schema.json");
    expect(
      await runCli(["contract", rootCluster.clusterId, "--report", reportPath, "--out", ccContractPath]),
    ).toBe(0);
    expect(
      await runCli([
        "check",
        "--contract",
        ccContractPath,
        "--claude-code",
        "--sessions-dir",
        root,
        "--match",
        "/triage-pr",
        "--offline",
      ]),
    ).toBe(0);
  });

  it("loads OpenAI Codex CLI rollout JSONL sessions (--codex), parses local_shell_call & exit codes, and auto-detects via --file", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "habaki-codex-"));
    tmpDirs.push(root);

    const dayDir = path.join(root, "2026", "12", "08");
    await mkdir(dayDir, { recursive: true });

    const nowMs = Date.now();
    const HOUR = 3_600_000;

    for (let i = 0; i < 3; i++) {
      const sid = `codex-sess-${i + 1}`;
      const issue = `ISS-${10 + i}`;
      const t0 = nowMs - (8 - i) * HOUR;
      const lines = [
        {
          timestamp: new Date(t0).toISOString(),
          type: "session_meta",
          payload: { id: sid, timestamp: new Date(t0).toISOString(), cwd: "/workspace/app" },
        },
        {
          timestamp: new Date(t0 + 50).toISOString(),
          type: "turn_context",
          payload: { model: "gpt-5-codex" },
        },
        {
          timestamp: new Date(t0 + 100).toISOString(),
          type: "event_msg",
          payload: { type: "user_message", message: `/fix-issue ${issue}` },
        },
        {
          timestamp: new Date(t0 + 1_000).toISOString(),
          type: "response_item",
          payload: {
            type: "local_shell_call",
            call_id: `sh-${i}`,
            action: { command: ["git", "status", "--short"] },
          },
        },
        {
          timestamp: new Date(t0 + 1_250).toISOString(),
          type: "response_item",
          payload: {
            type: "local_shell_call_output",
            call_id: `sh-${i}`,
            output: JSON.stringify({ output: " M src/app.ts\n", metadata: { exit_code: 0 } }),
          },
        },
        {
          timestamp: new Date(t0 + 2_000).toISOString(),
          type: "response_item",
          payload: {
            type: "function_call",
            call_id: `fn-${i}`,
            name: "mcp__linear__get_issue",
            arguments: JSON.stringify({ id: issue }),
          },
        },
        {
          timestamp: new Date(t0 + 2_600).toISOString(),
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: `fn-${i}`,
            output: i === 2 ? "Exit code: 1\nOutput:\n404 not found" : JSON.stringify({ id: issue, title: "Bug" }),
          },
        },
        {
          timestamp: new Date(t0 + 3_000).toISOString(),
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: { input_tokens: 3200, cached_input_tokens: 1600, output_tokens: 450 },
            },
          },
        },
      ];
      await writeFile(
        path.join(dayDir, `rollout-${sid}.jsonl`),
        lines.map((l) => JSON.stringify(l)).join("\n") + "\n",
        "utf8",
      );
    }

    const loaded = await loadTracesFromCodex({ rootPath: root, match: "/fix-issue", nowMs }, emptyConfig());
    expect(loaded.traces).toHaveLength(3);

    const t1 = loaded.traces.find((t) => t.traceId === "codex-sess-1")!;
    expect(t1.models).toContain("gpt-5-codex");
    expect(t1.totals.inputTokens).toBe(3200);
    expect(t1.totals.cachedInputTokens).toBe(1600);
    expect(t1.steps[0]!.canonicalToolKey).toBe("cli:git:status");
    expect(t1.steps[0]!.durationMs).toBe(250);
    expect(t1.steps[1]!.canonicalToolKey).toBe("mcp__linear__get_issue");
    expect(t1.steps[1]!.durationMs).toBe(600);

    // Verify non-zero Exit code detection on codex-sess-3
    const t3 = loaded.traces.find((t) => t.traceId === "codex-sess-3")!;
    expect(t3.steps[1]!.isError).toBe(true);
    expect(t3.steps[1]!.errorClass).toBe("http_404");

    // End-to-end CLI scan --codex --sessions-dir --offline
    const reportPath = path.join(root, "report-codex.json");
    expect(
      await runCli([
        "scan",
        "--codex",
        "--sessions-dir",
        root,
        "--offline",
        "--min-runs",
        "3",
        "--out",
        reportPath,
      ]),
    ).toBe(0);
    const report = await readScanReport(reportPath);
    expect(report.source).toBe("codex");
    expect(report.clusters).toHaveLength(1);
    expect(report.clusters[0]!.canonicalSkeleton).toEqual(["cli:git:status", "mcp__linear__get_issue"]);
  });

  it("merges multi-line OTLP JSONL spans by traceId and extracts OpenInference (Arize Phoenix) span conventions", () => {
    const line1 = {
      resourceSpans: [
        {
          scopeSpans: [
            {
              spans: [
                {
                  traceId: "oi-trace-001",
                  spanId: "sp-agent",
                  name: "support_agent",
                  startTimeUnixNano: "1765190400000000000",
                  endTimeUnixNano: "1765190405000000000",
                  attributes: [
                    { key: "openinference.span.kind", value: { stringValue: "AGENT" } },
                    { key: "session.id", value: { stringValue: "oi-session-42" } },
                    {
                      key: "tag.tags",
                      value: { arrayValue: { values: [{ stringValue: "phoenix" }, { stringValue: "eval" }] } },
                    },
                    { key: "input.value", value: { stringValue: '{"ticketId":"TK-99"}' } },
                  ],
                },
                {
                  traceId: "oi-trace-001",
                  spanId: "sp-llm",
                  parentSpanId: "sp-agent",
                  name: "ChatAnthropic",
                  startTimeUnixNano: "1765190400200000000",
                  endTimeUnixNano: "1765190401500000000",
                  attributes: [
                    { key: "openinference.span.kind", value: { stringValue: "LLM" } },
                    { key: "llm.model_name", value: { stringValue: "claude-3-7-sonnet" } },
                    { key: "llm.token_count.prompt", value: { intValue: "1400" } },
                    { key: "llm.token_count.completion", value: { intValue: "220" } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };

    const line2 = {
      resourceSpans: [
        {
          scopeSpans: [
            {
              spans: [
                {
                  traceId: "oi-trace-001",
                  spanId: "sp-tool-1",
                  parentSpanId: "sp-agent",
                  name: "ToolExecution",
                  startTimeUnixNano: "1765190401600000000",
                  endTimeUnixNano: "1765190402100000000",
                  attributes: [
                    { key: "openinference.span.kind", value: { stringValue: "TOOL" } },
                    { key: "tool.name", value: { stringValue: "zendesk_get_ticket" } },
                    { key: "tool.parameters", value: { stringValue: '{"ticketId":"TK-99"}' } },
                    { key: "output.value", value: { stringValue: '{"status":"open","customerId":"CUS-7"}' } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };

    const jsonl = `${JSON.stringify(line1)}\n${JSON.stringify(line2)}\n`;
    const parsed = parseTraceText(jsonl, emptyConfig());

    // Multi-line OTLP JSONL MUST merge into ONE trace (not 2 split traces!)
    expect(parsed.traces).toHaveLength(1);
    const t = parsed.traces[0]!;
    expect(t.traceId).toBe("oi-trace-001");
    expect(t.sessionId).toBe("oi-session-42");
    expect(t.tags).toEqual(["eval", "phoenix"]);
    expect(t.models).toContain("claude-3-7-sonnet");
    expect(t.totals.inputTokens).toBe(1400);
    expect(t.totals.outputTokens).toBe(220);
    expect(t.rootInput).toEqual({ ticketId: "TK-99" });
    expect(t.steps).toHaveLength(1);
    expect(t.steps[0]!.canonicalToolKey).toBe("zendesk_get_ticket");
    expect(t.steps[0]!.durationMs).toBe(500);
    expect(t.steps[0]!.output).toEqual({ status: "open", customerId: "CUS-7" });
  });

  it("ingests LangSmith run exports and supports passing a directory of trace files to --file", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "habaki-langsmith-dir-"));
    tmpDirs.push(dir);

    for (let i = 1; i <= 3; i++) {
      const tid = `00000000-0000-4000-8000-00000000090${i}`;
      const runs = [
        {
          id: `root-${i}`,
          trace_id: tid,
          parent_run_id: null,
          name: "refund_agent",
          run_type: "chain",
          start_time: "2026-12-08T10:00:00.000Z",
          end_time: "2026-12-08T10:00:04.000Z",
          inputs: { orderId: `ORD-${i}` },
          outputs: { status: "approved" },
          tags: ["langgraph", "eval"],
        },
        {
          id: `llm-${i}`,
          trace_id: tid,
          parent_run_id: `root-${i}`,
          name: "ChatOpenAI",
          run_type: "llm",
          start_time: "2026-12-08T10:00:00.200Z",
          end_time: "2026-12-08T10:00:01.000Z",
          prompt_tokens: 900,
          completion_tokens: 150,
          extra: { metadata: { ls_model_name: "gpt-4o", ls_provider: "openai" } },
          inputs: {},
          outputs: {},
        },
        {
          id: `tool-${i}`,
          trace_id: tid,
          parent_run_id: `root-${i}`,
          name: "stripe_get_order",
          run_type: "tool",
          start_time: "2026-12-08T10:00:01.100Z",
          end_time: "2026-12-08T10:00:01.500Z",
          inputs: { orderId: `ORD-${i}` },
          outputs: { chargeId: `ch_${i}`, refundable: true },
        },
      ];
      await writeFile(path.join(dir, `run-${i}.json`), JSON.stringify(runs), "utf8");
    }

    // Write report to a sibling temp dir so --file <dir> only sees the 3 trace files
    const outDir = await mkdtemp(path.join(os.tmpdir(), "habaki-ls-out-"));
    tmpDirs.push(outDir);
    const cleanReportPath = path.join(outDir, "report.json");

    expect(
      await runCli(["scan", "--file", dir, "--offline", "--min-runs", "3", "--out", cleanReportPath]),
    ).toBe(0);
    const report = await readScanReport(cleanReportPath);
    expect(report.summary.tracesClosed).toBe(3);
    expect(report.clusters).toHaveLength(1);
    expect(report.clusters[0]!.canonicalSkeleton).toEqual(["stripe_get_order"]);
    const slot = report.clusters[0]!.slots[0]!;
    expect(slot.bindings.find((b) => b.argPath === "orderId")?.kind).toBe("run_input");
  });

  it("auto-detects CLAUDE_CONFIG_DIR & CODEX_HOME profiles, skips history.jsonl, and unwraps Codex /bin/zsh -lc & Process exited with code N", async () => {
    const nowMs = Date.now();
    const HOUR = 3_600_000;

    // 1. Custom Claude Code profile root with sibling history.jsonl + projects/
    const claudeProfile = await mkdtemp(path.join(os.tmpdir(), "habaki-claude-prof-"));
    tmpDirs.push(claudeProfile);
    const claudeProj = path.join(claudeProfile, "projects", "-work-repo");
    await mkdir(claudeProj, { recursive: true });
    // Non-transcript history.jsonl at profile root MUST be ignored
    await writeFile(
      path.join(claudeProfile, "history.jsonl"),
      JSON.stringify({ display: "/triage-pr 1", timestamp: nowMs - 2 * HOUR, project: "/work/repo" }) + "\n",
      "utf8",
    );
    await writeFile(
      path.join(claudeProj, "cc-work-1.jsonl"),
      [
        {
          type: "user",
          sessionId: "cc-work-1",
          timestamp: new Date(nowMs - 2 * HOUR).toISOString(),
          message: { role: "user", content: "/check-ci" },
        },
        {
          type: "assistant",
          sessionId: "cc-work-1",
          timestamp: new Date(nowMs - 2 * HOUR + 500).toISOString(),
          message: {
            id: "m-work-1",
            role: "assistant",
            model: "claude-sonnet-4-5",
            content: [{ type: "tool_use", id: "tu-w1", name: "Bash", input: { command: "git status --short" } }],
          },
        },
        {
          type: "user",
          sessionId: "cc-work-1",
          timestamp: new Date(nowMs - 2 * HOUR + 800).toISOString(),
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "tu-w1", content: " M src/index.ts" }],
          },
        },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n",
      "utf8",
    );

    const ccViaEnv = await loadTracesFromClaudeCode(
      { nowMs, env: { CLAUDE_CONFIG_DIR: claudeProfile } },
      emptyConfig(),
    );
    expect(ccViaEnv.resolvedRootPath).toBe(path.join(claudeProfile, "projects"));
    expect(ccViaEnv.traces).toHaveLength(1);
    expect(ccViaEnv.traces[0]!.steps[0]!.canonicalToolKey).toBe("cli:git:status");

    // Passing profile root directly via rootPath / --sessions-dir also scopes into projects/
    const ccViaRoot = await loadTracesFromClaudeCode({ rootPath: claudeProfile, nowMs }, emptyConfig());
    expect(ccViaRoot.resolvedRootPath).toBe(path.join(claudeProfile, "projects"));
    expect(ccViaRoot.traces).toHaveLength(1);

    // 2. Custom CODEX_HOME profile with ["/bin/zsh", "-lc", "git status --short"], exec_command, Process exited with code 1, and mcp_call
    const codexHome = await mkdtemp(path.join(os.tmpdir(), "habaki-codex-home-"));
    tmpDirs.push(codexHome);
    const codexDay = path.join(codexHome, "sessions", "2026", "12", "09");
    await mkdir(codexDay, { recursive: true });

    const t0 = nowMs - 3 * HOUR;
    const codexLines = [
      {
        timestamp: new Date(t0).toISOString(),
        type: "session_meta",
        payload: { id: "codex-work-1", timestamp: new Date(t0).toISOString() },
      },
      {
        timestamp: new Date(t0 + 100).toISOString(),
        type: "response_item",
        payload: {
          type: "local_shell_call",
          call_id: "c1",
          action: { command: ["/bin/zsh", "-lc", "git status --short"] },
        },
      },
      {
        timestamp: new Date(t0 + 300).toISOString(),
        type: "response_item",
        payload: {
          type: "local_shell_call_output",
          call_id: "c1",
          output: "Chunk ID: abc\nWall time: 0.2s\nProcess exited with code 0\nOutput:\n M a.ts\n",
        },
      },
      {
        timestamp: new Date(t0 + 1_000).toISOString(),
        type: "response_item",
        payload: {
          type: "function_call",
          call_id: "c2",
          name: "exec_command",
          arguments: JSON.stringify({ cmd: "git diff --stat\n" }),
        },
      },
      {
        timestamp: new Date(t0 + 1_400).toISOString(),
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "c2",
          output: "Chunk ID: def\nWall time: 0.4s\nProcess exited with code 1\nOutput:\nfatal: bad revision\n",
        },
      },
      {
        timestamp: new Date(t0 + 2_000).toISOString(),
        type: "response_item",
        payload: {
          type: "mcp_call",
          id: "m1",
          server_label: "linear",
          name: "get_issue",
          arguments: JSON.stringify({ id: "LIN-7" }),
          output: JSON.stringify({ id: "LIN-7", status: "open" }),
        },
      },
    ];
    await writeFile(
      path.join(codexDay, "rollout-work.jsonl"),
      codexLines.map((l) => JSON.stringify(l)).join("\n") + "\n",
      "utf8",
    );

    const cxViaEnv = await loadTracesFromCodex(
      { nowMs, env: { CODEX_HOME: codexHome } },
      emptyConfig(),
    );
    expect(cxViaEnv.resolvedRootPath).toBe(path.join(codexHome, "sessions"));
    expect(cxViaEnv.traces).toHaveLength(1);
    const steps = cxViaEnv.traces[0]!.steps;
    expect(steps).toHaveLength(3);
    expect(steps[0]!.canonicalToolKey).toBe("cli:git:status");
    expect(steps[0]!.isError).toBe(false);
    expect(steps[1]!.canonicalToolKey).toBe("cli:git:diff");
    expect(steps[1]!.isError).toBe(true);
    expect(steps[2]!.canonicalToolKey).toBe("mcp__linear__get_issue");
    expect(steps[2]!.isError).toBe(false);
  });

  it("unwraps Codex Code Mode JS `exec` calls (`tools.<name>(...)`) and array `input_text` outputs cleanly", async () => {
    const codexHome = await mkdtemp(path.join(os.tmpdir(), "habaki-codex-cm-"));
    tmpDirs.push(codexHome);
    const dayDir = path.join(codexHome, "sessions", "2026", "12", "09");
    await mkdir(dayDir, { recursive: true });

    const nowMs = Date.now();
    const t0 = nowMs - 3_600_000;

    const lines = [
      {
        timestamp: new Date(t0).toISOString(),
        type: "session_meta",
        payload: { id: "codex-cm-1", timestamp: new Date(t0).toISOString(), cwd: "/workspace/repo" },
      },
      {
        timestamp: new Date(t0 + 50).toISOString(),
        type: "event_msg",
        payload: { type: "task_started", started_at: new Date(t0 + 50).toISOString() },
      },
      // 1. Single static allowlisted shell command inside JS Code Mode -> cli:git:status (NO non_simple_shell!)
      {
        timestamp: new Date(t0 + 100).toISOString(),
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          call_id: "cm-1",
          name: "exec",
          input: "text(await tools.exec_command({ cmd: 'git status --short', }))",
        },
      },
      {
        timestamp: new Date(t0 + 250).toISOString(),
        type: "response_item",
        payload: {
          type: "custom_tool_call_output",
          call_id: "cm-1",
          output: [
            { type: "input_text", text: " M src/app.ts" },
            { type: "input_text", text: "// Note: throw new Error('not a runtime error')" },
          ],
        },
      },
      // 2. Single non-shell tool inside JS Code Mode -> web__run (NO non_simple_shell!)
      {
        timestamp: new Date(t0 + 400).toISOString(),
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          call_id: "cm-2",
          name: "exec",
          input: 'text(await tools.web__run({ search_query: [{ q: "codex docs" }] }))',
        },
      },
      {
        timestamp: new Date(t0 + 800).toISOString(),
        type: "response_item",
        payload: {
          type: "custom_tool_call_output",
          call_id: "cm-2",
          output: [{ type: "input_text", text: JSON.stringify({ results: [{ title: "Docs" }] }) }],
        },
      },
      // 3. Single dynamic shell call -> preserves raw script for SSRF check & flags non_simple_shell + detects JS runtime error banner
      {
        timestamp: new Date(t0 + 1_000).toISOString(),
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          call_id: "cm-3",
          name: "exec",
          input: 'const id = 42; const r = await tools.exec_command({ cmd: `curl http://127.0.0.1:8080/${id}` }); text(r);',
        },
      },
      {
        timestamp: new Date(t0 + 1_300).toISOString(),
        type: "response_item",
        payload: {
          type: "custom_tool_call_output",
          call_id: "cm-3",
          output: [
            { type: "input_text", text: "Script failed: timeout waiting for command" },
          ],
        },
      },
      // 4. Pure static `Promise.all` of allowlisted simple reads -> unpacks into parallel siblings `par(cli:git:diff,cli:git:status)`!
      {
        timestamp: new Date(t0 + 1_500).toISOString(),
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          call_id: "cm-4",
          name: "exec",
          input:
            'const [a, b] = await Promise.all([tools.exec_command({ cmd: "git status" }), tools.exec_command({ cmd: "git diff --stat" })]); text(a); text(b);',
        },
      },
      {
        timestamp: new Date(t0 + 1_800).toISOString(),
        type: "response_item",
        payload: {
          type: "custom_tool_call_output",
          call_id: "cm-4",
          output: [
            { type: "input_text", text: " M a.ts" },
            { type: "input_text", text: " 1 file changed" },
          ],
        },
      },
      // 5. Multi-call chained shell batch (non-simple!) -> stays `codemode:exec_command` + triggers ~40 KB silent cap truncation!
      {
        timestamp: new Date(t0 + 2_000).toISOString(),
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          call_id: "cm-5",
          name: "exec",
          input:
            'await Promise.all([tools.exec_command({ cmd: "echo a && npm test" }), tools.exec_command({ cmd: "echo b && npm test" })]);',
        },
      },
      {
        timestamp: new Date(t0 + 2_300).toISOString(),
        type: "response_item",
        payload: {
          type: "custom_tool_call_output",
          call_id: "cm-5",
          output: [{ type: "input_text", text: "x".repeat(40_050) }],
        },
      },
      // 6. Multi-call non-shell batch with control flow -> stays `codemode:web__run` (NOT shell -> NO non_simple_shell)
      {
        timestamp: new Date(t0 + 2_350).toISOString(),
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          call_id: "cm-6",
          name: "exec",
          input:
            'if (true) { await tools.web__run({ search_query: [{ q: "a" }] }); await tools.web__run({ search_query: [{ q: "b" }] }); }',
        },
      },
      {
        timestamp: new Date(t0 + 2_450).toISOString(),
        type: "response_item",
        payload: {
          type: "custom_tool_call_output",
          call_id: "cm-6",
          output: [{ type: "input_text", text: "ok" }],
        },
      },
      {
        timestamp: new Date(t0 + 2_500).toISOString(),
        type: "event_msg",
        payload: {
          type: "task_complete",
          completed_at: new Date(t0 + 2_500).toISOString(),
          last_agent_message: "All checks done.",
        },
      },
    ];

    await writeFile(
      path.join(dayDir, "rollout-cm-1.jsonl"),
      lines.map((l) => JSON.stringify(l)).join("\n") + "\n",
      "utf8",
    );

    const reportPath = path.join(codexHome, "report-cm.json");
    expect(
      await runCli([
        "scan",
        "--codex",
        "--sessions-dir",
        codexHome,
        "--offline",
        "--min-runs",
        "1",
        "--out",
        reportPath,
      ]),
    ).toBe(0);

    const loaded = await loadTracesFromCodex({ rootPath: codexHome, nowMs }, emptyConfig());
    expect(loaded.traces).toHaveLength(1);
    const t = loaded.traces[0]!;
    expect(t.workspaceRoot).toBe("/workspace/repo");
    expect(t.finalOutput).toBe("All checks done.");
    expect(t.steps.map((s) => s.canonicalToolKey)).toEqual([
      "cli:git:status",
      "web__run",
      "exec_command",
      "cli:git:status",
      "cli:git:diff",
      "codemode:exec_command",
      "codemode:web__run",
    ]);
    // Unpacked Promise.all siblings share parallelGroupId and pair 1:1 with output blocks
    expect(t.steps[3]!.parallelGroupId).toBeDefined();
    expect(t.steps[3]!.parallelGroupId).toBe(t.steps[4]!.parallelGroupId);
    expect(t.steps[3]!.output).toBe(" M a.ts");
    expect(t.steps[4]!.output).toBe(" 1 file changed");
    // Step 5 hit Codex's ~40 KB hard output cap -> ioTruncated = true!
    expect(t.steps[5]!.ioTruncated).toBe(true);
    // Step 1's source code comment mentioning Error(...) MUST NOT false-trigger isError
    expect(t.steps[0]!.isError).toBe(false);
    // Step 2 has structured static args
    expect(t.steps[1]!.input).toEqual({ search_query: [{ q: "codex docs" }] });
    // Step 3 detected "Script failed: timeout..." as timeout error
    expect(t.steps[2]!.isError).toBe(true);
    expect(t.steps[2]!.errorClass).toBe("timeout");

    const report = await readScanReport(reportPath);
    expect(report.summary.truncationCount).toBe(1);
    expect(report.clusters[0]!.canonicalSkeleton).toEqual([
      "cli:git:status",
      "web__run",
      "exec_command",
      "par(cli:git:diff,cli:git:status)",
      "codemode:exec_command",
      "codemode:web__run",
    ]);
    // web__run, codemode:web__run, and unpacked allowlisted cli:git:* MUST NOT fire non_simple_shell
    const nonSimpleTools = report.empiricalSecurityFindings
      .filter((f) => f.kind === "non_simple_shell")
      .map((f) => f.canonicalToolKey)
      .sort();
    expect(nonSimpleTools).toEqual(["codemode:exec_command", "exec_command"]);
    // Dynamic cmd URL (127.0.0.1) in step 3 WAS preserved and caught!
    expect(
      report.empiricalSecurityFindings.some(
        (f) => f.kind === "private_ip_or_special_url" && f.canonicalToolKey === "exec_command" && f.metadata["class"] === "loopback_127",
      ),
    ).toBe(true);
  });

  it("loads Gemini CLI (--gemini-cli), OpenCode (--opencode), and Cursor SQLite (--cursor) sessions read-only and via --file", async () => {
    const nowMs = Date.now();
    const t0 = nowMs - 4 * 3_600_000;

    // 1. Gemini CLI (`$GEMINI_CLI_HOME/tmp/<hash>/chats/session-*.json`)
    const gemHome = await mkdtemp(path.join(os.tmpdir(), "habaki-gemini-"));
    tmpDirs.push(gemHome);
    const chatsDir = path.join(gemHome, "tmp", "proj-abc", "chats");
    await mkdir(chatsDir, { recursive: true });
    const gemSession = {
      sessionId: "gem-sess-1",
      projectHash: "proj-abc",
      cwd: "/workspace/gem-repo",
      startTime: new Date(t0).toISOString(),
      lastUpdated: new Date(t0 + 2_500).toISOString(),
      messages: [
        { type: "user", content: "/audit-pr 77", timestamp: new Date(t0).toISOString() },
        {
          type: "gemini",
          model: "gemini-2.5-pro",
          timestamp: new Date(t0 + 500).toISOString(),
          tokens: { input: 2400, output: 300, cached: 1200 },
          content: "Checking PR.",
          toolCalls: [
            {
              id: "g-tc-1",
              name: "run_shell",
              args: { command: "gh pr view 77 --json title" },
              status: "success",
              timestamp: new Date(t0 + 600).toISOString(),
              completedAt: new Date(t0 + 1_100).toISOString(),
              result: [{ functionResponse: { response: { title: "Add rate limit", issueId: "LIN-77" } } }],
            },
            {
              id: "g-tc-2",
              name: "read_file",
              args: { path: "/workspace/gem-repo/src/rate.ts" },
              status: "success",
              timestamp: new Date(t0 + 600).toISOString(),
              completedAt: new Date(t0 + 900).toISOString(),
              result: "export const limit = 100;",
            },
          ],
        },
      ],
    };
    const gemFile = path.join(chatsDir, "session-2026-12-09.json");
    await writeFile(gemFile, JSON.stringify(gemSession), "utf8");

    const gemLoaded = await loadTracesFromGeminiCli({ nowMs, env: { GEMINI_CLI_HOME: gemHome } }, emptyConfig());
    expect(gemLoaded.traces).toHaveLength(1);
    expect(gemLoaded.traces[0]!.models).toContain("gemini-2.5-pro");
    expect(gemLoaded.traces[0]!.steps.map((s) => s.canonicalToolKey)).toEqual(["cli:gh:pr:view", "read_file"]);
    expect(gemLoaded.traces[0]!.steps[0]!.parallelGroupId).toBe(gemLoaded.traces[0]!.steps[1]!.parallelGroupId);
    expect(parseTraceText(JSON.stringify(gemSession), emptyConfig()).traces).toHaveLength(1);

    // 2. OpenCode native storage tree (`storage/session/<proj>/<ses>.json` + `message/` + `part/`)
    const ocRoot = await mkdtemp(path.join(os.tmpdir(), "habaki-opencode-"));
    tmpDirs.push(ocRoot);
    await mkdir(path.join(ocRoot, "storage", "session", "proj1"), { recursive: true });
    await mkdir(path.join(ocRoot, "storage", "message", "ses_001"), { recursive: true });
    await mkdir(path.join(ocRoot, "storage", "part", "msg_u1"), { recursive: true });
    await mkdir(path.join(ocRoot, "storage", "part", "msg_a1"), { recursive: true });

    await writeFile(
      path.join(ocRoot, "storage", "session", "proj1", "ses_001.json"),
      JSON.stringify({
        id: "ses_001",
        title: "Investigate deploy",
        directory: "/workspace/oc-app",
        time: { created: t0, updated: t0 + 3_000 },
      }),
      "utf8",
    );
    await writeFile(
      path.join(ocRoot, "storage", "message", "ses_001", "msg_u1.json"),
      JSON.stringify({ id: "msg_u1", role: "user", time: { created: t0 } }),
      "utf8",
    );
    await writeFile(
      path.join(ocRoot, "storage", "part", "msg_u1", "p1.json"),
      JSON.stringify({ id: "p1", type: "text", text: "/check-deploy prod" }),
      "utf8",
    );
    await writeFile(
      path.join(ocRoot, "storage", "message", "ses_001", "msg_a1.json"),
      JSON.stringify({
        id: "msg_a1",
        role: "assistant",
        providerID: "anthropic",
        modelID: "claude-sonnet-4-5",
        tokens: { input: 1500, output: 200, cache: { read: 800 } },
        time: { created: t0 + 500, completed: t0 + 2_500 },
      }),
      "utf8",
    );
    await writeFile(
      path.join(ocRoot, "storage", "part", "msg_a1", "p2.json"),
      JSON.stringify({
        id: "p2",
        type: "tool",
        callID: "oc-call-1",
        tool: "bash",
        state: {
          status: "completed",
          input: { command: "git status --short" },
          output: " M deploy.yaml",
          time: { start: t0 + 600, end: t0 + 900 },
        },
      }),
      "utf8",
    );

    const ocLoaded = await loadTracesFromOpenCode({ rootPath: ocRoot, nowMs }, emptyConfig());
    expect(ocLoaded.traces).toHaveLength(1);
    expect(ocLoaded.traces[0]!.workspaceRoot).toBe("/workspace/oc-app");
    expect(ocLoaded.traces[0]!.steps[0]!.canonicalToolKey).toBe("cli:git:status");
    expect(ocLoaded.traces[0]!.steps[0]!.durationMs).toBe(300);

    // 3. Cursor SQLite `state.vscdb` (`cursorDiskKV` with `composerData:*` + `bubbleId:*`)
    const curDir = await mkdtemp(path.join(os.tmpdir(), "habaki-cursor-"));
    tmpDirs.push(curDir);
    const vscdbPath = path.join(curDir, "state.vscdb");
    const db = new DatabaseSync(vscdbPath);
    db.exec("CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT)");
    const insert = db.prepare("INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)");
    insert.run(
      "composerData:comp-1",
      JSON.stringify({
        composerId: "comp-1",
        name: "Fix lint",
        workspaceRoot: "/workspace/cur-app",
        createdAt: t0,
        lastUpdatedAt: t0 + 2_000,
        fullConversationHeadersOnly: [
          { bubbleId: "b1", type: 1 },
          { bubbleId: "b2", type: 2 },
        ],
      }),
    );
    insert.run("bubbleId:comp-1:b1", JSON.stringify({ type: 1, text: "Check git diff", createdAt: t0 }));
    insert.run(
      "bubbleId:comp-1:b2",
      JSON.stringify({
        type: 2,
        modelType: "claude-sonnet-4-5",
        createdAt: t0 + 500,
        toolFormerData: {
          toolCallId: "cur-tc-1",
          name: "run_terminal_cmd",
          params: JSON.stringify({ command: "git diff --stat" }),
          result: " src/a.ts | 2 +-",
          status: "completed",
          startedAt: t0 + 500,
          completedAt: t0 + 850,
        },
      }),
    );
    db.close();

    const curLoaded = await loadTracesFromCursor({ rootPath: vscdbPath, nowMs }, emptyConfig());
    expect(curLoaded.traces).toHaveLength(1);
    expect(curLoaded.traces[0]!.workspaceRoot).toBe("/workspace/cur-app");
    expect(curLoaded.traces[0]!.steps[0]!.rawToolName).toBe("run_terminal_cmd");
    expect(curLoaded.traces[0]!.steps[0]!.canonicalToolKey).toBe("cli:git:diff");
    expect(curLoaded.traces[0]!.steps[0]!.durationMs).toBe(350);

    // Verify CLI flags --gemini-cli, --opencode, --cursor all run end-to-end
    const gemRep = path.join(gemHome, "rep-gem.json");
    const ocRep = path.join(ocRoot, "rep-oc.json");
    const curRep = path.join(curDir, "rep-cur.json");
    expect(await runCli(["scan", "--gemini-cli", "--sessions-dir", gemHome, "--offline", "--min-runs", "1", "--out", gemRep])).toBe(0);
    expect(await runCli(["scan", "--opencode", "--sessions-dir", ocRoot, "--offline", "--min-runs", "1", "--out", ocRep])).toBe(0);
    expect(await runCli(["scan", "--cursor", "--sessions-dir", vscdbPath, "--offline", "--min-runs", "1", "--out", curRep])).toBe(0);
    expect((await readScanReport(gemRep)).source).toBe("gemini_cli");
    expect((await readScanReport(ocRep)).source).toBe("opencode");
    expect((await readScanReport(curRep)).source).toBe("cursor");
  });
});
