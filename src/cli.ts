#!/usr/bin/env node
import { compareCaseValues, withEarlierAnswers } from "./analyze/case-values.js";
import { describeSavedValues, listCases, withValueNote } from "./emit/case-values.js";
import { describeError, plural } from "./messages.js";
import { ciLog, githubLogText, markdownCode, printableLines } from "./safe-text.js";
import { describeListSource, describeOtherFailures } from "./emit/plain-english.js";
import { checkShareOptions, checkSourceOptions, oldNodeWarning, parseExpectedValue } from "./cli-options.js";
import { fitTerminal, isPrivateTerminal, print } from "./terminal.js";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, statSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkCommand, helpFooter, MISSING_TRACE_HELP, PROTECT_GOOD, RECORD_GOOD, recordCandidate, REVIEW_FOLDER } from "./next-steps.js";
import { parseCommandArgs, unknownCommandMessage } from "./cli-args.js";
import { isStreamPath, writePrivateFile, writePrivateJson } from "./private-file.js";
import { HABAKI_VERSION } from "./version.js";
import { describeConfigProblem, loadMcpCatalog, readHabakiConfig, resolveHabakiConfig, type HabakiConfig } from "./config.js";
import { TraceDepthError } from "./ingest/depth.js";
import { isTooLarge, loadTracesFromFile, OBSERVATION_IDS_ONLY, parseTraceText, traceErrorPlace } from "./ingest/file.js";
import {
  loadTracesFromCursor,
  loadTracesFromGeminiCli,
  loadTracesFromOpenCode,
} from "./ingest/extra-local-agents.js";
import {
  loadTracesFromAntigravity,
  loadTracesFromFactoryDroid,
} from "./ingest/factory-antigravity.js";
import { loadTracesFromClaudeCode, loadTracesFromCodex } from "./ingest/local-agents.js";
import { loadTracesFromAllLocalAgents, parseLocalAgentList } from "./ingest/local-all.js";
import { labelCases, type CaseLabelNotes } from "./analyze/case-names.js";
import { attachEfficiency, compareEfficiency } from "./analyze/efficiency.js";
import { formatPricingCoverage, pricedTokenPct } from "./analyze/cost.js";
import { loadPriceRules } from "./analyze/prices.js";
import { successTextProblem } from "./analyze/success-text.js";
import { ScanPrivacySession, sharedReportField } from "./analyze/redact.js";
import { weeklyLoadOptions } from "./ingest/weekly.js";
import { fetchTracesFromLangfuse } from "./ingest/langfuse.js";
import type { ScanSource } from "./ir/workflow.js";
import { describeAcceptedCalls, markAcceptedCalls } from "./analyze/accepted-calls.js";
import {
  compareHistory, createSnapshot, historyDirectory, historyKey, readSnapshots,
  saveSnapshot, snapshotSummary, splitWeeks, WEEK_MS, type HistoryReport,
} from "./analyze/history.js";
import { formatHistory, formatSnapshotList, renderHistoryHtml } from "./emit/history.js";
import { analyzeTraces, analyzeTracesWithDrilldown } from "./analyze/pipeline.js";
import { checkTracesAgainstContract, formatCheckReport, markAllowedRetries } from "./analyze/check.js";
import { openHtmlFileInBrowser, renderCheckHtmlReport, writeCheckHtmlReport } from "./emit/check-html.js";
import { formatCheckMarkdown, formatCheckPrompt, formatPrComment, sameEvaluationCases, sanitizeDiffRegressionReason } from "./emit/repair.js";
import { ContractVersionError, type BehavioralContractFile, type CheckCaseDetail, type CheckReport } from "./ir/contract.js";
import type { NormalizedTrace } from "./ir/trace.js";
import { formatDoctorReport, runDoctorCheck } from "./analyze/doctor.js";
import { formatLocateResult, locateTraceEvents } from "./analyze/locate.js";
import { lookBack } from "./analyze/look-back.js";
import { formatLookBack } from "./emit/look-back.js";
import { runInteractivePostScanMenu } from "./cli-interactive.js";
import {
  auditCatalogFile,
  auditLiveMcpHttp,
  auditLiveMcpStdio,
  formatSchemaAuditMarkdown,
  formatSchemaAuditText,
  readSchemaAuditReport,
  writeSchemaAuditReport,
  type SchemaAuditGrade,
  type SchemaAuditReport,
} from "./analyze/schema-audit.js";
import {
  findCluster,
  formatCliBrief,
  formatClusterInspect,
  formatFirstRun,
  formatNoSessions,
  formatScanSummary,
  readScanReport,
  writeScanReport,
} from "./emit/report.js";
import {
  buildComplianceEvidencePack,
  formatComplianceMarkdown,
  formatComplianceText,
  writeComplianceBundle,
} from "./emit/compliance.js";
import { buildInitConfig, writeInitConfig } from "./emit/init-config.js";
import { formatPresetList, parsePresetNames, type PolicyPresetName } from "./presets.js";
import {
  compileClusterBlueprintBundle,
  writeBlueprintBundle,
  type BlueprintFormat,
} from "./emit/compile.js";
import { buildContractFileFromReport, readContractFile, writeContractFile } from "./emit/contract.js";
import { diffScanReports, formatReportDiff, type ReportDiff } from "./emit/diff.js";
import { writeHtmlReport } from "./emit/html.js";
import { runMcpStdioServer } from "./mcp/server.js";
import { handleProtect } from "./protect/command.js";
import { runShowcase } from "./protect/showcase.js";
import { CAPTURE_HELP, handleCapture } from "./capture/command.js";
import { DRILL_HELP, handleDrill } from "./drill/command.js";
import { SHARE_HELP, handleShare } from "./emit/share-command.js";
import {
  badgeMarkdownSnippet,
  renderBadgeSvg,
  renderShareSvgCard,
  renderShareTerminalCard,
  writeSafeTextFile,
  type ShareCardInput,
  type ShareCardTheme,
} from "./emit/share-card.js";

const VERSION = HABAKI_VERSION;

/** Scans at least this large get a notice when progress can't be drawn. */
const SLOW_SCAN_SESSIONS = 200;

export const HELP_TEXT = `habaki v${VERSION}: turn AI agent traces into regression tests
Learn one required action from known-good runs, check each candidate, compare the results.
Runs offline on exported traces. Your original files stay unchanged.

Quick start ("npm run eval" stands for your own command, with mocked tools)
  habaki showcase                                 See habaki catch four broken runs
  ${RECORD_GOOD}
  ${PROTECT_GOOD}
  ${recordCandidate()}
  ${checkCommand()}

Protect, check, diff
  protect        Review one required action against independent eval cases
  check          Check new traces against a contract (add --baseline for a single-command gate)
  diff           Compare two scan reports for completion, cost, or safety regressions
  rebaseline     Refresh baseline.json after verifying candidate traces pass the contract
  drill          Lose an action's reply on purpose and see whether the agent does it twice
  capture        Capture OTLP traces offline via a loopback receiver while running a command

Scan & Configure
  scan           Analyze local coding agents, OTLP/Langfuse exports, or trace files
  html           Create an HTML report from a saved JSON scan report
  share          Generate terminal cards, 1200×630 social SVGs and README badges without raw prompts
  demo           Analyze bundled sample sessions
  showcase       See agent failures that raise no error, on a sample ticket desk
  doctor         Check which local coding agents & config files habaki detects
  init           Generate a starter habaki.config.json tool policy & pricing file
  contract       Generate rules for future tool calls from a baseline scan

Other tools
  inspect        Show workflow steps, input sources, and estimated time savings
  locate         Find the session and turn for an error, truncated output, or security finding
  history        Compare local snapshots of spend, tokens, tools and findings
  schema-audit   Check MCP, OpenAI, or Anthropic tool definitions for size and safety annotations
  blueprint      Compile a repeating workflow into TypeScript, Python, or MCP code
  mcp            Start a read-only MCP server over standard input and output

Run "habaki" alone to scan the last 14 days of local sessions and generate HTML ("habaki --open"
also opens it). Run "habaki <command> --help" for command flags and examples.
`;

export const COMMAND_HELP: Record<string, string> = {
  scan: `habaki scan: Analyze agent sessions or exported traces in memory

Examples:
  habaki scan --open                                  Scan all installed local agents and open the HTML report
  habaki scan --claude-code --sessions-dir ~/.claude  Scan one agent or custom profile folder
  habaki scan --file ./traces.json --offline --html ./report.html
  habaki scan --weekly --open                         Compare the last 7 days with the prior 7
  habaki scan --snapshot                              Save a local baseline and show changes
  habaki scan --verbose                               Show detailed scan results

Sources (pick at most one; defaults to --local --since 14d):
  --local                      Look for sessions from supported agents (Claude Code, Codex, Factory Droid,
                               Antigravity, Gemini CLI, OpenCode, Cursor)
  --agents <a1,a2>             (--local) Limit to specific agents (e.g. claude-code,factory-droid)
  --claude-code | --codex | --factory-droid | --antigravity | --gemini-cli | --opencode | --cursor
                               Scan one agent (--droid is short for --factory-droid)
  --sessions-dir <path>        Override profile root, sessions dir, or single trace file
  --file <path|->              Trace file or directory (OTLP, OpenInference, LangSmith, Langfuse, local)
  --langfuse                   Fetch traces using LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY
                               (LANGFUSE_BASE_URL defaults to https://cloud.langfuse.com)

Filters & Output:
  --since <window|iso>         Lookback window (e.g. 14d, 48h, or ISO-8601)
  --limit <n>                  Max sessions per window (default: 1500 for local agents, 50 for Langfuse)
  --all                        Scan all local sessions in window without a session cap
  --match <substr>             Filter local sessions by prompt, title, or project hint
  --session-id <id1,id2>       Filter to specific session IDs
  --tags <t1,t2>               (--langfuse) Only traces with these tags
  --environment <name>         (--langfuse) Only traces from this environment
  --name <trace-name>          (--langfuse) Only traces with this name
  --allow-insecure-http        (--langfuse) Allow an http:// host other than localhost
  --config <path>              Tool policy & pricing config (auto-loads ./habaki.config.json)
  --contract <path>            Measure cost per completion with a reviewed v2 contract
  --baseline <path>            With --contract, save what each case sent as fingerprints, so that habaki diff
                               can compare it with this baseline.json
  --prices <path>              Override built-in rates with Agent Telemetry prices.json (repeatable)
  --no-config                  Skip automatic config and price file discovery
  --mcp-catalog <path>         Optional MCP tools/list JSON for advisory hints
  --weekly                     Compare two 7-day windows by session start, report latest week
  --snapshot                   Save aggregate history locally (with --weekly, latest week only)
  --history-dir <dir>          Override snapshot storage location (requires --snapshot)
  --out <path>                 Save the scan report as JSON
  --html <path>                Save a standalone HTML report
  --open                       Launch the generated HTML report in your browser
  --share                      Also print a share card without raw prompts, trace IDs or file paths
  --share-svg <path>           Write a standalone 1200×630 social card SVG (0600)
  --badge <path>               Write a shields-style flat SVG badge (0600)
  --theme <light|dark>         Social card SVG theme (default: light)
  --force                      Allow --share-svg/--badge to overwrite an existing regular file
  --interactive                Show interactive post-scan action menu in a TTY
  --no-interactive             Skip the interactive menu on bare "habaki"
  --verbose                    Show detailed tables for tools, findings, and workflows
  --offline                    Use local sources only
  --min-runs <n>               Minimum traces per workflow group (default: 3)
  --cluster-threshold <f>      Clustering distance threshold in [0, 1] (default: 0.35)
  --include-trace-ids          Include raw trace IDs in report JSON
  --no-color                   Disable ANSI terminal colors
`,
  history: `habaki history: Compare saved scans offline

Examples:
  habaki scan --snapshot --since 7d       Save a compact snapshot after each scan
  habaki history                          Compare the latest matching pair
  habaki history --list                   List snapshot IDs in chronological order
  habaki history --from <id> --to <id> --open

Options:
  --from <id>                  Baseline (default: previous matching scan)
  --to <id>                    Current (default: latest scan)
  --list                       List snapshots without comparing them
  --format text|json           Print the comparison or list (default: text)
  --html <path>                Write a standalone offline comparison
  --open                       Open the comparison in your browser
  --history-dir <dir>          Override snapshot storage location

The default directory is $XDG_STATE_HOME/habaki/history or ~/.local/state/habaki/history.
Only matching sources, filters, windows and limits are compared. For an immediate
week-over-week comparison without saving snapshots, use habaki scan --weekly.
`,
  doctor: `habaki doctor: Check installed local coding agents & workspace config (offline)

Examples:
  habaki doctor                   Check all 7 supported local agents and ./habaki.config.json
  habaki doctor --since 30d       Count sessions across the last 30 days

Options:
  --since <window>             Lookback window for session count (default: 14d)
  --no-color                   Disable ANSI terminal colors
`,
  demo: `habaki demo: Try habaki on bundled sample traces (no local logs needed)

Examples:
  habaki demo --open                       Open the sample report in your browser
  habaki demo --out /tmp/demo.json         Also save the JSON report
  habaki demo --verbose                    Show detailed results

Options:
  --open                       Open the generated demo HTML report in your browser
  --html <path>                Custom output path for HTML report
  --out <path>                 Also save a JSON report
  --verbose                    Print detailed results
  --no-color                   Disable ANSI terminal colors
`,
  locate: `habaki locate: Jump to the exact local session & turn for a finding (stdout-only)

Results include local paths and session IDs. They print to standard output only.

Examples:
  habaki locate --truncated --tool Bash               Find where Bash outputs were clipped
  habaki locate --finding jq_env_or_file_access       Locate a specific security finding
  habaki locate --error timeout --tool run_command    Find commands that timed out
  habaki locate --claude-code --finding any           Limit lookup to one agent
  habaki locate --actions --file traces.json          Find runs worth reading before you have a rule

Filters (pick at least one):
  --finding <kind|any>         Security finding kind (or "any")
  --tool <key>                 Tool name (exact or substring)
  --error <class|any>          Error class (timeout, validation, http_401, any, ...)
  --truncated                  Only steps whose output hit a truncation limit
  --actions                    Runs that may have skipped or repeated an action or made up an ID. Needs --file, no rule
  --max <n>                    Max matches printed (default: 25, or 10 with --actions)

Source Flags:
  --local | --agents <list> | --claude-code | --codex | --factory-droid (or --droid) | --antigravity
  --gemini-cli | --opencode | --cursor | --file <path> | --sessions-dir <path>
  --since <window> | --limit <n> | --match <substr> | --session-id <ids>

Other options:
  --config <path>              Tool policy config (auto-loads ./habaki.config.json)
  --no-config                  Skip automatic config discovery
  --offline                    Accepted for consistency. This command never uses the network
  --no-color                   Disable ANSI terminal colors
`,
  "schema-audit": `habaki schema-audit: Grade MCP / OpenAI / Anthropic tool schemas (A–F)

Estimate tokens per turn and check for missing safety annotations and unrestricted inputs.
The audit reads tool definitions without calling the listed tools.

Examples:
  habaki schema-audit --offline --mcp-cmd "habaki mcp"
  habaki schema-audit --catalog ./tools-list.json --fail-below B
  habaki schema-audit --mcp-url https://mcp.example.com/mcp --format markdown

Options:
  --catalog <path>             Path to MCP tools/list, OpenAI, or Anthropic schema JSON
  --mcp-cmd <command>          Spawn a stdio MCP server and call initialize + tools/list only
  --mcp-url <https://...>      Read the tool list from an MCP server over HTTPS
  --mcp-arg <arg>              Append an argument to --mcp-cmd (repeatable)
  --save-tools <path>          Save the server's tools/list reply, for drill. Needs --mcp-cmd or --mcp-url
  --allow-insecure-http        Allow an http:// --mcp-url on a host other than localhost
  --offline                    Disable --mcp-url. A command started by --mcp-cmd can still use the network.
  --input-rate-per-1m <usd>    Input token rate per 1M tokens for cost projection (default: 3.00)
  --format <text|json|markdown>  Output format (default: text)
  --fail-below <A|B|C|D|F>     Exit 1 in CI if grade falls below threshold
  --out <path>                 Write report to file
  --share                      Also print a share card without raw prompts, trace IDs or file paths
  --share-svg <path>           Write a standalone 1200×630 social card SVG (0600)
  --badge <path>               Write a shields-style flat SVG badge (0600)
  --theme <light|dark>         Social card SVG theme (default: light)
  --force                      Allow --share-svg/--badge to overwrite an existing regular file
  --no-color                   Disable ANSI terminal colors
`,
  compliance: `habaki compliance: Export evidence for SOC 2 and ISO 42001 reviews

Map scan results to SOC 2 controls and export custom tests for Vanta or Drata.
A qualified auditor must assess compliance.

Examples:
  habaki compliance --report ./report.json --out ./evidence --org "Acme Engineering"
  habaki compliance --report ./report.json --contract ./contracts.schema.json --fail-on-fail

Options:
  --report <path>              Scan report JSON (required)
  --contract <path>            Optional contracts.schema.json for CC8.1 CI coverage
  --schema-audit <path>        Include tool schema findings from a JSON audit
  --config <path>              Tool policy config (auto-loads ./habaki.config.json)
  --no-config                  Skip automatic config discovery
  --org <name>                 Organization display label (default: Organization)
  --format <all|md|vanta|json> Output formats (default: all when --out is set)
  --fail-on-fail               Exit 1 if any compliance control evaluates to FAIL
  --out <dir|file>             Output directory (or single file path)
`,
  init: `habaki init: Create or update habaki.config.json (tool policies & custom model pricing)

Examples:
  habaki init --preset auto --from-report ./report.json --out habaki.config.json
  habaki init --preset claude-code --merge habaki.config.json --from-report ./report.json --out habaki.config.json
  habaki init --list-presets

Options:
  --preset <name|auto>         Comma-separated starter preset(s) or "auto"
  --from-report <path>         Seed observed tools and unpriced model hints from a scan report
                               (--report is accepted too)
  --merge <path>               Merge into an existing habaki.config.json without losing custom rates/policies
  --out <path>                 New config path (default: habaki.config.json). Use --merge to update in place.
  --list-presets               List all built-in starter policy presets
`,
  inspect: `habaki inspect: Show a workflow’s steps, input sources, and estimated time savings

Example:
  habaki inspect c_a4f9b2c1 --report ./report.json

Usage:
  habaki inspect <cluster-id> --report <report.json>
`,
  blueprint: `habaki blueprint: Compile a repeatable workflow into TypeScript, Python & MCP code

Example:
  habaki blueprint c_a4f9b2c1 --report ./report.json --out ./workflows/pr-triage --name triage_prs

Options:
  --report <path>              scan report JSON containing the cluster (required)
  --out <dir>                  Output directory for generated code (required)
  --name <fn_name>             Optional function/tool name override
  --format <all|md|ts|py|mcp|manifest>  Output formats (default: all)
`,
  contract: `habaki contract: Generate a workflow contract from a baseline scan

Examples:
  habaki contract --report ./report.json --config habaki.config.json --out contracts.schema.json
  habaki contract <clusterId> --report ./report.json --selector-tag pr-triage \\
    --require-outcome mcp__slack__post_message --required-arg issue_id --success-path '$.ok'

Options:
  --report <path>              Baseline scan report JSON (required)
  --config <path>              Optional habaki.config.json policy file
  --no-config                  Skip automatic config discovery
  --out <path>                 Destination (default: contracts.schema.json). Replaces an existing file
  --byte-headroom <f>          Output size warning multiplier (default: 1.5)
  --latency-headroom <f>       Duration warning multiplier (default: 1.5)
  --selector-tag <t1,t2>       Apply the contract to traces with any of these tags
  --allow-new-tools            Warn instead of fail on new tools outside baseline

Optional outcome for one cluster (choose --selector-tag or --all-traces):
  --require-outcome <tool>     Require exactly one acknowledged call per selected trace
  --required-arg <field>       Argument bound to a preceding read, e.g. issue_id
  --success-path <path>        Boolean or status field in the tool result, e.g. $.ok or $.status
  --success-equals <val>       Expected boolean (true/false) or safe status token (default: true)
  --success-present <path>     Opt-in: accept any ID or similar value at <path>, e.g. $.id, a row count
                               above 0 or a success code. Never text
  --success-text <wording>     Opt-in: the reply is text and must read like this, e.g. 'Ticket # assigned'.
                               # is a number but not 0, or an ID, * one changing word, ... any ending
  --success-arg <field>        Opt-in: the reply shows this argument's value at --success-path, for
                               tools that send the changed record back
  --refused-path <path>        Opt-in: don't count calls whose reply says they were refused before
                               they ran, e.g. $.refused. Never use a field that a timeout can set
  --refused-equals <val>       Value that means refused: true, false or a status token (default: true)
  --allow-older-lookup         Opt-in: accept a write on any record the run looked up earlier, not
                               only the latest, even if the run's input names another
  --forbid-tag <t1,t2>         Assert zero calls to the protected write on traces with these tags
  --forbid-excluded            Assert zero calls to the protected write on all excluded traces
  --all-traces                 Include every trace in scope, even those with no calls
`,
  protect: `habaki protect: Review one required action offline

  habaki protect --demo
  habaki protect --demo --html skipped-post.html

The demo infers a rule from bundled synthetic PR triage cases, catches a
skipped Slack post and verifies the fix against the same rule. It never
prompts, reads user inputs or saves a review. Optional --html writes the
failing scan to a new local HTML file. Run the demo separately from review.

Check whether your workflow fits, without saving anything
  habaki protect --diagnose --file train.json [--holdout holdout.json] [--format json]

Prints a checklist, a verdict and one next step. Accepts the scope, rule and policy
flags below. Read-only and offline. Never prompts, writes --out, or prints names, IDs,
paths or values from your exports and policy.
  Exit 0  eligible. Review and approve the rule next
  Exit 1  needs_flags or unsupported (details on stdout), or invalid flags (stderr)

Review your own exports
  habaki protect --file traces.json --out ./review
  habaki protect --file train.json --holdout holdout.json --out ./review

Supply at least four independent known-good runs in one file (auto-splits ~25% as
holdout), or supply separate --file (3+) and --holdout (1+) JSON/JSONL exports
(Langfuse, OTLP resourceSpans, OpenInference, Phoenix or LangSmith, not a scan report).
In a terminal, habaki guides you through ambiguous scopes, write tools, and receipts.
No recorded calls or CI commands are run.

The plain rule comes first: the action runs exactly once in every eligible trace, and its
reply shows no failure. It doesn't see a wrong ID, a wrong amount or a skipped lookup. Add
--id-seen-earlier to also find a made-up ID, or --check-lookup for the stricter rule.

  --file <path>                Export file (required; auto-splits holdout when >=4 runs)
  --holdout <path>             Optional independent validation export file
  --out <dir>                  New directory for contract.json, baseline.json and ci.sh (default: ./review)
  --all-traces                 Require the action across the whole suite (default)
  --selector-tag <t1,t2>       Instead, require any of these static tags for eligibility
  --forbid-tag <t1,t2>         Assert zero calls to the write on traces with these tags (e.g. draft)
  --forbid-excluded            Assert zero calls to the write on every trace outside --selector-tag
  --require-outcome <tool>     Select the write tool by canonical name
  --required-arg <field>       Name the copied argument to call the ID, e.g. issue_id
  --success-path <path>        Choose a boolean or status field in the write response, e.g. '$.ok'
  --success-equals <val>       Expected boolean (true/false) or status token (e.g. created, succeeded)
  --success-present <path>     Opt-in: accept any ID or similar value at <path>, e.g. '$.id', a row count
                               above 0 or a success code. Never text, because an error is text too
  --success-text <wording>     Opt-in: the reply is text and must read like this, e.g. 'Ticket # assigned'.
                               # is a number but not 0, or an ID, * one changing word, ... any ending.
                               Add --success-path when the text is in a field
  --success-arg <field>        Opt-in: the reply shows this argument's value at --success-path, e.g.
                               '$.ticket.assignee_id' for assignee_id
  --refused-path <path>        Opt-in: don't count calls whose reply says they were refused before
                               they ran, e.g. '$.refused'. Needs --require-outcome. Never use a
                               field that a timeout or a failed write can set
  --refused-equals <val>       Value that means refused: true, false or a status token (default: true)
  --allow-older-lookup         Opt-in: accept a write on any record the run looked up earlier, not
                               only the latest, even if the run's input names another. Without it,
                               habaki reports such a run as "can't tell" unless the input names the
                               record that was used
  --id-seen-earlier            Opt-in, an extra check for the plain rule: the ID that the action sends
                               has to be somewhere earlier in the run. Finds a made-up ID, not a wrong
                               one that the run also shows
  --check-lookup               Opt-in, a stricter rule: the ID has to come from an earlier lookup, the
                               reply has to confirm success, and new tools and unsafe calls fail too.
                               It fits fewer agents and stops more runs that were right. The flags
                               for the ID, the reply, new tools and accepted calls turn it on too
  --fixed-arg <f1,f2>          Opt-in: these arguments of the write must have the value that every good
                               run sent, e.g. status. For a value that no correct run may change.
                               The rule then holds the value
  --accept-call <tool=kind>    Opt-in: accept one kind of call that the safety checks stop, for one
                               tool, e.g. bash=shell-operators. Kinds: shell-operators, localhost,
                               private-network, parent-path. Repeat it for each. The rule and every
                               check result show it. Common destructive commands, credential
                               files and cloud metadata addresses can't be accepted. habaki
                               doesn't know every dangerous command
  --show-case-names            Show every case name in results. Without it habaki shows names made of
                               everyday words, such as case:late-order, and hides the others.
                               An email address, a long number or a key stays hidden
  --show-names                 Show names of tools, fields and cases when protect stops, also in piped
                               output. For a script or a coding assistant that can't use a terminal
  --allow-new-tools            Warn instead of fail on every tool absent from training. Without it,
                               a new tool only warns if its name says that it reads, or if it was
                               used on another record that the agent had opened
  --strict                     Fail on every tool absent from training, unless your policy marks it
                               as verified and read-only, and on every repeated lookup. Accept no
                               other lookup than the one that the good runs used, and count calls that were turned down.
                               In the plain rule it only counts those calls. New tools need --check-lookup
  --config <path>              Apply this private tool policy explicitly
  --html <file.html>           Write a local visual inspection report (0600, refuses overwrite)
  --open                       Open the visual inspection report in your browser (uses a private temp file if --html is omitted)
  --offline --no-config        Defaults. Never auto-load local config or sessions
  --diagnose                   Preview eligibility only. --holdout is optional, --out is ignored
  --format <text|json>         Output format for --diagnose (default text)
  --approve                    Accept the displayed scope and rule without prompting

Without --approve, a terminal prompts interactively to resolve ambiguity and confirm
approval (default cancel). Pipes only preview.

After approval, check a candidate export and verify repairs on the same cases:
  habaki check --offline --no-config --format markdown \\
    --contract review/contract.json --file candidate.json [--html check.html --open]
`,
  check: `habaki check: Check evaluation traces against a workflow contract

Exits 1 on violations, unverified outcomes (such as timeouts or a missing acknowledgement),
baseline regressions (when --baseline is supplied), or if no traces match. Outcome rules include
selected traces with no tool calls. Latency, output size, and new tools that only read or
work on another record only warn by default.

Examples:
  habaki check --file candidate.json
  habaki check --contract review/contract.json --baseline review/baseline.json --file candidate.json --offline --no-config
  habaki check --contract review/contract.json --file candidate.json --offline --no-config --format pr-comment
  habaki check --contract review/contract.json --file candidate.json --offline --no-config --format prompt
  habaki check --contract review/contract.json --file repaired.json --before candidate.json --offline --no-config --format markdown
  habaki check --dir ./reviews --file candidate.json --offline --no-config
  habaki check --contract review/contract.json --file candidate.json --offline --no-config --open

Options:
  --contract <path>            Path to reviewed contract JSON. Without it and --dir, check uses
                               review/contract.json, with review/baseline.json and
                               --allow-performance-drift if that file is there. It takes settings
                               from review/habaki.config.json or --config only
  --dir <reviews-dir>          Check all subdirectories containing contract.json (and optional baseline.json)
  --baseline <path>            Compare against baseline.json in the same pass (unified check + diff gate)
  --max-total-usd <amount>     With --baseline (or --dir), exit 1 if total candidate spend exceeds budget
  --strict-values              With --baseline (or --dir), fail when a case sends another ID, amount, date
                               or choice than its saved good run. Without it that is a note
  --allow-performance-drift    With --baseline (or --dir), do not fail on tool latency or output size alone
  --file <path|->              Trace file to check (or pick one of the local sources below)
  --config <path>              Optional habaki.config.json
  --no-config                  Skip automatic local config discovery
  --allow-unverified           Warn instead of fail on unverified outcomes. Violations still fail,
                               and so does an ID from an earlier lookup (outcome_read_older), from one
                               that the input didn't ask for (outcome_read_other), or from nowhere
                               in the run (outcome_id_unseen), and a value in a form that may mean
                               another one (outcome_value_unclear). An earlier step that gave
                               no clear yes, such as an approval, fails too (outcome_step_unclear)
  --strict-warnings            Exit 1 on every warning, including drift. Overrides --allow-unverified
  --format <text|json|github|markdown|pr-comment|prompt>  Output format (default: text)
  --before <path>              Compare earlier runs against the same test (text, markdown, pr-comment, --html)
  --out <path>                 Save the check report as JSON. With --format json, prints one summary
                               line instead of the JSON
  --html <file.html>           Write a local visual timeline & failure debugger HTML (0600)
  --share                      Also print a share card without raw prompts, trace IDs or file paths
  --share-svg <path>           Write a standalone 1200×630 social card SVG (0600)
  --badge <path>               Write a shields-style flat SVG badge (0600)
  --theme <light|dark>         Social card SVG theme (default: light)
  --force                      Allow --html/--share-svg/--badge to overwrite an existing regular file (never symlinks)
  --open                       Open the visual HTML debugger in your browser (uses a private temp file if --html is omitted)
  --include-trace-ids          Include raw trace IDs in the report
  --offline                    Accepted for consistency. This command never uses the network

Check local coding-agent sessions instead of a file:
  --local | --agents <list> | --claude-code | --codex | --factory-droid (or --droid) | --antigravity
  --gemini-cli | --opencode | --cursor | --sessions-dir <path>
  --since <window> | --limit <n> | --match <substr> | --session-id <ids>
`,
  drill: DRILL_HELP,
  capture: CAPTURE_HELP,
  share: SHARE_HELP,
  rebaseline: `habaki rebaseline: Safely refresh baseline.json after verifying candidate traces pass

Verifies the evaluation traces against --contract first (refuses to baseline broken runs),
then writes baseline.json without raw prompts or trace IDs (0600, refuses symlinks, requires --force to overwrite).

Example:
  habaki rebaseline --contract review/contract.json --file evals.json --out review/baseline.json --offline --no-config --force

Options:
  --contract <path>            Path to reviewed contract JSON (required)
  --file <path>                Local JSON/JSONL evaluation export to verify and baseline (required)
  --out <path>                 Destination baseline.json path (required)
  --config <path>              Optional habaki.config.json policy file
  --no-config                  Skip automatic local config discovery
  --offline                    Run strictly offline (default)
  --allow-unverified           Allow unverified outcomes during baseline verification
  --strict-warnings            Require zero warnings before writing baseline
  --keep-values                Also keep the values of the baseline at --out, for a case with more than
                               one right answer
  --force                      Overwrite an existing regular baseline file (never symlinks)
`,
  showcase: `habaki showcase: See agent failures that raise no error, caught and fixed on sample data

Checks 8 synthetic ticket-routing runs in RAM: 4 failures (skipped write, wrong ID from another run,
write started 1 ms before the read finished, duplicate write), 2 that habaki can't tell (a timeout and
a reply of the wrong type), 1 clean pass and 1 draft that should do nothing. Then it checks a repaired
set (1/3 → 3/3).

Examples:
  habaki showcase                      Print the plain-English terminal walkthrough
  habaki showcase --open               Also launch the visual HTML timeline debugger
  habaki showcase --html demo.html     Save the visual HTML debugger to a local file

Options:
  --html <file.html>           Save the visual showcase debugger HTML (0600)
  --force                      Allow --html to overwrite an existing regular file (never symlinks)
  --open                       Open the visual showcase debugger in your browser
  --no-color                   Disable ANSI terminal colors
`,
  diff: `habaki diff: Compare two scan reports for regressions

Example:
  habaki diff baseline.json current.json --format markdown --fail-on-regression

Options:
  --format <text|markdown|json>  Output format (default: text)
  --fail-on-regression           Exit 1 on regressions, including cost per completion or priced session
  --strict-values                Count it as a regression when a case sends another ID, amount, date or
                                 choice than its saved good run. Without it that is a note
  --allow-performance-drift      With --fail-on-regression, do not fail on tool latency or output size alone
  --max-total-usd <amount>       Exit 1 if total candidate spend exceeds the budget or is unverified
  --out <path>                   Write diff output to file
`,
  html: `habaki html: Render a self-contained offline HTML report from an existing scan report JSON

Example:
  habaki html --report ./report.json --out ./report.html --open

Options:
  --report <path>              Input scan report JSON (required)
  --out <path>                 Destination HTML path (required)
  --open                       Launch the rendered HTML report in your default browser
`,
  mcp: `habaki mcp: Start a read-only MCP server over standard input and output

Exposes habaki_scan, habaki_inspect, habaki_blueprint, habaki_check, habaki_diff,
habaki_schema_audit, habaki_protect_diagnose, and habaki_doctor with
readOnlyHint: true, destructiveHint: false, openWorldHint: false.

Use the absolute path to the installed habaki executable in your MCP config.
  { "command": "/absolute/path/to/habaki", "args": ["mcp"] }
`,
};

function errorCode(error: unknown): string {
  return error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "";
}

function describeTraceLoadError(error: unknown, flag: string): Error {
  const place = traceErrorPlace(error);
  if (error instanceof TraceDepthError) return place ? new Error(`${error.message} The file is${place.replace(" (", " ").slice(0, -1)}.`) : error;
  const code = errorCode(error);
  const message = error instanceof Error ? error.message : "";
  if (code === "ENOENT") {
    return new Error(`Could not find ${flag}. ${MISSING_TRACE_HELP}`);
  }
  if (isTooLarge(error)) {
    return new Error(`${flag}${place} is too large. habaki can read files up to about 512 MB. Split it into smaller files, keep each run in one file, and pass the folder.`);
  }
  flag += place;
  if (code === "EACCES") {
    return new Error(`Permission denied reading ${flag}. Check local file permissions and try again.`);
  }
  if (message.startsWith("Invalid trace data at line")) {
    return new Error(`Invalid JSON or JSONL syntax in ${flag}. Provide valid JSON or one complete JSON object per line.`);
  }
  if (message.startsWith("Unrecognized evaluation record")) {
    return new Error(
      `Unrecognized evaluation record in ${flag}. Export Langfuse traces (with observations, even when []), OTLP resourceSpans, OpenInference, Phoenix or LangSmith JSON/JSONL.`,
    );
  }
  if (message.startsWith("Unsupported trace file format")) {
    return new Error(
      `Unsupported trace file format in ${flag}. Provide raw traces (Langfuse JSON/JSONL, OTLP resourceSpans, OpenInference, Phoenix or LangSmith), not a scan report or contract.`,
    );
  }
  if (message.startsWith("Incomplete Phoenix export")) {
    return new Error(
      `Incomplete Phoenix export in ${flag}. A next_cursor in it names a span that isn't in the file, so a page is missing or was cut. Save every page as one line of the same file. If you took runs out of the pages, tag the runs or save each job by itself instead. docs/traces/openinference.md shows how.`,
    );
  }
  if (message.startsWith("Invalid OTLP evaluation")) {
    return new Error(
      `Invalid OTLP trace structure in ${flag}. Check that resourceSpans, scopeSpans and spans are valid arrays with traceId and spanId.`,
    );
  }
  if (message.startsWith("Invalid normalized trace")) {
    return new Error(
      `Invalid normalized trace in ${flag}. Check agentSource, trace fields, step order, scopes and totals, or supply the original raw export.`,
    );
  }
  if (message.startsWith("Invalid observation. Its traceId conflicts")) {
    return new Error(
      `Conflicting observation traceId in ${flag}. Make each observation's traceId match its parent trace or omit it.`,
    );
  }
  if (message.startsWith(OBSERVATION_IDS_ONLY)) {
    return new Error(
      `The traces in ${flag} have only the IDs of their observations, so the tool calls are missing. This is Langfuse's list of traces. Export the observations instead: /api/public/v2/observations with fields=core,basic,io. docs/traces/langfuse.md has the command.`,
    );
  }
  if (message.startsWith("Invalid trace bundle")) {
    return new Error(
      `Incomplete trace in ${flag}. Include a non-empty traceId and an observations array on every trace.`,
    );
  }
  if (error instanceof TypeError) {
    return new Error(
      `Incomplete observation fields in ${flag}. Ensure every observation includes a non-empty string id and a supported type (for example "TOOL").`,
    );
  }
  return new Error(`Could not read ${flag}. Provide a valid local JSON or JSONL trace export (Langfuse, OTLP, OpenInference, Phoenix or LangSmith).`);
}

function describeContractLoadError(error: unknown): Error {
  const code = errorCode(error);
  const message = error instanceof Error ? error.message : "";
  if (code === "ENOENT") {
    return new Error("Could not find --contract. Pass a reviewed contract file (for example review/contract.json from habaki protect).");
  }
  if (code === "EACCES") {
    return new Error("Permission denied reading --contract. Check file permissions and try again.");
  }
  if (code === "EISDIR") {
    return new Error("--contract must point to a contract JSON file, not a directory.");
  }
  if (error instanceof SyntaxError || message.startsWith("Invalid JSON")) {
    return new Error("Invalid JSON in --contract. Pass a valid contract generated by habaki protect or habaki contract.");
  }
  if (error instanceof ContractVersionError) return error;
  return new Error("Invalid behavioral contract in --contract. Generate a contract with habaki protect or habaki contract.");
}

function describeConfigLoadError(error: unknown, explicit: boolean): Error {
  const flag = explicit ? "--config" : "local habaki.config.json";
  const code = errorCode(error);
  const message = error instanceof Error ? error.message : "";
  if (code === "ENOENT") {
    return new Error(`Could not find ${flag}. Check the path or pass --no-config.`);
  }
  if (code === "EACCES") {
    return new Error(`Permission denied reading ${flag}. Check file permissions or pass --no-config.`);
  }
  if (code === "EISDIR") {
    return new Error(`${flag} must point to a JSON policy file, not a directory.`);
  }
  if (error instanceof SyntaxError || message.startsWith("Invalid JSON")) {
    return new Error(`Invalid JSON in ${flag}. Fix the syntax or pass --no-config.`);
  }
  const problem = describeConfigProblem(error);
  return new Error(problem ? `Invalid settings in ${flag}. ${problem} Fix the file or pass --no-config.`
    : `Could not load ${flag}. Check the policy schema or pass --no-config.`);
}

/** The policy config for a command, with readable errors and a warning for each setting that has no effect. */
async function loadCliConfig(values: { config?: string; "no-config"?: boolean }): Promise<{ config: HabakiConfig; loadedFrom?: string }> {
  const { config, loadedFrom, ignored } = await resolveHabakiConfig(values.config, { noConfig: values["no-config"] })
    .catch(error => { throw describeConfigLoadError(error, Boolean(values.config)); });
  warnIgnoredSettings(ignored, values.config ? "--config" : "habaki.config.json");
  return { config, loadedFrom };
}

function warnIgnoredSettings(ignored: string[] | undefined, name: string): void {
  for (const sentence of ignored ?? []) console.error(`Warning in ${name}: ${sentence}`);
}

function warnUnreadableRecords(count: number | undefined, file: string): void {
  if (!count) return;
  console.error(`Skipped ${plural(count, "record")} in ${file === "-" ? "standard input" : file} that ${count === 1 ? "matches" : "match"} no supported trace format. See docs/support-matrix.md.`);
}

/** The flag that repeats this check under the same policy, also when the config was found automatically. */
function policyFlagFor(explicit: string | undefined, loadedFrom: string | undefined): string {
  if (explicit) return `--config ${displayCliPath(explicit) ?? "policy.json"}`;
  return loadedFrom ? `--config ${loadedFrom}` : "--no-config";
}

/** Explains case labels that aren't names. Only a person's own terminal is told the real ones, because any other output may be shared. */
function caseNotesFor(traces: NormalizedTrace[], contract: BehavioralContractFile, fromSessions: boolean): CaseLabelNotes {
  return { fromSessions, ...(isPrivateTerminal() ? { revealed: labelCases(traces, contract.showCaseNames).hidden } : {}) };
}

const HIDDEN_NAMES = `Tool names shown as redacted_tool_... look private, or contain more than the letters a to z, digits and _ . : -
To see one, give it a safe name in habaki.config.json: "toolAliases": { "<its real name>": "a_safe_name" }`;

function demoteMarkdownHeadings(md: string, levels: number): string {
  return md.replace(/^(#{1,6})(?=\s)/gm, (_match, hashes: string) =>
    "#".repeat(Math.min(6, hashes.length + levels)),
  );
}

// Other local accounts can list the shared temp directory. A fresh 0700 directory keeps
// generated reports private and avoids predictable paths that someone else could create first.
function privateTempFile(name: string): string {
  return path.join(mkdtempSync(path.join(os.tmpdir(), "habaki-report-")), name);
}

function shouldUseColor(noColorFlag?: boolean): boolean {
  if (noColorFlag) return false;
  if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== "") return false;
  return Boolean(process.stdout.isTTY);
}

function writeProgress(message: string): () => void {
  if (!process.stderr.isTTY) {
    return () => {};
  }
  process.stderr.write(`\r\x1b[2m${message}\x1b[0m`);
  return () => {
    process.stderr.write("\r\x1b[2K");
  };
}

function displayCliPath(p: string | undefined): string | undefined {
  if (!p) return undefined;
  const rel = path.relative(process.cwd(), p);
  return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : p;
}

/**
 * With --format json, --out takes the JSON and standard output gets one line about it.
 * Without --out the JSON goes to standard output, where a pipe can read it.
 */
async function saveJsonAndSummarize(outPath: string, value: unknown, summary: string): Promise<void> {
  await writePrivateJson(outPath, value);
  // --out /dev/stdout already printed the JSON there. Keep it parseable.
  (isStreamPath(outPath) ? console.error : console.log)(`${summary} Saved JSON to ${outPath}`);
}

function checkSummaryLine(report: CheckReport, passed: boolean, diffFailing: boolean): string {
  const o = report.outcomes;
  if (!passed && report.tracesChecked === 0) return "FAIL: no runs matched this rule.";
  const counts = o
    ? [`${o.succeeded} of ${o.eligible} completed`, o.failed && `${o.failed} failed`, o.unverified && `${o.unverified} can't tell`, describeOtherFailures(report)]
    : [`${plural(report.tracesChecked, "run")} checked`, report.violations.length && plural(report.violations.length, "rule violation")];
  if (diffFailing) counts.push("worse than the baseline");
  return `${passed ? "PASS" : "FAIL"}: ${counts.filter(Boolean).join(", ")}.`;
}

function evaluateDiffFailure(diff: ReportDiff, allowPerformanceDrift: boolean): { drift: number; failing: boolean } {
  const drift = allowPerformanceDrift
    ? diff.tools.deltas.flatMap(t => t.regressions).filter(r => r.startsWith("p95_")).length
    : 0;
  const failing =
    diff.regressionReasons.length > drift ||
    diff.efficiency.regressions.some(reason => reason.startsWith("total_budget_"));
  return { drift, failing };
}

async function emitInlineShareArtifacts(
  input: ShareCardInput,
  opts: {
    share?: boolean;
    shareSvg?: string;
    badge?: string;
    theme: ShareCardTheme;
    force?: boolean;
    color: boolean;
    toStderr: boolean;
  },
): Promise<void> {
  if (!opts.share && opts.shareSvg === undefined && opts.badge === undefined) return;
  const theme = opts.theme;
  const log = opts.toStderr ? console.error : console.log;
  const overwrite = Boolean(opts.force);

  if (opts.share) {
    log("\n" + renderShareTerminalCard(input, { color: opts.color && !opts.toStderr }));
  }
  if (opts.shareSvg !== undefined) {
    const svg = renderShareSvgCard(input, { theme });
    const written = await writeSafeTextFile(svg, opts.shareSvg, { overwrite, mode: 0o600 });
    log(`\nWrote social card SVG (1200×630, ${theme}): ${written}`);
  }
  if (opts.badge !== undefined) {
    const badgeSvg = renderBadgeSvg(input);
    const written = await writeSafeTextFile(badgeSvg, opts.badge, { overwrite, mode: 0o600 });
    const alt = input.kind === "check" ? "habaki Agent Contract" : input.kind === "scan" ? "habaki Agent X-Ray" : "habaki MCP Schema Audit";
    log(`\nWrote badge SVG: ${written}`);
    log(`Markdown embed:\n  ${badgeMarkdownSnippet(opts.badge, alt)}`);
  }
}

function printError(error: unknown): void {
  console.error(fitTerminal(printableLines(`Error: ${describeError(error)}`), process.stderr));
}

export async function runCli(argv: string[]): Promise<number> {
  const sepIdx = argv.indexOf("--");
  const preSepArgv = sepIdx === -1 ? argv : argv.slice(0, sepIdx);
  const wantsHelp = preSepArgv.includes("--help") || preSepArgv.includes("-h");
  if (wantsHelp || argv[0] === "help") {
    const topic = argv[0] === "help" ? argv.slice(1).find(a => !a.startsWith("-")) : preSepArgv[0];
    if (!topic || topic.startsWith("-") || topic === "help") {
      console.log(HELP_TEXT + helpFooter());
      return 0;
    }
    const name = topic === "init-config" ? "init" : topic;
    if (Object.hasOwn(COMMAND_HELP, name)) {
      console.log(COMMAND_HELP[name]);
      return 0;
    }
    console.error(unknownCommandMessage(topic, Object.keys(COMMAND_HELP)));
    return 1;
  }
  if (argv[0] === "version" || (argv.length === 1 && ["--version", "-v"].includes(argv[0]!))) {
    console.log(VERSION);
    return 0;
  }

  // Enforce env-var-only credentials (never accept secret keys on CLI argv)
  if (argv.some((a) => a === "--secret-key" || a.startsWith("--secret-key=") || a === "--public-key" || a.startsWith("--public-key="))) {
    console.error(
      "Error: Command-line flags can expose Langfuse credentials in shell history and process listings. Use LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY environment variables.",
    );
    return 1;
  }

  // Running habaki without arguments scans installed local agents.
  if (argv.length === 0) {
    // A terminal shows a progress line instead.
    if (!process.stderr.isTTY) {
      console.error("Reviewing coding agent sessions from the last 14 days. Nothing leaves this machine.");
    }
    try {
      return await handleScan([], {
        zeroArgQuickstart: true,
      });
    } catch (err) {
      printError(err);
      return 1;
    }
  }

  const command = argv[0]!;
  if (command.startsWith("-")) {
    try {
      return await handleScan(argv, { zeroArgQuickstart: true });
    } catch (err) {
      printError(err);
      return 1;
    }
  }

  const rest = argv.slice(1);

  try {
    if (command === "scan") {
      return await handleScan(rest);
    }
    if (command === "history") {
      return await handleHistory(rest);
    }
    if (command === "doctor") {
      return await handleDoctor(rest);
    }
    if (command === "demo") {
      return await handleDemo(rest);
    }
    if (command === "showcase") {
      return await runShowcase(rest);
    }
    if (command === "locate") {
      return await handleLocate(rest);
    }
    if (command === "schema-audit") {
      return await handleSchemaAudit(rest);
    }
    if (command === "compliance") {
      return await handleCompliance(rest);
    }
    if (command === "init" || command === "init-config") {
      return await handleInitConfig(rest);
    }
    if (command === "inspect") {
      return await handleInspect(rest);
    }
    if (command === "blueprint") {
      return await handleBlueprint(rest);
    }
    if (command === "contract") {
      return await handleContract(rest);
    }
    if (command === "protect") {
      return await handleProtect(rest);
    }
    if (command === "check") {
      return await handleCheck(rest);
    }
    if (command === "diff") {
      return await handleDiff(rest);
    }
    if (command === "rebaseline") {
      return await handleRebaseline(rest);
    }
    if (command === "capture") {
      return await handleCapture(rest);
    }
    if (command === "drill") {
      return await handleDrill(rest);
    }
    if (command === "share") {
      return await handleShare(rest);
    }
    if (command === "html") {
      return await handleHtml(rest);
    }
    if (command === "mcp") {
      parseCommandArgs("mcp", { args: rest, strict: true, options: {} });
      return await runMcpStdioServer();
    }
    console.error(unknownCommandMessage(command, [...Object.keys(COMMAND_HELP), "help", "version"]));
    return 1;
  } catch (err) {
    printError(err);
    return 1;
  }
}

async function handleHistory(args: string[]): Promise<number> {
  const { values } = parseCommandArgs("history", {
    args, strict: true,
    options: {
      from: { type: "string" }, to: { type: "string" }, list: { type: "boolean" },
      "history-dir": { type: "string" }, format: { type: "string", default: "text" },
      html: { type: "string" }, open: { type: "boolean" },
    },
  });
  if (!["text", "json"].includes(values.format)) throw new Error("Use --format text or json.");
  if (values.list && (values.from || values.to || values.html || values.open)) {
    throw new Error("--list cannot be used with --from, --to, --html or --open.");
  }
  const snapshots = await readSnapshots(historyDirectory(values["history-dir"]));
  if (values.list) {
    const points = snapshots.map(snapshotSummary);
    console.log(values.format === "json" ? JSON.stringify(points, null, 2) : formatSnapshotList(points));
    return 0;
  }
  if (!snapshots.length && !values.from && !values.to && !values.html && !values.open) {
    console.log(values.format === "json" ? "null" : formatSnapshotList([]));
    return 0;
  }
  const report = compareHistory(snapshots, { from: values.from, to: values.to });
  if (values.html || values.open) {
    const target = values.html ?? privateTempFile("habaki-history.html");
    const written = await writePrivateFile(target, renderHistoryHtml(report));
    if (values.open) await openHtmlFileInBrowser(written);
  }
  console.log(values.format === "json" ? JSON.stringify(report, null, 2) : formatHistory(report));
  return 0;
}

async function handleDoctor(args: string[]): Promise<number> {
  const { values } = parseCommandArgs("doctor", {
    args,
    strict: true,
    options: {
      since: { type: "string" },
      "no-color": { type: "boolean", default: false },
    },
  });
  const clearProgress = writeProgress("habaki: checking local coding agent stores (read-only)...");
  try {
    const report = await runDoctorCheck({ since: values.since ?? "14d" });
    clearProgress();
    console.log(formatDoctorReport(report, { color: shouldUseColor(values["no-color"]) }));
    return 0;
  } catch (err) {
    clearProgress();
    throw err;
  }
}

async function handleDemo(args: string[]): Promise<number> {
  const { values } = parseCommandArgs("demo", {
    args,
    strict: true,
    options: {
      open: { type: "boolean", default: false },
      html: { type: "string" },
      out: { type: "string" },
      verbose: { type: "boolean", default: false },
      "no-color": { type: "boolean", default: false },
    },
  });
  const cliDir = path.dirname(fileURLToPath(import.meta.url));
  const demoTracesPath = path.resolve(cliDir, "..", "examples", "demo-traces.json");
  const demoCatalogPath = path.resolve(cliDir, "..", "examples", "demo-mcp-catalog.json");
  const htmlPath = values.html ?? privateTempFile("habaki-demo-report.html");

  const scanArgs = [
    "--file",
    demoTracesPath,
    "--mcp-catalog",
    demoCatalogPath,
    "--offline",
    "--no-config",
    "--html",
    htmlPath,
  ];
  if (values.open) scanArgs.push("--open");
  if (values.out) scanArgs.push("--out", values.out);
  if (values.verbose) scanArgs.push("--verbose");
  if (values["no-color"]) scanArgs.push("--no-color");

  return await handleScan(scanArgs, { isDemo: true });
}

async function handleScan(
  args: string[],
  meta?: { zeroArgQuickstart?: boolean; isDemo?: boolean },
): Promise<number> {
  const { values } = parseCommandArgs("scan", {
    args,
    strict: true,
    options: {
      file: { type: "string" },
      contract: { type: "string" },
      baseline: { type: "string" },
      weekly: { type: "boolean", default: false },
      snapshot: { type: "boolean", default: false },
      prices: { type: "string", multiple: true },
      "history-dir": { type: "string" },
      local: { type: "boolean", default: false },
      agents: { type: "string" },
      "claude-code": { type: "boolean", default: false },
      codex: { type: "boolean", default: false },
      "factory-droid": { type: "boolean", default: false },
      droid: { type: "boolean", default: false },
      antigravity: { type: "boolean", default: false },
      "gemini-cli": { type: "boolean", default: false },
      opencode: { type: "boolean", default: false },
      cursor: { type: "boolean", default: false },
      "sessions-dir": { type: "string" },
      langfuse: { type: "boolean", default: false },
      offline: { type: "boolean", default: false },
      tags: { type: "string" },
      since: { type: "string" },
      limit: { type: "string" },
      all: { type: "boolean", default: false },
      environment: { type: "string" },
      name: { type: "string" },
      match: { type: "string" },
      "session-id": { type: "string" },
      "allow-insecure-http": { type: "boolean", default: false },
      "min-runs": { type: "string" },
      "cluster-threshold": { type: "string" },
      config: { type: "string" },
      "no-config": { type: "boolean", default: false },
      "mcp-catalog": { type: "string" },
      "include-trace-ids": { type: "boolean", default: false },
      out: { type: "string" },
      html: { type: "string" },
      open: { type: "boolean", default: false },
      share: { type: "boolean", default: false },
      "share-svg": { type: "string" },
      badge: { type: "string" },
      theme: { type: "string" },
      force: { type: "boolean", default: false },
      interactive: { type: "boolean", default: false },
      "no-interactive": { type: "boolean", default: false },
      verbose: { type: "boolean", default: false },
      "no-color": { type: "boolean", default: false },
    },
  });

  if (values.offline && values.langfuse) {
    throw new Error(
      "Cannot combine --offline with --langfuse. Use --file, --local, --claude-code, --codex, --factory-droid, --antigravity, --gemini-cli, --opencode, or --cursor for offline analysis.",
    );
  }
  const wantsFactoryDroid = Boolean(values["factory-droid"] || values.droid);
  const explicitSourceCount = [
    Boolean(values.file),
    Boolean(values.local),
    Boolean(values["claude-code"]),
    Boolean(values.codex),
    wantsFactoryDroid,
    Boolean(values.antigravity),
    Boolean(values["gemini-cli"]),
    Boolean(values.opencode),
    Boolean(values.cursor),
    Boolean(values.langfuse),
  ].filter(Boolean).length;
  if (explicitSourceCount > 1) {
    throw new Error(
      "Specify only one source: --file, --local, --claude-code, --codex, --factory-droid, --antigravity, --gemini-cli, --opencode, --cursor, or --langfuse.",
    );
  }
  if (values.contract !== undefined && !values.contract.trim()) throw new Error("--contract requires a file path.");
  checkSourceOptions(values);
  const theme = checkShareOptions(values);
  const outcomeContract = values.contract
    ? await readContractFile(values.contract).catch(error => { throw describeContractLoadError(error); })
    : undefined;
  if (values.baseline !== undefined && !outcomeContract) throw new Error("--baseline requires --contract.");
  const baselineReport = values.baseline === undefined ? undefined : await readScanReport(values.baseline).catch(() => {
    throw new Error("Could not read --baseline. Pass a valid JSON baseline report from habaki protect or habaki rebaseline.");
  });
  const useDefaultLocal = explicitSourceCount === 0;
  if (values.weekly && values.since) throw new Error("--weekly uses two fixed seven-day periods. Omit --since.");
  if (values["history-dir"] && !values.snapshot) throw new Error("--history-dir requires --snapshot.");
  const scanEnd = Date.now();
  const effectiveSince = values.weekly ? new Date(scanEnd - 2 * WEEK_MS).toISOString()
    : values.since ?? (useDefaultLocal ? "14d" : undefined);

  const { config, loadedFrom: configLoadedFrom } = await loadCliConfig(values);
  if (values.prices || !values["no-config"]) {
    const rules = await loadPriceRules(values.prices);
    if (rules.length) config.priceRules = rules;
  }
  const catalog = await loadMcpCatalog(values["mcp-catalog"]);
  const minRuns = values["min-runs"] ? Number(values["min-runs"]) : 3;
  const clusterThreshold = values["cluster-threshold"] ? Number(values["cluster-threshold"]) : 0.35;

  if (!Number.isInteger(minRuns) || minRuns < 1) {
    throw new Error("--min-runs must be a positive integer.");
  }
  if (!Number.isFinite(clusterThreshold) || clusterThreshold < 0 || clusterThreshold > 1) {
    throw new Error("--cluster-threshold must be between 0 and 1, inclusive.");
  }

  let traces;
  let skippedInFlight = 0;
  let unrecognizedRecords: number | undefined;
  let source: ScanSource;
  let localScanHint: string | undefined;
  let noSessions: { agents: string[] } | undefined;
  let currentCapped = false;
  let previousCapped = false;
  let excluded = 0;
  const onExcluded = () => { excluded++; };
  if (values.all && values.limit !== undefined) {
    throw new Error("--all and --limit cannot be used together.");
  }
  if (values.all && values.langfuse) {
    throw new Error("--all is only supported for local sessions; pass --limit <n> for --langfuse.");
  }
  const isLocalScanSource =
    values.local ||
    useDefaultLocal ||
    values["claude-code"] ||
    values.codex ||
    wantsFactoryDroid ||
    values.antigravity ||
    values["gemini-cli"] ||
    values.opencode ||
    values.cursor;
  const defaultLimit = isLocalScanSource ? 1500 : 50;
  const limit = values.all ? Number.POSITIVE_INFINITY : Number(values.limit ?? defaultLimit);
  if (!values.all && (!Number.isSafeInteger(limit) || limit < 1)) {
    throw new Error("--limit must be a positive integer.");
  }
  const quota = values.all ? Number.POSITIVE_INFINITY : limit + 1;

  const clearProgress = writeProgress(
    values.file
      ? "habaki: scanning trace export in RAM..."
      : values.langfuse
        ? "habaki: fetching closed Langfuse traces (GET-only)..."
        : "habaki: scanning local agent sessions in RAM (zero sockets)...",
  );

  try {
  if (values.file) {
    source = "file";
    const loaded = await loadTracesFromFile(values.file, config, { strictEvaluation: !!outcomeContract })
      .catch(error => { throw describeTraceLoadError(error, "--file"); });
    traces = loaded.traces;
    skippedInFlight = loaded.skippedInFlight;
    unrecognizedRecords = loaded.unrecognizedRecords;
  } else if (values.local || useDefaultLocal) {
    source = "local";
    const agents = values.agents ? parseLocalAgentList(values.agents) : undefined;
    const loaded = await loadTracesFromAllLocalAgents(
      {
        agents,
        weeklyEnd: values.weekly ? scanEnd : undefined,
        checkOverflow: !values.all,
        onExcluded,
        since: effectiveSince,
        limit,
        match: values.match,
        sessionIds: values["session-id"]
          ? values["session-id"].split(",").map((s) => s.trim()).filter(Boolean)
          : undefined,
      },
      config,
    );
    traces = loaded.traces;
    currentCapped = loaded.currentCapped;
    previousCapped = loaded.previousCapped;
    skippedInFlight = loaded.skippedInFlight;
    if (traces.length === 0) {
      noSessions = { agents: loaded.probedAgents };
      localScanHint =
        (skippedInFlight > 0
          ? `Found ${skippedInFlight} active in-flight session(s) but 0 completed sessions across (${loaded.probedAgents.join(", ")}).\n`
          : `No local agent sessions found in the default locations (${loaded.probedAgents.join(", ")}).\n`) +
        `  • Try a wider window:         habaki scan --since 30d --open\n` +
        `  • Try a custom profile dir:   habaki scan --claude-code --sessions-dir <path>\n` +
        `  • See what habaki catches:     habaki showcase\n` +
        `  • Scan a trace export file:   habaki scan --file <traces.json> --offline`;
    }
  } else if (
    values["claude-code"] ||
    values.codex ||
    wantsFactoryDroid ||
    values.antigravity ||
    values["gemini-cli"] ||
    values.opencode ||
    values.cursor
  ) {
    source = values["claude-code"]
      ? "claude_code"
      : values.codex
        ? "codex"
        : wantsFactoryDroid
          ? "factory_droid"
          : values.antigravity
            ? "antigravity"
            : values["gemini-cli"]
              ? "gemini_cli"
              : values.opencode
                ? "opencode"
                : "cursor";
    const loadFn =
      source === "claude_code"
        ? loadTracesFromClaudeCode
        : source === "codex"
          ? loadTracesFromCodex
          : source === "factory_droid"
            ? loadTracesFromFactoryDroid
            : source === "antigravity"
              ? loadTracesFromAntigravity
              : source === "gemini_cli"
                ? loadTracesFromGeminiCli
                : source === "opencode"
                  ? loadTracesFromOpenCode
                  : loadTracesFromCursor;
    const loaded = await loadFn(
      {
        rootPath: values["sessions-dir"],
        since: effectiveSince,
        ...(values.weekly ? weeklyLoadOptions(scanEnd, quota, onExcluded) : { limit: quota }),
        match: values.match,
        sessionIds: values["session-id"]
          ? values["session-id"].split(",").map((s) => s.trim()).filter(Boolean)
          : undefined,
      },
      config,
    );
    traces = loaded.traces;
    skippedInFlight = loaded.skippedInFlight;
    if (traces.length === 0 && skippedInFlight === 0) {
      const home = os.homedir();
      const displayRoot = loaded.resolvedRootPath.startsWith(home)
        ? `~${loaded.resolvedRootPath.slice(home.length)}`
        : loaded.resolvedRootPath;
      const envHint =
        source === "claude_code"
          ? "set CLAUDE_CONFIG_DIR or "
          : source === "codex"
            ? "set CODEX_HOME or "
            : source === "factory_droid"
              ? "set FACTORY_HOME or "
              : source === "antigravity"
                ? "set ANTIGRAVITY_HOME or "
                : source === "gemini_cli"
                  ? "set GEMINI_CLI_HOME or "
                  : "";
      localScanHint = `Hint: scanned ${displayRoot} (${plural(loaded.filesScanned, "file")} found). If your profile lives elsewhere, ${envHint}pass --sessions-dir <profile-dir>.`;
    }
  } else {
    source = "langfuse";
    const fetchWindow = (since: string | undefined, untilMs?: number) => fetchTracesFromLangfuse({
      tags: values.tags ? values.tags.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
      since, untilMs, nowMs: scanEnd, limit: quota,
      environment: values.environment, name: values.name,
      allowInsecureHttp: values["allow-insecure-http"],
    }, config);
    const boundary = scanEnd - WEEK_MS;
    const fetched = await fetchWindow(values.weekly ? new Date(boundary).toISOString() : effectiveSince);
    traces = fetched.traces;
    skippedInFlight = fetched.skippedInFlight;
    if (values.weekly) {
      const prior = await fetchWindow(effectiveSince, boundary);
      // A long trace can have observations in both discovery windows.
      traces = [...new Map([...traces, ...prior.traces].map(t => [t.traceId, t])).values()];
    }
  }
  } finally {
    clearProgress();
  }
  // After the progress line is gone, or a terminal would show both on one line.
  if (values.file) warnUnreadableRecords(unrecognizedRecords, values.file);

  const scanLimit = values.all || (source === "file" && !(values.weekly && values.limit)) ? null : limit;
  const weeks = values.weekly ? splitWeeks(traces, scanEnd, scanLimit ?? Infinity) : undefined;
  if (weeks) {
    currentCapped ||= weeks.currentCapped;
    previousCapped ||= weeks.previousCapped;
    excluded += weeks.excluded;
  } else if (scanLimit !== null && traces.length > scanLimit) {
    currentCapped = true;
    traces = traces.slice(0, scanLimit);
  }
  const analysisOptions = { source, config, catalog, minRuns, clusterThreshold };
  const analyzed = weeks?.current ?? traces;
  // Reading is over but comparing many sessions can take a while. Say so before the pause.
  const clearAnalysis = writeProgress(`habaki: comparing ${plural(analyzed.length, "run")} in RAM...`);
  if (!process.stderr.isTTY && analyzed.length >= SLOW_SCAN_SESSIONS) {
    console.error(`habaki: comparing ${plural(analyzed.length, "run")}. This can take a while.`);
  }
  let drilldown;
  try {
    drilldown = analyzeTracesWithDrilldown(analyzed, {
      ...analysisOptions,
      includeTraceIds: values["include-trace-ids"],
      pseudonymizeTraceIds: !!outcomeContract && !values["include-trace-ids"],
      skippedInFlight,
    });
  } finally {
    clearAnalysis();
  }
  const { report, locate } = drilldown;

  if (outcomeContract) {
    attachEfficiency(report, weeks?.current ?? traces, outcomeContract, config, baselineReport && { like: baselineReport });
    markAcceptedCalls(report, outcomeContract);
    markAllowedRetries(report, outcomeContract, weeks?.current ?? traces);
  }

  let history: HistoryReport | undefined;
  let savedId: string | undefined;
  if (weeks || (values.snapshot && report.summary.tracesClosed)) {
    const dir = historyDirectory(values["history-dir"]);
    const persist = values.snapshot && report.summary.tracesClosed > 0;
    const key = persist ? await historyKey(dir) : randomBytes(32);
    const since = source === "file" ? undefined : effectiveSince ?? (source === "langfuse" ? "14d" : undefined);
    const window = weeks ? "weekly" : !since ? "all" : /^\d+[smhdw]$/i.test(since) ? since.toLowerCase() : "since date";
    const env = process.env;
    const filters = {
      file: values.file && (values.file === "-" ? "-" : path.resolve(values.file)),
      root: values["sessions-dir"] && path.resolve(values["sessions-dir"]),
      agents: values.agents && parseLocalAgentList(values.agents).sort(),
      match: values.match, ids: values["session-id"], environment: values.environment,
      name: values.name, tags: values.tags, since: weeks ? undefined : since,
      profile: source === "langfuse" ? [env.LANGFUSE_BASE_URL, env.LANGFUSE_PUBLIC_KEY]
        : source === "file" ? undefined : [os.homedir(), env.CLAUDE_CONFIG_DIR, env.CODEX_HOME,
          env.FACTORY_HOME, env.ANTIGRAVITY_HOME, env.GEMINI_CLI_HOME, env.XDG_DATA_HOME, env.CURSOR_DATA_DIR],
    };
    const context = { config, filters, analysis: { catalog, minRuns, clusterThreshold },
      window, limit: scanLimit, capped: currentCapped };
    const current = createSnapshot(report, context, key, new Date(scanEnd).toISOString(), weeks?.current ?? traces);
    if (weeks) {
      const before = analyzeTraces(weeks.previous, analysisOptions);
      const previous = createSnapshot(before, { ...context, capped: previousCapped }, key, new Date(scanEnd - WEEK_MS).toISOString(), weeks.previous);
      history = compareHistory([previous, current], { weekly: true });
      if (excluded) history.warnings.push(`${excluded} session${excluded === 1 ? "" : "s"} excluded for missing or out-of-window start times.`);
    } else {
      const prior = (await readSnapshots(dir)).filter(s => s.at <= current.at);
      history = compareHistory([...prior, current]);
    }
    if (persist) {
      await saveSnapshot(dir, current);
      savedId = current.id;
    }
  }

  if (values.out) {
    await writeScanReport(report, values.out);
  }
  const useColor = shouldUseColor(values["no-color"]);
  const canPromptInteractive =
    ((meta?.zeroArgQuickstart && args.length === 0) || values.interactive) &&
    !values["no-interactive"] &&
    !values.open &&
    !values.out &&
    !values.verbose &&
    !meta?.isDemo &&
    !process.env.CI &&
    Boolean(process.stdin.isTTY) &&
    Boolean(process.stdout.isTTY);

  // An empty report is not worth opening. Save one only when a path was given.
  const targetHtmlPath =
    values.html ??
    (!noSessions && (values.open || canPromptInteractive)
      ? privateTempFile("habaki-xray-latest.html")
      : undefined);
  let writtenHtml: string | undefined;
  let openedHtml = false;
  if (targetHtmlPath) {
    writtenHtml = await writeHtmlReport(report, targetHtmlPath, history);
    openedHtml = values.open && await openHtmlFileInBrowser(writtenHtml);
  }

  if (configLoadedFrom && !values.config) {
    console.log(`Using auto-detected config: ${configLoadedFrom}`);
  }
  const cappedLimit = currentCapped && scanLimit !== null && source !== "file" ? scanLimit : undefined;
  if (values.verbose) {
    console.log(formatScanSummary(report, { color: useColor, cappedLimit }));
    if (localScanHint) {
      console.log(`\n${localScanHint}`);
    }
    if (values.out) {
      console.log(`\nSaved JSON report to ${values.out}`);
    }
    if (writtenHtml) {
      console.log(`Saved interactive HTML report to ${writtenHtml} (file://${writtenHtml})`);
    }
  } else if (noSessions && meta?.zeroArgQuickstart) {
    console.log(formatFirstRun({ color: useColor, inFlight: skippedInFlight, window: effectiveSince }));
  } else if (noSessions) {
    console.log(formatNoSessions({
      color: useColor,
      agents: noSessions.agents,
      inFlight: skippedInFlight,
      window: values.weekly ? "14d" : effectiveSince,
      filtered: Boolean(values.match || values["session-id"]),
      omitNextSteps: canPromptInteractive,
    }));
  } else {
    const windowLabel = weeks ? "last 7d by session start" : effectiveSince
      ? /^\d+[hdwm]$/i.test(effectiveSince)
        ? `last ${effectiveSince}`
        : `since ${effectiveSince}`
      : undefined;
    console.log(
      formatCliBrief(report, {
        color: useColor,
        windowLabel: meta?.isDemo ? "bundled sample" : windowLabel,
        sourceTitle: meta?.isDemo ? "Sample session report" : undefined,
        htmlPath: writtenHtml,
        // Left out when --open wasn't used. False means it was used and no browser opened.
        openedHtml: values.open ? openedHtml : undefined,
        jsonPath: values.out,
        sourceFilePath: meta?.isDemo ? displayCliPath(values.file) : values.file,
        catalogPath: meta?.isDemo ? displayCliPath(values["mcp-catalog"]) : values["mcp-catalog"],
        isDemo: meta?.isDemo,
        omitNextSteps: canPromptInteractive,
        cappedLimit,
      }),
    );
    if (localScanHint && !canPromptInteractive) {
      console.log(`\n${localScanHint}`);
    }
  }

  if (report.toolsObserved?.some(tool => tool.canonicalToolKey.startsWith("redacted_tool_"))) console.log(`\n${HIDDEN_NAMES}`);

  if (noSessions && !values.verbose) {
    if (values.out) console.log(`\nSaved JSON report to ${values.out}`);
    if (writtenHtml) console.log(`\nSaved HTML report to ${writtenHtml}`);
  }

  if (config.priceRules) {
    const pct = pricedTokenPct(report.summary.cost);
    const coverage = pct !== null ? formatPricingCoverage(pct) + " of recorded tokens priced" : "no token usage reported";
    console.log(`\nPricing   Local catalog · ${plural(config.priceRules.length, "rule")} · ${coverage}`);
  }
  if (history) console.log("\n" + formatHistory(history, !values.verbose));
  if (values.snapshot) {
    console.log(savedId ? `\nSaved snapshot ${savedId}. View with habaki history.` : "No completed sessions. Snapshot skipped.");
  }
  await emitInlineShareArtifacts(
    { kind: "scan", report },
    {
      share: values.share,
      shareSvg: values["share-svg"],
      badge: values.badge,
      theme,
      force: values.force,
      color: useColor,
      toStderr: false,
    },
  );

  if (canPromptInteractive && (writtenHtml || noSessions)) {
    const cliDir = path.dirname(fileURLToPath(import.meta.url));
    const demoCatalogPath = path.resolve(cliDir, "..", "examples", "demo-mcp-catalog.json");
    await runInteractivePostScanMenu(report, writtenHtml ?? "", {
      openHtml: openHtmlFileInBrowser,
      runLocate: (filter) => {
        console.log(formatLocateResult(locate(filter), { color: useColor }));
      },
      runDoctor: () => handleDoctor(effectiveSince ? ["--since", effectiveSince] : []),
      runDemoOpen: () => handleDemo(["--open"]),
      runShowcase: () => runShowcase([]),
      runProtectDemo: () => handleProtect(["--demo"]),
      runSchemaAuditArgs: (saArgs) => handleSchemaAudit(saArgs),
      runInitFromReport: async (rep, outPath) => {
        const initRes = buildInitConfig({ report: rep, autoDetectPresets: true });
        try {
          await writeInitConfig(initRes.config, outPath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
          console.log(`Kept existing file ${outPath}. Choose another path or use habaki init --merge to update it.`);
          return;
        }
        console.log(
          `Wrote ${outPath} (${plural(Object.keys(initRes.config.tools).length, "tool policy", "tool policies")}; preset=${initRes.appliedPresets.join(",") || "none"}).`,
        );
      },
      runCustomProfileScan: (agentFlag, dirPath) =>
        handleScan([agentFlag, "--sessions-dir", dirPath, "--offline", "--open"]),
      bundledDemoCatalogPath: demoCatalogPath,
      color: useColor,
    });
  }
  return 0;
}

async function handleHtml(args: string[]): Promise<number> {
  const { values } = parseCommandArgs("html", {
    args,
    strict: true,
    options: {
      report: { type: "string" },
      out: { type: "string" },
      open: { type: "boolean", default: false },
    },
  });
  if (!values.report) {
    throw new Error("Missing required flag: --report <report.json>");
  }
  if (!values.out) {
    throw new Error("Missing required flag: --out <report.html>");
  }
  const report = await readScanReport(values.report);
  const written = await writeHtmlReport(report, values.out);
  console.log(`Saved interactive HTML report to ${written} (file://${written})`);
  if (values.open) await openHtmlFileInBrowser(written);
  return 0;
}

async function handleLocate(args: string[]): Promise<number> {
  if (args.some((a) => a === "--out" || a.startsWith("--out=") || a === "--html" || a.startsWith("--html="))) {
    throw new Error(
      "habaki locate prints local paths and session IDs to standard output only. Remove --out and --html.",
    );
  }
  const { values } = parseCommandArgs("locate", {
    args,
    strict: true,
    options: {
      file: { type: "string" },
      local: { type: "boolean", default: false },
      agents: { type: "string" },
      "claude-code": { type: "boolean", default: false },
      codex: { type: "boolean", default: false },
      "factory-droid": { type: "boolean", default: false },
      droid: { type: "boolean", default: false },
      antigravity: { type: "boolean", default: false },
      "gemini-cli": { type: "boolean", default: false },
      opencode: { type: "boolean", default: false },
      cursor: { type: "boolean", default: false },
      "sessions-dir": { type: "string" },
      offline: { type: "boolean", default: false },
      since: { type: "string" },
      limit: { type: "string" },
      match: { type: "string" },
      "session-id": { type: "string" },
      config: { type: "string" },
      "no-config": { type: "boolean", default: false },
      finding: { type: "string" },
      tool: { type: "string" },
      error: { type: "string" },
      truncated: { type: "boolean", default: false },
      actions: { type: "boolean", default: false },
      max: { type: "string" },
      "no-color": { type: "boolean", default: false },
    },
  });

  if (!values.finding && !values.tool && !values.error && !values.truncated && !values.actions) {
    throw new Error(
      "Specify at least one filter for locate: --finding <kind|any>, --tool <key>, --error <class|any>, --truncated, or --actions.",
    );
  }
  if (values.actions && (values.finding || values.error || values.truncated)) {
    throw new Error("--actions can't be combined with --finding, --error or --truncated. Only --tool narrows it.");
  }
  if (values.actions && !values.file) {
    throw new Error("--actions needs --file <traces.json>. It doesn't read local coding sessions.");
  }
  const wantsLocateFactoryDroid = Boolean(values["factory-droid"] || values.droid);
  const explicitSourceCount = [
    Boolean(values.file),
    Boolean(values.local),
    Boolean(values["claude-code"]),
    Boolean(values.codex),
    wantsLocateFactoryDroid,
    Boolean(values.antigravity),
    Boolean(values["gemini-cli"]),
    Boolean(values.opencode),
    Boolean(values.cursor),
  ].filter(Boolean).length;
  if (explicitSourceCount > 1) {
    throw new Error("Specify only one source for locate.");
  }
  checkSourceOptions(values);
  const useDefaultLocal = explicitSourceCount === 0;
  const effectiveSince = values.since ?? (useDefaultLocal ? "14d" : undefined);
  const maxMatches = values.max ? Number(values.max) : values.actions ? 10 : 25;
  if (!Number.isInteger(maxMatches) || maxMatches < 1) {
    throw new Error("--max must be a positive integer.");
  }

  const { config } = await loadCliConfig(values);
  void values.offline;

  let traces;
  if (values.file) {
    const loaded = await loadTracesFromFile(values.file, config, { strictEvaluation: values.actions }).catch(error => { throw describeTraceLoadError(error, "--file"); });
    warnUnreadableRecords(loaded.unrecognizedRecords, values.file);
    traces = loaded.traces;
  } else if (values.local || useDefaultLocal) {
    const limit = values.limit ? Number(values.limit) : 100;
    if (!Number.isInteger(limit) || limit < 1) throw new Error("--limit must be a positive integer.");
    const agents = values.agents ? parseLocalAgentList(values.agents) : undefined;
    const loaded = await loadTracesFromAllLocalAgents(
      {
        agents,
        since: effectiveSince,
        limit,
        match: values.match,
        sessionIds: values["session-id"]
          ? values["session-id"].split(",").map((s) => s.trim()).filter(Boolean)
          : undefined,
      },
      config,
    );
    traces = loaded.traces;
  } else {
    const limit = values.limit ? Number(values.limit) : 50;
    if (!Number.isInteger(limit) || limit < 1) throw new Error("--limit must be a positive integer.");
    const loadFn = values["claude-code"]
      ? loadTracesFromClaudeCode
      : values.codex
        ? loadTracesFromCodex
        : wantsLocateFactoryDroid
          ? loadTracesFromFactoryDroid
          : values.antigravity
            ? loadTracesFromAntigravity
            : values["gemini-cli"]
              ? loadTracesFromGeminiCli
              : values.opencode
                ? loadTracesFromOpenCode
                : loadTracesFromCursor;
    const loaded = await loadFn(
      {
        rootPath: values["sessions-dir"],
        since: values.since,
        limit,
        match: values.match,
        sessionIds: values["session-id"]
          ? values["session-id"].split(",").map((s) => s.trim()).filter(Boolean)
          : undefined,
      },
      config,
    );
    traces = loaded.traces;
  }

  if (values.actions) {
    const result = lookBack(traces);
    console.log(formatLookBack(result, { file: values.file!, max: maxMatches, tool: values.tool, color: shouldUseColor(values["no-color"]) }));
    // Like an empty check, a file without runs is no good news.
    return result.runs ? 0 : 1;
  }

  const res = locateTraceEvents(traces, config, {
    finding: values.finding,
    tool: values.tool,
    error: values.error,
    truncated: values.truncated,
    maxMatches,
  });
  console.log(formatLocateResult(res, { color: shouldUseColor(values["no-color"]) }));
  return 0;
}

const GRADE_RANK: Record<SchemaAuditGrade, number> = { A: 5, B: 4, C: 3, D: 2, F: 1 };

export function parseMcpCommandLine(raw: string): { cmd: string; args: string[] } {
  const trimmed = raw.trim();
  if (!trimmed) return { cmd: "", args: [] };
  // Handle unquoted executable paths containing spaces (e.g. macOS /Applications/Elgato Stream Deck.app/...)
  try {
    if (existsSync(trimmed) && statSync(trimmed).isFile()) {
      return { cmd: trimmed, args: [] };
    }
  } catch {
    // Fall through to shell-style tokenization
  }
  const parts: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaping = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        parts.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (escaping) current += "\\";
  if (current.length > 0) parts.push(current);
  return { cmd: parts[0] ?? "", args: parts.slice(1) };
}

async function handleSchemaAudit(args: string[]): Promise<number> {
  const { values, positionals } = parseCommandArgs("schema-audit", {
    args,
    strict: true,
    allowPositionals: true,
    options: {
      catalog: { type: "string" },
      "mcp-cmd": { type: "string" },
      "mcp-arg": { type: "string", multiple: true },
      "mcp-url": { type: "string" },
      "save-tools": { type: "string" },
      "allow-insecure-http": { type: "boolean", default: false },
      offline: { type: "boolean", default: false },
      "input-rate-per-1m": { type: "string" },
      format: { type: "string", default: "text" },
      "fail-below": { type: "string" },
      out: { type: "string" },
      share: { type: "boolean", default: false },
      "share-svg": { type: "string" },
      badge: { type: "string" },
      theme: { type: "string" },
      force: { type: "boolean", default: false },
      "no-color": { type: "boolean", default: false },
    },
  });

  const catalogPath = values.catalog ?? positionals[0];
  const srcCount = [Boolean(catalogPath), Boolean(values["mcp-cmd"]), Boolean(values["mcp-url"])].filter(
    Boolean,
  ).length;
  if (srcCount !== 1) {
    throw new Error(
      "Specify exactly one source for schema-audit: --catalog <tools.json>, --mcp-cmd <command>, or --mcp-url <https://...>.",
    );
  }
  const saveTools = values["save-tools"];
  if (saveTools !== undefined && (catalogPath || !saveTools.trim())) {
    throw new Error("--save-tools needs a path, and --mcp-cmd or --mcp-url to get the tools from.");
  }
  const onTools = saveTools === undefined ? undefined : async (tools: object[]) => {
    await writePrivateFile(saveTools, `${JSON.stringify({ tools }, null, 2)}\n`);
    console.error(`Saved the list of ${plural(tools.length, "tool")} to ${saveTools}`);
  };
  const theme = checkShareOptions(values);
  if (values.offline && values["mcp-url"]) {
    throw new Error("Cannot combine --offline with --mcp-url.");
  }

  const fmt = values.format ?? "text";
  if (fmt !== "text" && fmt !== "json" && fmt !== "markdown") {
    throw new Error(`Invalid --format "${fmt}". Expected "text", "json", or "markdown".`);
  }

  const rate = values["input-rate-per-1m"] ? Number(values["input-rate-per-1m"]) : undefined;
  if (rate !== undefined && (!Number.isFinite(rate) || rate < 0)) {
    throw new Error("--input-rate-per-1m must be a non-negative number.");
  }

  let failBelow: SchemaAuditGrade | undefined;
  if (values["fail-below"]) {
    const g = values["fail-below"].trim().toUpperCase();
    if (g !== "A" && g !== "B" && g !== "C" && g !== "D" && g !== "F") {
      throw new Error(`Invalid --fail-below grade "${values["fail-below"]}". Expected A, B, C, D, or F.`);
    }
    failBelow = g;
  }

  let report: SchemaAuditReport;
  if (catalogPath) {
    report = await auditCatalogFile(catalogPath, { referenceInputRatePer1M: rate });
  } else if (values["mcp-cmd"]) {
    const parsed = parseMcpCommandLine(values["mcp-cmd"]);
    const cmd = parsed.cmd;
    const cmdArgs = [...parsed.args, ...(values["mcp-arg"] ?? [])];
    report = await auditLiveMcpStdio(cmd, cmdArgs, { referenceInputRatePer1M: rate, onTools });
  } else {
    report = await auditLiveMcpHttp(values["mcp-url"]!, {
      allowInsecureHttp: values["allow-insecure-http"],
      referenceInputRatePer1M: rate,
      onTools,
    });
  }

  if (fmt === "json" && values.out && !values.out.endsWith(".md")) {
    await saveJsonAndSummarize(values.out, report, `Grade ${report.grade} (${report.score}/100).`);
  } else if (fmt === "json") {
    console.log(JSON.stringify(report, null, 2));
  } else if (fmt === "markdown") {
    console.log(formatSchemaAuditMarkdown(report));
  } else {
    console.log(formatSchemaAuditText(report, { color: shouldUseColor(values["no-color"]) }));
  }

  if (values.out && (fmt !== "json" || values.out.endsWith(".md"))) {
    if (values.out.endsWith(".md")) {
      await writePrivateFile(values.out, formatSchemaAuditMarkdown(report));
    } else {
      await writeSchemaAuditReport(report, values.out);
    }
    const writeLog = fmt === "json" ? console.error : console.log;
    writeLog(`\nWrote schema audit report to ${values.out}`);
  }

  await emitInlineShareArtifacts(
    { kind: "schema-audit", report },
    {
      share: values.share,
      shareSvg: values["share-svg"],
      badge: values.badge,
      theme,
      force: values.force,
      color: shouldUseColor(values["no-color"]),
      toStderr: fmt === "json",
    },
  );

  if (failBelow && GRADE_RANK[report.grade] < GRADE_RANK[failBelow]) {
    return 1;
  }
  return 0;
}

async function handleCompliance(args: string[]): Promise<number> {
  const { values } = parseCommandArgs("compliance", {
    args,
    strict: true,
    options: {
      report: { type: "string" },
      config: { type: "string" },
      "no-config": { type: "boolean", default: false },
      contract: { type: "string" },
      "schema-audit": { type: "string" },
      org: { type: "string" },
      format: { type: "string", default: "all" },
      out: { type: "string" },
      "fail-on-fail": { type: "boolean", default: false },
    },
  });

  if (!values.report) {
    throw new Error("Missing required flag: --report <report.json>");
  }
  const fmt = values.format ?? "all";
  if (fmt !== "all" && fmt !== "md" && fmt !== "vanta" && fmt !== "json") {
    throw new Error(`Invalid --format "${fmt}". Expected "all", "md", "vanta", or "json".`);
  }

  const report = await readScanReport(values.report);
  const { config } = await loadCliConfig(values);
  const contract = values.contract ? await readContractFile(values.contract) : undefined;
  const schemaAudit = values["schema-audit"]
    ? await readSchemaAuditReport(values["schema-audit"])
    : undefined;

  const pack = buildComplianceEvidencePack({
    report,
    config,
    contract,
    schemaAudit,
    organization: values.org,
  });

  if (values.out && (fmt === "json" || fmt === "vanta")) {
    const { passingControls, warningControls, failingControls } = pack.readinessSummary;
    console.log(`${passingControls} ${passingControls === 1 ? "control passes" : "controls pass"}, ${warningControls} ${warningControls === 1 ? "needs" : "need"} review, ${failingControls} ${failingControls === 1 ? "fails" : "fail"}.`);
  } else if (fmt === "json") {
    console.log(JSON.stringify(pack, null, 2));
  } else if (fmt === "vanta") {
    console.log(JSON.stringify(pack.vantaDrataTests, null, 2));
  } else if (fmt === "md") {
    console.log(formatComplianceMarkdown(pack));
  } else {
    console.log(formatComplianceText(pack));
  }

  if (values.out) {
    const written = await writeComplianceBundle(pack, values.out, fmt);
    console.log(`\nWrote ${plural(written.length, "compliance file")}:`);
    for (const f of written) {
      console.log(`  - ${f}`);
    }
  }

  if (values["fail-on-fail"] && pack.readinessSummary.failingControls > 0) {
    return 1;
  }
  return 0;
}

async function handleInitConfig(args: string[]): Promise<number> {
  const { values } = parseCommandArgs("init", {
    args,
    strict: true,
    options: {
      "from-report": { type: "string" },
      report: { type: "string" },
      preset: { type: "string" },
      "list-presets": { type: "boolean", default: false },
      out: { type: "string", default: "habaki.config.json" },
      merge: { type: "string" },
    },
  });

  if (values["list-presets"]) {
    console.log(formatPresetList());
    return 0;
  }

  const reportPath = values["from-report"] ?? values.report;
  const rawPreset = values.preset?.trim();

  if (!reportPath && !rawPreset) {
    throw new Error(
      "Specify --preset <claude-code|codex|factory-droid|antigravity|cursor|gemini-cli|opencode|mcp-common|all> and/or --from-report <report.json> (or run --list-presets).",
    );
  }

  let autoDetectPresets = false;
  const presets: PolicyPresetName[] = [];
  if (rawPreset) {
    const tokens = rawPreset
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const explicitTokens = tokens.filter((t) => {
      if (t === "auto") {
        autoDetectPresets = true;
        return false;
      }
      return true;
    });
    if (autoDetectPresets && !reportPath) {
      throw new Error("--preset auto requires --from-report <report.json>.");
    }
    if (explicitTokens.length > 0) {
      presets.push(...parsePresetNames(explicitTokens.join(",")));
    }
  }

  const report = reportPath ? await readScanReport(reportPath) : undefined;
  const merged = values.merge ? await readHabakiConfig(values.merge) : undefined;
  // The merged file is written from known settings only, so this is the last chance to notice a typo.
  warnIgnoredSettings(merged?.ignored, "--merge");
  const existing = merged?.config;
  const { config, advisoryNotes, appliedPresets, verifiedCount, unverifiedCount } = buildInitConfig({
    report,
    existing,
    presets,
    autoDetectPresets,
  });

  const mergeInPlace = Boolean(values.merge && path.resolve(values.merge) === path.resolve(values.out!));
  try {
    await writeInitConfig(config, values.out!, { mergeInPlace });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    throw new Error(`Kept existing file ${values.out}. Choose a new --out path or use --merge and --out with the same config path.`);
  }
  const totalTools = Object.keys(config.tools).length;
  const presetLabel =
    appliedPresets.length > 0 ? ` (presets: ${appliedPresets.join(", ")})` : "";
  console.log(
    `Wrote ${plural(totalTools, "tool policy entry", "tool policy entries")}${presetLabel}: ${verifiedCount} verified, ${unverifiedCount} pending review (verified: false) to ${values.out}`,
  );
  if (advisoryNotes.length > 0) {
    console.log("\nAdvisory Review Notes:");
    for (const n of advisoryNotes) {
      console.log(`  - ${n}`);
    }
  }
  return 0;
}

async function handleInspect(args: string[]): Promise<number> {
  const { values, positionals } = parseCommandArgs("inspect", {
    args,
    strict: true,
    allowPositionals: true,
    options: {
      report: { type: "string" },
    },
  });

  const clusterId = positionals[0];
  if (!clusterId) throw new Error("Provide a cluster ID from the scan report after the command name.");
  if (!values.report) throw new Error("Missing required flag: --report <report.json>");

  const report = await readScanReport(values.report);
  const cluster = findCluster(report, clusterId);
  console.log(formatClusterInspect(cluster));
  return 0;
}

async function handleBlueprint(args: string[]): Promise<number> {
  const { values, positionals } = parseCommandArgs("blueprint", {
    args,
    strict: true,
    allowPositionals: true,
    options: {
      report: { type: "string" },
      out: { type: "string" },
      format: { type: "string" },
      name: { type: "string" },
    },
  });

  const clusterId = positionals[0];
  if (!clusterId) throw new Error("Provide a cluster ID from the scan report after the command name.");
  if (!values.report) throw new Error("Missing required flag: --report <report.json>");
  if (!values.out) throw new Error("Missing required flag: --out <dir|file.md>");

  const rawFmt = (values.format ?? (values.out.toLowerCase().endsWith(".md") ? "md" : "all")).toLowerCase();
  if (!["all", "md", "ts", "py", "mcp", "manifest"].includes(rawFmt)) {
    throw new Error(
      `Invalid --format "${values.format}". Expected one of: all, md, ts, py, mcp, manifest.`,
    );
  }
  const format = rawFmt as BlueprintFormat;

  const report = await readScanReport(values.report);
  const cluster = findCluster(report, clusterId);
  const bundle = compileClusterBlueprintBundle(cluster, report, {
    toolName: values.name,
  });
  const written = await writeBlueprintBundle(bundle, values.out, format);
  if (written.files.length === 1) {
    console.log(`Wrote workflow blueprint to ${written.files[0]}`);
  } else {
    console.log(`Wrote ${plural(written.files.length, "workflow file")} to ${written.outDir}:`);
    for (const f of written.files) {
      console.log(`  - ${f}`);
    }
  }
  return 0;
}

async function handleContract(args: string[]): Promise<number> {
  const { values, positionals } = parseCommandArgs("contract", {
    args,
    strict: true,
    allowPositionals: true,
    options: {
      report: { type: "string" },
      out: { type: "string", default: "contracts.schema.json" },
      config: { type: "string" },
      "no-config": { type: "boolean", default: false },
      "byte-headroom": { type: "string" },
      "latency-headroom": { type: "string" },
      "selector-tag": { type: "string" },
      "forbid-tag": { type: "string" },
      "forbid-excluded": { type: "boolean", default: false },
      "all-traces": { type: "boolean" },
      "require-outcome": { type: "string" },
      "required-arg": { type: "string" },
      "success-path": { type: "string" },
      "success-equals": { type: "string" },
      "success-present": { type: "string" },
      "success-text": { type: "string" },
      "success-arg": { type: "string" },
      "refused-path": { type: "string" },
      "refused-equals": { type: "string" },
      "allow-older-lookup": { type: "boolean", default: false },
      "allow-new-tools": { type: "boolean", default: false },
    },
  });

  if (!values.report) {
    throw new Error("Missing required flag: --report <report.json>");
  }
  const clusterId = positionals[0];
  const byteHeadroom = values["byte-headroom"] ? Number(values["byte-headroom"]) : undefined;
  const latencyHeadroom = values["latency-headroom"] ? Number(values["latency-headroom"]) : undefined;
  if (byteHeadroom !== undefined && (!Number.isFinite(byteHeadroom) || byteHeadroom <= 0)) {
    throw new Error("--byte-headroom must be a positive number.");
  }
  if (latencyHeadroom !== undefined && (!Number.isFinite(latencyHeadroom) || latencyHeadroom <= 0)) {
    throw new Error("--latency-headroom must be a positive number.");
  }

  const tool = values["require-outcome"];
  const arg = values["required-arg"];
  const successPresentPath = values["success-present"];
  const successText = values["success-text"];
  const successPath = successPresentPath ?? values["success-path"] ?? (successText !== undefined ? "$" : undefined);
  const expected = values["success-equals"];
  if (successText !== undefined) {
    if (successPresentPath !== undefined || expected !== undefined) {
      throw new Error("Use --success-text alone or with --success-path. It replaces --success-equals and --success-present.");
    }
    const problem = successTextProblem(successText);
    if (problem) throw new Error(`${problem} --success-text is the wording of a good reply, for example 'Ticket # assigned'.`);
  }
  const successArg = values["success-arg"];
  if (successArg !== undefined && (successPresentPath !== undefined || successText !== undefined || expected !== undefined || values["success-path"] === undefined)) {
    throw new Error("Use --success-arg with --success-path and nothing else. The reply then has to show, at that path, the value of that argument.");
  }
  if (successPresentPath === "$") {
    throw new Error("--success-present '$' would accept an error message as a success. Use --success-text with the wording of a good reply, or name a field that has an ID.");
  }
  if (successPresentPath !== undefined && (values["success-path"] !== undefined || expected !== undefined)) {
    throw new Error("Use --success-present alone, or use --success-path with --success-equals (not both).");
  }
  if ([tool, arg, successPath, expected].some(v => v !== undefined) && !(tool && arg && successPath)) {
    throw new Error("Use --require-outcome, --required-arg and --success-path (or --success-present or --success-text) together.");
  }
  const refusedPath = values["refused-path"];
  if (refusedPath !== undefined && !tool) throw new Error("--refused-path needs --require-outcome.");
  if (values["refused-equals"] !== undefined && refusedPath === undefined) throw new Error("--refused-equals needs --refused-path.");
  if (values["allow-older-lookup"] && !tool) throw new Error("--allow-older-lookup needs --require-outcome.");
  const parsedExpected =
    successPresentPath !== undefined
      ? undefined
      : expected === undefined || expected === "true"
        ? true
        : expected === "false"
          ? false
          : expected;
  if (values["all-traces"] && values["selector-tag"] !== undefined) {
    throw new Error("Choose either --selector-tag or --all-traces.");
  }
  const forbidTags = values["forbid-tag"]
    ? values["forbid-tag"].split(",").map((s) => s.trim()).filter(Boolean)
    : undefined;

  const report = await readScanReport(values.report);
  const { config: resolvedContractConfig, loadedFrom: contractConfigFrom } =
    await loadCliConfig(values);
  const config = contractConfigFrom ? resolvedContractConfig : undefined;
  const contractFile = buildContractFileFromReport(report, {
    clusterId,
    config,
    byteHeadroomMultiplier: byteHeadroom,
    latencyHeadroomMultiplier: latencyHeadroom,
    selectorTags: values["selector-tag"]
      ? values["selector-tag"].split(",").map((s) => s.trim()).filter(Boolean)
      : undefined,
    allTraces: values["all-traces"],
    outcome: tool && arg && successPath ? {
      canonicalToolKey: tool,
      requiredArgPath: arg,
      successPath,
      ...(successArg !== undefined ? { successArg } : successText !== undefined ? { successText } : successPresentPath !== undefined ? { successPresent: true as const } : { successEquals: parsedExpected }),
      ...(forbidTags?.length ? { forbidTagsAny: forbidTags } : {}),
      ...(values["forbid-excluded"] ? { forbidOnExcluded: true as const } : {}),
      ...(refusedPath !== undefined ? { refusedPath, refusedEquals: parseExpectedValue(values["refused-equals"]) ?? true } : {}),
      ...(values["allow-older-lookup"] ? { allowOlderLookup: true as const } : {}),
    } : undefined,
    enforceApprovedTools: !values["allow-new-tools"],
  });

  const writtenPath = await writeContractFile(contractFile, values.out!);
  console.log(
    `Wrote ${plural(contractFile.contracts.length, "workflow contract")} to ${writtenPath}`,
  );
  const listed = tool && describeListSource(contractFile.contracts[0]!);
  if (listed) console.error(listed);
  return 0;
}

/** One entry per run for `--format json`, without its steps. */
function jsonCaseDetails(caseDetails: CheckCaseDetail[], privacy: ScanPrivacySession) {
  return caseDetails.map(c => ({
    traceIndex: c.traceIndex,
    caseLabel: c.caseLabel,
    selection: c.selection,
    status: c.status,
    ...(c.reason ? { reason: c.reason } : {}),
    ...(c.issues?.length ? { issues: c.issues } : {}),
    ...(c.timingOverlapMs !== undefined ? { timingOverlapMs: c.timingOverlapMs } : {}),
    ...(c.writeCallCount !== undefined ? { writeCallCount: c.writeCallCount } : {}),
    ...(c.offendingTool ? { offendingTool: privacy.sanitizeLabel(c.offendingTool, "tool") } : {}),
    ...(c.mismatchedArgs ? { mismatchedArgs: c.mismatchedArgs } : {}),
    ...(c.alsoWrong ? { alsoWrong: c.alsoWrong.map(w => ({ tool: privacy.sanitizeLabel(w.tool, "tool"), argPath: w.argPath })) } : {}),
    ...(c.idComparison ? {
      idComparison: {
        readTool: privacy.sanitizeLabel(c.idComparison.readTool, "tool"),
        readPath: "",
        writeTool: privacy.sanitizeLabel(c.idComparison.writeTool, "tool"),
        argPath: c.idComparison.argPath,
        lookupToken: c.idComparison.lookupToken,
        writeToken: c.idComparison.writeToken,
        ...(c.idComparison.matchedCaseLabel ? { matchedCaseLabel: c.idComparison.matchedCaseLabel } : {}),
      },
    } : {}),
    totalDurationMs: c.totalDurationMs,
    steps: [],
  }));
}

/** The rule in ./review with the flags that `protect` used to print, and the policy that ci.sh uses. */
function useReviewFolder(values: { contract?: string; baseline?: string; config?: string; "no-config"?: boolean; "allow-performance-drift"?: boolean }): void {
  const inReview = (name: string) => path.join(REVIEW_FOLDER, name);
  values.contract = inReview("contract.json");
  if (values.baseline === undefined && existsSync(inReview("baseline.json"))) {
    values.baseline = inReview("baseline.json");
    values["allow-performance-drift"] = true;
  }
  if (values.config === undefined && !values["no-config"]) {
    if (existsSync(inReview("habaki.config.json"))) values.config = inReview("habaki.config.json");
    else values["no-config"] = true;
  }
  console.error(`Using the rule in ${REVIEW_FOLDER}/${values.baseline ? ", compared with its baseline" : ""}.`);
}

async function handleCheck(args: string[]): Promise<number> {
  const { values } = parseCommandArgs("check", {
    args,
    strict: true,
    options: {
      contract: { type: "string" },
      dir: { type: "string" },
      baseline: { type: "string" },
      "max-total-usd": { type: "string" },
      "strict-values": { type: "boolean", default: false },
      "allow-performance-drift": { type: "boolean", default: false },
      before: { type: "string" },
      file: { type: "string" },
      local: { type: "boolean", default: false },
      agents: { type: "string" },
      "claude-code": { type: "boolean", default: false },
      codex: { type: "boolean", default: false },
      "factory-droid": { type: "boolean", default: false },
      droid: { type: "boolean", default: false },
      antigravity: { type: "boolean", default: false },
      "gemini-cli": { type: "boolean", default: false },
      opencode: { type: "boolean", default: false },
      cursor: { type: "boolean", default: false },
      "sessions-dir": { type: "string" },
      offline: { type: "boolean", default: false },
      config: { type: "string" },
      "no-config": { type: "boolean", default: false },
      "strict-warnings": { type: "boolean", default: false },
      "allow-unverified": { type: "boolean", default: false },
      format: { type: "string", default: "text" },
      "include-trace-ids": { type: "boolean", default: false },
      since: { type: "string" },
      limit: { type: "string" },
      match: { type: "string" },
      "session-id": { type: "string" },
      out: { type: "string" },
      html: { type: "string" },
      share: { type: "boolean", default: false },
      "share-svg": { type: "string" },
      badge: { type: "string" },
      theme: { type: "string" },
      force: { type: "boolean", default: false },
      open: { type: "boolean", default: false },
    },
  });

  if (values.contract && values.dir) {
    throw new Error("Choose either --contract <contract.json> or --dir <reviews-dir>, not both.");
  }
  if (values.contract === undefined && values.dir === undefined && existsSync(path.join(REVIEW_FOLDER, "contract.json"))) {
    useReviewFolder(values);
  }
  if (!values.contract && !values.dir) {
    throw new Error("There is no saved rule in review/. Save one with habaki protect --file <good runs>, or name yours with --contract <contract.json> or --dir <reviews-dir>.");
  }
  if (values.dir && values.baseline) {
    throw new Error("--dir discovers each workflow's baseline.json automatically; omit --baseline.");
  }
  if (values.dir && values.before) {
    throw new Error("--before is only supported with single-contract --contract checks.");
  }
  if (values.dir && (values.html !== undefined || values.open || values.share || values["share-svg"] !== undefined || values.badge !== undefined)) {
    throw new Error("--html, --open, --share, --share-svg, and --badge are only supported with single-contract --contract checks.");
  }
  if (values["max-total-usd"] !== undefined && !values.baseline && !values.dir) {
    throw new Error("--max-total-usd requires --baseline <baseline.json> (or --dir with baseline.json).");
  }
  if (values["allow-performance-drift"] && !values.baseline && !values.dir) {
    console.error("--allow-performance-drift has no effect without --baseline <baseline.json>. This check covers the contract only.");
  }
  if (values["strict-values"] && !values.baseline && !values.dir) {
    console.error("--strict-values has no effect without --baseline <baseline.json>. This check covers the contract only.");
  }
  let maxTotalUsd: number | undefined;
  if (values["max-total-usd"] !== undefined) {
    if (!values["max-total-usd"].trim()) {
      throw new Error("--max-total-usd requires a non-negative number.");
    }
    maxTotalUsd = Number(values["max-total-usd"]);
    if (!Number.isFinite(maxTotalUsd) || maxTotalUsd < 0) {
      throw new Error("--max-total-usd requires a non-negative number.");
    }
  }
  if (values.html !== undefined && (!/\.html?$/i.test(values.html) || /^(?:[a-z]+:)?[\\/]{2}/i.test(values.html))) {
    throw new Error("Use --html with a new local .html or .htm file.");
  }
  const wantsCheckFactoryDroid = Boolean(values["factory-droid"] || values.droid);
  const sourceCount = [
    Boolean(values.file),
    Boolean(values.local),
    Boolean(values["claude-code"]),
    Boolean(values.codex),
    wantsCheckFactoryDroid,
    Boolean(values.antigravity),
    Boolean(values["gemini-cli"]),
    Boolean(values.opencode),
    Boolean(values.cursor),
  ].filter(Boolean).length;
  if (sourceCount === 0) {
    throw new Error(
      "Specify one trace source for check: --file <path|->, --local, --claude-code, --codex, --factory-droid, --antigravity, --gemini-cli, --opencode, or --cursor.",
    );
  }
  if (sourceCount > 1) {
    throw new Error("Specify only one trace source for check.");
  }
  checkSourceOptions(values);
  const theme = checkShareOptions(values);
  const fmt = values.format ?? "text";
  if (
    fmt !== "text" &&
    fmt !== "json" &&
    fmt !== "github" &&
    fmt !== "markdown" &&
    fmt !== "pr-comment" &&
    fmt !== "prompt"
  ) {
    throw new Error('Invalid --format value. Expected "text", "json", "github", "markdown", "pr-comment" or "prompt".');
  }

  if (
    values.before !== undefined &&
    ((fmt !== "text" && fmt !== "markdown" && fmt !== "pr-comment" && !values.html && !values.open && !values.share && values["share-svg"] === undefined && values.badge === undefined) || !values.before)
  ) {
    throw new Error("Use --before <trace-file> with text, --format markdown, --format pr-comment, --html/--open, or --share/--share-svg/--badge.");
  }
  if (values.before === "-" && values.file === "-") {
    throw new Error("Only one of --before and --file can read from stdin.");
  }

  const { config, loadedFrom: checkConfigFrom } = await loadCliConfig(values);
  void values.offline; // check is strictly zero-socket local/offline

  const checkSource: ScanSource = values.file
    ? "file"
    : values.local
      ? "local"
      : values["claude-code"]
        ? "claude_code"
        : values.codex
          ? "codex"
          : wantsCheckFactoryDroid
            ? "factory_droid"
            : values.antigravity
              ? "antigravity"
              : values["gemini-cli"]
                ? "gemini_cli"
                : values.opencode
                  ? "opencode"
                  : "cursor";

  let cachedStdinText: string | undefined;
  const loadCheckTraces = async (strictEvaluation: boolean): Promise<NormalizedTrace[]> => {
    if (values.file) {
      if (values.file === "-") {
        if (cachedStdinText === undefined) {
          const chunks: Buffer[] = [];
          for await (const chunk of process.stdin) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          cachedStdinText = Buffer.concat(chunks).toString("utf8");
        }
        try {
          return parseTraceText(cachedStdinText, config, { strictEvaluation }).traces;
        } catch (error) {
          throw describeTraceLoadError(error, "--file");
        }
      }
      const loaded = await loadTracesFromFile(values.file, config, { strictEvaluation }).catch(error => {
        throw describeTraceLoadError(error, "--file");
      });
      return loaded.traces;
    }
    if (values.local) {
      const limit = values.limit ? Number(values.limit) : 100;
      if (!Number.isInteger(limit) || limit < 1) {
        throw new Error("--limit must be a positive integer.");
      }
      const agents = values.agents ? parseLocalAgentList(values.agents) : undefined;
      const loaded = await loadTracesFromAllLocalAgents(
        {
          agents,
          since: values.since,
          limit,
          match: values.match,
          sessionIds: values["session-id"]
            ? values["session-id"].split(",").map((s) => s.trim()).filter(Boolean)
            : undefined,
        },
        config,
      );
      return loaded.traces;
    }
    const limit = values.limit ? Number(values.limit) : 50;
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error("--limit must be a positive integer.");
    }
    const loadFn = values["claude-code"]
      ? loadTracesFromClaudeCode
      : values.codex
        ? loadTracesFromCodex
        : wantsCheckFactoryDroid
          ? loadTracesFromFactoryDroid
          : values.antigravity
            ? loadTracesFromAntigravity
            : values["gemini-cli"]
              ? loadTracesFromGeminiCli
              : values.opencode
                ? loadTracesFromOpenCode
                : loadTracesFromCursor;
    const loaded = await loadFn(
      {
        rootPath: values["sessions-dir"],
        since: values.since,
        limit,
        match: values.match,
        sessionIds: values["session-id"]
          ? values["session-id"].split(",").map((s) => s.trim()).filter(Boolean)
          : undefined,
      },
      config,
    );
    return loaded.traces;
  };

  const useColor = Boolean(process.stdout.isTTY && !process.env.NO_COLOR);

  // Multi-workflow directory mode (`habaki check --dir <reviews-dir> --file <traces.json>`)
  if (values.dir) {
    const reviewsDir = path.resolve(values.dir);
    let dirStat;
    try {
      dirStat = await stat(reviewsDir);
    } catch {
      throw new Error("Could not find --dir. Pass a directory containing workflow review subdirectories.");
    }
    if (!dirStat.isDirectory()) {
      throw new Error("--dir must point to a directory containing workflow subdirectories.");
    }
    const entries = (await readdir(reviewsDir, { withFileTypes: true }))
      .filter(ent => ent.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name));

    const discovered: Array<{ name: string; contractPath: string; baselinePath?: string }> = [];
    for (const ent of entries) {
      const wfDir = path.join(reviewsDir, ent.name);
      const contractPath = path.join(wfDir, "contract.json");
      try {
        if (!(await stat(contractPath)).isFile()) continue;
      } catch (err) {
        if (errorCode(err) === "ENOENT") continue;
        throw new Error(`Could not inspect ${displayCliPath(contractPath) ?? contractPath}: ${describeError(err)}`);
      }
      const baselineCandidate = path.join(wfDir, "baseline.json");
      let baselinePath: string | undefined;
      try {
        if ((await stat(baselineCandidate)).isFile()) baselinePath = baselineCandidate;
      } catch (err) {
        if (errorCode(err) !== "ENOENT") {
          throw new Error(`Could not inspect ${displayCliPath(baselineCandidate) ?? baselineCandidate}: ${describeError(err)}`);
        }
      }
      // The name is shown inside a line of a log or a comment.
      discovered.push({ name: ciLog(markdownCode(ent.name)), contractPath, baselinePath });
    }
    if (discovered.length === 0) {
      throw new Error("No workflow subdirectories containing contract.json were found in --dir.");
    }
    if (maxTotalUsd !== undefined) {
      const missingBaselines = discovered.filter(w => !w.baselinePath).map(w => w.name);
      if (missingBaselines.length > 0) {
        throw new Error(
          `--max-total-usd cannot be enforced because these workflow(s) in --dir are missing baseline.json: ${missingBaselines.join(", ")}.`,
        );
      }
    }

    const traceCache = new Map<boolean, NormalizedTrace[]>();
    const getTraces = async (strict: boolean) => {
      if (!traceCache.has(strict)) {
        traceCache.set(strict, await loadCheckTraces(strict));
      }
      return traceCache.get(strict)!;
    };

    const wfResults: Array<{
      name: string;
      contractPath: string;
      contractFile: BehavioralContractFile;
      checkReport: ReturnType<typeof checkTracesAgainstContract>;
      caseDetails: CheckCaseDetail[];
      caseNotes: CaseLabelNotes;
      diff?: ReportDiff;
      diffFailing: boolean;
      passed: boolean;
    }> = [];

    for (const wf of discovered) {
      const wfContract = await readContractFile(wf.contractPath).catch(error => {
        throw describeContractLoadError(error);
      });
      const wfTraces = await getTraces(wfContract.schemaVersion >= 2);
      const wfCaseDetails: CheckCaseDetail[] = [];
      const wfCheck = checkTracesAgainstContract(wfTraces, wfContract, {
        config: checkConfigFrom ? config : undefined,
        strictWarnings: values["strict-warnings"],
        allowUnverified: Boolean(values["allow-unverified"]),
        includeTraceIds: values["include-trace-ids"],
        onCaseDetail: detail => wfCaseDetails.push(detail),
      });

      let wfDiff: ReportDiff | undefined;
      let wfDiffFailing = false;
      if (wf.baselinePath) {
        const baselineReport = await readScanReport(wf.baselinePath);
        const candidateScan = analyzeTraces(wfTraces, {
          source: checkSource,
          config,
          pseudonymizeTraceIds: wfContract.schemaVersion >= 2 && !values["include-trace-ids"],
        });
        if (wfContract.schemaVersion >= 2) {
          attachEfficiency(candidateScan, wfTraces, wfContract, config, { like: baselineReport });
        }
        markAcceptedCalls(candidateScan, wfContract);
        markAllowedRetries(candidateScan, wfContract, wfTraces);
        wfDiff = diffScanReports(baselineReport, candidateScan, { maxTotalUsd, strictValues: values["strict-values"] });
        wfDiffFailing = evaluateDiffFailure(wfDiff, Boolean(values["allow-performance-drift"])).failing;
      }

      wfResults.push({
        name: wf.name,
        contractPath: wf.contractPath,
        contractFile: wfContract,
        checkReport: wfCheck,
        caseDetails: wfCaseDetails,
        caseNotes: caseNotesFor(wfTraces, wfContract, !values.file),
        diff: wfDiff,
        diffFailing: wfDiffFailing,
        passed: wfCheck.passed && !wfDiffFailing,
      });
    }

    const allPassed = wfResults.every(r => r.passed);
    const unscopedMulti =
      wfResults.length > 1
        ? wfResults.filter(r => r.contractFile.contracts.some(c => !c.selector?.tagsAny?.length)).map(r => r.name)
        : [];
    const dirPrivacy = new ScanPrivacySession();
    const dirPolicyFlag = policyFlagFor(values.config, checkConfigFrom);
    const dirJsonPayload = {
      passed: allPassed,
      workflowsChecked: wfResults.length,
      ...(unscopedMulti.length > 0 ? { warnings: [`Unscoped (--all-traces) workflows in multi-workflow --dir check: ${unscopedMulti.join(", ")}. Protect each workflow with --selector-tag when sharing a candidate file.`] } : {}),
      workflows: wfResults.map(r => ({
        workflow: r.name,
        passed: r.passed,
        check: r.checkReport,
        ...(r.diff ? { diff: r.diff, diffFailing: r.diffFailing } : {}),
        ...(r.caseDetails.length > 0 ? { caseDetails: jsonCaseDetails(r.caseDetails, dirPrivacy) } : {}),
      })),
    };
    if (fmt === "json" && values.out) {
      const passing = wfResults.filter(r => r.passed).length;
      await saveJsonAndSummarize(values.out, dirJsonPayload,
        `${allPassed ? "PASS" : "FAIL"}: ${passing} of ${wfResults.length} workflows passed.`);
    } else if (fmt === "json") {
      console.log(JSON.stringify(dirJsonPayload, null, 2));
    } else if (fmt === "markdown" || fmt === "pr-comment") {
      const lines: string[] = [];
      if (fmt === "pr-comment") lines.push("<!-- habaki-pr-comment -->");
      lines.push(`## ${allPassed ? "✅" : "❌"} habaki check --dir · ${wfResults.filter(r => r.passed).length}/${wfResults.length} workflows passed`);
      if (unscopedMulti.length > 0) {
        lines.push("", `> **Note:** Workflow(s) \`${unscopedMulti.join("`, `")}\` use whole-suite (\`--all-traces\`) scope. When checking a shared candidate file across multiple workflows, protect each workflow with \`--selector-tag\`.`);
      }
      lines.push("");
      lines.push("| Workflow | Status | Outcomes | Violations | Unverified | Diff |");
      lines.push("| :--- | :--- | :--- | ---: | ---: | :--- |");
      for (const r of wfResults) {
        const status = r.passed
          ? "PASS"
          : !r.checkReport.passed && r.checkReport.violations.length === 0 && (r.checkReport.outcomes?.unverified ?? 0) > 0
            ? "UNVERIFIED"
            : "FAIL";
        const outStr = r.checkReport.outcomes
          ? `${r.checkReport.outcomes.succeeded}/${r.checkReport.outcomes.eligible}`
          : plural(r.checkReport.tracesChecked, "trace");
        const diffStr = !r.diff ? "-" : r.diffFailing ? `REGRESSIONS (${r.diff.regressionReasons.length})` : r.diff.efficiency.casesNotCompared ? "clean, cases not compared" : "clean";
        lines.push(`| \`${r.name.replaceAll("|", "\\|")}\` | ${status} | ${outStr} | ${r.checkReport.violations.length} | ${r.checkReport.outcomes?.unverified ?? 0} | ${diffStr} |`);
      }
      for (const r of wfResults) {
        // A failing workflow has its own section below, which says it too.
        if (r.checkReport.acceptedCalls && r.passed) lines.push("", `\`${r.name}\` accepts: ${describeAcceptedCalls(r.checkReport.acceptedCalls)}`);
      }
      for (const r of wfResults.filter(x => !x.passed)) {
        const displayContract = path.join(path.basename(reviewsDir), r.name, "contract.json");
        lines.push("", `---`, "", `### Workflow: \`${r.name}\``, "");
        lines.push(
          demoteMarkdownHeadings(
            formatCheckMarkdown(r.checkReport, undefined, {
              caseDetails: r.caseDetails,
              caseNotes: { fromSessions: !values.file },
              contractFile: r.contractFile,
              contractPath: displayContract,
              diffFailing: r.diffFailing,
              verifyPolicyFlag: dirPolicyFlag,
            }),
            3,
          ),
        );
        if (r.diff && r.diffFailing) {
          lines.push("", demoteMarkdownHeadings(formatReportDiff(r.diff, "markdown"), 2));
        }
      }
      if (fmt === "pr-comment" && !allPassed) {
        const prompts = wfResults
          .filter(r => !r.passed)
          .map(r => `[${r.name}]\n${formatCheckPrompt(r.checkReport, {
            caseDetails: r.caseDetails,
            contractFile: r.contractFile,
            contractPath: path.join(path.basename(reviewsDir), r.name, "contract.json"),
            diff: r.diff,
            diffFailing: r.diffFailing,
            allowPerformanceDrift: Boolean(values["allow-performance-drift"]),
            verifyPolicyFlag: dirPolicyFlag,
          })}`)
          .join("\n\n---\n\n");
        lines.push(
          "",
          "<details>",
          "<summary>Copy fix prompt for Claude Code / Codex / Cursor</summary>",
          "",
          "```text",
          prompts,
          "```",
          "",
          "</details>",
        );
      }
      console.log(ciLog(lines.join("\n")));
    } else if (fmt === "prompt") {
      const failing = wfResults.filter(r => !r.passed);
      if (failing.length === 0) {
        console.log(`${wfResults.length === 1 ? "The workflow" : `All ${wfResults.length} workflows`} passed. No repairs needed.`);
      } else {
        console.log(ciLog(
          failing
            .map(r => `=== Workflow: ${r.name} ===\n${formatCheckPrompt(r.checkReport, {
              caseDetails: r.caseDetails,
              contractFile: r.contractFile,
              contractPath: path.join(path.basename(reviewsDir), r.name, "contract.json"),
              diff: r.diff,
              diffFailing: r.diffFailing,
              allowPerformanceDrift: Boolean(values["allow-performance-drift"]),
              verifyPolicyFlag: dirPolicyFlag,
            })}`)
            .join("\n\n"),
        ));
      }
    } else if (fmt === "github") {
      for (const r of wfResults) {
        console.log(`[${r.name}]`);
        console.log(formatCheckReport(r.checkReport, "github", { diffFailing: r.diffFailing, caseDetails: r.caseDetails, caseNotes: { fromSessions: !values.file } }));
        if (r.diff && r.diffFailing) {
          const safeReasons = r.diff.regressionReasons.map(x => sanitizeDiffRegressionReason(x, dirPrivacy));
          console.log(`::error title=habaki diff regression (${githubLogText(r.name, true)})::${githubLogText(safeReasons.join(", "))}`);
        }
      }
    } else {
      const paint = (code: string, s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
      const passedCount = wfResults.filter(r => r.passed).length;
      const lines: string[] = [
        `${allPassed ? paint("32", "✓ PASS") : paint("31", "✗ FAIL")}  Multi-workflow check: ${passedCount}/${wfResults.length} workflows passed`,
        "",
      ];
      if (unscopedMulti.length > 0) {
        lines.push(
          paint("33", `Note: Workflow(s) ${unscopedMulti.join(", ")} use --all-traces scope. When checking a shared candidate file across multiple workflows, protect each workflow with --selector-tag.`),
          "",
        );
      }
      const nameWidth = Math.max(12, ...wfResults.map(r => r.name.length + 2));
      lines.push(`  ${"WORKFLOW".padEnd(nameWidth)} ${"STATUS".padEnd(12)} ${"OUTCOMES".padEnd(14)} DIFF`);
      lines.push(`  ${"─".repeat(nameWidth + 40)}`);
      for (const r of wfResults) {
        const status = r.passed
          ? "PASS"
          : !r.checkReport.passed && r.checkReport.violations.length === 0 && (r.checkReport.outcomes?.unverified ?? 0) > 0
            ? "UNVERIFIED"
            : "FAIL";
        const outStr = r.checkReport.outcomes
          ? `${r.checkReport.outcomes.succeeded}/${r.checkReport.outcomes.eligible} done`
          : plural(r.checkReport.tracesChecked, "trace");
        const diffStr = !r.diff ? "-" : r.diffFailing ? `FAIL (${r.diff.regressionReasons.length})` : r.diff.efficiency.casesNotCompared ? "clean, cases not compared" : "clean";
        lines.push(`  ${r.name.padEnd(nameWidth)} ${status.padEnd(12)} ${outStr.padEnd(14)} ${diffStr}`);
      }
      for (const r of wfResults) {
        if (r.checkReport.acceptedCalls && r.passed) lines.push("", `${r.name} accepts: ${describeAcceptedCalls(r.checkReport.acceptedCalls)}`);
      }
      for (const r of wfResults.filter(x => !x.passed)) {
        lines.push("", `── ${r.name} ──`);
        lines.push(formatCheckReport(r.checkReport, "text", {
          caseDetails: r.caseDetails,
          caseNotes: r.caseNotes,
          contractFile: r.contractFile,
          color: useColor,
          diffFailing: r.diffFailing,
        }));
        if (r.diff && r.diffFailing) {
          lines.push("", formatReportDiff(r.diff, "text"));
        }
      }
      print(lines.join("\n"));
    }

    if (values.out && fmt !== "json") {
      await writePrivateJson(values.out, dirJsonPayload);
    }
    return allPassed ? 0 : 1;
  }

  // Single-contract check mode
  const contractFile = await readContractFile(values.contract!).catch(error => {
    throw describeContractLoadError(error);
  });
  const fileOptions = { strictEvaluation: contractFile.schemaVersion >= 2 };
  const traces = await loadCheckTraces(fileOptions.strictEvaluation);

  const caseDetails: CheckCaseDetail[] = [];
  const checkOptions = {
    config: checkConfigFrom ? config : undefined,
    strictWarnings: values["strict-warnings"],
    allowUnverified: Boolean(values["allow-unverified"]),
    includeTraceIds: values["include-trace-ids"],
    onCaseDetail: (detail: CheckCaseDetail) => caseDetails.push(detail),
  };
  const checkReport = checkTracesAgainstContract(traces, contractFile, checkOptions);
  const beforeLoaded = values.before
    ? await loadTracesFromFile(values.before, config, fileOptions).catch(async error => {
      if (values.before && values.before !== "-") {
        try {
          const parsed = JSON.parse(await readFile(values.before, "utf8")) as Record<string, unknown>;
          if (
            parsed &&
            typeof parsed === "object" &&
            !Array.isArray(parsed) &&
            Array.isArray(parsed.contractsEvaluated) &&
            Array.isArray(parsed.violations)
          ) {
            throw new Error(
              '--before on "habaki check" expects raw trace exports (JSON/JSONL). To compare two saved CheckReport JSONs, use "habaki share --from-check after.json --before before.json".',
            );
          }
        } catch (inner) {
          if (inner instanceof Error && inner.message.includes("habaki share --from-check")) {
            throw inner;
          }
        }
      }
      throw describeTraceLoadError(error, "--before");
    })
    : undefined;
  const beforeCaseDetails: CheckCaseDetail[] = [];
  const beforeComparison = beforeLoaded && {
    previous: checkTracesAgainstContract(beforeLoaded.traces, contractFile, {
      config: checkOptions.config,
      strictWarnings: checkOptions.strictWarnings,
      allowUnverified: checkOptions.allowUnverified,
      includeTraceIds: checkOptions.includeTraceIds,
      onCaseDetail: (detail: CheckCaseDetail) => beforeCaseDetails.push(detail),
    }),
    caseDetails: beforeCaseDetails,
    sameCases: sameEvaluationCases(beforeLoaded.traces, traces),
  };

  // Optional unified baseline diff (check + scan + diff in one pass!)
  let diff: ReportDiff | undefined;
  let diffDrift = 0;
  let diffFailing = false;
  let efficiency;
  let beforeEfficiency;
  const wantsShare = Boolean(values.share || values["share-svg"] !== undefined || values.badge !== undefined);
  const needsScan = Boolean(
    values.baseline ||
    ((fmt === "pr-comment" || fmt === "json" || values.html || values.open || wantsShare || Boolean(values.out)) &&
      contractFile.schemaVersion >= 2 &&
      traces.length > 0),
  );
  if (needsScan) {
    const candidateScan = analyzeTraces(traces, {
      source: checkSource,
      config,
      pseudonymizeTraceIds: contractFile.schemaVersion >= 2 && !values["include-trace-ids"],
    });
    const baselineReport = values.baseline ? await readScanReport(values.baseline).catch(() => {
      throw new Error("Could not read --baseline. Pass a valid JSON baseline report from habaki protect, habaki rebaseline, or habaki scan --out.");
    }) : undefined;
    if (contractFile.schemaVersion >= 2) {
      attachEfficiency(candidateScan, traces, contractFile, config, baselineReport && { like: baselineReport });
      efficiency = candidateScan.summary.efficiency;
    }
    if ((wantsShare || values.html || values.open) && beforeLoaded && contractFile.schemaVersion >= 2 && beforeLoaded.traces.length > 0) {
      const beforeScan = analyzeTraces(beforeLoaded.traces, {
        source: "file",
        config,
        pseudonymizeTraceIds: !values["include-trace-ids"],
      });
      attachEfficiency(beforeScan, beforeLoaded.traces, contractFile, config);
      beforeEfficiency = beforeScan.summary.efficiency;
    }
    if (baselineReport) {
      markAcceptedCalls(candidateScan, contractFile);
      markAllowedRetries(candidateScan, contractFile, traces);
      diff = diffScanReports(baselineReport, candidateScan, { maxTotalUsd, strictValues: values["strict-values"] });
      // Only a baseline keeps these. The result has the names of the arguments that differ.
      delete candidateScan.summary.efficiency?.caseValues;
      const evalRes = evaluateDiffFailure(diff, Boolean(values["allow-performance-drift"]));
      diffDrift = evalRes.drift;
      diffFailing = evalRes.failing;
    }
  }

  const combinedPassed = checkReport.passed && !diffFailing;
  const allowPerfDrift = Boolean(values["allow-performance-drift"]);
  const safeContractDisplay = (() => {
    const rel = path.relative(process.cwd(), path.resolve(values.contract!));
    return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : "review/contract.json";
  })();
  const verifyPolicyFlag = policyFlagFor(values.config, checkConfigFrom);
  const singlePrivacy = new ScanPrivacySession();

  const sanitizedCaseDetails = jsonCaseDetails(caseDetails, singlePrivacy);
  const checkJsonPayload = {
    ...checkReport,
    passed: combinedPassed,
    ...(diff ? { diff, diffFailing } : {}),
    ...(efficiency ? { efficiency } : {}),
    ...(sanitizedCaseDetails.length > 0 ? { caseDetails: sanitizedCaseDetails } : {}),
  };

  const checkSourceLabel =
    values.file === "-"
      ? "stdin"
      : values.file
        ? path.basename(values.file)
        : values.local
          ? "local sessions"
          : values["claude-code"]
            ? "Claude Code sessions"
            : values.codex
              ? "Codex sessions"
              : wantsCheckFactoryDroid
                ? "Factory Droid sessions"
                : values.antigravity
                  ? "Antigravity sessions"
                  : values["gemini-cli"]
                    ? "Gemini CLI sessions"
                    : values.opencode
                      ? "OpenCode sessions"
                      : values.cursor
                        ? "Cursor sessions"
                        : undefined;

  const caseNotes = caseNotesFor(traces, contractFile, !values.file);
  const sharedNotes = { fromSessions: !values.file };
  if (fmt === "markdown") {
    const md = formatCheckMarkdown(checkReport, beforeComparison, {
      caseDetails,
      caseNotes: sharedNotes,
      contractFile,
      contractPath: safeContractDisplay,
      diffFailing,
      verifyPolicyFlag,
    });
    console.log(ciLog(diff ? `${md}\n\n${formatReportDiff(diff, "markdown")}` : md));
  } else if (fmt === "pr-comment") {
    console.log(ciLog(formatPrComment(checkReport, {
      caseDetails,
      caseNotes: sharedNotes,
      contractFile,
      contractPath: safeContractDisplay,
      comparison: beforeComparison,
      diff,
      diffFailing,
      allowPerformanceDrift: allowPerfDrift,
      efficiency,
      verifyPolicyFlag,
    })));
  } else if (fmt === "prompt") {
    console.log(ciLog(formatCheckPrompt(checkReport, {
      caseDetails,
      contractFile,
      contractPath: safeContractDisplay,
      diff,
      diffFailing,
      allowPerformanceDrift: allowPerfDrift,
      verifyPolicyFlag,
    })));
  } else if (fmt === "json" && values.out) {
    await saveJsonAndSummarize(values.out, checkJsonPayload, checkSummaryLine(checkReport, combinedPassed, diffFailing));
  } else if (fmt === "json") {
    console.log(JSON.stringify(checkJsonPayload, null, 2));
  } else if (fmt === "github") {
    const gh = formatCheckReport(checkReport, "github", { diffFailing, caseDetails, caseNotes: sharedNotes });
    if (diff && diffFailing) {
      const safeReasons = diff.regressionReasons.map(r => sanitizeDiffRegressionReason(r, singlePrivacy));
      console.log(`${gh}\n::error title=habaki diff regression::${githubLogText(safeReasons.join(", "))}`);
    } else {
      console.log(gh);
    }
  } else {
    const rendered = formatCheckReport(checkReport, "text", {
      caseDetails,
      caseNotes,
      contractFile,
      color: useColor,
      diffFailing,
      sourceLabel: checkSourceLabel,
      before: beforeComparison
        ? { report: beforeComparison.previous, caseDetails: beforeComparison.caseDetails, sameCases: beforeComparison.sameCases }
        : undefined,
    });
    if (diff) {
      const driftNote = diffDrift && !diffFailing
        ? "\n\nOnly tool latency or output size changed. This does not fail the comparison."
        : "";
      const rebaselineTip = diff.regressionReasons.includes("evaluation_cases_missing")
        ? "\n\nTip: If you intentionally checked a different or expanded eval suite, run `habaki rebaseline` to refresh baseline.json or omit --baseline."
        : "";
      print(`${combinedPassed ? withValueNote(rendered, diff.efficiency) : rendered}\n\n${formatReportDiff(diff, "text")}${driftNote}${rebaselineTip}`);
    } else {
      print(rendered);
    }
  }

  if (values.out && fmt !== "json") {
    await writePrivateJson(values.out, checkJsonPayload);
    if (fmt === "text") console.error(`Saved JSON to ${values.out}`);
  }
  if (values.html || values.open) {
    const targetHtml = values.html ?? privateTempFile("habaki-check-report.html");
    const htmlContent = renderCheckHtmlReport({
      report: checkReport,
      contractFile,
      caseDetails,
      efficiency,
      diff,
      diffFailing,
      allowPerformanceDrift: allowPerfDrift,
      contractPath: safeContractDisplay,
      sourceLabel: checkSourceLabel,
      fromSessions: !values.file,
      before: beforeComparison
        ? {
            report: beforeComparison.previous,
            caseDetails: beforeComparison.caseDetails,
            sameCases: beforeComparison.sameCases,
            efficiency: beforeEfficiency,
          }
        : undefined,
    });
    const writtenHtml = await writeCheckHtmlReport(htmlContent, targetHtml, { overwrite: Boolean(values.force) }).catch(err => {
      const code = errorCode(err);
      if (code === "ELOOP" || code === "EISDIR") {
        throw new Error("Cannot write --html to a symlink or directory. Choose a regular local .html file.");
      }
      if (code === "EEXIST") {
        throw new Error("Choose a new --html file or pass --force to overwrite an existing regular file.");
      }
      throw new Error("Could not write --html file. Check directory permissions and try again.");
    });
    if (!values.open) console.error(`Visual check report written to ${writtenHtml}`);
    else if (await openHtmlFileInBrowser(writtenHtml)) console.error(`Opened visual check report: ${writtenHtml}`);
  }
  await emitInlineShareArtifacts(
    {
      kind: "check",
      report: checkReport,
      ...(beforeComparison ? { before: beforeComparison.previous, sameCases: beforeComparison.sameCases } : {}),
      gatePassed: combinedPassed,
      diffFailing,
      ...(diff?.regressionReasons.length ? { diffRegressionReasons: diff.regressionReasons } : {}),
      ...(efficiency ? { efficiency } : {}),
      ...(beforeEfficiency ? { beforeEfficiency } : {}),
      ...(checkSourceLabel ? { sourceLabel: checkSourceLabel } : {}),
      caseDetails,
    },
    {
      share: values.share,
      shareSvg: values["share-svg"],
      badge: values.badge,
      theme,
      force: values.force,
      color: useColor,
      toStderr: fmt === "json" || fmt === "markdown" || fmt === "pr-comment" || fmt === "prompt",
    },
  );
  return combinedPassed ? 0 : 1;
}

async function handleRebaseline(args: string[]): Promise<number> {
  const { values } = parseCommandArgs("rebaseline", {
    args,
    strict: true,
    options: {
      contract: { type: "string" },
      file: { type: "string" },
      out: { type: "string" },
      config: { type: "string" },
      "no-config": { type: "boolean", default: false },
      offline: { type: "boolean", default: false },
      "allow-unverified": { type: "boolean", default: false },
      "strict-warnings": { type: "boolean", default: false },
      "keep-values": { type: "boolean", default: false },
      force: { type: "boolean", default: false },
    },
  });

  const missing = [
    !values.contract && "--contract",
    !values.file && "--file",
    !values.out && "--out",
  ].filter(Boolean) as string[];
  if (missing.length > 0) {
    throw new Error(
      `Missing required flag${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}. Run "habaki rebaseline --help" for usage.`,
    );
  }
  if (values.file === "-" || values.out === "-") {
    throw new Error('Use explicit local files with --file and --out (stdin "-" is not supported).');
  }
  void values.offline;

  const contractFile = await readContractFile(values.contract!).catch(error => {
    throw describeContractLoadError(error);
  });
  const { config, loadedFrom } = await loadCliConfig(values);

  const strictEvaluation = contractFile.schemaVersion >= 2;
  const loaded = await loadTracesFromFile(values.file!, config, { strictEvaluation }).catch(error => {
    throw describeTraceLoadError(error, "--file");
  });
  const traces = loaded.traces;

  const caseDetails: CheckCaseDetail[] = [];
  const checkReport = checkTracesAgainstContract(traces, contractFile, {
    config: loadedFrom ? config : undefined,
    strictWarnings: values["strict-warnings"],
    allowUnverified: Boolean(values["allow-unverified"]),
    onCaseDetail: detail => caseDetails.push(detail),
  });

  const useColor = Boolean(process.stdout.isTTY && !process.env.NO_COLOR);
  const unverifiedCount = checkReport.outcomes?.unverified ?? 0;
  const zeroVerified = Boolean(checkReport.outcomes && checkReport.outcomes.eligible > 0 && checkReport.outcomes.succeeded === 0);
  if (!checkReport.passed || zeroVerified || (!values["allow-unverified"] && unverifiedCount > 0)) {
    print(formatCheckReport(checkReport, "text", { caseDetails, caseNotes: caseNotesFor(traces, contractFile, false), contractFile, color: useColor }));
    const reasonMsg = zeroVerified
      ? "Refusing to rebaseline because 0 eligible cases were verified (cannot create a baseline with zero verified completions)."
      : "Refusing to rebaseline because evaluation traces did not pass the contract. Fix the failing cases first.";
    console.error(`Error: ${reasonMsg}`);
    return 1;
  }

  const priorBaseline = values.force ? await readScanReport(values.out!).catch(() => undefined) : undefined;
  const baseline = analyzeTraces(traces, { source: "file", config, pseudonymizeTraceIds: true });
  if (contractFile.schemaVersion >= 2) {
    attachEfficiency(baseline, traces, contractFile, config, { earlier: priorBaseline });
  }
  const nextEff = baseline.summary.efficiency;
  const priorValues = priorBaseline?.summary.efficiency?.caseValues;
  const comparedValues = compareCaseValues(priorValues ?? [], nextEff?.caseValues ?? []);
  const changedValues = [...comparedValues.changed, ...comparedValues.otherwise];
  // Somebody accepted these with --keep-values, and a refresh for the cost alone would drop them without a word.
  const droppedAnswers = values["keep-values"] ? [] : (priorValues ?? []).flatMap(({ tool, cases }) => cases.filter(({ key, calls }) =>
    calls.length > (nextEff?.caseValues?.find(item => item.tool === tool)?.cases.find(item => item.key === key)?.calls.length ?? calls.length)));
  if (values["keep-values"]) {
    if (nextEff?.caseValues && priorValues) nextEff.caseValues = withEarlierAnswers(nextEff.caseValues, priorValues);
    else console.error("--keep-values has no effect, because --out has no baseline with values.");
  }
  const serialized = JSON.stringify(baseline, sharedReportField, 2) + "\n";

  // Check if an existing baseline at --out had cases that would be dropped so we can warn explicitly.
  let droppedCasesNote = "";
  if (priorBaseline?.summary.efficiency && nextEff) {
    const { missingCases = [], regressions } = compareEfficiency(priorBaseline, baseline);
    if (missingCases.length) {
      droppedCasesNote = ` (note: ${plural(missingCases.length, "prior baseline case")} removed: ${missingCases.slice(0, 5).join(", ")}${missingCases.length > 5 ? ", ..." : ""})`;
    } else if (regressions.includes("evaluation_cases_missing")) {
      droppedCasesNote = " (note: at least one prior baseline case was removed)";
    }
  }

  const writtenPath = await writePrivateFile(values.out!, serialized, { overwrite: Boolean(values.force) }).catch(err => {
    const code = errorCode(err);
    if (code === "ELOOP" || code === "EISDIR") {
      throw new Error("Cannot write --out to a symlink or directory. Choose a regular local file.");
    }
    if (code === "EEXIST") {
      throw new Error("--out already exists. Pass --force to overwrite an existing regular baseline file.");
    }
    throw new Error("Could not write baseline file to --out. Check directory permissions and try again.");
  });

  const eff = nextEff;
  const summaryDetail = eff
    ? `${plural(traces.length, "case")} · ${eff.succeeded}/${eff.eligible} verified`
    : plural(traces.length, "trace");
  console.log(`Updated baseline (${summaryDetail})${droppedCasesNote} → ${writtenPath}`);
  if (nextEff) console.log(describeSavedValues(nextEff.caseValues));
  if (changedValues.length) {
    console.log(`${plural(changedValues.length, "case")} ${values["keep-values"] ? "may now send either value" : `${changedValues.length === 1 ? "is" : "are"} now compared with other values`}: ${listCases(changedValues)}. Check that this is what you want.`);
  }
  if (droppedAnswers.length) {
    console.log(`${plural(droppedAnswers.length, "case")} had more right answers in the old baseline than in these runs. To keep them, restore the old file and run this again with --keep-values.`);
  }
  return 0;
}

async function handleDiff(args: string[]): Promise<number> {
  const { values, positionals } = parseCommandArgs("diff", {
    args,
    strict: true,
    allowPositionals: true,
    options: {
      format: { type: "string", default: "text" },
      "fail-on-regression": { type: "boolean", default: false },
      "strict-values": { type: "boolean", default: false },
      "allow-performance-drift": { type: "boolean", default: false },
      "max-total-usd": { type: "string" },
      out: { type: "string" },
    },
  });

  const beforePath = positionals[0];
  const afterPath = positionals[1];
  if (!beforePath || !afterPath) {
    throw new Error("Usage: habaki diff <before-report.json> <after-report.json> [--format text|markdown|json] [--fail-on-regression] [--max-total-usd <amount>] [--out <path>]");
  }
  const fmt = values.format ?? "text";
  if (fmt !== "text" && fmt !== "markdown" && fmt !== "json") {
    throw new Error(`Invalid --format "${fmt}". Expected "text", "markdown", or "json".`);
  }

  const before = await readScanReport(beforePath);
  const after = await readScanReport(afterPath);
  const budget = values["max-total-usd"];
  const diff = diffScanReports(before, after, { maxTotalUsd: budget === undefined ? undefined : Number(budget), strictValues: values["strict-values"] });
  const rendered = formatReportDiff(diff, fmt);
  if (fmt === "json" && values.out) {
    const count = diff.regressionReasons.length;
    await saveJsonAndSummarize(values.out, diff,
      count ? `${count} regression${count === 1 ? "" : "s"} found.` : "No regressions found.");
  } else {
    console.log(fmt === "json" ? rendered : ciLog(rendered));
    if (values.out) await writePrivateFile(values.out, rendered.endsWith("\n") ? rendered : rendered + "\n");
  }
  // Drift stays visible in the report. Completion, cost, error rate and security changes still fail.
  const drift = values["allow-performance-drift"]
    ? diff.tools.deltas.flatMap(t => t.regressions).filter(r => r.startsWith("p95_")).length
    : 0;
  const failing = diff.regressionReasons.length > drift;
  if (drift && !failing && fmt !== "json") {
    console.log("\nOnly tool latency or output size changed. This does not fail the comparison.");
  }
  if ((values["fail-on-regression"] && failing) ||
      diff.efficiency.regressions.some(reason => reason.startsWith("total_budget_"))) {
    return 1;
  }
  return 0;
}

// Only execute CLI automatically when invoked as entrypoint (works across node, npx, npm link, Linux/macOS/Windows)
function isDirectCliInvocation(): boolean {
  const arg1 = process.argv[1];
  if (!arg1) return false;
  try {
    const selfPath = realpathSync(fileURLToPath(import.meta.url));
    const entryPath = realpathSync(arg1);
    if (selfPath === entryPath) return true;
  } catch {
    // Fall back to normalized path suffix check if symlink resolution fails
  }
  const normalized = arg1.replace(/\\/g, "/");
  const base = path.basename(normalized);
  return (
    normalized.endsWith("/cli.js") ||
    normalized.endsWith("/cli.ts") ||
    base === "habaki" ||
    base === "habaki.cmd" ||
    base === "habaki.ps1"
  );
}

/**
 * "habaki ... | head" closes the pipe early. Ignore that instead of crashing, and let the command
 * finish so a failing check still exits 1.
 */
function tolerateClosedPipes(): void {
  for (const stream of [process.stdout, process.stderr]) {
    stream.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") throw error;
    });
  }
}

if (isDirectCliInvocation()) {
  tolerateClosedPipes();
  const nodeWarning = oldNodeWarning(process.versions.node);
  if (nodeWarning) console.error(nodeWarning);
  const code = await runCli(process.argv.slice(2));
  process.exitCode = code;
}
