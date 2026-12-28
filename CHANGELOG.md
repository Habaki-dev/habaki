# Changelog

## Unreleased

If you made a rule with 1.0.0-rc.1, it still loads, but it can be stricter than before. A run that passed can now fail or be "can't tell" if its reply has an error 7 to 12 levels deep, or if its arguments have an internal address or a `dry_run` that deep. A reply that starts with a label in brackets can now pass or fail. [The upgrade guide](docs/upgrading.md#what-gives-another-result) lists what changed. Check your good runs with your old rules before you rely on them.

A rule that finds an ID in a text needs this version, and 1.0.0-rc.1 refuses it.

### Fixed

- `protect` found the right rule and then refused to save it when the ID and another checked field, such as a category, were in the same list entry.
- `protect` could take a category, such as "billing", for the ID when it couldn't match the real one, and saved that rule with `--approve`. It now refuses with `id_not_matched`. `--required-arg` still allows it. Runs that `protect` accepted before can be refused for this. Saved rules aren't affected.
- An ID more than six levels deep in a reply wasn't found, and the message didn't say why. Habaki now reads 12 levels, and says so when the ID is deeper. `check` reads as deep, so it may notice an error in a reply, or an address that the safety checks stop, that it missed before. `protect` takes up to about three times as long on files with a lot of data below six levels.
- A reply such as `[INFO] Saved` or `[msg_7] Printer on fire` was taken for a list that was cut off. It is now read as a text.
- When a tracing setup cuts long texts, `protect` says so and names the length. It used to blame the ID, or two runs with the same input.
- When one tool creates and updates, the preview, the failed check and the refusal now say to [make one rule for each job](docs/protect-design.md#when-one-tool-does-several-jobs). Before, the failed check gave advice that `protect` then refused.
- The preview names a category that the agent chose itself, because any value passes.
- `protect` called runs of one job "different jobs" when the number of lookups varied. They now count as one job if the tools that act are the same in every run, or if every run calls the tool from `--require-outcome` once. The preview names steps that only some of the good runs took.
- A category that was [in a list only by chance](docs/protect-design.md#a-word-that-is-in-a-list-by-chance) is no longer checked, because a correct new one failed. The preview names it, and `--required-arg` brings the check back. Amounts, dates, codes, people, accounts and places stay checked. Saved rules keep the check until you learn them again.
- `protect` says so when some of the runs are single tool calls with nothing around them. Before, it only said that some runs never called a tool. [What to do with a run in pieces](docs/troubleshooting.md#a-run-is-stored-in-pieces).
- If only some replies were cut short, `protect` now says that too before it calls the runs different.
- `scan` said that runs "look clean" when no slow, failing or risky call stood out, even if the agent had skipped its job. It now says that nobody checked whether the agent did its job. The label "Healthy Baseline" is "Actions not checked" unless you scan with a rule.

### New

- `drill` loses the reply of an action on purpose and says whether your agent then does it twice. It works for agents in TypeScript, JavaScript and Python, with pretend tools. It can also test an agent that crashes halfway and is started again, and the same job coming twice. For an agent whose tools come from an MCP server, it [plays that server](docs/tutorials/lost-reply-mcp.md), and `schema-audit --save-tools` saves the list of tools that it needs. Start with `habaki drill --demo`, or read [the tutorial](docs/tutorials/lost-reply.md).
- `habaki locate --actions --file traces.json` lists [runs worth reading](docs/reference/commands.md#runs-worth-reading-before-you-have-a-rule) before you have a rule: the agent said it did something and no call did it, it made the same call twice, or it used an ID that the run never showed. These are leads, and an empty list is no pass. It [misses most mistakes](docs/limits.md#how-far-it-has-been-tested).
- `protect` can use an ID that a lookup returns [inside a text](docs/protect-design.md#when-the-id-is-inside-a-text), such as one line for each message. Any ID in that text passes, and the preview says so.
- Habaki reads [files from Arize Phoenix](docs/traces/openinference.md#runs-from-arize-phoenix): its REST API, Python client, `px` command and download button. The guide shows how to save one agent's runs and how to tag runs that are already recorded.
- Habaki reads `preview.input.truncated` and `preview.output.truncated` on OpenTelemetry spans, also with a prefix.

## 1.0.0-rc.1, 27 December 2026

The first release candidate. It checks much more of what an agent does, stops more correct agents from failing, and comes with guides, examples and a setup for CI. If you use 0.8, follow [Upgrade from 0.8](docs/upgrading.md).

<!-- rename:keep-start -->
**distr is now called Habaki.** The command is `habaki`, the package is `habaki`, and settings, folders and variables use the new name too. The old ones are ignored without a message. The upgrade guide has a block that moves your files.
<!-- rename:keep-end -->

### What you have to do

- Install the new package, move your settings to the new name, and change the name in scripts, imports and CI variables.
- Check your good runs with your old rules. Rules and baselines from 0.8 still load, but a rule that accepts any text as success now says "can't tell" until you learn it again.
- Learn your rules again. That is needed if the agent asks for an approval, creates something before it acts, or picks from a list, and if its traces come from an agent framework.
- Upgrade every place that reads a rule at the same time. 0.8 refuses many new rules.
- Merge the upgrade into pull requests that are already open. The two longer GitHub workflows fail once on the pull request with the upgrade itself.

### Now caught

You have to learn a rule again for the ones marked with \*.

- An agent that acts after an earlier step said no, such as a refused or pending approval.\*
- In a step before the action, such as `create_invoice` before `send_invoice`: another customer or amount than the input gives, and a second invoice.\*
- Values from two different items of a list, such as the ID of one contact with the email address of another.\*
- An agent that opens one record and acts on another, or acts before a job has finished.\*
- A reply that shows another value than the agent sent.\*
- An error, a failed status or no changed rows beside a field that says it worked.
- An error message from a tool that replies in words.
- An ID that nothing in the run shows, and one that the lookup only repeated together with an error.
- A step such as `charge_card` that worked and is called again, when the second call timed out.
- A trial run, such as `dry_run: true`, and long numeric IDs that differ only in the last digits.
- Destructive shell commands, also in a tool whose name doesn't say that it is a shell.
- With `--baseline`: which named test case is gone.

### No longer fails

- A lookup that runs twice, reads several pages, or is tried again after an error.
- A look at another record before the action, if the input shows which one was meant.
- Asking for the status of a slow job until it is done.
- Asking for an approval again after a timeout, and two approvals in another order.\*
- The same phone number, email address, time, amount or ID written another way.
- Harmless calls that looked dangerous, such as an address in a sentence or a template of a settings file.

### New

- Habaki reads traces from the Vercel AI SDK, LangGraph, LangChain, PydanticAI, LlamaIndex, the OpenAI Agents SDK and part of CrewAI. The [support matrix](docs/support-matrix.md) has the versions that were tested, with scripted models.
- `protect` checks every argument that was copied from a lookup, not only one ID, and lists under "Not checked" what a pass doesn't prove.
- `protect` works with tools that reply in words (`--success-text`), that send the changed record back (`--success-arg`), or that take a list with one entry.
- More options for `protect`: `--fixed-arg` holds a value that may not change, `--refused-path` leaves out calls that your code turned down, `--accept-call` accepts one kind of flagged call for one tool, `--allow-older-lookup` accepts any record that the run looked up, and `--show-case-names` shows the names of all test cases.
- `protect` writes a `ci.sh` that you don't have to edit. It finds Habaki by itself and adds its report to the summary on GitHub. There is a short GitHub workflow, and guides for GitLab, CircleCI, Jenkins and Azure Pipelines.
- The package works with `require()` and Jest, without extra settings.
- `habaki help`, `habaki version`, and a first run that explains what to do next.
- A [quickstart](docs/quickstart.md), tutorials, a guide for each trace format, a full [reference](docs/reference/README.md), [troubleshooting](docs/troubleshooting.md), a list of [limits](docs/limits.md), and three example agents.

### Changed

- The package exports 10 functions and classes. It used to export 249.
- `--format json` with `--out` writes the JSON to the file only.
- An empty option value, an option that has no effect and an unknown command with `--help` now exit with 1. An empty `--baseline` used to skip the comparison and pass.
- JSON and Markdown reports can be read only by the account that made them, as HTML reports already could. `--out` and `--html` refuse to write through a symlink.
- `schema-audit` exits with 1 when there are no tools to grade.
- Results, comments on pull requests and baselines show the names of your test cases, such as `case:late-order`. They used to say `Case #1`, unless the name was like `t1`. Names that aren't made of everyday words are hidden. The recorder now tags each case with its name.
- Results also name the tool and the field, and say what to do. Most of the printed text has changed. The JSON has new fields and reason codes, and the old ones keep their meaning.
- In a terminal, `protect` no longer takes Enter as a yes to how success is confirmed.

### Privacy and safety

- Reports and baselines leave out names and IDs that a tool uses as field names, if they differ between runs. If you committed a baseline from 0.8 for such a tool, make it again. The old file stays in your Git history.
- More kinds of secrets are recognized. [What Habaki keeps out of its reports](docs/redaction.md) says what it can miss.
- The MCP tool `habaki_check` refuses a trace file with broken records, as `habaki check` does.
- `capture` refuses requests that come from a web page, and `schema-audit --mcp-cmd` doesn't pass your Langfuse keys on.

### Faster

- Scanning 1,500 long, made-up coding agent sessions takes 14 to 27 seconds. It took 1.5 to 5 minutes. `habaki doctor` took over 20 seconds with 4 GB of old sessions, and takes under one. Both were measured on a cloud machine with four cores.

### Known limits

[Limits](docs/limits.md) has the full list. These matter most:

- Habaki doesn't know whether the action was the right one. It checks what was copied from a lookup or the input, and nothing else. A new argument that no good run sent, such as `cc`, passes.
- An amount from the input may be lower, because a part refund can be right. Zero and negative amounts pass too.
- An agent that picks the wrong item from a list passes, if the input doesn't name the right one in a field of its own.
- A skipped approval passes if the action doesn't use anything from it.
- An error that Habaki doesn't recognize, or a failure worded like a success, passes.
- One rule covers one action, and a batch that makes the same write several times doesn't fit.
- Habaki finds the action by the names of the tools, so a misleading name can lead it to the wrong one. The preview shows which tool it took.
- This version hasn't been tried on macOS or Windows, with real LangSmith or Langfuse accounts, or by a team outside the project.

<!-- Older entries keep the name that the tool had then. rename:keep-start -->
## 0.8.0-beta.4, 20 December 2026

- Finds Antigravity sessions kept by T3 Code.
- Groups large numbers of sessions faster.

## 0.8.0-beta.3, 20 December 2026

- A local scan reads up to 1,500 sessions by default. `--all` removes the limit, and distr warns you when it stops at the limit.
- `distr check` names the file it checked.
- `schema-audit --mcp-cmd` accepts commands with spaces in them.

## 0.8.0-beta.2, 20 December 2026

- All HTML reports share one design, with better contrast and timelines that wrap on small screens.

## 0.8.0-beta.1, 20 December 2026

- `distr capture` records OpenTelemetry traces on your own machine while a command runs.
- A TypeScript recorder and `assertContract` for checks inside your own tests.
- `distr showcase`, `distr share` and `distr rebaseline`.

## 0.7.2, 16 December 2026

- `distr protect --diagnose` says whether your runs fit before you set anything up.
- Uncertain input and timing cases are no longer treated as passes.

## 0.7.1, 16 December 2026

- Stricter checks on the evidence behind each verdict.
- Fixes for macOS.
<!-- rename:keep-end -->
