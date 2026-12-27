"""OpenAI Agents SDK with a scripted model. Usage: openai_agents_agent.py good|candidate [openinference|openllmetry] [handoff|subagent]

`handoff` starts with a triage agent that hands the conversation to the refund agent.
`subagent` adds parallel calls and a second agent that runs as a tool.
"""
import json
import sys

from scenario import ORDERS, create_refund, lookup_order, next_move, order_id_in, otlp_provider, policy_prompt, prompt, subagent_moves

provider = otlp_provider()
if "openllmetry" in sys.argv:
    from opentelemetry.instrumentation.openai_agents import OpenAIAgentsInstrumentor
else:
    from openinference.instrumentation.openai_agents import OpenAIAgentsInstrumentor
import agents
agents.set_trace_processors([])
OpenAIAgentsInstrumentor().instrument(tracer_provider=provider)

from agents import Agent, Model, ModelResponse, Runner, Usage, function_tool, generation_span
from openai.types.responses import ResponseFunctionToolCall, ResponseOutputMessage, ResponseOutputText


@function_tool
def orders_lookup(order_id: str) -> dict:
    """Look up an order."""
    return lookup_order(order_id)


@function_tool
def refunds_create(charge_id: str) -> dict:
    """Refund a charge."""
    return create_refund(charge_id)


@function_tool
def customers_lookup(order_id: str) -> dict:
    """Look up the customer of an order."""
    return {"customer": {"tier": "gold"}}


@function_tool
def policy_search(order_id: str) -> dict:
    """Search the refund policy."""
    return {"policy": {"allowed": True}}


def scripted_moves(items, handoffs, results):
    text = items[0]["content"]
    if "subagent" in sys.argv:
        moves = subagent_moves(text, results)
        return [(name, {"input": policy_prompt(order_id_in(text))} if name == "ask_policy_agent" else args) for name, args in moves]
    if handoffs:
        return [(handoffs[0].tool_name, {})]
    move = next_move(order_id_in(json.dumps(items)), results - (1 if "handoff" in sys.argv else 0))
    return [move] if move else []


class ScriptedModel(Model):
    async def get_response(self, system_instructions, input, model_settings, tools, output_schema, handoffs, tracing, **kwargs):
        items = [{"role": "user", "content": input}] if isinstance(input, str) else list(input)
        results = sum(i.get("type") == "function_call_output" for i in items)
        with generation_span(model="scripted-model", input=items, disabled=tracing.is_disabled()) as span:
            call_id = f"call_{order_id_in(json.dumps(items))}_{'policy_' if 'Policy' in json.dumps(items[0]) else ''}"
            calls = [
                ResponseFunctionToolCall(call_id=f"{call_id}{results + i}", name=name, arguments=json.dumps(args), type="function_call")
                for i, (name, args) in enumerate(scripted_moves(items, handoffs, results))
            ]
            if calls:
                output = [{"role": "assistant", "content": None, "tool_calls": [{"id": c.call_id, "type": "function", "function": {"name": c.name, "arguments": c.arguments}} for c in calls]}]
            else:
                text = ResponseOutputText(text="Refund complete.", type="output_text", annotations=[])
                message = ResponseOutputMessage(id="msg", role="assistant", status="completed", type="message", content=[text])
                output = [{"role": "assistant", "content": "Refund complete."}]
            span.span_data.output = output
            span.span_data.usage = {"input_tokens": 100, "output_tokens": 20}
        return ModelResponse(output=calls or [message], usage=Usage(requests=1, input_tokens=100, output_tokens=20, total_tokens=120), response_id=None)

    def stream_response(self, *args, **kwargs):
        raise NotImplementedError


tools = [orders_lookup, refunds_create]
if "subagent" in sys.argv:
    policy_agent = Agent(name="Policy agent", instructions="Answer policy questions.", tools=[policy_search], model=ScriptedModel())
    tools += [customers_lookup, policy_agent.as_tool(tool_name="ask_policy_agent", tool_description="Ask the policy agent.")]
refund_agent = Agent(name="Refund agent", instructions="Refund orders.", tools=tools, model=ScriptedModel())
start = Agent(name="Triage agent", instructions="Hand off.", handoffs=[refund_agent], model=ScriptedModel()) if "handoff" in sys.argv else refund_agent
for order_id in ORDERS:
    Runner.run_sync(start, prompt(order_id))
provider.shutdown()
