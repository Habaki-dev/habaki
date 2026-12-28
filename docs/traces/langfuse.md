---
title: Langfuse
description: Record runs from an agent that already sends its traces to Langfuse, or check traces that you exported from Langfuse.
order: 5
---

# Langfuse

> **This page is about the next version, which isn't on npm yet.** Do you have 1.0.0-rc.2? Read [this page for your version](https://github.com/habaki-dev/habaki/blob/v1.0.0-rc.2/docs/traces/langfuse.md).

If your agent already sends its traces to Langfuse, put `habaki capture --langfuse` in front of the command that runs your test cases. You don't change any code:

<!-- not run: needs your own agent -->
```bash
habaki capture --out good.jsonl --langfuse --require-traces -- npm run eval
habaki protect --check-lookup --file good.jsonl
```

`npm run eval` stands for your own command, such as `pytest` or `node evals.ts`. Use pretend tools, because Habaki records what happens and doesn't stop a real refund.

While that command runs, the traces go to `good.jsonl` instead of Langfuse, and your keys aren't used. That is only true if your code takes the address and the keys from the environment. `--langfuse` does this by setting `LANGFUSE_BASE_URL` and the keys for that one command. Tested with invented agents on `@langfuse/otel` and `@langfuse/tracing` 6.2.0 for TypeScript, and on version 5.3.0 for Python.

It doesn't work if:

- **your code sets the address itself**, with `baseUrl` or `host`, or with a `.env` file that replaces what is set, such as `load_dotenv(override=True)`. The traces then still go to Langfuse. Leave the address out during tests.
- **your agent loads its prompts from Langfuse.** They can't be loaded while the address points to Habaki. Use a fallback prompt in the test, or give the SDK an OpenTelemetry exporter as below.
- **the SDK is older** than version 3 for Python or version 4 for JavaScript. Those don't use OpenTelemetry.

## What your traces need

- **Mark tools as tools:** `asType: "tool"` in TypeScript, `as_type="tool"` in Python. Other observations aren't counted as tool calls.
- **In Python, call tools with named arguments**, as in `orders_lookup(order=order)`. Langfuse records unnamed ones as a list, and Habaki then has no name to match.
- **Send what is waiting before the program ends:** `await sdk.shutdown()` in TypeScript, `langfuse.flush()` in Python.
- **Give each test case a tag.** This is optional at first. Without it, results say `Case #3` and can't be compared by name.

In TypeScript the tag goes around the run:

```ts
await propagateAttributes({ tags: ["case:late-order"] }, () => runAgent(order));
```

## A complete example

This one is in Python. You need Python 3, and Habaki installed as in the [quickstart](../quickstart.md). Start in that folder and make a new one inside it. If you opened a new terminal, run the `export` line from the quickstart again first.

```bash
mkdir langfuse-agent && cd langfuse-agent
```

<!-- not run: downloads packages -->
```bash
python3 -m venv .venv
source .venv/bin/activate
pip install langfuse
```

```python title="evals.py"
import sys
from langfuse import get_client, observe, propagate_attributes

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

get_client().flush()  # Sends what is still waiting.
```

<!-- needs python -->
```bash
habaki capture --out good.jsonl --langfuse --require-traces -- python evals.py
habaki protect --check-lookup --file good.jsonl --approve
habaki capture --out new.jsonl --force --langfuse --require-traces -- python evals.py --broken
```

<!-- needs python; exit 1 -->
```bash
habaki check --file new.jsonl
```

<!-- output -->
```text
  ✗ case:t4  Stopped before refunds_create
      orders_lookup ✓ → refunds_create never called
```

### If you can't change the address

Give the SDK the standard OpenTelemetry exporter in your tests, and leave `--langfuse` out. In Python that is `Langfuse(span_exporter=OTLPSpanExporter())`, from `opentelemetry-exporter-otlp-proto-http`. In TypeScript it is `new LangfuseSpanProcessor({ exporter: new OTLPTraceExporter() })`, from `@opentelemetry/exporter-trace-otlp-http`. With `@langfuse/otel` 6.2.0 that package has to be older than 0.300.0.

## Use traces that are already in Langfuse

You can learn from recorded runs. Take at least four good ones that do the same job for different records.

**From the API.** This gets the steps of recent runs from Langfuse Cloud in the EU. Change the address for another region or your own server:

<!-- not run: needs a Langfuse account -->
```bash
curl -u "$LANGFUSE_PUBLIC_KEY:$LANGFUSE_SECRET_KEY" \
  "https://cloud.langfuse.com/api/public/v2/observations?fields=core,basic,io&limit=1000&traceId=TRACE_ID" > run-1.json
```

Keep `io` in `fields`, or the inputs and replies are missing. Tags from this kind of file aren't read yet, so results say `Case #1`.

**From the website.** Open a trace and choose **Download JSON**. It holds one run. Langfuse says that it leaves out very large inputs and outputs.

Either way, put the runs into one file. With [jq](https://jqlang.org), for downloads in a folder of their own:

<!-- not run: needs downloads from Langfuse -->
```bash
jq -s . downloads/*.json > good.json
habaki protect --check-lookup --diagnose --file good.json
```

For files from the API, use `jq -s 'map(.data[])' downloads/*.json > good.json`.

We built these two formats from Langfuse's documentation and invented data. They haven't been tried with a real account.

### The format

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
habaki protect --check-lookup --diagnose --file one-run.json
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
