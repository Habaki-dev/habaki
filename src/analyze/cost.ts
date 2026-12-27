import { createHash } from "node:crypto";
import type { HabakiConfig, ModelPricingEntry } from "../config.js";
import { ScanPrivacySession } from "./redact.js";
import { BUILTIN_PRICE_RULES } from "./builtin-prices.js";
import { catalogModelName, type PriceRule } from "./prices.js";
import type { NormalizedTrace } from "../ir/trace.js";
import type {
  ClusterCostSummary,
  ModelCostBreakdown,
  ReadinessTier,
  ScanCostSummary,
  WorkflowSlotReport,
} from "../ir/workflow.js";

export interface ResolvedModelPricing {
  inputPer1M: number;
  cachedInputPer1M: number;
  outputPer1M: number;
  cacheWritePer1M?: number;
  cacheWrite1hPer1M?: number;
  rateSource: "config" | "catalog" | "builtin_list_rate";
}

export interface TraceCostEstimate {
  model: string;
  effectiveInputTokens: number;
  uncachedInputTokens: number;
  cacheCreationInputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  estimatedUsd: number | null;
  cacheSavingsUsd: number | null;
  schemaOverheadUsd: number | null;
  toolResultContextUsd: number | null;
  rateSource: ModelCostBreakdown["rateSource"];
  byModel?: TraceCostEstimate[];
}

interface BuiltinRateRule {
  match: RegExp;
  inputPer1M: number;
  cachedInputPer1M: number;
  outputPer1M: number;
}

/**
 * Version-specific rates and legacy spellings, most specific first.
 * A family fallback must not replace a known variant such as GPT-5 mini.
 */
const VERSIONED_RATES: readonly BuiltinRateRule[] = [
  // Anthropic Claude family
  { match: /claude[-_.]opus[-_.](?:4[-_.]?[5-9]|[5-9])/i, inputPer1M: 5.0, cachedInputPer1M: 0.5, outputPer1M: 25.0 },
  { match: /claude[-_.]opus[-_.]4/i, inputPer1M: 15.0, cachedInputPer1M: 1.5, outputPer1M: 75.0 },
  { match: /claude[-_.]3[-_.]?opus/i, inputPer1M: 15.0, cachedInputPer1M: 1.5, outputPer1M: 75.0 },
  { match: /claude[-_.](?:sonnet[-_.][4-9]|[4-9][-_.]?sonnet|3[-_.]?[57][-_.]?sonnet)/i, inputPer1M: 3.0, cachedInputPer1M: 0.3, outputPer1M: 15.0 },
  { match: /claude[-_.]haiku[-_.][4-9]/i, inputPer1M: 1.0, cachedInputPer1M: 0.1, outputPer1M: 5.0 },
  { match: /claude[-_.]3[-_.]?5[-_.]?haiku/i, inputPer1M: 0.8, cachedInputPer1M: 0.08, outputPer1M: 4.0 },
  { match: /claude[-_.]3[-_.]?haiku/i, inputPer1M: 0.25, cachedInputPer1M: 0.03, outputPer1M: 1.25 },
  // OpenAI GPT / o-series / Codex family
  { match: /gpt[-_.]5(?:[._-]\d+)?[-_.]?nano/i, inputPer1M: 0.05, cachedInputPer1M: 0.005, outputPer1M: 0.4 },
  { match: /gpt[-_.]5(?:[._-]\d+)?[-_.]?mini/i, inputPer1M: 0.25, cachedInputPer1M: 0.025, outputPer1M: 2.0 },
  { match: /gpt[-_.]5/i, inputPer1M: 1.25, cachedInputPer1M: 0.125, outputPer1M: 10.0 },
  { match: /codex[-_.]mini/i, inputPer1M: 1.5, cachedInputPer1M: 0.375, outputPer1M: 6.0 },
  { match: /gpt[-_.]4\.1[-_.]?nano/i, inputPer1M: 0.1, cachedInputPer1M: 0.025, outputPer1M: 0.4 },
  { match: /gpt[-_.]4\.1[-_.]?mini/i, inputPer1M: 0.4, cachedInputPer1M: 0.1, outputPer1M: 1.6 },
  { match: /gpt[-_.]4\.1/i, inputPer1M: 2.0, cachedInputPer1M: 0.5, outputPer1M: 8.0 },
  { match: /gpt[-_.]4o[-_.]?mini/i, inputPer1M: 0.15, cachedInputPer1M: 0.075, outputPer1M: 0.6 },
  { match: /gpt[-_.]4o/i, inputPer1M: 2.5, cachedInputPer1M: 1.25, outputPer1M: 10.0 },
  { match: /\bo[34][-_.]?mini\b/i, inputPer1M: 1.1, cachedInputPer1M: 0.275, outputPer1M: 4.4 },
  { match: /\bo3\b/i, inputPer1M: 2.0, cachedInputPer1M: 0.5, outputPer1M: 8.0 },
  { match: /\bo1\b/i, inputPer1M: 15.0, cachedInputPer1M: 7.5, outputPer1M: 60.0 },
  // Google Gemini family
  { match: /gemini[-_.](?:2\.5|3(?:\.\d+)?)[-_.]?pro/i, inputPer1M: 1.25, cachedInputPer1M: 0.3125, outputPer1M: 10.0 },
  { match: /gemini[-_.](?:2\.5|3(?:\.\d+)?)[-_.]?flash[-_.]?lite/i, inputPer1M: 0.1, cachedInputPer1M: 0.025, outputPer1M: 0.4 },
  { match: /gemini[-_.](?:2\.5|3(?:\.\d+)?)[-_.]?flash/i, inputPer1M: 0.3, cachedInputPer1M: 0.075, outputPer1M: 2.5 },
  { match: /gemini[-_.]2\.0[-_.]?flash/i, inputPer1M: 0.1, cachedInputPer1M: 0.025, outputPer1M: 0.4 },
  { match: /gemini[-_.]1\.5[-_.]?pro/i, inputPer1M: 1.25, cachedInputPer1M: 0.3125, outputPer1M: 5.0 },
  // DeepSeek
  { match: /deepseek[-_.](?:reasoner|r1)/i, inputPer1M: 0.55, cachedInputPer1M: 0.14, outputPer1M: 2.19 },
  { match: /deepseek[-_.](?:chat|v3)/i, inputPer1M: 0.27, cachedInputPer1M: 0.07, outputPer1M: 1.1 },
];

// Only the public, bundled rates are safe to fingerprint across exports.
const builtinPricingBasis = createHash("sha256").update(JSON.stringify([
  BUILTIN_PRICE_RULES, VERSIONED_RATES.map(r => ({ ...r, match: String(r.match) })),
])).digest("hex");

// Fast structured-output micro-decide reference cost (~1k in / 100 out on Haiku/Flash-class model)
const MICRO_DECIDE_HOP_EST_USD = 0.0005;

function roundUsd(val: number): number {
  return Math.round(val * 10_000) / 10_000;
}

function roundPct(val: number): number {
  return Math.round(val * 10) / 10;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function isSyntheticModelName(modelName: string | undefined): boolean {
  if (!modelName) return true;
  const trimmed = modelName.trim();
  return !trimmed || trimmed.toLowerCase() === "unknown" || /^<[^>]+>$/.test(trimmed);
}

function catalogRate(rule: PriceRule, rateSource: "catalog" | "builtin_list_rate"): ResolvedModelPricing {
  return {
    inputPer1M: rule.input,
    cachedInputPer1M: rule.cache_read,
    outputPer1M: rule.output,
    cacheWritePer1M: rule.cache_write,
    cacheWrite1hPer1M: rule.cache_write_1h || rule.cache_write,
    rateSource,
  };
}

function builtinMatch(name: string, key: string): boolean {
  // Require a model prefix and a variant boundary. Short aliases such as
  // "opus" and "terra" otherwise price unrelated names like "octopus".
  if (!name.startsWith(key)) return false;
  const next = name[key.length];
  return !next || /[-_.:]/.test(next) || (/[a-z]$/.test(key) && /[0-9]/.test(next));
}

export function resolveModelPricing(
  modelName: string | undefined,
  pricingOverrides?: Record<string, ModelPricingEntry>,
  priceRules?: readonly PriceRule[],
): ResolvedModelPricing | null {
  if (isSyntheticModelName(modelName)) return null;
  const trimmed = modelName!.trim();
  const lower = trimmed.toLowerCase();

  if (pricingOverrides) {
    const match = Object.entries(pricingOverrides)
      .filter(([k]) => k.trim() && lower.startsWith(k.trim().toLowerCase()))
      .sort(([a], [b]) => b.trim().length - a.trim().length)[0];
    if (match) {
      const v = match[1];
      return {
        ...v,
        cachedInputPer1M: v.cachedInputPer1M ?? v.inputPer1M * 0.25,
        rateSource: "config",
      };
    }
  }
  const name = catalogModelName(trimmed);
  const local = priceRules?.find(r => name.includes(r.match));
  if (local) return catalogRate(local, "catalog");

  const builtin = BUILTIN_PRICE_RULES.find(r => builtinMatch(name, r.match));
  for (const rule of VERSIONED_RATES) {
    const match = rule.match.exec(name);
    if (!match) continue;
    // Keep the snapshot's separate cache-write prices when a more
    // specific spelling (e.g. Claude Sonnet 4) has the same base rates.
    if (builtin && (builtin.match.length >= match[0].length ||
      (builtin.input === rule.inputPer1M && builtin.output === rule.outputPer1M &&
        builtin.cache_read === rule.cachedInputPer1M))) break;
    return {
      inputPer1M: rule.inputPer1M,
      cachedInputPer1M: rule.cachedInputPer1M,
      outputPer1M: rule.outputPer1M,
      rateSource: "builtin_list_rate",
    };
  }
  return builtin ? catalogRate(builtin, "builtin_list_rate") : null;
}

function isAdditiveCacheModel(trace: NormalizedTrace, model: string): boolean {
  // Codex reports inclusive input even when it also supplies cache writes.
  if (trace.agentSource === "codex" || trace.tags.includes("codex")) return trace.totals.cachedInputTokens > trace.totals.inputTokens;
  if (trace.agentSource === "factory_droid" || trace.agentSource === "opencode" ||
      trace.tags.includes("factory_droid") || trace.tags.includes("opencode")) return true;
  if ((trace.totals.cacheCreationInputTokens ?? 0) > 0) return true;
  if (trace.totals.cachedInputTokens > trace.totals.inputTokens) return true;
  if (trace.agentSource === "antigravity" || trace.tags.includes("antigravity")) return true;
  if (/claude/i.test(model)) return true;
  if (trace.providers.includes("anthropic") && !trace.providers.includes("openai_chat") && !trace.providers.includes("openai_responses")) {
    return true;
  }
  return false;
}

export function estimateTraceCost(
  trace: NormalizedTrace,
  config?: HabakiConfig,
): TraceCostEstimate {
  if (!trace.usageByModel?.length) return estimateSingleModel(trace, config);
  const parts = trace.usageByModel.map(({ model, ...usage }) => estimateSingleModel({
    ...trace, models: [model], totals: { ...trace.totals, ...usage },
  }, config));
  const primary = parts.find(p => p.model === trace.models[0]) ?? parts[0]!;
  // Schema and result overhead are estimates for the entire trace. Keep one
  // copy at the primary model rate, while summing actual usage by model.
  const sum = (key: "estimatedUsd" | "cacheSavingsUsd") => parts.some(p => p[key] !== null)
    ? parts.reduce((n, p) => n + (p[key] ?? 0), 0) : null;
  return {
    ...primary,
    effectiveInputTokens: parts.reduce((n, p) => n + p.effectiveInputTokens, 0),
    uncachedInputTokens: parts.reduce((n, p) => n + p.uncachedInputTokens, 0),
    cacheCreationInputTokens: parts.reduce((n, p) => n + p.cacheCreationInputTokens, 0),
    cachedInputTokens: parts.reduce((n, p) => n + p.cachedInputTokens, 0),
    outputTokens: parts.reduce((n, p) => n + p.outputTokens, 0),
    estimatedUsd: sum("estimatedUsd"), cacheSavingsUsd: sum("cacheSavingsUsd"), byModel: parts,
  };
}

function estimateSingleModel(trace: NormalizedTrace, config?: HabakiConfig): TraceCostEstimate {
  const model = trace.models.find((m) => !isSyntheticModelName(m)) ?? "unknown";
  const rawInput = Math.max(0, trace.totals.inputTokens || 0);
  const rawCached = Math.max(0, trace.totals.cachedInputTokens || 0);
  const cacheCreationInputTokens = Math.max(0, trace.totals.cacheCreationInputTokens || 0);
  const outputTokens = Math.max(0, trace.totals.outputTokens || 0);

  const additiveCache = isAdditiveCacheModel(trace, model);
  const cachedInputTokens = additiveCache ? rawCached : Math.min(rawCached, rawInput);
  const uncachedInputTokens = additiveCache ? rawInput : Math.max(0, rawInput - cachedInputTokens);
  const effectiveInputTokens = uncachedInputTokens + cacheCreationInputTokens + cachedInputTokens;

  const rate = resolveModelPricing(model, config?.pricing, config?.priceRules);
  if (!rate) {
    return {
      model,
      effectiveInputTokens,
      uncachedInputTokens,
      cacheCreationInputTokens,
      cachedInputTokens,
      outputTokens,
      estimatedUsd: null,
      cacheSavingsUsd: null,
      schemaOverheadUsd: null,
      toolResultContextUsd: null,
      rateSource: "unpriced",
    };
  }

  const hasTokens = effectiveInputTokens > 0 || outputTokens > 0;
  // Standard prompt cache write rate is 1.25x base input rate (e.g. Anthropic 5-minute ephemeral cache)
  const cacheWritePer1M = rate.cacheWritePer1M ?? rate.inputPer1M * 1.25;
  const oneHour = Math.min(cacheCreationInputTokens, Math.max(0, trace.totals.cacheCreation1hTokens ?? 0));
  const estimatedUsd = hasTokens
    ? (uncachedInputTokens / 1_000_000) * rate.inputPer1M +
      ((cacheCreationInputTokens - oneHour) / 1_000_000) * cacheWritePer1M +
      (oneHour / 1_000_000) * (rate.cacheWrite1hPer1M ?? cacheWritePer1M) +
      (cachedInputTokens / 1_000_000) * rate.cachedInputPer1M +
      (outputTokens / 1_000_000) * rate.outputPer1M
    : null;

  const cacheSavingsUsd =
    cachedInputTokens > 0
      ? (cachedInputTokens / 1_000_000) * Math.max(0, rate.inputPer1M - rate.cachedInputPer1M)
      : 0;

  // Approximate token footprint (~4 UTF-8 bytes/token) for tool schemas & tool outputs
  const turns = Math.max(1, trace.totals.llmTurns || 1);
  const schemaBytes = trace.totals.maxToolSchemaBytes;
  const schemaOverheadUsd =
    schemaBytes !== undefined && schemaBytes > 0
      ? ((schemaBytes / 4) / 1_000_000) * (rate.inputPer1M + Math.max(0, turns - 1) * rate.cachedInputPer1M)
      : null;

  const toolResultBytes = Math.max(0, trace.totals.toolResultBytes || 0);
  const toolResultContextUsd =
    toolResultBytes > 0
      ? ((toolResultBytes / 4) / 1_000_000) * rate.inputPer1M
      : null;

  return {
    model,
    effectiveInputTokens,
    uncachedInputTokens,
    cacheCreationInputTokens,
    cachedInputTokens,
    outputTokens,
    estimatedUsd,
    cacheSavingsUsd,
    schemaOverheadUsd,
    toolResultContextUsd,
    rateSource: rate.rateSource,
  };
}

export function computeScanCostSummary(
  traces: NormalizedTrace[],
  config: HabakiConfig,
  totalRetryWasteBytes: number,
  totalDroppedRetries: number,
  privacy = new ScanPrivacySession(),
): ScanCostSummary | undefined {
  let totalInputTokens = 0;
  let totalCachedInputTokens = 0;
  let totalOutputTokens = 0;
  let estimatedTotalUsd = 0;
  let hasAnyPricedTotal = false;
  let estimatedCacheSavingsUsd = 0;
  let hasAnyCacheSavings = false;
  let estimatedSchemaOverheadUsd = 0;
  let hasAnySchemaCost = false;
  let estimatedToolResultContextUsd = 0;
  let hasAnyResultCost = false;
  let pricedTraceCount = 0;
  let weightedInputRateSum = 0;
  let weightedInputRateCount = 0;

  const unpricedSet = new Set<string>();
  const byModelMap = new Map<string, ModelCostBreakdown>();

  for (const t of traces) {
    const est = estimateTraceCost(t, config);
    totalInputTokens += est.effectiveInputTokens;
    totalCachedInputTokens += est.cachedInputTokens;
    totalOutputTokens += est.outputTokens;

    if (est.estimatedUsd !== null) {
      estimatedTotalUsd += est.estimatedUsd;
      hasAnyPricedTotal = true;
      pricedTraceCount++;
    }
    if (est.cacheSavingsUsd !== null && est.cacheSavingsUsd > 0) {
      estimatedCacheSavingsUsd += est.cacheSavingsUsd;
      hasAnyCacheSavings = true;
    }
    if (est.schemaOverheadUsd !== null) {
      estimatedSchemaOverheadUsd += est.schemaOverheadUsd;
      hasAnySchemaCost = true;
    }
    if (est.toolResultContextUsd !== null) {
      estimatedToolResultContextUsd += est.toolResultContextUsd;
      hasAnyResultCost = true;
    }

    for (const part of est.byModel ?? [est]) {
      const model = privacy.sanitizeLabel(part.model, "model");
      const rate = resolveModelPricing(part.model, config.pricing, config.priceRules);
      if (rate) {
        weightedInputRateSum += rate.inputPer1M;
        weightedInputRateCount++;
      } else if (part.model !== "unknown" && (part.effectiveInputTokens > 0 || part.outputTokens > 0)) {
        unpricedSet.add(model);
      }

      if (part.model !== "unknown" || part.effectiveInputTokens > 0 || part.outputTokens > 0) {
        const existing = byModelMap.get(part.model) ?? {
          model,
          traceCount: 0,
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          estimatedUsd: null,
          rateSource: part.rateSource,
        };
        existing.traceCount++;
        existing.inputTokens += part.effectiveInputTokens;
        existing.cachedInputTokens += part.cachedInputTokens;
        existing.outputTokens += part.outputTokens;
        if (part.estimatedUsd !== null) {
          existing.estimatedUsd = (existing.estimatedUsd ?? 0) + part.estimatedUsd;
        }
        byModelMap.set(part.model, existing);
      }
    }
  }

  // Omit summary.cost only when traces had zero token counts and zero schema/priced cost data
  if (
    totalInputTokens === 0 &&
    totalOutputTokens === 0 &&
    !hasAnyPricedTotal &&
    !hasAnySchemaCost
  ) {
    return undefined;
  }

  const avgInputRatePer1M =
    weightedInputRateCount > 0 ? weightedInputRateSum / weightedInputRateCount : null;
  // Estimate wasted retry cost from wasted result bytes + ~600 wasted model output/overhead tokens per dropped retry
  const estimatedRetryWasteUsd =
    avgInputRatePer1M !== null && (totalRetryWasteBytes > 0 || totalDroppedRetries > 0)
      ? roundUsd(
          ((totalRetryWasteBytes / 4 + totalDroppedRetries * 600) / 1_000_000) * avgInputRatePer1M,
        )
      : null;

  // Round once per model. Per-session rounding loses small calls in long scans.
  for (const row of byModelMap.values()) {
    if (row.estimatedUsd !== null) row.estimatedUsd = roundUsd(row.estimatedUsd);
  }
  const byModel = [...byModelMap.values()].sort(
    (a, b) =>
      (b.estimatedUsd ?? -1) - (a.estimatedUsd ?? -1) ||
      b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens) ||
      a.model.localeCompare(b.model),
  );

  return {
    totalInputTokens,
    totalCachedInputTokens,
    totalOutputTokens,
    cacheHitRatePct:
      totalInputTokens > 0 ? roundPct((totalCachedInputTokens / totalInputTokens) * 100) : null,
    estimatedTotalUsd: hasAnyPricedTotal ? roundUsd(estimatedTotalUsd) : null,
    estimatedCacheSavingsUsd: hasAnyCacheSavings ? roundUsd(estimatedCacheSavingsUsd) : null,
    estimatedRetryWasteUsd,
    estimatedSchemaOverheadUsd: hasAnySchemaCost ? roundUsd(estimatedSchemaOverheadUsd) : null,
    estimatedToolResultContextUsd: hasAnyResultCost ? roundUsd(estimatedToolResultContextUsd) : null,
    pricedTraceCount,
    usdPerPricedSession: pricedTraceCount ? estimatedTotalUsd / pricedTraceCount : null,
    pricingBasis: byModel.some(m => m.rateSource === "config" || m.rateSource === "catalog")
      ? "custom" : builtinPricingBasis,
    unmeteredTurns: traces.reduce((sum, t) => sum + (t.totals.unmeteredTurns ?? 0), 0),
    unpricedModels: [...unpricedSet].sort(),
    byModel,
  };
}

export function pricedTokenCount(cost: ScanCostSummary): number {
  return cost.byModel.reduce((n, m) => n + (m.estimatedUsd == null ? 0 : m.inputTokens + m.outputTokens), 0);
}

export function pricedTokenPct(cost?: ScanCostSummary): number | null {
  const tokens = cost && cost.totalInputTokens + cost.totalOutputTokens;
  return cost && tokens ? 100 * pricedTokenCount(cost) / tokens : null;
}

export function computeClusterCostSummary(params: {
  traces: NormalizedTrace[];
  tier: ReadinessTier;
  slots: WorkflowSlotReport[];
  config: HabakiConfig;
}): ClusterCostSummary | undefined {
  const traceCosts: number[] = [];
  for (const t of params.traces) {
    const est = estimateTraceCost(t, params.config);
    if (est.estimatedUsd !== null) {
      traceCosts.push(est.estimatedUsd);
    }
  }
  if (traceCosts.length === 0) return undefined;

  const medianTraceUsd = median(traceCosts);
  const totalClusterUsd = traceCosts.reduce((a, b) => a + b, 0);
  const microDecideCount = params.slots.reduce(
    (acc, s) =>
      acc +
      s.bindings.filter((b) => b.kind === "selected_from_list" || b.kind === "residual_llm").length,
    0,
  );

  let projectedCompiledTraceUsd: number | null = null;
  if (params.tier === "auto_compilable_read_only") {
    projectedCompiledTraceUsd = 0;
  } else if (params.tier === "read_fastpath_with_micro_decide") {
    projectedCompiledTraceUsd = roundUsd(microDecideCount * MICRO_DECIDE_HOP_EST_USD);
  } else if (params.tier === "manual_guards_required" && medianTraceUsd !== null) {
    // Compiling deterministic stages removes intermediate LLM orchestration turns; keep micro-decide budget
    const residualUsd = microDecideCount * MICRO_DECIDE_HOP_EST_USD;
    projectedCompiledTraceUsd = roundUsd(Math.min(medianTraceUsd, residualUsd));
  }

  const projectedSavingsPer1kRunsUsd =
    medianTraceUsd !== null && projectedCompiledTraceUsd !== null
      ? Math.round(Math.max(0, medianTraceUsd - projectedCompiledTraceUsd) * 1000 * 100) / 100
      : null;

  return {
    medianTraceUsd: medianTraceUsd !== null ? roundUsd(medianTraceUsd) : null,
    totalClusterUsd: roundUsd(totalClusterUsd),
    projectedCompiledTraceUsd,
    projectedSavingsPer1kRunsUsd,
  };
}

/** Avoid rounding incomplete coverage up to 100% on large scans. */
export function formatPricingCoverage(pct: number): string {
  if (pct > 99.9 && pct < 100) return ">99.9%";
  if (pct > 0 && pct < 0.1) return "<0.1%";
  return pct.toFixed(1) + "%";
}

export function formatUsd(usd: number | null | undefined): string {
  if (usd === null || usd === undefined || !Number.isFinite(usd)) return "n/a";
  if (usd === 0) return "$0.00";
  const abs = Math.abs(usd);
  const sign = usd < 0 ? "-" : "";
  if (abs < 0.01) return `${sign}$${abs.toFixed(4)}`;
  if (abs < 100) return `${sign}$${abs.toFixed(2)}`;
  return `${sign}$${Math.round(abs).toLocaleString("en-US")}`;
}
