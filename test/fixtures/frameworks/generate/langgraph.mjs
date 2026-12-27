// LangGraph.js with a scripted chat model and OpenInference.
import { AIMessage } from "@langchain/core/messages";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import * as CallbackManager from "@langchain/core/callbacks/manager";
import { tool } from "@langchain/core/tools";
import { MessagesAnnotation, StateGraph } from "@langchain/langgraph";
import { ToolNode, toolsCondition } from "@langchain/langgraph/prebuilt";
import { LangChainInstrumentation } from "@arizeai/openinference-instrumentation-langchain";
import { z } from "zod";
import { startOtel } from "./otel.mjs";
import { createRefund, lookupOrder, nextMove, ORDERS, orderIdIn, prompt } from "./scenario.mjs";

const provider = startOtel();
const instrumentation = new LangChainInstrumentation({ tracerProvider: provider });
instrumentation.manuallyInstrument(CallbackManager);

class ScriptedModel extends BaseChatModel {
  _llmType() { return "scripted"; }
  bindTools() { return this; }
  async _generate(messages) {
    const orderId = orderIdIn(messages.find((m) => m.getType() === "human").content);
    const results = messages.filter((m) => m.getType() === "tool").length;
    const move = nextMove(orderId, results);
    const message = new AIMessage(move.tool
      ? { content: "", tool_calls: [{ id: `call_${orderId}_${results}`, name: move.tool, args: move.args }] }
      : { content: move.text });
    return { generations: [{ text: move.text ?? "", message }] };
  }
}

// LangChain.js tools return text, so these return JSON as people usually write them.
const tools = [
  tool(async ({ order_id }) => JSON.stringify(lookupOrder(order_id)), { name: "orders_lookup", description: "Look up an order", schema: z.object({ order_id: z.string() }) }),
  tool(async ({ charge_id }) => JSON.stringify(createRefund(charge_id)), { name: "refunds_create", description: "Refund a charge", schema: z.object({ charge_id: z.string() }) }),
];
const model = new ScriptedModel({});
const graph = new StateGraph(MessagesAnnotation)
  .addNode("agent", async (state) => ({ messages: [await model.invoke(state.messages)] }))
  .addNode("tools", new ToolNode(tools))
  .addEdge("__start__", "agent")
  .addConditionalEdges("agent", toolsCondition)
  .addEdge("tools", "agent")
  .compile();

for (const orderId of Object.keys(ORDERS)) {
  await graph.invoke({ messages: [{ role: "user", content: prompt(orderId) }] });
}
await provider.shutdown();
