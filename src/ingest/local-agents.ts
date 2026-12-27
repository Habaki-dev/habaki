import { readdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { HabakiConfig } from "../config.js";
import type { NormalizedTrace } from "../ir/trace.js";
import { analyzeCodexCodeModeScript } from "./codex-codemode.js";
import { parseJson } from "./exact-json.js";
import { normalizeTraceBundle, type RawObservation, type RawTraceBundle } from "./normalizer.js";
import { analyzeShellInvocation, isShellToolName } from "./posix-lexer.js";

export interface LocalAgentLoadOptions {
  /** Directory or single .jsonl file path (defaults to $CLAUDE_CONFIG_DIR/projects, ~/.claude/projects, $CODEX_HOME/sessions, or ~/.codex/sessions). */
  rootPath?: string;
  /** Lookback window (e.g. "14d", "24h", or ISO-8601). */
  since?: string;
  /** Maximum number of closed sessions to load (default: 50). */
  limit?: number;
  /** Apply a start-time quota after normalization, before consuming a result slot. */
  acceptTrace?: (trace: NormalizedTrace) => boolean;
  /** Optional case-insensitive substring filter against first user prompt or session/project hint. */
  match?: string;
  /** Optional explicit session IDs to include. */
  sessionIds?: string[];
  /** Override current wall-clock ms for deterministic testing. */
  nowMs?: number;
  /** Override process.env for deterministic profile-dir testing. */
  env?: NodeJS.ProcessEnv;
}

export interface LocalAgentLoadResult {
  traces: NormalizedTrace[];
  bundles: RawTraceBundle[];
  skippedInFlight: number;
  filesScanned: number;
  resolvedRootPath: string;
}

const SLASH_COMMAND_RE = /^(\/[a-zA-Z0-9][a-zA-Z0-9_-]*)(?:\s+([\s\S]+))?$/;
const CLAUDE_CMD_NAME_RE = /<command-name>\s*(\/[a-zA-Z0-9][a-zA-Z0-9_-]*)\s*<\/command-name>/i;
const CLAUDE_CMD_ARGS_RE = /<command-args>([\s\S]*?)<\/command-args>/i;
const MIN_VALID_EPOCH_MS = Date.UTC(2000, 0, 1);

export function parseSinceToMs(since: string | undefined, nowMs: number): number | undefined {
  if (!since) return undefined;
  const text = since.trim();
  const rel = /^(\d+)([smhdw])$/i.exec(text);
  if (rel) {
    const unit = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 7 * 86_400_000 }[rel[2]!.toLowerCase() as "s" | "m" | "h" | "d" | "w"];
    return nowMs - Number(rel[1]) * unit;
  }
  // Date.parse alone reads "7" as July 2001 and "banana 1" as January 2001.
  const parsed = /^\d{4}-\d{2}(?:-\d{2}(?:[T ].+)?)?$/i.test(text) ? Date.parse(text) : NaN;
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid --since value "${since}". Use a duration such as 14d or 24h, or a date such as 2026-01-31.`);
  }
  return parsed;
}

/** Why an agent's sessions couldn't be read, without the system's own wording. */
export function sessionsUnreadable(label: string, location: string, error?: unknown): Error {
  const home = os.homedir();
  const shown = location.startsWith(home + path.sep) ? `~${location.slice(home.length)}` : location;
  const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "";
  if (!error || code === "ENOENT" || code === "ENOTDIR") {
    return new Error(`Could not find ${label} sessions at "${shown}". Run "habaki doctor" to see which agents are installed, or pass --sessions-dir <path> if they are somewhere else.`);
  }
  if (code === "EACCES" || code === "EPERM") return new Error(`Permission denied reading ${label} sessions at "${shown}". Check the folder's permissions.`);
  return new Error(`Could not read ${label} sessions at "${shown}"${code ? ` (${code})` : ""}.`);
}

/**
 * True when something last written at `lastWriteMs` cannot hold activity inside the `--since` window,
 * so it can be skipped without being read. Allows a day for clock differences and late writes. A date
 * before 2000 is a placeholder set by an archive or package tool, so it says nothing about the contents.
 */
export function wroteBeforeWindow(lastWriteMs: number, sinceMs: number | undefined): boolean {
  return sinceMs !== undefined && lastWriteMs >= MIN_VALID_EPOCH_MS && lastWriteMs < sinceMs - 86_400_000;
}

export function parseTimestampMs(val: unknown): number | null {
  // Nanoseconds have too many digits for JavaScript, so parseJson keeps them as text.
  if (typeof val === "string" && /^\d{16,}$/.test(val)) return parseTimestampMs(Number(val));
  if (typeof val === "number" && Number.isFinite(val)) {
    const ms = val > 1e14 ? Math.floor(val / 1e6) : val < 1e11 ? val * 1000 : val;
    return ms >= MIN_VALID_EPOCH_MS ? ms : null;
  }
  if (typeof val === "string" && val.trim()) {
    const parsed = Date.parse(val.trim());
    return Number.isFinite(parsed) && parsed >= MIN_VALID_EPOCH_MS ? parsed : null;
  }
  return null;
}

export function parsePromptValue(rawText: string): unknown {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  // Claude Code slash-command XML wrapper: <command-name>/review</command-name><command-args>PR 42</command-args>
  const cmdNameMatch = CLAUDE_CMD_NAME_RE.exec(trimmed);
  if (cmdNameMatch) {
    const command = cmdNameMatch[1]!;
    const argsMatch = CLAUDE_CMD_ARGS_RE.exec(trimmed);
    const args = argsMatch?.[1]?.trim();
    return {
      command,
      ...(args ? { args } : {}),
      prompt: args ? `${command} ${args}` : command,
    };
  }

  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return parseJson(trimmed);
    } catch {
      return trimmed;
    }
  }

  const slash = SLASH_COMMAND_RE.exec(trimmed);
  if (slash) {
    const command = slash[1]!;
    const args = slash[2]?.trim();
    return {
      command,
      ...(args ? { args } : {}),
      prompt: trimmed,
    };
  }
  return trimmed;
}

export function safeJsonParse(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  const t = raw.trim();
  if (!t) return "";
  if (t.startsWith("{") || t.startsWith("[")) {
    try {
      return parseJson(t);
    } catch {
      return raw;
    }
  }
  return raw;
}

export function extractTextContent(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === "string" && item.trim()) {
      parts.push(item.trim());
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const t = obj["type"];
    if (
      (t === "text" || t === "input_text" || t === "output_text") &&
      typeof obj["text"] === "string" &&
      obj["text"].trim()
    ) {
      parts.push(obj["text"].trim());
    }
  }
  return parts.join("\n").trim();
}

export function isClaudeCodeJsonlRecords(items: unknown[]): boolean {
  if (items.length === 0) return false;
  let claudeHits = 0;
  for (const item of items.slice(0, 50)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const o = item as Record<string, unknown>;
    const t = o["type"];
    if (
      (t === "user" || t === "assistant" || t === "system" || t === "summary" || t === "progress" || t === "file-history-snapshot") &&
      (typeof o["sessionId"] === "string" ||
        typeof o["uuid"] === "string" ||
        typeof o["messageId"] === "string" ||
        (o["message"] && typeof o["message"] === "object"))
    ) {
      claudeHits++;
    }
  }
  return claudeHits >= 1;
}

export function isCodexJsonlRecords(items: unknown[]): boolean {
  if (items.length === 0) return false;
  let codexHits = 0;
  for (const item of items.slice(0, 50)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const o = item as Record<string, unknown>;
    const t = o["type"];
    if (
      t === "session_meta" ||
      t === "response_item" ||
      t === "event_msg" ||
      t === "turn_context" ||
      t === "function_call" ||
      t === "function_call_output" ||
      t === "custom_tool_call" ||
      t === "custom_tool_call_output" ||
      t === "local_shell_call" ||
      t === "shell_call" ||
      t === "mcp_call"
    ) {
      codexHits++;
    }
  }
  return codexHits >= 1;
}

export interface ParsedSessionBundle {
  bundle: RawTraceBundle;
  firstUserText: string;
  matchHint: string;
  lastEventMs: number | null;
}

/**
 * Parses a Claude Code session JSONL record array into a RawTraceBundle.
 * Pairs `tool_use` and `tool_result` blocks by `tool_use_id`, computes exact tool spans
 * from JSONL event timestamps, detects parallel turns, and isolates sidechain subagents.
 */
export function parseClaudeCodeRecords(
  records: unknown[],
  fallbackSessionId: string,
  matchHint = "",
): ParsedSessionBundle {
  let sessionId = fallbackSessionId;
  let workspaceRoot: string | null = null;
  let firstUserText = "";
  let finalAssistantText = "";
  let firstTsMs: number | null = null;
  let lastTsMs: number | null = null;

  const observations: RawObservation[] = [];
  const sessionRootId = `claude-root-${fallbackSessionId}`;
  observations.push({
    id: sessionRootId,
    traceId: sessionId,
    parentObservationId: null,
    isRootObservation: true,
    type: "SPAN",
    name: "claude_code.session",
    startTime: null,
    endTime: null,
    metadata: { "habaki.provider": "claude-code" },
  });
  const sidechainAgentObsIds = new Map<string, string>();

  interface PendingClaudeCall {
    toolUseId: string;
    name: string;
    input: unknown;
    startMs: number | null;
    endMs: number | null;
    output: unknown;
    isError: boolean;
    errorText: string | null;
    turnIndex: number;
    parentObsId: string;
    batchKey: string;
  }

  const pendingCalls: PendingClaudeCall[] = [];
  const callsById = new Map<string, PendingClaudeCall>();
  const seenMessageIds = new Map<
    string,
    { genId: string; obs: RawObservation; turnIndex: number; parentObsId: string | null }
  >();
  let nextTurnByScope = new Map<string, number>();
  let openBatchByScope = new Map<string, { turnIndex: number; batchKey: string; genId: string }>();

  const bumpTs = (ms: number | null) => {
    if (ms === null) return;
    if (firstTsMs === null || ms < firstTsMs) firstTsMs = ms;
    if (lastTsMs === null || ms > lastTsMs) lastTsMs = ms;
  };

  for (let ri = 0; ri < records.length; ri++) {
    const raw = records[ri];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;

    if (typeof rec["sessionId"] === "string" && rec["sessionId"].trim()) {
      sessionId = rec["sessionId"].trim();
    }
    if (!workspaceRoot && typeof rec["cwd"] === "string" && rec["cwd"].trim()) {
      workspaceRoot = rec["cwd"].trim();
    }
    const tsMs = parseTimestampMs(rec["timestamp"]);
    bumpTs(tsMs);

    const recType = typeof rec["type"] === "string" ? rec["type"] : "";
    const isSidechain = rec["isSidechain"] === true;
    const agentId = typeof rec["agentId"] === "string" && rec["agentId"].trim()
      ? rec["agentId"].trim()
      : isSidechain
        ? "sidechain"
        : null;

    let scopeParentObsId: string | null = sessionRootId;
    const scopeKey = agentId ? `agent:${agentId}` : "root";
    if (agentId) {
      let agObsId = sidechainAgentObsIds.get(agentId);
      if (!agObsId) {
        agObsId = `agent-${agentId}`;
        sidechainAgentObsIds.set(agentId, agObsId);
        observations.push({
          id: agObsId,
          traceId: sessionId,
          parentObservationId: sessionRootId,
          type: "AGENT",
          name: `subagent:${agentId}`,
          startTime: tsMs !== null ? new Date(tsMs).toISOString() : null,
          endTime: tsMs !== null ? new Date(tsMs).toISOString() : null,
          metadata: { "langfuse.observation.type": "AGENT" },
        });
      }
      scopeParentObsId = agObsId;
    }

    const msg = rec["message"] && typeof rec["message"] === "object" && !Array.isArray(rec["message"])
      ? (rec["message"] as Record<string, unknown>)
      : null;
    if (!msg) continue;

    const role = typeof msg["role"] === "string" ? msg["role"] : recType;
    const content = msg["content"];

    const isMeta = rec["isMeta"] === true;

    if (role === "user") {
      // Any user message closes the currently open assistant tool batch for this scope
      openBatchByScope.delete(scopeKey);

      if (Array.isArray(content)) {
        let hasToolResult = false;
        for (const blk of content) {
          if (!blk || typeof blk !== "object") continue;
          const b = blk as Record<string, unknown>;
          if (b["type"] === "tool_result" && typeof b["tool_use_id"] === "string") {
            hasToolResult = true;
            const call = callsById.get(b["tool_use_id"]);
            if (call) {
              if (tsMs !== null && (call.endMs === null || tsMs >= call.endMs)) {
                call.endMs = tsMs;
              }
              const resContent = b["content"];
              if (Array.isArray(resContent)) {
                const txt = extractTextContent(resContent);
                call.output = safeJsonParse(txt || resContent);
              } else {
                call.output = safeJsonParse(resContent);
              }
              if (b["is_error"] === true) {
                call.isError = true;
                call.errorText = typeof call.output === "string" ? call.output : JSON.stringify(call.output);
              }
            }
          }
        }
        if (!hasToolResult && !isSidechain && !isMeta && !firstUserText) {
          const text = extractTextContent(content);
          if (text) firstUserText = text;
        }
      } else if (!isSidechain && !isMeta && !firstUserText) {
        const text = extractTextContent(content);
        if (text) firstUserText = text;
      }
      continue;
    }

    if (role === "assistant") {
      const msgId = typeof msg["id"] === "string" && msg["id"].trim() ? msg["id"].trim() : `asst-${ri}`;
      const rawModel = typeof msg["model"] === "string" ? msg["model"].trim() : "";
      const model = rawModel && !/^<[^>]+>$/.test(rawModel) ? rawModel : null;
      const usageObj =
        msg["usage"] && typeof msg["usage"] === "object" && !Array.isArray(msg["usage"])
          ? (msg["usage"] as Record<string, unknown>)
          : null;
      const creation = usageObj?.["cache_creation"] as Record<string, unknown> | undefined;
      const oneHour = creation?.["ephemeral_1h_input_tokens"];
      const fiveMin = creation?.["ephemeral_5m_input_tokens"];
      const parsedUsage = usageObj
        ? {
            input: typeof usageObj["input_tokens"] === "number" ? usageObj["input_tokens"] : undefined,
            output: typeof usageObj["output_tokens"] === "number" ? usageObj["output_tokens"] : undefined,
            cachedInput:
              typeof usageObj["cache_read_input_tokens"] === "number"
                ? usageObj["cache_read_input_tokens"]
                : undefined,
            cacheCreationInput:
              typeof usageObj["cache_creation_input_tokens"] === "number"
                ? usageObj["cache_creation_input_tokens"]
                : (typeof oneHour === "number" ? oneHour : 0) + (typeof fiveMin === "number" ? fiveMin : 0),
            cacheCreation1hTokens: typeof oneHour === "number" ? oneHour : undefined,
          }
        : undefined;

      let msgInfo = seenMessageIds.get(`${scopeKey}::${msgId}`);
      if (!msgInfo) {
        const existingBatch = openBatchByScope.get(scopeKey);
        const turnIdx = existingBatch
          ? existingBatch.turnIndex
          : (nextTurnByScope.get(scopeKey) ?? 0);
        if (!existingBatch) {
          nextTurnByScope.set(scopeKey, turnIdx + 1);
        }
        const genId = `gen-${observations.length}`;
        const genObs: RawObservation = {
          id: genId,
          traceId: sessionId,
          parentObservationId: scopeParentObsId,
          isRootObservation: false,
          type: "GENERATION",
          name: "claude_code.turn",
          startTime: tsMs !== null ? new Date(tsMs).toISOString() : null,
          endTime: tsMs !== null ? new Date(tsMs).toISOString() : null,
          model,
          level: "DEFAULT",
          input: null,
          output: null,
          metadata: {
            "langfuse.observation.type": "GENERATION",
            "habaki.provider": "claude-code",
          },
          usage: parsedUsage,
        };
        msgInfo = { genId, obs: genObs, turnIndex: turnIdx, parentObsId: scopeParentObsId };
        seenMessageIds.set(`${scopeKey}::${msgId}`, msgInfo);
        observations.push(genObs);
      } else {
        // Streaming chunks sharing a message.id: take the latest timestamp and peak cumulative token counts
        if (tsMs !== null) {
          const prevEnd = msgInfo.obs.endTime ? Date.parse(msgInfo.obs.endTime) : Number.NEGATIVE_INFINITY;
          if (tsMs > prevEnd) {
            msgInfo.obs.endTime = new Date(tsMs).toISOString();
          }
        }
        if (!msgInfo.obs.model && model) {
          msgInfo.obs.model = model;
        }
        if (parsedUsage) {
          const prev = msgInfo.obs.usage ?? {};
          const maxOpt = (a: number | undefined, b: number | undefined): number | undefined =>
            a !== undefined && b !== undefined ? Math.max(a, b) : a ?? b;
          msgInfo.obs.usage = {
            ...prev,
            input: maxOpt(prev.input, parsedUsage.input),
            output: maxOpt(prev.output, parsedUsage.output),
            cachedInput: maxOpt(prev.cachedInput, parsedUsage.cachedInput),
            cacheCreationInput: maxOpt(prev.cacheCreationInput, parsedUsage.cacheCreationInput),
            cacheCreation1hTokens: maxOpt(prev.cacheCreation1hTokens, parsedUsage.cacheCreation1hTokens),
          };
        }
      }

      if (!isSidechain) {
        const txt = extractTextContent(content);
        if (txt) finalAssistantText = txt;
      }

      if (Array.isArray(content)) {
        for (const blk of content) {
          if (!blk || typeof blk !== "object") continue;
          const b = blk as Record<string, unknown>;
          if (b["type"] === "tool_use" && typeof b["name"] === "string" && b["name"].trim()) {
            const toolUseId =
              typeof b["id"] === "string" && b["id"].trim()
                ? b["id"].trim()
                : `tu-${pendingCalls.length}`;
            if (callsById.has(toolUseId)) continue;

            let batch = openBatchByScope.get(scopeKey);
            if (!batch) {
              batch = {
                turnIndex: msgInfo.turnIndex,
                batchKey: `${scopeKey}:t${msgInfo.turnIndex}`,
                genId: msgInfo.genId,
              };
              openBatchByScope.set(scopeKey, batch);
            }

            const call: PendingClaudeCall = {
              toolUseId,
              name: b["name"].trim(),
              input: b["input"] ?? {},
              startMs: tsMs,
              endMs: null,
              output: null,
              isError: false,
              errorText: null,
              turnIndex: batch.turnIndex,
              parentObsId: msgInfo.genId,
              batchKey: batch.batchKey,
            };
            pendingCalls.push(call);
            callsById.set(toolUseId, call);
          }
        }
      }
    }
  }

  // Count batch sizes so multi-call turns get parallelGroupId
  const batchCounts = new Map<string, number>();
  for (const c of pendingCalls) {
    batchCounts.set(c.batchKey, (batchCounts.get(c.batchKey) ?? 0) + 1);
  }

  for (let i = 0; i < pendingCalls.length; i++) {
    const c = pendingCalls[i]!;
    const isParallel = (batchCounts.get(c.batchKey) ?? 0) > 1;
    observations.push({
      id: `tool-${c.toolUseId}`,
      traceId: sessionId,
      parentObservationId: c.parentObsId,
      type: "TOOL",
      name: c.name,
      startTime: c.startMs !== null ? new Date(c.startMs).toISOString() : null,
      endTime: c.endMs !== null ? new Date(c.endMs).toISOString() : null,
      level: c.isError ? "ERROR" : "DEFAULT",
      statusMessage: c.errorText,
      input: c.input,
      output: c.output,
      metadata: {
        "langfuse.observation.type": "TOOL",
        toolCallId: c.toolUseId,
        turnIndex: c.turnIndex,
        ...(isParallel ? { parallelGroupId: c.batchKey } : {}),
      },
    });
  }

  // Backfill root session span timestamps & final resolved sessionId
  const rootSpan = observations[0]!;
  rootSpan.traceId = sessionId;
  rootSpan.startTime = firstTsMs !== null ? new Date(firstTsMs).toISOString() : null;
  rootSpan.endTime = lastTsMs !== null ? new Date(lastTsMs).toISOString() : null;
  for (const obs of observations) {
    obs.traceId = sessionId;
  }

  return {
    bundle: {
      traceId: sessionId,
      sessionId,
      name: null,
      tags: ["claude-code"],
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

const CODEX_EXIT_CODE_RE = /(?:^|\n)(?:Exit code:|Process exited with code)\s*(-?\d+)/i;
const CODEX_BLOCK_ERROR_BANNER_RE =
  /^\s*(?:Script failed|Execution failed|Code mode error|Tool (?:execution|call) failed|Uncaught (?:Error|TypeError|ReferenceError|SyntaxError|RangeError)|(?:Error|TypeError|ReferenceError|SyntaxError|RangeError):)/i;
const CODEX_TRUNCATION_RE =
  /(?:…|\.\.\.)\s*\d+\s+(?:chars?|characters?|tokens?|lines?)\s+(?:truncated|omitted)|(?:^|\n)Original token count:\s*\d+|\.\.\.\s*\[truncated\]|\[output truncated\]|<truncated>|(?:output|result)\s+(?:was\s+)?truncated/i;
// Codex CLI caps tool output around 40,000 bytes (~39.2 KiB / 10k tokens); detect silent cap hits cleanly
const CODEX_HARD_CAP_BYTES = 39_500;

function detectCodexOutputTruncation(text: string): boolean {
  if (CODEX_TRUNCATION_RE.test(text)) return true;
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes >= CODEX_HARD_CAP_BYTES && bytes <= 45_000) {
    if (/(?:truncated|omitted|exceeded|…|\.\.\.\s*$)/i.test(text.slice(-300))) {
      return true;
    }
    // Codex Code Mode's ~40 KB hard cap lands tightly around 40,000–40,200 bytes (~39.2 KiB)
    if (bytes >= 39_900 && bytes <= 40_300) {
      return true;
    }
  }
  return false;
}

function unwrapCodexToolOutput(rawOutput: unknown): {
  output: unknown;
  textBlocks?: string[];
  isError: boolean;
  errorText: string | null;
  isTruncated: boolean;
} {
  const parsed = safeJsonParse(rawOutput);
  if (Array.isArray(parsed)) {
    // Modern Codex Code Mode (`custom_tool_call_output`) wraps output in `[{ type: "input_text", text: "..." }, ...]`
    const textBlocks: string[] = [];
    let isTextBlockArray = parsed.length > 0;
    for (const item of parsed) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const o = item as Record<string, unknown>;
        if (typeof o["text"] === "string") {
          textBlocks.push(o["text"]);
          continue;
        }
      }
      isTextBlockArray = false;
      break;
    }

    if (isTextBlockArray) {
      let isError = false;
      let errorText: string | null = null;
      for (const blk of textBlocks) {
        const blkParsed = safeJsonParse(blk);
        if (blkParsed && typeof blkParsed === "object" && !Array.isArray(blkParsed)) {
          const obj = blkParsed as Record<string, unknown>;
          const ec =
            typeof obj["exit_code"] === "number"
              ? obj["exit_code"]
              : typeof obj["exitCode"] === "number"
                ? obj["exitCode"]
                : undefined;
          if ((ec !== undefined && ec !== 0) || obj["is_error"] === true || obj["isError"] === true) {
            isError = true;
            errorText = blk.slice(0, 500);
            break;
          }
        }
        const em = CODEX_EXIT_CODE_RE.exec(blk);
        if (em && Number(em[1]) !== 0) {
          isError = true;
          errorText = blk.slice(0, 500);
          break;
        }
        if (CODEX_BLOCK_ERROR_BANNER_RE.test(blk)) {
          isError = true;
          errorText = blk.slice(0, 500);
          break;
        }
      }
      const joined = textBlocks.join("\n");
      return {
        output: safeJsonParse(joined),
        textBlocks,
        isError,
        errorText,
        isTruncated: detectCodexOutputTruncation(joined),
      };
    }
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>;
    const meta =
      obj["metadata"] && typeof obj["metadata"] === "object" && !Array.isArray(obj["metadata"])
        ? (obj["metadata"] as Record<string, unknown>)
        : null;
    const exitCode =
      typeof meta?.["exit_code"] === "number"
        ? meta["exit_code"]
        : typeof meta?.["exitCode"] === "number"
          ? meta["exitCode"]
          : typeof obj["exit_code"] === "number"
            ? obj["exit_code"]
            : typeof obj["exitCode"] === "number"
              ? obj["exitCode"]
              : undefined;
    const inner = "output" in obj ? safeJsonParse(obj["output"]) : parsed;
    const isTruncated =
      obj["truncated"] === true ||
      meta?.["truncated"] === true ||
      (typeof inner === "string" && detectCodexOutputTruncation(inner));
    if (exitCode !== undefined && exitCode !== 0) {
      return {
        output: inner,
        isError: true,
        errorText:
          typeof inner === "string" && inner.trim()
            ? inner.slice(0, 500)
            : `exit_code=${exitCode}`,
        isTruncated,
      };
    }
    if (typeof inner === "string") {
      const innerExitMatch = CODEX_EXIT_CODE_RE.exec(inner);
      if (innerExitMatch && Number(innerExitMatch[1]) !== 0) {
        return {
          output: inner,
          isError: true,
          errorText: inner.slice(0, 500),
          isTruncated,
        };
      }
    }
    return { output: inner, isError: false, errorText: null, isTruncated };
  }
  if (typeof parsed === "string") {
    const isTruncated = detectCodexOutputTruncation(parsed);
    const exitMatch = CODEX_EXIT_CODE_RE.exec(parsed);
    if (exitMatch && Number(exitMatch[1]) !== 0) {
      return {
        output: parsed,
        isError: true,
        errorText: parsed.slice(0, 500),
        isTruncated,
      };
    }
    if (CODEX_BLOCK_ERROR_BANNER_RE.test(parsed)) {
      return {
        output: parsed,
        isError: true,
        errorText: parsed.slice(0, 500),
        isTruncated,
      };
    }
    return { output: parsed, isError: false, errorText: null, isTruncated };
  }
  return { output: parsed, isError: false, errorText: null, isTruncated: false };
}

/**
 * Parses an OpenAI Codex CLI session rollout JSONL record array (both v2 `session_meta`/`response_item`
 * and v1 flat Responses API records) into a RawTraceBundle.
 */
export function parseCodexRecords(
  records: unknown[],
  fallbackSessionId: string,
  matchHint = "",
): ParsedSessionBundle {
  let sessionId = fallbackSessionId;
  let workspaceRoot: string | null = null;
  let modelName: string | null = null;
  let firstUserText = "";
  let finalAssistantText = "";
  let firstTsMs: number | null = null;
  let lastTsMs: number | null = null;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCachedTokens = 0;
  let totalWriteTokens = 0;
  const responseTurnById = new Map<string, { index: number; complete: boolean; nonZero: boolean }>();
  interface CodexUsageTurn {
    model: string | null;
    tsMs: number | null;
    usage: NonNullable<RawObservation["usage"]>;
  }
  const responseTurns: CodexUsageTurn[] = [];
  const cumulativeTurns: CodexUsageTurn[] = [];
  let lastInvalidCumulativeKey: string | null = null;
  const isValidTokenCount = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

  interface PendingCodexCall {
    callId: string;
    name: string;
    input: unknown;
    startMs: number | null;
    endMs: number | null;
    output: unknown;
    isError: boolean;
    errorText: string | null;
    isTruncated: boolean;
    turnIndex: number;
    batchKey: string;
  }

  const calls: PendingCodexCall[] = [];
  const callsById = new Map<string, PendingCodexCall[]>();
  const unIdPending: PendingCodexCall[] = [];

  let nextTurnIndex = 0;
  let openBatch: { turnIndex: number; batchKey: string } | null = null;
  let turnCount = 0;

  const bumpTs = (ms: number | null) => {
    if (ms === null) return;
    if (firstTsMs === null || ms < firstTsMs) firstTsMs = ms;
    if (lastTsMs === null || ms > lastTsMs) lastTsMs = ms;
  };

  const recordToolCall = (
    name: string,
    input: unknown,
    callId: string | undefined,
    tsMs: number | null,
    subIndex?: number,
  ) => {
    if (!openBatch) {
      const ti = nextTurnIndex++;
      openBatch = { turnIndex: ti, batchKey: `root:t${ti}` };
      turnCount++;
    }
    const baseId = callId?.trim() || `codex-call-${calls.length}`;
    const entryId = subIndex !== undefined ? `${baseId}#${subIndex}` : baseId;
    const entry: PendingCodexCall = {
      callId: entryId,
      name,
      input,
      startMs: tsMs,
      endMs: null,
      output: null,
      isError: false,
      errorText: null,
      isTruncated: false,
      turnIndex: openBatch.turnIndex,
      batchKey: openBatch.batchKey,
    };
    calls.push(entry);
    const list = callsById.get(baseId) ?? [];
    list.push(entry);
    callsById.set(baseId, list);
    if (!callId) unIdPending.push(entry);
  };

  const recordToolOutput = (callId: string | undefined, rawOutput: unknown, tsMs: number | null) => {
    // Receiving tool output closes the current call batch so subsequent calls open a new turn
    openBatch = null;
    const group = callId ? callsById.get(callId.trim()) : undefined;
    const targets = group && group.length > 0 ? group : (() => { const u = unIdPending.shift(); return u ? [u] : []; })();
    if (targets.length === 0) return;

    const unwrapped = unwrapCodexToolOutput(rawOutput);
    if (targets.length === 1) {
      const target = targets[0]!;
      if (tsMs !== null && (target.endMs === null || tsMs >= target.endMs)) {
        target.endMs = tsMs;
      }
      target.output = unwrapped.output;
      target.isError = unwrapped.isError;
      target.errorText = unwrapped.errorText;
      target.isTruncated = unwrapped.isTruncated;
      return;
    }

    // Unpacked parallel Code Mode Promise.all siblings: pair 1:1 with textBlocks when counts match,
    // otherwise attach combined output to the first sibling only so totalBytes is never double-counted.
    const blocks = unwrapped.textBlocks;
    const exactPair = Boolean(blocks && blocks.length === targets.length);
    for (let idx = 0; idx < targets.length; idx++) {
      const t = targets[idx]!;
      if (tsMs !== null && (t.endMs === null || tsMs >= t.endMs)) {
        t.endMs = tsMs;
      }
      if (exactPair && blocks) {
        const sub = unwrapCodexToolOutput(blocks[idx]!);
        t.output = sub.output;
        t.isError = sub.isError;
        t.errorText = sub.errorText;
        t.isTruncated = sub.isTruncated;
      } else {
        t.output = idx === 0 ? unwrapped.output : "";
        t.isError = idx === 0 ? unwrapped.isError : false;
        t.errorText = idx === 0 ? unwrapped.errorText : null;
        t.isTruncated = idx === 0 ? unwrapped.isTruncated : false;
      }
    }
  };

  const processResponseItem = (item: Record<string, unknown>, tsMs: number | null) => {
    const itemType = typeof item["type"] === "string" ? item["type"] : "";
    if (itemType === "message") {
      const role = typeof item["role"] === "string" ? item["role"] : "";
      const txt = extractTextContent(item["content"]);
      if (role === "user") {
        openBatch = null;
        if (!firstUserText && txt) firstUserText = txt;
      } else if (role === "assistant" && txt) {
        finalAssistantText = txt;
      }
      return;
    }

    if (itemType === "function_call") {
      const name = typeof item["name"] === "string" ? item["name"].trim() : "";
      if (!name) return;
      const args = safeJsonParse(item["arguments"] ?? {});
      const callId = typeof item["call_id"] === "string" ? item["call_id"] : undefined;
      recordToolCall(name, args, callId, tsMs);
      return;
    }

    if (itemType === "custom_tool_call") {
      const rawName = typeof item["name"] === "string" ? item["name"].trim() : "custom_tool";
      const rawIn = item["input"];
      const callId = typeof item["call_id"] === "string" ? item["call_id"] : undefined;

      // Codex Code Mode (`custom_tool_call` named `exec` with JS calling `tools.<name>(...)`)
      if (rawName === "exec" && typeof rawIn === "string") {
        const cm = analyzeCodexCodeModeScript(rawIn);
        if (cm.isCodeMode) {
          if (cm.calls.length === 1) {
            const inner = cm.calls[0]!;
            const unpackedInput =
              inner.staticArgs !== null && !inner.hasDynamicArgs ? inner.staticArgs : rawIn;
            recordToolCall(inner.toolName, unpackedInput, callId, tsMs);
            return;
          }
          // Unpack pure static `Promise.all([...])` batches into parallel sibling spans ONLY when
          // every inner call is either a non-shell tool or a strictly allowlisted simple read-only CLI command.
          if (cm.canUnpackAsParallel) {
            const allSafeStatic = cm.calls.every((c) => {
              if (!isShellToolName(c.toolName)) return true;
              const sh = analyzeShellInvocation(c.toolName, c.staticArgs, c.staticArgs);
              return !sh.nonSimpleShell && sh.cliInvocation?.allowlistedReadOnly === true;
            });
            if (allSafeStatic) {
              // Ensure parallel siblings occupy their own dedicated batch key
              openBatch = null;
              for (let ci = 0; ci < cm.calls.length; ci++) {
                const c = cm.calls[ci]!;
                recordToolCall(c.toolName, c.staticArgs ?? {}, callId, tsMs, ci);
              }
              return;
            }
          }
          const uniqueTools = [...new Set(cm.calls.map((c) => c.toolName))].sort();
          const batchName =
            uniqueTools.length === 1
              ? `codemode:${uniqueTools[0]}`
              : `codemode:${uniqueTools.slice(0, 3).join("+")}`;
          recordToolCall(batchName, rawIn, callId, tsMs);
          return;
        }
      }

      const input = safeJsonParse(rawIn ?? {});
      recordToolCall(rawName, input, callId, tsMs);
      return;
    }

    if (itemType === "local_shell_call" || itemType === "shell_call") {
      const action =
        item["action"] && typeof item["action"] === "object" && !Array.isArray(item["action"])
          ? (item["action"] as Record<string, unknown>)
          : {};
      const rawCommand = action["command"] ?? item["command"];
      const rawCommands = action["commands"] ?? item["commands"];
      const inputPayload: Record<string, unknown> =
        rawCommand !== undefined
          ? { command: Array.isArray(rawCommand) ? rawCommand.map(String) : String(rawCommand) }
          : Array.isArray(rawCommands)
            ? { commands: rawCommands.map(String) }
            : {};
      const callId = typeof item["call_id"] === "string" ? item["call_id"] : undefined;
      recordToolCall(itemType, inputPayload, callId, tsMs);
      return;
    }

    if (itemType === "mcp_call") {
      const rawName = typeof item["name"] === "string" ? item["name"].trim() : "";
      if (!rawName) return;
      const serverLabel = typeof item["server_label"] === "string" ? item["server_label"].trim() : "";
      const fullName =
        serverLabel && !rawName.toLowerCase().startsWith("mcp__")
          ? `mcp__${serverLabel}__${rawName}`
          : rawName;
      const args = safeJsonParse(item["arguments"] ?? {});
      const callId =
        typeof item["call_id"] === "string"
          ? item["call_id"]
          : typeof item["id"] === "string"
            ? item["id"]
            : undefined;
      recordToolCall(fullName, args, callId, tsMs);
      if ("output" in item || "error" in item) {
        const group = callId ? callsById.get(callId.trim()) : undefined;
        const target = group?.[group.length - 1] ?? calls[calls.length - 1];
        if (target) {
          target.endMs = tsMs;
          const hasErr = item["error"] !== undefined && item["error"] !== null && item["error"] !== "";
          if (hasErr) {
            target.isError = true;
            target.errorText = typeof item["error"] === "string" ? item["error"] : JSON.stringify(item["error"]);
            target.output = safeJsonParse(item["output"] ?? item["error"]);
          } else {
            const unwrapped = unwrapCodexToolOutput(item["output"]);
            target.output = unwrapped.output;
            target.isError = unwrapped.isError;
            target.errorText = unwrapped.errorText;
            target.isTruncated = unwrapped.isTruncated;
          }
        }
      }
      return;
    }

    if (
      itemType === "function_call_output" ||
      itemType === "custom_tool_call_output" ||
      itemType === "local_shell_call_output" ||
      itemType === "shell_call_output"
    ) {
      const callId = typeof item["call_id"] === "string" ? item["call_id"] : undefined;
      recordToolOutput(callId, item["output"], tsMs);
    }
  };

  for (const raw of records) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    const tsMs = parseTimestampMs(rec["timestamp"]);
    bumpTs(tsMs);

    const recType = typeof rec["type"] === "string" ? rec["type"] : "";
    const payload =
      rec["payload"] && typeof rec["payload"] === "object" && !Array.isArray(rec["payload"])
        ? (rec["payload"] as Record<string, unknown>)
        : null;

    if (recType === "session_meta" && payload) {
      if (typeof payload["id"] === "string" && payload["id"].trim()) {
        sessionId = payload["id"].trim();
      }
      if (typeof payload["model"] === "string" && payload["model"].trim()) {
        modelName = payload["model"].trim();
      }
      if (!workspaceRoot && typeof payload["cwd"] === "string" && payload["cwd"].trim()) {
        workspaceRoot = payload["cwd"].trim();
      }
      bumpTs(parseTimestampMs(payload["timestamp"]));
      continue;
    }

    if (recType === "turn_context") {
      const src = payload ?? rec;
      if (typeof src["model"] === "string" && src["model"].trim()) {
        modelName = src["model"].trim();
      }
      if (!workspaceRoot && typeof src["cwd"] === "string" && src["cwd"].trim()) {
        workspaceRoot = src["cwd"].trim();
      }
      continue;
    }

    if (recType === "token_usage_record" && payload) {
      const usage =
        payload["usage"] && typeof payload["usage"] === "object" && !Array.isArray(payload["usage"])
          ? (payload["usage"] as Record<string, unknown>)
          : null;
      if (!usage) continue;
      const rawResponseId = payload["response_id"];
      const responseId = typeof rawResponseId === "string" && rawResponseId.trim() ? rawResponseId.trim() : null;
      const existingById = responseId ? responseTurnById.get(responseId) : undefined;
      if (existingById?.complete) continue;

      const rawIn = usage["input_tokens"];
      const rawOut = usage["output_tokens"];
      const rawCached = usage["cached_input_tokens"];
      const rawWrite = usage["cache_write_input_tokens"];

      const validIn = isValidTokenCount(rawIn) ? rawIn : null;
      const validOut = isValidTokenCount(rawOut) ? rawOut : null;
      const validCached = isValidTokenCount(rawCached) ? rawCached : null;
      const validWrite = isValidTokenCount(rawWrite) ? rawWrite : null;

      // Convert additive outliers to inclusive Codex input per response.
      const normalizedIn =
        validIn !== null && validCached !== null && validIn < validCached
          ? validIn + validCached
          : validIn;

      const hasNonZero =
        (normalizedIn !== null && normalizedIn > 0) ||
        (validOut !== null && validOut > 0) ||
        (validCached !== null && validCached > 0) ||
        (validWrite !== null && validWrite > 0);
      const hasInvalid =
        (rawIn !== undefined && rawIn !== null && validIn === null) ||
        (rawOut !== undefined && rawOut !== null && validOut === null) ||
        (rawCached !== undefined && rawCached !== null && validCached === null) ||
        (rawWrite !== undefined && rawWrite !== null && validWrite === null);
      const hasMissingDirection = validIn === null || validOut === null;
      const isComplete = !hasMissingDirection && !hasInvalid && hasNonZero;

      // Skip explicit all-zero placeholders; preserve empty/missing-direction records so unmeteredTurns stays accurate.
      if (!hasNonZero && !hasInvalid && !hasMissingDirection) continue;

      const rawPayloadModel = typeof payload["model"] === "string" ? payload["model"].trim() : "";
      const payloadModel =
        rawPayloadModel && rawPayloadModel.toLowerCase() !== "unknown" && !/^<[^>]+>$/.test(rawPayloadModel)
          ? rawPayloadModel
          : null;

      const turn: CodexUsageTurn = {
        model: payloadModel ?? modelName,
        tsMs,
        usage: {
          input: normalizedIn ?? undefined,
          output: validOut ?? undefined,
          cachedInput: validCached ?? (rawCached !== undefined && rawCached !== null ? -1 : undefined),
          cacheCreationInput: validWrite ?? (rawWrite !== undefined && rawWrite !== null ? -1 : undefined),
        },
      };

      if (existingById) {
        if (isComplete || (hasNonZero && !existingById.nonZero)) {
          responseTurns[existingById.index] = turn;
          existingById.complete = isComplete;
          existingById.nonZero = existingById.nonZero || hasNonZero;
        }
        continue;
      }

      if (responseId) {
        responseTurnById.set(responseId, {
          index: responseTurns.length,
          complete: isComplete,
          nonZero: hasNonZero,
        });
      }
      responseTurns.push(turn);
      continue;
    }

    if (recType === "event_msg" && payload) {
      const evType = typeof payload["type"] === "string" ? payload["type"] : "";
      if (evType === "user_message" && typeof payload["message"] === "string" && payload["message"].trim()) {
        openBatch = null;
        if (!firstUserText) firstUserText = payload["message"].trim();
      } else if (evType === "agent_message" && typeof payload["message"] === "string" && payload["message"].trim()) {
        finalAssistantText = payload["message"].trim();
      } else if (evType === "task_started") {
        bumpTs(parseTimestampMs(payload["started_at"]));
      } else if (evType === "task_complete") {
        bumpTs(parseTimestampMs(payload["started_at"]));
        bumpTs(parseTimestampMs(payload["completed_at"]));
        if (typeof payload["last_agent_message"] === "string" && payload["last_agent_message"].trim()) {
          finalAssistantText = payload["last_agent_message"].trim();
        }
      } else if (evType === "item_completed") {
        bumpTs(parseTimestampMs(payload["started_at_ms"]));
        bumpTs(parseTimestampMs(payload["completed_at_ms"]));
      } else if (evType === "token_count") {
        const info =
          payload["info"] && typeof payload["info"] === "object" && !Array.isArray(payload["info"])
            ? (payload["info"] as Record<string, unknown>)
            : null;
        const tot =
          info?.["total_token_usage"] &&
          typeof info["total_token_usage"] === "object" &&
          !Array.isArray(info["total_token_usage"])
            ? (info["total_token_usage"] as Record<string, unknown>)
            : null;
        if (tot) {
          const rawIn = tot["input_tokens"];
          const rawOut = tot["output_tokens"];
          const rawCached = tot["cached_input_tokens"];
          const rawWrite = tot["cache_write_input_tokens"];

          const validIn = isValidTokenCount(rawIn) ? rawIn : null;
          const validOut = isValidTokenCount(rawOut) ? rawOut : null;
          const validCached = isValidTokenCount(rawCached) ? rawCached : null;
          const validWrite = isValidTokenCount(rawWrite) ? rawWrite : null;

          const deltaIn = validIn !== null && validIn > totalInputTokens ? validIn - totalInputTokens : 0;
          const deltaOut = validOut !== null && validOut > totalOutputTokens ? validOut - totalOutputTokens : 0;
          const deltaCached = validCached !== null && validCached > totalCachedTokens ? validCached - totalCachedTokens : 0;
          const deltaWrite = validWrite !== null && validWrite > totalWriteTokens ? validWrite - totalWriteTokens : 0;

          if (validIn !== null) totalInputTokens = Math.max(totalInputTokens, validIn);
          if (validOut !== null) totalOutputTokens = Math.max(totalOutputTokens, validOut);
          if (validCached !== null) totalCachedTokens = Math.max(totalCachedTokens, validCached);
          if (validWrite !== null) totalWriteTokens = Math.max(totalWriteTokens, validWrite);

          const hasDelta = deltaIn > 0 || deltaOut > 0 || deltaCached > 0 || deltaWrite > 0;
          const hasInvalid =
            (rawIn !== undefined && rawIn !== null && validIn === null) ||
            (rawOut !== undefined && rawOut !== null && validOut === null) ||
            (rawCached !== undefined && rawCached !== null && validCached === null) ||
            (rawWrite !== undefined && rawWrite !== null && validWrite === null);
          const invalidKey = hasInvalid
            ? [rawIn, rawOut, rawCached, rawWrite]
                .map((v) =>
                  typeof v === "number" || typeof v === "string" || typeof v === "boolean" || v == null
                    ? String(v)
                    : typeof v,
                )
                .join("|")
            : null;
          const isNewInvalid = hasInvalid && invalidKey !== lastInvalidCumulativeKey;
          if (hasInvalid) lastInvalidCumulativeKey = invalidKey;
          else lastInvalidCumulativeKey = null;

          if (hasDelta || isNewInvalid) {
            // Convert additive outliers to inclusive Codex input per turn while keeping raw cumulative high-water marks.
            const normalizedDeltaIn =
              validIn !== null && validCached !== null && deltaIn < deltaCached
                ? deltaIn + deltaCached
                : deltaIn;
            cumulativeTurns.push({
              model: modelName,
              tsMs,
              usage: {
                input: validIn !== null ? normalizedDeltaIn : undefined,
                output: validOut !== null ? deltaOut : undefined,
                cachedInput:
                  validCached !== null
                    ? deltaCached
                    : rawCached !== undefined && rawCached !== null
                      ? -1
                      : undefined,
                cacheCreationInput:
                  validWrite !== null
                    ? deltaWrite
                    : rawWrite !== undefined && rawWrite !== null
                      ? -1
                      : undefined,
              },
            });
          }
        }
      }
      continue;
    }

    if (recType === "response_item" && payload) {
      processResponseItem(payload, tsMs);
      continue;
    }

    // Legacy v1 top-level session header or flat Responses API items
    if (!recType && typeof rec["id"] === "string" && rec["id"].trim() && !rec["call_id"]) {
      sessionId = rec["id"].trim();
      continue;
    }
    if (recType) {
      processResponseItem(rec, tsMs);
    }
  }

  const observations: RawObservation[] = [];
  const rootSpanId = `codex-root-${sessionId}`;
  // Newer rollouts contain per-response usage alongside cumulative events.
  // Use one source only, retaining distinct turns and model switches.
  const usageTurns = responseTurns.length > 0 ? responseTurns : cumulativeTurns;
  const hasUsageTurns = usageTurns.length > 0;
  observations.push({
    id: rootSpanId,
    traceId: sessionId,
    parentObservationId: null,
    isRootObservation: true,
    type: hasUsageTurns ? "SPAN" : "GENERATION",
    name: "codex.session",
    startTime: firstTsMs !== null ? new Date(firstTsMs).toISOString() : null,
    endTime: lastTsMs !== null ? new Date(lastTsMs).toISOString() : null,
    model: hasUsageTurns ? null : modelName,
    level: "DEFAULT",
    input: null,
    output: null,
    metadata: {
      ...(!hasUsageTurns ? { "langfuse.observation.type": "GENERATION" } : {}),
      "habaki.provider": "codex",
      ...(turnCount > 0 ? { "habaki.wave_count": turnCount } : {}),
    },
  });

  for (let i = 0; i < usageTurns.length; i++) {
    const turn = usageTurns[i]!;
    const tsIso = turn.tsMs !== null ? new Date(turn.tsMs).toISOString() : null;
    observations.push({
      id: `codex-turn-${i}`,
      traceId: sessionId,
      parentObservationId: rootSpanId,
      isRootObservation: false,
      type: "GENERATION",
      name: "codex.turn",
      startTime: tsIso,
      endTime: tsIso,
      model: turn.model,
      level: "DEFAULT",
      input: null,
      output: null,
      metadata: {
        "langfuse.observation.type": "GENERATION",
        "habaki.provider": "codex",
      },
      usage: turn.usage,
    });
  }

  const batchCounts = new Map<string, number>();
  for (const c of calls) {
    batchCounts.set(c.batchKey, (batchCounts.get(c.batchKey) ?? 0) + 1);
  }

  for (const c of calls) {
    const isParallel = (batchCounts.get(c.batchKey) ?? 0) > 1;
    observations.push({
      id: `tool-${c.callId}`,
      traceId: sessionId,
      parentObservationId: rootSpanId,
      type: "TOOL",
      name: c.name,
      startTime: c.startMs !== null ? new Date(c.startMs).toISOString() : null,
      endTime: c.endMs !== null ? new Date(c.endMs).toISOString() : null,
      level: c.isError ? "ERROR" : "DEFAULT",
      statusMessage: c.errorText,
      input: c.input,
      output: c.output,
      metadata: {
        "langfuse.observation.type": "TOOL",
        toolCallId: c.callId,
        turnIndex: c.turnIndex,
        ...(isParallel ? { parallelGroupId: c.batchKey } : {}),
        ...(c.isTruncated ? { "habaki.result_truncated": true } : {}),
      },
    });
  }

  return {
    bundle: {
      traceId: sessionId,
      sessionId,
      name: null,
      tags: ["codex"],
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

async function discoverJsonlFiles(
  rootPath: string,
  opts: { skipSubagentsDir?: boolean },
): Promise<Array<{ filePath: string; mtimeMs: number }>> {
  const resolved = path.resolve(rootPath);
  const st = await stat(resolved);
  if (st.isFile()) {
    return [{ filePath: resolved, mtimeMs: st.mtimeMs }];
  }

  const results: Array<{ filePath: string; mtimeMs: number }> = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (opts.skipSubagentsDir && ent.name === "subagents") continue;
        await walk(full);
      } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        try {
          const fst = await stat(full);
          results.push({ filePath: full, mtimeMs: fst.mtimeMs });
        } catch {
          // ignore unreadable or vanished file
        }
      }
    }
  };
  await walk(resolved);
  results.sort((a, b) => b.mtimeMs - a.mtimeMs || a.filePath.localeCompare(b.filePath));
  return results;
}

function parseJsonlLinesLenient(text: string): unknown[] {
  const out: unknown[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      out.push(parseJson(line));
    } catch {
      // Tolerate a single truncated trailing line in an active/flushed JSONL file
    }
  }
  return out;
}

export function expandLeadingTilde(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

async function resolveLocalSessionsRoot(
  kind: "claude_code" | "codex",
  explicitRoot: string | undefined,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const subdirName = kind === "claude_code" ? "projects" : "sessions";

  let candidate: string;
  if (explicitRoot && explicitRoot.trim()) {
    candidate = path.resolve(expandLeadingTilde(explicitRoot.trim()));
  } else if (kind === "claude_code") {
    const configDir = env["CLAUDE_CONFIG_DIR"]?.trim();
    candidate = configDir
      ? path.resolve(expandLeadingTilde(configDir))
      : path.join(os.homedir(), ".claude", "projects");
  } else {
    const codexHome = env["CODEX_HOME"]?.trim();
    candidate = codexHome
      ? path.resolve(expandLeadingTilde(codexHome))
      : path.join(os.homedir(), ".codex", "sessions");
  }

  // If the caller or env var pointed at a profile root (e.g. ~/.claude-work or $CLAUDE_CONFIG_DIR)
  // that contains a projects/ (or sessions/) directory, scope cleanly into it so sibling files
  // like history.jsonl are never mistaken for session transcripts.
  try {
    const st = await stat(candidate);
    if (st.isDirectory()) {
      const nested = path.join(candidate, subdirName);
      try {
        const nestedSt = await stat(nested);
        if (nestedSt.isDirectory()) {
          return nested;
        }
      } catch {
        // No nested projects/ or sessions/ directory; use candidate directly
      }
    }
  } catch {
    // Let discoverJsonlFiles report the missing-path error clearly
  }

  return candidate;
}

async function loadLocalAgentSessions(
  kind: "claude_code" | "codex",
  options: LocalAgentLoadOptions,
  config: HabakiConfig,
): Promise<LocalAgentLoadResult> {
  const nowMs = options.nowMs ?? Date.now();
  const limit = options.limit ?? 50;
  const sinceMs = parseSinceToMs(options.since, nowMs);
  const matchNeedle = options.match?.trim().toLowerCase();
  const sessionIdSet =
    options.sessionIds && options.sessionIds.length > 0 ? new Set(options.sessionIds) : undefined;

  const rootPath = await resolveLocalSessionsRoot(kind, options.rootPath, options.env ?? process.env);

  let files: Array<{ filePath: string; mtimeMs: number }>;
  try {
    files = await discoverJsonlFiles(rootPath, { skipSubagentsDir: kind === "claude_code" });
  } catch (err) {
    throw sessionsUnreadable(kind === "claude_code" ? "Claude Code" : "Codex CLI", rootPath, err);
  }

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
    if (records.length === 0) continue;
    if (kind === "claude_code" && !isClaudeCodeJsonlRecords(records)) continue;
    if (kind === "codex" && !isCodexJsonlRecords(records)) continue;

    const fallbackId = path.basename(f.filePath, ".jsonl");
    const parentSlug = path.basename(path.dirname(f.filePath));
    const parsed =
      kind === "claude_code"
        ? parseClaudeCodeRecords(records, fallbackId, parentSlug)
        : parseCodexRecords(records, fallbackId, parentSlug);

    if (sessionIdSet && !sessionIdSet.has(parsed.bundle.traceId)) continue;

    const activityMs = parsed.lastEventMs ?? f.mtimeMs;
    if (sinceMs !== undefined && activityMs < sinceMs) continue;
    // 60-second in-flight closure guard (prevents slicing active live sessions)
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

  return { traces, bundles, skippedInFlight, filesScanned, resolvedRootPath: rootPath };
}

/**
 * Strictly read-only, RAM-only loader for local Claude Code transcripts (`~/.claude/projects/`).
 */
export async function loadTracesFromClaudeCode(
  options: LocalAgentLoadOptions,
  config: HabakiConfig,
): Promise<LocalAgentLoadResult> {
  return loadLocalAgentSessions("claude_code", options, config);
}

/**
 * Strictly read-only, RAM-only loader for local OpenAI Codex CLI rollout logs (`~/.codex/sessions/`).
 */
export async function loadTracesFromCodex(
  options: LocalAgentLoadOptions,
  config: HabakiConfig,
): Promise<LocalAgentLoadResult> {
  return loadLocalAgentSessions("codex", options, config);
}
