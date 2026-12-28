import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkTracesAgainstContract } from "../src/analyze/check.js";
import { detectSecretOrPiiKinds } from "../src/analyze/redact.js";
import { startOtlpLoopbackReceiver } from "../src/capture/otlp-server.js";
import { runCli } from "../src/cli.js";
import { emptyConfig } from "../src/config.js";
import { parseJson } from "../src/ingest/exact-json.js";
import { parseTraceText } from "../src/ingest/file.js";
import { reviewWorkflow } from "../src/protect/review.js";

/*
 * JavaScript rounds a number above 2^53, so two long IDs that differ in the last digits become one. IDs on Discord and X
 * are that long. An agent that uses the wrong one has to fail, in every format in which a trace can hold a bare number,
 * and an agent that uses the right one has to pass.
 *
 * All data is synthetic.
 */

/** `member` and `granted` are written into the trace as they are here, so "118...999" is a number and "\"118...999\"" a text. */
interface Run { n: number; member: string; granted: string; input?: string }

const hex = (n: number, length: number) => n.toString(16).padStart(length, "0");
const at = (n: number, ms: number) => new Date(1764583200000 + n * 10_000 + ms).toISOString();
const nanos = (n: number, ms: number) => String(BigInt(1764583200000 + n * 10_000 + ms) * 1_000_000n);
const inputOf = ({ n, input }: Run) => input ?? `{"user":"user${n}"}`;

function otlp(runs: Run[], asText: (json: string) => string): string {
  const span = (run: Run, k: number, name: string, attributes: string) => `{"traceId":"${hex(run.n, 32)}","spanId":"${hex(run.n * 10 + k, 16)}",${k > 1 ? `"parentSpanId":"${hex(run.n * 10 + 1, 16)}",` : ""}` +
    `"name":"${name}","startTimeUnixNano":"${nanos(run.n, k * 100)}","endTimeUnixNano":"${nanos(run.n, k > 1 ? k * 100 + 50 : 900)}","attributes":[${attributes}]}`;
  const text = (key: string, value: string) => `{"key":"${key}","value":{"stringValue":${JSON.stringify(value)}}}`;
  const tool = (run: Run, k: number, name: string, input: string, output: string) => span(run, k, `execute_tool ${name}`, [
    text("gen_ai.operation.name", "execute_tool"), text("gen_ai.tool.name", name), text("gen_ai.tool.call.arguments", asText(input)), text("gen_ai.tool.call.result", asText(output))].join());
  return `{"resourceSpans":[{"scopeSpans":[{"spans":[${runs.flatMap(run => [
    span(run, 1, "agent", `${text("input.value", inputOf(run))},{"key":"tag.tags","value":{"arrayValue":{"values":[{"stringValue":"case:t${run.n}"}]}}}`),
    tool(run, 2, "member_find", `{"name":"user${run.n}"}`, `{"member_id":${run.member}}`),
    tool(run, 3, "role_grant", `{"member_id":${run.granted},"role":"mod"}`, `{"ok":true}`),
  ]).join()}]}]}]}`;
}

/** Traces in Langfuse's shape, with real JSON objects for the inputs and outputs. */
const observations = (runs: Run[]): string[] => runs.map(run => {
  const step = (k: number, type: string, name: string, input: string, output: string) => `{"id":"o${run.n}-${k}","traceId":"trace-${run.n}","type":"${type}","name":"${name}",${k > 1 ? `"parentObservationId":"o${run.n}-1",` : '"isRootObservation":true,'}` +
    `"startTime":"${at(run.n, k * 100)}","endTime":"${at(run.n, k > 1 ? k * 100 + 50 : 900)}","input":${input},"output":${output}}`;
  return `{"traceId":"trace-${run.n}","name":"agent","tags":["case:t${run.n}"],"input":${inputOf(run)},"observations":[${[
    step(1, "AGENT", "agent", inputOf(run), '"Done."'),
    step(2, "TOOL", "member_find", `{"name":"user${run.n}"}`, `{"member_id":${run.member}}`),
    step(3, "TOOL", "role_grant", `{"member_id":${run.granted},"role":"mod"}`, `{"ok":true}`),
  ].join()}]}`;
});

const formats: Record<string, (runs: Run[]) => string> = {
  "OpenTelemetry, with JSON text": runs => otlp(runs, json => json),
  "OpenTelemetry, with a tool result in MCP's form": runs => otlp(runs, json => json.includes('"member_id"') && !json.includes("role") ? JSON.stringify({ content: [{ type: "text", text: json }] }) : json),
  "OpenTelemetry, with Python text": runs => otlp(runs, json => json.replaceAll('"', "'").replaceAll("true", "True")),
  "JSON objects": runs => `[${observations(runs).join()}]`,
  "one JSON object per line": runs => observations(runs).join("\n"),
};

const RIGHT = "1187654321098765999";
/** What JavaScript makes of it. */
const ROUNDED = "1187654321098766000";
const ID = (n: number) => `11876543210${n}8765431`;

let dir: string;
let output: string[];
async function run(...argv: string[]): Promise<{ code: number; out: string }> {
  output = [];
  return { code: await runCli(argv), out: output.join("\n") };
}
function save(name: string, text: string): string {
  writeFileSync(join(dir, name), text);
  return join(dir, name);
}
const goodRuns = (id: (n: number) => string, input?: (n: number) => string): Run[] =>
  [1, 2, 3, 4, 5].map(n => ({ n, member: id(n), granted: id(n), ...(input ? { input: input(n) } : {}) }));
async function learn(text: string) {
  const learned = await run("protect", "--check-lookup", "--file", save("good.json", text), "--out", join(dir, "rule"), "--approve");
  expect(learned.code, learned.out).toBe(0);
  return learned.out;
}
const check = (text: string) => run("check", "--contract", join(dir, "rule", "contract.json"), "--file", save("new.json", text), "--offline", "--no-config");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "habaki-long-"));
  output = [];
  for (const method of ["log", "error", "warn"] as const) vi.spyOn(console, method).mockImplementation((...line) => void output.push(line.join(" ")));
  vi.spyOn(process.stdout, "write").mockImplementation(chunk => { output.push(String(chunk)); return true; });
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe.each(Object.entries(formats))("a long ID as a number: %s", (_, write) => {
  it("passes the right one and fails one that differs in the last digits", async () => {
    await learn(write(goodRuns(ID)));
    const right = await check(write([{ n: 6, member: RIGHT, granted: RIGHT }]));
    expect(right.code, right.out).toBe(0);
    for (const wrong of ["1187654321098766001", "1187654321098765998", "1187654321098765000"]) {
      const { code, out } = await check(write([{ n: 6, member: RIGHT, granted: wrong }]));
      expect(code).toBe(1);
      expect(out).toContain('role_grant got the wrong "member_id"');
      expect(out).not.toContain(wrong);
    }
  });

  it("can't tell when one side was rounded, and passes a number for the same text", async () => {
    await learn(write(goodRuns(ID)));
    for (const [member, granted] of [[RIGHT, ROUNDED], [ROUNDED, RIGHT], [`"${RIGHT}"`, ROUNDED]] as const) {
      const { code, out } = await check(write([{ n: 6, member, granted }]));
      expect(code).toBe(1);
      expect(out).toContain("Can't tell");
      expect(out).toContain("a long number that looks rounded");
    }
    for (const [member, granted] of [[RIGHT, `"${RIGHT}"`], [`"${RIGHT}"`, RIGHT], [ROUNDED, ROUNDED]] as const) {
      const { code, out } = await check(write([{ n: 6, member, granted }]));
      expect(code, out).toBe(0);
    }
  });
});

describe("agents with long IDs that are right", () => {
  const write = formats["JSON objects"]!;

  it("pass when some IDs are short enough for JavaScript and others aren't", async () => {
    await learn(write(goodRuns(n => n % 2 ? ID(n) : `70${n}`)));
    const { code, out } = await check(write([{ n: 6, member: "706", granted: "706" }, { n: 7, member: RIGHT, granted: RIGHT }, { n: 8, member: "9007199254740993", granted: "9007199254740993" }]));
    expect(code, out).toBe(0);
  });

  it("pass when the ID looks like a card number of 19 digits", async () => {
    const card = "4000006200000000006";
    expect(detectSecretOrPiiKinds(`Card ${card}`)).toEqual(["credit_card"]);
    await learn(write(goodRuns(ID)));
    const { code, out } = await check(write([{ n: 6, member: card, granted: card }]));
    expect(code, out).toBe(0);
    // One inside a text is still found.
    expect(detectSecretOrPiiKinds(`Card ${card}`)).toEqual(["credit_card"]);
  });

  it("pass when the input has the ID, and fail for its neighbor", async () => {
    const input = (id: string) => `{"member_id":${id}}`;
    const run = (id: string, granted = id): Run => ({ n: 6, member: id, granted, input: input(id) });
    await learn(write(goodRuns(ID, n => input(ID(n)))));
    expect((await check(write([run(RIGHT)]))).code).toBe(0);
    expect((await check(write([run(RIGHT, "1187654321098766001")]))).code).toBe(1);
  });
});

/** The action replies with the record as it is now, and only its new owner shows that the action worked. */
it("fails when the reply shows another long ID than the agent sent, and passes a reply that is only rounded", async () => {
  const assigned = (n: number, owner: string, shown = owner) => {
    const step = (k: number, type: string, name: string, input: string, output: string) => `{"id":"o${n}-${k}","traceId":"t${n}","type":"${type}","name":"${name}",${k > 1 ? `"parentObservationId":"o${n}-1",` : '"isRootObservation":true,'}` +
      `"startTime":"${at(n, k * 100)}","endTime":"${at(n, k > 1 ? k * 100 + 50 : 900)}","input":${input},"output":${output}}`;
    return `{"traceId":"t${n}","name":"agent","tags":["case:t${n}"],"input":{"user":"u${n}"},"observations":[${[
      step(1, "AGENT", "agent", `{"user":"u${n}"}`, '"Done."'),
      step(2, "TOOL", "find_ticket", `{"q":"u${n}"}`, `{"ticket_id":"TK-90${n}","assignee_id":5${n}}`),
      step(3, "TOOL", "find_owner", `{"name":"u${n}"}`, `{"owner_id":${owner}}`),
      step(4, "TOOL", "assign_ticket", `{"ticket_id":"TK-90${n}","assignee_id":${owner}}`, `{"ticket":{"ticket_id":"TK-90${n}","assignee_id":${shown}}}`),
    ].join()}]}`;
  };
  await learn(`[${[1, 2, 3, 4, 5].map(n => assigned(n, ID(n))).join()}]`);
  for (const shown of [RIGHT, `"${RIGHT}"`, ROUNDED]) {
    const { code, out } = await check(`[${assigned(6, RIGHT, shown)}]`);
    expect(code, out).toBe(0);
  }
  const { code, out } = await check(`[${assigned(6, RIGHT, "1187654321098766001")}]`);
  expect(code).toBe(1);
  expect(out).toContain("returned another value than the agent sent");
});

/** The recordings from real frameworks, with a bare long number for each charge ID. JavaScript rounds the five to one. */
describe("traces recorded from real agent frameworks, with long numbers", () => {
  const folder = join(import.meta.dirname, "fixtures/frameworks");
  const { setups } = JSON.parse(readFileSync(join(folder, "generate/setups.json"), "utf8")) as { setups: Record<string, { limit?: string }> };
  const charges = ["ch_synth_7f31", "ch_synth_2b90", "ch_synth_c4d8", "ch_synth_91ae", "ch_synth_e602"];

  it.each(Object.keys(setups).filter(name => !setups[name]!.limit))("%s: learns the rule and catches a neighboring ID", name => {
    const fixture = JSON.parse(gunzipSync(readFileSync(join(folder, `${name}.json.gz`))).toString("utf8")) as Record<string, unknown[]>;
    const load = (mode: string) => {
      const text = charges.reduce((all, charge, i) => all.replace(new RegExp(`(\\\\*["'])${charge}\\1`, "g"), `118765432109876599${i + 1}`),
        fixture[mode]!.map(record => JSON.stringify(record)).join("\n"));
      return parseTraceText(text, emptyConfig(), { strictEvaluation: true }).traces;
    };
    const good = load("good");
    const contract = reviewWorkflow(good.slice(0, 4), good.slice(4), emptyConfig(), {}, () => {});
    expect(checkTracesAgainstContract(good, contract, { config: emptyConfig() }).passed).toBe(true);
    const { outcomes } = checkTracesAgainstContract(load("candidate"), contract, { config: emptyConfig() });
    expect(outcomes!.reasons).toEqual({ outcome_duplicate: 1, outcome_missing: 1, write_precondition_uncorrelated: 1 });
  });
});

/** Sessions of coding agents. "@1" to "@9" are times in nanoseconds and "@id" is the long ID, all written as bare numbers. */
describe("sessions of coding agents", () => {
  const text = `{"id":${RIGHT}}`;
  const sessions: Record<string, object[]> = {
    "Claude Code": [
      { type: "user", sessionId: "s", uuid: "u1", timestamp: "@1", message: { role: "user", content: "Hi" } },
      { type: "assistant", sessionId: "s", uuid: "a1", timestamp: "@2", message: { id: "m1", role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "tool_use", id: "c1", name: "get_member", input: { id: "@id" } }] } },
      { type: "user", sessionId: "s", uuid: "u2", timestamp: "@3", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: text }] } },
    ],
    "Codex": [
      { timestamp: "@1", type: "session_meta", payload: { id: "s", cwd: "/w" } },
      { timestamp: "@1", type: "event_msg", payload: { type: "user_message", message: "Hi" } },
      { timestamp: "@2", type: "response_item", payload: { type: "function_call", call_id: "c1", name: "get_member", arguments: text } },
      { timestamp: "@3", type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: text } },
    ],
    "Gemini CLI": [{ sessionId: "s", projectHash: "p", startTime: "@1", lastUpdated: "@3", messages: [
      { type: "user", content: "Hi", timestamp: "@1" },
      { type: "gemini", model: "gemini-2.5-pro", timestamp: "@2", content: "", toolCalls: [{ id: "c1", name: "get_member", args: { id: "@id" }, status: "success", timestamp: "@2", completedAt: "@3", result: [{ functionResponse: { response: { id: "@id" } } }] }] },
    ] }],
    "Factory Droid": [
      { type: "session_start", id: "s", title: "Hi", cwd: "/w", version: 3 },
      { type: "message", id: "m1", seq: 1, timestamp: "@1", message: { role: "user", content: [{ type: "text", text: "Hi" }] } },
      { type: "message", id: "m2", seq: 2, timestamp: "@2", message: { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "get_member", input: { id: "@id" } }] } },
      { type: "message", id: "m3", seq: 3, timestamp: "@3", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: text }] } },
    ],
    "Antigravity": [
      { step_index: 0, type: "USER_INPUT", source: "USER", status: "DONE", created_at: "@1", content: "Hi" },
      { step_index: 1, type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE", created_at: "@2", tool_calls: [{ name: "get_member", args: { id: "@id" } }] },
      { step_index: 2, type: "GENERIC", source: "MODEL", status: "DONE", created_at: "@3", content: text },
    ],
    "Cursor": [{ composerId: "s", name: "Hi", createdAt: "@1", lastUpdatedAt: "@3", conversation: [
      { bubbleId: "b1", type: 1, text: "Hi", createdAt: "@1" },
      { bubbleId: "b2", type: 2, createdAt: "@2", toolFormerData: { toolCallId: "c1", name: "get_member", params: text, result: text, status: "completed", startedAt: "@2", completedAt: "@3" } },
    ] }],
    "OpenCode": [{ info: { id: "s", title: "Hi", directory: "/w", time: { created: "@1", updated: "@3" } }, messages: [
      { info: { id: "m1", role: "user", time: { created: "@1" } }, parts: [{ id: "p1", type: "text", text: "Hi" }] },
      { info: { id: "m2", role: "assistant", time: { created: "@2", completed: "@3" } }, parts: [{ id: "p2", type: "tool", callID: "c1", tool: "get_member", state: { status: "completed", input: { id: "@id" }, output: text, time: { start: "@2", end: "@3" } } }] },
    ] }],
  };

  it.each(Object.entries(sessions))("%s: keeps every digit of an ID, and reads times in nanoseconds", (_, records) => {
    const lines = records.map(record => JSON.stringify(record).replaceAll('"@id"', RIGHT).replace(/"@(\d)"/g, (_, n: string) => `176458320${n}000000000`)).join("\n");
    const { traces } = parseTraceText(lines, emptyConfig());
    expect(traces).toHaveLength(1);
    const { steps, startedAt } = traces[0]!;
    expect(steps.map(step => [step.input, step.output])).toEqual([[{ id: RIGHT }, { id: RIGHT }]]);
    expect(startedAt).toBe("2025-12-01T10:00:01.000Z");
  });
});

it("capture saves every digit", async () => {
  const receiver = await startOtlpLoopbackReceiver({ outPath: join(dir, "captured.jsonl") });
  try {
    const body = `{"resourceSpans":[{"scopeSpans":[{"spans":[{"traceId":"${hex(1, 32)}","spanId":"${hex(1, 16)}","name":"a","attributes":[{"key":"member_id","value":{"intValue":${RIGHT}}}]}]}]}]}`;
    const reply = await fetch(receiver.tracesEndpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body });
    expect(reply.status).toBe(200);
  } finally {
    await receiver.close();
  }
  expect(readFileSync(join(dir, "captured.jsonl"), "utf8")).toContain(RIGHT);
});

describe("reading JSON", () => {
  it.each([
    ['{"a":1187654321098765999}', { a: "1187654321098765999" }],
    ['[ -1187654321098765999 , 2 ]', ["-1187654321098765999", 2]],
    ['{"a":9007199254740991,"b":9007199254740992}', { a: 9007199254740991, b: "9007199254740992" }],
    ['{"a":1.1234567890123456789,"b":1e18,"c":0.1,"d":12345678901234567.5}', { a: 1.1234567890123457, b: 1e18, c: 0.1, d: 12345678901234568 }],
    ['{"a":"id: 1187654321098765999, next"}', { a: "id: 1187654321098765999, next" }],
    ["1187654321098765999", "1187654321098765999"],
    ['{"1187654321098765999":1}', { "1187654321098765999": 1 }],
  ])("%s", (text, value) => expect(parseJson(text)).toEqual(value));

  it("reports broken JSON as JSON.parse does, and reads what is nested very deep", () => {
    expect(() => parseJson('{"a":1187654321098765999,}')).toThrow(SyntaxError);
    const deep = `${"[".repeat(100_000)}1187654321098765999 ${"]".repeat(100_000)}`;
    expect(Array.isArray(parseJson(deep))).toBe(true);
  });
});
