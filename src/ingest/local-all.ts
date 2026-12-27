import { splitWeeks, weeklyLoadOptions } from "./weekly.js";
import type { HabakiConfig } from "../config.js";
import type { NormalizedTrace } from "../ir/trace.js";
import {
  loadTracesFromCursor,
  loadTracesFromGeminiCli,
  loadTracesFromOpenCode,
} from "./extra-local-agents.js";
import {
  loadTracesFromAntigravity,
  loadTracesFromFactoryDroid,
} from "./factory-antigravity.js";
import { loadTracesFromClaudeCode, loadTracesFromCodex, parseSinceToMs, type LocalAgentLoadOptions } from "./local-agents.js";

export type LocalAgentSource =
  | "claude_code"
  | "codex"
  | "factory_droid"
  | "antigravity"
  | "gemini_cli"
  | "opencode"
  | "cursor";

export const ALL_LOCAL_AGENT_SOURCES: readonly LocalAgentSource[] = [
  "claude_code",
  "codex",
  "factory_droid",
  "antigravity",
  "gemini_cli",
  "opencode",
  "cursor",
];

const AGENT_CLI_ALIASES: Record<string, LocalAgentSource> = {
  "claude-code": "claude_code",
  claude_code: "claude_code",
  claude: "claude_code",
  codex: "codex",
  "factory-droid": "factory_droid",
  factory_droid: "factory_droid",
  droid: "factory_droid",
  factory: "factory_droid",
  antigravity: "antigravity",
  agy: "antigravity",
  "gemini-cli": "gemini_cli",
  gemini_cli: "gemini_cli",
  gemini: "gemini_cli",
  opencode: "opencode",
  cursor: "cursor",
};

export function parseLocalAgentList(raw: string): LocalAgentSource[] {
  const tokens = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (tokens.length === 0) {
    throw new Error(
      "Empty --agents value. Valid agents: claude-code, codex, factory-droid, antigravity, gemini-cli, opencode, cursor.",
    );
  }
  const out: LocalAgentSource[] = [];
  for (const tok of tokens) {
    const mapped = AGENT_CLI_ALIASES[tok];
    if (!mapped) {
      throw new Error(
        `Unknown agent "${tok}" in --agents. Valid agents: claude-code, codex, factory-droid, antigravity, gemini-cli, opencode, cursor.`,
      );
    }
    if (!out.includes(mapped)) out.push(mapped);
  }
  return out;
}

export interface AllLocalAgentsLoadOptions {
  agents?: LocalAgentSource[];
  /** Optional per-agent root path overrides (mainly for custom profiles or tests). */
  rootOverrides?: Partial<Record<LocalAgentSource, string>>;
  since?: string;
  limit?: number;
  match?: string;
  sessionIds?: string[];
  nowMs?: number;
  /** Sample independently per week before the round-robin merge. */
  weeklyEnd?: number;
  onExcluded?: () => void;
  checkOverflow?: boolean;
}

export interface AllLocalAgentsLoadResult {
  traces: NormalizedTrace[];
  skippedInFlight: number;
  probedAgents: LocalAgentSource[];
  currentCapped: boolean;
  previousCapped: boolean;
  loadedByAgent: Partial<Record<LocalAgentSource, number>>;
}

const LOADER_BY_AGENT: Record<
  LocalAgentSource,
  (opts: LocalAgentLoadOptions, config: HabakiConfig) => Promise<{ traces: NormalizedTrace[]; skippedInFlight: number }>
> = {
  claude_code: loadTracesFromClaudeCode,
  codex: loadTracesFromCodex,
  factory_droid: loadTracesFromFactoryDroid,
  antigravity: loadTracesFromAntigravity,
  gemini_cli: loadTracesFromGeminiCli,
  opencode: loadTracesFromOpenCode,
  cursor: loadTracesFromCursor,
};

/**
 * Strictly read-only, RAM-only, zero-socket unified scanner across all installed local coding agents
 * (Claude Code, Codex CLI, Gemini CLI, OpenCode, Cursor). Uninstalled/empty agents are skipped cleanly.
 */
export async function loadTracesFromAllLocalAgents(
  options: AllLocalAgentsLoadOptions,
  config: HabakiConfig,
): Promise<AllLocalAgentsLoadResult> {
  const agents = options.agents && options.agents.length > 0 ? options.agents : [...ALL_LOCAL_AGENT_SOURCES];
  // Each loader checks this too, but an agent that fails to load is skipped below.
  parseSinceToMs(options.since, options.nowMs ?? Date.now());
  const limit = options.limit ?? 1500;
  const quota =
    options.checkOverflow || options.weeklyEnd !== undefined
      ? Number.isFinite(limit)
        ? limit + 1
        : Number.POSITIVE_INFINITY
      : limit;
  const perAgentLimit = Number.isFinite(quota) ? Math.max(10, quota) : Number.POSITIVE_INFINITY;

  const previousBuckets = new Map<LocalAgentSource, NormalizedTrace[]>();
  const byAgentBuckets = new Map<LocalAgentSource, NormalizedTrace[]>();
  let skippedInFlight = 0;
  const loadedByAgent: Partial<Record<LocalAgentSource, number>> = {};

  for (const agent of agents) {
    const loader = LOADER_BY_AGENT[agent];
    try {
      const res = await loader(
        {
          rootPath: options.rootOverrides?.[agent],
          since: options.since,
          ...(options.weeklyEnd === undefined ? { limit: perAgentLimit }
            : weeklyLoadOptions(options.weeklyEnd, quota, options.onExcluded ?? (() => {}))),
          match: options.match,
          sessionIds: options.sessionIds,
          nowMs: options.nowMs,
        },
        config,
      );
      skippedInFlight += res.skippedInFlight;
      if (res.traces.length > 0) {
        const tagged = res.traces
          .map((tr) => ({
            ...tr,
            agentSource: agent,
            ...(!tr.backendPath ? { backendPath: agent } : {}),
          }))
          .sort((a, b) => b.startedAt.localeCompare(a.startedAt) || a.traceId.localeCompare(b.traceId));
        if (options.weeklyEnd === undefined) byAgentBuckets.set(agent, tagged);
        else {
          const weeks = splitWeeks(tagged, options.weeklyEnd);
          byAgentBuckets.set(agent, weeks.current);
          previousBuckets.set(agent, weeks.previous);
        }
      }
    } catch {
      // Agent not installed or inaccessible in this environment -> skip gracefully
    }
  }

  const current = selectFairShare(agents, byAgentBuckets, quota);
  const previous = selectFairShare(agents, previousBuckets, quota);
  const selected = [...current.slice(0, limit), ...previous.slice(0, limit)];
  for (const tr of selected) {
    const agent = tr.agentSource as LocalAgentSource;
    loadedByAgent[agent] = (loadedByAgent[agent] ?? 0) + 1;
  }
  selected.sort((a, b) => b.startedAt.localeCompare(a.startedAt) || a.traceId.localeCompare(b.traceId));
  return {
    traces: selected,
    currentCapped: current.length > limit,
    previousCapped: previous.length > limit,
    skippedInFlight,
    probedAgents: agents,
    loadedByAgent,
  };
}

function selectFairShare(
  agents: LocalAgentSource[], byAgentBuckets: Map<LocalAgentSource, NormalizedTrace[]>,
  limit: number,
): NormalizedTrace[] {
  // Fair-share round-robin selection across active agents so one high-volume agent
  // (e.g. Claude Code) cannot crowd out secondary agents (e.g. Codex, Cursor, Gemini)
  // under the global --limit cap, while still backfilling unused slots by recency.
  const selected: NormalizedTrace[] = [];
  const cursors = new Map<LocalAgentSource, number>();
  const activeAgents = agents.filter((a) => (byAgentBuckets.get(a)?.length ?? 0) > 0);
  for (const a of activeAgents) cursors.set(a, 0);

  while (selected.length < limit) {
    let pickedAny = false;
    for (const a of activeAgents) {
      if (selected.length >= limit) break;
      const bucket = byAgentBuckets.get(a)!;
      const idx = cursors.get(a)!;
      if (idx < bucket.length) {
        selected.push(bucket[idx]!);
        cursors.set(a, idx + 1);
        pickedAny = true;
      }
    }
    if (!pickedAny) break;
  }

  return selected;
}
