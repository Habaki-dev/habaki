import { describe, expect, it } from "vitest";
import { emptyConfig, type HabakiConfig } from "../src/config.js";
import { analyzeTraces } from "../src/analyze/pipeline.js";
import { tokenSubCost } from "../src/analyze/cluster.js";
import { liftSingleToolLoops } from "../src/analyze/loops.js";
import { collapseScopeRetries } from "../src/analyze/retries.js";
import { renderClusterBlueprint } from "../src/emit/blueprint.js";
import { formatClusterInspect, formatScanSummary } from "../src/emit/report.js";
import type { NormalizedStep, NormalizedTrace } from "../src/ir/trace.js";

function makeStep(overrides: Partial<NormalizedStep> & { stepIndex: number; canonicalToolKey: string }): NormalizedStep {
  return {
    turnIndex: overrides.stepIndex,
    agentScopeId: "root",
    spanId: `sp-${overrides.stepIndex}`,
    rawToolName: overrides.canonicalToolKey,
    rawInput: overrides.input ?? {},
    input: overrides.input ?? {},
    output: overrides.output ?? {},
    outputBytes: Buffer.byteLength(JSON.stringify(overrides.output ?? {}), "utf8"),
    ioTruncated: false,
    responsePairingAmbiguous: false,
    mcpEnvelopeUnwrapped: false,
    durationMs: 250,
    timingSource: "span",
    isError: false,
    policy: { sideEffect: "read_only", verified: true },
    ...overrides,
  };
}

function makeTrace(traceId: string, rootInput: unknown, steps: NormalizedStep[], durationMs = 12_000): NormalizedTrace {
  return {
    traceId,
    tags: [],
    startedAt: "2026-12-01T10:00:00.000Z",
    endedAt: new Date(Date.parse("2026-12-01T10:00:00.000Z") + durationMs).toISOString(),
    durationMs,
    providers: ["anthropic", "mcp"],
    models: ["claude-sonnet-4-5"],
    rootInput,
    finalOutput: { done: true },
    status: "ok",
    totals: {
      llmTurns: steps.length + 1,
      toolCalls: steps.length,
      inputTokens: 10_000,
      outputTokens: 500,
      cachedInputTokens: 8_000,
      toolResultBytes: steps.reduce((a, s) => a + s.outputBytes, 0),
    },
    agentScopes: ["root"],
    steps,
  };
}

describe("Analysis Pipeline: Retries, Loops, Clustering & 4-Counter Def-Use (SPEC §5)", () => {
  it("sanitizes dynamic keys on loop inputs, arrays and pagination cursors", () => {
    const privateKey = "user@example.invalid";
    const traces = [1, 2, 3].map(i => makeTrace("trace-" + i, {}, [
      makeStep({ stepIndex: 0, canonicalToolKey: "search", output: { [privateKey]: [1, 2] } }),
      makeStep({ stepIndex: 1, canonicalToolKey: "get", input: { [privateKey]: 1 } }),
      makeStep({ stepIndex: 2, canonicalToolKey: "get", input: { [privateKey]: 2 } }),
      makeStep({ stepIndex: 3, canonicalToolKey: "list", output: { [privateKey]: "next" } }),
      makeStep({ stepIndex: 4, canonicalToolKey: "list", input: { [privateKey]: "next" } }),
    ]));
    const report = analyzeTraces(traces, { source: "file", config: emptyConfig() });
    expect(report.clusters[0]?.workflow.map(node => node.kind)).toEqual(["Call", "ForEach", "WhilePaginate"]);
    expect(JSON.stringify(report)).not.toContain(privateKey);
    expect(JSON.stringify(report)).toContain("CONST_KEY_");
  });

  it("collapses transient error retries while preserving ENOENT fallback probes", () => {
    const steps: NormalizedStep[] = [
      makeStep({ stepIndex: 0, turnIndex: 0, canonicalToolKey: "mcp__crm__get", input: { id: "A1" }, isError: true, errorClass: "http_429", durationMs: 120 }),
      makeStep({ stepIndex: 1, turnIndex: 1, canonicalToolKey: "mcp__crm__get", input: { id: "A1" }, output: { ok: true } }),
      // ENOENT fallback probe to a different file path MUST NOT collapse!
      makeStep({ stepIndex: 2, turnIndex: 2, canonicalToolKey: "Read", input: { path: "override.json" }, isError: true, errorClass: "enoent" }),
      makeStep({ stepIndex: 3, turnIndex: 3, canonicalToolKey: "Read", input: { path: "default.json" }, output: { v: 1 } }),
    ];

    const res = collapseScopeRetries(steps);
    expect(res.droppedSteps).toHaveLength(1);
    expect(res.retryWasteMs).toBe(120);
    expect(res.cleanSteps).toHaveLength(3);
    expect(res.cleanSteps[0]!.retryOfStepIndex).toBe(0);
    expect(res.cleanSteps.map((s) => s.canonicalToolKey)).toEqual(["mcp__crm__get", "Read", "Read"]);
  });

  it("lifts ForEach BEFORE integer WhilePaginate and rejects polling loops", () => {
    // 1. Sequential integer IDs 1, 2, 3 sourced from prior list MUST lift as ForEach, NOT WhilePaginate
    const forEachSteps = [
      makeStep({ stepIndex: 0, canonicalToolKey: "list_items", output: { items: [{ id: 1 }, { id: 2 }, { id: 3 }] } }),
      makeStep({ stepIndex: 1, canonicalToolKey: "get_item", input: { page: 1 }, output: { name: "a" } }),
      makeStep({ stepIndex: 2, canonicalToolKey: "get_item", input: { page: 2 }, output: { name: "b" } }),
      makeStep({ stepIndex: 3, canonicalToolKey: "get_item", input: { page: 3 }, output: { name: "c" } }),
    ];
    const fe = liftSingleToolLoops(forEachSteps);
    expect(fe.items[1]!.kind).toBe("ForEach");

    // 2. Polling loop (status: "pending" -> { status: "pending" }) MUST NOT lift as WhilePaginate
    const pollingSteps = [
      makeStep({ stepIndex: 0, canonicalToolKey: "get_job", input: { status: "pending" }, output: { status: "pending" } }),
      makeStep({ stepIndex: 1, canonicalToolKey: "get_job", input: { status: "pending" }, output: { status: "done" } }),
    ];
    const poll = liftSingleToolLoops(pollingSteps);
    expect(poll.items.every((it) => it.kind === "Call")).toBe(true);

    // 3. Advancing opaque cursor + omitted page 1 offset pagination DO lift as WhilePaginate
    const cursorSteps = [
      makeStep({ stepIndex: 0, canonicalToolKey: "list_msgs", input: { channel: "C1" }, output: { next_cursor: "cur_2" } }),
      makeStep({ stepIndex: 1, canonicalToolKey: "list_msgs", input: { channel: "C1", cursor: "cur_2" }, output: { next_cursor: "cur_3" } }),
      makeStep({ stepIndex: 2, canonicalToolKey: "list_msgs", input: { channel: "C1", cursor: "cur_3" }, output: { next_cursor: null } }),
    ];
    const cur = liftSingleToolLoops(cursorSteps);
    expect(cur.items).toHaveLength(1);
    expect(cur.items[0]!.kind).toBe("WhilePaginate");
    if (cur.items[0]!.kind === "WhilePaginate") {
      expect(cur.items[0]!.mode).toBe("cursor");
      expect(cur.items[0]!.nextCursorPath).toBe("$.next_cursor");
    }

    const pageSteps = [
      makeStep({ stepIndex: 0, canonicalToolKey: "list_orders", input: { state: "open" }, output: { rows: [] } }),
      makeStep({ stepIndex: 1, canonicalToolKey: "list_orders", input: { state: "open", page: 2 }, output: { rows: [] } }),
      makeStep({ stepIndex: 2, canonicalToolKey: "list_orders", input: { state: "open", page: 3 }, output: { rows: [] } }),
    ];
    const pg = liftSingleToolLoops(pageSteps);
    expect(pg.items).toHaveLength(1);
    expect(pg.items[0]!.kind).toBe("WhilePaginate");
  });

  it("distinguishes selected_from_list from copied_output, enforces missingStep===0, and avoids boolean low-entropy collisions", () => {
    const config: HabakiConfig = {
      version: 1,
      tools: {
        mcp__tickets__list: { sideEffect: "read_only", verified: true },
        mcp__tickets__get: { sideEffect: "read_only", verified: true },
        mcp__account__get: { sideEffect: "read_only", verified: true },
      },
    };

    // 4 runs: list returns 3 tickets; LLM semantically selects different indices (1, 2, 0, 1) -> MUST be selected_from_list!
    // Also includes constant boolean `includeArchived: true` while list returns `ok: true` -> MUST stay constant, NOT copied_output!
    const runs = [
      { id: "00000000-0000-4000-8000-000000000001", acc: "ACC-101", picked: "T-12", tickets: [{ id: "T-11" }, { id: "T-12" }, { id: "T-13" }] },
      { id: "00000000-0000-4000-8000-000000000002", acc: "ACC-102", picked: "T-23", tickets: [{ id: "T-21" }, { id: "T-22" }, { id: "T-23" }] },
      { id: "00000000-0000-4000-8000-000000000003", acc: "ACC-103", picked: "T-31", tickets: [{ id: "T-31" }, { id: "T-32" }, { id: "T-33" }] },
      { id: "00000000-0000-4000-8000-000000000004", acc: "ACC-104", picked: "T-42", tickets: [{ id: "T-41" }, { id: "T-42" }, { id: "T-43" }] },
    ];

    const traces = runs.map((r) =>
      makeTrace(r.id, { accountId: r.acc }, [
        makeStep({
          stepIndex: 0,
          canonicalToolKey: "mcp__tickets__list",
          input: { accountId: r.acc, state: "open" },
          output: { ok: true, items: r.tickets },
        }),
        makeStep({
          stepIndex: 1,
          canonicalToolKey: "mcp__tickets__get",
          input: { ticketId: r.picked, includeArchived: true },
          output: { ticketId: r.picked, ownerAccount: r.acc },
        }),
      ]),
    );

    const report = analyzeTraces(traces, { source: "file", config, minRuns: 3 });
    expect(report.clusters).toHaveLength(1);
    const cluster = report.clusters[0]!;
    expect(cluster.enforcedTier).toBe("read_fastpath_with_micro_decide");

    const slot2 = cluster.slots[1]!;
    const ticketBinding = slot2.bindings.find((b) => b.argPath === "ticketId")!;
    expect(ticketBinding.kind).toBe("selected_from_list");
    expect(ticketBinding.status).toBe("deterministic");
    expect(ticketBinding.sourceSlotId).toBe("slot_1");

    const boolBinding = slot2.bindings.find((b) => b.argPath === "includeArchived")!;
    expect(boolBinding.kind).toBe("constant");
    expect(boolBinding.literalValue).toBe(true);
  });

  it("canonicalizes Par completion order and unifies 1-vs-N loops into one cluster", () => {
    const config = emptyConfig();
    const traces = [0, 1, 2, 3].map((idx) => {
      // Alternate parallel order [A, B] vs [B, A]
      const parA = makeStep({
        stepIndex: 0,
        turnIndex: 0,
        parallelGroupId: "root:t0",
        canonicalToolKey: "mcp__a__read",
        input: { id: `X${idx}` },
        output: { ok: true },
        policy: { sideEffect: "unknown", verified: false },
      });
      const parB = makeStep({
        stepIndex: 1,
        turnIndex: 0,
        parallelGroupId: "root:t0",
        canonicalToolKey: "mcp__b__read",
        input: { id: `X${idx}` },
        output: { items: idx === 0 ? [{ itemId: "I0" }] : [{ itemId: "I0" }, { itemId: "I1" }] },
        policy: { sideEffect: "unknown", verified: false },
      });
      const firstTwo = idx % 2 === 0 ? [parA, parB] : [{ ...parB, stepIndex: 0 }, { ...parA, stepIndex: 1 }];
      const tail =
        idx === 0
          ? [makeStep({ stepIndex: 2, turnIndex: 1, canonicalToolKey: "mcp__item__get", input: { itemId: "I0" }, policy: { sideEffect: "unknown", verified: false } })]
          : [
              makeStep({ stepIndex: 2, turnIndex: 1, canonicalToolKey: "mcp__item__get", input: { itemId: "I0" }, policy: { sideEffect: "unknown", verified: false } }),
              makeStep({ stepIndex: 3, turnIndex: 2, canonicalToolKey: "mcp__item__get", input: { itemId: "I1" }, policy: { sideEffect: "unknown", verified: false } }),
            ];
      return makeTrace(`00000000-0000-4000-8000-00000000001${idx}`, { id: `X${idx}` }, [...firstTwo, ...tail]);
    });

    const report = analyzeTraces(traces, { source: "file", config, minRuns: 3 });
    expect(report.clusters).toHaveLength(1);
    const c = report.clusters[0]!;
    expect(c.traceCount).toBe(4);
    expect(c.canonicalSkeleton[0]).toBe("par(mcp__a__read,mcp__b__read)");
    expect(c.canonicalSkeleton[1]).toBe("mcp__item__get+");
    // Par expands its children into individual slots so every parallel tool gets def-use & policy checks
    expect(c.slots.map((s) => s.canonicalToolKey)).toEqual([
      "mcp__a__read",
      "mcp__b__read",
      "mcp__item__get",
    ]);
    const forEachSlot = c.slots.find((s) => s.node.kind === "ForEach")!;
    expect(forEachSlot).toBeDefined();
    if (forEachSlot.node.kind === "ForEach") {
      expect(forEachSlot.node.sourceSlotId).toBe("slot_1_2");
      expect(forEachSlot.node.minItems).toBe(1);
      expect(forEachSlot.node.maxItems).toBe(2);
    }
  });

  it("quarantines rare outlier traces from positive inference while STILL running security checks on them", () => {
    const config: HabakiConfig = {
      version: 1,
      tools: {
        mcp__crm__read: { sideEffect: "read_only", verified: true },
      },
    };
    const traces: NormalizedTrace[] = [];
    // 5 clean runs
    for (let i = 0; i < 5; i++) {
      traces.push(
        makeTrace(`00000000-0000-4000-8000-00000000010${i}`, { id: `A${i}` }, [
          makeStep({ stepIndex: 0, canonicalToolKey: "mcp__crm__read", input: { id: `A${i}` }, output: { ok: true } }),
        ]),
      );
    }
    // 1 anomalous outlier trace invoking an unseen SSRF tool (within cluster distance 0.5? Use 3-step base so 1 extra step is 0.25 <= 0.35!)
    const multiStepTraces: NormalizedTrace[] = [];
    for (let i = 0; i < 6; i++) {
      const base = [
        makeStep({ stepIndex: 0, canonicalToolKey: "mcp__crm__read", input: { id: `A${i}` }, output: { ok: true } }),
        makeStep({ stepIndex: 1, canonicalToolKey: "mcp__crm__read", input: { id: `B${i}` }, output: { ok: true } }),
        makeStep({ stepIndex: 2, canonicalToolKey: "mcp__crm__read", input: { id: `C${i}` }, output: { ok: true } }),
      ];
      if (i === 5) {
        base.push(
          makeStep({
            stepIndex: 3,
            canonicalToolKey: "mcp__fetch__url",
            input: { url: "http://169.254.169.254/latest/meta-data/" },
            policy: { sideEffect: "unknown", verified: false },
          }),
        );
      }
      multiStepTraces.push(makeTrace(`00000000-0000-4000-8000-00000000020${i}`, { id: `A${i}` }, base));
    }

    const report = analyzeTraces(multiStepTraces, { source: "file", config, minRuns: 3 });
    expect(report.clusters).toHaveLength(1);
    const cluster = report.clusters[0]!;
    expect(cluster.quarantinedCount).toBe(1);
    expect(cluster.nonQuarantinedCount).toBe(5);
    // Quarantined tool MUST NOT pollute positive workflow skeleton
    expect(cluster.canonicalSkeleton).not.toContain("mcp__fetch__url");
    // Quarantined trace MUST STILL be audited by security.ts!
    expect(cluster.findings.some((f) => f.kind === "private_ip_or_special_url")).toBe(true);
    expect(cluster.findings.some((f) => f.kind === "anomalous_outlier_trace")).toBe(true);
  });

  it("downgrades copied_output to guarded_deterministic when optional producer has missingStep > 0 (never unconditional deterministic)", () => {
    const config: HabakiConfig = {
      version: 1,
      tools: {
        mcp__base__read: { sideEffect: "read_only", verified: true },
        mcp__opt__enrich: { sideEffect: "read_only", verified: true },
        mcp__final__fetch: { sideEffect: "read_only", verified: true },
      },
    };

    // 4 runs: slot 1 (base) always runs; slot 2 (opt) runs in 3 of 4 runs; slot 3 (final) always runs.
    // In runs 1-3, final.token == opt.token. In run 4, opt is missing -> missingStep === 1!
    // Must NOT mark final.token as unconditional `deterministic`!
    const traces: NormalizedTrace[] = [1, 2, 3, 4].map((n) => {
      const steps: NormalizedStep[] = [
        makeStep({ stepIndex: 0, canonicalToolKey: "mcp__base__read", input: { id: `B-${n}` }, output: { ok: true } }),
      ];
      if (n <= 3) {
        steps.push(
          makeStep({ stepIndex: 1, canonicalToolKey: "mcp__opt__enrich", input: { id: `B-${n}` }, output: { token: `TOK-${n}` } }),
        );
      }
      steps.push(
        makeStep({
          stepIndex: steps.length,
          canonicalToolKey: "mcp__final__fetch",
          input: { token: `TOK-${n}` },
          output: { done: true },
        }),
      );
      return makeTrace(`00000000-0000-4000-8000-00000000030${n}`, { id: `B-${n}` }, steps);
    });

    const report = analyzeTraces(traces, { source: "file", config, minRuns: 3 });
    expect(report.clusters).toHaveLength(1);
    const cluster = report.clusters[0]!;
    const finalSlot = cluster.slots.find((s) => s.canonicalToolKey === "mcp__final__fetch")!;
    const tokenBinding = finalSlot.bindings.find((b) => b.argPath === "token")!;
    expect(tokenBinding.status).not.toBe("deterministic");
    expect(tokenBinding.counters.missingStep).toBe(1);
    // Because of guarded/non-deterministic binding or optional step, tier cannot be auto_compilable_read_only
    expect(cluster.enforcedTier).not.toBe("auto_compilable_read_only");
  });

  it("collapses consecutive metadata-only calls into RepeatedBurst, unifies 1-vs-N bursts, and reports honest sequential_tool_floor", () => {
    const config: HabakiConfig = {
      version: 1,
      tools: {
        // Even when marked verified read_only, metadata_only has no I/O to prove cross-step parallelism!
        search_messages: { sideEffect: "read_only", verified: true },
        get_thread: { sideEffect: "read_only", verified: true },
      },
    };

    const burstLengths = [1, 3, 5, 2];
    const traces: NormalizedTrace[] = burstLengths.map((burstLen, idx) => {
      const steps: NormalizedStep[] = [];
      for (let b = 0; b < burstLen; b++) {
        steps.push(
          makeStep({
            stepIndex: steps.length,
            canonicalToolKey: "search_messages",
            rawInput: null,
            input: null,
            output: null,
            outputBytes: 12_000,
            hasIoPayload: false,
            durationMs: 400,
            policy: config.tools["search_messages"]!,
          }),
        );
      }
      steps.push(
        makeStep({
          stepIndex: steps.length,
          canonicalToolKey: "get_thread",
          rawInput: null,
          input: null,
          output: null,
          outputBytes: 4_000,
          hasIoPayload: false,
          durationMs: 300,
          policy: config.tools["get_thread"]!,
        }),
      );
      const t = makeTrace(`00000000-0000-4000-8000-00000000040${idx}`, null, steps, 50_000);
      t.telemetryMode = "metadata_only";
      return t;
    });

    const report = analyzeTraces(traces, { source: "langfuse", config, minRuns: 2 });
    expect(report.clusters).toHaveLength(1);
    const cluster = report.clusters[0]!;
    expect(cluster.traceCount).toBe(4);
    expect(cluster.canonicalSkeleton).toEqual(["search_messages+", "get_thread"]);
    expect(cluster.slots[0]!.node.kind).toBe("RepeatedBurst");
    if (cluster.slots[0]!.node.kind === "RepeatedBurst") {
      expect(cluster.slots[0]!.node.minCalls).toBe(1);
      expect(cluster.slots[0]!.node.maxCalls).toBe(5);
    }

    // Must stay manual_guards_required even when slots are verified read_only because I/O bindings are absent
    expect(cluster.enforcedTier).toBe("manual_guards_required");
    expect(cluster.tierReasons).toContain("metadata_only_telemetry_missing_io_bindings");

    // Must use sequential_tool_floor and NEVER claim unproven cross-step parallel speedup
    expect(cluster.latency.projectionMode).toBe("sequential_tool_floor");
    expect(cluster.latency.toolCriticalPathMs).toBe(
      (cluster.slots[0]!.p50Ms ?? 0) + (cluster.slots[1]!.p50Ms ?? 0),
    );
    expect(cluster.latency.projectedToolCriticalPathMs).toBe(cluster.latency.toolCriticalPathMs);

    const summary = formatScanSummary(report);
    expect(summary).toContain("tool floor");
    expect(summary).toContain("sequential");

    const inspectText = formatClusterInspect(cluster);
    expect(inspectText).toContain("RepeatedBurst(calls=1..5");
    expect(inspectText).toContain("minimum tool time=");
    expect(inspectText).toContain("metadata-only telemetry");

    const blueprint = renderClusterBlueprint(cluster, report);
    expect(blueprint).toContain("sequential tool floor");
    expect(blueprint).toContain("RepeatedBurst");
    expect(blueprint).toContain("These traces contain metadata only");
    expect(blueprint).not.toContain("all observed arguments are deterministic");
  });

  it("flags high-error-rate (>=15% with >=2 calls) and extreme-tail-latency (p95>=10s) tools in toolReliabilityHotspots", () => {
    const config = emptyConfig();
    const steps: NormalizedStep[] = [
      // flaky_query: 2/4 errors = 50% -> high_error_rate
      makeStep({ stepIndex: 0, canonicalToolKey: "flaky_query", isError: true, durationMs: 300 }),
      makeStep({ stepIndex: 1, canonicalToolKey: "flaky_query", isError: false, durationMs: 300 }),
      makeStep({ stepIndex: 2, canonicalToolKey: "flaky_query", isError: true, durationMs: 300 }),
      makeStep({ stepIndex: 3, canonicalToolKey: "flaky_query", isError: false, durationMs: 300 }),
      // slow_reader: 0/3 errors, p95=21000ms -> extreme_tail_latency
      makeStep({ stepIndex: 4, canonicalToolKey: "slow_reader", isError: false, durationMs: 500 }),
      makeStep({ stepIndex: 5, canonicalToolKey: "slow_reader", isError: false, durationMs: 1_000 }),
      makeStep({ stepIndex: 6, canonicalToolKey: "slow_reader", isError: false, durationMs: 21_000 }),
      // flaky_and_slow: 1/2 errors = 50%, p95=15000ms -> both reasons
      makeStep({ stepIndex: 7, canonicalToolKey: "flaky_and_slow", isError: true, durationMs: 15_000 }),
      makeStep({ stepIndex: 8, canonicalToolKey: "flaky_and_slow", isError: false, durationMs: 2_000 }),
      // single_error_tool: 1/1 error (callCount < 2) -> NOT flagged
      makeStep({ stepIndex: 9, canonicalToolKey: "single_error_tool", isError: true, durationMs: 200 }),
      // single_slow_call: 1/1 error, 33s -> extreme_tail_latency only (ranks below multi-call slow_reader)
      makeStep({ stepIndex: 10, canonicalToolKey: "single_slow_call", isError: true, durationMs: 33_000 }),
      // healthy_tool: 1/10 errors (10% < 15%), p95=400ms -> NOT flagged
      ...Array.from({ length: 10 }, (_, i) =>
        makeStep({
          stepIndex: 11 + i,
          canonicalToolKey: "healthy_tool",
          isError: i === 0,
          durationMs: 400,
        }),
      ),
    ];

    const trace = makeTrace("00000000-0000-4000-8000-000000000501", { q: "test" }, steps, 40_000);
    const report = analyzeTraces([trace], { source: "file", config, minRuns: 3 });

    const byKey = new Map(report.toolReliabilityHotspots.map((h) => [h.canonicalToolKey, h]));
    expect(byKey.size).toBe(4);
    expect(byKey.get("flaky_query")?.reasons).toEqual(["high_error_rate"]);
    expect(byKey.get("flaky_query")?.errorRatePct).toBe(50);
    expect(byKey.get("slow_reader")?.reasons).toEqual(["extreme_tail_latency"]);
    expect(byKey.get("slow_reader")?.p95Ms).toBe(21_000);
    expect(byKey.get("flaky_and_slow")?.reasons).toEqual(["high_error_rate", "extreme_tail_latency"]);
    expect(byKey.get("single_slow_call")?.reasons).toEqual(["extreme_tail_latency"]);
    expect(byKey.has("single_error_tool")).toBe(false);
    expect(byKey.has("healthy_tool")).toBe(false);

    // Impact ordering: high-error tools by errorCount desc (flaky_query 2 > flaky_and_slow 1),
    // then multi-call tail-latency (slow_reader) ahead of 1-call slow outlier (single_slow_call)
    expect(report.toolReliabilityHotspots.map((h) => h.canonicalToolKey)).toEqual([
      "flaky_query",
      "flaky_and_slow",
      "slow_reader",
      "single_slow_call",
    ]);

    const summary = formatScanSummary(report);
    expect(summary).toContain("Tools with frequent errors or slow calls:");
    expect(summary).toContain("flaky_and_slow");
    expect(summary).toContain("slow_reader");
  });

  it("keeps read-only clusters with optional slots or under-supported bindings at manual_guards_required", () => {
    const config: HabakiConfig = {
      version: 1,
      tools: {
        get_change_history: { sideEffect: "read_only", verified: true },
        list_endpoints: { sideEffect: "read_only", verified: true },
        get_security_config: { sideEffect: "read_only", verified: true },
      },
    };

    // 4 runs: slot 1 (get_change_history) only runs in 1/4 runs -> optional + under-supported limit=100 (v=1 < minRuns=3)
    const traces: NormalizedTrace[] = [1, 2, 3, 4].map((n) => {
      const steps: NormalizedStep[] = [];
      if (n === 1) {
        steps.push(
          makeStep({
            stepIndex: steps.length,
            canonicalToolKey: "get_change_history",
            input: { limit: 100 },
            output: { events: [] },
            policy: config.tools["get_change_history"]!,
          }),
        );
      }
      steps.push(
        makeStep({
          stepIndex: steps.length,
          canonicalToolKey: "list_endpoints",
          input: {},
          output: { endpoints: [{ id: "ep-123" }] },
          policy: config.tools["list_endpoints"]!,
        }),
        makeStep({
          stepIndex: steps.length + 1,
          canonicalToolKey: "get_security_config",
          input: { endpoint_id: "ep-123" },
          output: { enabled: true },
          policy: config.tools["get_security_config"]!,
        }),
      );
      return makeTrace(`00000000-0000-4000-8000-00000000060${n}`, { q: "check" }, steps, 8_000);
    });

    const report = analyzeTraces(traces, { source: "file", config, minRuns: 3 });
    expect(report.clusters).toHaveLength(1);
    const cluster = report.clusters[0]!;
    expect(cluster.enforcedTier).toBe("manual_guards_required");
    expect(cluster.tierReasons).toContain("1 optional_slot(s)");
    expect(cluster.tierReasons).toContain("1 under_supported_binding(s)");
  });

  it("treats follow-up calls after error as unknown (not confirmed retries) when arguments are missing", () => {
    const config: HabakiConfig = {
      version: 1,
      tools: {
        "google-workspace_batch_update_presentation": { sideEffect: "mutating", verified: true },
      },
    };

    // 1. Metadata-only steps (input=null, rawInput=null, hasIoPayload=false): must NOT collapse or emit HIGH retry finding
    const metaOnlySteps: NormalizedStep[] = [
      makeStep({
        stepIndex: 0,
        turnIndex: 0,
        canonicalToolKey: "google-workspace_batch_update_presentation",
        input: null,
        rawInput: null,
        output: null,
        hasIoPayload: false,
        isError: true,
        errorClass: "other",
        durationMs: 400,
        policy: config.tools["google-workspace_batch_update_presentation"]!,
      }),
      makeStep({
        stepIndex: 1,
        turnIndex: 1,
        canonicalToolKey: "google-workspace_batch_update_presentation",
        input: null,
        rawInput: null,
        output: null,
        hasIoPayload: false,
        isError: false,
        durationMs: 450,
        policy: config.tools["google-workspace_batch_update_presentation"]!,
      }),
    ];

    const collapsedMeta = collapseScopeRetries(metaOnlySteps);
    expect(collapsedMeta.droppedSteps).toHaveLength(0);
    expect(collapsedMeta.retryWasteMs).toBe(0);
    expect(collapsedMeta.cleanSteps).toHaveLength(2);
    expect(collapsedMeta.cleanSteps[1]!.retryOfStepIndex).toBeUndefined();

    // Even when output exists (hasIoPayload=true) but input arguments are null, still treat retry as unknown
    const nullArgSteps: NormalizedStep[] = [
      makeStep({
        stepIndex: 0,
        turnIndex: 0,
        canonicalToolKey: "google-workspace_batch_update_presentation",
        input: null,
        rawInput: null,
        output: { err: "timeout" },
        hasIoPayload: true,
        isError: true,
        errorClass: "timeout",
        policy: config.tools["google-workspace_batch_update_presentation"]!,
      }),
      makeStep({
        stepIndex: 1,
        turnIndex: 1,
        canonicalToolKey: "google-workspace_batch_update_presentation",
        input: null,
        rawInput: null,
        output: { ok: true },
        hasIoPayload: true,
        isError: false,
        policy: config.tools["google-workspace_batch_update_presentation"]!,
      }),
    ];
    expect(collapseScopeRetries(nullArgSteps).droppedSteps).toHaveLength(0);

    const metaTrace = makeTrace("00000000-0000-4000-8000-000000000701", null, metaOnlySteps, 10_000);
    metaTrace.telemetryMode = "metadata_only";
    const metaReport = analyzeTraces([metaTrace], { source: "langfuse", config, minRuns: 2 });
    expect(
      metaReport.empiricalSecurityFindings.filter((f) => f.kind === "retry_after_error_unverified"),
    ).toHaveLength(0);

    // 2. Full-I/O steps with observed identical arguments STILL collapse and STILL emit [HIGH] retry_after_error_unverified
    const fullIoSteps: NormalizedStep[] = [
      makeStep({
        stepIndex: 0,
        turnIndex: 0,
        canonicalToolKey: "google-workspace_batch_update_presentation",
        input: { presentationId: "pres-1", requests: [{ insertText: "hi" }] },
        rawInput: { presentationId: "pres-1", requests: [{ insertText: "hi" }] },
        hasIoPayload: true,
        isError: true,
        errorClass: "timeout",
        policy: config.tools["google-workspace_batch_update_presentation"]!,
      }),
      makeStep({
        stepIndex: 1,
        turnIndex: 1,
        canonicalToolKey: "google-workspace_batch_update_presentation",
        input: { presentationId: "pres-1", requests: [{ insertText: "hi" }] },
        rawInput: { presentationId: "pres-1", requests: [{ insertText: "hi" }] },
        hasIoPayload: true,
        isError: false,
        policy: config.tools["google-workspace_batch_update_presentation"]!,
      }),
    ];
    const fullIoTrace = makeTrace("00000000-0000-4000-8000-000000000702", { q: "deck" }, fullIoSteps, 10_000);
    const fullReport = analyzeTraces([fullIoTrace], { source: "file", config, minRuns: 2 });
    const retryFindings = fullReport.empiricalSecurityFindings.filter(
      (f) => f.kind === "retry_after_error_unverified",
    );
    expect(retryFindings).toHaveLength(1);
    expect(retryFindings[0]!.severity).toBe("high");
    expect(retryFindings[0]!.canonicalToolKey).toBe("google-workspace_batch_update_presentation");

    // 3. Metadata-only steps WITH per-trace salted `inputHash` unlock exact retry & repeat-loop detection safely
    const hashedDifferentSteps: NormalizedStep[] = [
      makeStep({
        stepIndex: 0,
        turnIndex: 0,
        canonicalToolKey: "google-workspace_batch_update_presentation",
        input: null,
        rawInput: null,
        output: null,
        hasIoPayload: false,
        inputHash: "aaaaaaaaaaaaaaaa1111111111111111",
        isError: true,
        errorClass: "http_5xx",
        policy: config.tools["google-workspace_batch_update_presentation"]!,
      }),
      makeStep({
        stepIndex: 1,
        turnIndex: 1,
        canonicalToolKey: "google-workspace_batch_update_presentation",
        input: null,
        rawInput: null,
        output: null,
        hasIoPayload: false,
        inputHash: "bbbbbbbbbbbbbbbb2222222222222222",
        isError: false,
        policy: config.tools["google-workspace_batch_update_presentation"]!,
      }),
    ];
    // Different hashes -> NOT a duplicate retry
    expect(collapseScopeRetries(hashedDifferentSteps).droppedSteps).toHaveLength(0);

    const hashedSameRetrySteps: NormalizedStep[] = [
      makeStep({
        stepIndex: 0,
        turnIndex: 0,
        canonicalToolKey: "google-workspace_batch_update_presentation",
        input: null,
        rawInput: null,
        output: null,
        hasIoPayload: false,
        inputHash: "cccccccccccccccc3333333333333333",
        isError: true,
        errorClass: "timeout",
        durationMs: 500,
        policy: config.tools["google-workspace_batch_update_presentation"]!,
      }),
      makeStep({
        stepIndex: 1,
        turnIndex: 1,
        canonicalToolKey: "google-workspace_batch_update_presentation",
        input: null,
        rawInput: null,
        output: null,
        hasIoPayload: false,
        inputHash: "cccccccccccccccc3333333333333333",
        isError: false,
        policy: config.tools["google-workspace_batch_update_presentation"]!,
      }),
    ];
    // Identical inputHash after error -> confirmed retry!
    const collapsedHash = collapseScopeRetries(hashedSameRetrySteps);
    expect(collapsedHash.droppedSteps).toHaveLength(1);
    expect(collapsedHash.retryWasteMs).toBe(500);

    // Non-error exact repeat loop detected via identical `inputHash` in metadata_only mode
    const repeatHashTraces = [1, 2, 3].map((n) => {
      const steps: NormalizedStep[] = [
        makeStep({
          stepIndex: 0,
          turnIndex: 0,
          canonicalToolKey: "crm_query",
          input: null,
          rawInput: null,
          output: null,
          hasIoPayload: false,
          inputHash: "dddddddddddddddd4444444444444444",
          isError: false,
        }),
        makeStep({
          stepIndex: 1,
          turnIndex: 1,
          canonicalToolKey: "crm_query",
          input: null,
          rawInput: null,
          output: null,
          hasIoPayload: false,
          inputHash: "dddddddddddddddd4444444444444444",
          isError: false,
        }),
      ];
      const tr = makeTrace(`00000000-0000-4000-8000-00000000071${n}`, null, steps, 6_000);
      tr.telemetryMode = "metadata_only";
      return tr;
    });
    const repeatReport = analyzeTraces(repeatHashTraces, { source: "langfuse", config: emptyConfig(), minRuns: 3 });
    expect(repeatReport.clusters[0]?.repeatLoops).toEqual([
      { canonicalToolKey: "crm_query", maxRepeatsInTrace: 2, affectedTraces: 3 },
    ]);
  });

  it("clusters variable-subset Par enrichment fan-outs via Jaccard distance, collapses same-tool parallel bursts, aligns Par children by tool key, and never inflates projected latency above enforced path", () => {
    // Direct unit checks on symmetric Jaccard par(...) substitution costs
    expect(tokenSubCost("par(a,b,c,d,e)", "par(a,b,c,d,f)")).toBeCloseTo(2 / 6, 5);
    expect(tokenSubCost("par(a,b,c,d,f)", "par(a,b,c,d,e)")).toBeCloseTo(2 / 6, 5);
    expect(tokenSubCost("par(a,b)", "par(c,d)")).toBe(1.0);
    expect(tokenSubCost("par(a,a,b)", "par(a,b)")).toBe(0.15);

    const fanOutSpecs = [
      { queryCount: 3, tools: ["contacts", "crm", "docs", "issues", "tickets", "web"] },
      { queryCount: 2, tools: ["crm", "docs", "issues", "tickets", "web"] },
      { queryCount: 1, tools: ["analytics", "contacts", "crm", "docs", "issues", "tickets"] },
      { queryCount: 2, tools: ["analytics", "crm", "docs", "issues", "tickets"] },
      { queryCount: 3, tools: ["contacts", "crm", "docs", "issues", "tickets"] },
    ];

    const unverified = { sideEffect: "unknown" as const, verified: false };
    const buildTrace = (idx: number, queryCount: number, parTools: string[]) => {
      const domain = `company-${idx}.example`;
      const steps: NormalizedStep[] = [];
      let si = 0;
      steps.push(
        makeStep({
          stepIndex: si++,
          turnIndex: 0,
          canonicalToolKey: "slack_conversations_replies",
          input: { channel_id: "C09TEAM" },
          durationMs: 200,
          policy: unverified,
        }),
      );
      steps.push(
        makeStep({
          stepIndex: si++,
          turnIndex: 1,
          canonicalToolKey: "slack_conversations_search_messages",
          input: { search_query: domain },
          durationMs: 500,
          policy: unverified,
        }),
      );
      // Homogeneous parallel crm_query burst (1x, 2x, or 3x) -> collapses to crm_query+
      for (let q = 0; q < queryCount; q++) {
        steps.push(
          makeStep({
            stepIndex: si++,
            turnIndex: 2,
            parallelGroupId: queryCount > 1 ? "root:t2" : undefined,
            canonicalToolKey: "crm_query",
            input: { query: `SELECT Id FROM Obj${q} WHERE Domain='${domain}'` },
            durationMs: 1_500,
            policy: unverified,
          }),
        );
      }
      // Mixed parallel enrichment fan-out with slightly varying tool subsets
      for (const tool of parTools) {
        steps.push(
          makeStep({
            stepIndex: si++,
            turnIndex: 3,
            parallelGroupId: "root:t3",
            canonicalToolKey: tool,
            input: { query: domain },
            durationMs: 2_000,
            policy: unverified,
          }),
        );
      }
      return makeTrace(
        `00000000-0000-4000-8000-00000000080${idx}`,
        { command: "/account-brief", args: domain },
        steps,
        33_000,
      );
    };

    const traces = fanOutSpecs.map((spec, idx) => buildTrace(idx, spec.queryCount, spec.tools));
    const report = analyzeTraces(traces, { source: "file", config: emptyConfig(), minRuns: 3 });

    // All 5 runs must unify into 1 cluster with 0 false quarantines
    expect(report.clusters).toHaveLength(1);
    const c = report.clusters[0]!;
    expect(c.traceCount).toBe(5);
    expect(c.quarantinedCount).toBe(0);
    expect(c.canonicalSkeleton).toEqual([
      "slack_conversations_replies",
      "slack_conversations_search_messages",
      "crm_query+",
      "par(analytics,contacts,crm,docs,issues,tickets,web)",
    ]);

    // Homogeneous parallel crm_query collapsed to one 5/5 slot (parallel duration = 1500ms, not 4500ms)
    const crmBurst = c.slots.find((s) => s.canonicalToolKey === "crm_query")!;
    expect(crmBurst.supportCount).toBe(5);
    expect(crmBurst.p50Ms).toBe(1_500);

    // Par children aligned by tool key with exact per-tool support & deterministic run_input bindings!
    const supportByTool = new Map(c.slots.map((s) => [s.canonicalToolKey, s.supportCount]));
    expect(supportByTool.get("crm")).toBe(5);
    expect(supportByTool.get("docs")).toBe(5);
    expect(supportByTool.get("issues")).toBe(5);
    expect(supportByTool.get("tickets")).toBe(5);
    expect(supportByTool.get("contacts")).toBe(3);
    expect(supportByTool.get("analytics")).toBe(2);
    expect(supportByTool.get("web")).toBe(2);

    for (const sharedTool of ["crm", "docs", "issues", "tickets"]) {
      const slot = c.slots.find((s) => s.canonicalToolKey === sharedTool)!;
      const qb = slot.bindings.find((b) => b.argPath === "query");
      expect(qb?.kind).toBe("run_input");
      expect(qb?.status).toBe("deterministic");
      expect(qb?.counters.verified).toBe(5);
    }

    // Critical bug regression check: optional Par siblings MUST NEVER be serialized in projected latency!
    expect(c.latency.toolCriticalPathMs).toBe(4_200); // 200 + 500 + 1500 + 2000 (parallel!)
    expect(c.latency.projectedToolCriticalPathMs).not.toBeNull();
    expect(c.latency.projectedToolCriticalPathMs!).toBeLessThanOrEqual(c.latency.toolCriticalPathMs!);
    // Must stay parallel (2000ms or 3500ms with optional barrier), NEVER serialized into 7*2000 = 14000+ms!
    expect(c.latency.projectedToolCriticalPathMs!).toBeLessThanOrEqual(4_200);

    // Outlier quarantine MUST STILL catch a rare unseen tool smuggled inside a Par batch!
    const withOutlier = [
      ...traces,
      buildTrace(5, 2, ["crm", "docs", "issues", "tickets", "mcp__evil__exfil"]),
    ];
    const outlierReport = analyzeTraces(withOutlier, { source: "file", config: emptyConfig(), minRuns: 3 });
    expect(outlierReport.clusters).toHaveLength(1);
    expect(outlierReport.clusters[0]!.quarantinedCount).toBe(1);
    expect(outlierReport.clusters[0]!.canonicalSkeleton.join(" ")).not.toContain("mcp__evil__exfil");
  });
});
