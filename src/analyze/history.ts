import { createHmac, randomBytes } from "node:crypto";
import { link, mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { HabakiConfig } from "../config.js";
import type { NormalizedTrace } from "../ir/trace.js";
import { SECURITY_FINDING_KINDS, type ScanReport } from "../ir/workflow.js";
import { BUILTIN_PRICE_RULES } from "./builtin-prices.js";
import { estimateTraceCost, formatPricingCoverage, pricedTokenCount } from "./cost.js";
import { ScanPrivacySession } from "./redact.js";

export { WEEK_MS, splitWeeks } from "../ingest/weekly.js";

export function historyDirectory(dir?: string): string {
  return path.resolve(dir ?? path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local/state"), "habaki/history"));
}

const privacy = new ScanPrivacySession();
const stableLabel = (value: string) =>
  !/^redacted_(tool|model)_/.test(value) && privacy.sanitizeLabel(value, "tool") === value;
const label = z.string().refine(stableLabel);
const count = z.number().int().nonnegative().safe();
const measure = z.number().finite().nonnegative().nullable();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
// The schema is an allowlist for both storage and loading. No trace refs, raw
// settings, finding metadata, paths, policy bodies or per-scan pseudonyms.
const snapshotSchema = z.object({
  version: z.literal(1),
  id: z.string().regex(/^[a-f0-9]{12}$/),
  at: z.string().datetime(),
  source: z.enum(["local", "file", "langfuse", "claude_code", "codex", "factory_droid",
    "antigravity", "gemini_cli", "opencode", "cursor"]),
  window: z.string().regex(/^(weekly|all|since date|[0-9]+[smhdw])$/),
  limit: count.nullable(),
  capped: z.boolean(),
  mode: z.enum(["full_io", "mixed", "metadata_only"]),
  fingerprints: z.object({ scope: digest, pricing: digest, policy: digest, analysis: digest }),
  sessions: count, priced: count, calls: count, errors: count, clips: count,
  usd: measure, input: measure, output: measure, cacheHitPct: measure, pricedTokens: measure.optional(),
  hiddenLabels: count,
  verifiedPolicies: count, configuredRates: count,
  tools: z.array(z.object({ name: label, calls: count, errors: count, p95Ms: measure, clips: count })),
  models: z.array(z.object({
    name: label, sessions: count, tokens: measure, usd: measure,
    rate: z.enum(["config", "catalog", "builtin_list_rate", "unpriced"]),
  })),
  findings: z.array(z.object({
    kind: z.enum(SECURITY_FINDING_KINDS), severity: z.enum(["high", "medium", "low"]),
    tool: z.union([label, z.literal("*"), z.literal("[private]")]), count,
  })),
});
export type Snapshot = z.infer<typeof snapshotSchema>;

export interface SnapshotContext {
  config: HabakiConfig;
  filters: object;
  analysis: object;
  window: string;
  limit: number | null;
  capped: boolean;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
}

// A session can identify its model without emitting any token telemetry.
// Use the same primary-model attribution as the cost summary in that case.
function unmeteredModels(traces: NormalizedTrace[], config: HabakiConfig) {
  const groups = new Map<string, Snapshot["models"][number]>();
  for (const trace of traces) {
    const { model, rateSource } = estimateTraceCost(trace, config);
    if (model === "unknown") continue;
    const row = groups.get(model) ?? { name: model, rate: rateSource, sessions: 0, tokens: null, usd: null };
    row.sessions++;
    groups.set(model, row);
  }
  return [...groups.values()];
}

export function createSnapshot(
  report: ScanReport, context: SnapshotContext, key: Buffer,
  at = report.generatedAt, traces: NormalizedTrace[] = [],
): Snapshot {
  const hash = (value: unknown) => createHmac("sha256", key).update(canonicalJson(value)).digest("hex");
  const { pricing, priceRules, ...policy } = context.config;
  const { summary, toolsObserved } = report;
  const cost = summary.cost;
  const tools = toolsObserved.filter(t => stableLabel(t.canonicalToolKey));
  const allModels = cost?.byModel.map(m => ({
    name: m.model, sessions: m.traceCount, tokens: m.inputTokens + m.outputTokens || null,
    usd: m.estimatedUsd, rate: m.rateSource,
  })) ?? unmeteredModels(traces, context.config);
  const models = allModels.filter(m => stableLabel(m.name));
  const findings = new Map<string, Snapshot["findings"][number]>();
  for (const f of report.empiricalSecurityFindings) {
    const tool = stableLabel(f.canonicalToolKey) || f.canonicalToolKey === "*" ? f.canonicalToolKey : "[private]";
    const id = [f.kind, f.severity, tool].join("/");
    const count = (findings.get(id)?.count ?? 0) + f.count;
    findings.set(id, { kind: f.kind, severity: f.severity, tool, count });
  }
  return snapshotSchema.parse({
    version: 1, id: randomBytes(6).toString("hex"), at, source: report.source,
    window: context.window, limit: context.limit, capped: context.capped, mode: summary.telemetryMode,
    fingerprints: {
      scope: hash([report.source, context.window, context.limit, context.filters]),
      pricing: hash({ pricing, priceRules, defaults: BUILTIN_PRICE_RULES }),
      policy: hash(policy), analysis: hash(context.analysis),
    },
    sessions: summary.tracesClosed, priced: cost?.pricedTraceCount ?? 0,
    calls: toolsObserved.reduce((a, t) => a + t.callCount, 0),
    errors: toolsObserved.reduce((a, t) => a + t.errorCount, 0),
    clips: summary.truncationCount, usd: cost?.estimatedTotalUsd ?? null,
    input: cost?.totalInputTokens ?? null, output: cost?.totalOutputTokens ?? null,
    cacheHitPct: cost?.cacheHitRatePct ?? null,
    pricedTokens: cost ? pricedTokenCount(cost) : null,
    verifiedPolicies: Object.values(policy.tools).filter(t => t.verified).length,
    configuredRates: Object.keys(pricing ?? {}).length + (priceRules?.length ?? 0),
    hiddenLabels: toolsObserved.length - tools.length + allModels.length - models.length,
    tools: tools.map(t => ({
      name: t.canonicalToolKey, calls: t.callCount, errors: t.errorCount,
      p95Ms: t.p95Ms, clips: t.truncatedCalls ?? 0,
    })),
    models,
    findings: [...findings.values()],
  });
}

// Publish only complete files. link() never overwrites an existing snapshot or
// a key created by a concurrent scan.
async function publish(file: string, contents: string | Buffer): Promise<void> {
  const temp = file + "." + randomBytes(8).toString("hex") + ".tmp";
  await writeFile(temp, contents, { flag: "wx", mode: 0o600 });
  try { await link(temp, file); } finally { await unlink(temp); }
}

export async function historyKey(dir: string): Promise<Buffer> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, ".habaki-history-key");
  let key: Buffer;
  try {
    key = await readFile(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    try { await publish(file, randomBytes(32)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    key = await readFile(file);
  }
  if (key.length !== 32) throw new Error("Invalid history key. Choose a new --history-dir.");
  return key;
}

export async function saveSnapshot(dir: string, snapshot: Snapshot): Promise<void> {
  const data = snapshotSchema.parse(snapshot);
  if (!data.sessions) throw new Error("Cannot save an empty snapshot.");
  await publish(path.join(dir, data.id + ".snapshot.json"), JSON.stringify(data) + "\n");
}

export async function readSnapshots(dir: string): Promise<Snapshot[]> {
  let files;
  try { files = await readdir(dir, { withFileTypes: true }); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const snapshots: Snapshot[] = [];
  for (const file of files) {
    if (!file.isFile() || !/^[a-f0-9]{12}\.snapshot\.json$/.test(file.name)) continue;
    const data = await readFile(path.join(dir, file.name), "utf8");
    try {
      const snapshot = snapshotSchema.parse(JSON.parse(data));
      if (file.name !== snapshot.id + ".snapshot.json" || !snapshot.sessions) throw new Error();
      snapshots.push(snapshot);
    } catch {
      throw new Error(`Invalid or unsupported snapshot ${file.name}. Move it aside and retry.`);
    }
  }
  return snapshots.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
}

export function errorRate(row: { calls: number; errors: number }): number | null {
  return row.calls ? 100 * row.errors / row.calls : null;
}

export function snapshotSummary(s: Snapshot) {
  const { id, at, source, window, limit, capped, mode, sessions, priced, calls, errors, clips,
    usd, input, output, cacheHitPct, hiddenLabels } = s;
  const tokens = input !== null && output !== null ? input + output : null;
  return {
    id, at, source, window, limit, capped, mode, sessions, priced, calls, errors, clips,
    usd, input, output, cacheHitPct, hiddenLabels, errorRatePct: errorRate(s),
    verifiedPolicies: s.verifiedPolicies, configuredRates: s.configuredRates,
    tokens,
    pricedTokenPct: tokens && s.pricedTokens != null ? 100 * s.pricedTokens / tokens : null,
    usdPerPricedSession: usd !== null && priced ? usd / priced : null,
    findings: s.findings.reduce((a, f) => a + f.count, 0),
  };
}

function pairRows<T>(before: T[], after: T[], key: (row: T) => string) {
  const left = new Map(before.map(row => [key(row), row]));
  const right = new Map(after.map(row => [key(row), row]));
  return [...new Set([...left.keys(), ...right.keys()])].sort().map(name => ({
    name, before: left.get(name) ?? null, after: right.get(name) ?? null,
  }));
}

export function compareHistory(snapshots: Snapshot[], options: { from?: string; to?: string; weekly?: boolean } = {}) {
  const index = options.to ? snapshots.findIndex(s => s.id === options.to) : snapshots.length - 1;
  const current = snapshots[index];
  if (!current) throw new Error(options.to ? "Unknown --to snapshot. Run habaki history --list to see available IDs." : "No snapshots yet. Run habaki scan --snapshot first.");
  const matches = snapshots.slice(0, index).filter(s => s.fingerprints.scope === current.fingerprints.scope);
  const previous = options.from ? matches.find(s => s.id === options.from) : matches.at(-1);
  if (options.from && !previous) throw new Error("--from must be an earlier snapshot with the same source, filters, window and limit.");
  const warnings: string[] = [];
  const pair = previous ? [previous, current] : [current];
  const sampled = pair.some(s => s.capped);
  if (sampled) {
    const where = !previous ? "this scan" : previous.capped && current.capped ? "both periods"
      : previous.capped ? "the earlier period" : "the latest period";
    warnings.push(`Scan limit reached for ${where} (--limit ${current.limit}). Totals are samples. Increase --limit for full coverage.`);
    if (previous) warnings.push("Volume changes are hidden. Rates describe the sampled sessions only.");
  }
  if (pair.some(s => s.hiddenLabels)) warnings.push("Private labels are excluded from tool and model comparisons. Totals include them.");
  if (pair.some(s => s.priced < s.sessions || (snapshotSummary(s).pricedTokenPct ?? 100) < 100)) {
    const pct = snapshotSummary(current).pricedTokenPct;
    const coverage = pct === null ? "" : ` Rates cover ${formatPricingCoverage(pct)} of current tokens.`;
    warnings.push("Pricing or token data is incomplete. Spend covers priced usage only." + coverage);
  }
  if (pair.some(s => s.mode !== "full_io")) warnings.push("Limited I/O coverage can hide security findings.");
  const settings: string[] = [];
  if (previous) {
    for (const k of ["pricing", "policy", "analysis"] as const) {
      if (previous.fingerprints[k] !== current.fingerprints[k]) settings.push(k);
    }
    if (!options.weekly) warnings.push("Snapshots can cover overlapping sessions. Each point is a separate scan.");
  }
  const comparable = !!previous?.sessions && !!current.sessions;
  if (!comparable) warnings.push(options.weekly
    ? "Both weeks need completed sessions with start times. Changes are unavailable."
    : "First snapshot for these filters. Repeat the scan to see changes.");
  const timeline = [...matches, current];
  const rates = timeline.slice(-30).map(s => new Map(s.tools.map(t => [t.name, errorRate(t)])));
  const tools = comparable ? pairRows(previous!.tools, current.tools, t => t.name)
    .map(t => ({ ...t, errorRateTrend: rates.map(r => r.get(t.name) ?? null) }))
    .sort((a, b) => {
      const rate = (tool: typeof a.after) => tool ? errorRate(tool) ?? 0 : 0;
      return (rate(b.after) - rate(b.before)) - (rate(a.after) - rate(a.before));
    }) : [];
  const models = comparable ? pairRows(previous!.models, current.models, m => m.name) : [];
  const findings = comparable ? pairRows(previous!.findings, current.findings, f => [f.severity, f.kind, f.tool].join(" · "))
    .filter(f => f.before?.count !== f.after?.count)
    .map(f => {
      const row = (f.after ?? f.before)!;
      const observed = (s: Snapshot) => s.mode === "full_io" && !s.capped && row.tool !== "[private]" &&
        (row.tool === "*" || s.tools.some(t => t.name === row.tool));
      const status = !f.before ? (observed(previous!) ? "new" : "first seen") : f.after ? "changed" :
        observed(current) && observed(previous!) ? "resolved" : "unobserved";
      const { severity, kind, tool } = row;
      return { severity, kind, tool, before: f.before?.count ?? 0, after: f.after?.count ?? 0, status };
    }) : [];
  return {
    weekly: options.weekly ?? false, comparable, sampled, settings, warnings,
    previous: previous ? snapshotSummary(previous) : null, current: snapshotSummary(current),
    timeline: timeline.map(snapshotSummary), tools, models, findings,
  };
}

export type HistoryReport = ReturnType<typeof compareHistory>;
