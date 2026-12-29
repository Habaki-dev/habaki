# Changelog

## Unreleased

- Habaki has a new logo. It is on the HTML reports, the share cards and the README. Nothing else in them changes.

## 1.0.0-rc.3, 29 December 2026

`protect` now learns a simpler rule first: the action runs exactly once, and its reply shows no failure. It refuses fewer agents, and it doesn't look for a wrong ID unless you ask for it. `drill` says "failed" only when the calls show a mistake, and tries more kinds of agents.

**Coming from 1.0.0-rc.2?** Follow [the five steps](docs/upgrading.md#upgrade-from-100-rc2). In short:

- Update Habaki everywhere, also in CI, before you save a rule. 1.0.0-rc.2 refuses the new plain rule.
- Add `--check-lookup` to your `protect` commands if you want the kind of rule that you had.
- Your old rules and baselines still load, and nearly all results stay the same. Learn a rule again if it limits how often other tools may run. The old limit could be too high.
- An agent that gives up after a lost reply now gets "can't tell" from `drill`, not "failed". Both still fail the test.

### New

- **`protect --id-seen-earlier`, an extra check for the plain rule.** The ID or email address that the action sends has to be somewhere earlier in the run. That finds one that the agent made up. It doesn't find a wrong one that the run also shows. An action that doesn't send the ID at all fails. See [The plain rule](docs/protect-design.md#the-plain-rule).
- `drill` can notice an agent that says "done" when nothing was done. Say with [`saysDone`](docs/tutorials/lost-reply.md#if-the-agent-says-done-when-it-isnt) which answers mean that, by a field such as a status (Python: `says_done`). Without it, results are as before. A new `habaki_drill.py` needs the `habaki drill` of the same version.
- `drill` can test an agent that calls its tools at a web address, such as an n8n workflow on your own computer. Set [`web`](docs/tutorials/lost-reply-web.md), and drill plays the service at a local address. It never passes a request on. It can't stop what a separate program sends to other addresses, so use a copy of the workflow. Drill reads the exported copy first (`web.workflow`) and starts nothing while a step in it may act for real. This is an experiment, and its options may change. Hosted platforms such as Retell and Vapi can't reach that address by themselves. For JavaScript and TypeScript test files.
- `drill` can lose an MCP reply by breaking the connection, with `cutConnection: true` (Python: `cut_connection=True`). Your agent then gets the error of its own MCP client. The default stays an error reply with the code of a timeout. Version 2.6 of the official JavaScript client reports its own timeouts in another way, so an agent that looks at the kind of error can get a wrong result with the default.
- New guide: [give drill's tools to your framework](docs/tutorials/lost-reply-frameworks.md), for the OpenAI Agents SDK, LangChain, Google ADK, workflow engines and queues. The MCP guide now covers agents that start their server as a command.
- `drill` can now play what your real tool and your real service do about a second try, so that a failure is one that would happen for real. `key` also takes a function, for a tool that adds the idempotency key by itself. `repeatReply` (Python: `repeat_reply`) is for a service that refuses a second one. When an agent did it twice, the result says what drill assumed. When it passes only because of what you told drill, the result says so, also in the new `reliesOn` of the result. [Would it happen for real?](docs/tutorials/lost-reply.md#would-it-happen-for-real)
- `drill` passes an agent that stops and tells the user openly that the action isn't confirmed, if you say with [`saysUnsure`](docs/tutorials/lost-reply.md#if-the-agent-tells-the-user-openly) how to see that (Python: `says_unsure`).
- New guide: [drill an agent with a real model](docs/tutorials/lost-reply-model.md), run many cases, and don't pay for the same answer twice.

### Changed

- **`protect` now learns a plain rule first.** The action must run exactly once, and its reply must show no failure. Before, `protect` always wanted a lookup that gave the action its ID, so it refused many agents, and its rules stopped more runs that were right. What you lose: the plain rule doesn't find a wrong ID, a wrong amount, a skipped lookup or harm by another tool, and the safety checks are off. **To get the rule that you had, add `--check-lookup`.** Flags that only that rule uses, such as `--success-path` or `--required-arg`, turn it on by themselves, so those commands still give the same kind of rule. `--strict` doesn't: add `--check-lookup` to it, or new tools pass. Saved rules don't change, and neither does `reviewWorkflow` in the SDK. An action that is sent again with the same idempotency key still counts once. Older versions refuse a plain rule, so update Habaki everywhere, also in CI, before you save one. See [The plain rule](docs/protect-design.md#the-plain-rule).
- `drill` printed only the first fix. It now prints each different one once, with the runs it is for. The first line names what went wrong, such as "crash around refunds_create", where it always said "lost reply". If you search the output for "lost reply of", change that.
- `drill` stops after the first run when the agent never calls the action. Before, it made all the others for nothing. The result is still "can't tell". Print `habaki_drill.py` again to get this in Python, and judge the file with the same version of Habaki. An older one can't read the file.
- **`drill` no longer says "failed" when the action wasn't done and nobody was asked.** It says "can't tell" and asks you to read what the agent told the user, because an honest answer can be fine there. Both fail the test. With `saysDone` or `saysUnsure` it can still be "failed".
- **`drill` gives fewer wrong passes and wrong failures.** These are now "can't tell":
  - The pretend lookup replies exactly as if nothing had been done, although it was. Before, an agent that stopped passed and one that went on failed.
  - A pretend tool gives an error after the loss, also one that asks a person.
  - The agent calls a tool after the loss more often than in the normal run, and by its name that tool changes something, such as `create_credit`, or the name doesn't say what it does, such as `wallet_topup`. Before, this could pass.
  - The agent did it again and also called a tool that by its name takes something back, such as `cancel_refund`. Before, that failed.
  - The agent makes up another ID in each run. Before, that failed as "another record".
  - The refund was made, the agent could see that, and its answer says something else. This needs `saysDone`.
- `drill` passes the same job coming twice if the first start emptied a list, so that the second one found nothing to do. Before, that was "can't tell" for a tool in `unrelated`.
- When the normal run doesn't work, `drill` says more: to read the agent's own error, that the agent's own tools may have run for real, and that a blocked address of this computer can be a proxy.
- `drill` says when a second try had other values than the first, such as another amount, although `id` doesn't compare them.
- **A second try after a clear refusal counts once, also for tools that the rule isn't about.** A bank says that a frozen card can't be closed, the agent unfreezes it and closes it. That used to fail as a repeated call. Now the first call doesn't count if the tool clearly turned it down, the agent then did something about it, and the request went through. What you lose: Habaki believes the reply, so a tool that does its work and then reports a wrong reason can run twice. `protect --check-lookup --strict` counts every call, and saved rules don't do this for other tools until you learn them again. The words `Only ACTIVE cards can be closed` after a reason, such as `The card cannot be closed`, no longer raise doubt about a refusal. That goes for the action itself too, and for saved rules that have `ignoreClearRefusals`. [How Habaki tells](docs/reference/contract.md#calls-that-the-tool-turns-down).
- **Another lookup can take the place of the one in the rule when the replies are texts.** Before, that only worked for replies with fields. The ID has to stand in the text under its own name, such as `user_id: u_7`. This also changes the result of saved rules that have `acceptOtherLookups`. [When the agent uses another lookup](docs/protect-design.md#when-the-agent-uses-another-lookup).

### Fixed

- In Python, a drill tool that is called without argument names now says which tool it was and shows how to wrap it.
- `protect` could learn a repeat limit that was too high. If a good run filed disputes about three payments, the rule let a later run file the same dispute three times. This happened only when the lookups varied between the good runs. Now only calls with the same input count towards `maxExactRepeats`. Rules that are already saved keep the higher number, so [learn them again or lower it](docs/limits.md#when-another-tool-repeats-a-call). More runs can fail afterwards, also correct ones that repeat a call that isn't a lookup, such as a shell command.

## 1.0.0-rc.2, 28 December 2026

This version can test what your agent does when a reply gets lost, needs shorter commands, and lets more kinds of correct runs pass. In our test on new recordings that last part made little difference to most agents, so try it on your own runs. It also closes three security problems.

**Coming from 1.0.0-rc.1?** Follow [the six steps](docs/upgrading.md#upgrade-from-100-rc1). In short:

- Update Habaki everywhere, also in CI, before you save a rule again. 1.0.0-rc.1 refuses rules from this version. A rule saved with `--strict` still loads there, but it can't tell if it finds an ID in a text, and the new `ci.sh` needs the new version in any case.
- Your old rules still load, and most results stay the same. In a few cases the rules are stricter: an error 7 to 12 levels deep in a reply, or an internal address or a `dry_run` that deep in the arguments. A reply that starts with a label in brackets can now pass or fail. [The upgrade guide](docs/upgrading.md#what-gives-another-result) lists what changed.
- Learn your rules again if you want the changes below in what passes. A new rule also misses some mistakes that the old one stopped. Each change says which, and `--strict` keeps the old behavior.

### Security

These three problems are in 1.0.0-rc.1, so please update. We found them ourselves, and we don't know of anyone who used them.

- **A trace file could keep `check`, `scan` and `protect` busy for minutes.** A file with 20,000 spans nested in each other took between 33 and 103 seconds to read in our tests, so a CI job could time out. It now takes under a second.
- **Text from a changed rule, or from the name of a review folder, could act as more than text.** In the pull request comment it could show as HTML, a link or a mention. In a GitHub Actions log it could run a [workflow command](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands), such as one that adds a false error. Someone needed write access to the rule or the folder. Such text now shows as plain text or code everywhere, and `check` refuses a rule with a line break or another control character in it. `protect` never writes one.
- **Behind a proxy, `capture` could send your traces to that proxy.** If `HTTP_PROXY` was set and `NO_PROXY` didn't name `127.0.0.1`, some programs, mainly Python ones, sent their traces there instead of to Habaki, unencrypted and with prompts and tool data. Whoever runs or watches the proxy could read them. A sign of it is the message "No traces arrived". `capture` now adds `127.0.0.1` to `NO_PROXY` for your program. If you can't update yet, set `NO_PROXY=127.0.0.1` and `no_proxy=127.0.0.1` yourself.

### New

- `drill` loses the reply of an action on purpose and says whether your agent then does it twice. It works for agents in TypeScript, JavaScript and Python, with pretend tools. It can also test an agent that crashes halfway and is started again, and the same job coming twice. For an agent whose tools come from an MCP server, it [plays that server](docs/tutorials/lost-reply-mcp.md), and `schema-audit --save-tools` saves the list of tools that it needs. Start with `habaki drill --demo`, or read [the tutorial](docs/tutorials/lost-reply.md).
- `habaki check --file new.jsonl` is enough when the rule is in `review/`, and `protect` saves it there when you leave `--out` out. The short form compares with `review/baseline.json` too. [What it does](docs/reference/commands.md#the-short-form). Before, both commands stopped with "Missing required flag". The long commands work as they did.
- `capture --langfuse` records an agent that sends its traces to Langfuse, without a change to its code. The traces go to the file instead, unless the code sets the Langfuse address itself. [The guide](docs/traces/langfuse.md) now covers TypeScript too.
- `habaki locate --actions --file traces.json` lists [runs worth reading](docs/reference/commands.md#runs-worth-reading-before-you-have-a-rule) before you have a rule: the agent said it did something and no call did it, it made the same call twice, or it used an ID that the run never showed. These are leads, and an empty list is no pass. It [misses most mistakes](docs/limits.md#how-far-it-has-been-tested).
- `check --baseline` and `ci.sh` now [compare what each case sent](docs/protect-design.md#compare-a-case-with-its-saved-good-run) with its saved good run. Another ID, amount, date or choice is a note that names the case. `--strict-values` makes it fail with `case_values_changed`. This is new. In runs that we hadn't seen, only two wrong ones could be compared, so we don't know yet how often it finds a mistake. A case is compared only if its name and input are exactly the same. `baseline.json` holds [short fingerprints](docs/redaction.md#fingerprints-of-what-a-case-sent) for this, never the values, and nothing for fields such as names, email addresses and birth dates. `rebaseline --keep-values` accepts a second right value. Baselines from before give the same result as they did, with the line `Values not compared`. [How to add the values](docs/upgrading.md#4-learn-your-rules-again).
- Three [example agents](examples/README.md) with the answers of a real model: bookings with the Vercel AI SDK, customer records with LangChain and invoices with the OpenAI Agents SDK. Each shows a changed prompt that loses actions, the check that fails, the fix and the setup for CI.
- `protect` reads the file that Langfuse's Download JSON button gives. We built this from Langfuse's documentation, not from a real account. Before, it said that the format wasn't supported.
- `protect --show-names` lists the names of tools and fields when a choice is needed, for scripts and coding assistants that have no terminal.
- `protect` can use an ID that a lookup returns [inside a text](docs/protect-design.md#when-the-id-is-inside-a-text), such as one line for each message. Any ID in that text passes, and the preview says so.
- Habaki reads [files from Arize Phoenix](docs/traces/openinference.md#runs-from-arize-phoenix): its REST API, Python client, `px` command and download button. The guide shows how to save one agent's runs and how to tag runs that are already recorded.
- Habaki reads `preview.input.truncated` and `preview.output.truncated` on OpenTelemetry spans, also with a prefix.

### Changed

- **A new tool no longer fails every run.** A rule that `protect` saves now gives a warning when a run uses a tool that the good runs never used, if the tool's name says that it only reads, if the tool was used on another record that the agent had opened, or if it clearly turned every call down. A new tool still fails the run if it may have changed the same record, deletes something, runs commands, or was given a record that the agent hadn't opened. What you lose: Habaki no longer stops an unwanted change to another record, or a tool with a misleading name. A new tool that runs database statements, such as `run_query`, also gives a warning if every statement only reads. If a new tool may have changed something, the result says so right beside the verdict, also in the pull request comment (`unexpected_write`). The new flag `protect --strict` fails on every new tool as before, and `protect` suggests it when the action moves money or is hard to undo. Rules saved with 1.0.0-rc.1 give the same results until you learn them again. [How Habaki decides](docs/protect-design.md#when-a-run-uses-a-new-tool).
- **A lookup that runs too often no longer fails the run.** It gives the warning `repeated_lookup`, because by its name it only reads. More than 10 calls with the same input still fail, and so does a call of anything that isn't a lookup if it is repeated more often than the rule allows. For a tool other than the action, that limit [can be too high](docs/limits.md#when-another-tool-repeats-a-call), as in 1.0.0-rc.1. It also fails if the replies show that each call made something, such as another `invoice_id` each time. What you lose: Habaki no longer stops a tool with the name of a lookup that makes a new record each time without saying so. `protect --strict` fails as before, and so do rules saved with 1.0.0-rc.1. [When a lookup runs twice](docs/protect-design.md#when-a-lookup-runs-twice).
- **`ci.sh` shows an unexpected change on the page of a GitHub run.** Before, a run that passed showed it only in the log and the job summary. The pull request itself still shows only the green check, unless you use the [workflow that writes a comment](docs/ci/github-actions.md#longer-workflows-if-you-need-them). A `ci.sh` that you saved earlier stays as it is until you learn the rule again.
- **A run may find the record with another lookup than the good runs did.** Before, a run failed if it skipped the lookup that the rule names. Now another lookup counts too, if it worked, came before the action and opened the same record. A search that only lists the record isn't enough, and an approval can't be replaced. What you lose: Habaki no longer notices that the agent skipped a lookup, if another one opened the record. `protect --strict` turns this off, and rules saved with 1.0.0-rc.1 stay as strict as they were. [What counts](docs/protect-design.md#when-the-agent-uses-another-lookup).
- **A call that the tool clearly turned down no longer counts as a second one.** If the whole reply is an error that says what was wrong with the request, such as `Error: card not valid`, and the agent then sends another request, only the later call counts. A timeout, a lost connection, a server error, "already done", an error about an email or a webhook, and an error without a reason still count, and so does the same request sent again. What you lose: a tool that did the work and then reports such an error hides a second write. `protect --strict` counts every call, and rules saved with 1.0.0-rc.1 do too. [The exact conditions](docs/reference/contract.md#calls-that-the-tool-turns-down).
- **The same request sent again with the same idempotency key is one call.** Before, `check` failed an agent that tried again after a timeout, also with the same key. `protect` now saves the name of the key if it finds one, and the preview says so. Another key, a key in only one of the calls, another argument, or a second call after the action had worked still fails. What you lose: if the service ignores the key, Habaki doesn't notice the second write. `protect --strict` leaves this out. A rule saved with 1.0.0-rc.1 counts every call until you learn it again or add [`retryKeyPath`](docs/reference/contract.md#the-same-request-with-the-same-key).
- **`protect` uses a status that the action changed.** If the lookup returned `delivered` and every good run ends with `exchange requested` for the same record, that word proves success, and `protect` no longer asks you to choose. Later runs have to end with the same word.
- **`protect` learns from good runs in which a call failed.** Before, one failed lookup could stop it. It now leaves out failed lookups and calls that a tool clearly turned down, and then tests the rule on the runs as they were. A call that may have done something still stops it, and so does `--strict`. [Which calls are left out](docs/protect-design.md#when-a-good-run-has-a-call-that-failed).
- Long runs are read much faster in `locate --actions`.
- `drill` stops more ways to send on a connection that was open before it started, or to a program that ran before it.
- `init` doesn't write `habaki.config.json` through a symbolic link, and only you can read the new file. Change its permissions if another account on the same machine needs it.
- `schema-audit --mcp-cmd` stops when a server sends a message over 32 MB, and prints the server's errors without control characters.

### Fixed

- When a case sent another ID or value than its saved good run, `check` said so only at the end of its output, after a pass. A line under `PASS` now says it too. The result is the same.
- `protect` told people who use the JavaScript recorder to record again with `habaki capture`, which would have recorded nothing. It now says to run the evals as before.
- When `protect` can't tell which reply means success, the message starts with what it needs to know. In a pipe it says that a terminal lets you choose.
- The advice for a skipped action names the last tool that worked, not the first lookup. The advice for a wrong ID in a text reply mentions shared state only if the ID came from another run. When the lookup had started but not finished, the advice also covers a model that asks for both tools at once.
- New guides: [record an agent that uses MCP tools](docs/traces/typescript-recorder.md#tools-from-an-mcp-server), and [drill an agent made with LangChain](docs/tutorials/lost-reply.md#if-your-agent-imports-its-tools).
- `opentelemetry-instrument python ...` recorded nothing under `capture`, because the Python SDK stops when it is asked for JSON. `capture` now asks for `http/protobuf`, which every SDK can send. So a [LangGraph agent](docs/traces/langgraph.md#record-the-agent-you-have) can be recorded without a change to its code. If your own exporter reads `OTEL_EXPORTER_OTLP_PROTOCOL` and can send only JSON, set it back in your script. `capture` still accepts both.
- `capture` names Langfuse as a reason when nothing arrived. `drill` says so when the agent used none of its pretend tools, and [how to pass them in](docs/tutorials/lost-reply.md#if-your-agent-imports-its-tools). `protect` says that `review/` already has a rule before it asks questions, not after.
- `protect` stopped with "Cannot validate this draft" when the action sent a very long text, such as a memo or a file. It now gives the real reason. The error from `reviewWorkflow` in the SDK held the whole text.
- When the action had failed in some of the good runs, `protect` blamed the name of the field after `--success-path`. It now says in how many runs the action failed, and names their cases in a terminal or with `--show-names`.
- When a tool turned down a mistyped ID, `check` only said that the ID was in another form. It now says first that the reply is an error. The result is still "can't tell", which fails the check.
- `check` printed the same advice again for every run. From four runs on, the terminal, the pull request comment and the prompt for a coding agent show it once, with the names of the cases. The JSON report still has one entry for each run.
- When all runs were about one record but differed in their steps or amounts, `protect` said that the runs made other calls than the rest. It now says that they act on the same record, and asks for runs about at least two.
- `protect` offered values as proof of success that the lookup had shown before, such as the apartment number in an address, and saved a text such as "Suite #" without a warning. A tool that did nothing could pass that way. These fields now come last, with a warning. Look at `successPath` in your saved rules: if it names a field that the action doesn't change, learn the rule again.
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
