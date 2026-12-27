"""A plain Python agent that uses OpenInference's own decorators, with no framework."""
from openinference.instrumentation import OITracer, TraceConfig

from scenario import ORDERS, create_refund, lookup_order, next_move, one_case, otlp_provider, prompt

provider = otlp_provider()
tracer = OITracer(provider.get_tracer("refund-agent"), config=TraceConfig())


@tracer.tool
def orders_lookup(order_id: str) -> dict:
    """Look up an order."""
    return lookup_order(order_id)


@tracer.tool
def refunds_create(charge_id: str) -> dict:
    """Refund a charge."""
    return create_refund(charge_id)


@tracer.agent
def refund_agent(order_id: str, request: str) -> str:
    results = 0
    while move := next_move(order_id, results):
        name, args = move
        {"orders_lookup": orders_lookup, "refunds_create": refunds_create}[name](**args)
        results += 1
    return "Refund complete."


for order_id in ORDERS:
    with one_case():
        refund_agent(order_id, prompt(order_id))
provider.shutdown()
