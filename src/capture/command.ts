import { existsSync } from "node:fs";
import path from "node:path";
import { parseCommandArgs } from "../cli-args.js";
import { checkCommand, PACKAGE_FOLDER } from "../next-steps.js";
import { captureOtlpTraces, CommandStartError } from "./otlp-server.js";

export const CAPTURE_HELP = `habaki capture: Capture OTLP traces offline to local JSONL while running a command

Starts an offline loopback-only (127.0.0.1) OTLP HTTP/JSON and HTTP/protobuf
receiver, runs your eval or agent command with OTel exporter variables configured
automatically, saves captured traces as OTLP JSONL with 0600 permissions, and
preserves the command exit code. Exits 127 when the command isn't installed and 126 when it
can't be run, as a shell does.

Usage:
  habaki capture --out <traces.jsonl> [--force] [--require-traces] [--quiet] -- <command ...>

Examples:
  habaki capture --out traces.jsonl -- npm run eval
  habaki capture --out traces.jsonl --force --require-traces -- pytest tests/agent_evals.py
  habaki capture --out candidate.jsonl --force --quiet -- node eval.mjs

Options:
  --out <path>                 Output JSONL file path (required; "-" is not supported)
  --force                      Overwrite an existing regular file at --out (never follows symlinks)
  --require-traces             Exit 1 if 0 traces were captured or a write error occurred
  --quiet                      Suppress habaki capture summary on stderr
  -h, --help                   Show this help text

Environment variables set for the child command:
  OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:<port>
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:<port>/v1/traces
  OTEL_EXPORTER_OTLP_PROTOCOL=http/json
  OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/json
`;

function errorCode(error: unknown): string {
  return error && typeof error === "object" && "code" in error
    ? String((error as { code?: unknown }).code)
    : "";
}

function formatShellArg(arg: string): string {
  if (/^[a-zA-Z0-9._/@:+-]+$/.test(arg)) return arg;
  return JSON.stringify(arg);
}

function plural(n: number, singular: string, pluralForm = `${singular}s`): string {
  return `${n} ${n === 1 ? singular : pluralForm}`;
}

const MIN_GOOD_RUNS = 4;

/** What to do with this recording, judged by its size and whether a saved rule is here already. */
function captureNextSteps(
  result: { traceCount: number; toolSpanCount: number; payloadsCaptured: number; exitCode: number },
  out: string,
): string[] {
  if (result.traceCount === 0 && result.exitCode !== 0) {
    return [`Your command exited ${result.exitCode} before any traces arrived. Fix that first, then record again.`];
  }
  if (result.payloadsCaptured === 0) {
    return [
      "No traces arrived. habaki gave your command an address to send them to, and nothing used it.",
      "Usual reasons:",
      "  - Tracing isn't turned on in the agent",
      "  - The exporter uses gRPC. habaki needs OTLP over HTTP",
      "  - The program ends before the exporter sends. Shut the tracer down first",
      `Examples: ${path.join(PACKAGE_FOLDER, "docs", "trace-export-cookbook.md")}`,
    ];
  }
  if (result.traceCount === 0) {
    return ["Data arrived, but it contained 0 traces with spans. Check that your instrumentation exports completed spans."];
  }
  const noToolCalls = result.toolSpanCount > 0 ? [] : [
    "Warning: these traces contain no tool calls that habaki can read, so there is nothing to protect yet.",
    "Check that your instrumentation records a span for every tool run. docs/support-matrix.md lists the setups that were tested.",
  ];
  if (existsSync("review/contract.json") && !noToolCalls.length) {
    return [`Next: ${checkCommand({ file: out, baseline: existsSync("review/baseline.json") })}`];
  }
  if (result.traceCount < MIN_GOOD_RUNS) {
    return [
      ...noToolCalls,
      `Next: record at least ${MIN_GOOD_RUNS} good runs. You have ${result.traceCount}. habaki learns from 3 and tests the rule on 1.`,
      "Separate files work too: pass the unseen runs with --holdout.",
    ];
  }
  return noToolCalls.length ? noToolCalls : [`Next: habaki protect --file ${out} --out ./review`];
}

export async function handleCapture(args: string[]): Promise<number> {
  const sepIdx = args.indexOf("--");
  const ownArgs = sepIdx === -1 ? args : args.slice(0, sepIdx);
  const command = sepIdx === -1 ? [] : args.slice(sepIdx + 1);

  if (ownArgs.includes("--help") || ownArgs.includes("-h")) {
    console.log(CAPTURE_HELP);
    return 0;
  }

  let values;
  try {
    ({ values } = parseCommandArgs("capture", {
      args: ownArgs,
      strict: true,
      allowPositionals: false,
      options: {
        out: { type: "string" },
        force: { type: "boolean", default: false },
        "require-traces": { type: "boolean", default: false },
        quiet: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (err) {
    console.error(`Error: ${(err as Error).message}`);
    if (sepIdx === -1) console.error('Put the command to run after "--": habaki capture --out traces.jsonl -- <command ...>');
    return 1;
  }

  if (values.help) {
    console.log(CAPTURE_HELP);
    return 0;
  }

  const outPath = values.out?.trim();
  if (!outPath) {
    console.error('Missing required flag: --out <traces.jsonl>. Example: habaki capture --out traces.jsonl -- npm run eval');
    return 1;
  }
  if (outPath === "-") {
    console.error('Use an explicit local file path with --out (stdout "-" is not supported).');
    return 1;
  }

  if (command.length === 0 || !command[0]?.trim()) {
    console.error('Missing command after "--". Example: habaki capture --out traces.jsonl -- npm run eval');
    return 1;
  }

  const requireTraces = Boolean(values["require-traces"]);

  try {
    const result = await captureOtlpTraces({
      outPath,
      command,
      overwrite: Boolean(values.force),
    });

    if (!values.quiet) {
      const displayOut = formatShellArg(outPath);
      const savedPhrase = result.payloadsCaptured > 0 ? `saved to ${outPath}` : `not written (0 payloads received)`;
      console.error(
        `habaki capture: ${plural(result.traceCount, "trace")}, ${plural(result.toolSpanCount, "tool span")} ` +
          `(${plural(result.spanCount, "span")} total) ${savedPhrase}`,
      );
      if (result.rejectedRequests > 0) {
        console.error(
          `  Warning: ${plural(result.rejectedRequests, "OTLP request")} rejected (invalid payload, missing spanId/traceId, or size limit).`,
        );
      }
      if (result.writeErrors > 0) {
        console.error(
          `  Error: ${plural(result.writeErrors, "write error")} occurred while saving captured traces.`,
        );
      }
      for (const line of captureNextSteps(result, displayOut)) console.error(line ? `  ${line}` : "");
      if (requireTraces && result.traceCount === 0) {
        console.error("  --require-traces failed: 0 traces were captured.");
      }
    }

    if (result.writeErrors > 0) {
      return result.exitCode !== 0 ? result.exitCode : 1;
    }
    if (requireTraces && result.traceCount === 0) {
      return result.exitCode !== 0 ? result.exitCode : 1;
    }

    return result.exitCode;
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to capture OTLP traces.";
    console.error(`habaki capture error: ${message}`);
    return err instanceof CommandStartError ? err.exitCode : 1;
  }
}
