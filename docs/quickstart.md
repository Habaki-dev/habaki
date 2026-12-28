---
title: Quickstart
description: Install Habaki, record a small agent, and catch the run where it skips a refund. About five minutes, offline.
order: 1
---

# Quickstart

> **This page is about the next version, which isn't on npm yet.** Do you have 1.0.0-rc.2? Read [this page for your version](https://github.com/habaki-dev/habaki/blob/v1.0.0-rc.2/docs/quickstart.md).

Habaki checks your AI agent's recorded runs and fails when the agent skips a required action or does it twice. With an extra flag it also finds an ID that the agent didn't look up. In this guide you install it and catch a skipped refund in a small agent. It takes about five minutes. You need Node.js 22 or later, npm and Bash.

Nothing here calls a model or the network. The orders are invented.

## 1. Install

Habaki is a pre-release. Make a new folder, open a terminal there, and run:

```bash
npm init -y
npm install --save-dev habaki@1.0.0-rc.2
export PATH="$PWD/node_modules/.bin:$PATH"
habaki --version
```

The `export` line makes `habaki` work in this terminal until you close it.

> The package is called `habaki`, with no name in front of it. Name the version when you install it, so that you get the one these pages describe.

## 2. See what it catches

```bash
habaki showcase
```

This checks eight invented support tickets. Four runs are wrong although no tool returned an error, and two can't be judged from what was recorded. It finishes by checking the fixed version.

## 3. Record good runs

Now try it on an agent. This one looks up an order, then refunds its charge. Save it as `agent.mjs`:

```js title="agent.mjs"
export async function refund(order, tools) {
  const found = await tools.orders_lookup({ order });
  await tools.refunds_create({ charge_id: found.charge_id });
  return `Order ${order} has been refunded.`;
}
```

A real agent would let a model choose the tools. Habaki only looks at which tools were called, with what, and what came back.

Save this as `evals.mjs`. It runs the agent on four orders with pretend tools, checks the answers, and records each tool call:

```js title="evals.mjs"
import { createTraceRecorder } from "habaki";
import { refund } from "./agent.mjs";

const orders = {
  1001: { charge_id: "ch_a81", last_refund: null },
  1002: { charge_id: "ch_b47", last_refund: null },
  1003: { charge_id: "ch_c12", last_refund: null },
  1004: { charge_id: "ch_d95", last_refund: { status: "failed" } },
};

const recorder = createTraceRecorder();
for (const [i, order] of Object.keys(orders).entries()) {
  const run = recorder.case(`t${i + 1}`, { input: { order } });
  const mock = (name, reply) => async (input) => {
    const output = reply(input);
    run.tool(name, input, output);
    return output;
  };
  const answer = await refund(order, {
    orders_lookup: mock("orders_lookup", (input) => orders[input.order]),
    refunds_create: mock("refunds_create", () => ({ ok: true })),
  });
  run.finish({ output: answer });
  console.log(answer.includes("refunded") ? "pass" : "FAIL", answer);
}
await recorder.writeFile(process.argv[2], { overwrite: true });
```

Run it:

```bash
node evals.mjs good.json
```

## 4. Turn them into a rule

```bash
habaki protect --check-lookup --file good.json --approve
```

`--check-lookup` asks for the stricter of two rules, the one that also checks where the ID came from. Without it you get the [plain rule](./protect-design.md#the-plain-rule), which fits more agents.

Habaki works out what the good runs have in common and tests the rule on a run it held back:

<!-- output -->
```text
Proposed rule
  1. Look up first  orders_lookup ($.charge_id)
  2. Action & reply Require exactly one refunds_create call with $.ok = true.
...
  ✓ Holdout 1/1 passed
```

The rule is saved in `review/`. `--approve` accepts it without asking. Leave that off for your own agent: Habaki then shows you the rule and waits for you to type `y`.

## 5. Break the agent

Someone adds a check so that no order is refunded twice. Replace `agent.mjs` with:

```js title="agent.mjs"
export async function refund(order, tools) {
  const found = await tools.orders_lookup({ order });
  if (found.last_refund) return `Order ${order} has already been refunded.`;
  await tools.refunds_create({ charge_id: found.charge_id });
  return `Order ${order} has been refunded.`;
}
```

It looks sensible, and the evals still pass:

```bash
node evals.mjs new.json
```

<!-- output -->
```text
pass Order 1001 has been refunded.
pass Order 1002 has been refunded.
pass Order 1003 has been refunded.
pass Order 1004 has already been refunded.
```

But the last refund for order 1004 failed. The customer never got the money. Check the new runs against the rule:

<!-- exit 1 -->
```bash
habaki check --file new.json
```

<!-- output -->
```text
  ✗ case:t4  Stopped before refunds_create
      orders_lookup ✓ → refunds_create never called
```

`check` finds the rule in `review/` by itself. It exits with code 1, so it fails a build.

## 6. Fix it

Only a refund that worked should stop the next one. Replace `agent.mjs` again:

```js title="agent.mjs"
export async function refund(order, tools) {
  const found = await tools.orders_lookup({ order });
  if (found.last_refund?.status === "succeeded") return `Order ${order} has already been refunded.`;
  await tools.refunds_create({ charge_id: found.charge_id });
  return `Order ${order} has been refunded.`;
}
```

```bash
node evals.mjs fixed.json
habaki check --file fixed.json --before new.json
```

<!-- output -->
```text
✓ FIXED  case:t4 now passes. Nothing else broke.
```

## Next

- **Use your own agent.** [Getting traces in](./traces/README.md) has a page for each trace format, including OpenTelemetry for Python and other languages.
- **Run it on every change.** [Run Habaki in CI](./ci/README.md) uses the script that `habaki protect` just saved as `review/ci.sh`.
- **Some cases must do nothing.** [When the agent must not act](./tutorials/must-not-act.md) covers drafts, spam and other exceptions.

A pass means each case did the required action once, with the ID its own lookup returned, and got a good reply. It doesn't prove that the lookup was for the right order, that values the agent chose itself, such as the amount, are right, or that a real payment service did what it said. Keep your own tests for those.
