---
title: When your agent is meant to change
nav: Intended changes
description: Add a test case, a tool or a new required action without weakening the check, and get the change reviewed.
order: 6
---

# When your agent is meant to change

> **This page is about the next version, which isn't on npm yet.** Do you have 1.0.0-rc.2? Read [this page for your version](https://github.com/habaki-dev/habaki/blob/v1.0.0-rc.2/docs/tutorials/change-the-rule.md).

A saved rule describes how the agent works today. When you change the agent on purpose, the check may fail, and you have to update what's saved. This page shows the smallest update for each kind of change.

| What changed | What to do |
| --- | --- |
| New prompt or model, same tools | Nothing. If the check fails, it found a problem |
| You added or removed test cases | [Refresh the baseline](#you-added-or-removed-test-cases) |
| The agent calls a new tool that only reads | [Usually nothing. If the check fails, list it as read-only](#the-agent-uses-a-new-tool-that-only-reads) |
| The agent calls a new tool that changes something | [Save a new rule](#the-required-steps-changed) |
| The required action or its lookup changed | [Save a new rule](#the-required-steps-changed) |

Everything below is in `review/`, so each update shows up in a pull request. Ask whoever owns the workflow to review changes there. A changed rule deserves the same care as a changed test.

To try the examples, start in the folder where you installed Habaki in the [quickstart](../quickstart.md), and make a new one inside it. If you opened a new terminal, run the `export` line from the quickstart again first.

```bash
mkdir change-the-rule && cd change-the-rule
```

They use this script. It takes a file name, the number of cases and any extra tools:

```js title="evals.mjs"
import { createTraceRecorder } from "habaki";

const [out, cases, ...extra] = process.argv.slice(2);
const recorder = createTraceRecorder();
for (let i = 1; i <= Number(cases); i++) {
  const run = recorder.case(`t${i}`, { input: { order: i } });
  run.tool("orders_lookup", { order: i }, { charge_id: `ch_${i}` });
  for (const tool of ["policy_lookup", "policy_page"]) {
    if (extra.includes(tool)) run.tool(tool, { order: i }, { return_days: 30 });
  }
  run.tool("refunds_create", { charge_id: `ch_${i}` }, { ok: true });
  if (extra.includes("email_send")) run.tool("email_send", { order: i }, { sent: true });
  run.finish();
}
await recorder.writeFile(out, { overwrite: true });
```

```bash
node evals.mjs good.json 4
habaki protect --check-lookup --file good.json --out review --approve
```

## You added or removed test cases

New cases are checked against the rule straight away, and extra cases don't fail anything. But Habaki won't notice if a new case later disappears until you add it to the baseline:

```bash
node evals.mjs six.json 6
habaki rebaseline --contract review/contract.json --file six.json --out review/baseline.json --no-config --force
```

The rule stays the same. If any run breaks it, `rebaseline` stops and leaves the old baseline in place.

If a case goes missing after that, the check fails:

<!-- exit 1 -->
```bash
node evals.mjs four.json 4
habaki check --contract review/contract.json --baseline review/baseline.json --file four.json --offline --no-config --allow-performance-drift
```

<!-- output -->
```text
Regression flags · evaluation_cases_missing
```

If you removed the cases on purpose, run `rebaseline` again.

## The agent uses a new tool that only reads

If the name says that the tool reads, the check passes with a warning:

```bash
node evals.mjs policy.json 6 policy_lookup
habaki check --contract review/contract.json --baseline review/baseline.json --file policy.json --offline --no-config --allow-performance-drift
```

<!-- output -->
```text
  ! 6 times: New tool "policy_lookup": the good runs never used it. By its name it only reads. (new_optional_tool)
```

Habaki goes by the name, so read the warning. A tool called `policy_lookup` that changes something would get the same one.

If the name doesn't say what the tool does, the check fails:

<!-- exit 1 -->
```bash
node evals.mjs policy.json 6 policy_page
habaki check --contract review/contract.json --baseline review/baseline.json --file policy.json --offline --no-config --allow-performance-drift
```

<!-- output -->
```text
  ✗ 6 runs  Called unexpected tool policy_page
      case:t1, case:t2, case:t3, case:t4, case:t5, case:t6
```

If you know the tool only reads, say so in a config file next to the rule:

```json title="review/habaki.config.json"
{
  "version": 1,
  "tools": {
    "policy_page": { "sideEffect": "read_only", "verified": true }
  }
}
```

`"verified": true` means a person has confirmed it. Pass the file with `--config review/habaki.config.json` in place of `--no-config`:

```bash
habaki check --contract review/contract.json --baseline review/baseline.json --file policy.json --offline --config review/habaki.config.json --allow-performance-drift
```

The check now passes and mentions the new tool as a warning.

`review/ci.sh` finds the file there by itself. Commit it with the rule. If you gave `habaki protect` a config file, add the tool to that one instead.

## The required steps changed

A new tool that changes the record in your rule, or deletes something, fails the check. A new tool that changes [another record that the agent had opened](../protect-design.md#when-a-run-uses-a-new-tool) only gives a warning, so look at those too.

If the agent has a new tool that changes something, or a different action is now required, save a new rule from new good runs. Habaki never overwrites a saved rule, so write it to a new folder and compare:

```bash
node evals.mjs email.json 6 email_send
habaki protect --check-lookup --file email.json --out review-new --require-outcome refunds_create --approve
```

```bash
diff review/contract.json review-new/contract.json || true
```

Here the new tool, `email_send`, is the difference that matters. `generatedAt`, `contractId` and `clusterId` change every time the steps change, so ignore those. If anything else differs, find out why before you go on. When you're happy, replace the old folder:

```bash
cp review/ci.sh review/habaki.config.json review-new/
mv review review-old
mv review-new review
```

The first line keeps your edits to `ci.sh` and your config file. Leave out the second name if you have none. Commit `review/` and delete `review-old/`.

`--require-outcome` names the action the rule is about. You need it when several tools could be that action. A rule covers one action. To require the refund and the email, save two rules in two folders and check both.

## What not to do

- **Don't save a new rule because the check failed and you're in a hurry.** If the runs are broken, the new rule may describe the broken behaviour.
- **Don't run `habaki protect` in CI.** CI should check against the rule a person approved.
- **Avoid `--allow-new-tools`.** It lets any new tool through with a warning, including tools that change the same record. If you want the opposite, save the rule with `--check-lookup --strict`: then every new tool fails.
