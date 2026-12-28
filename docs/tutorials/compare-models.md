---
title: Compare a new prompt or model
nav: Compare prompts and models
description: Check that a cheaper model or an edited prompt still does the required action every time, and see what each completed action costs.
order: 5
---

# Compare a new prompt or model

> **This page is about the next version, which isn't on npm yet.** Do you have 1.0.0-rc.2? Read [this page for your version](https://github.com/habaki-dev/habaki/blob/v1.0.0-rc.2/docs/tutorials/compare-models.md).

A cheaper model can lower your bill and also skip the last step now and then. This tutorial compares two models on the same cases. You see whether every required action still happens, and what each completed one costs.

Start in the folder where you installed Habaki in the [quickstart](../quickstart.md), and make a new one inside it. If you opened a new terminal, run the `export` line from the quickstart again first.

```bash
mkdir compare-models && cd compare-models
```

## 1. Record the model, the tokens and several tries

Models don't answer the same way every time, so run each case more than once. Give each try its own case name, and keep the names the same from run to run.

This example doesn't call a model. The token counts are invented, and the code makes the second model skip one refund out of twelve. It says nothing about how either real model behaves.

```js title="evals.mjs"
import { createTraceRecorder } from "habaki";

const charges = { 1001: "ch_a81", 1002: "ch_b47", 1003: "ch_c12", 1004: "ch_d95" };
const [model, tries, out] = process.argv.slice(2);

let number = 0;
const recorder = createTraceRecorder();
for (let attempt = 1; attempt <= Number(tries); attempt++) {
  for (const order of Object.keys(charges)) {
    const run = recorder.case(`t${++number}`, {
      input: { order },
      model,
      usage: { input: 4200, output: 180 }, // Use the token counts your model returned.
    });
    run.tool("orders_lookup", { order }, { charge_id: charges[order] });
    const skips = model === "claude-haiku-5-5" && order === "1003" && attempt === 2 && !process.env.FIXED;
    if (!skips) run.tool("refunds_create", { charge_id: charges[order] }, { ok: true });
    run.finish();
  }
}
await recorder.writeFile(out, { overwrite: true });
```

If you use OpenTelemetry, Habaki reads the model and token counts from the usual attributes. See [OpenTelemetry](../traces/opentelemetry.md).

## 2. Save the current model's runs

`habaki protect` learns from different requests, so give it one try of each. Then replace the baseline with three tries of each:

```bash
node evals.mjs claude-sonnet-5-5 1 one-each.json
habaki protect --check-lookup --file one-each.json --out review --approve
node evals.mjs claude-sonnet-5-5 3 current.json
habaki rebaseline --contract review/contract.json --file current.json --out review/baseline.json --no-config --force
```

`habaki rebaseline` checks the runs against the rule first and refuses to save a baseline from broken ones.

## 3. Check the new model

<!-- exit 1 -->
```bash
node evals.mjs claude-haiku-5-5 3 new.json
habaki check --contract review/contract.json --baseline review/baseline.json --file new.json --offline --no-config --allow-performance-drift
```

<!-- output -->
```text
✗ FAIL  1 of 12 runs had issues: 1 failed.
...
  ✗ case:t7  Stopped before refunds_create
      orders_lookup ✓ → refunds_create never called
...
Verified completions 12/12 → 11/12
Cost per completion $0.01 → $0.0006
Regression flags · completion_rate_dropped
```

The new model is much cheaper, but one try in twelve skipped the refund. With one try per case you could easily have missed it.

## 4. Fix the prompt and check again

Setting `FIXED` stands in for your prompt change:

```bash
FIXED=1 node evals.mjs claude-haiku-5-5 3 fixed.json
habaki check --contract review/contract.json --baseline review/baseline.json --file fixed.json --offline --no-config --allow-performance-drift
```

<!-- output -->
```text
✓ PASS  All 12 runs passed.
...
Verified completions 12/12 → 12/12
Cost per completion $0.01 → $0.0005 (-95%)
```

"Cost per completion" is the cost of all tries, including failed ones, divided by the number of completed actions. If it rises by 20% or more, the check fails, even when every action happened.

## What the cost figures leave out

- **Prices are estimates.** Habaki has a built-in price list, which may not match your contract with the provider. Prices you set in a config file change the figures shown, but then Habaki doesn't fail the check on a cost rise.
- **Token counts must be recorded for every run.** If some are missing, Habaki says the comparison was skipped.
- **Only model tokens count.** Tool, hosting and support costs aren't included.
- **Twelve good tries don't prove the model never skips a step.** They show it didn't on these cases. Use more tries for actions that matter most.

[Cost per completed action](../cost-per-completion.md) has the exact rules.
