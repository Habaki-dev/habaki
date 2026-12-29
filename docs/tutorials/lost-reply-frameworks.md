---
title: Give drill's tools to your framework
nav: Lost replies with a framework
description: How to put drill's pretend tools into agents made with the OpenAI Agents SDK, LangChain, Google ADK, a workflow engine or a queue, without losing what the framework does.
order: 8
---

# Give drill's tools to your framework

> **This page is about the next version, which isn't on npm yet.** With 1.0.0-rc.2 the tools go in the same way, but drill doesn't know `key` as a function, `repeatReply` or `saysUnsure`, and it says "failed" when the agent stops and asks nobody.

Your agent imports its tools, and a framework wraps them. This page shows how to swap them for the ones from [`drill`](./lost-reply.md). We tried each way below with an agent and a scripted model. That shows what the code around the model does. A real model may do something else after a timeout.

## Replace the call to your service, not the tool

Frameworks do things around a tool. Some catch its errors and tell the model to try again. Some run it again without asking the model. If you replace the whole tool, that may be gone, and drill tests something that you don't run.

So go as far down as you can. If your tool calls a function such as `payments.create_refund`, replace that function:

```python
from unittest.mock import patch

from agents import Runner

import payments
from shop import refund_agent
from habaki_drill import drill


async def run(tools):
    async def create_refund(charge_id):
        return await tools["refunds_create"](charge_id=charge_id)

    with patch.object(payments, "create_refund", create_refund):
        result = await Runner.run(refund_agent, "Refund order 1001")
    print(result.final_output)


drill(run, action="refunds_create", reply={"ok": True}, id="charge_id")
```

This works with any framework, if the tool finds the function through its module, as in `payments.create_refund(...)`. After `from payments import create_refund`, patch the name in the file that uses it.

**Call drill's tools with argument names.** That is why there is a small function between them. Drill can't know what the first unnamed argument is. Python refuses such a call, and TypeScript needs one object.

**Print the answer.** Some agents turn every error into a polite sentence. The run then ends well although nothing worked. Look at the answer of the first run, in which nothing is lost, before you trust the rest.

If the work is done inside the tool itself, replace the tool as below.

## OpenAI Agents SDK for Python

`patch.object(shop, "refunds_create", ...)` doesn't work here, because the agent holds a tool object and not your function. Build the tool again and put it in the agent's list:

```python
from unittest.mock import patch

from agents import Runner, function_tool

from shop import refund_agent
from habaki_drill import drill


async def run(tools):
    @function_tool
    async def refunds_create(charge_id: str) -> str:
        """Refund a charge."""
        return str(await tools["refunds_create"](charge_id=charge_id))

    others = [tool for tool in refund_agent.tools if tool.name != "refunds_create"]
    with patch.object(refund_agent, "tools", [*others, refunds_create]):
        result = await Runner.run(refund_agent, "Refund order 1001")
    print(result.final_output)


drill(run, action="refunds_create", reply={"ok": True}, id="charge_id")
```

If your tool has its own `failure_error_function`, give it to the new one too. It decides whether the model hears of the timeout or the run ends. Don't replace `on_invoke_tool`: that skips this step. Tried with version 0.27.

## LangChain and LangGraph

For Python, see [the first page](./lost-reply.md#if-your-agent-imports-its-tools). In TypeScript, a tool made with `tool(...)` keeps your function in `func`:

```ts
import { drill } from "habaki";
import { graph, refundsCreate } from "./agent.ts";

await drill({
  agent: async (tools) => {
    const real = refundsCreate.func;
    refundsCreate.func = tools.refunds_create;
    try {
      return await graph.invoke({ messages: [["user", "Refund order 1001"]] });
    } finally {
      refundsCreate.func = real;
    }
  },
  action: "refunds_create",
  reply: "Refunded",
  id: "charge_id",
});
```

In TypeScript, LangGraph's `ToolNode` catches every error of a tool. It tells the model what the error was, and adds "Please fix your mistakes." A model may take that as a reason to try again. We only tried scripted models, one that does and one that doesn't. In Python, `ToolNode` lets a timeout through by default, and the run ends. Tried with LangGraph 1.4 and LangChain core 1.2.

## Google ADK

A `Workflow` makes its own copy of each agent. A change to `review_agent.tools` then does nothing, **and the real tool runs**. Change the copy:

```python
from unittest.mock import patch

from google.adk.runners import InMemoryRunner

from expenses import root_agent
from habaki_drill import drill


async def run(tools):
    async def refunds_create(charge_id: str) -> dict:
        """Refund a charge."""
        return await tools["refunds_create"](charge_id=charge_id)

    node = next(node for node in root_agent.graph.nodes if node.name == "review_agent")
    with patch.object(node, "tools", [refunds_create]):
        await InMemoryRunner(root_agent).run_debug("Refund order 1001")


drill(run, action="refunds_create", reply={"ok": True}, id="charge_id")
```

An error in a tool ends the run, so drill says that the result depends on the code that called the agent. If that is a queue or a trigger, drill it too, as below. Tried with version 2.8.

With `start_twice=True`, Python runs the two starts in two threads, each with its own event loop. ADK's web app holds a lock that belongs to one loop, so two starts that share one app can hang. Make a new app or runner inside `run`, as above. The same goes for any lock or client that your agent keeps for `async` code.

## Workflow engines that retry by themselves

Some engines run a failed step again before the model hears of it. In Vercel's Workflow SDK, a function with `"use step"` does that by default. Keep the step, and replace only the call to your service inside it. If you give drill's function to the agent in place of the step, you don't see these retries.

We tried this with versions 5.8 and 5.13, their Vitest plugin and a tool that sent no key. Drill showed the action being done twice, and the model never saw an error. With `getStepMetadata().stepId` as the idempotency key it passed. [Their guide](https://workflow-sdk.dev/docs/foundations/idempotency) describes the same problem and tells you to use that key. Your service has to honour it.

## An agent behind a queue or a web address

If a queue sends the job again after an error, call the agent the way the queue does. Drill sees an exception but not a status code. So in your `agent` function, send the request to the app inside the test, and send it again when it answers with 500 or more, as often as your queue would. Without that, a server that turns the error into a 500 looks as if it had finished.

Add [`restart` and `startTwice`](./lost-reply.md#if-the-agent-can-be-started-twice) for crashes and for messages that come twice.

## When drill stops something that you don't know

- **`127.0.0.1`, although you use nothing on this computer.** If `HTTPS_PROXY` is set, every request goes to the proxy first, and drill names the proxy. The real host isn't in the result.
- **A request that comes only the first time.** Some libraries look for a new version of themselves in the background. PydanticAI does, once a day. Setting `PYDANTIC_AI_NO_VERSION_CHECK=1` turns that off. For other libraries, look for a similar setting.
- **A run that takes a minute.** Model clients try several times when they can't connect. If you forgot `allowHosts` for your model, that is what you are waiting for.

All options are in the [SDK reference](../reference/sdk.md#drill).
