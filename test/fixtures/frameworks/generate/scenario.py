"""The same small refund agent for every Python framework. All data is synthetic.

A scripted model looks up an order, then refunds the charge ID that the lookup returned.
`good` runs five orders correctly. `candidate` breaks three of them on purpose:
A-1003 refunds twice, A-1004 skips the refund, A-1005 refunds another order's charge.
`error` is `good`, except that the refund tool raises for A-1002.
"""
import contextlib
import re
import sys

MODE = next((a for a in sys.argv[1:] if a in ("candidate", "error")), "good")

ORDERS = {
    "A-1001": "ch_synth_7f31",
    "A-1002": "ch_synth_2b90",
    "A-1003": "ch_synth_c4d8",
    "A-1004": "ch_synth_91ae",
    "A-1005": "ch_synth_e602",
}


def lookup_order(order_id: str) -> dict:
    return {"order": {"status": "paid", "charge_id": ORDERS[order_id]}}


def create_refund(charge_id: str) -> dict:
    if MODE == "error" and charge_id == ORDERS["A-1002"]:
        raise RuntimeError("Refund service unavailable")
    return {"refund": {"status": "succeeded"}}


def next_move(order_id: str, result_count: int):
    """What the scripted model does next: (tool, args), or None to finish."""
    if result_count == 0:
        return "orders_lookup", {"order_id": order_id}
    charge_id = ORDERS[order_id]
    if MODE == "candidate":
        if order_id == "A-1004":
            return None
        if order_id == "A-1005":
            charge_id = ORDERS["A-1001"]
        if order_id == "A-1003" and result_count == 2:
            return "refunds_create", {"charge_id": charge_id}
    return ("refunds_create", {"charge_id": charge_id}) if result_count == 1 else None


def subagent_moves(text: str, result_count: int) -> list:
    """The same agent with more going on. Its first turn makes two calls at once, and a tool runs a second agent."""
    order_id = order_id_in(text)
    if text.startswith("Policy"):
        return [("policy_search", {"order_id": order_id})] if result_count == 0 else []
    if result_count == 0:
        return [("orders_lookup", {"order_id": order_id}), ("customers_lookup", {"order_id": order_id})]
    if result_count == 2:
        return [("ask_policy_agent", {"order_id": order_id})]
    move = next_move(order_id, result_count - 2)
    return [move] if move else []


def order_id_in(text: str) -> str:
    return re.search(r"A-\d{4}", text).group(0)


def prompt(order_id: str) -> str:
    return f"Refund order {order_id}"


def policy_prompt(order_id: str) -> str:
    return f"Policy for order {order_id}"


def one_case():
    """An eval harness carries on when the refund tool fails and the framework lets the error out."""
    return contextlib.suppress(Exception) if MODE == "error" else contextlib.nullcontext()


def otlp_provider():
    """A tracer provider that exports to `habaki capture`. Call shutdown() before exiting."""
    from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export import BatchSpanProcessor

    provider = TracerProvider()
    provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter()))
    return provider
