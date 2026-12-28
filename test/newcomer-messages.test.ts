import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { createTraceRecorder } from "../src/sdk/recorder.js";

// Synthetic parcels. What a person sees who uses habaki for the first time.
type Call = [tool: string, input: object, output: unknown, startOffsetMs?: number];
let dir: string;
let output: string[];
const at = (name: string) => path.join(dir, name);

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "habaki-newcomer-"));
  output = [];
  for (const stream of ["log", "error"] as const) vi.spyOn(console, stream).mockImplementation(line => { output.push(String(line)); });
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const parcel = (n: number, text: boolean): Call[] => [
  ["find_parcel", { tracking: `PKG${n}` }, text ? `Found parcel (id: prc_7${n}x4)` : { parcel_id: `prc_7${n}x4`, depot: `D${n}` }],
  ["list_slots", { depot: `D${n}` }, { slots: ["tue", "wed"] }],
  ["book_delivery", { parcel_id: `prc_7${n}x4` }, { status: "confirmed" }],
];
async function save(name: string, edit: (calls: Call[], n: number) => Call[] = calls => calls, text = false): Promise<string> {
  const recorder = createTraceRecorder();
  for (const n of [1, 2, 3, 4, 5]) {
    const run = recorder.case(`t${n}`, { input: { tracking: `PKG${n}` } });
    for (const [tool, input, reply, startOffsetMs] of edit(parcel(n, text), n)) run.tool(tool, input, reply, startOffsetMs === undefined ? undefined : { startOffsetMs, durationMs: 50 });
    run.finish();
  }
  await recorder.writeFile(at(name));
  return at(name);
}
async function run(...args: string[]): Promise<string> {
  output = [];
  await runCli(args);
  return output.join("\n");
}
const learn = async (text = false) =>
  run("protect", "--check-lookup", "--file", await save("good.json", undefined, text), "--out", at("review"), "--approve", "--success-path", "$.status", "--success-equals", "confirmed");
const check = async (file: string) => run("check", "--contract", at("review/contract.json"), "--file", file, "--offline", "--no-config");

it("says what it needs to know about a reply, and how to be asked", async () => {
  const out = await run("protect", "--check-lookup", "--file", await save("good.json"));
  expect(out).toContain("habaki needs to know which reply means that the action worked. One field, such as a status, has the same word in every run.");
  expect(out).toContain("Run this in a terminal, and habaki asks you. Or add --show-names");
});

it("doesn't tell someone who uses the recorder to run capture", async () => {
  const out = await learn();
  expect(out).toContain("Run your evals as before, and save the runs as candidate.jsonl");
  expect(out).not.toContain("habaki capture");
});

it("names the last call that worked when the action is missing", async () => {
  await learn();
  const out = await check(await save("new.json", (calls, n) => n === 2 ? calls.slice(0, 2) : calls));
  expect(out).toContain("missing tool dispatch after list_slots, and wait");
});

it("mentions shared state for an ID in a text only if it came from another run", async () => {
  await learn(true);
  const send = (id: string) => (calls: Call[], n: number): Call[] => n === 2 ? [calls[0]!, calls[1]!, ["book_delivery", { parcel_id: id }, { status: "confirmed" }]] : calls;
  const invented = await check(await save("invented.json", send("prc_9zz9"), true));
  expect(invented).toContain("If the model wrote the value itself, tell it to copy the one that the lookup returned.");
  expect(invented).not.toContain("state shared between runs");
  expect(await check(await save("mixed.json", send("prc_71x4"), true))).toContain("Check for state shared between runs.");
});

it("covers a model that asks for the lookup and the action at once", async () => {
  await learn();
  const together = (calls: Call[], n: number): Call[] => n === 2 ? [[...calls[2]!.slice(0, 3), 0] as Call, [...calls[0]!.slice(0, 3), 10] as Call, [...calls[1]!.slice(0, 3), 200] as Call] : calls;
  expect(await check(await save("new.json", together))).toContain("If the model asked for both in one turn, give it the lookup's result first");
});
