"""A hand-written tool loop on the Anthropic SDK, with a fake HTTP transport.

Usage: anthropic_agent.py good|candidate [openinference|openllmetry] [toolspans]
The SDK does not run tools, so only the messages show them. `toolspans` also records each
tool in its own execute_tool span, which gives habaki real start and end times.
"""
import json
import sys

import httpx2 as httpx

from scenario import ORDERS, create_refund, lookup_order, next_move, order_id_in, otlp_provider, prompt

provider = otlp_provider()
if "openllmetry" in sys.argv:
    from opentelemetry.instrumentation.anthropic import AnthropicInstrumentor
else:
    from openinference.instrumentation.anthropic import AnthropicInstrumentor
AnthropicInstrumentor().instrument(tracer_provider=provider)

import anthropic


def scripted(request: httpx.Request) -> httpx.Response:
    body = json.loads(request.content)
    order_id = order_id_in(json.dumps(body["messages"][0]))
    results = sum(b.get("type") == "tool_result" for m in body["messages"] if isinstance(m["content"], list) for b in m["content"])
    move = next_move(order_id, results)
    content = {"type": "tool_use", "id": f"toolu_{order_id}_{results}", "name": move[0], "input": move[1]} if move else {"type": "text", "text": "Refund complete."}
    return httpx.Response(200, json={
        "id": f"msg_{results}", "type": "message", "role": "assistant", "model": "scripted-model", "content": [content],
        "stop_reason": "tool_use" if move else "end_turn", "stop_sequence": None, "usage": {"input_tokens": 100, "output_tokens": 20},
    })


client = anthropic.Anthropic(api_key="synthetic-not-a-key", http_client=httpx.Client(transport=httpx.MockTransport(scripted)))
run = {"orders_lookup": lambda a: lookup_order(a["order_id"]), "refunds_create": lambda a: create_refund(a["charge_id"])}
schema = lambda name, field: {"name": name, "input_schema": {"type": "object", "properties": {field: {"type": "string"}}, "required": [field]}}
tools = [schema("orders_lookup", "order_id"), schema("refunds_create", "charge_id")]
tracer = provider.get_tracer("refund-agent")


def call_tool(name, args):
    if "toolspans" not in sys.argv:
        return run[name](args)
    with tracer.start_as_current_span(f"execute_tool {name}") as span:
        span.set_attributes({"gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": name, "gen_ai.tool.call.arguments": json.dumps(args)})
        result = run[name](args)
        span.set_attribute("gen_ai.tool.call.result", json.dumps(result))
        return result


def tool_result(call):
    try:
        return {"type": "tool_result", "tool_use_id": call.id, "content": json.dumps(call_tool(call.name, call.input))}
    except RuntimeError as error:
        return {"type": "tool_result", "tool_use_id": call.id, "content": str(error), "is_error": True}


for order_id in ORDERS:
    with tracer.start_as_current_span("refund case", attributes={"input.value": prompt(order_id)}):
        messages = [{"role": "user", "content": prompt(order_id)}]
        while True:
            reply = client.messages.create(model="scripted-model", max_tokens=256, tools=tools, messages=messages)
            messages.append({"role": "assistant", "content": [b.model_dump(include={"type", "id", "name", "input", "text"}, exclude_none=True) for b in reply.content]})
            calls = [b for b in reply.content if b.type == "tool_use"]
            if not calls:
                break
            messages.append({"role": "user", "content": [tool_result(call) for call in calls]})
provider.shutdown()
