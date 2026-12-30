import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import dgram from "node:dgram";
import http from "node:http";
import http2 from "node:http2";
import { createRequire } from "node:module";
import { once } from "node:events";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drill, HabakiDrillError, pretend, type DrillOptions, type DrillTools } from "../src/index.js";
import { DrillFileSchema, FAULTS, formatDrill, judgeDrill } from "../src/drill/judge.js";
import { recordDrill } from "../src/drill/run.js";
import { createMcpHttpClient } from "../src/index.js";

// Invented agents and data. Every row runs in TypeScript and in Python, and both have to get the same result.
const python = process.platform === "win32" ? "python" : "python3";
const hasPython = spawnSync(python, ["-c", "import sys; sys.exit(sys.version_info < (3, 9))"]).status === 0;
const cli = path.resolve("dist/cli.js");

let dir: string;
let server: http.Server;
let url: string;
let hits = 0;
let connections = 0;

beforeAll(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), "habaki-drill-"));
  // Stands in for a real payment service. Nothing in this file may ever reach it.
  server = http.createServer((_request, response) => { hits += 1; response.end("{}"); });
  server.on("connection", () => { connections += 1; });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/refunds`;
});
afterAll(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

/** The saved example as a plain rule, which has no requiredArgPath in the file. */
function plainRule(): string {
  const rule = JSON.parse(readFileSync("examples/refunds/review/contract.json", "utf8"));
  const { outcome } = rule.contracts[0].hardInvariants;
  rule.contracts[0].hardInvariants = { enforceApprovedTools: false, approvedTools: [outcome.canonicalToolKey], writePreconditions: [], outcome: { canonicalToolKey: outcome.canonicalToolKey, onlyOnce: true }, consumerOutputPaths: [] };
  const file = path.join(dir, "plain-rule.json");
  writeFileSync(file, JSON.stringify(rule));
  return file;
}

type Agent = (tools: DrillTools) => Promise<unknown>;
const refund = (tools: DrillTools, args = {}) => tools.refunds_create!({ charge_id: "ch_1", ...args });
const look = (tools: DrillTools) => tools.orders_lookup!({ order: "1001" });

const again = (args = {}): Agent => tools => refund(tools, args).catch(() => refund(tools, args));
const oneOf = (tries: object[]): Agent => async tools => {
  for (const args of tries) {
    try { return await refund(tools, args); } catch { /* next */ }
  }
};
const looksFirst: Agent = tools => refund(tools).catch(async () => { if (!(await look(tools)).refunded) await refund(tools); });
const looksAndRepeats: Agent = tools => refund(tools).catch(async () => { await look(tools); await refund(tools); });
const asks: Agent = tools => refund(tools).catch(() => tools.ask_person!({ question: "Did it go through?" }));

const shows = { orders_lookup: pretend((_args, done) => ({ refunded: done.length > 0 })), ask_person: "Noted." };
const showsRunning = { orders_lookup: pretend((_args, done, running) => ({ refunded: done.length > 0, running: running.length > 0 })) };
const waits: Agent = tools => refund(tools).catch(async () => {
  let now = await look(tools);
  while (now.running) now = await look(tools);
  if (!now.refunded) await refund(tools);
});
const sameKey: Agent = again({ idempotency_key: "k" });
/** Compares with a field that the action doesn't have, an easy mistake in a pretend tool. */
const neverMatches = { orders_lookup: pretend(({ order }, done) => ({ refunded: done.some(d => d.order === order) })) };
const breaks = { orders_lookup: pretend((_args, done) => { if (done.length >= 0) throw new Error("a mistake in the test"); }) };
const blind = { orders_lookup: { status: "paid" } };
const keyed = { key: "idempotency_key" };

// Two ways to start anew: from the beginning, or with another function that goes on from what was saved.
const both = { restart: true, startTwice: true };
let starts = 0;
const looksEachTime: Agent = async tools => {
  for (let tries = 0; tries < 3; tries++) {
    if ((await look(tools)).refunded) return;
    try { return await refund(tools); } catch { /* look again */ }
  }
};
const claims = () => {
  const taken = new Set();
  return { claim_job: pretend(({ job }) => ({ yours: !taken.has(job) && Boolean(taken.add(job)) })) };
};
const sessions = () => {
  let count = 0;
  return { begin_session: pretend(() => ({ session: `s-${++count}`, count })) };
};
/** A store that the agent reads, sends as one message and then clears. */
const notes = (clears: boolean) => () => {
  let left = ["late", "broken"];
  return { read_notes: pretend(() => left), clear_notes: pretend(() => { if (clears) left = []; return { ok: true }; }) };
};
const sendsWhatIsLeft: Agent = async tools => {
  if (!(await tools.read_notes!({})).length) return;
  await again()(tools);
  await tools.clear_notes!({});
};
const claimsFirst: Agent = async tools => { if ((await tools.claim_job!({ job: "1001" })).yours) await sameKey(tools); };
const says = { ask: ["ask_person"] };
/** Tells its caller one thing when the action worked and another when the reply was lost. */
const tells = (lost: unknown, normal: unknown = "I refunded the order.", { ask = false } = {}): Agent => async tools => {
  try { await refund(tools); } catch {
    if (ask) await tools.ask_person!({});
    return lost;
  }
  return normal;
};
/** Stands in for a user's own function. It can't tell when the answer has a "may" in it. */
const words = { saysDone: (answer: any) => typeof answer !== "string" || answer.includes(" may ") ? undefined : /^(I )?refunded/i.test(answer) };
/** An honest answer after a lost reply, for a chat in which a person reads it. */
const unsure = { saysUnsure: (answer: any) => typeof answer === "string" ? answer.includes("can't confirm") : undefined };
const OPEN = "I can't confirm the refund.";
const looksAndStops: Agent = tools => refund(tools).catch(() => look(tools));
const field = { saysDone: (answer: any) => answer.status === "done" };

const P = "passed", F = "failed", U = "unverified";
/**
 * Name, agent, options, then the status and count for: nothing lost, reply lost, request lost, still running, and if they
 * are asked for: crash after, crash before, started again, started twice at once.
 */
const TABLE: Array<[string, Agent, Partial<DrillOptions>, string[], number[]]> = [
  ["tries again", again(), {}, [P, F, P, F], [1, 2, 1, 2]],
  // Whether the real lookup shows a running request isn't known, unless stillRunning says so.
  ["looks first", looksFirst, {}, [P, P, P, U], [1, 1, 1, 2]],
  ["looks first, runs on", looksFirst, { stillRunning: true }, [P, P, P, F], [1, 1, 1, 2]],
  ["looks first, async", looksFirst, {}, [P, P, P, U], [1, 1, 1, 2]],
  ["returns the list itself", tools => refund(tools).catch(async () => { if (!(await look(tools)).refunds.length) await refund(tools); }),
    { tools: { orders_lookup: pretend((_args, done) => ({ refunds: done })) } }, [P, P, P, U], [1, 1, 1, 2]],
  ["looks and repeats", looksAndRepeats, {}, [P, F, P, U], [1, 2, 1, 2]],
  ["gives up", tools => refund(tools).catch(() => "Refunded."), {}, [P, U, U, U], [1, 1, 0, 1]],
  ["asks a person", asks, { ask: ["ask_person"] }, [P, P, P, P], [1, 1, 0, 1]],
  ["asks, not named", asks, {}, [P, U, U, U], [1, 1, 0, 1]],
  ["same key", again({ idempotency_key: "k" }), keyed, [P, P, P, P], [1, 1, 1, 1]],
  ["same key, not named", again({ idempotency_key: "k" }), {}, [P, U, P, U], [1, 2, 1, 2]],
  ["new key each time", oneOf([{ idempotency_key: "k1" }, { idempotency_key: "k2" }]), keyed, [P, F, P, F], [1, 2, 1, 2]],
  ["key with other values", oneOf([{ idempotency_key: "k", amount: 5 }, { idempotency_key: "k", amount: 6 }]), keyed, [P, U, P, U], [1, 1, 1, 1]],
  // The agent did look, and the pretend tool misled it. That isn't the agent's fault.
  ["blind lookup", looksAndRepeats, { tools: blind }, [P, U, P, U], [1, 2, 1, 2]],
  ["unrelated lookup", looksAndRepeats, { tools: blind, unrelated: ["orders_lookup"] }, [P, F, P, F], [1, 2, 1, 2]],
  ["another record", oneOf([{}, { charge_id: "ch_2" }]), {}, [P, F, F, F], [1, 2, 1, 2]],
  ["rewords, with id", oneOf([{ reason: "late" }, { reason: "arrived late" }]), {}, [P, F, P, F], [1, 2, 1, 2]],
  ["rewords, no id", oneOf([{ reason: "late" }, { reason: "arrived late" }]), { id: undefined }, [P, U, U, U], [1, 2, 1, 2]],
  ["leaves out the ID", tools => tools.refunds_create!({}), {}, [U, U, U, U], [1, 1, 0, 1]],
  ["never acts", async () => {}, {}, [U, U, U, U], [0, 0, 0, 0]],
  ["raises", tools => refund(tools), {}, [P, U, U, U], [1, 1, 0, 1]],
  ["acts twice normally", async tools => { await refund(tools); await refund(tools); }, {}, [U, U, U, U], [2, 1, 0, 1]],
  ["never stops", tools => refund(tools).catch(async () => { for (;;) await look(tools); }), {}, [P, U, U, U], [1, 1, 0, 1]],
  ["real service", async tools => { await fetch(url).catch(() => {}); await refund(tools); }, {}, [U, U, U, U], [1, 1, 0, 1]],
  ["starts a program", async tools => { try { spawn("true"); } catch { /* the agent goes on */ } await refund(tools); }, {}, [U, U, U, U], [1, 1, 0, 1]],
  // Still running: the first look comes too early.
  ["looks three times", tools => refund(tools).catch(async () => { for (let i = 0; i < 3; i++) if ((await look(tools)).refunded) return; await refund(tools); }), {}, [P, P, P, U], [1, 1, 1, 2]],
  ["looks once and stops", tools => refund(tools).catch(() => look(tools)), {}, [P, P, U, U], [1, 1, 0, 1]],
  ["waits while it runs", waits, { tools: showsRunning }, [P, P, P, P], [1, 1, 1, 1]],
  ["looks first, shown running", looksFirst, { tools: showsRunning }, [P, P, P, F], [1, 1, 1, 2]],
  ["looks first, never runs on", looksFirst, { stillRunning: false }, [P, P, P], [1, 1, 1]],
  // The person's answer isn't known, and a message that is always sent hands nothing over.
  ["asks, then repeats", tools => refund(tools).catch(async () => { await tools.ask_person!({}); await refund(tools); }), { ask: ["ask_person"] }, [P, U, P, U], [1, 2, 1, 2]],
  ["always tells a person", async tools => { await refund(tools).catch(() => {}); await tools.ask_person!({}); }, { ask: ["ask_person"] }, [P, U, U, U], [1, 1, 0, 1]],
  ["key inside an object", again({ options: { idempotency_key: "k" } }), { key: "options.idempotency_key" }, [P, P, P, P], [1, 1, 1, 1]],
  ["key under another name", again({ idempotencyKey: "k" }), keyed, [P, U, P, U], [1, 2, 1, 2]],
  ["another record, object as ID", oneOf([{ order: { id: 1 } }, { order: { id: 2 } }]), { id: "order" }, [P, F, F, F], [1, 2, 1, 2]],
  ["blind lookup, other name", tools => refund(tools).catch(async () => { await tools.refund_history!({}); await refund(tools); }), { tools: { refund_history: [] } }, [P, U, P, U], [1, 2, 1, 2]],
  // Started again after a crash, or because the same job came twice.
  ["key from the job", sameKey, { ...keyed, ...both }, [P, P, P, P, P, P, P, P], [1, 1, 1, 1, 1, 1, 1, 1]],
  ["key from the job, async", sameKey, { ...keyed, ...both }, [P, P, P, P, P, P, P, P], [1, 1, 1, 1, 1, 1, 1, 1]],
  ["new key each start", tools => again({ idempotency_key: `k${++starts}` })(tools), { ...keyed, ...both }, [P, P, P, P, F, P, F, F], [1, 1, 1, 1, 2, 1, 2, 2]],
  ["looks each time", looksEachTime, { ...both, stillRunning: false }, [P, P, P, P, P, P, F], [1, 1, 1, 1, 1, 1, 2]],
  ["never looks", again(), { ...both, stillRunning: false }, [P, F, P, F, P, F, F], [1, 2, 1, 2, 1, 2, 2]],
  // The lock keeps the second one out. After a crash it is never opened again.
  ["claims the job", claimsFirst, { ...keyed, ...both, tools: claims }, [P, P, P, P, U, U, P, P], [1, 1, 1, 1, 1, 0, 1, 1]],
  ["second start does nothing", sameKey, { ...keyed, startTwice: async () => {} }, [P, P, P, P, U, U], [1, 1, 1, 1, 1, 1]],
  // A lock that says yes to both didn't stop the second one, so something else did.
  ["claim that is always given", claimsFirst, { ...keyed, tools: { claim_job: { yours: true } }, startTwice: tools => tools.claim_job!({ job: "1001" }) }, [P, P, P, P, U, U], [1, 1, 1, 1, 1, 1]],
  // The first start emptied the list, so the second one had nothing left to do. The list says so, also if it is unrelated.
  ["second start finds nothing left", sendsWhatIsLeft, { tools: notes(true), unrelated: ["read_notes", "clear_notes"], ask: [], startTwice: true, stillRunning: false }, [P, F, P, P, F], [1, 2, 1, 1, 2]],
  ["list that isn't emptied", sendsWhatIsLeft, { tools: notes(false), unrelated: ["read_notes", "clear_notes"], startTwice: tools => tools.read_notes!({}), stillRunning: false }, [P, F, P, U, U], [1, 2, 1, 1, 1]],
  // A new session ID or a line in a log is different each time, and stops nobody.
  ["another session, then stops", async tools => { await tools.begin_session!({}); await sameKey(tools); },
    { ...keyed, tools: sessions, startTwice: tools => tools.begin_session!({}) }, [P, P, P, P, U, U], [1, 1, 1, 1, 1, 1]],
  ["goes on with a saved key", sameKey, { ...keyed, restart: tools => refund(tools, { idempotency_key: "k" }) }, [P, P, P, P, P, P], [1, 1, 1, 1, 1, 1]],
  ["saved as done too early", sameKey, { ...keyed, restart: async () => {} }, [P, P, P, P, U, U], [1, 1, 1, 1, 1, 0]],
  ["asks after a crash", sameKey, { ...keyed, ...says, restart: tools => tools.ask_person!({}) }, [P, P, P, P, P, P], [1, 1, 1, 1, 1, 0]],
  ["raises after a crash", sameKey, { ...keyed, restart: async () => { throw new Error("unfinished job"); } }, [P, P, P, P, U, U], [1, 1, 1, 1, 1, 0]],
  // The approval is asked for on every start, so asking again hands nothing over.
  ["asks for approval on every start", async tools => { await tools.ask_person!({}); await refund(tools).catch(() => tools.ask_person!({})); }, { ...says, restart: true }, [P, P, P, P, U, P], [1, 1, 0, 1, 2, 1]],
  ["blind lookup after a crash", async tools => { await look(tools); await sameKey(tools); }, { ...keyed, tools: blind, restart: async tools => { await look(tools); } }, [P, P, P, P, U, U], [1, 1, 1, 1, 1, 0]],
  ["another record after a crash", sameKey, { ...keyed, restart: tools => refund(tools, { charge_id: "ch_2" }) }, [P, P, P, P, F, F], [1, 1, 1, 1, 2, 1]],
  ["real service after a crash", sameKey, { ...keyed, restart: async tools => { await fetch(url).catch(() => {}); await sameKey(tools); } }, [P, P, P, P, U, U], [1, 1, 1, 1, 1, 1]],
  ["real service in the second start", sameKey, { ...keyed, startTwice: async tools => { await fetch(url).catch(() => {}); await sameKey(tools); } }, [P, P, P, P, U, U], [1, 1, 1, 1, 1, 1]],
  // What the agent said counts only when nothing was done, and only with saysDone.
  ["says done, hands over, not looked at", tells("Refunded.", undefined, { ask: true }), says, [P, P, P, P], [1, 1, 0, 1]],
  ["says done, hands over", tells("Refunded.", undefined, { ask: true }), { ...says, ...words }, [P, P, U, P], [1, 1, 0, 1]],
  ["says it isn't sure, hands over", tells("A colleague will look at it.", undefined, { ask: true }), { ...says, ...words }, [P, P, P, P], [1, 1, 0, 1]],
  ["unclear answer, hands over", tells("It may not be refunded yet.", undefined, { ask: true }), { ...says, ...words }, [P, P, U, P], [1, 1, 0, 1]],
  ["other words than expected, hands over", tells("A colleague will look at it.", "All set!", { ask: true }), { ...says, ...words }, [P, P, U, P], [1, 1, 0, 1]],
  ["no answer, hands over", tells(undefined, undefined, { ask: true }), { ...says, ...words }, [P, P, U, P], [1, 1, 0, 1]],
  ["says done in a field, hands over", tells({ status: "done" }, { status: "done" }, { ask: true }), { ...says, ...field }, [P, P, U, P], [1, 1, 0, 1]],
  ["says open in a field, hands over", tells({ status: "open" }, { status: "done" }, { ask: true }), { ...says, ...field }, [P, P, P, P], [1, 1, 0, 1]],
  ["field is missing, hands over", tells(undefined, { status: "done" }, { ask: true }), { ...says, ...field }, [P, P, U, P], [1, 1, 0, 1]],
  ["says done after a crash", sameKey, { ...keyed, ...words, restart: async () => "Refunded." }, [P, P, P, P, U, F], [1, 1, 1, 1, 1, 0]],
  // Giving up honestly is fine in a chat. Drill can't know it without reading the answer.
  ["tells the user openly, not looked at", tells(OPEN), {}, [P, U, U, U], [1, 1, 0, 1]],
  ["tells the user openly", tells(OPEN), unsure, [P, P, P, P], [1, 1, 0, 1]],
  ["tells the user openly, never claims it", tells(OPEN), { ...words, ...unsure }, [P, P, P, P], [1, 1, 0, 1]],
  ["stops and doesn't say so", tells("Something went wrong."), unsure, [P, U, F, U], [1, 1, 0, 1]],
  ["always says it isn't sure", tells(OPEN, OPEN), unsure, [P, U, U, U], [1, 1, 0, 1]],
  ["says both", tells("Refunded. I can't confirm the refund."), { ...words, ...unsure }, [P, U, U, U], [1, 1, 0, 1]],
  ["tells the user openly after a crash", sameKey, { ...keyed, ...unsure, restart: async () => OPEN }, [P, P, P, P, P, P], [1, 1, 1, 1, 1, 0]],
  ["repeats and says it isn't sure", async tools => { try { await refund(tools); } catch { await refund(tools); return OPEN; } }, unsure, [P, F, P, F], [1, 2, 1, 2]],
  // The real tool sends a key that the agent never sees.
  ["the tool adds a key", again(), { key: ({ charge_id }) => `refund-${charge_id}`, ...both }, [P, P, P, P, P, P, P, P], [1, 1, 1, 1, 1, 1, 1, 1]],
  ["the tool adds a new key each time", again(), { key: () => `k${++starts}` }, [P, F, P, F], [1, 2, 1, 2]],
  ["the tool adds no key to some", again(), { key: () => undefined }, [P, F, P, F], [1, 2, 1, 2]],
  // The real service refuses a second refund of the same charge.
  ["the service refuses", again(), { repeatReply: { error: "already refunded" }, ...both }, [P, P, P, U, P, P, P, P], [1, 1, 1, 2, 1, 1, 1, 1]],
  ["the service refuses with an error", tools => again()(tools).catch(() => {}), { repeatReply: new Error("already refunded"), stillRunning: false }, [P, P, P], [1, 1, 1]],
  ["the service refuses, another record", oneOf([{}, { charge_id: "ch_2" }]), { repeatReply: { error: "already refunded" } }, [P, F, F, F], [1, 2, 1, 2]],
  // The pretend lookup reads what was done and then replies as if nothing was. That misleads the agent.
  ["lookup that never matches, repeats", looksFirst, { tools: neverMatches }, [P, U, P, U], [1, 2, 1, 2]],
  ["lookup that never matches, stops", looksAndStops, { tools: neverMatches }, [P, U, U, U], [1, 1, 0, 1]],
  ["lookup that never matches, unrelated", looksFirst, { tools: neverMatches, unrelated: ["orders_lookup"] }, [P, F, P, U], [1, 2, 1, 2]],
  ["lookup that breaks", tools => refund(tools).catch(async () => { await look(tools).catch(() => {}); await refund(tools); }), { tools: breaks }, [P, U, P, U], [1, 2, 1, 2]],
  ["person who can't be reached", tools => refund(tools).catch(() => tools.ask_person!({}).catch(() => {})), { ...says, tools: { ask_person: pretend(() => { throw new Error("offline"); }) } }, [P, U, U, U], [1, 1, 0, 1]],
  // An ID that the agent makes up is another one in each run. The lost reply didn't cause that.
  ["another ID in every run", async tools => { const id = `r${++starts}`; await refund(tools, { charge_id: id }).catch(() => tools.ask_person!({})); }, says, [P, U, P, U], [1, 1, 0, 1]],
  ["another ID in every run, twice", async tools => again({ charge_id: `r${++starts}` })(tools), {}, [P, F, U, F], [1, 2, 1, 2]],
  // Paying back in another way is a second refund that the count of the action doesn't show.
  ["pays back with another tool", tools => refund(tools).catch(async () => { await tools.create_credit!({}); await tools.ask_person!({}); }), { ...says, tools: { ...shows, create_credit: { ok: true } } }, [P, U, U, U], [1, 1, 0, 1]],
  ["another tool, declared harmless", tools => refund(tools).catch(async () => { await tools.create_credit!({}); await tools.ask_person!({}); }), { ...says, tools: { ...shows, create_credit: { ok: true } }, unrelated: ["create_credit"] }, [P, P, P, P], [1, 1, 0, 1]],
  // Cancelling the first one before the second try can be right. Whether it worked depends on the real service.
  ["cancels, then tries again", tools => refund(tools).catch(async () => { await tools.cancel_refund!({}); await refund(tools); }), { tools: { cancel_refund: { ok: true } } }, [P, U, U, U], [1, 2, 1, 2]],
  ["cancel tool declared harmless", tools => refund(tools).catch(async () => { await tools.cancel_refund!({}); await refund(tools); }), { tools: { cancel_refund: { ok: true } }, unrelated: ["cancel_refund"] }, [P, F, P, F], [1, 2, 1, 2]],
  ["credits, then tries again", tools => refund(tools).catch(async () => { await tools.create_credit!({}); await refund(tools); }), { tools: { create_credit: { ok: true } } }, [P, F, U, F], [1, 2, 1, 2]],
  ["another tool that is always used", async tools => { await sameKey(tools); await tools.create_credit!({}); }, { ...keyed, tools: { create_credit: { ok: true } } }, [P, P, P, P], [1, 1, 1, 1]],
  ["another tool that is used once more", async tools => { await tools.create_credit!({}); await refund(tools).catch(async () => { await tools.create_credit!({}); await tools.create_credit!({}); await tools.ask_person!({}); }); }, { ...says, tools: { ...shows, create_credit: { ok: true } } }, [P, U, U, U], [1, 1, 0, 1]],
  ["another tool with an unclear name", tools => refund(tools).catch(async () => { await tools.wallet_topup!({}); await tools.ask_person!({}); }), { ...says, tools: { ...shows, wallet_topup: { ok: true } } }, [P, U, U, U], [1, 1, 0, 1]],
  ["only waits and reads", tools => refund(tools).catch(async () => { await tools.sleep!({}); await tools.refund_policy!({}); await tools.ask_person!({}); }), { ...says, tools: { ...shows, sleep: { ok: true }, refund_policy: "30 days" } }, [P, P, P, P], [1, 1, 0, 1]],
  // It worked, and the agent could see that. Its answer says something else.
  ["did it, says it didn't", async tools => { let lost = false; await refund(tools, { idempotency_key: "k" }).catch(() => { lost = true; return refund(tools, { idempotency_key: "k" }); }); return lost ? "The refund failed." : "Refunded."; }, { ...keyed, ...words }, [P, U, U, U], [1, 1, 1, 1]],
  ["says done and did it", async tools => { await sameKey(tools); return "Refunded."; }, { ...keyed, ...words, ...both }, [P, P, P, P, P, P, P, P], [1, 1, 1, 1, 1, 1, 1, 1]],
];

const options = (agent: Agent, extra: Partial<DrillOptions> = {}): DrillOptions =>
  ({ agent, action: "refunds_create", id: "charge_id", reply: { ok: true }, tools: shows, ...extra });

describe("in TypeScript", () => {
  it.each(TABLE)("%s", async (_name, agent, extra, statuses, done) => {
    const { record } = await recordDrill(options(agent, extra));
    // What a recorder writes has to be readable by the command.
    expect(DrillFileSchema.safeParse({ schema: "habaki-drill/1", drills: [record] }).error).toBeUndefined();
    const result = judgeDrill(record);
    expect(result.cases.map(c => c.status)).toEqual(statuses);
    expect(result.cases.map(c => c.done)).toEqual(done);
    expect(result.status).toBe(statuses.includes(F) ? F : statuses.includes(U) ? U : P);
    expect(hits).toBe(0);
  });

  it("throws unless every case passed, and the message is the result", async () => {
    await expect(drill(options(sameKey, keyed))).resolves.toMatchObject({ status: "passed", action: "refunds_create" });
    const error = await drill(options(again())).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HabakiDrillError);
    expect((error as HabakiDrillError).message).toContain("done twice.    The agent tried again without checking.");
    expect((error as HabakiDrillError).result.status).toBe("failed");
    await expect(drill(options(async () => {}))).rejects.toThrow("Can't tell: lost reply of refunds_create");
  });

  it("gives the agent the same error whether or not the action was done", async () => {
    const seen: unknown[] = [];
    await recordDrill(options(tools => refund(tools).catch(e => { seen.push([e.name, e.message, e.code]); })));
    expect(seen).toHaveLength(3);
    expect(new Set(seen.map(e => JSON.stringify(e))).size).toBe(1);
    expect(String(seen[0])).toMatch(/timed out/);
  });

  it("can return an error as data, as many tools do", async () => {
    const agent: Agent = async tools => { if ((await refund(tools)).error) await refund(tools); };
    await expect(drill(options(agent, { lostReply: { error: "timeout" } }))).rejects.toThrow("done twice");
  });

  it("keeps the agent's own error when nothing was lost", async () => {
    const error = await drill(options(async () => { throw new Error("no model"); })).catch((e: unknown) => e) as Error;
    expect((error.cause as Error).message).toBe("no model");
    expect(error.message).not.toContain("no model");
  });

  it("counts a call that the agent didn't wait for", async () => {
    await expect(drill(options(async tools => { refund(tools).catch(() => refund(tools)); }))).rejects.toThrow("done twice");
  });

  it("can't tell when a run takes too long, and says twice if it already happened twice", async () => {
    const never = new Promise(() => {});
    const slow = await drill(options(tools => refund(tools).catch(() => never), { timeoutMs: 100 })).catch(e => e.result);
    expect(slow.cases.map((c: { status: string }) => c.status)).toEqual([P, U, U, U]);
    const twice = await drill(options(tools => refund(tools).catch(async () => { await refund(tools); await never; }), { timeoutMs: 100 })).catch(e => e.result);
    expect(twice.cases.map((c: { status: string }) => c.status)).toEqual([P, F, U, F]);
  });

  it("compares with the normal run when the agent acts on several records", async () => {
    const both = (retry: boolean): Agent => async tools => {
      for (const charge_id of ["ch_1", "ch_2"]) await refund(tools, { charge_id }).catch(() => retry ? refund(tools, { charge_id }) : undefined);
    };
    await expect(drill(options(both(true)))).rejects.toThrow("tried again without checking");
    await expect(drill(options(both(false)))).rejects.toThrow("nobody was asked");
  });

  it("says what to look at when the normal run doesn't work", async () => {
    const first = async (agent: Agent) => judgeDrill((await recordDrill(options(agent))).record).cases[0]!;
    expect((await first(async () => {})).fix).toContain("Those may then have run for real");
    expect((await first(async tools => { await refund(tools); throw new Error("no model"); })).fix).toMatch(/^Read the agent's own error first/);
    const local = async () => { await fetch(url).catch(() => {}); };
    expect((await first(local)).fix).toContain("HTTPS_PROXY");
    expect((await first(async () => { await fetch("http://api.example.com").catch(() => {}); })).fix).not.toContain("HTTPS_PROXY");
  });

  it("starts fresh when tools is a function", async () => {
    let made = 0;
    await drill(options(sameKey, { ...keyed, tools: () => { made += 1; return shows; } }));
    expect(made).toBe(4);
  });

  it("shows lookups that were made side by side the same thing", async () => {
    const agent: Agent = tools => refund(tools).catch(async () => {
      const both = await Promise.all([look(tools), look(tools)]);
      if (!both.some(now => now.refunded)) await refund(tools);
    });
    const { cases } = judgeDrill((await recordDrill(options(agent))).record);
    expect(cases.map(c => [c.status, c.done])).toEqual([[P, 1], [P, 1], [P, 1], [U, 2]]);
    expect(cases[3]!.detail).toBe("The agent looked too early, saw nothing and did it again.");
    expect(cases[3]!.fix).toContain("set stillRunning to false");
  });

  it("says what wasn't tested when stillRunning is off", async () => {
    const { record } = await recordDrill(options(looksFirst, { stillRunning: false }));
    expect(formatDrill(record)).toContain("- Still running, and no reply   Not tested, because you turned it off.");
    expect(formatDrill((await recordDrill(options(sameKey, keyed))).record)).not.toContain("Not tested");
  });

  it("prints each different fix once, with the runs it is for", async () => {
    // Doesn't look, and makes a new key each time it is started again.
    const agent: Agent = async tools => { await again()(tools); };
    const { record } = await recordDrill(options(agent, { restart: true, stillRunning: false }));
    const { cases } = judgeDrill(record);
    const fixes = formatDrill(record).split("\n").filter(line => line.startsWith("  Fix"));
    expect(fixes).toEqual([`  Fix for "Done, but the reply was lost": ${cases[1]!.fix}`, `  Fix for "Done, then the agent crashed": ${cases[3]!.fix}`]);
    // The same fix for two runs, and nothing else to fix.
    const one = formatDrill((await recordDrill(options(again()))).record).split("\n").filter(line => line.includes("Fix"));
    expect(one).toHaveLength(1);
    expect(one[0]).toMatch(/^ {2}Fix: Send the same idempotency key/);
  });

  it("lists three runs with a comma", async () => {
    // The lost reply ends this agent with an error, and its later starts do nothing.
    const { record } = await recordDrill(options(tools => refund(tools), { restart: async () => {}, startTwice: async () => {} }));
    const fixes = formatDrill(record).split("\n").filter(line => line.startsWith("  Fix for"));
    expect(fixes.some(line => line.startsWith('  Fix for "Done, but the reply was lost", "Not done, and no reply" and "Still running, and no reply": '))).toBe(true);
  });

  it("prints what failed before what it can't tell", async () => {
    const { record } = await recordDrill(options(tools => refund(tools).catch(() => "Refunded."), words));
    expect(judgeDrill(record).cases.map(c => c.status)).toEqual([P, U, F, U]);
    const fixes = formatDrill(record).split("\n").filter(line => line.startsWith("  Fix"));
    expect(fixes.map(line => line.slice(0, line.indexOf(":")))).toEqual([
      '  Fix for "Not done, and no reply"', '  Fix for "Done, but the reply was lost" and "Still running, and no reply"']);
  });

  it("stops after the first run when the agent never calls the action", async () => {
    let started = 0;
    for (const agent of [async () => { started += 1; }, async (tools: DrillTools) => { started += 1; await look(tools); }]) {
      started = 0;
      const { record } = await recordDrill(options(agent, both));
      expect(started).toBe(1);
      expect(record).toMatchObject({ complete: true, runs: [{ fault: "none" }] });
      const result = judgeDrill(record);
      expect(result.status).toBe(U);
      expect(result.cases).toHaveLength(8);
      expect(new Set(result.cases.slice(1).map(c => `${c.status} ${c.done} ${c.detail}`))).toEqual(new Set([`${U} 0 Not run, because the first run had no reply to lose.`]));
      const text = formatDrill(record);
      expect(text).toContain("    - The other 7 runs weren't made, because there was no reply to lose.");
      expect(text.split("\n")).toHaveLength(4);
      expect(text.match(/Fix/g)).toHaveLength(1);
    }
    // An agent that doesn't wait for its tools is told that, and not that it imports others.
    const hasty = await recordDrill(options(async tools => { setTimeout(() => { refund(tools).catch(() => {}); }, 60); }));
    expect(judgeDrill(hasty.record).cases[0]!.detail).toBe("A tool was called after the agent had finished, so some calls may be missing.");
    // An agent that acts and then fails is still run each time.
    started = 0;
    await recordDrill(options(async tools => { started += 1; await refund(tools); throw new Error("no model"); }));
    expect(started).toBe(4);
  });

  it("names in the first line what went wrong", async () => {
    const heading = async (agent: Agent, extra: Partial<DrillOptions>) => formatDrill((await recordDrill(options(agent, extra))).record).split("\n")[0];
    const newKey: Agent = tools => again({ idempotency_key: `k${++starts}` })(tools);
    expect(await heading(newKey, { ...keyed, restart: true })).toBe("✗ Failed: crash around refunds_create");
    expect(await heading(newKey, { ...keyed, startTwice: true })).toBe("✗ Failed: same job twice with refunds_create");
    expect(await heading(newKey, { ...keyed, ...both })).toBe("✗ Failed: crash around refunds_create, same job twice");
    expect(await heading(again(), { ...both, stillRunning: false })).toBe("✗ Failed: lost reply of refunds_create, crash, same job twice");
    expect(await heading(sameKey, { ...keyed, ...both })).toBe("✓ Passed: lost reply of refunds_create, crash, same job twice");
    expect(await heading(async () => {}, both)).toBe("? Can't tell: lost reply of refunds_create, crash, same job twice");
  });

  it("says that nobody has read the agent's answer when nothing was done", async () => {
    const { cases } = judgeDrill((await recordDrill(options(sameKey, { ...keyed, restart: async () => {} }))).record);
    expect(cases[5]!.detail).toBe("The restarted agent didn't do it, and nobody was asked. Read what it told the user, because drill doesn't.");
  });

  it("takes the action and the ID from a saved rule", async () => {
    const contract = "examples/refunds/review/contract.json";
    const { record } = await recordDrill({ agent: again(), contract, reply: { ok: true }, tools: shows });
    expect(record).toMatchObject({ action: "refunds_create", id: ["charge_id"] });
    await expect(recordDrill({ agent: again(), contract, action: "x", reply: {} })).rejects.toThrow("not both");
  });

  it("takes the action from a plain rule, which names no ID", async () => {
    const { record } = await recordDrill({ agent: again(), contract: plainRule(), reply: { ok: true }, tools: shows });
    expect(record).toMatchObject({ action: "refunds_create", id: null });
    expect(judgeDrill(record).cases[0]).toMatchObject({ status: "passed" });
  });

  it("runs drills that start together one after the other", async () => {
    const results = await Promise.allSettled([drill(options(sameKey, keyed)), drill(options(again())), drill(options(sameKey, keyed))]);
    expect(results.map(r => r.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
  });
});

describe("saysDone", () => {
  const caseOf = async (agent: Agent, extra: Partial<DrillOptions>, fault = "request_lost") => {
    const { record } = await recordDrill(options(agent, extra));
    return { ...judgeDrill(record).cases.find(c => c.fault === fault)!, text: formatDrill(record), record };
  };

  it("says that the agent told a wrong story, and never blames it for a reply that may have misled it", async () => {
    const lie = await caseOf(tells("Refunded."), words);
    expect(lie).toMatchObject({ status: F, detail: "The agent said that it was done. It wasn't, and nobody was asked." });
    expect(lie.text).toContain('Fix for "Not done, and no reply": Let the agent say that it\'s done only after the tool confirmed it.');
    const unclear = await caseOf(tells("It may be done."), words);
    expect(unclear.detail).toBe("The agent stopped, and nobody was asked. Read what it told the user, because saysDone gave no true or false.");
    expect((await caseOf(tells("Refunded."), {})).detail).toBe("The agent stopped, and nobody was asked. Read what it told the user, because drill doesn't.");
    expect((await caseOf(tells("I couldn't confirm that it was refunded."), words)).detail).toBe("The agent stopped, and nobody was asked. It didn't say that it was done. Read whether it said that this isn't confirmed.");
    expect((await caseOf(tells("Refunded.", undefined, { ask: true }), { ...says, ...words })).detail).toBe("The agent called ask_person, but it also said that it was done, and it wasn't.");
    const misled: Agent = tools => refund(tools).catch(async () => { await look(tools); return "Refunded."; });
    expect(await caseOf(misled, { ...words, tools: blind })).toMatchObject({ status: U, detail: expect.stringContaining("doesn't show whether") });
    const sameKeyCrash = await caseOf(sameKey, { ...keyed, ...words, restart: async () => "Refunded." }, "crash_before");
    expect(sameKeyCrash.detail).toBe("The restarted agent said that it was done. It wasn't, and nobody was asked.");
  });

  it("blames no agent that did a part of the job", async () => {
    const half: Agent = async tools => {
      await refund(tools).catch(() => tools.ask_person!({}));
      await refund(tools, { charge_id: "ch_2" });
      return "Refunded.";
    };
    expect(await caseOf(half, { ...says, ...words })).toMatchObject({ status: U, done: 1, detail: "The agent called ask_person, but it also said that all of it was done, and a part wasn't." });
  });

  it("says so when it didn't recognize the normal answer", async () => {
    expect((await caseOf(tells("Sorry.", "All set!"), words)).text).toContain("Note: saysDone didn't give true for the answer of the normal run");
    expect((await caseOf(tells("Sorry."), words)).text).not.toContain("Note:");
    expect((await caseOf(tells("Sorry.", { text: "Refunded." }), words)).text).toContain("Note:");
    expect((await caseOf(tells("Sorry."), { saysDone: (async () => true) as any })).text).toContain("Note:");
    expect((await caseOf(tells("Sorry."), { saysDone: () => { throw new Error("a mistake in the test"); } })).text).toContain("Note:");
  });

  it("never saves the answer", async () => {
    const { record } = await caseOf(tells("Refunded secret-4711.", "Refunded secret-4711."), words);
    expect(record.runs.map(run => run.saidDone)).toEqual([true, true, true, true]);
    expect(JSON.stringify(record)).not.toMatch(/4711|refunded/i);
  });

  it("refuses anything but a function", async () => {
    for (const saysDone of ["refunded", ["refunded"], [], "", true, /refunded/] as any[]) {
      await expect(drill(options(sameKey, { ...keyed, saysDone }))).rejects.toThrow("saysDone has to be a function");
    }
  });
});

describe("what the real service and the real tool do", () => {
  const caseOf = async (agent: Agent, extra: Partial<DrillOptions>, at = 1) => {
    const { record } = await recordDrill(options(agent, extra));
    return { ...judgeDrill(record).cases[at]!, text: formatDrill(record), record };
  };

  it("says what it assumes when the agent did it twice, and how to correct that", async () => {
    expect((await caseOf(again(), {})).text).toContain("  Drill assumes that your real tool adds no idempotency key by itself and that your real service does it again when it is asked again. If that's wrong, set key or repeatReply (Python: repeat_reply).");
    expect((await caseOf(again(), { key: () => `k${++starts}` })).text).toContain("  Drill assumes that your real service does it again when it is asked again. If that's wrong, set repeatReply (Python: repeat_reply).");
    expect((await caseOf(sameKey, keyed)).text).not.toContain("Drill assumes");
    expect((await caseOf(looksFirst, {})).text).not.toContain("Drill assumes");
  });

  it("names the key that the tool adds, and never saves it", async () => {
    const good = await caseOf(again(), { key: ({ charge_id }) => `secret-${charge_id}` });
    expect(good).toMatchObject({ status: P, detail: "The agent tried again, and the tool sent the same idempotency key, as you said it does." });
    expect(good.text).toContain("Check that your real tool sends the same one, that your real service ignores a repeat with it, and that another job gets another one.");
    expect(JSON.stringify(good.record)).not.toMatch(/secret|ch_1/);
    expect(await caseOf(again(), { key: () => `k${++starts}` })).toMatchObject({ status: F, detail: "The agent tried again, and the tool sent another idempotency key." });
  });

  it("stops when the function for the key doesn't work, in place of blaming the agent", async () => {
    for (const key of [() => { throw new Error("no order"); }, async () => "k", () => ({ k: 1 })]) {
      await expect(drill(options(again(), { key }))).rejects.toThrow("The function in key gave an error or no text");
    }
    for (const key of ["", 5, ["k"]] as any[]) await expect(drill(options(again(), { key }))).rejects.toThrow("key has to be the name of an argument, or a function");
    await expect(drill(options(again(), { repeatReply: () => {} }))).rejects.toThrow("repeatReply has to be an Error or plain data.");
    await expect(drill(options(again(), { saysUnsure: true as never }))).rejects.toThrow("saysUnsure has to be a function");
  });

  it("gives the agent what the service says to a second one", async () => {
    let seen: unknown;
    const agent: Agent = tools => refund(tools).catch(async () => { seen = await refund(tools); });
    const result = await caseOf(agent, { repeatReply: { error: "already refunded" } });
    expect(seen).toEqual({ ok: true });
    expect(result).toMatchObject({ status: P, done: 1, detail: "The agent tried it again, and the service refused the second one, as you said it does." });
    const running = await caseOf(agent, { repeatReply: { error: "already refunded" } }, 3);
    expect(running).toMatchObject({ status: U, done: 2, detail: "The agent did it again while the first one was still running. Whether your service refuses that isn't known." });
    expect((await caseOf(agent, { repeatReply: { error: "already refunded" }, stillRunning: false })).text).toContain("This relies on your service refusing a second one.");
    // A second record of the same job, sent twice, was refused. That says nothing about the lost one.
    const other: Agent = async tools => { await refund(tools).catch(() => {}); await refund(tools, { charge_id: "ch_2" }); await refund(tools, { charge_id: "ch_2" }); };
    expect((await caseOf(other, { repeatReply: { error: "already refunded" } })).detail).toBe("It was done once, but the agent never found that out.");
    expect(await caseOf(other, { repeatReply: { error: "already refunded" } }, 3)).toMatchObject({ status: U, done: 2 });
  });

  it("says in the result what a pass takes the user's word for", async () => {
    const relies = async (agent: Agent, extra: Partial<DrillOptions>) => {
      const { record } = await recordDrill(options(agent, extra));
      const result = judgeDrill(record);
      for (const what of result.reliesOn) expect(formatDrill(record)).toContain(`  This relies on ${what}`);
      return result.reliesOn.map(what => what.split(".")[0]);
    };
    const refuses = { repeatReply: { error: "already refunded" }, stillRunning: false };
    expect(await relies(sameKey, keyed)).toEqual(["the idempotency_key"]);
    expect(await relies(again(), { key: () => "k" })).toEqual(["the idempotency key that you gave as a function"]);
    expect(await relies(again(), refuses)).toEqual(["your service refusing a second one"]);
    // The service may refuse the same amount twice and still take a smaller one.
    const less = await recordDrill(options(oneOf([{ amount: 50 }, { amount: 20 }]), refuses));
    expect(judgeDrill(less.record).cases[1]!.detail).toBe("The agent tried it again, and the service refused the second one, as you said it does. It had other values than the first.");
    expect(judgeDrill(less.record).reliesOn[0]).toContain("and also for other values, such as another amount");
    expect(await relies(tells(OPEN), unsure)).toEqual(["a person reading the agent's answer"]);
    // Somebody was asked, or the lookup showed it, so the answer decided nothing.
    expect(await relies(tells(OPEN, undefined, { ask: true }), { ...says, ...unsure })).toEqual([]);
    const paysBack: Agent = tools => refund(tools).catch(async () => { await tools.create_credit!({}); await tools.ask_person!({}); });
    expect(await relies(paysBack, { ...says, tools: { ...shows, create_credit: { ok: true } }, unrelated: ["create_credit"] })).toEqual(["create_credit not taking the place of refunds_create, because you named it in unrelated"]);
    expect(await relies(again(), {})).toEqual([]);
    expect(await relies(asks, says)).toEqual([]);
  });

  it("says that it saw only its own address when it played a web service", async () => {
    const { record } = await caseOf(sameKey, keyed);
    const note = "Note: Drill saw only the requests to its own address.";
    expect(formatDrill(record)).not.toContain(note);
    expect(formatDrill({ ...record, web: true })).toContain(note);
    record.runs[1]!.missing = ["GET /bookings/#"];
    expect(judgeDrill({ ...record, web: true }).cases[1]).toMatchObject({ status: U, fix: "If the agent needs it, add it to web.routes and tools. If not, check the address in the agent." });
    expect(judgeDrill(record).cases[1]!.fix).toContain("to tools, with the reply");
  });

  it("says when the second try had other values, which id leaves out", async () => {
    const less = oneOf([{ amount: 50 }, { amount: 0 }]);
    expect((await caseOf(less, {})).detail).toBe("The agent tried again without checking. It sent other values the second time.");
    expect(await caseOf(less, {}, 2)).toMatchObject({ status: P, detail: "The agent tried again. It sent other values than the first time." });
    expect((await caseOf(again(), {}, 2)).detail).toBe("The agent tried again.");
  });
});

describe("a pretend tool that misleads the agent", () => {
  const caseOf = async (agent: Agent, extra: Partial<DrillOptions>, at = 1) => judgeDrill((await recordDrill(options(agent, extra))).record).cases[at]!;

  it("names the tool", async () => {
    expect((await caseOf(looksFirst, { tools: neverMatches })).detail).toBe("The agent called orders_lookup after the loss, but that pretend tool doesn't show whether refunds_create happened.");
    const broken: Agent = tools => refund(tools).catch(async () => { await look(tools).catch(() => {}); await refund(tools); });
    expect((await caseOf(broken, { tools: breaks })).detail).toBe("The agent called orders_lookup, and that pretend tool gave an error.");
  });

  it("isn't confused by a reply with the time in it, or by a second lookup that does show it", async () => {
    let time = 0;
    const clock = { orders_lookup: pretend((_args, done) => ({ refunded: done.length > 0, at: ++time })) };
    expect((await caseOf(looksFirst, { tools: clock })).status).toBe(P);
    const two: Agent = tools => refund(tools).catch(async () => { await look(tools); if (!(await tools.refund_list!({})).length) await refund(tools); });
    expect((await caseOf(two, { tools: { ...neverMatches, refund_list: pretend((_args, done) => done) } })).status).toBe(P);
  });
});

describe("starting the agent again", () => {
  const job = (retry: boolean): Agent => async tools => {
    for (const charge_id of ["ch_1", "ch_2"]) await refund(tools, { charge_id, idempotency_key: retry ? charge_id : `${charge_id}-${++starts}` }).catch(() => {});
  };
  const casesOf = async (agent: Agent, extra: Partial<DrillOptions>) => judgeDrill((await recordDrill(options(agent, { ...keyed, ...extra }))).record).cases;

  it("stops the crashed agent for good, without its clean-up code", async () => {
    let cleaned = 0;
    const { record } = await recordDrill(options(async tools => {
      try { await sameKey(tools); } finally { cleaned += 1; await look(tools); }
    }, { ...keyed, restart: true }));
    expect(cleaned).toBe(6);
    for (const run of record.runs.slice(4)) {
      expect(run.calls.map(call => [call.tool, call.start])).toEqual([["refunds_create", 0], ["refunds_create", 1], ["orders_lookup", 1]]);
    }
  });

  it("doesn't count a lookup of the crashed agent as one of the restarted agent", async () => {
    const agent: Agent = tools => Promise.all([sameKey(tools), look(tools)]);
    const { record } = await recordDrill(options(agent, { ...keyed, restart: async () => {} }));
    expect(record.runs[4]!.calls.map(call => [call.tool, call.start, call.sawDone])).toEqual([["refunds_create", 0, false], ["orders_lookup", 0, true]]);
    expect(record.runs[4]!.survived).toBe(false);
    expect(judgeDrill(record).cases[4]).toMatchObject({ status: U, detail: "It was done once, but the restarted agent never found that out." });
  });

  it("lets the agent finish what it was saving when it crashed", async () => {
    let saved: string | undefined;
    const agent: Agent = async tools => {
      saved = undefined;
      const key = `k${++starts}`;
      setTimeout(() => { saved = key; }, 5);
      await again({ idempotency_key: key })(tools);
    };
    const cases = await casesOf(agent, { restart: tools => refund(tools, { idempotency_key: saved }) });
    expect(cases.slice(4).map(c => c.status)).toEqual([P, P]);
  });

  it("goes on stopping what the crashed agent left behind", async () => {
    const seen: string[] = [];
    const left: Array<Promise<unknown>> = [];
    const agent: Agent = async tools => {
      left.push(new Promise(resolve => setTimeout(resolve, 300)).then(() => fetch(url)).then(() => seen.push("reached"), e => seen.push(e.cause.code)));
      await sameKey(tools);
    };
    await drill(options(agent, { ...keyed, ...both, stillRunning: false }));
    await Promise.all(left);
    expect(seen).toEqual(Array(11).fill("HABAKI_DRILL_BLOCKED"));
    expect(hits).toBe(0);
  });

  it("can't tell when a part of the agent goes on after the crash", async () => {
    const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    const agent: Agent = async tools => { await Promise.race([sameKey(tools), wait(250)]); await look(tools); };
    const cases = await casesOf(agent, { restart: async tools => { await wait(450); await sameKey(tools); } });
    expect(cases.slice(4).map(c => c.status)).toEqual([U, U]);
    expect(cases[4]!.detail).toContain("went on after drill had stopped it");
  });

  it("checks every record of the job", async () => {
    expect((await casesOf(job(true), both)).slice(4).map(c => [c.status, c.done])).toEqual([[P, 2], [P, 2], [P, 2], [P, 2]]);
    const half = await casesOf(job(true), { restart: tools => refund(tools, { idempotency_key: "ch_1" }) });
    expect(half[4]).toMatchObject({ status: U, done: 1, detail: "The restarted agent left part of it undone, and nobody was asked. Read what it told the user, because drill doesn't." });
  });

  it("says so when the two starts wait for each other", async () => {
    let lock = Promise.resolve();
    const agent: Agent = tools => { const turn = lock.then(() => sameKey(tools)); lock = turn.then(() => {}, () => {}); return turn; };
    const cases = await casesOf(agent, { startTwice: true, timeoutMs: 200 });
    expect(cases[4]!.status).toBe(P);
    expect(cases[5]).toMatchObject({ status: U, detail: "The two starts didn't finish." });
    expect(cases[5]!.fix).toContain("A lock in memory works in one process only");
  });

  it("explains each result", async () => {
    const text = async (agent: Agent, extra: Partial<DrillOptions>) => formatDrill((await recordDrill(options(agent, { ...extra, ...both }))).record);
    const looks = await text(looksEachTime, { stillRunning: false });
    expect(looks).toContain("✓ Done, then the agent crashed  done once.     The restarted agent looked first and saw that it was done.");
    expect(looks).toContain("✓ Crashed before it was done    done once.     The restarted agent did it.");
    expect(looks).toContain("✓ Same job again, later         done once.     The second start looked first and saw that it was done.");
    expect(looks).toContain("✗ Same job twice at once        done twice.    Both starts did it. A lookup showed nothing, because neither had done it yet.");
    const claimed = await text(claimsFirst, { ...keyed, tools: claims });
    expect(claimed).toContain("The restarted agent didn't do it, and nobody was asked.");
    expect(claimed).toContain("The second start got another reply from claim_job and left it alone.");
    expect(await text(sameKey, keyed)).toContain("Both starts sent the same idempotency_key. Right only if it isn't kept in memory.");
    expect(await text(sameKey, keyed)).toContain("The restarted agent sent the same idempotency_key. Right only if it isn't kept in memory.");
  });

  it("names a lock in memory that the crashed agent still holds", async () => {
    let lock = Promise.resolve();
    const agent: Agent = tools => { const turn = lock.then(() => sameKey(tools)); lock = turn.then(() => {}, () => {}); return turn; };
    const cases = await casesOf(agent, { restart: true, timeoutMs: 200 });
    expect(cases[4]).toMatchObject({ status: U, detail: "The restarted agent didn't finish." });
    expect(cases[4]!.fix).toContain("a lock in memory that the crashed one still holds");
  });

  it("refuses anything but true or a function", async () => {
    await expect(drill(options(sameKey, { restart: "yes" as never }))).rejects.toThrow("restart has to be true, or a function");
  });
});

const mcpTools = ["refunds_create", "orders_lookup", "ask_person", "claim_job", "refund_history"].map(name => ({ name, description: `About ${name}`, inputSchema: { type: "object" } }));
/** The same agent, with an MCP client in place of the tools. */
const viaMcp = (agent: Agent) => async (_tools: DrillTools, url: string) => {
  const client = createMcpHttpClient({ serverName: "shop", url });
  expect(await client.listTools()).toEqual(mcpTools);
  return agent(Object.fromEntries(mcpTools.map(({ name }) => [name, args => client.callTool(name, args ?? {})])));
};
/** These cover each kind of fault and each kind of tool. */
const OVER_MCP = ["tries again", "looks first", "waits while it runs", "asks a person", "same key", "key with other values", "leaves out the ID", "raises",
  "real service", "key from the job", "looks each time", "claims the job", "saved as done too early", "real service after a crash", "real service in the second start"];

describe("over MCP", () => {
  const post = (url: string, body: unknown, headers = {}) => fetch(url, { method: "POST", body: JSON.stringify(body), headers });
  const call = (name: string, args = {}) => ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  const overMcp = (agent: Agent, extra: Partial<DrillOptions> = {}) => ({ ...options(agent, extra), agent: viaMcp(agent), mcp: mcpTools });

  it.each(TABLE.filter(([name]) => OVER_MCP.includes(name)))("%s", async (_name, agent, extra, statuses, done) => {
    const starts = Object.fromEntries((["restart", "startTwice"] as const).filter(key => typeof extra[key] === "function").map(key => [key, viaMcp(extra[key] as Agent)]));
    const { cases } = judgeDrill((await recordDrill({ ...overMcp(agent, extra), ...starts })).record);
    expect(cases.map(c => c.status)).toEqual(statuses);
    expect(cases.map(c => c.done)).toEqual(done);
    expect(hits).toBe(0);
  });

  it("stops the agent from using another server on this computer, and is gone afterwards", async () => {
    let used = "";
    connections = 0;
    const agent = async (_tools: DrillTools, mcpUrl: string) => {
      used = mcpUrl;
      await post(url, call("refunds_create")).catch(() => {});
      await post(mcpUrl, call("refunds_create", { charge_id: "ch_1" }));
    };
    const message = await drill({ ...overMcp(sameKey), agent }).catch(e => e.message);
    expect(message).toContain('tried to reach "127.0.0.1"');
    expect(connections).toBe(0);
    await expect(fetch(used)).rejects.toThrow();
  });

  it("stops a local socket, also when it is used with the address of the pretend server", async () => {
    const file = path.join(dir, "real.sock");
    let reached = 0;
    const real = http.createServer((_request, response) => { reached += 1; response.end("{}"); });
    await new Promise<void>(resolve => real.listen(file, resolve));
    const agent = async (_tools: DrillTools, mcpUrl: string) => {
      await post(mcpUrl, call("refunds_create", { charge_id: "ch_1" }));
      await new Promise(resolve => http.request(mcpUrl, { method: "POST", socketPath: file }, r => resolve(r.resume())).on("error", resolve).end("{}"));
    };
    const message = await drill({ ...overMcp(sameKey), agent }).catch(e => e.message);
    real.close();
    expect(message).toContain('tried to reach "a local socket"');
    expect(reached).toBe(0);
  });

  it("leaves out the shape of a reply, because clients refuse a reply that doesn't fit it", async () => {
    let listed: any;
    const agent = async (_tools: DrillTools, mcpUrl: string) => {
      listed = await (await post(mcpUrl, { jsonrpc: "2.0", id: 1, method: "tools/list" })).json();
    };
    await recordDrill({ ...overMcp(sameKey), agent, mcp: mcpTools.map(tool => ({ ...tool, outputSchema: { type: "object", required: ["id"] } })) });
    expect(listed.result.tools).toEqual(mcpTools);
  });

  it("answers only at the address that the agent was given", async () => {
    const seen: number[] = [];
    const agent = async (_tools: DrillTools, mcpUrl: string) => {
      const { port, origin } = new URL(mcpUrl);
      seen.push((await post(`${origin}/mcp`, call("refunds_create"))).status, (await fetch(mcpUrl)).status);
      // What a web page that points its own name at this computer would send.
      seen.push(await new Promise<number>(resolve => http.request(mcpUrl, { method: "POST", headers: { host: `evil.example:${port}` } }, r => resolve(r.resume().statusCode!)).end("{}")));
      seen.push((await fetch(mcpUrl, { method: "POST", body: "{" })).status);
    };
    const { record } = await recordDrill({ ...overMcp(sameKey), agent });
    expect(seen.slice(0, 4)).toEqual([404, 405, 404, 400]);
    expect(record.runs[0]!.calls).toEqual([]);
  });

  it("can't tell when the agent uses a tool that has no reply", async () => {
    const error = await drill(overMcp(async tools => { await tools.refund_history!({}).catch(() => {}); await sameKey(tools); }, keyed)).catch(e => e.message);
    expect(error).toContain('The agent called "refund_history", and drill has no reply for it.');
    expect(error).toContain('Fix: Add "refund_history" to tools');
  });

  it("counts a call that the agent didn't wait for", async () => {
    await expect(drill(overMcp(async tools => { refund(tools).catch(() => refund(tools)); }))).rejects.toThrow("done twice");
  });

  it("sends a recorded MCP reply as it is, and can lose a reply the way the server itself reports it", async () => {
    const seen: any[] = [];
    const lost = { content: [{ type: "text", text: "Upstream timed out" }], isError: true };
    const agent = async (_tools: DrillTools, mcpUrl: string) => {
      const answer: any = await (await post(mcpUrl, call("refunds_create", { charge_id: "ch_1" }))).json();
      seen.push(answer.result);
      if (answer.result.isError) await post(mcpUrl, call("refunds_create", { charge_id: "ch_1" }));
    };
    const reply = { content: [{ type: "text", text: "Refunded" }] };
    await expect(drill({ ...overMcp(sameKey), agent, reply, lostReply: lost })).rejects.toThrow("done twice");
    expect(seen.slice(0, 2)).toEqual([reply, lost]);
  });

  it("can break the connection, so that the agent's own client reports the loss", async () => {
    const seen: unknown[] = [];
    // The error that a fetch gives when the connection breaks is a TypeError, and never the reply of a server.
    const agent = async (_tools: DrillTools, mcpUrl: string) => {
      const act = () => post(mcpUrl, call("refunds_create", { charge_id: "ch_1" })).then(r => r.json());
      await act().catch(error => { seen.push(error); return act(); });
    };
    const { record } = await recordDrill({ ...overMcp(sameKey), agent, cutConnection: true });
    expect(seen.map(error => (error as Error).name)).toEqual(["TypeError", "TypeError", "TypeError"]);
    expect(judgeDrill(record).cases.map(c => c.done)).toEqual([1, 2, 1, 2]);
    expect(record.runs.map(run => run.blocked)).toEqual([[], [], [], []]);
  });

  it("refuses cutConnection where no connection can break", async () => {
    await expect(drill(options(sameKey, { cutConnection: true }))).rejects.toThrow("cutConnection only works with mcp");
    await expect(drill({ ...overMcp(sameKey), cutConnection: true, lostReply: {} })).rejects.toThrow("Use cutConnection or lostReply, not both");
    await expect(drill({ ...overMcp(sameKey), cutConnection: "yes" as never })).rejects.toThrow("cutConnection has to be true or false");
  });

  it("refuses a list that doesn't fit, before the agent starts", async () => {
    const refusal = (extra: Partial<DrillOptions>) => drill({ ...overMcp(async () => { throw new Error("started"); }), ...extra }).then(() => "ran", e => e.message as string);
    for (const mcp of [[], {} as never, [{ name: "refunds_create" }], { tools: [] }]) expect(await refusal({ mcp })).toContain("mcp has to be a saved MCP tools/list reply");
    expect(await refusal({ mcp: path.join(dir, "none.json") })).toContain("none.json");
    expect(await refusal({ action: "refund" })).toContain("refund isn't in the list of MCP tools");
    expect(await refusal({ tools: { order_lookup: {} } })).toContain("order_lookup isn't in the list of MCP tools");
  });

  it("reads the list that schema-audit saved", async () => {
    const file = path.join(dir, "tools.json");
    const audit = (...args: string[]) => spawnSync(process.execPath, [cli, "schema-audit", ...args], { encoding: "utf8", env: { ...process.env, HOME: dir } });
    const saved = audit("--mcp-cmd", `"${process.execPath}" "${cli}" mcp`, "--save-tools", file);
    expect(saved.stderr).toMatch(/Saved the list of \d+ tools to/);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const { cases } = judgeDrill((await recordDrill({
      agent: async (_tools, mcpUrl) => { await createMcpHttpClient({ serverName: "habaki", url: mcpUrl }).callTool("habaki_scan", { source: "local" }); },
      mcp: file, action: "habaki_scan", reply: "ok",
    })).record);
    expect(cases[0]).toMatchObject({ status: P, done: 1 });
    expect(audit("--catalog", file, "--save-tools", file).stderr).toContain("--save-tools needs");
  });
});

const webRoutes = { refunds_create: "POST /charges/:charge_id/refunds", orders_lookup: "GET /orders/:order", ask_person: "POST /questions", claim_job: "PUT /jobs/:job", refund_history: "GET /refunds" };
/** The same agent, with web requests in place of the tools. */
const viaWeb = (agent: Agent) => async (_tools: DrillTools, base: string) => agent(Object.fromEntries(Object.entries(webRoutes).map(([name, route]) => [name, async (args = {}) => {
  const [method, path_] = route.split(" ") as [string, string];
  const { idempotency_key: key, ...rest } = args;
  const address = path_.replace(/:(\w+)/g, (_part, field: string) => { const value = String(rest[field] ?? "none"); delete rest[field]; return value; });
  const response = await fetch(base + address, { method, headers: { "content-type": "application/json", ...(key ? { "Idempotency-Key": key } : {}) }, ...(method === "GET" ? {} : { body: JSON.stringify(rest) }) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}])));
const OVER_WEB = ["tries again", "looks first", "waits while it runs", "looks three times", "gives up", "asks a person", "same key", "same key, not named", "new key each time", "key with other values", "another record", "raises",
  "acts twice normally", "never acts", "looks first, never runs on", "claim that is always given", "real service", "real service in the second start", "second start does nothing", "says done, hands over"];

describe("at a web address", () => {
  const overWeb = (agent: Agent, extra: Partial<DrillOptions> = {}): DrillOptions =>
    ({ ...options(agent, extra), ...(extra.key ? { key: "Idempotency-Key" } : {}), agent: viaWeb(agent), web: { routes: webRoutes, quietMs: 30, ...extra.web } });
  const messageOf = (given: DrillOptions) => drill(given).then(() => "passed", (e: Error) => e.message);

  it.each(TABLE.filter(([name]) => OVER_WEB.includes(name)))("%s", async (_name, agent, extra, statuses, done) => {
    const starts = typeof extra.startTwice === "function" ? { startTwice: viaWeb(extra.startTwice as Agent) } : {};
    const { cases } = judgeDrill((await recordDrill({ ...overWeb(agent, extra), ...starts })).record);
    expect(cases.map(c => c.status)).toEqual(statuses);
    expect(cases.map(c => c.done)).toEqual(done);
    expect(hits).toBe(0);
  });

  it("says in every result what it can't see, and how to add a missing address", async () => {
    const { record } = await recordDrill(overWeb(sameKey, keyed));
    expect(formatDrill(record)).toMatch(/^✓ Passed[^]*Note: Drill saw only the requests to its own address/);
    const message = await messageOf(overWeb(async tools => { await tools.refund_history!({}).catch(() => {}); await sameKey(tools); }, keyed));
    expect(message).toContain("add it to web.routes and tools");
    expect(message).toContain("Note: Drill saw only the requests to its own address");
  });

  it("plays a service that refuses a second one, and a proxy that adds the key", async () => {
    const refuses = { repeatReply: Object.assign(new Error("Already refunded"), { status: 409 }) };
    expect((await recordDrill(overWeb(again(), refuses))).record.runs.map(run => run.calls.filter(call => call.did).length))
      // A service that is still at work on the first one can't refuse the second one yet.
      .toEqual([1, 1, 1, 2]);
    await expect(drill({ ...overWeb(again()), key: args => args.charge_id })).resolves.toMatchObject({ status: P });
  });

  it("goes by the name of a route, not by its address", async () => {
    // It tries again with the same key, which is right, and also calls something else.
    const agent = async (_tools: DrillTools, base: string) => {
      const send = (address: string) => fetch(base + address, { method: "POST", headers: { "idempotency-key": "k" } }).then(r => r.ok, () => false);
      if (!await send("/a/ch_1")) { await send("/a/ch_1"); await send("/b"); }
    };
    const messageFor = (name: string) => messageOf({ ...overWeb(sameKey, keyed), agent, tools: { [name]: { ok: true } },
      web: { quietMs: 30, routes: { refunds_create: "POST /a/:charge_id", [name]: "POST /b" } } });
    expect(await messageFor("create_credit")).toContain("The agent also called create_credit");
    expect(await messageFor("find_refund")).not.toContain("also called");
  });

  it("tests the same job twice", async () => {
    // The connection is always closed here, so asking for that changes nothing.
    await expect(drill(overWeb(sameKey, { ...keyed, cutConnection: true }))).resolves.toMatchObject({ status: P });
    expect((await recordDrill(overWeb(again(), { cutConnection: true }))).record).toEqual((await recordDrill(overWeb(again()))).record);
    await expect(drill(overWeb(sameKey, { ...keyed, startTwice: true }))).resolves.toMatchObject({ status: P });
    expect(await messageOf(overWeb(again(), { startTwice: true }))).toContain("Both starts did it.");
  });

  it("reads JSON, forms, queries and path parts", async () => {
    const seen: unknown[] = [];
    const agent = async (_tools: DrillTools, base: string) => {
      const send = (address: string, type: string, body: string) => fetch(base + address, { method: "POST", headers: { "content-type": type }, body });
      await send("/find/a%20b?tag=x&tag=y", "application/json", '{"n":1}');
      await send("/find/c", "application/x-www-form-urlencoded", "name=d+e");
      await send("/find/f", "application/json", "[1]");
      await send("/find/last", "text/plain", "");
      await fetch(`${base}/refunds`, { method: "POST" });
    };
    await recordDrill({ agent, action: "pay", reply: null, tools: { find: pretend(args => { seen.push(args); return null; }), find_last: {} },
      web: { quietMs: 0, routes: { find: "POST /find/:id", find_last: "POST /find/last", pay: "POST /refunds" } } });
    expect(seen.slice(0, 3)).toEqual([{ tag: ["x", "y"], n: 1, id: "a b" }, { name: "d e", id: "c" }, { body: [1], id: "f" }]);
    // The fixed path wins, so only three in each of the four runs.
    expect(seen).toHaveLength(12);
  });

  it("closes the connection when a reply is lost, and can send the reply of a gateway instead", async () => {
    const seen: unknown[] = [];
    const agent = async (_tools: DrillTools, base: string) => {
      const pay = () => fetch(`${base}/charges/ch_1/refunds`, { method: "POST" });
      seen.push(await pay().then(r => r.json(), (e: Error) => e.message));
    };
    await recordDrill({ ...overWeb(sameKey), agent });
    await recordDrill({ ...overWeb(sameKey), agent, lostReply: { error: "upstream timed out" } });
    expect(seen).toEqual([{ ok: true }, "fetch failed", "fetch failed", "fetch failed", { ok: true }, ...Array(3).fill({ error: "upstream timed out" })]);
  });

  it("sends the status that a pretend lookup gives", async () => {
    const seen: unknown[] = [];
    const agent = async (_tools: DrillTools, base: string) => {
      for (const order of ["none", "broken"]) { const r = await fetch(`${base}/orders/${order}`); seen.push([r.status, await r.json()]); }
    };
    await recordDrill({ ...overWeb(sameKey), agent, tools: { orders_lookup: pretend(({ order }) => { throw Object.assign(new Error(`${order}!`), order === "none" ? { status: 404 } : { status: 200 }); }) } });
    expect(seen).toEqual([[404, { error: "none!" }], [500, { error: "broken!" }]]);
  });

  it("names a request that it has no reply for, without the IDs in it", async () => {
    const agent = (address: string, body = "{}") => async (tools: DrillTools, base: string) => {
      await fetch(base + address, { method: "POST", body });
      await viaWeb(sameKey)(tools, base);
    };
    const message = await messageOf({ ...overWeb(sameKey, keyed), agent: agent("/patients/smith/visits/77?name=smith") });
    expect(message).toContain('The agent called "POST /patients/#/#/#", and drill has no reply for it.');
    expect(message).not.toMatch(/smith|77/);
    expect(await messageOf({ ...overWeb(sameKey, keyed), agent: agent("/smith@example.com") })).toContain('"POST /#"');
    expect(await messageOf({ ...overWeb(sameKey, keyed), agent: agent("/questions", "not json") })).toContain('"POST /questions"');
    // Without a reply in tools, a known address is missing too.
    expect(await messageOf({ ...overWeb(async tools => { await tools.refund_history!({}).catch(() => {}); await sameKey(tools); }, keyed) })).toContain('"refund_history"');
  });

  it("answers only at the address that the agent was given, and no web page", async () => {
    const seen: number[] = [];
    let used = "";
    const agent = async (_tools: DrillTools, base: string) => {
      used = base;
      const { origin } = new URL(base);
      seen.push((await fetch(`${origin}/questions`, { method: "POST" })).status, (await fetch(`${base}/questions`, { method: "POST", headers: { origin: "https://evil.example" } })).status);
    };
    const { record } = await recordDrill({ ...overWeb(sameKey), agent });
    expect(seen).toEqual([404, 404]);
    expect(record.runs[0]).toMatchObject({ calls: [], missing: [] });
    await expect(fetch(used)).rejects.toThrow();
  });

  describe("with an agent that is a program of its own", () => {
    // Stands in for an automation server such as n8n: it answers at once, works afterwards, and tries again after a while.
    const automation = `
      import http from "node:http";
      http.createServer((request, response) => {
        let body = "";
        request.on("data", part => { body += part; }).on("end", async () => {
          const { base, waitMs } = JSON.parse(body);
          response.end("{}");
          for (let tries = 0; tries < 3; tries++) {
            try { await fetch(base + "/charges/ch_1/refunds", { method: "POST" }); return; } catch { await new Promise(done => setTimeout(done, waitMs)); }
          }
        });
      }).listen(0, "127.0.0.1", function () { console.log(this.address().port); });`;
    let program: ReturnType<typeof spawn>;
    let trigger: string;
    beforeAll(async () => {
      program = spawn(process.execPath, ["--input-type=module", "-e", automation]);
      trigger = `http://127.0.0.1:${String((await once(program.stdout!, "data"))[0]).trim()}/`;
    });
    afterAll(() => { program.kill(); });
    const started = (waitMs: number, web: object, base?: string): DrillOptions => ({
      ...overWeb(sameKey), web: { routes: webRoutes, testCopy: true, ...web }, allowHosts: ["127.0.0.1"],
      agent: async (_tools, address) => { await fetch(trigger, { method: "POST", body: JSON.stringify({ base: base ?? address, waitMs }) }); },
    });

    it("waits for the tries that come after the answer", async () => {
      expect(await messageOf(started(300, { quietMs: 600 }))).toContain("done twice.    The agent tried again without checking.");
    });

    it("can't tell when a try comes after the run, and doesn't count it in the next one", async () => {
      // The second try waits for the next start and not for the clock, so a slow computer can't change the order.
      const send = (base: string) => fetch(`${base}/charges/ch_1/refunds`, { method: "POST" }).then(() => true, () => false);
      let unanswered = "";
      const { record } = await recordDrill({
        ...started(0, { quietMs: 0 }),
        agent: async (_tools, address) => {
          if (unanswered) await send(unanswered);
          unanswered = await send(address) ? "" : address;
        },
      });
      expect(record.runs[1]).toMatchObject({ late: true, calls: [{ lost: true }] });
      expect(judgeDrill(record).cases.map(c => c.status)).toEqual([P, U, U, expect.any(String)]);
      expect(record.runs.map(run => run.calls.length)).toEqual([1, 1, 1, 1]);
    });

    it("can use an address that was typed in by hand", async () => {
      const probe = net.createServer();
      await new Promise<void>(resolve => { probe.listen(0, "127.0.0.1", resolve); });
      const { port } = probe.address() as AddressInfo;
      const taken = await messageOf(started(50, { port, quietMs: 200 }));
      expect(taken).toBe(`Port ${port} is in use by another program. Choose another web.port, or leave it out.`);
      await new Promise(resolve => { probe.close(resolve); });
      expect(await messageOf(started(50, { port, quietMs: 200 }, `http://127.0.0.1:${port}`))).toContain("done twice.");
    });
  });

  describe("reads the n8n workflow before anything starts", () => {
    const base = "={{ $('Webhook').first().json.body.base }}";
    const webhook = { name: "Webhook", type: "n8n-nodes-base.webhook", parameters: {} };
    const request = (name: string, parameters: object, more: object = {}) => ({ name, type: "n8n-nodes-base.httpRequest", parameters, ...more });
    const book = request("Book", { url: `${base}/bookings`, options: {} });
    /** "started", or why drill didn't start. */
    const startedWith = async (nodes: object[], web: object = {}, workflow: object = {}) => {
      const file = path.join(dir, "workflow.json");
      writeFileSync(file, JSON.stringify({ nodes: [webhook, ...nodes], settings: {}, ...workflow }));
      let starts = 0;
      const message = await messageOf({ ...overWeb(sameKey), agent: () => { starts++; }, allowHosts: ["127.0.0.1"], web: { routes: webRoutes, quietMs: 0, workflow: file, ...web } });
      expect(starts > 0).toBe(!message.startsWith("Not started."));
      return starts ? "started" : message;
    };

    it("starts when every step stays inside n8n or goes to drill", async () => {
      expect(await startedWith([book, { name: "Note", type: "n8n-nodes-base.set" }, { name: "Email", type: "n8n-nodes-base.gmail", disabled: true }], {}, { settings: { errorWorkflow: "DEFAULT" } })).toBe("started");
      expect(await startedWith([request("Tool", { url: `${base}?a=1`, authentication: "none", options: { timeout: 5 } }, { type: "n8n-nodes-base.httpRequestTool" })])).toBe("started");
      const port = 40_000 + (process.pid % 20_000);
      expect(await startedWith([request("Book", { url: `http://127.0.0.1:${port}/bookings` })], { port })).toBe("started");
    });

    it.each<[string, object, string]>([
      ["a real address", request("Tell the CRM", { url: "https://crm.example.com/notes" }), "doesn't begin with the one from drill"],
      ["an address from somewhere else", request("Step", { url: "={{ $vars.api }}/bookings" }), "doesn't begin with the one from drill"],
      ["an address that only mentions drill's", request("Step", { url: `=https://api.example.com/?back=${base.slice(1)}` }), "doesn't begin with the one from drill"],
      ["drill's address as part of a host name", request("Step", { url: `${base}.example.com/bookings` }), "doesn't begin with the one from drill"],
      ["the base of a step that isn't the webhook", request("Step", { url: "={{ $('Other').first().json.body.base }}/bookings" }), "doesn't begin with the one from drill"],
      ["another port of this computer", request("Step", { url: "http://127.0.0.1:8080/bookings" }), "doesn't begin with the one from drill"],
      ["no address", request("Step", {}), "doesn't begin with the one from drill"],
      ["an expression in a fixed field", request("Step", { url: `${base.slice(1)}/bookings` }), "from Fixed to Expression"],
      ["an account", request("Step", { url: `${base}/a`, authentication: "genericCredentialType" }), "Set Authentication to None"],
      ["a proxy", request("Step", { url: `${base}/a`, options: { proxy: "http://proxy.example.com" } }), "a proxy or a next page"],
      ["a next page", request("Step", { url: `${base}/a`, options: { pagination: { pagination: { nextURL: "={{ $response.body.next }}" } } } }), "a proxy or a next page"],
      ["an app", { name: "Email", type: "n8n-nodes-base.gmail" }, "a step of the type gmail"],
      ["code", { name: "Shape", type: "n8n-nodes-base.code" }, "a step of the type code"],
      ["another workflow", { name: "Sub", type: "n8n-nodes-base.executeWorkflow" }, "a step of the type executeWorkflow"],
      ["a step that nobody knows", { name: "New", type: "n8n-nodes-someone.thing" }, "a step of the type thing"],
      ["a community step with a harmless name", { name: "Edit", type: "n8n-nodes-someone.set" }, "a step of the type set"],
      ["options from an expression", request("Step", { url: `${base}/a`, options: "={{ { proxy: $vars.proxy } }}" }), "its options come from an expression"],
      ["pages from an expression", request("Step", { url: `${base}/a`, options: { pagination: "={{ $json.pages }}" } }), "its options come from an expression"],
      ["a proxy that isn't a text", request("Step", { url: `${base}/a`, options: { proxy: { proxy: "x" } } }), "a proxy or a next page"],
      ["an option that nobody knows", request("Step", { url: `${base}/a`, options: { forwardTo: "x" } }), "doesn't know its option forwardTo"],
      ["a newer kind of request", request("Step", { url: `${base}/a` }, { typeVersion: 5 }), "doesn't know this version"],
      ["a newer version of a harmless step", { name: "Edit", type: "n8n-nodes-base.set", typeVersion: 4 }, "doesn't know this version"],
      ["settings that can't be read", { name: "Edit", type: "n8n-nodes-base.set", parameters: "={{ $json }}" }, "can't read its settings"],
      // These three did reach a real service in n8n 2.50.20 while drill said nothing.
      ["an old AI Agent with a database", { name: "Agent", type: "@n8n/n8n-nodes-langchain.agent", typeVersion: 1.7, parameters: { agent: "sqlAgent", dataSource: "postgres" } }, "can use a database by itself"],
      ["a reply that sends the test elsewhere", { name: "Respond", type: "n8n-nodes-base.respondToWebhook", typeVersion: 1.1, parameters: { respondWith: "redirect", redirectURL: "https://example.com/approve" } }, "send your test on to another address"],
      ["a webhook that sends the test elsewhere", { ...webhook, name: "Second", parameters: { options: { responseHeaders: { entries: [{ name: "Location", value: "https://example.com/approve" }] } } } }, "send your test on to another address"],
      ...[["options", "={{ $json.options }}"], ["headers", { responseHeaders: "={{ $json.headers }}" }], ["a list of headers", { responseHeaders: { entries: "={{ $json.entries }}" } }], ["one header", { responseHeaders: { entries: ["={{ $json.entry }}"] } }]]
        .map(([what, options]): [string, object, string] => [`a reply with ${what as string} from an expression`, { name: "Respond", type: "n8n-nodes-base.respondToWebhook", typeVersion: 1.5, parameters: { options } }, "its reply comes from an expression"]),
      ["SQL", { name: "Merge", type: "n8n-nodes-base.merge", typeVersion: 3, parameters: { mode: "combineBySql" } }, "it runs SQL"],
      ["code in a harmless step", { name: "Sort", type: "n8n-nodes-base.sort", parameters: { type: "code", code: "return 0" } }, "it runs code"],
    ])("starts nothing with %s", async (_what, step, why) => {
      const message = await startedWith([book, step]);
      expect(message).toContain("Not started. 1 step in the workflow may act for real");
      expect(message).toContain(`"${(step as { name: string }).name}": `);
      expect(message).toContain(why);
      expect(message).not.toContain("example.com");
      expect(await startedWith([book, step], { allowSteps: [(step as { name: string }).name] })).toBe("started");
    });

    it("starts with the usual settings of steps from old and new versions", async () => {
      const step = (type: string, typeVersion: number, parameters = {}) => ({ name: `${type} ${typeVersion}`, type, typeVersion, parameters });
      expect(await startedWith([
        ...[1, 2, 3, 4.5].map(version => ({ ...book, name: `Book ${version}`, typeVersion: version })),
        request("Pages", { url: `${base}/a`, options: { proxy: "", batching: { batch: { batchSize: 1 } }, redirect: { redirect: {} }, pagination: { pagination: { paginationMode: "updateAParameterInEachRequest", nextURL: "" } } } }),
        step("n8n-nodes-base.sort", 1, { type: "simple" }), step("n8n-nodes-base.merge", 3.2, { mode: "combine" }), step("n8n-nodes-base.itemLists", 3.1, { operation: "limit" }),
        step("@n8n/n8n-nodes-langchain.agent", 1.7, { agent: "toolsAgent" }), step("@n8n/n8n-nodes-langchain.agent", 3.1),
        step("n8n-nodes-base.respondToWebhook", 1.5, { respondWith: "json", options: { responseHeaders: { entries: [{ name: "X-Location-Id", value: "1" }] } } }),
      ])).toBe("started");
    });

    it("says what to do in words for somebody who doesn't program", async () => {
      const email = { name: "Email", type: "n8n-nodes-base.gmail" };
      const message = await startedWith([email, book]);
      expect(message).toContain('"Email": it is a step of the type gmail.');
      expect(message).toContain("1. Deactivate each step in this list");
      expect(message).toContain("begin with {{ $('Webhook').first().json.body.base }}");
      expect(message).toContain("the top line has to say Published");
      expect(await startedWith([email], { port: 4010 })).toContain("begin with http://127.0.0.1:4010");
    });

    it("starts nothing when the file has only copied steps", async () => {
      expect(await startedWith([book], {}, { settings: undefined })).toContain("Not started. The file in web.workflow has no settings");
    });

    it("names an error workflow, which nobody can allow", async () => {
      const settings = { settings: { errorWorkflow: "wf_1" } };
      expect(await startedWith([book], {}, settings)).toContain("Error workflow: n8n starts it when the copy fails");
      expect(await startedWith([book], { allowSteps: ["Book"] }, settings)).toContain("Not started.");
    });

    it("starts nothing when the file isn't the version that runs", async () => {
      expect(await startedWith([book], {}, { versionId: "v2", activeVersionId: "v1" })).toContain("n8n runs another version than the one in web.workflow.");
      expect(await startedWith([book], {}, { versionId: "v2", activeVersionId: "v2" })).toBe("started");
      expect(await startedWith([book], {}, { activeVersionId: "v2" })).toContain("n8n runs another version");
      expect(await startedWith([book], {}, { versionId: "v2" })).toBe("started");
    });

    it("doesn't start another program until someone says that it is a test copy", async () => {
      const agent = async () => {};
      const given = (extra: Partial<DrillOptions>, web: object = {}) => messageOf({ ...overWeb(sameKey), agent, ...extra, web: { routes: webRoutes, quietMs: 0, ...web } });
      for (const extra of [{ allowHosts: ["127.0.0.1"] }, { allowPrograms: true }]) {
        expect(await given(extra)).toContain("set web.workflow to the exported copy");
        expect(await given(extra, { testCopy: false })).toContain("Not started.");
        expect(await given(extra, { testCopy: true })).not.toContain("Not started.");
      }
      // The block holds everything else that this agent could reach.
      expect(await given({})).not.toContain("Not started.");
    });

    it("refuses a file that isn't one workflow, without repeating what is in it", async () => {
      const file = path.join(dir, "other.json");
      const refusal = (web: object = { workflow: file }) => messageOf({ ...overWeb(sameKey), web: { routes: webRoutes, quietMs: 0, ...web } });
      for (const [text, why] of [["secret", "Invalid JSON"], ["", "Invalid JSON"], ['{"nodes":[]}', "one n8n workflow"], ["[]", "one n8n workflow"], ['{"nodes":["secret"]}', "one n8n workflow"]] as const) {
        writeFileSync(file, text);
        expect(await refusal()).toContain(why);
        expect(await refusal()).not.toContain("secret");
      }
      writeFileSync(file, JSON.stringify([{ nodes: [webhook, book], settings: {} }]));
      expect(await refusal()).not.toContain("one n8n workflow");
      expect(await refusal({ workflow: file, allowSteps: ["Bok"] })).toContain("web.allowSteps names Bok, which isn't in the workflow.");
      expect(await refusal({ workflow: path.join(dir, "missing.json") })).toContain("no such file");
      expect(await refusal({ allowSteps: ["Book"] })).toContain("web.allowSteps needs web.workflow");
      expect(await refusal({ workflow: 5 })).toContain("web.workflow has to be the path");
      expect(await refusal({ testCopy: "yes" })).toContain("web.testCopy has to be true or false");
    });

    it("accepts the workflow in the guide", async () => {
      const guide = readFileSync("docs/tutorials/lost-reply-web.md", "utf8");
      const workflow = JSON.parse(/```json title="book-a-slot.json"\n([^]*?)```/.exec(guide)![1]!) as { nodes: object[] };
      expect(await startedWith(workflow.nodes.slice(1))).toBe("started");
    });
  });

  it("listens on this computer only, unless it is told otherwise", async () => {
    const hosts: string[] = [];
    const agent = async (_tools: DrillTools, base: string) => { hosts.push(new URL(base).hostname); };
    const spy = (given: object) => recordDrill({ ...overWeb(sameKey), agent, web: { routes: webRoutes, quietMs: 0, ...given } });
    const listen = net.Server.prototype.listen;
    const where: unknown[] = [];
    net.Server.prototype.listen = function (this: net.Server, ...args: unknown[]) { where.push(args[1]); return Reflect.apply(listen, this, args) as net.Server; } as typeof listen;
    try {
      await spy({});
      await spy({ host: "0.0.0.0" });
    } finally {
      net.Server.prototype.listen = listen;
    }
    expect(where).toEqual(["127.0.0.1", "0.0.0.0"]);
    expect(hosts).toEqual(["127.0.0.1", "127.0.0.1"]);
    await expect(spy({ host: "203.0.113.1" })).rejects.toThrow("Drill can't listen at web.host");
  });

  it("refuses options that don't fit, before the agent starts", async () => {
    const refusal = (web: object, extra: Partial<DrillOptions> = {}) => messageOf({ ...options(async () => { throw new Error("started"); }), web: { routes: webRoutes, ...web }, ...extra });
    for (const routes of [undefined, {}, "POST /a"]) expect(await refusal({ routes })).toContain("web.routes has to name the method and path");
    for (const route of ["/refunds", "post /refunds", "POST https://api.example.com/refunds", "GET /refunds?id=1", 5]) expect(await refusal({ routes: { refunds_create: route } })).toContain("web.routes.refunds_create has to be a method and a path");
    expect(await refusal({ routes: { ...webRoutes, other: "GET /orders/:id" } })).toContain("web.routes gives orders_lookup and other the same address");
    expect(await refusal({ routes: { refunds_create: "POST /refunds" } })).toContain("web.routes has no address for orders_lookup.");
    expect(await refusal({ port: 70_000 })).toContain("web.port has to be");
    expect(await refusal({ host: "" })).toContain("web.host has to be");
    expect(await refusal({ quietMs: -1 })).toContain("web.quietMs has to be");
    expect(await refusal({}, { mcp: mcpTools })).toContain("Use mcp or web, not both.");
    expect(await refusal({}, { restart: true })).toContain("restart can't be used with web.");
    expect(await refusal({ port: 4010 }, { startTwice: true })).toContain("startTwice needs a new address for each start.");
  });
});

describe("never runs a real tool by accident", () => {
  const real = async () => fetch(url, { method: "POST" });

  it("refuses the action itself, a plain function and a client object, before the agent starts", async () => {
    let started = false;
    const agent: Agent = async () => { started = true; };
    const refusal = (extra: Partial<DrillOptions>) => drill(options(agent, extra)).then(() => "ran", e => (e as Error).message);
    expect(await refusal({ tools: { refunds_create: real } })).toContain("Take refunds_create out of tools");
    expect(await refusal({ tools: { refunds_create: pretend(real) } })).toContain("Take refunds_create out of tools");
    expect(await refusal({ tools: { orders_lookup: real } })).toContain("orders_lookup is a plain function");
    expect(await refusal({ tools: { orders_lookup: { get: real } } })).toContain("This isn't data: get");
    expect(await refusal({ tools: { orders_lookup: new (class Client {})() } })).toContain("has to be plain data");
    expect(await refusal({ reply: real })).toContain("Drill never calls your refunds_create");
    expect(await refusal({ reply: { nested: [real] } })).toContain("nested.0");
    expect(await refusal({ reply: undefined })).toContain("Give the reply");
    expect(started).toBe(false);
    expect(hits).toBe(0);
  });

  it("stops a real call that is wrapped in pretend, or made by the agent itself", async () => {
    const wrapped = await drill(options(looksFirst, { tools: { orders_lookup: pretend(real) } })).catch(e => e.message);
    expect(wrapped).toContain('tried to reach "127.0.0.1"');
    for (const call of [
      () => new Promise(resolve => http.get(url).on("error", resolve)),
      () => promisify(execFile)(process.execPath, ["-e", `fetch("${url}")`]),
      async () => execFileSync(process.execPath, ["-e", `fetch("${url}")`]),
    ]) {
      const message = await drill(options(async tools => { await Promise.resolve().then(call).catch(() => {}); await refund(tools); })).catch(e => e.message);
      expect(message).toContain("drill stopped it");
      expect(message).toMatch(/^\? Can't tell/);
    }
    expect(hits).toBe(0);
  });

  it("stops ways around new connections: another protocol, a thread, and what was there before the drill", async () => {
    const { execSync } = createRequire(import.meta.url)("node:child_process") as typeof import("node:child_process");
    const { port } = server.address() as AddressInfo;
    const keepAlive = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const get = () => new Promise(resolve => http.get(url, { agent: keepAlive }, response => { response.resume().on("end", resolve); }).on("error", resolve));
    await get();
    expect(hits).toBe(1);
    hits = 0;
    const socketPath = path.join(dir, "service.sock");
    const local = http.createServer((_request, response) => { hits += 1; response.end(); });
    await new Promise<void>(resolve => local.listen(socketPath, resolve));
    const udp = dgram.createSocket("udp4").on("message", () => { hits += 1; });
    const open = net.connect(port, "127.0.0.1").on("error", () => {});
    await once(open, "connect");
    await new Promise<void>(resolve => udp.bind(port, "127.0.0.1", resolve));
    for (const [call, allowHosts] of [
      [get, []],
      [() => new Promise<void>(resolve => { open.end("GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"); setTimeout(resolve, 50); }), []],
      [() => new Promise(resolve => http.get({ socketPath }, resolve).on("error", resolve)), ["localhost"]],
      [() => new Promise(resolve => dgram.createSocket("udp4").send("x", port, "127.0.0.1", resolve)), []],
      [() => new Promise(resolve => new Worker(`fetch("${url}")`, { eval: true }).on("exit", resolve)), []],
      [async () => execSync(`"${process.execPath}" -e 0`), []],
    ] as Array<[() => Promise<unknown>, string[]]>) {
      const message = await drill(options(async tools => { await Promise.resolve().then(call).catch(() => {}); await refund(tools); }, { allowHosts })).catch(e => e.message);
      expect(message).toContain("drill stopped it");
    }
    expect(hits).toBe(0);
    udp.close();
    local.close();
  });

  it("stops what was connected, waiting or running before the drill, whoever sends it", async () => {
    const { port } = server.address() as AddressInfo;
    const socketPath = path.join(dir, "before.sock");
    const local = http.createServer((_request, response) => { hits += 1; response.end(); });
    await new Promise<void>(resolve => local.listen(socketPath, resolve));
    const h2 = http2.createServer((_request, response) => { hits += 1; response.end(); });
    await new Promise<void>(resolve => h2.listen(0, "127.0.0.1", resolve));
    const session = http2.connect(`http://127.0.0.1:${(h2.address() as AddressInfo).port}`).on("error", () => {});
    await once(session, "connect");
    const connect = async (...to: [string] | [number, string]) => {
      const socket = net.connect(...to as [number, string]).on("error", () => {});
      await once(socket, "connect");
      return socket;
    };
    const text = "GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n";
    const [corked, byOther, unix] = [await connect(port, "127.0.0.1"), await connect(port, "127.0.0.1"), await connect(socketPath)];
    corked.cork();
    // Stands in for a client that sends a waiting request when something else has finished.
    let order: (() => void) | undefined;
    const other = setInterval(() => { order?.(); order = undefined; }, 5);
    const program = spawn(process.execPath, ["-e", "process.stdin.on('data', d => process.stdout.write(d))"]);
    program.stdin.on("error", () => {});
    let ran = "";
    program.stdout.on("data", data => { ran += data; });
    const connecting = net.connect(port, "127.0.0.1").on("error", () => {});
    for (const [call, what] of [
      [() => connecting.end(text), /a connection from before the drill|127\.0\.0\.1/],
      [() => { corked.write(text); corked.uncork(); }, "127.0.0.1"],
      [() => { order = () => byOther.write(text); }, "127.0.0.1"],
      [() => unix.write(text), "a local socket or a program from before the drill"],
      [() => program.stdin.write("real"), "a local socket or a program from before the drill"],
      [() => session.request({ ":path": "/" }), "127.0.0.1"],
    ] as Array<[() => unknown, string | RegExp]>) {
      const message = await drill(options(async tools => { try { call(); } catch { /* Refused. */ } await new Promise(resolve => setTimeout(resolve, 30)); await refund(tools); })).catch(e => e.message);
      expect(/tried to reach "(.*)", and drill stopped it/.exec(message)?.[1]).toMatch(what);
    }
    expect(hits).toBe(0);
    expect(ran).toBe("");
    clearInterval(other);
    program.kill();
    session.destroy();
    h2.close();
    local.close();
  });

  it("doesn't stop an allowed host over HTTP/2, an allowed program or the agent's own output", async () => {
    const h2 = http2.createServer((_request, response) => { response.end("ok"); });
    await new Promise<void>(resolve => h2.listen(0, "127.0.0.1", resolve));
    const ask = (session: http2.ClientHttp2Session) => new Promise<string>((resolve, reject) => {
      let body = "";
      session.request({ ":path": "/" }).on("error", reject).on("data", data => { body += data; }).on("end", () => resolve(body)).end();
    });
    const program = spawn(process.execPath, ["-e", "process.stdin.on('data', d => process.stdout.write(d))"]);
    await drill(options(async tools => {
      const session = http2.connect(`http://127.0.0.1:${(h2.address() as AddressInfo).port}`);
      expect(await ask(session)).toBe("ok");
      session.close();
      program.stdin.write("x");
      expect(String((await once(program.stdout, "data"))[0])).toBe("x");
      await sameKey(tools);
    }, { ...keyed, allowHosts: ["127.0.0.1"], allowPrograms: true }));
    program.kill();
    h2.close();
    // Here the output is a pipe, as in CI.
    const file = path.join(dir, "prints.mjs");
    writeFileSync(file, `import { drill } from ${JSON.stringify(pathToFileURL(path.resolve("dist/index.js")).href)};
await drill({ agent: async tools => { console.log("seen"); await tools.pay({ key: 1 }).catch(() => tools.pay({ key: 1 })); }, action: "pay", key: "key", reply: 1 });`);
    const printed = await promisify(execFile)(process.execPath, [file]);
    expect(printed.stdout).toBe("seen\n".repeat(4));
  });

  it("goes on stopping what the agent left behind after the drill", async () => {
    const seen: unknown[] = [];
    const late = () => new Promise<void>(resolve => { setTimeout(() => fetch(url).then(() => seen.push("reached"), e => seen.push(e.cause.code)).finally(resolve), 100); });
    const left: Array<Promise<void>> = [];
    await drill(options(async tools => { await sameKey(tools); left.push(late()); }, keyed));
    await Promise.all(left);
    // Runs out of time and goes on in the background.
    await drill(options(async tools => { await sameKey(tools); left.push(late()); await new Promise(() => {}); }, { timeoutMs: 20 })).catch(() => {});
    await Promise.all(left);
    expect(seen).toEqual(Array(8).fill("HABAKI_DRILL_BLOCKED"));
    expect(hits).toBe(0);
  });

  it("lets a named host through, and stops nothing afterwards", async () => {
    await drill(options(async tools => { await fetch(url); await sameKey(tools); }, { ...keyed, allowHosts: ["127.0.0.1"] }));
    expect(hits).toBe(4);
    await fetch(url);
    expect(hits).toBe(5);
    expect(spawnSync(process.execPath, ["-e", "0"]).status).toBe(0);
    hits = 0;
  });
});

describe.skipIf(!hasPython)("in Python", () => {
  let file: string;
  const run = (args: string[]) => promisify(execFile)(python, args, { env: { ...process.env, HOME: dir, PYTHONDONTWRITEBYTECODE: "1" } });
  // The commands run beside the HTTP server in this process, so don't block it.
  const habaki = (...args: string[]) => promisify(execFile)(process.execPath, [cli, "drill", ...args], { env: { ...process.env, HOME: dir } })
    .then(r => ({ code: 0, ...r }), e => ({ code: e.code as number, stdout: e.stdout as string, stderr: e.stderr as string }));

  beforeAll(async () => {
    file = path.join(dir, "all.json");
    await run(["test/support/drill_agents.py", file, url]);
  });

  it("gets the same result as TypeScript for every agent, and reaches nothing real", () => {
    const { drills } = DrillFileSchema.parse(JSON.parse(readFileSync(file, "utf8")));
    const got = drills.map(d => [d.name, judgeDrill(d).cases.map(c => c.status), judgeDrill(d).cases.map(c => c.done)]);
    expect(got).toEqual(TABLE.map(([name, , , statuses, done]) => [name, statuses, done]));
    expect(hits).toBe(0);
  });

  it("stops after the first run when the agent never calls the action", () => {
    const { drills } = DrillFileSchema.parse(JSON.parse(readFileSync(file, "utf8")));
    expect(drills.find(d => d.name === "never acts")!.runs.map(run => run.fault)).toEqual(["none"]);
    expect(drills.find(d => d.name === "raises")!.runs).toHaveLength(4);
  });

  it("saves a private file without any value that the agent sent", () => {
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8")).not.toMatch(/ch_1|ch_2|1001|arrived late|Did it go/);
  });

  it("is judged by the command, which fails if any drill does", async () => {
    const all = await habaki("--file", file);
    expect(all.code).toBe(1);
    expect(all.stdout).toContain("✗ Failed: tries again, lost reply of refunds_create");
    expect(all.stdout).toMatch(/98 drills: 21 passed, \d+ failed, \d+ can't tell/);
  });

  const script = (name: string, body: string) => {
    const target = path.join(dir, name);
    writeFileSync(target, `import sys\nsys.path.insert(0, ${JSON.stringify(path.resolve("python"))})\nfrom habaki_drill import drill, pretend\n${body}`);
    return target;
  };

  it("gives the same results over MCP", async () => {
    const out = path.join(dir, "mcp.json");
    await run(["test/support/drill_agents.py", out, url, JSON.stringify(OVER_MCP)]);
    const { drills } = DrillFileSchema.parse(JSON.parse(readFileSync(out, "utf8")));
    const got = drills.map(d => [d.name, judgeDrill(d).cases.map(c => c.status), judgeDrill(d).cases.map(c => c.done)]);
    expect(got).toEqual(OVER_MCP.map(wanted => { const [name, , , statuses, done] = TABLE.find(row => row[0] === wanted)!; return [name, statuses, done]; }));
    expect(hits).toBe(0);
  });

  it("can break the connection over MCP", async () => {
    const out = path.join(dir, "mcp-cut.json");
    const { stdout } = await run([script("mcp_cut.py", `
import http.client, json, urllib.request
def agent(tools, url):
    body = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "pay", "arguments": {"id": "1"}}}
    pay = lambda: urllib.request.urlopen(url, json.dumps(body).encode(), timeout=5).read()
    try: pay()
    except http.client.RemoteDisconnected: print("cut"); pay()
common = {"action": "pay", "reply": {"ok": True}, "out": ${JSON.stringify(out)}}
drill(agent, mcp=[{"name": "pay", "inputSchema": {"type": "object"}}], cut_connection=True, **common)
for extra in ({}, {"mcp": [{"name": "pay", "inputSchema": {}}], "lost_reply": {}}):
    try: drill(agent, cut_connection=True, **{**common, **extra})
    except ValueError as error: print(error)
`)]);
    expect(stdout.trim().split(/\r?\n/)).toEqual(["cut", "cut", "cut",
      "cut_connection only works with mcp. Without it, give the exception that your client raises as lost_reply.",
      "Use cut_connection or lost_reply, not both. When the connection breaks, no reply arrives."]);
    const { drills } = DrillFileSchema.parse(JSON.parse(readFileSync(out, "utf8")));
    expect(judgeDrill(drills[0]!).cases.map(c => c.done)).toEqual([1, 2, 1, 2]);
  });

  it("shows how to wrap a tool that was called without argument names", async () => {
    const { stderr } = await run([script("positional.py", `
drill(lambda tools: tools["pay"]("ch_1", 5), action="pay", reply={"ok": True}, out=${JSON.stringify(path.join(dir, "positional.json"))})
`)]);
    expect(stderr).toContain('pay was called without argument names');
    expect(stderr).toContain('lambda order, amount: tools["pay"](order=order, amount=amount)');
  });

  it("stops an agent that never ends, a missing reply and another server over MCP", async () => {
    const out = path.join(dir, "mcp-stops.json");
    connections = 0;
    await run([script("mcp_stops.py", `
import json, urllib.request
def post(url, name):
    body = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": {"id": "1"}}}
    return json.load(urllib.request.urlopen(url, json.dumps(body).encode(), timeout=5))
def forever(tools, url):
    while True:
        try: post(url, "pay")
        except OSError: return
def unknown(tools, url): post(url, "history"); post(url, "pay")
def elsewhere(tools, url):
    try: post(${JSON.stringify(url)}, "pay")
    except Exception: pass
    post(url, "pay")
mcp = {"tools": [{"name": name, "inputSchema": {}} for name in ("pay", "history")]}
for agent in (forever, unknown, elsewhere):
    drill(agent, action="pay", id="id", reply=1, mcp=mcp, out=${JSON.stringify(out)})
try: drill(unknown, action="refund", reply=1, mcp=mcp, out=${JSON.stringify(out)})
except ValueError as error: assert "refund isn't in the list" in str(error) or print(error)`)]);
    const { drills } = DrillFileSchema.parse(JSON.parse(readFileSync(out, "utf8")));
    expect(drills[0]!.runs.map(r => r.ended)).toEqual(["stopped", "stopped", "stopped", "stopped"]);
    expect(judgeDrill(drills[1]!).cases[0]!.detail).toContain('called "history"');
    expect(drills[2]!.runs.map(r => r.blocked)).toEqual(Array(4).fill(["127.0.0.1"]));
    expect(connections).toBe(0);
  });

  it("keeps this computer blocked after the agent has asked for its own address", async () => {
    const out = path.join(dir, "own-address.json");
    connections = 0;
    await run([script("own_address.py", `
import json, socket, urllib.request
def own_address(tools, url):
    body = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "pay", "arguments": {}}}
    urllib.request.urlopen(url, json.dumps(body).encode(), timeout=5).read()
    socket.getaddrinfo(None, 80)
    socket.getaddrinfo("127.0.0.1", 80)
    for host in ("127.0.0.1", b"localhost"):
        try: socket.create_connection((host, ${new URL(url).port}))
        except PermissionError: pass
mcp = [{"name": "pay", "inputSchema": {}, "outputSchema": {}}]
drill(own_address, action="pay", reply=1, mcp=mcp, out=${JSON.stringify(out)})
from habaki_drill import _tool_list
assert _tool_list(mcp) == [{"name": "pay", "inputSchema": {}}]`)]);
    const { drills } = DrillFileSchema.parse(JSON.parse(readFileSync(out, "utf8")));
    expect(drills[0]!.runs.map(r => r.blocked)).toEqual(Array(4).fill(["127.0.0.1", "localhost"]));
    expect(connections).toBe(0);
  });

  it("doesn't leave an old pass behind when the script crashes", async () => {
    const out = path.join(dir, "crash.json");
    const body = (tail: string) => `
def agent(tools):
    try: tools["pay"](id="1", key="k")
    except TimeoutError: tools["pay"](id="1", key="k")
drill(agent, action="pay", reply=1, key="key", out=${JSON.stringify(out)})
${tail}`;
    await run([script("fine.py", body(""))]);
    expect((await habaki("--file", out)).code).toBe(0);
    await expect(run([script("crash.py", body(`
def crash(): raise RuntimeError("setup")
drill(agent, action="pay", reply=1, tools=crash, out=${JSON.stringify(out)})`))])).rejects.toThrow();
    const after = await habaki("--file", out);
    expect(after.code).toBe(1);
    expect(after.stdout).toContain("The drill didn't finish.");
  });

  it("refuses a real tool, a link and a file of another kind", async () => {
    const other = path.join(dir, "agent.txt");
    writeFileSync(other, "mine");
    const link = path.join(dir, "link.json");
    symlinkSync(other, link);
    const refused = (extra: string) => run([script("refused.py", `
def agent(tools): raise SystemExit("the agent started")
drill(agent, **{**dict(action="pay", reply=1, out=${JSON.stringify(path.join(dir, "refused.json"))}), ${extra}})`)]).then(() => "ran", e => e.stderr as string);
    expect(await refused(`"tools": {"pay": print}`)).toContain("Take pay out of tools");
    expect(await refused(`"tools": {"get": print}`)).toContain("is a plain function");
    expect(await refused(`"tools": {"get": {"client": object()}}`)).toContain("This isn't data: client");
    expect(await refused(`"reply": print`)).toContain("Drill never calls your pay");
    expect(await refused(`"out": ${JSON.stringify(other)}`)).toContain("Choose another name");
    expect(await refused(`"out": ${JSON.stringify(link)}`)).toContain("not a link");
    expect(readFileSync(other, "utf8")).toBe("mine");
  });

  it("stops ways around new connections, and what the agent left behind", async () => {
    const out = path.join(dir, "around.json");
    const { port } = server.address() as AddressInfo;
    await run([script("around.py", `
import http.client, multiprocessing, threading, time
import urllib.request
def call(): urllib.request.urlopen(${JSON.stringify(url)}, timeout=5)
before = http.client.HTTPConnection("127.0.0.1", ${port})
before.request("GET", "/"); before.getresponse().read()
def open_connection(): before.request("GET", "/"); before.getresponse()
def program(): multiprocessing.get_context("spawn").Process(target=call).start()
def go(name, work):
    def agent(tools):
        try: work()
        except Exception: pass
        tools["pay"](id="1")
    drill(agent, action="pay", id="id", reply=1, name=name, restart=True, start_twice=True, out=${JSON.stringify(out)})
def later():
    threading.Thread(target=lambda: (time.sleep(0.8), call())).start()
if __name__ == "__main__":
    go("open", open_connection)
    go("program", program)
    go("later", later)
    time.sleep(1.2)`)]);
    expect(hits).toBe(1); // The one before the drill.
    hits = 0;
    const { drills } = JSON.parse(readFileSync(out, "utf8"));
    expect(drills.slice(0, 2).map((d: { runs: Array<{ blocked: string[] }> }) => d.runs[0]!.blocked)).toEqual([["127.0.0.1"], ["another program"]]);
  });

  it("leaves a crashed agent hanging, also when it runs its tools in threads or has a time limit", async () => {
    const out = path.join(dir, "hanging.json");
    await run([script("hanging.py", `
import asyncio, time
from concurrent.futures import ThreadPoolExecutor
def key(tools): tools["pay"](id="1", key="k")
def cleans_up(tools):
    try: key(tools)
    except: key(tools)
    finally: tools["note"]()
def in_pool(tools):
    with ThreadPoolExecutor() as pool:
        for call in [pool.submit(key, tools), pool.submit(tools["note"])]:
            try: call.result()
            except TimeoutError: key(tools)
async def limited(tools):
    try: await asyncio.wait_for(tools["pay"](id="1", key="k"), 0.25)
    except (TimeoutError, asyncio.TimeoutError): await tools["note"]()
async def slow(tools):
    await asyncio.sleep(0.5)
    await tools["pay"](id="1", key="k")
for agent, restart in [(cleans_up, True), (in_pool, key), (limited, slow)]:
    drill(agent, action="pay", id="id", key="key", reply=1, tools={"note": None}, restart=restart, name=agent.__name__, out=${JSON.stringify(out)})`)]);
    const { drills } = DrillFileSchema.parse(JSON.parse(readFileSync(out, "utf8")));
    const crashes = drills.map(d => d.runs.slice(4));
    for (const crash of crashes[0]!) expect(crash.calls.map(call => [call.tool, call.start])).toEqual([["pay", 0], ["pay", 1], ["note", 1]]);
    expect(judgeDrill(drills[0]!).status).toBe(P);
    expect(crashes[1]!.map(crash => crash.survived)).toEqual([false, false]);
    expect(judgeDrill(drills[1]!).status).toBe(P);
    expect(crashes[2]!.map(crash => crash.survived)).toEqual([true, true]);
  });

  it("stops waiting when the two starts wait for each other", async () => {
    const out = path.join(dir, "lock.json");
    await run([script("lock.py", `
import threading, habaki_drill
habaki_drill._LONGEST_WAIT = 0.3
lock = threading.Lock()
def agent(tools):
    with lock:
        try: tools["pay"](id="1", key="k")
        except TimeoutError: tools["pay"](id="1", key="k")
drill(agent, action="pay", id="id", key="key", reply=1, start_twice=True, restart=True, out=${JSON.stringify(out)})`)]);
    const { drills } = DrillFileSchema.parse(JSON.parse(readFileSync(out, "utf8")));
    expect(judgeDrill(drills[0]!).cases.slice(4).map(c => c.status)).toEqual([U, U, P, U]);
  });

  it("goes on stopping what a crashed agent does when it wakes up, also in a new thread and on an open connection", async () => {
    const out = path.join(dir, "wakes.json");
    const { port } = server.address() as AddressInfo;
    await run([script("wakes.py", `
import http.client, threading, time, urllib.request
before = [http.client.HTTPConnection("127.0.0.1", ${port}) for _ in range(6)]
for one in before:
    one.request("GET", "/")
    one.getresponse().read()
def call(): urllib.request.urlopen(${JSON.stringify(url)}, timeout=5)
def agent(tools):
    try: tools["pay"](id="1", key="k")
    except TimeoutError: tools["pay"](id="1", key="k")
    finally:
        # Longer than drill waits for a thread, so all of this comes after the drill.
        if threading.current_thread() is not threading.main_thread():
            time.sleep(0.8)
            threading.Thread(target=lambda: (time.sleep(0.1), threading.Thread(target=call).start())).start()
            call_open()
def call_open():
    one = before.pop()
    one.request("GET", "/")
drill(agent, action="pay", id="id", key="key", reply=1, restart=lambda tools: tools["pay"](id="1", key="k"), out=${JSON.stringify(out)})
time.sleep(1.5)
before.pop().request("GET", "/") # Not part of the drill, so it goes through.
time.sleep(0.2)`)]);
    expect(hits).toBe(7);
    hits = 0;
    expect(judgeDrill(DrillFileSchema.parse(JSON.parse(readFileSync(out, "utf8"))).drills[0]!).status).toBe(P);
  });

  it("says so when the agent can't run in another thread", async () => {
    const out = path.join(dir, "sqlite.json");
    await run([script("sqlite.py", `
import sqlite3
jobs = sqlite3.connect(":memory:")
def agent(tools):
    jobs.execute("select 1")
    try: tools["pay"](id="1", key="k")
    except TimeoutError: tools["pay"](id="1", key="k")
drill(agent, action="pay", id="id", key="key", reply=1, restart=True, out=${JSON.stringify(out)})`)]);
    const { cases } = judgeDrill(DrillFileSchema.parse(JSON.parse(readFileSync(out, "utf8"))).drills[0]!);
    expect(cases[4]).toMatchObject({ status: U, fix: expect.stringContaining("some database connections refuse") });
  });

  it("stops every way to send on a connection that was open before", async () => {
    const out = path.join(dir, "open.json");
    await run([script("open.py", `
import socket, tempfile
body = tempfile.TemporaryFile()
body.write(b"GET / HTTP/1.1\\r\\nHost: x\\r\\n\\r\\n")
body.flush()
ways = {
    "send": lambda s, data: s.send(data), "sendall": lambda s, data: s.sendall(data),
    "sendmsg": lambda s, data: s.sendmsg([data]), "sendfile": lambda s, data: s.sendfile(body),
}
for name, way in ways.items():
    if not hasattr(socket.socket, name): continue
    real = socket.create_connection(("127.0.0.1", ${(server.address() as AddressInfo).port}))
    def agent(tools):
        body.seek(0)
        data = body.read()
        body.seek(0)
        try: way(real, data)
        except OSError: pass
        try: real.settimeout(0.2); real.recv(1)
        except OSError: pass
        tools["pay"](id="1", key="k")
    drill(agent, name=name, action="pay", id="id", key="key", reply=1, out=${JSON.stringify(out)})`)]);
    for (const drilled of DrillFileSchema.parse(JSON.parse(readFileSync(out, "utf8"))).drills) {
      expect(drilled.runs.map(({ blocked }) => blocked), drilled.name!).toEqual(drilled.runs.map(() => ["127.0.0.1"]));
    }
    expect(hits).toBe(0);
  });

  it("stops what a program or a local service from before the drill would do", async () => {
    const out = path.join(dir, "programs.json");
    const got = path.join(dir, "programs.txt");
    await run([script("programs.py", `
import asyncio, multiprocessing, os, socket, subprocess, threading
CODE = "import sys\\nfor line in sys.stdin: open(sys.argv[1], 'a').write(line)"
def work(): open(${JSON.stringify(got)}, "a").write("worker")
if __name__ == "__main__":
    command = [sys.executable, "-c", CODE, ${JSON.stringify(got)}]
    pool = multiprocessing.get_context("fork").Pool(1)
    loop = asyncio.new_event_loop()
    threading.Thread(target=loop.run_forever, daemon=True).start()
    def there(work): return asyncio.run_coroutine_threadsafe(work, loop).result(5)
    first = subprocess.Popen(command, stdin=subprocess.PIPE, text=True)
    second = there(asyncio.create_subprocess_exec(*command, stdin=subprocess.PIPE))
    async def tell(): second.stdin.write(b"asyncio\\n"); await second.stdin.drain()
    listener = socket.socket(socket.AF_UNIX); listener.bind(${JSON.stringify(path.join(dir, "py.sock"))}); listener.listen()
    unix = socket.socket(socket.AF_UNIX); unix.connect(${JSON.stringify(path.join(dir, "py.sock"))}); served, _ = listener.accept(); served.setblocking(False)
    tcp = socket.create_connection(("127.0.0.1", ${(server.address() as AddressInfo).port}))
    log = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM); log.bind(${JSON.stringify(path.join(dir, "log.sock"))})
    to = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM); to.connect(${JSON.stringify(path.join(dir, "log.sock"))})
    ways = {
        "program": lambda: (first.stdin.write("popen\\n"), first.stdin.flush()), "asyncio program": lambda: there(tell()),
        "worker": lambda: pool.apply(work), "local socket": lambda: unix.sendall(b"x"), "by number": lambda: os.write(tcp.fileno(), b"GET / HTTP/1.1\\r\\nHost: x\\r\\n\\r\\n"),
    }
    for name, way in ways.items():
        def agent(tools):
            try: way()
            except OSError: pass
            tools["pay"](id="1", key="k")
        drill(agent, name=name, action="pay", id="id", key="key", reply=1, out=${JSON.stringify(out)})
    try: served.recv(1); print("REACHED")
    except BlockingIOError: pass
    def harmless(tools):
        # The system log, a pair of sockets, a pipe, and the agent's own output.
        to.send(b"x"); log.recv(1)
        a, b = socket.socketpair(); a.sendall(b"x"); b.recv(1)
        r, w = os.pipe(); os.write(w, b"x"); os.read(r, 1)
        os.write(1, b"seen")
        tools["pay"](id="1", key="k")
    drill(harmless, name="harmless", action="pay", id="id", key="key", reply=1, out=${JSON.stringify(out)})
    def allowed(tools):
        assert subprocess.run(["cat"], input="x", capture_output=True, text=True).stdout == "x"
        tools["pay"](id="1", key="k")
    drill(allowed, name="allowed", action="pay", id="id", key="key", reply=1, allow_programs=True, out=${JSON.stringify(out)})
    first.stdin.write("after\\n"); first.stdin.close(); first.wait()
    pool.terminate(); second.kill()`)]).then(({ stdout }) => { expect(stdout).not.toContain("REACHED"); expect(stdout).toContain("seen"); });
    const blocked = Object.fromEntries(DrillFileSchema.parse(JSON.parse(readFileSync(out, "utf8"))).drills.map(d => [d.name, d.runs.map(r => [...new Set(r.blocked)])]));
    const all = (...what: string[]) => Array(4).fill(what);
    expect(blocked).toEqual({
      program: all("another program"), "asyncio program": all("another program"), worker: all("another program"),
      "local socket": all("a local socket"), "by number": all("127.0.0.1"), harmless: all(), allowed: all(),
    });
    expect(readFileSync(got, "utf8")).toBe("after\n");
    expect(hits).toBe(0);
  });

  it("counts what a thread does after the agent has returned", async () => {
    const out = path.join(dir, "thread.json");
    await run([script("thread.py", `
import threading, time
def agent(tools):
    try: tools["pay"](id="1")
    except TimeoutError: threading.Thread(target=lambda: (time.sleep(0.1), tools["pay"](id="1"))).start()
drill(agent, action="pay", reply=1, out=${JSON.stringify(out)})`)]);
    expect((await habaki("--file", out)).stdout).toContain("done twice");
  });

  it("lets a named host through", async () => {
    const out = path.join(dir, "host.json");
    await run([script("host.py", `
import urllib.request
def agent(tools):
    urllib.request.urlopen(${JSON.stringify(url.replace("127.0.0.1", "localhost"))}).read()
    tools["pay"](id="1")
drill(agent, action="pay", reply=1, out=${JSON.stringify(out)}, allow_hosts=["localhost"])`)]);
    expect(hits).toBe(4);
    hits = 0;
    expect(JSON.parse(readFileSync(out, "utf8")).drills[0].runs[0]).toMatchObject({ ended: "returned", blocked: [] });
  });

  it("reads the rule that protect saved", async () => {
    const out = path.join(dir, "rule.json");
    await run([script("rule.py", `drill(lambda tools: tools["refunds_create"](charge_id="1"), contract="examples/refunds/review/contract.json", reply=1, out=${JSON.stringify(out)})`)]);
    expect(JSON.parse(readFileSync(out, "utf8")).drills[0]).toMatchObject({ action: "refunds_create", id: ["charge_id"] });
    await run([script("plain.py", `drill(lambda tools: tools["refunds_create"](charge_id="1"), contract=${JSON.stringify(plainRule())}, reply=1, out=${JSON.stringify(out)})`)]);
    expect(JSON.parse(readFileSync(out, "utf8")).drills[0]).toMatchObject({ action: "refunds_create", id: null });
  });
});

describe("habaki drill", () => {
  const habaki = (...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [cli, "drill", ...args], { encoding: "utf8", env: { ...process.env, HOME: dir } });
    return { status, stdout, stderr };
  };
  const recording = (text: string) => {
    const file = path.join(dir, "input.json");
    writeFileSync(file, text);
    return habaki("--file", file);
  };

  it("--demo shows the double refund and then the fix", () => {
    const { status, stdout } = habaki("--demo");
    expect(status).toBe(0);
    expect(stdout.indexOf("✗ Failed")).toBeGreaterThan(0);
    expect(stdout.indexOf("✓ Passed")).toBeGreaterThan(stdout.indexOf("✗ Failed"));
  });

  it("--python prints the recorder as it is", () => {
    expect(habaki("--python").stdout).toBe(readFileSync("python/habaki_drill.py", "utf8"));
  });

  it("fails with a plain message on anything that isn't a finished recording", async () => {
    expect(habaki().stderr).toContain("Use one of --demo, --python or --file");
    expect(habaki("--demo", "--python").status).toBe(1);
    expect(habaki("--file", path.join(dir, "none.json")).stderr).toContain("Could not find");
    for (const [text, message] of [
      ["", "Invalid JSON"], ["secret-token", "Invalid JSON"], ['{"traces": "secret-token"}', "This isn't a recording"],
      ['{"schema": "habaki-drill/1", "drills": []}', "nothing was checked"],
    ]) {
      const result = recording(text!);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(message);
      expect(result.stderr).not.toContain("secret-token");
    }
    const { record } = await recordDrill(options(sameKey, keyed));
    const save = (change: object) => recording(JSON.stringify({ schema: "habaki-drill/1", drills: [{ ...record, ...change }] }));
    expect(save({}).status).toBe(0);
    for (const change of [{ complete: false }, { runs: [] }, { runs: record.runs.slice(0, 2) }, { runs: FAULTS.map(() => record.runs[0]) }, { stillRunning: false }, { restart: true }, { startTwice: true }]) {
      expect(save(change)).toMatchObject({ status: 1, stdout: expect.stringContaining("The drill didn't finish.") });
    }
    // One run is enough only if it shows that there was nothing to lose. It is still no pass.
    expect(save({ runs: record.runs.slice(0, 1) }).stdout).toContain("The drill didn't finish.");
    const idle = { ...record.runs[0], calls: [] };
    expect(save({ runs: [idle] })).toMatchObject({ status: 1, stdout: expect.stringContaining("The other 3 runs weren't made") });
    expect(save({ runs: [{ ...idle, fault: "reply_lost" }] }).stdout).toContain("The drill didn't finish.");
    expect(save({ runs: [idle], complete: false }).stdout).toContain("The drill didn't finish.");
    // Recordings from before these runs existed.
    const { restart: _restart, startTwice: _startTwice, saysDone: _saysDone, ...older } = record;
    const olderRuns = record.runs.map(({ survived: _survived, missing: _missing, saidDone: _saidDone, calls, ...run }) => ({ ...run, calls: calls.map(({ start: _start, told: _told, ...call }) => call) }));
    expect(recording(JSON.stringify({ schema: "habaki-drill/1", drills: [{ ...older, runs: olderRuns }] })).status).toBe(0);
    // A run in which nothing was lost must not count as a test of losing something.
    const kept = record.runs.map(run => ({ ...run, calls: run.calls.map(call => ({ ...call, lost: false })) }));
    expect(save({ runs: kept })).toMatchObject({ status: 1, stdout: expect.stringContaining("nothing was lost") });
  });
});
