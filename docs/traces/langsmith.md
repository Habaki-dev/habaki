---
title: LangSmith
description: Record LangSmith runs to a local file without an account, or export runs you already have, and check them with Habaki.
order: 6
---

# LangSmith

> **This page is about the next version, which isn't on npm yet.** Do you have 1.0.0-rc.2? Read [this page for your version](https://github.com/habaki-dev/habaki/blob/v1.0.0-rc.2/docs/traces/langsmith.md).

Habaki reads LangSmith run records from a JSON or JSONL file, with one record for each run. You can write that file from your evals or export it from a project.

> This guide covers functions traced with `@traceable`. If LangChain or LangGraph runs your tools, follow [LangGraph](./langgraph.md) instead.

## Record an eval run to a file

LangSmith can trace without uploading. Tested with version 0.18.2 on Python 3.13.

You need Python 3, and Habaki installed as in the [quickstart](../quickstart.md). Start in that folder and make a new one inside it. If you opened a new terminal, run the `export` line from the quickstart again first.

```bash
mkdir langsmith-agent && cd langsmith-agent
```

<!-- not run: downloads packages -->
```bash
python3 -m venv .venv
source .venv/bin/activate
pip install langsmith
```

```python title="evals.py"
import json, sys
from langsmith import Client, traceable
from langsmith.run_helpers import tracing_context

CHARGES = {"1001": "ch_a81", "1002": "ch_b47", "1003": "ch_c12", "1004": "ch_d95"}

@traceable(run_type="tool")
def orders_lookup(order):
    return {"charge_id": CHARGES[order]}

@traceable(run_type="tool")
def refunds_create(charge_id):
    return {"ok": True}

@traceable
def refund(order):
    found = orders_lookup(order)
    if "--broken" in sys.argv and order == "1004":
        return "Refunded."
    refunds_create(found["charge_id"])
    return "Refunded."

def save(run, file):
    """Writes a run and the runs inside it, one per line."""
    file.write(json.dumps({
        "id": str(run.id),
        "trace_id": str(run.trace_id),
        "parent_run_id": str(run.parent_run_id) if run.parent_run_id else None,
        "run_type": run.run_type,
        "name": run.name,
        "start_time": run.start_time.isoformat(),
        "end_time": run.end_time.isoformat(),
        "inputs": run.inputs,
        "outputs": run.outputs,
        "error": run.error,
        "tags": run.tags,
    }) + "\n")
    for child in run.child_runs:
        save(child, file)

# "local" records runs without uploading them. The client settings stop it from calling LangSmith at all.
offline = Client(api_key="unused", info={})
with open(sys.argv[1], "w") as file, tracing_context(enabled="local", client=offline):
    for number, order in enumerate(CHARGES, start=1):
        refund(order, langsmith_extra={"tags": [f"case:t{number}"], "on_end": lambda run: save(run, file)})
```

<!-- needs python -->
```bash
python evals.py good.jsonl
habaki protect --check-lookup --file good.jsonl --out review --approve
python evals.py new.jsonl --broken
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

LangSmith may print a line about run compression. You can ignore it here.

## Export runs you already have

This saves the most recent runs of one project. It needs your LangSmith key, and we haven't run it against a live account. We checked only that Habaki reads what the SDK's run records turn into.

```python
import json
from langsmith import Client

client = Client()  # Reads LANGSMITH_API_KEY.
with open("export.jsonl", "w") as file:
    for root in client.list_runs(project_name="your-test-project", is_root=True, limit=20):
        for run in client.list_runs(project_name="your-test-project", trace_id=root.trace_id):
            file.write(json.dumps(run.model_dump(mode="json")) + "\n")
```

Export a project that holds test runs, not customer conversations.

## The fields Habaki reads

| Field | Notes |
| --- | --- |
| `id`, `trace_id`, `parent_run_id` | The first run of a trace has `null` as its parent |
| `run_type` | `tool` marks a tool call |
| `name`, `inputs`, `outputs` | Complete, not shortened |
| `start_time`, `end_time` | On every run |
| `error` | Text when the call failed, otherwise `null` |
| `tags` | Put `case:t1` and any other tags on the first run |

One complete run looks like this:

```json title="one-run.jsonl"
{"id": "run-1", "trace_id": "run-1", "parent_run_id": null, "run_type": "chain", "name": "refund", "start_time": "2026-12-01T10:00:00.000Z", "end_time": "2026-12-01T10:00:00.400Z", "inputs": {"order": "1001"}, "outputs": {"output": "Refunded."}, "error": null, "tags": ["case:t1"]}
{"id": "run-2", "trace_id": "run-1", "parent_run_id": "run-1", "run_type": "tool", "name": "orders_lookup", "start_time": "2026-12-01T10:00:00.010Z", "end_time": "2026-12-01T10:00:00.070Z", "inputs": {"order": "1001"}, "outputs": {"charge_id": "ch_a81"}, "error": null}
{"id": "run-3", "trace_id": "run-1", "parent_run_id": "run-1", "run_type": "tool", "name": "refunds_create", "start_time": "2026-12-01T10:00:00.100Z", "end_time": "2026-12-01T10:00:00.180Z", "inputs": {"charge_id": "ch_a81"}, "outputs": {"ok": true}, "error": null}
```

One run isn't enough to learn from, so the check reads it and then asks for more:

<!-- exit 1 -->
```bash
habaki protect --check-lookup --diagnose --file one-run.jsonl
```

<!-- output -->
```text
  ok    1. Export            LangSmith · 1 run
  FAIL  2. Good runs         fewer than 4 good runs
```
