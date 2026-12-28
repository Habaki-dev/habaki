---
title: OpenTelemetry
description: Capture OpenTelemetry traces from Python, JavaScript or any language with habaki capture, and the exact span attributes Habaki reads.
order: 3
---

# OpenTelemetry

> **This page is about the next version, which isn't on npm yet.** Do you have 1.0.0-rc.2? Read [this page for your version](https://github.com/habaki-dev/habaki/blob/v1.0.0-rc.2/docs/traces/opentelemetry.md).

`habaki capture` runs your eval command and saves the traces it sends. It listens only on your own machine and needs no collector or account.

```bash
habaki capture --help
```

It sets the standard `OTEL_EXPORTER_OTLP_*` variables for your command, so an exporter with default settings finds it. It accepts OTLP over HTTP, as JSON or protobuf. OTLP over gRPC (port 4317) doesn't work.

## Python

You need Python 3, and Habaki installed as in the [quickstart](../quickstart.md). Start in that folder and make a new one inside it. If you opened a new terminal, run the `export` line from the quickstart again first.

```bash
mkdir otel-agent && cd otel-agent
```

Install the SDK and the HTTP exporter:

<!-- not run: downloads packages -->
```bash
python3 -m venv .venv
source .venv/bin/activate
pip install opentelemetry-sdk opentelemetry-exporter-otlp-proto-http
```

This complete example records one span for each tool call. Tested with version 1.46.2 on Python 3.13.

```python title="evals.py"
import json, sys
from functools import wraps
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor

provider = TracerProvider()
provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter()))
tracer = provider.get_tracer("refund-agent")

def tool(function):
    """Records each call to a tool with its input and output."""
    @wraps(function)
    def recorded(**arguments):
        with tracer.start_as_current_span(f"execute_tool {function.__name__}") as span:
            span.set_attribute("gen_ai.operation.name", "execute_tool")
            span.set_attribute("gen_ai.tool.name", function.__name__)
            span.set_attribute("gen_ai.tool.call.arguments", json.dumps(arguments))
            result = function(**arguments)
            span.set_attribute("gen_ai.tool.call.result", json.dumps(result))
            return result
    return recorded

CHARGES = {"1001": "ch_a81", "1002": "ch_b47", "1003": "ch_c12", "1004": "ch_d95"}

@tool
def orders_lookup(order):
    return {"charge_id": CHARGES[order]}

@tool
def refunds_create(charge_id):
    return {"ok": True}

def refund(order):
    found = orders_lookup(order=order)
    if "--broken" in sys.argv and order == "1004":
        return
    refunds_create(charge_id=found["charge_id"])

for number, order in enumerate(CHARGES, start=1):
    with tracer.start_as_current_span("refund") as run:
        run.set_attribute("tag.tags", [f"case:t{number}"])
        run.set_attribute("input.value", json.dumps({"order": order}))
        refund(order)

provider.shutdown()  # Sends what is still waiting.
```

Record good runs, save the rule, then record the broken version and check it:

<!-- needs python -->
```bash
habaki capture --out good.jsonl --require-traces -- python evals.py
habaki protect --check-lookup --file good.jsonl --out review --approve
habaki capture --out new.jsonl --force --require-traces -- python evals.py --broken
```

<!-- needs python; exit 1 -->
```bash
habaki check --contract review/contract.json --file new.jsonl --offline --no-config
```

<!-- output -->
```text
  ✗ case:t4  Stopped before refunds_create
      orders_lookup ✓ → refunds_create never called
```

With pytest, wrap the command the same way: `habaki capture --out good.jsonl --require-traces -- pytest tests/evals`. Shut the provider down in a session fixture. [Check a Python agent with pytest](../tutorials/python-pytest.md) shows this.

## JavaScript

If your evals already run in Node.js, the [recorder](./typescript-recorder.md) is simpler. Use this if your agent already sends OpenTelemetry traces. You can work in the same new folder as for Python.

<!-- needs npm packages -->
```bash
npm install @opentelemetry/api@1.9 @opentelemetry/sdk-trace-node@2.12.0 @opentelemetry/exporter-trace-otlp-http@0.223.3
```

These versions work together. On 22 December 2026 the newest releases of the three packages asked for different versions of the API package, and npm refused to install them. npm also says that one of them is deprecated. It still works.

```js title="evals.mjs"
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { BatchSpanProcessor, NodeTracerProvider } from "@opentelemetry/sdk-trace-node";

const provider = new NodeTracerProvider({ spanProcessors: [new BatchSpanProcessor(new OTLPTraceExporter())] });
provider.register();
const tracer = provider.getTracer("refund-agent");

const tool = (name, run) => async (input) =>
  tracer.startActiveSpan(`execute_tool ${name}`, async (span) => {
    span.setAttributes({
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.tool.name": name,
      "gen_ai.tool.call.arguments": JSON.stringify(input),
    });
    try {
      const output = await run(input);
      span.setAttribute("gen_ai.tool.call.result", JSON.stringify(output));
      return output;
    } finally {
      span.end();
    }
  });

const charges = { 1001: "ch_a81", 1002: "ch_b47", 1003: "ch_c12", 1004: "ch_d95" };
const ordersLookup = tool("orders_lookup", async ({ order }) => ({ charge_id: charges[order] }));
const refundsCreate = tool("refunds_create", async () => ({ ok: true }));

for (const [i, order] of Object.keys(charges).entries()) {
  await tracer.startActiveSpan("refund", async (run) => {
    run.setAttributes({ "tag.tags": [`case:t${i + 1}`], "input.value": JSON.stringify({ order }) });
    const found = await ordersLookup({ order });
    await refundsCreate({ charge_id: found.charge_id });
    run.end();
  });
}
await provider.shutdown(); // Sends what is still waiting.
```

<!-- needs npm packages -->
```bash
habaki capture --out node-good.jsonl --require-traces -- node evals.mjs
habaki protect --check-lookup --file node-good.jsonl --out node-review --approve
```

## Other languages

Any OpenTelemetry SDK that exports over HTTP can be captured the same way, for example Go's `otlptracehttp`. Add the attributes below to your tool spans, and shut the tracer provider down before the program ends.

## Attributes Habaki reads

| What | Attribute | Needed? |
| --- | --- | --- |
| Marks a tool call | `gen_ai.operation.name` = `execute_tool` | Yes |
| Tool name | `gen_ai.tool.name` | Yes |
| Tool input | `gen_ai.tool.call.arguments`, as a JSON string | Yes |
| Tool output | `gen_ai.tool.call.result`, as a JSON string | Yes |
| Run input | `input.value` on the root span | Recommended. Inputs must differ between runs |
| Case and other tags | `tag.tags` on the root span, a list of strings | Recommended |
| Failed call | Span status `ERROR` | When a tool fails |
| Model and tokens | `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens` on model spans | Only for costs |

The first four names come from OpenTelemetry's conventions for generative AI, which are still changing. Habaki also reads the attributes of [OpenInference](./openinference.md) and [Langfuse](./langfuse.md).

## Files you already have

Habaki reads OTLP JSON: one `{"resourceSpans": [...]}` object, or one per line. The OpenTelemetry Collector's file exporter writes this with `format: json`. We haven't tested the Collector itself. This is one complete run:

```json title="one-run.json"
{"resourceSpans": [{"scopeSpans": [{"spans": [
  {
    "traceId": "00000000000000000000000000000001", "spanId": "1000000000000001", "name": "refund",
    "startTimeUnixNano": "1764583200000000000", "endTimeUnixNano": "1764583200400000000",
    "attributes": [
      {"key": "input.value", "value": {"stringValue": "{\"order\": \"1001\"}"}},
      {"key": "tag.tags", "value": {"arrayValue": {"values": [{"stringValue": "case:t1"}]}}}
    ]
  },
  {
    "traceId": "00000000000000000000000000000001", "spanId": "1000000000000002", "parentSpanId": "1000000000000001",
    "name": "execute_tool orders_lookup",
    "startTimeUnixNano": "1764583200010000000", "endTimeUnixNano": "1764583200070000000",
    "attributes": [
      {"key": "gen_ai.operation.name", "value": {"stringValue": "execute_tool"}},
      {"key": "gen_ai.tool.name", "value": {"stringValue": "orders_lookup"}},
      {"key": "gen_ai.tool.call.arguments", "value": {"stringValue": "{\"order\": \"1001\"}"}},
      {"key": "gen_ai.tool.call.result", "value": {"stringValue": "{\"charge_id\": \"ch_a81\"}"}}
    ]
  },
  {
    "traceId": "00000000000000000000000000000001", "spanId": "1000000000000003", "parentSpanId": "1000000000000001",
    "name": "execute_tool refunds_create",
    "startTimeUnixNano": "1764583200100000000", "endTimeUnixNano": "1764583200180000000",
    "attributes": [
      {"key": "gen_ai.operation.name", "value": {"stringValue": "execute_tool"}},
      {"key": "gen_ai.tool.name", "value": {"stringValue": "refunds_create"}},
      {"key": "gen_ai.tool.call.arguments", "value": {"stringValue": "{\"charge_id\": \"ch_a81\"}"}},
      {"key": "gen_ai.tool.call.result", "value": {"stringValue": "{\"ok\": true}"}}
    ]
  }
]}]}]}
```

One run isn't enough to learn from, so the check reads the file and then asks for more:

<!-- exit 1 -->
```bash
habaki protect --check-lookup --diagnose --file one-run.json
```

<!-- output -->
```text
  ok    1. Export            OTLP · 1 run
  FAIL  2. Good runs         fewer than 4 good runs
```

## If it doesn't work

- **0 traces captured.** In Node.js, the usual cause is a script that ended before the exporter sent anything. Call `await provider.shutdown()` at the end. The Python SDK does this by itself on a normal exit, but not if the process is killed. `--require-traces` makes this fail instead of passing quietly.
- **Still 0 traces.** Your code sets its own endpoint, or uses the gRPC exporter. Remove the endpoint so that the exporter reads the environment, and use the HTTP exporter.
- **"Unrecognized evaluation record".** The file came from `ConsoleSpanExporter`, which prints a debugging format that Habaki can't read. Use `habaki capture`.
- **"Some tool calls in the export have no input or no reply".** Your instrumentation leaves out content by default. Look for its setting to record inputs and outputs.
- **Calls that seem to overlap.** The Node.js SDK cuts the time a span starts to a whole millisecond, so a lookup can appear to end just after the next call began. Habaki allows for that when the overlap is under 1 ms. A longer one is a real overlap, and Habaki reports `write_precondition_missing`.
