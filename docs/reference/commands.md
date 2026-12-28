---
title: Command reference
nav: Commands
description: Every Habaki command, flag, file and exit code.
order: 2
---

# Command reference

> **This page is about the next version, which isn't on npm yet.** Do you have 1.0.0-rc.2? Read [this page for your version](https://github.com/habaki-dev/habaki/blob/v1.0.0-rc.2/docs/reference/commands.md).

Every `habaki` command, what it reads, what it writes, every flag and every exit code. For the meaning of a result, see [Results and reasons](results.md). For files you pass in, see [Configuration](config.md).

You need Node.js 22 or later. `habaki <command> --help` prints a shorter version of each section below.

| To do this | Use |
| --- | --- |
| Turn known-good runs into a test | [`protect`](#protect) |
| Check new runs against that test | [`check`](#check) |
| Record runs from any OpenTelemetry-instrumented program | [`capture`](#capture) |
| Lose a reply on purpose and see whether the agent acts twice | [`drill`](#drill) |
| Refresh the saved cost and speed numbers | [`rebaseline`](#rebaseline) |
| See it work on sample data | [`showcase`](#showcase), [`demo`](#demo) |
| Look at what your agents did | [`scan`](#scan), [`html`](#html), [`inspect`](#inspect), [`locate`](#locate), [`history`](#history), [`diff`](#diff) |
| Write or generate files | [`init`](#init), [`contract`](#contract), [`blueprint`](#blueprint), [`share`](#share), [`compliance`](#compliance) |
| Check tool definitions or your setup | [`schema-audit`](#schema-audit), [`doctor`](#doctor) |
| Let a coding agent call Habaki | [`mcp`](#mcp) |

## Rules that hold for every command

**Exit codes.** `0` means the command did its job and, for a check, that everything passed. `1` means a check failed, Habaki couldn't tell, or the command couldn't run. `capture` is the exception: it returns the exit code of the program it ran. In `scan`, `check`, `locate` and `schema-audit`, a flag with an empty value, such as an unset variable in a script, stops the command with `1`.

**Errors.** When a command can't run, the reason goes to standard error. Results go to standard output. In a terminal, `check`, `protect`, `showcase` and errors wrap to the width of the window. In a pipe or a file, lines aren't wrapped.

**Files it writes.** Rules, baselines, reports, pages, cards, recordings, generated code and the settings file from `init` are readable only by you (mode `0600`). Habaki won't write any of them through a symbolic link. The descriptions below say when a command refuses to replace a file. **Otherwise it replaces it**, so check the name you give `--out`.

**Network.** Only two things use the network: `scan --langfuse` and `schema-audit --mcp-url`. Everything else reads local files. A program that you start through `capture` or `schema-audit --mcp-cmd` can still use the network itself.

**Help and version.** Every command takes `--help`. `habaki help`, `habaki help <command>`, `habaki version`, `habaki --version` and `habaki -v` also work.

**Color.** Set `NO_COLOR=1`, or pass `--no-color` where a command lists it.

**No command.** `habaki` alone scans the last 14 days of coding-agent sessions on this computer, the same as `habaki scan`. In a terminal it then offers a menu. Flags without a command, such as `habaki --since 7d`, go to `scan`.

### Time windows

`--since` takes a number and a unit, `s`, `m` (minutes), `h`, `d` or `w`, such as `48h` or `14d`. It also takes an ISO-8601 date such as `2026-12-01`. Anything else stops the command.

### Local session flags

`scan`, `check` and `locate` can read the session files that coding agents leave on your computer. Pick one source.

| Flag | What it reads |
| --- | --- |
| `--local` | Every supported agent it finds |
| `--agents <list>` | Only these agents. With `check`, add `--local` too: `claude-code`, `codex`, `factory-droid`, `antigravity`, `gemini-cli`, `opencode`, `cursor` |
| `--claude-code`, `--codex`, `--factory-droid`, `--droid`, `--antigravity`, `--gemini-cli`, `--opencode`, `--cursor` | One agent. `--droid` is short for `--factory-droid` |
| `--sessions-dir <path>` | With one agent, another profile folder, sessions folder or single session file |
| `--since <window>` | Only sessions in this [time window](#time-windows) |
| `--limit <n>` | At most this many sessions |
| `--match <text>` | Only sessions whose prompt, title or project hint contains this text |
| `--session-id <ids>` | Only these session IDs, separated by commas |

These flags have no effect on `--file`, and `--match`, `--session-id` and `--sessions-dir` have none on `--langfuse`. Habaki stops and names the flag instead of ignoring it. `--limit` still works with `--file --weekly`.

Each agent's default folder, and the variable that changes it, is in [Configuration](config.md#environment-variables).

## protect

Learns a rule from runs you know are good, tests the rule on a run it hasn't seen, and saves it for `check` once you approve.

```bash
habaki protect --diagnose --file traces.jsonl
habaki protect --file traces.jsonl --out ./review
habaki protect --check-lookup --file train.json --holdout holdout.jsonl --out ./review \
  --selector-tag route-required --forbid-tag draft --approve
```

The rule is always about one write. The [plain rule](../protect-design.md#the-plain-rule) comes first: the tool must be called exactly once, and its reply must show no failure. With `--check-lookup`, or a flag that only that rule uses, the write also needs an ID that came from an earlier lookup, and a field in the reply that proves it worked. If other arguments of the write were also [copied in every good run](../protect-design.md#which-fields-are-checked), the rule checks those too. The preview lists them under "Also checked", names the copied ones that it can't check under "Not checked", and they are in [`contract.json`](contract.md#writepreconditions).

You need at least four independent good runs. With one file, Habaki learns from the earlier runs and holds out about a quarter of them, the latest ones, for the test. With `--holdout`, `--file` needs three runs and the holdout file needs one. See [trace formats](../traces/README.md) for what a run must contain.

In a terminal, `protect` asks when it can't choose between tags, tools or reply fields, and asks for approval last. Without a terminal it prints the proposed rule and saves nothing unless you pass `--approve`.

| Flag | What it does |
| --- | --- |
| `--file <path>` | The runs to learn from. Required. One file of raw traces, not a folder or a scan report. It can't be `-` |
| `--holdout <path>` | Separate runs to test the rule on |
| `--out <dir>` | New folder for the saved files. Default `./review`. It must not exist yet |
| `--approve` | Accept the rule shown without asking |
| `--diagnose` | Only say whether the runs fit, and what to do next. Saves nothing. Can't be combined with `--approve`, `--html` or `--open` |
| `--format <text\|json>` | Output of `--diagnose`. Default `text` |
| `--all-traces` | The write is required in every run. This is the default |
| `--selector-tag <tags>` | The write is required only in runs with one of these tags |
| `--forbid-tag <tags>` | The write must not happen in runs with one of these tags |
| `--forbid-excluded` | The write must not happen in any run outside `--selector-tag` |
| `--require-outcome <tool>` | The write to protect, when there is more than one candidate or Habaki took [another one](../protect-design.md#which-call-is-the-action) |
| `--required-arg <field>` | The argument to call the ID, such as `ticket_id`. It must match an earlier lookup. Other copied arguments are checked either way. With `--id-seen-earlier` it names the ID to look for |
| `--fixed-arg <fields>` | Arguments of the action that must stay as they were in every good run, such as `status` when only `closed` is right. Without it, another value passes and the preview names the field. Takes a comma-separated list. The value is saved in the rule, so it has to be `true`, `false`, a short number or one short word, and not from a field that can be private, such as `cvv` or `salary`. See [A value that is always the same](../protect-design.md#a-value-that-is-always-the-same) |
| `--success-path <path>` | The reply field that proves success, such as `$.receipt.acknowledged` |
| `--success-equals <value>` | The value that field must have: `true`, `false` or a status word such as `created` |
| `--success-present <path>` | Accept any ID or similar value at this path instead, such as `$.id`, a row count above 0 or a success code. Never text, because an error message is text too |
| `--success-arg <field>` | The reply must show the value of this argument at `--success-path`, such as `$.ticket.assignee_id` for `assignee_id`. For tools that send the changed record back. See [How a reply proves success](contract.md#how-a-reply-proves-success) |
| `--success-text <wording>` | The reply is text and must read like this, such as `'Ticket # assigned'`. Any other reply fails. Add `--success-path` when the text is in a field. See [Tools that reply in words](contract.md#tools-that-reply-in-words) |
| `--refused-path <path>` | Don't count calls whose reply says at this path that they were refused before they ran, such as `$.refused`. Needs `--require-outcome`. See [Calls your code refuses](contract.md#calls-your-code-refuses) |
| `--refused-equals <value>` | The value that means refused: `true`, `false` or a status word. Default `true` |
| `--allow-older-lookup` | Accept a write on any record that the run looked up before it, not only the latest. Without it such a run is "can't tell", unless the run's input names the record. It also accepts a write on another record than [the one the input names](../protect-design.md#when-the-input-names-another-record). See [How protect works](../protect-design.md#when-the-agent-looks-at-more-than-one-record) |
| `--id-seen-earlier` | An extra check for the plain rule: the ID that the action sends has to be somewhere earlier in the run. It finds an ID that the agent made up, but not a wrong one that the run also shows. A run that doesn't send the ID fails, so leave this out if the ID is optional. Can't be combined with `--check-lookup` or a flag that turns it on. See [The plain rule](../protect-design.md#the-plain-rule) |
| `--check-lookup` | Learn the stricter rule: the ID has to match an earlier lookup, the reply has to confirm success, and new tools and unsafe calls fail too. It fits fewer agents and stops more runs that were right. `--required-arg`, `--success-path` and the other success flags, `--refused-path`, `--fixed-arg`, `--allow-older-lookup`, `--allow-new-tools` and `--accept-call` turn it on too |
| `--accept-call <tool=kind>` | Accept one kind of call that the [safety checks](results.md#security-findings) stop, for one tool, such as `bash=shell-operators`. The kinds are `shell-operators`, `localhost`, `private-network` and `parent-path`. Use the flag once for each. The preview, the rule and every check result show it. [Common destructive commands and a few other kinds](../troubleshooting.md#safety-policy-blocked-or-the-safety-checks-stop-a-call) still fail, but [other dangerous commands pass](../limits.md#what-a-pass-doesnt-prove), such as `cd infra && terraform destroy` |
| `--allow-new-tools` | Warn about every tool that wasn't in the training runs, also one that writes to the same record. Without it, [some new tools warn and the others fail](../protect-design.md#when-a-run-uses-a-new-tool) |
| `--strict` | For the [plain rule](../protect-design.md#the-plain-rule), only the part about counting calls applies, and new tools still pass. With `--check-lookup`: fail on every tool that wasn't in the training runs, on [every repeated lookup](../protect-design.md#when-a-lookup-runs-twice), and on a run that [found the record with another lookup](../protect-design.md#when-the-agent-uses-another-lookup). Count every call of the action, also one that the tool [turned down](contract.md#calls-that-the-tool-turns-down) or that has [the same idempotency key](contract.md#the-same-request-with-the-same-key). Don't leave [failed calls](../protect-design.md#when-a-good-run-has-a-call-that-failed) out when learning. `protect` suggests it when the action moves money or is hard to undo, by its name. Can't be combined with `--allow-new-tools` |
| `--show-case-names` | Show every [case name](results.md#case-names) in results. Without it, Habaki shows names made of everyday words and hides the others |
| `--show-names` | When `protect` stops, list the names of tools and fields to choose from, with the command for each, or the cases in which the action failed. This works also when the output isn't a terminal, for scripts and coding assistants. The names then end up in the log |
| `--config <path>` | Tool policy to apply. `protect` never loads `habaki.config.json` by itself |
| `--no-config` | Already the default |
| `--offline` | Already the default |
| `--html <file.html>` | Also save a page that shows the runs and the rule. Won't replace a file |
| `--open` | Open that page in your browser |
| `--demo` | Run on built-in sample data. Only `--html`, `--offline` and `--no-config` can go with it |

Tag flags take a comma-separated list and can be repeated.

**What it saves**

| File | What it is |
| --- | --- |
| `contract.json` | The rule. Read it, then commit it. See [Contract file](contract.md) |
| `baseline.json` | Cost, speed and size numbers from the good runs, and a [hash of each test input](../redaction.md#hashes-of-test-inputs), for `check --baseline` |
| `ci.sh` | The script for CI. [Run Habaki in CI](../ci/README.md) shows how to use it. Its settings are in [Configuration](config.md#settings-for-cish) |

**Exit codes.** `0` when the rule was saved, or previewed without a problem, or when `--diagnose` says `eligible`. Answering no in the terminal also gives `0`, and saves nothing. `1` when the runs don't fit or need flags. The reasons are listed under [Why runs don't fit](results.md#why-runs-dont-fit).

## check

Checks runs against a saved rule. This is the command to run in CI.

```bash
habaki check --contract review/contract.json --baseline review/baseline.json \
  --file candidate.jsonl --offline --no-config
habaki check --dir ./reviews --file candidate.jsonl --offline --no-config
```

| Flag | What it does |
| --- | --- |
| `--contract <path>` | The rule to check. Without it and `--dir`, see [the short form](#the-short-form) |
| `--dir <dir>` | Check every subfolder that has a `contract.json`, with its `baseline.json` when there is one. Can't be combined with `--baseline`, `--before`, `--html`, `--open`, `--share`, `--share-svg` or `--badge` |
| `--file <path>` | The runs to check: a file, a folder, or `-` for standard input |
| `--baseline <path>` | Also compare cost, speed, size, errors and completed cases with this file, compare [what each case sent](../protect-design.md#compare-a-case-with-its-saved-good-run), and fail on a [regression](results.md#regressions-against-the-baseline) |
| `--max-total-usd <amount>` | Fail when the runs cost more than this in total, or when the cost can't be worked out. Needs `--baseline`, or `--dir` with baselines |
| `--strict-values` | Fail when a case sends another ID, amount, date or choice than its saved good run. Without it, that is a note. Without `--baseline` or `--dir` it has no effect, and Habaki says so |
| `--allow-performance-drift` | Don't fail only because a tool got slower or its output got bigger. Without `--baseline` or `--dir` it has no effect, and Habaki says so |
| `--allow-unverified` | Warn instead of failing when Habaki can't tell whether the write worked. Real failures still fail, and so do an ID from [an earlier lookup](../protect-design.md#when-the-agent-looks-at-more-than-one-record), a write on [another record than the input names](../protect-design.md#when-the-input-names-another-record), an ID that [nothing in the run shows](../protect-design.md#when-the-lookup-only-repeats-the-id) and an earlier step that [gave no clear yes](../protect-design.md#when-an-earlier-step-says-no) |
| `--strict-warnings` | Fail on every warning. Wins over `--allow-unverified` |
| `--before <path>` | Also check these earlier raw runs, and show what changed. Works with the `text`, `markdown` and `pr-comment` formats and with the HTML page and cards |
| `--format <format>` | `text` (default), `json`, `github`, `markdown`, `pr-comment` or `prompt`. See [Output formats](results.md#output-formats) |
| `--out <path>` | Save the full result as JSON. With `--format json`, the terminal then gets one summary line |
| `--html <file.html>` | Save a page with a timeline for each run. The name must end in `.html` or `.htm` |
| `--open` | Open that page in your browser. If there is no browser, Habaki prints where the page is and the exit code doesn't change |
| `--share` | Also print a short result card |
| `--share-svg <path>` | Save the card as a 1200×630 SVG |
| `--badge <path>` | Save a small SVG badge |
| `--theme <light\|dark>` | Colors of the card. Default `light` |
| `--force` | Let `--html`, `--share-svg` and `--badge` replace a file |
| `--config <path>` | Tool policy and prices. Without it, `./habaki.config.json` is loaded when it exists |
| `--no-config` | Don't load `./habaki.config.json` |
| `--include-trace-ids` | Keep the original trace IDs in the JSON result |
| `--offline` | Accepted so scripts can say it. `check` never uses the network |
| `--local`, `--agents <list>`, `--claude-code`, `--codex`, `--factory-droid`, `--droid`, `--antigravity`, `--gemini-cli`, `--opencode`, `--cursor`, `--sessions-dir <path>`, `--since <window>`, `--limit <n>`, `--match <text>`, `--session-id <ids>` | Check sessions on this computer instead of a file. See [Local session flags](#local-session-flags). The default limit is 100 sessions, or 50 for one agent, with no time window |

**Exit codes.** `0` when every matching run passed. `1` when a run failed, Habaki couldn't tell, a regression was found, no run matched the rule, or the input couldn't be read.

### The short form

```bash
habaki check --file candidate.jsonl
```

When you name no rule, `check` uses `review/contract.json`, where `protect` saves it. If `review/baseline.json` is there, it adds `--baseline` with that file and `--allow-performance-drift`. For the tool policy it looks only at `review/habaki.config.json` and at `--config`, not at `./habaki.config.json`, the same as `review/ci.sh`. It says on standard error that it did this. If there is no such rule, it exits with `1`.

## capture

Runs your program and saves the OpenTelemetry traces it sends.

```bash
habaki capture --out traces.jsonl --require-traces -- npm run eval
```

Put your command after `--`. Habaki starts a receiver on `127.0.0.1`, points the program at it with the four `OTEL_EXPORTER_OTLP_*` variables, and saves what arrives. It accepts OTLP over HTTP, as protobuf or JSON, with or without gzip. It doesn't accept gRPC.

| Flag | What it does |
| --- | --- |
| `--out <path>` | File to save, one JSON object per line. Required |
| `--force` | Replace an existing file |
| `--langfuse` | For an agent that sends its traces to Langfuse. During this command they go to the file instead of Langfuse, unless [the code sets the address itself](../traces/langfuse.md). Prompts that the agent loads from Langfuse can't be loaded then. See [Langfuse](../traces/langfuse.md) |
| `--require-traces` | Exit `1` when no traces arrive or saving fails. Use this in CI |
| `--quiet` | Don't print the summary |

The file holds your program's **raw traces**, including prompts and tool data. Keep it out of git.

Limits: 25 MiB for one request and 100 MiB for one recording. `capture` sets `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `OTEL_EXPORTER_OTLP_PROTOCOL` and `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL` for the program. The protocol is `http/protobuf`. If `HTTP_PROXY` or `ALL_PROXY` is set, it also adds `127.0.0.1` to `NO_PROXY` and `no_proxy`, so that the traces don't go to the proxy. With `--langfuse` it also sets `LANGFUSE_BASE_URL`, `LANGFUSE_BASEURL` and `LANGFUSE_HOST` to its own address, puts placeholders in `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY`, and sets `LANGFUSE_TRACING_ENABLED` to `true` and `LANGFUSE_SAMPLE_RATE` to `1`.

**Exit codes.** The program's own exit code. If the program succeeded, `1` when saving failed or when `--require-traces` got nothing. If the program can't be started, `127` when it isn't installed, `126` when you may not run it, and `1` for anything else. An existing file at `--out` is left as it was.

## drill

Loses the reply of one action on purpose, and says whether the agent then did it twice, not at all, or recovered. It needs 1.0.0-rc.2 or later.

```bash
habaki drill --demo
habaki drill --file lost-reply.json
```

In TypeScript and JavaScript, call [`drill()`](sdk.md#drill) in a test. You don't need this command. For Python, `--python` prints the recorder, and `--file` judges what it saved. [The tutorial](../tutorials/lost-reply.md) shows both.

| Flag | What it does |
| --- | --- |
| `--demo` | Runs an invented refund agent that refunds twice, a fix that isn't enough, and one that is |
| `--python` | Prints `habaki_drill.py`. Save it beside your tests |
| `--file <path>` | Judges a recording that `habaki_drill.py` made |

Use one of the three. The command starts no agent of yours and reads no traces.

**Exit codes.** With `--file`, `0` when every drill passed. `1` when one failed or Habaki can't tell, when a drill didn't finish, or when the file isn't a recording.

## rebaseline

Checks runs against the rule and, if they pass, saves new cost, speed and size numbers, and what each case sent.

```bash
habaki rebaseline --contract review/contract.json --file evals.jsonl \
  --out review/baseline.json --force --offline --no-config
```

Run it on the same set of cases that CI checks, after you have accepted a change in cost, speed or values. The rule itself doesn't change. If a case now sends other values, the command names it. Check those before you commit the file, because `rebaseline` can't know which value is right.

| Flag | What it does |
| --- | --- |
| `--contract <path>` | The rule. Required |
| `--file <path>` | The runs to measure. Required |
| `--out <path>` | The baseline file to write. Required |
| `--force` | Replace an existing baseline |
| `--keep-values` | Also keep the values of the baseline that is replaced. A case can then send either. Use it with `--force` |
| `--allow-unverified` | Accept runs where Habaki can't tell whether the write worked |
| `--strict-warnings` | Refuse when there is any warning |
| `--config <path>` | Tool policy and prices. Without it, `./habaki.config.json` is loaded when it exists |
| `--no-config` | Don't load `./habaki.config.json` |
| `--offline` | Already the default |

**Exit codes.** `0` when the file was written. `1` when the runs fail the check, and then nothing is written.

## showcase

Shows what an agent told four customers, then checks eight made-up ticket-routing runs, including those four, and explains each result, then checks a repaired set. Nothing of yours is read.

```bash
habaki showcase
habaki showcase --html showcase.html
```

| Flag | What it does |
| --- | --- |
| `--html <file.html>` | Save the page |
| `--force` | Replace an existing page |
| `--open` | Open the page in your browser |
| `--no-color` | Plain text |

**Exit codes.** `0`, even though the sample contains failures on purpose.

## demo

Runs `scan` on built-in sample traces.

```bash
habaki demo --out demo.json
```

| Flag | What it does |
| --- | --- |
| `--html <path>` | Where to save the page |
| `--out <path>` | Also save the scan report as JSON |
| `--open` | Open the page in your browser |
| `--verbose` | Print the detailed tables |
| `--no-color` | Plain text |

## scan

Summarizes sessions or exported traces: repeated workflows, errors, large outputs, cost, and tool calls worth a security look.

```bash
habaki scan --file traces.jsonl --offline --html report.html --out report.json
habaki scan --claude-code --since 7d
```

Pick one source. Without one, `scan` reads local sessions from the last 14 days. If it finds nothing it says so and exits `0`. If you name one agent and its folder doesn't exist, it exits `1`.

| Flag | What it does |
| --- | --- |
| `--file <path>` | A file, a folder, or `-` for standard input |
| `--langfuse` | Fetch traces from Langfuse, with the keys in [the environment](config.md#environment-variables). Uses the network |
| `--tags <tags>` | With `--langfuse`, only traces with these tags |
| `--environment <name>` | With `--langfuse`, only this environment |
| `--name <name>` | With `--langfuse`, only traces with this name |
| `--allow-insecure-http` | With `--langfuse`, allow `http://` to a host other than this computer |
| `--local`, `--agents <list>`, `--claude-code`, `--codex`, `--factory-droid`, `--droid`, `--antigravity`, `--gemini-cli`, `--opencode`, `--cursor`, `--sessions-dir <path>`, `--match <text>`, `--session-id <ids>` | See [Local session flags](#local-session-flags) |
| `--since <window>` | [Time window](#time-windows). Default `14d` for local sessions |
| `--limit <n>` | Most sessions to read. Default 1500 for local sessions, 50 for Langfuse |
| `--all` | Read every local session in the window. Can't be combined with `--limit` or `--langfuse` |
| `--weekly` | Compare the last 7 days with the 7 before. Can't be combined with `--since` |
| `--snapshot` | Save the totals for [`history`](#history) |
| `--history-dir <dir>` | Where to save them. Needs `--snapshot` |
| `--contract <path>` | Also count completed cases with this rule, and the cost of each. Needs a rule with an outcome |
| `--baseline <path>` | With `--contract`, add to the report what each case sent, as fingerprints, so that [`diff`](#diff) can compare it with this baseline. `ci.sh` does this |
| `--config <path>` | Tool policy and prices. Without it, `./habaki.config.json` is loaded when it exists |
| `--prices <path>` | A [price file](config.md#price-files) that replaces the built-in prices. Can be repeated |
| `--no-config` | Don't load `./habaki.config.json` or price files by itself |
| `--mcp-catalog <path>` | A saved MCP `tools/list` reply, for extra hints about the tools |
| `--min-runs <n>` | Fewest runs that count as a repeated workflow. Default 3 |
| `--cluster-threshold <n>` | How different runs can be and still count as one workflow, from 0 to 1. Default 0.35 |
| `--out <path>` | Save the scan report as JSON. `inspect`, `contract`, `blueprint`, `html`, `diff`, `init`, `share` and `compliance` read this file |
| `--html <path>` | Save the report as a page |
| `--open` | Open the page in your browser |
| `--include-trace-ids` | Keep the original trace IDs in the JSON report |
| `--verbose` | Print the detailed tables |
| `--share` | Also print a short result card |
| `--share-svg <path>` | Save the card as a 1200×630 SVG |
| `--badge <path>` | Save a small SVG badge |
| `--theme <light\|dark>` | Colors of the card. Default `light` |
| `--force` | Let `--share-svg` and `--badge` replace a file |
| `--interactive` | Show the menu after the scan |
| `--no-interactive` | Never show the menu |
| `--offline` | Local sources only. Refused together with `--langfuse` |
| `--no-color` | Plain text |

**Exit codes.** `0` when the scan ran, whatever it found. `1` when the source couldn't be read. Use `check` or `diff --fail-on-regression` to fail a build.

## history

Compares saved scans.

```bash
habaki scan --file traces.jsonl --snapshot --offline
habaki history --list
```

Only scans with the same source, filters, window and limits are compared.

| Flag | What it does |
| --- | --- |
| `--list` | List the saved scans instead of comparing |
| `--from <id>` | The earlier scan. Default: the previous matching one |
| `--to <id>` | The later scan. Default: the latest |
| `--format <text\|json>` | Default `text` |
| `--html <path>` | Save the comparison as a page |
| `--open` | Open the page in your browser |
| `--history-dir <dir>` | Read another folder. The default is under [`XDG_STATE_HOME`](config.md#environment-variables) |

**Exit codes.** `0`, also when nothing has been saved yet.

## diff

Compares two scan reports, or two baselines.

```bash
habaki diff before.json after.json --format markdown --fail-on-regression
```

| Flag | What it does |
| --- | --- |
| `--format <text\|markdown\|json>` | Default `text` |
| `--fail-on-regression` | Exit `1` when something [got worse](results.md#regressions-against-the-baseline) |
| `--strict-values` | Count it as a regression when a case sends another ID, amount, date or choice than its saved good run. Without it, that is a note |
| `--allow-performance-drift` | With `--fail-on-regression`, don't fail only because a tool got slower or its output got bigger |
| `--max-total-usd <amount>` | Exit `1` when the second report costs more than this in total, or its cost can't be worked out. Works without `--fail-on-regression` |
| `--out <path>` | Save the comparison |

**Exit codes.** `0`, unless one of the flags above makes it `1`.

## html

Turns a saved scan report into a page that works offline.

```bash
habaki html --report report.json --out report.html
```

| Flag | What it does |
| --- | --- |
| `--report <path>` | The scan report. Required |
| `--out <path>` | The page to write. Required |
| `--open` | Open it in your browser |

## inspect

Shows one repeated workflow from a scan report: its steps and where each input came from.

```bash
habaki inspect c_a4f9b2c1 --report report.json
```

The ID is in the report and in the output of `scan --verbose`. A wrong ID prints the ones you can use.

| Flag | What it does |
| --- | --- |
| `--report <path>` | The scan report. Required |

## locate

Finds the session and turn behind something in a scan of local sessions.

```bash
habaki locate --claude-code --truncated --tool Bash
habaki locate --finding any --file traces.jsonl
habaki locate --actions --file traces.jsonl
```

Results contain local paths and session IDs, so they print to the terminal only. `--out` and `--html` are refused.

| Flag | What it does |
| --- | --- |
| `--finding <kind>` | A [security finding](results.md#security-findings), or `any` |
| `--tool <name>` | A tool name, or part of one |
| `--error <class>` | An [error class](results.md#error-classes), or `any` |
| `--truncated` | Only steps whose output was cut short |
| `--actions` | [Runs worth reading](#runs-worth-reading-before-you-have-a-rule), without a rule. Needs `--file`. Only `--tool` and `--max` go with it |
| `--max <n>` | Most matches to print. Default 25, or 10 with `--actions` |
| `--file <path>` | Look in a trace file instead of local sessions |
| `--local`, `--agents <list>`, `--claude-code`, `--codex`, `--factory-droid`, `--droid`, `--antigravity`, `--gemini-cli`, `--opencode`, `--cursor`, `--sessions-dir <path>`, `--since <window>`, `--limit <n>`, `--match <text>`, `--session-id <ids>` | See [Local session flags](#local-session-flags). Default: every agent, last 14 days, 100 sessions, or 50 for one agent |
| `--config <path>` | Tool policy. Without it, `./habaki.config.json` is loaded when it exists |
| `--no-config` | Don't load `./habaki.config.json` |
| `--offline` | Accepted so scripts can say it. `locate` never uses the network |
| `--no-color` | Plain text |

At least one of `--finding`, `--tool`, `--error`, `--truncated` and `--actions` is required.

### Runs worth reading, before you have a rule

`habaki locate --actions` looks through a trace file for runs where the agent may have skipped an action, done it twice or made up an ID. It needs 1.0.0-rc.2 or later. It lists the run, the steps and the reason, in this order:

| What it says | What the run shows |
| --- | --- |
| Said it was done, but the call failed | The agent wrote "I've sent the email". The call failed, and no other action worked |
| Said it was done, but no call did it | The agent wrote it, and no action in the run worked |
| Made the same call again | The same tool ran twice with the same input, and the first reply didn't say that it failed. Only for actions that cost something twice, such as a refund or a message |
| Called again after a timeout, without looking first | The first call may have worked |
| Used an ID that the run never showed | No message and no reply before it has the ID, and in nearly all other runs one does |
| Did nothing where nearly every other run did something | At least four runs with the same name made the call, at most one in ten didn't, and this run took no action and gives no reason |

**These are leads, not results.** Read the run before you act on one. The command exits with 0 when it lists something, so don't use it in CI. It exits with 1 when the file has no runs.

An empty list doesn't mean that the agent did its job. The command can't see:

- a wrong record or a wrong amount, also when the user asked for another one
- a skipped action when another action in the same run worked
- an ID that the agent used before any lookup worked
- a change or a cancellation made twice. Those often do no harm, so they are left out
- the same action in two different runs
- a false "it's done" when the agent's text isn't recorded or isn't in English, or when the wording is unusual. In a conversation the sentence also has to name what the tool acts on, as in "I've cancelled your order"
- an action behind one tool that runs others, such as `call_tool`

When you find a real mistake, collect at least four good runs of that job and learn a rule from them. The command prints the steps. The rule then checks every run, and can run in CI. [How it did on public recordings](../limits.md#how-far-it-has-been-tested) has the numbers.

## init

Writes a starter `habaki.config.json`.

```bash
habaki init --list-presets
habaki init --preset claude-code --out habaki.config.json
habaki init --preset auto --from-report report.json --merge habaki.config.json --out habaki.config.json
```

| Flag | What it does |
| --- | --- |
| `--preset <names>` | `claude-code`, `codex`, `factory-droid`, `antigravity`, `cursor`, `gemini-cli`, `opencode`, `mcp-common`, `all`, or `auto` to choose from the report. Separate several with commas |
| `--from-report <path>` | Add the tools a scan saw, and the models it had no price for |
| `--report <path>` | Same as `--from-report` |
| `--merge <path>` | Start from this file and keep what is in it |
| `--out <path>` | File to write. Default `habaki.config.json`. An existing file is only replaced when `--merge` names the same file |
| `--list-presets` | List the presets |

Read the result before you use it. Presets mark well-known tools as read-only or changing something, and a check trusts that. `habaki init-config` is an older name for this command.

## contract

Writes a rule file from a scan report instead of from `protect`. Use `protect` for a write that must happen. Use this one for broader limits on a workflow, such as allowed tools and repeats.

A report keeps only one source for each ID. If the agent searches, opens a ticket and acts on it, that source can be the search, depending on where the tickets stood in the list. An agent that opens one ticket and acts on another then passes. `contract` prints a note when `--require-outcome` goes by a list. `protect` reads the runs themselves and [goes by the opened ticket](../protect-design.md#which-lookup-the-id-has-to-match).

```bash
habaki contract --report report.json --out contracts.schema.json
habaki contract c_a4f9b2c1 --report report.json --selector-tag route-required \
  --require-outcome tickets_route --required-arg ticket_id --success-path '$.receipt.acknowledged'
```

With an ID, only that workflow is covered. `--require-outcome`, `--required-arg` and a success path go together, need an ID, and need either `--selector-tag` or `--all-traces`.

| Flag | What it does |
| --- | --- |
| `--report <path>` | The scan report. Required |
| `--out <path>` | File to write. Default `contracts.schema.json`. **An existing file is replaced** |
| `--config <path>` | Tool policy. Without it, `./habaki.config.json` is loaded when it exists |
| `--no-config` | Don't load `./habaki.config.json` |
| `--byte-headroom <n>` | Warn when an output is larger than the usual large output (95th percentile) times this number. Default 1.5 |
| `--latency-headroom <n>` | Warn when a call takes longer than the usual slow call (95th percentile) times this number. Default 1.5 |
| `--allow-older-lookup` | Accept a write on any record that the run looked up before it, not only the latest. Without it such a run is "can't tell", unless the run's input names the record. It also accepts a write on another record than [the one the input names](../protect-design.md#when-the-input-names-another-record). See [How protect works](../protect-design.md#when-the-agent-looks-at-more-than-one-record) |
| `--allow-new-tools` | Warn instead of failing on tools the scan didn't see |
| `--selector-tag <tags>` | Apply the rule only to runs with one of these tags |
| `--all-traces` | Apply the rule to every run |
| `--require-outcome <tool>` | A write that must happen exactly once |
| `--required-arg <field>` | The argument that must match an earlier lookup |
| `--success-path <path>` | The reply field that proves success |
| `--success-equals <value>` | The value it must have. Default `true` |
| `--success-present <path>` | Accept any ID or similar value at this path instead, a row count above 0 or a success code, never text |
| `--success-arg <field>` | The argument whose value the reply must show at `--success-path` |
| `--success-text <wording>` | The [wording of a text reply](contract.md#tools-that-reply-in-words) that worked |
| `--refused-path <path>` | Don't count calls whose reply says at this path that they were [refused before they ran](contract.md#calls-your-code-refuses) |
| `--refused-equals <value>` | The value that means refused. Default `true` |
| `--forbid-tag <tags>` | The write must not happen in runs with one of these tags |
| `--forbid-excluded` | The write must not happen in any run outside the selection |

## blueprint

Generates starter code for a repeated workflow.

```bash
habaki blueprint c_a4f9b2c1 --report report.json --out ./workflows/triage --name triage_prs
```

| Flag | What it does |
| --- | --- |
| `--report <path>` | The scan report. Required |
| `--out <dir>` | Folder to write to. Required |
| `--name <name>` | Function and tool name to use |
| `--format <format>` | `all` (default), `md`, `ts`, `py`, `mcp` or `manifest` |

`all` writes `BLUEPRINT.md`, `workflow.ts`, `workflow.py`, `mcp-tool.ts`, `mcp-runtime.ts` and `manifest.json`. The code is a starting point. Read it and test it before you run it against anything real.

## schema-audit

Grades tool definitions from A to F: how many tokens they add to each turn, and whether descriptions, limits and safety hints are missing. It reads the definitions and never calls the tools.

```bash
habaki schema-audit --catalog tools-list.json --fail-below B
habaki schema-audit --mcp-cmd "habaki mcp" --offline
```

Give exactly one of the first three.

| Flag | What it does |
| --- | --- |
| `--catalog <path>` | A saved MCP `tools/list` reply, or OpenAI or Anthropic tool definitions |
| `--mcp-cmd <command>` | Start this MCP server and ask for its tool list |
| `--mcp-url <url>` | Ask a remote MCP server. Uses the network |
| `--mcp-arg <arg>` | Add an argument to `--mcp-cmd`. Can be repeated |
| `--save-tools <path>` | Save the server's list of tools, for [a drill over MCP](../tutorials/lost-reply-mcp.md). Needs `--mcp-cmd` or `--mcp-url` |
| `--allow-insecure-http` | Allow `http://` to a host other than this computer |
| `--offline` | Refuse `--mcp-url`. A server started by `--mcp-cmd` can still use the network |
| `--input-rate-per-1m <usd>` | Price of a million input tokens, for the cost estimate. Default 3.00 |
| `--format <text\|json\|markdown>` | Default `text` |
| `--fail-below <grade>` | Exit `1` when the grade is worse than this |
| `--out <path>` | Save the report. A name ending in `.md` gets Markdown, any other name gets JSON |
| `--share` | Also print a short result card |
| `--share-svg <path>` | Save the card as a 1200×630 SVG |
| `--badge <path>` | Save a small SVG badge |
| `--theme <light\|dark>` | Colors of the card. Default `light` |
| `--force` | Let `--share-svg` and `--badge` replace a file |
| `--no-color` | Plain text |

## share

Makes a card or badge from a saved JSON result.

```bash
habaki check --contract review/contract.json --file candidate.jsonl --no-config --out check.json
habaki share --from-check check.json --svg result.svg --badge badge.svg
```

Give exactly one of the first three.

| Flag | What it does |
| --- | --- |
| `--from-check <path>` | A result saved by `check --out` |
| `--from-report <path>` | A report saved by `scan --out` |
| `--from-schema-audit <path>` | A report saved by `schema-audit --out` |
| `--before <path>` | An earlier result of the same kind, to show the change |
| `--svg <path>` | Save a 1200×630 card |
| `--badge <path>` | Save a small badge, and print the Markdown that embeds it |
| `--theme <light\|dark>` | Colors of the card. Default `light` |
| `--force` | Replace an existing file |
| `--no-color` | Plain text |

Cards leave out prompts, trace IDs and file paths. Look at a card before you publish it: see [what redaction does and doesn't cover](../redaction.md).

## compliance

Sorts scan results under SOC 2 headings and writes test files that can be imported into Vanta or Drata. **It isn't an audit and proves no compliance.** Only a qualified auditor can say whether you meet a standard.

```bash
habaki compliance --report report.json --out ./evidence --org "Example Company"
```

`habaki help` leaves this command out on purpose.

| Flag | What it does |
| --- | --- |
| `--report <path>` | The scan report. Required |
| `--contract <path>` | A rule file, counted as a change-management check |
| `--schema-audit <path>` | A saved `schema-audit` JSON report to include |
| `--config <path>` | Tool policy. Without it, `./habaki.config.json` is loaded when it exists |
| `--no-config` | Don't load `./habaki.config.json` |
| `--org <name>` | Name to print on the output. Default `Organization` |
| `--format <format>` | `all` (default with `--out`), `md`, `vanta` or `json` |
| `--fail-on-fail` | Exit `1` when any item is marked FAIL |
| `--out <path>` | Folder or file to write |

With `--out <dir>` it writes `compliance-summary.md`, `vanta-drata-tests.json` and `compliance-evidence.json`.

## doctor

Shows which coding agents have sessions on this computer and whether there is a `./habaki.config.json`. If that file has a wrong value or a key Habaki doesn't know, it says so. The exit code stays `0`.

```bash
habaki doctor --since 30d
```

| Flag | What it does |
| --- | --- |
| `--since <window>` | [Time window](#time-windows) for counting sessions. Default `14d` |
| `--no-color` | Plain text |

## mcp

Starts an MCP server on standard input and output, so a coding agent can call Habaki. It takes no flags. Every tool is read-only and reads local files or sessions only.

Put the full path to `habaki` in your MCP client's settings:

```json
{ "command": "/absolute/path/to/habaki", "args": ["mcp"] }
```

| Tool | Does the same as |
| --- | --- |
| `habaki_scan` | `scan` |
| `habaki_inspect` | `inspect` |
| `habaki_blueprint` | `blueprint`, returning the code instead of writing it |
| `habaki_check` | `check` |
| `habaki_diff` | `diff` |
| `habaki_schema_audit` | `schema-audit` |
| `habaki_protect_diagnose` | `protect --diagnose` |
| `habaki_doctor` | `doctor` |
