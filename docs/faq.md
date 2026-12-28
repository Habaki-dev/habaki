---
title: Frequently asked questions
nav: FAQ
description: Short answers about how Habaki works, what it costs to run, your data, and how it compares with evals.
order: 9
---

# Frequently asked questions

> **This page is about the next version, which isn't on npm yet.** Do you have 1.0.0-rc.2? Read [this page for your version](https://github.com/habaki-dev/habaki/blob/v1.0.0-rc.2/docs/faq.md).

## The basics

### What does Habaki do, in one sentence?

It learns which action your agent must take from a few good runs, then fails your build when a later run skips that action or repeats it. With an extra flag it also finds an ID that the agent didn't look up in that run.

### Does it notice every wrong ID?

No. It notices an ID that came from nowhere in the run, and, in a test case with exactly the same input, [another ID than in the saved good run](protect-design.md#compare-a-case-with-its-saved-good-run). If the agent looks up the wrong order and refunds that one, and there is no saved run to compare with, the run passes.

### Does it use a model to judge runs?

No. It compares recorded tool calls with a saved rule. The same runs and the same rule always give the same result, and there is no model bill for the check.

### Does it run my agent?

No. Your own tests run the agent. Habaki reads the recording. `habaki capture` starts the command you give it, and only that.

### How is this different from evals?

Most evals score an answer. Habaki checks whether an action happened. An agent can write "I've refunded your order" without making the refund, and that is the case Habaki is for. Use both.

### Why not write these checks by hand?

You can, and for one simple case it may be enough. Habaki helps when you want the rule taken from real runs, tested on a run it hasn't seen, and explained in the pull request. It also catches cases that are easy to forget, such as a write that started before the lookup finished.

### Which agents and frameworks work?

Any that can export tool calls with inputs, outputs and times. The [support matrix](support-matrix.md) lists the ones that were tested. [Getting traces in](traces/README.md) has a guide for each format.

### Is my workflow a fit?

Record at least four good runs and ask:

```bash
habaki protect --check-lookup --diagnose --file traces.jsonl
```

The workflow needs a lookup, then one write that uses the ID from the lookup. [Limits](limits.md#what-it-doesnt-fit) lists what doesn't fit.

## Using it

### How many runs do I need?

Four to make a rule: three to learn from and one to test it on. They must be about at least two different records. Each of them needs its own input, so use one run of each case. For checks, record every case that matters, and several runs of the important ones, because models vary.

### Can one rule cover two actions?

No. Make one rule for each action, each in its own folder, and check them together with `habaki check --dir`.

### Some of my runs should do nothing. Will they fail?

Keep those runs and tag them. `--selector-tag` says which runs must act, and `--forbid-tag` says which must not. See [When the agent must not act](tutorials/must-not-act.md).

### Why does a timeout fail the check?

Because the write may or may not have gone through. Habaki reports it as "can't tell" and fails, so that nobody mistakes it for a pass. `--allow-unverified` turns that into a warning. The exceptions are an ID from [an earlier lookup](protect-design.md#when-the-agent-looks-at-more-than-one-record), a write on [another record than the input names](protect-design.md#when-the-input-names-another-record), an ID that [nothing in the run shows](protect-design.md#when-the-lookup-only-repeats-the-id) and an earlier step that [gave no clear yes](protect-design.md#when-an-earlier-step-says-no). All of these still fail.

### Why did the check fail when every run passed?

With `--baseline`, Habaki also compares with the saved runs. Look for the line that starts with `Regression flags`, then find the code in [Regressions against the baseline](reference/results.md#regressions-against-the-baseline).

### When should I refresh the baseline, and when the rule?

Refresh the baseline when the test set or the accepted cost changes. Make a new rule only when the agent is meant to do something different. [When your agent is meant to change](tutorials/change-the-rule.md) covers both.

### Can I use it with Python?

Yes. Habaki is a command, so it works with traces from any language. The [Python and pytest tutorial](tutorials/python-pytest.md) shows how. The SDK is for TypeScript and JavaScript only.

### Which CI systems work?

Any that has Bash and Node.js 22 or later. [Run Habaki in CI](ci/README.md) uses one script for all of them, `review/ci.sh`, and has pages for GitHub Actions, GitLab, CircleCI, Jenkins and Azure Pipelines.

### Does it need a server or an account?

No. There is also a server that a team can run itself to see the results of many workflows in one place. It is a beta for pilot customers, with its own license, and it receives reports and never traces. It isn't in the npm package.

## Data and cost

### Does my data leave my computer?

No, except with two flags that say so: `scan --langfuse` fetches traces from Langfuse, and `schema-audit --mcp-url` asks a remote server for its tool list. There is no telemetry.

### Can I commit the files it makes?

Commit `contract.json`, `baseline.json` and `ci.sh`, after you have read them. Don't commit trace files. Habaki removes prompts and tool data from what it saves, but it can't recognize every private detail. See [What Habaki keeps out of its reports](redaction.md).

### What does it cost?

The command and the SDK are free, under the MIT license.

### Are the cost figures exact?

No. They multiply the tokens in your traces by list prices. [Set your own prices](reference/config.md#model-prices) if you have a discount. See [Cost per completion](cost-per-completion.md) for how the figure is worked out.

## Help

### Something is wrong. Where do I start?

[Troubleshooting](troubleshooting.md) lists common messages. `habaki <command> --help` lists every flag.

### Is the npm package called `habaki` this project?

Yes. A package with a name in front, such as `@somebody/habaki`, isn't ours. The [quickstart](quickstart.md) says how to install it.
