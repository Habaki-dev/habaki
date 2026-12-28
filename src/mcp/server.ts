import { readFile, stat } from "node:fs/promises";
import os from "node:os";
import { describeError } from "../messages.js";
import { z } from "zod";
import { checkTracesAgainstContract, formatCheckReport } from "../analyze/check.js";
import { formatDoctorReport, runDoctorCheck } from "../analyze/doctor.js";
import { analyzeTraces } from "../analyze/pipeline.js";
import { attachEfficiency } from "../analyze/efficiency.js";
import { ScanPrivacySession } from "../analyze/redact.js";
import { successTextProblem } from "../analyze/success-text.js";
import {
  auditCatalogFile,
  formatSchemaAuditMarkdown,
  formatSchemaAuditText,
} from "../analyze/schema-audit.js";
import { loadHabakiConfig, resolveToolPolicy, withObservedPolicies, type HabakiConfig } from "../config.js";
import { compileClusterBlueprintBundle } from "../emit/compile.js";
import { readContractFile } from "../emit/contract.js";
import {
  formatCheckMarkdown,
  formatCheckPrompt,
  sameEvaluationCases,
  sanitizeCaseSummary,
} from "../emit/repair.js";
import { diffScanReports, formatReportDiff } from "../emit/diff.js";
import { findCluster, formatClusterInspect, formatScanSummary, readScanReport } from "../emit/report.js";
import {
  loadTracesFromCursor,
  loadTracesFromGeminiCli,
  loadTracesFromOpenCode,
} from "../ingest/extra-local-agents.js";
import {
  loadTracesFromAntigravity,
  loadTracesFromFactoryDroid,
} from "../ingest/factory-antigravity.js";
import { loadTracesFromFile } from "../ingest/file.js";
import { loadTracesFromClaudeCode, loadTracesFromCodex } from "../ingest/local-agents.js";
import { loadTracesFromAllLocalAgents, parseLocalAgentList } from "../ingest/local-all.js";
import { OutcomeRuleSchema, type CheckCaseDetail } from "../ir/contract.js";
import {
  detectExportFormat,
  diagnoseInvalidExport,
  diagnoseWorkflow,
  formatDiagnosis,
} from "../protect/diagnose.js";
import { needsLookupFlag, ReviewError, type Choices } from "../protect/review.js";
import { HABAKI_VERSION } from "../version.js";
import type { NormalizedTrace } from "../ir/trace.js";
import type { ScanSource } from "../ir/workflow.js";

export const HABAKI_MCP_VERSION = HABAKI_VERSION;
const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2024-11-05", "2025-03-26", "2025-06-18"]);
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

const OfflineSourceEnum = z.enum([
  "file",
  "local",
  "claude_code",
  "codex",
  "factory_droid",
  "antigravity",
  "gemini_cli",
  "opencode",
  "cursor",
]);

const ScanArgsSchema = z.object({
  source: OfflineSourceEnum,
  contractPath: z.string().min(1).optional(),
  path: z.string().optional(),
  agents: z.array(z.string()).optional(),
  since: z.string().optional(),
  limit: z.number().int().min(1).max(500).optional(),
  match: z.string().optional(),
  sessionIds: z.array(z.string()).optional(),
  minRuns: z.number().int().min(1).optional(),
  clusterThreshold: z.number().min(0).max(1).optional(),
  configPath: z.string().optional(),
  includeReportJson: z.boolean().optional(),
}).strict();

const InspectArgsSchema = z.object({
  reportPath: z.string().min(1),
  clusterId: z.string().min(1),
}).strict();

const BlueprintArgsSchema = z.object({
  reportPath: z.string().min(1),
  clusterId: z.string().min(1),
  format: z.enum(["md", "ts", "py", "mcp", "manifest"]).optional(),
  toolName: z.string().optional(),
}).strict();

const CheckArgsSchema = z.object({
  contractPath: z.string().min(1),
  format: z.enum(["text", "markdown", "prompt"]).optional(),
  beforePath: z.string().min(1).optional(),
  source: OfflineSourceEnum,
  path: z.string().optional(),
  agents: z.array(z.string()).optional(),
  configPath: z.string().optional(),
  since: z.string().optional(),
  limit: z.number().int().min(1).max(500).optional(),
  match: z.string().optional(),
  sessionIds: z.array(z.string()).optional(),
  strictWarnings: z.boolean().optional(),
}).strict();

const DiffArgsSchema = z.object({
  beforeReportPath: z.string().min(1),
  afterReportPath: z.string().min(1),
  maxTotalUsd: z.number().finite().nonnegative().optional(),
  format: z.enum(["text", "markdown", "json"]).optional(),
}).strict();

const SchemaAuditArgsSchema = z.object({
  catalogPath: z.string().min(1),
  inputRatePer1M: z.number().finite().nonnegative().optional(),
  format: z.enum(["text", "markdown", "json"]).optional(),
}).strict();

const ProtectDiagnoseArgsSchema = z.object({
  file: z.string().min(1),
  holdout: z.string().min(1).optional(),
  configPath: z.string().min(1).optional(),
  selectorTags: z.array(z.string().min(1)).optional(),
  forbidTags: z.array(z.string().min(1)).optional(),
  forbidExcluded: z.boolean().optional(),
  requireOutcome: z.string().min(1).optional(),
  requiredArg: z.string().min(1).optional(),
  successPath: z.string().min(1).optional(),
  successEquals: z.union([z.boolean(), z.string().min(1)]).optional(),
  successPresent: z.string().min(1).optional(),
  successText: z.string().min(1).optional(),
  successArg: z.string().min(1).optional(),
  refusedPath: z.string().min(1).optional(),
  refusedEquals: z.union([z.boolean(), z.string().min(1)]).optional(),
  allowNewTools: z.boolean().optional(),
  strict: z.boolean().optional(),
  allowOlderLookup: z.boolean().optional(),
  fixedArgs: z.array(z.string().min(1)).optional(),
  checkLookup: z.boolean().optional(),
  idSeenEarlier: z.boolean().optional(),
  format: z.enum(["text", "json"]).optional(),
}).strict();

const DoctorArgsSchema = z.object({
  since: z.string().min(1).optional(),
}).strict();

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const traceProperties = {
  source: { type: "string", enum: OfflineSourceEnum.options, description: "Choose a trace file, all supported local agents ('local'), or one agent." },
  path: { type: "string", description: "For 'file', provide a trace file or directory. For one agent, optionally override its session folder. Ignored for 'local'." },
  agents: { type: "array", items: { type: "string" }, description: "Limit 'local' to these agents, for example ['claude-code', 'codex']." },
  since: { type: "string", description: "Filter local sessions by a time window (such as '14d' or '24h') or an ISO 8601 start time." },
  limit: { type: "integer", minimum: 1, maximum: 500, description: "Maximum local sessions to load. Defaults to 100 for 'local' and 50 for one agent. Ignored for files." },
  match: { type: "string", description: "Search local session prompts, titles, and project names without matching case." },
  sessionIds: { type: "array", items: { type: "string" }, description: "Include only local sessions with these IDs." },
  configPath: { type: "string", description: "Path to habaki.config.json containing tool policies and model prices." },
} as const;

export const MCP_TOOL_DEFINITIONS = [
  {
    name: "habaki_scan",
    title: "Analyze agent sessions",
    description: "Analyze local sessions or exported traces offline. Return a summary of tool calls, costs, errors, security findings, and repeated workflows, plus the JSON report in structuredContent.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["source"],
      properties: {
        ...traceProperties,
        contractPath: { type: "string", description: "Reviewed v2 contract for measuring cost per verified completion." },
        minRuns: { type: "integer", minimum: 1, description: "Minimum traces to form a cluster (default 3)." },
        clusterThreshold: { type: "number", minimum: 0, maximum: 1, description: "Maximum distance between workflows in a group. Lower values require closer matches. Defaults to 0.35." },
        includeReportJson: { type: "boolean", description: "Also include the full JSON report in the text response. Defaults to false." },
      },
    },
  },
  {
    name: "habaki_inspect",
    title: "Inspect a workflow",
    description: "Show the steps in one workflow from a saved scan report, where each argument came from, estimated run time, and security findings.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["reportPath", "clusterId"],
      properties: {
        reportPath: { type: "string", description: "Path to the JSON report saved by habaki scan --out." },
        clusterId: { type: "string", description: "Cluster ID to inspect (e.g. 'c_8df61fcc')." },
      },
    },
  },
  {
    name: "habaki_blueprint",
    title: "Generate a workflow blueprint",
    description: "Generate Markdown instructions, TypeScript, Python, an MCP tool wrapper, or a JSON manifest for one workflow. Return the result without writing files or running the workflow.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["reportPath", "clusterId"],
      properties: {
        reportPath: { type: "string", description: "Path to the JSON report saved by habaki scan --out." },
        clusterId: { type: "string", description: "Cluster ID to generate a blueprint for." },
        format: {
          type: "string",
          enum: ["md", "ts", "py", "mcp", "manifest"],
          description: "Output format. Defaults to Markdown (md).",
        },
        toolName: {
          type: "string",
          description: "Name for the generated tool, for example triage_issues.",
        },
      },
    },
  },
  {
    name: "habaki_check",
    title: "Check a workflow contract",
    description: "Check traces against a workflow contract. Request markdown for a repair plan, prompt for a coding-agent fix brief, or text for plain-English diagnostics.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["contractPath", "source"],
      properties: {
        contractPath: { type: "string", description: "Path to review/contract.json (or contracts.schema.json)." },
        format: { type: "string", enum: ["text", "markdown", "prompt"], description: "Use markdown for an aggregate repair plan, prompt for a copy-pasteable fix brief, or text for plain-English diagnostics. Defaults to text." },
        beforePath: { type: "string", description: "Earlier evaluation trace file or directory to compare in markdown mode." },
        ...traceProperties,
        strictWarnings: { type: "boolean", description: "Treat warnings as failures. Defaults to false." },
      },
    },
  },
  {
    name: "habaki_diff",
    title: "Compare scan reports",
    description: "Compare a baseline report with a newer report. Show changes in costs, tool output sizes, duration, errors, security findings, and workflow readiness.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["beforeReportPath", "afterReportPath"],
      properties: {
        beforeReportPath: { type: "string", description: "Path to the baseline JSON scan report." },
        afterReportPath: { type: "string", description: "Path to the newer JSON scan report." },
        maxTotalUsd: { type: "number", minimum: 0, description: "Budget for all candidate attempts, including failed and excluded cases." },
        format: { type: "string", enum: ["text", "markdown", "json"], description: "Rendered diff format (default 'markdown')." },
      },
    },
  },
  {
    name: "habaki_schema_audit",
    title: "Audit a local tool schema catalog",
    description: "Grade a local MCP tools/list, OpenAI, or Anthropic JSON schema catalog offline (A–F) for token bloat, missing safety annotations, and unbounded inputs without executing tools or making network calls.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["catalogPath"],
      properties: {
        catalogPath: { type: "string", description: "Path to a local JSON schema catalog file (MCP tools/list, OpenAI, or Anthropic tool definitions)." },
        inputRatePer1M: { type: "number", minimum: 0, description: "Reference input token rate in USD per 1M tokens for 30-turn session cost estimates (default 3.0)." },
        format: { type: "string", enum: ["text", "markdown", "json"], description: "Output format (default 'markdown')." },
      },
    },
  },
  {
    name: "habaki_protect_diagnose",
    title: "Diagnose workflow eligibility for habaki protect",
    description: "Run a read-only, privacy-safe eligibility check on local training and optional holdout trace exports. Returns closed-set checks, verdict, and suggested flags without leaking names, paths, IDs, or values.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["file"],
      properties: {
        file: { type: "string", description: "Path to the local training trace export file (Langfuse, OTLP, OpenInference, Phoenix or LangSmith)." },
        holdout: { type: "string", description: "Optional path to an independent local holdout trace export file." },
        configPath: { type: "string", description: "Optional explicit path to a private habaki.config.json tool policy file." },
        selectorTags: { type: "array", items: { type: "string" }, description: "Optional static tags selecting traces that require the protected write." },
        forbidTags: { type: "array", items: { type: "string" }, description: "Optional static tags on which zero calls to the protected write are enforced." },
        forbidExcluded: { type: "boolean", description: "Assert zero calls to the protected write on all traces excluded by selectorTags." },
        requireOutcome: { type: "string", description: "Optional canonical name of the required write tool." },
        requiredArg: { type: "string", description: "Optional correlated write argument path (for example 'issue_id')." },
        successPath: { type: "string", description: "Optional acknowledgement JSONPath (for example '$.ok' or '$.status')." },
        successEquals: { oneOf: [{ type: "boolean" }, { type: "string" }], description: "Optional expected acknowledgement value (boolean or safe status token)." },
        successPresent: { type: "string", description: "Optional opt-in JSONPath that accepts any ID or similar value, a row count above 0 or a success code, never text (mutually exclusive with successPath/successEquals)." },
        successText: { type: "string", description: "Optional wording of a plain-text reply that worked, for example 'Ticket # assigned'. # is a number other than 0 or an ID, * is one changing word and ... at the end is any text. Any other reply fails. Read at successPath, which defaults to '$'." },
        successArg: { type: "string", description: "Optional write argument whose value the reply has to show at successPath, for tools that send the changed record back (for example successPath '$.ticket.assignee_id' with 'assignee_id')." },
        refusedPath: { type: "string", description: "Optional JSONPath in the write's reply that says the call was refused before it ran (for example '$.refused'). Those calls are not counted. Needs requireOutcome." },
        refusedEquals: { oneOf: [{ type: "boolean" }, { type: "string" }], description: "Optional value that means refused (default true)." },
        allowNewTools: { type: "boolean", description: "Whether to warn instead of fail on every tool absent from training." },
        strict: { type: "boolean", description: "Whether to fail on every tool absent from training, also one that only reads or works on another record that the agent had opened, on a run that found the ID with another lookup, and on a call that was turned down before the one that worked." },
        allowOlderLookup: { type: "boolean", description: "Accept a write on any record the run looked up earlier, not only the latest, even if the run's input names another. Ask the user before you set this." },
        fixedArgs: { type: "array", items: { type: "string" }, description: "Arguments of the write that must have the value that every good run sent, for example ['status']. Set one only if the user says that no other value can be right." },
        checkLookup: { type: "boolean", description: "Judge the stricter rule, in which the ID has to match an earlier lookup and the reply has to confirm success. Without it the plain rule is judged: the write runs exactly once and its reply shows no failure. requiredArg, the success and refused options, fixedArgs, allowOlderLookup and allowNewTools turn it on too." },
        idSeenEarlier: { type: "boolean", description: "An extra check for the plain rule: the ID that the write sends has to be somewhere earlier in the run. Not with checkLookup or an option that turns it on." },
        format: { type: "string", enum: ["text", "json"], description: "Output format (default 'text')." },
      },
    },
  },
  {
    name: "habaki_doctor",
    title: "Check local coding agent environment",
    description: "Inspect installed local coding agent session stores and workspace habaki.config.json offline and read-only without printing raw prompts or session payloads.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        since: { type: "string", description: "Lookback window for counting recent sessions (for example '14d' or '30d'). Defaults to '14d'." },
      },
    },
  },
] as const;

async function loadOfflineTraces(opts: {
  source: Exclude<ScanSource, "langfuse">;
  strictEvaluation?: boolean;
  path?: string;
  agents?: string[];
  since?: string;
  limit?: number;
  match?: string;
  sessionIds?: string[];
  configPath?: string;
}): Promise<{ traces: NormalizedTrace[]; skippedInFlight: number }> {
  const config = await loadHabakiConfig(opts.configPath);
  if (opts.source === "file") {
    if (!opts.path?.trim()) {
      throw new Error("Missing required 'path' for source='file'. Provide a trace file or directory.");
    }
    if (opts.path === "-") throw new Error("Use a local file. Standard input carries protocol messages.");
    return loadTracesFromFile(opts.path, config, { strictEvaluation: opts.strictEvaluation });
  }
  if (opts.source === "local") {
    const agents = opts.agents && opts.agents.length > 0 ? parseLocalAgentList(opts.agents.join(",")) : undefined;
    const res = await loadTracesFromAllLocalAgents(
      {
        agents,
        since: opts.since,
        limit: opts.limit ?? 100,
        match: opts.match,
        sessionIds: opts.sessionIds,
      },
      config,
    );
    return { traces: res.traces, skippedInFlight: res.skippedInFlight };
  }

  const loader =
    opts.source === "claude_code"
      ? loadTracesFromClaudeCode
      : opts.source === "codex"
        ? loadTracesFromCodex
        : opts.source === "factory_droid"
          ? loadTracesFromFactoryDroid
          : opts.source === "antigravity"
            ? loadTracesFromAntigravity
            : opts.source === "gemini_cli"
              ? loadTracesFromGeminiCli
              : opts.source === "opencode"
                ? loadTracesFromOpenCode
                : loadTracesFromCursor;

  const res = await loader(
    {
      rootPath: opts.path,
      since: opts.since,
      limit: opts.limit ?? 50,
      match: opts.match,
      sessionIds: opts.sessionIds,
    },
    config,
  );
  return { traces: res.traces, skippedInFlight: res.skippedInFlight };
}

async function executeMcpTool(
  name: string,
  rawArgs: unknown,
): Promise<{ content: Array<{ type: "text"; text: string }>; structuredContent?: unknown; isError?: boolean }> {
  try {
    if (name === "habaki_scan") {
      const args = ScanArgsSchema.parse(rawArgs ?? {});
      const contract = args.contractPath ? await readContractFile(args.contractPath) : undefined;
      const config = await loadHabakiConfig(args.configPath);
      const { traces, skippedInFlight } = await loadOfflineTraces({ ...args, strictEvaluation: !!contract });
      const report = analyzeTraces(traces, {
        source: args.source,
        config,
        pseudonymizeTraceIds: !!contract,
        minRuns: args.minRuns ?? 3,
        clusterThreshold: args.clusterThreshold ?? 0.35,
        skippedInFlight,
      });
      if (contract) attachEfficiency(report, traces, contract, config);
      const summary = formatScanSummary(report);
      const text = args.includeReportJson
        ? `${summary}\n\n\`\`\`json\n${JSON.stringify(report, null, 2)}\n\`\`\``
        : summary;
      return { content: [{ type: "text", text }], structuredContent: report };
    }

    if (name === "habaki_inspect") {
      const args = InspectArgsSchema.parse(rawArgs ?? {});
      const report = await readScanReport(args.reportPath);
      const cluster = findCluster(report, args.clusterId);
      if (!cluster) {
        return {
          content: [{ type: "text", text: `Cluster "${args.clusterId}" not found in ${args.reportPath}.` }],
          isError: true,
        };
      }
      return {
        content: [{ type: "text", text: formatClusterInspect(cluster) }],
        structuredContent: cluster,
      };
    }

    if (name === "habaki_blueprint") {
      const args = BlueprintArgsSchema.parse(rawArgs ?? {});
      const report = await readScanReport(args.reportPath);
      const cluster = findCluster(report, args.clusterId);
      if (!cluster) {
        return {
          content: [{ type: "text", text: `Cluster "${args.clusterId}" not found in ${args.reportPath}.` }],
          isError: true,
        };
      }
      const bundle = compileClusterBlueprintBundle(cluster, report, { toolName: args.toolName });
      const fmt = args.format ?? "md";
      const text =
        fmt === "ts"
          ? bundle.typescript
          : fmt === "py"
            ? bundle.python
            : fmt === "mcp"
              ? bundle.mcpTool
              : fmt === "manifest"
                ? JSON.stringify(bundle.manifest, null, 2)
                : bundle.markdown;
      return {
        content: [{ type: "text", text }],
        structuredContent: {
          clusterId: cluster.clusterId,
          enforcedTier: cluster.enforcedTier,
          format: fmt,
          toolName: bundle.toolName,
          manifest: bundle.manifest,
          blueprintMarkdown: bundle.markdown,
        },
      };
    }

    if (name === "habaki_check") {
      const args = CheckArgsSchema.parse(rawArgs ?? {});
      if (args.path === "-" || args.beforePath === "-") throw new Error("Use local files for MCP checks. Standard input carries protocol messages.");
      if (args.beforePath && args.format !== "markdown") throw new Error("Use format markdown with beforePath.");
      const contractFile = await readContractFile(args.contractPath);
      const config = await loadHabakiConfig(args.configPath);
      const fileOptions = { strictEvaluation: contractFile.schemaVersion >= 2 };
      const { traces } = await loadOfflineTraces({ ...args, ...fileOptions });
      const caseDetails: CheckCaseDetail[] = [];
      const options = {
        config: args.configPath ? config : undefined,
        strictWarnings: args.strictWarnings ?? false,
        onCaseDetail: (detail: CheckCaseDetail) => caseDetails.push(detail),
      };
      const checkReport = checkTracesAgainstContract(traces, contractFile, options);
      const privacy = new ScanPrivacySession();
      const sanitizedCaseDetails = caseDetails.map(c => {
        const s = sanitizeCaseSummary(c, contractFile, privacy);
        return {
          caseLabel: s.caseLabel,
          selection: s.selection,
          status: s.status,
          ...(s.reason ? { reason: s.reason } : {}),
          ...(s.timingOverlapMs !== undefined ? { timingOverlapMs: s.timingOverlapMs } : {}),
          ...(s.idComparison ? { idComparison: s.idComparison } : {}),
          ...(s.fix ? { fix: s.fix } : {}),
        };
      });
      if (args.format === "markdown") {
        const before = args.beforePath ? await loadTracesFromFile(args.beforePath, config, fileOptions) : undefined;
        const text = formatCheckMarkdown(
          checkReport,
          before && {
            previous: checkTracesAgainstContract(before.traces, contractFile, {
              config: options.config,
              strictWarnings: options.strictWarnings,
            }),
            sameCases: sameEvaluationCases(before.traces, traces),
          },
          { caseDetails, contractFile },
        );
        const { passed, tracesChecked, violations, warnings } = checkReport;
        return {
          content: [{ type: "text", text }],
          structuredContent: {
            passed,
            tracesChecked,
            violationCount: violations.length,
            warningCount: warnings.length,
            caseDetails: sanitizedCaseDetails,
          },
        };
      }
      if (args.format === "prompt") {
        const text = formatCheckPrompt(checkReport, { caseDetails, contractFile });
        const { passed, tracesChecked, violations, warnings } = checkReport;
        return {
          content: [{ type: "text", text }],
          structuredContent: {
            passed,
            tracesChecked,
            violationCount: violations.length,
            warningCount: warnings.length,
            caseDetails: sanitizedCaseDetails,
          },
        };
      }
      return {
        content: [{ type: "text", text: formatCheckReport(checkReport, "text", { caseDetails, contractFile }) }],
        structuredContent: { ...checkReport, caseDetails: sanitizedCaseDetails },
      };
    }

    if (name === "habaki_diff") {
      const args = DiffArgsSchema.parse(rawArgs ?? {});
      const before = await readScanReport(args.beforeReportPath);
      const after = await readScanReport(args.afterReportPath);
      const diff = diffScanReports(before, after, { maxTotalUsd: args.maxTotalUsd });
      const rendered = formatReportDiff(diff, args.format ?? "markdown");
      return {
        content: [{ type: "text", text: rendered }],
        structuredContent: diff,
      };
    }

    if (name === "habaki_schema_audit") {
      const args = SchemaAuditArgsSchema.parse(rawArgs ?? {});
      if (args.catalogPath === "-") {
        throw new Error("Use a local catalog JSON file. Standard input carries protocol messages.");
      }
      const report = await auditCatalogFile(args.catalogPath, {
        referenceInputRatePer1M: args.inputRatePer1M,
      });
      const fmt = args.format ?? "markdown";
      const text =
        fmt === "json"
          ? JSON.stringify(report, null, 2)
          : fmt === "text"
            ? formatSchemaAuditText(report, { color: false })
            : formatSchemaAuditMarkdown(report);
      return {
        content: [{ type: "text", text }],
        structuredContent: report,
      };
    }

    if (name === "habaki_protect_diagnose") {
      const args = ProtectDiagnoseArgsSchema.parse(rawArgs ?? {});
      if (args.file === "-" || args.holdout === "-") {
        throw new Error("Use explicit local files for file and holdout. Standard input carries protocol messages.");
      }
      if (args.forbidExcluded && !args.selectorTags?.length) {
        throw new Error("forbidExcluded requires selectorTags so habaki knows which cases are excluded.");
      }
      if (args.successPresent !== undefined && (args.successPath !== undefined || args.successEquals !== undefined)) {
        throw new Error("Use successPresent alone, or use successPath with successEquals (not both).");
      }
      if (args.successText !== undefined) {
        if (args.successPresent !== undefined || args.successEquals !== undefined) {
          throw new Error("Use successText alone or with successPath. It replaces successEquals and successPresent.");
        }
        const problem = successTextProblem(args.successText);
        if (problem) throw new Error(`Use a valid successText. ${problem}`);
      }
      if (args.successArg !== undefined &&
          (args.successPath === undefined || args.successPresent !== undefined || args.successEquals !== undefined || args.successText !== undefined)) {
        throw new Error("Use successArg with successPath and nothing else. The reply then has to show, at that path, the value of that argument.");
      }
      const privacy = new ScanPrivacySession();
      if (args.selectorTags?.some(t => !t.trim() || privacy.sanitizeLabel(t.trim(), "scope") !== t.trim())) {
        throw new Error("Use static, non-sensitive selectorTags labels.");
      }
      if (args.forbidTags?.some(t => !t.trim() || privacy.sanitizeLabel(t.trim(), "scope") !== t.trim())) {
        throw new Error("Use static, non-sensitive forbidTags labels.");
      }
      const selectorTags = args.selectorTags?.map(t => t.trim());
      const forbidTags = args.forbidTags?.map(t => t.trim());
      if (selectorTags?.length && forbidTags?.length) {
        const sel = new Set(selectorTags.map(t => t.toLowerCase()));
        if (forbidTags.some(t => sel.has(t.toLowerCase()))) {
          throw new Error("forbidTags cannot overlap with selectorTags.");
        }
      }
      const successPresent = args.successPresent !== undefined;
      const successPath = successPresent ? args.successPresent : args.successPath;
      const successEquals = successPresent ? undefined : args.successEquals;
      if (!successPresent && successEquals === false && !args.successPath) {
        throw new Error("Supply successPath for a negative boolean flag (successEquals=false).");
      }
      if (args.refusedPath !== undefined && !args.requireOutcome) throw new Error("refusedPath needs requireOutcome.");
      if (args.refusedEquals !== undefined && args.refusedPath === undefined) throw new Error("refusedEquals needs refusedPath.");
      const candidateRule = {
        canonicalToolKey: args.requireOutcome ?? "write",
        requiredArgPath: args.requiredArg ?? "id",
        successPath: successPath ?? (args.successText !== undefined ? "$" : "$.ok"),
        ...(args.successArg !== undefined ? { successArg: args.successArg } : args.successText !== undefined ? { successText: args.successText } : successPresent ? { successPresent: true as const } : { successEquals: successEquals ?? true }),
        ...(forbidTags?.length ? { forbidTagsAny: forbidTags } : {}),
        ...(args.forbidExcluded ? { forbidOnExcluded: true as const } : {}),
      };
      if (!OutcomeRuleSchema.safeParse(candidateRule).success) {
        throw new Error("Use a safe tool name, static requiredArg / successPath / successPresent fields, and a boolean or safe status token for successEquals.");
      }
      if (args.refusedPath !== undefined &&
          !OutcomeRuleSchema.safeParse({ ...candidateRule, refusedPath: args.refusedPath, refusedEquals: args.refusedEquals ?? true }).success) {
        throw new Error("Use a static refusedPath such as $.refused, separate from successPath, and a boolean or safe status token for refusedEquals.");
      }

      const config = await loadHabakiConfig(args.configPath).catch(() => {
        throw new Error("Could not load the specified --config policy. Check the policy schema or omit configPath.");
      });
      for (const policy of Object.values(config.tools)) {
        if (policy.trustedBindingArgs?.some(arg => privacy.sanitizeLabel(arg, "tool") !== arg)) {
          throw new Error("Use static, non-sensitive trusted argument names in configPath.");
        }
      }

      const choices: Choices = {
        selectorTags,
        forbidTags,
        forbidExcluded: args.forbidExcluded || undefined,
        tool: args.requireOutcome,
        arg: args.requiredArg,
        successPath,
        successEquals,
        successPresent: successPresent || undefined,
        successText: args.successText,
        successArg: args.successArg,
        refusedPath: args.refusedPath,
        refusedEquals: args.refusedPath === undefined ? undefined : args.refusedEquals ?? true,
        allowNewTools: args.allowNewTools ?? false,
        strict: args.strict ?? false,
        allowOlderLookup: args.allowOlderLookup || undefined,
        fixedArgs: args.fixedArgs,
      };
      // As in the command, requiredArg only names the ID when it comes with idSeenEarlier.
      const isPlain = !args.checkLookup && needsLookupFlag(args.idSeenEarlier ? { ...choices, arg: undefined } : choices);
      if (args.idSeenEarlier && !isPlain) throw new Error("idSeenEarlier is an extra check for the plain rule. Leave out checkLookup and the options that turn it on.");
      if (isPlain) Object.assign(choices, { onlyOnce: true, idSeenEarlier: args.idSeenEarlier || undefined });
      const shared = { choices, hasConfig: !!args.configPath, hasHoldout: args.holdout !== undefined };

      const loadStrict = async (filePath: string, flag: string, cfg: HabakiConfig) => {
        try {
          const info = await stat(filePath);
          if (!info.isFile()) {
            throw new ReviewError(`${flag} must be a single local JSON or JSONL file, not a directory.`);
          }
          const { traces } = await loadTracesFromFile(filePath, cfg, { strictEvaluation: true });
          const policy = withObservedPolicies(cfg, traces.flatMap(t => t.steps));
          for (const trace of traces) {
            for (const step of trace.steps) {
              step.policy = resolveToolPolicy(step.canonicalToolKey, policy);
            }
          }
          return {
            traces,
            format: detectExportFormat(await readFile(filePath, "utf8").catch(() => "")),
          };
        } catch (err) {
          if (err instanceof ReviewError) throw err;
          const code = err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : "";
          if (code === "ENOENT") throw new ReviewError(`Could not find ${flag}. Pass an existing local JSON or JSONL trace export file.`);
          if (code === "EACCES") throw new ReviewError(`Permission denied reading ${flag}.`);
          if (code === "EISDIR") throw new ReviewError(`${flag} must be a single local JSON or JSONL file, not a directory.`);
          throw new ReviewError(`Could not read ${flag}. Supply a complete local JSON or JSONL trace export (Langfuse, OTLP, OpenInference, Phoenix or LangSmith).`);
        }
      };

      let diagnosis;
      try {
        const train = await loadStrict(args.file, "--file", config);
        const held = args.holdout === undefined ? undefined : await loadStrict(args.holdout, "--holdout", config);
        diagnosis = diagnoseWorkflow({ ...shared, config, train, held });
      } catch (err) {
        if (err instanceof ReviewError) {
          diagnosis = diagnoseInvalidExport(err.message, shared);
        } else {
          throw err;
        }
      }

      const text = args.format === "json" ? JSON.stringify(diagnosis, null, 2) : formatDiagnosis(diagnosis);
      return {
        content: [{ type: "text", text }],
        structuredContent: diagnosis,
      };
    }

    if (name === "habaki_doctor") {
      const args = DoctorArgsSchema.parse(rawArgs ?? {});
      const report = await runDoctorCheck({ since: args.since ?? "14d" });
      const rawHome = os.homedir().replace(/[\\/]+$/, "");
      const abbreviateHome = (p: string): string => {
        if (!rawHome) return p;
        if (p === rawHome) return "~";
        if (p.startsWith(`${rawHome}/`) || p.startsWith(`${rawHome}\\`)) {
          return `~${p.slice(rawHome.length)}`;
        }
        return p;
      };
      const sanitizedReport = {
        ...report,
        cwdConfigPath: report.cwdConfigPath ? abbreviateHome(report.cwdConfigPath) : null,
        agents: report.agents.map((a) => ({
          ...a,
          resolvedPath: abbreviateHome(a.resolvedPath),
        })),
      };
      return {
        content: [{ type: "text", text: formatDoctorReport(report, { color: false }) }],
        structuredContent: sanitizedReport,
      };
    }

    return {
      content: [{ type: "text", text: `Unknown tool: "${name}". Use tools/list to see available tools.` }],
      isError: true,
    };
  } catch (err) {
    return {
      content: [{ type: "text", text: `${name}: ${describeError(err)}` }],
      isError: true,
    };
  }
}

/**
 * Handles one JSON-RPC 2.0 MCP message and returns a response (or null for notifications).
 */
export async function handleMcpRequest(raw: unknown): Promise<JsonRpcResponse | null> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid Request" },
    };
  }

  const req = raw as Partial<JsonRpcRequest>;
  const hasId = req.id !== undefined;
  const id = req.id ?? null;

  if (req.jsonrpc !== "2.0" || typeof req.method !== "string") {
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" },
    };
  }

  // Notifications carry no `id` and expect no reply
  if (!hasId || req.method.startsWith("notifications/")) {
    return null;
  }

  if (req.method === "initialize") {
    const clientVer =
      typeof req.params?.["protocolVersion"] === "string" ? req.params["protocolVersion"] : "";
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(clientVer)
      ? clientVer
      : DEFAULT_PROTOCOL_VERSION;
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion,
        capabilities: {
          tools: {},
        },
        serverInfo: {
          name: "habaki",
          version: HABAKI_MCP_VERSION,
        },
        instructions:
          "Analyze local traces offline with habaki_scan. Use saved JSON scan reports for habaki_inspect, habaki_blueprint, and habaki_diff. Use habaki_check with a workflow contract and traces (format='prompt' returns a repair brief). Use habaki_schema_audit for local tool catalogs, habaki_protect_diagnose for workflow fit checks, and habaki_doctor for local agent detection. These tools are read-only and do not write files.",
      },
    };
  }

  if (req.method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (req.method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        tools: MCP_TOOL_DEFINITIONS,
      },
    };
  }

  if (req.method === "tools/call") {
    const toolName = typeof req.params?.["name"] === "string" ? req.params["name"] : "";
    if (!toolName) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: "tools/call requires a tool name in params.name." },
      };
    }
    const result = await executeMcpTool(toolName, req.params?.["arguments"]);
    return { jsonrpc: "2.0", id, result };
  }

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${req.method}` },
  };
}

/**
 * Starts the strictly read-only MCP stdio JSON-RPC 2.0 server (`habaki mcp`).
 * Supports standard newline-delimited JSON-RPC framing as well as Content-Length framing.
 */
export async function runMcpStdioServer(): Promise<number> {
  return new Promise<number>((resolve) => {
    let buffer = Buffer.alloc(0);
    let queue = Promise.resolve();

    const writeResponse = (resp: JsonRpcResponse) => {
      process.stdout.write(`${JSON.stringify(resp)}\n`);
    };

    const dispatchJson = (payloadText: string) => {
      const trimmed = payloadText.trim();
      if (!trimmed) return;
      queue = queue.then(async () => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          writeResponse({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error" },
          });
          return;
        }
        const resp = await handleMcpRequest(parsed);
        if (resp) writeResponse(resp);
      });
    };

    const drainBuffer = () => {
      while (buffer.length > 0) {
        // Optional LSP-style Content-Length framing support
        const headerPreview = buffer.subarray(0, Math.min(buffer.length, 64)).toString("utf8");
        if (/^Content-Length:\s*\d+/i.test(headerPreview)) {
          const headerEnd = buffer.indexOf("\r\n\r\n");
          if (headerEnd === -1) return;
          const headerText = buffer.subarray(0, headerEnd).toString("utf8");
          const m = /Content-Length:\s*(\d+)/i.exec(headerText);
          if (!m) {
            buffer = buffer.subarray(headerEnd + 4);
            continue;
          }
          const bodyLen = Number(m[1]);
          const totalLen = headerEnd + 4 + bodyLen;
          if (buffer.length < totalLen) return;
          const body = buffer.subarray(headerEnd + 4, totalLen).toString("utf8");
          buffer = buffer.subarray(totalLen);
          dispatchJson(body);
          continue;
        }

        // Standard MCP stdio newline-delimited JSON-RPC framing
        const nl = buffer.indexOf(0x0a);
        if (nl === -1) return;
        const line = buffer.subarray(0, nl).toString("utf8");
        buffer = buffer.subarray(nl + 1);
        dispatchJson(line);
      }
    };

    process.stdin.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      buffer = Buffer.concat([buffer, buf]);
      drainBuffer();
    });

    process.stdin.on("end", () => {
      if (buffer.length > 0) {
        dispatchJson(buffer.toString("utf8"));
        buffer = Buffer.alloc(0);
      }
      queue.then(() => resolve(0));
    });

    process.stdin.on("error", () => {
      queue.then(() => resolve(1));
    });
  });
}
