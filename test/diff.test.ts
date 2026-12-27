import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { diffScanReports, formatReportDiff } from "../src/emit/diff.js";
import type { ScanReport } from "../src/ir/workflow.js";

const tmpDirs: string[] = [];

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function baseReport(overrides: Partial<ScanReport> = {}): ScanReport {
  return {
    schemaVersion: 1,
    generatedAt: "2026-12-08T00:00:00.000Z",
    source: "file",
    summary: {
      tracesScanned: 10,
      tracesClosed: 10,
      tracesSkippedInFlight: 0,
      telemetryMode: "full_io",
      clustersFound: 1,
      unclusteredTraces: 0,
      quarantinedTraces: 0,
      truncationCount: 4,
      contextOverhead: {
        p50ToolSchemaBytes: 200_000,
        p95ToolSchemaBytes: 300_000,
        maxContextTokens: 80_000,
        compactionTriggeredTraces: 1,
        p50ModelMs: 25_000,
        p50ToolMs: 4_000,
      },
    },
    toolsObserved: [
      {
        canonicalToolKey: "metabase_execute_query",
        callCount: 20,
        errorCount: 1,
        totalBytes: 400_000,
        p50Bytes: 15_000,
        p95Bytes: 40_000,
        p50Ms: 1_200,
        p95Ms: 3_000,
        truncatedCalls: 4,
        policy: { sideEffect: "read_only", verified: true },
        advisoryHints: [],
      },
      {
        canonicalToolKey: "salesforce_query",
        callCount: 20,
        errorCount: 1,
        totalBytes: 100_000,
        p50Bytes: 2_000,
        p95Bytes: 6_000,
        p50Ms: 900,
        p95Ms: 1_800,
        policy: { sideEffect: "read_only", verified: true },
        advisoryHints: [],
      },
    ],
    bloatHotspots: [],
    toolReliabilityHotspots: [],
    empiricalSecurityFindings: [
      {
        kind: "retry_after_error_unverified",
        severity: "high",
        canonicalToolKey: "old_tool",
        count: 2,
        metadata: { errorClass: "timeout" },
      },
    ],
    clusters: [
      {
        clusterId: "c_11112222",
        canonicalSkeleton: ["salesforce_query", "metabase_execute_query"],
        agentScopeId: "root",
        traceCount: 10,
        nonQuarantinedCount: 10,
        quarantinedCount: 0,
        traceRefs: ["trace_01"],
        quarantinedTraceRefs: [],
        enforcedTier: "manual_guards_required",
        tierReasons: ["2 unverified_or_mutating_slot(s)"],
        workflow: [],
        slots: [],
        latency: {
          medianTraceMs: 30_000,
          toolCriticalPathMs: 4_000,
          llmTurnOverheadMs: 26_000,
          projectedToolCriticalPathMs: 3_000,
          projectedLatencyDropPct: 90,
          projectionMode: "parallel_dag",
          spanTimedPct: 100,
        },
        retryWaste: { totalDroppedCalls: 0, totalWasteMs: 0, totalWasteBytes: 0 },
        repeatLoops: [],
        unfoldedNestedLoops: [],
        findings: [],
        constantPlaceholders: [],
      },
    ],
    ...overrides,
  };
}

describe("habaki diff — ScanReport comparison and regression detection", () => {
  it("detects bloat/error/latency improvements, new security regressions, tier promotions, and renders markdown + CLI exit codes", async () => {
    const before = baseReport();
    const after = baseReport({
      generatedAt: "2026-12-09T00:00:00.000Z",
      summary: {
        ...before.summary,
        truncationCount: 0,
        contextOverhead: {
          p50ToolSchemaBytes: 90_000,
          p95ToolSchemaBytes: 120_000,
          maxContextTokens: 40_000,
          compactionTriggeredTraces: 0,
          p50ModelMs: 10_000,
          p50ToolMs: 2_500,
        },
      },
      toolsObserved: [
        {
          // Major bloat + latency improvement
          canonicalToolKey: "metabase_execute_query",
          callCount: 20,
          errorCount: 0,
          totalBytes: 120_000,
          p50Bytes: 4_000,
          p95Bytes: 12_000,
          p50Ms: 600,
          p95Ms: 1_500,
          truncatedCalls: 0,
          policy: { sideEffect: "read_only", verified: true },
          advisoryHints: [],
        },
        {
          // Error rate + byte bloat regression!
          canonicalToolKey: "salesforce_query",
          callCount: 20,
          errorCount: 6,
          totalBytes: 300_000,
          p50Bytes: 8_000,
          p95Bytes: 24_000,
          p50Ms: 1_100,
          p95Ms: 4_500,
          policy: { sideEffect: "read_only", verified: true },
          advisoryHints: [],
        },
      ],
      empiricalSecurityFindings: [
        // old_tool resolved; new high-severity SSRF finding added!
        {
          kind: "private_ip_or_special_url",
          severity: "high",
          canonicalToolKey: "web_fetch",
          count: 1,
          metadata: { class: "link_local_imds_169_254" },
        },
      ],
      clusters: [
        {
          ...before.clusters[0]!,
          enforcedTier: "auto_compilable_read_only",
          latency: {
            ...before.clusters[0]!.latency,
            medianTraceMs: 12_000,
          },
        },
      ],
    });

    const diff = diffScanReports(before, after);
    expect(diff.hasRegressions).toBe(true);
    expect(diff.summary.truncationCount.delta).toBe(-4);
    expect(diff.summary.p50ToolSchemaBytes.deltaPct).toBe(-55);

    const mb = diff.tools.deltas.find((d) => d.canonicalToolKey === "metabase_execute_query")!;
    expect(mb.improvements.length).toBeGreaterThanOrEqual(2); // bytes + latency improved
    expect(mb.regressions).toHaveLength(0);

    const sf = diff.tools.deltas.find((d) => d.canonicalToolKey === "salesforce_query")!;
    expect(sf.regressions.some((r) => r.startsWith("error_rate:"))).toBe(true);
    expect(sf.regressions.some((r) => r.startsWith("p95_bytes:"))).toBe(true);
    expect(sf.regressions.some((r) => r.startsWith("p95_ms:"))).toBe(true);

    expect(diff.security.added).toHaveLength(1);
    expect(diff.security.resolved).toHaveLength(1);
    expect(diff.clusters[0]!.beforeTier).toBe("manual_guards_required");
    expect(diff.clusters[0]!.afterTier).toBe("auto_compilable_read_only");

    const md = formatReportDiff(diff, "markdown");
    expect(md).toContain("## `habaki diff`");
    expect(md).toContain("`salesforce_query`");
    expect(md).toContain("`manual_guards_required` → `auto_compilable_read_only`");
    expect(md).toContain("**ADDED** [HIGH] `private_ip_or_special_url`");
    expect(md).toContain("**RESOLVED** [HIGH] `retry_after_error_unverified`");

    // End-to-end CLI test with --fail-on-regression and --out
    const tmp = await mkdtemp(path.join(os.tmpdir(), "habaki-diff-cli-"));
    tmpDirs.push(tmp);
    const beforePath = path.join(tmp, "before.json");
    const afterPath = path.join(tmp, "after.json");
    const outMdPath = path.join(tmp, "diff.md");
    await writeFile(beforePath, JSON.stringify(before), "utf8");
    await writeFile(afterPath, JSON.stringify(after), "utf8");

    expect(await runCli(["diff", beforePath, afterPath, "--format", "markdown", "--out", outMdPath])).toBe(0);
    expect(await readFile(outMdPath, "utf8")).toContain("## `habaki diff`");
    expect(await runCli(["diff", beforePath, afterPath, "--fail-on-regression"])).toBe(1);
    // Diffing a report against itself must be clean and exit 0 even with --fail-on-regression
    expect(await runCli(["diff", beforePath, beforePath, "--fail-on-regression"])).toBe(0);

    // Ephemeral pseudonymized origin refs (sampleOriginRefs) MUST NOT churn observed_multi_origin_url diffs
    const rA = baseReport({
      empiricalSecurityFindings: [
        {
          kind: "observed_multi_origin_url",
          severity: "medium",
          canonicalToolKey: "Bash",
          count: 1,
          metadata: { distinctOrigins: 7, sampleOriginRefs: "origin_12,origin_13,origin_14,origin_08" },
        },
      ],
    });
    const rB = baseReport({
      empiricalSecurityFindings: [
        {
          kind: "observed_multi_origin_url",
          severity: "medium",
          canonicalToolKey: "Bash",
          count: 1,
          metadata: { distinctOrigins: 7, sampleOriginRefs: "origin_01,origin_02,origin_03,origin_04" },
        },
      ],
    });
    const originDiff = diffScanReports(rA, rB);
    expect(originDiff.security.added).toHaveLength(0);
    expect(originDiff.security.resolved).toHaveLength(0);
    expect(originDiff.security.changed).toHaveLength(0);
  });
});
