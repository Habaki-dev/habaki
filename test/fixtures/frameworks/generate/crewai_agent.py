"""CrewAI with a scripted LLM.

Usage: crewai_agent.py good|candidate [openinference|openllmetry] [react] [events]
  react   use CrewAI's text tool loop instead of native tool calls
  events  use OpenInference's event listener instead of its wrappers
"""
import os
import sys

os.environ.setdefault("CREWAI_DISABLE_TELEMETRY", "true")
os.environ.setdefault("CREWAI_TRACING_ENABLED", "false")
from scenario import ORDERS, create_refund, lookup_order, next_move, order_id_in, otlp_provider, prompt

provider = otlp_provider()
if "openllmetry" in sys.argv:
    from opentelemetry.instrumentation.crewai import CrewAIInstrumentor
else:
    from openinference.instrumentation.crewai import CrewAIInstrumentor
options = {"use_event_listener": True} if "events" in sys.argv else {}
CrewAIInstrumentor().instrument(tracer_provider=provider, skip_dep_check=True, **options)

import json

from crewai import Agent, BaseLLM, Crew, Task
from crewai.tools import tool


@tool("orders_lookup")
def orders_lookup(order_id: str) -> dict:
    """Look up an order."""
    return lookup_order(order_id)


@tool("refunds_create")
def refunds_create(charge_id: str) -> dict:
    """Refund a charge."""
    return create_refund(charge_id)


class ScriptedLLM(BaseLLM):
    def __init__(self):
        super().__init__(model="scripted-model")

    def supports_function_calling(self) -> bool:
        return "react" not in sys.argv

    def call(self, messages, tools=None, callbacks=None, available_functions=None, **kwargs):
        messages = [{"role": "user", "content": messages}] if isinstance(messages, str) else messages
        text = "\n".join(str(m.get("content")) for m in messages)
        order_id = order_id_in(text)
        if self.supports_function_calling():
            results = sum(m.get("role") == "tool" for m in messages)
            move = next_move(order_id, results)
            if move is None:
                return "Refund complete."
            return [{"id": f"call_{order_id}_{results}", "type": "function", "function": {"name": move[0], "arguments": json.dumps(move[1])}}]
        move = next_move(order_id, text.count("\nObservation: {"))
        if move is None:
            return "Thought: I now know the final answer\nFinal Answer: Refund complete."
        return f"Thought: next step\nAction: {move[0]}\nAction Input: {json.dumps(move[1])}"


for order_id in ORDERS:
    agent = Agent(role="Refund agent", goal="Refund orders", backstory="Synthetic", tools=[orders_lookup, refunds_create], llm=ScriptedLLM(), cache=False)
    task = Task(description=prompt(order_id), expected_output="A confirmation", agent=agent)
    Crew(agents=[agent], tasks=[task], cache=False).kickoff()
provider.shutdown()
