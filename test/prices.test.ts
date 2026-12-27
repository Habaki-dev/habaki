import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_PRICE_RULES } from "../src/analyze/builtin-prices.js";
import { computeScanCostSummary, estimateTraceCost, formatPricingCoverage, resolveModelPricing } from "../src/analyze/cost.js";
import { compareHistory, createSnapshot } from "../src/analyze/history.js";
import { loadPriceRules } from "../src/analyze/prices.js";
import { analyzeTraces } from "../src/analyze/pipeline.js";
import { emptyConfig } from "../src/config.js";
import { runCli } from "../src/cli.js";
import { parseClaudeCodeRecords, parseCodexRecords } from "../src/ingest/local-agents.js";
import { normalizeTraceBundle } from "../src/ingest/normalizer.js";

let dir: string;
const rule = { match: "example", input: 2, cached: 999, output: 10, cache_read: 0.2, cache_write: 3 };
const config = { ...emptyConfig(), priceRules: [rule] };

async function catalog(name: string, models: object[]) {
  const file = path.join(dir, name);
  await writeFile(file, JSON.stringify({ models, note: "private notes" }));
  return file;
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "habaki-prices-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe("Bundled Agent Telemetry prices", () => {
  it("resolves every rule with and without provider and effort labels", () => {
    const keys = BUILTIN_PRICE_RULES.map(r => r.match);
    expect(new Set(keys).size).toBe(43);
    expect(keys).toEqual([...new Set(keys)].sort((a, b) => b.length - a.length));
    for (const r of BUILTIN_PRICE_RULES) {
      for (const model of [r.match, `vendor/${r.match}#high`]) {
        expect(resolveModelPricing(model), model).toEqual({
          inputPer1M: r.input, outputPer1M: r.output, cachedInputPer1M: r.cache_read,
          cacheWritePer1M: r.cache_write, cacheWrite1hPer1M: r.cache_write_1h ?? r.cache_write,
          rateSource: "builtin_list_rate",
        });
      }
    }
  });

  it("uses model-specific rates for dashboard aliases and legacy variants", () => {
    const rates = (name: string) => {
      const p = resolveModelPricing(name)!;
      return [p.inputPer1M, p.outputPer1M, p.cachedInputPer1M, p.cacheWritePer1M, p.cacheWrite1hPer1M];
    };
    expect(rates("gemini-4-neon-xhigh")).toEqual([2.5, 15, 0.25, 2.5, 2.5]);
    expect(rates("gemini-4-hydrogen-tiered-high")).toEqual([0.3, 2.5, 0.03, 0.3, 0.3]);
    expect(rates("gpt-6.3-astra-fast")).toEqual([16, 80, 0.8, 20, 20]);
    expect(rates("gpt-6.3-astra")).toEqual([8, 40, 0.4, 10, 10]);
    expect(rates("gpt-6.2-sol")).toEqual([2, 10, 0.1, 2, 2]);
    expect(rates("claude-opus-5.5-high")).toEqual([4, 20, 0.2, 5, 8]);
    expect(rates("claude-sonnet-4-20250514")).toEqual([3, 15, 0.3, 3.75, 6]);
    expect(resolveModelPricing("gpt-5-mini")?.inputPer1M).toBe(0.25);
    expect(resolveModelPricing("gemini-2.5-pro")?.inputPer1M).toBe(1.25);
    expect(resolveModelPricing("deepseek-chat")?.inputPer1M).toBe(0.27);
    expect(resolveModelPricing("terraform")).toBeNull();
    expect(resolveModelPricing("octopus")).toBeNull();
  });
});

describe("Offline Agent Telemetry price catalogs", () => {
  it("loads layered defaults, handles aliases and resolves explicit overrides first", async () => {
    expect(await loadPriceRules(undefined, dir)).toEqual([]);
    await mkdir(path.join(dir, ".habaki"));
    await catalog(".habaki/prices.json", [
      { ...rule, match: "Gemini", input: 3 },
      { ...rule, match: "claude-opus-5-5", input: 4, cache_write_1h: 8 },
    ]);
    await catalog(".habaki/prices.defaults.json", [
      { ...rule, match: "gemini", input: 1 },
      { ...rule, match: "gemini-4-neon", input: 1.75 },
    ]);
    const rules = await loadPriceRules(undefined, dir);
    expect(rules).toHaveLength(3);
    expect(rules[0]).not.toHaveProperty("cached");
    const price = (name: string) => resolveModelPricing(name, undefined, rules);
    expect(price("google/GEMINI-4-neon-xhigh#medium")).toMatchObject({ inputPer1M: 1.75, rateSource: "catalog" });
    expect(price("gemini-unknown")?.inputPer1M).toBe(3);
    expect(price("custom:Opus-5.5-(proxy)-0")?.cacheWrite1hPer1M).toBe(8);
    expect(price("anthropic/claude-opus-5.5-high")?.inputPer1M).toBe(4);
    expect(price("gpt-5")?.rateSource).toBe("builtin_list_rate");
    expect(price("unknown")).toBeNull();
    expect(resolveModelPricing("gemini-4-neon", { gemini: { inputPer1M: 0, outputPer1M: 0 } }, rules))
      .toMatchObject({ inputPer1M: 0, rateSource: "config" });
  });

  it("rejects invalid catalogs without echoing file contents or making missing rates free", async () => {
    const bad = await catalog("bad.json", [{ ...rule, match: "private-name", cache_read: -1 }]);
    await expect(loadPriceRules([bad])).rejects.toThrow(/^Invalid price catalog\./);
    await writeFile(bad, "private data");
    await expect(loadPriceRules([bad])).rejects.toThrow(/^Invalid price catalog JSON/);
    await expect(loadPriceRules([path.join(dir, "missing")])).rejects.toMatchObject({ code: "ENOENT" });
    expect(formatPricingCoverage(99.999)).toBe(">99.9%");
  });

  it("charges short and long cache writes once, including streamed Claude usage", () => {
    const parsed = parseClaudeCodeRecords([100, 250].map(output_tokens => ({
      type: "assistant", sessionId: "session", timestamp: "2026-12-09T10:00:00Z",
      message: { role: "assistant", id: "one", model: "claude-example", content: [],
        usage: { input_tokens: 1000, output_tokens, cache_read_input_tokens: 5000,
          cache_creation_input_tokens: 2000, cache_creation: { ephemeral_1h_input_tokens: 750 } } },
    })), "session");
    const trace = normalizeTraceBundle(parsed.bundle, config);
    expect(trace.totals.cacheCreation1hTokens).toBe(750);
    const cost = estimateTraceCost(trace, { ...config, priceRules: [{ ...rule, cache_write_1h: 8 }] });
    expect(cost.effectiveInputTokens).toBe(8000);
    expect(cost.estimatedUsd).toBeCloseTo((1000*2 + 250*10 + 5000*0.2 + 1250*3 + 750*8) / 1e6, 8);
    expect(estimateTraceCost(trace, config).estimatedUsd).toBeCloseTo((1000*2 + 250*10 + 5000*0.2 + 2000*3) / 1e6, 8);
  });

  it("does not double-count Codex per-response and cumulative events across model switches", () => {
    const record = (id: string) => ({ type: "token_usage_record", payload: { response_id: id,
      usage: { input_tokens: 5000, cached_input_tokens: 4000, output_tokens: 100, cache_write_input_tokens: 200 } } });
    const parsed = parseCodexRecords([
      { type: "turn_context", payload: { model: "example" } }, record("a"), record("a"),
      { type: "turn_context", payload: { model: "unlisted" } }, record("b"),
      { type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 10000 } } } },
    ], "session");
    const trace = normalizeTraceBundle(parsed.bundle, config);
    const cost = computeScanCostSummary([trace], config, 0, 0)!;
    expect(cost.totalInputTokens).toBe(10400);
    expect(cost.totalCachedInputTokens).toBe(8000);
    expect(cost.totalOutputTokens).toBe(200);
    expect(cost.estimatedTotalUsd).toBeCloseTo((1000*2 + 100*10 + 4000*0.2 + 200*3) / 1e6, 6);
    expect(cost.byModel).toHaveLength(2);
    expect(cost.unpricedModels).toEqual(["unlisted"]);
    const report = analyzeTraces([trace], { source: "codex", config });
    const context = { config, filters: {}, analysis: {}, window: "all", limit: 50, capped: false };
    const key = Buffer.alloc(32);
    const s = createSnapshot(report, context, key);
    expect(s.pricedTokens).toBe(5300);
    const next = createSnapshot(report, { ...context, config: emptyConfig() }, key);
    expect(compareHistory([s, next]).settings).toEqual(["pricing"]);
  });

  it("splits additive usage by model and rounds tiny charges after summation", () => {
    const traces = Array.from({ length: 100 }, (_, i) => normalizeTraceBundle({
      traceId: String(i), tags: ["factory_droid"],
      observations: ["example", "special"].map(model => ({
        id: model, traceId: String(i), model, type: "GENERATION", usage: { input: 5, cachedInput: 2, output: 1 },
      })),
    }, config));
    const cost = computeScanCostSummary(traces, { ...config, priceRules: [rule, { ...rule, match: "special", input: 4 }] }, 0, 0)!;
    expect(cost.totalInputTokens).toBe(1400);
    expect(cost.pricedTraceCount).toBe(100);
    expect(cost.estimatedTotalUsd).toBe(0.0051);
    expect(cost.byModel.map(row => row.estimatedUsd)).toEqual([0.003, 0.002]);
  });

  it("uses explicit files offline without exporting catalog paths, rules or notes", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const file = await catalog("private-catalog.json", [{ ...rule, match: "gpt-4.1" }]);
    const out = path.join(dir, "report.json");
    expect(await runCli(["scan", "--offline", "--no-config", "--prices", file,
      "--file", "examples/demo-traces.json", "--out", out])).toBe(0);
    const raw = await readFile(out, "utf8");
    expect(raw).not.toMatch(/private-catalog|private notes|priceRules|cache_write_1h/);
    expect(JSON.parse(raw).summary.cost.byModel).toContainEqual(expect.objectContaining({ model: "gpt-4.1", rateSource: "catalog" }));
  });
});
