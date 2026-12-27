// OpenAI Agents SDK for JavaScript with OpenInference and a scripted model.
import * as agents from "@openai/agents";
import { OpenAIAgentsInstrumentation } from "@arizeai/openinference-instrumentation-openai-agents";
import { z } from "zod";
import { startOtel } from "./otel.mjs";
import { createRefund, lookupOrder, nextMove, ORDERS, orderIdIn, prompt } from "./scenario.mjs";

const provider = startOtel();
new OpenAIAgentsInstrumentation({ tracerProvider: provider }).manuallyInstrument(agents);
agents.setTracingDisabled(false);

const model = {
  async getResponse({ input }) {
    const items = typeof input === "string" ? [{ role: "user", content: input }] : input;
    return agents.withGenerationSpan(async (span) => {
      const orderId = orderIdIn(JSON.stringify(items[0]));
      const results = items.filter((item) => item.type === "function_call_result").length;
      const move = nextMove(orderId, results);
      const callId = `call_${orderId}_${results}`;
      span.spanData.model = "scripted-model";
      span.spanData.input = items;
      span.spanData.output = [move.tool
        ? { role: "assistant", content: null, tool_calls: [{ id: callId, type: "function", function: { name: move.tool, arguments: JSON.stringify(move.args) } }] }
        : { role: "assistant", content: move.text }];
      span.spanData.usage = { input_tokens: 100, output_tokens: 20 };
      return {
        usage: new agents.Usage({ requests: 1, inputTokens: 100, outputTokens: 20, totalTokens: 120 }),
        output: [move.tool
          ? { type: "function_call", callId, name: move.tool, arguments: JSON.stringify(move.args), status: "completed" }
          : { type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: move.text }] }],
      };
    });
  },
};

const agent = new agents.Agent({
  name: "Refund agent",
  instructions: "Refund orders.",
  model,
  tools: [
    agents.tool({ name: "orders_lookup", description: "Look up an order", parameters: z.object({ order_id: z.string() }), execute: async ({ order_id }) => lookupOrder(order_id) }),
    agents.tool({ name: "refunds_create", description: "Refund a charge", parameters: z.object({ charge_id: z.string() }), execute: async ({ charge_id }) => createRefund(charge_id) }),
  ],
});
for (const orderId of Object.keys(ORDERS)) await agents.run(agent, prompt(orderId));
await agents.getGlobalTraceProvider().forceFlush();
await provider.shutdown();
