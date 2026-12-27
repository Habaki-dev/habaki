"""LangChain create_agent with parallel calls, a subagent behind a tool, and a structured final answer.

Usage: langchain_subagent.py good|candidate openinference|openllmetry|langsmith
"""
import os
import sys

from scenario import ORDERS, create_refund, lookup_order, one_case, otlp_provider, policy_prompt, prompt, subagent_moves

if "langsmith" in sys.argv:
    os.environ.update(LANGSMITH_TRACING="true", LANGSMITH_OTEL_ENABLED="true", LANGSMITH_OTEL_ONLY="true", LANGSMITH_API_KEY="synthetic-not-a-key")
provider = otlp_provider()
if "langsmith" in sys.argv:
    from opentelemetry import trace
    trace.set_tracer_provider(provider)
elif "openllmetry" in sys.argv:
    from opentelemetry.instrumentation.langchain import LangchainInstrumentor
    LangchainInstrumentor().instrument(tracer_provider=provider)
else:
    from openinference.instrumentation.langchain import LangChainInstrumentor
    LangChainInstrumentor().instrument(tracer_provider=provider)

from langchain.agents import create_agent
from langchain.agents.structured_output import ToolStrategy
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langchain_core.tools import tool
from pydantic import BaseModel


class Answer(BaseModel):
    summary: str


class ScriptedModel(BaseChatModel):
    model_name: str = "scripted-model"

    @property
    def _llm_type(self):
        return "scripted"

    def bind_tools(self, tools, **kwargs):
        return self

    def _generate(self, messages, stop=None, run_manager=None, **kwargs):
        text = next(m.content for m in messages if isinstance(m, HumanMessage))
        results = sum(isinstance(m, ToolMessage) for m in messages)
        moves = subagent_moves(text, results)
        if not moves and not text.startswith("Policy"):
            moves = [("Answer", {"summary": "Refund complete."})]
        calls = [{"id": f"call_{text.replace(' ', '_')}_{results + i}", "name": name, "args": args} for i, (name, args) in enumerate(moves)]
        return ChatResult(generations=[ChatGeneration(message=AIMessage(content="" if calls else "Allowed.", tool_calls=calls))])


@tool
def orders_lookup(order_id: str) -> dict:
    """Look up an order."""
    return lookup_order(order_id)


@tool
def customers_lookup(order_id: str) -> dict:
    """Look up the customer of an order."""
    return {"customer": {"tier": "gold"}}


@tool
def policy_search(order_id: str) -> dict:
    """Search the refund policy."""
    return {"policy": {"allowed": True}}


@tool
def refunds_create(charge_id: str) -> dict:
    """Refund a charge."""
    return create_refund(charge_id)


policy_agent = create_agent(ScriptedModel(), [policy_search], name="policy_agent")


@tool
def ask_policy_agent(order_id: str) -> str:
    """Ask the policy agent about an order."""
    return policy_agent.invoke({"messages": [HumanMessage(policy_prompt(order_id))]})["messages"][-1].content


agent = create_agent(ScriptedModel(), [orders_lookup, customers_lookup, ask_policy_agent, refunds_create], response_format=ToolStrategy(Answer))
for order_id in ORDERS:
    with one_case():
        agent.invoke({"messages": [HumanMessage(prompt(order_id))]})
if "langsmith" in sys.argv:
    from langchain_core.tracers.langchain import wait_for_all_tracers
    wait_for_all_tracers()
provider.force_flush()
provider.shutdown()
