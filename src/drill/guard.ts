import { AsyncLocalStorage } from "node:async_hooks";
import childProcess from "node:child_process";
import dgram from "node:dgram";
import http2 from "node:http2";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { Duplex } from "node:stream";
import workerThreads from "node:worker_threads";

/** Where a socket is about to connect, from the forms that net.connect, tls and http use. */
function targetOf(args: unknown[]): string {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (first && typeof first === "object") {
    const { path, host } = first as { path?: unknown; host?: unknown };
    // http adds a host as well, but a path always wins.
    if (typeof path === "string" && path) return "a local socket";
    return typeof host === "string" && host ? host : "localhost";
  }
  if (typeof first === "string" && !/^\d+$/.test(first)) return "a local socket";
  return typeof args[1] === "string" ? args[1] : "localhost";
}

/** The port of a connection to this computer, from the same forms. */
function localPort(args: unknown[]): number | undefined {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const { host, port } = (first && typeof first === "object" ? first : { port: first, host: args[1] }) as { host?: unknown; port?: unknown };
  return targetOf(args) === "127.0.0.1" && host === "127.0.0.1" ? Number(port) : undefined;
}

/** Who is on the other end of a connection. Undefined when that is no concern of a drill. */
function peersOf(socket: net.Socket): string[] | undefined {
  const { remoteAddress, servername, _host, server, _isStdio, _handle } = socket as net.Socket & { servername?: unknown; _host?: unknown; server?: unknown; _isStdio?: unknown; _handle?: object | null };
  // A server's side, this process's own output, and what is closed already.
  if (server || _isStdio || socket.destroyed) return undefined;
  const hosts = [servername, _host, remoteAddress].filter((host): host is string => typeof host === "string" && host !== "");
  if (hosts.length) return hosts;
  if (_handle?.constructor.name === "Pipe") return [PIPE];
  return socket.connecting ? ["a connection from before the drill"] : undefined;
}

/** A local socket, or the input of a program. The two look the same from here. */
const PIPE = "a local socket or a program from before the drill";

const plainHost = (host: string): string => host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");

export interface GuardOptions {
  allowHosts: string[];
  allowPrograms: boolean;
  /** Ports on 127.0.0.1 at which drill itself plays an MCP server. False when that has ended. */
  ownPorts: Map<number, boolean>;
  onBlocked(what: string): void;
}

/** The rules that hold for the code that this drill started, also when it goes on after the drill has ended. */
const started = new AsyncLocalStorage<GuardOptions>();
/** While a drill runs, its rules hold for the whole process. */
let running: GuardOptions | undefined;
const rules = (): GuardOptions | undefined => started.getStore() ?? running;

function refuse(guard: GuardOptions, what: string): Error {
  guard.onBlocked(what);
  return Object.assign(new Error(`habaki drill stopped a connection to ${what}. Only pretend tools run in a drill.`), { code: "HABAKI_DRILL_BLOCKED" });
}
const allows = (guard: GuardOptions, hosts: string[]): boolean => hosts.some(host => guard.allowHosts.some(allowed => plainHost(allowed) === plainHost(host)));

let installed = false;
/** The connections that a drill let through. */
const letThrough = new WeakMap<net.Socket, GuardOptions>();

/** The prototype of a client's HTTP/2 session. Node.js doesn't export it. */
function http2Sessions(): { request(...args: unknown[]): unknown } {
  const session = http2.connect("http://127.0.0.1", { createConnection: () => new Duplex({ read() {}, write(_chunk, _encoding, done) { done(); } }) });
  session.on("error", () => {}).destroy();
  return Object.getPrototypeOf(session) as { request(...args: unknown[]): unknown };
}

/** Puts the checks in once and leaves them there. Outside a drill they pass everything on. */
function install(): void {
  if (installed) return;
  installed = true;

  const { connect, write, end } = net.Socket.prototype;
  const sessions = http2Sessions();
  net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
    const guard = rules();
    const target = guard && targetOf(args);
    const own = guard?.ownPorts.get(localPort(args)!);
    if (!guard || own || allows(guard, [target!])) {
      if (guard) letThrough.set(this, guard);
      return Reflect.apply(connect, this, args) as net.Socket;
    }
    // Another program may have the port of a server that has ended. Trying it again isn't the agent's fault.
    const error = own === false ? Object.assign(new Error("The drill has ended."), { code: "ECONNREFUSED" }) : refuse(guard, target!);
    process.nextTick(() => this.destroy(error));
    return this;
  } as typeof connect;
  // Nothing may use a connection that was already open. A client can hold a request back until it is connected or free, and
  // then sends it from other code than the agent's, so this holds for the whole process too.
  const stopped = (socket: net.Socket): Error | undefined => {
    const guard = rules();
    if (!guard || letThrough.get(socket) === guard) return undefined;
    const peers = peersOf(socket);
    if (!peers || allows(guard, peers) || (peers[0] === PIPE && guard.allowPrograms)
      || (socket.remoteAddress === "127.0.0.1" && guard.ownPorts.has(socket.remotePort!))) return undefined;
    const error = refuse(guard, peers[0]!);
    process.nextTick(() => socket.destroy(error));
    return error;
  };
  const stopsSending = (socket: net.Socket): boolean => stopped(socket) !== undefined;
  net.Socket.prototype.write = function (this: net.Socket, ...args: unknown[]) {
    return stopsSending(this) ? false : Reflect.apply(write, this, args) as boolean;
  } as typeof write;
  // It can send a last piece without calling write. Closing a connection sends nothing.
  net.Socket.prototype.end = function (this: net.Socket, ...args: unknown[]) {
    const sends = args[0] !== undefined && args[0] !== null && typeof args[0] !== "function";
    return sends && stopsSending(this) ? this : Reflect.apply(end, this, args) as net.Socket;
  } as typeof end;

  // For what gets past the two above: a write that somebody took from the class before the drill, or that had to wait.
  for (const name of ["_write", "_writev"] as const) {
    const original = net.Socket.prototype[name] as (...args: unknown[]) => void;
    net.Socket.prototype[name] = function (this: net.Socket, ...args: unknown[]) {
      const error = stopped(this);
      if (error) (args.at(-1) as (error: Error) => void)(error);
      else Reflect.apply(original, this, args);
    };
  }
  // HTTP/2 writes to the connection by itself.
  const { request } = sessions;
  sessions.request = function (this: object, ...args: unknown[]) {
    const socket = Object.getOwnPropertySymbols(this).find(symbol => symbol.description === "socket");
    const error = socket && stopped((this as Record<symbol, net.Socket>)[socket]!);
    if (error) throw error;
    return Reflect.apply(request, this, args);
  };

  const { send } = dgram.Socket.prototype;
  dgram.Socket.prototype.send = function (this: dgram.Socket, ...args: unknown[]) {
    const guard = rules();
    if (!guard) return Reflect.apply(send, this, args) as void;
    // The address is the last text among the arguments. The first argument is the message.
    const target = args.slice(1).findLast((arg): arg is string => typeof arg === "string") ?? "localhost";
    if (allows(guard, [target])) return Reflect.apply(send, this, args) as void;
    throw refuse(guard, target);
  } as typeof send;

  const stopPrograms = (): void => {
    const guard = rules();
    if (guard && !guard.allowPrograms) throw refuse(guard, "another program");
  };
  /** Checks first, then does what it did before. */
  const checked = (holder: object, name: string): void => {
    const module = holder as Record<string, (...args: unknown[]) => unknown>;
    const original = module[name]!;
    module[name] = function (this: unknown, ...args: unknown[]) {
      stopPrograms();
      return Reflect.apply(original, this, args);
    };
  };
  checked(childProcess.ChildProcess.prototype, "spawn");
  try {
    // The synchronous ones all end here, also when somebody took execSync from the module before the drill.
    checked((process as unknown as { binding(name: string): object }).binding("spawn_sync"), "spawn");
  } catch {
    for (const name of ["spawnSync", "execSync", "execFileSync"]) checked(childProcess, name);
  }
  // A worker thread has its own copy of everything above, so nothing would be stopped in it.
  workerThreads.Worker = new Proxy(workerThreads.Worker, {
    construct(target, args, newTarget) {
      stopPrograms();
      return Reflect.construct(target, args, newTarget) as object;
    },
  });
  syncBuiltinESMExports();
}

/**
 * Runs the agent while the network and new programs are stopped. It guards against a real tool that was left in by
 * accident. It isn't a sandbox: native add-ons, and messages to a program or a worker thread that was there before, get around it.
 */
export async function guarded<T>(guard: GuardOptions, work: () => Promise<T>): Promise<T> {
  install();
  running = guard;
  try {
    return await started.run(guard, work);
  } finally {
    running = undefined;
  }
}
