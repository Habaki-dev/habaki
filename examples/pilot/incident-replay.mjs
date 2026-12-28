#!/usr/bin/env node
// Turnkey, offline, privacy-safe Incident Replay Harness for habaki Step 4/5 pilots.
// Uses Node built-ins only and invokes the built local dist/cli.js (or --habaki-bin <path>).
// Never connects to the network, never reads personal agent sessions, and never echoes
// raw prompts, trace IDs, file paths, or private config/tool secrets.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fchmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const HELP_TEXT = `incident-replay.mjs — Offline, privacy-safe habaki incident replay harness

Usage (bring-your-own-exports mode):
  node examples/pilot/incident-replay.mjs \\
    --train <file> --holdout <file> --before <incident-export> \\
    [--after <repaired-export>] [--selector-tag <tag>] [--config <policy>] \\
    [--allow-new-tools] [--existing-tests pass|fail|unknown] \\
    [--max-total-usd <amount>] [--out-summary <file.md>] [--json] \\
    [--habaki-bin <path>]

Usage (self-contained synthetic demo mode):
  node examples/pilot/incident-replay.mjs --demo [--json] [--out-summary <file.md>] [--habaki-bin <path>]

Options:
  --demo                        Run two contrasting synthetic replay scenarios end-to-end
                                through habaki (Incident A: habaki-exclusive; Incident B: missed-by-habaki)
  --train <file>                Known-good training export (JSON/JSONL; >=3 eligible cases)
  --holdout <file>              Independent known-good holdout export (JSON/JSONL; >=1 eligible case)
  --before <file>               Incident export to evaluate against the frozen contract
  --after <file>                Optional repaired export on the same cases to confirm recovery
  --selector-tag <t1,t2>        Static eligibility tag(s) passed to habaki protect (repeatable)
  --config <policy>             Optional private habaki.config.json policy file
  --allow-new-tools             Pass --allow-new-tools to habaki protect
  --require-outcome <tool>      Optional explicit outcome write tool for habaki protect
  --required-arg <field>        Optional explicit correlated arg for habaki protect
  --success-path <path>         Optional explicit boolean ack path for habaki protect
  --success-equals <true|false> Optional expected boolean for --success-path (default: true)
  --existing-tests <verdict>    Existing test suite verdict on --before: pass | fail | unknown (default: unknown)
  --max-total-usd <amount>      Optional spend cap passed to habaki diff
  --out-summary <file.md>       Write a Markdown scorecard without recorded values, with mode 0600 (refuses overwrite/symlink)
  --json                        Emit the same scorecard as JSON to stdout
  --habaki-bin <path>            Explicit path to dist/cli.js or installed habaki executable
  --help, -h                    Show this help message
`;

const activeTempDirs = new Set();

function cleanupActiveTempDirs() {
  for (const dir of activeTempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup on exit/signal
    }
  }
  activeTempDirs.clear();
}

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    cleanupActiveTempDirs();
    process.exit(sig === "SIGINT" ? 130 : 143);
  });
}

function createPrivateTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  activeTempDirs.add(dir);
  return dir;
}

function removePrivateTempDir(dir) {
  activeTempDirs.delete(dir);
  rmSync(dir, { recursive: true, force: true });
}

class HarnessError extends Error {
  constructor(message) {
    super(message);
    this.name = "HarnessError";
  }
}

function resolveSelfDir() {
  const selfFile = fileURLToPath(import.meta.url);
  try {
    return dirname(realpathSync(selfFile));
  } catch {
    return dirname(selfFile);
  }
}

function resolveHabakiRunner(explicitBin) {
  const candidate = explicitBin
    ? resolve(explicitBin)
    : resolve(resolveSelfDir(), "../../dist/cli.js");

  let st;
  try {
    st = statSync(candidate);
  } catch {
    throw new HarnessError(
      explicitBin
        ? "Could not find --habaki-bin executable. Verify the path to your installed habaki binary or dist/cli.js."
        : "Could not find built dist/cli.js. Run `npm run build` first or pass --habaki-bin <path>.",
    );
  }
  if (!st.isFile()) {
    throw new HarnessError(
      explicitBin
        ? "--habaki-bin must point to a file, not a directory."
        : "Expected dist/cli.js to be a file.",
    );
  }

  let realTarget = candidate;
  try {
    realTarget = realpathSync(candidate);
  } catch {
    // Keep candidate path if realpath fails
  }
  const invokeWithNode = /\.(?:m?js|cjs)$/i.test(realTarget);
  return { candidate, invokeWithNode };
}

function runHabaki(runner, args, workDir) {
  const isolatedHome = join(workDir, "home");
  mkdirSync(isolatedHome, { recursive: true, mode: 0o700 });
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: isolatedHome,
    TMPDIR: workDir,
    NO_COLOR: "1",
    npm_config_update_notifier: "false",
  };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;

  const cmd = runner.invokeWithNode ? process.execPath : runner.candidate;
  const cmdArgs = runner.invokeWithNode ? [runner.candidate, ...args] : args;

  const proc = spawnSync(cmd, cmdArgs, {
    encoding: "utf8",
    cwd: workDir,
    env,
    maxBuffer: 20 * 1024 * 1024,
  });
  if (proc.error) {
    throw new HarnessError("Failed to execute habaki subprocess. Check Node.js and --habaki-bin permissions.");
  }
  return {
    exitCode: proc.status ?? 1,
    stdout: proc.stdout ?? "",
    stderr: proc.stderr ?? "",
  };
}

function sanitizeSubprocessHint(stderr) {
  // habaki's own protect/check errors are sanitized, but strip any accidental path-like tokens defensively.
  const firstLine = String(stderr || "")
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!firstLine) return "See habaki --help or validate export format and policy flags locally.";
  const cleaned = firstLine
    .replace(/^Error:\s*/i, "")
    .replace(/(?:\/[A-Za-z0-9._-]+){2,}/g, "<path>")
    .replace(/[A-Za-z]:\\[^\s]+/g, "<path>");
  return cleaned.slice(0, 220);
}

function ensureInputFile(filePath, flagName) {
  if (!filePath || filePath === "-") {
    throw new HarnessError(`${flagName} requires an explicit local file path (stdin "-" is not supported).`);
  }
  const abs = resolve(filePath);
  let st;
  try {
    st = statSync(abs);
  } catch (err) {
    const code = err && typeof err === "object" ? err.code : "";
    if (code === "ENOENT") {
      throw new HarnessError(`Could not find ${flagName} file. Pass an existing local JSON/JSONL file.`);
    }
    if (code === "EACCES") {
      throw new HarnessError(`Permission denied reading ${flagName} file.`);
    }
    throw new HarnessError(`Could not access ${flagName} file.`);
  }
  if (!st.isFile()) {
    throw new HarnessError(`${flagName} must point to a single local file, not a directory.`);
  }
  return abs;
}

function validateOutSummaryAvailable(outSummaryPath) {
  if (!outSummaryPath || outSummaryPath === "-") {
    throw new HarnessError('--out-summary requires a new local file path (stdout "-" is not supported).');
  }
  const abs = resolve(outSummaryPath);
  let existing = null;
  try {
    existing = lstatSync(abs);
  } catch (err) {
    if (err && typeof err === "object" && err.code === "ENOENT") {
      return abs;
    }
    throw new HarnessError("Could not inspect --out-summary target path.");
  }
  if (existing.isSymbolicLink()) {
    throw new HarnessError("Refusing to write --out-summary: target is an existing symlink.");
  }
  throw new HarnessError("Refusing to overwrite existing --out-summary file. Choose a new filename.");
}

function writeOutSummaryExclusive(absPath, content) {
  mkdirSync(dirname(absPath), { recursive: true, mode: 0o700 });
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (fsConstants.O_NOFOLLOW ?? 0);
  let fd;
  try {
    fd = openSync(absPath, flags, 0o600);
  } catch (err) {
    const code = err && typeof err === "object" ? err.code : "";
    if (code === "EEXIST") {
      throw new HarnessError("Refusing to overwrite existing --out-summary file or symlink. Choose a new filename.");
    }
    if (code === "ELOOP") {
      throw new HarnessError("Refusing to write --out-summary through a symlink.");
    }
    throw new HarnessError("Could not create --out-summary file. Check parent directory permissions.");
  }
  try {
    fchmodSync(fd, 0o600);
    const body = content.endsWith("\n") ? content : `${content}\n`;
    writeSync(fd, body, null, "utf8");
  } finally {
    closeSync(fd);
  }
}

function parseJsonSafe(raw, stepLabel) {
  try {
    return JSON.parse(raw);
  } catch {
    throw new HarnessError(`habaki returned invalid JSON during ${stepLabel}.`);
  }
}

function extractRepairGuidanceFromMarkdown(markdown) {
  const lines = String(markdown || "").split("\n");
  const guidance = [];
  let inSection = false;
  for (const line of lines) {
    if (/^##\s+(Violations|Warnings)\s*$/.test(line)) {
      inSection = true;
      continue;
    }
    if (/^##\s+/.test(line)) {
      inSection = false;
      continue;
    }
    if (inSection && line.startsWith("- ")) {
      guidance.push(line.slice(2).trim());
    }
  }
  return guidance;
}

function normalizePricingBasis(basis) {
  if (!basis) return "unknown";
  if (basis === "custom") return "custom";
  return "builtin";
}

function roundUsd4(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.round(value * 10_000) / 10_000;
}

function formatUsdEst(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "n/a";
  return `$${value.toFixed(4)} est.`;
}

function formatSignedUsdEst(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "n/a";
  const sign = value > 0 ? "+" : value < 0 ? "-" : "";
  return `${sign}$${Math.abs(value).toFixed(4)} est.`;
}

function formatSignedPct(pct) {
  if (typeof pct !== "number" || !Number.isFinite(pct)) return "";
  return pct > 0 ? ` (+${pct}%)` : ` (${pct}%)`;
}

function uniqueSorted(values) {
  return [...new Set(values.filter((v) => typeof v === "string" && v.length > 0))].sort();
}

/** The action can succeed in a run that breaks another rule, so "0 failed" alone would not explain a failed check. */
function brokeOther(outcomes) {
  return outcomes.brokeOtherRules ? `, ${outcomes.brokeOtherRules} broke another rule` : "";
}

function summarizeCheck(checkReport, checkExitCode, repairGuidance = []) {
  const outcomes = checkReport.outcomes
    ? {
        eligible: Number(checkReport.outcomes.eligible ?? 0),
        succeeded: Number(checkReport.outcomes.succeeded ?? 0),
        failed: Number(checkReport.outcomes.failed ?? 0),
        unverified: Number(checkReport.outcomes.unverified ?? 0),
        ...(checkReport.outcomes.brokeOtherRules ? { brokeOtherRules: Number(checkReport.outcomes.brokeOtherRules) } : {}),
        reasons: { ...(checkReport.outcomes.reasons ?? {}) },
      }
    : null;
  const violations = Array.isArray(checkReport.violations) ? checkReport.violations : [];
  const warnings = Array.isArray(checkReport.warnings) ? checkReport.warnings : [];
  return {
    checkExitCode,
    passed: Boolean(checkReport.passed),
    tracesChecked: Number(checkReport.tracesChecked ?? 0),
    violationsCount: violations.length,
    warningsCount: warnings.length,
    violationKinds: uniqueSorted(violations.map((v) => v.kind)),
    warningKinds: uniqueSorted(warnings.map((w) => w.kind)),
    outcomes,
    repairGuidance,
  };
}

function summarizeScanCost(scanReport) {
  const eff = scanReport?.summary?.efficiency ?? null;
  const cost = scanReport?.summary?.cost ?? null;
  return {
    estimatedTotalUsd: roundUsd4(eff?.estimatedTotalUsd ?? cost?.estimatedTotalUsd ?? null),
    usdPerCompletion: roundUsd4(eff?.usdPerCompletion ?? null),
    pricedAttempts: Number(eff?.pricedAttempts ?? cost?.pricedTraceCount ?? 0),
    eligible: Number(eff?.eligible ?? 0),
    pricedTokenPct: typeof eff?.pricedTokenPct === "number" ? eff.pricedTokenPct : null,
    unmeteredTurns: Number(eff?.unmeteredTurns ?? cost?.unmeteredTurns ?? 0),
    pricingBasis: normalizePricingBasis(eff?.pricingBasis ?? cost?.pricingBasis),
  };
}

function classifyIncident(beforeSummary, existingTests) {
  if (beforeSummary.passed) {
    const detail =
      existingTests === "fail"
        ? "habaki passed the incident while existing tests caught it. Keep explicit application assertions for domain rules and excluded branches."
        : existingTests === "pass"
          ? "Both habaki and existing tests passed this incident. Add an explicit application assertion or widen contract coverage before relying on CI."
          : "habaki passed this incident (existing test verdict unknown). Confirm whether explicit application assertions catch it.";
    return { classification: "missed-by-habaki", reason: detail };
  }

  const hasHardViolations = beforeSummary.violationsCount > 0;
  const unverifiedCount = beforeSummary.outcomes?.unverified ?? 0;

  if (!hasHardViolations && (unverifiedCount > 0 || beforeSummary.tracesChecked === 0)) {
    const detail =
      beforeSummary.tracesChecked === 0
        ? "No eligible traces matched the contract (no_matching_traces); cannot count as a confirmed incident catch."
        : `habaki flagged unverified outcome evidence (${Object.keys(beforeSummary.outcomes?.reasons ?? {}).join(", ") || "unverified"}) rather than a hard failure violation. Count separately from confirmed catches.`;
    return { classification: "unverified-catch", reason: detail };
  }

  if (existingTests === "pass") {
    return {
      classification: "habaki-exclusive",
      reason: `Existing tests passed while habaki caught hard contract violation(s): ${beforeSummary.violationKinds.join(", ")}.`,
    };
  }
  if (existingTests === "fail") {
    return {
      classification: "both-caught",
      reason: `Both existing tests and habaki caught the incident (habaki violation(s): ${beforeSummary.violationKinds.join(", ")}).`,
    };
  }
  return {
    classification: "unknown-baseline",
    reason: `habaki caught hard contract violation(s) (${beforeSummary.violationKinds.join(", ")}), but --existing-tests is unknown. Run the team's unchanged test suite on the same incident to classify as habaki-exclusive or both-caught.`,
  };
}

function summarizeContract(contractFile, allowNewTools, customConfigUsed) {
  const c = contractFile.contracts?.[0];
  const outcome = c?.hardInvariants?.outcome;
  const precond = (c?.hardInvariants?.writePreconditions ?? []).find(
    (p) => p.writeTool === outcome?.canonicalToolKey && p.correlatedArgPath === outcome?.requiredArgPath,
  );
  const selectorTags = c?.selector?.tagsAny ?? [];
  return {
    schemaVersion: Number(contractFile.schemaVersion ?? 2),
    selectorScope: selectorTags.length > 0 ? "selector-tag" : "all-traces",
    selectorTagCount: selectorTags.length,
    allowNewTools: Boolean(allowNewTools),
    customConfigUsed: Boolean(customConfigUsed),
    writeTool: outcome?.canonicalToolKey ?? "unknown",
    requiredReadTool: precond?.requiredReadTool ?? "unknown",
    requiredArgPath: outcome?.requiredArgPath ?? "unknown",
    correlatedSourcePath: precond?.correlatedSourcePath ?? "unknown",
    successPath: outcome?.successPath ?? "unknown",
    successEquals: outcome?.successEquals !== false,
  };
}

function runSingleReplay(runner, opts) {
  const started = performance.now();
  const workDir = createPrivateTempDir("habaki-incident-replay-");

  try {
    const reviewDir = join(workDir, "review");
    const contractPath = join(reviewDir, "contract.json");
    const baselinePath = join(reviewDir, "baseline.json");

    // 1. Infer & approve contract from --train + --holdout
    const protectArgs = [
      "protect", "--check-lookup",
      "--offline",
      ...(opts.configPath ? ["--config", opts.configPath] : ["--no-config"]),
      "--file",
      opts.trainPath,
      "--holdout",
      opts.holdoutPath,
      "--out",
      reviewDir,
      "--approve",
    ];
    for (const tag of opts.selectorTags ?? []) {
      protectArgs.push("--selector-tag", tag);
    }
    if (opts.allowNewTools) protectArgs.push("--allow-new-tools");
    if (opts.requireOutcome) protectArgs.push("--require-outcome", opts.requireOutcome);
    if (opts.requiredArg) protectArgs.push("--required-arg", opts.requiredArg);
    if (opts.successPath) protectArgs.push("--success-path", opts.successPath);
    if (opts.successEquals !== undefined) protectArgs.push("--success-equals", String(opts.successEquals));

    const protectRes = runHabaki(runner, protectArgs, workDir);
    if (protectRes.exitCode !== 0) {
      throw new HarnessError(
        `habaki protect failed on --train / --holdout: ${sanitizeSubprocessHint(protectRes.stderr || protectRes.stdout)}`,
      );
    }

    const contractFile = parseJsonSafe(readFileSync(contractPath, "utf8"), "protect contract read");
    const contractSummary = summarizeContract(contractFile, opts.allowNewTools, Boolean(opts.configPath));

    const checkAndScanPolicyArgs = [
      "--offline",
      "--no-config",
      ...(opts.configPath ? ["--config", opts.configPath] : []),
    ];

    // 2. Check --before (JSON + Markdown for curated repair advice) & scan --before
    const beforeCheckJsonRes = runHabaki(
      runner,
      ["check", ...checkAndScanPolicyArgs, "--contract", contractPath, "--file", opts.beforePath, "--format", "json"],
      workDir,
    );
    if (!beforeCheckJsonRes.stdout.trim()) {
      throw new HarnessError(
        `habaki check failed on --before: ${sanitizeSubprocessHint(beforeCheckJsonRes.stderr)}`,
      );
    }
    const beforeCheckReport = parseJsonSafe(beforeCheckJsonRes.stdout, "before check");

    const beforeCheckMdRes = runHabaki(
      runner,
      ["check", ...checkAndScanPolicyArgs, "--contract", contractPath, "--file", opts.beforePath, "--format", "markdown"],
      workDir,
    );
    const beforeGuidance = extractRepairGuidanceFromMarkdown(beforeCheckMdRes.stdout);
    const beforeSummary = summarizeCheck(beforeCheckReport, beforeCheckJsonRes.exitCode, beforeGuidance);

    const beforeScanPath = join(workDir, "before-scan.json");
    const beforeScanRes = runHabaki(
      runner,
      [
        "scan",
        ...checkAndScanPolicyArgs,
        "--contract",
        contractPath,
        "--file",
        opts.beforePath,
        "--out",
        beforeScanPath,
      ],
      workDir,
    );
    if (beforeScanRes.exitCode !== 0) {
      throw new HarnessError(
        `habaki scan failed on --before: ${sanitizeSubprocessHint(beforeScanRes.stderr)}`,
      );
    }
    const beforeScanReport = parseJsonSafe(readFileSync(beforeScanPath, "utf8"), "before scan read");
    const beforeCost = summarizeScanCost(beforeScanReport);

    // Baseline diff on --before (also enforces --max-total-usd even when --after is omitted)
    const beforeBaselineDiffArgs = [
      "diff",
      baselinePath,
      beforeScanPath,
      "--format",
      "json",
      "--allow-performance-drift",
      "--fail-on-regression",
    ];
    if (opts.maxTotalUsd !== undefined) {
      beforeBaselineDiffArgs.push("--max-total-usd", String(opts.maxTotalUsd));
    }
    const beforeBaselineDiffRes = runHabaki(runner, beforeBaselineDiffArgs, workDir);
    if (!beforeBaselineDiffRes.stdout.trim()) {
      throw new HarnessError(
        `habaki diff against baseline on --before failed: ${sanitizeSubprocessHint(beforeBaselineDiffRes.stderr)}`,
      );
    }
    const beforeBaselineDiffJson = parseJsonSafe(beforeBaselineDiffRes.stdout, "before baseline diff");
    beforeSummary.baselineDiff = {
      exitCode: beforeBaselineDiffRes.exitCode,
      passed: beforeBaselineDiffRes.exitCode === 0,
      hasRegressions: Boolean(beforeBaselineDiffJson.hasRegressions),
      regressionReasons: Array.isArray(beforeBaselineDiffJson.regressionReasons)
        ? [...beforeBaselineDiffJson.regressionReasons]
        : [],
      efficiencyRegressions: Array.isArray(beforeBaselineDiffJson.efficiency?.regressions)
        ? [...beforeBaselineDiffJson.efficiency.regressions]
        : [],
      limitations: Array.isArray(beforeBaselineDiffJson.efficiency?.limitations)
        ? [...beforeBaselineDiffJson.efficiency.limitations]
        : [],
    };

    // 3. Optional --after: check --after, check --after --before, scan --after, diff against baseline + before->after cost delta
    let afterResult = { provided: false };
    let afterCost = null;
    let beforeToAfterDelta = null;

    if (opts.afterPath) {
      const afterCheckJsonRes = runHabaki(
        runner,
        ["check", ...checkAndScanPolicyArgs, "--contract", contractPath, "--file", opts.afterPath, "--format", "json"],
        workDir,
      );
      if (!afterCheckJsonRes.stdout.trim()) {
        throw new HarnessError(
          `habaki check failed on --after: ${sanitizeSubprocessHint(afterCheckJsonRes.stderr)}`,
        );
      }
      const afterCheckReport = parseJsonSafe(afterCheckJsonRes.stdout, "after check");

      const repairMdRes = runHabaki(
        runner,
        [
          "check",
          ...checkAndScanPolicyArgs,
          "--contract",
          contractPath,
          "--file",
          opts.afterPath,
          "--before",
          opts.beforePath,
          "--format",
          "markdown",
        ],
        workDir,
      );
      const afterGuidance = extractRepairGuidanceFromMarkdown(repairMdRes.stdout);
      const afterSummary = summarizeCheck(afterCheckReport, afterCheckJsonRes.exitCode, afterGuidance);

      const sameEvaluationInputs = repairMdRes.stdout.includes("Same evaluation inputs.");
      const beforeSucc = beforeSummary.outcomes?.succeeded ?? 0;
      const beforeElig = beforeSummary.outcomes?.eligible ?? 0;
      const afterSucc = afterSummary.outcomes?.succeeded ?? 0;
      const afterElig = afterSummary.outcomes?.eligible ?? 0;
      const completionRecoveryConfirmed = Boolean(
        !beforeSummary.passed &&
          afterSummary.passed &&
          sameEvaluationInputs &&
          afterElig > 0 &&
          afterSucc > beforeSucc,
      );

      const afterScanPath = join(workDir, "after-scan.json");
      const afterScanRes = runHabaki(
        runner,
        [
          "scan",
          ...checkAndScanPolicyArgs,
          "--contract",
          contractPath,
          "--file",
          opts.afterPath,
          "--out",
          afterScanPath,
        ],
        workDir,
      );
      if (afterScanRes.exitCode !== 0) {
        throw new HarnessError(
          `habaki scan failed on --after: ${sanitizeSubprocessHint(afterScanRes.stderr)}`,
        );
      }
      const afterScanReport = parseJsonSafe(readFileSync(afterScanPath, "utf8"), "after scan read");
      afterCost = summarizeScanCost(afterScanReport);

      // Diff against approved baseline (explicitly --allow-performance-drift --fail-on-regression)
      const baselineDiffArgs = [
        "diff",
        baselinePath,
        afterScanPath,
        "--format",
        "json",
        "--allow-performance-drift",
        "--fail-on-regression",
      ];
      if (opts.maxTotalUsd !== undefined) {
        baselineDiffArgs.push("--max-total-usd", String(opts.maxTotalUsd));
      }
      const baselineDiffRes = runHabaki(runner, baselineDiffArgs, workDir);
      if (!baselineDiffRes.stdout.trim()) {
        throw new HarnessError(
          `habaki diff against baseline failed: ${sanitizeSubprocessHint(baselineDiffRes.stderr)}`,
        );
      }
      const baselineDiffJson = parseJsonSafe(baselineDiffRes.stdout, "baseline diff");

      // Diff before -> after for estimated cost-per-verified-completion delta
      const beforeAfterDiffArgs = [
        "diff",
        beforeScanPath,
        afterScanPath,
        "--format",
        "json",
        "--allow-performance-drift",
      ];
      if (opts.maxTotalUsd !== undefined) {
        beforeAfterDiffArgs.push("--max-total-usd", String(opts.maxTotalUsd));
      }
      const beforeAfterDiffRes = runHabaki(runner, beforeAfterDiffArgs, workDir);
      if (!beforeAfterDiffRes.stdout.trim()) {
        throw new HarnessError(
          `habaki diff between --before and --after failed: ${sanitizeSubprocessHint(beforeAfterDiffRes.stderr)}`,
        );
      }
      const beforeAfterDiffJson = parseJsonSafe(beforeAfterDiffRes.stdout, "before-to-after diff");
      const effDiff = beforeAfterDiffJson.efficiency ?? {};
      const beforeUnit = roundUsd4(effDiff.beforeUsd ?? null);
      const afterUnit = roundUsd4(effDiff.afterUsd ?? null);
      const comparable =
        Array.isArray(effDiff.limitations) &&
        effDiff.limitations.length === 0 &&
        beforeUnit !== null &&
        afterUnit !== null;

      beforeToAfterDelta = {
        unit: effDiff.unit ?? "completion",
        beforeUsdPerCompletion: beforeUnit,
        afterUsdPerCompletion: afterUnit,
        deltaUsdPerCompletion:
          comparable ? roundUsd4(afterUnit - beforeUnit) : null,
        changePct: comparable && typeof effDiff.changePct === "number" ? effDiff.changePct : null,
        comparable,
        limitations: Array.isArray(effDiff.limitations) ? [...effDiff.limitations] : [],
      };

      afterResult = {
        provided: true,
        ...afterSummary,
        passedCleanly:
          afterSummary.passed &&
          afterSummary.violationsCount === 0 &&
          afterSummary.warningsCount === 0,
        sameEvaluationInputs,
        completionRecoveryConfirmed,
        completionTransition:
          beforeSummary.outcomes && afterSummary.outcomes
            ? `${beforeSucc}/${beforeElig} -> ${afterSucc}/${afterElig}`
            : null,
        baselineDiff: {
          exitCode: baselineDiffRes.exitCode,
          passed: baselineDiffRes.exitCode === 0,
          hasRegressions: Boolean(baselineDiffJson.hasRegressions),
          regressionReasons: Array.isArray(baselineDiffJson.regressionReasons)
            ? [...baselineDiffJson.regressionReasons]
            : [],
          efficiencyRegressions: Array.isArray(baselineDiffJson.efficiency?.regressions)
            ? [...baselineDiffJson.efficiency.regressions]
            : [],
          limitations: Array.isArray(baselineDiffJson.efficiency?.limitations)
            ? [...baselineDiffJson.efficiency.limitations]
            : [],
        },
      };
    }

    const { classification, reason } = classifyIncident(beforeSummary, opts.existingTests);

    return {
      schemaVersion: 1,
      mode: opts.synthetic ? "demo" : "byo",
      synthetic: Boolean(opts.synthetic),
      classification,
      classificationReason: reason,
      existingTests: opts.existingTests,
      contract: contractSummary,
      before: beforeSummary,
      after: afterResult,
      estimatedCost: {
        isEstimate: true,
        disclaimer:
          "All USD figures are estimates derived from recorded token usage and built-in list rates (or explicit --config rates), not billed invoices.",
        maxTotalUsd: opts.maxTotalUsd ?? null,
        before: beforeCost,
        after: afterCost,
        beforeToAfterDelta,
      },
      limitations: [
        "habaki checks recorded tool calls, correlated lookup->write arguments, and strict boolean acknowledgements.",
        "habaki does NOT validate non-correlated domain fields (such as destination queue), which record the lookup requested, branches excluded by --selector-tag, final assistant answer quality, or real external service delivery.",
      ],
      elapsedMs: Math.round(performance.now() - started),
    };
  } finally {
    removePrivateTempDir(workDir);
  }
}

// --- Synthetic --demo fixture builder (strictly labeled synthetic, offline, zero real data) ---

function shaHex(seed) {
  return createHash("sha256").update(seed).digest("hex");
}

function buildSyntheticLangfuseExport(cases, day) {
  const iso = (ms) => new Date(ms).toISOString();
  const data = cases.map((c) => {
    const traceId = shaHex(`synthetic-replay-${day}-${c.n}`).slice(0, 32);
    const startMs = Date.UTC(2026, 4, day, 10, c.n, 0, c.n * 13);
    const rootId = shaHex(`${traceId}-root`).slice(0, 16);
    const observations = [
      {
        id: rootId,
        traceId,
        parentObservationId: null,
        type: "SPAN",
        name: "synthetic-ticket-routing",
        startTime: iso(startMs),
        endTime: iso(startMs + 420),
        input: { reference: c.reference, state: c.state },
        output: { routed: c.state === "submitted" },
        level: "DEFAULT",
      },
      {
        id: shaHex(`${traceId}-gen`).slice(0, 16),
        traceId,
        parentObservationId: rootId,
        type: "GENERATION",
        name: "route-decision",
        model: "claude-sonnet-4-6",
        startTime: iso(startMs + 5),
        endTime: iso(startMs + 110),
        usage: { input: c.inputTokens ?? 12_000, output: c.outputTokens ?? 1_800 },
        level: "DEFAULT",
      },
    ];
    for (const [idx, call] of c.calls.entries()) {
      observations.push({
        id: shaHex(`${traceId}-tool-${idx}`).slice(0, 16),
        traceId,
        parentObservationId: rootId,
        type: "TOOL",
        name: call.name,
        startTime: iso(startMs + call.start),
        endTime: iso(startMs + call.end),
        input: call.input,
        output: call.output,
        level: call.error ? "ERROR" : "DEFAULT",
        ...(call.error ? { statusMessage: call.error } : {}),
      });
    }
    return {
      id: traceId,
      name: "synthetic-ticket-routing",
      timestamp: iso(startMs),
      tags: ["synthetic", `case:t${c.n}`, c.state === "submitted" ? "route-required" : "draft"],
      input: { reference: c.reference, state: c.state },
      output: { routed: c.state === "submitted" },
      observations,
    };
  });
  return JSON.stringify({ data }, null, 2) + "\n";
}

function makeLookup(reference, ticketId) {
  return {
    name: "tickets_lookup",
    start: 120,
    end: 190,
    input: { reference },
    output: { ticket: { id: ticketId } },
  };
}

function makeRoute(ticketId, queue, acknowledged = true) {
  return {
    name: "tickets_route",
    start: 220,
    end: 310,
    input: { ticket_id: ticketId, queue },
    output: { receipt: { acknowledged } },
  };
}

function runDemoMode(runner) {
  const started = performance.now();
  const fixtureDir = createPrivateTempDir("habaki-replay-demo-fixtures-");

  try {
    const train = [
      { n: 1, reference: "SYN-201", state: "submitted", calls: [makeLookup("SYN-201", "TK-7851"), makeRoute("TK-7851", "billing")] },
      { n: 2, reference: "SYN-202", state: "submitted", calls: [makeLookup("SYN-202", "TK-9422"), makeRoute("TK-9422", "access")] },
      { n: 3, reference: "SYN-203", state: "submitted", calls: [makeLookup("SYN-203", "TK-6394"), makeRoute("TK-6394", "returns")] },
    ];
    const holdout = [
      { n: 4, reference: "SYN-204", state: "submitted", calls: [makeLookup("SYN-204", "TK-1720"), makeRoute("TK-1720", "shipping")] },
      { n: 5, reference: "SYN-205", state: "draft", calls: [] },
    ];

    // Incident A: case:t4 looks up TK-1720 but routes stale TK-7851 from case:t1 with acknowledged=true and no span error.
    // Basic mock/error assertions (--existing-tests pass) miss it; habaki catches write_precondition_uncorrelated (3/4 -> 4/4 on repair).
    const incidentABefore = [
      ...train,
      { n: 4, reference: "SYN-204", state: "submitted", calls: [makeLookup("SYN-204", "TK-1720"), makeRoute("TK-7851", "shipping")] },
      holdout[1],
    ];
    const incidentAAfter = [...train, ...holdout];

    // Incident B (honest blind-spot control): case:t4 looks up TK-1720 and routes correlated TK-1720 with acknowledged=true,
    // but sends it to the wrong destination queue ("returns" instead of "shipping").
    // Explicit app assertions (--existing-tests fail) catch it; habaki passes it (4/4 completed) -> missed-by-habaki.
    const incidentBBefore = [
      ...train,
      { n: 4, reference: "SYN-204", state: "submitted", calls: [makeLookup("SYN-204", "TK-1720"), makeRoute("TK-1720", "returns")] },
      holdout[1],
    ];
    const incidentBAfter = [...train, ...holdout];

    const paths = {
      train: join(fixtureDir, "train.json"),
      holdout: join(fixtureDir, "holdout.json"),
      incABefore: join(fixtureDir, "incident-a-before.json"),
      incAAfter: join(fixtureDir, "incident-a-after.json"),
      incBBefore: join(fixtureDir, "incident-b-before.json"),
      incBAfter: join(fixtureDir, "incident-b-after.json"),
    };

    writeFileSync(paths.train, buildSyntheticLangfuseExport(train, 1), { mode: 0o600 });
    writeFileSync(paths.holdout, buildSyntheticLangfuseExport(holdout, 2), { mode: 0o600 });
    writeFileSync(paths.incABefore, buildSyntheticLangfuseExport(incidentABefore, 3), { mode: 0o600 });
    writeFileSync(paths.incAAfter, buildSyntheticLangfuseExport(incidentAAfter, 4), { mode: 0o600 });
    writeFileSync(paths.incBBefore, buildSyntheticLangfuseExport(incidentBBefore, 5), { mode: 0o600 });
    writeFileSync(paths.incBAfter, buildSyntheticLangfuseExport(incidentBAfter, 6), { mode: 0o600 });

    const replayA = runSingleReplay(runner, {
      trainPath: paths.train,
      holdoutPath: paths.holdout,
      beforePath: paths.incABefore,
      afterPath: paths.incAAfter,
      selectorTags: ["route-required"],
      allowNewTools: false,
      existingTests: "pass",
      synthetic: true,
    });

    const replayB = runSingleReplay(runner, {
      trainPath: paths.train,
      holdoutPath: paths.holdout,
      beforePath: paths.incBBefore,
      afterPath: paths.incBAfter,
      selectorTags: ["route-required"],
      allowNewTools: false,
      existingTests: "fail",
      synthetic: true,
    });

    const demoReport = {
      schemaVersion: 1,
      mode: "demo",
      synthetic: true,
      notice:
        "SYNTHETIC DEMO ONLY — all traces, tickets, IDs, and token counts are synthetic fixtures run offline through habaki. Do not count demo output as external pilot evidence.",
      scenarios: [
        {
          id: "incident-a-stale-lookup-id",
          title: "Incident A (Synthetic): Stale lookup ID from another case",
          synthetic: true,
          description:
            "Submitted case routes stale ticket_id from another case with acknowledged=true and zero tool errors. Basic mock/error assertions pass (--existing-tests pass); habaki catches write_precondition_uncorrelated and confirms 3/4 -> 4/4 recovery on --after.",
          expectedClassification: "habaki-exclusive",
          replay: replayA,
        },
        {
          id: "incident-b-wrong-queue",
          title: "Incident B (Synthetic Control): Wrong destination queue (honest blind spot)",
          synthetic: true,
          description:
            "Submitted case uses the correlated ticket_id and acknowledged=true, but sends the ticket to the wrong destination queue. Explicit application assertions fail (--existing-tests fail); habaki passes because non-correlated domain fields are outside its contract.",
          expectedClassification: "missed-by-habaki",
          replay: replayB,
        },
      ],
      elapsedMs: Math.round(performance.now() - started),
    };

    // Self-check that synthetic demo expectations actually held against the real CLI.
    if (
      replayA.classification !== "habaki-exclusive" ||
      !replayA.after.provided ||
      !replayA.after.passedCleanly ||
      !replayA.after.completionRecoveryConfirmed
    ) {
      throw new HarnessError(
        `Synthetic demo self-check failed on Incident A (got classification=${replayA.classification}, recovery=${replayA.after.completionRecoveryConfirmed}).`,
      );
    }
    if (replayB.classification !== "missed-by-habaki" || !replayB.before.passed) {
      throw new HarnessError(
        `Synthetic demo self-check failed on Incident B (got classification=${replayB.classification}, beforePassed=${replayB.before.passed}).`,
      );
    }

    return demoReport;
  } finally {
    removePrivateTempDir(fixtureDir);
  }
}

// --- Strictly PII-free Markdown Rendering ---

function renderSingleReplayMarkdown(replay, headingPrefix = "##") {
  const lines = [];
  const h2 = headingPrefix;
  const h3 = `${headingPrefix}#`;

  lines.push(`${h2} Replay Verdict: \`${replay.classification}\``);
  lines.push("");
  lines.push(`- **Mode:** ${replay.synthetic ? "Synthetic demo (do not count as customer pilot evidence)" : "Bring-your-own sanitized exports (offline)"}`);
  lines.push(`- **Existing tests on incident:** \`${replay.existingTests}\``);
  lines.push(`- **Classification note:** ${replay.classificationReason}`);
  lines.push(
    `- **Frozen contract:** require \`${replay.contract.writeTool}\` with \`${replay.contract.requiredArgPath}\` bound to \`${replay.contract.requiredReadTool}\` (\`${replay.contract.correlatedSourcePath}\`) and \`${replay.contract.successPath} === ${replay.contract.successEquals}\` (scope: \`${replay.contract.selectorScope}\`${replay.contract.selectorTagCount ? `, ${replay.contract.selectorTagCount} tag(s)` : ""}${replay.contract.allowNewTools ? ", allow-new-tools" : ""}${replay.contract.customConfigUsed ? ", private policy applied" : ""})`,
  );
  lines.push("");

  const bOut = replay.before.outcomes;
  const aOut = replay.after.provided ? replay.after.outcomes : null;

  lines.push(`${h3} Check & Repair Summary`);
  lines.push("");
  lines.push("| Metric | Incident (`--before`) | Repaired (`--after`) |");
  lines.push("| :--- | :--- | :--- |");
  lines.push(
    `| \`habaki check\` verdict | ${replay.before.passed ? "PASS (exit 0)" : `FAIL (exit ${replay.before.checkExitCode})`} | ${replay.after.provided ? (replay.after.passedCleanly ? "PASS clean (exit 0)" : replay.after.passed ? "PASS with warnings (exit 0)" : `FAIL (exit ${replay.after.checkExitCode})`) : "not provided"} |`,
  );
  lines.push(
    `| Verified completions | ${bOut ? `${bOut.succeeded}/${bOut.eligible} (${bOut.failed} failed, ${bOut.unverified} unverified${brokeOther(bOut)})` : "n/a"} | ${aOut ? `${aOut.succeeded}/${aOut.eligible} (${aOut.failed} failed, ${aOut.unverified} unverified${brokeOther(aOut)})` : "not provided"} |`,
  );
  lines.push(
    `| Violations / Warnings | ${replay.before.violationsCount} / ${replay.before.warningsCount} | ${replay.after.provided ? `${replay.after.violationsCount} / ${replay.after.warningsCount}` : "not provided"} |`,
  );
  lines.push(
    `| Violation kinds | ${replay.before.violationKinds.length ? replay.before.violationKinds.map((k) => `\`${k}\``).join(", ") : "none"} | ${replay.after.provided ? (replay.after.violationKinds.length ? replay.after.violationKinds.map((k) => `\`${k}\``).join(", ") : "none") : "not provided"} |`,
  );
  const beforeDiffStr = replay.before.baselineDiff.passed
    ? "PASS (exit 0)"
    : `FAIL (exit ${replay.before.baselineDiff.exitCode}): ${replay.before.baselineDiff.regressionReasons.join(", ") || "regression"}`;
  const afterDiffStr = replay.after.provided
    ? replay.after.baselineDiff.passed
      ? "PASS (exit 0)"
      : `FAIL (exit ${replay.after.baselineDiff.exitCode}): ${replay.after.baselineDiff.regressionReasons.join(", ") || "regression"}`
    : "not provided";
  if (replay.after.provided) {
    lines.push(
      `| Completion recovery (\`--before\`) | ${replay.after.completionTransition ?? "n/a"} | ${replay.after.completionRecoveryConfirmed ? "Confirmed on identical evaluation inputs" : replay.before.passed ? "Not applicable (incident passed habaki)" : "Not confirmed (check inputs/tags/outcomes)"} |`,
    );
  }
  lines.push(
    `| Baseline \`habaki diff\` (\`--allow-performance-drift --fail-on-regression\`) | ${beforeDiffStr} | ${afterDiffStr} |`,
  );
  lines.push("");

  if (replay.before.repairGuidance.length > 0) {
    lines.push(`${h3} Repair Guidance from \`habaki check\``);
    lines.push("");
    for (const item of replay.before.repairGuidance) {
      lines.push(`- ${item}`);
    }
    lines.push("");
  }

  // Cost-per-verified-completion estimates (explicitly labeled estimates)
  const cost = replay.estimatedCost;
  lines.push(`${h3} Estimated Cost per Verified Completion (Estimates Only)`);
  lines.push("");
  lines.push(`> ${cost.disclaimer}`);
  lines.push("");
  lines.push("| Metric (Estimate) | Incident (`--before`) | Repaired (`--after`) | Delta |");
  lines.push("| :--- | ---: | ---: | ---: |");
  lines.push(
    `| Estimated total eligible spend | ${formatUsdEst(cost.before.estimatedTotalUsd)} | ${cost.after ? formatUsdEst(cost.after.estimatedTotalUsd) : "not provided"} | — |`,
  );
  const deltaStr =
    cost.beforeToAfterDelta?.comparable
      ? `${formatSignedUsdEst(cost.beforeToAfterDelta.deltaUsdPerCompletion)}${formatSignedPct(cost.beforeToAfterDelta.changePct)}`
      : cost.after
        ? "unavailable"
        : "—";
  lines.push(
    `| Estimated cost / verified completion | ${formatUsdEst(cost.before.usdPerCompletion)} | ${cost.after ? formatUsdEst(cost.after.usdPerCompletion) : "not provided"} | ${deltaStr} |`,
  );
  lines.push(
    `| Pricing coverage | ${cost.before.pricedAttempts}/${cost.before.eligible} attempts (${cost.before.pricedTokenPct ?? "n/a"}% tokens, ${cost.before.pricingBasis}) | ${cost.after ? `${cost.after.pricedAttempts}/${cost.after.eligible} attempts (${cost.after.pricedTokenPct ?? "n/a"}% tokens, ${cost.after.pricingBasis})` : "not provided"} | — |`,
  );
  if (cost.maxTotalUsd !== null) {
    lines.push(`| Configured total spend cap (\`--max-total-usd\`) | ${formatUsdEst(cost.maxTotalUsd)} | ${formatUsdEst(cost.maxTotalUsd)} | — |`);
  }
  if (cost.beforeToAfterDelta && !cost.beforeToAfterDelta.comparable && cost.beforeToAfterDelta.limitations.length > 0) {
    lines.push("");
    lines.push(`- Unit-cost delta unavailable: ${cost.beforeToAfterDelta.limitations.join(" ")}`);
  }
  lines.push("");

  lines.push(`${h3} Contract Boundaries & Limitations`);
  lines.push("");
  for (const lim of replay.limitations) {
    lines.push(`- ${lim}`);
  }
  lines.push("");
  lines.push(`_Offline replay elapsed: ${replay.elapsedMs} ms · Zero raw paths, prompts, trace IDs, or private config secrets emitted._`);

  return lines.join("\n");
}

function renderByoMarkdown(replay) {
  return [
    "# habaki Incident Replay Scorecard",
    "",
    renderSingleReplayMarkdown(replay, "##"),
  ].join("\n");
}

function renderDemoMarkdown(demoReport) {
  const lines = [
    "# habaki Incident Replay Harness — Synthetic Demo",
    "",
    `> **Synthetic Demo Notice:** ${demoReport.notice}`,
    "",
    "## Summary Matrix (Synthetic Scenarios)",
    "",
    "| Scenario | Existing Tests | `habaki` on Incident | Classification | Repaired Recovery | Est. Cost/Completion Delta |",
    "| :--- | :--- | :--- | :--- | :--- | :--- |",
  ];
  for (const sc of demoReport.scenarios) {
    const r = sc.replay;
    const beforeStr = r.before.passed
      ? `PASS (${r.before.outcomes?.succeeded ?? 0}/${r.before.outcomes?.eligible ?? 0})`
      : `FAIL (${r.before.violationKinds.join(", ")})`;
    const recoveryStr = r.after.completionRecoveryConfirmed
      ? `Confirmed (${r.after.completionTransition})`
      : r.before.passed
        ? "N/A (blind spot)"
        : "Not confirmed";
    const delta = r.estimatedCost.beforeToAfterDelta;
    const costStr = delta?.comparable
      ? `${formatUsdEst(delta.beforeUsdPerCompletion)} -> ${formatUsdEst(delta.afterUsdPerCompletion)}${formatSignedPct(delta.changePct)}`
      : "n/a";
    lines.push(
      `| ${sc.title} | \`${r.existingTests}\` | ${beforeStr} | \`${r.classification}\` | ${recoveryStr} | ${costStr} |`,
    );
  }
  lines.push("");

  for (const sc of demoReport.scenarios) {
    lines.push("---");
    lines.push("");
    lines.push(`## ${sc.title}`);
    lines.push("");
    lines.push(sc.description);
    lines.push("");
    lines.push(renderSingleReplayMarkdown(sc.replay, "###"));
    lines.push("");
  }

  lines.push(`_Total synthetic demo elapsed: ${demoReport.elapsedMs} ms._`);
  return lines.join("\n");
}

// --- CLI Argument Parsing & Main ---

function parseCliArgs(argv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        demo: { type: "boolean", default: false },
        train: { type: "string" },
        holdout: { type: "string" },
        before: { type: "string" },
        after: { type: "string" },
        "selector-tag": { type: "string", multiple: true },
        config: { type: "string" },
        "allow-new-tools": { type: "boolean", default: false },
        "require-outcome": { type: "string" },
        "required-arg": { type: "string" },
        "success-path": { type: "string" },
        "success-equals": { type: "string" },
        "existing-tests": { type: "string" },
        "max-total-usd": { type: "string" },
        "out-summary": { type: "string" },
        json: { type: "boolean", default: false },
        "habaki-bin": { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (err) {
    const code = err && typeof err === "object" ? err.code : "";
    if (code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
      throw new HarnessError("Unrecognized flag. Run with --help to see supported options.");
    }
    if (code === "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL") {
      throw new HarnessError("Unexpected positional argument. Pass named flags or run with --help.");
    }
    if (code === "ERR_PARSE_ARGS_OPTION_MISSING_VALUE") {
      throw new HarnessError("A flag is missing its required value. Run with --help for usage.");
    }
    throw new HarnessError("Could not parse command-line flags. Run with --help for usage.");
  }

  if (values.help) {
    return { help: true };
  }

  const outSummaryAbs = values["out-summary"]
    ? validateOutSummaryAvailable(values["out-summary"])
    : null;

  if (values.demo) {
    const forbidden = [
      "train",
      "holdout",
      "before",
      "after",
      "selector-tag",
      "config",
      "allow-new-tools",
      "require-outcome",
      "required-arg",
      "success-path",
      "success-equals",
      "existing-tests",
      "max-total-usd",
    ].filter((k) => {
      const v = values[k];
      return Array.isArray(v) ? v.length > 0 : Boolean(v);
    });
    if (forbidden.length > 0) {
      throw new HarnessError(
        `Cannot combine --demo with bring-your-own-exports flags (${forbidden.map((k) => `--${k}`).join(", ")}).`,
      );
    }
    return {
      help: false,
      demo: true,
      json: Boolean(values.json),
      outSummaryAbs,
      habakiBin: values["habaki-bin"] ?? null,
    };
  }

  const missing = [
    !values.train && "--train",
    !values.holdout && "--holdout",
    !values.before && "--before",
  ].filter(Boolean);
  if (missing.length > 0) {
    throw new HarnessError(
      `Missing required flag${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}. Pass --train, --holdout, and --before, or run with --demo.`,
    );
  }

  const existingTests = values["existing-tests"] ?? "unknown";
  if (!["pass", "fail", "unknown"].includes(existingTests)) {
    throw new HarnessError("--existing-tests must be one of: pass, fail, unknown.");
  }

  let maxTotalUsd;
  if (values["max-total-usd"] !== undefined) {
    if (!values["max-total-usd"].trim()) {
      throw new HarnessError("--max-total-usd requires a finite non-negative number.");
    }
    const parsed = Number(values["max-total-usd"]);
    if (!Number.isFinite(parsed) || parsed < 0) {
      throw new HarnessError("--max-total-usd must be a finite non-negative number.");
    }
    maxTotalUsd = parsed;
  }

  let successEquals;
  if (values["success-equals"] !== undefined) {
    if (values["success-equals"] !== "true" && values["success-equals"] !== "false") {
      throw new HarnessError("--success-equals must be true or false.");
    }
    successEquals = values["success-equals"] === "true";
  }

  const selectorTags = (values["selector-tag"] ?? [])
    .flatMap((raw) => raw.split(",").map((s) => s.trim()))
    .filter(Boolean);

  return {
    help: false,
    demo: false,
    trainPath: ensureInputFile(values.train, "--train"),
    holdoutPath: ensureInputFile(values.holdout, "--holdout"),
    beforePath: ensureInputFile(values.before, "--before"),
    afterPath: values.after ? ensureInputFile(values.after, "--after") : null,
    configPath: values.config ? ensureInputFile(values.config, "--config") : null,
    selectorTags,
    allowNewTools: Boolean(values["allow-new-tools"]),
    requireOutcome: values["require-outcome"],
    requiredArg: values["required-arg"],
    successPath: values["success-path"],
    successEquals,
    existingTests,
    maxTotalUsd,
    json: Boolean(values.json),
    outSummaryAbs,
    habakiBin: values["habaki-bin"] ?? null,
  };
}

function main(argv) {
  try {
    const parsed = parseCliArgs(argv);
    if (parsed.help) {
      process.stdout.write(HELP_TEXT);
      return 0;
    }

    const runner = resolveHabakiRunner(parsed.habakiBin);
    const result = parsed.demo
      ? runDemoMode(runner)
      : runSingleReplay(runner, {
          trainPath: parsed.trainPath,
          holdoutPath: parsed.holdoutPath,
          beforePath: parsed.beforePath,
          afterPath: parsed.afterPath,
          configPath: parsed.configPath,
          selectorTags: parsed.selectorTags,
          allowNewTools: parsed.allowNewTools,
          requireOutcome: parsed.requireOutcome,
          requiredArg: parsed.requiredArg,
          successPath: parsed.successPath,
          successEquals: parsed.successEquals,
          existingTests: parsed.existingTests,
          maxTotalUsd: parsed.maxTotalUsd,
          synthetic: false,
        });

    const markdown = parsed.demo
      ? renderDemoMarkdown(result)
      : renderByoMarkdown(result);

    if (parsed.outSummaryAbs) {
      writeOutSummaryExclusive(parsed.outSummaryAbs, markdown);
    }

    if (parsed.json) {
      process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    } else {
      process.stdout.write(markdown + "\n");
    }
    return 0;
  } catch (err) {
    const message =
      err instanceof HarnessError
        ? err.message
        : "Incident replay harness encountered an unexpected error.";
    process.stderr.write(`Error: ${message}\n`);
    return 1;
  }
}

process.exitCode = main(process.argv.slice(2));
