---
title: LangGraph and LangChain
nav: LangGraph
description: Capture a LangGraph or LangChain agent's tool calls with OpenInference, and catch a skipped action.
order: 8
---

# LangGraph and LangChain

LangGraph doesn't send OpenTelemetry traces by itself. Add an instrumentation package that records its tool calls, and Habaki captures them. This guide uses OpenInference. OpenLLMetry and LangSmith's own OpenTelemetry export work too. The versions that were tried are in [Supported frameworks](../support-matrix.md).

You need Python 3, and Habaki installed as in the [quickstart](../quickstart.md). Start in that folder and make a new one inside it. If you opened a new terminal, run the `export` line from the quickstart again first.

```bash
mkdir langgraph-agent && cd langgraph-agent
```

<!-- not run: downloads packages -->
```bash
python3 -m venv .venv
source .venv/bin/activate
pip install langgraph openinference-instrumentation-langchain opentelemetry-sdk opentelemetry-exporter-otlp-proto-http
```

## A complete example

The agent looks up an order and refunds its charge. A scripted model stands in for a real one, so this runs offline. With `--broken` it says that order 1004 was refunded without calling the tool. We ran it with LangGraph 1.3.6 on Python 3.13.

```python title="evals.py"
import json, sys
from langchain_core.messages import AIMessage
from langchain_core.tools import tool
from langgraph.graph import START, MessagesState, StateGraph
from langgraph.prebuilt import ToolNode, tools_condition
from openinference.instrumentation.langchain import LangChainInstrumentor
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor

CHARGES = {"1001": "ch_a81", "1002": "ch_b47", "1003": "ch_c12", "1004": "ch_d95"}

@tool
def orders_lookup(order: str) -> dict:
    """Finds the charge for an order."""
    return {"charge_id": CHARGES[order]}

@tool
def refunds_create(charge_id: str) -> dict:
    """Refunds a charge."""
    return {"ok": True}

def scripted_model(state):
    order, *replies = [message.content for message in state["messages"] if message.type != "ai"]
    if not replies:
        call = {"name": "orders_lookup", "args": {"order": order}, "id": "call_1"}
    elif len(replies) == 1 and not ("--broken" in sys.argv and order == "1004"):
        call = {"name": "refunds_create", "args": json.loads(replies[0]), "id": "call_2"}
    else:
        return {"messages": [AIMessage("The order has been refunded.")]}
    return {"messages": [AIMessage("", tool_calls=[call])]}

graph = StateGraph(MessagesState)
graph.add_node("model", scripted_model)
graph.add_node("tools", ToolNode([orders_lookup, refunds_create]))
graph.add_edge(START, "model")
graph.add_conditional_edges("model", tools_condition)
graph.add_edge("tools", "model")
agent = graph.compile()

# The part that habaki needs starts here.
provider = TracerProvider()
provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter()))
LangChainInstrumentor().instrument(tracer_provider=provider)
tracer = provider.get_tracer("evals")

for number, order in enumerate(CHARGES, start=1):
    with tracer.start_as_current_span("case") as case:
        case.set_attribute("tag.tags", [f"case:t{number}"])
        agent.invoke({"messages": [("user", order)]})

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

## Use it with your agent

- **Keep your graph as it is.** You need only the part after the comment, in the code that runs your evals.
- **Use one instrumentation package at a time.** With two, each call is recorded twice.
- **Give each run its own outer span with a case tag**, as the loop above does. The tag tells Habaki which test case broke.
- **Mock the tools that change things.** Habaki records what happens. It doesn't stop a real refund.
- **If a node calls a tool itself**, without a model asking for it, OpenInference leaves out the name of a single argument. The saved rule then says `input` where your code says `charge_id`. It still works.

## Next

[Check a Python agent with pytest](../tutorials/python-pytest.md) puts the same thing in a test suite.
