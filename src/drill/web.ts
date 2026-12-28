import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { LostReply } from "./mcp.js";

export interface DrillWeb {
  /**
   * The method and path of each tool, such as `{ create_booking: "POST /bookings", find_booking: "GET /bookings/:id" }`.
   * The path is what comes after the address that drill gives to `agent`.
   */
  routes: Record<string, string>;
  /**
   * For n8n: the path of the copy that you test, downloaded from its version history. Drill starts nothing while a step in it may
   * act for real, and names each one.
   */
  workflow?: string;
  /** Steps of `workflow` that may run for real, by name, such as a chat model. Drill can't stop them. */
  allowSteps?: string[];
  /** For another program than n8n: you have checked that it is a test copy, in which nothing acts for real. */
  testCopy?: boolean;
  /**
   * A fixed port, for an agent whose address is typed in by hand. The address is then `http://127.0.0.1:<port>` in every
   * run. Without it, drill picks a free port and a path that nobody can guess, new for each start of the agent.
   */
  port?: number;
  /** Where to listen. Default: `127.0.0.1`, which only this computer can reach. Another address opens it to others. */
  host?: string;
  /**
   * How long no request may come before a run counts as over. The default, 6000, is longer than the 5 seconds that n8n
   * can wait between two tries. Lower it if your agent returns only when all its work is done.
   */
  quietMs?: number;
}

interface Route { tool: string; method: string; parts: string[] }
/** One start of the agent, as the web server sees it. */
interface Visitor {
  call(tool: string, args: Record<string, unknown>): Promise<unknown>;
  unknown(request: string): void;
  all: number;
  open: number;
}

export interface WebService {
  tools: string[];
  quietMs: number;
  /** Drill's own port, for the guard. False when the service has ended. */
  ports: Map<number, boolean>;
  /** Gives a start of the agent its address. */
  visit(on: Pick<Visitor, "call" | "unknown">): { url: string; count(): { all: number; open: number } };
  close(): void;
}

const LONGEST_REQUEST = 4_000_000;

function readRoutes(routes: unknown): Route[] {
  if (!routes || typeof routes !== "object" || !Object.keys(routes).length) {
    throw new Error('web.routes has to name the method and path of each tool, such as { create_booking: "POST /bookings" }.');
  }
  const out: Route[] = [];
  for (const [tool, text] of Object.entries(routes)) {
    const match = typeof text === "string" ? /^([A-Z]+) (\/[^\s?#]*)$/.exec(text) : null;
    if (!match) throw new Error(`web.routes.${tool} has to be a method and a path without a query, such as "GET /bookings/:id".`);
    const route = { tool, method: match[1]!, parts: match[2]!.split("/").slice(1) };
    // Two routes that differ only in the names of their parts would take each other's requests.
    const shape = ({ method, parts }: Route) => `${method} ${parts.map(part => part.startsWith(":") ? ":" : part).join("/")}`;
    const same = out.find(other => shape(other) === shape(route));
    if (same) throw new Error(`web.routes gives ${same.tool} and ${tool} the same address. Drill couldn't tell them apart.`);
    out.push(route);
  }
  // A fixed path wins over a part that can be anything.
  const open = (route: Route) => route.parts.map(part => part.startsWith(":") ? 1 : 0).join("");
  return out.sort((a, b) => open(a) < open(b) ? -1 : 1);
}

export function checkWeb(web: DrillWeb): void {
  if (!web || typeof web !== "object") throw new Error('web has to be an object, such as { routes: { create_booking: "POST /bookings" } }.');
  readRoutes(web.routes);
  const { port, host, quietMs, workflow, allowSteps, testCopy } = web;
  if (workflow !== undefined && (typeof workflow !== "string" || !workflow)) throw new Error("web.workflow has to be the path of an exported n8n workflow.");
  if (testCopy !== undefined && typeof testCopy !== "boolean") throw new Error("web.testCopy has to be true or false.");
  if (allowSteps !== undefined && !(Array.isArray(allowSteps) && allowSteps.every(name => typeof name === "string"))) throw new Error("web.allowSteps has to be a list of names.");
  if (allowSteps?.length && workflow === undefined) throw new Error("web.allowSteps needs web.workflow, the exported workflow that has these steps.");
  if (port !== undefined && !(Number.isInteger(port) && port > 0 && port < 65_536)) throw new Error("web.port has to be a whole number from 1 to 65535.");
  if (host !== undefined && (typeof host !== "string" || !host)) throw new Error("web.host has to be an address of this computer, such as 127.0.0.1.");
  if (quietMs !== undefined && !(quietMs >= 0 && quietMs <= 600_000)) throw new Error("web.quietMs has to be a number of milliseconds from 0 to 600000.");
}

function decoded(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

function fields(params: URLSearchParams): Record<string, unknown> {
  return Object.fromEntries([...new Set(params.keys())].map(name => {
    const values = params.getAll(name);
    return [name, values.length > 1 ? values : values[0]];
  }));
}

/** The fields of a body. Undefined if it can't be read. */
function readBody(text: string, type: string): Record<string, unknown> | undefined {
  if (!text) return {};
  if (type.includes("application/x-www-form-urlencoded")) return fields(new URLSearchParams(text));
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : { body: value };
  } catch {
    return undefined;
  }
}

/** A path for the result. A part that may be an ID or a name is left out: all but the first word and what the routes name. */
const masked = (method: string, path: string, routes: Route[]): string => {
  const known = new Set(routes.flatMap(({ parts }) => parts.filter(part => !part.startsWith(":"))));
  const parts = path.split("/").slice(1).map((part, i) => known.has(part) || (i === 0 && /^[a-z][a-z_-]{0,30}$/i.test(part)) ? part : part && "#");
  return `${method} /${parts.join("/")}`.slice(0, 200);
};

const plain = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** Plays a web service. It has no way to reach the real one: every request goes to the visitor, which answers it. */
export async function webService(web: DrillWeb, key: string | null): Promise<WebService> {
  const routes = readRoutes(web.routes);
  const visitors = new Map<string, Visitor>();
  const fixed = web.port !== undefined;

  /** What the agent sent: the body, the query and the parts of the path, and any header that marks a repeat. */
  const argsOf = (route: Route, path: string[], query: URLSearchParams, body: Record<string, unknown>, headers: http.IncomingHttpHeaders) => {
    const args: Record<string, unknown> = { ...fields(query), ...body };
    route.parts.forEach((part, i) => { if (part.startsWith(":")) args[part.slice(1)] = path[i]; });
    for (const [name, value] of Object.entries(headers)) {
      const wanted = key?.toLowerCase() === name ? key : /idempoten/.test(name) ? name : undefined;
      if (wanted !== undefined && !Object.hasOwn(args, wanted)) args[wanted] = value;
    }
    return args;
  };

  const server = http.createServer((request, response) => {
    // A new connection each time. Some clients quietly send a request again when an old connection breaks.
    response.setHeader("connection", "close");
    const target = new URL(`http://drill${request.url?.startsWith("/") ? request.url : "/"}`);
    const token = fixed ? "" : target.pathname.split("/")[1]!;
    const visitor = visitors.get(token);
    // Only a program that was given the address may use it, and no web page.
    if (!visitor || request.headers.origin !== undefined) return void response.writeHead(404).end();
    const pathname = target.pathname.slice(fixed ? 0 : token.length + 1) || "/";
    visitor.all += 1;
    visitor.open += 1;
    response.on("close", () => { visitor.open -= 1; });
    const reply = (status: number, value: unknown) => {
      response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value) ?? "null");
    };
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > LONGEST_REQUEST) request.destroy();
      else chunks.push(chunk);
    });
    request.on("end", () => {
      void (async () => {
        const path = pathname.split("/").slice(1).map(decoded);
        const route = routes.find(({ method, parts }) => method === request.method && parts.length === path.length
          && parts.every((part, i) => part.startsWith(":") ? path[i] !== "" : part === path[i]));
        const body = readBody(Buffer.concat(chunks).toString("utf8"), request.headers["content-type"] ?? "");
        if (!route || !body) {
          visitor.unknown(masked(request.method!, pathname, routes));
          return reply(route ? 400 : 404, { error: route ? "This body is no JSON and no form." : "This address isn't in the drill." });
        }
        try {
          reply(200, await visitor.call(route.tool, argsOf(route, path, target.searchParams, body, request.headers)));
        } catch (error) {
          if (error instanceof LostReply) return void request.socket.destroy();
          const { status, message } = plain(error) || error instanceof Error ? error as { status?: unknown; message?: unknown } : {};
          reply(Number.isInteger(status) && (status as number) >= 400 && (status as number) < 600 ? status as number : 500, { error: typeof message === "string" ? message : "Error" });
        }
      })();
    });
  });

  const host = web.host ?? "127.0.0.1";
  await new Promise<void>((resolve, reject) => { server.once("error", reject).listen(web.port ?? 0, host, resolve); }).catch((error: NodeJS.ErrnoException) => {
    throw new Error(error.code === "EADDRINUSE" ? `Port ${web.port} is in use by another program. Choose another web.port, or leave it out.`
      : `Drill can't listen at web.host (${error.code ?? "unknown error"}). Use an address of this computer, such as 127.0.0.1.`, { cause: error });
  });
  const { port } = server.address() as AddressInfo;
  const ports = new Map([[port, true]]);
  const name = ["0.0.0.0", "::", "localhost"].includes(host) ? "127.0.0.1" : host.includes(":") ? `[${host}]` : host;
  return {
    tools: routes.map(route => route.tool), quietMs: web.quietMs ?? 6000, ports,
    visit: on => {
      const visitor: Visitor = { ...on, all: 0, open: 0 };
      const token = fixed ? "" : randomUUID();
      visitors.set(token, visitor);
      return { url: `http://${name}:${port}${token && `/${token}`}`, count: () => ({ all: visitor.all, open: visitor.open }) };
    },
    close: () => {
      ports.set(port, false);
      server.close();
      server.closeAllConnections();
    },
  };
}
