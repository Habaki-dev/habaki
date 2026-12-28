import { describeCaseValueChanges } from "./case-values.js";
import { findingTitles } from "./labels.js";
import { writePrivateFile } from "../private-file.js";
import { markdownCode } from "../safe-text.js";
import { compareEfficiency, completePricing, type CostComparison } from "../analyze/efficiency.js";
import { formatUsd } from "../analyze/cost.js";
import type {
  ClusterReport,
  EmpiricalSecurityFinding,
  ReadinessTier,
  ScanReport,
  ToolObservedSummary,
} from "../ir/workflow.js";

export interface NumericDelta {
  before: number | null;
  after: number | null;
  delta: number | null;
  deltaPct: number | null;
}

export interface ToolDiffEntry {
  canonicalToolKey: string;
  status: "added" | "removed" | "changed" | "unchanged";
  callCount: NumericDelta;
  errorRatePct: NumericDelta;
  p95Bytes: NumericDelta;
  p95Ms: NumericDelta;
  truncatedCalls: NumericDelta;
  regressions: string[];
  improvements: string[];
}

export interface ClusterDiffEntry {
  clusterId: string;
  status: "added" | "removed" | "changed" | "unchanged";
  skeleton: string[];
  beforeTier?: ReadinessTier;
  afterTier?: ReadinessTier;
  traceCount: NumericDelta;
  medianTraceMs: NumericDelta;
  projectedToolCriticalPathMs: NumericDelta;
}

export interface SecurityFindingDiffEntry {
  key: string;
  kind: EmpiricalSecurityFinding["kind"];
  severity: EmpiricalSecurityFinding["severity"];
  canonicalToolKey: string;
  status: "added" | "resolved" | "changed";
  beforeCount: number;
  afterCount: number;
  /** The rule accepts it, so it isn't a regression. */
  accepted?: true;
}

export interface ReportDiff {
  schemaVersion: 1;
  generatedAt: string;
  beforeGeneratedAt: string;
  afterGeneratedAt: string;
  hasRegressions: boolean;
  regressionReasons: string[];
  efficiency: CostComparison;
  summary: {
    tracesClosed: NumericDelta;
    clustersFound: NumericDelta;
    truncationCount: NumericDelta;
    p50ToolSchemaBytes: NumericDelta;
    p50ModelMs: NumericDelta;
    p50ToolMs: NumericDelta;
    estimatedTotalUsd: NumericDelta;
  };
  tools: {
    added: string[];
    removed: string[];
    deltas: ToolDiffEntry[];
  };
  security: {
    added: SecurityFindingDiffEntry[];
    resolved: SecurityFindingDiffEntry[];
    changed: SecurityFindingDiffEntry[];
  };
  clusters: ClusterDiffEntry[];
}

function makeDelta(before: number | null | undefined, after: number | null | undefined): NumericDelta {
  const b = before ?? null;
  const a = after ?? null;
  if (b === null || a === null) {
    return { before: b, after: a, delta: null, deltaPct: null };
  }
  const delta = Math.round((a - b) * 100) / 100;
  const deltaPct = b !== 0 ? Math.round(((a - b) / Math.abs(b)) * 1000) / 10 : null;
  return { before: b, after: a, delta, deltaPct };
}

function errorRatePct(t: ToolObservedSummary | undefined): number | null {
  if (!t || t.callCount === 0) return null;
  return Math.round((t.errorCount / t.callCount) * 1000) / 10;
}

const EPHEMERAL_DIFF_META_KEYS = new Set([
  "sampleOriginRefs",
  "observedOriginRef",
  "distinctOrigins",
  "traceRef",
  "reasonCount",
]);

function findingKey(f: EmpiricalSecurityFinding): string {
  const sortedMeta = Object.entries(f.metadata)
    .filter(([k]) => !EPHEMERAL_DIFF_META_KEYS.has(k))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join(",");
  return `${f.severity}::${f.kind}::${f.canonicalToolKey}::${sortedMeta}`;
}

function fmtBytes(bytes: number | null): string {
  if (bytes === null) return "n/a";
  const sign = bytes < 0 ? "-" : "";
  const abs = Math.abs(bytes);
  if (abs < 1024) return `${sign}${abs} B`;
  if (abs < 1024 * 1024) return `${sign}${(abs / 1024).toFixed(1)} KB`;
  return `${sign}${(abs / (1024 * 1024)).toFixed(2)} MB`;
}

function fmtMs(ms: number | null): string {
  if (ms === null) return "n/a";
  const sign = ms < 0 ? "-" : "";
  const abs = Math.abs(ms);
  if (abs < 1000) return `${sign}${Math.round(abs)}ms`;
  return `${sign}${(abs / 1000).toFixed(2)}s`;
}

function fmtSignedPct(pct: number | null): string {
  if (pct === null) return "";
  return pct > 0 ? ` (+${pct}%)` : ` (${pct}%)`;
}

/**
 * Computes a strictly privacy-safe structural & performance diff between two ScanReports.
 */
export function diffScanReports(before: ScanReport, after: ScanReport, options: { maxTotalUsd?: number; strictValues?: boolean } = {}): ReportDiff {
  const efficiency = compareEfficiency(before, after, options.maxTotalUsd, options);
  const regressionReasons = [...efficiency.regressions];

  const summary = {
    tracesClosed: makeDelta(before.summary.tracesClosed, after.summary.tracesClosed),
    clustersFound: makeDelta(before.summary.clustersFound, after.summary.clustersFound),
    truncationCount: makeDelta(before.summary.truncationCount, after.summary.truncationCount),
    p50ToolSchemaBytes: makeDelta(
      before.summary.contextOverhead?.p50ToolSchemaBytes,
      after.summary.contextOverhead?.p50ToolSchemaBytes,
    ),
    p50ModelMs: makeDelta(
      before.summary.contextOverhead?.p50ModelMs,
      after.summary.contextOverhead?.p50ModelMs,
    ),
    p50ToolMs: makeDelta(
      before.summary.contextOverhead?.p50ToolMs,
      after.summary.contextOverhead?.p50ToolMs,
    ),
    estimatedTotalUsd: makeDelta(
      before.summary.cost?.estimatedTotalUsd,
      after.summary.cost?.estimatedTotalUsd,
    ),
  };

  // Partial totals still show the recorded spend, but their difference is
  // misleading when usage, rates or the evaluation workload cannot be matched.
  if (efficiency.limitations.length ||
      !completePricing(before.summary.cost, before.summary.tracesClosed) ||
      !completePricing(after.summary.cost, after.summary.tracesClosed)) {
    summary.estimatedTotalUsd.delta = null;
    summary.estimatedTotalUsd.deltaPct = null;
  }

  // 1. Tool-by-tool deltas
  const beforeTools = new Map(before.toolsObserved.map((t) => [t.canonicalToolKey, t]));
  const afterTools = new Map(after.toolsObserved.map((t) => [t.canonicalToolKey, t]));
  const allToolKeys = [...new Set([...beforeTools.keys(), ...afterTools.keys()])].sort();

  const addedTools: string[] = [];
  const removedTools: string[] = [];
  const toolDeltas: ToolDiffEntry[] = [];

  for (const key of allToolKeys) {
    const bt = beforeTools.get(key);
    const at = afterTools.get(key);
    const regressions: string[] = [];
    const improvements: string[] = [];

    const callCount = makeDelta(bt?.callCount, at?.callCount);
    const errRate = makeDelta(errorRatePct(bt), errorRatePct(at));
    const p95Bytes = makeDelta(bt?.p95Bytes, at?.p95Bytes);
    const p95Ms = makeDelta(bt?.p95Ms, at?.p95Ms);
    const trunc = makeDelta(bt?.truncatedCalls ?? 0, at?.truncatedCalls ?? 0);

    let status: ToolDiffEntry["status"] = "unchanged";
    if (!bt && at) {
      status = "added";
      addedTools.push(key);
      if (at.errorCount >= 2 && (errorRatePct(at) ?? 0) >= 15) {
        regressions.push(`new_high_error_tool(${errorRatePct(at)}%)`);
      }
    } else if (bt && !at) {
      status = "removed";
      removedTools.push(key);
    } else if (bt && at) {
      // Error-rate regression / improvement (>= 5pp delta)
      if (errRate.delta !== null) {
        if (errRate.delta >= 5 && at.errorCount >= 2) {
          regressions.push(`error_rate:+${errRate.delta}pp`);
        } else if (errRate.delta <= -5) {
          improvements.push(`error_rate:${errRate.delta}pp`);
        }
      }
      // Byte bloat regression / improvement (>= 25% & >= 1 KB)
      if (p95Bytes.delta !== null && p95Bytes.deltaPct !== null) {
        if (p95Bytes.delta >= 1024 && p95Bytes.deltaPct >= 25) {
          regressions.push(`p95_bytes:+${p95Bytes.deltaPct}%`);
        } else if (p95Bytes.delta <= -1024 && p95Bytes.deltaPct <= -25) {
          improvements.push(`p95_bytes:${p95Bytes.deltaPct}%`);
        }
      }
      // Tail latency regression / improvement (>= 25% & >= 500ms)
      if (p95Ms.delta !== null && p95Ms.deltaPct !== null) {
        if (p95Ms.delta >= 500 && p95Ms.deltaPct >= 25) {
          regressions.push(`p95_ms:+${p95Ms.deltaPct}%`);
        } else if (p95Ms.delta <= -500 && p95Ms.deltaPct <= -25) {
          improvements.push(`p95_ms:${p95Ms.deltaPct}%`);
        }
      }
      if (
        regressions.length > 0 ||
        improvements.length > 0 ||
        (trunc.delta !== null && trunc.delta !== 0)
      ) {
        status = "changed";
      }
    }

    for (const r of regressions) {
      regressionReasons.push(`tool:${key}:${r}`);
    }

    toolDeltas.push({
      canonicalToolKey: key,
      status,
      callCount,
      errorRatePct: errRate,
      p95Bytes,
      p95Ms,
      truncatedCalls: trunc,
      regressions,
      improvements,
    });
  }

  // Sort tool deltas: regressions first, then improvements, then added/removed, then alphabetical
  toolDeltas.sort(
    (a, b) =>
      b.regressions.length - a.regressions.length ||
      b.improvements.length - a.improvements.length ||
      a.canonicalToolKey.localeCompare(b.canonicalToolKey),
  );

  // 2. Security findings diff
  const beforeSec = new Map(before.empiricalSecurityFindings.map((f) => [findingKey(f), f]));
  const afterSec = new Map(after.empiricalSecurityFindings.map((f) => [findingKey(f), f]));
  const addedSec: SecurityFindingDiffEntry[] = [];
  const resolvedSec: SecurityFindingDiffEntry[] = [];
  const changedSec: SecurityFindingDiffEntry[] = [];

  for (const [k, af] of afterSec.entries()) {
    const bf = beforeSec.get(k);
    if (!bf) {
      addedSec.push({
        key: k,
        kind: af.kind,
        severity: af.severity,
        canonicalToolKey: af.canonicalToolKey,
        status: "added",
        beforeCount: 0,
        afterCount: af.count,
        ...(af.accepted ? { accepted: true as const } : {}),
      });
      if (af.severity === "high" && !af.accepted) {
        regressionReasons.push(`new_high_security:${af.kind}:${af.canonicalToolKey}`);
      }
    } else if (bf.count !== af.count) {
      changedSec.push({
        key: k,
        kind: af.kind,
        severity: af.severity,
        canonicalToolKey: af.canonicalToolKey,
        status: "changed",
        beforeCount: bf.count,
        afterCount: af.count,
      });
    }
  }
  for (const [k, bf] of beforeSec.entries()) {
    if (!afterSec.has(k)) {
      resolvedSec.push({
        key: k,
        kind: bf.kind,
        severity: bf.severity,
        canonicalToolKey: bf.canonicalToolKey,
        status: "resolved",
        beforeCount: bf.count,
        afterCount: 0,
      });
    }
  }

  // 3. Cluster diff (matched by clusterId)
  const beforeClusters = new Map<string, ClusterReport>(before.clusters.map((c) => [c.clusterId, c]));
  const afterClusters = new Map<string, ClusterReport>(after.clusters.map((c) => [c.clusterId, c]));
  const allClusterIds = [...new Set([...beforeClusters.keys(), ...afterClusters.keys()])].sort();

  const clusterDiffs: ClusterDiffEntry[] = [];
  for (const cid of allClusterIds) {
    const bc = beforeClusters.get(cid);
    const ac = afterClusters.get(cid);
    const traceCount = makeDelta(bc?.traceCount, ac?.traceCount);
    const medianTraceMs = makeDelta(bc?.latency.medianTraceMs, ac?.latency.medianTraceMs);
    const projectedToolCriticalPathMs = makeDelta(
      bc?.latency.projectedToolCriticalPathMs,
      ac?.latency.projectedToolCriticalPathMs,
    );

    let status: ClusterDiffEntry["status"] = "unchanged";
    if (!bc && ac) status = "added";
    else if (bc && !ac) status = "removed";
    else if (
      bc &&
      ac &&
      (bc.enforcedTier !== ac.enforcedTier ||
        (medianTraceMs.deltaPct !== null && Math.abs(medianTraceMs.deltaPct) >= 10) ||
        (projectedToolCriticalPathMs.deltaPct !== null &&
          Math.abs(projectedToolCriticalPathMs.deltaPct) >= 10))
    ) {
      status = "changed";
    }

    clusterDiffs.push({
      clusterId: cid,
      status,
      skeleton: (ac ?? bc)!.canonicalSkeleton,
      beforeTier: bc?.enforcedTier,
      afterTier: ac?.enforcedTier,
      traceCount,
      medianTraceMs,
      projectedToolCriticalPathMs,
    });
  }

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    beforeGeneratedAt: before.generatedAt,
    afterGeneratedAt: after.generatedAt,
    hasRegressions: regressionReasons.length > 0,
    regressionReasons,
    efficiency,
    summary,
    tools: {
      added: addedTools,
      removed: removedTools,
      deltas: toolDeltas,
    },
    security: {
      added: addedSec,
      resolved: resolvedSec,
      changed: changedSec,
    },
    clusters: clusterDiffs,
  };
}

function describeToolChange(change: string): string {
  return change
    .replace(/^new_high_error_tool\((.+)\)$/, "New tool with a $1 error rate")
    .replace(/^error_rate:(.+)pp$/, "Error rate $1 percentage points")
    .replace(/^p95_bytes:/, "95th percentile output size ")
    .replace(/^p95_ms:/, "95th percentile duration ");
}

/** The outcome in one sentence. A cost that can't be compared is a note on a clean result, not a partial result. */
function diffVerdict(diff: ReportDiff): string {
  const count = diff.regressionReasons.length;
  if (diff.hasRegressions) return `${count} regression${count === 1 ? "" : "s"} found.`;
  const reasons = diff.efficiency.limitations.map(l => l[0]!.toLowerCase() + l.slice(1).replace(/\.$/, ""));
  return `No regressions.${reasons.length ? ` Cost not compared: ${reasons.join("; ")}.` : ""}`;
}

function costVerdict(e: CostComparison, clean: boolean): string[] {
  const lines: string[] = [];
  if (e.completion) lines.push(`Verified completions ${e.completion.before} → ${e.completion.after}`);
  if (e.beforeUsd !== null || e.afterUsd !== null || e.completion) {
    lines.push(`Cost per ${e.unit} ${formatUsd(e.beforeUsd)} → ${formatUsd(e.afterUsd)}${fmtSignedPct(e.changePct)}`);
  }
  if (e.maxTotalUsd !== undefined) lines.push(`Total budget ${formatUsd(e.maxTotalUsd)}`);
  if (e.regressions.length) lines.push("Regression flags · " + e.regressions.join(", "));
  if (e.casesNotCompared) lines.push("Cases not compared. " + e.casesNotCompared);
  if (e.missingCases?.length) lines.push(`Missing cases · ${e.missingCases.slice(0, 20).join(", ")}${e.missingCases.length > 20 ? ` and ${e.missingCases.length - 20} more` : ""}`);
  lines.push(...describeCaseValueChanges(e).map(({ title, text }) => `${title} · ${text}`));
  if (e.limitations.length && !clean) lines.push("Cost not compared. " + e.limitations.join(" "));
  return lines;
}

export function formatReportDiff(
  diff: ReportDiff,
  format: "text" | "markdown" | "json" = "text",
): string {
  if (format === "json") {
    return JSON.stringify(diff, null, 2);
  }

  if (format === "markdown") {
    const lines: string[] = [];
    lines.push(`## \`habaki diff\`: agent trace comparison`);
    lines.push("");
    lines.push(`**Status:** ${diff.hasRegressions ? "⚠️" : "✅"} ${diffVerdict(diff)}`);
    lines.push("");
    for (const line of costVerdict(diff.efficiency, !diff.hasRegressions)) lines.push("- " + line);
    lines.push("");
    lines.push("| Metric | Before | After | Delta |");
    lines.push("| :--- | ---: | ---: | ---: |");
    lines.push(
      `| Closed traces | ${diff.summary.tracesClosed.before ?? "n/a"} | ${diff.summary.tracesClosed.after ?? "n/a"} | ${diff.summary.tracesClosed.delta ?? "n/a"} |`,
    );
    lines.push(
      `| Clusters | ${diff.summary.clustersFound.before ?? "n/a"} | ${diff.summary.clustersFound.after ?? "n/a"} | ${diff.summary.clustersFound.delta ?? "n/a"} |`,
    );
    lines.push(
      `| Truncated steps | ${diff.summary.truncationCount.before ?? "n/a"} | ${diff.summary.truncationCount.after ?? "n/a"} | ${diff.summary.truncationCount.delta ?? "n/a"} |`,
    );
    if (diff.summary.p50ToolSchemaBytes.before !== null || diff.summary.p50ToolSchemaBytes.after !== null) {
      lines.push(
        `| Tool schema p50 | ${fmtBytes(diff.summary.p50ToolSchemaBytes.before)} | ${fmtBytes(diff.summary.p50ToolSchemaBytes.after)} | ${fmtBytes(diff.summary.p50ToolSchemaBytes.delta)}${fmtSignedPct(diff.summary.p50ToolSchemaBytes.deltaPct)} |`,
      );
    }
    if (diff.summary.estimatedTotalUsd.before !== null || diff.summary.estimatedTotalUsd.after !== null) {
      lines.push(
        `| Estimated API cost | ${formatUsd(diff.summary.estimatedTotalUsd.before)} | ${formatUsd(diff.summary.estimatedTotalUsd.after)} | ${formatUsd(diff.summary.estimatedTotalUsd.delta)}${fmtSignedPct(diff.summary.estimatedTotalUsd.deltaPct)} |`,
      );
    }

    const notableTools = diff.tools.deltas.filter(
      (t) => t.regressions.length > 0 || t.improvements.length > 0 || t.status === "added" || t.status === "removed",
    );
    if (notableTools.length > 0) {
      lines.push("");
      lines.push("### Notable Tool Changes");
      lines.push("| Tool | Status | Error Rate | p95 Bytes | p95 Latency | Notes |");
      lines.push("| :--- | :--- | :--- | :--- | :--- | :--- |");
      for (const t of notableTools) {
        const errStr = `${t.errorRatePct.before ?? "n/a"}% → ${t.errorRatePct.after ?? "n/a"}%`;
        const bytesStr = `${fmtBytes(t.p95Bytes.before)} → ${fmtBytes(t.p95Bytes.after)}`;
        const msStr = `${fmtMs(t.p95Ms.before)} → ${fmtMs(t.p95Ms.after)}`;
        const notes = [...t.regressions.map((r) => `🔴 ${describeToolChange(r)}`), ...t.improvements.map((i) => `🟢 ${describeToolChange(i)}`)].join(", ") || "-";
        lines.push(`| \`${markdownCode(t.canonicalToolKey).replace(/\|/g, "\\|")}\` | ${t.status} | ${errStr} | ${bytesStr} | ${msStr} | ${notes} |`);
      }
    }

    if (diff.security.added.length > 0 || diff.security.resolved.length > 0) {
      lines.push("");
      lines.push("### Changes in security findings");
      for (const f of diff.security.added) {
        lines.push(`- **ADDED** [${f.severity.toUpperCase()}] \`${markdownCode(f.kind)}\`: ${findingTitles[f.kind]} (\`${markdownCode(f.canonicalToolKey)}\`) x${f.afterCount}${f.accepted ? ". Accepted by the rule, so not a regression" : ""}`);
      }
      for (const f of diff.security.resolved) {
        lines.push(`- **RESOLVED** [${f.severity.toUpperCase()}] \`${markdownCode(f.kind)}\`: ${findingTitles[f.kind]} (\`${markdownCode(f.canonicalToolKey)}\`) (was x${f.beforeCount})`);
      }
    }

    if (diff.clusters.length > 0) {
      lines.push("");
      lines.push("### Workflow Clusters");
      for (const c of diff.clusters) {
        const tierStr =
          c.beforeTier && c.afterTier && c.beforeTier !== c.afterTier
            ? `tier: \`${markdownCode(c.beforeTier)}\` → \`${markdownCode(c.afterTier)}\``
            : `tier: \`${markdownCode(c.afterTier ?? c.beforeTier ?? "unknown")}\``;
        lines.push(
          `- \`${markdownCode(c.clusterId)}\` (${c.status}, ${tierStr}, median ${fmtMs(c.medianTraceMs.before)} → ${fmtMs(c.medianTraceMs.after)}): \`${markdownCode(c.skeleton.join(" -> "))}\``,
        );
      }
    }

    return lines.join("\n");
  }

  // Plain terminal text format
  const lines: string[] = [];
  lines.push(`habaki diff: ${diffVerdict(diff)}`);
  lines.push(
    `Traces: ${diff.summary.tracesClosed.before} -> ${diff.summary.tracesClosed.after} | ` +
      `Clusters: ${diff.summary.clustersFound.before} -> ${diff.summary.clustersFound.after} | ` +
      `Truncated: ${diff.summary.truncationCount.before} -> ${diff.summary.truncationCount.after}`,
  );
  if (diff.summary.p50ToolSchemaBytes.before !== null || diff.summary.p50ToolSchemaBytes.after !== null) {
    lines.push(
      `Schema p50: ${fmtBytes(diff.summary.p50ToolSchemaBytes.before)} -> ${fmtBytes(diff.summary.p50ToolSchemaBytes.after)}${fmtSignedPct(diff.summary.p50ToolSchemaBytes.deltaPct)}`,
    );
  }
  if (diff.summary.estimatedTotalUsd.before !== null || diff.summary.estimatedTotalUsd.after !== null) {
    lines.push(
      `Estimated Cost: ${formatUsd(diff.summary.estimatedTotalUsd.before)} -> ${formatUsd(diff.summary.estimatedTotalUsd.after)}${fmtSignedPct(diff.summary.estimatedTotalUsd.deltaPct)}`,
    );
  }

  lines.push(...costVerdict(diff.efficiency, !diff.hasRegressions));
  const regTools = diff.tools.deltas.filter((t) => t.regressions.length > 0);
  if (regTools.length > 0) {
    lines.push("");
    lines.push("Tool Regressions:");
    for (const t of regTools) {
      lines.push(
        `  - ${t.canonicalToolKey}: ${t.regressions.map(describeToolChange).join(", ")} ` +
          `(error rate ${t.errorRatePct.before ?? "n/a"}% -> ${t.errorRatePct.after ?? "n/a"}%, ` +
          `p95 ${fmtBytes(t.p95Bytes.before)} -> ${fmtBytes(t.p95Bytes.after)}, ` +
          `${fmtMs(t.p95Ms.before)} -> ${fmtMs(t.p95Ms.after)})`,
      );
    }
  }

  const impTools = diff.tools.deltas.filter((t) => t.improvements.length > 0);
  if (impTools.length > 0) {
    lines.push("");
    lines.push("Tool Improvements:");
    for (const t of impTools) {
      lines.push(
        `  - ${t.canonicalToolKey}: ${t.improvements.map(describeToolChange).join(", ")} ` +
          `(error rate ${t.errorRatePct.before ?? "n/a"}% -> ${t.errorRatePct.after ?? "n/a"}%, ` +
          `p95 ${fmtBytes(t.p95Bytes.before)} -> ${fmtBytes(t.p95Bytes.after)}, ` +
          `${fmtMs(t.p95Ms.before)} -> ${fmtMs(t.p95Ms.after)})`,
      );
    }
  }

  if (diff.tools.added.length > 0 || diff.tools.removed.length > 0) {
    lines.push("");
    if (diff.tools.added.length > 0) lines.push(`Added Tools:   ${diff.tools.added.join(", ")}`);
    if (diff.tools.removed.length > 0) lines.push(`Removed Tools: ${diff.tools.removed.join(", ")}`);
  }

  if (diff.security.added.length > 0 || diff.security.resolved.length > 0) {
    lines.push("");
    lines.push("Security Findings Diff:");
    for (const f of diff.security.added) {
      lines.push(`  + [${f.severity.toUpperCase()}] ${findingTitles[f.kind]} [${f.kind}] (${f.canonicalToolKey}) x${f.afterCount}`);
    }
    for (const f of diff.security.resolved) {
      lines.push(`  - [${f.severity.toUpperCase()}] ${findingTitles[f.kind]} [${f.kind}] (${f.canonicalToolKey}) (was x${f.beforeCount})`);
    }
  }

  if (diff.clusters.length > 0) {
    lines.push("");
    lines.push("Workflow Clusters:");
    for (const c of diff.clusters) {
      const tierStr =
        c.beforeTier && c.afterTier && c.beforeTier !== c.afterTier
          ? `${c.beforeTier} -> ${c.afterTier}`
          : `${c.afterTier ?? c.beforeTier}`;
      lines.push(
        `  - ${c.clusterId} [${c.status}] (${tierStr}) | median ${fmtMs(c.medianTraceMs.before)} -> ${fmtMs(c.medianTraceMs.after)}`,
      );
    }
  }

  return lines.join("\n");
}

export async function writeReportDiff(
  content: string,
  outPath: string,
): Promise<string> {
  return writePrivateFile(outPath, content.endsWith("\n") ? content : content + "\n");
}
