import type { HabakiConfig } from "../config.js";
import type { NormalizedTrace } from "../ir/trace.js";
import { parseJson } from "./exact-json.js";
import { parseSinceToMs } from "./local-agents.js";
import { inspectAndParseIo, normalizeTraceBundle, type RawObservation, type RawTraceBundle } from "./normalizer.js";

export interface LangfuseFetchOptions {
  /** Base URL read strictly from LANGFUSE_BASE_URL env var (default https://cloud.langfuse.com). */
  baseUrl?: string;
  publicKey?: string;
  secretKey?: string;
  allowInsecureHttp?: boolean;
  tags?: string[];
  environment?: string;
  name?: string;
  since?: string; // e.g., "14d", "24h", or ISO-8601
  limit?: number; // complete CLOSED traces (default 50)
  concurrency?: number; // default 4
  untilMs?: number; // upper bound for candidate discovery, independent of the live closure guard
  nowMs?: number; // injectable clock for testing
  fetchImpl?: typeof fetch;
}

export interface LangfuseFetchResult {
  traces: NormalizedTrace[];
  skippedInFlight: number;
  apiMode: "v2" | "v3_fallback";
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "::1" || lower === "[::1]";
}

export function validateLangfuseBaseUrl(rawUrl: string, allowInsecureHttp = false): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid LANGFUSE_BASE_URL. Provide a complete URL with a scheme and host.`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Unsupported LANGFUSE_BASE_URL scheme "${parsed.protocol}". Must be https:.`);
  }
  if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname) && !allowInsecureHttp) {
    throw new Error(
      `Refusing insecure http:// LANGFUSE_BASE_URL for non-loopback host "${parsed.hostname}". Pass --allow-insecure-http to override.`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error("LANGFUSE_BASE_URL must not contain a username or password (URL userinfo).");
  }
  return parsed.toString().replace(/\/+$/, "");
}

export function parseSinceToIso(since: string | undefined, nowMs: number): string | undefined {
  const ms = parseSinceToMs(since, nowMs);
  return ms === undefined ? undefined : new Date(ms).toISOString();
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function runWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const workers = Array.from({ length: Math.min(concurrency, Math.max(1, items.length)) }, async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) break;
      results[idx] = await worker(items[idx]!);
    }
  });
  await Promise.all(workers);
  return results;
}

class ReadOnlyLangfuseHttp {
  private readonly authHeader: string;
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;

  constructor(baseUrl: string, publicKey: string, secretKey: string, fetchImpl?: typeof fetch) {
    this.baseUrl = baseUrl;
    this.authHeader = "Basic " + Buffer.from(`${publicKey}:${secretKey}`, "utf8").toString("base64");
    this.fetchFn = fetchImpl ?? globalThis.fetch;
  }

  /** Strictly GET-only, redirect: "error", exponential backoff on 429. */
  async getJson(pathAndQuery: string): Promise<{ status: number; data: unknown }> {
    const url = `${this.baseUrl}${pathAndQuery}`;
    let attempt = 0;
    while (true) {
      const res = await this.fetchFn(url, {
        method: "GET",
        redirect: "error",
        headers: {
          Authorization: this.authHeader,
          Accept: "application/json",
        },
      });
      if (res.status === 429 && attempt < 4) {
        const retryAfter = Number(res.headers.get("retry-after") ?? "0");
        const delayMs = retryAfter > 0 ? Math.min(retryAfter * 1000, 10_000) : 250 * 2 ** attempt;
        attempt++;
        await sleep(delayMs);
        continue;
      }
      if (res.status === 400 || res.status === 404 || res.status === 500 || res.status === 501) {
        return { status: res.status, data: null };
      }
      if (!res.ok) {
        throw new Error(`Langfuse GET ${pathAndQuery.split("?")[0]} failed with HTTP ${res.status}`);
      }
      const data = parseJson(await res.text());
      return { status: res.status, data };
    }
  }
}

function countAssistantTurnsInInput(input: unknown): number {
  const parsed = inspectAndParseIo(input).parsed;
  if (!parsed) return 0;
  let arr: unknown[] = [];
  if (Array.isArray(parsed)) arr = parsed;
  else if (typeof parsed === "object") {
    const o = parsed as Record<string, unknown>;
    if (Array.isArray(o["messages"])) arr = o["messages"];
    else if (Array.isArray(o["contents"])) arr = o["contents"];
    else if (Array.isArray(o["input"])) arr = o["input"];
  }
  let count = 0;
  for (const item of arr) {
    if (!item || typeof item !== "object") continue;
    const m = item as Record<string, unknown>;
    if (m["role"] === "assistant" || m["role"] === "model") count++;
  }
  return count;
}

function hasStatefulPreviousResponseId(obs: RawObservation): boolean {
  const parsed = inspectAndParseIo(obs.input).parsed;
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const o = parsed as Record<string, unknown>;
    if (typeof o["previous_response_id"] === "string" && o["previous_response_id"]) return true;
  }
  if (typeof obs.metadata?.["previous_response_id"] === "string") return true;
  return false;
}

function isTraceClosed(observations: RawObservation[], nowMs: number): boolean {
  let latestMs = 0;
  for (const obs of observations) {
    const t = obs.endTime ? Date.parse(obs.endTime) : obs.startTime ? Date.parse(obs.startTime) : NaN;
    if (Number.isFinite(t) && t > latestMs) latestMs = t;
  }
  if (latestMs === 0) return true;
  return nowMs - latestMs > 60_000;
}

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    out.push(arr.slice(i, i + size));
  }
  return out;
}

/**
 * Two-phase complete-trace Langfuse fetcher (Cloud/v4+ v2 Observations API with v3 fallback).
 * Strictly read-only (GET) and RAM-only.
 */
export async function fetchTracesFromLangfuse(
  options: LangfuseFetchOptions,
  config: HabakiConfig,
): Promise<LangfuseFetchResult> {
  const publicKey = options.publicKey ?? process.env["LANGFUSE_PUBLIC_KEY"];
  const secretKey = options.secretKey ?? process.env["LANGFUSE_SECRET_KEY"];
  const rawBaseUrl = options.baseUrl ?? process.env["LANGFUSE_BASE_URL"] ?? "https://cloud.langfuse.com";

  if (!publicKey || !secretKey) {
    throw new Error(
      "Missing Langfuse credentials. Set LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY environment variables.",
    );
  }

  const baseUrl = validateLangfuseBaseUrl(rawBaseUrl, options.allowInsecureHttp === true);
  const http = new ReadOnlyLangfuseHttp(baseUrl, publicKey, secretKey, options.fetchImpl);
  const nowMs = options.nowMs ?? Date.now();
  const limit = options.limit ?? 50;
  const concurrency = Math.max(1, options.concurrency ?? 4);
  // Always supply a bounded time window to prevent ClickHouse full-table timeouts (default 14d)
  const fromIso = parseSinceToIso(options.since ?? "14d", nowMs);
  const toIso = new Date(options.untilMs ?? nowMs).toISOString();

  // Probe v2 observations endpoint WITHOUT non-standard isRootObservation filter (avoids ClickHouse 500s)
  const probeParams = new URLSearchParams({
    fields: "core,basic,time,metadata,usage,model,trace_context",
    limit: "500",
    toStartTime: toIso,
  });
  if (fromIso) probeParams.set("fromStartTime", fromIso);
  if (options.environment) probeParams.set("environment", options.environment);
  if (options.name) probeParams.set("name", options.name);

  if (options.tags && options.tags.length > 0) {
    probeParams.set(
      "filter",
      JSON.stringify([
        {
          type: "arrayOptions",
          column: "tags",
          operator: "any of",
          value: options.tags,
        },
      ]),
    );
  }

  const firstProbe = await http.getJson(`/api/public/v2/observations?${probeParams.toString()}`);
  if (
    firstProbe.status === 400 ||
    firstProbe.status === 404 ||
    firstProbe.status === 500 ||
    firstProbe.status === 501
  ) {
    return fetchViaV3Fallback(
      http,
      { limit, concurrency, fromIso, toIso, nowMs, tags: options.tags, name: options.name },
      config,
    );
  }

  // Phase A (v2): paginate root observations by meta.cursor until we gather enough distinct candidate traceIds
  const candidateTraceIds: string[] = [];
  const seenTraceIds = new Set<string>();
  const traceMeta = new Map<string, { name?: string | null; tags?: string[]; sessionId?: string | null }>();
  const candidateCap = Math.max(limit * 2, limit + 20);

  let pagePayload = firstProbe.data as { data?: RawObservation[]; meta?: { cursor?: string | null } };
  while (true) {
    const rows = Array.isArray(pagePayload?.data) ? pagePayload.data : [];
    for (const obs of rows) {
      if (!obs.traceId || seenTraceIds.has(obs.traceId)) continue;
      // Prefer root observations for trace metadata, while still capturing traceIds if roots were filtered upstream
      const isRoot = obs.isRootObservation === true || !obs.parentObservationId;
      if (!isRoot && rows.some((r) => r.traceId === obs.traceId && (r.isRootObservation === true || !r.parentObservationId))) {
        continue;
      }
      seenTraceIds.add(obs.traceId);
      candidateTraceIds.push(obs.traceId);
      const tc = obs.metadata?.["traceContext"] as Record<string, unknown> | undefined;
      traceMeta.set(obs.traceId, {
        name: (typeof tc?.["name"] === "string" ? tc["name"] : null) ?? obs.name ?? null,
        tags: Array.isArray(tc?.["tags"]) ? (tc["tags"] as string[]) : undefined,
        sessionId: typeof tc?.["sessionId"] === "string" ? tc["sessionId"] : null,
      });
      if (candidateTraceIds.length >= candidateCap) break;
    }

    const cursor = pagePayload?.meta?.cursor ?? null;
    if (candidateTraceIds.length >= candidateCap || !cursor) break;

    const nextParams = new URLSearchParams(probeParams);
    nextParams.set("cursor", cursor);
    const nextRes = await http.getJson(`/api/public/v2/observations?${nextParams.toString()}`);
    pagePayload = nextRes.data as { data?: RawObservation[]; meta?: { cursor?: string | null } };
  }

  // Phase B (v2): Fetch non-io skeleton per candidate trace, filter closed traces (>60s idle), selectively hydrate target IDs
  let skippedInFlight = 0;
  const closedTraces: NormalizedTrace[] = [];

  await runWithConcurrency(candidateTraceIds, concurrency, async (traceId) => {
    if (closedTraces.length >= limit) return;

    // 1. Fetch complete non-io observation skeleton for this traceId
    const skeleton: RawObservation[] = [];
    let skCursor: string | null = null;
    while (true) {
      const sp = new URLSearchParams({
        traceId,
        fields: "core,basic,time,metadata,usage,model,trace_context",
        limit: "1000",
      });
      if (skCursor) sp.set("cursor", skCursor);
      const res = await http.getJson(`/api/public/v2/observations?${sp.toString()}`);
      if (res.status !== 200 || !res.data) break;
      const body = res.data as { data?: RawObservation[]; meta?: { cursor?: string | null } };
      if (Array.isArray(body?.data)) skeleton.push(...body.data);
      skCursor = body?.meta?.cursor ?? null;
      if (!skCursor) break;
    }

    if (skeleton.length === 0) {
      // Fallback to v1 /api/public/observations?traceId=... if v2 trace skeleton failed
      const v1Res = await http.getJson(`/api/public/observations?traceId=${encodeURIComponent(traceId)}&limit=100`);
      const v1Body = v1Res.data as { data?: RawObservation[] } | null;
      if (v1Res.status === 200 && Array.isArray(v1Body?.data)) {
        skeleton.push(...v1Body.data);
      }
    }

    if (skeleton.length === 0) return;
    if (!isTraceClosed(skeleton, nowMs)) {
      skippedInFlight++;
      return;
    }

    // 2. Select initial hydration targets: roots + TOOL/tool-SPANs + terminal GENERATION per parent scope
    const rootIds = new Set(
      skeleton.filter((o) => o.isRootObservation || !o.parentObservationId).map((o) => o.id),
    );
    const toolIds = new Set(
      skeleton
        .filter((o) => {
          const t = (o.type ?? "").toUpperCase();
          return (
            t === "TOOL" ||
            (t === "SPAN" &&
              ((o.name ?? "").startsWith("mcp__") ||
                o.name === "anthropic.tool_use" ||
                typeof o.metadata?.["gen_ai.tool.name"] === "string"))
          );
        })
        .map((o) => o.id),
    );

    const gensByParent = new Map<string, RawObservation[]>();
    for (const o of skeleton) {
      if ((o.type ?? "").toUpperCase() === "GENERATION") {
        const key = o.parentObservationId ?? "root";
        const arr = gensByParent.get(key) ?? [];
        arr.push(o);
        gensByParent.set(key, arr);
      }
    }

    const terminalGenIds = new Map<string, { terminalId: string; allGenIds: string[] }>();
    for (const [scopeKey, gens] of gensByParent.entries()) {
      gens.sort((a, b) => {
        const ta = a.startTime ? Date.parse(a.startTime) : 0;
        const tb = b.startTime ? Date.parse(b.startTime) : 0;
        return ta - tb || a.id.localeCompare(b.id);
      });
      const last = gens[gens.length - 1]!;
      terminalGenIds.set(scopeKey, { terminalId: last.id, allGenIds: gens.map((g) => g.id) });
    }

    const initialHydrateIds = new Set<string>([...rootIds, ...toolIds]);
    for (const { terminalId } of terminalGenIds.values()) {
      initialHydrateIds.add(terminalId);
    }

    const hydratedById = new Map<string, RawObservation>();
    const hydrateIds = async (ids: string[]) => {
      for (const batch of chunk(ids, 50)) {
        const hp = new URLSearchParams({
          traceId,
          fields: "core,basic,time,io,metadata,model",
          limit: "50",
          filter: JSON.stringify([
            { type: "stringOptions", column: "id", operator: "any of", value: batch },
          ]),
        });
        const res = await http.getJson(`/api/public/v2/observations?${hp.toString()}`);
        if (res.status === 200 && res.data) {
          const body = res.data as { data?: RawObservation[] };
          for (const o of body?.data ?? []) {
            hydratedById.set(o.id, o);
          }
          continue;
        }
        // Fallback when v2 id filter isn't supported or errors: fetch individual observations cleanly
        for (const obsId of batch) {
          const single = await http.getJson(`/api/public/observations/${encodeURIComponent(obsId)}`);
          if (single.status === 200 && single.data && typeof single.data === "object") {
            const o = single.data as RawObservation;
            hydratedById.set(o.id ?? obsId, o);
          }
        }
      }
    };

    await hydrateIds([...initialHydrateIds]);

    // 3. Verify terminal-turn fast path; fall back to hydrating intermediate GENERATIONs on mismatch/truncation/previous_response_id
    const fallbackGenIds: string[] = [];
    for (const { terminalId, allGenIds } of terminalGenIds.values()) {
      if (allGenIds.length <= 1) continue;
      const termObs = hydratedById.get(terminalId);
      if (!termObs) {
        fallbackGenIds.push(...allGenIds.filter((id) => id !== terminalId));
        continue;
      }
      const inCheck = inspectAndParseIo(termObs.input);
      const outCheck = inspectAndParseIo(termObs.output);
      const histTurns = countAssistantTurnsInInput(termObs.input);
      const countMismatch = histTurns !== allGenIds.length - 1;
      if (inCheck.truncated || outCheck.truncated || hasStatefulPreviousResponseId(termObs) || countMismatch) {
        fallbackGenIds.push(...allGenIds.filter((id) => id !== terminalId));
      }
    }

    if (fallbackGenIds.length > 0) {
      await hydrateIds(fallbackGenIds);
    }

    const mergedObs: RawObservation[] = skeleton.map((o) => {
      const hyd = hydratedById.get(o.id);
      return hyd ? { ...o, input: hyd.input, output: hyd.output, metadata: hyd.metadata ?? o.metadata } : o;
    });

    const meta = traceMeta.get(traceId);
    const bundle: RawTraceBundle = {
      traceId,
      name: meta?.name ?? null,
      tags: meta?.tags ?? null,
      sessionId: meta?.sessionId ?? null,
      observations: mergedObs,
    };
    closedTraces.push(normalizeTraceBundle(bundle, config));
  });

  // Sort deterministically by startedAt desc and cap to requested limit
  closedTraces.sort((a, b) => b.startedAt.localeCompare(a.startedAt) || a.traceId.localeCompare(b.traceId));

  return {
    traces: closedTraces.slice(0, limit),
    skippedInFlight,
    apiMode: "v2",
  };
}

async function fetchViaV3Fallback(
  http: ReadOnlyLangfuseHttp,
  opts: {
    limit: number;
    concurrency: number;
    fromIso?: string;
    toIso?: string;
    nowMs: number;
    tags?: string[];
    name?: string;
  },
  config: HabakiConfig,
): Promise<LangfuseFetchResult> {
  const candidates: Array<Record<string, unknown>> = [];
  let page = 1;
  const targetCandidates = Math.max(opts.limit * 2, opts.limit + 10);

  while (candidates.length < targetCandidates) {
    // Keep page size modest (25) to avoid ClickHouse OOM/timeout on heavy multi-turn agent traces
    const params = new URLSearchParams({ page: String(page), limit: "25" });
    if (opts.fromIso) params.set("fromTimestamp", opts.fromIso);
    if (opts.toIso) params.set("toTimestamp", opts.toIso);
    if (opts.name) params.set("name", opts.name);
    if (opts.tags) {
      for (const t of opts.tags) params.append("tags", t);
    }
    const res = await http.getJson(`/api/public/traces?${params.toString()}`);
    if (res.status !== 200 || !res.data) {
      throw new Error(`Langfuse GET /api/public/traces failed with HTTP ${res.status}`);
    }
    const body = res.data as { data?: Array<Record<string, unknown>>; meta?: { totalPages?: number } };
    const rows = Array.isArray(body?.data) ? body.data : [];
    candidates.push(...rows);
    const totalPages = body?.meta?.totalPages ?? page;
    if (page >= totalPages || rows.length === 0) break;
    page++;
  }

  let skippedInFlight = 0;
  const closedTraces: NormalizedTrace[] = [];

  await runWithConcurrency(candidates, opts.concurrency, async (traceObj) => {
    if (closedTraces.length >= opts.limit) return;
    const traceId = String(traceObj["id"] ?? "");
    if (!traceId) return;

    const obsList: RawObservation[] = [];
    let obsPage = 1;
    while (true) {
      const op = new URLSearchParams({ traceId, page: String(obsPage), limit: "50" });
      const res = await http.getJson(`/api/public/observations?${op.toString()}`);
      if (res.status !== 200 || !res.data) break;
      const body = res.data as { data?: RawObservation[]; meta?: { totalPages?: number } };
      const rows = Array.isArray(body?.data) ? body.data : [];
      obsList.push(...rows);
      const totalPages = body?.meta?.totalPages ?? obsPage;
      if (obsPage >= totalPages || rows.length === 0) break;
      obsPage++;
    }

    if (obsList.length === 0) return;
    if (!isTraceClosed(obsList, opts.nowMs)) {
      skippedInFlight++;
      return;
    }

    const bundle: RawTraceBundle = {
      traceId,
      sessionId: typeof traceObj["sessionId"] === "string" ? traceObj["sessionId"] : null,
      name: typeof traceObj["name"] === "string" ? traceObj["name"] : null,
      tags: Array.isArray(traceObj["tags"]) ? (traceObj["tags"] as string[]) : null,
      timestamp: typeof traceObj["timestamp"] === "string" ? traceObj["timestamp"] : null,
      input: traceObj["input"],
      output: traceObj["output"],
      observations: obsList,
    };
    closedTraces.push(normalizeTraceBundle(bundle, config));
  });

  closedTraces.sort((a, b) => b.startedAt.localeCompare(a.startedAt) || a.traceId.localeCompare(b.traceId));

  return {
    traces: closedTraces.slice(0, opts.limit),
    skippedInFlight,
    apiMode: "v3_fallback",
  };
}
