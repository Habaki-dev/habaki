import { exploratoryReasons, errorLabel, findingTitles, tierReason, tierTitles, shortToolName } from "./labels.js";
import { plural, quoteArg, readJsonInput } from "../messages.js";
import { writePrivateJson } from "../private-file.js";
import { printable } from "../safe-text.js";
import { formatUsd, formatPricingCoverage } from "../analyze/cost.js";
import type { ArgBindingReport, ClusterReport, ScanReport } from "../ir/workflow.js";
import { startSteps } from "../next-steps.js";
import { HABAKI_VERSION } from "../version.js";
import { buildExecutiveBrief } from "./brief.js";
import { findReportProblem } from "../ir/report-schema.js";

function efficiencyLine(summary: ScanReport["summary"]): string {
  const e = summary.efficiency;
  if (!e) return summary.cost?.usdPerPricedSession == null ? "" :
    `Unit cost ${formatUsd(summary.cost.usdPerPricedSession)} per priced session`;
  const coverage = e.pricedTokenPct == null ? "no measured usage" : formatPricingCoverage(e.pricedTokenPct) + " of tokens priced";
  return `Outcomes  ${e.succeeded}/${e.eligible} completed · ${e.failed} failed · ${e.unverified} unverified\n` +
    `Unit cost ${formatUsd(e.usdPerCompletion)} per completion · ${formatUsd(e.estimatedTotalUsd)} across eligible attempts · ${coverage}` +
    (e.unmeteredTurns ? ` · ${e.unmeteredTurns} turns with incomplete usage` : "");
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatMs(ms: number | null): string {
  if (ms === null) return "n/a";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)}s`;
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 3600) {
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return s > 0 ? `${m}m ${s}s` : `${m}m`;
  }
  const h = Math.floor(totalSec / 3600);
  const m = Math.round((totalSec % 3600) / 60);
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

function formatSkeletonPreview(skeleton: string[], clusterId: string): string {
  if (skeleton.length <= 14) {
    return skeleton.join(" -> ");
  }
  // Run-length compress consecutive identical steps for terminal readability
  const runs: Array<{ token: string; count: number }> = [];
  for (const tok of skeleton) {
    const prev = runs[runs.length - 1];
    if (prev && prev.token === tok) {
      prev.count++;
    } else {
      runs.push({ token: tok, count: 1 });
    }
  }
  const fmtRun = (r: { token: string; count: number }): string =>
    r.count > 1 ? `${r.token}×${r.count}` : r.token;

  if (runs.length <= 12) {
    return `${runs.map(fmtRun).join(" -> ")} [${plural(skeleton.length, "step")}]`;
  }
  const head = runs.slice(0, 7);
  const tail = runs.slice(-3);
  const omittedSteps = runs.slice(7, -3).reduce((acc, r) => acc + r.count, 0);
  return (
    `${head.map(fmtRun).join(" -> ")} -> ... (+${omittedSteps} steps) -> ${tail.map(fmtRun).join(" -> ")} ` +
    `[${plural(skeleton.length, "step")} total; run "habaki inspect ${clusterId}" for full flow]`
  );
}

export async function writeScanReport(report: ScanReport, outPath: string): Promise<void> {
  await writePrivateJson(outPath, report);
}

export async function readScanReport(reportPath: string): Promise<ScanReport> {
  const parsed = await readJsonInput(reportPath, "scan report") as Partial<ScanReport> | null;
  if (parsed?.schemaVersion !== 1 || !Array.isArray(parsed.clusters) || !Array.isArray(parsed.toolsObserved)) {
    throw new Error(`Invalid scan report in "${reportPath}". Expected schema version 1. Generate a report with "habaki scan --out report.json".`);
  }
  const problem = findReportProblem(parsed);
  if (problem) {
    throw new Error(
      `Invalid scan report in "${reportPath}". ${problem} The file may have been edited. Generate it again with "habaki scan --out report.json".`,
    );
  }
  // Fields added after version 0.1 of the report.
  const report = parsed as ScanReport;
  report.toolReliabilityHotspots ??= [];
  for (const c of report.clusters) c.latency.projectionMode ??= "parallel_dag";
  return report;
}

export function findCluster(report: ScanReport, clusterId: string): ClusterReport {
  const match = report.clusters.find((c) => c.clusterId === clusterId);
  if (!match) {
    const available = report.clusters.map((c) => c.clusterId).join(", ") || "(none)";
    throw new Error(`Cluster "${clusterId}" not found. Available clusters: ${available}`);
  }
  return match;
}

export interface FormatScanOptions {
  /** Enable subtle ANSI terminal color accents (disabled by default for tests/pipes). */
  color?: boolean;
  /** Session cap that truncated this scan, if overflow was detected. */
  cappedLimit?: number;
}

export interface FormatCliBriefOptions extends FormatScanOptions {
  /** Human label for the lookback window (e.g. "last 14d"), when applicable. */
  windowLabel?: string;
  /** Override display subtitle (e.g. "Sample session report"). */
  sourceTitle?: string;
  /** Written HTML report path, if generated during this run. */
  htmlPath?: string;
  /** Whether the HTML report was already opened in the browser. */
  openedHtml?: boolean;
  /** Written JSON report path, if generated during this run. */
  jsonPath?: string;
  /** Source file path (e.g. `--file <path>`) to replace `<traces.json>` placeholders in commands. */
  sourceFilePath?: string;
  /** Optional MCP catalog path to replace `<tools.json>` placeholders in commands. */
  catalogPath?: string;
  /** True when invoked via `habaki demo`. */
  isDemo?: boolean;
  /** Omit static "Next Steps" block when an interactive TTY menu follows immediately. */
  omitNextSteps?: boolean;
}

function ansiWrap(text: string, code: string, enabled: boolean): string {
  return enabled ? `\x1b[${code}m${text}\x1b[0m` : text;
}

const FRIENDLY_AGENT_LABELS: Record<string, string> = {
  claude_code: "Claude Code",
  codex: "Codex CLI",
  factory_droid: "Factory Droid",
  antigravity: "Antigravity",
  gemini_cli: "Gemini CLI",
  opencode: "OpenCode",
  cursor: "Cursor",
  local: "Local Agent",
  file: "Offline Trace",
  langfuse: "Langfuse",
};

function friendlyAgentName(source: string): string {
  return FRIENDLY_AGENT_LABELS[source] ?? source;
}

function compactTokens(bytes: number): string {
  const tok = Math.round(bytes / 4);
  if (tok < 1_000) return `${tok} tok`;
  if (tok < 1_000_000) return `${(tok / 1_000).toFixed(1)}K tok`;
  return `${(tok / 1_000_000).toFixed(1)}M tok`;
}

function trimSentence(text: string, maxLen = 132): string {
  // Split at sentence end while ignoring common abbreviations like "vs." or "est."
  const parts = text.split(/(?<=[.!?])(?<!\b(?:vs|est|approx|e\.g|i\.e)\.)\s+/i);
  const first = parts[0] ?? text;
  if (first.length <= maxLen) return first;
  const cut = first.slice(0, maxLen - 1);
  const lastSpace = cut.lastIndexOf(" ");
  const safe = lastSpace > maxLen * 0.6 ? cut.slice(0, lastSpace) : cut;
  return `${safe.replace(/[,;:\-—\s]+$/, "")}…`;
}

/**
 * Concise, first-time-user friendly terminal briefing (~22–32 lines).
 * Replaces raw telemetry dumps as the default CLI summary while `--verbose`
 * prints the full `formatScanSummary()` diagnostic breakdown.
 */
export function formatCliBrief(report: ScanReport, opts?: FormatCliBriefOptions): string {
  const color = opts?.color === true;
  const bold = (t: string) => ansiWrap(t, "1", color);
  const dim = (t: string) => ansiWrap(t, "2", color);
  const cyan = (t: string) => ansiWrap(t, "36", color);
  const yellow = (t: string) => ansiWrap(t, "33", color);
  const red = (t: string) => ansiWrap(t, "31", color);
  const green = (t: string) => ansiWrap(t, "32", color);

  const toneFn = (tone: "ok" | "warn" | "danger") =>
    tone === "ok" ? green : tone === "warn" ? yellow : red;

  const brief = buildExecutiveBrief(report);
  const s = report.summary;
  const tools = report.toolsObserved ?? [];
  const totalCalls = tools.reduce((acc, t) => acc + t.callCount, 0);
  const totalErrors = tools.reduce((acc, t) => acc + t.errorCount, 0);
  const totalBytes = tools.reduce((acc, t) => acc + t.totalBytes, 0);
  const errorPct = totalCalls > 0 ? ((totalErrors / totalCalls) * 100).toFixed(1) : "0.0";
  const truncCount = s.truncationCount ?? 0;

  const sourceTitle =
    opts?.sourceTitle ??
    (report.source === "local"
      ? "Local agent sessions"
      : report.source === "file" ? "Trace file report" : `${friendlyAgentName(report.source)} sessions`);
  const metaChips: string[] = [];
  if (opts?.windowLabel) metaChips.push(opts.windowLabel);
  if (report.source !== "langfuse") metaChips.push("offline");
  metaChips.push("raw prompts excluded");

  const lines: string[] = [];
  lines.push(
    `${bold(`habaki v${HABAKI_VERSION}`)}  ${dim("·")}  ${bold(sourceTitle)} ${dim(`(${metaChips.join(" · ")})`)}`,
  );
  lines.push(dim("─".repeat(68)));

  // 1. Plain-English Verdict & Snapshot
  const emptyFileScan = report.source === "file" && s.tracesClosed === 0;
  const verdictBadge =
    brief.statusTone === "ok"
      ? green(`[${brief.statusLabel}]`)
      : brief.statusTone === "warn"
        ? yellow(`[${brief.statusLabel}]`)
        : red(`[${brief.statusLabel}]`);
  lines.push(`${dim("Verdict")}   ${bold(brief.headline)} ${verdictBadge}`);

  const agentCount = s.byAgentSource?.length ?? 0;
  const scannedParts = [
    `${s.tracesClosed.toLocaleString("en-US")} session${s.tracesClosed === 1 ? "" : "s"}` +
      (agentCount > 1 ? ` across ${agentCount} agents` : ""),
    plural(totalCalls, "tool call"),
  ];
  if (totalBytes > 0) {
    scannedParts.push(`${formatBytes(totalBytes)} (~${compactTokens(totalBytes)})`);
  }
  if (totalErrors > 0) {
    scannedParts.push(`${errorPct}% errors`);
  }
  if (truncCount > 0) {
    scannedParts.push(yellow(`${truncCount.toLocaleString("en-US")} clipped`));
  }
  lines.push(`${dim("Scanned")}   ${scannedParts.join(dim(" · "))}`);
  if (opts?.cappedLimit !== undefined) {
    lines.push(
      `${dim("Capped")}    ${yellow(`Showing latest ${opts.cappedLimit.toLocaleString("en-US")} sessions in window. Totals are partial. Pass --limit <n> or --all for full counts.`)}`,
    );
  }

  if (s.cost) {
    const c = s.cost;
    const spendParts: string[] = [];
    if (c.estimatedTotalUsd !== null) {
      spendParts.push(
        `${bold(formatUsd(c.estimatedTotalUsd))} est. API value` +
          (c.pricedTraceCount < s.tracesClosed ? dim(` (${c.pricedTraceCount} priced)`) : ""),
      );
    } else {
      spendParts.push(
        `${c.totalInputTokens.toLocaleString("en-US")} in / ${c.totalOutputTokens.toLocaleString("en-US")} out tok`,
      );
    }
    if (c.cacheHitRatePct !== null) {
      spendParts.push(
        green(
          `${c.cacheHitRatePct}% cache hit` +
            (c.estimatedCacheSavingsUsd !== null && c.estimatedCacheSavingsUsd > 0
              ? ` (saved ${formatUsd(c.estimatedCacheSavingsUsd)})`
              : ""),
        ),
      );
    }
    if (c.unpricedModels.length > 0) {
      spendParts.push(dim(`${c.unpricedModels.length} unpriced model${c.unpricedModels.length === 1 ? "" : "s"}`));
    }
    lines.push(`${dim("Spend")}     ${spendParts.join(dim(" · "))}`);
  }

  const unit = efficiencyLine(s);
  if (unit) lines.push(unit);
  if (s.contextOverhead && (s.contextOverhead.p50ToolSchemaBytes !== null || s.contextOverhead.p50ModelMs !== null)) {
    const co = s.contextOverhead;
    const ctxParts: string[] = [];
    if (co.p50ToolSchemaBytes !== null) {
      ctxParts.push(
        `tool schemas p50 ${formatBytes(co.p50ToolSchemaBytes)} / p95 ${formatBytes(co.p95ToolSchemaBytes ?? co.p50ToolSchemaBytes)}`,
      );
    }
    if (co.p50ModelMs !== null && co.p50ToolMs !== null) {
      ctxParts.push(`wait: model ${formatMs(co.p50ModelMs)} vs tools ${formatMs(co.p50ToolMs)}`);
    }
    if (ctxParts.length > 0) {
      lines.push(`${dim("Overhead")}  ${ctxParts.join(dim(" · "))}`);
    }
  }

  const pillarLine = brief.healthPillars
    .map((p) => `${dim(`${p.label.split(" ")[0]}:`)} ${toneFn(p.tone)(p.verdict)}`)
    .join(dim("  ·  "));
  lines.push(`${dim("Health")}    ${pillarLine}`);

  // 2. Top 3 Priority Actions (plain English + exact copyable command)
  const topActions = brief.actions.slice(0, 3);
  if (topActions.length > 0) {
    lines.push("");
    lines.push(bold("What to Fix First"));
    for (const a of topActions) {
      const idxTone =
        a.severity === "critical"
          ? red
          : a.severity === "warning"
            ? yellow
            : a.severity === "positive"
              ? green
              : cyan;
      lines.push(`  ${idxTone(`${a.priority}.`)} ${bold(a.headline)}`);
      lines.push(`     ${dim(trimSentence(a.meaning))}`);
      if (a.command) {
        let displayCmd = a.command;
        const quoteIfSpaces = (p: string) => (/\s/.test(p) ? JSON.stringify(p) : p);
        if (opts?.jsonPath && displayCmd.includes("<report.json>")) {
          displayCmd = displayCmd.replace("<report.json>", quoteIfSpaces(opts.jsonPath));
        }
        if (opts?.sourceFilePath && displayCmd.includes("<traces.json>")) {
          displayCmd = displayCmd.replace("<traces.json>", quoteIfSpaces(opts.sourceFilePath));
        }
        if (opts?.catalogPath) {
          if (displayCmd.includes("<tools.json>")) {
            displayCmd = displayCmd.replace("<tools.json>", quoteIfSpaces(opts.catalogPath));
          } else if (displayCmd.includes("mcp-tools.json")) {
            displayCmd = displayCmd.replace("mcp-tools.json", quoteIfSpaces(opts.catalogPath));
          }
        }
        lines.push(`     ${cyan(`→ ${displayCmd}`)}`);
      }
    }
  }

  // Calm note when routine local coding-agent events are filtered out of headline alarms
  if (brief.contextNote) {
    lines.push("");
    lines.push(`  ${dim(brief.contextNote)}`);
  }

  // 3. Compact Breakdown: Local Agents OR Top Heavy Tools
  if (s.byAgentSource && s.byAgentSource.length > 0) {
    lines.push("");
    lines.push(bold("Agents Scanned"));
    const nameWidth = Math.max(
      14,
      ...s.byAgentSource.map((a) => friendlyAgentName(a.source).length + 2),
    );
    for (const a of s.byAgentSource) {
      const name = friendlyAgentName(a.source).padEnd(nameWidth);
      const sess = `${a.traceCount} sess`.padStart(8);
      const calls = `${a.toolCallCount.toLocaleString("en-US")} ${a.toolCallCount === 1 ? "call " : "calls"}`.padStart(12);
      const errRate = a.toolCallCount > 0 ? ((a.errorCount / a.toolCallCount) * 100).toFixed(1) : "0.0";
      const errCol = `${errRate}% err`.padStart(9);
      const bytesCol = formatBytes(a.totalBytes).padStart(9);
      const costCol = (a.estimatedUsd !== null ? formatUsd(a.estimatedUsd) : "unpriced").padStart(10);
      lines.push(
        `  ${name}${dim(sess)}  ${calls}  ${Number(errRate) >= 10 ? yellow(errCol) : dim(errCol)}  ${bytesCol}  ${a.estimatedUsd !== null ? costCol : dim(costCol)}`,
      );
    }
  } else if (report.bloatHotspots.length > 0) {
    lines.push("");
    lines.push(bold("Tools with the most output"));
    for (const h of report.bloatHotspots.slice(0, 4)) {
      const clipStr = h.truncatedCalls > 0 ? yellow(` · ${h.truncatedCalls} clipped`) : "";
      lines.push(
        `  ${cyan(shortToolName(h.canonicalToolKey).padEnd(28))} ${bold(`${h.byteSharePct}%`)} of bytes ${dim(`(p95 ${formatBytes(h.p95Bytes)})`)}${clipStr}`,
      );
    }
  }

  // 4. Repeatable Automatable Workflows (only when genuinely compilable!)
  const compilable = report.clusters.filter((c) => c.clusterKind !== "exploratory_session");
  if (compilable.length > 0) {
    lines.push("");
    lines.push(bold("Repeatable Workflows Discovered"));
    for (const c of compilable.slice(0, 3)) {
      const lat = c.latency;
      const dropStr =
        lat.medianTraceMs !== null && lat.projectedToolCriticalPathMs !== null
          ? ` · ${formatMs(lat.medianTraceMs)} → ${formatMs(lat.projectedToolCriticalPathMs)}` +
            (lat.projectedLatencyDropPct !== null ? green(` (-${lat.projectedLatencyDropPct}%)`) : "")
          : "";
      const badge =
        c.enforcedTier === "auto_compilable_read_only"
          ? green(tierTitles[c.enforcedTier])
          : yellow(tierTitles[c.enforcedTier]);
      lines.push(
        `  ${bold(c.clusterId)}  ${badge}  ${dim(plural(c.nonQuarantinedCount, "run"))}${dropStr}`,
      );
      lines.push(`     ${dim(formatSkeletonPreview(c.canonicalSkeleton.map(shortToolName), c.clusterId))}`);
    }
  }

  // 5. Saved Artifacts & Crystal-Clear Next Steps
  if (opts?.htmlPath || opts?.jsonPath) {
    lines.push("");
    if (opts.htmlPath) {
      const openNote = opts.openedHtml ? green(" (opened in browser)")
        : opts.openedHtml === false ? "" : dim(" (use --open to launch)");
      lines.push(`${dim("Report")}    ${opts.htmlPath}${openNote}`);
    }
    if (opts.jsonPath) {
      lines.push(`${dim("JSON")}      ${opts.jsonPath}`);
    }
  }

  if (!opts?.omitNextSteps) {
    lines.push("");
    lines.push(bold("Next Steps"));
    if (opts?.isDemo) {
      if (!opts.openedHtml) {
        lines.push(`  • Open interactive demo report   ${cyan("habaki demo --open")}`);
      }
      lines.push(`  • See failures without an error  ${cyan("habaki showcase --open")}`);
      lines.push(`  • Catch a skipped Slack post     ${cyan("habaki protect --demo")}`);
      lines.push(`  • Capture your own OTLP evals    ${cyan("habaki capture --out traces.jsonl -- npm run eval")}`);
      lines.push(`  • Review your own workflow       ${cyan("habaki protect --file traces.jsonl --out ./review")}`);
      lines.push(`  • Scan your own local agents     ${cyan("habaki --open")}`);
      lines.push(`  • Grade an MCP server (A–F)      ${cyan('habaki schema-audit --mcp-cmd "<server-cmd>"')}`);
      lines.push(`  • See full diagnostic breakdown  ${cyan("habaki demo --verbose")}`);
    } else if (report.source === "file") {
      // Bare habaki, scan and locate use personal sessions. Keep an offline
      // export review on the same inputs, including its policy and selector.
      if (emptyFileScan) {
        lines.push(`  • See failures without an error  ${cyan("habaki showcase --open")}`);
        lines.push(`  • Catch a skipped action         ${cyan("habaki protect --demo")}`);
        lines.push(`  • Review your own workflow       ${cyan("habaki protect --file traces.json --out ./review")}`);
        lines.push(`  • Check protect formats & flags  ${cyan("habaki protect --help")}`);
      } else {
        if (!opts?.htmlPath) {
          lines.push(`  • Save an interactive report     Add ${cyan("--html report.html")} to the same scan`);
        }
        if (s.efficiency) {
          lines.push(`  • Verify the full contract       Run ${cyan("habaki check")} on the same export with the same contract and policy`);
          lines.push(`  • Get a repair plan              Add ${cyan("--format markdown")} to the check`);
        } else {
          const file = opts?.sourceFilePath && opts.sourceFilePath !== "-" ? quoteArg(printable(opts.sourceFilePath)) : "traces.json";
          lines.push(`  • Find runs worth reading        ${cyan(`habaki locate --actions --file ${file}`)}`);
          lines.push(`  • See failures without an error  ${cyan("habaki showcase --open")}`);
          lines.push(`  • Catch a skipped action         ${cyan("habaki protect --demo")}`);
          lines.push(`  • Review your own workflow       ${cyan("habaki protect --file traces.json --out ./review")}`);
          lines.push(`  • See protect options            ${cyan("habaki protect --help")}`);
        }
        lines.push(`  • See the full breakdown         Add ${cyan("--verbose")} to the same scan`);
      }
    } else {
      if (!opts?.openedHtml && report.source !== "langfuse") {
        lines.push(`  • Open the interactive report    ${cyan("habaki --open")}`);
      }
      const locateCmd =
        topActions.find((a) => a.command?.startsWith("habaki locate"))?.command ??
        (report.source !== "langfuse" ? "habaki locate --finding any" : undefined);
      if (locateCmd) {
        lines.push(`  • Pinpoint in your local logs    ${cyan(locateCmd)}`);
      }
      lines.push(`  • Grade an MCP server (A–F)      ${cyan('habaki schema-audit --mcp-cmd "<server-cmd>"')}`);
      lines.push(`  • See full raw breakdown         ${cyan("habaki scan --verbose")}`);
      lines.push(`  • Test your own agent            ${cyan("habaki showcase")}`);
    }
  }

  return lines.join("\n");
}

/** Bare "habaki" with no sessions: what habaki is, one demo to run, and the way to the user's own agent. */
export function formatFirstRun(opts: { color?: boolean; inFlight: number; window?: string }): string {
  const cyan = (t: string) => ansiWrap(t, "36", opts.color === true);
  const n = opts.inFlight;
  const found = n > 0
    ? `It found ${n} that ${n === 1 ? "is" : "are"} still running and none that have finished.`
    : `It found none${sinceText(opts.window, " from")}.`;
  return `${ansiWrap(`habaki v${HABAKI_VERSION}`, "1", opts.color === true)}

habaki fails your build when a change makes your AI agent skip a required action,
do it twice, or use an ID that it didn't look up. It runs on your machine, with no account.

See it catch four broken runs:   ${cyan("habaki showcase")}

${startSteps(cyan)}

Plain "habaki" also reviews recent coding agent sessions (Claude Code, Codex, Cursor and others).
${found} Look further back: ${cyan(widerScan(opts.window))}
All commands: ${cyan("habaki --help")}`;
}

function sinceText(window: string | undefined, preposition: string): string {
  const days = /^(\d+)d$/i.exec(window ?? "")?.[1];
  return days ? `${preposition} the last ${days} days` : window ? ` since ${window}` : "";
}

function widerScan(window: string | undefined): string {
  return Number(/^(\d+)d$/i.exec(window ?? "")?.[1] ?? Infinity) < 30 ? "habaki scan --since 30d" : "habaki scan --since 90d";
}

/** What "habaki scan" says when there is nothing to scan: one statement and where to go next. */
export function formatNoSessions(opts: {
  color?: boolean;
  agents: string[];
  inFlight: number;
  window?: string;
  filtered?: boolean;
  omitNextSteps?: boolean;
}): string {
  const cyan = (t: string) => ansiWrap(t, "36", opts.color === true);
  const names = opts.agents.map(friendlyAgentName);
  const list = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names.join("");
  const lines = [
    ansiWrap(`No finished agent sessions found${sinceText(opts.window, " in")}.`, "1", opts.color === true),
    opts.inFlight > 0
      ? `Skipped ${opts.inFlight} that ${opts.inFlight === 1 ? "is" : "are"} still running. Finish ${opts.inFlight === 1 ? "it" : "them"} and scan again.`
      : `Looked in the default folders for ${list}.`,
  ];
  if (opts.filtered) lines.push("Only sessions that match your filters count. Try again without --match or --session-id.");
  if (opts.omitNextSteps) return lines.join("\n");
  return [
    ...lines,
    "",
    `  See what habaki catches, on sample data   ${cyan("habaki showcase")}`,
    `  Look further back                        ${cyan(widerScan(opts.window))}`,
    `  Scan another profile folder              ${cyan("habaki scan --claude-code --sessions-dir <path>")}`,
  ].join("\n");
}

export function formatScanSummary(report: ScanReport, opts?: FormatScanOptions): string {
  const color = opts?.color === true;
  const bold = (t: string) => ansiWrap(t, "1", color);
  const dim = (t: string) => ansiWrap(t, "2", color);
  const cyan = (t: string) => ansiWrap(t, "36", color);
  const yellow = (t: string) => ansiWrap(t, "33", color);
  const red = (t: string) => ansiWrap(t, "31", color);
  const green = (t: string) => ansiWrap(t, "32", color);

  const lines: string[] = [];
  const s = report.summary;
  const exploratoryCount = report.clusters.filter((c) => c.clusterKind === "exploratory_session").length;
  const workflowCount = report.clusters.length - exploratoryCount;
  const clusterSummaryPart =
    exploratoryCount > 0
      ? `Clusters: ${workflowCount} (+${exploratoryCount} exploratory)`
      : `Clusters: ${s.clustersFound}`;

  lines.push(bold("habaki scan: Agent trace report"));
  lines.push(dim("==============================="));
  lines.push(
    `Source: ${friendlyAgentName(report.source)} | Trace data: ${s.telemetryMode === "full_io" ? "inputs and outputs" : s.telemetryMode.replaceAll("_", " ")} | Completed traces: ${s.tracesClosed}/${s.tracesScanned}` +
      (s.tracesSkippedInFlight > 0 ? ` (${s.tracesSkippedInFlight} in-flight skipped)` : "") +
      ` | ${clusterSummaryPart} | Unclustered: ${s.unclusteredTraces}` +
      (s.textOnlyTraces && s.textOnlyTraces > 0 ? ` | Text-only: ${s.textOnlyTraces}` : "") +
      (s.quarantinedTraces > 0 ? ` | Quarantined outliers: ${s.quarantinedTraces}` : "") +
      (s.truncationCount > 0 ? ` | Truncated steps: ${s.truncationCount}` : ""),
  );

  const unit = efficiencyLine(s);
  if (unit) lines.push(unit);
  if (opts?.cappedLimit !== undefined) {
    lines.push(
      yellow(
        `Note: Capped at latest ${opts.cappedLimit.toLocaleString("en-US")} sessions in window. Totals are partial. Re-run with --limit <n> or --all for full counts.`,
      ),
    );
  }
  if (s.telemetryMode === "metadata_only") {
    lines.push(
      "These traces contain metadata only. To confirm retries and identify where arguments came from, use a test export with inputs and outputs.",
    );
  }

  if (s.contextOverhead) {
    const co = s.contextOverhead;
    const parts: string[] = [];
    if (co.p50ToolSchemaBytes !== null) {
      parts.push(`tool schema p50=${formatBytes(co.p50ToolSchemaBytes)} / p95=${formatBytes(co.p95ToolSchemaBytes ?? co.p50ToolSchemaBytes)}`);
    }
    if (co.maxContextTokens !== null) {
      parts.push(`max context=${co.maxContextTokens.toLocaleString()} tok`);
    }
    if (co.compactionTriggeredTraces > 0) {
      parts.push(`compaction triggered in ${co.compactionTriggeredTraces} trace(s)`);
    }
    if (co.p50ModelMs !== null || co.p50ToolMs !== null) {
      parts.push(`p50 model=${formatMs(co.p50ModelMs)} vs tool (tool-using)=${formatMs(co.p50ToolMs)}`);
    }
    if (parts.length > 0) {
      lines.push(`Context & Schema Overhead: ${parts.join(" | ")}`);
    }
    if (co.byBackend && co.byBackend.length > 0) {
      for (const b of co.byBackend.slice(0, 8)) {
        const bParts: string[] = [];
        if (b.p50ToolSchemaBytes !== null) {
          bParts.push(
            `schema p50=${formatBytes(b.p50ToolSchemaBytes)} / p95=${formatBytes(b.p95ToolSchemaBytes ?? b.p50ToolSchemaBytes)}`,
          );
        }
        if (b.p50ModelMs !== null || b.p50ToolMs !== null) {
          bParts.push(`p50 model=${formatMs(b.p50ModelMs)} vs tool=${formatMs(b.p50ToolMs)}`);
        }
        if (bParts.length > 0) {
          lines.push(`  - ${b.backendPath} (${plural(b.traceCount, "trace")}): ${bParts.join(" | ")}`);
        }
      }
    }
  }

  if (s.cost) {
    const c = s.cost;
    const costParts: string[] = [];
    if (c.estimatedTotalUsd !== null) {
      costParts.push(`est. spend=${formatUsd(c.estimatedTotalUsd)} (${c.pricedTraceCount} priced trace(s))`);
    }
    costParts.push(
      `tokens=${c.totalInputTokens.toLocaleString("en-US")} in / ${c.totalOutputTokens.toLocaleString("en-US")} out`,
    );
    if (c.cacheHitRatePct !== null) {
      costParts.push(
        `cache hit=${c.cacheHitRatePct}%` +
          (c.estimatedCacheSavingsUsd !== null && c.estimatedCacheSavingsUsd > 0
            ? ` (saved ${formatUsd(c.estimatedCacheSavingsUsd)})`
            : ""),
      );
    }
    if (c.estimatedSchemaOverheadUsd !== null && c.estimatedSchemaOverheadUsd > 0) {
      costParts.push(`schema overhead≈${formatUsd(c.estimatedSchemaOverheadUsd)}`);
    }
    if (c.estimatedRetryWasteUsd !== null && c.estimatedRetryWasteUsd > 0) {
      costParts.push(`retry waste≈${formatUsd(c.estimatedRetryWasteUsd)}`);
    }
    lines.push(`Token usage and estimated cost: ${costParts.join(" | ")}`);
    if (c.unpricedModels.length > 0) {
      lines.push(`  (unpriced models: ${c.unpricedModels.join(", ")}. Add custom rates under "pricing" in habaki.config.json)`);
    }
  }

  if (s.byAgentSource && s.byAgentSource.length > 0) {
    lines.push("By Local Agent:");
    for (const a of s.byAgentSource) {
      const errPct = a.toolCallCount > 0 ? ((a.errorCount / a.toolCallCount) * 100).toFixed(1) : "0.0";
      const costStr = a.estimatedUsd !== null ? ` | est. ${formatUsd(a.estimatedUsd)}` : "";
      lines.push(
        `  - ${a.source} (${plural(a.traceCount, "trace")}): ${plural(a.toolCallCount, "call")}, ${errPct}% err, ${formatBytes(a.totalBytes)}, median ${formatMs(a.medianTraceMs)}${costStr}`,
      );
    }
  }

  if (report.bloatHotspots.length > 0) {
    lines.push("");
    lines.push(bold("Tools with the most output:"));
    for (const h of report.bloatHotspots.slice(0, 8)) {
      lines.push(
        `  - ${cyan(h.canonicalToolKey)}: ${h.callSharePct}% of calls -> ${bold(`${h.byteSharePct}%`)} of result bytes` +
          ` (p95 ${formatBytes(h.p95Bytes)}` +
          (h.truncatedCalls > 0 ? `, ${yellow(`${h.truncatedCalls} truncated`)}` : "") +
          `)`,
      );
    }
  }

  if (report.toolReliabilityHotspots && report.toolReliabilityHotspots.length > 0) {
    lines.push("");
    lines.push(bold("Tools with frequent errors or slow calls:"));
    const highErr = report.toolReliabilityHotspots
      .filter((h) => h.reasons.includes("high_error_rate") || h.reasons.includes("startup_failure"))
      .slice(0, 8);
    const seenKeys = new Set(highErr.map((h) => h.canonicalToolKey));
    const tailOnly = report.toolReliabilityHotspots
      .filter((h) => h.reasons.includes("extreme_tail_latency") && !seenKeys.has(h.canonicalToolKey))
      .slice(0, 6);
    for (const h of [...highErr, ...tailOnly]) {
      const errBreakdownStr =
        h.errorBreakdown && Object.keys(h.errorBreakdown).length > 0
          ? ` {${Object.entries(h.errorBreakdown)
              .slice(0, 4)
              .map(([k, v]) => `${errorLabel(k)}: ${v}`)
              .join(", ")}}`
          : "";
      const errTone = h.errorRatePct >= 20 ? red : h.errorRatePct > 0 ? yellow : dim;
      lines.push(
        `  - ${cyan(h.canonicalToolKey)}: ${errTone(`${h.errorCount}/${h.callCount} errors (${h.errorRatePct}%)`)}${errBreakdownStr} | ` +
          `p50 ${formatMs(h.p50Ms)} / p95 ${formatMs(h.p95Ms)} [${h.reasons.map(reason => reason === "extreme_tail_latency" ? "some calls were unusually slow" : reason.replaceAll("_", " ")).join(", ")}]`,
      );
    }
  }

  if (report.empiricalSecurityFindings.length > 0) {
    lines.push("");
    lines.push(bold("Security findings:"));
    for (const f of report.empiricalSecurityFindings.slice(0, 12)) {
      const metaStr = Object.entries(f.metadata)
        .map(([k, v]) => `${k}=${v}`)
        .join(", ");
      const sevLabel = `[${f.severity.toUpperCase()}]`;
      const sevColored = f.severity === "high" ? red(sevLabel) : f.severity === "medium" ? yellow(sevLabel) : dim(sevLabel);
      lines.push(`  - ${sevColored} ${findingTitles[f.kind]} [${f.kind}] (${f.canonicalToolKey}) x${f.count} {${metaStr}}`);
    }
  }

  lines.push("");
  if (report.clusters.length === 0) {
    lines.push("No repeating workflow clusters met --min-runs.");
  } else {
    const workflowClusters = report.clusters.filter((c) => c.clusterKind !== "exploratory_session");
    const exploratoryClusters = report.clusters.filter((c) => c.clusterKind === "exploratory_session");

    if (workflowClusters.length > 0) {
      lines.push(bold("Discovered Workflow Clusters:"));
      for (const c of workflowClusters) {
        const lat = c.latency;
        let projStr = "";
        if (lat.medianTraceMs !== null && lat.projectedToolCriticalPathMs !== null) {
          if (lat.projectionMode === "sequential_tool_floor") {
            projStr =
              ` | median ${formatMs(lat.medianTraceMs)} -> tool floor ${formatMs(lat.projectedToolCriticalPathMs)}` +
              (lat.projectedLatencyDropPct !== null
                ? ` (-${lat.projectedLatencyDropPct}% LLM overhead, sequential)`
                : " (sequential)");
          } else {
            projStr =
              ` | median ${formatMs(lat.medianTraceMs)} -> projected ${formatMs(lat.projectedToolCriticalPathMs)}` +
              (lat.projectedLatencyDropPct !== null ? ` (-${lat.projectedLatencyDropPct}%)` : "");
          }
        }
        const tierTone = c.enforcedTier === "auto_compilable_read_only" ? green : c.enforcedTier === "read_fastpath_with_micro_decide" ? cyan : yellow;
        lines.push(
          `  - ${bold(c.clusterId)} [${tierTone(tierTitles[c.enforcedTier])}] (${c.nonQuarantinedCount}/${c.traceCount} traces, scope=${c.agentScopeId})${projStr}`,
        );
        lines.push(`      steps: ${formatSkeletonPreview(c.canonicalSkeleton.map(shortToolName), c.clusterId)}`);
        if (c.tierReasons.length > 0) {
          lines.push(`      reasons:  ${c.tierReasons.map(tierReason).join("; ")}`);
        }
      }
    }

    if (exploratoryClusters.length > 0) {
      if (workflowClusters.length > 0) lines.push("");
      lines.push(bold(`Exploratory Session Patterns (${exploratoryClusters.length}, diagnostic only, not compilable):`));
      for (const c of exploratoryClusters) {
        const medStr = c.latency.medianTraceMs !== null ? ` | median ${formatMs(c.latency.medianTraceMs)}` : "";
        const reasonTag = c.clusterKindReason ? ` (${exploratoryReasons[c.clusterKindReason] ?? c.clusterKindReason})` : "";
        lines.push(
          `  - ${c.clusterId} [${dim("exploratory session")}] (${c.nonQuarantinedCount}/${c.traceCount} traces, scope=${c.agentScopeId})${medStr}${reasonTag}`,
        );
        lines.push(`      steps: ${formatSkeletonPreview(c.canonicalSkeleton.map(shortToolName), c.clusterId)}`);
      }
    }
  }

  return lines.join("\n");
}

function formatBinding(b: ArgBindingReport): string {
  const c = b.counters;
  const counterStr = `verified ${c.verified}, truncated ${c.skippedTruncated}, missing step ${c.missingStep}, contradicted ${c.contradicted}`;
  let detail = "";
  if (b.kind === "constant") {
    detail =
      b.literalValue !== undefined
        ? `literal=${JSON.stringify(b.literalValue)}`
        : `param=${b.constantPlaceholder ?? "${CONST}"}`;
  } else if (b.kind === "run_input") {
    detail = `from rootInput:${b.sourcePath ?? "$"}`;
  } else if (b.kind === "copied_output") {
    detail = `from ${b.sourceSlotId}:${b.sourcePath ?? "$"}`;
  } else if (b.kind === "selected_from_list") {
    detail = `enum from ${b.sourceSlotId}:${b.sourcePath ?? "$[*]"}`;
  } else {
    detail = "varies by run";
  }
  const violation = b.trustedArgViolation ? " [TRUSTED_ARG_VIOLATION]" : "";
  const minority =
    b.minorityTraceRefs && b.minorityTraceRefs.length > 0
      ? ` (exceptions: ${b.minorityTraceRefs.join(", ")})`
      : "";
  return `${b.argPath}: ${b.kind.replaceAll("_", " ")} [${b.status.replaceAll("_", " ")}] (${detail}; ${counterStr})${violation}${minority}`;
}

export function formatClusterInspect(cluster: ClusterReport): string {
  const lines: string[] = [];
  lines.push(`Cluster ${cluster.clusterId} (scope=${cluster.agentScopeId})`);
  lines.push("========================================");
  if (cluster.clusterKind) {
    lines.push(
      `Cluster Kind:    ${cluster.clusterKind.replaceAll("_", " ")}` +
        (cluster.clusterKindReason ? ` (${exploratoryReasons[cluster.clusterKindReason] ?? cluster.clusterKindReason})` : ""),
    );
  }
  lines.push(`Readiness:       ${tierTitles[cluster.enforcedTier]} [${cluster.enforcedTier}]`);
  lines.push(`Reasons:         ${cluster.tierReasons.map(tierReason).join("; ")}`);
  lines.push(
    `Traces:          ${cluster.nonQuarantinedCount} active / ${cluster.traceCount} total` +
      (cluster.quarantinedCount > 0 ? ` (${cluster.quarantinedCount} quarantined)` : ""),
  );
  lines.push(`Tool sequence:   ${cluster.canonicalSkeleton.map(shortToolName).join(" -> ")}`);
  const projLabel =
    cluster.latency.projectionMode === "sequential_tool_floor"
      ? `minimum tool time=${formatMs(cluster.latency.projectedToolCriticalPathMs)} (sequential)`
      : `projected tool time=${formatMs(cluster.latency.projectedToolCriticalPathMs)} (parallel steps)`;
  lines.push(
    `Latency:         median=${formatMs(cluster.latency.medianTraceMs)} | tool time under current policy=${formatMs(cluster.latency.toolCriticalPathMs)} | ` +
      `${projLabel} | model overhead=${formatMs(cluster.latency.llmTurnOverheadMs)} | ` +
      `timing coverage=${cluster.latency.spanTimedPct}%`,
  );
  if (cluster.cost && cluster.cost.medianTraceUsd !== null) {
    lines.push(
      `Estimated cost:  median=${formatUsd(cluster.cost.medianTraceUsd)}/run | total for this workflow=${formatUsd(cluster.cost.totalClusterUsd)} | ` +
        `compiled≈${formatUsd(cluster.cost.projectedCompiledTraceUsd)}/run` +
        (cluster.cost.projectedSavingsPer1kRunsUsd !== null
          ? ` (est. ${formatUsd(cluster.cost.projectedSavingsPer1kRunsUsd)} saved per 1,000 runs)`
          : ""),
    );
  }
  if (cluster.retryWaste.totalDroppedCalls > 0) {
    lines.push(
      `Retry Waste:     ${cluster.retryWaste.totalDroppedCalls} dropped retries (${formatMs(cluster.retryWaste.totalWasteMs)}, ${formatBytes(cluster.retryWaste.totalWasteBytes)})`,
    );
  }
  if (cluster.repeatLoops.length > 0) {
    lines.push(
      `Repeat Loops:    ${cluster.repeatLoops.map((r) => `${r.canonicalToolKey} (max ${r.maxRepeatsInTrace}x in ${r.affectedTraces} traces)`).join(", ")}`,
    );
  }
  if (cluster.unfoldedNestedLoops.length > 0) {
    lines.push(`Unfolded Nested: ${cluster.unfoldedNestedLoops.join(", ")} (deferred nested loop diagnostic)`);
  }

  lines.push("");
  lines.push("Workflow steps and argument sources:");
  for (const s of cluster.slots) {
    const optTag = s.isOptional ? ` [OPTIONAL ${s.supportCount}/${s.clusterSize}]` : "";
    const polTag = `policy=${s.policy.sideEffect}/${s.policy.verified ? "verified" : "unverified"}`;
    const depsTag = s.dependsOnSlotIds.length > 0 ? ` depends on [${s.dependsOnSlotIds.join(",")}]` : "";
    let loopDesc = "";
    if (s.node.kind === "WhilePaginate") {
      loopDesc = ` WhilePaginate(${s.node.mode}, arg=${s.node.cursorArg}, pages=${s.node.minPages}..${s.node.maxPages})`;
    } else if (s.node.kind === "ForEach") {
      loopDesc = ` ForEach(arg=${s.node.itemArgPath}, over=${s.node.sourceSlotId}:${s.node.sourceArrayPath}, parallel=${s.node.observedParallel}, items=${s.node.minItems}..${s.node.maxItems})`;
    } else if (s.node.kind === "RepeatedBurst") {
      loopDesc = ` RepeatedBurst(calls=${s.node.minCalls}..${s.node.maxCalls}, median=${s.node.medianCalls})`;
    } else if (s.node.kind === "Par") {
      loopDesc = ` Par(${s.node.children.length} concurrent calls)`;
    }

    lines.push(
      `  ${s.slotId}: ${s.canonicalToolKey}${loopDesc}${optTag} (${polTag}, median duration=${formatMs(s.p50Ms)}, 95th percentile output=${formatBytes(s.p95Bytes)})${depsTag}`,
    );
    if (s.bindings.length === 0) {
      lines.push(
        cluster.latency.projectionMode === "sequential_tool_floor"
          ? "      (metadata-only telemetry. Include tool inputs and outputs in a test export to identify argument sources)"
          : "      (no input arguments)",
      );
    } else {
      for (const b of s.bindings) {
        lines.push(`      - ${formatBinding(b)}`);
      }
    }
  }

  if (cluster.findings.length > 0) {
    lines.push("");
    lines.push("Workflow security findings:");
    for (const f of cluster.findings) {
      const metaStr = Object.entries(f.metadata)
        .map(([k, v]) => `${k}=${v}`)
        .join(", ");
      lines.push(`  - [${f.severity.toUpperCase()}] ${findingTitles[f.kind]} [${f.kind}] (${f.canonicalToolKey}) x${f.count} {${metaStr}}`);
    }
  }

  if (cluster.constantPlaceholders.length > 0) {
    lines.push("");
    lines.push("Values to supply when running the workflow:");
    for (const p of cluster.constantPlaceholders) {
      lines.push(`  - ${p.placeholder} (${p.valueType}, args=[${p.argNames.join(", ")}], uses=${p.usageCount})`);
    }
  }

  return lines.join("\n");
}
