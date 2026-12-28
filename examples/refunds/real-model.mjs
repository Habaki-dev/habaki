// A real model in place of the scripted one, through any server with an OpenAI-style API: a provider, or a model on
// your own machine. Set MODEL_BASE_URL, MODEL_NAME and, if the server needs one, MODEL_API_KEY.

const schema = (properties) => ({ type: "object", properties, required: Object.keys(properties) });
const TOOLS = {
  orders_lookup: {
    description: "Look up an order: its charge, its items with their prices in cents, and how long ago it was delivered",
    parameters: schema({ order_ref: { type: "string", description: "Such as A-1000" } }),
  },
  refunds_create: {
    description: "Refund part or all of a charge",
    parameters: schema({ charge_id: { type: "string" }, amount_cents: { type: "integer" } }),
  },
  email_send: {
    description: "Email the customer of an order",
    parameters: schema({ order_ref: { type: "string" }, template: { type: "string", enum: ["refund_confirmed"] } }),
  },
};

export async function realModel({ system, messages, tools }) {
  const response = await fetch(`${process.env.MODEL_BASE_URL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${process.env.MODEL_API_KEY ?? "none"}` },
    body: JSON.stringify({
      model: process.env.MODEL_NAME ?? "local-model",
      messages: [{ role: "system", content: system }, ...messages.map(toWire)],
      tools: tools.map((name) => ({ type: "function", function: { name, ...TOOLS[name] } })),
    }),
  });
  if (!response.ok) throw new Error(`The model server answered with HTTP ${response.status}`);
  const { message } = (await response.json()).choices[0];
  const toolCalls = (message.tool_calls ?? []).map((call) => ({ id: call.id, name: call.function.name, input: JSON.parse(call.function.arguments) }));
  return { text: message.content ?? "", toolCalls };
}

function toWire(message) {
  if (message.role === "tool") return { role: "tool", tool_call_id: message.callId, content: message.content };
  if (message.role !== "assistant" || message.toolCalls.length === 0) return { role: message.role, content: message.content ?? message.text };
  const tool_calls = message.toolCalls.map(({ id, name, input }) => ({ id, type: "function", function: { name, arguments: JSON.stringify(input) } }));
  return { role: "assistant", content: message.text, tool_calls };
}
