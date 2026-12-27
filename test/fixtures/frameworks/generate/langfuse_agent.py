"""Langfuse SDK spans, captured by `habaki capture` instead of a Langfuse server.

Usage: langfuse_agent.py good|candidate [observe|langgraph]
  observe    functions decorated with @observe(as_type=...)
  langgraph  a LangGraph agent with the Langfuse CallbackHandler
The Langfuse SDK is built on OpenTelemetry, so this only adds an exporter to its tracer provider.
"""
import os
import sys

os.environ.update(LANGFUSE_PUBLIC_KEY="pk-lf-synthetic", LANGFUSE_SECRET_KEY="sk-lf-synthetic", LANGFUSE_BASE_URL="http://127.0.0.1:9")
from scenario import ORDERS, create_refund, lookup_order, next_move, one_case, otlp_provider, prompt
from langfuse import Langfuse, observe
from opentelemetry.sdk.trace.export import SpanExporter, SpanExportResult

shape = "langgraph" if "langgraph" in sys.argv else "observe"
provider = otlp_provider()


class Discard(SpanExporter):
    """Stands in for the upload to Langfuse, which needs an account."""
    def export(self, spans): return SpanExportResult.SUCCESS
    def shutdown(self): pass


langfuse = Langfuse(tracer_provider=provider, span_exporter=Discard())

if shape == "observe":
    @observe(as_type="tool")
    def orders_lookup(order_id: str) -> dict:
        return lookup_order(order_id)

    @observe(as_type="tool")
    def refunds_create(charge_id: str) -> dict:
        return create_refund(charge_id)

    @observe(as_type="generation")
    def choose(order_id: str, results: int):
        langfuse.update_current_generation(model="scripted-model", usage_details={"input": 100, "output": 20})
        return next_move(order_id, results)

    @observe(as_type="agent")
    def refund_agent(order_id: str, request: str) -> str:
        results = 0
        while move := choose(order_id, results):
            name, args = move
            {"orders_lookup": orders_lookup, "refunds_create": refunds_create}[name](**args)
            results += 1
        return "Refund complete."

    for order_id in ORDERS:
        with one_case():
            refund_agent(order_id, prompt(order_id))
else:
    from langfuse.langchain import CallbackHandler
    sys.argv = [sys.argv[0], sys.argv[1], "prebuilt", "none"]
    import langgraph_agent as lg
    for order_id in ORDERS:
        with one_case():
            lg.graph.invoke({"messages": [lg.HumanMessage(prompt(order_id))]}, config={"callbacks": [CallbackHandler()]})
provider.force_flush()
provider.shutdown()
