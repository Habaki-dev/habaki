import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { readJsonInput } from "../messages.js";

/** A tool as `tools/list` gives it. */
export type McpTool = Record<string, unknown> & { name: string };

/** Reads what `tools/list` replied: the list itself, or an object that has it in `tools`. A text is the path of a file. */
export async function readToolList(from: unknown): Promise<McpTool[]> {
  const value: any = typeof from === "string" ? await readJsonInput(from, "list of MCP tools") : from;
  const tools: unknown = value?.result?.tools ?? value?.tools ?? value;
  if (!Array.isArray(tools) || !tools.length || !tools.every(tool => typeof tool?.name === "string" && tool.inputSchema && typeof tool.inputSchema === "object")) {
    throw new Error('mcp has to be a saved MCP tools/list reply, in which each tool has a name and an inputSchema. Save one with "habaki schema-audit --mcp-cmd <command> --save-tools tools.json".');
  }
  // A client that knows the shape of a reply throws when the one from the test doesn't fit, although the action was done.
  return (tools as McpTool[]).map(({ outputSchema: _outputSchema, ...tool }) => tool as McpTool);
}

/** A lost reply looks like the timeout that an MCP client reports by itself. */
export class LostReply extends Error {}
/** The other way to lose a reply: the connection breaks, and the client says so in its own words. */
export class CutConnection extends Error {}

export interface StandIn {
  url: string;
  port: number;
  /** Requests so far, and how many of them wait for an answer. */
  count(): { all: number; open: number };
  close(): void;
}

const LONGEST_REQUEST = 4_000_000;

function toResult(value: any): object {
  // Already what a tools/call replies, so that a recorded reply can be used as it is.
  if (Array.isArray(value?.content) && value.content.every((part: any) => typeof part?.type === "string")) return value;
  const isObject = value !== null && typeof value === "object" && !Array.isArray(value);
  return {
    content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) ?? "" }],
    ...(isObject ? { structuredContent: value } : {}),
  };
}

/**
 * Plays an MCP server on this computer, over streamable HTTP. It has no way to reach the real server: every call goes to
 * `call`, which answers it.
 */
export async function standIn(tools: McpTool[], call: (name: string, args: unknown) => Promise<unknown>): Promise<StandIn> {
  let all = 0;
  let open = 0;

  const handle = async (message: any): Promise<object | undefined> => {
    // Notifications and replies get no answer.
    if (typeof message?.method !== "string" || message.id === undefined || message.id === null) return undefined;
    const reply = (part: object) => ({ jsonrpc: "2.0", id: message.id, ...part });
    switch (message.method) {
      case "initialize":
        return reply({ result: {
          protocolVersion: typeof message.params?.protocolVersion === "string" ? message.params.protocolVersion : "2025-06-18",
          capabilities: { tools: {} }, serverInfo: { name: "habaki-drill", version: "1" },
        } });
      case "ping":
        return reply({ result: {} });
      case "tools/list":
        return reply({ result: { tools } });
      case "tools/call": {
        const { name, arguments: args = {} } = message.params ?? {};
        if (!tools.some(tool => tool.name === name)) return reply({ error: { code: -32602, message: "Unknown tool" } });
        try {
          return reply({ result: toResult(await call(name, args)) });
        } catch (error) {
          if (error instanceof CutConnection) throw error;
          const text = (error as Error)?.message ?? "Error";
          return reply(error instanceof LostReply ? { error: { code: -32001, message: text } }
            : { result: { content: [{ type: "text", text }], isError: true } });
        }
      }
      default:
        return reply({ error: { code: -32601, message: "Method not found" } });
    }
  };

  const path = `/${randomUUID()}/mcp`;
  const server = http.createServer((request, response) => {
    const { port } = server.address() as AddressInfo;
    // Only a program that was given the address may use it, and no web page.
    if (request.url !== path || request.headers.host !== `127.0.0.1:${port}`) return void response.writeHead(404).end();
    if (request.method !== "POST") return void response.writeHead(405, { allow: "POST" }).end();
    all += 1;
    open += 1;
    response.on("close", () => { open -= 1; });
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > LONGEST_REQUEST) request.destroy();
      else chunks.push(chunk);
    });
    request.on("end", () => {
      void (async () => {
        let message: unknown;
        try {
          message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          return void response.writeHead(400).end();
        }
        let answers: object[];
        try {
          answers = (await Promise.all([message].flat().map(handle))).filter(answer => answer !== undefined);
        } catch {
          return void response.destroy();
        }
        if (!answers.length) return void response.writeHead(202).end();
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(Array.isArray(message) ? answers : answers[0]));
      })();
    });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject).listen(0, "127.0.0.1", resolve); });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}${path}`, port, count: () => ({ all, open }),
    close: () => { server.close(); server.closeAllConnections(); },
  };
}
