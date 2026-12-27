import { stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describeConfigProblem, emptyConfig, readHabakiConfig } from "../config.js";
import {
  loadTracesFromCursor,
  loadTracesFromGeminiCli,
  loadTracesFromOpenCode,
} from "../ingest/extra-local-agents.js";
import {
  loadTracesFromAntigravity,
  loadTracesFromFactoryDroid,
} from "../ingest/factory-antigravity.js";
import {
  loadTracesFromClaudeCode,
  loadTracesFromCodex,
  parseSinceToMs,
  type LocalAgentLoadOptions,
  type LocalAgentLoadResult,
} from "../ingest/local-agents.js";
import type { LocalAgentSource } from "../ingest/local-all.js";
import { describeError } from "../messages.js";
import { HABAKI_VERSION } from "../version.js";

export interface DoctorAgentCheck {
  source: LocalAgentSource;
  label: string;
  cliFlag: string;
  envVar: string;
  resolvedPath: string;
  found: boolean;
  recentSessions: number;
  inFlightSessions: number;
}

export interface DoctorReport {
  since: string;
  nodeVersion: string;
  platform: NodeJS.Platform;
  cwdConfigPath: string | null;
  /** Why the config can't be used. Commands that read it stop with this reason. */
  configError?: string;
  /** Settings in the config that have no effect. */
  configWarnings?: string[];
  agents: DoctorAgentCheck[];
}

interface AgentSpec {
  source: LocalAgentSource;
  label: string;
  cliFlag: string;
  envVar: string;
  defaultPath: (env: NodeJS.ProcessEnv) => string;
  loader: (opts: LocalAgentLoadOptions, config: ReturnType<typeof emptyConfig>) => Promise<LocalAgentLoadResult>;
}

const SESSION_LIMIT = 25;
const AGENT_SPECS: AgentSpec[] = [
  {
    source: "claude_code",
    label: "Claude Code",
    cliFlag: "--claude-code",
    envVar: "CLAUDE_CONFIG_DIR",
    defaultPath: (env) =>
      env.CLAUDE_CONFIG_DIR?.trim()
        ? path.resolve(env.CLAUDE_CONFIG_DIR.trim(), "projects")
        : path.join(os.homedir(), ".claude", "projects"),
    loader: loadTracesFromClaudeCode,
  },
  {
    source: "factory_droid",
    label: "Factory Droid",
    cliFlag: "--factory-droid",
    envVar: "FACTORY_HOME",
    defaultPath: (env) =>
      env.FACTORY_HOME?.trim()
        ? path.resolve(env.FACTORY_HOME.trim(), "sessions")
        : path.join(os.homedir(), ".factory", "sessions"),
    loader: loadTracesFromFactoryDroid,
  },
  {
    source: "antigravity",
    label: "Antigravity",
    cliFlag: "--antigravity",
    envVar: "ANTIGRAVITY_HOME",
    defaultPath: (env) =>
      env.ANTIGRAVITY_HOME?.trim()
        ? path.resolve(env.ANTIGRAVITY_HOME.trim(), "brain")
        : path.join(os.homedir(), ".gemini", "antigravity", "brain"),
    loader: loadTracesFromAntigravity,
  },
  {
    source: "codex",
    label: "Codex CLI",
    cliFlag: "--codex",
    envVar: "CODEX_HOME",
    defaultPath: (env) =>
      env.CODEX_HOME?.trim()
        ? path.resolve(env.CODEX_HOME.trim(), "sessions")
        : path.join(os.homedir(), ".codex", "sessions"),
    loader: loadTracesFromCodex,
  },
  {
    source: "opencode",
    label: "OpenCode",
    cliFlag: "--opencode",
    envVar: "XDG_DATA_HOME",
    defaultPath: (env) =>
      env.XDG_DATA_HOME?.trim()
        ? path.resolve(env.XDG_DATA_HOME.trim(), "opencode")
        : path.join(os.homedir(), ".local", "share", "opencode"),
    loader: loadTracesFromOpenCode,
  },
  {
    source: "gemini_cli",
    label: "Gemini CLI",
    cliFlag: "--gemini-cli",
    envVar: "GEMINI_CLI_HOME",
    defaultPath: (env) =>
      env.GEMINI_CLI_HOME?.trim()
        ? path.resolve(env.GEMINI_CLI_HOME.trim(), "tmp")
        : path.join(os.homedir(), ".gemini", "tmp"),
    loader: loadTracesFromGeminiCli,
  },
  {
    source: "cursor",
    label: "Cursor",
    cliFlag: "--cursor",
    envVar: "CURSOR_DATA_DIR",
    defaultPath: (env) =>
      env.CURSOR_DATA_DIR?.trim()
        ? path.resolve(env.CURSOR_DATA_DIR.trim())
        : process.platform === "darwin"
          ? path.join(os.homedir(), "Library", "Application Support", "Cursor", "User", "globalStorage", "state.vscdb")
          : path.join(os.homedir(), ".config", "Cursor", "User", "globalStorage", "state.vscdb"),
    loader: loadTracesFromCursor,
  },
];

function shortenHome(p: string): string {
  const home = os.homedir();
  return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
}

function ansiWrap(text: string, code: string, enabled: boolean): string {
  return enabled ? `\x1b[${code}m${text}\x1b[0m` : text;
}

/**
 * Strictly read-only, zero-socket check of installed local coding agent session stores,
 * workspace config, and Node runtime readiness. Never prints raw session contents or PII.
 */
export async function runDoctorCheck(opts?: {
  since?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}): Promise<DoctorReport> {
  const env = opts?.env ?? process.env;
  const cwd = opts?.cwd ?? process.cwd();
  const since = opts?.since?.trim() || "14d";
  parseSinceToMs(since, Date.now());
  const cfg = emptyConfig();

  let cwdConfigPath: string | null = null;
  let configError: string | undefined;
  let configWarnings: string[] | undefined;
  try {
    const candidate = path.join(cwd, "habaki.config.json");
    if ((await stat(candidate)).isFile()) {
      cwdConfigPath = candidate;
    }
  } catch {
    // No workspace config present
  }
  if (cwdConfigPath) {
    try {
      const { ignored } = await readHabakiConfig(cwdConfigPath);
      if (ignored.length) configWarnings = ignored;
    } catch (error) {
      configError = describeConfigProblem(error) ??
        (error instanceof Error && error.message.startsWith("Invalid JSON") ? "It isn't valid JSON." : "It can't be read. Check its permissions.");
    }
  }

  const agents: DoctorAgentCheck[] = [];
  for (const spec of AGENT_SPECS) {
    const fallbackPath = spec.defaultPath(env);
    try {
      const res = await spec.loader({ since, limit: SESSION_LIMIT, env }, cfg);
      agents.push({
        source: spec.source,
        label: spec.label,
        cliFlag: spec.cliFlag,
        envVar: spec.envVar,
        resolvedPath: res.resolvedRootPath || fallbackPath,
        found: true,
        recentSessions: res.traces.length,
        inFlightSessions: res.skippedInFlight,
      });
    } catch {
      agents.push({
        source: spec.source,
        label: spec.label,
        cliFlag: spec.cliFlag,
        envVar: spec.envVar,
        resolvedPath: fallbackPath,
        found: false,
        recentSessions: 0,
        inFlightSessions: 0,
      });
    }
  }

  return {
    since,
    nodeVersion: process.version,
    platform: process.platform,
    cwdConfigPath,
    ...(configError ? { configError } : {}),
    ...(configWarnings ? { configWarnings } : {}),
    agents,
  };
}

export function formatDoctorReport(report: DoctorReport, opts?: { color?: boolean }): string {
  const color = opts?.color === true;
  const bold = (t: string) => ansiWrap(t, "1", color);
  const dim = (t: string) => ansiWrap(t, "2", color);
  const cyan = (t: string) => ansiWrap(t, "36", color);
  const green = (t: string) => ansiWrap(t, "32", color);
  const yellow = (t: string) => ansiWrap(t, "33", color);

  const lines: string[] = [];
  lines.push(
    `${bold(`habaki v${HABAKI_VERSION}`)}  ${dim("·")}  ${bold("Local Environment Check")} ${dim("(offline · read-only)")}`,
  );
  lines.push(dim("─".repeat(68)));

  const foundCount = report.agents.filter((a) => a.found).length;
  const totalRecent = report.agents.reduce((acc, a) => acc + a.recentSessions, 0);
  const capped = report.agents.some(a => a.recentSessions >= SESSION_LIMIT);
  lines.push(
    `${dim("Runtime")}   Node ${report.nodeVersion} (${report.platform})  ${dim("·")}  ${foundCount}/${report.agents.length} local agents detected (${totalRecent}${capped ? "+" : ""} recent sessions)`,
  );
  lines.push(
    `${dim("Config")}    ${
      report.cwdConfigPath
        ? (report.configError ? yellow("invalid") : green("found")) + ` ${dim(shortenHome(report.cwdConfigPath))}`
        : dim('none in CWD, run "habaki scan --out report.json" then "habaki init --preset auto --from-report report.json"')
    }`,
  );
  if (report.configError) lines.push(`          ${report.configError} Until it is fixed, scan and check stop with an error unless you pass --no-config.`);
  for (const warning of report.configWarnings ?? []) lines.push(`          habaki ${warning}`);

  lines.push("");
  const window = /^\d+[smhdw]$/i.test(report.since) ? "last " : "since ";
  lines.push(bold(`Local Coding Agents (${window}${report.since})`));
  for (const a of report.agents) {
    const icon = a.found ? green("✓") : dim("○");
    const name = a.label.padEnd(15);
    const status = a.found
      ? a.recentSessions > 0
        ? green(`${a.recentSessions}${a.recentSessions >= SESSION_LIMIT ? "+" : ""} sess`.padEnd(11))
        : yellow("0 recent   ")
      : dim("not found  ");
    const inFlightNote = a.inFlightSessions > 0 ? dim(` (+${a.inFlightSessions} live)`) : "";
    const pathText = dim(shortenHome(a.resolvedPath));
    lines.push(`  ${icon} ${name} ${status} ${pathText}${inFlightNote}`);
  }

  lines.push("");
  lines.push(bold("Tips"));
  if (foundCount > 0 && totalRecent > 0) {
    lines.push(`  • Scan and open the report       ${cyan("habaki --open")}`);
  } else {
    lines.push(`  • Try bundled clean-room sample  ${cyan("habaki demo --open")}`);
  }
  lines.push(
    `  • Custom profile directory?      ${cyan("habaki scan --claude-code --sessions-dir ~/.claude-work --open")}`,
  );
  lines.push(
    `  • Supported env overrides        ${dim(report.agents.map(a => a.envVar).join(" · "))}`,
  );

  return lines.join("\n");
}
