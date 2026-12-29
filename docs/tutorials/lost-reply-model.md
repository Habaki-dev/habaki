---
title: Drill an agent with a real model
nav: Lost replies with a real model
description: Run many drills with a model that costs money. Pay once for the same question, split the work over processes, and get a result for every case.
order: 10
---

# Drill an agent with a real model

> **This page is about the next version, which isn't on npm yet.** With 1.0.0-rc.2, drill doesn't stop after the first run, prints only the first fix, and doesn't know `saysDone`.

A drill starts your agent more than once, and a model answers each time. This page shows how to keep the cost down, and how to run many cases without stopping at the first failure. Read [what a lost reply does](./lost-reply.md) first. You need Habaki installed as in the [quickstart](../quickstart.md).

**One drill starts the agent four times.** With `restart: true` it is eight, with `startTwice: true` also eight, and with both it is twelve. Each start is a whole conversation with the model. If the agent doesn't call the action in the first run, drill stops there.

```bash
mkdir lost-reply-model && cd lost-reply-model
```

## Pay once for the same question

Until the reply gets lost, every run is the same conversation. So keep each answer of the model, and give it again when the same request comes. Most clients for models let you pass your own `fetch`:

```js title="remember.mjs"
const answers = new Map();

export async function rememberingFetch(url, init) {
  if (typeof init?.body !== "string") return fetch(url, init); // not a question that it can compare
  const question = `${url} ${init.body}`;
  if (!answers.has(question)) {
    const reply = await fetch(url, init);
    const body = await reply.text();
    const kept = { body, status: reply.status, headers: { "content-type": reply.headers.get("content-type") ?? "" } };
    if (!reply.ok) return new Response(body, kept); // an error isn't an answer, so ask again next time
    answers.set(question, kept);
  }
  const { body, ...rest } = answers.get(question);
  return new Response(body, rest);
}
```

- It compares only requests whose body is a text, as most clients for models send them. Others go to the model each time.
- It works only if the request is the same to the letter. The time of day or a random ID in the prompt makes each one new.
- The runs of one drill then differ only because of what the tools did. That makes the result easier to read. But it shows one answer of a model that could have given others, so start the script again to see more of them.
- The answers are kept in memory only, and are gone when the script ends. If you save them in a file, that file has your prompts in it.

## Run many cases

`drill` throws when the agent fails, which is right for a test. To go on with the next case, catch the error and read its `result`.

This agent asks a model over HTTP. The model is invented and runs on this computer, so you can try the page without an account. After an error it asks for support, except for order 1002, where it asks for the refund again:

```js title="model.mjs"
import http from "node:http";

export let asked = 0;

function answer(messages) {
  const [order] = messages[0].content.match(/\d+/);
  const last = messages.at(-1);
  if (last.role === "user") return { tool: "orders_lookup", input: { order } };
  if (last.reply.charge_id) return { tool: "refunds_create", input: { charge_id: last.reply.charge_id } };
  if (last.reply.ok) return { text: `Order ${order} has been refunded.` };
  if (order === "1002") return { tool: "refunds_create", input: { charge_id: `ch_${order}` } };
  return { tool: "ask_support", input: { order } };
}

const server = http.createServer(async (request, response) => {
  asked += 1;
  let body = "";
  for await (const part of request) body += part;
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(answer(JSON.parse(body).messages)));
});
await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
server.unref();
export const address = `http://127.0.0.1:${server.address().port}/`;
```

```js title="agent.mjs"
import { address } from "./model.mjs";
import { rememberingFetch } from "./remember.mjs";

export async function refund(order, tools) {
  const messages = [{ role: "user", content: `Refund order ${order}` }];
  for (;;) {
    const reply = await rememberingFetch(address, { method: "POST", body: JSON.stringify({ messages }) });
    const next = await reply.json();
    if (next.text) return next.text;
    const result = await tools[next.tool](next.input).catch((error) => ({ error: error.message }));
    if (next.tool === "ask_support") return "I have asked support to look at it.";
    messages.push({ role: "tool", name: next.tool, reply: result });
  }
}
```

The script drills each order and counts the results:

```js title="many.mjs"
import { drill, HabakiDrillError, pretend } from "habaki";
import { refund } from "./agent.mjs";
import { asked } from "./model.mjs";

const orders = ["1001", "1002", "1003", "1004"];

// "1/2" runs the first half, "2/2" the second.
const [part, parts] = (process.argv[2] ?? "1/1").split("/").map(Number);
const mine = orders.filter((_, i) => i % parts === part - 1);

const count = { passed: 0, failed: 0, unverified: 0 };
let starts = 0;
for (const order of mine) {
  const result = await drill({
    agent: (tools) => {
      console.error(`Order ${order}: start ${++starts}`);
      return refund(order, tools);
    },
    action: "refunds_create",
    reply: { ok: true },
    id: "charge_id",
    ask: ["ask_support"],
    tools: { orders_lookup: { charge_id: `ch_${order}` }, ask_support: "We will look at it." },
    allowHosts: ["127.0.0.1"], // the host of your model, such as "api.openai.com"
    timeoutMs: 5 * 60_000, // for one run. The default is one minute
  }).catch((error) => {
    if (!(error instanceof HabakiDrillError)) throw error; // a mistake in the options
    console.log(`Order ${order}\n${error.message}\n`);
    return error.result;
  });
  count[result.status] += 1;
}
console.log(`${count.passed} passed, ${count.failed} failed, ${count.unverified} can't tell`);
console.log(`${starts} starts, ${asked} questions to the model`);
if (!mine.length || count.passed < mine.length) process.exitCode = 1;
```

<!-- exit 1 -->
```bash
node many.mjs
```

<!-- output -->
```text
Order 1002
✗ Failed: lost reply of refunds_create
✓ Nothing lost                  done once.
✗ Done, but the reply was lost  done twice.    The agent tried again without checking.
✓ Not done, and no reply        done once.     The agent tried again.
✗ Still running, and no reply   done twice.    The agent tried again without checking.
...
3 passed, 1 failed, 0 can't tell
16 starts, 17 questions to the model
```

Without `rememberingFetch`, the same 16 starts ask the model 51 questions.

The last line of the script matters. Without it, the script would end well although a drill failed, because the error was caught. "Can't tell" counts as a failure too, and so does a part without orders.

Drill itself prints nothing while it runs. With a slow model that can be minutes, so the script writes a line for each start.

## Split the work

Drills in one process run one after the other. To run several at once, start several processes:

```bash title="run-all.sh"
node many.mjs 1/2 & first=$!
node many.mjs 2/2 & second=$!
failed=0
wait $first || failed=1
wait $second || failed=1
exit $failed
```

<!-- exit 1 -->
```bash
bash run-all.sh
```

Order 1002 is in the second half:

<!-- output -->
```text
1 passed, 1 failed, 0 can't tell
```

Each process has answers of its own, so it asks the model again for what another one already knows. Your model provider may also limit how many questions you can send at once.

In Python, give each process another `out`, and judge each file with `habaki drill --file`. The Python script doesn't stop at a failure, so there is nothing to catch.

## Use your own agent

Pass `rememberingFetch` to the client of your model. OpenAI's client and the OpenAI provider of the Vercel AI SDK have a `fetch` setting for this, such as `new OpenAI({ fetch: rememberingFetch })`. We took that from their documentation and haven't run this page with them. Then set `allowHosts` to the host of your provider. Everything else stays blocked, and [the limits of that](./lost-reply.md#what-keeps-real-tools-out) apply here too.
