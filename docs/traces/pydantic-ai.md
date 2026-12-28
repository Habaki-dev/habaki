---
title: PydanticAI
description: Capture a PydanticAI agent's tool calls with its built-in OpenTelemetry support, and catch a skipped action.
order: 4
---

# PydanticAI

> **This page is about the next version, which isn't on npm yet.** Do you have 1.0.0-rc.2? Read [this page for your version](https://github.com/habaki-dev/habaki/blob/v1.0.0-rc.2/docs/traces/pydantic-ai.md).

PydanticAI records its own tool calls through OpenTelemetry, with full inputs and outputs. You turn that on, and Habaki captures it. Tested with version 2.83.0 on Python 3.13.

You need Python 3, and Habaki installed as in the [quickstart](../quickstart.md). Start in that folder and make a new one inside it. If you opened a new terminal, run the `export` line from the quickstart again first.

```bash
mkdir pydantic-agent && cd pydantic-agent
```

<!-- not run: downloads packages -->
```bash
python3 -m venv .venv
source .venv/bin/activate
pip install pydantic-ai-slim opentelemetry-sdk opentelemetry-exporter-otlp-proto-http
```

## A complete example

The agent looks up an order and refunds its charge. A scripted model stands in for a real one, so this runs offline and gives the same result each time. With `--broken`, the model says that order 1004 was refunded without calling the tool.

```python title="evals.py"
import sys
from opentelemetry import trace
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from pydantic_ai import Agent
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
from pydantic_ai.models.function import FunctionModel

CHARGES = {"1001": "ch_a81", "1002": "ch_b47", "1003": "ch_c12", "1004": "ch_d95"}

def scripted_model(messages, info):
    order = messages[0].parts[-1].content.split()[-1]
    replies = [part.content for message in messages for part in message.parts if isinstance(part, ToolReturnPart)]
    if not replies:
        return ModelResponse(parts=[ToolCallPart("orders_lookup", {"order": order})])
    if len(replies) == 1 and not ("--broken" in sys.argv and order == "1004"):
        return ModelResponse(parts=[ToolCallPart("refunds_create", {"charge_id": replies[0]["charge_id"]})])
    return ModelResponse(parts=[TextPart(f"Order {order} has been refunded.")])

agent = Agent(FunctionModel(scripted_model), name="refund-agent")

@agent.tool_plain
def orders_lookup(order: str) -> dict:
    return {"charge_id": CHARGES[order]}

@agent.tool_plain
def refunds_create(charge_id: str) -> dict:
    return {"ok": True}

# The part that habaki needs starts here.
provider = TracerProvider()
provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter()))
trace.set_tracer_provider(provider)
Agent.instrument_all()
tracer = provider.get_tracer("evals")

for number, order in enumerate(CHARGES, start=1):
    with tracer.start_as_current_span("case") as case:
        case.set_attribute("tag.tags", [f"case:t{number}"])
        print(agent.run_sync(f"Refund order {order}").output)

provider.shutdown()  # Sends what is still waiting.
```

<!-- needs python -->
```bash
habaki capture --out good.jsonl --require-traces -- python evals.py
habaki protect --check-lookup --file good.jsonl --out review --approve
habaki capture --out new.jsonl --force --require-traces -- python evals.py --broken
```

The broken run still prints "Order 1004 has been refunded." Habaki sees that it wasn't:

<!-- needs python; exit 1 -->
```bash
habaki check --contract review/contract.json --file new.jsonl --offline --no-config
```

<!-- output -->
```text
  ✗ case:t4  Stopped before refunds_create
      orders_lookup ✓ → refunds_create never called
```

## Use it with your agent

- **Keep your agent as it is.** You need only the part after the comment, in the code that runs your evals.
- **Mock the tools that change things.** PydanticAI can replace tools and models in tests with `agent.override`.
- **Give each run its own outer span with a case tag**, as the loop above does. The tag tells Habaki which test case broke.
- **A rule covers the main agent's own tool calls.** If your main agent only hands work to another agent, which does the lookup and the action, `protect` refuses it. Record runs that start that agent directly.

## Next

[Check a Python agent with pytest](../tutorials/python-pytest.md) puts the same thing in a test suite.
