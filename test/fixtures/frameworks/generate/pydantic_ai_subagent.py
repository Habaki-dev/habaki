"""PydanticAI with parallel calls, a subagent behind a tool, and a structured final answer.

Usage: pydantic_ai_subagent.py good|candidate
"""
from scenario import ORDERS, create_refund, lookup_order, one_case, otlp_provider, policy_prompt, prompt, subagent_moves

provider = otlp_provider()

from pydantic import BaseModel
from pydantic_ai import Agent
from pydantic_ai.capabilities.instrumentation import Instrumentation
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
from pydantic_ai.models.function import FunctionModel
from pydantic_ai.models.instrumented import InstrumentationSettings


class Answer(BaseModel):
    summary: str


def scripted(messages, info):
    text = messages[0].parts[-1].content
    results = sum(isinstance(p, ToolReturnPart) for m in messages for p in m.parts)
    moves = [ToolCallPart(*move) for move in subagent_moves(text, results)]
    if not moves:
        moves = [ToolCallPart(info.output_tools[0].name, {"summary": "Refund complete."}) if info.output_tools else TextPart("Allowed.")]
    return ModelResponse(parts=moves)


instrumentation = Instrumentation(settings=InstrumentationSettings(tracer_provider=provider))
agent = Agent(FunctionModel(scripted), name="refund_agent", output_type=Answer, capabilities=[instrumentation])
policy_agent = Agent(FunctionModel(scripted), name="policy_agent", capabilities=[instrumentation])


@agent.tool_plain
def orders_lookup(order_id: str) -> dict:
    return lookup_order(order_id)


@agent.tool_plain
def customers_lookup(order_id: str) -> dict:
    return {"customer": {"tier": "gold"}}


@agent.tool_plain
async def ask_policy_agent(order_id: str) -> str:
    return (await policy_agent.run(policy_prompt(order_id))).output


@agent.tool_plain
def refunds_create(charge_id: str) -> dict:
    return create_refund(charge_id)


@policy_agent.tool_plain
def policy_search(order_id: str) -> dict:
    return {"policy": {"allowed": True}}


for order_id in ORDERS:
    with one_case():
        agent.run_sync(prompt(order_id))
provider.shutdown()
