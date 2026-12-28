---
title: Vercel AI SDK
description: Capture a Vercel AI SDK agent's tool calls with its own telemetry, and catch a skipped action.
order: 9
---

# Vercel AI SDK

> **This page is about the next version, which isn't on npm yet.** Do you have 1.0.0-rc.2? Read [this page for your version](https://github.com/habaki-dev/habaki/blob/v1.0.0-rc.2/docs/traces/vercel-ai-sdk.md).

The AI SDK records its own tool calls through OpenTelemetry. You turn that on, and Habaki captures it. Versions 5, 6 and 7 were tried, with `generateText` and `streamText`. [Supported frameworks](../support-matrix.md) has the exact versions.

This guide uses version 7, which keeps its OpenTelemetry support in a separate package. Versions 5 and 6 don't need `@ai-sdk/otel` or the `registerTelemetry` line.

You need Habaki installed as in the [quickstart](../quickstart.md). Start in that folder and make a new one inside it. If you opened a new terminal, run the `export` line from the quickstart again first.

```bash
mkdir ai-sdk-agent && cd ai-sdk-agent
```

<!-- needs npm packages -->
```bash
npm install ai@7.1.18 @ai-sdk/otel@1.0.209 @opentelemetry/api@1.9 @opentelemetry/sdk-trace-node@2.12.0 @opentelemetry/exporter-trace-otlp-http@0.223.3
```

## A complete example

The agent looks up an order and refunds its charge. A scripted model stands in for a real one, so this runs offline. With `--broken` it says that order 1004 was refunded without calling the tool.

```js title="evals.mjs"
import { OpenTelemetry } from "@ai-sdk/otel";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { BatchSpanProcessor, NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { generateText, isStepCount, jsonSchema, registerTelemetry, tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";

const broken = process.argv.includes("--broken");
const charges = { 1001: "ch_a81", 1002: "ch_b47", 1003: "ch_c12", 1004: "ch_d95" };

const schema = (field) => jsonSchema({ type: "object", properties: { [field]: { type: "string" } }, required: [field] });
const tools = {
  orders_lookup: tool({ description: "Finds the charge for an order", inputSchema: schema("order"), execute: async ({ order }) => ({ charge_id: charges[order] }) }),
  refunds_create: tool({ description: "Refunds a charge", inputSchema: schema("charge_id"), execute: async () => ({ ok: true }) }),
};

// A pretend model that asks for the lookup, then the refund, then answers.
const scriptedModel = (order) => new MockLanguageModelV4({
  doGenerate: async ({ prompt }) => {
    const replies = prompt.filter(({ role }) => role === "tool").flatMap(({ content }) => content);
    const call = (toolName, input) => ({ type: "tool-call", toolCallId: `call_${order}_${replies.length}`, toolName, input: JSON.stringify(input) });
    const content = replies.length === 0 ? call("orders_lookup", { order })
      : replies.length === 1 && !(broken && order === "1004") ? call("refunds_create", replies[0].output.value)
      : { type: "text", text: `Order ${order} has been refunded.` };
    return {
      content: [content], warnings: [],
      finishReason: { unified: content.type === "text" ? "stop" : "tool-calls", raw: undefined },
      usage: { inputTokens: { total: 0 }, outputTokens: { total: 0 } },
    };
  },
});

// The part that habaki needs starts here.
const provider = new NodeTracerProvider({ spanProcessors: [new BatchSpanProcessor(new OTLPTraceExporter())] });
provider.register();
registerTelemetry(new OpenTelemetry());
const tracer = provider.getTracer("evals");

for (const [i, order] of Object.keys(charges).entries()) {
  await tracer.startActiveSpan("case", { attributes: { "tag.tags": [`case:t${i + 1}`] } }, async (span) => {
    const { text } = await generateText({
      model: scriptedModel(order),
      prompt: `Refund order ${order}`,
      tools,
      stopWhen: isStepCount(5),
      experimental_telemetry: { isEnabled: true, functionId: "refund-agent" },
    });
    console.log(text);
    span.end();
  });
}
await provider.shutdown(); // Sends what is still waiting.
```

<!-- needs npm packages -->
```bash
habaki capture --out good.jsonl --require-traces -- node evals.mjs
habaki protect --check-lookup --file good.jsonl --out review --approve
habaki capture --out new.jsonl --force --require-traces -- node evals.mjs --broken
```

The broken run still prints "Order 1004 has been refunded." Habaki sees that it wasn't:

<!-- needs npm packages; exit 1 -->
```bash
habaki check --contract review/contract.json --file new.jsonl --offline --no-config
```

<!-- output -->
```text
  ✗ case:t4  Stopped before refunds_create
      orders_lookup ✓ → refunds_create never called
```

## Use it with your agent

- **To run the same script without `habaki capture`**, add the exporter only when `process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` is set. Otherwise it ends with `ECONNREFUSED`, because nothing receives the traces.
- **Set `experimental_telemetry` on every call** to `generateText` or `streamText`. Leave `recordInputs` and `recordOutputs` on, or Habaki can't compare the IDs.
- **Give each run its own outer span with a case tag**, as the loop above does. The tag tells Habaki which test case broke.
- **In a Next.js app**, don't capture the running server. Call the same agent function from an eval script like this one, with pretend tools.
- **If you'd rather not use telemetry**, record each tool inside its `execute` function with the [TypeScript recorder](./typescript-recorder.md).
