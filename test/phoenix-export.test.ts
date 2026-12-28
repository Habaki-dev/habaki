import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseTraceText } from "../src/ingest/file.js";
import { emptyConfig } from "../src/config.js";
import { useAgents } from "./support/agent-table.js";

/* The wrappers that Phoenix puts around its spans. test/framework-traces.test.ts reads recordings from the real tool. All data is synthetic. */
const { at, run } = useAgents();

const hex = (value: string, length: number) => Buffer.from(value).toString("hex").padStart(length, "0");
const cursor = (row: number) => Buffer.from(`Span:${row}`).toString("base64");
const time = (n: number, ms: number) => new Date(Date.UTC(2026, 0, 1, 0, n) + ms).toISOString().replace("Z", "000+00:00");
const span = (n: number, k: number, name: string, kind: string, attributes: Record<string, unknown>) => ({
  id: cursor(n * 10 + k), name, context: { trace_id: hex(`run${n}`, 32), span_id: hex(`${n}-${k}`, 16) }, span_kind: kind,
  parent_id: k ? hex(`${n}-0`, 16) : null, start_time: time(n, k * 100), end_time: time(n, k ? k * 100 + 50 : 5000), status_code: "OK", status_message: "", attributes, events: [],
});
const spansOf = (n: number, charge = `ch_a${n}7`) => [
  span(n, 0, "agent", "AGENT", { "input.value": JSON.stringify({ order: `o${n}` }) }),
  span(n, 1, "find_charge", "TOOL", { "tool.name": "find_charge", "input.value": JSON.stringify({ order: `o${n}` }), "output.value": JSON.stringify({ charge_id: `ch_a${n}7` }) }),
  span(n, 2, "create_refund", "TOOL", { "tool.name": "create_refund", "input.value": JSON.stringify({ charge_id: charge }), "output.value": '{"ok":true}' }),
];
const runs = [1, 2, 3, 4, 5];
const all = runs.flatMap(n => spansOf(n)).reverse();
const page = (from: number, to: number) => ({ data: all.slice(from, to), next_cursor: all[to]?.id ?? null });
const lines = (records: unknown[]) => records.map(record => JSON.stringify(record)).join("\n");
const learn = (text: string) => { writeFileSync(at("good.json"), text); return run("protect", "--check-lookup", "--file", at("good.json"), "--out", at("rule"), "--approve"); };
const read = (value: unknown) => parseTraceText(JSON.stringify(value), emptyConfig(), { strictEvaluation: true }).traces;

describe("a file from Phoenix", () => {
  it.each<[string, string]>([
    ["pages, one on each line", lines([page(0, 7), page(7, 14), page(14, 15)])],
    ["pages in another order", lines([page(14, 15), page(0, 7), page(7, 14)])],
    ["pages in one list", JSON.stringify([page(0, 7), page(7, 15)])],
    ["one page", JSON.stringify(page(0, 15))],
    ["a list of spans", JSON.stringify(all)],
    ["spans, one on each line", lines(all)],
    ["the same span in two pages", lines([page(0, 7), page(7, 15), { data: all.slice(3, 9), next_cursor: null }])],
    ["whole runs, as px writes them", JSON.stringify(runs.map(n => ({ traceId: hex(`run${n}`, 32), spans: spansOf(n) })))],
  ])("is read: %s", async (_, text) => {
    const { code, out } = await learn(text);
    expect(code, out).toBe(0);
    expect(out).toContain('matched "charge_id" to earlier find_charge');
    writeFileSync(at("bad.json"), JSON.stringify(spansOf(6, "ch_a17")));
    expect((await run("check", "--contract", `${at("rule")}/contract.json`, "--file", at("bad.json"), "--offline", "--no-config")).code).toBe(1);
  });

  it.each<[string, unknown[]]>([
    ["the last page", [page(0, 7)]],
    ["a page in the middle", [page(0, 5), page(10, 15)]],
  ])("is refused by protect and check without %s", async (_, pages) => {
    const refused = await learn(lines(pages));
    expect(refused.code).toBe(1);
    expect(refused.out).toMatch(/next_cursor|page/);
    expect(refused.out).not.toContain("ch_a");
    expect((await learn(JSON.stringify(all))).code).toBe(0);
    writeFileSync(at("cut.json"), lines(pages));
    const checked = await run("check", "--contract", `${at("rule")}/contract.json`, "--file", at("cut.json"), "--offline", "--no-config");
    expect(checked.code).not.toBe(0);
    expect(checked.out).toContain("docs/traces/openinference.md");
  });

  it("with no spans is no pass", async () => {
    expect((await learn(JSON.stringify(all))).code).toBe(0);
    writeFileSync(at("empty.json"), JSON.stringify({ data: [], next_cursor: null }));
    expect((await run("check", "--contract", `${at("rule")}/contract.json`, "--file", at("empty.json"), "--offline", "--no-config")).code).not.toBe(0);
  });

  it("keeps two calls that look the same", () => {
    const [root, lookup, refund] = spansOf(1);
    const again = { ...refund!, id: cursor(99), context: { ...refund!.context, span_id: hex("1-9", 16) } };
    expect(read([root, lookup, refund, again])[0]!.steps.filter(step => step.canonicalToolKey === "create_refund")).toHaveLength(2);
  });

  it("puts arguments back together that Phoenix took apart", () => {
    const [root] = spansOf(1);
    const call = span(1, 1, "create_refund", "TOOL", { "tool.name": "create_refund", "tool.parameters.charge_id": "ch_a17", "tool.parameters.items.0.sku": "s1", "tool.parameters.items.1.sku": "s2", "output.value": '{"ok":true}' });
    expect(read([root, call])[0]!.steps[0]!.input).toEqual({ charge_id: "ch_a17", items: [{ sku: "s1" }, { sku: "s2" }] });
  });

  it("says what is wrong when somebody took runs out of the pages", async () => {
    const without = (kept: ReturnType<typeof page>, n: number) => ({ ...kept, data: kept.data.filter(one => one.context.trace_id !== hex(`run${n}`, 32)) });
    // The cursor of the first page names a span of run 3.
    const { code, out } = await learn(lines([without(page(0, 7), 3), without(page(7, 15), 3)]));
    expect(code).toBe(1);
    expect(out).toContain("If you took runs out of the pages, tag the runs or save each job by itself instead.");
  });

  /** A call that lost its link to the run. */
  const loose = (n: number, call: ReturnType<typeof span>) => ({ ...call, parent_id: null, context: { ...call.context, trace_id: hex(`loose${n}`, 32) } });
  const PIECES = "single tool calls with nothing around them";
  it("says so when a run was stored in pieces", async () => {
    const { code, out } = await learn(JSON.stringify([...all, ...[6, 7, 8].map(n => loose(n, spansOf(n)[1]!))]));
    expect(code).toBe(1);
    expect(out).toContain(`3 of the 8 runs are ${PIECES}`);
  });
  it("says so when every call of every run is a trace of its own", async () => {
    const { code, out } = await learn(JSON.stringify(runs.flatMap(n => spansOf(n).map((one, k) => (k ? loose(n * 10 + k, one) : one)))));
    expect(code).toBe(1);
    expect(out).toContain(`of the 15 runs are ${PIECES}`);
  });
  it("doesn't take a whole run that only looked something up for a piece", async () => {
    const { code, out } = await learn(JSON.stringify([...all, ...[6, 7, 8].flatMap(n => spansOf(n).slice(0, 2))]));
    expect(code).toBe(1);
    expect(out).toContain("never called the tool");
    expect(out).not.toContain("nothing around");
  });
});
