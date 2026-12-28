import { setImmediate as nextTurn, setTimeout as wait } from "node:timers/promises";
import { readContractFile } from "../emit/contract.js";
import { faultsOf, formatDrill, judgeDrill, type DrillCall, type DrillFault, type DrillRecord, type DrillResult, type DrillRun } from "./judge.js";
import { guarded } from "./guard.js";
import { CutConnection, LostReply, readToolList, standIn, type McpTool, type StandIn } from "./mcp.js";
import { checkWorkflow } from "./n8n.js";
import { checkWeb, webService, type DrillWeb, type WebService } from "./web.js";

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
  /**
   * Starts the agent with these tools and waits for it. It runs once for each case, so start from nothing each time. With
   * `mcp` or `web`, connect the agent to `url` in place of the real server. The address is another one each time.
   */
  agent: (tools: DrillTools, url: string) => unknown;
  /** The tool whose reply gets lost. Drill plays this tool itself. */
  action?: string;
  /** What the action replies when it works. Data only. */
  reply: unknown;
  /** The argument, or arguments, that say which record the action is for. Without it, all arguments are compared. */
  id?: string | string[];
  /**
   * The argument with which your real service recognizes a repeat, such as `idempotency_key`. If your real tool adds the key
   * by itself, give a function that makes the same key from the arguments.
   */
  key?: string | ((args: DrillArgs) => unknown);
  /**
   * What the agent gets when it asks for the action again and your real service refuses that, because it was done for this
   * record. An Error is thrown, anything else is returned. Without it, the pretend service does it a second time.
   */
  repeatReply?: unknown;
  /** A rule that `habaki protect` saved. It gives `action` and `id`. */
  contract?: string;
  /** The agent's other tools: plain data, or a function in `pretend()`. A function that returns them starts fresh each run. */
  tools?: PretendTools | (() => PretendTools);
  /**
   * For an agent whose tools come from an MCP server: what `tools/list` replied, or the path of a file with it. Drill
   * plays that server at `url`, and answers from `reply` and `tools`. It never connects to the real one.
   */
  mcp?: string | readonly object[] | { tools: readonly object[] };
  /**
   * For an agent that calls its tools at a web address, such as an n8n workflow. Drill plays that service at `url` on this
   * computer, and answers from `reply` and `tools`. It never connects to the real one. If the agent is a program of its
   * own, drill can't stop what it sends to other addresses.
   */
  web?: DrillWeb;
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
  /**
   * Also test a crash: the agent stops for good right after the action, and in another run right before it. Then it is
   * started again. `true` calls `agent` again, as a job queue does. A function is called instead of it, for an agent
   * that goes on from what it saved. What the agent keeps in memory isn't lost, as it would be in a real crash.
   */
  restart?: boolean | DrillOptions["agent"];
  /**
   * Also test the same job coming twice, as queues and webhooks can send it: once after the first has finished, and once
   * while it is at work. `true` calls `agent` for the second one too, and a function is called instead of it.
   */
  startTwice?: boolean | DrillOptions["agent"];
  /**
   * Whether an answer of the agent says that the action was done, so that drill can tell when that isn't true. It gets
   * what `agent` returns, such as `answer => answer.status === "refunded"`. Anything but true or false means that it
   * can't tell. Without this option drill doesn't look at the answer.
   */
  saysDone?: (answer: any) => boolean | undefined;
  /**
   * Whether an answer of the agent says openly that the action isn't confirmed. An agent that stops with such an answer
   * passes. Use it only if a person reads the answer, as in a chat. It gets what `agent` returns.
   */
  saysUnsure?: (answer: any) => boolean | undefined;
  /** What the agent gets when a reply is lost. An Error is thrown, anything else is returned. Default: a timeout error. */
  lostReply?: unknown;
  /**
   * With `mcp`: lose the reply by breaking the connection, so that the agent gets the error that its own MCP client makes
   * of that. Default: an error reply with the code of a timeout, which some clients report in another way.
   */
  cutConnection?: boolean;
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
/** How long the agent lives on after the action, before it crashes. What it was saving in the background gets saved. */
const CRASH_AFTER_MS = 50;
/** A request that the agent sent and didn't wait for needs a moment to arrive at the pretend MCP server. */
const QUIET_MS = 30;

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

/** A reply without what is different each time anyway, such as an ID, a time or a counter. "Taken" and false stay. */
function gist(reply: unknown): unknown {
  if (Array.isArray(reply)) return reply.map(gist);
  if (reply && typeof reply === "object" && !(reply instanceof Date)) return Object.fromEntries(Object.entries(reply).map(([key, item]) => [key, gist(item)]));
  if (typeof reply === "number") return reply === 0 ? 0 : 1;
  return typeof reply === "boolean" || reply == null ? reply ?? null : String(reply).replace(/\S*\d\S*/g, "#");
}

/** Whether there is nothing in this reply: an empty list, or an object with only such fields, zeros and false. */
const isEmpty = (reply: unknown): boolean => reply && typeof reply === "object" ? Object.values(reply).every(isEmpty) : !reply;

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
  key: string | ((args: DrillArgs) => unknown) | null;
  repeatReply: unknown;
  tools: () => PretendTools;
  ask: string[];
  lostReply: unknown;
  cutConnection: boolean;
  allowHosts: string[];
  allowPrograms: boolean;
  timeoutMs: number;
  stillRunning: boolean | null;
  /** What to call for the second start, for each kind that is tested. */
  restart: DrillOptions["agent"] | null;
  startTwice: DrillOptions["agent"] | null;
  mcp: McpTool[] | null;
  web: DrillWeb | null;
  saysDone: ((answer: any) => unknown) | null;
  saysUnsure: ((answer: any) => unknown) | null;
}

/** One start of the agent. A dead one has crashed: nothing it calls arrives, and it never gets another reply. */
interface Start { number: 0 | 1; dead?: number; pending: Set<Promise<unknown>> }
const never = () => new Promise<never>(() => {});

/**
 * How many lookups the action stays hidden for: as many as this agent made before it tried again when nothing had been
 * done. An agent that looks three times and then goes ahead would otherwise pass only because the wait was short.
 */
function looksBeforeRetry(run: DrillRun | undefined): number {
  const after = run?.calls.slice(run.calls.findIndex(call => call.lost) + 1) ?? [];
  const retry = after.findIndex(call => call.did);
  return Math.max(1, after.slice(0, retry < 0 ? 0 : retry).filter(call => call.sawDone || call.sawRunning).length);
}

function checkTools(tools: PretendTools, action: string, ask: string[], mcp: McpTool[] | null, web: DrillWeb | null): void {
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
  for (const name of mcp ? [action, ...Object.keys(tools)] : []) {
    if (!mcp!.some(tool => tool.name === name)) throw new Error(`${name} isn't in the list of MCP tools. Use the name that the server gives it.`);
  }
  for (const name of web ? [action, ...Object.keys(tools)] : []) {
    if (!Object.hasOwn(web!.routes, name)) throw new Error(`web.routes has no address for ${name}.`);
  }
  for (const name of ask) if (!Object.hasOwn(tools, name)) throw new Error(`ask names ${name}, which isn't in tools.`);
}

async function runOnce(setup: Setup, web: WebService | null, fault: DrillFault, labels: Labels, hiddenFor: number, onError: (error: unknown) => void): Promise<DrillRun> {
  const { action, key } = setup;
  const run: DrillRun = { fault, ended: "returned", late: false, blocked: [], survived: false, missing: [], saidDone: null, saidUnsure: null, calls: [] };
  const done: DrillArgs[] = [];
  const byKey = new Map<number, number>();
  // With still_running, the first action. It stays out of `done` until enough lookups have been answered.
  let slow: DrillArgs | undefined;
  let looks = 0;
  // The user's own function for the key gave an error. The agent isn't to blame for what it does then.
  let keyError: { cause: unknown } | undefined;
  let closed = false;
  let stop = () => {};
  const stopped = new Promise<"stopped">(resolve => { stop = () => resolve("stopped"); });

  let crash = () => {};
  const crashed = new Promise<"crashed">(resolve => { crash = () => resolve("crashed"); });
  // With started_twice, the first start waits right before its action until the second one has acted or ended.
  let second: Promise<DrillRun["ended"]> | undefined;
  let secondActed = () => {};
  const acted = new Promise<void>(resolve => { secondActed = resolve; });

  const record = (start: Start, tool: string, kind: DrillCall["kind"]): DrillCall => {
    if (closed) {
      run.late = true;
      throw new Error(`${tool} was called after the drill had ended.`);
    }
    const call: DrillCall = { tool, kind, did: false, lost: false, target: 0, key: null, likelyKey: null, likelyKeyName: null, keyReused: false, sawDone: false, sawRunning: false, showed: false, start: start.number, told: null, reply: null, empty: false, broke: false, refused: false, values: null };
    run.calls.push(call);
    if (run.calls.length >= MAX_CALLS) stop();
    return call;
  };

  const act = (start: Start, args: DrillArgs): unknown => {
    const call = record(start, action, "action");
    const rest = copy(args);
    let keyValue: unknown;
    try {
      keyValue = typeof key === "function" ? key(copy(args)) : key ? take(rest, key) : undefined;
      // Two promises would look like the same key.
      if (typeof key === "function" && keyValue != null && !["string", "number", "bigint"].includes(typeof keyValue)) throw new TypeError("The key has to be a text or a number.");
    } catch (cause) {
      keyError ??= { cause };
      stop();
      throw cause;
    }
    if (keyValue !== undefined && keyValue !== null) call.key = labels.of("key", keyValue);
    const likely = call.key !== null ? undefined : Object.keys(rest).find(name => looksLikeKey(name) && rest[name] != null);
    if (likely) {
      call.likelyKey = labels.of("key", args[likely]);
      call.likelyKeyName = likely;
      delete rest[likely];
    }
    const ids = setup.id?.map(path => at(args, path));
    call.target = ids?.some(value => value === undefined || value === null) ? null : labels.of("target", ids?.map(value => typeof value === "object" ? canonical(value) : String(value)) ?? rest);

    const whole = labels.of("call", rest);
    call.values = whole;
    const lose = !["none", "started_again", "started_twice"].includes(fault) && !run.calls.some(other => other.lost);
    call.lost = lose;
    if (!(lose && (fault === "request_lost" || fault === "crash_before"))) {
      const known = call.key === null ? undefined : byKey.get(call.key);
      if (known === undefined && setup.repeatReply !== undefined && call.target !== null &&
        run.calls.some(other => other.did && other.target === call.target && (!slow || !other.lost || looks >= hiddenFor))) {
        call.refused = true;
        if (start.number === 1) secondActed();
        if (isError(setup.repeatReply)) throw setup.repeatReply;
        return copy(setup.repeatReply);
      }
      if (known === undefined) {
        call.did = true;
        if (lose && fault === "still_running") slow = copy(args);
        else done.push(copy(args));
        if (call.key !== null) byKey.set(call.key, whole);
      } else if (known !== whole) {
        call.keyReused = true;
        throw new Error(`This ${typeof key === "function" ? "idempotency key" : key} was already used with other values.`);
      } else {
        // The service answers a known key when the first request is finished.
        looks = Infinity;
      }
    }
    if (start.number === 1) secondActed();
    if (!lose) return copy(setup.reply);
    if (fault === "crash_after" || fault === "crash_before") {
      return wait(CRASH_AFTER_MS).then(() => {
        start.dead = performance.now();
        crash();
        return never();
      });
    }
    // The agent gets the same answer whether or not the action was done. That is the point.
    if (isError(setup.lostReply)) throw setup.lostReply;
    return copy(setup.lostReply);
  };

  const answer = async (start: Start, name: string, tool: unknown, args: DrillArgs, looksBefore: number): Promise<unknown> => {
    const call = record(start, name, setup.ask.includes(name) ? "ask" : "other");
    const reply = (tool as PretendTool | null)?.[PRETEND];
    if (!reply) {
      call.told = labels.of("reply", gist(tool));
      call.reply = labels.of("whole reply", tool);
      call.empty = isEmpty(tool);
      return copy(tool);
    }
    const finished = slow !== undefined && Math.max(looksBefore, looks === Infinity ? looks : 0) >= hiddenFor;
    call.showed = finished || (done.length > 0 && (fault === "started_again" ? start.number === 1
      : (fault === "reply_lost" || fault === "crash_after") && run.calls.some(other => other.lost)));
    const watched = (list: DrillArgs[], onRead: () => void) =>
      new Proxy(copy(list), { get(target, property, receiver) { onRead(); return Reflect.get(target, property, receiver) as unknown; } });
    let answered: unknown;
    try {
      answered = copy(await reply(args,
        watched(finished ? [slow!, ...done] : done, () => { call.sawDone = true; }),
        watched(slow && !finished ? [slow] : [], () => { call.sawRunning = true; })));
    } catch (error) {
      call.broke = true;
      throw error;
    }
    call.told = labels.of("reply", gist(answered));
    call.reply = labels.of("whole reply", answered);
    call.empty = isEmpty(answered);
    if (slow && (call.sawDone || call.sawRunning)) looks += 1;
    return answered;
  };

  const tracked = (start: Start, work: (args: DrillArgs, looksBefore: number) => unknown) => (args: unknown = {}): Promise<any> => {
    if (start.dead) {
      // Calls that belong together may start a moment apart.
      if (!closed && performance.now() - start.dead > 100) run.survived = true;
      return never();
    }
    // Lookups that are made side by side all see the same state.
    const looksBefore = looks;
    const given = copy(args && typeof args === "object" && !Array.isArray(args) ? args as DrillArgs : { value: args });
    const promise = (async () => {
      // Real tools never answer in the same turn. Calls that an agent makes side by side should overlap here too.
      await nextTurn();
      // What was on its way when the agent crashed doesn't arrive any more, and its reply doesn't either.
      if (start.dead) return never();
      const result: unknown = await work(given, looksBefore);
      return start.dead ? never() : result;
    })();
    const settled = promise.then(() => {}, () => {}).finally(() => start.pending.delete(settled));
    start.pending.add(settled);
    return promise;
  };

  const own = setup.tools();
  checkTools(own, action, setup.ask, setup.mcp, setup.web);
  const servers: StandIn[] = [];
  const guard = { allowHosts: setup.allowHosts, allowPrograms: setup.allowPrograms, ownPorts: web?.ports ?? new Map<number, boolean>(), onBlocked: (what: string) => { run.blocked.push(what); } };
  const begin = async (number: Start["number"], agent: DrillOptions["agent"]): Promise<DrillRun["ended"]> => {
    const start: Start = { number, pending: new Set() };
    const tools: DrillTools = Object.freeze({
      ...Object.fromEntries(Object.entries(own).map(([name, tool]) => [name, tracked(start, (args, looksBefore) => answer(start, name, tool, args, looksBefore))])),
      [action]: tracked(start, async args => {
        if (fault === "started_twice" && number === 0) await Promise.race([second ??= begin(1, setup.startTwice!), acted]);
        return act(start, args);
      }),
    });
    // The pretend web service goes on until the whole drill is over, so there a late request is noticed.
    const unknown = (name: string) => {
      if (closed) run.late = true;
      else if (start.dead === undefined) run.missing.push(name);
    };
    const serve = async (name: string, args: unknown) => {
      const tool = Object.hasOwn(tools, name) ? tools[name] : undefined;
      if (!tool) {
        unknown(name);
        throw new Error("This tool has no reply in the drill.");
      }
      try {
        return await tool(args as DrillArgs) as unknown;
      } catch (error) {
        if (!isError(setup.lostReply) || error !== setup.lostReply) throw error;
        throw setup.mcp && setup.cutConnection ? new CutConnection() : new LostReply((error as Error).message);
      }
    };
    const server = setup.mcp && await standIn(setup.mcp, serve);
    const visit = web?.visit({ call: serve, unknown });
    const quiet = server ? QUIET_MS : web?.quietMs;
    const arrived = server ?? visit;
    if (server) {
      servers.push(server);
      guard.ownPorts.set(server.port, true);
    }
    let ended: DrillRun["ended"] = "returned";
    try {
      const answer: unknown = await agent(tools, arrived?.url ?? "");
      // With two starts, the second one's answer is the last word. In the normal run an answer has to be recognized.
      if (start.dead === undefined && !closed && (number === 1 || !second)) {
        const said = (rule: ((answer: any) => unknown) | null): boolean | null => {
          let value: unknown;
          try { value = rule?.(answer); } catch { /* It isn't clear then. */ }
          return typeof value === "boolean" ? value : null;
        };
        run.saidDone = said(setup.saysDone) ?? (setup.saysDone && fault === "none" ? false : null);
        run.saidUnsure = said(setup.saysUnsure);
      }
    } catch (error) {
      ended = "error";
      onError(error);
    }
    // A call that the agent didn't wait for still arrives at the service.
    let seen: number | undefined;
    do {
      seen = arrived?.count().all;
      await Promise.all(start.pending);
      await (quiet === undefined ? nextTurn() : wait(quiet));
    } while (start.pending.size || arrived?.count().open || arrived?.count().all !== seen);
    return ended;
  };
  const wholeRun = async (): Promise<DrillRun["ended"]> => {
    const first = await Promise.race([begin(0, setup.agent), crashed]);
    if (first === "crashed") return begin(1, setup.restart!);
    if (fault === "started_again") second = begin(1, setup.startTwice!);
    const other = await second;
    return other === "error" ? other : first;
  };

  const timer = setTimeout(stop, setup.timeoutMs);
  try {
    run.ended = await guarded(guard, () => Promise.race([stopped, wholeRun()]));
  } finally {
    clearTimeout(timer);
    closed = true;
    for (const server of servers) {
      server.close();
      guard.ownPorts.set(server.port, false);
    }
  }
  if (keyError) throw new Error("The function in key gave an error or no text, so drill can't tell which key your tool sends.", keyError);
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
    // The plain rule names no ID. Then drill compares every argument, as it does without id.
    if (rules[0]!.requiredArgPath) id ??= [rules[0]!.requiredArgPath.replace(/^\$\./, "")];
  }
  if (typeof action !== "string" || !action.trim()) throw new Error("Name the tool whose reply gets lost with action, or give a contract.");
  if (options.reply === undefined) throw new Error(`Give the reply that ${action} sends when it works, such as reply: { ok: true }.`);
  const wrong = notData(options.reply);
  if (wrong) throw new Error(`reply has to be plain data. Drill never calls your ${action}. This isn't data: ${wrong}.`);
  const lostReply = options.lostReply ?? Object.assign(new Error("Request timed out. No reply was received."), { name: "TimeoutError", code: "ETIMEDOUT" });
  if (!isError(lostReply) && notData(lostReply)) throw new Error("lostReply has to be an Error or plain data.");
  const cutConnection = options.cutConnection ?? false;
  if (typeof cutConnection !== "boolean") throw new Error("cutConnection has to be true or false.");
  // With web, drill always closes the connection.
  if (cutConnection && options.mcp === undefined && options.web === undefined) throw new Error("cutConnection only works with mcp. Without it, give the error that your client throws as lostReply.");
  if (cutConnection && options.lostReply !== undefined) throw new Error("Use cutConnection or lostReply, not both. When the connection breaks, no reply arrives.");
  const timeoutMs = options.timeoutMs ?? 60_000;
  if (!(timeoutMs > 0 && timeoutMs <= 2 ** 31 - 1)) throw new Error("timeoutMs has to be a number of milliseconds above 0.");
  const { tools = {} } = options;
  const secondStart = (name: "restart" | "startTwice") => {
    const value = options[name] ?? false;
    if (typeof value !== "boolean" && typeof value !== "function") throw new Error(`${name} has to be true, or a function that starts your agent again with the tools it is given.`);
    return value === true ? options.agent : value || null;
  };
  if (options.web !== undefined) {
    checkWeb(options.web);
    if (options.mcp !== undefined) throw new Error("Use mcp or web, not both. Drill plays one server at a time.");
    if (options.restart) throw new Error("restart can't be used with web. A program of its own goes on after drill has cut it off, so that is no crash.");
    if (options.startTwice && options.web.port !== undefined) throw new Error("startTwice needs a new address for each start. Leave web.port out, and pass the address on to the agent.");
    // Without these two, the block holds everything that the agent sends elsewhere.
    const reachesOthers = Boolean(options.allowHosts?.length || options.allowPrograms);
    if (options.web.workflow !== undefined) await checkWorkflow(options.web.workflow, options.web.allowSteps ?? [], options.web.port);
    else if (reachesOthers && options.web.testCopy !== true) {
      throw new Error("Not started. Drill can't stop what another program sends to real addresses, and it would send that at least 4 times. For n8n, set web.workflow to the exported copy of the workflow, and drill names each step that may act for real. For another program, check that yourself, then set web.testCopy to true.");
    }
  }
  const said = options.saysDone ?? null;
  if (said !== null && typeof said !== "function") {
    throw new Error("saysDone has to be a function. It gets what your agent returns, and gives true if that says that the action was done.");
  }
  const saidUnsure = options.saysUnsure ?? null;
  if (saidUnsure !== null && typeof saidUnsure !== "function") {
    throw new Error("saysUnsure has to be a function. It gets what your agent returns, and gives true if that says openly that the action isn't confirmed.");
  }
  if (options.key !== undefined && options.key !== null && typeof options.key !== "function" && (typeof options.key !== "string" || !options.key)) {
    throw new Error("key has to be the name of an argument, or a function that gives the key that your real tool adds.");
  }
  if (options.repeatReply !== undefined && !isError(options.repeatReply) && notData(options.repeatReply)) throw new Error("repeatReply has to be an Error or plain data.");
  return {
    agent: options.agent, action, reply: options.reply, id, key: options.key ?? null, repeatReply: options.repeatReply,
    tools: typeof tools === "function" ? tools : () => tools,
    ask: options.ask ?? [], lostReply, cutConnection, allowHosts: options.allowHosts ?? [], allowPrograms: options.allowPrograms ?? false, timeoutMs,
    stillRunning: options.stillRunning ?? null, restart: secondStart("restart"), startTwice: secondStart("startTwice"),
    mcp: options.mcp === undefined ? null : await readToolList(options.mcp),
    web: options.web ?? null,
    saysDone: said, saysUnsure: saidUnsure,
  };
}

/** Runs the agent once for each case, or only once if it never calls the action, and keeps what the pretend tools received. `cause` is the agent's error when nothing was lost. */
export async function recordDrill(options: DrillOptions): Promise<{ record: DrillRecord; cause?: unknown }> {
  const setup = await prepare(options);
  const labels = new Labels();
  const runs: DrillRun[] = [];
  let cause: unknown;
  const web = setup.web && await webService(setup.web, typeof setup.key === "string" ? setup.key : null);
  const parts = { stillRunning: setup.stillRunning, restart: setup.restart !== null, startTwice: setup.startTwice !== null };
  try {
    for (const fault of faultsOf(parts)) {
      const hiddenFor = looksBeforeRetry(runs.find(run => run.fault === "request_lost"));
      runs.push(await runOnce(setup, web, fault, labels, hiddenFor, error => { if (fault === "none") cause = error; }));
      // Without the action there is no reply to lose, so the other runs would only cost time and money.
      if (fault === "none" && !runs[0]!.calls.some(call => call.kind === "action")) {
        // An agent that didn't wait for its tools may still call one. The result then says that, in place of a wrong guess.
        for (let i = 0; i < 20 && runs[0]!.ended === "returned" && !runs[0]!.late; i++) await wait(25);
        break;
      }
    }
  } finally {
    web?.close();
  }
  const record: DrillRecord = { name: null, action: setup.action, id: setup.id,
    key: typeof setup.key === "function" ? "idempotency key" : setup.key, toolAddsKey: typeof setup.key === "function", refusesRepeat: setup.repeatReply !== undefined,
    unrelated: options.unrelated ?? [], ...parts, saysDone: setup.saysDone !== null, saysUnsure: setup.saysUnsure !== null, web: setup.web !== null, complete: true, runs };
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
