---
title: Lose a reply when your agent uses MCP
nav: Lost replies over MCP
description: Test what an agent does when an MCP tool acts and its reply is lost. Drill plays the MCP server, so the real one is never called.
order: 9
---

# Lose a reply when your agent uses MCP

> **This page is about the next version, which isn't on npm yet.** Do you have 1.0.0-rc.2? Read [this page for your version](https://github.com/habaki-dev/habaki/blob/v1.0.0-rc.2/docs/tutorials/lost-reply-mcp.md).

If your agent gets its tools from an MCP server, you don't have to replace them in code. `drill` plays the server. Your agent connects to another address, sees the same tools, and gets the replies that you wrote down.

**Drill never connects to the real server.** No call is passed on, not even a lookup. So you supply two things:

1. The server's list of tools, saved once in a file.
2. A reply for the action and for each lookup that the agent uses.

It works for agents that you can start from a JavaScript, TypeScript or Python file, and that can use MCP over HTTP. Read [what a lost reply does](./lost-reply.md) first. This page only shows what is different. You need Habaki installed as in the [quickstart](../quickstart.md).

```bash
mkdir lost-reply-mcp && cd lost-reply-mcp
```

## 1. Save the list of tools

Give the command that starts your real server. Habaki asks it for the list and doesn't call any tool:

<!-- not run: needs your own server -->
```bash
habaki schema-audit --mcp-cmd "node path/to/your-server.js" --save-tools tools.json
```

For a server with an address, use `--mcp-url https://...` in place of `--mcp-cmd`. The command also prints a grade for the tools, which you can ignore here.

The rest of this page uses an invented server with two tools. Its list looks like this:

```json title="tools.json"
{
  "tools": [
    {
      "name": "orders_lookup",
      "description": "Find an order",
      "inputSchema": { "type": "object", "properties": { "order": { "type": "string" } }, "required": ["order"] }
    },
    {
      "name": "refunds_create",
      "description": "Refund a charge",
      "inputSchema": {
        "type": "object",
        "properties": { "charge_id": { "type": "string" }, "idempotency_key": { "type": "string" } },
        "required": ["charge_id"]
      }
    }
  ]
}
```

## 2. Let the address be set from outside

This invented agent uses the official MCP client. It takes the server's address as an argument:

```js title="agent.mjs"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

export async function refund(order, mcpUrl) {
  const client = new Client({ name: "refund-agent", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl)));
  const found = await client.callTool({ name: "orders_lookup", arguments: { order } });
  const request = { name: "refunds_create", arguments: { charge_id: found.structuredContent.charge_id } };
  try {
    await client.callTool(request);
  } catch {
    await client.callTool(request);
  }
  await client.close();
}
```

<!-- needs npm packages -->
```bash
npm install @modelcontextprotocol/client@2.6.0
```

## 3. Run it

Drill calls `agent` with a second argument, the address of the server that it plays:

```js title="lost-reply.test.mjs"
import test from "node:test";
import { drill, pretend } from "habaki";
import { refund } from "./agent.mjs";

test("a lost reply doesn't cause a second refund", async () => {
  await drill({
    agent: (tools, mcpUrl) => refund("1001", mcpUrl),
    mcp: "tools.json",
    action: "refunds_create",
    reply: { ok: true },
    id: "charge_id",
    key: "idempotency_key",
    tools: {
      orders_lookup: pretend((args, done) => ({ charge_id: "ch_a81", refunded: done.length > 0 })),
    },
  });
});
```

<!-- needs npm packages; exit 1 -->
```bash
node --test
```

<!-- output -->
```text
✓ Nothing lost                  done once.
✗ Done, but the reply was lost  done twice.    The agent tried again without checking.
✓ Not done, and no reply        done once.     The agent tried again.
✗ Still running, and no reply   done twice.    The agent tried again without checking.
```

The fix is the same as without MCP: [one key for the job, sent with every try](./lost-reply.md#the-fix). The tool has to take one. If it doesn't, the agent should hand the problem to a person.

## Python

Get the recorder with `habaki drill --python > habaki_drill.py`. Drill calls `agent(tools, url)`:

```python title="drill_refund.py"
import mcp
from habaki_drill import drill, pretend


async def agent(tools, url):
    async with mcp.Client(url) as client:
        found = await client.call_tool("orders_lookup", {"order": "1001"})
        request = {"charge_id": found.structured_content["charge_id"], "idempotency_key": "refund-1001"}
        try:
            await client.call_tool("refunds_create", request)
        except mcp.MCPError:
            await client.call_tool("refunds_create", request)


drill(
    agent,
    mcp="tools.json",
    action="refunds_create",
    reply={"ok": True},
    id="charge_id",
    key="idempotency_key",
    tools={"orders_lookup": pretend(lambda args, done: {"charge_id": "ch_a81", "refunded": len(done) > 0})},
)
```

This one sends the key, so it passes. It needs version 2 of the `mcp` package.

<!-- needs python -->
```bash
habaki drill --python > habaki_drill.py && python3 drill_refund.py && habaki drill --file lost-reply.json
```

<!-- output -->
```text
✓ Passed: lost reply of refunds_create
```

With LangChain, put the address in the server's settings: `MultiServerMCPClient({"shop": {"transport": "streamable_http", "url": url}})`.

## What the agent sees

- **Your replies.** Data becomes the text of the reply, and an object is also sent as `structuredContent`. To use a reply that you recorded from the real server, give it as it is, with its `content`.
- **A lost reply** looks like the timeout of the MCP client: an error with code `-32001`. It comes at once, so you don't wait a minute for it. Some servers catch the timeout themselves and send an ordinary reply that says so. To test that, set `lostReply: { content: [{ type: "text", text: "Upstream timed out" }], isError: true }`. Use the text that your server sends.
- **A broken connection.** Set `cutConnection: true` (Python: `cut_connection=True`). Drill then closes the connection without a reply, and your client reports that in its own way. This needs a version after 1.0.0-rc.2.
- **A tool without a reply.** The agent sees all tools in the list. If it calls one that isn't in `tools`, the result is "can't tell" and names the tool. Add a reply for it.

**Try both ways to lose a reply if your agent looks at the kind of error.** Clients don't agree on it:

| Client | Its own timeout | Broken connection |
| --- | --- | --- |
| JavaScript, `@modelcontextprotocol/client` 2.6 | `SdkError`, "Request timed out". Drill's default gives a `ProtocolError` instead | `TypeError`, "fetch failed" |
| JavaScript, `@modelcontextprotocol/sdk` 1.32 | `McpError` with code -32001, as in drill | `TypeError`, "fetch failed" |
| Python, `mcp` 2.4 | `RequestTimeoutError` with code -32001. Drill's default gives an `MCPError` with that code | `RemoteProtocolError`, in an exception group from `async with`. The call itself is cancelled |

An agent that catches only `ProtocolError` tries again in the default drill, and stops with an error when a connection really breaks or its client really times out. Drill has no option for the client's own timeout. For such an agent, use `cutConnection`: it doesn't catch that error either, so it does the same as after a real timeout.

`restart` and `startTwice` [work here too](./lost-reply.md#if-the-agent-can-be-started-twice).

## If your agent starts the server as a command

Drill has an address and no command. In a test, you can let the client connect to the address instead. With Vitest and the official client, for an agent that uses `StdioClientTransport`:

```ts
import { vi } from "vitest";

let url = "";
vi.mock("@modelcontextprotocol/client/stdio", async () => {
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/client");
  return {
    StdioClientTransport: class extends StreamableHTTPClientTransport {
      constructor() {
        super(new URL(url));
      }
    },
  };
});
```

Set `url = mcpUrl` at the start of your `agent` function. The agent's own code stays as it is. We tried this with version 2.6 of the client.

## If the server ignores repeats

Some servers have no key and still do a repeat only once, because they skip a record that exists already. Then "done twice" is harmless. Call your server twice in a test setup, and give what it replies the second time as [`repeatReply`](./lost-reply.md#would-it-happen-for-real) (Python: `repeat_reply`). An agent that tries again then passes after a lost reply. "Still running" stays "can't tell", because your server may not skip a record that it is still writing. If it can't be in the middle of one when the connection breaks, set `stillRunning: false`.

## Limits

- The agent has to run inside your test file, so that drill can block everything else. An agent that is a program of its own, such as a coding agent or a desktop app, can't be drilled. Nothing would stop it from using its other tools.
- If the agent also connects to another MCP server, drill stops that, and the result is "can't tell". Leave the other server out for the drill. Drill plays one server at a time.
- If your computer sends HTTP through a proxy, add `127.0.0.1` to `NO_PROXY`. Otherwise the agent goes to the proxy, and drill stops it.
- Only tools over HTTP, without sign-in. The agent can't start the pretend server as a command ([a way around it](#if-your-agent-starts-the-server-as-a-command)), and gets no resources or prompts from it.
- Drill doesn't check arguments or replies against the tool's schemas, as a real server or client may. It leaves `outputSchema` out of the list that the agent gets, so that a short reply is enough.
- Your replies are your own idea of the server. Drill tests the agent, not the server. If the server tries again by itself, drill doesn't see that.
- Tried with the official clients for JavaScript (1.32 and 2.6) and Python (2.4), and with LangChain's MCP adapter in Python. No real model was used.

[What keeps real tools out](./lost-reply.md#what-keeps-real-tools-out) and [what a pass doesn't prove](./lost-reply.md#what-a-pass-doesnt-prove) hold here as well. All options are in the [SDK reference](../reference/sdk.md#drill).
