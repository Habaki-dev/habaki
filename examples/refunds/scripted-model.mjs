// A stand-in for the LLM, so the example needs no API key and always runs the same way.
// It sees what a real model would see (the messages it is sent) and picks the next step from
// that alone. It doesn't know which version of the agent is running.

let nextCallId = 1;

export async function scriptedModel({ messages }) {
  const request = messages[0].content;
  const calls = messages.flatMap((m) => m.toolCalls ?? []);
  const lastCall = (name) => calls.findLast((call) => call.name === name);
  const resultOf = (call) => parse(messages.find((m) => m.callId === call?.id)?.content);

  const lookup = lastCall("orders_lookup");
  if (!lookup) return callTool("orders_lookup", { order_ref: request.match(/A-\d+/)[0] });

  const refund = lastCall("refunds_create");
  if (!refund) {
    const { order } = resultOf(lookup);
    if (order.days_since_delivery > 30) {
      return say(`I can't refund order ${order.order_ref}: it was delivered more than 30 days ago.`);
    }
    const item = order.items.find(({ name }) => request.includes(name));
    return callTool("refunds_create", { charge_id: order.charge_id, amount_cents: item.price_cents });
  }

  if (request.includes("email me") && !lastCall("email_send")) {
    return callTool("email_send", { order_ref: lookup.input.order_ref, template: "refund_confirmed" });
  }

  // The instructions say to check the refund before finishing. With no receipt in view, a model
  // can reasonably decide that the refund never went through and send it again.
  if (resultOf(refund)?.refund.status !== "succeeded") return callTool("refunds_create", refund.input);

  return say(`Refunded $${(refund.input.amount_cents / 100).toFixed(2)} on order ${lookup.input.order_ref}. It is confirmed.`);
}

const say = (text) => ({ text, toolCalls: [] });
const callTool = (name, input) => ({ text: "", toolCalls: [{ id: `call_${nextCallId++}`, name, input }] });

function parse(content) {
  try {
    return JSON.parse(content);
  } catch {
    return undefined; // Missing, or cleared from the history.
  }
}
