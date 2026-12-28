import { existsSync, mkdtempSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { parseCommandArgs } from "../cli-args.js";
import { parseExpectedValue } from "../cli-options.js";
import { checkTracesAgainstContract } from "../analyze/check.js";
import { attachEfficiency } from "../analyze/efficiency.js";
import { acceptedCallsOf, parseAcceptedCall, type AcceptedCall } from "../analyze/accepted-calls.js";
import { successTextProblem } from "../analyze/success-text.js";
import { analyzeTraces } from "../analyze/pipeline.js";
import { ScanPrivacySession } from "../analyze/redact.js";
import { describeConfigProblem, emptyConfig, readHabakiConfig, resolveToolPolicy, withObservedPolicies, type HabakiConfig } from "../config.js";
import { openHtmlFileInBrowser, renderCheckHtmlReport, writeCheckHtmlReport } from "../emit/check-html.js";
import { TraceDepthError } from "../ingest/depth.js";
import { isTooLarge, loadTracesFromFile, OBSERVATION_IDS_ONLY, traceErrorPlace } from "../ingest/file.js";
import { describeSuccess, isSafeStaticJsonPath, OutcomeRuleSchema, type BehavioralContractFile, type CheckCaseDetail } from "../ir/contract.js";
import { detectExportFormat, diagnoseInvalidExport, diagnoseWorkflow, formatDiagnosis, type Diagnosis } from "./diagnose.js";
import { describeSavedValues } from "../emit/case-values.js";
import { RULE_EXISTS, saveReview } from "./output.js";
import { checkCommand, MISSING_TRACE_HELP, PACKAGE_FOLDER, recordCandidate, REVIEW_FOLDER, unusedCandidate } from "../next-steps.js";
import { describeFlagged, describeMatchLimits, eligible, inputNamesRecord, makeStrict, ReviewError, reviewWorkflow, splitAutoHoldout, uncoveredTools, type Choices } from "./review.js";
import { isHardToUndo } from "../ingest/tool-names.js";
import { labelCases, listHiddenNames } from "../analyze/case-names.js";
import { plural } from "../messages.js";
import { isPrivateTerminal, print } from "../terminal.js";
import type { NormalizedTrace } from "../ir/trace.js";
import { quoteArg as quote } from "../messages.js";
import { describeSkipped, describeTagChoice, runGuidedReview } from "./wizard.js";

function formatShellArg(arg: string): string {
  if (/^[a-zA-Z0-9._/@:+\\-]+$/.test(arg)) return arg;
  return JSON.stringify(arg);
}

/**
 * A path for a command in piped output, which often ends up in a shared log. A file under the current folder with a
 * plain name is shown as it was passed. Anything else, such as a path with a user name in it, becomes a placeholder.
 * So does a name with more than four digits outside a date, which could be a phone number, a customer or a trace.
 */
function pipedPath(file: string, placeholder: string): string {
  const parts = path.relative(process.cwd(), file).split(path.sep);
  const privacy = new ScanPrivacySession();
  const digits = (part: string) => part.replace(/20\d\d-[01]\d-[0-3]\d/, "").replace(/\D/g, "").length;
  return parts.every(part => /^\w[\w.-]*$/.test(part) && digits(part) < 5 && privacy.sanitizeLabel(part, "scope") === part) ? parts.join("/") : placeholder;
}

const REFUSED_PATH_HELP = "Use a static --refused-path field such as '$.refused', separate from the field that proves success, and a boolean or safe status token for --refused-equals.";

/** Why --success-equals can't take a value, and what to do about it. */
export function unusableValue(value: string, successPath?: string): string {
  const plain = value.length <= 40 && !successTextProblem(value);
  return `--success-equals can't be ${plain ? JSON.stringify(value) : "that value"}. A saved rule takes true, false or one word of up to 32 letters, digits, _ and -, and nothing that looks like an ID or a secret. ` +
    `If a good reply always has this wording, use --success-path ${quote(successPath ?? "$.status")} --success-text ${plain ? quote(value) : "'WORDING'"} instead.`;
}

/** Which runs to look at. A run without a case tag has nothing to call it by that wouldn't change with the file. */
function describeRuns(runs: NormalizedTrace[], terminal: boolean): string {
  const names = labelCases(runs, true).labels.filter(label => !label.startsWith("Case #"));
  if (!names.length) return "\nTag each run with its test case, such as case:late-order, and habaki can say which runs these are.";
  if (!terminal) return "\nCase names are left out of piped output. To see which runs these are, run this in a terminal or add --show-names.";
  const more = runs.length - Math.min(names.length, MAX_CHOICES);
  return `\nLook at: ${names.slice(0, MAX_CHOICES).join(", ")}${more ? ` and ${more} more` : ""}`;
}

const TAG_FLAGS = ["--selector-tag", "--forbid-tag"];
const CHOICE_FLAGS = ["--require-outcome", "--required-arg", "--success-path", "--success-equals", "--success-present", "--success-text", "--success-arg"];
const MAX_CHOICES = 8;

/** The way out when the runs don't give the rule with a lookup. Without the tool's name, which only a terminal may show. */
export const describePlainRule = (tool = "the action"): string =>
  `habaki can still learn the plain rule: ${tool} runs exactly once, and its reply shows no failure. It checks no lookup and no other tool. ` +
  "If that is enough for you, leave out --check-lookup and the flags for the ID and the reply.";

/** These flags only mean something in the rule with a lookup, so each one asks for it, as it did before the plain rule came first. */
const LOOKUP_RULE_FLAGS = ["check-lookup", "required-arg", "success-path", "success-equals", "success-present", "success-text", "success-arg", "refused-path",
  "fixed-arg", "allow-older-lookup", "allow-new-tools", "accept-call"] as const;

/**
 * The choices behind an error, each with a command to paste. These are names from the export, so they
 * go to a terminal only. Piped output often ends up in a shared log.
 */
export function describeChoices(error: ReviewError, args: string[], terminal: boolean): string {
  const choices = error.alternatives.filter(c => c.tool || c.arg || c.successPath || c.selectorTags || c.forbidTags);
  if (error.flagged) {
    return terminal ? `\n${describeFlagged(error.flagged).map(line => `  ${line}`).join("\n")}`
      : "\nThe tool's name is left out of piped output. To see it with the flag to paste, run this in a terminal or add --show-names.";
  }
  const idle = terminal && error.skipped ? `\n${describeSkipped(error.skipped)}` : error.runs ? describeRuns(error.runs, terminal) : "";
  if (!choices.length) return idle;
  if (!terminal) return "\nNames are left out of piped output. Run this in a terminal, and habaki asks you. Or add --show-names to see each choice with a command to paste.";
  const kept: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!.split("=", 1)[0]!;
    // A question about tags or about the tool leaves the other choices alone.
    if (!(error.code === "skipped_action" ? TAG_FLAGS : error.code === "ambiguous_target" ? ["--require-outcome"] : CHOICE_FLAGS).includes(flag)) kept.push(args[i]!);
    else if (flag === args[i]) i++;
  }
  const lines = choices.slice(0, MAX_CHOICES).flatMap((c, i) => {
    const flags = [
      ...(c.selectorTags ? ["--selector-tag", c.selectorTags.join(",")] : []),
      ...(c.forbidTags ? ["--forbid-tag", c.forbidTags.join(",")] : []),
      ...(c.forbidExcluded ? ["--forbid-excluded"] : []),
      ...(c.tool ? ["--require-outcome", c.tool] : []),
      ...(c.arg ? ["--required-arg", c.arg] : []),
      ...(!c.successPath ? [] : c.successText !== undefined ? [...(c.successPath === "$" ? [] : ["--success-path", c.successPath]), "--success-text", c.successText]
        : c.successArg !== undefined ? ["--success-path", c.successPath, "--success-arg", c.successArg]
        : c.successPresent ? ["--success-present", c.successPath] : ["--success-path", c.successPath,
        ...(c.successEquals === undefined || c.successEquals === true ? [] : ["--success-equals", String(c.successEquals)])]),
    ];
    const label = error.skipped && (c.selectorTags || c.forbidTags) ? [describeTagChoice(c, error.skipped.tool)] : [c.tool, c.arg && `matching "${c.arg}"`, c.successPath && `confirmed by ${c.successText !== undefined ? describeSuccess({ successPath: c.successPath, successText: c.successText })
      : c.successArg !== undefined || c.successPresent ? `a ${describeSuccess({ successPath: c.successPath, successPresent: c.successPresent ? true : undefined, successArg: c.successArg })}` : `${c.successPath} = ${String(c.successEquals ?? true)}`}`];
    return [`  ${i + 1}. ${label.filter(Boolean).join(", ")}`, `     habaki protect ${[...kept, ...flags].map(quote).join(" ")}`];
  });
  const more = choices.length > MAX_CHOICES ? [`  and ${choices.length - MAX_CHOICES} more`] : [];
  return [idle, "Choices", ...lines, ...more].join("\n");
}

function errorCode(error: unknown): string {
  return error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "";
}

function parseOptions(args: string[]) {
  if (args.length === 0) {
    throw new ReviewError(
      "Use habaki protect --demo for the synthetic walkthrough, or habaki protect --file train.json [--holdout holdout.json] to review your own exports.",
    );
  }
  let values: {
    file?: string; holdout?: string; out?: string;
    config?: string; "no-config"?: boolean; offline?: boolean;
    diagnose?: boolean; format?: string;
    html?: string; open?: boolean;
    approve?: boolean; "all-traces"?: boolean; "allow-new-tools"?: boolean; strict?: boolean;
    "selector-tag"?: string[];
    "forbid-tag"?: string[];
    "forbid-excluded"?: boolean;
    "require-outcome"?: string; "required-arg"?: string;
    "success-path"?: string; "success-equals"?: string; "success-present"?: string; "success-text"?: string; "success-arg"?: string;
    "refused-path"?: string; "refused-equals"?: string;
    "allow-older-lookup"?: boolean;
    "id-seen-earlier"?: boolean;
    "check-lookup"?: boolean;
    "fixed-arg"?: string[];
    "accept-call"?: string[];
    "show-case-names"?: boolean;
    "show-names"?: boolean;
  };
  try {
    ({ values } = parseCommandArgs("protect", {
      args, strict: true,
      options: {
        file: { type: "string" }, holdout: { type: "string" }, out: { type: "string" },
        config: { type: "string" }, "no-config": { type: "boolean" }, offline: { type: "boolean" },
        diagnose: { type: "boolean" }, format: { type: "string" },
        html: { type: "string" }, open: { type: "boolean" },
        approve: { type: "boolean" }, "all-traces": { type: "boolean" },
        "allow-new-tools": { type: "boolean" }, strict: { type: "boolean" },
        "allow-older-lookup": { type: "boolean" }, "id-seen-earlier": { type: "boolean" },
        "check-lookup": { type: "boolean" },
        "accept-call": { type: "string", multiple: true },
        "fixed-arg": { type: "string", multiple: true },
        "show-case-names": { type: "boolean" }, "show-names": { type: "boolean" },
        "selector-tag": { type: "string", multiple: true },
        "forbid-tag": { type: "string", multiple: true },
        "forbid-excluded": { type: "boolean" },
        "require-outcome": { type: "string" }, "required-arg": { type: "string" },
        "success-path": { type: "string" }, "success-equals": { type: "string" },
        "success-present": { type: "string" }, "success-text": { type: "string" },
        "success-arg": { type: "string" },
        "refused-path": { type: "string" }, "refused-equals": { type: "string" },
      },
    }));
  } catch (error) {
    throw new ReviewError(error instanceof Error ? error.message : "Could not parse flags for protect.");
  }
  const { file, holdout, config, approve, diagnose = false, format = "text", html, open: openHtml = false } = values;
  const out = values.out ?? (diagnose ? undefined : `./${REVIEW_FOLDER}`);
  if (values.format !== undefined && !diagnose) {
    throw new ReviewError("--format is only available with habaki protect --diagnose.");
  }
  if (!["text", "json"].includes(format)) throw new ReviewError("Use --format text or json with --diagnose.");
  if (diagnose && approve) {
    throw new ReviewError("--diagnose never saves a review. Remove --approve, or remove --diagnose to review and save the rule.");
  }
  if (diagnose && (html !== undefined || openHtml)) {
    throw new ReviewError("--html and --open are not available with --diagnose.");
  }
  if (html !== undefined && (!/\.html?$/i.test(html) || /^(?:[a-z]+:)?[\\/]{2}/i.test(html))) {
    throw new ReviewError("Use --html with a new local .html or .htm file.");
  }
  if ([file, holdout, out].includes("-")) {
    throw new ReviewError('Use explicit local files with --file, --holdout and --out (stdin "-" is not supported).');
  }
  const missing = [
    !file && "--file",
  ].filter(Boolean) as string[];
  if (missing.length > 0) {
    throw new ReviewError(
      diagnose ? "Missing required flag: --file. Run habaki protect --diagnose --file train.json, with --holdout holdout.json if you have one."
        : "Missing required flag: --file. Run habaki protect --file traces.json [--holdout holdout.json], or try habaki protect --demo.",
    );
  }
  if (config === "" || (config && values["no-config"])) {
    throw new ReviewError("Supply --config <path> or omit it for the default private, offline review.");
  }
  const selectorTags = values["selector-tag"]?.flatMap(t => t.split(",").map(tag => tag.trim()));
  const forbidTags = values["forbid-tag"]?.flatMap(t => t.split(",").map(tag => tag.trim()));
  const forbidExcluded = values["forbid-excluded"] ?? false;
  if (holdout === "") throw new ReviewError("Supply a local file with --holdout, or omit it to auto-split from --file.");
  if (selectorTags && values["all-traces"]) throw new ReviewError("Choose --selector-tag or --all-traces.");
  if (forbidExcluded && !selectorTags?.length) {
    throw new ReviewError("--forbid-excluded requires --selector-tag so habaki knows which cases are excluded.");
  }
  if (values.strict && values["allow-new-tools"]) throw new ReviewError("Choose --strict or --allow-new-tools. The first fails on every new tool, and the second on none.");
  const privacy = new ScanPrivacySession();
  if (selectorTags?.some(t => !t || privacy.sanitizeLabel(t, "scope") !== t)) {
    throw new ReviewError("Use static, non-sensitive --selector-tag labels.");
  }
  if (forbidTags?.some(t => !t || privacy.sanitizeLabel(t, "scope") !== t)) {
    throw new ReviewError("Use static, non-sensitive --forbid-tag labels.");
  }
  if (selectorTags?.length && forbidTags?.length) {
    const sel = new Set(selectorTags.map(t => t.toLowerCase()));
    if (forbidTags.some(t => sel.has(t.toLowerCase()))) {
      throw new ReviewError("--forbid-tag cannot overlap with --selector-tag.");
    }
  }
  const successPresentPath = values["success-present"];
  if (successPresentPath !== undefined && (values["success-path"] !== undefined || values["success-equals"] !== undefined)) {
    throw new ReviewError("Use --success-present alone, or use --success-path with --success-equals (not both).");
  }
  const successText = values["success-text"];
  if (successText !== undefined) {
    if (successPresentPath !== undefined || values["success-equals"] !== undefined) {
      throw new ReviewError("Use --success-text alone or with --success-path. It replaces --success-equals and --success-present.");
    }
    const problem = successTextProblem(successText);
    if (problem) throw new ReviewError(`${problem} --success-text is the wording of a good reply, for example 'Ticket # assigned'.`);
  }
  const successArg = values["success-arg"];
  if (successArg !== undefined && (successPresentPath !== undefined || successText !== undefined || values["success-equals"] !== undefined || values["success-path"] === undefined)) {
    throw new ReviewError("Use --success-arg with --success-path and nothing else. The reply then has to show, at that path, the value of that argument.");
  }
  let successEquals: boolean | string | undefined;
  let successPath = values["success-path"];
  const successPresent = successPresentPath !== undefined;
  if (successPresent) {
    successPath = successPresentPath;
  } else {
    const rawExpected = values["success-equals"];
    if (rawExpected === undefined) {
      successEquals = undefined;
    } else if (rawExpected === "true") {
      successEquals = true;
    } else if (rawExpected === "false") {
      if (!values["success-path"]) {
        throw new ReviewError("Supply --success-path for a negative boolean flag (--success-equals false).");
      }
      successEquals = false;
    } else if (/^-?\d+$/.test(rawExpected)) {
      throw new ReviewError("--success-equals takes true, false or a status word. For a row count, a status code or an exit code, name the field with --success-present. 0 rows and codes that mean an error then fail.");
    } else {
      successEquals = rawExpected;
    }
  }
  const fixedArgs = values["fixed-arg"]?.flatMap(list => list.split(",").map(name => name.trim()));
  if (fixedArgs?.some(name => !isSafeStaticJsonPath(name, privacy, { allowWildcard: false, requireDollar: false }))) {
    throw new ReviewError("Use --fixed-arg with the name of an argument, such as status, or several with commas between them. A field inside another one is written as in fields.status.");
  }
  let acceptCalls: AcceptedCall[] | undefined;
  try {
    acceptCalls = values["accept-call"]?.map(parseAcceptedCall);
  } catch (error) {
    throw new ReviewError((error as Error).message);
  }
  const tool = values["require-outcome"];
  const arg = values["required-arg"];
  const refusedPath = values["refused-path"];
  const refusedEquals = parseExpectedValue(values["refused-equals"]);
  if (refusedPath !== undefined && !tool) throw new ReviewError("--refused-path needs --require-outcome, so habaki knows which tool's replies can say that a call was refused.");
  if (refusedEquals !== undefined && refusedPath === undefined) throw new ReviewError("--refused-equals needs --refused-path.");
  const asked = LOOKUP_RULE_FLAGS.filter(name => values[name] !== undefined && values[name] !== false && !(name === "required-arg" && values["id-seen-earlier"]));
  if (values["id-seen-earlier"] && asked.length) {
    throw new ReviewError(`--id-seen-earlier is an extra check for the plain rule. ${asked.map(name => `--${name}`).join(" and ")} ${asked.length === 1 ? "asks" : "ask"} for the rule with a lookup, which checks the ID itself. Use one or the other.`);
  }
  const candidateRule = {
    canonicalToolKey: tool ?? "write",
    requiredArgPath: arg ?? "id",
    successPath: successPath ?? (successText !== undefined ? "$" : "$.ok"),
    ...(successArg !== undefined ? { successArg } : successText !== undefined ? { successText } : successPresent ? { successPresent: true as const } : { successEquals: successEquals ?? true }),
    ...(forbidTags?.length ? { forbidTagsAny: forbidTags } : {}),
    ...(forbidExcluded ? { forbidOnExcluded: true as const } : {}),
  };
  if (refusedPath !== undefined && OutcomeRuleSchema.safeParse(candidateRule).success &&
      !OutcomeRuleSchema.safeParse({ ...candidateRule, refusedPath, refusedEquals: refusedEquals ?? true }).success) {
    throw new ReviewError(REFUSED_PATH_HELP);
  }
  if (!OutcomeRuleSchema.safeParse(candidateRule).success) {
    // The value comes from the command line, so it may be named. Say which flag is wrong when it is only this one.
    if (typeof successEquals === "string" && OutcomeRuleSchema.safeParse({ ...candidateRule, successEquals: true }).success) {
      throw new ReviewError(unusableValue(successEquals, successPath));
    }
    throw new ReviewError("Use a safe tool name, static --required-arg / --success-path / --success-present fields, and a boolean or safe status token for --success-equals.");
  }
  return {
    file: file!, holdout, out, config, approve, diagnose, json: format === "json", html, openHtml,
    choices: {
      selectorTags, forbidTags, forbidExcluded: forbidExcluded || undefined,
      tool, arg, successPath, successEquals, successPresent: successPresent || undefined, successText, successArg,
      refusedPath, refusedEquals: refusedPath === undefined ? undefined : refusedEquals ?? true,
      allowNewTools: values["allow-new-tools"] ?? false,
      strict: values.strict || undefined,
      allowOlderLookup: values["allow-older-lookup"] || undefined,
      idSeenEarlier: values["id-seen-earlier"] || undefined,
      onlyOnce: asked.length ? undefined : true,
      acceptCalls, fixedArgs,
      showCaseNames: values["show-case-names"] || undefined,
    },
  };
}

function classifyLoadError(error: unknown, flag: string): ReviewError {
  const code = errorCode(error);
  const message = error instanceof Error ? error.message : "";
  if (code === "ENOENT") {
    return new ReviewError(`Could not find ${flag}. ${MISSING_TRACE_HELP}`);
  }
  if (code === "EACCES") {
    return new ReviewError(`Permission denied reading ${flag}. Check local file permissions and try again.`);
  }
  if (code === "EISDIR") {
    return new ReviewError(`${flag} must be a single local JSON or JSONL file, not a directory. Combine the export into one file, for example with jq -s . FOLDER/*.json > good.json, and rerun.`);
  }
  if (isTooLarge(error)) {
    return new ReviewError(`${flag} is too large. habaki can read files up to about 512 MB. Export fewer runs and try again.`);
  }
  if (error instanceof TraceDepthError) return new ReviewError(message);
  flag += traceErrorPlace(error);
  if (error instanceof SyntaxError || message.startsWith("Invalid trace data at line")) {
    return new ReviewError(`Invalid JSON or JSONL syntax in ${flag}. Provide valid JSON or one complete JSON object per line.`);
  }
  if (message.startsWith("Unsupported trace file format")) {
    return new ReviewError(
      `Unsupported export format in ${flag}. Provide raw traces (Langfuse JSON/JSONL, OTLP resourceSpans, OpenInference, Phoenix or LangSmith), not a scan report or contract. Run habaki protect --demo to see a working example.`,
    );
  }
  if (message.startsWith("Unrecognized evaluation record")) {
    return new ReviewError(
      `Unsupported or incomplete record in ${flag}. Export Langfuse traces (each with traceId and observations, even when []), OTLP resourceSpans, OpenInference, Phoenix or LangSmith JSON/JSONL, and check every record.`,
    );
  }
  if (message.startsWith("Incomplete Phoenix export")) {
    return new ReviewError(
      `Incomplete Phoenix export in ${flag}. A next_cursor in it names a span that isn't in the file, so a page is missing or was cut. Save every page as one line of the same file. If you took runs out of the pages, tag the runs or save each job by itself instead. docs/traces/openinference.md shows how.`,
    );
  }
  if (message.startsWith("Invalid OTLP evaluation")) {
    return new ReviewError(
      `Invalid OTLP trace structure in ${flag}. Ensure resourceSpans, scopeSpans and spans are arrays with traceId and spanId on every span, and check every record.`,
    );
  }
  if (message.startsWith("Invalid normalized trace")) {
    return new ReviewError(
      `Invalid normalized trace in ${flag}. Check agentSource, trace fields, step order, scopes and totals, or supply the original raw export.`,
    );
  }
  if (message.startsWith("Invalid observation. Its traceId conflicts")) {
    return new ReviewError(
      `Conflicting observation traceId in ${flag}. Make each observation's traceId match its parent trace or omit it, and check every record.`,
    );
  }
  if (message.startsWith(OBSERVATION_IDS_ONLY)) {
    return new ReviewError(
      `The traces in ${flag} have only the IDs of their observations, so the tool calls are missing. This is Langfuse's list of traces. Export the observations instead: /api/public/v2/observations with fields=core,basic,io. docs/traces/langfuse.md has the command.`,
    );
  }
  if (message.startsWith("Invalid trace bundle")) {
    return new ReviewError(
      `Incomplete trace in ${flag}. Include a non-empty traceId and an observations array on every trace, and check every record.`,
    );
  }
  if (error instanceof TypeError) {
    return new ReviewError(
      `Incomplete observation fields in ${flag}. Ensure every observation includes a non-empty string id and a supported type (for example "TOOL"), and check every record.`,
    );
  }
  return new ReviewError(
    `Could not read ${flag}. Supply a complete local JSON or JSONL trace export (Langfuse, OTLP, OpenInference, Phoenix or LangSmith) and check every record.`,
  );
}

function classifyConfigError(error: unknown): ReviewError {
  const code = errorCode(error);
  const message = error instanceof Error ? error.message : "";
  if (code === "ENOENT") {
    return new ReviewError("Could not find the --config policy file. Check the path or omit --config for an offline default-closed review.");
  }
  if (code === "EACCES") {
    return new ReviewError("Permission denied reading --config. Check file permissions or omit --config.");
  }
  if (code === "EISDIR") {
    return new ReviewError("--config must point to a local JSON policy file, not a directory.");
  }
  if (error instanceof SyntaxError || message.startsWith("Invalid JSON")) {
    return new ReviewError("Invalid JSON in --config. Fix the syntax or omit --config to review without a policy.");
  }
  const problem = describeConfigProblem(error);
  return new ReviewError(problem ? `Invalid settings in --config. ${problem} Fix the file or omit --config.`
    : "Could not load the specified private --config policy. Check the policy schema or omit --config.");
}

async function loadCases(file: string, flag: string, config: HabakiConfig) {
  try {
    const info = await stat(file);
    if (!info.isFile()) {
      throw new ReviewError(`${flag} must be a single local JSON or JSONL file, not a directory. Combine the export into one file, for example with jq -s . FOLDER/*.json > good.json, and rerun.`);
    }
    const { traces } = await loadTracesFromFile(file, config, { strictEvaluation: true });
    const policy = withObservedPolicies(config, traces.flatMap(trace => trace.steps));
    for (const trace of traces) {
      for (const step of trace.steps) {
        // A pre-normalized export cannot grant itself a verified policy.
        step.policy = resolveToolPolicy(step.canonicalToolKey, policy);
      }
    }
    return traces;
  } catch (error) {
    if (error instanceof ReviewError) throw error;
    throw classifyLoadError(error, flag);
  }
}

/** Read-only. Everything printed comes from closed sets and counts, never from the export or policy. */
async function diagnose(
  options: { file: string; holdout?: string; config?: string; choices: Choices },
  config: HabakiConfig,
): Promise<Diagnosis> {
  const shared = { choices: options.choices, hasConfig: !!options.config, hasHoldout: options.holdout !== undefined };
  const load = async (file: string, flag: string) => ({
    traces: await loadCases(file, flag, config),
    format: detectExportFormat(await readFile(file, "utf8").catch(() => "")),
  });
  try {
    const train = await load(options.file, "--file");
    const held = options.holdout === undefined ? undefined : await load(options.holdout, "--holdout");
    return diagnoseWorkflow({ ...shared, config, train, held });
  } catch (error) {
    if (error instanceof ReviewError) return diagnoseInvalidExport(error.message, shared);
    throw error;
  }
}

/** `offersStrict` adds a third answer, for a rule about something that is hard to undo. */
async function confirmReview(offersStrict: boolean): Promise<boolean | "strict"> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  let closed = false;
  prompt.once("close", () => { closed = true; });
  const ask = (q: string) => new Promise<string | null>(resolve => {
    if (closed) return resolve(null);
    const onClose = () => resolve(null);
    prompt.once("close", onClose);
    prompt.question(q, ans => {
      prompt.off("close", onClose);
      resolve(ans);
    });
  });
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const q = attempt === 0
        ? `Save this test? [y/approve = save, ${offersStrict ? "s = save it as --strict, " : ""}Enter/n = cancel] > `
        : `Type y (or approve) to save, ${offersStrict ? "s to save it as --strict, " : ""}or Enter/n to cancel > `;
      const raw = await ask(q);
      if (raw === null) return false;
      const ans = raw.trim().toLowerCase();
      if (offersStrict && (ans === "s" || ans === "strict" || ans === "--strict")) return "strict";
      if (ans === "y" || ans === "yes" || ans === "approve") return true;
      if (ans === "" || ans === "n" || ans === "no" || ans === "q" || ans === "cancel") return false;
    }
    return false;
  } finally {
    prompt.close();
  }
}

// Keep these limits next to the decision. A passing contract is not a full application test.
function formatLimits(contract: BehavioralContractFile, matchLimits: string[], secondRule: (tool: string) => string): string {
  const c = contract.contracts[0];
  const outcome = c?.hardInvariants.outcome;
  const hasForbid = Boolean(outcome?.forbidOnExcluded || outcome?.forbidTagsAny?.length);
  const hasSelector = Boolean(c?.selector?.tagsAny?.length);
  const settled = c ? inputNamesRecord(c) : false;
  const others = c ? uncoveredTools(c) : [];
  const one = others.length === 1;
  const names = others.length > 4 ? `${others.slice(0, 4).join(", ")} and ${others.length - 4} more` : others.join(", ").replace(/, ([^,]*)$/, " and $1");
  const lines = [
    "",
    "Not checked by this contract (keep application assertions for these)",
    ...(others.length ? [
      `  - Other tools: ${names} ${one ? "isn't" : "aren't"} required. A run that skips ${one ? "it" : "one"}, or calls it again with different input, still passes.`,
      `    ${one ? "If it is" : "For each one that is"} an action you need, make a second rule${one ? "" : ", for example"}:`,
      `    ${secondRule(others[0]!)}`,
    ] : []),
    // What names one of the reader's own fields comes first. The rest is the same for every rule.
    ...matchLimits.map(line => `  - ${line}`),
    "  - Other fields: anything not listed above, for example a destination queue, channel policy or message wording.",
    // A rule that also matches the ID with the run's input does check this.
    ...(settled ? [] : ["  - Which record was requested: if the lookup itself fetched the wrong record, the IDs still match."]),
    hasForbid && outcome
      ? `  - Excluded branches (--selector-tag): zero calls to ${outcome.canonicalToolKey} are enforced; assert any other side effects separately.`
      : hasSelector
        ? "  - Excluded branches: runs outside --selector-tag are not checked (add --forbid-tag to guard them)."
        : "  - Excluded branches: none (all traces in the suite are checked under --all-traces).",
    ...(outcome && outcome.successPath !== "$" ? [
      '  - The rest of the reply: "pending" or "queued" beside the success passes, and so does an error that habaki doesn\'t recognize, for example in another language.',
    ] : []),
    "  - Real delivery: a recorded confirmation does not prove the external service persisted the change.",
    "",
  ];
  return lines.join("\n");
}

/** What results will call these cases, when that isn't the name that somebody gave them. Only a person's own terminal shows the names. */
function describeCaseNames(traces: NormalizedTrace[], showCaseNames: boolean | undefined, terminal: boolean): string {
  const { labels, hidden } = labelCases(traces, showCaseNames);
  const untagged = labels.filter(label => label.startsWith("Case #")).length;
  if (!hidden.size && !untagged) return "";
  const shown = terminal && hidden.size ? `${listHiddenNames(hidden, (label, name) => `${name} as ${label}`)}.` : "";
  return [
    "Case names in results",
    ...(hidden.size ? [
      `  - ${plural(hidden.size, "case name")} will be hidden, because ${showCaseNames
        ? `${hidden.size === 1 ? "it holds" : "each holds"} an email address, a long number or a key.`
        : "results are often shared and a name could be private."} ${shown || 'Results say "Hidden case 1" and so on.'}`,
      ...(showCaseNames ? [] : ["    habaki shows a name made of everyday words, such as case:late-order. If yours are all safe to show, add --show-case-names."]),
    ] : []),
    ...(untagged ? [
      `  - ${plural(untagged, "run")} of ${traces.length} ${untagged === 1 ? "has" : "have"} no case tag. Results give ${untagged === 1 ? "its" : "their"} position, such as Case #${labels.findIndex(label => label.startsWith("Case #")) + 1}, which can change from run to run.`,
      "    Tag each run with its test case, such as case:late-order.",
    ] : []),
  ].join("\n");
}

export async function handleProtect(args: string[]): Promise<number> {
  try {
    if (args.includes("--demo")) {
      const { runProtectDemo } = await import("./demo.js");
      return await runProtectDemo(args);
    }
    const options = parseOptions(args);
    const { config, ignored } = options.config
      ? await readHabakiConfig(options.config).catch(error => { throw classifyConfigError(error); })
      : { config: emptyConfig(), ignored: [] };
    for (const sentence of ignored) console.error(`Warning in --config: ${sentence}`);
    // These names are embedded in both reviewed files. Never copy arbitrary policy strings.
    const privacy = new ScanPrivacySession();
    for (const policy of Object.values(config.tools)) {
      if (policy.trustedBindingArgs?.some(arg => privacy.sanitizeLabel(arg, "tool") !== arg)) {
        throw new ReviewError("Use static, non-sensitive trusted argument names in --config.");
      }
    }
    if (options.diagnose) {
      const diagnosis = await diagnose(options, config);
      if (options.json) console.log(JSON.stringify(diagnosis, null, 2));
      else print(formatDiagnosis(diagnosis));
      return diagnosis.verdict === "eligible" ? 0 : 1;
    }
    const loadedFile = await loadCases(options.file, "--file", config);
    const isInteractive = Boolean(process.stdin.isTTY && process.stdout.isTTY && !options.approve);
    if ((isInteractive || options.approve) && existsSync(options.out!)) throw new ReviewError(RULE_EXISTS);
    let train = loadedFile;
    let held;
    if (options.holdout !== undefined) {
      held = await loadCases(options.holdout, "--holdout", config);
    } else {
      const split = splitAutoHoldout(loadedFile, options.choices.selectorTags, options.choices.forbidTags);
      train = split.train;
      held = split.held;
      print(`Split · auto-holdout from --file · ${train.length} training + ${held.length} holdout cases (pass --holdout to supply a separate file)`);
    }
    let contract: ReturnType<typeof reviewWorkflow>;
    let selectorTags = options.choices.selectorTags;
    if (isInteractive) {
      const guided = await runGuidedReview({
        allSingleFile: options.holdout === undefined ? loadedFile : undefined,
        train,
        held,
        config,
        initialChoices: options.choices,
      });
      if (!guided) {
        console.log("Review cancelled. Nothing saved.");
        return 0;
      }
      train = guided.train;
      held = guided.held;
      contract = guided.contract;
      selectorTags = guided.choices.selectorTags;
    } else {
      contract = reviewWorkflow(train, held, config, options.choices);
    }
    if (options.choices.showCaseNames) {
      const { schemaVersion, generatedAt, ...rest } = contract;
      contract = { schemaVersion, generatedAt, showCaseNames: true, ...rest };
    }
    const acting = (runs: typeof train) => eligible(runs, selectorTags, options.choices.forbidTags);
    const isPlain = contract.contracts[0]!.hardInvariants.outcome?.onlyOnce;
    const matchLimits = isPlain ? [] : describeMatchLimits(contract.contracts[0]!, acting(train), config, acting(held));
    // The plain rule says itself what it can't see.
    if (!isPlain) print(formatLimits(contract, matchLimits, tool => [
      "habaki protect", "--file", isInteractive ? quote(options.file) : pipedPath(options.file, "<export>"),
      ...(options.holdout === undefined ? [] : ["--holdout", isInteractive ? quote(options.holdout) : pipedPath(options.holdout, "<holdout>")]),
      ...(options.config ? ["--config", isInteractive ? quote(options.config) : pipedPath(options.config, "<policy>")] : []),
      ...(selectorTags?.length ? ["--selector-tag", quote(selectorTags.join(","))] : []),
      "--check-lookup", "--require-outcome", quote(tool),
      ...acceptedCallsOf(contract.contracts[0]!.tools).flatMap(call => ["--accept-call", quote(`${call.tool}=${call.kind}`)]),
      ...(options.choices.showCaseNames ? ["--show-case-names"] : []),
      "--out", quote(`${isInteractive ? options.out!.replace(/[\\/]+$/, "") || "." : "./review"}-${tool.replace(/[^\w-]+/g, "-")}`),
    ].join(" ")));

    const traces = [...train, ...held];
    const caseNames = describeCaseNames(traces, options.choices.showCaseNames, isPrivateTerminal());
    if (caseNames) print(`${caseNames}\n`);
    if (options.html || options.openHtml) {
      const caseDetails: CheckCaseDetail[] = [];
      const checkReport = checkTracesAgainstContract(traces, contract, {
        config,
        onCaseDetail: detail => caseDetails.push(detail),
      });
      const previewScan = analyzeTraces(traces, { source: "file", config });
      attachEfficiency(previewScan, traces, contract, config);
      const htmlContent = renderCheckHtmlReport({
        report: checkReport,
        contractFile: contract,
        caseDetails,
        efficiency: previewScan.summary.efficiency,
        contextLabel: "Protect Review Preview",
      });
      const targetHtml = options.html ?? path.join(mkdtempSync(path.join(os.tmpdir(), "habaki-protect-")), "habaki-protect-preview.html");
      const writtenHtml = await writeCheckHtmlReport(htmlContent, targetHtml).catch(() => {
        throw new ReviewError("Choose a new --html file in a writable directory. Existing files are never overwritten.");
      });
      if (options.html) console.log(`Saved visual review report to ${writtenHtml}`);
      if (options.openHtml && await openHtmlFileInBrowser(writtenHtml)) {
        console.log(`Opened visual review report in your browser: ${writtenHtml}`);
      }
    }

    if (!options.approve) {
      const previewOut = options.out!.replace(/[\\/]+$/, "") || ".";
      if (isInteractive) {
        print([
          "",
          "What saving does",
          `  Writes ${previewOut}/contract.json (the frozen rule above), baseline.json (cost & case baseline), and ci.sh (the script for CI).`,
          "  No live tools are called. Later, run \"habaki check\" against new exports to catch regressions against this saved rule.",
          "",
        ].join("\n"));
      }
      const { hardInvariants } = contract.contracts[0]!;
      const { outcome } = hardInvariants;
      const strict = structuredClone(contract);
      makeStrict(strict);
      const action = outcome?.canonicalToolKey;
      const server = traces.flatMap(({ steps }) => steps).find(step => step.canonicalToolKey === action)?.mcpServer;
      const offersStrict = !!hardInvariants.warnOnSeparateWork && !!action && isHardToUndo(action, server) &&
        checkTracesAgainstContract(traces, strict, { config }).passed;
      const answer = await confirmReview(offersStrict);
      if (!answer) {
        print("Preview only. Nothing saved. Rerun with edits or --approve to accept this scope and rule.");
        return 0;
      }
      if (answer === "strict") contract = strict;
    }

    // The frozen contract comes from training only. Compare CI against the entire approved suite.
    const baseline = analyzeTraces(traces, { source: "file", config });
    attachEfficiency(baseline, traces, contract, config, {});
    await saveReview(options.out!, contract, baseline, !!options.config);
    // Only a terminal gets the real paths. Piped output often ends up in a shared log.
    const folder = path.normalize(options.out!).replace(/[\\/]+$/, "") || ".";
    const named = isInteractive || folder === REVIEW_FOLDER;
    const displayOut = named ? folder : "review";
    const candidate = unusedCandidate();
    // The recorder writes the file itself. `capture` would wait for traces that never come.
    const fromRecorder = detectExportFormat(await readFile(options.file!, "utf8").catch(() => "")) === "recorder";
    const check = checkCommand({
      file: candidate,
      // The short command would check ./review, so it is only for a rule that is there.
      review: named ? formatShellArg(displayOut) : "review",
      policy: !options.config ? (folder === REVIEW_FOLDER ? undefined : "--no-config") : isInteractive ? `--config ${formatShellArg(options.config)}` : "--config <policy>",
    });
    print(`
Saved ${named ? `to ${displayOut}` : "in your --out directory"}: contract.json (the rule), baseline.json (${traces.length} cases) and ci.sh.${named ? "" : "\nIn these commands, replace review/ with your --out directory."}
${describeSavedValues(baseline.summary.efficiency?.caseValues)}

Next
  1. Make a change, record the same ${traces.length} cases again, and check them
     ${fromRecorder ? `Run your evals as before, and save the runs as ${candidate}` : recordCandidate(candidate)}
     ${check}
  2. Commit the review folder. Don't commit the trace files
  3. For CI, run ci.sh on every pull request. How to set it up:
     ${isInteractive ? path.join(PACKAGE_FOLDER, "docs", "ci", "README.md") : "docs/ci/README.md in the habaki package"}`);
    return 0;
  } catch (error) {
    // Parser and filesystem errors may include paths, private policy keys or malformed trace data.
    if (error instanceof ReviewError) {
      // Every other code means the runs don't fit yet. "unclassified" is a problem with a flag or a file.
      if (error.code === "unclassified" || args.includes("--diagnose")) throw error;
      const showNames = args.includes("--show-names") || isPrivateTerminal(process.stderr);
      const choices = describeChoices(error, args.filter(arg => arg !== "--show-names"), showNames) + (error.onlyOnce ? `\n${describePlainRule(showNames ? error.onlyOnce : undefined)}` : "");
      // The fit check would only repeat this message, which already has the next step.
      if (error.code === "skipped_action") throw new ReviewError(error.message + choices, error.code, error.alternatives, error.reasons, error.skipped);
      throw new ReviewError(
        `${error.message}${choices}\nSee what fits and what doesn't: habaki protect --diagnose --file <export>${!args.includes("--id-seen-earlier") && args.some(arg => LOOKUP_RULE_FLAGS.some(name => arg.split("=", 1)[0] === `--${name}`)) ? " --check-lookup" : ""}`,
        error.code, error.alternatives, error.reasons,
      );
    }
    throw new ReviewError("Cannot validate this draft. Check the exports, policy and flags with habaki protect --help.");
  }
}
