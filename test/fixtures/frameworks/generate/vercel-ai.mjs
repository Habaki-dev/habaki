// Vercel AI SDK 5, 6 and 7. Version 7 needs @ai-sdk/otel as well.
// `stream` as a third argument uses streamText instead of generateText.
// `subagent` adds parallel calls and a tool that runs a second agent.
import * as ai from "ai";
import { simulateReadableStream } from "ai";
import * as mocks from "ai/test";
import { z } from "zod";
import { startOtel } from "./otel.mjs";
import { createRefund, lookupOrder, nextMove, ORDERS, orderIdIn, policyPrompt, prompt, subagentMoves } from "./scenario.mjs";

const streaming = process.argv[3] === "stream";
const subagent = process.argv[3] === "subagent";
const provider = startOtel();
const Model = mocks.MockLanguageModelV4 ?? mocks.MockLanguageModelV3 ?? mocks.MockLanguageModelV2;
const v2 = Model === mocks.MockLanguageModelV2;
if (typeof ai.registerTelemetry === "function") {
  const { OpenTelemetry } = await import("@ai-sdk/otel");
  ai.registerTelemetry(new OpenTelemetry());
}

const usage = v2
  ? { inputTokens: 100, outputTokens: 20, totalTokens: 120 }
  : { inputTokens: { total: 100, noCache: 100 }, outputTokens: { total: 20, text: 20 } };
const finish = (reason) => (v2 ? reason : { unified: reason, raw: undefined });

function respond({ prompt: messages }) {
  const user = messages.find((m) => m.role === "user").content[0].text;
  const results = messages.filter((m) => m.role === "tool").flatMap((m) => m.content).length;
  const moves = subagent ? subagentMoves(user, results) : [nextMove(orderIdIn(user), results)].filter((move) => move.tool);
  const calls = moves.map(({ tool, args }, i) => ({
    type: "tool-call", toolCallId: `call_${user.replaceAll(" ", "_")}_${results + i}`, toolName: tool, input: JSON.stringify(args),
  }));
  return calls.length
    ? { content: calls, finishReason: finish("tool-calls"), usage, warnings: [] }
    : { content: [{ type: "text", text: "Refund complete." }], finishReason: finish("stop"), usage, warnings: [] };
}

const model = new Model({
  modelId: "scripted-model",
  doGenerate: async (options) => respond(options),
  doStream: async (options) => {
    const { content, finishReason } = respond(options);
    const chunks = [{ type: "stream-start", warnings: [] }];
    for (const part of content) {
      if (part.type === "text") chunks.push({ type: "text-start", id: "1" }, { type: "text-delta", id: "1", delta: part.text }, { type: "text-end", id: "1" });
      else chunks.push(part);
    }
    chunks.push({ type: "finish", finishReason, usage });
    return { stream: simulateReadableStream({ chunks }) };
  },
});

const tools = {
  orders_lookup: ai.tool({
    description: "Look up an order",
    inputSchema: z.object({ order_id: z.string() }),
    execute: async ({ order_id }) => lookupOrder(order_id),
  }),
  refunds_create: ai.tool({
    description: "Refund a charge",
    inputSchema: z.object({ charge_id: z.string() }),
    execute: async ({ charge_id }) => createRefund(charge_id),
  }),
};

const settings = (functionId) => ({
  model,
  stopWhen: (ai.stepCountIs ?? ai.isStepCount)(6),
  experimental_telemetry: { isEnabled: true, functionId },
});
const byOrder = z.object({ order_id: z.string() });
const policyTools = {
  policy_search: ai.tool({ description: "Search the refund policy", inputSchema: byOrder, execute: async () => ({ policy: { allowed: true } }) }),
};
if (subagent) {
  tools.customers_lookup = ai.tool({ description: "Look up a customer", inputSchema: byOrder, execute: async () => ({ customer: { tier: "gold" } }) });
  tools.ask_policy_agent = ai.tool({
    description: "Ask the policy agent",
    inputSchema: byOrder,
    execute: async ({ order_id }) => ({ answer: (await ai.generateText({ ...settings("policy-agent"), tools: policyTools, prompt: policyPrompt(order_id) })).text }),
  });
}

for (const orderId of Object.keys(ORDERS)) {
  const options = { ...settings("refund-agent"), tools, prompt: prompt(orderId) };
  if (streaming) await ai.streamText(options).consumeStream();
  else await ai.generateText(options);
}
await provider.shutdown();
