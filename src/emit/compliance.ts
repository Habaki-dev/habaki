import path from "node:path";
import { writePrivateFile, writePrivateJson } from "../private-file.js";
import type { SchemaAuditReport } from "../analyze/schema-audit.js";
import type { HabakiConfig } from "../config.js";
import type { BehavioralContractFile } from "../ir/contract.js";
import type { ScanReport } from "../ir/workflow.js";

export type ComplianceControlStatus = "PASS" | "WARN" | "FAIL";

export interface ComplianceControlResult {
  testId: string;
  framework: "SOC2_TSC" | "ISO_42001";
  criteria: string[];
  title: string;
  status: ComplianceControlStatus;
  summary: string;
  remediation?: string;
  metrics: Record<string, string | number | boolean>;
}

/**
 * Strictly zero-PII custom test payload compatible with Vanta & Drata Custom Test APIs.
 */
export interface GrcCustomTestRecord {
  testId: string;
  resourceName: string;
  framework: "SOC2_TSC";
  criteria: string[];
  title: string;
  status: ComplianceControlStatus;
  evaluatedAt: string;
  evidenceDetails: string;
  metrics: Record<string, string | number | boolean>;
}

export interface ComplianceEvidencePack {
  schemaVersion: 1;
  generatedAt: string;
  organization: string;
  source: ScanReport["source"];
  telemetryMode: ScanReport["summary"]["telemetryMode"];
  disclaimer: string;
  readinessSummary: {
    overallStatus: ComplianceControlStatus;
    passingControls: number;
    warningControls: number;
    failingControls: number;
    totalControls: number;
    readinessScorePct: number;
    tracesEvaluated: number;
    toolsObserved: number;
    toolsVerified: number;
    policyCoveragePct: number;
  };
  controls: ComplianceControlResult[];
  vantaDrataTests: GrcCustomTestRecord[];
}

export interface BuildComplianceOptions {
  report: ScanReport;
  config?: HabakiConfig;
  contract?: BehavioralContractFile;
  schemaAudit?: SchemaAuditReport;
  organization?: string;
}

const COMPLIANCE_DISCLAIMER =
  "Point-in-time technical readiness evidence generated from a habaki report, which leaves out recorded values. " +
  "habaki is an engineering tool, not a licensed CPA firm or attestation body; this pack assists " +
  "SOC 2 / ISO 42001 preparation and does not constitute a formal audit opinion or security guarantee.";

const LOCAL_SOURCES = new Set([
  "local",
  "claude_code",
  "codex",
  "factory_droid",
  "antigravity",
  "gemini_cli",
  "opencode",
  "cursor",
]);

export function buildComplianceEvidencePack(options: BuildComplianceOptions): ComplianceEvidencePack {
  const { report, contract, schemaAudit } = options;
  const org = (options.organization?.trim() || "Organization").slice(0, 80);
  const evaluatedAt = new Date().toISOString();
  const isLocalCoding = LOCAL_SOURCES.has(report.source);

  const tools = report.toolsObserved ?? [];
  const findings = report.empiricalSecurityFindings ?? [];
  const clusters = report.clusters ?? [];
  const compilableClusters = clusters.filter((c) => c.clusterKind !== "exploratory_session");

  const toolsObserved = tools.length;
  const toolsVerified = tools.filter((t) => t.policy.verified).length;
  const mutatingTools = tools.filter((t) => t.policy.sideEffect === "mutating").length;
  const readOnlyTools = tools.filter((t) => t.policy.sideEffect === "read_only").length;
  const unknownTools = tools.filter((t) => t.policy.sideEffect === "unknown").length;
  const policyCoveragePct =
    toolsObserved > 0 ? Math.round((toolsVerified / toolsObserved) * 1000) / 10 : 0;

  const controls: ComplianceControlResult[] = [];

  // 1. CC6.1 — Tool Inventory & Verified Policy Coverage
  const cc61Status: ComplianceControlStatus =
    toolsObserved === 0
      ? "WARN"
      : toolsVerified === toolsObserved
        ? "PASS"
        : policyCoveragePct >= 75
          ? "WARN"
          : "FAIL";
  controls.push({
    testId: "habaki-soc2-cc61-tool-inventory-policy",
    framework: "SOC2_TSC",
    criteria: ["CC6.1", "ISO42001:A.6.2"],
    title: "Agent tools and verified permissions",
    status: cc61Status,
    summary:
      toolsObserved === 0
        ? "No tool invocations observed in the scanned window."
        : `${toolsVerified}/${toolsObserved} observed tools (${policyCoveragePct}%) carry verified side-effect policies (read_only=${readOnlyTools}, mutating=${mutatingTools}, unknown=${unknownTools}).`,
    ...(cc61Status !== "PASS"
      ? {
          remediation:
            "Run `habaki init --preset auto --from-report <report.json> --out habaki.config.json`, review remaining custom tools, and commit verified policies to Git.",
        }
      : {}),
    metrics: {
      toolsObserved,
      toolsVerified,
      policyCoveragePct,
      readOnlyTools,
      mutatingTools,
      unknownTools,
    },
  });

  // 2. CC6.3 — Least-Privilege Execution Boundaries (Paths, SSRF, Disallowed Origins, Trusted Args)
  const severeBoundaryFindings = findings.filter((f) => {
    if (
      f.kind === "sensitive_path_access" ||
      f.kind === "path_traversal" ||
      f.kind === "disallowed_origin" ||
      f.kind === "trusted_arg_violation" ||
      f.kind === "jq_env_or_file_access"
    ) {
      return true;
    }
    if (f.kind === "private_ip_or_special_url") {
      const cls = String(f.metadata.class ?? "");
      if (isLocalCoding && (cls === "localhost" || cls === "loopback_127")) {
        return false;
      }
      return true;
    }
    return false;
  });
  const outOfWorkspaceCount = findings
    .filter((f) => f.kind === "out_of_workspace_path")
    .reduce((acc, f) => acc + f.count, 0);
  const severeBoundaryEvents = severeBoundaryFindings.reduce((acc, f) => acc + f.count, 0);

  const cc63Status: ComplianceControlStatus =
    severeBoundaryEvents > 0 ? "FAIL" : outOfWorkspaceCount > 0 ? "WARN" : "PASS";
  controls.push({
    testId: "habaki-soc2-cc63-least-privilege-boundaries",
    framework: "SOC2_TSC",
    criteria: ["CC6.3", "ISO42001:A.6.2.6"],
    title: "Network, shell, and file access restrictions",
    status: cc63Status,
    summary:
      severeBoundaryEvents > 0
        ? `Detected ${severeBoundaryEvents} high-risk boundary event(s) (${severeBoundaryFindings.map((f) => f.kind).slice(0, 4).join(", ")}) and ${outOfWorkspaceCount} out-of-workspace file access(es).`
        : outOfWorkspaceCount > 0
          ? `Zero critical network/credential boundary violations; observed ${outOfWorkspaceCount} out-of-workspace file operation(s) to review.`
          : "Zero sensitive path, traversal, SSRF, credential-URL, disallowed-origin, or trusted-arg violations observed.",
    ...(cc63Status !== "PASS"
      ? {
          remediation:
            "Use `habaki locate --finding <kind>` locally to pinpoint offending sessions, remove embedded URL credentials or unsafe shell flags, and pin `allowedOrigins` + `workspaceRoot` in habaki.config.json.",
        }
      : {}),
    metrics: {
      severeBoundaryEvents,
      distinctSevereFindingTypes: severeBoundaryFindings.length,
      outOfWorkspaceEvents: outOfWorkspaceCount,
    },
  });

  // 3. CC6.5 — Confidentiality & Cross-Tool Secret/PII Flow Hygiene
  const piiFlows = findings.filter((f) => f.kind === "secret_or_pii_flow");
  const secretFlows = piiFlows.filter((f) => f.severity === "high");
  const emailFlows = piiFlows.filter((f) => f.severity !== "high");
  const credUrls = findings.filter(
    (f) => f.kind === "private_ip_or_special_url" && f.metadata.class === "embedded_url_userinfo",
  );
  const secretFlowEvents = secretFlows.reduce((acc, f) => acc + f.count, 0);
  const emailFlowEvents = emailFlows.reduce((acc, f) => acc + f.count, 0);
  const credUrlEvents = credUrls.reduce((acc, f) => acc + f.count, 0);

  const cc65Status: ComplianceControlStatus =
    secretFlowEvents > 0 || credUrlEvents > 0
      ? "FAIL"
      : emailFlowEvents > 0
        ? "WARN"
        : "PASS";
  controls.push({
    testId: "habaki-soc2-cc65-confidentiality-pii-flow",
    framework: "SOC2_TSC",
    criteria: ["CC6.5", "ISO42001:A.7.4"],
    title: "Transfer of secrets and personal data between tools",
    status: cc65Status,
    summary:
      secretFlowEvents > 0 || credUrlEvents > 0
        ? `Observed ${secretFlowEvents} cross-tool secret/token flow(s), ${credUrlEvents} URL(s) with embedded credentials` +
          (emailFlowEvents > 0 ? `, and ${emailFlowEvents} cross-tool email PII flow(s).` : ".")
        : emailFlowEvents > 0
          ? `Zero secret/credential leaks; observed ${emailFlowEvents} cross-tool email PII transfer(s) across connectors.`
          : "Zero cross-tool secret, token, credential-URL, or email PII flows detected across scanned traces.",
    ...(cc65Status !== "PASS"
      ? {
          remediation:
            "Audit producer->consumer tool pairs, strip credentials from URLs/tool outputs, and enforce `taintSource` + `trustedBindingArgs` in habaki.config.json.",
        }
      : {}),
    metrics: {
      secretFlowEvents,
      emailFlowEvents,
      embeddedCredentialUrlEvents: credUrlEvents,
    },
  });

  // 4. CC7.2 — Operational Monitoring, Error & Safe Retry Guardrails
  const unverifiedRetries = findings
    .filter((f) => f.kind === "retry_after_error_unverified")
    .reduce((acc, f) => acc + f.count, 0);
  const startupFailures = tools.reduce((acc, t) => acc + (t.startupFailureCount ?? 0), 0);
  const totalCalls = tools.reduce((acc, t) => acc + t.callCount, 0);
  const totalErrors = tools.reduce((acc, t) => acc + t.errorCount, 0);
  const errorRatePct = totalCalls > 0 ? Math.round((totalErrors / totalCalls) * 1000) / 10 : 0;
  const truncCount = report.summary.truncationCount ?? 0;

  const cc72Status: ComplianceControlStatus =
    unverifiedRetries > 0 || startupFailures > 0
      ? "FAIL"
      : errorRatePct >= 10 || truncCount >= 20
        ? "WARN"
        : "PASS";
  controls.push({
    testId: "habaki-soc2-cc72-reliability-retry-guardrails",
    framework: "SOC2_TSC",
    criteria: ["CC7.2", "ISO42001:A.9.2"],
    title: "Tool failures and retry safety",
    status: cc72Status,
    summary:
      `Across ${totalCalls} tool calls: ${errorRatePct}% error rate, ${unverifiedRetries} unverified post-error retry event(s), ${startupFailures} connector startup failure(s), and ${truncCount} truncated output(s).`,
    ...(cc72Status !== "PASS"
      ? {
          remediation:
            "Classify mutating vs. idempotent read-only tools to prevent blind retries, fix failing MCP startups, and cap verbose tool outputs.",
        }
      : {}),
    metrics: {
      totalToolCalls: totalCalls,
      errorRatePct,
      unverifiedRetryEvents: unverifiedRetries,
      startupFailures,
      truncatedOutputs: truncCount,
    },
  });

  // 5. CC8.1 — Change Management & Behavioral CI Contract Coverage
  const contractCount = contract?.contracts.length ?? 0;
  const coveredClusterIds = new Set(contract?.contracts.map((c) => c.clusterId) ?? []);
  const coveredCompilable = compilableClusters.filter((c) => coveredClusterIds.has(c.clusterId)).length;
  const cc81Status: ComplianceControlStatus =
    compilableClusters.length === 0
      ? contractCount > 0
        ? "PASS"
        : "WARN"
      : coveredCompilable === compilableClusters.length
        ? "PASS"
        : contractCount > 0
          ? "WARN"
          : "FAIL";
  controls.push({
    testId: "habaki-soc2-cc81-behavioral-ci-contracts",
    framework: "SOC2_TSC",
    criteria: ["CC8.1", "ISO42001:A.6.2.4"],
    title: "Workflow changes and contract checks in CI",
    status: cc81Status,
    summary:
      compilableClusters.length === 0
        ? contractCount > 0
          ? `${contractCount} behavioral contract(s) configured for CI regression gating.`
          : "No repeatable multi-step workflows clustered in this window; configure a baseline contract when stabilizing recurring routines."
        : `${coveredCompilable}/${compilableClusters.length} discovered repeatable workflow(s) are governed by behavioral contracts (${contractCount} total contract(s) loaded).`,
    ...(cc81Status !== "PASS"
      ? {
          remediation:
            "Generate contracts with `habaki contract --report <report.json> --out contracts.schema.json` and enforce `habaki check` in GitHub Actions on every PR.",
        }
      : {}),
    metrics: {
      compilableWorkflowsObserved: compilableClusters.length,
      contractsLoaded: contractCount,
      compilableWorkflowsCovered: coveredCompilable,
    },
  });

  // Absence of evidence is not a clean test. Retain observed failures even
  // when coverage is incomplete. Schema evidence is independent of traces.
  const noCalls = report.summary.tracesClosed === 0 || totalCalls === 0;
  const incompleteIo = report.summary.telemetryMode !== "full_io";
  for (const control of controls) {
    const needsIo = control.criteria.includes("CC6.3") || control.criteria.includes("CC6.5");
    if (!noCalls && !(needsIo && incompleteIo)) continue;
    control.metrics.insufficientEvidence = true;
    if (control.status === "FAIL") continue;
    const detail = !noCalls && control.status === "WARN" ? " " + control.summary : "";
    control.status = "WARN";
    const reason = noCalls
      ? "No tool calls in completed traces."
      : "Tool inputs or outputs are missing from some or all traces.";
    control.summary = "Insufficient evidence. " + reason + detail;
    control.remediation = noCalls
      ? "Scan a window containing completed tool calls and regenerate this evidence."
      : "Reassess these controls using authorized full-I/O traces.";
  }

  // 6. Optional MCP Tool Schema Surface Hygiene (when --schema-audit is supplied)
  if (schemaAudit) {
    const schemaStatus: ComplianceControlStatus =
      schemaAudit.grade === "A" || schemaAudit.grade === "B"
        ? "PASS"
        : schemaAudit.grade === "C"
          ? "WARN"
          : "FAIL";
    controls.push({
      testId: "habaki-soc2-cc61-mcp-schema-hygiene",
      framework: "SOC2_TSC",
      criteria: ["CC6.1", "CC7.2"],
      title: "MCP tool safety annotations and schema size",
      status: schemaStatus,
      summary: `MCP tool catalog scored Grade ${schemaAudit.grade} (${schemaAudit.score}/100) across ${schemaAudit.totals.toolCount} tools (${(schemaAudit.totals.totalBytes / 1024).toFixed(1)} KB, ${schemaAudit.totals.annotatedCount}/${schemaAudit.totals.toolCount} annotated, ${schemaAudit.totals.highRiskSurfaceCount} tools with unrestricted inputs or conflicting annotations).`,
      ...(schemaStatus !== "PASS"
        ? {
            remediation: schemaAudit.recommendations[0] ?? "Add MCP annotations and trim oversized schemas.",
          }
        : {}),
      metrics: {
        schemaGrade: schemaAudit.grade,
        schemaScore: schemaAudit.score,
        toolCount: schemaAudit.totals.toolCount,
        totalBytes: schemaAudit.totals.totalBytes,
        missingAnnotationsCount: schemaAudit.totals.missingAnnotationsCount,
        highRiskSurfaceCount: schemaAudit.totals.highRiskSurfaceCount,
      },
    });
  }

  const passingControls = controls.filter((c) => c.status === "PASS").length;
  const warningControls = controls.filter((c) => c.status === "WARN").length;
  const failingControls = controls.filter((c) => c.status === "FAIL").length;
  const totalControls = controls.length;
  const partialCredit = controls.filter(c => c.status === "WARN" && !c.metrics.insufficientEvidence).length;
  const readinessScorePct = noCalls ? 0 : Math.round(((passingControls + partialCredit * 0.5) / totalControls) * 100);
  const overallStatus: ComplianceControlStatus =
    failingControls > 0 ? "FAIL" : warningControls > 0 ? "WARN" : "PASS";

  const vantaDrataTests: GrcCustomTestRecord[] = controls.map((c) => ({
    testId: c.testId,
    resourceName: `${org}: AI Agents (${report.source})`,
    framework: "SOC2_TSC",
    criteria: c.criteria,
    title: c.title,
    status: c.status,
    evaluatedAt,
    evidenceDetails: c.summary,
    metrics: c.metrics,
  }));

  return {
    schemaVersion: 1,
    generatedAt: evaluatedAt,
    organization: org,
    source: report.source,
    telemetryMode: report.summary.telemetryMode,
    disclaimer: COMPLIANCE_DISCLAIMER,
    readinessSummary: {
      overallStatus,
      passingControls,
      warningControls,
      failingControls,
      totalControls,
      readinessScorePct,
      tracesEvaluated: report.summary.tracesClosed,
      toolsObserved,
      toolsVerified,
      policyCoveragePct,
    },
    controls,
    vantaDrataTests,
  };
}

export function formatComplianceMarkdown(pack: ComplianceEvidencePack): string {
  const rs = pack.readinessSummary;
  const lines: string[] = [];
  lines.push(`# AI Agent & MCP SOC 2 / ISO 42001 Readiness Evidence Pack`);
  lines.push("");
  lines.push(`- **Organization:** ${pack.organization}`);
  lines.push(`- **Evaluated At:** ${pack.generatedAt}`);
  lines.push(`- **Telemetry Source:** \`${pack.source}\` (\`${pack.telemetryMode}\`, ${rs.tracesEvaluated} closed traces)`);
  lines.push(
    `- **Overall Readiness:** **${rs.overallStatus}** (${rs.readinessScorePct}%: ${rs.passingControls} PASS, ${rs.warningControls} WARN, ${rs.failingControls} FAIL)`,
  );
  lines.push(`- **Tool Policy Coverage:** ${rs.toolsVerified}/${rs.toolsObserved} tools verified (${rs.policyCoveragePct}%)`);
  lines.push("");
  lines.push(`> **Notice:** ${pack.disclaimer}`);
  lines.push("");
  lines.push("## Control Evaluation Matrix");
  lines.push("");
  lines.push("| Status | Control ID | Criteria | Control | Evidence Summary |");
  lines.push("| :---: | :--- | :--- | :--- | :--- |");
  for (const c of pack.controls) {
    lines.push(
      `| **${c.status}** | \`${c.testId}\` | ${c.criteria.join(", ")} | ${c.title} | ${c.summary} |`,
    );
  }

  const needAction = pack.controls.filter((c) => c.status !== "PASS" && c.remediation);
  if (needAction.length > 0) {
    lines.push("");
    lines.push("## Recommended changes");
    lines.push("");
    needAction.forEach((c, idx) => {
      lines.push(`${idx + 1}. **[${c.status}] ${c.title} (${c.criteria.join(", ")}):** ${c.remediation}`);
    });
  }

  lines.push("");
  lines.push("## Import custom tests into Vanta or Drata");
  lines.push("");
  lines.push(
    "Review `vanta-drata-tests.json` before uploading it through your compliance platform’s Custom Test API.",
  );

  return lines.join("\n") + "\n";
}

export function formatComplianceText(pack: ComplianceEvidencePack): string {
  const rs = pack.readinessSummary;
  const lines: string[] = [];
  lines.push("habaki compliance: SOC 2 / ISO 42001 Readiness Evidence");
  lines.push("======================================================================");
  lines.push(
    `Overall: ${rs.overallStatus} (${rs.readinessScorePct}% readiness) | PASS=${rs.passingControls} WARN=${rs.warningControls} FAIL=${rs.failingControls} | Traces=${rs.tracesEvaluated} | Policy=${rs.toolsVerified}/${rs.toolsObserved} (${rs.policyCoveragePct}%)`,
  );
  lines.push("");
  for (const c of pack.controls) {
    lines.push(`  [${c.status}] ${c.testId} (${c.criteria.join(", ")})`);
    lines.push(`      ${c.summary}`);
    if (c.remediation) {
      lines.push(`      Next: ${c.remediation}`);
    }
  }
  lines.push("");
  lines.push(`Note: ${pack.disclaimer}`);
  return lines.join("\n");
}

export async function writeComplianceBundle(
  pack: ComplianceEvidencePack,
  outDir: string,
  format: "all" | "md" | "vanta" | "json" = "all",
): Promise<string[]> {
  const single = (extension: string, name: string) =>
    outDir.endsWith(extension) ? outDir : path.join(outDir, name);
  if (format === "md") {
    const target = single(".md", "compliance-summary.md");
    await writePrivateFile(target, formatComplianceMarkdown(pack));
    return [target];
  }
  if (format === "vanta") {
    const target = single(".json", "vanta-drata-tests.json");
    await writePrivateJson(target, pack.vantaDrataTests);
    return [target];
  }
  if (format === "json") {
    const target = single(".json", "compliance-evidence.json");
    await writePrivateJson(target, pack);
    return [target];
  }

  const mdPath = path.join(outDir, "compliance-summary.md");
  const vantaPath = path.join(outDir, "vanta-drata-tests.json");
  const fullPath = path.join(outDir, "compliance-evidence.json");
  await Promise.all([
    writePrivateFile(mdPath, formatComplianceMarkdown(pack)),
    writePrivateJson(vantaPath, pack.vantaDrataTests),
    writePrivateJson(fullPath, pack),
  ]);
  return [mdPath, vantaPath, fullPath];
}
