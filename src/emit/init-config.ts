import { plural } from "../messages.js";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { HabakiConfig } from "../config.js";
import type { ScanReport } from "../ir/workflow.js";
import {
  buildPresetTools,
  detectPresetNamesFromReport,
  type AtomicPolicyPresetName,
  type PolicyPresetName,
} from "../presets.js";

export interface InitConfigOptions {
  report?: ScanReport;
  existing?: HabakiConfig;
  presets?: PolicyPresetName[];
  autoDetectPresets?: boolean;
}

export interface InitConfigResult {
  config: HabakiConfig;
  advisoryNotes: string[];
  appliedPresets: AtomicPolicyPresetName[];
  verifiedCount: number;
  unverifiedCount: number;
}

const ADVISORY_READ_TOOL_RE =
  /^(?:read|read_file|view|view_file|glob|grep|ls|list_dir|search_files|web_?search|web_?fetch|find_in_result|read_result)$|(?:^|[._:-])(?:get|list|search|query|fetch|read|describe|lookup|find|check|show|inspect|view)(?:$|[._:-])/i;
const ADVISORY_WRITE_TOOL_RE =
  /^(?:write|write_file|edit|edit_file|notebook_?edit|apply_patch|bash|shell|shell_call|shell_command|local_shell_call|exec|exec_command|run_command|run_shell|run_shell_command|run_terminal_cmd|write_stdin)$|^codemode:|(?:^|[._:-])(?:create|update|delete|remove|patch|post|send|put|upsert|insert|drop|modify|log|write|edit|publish|merge|close|approve|cancel)(?:$|[._:-])/i;

function inferAdvisorySideEffectHint(canonicalToolKey: string): string | null {
  if (canonicalToolKey.startsWith("cli:")) return null;
  if (ADVISORY_WRITE_TOOL_RE.test(canonicalToolKey)) {
    return 'likely mutating (advisory name heuristic) -> review and set sideEffect="mutating", verified=true if confirmed';
  }
  if (ADVISORY_READ_TOOL_RE.test(canonicalToolKey)) {
    return 'likely read_only (advisory name heuristic) -> review and set sideEffect="read_only", verified=true if confirmed pure';
  }
  return null;
}

/**
 * Builds a `habaki.config.json` from optional starter policy presets, an optional existing config,
 * and/or an observed `ScanReport`:
 * - Precedence: starter presets < existing config overrides (user policies are never overwritten).
 * - Observed report tools NOT covered by existing config or explicit presets ALWAYS default closed
 *   (`sideEffect: "unknown", verified: false`) with advisory review notes.
 */
export function buildInitConfig(options: InitConfigOptions): InitConfigResult {
  const { report, existing, presets = [], autoDetectPresets = false } = options;

  const requestedPresets: PolicyPresetName[] = [...presets];
  if (autoDetectPresets && report) {
    for (const detected of detectPresetNamesFromReport(report)) {
      if (!requestedPresets.includes(detected)) {
        requestedPresets.push(detected);
      }
    }
  }

  const { appliedPresets, tools: presetTools } =
    requestedPresets.length > 0
      ? buildPresetTools(requestedPresets)
      : { appliedPresets: [] as AtomicPolicyPresetName[], tools: {} as HabakiConfig["tools"] };

  // Precedence: presets first, then existing user overrides win
  const tools: HabakiConfig["tools"] = {
    ...presetTools,
    ...(existing?.tools ?? {}),
  };

  const advisoryNotes: string[] = [];

  if (report) {
    for (const tool of report.toolsObserved) {
      if (tools[tool.canonicalToolKey]) {
        continue;
      }
      // Strictly default-closed for every custom/unseen tool: verified MUST start as false
      const hasCliReadHint = tool.advisoryHints.some((h) => h.includes("allowlisted_read_only"));
      const hasMcpReadHint = tool.advisoryHints.some((h) => h.includes("readOnlyHint=true"));
      const hasTaintHint = tool.advisoryHints.some((h) => h.includes("taint_source"));

      tools[tool.canonicalToolKey] = {
        sideEffect: "unknown",
        verified: false,
        ...(hasTaintHint ? { taintSource: true } : {}),
      };

      if (tool.advisoryHints.length > 0) {
        advisoryNotes.push(
          `${tool.canonicalToolKey}: hints=[${tool.advisoryHints.join("; ")}]` +
            (hasCliReadHint || hasMcpReadHint
              ? ' -> review and set sideEffect="read_only", verified=true if confirmed pure'
              : ""),
        );
      } else {
        const nameHint = inferAdvisorySideEffectHint(tool.canonicalToolKey);
        advisoryNotes.push(
          nameHint
            ? `${tool.canonicalToolKey} (${plural(tool.callCount, "call")}): ${nameHint}`
            : `${tool.canonicalToolKey}: no advisory hints (${plural(tool.callCount, "call")}) -> classify sideEffect and set verified=true`,
        );
      }
    }
  }

  const sortedTools: HabakiConfig["tools"] = {};
  let verifiedCount = 0;
  let unverifiedCount = 0;
  for (const k of Object.keys(tools).sort()) {
    const entry = tools[k]!;
    sortedTools[k] = entry;
    if (entry.verified) verifiedCount++;
    else unverifiedCount++;
  }

  if (report?.summary.cost?.unpricedModels && report.summary.cost.unpricedModels.length > 0) {
    const existingPricing = existing?.pricing ?? {};
    for (const model of report.summary.cost.unpricedModels) {
      if (existingPricing[model]) continue;
      advisoryNotes.push(
        `unpriced model "${model}": add custom per-1M rates under "pricing.${model}" = { "inputPer1M": ..., "cachedInputPer1M": ..., "outputPer1M": ... }`,
      );
    }
  }

  const config: HabakiConfig = {
    version: 1,
    ...(existing?.workspaceRoot ? { workspaceRoot: existing.workspaceRoot } : {}),
    tools: sortedTools,
    ...(existing?.toolAliases ? { toolAliases: existing.toolAliases } : {}),
    ...(existing?.stripToolPrefixes ? { stripToolPrefixes: existing.stripToolPrefixes } : {}),
    ...(existing?.safeLiterals ? { safeLiterals: existing.safeLiterals } : {}),
    ...(existing?.bloat ? { bloat: existing.bloat } : {}),
    ...(existing?.pricing ? { pricing: existing.pricing } : {}),
  };

  return {
    config,
    advisoryNotes,
    appliedPresets,
    verifiedCount,
    unverifiedCount,
  };
}

/**
 * Scaffolds a minimal habaki.config.json containing ONLY the tools observed in `report.json`,
 * strictly preserving `verified: false` (default-closed) while returning advisory review notes.
 */
export function buildInitConfigFromReport(
  report: ScanReport,
  existing?: HabakiConfig,
): InitConfigResult {
  return buildInitConfig({ report, existing });
}

export async function writeInitConfig(
  config: HabakiConfig,
  outPath: string,
  options: { mergeInPlace?: boolean } = {},
): Promise<void> {
  const dir = path.dirname(outPath);
  if (dir && dir !== ".") {
    await mkdir(dir, { recursive: true });
  }
  await writeFile(outPath, JSON.stringify(config, null, 2) + "\n", {
    flag: options.mergeInPlace ? "w" : "wx",
  });
}
