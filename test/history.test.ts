import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Script } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  compareHistory, createSnapshot, historyKey, readSnapshots, saveSnapshot, splitWeeks, WEEK_MS,
  type SnapshotContext,
} from "../src/analyze/history.js";
import { analyzeTraces } from "../src/analyze/pipeline.js";
import { runCli } from "../src/cli.js";
import { emptyConfig } from "../src/config.js";
import { formatHistory, renderHistoryHtml } from "../src/emit/history.js";
import { loadTracesFromAllLocalAgents } from "../src/ingest/local-all.js";
import { loadTracesFromFile } from "../src/ingest/file.js";
import type { NormalizedTrace } from "../src/ir/trace.js";

const file = "examples/demo-traces.json";
const context: SnapshotContext = {
  config: emptyConfig(), filters: {}, analysis: {}, window: "7d", limit: 100, capped: false,
};
const key = Buffer.alloc(32, 42);
const now = Date.parse("2026-12-10T00:00:00.000Z");
const before = new Date(now - WEEK_MS).toISOString();
const after = new Date(now).toISOString();

async function sample() {
  const { traces } = await loadTracesFromFile(file, emptyConfig());
  return analyzeTraces(traces, { source: "file", config: emptyConfig(), includeTraceIds: true });
}

let tmp: string;
beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "habaki-history-"));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(tmp, { recursive: true, force: true });
});

describe("Local snapshot history", () => {
  it("splits adjacent half-open weeks by start time and excludes missing, future and old sessions", () => {
    const traces = [-2 * WEEK_MS - 1, -2 * WEEK_MS, -WEEK_MS - 1, -WEEK_MS, -1, 0, 1].map(ms =>
      ({ startedAt: new Date(now + ms).toISOString() } as NormalizedTrace));
    traces.push({ startedAt: "bad" } as NormalizedTrace);
    const weeks = splitWeeks(traces, now);
    expect(weeks.previous).toEqual(traces.slice(1, 3));
    expect(weeks.current).toEqual(traces.slice(3, 5));
    expect(weeks.excluded).toBe(4);
  });

  it("keeps raw config, metadata, trace IDs and pseudonyms out and never overwrites snapshots", async () => {
    const report = await sample();
    const secret = "secret@example.net";
    report.toolsObserved[0]!.canonicalToolKey = "redacted_tool_abcdef1234567890";
    report.summary.cost!.byModel[0]!.model = secret;
    report.empiricalSecurityFindings[0]!.metadata = { detail: secret };
    const [key1, key2] = await Promise.all([historyKey(tmp), historyKey(tmp)]);
    expect(key1.equals(key2)).toBe(true);
    const s = createSnapshot(report, {
      ...context, filters: { match: secret }, config: { ...emptyConfig(), workspaceRoot: secret },
    }, key1);
    expect(s.hiddenLabels).toBe(2);
    expect(s.calls).toBe(21);
    await saveSnapshot(tmp, s);
    await expect(saveSnapshot(tmp, s)).rejects.toMatchObject({ code: "EEXIST" });
    const saved = path.join(tmp, s.id + ".snapshot.json");
    if (process.platform !== "win32") expect((await stat(saved)).mode & 0o777).toBe(0o600);
    const raw = await readFile(saved, "utf8");
    expect(raw).not.toMatch(/secret@example|redacted_tool_|11111111-1111|metadata|toolAliases|workspaceRoot|traceRefs|allowedOrigins/);
    expect(await readSnapshots(tmp)).toEqual([s]);
    expect(JSON.stringify(compareHistory([s]))).not.toContain(s.fingerprints.policy);
    await writeFile(saved, '{"bad":"secret@example.net"}');
    await expect(readSnapshots(tmp)).rejects.toThrow(/^Invalid or unsupported snapshot [a-f0-9]{12}\.snapshot\.json\. Move it aside and retry\.$/);
  });

  it("matches filters and detects settings, model, security and reliability changes", async () => {
    const report = await sample();
    const first = createSnapshot(report, context, key, before);
    const other = createSnapshot(report, { ...context, filters: { match: "elsewhere" } }, key);
    const bash = report.toolsObserved.find(t => t.canonicalToolKey === "Bash")!;
    bash.errorCount = 0;
    bash.p95Ms = 120;
    report.summary.cost!.byModel[0]!.model = "gpt-5";
    report.summary.cost!.estimatedTotalUsd = 0.0356;
    report.empiricalSecurityFindings = [
      { kind: "sensitive_path_access", severity: "high", canonicalToolKey: "Bash", count: 1, metadata: {} },
      { kind: "sensitive_path_access", severity: "high", canonicalToolKey: "Bash", count: 2, metadata: {} },
    ];
    const last = createSnapshot(report, {
      ...context, config: { version: 1, tools: {}, workspaceRoot: "/private", pricing: { "gpt-5": { inputPer1M: 0, outputPer1M: 0 } } },
      analysis: { minRuns: 5 },
    }, key, after);
    const history = compareHistory([first, other, last]);
    expect(history.timeline.map(p => p.id)).toEqual([first.id, last.id]);
    expect(history.settings).toEqual(["pricing", "policy", "analysis"]);
    expect(history.current.configuredRates).toBe(1);
    expect(history.tools.find(t => t.name === "Bash")?.errorRateTrend).toEqual([100 / 7, 0]);
    expect(history.tools.find(t => t.name === "Bash")?.after).toMatchObject({ errors: 0, p95Ms: 120 });
    expect(history.findings).toContainEqual(expect.objectContaining({ kind: "sensitive_path_access", status: "new", after: 3 }));
    expect(history.findings).toContainEqual(expect.objectContaining({ kind: "non_simple_shell", status: "resolved" }));
    expect(history.models.find(m => m.name === "gpt-5")?.before).toBeNull();
    expect(formatHistory(history)).toContain("$0.0356");
    expect(formatHistory(history)).toContain("-99.3%");
    expect(formatHistory(history)).toContain("-14.3 pp");
    expect(() => compareHistory([first, other, last], { from: other.id })).toThrow("same source");
    expect(() => compareHistory([first, last], { to: first.id, from: last.id })).toThrow("earlier");
    expect(compareHistory([first, last], { to: first.id }).previous).toBeNull();
    expect(compareHistory([first, other, last], { from: first.id }).current.id).toBe(last.id);
  });

  it("distinguishes pricing coverage from session coverage and keeps incomplete samples explicit", async () => {
    const report = await sample();
    const current = createSnapshot(report, context, key, after);
    const previous = createSnapshot(report, { ...context, capped: true }, key, before);
    previous.findings = [];
    current.input = 980;
    current.output = 20;
    current.pricedTokens = 250;
    current.priced = 5;
    const history = compareHistory([previous, current]);
    expect(history.sampled).toBe(true);
    expect(history.current.pricedTokenPct).toBe(25);
    expect(history.findings.every(f => f.status === "first seen")).toBe(true);
    expect(formatHistory(history)).toContain("Rates cover 25.0% of current tokens.");
    expect(renderHistoryHtml(history)).toContain("limit reached for the earlier period");
    expect(formatHistory(history)).toMatch(/Total tokens\s+[\d,]+\s+1,000\s+-/);
    delete current.pricedTokens;
    expect(compareHistory([current]).current.pricedTokenPct).toBeNull();
  });

  it("does not credit missing observations or invent spend when telemetry disappears", async () => {
    const report = await sample();
    const a = createSnapshot(report, context, key, before);
    const b = createSnapshot({ ...report, summary: { ...report.summary, cost: undefined, telemetryMode: "metadata_only" },
      toolsObserved: [], empiricalSecurityFindings: [] }, { ...context, capped: true }, key, after);
    const comparison = compareHistory([a, b]);
    expect(comparison.findings.every(f => f.status === "unobserved")).toBe(true);
    expect(comparison.current.errorRatePct).toBeNull();
    expect(comparison.current.usd).toBeNull();
    expect(comparison.current.tokens).toBeNull();
    expect(formatHistory(comparison)).not.toMatch(/NaN|Infinity/);
    expect(formatHistory(comparison)).toContain("limit reached");
    const empty = createSnapshot(analyzeTraces([], { config: emptyConfig(), source: "file" }), context, key);
    const missing = compareHistory([a, empty], { weekly: true });
    expect(missing.comparable).toBe(false);
    expect(missing.findings).toEqual([]);
    expect(renderHistoryHtml(missing)).toContain("Changes are unavailable");
  });

  it("runs weekly without creating history, opens on the History tab and exports the current week only", async () => {
    vi.spyOn(Date, "now").mockReturnValue(now);
    vi.stubEnv("XDG_STATE_HOME", tmp);
    const html = path.join(tmp, "weekly.html");
    const json = path.join(tmp, "weekly.json");
    const args = ["scan", "--weekly", "--file", file, "--offline", "--no-config"];
    expect(await runCli([...args, "--html", html, "--out", json])).toBe(0);
    expect((await readdir(tmp)).sort()).toEqual(["weekly.html", "weekly.json"]);
    const body = await readFile(html, "utf8");
    expect(body).toContain('tab: "history"');
    expect(body).toContain("Week over week");
    expect(body).toContain("Security changes");
    expect(body).not.toContain("fingerprints");
    expect(() => new Script(body.match(/<script>([\s\S]*?)<\/script>/)![1]!)).not.toThrow();
    expect(JSON.parse(await readFile(json, "utf8")).summary.tracesClosed).toBe(5);
    expect(await runCli([...args, "--since", "14d"])).toBe(1);
    expect(await runCli([...args, "--snapshot"])).toBe(0);
    const saved = await readSnapshots(path.join(tmp, "habaki/history"));
    expect(saved).toHaveLength(1);
    expect(saved[0]?.sessions).toBe(5);
  });

  it("applies independent weekly limits and continues past a full recent week to reach older sessions", async () => {
    vi.spyOn(Date, "now").mockReturnValue(now);
    const dir = path.join(tmp, "state");
    for (const [i, model] of ["gpt-5", "gpt-5-mini"].entries()) {
      const start = now - (i === 0 ? 10 : 2) * 86_400_000;
      const timestamp = new Date(start).toISOString();
      const lines = [
        { timestamp, type: "session_meta", payload: { id: "private-" + i, timestamp } },
        { timestamp, type: "turn_context", payload: { model } },
        { timestamp, type: "event_msg", payload: { type: "user_message", message: "private prompt" } },
        { timestamp, type: "response_item", payload: { type: "function_call", call_id: "fn", name: "lookup", arguments: "{}" } },
        { timestamp: new Date(start + 100).toISOString(), type: "response_item",
          payload: { type: "function_call_output", call_id: "fn", output: "ok" } },
      ];
      await writeFile(path.join(tmp, "rollout-" + i + ".jsonl"), lines.map(l => JSON.stringify(l)).join("\n"));
    }
    const args = ["scan", "--codex", "--offline", "--sessions-dir", tmp, "--no-config", "--weekly",
      "--limit", "2", "--snapshot", "--history-dir", dir];
    expect(await runCli(args)).toBe(0);
    const output = vi.mocked(console.log).mock.calls.flat().join("\n");
    expect(output).not.toContain("limit reached");
    expect(output).toContain("Usage and reliability");
    expect(output).toContain("gpt-5-mini");
    const snapshots = await readSnapshots(dir);
    expect(snapshots[0]).toMatchObject({ source: "codex", sessions: 1, usd: null,
      models: [{ name: "gpt-5-mini", tokens: null }] });
    expect(JSON.stringify(snapshots)).not.toContain("private");
    const recent = await readFile(path.join(tmp, "rollout-1.jsonl"), "utf8");
    for (let i = 2; i < 9; i++) {
      await writeFile(path.join(tmp, "rollout-" + i + ".jsonl"), recent.replace("private-1", "private-" + i));
    }
    const loaded = await loadTracesFromAllLocalAgents({
      agents: ["codex"], rootOverrides: { codex: tmp }, weeklyEnd: now, nowMs: now, limit: 2,
    }, emptyConfig());
    expect(loaded.currentCapped).toBe(true);
    expect(loaded.previousCapped).toBe(false);
    expect(loaded.loadedByAgent.codex).toBe(3);
    expect(splitWeeks(loaded.traces, now).previous).toHaveLength(1);
    vi.mocked(console.log).mockClear();
    expect(await runCli(args)).toBe(0);
    const partial = vi.mocked(console.log).mock.calls.flat().join("\n");
    expect(partial).toContain("Scan limit reached for the latest period");
    expect(partial).toMatch(/Sessions\s+1\s+2\s+-/);
    expect(partial).toContain("Volume changes are hidden");
  });

  it("queries two adjacent Langfuse windows without contacting a live backend", async () => {
    vi.spyOn(Date, "now").mockReturnValue(now);
    vi.stubEnv("LANGFUSE_PUBLIC_KEY", "test");
    vi.stubEnv("LANGFUSE_SECRET_KEY", "test");
    vi.stubEnv("LANGFUSE_BASE_URL", "https://example.invalid");
    const ranges: Array<Array<string | null>> = [];
    vi.stubGlobal("fetch", async (url: string) => {
      const params = new URL(url).searchParams;
      ranges.push([params.get("fromStartTime"), params.get("toStartTime")]);
      return Response.json({ data: [] });
    });
    expect(await runCli(["scan", "--langfuse", "--weekly", "--no-config"])).toBe(0);
    expect(ranges).toEqual([[before, after], [new Date(now - 2 * WEEK_MS).toISOString(), before]]);
  });

  it("supports listing, choosing a baseline and offline HTML from saved scans without rereading traces", async () => {
    const dir = path.join(tmp, "state");
    const input = path.join(tmp, "private.json");
    await writeFile(input, await readFile(file));
    const args = ["scan", "--file", input, "--no-config", "--offline"];
    const historyArgs = ["history", "--history-dir", dir, "--format", "json"];
    expect(await runCli([...historyArgs, "--list"])).toBe(0);
    expect(await readdir(tmp)).toEqual(["private.json"]);
    expect(await runCli(args)).toBe(0);
    expect(await runCli([...args, "--history-dir", dir])).toBe(1);
    for (let i = 0; i < 3; i++) {
      expect(await runCli([...args, "--snapshot", "--history-dir", dir, "--include-trace-ids"])).toBe(0);
    }
    await rm(input);
    const snapshots = await readSnapshots(dir);
    expect(snapshots).toHaveLength(3);
    const html = path.join(tmp, "comparison.html");
    expect(await runCli([...historyArgs, "--from", snapshots[0]!.id, "--html", html])).toBe(0);
    const json = JSON.parse(vi.mocked(console.log).mock.lastCall![0]);
    expect(json.previous.id).toBe(snapshots[0]!.id);
    expect(json.current.id).toBe(snapshots[2]!.id);
    const body = await readFile(html, "utf8");
    expect(body).toContain("Tool reliability");
    expect(body).toContain("Model mix");
    expect(body).not.toMatch(/<script|private\.json|fingerprints|11111111-1111/);
    expect(await runCli([...historyArgs, "--list"])).toBe(0);
    expect(JSON.parse(vi.mocked(console.log).mock.lastCall![0])).toHaveLength(3);
    expect(await runCli([...historyArgs, "--to", "invalid"])).toBe(1);
  });
});
