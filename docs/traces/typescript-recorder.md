---
title: Record runs in TypeScript or JavaScript
nav: TypeScript recorder
description: Record tool calls inside your own test or eval suite with createTraceRecorder. No tracing setup needed.
order: 2
---

# Record runs in TypeScript or JavaScript

> **This page is about the next version, which isn't on npm yet.** Do you have 1.0.0-rc.2? Read [this page for your version](https://github.com/habaki-dev/habaki/blob/v1.0.0-rc.2/docs/traces/typescript-recorder.md).

If your evals run in Node.js, you can record tool calls directly. You don't need a tracing library or a server.

Habaki has to be installed in the project, as in the [quickstart](../quickstart.md#1-install), so that your code can import it. To try the example, start in that folder and make a new one inside it. If you opened a new terminal, run the `export` line from the quickstart again first.

```bash
mkdir recorder && cd recorder
```

## Wrap your mocked tools

Create one recorder for the suite and one case for each run. Then record each call where your mock is called:

```js title="evals.mjs"
import { createTraceRecorder } from "habaki";

const charges = { 1001: "ch_a81", 1002: "ch_b47", 1003: "ch_c12", 1004: "ch_d95" };
const recorder = createTraceRecorder();

// Your agent. It gets its tools as an argument, so that a test can pass in mocks.
async function refund(order, tools) {
  const found = await tools.orders_lookup({ order });
  await tools.refunds_create({ charge_id: found.charge_id });
}

// Wraps mocks so that each call is recorded with its input, output, timing and any error.
function recorded(run, mocks) {
  const began = performance.now();
  return Object.fromEntries(Object.entries(mocks).map(([name, mock]) => [name, async (input) => {
    const startOffsetMs = performance.now() - began;
    const timing = () => ({ startOffsetMs, durationMs: performance.now() - began - startOffsetMs });
    try {
      const output = await mock(input);
      run.tool(name, input, output, timing());
      return output;
    } catch (error) {
      run.tool(name, input, null, { ...timing(), isError: true, errorMessage: String(error) });
      throw error;
    }
  }]));
}

for (const [i, order] of Object.keys(charges).entries()) {
  const run = recorder.case(`t${i + 1}`, { input: { order } });
  await refund(order, recorded(run, {
    orders_lookup: async (input) => ({ charge_id: charges[input.order] }),
    refunds_create: async () => ({ ok: true }),
  }));
  run.finish();
}
await recorder.writeFile(process.argv[2], { overwrite: true });
```

```bash
node evals.mjs good.json
habaki protect --check-lookup --file good.json --out review --approve
```

A case called `t1` gets the tag `case:t1`, and `late-order` gets `case:late-order`. Results show [names made of everyday words](../reference/results.md#case-names) and hide the others. Add your own tags with `tags: ["needs-refund"]` next to `input`.

`--approve` accepts the rule without asking. Leave it off the first time you use your own agent, and read the rule.

## Tools from an MCP server

Record each call where your agent makes it, and pass the result on as it came. Habaki reads the JSON inside the result's text, so you don't have to unpack it. Put this in place of the MCP client that your agent uses:

```js
const recordedClient = {
  callTool: async (request) => {
    const result = await client.callTool(request);
    run.tool(request.name, request.arguments, result);
    return result;
  },
};
```

`client` is your connected client, and `run` is the case from the recorder. Add the times as in the wrapper above if your agent can ask for two tools at once. Connect it to a test server, because the calls are real. We tried this with version 1.32 of the official JavaScript client, an invented server that is started as a command, and no real model.

To lose a reply on purpose, see [drill over MCP](../tutorials/lost-reply-mcp.md).

## Timing

The wrapper passes real times, so Habaki can tell when a write started before its lookup finished. If you leave the times out, the recorder writes calls one after another, 100 ms each, and that kind of bug can't show up.

## Errors and timeouts

Pass what your mock would really see. A write that timed out may or may not have happened, so Habaki reports "can't tell" and fails the check:

```js title="timeout.mjs"
import { createTraceRecorder } from "habaki";

const recorder = createTraceRecorder();
recorder.case("t1", { input: { order: "1001" } })
  .tool("orders_lookup", { order: "1001" }, { charge_id: "ch_a81" })
  .tool("refunds_create", { charge_id: "ch_a81" }, null, {
    isError: true, httpStatus: 504, errorMessage: "Gateway Timeout",
  })
  .finish({ status: "timeout" });
await recorder.writeFile("timeout.json", { overwrite: true });
```

<!-- exit 1 -->
```bash
node timeout.mjs
habaki check --contract review/contract.json --file timeout.json --offline --no-config
```

<!-- output -->
```text
  ? case:t1  Can't tell: refunds_create timed out (HTTP 504)
```

## Costs

To compare the cost of each completed action, give a case its model and token counts: `recorder.case("t1", { input, model: "claude-sonnet-4-5", usage: { input: 4200, output: 180 } })`. [Compare a new prompt or model](../tutorials/compare-models.md) uses this.

## Next

You can also check the rule inside a unit test, without files. See [fail a unit test when the agent skips a step](../tutorials/unit-test.md).
