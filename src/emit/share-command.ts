import { z } from "zod";
import { parseCommandArgs } from "../cli-args.js";
import { readSchemaAuditReport } from "../analyze/schema-audit.js";
import type { CheckCaseDetail, CheckReport } from "../ir/contract.js";
import type { EfficiencySummary } from "../ir/workflow.js";
import { describeError, readJsonInput } from "../messages.js";
import { printableLines } from "../safe-text.js";
import { readScanReport } from "./report.js";
import {
  badgeMarkdownSnippet,
  renderBadgeSvg,
  renderShareSvgCard,
  renderShareTerminalCard,
  writeSafeTextFile,
  type ShareCardInput,
  type ShareCardTheme,
} from "./share-card.js";

export const SHARE_HELP = `habaki share: Generate privacy-safe terminal cards, 1200×630 social SVGs, and README badges

Turns saved check, scan, or schema-audit JSON reports into shareable cards with zero raw prompts,
trace IDs, file paths, or secrets. Runs strictly offline.

Examples:
  habaki share --from-check check.json --before prev-check.json --svg impact.svg
  habaki share --from-report report.json --svg xray.svg --theme dark
  habaki share --from-schema-audit audit.json --badge badges/mcp-schema.svg

Sources (provide exactly one):
  --from-check <path>          Saved CheckReport JSON (from "habaki check --format json")
  --from-report <path>         Saved ScanReport JSON (from "habaki scan --out report.json")
  --from-schema-audit <path>   Saved SchemaAuditReport JSON (from "habaki schema-audit --format json")

Options:
  --before <path>              Optional previous report of the same kind for before → after deltas
  --svg <path>                 Write standalone 1200×630 card SVG (README/web; for X/LinkedIn PNG use HTML report's Download PNG)
  --badge <path>               Write shields-style flat SVG badge and print Markdown embed snippet
  --theme <light|dark>         Social card SVG theme (default: light)
  --force                      Allow replacing an existing regular file at --svg or --badge (refuses symlinks)
  --no-color                   Disable ANSI terminal colors
  -h, --help                   Show this help text
`;

const OutcomeSummarySchema = z.object({
  eligible: z.number().int().min(0),
  succeeded: z.number().int().min(0),
  failed: z.number().int().min(0),
  unverified: z.number().int().min(0),
  reasons: z.record(z.string(), z.number().int().min(0)).default({}),
  brokeOtherRules: z.number().int().min(0).optional(),
  forbidden: z
    .object({
      checked: z.number().int().min(0),
      violated: z.number().int().min(0),
    })
    .optional(),
  sameKey: z.number().int().min(0).optional(),
  refused: z
    .object({
      calls: z.number().int().min(0),
      afterSuccess: z.number().int().min(0),
    })
    .optional(),
});

const MetadataRecordSchema = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.boolean()]),
);

export const CheckReportSchema = z.object({
  schemaVersion: z.literal(1),
  generatedAt: z.string().min(1),
  passed: z.boolean(),
  strictWarnings: z.boolean(),
  tracesChecked: z.number().int().min(0),
  outcomes: OutcomeSummarySchema.optional(),
  contractsEvaluated: z.array(
    z.object({
      contractId: z.string(),
      clusterId: z.string(),
      tracesEvaluated: z.number().int().min(0),
      passed: z.boolean(),
      violationCount: z.number().int().min(0),
      warningCount: z.number().int().min(0),
      outcomes: OutcomeSummarySchema.optional(),
    }),
  ),
  violations: z.array(
    z.object({
      kind: z.string(),
      contractId: z.string(),
      traceRef: z.string(),
      canonicalToolKey: z.string(),
      message: z.string(),
      metadata: MetadataRecordSchema,
    }),
  ),
  warnings: z.array(
    z.object({
      kind: z.string(),
      contractId: z.string(),
      traceRef: z.string().optional(),
      canonicalToolKey: z.string().optional(),
      message: z.string(),
      metadata: MetadataRecordSchema,
    }),
  ),
});

const OptionalEfficiencySchema = z.object({
  eligible: z.number().int().min(0),
  succeeded: z.number().int().min(0),
  failed: z.number().int().min(0),
  unverified: z.number().int().min(0),
  pricedAttempts: z.number().int().min(0),
  pricedTokenPct: z.number().nullable(),
  unmeteredTurns: z.number().int().min(0),
  estimatedTotalUsd: z.number().nullable(),
  usdPerCompletion: z.number().nullable(),
  labeledAttempts: z.number().int().min(0).default(0),
  distinctCases: z.number().int().min(0).default(0),
  caseCounts: z.array(z.tuple([z.number(), z.number()])).default([]),
});

const OptionalCaseDetailSchema = z.object({
  traceIndex: z.number().int().min(0).default(0),
  caseLabel: z.string().default("Case"),
  selection: z.enum(["eligible", "forbidden", "excluded"]).default("eligible"),
  status: z.enum(["succeeded", "failed", "unverified", "clean", "excluded"]),
  reason: z.string().optional(),
  issues: z.array(z.string()).optional(),
  timingOverlapMs: z.number().optional(),
  writeCallCount: z.number().optional(),
  offendingTool: z.string().optional(),
  idComparison: z
    .object({
      readTool: z.string(),
      readPath: z.string(),
      writeTool: z.string(),
      argPath: z.string(),
      lookupToken: z.string(),
      writeToken: z.string(),
      matchedCaseLabel: z.string().optional(),
    })
    .optional(),
  totalDurationMs: z.number().nullable().default(null),
  steps: z.array(z.any()).default([]),
});

interface LoadedCheckArtifact {
  report: CheckReport;
  gatePassed?: boolean;
  diffFailing?: boolean;
  diffRegressionReasons?: string[];
  efficiency?: EfficiencySummary;
  caseDetails?: CheckCaseDetail[];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

async function readCheckArtifact(filePath: string): Promise<LoadedCheckArtifact> {
  const raw = await readJsonInput(filePath, "check report");
  // Accept both bare CheckReport JSON (with optional top-level efficiency/caseDetails/diff)
  // and wrapper JSON (`{ check, efficiency?, caseDetails?, diff?, diffFailing? }`).
  const container = isRecord(raw) ? raw : {};
  const candidate = isRecord(container["check"]) ? container["check"] : raw;

  const parsed = CheckReportSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new Error(
      `Invalid check report in "${filePath}". Expected schema version 1 from "habaki check --format json".`,
    );
  }

  const report = parsed.data as unknown as CheckReport;
  const hasHardFailures =
    report.violations.length > 0 ||
    (report.outcomes?.failed ?? 0) > 0 ||
    (report.outcomes?.forbidden?.violated ?? 0) > 0;
  if (report.passed && hasHardFailures) {
    throw new Error(
      `Inconsistent check report in "${filePath}": passed=true cannot accompany violations or failed outcomes.`,
    );
  }

  let efficiency: EfficiencySummary | undefined;
  const rawEff = container["efficiency"];
  if (isRecord(rawEff)) {
    const effParsed = OptionalEfficiencySchema.safeParse(rawEff);
    if (effParsed.success) {
      efficiency = effParsed.data as EfficiencySummary;
    }
  }

  let caseDetails: CheckCaseDetail[] | undefined;
  const rawCases = container["caseDetails"];
  if (Array.isArray(rawCases)) {
    const casesParsed = z.array(OptionalCaseDetailSchema).safeParse(rawCases);
    if (casesParsed.success) {
      caseDetails = casesParsed.data as CheckCaseDetail[];
    }
  }

  const gatePassed = typeof container["passed"] === "boolean" ? container["passed"] : report.passed;
  const rawDiff = isRecord(container["diff"]) ? container["diff"] : undefined;
  const diffFailing =
    typeof container["diffFailing"] === "boolean"
      ? container["diffFailing"]
      : Boolean(rawDiff && rawDiff["hasRegressions"] === true && !gatePassed);
  const diffRegressionReasons =
    rawDiff && Array.isArray(rawDiff["regressionReasons"])
      ? rawDiff["regressionReasons"].filter((r): r is string => typeof r === "string")
      : undefined;

  return {
    report,
    gatePassed,
    ...(diffFailing ? { diffFailing } : {}),
    ...(diffRegressionReasons?.length ? { diffRegressionReasons } : {}),
    ...(efficiency ? { efficiency } : {}),
    ...(caseDetails ? { caseDetails } : {}),
  };
}

/** Validates and reads a saved CheckReport JSON file. */
export async function readCheckReport(filePath: string): Promise<CheckReport> {
  const { report } = await readCheckArtifact(filePath);
  return report;
}

function errorCode(error: unknown): string {
  return error && typeof error === "object" && "code" in error
    ? String((error as { code?: unknown }).code)
    : "";
}

function assertLocalInputPath(flagName: string, value: string): void {
  if (!value || value.trim() === "" || value === "-") {
    throw new Error(`Use a local file path with ${flagName} (stdin "-" is not supported).`);
  }
}

function badgeAltForKind(kind: ShareCardInput["kind"]): string {
  if (kind === "check") return "habaki Agent Contract";
  if (kind === "scan") return "habaki Agent X-Ray";
  return "habaki MCP Schema Audit";
}

export async function handleShare(args: string[]): Promise<number> {
  try {
    const { values } = parseCommandArgs("share", {
      args,
      strict: true,
      options: {
        "from-check": { type: "string" },
        "from-report": { type: "string" },
        "from-schema-audit": { type: "string" },
        before: { type: "string" },
        svg: { type: "string" },
        badge: { type: "string" },
        theme: { type: "string" },
        force: { type: "boolean" },
        "no-color": { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });

    if (values.help) {
      console.log(SHARE_HELP.trimEnd());
      return 0;
    }

    const fromCheck = values["from-check"];
    const fromReport = values["from-report"];
    const fromSchemaAudit = values["from-schema-audit"];
    const sourcesProvided = [
      fromCheck !== undefined ? "--from-check" : null,
      fromReport !== undefined ? "--from-report" : null,
      fromSchemaAudit !== undefined ? "--from-schema-audit" : null,
    ].filter((x): x is string => x !== null);

    if (sourcesProvided.length === 0) {
      throw new Error(
        'Missing required source flag. Provide exactly one of --from-check, --from-report, or --from-schema-audit. Run "habaki share --help" for examples.',
      );
    }
    if (sourcesProvided.length > 1) {
      throw new Error(
        `Conflicting source flags (${sourcesProvided.join(", ")}). Provide exactly one of --from-check, --from-report, or --from-schema-audit.`,
      );
    }

    const rawTheme = values.theme ?? "light";
    if (rawTheme !== "light" && rawTheme !== "dark") {
      throw new Error('Invalid --theme value. Expected "light" or "dark".');
    }
    const theme: ShareCardTheme = rawTheme;
    const force = values.force === true;
    const color = !values["no-color"] && Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;

    if (values.before !== undefined) {
      assertLocalInputPath("--before", values.before);
    }
    if (values.svg !== undefined) {
      assertLocalInputPath("--svg", values.svg);
    }
    if (values.badge !== undefined) {
      assertLocalInputPath("--badge", values.badge);
    }

    let input: ShareCardInput;
    if (fromCheck !== undefined) {
      assertLocalInputPath("--from-check", fromCheck);
      const current = await readCheckArtifact(fromCheck);
      const prev = values.before ? await readCheckArtifact(values.before) : undefined;
      input = {
        kind: "check",
        report: current.report,
        ...(prev ? { before: prev.report } : {}),
        ...(current.gatePassed !== undefined ? { gatePassed: current.gatePassed } : {}),
        ...(current.diffFailing ? { diffFailing: current.diffFailing } : {}),
        ...(current.diffRegressionReasons ? { diffRegressionReasons: current.diffRegressionReasons } : {}),
        ...(current.efficiency ? { efficiency: current.efficiency } : {}),
        ...(prev?.efficiency ? { beforeEfficiency: prev.efficiency } : {}),
        ...(current.caseDetails ? { caseDetails: current.caseDetails } : {}),
      };
    } else if (fromReport !== undefined) {
      assertLocalInputPath("--from-report", fromReport);
      const current = await readScanReport(fromReport);
      const prev = values.before ? await readScanReport(values.before) : undefined;
      input = {
        kind: "scan",
        report: current,
        ...(prev ? { before: prev } : {}),
      };
    } else {
      assertLocalInputPath("--from-schema-audit", fromSchemaAudit!);
      const current = await readSchemaAuditReport(fromSchemaAudit!);
      const prev = values.before ? await readSchemaAuditReport(values.before) : undefined;
      input = {
        kind: "schema-audit",
        report: current,
        ...(prev ? { before: prev } : {}),
      };
    }

    // Print screenshot-ready terminal card
    console.log(renderShareTerminalCard(input, { color }));

    if (values.svg !== undefined) {
      const svg = renderShareSvgCard(input, { theme });
      const written = await writeSafeTextFile(svg, values.svg, { overwrite: force, mode: 0o600 });
      console.log(`\nWrote social card SVG (1200×630, ${theme}): ${written}`);
    }

    if (values.badge !== undefined) {
      const badge = renderBadgeSvg(input);
      const written = await writeSafeTextFile(badge, values.badge, { overwrite: force, mode: 0o600 });
      const snippet = badgeMarkdownSnippet(values.badge, badgeAltForKind(input.kind));
      console.log(`\nWrote badge SVG: ${written}`);
      console.log(`Markdown embed:\n  ${snippet}`);
    }

    return 0;
  } catch (err) {
    console.error(printableLines(`Error: ${describeError(err)}`));
    return 1;
  }
}
