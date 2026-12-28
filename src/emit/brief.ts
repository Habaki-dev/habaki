import { plural } from "../messages.js";
import { shortToolName } from "./labels.js";
import type { LocateFilter } from "../analyze/locate.js";
import { formatUsd } from "../analyze/cost.js";
import type { ScanReport } from "../ir/workflow.js";
import { presetForScanSource } from "../presets.js";

export type BriefActionCategory =
  | "Truncation & Context"
  | "Reliability & Errors"
  | "Speed & Schema"
  | "Security & Guardrails"
  | "Automation & Policy"
  | "Telemetry Coverage";

export interface BriefAction {
  priority: number;
  category: BriefActionCategory;
  severity: "critical" | "warning" | "info" | "positive";
  headline: string;
  meaning: string;
  nextStep: string;
  command?: string;
  locateFilter?: LocateFilter;
  ctaLabel: string;
  targetTab: "overview" | "workflows" | "tools" | "security";
  targetToolFilter?: "all" | "errors" | "truncated" | "unverified";
  targetSecFilter?: "all" | "actionable" | "high" | "medium" | "low";
  targetClusterId?: string;
}

export interface BriefHealthPillar {
  id: "efficiency" | "reliability" | "security";
  label: string;
  tone: "ok" | "warn" | "danger";
  verdict: string;
  detail: string;
  targetTab: "overview" | "workflows" | "tools" | "security";
  targetToolFilter?: "all" | "errors" | "truncated" | "unverified";
  targetSecFilter?: "all" | "actionable" | "high" | "medium" | "low";
}

export interface ExecutiveBrief {
  statusTone: "ok" | "warn" | "danger";
  statusLabel: string;
  headline: string;
  plainSummary: string;
  contextNote?: string;
  healthPillars: BriefHealthPillar[];
  actions: BriefAction[];
}

const LOCAL_CODING_SOURCES = new Set([
  "local",
  "claude_code",
  "codex",
  "factory_droid",
  "antigravity",
  "gemini_cli",
  "opencode",
  "cursor",
]);

function buildLocatePrefix(source: ScanReport["source"]): string | null {
  switch (source) {
    case "local":
      return "habaki locate";
    case "claude_code":
      return "habaki locate --claude-code";
    case "codex":
      return "habaki locate --codex";
    case "factory_droid":
      return "habaki locate --factory-droid";
    case "antigravity":
      return "habaki locate --antigravity";
    case "gemini_cli":
      return "habaki locate --gemini-cli";
    case "opencode":
      return "habaki locate --opencode";
    case "cursor":
      return "habaki locate --cursor";
    case "file":
      return "habaki locate --file <traces.json>";
    case "langfuse":
    default:
      return null;
  }
}

function fmtInt(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

function fmtBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return "n/a";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function fmtDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "n/a";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 10) return `${s.toFixed(2)}s`;
  if (s < 60) return `${s.toFixed(1)}s`;
  const mins = Math.floor(s / 60);
  const remS = Math.round(s - mins * 60);
  if (mins < 60) return `${mins}m ${String(remS).padStart(2, "0")}s`;
  const hrs = Math.floor(mins / 60);
  const remM = mins % 60;
  return `${hrs}h ${String(remM).padStart(2, "0")}m`;
}

interface CandidateAction extends Omit<BriefAction, "priority"> {
  score: number;
}

/**
 * Synthesizes a deterministic, strictly privacy-safe plain-English executive summary
 * and prioritized "what to do next" action plan from a sanitized `ScanReport`.
 */
export function buildExecutiveBrief(report: ScanReport): ExecutiveBrief {
  const isLocalCodingAgent = LOCAL_CODING_SOURCES.has(report.source);
  const s = report.summary;
  const tools = report.toolsObserved ?? [];
  const bloat = report.bloatHotspots ?? [];
  const rel = report.toolReliabilityHotspots ?? [];
  const findings = report.empiricalSecurityFindings ?? [];
  const clusters = report.clusters ?? [];
  const ctx = s.contextOverhead;

  const totalCalls = tools.reduce((acc, t) => acc + t.callCount, 0);
  const totalErrors = tools.reduce((acc, t) => acc + t.errorCount, 0);
  const totalBytes = tools.reduce((acc, t) => acc + t.totalBytes, 0);
  const errorPct = totalCalls > 0 ? (totalErrors / totalCalls) * 100 : 0;
  const truncCount = s.truncationCount ?? 0;
  const truncPct = totalCalls > 0 ? (truncCount / totalCalls) * 100 : 0;

  const unverifiedTools = tools.filter((t) => !t.policy.verified);
  const compilableClusters = clusters.filter((c) => c.clusterKind !== "exploratory_session");
  const exploratoryClusters = clusters.filter((c) => c.clusterKind === "exploratory_session");
  const autoClusters = compilableClusters.filter((c) => c.enforcedTier === "auto_compilable_read_only");
  const bestCluster = compilableClusters
    .slice()
    .sort((a, b) => (b.latency.projectedLatencyDropPct ?? 0) - (a.latency.projectedLatencyDropPct ?? 0))[0];

  // Separate routine local-dev signals from high-signal security risks
  const isRoutineDevFinding = (f: (typeof findings)[number]): boolean => {
    if (!isLocalCodingAgent) return false;
    if (f.kind === "non_simple_shell") return true;
    if (f.kind === "out_of_workspace_path") return true;
    if (
      f.kind === "private_ip_or_special_url" &&
      (f.metadata.class === "localhost" ||
        f.metadata.class === "loopback_127" ||
        f.metadata.class === "unspecified_0")
    ) {
      return true;
    }
    return false;
  };

  const locatePrefix = buildLocatePrefix(report.source);
  // Keep the executable filter separate from the copyable command. Interactive
  // scans already have the exact selected traces, including stdin and custom profiles.
  function locateAction(filter: LocateFilter): Partial<BriefAction> {
    if (!locatePrefix) return {};
    const parts = [locatePrefix];
    if (filter.finding) parts.push("--finding", filter.finding);
    if (filter.error) parts.push("--error", filter.error);
    if (filter.truncated) parts.push("--truncated");
    if (filter.tool) parts.push("--tool", filter.tool);
    return { command: parts.join(" "), locateFilter: filter };
  }
  const actionableFindings = findings.filter((f) => !isRoutineDevFinding(f));
  const actionableHighFindings = actionableFindings.filter((f) => f.severity === "high");
  const routineDevFindings = findings.filter((f) => isRoutineDevFinding(f));
  const retryFindings = findings.filter((f) => f.kind === "retry_after_error_unverified");
  const piiFindings = findings.filter((f) => f.kind === "secret_or_pii_flow");
  const outOfWorkspaceFindings = findings.filter((f) => f.kind === "out_of_workspace_path");
  const credUrlFindings = findings.filter(
    (f) => f.kind === "private_ip_or_special_url" && f.metadata.class === "embedded_url_userinfo",
  );
  const jqFindings = findings.filter((f) => f.kind === "jq_env_or_file_access");
  const sensitivePathFindings = findings.filter(
    (f) => f.kind === "sensitive_path_access" || f.kind === "path_traversal",
  );
  const trustedViolationFindings = findings.filter((f) => f.kind === "trusted_arg_violation");

  const failingTools = rel.filter(
    (r) =>
      r.reasons.includes("startup_failure") ||
      (r.reasons.includes("high_error_rate") && r.errorCount >= 2),
  );
  const tailSlowTools = rel
    .filter((r) => r.reasons.includes("extreme_tail_latency") && r.p95Ms !== null && r.p95Ms >= 30_000)
    .slice()
    .sort((a, b) => (b.p95Ms ?? 0) - (a.p95Ms ?? 0));
  const timeoutTools = tools
    .filter((t) => (t.errorBreakdown?.timeout ?? 0) >= 3)
    .sort((a, b) => (b.errorBreakdown?.timeout ?? 0) - (a.errorBreakdown?.timeout ?? 0));

  const candidates: CandidateAction[] = [];

  // 1. Model wait & schema overhead (strongest lever when telemetry includes contextOverhead)
  if (
    ctx &&
    ((ctx.p50ToolSchemaBytes !== null && ctx.p50ToolSchemaBytes >= 100_000) ||
      (ctx.p50ModelMs !== null && ctx.p50ToolMs !== null && ctx.p50ModelMs > ctx.p50ToolMs * 3))
  ) {
    const modelMs = ctx.p50ModelMs;
    const toolMs = ctx.p50ToolMs;
    const modelSharePct =
      modelMs !== null && toolMs !== null && modelMs + toolMs > 0
        ? ((modelMs / (modelMs + toolMs)) * 100).toFixed(0)
        : null;
    const schemaPart =
      ctx.p50ToolSchemaBytes !== null
        ? `Tool definitions have a median size of ${fmtBytes(ctx.p50ToolSchemaBytes)} and a 95th percentile of ${fmtBytes(ctx.p95ToolSchemaBytes ?? ctx.p50ToolSchemaBytes)}`
        : "Model requests take longer than tool calls";
    const splitPart =
      modelMs !== null && toolMs !== null && modelSharePct !== null
        ? `. The model accounts for ${modelSharePct}% of combined median time (${fmtDuration(modelMs)} for the model, ${fmtDuration(toolMs)} for tools)`
        : "";
    candidates.push({
      score: 96,
      category: "Speed & Schema",
      severity: "critical",
      headline: "Shorten tool definitions to reduce input tokens",
      meaning: `${schemaPart}${splitPart}. Each request that includes tool definitions uses extra input tokens.`,
      nextStep:
        "Load non-core tools on demand (deferred tool loading) and shorten verbose tool descriptions so only active connectors are sent to the model.",
      command: "habaki schema-audit --catalog mcp-tools.json",
      ctaLabel: "View overhead",
      targetTab: "overview",
    });
  }

  // 2. Broken connectors / startup failures / high error rates
  if (failingTools.length > 0) {
    const topFail = failingTools[0]!;
    const secondFail = failingTools[1];
    const isStartup = topFail.reasons.includes("startup_failure") || topFail.errorRatePct >= 90;
    const extraCount = failingTools.length > 2 ? ` (+${failingTools.length - 2} more)` : "";
    const failingList = secondFail
      ? `${shortToolName(topFail.canonicalToolKey)} (${topFail.errorRatePct}% failed, ${fmtInt(topFail.errorCount)}/${fmtInt(topFail.callCount)}) and ${shortToolName(secondFail.canonicalToolKey)} (${secondFail.errorRatePct}% failed)${extraCount} are failing repeatedly.`
      : `${shortToolName(topFail.canonicalToolKey)} (${topFail.errorRatePct}% failed, ${fmtInt(topFail.errorCount)}/${fmtInt(topFail.callCount)}) is failing repeatedly.`;
    const unknownErrors = topFail.errorBreakdown?.unknown ?? 0;
    const unknownNote =
      unknownErrors >= 5
        ? ` ${unknownErrors === topFail.errorCount ? "All" : "Most"} ${fmtInt(unknownErrors)} failures on ${shortToolName(topFail.canonicalToolKey)} lack a structured error type, making debugging and retry rules harder.`
        : "";
    candidates.push({
      score: isStartup || topFail.errorCount >= 10 ? 94 : 74,
      category: "Reliability & Errors",
      severity: isStartup || topFail.errorCount >= 10 ? "critical" : "warning",
      headline: isStartup
        ? `Fix failing tool or connector startup (${shortToolName(topFail.canonicalToolKey)})`
        : `Investigate high failure rate on ${shortToolName(topFail.canonicalToolKey)}`,
      meaning: `${failingList}${unknownNote} Every failed call wastes a full model round-trip while the agent tries to recover.`,
      nextStep:
        "Inspect connector auth/config and return clear typed error codes (auth, validation, timeout) so failures stop turning into blind retry loops.",
      ...locateAction({ error: "any", tool: topFail.canonicalToolKey }),
      ctaLabel: "Filter failing tools",
      targetTab: "tools",
      targetToolFilter: "errors",
    });
  }

  // 3. Silent output truncation & payload bloat
  if (truncCount > 0 || (bloat.length > 0 && bloat[0]!.byteSharePct >= 50 && totalBytes >= 1_000_000)) {
    const topTruncTools = tools
      .filter((t) => (t.truncatedCalls ?? 0) > 0)
      .sort((a, b) => (b.truncatedCalls ?? 0) - (a.truncatedCalls ?? 0));
    const leadTrunc = topTruncTools[0];
    const leadBloat = bloat.slice(0, 2);
    const leadBloatShare = leadBloat.reduce((acc, b) => acc + b.byteSharePct, 0).toFixed(0);
    const heavyTrunc = truncCount >= 20 || truncPct >= 10;

    if (truncCount > 0 && leadTrunc) {
      const leadTruncCount = leadTrunc.truncatedCalls ?? 0;
      const ratioNote =
        truncPct >= 15 && truncCount <= totalCalls
          ? `Nearly ${Math.min(100, Math.round(truncPct))}% of all tool calls (${fmtInt(truncCount)} of ${fmtInt(totalCalls)})`
          : leadTruncCount === truncCount
            ? `${fmtInt(truncCount)} ${shortToolName(leadTrunc.canonicalToolKey)} output${truncCount === 1 ? "" : "s"}`
            : `${plural(truncCount, "tool output")} (led by ${shortToolName(leadTrunc.canonicalToolKey)} with ${fmtInt(leadTruncCount)} clipped)`;
      const capHint =
        leadTrunc.p95Bytes >= 38_000 && leadTrunc.p95Bytes <= 42_000
          ? ` hit the ~40 KB output cap`
          : ` ${truncCount === 1 ? "was" : "were"} cut off before the agent could read the full response`;
      candidates.push({
        score: heavyTrunc ? 90 : 76,
        category: "Truncation & Context",
        severity: heavyTrunc ? "critical" : "warning",
        headline: `Stop output clipping on ${shortToolName(leadTrunc.canonicalToolKey)} (${fmtInt(truncCount)} truncated)`,
        meaning: `${ratioNote}${capHint}. When output is silently truncated, the model misses key details and often re-runs similar commands, inflating both cost and session time.`,
        nextStep: isLocalCodingAgent
          ? "Scope verbose shell/search output (use flags like --stat, head, targeted paths, or line limits) so responses stay concise instead of hitting output caps."
          : "Add default row limits, field projections, or pagination at the tool or MCP gateway so large queries return compact summaries instead of clipped walls of text.",
        ...locateAction({ truncated: true, tool: leadTrunc.canonicalToolKey }),
        ctaLabel: "View truncated tools",
        targetTab: "tools",
        targetToolFilter: "truncated",
      });
    } else if (leadBloat.length > 0) {
      candidates.push({
        score: 68,
        category: "Truncation & Context",
        severity: "warning",
        headline: `Shrink oversized payloads from ${leadBloat.map((b) => shortToolName(b.canonicalToolKey)).join(" + ")}`,
        meaning: `Just ${leadBloat.length} tool${leadBloat.length === 1 ? "" : "s"} account for ${leadBloatShare}% of all ${fmtBytes(totalBytes)} returned to the model (p95 up to ${fmtBytes(leadBloat[0]!.p95Bytes)}).`,
        nextStep:
          "Trim unused fields or paginate results on your heaviest tools so less context window is consumed by raw dumps.",
        ...locateAction({ tool: leadBloat[0]!.canonicalToolKey }),
        ctaLabel: "Inspect payload sizes",
        targetTab: "tools",
      });
    }
  }

  // 4. Timeouts & unverified retries / extreme tail stalls
  if (retryFindings.length > 0 || timeoutTools.length > 0 || tailSlowTools.length > 0) {
    const totalRetries = retryFindings.reduce((acc, f) => acc + f.count, 0);
    const leadTimeout = timeoutTools[0];
    const leadSlow = tailSlowTools[0];
    const leadToolRaw = leadTimeout
      ? leadTimeout.canonicalToolKey
      : retryFindings[0]
        ? retryFindings[0]!.canonicalToolKey
        : leadSlow!.canonicalToolKey;
    const leadTool = shortToolName(leadToolRaw);

    if (totalRetries > 0 && leadTimeout) {
      const tCount = leadTimeout.errorBreakdown?.timeout ?? 0;
      candidates.push({
        score: 88,
        category: "Reliability & Errors",
        severity: "critical",
        headline: `Guard long-running ${leadTool} calls (${plural(tCount, "timeout")}, ${fmtInt(totalRetries)} unsafe ${totalRetries === 1 ? "retry" : "retries"} overall)`,
        meaning: `${leadTool} timed out ${plural(tCount, "time")}${leadTimeout.p95Ms === null ? "" : ` (p95 ${fmtDuration(leadTimeout.p95Ms)})`}. Across all tools, ${fmtInt(totalRetries)} ${totalRetries === 1 ? "retry had" : "retries had"} an unknown outcome on the first attempt.`,
        nextStep:
          "Break slow commands/jobs into smaller steps with explicit timeouts, and mark which tools are safe to retry vs. one-shot writes in habaki.config.json.",
        ...locateAction({ error: "timeout", tool: leadTimeout.canonicalToolKey }),
        ctaLabel: "Review retry findings",
        targetTab: "security",
        targetSecFilter: routineDevFindings.length > 0 ? "actionable" : "high",
      });
    } else if (totalRetries > 0) {
      candidates.push({
        score: 84,
        category: "Security & Guardrails",
        severity: "critical",
        headline: `Check whether it is safe to retry ${leadTool} (${fmtInt(totalRetries)} unverified ${totalRetries === 1 ? "retry" : "retries"})`,
        meaning: `The agent retried ${leadTool} without confirming it was read-only. Retrying a write can duplicate a change.`,
        nextStep:
          "Classify the tool as read_only or mutating (with idempotency keys / human approval) in habaki.config.json before automating.",
        ...locateAction({ finding: "retry_after_error_unverified", tool: leadToolRaw }),
        ctaLabel: "Review security",
        targetTab: "security",
        targetSecFilter: routineDevFindings.length > 0 ? "actionable" : "high",
      });
    } else if (leadSlow) {
      const sameMedAndTail =
        leadSlow.p50Ms !== null &&
        leadSlow.p95Ms !== null &&
        Math.abs(leadSlow.p95Ms - leadSlow.p50Ms) < 1000;
      const slowMeaning = sameMedAndTail
        ? `${leadTool} calls consistently stall around ${fmtDuration(leadSlow.p95Ms)}, dragging out session wait times.`
        : `Typical ${leadTool} calls finish in ${fmtDuration(leadSlow.p50Ms)}, but the slowest 5% spike up to ${fmtDuration(leadSlow.p95Ms)}, dragging out wait times.`;
      candidates.push({
        score: 72,
        category: "Reliability & Errors",
        severity: "warning",
        headline: `Investigate extreme tail stalls on ${leadTool} (p95 ${fmtDuration(leadSlow.p95Ms)})`,
        meaning: slowMeaning,
        nextStep:
          "Check why occasional calls hang (network timeouts, blocking waits, or polling loops) and add hard timeouts or async handoffs.",
        ...locateAction({ tool: leadSlow.canonicalToolKey }),
        ctaLabel: "Inspect latency",
        targetTab: "tools",
      });
    }
  }

  // 5. High-signal security findings (credentials in URL, sensitive paths, PII flow, out-of-workspace, trusted arg)
  const nonRoutineOutOfWorkspace = isLocalCodingAgent ? [] : outOfWorkspaceFindings;
  const severeSecCount =
    actionableHighFindings.length +
    piiFindings.length +
    sensitivePathFindings.length +
    trustedViolationFindings.length +
    credUrlFindings.length +
    jqFindings.length;
  if (severeSecCount > 0 || nonRoutineOutOfWorkspace.length > 0) {
    const highlights: string[] = [];
    let primaryFindingFilter = "any";
    if (credUrlFindings.length > 0) {
      highlights.push("credentials embedded directly inside a URL");
      if (primaryFindingFilter === "any") primaryFindingFilter = "embedded_url_userinfo";
    }
    if (sensitivePathFindings.length > 0) {
      highlights.push("access to sensitive paths or path traversal");
      if (primaryFindingFilter === "any") primaryFindingFilter = sensitivePathFindings[0]!.kind;
    }
    if (trustedViolationFindings.length > 0) {
      highlights.push("untrusted data reaching a privileged argument");
      if (primaryFindingFilter === "any") primaryFindingFilter = "trusted_arg_violation";
    }
    if (jqFindings.length > 0) {
      highlights.push("jq flags that can read environment variables or local files");
      if (primaryFindingFilter === "any") primaryFindingFilter = "jq_env_or_file_access";
    }
    if (piiFindings.length > 0) {
      const piiEvents = piiFindings.reduce((acc, f) => acc + f.count, 0);
      highlights.push(`${fmtInt(piiEvents)} cross-tool email/PII transfer${piiEvents === 1 ? "" : "s"}`);
      if (primaryFindingFilter === "any") primaryFindingFilter = "secret_or_pii_flow";
    }
    if (nonRoutineOutOfWorkspace.length > 0) {
      const oowEvents = nonRoutineOutOfWorkspace.reduce((acc, f) => acc + f.count, 0);
      highlights.push(`${fmtInt(oowEvents)} file operations outside the active workspace`);
      if (primaryFindingFilter === "any") primaryFindingFilter = "out_of_workspace_path";
    }

    if (highlights.length > 0) {
      const hasCriticalSec =
        credUrlFindings.length > 0 ||
        sensitivePathFindings.length > 0 ||
        trustedViolationFindings.length > 0 ||
        jqFindings.length > 0 ||
        (!isLocalCodingAgent && actionableHighFindings.length > 0);
      const secStepParts: string[] = ["Inspect the Security tab to confirm which accesses are expected"];
      if (credUrlFindings.length > 0) secStepParts.push("remove embedded credentials from URLs");
      if (jqFindings.length > 0) secStepParts.push("disable jq file/env flags on untrusted input");
      secStepParts.push("lock approved boundaries into a habaki contract");
      candidates.push({
        score: hasCriticalSec ? 86 : 66,
        category: "Security & Guardrails",
        severity: hasCriticalSec ? "critical" : "warning",
        headline: hasCriticalSec
          ? "Review high-risk security signals before sharing or automating"
          : "Audit cross-tool data flows and workspace boundaries",
        meaning: `The scan found ${highlights[0]}. ${highlights.slice(1).map(item => `It also found ${item}.`).join(" ")}`,
        nextStep: `${secStepParts.join(", ")}.`,
        ...(locatePrefix
          ? locateAction({ finding: primaryFindingFilter })
          : { command: "habaki compliance --report <report.json> --out ./compliance" }),
        ctaLabel: "Open Security audit",
        targetTab: "security",
        targetSecFilter: routineDevFindings.length > 0 ? "actionable" : hasCriticalSec ? "high" : "all",
      });
    }
  }

  // 6. Workflow automation & policy verification (skip on contract-backed scans so the brief stays focused on outcomes, cost, errors & security)
  if (!s.efficiency && compilableClusters.length > 0 && bestCluster) {
    const drop = bestCluster.latency.projectedLatencyDropPct;
    const dropText = drop !== null ? `up to ${drop}% faster` : "significantly faster";
    if (autoClusters.length > 0) {
      const topSavings = autoClusters[0]!.cost?.projectedSavingsPer1kRunsUsd;
      const savingsNote =
        topSavings !== null && topSavings !== undefined && topSavings >= 1
          ? ` (saving ~${formatUsd(topSavings)} per 1,000 runs)`
          : "";
      candidates.push({
        score: 70,
        category: "Automation & Policy",
        severity: "positive",
        headline: `Compile ${autoClusters.length} verified workflow${autoClusters.length === 1 ? "" : "s"} into deterministic code`,
        meaning: `${autoClusters.length} repeating workflow${autoClusters.length === 1 ? " is" : "s are"} read-only and verified. Replacing the model loop with a deterministic fast-path can run ${dropText}${savingsNote} with zero LLM turn overhead.`,
        nextStep: `Generate runnable TypeScript, Python & MCP tool code for ${autoClusters[0]!.clusterId} and gate regressions in CI.`,
        command: `habaki blueprint ${autoClusters[0]!.clusterId} --report <report.json> --out ./blueprint`,
        ctaLabel: "Inspect workflow",
        targetTab: "workflows",
        targetClusterId: autoClusters[0]!.clusterId,
      });
    } else if (s.telemetryMode === "metadata_only") {
      candidates.push({
        score: 72,
        category: "Telemetry Coverage",
        severity: "info",
        headline: `Run a dev/staging I/O scan to unlock ${compilableClusters.length} repeating workflow${compilableClusters.length === 1 ? "" : "s"}`,
        meaning: `Found ${compilableClusters.length} repeated routines (${dropText} tool-floor potential), but production telemetry stripped tool inputs and outputs so argument wiring could not be verified automatically.`,
        nextStep:
          "Scan a dev or staging trace export with full I/O (or local coding-agent session transcripts) to mine deterministic argument bindings and generate ready-to-run blueprints.",
        ctaLabel: "Inspect workflows",
        targetTab: "workflows",
        targetClusterId: bestCluster.clusterId,
      });
    } else if (unverifiedTools.length > 0) {
      const singular = compilableClusters.length === 1;
      const presetHint = presetForScanSource(report.source) ?? "auto";
      candidates.push({
        score: 64,
        category: "Automation & Policy",
        severity: "info",
        headline: `Verify tool policies to unlock workflow compilation (${fmtInt(unverifiedTools.length)} unverified)`,
        meaning: `${compilableClusters.length} repeating workflow${singular ? " spends most of its" : "s spend most of their"} time waiting on LLM turns (${bestCluster.clusterId}: ${fmtDuration(bestCluster.latency.medianTraceMs)} median vs. ${fmtDuration(bestCluster.latency.projectedToolCriticalPathMs)} tool time), but ${singular ? "is" : "are"} held back because tools aren't marked read-only vs. mutating yet.`,
        nextStep:
          "Generate a starter policy with habaki init --preset, review any remaining custom tools in habaki.config.json, re-scan, then compile a blueprint for your highest-value routine.",
        command: `habaki init --preset ${presetHint} --from-report <report.json> --out habaki.config.json`,
        ctaLabel: "Open Workflows",
        targetTab: "workflows",
        targetClusterId: bestCluster.clusterId,
      });
    }
  } else if (!s.efficiency && unverifiedTools.length > 0 && tools.length > 0) {
    const presetHint = presetForScanSource(report.source) ?? "auto";
    const exploratoryNote =
      exploratoryClusters.length > 0
        ? ` (${fmtInt(exploratoryClusters.length)} freeform exploratory coding session pattern${exploratoryClusters.length === 1 ? "" : "s"} were excluded from deterministic compilation)`
        : "";
    candidates.push({
      score: 48,
      category: "Automation & Policy",
      severity: "info",
      headline: "Establish a baseline policy and wider scan window",
      meaning: `Across ${plural(s.tracesClosed, "session")}, no repeatable multi-step workflow with deterministic dataflow clustered${exploratoryNote}, and ${plural(unverifiedTools.length, "observed tool")} ${unverifiedTools.length === 1 ? "has" : "have"} unverified side-effect policies.`,
      nextStep:
        "Bootstrap habaki.config.json with a starter preset, filter to a specific slash command (--match) or production routine to discover compilable workflows, and enforce behavioral contracts in CI.",
      command: `habaki init --preset ${presetHint} --from-report <report.json> --out habaki.config.json`,
      ctaLabel: "Review tools",
      targetTab: "tools",
      targetToolFilter: "unverified",
    });
  }

  // 6b. Low prompt-cache hit rate when token volume is meaningful
  const cost = s.cost;
  if (
    cost &&
    cost.totalInputTokens >= 200_000 &&
    cost.cacheHitRatePct !== null &&
    cost.cacheHitRatePct < 25 &&
    cost.estimatedTotalUsd !== null &&
    cost.estimatedTotalUsd >= 0.25
  ) {
    candidates.push({
      score: 62,
      category: "Speed & Schema",
      severity: "warning",
      headline: `Improve prompt caching (only ${cost.cacheHitRatePct}% cache hit across ${formatUsd(cost.estimatedTotalUsd)} spend)`,
      meaning: `Across ${fmtInt(cost.totalInputTokens)} input tokens, fewer than a quarter hit prompt cache. Re-sending changing prefixes or unordered tool lists on every turn multiplies input spend.`,
      nextStep:
        "Keep system prompts and tool definitions in a stable canonical order before dynamic user context, and add explicit cache breakpoints on static prefixes.",
      ctaLabel: "View cost breakdown",
      targetTab: "overview",
    });
  }

  // Handle empty scans honestly (0 completed sessions) so newcomers get clear onboarding instead of "0 runs look clean"
  if (s.tracesClosed === 0) {
    const emptyPillars: ExecutiveBrief["healthPillars"] = [
      {
        id: "efficiency",
        label: "Efficiency & Cost",
        tone: "ok",
        verdict: "No Data",
        detail: "0 completed sessions scanned",
        targetTab: "overview",
      },
      {
        id: "reliability",
        label: "Reliability",
        tone: "ok",
        verdict: "No Data",
        detail: "0 tool executions recorded",
        targetTab: "tools",
      },
      {
        id: "security",
        label: "Security & Policy",
        tone: "ok",
        verdict: "No Data",
        detail: "Nothing to audit yet",
        targetTab: "security",
      },
    ];
    if (report.source === "file") {
      return {
        statusTone: "warn",
        statusLabel: "No Traces",
        headline: "No supported traces found in this export.",
        plainSummary:
          "Provide a local JSON or JSONL export in Langfuse (with traceId and observations), OTLP resourceSpans, OpenInference, LangSmith, or local coding-agent format. Try habaki protect --demo to see a complete synthetic workflow.",
        healthPillars: emptyPillars,
        actions: [
          {
            priority: 1,
            category: "Telemetry Coverage",
            severity: "warning",
            headline: "Check the export format and trace records",
            meaning:
              "Provide Langfuse JSON/JSONL (with traceId and observations), OTLP resourceSpans, OpenInference, LangSmith or local JSONL.",
            nextStep: "Run the bundled offline demo or verify your trace export format.",
            command: "habaki protect --demo",
            ctaLabel: "Try demo",
            targetTab: "overview",
          },
          {
            priority: 2,
            category: "Telemetry Coverage",
            severity: "info",
            headline: s.efficiency
              ? "Verify the export and selector against your contract"
              : "Review a workflow export with strict record checks",
            meaning: s.efficiency
              ? "Check that the export contains completed cases matching your contract scope."
              : "Use at least 3 known-good training cases and 1 independent holdout offline.",
            nextStep: s.efficiency
              ? "Run habaki check on the candidate export with your contract."
              : "Run habaki protect on known-good training and holdout exports.",
            command: s.efficiency
              ? "habaki check --contract review/contract.json --file candidate.json --offline --format markdown"
              : "habaki protect --file train.json --holdout holdout.json --out ./review",
            ctaLabel: "Review tools",
            targetTab: "tools",
          },
        ],
      };
    }
    if (report.source === "langfuse") {
      return {
        statusTone: "warn",
        statusLabel: "No Traces",
        headline: "No completed traces matched this Langfuse query.",
        plainSummary:
          "Widen --since or adjust --tags, --environment, or --name to include completed traces, or run habaki protect --demo offline to explore a synthetic workflow.",
        healthPillars: emptyPillars,
        actions: [
          {
            priority: 1,
            category: "Telemetry Coverage",
            severity: "info",
            headline: "Run the bundled offline walkthrough",
            meaning:
              "See how habaki catches a skipped required action and verifies the repair without touching external services.",
            nextStep: "Run the offline protect demo.",
            command: "habaki protect --demo",
            ctaLabel: "Try demo",
            targetTab: "overview",
          },
        ],
      };
    }
    const inFlight = s.tracesSkippedInFlight ?? 0;
    const headline =
      inFlight > 0
        ? `Skipped ${fmtInt(inFlight)} active in-flight session${inFlight === 1 ? "" : "s"} (no completed sessions in this window yet).`
        : "No completed agent sessions found in this scan window.";
    const plainSummary =
      inFlight > 0
        ? `habaki only analyzes completed sessions so metrics aren't skewed mid-run. Finish the active session, widen the lookback window (--since 30d), or try the interactive sample demo.`
        : `habaki checked the default local agent directories and found no matching closed sessions. If you use a custom profile folder, pass --sessions-dir, or run habaki demo --open to explore a full sample report.`;
    return {
      statusTone: "warn",
      statusLabel: "No Closed Sessions",
      headline,
      plainSummary,
      healthPillars: emptyPillars,
      actions: [
        {
          priority: 1,
          category: "Telemetry Coverage",
          severity: "info",
          headline: "Explore habaki on bundled sample data (zero setup)",
          meaning:
            "Explore costs, truncated outputs, security findings, and repeated workflows using sample sessions.",
          nextStep: "Run the built-in interactive demo report.",
          command: "habaki demo --open",
          ctaLabel: "Try demo",
          targetTab: "overview",
        },
        {
          priority: 2,
          category: "Telemetry Coverage",
          severity: "info",
          headline: "Widen lookback window or point to a custom profile folder",
          meaning:
            "Custom profiles (like ~/.claude-work) or older sessions outside the default 14d window won't show up until targeted.",
          nextStep: "Pass --since 30d or --sessions-dir <path> to scan your profile.",
          command: "habaki scan --since 30d --open",
          ctaLabel: "Review tools",
          targetTab: "tools",
        },
      ],
    };
  }

  // A skipped action generates no tool error. Give it its own reliability signal.
  const e = s.efficiency;
  const incomplete = e && (!e.eligible || e.succeeded !== e.eligible);
  const outcomeSummary = e && (e.eligible
    ? `${fmtInt(e.succeeded)}/${fmtInt(e.eligible)} required outcomes verified · ${fmtInt(e.failed)} failed · ${fmtInt(e.unverified)} unverified`
    : "No cases matched the reviewed outcome rule");
  if (incomplete && outcomeSummary) {
    candidates.push({
      score: 100,
      category: "Reliability & Errors",
      severity: e.failed ? "critical" : "warning",
      headline: e.eligible ? "Review incomplete outcomes" : "Check evaluation coverage",
      meaning: outcomeSummary + ".",
      nextStep: "Run the strict check with the same contract, policy and traces for a repair plan. Verify delivery before retrying an uncertain write.",
      ...(report.source === "file" ? {
        command: "habaki check --contract contract.json --file traces.json --offline --format markdown",
      } : {}),
      ctaLabel: "Review outcomes",
      targetTab: "overview",
    });
  }

  // With no tool calls there is nothing to judge. An export that lost its tool spans looks the same.
  const noToolCalls = !e && totalCalls === 0;
  const runs = `${fmtInt(s.tracesClosed)} run${s.tracesClosed === 1 ? "" : "s"}`;
  if (noToolCalls) {
    candidates.push({
      score: 99,
      category: "Telemetry Coverage",
      severity: "warning",
      headline: `No tool calls were read from ${s.tracesClosed === 1 ? "this run" : `these ${runs}`}`,
      meaning: report.source === "local"
        ? "These sessions may not have used tools. habaki has no tool calls to check."
        : "Either the agent used no tools, or the export left them out or names them in a way habaki does not read. See docs/support-matrix.md.",
      nextStep: report.source === "local"
        ? "Scan a longer period with --since 30d."
        : "Compare your export with the frameworks and trace formats listed in docs/support-matrix.md.",
      ctaLabel: "Check coverage",
      targetTab: "tools",
    });
  }

  // Fallback positive action if the scan is genuinely clean
  if (candidates.length === 0) {
    if (e) {
      candidates.push({
        score: 50,
        category: "Automation & Policy",
        severity: "positive",
        headline: "Compare this verified run against your baseline in CI",
        meaning:
          "Every eligible case met the reviewed outcome rule with no major errors or security blockers.",
        nextStep:
          "Compare this report against baseline.json with habaki diff (or use habaki check --baseline for a single-command gate).",
        command: "habaki diff review/baseline.json after.json --fail-on-regression",
        ctaLabel: "Review outcomes",
        targetTab: "overview",
      });
    } else {
      candidates.push({
        score: 50,
        category: "Automation & Policy",
        severity: "positive",
        headline: "Lock this clean baseline into CI regression checks",
        meaning:
          "Output sizes, error rates, and security findings stayed below alert thresholds.",
        nextStep:
          "Export a contract file and run habaki check in CI so future prompt, model, or tool changes can't silently introduce regressions.",
        command: "habaki check --contract contracts.schema.json --file <traces.json>",
        ctaLabel: "Inspect tools",
        targetTab: "tools",
      });
    }
  }

  // Sort by impact score and keep top 4 distinct actions
  candidates.sort((a, b) => b.score - a.score);
  const actions: BriefAction[] = candidates.slice(0, 4).map((c, idx) => ({
    priority: idx + 1,
    category: c.category,
    severity: c.severity,
    headline: c.headline,
    meaning: c.meaning,
    nextStep: c.nextStep,
    ...(c.command ? { command: c.command } : {}),
    ...(c.locateFilter ? { locateFilter: c.locateFilter } : {}),
    ctaLabel: c.ctaLabel,
    targetTab: c.targetTab,
    ...(c.targetToolFilter ? { targetToolFilter: c.targetToolFilter } : {}),
    ...(c.targetSecFilter ? { targetSecFilter: c.targetSecFilter } : {}),
    ...(c.targetClusterId ? { targetClusterId: c.targetClusterId } : {}),
  }));

  // Determine overall status tone & plain-English headline + summary
  const criticalCount = actions.filter((a) => a.severity === "critical").length;
  const warningCount = actions.filter((a) => a.severity === "warning").length;
  const hasCritical = criticalCount > 0;
  const hasWarning = warningCount > 0;
  const statusTone: "ok" | "warn" | "danger" = hasCritical ? "danger" : hasWarning ? "warn" : "ok";
  const statusLabel =
    hasCritical
      ? `${criticalCount} priorit${criticalCount === 1 ? "y" : "ies"} to fix`
      : hasWarning
        ? `${warningCount} item${warningCount === 1 ? "" : "s"} to review`
        : e?.eligible ? "Healthy Baseline" : "Actions not checked";

  const leadFail = failingTools[0];
  const significantFailure = Boolean(
    leadFail &&
      (leadFail.reasons.includes("startup_failure") ||
        leadFail.errorCount >= 5 ||
        (leadFail.errorRatePct >= 90 && leadFail.errorCount >= 3)),
  );
  const topAction = actions[0];

  let headline = "";
  if (incomplete && outcomeSummary) {
    headline = outcomeSummary + ".";
  } else if (noToolCalls) {
    headline = `No tool calls were read from ${s.tracesClosed === 1 ? "this run" : `these ${runs}`}, so habaki cannot say whether ${s.tracesClosed === 1 ? "it is" : "they are"} healthy.`;
  } else if (statusTone === "ok") {
    // Without a rule nobody looked at whether the agent did its job, so a quiet scan isn't a clean run.
    headline = `No slow, failing or risky tool calls stood out in ${s.tracesClosed === 1 ? "this agent run" : `these ${fmtInt(s.tracesClosed)} agent runs`}. ` +
      (e?.eligible ? `${outcomeSummary}.` : "Whether the agent did its job wasn't checked.");
  } else if (ctx && ctx.p50ToolSchemaBytes !== null && ctx.p50ToolSchemaBytes >= 100_000) {
    headline = `Tool definitions have a median size of ${fmtBytes(ctx.p50ToolSchemaBytes)}${significantFailure ? ", and some tools fail repeatedly" : ""}.`;
  } else if (truncPct >= 15) {
    headline = `${Math.round(truncPct)}% of tool outputs were cut short. Missing results can lead to retries.`;
  } else if (retryFindings.length > 0 && timeoutTools.length > 0) {
    headline =
      truncCount > 0
        ? `Long-running shell timeouts, unverified retries, and ${plural(truncCount, "clipped output")} are the biggest sources of drag.`
        : "Long-running tool timeouts and unverified retries are the biggest sources of drag.";
  } else if (significantFailure && leadFail) {
    headline = `Repeated tool failures on ${shortToolName(leadFail.canonicalToolKey)} are stalling agent runs and wasting turns.`;
  } else if (truncCount >= 20) {
    headline = `${plural(truncCount, "tool output")} ${truncCount === 1 ? "was" : "were"} clipped at size limits, forcing extra model turns.`;
  } else if (actionableHighFindings.length > 0) {
    headline = `Found ${actionableHighFindings.length} high-severity governance signal${actionableHighFindings.length === 1 ? "" : "s"} to review before automating these workflows.`;
  } else if (leadFail) {
    headline = `Repeated tool failures on ${shortToolName(leadFail.canonicalToolKey)} are stalling agent runs and wasting turns.`;
  } else if (topAction && topAction.severity !== "positive") {
    headline = `${topAction.headline}.`;
  } else {
    headline = `A handful of tools drive most of your payload size and wait time; targeted fixes will pay off quickly.`;
  }

  // Synthesize 3 plain-English health pillars for instant stakeholder scanning
  const cacheHit = cost?.cacheHitRatePct ?? null;
  let efficiencyPillar: BriefHealthPillar;
  if (ctx && ctx.p50ToolSchemaBytes !== null && ctx.p50ToolSchemaBytes >= 100_000) {
    efficiencyPillar = {
      id: "efficiency",
      label: "Efficiency & Cost",
      tone: "danger",
      verdict: "Large tool schemas",
      detail: `${fmtBytes(ctx.p50ToolSchemaBytes)} median tool list sent every turn`,
      targetTab: "overview",
    };
  } else if (truncCount >= 20 || truncPct >= 10) {
    efficiencyPillar = {
      id: "efficiency",
      label: "Efficiency & Cost",
      tone: "warn",
      verdict: "Output Clipping",
      detail:
        plural(truncCount, "clipped output") +
        (cacheHit !== null ? ` · ${cacheHit}% cache hit` : ""),
      targetTab: "tools",
      targetToolFilter: "truncated",
    };
  } else if (
    cost &&
    cost.totalInputTokens >= 200_000 &&
    cacheHit !== null &&
    cacheHit < 25
  ) {
    efficiencyPillar = {
      id: "efficiency",
      label: "Efficiency & Cost",
      tone: "warn",
      verdict: "Low Cache Reuse",
      detail: `Only ${cacheHit}% of prompt input tokens cached`,
      targetTab: "overview",
    };
  } else if (truncCount > 0) {
    efficiencyPillar = {
      id: "efficiency",
      label: "Efficiency & Cost",
      tone: "warn",
      verdict: "Minor Clipping",
      detail: `${fmtInt(truncCount)} output${truncCount === 1 ? "" : "s"} cut off at size cap`,
      targetTab: "tools",
      targetToolFilter: "truncated",
    };
  } else if (cacheHit !== null && cacheHit >= 70) {
    efficiencyPillar = {
      id: "efficiency",
      label: "Efficiency & Cost",
      tone: "ok",
      verdict: "High Efficiency",
      detail: `${cacheHit}% prompt cache hit · compact outputs`,
      targetTab: "overview",
    };
  } else {
    efficiencyPillar = {
      id: "efficiency",
      label: "Efficiency & Cost",
      tone: "ok",
      verdict: "Compact Payloads",
      detail: `0 truncated calls · ${fmtBytes(totalBytes)} captured`,
      targetTab: "tools",
    };
  }

  let reliabilityPillar: BriefHealthPillar;
  const hasSevereFail =
    failingTools.some(
      (r) => r.reasons.includes("startup_failure") || (r.errorRatePct >= 90 && r.errorCount >= 5),
    ) || errorPct >= 10;
  if (incomplete && outcomeSummary) {
    reliabilityPillar = {
      id: "reliability",
      label: "Reliability",
      tone: e.failed ? "danger" : "warn",
      verdict: e.failed ? "Outcome failed" : "Outcome unverified",
      detail: outcomeSummary,
      targetTab: "overview",
    };
  } else if (hasSevereFail) {
    reliabilityPillar = {
      id: "reliability",
      label: "Reliability",
      tone: "danger",
      verdict: "Degraded",
      detail: `${failingTools.length > 0 ? `${fmtInt(failingTools.length)} failing tool${failingTools.length === 1 ? "" : "s"} · ` : ""}${errorPct.toFixed(1)}% error rate`,
      targetTab: "tools",
      targetToolFilter: "errors",
    };
  } else if (timeoutTools.length > 0 && retryFindings.length > 0) {
    const topTimeoutCount = timeoutTools[0]!.errorBreakdown?.timeout ?? 0;
    reliabilityPillar = {
      id: "reliability",
      label: "Reliability",
      tone: "danger",
      verdict: "Timeout Drag",
      detail: `${fmtInt(topTimeoutCount)} ${shortToolName(timeoutTools[0]!.canonicalToolKey)} timeouts · ${errorPct.toFixed(1)}% error rate`,
      targetTab: "tools",
      targetToolFilter: "errors",
    };
  } else if (failingTools.length > 0 || tailSlowTools.length > 0 || errorPct >= 3) {
    reliabilityPillar = {
      id: "reliability",
      label: "Reliability",
      tone: "warn",
      verdict: "Review errors",
      detail:
        `${fmtInt(totalErrors)} error${totalErrors === 1 ? "" : "s"} (${errorPct.toFixed(1)}%)` +
        (tailSlowTools.length > 0 ? ` · p95 up to ${fmtDuration(tailSlowTools[0]!.p95Ms)}` : ""),
      targetTab: "tools",
      targetToolFilter: failingTools.length > 0 ? "errors" : "all",
    };
  } else {
    reliabilityPillar = {
      id: "reliability",
      label: "Reliability",
      tone: "ok",
      verdict: "Steady",
      detail: `${totalErrors === 0 ? "0 tool errors" : `${errorPct.toFixed(1)}% error rate`} · no major stalls`,
      targetTab: "tools",
    };
  }

  let securityPillar: BriefHealthPillar;
  if (actionableHighFindings.length > 0) {
    securityPillar = {
      id: "security",
      label: "Security & Policy",
      tone: "danger",
      verdict: "Review risks",
      detail:
        `${fmtInt(actionableHighFindings.length)} high-risk rule${actionableHighFindings.length === 1 ? "" : "s"}` +
        (routineDevFindings.length > 0 ? ` · ${fmtInt(routineDevFindings.length)} routine local` : ""),
      targetTab: "security",
      targetSecFilter: routineDevFindings.length > 0 ? "actionable" : "high",
    };
  } else if (actionableFindings.length > 0) {
    securityPillar = {
      id: "security",
      label: "Security & Policy",
      tone: "warn",
      verdict: "Audit Flows",
      detail: `${fmtInt(actionableFindings.length)} governance signal${actionableFindings.length === 1 ? "" : "s"} to verify`,
      targetTab: "security",
      targetSecFilter: routineDevFindings.length > 0 ? "actionable" : "all",
    };
  } else if (routineDevFindings.length > 0) {
    securityPillar = {
      id: "security",
      label: "Security & Policy",
      tone: "ok",
      verdict: "Local Dev Only",
      detail: `0 high-risk alerts · ${fmtInt(routineDevFindings.length)} routine local`,
      targetTab: "security",
      targetSecFilter: "all",
    };
  } else if (!s.efficiency && unverifiedTools.length > 0 && tools.length > 0) {
    securityPillar = {
      id: "security",
      label: "Security & Policy",
      tone: "warn",
      verdict: "Default-Closed",
      detail: `0 active risks · ${fmtInt(unverifiedTools.length)} unverified tool polic${unverifiedTools.length === 1 ? "y" : "ies"}`,
      targetTab: "tools",
      targetToolFilter: "unverified",
    };
  } else {
    securityPillar = {
      id: "security",
      label: "Security & Policy",
      tone: "ok",
      verdict: "Verified Clean",
      detail: "No security findings · policies verified",
      targetTab: "security",
    };
  }

  if (noToolCalls) {
    if (reliabilityPillar.tone === "ok") {
      reliabilityPillar = { ...reliabilityPillar, tone: "warn", verdict: "No Data", detail: "0 tool calls read" };
    }
    if (securityPillar.tone === "ok") {
      securityPillar = { ...securityPillar, tone: "warn", verdict: "No Data", detail: "0 tool calls read" };
    }
    if (efficiencyPillar.verdict === "Compact Payloads") {
      efficiencyPillar = { ...efficiencyPillar, tone: "warn", verdict: "No Data", detail: "0 tool calls read" };
    }
  }
  const healthPillars: BriefHealthPillar[] = [efficiencyPillar, reliabilityPillar, securityPillar];

  // Build concise 2-sentence plain-English overview
  const summarySentences: string[] = [];
  if (e) {
    // A closed trace is not proof of a completed task. In particular, a skipped
    // call contributes no tool error and can make an unsuccessful run look clean.
    const missed = e.reasons?.outcome_missing ?? 0;
    if (!e.eligible) {
      summarySentences.push("Check the case labels and agent scope before drawing conclusions from this export.");
    } else if (Number.isSafeInteger(missed) && missed > 0 && missed <= e.failed) {
      summarySentences.push(`The required action is missing from ${fmtInt(missed)} eligible ${missed === 1 ? "case" : "cases"}.`);
      if (totalCalls && !totalErrors) {
        summarySentences.push(`The ${fmtInt(totalCalls)} recorded tool call${totalCalls === 1 ? "" : "s"} showed no errors.`);
      }
    } else if (e.failed) {
      summarySentences.push("Review the failed cases below. Test the repair against the same inputs and contract.");
    } else if (!e.unverified) {
      summarySentences.push("Every eligible case met the reviewed outcome rule. The full contract check also covers tool permissions and other constraints.");
    }
    if (e.unverified) {
      summarySentences.push("Some outcomes lack conclusive evidence. Confirm delivery before retrying a write.");
    }
  } else if (totalCalls === 0) {
    summarySentences.push(
      `Analyzed ${fmtInt(s.tracesClosed)} closed session${s.tracesClosed === 1 ? "" : "s"} with no recorded tool executions.`,
    );
  } else {
    const errPhrase =
      totalErrors === 0
        ? "with zero errors"
        : `with ${fmtInt(totalErrors)} error${totalErrors === 1 ? "" : "s"} (${errorPct.toFixed(1)}%)`;
    const truncPhrase =
      truncCount > 0 ? ` and ${plural(truncCount, "output")} cut off at size limits` : "";
    const costPhrase =
      s.cost?.estimatedTotalUsd !== null && s.cost?.estimatedTotalUsd !== undefined && s.cost.estimatedTotalUsd > 0
        ? ` (~${formatUsd(s.cost.estimatedTotalUsd)} est. API cost)`
        : "";
    summarySentences.push(
      `Across ${plural(s.tracesClosed, "completed session")}, your agent made ${plural(totalCalls, "tool call")} transferring ${fmtBytes(totalBytes)}${costPhrase} ${errPhrase}${truncPhrase}.`,
    );
  }

  if (!e && bloat.length >= 2) {
    const top2Pct = (bloat[0]!.byteSharePct + bloat[1]!.byteSharePct).toFixed(0);
    summarySentences.push(
      `Just two tools (${shortToolName(bloat[0]!.canonicalToolKey)} and ${shortToolName(bloat[1]!.canonicalToolKey)}) generated ${top2Pct}% of all data fed back into the model${
        compilableClusters.length > 0 && bestCluster && bestCluster.latency.projectedLatencyDropPct !== null
          ? `, and ${compilableClusters.length} repeating workflow${compilableClusters.length === 1 ? "" : "s"} spent up to ${bestCluster.latency.projectedLatencyDropPct}% of runtime waiting on LLM turns rather than tools.`
          : "."
      }`,
    );
  } else if (!e && compilableClusters.length > 0 && bestCluster && bestCluster.latency.projectedLatencyDropPct !== null) {
    summarySentences.push(
      `${compilableClusters.length} repeating workflow${compilableClusters.length === 1 ? "" : "s"} ${compilableClusters.length === 1 ? "was" : "were"} detected, spending up to ${bestCluster.latency.projectedLatencyDropPct}% of wall-clock time waiting on model turns instead of tool execution.`,
    );
  }

  // Calm contextual qualifier so laymen don't misread local-dev vs production signals
  let contextNote: string | undefined;
  if (isLocalCodingAgent && routineDevFindings.length > 0) {
    const routineEvents = routineDevFindings.reduce((acc, f) => acc + f.count, 0);
    contextNote = `Local coding-agent context: ${plural(routineEvents, "Security tab event")} ${routineEvents === 1 ? "is a piped shell script or localhost dev check" : "are piped shell scripts or localhost dev checks"} (routine for interactive local coding, and only risky if this agent runs unattended in production). Prioritize the numbered steps below first.`;
  } else if (s.telemetryMode === "metadata_only" && !noToolCalls) {
    contextNote =
      "Metadata-only telemetry: payload sizes, error rates, latency, and workflow shapes are measured accurately, while argument wiring and retry verification require a dev/staging export with tool I/O.";
  }

  return {
    statusTone,
    statusLabel,
    headline,
    plainSummary: summarySentences.join(" "),
    ...(contextNote ? { contextNote } : {}),
    healthPillars,
    actions,
  };
}
