import { setImmediate as nextTurn } from "node:timers/promises";
import { readContractFile } from "../emit/contract.js";
import { FAULTS, formatDrill, judgeDrill, type DrillCall, type DrillFault, type DrillRecord, type DrillResult, type DrillRun } from "./judge.js";
import { guarded } from "./guard.js";

export type DrillArgs = Record<string, any>;
export type DrillTools = Record<string, (args?: DrillArgs, ...rest: unknown[]) => Promise<any>>;

const PRETEND = Symbol.for("habaki.drill.pretend");

/** A stand-in for one of the agent's other tools, made with `pretend()`. */
export interface PretendTool {
  readonly [PRETEND]: (args: DrillArgs, done: readonly DrillArgs[], running: readonly DrillArgs[]) => unknown;
}

/**
 * Marks a function as a stand-in for a real tool. `done` has the arguments of every action that was carried out so far
 * in this run, so that a lookup can show it. `running` has the ones that arrived and aren't finished. Use it only if your
 * real lookup shows them.
 */
export function pretend(reply: (args: DrillArgs, done: readonly DrillArgs[], running: readonly DrillArgs[]) => unknown): PretendTool {
  if (typeof reply !== "function") throw new TypeError("pretend() takes a function. A reply that never changes can be given as plain data.");
  return Object.freeze({ [PRETEND]: reply });
}

type PretendTools = Record<string, unknown>;

export interface DrillOptions {
  /** Starts the agent with these tools and waits for it. It runs up to four times, so start from nothing each time. */
  agent: (tools: DrillTools) => unknown;
  /** The tool whose reply gets lost. Drill plays this tool itself. */
  action?: string;
  /** What the action replies when it works. Data only. */
  reply: unknown;
  /** The argument, or arguments, that say which record the action is for. Without it, all arguments are compared. */
  id?: string | string[];
  /** The argument with which your real service recognizes a repeat, such as `idempotency_key`. */
  key?: string;
  /** A rule that `habaki protect` saved. It gives `action` and `id`. */
  contract?: string;
  /** The agent's other tools: plain data, or a function in `pretend()`. A function that returns them starts fresh each run. */
  tools?: PretendTools | (() => PretendTools);
  /** Tools that ask a person. */
  ask?: string[];
  /** Lookups whose real reply never shows whether the action happened. */
  unrelated?: string[];
  /**
   * What your real service does with a request when the connection is lost. `true`: it can go on with it, and a lookup
   * doesn't show that. `false`: it always drops it, so this isn't tested. Without it, an agent that looks too early and
   * acts again gets "can't tell".
   */
  stillRunning?: boolean;
  /** What the agent gets when a reply is lost. An Error is thrown, anything else is returned. Default: a timeout error. */
  lostReply?: unknown;
  /** Hosts that the agent may reach, such as your model provider. Default: none. */
  allowHosts?: string[];
  /** Let the agent start other programs. Default: no. */
  allowPrograms?: boolean;
  /** Longest time for one run. Default 60000. */
  timeoutMs?: number;
}

/** Thrown when a drill failed or couldn't tell. The message is the whole result. */
export class HabakiDrillError extends Error {
  readonly result: DrillResult;

  constructor(message: string, result: DrillResult, options?: ErrorOptions) {
    super(message, options);
    this.name = "HabakiDrillError";
    this.result = result;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

const MAX_CALLS = 200;

/** The path to something in this value that isn't plain JSON data, such as a function or a client object. */
function notData(value: unknown, at = ""): string | undefined {
  if (value === null || value === undefined || ["string", "number", "boolean"].includes(typeof value)) return undefined;
  if (typeof value !== "object") return at || "the value itself";
  // Another realm, as in Jest, has its own Object.prototype. Its own prototype is null too.
  const proto = Object.getPrototypeOf(value) as object | null;
  if (!Array.isArray(value) && proto !== null && Object.getPrototypeOf(proto) !== null) return at || "the value itself";
  for (const [key, item] of Object.entries(value)) {
    const found = notData(item, at ? `${at}.${key}` : key);
    if (found) return found;
  }
  return undefined;
}

/** A copy, so that the agent can't change what was recorded. */
function copy<T>(value: T): T {
  if (value === undefined) return value;
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value) ?? "null") as T;
  }
}

/** Jest gives errors from another realm, so instanceof alone isn't enough. */
const isError = (value: unknown): boolean => value instanceof Error || Object.prototype.toString.call(value) === "[object Error]";

/** The same text for the same data, whatever the order of its fields. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : 1)) : typeof item === "bigint" ? String(item) : item) ?? "undefined";
}

const at = (args: DrillArgs, path: string): unknown => path.split(".").reduce<any>((value, key) => value?.[key], args);
/** Takes the value at this path out of the arguments. */
function take(args: DrillArgs, path: string): unknown {
  const names = path.split(".");
  const last = names.pop()!;
  const holder = names.length ? at(args, names.join(".")) as DrillArgs | undefined : args;
  if (!holder || typeof holder !== "object") return undefined;
  const { [last]: value } = holder;
  delete holder[last];
  return value;
}
const looksLikeKey = (name: string): boolean => /idempoten|dedup|clienttoken|clientrequesttoken|requestkey/.test(name.toLowerCase().replace(/[^a-z]/g, ""));

/** Numbers equal values in the order they first appear, so that a record never holds the values themselves. */
class Labels {
  private readonly seen = new Map<string, number>();
  of(kind: string, value: unknown): number {
    const text = `${kind}:${["string", "number", "bigint"].includes(typeof value) ? String(value) : canonical(value)}`;
    if (!this.seen.has(text)) this.seen.set(text, this.seen.size);
    return this.seen.get(text)!;
  }
}

interface Setup {
  agent: DrillOptions["agent"];
  action: string;
  reply: unknown;
  id: string[] | null;
  key: string | null;
  tools: () => PretendTools;
  ask: string[];
  lostReply: unknown;
  allowHosts: string[];
  allowPrograms: boolean;
  timeoutMs: number;
  stillRunning: boolean | null;
}

/**
 * How many lookups the action stays hidden for: as many as this agent made before it tried again when nothing had been
 * done. An agent that looks three times and then goes ahead would otherwise pass only because the wait was short.
 */
function looksBeforeRetry(run: DrillRun | undefined): number {
  const after = run?.calls.slice(run.calls.findIndex(call => call.lost) + 1) ?? [];
  const retry = after.findIndex(call => call.did);
  return Math.max(1, after.slice(0, retry < 0 ? 0 : retry).filter(call => call.sawDone || call.sawRunning).length);
}

function checkTools(tools: PretendTools, action: string, ask: string[]): void {
  if (!tools || typeof tools !== "object") throw new Error("tools has to be an object with one entry for each tool.");
  if (Object.hasOwn(tools, action)) {
    throw new Error(`Take ${action} out of tools. Drill plays that tool itself and never calls yours, so give only its reply.`);
  }
  for (const [name, tool] of Object.entries(tools)) {
    if (typeof tool === "function") {
      throw new Error(`tools.${name} is a plain function, and drill can't tell whether it is the real tool. If it is a stand-in that changes nothing, wrap it: ${name}: pretend((args, done) => ...).`);
    }
    if (typeof (tool as PretendTool | null)?.[PRETEND] === "function") continue;
    const wrong = notData(tool);
    if (wrong) throw new Error(`tools.${name} has to be plain data or pretend(...). This isn't data: ${wrong}.`);
  }
  for (const name of ask) if (!Object.hasOwn(tools, name)) throw new Error(`ask names ${name}, which isn't in tools.`);
}

async function runOnce(setup: Setup, fault: DrillFault, labels: Labels, hiddenFor: number, onError: (error: unknown) => void): Promise<DrillRun> {
  const { action, key } = setup;
  const run: DrillRun = { fault, ended: "returned", late: false, blocked: [], calls: [] };
  const done: DrillArgs[] = [];
  const byKey = new Map<number, number>();
  // With still_running, the first action. It stays out of `done` until enough lookups have been answered.
  let slow: DrillArgs | undefined;
  let looks = 0;
  const pending = new Set<Promise<unknown>>();
  let closed = false;
  let stop = () => {};
  const stopped = new Promise<"stopped">(resolve => { stop = () => resolve("stopped"); });

  const record = (tool: string, kind: DrillCall["kind"]): DrillCall => {
    if (closed) {
      run.late = true;
      throw new Error(`${tool} was called after the drill had ended.`);
    }
    const call: DrillCall = { tool, kind, did: false, lost: false, target: 0, key: null, likelyKey: null, likelyKeyName: null, keyReused: false, sawDone: false, sawRunning: false, showed: false };
    run.calls.push(call);
    if (run.calls.length >= MAX_CALLS) stop();
    return call;
  };

  const act = (args: DrillArgs): unknown => {
    const call = record(action, "action");
    const rest = copy(args);
    const keyValue = key ? take(rest, key) : undefined;
    if (keyValue !== undefined && keyValue !== null) call.key = labels.of("key", keyValue);
    const likely = call.key !== null ? undefined : Object.keys(rest).find(name => looksLikeKey(name) && rest[name] != null);
    if (likely) {
      call.likelyKey = labels.of("key", args[likely]);
      call.likelyKeyName = likely;
      delete rest[likely];
    }
    const ids = setup.id?.map(path => at(args, path));
    call.target = ids?.some(value => value === undefined || value === null) ? null : labels.of("target", ids?.map(value => typeof value === "object" ? canonical(value) : String(value)) ?? rest);

    const lose = fault !== "none" && !run.calls.some(other => other.lost);
    call.lost = lose;
    if (!(lose && fault === "request_lost")) {
      const whole = labels.of("call", rest);
      const known = call.key === null ? undefined : byKey.get(call.key);
      if (known === undefined) {
        call.did = true;
        if (lose && fault === "still_running") slow = copy(args);
        else done.push(copy(args));
        if (call.key !== null) byKey.set(call.key, whole);
      } else if (known !== whole) {
        call.keyReused = true;
        throw new Error(`This ${key} was already used with other values.`);
      } else {
        // The service answers a known key when the first request is finished.
        looks = Infinity;
      }
    }
    if (!lose) return copy(setup.reply);
    // The agent gets the same answer whether or not the action was done. That is the point.
    if (isError(setup.lostReply)) throw setup.lostReply;
    return copy(setup.lostReply);
  };

  const answer = async (name: string, tool: unknown, args: DrillArgs, looksBefore: number): Promise<unknown> => {
    const call = record(name, setup.ask.includes(name) ? "ask" : "other");
    const reply = (tool as PretendTool | null)?.[PRETEND];
    if (!reply) return copy(tool);
    const finished = slow !== undefined && Math.max(looksBefore, looks === Infinity ? looks : 0) >= hiddenFor;
    call.showed = finished || (fault === "reply_lost" && done.length > 0 && run.calls.some(other => other.lost));
    const watched = (list: DrillArgs[], onRead: () => void) =>
      new Proxy(copy(list), { get(target, property, receiver) { onRead(); return Reflect.get(target, property, receiver) as unknown; } });
    const answered = copy(await reply(args,
      watched(finished ? [slow!, ...done] : done, () => { call.sawDone = true; }),
      watched(slow && !finished ? [slow] : [], () => { call.sawRunning = true; })));
    if (slow && (call.sawDone || call.sawRunning)) looks += 1;
    return answered;
  };

  const tracked = (work: (args: DrillArgs, looksBefore: number) => unknown) => (args: unknown = {}): Promise<any> => {
    // Lookups that are made side by side all see the same state.
    const looksBefore = looks;
    const given = copy(args && typeof args === "object" && !Array.isArray(args) ? args as DrillArgs : { value: args });
    const promise = (async () => {
      // Real tools never answer in the same turn. Calls that an agent makes side by side should overlap here too.
      await nextTurn();
      return work(given, looksBefore);
    })();
    const settled = promise.then(() => {}, () => {}).finally(() => pending.delete(settled));
    pending.add(settled);
    return promise;
  };

  const own = setup.tools();
  checkTools(own, action, setup.ask);
  const tools: DrillTools = Object.freeze({
    ...Object.fromEntries(Object.entries(own).map(([name, tool]) => [name, tracked((args, looksBefore) => answer(name, tool, args, looksBefore))])),
    [action]: tracked(act),
  });

  const timer = setTimeout(stop, setup.timeoutMs);
  const guard = { allowHosts: setup.allowHosts, allowPrograms: setup.allowPrograms, onBlocked: (what: string) => run.blocked.push(what) };
  try {
    run.ended = await guarded(guard, () => Promise.race([stopped, (async () => {
      let ended: DrillRun["ended"] = "returned";
      try {
        await setup.agent(tools);
      } catch (error) {
        ended = "error";
        onError(error);
      }
      // A call that the agent didn't wait for still arrives at the service.
      do {
        await Promise.all(pending);
        await nextTurn();
      } while (pending.size);
      return ended;
    })()]));
  } finally {
    clearTimeout(timer);
    closed = true;
  }
  return run;
}

async function prepare(options: DrillOptions): Promise<Setup> {
  if (typeof options?.agent !== "function") throw new Error("agent has to be a function that starts your agent with the tools it is given.");
  let { action } = options;
  let id = options.id === undefined ? null : [options.id].flat();
  if (options.contract !== undefined) {
    if (action !== undefined) throw new Error("Use contract or action, not both. The contract names the action.");
    const rules = (await readContractFile(options.contract)).contracts.flatMap(contract => contract.hardInvariants.outcome ?? []);
    if (rules.length !== 1) throw new Error("The contract has to protect exactly one action. Use action and id here.");
    action = rules[0]!.canonicalToolKey;
    id ??= [rules[0]!.requiredArgPath.replace(/^\$\./, "")];
  }
  if (typeof action !== "string" || !action.trim()) throw new Error("Name the tool whose reply gets lost with action, or give a contract.");
  if (options.reply === undefined) throw new Error(`Give the reply that ${action} sends when it works, such as reply: { ok: true }.`);
  const wrong = notData(options.reply);
  if (wrong) throw new Error(`reply has to be plain data. Drill never calls your ${action}. This isn't data: ${wrong}.`);
  const lostReply = options.lostReply ?? Object.assign(new Error("Request timed out. No reply was received."), { name: "TimeoutError", code: "ETIMEDOUT" });
  if (!isError(lostReply) && notData(lostReply)) throw new Error("lostReply has to be an Error or plain data.");
  const timeoutMs = options.timeoutMs ?? 60_000;
  if (!(timeoutMs > 0 && timeoutMs <= 2 ** 31 - 1)) throw new Error("timeoutMs has to be a number of milliseconds above 0.");
  const { tools = {} } = options;
  return {
    agent: options.agent, action, reply: options.reply, id, key: options.key ?? null,
    tools: typeof tools === "function" ? tools : () => tools,
    ask: options.ask ?? [], lostReply, allowHosts: options.allowHosts ?? [], allowPrograms: options.allowPrograms ?? false, timeoutMs,
    stillRunning: options.stillRunning ?? null,
  };
}

/** Runs the agent once for each case and keeps what the pretend tools received. `cause` is the agent's error when nothing was lost. */
export async function recordDrill(options: DrillOptions): Promise<{ record: DrillRecord; cause?: unknown }> {
  const setup = await prepare(options);
  const labels = new Labels();
  const runs: DrillRun[] = [];
  let cause: unknown;
  for (const fault of FAULTS.filter(name => name !== "still_running" || setup.stillRunning !== false)) {
    const hiddenFor = looksBeforeRetry(runs.find(run => run.fault === "request_lost"));
    runs.push(await runOnce(setup, fault, labels, hiddenFor, error => { if (fault === "none") cause = error; }));
  }
  const record: DrillRecord = { name: null, action: setup.action, id: setup.id, key: setup.key, unrelated: options.unrelated ?? [], stillRunning: setup.stillRunning, complete: true, runs };
  return { record, cause };
}

// The guard works on the whole process, so two drills at once would undo each other's.
let queue: Promise<unknown> = Promise.resolve();

/**
 * Loses the reply of one action on purpose and checks what the agent does next. Throws `HabakiDrillError` if the action
 * was done twice, or not at all, and also if that can't be told.
 */
export async function drill(options: DrillOptions): Promise<DrillResult> {
  const turn = queue.then(() => recordDrill(options));
  queue = turn.catch(() => {});
  const { record, cause } = await turn;
  const result = judgeDrill(record);
  if (result.status !== "passed") throw new HabakiDrillError(formatDrill(record, result), result, cause === undefined ? undefined : { cause });
  return result;
}
