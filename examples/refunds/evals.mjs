// The evals this team already had, plus one addition: each tool call is recorded for habaki.
//   node evals.mjs --agent candidate --out candidate.json

import { mkdirSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { createTraceRecorder } from "habaki";
import { runAgent } from "./agent.mjs";
import { createTools } from "./mock-shop.mjs";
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
  options: { agent: { type: "string", default: "fixed" }, out: { type: "string" } },
});
const trimHistory = versions[values.agent];
if (!trimHistory) throw new Error(`--agent must be one of: ${Object.keys(versions).join(", ")}`);

const recorder = createTraceRecorder();
let failures = 0;

for (const { id, request, expect } of CASES) {
  // The tags tell habaki which case this is and whether it must end in a refund.
  const tag = expect.startsWith("Refunded") ? "refund-due" : "no-refund";
  const trace = recorder.case(id, { input: { request }, tags: [tag] });

  const answer = await runAgent({ request, model: scriptedModel, tools: record(createTools(), trace), trimHistory });

  trace.finish({ output: answer });
  const passed = answer.includes(expect);
  if (!passed) failures++;
  console.log(`${passed ? "pass" : "FAIL"}  ${id}  ${answer}`);
}

console.log(`\n${CASES.length - failures} of ${CASES.length} evals passed for the ${values.agent} agent.`);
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
