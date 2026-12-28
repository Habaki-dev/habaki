---
title: Trace export cookbook
description: One page that says which guide to use for your traces, with the smallest file Habaki accepts and a sample policy.
site: false
---

# Trace export cookbook

> **This page is about the next version, which isn't on npm yet.** Do you have 1.0.0-rc.2? Read [this page for your version](https://github.com/habaki-dev/habaki/blob/v1.0.0-rc.2/docs/trace-export-cookbook.md).

Short answers, with a link to the full guide for each. Every example in the guides was run.

| Your setup | Start here |
| --- | --- |
| An agent that sends OpenTelemetry traces | [Recipe 1](#recipe-1-capture-an-eval-run) |
| A JavaScript or TypeScript test suite with pretend tools | [Recipe 2](#recipe-2-record-in-typescript) |
| OpenTelemetry files you already have | [Recipe 3](#recipe-3-opentelemetry-files) |
| Langfuse | [Recipe 4](#recipe-4-langfuse) |
| OpenInference or LangSmith | [Recipe 5](#recipe-5-openinference-and-langsmith) |
| A tool policy, or a baseline to refresh | [Recipe 6](#recipe-6-habakiconfigjson-guide) |

Using a framework? [Supported frameworks](./support-matrix.md) lists the ones that were tried, with versions and limits.

Whatever you use, Habaki needs at least four good runs with different inputs, complete tool inputs and outputs, start and end times, and an ID that goes from a lookup into the action. [Getting traces in](./traces/README.md) explains why. Check any file with:

<!-- not run: needs a trace file -->
```bash
habaki protect --check-lookup --diagnose --file traces.jsonl
```

## Recipe 1: Capture an eval run

<!-- not run: stands for your own command -->
```bash
habaki capture --out traces.jsonl --require-traces -- pytest tests/evals
```

Habaki listens on your own machine only, sets the standard OpenTelemetry variables for the command, saves what arrives, and exits with the command's exit code. It accepts OTLP over HTTP, as protobuf or JSON. It doesn't accept gRPC.

It sets four variables: `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `OTEL_EXPORTER_OTLP_PROTOCOL` and `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL`.

**Send what's left before the script ends.** Exporters send traces in batches. In Node.js, call `await provider.shutdown()` at the end, or a short script sends nothing. The Python SDK does this by itself on a normal exit, but not if the process is killed or calls `os._exit`. `--require-traces` fails the command when nothing arrived.

Full guide: [OpenTelemetry](./traces/opentelemetry.md).

## Recipe 2: Record in TypeScript

The recorder saves each tool call from inside your test, so you need no tracing library. Try it in a new folder inside the one where you installed Habaki:

```bash
mkdir cookbook && cd cookbook
```

```js title="record.mjs"
import { createTraceRecorder } from "habaki";

const tickets = { "WEB-201": "TK-7851", "WEB-202": "TK-1073", "WEB-203": "TK-4318", "WEB-204": "TK-3282" };
const recorder = createTraceRecorder();
for (const [i, [reference, id]] of Object.entries(tickets).entries()) {
  recorder.case(`t${i + 1}`, { input: { reference } })
    .tool("tickets_lookup", { reference }, { ticket: { id } })
    .tool("tickets_route", { ticket_id: id, queue: "billing" }, { receipt: { acknowledged: true } })
    .finish();
}
await recorder.writeFile("good.json", { overwrite: true });
```

```bash
node record.mjs
habaki protect --check-lookup --file good.json --out review --approve
```

Full guides: [Record runs in TypeScript or JavaScript](./traces/typescript-recorder.md) and [Fail a unit test when the agent skips a step](./tutorials/unit-test.md).

## Recipe 3: OpenTelemetry files

Habaki reads OTLP JSON: objects with a `resourceSpans` list, one per line or in one file. The OpenTelemetry Collector's `file` exporter writes this with `format: json`, which is its default. The SDK's `ConsoleSpanExporter` prints a different shape, which Habaki can't read.

This is the smallest useful run: a root span with a case tag, and a span for each tool call.

```json title="one-run.jsonl"
{"resourceSpans":[{"scopeSpans":[{"spans":[{"traceId":"00000000000000000000000000000001","spanId":"1000000000000001","name":"ticket-routing","startTimeUnixNano":"1764583200000000000","endTimeUnixNano":"1764583200400000000","attributes":[{"key":"input.value","value":{"stringValue":"{\"reference\":\"WEB-201\"}"}},{"key":"tag.tags","value":{"arrayValue":{"values":[{"stringValue":"case:t1"}]}}}]},{"traceId":"00000000000000000000000000000001","spanId":"1000000000000002","parentSpanId":"1000000000000001","name":"execute_tool tickets_lookup","startTimeUnixNano":"1764583200012000000","endTimeUnixNano":"1764583200072000000","attributes":[{"key":"gen_ai.operation.name","value":{"stringValue":"execute_tool"}},{"key":"gen_ai.tool.name","value":{"stringValue":"tickets_lookup"}},{"key":"gen_ai.tool.call.arguments","value":{"stringValue":"{\"reference\":\"WEB-201\"}"}},{"key":"gen_ai.tool.call.result","value":{"stringValue":"{\"ticket\":{\"id\":\"TK-7851\"}}"}}]},{"traceId":"00000000000000000000000000000001","spanId":"1000000000000003","parentSpanId":"1000000000000001","name":"execute_tool tickets_route","startTimeUnixNano":"1764583200100000000","endTimeUnixNano":"1764583200182000000","attributes":[{"key":"gen_ai.operation.name","value":{"stringValue":"execute_tool"}},{"key":"gen_ai.tool.name","value":{"stringValue":"tickets_route"}},{"key":"gen_ai.tool.call.arguments","value":{"stringValue":"{\"ticket_id\":\"TK-7851\",\"queue\":\"billing\"}"}},{"key":"gen_ai.tool.call.result","value":{"stringValue":"{\"receipt\":{\"acknowledged\":true}}"}}]}]}]}]}
```

It passes the rule from recipe 2:

```bash
habaki check --contract review/contract.json --file one-run.jsonl --offline --no-config
```

Full guide, with every attribute Habaki reads: [OpenTelemetry](./traces/opentelemetry.md#attributes-habaki-reads).

## Recipe 4: Langfuse

Habaki reads an array of Langfuse traces, or an object with the array under `data`. Each trace needs its `observations`, and each tool call needs an `id`, `type: "TOOL"`, `name`, `startTime`, `endTime`, `input` and `output`. A run that called no tools needs an empty `observations` list.

Full guide, with a complete file: [Langfuse](./traces/langfuse.md).

## Recipe 5: OpenInference and LangSmith

- **OpenInference** marks a tool call with `openinference.span.kind` set to `TOOL`. Habaki reads its input from `input.value` and its output from `output.value`. Full guide: [OpenInference](./traces/openinference.md).
- **Arize Phoenix** exports are read as they are. Full guide: [Runs from Arize Phoenix](./traces/openinference.md#runs-from-arize-phoenix).
- **LangSmith** runs need `run_type: "tool"`, with `inputs`, `outputs`, `start_time` and `end_time`. Full guide: [LangSmith](./traces/langsmith.md).

## Recipe 6: habaki.config.json guide

You need a config file only if you want to change a default. The usual reason is a new tool that only reads but has a name that doesn't say so. Without a config, such a tool fails the check, except in runs that must not act.

```json title="habaki.config.json"
{
  "version": 1,
  "tools": {
    "tickets_search": { "sideEffect": "read_only", "verified": true }
  }
}
```

`"verified": true` means a person has confirmed what the tool does. Pass the same file with `--config habaki.config.json` to `protect`, `check`, `scan` and `rebaseline`.

```bash
habaki check --contract review/contract.json --file one-run.jsonl --offline --config habaki.config.json
```

Keep a config private if it holds internal host names, local paths or prices you negotiated.

To refresh the baseline after you add cases, see [When your agent is meant to change](./tutorials/change-the-rule.md).

## If `protect` refuses your file

| Reason | What it means | What to do |
| --- | --- | --- |
| `skipped_action` | Some runs never did the action, or called no tools at all | If they were right, tag both kinds and pass `--selector-tag` and `--forbid-tag`. If not, fix the agent. See [When the agent must not act](./tutorials/must-not-act.md) |
| `ack_present_only` | The action returned an ID or a URL, but no yes or no | Confirm that the tool does the write, then pass `--success-present '$.field'` |
| `ack_unchanged` | The action only returned what it was sent, or what the lookup had returned before | Have the tool return a field about the change, such as `{"ok": true}` or the new value |
| `ack_text` | The action answered with a sentence | Run `habaki protect` in a terminal and confirm the wording, or pass it with `--success-text` |
| `ack_text_varies` | The action's sentences share too little wording | Have the tool return a field such as `{"ok": true}` |
| `ack_string` | The action returned `"true"` as text | Return a real JSON `true` |
| `too_few_cases` | Fewer than four good runs that act | Record more, with different IDs |
| `tool_name_redacted` | A tool name looks like an internal host name, so Habaki hid it | Give it a plain name under `toolAliases` in a private config |
| `invalid_export` | Habaki can't read the file | Check the format against the recipe above |
