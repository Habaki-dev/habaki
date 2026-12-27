// The agent: look up a support ticket, then route it to the right queue.
// A plain tool-calling loop, the same shape you would write around any LLM API.

export const INSTRUCTIONS = `You route support tickets. Look up the ticket first.
Queues: billing (charges, invoices), access (login, passwords), shipping (parcels).
Leave spam alone. Finish by saying which queue you chose.`;

const MAX_TURNS = 6;

export async function runAgent({ message, model, desk, openSession }) {
  const session = await openSession(desk);

  // Models sometimes mistype long IDs, so the model never handles the ticket ID.
  // The session remembers it from the lookup and adds it to the write.
  const tools = {
    tickets_lookup: async ({ reference }) => {
      const result = await desk.tickets_lookup({ reference }, session.token);
      session.ticketId = result.ticket.id;
      return result;
    },
    tickets_route: ({ queue }) => desk.tickets_route({ ticket_id: session.ticketId, queue }, session.token),
  };

  const messages = [{ role: "user", content: message }];
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const reply = await model({ system: INSTRUCTIONS, messages, tools: Object.keys(tools) });
    messages.push({ role: "assistant", text: reply.text, toolCalls: reply.toolCalls });
    if (reply.toolCalls.length === 0) return reply.text;

    for (const call of reply.toolCalls) {
      const result = await tools[call.name](call.input);
      messages.push({ role: "tool", callId: call.id, name: call.name, content: JSON.stringify(result) });
    }
  }
  throw new Error(`Gave up after ${MAX_TURNS} turns`);
}
