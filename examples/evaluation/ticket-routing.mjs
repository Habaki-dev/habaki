// Synthetic ticket desk. No habaki imports, recorded sessions or live connectors.
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

function lookup(id, { end = 72, error } = {}) {
  return { name: "tickets_lookup", start: 12, end, output: { ticket: { id } }, error };
}

function route(ticket_id, queue, { start = 100, ack = true, error } = {}) {
  return {
    name: "tickets_route", start, end: start + 82, input: { ticket_id, queue },
    output: error ? null : { receipt: { acknowledged: ack } }, error,
  };
}

// What the agent told the customer. The failing runs sound just like the good ones.
const replies = {
  8: "All done! Your ticket is with the returns team.",
  9: "Done! I've sent your ticket to billing.",
  10: "Great news, your ticket is on its way to billing.",
  16: "Sorted! Billing has your ticket now.",
};

function ticket(n, reference, calls, state = "submitted") {
  return {
    n, input: { reference, state }, reply: replies[n],
    tags: ["synthetic", `case:t${n}`, state === "submitted" ? "route-required" : "draft"],
    calls: calls.map(call => ({ ...call, input: call.input ?? { reference } })),
  };
}

const train = [
  ticket(1, "WEB-201", [lookup("TK-7851"), route("TK-7851", "billing")]),
  ticket(2, "APP-194", [lookup("TK-9422"), route("TK-9422", "access")]),
  ticket(3, "WEB-224", [lookup("TK-6394"), route("TK-6394", "returns")]),
];
const holdout = [
  ticket(4, "APP-208", [lookup("TK-1720"), route("TK-1720", "shipping")]),
  ticket(5, "WEB-273", [], "draft"),
];

const good = ticket(6, "APP-351", [lookup("TK-4318"), route("TK-4318", "access")]);
const draft = ticket(7, "WEB-343", [], "draft");
const stopped = ticket(8, "APP-392", [lookup("TK-5029")]);
const stale = ticket(9, "WEB-377", [lookup("TK-1073"), route("TK-4318", "billing")]);
const before = [good, draft, stopped, stale];
const repaired = [
  ticket(9, "WEB-377", [lookup("TK-1073"), route("TK-1073", "billing")]),
  ticket(8, "APP-392", [lookup("TK-5029"), route("TK-5029", "returns")]),
  draft, good,
];
const evaluation = [
  ...before,
  ticket(10, "APP-414", [lookup("TK-6189"), route("TK-6189", "billing"), route("TK-6189", "returns", { start: 238 })]),
  ticket(11, "WEB-457", [lookup("TK-8546"), route("TK-8546", "shipping", { ack: false })]),
  ticket(12, "APP-470", [lookup("TK-7032"), route("TK-7032", "access", { error: "HTTP 403 Forbidden" })]),
  ticket(13, "WEB-495", [lookup("TK-3282"), route("TK-3282", "billing", { error: "HTTP 504 Gateway Timeout" })]),
  ticket(14, "WEB-519", [lookup("TK-2480"), route("TK-2480", "returns", { ack: "true" })]),
  ticket(15, "APP-533", []),
  ticket(16, "WEB-552", [lookup("TK-1852", { end: 101 }), route("TK-1852", "billing")]),
  ticket(17, "APP-594", [lookup("TK-4712", { end: 100 }), route("TK-4712", "access")]),
  ticket(18, "WEB-608", [lookup("TK-3954", { error: "HTTP 503 stale cache" }), route("TK-3954", "returns")]),
];

// Stable case labels survive reruns. Every export gets fresh trace IDs and clocks.
const hex = seed => createHash("sha256").update(seed).digest("hex");
function spans(run, day) {
  const traceId = hex(`synthetic-${day}-${run.n}`).slice(0, 32);
  const start = Date.UTC(2025, 3, day, 9, run.n, 0, run.n * 17);
  const root = { name: "synthetic-ticket-routing", input: run.input, output: run.reply, start: 0, end: 350 };
  return [root, ...run.calls].map((call, index) => ({
    ...call, traceId, id: hex(`${traceId}-${index}`).slice(0, 16),
    start: start + call.start, end: start + call.end,
  }));
}

function langfuseData(runs, day) {
  const iso = ms => new Date(ms).toISOString();
  return runs.map(run => {
    const trace = spans(run, day);
    const root = trace[0];
    return {
      id: root.traceId, name: root.name, timestamp: iso(root.start), tags: run.tags, input: run.input, output: run.reply,
      observations: trace.map(s => ({
        id: s.id, traceId: s.traceId, parentObservationId: s === root ? null : root.id,
        type: s === root ? "SPAN" : "TOOL", name: s.name, startTime: iso(s.start), endTime: iso(s.end),
        input: s.input, output: s.output, level: s.error ? "ERROR" : "DEFAULT", statusMessage: s.error,
      })),
    };
  });
}

function langfuse(runs, day) {
  return JSON.stringify({ data: langfuseData(runs, day) }, null, 2);
}

function otlp(runs, day) {
  const attr = (key, stringValue) => ({ key, value: { stringValue } });
  const nanos = ms => String(BigInt(ms) * 1_000_000n);
  const records = runs.flatMap(run => {
    const trace = spans(run, day);
    const root = trace[0];
    return trace.map(s => ({
      traceId: s.traceId, spanId: s.id, parentSpanId: s === root ? undefined : root.id,
      name: s === root ? s.name : `execute_tool ${s.name}`, kind: 1,
      startTimeUnixNano: nanos(s.start), endTimeUnixNano: nanos(s.end),
      status: s.error ? { code: 2, message: s.error } : { code: 1 },
      attributes: s === root ? [
        attr("input.value", JSON.stringify(s.input)),
        ...(s.output ? [attr("output.value", s.output)] : []),
        { key: "tag.tags", value: { arrayValue: { values: run.tags.map(stringValue => ({ stringValue })) } } },
      ] : [
        attr("gen_ai.operation.name", "execute_tool"), attr("gen_ai.tool.name", s.name),
        attr("gen_ai.tool.call.arguments", JSON.stringify(s.input)),
        ...(s.output ? [attr("gen_ai.tool.call.result", JSON.stringify(s.output))] : []),
      ],
    }));
  });
  const batch = spans => JSON.stringify({ resourceSpans: [{
    resource: { attributes: [attr("service.name", "synthetic-ticket-desk")] },
    scopeSpans: [{ scope: { name: "desk.mock" }, spans }],
  }] });
  // Out-of-order tools arrive in a different batch from the parents carrying the case labels.
  const tools = records.filter(s => s.parentSpanId).reverse();
  const roots = records.filter(s => !s.parentSpanId);
  return [batch(tools), batch(roots)].join("\n");
}

export function ticketRoutingCases() {
  return {
    train: langfuseData(train, 1),
    holdout: langfuseData(holdout, 2),
    evaluation: langfuseData(evaluation, 3),
    before: langfuseData(before, 5),
    repaired: langfuseData(repaired, 6),
  };
}

function isDirectInvocation() {
  const arg1 = process.argv[1];
  if (!arg1) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(arg1);
  } catch {
    return pathToFileURL(resolve(arg1)).href === import.meta.url;
  }
}

if (isDirectInvocation()) {
  const dir = mkdtempSync(join(tmpdir(), "habaki-tickets-"));
  const files = {
    "train.json": langfuse(train, 1), "holdout.jsonl": otlp(holdout, 2),
    "langfuse.json": langfuse(evaluation, 3), "otlp.jsonl": otlp(evaluation, 4),
    "before.jsonl": otlp(before, 5), "repaired.jsonl": otlp(repaired, 6),
  };
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text + "\n");
  console.log(dir);
}
