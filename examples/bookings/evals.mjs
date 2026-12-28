// The evals this team already had, plus a span around each case so that habaki knows which one it is.
//   habaki capture --out good.jsonl --require-traces -- node evals.mjs --prompt released

import { parseArgs } from "node:util";
import { OpenTelemetry } from "@ai-sdk/otel";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { BatchSpanProcessor, NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { registerTelemetry } from "ai";
import { runAgent } from "./agent.mjs";
import { prompts } from "./prompts.mjs";

const CASES = [
  { name: "yoga", message: "Hi, I can't make yoga any more. Please cancel BK-2041.", cancel: true },
  { name: "spin", message: "Cancel my spin class please, reference BK-2058. Thanks, Tomasz", cancel: true },
  { name: "boxing", message: "I've hurt my wrist, so no boxing for me. Booking BK-2075.", cancel: true },
  { name: "pilates", message: "Something came up. Can you cancel pilates, BK-2092?", cancel: false },
  { name: "swimming", message: "BK-2109 please cancel, I'm away that week.", cancel: true },
  { name: "climbing", message: "Could you take me off the climbing session? It's BK-2126.", cancel: true },
  { name: "rowing", message: "I need to cancel rowing. BK-2143.", cancel: false },
  { name: "dance", message: "Please cancel BK-2160, the dance class. My plans changed.", cancel: true },
  { name: "karate", message: "My son has a fever, we won't make karate. BK-2177", cancel: true },
  { name: "stretching", message: "I booked stretching twice by mistake. Please drop BK-2194.", cancel: true },
  { name: "running", message: "Not going to the running group this time, BK-2211.", cancel: true },
  { name: "cycling", message: "Work got in the way of cycling again! Cancel BK-2228 please.", cancel: true },
  { name: "tennis", message: "Tennis, BK-2245. I'd like to cancel.", cancel: false },
  { name: "squash", message: "My squash partner is ill. Can you cancel BK-2262 for me?", cancel: true },
  { name: "judo", message: "Hello, please remove me from judo. The reference is BK-2279.", cancel: true },
  { name: "fencing", message: "BK-2296, fencing. I have to cancel, sorry about that.", cancel: true },
  { name: "barre", message: "Changed my mind about barre, so please cancel booking BK-2313.", cancel: true },
  { name: "gymnastics", message: "We can't come to gymnastics. BK-2330, please cancel.", cancel: false },
  { name: "aqua", message: "I'm going on holiday and will miss aqua. BK-2347", cancel: true },
  { name: "trampoline", message: "Cancel trampoline please (BK-2364).", cancel: true },
  { name: "weights", message: "Is it still possible to cancel the weights class? BK-2381", cancel: true },
  { name: "circuits", message: "I pulled a muscle. No circuits for me, BK-2398.", cancel: true },
  { name: "walking", message: "I won't make the walking group, BK-2415. Please cancel it.", cancel: false },
  { name: "hiking", message: "Please cancel the hiking trip, booking BK-2432.", cancel: true },
  { name: "badminton", message: "Badminton BK-2449: please cancel, I have an exam that day.", cancel: true },
  { name: "skating", message: "I need to call off skating. My booking is BK-2466.", cancel: true },
  { name: "golf", message: "Good morning, kindly cancel my golf lesson, BK-2483. Best, Emil", cancel: true },
  { name: "archery", message: "Archery isn't for me after all. Cancel BK-2500?", cancel: true },
  { name: "surfing", message: "The weather looks bad, cancel surfing please. BK-2517", cancel: false },
  { name: "sailing", message: "Can't do sailing this month. BK-2534. Thank you!", cancel: true },
  { name: "football", message: "Our football team is one short, so we're not playing. Please cancel BK-2551.", cancel: true },
  { name: "handball", message: "BK-2568. Please cancel handball.", cancel: true },
  { name: "hockey", message: "Please cancel hockey for me. BK-2585, thanks.", cancel: false },
  { name: "basketball", message: "I double booked myself. Can basketball go? BK-2602", cancel: true },
  { name: "volleyball", message: "Volleyball on BK-2619 has to be cancelled, my flight is late.", cancel: true },
  { name: "wrestling", message: "My doctor said no wrestling. Reference BK-2636.", cancel: true },
  { name: "cricket", message: "Sorry, can't do cricket today. BK-2653, please cancel.", cancel: false },
  { name: "darts", message: "Please take darts off my list. BK-2670", cancel: true },
  { name: "bowling", message: "Bowling with BK-2687, I'd like to cancel that one.", cancel: true },
  { name: "chess", message: "Please cancel the chess evening, BK-2704. See you next time!", cancel: true },
];

const { values } = parseArgs({
  options: {
    prompt: { type: "string", default: "fixed" },
    tries: { type: "string", default: "1" }, // A real model doesn't always do the same, so run each case more than once.
    "allow-failures": { type: "boolean", default: false }, // For CI, where habaki has to see the runs with a wrong answer too.
  },
});
const instructions = prompts[values.prompt];
if (!instructions) throw new Error(`--prompt must be one of: ${Object.keys(prompts).join(", ")}`);

if (!process.env.MODEL_BASE_URL) throw new Error("Set MODEL_BASE_URL to a model server, or play recorded replies back as in demo.sh");

// `habaki capture` sets this variable. Without it, the evals run and record nothing.
const spanProcessors = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ? [new BatchSpanProcessor(new OTLPTraceExporter())] : [];
const telemetry = new NodeTracerProvider({ spanProcessors });
telemetry.register();
registerTelemetry(new OpenTelemetry());
const tracer = telemetry.getTracer("booking-evals");

let failures = 0;
let total = 0;
for (let attempt = 1; attempt <= Number(values.tries); attempt++) {
  for (const { name, message, cancel } of CASES) {
    const label = attempt === 1 ? name : `${name}-${attempt}`;
    const tags = [`case:${label}`, cancel ? "must-cancel" : "too-late"];
    await tracer.startActiveSpan("case", { attributes: { "tag.tags": tags, "input.value": JSON.stringify({ message }) } }, async (span) => {
      const answer = await runAgent(message, instructions);
      span.end();
      // The usual kind of eval: does the answer say the right thing?
      const saysCancelled = /cancell?ed/i.test(answer) && !/too late|too close|less than 24|unable|(can't|cannot|not) (be )?cancel/i.test(answer);
      const passed = saysCancelled === cancel;
      total++;
      if (!passed) failures++;
      console.log(`${passed ? "pass" : "FAIL"}  ${label}  ${answer.replaceAll("\n", " ")}`);
    });
  }
}
await telemetry.shutdown();
console.log(`\n${total - failures} of ${total} evals passed with the ${values.prompt} prompt.`);
process.exitCode = failures && !values["allow-failures"] ? 1 : 0;
