import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { HABAKI_VERSION } from "../version.js";

/** A tool list or a reply is far smaller. A server that never ends its message is stopped here. */
const MAX_MESSAGE_BYTES = 32 * 2 ** 20;

export interface ToolRuntime {
  callTool(toolKey: string, args: Record<string, unknown>): Promise<unknown>;
}

export interface McpListedTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
    [key: string]: unknown;
  };
}

export interface McpClientConnection {
  readonly serverName: string;
  initialize(): Promise<void>;
  listTools(): Promise<McpListedTool[]>;
  callTool(toolName: string, args: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
}

export interface McpStdioClientOptions {
  serverName: string;
  command: string;
  args?: string[];
  /** Added to the current environment. Set a variable to undefined to leave it out. */
  env?: Record<string, string | undefined>;
  cwd?: string;
  timeoutMs?: number;
  protocolVersion?: string;
}

export interface McpHttpClientOptions {
  serverName: string;
  url: string;
  headers?: Record<string, string>;
  allowInsecureHttp?: boolean;
  timeoutMs?: number;
  protocolVersion?: string;
  fetchImpl?: typeof fetch;
}

export interface MultiServerMcpRuntimeOptions {
  servers: Record<string, McpClientConnection>;
  localHandlers?: Record<string, (args: Record<string, unknown>) => Promise<unknown>>;
  toolRouteMap?: Record<string, { server: string; remoteToolName: string }>;
  /** Automatically call initialize() on first tool call if not already connected (default true). */
  autoInitialize?: boolean;
}

export interface MultiServerMcpRuntime extends ToolRuntime {
  initializeAll(): Promise<void>;
  listDiscoveredTools(): Promise<Record<string, McpListedTool[]>>;
  close(): Promise<void>;
}

interface JsonRpcEnvelope {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
const DEFAULT_TIMEOUT_MS = 30_000;

/** An incomplete catalog cannot be graded or used for reliable tool discovery. */
async function listAllTools(
  request: (method: string, params?: Record<string, unknown>) => Promise<unknown>,
): Promise<McpListedTool[]> {
  const tools: McpListedTool[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 1000; page++) {
    const result = await request("tools/list", cursor === undefined ? undefined : { cursor });
    const data = result as { tools?: unknown; nextCursor?: unknown } | undefined;
    if (!Array.isArray(data?.tools) || data.tools.some(t => typeof t?.name !== "string" || !t.name.trim())) {
      throw new Error("Invalid MCP tools/list page. Refusing to use a partial catalog.");
    }
    for (const tool of data.tools) tools.push(tool);
    if (data.nextCursor == null) return tools;
    if (typeof data.nextCursor !== "string" || seen.has(data.nextCursor)) {
      throw new Error("Invalid or repeated MCP tools/list cursor. Refusing to use a partial catalog.");
    }
    cursor = data.nextCursor;
    seen.add(cursor);
  }
  throw new Error("MCP tools/list exceeded 1000 pages. Refusing to use a partial catalog.");
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "::1" || lower === "[::1]";
}

export function validateMcpHttpUrl(rawUrl: string, allowInsecureHttp = false): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid MCP server URL. Provide a complete URL with a scheme and host.`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Unsupported MCP URL scheme "${parsed.protocol}". Expected https: (or http: for loopback).`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("MCP server URL must not contain a username or password (URL userinfo).");
  }
  if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname) && !allowInsecureHttp) {
    throw new Error(
      `Refusing insecure http:// MCP server URL for non-loopback host "${parsed.hostname}". Pass allowInsecureHttp: true to override.`,
    );
  }
  return parsed.toString();
}

/**
 * Unwraps an MCP `tools/call` CallToolResult envelope into plain structured JS data.
 * Throws cleanly when the server reports `isError: true`.
 */
export function unwrapMcpCallResult(raw: unknown, serverName: string, toolName: string): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return raw;
  }
  const obj = raw as Record<string, unknown>;
  const content = Array.isArray(obj["content"]) ? obj["content"] : null;
  const textParts = content
    ? content
        .filter((b) => b && typeof b === "object" && (b as Record<string, unknown>)["type"] === "text")
        .map((b) => String((b as Record<string, unknown>)["text"] ?? ""))
    : [];
  const joinedText = textParts.join("\n").trim();

  if (obj["isError"] === true) {
    throw new Error(
      `MCP tool "${toolName}" on server "${serverName}" returned isError=true: ${joinedText || "unknown error"}`,
    );
  }

  if ("structuredContent" in obj && obj["structuredContent"] !== undefined) {
    return obj["structuredContent"];
  }

  if (textParts.length > 0) {
    if (joinedText.startsWith("{") || joinedText.startsWith("[")) {
      try {
        return JSON.parse(joinedText);
      } catch {
        return joinedText;
      }
    }
    return joinedText;
  }

  return raw;
}

/**
 * Creates a zero-dependency MCP JSON-RPC 2.0 client over stdio (`shell: false`).
 * Supports both newline-delimited JSON-RPC and Content-Length framing.
 */
export function createMcpStdioClient(options: McpStdioClientOptions): McpClientConnection {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const protocolVersion = options.protocolVersion ?? DEFAULT_PROTOCOL_VERSION;
  let child: ChildProcessWithoutNullStreams | null = null;
  let initialized = false;
  let closed = false;
  let nextId = 1;
  let buffer = Buffer.alloc(0);
  let stderrTail = "";

  const pending = new Map<
    number,
    {
      resolve: (val: unknown) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  const rejectAllPending = (err: Error) => {
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      pending.delete(id);
    }
  };

  const handleMessage = (rawLine: string) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let parsed: JsonRpcEnvelope;
    try {
      parsed = JSON.parse(trimmed) as JsonRpcEnvelope;
    } catch {
      return;
    }
    if (typeof parsed.id !== "number") return;
    const entry = pending.get(parsed.id);
    if (!entry) return;
    clearTimeout(entry.timer);
    pending.delete(parsed.id);
    if (parsed.error) {
      entry.reject(
        new Error(
          `MCP RPC error (${parsed.error.code ?? -1}) from "${options.serverName}": ${parsed.error.message ?? "unknown"}`,
        ),
      );
    } else {
      entry.resolve(parsed.result);
    }
  };

  const drainBuffer = () => {
    while (buffer.length > 0) {
      const preview = buffer.subarray(0, Math.min(buffer.length, 64)).toString("utf8");
      if (/^Content-Length:\s*\d+/i.test(preview)) {
        const headerEnd = buffer.indexOf("\r\n\r\n");
        if (headerEnd === -1) return;
        const headerText = buffer.subarray(0, headerEnd).toString("utf8");
        const m = /Content-Length:\s*(\d+)/i.exec(headerText);
        if (!m) {
          buffer = buffer.subarray(headerEnd + 4);
          continue;
        }
        const bodyLen = Number(m[1]);
        const totalLen = headerEnd + 4 + bodyLen;
        if (buffer.length < totalLen) return;
        const body = buffer.subarray(headerEnd + 4, totalLen).toString("utf8");
        buffer = buffer.subarray(totalLen);
        handleMessage(body);
        continue;
      }

      const nl = buffer.indexOf(0x0a);
      if (nl === -1) return;
      const line = buffer.subarray(0, nl).toString("utf8");
      buffer = buffer.subarray(nl + 1);
      handleMessage(line);
    }
  };

  const ensureSpawned = (): ChildProcessWithoutNullStreams => {
    if (closed) {
      throw new Error(`MCP stdio client "${options.serverName}" is already closed.`);
    }
    if (child) return child;
    const mergedEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) mergedEnv[k] = v;
    }
    for (const [k, v] of Object.entries(options.env ?? {})) {
      if (v !== undefined) mergedEnv[k] = v;
      else delete mergedEnv[k];
    }

    const spawned = spawn(options.command, options.args ?? [], {
      cwd: options.cwd,
      env: mergedEnv,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });

    spawned.stdout.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      buffer = Buffer.concat([buffer, buf]);
      drainBuffer();
      if (buffer.length > MAX_MESSAGE_BYTES) {
        buffer = Buffer.alloc(0);
        rejectAllPending(new Error(`MCP stdio server "${options.serverName}" sent a message over ${MAX_MESSAGE_BYTES / 2 ** 20} MB. Stopped reading.`));
        spawned.kill();
      }
    });
    spawned.stderr.on("data", (chunk: Buffer | string) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-1024);
    });
    spawned.on("error", (err) => {
      child = null;
      initialized = false;
      rejectAllPending(new Error(`MCP stdio server "${options.serverName}" failed: ${err.message}`));
    });
    spawned.on("close", (code) => {
      child = null;
      initialized = false;
      rejectAllPending(
        new Error(
          `MCP stdio server "${options.serverName}" exited unexpectedly (code ${code ?? "null"})${stderrTail ? `: ${stderrTail.trim()}` : ""}`,
        ),
      );
    });

    child = spawned;
    return spawned;
  };

  const sendRequest = (method: string, params?: Record<string, unknown>): Promise<unknown> => {
    const proc = ensureSpawned();
    const id = nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP request "${method}" on "${options.serverName}" timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      const payload = JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      });
      proc.stdin.write(`${payload}\n`);
    });
  };

  const sendNotification = (method: string, params?: Record<string, unknown>) => {
    const proc = ensureSpawned();
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    });
    proc.stdin.write(`${payload}\n`);
  };

  return {
    serverName: options.serverName,
    async initialize(): Promise<void> {
      if (initialized) return;
      await sendRequest("initialize", {
        protocolVersion,
        capabilities: {},
        clientInfo: { name: "habaki-runtime", version: HABAKI_VERSION },
      });
      sendNotification("notifications/initialized");
      initialized = true;
    },
    async listTools(): Promise<McpListedTool[]> {
      if (!initialized) await this.initialize();
      return listAllTools(sendRequest);
    },
    async callTool(toolName: string, args: Record<string, unknown>): Promise<unknown> {
      if (!initialized) await this.initialize();
      const raw = await sendRequest("tools/call", { name: toolName, arguments: args });
      return unwrapMcpCallResult(raw, options.serverName, toolName);
    },
    async close(): Promise<void> {
      closed = true;
      initialized = false;
      rejectAllPending(new Error(`MCP stdio client "${options.serverName}" closed.`));
      if (!child) return;
      const proc = child;
      child = null;
      await new Promise<void>((resolve) => {
        const killTimer = setTimeout(() => {
          proc.kill("SIGKILL");
          resolve();
        }, 1_500);
        proc.once("close", () => {
          clearTimeout(killTimer);
          resolve();
        });
        try {
          proc.stdin.end();
        } catch {
          // ignore
        }
        proc.kill("SIGTERM");
      });
    },
  };
}

function parseSseJsonRpc(bodyText: string, expectedId: number): JsonRpcEnvelope | null {
  const lines = bodyText.split(/\r?\n/);
  const dataLines: string[] = [];
  let matched: JsonRpcEnvelope | null = null;
  const flushEvent = () => {
    if (dataLines.length === 0) return;
    const joined = dataLines.join("\n").trim();
    dataLines.length = 0;
    if (!joined) return;
    try {
      const parsed = JSON.parse(joined) as JsonRpcEnvelope;
      if (parsed.id === expectedId) matched = parsed;
      else if (matched === null && ("result" in parsed || "error" in parsed)) matched = parsed;
    } catch {
      // skip non-JSON SSE keepalives
    }
  };
  for (const line of lines) {
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    } else if (line.trim() === "") {
      flushEvent();
    }
  }
  flushEvent();
  return matched;
}

/** fetch reports every network problem as "fetch failed" and keeps the reason in its cause. */
function describeConnectionError(error: unknown, host: string, timeoutMs: number): Error {
  if (!(error instanceof Error)) return new Error(`Could not connect to ${host}.`);
  if (error.name === "TimeoutError") return new Error(`${host} didn't answer within ${timeoutMs / 1000} seconds.`, { cause: error });
  const cause = error.cause as { code?: unknown; message?: unknown } | undefined;
  if (!(error instanceof TypeError) || !cause) return error;
  const code = typeof cause.code === "string" ? cause.code : "";
  const reason = code === "ECONNREFUSED" ? "The connection was refused. Check the port and that the server is running."
    : code === "ENOTFOUND" || code === "EAI_AGAIN" ? "The host name wasn't found. Check the URL."
      : /redirect/.test(String(cause.message)) ? "It redirects to another address, which habaki doesn't follow. Use the final URL."
        : code ? `The network reported ${code}.` : "Check the URL and that the server is running.";
  return new Error(`Could not connect to ${host}. ${reason}`, { cause: error });
}

/**
 * Creates a zero-dependency Streamable HTTP MCP JSON-RPC 2.0 client (HTTPS enforced for non-loopback hosts).
 */
export function createMcpHttpClient(options: McpHttpClientOptions): McpClientConnection {
  const endpointUrl = validateMcpHttpUrl(options.url, options.allowInsecureHttp === true);
  // The rest of the URL can hold a token, so errors name the host only.
  const host = new URL(endpointUrl).host;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const protocolVersion = options.protocolVersion ?? DEFAULT_PROTOCOL_VERSION;
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  let sessionId: string | null = null;
  let initialized = false;
  let nextId = 1;

  const postRpc = async (
    method: string,
    params?: Record<string, unknown>,
    isNotification = false,
  ): Promise<unknown> => {
    const id = isNotification ? undefined : nextId++;
    const body = JSON.stringify({
      jsonrpc: "2.0",
      ...(id !== undefined ? { id } : {}),
      method,
      ...(params !== undefined ? { params } : {}),
    });

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(options.headers ?? {}),
    };
    if (sessionId) {
      headers["Mcp-Session-Id"] = sessionId;
    }

    const res = await fetchFn(endpointUrl, {
      method: "POST",
      redirect: "error",
      headers,
      body,
      signal: AbortSignal.timeout(timeoutMs),
    }).catch(error => { throw describeConnectionError(error, host, timeoutMs); });

    const respSession = res.headers.get("mcp-session-id");
    if (respSession) sessionId = respSession;

    if (!res.ok) {
      throw new Error(`MCP HTTP "${method}" on "${options.serverName}" failed with HTTP ${res.status}.`);
    }
    if (isNotification || res.status === 202 || res.status === 204) {
      return undefined;
    }

    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    let envelope: JsonRpcEnvelope | null;
    if (contentType.includes("text/event-stream")) {
      const text = await res.text();
      envelope = parseSseJsonRpc(text, id!);
    } else {
      envelope = (await res.json().catch(() => {
        throw new Error(`${host} didn't answer with JSON. Check that the URL is the server's MCP endpoint.`);
      })) as JsonRpcEnvelope;
    }

    if (!envelope) {
      throw new Error(`MCP HTTP "${method}" on "${options.serverName}" returned an empty response.`);
    }
    if (envelope.error) {
      throw new Error(
        `MCP RPC error (${envelope.error.code ?? -1}) from "${options.serverName}": ${envelope.error.message ?? "unknown"}`,
      );
    }
    return envelope.result;
  };

  return {
    serverName: options.serverName,
    async initialize(): Promise<void> {
      if (initialized) return;
      await postRpc("initialize", {
        protocolVersion,
        capabilities: {},
        clientInfo: { name: "habaki-runtime", version: HABAKI_VERSION },
      });
      await postRpc("notifications/initialized", undefined, true);
      initialized = true;
    },
    async listTools(): Promise<McpListedTool[]> {
      if (!initialized) await this.initialize();
      return listAllTools(postRpc);
    },
    async callTool(toolName: string, args: Record<string, unknown>): Promise<unknown> {
      if (!initialized) await this.initialize();
      const raw = await postRpc("tools/call", { name: toolName, arguments: args });
      return unwrapMcpCallResult(raw, options.serverName, toolName);
    },
    async close(): Promise<void> {
      initialized = false;
      sessionId = null;
    },
  };
}

/**
 * Multi-server MCP `ToolRuntime` router compatible with compiled `workflow.ts` and `mcp-tool.ts`.
 * Routes `mcp__<server>__<tool>`, `<server>_<tool>`, explicit `toolRouteMap`, `localHandlers`,
 * or unique `tools/list` discoveries automatically.
 */
export function createMultiServerMcpRuntime(
  options: MultiServerMcpRuntimeOptions,
): MultiServerMcpRuntime {
  const autoInitialize = options.autoInitialize !== false;
  const discoveredByServer = new Map<string, Set<string>>();
  let discoveredOnce = false;

  const ensureDiscovered = async () => {
    if (discoveredOnce) return;
    discoveredOnce = true;
    for (const [serverName, conn] of Object.entries(options.servers)) {
      if (autoInitialize) await conn.initialize();
      const tools = await conn.listTools();
      discoveredByServer.set(serverName, new Set(tools.map((t) => t.name)));
    }
  };

  const resolveRoute = async (
    toolKey: string,
  ): Promise<{ conn: McpClientConnection; remoteToolName: string }> => {
    const explicit = options.toolRouteMap?.[toolKey];
    if (explicit) {
      const conn = options.servers[explicit.server];
      if (!conn) {
        throw new Error(`Tool "${toolKey}" mapped to unknown MCP server "${explicit.server}".`);
      }
      return { conn, remoteToolName: explicit.remoteToolName };
    }

    // 1. Canonical `mcp__<server>__<tool>`
    if (toolKey.startsWith("mcp__")) {
      const rest = toolKey.slice(5);
      const sep = rest.indexOf("__");
      if (sep > 0) {
        const srv = rest.slice(0, sep);
        const fn = rest.slice(sep + 2);
        const direct = options.servers[srv] ?? options.servers[srv.toLowerCase()];
        if (direct) {
          return { conn: direct, remoteToolName: fn };
        }
      }
    }

    // 2. `<server>_<tool>` or `<server>-<tool>` prefix match against configured servers
    const serverNames = Object.keys(options.servers).sort((a, b) => b.length - a.length);
    for (const srv of serverNames) {
      if (toolKey.startsWith(`${srv}_`) || toolKey.startsWith(`${srv}-`)) {
        const conn = options.servers[srv]!;
        await ensureDiscovered();
        const advertised = discoveredByServer.get(srv);
        const stripped = toolKey.slice(srv.length + 1);
        if (advertised?.has(toolKey)) {
          return { conn, remoteToolName: toolKey };
        }
        return { conn, remoteToolName: stripped };
      }
    }

    // 3. Unique match across discovered `tools/list` names
    await ensureDiscovered();
    const matches: Array<{ conn: McpClientConnection; remoteToolName: string }> = [];
    for (const [srv, toolSet] of discoveredByServer.entries()) {
      if (toolSet.has(toolKey)) {
        matches.push({ conn: options.servers[srv]!, remoteToolName: toolKey });
      }
    }
    if (matches.length === 1) {
      return matches[0]!;
    }
    if (matches.length > 1) {
      throw new Error(
        `Ambiguous tool key "${toolKey}" matched multiple MCP servers (${matches.map((m) => m.conn.serverName).join(", ")}). Provide an explicit toolRouteMap entry.`,
      );
    }

    throw new Error(
      `No MCP server or local handler configured for tool "${toolKey}". Configured servers: ${serverNames.join(", ") || "(none)"}.`,
    );
  };

  return {
    async initializeAll(): Promise<void> {
      for (const conn of Object.values(options.servers)) {
        await conn.initialize();
      }
    },
    async listDiscoveredTools(): Promise<Record<string, McpListedTool[]>> {
      const out: Record<string, McpListedTool[]> = {};
      for (const [name, conn] of Object.entries(options.servers)) {
        if (autoInitialize) await conn.initialize();
        const tools = await conn.listTools();
        discoveredByServer.set(name, new Set(tools.map((t) => t.name)));
        out[name] = tools;
      }
      discoveredOnce = true;
      return out;
    },
    async callTool(toolKey: string, args: Record<string, unknown>): Promise<unknown> {
      const local = options.localHandlers?.[toolKey];
      if (local) {
        return local(args);
      }
      const { conn, remoteToolName } = await resolveRoute(toolKey);
      if (autoInitialize) {
        await conn.initialize();
      }
      return conn.callTool(remoteToolName, args);
    },
    async close(): Promise<void> {
      await Promise.all(Object.values(options.servers).map((c) => c.close()));
    },
  };
}
