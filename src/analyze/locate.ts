import { errorLabel, findingTitles } from "../emit/labels.js";
import os from "node:os";
import type { HabakiConfig } from "../config.js";
import type { NormalizedStep, NormalizedTrace } from "../ir/trace.js";
import type { EmpiricalSecurityFinding } from "../ir/workflow.js";
import { printable } from "../safe-text.js";
import { ScanPrivacySession } from "./redact.js";
import { collapseScopeRetries } from "./retries.js";
import { runEmpiricalSecurityAudit } from "./security.js";

export interface LocateFilter {
  /** Match security finding kind, metadata value (e.g. `embedded_url_userinfo`), or `"any"`. */
  finding?: string;
  /** Match tool key (exact or case-insensitive substring). */
  tool?: string;
  /** Match error class (e.g. `timeout`, `http_401`, `validation`) or `"any"`. */
  error?: string;
  /** Match steps with `ioTruncated === true`. */
  truncated?: boolean;
  /** Max matches to return (default 25). */
  maxMatches?: number;
}

export interface LocateMatch {
  agentSource?: string;
  traceId: string;
  sessionId?: string;
  sourceFilePath?: string;
  timestamp?: string;
  turnIndex: number;
  stepIndex: number;
  canonicalToolKey: string;
  reason: string;
  durationMs: number | null;
  outputBytes: number;
}

export interface LocateResult {
  tracesScanned: number;
  totalMatches: number;
  matches: LocateMatch[];
}

function matchesToolFilter(toolKey: string, filterTool?: string): boolean {
  if (!filterTool) return true;
  const needle = filterTool.trim().toLowerCase();
  return toolKey.toLowerCase() === needle || toolKey.toLowerCase().includes(needle);
}

function matchesFindingFilter(f: EmpiricalSecurityFinding, needleRaw: string): boolean {
  const needle = needleRaw.trim().toLowerCase();
  if (!needle || needle === "any" || needle === "all") return true;
  if (needle === "high" || needle === "medium" || needle === "low") {
    return f.severity === needle;
  }
  if (f.kind.toLowerCase() === needle || f.kind.toLowerCase().includes(needle)) {
    return true;
  }
  for (const v of Object.values(f.metadata)) {
    if (String(v).toLowerCase() === needle || String(v).toLowerCase().includes(needle)) {
      return true;
    }
  }
  return false;
}

function formatFindingMeta(f: EmpiricalSecurityFinding): string {
  const entries = Object.entries(f.metadata);
  if (entries.length === 0) return "";
  return ` {${entries.map(([k, v]) => `${k}=${v}`).join(", ")}}`;
}

function formatBytesShort(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDurationShort(ms: number | null): string {
  if (ms === null) return "n/a";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return s > 0 ? `${m}m ${s}s` : `${m}m`;
}

/**
 * Strictly RAM-only local finding/error/truncation locator.
 * Returns local session pointers + turn/step indices + sanitized finding classes
 * (never emits raw secrets, raw URLs, raw error text, or raw tool outputs).
 */
export function locateTraceEvents(
  traces: NormalizedTrace[],
  config: HabakiConfig,
  filter: LocateFilter,
): LocateResult {
  const hasFinding = Boolean(filter.finding);
  const hasError = Boolean(filter.error);
  const hasTruncated = filter.truncated === true;
  const hasToolOnly = Boolean(filter.tool) && !hasFinding && !hasError && !hasTruncated;
  const maxMatches = Math.max(1, filter.maxMatches ?? 25);

  const privacy = new ScanPrivacySession({ safeLiterals: config.safeLiterals });
  const matches: LocateMatch[] = [];
  let totalMatches = 0;

  const pushMatch = (m: LocateMatch): void => {
    totalMatches++;
    if (matches.length < maxMatches) {
      matches.push(m);
    }
  };

  for (const trace of traces) {
    // Collapse retries per scope once per trace so retry_after_error_unverified matches security.ts exactly
    const droppedByStepSpan = new Map<string, NormalizedStep>();
    if (hasFinding) {
      const byScope = new Map<string, NormalizedStep[]>();
      for (const s of trace.steps) {
        const arr = byScope.get(s.agentScopeId) ?? [];
        arr.push(s);
        byScope.set(s.agentScopeId, arr);
      }
      for (const scopeSteps of byScope.values()) {
        const res = collapseScopeRetries(scopeSteps);
        for (const d of res.droppedSteps) {
          droppedByStepSpan.set(d.spanId, d);
        }
      }
    }

    // Fast pre-check at trace level when filtering by security finding
    let traceHasMatchingFinding = false;
    let traceFindings: EmpiricalSecurityFinding[] = [];
    if (hasFinding) {
      traceFindings = runEmpiricalSecurityAudit([trace], config, privacy, {
        droppedRetrySteps: [...droppedByStepSpan.values()],
      }).filter(
        (f) =>
          matchesFindingFilter(f, filter.finding!) &&
          matchesToolFilter(f.canonicalToolKey, filter.tool),
      );
      traceHasMatchingFinding = traceFindings.length > 0;
    }

    const emittedStepFindingKeys = new Set<string>();

    for (const step of trace.steps) {
      if (!matchesToolFilter(step.canonicalToolKey, filter.tool)) continue;

      if (hasTruncated && step.ioTruncated) {
        pushMatch({
          agentSource: trace.agentSource,
          traceId: trace.traceId,
          sessionId: trace.sessionId,
          sourceFilePath: trace.sourceFilePath,
          timestamp: step.startedAt ?? trace.startedAt,
          turnIndex: step.turnIndex,
          stepIndex: step.stepIndex,
          canonicalToolKey: step.canonicalToolKey,
          reason: `[TRUNCATED] ${formatBytesShort(step.outputBytes)} (${step.ioOmittedReason ?? "truncated"})`,
          durationMs: step.durationMs,
          outputBytes: step.outputBytes,
        });
      }

      if (hasError && step.isError) {
        const errNeedle = filter.error!.trim().toLowerCase();
        const errCls = (step.errorClass ?? "other").toLowerCase();
        if (errNeedle === "any" || errNeedle === "all" || errCls === errNeedle) {
          pushMatch({
            agentSource: trace.agentSource,
            traceId: trace.traceId,
            sessionId: trace.sessionId,
            sourceFilePath: trace.sourceFilePath,
            timestamp: step.startedAt ?? trace.startedAt,
            turnIndex: step.turnIndex,
            stepIndex: step.stepIndex,
            canonicalToolKey: step.canonicalToolKey,
            reason: `[ERROR] ${errorLabel(errCls)} (duration ${formatDurationShort(step.durationMs)})`,
            durationMs: step.durationMs,
            outputBytes: step.outputBytes,
          });
        }
      }

      if (hasFinding && traceHasMatchingFinding) {
        // Audit this individual step (plus prior steps only if we need secret_or_pii_flow)
        const singleStepTrace: NormalizedTrace = {
          ...trace,
          steps: [step],
        };
        const stepDropped = droppedByStepSpan.has(step.spanId) ? [step] : [];
        const stepFindings = runEmpiricalSecurityAudit([singleStepTrace], config, privacy, {
          droppedRetrySteps: stepDropped,
        }).filter(
          (f) =>
            matchesFindingFilter(f, filter.finding!) &&
            matchesToolFilter(f.canonicalToolKey, filter.tool),
        );

        for (const f of stepFindings) {
          const dedupKey = `${step.spanId}:${f.kind}:${JSON.stringify(f.metadata)}`;
          if (emittedStepFindingKeys.has(dedupKey)) continue;
          emittedStepFindingKeys.add(dedupKey);
          pushMatch({
            agentSource: trace.agentSource,
            traceId: trace.traceId,
            sessionId: trace.sessionId,
            sourceFilePath: trace.sourceFilePath,
            timestamp: step.startedAt ?? trace.startedAt,
            turnIndex: step.turnIndex,
            stepIndex: step.stepIndex,
            canonicalToolKey: step.canonicalToolKey,
            reason: `[${f.severity.toUpperCase()}] ${findingTitles[f.kind]} [${f.kind}]${formatFindingMeta(f)}`,
            durationMs: step.durationMs,
            outputBytes: step.outputBytes,
          });
        }
      }

      if (hasToolOnly) {
        const statusTag = step.isError ? `error:${step.errorClass ?? "other"}` : "ok";
        pushMatch({
          agentSource: trace.agentSource,
          traceId: trace.traceId,
          sessionId: trace.sessionId,
          sourceFilePath: trace.sourceFilePath,
          timestamp: step.startedAt ?? trace.startedAt,
          turnIndex: step.turnIndex,
          stepIndex: step.stepIndex,
          canonicalToolKey: step.canonicalToolKey,
          reason: `[CALL] ${statusTag}, ${formatBytesShort(step.outputBytes)}, ${formatDurationShort(step.durationMs)}`,
          durationMs: step.durationMs,
          outputBytes: step.outputBytes,
        });
      }
    }

    // Handle multi-step trace findings (secret_or_pii_flow, observed_multi_origin_url) not caught on a 1-step slice
    if (hasFinding && traceHasMatchingFinding) {
      const multiStepKinds = traceFindings.filter(
        (f) => f.kind === "secret_or_pii_flow" || f.kind === "observed_multi_origin_url",
      );
      for (const f of multiStepKinds) {
        const matchingStep = trace.steps.find((s) => s.canonicalToolKey === f.canonicalToolKey);
        pushMatch({
          agentSource: trace.agentSource,
          traceId: trace.traceId,
          sessionId: trace.sessionId,
          sourceFilePath: trace.sourceFilePath,
          timestamp: matchingStep?.startedAt ?? trace.startedAt,
          turnIndex: matchingStep?.turnIndex ?? 0,
          stepIndex: matchingStep?.stepIndex ?? 0,
          canonicalToolKey: f.canonicalToolKey,
          reason: `[${f.severity.toUpperCase()}] ${findingTitles[f.kind]} [${f.kind}]${formatFindingMeta(f)}`,
          durationMs: matchingStep?.durationMs ?? null,
          outputBytes: matchingStep?.outputBytes ?? 0,
        });
      }
    }
  }

  return {
    tracesScanned: traces.length,
    totalMatches,
    matches,
  };
}

const FRIENDLY_LOCATE_AGENTS: Record<string, string> = {
  claude_code: "Claude Code",
  codex: "Codex CLI",
  factory_droid: "Factory Droid",
  antigravity: "Antigravity",
  gemini_cli: "Gemini CLI",
  opencode: "OpenCode",
  cursor: "Cursor",
};

function ansiWrap(text: string, code: string, enabled: boolean): string {
  return enabled ? `\x1b[${code}m${text}\x1b[0m` : text;
}

export function formatLocateResult(result: LocateResult, opts?: { color?: boolean }): string {
  const color = opts?.color === true;
  const bold = (s: string) => ansiWrap(s, "1", color);
  const dim = (s: string) => ansiWrap(s, "2", color);
  const cyan = (s: string) => ansiWrap(s, "36", color);
  const yellow = (s: string) => ansiWrap(s, "33", color);
  const red = (s: string) => ansiWrap(s, "31", color);

  const home = os.homedir();
  const lines: string[] = [];
  lines.push(
    `${bold("habaki locate")}  ${dim("·")}  ${bold("Local Session Drilldown")} ${dim("(RAM-only · stdout-only)")}`,
  );
  lines.push(dim("─".repeat(68)));
  lines.push(
    `${dim("Scanned")}   ${result.tracesScanned} session${result.tracesScanned === 1 ? "" : "s"}  ${dim("·")}  ${bold(`${result.totalMatches} match${result.totalMatches === 1 ? "" : "es"}`)}` +
      (result.totalMatches > result.matches.length ? dim(` (showing first ${result.matches.length})`) : ""),
  );

  if (result.matches.length === 0) {
    lines.push("");
    lines.push("No matching events found in the scanned sessions.");
    lines.push(dim('Tip: widen the window with --since 30d or run "habaki doctor" to verify detected agents.'));
    return lines.join("\n");
  }

  lines.push("");
  result.matches.forEach((match, idx) => {
    // Everything below comes from the trace, which can hold escape codes that rewrite the screen.
    const m = Object.fromEntries(
      Object.entries(match).map(([key, value]) => [key, typeof value === "string" ? printable(value) : value]),
    ) as unknown as LocateMatch;
    const fileDisplay = m.sourceFilePath
      ? m.sourceFilePath.startsWith(home)
        ? `~${m.sourceFilePath.slice(home.length)}`
        : m.sourceFilePath
      : "(in-memory)";
    const agentName = m.agentSource ? FRIENDLY_LOCATE_AGENTS[m.agentSource] ?? m.agentSource : null;
    const srcTag = agentName ? `${dim(`[${agentName}]`)} ` : "";
    const tsTag = m.timestamp ? m.timestamp.replace(/\.\d+Z$/, "Z") : "n/a";
    const coloredReason = m.reason.startsWith("[HIGH]")
      ? red(m.reason)
      : m.reason.startsWith("[TRUNCATED]") || m.reason.startsWith("[MEDIUM]") || m.reason.startsWith("[ERROR]")
        ? yellow(m.reason)
        : m.reason;
    const num = dim(`${String(idx + 1).padStart(2, " ")}.`);
    lines.push(`  ${num} ${srcTag}${coloredReason}`);
    lines.push(
      `      ${dim("Tool:")} ${cyan(m.canonicalToolKey)}  ${dim("·")}  Turn ${m.turnIndex}, Step ${m.stepIndex}  ${dim("·")}  ${dim(tsTag)}`,
    );
    lines.push(
      `      ${dim("File:")} ${fileDisplay}  ${dim(`(session ${m.sessionId ?? m.traceId})`)}`,
    );
  });
  lines.push("");
  lines.push(
    dim("Standard output only. Results include local paths and session IDs. Review them before sharing."),
  );
  return lines.join("\n");
}
