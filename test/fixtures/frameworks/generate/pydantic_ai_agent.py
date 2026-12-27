"""PydanticAI with a scripted model. Usage: pydantic_ai_agent.py good|candidate [wrapped]

`wrapped` runs each case inside a plain span, as an eval harness or web server would.
"""
import sys

from scenario import ORDERS, create_refund, lookup_order, next_move, order_id_in, one_case, otlp_provider, prompt

provider = otlp_provider()

from pydantic_ai import Agent
from pydantic_ai.capabilities.instrumentation import Instrumentation
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
from pydantic_ai.models.function import FunctionModel
from pydantic_ai.models.instrumented import InstrumentationSettings


def scripted(messages, info):
    order_id = order_id_in(messages[0].parts[-1].content)
    results = sum(isinstance(p, ToolReturnPart) for m in messages for p in m.parts)
    move = next_move(order_id, results)
    return ModelResponse(parts=[ToolCallPart(*move) if move else TextPart("Refund complete.")])


agent = Agent(FunctionModel(scripted), capabilities=[Instrumentation(settings=InstrumentationSettings(tracer_provider=provider))])


@agent.tool_plain
def orders_lookup(order_id: str) -> dict:
    return lookup_order(order_id)


@agent.tool_plain
def refunds_create(charge_id: str) -> dict:
    return create_refund(charge_id)


tracer = provider.get_tracer("eval-harness")
for index, order_id in enumerate(ORDERS, 1):
    if "wrapped" in sys.argv:
        with one_case(), tracer.start_as_current_span("eval case", attributes={"input.value": prompt(order_id), "tag.tags": [f"case:t{index}"]}):
            agent.run_sync(prompt(order_id))
    else:
        with one_case():
            agent.run_sync(prompt(order_id))
provider.shutdown()
