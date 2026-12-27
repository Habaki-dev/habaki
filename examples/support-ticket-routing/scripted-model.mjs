// A stand-in for the LLM, so the example needs no API key and always runs the same way.
// It sees what a real model would see (the messages it is sent) and picks the next step from
// that alone. It doesn't know which version of the agent is running.

import { setTimeout as sleep } from "node:timers/promises";
import { LATENCY_MS } from "./mock-desk.mjs";

const QUEUES = { billing: /charged|invoice/i, access: /log ?in|locked/i, shipping: /parcel/i };

let nextCallId = 1;

export async function scriptedModel({ messages }) {
  await sleep(LATENCY_MS);
  const message = messages[0].content;
  const used = new Set(messages.flatMap((m) => m.toolCalls ?? []).map((call) => call.name));
  const queue = Object.keys(QUEUES).find((name) => QUEUES[name].test(message));

  if (!queue) return say("This is spam, so I left it alone.");
  if (!used.has("tickets_lookup")) return callTool("tickets_lookup", { reference: message.match(/[A-Z]{3}-\d+/)[0] });
  if (!used.has("tickets_route")) return callTool("tickets_route", { queue });
  return say(`Routed to ${queue}.`);
}

const say = (text) => ({ text, toolCalls: [] });
const callTool = (name, input) => ({ text: "", toolCalls: [{ id: `call_${nextCallId++}`, name, input }] });
