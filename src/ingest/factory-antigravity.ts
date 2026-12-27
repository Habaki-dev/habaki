import { readdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { HabakiConfig } from "../config.js";
import type { NormalizedTrace } from "../ir/trace.js";
import {
  expandLeadingTilde,
  extractTextContent,
  parsePromptValue,
  parseSinceToMs,
  sessionsUnreadable,
  parseTimestampMs,
  wroteBeforeWindow,
  safeJsonParse,
  type LocalAgentLoadOptions,
  type LocalAgentLoadResult,
  type ParsedSessionBundle,
} from "./local-agents.js";
import { parseJson } from "./exact-json.js";
import { normalizeTraceBundle, type RawObservation, type RawTraceBundle } from "./normalizer.js";

// ---------------------------------------------------------------------------
// Shared JSONL utilities
// ---------------------------------------------------------------------------

function parseJsonlLinesLenient(text: string): unknown[] {
  const out: unknown[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      out.push(parseJson(line));
    } catch {
      // Tolerate a single truncated trailing line in a flushed JSONL file
    }
  }
  return out;
}

async function discoverFilesRecursive(
  rootPath: string,
  predicate: (name: string, fullPath: string) => boolean,
  maxDepth = 5,
): Promise<Array<{ filePath: string; mtimeMs: number }>> {
  const resolved = path.resolve(rootPath);
  const st = await stat(resolved);
  if (st.isFile()) {
    return [{ filePath: resolved, mtimeMs: st.mtimeMs }];
  }
  const results: Array<{ filePath: string; mtimeMs: number }> = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        await walk(full, depth + 1);
      } else if (ent.isFile() && predicate(ent.name, full)) {
        try {
          const fst = await stat(full);
          results.push({ filePath: full, mtimeMs: fst.mtimeMs });
        } catch {
          // ignore vanished file
        }
      }
    }
  };
  await walk(resolved, 0);
  results.sort((a, b) => b.mtimeMs - a.mtimeMs || a.filePath.localeCompare(b.filePath));
  return results;
}

function detectTruncationText(text: string): boolean {
  if (!text) return false;
  return (
    /(?:output was truncated|truncated at \d|content truncated|\.\.\.\s*\[\d+\s+(?:more\s+)?(?:lines|chars|bytes)\s+truncated|\[truncated\])/i.test(
      text,
    ) || text.includes("\n... (output truncated)")
  );
}

// ---------------------------------------------------------------------------
// 1. Factory.ai Droid CLI (`~/.factory/sessions/` or `$FACTORY_HOME`)
// ---------------------------------------------------------------------------

export interface FactoryCustomModelInfo {
  model: string;
  provider?: string;
}

export function isFactoryDroidJsonlRecords(records: unknown[]): boolean {
  let hasSessionStart = false;
  let hasDroidMessage = false;
  for (const raw of records.slice(0, 40)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const o = raw as Record<string, unknown>;
    if (
      o["type"] === "session_start" &&
      typeof o["id"] === "string" &&
      (typeof o["cwd"] === "string" || typeof o["title"] === "string" || typeof o["version"] === "number")
    ) {
      hasSessionStart = true;
    }
    if (
      o["type"] === "message" &&
      o["message"] &&
      typeof o["message"] === "object" &&
      !Array.isArray(o["message"]) &&
      typeof (o["message"] as Record<string, unknown>)["role"] === "string"
    ) {
      hasDroidMessage = true;
    }
    if (o["type"] === "deferred_tools_loaded" || o["type"] === "agent_turn_outcome") {
      return true;
    }
  }
  return hasSessionStart || hasDroidMessage;
}

function normalizeCustomModelKey(displayName: string): string {
  return displayName.trim().toLowerCase().replace(/\s+/g, "-");
}

/**
 * Strictly reads ONLY `{ displayName, model, provider }` from `~/.factory/settings.json`'s
 * `customModels` array so Factory's `custom:<DisplayName>-<idx>` labels map cleanly to
 * canonical model IDs. Never reads or retains `apiKey` or `baseUrl`.
 */
async function loadFactoryCustomModelMap(
  factoryRoot: string,
): Promise<Map<string, FactoryCustomModelInfo>> {
  const map = new Map<string, FactoryCustomModelInfo>();
  const settingsPath = path.join(factoryRoot, "settings.json");
  try {
    const raw = JSON.parse(await readFile(settingsPath, "utf8")) as Record<string, unknown>;
    const customModels = Array.isArray(raw["customModels"]) ? raw["customModels"] : [];
    for (let i = 0; i < customModels.length; i++) {
      const entry = customModels[i];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const rec = entry as Record<string, unknown>;
      const model = typeof rec["model"] === "string" ? rec["model"].trim() : "";
      const displayName = typeof rec["displayName"] === "string" ? rec["displayName"].trim() : "";
      const provider = typeof rec["provider"] === "string" ? rec["provider"].trim() : undefined;
      if (!model) continue;
      if (displayName) {
        const slug = normalizeCustomModelKey(displayName);
        map.set(slug, { model, provider });
        map.set(`custom:${slug}-${i}`, { model, provider });
      }
      if (typeof rec["id"] === "string" && rec["id"].trim()) {
        map.set(rec["id"].trim().toLowerCase(), { model, provider });
      }
    }
  } catch {
    // Optional settings file absent or unreadable
  }
  return map;
}

export function resolveFactoryModelName(
  rawModel: string | null | undefined,
  customModelMap?: Map<string, FactoryCustomModelInfo>,
): { model: string | null; provider?: string } {
  if (!rawModel || !rawModel.trim()) return { model: null };
  const trimmed = rawModel.trim();
  const lower = trimmed.toLowerCase();

  if (customModelMap) {
    const exact = customModelMap.get(lower);
    if (exact) return exact;
    if (lower.startsWith("custom:")) {
      const stripped = lower.slice("custom:".length).replace(/-\d+$/, "");
      const bySlug = customModelMap.get(stripped);
      if (bySlug) return bySlug;
    }
  }

  return { model: trimmed };
}

export function parseFactoryDroidRecords(
  records: unknown[],
  settingsObj: Record<string, unknown> | null,
  customModelMap: Map<string, FactoryCustomModelInfo> | undefined,
  fallbackSessionId: string,
  matchHint = "",
): ParsedSessionBundle {
  let sessionId = fallbackSessionId;
  let workspaceRoot: string | null = null;
  let title = "";
  let firstTsMs: number | null = null;
  let lastTsMs: number | null = null;
  let firstUserText = "";
  let finalAssistantText = "";

  const bumpTs = (ms: number | null) => {
    if (ms === null) return;
    if (firstTsMs === null || ms < firstTsMs) firstTsMs = ms;
    if (lastTsMs === null || ms > lastTsMs) lastTsMs = ms;
  };

  const resolvedModel = resolveFactoryModelName(
    typeof settingsObj?.["model"] === "string" ? settingsObj["model"] : null,
    customModelMap,
  );
  const modelName = resolvedModel.model;
  const providerLock =
    typeof settingsObj?.["providerLock"] === "string" && settingsObj["providerLock"].trim()
      ? settingsObj["providerLock"].trim()
      : resolvedModel.provider ?? "factory_droid";

  const tokenUsage =
    settingsObj?.["tokenUsage"] && typeof settingsObj["tokenUsage"] === "object" && !Array.isArray(settingsObj["tokenUsage"])
      ? (settingsObj["tokenUsage"] as Record<string, unknown>)
      : null;

  const observations: RawObservation[] = [];
  const rootSpanId = `factory-root-${sessionId}`;
  observations.push({
    id: rootSpanId,
    traceId: sessionId,
    parentObservationId: null,
    isRootObservation: true,
    type: "SPAN",
    name: "factory_droid.session",
    startTime: null,
    endTime: null,
    metadata: { "habaki.provider": providerLock },
  });

  interface PendingTool {
    obs: RawObservation;
    startMs: number | null;
  }
  const pendingById = new Map<string, PendingTool>();
  let turnIndex = 0;
  let genCount = 0;

  for (let ri = 0; ri < records.length; ri++) {
    const raw = records[ri];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    const recType = typeof rec["type"] === "string" ? rec["type"] : "";
    const tsMs = parseTimestampMs(rec["timestamp"]);
    bumpTs(tsMs);

    if (recType === "session_start") {
      if (typeof rec["id"] === "string" && rec["id"].trim()) {
        sessionId = rec["id"].trim();
        observations[0]!.id = `factory-root-${sessionId}`;
        observations[0]!.traceId = sessionId;
      }
      if (typeof rec["cwd"] === "string" && rec["cwd"].trim()) {
        workspaceRoot = rec["cwd"].trim();
      }
      if (typeof rec["title"] === "string" && rec["title"].trim()) {
        title = rec["title"].trim();
      }
      continue;
    }

    if (recType !== "message") continue;
    const msg =
      rec["message"] && typeof rec["message"] === "object" && !Array.isArray(rec["message"])
        ? (rec["message"] as Record<string, unknown>)
        : null;
    if (!msg) continue;

    const role = typeof msg["role"] === "string" ? msg["role"].toLowerCase() : "";
    const content = msg["content"];
    const blocks = Array.isArray(content) ? content : [];

    if (role === "user") {
      let sawToolResult = false;
      for (const blk of blocks) {
        if (!blk || typeof blk !== "object" || Array.isArray(blk)) continue;
        const b = blk as Record<string, unknown>;
        if (b["type"] !== "tool_result") continue;
        sawToolResult = true;
        const toolUseId = typeof b["tool_use_id"] === "string" ? b["tool_use_id"].trim() : "";
        const pending = toolUseId ? pendingById.get(toolUseId) : undefined;
        if (!pending) continue;

        const rawOut = b["content"] ?? b["model_content"] ?? null;
        const outText = extractTextContent(rawOut);
        const parsedOut = typeof rawOut === "string" ? safeJsonParse(rawOut) : rawOut;
        const isError = b["is_error"] === true;
        const isTruncated = detectTruncationText(outText);

        pending.obs.output = parsedOut;
        pending.obs.endTime = tsMs !== null ? new Date(tsMs).toISOString() : pending.obs.endTime;
        if (isError) {
          pending.obs.level = "ERROR";
          pending.obs.statusMessage = outText || "tool_result error";
        }
        if (isTruncated) {
          pending.obs.metadata = {
            ...(pending.obs.metadata ?? {}),
            "habaki.result_truncated": true,
          };
        }
        pendingById.delete(toolUseId);
      }

      if (!sawToolResult && !firstUserText) {
        const text = extractTextContent(content);
        if (text) firstUserText = text;
      }
      continue;
    }

    if (role === "assistant") {
      const text = extractTextContent(
        blocks.filter((b) => b && typeof b === "object" && (b as Record<string, unknown>)["type"] === "text"),
      );
      if (text) finalAssistantText = text;

      const genId = `factory-gen-${genCount++}`;
      const isFirstGen = genCount === 1;
      observations.push({
        id: genId,
        traceId: sessionId,
        parentObservationId: observations[0]!.id,
        type: "GENERATION",
        name: "factory_droid.turn",
        startTime: tsMs !== null ? new Date(tsMs).toISOString() : null,
        endTime: tsMs !== null ? new Date(tsMs).toISOString() : null,
        model: modelName,
        level: "DEFAULT",
        input: null,
        output: null,
        metadata: {
          "langfuse.observation.type": "GENERATION",
          "habaki.provider": providerLock,
        },
        // Attach session-level tokenUsage once on the first generation so totals aren't multiplied
        usage:
          isFirstGen && tokenUsage
            ? {
                input: typeof tokenUsage["inputTokens"] === "number" ? tokenUsage["inputTokens"] : undefined,
                output: typeof tokenUsage["outputTokens"] === "number" ? tokenUsage["outputTokens"] : undefined,
                cachedInput: typeof tokenUsage["cacheReadTokens"] === "number" ? tokenUsage["cacheReadTokens"] : undefined,
                cacheCreationInput:
                  typeof tokenUsage["cacheCreationTokens"] === "number" ? tokenUsage["cacheCreationTokens"] : undefined,
              }
            : undefined,
      });

      const toolUses = blocks.filter(
        (b): b is Record<string, unknown> =>
          Boolean(b) && typeof b === "object" && !Array.isArray(b) && (b as Record<string, unknown>)["type"] === "tool_use",
      );
      if (toolUses.length > 0) {
        const ti = turnIndex++;
        const batchKey = `root:t${ti}`;
        const isParallel = toolUses.length > 1;

        for (let ci = 0; ci < toolUses.length; ci++) {
          const tu = toolUses[ci]!;
          const rawName = typeof tu["name"] === "string" ? tu["name"].trim() : "";
          if (!rawName) continue;
          const callId =
            typeof tu["id"] === "string" && tu["id"].trim() ? tu["id"].trim() : `fcall-${ri}-${ci}`;
          const obs: RawObservation = {
            id: `tool-${callId}`,
            traceId: sessionId,
            parentObservationId: genId,
            type: "TOOL",
            name: rawName,
            startTime: tsMs !== null ? new Date(tsMs).toISOString() : null,
            endTime: null,
            level: "DEFAULT",
            statusMessage: null,
            input: safeJsonParse(tu["input"] ?? {}),
            output: null,
            metadata: {
              "langfuse.observation.type": "TOOL",
              toolCallId: callId,
              turnIndex: ti,
              ...(isParallel ? { parallelGroupId: batchKey } : {}),
            },
          };
          observations.push(obs);
          pendingById.set(callId, { obs, startMs: tsMs });
        }
      }
    }
  }

  // If session had tokenUsage in .settings.json but 0 assistant records (rare edge case), attach to root
  if (genCount === 0 && (modelName || tokenUsage)) {
    observations.push({
      id: `factory-gen-0`,
      traceId: sessionId,
      parentObservationId: observations[0]!.id,
      type: "GENERATION",
      name: "factory_droid.session",
      startTime: firstTsMs !== null ? new Date(firstTsMs).toISOString() : null,
      endTime: lastTsMs !== null ? new Date(lastTsMs).toISOString() : null,
      model: modelName,
      level: "DEFAULT",
      metadata: {
        "langfuse.observation.type": "GENERATION",
        "habaki.provider": providerLock,
      },
      usage: tokenUsage
        ? {
            input: typeof tokenUsage["inputTokens"] === "number" ? tokenUsage["inputTokens"] : undefined,
            output: typeof tokenUsage["outputTokens"] === "number" ? tokenUsage["outputTokens"] : undefined,
            cachedInput: typeof tokenUsage["cacheReadTokens"] === "number" ? tokenUsage["cacheReadTokens"] : undefined,
            cacheCreationInput:
              typeof tokenUsage["cacheCreationTokens"] === "number" ? tokenUsage["cacheCreationTokens"] : undefined,
          }
        : undefined,
    });
  }

  // Prefer Factory's assistantActiveTimeMs when present and shorter than multi-hour idle wall-clock time
  const activeMs =
    typeof settingsObj?.["assistantActiveTimeMs"] === "number" &&
    Number.isFinite(settingsObj["assistantActiveTimeMs"]) &&
    settingsObj["assistantActiveTimeMs"] > 0
      ? settingsObj["assistantActiveTimeMs"]
      : null;
  let rootEndMs: number | null = lastTsMs;
  if (firstTsMs !== null && activeMs !== null && lastTsMs !== null && lastTsMs - firstTsMs > activeMs * 3) {
    rootEndMs = firstTsMs + activeMs;
  }

  observations[0]!.startTime = firstTsMs !== null ? new Date(firstTsMs).toISOString() : null;
  observations[0]!.endTime = rootEndMs !== null ? new Date(rootEndMs).toISOString() : null;

  return {
    bundle: {
      traceId: sessionId,
      sessionId,
      name: null,
      tags: ["factory_droid"],
      timestamp: firstTsMs !== null ? new Date(firstTsMs).toISOString() : null,
      input: parsePromptValue(firstUserText),
      output: finalAssistantText || null,
      workspaceRoot,
      observations,
    },
    firstUserText,
    matchHint: [title, matchHint].filter(Boolean).join(" "),
    lastEventMs: lastTsMs,
  };
}

/**
 * Strictly read-only, RAM-only loader for Factory.ai Droid CLI sessions (`~/.factory/sessions/`).
 */
export async function loadTracesFromFactoryDroid(
  options: LocalAgentLoadOptions,
  config: HabakiConfig,
): Promise<LocalAgentLoadResult> {
  const nowMs = options.nowMs ?? Date.now();
  const limit = options.limit ?? 50;
  const sinceMs = parseSinceToMs(options.since, nowMs);
  const matchNeedle = options.match?.trim().toLowerCase();
  const sessionIdSet =
    options.sessionIds && options.sessionIds.length > 0 ? new Set(options.sessionIds) : undefined;
  const env = options.env ?? process.env;

  const factoryHome = env["FACTORY_HOME"]?.trim()
    ? path.resolve(expandLeadingTilde(env["FACTORY_HOME"].trim()))
    : path.join(os.homedir(), ".factory");

  let resolvedRootPath = options.rootPath?.trim()
    ? path.resolve(expandLeadingTilde(options.rootPath.trim()))
    : path.join(factoryHome, "sessions");

  let settingsBaseDir = factoryHome;
  try {
    const st = await stat(resolvedRootPath);
    if (st.isDirectory()) {
      const nested = path.join(resolvedRootPath, "sessions");
      try {
        if ((await stat(nested)).isDirectory()) {
          settingsBaseDir = resolvedRootPath;
          resolvedRootPath = nested;
        } else if (path.basename(resolvedRootPath) === "sessions") {
          settingsBaseDir = path.dirname(resolvedRootPath);
        }
      } catch {
        if (path.basename(resolvedRootPath) === "sessions") {
          settingsBaseDir = path.dirname(resolvedRootPath);
        }
      }
    }
  } catch (err) {
    throw sessionsUnreadable("Factory Droid", resolvedRootPath, err);
  }

  const customModelMap = await loadFactoryCustomModelMap(settingsBaseDir);
  const files = await discoverFilesRecursive(resolvedRootPath, (name) => name.endsWith(".jsonl"), 4);

  const bundles: RawTraceBundle[] = [];
  const traces: NormalizedTrace[] = [];
  let skippedInFlight = 0;
  let filesScanned = 0;

  for (const f of files) {
    if (bundles.length >= limit) break;
    filesScanned++;
    if (wroteBeforeWindow(f.mtimeMs, sinceMs)) continue;

    let rawText: string;
    try {
      rawText = await readFile(f.filePath, "utf8");
    } catch {
      continue;
    }
    const records = parseJsonlLinesLenient(rawText);
    if (records.length === 0 || !isFactoryDroidJsonlRecords(records)) continue;

    // Load optional sibling `<session-id>.settings.json`
    const settingsPath = f.filePath.replace(/\.jsonl$/i, ".settings.json");
    let settingsObj: Record<string, unknown> | null = null;
    try {
      const parsedSettings = JSON.parse(await readFile(settingsPath, "utf8"));
      if (parsedSettings && typeof parsedSettings === "object" && !Array.isArray(parsedSettings)) {
        settingsObj = parsedSettings as Record<string, unknown>;
      }
    } catch {
      // Optional sibling settings file absent
    }

    const fallbackId = path.basename(f.filePath, ".jsonl");
    const parentSlug = path.basename(path.dirname(f.filePath));
    const parsed = parseFactoryDroidRecords(records, settingsObj, customModelMap, fallbackId, parentSlug);

    if (sessionIdSet && !sessionIdSet.has(parsed.bundle.traceId)) continue;
    const activityMs = parsed.lastEventMs ?? f.mtimeMs;
    if (sinceMs !== undefined && activityMs < sinceMs) continue;
    if (nowMs - activityMs <= 60_000) {
      skippedInFlight++;
      continue;
    }
    if (matchNeedle) {
      const hay = `${parsed.firstUserText}\n${parsed.matchHint}\n${parsed.bundle.traceId}`.toLowerCase();
      if (!hay.includes(matchNeedle)) continue;
    }

    const normalized = normalizeTraceBundle(parsed.bundle, config);
    if (options.acceptTrace && !options.acceptTrace(normalized)) continue;
    bundles.push(parsed.bundle);
    normalized.sourceFilePath = f.filePath;
    traces.push(normalized);
  }

  return { traces, bundles, skippedInFlight, filesScanned, resolvedRootPath };
}

// ---------------------------------------------------------------------------
// 2. Google Antigravity (`~/.gemini/antigravity/brain/*/logs/transcript*.jsonl`)
// ---------------------------------------------------------------------------

export function isAntigravityTranscriptRecords(records: unknown[]): boolean {
  for (const raw of records.slice(0, 30)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const o = raw as Record<string, unknown>;
    if (
      (o["type"] === "PLANNER_RESPONSE" || o["type"] === "USER_INPUT" || o["type"] === "CHECKPOINT") &&
      typeof o["step_index"] === "number" &&
      typeof o["source"] === "string"
    ) {
      return true;
    }
  }
  return false;
}

export interface AntigravityParseResult extends ParsedSessionBundle {
  isInFlight: boolean;
}

export function parseAntigravityTranscriptRecords(
  records: unknown[],
  fallbackSessionId: string,
  matchHint = "",
): AntigravityParseResult {
  const sessionId = fallbackSessionId;
  let firstTsMs: number | null = null;
  let lastTsMs: number | null = null;
  let firstUserText = "";
  let finalAssistantText = "";
  let isInFlight = false;

  const bumpTs = (ms: number | null) => {
    if (ms === null) return;
    if (firstTsMs === null || ms < firstTsMs) firstTsMs = ms;
    if (lastTsMs === null || ms > lastTsMs) lastTsMs = ms;
  };

  const observations: RawObservation[] = [];
  const rootSpanId = `antigravity-root-${sessionId}`;
  observations.push({
    id: rootSpanId,
    traceId: sessionId,
    parentObservationId: null,
    isRootObservation: true,
    type: "SPAN",
    name: "antigravity.session",
    startTime: null,
    endTime: null,
    metadata: { "habaki.provider": "antigravity" },
  });

  // Queue of tool calls from the most recent PLANNER_RESPONSE awaiting 1-to-1 GENERIC results
  let pendingTools: RawObservation[] = [];
  let pendingCursor = 0;
  let turnIndex = 0;
  let genCount = 0;

  for (let ri = 0; ri < records.length; ri++) {
    const raw = records[ri];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    const recType = typeof rec["type"] === "string" ? rec["type"] : "";
    const status = typeof rec["status"] === "string" ? rec["status"].toUpperCase() : "";
    const tsMs = parseTimestampMs(rec["created_at"]);
    bumpTs(tsMs);

    if (ri === records.length - 1 && status === "RUNNING") {
      isInFlight = true;
    }

    if (recType === "USER_INPUT") {
      pendingTools = [];
      pendingCursor = 0;
      const content = extractTextContent(rec["content"]);
      if (!firstUserText && content) firstUserText = content;
      continue;
    }

    if (recType === "PLANNER_RESPONSE") {
      pendingTools = [];
      pendingCursor = 0;

      const text = extractTextContent(rec["content"]);
      if (text) finalAssistantText = text;
      const model = typeof rec["model"] === "string" && rec["model"].trim() ? rec["model"].trim() : null;
      const inputTokens = typeof rec["input_tokens"] === "number" ? rec["input_tokens"] : undefined;
      const outputTokens = typeof rec["output_tokens"] === "number" ? rec["output_tokens"] : undefined;
      const cacheReadTokens = typeof rec["cache_read_tokens"] === "number" ? rec["cache_read_tokens"] : undefined;

      const genId = `agy-gen-${genCount++}`;
      observations.push({
        id: genId,
        traceId: sessionId,
        parentObservationId: rootSpanId,
        type: "GENERATION",
        name: "antigravity.turn",
        startTime: tsMs !== null ? new Date(tsMs).toISOString() : null,
        endTime: tsMs !== null ? new Date(tsMs).toISOString() : null,
        model,
        level: status === "ERROR" ? "ERROR" : "DEFAULT",
        input: null,
        output: null,
        metadata: {
          "langfuse.observation.type": "GENERATION",
          "habaki.provider": "antigravity",
        },
        usage:
          inputTokens !== undefined || outputTokens !== undefined || cacheReadTokens !== undefined
            ? {
                input: inputTokens,
                output: outputTokens,
                cachedInput: cacheReadTokens,
              }
            : undefined,
      });

      const toolCalls = Array.isArray(rec["tool_calls"]) ? rec["tool_calls"] : [];
      if (toolCalls.length > 0) {
        const ti = turnIndex++;
        const batchKey = `root:t${ti}`;
        const isParallel = toolCalls.length > 1;

        for (let ci = 0; ci < toolCalls.length; ci++) {
          const rawTc = toolCalls[ci];
          if (!rawTc || typeof rawTc !== "object" || Array.isArray(rawTc)) continue;
          const tc = rawTc as Record<string, unknown>;
          const rawName = typeof tc["name"] === "string" ? tc["name"].trim() : "";
          if (!rawName) continue;
          const callId = `agy-${ri}-${ci}`;
          const obs: RawObservation = {
            id: `tool-${callId}`,
            traceId: sessionId,
            parentObservationId: genId,
            type: "TOOL",
            name: rawName,
            // Antigravity's PLANNER_RESPONSE.created_at marks LLM turn start (thinking + streaming),
            // not tool execution start. Omit startTime so model thinking time isn't misattributed to tools.
            startTime: null,
            endTime: null,
            level: "DEFAULT",
            statusMessage: null,
            input: safeJsonParse(tc["args"] ?? tc["arguments"] ?? {}),
            output: null,
            metadata: {
              "langfuse.observation.type": "TOOL",
              toolCallId: callId,
              turnIndex: ti,
              ...(isParallel ? { parallelGroupId: batchKey } : {}),
            },
          };
          observations.push(obs);
          pendingTools.push(obs);
        }
      }
      continue;
    }

    if (recType === "GENERIC" && pendingCursor < pendingTools.length) {
      const target = pendingTools[pendingCursor++]!;
      const rawContent = rec["content"];
      const contentText = typeof rawContent === "string" ? rawContent : extractTextContent(rawContent);
      const errField = typeof rec["error"] === "string" ? rec["error"].trim() : "";
      const isError = status === "ERROR" || Boolean(errField);
      const truncFields = Array.isArray(rec["truncated_fields"]) ? rec["truncated_fields"] : [];
      const isTruncated =
        truncFields.includes("content") || detectTruncationText(contentText);

      target.output = typeof rawContent === "string" ? safeJsonParse(rawContent) : rawContent ?? null;
      if (tsMs !== null) {
        target.endTime = new Date(tsMs).toISOString();
      }
      if (isError) {
        target.level = "ERROR";
        target.statusMessage = errField || contentText || "tool error";
      }
      if (isTruncated) {
        target.metadata = {
          ...(target.metadata ?? {}),
          "habaki.result_truncated": true,
        };
      }
    }
  }

  observations[0]!.startTime = firstTsMs !== null ? new Date(firstTsMs).toISOString() : null;
  observations[0]!.endTime = lastTsMs !== null ? new Date(lastTsMs).toISOString() : null;

  return {
    bundle: {
      traceId: sessionId,
      sessionId,
      name: null,
      tags: ["antigravity"],
      timestamp: firstTsMs !== null ? new Date(firstTsMs).toISOString() : null,
      input: parsePromptValue(firstUserText),
      output: finalAssistantText || null,
      workspaceRoot: null,
      observations,
    },
    firstUserText,
    matchHint,
    lastEventMs: lastTsMs,
    isInFlight,
  };
}

async function discoverT3AntigravityBrainDirs(): Promise<string[]> {
  const providersRoot = path.join(os.homedir(), ".t3", "userdata", "providers", "antigravity");
  const found: string[] = [];
  try {
    const entries = await readdir(providersRoot, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const brainDir = path.join(providersRoot, ent.name, "antigravity-acp", "brain");
      try {
        if ((await stat(brainDir)).isDirectory()) {
          found.push(brainDir);
        }
      } catch {
        // ignore missing brain subdir
      }
    }
  } catch {
    // T3 Code not installed or no Antigravity provider dirs
  }
  return found;
}

/**
 * Strictly read-only, RAM-only loader for Google Antigravity local conversation transcripts
 * (`~/.gemini/antigravity/brain/<conversation-id>/.system_generated/logs/transcript_full.jsonl`
 * and T3 Code Antigravity ACP stores at `~/.t3/userdata/providers/antigravity/<hash>/antigravity-acp/brain`).
 */
export async function loadTracesFromAntigravity(
  options: LocalAgentLoadOptions,
  config: HabakiConfig,
): Promise<LocalAgentLoadResult> {
  const nowMs = options.nowMs ?? Date.now();
  const limit = options.limit ?? 50;
  const sinceMs = parseSinceToMs(options.since, nowMs);
  const matchNeedle = options.match?.trim().toLowerCase();
  const sessionIdSet =
    options.sessionIds && options.sessionIds.length > 0 ? new Set(options.sessionIds) : undefined;
  const env = options.env ?? process.env;

  const explicitRoot = options.rootPath?.trim()
    ? path.resolve(expandLeadingTilde(options.rootPath.trim()))
    : env["ANTIGRAVITY_HOME"]?.trim()
      ? path.resolve(expandLeadingTilde(env["ANTIGRAVITY_HOME"].trim()))
      : null;

  const rootsToScan: string[] = [];
  let resolvedRootPath: string;

  if (explicitRoot) {
    resolvedRootPath = explicitRoot;
    // Scope cleanly into brain/ if caller passed ~/.gemini/antigravity
    try {
      const st = await stat(resolvedRootPath);
      if (st.isDirectory()) {
        const nested = path.join(resolvedRootPath, "brain");
        try {
          if ((await stat(nested)).isDirectory()) resolvedRootPath = nested;
        } catch {
          // use resolvedRootPath directly
        }
      }
    } catch (err) {
      throw sessionsUnreadable("Antigravity", resolvedRootPath, err);
    }
    rootsToScan.push(resolvedRootPath);
  } else {
    const defaultBrain = path.join(os.homedir(), ".gemini", "antigravity", "brain");
    try {
      if ((await stat(defaultBrain)).isDirectory()) {
        rootsToScan.push(defaultBrain);
      }
    } catch {
      // default store absent; still check T3 Code Antigravity stores
    }
    const t3Brains = await discoverT3AntigravityBrainDirs();
    for (const dir of t3Brains) {
      if (!rootsToScan.includes(dir)) rootsToScan.push(dir);
    }
    if (rootsToScan.length === 0) {
      throw sessionsUnreadable("Antigravity", defaultBrain);
    }
    resolvedRootPath = rootsToScan[0]!;
  }

  // Discover one transcript file per conversation (preferring transcript_full.jsonl over transcript.jsonl)
  // Deduplicate by convId across default + T3 stores, keeping the newest mtimeMs.
  const candidateByConvId = new Map<string, { filePath: string; convId: string; mtimeMs: number }>();
  const addCandidate = (cand: { filePath: string; convId: string; mtimeMs: number }) => {
    const prev = candidateByConvId.get(cand.convId);
    if (!prev || cand.mtimeMs > prev.mtimeMs) {
      candidateByConvId.set(cand.convId, cand);
    }
  };

  for (const rootDir of rootsToScan) {
    const rootSt = await stat(rootDir);
    if (rootSt.isFile()) {
      addCandidate({
        filePath: rootDir,
        convId: path.basename(rootDir, ".jsonl"),
        mtimeMs: rootSt.mtimeMs,
      });
      continue;
    }
    const entries = await readdir(rootDir, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        try {
          const fp = path.join(rootDir, ent.name);
          const fst = await stat(fp);
          addCandidate({ filePath: fp, convId: path.basename(ent.name, ".jsonl"), mtimeMs: fst.mtimeMs });
        } catch {
          // ignore
        }
        continue;
      }
      if (!ent.isDirectory()) continue;
      const logsDir = path.join(rootDir, ent.name, ".system_generated", "logs");
      const fullPath = path.join(logsDir, "transcript_full.jsonl");
      const compactPath = path.join(logsDir, "transcript.jsonl");
      let chosen: string | null = null;
      let mtimeMs = 0;
      for (const p of [fullPath, compactPath]) {
        try {
          const fst = await stat(p);
          if (fst.isFile() && fst.size > 0) {
            chosen = p;
            mtimeMs = fst.mtimeMs;
            break;
          }
        } catch {
          // try fallback
        }
      }
      if (chosen) {
        addCandidate({ filePath: chosen, convId: ent.name, mtimeMs });
      }
    }
  }

  const candidates = [...candidateByConvId.values()];

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.convId.localeCompare(b.convId));

  const bundles: RawTraceBundle[] = [];
  const traces: NormalizedTrace[] = [];
  let skippedInFlight = 0;
  let filesScanned = 0;

  for (const c of candidates) {
    if (bundles.length >= limit) break;
    filesScanned++;
    if (wroteBeforeWindow(c.mtimeMs, sinceMs)) continue;

    let rawText: string;
    try {
      rawText = await readFile(c.filePath, "utf8");
    } catch {
      continue;
    }
    const records = parseJsonlLinesLenient(rawText);
    if (records.length === 0 || !isAntigravityTranscriptRecords(records)) continue;

    const parsed = parseAntigravityTranscriptRecords(records, c.convId);
    if (sessionIdSet && !sessionIdSet.has(parsed.bundle.traceId)) continue;

    const activityMs = parsed.lastEventMs ?? c.mtimeMs;
    if (sinceMs !== undefined && activityMs < sinceMs) continue;
    if (parsed.isInFlight || nowMs - activityMs <= 60_000) {
      skippedInFlight++;
      continue;
    }
    if (matchNeedle) {
      const hay = `${parsed.firstUserText}\n${parsed.matchHint}\n${parsed.bundle.traceId}`.toLowerCase();
      if (!hay.includes(matchNeedle)) continue;
    }

    const normalized = normalizeTraceBundle(parsed.bundle, config);
    if (options.acceptTrace && !options.acceptTrace(normalized)) continue;
    bundles.push(parsed.bundle);
    normalized.sourceFilePath = c.filePath;
    traces.push(normalized);
  }

  return { traces, bundles, skippedInFlight, filesScanned, resolvedRootPath };
}
