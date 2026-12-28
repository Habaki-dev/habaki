// The agent: find a booking, then cancel it. Built with the Vercel AI SDK.

import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { generateText, isStepCount, tool } from "ai";
import { z } from "zod";
import { bookingsCancel, bookingsFind } from "./calendar.mjs";

// Any server with an OpenAI-style API: a provider, or a model on your own machine.
const provider = createOpenAICompatible({
  name: "model",
  baseURL: process.env.MODEL_BASE_URL,
  apiKey: process.env.MODEL_API_KEY,
});

const tools = {
  bookings_find: tool({
    description: "Find a booking by its reference, such as BK-1000",
    inputSchema: z.object({ reference: z.string() }),
    execute: async (input) => bookingsFind(input),
  }),
  bookings_cancel: tool({
    description: "Cancel a booking by its ID",
    inputSchema: z.object({ booking_id: z.string().describe("The id that bookings_find returned") }),
    execute: async (input) => bookingsCancel(input),
  }),
};

export async function runAgent(message, instructions) {
  const { text } = await generateText({
    model: provider(process.env.MODEL_NAME ?? "local-model"),
    instructions,
    prompt: message,
    tools,
    stopWhen: isStepCount(8),
    experimental_telemetry: { isEnabled: true, functionId: "booking-agent" },
  });
  return text.trim();
}
