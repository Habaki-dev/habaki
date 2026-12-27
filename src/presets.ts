import { plural } from "./messages.js";
import type { ToolPolicyEntry } from "./ir/trace.js";
import type { ScanReport, ScanSource } from "./ir/workflow.js";

export type AtomicPolicyPresetName =
  | "claude-code"
  | "codex"
  | "factory-droid"
  | "antigravity"
  | "cursor"
  | "gemini-cli"
  | "opencode"
  | "mcp-common";

export type PolicyPresetName = AtomicPolicyPresetName | "all";

export interface PolicyPresetDefinition {
  name: AtomicPolicyPresetName;
  description: string;
  tools: Record<string, ToolPolicyEntry>;
}

const RO: ToolPolicyEntry = { sideEffect: "read_only", verified: true };
const RO_TAINT: ToolPolicyEntry = { sideEffect: "read_only", verified: true, taintSource: true };
const MUT: ToolPolicyEntry = { sideEffect: "mutating", verified: true };

const SHARED_READ_ONLY_CLI_TOOLS: Record<string, ToolPolicyEntry> = {
  "cli:cat": { ...RO },
  "cli:find": { ...RO },
  "cli:gh:issue:list": { ...RO_TAINT },
  "cli:gh:issue:view": { ...RO_TAINT },
  "cli:gh:pr:checks": { ...RO },
  "cli:gh:pr:diff": { ...RO_TAINT },
  "cli:gh:pr:list": { ...RO_TAINT },
  "cli:gh:pr:view": { ...RO_TAINT },
  "cli:git:branch": { ...RO },
  "cli:git:diff": { ...RO },
  "cli:git:log": { ...RO },
  "cli:git:rev-parse": { ...RO },
  "cli:git:show": { ...RO },
  "cli:git:status": { ...RO },
  "cli:head": { ...RO },
  "cli:ls": { ...RO },
  "cli:pwd": { ...RO },
  "cli:rg": { ...RO },
  "cli:tail": { ...RO },
  "cli:wc": { ...RO },
};

export const POLICY_PRESETS: Record<AtomicPolicyPresetName, PolicyPresetDefinition> = {
  "claude-code": {
    name: "claude-code",
    description: "Claude Code built-in tools (Read, Grep, Glob, Edit, Write, Bash) and approved read-only commands",
    tools: {
      ...SHARED_READ_ONLY_CLI_TOOLS,
      AskUserQuestion: { ...RO },
      Bash: { ...MUT },
      CronCreate: { ...MUT },
      CronDelete: { ...MUT },
      CronList: { ...RO },
      Edit: { ...MUT },
      Glob: { ...RO },
      Grep: { ...RO },
      LS: { ...RO },
      ListMcpResourcesTool: { ...RO },
      MultiEdit: { ...MUT },
      NotebookEdit: { ...MUT },
      NotebookRead: { ...RO },
      Read: { ...RO },
      ReadMcpResourceTool: { ...RO_TAINT },
      RemoteTrigger: { ...MUT },
      SendMessage: { ...MUT },
      StructuredOutput: { ...RO },
      TaskGet: { ...RO },
      TaskList: { ...RO },
      TodoRead: { ...RO },
      TodoWrite: { ...MUT },
      ToolSearch: { ...RO },
      WebFetch: { ...RO_TAINT },
      WebSearch: { ...RO_TAINT },
      Write: { ...MUT },
    },
  },
  codex: {
    name: "codex",
    description: "OpenAI Codex CLI shell and Code Mode tools (exec_command, apply_patch, web__run) and approved read-only commands",
    tools: {
      ...SHARED_READ_ONLY_CLI_TOOLS,
      apply_patch: { ...MUT },
      "codemode:exec_command": { ...MUT },
      "codemode:web__run": { ...RO_TAINT },
      exec: { ...MUT },
      exec_command: { ...MUT },
      local_shell_call: { ...MUT },
      shell: { ...MUT },
      shell_call: { ...MUT },
      view_image: { ...RO },
      web__run: { ...RO_TAINT },
      write_stdin: { ...MUT },
    },
  },
  "factory-droid": {
    name: "factory-droid",
    description: "Factory Droid built-in tools (Read, Grep, Glob, LS, Create, Edit, Execute, Script) and approved read-only commands",
    tools: {
      ...SHARED_READ_ONLY_CLI_TOOLS,
      AskUser: { ...RO },
      Create: { ...MUT },
      Edit: { ...MUT },
      Execute: { ...MUT },
      FetchUrl: { ...RO_TAINT },
      Glob: { ...RO },
      Grep: { ...RO },
      LS: { ...RO },
      MultiEdit: { ...MUT },
      Read: { ...RO },
      Script: { ...MUT },
      TodoWrite: { ...MUT },
      ToolSearch: { ...RO },
      WaitForScript: { ...RO },
      WebSearch: { ...RO_TAINT },
    },
  },
  antigravity: {
    name: "antigravity",
    description: "Google Antigravity built-in tools (read_file, edit_file, write_file, run_command, search_web) and approved read-only commands",
    tools: {
      ...SHARED_READ_ONLY_CLI_TOOLS,
      ask_question: { ...RO },
      edit_file: { ...MUT },
      list_resources: { ...RO },
      manage_task: { ...RO },
      read_file: { ...RO },
      read_resource: { ...RO_TAINT },
      run_command: { ...MUT },
      search_web: { ...RO_TAINT },
      update_focus: { ...RO },
      update_steps: { ...RO },
      write_file: { ...MUT },
    },
  },
  cursor: {
    name: "cursor",
    description: "Cursor Composer / Agent tools (read_file, codebase_search, edit_file, run_terminal_cmd)",
    tools: {
      ...SHARED_READ_ONLY_CLI_TOOLS,
      codebase_search: { ...RO },
      delete_file: { ...MUT },
      edit_file: { ...MUT },
      file_search: { ...RO },
      grep_search: { ...RO },
      list_dir: { ...RO },
      read_file: { ...RO },
      read_lints: { ...RO },
      reapply: { ...MUT },
      run_terminal_cmd: { ...MUT },
      search_replace: { ...MUT },
      web_search: { ...RO_TAINT },
      write_file: { ...MUT },
    },
  },
  "gemini-cli": {
    name: "gemini-cli",
    description: "Gemini CLI built-in tools (read_file, glob, search_file_content, replace, run_shell_command)",
    tools: {
      ...SHARED_READ_ONLY_CLI_TOOLS,
      glob: { ...RO },
      google_web_search: { ...RO_TAINT },
      list_directory: { ...RO },
      read_file: { ...RO },
      read_many_files: { ...RO },
      replace: { ...MUT },
      run_shell_command: { ...MUT },
      search_file_content: { ...RO },
      web_fetch: { ...RO_TAINT },
      write_file: { ...MUT },
    },
  },
  opencode: {
    name: "opencode",
    description: "OpenCode built-in tools (read, glob, grep, list, edit, write, bash, patch)",
    tools: {
      ...SHARED_READ_ONLY_CLI_TOOLS,
      bash: { ...MUT },
      edit: { ...MUT },
      glob: { ...RO },
      grep: { ...RO },
      list: { ...RO },
      patch: { ...MUT },
      read: { ...RO },
      webfetch: { ...RO_TAINT },
      write: { ...MUT },
    },
  },
  "mcp-common": {
    name: "mcp-common",
    description: "MCP tools for common services (GitHub, Linear, Slack, Notion, Context7, Playwright, PostgreSQL, SQLite)",
    tools: {
      // GitHub MCP
      github_create_issue: { ...MUT },
      github_create_pull_request: { ...MUT },
      github_get_file_contents: { ...RO_TAINT },
      github_get_issue: { ...RO_TAINT },
      github_get_pull_request: { ...RO_TAINT },
      github_list_issues: { ...RO_TAINT },
      github_list_pull_requests: { ...RO_TAINT },
      github_merge_pull_request: { ...MUT },
      github_search_code: { ...RO_TAINT },
      mcp__github__create_issue: { ...MUT },
      mcp__github__create_pull_request: { ...MUT },
      mcp__github__get_file_contents: { ...RO_TAINT },
      mcp__github__get_issue: { ...RO_TAINT },
      mcp__github__get_pull_request: { ...RO_TAINT },
      mcp__github__list_issues: { ...RO_TAINT },
      mcp__github__list_pull_requests: { ...RO_TAINT },
      mcp__github__search_code: { ...RO_TAINT },
      // Linear MCP
      mcp__claude_ai_Linear__get_issue: { ...RO_TAINT },
      mcp__claude_ai_Linear__list_issues: { ...RO_TAINT },
      mcp__claude_ai_Linear__save_comment: { ...MUT },
      mcp__claude_ai_Linear__save_issue: { ...MUT },
      mcp__linear__create_issue: { ...MUT },
      mcp__linear__get_issue: { ...RO_TAINT },
      mcp__linear__list_issues: { ...RO_TAINT },
      mcp__linear__list_projects: { ...RO },
      mcp__linear__save_issue: { ...MUT },
      // Slack MCP
      mcp__slack__post_message: { ...MUT },
      mcp__slack__slack_send_message: { ...MUT },
      slack_conversations_history: { ...RO_TAINT },
      slack_conversations_replies: { ...RO_TAINT },
      slack_conversations_search_messages: { ...RO_TAINT },
      slack_list_channels: { ...RO },
      slack_post_message: { ...MUT },
      slack_send_message: { ...MUT },
      // Notion MCP
      "notion-fetch": { ...RO_TAINT },
      "notion-search": { ...RO_TAINT },
      "notion-create-pages": { ...MUT },
      "notion-update-page": { ...MUT },
      // Context7 / Docs MCP
      "mcp__context7__query-docs": { ...RO_TAINT },
      mcp__context7__query_docs: { ...RO_TAINT },
      "mcp__context7__resolve-library-id": { ...RO },
      mcp__context7__resolve_library_id: { ...RO },
      // Playwright MCP
      mcp__playwright__browser_click: { ...MUT },
      mcp__playwright__browser_console_messages: { ...RO_TAINT },
      mcp__playwright__browser_evaluate: { ...MUT },
      mcp__playwright__browser_navigate: { ...MUT },
      mcp__playwright__browser_network_requests: { ...RO_TAINT },
      mcp__playwright__browser_snapshot: { ...RO_TAINT },
      mcp__playwright__browser_take_screenshot: { ...RO },
      mcp__playwright__browser_type: { ...MUT },
      // Database / Filesystem MCP
      postgres_query: { ...RO },
      read_text_file: { ...RO },
      sqlite_read_query: { ...RO },
      sqlite_write_query: { ...MUT },
    },
  },
};

export const ATOMIC_POLICY_PRESET_NAMES: readonly AtomicPolicyPresetName[] = [
  "claude-code",
  "codex",
  "factory-droid",
  "antigravity",
  "cursor",
  "gemini-cli",
  "opencode",
  "mcp-common",
];

export const POLICY_PRESET_NAMES: readonly PolicyPresetName[] = [
  ...ATOMIC_POLICY_PRESET_NAMES,
  "all",
];

const SOURCE_TO_PRESET: Partial<Record<ScanSource, AtomicPolicyPresetName>> = {
  claude_code: "claude-code",
  codex: "codex",
  factory_droid: "factory-droid",
  antigravity: "antigravity",
  cursor: "cursor",
  gemini_cli: "gemini-cli",
  opencode: "opencode",
};

export function presetForScanSource(source: ScanSource): AtomicPolicyPresetName | undefined {
  return SOURCE_TO_PRESET[source];
}

export function parsePresetNames(raw: string): PolicyPresetName[] {
  const tokens = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (tokens.length === 0) {
    throw new Error(`Empty --preset value. Valid presets: ${POLICY_PRESET_NAMES.join(", ")}, auto.`);
  }
  const valid = new Set<string>(POLICY_PRESET_NAMES);
  const out: PolicyPresetName[] = [];
  for (const tok of tokens) {
    if (!valid.has(tok)) {
      throw new Error(
        `Unknown preset "${tok}". Valid presets: ${POLICY_PRESET_NAMES.join(", ")}, or "auto" (with --from-report).`,
      );
    }
    if (!out.includes(tok as PolicyPresetName)) {
      out.push(tok as PolicyPresetName);
    }
  }
  return out;
}

/**
 * Infers matching starter presets from a ScanReport's source and observed tool keys.
 */
export function detectPresetNamesFromReport(report: ScanReport): AtomicPolicyPresetName[] {
  const detected = new Set<AtomicPolicyPresetName>();
  const bySource = SOURCE_TO_PRESET[report.source];
  if (bySource) detected.add(bySource);

  if (report.summary.byAgentSource && report.summary.byAgentSource.length > 0) {
    for (const entry of report.summary.byAgentSource) {
      const p = SOURCE_TO_PRESET[entry.source];
      if (p) detected.add(p);
    }
  }

  const observedKeys = new Set(report.toolsObserved.map((t) => t.canonicalToolKey));
  // Detect agent presets by distinctive tool keys when scanning --file or --langfuse exports
  if (!bySource && detected.size === 0) {
    for (const presetName of [
      "claude-code",
      "codex",
      "factory-droid",
      "antigravity",
      "cursor",
      "gemini-cli",
      "opencode",
    ] as const) {
      const def = POLICY_PRESETS[presetName];
      let distinctiveHits = 0;
      for (const k of Object.keys(def.tools)) {
        if (k.startsWith("cli:")) continue;
        if (observedKeys.has(k)) distinctiveHits++;
      }
      if (distinctiveHits >= 2) {
        detected.add(presetName);
      }
    }
  }

  // Add mcp-common whenever any observed key overlaps with mcp-common
  const mcpTools = POLICY_PRESETS["mcp-common"].tools;
  for (const key of observedKeys) {
    if (Object.prototype.hasOwnProperty.call(mcpTools, key)) {
      detected.add("mcp-common");
      break;
    }
  }

  return [...detected];
}

function mergePresetEntryFailClosed(a: ToolPolicyEntry, b: ToolPolicyEntry): ToolPolicyEntry {
  const sideEffect: ToolPolicyEntry["sideEffect"] =
    a.sideEffect === "mutating" || b.sideEffect === "mutating"
      ? "mutating"
      : a.sideEffect === "unknown" || b.sideEffect === "unknown"
        ? "unknown"
        : "read_only";
  const taintSource = a.taintSource || b.taintSource ? true : undefined;
  return {
    sideEffect,
    verified: a.verified && b.verified,
    ...(taintSource ? { taintSource } : {}),
  };
}

/**
 * Expands and merges one or more preset names into a sorted tool policy map (fail-closed on collisions).
 */
export function buildPresetTools(presetNames: readonly PolicyPresetName[]): {
  appliedPresets: AtomicPolicyPresetName[];
  tools: Record<string, ToolPolicyEntry>;
} {
  const expanded = new Set<AtomicPolicyPresetName>();
  for (const name of presetNames) {
    if (name === "all") {
      for (const atom of ATOMIC_POLICY_PRESET_NAMES) expanded.add(atom);
    } else {
      expanded.add(name);
    }
  }

  const appliedPresets = [...expanded];
  const merged: Record<string, ToolPolicyEntry> = {};
  for (const name of appliedPresets) {
    const def = POLICY_PRESETS[name];
    for (const [toolKey, entry] of Object.entries(def.tools)) {
      const prev = merged[toolKey];
      merged[toolKey] = prev ? mergePresetEntryFailClosed(prev, entry) : { ...entry };
    }
  }

  const sorted: Record<string, ToolPolicyEntry> = {};
  for (const key of Object.keys(merged).sort()) {
    sorted[key] = merged[key]!;
  }
  return { appliedPresets, tools: sorted };
}

export function formatPresetList(): string {
  const lines: string[] = [
    "Built-in Tool Policy Presets (`habaki init --preset <name>`):",
    "",
  ];
  for (const name of ATOMIC_POLICY_PRESET_NAMES) {
    const def = POLICY_PRESETS[name];
    const entries = Object.values(def.tools);
    const readCount = entries.filter((e) => e.sideEffect === "read_only").length;
    const mutCount = entries.filter((e) => e.sideEffect === "mutating").length;
    lines.push(`  - ${name.padEnd(12)} ${plural(entries.length, "tool")} (${readCount} read_only, ${mutCount} mutating): ${def.description}`);
  }
  lines.push(`  - ${"all".padEnd(12)} Merges all built-in presets above (fail-closed on conflicts).`);
  lines.push(`  - ${"auto".padEnd(12)} Auto-detects matching preset(s) from --from-report <report.json>.`);
  lines.push("");
  lines.push("Note: Presets only classify known built-in tools. Any custom/unseen tools in a report always default to verified: false.");
  return lines.join("\n");
}
