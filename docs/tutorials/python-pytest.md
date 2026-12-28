---
title: Check a Python agent with pytest
nav: Python and pytest
description: Record a Python agent's tool calls while pytest runs, then check them with Habaki. No change to the agent's own code.
order: 4
---

# Check a Python agent with pytest

> **This page is about the next version, which isn't on npm yet.** Do you have 1.0.0-rc.2? Read [this page for your version](https://github.com/habaki-dev/habaki/blob/v1.0.0-rc.2/docs/tutorials/python-pytest.md).

Habaki is a Node.js program, but your agent can be in any language that sends OpenTelemetry traces. In this tutorial pytest runs a small Python agent against pretend tools, `habaki capture` records it, and `habaki check` finds a run that skipped its refund.

You need Python 3 (tested with 3.13), Node.js 22 or later, and Habaki installed as in the [quickstart](../quickstart.md). Work in a new folder inside that one. If you opened a new terminal, run the `export` line from the quickstart again first.

```bash
mkdir python-agent && cd python-agent
```

<!-- not run: downloads packages -->
```bash
python3 -m venv .venv
source .venv/bin/activate
pip install pytest opentelemetry-sdk opentelemetry-exporter-otlp-proto-http
```

## 1. The agent

```python title="agent.py"
def refund(order, tools):
    found = tools["orders_lookup"](order=order)
    tools["refunds_create"](charge_id=found["charge_id"])
    return f"Order {order} has been refunded."
```

## 2. Record tool calls in a fixture

All the tracing goes in `conftest.py`, so the agent doesn't change:

```python title="conftest.py"
import json

import pytest
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor


@pytest.fixture(scope="session")
def tracer():
    provider = TracerProvider()
    provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter()))
    yield provider.get_tracer("refund-agent")
    provider.shutdown()  # Sends the last runs.


@pytest.fixture
def record(tracer):
    """Runs one case with pretend tools and records each call."""

    def run_case(case, agent, order, tools):
        def recorded(name, function):
            def call(**arguments):
                with tracer.start_as_current_span(f"execute_tool {name}") as span:
                    span.set_attribute("gen_ai.operation.name", "execute_tool")
                    span.set_attribute("gen_ai.tool.name", name)
                    span.set_attribute("gen_ai.tool.call.arguments", json.dumps(arguments))
                    result = function(**arguments)
                    span.set_attribute("gen_ai.tool.call.result", json.dumps(result))
                    return result

            return call

        with tracer.start_as_current_span("refund") as span:
            span.set_attribute("tag.tags", [f"case:{case}"])
            span.set_attribute("input.value", json.dumps({"order": order}))
            return agent(order, {name: recorded(name, f) for name, f in tools.items()})

    return run_case
```

Give every case its own name, and keep it the same from run to run. Habaki uses the name to match a new run with the old one.

If you use PydanticAI, LangGraph or another framework that already sends traces, use its guide in [Getting traces in](../traces/README.md) in place of `recorded`.

## 3. The tests

```python title="test_refunds.py"
import pytest

from agent import refund

CHARGES = {"1001": "ch_a81", "1002": "ch_b47", "1003": "ch_c12", "1004": "ch_d95"}


@pytest.mark.parametrize("case, order", [(f"t{i}", order) for i, order in enumerate(CHARGES, 1)])
def test_refund(record, case, order):
    answer = record(case, refund, order, {
        "orders_lookup": lambda order: {"charge_id": CHARGES[order]},
        "refunds_create": lambda charge_id: {"ok": True},
    })
    assert "refunded" in answer
```

## 4. Record good runs and save the rule

Put `habaki capture ... --` in front of your usual command:

<!-- needs python -->
```bash
habaki capture --out good.jsonl --require-traces -- pytest -q
habaki protect --check-lookup --file good.jsonl --out review --approve
```

`--require-traces` fails the command if pytest passed but nothing was recorded, for example because the tests that use `record` were skipped.

Commit `review/`, but not the trace files.

## 5. Break the agent

```python title="agent.py"
def refund(order, tools):
    found = tools["orders_lookup"](order=order)
    if order != "1004":
        tools["refunds_create"](charge_id=found["charge_id"])
    return f"Order {order} has been refunded."
```

pytest still passes, because the answer still says "refunded":

<!-- needs python -->
```bash
habaki capture --out new.jsonl --force --require-traces -- pytest -q
```

<!-- output -->
```text
habaki capture: 4 traces, 7 tool spans (11 spans total) saved to new.jsonl
```

It recorded 7 tool calls where the good run had 8. Habaki says which one is missing:

<!-- needs python; exit 1 -->
```bash
habaki check --contract review/contract.json --baseline review/baseline.json --file new.jsonl --offline --no-config --allow-performance-drift
```

<!-- output -->
```text
  ✗ case:t4  Stopped before refunds_create
      orders_lookup ✓ → refunds_create never called
```

`--allow-performance-drift` ignores small timing differences between runs. Pretend tools finish in microseconds, so their timing says nothing useful.

## Good to know

- `habaki capture` exits with pytest's own exit code, so a failing test still fails the step.
- With `pytest-xdist`, each worker process has its own session fixture and sends to the same address, so the runs end up in one file.
- Don't run your tests with live tools under `habaki capture`. It records what happened and doesn't stop a real refund.

Next: [run this in CI](../ci/README.md).
