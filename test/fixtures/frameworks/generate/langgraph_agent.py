"""LangGraph with a scripted chat model, in the shapes people really build.

Usage: langgraph_agent.py good|candidate [prebuilt|nodes|create_agent] [openinference|openllmetry|langsmith]
  prebuilt      StateGraph with a model node and langgraph.prebuilt.ToolNode
  nodes         StateGraph whose own nodes call tool.invoke() with no model
  create_agent  langchain.agents.create_agent
The `langsmith` instrumentation is LangSmith's own OpenTelemetry export (LANGSMITH_OTEL_ENABLED).
`none` adds no instrumentation. langsmith_export.py uses it.
"""
import json
import os
import sys

from scenario import MODE, ORDERS, create_refund, lookup_order, next_move, order_id_in, one_case, otlp_provider, prompt

shape = next((a for a in sys.argv[1:] if a in ("prebuilt", "nodes", "create_agent")), "prebuilt")
via = next((a for a in sys.argv[1:] if a in ("openinference", "openllmetry", "langsmith", "none")), "openinference")

if via == "langsmith":
    os.environ.update(LANGSMITH_TRACING="true", LANGSMITH_OTEL_ENABLED="true", LANGSMITH_OTEL_ONLY="true", LANGSMITH_API_KEY="synthetic-not-a-key")

provider = otlp_provider()
if via == "openinference":
    from openinference.instrumentation.langchain import LangChainInstrumentor
    LangChainInstrumentor().instrument(tracer_provider=provider)
elif via == "openllmetry":
    from opentelemetry.instrumentation.langchain import LangchainInstrumentor
    LangchainInstrumentor().instrument(tracer_provider=provider)
elif via == "langsmith":
    from opentelemetry import trace
    trace.set_tracer_provider(provider)

from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langchain_core.tools import tool
from langgraph.graph import END, START, MessagesState, StateGraph
from langgraph.prebuilt import ToolNode, tools_condition


@tool
def orders_lookup(order_id: str) -> dict:
    """Look up an order."""
    return lookup_order(order_id)


@tool
def refunds_create(charge_id: str) -> dict:
    """Refund a charge."""
    return create_refund(charge_id)


class ScriptedModel(BaseChatModel):
    model_name: str = "scripted-model"

    @property
    def _llm_type(self) -> str:
        return "scripted"

    def bind_tools(self, tools, **kwargs):
        return self

    def _generate(self, messages, stop=None, run_manager=None, **kwargs):
        order_id = order_id_in(next(m.content for m in messages if isinstance(m, HumanMessage)))
        results = sum(isinstance(m, ToolMessage) for m in messages)
        move = next_move(order_id, results)
        usage = {"input_tokens": 100, "output_tokens": 20, "total_tokens": 120}
        message = (
            AIMessage(content="", tool_calls=[{"id": f"call_{order_id}_{results}", "name": move[0], "args": move[1]}], usage_metadata=usage)
            if move else AIMessage(content="Refund complete.", usage_metadata=usage)
        )
        return ChatResult(generations=[ChatGeneration(message=message)])


tools = [orders_lookup, refunds_create]
if shape == "create_agent":
    from langchain.agents import create_agent
    graph = create_agent(ScriptedModel(), tools)
elif shape == "prebuilt":
    builder = StateGraph(MessagesState)
    builder.add_node("agent", lambda state: {"messages": [ScriptedModel().invoke(state["messages"])]})
    builder.add_node("tools", ToolNode(tools))
    builder.add_edge(START, "agent")
    builder.add_conditional_edges("agent", tools_condition)
    builder.add_edge("tools", "agent")
    graph = builder.compile()
else:
    by_name = {t.name: t for t in tools}

    def act(state):
        order_id = order_id_in(state["messages"][0].content)
        done = len(state["messages"]) - 1
        name, args = next_move(order_id, done)
        return {"messages": [AIMessage(content=json.dumps(by_name[name].invoke(args)))]}

    builder = StateGraph(MessagesState)
    builder.add_node("act", act)
    more = lambda state: "act" if next_move(order_id_in(state["messages"][0].content), len(state["messages"]) - 1) else END
    builder.add_edge(START, "act")
    builder.add_conditional_edges("act", more, {"act": "act", END: END})
    graph = builder.compile()

for order_id in ORDERS:
    with one_case():
        graph.invoke({"messages": [HumanMessage(prompt(order_id))]})

if via == "langsmith":
    from langsmith import Client
    from langchain_core.tracers.langchain import wait_for_all_tracers
    wait_for_all_tracers()
provider.force_flush()
provider.shutdown()
