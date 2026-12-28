import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkTracesAgainstContract } from "../src/analyze/check.js";
import { analyzeTraces } from "../src/analyze/pipeline.js";
import { handleCapture } from "../src/capture/command.js";
import { emptyConfig } from "../src/config.js";
import { buildExecutiveBrief } from "../src/emit/brief.js";
import { parseTraceText } from "../src/ingest/file.js";
import { parsePythonLiteral, unwrapToolInput, unwrapToolOutput } from "../src/ingest/span-conventions.js";
import type { NormalizedTrace } from "../src/ir/trace.js";
import { reviewWorkflow } from "../src/protect/review.js";

// Synthetic traces from the real frameworks. See test/fixtures/frameworks/README.md.
const FIXTURES = path.join(import.meta.dirname, "fixtures/frameworks");
const { environments, setups } = JSON.parse(readFileSync(path.join(FIXTURES, "generate/setups.json"), "utf8")) as {
  environments: Record<string, { npm?: string[]; pip?: string[] }>;
  setups: Record<string, { limit?: string; subagent?: boolean }>;
};
const config = emptyConfig();

type Mode = "good" | "candidate" | "error";
const fixture = (name: string): Record<Mode, unknown[]> & { label: string } =>
  JSON.parse(gunzipSync(readFileSync(path.join(FIXTURES, `${name}.json.gz`))).toString("utf8"));
const jsonl = (records: unknown[]) => records.map(record => JSON.stringify(record)).join("\n");
const load = (name: string, mode: Mode): NormalizedTrace[] =>
  parseTraceText(jsonl(fixture(name)[mode]), config, { strictEvaluation: true }).traces;
const learn = (traces: NormalizedTrace[]) => reviewWorkflow(traces.slice(0, 4), traces.slice(4), config, {}, () => {});
const calls = (trace: NormalizedTrace) => trace.steps.map(step => step.canonicalToolKey);

const CHARGES: Record<string, string> = {
  "A-1001": "ch_synth_7f31", "A-1002": "ch_synth_2b90", "A-1003": "ch_synth_c4d8", "A-1004": "ch_synth_91ae", "A-1005": "ch_synth_e602",
};

describe("traces recorded from real agent frameworks", () => {
  const supported = Object.keys(setups).filter(name => !setups[name]!.limit);

  const plain = supported.filter(name => !setups[name]!.subagent);
  const subagents = supported.filter(name => setups[name]!.subagent);
  const orderOf = (trace: NormalizedTrace) => String(Object.values(trace.steps.find(step => step.canonicalToolKey === "orders_lookup")!.input!)[0]);

  it("lists every setup and the versions it ran on in the support matrix", () => {
    const matrix = readFileSync(path.join(import.meta.dirname, "../docs/support-matrix.md"), "utf8");
    for (const name of Object.keys(setups)) expect(matrix).toContain(`\`${name}\``);
    for (const { npm = [], pip = [] } of Object.values(environments)) {
      for (const pinned of [...npm, ...pip].filter(entry => !/^zod@/.test(entry))) {
        const [, pkg, version] = /^(.+?)(?:==|@)([\d.]+)$/.exec(pinned)!;
        expect(matrix).toContain(`${pkg} ${version}`);
      }
    }
  });

  it("has one labelled fixture for every setup", () => {
    const recorded = readdirSync(FIXTURES).filter(file => file.endsWith(".json.gz")).map(file => file.slice(0, -".json.gz".length));
    expect(recorded.sort()).toEqual(Object.keys(setups).sort());
    for (const name of recorded) expect(fixture(name).label).toMatch(/^Synthetic\./);
  });

  it.each(plain)("%s: reads every call with its arguments, result and order", name => {
    const traces = load(name, "good");
    expect(traces).toHaveLength(5);
    for (const trace of traces) {
      const [lookup, refund] = trace.steps;
      const orderId = Object.values(lookup!.input!)[0] as string;
      expect(calls(trace)).toEqual(["orders_lookup", "refunds_create"]);
      expect(trace.steps.every(step => step.agentScopeId === "root" && !step.isError && !step.ioTruncated)).toBe(true);
      // LangSmith writes a result object under "output". It stays there so saved rules keep their paths.
      const recorded = (value: object) => name === "langgraph-nodes-langsmith-otel" ? { output: value } : value;
      expect(lookup!.output).toEqual(recorded({ order: { status: "paid", charge_id: CHARGES[orderId] } }));
      // A graph node that calls a tool without a model leaves no record of the argument's name.
      const [orderKey, chargeKey] = name === "langgraph-nodes-openinference" ? ["input", "input"] : ["order_id", "charge_id"];
      expect(lookup!.input).toEqual({ [orderKey!]: orderId });
      expect(refund!.input).toEqual({ [chargeKey!]: CHARGES[orderId] });
      expect(refund!.output).toEqual(recorded({ refund: { status: "succeeded" } }));
      expect(trace.status).toBe("ok");
    }
    expect(new Set(traces.map(trace => Object.values(trace.steps[0]!.input!)[0])).size).toBe(5);
  });

  it.each(subagents)("%s: keeps parallel calls and separates the subagent's own call", name => {
    for (const trace of load(name, "good")) {
      const inScope = (root: boolean) => trace.steps.filter(step => (step.agentScopeId === "root") === root).map(step => step.canonicalToolKey);
      const main = ["ask_policy_agent", "customers_lookup", "orders_lookup", "refunds_create"];
      // OpenLLMetry records the subagent next to the main agent, not inside the tool that ran it.
      const flat = name === "openai-agents-subagent-openllmetry";
      expect(inScope(true).sort()).toEqual(flat ? [...main.slice(0, 3), "policy_search", "refunds_create"] : main);
      expect(inScope(false)).toEqual(flat ? [] : ["policy_search"]);
    }
  });

  it.each(supported)("%s: learns the rule and catches the three broken runs", name => {
    const good = load(name, "good");
    const contract = learn(good);
    expect(checkTracesAgainstContract(good, contract, { config }).passed).toBe(true);

    const candidate = load(name, "candidate").sort((a, b) => orderOf(a).localeCompare(orderOf(b)));
    const report = checkTracesAgainstContract(candidate, contract, { config });
    expect(report.outcomes).toMatchObject({ eligible: 5, succeeded: 2, failed: 3, unverified: 0 });
    expect(report.outcomes!.reasons).toEqual({ outcome_duplicate: 1, outcome_missing: 1, write_precondition_uncorrelated: 1 });
    expect(candidate.map(trace => calls(trace).filter(tool => tool === "refunds_create").length)).toEqual([1, 1, 2, 0, 1]);
  });

  it.each(supported)("%s: a tool that raises is a failed action, not a success", name => {
    const contract = learn(load(name, "good"));
    const traces = load(name, "error");
    const failed = traces.filter(trace => trace.steps.some(step => step.isError));
    expect(failed.map(orderOf)).toEqual(["A-1002"]);
    expect(failed[0]!.steps.filter(step => step.isError).map(step => step.canonicalToolKey)).toEqual(["refunds_create"]);
    expect(checkTracesAgainstContract(traces, contract, { config }).outcomes).toMatchObject({ eligible: 5, succeeded: 4, failed: 1 });
  });

  /** Adds a finished lookup of another run's order to a trace, before or after the lookup that it has. */
  function alsoLooksUp(trace: NormalizedTrace, other: NormalizedTrace, where: "before" | "after", input: unknown = trace.rootInput): NormalizedTrace {
    const at = trace.steps.findIndex(step => step.canonicalToolKey === "orders_lookup");
    const own = trace.steps[at]!;
    const gap = where === "before" ? [Date.parse(own.startedAt!) - 40, Date.parse(own.startedAt!) - 20]
      : [Date.parse(own.endedAt!) + 20, Date.parse(own.endedAt!) + 40];
    const later = (time: string | null) => time && new Date(Date.parse(time) + 1000).toISOString();
    const rest = trace.steps.slice(at + 1).map(step => where === "before" ? step : { ...step, startedAt: later(step.startedAt), endedAt: later(step.endedAt) });
    const added = {
      ...other.steps.find(step => step.canonicalToolKey === "orders_lookup")!, traceId: trace.traceId, toolCallId: "call_extra", timingSource: own.timingSource,
      parallelGroupId: null, agentScopeId: own.agentScopeId, startedAt: new Date(gap[0]!).toISOString(), endedAt: new Date(gap[1]!).toISOString(),
    } as NormalizedTrace["steps"][number];
    const steps = where === "before" ? [...trace.steps.slice(0, at), added, own, ...rest] : [...trace.steps.slice(0, at), own, added, ...rest];
    return { ...trace, rootInput: input, steps: steps.map((step, stepIndex) => ({ ...step, stepIndex })) };
  }

  it.each(supported)("%s: an agent that looks at two orders passes on the one in its input, and only on that", name => {
    const good = load(name, "good");
    const contract = learn(good);
    good.forEach((trace, i) => {
      const other = good[(i + 1) % good.length]!;
      const reasons = (input?: unknown) => checkTracesAgainstContract([alsoLooksUp(trace, other, "before", input)], contract, { config }).outcomes!.reasons;
      expect(reasons()).toEqual({});
      expect(reasons({ order: orderOf(trace) })).toEqual({});
      const after = (order: string) => checkTracesAgainstContract([alsoLooksUp(trace, other, "after", { order })], contract, { config }).outcomes!.reasons;
      expect(after(orderOf(trace))).toEqual({});
      expect(after("A-9999")).toEqual({ outcome_read_older: 1 });
      // The same calls, seen as a refund of the order that was looked up second.
      const wrong = alsoLooksUp(other, trace, "before", { order: orderOf(trace) });
      expect(checkTracesAgainstContract([wrong], contract, { config }).outcomes!.reasons).toEqual({ outcome_read_other: 1 });
    });
  });

  /** Numbers the call IDs from zero in every model reply, as some models do. */
  function withReusedIds(records: unknown[], traces: NormalizedTrace[]): unknown[] {
    const next = new Map<string, number>();
    const renamed = new Map<string, string>();
    for (const trace of traces) for (const step of trace.steps) {
      if (!step.toolCallId || renamed.has(step.toolCallId)) continue;
      const turn = `${trace.traceId} ${step.agentScopeId} ${step.turnIndex}`;
      const n = next.get(turn) ?? 0;
      next.set(turn, n + 1);
      renamed.set(step.toolCallId, `call_${n}`);
    }
    let text = JSON.stringify(records);
    for (const [from, to] of [...renamed].sort(([a], [b]) => b.length - a.length)) text = text.replaceAll(from, to);
    return JSON.parse(text) as unknown[];
  }
  const without = (value: unknown, spanIds: Set<string>): unknown => Array.isArray(value)
    ? value.filter(item => !["spanId", "id"].some(key => spanIds.has((item as Record<string, string> | null)?.[key] ?? ""))).map(item => without(item, spanIds))
    : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, without(item, spanIds)])) : value;

  it.each(supported)("%s: gives the same results when the model uses its call IDs again in every turn", name => {
    const contract = learn(load(name, "good"));
    const recorded = fixture(name);
    const read = (records: unknown[]) => parseTraceText(jsonl(records), config, { strictEvaluation: true }).traces;
    const results = (records: unknown[]) => {
      const { eligible, succeeded, reasons } = checkTracesAgainstContract(read(records), contract, { config }).outcomes!;
      return { eligible, succeeded, reasons };
    };
    for (const mode of ["good", "candidate", "error"] as const) {
      expect(results(withReusedIds(recorded[mode], load(name, mode)))).toEqual(results(recorded[mode]));
    }
    // The same with a refund that has no tool call of its own in the trace.
    for (const position of [0, -1]) {
      const spans = new Set(load(name, "candidate").flatMap(trace =>
        trace.steps.filter(step => step.canonicalToolKey === "refunds_create").map(step => step.spanId!).slice(position).slice(0, 1)));
      const records = without(recorded.candidate, spans) as unknown[];
      expect(results(withReusedIds(records, read(records)))).toEqual(results(records));
    }
  });

  /** Rewrites what one refund span recorded as its reply, at whatever depth of quoting the framework used. */
  function withReply(name: string, spanId: string, reply: Record<string, unknown>): NormalizedTrace[] {
    let changed = 0;
    const edit = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(edit);
      if (!value || typeof value !== "object") return value;
      const record = value as Record<string, unknown>;
      const ids = [record["spanId"], record["span_id"], record["id"], (record["context"] as Record<string, unknown> | undefined)?.["span_id"]];
      if (!ids.includes(spanId)) return Object.fromEntries(Object.entries(record).map(([k, v]) => [k, edit(v)]));
      const inner = JSON.stringify(reply).slice(1, -1);
      const python = inner.replaceAll('"', "'").replace(/\b(true|false)\b(?!')/g, word => word[0]!.toUpperCase() + word.slice(1));
      const text = JSON.stringify(record)
        .replace(/(\\*)"refund\1": ?\{\1"status\1": ?\1"succeeded\1"\}/g, (_, slashes: string) => { changed++; return inner.replaceAll('"', `${slashes}"`); })
        .replace(/'refund': \{'status': 'succeeded'\}/g, () => { changed++; return python; });
      return JSON.parse(text);
    };
    const records = fixture(name).candidate.map(edit);
    expect(changed, "the reply was not found in the recording").toBeGreaterThan(0);
    return parseTraceText(jsonl(records), config, { strictEvaluation: true }).traces;
  }

  it.each(supported)("%s: leaves out a refused refund, and no other kind", name => {
    const refusedPath = name === "langgraph-nodes-langsmith-otel" ? "$.output.refused" : "$.refused";
    const good = load(name, "good");
    const contract = reviewWorkflow(good.slice(0, 4), good.slice(4), config, { tool: "refunds_create", refusedPath }, () => {});
    const reasons = (traces: NormalizedTrace[]) => checkTracesAgainstContract(traces, contract, { config }).outcomes!;
    const asRecorded = load(name, "candidate");
    expect(reasons(asRecorded).reasons).toEqual({ outcome_duplicate: 1, outcome_missing: 1, write_precondition_uncorrelated: 1 });

    const refunds = asRecorded.map(trace => trace.steps.filter(step => step.canonicalToolKey === "refunds_create")).find(steps => steps.length === 2)!;
    for (const { spanId } of refunds) {
      const after = reasons(withReply(name, spanId, { refused: true, error: "Not run." }));
      expect(after.reasons).toEqual({ outcome_missing: 1, write_precondition_uncorrelated: 1 });
      expect(after.refused).toEqual({ calls: 1, afterSuccess: spanId === refunds[1]!.spanId ? 1 : 0 });
      for (const reply of [
        { refused: false }, { refused: "true" }, { error: "refused" }, { reply: { refused: true } },
        { refused: true, error: "Request timed out" }, { refused: true, status: 503 }, { refused: true, refund: { status: "succeeded" } },
      ]) {
        const counted = reasons(withReply(name, spanId, reply));
        expect(counted.reasons, JSON.stringify(reply)).toMatchObject({ outcome_duplicate: 1 });
        expect(counted.refused).toBeUndefined();
      }
    }
  });

  it("says why it cannot use an export that records no tool runs", () => {
    const limited = (limit: string) => Object.keys(setups).filter(name => setups[name]!.limit === limit);
    expect(limited("no tool spans")).toHaveLength(2);
    expect(limited("no tool timing")).toHaveLength(2);
    for (const name of limited("no tool spans")) {
      expect(() => learn(load(name, "good"))).toThrow(/These runs have no tool calls.*support-matrix/);
    }
    expect(() => learn(load("crewai-openllmetry", "good"))).toThrow(/only \d+ calls to a model/);
    for (const name of limited("no tool timing")) {
      expect(() => learn(load(name, "good"))).toThrow(/no record of when each tool ran.*Record a span around every tool call/);
    }
  });

  it("does not call runs healthy when it read no tool calls from them", () => {
    const report = analyzeTraces(load("crewai-openllmetry", "good"), { source: "file", config });
    const brief = buildExecutiveBrief(report);
    expect(brief.statusTone).toBe("warn");
    expect(brief.headline).toBe("No tool calls were read from these 5 runs, so habaki cannot say whether they are healthy.");
    expect(brief.actions[0]!.meaning).toContain("docs/support-matrix.md");
    expect(JSON.stringify(brief)).not.toMatch(/look clean|stood out|clean baseline|Verified Clean|Steady/);
  });
});

describe("habaki capture with framework traces", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
  });

  async function capture(name: string): Promise<{ log: string; text: string }> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "habaki-framework-"));
    dirs.push(dir);
    const payloads = path.join(dir, "payloads.json");
    await writeFile(payloads, JSON.stringify(fixture(name).good));
    const send = `const fs = require("node:fs");
      (async () => { for (const body of JSON.parse(fs.readFileSync(process.argv[1], "utf8")))
        await fetch(process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); })();`;
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: unknown) => void lines.push(String(line)));
    const out = path.join(dir, "traces.jsonl");
    expect(await handleCapture(["--out", out, "--", process.execPath, "-e", send, payloads])).toBe(0);
    return { log: lines.join("\n"), text: await readFile(out, "utf8") };
  }

  it("counts Vercel AI SDK tool spans and saves traces that protect can use", async () => {
    const { log, text } = await capture("ai-sdk-6");
    expect(log).toContain("5 traces, 10 tool spans");
    expect(log).toContain("Next: habaki protect");
    expect(parseTraceText(text, config).traces.map(calls)).toEqual(Array(5).fill(["orders_lookup", "refunds_create"]));
  });

  it("warns instead of suggesting protect when no tool calls arrived", async () => {
    const { log } = await capture("crewai-openllmetry");
    expect(log).toContain("5 traces, 0 tool spans");
    expect(log).toContain("no tool calls that habaki can read");
    expect(log).not.toContain("Next: habaki protect");
  });
});

/** Hand-written spans for shapes that are easier to read than to record. */
let clock = 0;
function span(spanId: string, parentSpanId: string | null, attributes: Record<string, unknown>, name = spanId) {
  const start = 1_764_583_200_000 + 10 * clock++;
  return {
    traceId: "synthetic", spanId, ...(parentSpanId ? { parentSpanId } : {}), name,
    startTimeUnixNano: `${start}000000`, endTimeUnixNano: `${start + 5}000000`,
    attributes: Object.entries(attributes).map(([key, value]) => ({ key, value: { stringValue: typeof value === "string" ? value : JSON.stringify(value) } })),
  };
}
const parse = (spans: unknown[]) => parseTraceText(JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans }] }] }), config, { strictEvaluation: true });
const agent = (id: string, parent: string | null) => span(id, parent, { "gen_ai.operation.name": "invoke_agent" });
const toolSpan = (id: string, parent: string | null, extra = {}) =>
  span(id, parent, { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": id, "gen_ai.tool.call.arguments": { q: id }, "gen_ai.tool.call.result": { ok: true }, ...extra });
const model = (id: string, parent: string | null, output: unknown = [], extra = {}) =>
  span(id, parent, { "gen_ai.operation.name": "chat", "gen_ai.request.model": "m", "gen_ai.output.messages": output, ...extra });
const asks = (...names: string[]) => [{ role: "assistant", parts: names.map(name => ({ type: "tool_call", id: `id_${name}`, name, arguments: { q: name } })) }];
const scopes = (spans: unknown[]) => Object.fromEntries(parse(spans).traces[0]!.steps.map(step => [step.canonicalToolKey, step.agentScopeId]));

describe("which agent made a call", () => {
  it("counts one agent inside wrapper spans as the main workflow", () => {
    expect(scopes([span("case", null, {}), span("request", "case", {}), agent("agent", "request"), model("chat", "agent"), toolSpan("read", "agent"), model("chat2", "agent"), toolSpan("write", "agent")]))
      .toEqual({ read: "root", write: "root" });
  });

  it("counts agents that run one after another as the main workflow", () => {
    expect(scopes([span("crew", null, {}), agent("first", "crew"), toolSpan("read", "first"), agent("second", "crew"), toolSpan("write", "second")]))
      .toEqual({ read: "root", write: "root" });
  });

  it("keeps steps and graph nodes in the main workflow", () => {
    const step = (id: string) => span(id, "agent", { "gen_ai.operation.name": "agent_step" });
    expect(scopes([agent("agent", null), step("step1"), model("chat", "step1", asks("read")), toolSpan("read", "step1"), step("step2"), model("chat2", "step2"), toolSpan("write", "step2")]))
      .toEqual({ read: "root", write: "root" });
    // OpenInference labels a LangGraph node called "agent" AGENT, although another node runs its tools.
    const node = (id: string, kind: string) => span(id, "graph", { "openinference.span.kind": kind });
    const graph = parse([span("graph", null, { "openinference.span.kind": "CHAIN" }), node("agent", "AGENT"), model("chat", "agent", asks("read")),
      node("tools", "CHAIN"), toolSpan("read", "tools", { "gen_ai.tool.call.id": "id_read" })]).traces[0]!;
    expect(graph.steps.map(s => [s.canonicalToolKey, s.agentScopeId, s.spanId])).toEqual([["read", "root", "read"]]);
  });

  it("keeps a LangGraph node in the main workflow when its name contains agent", () => {
    // Recorded shape: graph "support_agent" with nodes "model", "read_tools" and "agent_write_tools".
    const node = (id: string, kind: string, meta: Record<string, unknown> = { metadata: { langgraph_node: id } }) =>
      span(id, "support_agent", { "openinference.span.kind": kind, ...meta });
    const graph = (writeMeta?: Record<string, unknown>) => scopes([
      span("support_agent", null, { "openinference.span.kind": "AGENT" }),
      node("model", "CHAIN"), model("chat", "model", asks("read")), node("read_tools", "CHAIN"), toolSpan("read", "read_tools"),
      node("agent_write_tools", "AGENT", writeMeta), toolSpan("write", "agent_write_tools"),
    ]);
    expect(graph()).toEqual({ read: "root", write: "root" });
    expect(graph({ "langfuse.observation.metadata.langgraph_node": "agent_write_tools" })).toEqual({ read: "root", write: "root" });
    // A node that is an agent of its own, with a model inside, is still separate.
    expect(scopes([agent("main", null), model("chat", "main"), toolSpan("read", "main"),
      span("expert_agent", "main", { "openinference.span.kind": "AGENT", metadata: { langgraph_node: "expert_agent" } }),
      model("chat2", "expert_agent"), toolSpan("search", "expert_agent")])).toEqual({ read: "root", search: "expert_agent" });
  });

  it("explains that the action is out of reach when only a subagent performs it", () => {
    const runs = Array.from({ length: 5 }, (_, i) => {
      const spans = [agent("main", null), model("chat", "main"), toolSpan("run_worker", "main", { "gen_ai.tool.call.arguments": { task: i } }),
        agent("worker", "run_worker"), model("chat2", "worker"), toolSpan("read", "worker"), toolSpan("write", "worker")];
      return parse(spans.map(s => ({
        ...s, traceId: `synthetic-${i}`, spanId: `${s.spanId}-${i}`, ...(s.parentSpanId ? { parentSpanId: `${s.parentSpanId}-${i}` } : {}),
      }))).traces[0]!;
    });
    expect(() => learn(runs)).toThrow(/a subagent made the other calls.*record runs that start that agent directly/);
    expect(() => reviewWorkflow(runs.slice(0, 4), runs.slice(4), config, { tool: "write" }, () => {})).toThrow(/Only a subagent called the tool after --require-outcome/);
  });

  it("counts an action that a subagent repeats", () => {
    const contract = learn(load("ai-sdk-6-subagent", "good"));
    const traces = load("ai-sdk-6-subagent", "good");
    const steps = traces[2]!.steps;
    const refund = steps.find(step => step.canonicalToolKey === "refunds_create")!;
    const inner = steps.find(step => step.agentScopeId !== "root")!;
    steps.push({ ...refund, stepIndex: steps.length, spanId: "again", agentScopeId: inner.agentScopeId });
    expect(checkTracesAgainstContract(traces, contract, { config }).outcomes).toMatchObject({ succeeded: 4, failed: 1, reasons: { outcome_duplicate: 1 } });
  });

  it("still separates a subagent, whether a tool or the agent itself started it", () => {
    expect(scopes([agent("main", null), toolSpan("ask_expert", "main"), agent("expert", "ask_expert"), model("chat", "expert"), toolSpan("search", "expert"), toolSpan("write", "main")]))
      .toEqual({ ask_expert: "root", write: "root", search: "ask_expert" });
    expect(scopes([agent("main", null), model("chat", "main"), toolSpan("read", "main"), agent("helper", "main"), toolSpan("search", "helper")]))
      .toEqual({ read: "root", search: "helper" });
  });

  it("keeps token totals once when an agent span repeats those of its model calls", () => {
    const usage = { "gen_ai.request.model": "m" };
    const withModel = parse([span("a", null, { "gen_ai.operation.name": "invoke_agent", ...usage }), model("chat", "a")]).traces[0]!;
    expect(withModel.totals.llmTurns).toBe(1);
    const alone = parse([span("a", null, { "gen_ai.operation.name": "invoke_agent", ...usage })]).traces[0]!;
    expect(alone.totals.llmTurns).toBe(1);
  });

  it("does not count an agent definition as a run", () => {
    expect(parse([span("made", null, { "gen_ai.operation.name": "create_agent" })]).traces).toEqual([]);
  });
});

describe("requests that are not tool calls", () => {
  const history = (result: string) => ({ "pydantic_ai.all_messages": [{ role: "user", parts: [{ type: "tool_call_response", id: "id_write", name: "write", result }] }] });
  const run = (extra: Record<string, unknown>, modelExtra = {}) => parse([
    span("agent", null, { "gen_ai.operation.name": "invoke_agent", ...extra }),
    model("chat", "agent", asks("read")), toolSpan("read", "agent", { "gen_ai.tool.call.id": "id_read" }),
    model("chat2", "agent", asks("write", "final_result"), modelExtra),
  ]).traces[0]!;

  it("drops PydanticAI's structured answer and calls that it says it never ran", () => {
    const outputTools = { model_request_parameters: { output_tools: [{ name: "final_result" }] } };
    expect(calls(run(history("Tool not executed - a final result was already processed."), outputTools))).toEqual(["read"]);
  });

  it("keeps a requested call with no span when nothing says it did not run", () => {
    expect(calls(run({}))).toEqual(["read", "write", "final_result"]);
    expect(calls(run(history("done")))).toEqual(["read", "write", "final_result"]);
  });
});

describe("start times cut to a millisecond", () => {
  const at = (s: ReturnType<typeof span>, start: string, end: string) => ({ ...s, startTimeUnixNano: `1764583200${start}`, endTimeUnixNano: `1764583200${end}` });
  const answered = { "gen_ai.input.messages": [{ role: "user", parts: [{ type: "tool_call_response", id: "id_read", response: { ok: true } }] }] };
  const timed = (writeStart: string, input: Record<string, unknown>) => {
    const steps = parse([
      at(agent("agent", null), "000000000", "009000000"), at(model("chat", "agent", asks("read")), "000000000", "000100000"),
      at(toolSpan("read", "agent", { "gen_ai.tool.call.id": "id_read" }), "001000000", "001400000"),
      at(model("chat2", "agent", asks("write"), input), "001000000", "001200000"),
      at(toolSpan("write", "agent", { "gen_ai.tool.call.id": "id_write" }), writeStart, "001900000"),
    ]).traces[0]!.steps;
    return steps.find(step => step.canonicalToolKey === "write")!.startedAt;
  };

  it("places a call after a result that the model had already read", () => {
    expect(timed("001000000", answered)).toBe("2025-12-01T10:00:00.001400000Z");
  });

  it("keeps the recorded time without that proof, or when the clock was precise", () => {
    expect(timed("001000000", {})).toBe("2025-12-01T10:00:00.001Z");
    expect(timed("001100000", answered)).toBe("2025-12-01T10:00:00.001100000Z");
  });
});

describe("framework payload wrappers", () => {
  it("reads Python literals only when they are plain data", () => {
    expect(parsePythonLiteral(`{'ok': True, 'none': None, 'n': [1, -2.5, 3e2], "q": 'it\\'s', 't': (1,), 'u': '\\u00e9'}`)?.value)
      .toEqual({ ok: true, none: null, n: [1, -2.5, 300], q: "it's", t: [1], u: "é" });
    expect(parsePythonLiteral("{'id': 12345678901234567890}")?.value).toEqual({ id: "12345678901234567890" });
    for (const text of ["{'a': datetime(2026, 1, 1)}", "{'a': <Order 1>}", "{'a': 1", "{'a': 1} extra", "{'a': nope}", "{'a': 1.2.3}", "[".repeat(200_000)]) {
      expect(parsePythonLiteral(text)).toBeUndefined();
    }
  });

  it("unwraps only the shapes that frameworks write", () => {
    expect(unwrapToolInput({ args: [], kwargs: { id: 1 } })).toEqual({ id: 1 });
    expect(unwrapToolInput({ input: "{'id': 'A'}" })).toEqual({ id: "A" });
    for (const own of [{ args: ["A"], kwargs: {} }, { kwargs: { id: 1 }, other: 2 }, { input: "plain text" }]) expect(unwrapToolInput(own)).toBe(own);

    const message = { type: "tool", content: '{"ok": true}', tool_call_id: "c1", status: "success" };
    expect(unwrapToolOutput({ output: message })).toEqual({ value: { ok: true }, isError: false });
    expect(unwrapToolOutput({ ...message, content: "Error: down", status: "error" })).toEqual({ value: "Error: down", isError: true });
    expect(unwrapToolOutput({ output: { ok: true }, kwargs: { name: "read", color: "green" } })).toEqual({ value: { ok: true }, isError: false });
    for (const own of [{ output: { ok: true } }, { type: "tool", content: "a drill" }, { output: "done", id: 7 }]) {
      expect(unwrapToolOutput(own)).toEqual({ value: own, isError: false });
    }
  });

  it("names the trace when a payload is nested too deeply, instead of overflowing the stack", () => {
    const deep = (open: string, close: string) => open.repeat(200_000) + "1" + close.repeat(200_000);
    for (const value of [deep('{"output":', "}"), deep('{"messages":[', "]}")]) {
      expect(() => parse([agent("a", null), toolSpan("read", "a", { "gen_ai.tool.call.result": value })])).toThrow(/nested/);
      expect(() => parse([span("a", null, { "gen_ai.operation.name": "invoke_agent", "output.value": value }), toolSpan("read", "a")])).toThrow(/nested/);
    }
  });

  it("uses tool.parameters as arguments unless it holds the tool's schema", () => {
    const args = (attributes: Record<string, unknown>) =>
      parse([span("r", null, {}), span("t", "r", { "openinference.span.kind": "TOOL", "tool.name": "read", "output.value": { ok: true }, ...attributes })]).traces[0]!.steps[0]!.input;
    expect(args({ "tool.parameters": { id: "A" } })).toEqual({ id: "A" });
    expect(args({ "tool.parameters": { type: "object", properties: { id: { type: "string" } } }, "input.value": { id: "A" } })).toEqual({ id: "A" });
    expect(args({ "tool.parameters": { id: { type: "string" } }, "input.value": { id: "A" } })).toEqual({ id: "A" });
    // OpenInference's @tracer.tool on a function without type hints, and on one without arguments.
    expect(args({ "tool.parameters": { type: "object", title: "read", properties: { id: {} }, required: ["id"] }, "input.value": { id: "A" } })).toEqual({ id: "A" });
    expect(args({ "tool.parameters": { type: "object", title: "read", properties: {} }, "input.value": {} })).toEqual({});
    // An argument may have a field called "type" without being a schema.
    expect(args({ "tool.parameters": { event: { type: "refund", id: "A" } } })).toEqual({ event: { type: "refund", id: "A" } });
  });

  it("counts records in a file that match no supported format", () => {
    const good = fixture("ai-sdk-6").good;
    expect(parseTraceText(jsonl([...good, { hello: 1 }, { hello: 2 }]), config).unrecognizedRecords).toBe(2);
    expect(parseTraceText(jsonl(good), config).unrecognizedRecords).toBeUndefined();
  });
});
