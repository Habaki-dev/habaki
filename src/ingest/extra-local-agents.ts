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
// 1. Gemini CLI (`~/.gemini/tmp/*/chats/session-*.json` or `$GEMINI_CLI_HOME`)
// ---------------------------------------------------------------------------

export function isGeminiCliSessionObject(item: unknown): item is Record<string, unknown> {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const o = item as Record<string, unknown>;
  if (!Array.isArray(o["messages"]) || o["messages"].length === 0) return false;
  const hasGeminiMeta =
    typeof o["sessionId"] === "string" ||
    typeof o["projectHash"] === "string" ||
    typeof o["startTime"] === "string";
  if (!hasGeminiMeta) return false;
  return o["messages"].some(
    (m) =>
      m &&
      typeof m === "object" &&
      !Array.isArray(m) &&
      ((m as Record<string, unknown>)["type"] === "gemini" ||
        Array.isArray((m as Record<string, unknown>)["toolCalls"])),
  );
}

function unwrapGeminiToolResult(raw: unknown): unknown {
  if (Array.isArray(raw)) {
    const responses: unknown[] = [];
    for (const part of raw) {
      if (part && typeof part === "object" && !Array.isArray(part)) {
        const p = part as Record<string, unknown>;
        const fr = p["functionResponse"];
        if (fr && typeof fr === "object" && !Array.isArray(fr)) {
          const resp = (fr as Record<string, unknown>)["response"];
          if (resp !== undefined) {
            responses.push(safeJsonParse(resp));
            continue;
          }
        }
      }
      responses.push(safeJsonParse(part));
    }
    return responses.length === 1 ? responses[0] : responses;
  }
  return safeJsonParse(raw);
}

export function parseGeminiCliSession(
  sessionObj: Record<string, unknown>,
  fallbackSessionId: string,
  matchHint = "",
): ParsedSessionBundle {
  const sessionId =
    typeof sessionObj["sessionId"] === "string" && sessionObj["sessionId"].trim()
      ? sessionObj["sessionId"].trim()
      : fallbackSessionId;
  const workspaceRoot =
    typeof sessionObj["cwd"] === "string" && sessionObj["cwd"].trim()
      ? sessionObj["cwd"].trim()
      : typeof sessionObj["projectPath"] === "string" && sessionObj["projectPath"].trim()
        ? sessionObj["projectPath"].trim()
        : null;

  let firstTsMs = parseTimestampMs(sessionObj["startTime"]);
  let lastTsMs = parseTimestampMs(sessionObj["lastUpdated"]);
  const bumpTs = (ms: number | null) => {
    if (ms === null) return;
    if (firstTsMs === null || ms < firstTsMs) firstTsMs = ms;
    if (lastTsMs === null || ms > lastTsMs) lastTsMs = ms;
  };

  let firstUserText = "";
  let finalAssistantText = "";
  const observations: RawObservation[] = [];
  const rootSpanId = `gemini-root-${sessionId}`;
  observations.push({
    id: rootSpanId,
    traceId: sessionId,
    parentObservationId: null,
    isRootObservation: true,
    type: "SPAN",
    name: "gemini_cli.session",
    startTime: null,
    endTime: null,
    metadata: { "habaki.provider": "google" },
  });

  const messages = Array.isArray(sessionObj["messages"]) ? sessionObj["messages"] : [];
  let turnIndex = 0;

  for (let mi = 0; mi < messages.length; mi++) {
    const rawMsg = messages[mi];
    if (!rawMsg || typeof rawMsg !== "object" || Array.isArray(rawMsg)) continue;
    const msg = rawMsg as Record<string, unknown>;
    const msgTs = parseTimestampMs(msg["timestamp"]);
    bumpTs(msgTs);

    const msgType = typeof msg["type"] === "string" ? msg["type"].toLowerCase() : "";
    const contentText = extractTextContent(msg["content"]);

    if (msgType === "user") {
      if (!firstUserText && contentText) firstUserText = contentText;
      continue;
    }

    if (msgType === "gemini" || msgType === "assistant" || msgType === "model") {
      if (contentText) finalAssistantText = contentText;
      const model = typeof msg["model"] === "string" ? msg["model"] : null;
      const tokens =
        msg["tokens"] && typeof msg["tokens"] === "object" && !Array.isArray(msg["tokens"])
          ? (msg["tokens"] as Record<string, unknown>)
          : null;
      const genId = `gemini-gen-${mi}`;
      observations.push({
        id: genId,
        traceId: sessionId,
        parentObservationId: rootSpanId,
        type: "GENERATION",
        name: "gemini_cli.turn",
        startTime: msgTs !== null ? new Date(msgTs).toISOString() : null,
        endTime: msgTs !== null ? new Date(msgTs).toISOString() : null,
        model,
        level: "DEFAULT",
        input: null,
        output: null,
        metadata: {
          "langfuse.observation.type": "GENERATION",
          "habaki.provider": "google",
        },
        usage: tokens
          ? {
              input: typeof tokens["input"] === "number" ? tokens["input"] : undefined,
              output: typeof tokens["output"] === "number" ? tokens["output"] : undefined,
              cachedInput: typeof tokens["cached"] === "number" ? tokens["cached"] : undefined,
            }
          : undefined,
      });

      const toolCalls = Array.isArray(msg["toolCalls"]) ? msg["toolCalls"] : [];
      if (toolCalls.length > 0) {
        const ti = turnIndex++;
        const batchKey = `root:t${ti}`;
        const isParallel = toolCalls.length > 1;

        for (let ci = 0; ci < toolCalls.length; ci++) {
          const rawTc = toolCalls[ci];
          if (!rawTc || typeof rawTc !== "object" || Array.isArray(rawTc)) continue;
          const tc = rawTc as Record<string, unknown>;
          const name = typeof tc["name"] === "string" ? tc["name"].trim() : "";
          if (!name) continue;
          const callId =
            typeof tc["id"] === "string" && tc["id"].trim() ? tc["id"].trim() : `gcall-${mi}-${ci}`;
          const startMs = parseTimestampMs(tc["timestamp"]) ?? msgTs;
          const endMs =
            parseTimestampMs(tc["completedAt"] ?? tc["endTime"]) ??
            (typeof tc["durationMs"] === "number" && startMs !== null
              ? startMs + Math.max(0, tc["durationMs"])
              : null);
          bumpTs(startMs);
          bumpTs(endMs);

          const status = typeof tc["status"] === "string" ? tc["status"].toLowerCase() : "success";
          const isError =
            status === "error" || status === "failed" || status === "cancelled" || status === "canceled";
          const output = unwrapGeminiToolResult(tc["result"] ?? tc["resultDisplay"] ?? null);
          const errorText = isError
            ? typeof tc["error"] === "string"
              ? tc["error"]
              : typeof output === "string"
                ? output
                : JSON.stringify(output)
            : null;

          observations.push({
            id: `tool-${callId}`,
            traceId: sessionId,
            parentObservationId: genId,
            type: "TOOL",
            name,
            startTime: startMs !== null ? new Date(startMs).toISOString() : null,
            endTime: endMs !== null ? new Date(endMs).toISOString() : null,
            level: isError ? "ERROR" : "DEFAULT",
            statusMessage: errorText,
            input: safeJsonParse(tc["args"] ?? tc["arguments"] ?? {}),
            output,
            metadata: {
              "langfuse.observation.type": "TOOL",
              toolCallId: callId,
              turnIndex: ti,
              ...(isParallel ? { parallelGroupId: batchKey } : {}),
            },
          });
        }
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
      tags: ["gemini-cli"],
      timestamp: firstTsMs !== null ? new Date(firstTsMs).toISOString() : null,
      input: parsePromptValue(firstUserText),
      output: finalAssistantText || null,
      workspaceRoot,
      observations,
    },
    firstUserText,
    matchHint,
    lastEventMs: lastTsMs,
  };
}

async function discoverMatchingFiles(
  rootPath: string,
  predicate: (name: string, fullPath: string) => boolean,
): Promise<Array<{ filePath: string; mtimeMs: number }>> {
  const resolved = path.resolve(rootPath);
  const st = await stat(resolved);
  if (st.isFile()) {
    return [{ filePath: resolved, mtimeMs: st.mtimeMs }];
  }
  const out: Array<{ filePath: string; mtimeMs: number }> = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        await walk(full);
      } else if (ent.isFile() && predicate(ent.name, full)) {
        try {
          const fst = await stat(full);
          out.push({ filePath: full, mtimeMs: fst.mtimeMs });
        } catch {
          // skip inaccessible file
        }
      }
    }
  };
  await walk(resolved);
  out.sort((a, b) => b.mtimeMs - a.mtimeMs || a.filePath.localeCompare(b.filePath));
  return out;
}

export async function loadTracesFromGeminiCli(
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

  const baseRoot = options.rootPath?.trim()
    ? path.resolve(expandLeadingTilde(options.rootPath.trim()))
    : env["GEMINI_CLI_HOME"]?.trim()
      ? path.resolve(expandLeadingTilde(env["GEMINI_CLI_HOME"].trim()), "tmp")
      : path.join(os.homedir(), ".gemini", "tmp");

  // If caller pointed at GEMINI_CLI_HOME root containing tmp/, scope into tmp/
  let resolvedRootPath = baseRoot;
  try {
    const st = await stat(baseRoot);
    if (st.isDirectory()) {
      const nestedTmp = path.join(baseRoot, "tmp");
      try {
        if ((await stat(nestedTmp)).isDirectory()) resolvedRootPath = nestedTmp;
      } catch {
        // use baseRoot directly
      }
    }
  } catch {
    // discoverMatchingFiles will raise clear missing-path error
  }

  let files: Array<{ filePath: string; mtimeMs: number }>;
  try {
    files = await discoverMatchingFiles(
      resolvedRootPath,
      (name) => name.endsWith(".json") && (name.startsWith("session-") || Boolean(options.rootPath)),
    );
  } catch (err) {
    throw sessionsUnreadable("Gemini CLI", resolvedRootPath, err);
  }

  const bundles: RawTraceBundle[] = [];
  const traces: NormalizedTrace[] = [];
  let skippedInFlight = 0;
  let filesScanned = 0;

  for (const f of files) {
    if (bundles.length >= limit) break;
    filesScanned++;
    if (wroteBeforeWindow(f.mtimeMs, sinceMs)) continue;
    let parsedJson: unknown;
    try {
      parsedJson = parseJson(await readFile(f.filePath, "utf8"));
    } catch {
      continue;
    }
    if (!isGeminiCliSessionObject(parsedJson)) continue;

    const fallbackId = path.basename(f.filePath, ".json");
    const parsed = parseGeminiCliSession(parsedJson, fallbackId, path.basename(path.dirname(f.filePath)));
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
// 2. OpenCode (`~/.local/share/opencode/storage/` or exported session JSON)
// ---------------------------------------------------------------------------

export function isOpenCodeSessionObject(item: unknown): item is Record<string, unknown> {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const o = item as Record<string, unknown>;
  const info =
    o["info"] && typeof o["info"] === "object" && !Array.isArray(o["info"])
      ? (o["info"] as Record<string, unknown>)
      : o;
  const msgs = o["messages"];
  if (!Array.isArray(msgs) || msgs.length === 0) return false;
  const hasId = typeof info["id"] === "string" && (info["id"].startsWith("ses_") || typeof info["directory"] === "string");
  if (!hasId) return false;
  return msgs.some(
    (m) =>
      m &&
      typeof m === "object" &&
      !Array.isArray(m) &&
      Array.isArray((m as Record<string, unknown>)["parts"]),
  );
}

export function parseOpenCodeSession(
  sessionInfo: Record<string, unknown>,
  messages: Array<{ info: Record<string, unknown>; parts: Array<Record<string, unknown>> }>,
  fallbackSessionId: string,
  matchHint = "",
): ParsedSessionBundle {
  const sessionId =
    typeof sessionInfo["id"] === "string" && sessionInfo["id"].trim()
      ? sessionInfo["id"].trim()
      : fallbackSessionId;
  const workspaceRoot =
    typeof sessionInfo["directory"] === "string" && sessionInfo["directory"].trim()
      ? sessionInfo["directory"].trim()
      : null;

  const timeObj =
    sessionInfo["time"] && typeof sessionInfo["time"] === "object" && !Array.isArray(sessionInfo["time"])
      ? (sessionInfo["time"] as Record<string, unknown>)
      : null;
  let firstTsMs = parseTimestampMs(timeObj?.["created"] ?? sessionInfo["createdAt"]);
  let lastTsMs = parseTimestampMs(timeObj?.["updated"] ?? sessionInfo["updatedAt"]);
  const bumpTs = (ms: number | null) => {
    if (ms === null) return;
    if (firstTsMs === null || ms < firstTsMs) firstTsMs = ms;
    if (lastTsMs === null || ms > lastTsMs) lastTsMs = ms;
  };

  let firstUserText = "";
  let finalAssistantText = "";
  const observations: RawObservation[] = [];
  const rootSpanId = `opencode-root-${sessionId}`;
  observations.push({
    id: rootSpanId,
    traceId: sessionId,
    parentObservationId: null,
    isRootObservation: true,
    type: "SPAN",
    name: "opencode.session",
    startTime: null,
    endTime: null,
    metadata: { "habaki.provider": "opencode" },
  });

  const sortedMessages = [...messages].sort((a, b) => {
    const ta = parseTimestampMs(
      (a.info["time"] as Record<string, unknown> | undefined)?.["created"] ?? a.info["createdAt"],
    ) ?? 0;
    const tb = parseTimestampMs(
      (b.info["time"] as Record<string, unknown> | undefined)?.["created"] ?? b.info["createdAt"],
    ) ?? 0;
    return ta - tb;
  });

  let turnIndex = 0;

  for (let mi = 0; mi < sortedMessages.length; mi++) {
    const { info, parts } = sortedMessages[mi]!;
    const mTime =
      info["time"] && typeof info["time"] === "object" && !Array.isArray(info["time"])
        ? (info["time"] as Record<string, unknown>)
        : null;
    const msgStart = parseTimestampMs(mTime?.["created"] ?? info["createdAt"]);
    const msgEnd = parseTimestampMs(mTime?.["completed"] ?? info["completedAt"]) ?? msgStart;
    bumpTs(msgStart);
    bumpTs(msgEnd);

    const role = typeof info["role"] === "string" ? info["role"].toLowerCase() : "";
    const textParts = parts
      .filter((p) => p["type"] === "text" && typeof p["text"] === "string")
      .map((p) => String(p["text"]).trim())
      .filter(Boolean);
    const joinedText = textParts.join("\n").trim();

    if (role === "user") {
      if (!firstUserText && joinedText) firstUserText = joinedText;
      continue;
    }

    if (role === "assistant") {
      if (joinedText) finalAssistantText = joinedText;
      const model =
        typeof info["modelID"] === "string"
          ? info["modelID"]
          : typeof info["model"] === "string"
            ? info["model"]
            : null;
      const providerID = typeof info["providerID"] === "string" ? info["providerID"] : "opencode";
      const tokens =
        info["tokens"] && typeof info["tokens"] === "object" && !Array.isArray(info["tokens"])
          ? (info["tokens"] as Record<string, unknown>)
          : null;
      const cache =
        tokens?.["cache"] && typeof tokens["cache"] === "object" && !Array.isArray(tokens["cache"])
          ? (tokens["cache"] as Record<string, unknown>)
          : null;

      const genId = `opencode-gen-${mi}`;
      observations.push({
        id: genId,
        traceId: sessionId,
        parentObservationId: rootSpanId,
        type: "GENERATION",
        name: "opencode.turn",
        startTime: msgStart !== null ? new Date(msgStart).toISOString() : null,
        endTime: msgEnd !== null ? new Date(msgEnd).toISOString() : null,
        model,
        level: "DEFAULT",
        input: null,
        output: null,
        metadata: {
          "langfuse.observation.type": "GENERATION",
          "habaki.provider": providerID,
        },
        usage: tokens
          ? {
              input: typeof tokens["input"] === "number" ? tokens["input"] : undefined,
              output: typeof tokens["output"] === "number" ? tokens["output"] : undefined,
              cachedInput: typeof cache?.["read"] === "number" ? cache["read"] : undefined,
              cacheCreationInput: typeof cache?.["write"] === "number" ? cache["write"] : undefined,
            }
          : undefined,
      });

      const toolParts = parts.filter((p) => p["type"] === "tool" && typeof p["tool"] === "string");
      if (toolParts.length > 0) {
        const ti = turnIndex++;
        const batchKey = `root:t${ti}`;
        const isParallel = toolParts.length > 1;

        for (let pi = 0; pi < toolParts.length; pi++) {
          const tp = toolParts[pi]!;
          const toolName = String(tp["tool"]).trim();
          const callId =
            typeof tp["callID"] === "string" && tp["callID"].trim()
              ? tp["callID"].trim()
              : typeof tp["id"] === "string" && tp["id"].trim()
                ? tp["id"].trim()
                : `oc-${mi}-${pi}`;
          const state =
            tp["state"] && typeof tp["state"] === "object" && !Array.isArray(tp["state"])
              ? (tp["state"] as Record<string, unknown>)
              : {};
          const stTime =
            state["time"] && typeof state["time"] === "object" && !Array.isArray(state["time"])
              ? (state["time"] as Record<string, unknown>)
              : null;
          const startMs = parseTimestampMs(stTime?.["start"]) ?? msgStart;
          const endMs = parseTimestampMs(stTime?.["end"]) ?? msgEnd;
          bumpTs(startMs);
          bumpTs(endMs);

          const status = typeof state["status"] === "string" ? state["status"].toLowerCase() : "completed";
          const isError = status === "error" || status === "failed";
          const output = safeJsonParse(state["output"] ?? null);
          const errorText = isError
            ? typeof state["error"] === "string"
              ? state["error"]
              : typeof output === "string"
                ? output
                : JSON.stringify(output)
            : null;

          observations.push({
            id: `tool-${callId}`,
            traceId: sessionId,
            parentObservationId: genId,
            type: "TOOL",
            name: toolName,
            startTime: startMs !== null ? new Date(startMs).toISOString() : null,
            endTime: endMs !== null ? new Date(endMs).toISOString() : null,
            level: isError ? "ERROR" : "DEFAULT",
            statusMessage: errorText,
            input: safeJsonParse(state["input"] ?? {}),
            output,
            metadata: {
              "langfuse.observation.type": "TOOL",
              toolCallId: callId,
              turnIndex: ti,
              ...(isParallel ? { parallelGroupId: batchKey } : {}),
            },
          });
        }
      }
    }
  }

  observations[0]!.startTime = firstTsMs !== null ? new Date(firstTsMs).toISOString() : null;
  observations[0]!.endTime = lastTsMs !== null ? new Date(lastTsMs).toISOString() : null;

  const title = typeof sessionInfo["title"] === "string" ? sessionInfo["title"] : "";
  return {
    bundle: {
      traceId: sessionId,
      sessionId,
      name: null,
      tags: ["opencode"],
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

export function parseOpenCodeExportObject(
  obj: Record<string, unknown>,
  fallbackSessionId: string,
  matchHint = "",
): ParsedSessionBundle {
  const info =
    obj["info"] && typeof obj["info"] === "object" && !Array.isArray(obj["info"])
      ? (obj["info"] as Record<string, unknown>)
      : obj;
  const rawMsgs = Array.isArray(obj["messages"]) ? obj["messages"] : [];
  const messages: Array<{ info: Record<string, unknown>; parts: Array<Record<string, unknown>> }> = [];
  for (const rm of rawMsgs) {
    if (!rm || typeof rm !== "object" || Array.isArray(rm)) continue;
    const m = rm as Record<string, unknown>;
    const mInfo =
      m["info"] && typeof m["info"] === "object" && !Array.isArray(m["info"])
        ? (m["info"] as Record<string, unknown>)
        : m;
    const parts = Array.isArray(m["parts"])
      ? (m["parts"].filter((p) => p && typeof p === "object" && !Array.isArray(p)) as Array<Record<string, unknown>>)
      : [];
    messages.push({ info: mInfo, parts });
  }
  return parseOpenCodeSession(info, messages, fallbackSessionId, matchHint);
}

async function readJsonDir(dirPath: string): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  try {
    const entries = await readdir(dirPath, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
      try {
        const parsed = parseJson(await readFile(path.join(dirPath, ent.name), "utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          out.push(parsed as Record<string, unknown>);
        }
      } catch {
        // skip unreadable JSON file
      }
    }
  } catch {
    // directory may not exist for empty session/message
  }
  return out;
}

/** Latest modified time of the `.json` files in a folder, or 0 when there are none. */
async function newestJsonMtimeMs(dirPath: string): Promise<number> {
  let newest = 0;
  try {
    for (const name of await readdir(dirPath)) {
      if (name.endsWith(".json")) newest = Math.max(newest, (await stat(path.join(dirPath, name))).mtimeMs);
    }
  } catch {
    // directory may not exist for an empty session
  }
  return newest;
}

function latest(...times: Array<number | null>): number | null {
  const known = times.filter((ms) => ms !== null);
  return known.length > 0 ? Math.max(...known) : null;
}

/**
 * Node warns that its SQLite module is experimental the first time it loads. That says nothing about the
 * user's sessions, so it is dropped. Loading is synchronous, so no other warning can arrive meanwhile.
 */
function loadSqlite(): typeof import("node:sqlite") {
  const emitWarning = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    if (!/SQLite is an experimental feature/i.test(String(warning))) Reflect.apply(emitWarning, process, [warning, ...rest]);
  }) as typeof process.emitWarning;
  try {
    const sqlite = process.getBuiltinModule("node:sqlite");
    if (!sqlite) throw new Error("This Node.js version can't read SQLite databases. Update to Node.js 22.13 or newer.");
    return sqlite;
  } finally {
    process.emitWarning = emitWarning;
  }
}

/** Yields sessions one at a time, newest first, so the caller can stop without parsing the rest. */
async function* readOpenCodeSqlite(
  dbPath: string,
  sinceMs: number | undefined,
): AsyncGenerator<ParsedSessionBundle> {
  const { DatabaseSync } = loadSqlite();
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((r) => String((r as Record<string, unknown>)["name"] ?? ""));
    if (!tables.includes("session_v2") || !tables.includes("session_message")) {
      return;
    }

    const sessions = db
      .prepare(
        "SELECT id, directory, title, model, tokens_input, tokens_output, tokens_cache_read, tokens_cache_write, time_created, time_updated FROM session_v2 ORDER BY time_updated DESC",
      )
      .all() as Array<Record<string, unknown>>;

    const msgStmt = db.prepare(
      "SELECT id, type, seq, time_created, time_updated, data FROM session_message WHERE session_id = ? ORDER BY seq ASC, time_created ASC",
    );
    const hasParts = tables.includes("session_part");
    const partStmt = hasParts
      ? db.prepare(
          "SELECT message_id, ordinal, type, call_id, time_created, time_updated, data FROM session_part WHERE session_id = ? ORDER BY ordinal ASC",
        )
      : null;

    const lastMessageMs = new Map<string, number | null>();
    if (sinceMs !== undefined) {
      const rows = db
        .prepare("SELECT session_id, MAX(time_created) AS created, MAX(time_updated) AS updated FROM session_message GROUP BY session_id")
        .all() as Array<Record<string, unknown>>;
      for (const r of rows) {
        lastMessageMs.set(String(r["session_id"]), latest(parseTimestampMs(r["created"]), parseTimestampMs(r["updated"])));
      }
    }

    for (const s of sessions) {
      const sesId = typeof s["id"] === "string" ? s["id"].trim() : "";
      if (!sesId) continue;
      const lastMs = latest(
        parseTimestampMs(s["time_created"]),
        parseTimestampMs(s["time_updated"]),
        lastMessageMs.get(sesId) ?? null,
      );
      if (lastMs !== null && wroteBeforeWindow(lastMs, sinceMs)) continue;

      const parsedModelObj = safeJsonParse(s["model"]);
      const sesModelObj =
        parsedModelObj && typeof parsedModelObj === "object" && !Array.isArray(parsedModelObj)
          ? (parsedModelObj as Record<string, unknown>)
          : null;
      const sesModelId =
        typeof sesModelObj?.["id"] === "string"
          ? sesModelObj["id"]
          : typeof s["model"] === "string" && !s["model"].startsWith("{")
            ? s["model"]
            : null;
      const sesProviderId =
        typeof sesModelObj?.["providerID"] === "string" ? sesModelObj["providerID"] : "opencode";

      const partRows = partStmt ? (partStmt.all(sesId) as Array<Record<string, unknown>>) : [];
      const partsByMsg = new Map<string, Array<Record<string, unknown>>>();
      for (const pr of partRows) {
        const mid = typeof pr["message_id"] === "string" ? pr["message_id"] : "";
        if (!mid) continue;
        const pData = safeJsonParse(pr["data"]);
        if (!pData || typeof pData !== "object" || Array.isArray(pData)) continue;
        const pRec = { ...(pData as Record<string, unknown>) };
        if (typeof pr["type"] === "string" && !pRec["type"]) pRec["type"] = pr["type"];
        if (typeof pr["call_id"] === "string" && !pRec["callID"]) pRec["callID"] = pr["call_id"];
        const arr = partsByMsg.get(mid) ?? [];
        arr.push(pRec);
        partsByMsg.set(mid, arr);
      }

      const msgRows = msgStmt.all(sesId) as Array<Record<string, unknown>>;
      const messages: Array<{ info: Record<string, unknown>; parts: Array<Record<string, unknown>> }> = [];
      let sawAssistantTokens = false;

      for (const mr of msgRows) {
        const mType = typeof mr["type"] === "string" ? mr["type"].toLowerCase() : "";
        if (mType !== "user" && mType !== "assistant") continue;
        const mData = safeJsonParse(mr["data"]);
        const d =
          mData && typeof mData === "object" && !Array.isArray(mData)
            ? (mData as Record<string, unknown>)
            : {};
        const mid = typeof mr["id"] === "string" ? mr["id"] : "";
        const mParts = partsByMsg.get(mid) ? [...partsByMsg.get(mid)!] : [];

        if (mType === "user" && typeof d["text"] === "string" && d["text"].trim() && mParts.length === 0) {
          mParts.push({ type: "text", text: d["text"] });
        }
        if (mType === "assistant" && typeof d["content"] === "string" && d["content"].trim() && mParts.length === 0) {
          mParts.push({ type: "text", text: d["content"] });
        }

        const mModelObj =
          d["model"] && typeof d["model"] === "object" && !Array.isArray(d["model"])
            ? (d["model"] as Record<string, unknown>)
            : null;
        const mModelId =
          typeof mModelObj?.["id"] === "string"
            ? mModelObj["id"]
            : typeof d["modelID"] === "string"
              ? d["modelID"]
              : sesModelId;
        const mProviderId =
          typeof mModelObj?.["providerID"] === "string"
            ? mModelObj["providerID"]
            : typeof d["providerID"] === "string"
              ? d["providerID"]
              : sesProviderId;

        if (mType === "assistant" && d["tokens"] && typeof d["tokens"] === "object") {
          sawAssistantTokens = true;
        }

        messages.push({
          info: {
            id: mid,
            role: mType,
            modelID: mModelId ?? undefined,
            providerID: mProviderId,
            time: {
              created: mr["time_created"],
              completed: mr["time_updated"],
            },
            ...(d["tokens"] && typeof d["tokens"] === "object" ? { tokens: d["tokens"] } : {}),
          },
          parts: mParts,
        });
      }

      // Attach session-level token totals to first assistant message (or synthetic turn) if message tokens absent
      const sesIn = typeof s["tokens_input"] === "number" ? s["tokens_input"] : 0;
      const sesOut = typeof s["tokens_output"] === "number" ? s["tokens_output"] : 0;
      const sesCacheRead = typeof s["tokens_cache_read"] === "number" ? s["tokens_cache_read"] : 0;
      const sesCacheWrite = typeof s["tokens_cache_write"] === "number" ? s["tokens_cache_write"] : 0;
      if (!sawAssistantTokens && (sesIn > 0 || sesOut > 0 || sesCacheRead > 0 || sesCacheWrite > 0)) {
        const firstAsst = messages.find((m) => m.info["role"] === "assistant");
        const tokObj = {
          input: sesIn,
          output: sesOut,
          cache: { read: sesCacheRead, write: sesCacheWrite },
        };
        if (firstAsst) {
          firstAsst.info["tokens"] = tokObj;
        } else {
          messages.push({
            info: {
              id: `${sesId}-summary`,
              role: "assistant",
              modelID: sesModelId ?? undefined,
              providerID: sesProviderId,
              time: { created: s["time_created"], completed: s["time_updated"] },
              tokens: tokObj,
            },
            parts: [],
          });
        }
      }

      if (messages.length === 0) continue;
      const sessionInfo: Record<string, unknown> = {
        id: sesId,
        directory: s["directory"],
        title: s["title"],
        time: { created: s["time_created"], updated: s["time_updated"] },
      };
      yield parseOpenCodeSession(sessionInfo, messages, sesId, "opencode-sqlite");
    }
  } finally {
    db.close();
  }
}

export async function loadTracesFromOpenCode(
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

  const xdgData = env["XDG_DATA_HOME"]?.trim()
    ? path.resolve(expandLeadingTilde(env["XDG_DATA_HOME"].trim()))
    : path.join(os.homedir(), ".local", "share");
  const defaultBaseDir = path.join(xdgData, "opencode");

  let resolvedRootPath: string;
  if (options.rootPath?.trim()) {
    resolvedRootPath = path.resolve(expandLeadingTilde(options.rootPath.trim()));
  } else {
    const legacyStorage = path.join(defaultBaseDir, "storage");
    const sqliteDb = path.join(defaultBaseDir, "opencode.db");
    let chosen = legacyStorage;
    try {
      if ((await stat(legacyStorage)).isDirectory()) {
        chosen = legacyStorage;
      }
    } catch {
      try {
        if ((await stat(sqliteDb)).isFile()) {
          chosen = sqliteDb;
        }
      } catch {
        chosen = defaultBaseDir;
      }
    }
    resolvedRootPath = chosen;
  }

  // If caller pointed at opencode root containing storage/ or opencode.db, pick the available store
  let rootSt;
  try {
    rootSt = await stat(resolvedRootPath);
  } catch (err) {
    throw sessionsUnreadable("OpenCode", resolvedRootPath, err);
  }
  if (rootSt.isDirectory()) {
    const nestedStorage = path.join(resolvedRootPath, "storage");
    const nestedDb = path.join(resolvedRootPath, "opencode.db");
    try {
      if ((await stat(nestedStorage)).isDirectory()) {
        resolvedRootPath = nestedStorage;
        rootSt = await stat(resolvedRootPath);
      }
    } catch {
      try {
        if ((await stat(nestedDb)).isFile()) {
          resolvedRootPath = nestedDb;
          rootSt = await stat(resolvedRootPath);
        }
      } catch {
        // use resolvedRootPath directly
      }
    }
  }

  const bundles: RawTraceBundle[] = [];
  const traces: NormalizedTrace[] = [];
  let skippedInFlight = 0;
  let filesScanned = 0;

  // Mode C: Modern OpenCode SQLite (`opencode.db` with `session_v2`, `session_message`, `session_part`)
  if (rootSt.isFile() && /\.(?:db|sqlite|sqlite3)$/i.test(resolvedRootPath)) {
    filesScanned = 1;
    for await (const parsed of readOpenCodeSqlite(resolvedRootPath, sinceMs)) {
      if (bundles.length >= limit) break;
      if (sessionIdSet && !sessionIdSet.has(parsed.bundle.traceId)) continue;
      const activityMs = parsed.lastEventMs ?? rootSt.mtimeMs;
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
      normalized.sourceFilePath = resolvedRootPath;
      traces.push(normalized);
      if (bundles.length >= limit) break; // before another session is read
    }
    return { traces, bundles, skippedInFlight, filesScanned, resolvedRootPath };
  }

  // Mode A: OpenCode native storage tree (`session/<proj>/<ses>.json`, `message/<ses>/*.json`, `part/<msg>/*.json`)
  const sessionDir = path.join(resolvedRootPath, "session");
  let isStorageTree = false;
  try {
    isStorageTree = (await stat(sessionDir)).isDirectory();
  } catch {
    isStorageTree = false;
  }

  if (isStorageTree) {
    const sessionFiles = await discoverMatchingFiles(sessionDir, (name) => name.endsWith(".json"));
    for (const sf of sessionFiles) {
      if (bundles.length >= limit) break;
      filesScanned++;
      let sessionInfo: Record<string, unknown>;
      try {
        const raw = parseJson(await readFile(sf.filePath, "utf8"));
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
        sessionInfo = raw as Record<string, unknown>;
      } catch {
        continue;
      }
      const sesId =
        typeof sessionInfo["id"] === "string" && sessionInfo["id"].trim()
          ? sessionInfo["id"].trim()
          : path.basename(sf.filePath, ".json");
      if (sessionIdSet && !sessionIdSet.has(sesId)) continue;

      const msgDir = path.join(resolvedRootPath, "message", sesId);
      if (
        wroteBeforeWindow(sf.mtimeMs, sinceMs) &&
        wroteBeforeWindow(await newestJsonMtimeMs(msgDir), sinceMs)
      ) continue;
      const msgInfos = await readJsonDir(msgDir);
      const messages: Array<{ info: Record<string, unknown>; parts: Array<Record<string, unknown>> }> = [];
      for (const mInfo of msgInfos) {
        const msgId = typeof mInfo["id"] === "string" ? mInfo["id"].trim() : "";
        const parts = msgId ? await readJsonDir(path.join(resolvedRootPath, "part", msgId)) : [];
        messages.push({ info: mInfo, parts });
      }
      if (messages.length === 0) continue;

      const parsed = parseOpenCodeSession(sessionInfo, messages, sesId, path.basename(path.dirname(sf.filePath)));
      const activityMs = parsed.lastEventMs ?? sf.mtimeMs;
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
      normalized.sourceFilePath = sf.filePath;
      traces.push(normalized);
    }
    return { traces, bundles, skippedInFlight, filesScanned, resolvedRootPath };
  }

  // Mode B: Standalone exported OpenCode session JSON file(s)
  const exportFiles = await discoverMatchingFiles(resolvedRootPath, (name) => name.endsWith(".json"));
  for (const ef of exportFiles) {
    if (bundles.length >= limit) break;
    filesScanned++;
    if (wroteBeforeWindow(ef.mtimeMs, sinceMs)) continue;
    let parsedJson: unknown;
    try {
      parsedJson = parseJson(await readFile(ef.filePath, "utf8"));
    } catch {
      continue;
    }
    if (!isOpenCodeSessionObject(parsedJson)) continue;
    const parsed = parseOpenCodeExportObject(parsedJson, path.basename(ef.filePath, ".json"));
    if (sessionIdSet && !sessionIdSet.has(parsed.bundle.traceId)) continue;
    const activityMs = parsed.lastEventMs ?? ef.mtimeMs;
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
    normalized.sourceFilePath = ef.filePath;
    traces.push(normalized);
  }

  return { traces, bundles, skippedInFlight, filesScanned, resolvedRootPath };
}

// ---------------------------------------------------------------------------
// 3. Cursor Agent / Composer (`state.vscdb` SQLite read-only OR exported JSON)
// ---------------------------------------------------------------------------

export function isCursorComposerObject(item: unknown): item is Record<string, unknown> {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const o = item as Record<string, unknown>;
  const hasComposerId = typeof o["composerId"] === "string" || typeof o["conversationId"] === "string";
  const conv = o["conversation"] ?? o["bubbles"] ?? o["fullConversationHeadersOnly"];
  return hasComposerId && Array.isArray(conv);
}

/** The chat's messages in order. Newer versions keep only their IDs here and store the rest separately. */
function cursorMessageList(composer: Record<string, unknown>): unknown[] {
  for (const key of ["conversation", "bubbles", "fullConversationHeadersOnly"]) {
    const list = composer[key];
    if (Array.isArray(list)) return list;
  }
  return [];
}

export function parseCursorComposerSession(
  composer: Record<string, unknown>,
  fallbackSessionId: string,
  matchHint = "",
  bubbleLookup?: Map<string, Record<string, unknown>>,
): ParsedSessionBundle {
  const sessionId =
    typeof composer["composerId"] === "string" && composer["composerId"].trim()
      ? composer["composerId"].trim()
      : typeof composer["conversationId"] === "string" && composer["conversationId"].trim()
        ? composer["conversationId"].trim()
        : fallbackSessionId;

  const workspaceRoot =
    typeof composer["workspaceRoot"] === "string" && composer["workspaceRoot"].trim()
      ? composer["workspaceRoot"].trim()
      : typeof composer["cwd"] === "string" && composer["cwd"].trim()
        ? composer["cwd"].trim()
        : null;

  let firstTsMs = parseTimestampMs(composer["createdAt"]);
  let lastTsMs = parseTimestampMs(composer["lastUpdatedAt"] ?? composer["updatedAt"]);
  const bumpTs = (ms: number | null) => {
    if (ms === null) return;
    if (firstTsMs === null || ms < firstTsMs) firstTsMs = ms;
    if (lastTsMs === null || ms > lastTsMs) lastTsMs = ms;
  };

  let firstUserText = "";
  let finalAssistantText = "";
  const observations: RawObservation[] = [];
  const rootSpanId = `cursor-root-${sessionId}`;
  observations.push({
    id: rootSpanId,
    traceId: sessionId,
    parentObservationId: null,
    isRootObservation: true,
    type: "SPAN",
    name: "cursor.composer",
    startTime: null,
    endTime: null,
    metadata: { "habaki.provider": "cursor" },
  });

  // Resolve bubbles from inline `conversation` / `bubbles` OR `fullConversationHeadersOnly` + `bubbleLookup`
  const rawList = cursorMessageList(composer);

  let turnIndex = 0;
  let activeGenId: string | null = null;
  let activeTurnTools: Array<{ obs: RawObservation }> = [];
  let activeBatchKey = "";

  const flushTurnTools = () => {
    if (activeTurnTools.length > 1) {
      for (const t of activeTurnTools) {
        t.obs.metadata = { ...(t.obs.metadata ?? {}), parallelGroupId: activeBatchKey };
      }
    }
    activeTurnTools = [];
  };

  for (let bi = 0; bi < rawList.length; bi++) {
    const rawItem = rawList[bi];
    if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) continue;
    let b = rawItem as Record<string, unknown>;
    if (bubbleLookup && typeof b["bubbleId"] === "string") {
      const hydrated = bubbleLookup.get(b["bubbleId"]);
      if (hydrated) b = { ...b, ...hydrated };
    }

    const tsMs = parseTimestampMs(b["createdAt"] ?? b["timestamp"]);
    bumpTs(tsMs);

    // Cursor bubble types: 1 = user, 2 = assistant/AI (or string "user" / "assistant")
    const bType = b["type"];
    const isUser = bType === 1 || bType === "user";
    const isAssistant = bType === 2 || bType === "assistant" || bType === "ai";
    const text = typeof b["text"] === "string" ? b["text"].trim() : extractTextContent(b["content"]);

    if (isUser) {
      flushTurnTools();
      activeGenId = null;
      if (!firstUserText && text) firstUserText = text;
      continue;
    }

    if (isAssistant) {
      if (text) finalAssistantText = text;
      const model =
        typeof b["modelType"] === "string"
          ? b["modelType"]
          : typeof b["model"] === "string"
            ? b["model"]
            : null;
      const tfd =
        b["toolFormerData"] && typeof b["toolFormerData"] === "object" && !Array.isArray(b["toolFormerData"])
          ? (b["toolFormerData"] as Record<string, unknown>)
          : null;

      if (!activeGenId || (!tfd && text)) {
        flushTurnTools();
        const ti = turnIndex++;
        activeGenId = `cursor-gen-${bi}`;
        activeBatchKey = `root:t${ti}`;
        const tok =
          b["tokenCount"] && typeof b["tokenCount"] === "object" && !Array.isArray(b["tokenCount"])
            ? (b["tokenCount"] as Record<string, unknown>)
            : null;
        observations.push({
          id: activeGenId,
          traceId: sessionId,
          parentObservationId: rootSpanId,
          type: "GENERATION",
          name: "cursor.turn",
          startTime: tsMs !== null ? new Date(tsMs).toISOString() : null,
          endTime: tsMs !== null ? new Date(tsMs).toISOString() : null,
          model,
          level: "DEFAULT",
          input: null,
          output: null,
          metadata: {
            "langfuse.observation.type": "GENERATION",
            "habaki.provider": "cursor",
          },
          usage: tok
            ? {
                input: typeof tok["inputTokens"] === "number" ? tok["inputTokens"] : undefined,
                output: typeof tok["outputTokens"] === "number" ? tok["outputTokens"] : undefined,
              }
            : undefined,
        });
      }

      if (tfd && typeof tfd["name"] === "string" && tfd["name"].trim()) {
        const toolName = tfd["name"].trim();
        const callId =
          typeof tfd["toolCallId"] === "string" && tfd["toolCallId"].trim()
            ? tfd["toolCallId"].trim()
            : `cursor-tc-${bi}`;
        const rawArgs = tfd["params"] ?? tfd["rawArgs"] ?? tfd["args"] ?? {};
        const parsedInput = safeJsonParse(rawArgs);
        const parsedOutput = safeJsonParse(tfd["result"] ?? null);
        const status = typeof tfd["status"] === "string" ? tfd["status"].toLowerCase() : "completed";
        const isError = status === "error" || status === "failed" || status === "cancelled" || status === "rejected";
        const startMs = parseTimestampMs(tfd["startedAt"]) ?? tsMs;
        const endMs =
          parseTimestampMs(tfd["completedAt"] ?? tfd["endedAt"]) ??
          (typeof tfd["durationMs"] === "number" && startMs !== null
            ? startMs + Math.max(0, tfd["durationMs"])
            : null);
        bumpTs(startMs);
        bumpTs(endMs);

        const obs: RawObservation = {
          id: `tool-${callId}`,
          traceId: sessionId,
          parentObservationId: activeGenId,
          type: "TOOL",
          name: toolName,
          startTime: startMs !== null ? new Date(startMs).toISOString() : null,
          endTime: endMs !== null ? new Date(endMs).toISOString() : null,
          level: isError ? "ERROR" : "DEFAULT",
          statusMessage: isError
            ? typeof tfd["error"] === "string"
              ? tfd["error"]
              : typeof parsedOutput === "string"
                ? parsedOutput
                : JSON.stringify(parsedOutput)
            : null,
          input: parsedInput,
          output: parsedOutput,
          metadata: {
            "langfuse.observation.type": "TOOL",
            toolCallId: callId,
            turnIndex: Math.max(0, turnIndex - 1),
          },
        };
        observations.push(obs);
        activeTurnTools.push({ obs });
      }
    }
  }
  flushTurnTools();

  observations[0]!.startTime = firstTsMs !== null ? new Date(firstTsMs).toISOString() : null;
  observations[0]!.endTime = lastTsMs !== null ? new Date(lastTsMs).toISOString() : null;

  const title = typeof composer["name"] === "string" ? composer["name"] : "";
  return {
    bundle: {
      traceId: sessionId,
      sessionId,
      name: null,
      tags: ["cursor"],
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

/** Yields chats one at a time, newest first, so the caller can stop without reading the rest. */
async function* readCursorStateVscdb(
  dbPath: string,
  sinceMs: number | undefined,
): AsyncGenerator<ParsedSessionBundle> {
  const { DatabaseSync } = loadSqlite();
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((r) => String((r as Record<string, unknown>)["name"] ?? ""));
    const tableName = tables.includes("cursorDiskKV")
      ? "cursorDiskKV"
      : tables.includes("ItemTable")
        ? "ItemTable"
        : null;
    if (!tableName) return;

    const parseValue = (value: unknown): Record<string, unknown> | null => {
      if (value === null || value === undefined) return null;
      const parsed = safeJsonParse(typeof value === "string" ? value : Buffer.from(value as Uint8Array).toString("utf8"));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    };
    // A range on `key` uses the table's own index. LIKE would walk the whole database, which can be gigabytes.
    const rowsWithPrefix = db.prepare(`SELECT key, value FROM ${tableName} WHERE key >= ? AND key < ?`);
    const readPrefix = (prefix: string) =>
      rowsWithPrefix.iterate(prefix, `${prefix.slice(0, -1)};`) as Iterable<{ key: string; value: unknown }>;
    const rowWithKey = db.prepare(`SELECT value FROM ${tableName} WHERE key = ?`);
    const readKey = (key: string) => parseValue((rowWithKey.get(key) as { value: unknown } | undefined)?.value);

    // The messages can add up to gigabytes, so note only when each chat was last active, then read
    // one chat at a time. `lastUpdatedAt` can be missing or lag behind the messages, so the date of
    // the last dated message counts too.
    const chats: Array<{ id: string; lastMs: number | null }> = [];
    for (const row of readPrefix("composerData:")) {
      const composer = parseValue(row.value);
      if (!composer) continue;
      const id = row.key.slice("composerData:".length);
      const messages = cursorMessageList(composer);
      let messageMs: number | null = null;
      for (let i = messages.length - 1; i >= 0 && messageMs === null; i--) {
        const message = messages[i] as Record<string, unknown> | null | undefined;
        const bubbleId = message?.["bubbleId"];
        const stored = typeof bubbleId === "string" ? readKey(`bubbleId:${id}:${bubbleId}`) : null;
        const full = { ...message, ...stored };
        messageMs = parseTimestampMs(full["createdAt"] ?? full["timestamp"]);
      }
      const lastMs = latest(
        parseTimestampMs(composer["createdAt"]),
        parseTimestampMs(composer["lastUpdatedAt"] ?? composer["updatedAt"]),
        messageMs,
      );
      if (lastMs !== null && wroteBeforeWindow(lastMs, sinceMs)) continue;
      chats.push({ id, lastMs });
    }
    chats.sort((a, b) => (b.lastMs ?? 0) - (a.lastMs ?? 0));

    for (const { id } of chats) {
      const composer = readKey(`composerData:${id}`);
      if (!composer) continue;
      // key format: bubbleId:<composerId>:<bubbleId>
      const prefix = `bubbleId:${id}:`;
      const bubbles = new Map<string, Record<string, unknown>>();
      for (const row of readPrefix(prefix)) {
        const bubble = parseValue(row.value);
        if (bubble) bubbles.set(row.key.slice(prefix.length), bubble);
      }
      yield parseCursorComposerSession(composer, id, path.basename(path.dirname(dbPath)), bubbles);
    }
  } catch {
    // Not a readable Cursor database, or it changed underneath us: keep what was read so far
  } finally {
    db.close();
  }
}

export async function loadTracesFromCursor(
  options: LocalAgentLoadOptions,
  config: HabakiConfig,
): Promise<LocalAgentLoadResult> {
  const nowMs = options.nowMs ?? Date.now();
  const limit = options.limit ?? 50;
  const sinceMs = parseSinceToMs(options.since, nowMs);
  const matchNeedle = options.match?.trim().toLowerCase();
  const sessionIdSet =
    options.sessionIds && options.sessionIds.length > 0 ? new Set(options.sessionIds) : undefined;

  const cursorDir = (options.env ?? process.env).CURSOR_DATA_DIR?.trim();
  const defaultGlobalDb = cursorDir
    ? path.resolve(expandLeadingTilde(cursorDir))
    : process.platform === "darwin"
      ? path.join(os.homedir(), "Library", "Application Support", "Cursor", "User", "globalStorage", "state.vscdb")
      : path.join(os.homedir(), ".config", "Cursor", "User", "globalStorage", "state.vscdb");

  const resolvedRootPath = options.rootPath?.trim()
    ? path.resolve(expandLeadingTilde(options.rootPath.trim()))
    : defaultGlobalDb;

  let candidates: Array<{ filePath: string; mtimeMs: number }>;
  try {
    candidates = await discoverMatchingFiles(
      resolvedRootPath,
      (name) => name === "state.vscdb" || name.endsWith(".vscdb") || name.endsWith(".json"),
    );
  } catch (err) {
    throw sessionsUnreadable("Cursor", resolvedRootPath, err);
  }

  const bundles: RawTraceBundle[] = [];
  const traces: NormalizedTrace[] = [];
  let skippedInFlight = 0;
  let filesScanned = 0;

  for (const f of candidates) {
    if (bundles.length >= limit) break;
    filesScanned++;

    let sessions: Iterable<ParsedSessionBundle> | AsyncIterable<ParsedSessionBundle>;
    if (f.filePath.endsWith(".vscdb")) {
      sessions = readCursorStateVscdb(f.filePath, sinceMs);
    } else {
      if (wroteBeforeWindow(f.mtimeMs, sinceMs)) continue;
      const parsedSessions: ParsedSessionBundle[] = [];
      try {
        const raw = parseJson(await readFile(f.filePath, "utf8"));
        if (Array.isArray(raw)) {
          for (let i = 0; i < raw.length; i++) {
            if (isCursorComposerObject(raw[i])) {
              parsedSessions.push(parseCursorComposerSession(raw[i], `${path.basename(f.filePath, ".json")}-${i}`));
            }
          }
        } else if (isCursorComposerObject(raw)) {
          parsedSessions.push(parseCursorComposerSession(raw, path.basename(f.filePath, ".json")));
        }
      } catch {
        continue;
      }
      // Most recent first
      sessions = parsedSessions.sort((a, b) => (b.lastEventMs ?? 0) - (a.lastEventMs ?? 0));
    }

    for await (const parsed of sessions) {
      if (bundles.length >= limit) break;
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
      if (bundles.length >= limit) break; // before another session is read
    }
  }

  return { traces, bundles, skippedInFlight, filesScanned, resolvedRootPath };
}
