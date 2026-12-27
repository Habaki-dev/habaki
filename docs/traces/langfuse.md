---
title: Langfuse
description: Capture runs from an agent that uses the Langfuse Python SDK, or check traces you exported from Langfuse as JSON.
order: 5
---

# Langfuse

There are two ways to use Habaki with Langfuse. For a check in CI, capture your eval run directly. For runs you've already recorded, export them as JSON.

## Capture an eval run

The Langfuse Python SDK is built on OpenTelemetry. During tests, give it the standard exporter, and the traces go to Habaki and not to Langfuse. Tested with version 5.3.0 on Python 3.13.

You need Python 3, and Habaki installed as in the [quickstart](../quickstart.md). Start in that folder and make a new one inside it. If you opened a new terminal, run the `export` line from the quickstart again first.

```bash
mkdir langfuse-agent && cd langfuse-agent
```

<!-- not run: downloads packages -->
```bash
python3 -m venv .venv
source .venv/bin/activate
pip install langfuse opentelemetry-exporter-otlp-proto-http
```

```python title="evals.py"
import sys
from langfuse import Langfuse, observe, propagate_attributes
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter

# The keys are required but never used, because nothing is sent to Langfuse.
langfuse = Langfuse(public_key="pk-lf-unused", secret_key="sk-lf-unused", span_exporter=OTLPSpanExporter())

CHARGES = {"1001": "ch_a81", "1002": "ch_b47", "1003": "ch_c12", "1004": "ch_d95"}

@observe(as_type="tool")
def orders_lookup(order):
    return {"charge_id": CHARGES[order]}

@observe(as_type="tool")
def refunds_create(charge_id):
    return {"ok": True}

@observe()
def refund(order):
    found = orders_lookup(order=order)
    if "--broken" in sys.argv and order == "1004":
        return "Refunded."
    refunds_create(charge_id=found["charge_id"])
    return "Refunded."

for number, order in enumerate(CHARGES, start=1):
    with propagate_attributes(tags=[f"case:t{number}"]):
        refund(order=order)

langfuse.flush()  # Sends what is still waiting.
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

Two things matter here:

- **Mark tools with `as_type="tool"`.** Other observations aren't counted as tool calls.
- **Call tools with named arguments**, as in `orders_lookup(order=order)`. Langfuse records unnamed ones as a list, and Habaki then has no name to match.

## Check exported traces

Habaki reads a JSON file with a list of traces, either `[...]` or `{"data": [...]}`, where each trace holds its observations. This is one complete run:

```json title="one-run.json"
[
  {
    "id": "trace-1",
    "name": "refund",
    "tags": ["case:t1"],
    "input": {"order": "1001"},
    "observations": [
      {
        "id": "obs-1", "traceId": "trace-1", "type": "TOOL", "name": "orders_lookup",
        "startTime": "2026-12-01T10:00:00.010Z", "endTime": "2026-12-01T10:00:00.070Z",
        "input": {"order": "1001"}, "output": {"charge_id": "ch_a81"}
      },
      {
        "id": "obs-2", "traceId": "trace-1", "type": "TOOL", "name": "refunds_create",
        "startTime": "2026-12-01T10:00:00.100Z", "endTime": "2026-12-01T10:00:00.180Z",
        "input": {"charge_id": "ch_a81"}, "output": {"ok": true}
      }
    ]
  }
]
```

<!-- exit 1 -->
```bash
habaki protect --diagnose --file one-run.json
```

<!-- output -->
```text
  ok    1. Export            Langfuse · 1 run
  FAIL  2. Good runs         fewer than 4 good runs
```

Habaki has read the run and asks for at least three more. For each trace:

- `observations` must be there even when it's empty. An empty list means "this run called no tools".
- Every tool observation needs an `id`, a `traceId`, `"type": "TOOL"`, both times, `input` and `output`.
- Costs need an observation of type `GENERATION` with `model` and `usage`, such as `{"input": 4200, "output": 180}`.

## Read from the Langfuse API

`habaki scan --langfuse` reads recent traces from your Langfuse project and reports on them. It only reads, and it takes the keys from the environment. It can't be used with `protect` or in place of a file in `check`.

<!-- not run: needs a Langfuse account -->
```bash
export LANGFUSE_PUBLIC_KEY=... LANGFUSE_SECRET_KEY=...
export LANGFUSE_BASE_URL=https://cloud.langfuse.com   # or your own server
habaki scan --langfuse --since 7d --limit 50
```

We tested this against recorded responses, not a live Langfuse project. If it fails on yours, tell us which version you run.
