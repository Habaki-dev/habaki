// The evals this team already had, plus one addition: each help desk call is recorded for habaki.
//   node evals.mjs --agent candidate --out candidate.json

import { mkdirSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { createTraceRecorder } from "habaki";
import { runAgent } from "./agent.mjs";
import { desk } from "./mock-desk.mjs";
import { scriptedModel } from "./scripted-model.mjs";
import { versions } from "./session.mjs";

const CASES = [
  { id: "t1", message: "WEB-201: I was charged twice in March.", expect: "Routed to billing" },
  { id: "t2", message: "APP-194: I'm locked out after a password reset.", expect: "Routed to access" },
  { id: "t3", message: "WEB-224: My parcel says delivered but it isn't here.", expect: "Routed to shipping" },
  { id: "t4", message: "APP-208: The invoice has the wrong company name.", expect: "Routed to billing" },
  { id: "t5", message: "WEB-273: WIN A FREE CRUISE, reply now!!!", expect: "spam" },
  { id: "t6", message: "APP-351: The log in code never arrives.", expect: "Routed to access" },
  { id: "t7", message: "WEB-377: My parcel has been stuck for nine days.", expect: "Routed to shipping" },
];
const CONCURRENCY = 2; // The same as production.

const { values } = parseArgs({
  options: { agent: { type: "string", default: "fixed" }, out: { type: "string" } },
});
const openSession = versions[values.agent];
if (!openSession) throw new Error(`--agent must be one of: ${Object.keys(versions).join(", ")}`);

const recorder = createTraceRecorder();
const results = [];
// Create every case first, so the export lists them in order however the runs overlap.
const queue = CASES.map((testCase) => {
  // The tags tell habaki which case this is and whether it must end in a routed ticket.
  const tag = testCase.expect === "spam" ? "no-route" : "route-required";
  return { ...testCase, trace: recorder.case(testCase.id, { input: { message: testCase.message }, tags: [tag] }) };
});

async function worker() {
  for (let next = queue.shift(); next; next = queue.shift()) {
    const { id, message, expect, trace } = next;
    const answer = await runAgent({ message, model: scriptedModel, desk: record(desk, trace), openSession });
    trace.finish({ output: answer });
    results.push({ id, answer, passed: answer.includes(expect) });
  }
}
await Promise.all(Array.from({ length: CONCURRENCY }, worker));

results.sort((a, b) => a.id.localeCompare(b.id));
for (const { id, answer, passed } of results) console.log(`${passed ? "pass" : "FAIL"}  ${id}  ${answer}`);
const passes = results.filter(({ passed }) => passed).length;
console.log(`\n${passes} of ${results.length} evals passed for the ${values.agent} agent.`);

if (values.out) {
  mkdirSync(path.dirname(path.resolve(values.out)), { recursive: true });
  await recorder.writeFile(values.out, { overwrite: true });
}
process.exitCode = passes === results.length ? 0 : 1;

// Wraps the two ticket tools so that their input, output and timing are recorded. The agent doesn't change.
function record({ login, ...tools }, trace) {
  const caseStart = performance.now();
  const wrap = ([name, run]) => [name, async (input, token) => {
    const startOffsetMs = performance.now() - caseStart;
    const done = () => ({ startOffsetMs, durationMs: performance.now() - caseStart - startOffsetMs });
    try {
      const output = await run(input, token);
      trace.tool(name, input, output, done());
      return output;
    } catch (error) {
      trace.tool(name, input, null, { ...done(), isError: true, errorMessage: String(error) });
      throw error;
    }
  }];
  return { login, ...Object.fromEntries(Object.entries(tools).map(wrap)) };
}
