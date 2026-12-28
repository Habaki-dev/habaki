---
title: Fail a unit test when the agent skips a step
nav: In a unit test
description: Check recorded agent runs inside node:test or Vitest with assertContract, next to the tests you already have.
order: 3
---

# Fail a unit test when the agent skips a step

> **This page is about the next version, which isn't on npm yet.** Do you have 1.0.0-rc.2? Read [this page for your version](https://github.com/habaki-dev/habaki/blob/v1.0.0-rc.2/docs/tutorials/unit-test.md).

If your agent tests already run in Node.js, you can check the saved rule inside them. You get a normal failing test, and you don't have to run a second command.

Start in the folder where you installed Habaki in the [quickstart](../quickstart.md), and make a new one inside it. If you opened a new terminal, run the `export` line from the quickstart again first.

```bash
mkdir unit-test && cd unit-test
```

## 1. Put the runs in one place

Your test and your recording script need the same runs, so keep them in one file:

```js title="runs.mjs"
import { createTraceRecorder } from "habaki";
import { refund } from "./agent.mjs";

export const charges = { 1001: "ch_a81", 1002: "ch_b47", 1003: "ch_c12", 1004: "ch_d95" };

export async function recordRuns() {
  const recorder = createTraceRecorder();
  for (const [i, order] of Object.keys(charges).entries()) {
    const run = recorder.case(`t${i + 1}`, { input: { order } });
    const mock = (name, reply) => async (input) => {
      const output = reply(input);
      run.tool(name, input, output);
      return output;
    };
    const answer = await refund(order, {
      orders_lookup: mock("orders_lookup", (input) => ({ charge_id: charges[input.order] })),
      refunds_create: mock("refunds_create", () => ({ ok: true })),
    });
    run.finish({ output: answer });
  }
  return recorder;
}
```

```js title="agent.mjs"
export async function refund(order, tools) {
  const found = await tools.orders_lookup({ order });
  await tools.refunds_create({ charge_id: found.charge_id });
  return `Order ${order} has been refunded.`;
}
```

## 2. Save the rule once

```js title="record.mjs"
import { recordRuns } from "./runs.mjs";

const recorder = await recordRuns();
await recorder.writeFile("good.json", { overwrite: true });
```

```bash
node record.mjs
habaki protect --check-lookup --file good.json --out review --approve
```

Commit `review/`. Don't save the rule again on every test run, or a broken agent would write its own rule.

## 3. Check it in a test

`assertContract` takes the recorder and the path to the rule. It throws if any run breaks the rule or can't be judged.

```js title="agent.test.mjs"
import test from "node:test";
import { assertContract } from "habaki";
import { recordRuns } from "./runs.mjs";

test("every refund request ends in one refund on the right charge", async () => {
  await assertContract(await recordRuns(), "review/contract.json");
});
```

```bash
node --test
```

In Vitest, change the first line to `import { test } from "vitest"`. Nothing else changes.

## 4. See it fail

Make the agent stop early for one order:

```js title="agent.mjs"
export async function refund(order, tools) {
  const found = await tools.orders_lookup({ order });
  if (order === "1004") return `Order ${order} has been refunded.`;
  await tools.refunds_create({ charge_id: found.charge_id });
  return `Order ${order} has been refunded.`;
}
```

<!-- exit 1 -->
```bash
node --test
```

The test runner prints its own lines around this one:

<!-- output -->
```text
  ✗ case:t4  Stopped before refunds_create
      orders_lookup ✓ → refunds_create never called
      Fix: Check for an early return or missing tool dispatch after orders_lookup, and wait for the acknowledgement before reporting success.
```

The agent's answer still says the order was refunded, so a test of the answer alone would pass.

## Use the details of a failure

The error is a `HabakiContractError`. Its `caseDetails` list says which case failed and why:

```js title="details.mjs"
import { assertContract, HabakiContractError } from "habaki";
import { recordRuns } from "./runs.mjs";

try {
  await assertContract(await recordRuns(), "review/contract.json");
} catch (error) {
  if (!(error instanceof HabakiContractError)) throw error;
  for (const { caseLabel, status, reason, detail } of error.caseDetails) {
    if (status !== "succeeded") console.log({ caseLabel, status, reason, detail });
  }
}
```

```bash
node details.mjs
```

<!-- output -->
```text
{
  caseLabel: 'case:t4',
  status: 'failed',
  reason: 'outcome_missing',
  detail: 'Completed orders_lookup, then stopped without calling refunds_create.'
}
```

## Unit test or a separate step in CI?

`assertContract` checks the rule and nothing else. It doesn't compare cost, notice that a case has disappeared, or write a report for a pull request. If you delete a case from `runs.mjs`, this test still passes. The script in the [CI guides](../ci/README.md), `review/ci.sh`, also compares the runs with the saved baseline, and fails when a case is missing. A good split is the unit test while you work and that script in CI.
