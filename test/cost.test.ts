import { describe, expect, it } from "vitest";
import {
  estimateTraceCost,
  formatUsd,
  resolveModelPricing,
} from "../src/analyze/cost.js";
import { analyzeTraces } from "../src/analyze/pipeline.js";
import { HabakiConfigSchema, emptyConfig } from "../src/config.js";
import { buildExecutiveBrief } from "../src/emit/brief.js";
import { diffScanReports, formatReportDiff } from "../src/emit/diff.js";
import { formatClusterInspect, formatScanSummary } from "../src/emit/report.js";
import type { NormalizedTrace } from "../src/ir/trace.js";

function makePricedTrace(opts: {
  id: string;
  model: string;
  provider: "anthropic" | "openai_responses" | "gemini";
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  schemaBytes?: number;
  toolKey?: string;
}): NormalizedTrace {
  return {
    traceId: opts.id,
    tags: [],
    startedAt: "2026-12-09T10:00:00.000Z",
    endedAt: "2026-12-09T10:00:10.000Z",
    durationMs: 10_000,
    providers: [opts.provider],
    models: [opts.model],
    rootInput: { repo: "demo" },
    finalOutput: "done",
    status: "ok",
    totals: {
      llmTurns: 4,
      toolCalls: 1,
      inputTokens: opts.inputTokens,
      outputTokens: opts.outputTokens,
      cachedInputTokens: opts.cachedInputTokens,
      toolResultBytes: 8_000,
      ...(opts.schemaBytes ? { maxToolSchemaBytes: opts.schemaBytes } : {}),
    },
    telemetryMode: "full_io",
    agentScopes: ["root"],
    steps: [
      {
        stepIndex: 0,
        turnIndex: 0,
        agentScopeId: "root",
        spanId: `${opts.id}-s0`,
        rawToolName: opts.toolKey ?? "Read",
        canonicalToolKey: opts.toolKey ?? "Read",
        rawInput: { file_path: "README.md" },
        input: { file_path: "README.md" },
        output: { text: "hello" },
        outputBytes: 8_000,
        hasIoPayload: true,
        ioTruncated: false,
        responsePairingAmbiguous: false,
        mcpEnvelopeUnwrapped: false,
        durationMs: 50,
        timingSource: "span",
        isError: false,
        policy: { sideEffect: "read_only", verified: true },
      },
    ],
  };
}

describe("Token & Cost Economics Engine", () => {
  it("computes accurate Anthropic additive-cache vs OpenAI inclusive-cache pricing and custom config overrides", () => {
    // Anthropic Claude Sonnet 4: $3/M uncached, $0.30/M cached, $15/M output (additive cache)
    const claudeTrace = makePricedTrace({
      id: "00000000-0000-4000-8000-00000000c001",
      model: "claude-sonnet-4-20250514",
      provider: "anthropic",
      inputTokens: 100_000, // uncached
      cachedInputTokens: 400_000, // separate cache reads -> total 500k input, 80% cache hit
      outputTokens: 10_000,
    });
    const claudeEst = estimateTraceCost(claudeTrace, emptyConfig());
    expect(claudeEst.effectiveInputTokens).toBe(500_000);
    expect(claudeEst.uncachedInputTokens).toBe(100_000);
    expect(claudeEst.cachedInputTokens).toBe(400_000);
    // 0.1 * $3 + 0.4 * $0.30 + 0.01 * $15 = $0.30 + $0.12 + $0.15 = $0.57
    expect(claudeEst.estimatedUsd).toBeCloseTo(0.57, 4);
    // Cache savings: 0.4 * ($3 - $0.30) = $1.08
    expect(claudeEst.cacheSavingsUsd).toBeCloseTo(1.08, 4);

    // OpenAI GPT-5: $1.25/M uncached, $0.125/M cached, $10/M output (inclusive cache)
    const openaiTrace = makePricedTrace({
      id: "00000000-0000-4000-8000-00000000c002",
      model: "gpt-5-codex",
      provider: "openai_responses",
      inputTokens: 500_000, // total input INCLUDING cached
      cachedInputTokens: 400_000,
      outputTokens: 10_000,
    });
    const openaiEst = estimateTraceCost(openaiTrace, emptyConfig());
    expect(openaiEst.effectiveInputTokens).toBe(500_000);
    expect(openaiEst.uncachedInputTokens).toBe(100_000);
    expect(openaiEst.cachedInputTokens).toBe(400_000);
    // 0.1 * $1.25 + 0.4 * $0.125 + 0.01 * $10 = $0.125 + $0.05 + $0.10 = $0.275
    expect(openaiEst.estimatedUsd).toBeCloseTo(0.275, 4);

    // Custom model override in habaki.config.json takes precedence and prices self-hosted models
    const cfg = HabakiConfigSchema.parse({
      version: 1,
      tools: {},
      pricing: {
        "custom-vllm-70b": { inputPer1M: 0.5, cachedInputPer1M: 0.1, outputPer1M: 1.5 },
      },
    });
    const resolved = resolveModelPricing("custom-vllm-70b-fp8", cfg.pricing);
    expect(resolved?.rateSource).toBe("config");
    expect(resolved?.inputPer1M).toBe(0.5);
    expect(resolveModelPricing("unknown-private-model", emptyConfig().pricing)).toBeNull();
    expect(formatUsd(0.0042)).toBe("$0.0042");
    expect(formatUsd(12.345)).toBe("$12.35");
  });

  it("integrates scan/cluster cost savings, unpriced model warnings, diff regressions, and executive brief callouts", () => {
    const cfg = HabakiConfigSchema.parse({
      version: 1,
      tools: {
        Read: { sideEffect: "read_only", verified: true },
      },
    });

    const baselineTraces = [1, 2, 3].map((i) =>
      makePricedTrace({
        id: `00000000-0000-4000-8000-00000000c10${i}`,
        model: "claude-sonnet-4-20250514",
        provider: "anthropic",
        inputTokens: 100_000,
        cachedInputTokens: 10_000,
        outputTokens: 5_000,
        schemaBytes: 200_000,
      }),
    );

    const beforeReport = analyzeTraces(baselineTraces, {
      source: "claude_code",
      config: cfg,
      minRuns: 3,
    });
    expect(beforeReport.summary.cost).toBeDefined();
    expect(beforeReport.summary.cost!.estimatedTotalUsd).toBeGreaterThan(1.0);
    expect(beforeReport.summary.cost!.cacheHitRatePct).toBeCloseTo(9.1, 1);
    expect(beforeReport.summary.cost!.estimatedSchemaOverheadUsd).toBeGreaterThan(0);

    expect(beforeReport.clusters).toHaveLength(1);
    const c = beforeReport.clusters[0]!;
    expect(c.enforcedTier).toBe("auto_compilable_read_only");
    expect(c.cost?.projectedCompiledTraceUsd).toBe(0);
    expect(c.cost?.projectedSavingsPer1kRunsUsd).toBeGreaterThan(300);

    const summaryText = formatScanSummary(beforeReport);
    expect(summaryText).toContain("Token usage and estimated cost:");
    const inspectText = formatClusterInspect(beforeReport.clusters[0]!);
    expect(inspectText).toContain("Estimated cost:");
    expect(inspectText).toContain("saved per 1,000 runs");

    // Executive brief highlights both workflow dollar savings and low cache hit rate!
    const brief = buildExecutiveBrief(beforeReport);
    expect(brief.plainSummary).toContain("est. API cost");
    expect(brief.actions.some((a) => a.meaning.includes("per 1,000 runs"))).toBe(true);
    expect(brief.actions.some((a) => a.headline.includes("prompt caching"))).toBe(true);

    // Higher-spend after report triggers cost regression in habaki diff
    const pricierTraces = [1, 2, 3].map((i) =>
      makePricedTrace({
        id: `00000000-0000-4000-8000-00000000c20${i}`,
        model: "claude-sonnet-4-20250514",
        provider: "anthropic",
        inputTokens: 250_000,
        cachedInputTokens: 10_000,
        outputTokens: 15_000,
      }),
    );
    const afterReport = analyzeTraces(pricierTraces, {
      source: "claude_code",
      config: cfg,
      minRuns: 3,
    });
    const diff = diffScanReports(beforeReport, afterReport);
    expect(diff.hasRegressions).toBe(true);
    expect(diff.regressionReasons.some((r) => r.startsWith("cost_increase:"))).toBe(true);
    expect(formatReportDiff(diff, "markdown")).toContain("Estimated API cost");
    expect(formatReportDiff(diff, "text")).toContain("Estimated Cost:");

    // Unpriced model is reported honestly without fabricating USD numbers
    const unknownModelTrace = makePricedTrace({
      id: "00000000-0000-4000-8000-00000000c301",
      model: "my-local-llama-8b",
      provider: "openai_responses",
      inputTokens: 12_000,
      cachedInputTokens: 0,
      outputTokens: 1_500,
    });
    const unpricedReport = analyzeTraces([unknownModelTrace], {
      source: "file",
      config: emptyConfig(),
      minRuns: 3,
    });
    expect(unpricedReport.summary.cost?.estimatedTotalUsd).toBeNull();
    expect(unpricedReport.summary.cost?.unpricedModels).toEqual(["my-local-llama-8b"]);
  });

  it("extracts Claude cache_creation_input_tokens, merges streaming chunks, filters <synthetic>, and prices Claude 5.x tiers", async () => {
    const { parseClaudeCodeRecords } = await import("../src/ingest/local-agents.js");
    const { normalizeTraceBundle } = await import("../src/ingest/normalizer.js");

    const parsed = parseClaudeCodeRecords(
      [
        {
          type: "user",
          sessionId: "claude-real-cache",
          timestamp: "2026-12-08T10:00:00.000Z",
          message: { role: "user", content: "Inspect repository" },
        },
        // Synthetic error turn emitted by Claude Code locally — MUST NOT poison model attribution
        {
          type: "assistant",
          sessionId: "claude-real-cache",
          timestamp: "2026-12-08T10:00:00.500Z",
          message: {
            id: "msg_synth",
            role: "assistant",
            model: "<synthetic>",
            content: [{ type: "text", text: "Interrupted" }],
          },
        },
        // Streaming chunk 1 (partial output_tokens = 2)
        {
          type: "assistant",
          sessionId: "claude-real-cache",
          timestamp: "2026-12-08T10:00:01.000Z",
          message: {
            id: "msg_real_1",
            role: "assistant",
            model: "claude-opus-5-5",
            usage: {
              input_tokens: 50,
              cache_creation_input_tokens: 200_000,
              cache_read_input_tokens: 800_000,
              output_tokens: 2,
            },
            content: [{ type: "tool_use", id: "tu-1", name: "Read", input: { file_path: "README.md" } }],
          },
        },
        // Streaming chunk 2 for same message.id (final output_tokens = 450)
        {
          type: "assistant",
          sessionId: "claude-real-cache",
          timestamp: "2026-12-08T10:00:03.000Z",
          message: {
            id: "msg_real_1",
            role: "assistant",
            model: "claude-opus-5-5",
            usage: {
              input_tokens: 50,
              cache_creation_input_tokens: 200_000,
              cache_read_input_tokens: 800_000,
              output_tokens: 450,
            },
            content: [{ type: "text", text: "Done" }],
          },
        },
        {
          type: "user",
          sessionId: "claude-real-cache",
          timestamp: "2026-12-08T10:00:03.200Z",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "tu-1", content: "# habaki" }],
          },
        },
      ],
      "claude-real-cache",
    );

    const trace = normalizeTraceBundle(parsed.bundle, emptyConfig());
    expect(trace.models).toEqual(["claude-opus-5-5"]);
    expect(trace.totals.outputTokens).toBe(450);
    expect(trace.totals.cacheCreationInputTokens).toBe(200_000);
    expect(trace.totals.cachedInputTokens).toBe(800_000);

    const report = analyzeTraces([trace], {
      source: "claude_code",
      config: emptyConfig(),
      minRuns: 3,
    });
    const cost = report.summary.cost!;
    expect(cost.unpricedModels).toEqual([]);
    // 800,000 / (50 + 200,000 + 800,000) = 79.996% -> 80.0% (NOT 100%!)
    expect(cost.cacheHitRatePct).toBeCloseTo(80.0, 1);
    // Opus 5.5 ($4 in / $5 cache write / $0.20 cache read / $20 out).
    // 0.0002 + 1.00 + 0.16 + 0.009 = $1.1692
    expect(cost.estimatedTotalUsd).toBeCloseTo(1.1692, 4);
  });
});
