import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { workState } from "../src/analyze/waits.js";
import { runCli } from "../src/cli.js";
import { isStatusCheckName } from "../src/ingest/tool-names.js";
import { parseContract } from "../src/ir/contract.js";
import { createTraceRecorder } from "../src/sdk/recorder.js";

/*
 * Agents that wait for a slow job by asking for its status again and again. How often they ask depends on the job, so
 * a correct run may ask more or less often than the good runs. A run that acts too early, waits for another job, or
 * repeats a call that changes something still has to fail. Everything goes through the real commands, and wherever a
 * failure prints a setting, a test copies it from the message and checks again.
 *
 * All data is synthetic.
 */
type Call = [name: string, input: Record<string, unknown>, output: unknown, opts?: Record<string, unknown>];
interface Run { input: unknown; calls: Call[] }

let dir: string;
let output: string[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "habaki-waits-"));
  output = [];
  vi.spyOn(console, "log").mockImplementation((...line) => void output.push(line.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...line) => void output.push(line.join(" ")));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const contractFile = () => join(dir, "review", "contract.json");
const readContract = () => JSON.parse(readFileSync(contractFile(), "utf8"));
const editContract = (change: (file: any) => void) => {
  const file = readContract();
  change(file);
  writeFileSync(contractFile(), JSON.stringify(file));
};

async function command(...args: string[]): Promise<{ code: number; text: string }> {
  output.length = 0;
  const code = await runCli(args);
  return { code, text: output.join("\n") };
}

async function save(name: string, runs: Run[]): Promise<string> {
  const recorder = createTraceRecorder({ baseTimeIso: "2026-12-01T10:00:00.000Z" });
  runs.forEach(({ input, calls }, i) => {
    const run = recorder.case(`t${i + 1}`, { input });
    for (const call of calls) run.tool(...call);
    run.finish({ output: "Done." });
  });
  await recorder.writeFile(join(dir, name), { overwrite: true });
  return join(dir, name);
}

async function learn(runs: Run[], flags: string[] = [], policy = ["--no-config"]): Promise<string> {
  rmSync(join(dir, "review"), { recursive: true, force: true });
  const { code, text } = await command("protect", "--check-lookup", "--file", await save("good.json", runs), "--out", join(dir, "review"), "--approve", ...policy, ...flags);
  expect(code, text).toBe(0);
  return text;
}

const check = async (runs: Run[], policy = ["--no-config"]) => command("check", "--contract", contractFile(), "--file", await save("new.json", runs), "--offline", ...policy);
/** What check says about the only run in the file, or "passes". */
const verdict = async (run: Run): Promise<string> => {
  const { code, text } = await check([run]);
  const said = /^ {2}[✗?] case:t1\b +(.*)$/m.exec(text)?.[1] ?? "passes";
  expect(code === 0, text).toBe(said === "passes");
  return said;
};

/** Does what the message says, word for word, and checks the same run again. */
async function follow(run: Run): Promise<{ advice: "settings" | "limit" | "none"; code: number; text: string }> {
  const { code, text } = await check([run]);
  expect(code).toBe(1);
  const settings = /save (\{"version".*\}\}\}) as habaki\.config\.json/.exec(text)?.[1];
  if (settings) {
    writeFileSync(join(dir, "review", "habaki.config.json"), settings);
    return { advice: "settings", ...await check([run], ["--config", join(dir, "review", "habaki.config.json")]) };
  }
  const limit = /set "maxExactRepeats": (\d+) for (\S+) under "tools" in contract\.json/.exec(text);
  if (!limit) return { advice: "none", code, text };
  editContract(file => { file.contracts[0].tools[limit[2]!].maxExactRepeats = Number(limit[1]); });
  return { advice: "limit", ...await check([run]) };
}

interface Options { asks?: string; acts?: string; startsTwice?: boolean }
interface Agent { good: number[]; busy: string; done: string; flags?: string[]; run: (n: number, states: string[], options?: Options) => Run }
const waiting = ({ busy, done }: Pick<Agent, "busy" | "done">, times: number, end = done): string[] => [...Array<string>(Math.max(times - 1, 0)).fill(busy), end];

type Reply = (id: string, state: string, i: number, done: boolean) => unknown;
const percent = (i: number, done: boolean) => done ? 100 : Math.min(5 + i * 3, 95);

/** The action starts the job, and the agent waits until it is done. */
const startThenWait = (tool: string, reply: Reply = (id, state, i, done) => ({ deployment: id, percent: percent(i, done), state })): Agent => ({
  good: [2, 2, 2, 2, 2], busy: "rolling", done: "live",
  run: (n, states, { asks, startsTwice } = {}) => ({ input: { service: `svc${n}` }, calls: [
    ["builds_latest", { service: `svc${n}` }, { service: `svc${n}`, build_id: `build-${n}09` }],
    ...Array.from({ length: startsTwice ? 2 : 1 }, (_, i): Call => ["deploy_start", { service: `svc${n}`, build_id: `build-${n}09` }, { ok: true, deployment: `dep-${n}${i || ""}x` }]),
    ...states.map((state, i): Call => [tool, { deployment: asks ?? `dep-${n}x` }, reply(asks ?? `dep-${n}x`, state, i, state === "live")]),
  ] }),
});

/** The agent starts a job, waits for it, and then acts on the result. */
const startWaitAct = (tool: string, good = [2, 1, 3, 2, 1], reply: Reply = (id, state, i) => ({ build_id: id, state, elapsed_s: 10 * (i + 1) })): Agent => ({
  good, busy: "running", done: "passed", flags: ["--require-outcome", "deploy_release"],
  run: (n, states, { asks, acts, startsTwice } = {}) => ({ input: { branch: `b${n}` }, calls: [
    ["commits_get_latest", { branch: `b${n}` }, { sha: `${n}abcdef12345` }],
    ...Array.from({ length: startsTwice ? 2 : 1 }, (_, i): Call => ["start_build", { sha: `${n}abcdef12345` }, { build_id: `bld-${n}${i || ""}q4` }]),
    ...states.map((state, i): Call => [tool, { build_id: asks ?? `bld-${n}q4` }, reply(asks ?? `bld-${n}q4`, state, i, state === "passed")]),
    ["deploy_release", { build_id: acts ?? `bld-${n}q4` }, { ok: true }],
  ] }),
});

/** Somebody else started the job, and the run's input names it. */
const waitAct = (tool: string, reply: Reply = (id, status, i, done) => ({ job_id: id, status, percent: percent(i, done) })): Agent => ({
  good: [2, 1, 3, 2, 1], busy: "in_progress", done: "completed",
  run: (n, states, { asks, acts } = {}) => ({ input: { job: `job-${n}77` }, calls: [
    ...states.map((state, i): Call => [tool, { job_id: asks ?? `job-${n}77` }, reply(asks ?? `job-${n}77`, state, i, state === "completed")]),
    ["publish_report", { job_id: acts ?? `job-${n}77` }, { ok: true }],
  ] }),
});

const after = {
  "deploy_status": startThenWait("deploy_status"),
  "get_deployment": startThenWait("get_deployment"),
  "wait_for_deployment": startThenWait("wait_for_deployment"),
  "a reply of one word": startThenWait("deploy_status", (_, state) => state),
  "a reply without the ID": startThenWait("deploy_status", (_, state) => ({ state })),
  "a reply with a yes or no field": startThenWait("deploy_status", (id, _, __, done) => ({ deployment: id, finished: done })),
  "a reply with only a percentage": startThenWait("deploy_status", (id, _, i, done) => ({ deployment: id, percent: percent(i, done) })),
  "a reply in MCP form": startThenWait("deploy_status", (id, state) => ({ content: [{ type: "text", text: JSON.stringify({ deployment: id, state }) }] })),
};
const before = {
  "get_build": startWaitAct("get_build"),
  "build_status": startWaitAct("build_status"),
  "query_build": startWaitAct("query_build"),
  "get_build, whose reply leaves the ID out": startWaitAct("get_build", undefined, (_, state) => ({ state })),
  "get_build, with other work in the reply": startWaitAct("get_build", undefined, (id, state) => ({ ok: true, build: { build_id: id, state, steps: [{ name: "lint", state: "passed" }, { name: "deploy", state: "queued" }] } })),
  "get_job, for a job in the input": waitAct("get_job"),
  "check_job, for a job in the input": waitAct("check_job"),
};

/** Rules made with --strict, and those from 1.0.0-rc.1, fail on every repeat. By default a few only warn: test/repeated-lookups.test.ts. */
const strictOnRepeats = () => editContract(file => { delete file.contracts[0].hardInvariants.warnOnRepeatedLookups; });
const learnAgent = (agent: Agent, flags = agent.flags) => learn(agent.good.map((times, i) => agent.run(i + 1, waiting(agent, times))), flags);

describe.each(Object.entries({ ...after, ...before }))("an agent that waits: %s", (_, agent) => {
  it("may ask as often as it takes", async () => {
    await learnAgent(agent);
    for (const times of [1, 2, 4, 40]) expect([times, await verdict(agent.run(9, waiting(agent, times)))]).toEqual([times, "passes"]);
    expect(await verdict(agent.run(9, [...waiting(agent, 4), agent.done]))).toBe("passes");
  });

  it("fails when it keeps asking after the job was done, or starts it twice", async () => {
    await learnAgent(agent);
    strictOnRepeats();
    expect(await verdict(agent.run(9, [...waiting(agent, 2), ...Array<string>(9).fill(agent.done)]))).toMatch(/^Repeated \w+ in a loop$/);
    if (agent.run(9, []).calls.length > 1) expect(await verdict(agent.run(9, waiting(agent, 3), { startsTwice: true }))).not.toBe("passes");
  });

  it("fails when it waits for another job, however often it asks", async () => {
    await learnAgent(agent);
    for (const times of [1, 4]) expect(await verdict(agent.run(9, waiting(agent, times), { asks: "zz-99" }))).not.toBe("passes");
  });
});

describe.each(Object.entries(before))("an agent that waits and then acts: %s", (_, agent) => {
  it.each([
    ["while the job is running", [agent.busy]],
    ["after asking four times while it is running", Array<string>(4).fill(agent.busy)],
    ["after the job failed", [agent.busy, "failed"]],
    ["without asking", []],
  ])("fails when it acts %s", async (__, states) => {
    await learnAgent(agent);
    expect(await verdict(agent.run(9, states))).not.toBe("passes");
  });

  it("fails when it acts on another job", async () => {
    await learnAgent(agent);
    expect(await verdict(agent.run(9, waiting(agent, 4), { acts: "zz-99" }))).not.toBe("passes");
  });
});

describe("what a wait doesn't excuse", () => {
  const agent = before["get_build"];
  const get = (id: string, state: string): Call => ["get_build", { build_id: id }, { build_id: id, state }];
  const start = (id: string): Call => ["start_build", { sha: "9abcdef12345" }, { build_id: id }];
  const run = (...calls: Call[]): Run => ({ input: { branch: "b9" }, calls: [agent.run(9, []).calls[0]!, ...calls, ["deploy_release", { build_id: "bld-9q4" }, { ok: true }]] });

  it("an action that starts before the last answer is in", async () => {
    await learnAgent(agent);
    const at = ([name, input, reply]: Call, startOffsetMs: number, durationMs: number): Call => [name, input, reply, { startOffsetMs, durationMs }];
    const timed = (from: number) => {
      const [commit, ...rest] = run(start("bld-9q4"), get("bld-9q4", "running"), get("bld-9q4", "passed")).calls;
      return { input: { branch: "b9" }, calls: [at(commit!, 0, 10), at(rest[0]!, 20, 10), at(rest[1]!, 40, 10), at(rest[2]!, 60, 100), at(rest[3]!, from, 10)] };
    };
    expect(await verdict(timed(200))).toBe("passes");
    expect(await verdict(timed(100))).toBe("Didn't wait until get_build said that the work was done");
  });

  it.each([[[1, 1, 1, 1, 1]], [[2, 1, 3, 2, 1]]])("a job that ended badly, when the status only says that it ended (good runs asked %j times)", async good => {
    const ci = startWaitAct("get_workflow_run", good, (id, state) => ({ build_id: id, status: state === "running" ? "in_progress" : "completed", conclusion: state === "running" ? null : state === "passed" ? "success" : "failure" }));
    await learnAgent(ci);
    expect(readContract().contracts[0].hardInvariants.waits).toEqual([expect.objectContaining({ donePath: "$.conclusion", doneValues: ["success"] })]);
    expect(await verdict(ci.run(9, waiting(ci, 8)))).toBe("passes");
    expect(await verdict(ci.run(9, ["running"]))).toBe("Didn't wait until get_workflow_run said that the work was done");
    for (const states of [["failed"], ["running", "failed"]]) expect(await verdict(ci.run(9, states))).toBe('Called deploy_release although get_workflow_run replied conclusion: "failure"');
  });

  it("a second job that is still running", async () => {
    const two = (n: number, test: string[]): Run => ({ input: { release: `r${n}` }, calls: [
      ["release_get", { release: `r${n}` }, { release: `r${n}`, build_id: `bld-${n}1`, test_id: `tst-${n}1` }],
      ...["running", "passed"].map((state): Call => ["get_job", { id: `bld-${n}1` }, { id: `bld-${n}1`, state }]),
      ...test.map((state): Call => ["get_job", { id: `tst-${n}1` }, { id: `tst-${n}1`, state }]),
      ["deploy_release", { build_id: `bld-${n}1` }, { ok: true }],
    ] });
    await learn([1, 2, 3, 4, 5].map(n => two(n, ["running", "passed"])), ["--require-outcome", "deploy_release"]);
    expect(await verdict(two(9, ["running", "running", "running", "passed"]))).toBe("passes");
    expect(await verdict(two(9, ["running", "running", "running"]))).not.toBe("passes");
  });

  it.each([
    ["only a clock moves in the reply", (i: number) => ({ id: "TK-9", subject: "Card", fetched_at: `2026-12-01T10:00:0${i}Z`, request_id: `rq-${i}` })],
    ["only a counter moves in the reply", (i: number) => ({ id: "TK-9", subject: "Card", views: i })],
    ["each call returns another record", (i: number) => ({ id: `TK-9${i}`, status: i < 4 ? "pending" : "ready" })],
    ["the reply changes, but the record isn't waiting for anything", (i: number) => ({ id: "TK-9", subject: `Card ${i}` })],
  ])("a lookup in a loop, when %s", async (__, reply) => {
    const ticket = (n: number): Run => ({ input: { ticket: `TK-${n}` }, calls: [["tickets_get", { id: `TK-${n}` }, { id: `TK-${n}`, subject: "Card" }], ["tickets_close", { id: `TK-${n}` }, { ok: true }]] });
    await learn([1, 2, 3, 4, 5].map(ticket));
    strictOnRepeats();
    const [, close] = ticket(9).calls;
    const { code, text } = await check([{ input: { ticket: "TK-9" }, calls: [...[1, 2, 3, 4].map((i): Call => ["tickets_get", { id: "TK-9" }, reply(i)]), close!] }]);
    expect(code).toBe(1);
    expect(text).toMatch(/Repeated tickets_get in a loop|stuck repeating the same tool call/);
  });

  it("a call that changes something, even if its reply looks like a wait and a good run repeated it", async () => {
    const pay = (n: number, states: string[]): Run => ({ input: { order: `A-${n}` }, calls: [
      ["orders_get", { order: `A-${n}` }, { order: `A-${n}`, card: `card_${n}k` }],
      ...states.map((state): Call => ["capture_card", { card: `card_${n}k` }, { card: `card_${n}k`, state }]),
      ["orders_ship", { order: `A-${n}` }, { ok: true }],
    ] });
    await learn([1, 2, 3, 4, 5].map(n => pay(n, n === 2 ? ["pending", "done"] : ["done"])), ["--require-outcome", "orders_ship"]);
    const { text } = await check([pay(9, ["pending", "pending", "pending", "done"])]);
    expect(text).toContain("Repeated capture_card in a loop");
    expect(text).toContain("habaki can't tell whether capture_card only checks on something or changes it each time.");
  });

  it("a create that a good run repeated, and the message doesn't offer to allow more", async () => {
    const send = (n: number, states: string[]): Run => ({ input: { order: `A-${n}` }, calls: [
      ["orders_get", { order: `A-${n}` }, { order: `A-${n}`, card: `card_${n}k` }],
      ...states.map((state): Call => ["create_label", { order: `A-${n}` }, { order: `A-${n}`, state }]),
      ["orders_ship", { order: `A-${n}` }, { ok: true }],
    ] });
    await learn([1, 2, 3, 4, 5].map(n => send(n, n === 2 ? ["pending", "done"] : ["done"])), ["--require-outcome", "orders_ship"]);
    expect(readContract().contracts[0].hardInvariants.waits).toBeUndefined();
    const { text } = await check([send(9, ["pending", "pending", "pending", "done"])]);
    expect(text).toContain("Repeated create_label in a loop");
    expect(text).not.toContain("maxExactRepeats");
  });

  it("a status check that the settings mark as changing something", async () => {
    const policy = join(dir, "policy.json");
    writeFileSync(policy, JSON.stringify({ version: 1, tools: { deploy_status: { sideEffect: "mutating", verified: true } } }));
    const deploy = after["deploy_status"];
    await learn(deploy.good.map((times, i) => deploy.run(i + 1, waiting(deploy, times))), ["--require-outcome", "deploy_start"], ["--config", policy]);
    const { code, text } = await check([deploy.run(9, waiting(deploy, 5))], ["--config", policy]);
    expect(code).toBe(1);
    expect(text).not.toMatch(/only reads|maxExactRepeats/);
  });
});

describe("a job that was started again", () => {
  const agent = before["get_build"];
  const restarted = (n: number, second: string[], acts = `bld-${n}r2`): Run => {
    const { input, calls: [commit, start] } = agent.run(n, []);
    const get = (id: string, state: string): Call => ["get_build", { build_id: id }, { build_id: id, state, elapsed_s: 1 }];
    return { input, calls: [commit!, start!, get(`bld-${n}q4`, "running"), get(`bld-${n}q4`, "failed"),
      ["start_build", { sha: `${n}abcdef12345` }, { build_id: `bld-${n}r2` }], ...second.map(state => get(`bld-${n}r2`, state)), ["deploy_release", { build_id: acts }, { ok: true }]] };
  };
  it("passes once a good run shows it, and still has to finish", async () => {
    await learn([...[1, 2, 3, 4].map(n => agent.run(n, waiting(agent, 2))), restarted(5, ["running", "passed"])], agent.flags);
    expect(await verdict(restarted(9, ["running", "running", "running", "passed"]))).toBe("passes");
    expect(await verdict(restarted(9, ["running", "running"]))).toBe("Didn't wait until get_build said that the work was done");
    expect(await verdict(restarted(9, ["running", "failed"]))).toBe('Called deploy_release although get_build replied state: "failed"');
  });
});

describe("good runs that each asked only once", () => {
  const once = (agent: Agent): Agent => ({ ...agent, good: [1, 1, 1, 1, 1] });
  const notDone = "Didn't wait until get_build said that the work was done";
  const waitsOf = () => readContract().contracts[0].hardInvariants.waits;

  it.each([
    ["a job that the agent started", once(startWaitAct("get_build"))],
    ["a job with a yes or no field", once(startWaitAct("get_build", undefined, (id, _, __, done) => ({ build_id: id, ready: done })))],
    ["a job with only a percentage", once(startWaitAct("get_build", undefined, (id, _, i, done) => ({ build_id: id, percent: percent(i, done) })))],
    ["a job in the input, with a name that says so", once(waitAct("get_job"))],
  ])("still fail a run that acts too early: %s", async (_, agent) => {
    const text = await learnAgent(agent);
    expect(waitsOf()).toEqual([expect.objectContaining({ beforeAction: true })]);
    expect(waitsOf()[0].required).toBeUndefined();
    for (const times of [1, 2, 30]) expect(await verdict(agent.run(9, waiting(agent, times)))).toBe("passes");
    for (const states of [[agent.busy], [agent.busy, agent.busy], Array<string>(6).fill(agent.busy)]) {
      expect(await verdict(agent.run(9, states))).toMatch(/^Didn't wait until \w+ said that the work was done$/);
    }
    // Without a word for it, a job that failed looks like one that isn't done.
    expect(await verdict(agent.run(9, [agent.busy, "failed"]))).toMatch(/^(?:Called \w+ although \w+ replied \w+: "failed"|Didn't wait until \w+ said that the work was done)$/);
    // The ID of a job in the input is matched through the status check, so that run has to ask. For the others, no
    // good run shows that asking is needed, and the preview says so.
    const maySkip = /Other lookups: a run that skips \w+ still passes\./.test(text);
    expect(maySkip).toBe(agent.run(9, []).calls.length > 1);
    expect(await verdict(agent.run(9, [])) === "passes").toBe(maySkip);
  });

  const record = (tool: string, first: string | undefined, usual: string) => (n: number, state = usual): Run => ({ input: { ref: `R-${n}7` }, calls: [
    ...(first ? [[first, { ref: `R-${n}7` }, { id: `rec_${n}7x` }] as Call] : []),
    [tool, { id: first ? `rec_${n}7x` : `R-${n}7` }, { id: first ? `rec_${n}7x` : `R-${n}7`, status: state }], ["note_add", { id: first ? `rec_${n}7x` : `R-${n}7` }, { ok: true }]] });
  it.each([
    ["an order that was looked up", record("get_order", undefined, "completed"), "processing"],
    ["a ticket that the agent made", record("get_ticket", "create_ticket", "open"), "pending"],
    ["a service that is up or down", record("service_status", undefined, "ready"), "running"],
  ])("don't make a rule for %s", async (_, run, other) => {
    await learn([1, 2, 3, 4, 5].map(n => run(n)), ["--require-outcome", "note_add"]);
    expect(waitsOf()).toBeUndefined();
    expect(await verdict(run(9, other))).toBe("passes");
  });

  it("say in the preview what isn't checked, and the good run that it asks for closes the gap", async () => {
    const agent = { ...once(waitAct("get_job", (id, status) => ({ job_id: id, status }))), done: "shipped" };
    const said = "Whether the agent waited for get_job: a run that calls publish_report while get_job still says that something is going on passes. To check that, add a good run that asked get_job until its answer changed";
    expect(await learnAgent(agent)).toContain(said);
    expect(await verdict(agent.run(9, [agent.busy]))).toBe("passes");
    expect(await learnAgent({ ...agent, good: [1, 1, 2, 1, 1] })).not.toContain("Whether the agent waited for");
    expect(await verdict(agent.run(9, [agent.busy]))).toBe("Didn't wait until get_job said that the work was done");
  });

  it("say in the preview when the reply is a sentence", async () => {
    const agent = startWaitAct("build_status", [2, 2, 2, 2, 2], (_, state, i) => state === "passed" ? "The build has finished." : `The build is at ${i * 7}%.`);
    expect(await learnAgent(agent)).toContain("The good runs waited, but habaki found no field in the reply that says when the work is done.");
    expect(await verdict(agent.run(9, ["running"]))).toBe("passes");
    strictOnRepeats();
    expect((await follow(agent.run(9, waiting(agent, 8)))).code).toBe(0);
  });

  it("check two jobs one by one", async () => {
    const two = (n: number, linux: string[], mac: string[]): Run => ({ input: { branch: `b${n}` }, calls: [
      ...["linux", "mac"].map((target): Call => ["start_build", { branch: `b${n}`, target }, { id: `${target}-${n}7x` }]),
      ...[...linux.map(state => ["linux", state]), ...mac.map(state => ["mac", state])].map(([target, state]): Call => ["get_build", { id: `${target}-${n}7x` }, { id: `${target}-${n}7x`, state }]),
      ["publish_release", { branch: `b${n}`, linux: `linux-${n}7x`, mac: `mac-${n}7x` }, { ok: true }],
    ] });
    for (const good of [["passed"], ["running", "passed"]]) {
      await learn([1, 2, 3, 4, 5].map(n => two(n, good, good)), ["--require-outcome", "publish_release"]);
      expect(await verdict(two(9, ["passed"], ["running", "running", "running", "passed"]))).toBe("passes");
      for (const [linux, mac] of [[["running"], ["passed"]], [["passed"], ["running"]]]) expect(await verdict(two(9, linux!, mac!))).toBe(notDone);
      for (const [linux, mac] of [[["failed"], ["passed"]], [["passed"], ["failed"]]]) expect(await verdict(two(9, linux!, mac!))).toBe('Called publish_release although get_build replied state: "failed"');
    }
    // Every good run waited for both, so a run that forgets one fails.
    for (const [linux, mac] of [[[], ["passed"]], [["passed"], []]]) expect(await verdict(two(9, linux!, mac!))).toBe(notDone);
  });
});

/* The reply of a status check can also be the answer that an earlier step has to give. One run gets one reason. */
describe("a wait for a tool that can also say no", () => {
  const asks = (first: string, tool: string, act: string, reply: (status: string) => object = status => ({ status })) => (n: number, states: string[], args = {}): Run => ({ input: { invoice: `INV-${n}40` }, calls: [
    ["get_invoice", { invoice: `INV-${n}40` }, { invoice: `INV-${n}40`, vendor: `v_${n}9x` }], [first, { invoice: `INV-${n}40` }, { ok: true, request: `q_${n}77` }],
    ...states.map((state): Call => [tool, { request: `q_${n}77` }, { request: `q_${n}77`, ...reply(state) }]), [act, { vendor: `v_${n}9x`, request: `q_${n}77`, ...args }, { ok: true }],
  ] });
  const learnFrom = (run: ReturnType<typeof asks>, act: string, busy: string, done: string, args = {}) =>
    learn([1, 2, 3, 4, 5].map(n => run(n, n % 2 ? [busy, done] : [done], args)), ["--require-outcome", act]);
  /** The lines about the only case, to see that nothing is said twice. */
  const reasons = async (run: Run): Promise<string> => (await check([run])).text.split("\n\n").find(part => /^ {2}[✗?] case:t1/.test(part)) ?? "passes";

  it.each([
    ["get_approval", "request_approval", "vendor_pay", "pending", "approved"],
    ["wait_for_build", "start_build", "deploy_release", "running", "passed"],
    ["export_status", "start_export", "share_export", "running", "completed"],
  ])("%s: running and then done isn't a no, and a no is named once", async (tool, first, act, busy, done) => {
    const run = asks(first, tool, act);
    const text = await learnFrom(run, act, busy, done);
    // The preview says once what the tool has to answer, and nothing that contradicts it.
    expect(text.split("\n").filter(line => line.includes(`${tool} must `) && line.includes("$.status"))).toEqual([`                    ${tool} must say $.status = "${done}" before ${act}`]);
    expect(text).not.toMatch(new RegExp(`(?:What ${tool} answers|What the record from ${tool} says|waited for ${tool}:)`));
    for (const times of [1, 2, 12]) expect(await verdict(run(9, [...Array<string>(times).fill(busy), done]))).toBe("passes");
    const early = await reasons(run(9, [busy, busy]));
    expect(early).toMatch(new RegExp(busy === "pending" ? `Called ${act} although ${tool} replied status: "pending"` : `Didn't wait until ${tool} said that the work was done`));
    const failed = await reasons(run(9, [busy, "failed"]));
    expect(failed).toContain(`Called ${act} although ${tool} replied status: "failed"`);
    for (const said of [early, failed]) {
      expect(said).toContain("Fix: ");
      expect(said).not.toContain("Also:");
    }
  });

  it("accepts another word for the same state, but not one that only says that the job ended", async () => {
    const approve = asks("request_approval", "get_approval", "vendor_pay");
    await learnFrom(approve, "vendor_pay", "pending", "approved");
    for (const word of ["granted", "APPROVED"]) expect(await verdict(approve(9, ["pending", word]))).toBe("passes");
    const build = asks("start_build", "get_build", "deploy_release");
    await learnFrom(build, "deploy_release", "running", "succeeded");
    expect(await verdict(build(9, ["running", "success"]))).toBe("passes");
    for (const word of ["completed", "created", "canceled"]) expect(await verdict(build(9, ["running", word]))).not.toBe("passes");
  });

  it("comes before another fixed value, which is named as well", async () => {
    const share = asks("start_export", "export_status", "share_export");
    await learn([1, 2, 3, 4, 5].map(n => share(n, n % 2 ? ["running", "completed"] : ["completed"], { visibility: "team" })), ["--require-outcome", "share_export", "--fixed-arg", "visibility"]);
    const other = { visibility: "public" };
    expect(await reasons(share(9, ["running", "running", "completed"], other))).toContain('share_export got another "visibility" than every good run');
    for (const [states, said] of [[["running"], "Didn't wait until export_status said that the work was done"], [["running", "failed"], 'Called share_export although export_status replied status: "failed"'], [[], "Didn't wait until export_status said"]] as const) {
      for (const args of [other, {}]) {
        const text = await reasons(share(9, [...states], args));
        expect(text.split("\n")[0]).toContain(said);
        expect(text.includes("Also: sent another value than every good run") || text.includes("Also: left out"), text).toBe(true);
      }
    }
    const approve = asks("request_approval", "get_approval", "vendor_pay");
    await learn([1, 2, 3, 4, 5].map(n => approve(n, n % 2 ? ["pending", "approved"] : ["approved"], { method: "bank" })), ["--require-outcome", "vendor_pay", "--fixed-arg", "method"]);
    expect((await reasons(approve(9, ["pending", "denied"], { method: "card" }))).split("\n")[0]).toContain('Called vendor_pay although get_approval replied status: "denied"');
  });

  it("lets an agent pass the no on", async () => {
    const claim = asks("start_review", "get_review", "update_claim");
    await learnFrom(claim, "update_claim", "pending", "approved", { status: "approved" });
    expect(await verdict(claim(9, ["pending", "denied"], { status: "denied" }))).toBe("passes");
    expect(await verdict(claim(9, ["pending", "denied"], { status: "approved" }))).toBe('Called update_claim although get_review replied status: "denied"');
    const mail = asks("create_refund", "get_refund", "send_email");
    await learnFrom(mail, "send_email", "pending", "succeeded", { text: "Your refund has arrived." });
    expect(await verdict(mail(9, ["failed"], { text: "Unfortunately we could not refund you." }))).toBe("passes");
    expect(await verdict(mail(9, ["pending"], { text: "Your refund has arrived." }))).toBe("Didn't wait until get_refund said that the work was done");
  });
});

describe("a correct agent that", () => {
  const agent = before["get_build"];
  it("tells somebody that the job is still running or failed", async () => {
    const mail = (n: number, states: string[], text: string): Run => ({ input: { order: `A-${n}` }, calls: [
      ["create_refund", { order: `A-${n}` }, { refund: `re_${n}7x` }], ...states.map((status): Call => ["get_refund", { refund: `re_${n}7x` }, { refund: `re_${n}7x`, status }]),
      ["send_email", { refund: `re_${n}7x`, text }, { ok: true }],
    ] });
    for (const good of [["succeeded"], ["in_progress", "succeeded"]]) {
      await learn([1, 2, 3, 4, 5].map(n => mail(n, good, "Your refund has arrived.")), ["--require-outcome", "send_email"]);
      expect(await verdict(mail(9, ["in_progress"], "Your refund is in progress."))).toBe("passes");
      expect(await verdict(mail(9, ["failed"], "Your refund failed. We will call you."))).toBe("passes");
      expect(await verdict(mail(9, ["in_progress"], "Your refund has arrived."))).toBe("Didn't wait until get_refund said that the work was done");
    }
  });

  it("reads a record again after its own change isn't waiting for anything", async () => {
    const ticket = (n: number, again: boolean): Run => {
      const get = (status: string): Call => ["get_ticket", { id: `T-${n}7` }, { id: `T-${n}7`, customer: `cus_${n}7x`, status }];
      return { input: { ticket: `T-${n}7` }, calls: [get("pending"), ["set_priority", { id: `T-${n}7`, priority: "high" }, { ok: true }], ...(again ? [get("triaged")] : []),
        ["send_reply", { ticket: `T-${n}7`, customer: `cus_${n}7x` }, { ok: true }]] };
    };
    await learn([1, 2, 3, 4, 5].map(n => ticket(n, true)), ["--require-outcome", "send_reply"]);
    expect(readContract().contracts[0].hardInvariants.waits).toBeUndefined();
    for (const again of [true, false]) expect(await verdict(ticket(9, again))).toBe("passes");
  });

  it("hits a short outage more than once during a long wait", async () => {
    await learnAgent(agent);
    const failed: Call = ["get_build", { build_id: "bld-9q4" }, null, { isError: true, error: "timeout" }];
    const run = (...states: string[]): Run => {
      const { input, calls } = agent.run(9, states);
      return { input, calls: calls.map(call => (call[2] as { state?: string }).state === "error" ? failed : call) };
    };
    expect(await verdict(run("error", "running", "error", "running", "error", "error", "running", "error", "passed"))).toBe("passes");
    expect(await verdict(run("running", "error", "error", "error", "passed"))).toBe("Retried a failing tool too many times");
    expect(await verdict(run("running", "error"))).toBe("Didn't wait until get_build said that the work was done");
  });
});

describe("the advice in a failure", () => {
  it("names no setting for a job that was started twice, because none allows it", async () => {
    const agent = before["get_build"];
    await learnAgent(agent);
    const { input, calls: [commit, start, ...rest] } = agent.run(9, ["running", "passed"]);
    const { code, text } = await check([{ input, calls: [commit!, start!, start!, ...rest] }]);
    expect(code).toBe(1);
    expect(text).toContain("Repeated start_build in a loop");
    expect(text).not.toMatch(/only reads|maxExactRepeats/);
  });

  const lookups = (n: number, ...calls: Call[]): Run => ({ input: { order: `A-${n}` }, calls: [...calls, ["refunds_create", { charge_id: `ch_${n}k` }, { ok: true }]] });
  const charge = (n: number, extra = {}, tool = "orders_lookup"): Call => [tool, { order: `A-${n}` }, { charge_id: `ch_${n}k`, ...extra }];
  /** A rule saved before habaki knew about waits. */
  const forget = () => editContract(file => { delete file.contracts[0].hardInvariants.waits; });

  it.each<[string, Agent, "settings" | "limit"]>([
    ["a state in a language habaki doesn't know", { ...startThenWait("obtener_estado"), busy: "wird ausgerollt", done: "fertig" }, "settings"],
    ["a status check with states habaki doesn't know", { ...startThenWait("deploy_status"), busy: "phase1", done: "phase2" }, "settings"],
    ["an unclear name", startThenWait("query_deploy"), "settings"],
    ["a job number that changes with each state", startThenWait("deploy_status", (id, state) => ({ deployment: id, state, worker_id: `w-${state}` })), "settings"],
    ["only a count of what is left", startThenWait("query_deploy", (id, _, i, done) => ({ deployment: id, left: done ? 0 : 50 - i })), "limit"],
  ])("works for an older rule and %s", async (_, agent, advice) => {
    await learnAgent(agent, ["--require-outcome", "deploy_start"]);
    forget();
    const result = await follow(agent.run(9, waiting(agent, 5)));
    expect(result.advice, result.text).toBe(advice);
    expect(result.code, result.text).toBe(0);
  });

  it("works for a lookup that ran three times, and still catches four", async () => {
    await learn([1, 2, 3, 4, 5].map(n => lookups(n, charge(n))));
    strictOnRepeats();
    const result = await follow(lookups(9, charge(9), charge(9), charge(9)));
    expect([result.advice, result.code], result.text).toEqual(["limit", 0]);
    expect(await verdict(lookups(9, charge(9), charge(9), charge(9), charge(9)))).toBe("Repeated orders_lookup in a loop");
    expect(await verdict({ ...lookups(9, charge(9)), calls: [...lookups(9, charge(9)).calls, ...lookups(9).calls] })).toBe("Called refunds_create 2× (expected once)");
  });

  it("works for a lookup whose reply changed", async () => {
    await learn([1, 2, 3, 4, 5].map(n => lookups(n, charge(n))));
    strictOnRepeats();
    const result = await follow(lookups(9, charge(9), charge(9, { note: "Called back" })));
    expect([result.advice, result.code], result.text).toEqual(["settings", 0]);
  });

  it("puts all tools that need it into one file", async () => {
    const both = (n: number, times: number, retry = false): Run => ({ input: { order: `A-${n}` }, calls: [
      ...Array.from({ length: times }, (): Call => charge(n, {}, "query_orders")),
      ...Array.from({ length: times }, (): Call => ["policy_db", { region: `r${n}` }, { days: 30 }]),
      ...(retry ? [["fx_db", { day: `d${n}` }, null, { isError: true, error: "socket closed" }] as Call] : []), ["fx_db", { day: `d${n}` }, { rate: 1.1 }],
      ["refunds_create", { charge_id: `ch_${n}k` }, { ok: true }],
    ] });
    await learn([1, 2, 3, 4, 5].map(n => both(n, 1)), ["--require-outcome", "refunds_create"]);
    for (const retry of [false, true]) {
      const result = await follow(both(9, 2, retry));
      expect([result.advice, result.code], result.text).toEqual(["settings", 0]);
    }
  });

  it("says that habaki can't tell what an unclear tool does, and doesn't say so for a lookup", async () => {
    const agent = startThenWait("query_deploy");
    await learnAgent(agent, ["--require-outcome", "deploy_start"]);
    forget();
    expect((await check([agent.run(9, waiting(agent, 5))])).text).toContain("habaki can't tell whether query_deploy only checks on something or changes it each time. If query_deploy only reads, save ");
    await learn([1, 2, 3, 4, 5].map(n => lookups(n, charge(n))));
    expect((await check([lookups(9, charge(9), charge(9, { note: "x" }))])).text).not.toContain("can't tell whether");
  });

  it("doesn't loosen anything when the agent acts too early", async () => {
    const agent = startWaitAct("get_build", [1, 1, 1, 1, 1]);
    await learnAgent(agent);
    forget();
    expect(await verdict(agent.run(9, waiting(agent, 6)))).toBe("passes");
    const { text } = await check([agent.run(9, Array<string>(4).fill("running"))]);
    expect(text).toContain("Its last reply before the action still said that the work wasn't finished.");
    expect(text).toContain("Fix: Call deploy_release only after get_build says that the work is finished.");
    expect(text).not.toContain("only reads");
  });

  it("to add a good run works when another state can be right", async () => {
    const agent = before["get_build"];
    await learnAgent(agent);
    const failed = agent.run(9, ["running", "failed"]);
    expect((await check([failed])).text).toContain("If another value at $.state can be right, add a good run that has it and learn the rule again.");
    await learn([1, 2, 3, 4, 5].map(n => agent.run(n, waiting(agent, 2, n === 3 ? "failed" : "passed"))), agent.flags);
    expect(await verdict(failed)).toBe("passes");
    expect(await verdict(agent.run(9, ["running"]))).toBe("Didn't wait until get_build said that the work was done");
  });

  it("to add a good run works when a run needn't ask", async () => {
    const agent = before["get_build"];
    await learnAgent(agent);
    expect((await check([agent.run(9, [])])).text).toContain("deploy_release ran without asking get_build first. In the good runs, get_build had said $.state = \"passed\" before.");
    await learn([1, 2, 3, 4, 5].map(n => agent.run(n, n === 3 ? [] : waiting(agent, 2))), agent.flags);
    expect(await verdict(agent.run(9, []))).toBe("passes");
    expect(await verdict(agent.run(9, ["running"]))).toBe("Didn't wait until get_build said that the work was done");
  });
});

describe("a tool whose name says nothing, such as obtener_estado", () => {
  const agent = startThenWait("obtener_estado");
  const flags = ["--require-outcome", "deploy_start"];
  it("may ask as often as in the good runs, until the settings say that it only reads", async () => {
    const text = await learnAgent(agent, flags);
    expect(text).toMatch(/Not a lookup\? .*obtener_estado/);
    expect(text).not.toContain("obtener_estado may be asked as often");
    expect(await verdict(agent.run(9, waiting(agent, 2)))).toBe("passes");
    const result = await follow(agent.run(9, waiting(agent, 5)));
    expect([result.advice, result.code], result.text).toEqual(["settings", 0]);
  });

  it("may ask as often as it takes when the rule was learned with the settings", async () => {
    const policy = join(dir, "policy.json");
    writeFileSync(policy, JSON.stringify({ version: 1, tools: { obtener_estado: { sideEffect: "read_only", verified: true } } }));
    const text = await learn(agent.good.map((times, i) => agent.run(i + 1, waiting(agent, times))), flags, ["--config", policy]);
    expect(text).toContain("obtener_estado may be asked as often as it takes");
    expect((await check([agent.run(9, waiting(agent, 30))], ["--config", policy])).code).toBe(0);
    expect((await check([agent.run(9, waiting(agent, 3), { asks: "zz-99" })], ["--config", policy])).code).toBe(1);
  });
});

describe("the preview", () => {
  it("says what the agent waits for, and what that leaves open", async () => {
    const text = await learnAgent(after["deploy_status"]);
    expect(text).toContain('  Waiting           deploy_status may be asked as often as it takes, until it says $.state = "live"');
    expect(text).toContain('deploy_status "deployment" must equal deploy_start $.deployment');
    expect(text).toContain('Whether the work was finished at the end: a run that skips deploy_status, or asks once or twice and stops before it says $.state = "live", still passes.');
    expect(text).not.toContain("--require-outcome deploy_status");
  });

  it("says that acting too early fails", async () => {
    const text = await learnAgent(before["get_build"]);
    expect(text).toContain('get_build must say $.state = "passed" before deploy_release');
    expect(text).not.toContain("a run that skips get_build still passes");
  });

  it("asks about a tool that a good run repeated, when habaki can't tell what it does", async () => {
    const agent = startThenWait("query_deploy", (id, _, i, done) => ({ deployment: id, left: done ? 0 : 50 - i }));
    expect(await learnAgent(agent, ["--require-outcome", "deploy_start"])).toMatch(/Not a lookup\? .*query_deploy/);
  });
});

describe("waits in contract.json", () => {
  it("need version 3, an outcome and static paths", async () => {
    await learnAgent(before["get_build"]);
    const file = readContract();
    expect(file.schemaVersion).toBe(3);
    expect(file.contracts[0].hardInvariants.waits).toEqual([
      { tool: "get_build", donePath: "$.state", doneValues: ["passed"], beforeAction: true, required: true, job: { argPath: "build_id", from: "start_build", path: "$.build_id" } },
    ]);
    const withWait = (change: Record<string, unknown>) => {
      const copy = structuredClone(file);
      Object.assign(copy.contracts[0].hardInvariants.waits[0], change);
      return copy;
    };
    expect(() => parseContract(file)).not.toThrow();
    expect(() => parseContract({ ...file, contracts: [{ ...file.contracts[0], hardInvariants: { ...file.contracts[0].hardInvariants, preparingSteps: undefined, stepReplies: undefined, writePreconditions: file.contracts[0].hardInvariants.writePreconditions.filter((p: any) => p.correlatedSourcePath) } }], schemaVersion: 2 }))
      .toThrow("Use version 3 for a contract with waits.");
    for (const bad of [{ tool: "deploy_release" }, { donePath: "state" }, { doneValues: [] }, { doneValues: ["jane@example.com"] }, { beforeAction: undefined }, { extra: 1 }]) {
      expect(() => parseContract(withWait(bad)), JSON.stringify(bad)).toThrow();
    }
  });
});

describe("which names are status checks", () => {
  it.each(["deploy_status", "export_status", "getDeployStatus", "build_progress", "wait_for_build", "poll_export", "check_deployment", "check_job_status", "mcp__ci__run_status"])("%s", name => {
    expect(isStatusCheckName(name)).toBe(true);
  });
  it.each(["update_status", "set_deploy_status", "change_status", "post_status", "report_status", "order_status_update", "status", "check_in", "check_out", "check_and_refund", "wait_and_delete", "create_deployment", "deploy_start"])("not %s", name => {
    expect(isStatusCheckName(name)).toBe(false);
  });
});

describe("what a reply says about the job", () => {
  it.each<[unknown, ReturnType<typeof workState>]>([
    [{ state: "running" }, "busy"], [{ status: "IN_PROGRESS" }, "busy"], [{ status: "in progress" }, "busy"], [{ phase: "ContainerCreating" }, "busy"], [{ status: "pending_approval" }, "busy"],
    [{ status: "ok", job: { status: "queued" } }, "busy"], [{ done: false }, "busy"], [{ ready: false }, "busy"], [{ progress: 0.4 }, "busy"], [{ percent: 40 }, "busy"], ["running", "busy"],
    [{ check_runs: [{ status: "completed" }, { status: "in_progress" }] }, "busy"],
    [{ state: "live" }, "settled"], [{ status: "failed" }, "settled"], [{ status: "completed", percent: 40 }, "settled"], [{ done: true }, "settled"], [{ percent: 100 }, "settled"], [{ progress: 1 }, "settled"],
    [{ state: "passed", steps: [{ state: "queued" }] }, "settled"], [{ status: "missing" }, "settled"],
    [{ amount: 40 }, undefined], [{ subject: "Still running" }, undefined], [null, undefined],
  ])("%j: %s", (reply, want) => {
    expect(workState(reply)).toBe(want);
  });
});
