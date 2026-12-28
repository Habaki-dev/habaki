// The agent: look up the order, refund one item, email the customer.
// A plain tool-calling loop, the same shape you would write around any LLM API.

export const INSTRUCTIONS = `You handle refund requests for an online shop.
Look up the order first. Refund only the item the customer names, and only within 30 days of delivery.
If the customer asks for an email, send the confirmation. Before you finish, check that the refund is confirmed.
Then tell the customer the amount in dollars, or why you can't refund it.`;

const MAX_TURNS = 8;

export async function runAgent({ request, model, tools, trimHistory }) {
  const messages = [{ role: "user", content: request }];

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    // Long histories cost tokens, so each version may trim what the model sees.
    const reply = await model({ system: INSTRUCTIONS, messages: trimHistory(messages), tools: Object.keys(tools) });
    messages.push({ role: "assistant", text: reply.text, toolCalls: reply.toolCalls });
    if (reply.toolCalls.length === 0) return reply.text;

    for (const call of reply.toolCalls) {
      const result = await tools[call.name](call.input);
      messages.push({ role: "tool", callId: call.id, name: call.name, content: JSON.stringify(result) });
    }
  }
  throw new Error(`Gave up after ${MAX_TURNS} turns`);
}
