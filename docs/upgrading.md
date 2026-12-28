---
title: Upgrade from 0.8
nav: Upgrade from 0.8
description: Move a project from 0.8 or an earlier 1.0.0 candidate to the newest version. What to change, which saved rules to learn again, and which results differ.
order: 8
---

# Upgrade from 0.8

> **This page is about the next version, which isn't on npm yet.** Do you want to upgrade to 1.0.0-rc.2? Read [the steps for that version](https://github.com/habaki-dev/habaki/blob/v1.0.0-rc.2/docs/upgrading.md).

Do you have 1.0.0-rc.1 or 1.0.0-rc.2? Then go to [Upgrade from 1.0.0-rc.1](#upgrade-from-100-rc1) or [Upgrade from 1.0.0-rc.2](#upgrade-from-100-rc2). Both are much shorter.

<!-- rename:keep-start -->
**distr is now called Habaki.** The command is `habaki`, and the package is `habaki`. It is the same tool. It doesn't look for files, settings or variables with the old name, and it doesn't tell you when it finds them, so don't skip step 2.
<!-- rename:keep-end -->

Your saved rules (`contract.json`) and baselines still load. Some give a different result, and most check more once you learn them again. Plan half an hour, plus about five minutes for each rule. You need at least four good runs for each rule, recorded with your test suite as before.

Do all of this on a branch. Until it is merged, the main branch keeps using 0.8.

1. [Install the new version](#1-install-the-new-version)
2. [Move your files and change the name](#2-move-your-files-and-change-the-name)
3. [Check your good runs with the old rules](#3-check-your-good-runs-with-the-old-rules)
4. [Learn your rules again](#4-learn-your-rules-again)
5. [Update CI](#5-update-ci)
6. [Look at scripts and tests that use Habaki](#6-look-at-scripts-and-tests-that-use-habaki)

## 1. Install the new version

In a Node.js project, remove the old package and install the new one. Take the old file out of `vendor/`, so that nothing installs it by mistake:

<!-- rename:keep-start -->
<!-- not run: needs a project that has 0.8 -->
```bash
npm uninstall @adamentwistle/distr
git rm vendor/adamentwistle-distr-0.8.0-beta.4.tgz*
```
<!-- rename:keep-end -->

<!-- not run: downloads the package -->
```bash
mkdir -p vendor
npm pack habaki@1.0.0-rc.2 --pack-destination vendor
npm install --save-dev ./vendor/habaki-1.0.0-rc.2.tgz
npx habaki --version    # 1.0.0-rc.2
```

If you installed it in a folder of its own instead, follow [the README](../README.md) and change the `PATH` line in your shell profile.

## 2. Move your files and change the name

Paste this whole block into a terminal at the top of each project. It moves your settings files, also those in subfolders, your price file and your saved scan history, and adds the new private folder to `.gitignore`. It never overwrites anything, and you can run it again.

<!-- rename:keep-start -->
<!-- not run: test/upgrade.test.ts runs it on a project from 0.8 -->
```bash
bash <<'EOF'
old=distr new=habaki
state="${XDG_STATE_HOME:-$HOME/.local/state}"
move() {
  if [ ! -e "$1" ]; then return; fi
  if [ -e "$2" ]; then echo "NOT MOVED: $1 (there is already a $2)"; return; fi
  mkdir -p "$(dirname "$2")" && mv "$1" "$2" && echo "Moved $1 to $2"
}
shopt -s nullglob dotglob
while IFS= read -r file; do
  move "$file" "${file%/*}/$new.config.json"
done < <(find . \( -name node_modules -o -name .git \) -prune -o -name "$old.config.json" -print)
for item in ".$old"/*; do move "$item" ".$new/${item##*/}"; done
if [ -d ".$old" ]; then rmdir ".$old" 2>/dev/null; fi
grep -qxF ".$new/" .gitignore 2>/dev/null || printf '\n.%s/\n' "$new" >> .gitignore
move "$state/$old/history/.$old-history-key" "$state/$old/history/.$new-history-key"
move "$state/$old/history" "$state/$new/history"
echo "Files that still have the old name:"
grep -rlIE --exclude-dir=node_modules --exclude-dir=.git --exclude=.gitignore "(^|[^a-z])$old([^a-z]|\$)|DISTR_" . || echo "none"
EOF
```

If it says `NOT MOVED`, you have the file under both names. Compare the two and keep the right one.

The list at the end is what you still have to edit. Leave each `ci.sh` and the workflows for now, because steps 4 and 5 replace them. In the other files, change these:

| Old | New |
| --- | --- |
| `distr` as a command | `habaki` |
| `@adamentwistle/distr` in imports | `habaki` |
| `DistrContractError`, `loadDistrConfig`, `DistrConfig` | `HabakiContractError`, `loadHabakiConfig`, `HabakiConfig` |
| `DISTR_POLICY`, `DISTR_MAX_TOTAL_USD` and other `DISTR_` variables, also in your CI settings | The same with `HABAKI_` |
| `distr mcp` in your MCP client, and its tools such as `distr_check` | `habaki mcp`, `habaki_check` |

A spending limit in `DISTR_MAX_TOTAL_USD` stops working without a warning if you don't rename the variable.
<!-- rename:keep-end -->

## 3. Check your good runs with the old rules

Record your good runs again, then check them with each rule that you have. This shows which rules need attention:

<!-- not run: needs your own rule and runs -->
```bash
habaki check --contract review/contract.json --file good.json --no-config
```

If you made the rule with `--config`, pass the same file here in place of `--no-config`.

| You see | What to do |
| --- | --- |
| `✓ PASS` and no warnings | The rule still works. Learn it again anyway if a line in [the list below](#rules-you-have-to-learn-again) fits |
| `✓ PASS` with `first_step_unchecked` or `list_items_unchecked` | The rule misses a check that a new one has. Learn it again |
| `Can't tell: got text that could be an error` | The rule accepts any text as success, also an error message. Learn it again. Until you do, every run fails the check |
| `✗ FAIL` or another "can't tell" | Read the reason. [What gives another result](#what-gives-another-result) lists the changes |

### Rules you have to learn again

We suggest learning all of them again, because a new rule checks more. Don't skip it for these:

- **The agent asks for approval, creates or drafts something, or runs a check before it acts.** With the old rule, an agent that was refused and acts anyway passes. So does a second invoice, and an invoice for another customer than the input names.
- **The action takes its values from a list,** such as search results. The old rule accepts the ID of one entry with the email address of another.
- **The agent searches, opens one record and then acts.** If `correlatedSourcePath` in `contract.json` has `[*]`, the old rule goes by the list, and passes when the agent opens one record and acts on another.
- **The tool replies in words,** or `contract.json` has `"successPresent": true` for a tool that also returns a status. The old rule can accept `Error: not found`, or a payment that is `PENDING`.
- **`contract.json` has `"successEquals": "open"`,** or another status that the record already had before the action. The rule passes when nothing changed.
- **The traces come from** the Vercel AI SDK, LangGraph, LangChain, CrewAI, LlamaIndex or the OpenAI Agents SDK. Habaki now unwraps their tool results, so field paths in an old rule may not exist any more.
- **`maxExactRepeats` is above 1 for a tool that changes something,** and no good run made the same call twice. Old rules could count calls with other inputs too. They let a run repeat a payment or a dispute that many times.
- **The rule protects a lookup.** If `canonicalToolKey` under `outcome` is a tool such as `get_payment`, Habaki took the wrong tool for the action.

## 4. Learn your rules again

Save each rule to a new folder, in a terminal. Habaki shows what the rule checks and asks before it saves:

<!-- not run: needs your own runs -->
```bash
habaki protect --check-lookup --file good.json --out review-new
```

`--check-lookup` gives you the kind of rule that you had. Without it, `protect` learns the [plain rule](protect-design.md#the-plain-rule), which checks no ID.

If your old rule needed options, look them up in the old `contract.json`:

| In the old `contract.json` | Option |
| --- | --- |
| `outcome.canonicalToolKey` | `--require-outcome` and the tool's name |
| `outcome.successPath` with `successEquals` | `--success-path` and `--success-equals` |
| `outcome.successPath` with `"successPresent": true` | `--success-present` and the path. For a reply in words, use [`--success-text`](reference/contract.md#tools-that-reply-in-words) |
| `selector.tagsAny` | `--selector-tag` |
| `outcome.forbidTagsAny`, `outcome.forbidExcluded` | `--forbid-tag`, `--forbid-excluded` |
| `enforceApprovedTools`, if it is `false` | `--allow-new-tools` |
| `enforceApprovedTools`, if it is `true` | `--strict`, if every new tool still has to fail. Without it, [some only give a warning](protect-design.md#when-a-run-uses-a-new-tool), and [another lookup](protect-design.md#when-the-agent-uses-another-lookup) can replace the one in the rule. A [lookup that runs too often](protect-design.md#when-a-lookup-runs-twice) only gives a warning. A call that the tool [turned down](reference/contract.md#calls-that-the-tool-turns-down) no longer counts as a second one |

You no longer need `--required-arg`. Habaki checks every argument that was copied from a lookup.

Read the preview, above all "Also checked" and "Not checked". Then see that the new rule passes your good runs and fails a bad one, for example with the action commented out in your agent. When you're happy with it, put it in the place of the old folder:

<!-- not run: replaces your own rule -->
```bash
mv review review-old && mv review-new review
```

Then look at what is in `review-old`:

- If `ci.sh` there starts your evals in a way of its own, move that command to `run-evals`. [The CI guide](ci/README.md#start-your-evals) shows how.
- If you had added a `habaki.config.json`, copy it to `review/`. The new `ci.sh` uses it.

Delete `review-old` before you commit.

If you keep an old rule, copy `ci.sh` from a new one. The script is the same for every rule. If its cases have names other than `t1`, `t2` and so on, make its baseline again, so that a missing case can be named. A new baseline also lets `check` [compare what each case sent](protect-design.md#compare-a-case-with-its-saved-good-run) with its good run:

<!-- not run: needs your own rule and runs -->
```bash
habaki rebaseline --contract review/contract.json --file good.json \
  --out review/baseline.json --no-config --force
```

## 5. Update CI

<!-- rename:keep-start -->
**Every place that reads a rule needs the new version**, and that includes the team server if you run one. Version 0.8 refuses many new rules with `Invalid behavioral contract in --contract. Generate a contract with distr protect or distr contract.` That advice is wrong in this case: the rule is fine, and the version is too old.
<!-- rename:keep-end -->

- **Your job runs `review/ci.sh`:** it works again once the new folder and the new package file are in place. If the job adds the script's output to the summary on GitHub itself, remove that line. The script now does it.
- **You copied one of our GitHub workflows:** copy it again from `examples/` in the new package, and put your own changes back. The new files have the new version in them. [Run Habaki in CI](ci/README.md) also has a shorter workflow, which is enough for most projects.
- **You use `distr-check.yml`:** it isn't in the package. Change the old name and the version in your copy and in the workflow that calls it, as in step 2. In your copy, also change `.schemaVersion == 2` to `.schemaVersion >= 2` in both places. Otherwise it takes a new rule for a very old one, and leaves the report out of the job summary. Or switch to the shorter workflow. <!-- rename:keep -->
- **The workflow compares a checksum:** make a new one from inside `vendor/`: `shasum -a 256 habaki-1.0.0-rc.2.tgz > habaki-1.0.0-rc.2.tgz.sha256`.

<!-- rename:keep-start -->
**The name of the check may change.** If your job was called `distr` and is now called `habaki`, change it in the required status checks of your branch protection when you merge. Otherwise GitHub waits for a check that never reports, and nothing can be merged.
<!-- rename:keep-end -->

**The pilot workflow and the one that comments on pull requests fail once, on the pull request with this upgrade.** They take the rule and the package file from the main branch, and the new ones aren't there yet. The job summary then says `failed at stage: base review files` or `pilot unavailable`. Run `bash review/ci.sh` on your machine, and have someone review the branch. If the check is required, somebody who manages the repository has to take it off the list for this one merge and put it back afterwards.

**Merge the main branch into every pull request that was already open.** Those branches still have the old package. With the two workflows above, a check there can fail with `case_labels_lost` and list all your cases as missing, though the agent did nothing wrong. If you use the comment workflow, a second comment appears on them. The older one no longer changes, so delete it.

## 6. Look at scripts and tests that use Habaki

These worked in 0.8 and now stop with exit code 1, or do something else:

| If you | Now |
| --- | --- |
| Pipe JSON from a command that also has `--out` | The JSON goes only to the file, and one line of text is printed. Leave out `--out` to pipe it. This goes for `check`, `diff`, `schema-audit` and `compliance` |
| Pass a variable that may be empty, such as `--baseline "$BASELINE"` | The command stops. Before, the comparison was skipped and the check passed |
| Pass an option that doesn't apply, such as `--since` with `--file` | The command stops and names the option. Before, it was ignored |
| Write a report through a symlink with `--out` or `--html` | Refused |
| Read a report from another user account, for example in a container | Reports can be read only by the account that made them. Change the permissions first |
| Import a name that 0.8 had, other than these 10: `createTraceRecorder`, `assertContract`, `HabakiContractError`, `reviewWorkflow`, `ReviewError`, `emptyConfig`, `loadHabakiConfig`, `createMultiServerMcpRuntime`, `createMcpHttpClient`, `createMcpStdioClient` | The other 239 are gone. [Tell us](https://github.com/habaki-dev/habaki/issues) which one you need |
| Name your test cases after customers | Results, comments on pull requests and new baselines now show the names of test cases. Before, they said `Case #1`, unless the name was like `t1`. A name that isn't made of everyday words shows as `Hidden case 1`, but [some surnames are everyday words](reference/results.md#case-names) |
| Compare the printed text word for word | Most messages have changed. Use `--format json` |
| Count failures by reason code | There are new codes. [Results and reasons](reference/results.md) lists them all |
| Start the MCP server with extra arguments | Refused. Remove them |

`"passed"`, the exit codes 0 and 1, and the keys that the JSON had before still mean the same.

## What gives another result

This is for rules that you haven't learned again.

### Passed before, and fails now

"Can't tell" fails the check too. `--allow-unverified` lets only some of these through.

| The run | Result now |
| --- | --- |
| The tool replied in words or with an error word, and the rule accepts any value | Can't tell |
| The reply says that it worked, and also has an error, a failed status or a count of 0 changed rows | Can't tell |
| The rule accepts any value in a field, and the value is a count of 0, a code such as 404 or a failed exit code | Fails |
| A step such as `charge_card` worked and was called again, and the second call timed out | Fails |
| A tool before the action, such as `charge_card`, left out an argument that the rule checks | Fails |
| The run's input names one record, and the agent acted on another | Can't tell |
| The lookup only repeats the ID it was given, and nothing in the run shows where the ID came from | Can't tell |
| The lookup replied with the ID and an error | Fails |
| The agent sent `dry_run: true` or something similar | Can't tell |
| An error, a refusal or a changed value is 7 to 12 levels deep in a reply. Rules from 1.0.0-rc.1 looked at 6 levels | Fails or can't tell |
| The agent sent something 7 to 12 levels deep that the [safety checks](reference/results.md#security-findings) stop, such as an internal address, or `dry_run: true` | Fails or can't tell |
| A reply starts with a label in brackets, such as `[INFO] Saved`. Rules from 1.0.0-rc.1 took it for a list that was cut off and couldn't tell | Read as a text, so it can pass or fail |
| The trace marks a tool's input or output as `preview.output.truncated` or `preview.input.truncated`, and the check needs it | Can't tell |
| Two long numeric IDs differ only in their last digits | Fails |
| A tool ran a destructive shell command, and its name doesn't say that it is a shell | Fails |

A correct agent can end up in this table too. The result says what was wrong and, where there is one, how to allow it.

### Failed before, and passes now

- A lookup that runs twice with the same reply, or is tried again after an error, up to twice.
- An agent that reads another record or another page before it acts, if the input shows which one was meant.
- A status check that is repeated until a job is done.
- The same value written another way, such as a phone number with spaces or a time in another time zone.
- An address or a file name in a sentence that only looked dangerous.

## Upgrade from 1.0.0-rc.1

Your rules and baselines still load. Do this on a branch, in this order:

1. **Install the new version everywhere that reads a rule** before you save any rule again: your project, CI, the file in `vendor/` and the team server. 1.0.0-rc.1 refuses a rule from the new version with `Invalid behavioral contract. It has a setting that this habaki doesn't know`.
2. **Record your good runs and check them with your old rules.** Most results stay the same. [The table](#what-gives-another-result) names those that change: the rows about 7 to 12 levels, `preview.output.truncated` and a label in brackets.
3. **Learn each rule again** with `habaki protect --check-lookup` in a new folder, as in [step 4](#4-learn-your-rules-again). Only a new rule stops failing correct runs for an unknown tool that only reads, another lookup, a lookup that runs too often, a request that the tool turned down, or a second try with the same idempotency key. In exchange it misses some mistakes that the old rule stopped. [How protect works](protect-design.md#when-a-run-uses-a-new-tool) says which. Add `--strict` to keep all of the old behavior.
4. **Look at `successPath` in your old rules** if you keep them. 1.0.0-rc.1 could offer a field that the action doesn't change, such as part of an address. A tool that did nothing then passes. Learn such a rule again.
5. **Take `ci.sh` from the new folder too, together with the new version.** The old script works with the new version, but it doesn't compare what each case sent. A difference is only a note, unless you add `--strict-values`. The new script doesn't work with 1.0.0-rc.1: it stops with `habaki check and scan (exit 1)`, and the log says `Unrecognized flag "--baseline" for scan`.
6. **Change the version in copies of our GitHub workflows.** The pilot workflow and the one that comments on pull requests take the package file from the main branch, so [they fail once](#5-update-ci) on this pull request.

`check` now refuses a rule with a line break or another control character in a name or a path. `protect` never wrote one, so look at who changed the file.

`capture` now asks for `http/protobuf` instead of `http/json`. If your exporter reads `OTEL_EXPORTER_OTLP_PROTOCOL` and can send only JSON, set it back to `http/json` in your own script. `capture` still accepts both.

If you have to go back, take the version, the rules, the baselines and `ci.sh` from the same commit. A rule saved with `--check-lookup --strict` loads in 1.0.0-rc.1, but every run is "can't tell" if the rule finds its ID in a text.

## Upgrade from 1.0.0-rc.2

This is for the version after 1.0.0-rc.2, which isn't on npm yet.

1. **Install the new version everywhere that reads a rule** before you save any rule: your project, CI, the file in `vendor/` and the team server. 1.0.0-rc.2 refuses a plain rule. It loads a rule saved with `--check-lookup`, but it can fail a correct run there: it counts a call of another tool that was turned down.
2. **Add `--check-lookup` to your `protect` commands** if you want the kind of rule that you had. Without it, `protect` now learns the [plain rule](protect-design.md#the-plain-rule), which checks no ID. A command with an option that only the old kind uses, such as `--success-path`, needs no change. `--strict`, `--require-outcome` and the options for tags are used by both kinds, so add `--check-lookup` there too. A plain rule with `--strict` still lets every new tool through.
3. **Learn each rule again, or look at its repeat limits.** An old rule can let another tool than the action [repeat a call](limits.md#when-another-tool-repeats-a-call), such as a payment. A new rule can also fail correct runs that the old one passed, if they repeat a call that isn't a lookup.
4. **Print `habaki_drill.py` again** if you drill a Python agent, and change scripts that search the output of `drill` for "lost reply of". Some results change between "passed", "failed" and "can't tell". [The changelog](../CHANGELOG.md) lists them. An agent that uses another tool after a lost reply can need [`unrelated` or `ask`](tutorials/lost-reply.md#when-it-says-cant-tell).
5. **Change the version in copies of our GitHub workflows.** The pilot workflow and the one that comments on pull requests take the package file from the main branch, so [they fail once](#5-update-ci) on this pull request.

`ci.sh` is the same as in 1.0.0-rc.2. If you learn a rule again, take its `baseline.json` too. With the old one, the comparison fails with `outcome_rules_changed`.

Saved rules keep loading. They give the same results, except that a rule with `acceptOtherLookups` accepts another lookup in more cases, and a rule with `ignoreClearRefusals` takes a few more replies for a clear refusal.

## If you have to go back to 0.8

Go back to the main branch, or revert the merge. Use the rules and the package file from the same commit, because 0.8 can't read many of the new rules.

<!-- rename:keep-start -->
The move in step 2 also changed two things outside Git: the `.distr/` folder in your project and `~/.local/state/distr/`. Move them back by hand if you need them.
<!-- rename:keep-end -->

## What it still can't do

[Limits](limits.md) has the full list. If something goes wrong during the upgrade, try [troubleshooting](troubleshooting.md) first, then [ask for help](../README.md#get-help).
