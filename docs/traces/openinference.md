---
title: OpenInference
description: Record tool calls with OpenInference attributes, the format used by Arize Phoenix, and check them with Habaki.
order: 7
---

# OpenInference

> **This page is about the next version, which isn't on npm yet.** Do you have 1.0.0-rc.2? Read [this page for your version](https://github.com/habaki-dev/habaki/blob/v1.0.0-rc.2/docs/traces/openinference.md).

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

## Runs from Arize Phoenix

If your agent already sends its traces to Phoenix, save them to one file. You don't have to convert it. We ran the three ways below on Phoenix 23.3.0.

Give each agent a Phoenix project of its own, and keep good and broken runs apart. If a project already holds several agents, [save only the runs of one](#only-one-agents-runs). If the runs have no tags, [add them to the file](#sort-runs-that-are-already-recorded).

### With the px command

<!-- not run: needs a Phoenix server -->
```bash
export PHOENIX_HOST=http://localhost:6006
export PHOENIX_PROJECT=default
npx @arizeai/phoenix-cli trace list --format raw --no-progress --limit 1000 > good.json
habaki protect --check-lookup --file good.json --out review
```

This saves the runs of every agent in the project. `--limit` counts runs, newest first. Without it you get only 10. `--last-n-minutes` and `--since` pick a time range. Don't use `px span list`: it stops at 100 spans and doesn't say so.

### With the REST API

Phoenix returns at most 1,000 spans at a time. This script saves every page, one on each line. Without arguments it saves the whole project:

<!-- not run: needs a Phoenix server -->
```python title="get_spans.py"
import json, os, sys, urllib.parse, urllib.request

project = urllib.parse.quote(os.environ["PHOENIX_PROJECT"], safe="")
address = f"{os.environ['PHOENIX_HOST']}/v1/projects/{project}/spans?limit=1000"
headers = {"Authorization": f"Bearer {os.environ['PHOENIX_API_KEY']}"} if "PHOENIX_API_KEY" in os.environ else {}

def pages(filters):
    cursor = ""
    while cursor is not None:
        query = filters + ([("cursor", cursor)] if cursor else [])
        url = address + "".join(f"&{name}={urllib.parse.quote(value, safe='')}" for name, value in query)
        with urllib.request.urlopen(urllib.request.Request(url, headers=headers)) as reply:
            page = json.load(reply)
        yield page
        cursor = page["next_cursor"]

# Phoenix says nothing about a filter that it doesn't know, and returns every agent's runs.
# So ask for something that no span has. If a span comes back, the filter does nothing.
NOTHING = {"name": "habaki-no-such-span", "attribute": "habaki.no.such:value", "trace_id": "0" * 32,
           "start_time": "9000-01-01T00:00:00Z", "end_time": "1971-01-01T00:00:00Z"}

wanted = [argument.partition("=")[::2] for argument in sys.argv[1:]]
if wanted:
    for name in [*(filter[0] for filter in wanted), "trace_id"]:
        if name not in NOTHING:
            sys.exit(f"Unknown filter {name}. Use one of these, then = and a value: {', '.join(NOTHING)}.")
        if next(pages([(name, NOTHING[name])]))["data"]:
            sys.exit(f"This Phoenix doesn't know the filter {name}, so it would return every agent's runs. Nothing was saved.")
    # The filter finds single spans. Take the whole runs that they belong to.
    runs = sorted({span["context"]["trace_id"] for page in pages(wanted) for span in page["data"]})
    if not runs:
        sys.exit("No span matches.")
    batches = [[("trace_id", run) for run in runs[i:i + 50]] for i in range(0, len(runs), 50)]
else:
    batches = [[]]

for batch in batches:
    for page in pages(batch):
        print(json.dumps(page))
```

<!-- not run: needs a Phoenix server -->
```bash
python get_spans.py > good.jsonl
```

Keep the pages as they are. The spans come newest first, so a missing page takes away the start of a run, such as a lookup or a first refund. With whole pages, `protect` and `check` refuse a file in which one is missing. They can't see that in a plain list of spans, such as `get_spans()` in Python returns: its limit is 100 unless you pass another.

#### Only one agent's runs

Pass the script something that only this agent's runs have. It asks Phoenix which spans match and saves the whole runs that they belong to. It downloads nothing from other runs.

<!-- not run: needs a Phoenix server -->
```bash
python get_spans.py name=refund_agent > good.jsonl
python get_spans.py attribute=metadata.agent:refunds > good.jsonl
```

- `name` is the name of a span, such as the one around the whole run. Phoenix shows it in the list of traces.
- `attribute` is a field that you record, and its value after a colon. For the second line, wrap each run in `using_attributes(metadata={"agent": "refunds"})`.
- Several arguments with different names, such as `name=... start_time=2026-12-01T00:00:00Z`, must all fit the same span.
- `name` needs Phoenix 13.15 or later, and `attribute` needs 14.9. An older one ignores the filter and returns every agent's runs, so the script asks for a span that can't exist first. If it gets one, it stops and saves nothing.
- If another agent works inside the same run, its spans are saved too.
- Runs with no matching span are left out, and so are [pieces of a run](../troubleshooting.md#a-run-is-stored-in-pieces) that lost the span around them.

Don't use a name that other agents may have too, such as a framework's default name. Don't use a tool name if other agents have the same tool, or if a run may skip it. A run that skipped the action would be missing from the file.

#### Sort runs that are already recorded

Some runs should act and others rightly don't, or the file holds two jobs. New recordings should [get a tag from the test](../tutorials/must-not-act.md). For runs that you already have, add the tags to the file. Save this as `tag_runs.py`:

<!-- not run: needs a Phoenix server -->
```python title="tag_runs.py"
import json, sys

pages = [json.loads(line) for line in open(sys.argv[1])]
runs = {}
# One span for each run: the outermost if it was recorded, or else the first.
for span in sorted((span for page in pages for span in page["data"]), key=lambda span: (span["parent_id"] is not None, span["start_time"])):
    runs.setdefault(span["context"]["trace_id"], span)

if len(sys.argv) == 2:
    for run, span in sorted(runs.items(), key=lambda item: item[1]["start_time"]):
        asked = json.dumps(span["attributes"].get("input.value", ""))[:100]
        print(run, "#", span["start_time"][:19], span["name"], asked)
else:
    tagged = set()
    for line in open(sys.argv[2]):
        run, *tags = line.split("#")[0].split() or [None]
        if run and run not in runs:
            sys.exit(f"No run {run} in {sys.argv[1]}.")
        if run in tagged:
            sys.exit(f"Run {run} is in {sys.argv[2]} twice.")
        if tags:
            tagged.add(run)
            attributes = runs[run]["attributes"]
            attributes["tag.tags"] = [*attributes.get("tag.tags", []), *tags]
    print(f"Tagged {len(tagged)} of {len(runs)} runs.", file=sys.stderr)
    for page in pages:
        print(json.dumps(page))
```

First list the runs:

<!-- not run: needs a Phoenix server -->
```bash
python tag_runs.py good.jsonl > runs.txt
```

Each line has the trace ID, then `#`, the time, the name and the start of the input. Write one or more tags before the `#`:

```text
19f3423b54e34cb7ba4f07c029f033ac refund-due # 2026-12-27T23:24:21 refund_agent "1120"
3d247fcccd88814df24d882d39f9366c no-refund # 2026-12-27T23:24:21 refund_agent "1999"
```

Decide by what the run was asked to do, not by what the agent did. If you tag a run `no-refund` because it made no refund, you hide the bug that you want to catch. Then write a file with the tags and learn from it:

<!-- not run: needs a Phoenix server -->
```bash
python tag_runs.py good.jsonl runs.txt > tagged.jsonl
habaki protect --check-lookup --file tagged.jsonl --selector-tag refund-due --forbid-tag no-refund --out review
```

For two jobs, leave out `--forbid-tag` and make one rule for each tag. A run without a tag isn't learned from. Later runs need the same tags, or the check doesn't cover them.

Don't delete runs from the pages to split them. Each page names the first span of the next one, so Habaki takes the file for one with a missing page. If you want a file for each job, let Phoenix split them:

<!-- not run: needs a Phoenix server -->
```bash
python get_spans.py trace_id=19f3423b54e34cb7ba4f07c029f033ac trace_id=3d247fcccd88814df24d882d39f9366c > refunds.jsonl
```

### With the download button

Open the project, choose **Traces**, select the runs and download them. Set the data to **Traces** and the format to **JSONL** or **OTLP JSON**. With **Spans**, the file has only the spans that you selected, and `protect` finds no tool calls in it.

These files, and `runs.txt`, hold what the agent saw. Keep them out of Git.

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

Files need the same `resourceSpans` layout as any other [OpenTelemetry export](./opentelemetry.md#files-you-already-have), or come [from Phoenix](#runs-from-arize-phoenix).
