---
title: Troubleshooting
description: Common Habaki error messages and surprising results, with the cause and the fix.
order: 8
---

# Troubleshooting

Search this page for the message you see. For a code with underscores, such as `outcome_missing`, see [Results and reasons](reference/results.md).

## Installing

### `habaki: command not found`

If you installed Habaki in a project, run it with `npx --no-install habaki`, or from an npm script, or add the folder to your path:

```bash
export PATH="$PWD/node_modules/.bin:$PATH"
```

`--no-install` matters. Without it, and without a local install, npm downloads whatever is published as `habaki` at that moment, and not the version that your project uses.

### It fails on an older Node.js

Habaki needs Node.js 22 or later. Check with `node --version`.

## Recording runs

### `0 traces` or `No traces arrived`

`capture` started your program, but the program sent nothing. The usual reasons:

- **It ended before its traces were sent.** Most OpenTelemetry setups send every few seconds. Flush before the program ends: `provider.force_flush()` in Python, `await provider.forceFlush()` in Node.js.
- **It sends its traces to Langfuse.** Run the same command with [`--langfuse`](traces/langfuse.md).
- **Tracing isn't turned on,** or the exporter has a fixed address. It must use `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, which `capture` sets.
- **It exports over gRPC.** Use the OTLP exporter for HTTP.

In CI, add `--require-traces`, so that an empty recording fails.

### `Command not found`, from `capture`

Put your command after `--`, and check that it runs without `capture`. On Windows, start it through `cmd /c`.

### Tool calls are missing, or have no input or output

Many frameworks don't record tool data until you turn it on. Find yours in [Getting traces in](traces/README.md).

## Reading files

### `Could not find Claude Code sessions`

You named one agent, and its folder isn't where Habaki looked. The same message exists for the other agents. Pass the folder with `--sessions-dir`, or set the agent's [variable](reference/config.md#environment-variables). `habaki doctor` shows which agents it finds.

### `Unsupported trace file format`

The file isn't a trace export. Common causes:

- It is a report, a rule or a baseline that Habaki wrote. Pass the original runs.
- It came from OpenTelemetry's `ConsoleSpanExporter`, which prints a debugging format. Use `habaki capture` instead.

### `Invalid JSON or JSONL syntax`

The file is cut short or has something else in it, such as log lines. The message gives the line, and the file when you passed a folder. In JSONL, each line must be one whole JSON object.

### `--file is too large`

Node.js can't load one file over about 512 MB as text. Split it into several files, keep each run in one file, and pass the folder that holds them. `protect` takes one file only, so give it fewer runs.

### `Invalid settings in --config` or `Invalid settings in local habaki.config.json`

A value in the file is wrong. The message says which setting. It shows `<name>` in place of a tool or model name. The usual ones: `version` isn't `1`, `sideEffect` isn't `read_only`, `mutating` or `unknown`, or a site in `allowedOrigins` has no `https://`. Compare it with [Configuration](reference/config.md). To run without the file, pass `--no-config`.

### A setting in `habaki.config.json` does nothing

- Check the spelling. Habaki warns about a key it doesn't know. `habaki doctor` shows the same warning.
- `protect` and `assertContract` don't load the file by themselves. Pass `--config`, or `config` in the SDK.
- The command must run in the folder that holds the file.

## Making a rule

### `needs at least 4 good runs`

Record more good runs, or pass the last one on its own with `--holdout`.

If you did run several cases and Habaki counts one, they are all in one trace. The usual cause is one span around the whole test suite. Start a new trace for each case instead, by moving that span inside the loop over the cases.

### `Two of the good runs have the same`

Two runs share a trace ID, a `case:` tag or an input. `--diagnose` calls this `two runs repeat the same case`. Habaki holds some runs back to test the rule on, and a repeat of a run that it learned from would prove nothing. With `--holdout`, it compares the runs in both files.

- **You recorded each case several times.** Learn the rule from one run of each. `check` and `rebaseline` take as many runs of a case as you like. [Compare two models](tutorials/compare-models.md) shows both.
- **Your agent always gets the same instruction,** such as "empty the inbox". The runs still differ in something, for example whose inbox it was. Record that as a field of the input: `{"message": "Empty the inbox", "inbox": "test-1"}`.

### `has tool calls but not their inputs or outputs`, or `have no input or no reply`

Your tracing setup leaves out tool data. Turn content capture on and record again. In PydanticAI that is `InstrumentationSettings(include_content=True)`.

### `failed or had a call that failed`

In the runs that the message names, a tool that isn't a lookup replied with an error that may hide a change, or the whole run failed. Look at what happened, and record those runs again. A failed lookup is fine, and so is a call that the tool [clearly turned down](protect-design.md#when-a-good-run-has-a-call-that-failed). If you didn't name the action, add `--require-outcome`, because Habaki can leave out more failed calls then.

### `act on the same record`

Every run is about the same customer, order or line, so an agent that always sends one fixed ID would pass too. Give your test cases at least two different records. If your test system has only one, add a second.

### `cut long texts`

Your tracing setup records only the start of long texts. The ID may be in the part that is missing, or two different inputs may look the same. Raise the limit in the tracing setup, or have it record the full text, and record the runs again. The runs you have can't be repaired.

If the setup doesn't mark what it cut, Habaki goes by the length: at least three different texts that stop at the same round length, or one that also ends in dots. That is a guess, so the message says "seems to".

### `needs flags`

Your workflow fits, but Habaki found more than one possible rule, or runs that didn't act. Copy the command it prints, and check that each flag it added is true for your workflow.

### `never called the tool that the other ... acted with`

Some of your good runs did nothing, or looked something up and then stopped. Habaki can't tell a run that was right to stop from one that skipped the action by mistake, so it doesn't guess. Run `protect` without `--diagnose` in a terminal to see which runs they are. If the message says that a tool replied with an error, look at that run first, because the agent may have stopped for that reason. Then:

- **They were right.** Keep them. Have your test tag every case with what should happen, and pass the tags with `--selector-tag` and `--forbid-tag`. [When the agent must not act](tutorials/must-not-act.md) shows how.
- **They are already recorded.** You can [add the tags to a file from Phoenix](traces/openinference.md#sort-runs-that-are-already-recorded).
- **They are single tool calls.** They may be [pieces of one run](#a-run-is-stored-in-pieces).
- **One should have acted.** That is the bug Habaki is for. Fix the agent and record the runs again.

### A run is stored in pieces

One run of the agent shows up as many, and most of them are a single tool call. `protect` then says that some runs `are single tool calls with nothing around them`. `check` reports each piece as a run that stopped early.

This happens when a call loses its link to the run, for example in a thread. Each call then becomes a trace of its own. Habaki doesn't put the pieces together, because nothing certain says which ones belong to one run.

1. **Fix the recording.** Open one span around the whole run. In Python, hand its context to each thread: `pool.submit(copy_context().run, orders_lookup, order)`, with `copy_context` from `contextvars`. Then record the run again.
2. **Leave the pieces out of your good runs.** With Phoenix, [save only the runs that have the agent's span](traces/openinference.md#only-one-agents-runs), or give the pieces no tag and use `--selector-tag`.
3. **Don't leave them out of a check.** A second refund could be in one of them, and a check of the other runs would pass. Check the whole file. If you use tags, learn the rule with `--forbid-excluded`, which fails any untagged run that does the action.

### `The action runs more than once`

If your agent did the work once and the file has it twice, two parts of your tracing setup record the same call. A framework's plugin and your own wrapper around the tool may both do that. Turn one of them off, or take its records out of the file before you give it to Habaki.

Habaki doesn't guess here. Two records side by side, with other names or inputs, look the same as two real calls. If it dropped one, it could hide a second refund.

### `different jobs`

The runs act with different tools, or with a tool whose name doesn't say whether it acts. If all of them take the same action once, name it with `--require-outcome`. Otherwise make [one rule for each job](./protect-design.md#several-workflows).

### `A tool's name looks private`

Habaki shows a tool name only when it uses a to z, digits and `_ . : -`, has 128 characters or fewer, and doesn't look like a secret or an ID. Any other name appears as `redacted_tool_...`. Give the tool a safe name in `habaki.config.json`:

```json
{ "version": 1, "toolAliases": { "поиск заказа": "find_order" } }
```

`scan` and `check` read that file by themselves. Pass it to `protect` with `--config habaki.config.json`.

### Another reason

[Why runs don't fit](reference/results.md#why-runs-dont-fit) lists every one.

### `Preview only. Nothing saved`

There was no terminal to ask in. Read the rule, then run the command again with `--approve`.

### `The folder for the rule already exists`

`protect` never replaces a saved rule. Pick a new folder and compare the two.

## Checking runs

### `Nothing was checked`

The file has no runs, or none that this rule covers. The message says which. If it names a tag, compare the tags it found with `selector.tagsAny` in `contract.json`. This always fails, so that an empty test run can't pass.

### `The rules passed, but the runs are worse than the baseline`

You passed `--baseline`, and something got worse than the saved runs. The line `Regression flags` says what. The most common one is `evaluation_cases_missing`: the baseline has cases that this file doesn't. Run the whole set, or [refresh the baseline](reference/commands.md#rebaseline) if you removed cases on purpose.

### It fails now and then because a tool was slow

Add `--allow-performance-drift`. Real failures, errors and cost still count.

### One entry for many runs

When four or more runs have the same problem and the same advice, the terminal and the pull request comment show them once, such as `10 runs  Stopped before refunds_create`, with the names of the cases below or beside it. `--format json` still has one entry for each run.

### `Can't tell: ... got "phone" in another form`

The value is written in another form than in the lookup's reply or the input, and Habaki can't tell whether both mean the same. The message names the two forms, such as a time with and without its time zone. Have the agent send the value as it got it, or convert it in the tool's own code after the call is recorded. [Values written another way](protect-design.md#values-written-another-way) lists what counts as the same.

If the message starts with "replied with an error", read the tool's reply first. The agent may have mistyped the ID, and the service turned it down. The result stays "can't tell", which fails the check.

### `Called unexpected tool`

The agent used a tool that wasn't in the good runs, and it may have [changed the record in your rule](protect-design.md#when-a-run-uses-a-new-tool). If it only reads, mark it as `read_only` and `verified` in `review/habaki.config.json`, and pass that file to `check`. `ci.sh` finds it there. If it changes something, make a new rule. [When your agent is meant to change](tutorials/change-the-rule.md) shows both.

### `Can't tell: got string "true"`

The tool returned the text `"true"` where `true` was expected. Change the tool, or the code that records it. Habaki doesn't guess what a piece of text means.

### `started 1 ms before lookup finished`, but the order was right

The number varies. Look at the start and end times in the export: the write started before the lookup's end time. If your code sets the times itself, record them when each call really starts and ends. Overlaps under 1 ms that come from the JavaScript SDK's rounding are already allowed. With the SDK, `.tool()` makes up times unless you pass them.

### `got the wrong "queue"`, or another field that isn't the ID

That field was copied from the lookup in every good run, so the rule checks it too. If a different value can be right, such as the amount of a partial refund, learn the rule again with a good run that has one. The rule then no longer checks that field, and nothing else will. If the value is right and only written another way, such as a phone number with spaces, the run passes or the result says ["can't tell"](protect-design.md#values-written-another-way). To learn again, put that run in `--file` and pass other good runs with `--holdout`, because with one file Habaki holds back the newest runs and learns only from the rest. The preview then lists the field under "Not checked".

### `Repeated … in a loop`

The agent made the same call with the same input more often than the rule allows. Add a stop condition. If the call was right, the result names a setting that allows it.

A status check, such as `deploy_status`, may run [as often as it takes](protect-design.md#when-the-agent-waits-for-a-job) until it says that the job is done. It still fails if it goes on after that, or if the reply never changes.

A [lookup](protect-design.md#which-tools-count-as-lookups) that runs too often only gives a warning, up to 10 times. A rule made with `--strict` or with 1.0.0-rc.1 lets it run twice, and then the rest of this paragraph applies. Before the action, the second reply has to be the same as the first. After it, the reply may have changed, so an agent can [read the record again to check its work](protect-design.md#when-a-lookup-runs-twice). If the tool only reads and Habaki doesn't know it, or its reply changes before the action, mark it in `habaki.config.json` and pass `--config habaki.config.json` in place of `--no-config`:

```json
{ "version": 1, "tools": { "query_db": { "sideEffect": "read_only", "verified": true } } }
```

You don't need to learn the rule again.

The setting doesn't allow a tool to repeat for ever. If the same reply can rightly come back more than twice, raise [`maxExactRepeats`](reference/contract.md#tools) for that tool in `contract.json`.

### `Didn't wait until … said that the work was done`

The good runs waited for a job before the action. This run acted while the last status check still said something else, or it never asked. If the job failed, the agent should have stopped. If the state in this run is fine too, such as `skipped`, or if a run may act without asking, add a good run that shows it and learn the rule again. You can also change [`waits`](reference/contract.md#waits) in `contract.json` by hand.

If the job had already ended badly, the result says `Called … although … replied status: "failed"` instead.

`Asked … about another job` means that the status check got another ID than the job that this run started.

### `Retried an unsafe tool after an error`

A call failed and the agent made it again. For a write that is a real risk, because the first call may have gone through. If the tool only reads, mark it as shown above. Lookups that Habaki recognizes may be tried again twice, and so may a tool that [only asks for approval](protect-design.md#asking-again-after-a-timeout), such as `request_approval`.

If the tool does change something and a second call still does no harm, the result prints another setting, [`safeToRetry`](reference/contract.md#tools) in `contract.json`. Use it for example if the service recognizes the second call by an idempotency key.

### `Can't tell: … used an earlier lookup`

The agent looked at more than one record and acted on one that wasn't the latest. The trace doesn't show whether that was the right one. Read the run. If it is right, [name the record in the run's input or allow older lookups](protect-design.md#when-the-agent-looks-at-more-than-one-record). `--allow-unverified` doesn't let it through, because nothing is missing from the recording.

### `Can't tell: … acted on another record than the input names`

The run's input names one record. The agent looked that up, then looked up another and acted on the other one. Read the run first, because it may be a real mistake. If it is right, for example because the second order replaced the first, [add that record to the run's input](protect-design.md#when-the-input-names-another-record). `--allow-unverified` doesn't let it through.

### `Can't tell: nothing shows where …'s ID came from`

The lookup only repeats the ID that the agent gave it, and that ID isn't in the run's input, in the system prompt and messages recorded for the model, or in any earlier reply. The agent may have made it up, so read the run. If the ID is right, [record where the agent got it](protect-design.md#when-the-lookup-only-repeats-the-id), such as the user's message or the reply of another tool. If your good runs don't show it either, learn the rule again. Habaki then accepts such an ID and says in the preview that a made-up one passes. `--allow-unverified` doesn't let it through.

### `This contract has format`, or `Invalid behavioral contract`

The rule was made with a newer Habaki than the one that checks it, for example because CI has an older version. An old version refuses the file, because it would skip a check that it doesn't know. Use the same version in both places. Versions before 1.0 only say `Invalid behavioral contract in --contract`. [Upgrade from 0.8](upgrading.md) lists what else to change.

### `Contract requires allowedOrigins`

The rule was made with a policy that limits where a tool may connect. The rule leaves the list out, because it can name private hosts. Pass the same policy with `--config`.

### `Safety policy blocked`, or `The safety checks stop a call`

A tool call matched a high-severity [security finding](reference/results.md#security-findings). `check` says the first and `protect` the second. Run `protect` in a terminal to see which tool, which run and which call it was, and read that call.

If it is wrong, fix the agent. If it is right for your agent, accept that kind of call for that tool when you learn the rule:

```sh
habaki protect --file good.jsonl --out ./review --accept-call bash=shell-operators
```

| What the tool did | Accept it with |
| --- | --- |
| Ran a shell command that joins commands, or uses a pipe, a variable or a redirect, such as `cd web && npm test` | `TOOL=shell-operators` |
| Called this computer, such as `http://localhost:3000` | `TOOL=localhost` |
| Called a private address, such as `http://10.0.0.5` | `TOOL=private-network` |
| Used a path with `..` | `TOOL=parent-path` |

The preview shows what you accept, the rule file holds it, and every check result repeats it. No config file or environment variable can switch it on. To add it to a rule you already have, put [`acceptedCalls`](reference/contract.md#tools) on the tool in `contract.json`.

**What you give up:** Habaki no longer judges what such a call of that tool does. With joined commands accepted, `cd infra && terraform destroy` passes.

These always fail, whatever you accept:

- Common destructive commands, such as `rm -rf /`, `rm -rf ~` or `mkfs`. This is a short list, not every dangerous command.
- A download or encoded text that is run at once, such as `curl … | sh`, and a shell opened to another computer.
- Credential files, such as `.env`, `~/.ssh` and `~/.aws/credentials`, and system folders, such as `/etc`.
- Addresses of cloud metadata services, such as `169.254.169.254`.
- Secrets passed from one tool to another, addresses with a login in them, and `file:` addresses.
- A shell call whose command isn't in the recording.

If a good run has one of these, there is no setting for it. Leave that run out, or give that step a tool of its own that doesn't take a free command. [What Habaki can't see in a command](limits.md#what-a-pass-doesnt-prove) is on the limits page.

### `--success-equals can't be`

A saved rule doesn't hold values that look like IDs or secrets. A status word in capitals that isn't common English can look like a Slack ID, which is a letter and at least seven more capitals or digits. Common ones, such as `COMPLETED`, are known. For another one, use `--success-path '$.status' --success-text WORD`.

## Cost and budgets

### The cost shows `n/a`

The traces have no token counts, or Habaki has no price for the model. Export usage with each model call, or [add a price](reference/config.md#model-prices).

### `total_budget_unverified`

You set `--max-total-usd`, but some runs have no usage or price. Habaki fails instead of guessing.

## CI

### `Evaluation or report unavailable`

`ci.sh` stopped before it had a result. The line says at which step. Details are in `.habaki/ci-error.log` on the machine that ran it. That file can contain trace data, so don't upload it.

- **`finding habaki`**: install Habaki in the project, or commit its package file in `vendor/`.
- **`mock evaluation`**: your `run-evals` script is missing, isn't executable, or failed. [Run Habaki in CI](ci/README.md#start-your-evals) shows what it should look like.
- **`mock export`**: `run-evals` finished, but wrote nothing to the file it was given.
- **`habaki check and scan`**: Habaki couldn't read the traces or the rule, or the `habaki` command on that machine is another program with the same name.

## Still stuck?

Try the same command on built-in data with `habaki showcase` or `habaki protect --demo`. If that works, the problem is in the export, and `habaki protect --diagnose` usually names it.

When you report a problem, include the output of `habaki --version`, the command and the message. Don't attach a real trace. Write to adam@inroad.agency.
