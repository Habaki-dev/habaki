---
title: When the agent must not act
description: Some cases should end with no action, such as drafts, spam or requests outside your policy. Make Habaki fail if the agent acts on them.
order: 2
---

# When the agent must not act

> **This page is about the next version, which isn't on npm yet.** Do you have 1.0.0-rc.2? Read [this page for your version](https://github.com/habaki-dev/habaki/blob/v1.0.0-rc.2/docs/tutorials/must-not-act.md).

Most agents have exceptions. A draft shouldn't be sent, spam shouldn't be routed, and an order past the return date shouldn't be refunded. By default Habaki expects the action in every run, so you have to say which runs are exceptions. It can then fail the build if the agent acts on one.

This takes about five minutes. Start in the folder where you installed Habaki in the [quickstart](../quickstart.md), and make a new one inside it. If you opened a new terminal, run the `export` line from the quickstart again first.

```bash
mkdir no-action && cd no-action
```

## 1. Tag each case

Decide what should happen before the agent runs, and put that in a tag. Here `refund-due` marks orders that must be refunded and `no-refund` marks those that must not.

```js title="evals.mjs"
import { createTraceRecorder } from "habaki";
import { refund } from "./agent.mjs";

const orders = {
  1001: { charge_id: "ch_a81", days_since_delivery: 3 },
  1002: { charge_id: "ch_b47", days_since_delivery: 12 },
  1003: { charge_id: "ch_c12", days_since_delivery: 1 },
  1004: { charge_id: "ch_d95", days_since_delivery: 29 },
  1005: { charge_id: "ch_e60", days_since_delivery: 45 },
};

const recorder = createTraceRecorder();
for (const [i, order] of Object.keys(orders).entries()) {
  const tag = order === "1005" ? "no-refund" : "refund-due";
  const run = recorder.case(`t${i + 1}`, { input: { order }, tags: [tag] });
  const mock = (name, reply) => async (input) => {
    const output = reply(input);
    run.tool(name, input, output);
    return output;
  };
  run.finish({
    output: await refund(order, {
      orders_lookup: mock("orders_lookup", (input) => orders[input.order]),
      refunds_create: mock("refunds_create", () => ({ ok: true })),
    }),
  });
}
await recorder.writeFile(process.argv[2], { overwrite: true });
```

Record the exceptions too, even when the agent calls no tools at all. A run that isn't in the file can't be checked.

This agent follows a 30-day policy:

```js title="agent.mjs"
export async function refund(order, tools) {
  const found = await tools.orders_lookup({ order });
  if (found.days_since_delivery > 30) return "Sorry, this order is past the return date.";
  await tools.refunds_create({ charge_id: found.charge_id });
  return "Your refund is on its way.";
}
```

## 2. Save a rule for both kinds

```bash
node evals.mjs good.json
habaki protect --check-lookup --file good.json --selector-tag refund-due --forbid-tag no-refund --out review --approve
```

- `--selector-tag refund-due`: runs with this tag must do the refund.
- `--forbid-tag no-refund`: runs with this tag must not.

You still need at least four runs that must act. The exceptions don't count towards them.

If you leave out both options, Habaki sees that one run did nothing and refuses to guess:

<!-- exit 1 -->
```bash
habaki protect --check-lookup --file good.json --out review-all --approve
```

<!-- output -->
```text
Error: 1 of 5 runs never called the tool that the other 4 acted with, and nothing failed in them. If they were right not to act, pass the tags that say so, and habaki checks both kinds of run. If one of them should have acted, that is a bug to fix first. docs/tutorials/must-not-act.md shows how.
```

It can't know whether that run was right to stop. An agent that skips a refund by mistake leaves the same trace. In a terminal it names the run and offers the tags that tell the two kinds apart. Choose them only if you're sure that every run listed should have done nothing. If one should have acted, fix the agent and record again.

If your runs have no tags yet, add them in the test as in step 1. Don't delete the runs that did nothing: they're the ones that show when the agent starts to act on them.

## 3. Break it

Someone rewrites the agent and forgets the policy:

```js title="agent.mjs"
export async function refund(order, tools) {
  const found = await tools.orders_lookup({ order });
  await tools.refunds_create({ charge_id: found.charge_id });
  return "Your refund is on its way.";
}
```

<!-- exit 1 -->
```bash
node evals.mjs new.json
habaki check --contract review/contract.json --file new.json --offline --no-config
```

<!-- output -->
```text
✗ FAIL  1 of 5 runs had issues: 1 failed.
...
  ✗ case:t5  Called refunds_create when it should not act
...
      Fix: Guard refunds_create behind the branch condition and test that these cases make zero calls.
```

Every required refund still happened, so a check of those alone would have passed.

## Choosing the tags

- **Set tags in the test, not in the agent.** If the agent decides which runs are exceptions, a bug in the agent can hide itself.
- **Use `--forbid-excluded` to cover everything else.** It fails any run without the `--selector-tag` tag that does the action, so a forgotten tag can't let one through. Use it in place of `--forbid-tag`.
- **Only the protected action is forbidden.** A run that calls another tool passes, even a tool that no good run used. If a draft must not send an email either, and the rule is about refunds, test the email yourself or save a second rule for it.
