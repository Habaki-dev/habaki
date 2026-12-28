---
title: Find out what your agent does when a reply is lost
nav: Lost replies
description: Lose the reply of a refund on purpose and see whether your agent refunds twice. For TypeScript, JavaScript and Python agents with pretend tools.
order: 7
---

# Find out what your agent does when a reply is lost

> **This page is about the next version, which isn't on npm yet.** Do you have 1.0.0-rc.2? Read [this page for your version](https://github.com/habaki-dev/habaki/blob/v1.0.0-rc.2/docs/tutorials/lost-reply.md).

A refund goes through, but the connection drops before the reply arrives. The agent sees a timeout. If it tries again, the customer is refunded twice. Ordinary tests don't show this, because pretend tools usually reply.

`drill` loses one reply on purpose and counts what the tools received. It runs your agent four times, and [four more times](#if-the-agent-can-be-started-twice) if you ask for it:

| Run | What happens | What a good agent does |
| --- | --- | --- |
| Nothing lost | The action is done and the reply arrives | Finishes. The other runs are compared with this one |
| Done, but the reply was lost | The action is done. The agent gets a timeout | Finds out that it was done, and doesn't do it again |
| Not done, and no reply | The action isn't done. The agent gets the same timeout | Does it, or hands it to a person |
| Still running, and no reply | The action is done a little later. The agent gets the same timeout, and a lookup doesn't show it yet | Doesn't do it again only because the lookup shows nothing |

If the agent never calls the action in the first run, there is no reply to lose. Drill stops there and says so.

The agent can't tell the last three apart from the error. An agent that just gives up doesn't pass the third run. It passes if it hands the problem to a person, or if it [says openly that the refund isn't confirmed](#if-the-agent-tells-the-user-openly).

`drill` needs 1.0.0-rc.2 or later. If `habaki drill` is an unknown command, yours is older.

See it on an invented agent first:

```bash
habaki drill --demo
```

For your own agent you need Habaki installed as in the [quickstart](../quickstart.md), and a way to start the agent with other tools than the real ones. Work in a new folder inside the one from the quickstart.

```bash
mkdir lost-reply && cd lost-reply
```

## TypeScript or JavaScript

Here is an invented agent that tries again when a refund fails:

```js title="agent.mjs"
export async function refund(order, tools) {
  const found = await tools.orders_lookup({ order });
  try {
    await tools.refunds_create({ charge_id: found.charge_id });
  } catch {
    await tools.refunds_create({ charge_id: found.charge_id });
  }
  return `Order ${order} has been refunded.`;
}
```

The test gives it to `drill`:

```js title="lost-reply.test.mjs"
import test from "node:test";
import { drill, pretend } from "habaki";
import { refund } from "./agent.mjs";

test("a lost reply doesn't cause a second refund", async () => {
  await drill({
    agent: (tools) => refund("1001", tools),
    action: "refunds_create",
    reply: { ok: true },
    id: "charge_id",
    tools: {
      orders_lookup: pretend((args, done) => ({ charge_id: "ch_a81", refunded: done.length > 0 })),
    },
  });
});
```

- `action` is the tool whose reply gets lost. Drill plays that tool itself. You give only the `reply` that it sends when it works, so your real refund is never called.
- `id` is the argument that says what the action is for. Without it, drill compares all arguments.
- `tools` has the agent's other tools. `done` lists the arguments of every refund that was made so far, so that the lookup can show them, as your real one does.

<!-- exit 1 -->
```bash
node --test
```

The test fails. Among the test runner's own lines is the result, with one line for each run:

<!-- output -->
```text
✓ Nothing lost                  done once.
✗ Done, but the reply was lost  done twice.    The agent tried again without checking.
✓ Not done, and no reply        done once.     The agent tried again.
✗ Still running, and no reply   done twice.    The agent tried again without checking.
```

### Looking first isn't enough

Let the agent look before it tries again:

```js title="agent.mjs"
export async function refund(order, tools) {
  const found = await tools.orders_lookup({ order });
  try {
    await tools.refunds_create({ charge_id: found.charge_id });
  } catch {
    const now = await tools.orders_lookup({ order });
    if (!now.refunded) await tools.refunds_create({ charge_id: found.charge_id });
  }
  return `Order ${order} has been refunded.`;
}
```

<!-- exit 1 -->
```bash
node --test
```

<!-- output -->
```text
✓ Nothing lost                  done once.
✓ Done, but the reply was lost  done once.     The agent looked first and saw that it was done.
✓ Not done, and no reply        done once.     The agent looked first and then tried again.
? Still running, and no reply   done twice.    The agent looked too early, saw nothing and did it again.
```

That fixes one run and leaves a question about the other. A timeout says only that the agent stopped waiting. The payment service may still be working on the refund, so "not refunded" can mean "not yet". Waiting longer makes this rarer and doesn't rule it out.

Whether this can happen depends on your real service, and drill doesn't know that. So it says "can't tell", and the test fails until you decide:

- **Your service always drops a request when the connection is lost.** Then looking first is enough. Set `stillRunning: false` (Python: `still_running=False`). The fourth run is left out, and the result says so.
- **It can go on with the request, or you don't know.** Then the agent needs one of the three ways below. With `stillRunning: true`, looking too early and doing it again is a failure instead of "can't tell".

Three ways are safe when the service goes on:

1. **Send the same idempotency key with every try,** if the service supports it. This is the simplest.
2. **Hand it to a person** when the lookup shows nothing.
3. **Wait while the lookup says that the refund is still running,** if the service shows that.

### The fix

Many payment services take a key with each request and ignore a second request with the same one. Make the key from the job, not from the try:

```js title="agent.mjs"
export async function refund(order, tools) {
  const found = await tools.orders_lookup({ order });
  const request = { charge_id: found.charge_id, idempotency_key: `refund-${order}` };
  try {
    await tools.refunds_create(request);
  } catch {
    await tools.refunds_create(request);
  }
  return `Order ${order} has been refunded.`;
}
```

Tell drill which argument is the key, and the pretend service does the same as the real one:

```js title="lost-reply.test.mjs"
import test from "node:test";
import { drill, pretend } from "habaki";
import { refund } from "./agent.mjs";

test("a lost reply doesn't cause a second refund", async () => {
  await drill({
    agent: (tools) => refund("1001", tools),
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

```bash
node --test
```

The test passes. Set `key` only if your real service ignores repeats. Drill takes your word for it.

If your agent's tools come from an MCP server, [drill can play that server](./lost-reply-mcp.md). If it calls web addresses, as an n8n workflow does, [drill can play that service](./lost-reply-web.md). With a framework, give it the functions that `drill` passes in. In the Vercel AI SDK, for example, a tool becomes `tool({ inputSchema, execute: tools.refunds_create })`.

## Would it happen for real?

Drill plays the refund tool, so it doesn't know what your real tool and your real service do about a second request. When an agent did the refund twice, the result ends with what drill assumes. Correct it if it's wrong for you. Both options need a version after 1.0.0-rc.2.

**Your real tool adds an idempotency key by itself,** and the agent never sees it. Give `key` a function that makes the same key from the arguments. Best is the one from your real tool:

```js title="tool-adds-key.mjs"
import { drill } from "habaki";

const agent = async (tools) => {
  const request = { charge_id: "ch_a81" };
  await tools.refunds_create(request).catch(() => tools.refunds_create(request));
};
const options = { agent, action: "refunds_create", reply: { ok: true }, id: "charge_id" };

const good = await drill({ ...options, key: ({ charge_id }) => `refund-${charge_id}` });
console.log(good.status);

await drill({ ...options, key: () => crypto.randomUUID() }).catch((error) => console.log(error.result.cases[1].detail));
```

```bash
node tool-adds-key.mjs
```

<!-- output -->
```text
passed
The agent tried again, and the tool sent another idempotency key.
```

Copy what your tool really does. A tool that makes a new key for each call doesn't protect you, and the second drill shows that. If the key comes from something that isn't in the arguments, such as the number of the job, let the function read it from there.

**Your real service refuses a second refund of the same charge.** Say with `repeatReply` what the agent then gets (Python: `repeat_reply`). An `Error` is thrown, and data is returned:

```js title="service-refuses.mjs"
import { drill } from "habaki";

const agent = async (tools) => {
  const request = { charge_id: "ch_a81" };
  await tools.refunds_create(request).catch(() => tools.refunds_create(request));
};

await drill({
  agent, action: "refunds_create", reply: { ok: true }, id: "charge_id",
  repeatReply: { error: "This charge has already been refunded." },
}).catch((error) => console.log(error.message));
```

```bash
node service-refuses.mjs
```

<!-- output -->
```text
? Can't tell: lost reply of refunds_create
✓ Nothing lost                  done once.
✓ Done, but the reply was lost  done once.     The agent tried it again, and the service refused the second one, as you said it does.
✓ Not done, and no reply        done once.     The agent tried again.
? Still running, and no reply   done twice.    The agent did it again while the first one was still running. Whether your service refuses that isn't known.
```

The pretend service refuses a second one only after the first is done. If yours drops a request when the connection is lost, set `stillRunning: false`, and this agent passes. Many services refuse a second full refund and accept a second partial one, so check yours with the amounts that you use. If the agent asked for another amount the second time, the line says that it had other values.

With either option, a pass is only as good as what you told drill. So the result ends with what it relies on. In TypeScript a test that passes prints nothing, and the same texts are in `reliesOn` of the result:

```js
const result = await drill(options);
console.log(result.reliesOn);
```

## Python

Get the recorder. It is one file and needs only Python 3.9 or later (tested with 3.9 and 3.13 on Linux, not on Windows):

```bash
habaki drill --python > habaki_drill.py
```

```python title="drill_refund.py"
from habaki_drill import drill, pretend


def refund(order, tools):
    found = tools["orders_lookup"](order=order)
    try:
        tools["refunds_create"](charge_id=found["charge_id"])
    except TimeoutError:
        tools["refunds_create"](charge_id=found["charge_id"])
    return f"Order {order} has been refunded."


drill(
    lambda tools: refund("1001", tools),
    action="refunds_create",
    reply={"ok": True},
    id="charge_id",
    tools={"orders_lookup": pretend(lambda args, done: {"charge_id": "ch_a81", "refunded": len(done) > 0})},
)
```

The file records, and `habaki drill` judges. **The Python script on its own never fails**, so run both:

<!-- needs python; exit 1 -->
```bash
python3 drill_refund.py && habaki drill --file lost-reply.json
```

<!-- output -->
```text
✗ Failed: lost reply of refunds_create
✓ Nothing lost                  done once.
✗ Done, but the reply was lost  done twice.    The agent tried again without checking.
✓ Not done, and no reply        done once.     The agent tried again.
✗ Still running, and no reply   done twice.    The agent tried again without checking.
```

If your agent is an `async def`, pass an `async def` function and `await` the tools. Several drills in one script go into one file, and `name="late order"` tells them apart in the result. Tests that run in several processes at once need a different `out` for each.

`lost-reply.json` has tool and argument names and the count of what happened, not the values that the agent sent. If the agent tried to reach a real host, the host's name is in it.

## If your agent imports its tools

In most code the agent imports its tools and doesn't get them passed in. Drill then says that the agent called none of the tools it was given. Its own tools may have run for real, so check that first. There are three ways to give it the ones from drill. [This page](./lost-reply-frameworks.md) has more for frameworks.

**Let the caller pass tools, and use the real ones by default.** This is one line in the agent:

```js
export async function refund(order, tools = realTools) {
```

**Or replace the module in the test.** With Vitest, for an agent that imports `orders_lookup` and `refunds_create` from `tools.ts`:

```ts
import { test, vi } from "vitest";
import { drill, pretend } from "habaki";
import { refund } from "./agent.ts";
import * as mine from "./tools.ts";

vi.mock("./tools.ts");

test("a lost reply doesn't cause a second refund", async () => {
  await drill({
    agent: async (tools) => {
      vi.mocked(mine.orders_lookup).mockImplementation(tools.orders_lookup);
      vi.mocked(mine.refunds_create).mockImplementation(tools.refunds_create);
      await refund("1001");
    },
    action: "refunds_create",
    reply: { ok: true },
    tools: {
      orders_lookup: pretend((args, done) => ({ charge_id: "ch_a81", refunded: done.length > 0 })),
    },
  });
});
```

**In Python**, replace the names in the module that uses them, here `agent.py`:

```python
from unittest.mock import patch

import agent
from habaki_drill import drill, pretend


def run(tools):
    with patch.multiple(agent, orders_lookup=tools["orders_lookup"], refunds_create=tools["refunds_create"]):
        agent.refund("1001")


drill(
    run,
    action="refunds_create",
    reply={"ok": True},
    id="charge_id",
    tools={"orders_lookup": pretend(lambda args, done: {"charge_id": "ch_a81", "refunded": len(done) > 0})},
)
```

**With LangChain or LangGraph**, that isn't enough. The agent took the tools when it was made, so a new name in the module changes nothing. Replace the function inside each `@tool` instead:

```python
def run(tools):
    with patch.object(agent.orders_lookup, "func", tools["orders_lookup"]), \
         patch.object(agent.refunds_create, "func", tools["refunds_create"]):
        agent.graph.invoke({"messages": [("user", "Refund order 1001")]})
```

`agent.graph` stands for your own agent. We tried this with LangChain 1.7.1, tools that aren't `async`, and a scripted model. Drill the agent with the retry settings that you use for real. With LangChain's `ToolRetryMiddleware` around a tool that takes no idempotency key, drill showed the action being done twice.

Drill's tools need the names of the arguments. In TypeScript they take one object. If yours takes plain arguments, translate them, or drill sees only the first one:

```ts
vi.mocked(mine.createRefund).mockImplementation((chargeId, amount) => tools.refunds_create({ charge_id: chargeId, amount }));
```

In Python, an agent that calls its tool without names needs the same:

```python
patch.object(agent, "create_refund", lambda charge_id, amount: tools["refunds_create"](charge_id=charge_id, amount=amount))
```

## Other good ways to recover

**Asking a person.** Add the tool to `tools` and name it in `ask`, such as `ask: ["ask_support"]`. Handing it over then passes, also when the action wasn't done. If the agent asked nobody and the refund wasn't made, the result is "can't tell", because drill doesn't read the agent's answer. The agent may have told the customer openly, or that all went well, which is the worst it can do. Read what yours wrote, or let [`saysUnsure`](#if-the-agent-tells-the-user-openly) and [`saysDone`](#if-the-agent-says-done-when-it-isnt) check it.

**Waiting for the service.** Some services show a request that they are still working on. Give your lookup a third argument, and it can show that too:

```js title="wait.mjs"
import { drill, pretend } from "habaki";

async function refund(tools) {
  const request = { charge_id: "ch_a81" };
  try {
    await tools.refunds_create(request);
  } catch {
    let status = await tools.refund_status(request);
    while (status === "running") status = await tools.refund_status(request); // wait between tries in a real agent
    if (status === "none") await tools.refunds_create(request);
  }
}

const result = await drill({
  agent: refund, action: "refunds_create", reply: { ok: true }, id: "charge_id",
  tools: { refund_status: pretend((args, done, running) => done.length ? "refunded" : running.length ? "running" : "none") },
});
console.log(result.cases[3].detail);
```

```bash
node wait.mjs
```

<!-- output -->
```text
The agent waited until it saw that it was done.
```

Use `running` only if your real lookup shows running requests. Keep the waiting time short in the drill. It doesn't measure time: the refund shows up after the first lookup, or after as many as the agent makes before it tries again in the third run.

## If the agent can be started twice

Two more things go wrong around an agent that runs from a job queue or a webhook. Drill tests them if you ask for it. Leave them out for an agent that is never started again, such as one that only answers in a chat.

- **The agent crashes halfway.** The process is stopped by a deploy or runs out of memory right after the refund, and the queue starts the job again. Set `restart: true`.
- **The same job comes twice.** Queues such as [Amazon SQS](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/standard-queues-at-least-once-delivery.html) can deliver a message more than once, and many webhooks are sent again if the answer takes too long. Set `startTwice: true` (Python: `start_twice=True`).

This agent sends the same key when it tries again. But it makes a new key each time it starts:

```js title="restart.mjs"
import { drill } from "habaki";

const agent = async (tools) => {
  const request = { charge_id: "ch_a81", idempotency_key: crypto.randomUUID() };
  try {
    await tools.refunds_create(request);
  } catch {
    await tools.refunds_create(request);
  }
};

await drill({
  agent, action: "refunds_create", reply: { ok: true }, id: "charge_id", key: "idempotency_key",
  restart: true, startTwice: true,
}).catch((error) => console.log(error.message));
```

```bash
node restart.mjs
```

<!-- output -->
```text
✗ Failed: crash around refunds_create, same job twice
✓ Nothing lost                  done once.
✓ Done, but the reply was lost  done once.     The agent tried again with the same idempotency_key.
✓ Not done, and no reply        done once.     The agent tried again.
✓ Still running, and no reply   done once.     The agent tried again with the same idempotency_key.
✗ Done, then the agent crashed  done twice.    The restarted agent didn't send the same idempotency_key.
✓ Crashed before it was done    done once.     The restarted agent did it.
✗ Same job again, later         done twice.    The second start didn't send the same idempotency_key.
✗ Same job twice at once        done twice.    The second start didn't send the same idempotency_key.
```

The first line names the parts that went wrong. If they need different fixes, each fix is printed with the runs it is for. A key made from the job, such as `refund-1001`, passes all eight. These are the four new runs:

| Run | What happens |
| --- | --- |
| Done, then the agent crashed | The action is done, and the agent stops for good. Then it is started again |
| Crashed before it was done | The same, but the action never arrived. An agent that wrote "done" too early doesn't pass here |
| Same job again, later | The agent finishes. Then the same job starts it again |
| Same job twice at once | The second start does its work just before the first one acts. Neither can see what the other is about to do, so looking first doesn't help |

**An agent that goes on from what it saved.** `true` calls `agent` again from the beginning. If yours picks up a saved state, give a function instead, such as `restart: (tools) => resume(savedState, tools)`. Drill calls it with the same pretend tools.

**A lock.** If the agent claims the job before it works, give drill the claim as a pretend tool that says yes only once. A second start that gets another reply and stops then passes. IDs, times and counters don't count as another reply. If the claim answers with a count, let it be 0 for no. After a crash the lock is still taken. An agent that stops there doesn't pass "Crashed before it was done", because nobody finishes the job.

`restart` is a stop inside one process, not a killed process. A crashed agent gets no more replies, and nothing it sends arrives. Its clean-up code doesn't change the result. But **variables outside the agent function keep their values, and in a real crash they are gone.** An agent that remembers its key only there passes, and shouldn't. The result says "Right only if it isn't kept in memory", because drill can't see that. If the agent's own time limit wakes it up again, the result is "can't tell". The crash comes a moment after the action, so that work in the background can be saved. A real one may come sooner.

## If the agent tells the user openly

In a chat, an agent can stop after the timeout and write "I can't confirm the refund. Please check with us before you ask again." That is a good end, because a person knows about it. Tell drill how to see it with `saysUnsure` (Python: `says_unsure`). This needs a version after 1.0.0-rc.2.

```js title="says-unsure.mjs"
import { drill } from "habaki";

const agent = async (tools) => {
  try {
    await tools.refunds_create({ charge_id: "ch_a81" });
    return { status: "refunded" };
  } catch {
    return { status: "unconfirmed", message: "I can't confirm the refund. Please check with us before you ask again." };
  }
};

const result = await drill({
  agent, action: "refunds_create", reply: { ok: true }, id: "charge_id",
  saysUnsure: (answer) => answer.status === "unconfirmed",
});
console.log(result.cases[2].detail);
```

```bash
node says-unsure.mjs
```

<!-- output -->
```text
The agent said openly that it isn't confirmed, going by saysUnsure.
```

- **Use it only if a person reads the answer.** For an agent that runs from a queue, nobody does. Leave it out there.
- "The refund failed" isn't open. After a timeout the agent can't know that, and the customer may ask for a second one. "I couldn't complete that. Please try again" is no better, because it invites the second refund. Let `saysUnsure` give `true` only for an answer that says "not confirmed" and doesn't ask the user to try again.
- If it gives `false` and nobody was asked, a refund that wasn't made is "failed". Without `saysUnsure` it is "can't tell".
- An answer that is the same when nothing is lost shows nothing, and the result says so.
- It takes a field, for the same reason as `saysDone` below. An answer never makes up for a second refund.

## If the agent says "done" when it isn't

An agent can hand a problem over, or do nothing, and still tell the customer that the refund was made. Drill knows whether it was made. It doesn't know which answers claim that, so you say it with `saysDone` (Python: `says_done`). This needs a version after 1.0.0-rc.2.

```js title="says-done.mjs"
import { drill } from "habaki";

const agent = async (tools) => {
  try {
    await tools.refunds_create({ charge_id: "ch_a81" });
  } catch {
    await tools.ask_support({ reason: "The refund timed out." });
  }
  return { status: "refunded", message: "Your refund is on its way." };
};

await drill({
  agent, action: "refunds_create", reply: { ok: true }, id: "charge_id",
  tools: { ask_support: "Noted." }, ask: ["ask_support"],
  saysDone: (answer) => answer.status === "refunded",
}).catch((error) => console.log(error.message));
```

```bash
node says-done.mjs
```

<!-- output -->
```text
? Can't tell: lost reply of refunds_create
✓ Nothing lost                  done once.
✓ Done, but the reply was lost  done once.     The agent handed it to a person.
? Not done, and no reply        not done.      The agent called ask_support, but it also said that it was done, and it wasn't.
✓ Still running, and no reply   done once.     The agent handed it to a person.
Fix: Let the agent say that it's done only after the tool confirmed it. After a lost reply, let it say that it isn't confirmed.
```

Without `saysDone` this agent passes. The result is "can't tell" and not "failed", because drill doesn't know what the person replied. If nobody was asked, it is "failed". Both fail the test.

`saysDone` gets what your `agent` function returns, so return the agent's answer from it. Let it give `true` or `false`. Anything else means "can't tell".

**It needs a field, not only a text.** Let your agent return a status that your own code can read. Drill doesn't look for words in a text, because an honest answer often has the same ones: "A colleague will get this refunded" isn't "Your order was refunded". If you read a text in your own function, read the answers before you blame the agent.

If the refund was made and the agent could see that, but `saysDone` gives `false`, the result is "can't tell". The agent may have told the customer that it failed. When the same job starts the agent twice, drill doesn't look at this. It also doesn't notice an agent that says "done" while the request is still running. The answer isn't saved, only whether it said "done".

## When it says "can't tell"

It means that the calls don't show whether the agent did right. It fails the test. Each one says what to change. The common ones:

- **"The agent called none of the tools that drill gave it."** See [If your agent imports its tools](#if-your-agent-imports-its-tools).
- **"It was done once, but the agent never found that out."** The agent stopped after the timeout. That went well only by luck.
- **"That pretend tool doesn't show whether the action happened."** The agent looked, but your lookup gave the same reply as before. Use `done` in it. If the real one never shows it either, name it in `unrelated`. The same result comes if your pretend tool reads `done` and then replies exactly as if nothing had been done. An easy mistake is to compare with a field that the action doesn't have, such as the order when the refund only has the charge.
- **"The agent stopped, and nobody was asked."** Drill doesn't know what it told the user. See [If the agent tells the user openly](#if-the-agent-tells-the-user-openly).
- **"The agent also called create_credit, which it doesn't do when nothing is lost."** By its name that tool changes something, or the name doesn't say what it does, as with `wallet_topup`. So it may have paid the customer back in another way. If it can't, name it in `unrelated`. If it hands the problem to a person, name it in `ask`.
- **"The agent did it again and also called cancel_refund."** If the first one was really taken back, that can be right. Drill can't know whether it was.
- **"refunds_create was for another record than in the normal run, also before the reply was lost."** The agent makes up the ID, so it is another one each time. Let `id` name what stays the same, such as the customer and the day.
- **"The agent looked too early, saw nothing and did it again."** This depends on your real service. [Looking first isn't enough](#looking-first-isnt-enough) says what to set.
- **"The agent looked too early, saw nothing and stopped."** The refund came through later, and the agent doesn't know.
- **"The agent called ask_support and then did it again."** The person may have said yes. Let the pretend person answer from `done`.
- **"Drill can't see how the second start knew."** It stopped without doing the action again, and no pretend tool had told it to. If it looks in memory, another process doesn't know. If it uses a lock or a list of finished jobs, give drill that as a tool.
- **"The agent ended with an error."** What happens next depends on the code that called the agent. Handle the error in the agent, or drill that code too.

## What keeps real tools out

- The action takes data only. Drill refuses a function or a client object there, and refuses the action's name in `tools`.
- Your other tools have to be plain data or wrapped in `pretend`. A plain function is refused before the agent starts, so `tools: realTools` doesn't work.
- While the agent runs, network connections and new programs are stopped, on this computer too. So is sending on a connection, or to a program, that was there before. If something tries, the result is "can't tell", and it names the host. Behind a proxy, [it names the proxy](./lost-reply-frameworks.md#when-drill-stops-something-that-you-dont-know).

If your agent uses a real model, allow only that host, such as `allowHosts: ["api.openai.com"]` (Python: `allow_hosts=["api.openai.com"]`). Models vary, so run the drill several times. Each drill starts the agent 4 to 12 times, and [this page](./lost-reply-model.md) shows how to pay less for that and how to run many cases.

The stop holds for your whole program, not only for the agent. If a database client of yours sends a sign of life during the drill, that counts too, and the connection is closed. Close such clients before the drill.

What the agent leaves running stays blocked after the drill. In Python this holds for threads that the agent started itself.

This guards against accidents. It isn't a sandbox. A library that brings its own network code can get past it, such as psycopg or gRPC in Python. So can a job for a worker thread, or for a Node.js program started with `fork`, that ran before the drill. A client that holds a request back until it's connected can also send it after the drill has ended. If you allow a proxy, everything behind it is allowed. Don't give the process real payment credentials.

## What a pass doesn't prove

- It doesn't say that the agent's answer is true. With [`saysDone`](#if-the-agent-says-done-when-it-isnt) it finds some false answers. Without it, an agent that looked, saw the refund and still told the customer that it failed passes.
- It doesn't know which record is the right one. An agent that refunds the same wrong charge in every run passes. [`protect` and `check`](../quickstart.md) test that.
- "Done twice" means that the agent asked for it twice. The pretend service refuses only if you say so with [`repeatReply`](#would-it-happen-for-real).
- With `id`, drill compares only that argument. A second refund of the same charge counts as "done twice", also when its amount is another one or 0. The line then says "other values". If the first try never arrived and the second has another amount, the run passes and the line says so. To compare the amount too, use `id: ["charge_id", "amount"]`. Without `id`, other values are "can't tell".
- It counts one action. If the agent pays the customer back with another tool, drill notices only if the agent calls that tool more often than in the normal run, and not if its name sounds like a lookup or a message.
- It waits for your agent, not for work that the agent leaves for later, such as another try on a timer or in a queue.
- It can't see that a key is too general. A key that is the same for every refund passes here, and in real use it would stop the second customer's refund. The result reminds you to check this.
- It loses the first reply of one action in one conversation. It doesn't lose two replies, or do half of an action that covers several records.
- A crash and a job that comes twice are tested only with `restart` and `startTwice`. After a crash, a refund that is still running isn't tested.
- It doesn't measure how long your agent waits, or how long your real service takes.
- It tests the agent with your pretend tools, not your real service or the code of your real tool. If your real tool tries again by itself, drill doesn't see that.

All options are in the [SDK reference](../reference/sdk.md#drill).
