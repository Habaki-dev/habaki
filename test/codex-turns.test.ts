import { describe, expect, it } from "vitest";
import { computeScanCostSummary, estimateTraceCost } from "../src/analyze/cost.js";
import { analyzeTraces } from "../src/analyze/pipeline.js";
import { emptyConfig } from "../src/config.js";
import { parseCodexRecords } from "../src/ingest/local-agents.js";
import { normalizeTraceBundle } from "../src/ingest/normalizer.js";

const config = emptyConfig();

describe("Codex model turn preservation", () => {
  it("preserves every distinct token_usage_record turn on a single model without double-counting duplicates or token_count", () => {
    const t0 = Date.parse("2026-12-10T10:00:00.000Z");
    const iso = (offsetMs: number) => new Date(t0 + offsetMs).toISOString();

    const records = [
      {
        timestamp: iso(0),
        type: "session_meta",
        payload: { id: "syn-codex-multi-1", timestamp: iso(0), cwd: "/workspace/demo" },
      },
      {
        timestamp: iso(10),
        type: "turn_context",
        payload: { model: "gpt-5-codex" },
      },
      {
        timestamp: iso(100),
        type: "response_item",
        payload: {
          type: "function_call",
          call_id: "call-1",
          name: "exec_command",
          arguments: JSON.stringify({ cmd: "git status --short" }),
        },
      },
      {
        timestamp: iso(200),
        type: "token_usage_record",
        payload: {
          response_id: "resp-1",
          model: "gpt-5-codex",
          usage: { input_tokens: 4000, cached_input_tokens: 3000, output_tokens: 120, cache_write_input_tokens: 0 },
        },
      },
      // Duplicate replay of resp-1 must be ignored for both tokens and turn count
      {
        timestamp: iso(210),
        type: "token_usage_record",
        payload: {
          response_id: "resp-1",
          model: "gpt-5-codex",
          usage: { input_tokens: 4000, cached_input_tokens: 3000, output_tokens: 120, cache_write_input_tokens: 0 },
        },
      },
      {
        timestamp: iso(220),
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 4000, cached_input_tokens: 3000, output_tokens: 120, cache_write_input_tokens: 0 },
          },
        },
      },
      {
        timestamp: iso(300),
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "call-1",
          output: " M src/app.ts\n",
        },
      },
      {
        timestamp: iso(500),
        type: "token_usage_record",
        payload: {
          response_id: "resp-2",
          model: "gpt-5-codex",
          usage: { input_tokens: 6000, cached_input_tokens: 5000, output_tokens: 80, cache_write_input_tokens: 0 },
        },
      },
      {
        timestamp: iso(800),
        type: "token_usage_record",
        payload: {
          response_id: "resp-3",
          model: "gpt-5-codex",
          usage: { input_tokens: 8000, cached_input_tokens: 7500, output_tokens: 150, cache_write_input_tokens: 0 },
        },
      },
      // Distinct response without response_id is still preserved
      {
        timestamp: iso(1100),
        type: "token_usage_record",
        payload: {
          model: "gpt-5-codex",
          usage: { input_tokens: 9000, cached_input_tokens: 8500, output_tokens: 50, cache_write_input_tokens: 0 },
        },
      },
      {
        timestamp: iso(1150),
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 27000, cached_input_tokens: 24000, output_tokens: 400, cache_write_input_tokens: 0 },
          },
        },
      },
    ];

    const parsed = parseCodexRecords(records, "fallback");
    const rootObs = parsed.bundle.observations.find((o) => o.isRootObservation);
    const genObs = parsed.bundle.observations.filter((o) => o.type === "GENERATION");
    expect(rootObs?.type).toBe("SPAN");
    expect(rootObs?.name).toBe("codex.session");
    expect(genObs).toHaveLength(4);
    expect(genObs.every((g) => g.name === "codex.turn" && g.parentObservationId === rootObs?.id)).toBe(true);
    expect(genObs.map((g) => g.startTime)).toEqual([iso(200), iso(500), iso(800), iso(1100)]);

    const trace = normalizeTraceBundle(parsed.bundle, config);
    expect(trace.models).toEqual(["gpt-5-codex"]);
    expect(trace.usageByModel).toBeUndefined();
    expect(trace.totals.llmTurns).toBe(4);
    expect(trace.totals.unmeteredTurns).toBeUndefined();
    expect(trace.totals.inputTokens).toBe(27000);
    expect(trace.totals.cachedInputTokens).toBe(24000);
    expect(trace.totals.outputTokens).toBe(400);
    expect(trace.totals.toolCalls).toBe(1);
    expect(trace.steps[0]!.canonicalToolKey).toBe("cli:git:status");

    const cost = computeScanCostSummary([trace], config, 0, 0)!;
    expect(cost.totalInputTokens).toBe(27000);
    expect(cost.totalCachedInputTokens).toBe(24000);
    expect(cost.totalOutputTokens).toBe(400);
    expect(cost.unmeteredTurns).toBe(0);
    expect(cost.byModel).toHaveLength(1);
    expect(cost.byModel[0]!.traceCount).toBe(1);

    const report = analyzeTraces([trace], { source: "codex", config });
    expect(report.summary.cost?.unmeteredTurns).toBe(0);
    expect(report.summary.cost?.totalInputTokens).toBe(27000);
  });

  it("preserves A -> B -> A turn counts, prefers payload.model, and ignores trailing unused turn_context models", () => {
    const customConfig = {
      ...config,
      priceRules: [
        { match: "model-a", input: 2, output: 10, cache_read: 0.2, cache_write: 2 },
        { match: "model-b", input: 4, output: 20, cache_read: 0.4, cache_write: 4 },
      ],
    };
    const records = [
      { type: "turn_context", payload: { model: "model-a" } },
      {
        timestamp: "2026-12-10T10:00:01.000Z",
        type: "token_usage_record",
        payload: {
          response_id: "r1",
          usage: { input_tokens: 2000, cached_input_tokens: 1000, output_tokens: 100 },
        },
      },
      // payload.model overrides turn_context for a single turn without clobbering later fallback
      {
        timestamp: "2026-12-10T10:00:02.000Z",
        type: "token_usage_record",
        payload: {
          response_id: "r2",
          model: "model-b",
          usage: { input_tokens: 3000, cached_input_tokens: 2000, output_tokens: 200 },
        },
      },
      {
        timestamp: "2026-12-10T10:00:03.000Z",
        type: "token_usage_record",
        payload: {
          response_id: "r3",
          usage: { input_tokens: 4000, cached_input_tokens: 3000, output_tokens: 50 },
        },
      },
      // Trailing unused model context must not pollute trace.models
      { type: "turn_context", payload: { model: "unused-trailing-model" } },
    ];

    const trace = normalizeTraceBundle(parseCodexRecords(records, "syn-switch").bundle, customConfig);
    expect(trace.totals.llmTurns).toBe(3);
    expect(trace.totals.unmeteredTurns).toBeUndefined();
    expect(trace.models).toEqual(["model-a", "model-b"]);
    expect(trace.usageByModel).toEqual([
      {
        model: "model-a",
        inputTokens: 6000,
        outputTokens: 150,
        cachedInputTokens: 4000,
        cacheCreationInputTokens: 0,
        cacheCreation1hTokens: 0,
      },
      {
        model: "model-b",
        inputTokens: 3000,
        outputTokens: 200,
        cachedInputTokens: 2000,
        cacheCreationInputTokens: 0,
        cacheCreation1hTokens: 0,
      },
    ]);

    const est = estimateTraceCost(trace, customConfig);
    // model-a: (2000*2 + 4000*0.2 + 150*10) / 1e6 = 0.0063
    // model-b: (1000*4 + 2000*0.4 + 200*20) / 1e6 = 0.0088
    expect(est.estimatedUsd).toBeCloseTo(0.0151, 8);
  });

  it("normalizes additive outliers per response, skips empty placeholders, and flags malformed/missing counters as unmetered", () => {
    const records = [
      { type: "turn_context", payload: { model: "gpt-5-codex" } },
      // Empty zero placeholder before real record with same response_id is skipped
      {
        type: "token_usage_record",
        payload: {
          response_id: "r1",
          usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, cache_write_input_tokens: 0 },
        },
      },
      // Additive outlier (input < cached) with explicit zero output is metered
      {
        type: "token_usage_record",
        payload: {
          response_id: "r1",
          usage: { input_tokens: 500, cached_input_tokens: 2000, output_tokens: 0, cache_write_input_tokens: null },
        },
      },
      // Missing output_tokens flags unmeteredTurns while preserving valid inputTokens
      {
        type: "token_usage_record",
        payload: {
          response_id: "r2",
          usage: { input_tokens: 1000, cached_input_tokens: 500 },
        },
      },
      // Negative counter flags unmeteredTurns without subtracting tokens
      {
        type: "token_usage_record",
        payload: {
          response_id: "r3",
          usage: { input_tokens: 1000, cached_input_tokens: -5, output_tokens: 40 },
        },
      },
    ];

    const trace = normalizeTraceBundle(parseCodexRecords(records, "syn-edge").bundle, config);
    expect(trace.totals.llmTurns).toBe(3);
    expect(trace.totals.unmeteredTurns).toBe(2);
    expect(trace.totals.inputTokens).toBe(4500);
    expect(trace.totals.cachedInputTokens).toBe(2500);
    expect(trace.totals.outputTokens).toBe(40);
  });

  it("derives per-turn deltas from cumulative token_count events when token_usage_record is absent", () => {
    const records = [
      { type: "session_meta", payload: { id: "syn-cum-1", cwd: "/workspace/demo" } },
      { type: "turn_context", payload: { model: "gpt-5-codex" } },
      {
        timestamp: "2026-12-10T10:00:01.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { total_token_usage: { input_tokens: 2000, cached_input_tokens: 1000, output_tokens: 100 } },
        },
      },
      // Exact duplicate cumulative snapshot must not add a turn or tokens
      {
        timestamp: "2026-12-10T10:00:02.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { total_token_usage: { input_tokens: 2000, cached_input_tokens: 1000, output_tokens: 100 } },
        },
      },
      // Non-monotonic dip must not subtract or create a spurious turn
      {
        timestamp: "2026-12-10T10:00:03.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { total_token_usage: { input_tokens: 1500, cached_input_tokens: 800, output_tokens: 80 } },
        },
      },
      { type: "turn_context", payload: { model: "gpt-5-codex-mini" } },
      {
        timestamp: "2026-12-10T10:00:04.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { total_token_usage: { input_tokens: 5000, cached_input_tokens: 3500, output_tokens: 250 } },
        },
      },
    ];

    const trace = normalizeTraceBundle(parseCodexRecords(records, "fallback").bundle, config);
    expect(trace.totals.llmTurns).toBe(2);
    expect(trace.totals.unmeteredTurns).toBeUndefined();
    expect(trace.totals.inputTokens).toBe(5000);
    expect(trace.totals.cachedInputTokens).toBe(3500);
    expect(trace.totals.outputTokens).toBe(250);
    expect(trace.usageByModel).toEqual([
      {
        model: "gpt-5-codex",
        inputTokens: 2000,
        outputTokens: 100,
        cachedInputTokens: 1000,
        cacheCreationInputTokens: 0,
        cacheCreation1hTokens: 0,
      },
      {
        model: "gpt-5-codex-mini",
        inputTokens: 3000,
        outputTokens: 150,
        cachedInputTokens: 2500,
        cacheCreationInputTokens: 0,
        cacheCreation1hTokens: 0,
      },
    ]);
  });

  it("retains the fallback unmetered root generation when a Codex rollout has no usage records", () => {
    const records = [
      { type: "session_meta", payload: { id: "syn-no-usage", cwd: "/workspace/demo" } },
      { type: "turn_context", payload: { model: "gpt-5-codex" } },
      {
        timestamp: "2026-12-10T10:00:01.000Z",
        type: "response_item",
        payload: { type: "function_call", call_id: "c1", name: "exec_command", arguments: JSON.stringify({ cmd: "git status" }) },
      },
      {
        timestamp: "2026-12-10T10:00:02.000Z",
        type: "response_item",
        payload: { type: "function_call_output", call_id: "c1", output: "clean\n" },
      },
    ];

    const parsed = parseCodexRecords(records, "fallback");
    const rootObs = parsed.bundle.observations.find((o) => o.isRootObservation);
    expect(rootObs?.type).toBe("GENERATION");

    const trace = normalizeTraceBundle(parsed.bundle, config);
    expect(trace.models).toEqual(["gpt-5-codex"]);
    expect(trace.totals.llmTurns).toBe(1);
    expect(trace.totals.unmeteredTurns).toBe(1);
    expect(trace.totals.toolCalls).toBe(1);
  });

  it("normalizes additive cache outliers per turn in cumulative token_count events regardless of order", () => {
    const customConfig = {
      ...config,
      priceRules: [{ match: "model-a", input: 2, output: 10, cache_read: 0.2, cache_write: 2 }],
    };

    const inclusiveThenAdditive = normalizeTraceBundle(
      parseCodexRecords(
        [
          { type: "turn_context", payload: { model: "model-a" } },
          {
            type: "event_msg",
            payload: {
              type: "token_count",
              info: { total_token_usage: { input_tokens: 2000, cached_input_tokens: 1000, output_tokens: 100 } },
            },
          },
          {
            type: "event_msg",
            payload: {
              type: "token_count",
              info: { total_token_usage: { input_tokens: 2500, cached_input_tokens: 3000, output_tokens: 200 } },
            },
          },
        ],
        "cum-outlier-1",
      ).bundle,
      customConfig,
    );
    const est1 = estimateTraceCost(inclusiveThenAdditive, customConfig);
    expect(est1.effectiveInputTokens).toBe(4500);
    expect(est1.uncachedInputTokens).toBe(1500);

    const additiveThenInclusive = normalizeTraceBundle(
      parseCodexRecords(
        [
          { type: "turn_context", payload: { model: "model-a" } },
          {
            type: "event_msg",
            payload: {
              type: "token_count",
              info: { total_token_usage: { input_tokens: 500, cached_input_tokens: 2000, output_tokens: 100 } },
            },
          },
          {
            type: "event_msg",
            payload: {
              type: "token_count",
              info: { total_token_usage: { input_tokens: 5500, cached_input_tokens: 4000, output_tokens: 200 } },
            },
          },
        ],
        "cum-outlier-2",
      ).bundle,
      customConfig,
    );
    const est2 = estimateTraceCost(additiveThenInclusive, customConfig);
    expect(est2.effectiveInputTokens).toBe(7500);
    expect(est2.uncachedInputTokens).toBe(3500);
  });

  it("keeps early turns before any turn_context unattributed instead of retroactively assigning a later model", () => {
    const records = [
      {
        type: "token_usage_record",
        payload: { response_id: "r1", usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100 } },
      },
      { type: "turn_context", payload: { model: "model-a" } },
      {
        type: "token_usage_record",
        payload: { response_id: "r2", usage: { input_tokens: 2000, cached_input_tokens: 0, output_tokens: 100 } },
      },
      { type: "turn_context", payload: { model: "model-b" } },
      {
        type: "token_usage_record",
        payload: { response_id: "r3", usage: { input_tokens: 3000, cached_input_tokens: 0, output_tokens: 100 } },
      },
    ];
    const parsed = parseCodexRecords(records, "early-unattributed");
    const genModels = parsed.bundle.observations
      .filter((o) => o.type === "GENERATION")
      .map((o) => o.model ?? null);
    expect(genModels).toEqual([null, "model-a", "model-b"]);
  });

  it("preserves missing-direction empty usage records as unmetered and lets a later complete response_id supersede a partial one", () => {
    const droppedEmpty = normalizeTraceBundle(
      parseCodexRecords(
        [
          { type: "turn_context", payload: { model: "gpt-5-codex" } },
          { type: "token_usage_record", payload: { response_id: "r1", usage: { input_tokens: 1000, output_tokens: 50 } } },
          { type: "token_usage_record", payload: { response_id: "r2", usage: {} } },
        ],
        "empty-usage",
      ).bundle,
      config,
    );
    expect(droppedEmpty.totals.llmTurns).toBe(2);
    expect(droppedEmpty.totals.unmeteredTurns).toBe(1);

    const partialThenComplete = normalizeTraceBundle(
      parseCodexRecords(
        [
          { type: "turn_context", payload: { model: "gpt-5-codex" } },
          { type: "token_usage_record", payload: { response_id: "r1", usage: { input_tokens: 1000, output_tokens: null } } },
          { type: "token_usage_record", payload: { response_id: "r1", usage: { input_tokens: 1000, output_tokens: 250 } } },
        ],
        "partial-then-complete",
      ).bundle,
      config,
    );
    expect(partialThenComplete.totals.llmTurns).toBe(1);
    expect(partialThenComplete.totals.inputTokens).toBe(1000);
    expect(partialThenComplete.totals.outputTokens).toBe(250);
    expect(partialThenComplete.totals.unmeteredTurns).toBeUndefined();
  });
});
