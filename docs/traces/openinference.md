---
title: OpenInference
description: Record tool calls with OpenInference attributes, the format used by Arize Phoenix, and check them with Habaki.
order: 7
---

# OpenInference

OpenInference is a set of names for OpenTelemetry attributes, used by Arize Phoenix and others. Habaki reads tool calls recorded with those names.

This guide records your own Python functions with OpenInference's decorators. We ran it with `openinference-instrumentation` 0.1.86 on Python 3.13. If you use a framework, an OpenInference package may record it for you. [Supported frameworks](../support-matrix.md) lists the ones that were tried.

## A complete example

You need Python 3, and Habaki installed as in the [quickstart](../quickstart.md). Start in that folder and make a new one inside it. If you opened a new terminal, run the `export` line from the quickstart again first.

```bash
mkdir openinference-agent && cd openinference-agent
```

<!-- not run: downloads packages -->
```bash
python3 -m venv .venv
source .venv/bin/activate
pip install openinference-instrumentation opentelemetry-sdk opentelemetry-exporter-otlp-proto-http
```

```python title="evals.py"
import sys
from openinference.instrumentation import TracerProvider, using_attributes
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.trace.export import BatchSpanProcessor

provider = TracerProvider()
provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter()))
tracer = provider.get_tracer("refund-agent")

CHARGES = {"1001": "ch_a81", "1002": "ch_b47", "1003": "ch_c12", "1004": "ch_d95"}

@tracer.tool
def orders_lookup(order):
    return {"charge_id": CHARGES[order]}

@tracer.tool
def refunds_create(charge_id):
    return {"ok": True}

@tracer.chain
def refund(order):
    found = orders_lookup(order=order)
    if "--broken" in sys.argv and order == "1004":
        return "Refunded."
    refunds_create(charge_id=found["charge_id"])
    return "Refunded."

for number, order in enumerate(CHARGES, start=1):
    with using_attributes(tags=[f"case:t{number}"]):
        refund(order)

provider.shutdown()  # Sends what is still waiting.
```

<!-- needs python -->
```bash
habaki capture --out good.jsonl --require-traces -- python evals.py
habaki protect --file good.jsonl --out review --approve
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

## Attributes Habaki reads

| What | Attribute |
| --- | --- |
| Marks a tool call | `openinference.span.kind` = `TOOL` |
| Tool name | `tool.name` |
| Tool input | `input.value`, as a JSON string |
| Tool output | `output.value`, as a JSON string |
| Case and other tags | `tag.tags` on the root span |
| Run input | `input.value` on the root span |
| Model and tokens, for costs | `llm.model_name`, `llm.token_count.prompt`, `llm.token_count.completion` |

If a span also has `tool.parameters` with real arguments in it, Habaki uses those. It ignores a JSON schema there, which is what OpenInference's decorators write.

Files need the same `resourceSpans` layout as any other [OpenTelemetry export](./opentelemetry.md#files-you-already-have).
