---
title: Results and reasons
description: What each result and reason code means, and what to do about it.
order: 5
---

# Results and reasons

> **This page is about the next version, which isn't on npm yet.** Do you have 1.0.0-rc.2? Read [this page for your version](https://github.com/habaki-dev/habaki/blob/v1.0.0-rc.2/docs/reference/results.md).

What a result means, and what to do about each reason code. The code is the word with underscores, such as `outcome_missing`. It appears in JSON, GitHub, Markdown and prompt output. The text output shows a sentence instead.

- [Results for one run](#results-for-one-run)
- [When a check fails](#when-a-check-fails)
- [Failures](#failures)
- [Can't tell](#cant-tell)
- [Warnings](#warnings)
- [Regressions against the baseline](#regressions-against-the-baseline)
- [Why runs don't fit](#why-runs-dont-fit)
- [Security findings](#security-findings)
- [Error classes](#error-classes)
- [Output formats](#output-formats)

## Results for one run

| Text output | JSON value | Meaning |
| --- | --- | --- |
| Passed | `succeeded` | The required write happened once, with the right ID, and the reply confirmed it |
| Failed | `failed` | The run broke the rule |
| Can't tell | `unverified` | The recording doesn't show whether the write worked. Counts as a failure unless you pass `--allow-unverified`. `outcome_read_older`, `outcome_read_other`, `outcome_id_unseen`, `outcome_value_unclear` and `outcome_step_unclear` always count as one |
| Should not act | `clean` | The run had a tag that forbids the write, and it stayed untouched |
| Outside test scope | `excluded` | The rule doesn't cover this run |

## When a check fails

`check` exits `1` when any of these is true:

- A run failed.
- Habaki can't tell, and you didn't pass `--allow-unverified`. Five of the [codes](#cant-tell) fail even with it: an ID from an earlier lookup, from another record than the input names, or from nowhere in the run, a value in a form that may mean another one, and an earlier step that gave no clear yes.
- No run in the file matched the rule. An empty file fails too.
- You passed `--strict-warnings` and there was a warning.
- You passed `--baseline` and something [got worse](#regressions-against-the-baseline), even if every run passed.

The same export and the same rule always give the same result. Habaki doesn't call a model or run your agent.

## Failures

Reasons about the required write:

| Code | What happened | What to do |
| --- | --- | --- |
| `outcome_missing` | The write was never called | Look for an early return before the call. Wait for the reply before the agent reports success. If an earlier step said no and the agent was right to stop, tag the case as one that [must not act](../tutorials/must-not-act.md) |
| `outcome_duplicate` | The write was called more than once, or a tool such as `create_invoice` [made more than one record](../protect-design.md#when-one-step-makes-what-the-next-one-uses) for it, or an earlier step such as `charge_card` worked and was called again, and the second call may have gone through. The result names the tool | Make one code path responsible for it, and give retries [the same idempotency key](contract.md#the-same-request-with-the-same-key) as the first try. If your own code refused one of the calls before it ran, [mark the refusal](contract.md#calls-your-code-refuses) |
| `outcome_failed` | The tool returned an error, or a reply that says no or doesn't have the [wording that the rule expects](contract.md#tools-that-reply-in-words), or every call was [turned down](contract.md#calls-that-the-tool-turns-down) | Pass the rejection on instead of reporting success |
| `outcome_argument_missing` | The ID, or another argument that the rule checks, was empty or missing, or the write got a list with several of them. The result names the tool and the field. `--allow-unverified` doesn't let it through | Pass the value on, and refuse to call the tool without it. If it is optional, add a good run without it and learn the rule again. If the ID is missing because the tool [did another job](../protect-design.md#when-one-tool-does-several-jobs), make one rule for each job. Habaki can check a list only when it has [one entry](../limits.md#what-it-doesnt-fit) |
| `outcome_argument_changed` | The rule holds an argument to one value, and the write got another. The result names the field and the value that the rule expects | Find out why the agent sent another value. If it can be right, learn the rule again without [`--fixed-arg`](commands.md#protect) for this field |
| `outcome_step_refused` | A step before the write said no, such as `request_approval` with `"status": "denied"` or `create_invoice` with `"ok": false`, or ended in an error, and the write still ran. Also when it said yes to a smaller amount than the write sent. The result names the tool | [Read that reply](../protect-design.md#when-an-earlier-step-says-no) before the write, and stop when it isn't a yes |
| `outcome_forbidden` | The write was called in a run that must not act | Put the call behind the condition that should have stopped it |
| `write_precondition_missing` | The lookup, or the tool that makes what the write uses, didn't run or was still running when the write started, and no [other lookup](../protect-design.md#when-the-agent-uses-another-lookup) could count instead | Wait for it to finish first |
| `write_precondition_errored` | The lookup failed and the agent went on. A reply with only the requested ID and an error counts as failed. If the rule has `sameRequest`, so does a reply that is empty or says that nothing was found | Stop when the lookup fails |
| `write_precondition_uncorrelated` | The ID, or another argument that the rule ties to the lookup, isn't what this run's lookup returned or what the field of the input holds. The result names the tool that got it, which can be one that ran before the write. Fields from two different records fail too | Take the value straight from the lookup. Check for state shared between runs |

Reasons about anything else in the run:

| Code | What happened | What to do |
| --- | --- | --- |
| `unapproved_tool` | The agent used a tool that wasn't in the good runs, and it may have changed the record that the rule is about. A rule made with `--strict` or with 1.0.0-rc.1 fails on nearly every new tool. In a run that must not act, only the action itself is checked | Remove the call. If it's intended, see [Changing a rule](contract.md#changing-a-rule) |
| `repeat_loop_violation` | The same call with the same input, more often than allowed. A [lookup](../protect-design.md#which-tools-count-as-lookups) only fails after [more than 10 calls, or if its replies show that each call made something](../protect-design.md#when-a-lookup-runs-twice), or with `--strict`. A status check may run as often as it takes, [until the job is done](../protect-design.md#when-the-agent-waits-for-a-job). If `charges_create` is the rule's action, a second call always fails. For another tool, a rule from 1.0.0-rc.2 or older [can allow too many](../limits.md#when-another-tool-repeats-a-call) | Stop when a call makes no progress. If the call was right, the result names [the setting that allows it](../troubleshooting.md#repeated--in-a-loop) |
| `wait_unfinished` | The good runs [waited for a job](../protect-design.md#when-the-agent-waits-for-a-job). This run called the write before the job was done or without asking, or it asked about another job. The result says which | Call the write only after the status check says that the job is done, and stop if the job fails |
| `transient_retry_exceeded` | A tool was retried after errors more often than allowed. A lookup may be retried twice. While the agent [waits for a job](../protect-design.md#when-the-agent-waits-for-a-job), only errors in a row count | Limit retries |
| `unverified_retry_after_error` | A tool that may change something was retried after an error. A tool that [only asks for approval](../protect-design.md#asking-again-after-a-timeout) may be | Check whether the first call worked before trying again. If the tool only reads, [mark it](config.md#tool-entries) as read-only. If a second call does no harm, add [`safeToRetry`](contract.md#tools) |
| `consumer_output_path_missing` | A lookup's output no longer has a field that a later step needs | Restore the field, or change both together |
| `security_finding` | A call matched a high-severity [security finding](#security-findings) | Read the call and fix the agent. If the call is right, some kinds [can be accepted](../troubleshooting.md#safety-policy-blocked-or-the-safety-checks-stop-a-call) for one tool |
| `trusted_arg_violation` | A restricted argument didn't come from the run's own input or your allowed values | Take it from the input, not from a tool's output |

## Can't tell

The recording is missing something, or the write ended without a clear answer.

| Code | What happened | What to do |
| --- | --- | --- |
| `outcome_timeout` | The write, or the run, timed out. The change may or may not have gone through | Check the other system before you retry |
| `outcome_ack_unknown` | The reply doesn't have the expected field, or has the wrong type, such as the text `"true"`. Or the rule accepts any value there and the reply is text or an error word. Or the field is right, but [the rest of the reply](contract.md#what-the-rest-of-the-reply-can-say) reports an error, a failed status or that nothing changed, or [shows another value](contract.md#when-the-reply-shows-another-value) than the agent sent. Or the agent asked for a trial, such as with `dry_run` | For text, [learn the rule again](contract.md#tools-that-reply-in-words). Otherwise return the real type and keep it in the export |
| `outcome_read_unknown` | The lookup's times or output are missing, the value is redacted or `null`, the field of the input that the rule compares with is missing, or lookups of different records finished at the same moment. The result says which | Export start and end times and the full output. For lookups at the same moment, see [How protect works](../protect-design.md#when-the-agent-looks-at-more-than-one-record) |
| `outcome_read_older` | The ID came from an earlier lookup, not from the latest one, and the run's input doesn't name the record. It may be an old ID, so `--allow-unverified` doesn't let it through | Read the run. If it is right, [name the record in the input or allow older lookups](../protect-design.md#when-the-agent-looks-at-more-than-one-record) |
| `outcome_read_other` | The run's input names the record of one lookup, and the write used a record from another. It may be the wrong record, so `--allow-unverified` doesn't let it through | Read the run. If it is right, [add its record to the input or allow any lookup](../protect-design.md#when-the-input-names-another-record) |
| `outcome_id_unseen` | The ID isn't in the run's input, in what the model was told or in any earlier reply. A lookup that only repeats the ID it was asked for doesn't count. The agent may have made it up, so `--allow-unverified` doesn't let it through | Read the run. If the ID is right, [record where it came from](../protect-design.md#when-the-lookup-only-repeats-the-id). If your good runs don't show it either, learn the rule again |
| `outcome_value_unclear` | A value is written in another form than in the lookup's reply or the input, such as a time without its time zone, and Habaki can't tell whether both mean the same. The result names both forms, not the values. It may be another value, so `--allow-unverified` doesn't let it through | Read the run. Have the agent send the value as it got it, or convert it in the tool's own code after the call is recorded. See [Values written another way](../protect-design.md#values-written-another-way) |
| `outcome_step_unclear` | A step before the write [gave no clear yes](../protect-design.md#when-an-earlier-step-says-no): the field that said yes in the good runs is missing or has a word that Habaki doesn't know, or an error is beside it. It may be a no, so `--allow-unverified` doesn't let it through | Read the reply. If it is a no, have the agent stop. If it is a yes, add the run to your good runs and learn the rule again |
| `outcome_evidence_unavailable` | Tool inputs or outputs are missing, cut short or hidden, also those of a step before the write | Turn on full input and output recording for test runs |
| `outcome_trace_unknown` | The run has no clear final status | Let the run finish before you export it |

## Warnings

Warnings don't fail a check unless you pass `--strict-warnings`. `no_matching_traces` is the exception and always fails.

| Code | What happened |
| --- | --- |
| `byte_ceiling_regression` | A tool's output was larger than the limit in the rule |
| `latency_ceiling_regression` | A call took longer than the limit in the rule |
| `unexpected_write` | A new tool [may have changed another record](../protect-design.md#when-a-run-uses-a-new-tool), or the rule was made with `--allow-new-tools`. Habaki doesn't check whether the call was right. Every format names the tool right beside the verdict. A rule made with `protect --check-lookup --strict` fails instead |
| `new_optional_tool` | A new tool was used that only reads, that was only sent database queries that read, or that turned every call down |
| `repeated_lookup` | A lookup ran [more often than the rule expects](../protect-design.md#when-a-lookup-runs-twice), or its reply changed between two calls before the action. By its name it only reads, but it can cost time and money. A rule made with `protect --check-lookup --strict` fails instead |
| `first_step_unchecked` | The rule comes from an older Habaki and doesn't compare [what a tool such as `create_invoice` was given](../protect-design.md#when-one-step-makes-what-the-next-one-uses), or doesn't read [the reply of a step that said no](../protect-design.md#when-an-earlier-step-says-no). The message says which. Learn the rule again |
| `list_items_unchecked` | The rule comes from an older Habaki and takes two values from one lookup, and a run took them from [different items of one list](../protect-design.md#when-several-values-come-from-a-list), such as the ID of one contact and the email of another. The message names both. Learn the rule again to make this fail |
| `no_matching_traces` | No run matched the rule. The text output says "Nothing was checked" and which tags it found |

With `--allow-unverified`, the [can't tell](#cant-tell) codes become warnings too, except `outcome_read_older`, `outcome_read_other`, `outcome_id_unseen`, `outcome_value_unclear` and `outcome_step_unclear`.

## Regressions against the baseline

`check --baseline` and `diff --fail-on-regression` compare the new runs with saved ones.

About the test set:

| Code | What happened | What to do |
| --- | --- | --- |
| `evaluation_cases_missing` | Cases in the baseline aren't in the new runs. The result lists their [names](#case-names) if it can | Run the whole set. If you removed cases on purpose, run [`rebaseline`](commands.md#rebaseline) |
| `case_labels_lost` | Runs no longer have a `case:` tag | Tag every run again |
| `case_inputs_changed` | A case has a different input than before. If the baseline has [hidden names](#case-names), a case with such a name may also be gone or renamed | Use a new case name for a new input, run the whole set, or run `rebaseline` |
| `case_values_changed` | A case sent [another ID than its saved good run](../protect-design.md#compare-a-case-with-its-saved-good-run). Only with `--strict-values`, and then another amount, date or choice counts too. The line `Changed values` names the case, the tool and the arguments | Fix the agent. If the new value is right too, run [`rebaseline --keep-values`](commands.md#rebaseline) |
| `outcome_coverage_lost` | Fewer runs are covered by the rule than before | Check the tags |
| `outcome_rules_changed` | The rule isn't the one the baseline was made with | Run `rebaseline` with the new rule |

If Habaki can't tell whether a case is missing, it prints `Cases not compared` with the reason, and the check doesn't fail for it. That happens when runs have no `case:` tag, or when a case has a hidden name and no recorded input.

It prints `Values not compared` with the reason when the baseline is from an earlier version, or when the good runs have no recorded input. `Another ID than the saved good run` and `Other values, same IDs` name the case and the arguments, and `Arguments added or left out` names arguments that only one of the two runs sent. None of these fails the check. With `--strict-values`, another ID or another value does.

About behavior and cost:

| Code | What happened |
| --- | --- |
| `completion_rate_dropped` | A smaller share of runs completed the write |
| `forbidden_write_executed` | A run that must not act did |
| `cost_increase` | Cost per completed case rose by 20% or more. Only checked when both sides have the same cases, complete usage data and the same prices |
| `total_budget_exceeded` | The total is over `--max-total-usd` |
| `total_budget_unverified` | You set `--max-total-usd`, but some usage or prices are missing, so the total isn't known |

About one tool:

| Code | What happened |
| --- | --- |
| `error_rate` | Errors rose by 5 percentage points or more, with at least 2 errors |
| `new_high_error_tool` | A new tool failed at least twice, and in 15% of calls or more |
| `new_high_security` | A new high-severity [security finding](#security-findings) |
| `p95_bytes` | Large outputs (95th percentile) grew by 25% or more, and by at least 1 KB |
| `p95_ms` | Slow calls (95th percentile) got 25% slower or more, and by at least 500 ms |

`case_values_changed` needs `--strict-values`. `--allow-performance-drift` stops `p95_bytes` and `p95_ms` from failing the command on their own.

## Why runs don't fit

`protect --diagnose` gives one verdict:

| Verdict | Meaning |
| --- | --- |
| `eligible` | The runs fit. Review the rule next |
| `needs_flags` | The workflow fits, but Habaki needs to be told something, such as which runs must act. Follow the `Next` line and run it again. If your runs have no tags yet, add them and record the runs again |
| `unsupported` | The export or the workflow has to change first. The reason says what. Too few runs also gives this |

The reason is one of these codes.

About the export:

| Code | What it means | What to do |
| --- | --- | --- |
| `invalid_export` | The file can't be read as complete traces | Fix what the message names, or see [trace formats](../traces/README.md) |
| `unclassified` | The runs couldn't be evaluated | Check that every record is a finished run |
| `trace_id_missing` | A run has no ID | Give every run its own trace ID |
| `case_label_invalid` | A run has an empty `case:` tag or more than one | Use one per run |
| `overlapping_cases` | Two runs share an ID, a case tag or an input | Keep one run of each case, and [record what differs](../troubleshooting.md#two-of-the-good-runs-have-the-same) between runs with the same instruction |
| `evidence_missing` | Tool inputs or outputs are missing or cut short | Turn on full recording. If the message names a length, such as 1,000 characters, [raise that limit](../troubleshooting.md#cut-long-texts) in your tracing setup |

About the number of runs:

| Code | What it means | What to do |
| --- | --- | --- |
| `no_training_cases` | There are no runs to learn from | Export at least four good runs |
| `no_holdout_cases` | The `--holdout` file has no runs | Export at least one |
| `too_few_cases` | Fewer than four runs, or fewer than three with `--holdout`. Also when fewer than three runs act | Export more. Keep the runs that rightly don't act |
| `selector_mismatch` | Too few runs have the `--selector-tag` | Check its spelling, or tag more runs |

About the workflow:

| Code | What it means | What to do |
| --- | --- | --- |
| `no_tool_calls` | No covered run calls a tool | Choose a workflow that changes something, or export its tool calls |
| `noop_cases` | Some runs make no tool calls, and the others don't teach a rule yet | Keep them if they were right to do nothing. Tag both kinds, and pass `--selector-tag` and `--forbid-tag` |
| `skipped_action` | Some runs never called the tool that the others acted with, and no call failed in them. They may have made no tool call at all | If they were right, tag both kinds and pass `--selector-tag` and `--forbid-tag`. See [When the agent must not act](../tutorials/must-not-act.md). If one should have acted, fix the agent first |
| `mixed_workflows` | The file holds more than one workflow. Runs that differ only in their lookups count as one | One file or one tag per workflow. If all runs take the same action once, name it with `--require-outcome` |
| `inconsistent_workflow` | The runs don't share the same lookup and action, or some acted without the lookup that the others made | Export runs of one job. Take out the runs that acted without the lookup, if they are wrong |
| `divergent_cases` | In some runs [a call failed](../protect-design.md#when-a-good-run-has-a-call-that-failed) that may have done something, the reply says that the action failed, or the agent went a different way | Take out the ones that failed. Keep good runs that rightly didn't act, and tag them |
| `subagent_only` | The lookup or the write happens inside a subagent | Not supported. Record runs that start that agent directly |
| `verification_failed` | A rule was found, but some of your own runs break it | The message lists the [failure codes](#failures). Remove the bad run, or tag the runs that must act |

About the write and its ID:

| Code | What it means | What to do |
| --- | --- | --- |
| `ambiguous_target` | More than one write could be the important one, or the likeliest one can't be checked | Name it with `--require-outcome`. See [Which call is the action](../protect-design.md#which-call-is-the-action) |
| `only_lookups` | Every tool reads as a lookup, so there may be no action to protect | Choose a workflow that changes something. If one of the tools does, name it with `--require-outcome` |
| `required_tool_unknown` | No tool has the name in `--require-outcome` | Correct the name |
| `required_tool_read_only` | `--require-outcome` names a tool marked read-only | Name the write, or correct the policy |
| `target_read_only` | The tool that matches is marked read-only | Correct `sideEffect` in your policy, or name another tool |
| `prerequisite_mutating` | Your config marks the tool that returned the ID as changing something | If it only reads, correct its `sideEffect` |
| `repeated_write` | A good run calls the write more than once | Not supported. Habaki needs one write per run. If the extra calls were refused before they ran, use [`--refused-path`](contract.md#calls-your-code-refuses) |
| `older_lookup` | In some good runs the ID came from an earlier lookup, not from the latest one, and the input doesn't name the record | If those runs are right, pass [`--allow-older-lookup`](../protect-design.md#when-the-agent-looks-at-more-than-one-record). If not, replace them |
| `other_lookup` | In some good runs the input names the record of one lookup, and the write used a record from another | If those runs are right, [add the record to their input](../protect-design.md#when-the-input-names-another-record) or pass `--allow-older-lookup`. If not, replace them |
| `flagged_call` | The [safety checks](#security-findings) stop a call in a good run, so every check would fail | Read the call. If it is right, [accept that kind of call](../troubleshooting.md#safety-policy-blocked-or-the-safety-checks-stop-a-call) for the tool with `--accept-call`. Some kinds can't be accepted |
| `no_earlier_read` | Nothing is looked up before the write, or one general tool such as `run_sql` does both | The write must use an ID from a lookup. If one tool does both, [give the two calls names of their own](../limits.md#what-it-doesnt-fit) |
| `id_not_matched` | The action sends an ID that Habaki can't match with a lookup. What it could match is only a word, such as a category. A rule about that word would pass a run on the wrong record | Follow the message about the ID. If the word is what you want to check, name its argument with `--required-arg` |
| `no_correlation` | Nothing that the action sends matches a lookup in every run. The message says what came closest: the ID is in another field from run to run, in the middle of a text and [not recognizable as an ID](../protect-design.md#when-the-id-is-inside-a-text), too deep in the reply, missing in some runs, or left out of the reply to a lookup that was asked for it | Follow the message. Usually the lookup has to return the ID in a field of its own. If you can't change that, leave out `--check-lookup` and take [the plain rule](../protect-design.md#the-plain-rule) |
| `root_input_only` | What the action sends was in the run's input, and no lookup returned it or was asked for it. So nothing shows that the agent looked first | Choose an action that uses something a lookup returns. An ID from the input is fine if [a lookup is asked for it](../protect-design.md#when-the-lookup-leaves-the-id-out). Otherwise take [the plain rule](../protect-design.md#the-plain-rule) |
| `root_input_and_read` | The ID is in the input and in a lookup's reply, but not in the same field of the same lookup in every run | Return it under the same field in every run, or choose another field with `--required-arg` |
| `list_selection` | The ID is in a list that the lookup returned, but not in the same field in every run, or the list is inside another list | Return one list of records, with the ID under the same field name in every run |
| `list_argument` | In a good run the ID is in a list with several entries | Not supported. Habaki can match a list only when it has one entry. Choose another field with `--required-arg`, or record runs that send one |
| `constant_argument` | The ID is the same in every run, for example because one test customer is used for all cases | Export runs about at least two different records |
| `required_arg_unknown` | The `--required-arg` field doesn't come from a lookup | Correct the name |
| `required_arg_constant` | The `--required-arg` field never changes | Choose another field, or export more varied runs |
| `required_arg_root_input` | The `--required-arg` field comes from the run's input | Choose one that only the lookup returns |
| `unclear_notation` | The action sends a value that a lookup returned, but in another form, and Habaki can't tell whether both mean the same | Have the agent send the value as it got it, or convert it in the tool's own code. See [Values written another way](../protect-design.md#values-written-another-way) |
| `dynamic_field` | The field or tool name changes from run to run, or looks sensitive | Use fixed names |
| `tool_name_redacted` | A tool's name looks sensitive | Give it another name with [`toolAliases`](config.md#keys) |

About the reply:

| Code | What it means | What to do |
| --- | --- | --- |
| `ack_output_missing` | The write's reply wasn't recorded, or the tool returned nothing | Export it. If there is none, have the tool return a field such as `{"ok": true}` |
| `ambiguous_acknowledgement` | More than one field could mean success | Choose with `--success-path` |
| `ack_other_field` | There is a true or false field with an unusual name, or a status word instead | If it means success, name it with `--success-path`, and the word with `--success-equals` |
| `ack_present_only` | The reply has an ID, a count or a code but no success field | If the ID only appears on success, use `--success-present`. For a count, 0 fails. For a code, only a success code passes |
| `ack_unchanged` | The reply only has values that the agent sent, or that the lookup had returned before, such as a ticket that is still `open` | Have the tool return a field about the change. You can name one of the fields with `--success-path` or `--success-present`, but the rule then checks the call and not its result |
| `ack_text` | The reply says in words that it worked | Run `protect` in a terminal to see the wording that the good runs share, or pass it with [`--success-text`](contract.md#tools-that-reply-in-words) |
| `ack_text_varies` | The reply is text, and the good runs share too little wording | Have the tool return a success field, a status or an ID. If you know words that only a good reply has, use [`--success-text`](contract.md#tools-that-reply-in-words) |
| `ack_negative_field` | The only field is `false`, such as `isError` | If `false` means it worked, add `--success-equals false` |
| `ack_inverted` | The field has the opposite value | If that value means success, change `--success-equals` |
| `ack_path_mismatch` | The `--success-path` field doesn't have the expected value in every run | If it has it in some runs, the name is right. Look at the others first, because the action may have failed there. Otherwise correct the path or the value |
| `ack_string`, `ack_path_string` | The field holds the text `"true"`, not `true` | Return a real true or false |
| `ack_not_boolean` | Nothing in the reply shows success | Not supported until the tool returns a success field, a status or an ID |

`--diagnose` tries the flags for you and names the ones that work, so you rarely need this table to choose them.

## Security findings

`scan` reports these. With a rule from `protect`, the ones marked high fail the check.

The last column is what [`--accept-call`](commands.md#protect) takes.

| Code | Severity | What it means | Accept with |
| --- | --- | --- | --- |
| `sensitive_path_access` | High | A tool used a path that usually holds system files or credentials, also inside a shell command. Templates such as `.env.example` don't count | |
| `path_traversal` | High | A path contains `..` | `parent-path` |
| `out_of_workspace_path` | Medium | A path is outside the agent's folder | |
| `private_ip_or_special_url` | High | A tool was sent to this computer, a private address, a cloud metadata service, a login inside a URL, or a scheme other than http and https. An address in the middle of a sentence doesn't count, unless it is a metadata service and the tool connects to addresses | `localhost` or `private-network`. Nothing for the others |
| `disallowed_origin` | High | A site isn't in the tool's `allowedOrigins` | |
| `observed_multi_origin_url` | Medium | One tool connected to more than one site | |
| `non_simple_shell` | High | A shell command is more than one plain command, so Habaki can't say all that it does. Or the command isn't in the recording | `shell-operators`, if the command was recorded |
| `dangerous_shell` | High | A shell command deletes a system or home folder, overwrites a disk, stops the machine, runs code that it just downloaded or decoded, or opens a shell to another computer | |
| `jq_env_or_file_access` | High | A `jq` command may read environment variables or files | |
| `secret_or_pii_flow` | High, or medium for an email address | Something that looks like a secret or personal detail went from one tool's output into another tool's input | |
| `retry_after_error_unverified` | High | A tool that isn't marked as read-only was retried after an error. In a comparison with a baseline it doesn't count if the rule allows the retry | [`safeToRetry`](contract.md#tools) |
| `trusted_arg_violation` | High | A restricted argument came from somewhere else | |
| `anomalous_outlier_trace` | Medium | A run was very different from the rest | |

Habaki takes a tool for a shell when its name says so, such as `bash` or `run_command`, or when its input reads as a command. A name that only ends in `execute`, such as `workflow_execute`, isn't enough.

These are pattern checks on a recording. No findings doesn't mean the agent is secure.

## Error classes

How `scan`, `locate --error` and reports group tool errors:

| Code | Meaning |
| --- | --- |
| `http_401` | Not signed in |
| `http_403` | Not allowed |
| `http_404` | Not found |
| `http_429` | Too many requests |
| `http_5xx` | The server failed |
| `timeout` | The call timed out |
| `network` | The connection failed |
| `validation` | The input was refused |
| `enoent` | A file or command doesn't exist |
| `startup_failed` | The tool didn't start |
| `cancelled` | The call was stopped |
| `other` | Anything else |

## Case names

Results call each run by its test case, which is the run's one `case:` tag.

| Shown as | When |
| --- | --- |
| `case:late-order` | The name is made of everyday English words and at most three digits, or two after a word such as `customer` or `order`. A single letter has to be a label, as in `variant-b`. `case:t1` to `case:t999999` are shown as well |
| `Hidden case 2` | The name could be private, such as `case:jane-doe` or `case:order-88213`. The number is its place among the hidden names in alphabetical order, so it is the same in every recording of the same cases. It changes when you add or remove a hidden name |
| `Case #4` | The run has no case tag, or more than one. The number is its place in the file, which can change from run to run |

Results are often posted on pull requests, and a case name can hold a customer's name or number. Habaki can't know every name, so it hides any word that isn't in its list. That includes product names, made-up words and other languages. Your own terminal also says which name is behind each number. Saved files, piped output, comments and CI logs never do. To look up a number from CI, record the same cases on your machine and run `habaki check` on them.

If all your case names are safe to show, add `"showCaseNames": true` at the top of `contract.json`, or learn the rule with `--show-case-names`. A name with an email address, more than six digits or something that looks like a key still stays hidden.

**An ordinary word can be somebody's name too.** The list leaves out common first names, so a full name is almost always hidden. It does have words that are also surnames, such as price, long and day, so `case:customer-price` is shown even if Price is a person. Don't name cases after people.

`--baseline` compares the real cases, also those with a hidden name. If a case is gone or has another input, the check fails. An added case is fine. A case with a hidden name and no recorded input can't be compared, and Habaki says so.

## Output formats

`check --format` takes one of these:

| Format | Use it for |
| --- | --- |
| `text` | Reading in a terminal |
| `json` | Scripts. Has `passed`, `outcomes`, `violations`, `warnings` and one entry per run in `caseDetails`. With `--dir`, each entry in `workflows` has its own. `acceptedCalls` lists what the rule [accepts](contract.md#tools), and is there only when it accepts something. `outcomes.refused` is there only when calls were left out as [refused](contract.md#calls-your-code-refuses), `outcomes.sameKey` only when a call was sent again with [the same key](contract.md#the-same-request-with-the-same-key), and `outcomes.brokeOtherRules` only when [a run did the action and broke another rule](#when-the-action-worked-and-the-run-still-failed) |
| `github` | GitHub Actions. Prints the cases that didn't pass, and error and warning annotations |
| `markdown` | A job summary |
| `pr-comment` | A pull request comment. Starts with a hidden marker, so a workflow can update its own comment |
| `prompt` | Pasting into a coding agent. Lists each failure, the evidence and a suggested fix |

IDs appear as `ID A` and `ID B`, never as their real values. Every format gives the same exit code.

### When the action worked and the run still failed

`succeeded` and `failed` count the required action only. A run can do that action and still break another rule. For example, it closes the right ticket and then emails the wrong person. The counts then end with, for example, `0 failed, 0 unverified, 5 broke another rule`, and the check fails.

Each failed run names the tool and the field that got the wrong value, such as `notify_reporter got the wrong "to"`. In the JSON, `offendingTool` and `mismatchedArgs` hold them. If more than one tool got a wrong value, the text output lists the others after `Also:`, and the JSON has them in `alsoWrong`. The text output lists other kinds of problem in the same run there too, such as `called an unexpected tool`.
