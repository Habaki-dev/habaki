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
  habaki capture --out <traces.jsonl> [--force] [--require-traces] [--langfuse] [--quiet] -- <command ...>

Examples:
  habaki capture --out traces.jsonl -- npm run eval
  habaki capture --out traces.jsonl --force --require-traces -- pytest tests/agent_evals.py
  habaki capture --out candidate.jsonl --force --quiet -- node eval.mjs

Options:
  --out <path>                 Output JSONL file path (required; "-" is not supported)
  --force                      Overwrite an existing regular file at --out (never follows symlinks)
  --require-traces             Exit 1 if 0 traces were captured or a write error occurred
  --langfuse                   For an agent that sends its traces to Langfuse. During this command they
                               go to the file instead of Langfuse, unless the code sets the address
                               or loads it over the one from habaki. Prompts that the agent loads
                               from Langfuse can't be loaded then
  --quiet                      Suppress habaki capture summary on stderr
  -h, --help                   Show this help text

Environment variables set for the child command:
  OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:<port>
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:<port>/v1/traces
  OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
  OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf
With --langfuse also LANGFUSE_BASE_URL, LANGFUSE_BASEURL and LANGFUSE_HOST with the same address, and
placeholders for LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY. LANGFUSE_TRACING_ENABLED is true and
LANGFUSE_SAMPLE_RATE is 1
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
  langfuse: boolean,
): string[] {
  if (result.traceCount === 0 && result.exitCode !== 0) {
    return [
      `Your command exited ${result.exitCode} before any traces arrived. Fix that first, then record again.`,
      ...(langfuse ? [] : ["If the error above comes from Langfuse, add --langfuse. The traces then go to the file."]),
    ];
  }
  if (result.payloadsCaptured === 0) {
    if (langfuse) {
      return [
        "No traces arrived from the Langfuse SDK.",
        "Usual reasons:",
        "  - The code sets the Langfuse address itself (baseUrl or host, or a .env file that replaces what is set). The traces",
        "    went to Langfuse then. Leave the address out during tests",
        "  - The program ends before the SDK sends. Call flush or shutdown first",
        "  - The SDK is older than version 3 for Python or 4 for JavaScript",
        `Guide: ${path.join(PACKAGE_FOLDER, "docs", "traces", "langfuse.md")}`,
      ];
    }
    return [
      "No traces arrived. habaki gave your command an address to send them to, and nothing used it.",
      "Usual reasons:",
      "  - The agent sends its traces to Langfuse. Run this again with --langfuse",
      "  - Tracing isn't turned on in the agent. LangGraph, LangChain and most others need a package for it",
      "  - The exporter uses gRPC. habaki needs OTLP over HTTP",
      "  - The program ends before the exporter sends. Shut the tracer down first",
      `Find your setup: ${path.join(PACKAGE_FOLDER, "docs", "traces", "README.md")}`,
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
    return [`Next: ${checkCommand({ file: out })}`];
  }
  if (result.traceCount < MIN_GOOD_RUNS) {
    return [
      ...noToolCalls,
      `Next: record at least ${MIN_GOOD_RUNS} good runs. You have ${result.traceCount}. habaki learns from 3 and tests the rule on 1.`,
      "Separate files work too: pass the unseen runs with --holdout.",
    ];
  }
  return noToolCalls.length ? noToolCalls : [`Next: habaki protect --file ${out}`];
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
        langfuse: { type: "boolean", default: false },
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
      langfuse: Boolean(values.langfuse),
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
      for (const line of captureNextSteps(result, displayOut, Boolean(values.langfuse))) console.error(line ? `  ${line}` : "");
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
