"""LlamaIndex FunctionAgent with a scripted LLM. Usage: llamaindex_agent.py good|candidate [openinference|openllmetry]"""
import asyncio
import sys
from typing import Any

from scenario import ORDERS, create_refund, lookup_order, next_move, order_id_in, otlp_provider, prompt

provider = otlp_provider()
if "openllmetry" in sys.argv:
    from opentelemetry.instrumentation.llamaindex import LlamaIndexInstrumentor
else:
    from openinference.instrumentation.llama_index import LlamaIndexInstrumentor
LlamaIndexInstrumentor().instrument(tracer_provider=provider)

from llama_index.core.agent.workflow import FunctionAgent
from llama_index.core.base.llms.types import ChatMessage, ChatResponse, CompletionResponse, LLMMetadata
from llama_index.core.llms.function_calling import FunctionCallingLLM
from llama_index.core.llms.llm import ToolSelection


def orders_lookup(order_id: str) -> dict:
    """Look up an order."""
    return lookup_order(order_id)


def refunds_create(charge_id: str) -> dict:
    """Refund a charge."""
    return create_refund(charge_id)


class ScriptedLLM(FunctionCallingLLM):
    @property
    def metadata(self) -> LLMMetadata:
        return LLMMetadata(model_name="scripted-model", is_function_calling_model=True)

    def _answer(self, messages) -> ChatResponse:
        order_id = order_id_in(next(str(m.content) for m in messages if m.role == "user"))
        results = sum(m.role == "tool" for m in messages)
        move = next_move(order_id, results)
        calls = [{"id": f"call_{order_id}_{results}", "name": move[0], "args": move[1]}] if move else []
        message = ChatMessage(role="assistant", content="" if move else "Refund complete.", additional_kwargs={"tool_calls": calls} if calls else {})
        return ChatResponse(message=message, raw={"usage": {"prompt_tokens": 100, "completion_tokens": 20, "total_tokens": 120}})

    def chat(self, messages, **kwargs: Any): return self._answer(messages)
    async def achat(self, messages, **kwargs: Any): return self._answer(messages)
    async def astream_chat(self, messages, **kwargs: Any):
        async def stream():
            yield self._answer(messages)
        return stream()
    def stream_chat(self, messages, **kwargs: Any): yield self._answer(messages)
    def complete(self, prompt, **kwargs: Any): return CompletionResponse(text="")
    async def acomplete(self, prompt, **kwargs: Any): return CompletionResponse(text="")
    def stream_complete(self, prompt, **kwargs: Any): yield CompletionResponse(text="")
    async def astream_complete(self, prompt, **kwargs: Any): raise NotImplementedError

    def _prepare_chat_with_tools(self, tools, user_msg=None, chat_history=None, **kwargs: Any):
        return {"messages": [*(chat_history or []), *([user_msg] if user_msg else [])]}

    def get_tool_calls_from_response(self, response, error_on_no_tool_call=True, **kwargs: Any):
        return [ToolSelection(tool_id=c["id"], tool_name=c["name"], tool_kwargs=c["args"]) for c in response.message.additional_kwargs.get("tool_calls", [])]


async def main():
    for order_id in ORDERS:
        agent = FunctionAgent(tools=[orders_lookup, refunds_create], llm=ScriptedLLM(), system_prompt="Refund orders.")
        await agent.run(prompt(order_id))


asyncio.run(main())
provider.shutdown()
