# <picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/habaki-dev/habaki/main/docs/assets/logo-dark.svg"><img alt="Habaki" src="https://raw.githubusercontent.com/habaki-dev/habaki/main/docs/assets/logo-light.svg" width="280" height="60"></picture>

**Catch the action your AI agent skipped.**

Habaki is a free command-line tool that turns good AI agent runs into a CI check, so the build fails when a change makes your agent skip a required action or repeat it. If you ask for it, it also looks for an ID that the agent didn't look up in that run. It runs on your machine, with no account.

A support agent told a customer "All done! Your ticket is with the returns team." It never sent the ticket. No tool returned an error:

<!-- output of `habaki showcase` with "✗ case:t8" -->
```text
  ✗ case:t8  Stopped before tickets_route
      tickets_lookup ✓ → tickets_route never called
      Fix: Check for an early return or missing tool dispatch after tickets_lookup, and wait for the acknowledgement before reporting success.
```

The run is one of eight invented ones in the [demo](#see-the-demo).

[Install](#install) · [Where to start](#where-to-start) · [Catch a bug yourself](#catch-a-bug-yourself) · [Use it on your own agent](#use-it-on-your-own-agent) · [What it can't tell you](#what-it-cant-tell-you) · [Get help](#get-help) · [Have it set up with you](#have-it-set-up-with-you)

## Install

You need Node.js 22 or later, npm and Bash. Habaki is a pre-release.

```bash
mkdir try-habaki && cd try-habaki
npm init -y
npm install --save-dev habaki@1.0.0-rc.3
export PATH="$PWD/node_modules/.bin:$PATH"
```

The `export` line makes `habaki` work in this terminal until you close it. In your own project, skip the first two lines. Is it a Python project? Then run all four in a folder beside it, and work in your project from the same terminal.

The package is called `habaki`, with no name in front of it. Name the version when you install it, so that everybody in your project gets the same one.

## Where to start

Pick the line that fits.

| You have | Start with |
| --- | --- |
| An agent that sends traces to Langfuse, in TypeScript or Python | `habaki capture --out good.jsonl --langfuse -- <your command>`. No code to change. [Langfuse](./docs/traces/langfuse.md) |
| A Python agent with LangGraph or LangChain, and no traces yet | Three packages, no code to change. [LangGraph](./docs/traces/langgraph.md#record-the-agent-you-have) |
| An agent that might act twice when a reply is lost | `habaki drill --demo`, then [a test for yours](./docs/tutorials/lost-reply.md). It needs no traces |
| Another setup | [Getting traces in](./docs/traces/README.md) |
| No agent at hand, or ten minutes to look around | [The demo](#see-the-demo) and [an example to break yourself](#catch-a-bug-yourself) |

`drill` and `--langfuse` need 1.0.0-rc.2 or later, and so does the LangGraph way.

## See the demo

```bash
habaki showcase
```

It checks eight invented support tickets. Four runs are wrong although no tool returned an error, and two can't be judged from what was recorded. Then it checks the repaired agent. It works offline and changes none of your files.

## Catch a bug yourself

This takes about five minutes. The agent below looks up an order and refunds its charge. A real one would let a model choose the tools. Save it as `agent.mjs`:

```js title="agent.mjs"
export async function refund(order, tools) {
  const found = await tools.orders_lookup({ order });
  await tools.refunds_create({ charge_id: found.charge_id });
  return `Order ${order} has been refunded.`;
}
```

Save this as `evals.mjs`. It runs the agent on four orders with pretend tools and records every tool call:

```js title="evals.mjs"
import { createTraceRecorder } from "habaki";
import { refund } from "./agent.mjs";

const orders = {
  1001: { charge_id: "ch_a81", last_refund: null },
  1002: { charge_id: "ch_b47", last_refund: null },
  1003: { charge_id: "ch_c12", last_refund: null },
  1004: { charge_id: "ch_d95", last_refund: "failed" },
};

const recorder = createTraceRecorder();
for (const order in orders) {
  const run = recorder.case(`t${order}`, { input: { order } });
  const pretend = (name, reply) => async (input) => {
    run.tool(name, input, reply);
    return reply;
  };
  const answer = await refund(order, {
    orders_lookup: pretend("orders_lookup", orders[order]),
    refunds_create: pretend("refunds_create", { ok: true }),
  });
  run.finish({ output: answer });
  console.log(answer);
}
await recorder.writeFile(process.argv[2], { overwrite: true });
```

Record four good runs and let Habaki work out the rule:

```bash
node evals.mjs good.json
habaki protect --check-lookup --file good.json --approve
```

The rule is now in `review/`: look up the order, then make exactly one refund, with the charge ID from that lookup.

Now someone adds a line so that no order is refunded twice. Replace `agent.mjs` with:

```js title="agent.mjs"
export async function refund(order, tools) {
  const found = await tools.orders_lookup({ order });
  if (found.last_refund) return `Order ${order} has already been refunded.`;
  await tools.refunds_create({ charge_id: found.charge_id });
  return `Order ${order} has been refunded.`;
}
```

Run it again. Nothing fails, and every answer sounds right:

```bash
node evals.mjs new.json
```

<!-- output with "1004" -->
```text
Order 1001 has been refunded.
Order 1002 has been refunded.
Order 1003 has been refunded.
Order 1004 has already been refunded.
```

But the last refund for order 1004 had failed, so that customer never got the money. Habaki sees that the refund is missing:

<!-- exit 1 -->
```bash
habaki check --file new.json
```

<!-- output with "✗ case:t1004" -->
```text
  ✗ case:t1004  Stopped before refunds_create
      orders_lookup ✓ → refunds_create never called
      Fix: Check for an early return or missing tool dispatch after orders_lookup, and wait for the acknowledgement before reporting success.
```

The command exits with code 1, which is what fails a build. To fix the agent, skip the refund only when the last one worked. Replace `agent.mjs` once more:

```js title="agent.mjs"
export async function refund(order, tools) {
  const found = await tools.orders_lookup({ order });
  if (found.last_refund === "succeeded") return `Order ${order} has already been refunded.`;
  await tools.refunds_create({ charge_id: found.charge_id });
  return `Order ${order} has been refunded.`;
}
```

Then run the same two commands again, as you would after any change:

```bash
node evals.mjs new.json
habaki check --file new.json
```

<!-- output with "PASS" -->
```text
Order 1001 has been refunded.
Order 1002 has been refunded.
Order 1003 has been refunded.
Order 1004 has been refunded.
Using the rule in review/, compared with its baseline.
✓ PASS  All 4 runs passed.
Outcomes: 4 eligible, 4 succeeded, 0 failed, 0 unverified
Checked: new.json
```

The [quickstart](./docs/quickstart.md) goes through the same example more slowly.

## Use it on your own agent

Habaki suits an agent that looks something up and then changes something: refunds a charge, routes a ticket, posts an update. You need:

- a command that runs your agent on test cases with pretend tools, so nothing real is changed
- at least four good runs of the same workflow, on different records
- traces that hold every tool call with its full input, output, start time and end time

Install Habaki in your project as above. If your agent sends OpenTelemetry traces, put `habaki capture` in front of the command you already have. `npm run eval` stands for yours:

<!-- own agent -->
```bash
habaki capture --out good.jsonl --require-traces -- npm run eval
habaki protect --file good.jsonl
```

`protect` shows you the rule, what it checks and what it doesn't. Type `y` to save it.

This is the [plain rule](./docs/protect-design.md#the-plain-rule): the action runs exactly once, and its reply shows no failure. It fits almost any agent, but it doesn't see a wrong ID. Add `--id-seen-earlier` to find an ID that the agent made up, or `--check-lookup` for the stricter rule used in the example above. The stricter rule fits fewer agents and stops more runs that were right.

With `--check-lookup`, the reply also has to say that the action worked. Your tool may not answer `{"ok": true}`. If it says `{"status": "confirmed"}` or replies in a sentence, `protect` first asks which part of the reply means that the action worked. In a script or a pipe it can't ask, so it stops. Add `--show-names` there, and it prints a command for each choice.

If `capture` says that no traces arrived, your program may have ended before it sent them. [Troubleshooting](./docs/troubleshooting.md#0-traces-or-no-traces-arrived) has the fix.

Then change the prompt, model or code, record the same cases again and check them:

<!-- own agent -->
```bash
habaki capture --out new.jsonl --force --require-traces -- npm run eval
habaki check --file new.jsonl
```

`--force` replaces the last `new.jsonl`. `check` finds the rule in `review/`, and compares the runs with `review/baseline.json`. That also fails the check if a case is missing, fewer runs complete, or each completed action costs at least 20% more. For that, each run needs a tag that names its test case, such as `case:late-order`. The recorder adds it for you. Habaki shows the name when a case fails if it is made of everyday words. [Any other name](./docs/reference/results.md#case-names) could be a customer, so it shows as `Hidden case 1`.

Not sure your agent fits? This reads the recording, tells you, and saves nothing:

<!-- own agent -->
```bash
habaki protect --diagnose --file good.jsonl
```

**Frameworks.** Small agents built with the Vercel AI SDK, LangGraph, LangChain, LlamaIndex, CrewAI, PydanticAI and the OpenAI Agents SDK have been run with Habaki, using a scripted model and invented data. Some CrewAI setups don't record tool calls and don't work. [Supported frameworks](./docs/support-matrix.md) lists the versions, the setups and the results.

**Other ways in.** [Getting traces in](./docs/traces/README.md) has a guide for each setup, including the JavaScript recorder used above. Exports from LangSmith and Langfuse can be read too, but none from a real account has been tried yet. You can also [fail a unit test](./docs/tutorials/unit-test.md) in JavaScript or TypeScript.

## Run it in CI

Read the files in `review/` and commit them. One of them, `review/ci.sh`, is the script for CI: it runs your evals, checks them, and exits with code 1 when a run breaks the rule or can't be judged.

[Run Habaki in CI](./docs/ci/README.md) shows how to tell it which evals to run, with pages for [GitHub Actions](./docs/ci/github-actions.md), [GitLab](./docs/ci/gitlab.md), [CircleCI](./docs/ci/circleci.md), [Jenkins](./docs/ci/jenkins.md) and [Azure Pipelines](./docs/ci/azure-pipelines.md). Each page says how far it was tested. You can let the job report without blocking merges until you trust it.

## What it checks

The plain rule checks that the action was called exactly once and that its reply shows no failure. The rest of this list needs `--check-lookup`. In every run that has to act, the action:

- was called exactly once
- uses an ID returned by an earlier completed lookup in the same run. If the agent looked up other records after that one, the run's input has to name the record, or you [allow it](./docs/protect-design.md#when-the-agent-looks-at-more-than-one-record)
- got a reply that says it worked
- sends the same IDs as the saved good run, if you pass `--baseline` and it is a test case with the same name and exactly the same input

Every other field that was copied from a lookup in every good run has to match too, and so do IDs that were copied from a field of the run's input. An amount from the input may be less, but not more. If the action sends something that an earlier call made, such as an invoice, that call is held to the same rules. If an earlier step says no, such as a refused approval, and the agent acts anyway, the run fails. A call that leaves one of these fields out fails too. In these runs, a tool that the good runs never used fails the check too, unless it only reads or [worked on another record that the agent had opened](./docs/protect-design.md#when-a-run-uses-a-new-tool). Then you get a warning. In a run that must not act, only the action itself is forbidden. A timeout or an unclear reply counts as "can't tell", which also fails. [How protect works](./docs/protect-design.md) has the details, and [when the agent must not act](./docs/tutorials/must-not-act.md) covers drafts, spam and other exceptions.

No model is involved. The same runs and the same rule always give the same result.

## What it can't tell you

- **Whether it was the right action.** If your agent picks the queue itself and picks the wrong one, the rule passes it. In a test case that you run again with the same input, `--baseline` [compares it with the saved good run](./docs/protect-design.md#compare-a-case-with-its-saved-good-run) and prints a note when something differs. With `--strict-values` it fails. If a field had the same value in every good run, the preview names it, and for a short value [`--fixed-arg` holds it](./docs/protect-design.md#a-value-that-is-always-the-same).
- **Whether the agent skipped a safety step.** One rule covers one action. If the agent refunds without calling `request_approval` first, Habaki passes the refund. The preview names such tools and gives the command for a second rule.
- **Whether the lookup fetched the record the user meant.** If the agent looked up the wrong order and refunded that one, the IDs still match and the run passes. Habaki notices it only in a test case that you run again with exactly the same input, where `--baseline` compares the ID with the saved good run and prints a note.
- **Whether it picked the right search result.** If a lookup returns a list, any item in it passes, even when the agent chose the wrong one. Here too, `--baseline` notes it in a test case that you run again with the same input. Otherwise only mixing two items, such as the ID of one and the price of another, fails. If your good runs open an item first, the action has to be on the item that was opened.
- **Whether the change really happened.** Habaki reads the recorded reply. It doesn't ask the payment service.
- **Whether the answer is any good.** Use evals for that.
- **What the agent will do next time.** It judges only the runs you give it.

It doesn't fit agents that only read or chat, runs that correctly make the same change several times, or a supervisor agent that leaves the lookup and the action to a subagent. It doesn't watch or block a live agent.

Habaki is a pre-release, and no outside team is on record as having used it yet. [The full list of limits](./docs/limits.md) is worth reading before you rely on a pass.

## Your data

There is no account, no server and no telemetry. `showcase`, `protect` and `check` work with the network unplugged. Habaki contacts other machines only when you run `scan --langfuse` or `schema-audit --mcp-url`.

- **Recordings are raw.** The files that `habaki capture` and the recorder save can hold prompts, personal data and secrets. Don't commit them.
- **Read `review/` before you commit it.** Recorded values are left out, apart from simple ones such as `true` or `open`. So are field names that change from run to run. A field name that is the same in every run is kept, even if it's a customer's name. Names of test cases made of everyday words are kept too. The baseline also holds a plain hash of each test input, so use invented inputs. [What Habaki keeps out of its reports](./docs/redaction.md) explains all three.

## Documentation

| You want to | Read |
| --- | --- |
| Learn it step by step | [Quickstart](./docs/quickstart.md) and [tutorials](./docs/tutorials/README.md) |
| See six small agents with a hidden bug, and what a real model got wrong in three of them | [Examples](./examples/README.md) |
| Compare what each completed action costs | [Cost per completion](./docs/cost-per-completion.md) |
| Look up a command, setting, result or function | [Reference](./docs/reference/README.md) |
| Understand an error | [Troubleshooting](./docs/troubleshooting.md) |
| Move a project from 0.8, or see what changed | [Upgrade from 0.8](./docs/upgrading.md) and the [changelog](./CHANGELOG.md) |
| Get a short answer | [FAQ](./docs/faq.md) |

## Other tools

These come with Habaki. You don't need them for the check above.

- **`drill`** loses the reply of an action on purpose and says whether your agent then does it twice. See it with `habaki drill --demo`, then [try it on your agent](./docs/tutorials/lost-reply.md). It needs 1.0.0-rc.2 or later.
- **`scan`** reports on coding agent sessions on your computer, from Claude Code, Codex, Cursor and [others](./docs/traces/coding-agents.md). `habaki` on its own scans the last 14 days.
- **`locate`** finds the session and turn behind an error or a finding. `locate --actions --file traces.json` lists [runs worth reading](./docs/reference/commands.md#runs-worth-reading-before-you-have-a-rule) in a file you already have, before you have a rule. `--actions` needs 1.0.0-rc.2 or later.
- **`history`** compares saved snapshots of spend, tokens and tool use.
- **`schema-audit`** grades MCP, OpenAI or Anthropic tool definitions on size and safety hints.
- **`share`** makes a result card or badge from a saved check.
- **`blueprint`** turns a repeated workflow into starter code.
- **`mcp`** lets a coding agent call Habaki. Give your MCP client the full path that `command -v habaki` prints, with the argument `mcp`.

[Commands](./docs/reference/commands.md) covers every flag.

## Get help

- **Something doesn't work:** try [troubleshooting](./docs/troubleshooting.md), then [open an issue](https://github.com/habaki-dev/habaki/issues). Issues are public, so use invented data and never attach a real trace.
- **A security problem:** report it in private. [SECURITY.md](./SECURITY.md) says how.
- **Anything else:** [send an email](mailto:adam@inroad.agency). Habaki is made by one person, so a reply can take a few days.

## Have it set up with you

We're looking for our first design partners. In a 30-day pilot we set Habaki up on up to two of your agent workflows, replay one past incident against it, and write up what it caught and what it couldn't check. It costs $2,500, paid once.

You get all of it back if the check hasn't reported on a pull request in your CI by day 30, whatever the reason. Once it has, there's no refund unless we end the pilot early or send the written result more than 14 days late.

The fit check is free and comes first. Run `habaki protect --diagnose` on four or more good runs, then [email us the verdict it prints](mailto:adam@inroad.agency). Don't send the traces. If it says "needs flags", do what the line after "Next" says first, or ask us. If your workflow fits, we agree the scope in writing and send an invoice. If you don't use GitHub Actions, ask first.

The tool does the same checks without a pilot, and stays free.

## Contribute

[CONTRIBUTING.md](./CONTRIBUTING.md) explains how to report a problem, add a trace format or change the code. [SPEC.md](./SPEC.md) is the original plan, with a table of what was built.

## License

The command and the SDK are under the [MIT license](./LICENSE).
