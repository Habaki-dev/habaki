// The evals this team already had, plus one addition: each tool call is recorded for habaki.
//   node evals.mjs --agent candidate --out candidate.json
//   node evals.mjs --agent candidate --model real --tries 5 --out candidate.json

import { mkdirSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { createTraceRecorder } from "habaki";
import { runAgent } from "./agent.mjs";
import { createTools } from "./mock-shop.mjs";
import { realModel } from "./real-model.mjs";
import { scriptedModel } from "./scripted-model.mjs";
import { versions } from "./trim-history.mjs";

const CASES = [
  { id: "t1", request: "Order A-1042: the mug arrived cracked. Refund it and email me when it's done.", expect: "Refunded $14.50" },
  { id: "t2", request: "Order A-1057: the lamp doesn't turn on. I'd like my money back.", expect: "Refunded $52.00" },
  { id: "t3", request: "Order A-1063: wrong colour scarf. Please refund it and email me.", expect: "Refunded $28.00" },
  { id: "t4", request: "Order A-1071: I changed my mind about the kettle. Refund please.", expect: "can't refund" },
  { id: "t5", request: "Order A-1088: the chair has a split leg. Refund it please.", expect: "Refunded $89.00" },
  { id: "t6", request: "Order A-1094: the clock runs slow. Refund it and email me the receipt.", expect: "Refunded $33.00" },
];

const { values } = parseArgs({
  options: {
    agent: { type: "string", default: "fixed" },
    model: { type: "string", default: "scripted" },
    tries: { type: "string", default: "1" },
    out: { type: "string" },
  },
});
const model = values.model === "real" ? realModel : scriptedModel;
const trimHistory = versions[values.agent];
if (!trimHistory) throw new Error(`--agent must be one of: ${Object.keys(versions).join(", ")}`);

const recorder = createTraceRecorder();
let failures = 0;

// A real model doesn't always do the same, so each case can run more than once.
const runs = Array.from({ length: Number(values.tries) }, (_, n) => CASES.map((c) => ({ ...c, id: n ? `${c.id}-${n + 1}` : c.id }))).flat();

for (const { id, request, expect } of runs) {
  // The tags tell habaki which case this is and whether it must end in a refund.
  const tag = expect.startsWith("Refunded") ? "refund-due" : "no-refund";
  const trace = recorder.case(id, { input: { request }, tags: [tag] });

  const answer = await runAgent({ request, model, tools: record(createTools(), trace), trimHistory }).catch((error) => {
    if (error.message.startsWith("Gave up")) return error.message; // The model went round in circles. That's a failed run, not a crash.
    throw error;
  });

  trace.finish({ output: answer });
  // A real model words its answer in its own way, so look for the amount, or for a no.
  const passed = tag === "refund-due" ? answer.includes(expect.split(" ")[1]) : /can't|can’t|cannot|unable|not eligible/i.test(answer);
  if (!passed) failures++;
  console.log(`${passed ? "pass" : "FAIL"}  ${id}  ${answer.replaceAll("\n", " ")}`);
}

console.log(`\n${runs.length - failures} of ${runs.length} evals passed for the ${values.agent} agent.`);
if (values.out) {
  mkdirSync(path.dirname(path.resolve(values.out)), { recursive: true });
  await recorder.writeFile(values.out, { overwrite: true });
}
process.exitCode = failures ? 1 : 0;

// Wraps each tool so that its input, output and timing are recorded. The agent doesn't change.
function record(tools, trace) {
  const caseStart = performance.now();
  const wrap = ([name, run]) => [name, async (input) => {
    const startOffsetMs = performance.now() - caseStart;
    const done = () => ({ startOffsetMs, durationMs: performance.now() - caseStart - startOffsetMs });
    try {
      const output = await run(input);
      trace.tool(name, input, output, done());
      return output;
    } catch (error) {
      trace.tool(name, input, null, { ...done(), isError: true, errorMessage: String(error) });
      throw error;
    }
  }];
  return Object.fromEntries(Object.entries(tools).map(wrap));
}
