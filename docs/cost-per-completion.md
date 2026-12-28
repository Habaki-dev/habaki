---
title: Cost per completed action
description: How Habaki works out what each completed action costs, when a rise fails the check, and when it refuses to compare.
order: 5
---

# Cost per completed action

> **This page is about the next version, which isn't on npm yet.** Do you have 1.0.0-rc.2? Read [this page for your version](https://github.com/habaki-dev/habaki/blob/v1.0.0-rc.2/docs/cost-per-completion.md).

Habaki divides the estimated model cost of **every run that had to act** by the number of runs that completed the action. Failed runs count towards the cost and not towards the completions, so an agent that skips its work never looks cheaper.

[Compare a new prompt or model](./tutorials/compare-models.md) shows it in use.

## Compare two versions

With a saved rule and baseline, `check` does it in one step:

<!-- not run: needs your own recording -->
```bash
habaki check --contract review/contract.json --baseline review/baseline.json --file new.json --offline --no-config --allow-performance-drift
```

You can also compare two reports. To try it, make a new folder inside the one where you installed Habaki in the [quickstart](./quickstart.md):

```bash
mkdir cost && cd cost
```

This makes a small example, in which the second version uses more tokens:

```js title="runs.mjs"
import { createTraceRecorder } from "habaki";

const [out, inputTokens] = process.argv.slice(2);
const recorder = createTraceRecorder();
for (let i = 1; i <= 4; i++) {
  recorder.case(`t${i}`, { input: { order: i }, model: "claude-sonnet-5-5", usage: { input: Number(inputTokens), output: 200 } })
    .tool("orders_lookup", { order: i }, { charge_id: `ch_${i}` })
    .tool("refunds_create", { charge_id: `ch_${i}` }, { ok: true })
    .finish();
}
await recorder.writeFile(out, { overwrite: true });
```

```bash
node runs.mjs before.json 4000
node runs.mjs after.json 8000
habaki protect --check-lookup --file before.json --out review --approve
habaki scan --contract review/contract.json --file before.json --offline --no-config --out before-report.json
habaki scan --contract review/contract.json --file after.json --offline --no-config --out after-report.json
```

<!-- exit 1 -->
```bash
habaki diff before-report.json after-report.json --fail-on-regression
```

<!-- output -->
```text
Verified completions 4/4 → 4/4
Cost per completion $0.01 → $0.02 (+80%)
Regression flags · cost_increase:+80%
```

## What fails the check

- The cost of each completed action rose by **20% or more**.
- A smaller share of runs completed the action, even if the total cost fell.
- A case from the baseline is missing.
- The total is over the limit you set with `--max-total-usd`. This counts every run in the file, and it also fails if the cost can't be worked out. It works without `--fail-on-regression`.

## When Habaki won't compare costs

Habaki says that the comparison was skipped, and why, if:

- a run has no token counts, or uses a model without a known price
- a run couldn't be judged, or no run completed the action
- cases were added, or some cases ran more often than before
- the rule, the file format or Habaki's own price list changed
- you set your own prices in a config file

The last one surprises people. Habaki shows the cost with your prices, but doesn't fail the check on a rise, because a saved report doesn't record which private prices were used.

If you repeat every case the same number of times, the result stays the same.

## Keep the cases comparable

Give each case its own tag, such as `case:late-order` or `case:t1`, and use the same tag for the same case every time. Never put customer details in a tag. Results show [names made of everyday words](reference/results.md#case-names) and hide the others. Without tags, Habaki can't know that two files hold the same cases.

If you saved the rule with `--config`, pass the same file to every `scan` and `check`.

These are estimates from token counts and list prices. They aren't your bill.
