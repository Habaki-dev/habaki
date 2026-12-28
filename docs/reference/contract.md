---
title: Contract file
description: Every field in contract.json, the rule that habaki check applies.
order: 4
---

# Contract file

> **This page is about the next version, which isn't on npm yet.** Do you have 1.0.0-rc.2? Read [this page for your version](https://github.com/habaki-dev/habaki/blob/v1.0.0-rc.2/docs/reference/contract.md).

`contract.json` is the rule that `check` applies. `protect` writes one from your good runs, and `contract` writes one from a scan report. It is plain JSON, so you can read it in a pull request and edit it by hand. `check` refuses a file with a missing or invalid value.

This is a rule for a ticket-routing agent. Every run tagged `route-required` must call `tickets_route` once, with the ID that `tickets_lookup` returned, and get a reply with `receipt.acknowledged` set to `true`. Runs tagged `draft` must not call it.

```json
{
  "schemaVersion": 2,
  "generatedAt": "2026-12-22T22:49:26.235Z",
  "contracts": [
    {
      "contractId": "contract_c_24d983aa",
      "clusterId": "c_24d983aa",
      "agentScopeId": "root",
      "canonicalSkeleton": ["tickets_lookup", "tickets_route"],
      "selector": { "agentScopeId": "root", "tagsAny": ["route-required"] },
      "hardInvariants": {
        "enforceApprovedTools": true,
        "approvedTools": ["tickets_lookup", "tickets_route"],
        "writePreconditions": [
          {
            "writeTool": "tickets_route",
            "requiredReadTool": "tickets_lookup",
            "correlatedArgPath": "ticket_id",
            "correlatedSourcePath": "$.ticket.id"
          }
        ],
        "outcome": {
          "canonicalToolKey": "tickets_route",
          "requiredArgPath": "ticket_id",
          "successPath": "$.receipt.acknowledged",
          "successEquals": true,
          "forbidTagsAny": ["draft"]
        },
        "consumerOutputPaths": [
          { "canonicalToolKey": "tickets_lookup", "requiredSuccessPaths": ["$.ticket.id"], "emptyArrayTolerant": true }
        ],
        "failOnHighSeveritySecurity": true,
        "failOnRepeatLoops": true,
        "failOnUnverifiedRetry": true
      },
      "parallelGroups": [],
      "tools": {
        "tickets_lookup": {
          "canonicalToolKey": "tickets_lookup",
          "sideEffect": "unknown",
          "verified": false,
          "maxExactRepeats": 1,
          "maxTransientRetries": 0,
          "softMaxBytes": 1024,
          "softMaxMs": 1000
        }
      },
      "softDrift": { "byteHeadroomMultiplier": 1.5, "latencyHeadroomMultiplier": 1.5, "warnOnNewOptionalTools": true }
    }
  ]
}
```

## Top level

| Key | Meaning |
| --- | --- |
| `schemaVersion` | `1` without an `outcome`, `2` with one, and `3` if a rule also [compares an argument with the run's input only](#writepreconditions) or has [`preparingSteps`](#preparingsteps), [`waits`](#waits), [`stepReplies`](#stepreplies) or a rule with [`sameItem` or `inText`](#writepreconditions). A Habaki that doesn't know the number refuses the file instead of checking less |
| `generatedAt` | When the file was made |
| `showCaseNames` | Optional. `true` shows every [case name](results.md#case-names) in results, except those with an email address, a long number or a key. Without it, a name that could be private shows as `Hidden case 1`. Set by `--show-case-names` |
| `contracts` | One or more rules. A run is checked against every rule that selects it |

## Each rule

| Key | Meaning |
| --- | --- |
| `contractId`, `clusterId` | Names for the rule and the workflow it came from. They appear in results |
| `agentScopeId` | `root` for the main agent. Calls by subagents aren't part of the rule |
| `canonicalSkeleton` | The usual order of calls, for the reader. `check` doesn't enforce it |
| `selector` | Which runs the rule applies to |
| `hardInvariants` | What fails the check |
| `parallelGroups` | Calls that ran side by side (`stageId`, `tools`), for the reader. `check` doesn't enforce them |
| `tools` | Limits for each tool |
| `softDrift` | What only warns |

## selector

| Key | Meaning |
| --- | --- |
| `tagsAny` | Runs with at least one of these tags. Set by `--selector-tag` |
| `allTraces` | `true` for every run, including runs with no tool calls. Set by `--all-traces` |
| `requiredTools` | Runs that call all of these tools. Not allowed together with an `outcome`, because a run that skipped the write would then not be checked |
| `agentScopeId` | Same as on the rule |

A rule with an `outcome` needs either `tagsAny` or `allTraces`.

## hardInvariants

| Key | Meaning |
| --- | --- |
| `outcome` | The write that must happen. See [below](#outcome) |
| `writePreconditions` | The lookup that must finish before a write. See [below](#writepreconditions) |
| `preparingSteps` | Optional. The tools that make or prepare what the write uses. See [below](#preparingsteps) |
| `waits` | Optional. The status checks that have to say that a job is done. See [below](#waits) |
| `stepReplies` | Optional. What earlier tools have to reply before the write may run. See [below](#stepreplies) |
| `enforceApprovedTools` | `true` fails a run that uses a tool outside `approvedTools`. With an `outcome`, a tool that your policy marks as verified and read-only only warns. The next two keys let more tools through. `--allow-new-tools` sets this to `false` |
| `warnOnNewReads` | `true` warns, instead of failing, about a new tool whose name says that it only reads or calculates, or that was only sent [database queries that read](../protect-design.md#when-a-run-uses-a-new-tool). Left out with `--strict` and in rules from 1.0.0-rc.1 |
| `acceptOtherLookups` | `true` lets [another lookup](../protect-design.md#when-the-agent-uses-another-lookup) take the place of `requiredReadTool`, if that one never ran and the other opened the same record before the action. Left out with `--strict` and in rules from 1.0.0-rc.1 |
| `warnOnSeparateWork` | `true` warns, instead of failing, about a new tool that was used on another record than the action, if the agent had opened that record before. [How Habaki tells](../protect-design.md#when-a-run-uses-a-new-tool). Left out with `--strict` and in rules from 1.0.0-rc.1 |
| `approvedTools` | Tools the rule expects |
| `consumerOutputPaths` | Fields a tool's output must contain because a later step uses them: `canonicalToolKey`, `requiredSuccessPaths`, and `emptyArrayTolerant`, which accepts an empty list |
| `failOnHighSeveritySecurity` | Fail on a [security finding](results.md#security-findings) of high severity |
| `failOnRepeatLoops` | Fail when a tool is called with the same input more often than `maxExactRepeats` |
| `warnOnRepeatedLookups` | `true` warns, instead of failing, about a [lookup that runs too often](../protect-design.md#when-a-lookup-runs-twice), up to 10 times. Left out with `--strict` and in rules from 1.0.0-rc.1 |
| `ignoreRefusalsBeside` | `true` doesn't count a call of another tool than the action if it was [clearly turned down](#calls-that-the-tool-turns-down), the agent did something about it, and the request then went through. Left out with `--strict` and in rules from 1.0.0-rc.1 |
| `failOnUnverifiedRetry` | Fail when a tool that may change something is called again after an error |

### outcome

| Key | Meaning |
| --- | --- |
| `canonicalToolKey` | The tool that must be called exactly once |
| `requiredArgPath` | The argument that must match the lookup, such as `ticket_id` |
| `successPath` | The field in the reply that proves success, such as `$.receipt.acknowledged` |
| `successEquals` | The value it must have: `true` (default), `false`, or a status word such as `"created"`. The text `"true"` doesn't count as `true` |
| `successPresent` | `true` accepts any ID or similar value at `successPath`. Use it instead of `successEquals`, for tools that return an ID only when they worked. A value with spaces, an error word such as `FAILED`, and any text when `successPath` is `$` all give "can't tell". So does a word in letters other than a to z. A 0 fails. In a field such as `statusCode` or `exit_code`, only a success code counts |
| `successText` | The wording of a text reply that worked, such as `"Ticket # assigned"`. Use it instead of `successEquals`. See [below](#tools-that-reply-in-words) |
| `successArg` | The name of an argument of the write, such as `assignee_id`. The reply has to show its value at `successPath`. Use it instead of `successEquals`, for tools that send the changed record back |
| `acceptDespite` | Optional list of `"error"`, `"failed_status"`, `"no_change"` and `"dry_run"`. A reply that has one of these [beside the success](#what-the-rest-of-the-reply-can-say) is "can't tell", unless it is listed here. `protect` lists what your good runs had, and says so in the preview |
| `shownArguments` | Optional list of arguments that the tool sends back, such as `{"argPath": "enabled", "replyPath": "$.enabled", "values": [true]}`. A reply with another value than the agent sent is "can't tell". See [below](#when-the-reply-shows-another-value) |
| `fixedArguments` | Optional list of arguments that have to keep one value: `argPath` and `value`. Another value fails with `outcome_argument_changed`. Set by `--fixed-arg` |
| `forbidTagsAny` | Runs with these tags must never call the tool |
| `forbidOnExcluded` | `true` means no run outside `tagsAny` may call the tool |
| `refusedPath` | Optional. The field in the reply that says the call was refused before it did anything, such as `$.refused`. See [below](#calls-your-code-refuses) |
| `refusedEquals` | The value that means refused: `true` (default), `false`, or a status word such as `"refused"` |
| `ignoreClearRefusals` | Optional. `true` leaves out a call whose reply only says what was wrong with the request, if the agent then sent another one. See [below](#calls-that-the-tool-turns-down). Left out with `--strict` and in rules from 1.0.0-rc.1 |
| `retryKeyPath` | Optional. The argument by which the service recognizes a second try, such as `idempotency_key`. The same request sent again with the same key then counts as one call. See [below](#the-same-request-with-the-same-key) |
| `allowOlderLookup` | Optional. `true` accepts a write on any record that the run looked up before it, not only the latest, and even if the run's input names another. If the rule also matches the ID with the run's input (`correlatedRootInputPath`), the ID still has to match that. See [How protect works](../protect-design.md#when-the-agent-looks-at-more-than-one-record). Set by `--allow-older-lookup` |
| `idSeenEarlier` | Optional, and only with `onlyOnce`. `true` wants the value of `requiredArgPath` somewhere earlier in the run: in its input, in what the model was told or in an earlier reply. See [The plain rule](../protect-design.md#the-plain-rule). Set by `--id-seen-earlier`. 1.0.0-rc.1 and 1.0.0-rc.2 refuse a rule with this key |
| `onlyOnce` | Optional. `true` makes the plain rule, which `protect` learns first: the action runs exactly once and its reply shows no failure. The rule then has no `requiredArgPath`, `successPath` or `writePreconditions`, and `enforceApprovedTools` is `false`. It can have `ignoreClearRefusals` and `retryKeyPath`. With `idSeenEarlier` it also has `requiredArgPath`. See [The plain rule](../protect-design.md#the-plain-rule). 1.0.0-rc.1 and 1.0.0-rc.2 refuse a rule with this key |

#### How a reply proves success

| The tool replies with | What `protect` does | What fails the check |
| --- | --- | --- |
| `{"ok": true}`, also as `success`, `succeeded` or `acknowledged` | Uses it | `false`, or no such field |
| `{"assigned": true}` or `{"isError": false}` | Asks you | The other value |
| `{"status": "created"}` or another common word for done | Uses it, unless the lookup had returned the same status for that record | Any other word. The message says that it differs, and says "failed" only for words such as `rejected` |
| The same record with another status than the lookup returned, such as `"exchange requested"` after `"delivered"` | Uses it, if every good run ends with the same word. A word for a failure, or one that records often have, such as `"open"`, doesn't count | Any other word |
| `{"status": "open"}`, `"pending"` or an unusual word, when no lookup showed another status before | Asks you. A record can be open before and after | Any other word |
| The record, as in `{"ticket": {"id": "TK-1", "assignee_id": 55}}` | Uses the field that shows what the agent sent, if the lookup had something else there. The other fields may differ | The old value, `null`, or no such field |
| A new ID, as in `{"id": "re_91"}` | Asks you, because some tools return an ID when they fail | An empty value, or an error word |
| A count, as in `{"rowCount": 1}` | Asks you, because a search returns a count too | 0 |
| A code, as in `{"statusCode": 200}` or `{"exit_code": 0}` | Asks you | Any code that isn't a success |
| A sentence | Asks you to confirm [the wording](#tools-that-reply-in-words) | Any other wording |
| Only what was sent, or what the lookup had returned before, also deeper in the record, such as an address | Says that this proves nothing (`ack_unchanged`). You can still save a rule that checks the call and not its result | Depends on the field you choose |
| Nothing, `{}`, `[]`, `"true"` as text, or a list of results | Saves nothing | |

If the tool is yours, `{"ok": true}` on success and `{"ok": false}` on failure is the simplest reply to check.

#### What the rest of the reply can say

The field that proves success can be contradicted by the rest of the reply. These give "can't tell" (`outcome_ack_unknown`), which fails the check:

- `{"ok": true, "error": "ticket locked"}`: a filled error field, also under names such as `errors`, `userErrors`, `err` or `failure_reason`. So is `"isError": true`, `"success": false`, a `failed` count above 0, `"partial": true`, or a part of `results` that failed.
- `{"ok": true, "status": "failed"}`: a status word for a failure or for a partial success, a code from 400 to 599, or an exit code that isn't 0. A word that the agent asked for, such as `rejected` after it sent `reject`, doesn't count.
- `{"acknowledged": true, "modifiedCount": 0}`: every count of changed rows is 0, the list of changed rows in `data` or `rows` is empty, `changed` or `updated` is `false`, or `dry_run` is `true`. So is a request with an argument such as `"dry_run": true`, `"validate_only": true` or `"simulate": true`, whatever the reply says. With `"matchedCount": 1` it passes, because the record was found and already had that value.

Habaki looks at the top of the reply, at the objects around the field in the rule, and inside a wrapper such as `data` or `result`. It doesn't look at other records in the reply, which can have an old error of their own. If the wrapper holds a record with an ID, Habaki looks there for an error but not at its status.

These pass, because Habaki can't tell them from a success. The preview says so:

- **Work that isn't done yet:** `{"ok": true, "status": "pending"}`, also `queued` or `pending_approval`. A new record is often pending when all went well.
- **A failure in words that Habaki doesn't know:** a status such as `cancelled`, an error in a field such as `warning` or `message`, or a field name or status word in another language, such as `{"ok": true, "status": "fehlgeschlagen"}`. An `error` field counts in any language.

An agent that restarts failed jobs gets such replies when it is right. If one of your good runs has one, `protect` accepts that kind from then on, and the preview says so. If a correct run fails later, add it to the good runs and learn the rule again.

#### When the reply shows another value

The agent sends `"enabled": true`, and the tool replies `{"ok": true, "enabled": false}`. The switch is probably still off, so this is "can't tell" (`outcome_ack_unknown`), which fails the check.

A tool can also be right when it answers with another value. It may round an amount, shorten a title or cap a limit. So `protect` looks at the good runs first and saves an entry in `shownArguments` only if every one of them got back what it sent. An entry has these keys:

| Key | Meaning |
| --- | --- |
| `argPath`, `replyPath` | The argument, and the field of the reply that has to show it |
| `values` | The good runs sent these values and got them back. If the agent sends one and the reply has another, the run is "can't tell" |
| `showsChange` | `true` means that the good runs sent different values and the reply followed them. If the reply still has the value that a lookup had returned before the action, the run is "can't tell". That doesn't count if the agent left the choice to the tool, such as with `auto` or `default`, or if the old value is the sent number rounded |

Spelling doesn't count: `in_progress` and `In Progress` are the same. Neither does a sum: if a lookup returned 100 credits, the agent sent 50 and the reply has 150, the tool added them. A field that is missing or hidden in the reply isn't compared.

`values` holds only `true`, `false`, numbers of up to three digits, currency codes and everyday words such as `closed`. Values of fields that usually hold a name, an email address, an ID or something private, such as `cvv`, `age` or `salary`, are left out. So are numbers in fields that a tool adds to, such as `quantity` or `credits`, unless a lookup shows what was there before.

These pass:

- A value that no good run sent, unless the reply still has the old one.
- A field in which one good run got another value back. The preview names it.
- A field with another name in the reply than in the request, such as `enabled` and `is_active`.
- A reply about another record, such as `{"ok": true, "ticket_id": "TK-2"}` after the agent sent `TK-1`.

If a correct run fails here, add it to the good runs and learn the rule again.

#### Tools that reply in words

Many tools answer with a sentence, such as `Ticket 4522 assigned to billing`, and answer with another sentence when something goes wrong. So a rule can't accept "any reply". When the reply is text, `protect` works out the wording that every good run shares and asks you to confirm it:

```json
"successPath": "$",
"successText": "Ticket # assigned to billing"
```

- `#` is a number, an ID, an email address or a link. An ordinary word never fits, so `Ticket not assigned` fails. Neither does 0, so `0 rows updated` fails. Where a good run had a 0, `protect` writes `#0`, which is any number: `# rows updated, #0 errors`. After a number, `unit` and `units` count as the same word.
- `*` is one word, or the part of a word that changes, as in `PO-*`. Two or more in a row, `* *`, are one to six words, for names and titles. A word such as `not` or `failed` doesn't fit, unless the title is in quotes.
- A last word `...` is any text, or none.
- Everything else has to be the same, including capitals. Extra spaces, line breaks and Markdown stars don't matter.
- `protect` puts `*` only where a month, a day or a word that the run already had can change, such as a name that the lookup returned. If the good runs differ in another word, as in `Order 1 was placed` and `Order 2 was accepted`, it saves nothing, because `rejected` could be there next time. If you know words that only a good reply has, pass them yourself.
- Any other reply fails with `outcome_failed`, whatever it says. Habaki doesn't look for words that mean failure, so an error it has never seen fails too.
- If you change the tool's wording, correct replies fail as well. Learn the rule again.
- A word that was the same in every good run stays fixed, such as `billing` above. A correct run that assigns to `returns` then fails. To avoid that, learn from runs that have both. The preview points out fixed words that the agent sent itself.
- The fixed words are saved in `contract.json`. Habaki puts `#` or `*` in place of numbers, IDs, email addresses and links, but a name that is the same in every good run stays in. Read the wording before you commit it.

**Read it as a skeptic before you approve it.** `Order # ...` would also fit `Order 12 was rejected`, and `# rows updated, #0 errors` fits `2 rows updated, 3 errors`. If a failure could fit, or if `protect` says that the good runs don't share enough wording, change the tool so that it returns a field such as `{"ok": true}`. That is the better fix in any case.

In a terminal, `habaki protect` shows the wording and you pick it. In a script, pass it yourself: `--success-text 'Ticket # assigned to billing'`, with `--success-path '$.message'` if the text is in a field.

#### Calls that the tool turns down

An agent sends a refund with the wrong card, the tool replies `Error: card not valid for this order`, and the agent sends it again with the right one. That is one refund. With `ignoreClearRefusals`, which `protect` saves by default, the first call doesn't count if all of this is true:

- The whole reply is an error, such as a text that starts with `Error`, `{"error": "..."}` or `{"success": false, "message": "..."}`. Only fields that the agent sent may stand beside it, with the same name and value. So `"refunded_amount": 16` counts as a refund.
- It says what was wrong with the request, in English: not found, invalid, required, not allowed, cannot be, declined or similar.
- Nothing in it leaves open what happened. A timeout, a lost connection, a server error, too many requests, "already refunded", "in progress", "cannot be confirmed", "held for review", "cannot be undone" and an error without a reason all count. So does an error about something beside the action, such as an email, a webhook, a file or a database table.
- The agent sent a different request afterwards. The same request again counts, and so does any call after the one that worked.

**Tools that the rule isn't about** follow nearly the same rules, with `ignoreRefusalsBeside`. `close_card` replies `The card cannot be closed. Only ACTIVE cards can be closed`, the agent unfreezes the card and sends the same request again. The first call doesn't count, if

- another tool that isn't a lookup worked between the refusal and the call that went through, or the agent sent a different request
- the request hadn't gone through before
- the same request was turned down 10 times at most

If the card is then closed twice, the run still fails. A tool that runs whatever it is given, such as `bash`, isn't covered.

A run where every call of the action was turned down fails with `outcome_failed`. The line under the verdict shows `Calls: 1 refused, not counted`.

**What you lose:** Habaki believes the reply. If a tool does the work and then only reports an error about something else, such as `Error: address not found`, a second call after it isn't noticed. If your tool can do that, save the rule with `habaki protect --check-lookup --strict`, which counts every call.

#### The same request with the same key

A refund times out, and the agent sends it again with the same idempotency key. A service that goes by the key pays once, so this is one refund. `retryKeyPath` names the argument with the key. Habaki then counts such calls as one if all of this is true:

- Every argument is the same in each call, also the key.
- None of the earlier calls had clearly worked. Once the action has worked, another call fails the run, also with the same key.
- Each call started after the one before it had ended, and there are at most three.
- The replies don't name two results, such as `re_1` and then `re_2`.

The first try may have done the work, so everything that has to come before the action has to come before the first try. The last call then has to say that it worked, as usual. If it timed out too, the result is "can't tell". The line under the verdict shows `Calls: 1 sent again with the same key, counted once`.

`protect` saves the setting if the argument's name has `idempot` or `dedup` in it and every good run sent another key. The preview says so. A `request_id` isn't taken for a key, because it is often a new one for each try. If your service goes by an argument with another name, add `"retryKeyPath": "request_id"` to the `outcome` of the rule, and run [`rebaseline`](commands.md#rebaseline).

**What you lose:** Habaki can't know whether the service really honors the key. If it ignores the key, a second refund isn't noticed. Habaki also looks at one run at a time, so it doesn't notice two runs that use one key for different refunds. Leave the setting out then, or save the rule with `habaki protect --check-lookup --strict`. If your traces hide the key, Habaki can't compare it and the second call fails the run.

#### Calls your code refuses

Some agent loops turn a write down before it runs, for example because the model asked for the lookup and the write in the same turn. The model reads the lookup and asks again with the same request. The trace then shows two requests and one write. By default Habaki counts both and fails the run, because the same request may have gone through the first time.

If your own code refuses the call, have it say so in a field of its own, and record that reply in the trace:

```json
{ "refused": true, "error": "Not run. Read the lookup result first, then ask again." }
```

Then learn the rule with `--require-outcome refunds_create --refused-path '$.refused'`, or add `"refusedPath": "$.refused"` to the `outcome` of a rule you already have. A changed rule needs a new baseline, so run [`rebaseline`](commands.md#rebaseline) afterwards.

Set the field only where your own code decides not to send anything. Never set it where you catch an error: a timeout, a lost connection or an error from the other system may still have gone through. Habaki can't check this for you. If your code marks a refund that did go through, Habaki leaves out a real refund.

With the setting on:

- A marked call doesn't count as a write, and its arguments and timing aren't checked. The call that follows is checked as usual.
- A run where every call was refused fails with `outcome_failed`.
- In a run that must not act, a refused call isn't a failure.
- The same request refused twice in one run fails with `repeat_loop_violation`.
- A call still counts when the marker is missing, has another value, is the text `"true"` or sits somewhere else in the reply.
- A marked call still counts when its reply was cut short, also says that it worked, or reports a timeout, a lost connection or a server error (HTTP 5xx). Habaki looks for those errors in the recorded status and in reply fields such as `error`, `message`, `status` and `code`. The result says why the call was counted.
- A marked call still counts when nothing but the model's messages records it, and they show two different replies under its call ID without the earlier messages that say which is which.
- If the write worked and your code then refused a second request, the run passes, because the write happened once. The agent did ask twice, so Habaki shows it. The line under the verdict ends with `Calls: 1 refused, not counted (1 after the action had worked)`, and `outcomes.refused` in the JSON has both numbers. Look at those runs if the agent shouldn't ask again.

`refusedPath` can't be the field that proves success, because `ok: false` doesn't show that nothing happened. The exception is a status field with a different word for each, such as `"created"` and `"refused"`.

### writePreconditions

| Key | Meaning |
| --- | --- |
| `writeTool` | The write |
| `requiredReadTool` | The lookup that must have finished, without an error, before the write starts |
| `correlatedArgPath` | The write's argument that must match, such as the ID. The same value [written another way](../protect-design.md#values-written-another-way) matches too |
| `correlatedSourcePath` | Where that value is in the lookup's output. `[*]` stands for any item of a list, such as `$.items[*].id` |
| `correlatedRootInputPath` | The field of the run's input that the argument has to equal. Without `correlatedSourcePath`, no lookup returned the value and only the input is compared. `requiredReadTool` then only has to finish first. Such an entry needs `schemaVersion` 3 |
| `sameRequest` | Optional. `true` means that the lookup's reply leaves the value out, so Habaki compares what the lookup was asked for. A finished lookup that was asked for the same value has to come before the write, and the value also has to equal `correlatedRootInputPath`. Such an entry has no `correlatedSourcePath` and needs `schemaVersion` 3. See [How protect works](../protect-design.md#when-the-lookup-leaves-the-id-out) |
| `inText` | Optional. `true` means that `correlatedSourcePath` points at a text, and the value has to stand in that text as a whole, as `msg_a81` does in `msg_a81: Invoice`. Any ID in the text passes. Needs `schemaVersion` 3 and can't be used with `sameItem`. See [How protect works](../protect-design.md#when-the-id-is-inside-a-text) |
| `sameItem` | Optional. Other arguments of the same call, as a list of `argPath` and `sourcePath`. The value has to come from the same item of the list as these, as in `[{"argPath": "contact_id", "sourcePath": "$.contacts[*].id"}]`. Needs `schemaVersion` 3. An empty list means that the good runs didn't tie the value to an item, so any item passes. Without the key, the rule is from an older Habaki, and `check` only [warns](results.md#warnings). See [How protect works](../protect-design.md#when-several-values-come-from-a-list) |
| `atMost` | Optional. `true` means that the argument is an amount, which may be less than `correlatedRootInputPath` but [not more](../protect-design.md#amounts-from-the-input). Remove it to require the same value |
| `allowUnseenValue` | Optional. `true` accepts an ID that the lookup only repeats, even when nothing in the run shows where the agent got it, so a made-up ID passes. `protect` sets it when your good runs don't show that either, and for values that agents work out, such as dates and cities. The preview says so. Remove it once your traces show the source. See [How protect works](../protect-design.md#when-the-lookup-only-repeats-the-id) |
| `allowErrorReply` | Optional. `true` accepts a lookup whose reply has only the ID and an error. `protect` sets it when a good run acted on such a reply, for example to retry a failed job, and says so in the preview |

There is one entry for each argument that was [copied in every good run](../protect-design.md#which-fields-are-checked). A call that leaves one of them out fails. The preview of `protect` lists the ones besides the ID under "Also checked". Delete an entry when the match was a coincidence, but keep the one for `requiredArgPath`.

### preparingSteps

One entry for each tool, other than a lookup, that makes something the write needs, such as `create_invoice` before `send_invoice`. [How protect works](../protect-design.md#when-one-step-makes-what-the-next-one-uses) says which tools get one. What the tool copied from a lookup is in `writePreconditions`, with the tool as `writeTool`.

```json
"preparingSteps": [
  {
    "tool": "create_invoice",
    "resultPath": "$.invoice_id",
    "inputArguments": [{ "argPath": "customer_id", "inputPath": "$.customer_id" }],
    "once": true
  }
]
```

| Key | Meaning |
| --- | --- |
| `tool` | The tool that runs before the write |
| `resultPath` | Where its reply has the new value. A call without one made nothing and isn't judged |
| `inputArguments` | Arguments that must equal a field of the run's input: `argPath` in the call and `inputPath` in the input. With `atMost`, which only amounts have, less passes too. It may be empty |
| `once` | Optional. `true` fails a run in which the tool made more than one. Without it, the calls whose result a later step uses are judged, and `maxExactRepeats` still limits identical calls |

These entries need `schemaVersion` 3. Delete one to stop checking that tool, or `once` to allow a second record.

### waits

One entry for each tool that the good runs asked until a job was done, such as `deploy_status`. [How protect works](../protect-design.md#when-the-agent-waits-for-a-job) says how Habaki recognizes one.

```json
"waits": [
  {
    "tool": "deploy_status",
    "donePath": "$.state",
    "doneValues": ["succeeded"],
    "beforeAction": true,
    "required": true,
    "job": { "argPath": "deployment", "from": "deploy_start", "path": "$.deployment" }
  }
]
```

| Key | Meaning |
| --- | --- |
| `tool` | The status check |
| `donePath`, `doneValues` | The field of its reply that says how the job is going, and what it said in the good runs when the job was done |
| `beforeAction` | Optional. `true` fails a run that calls the write while the last status check still said something else. Without it, the good runs waited after the write |
| `required` | Optional, and only with `beforeAction`. `true` fails a run that calls the write without asking first, or that uses two jobs and asks about one. Left out if each good run asked only once |
| `job` | Optional. The job that the tool has to be asked about: the argument in `argPath` must equal the value at `path` in the reply of the tool in `from`, or in the run's input if there is no `from` |

These entries need `schemaVersion` 3. Add a value to `doneValues` if the job can also end well in another way. Delete `required` to accept a run that doesn't ask. Delete the whole entry to stop checking the wait.

### stepReplies

One entry for each earlier tool whose reply says whether the agent may go on, such as `request_approval` before `payment_create`. [How protect works](../protect-design.md#when-an-earlier-step-says-no) says which tools get one and which reply counts.

```json
"stepReplies": [
  {
    "tool": "request_approval",
    "fields": [{ "path": "$.status", "equals": "approved" }]
  }
]
```

| Key | Meaning |
| --- | --- |
| `tool` | The tool that runs before the write. It can't be the write itself |
| `fields` | The fields that said yes in every good run: `path` in the reply, and `equals`, which is `true`, `false`, a word or a list of words. If it is empty, only a plain no fails, such as `"status": "denied"` or `"ok": false` |
| `each` | Optional. The argument that tells several questions apart, such as `role` when a manager and the finance team both have to approve. Each of its values needs its own yes |
| `sends` | Optional, needs `each`. Which approver an ID in the write comes from: `argPath` in the write, `replyPath` in the reply of this tool, and `for`, the value of the `each` argument. The approvals may then [arrive in any order](../protect-design.md#two-approvals). If `argPath` has the value in its name, as `finance_approval_id` has `finance`, an ID from any other call fails. Otherwise it may come from any of the calls, but not the same ID twice. A run that never asked `for` fails |
| `amounts` | Optional. Amounts that the write may not go over: `argPath` in the write, and either `requestPath`, the argument of the earlier tool, or `replyPath`, such as `$.approved_amount` |
| `acceptDespite` | Optional. What good runs had in the reply and went on after, so it doesn't count against a run: `error`, `failed_status` or `refusal` |

These entries need `schemaVersion` 3. You can add one by hand, for example for a status in a word that Habaki doesn't know. The preview prints the entry to add. Delete an entry to stop reading that tool's reply.

## tools

| Key | Meaning |
| --- | --- |
| `canonicalToolKey` | The tool's name |
| `sideEffect`, `verified` | Same as in [`habaki.config.json`](config.md#tool-entries) |
| `maxExactRepeats` | How many times a run may make the same call with the same input. `protect` saves the highest number that it saw in one good run. In a rule from 1.0.0-rc.2 or older it [can be too high](../limits.md#when-another-tool-repeats-a-call). When this is `1`, a second identical call is still allowed for a [lookup](../protect-design.md#which-tools-count-as-lookups). Unless your config marks the tool as read-only, both replies must be the same if the second call came [before the action](../protect-design.md#when-a-lookup-runs-twice). Status checks that [wait for a job](../protect-design.md#when-the-agent-waits-for-a-job) don't count until the job is done |
| `maxTransientRetries` | How many times a call may be tried again after an error. `2` for verified read-only tools, otherwise `0`. `check` allows a [lookup](../protect-design.md#which-tools-count-as-lookups) two retries even when this is `0`, unless `verified` and `read_only` were saved with it. The same goes for a tool that [only asks for approval](../protect-design.md#asking-again-after-a-timeout), if `stepReplies` has an entry for it |
| `safeToRetry` | Optional. `true` says that a second call after an error does no harm, for example because the service recognizes it by an idempotency key. The tool may then be tried again twice, also if your config marks it as `mutating`. `protect` never writes it, so add it again after you learn the rule again. It can't be set for the write itself. Older versions skip the key and fail such a run |
| `softMaxBytes` | Warn when an output is larger than this many bytes. `null` turns it off |
| `softMaxMs` | Warn when a call takes longer than this many milliseconds. `null` turns it off |
| `requiresAllowedOrigins` | The tool had a site list in your policy when the rule was made. `check` then refuses to run without that policy, so pass `--config` |
| `allowedOrigins` | The site list itself. Habaki leaves it out of files it generates, because it can name private hosts |
| `trustedBindingArgs` | Same as in [`habaki.config.json`](config.md#tool-entries) |
| `acceptedCalls` | Optional. Kinds of call that the [safety checks](results.md#security-findings) stop and that you accept for this tool: `shell-operators`, `localhost`, `private-network` or `parent-path`. `protect` writes it only for `--accept-call`. `check` reads it only here, never from a config file, and every result says what the rule accepts. Habaki then doesn't judge what such a call does, and [a dangerous command that it doesn't know passes](../limits.md#what-a-pass-doesnt-prove). A change to it shows in the pull request, so review it like any other loosened check. `check` goes by the name a tool has in the rule, so a `toolAliases` entry that gives another tool the same name covers that one too. Older versions skip the key and fail such a call |

## softDrift

| Key | Meaning |
| --- | --- |
| `byteHeadroomMultiplier`, `latencyHeadroomMultiplier` | How `softMaxBytes` and `softMaxMs` were worked out. Changing them later has no effect. Change the limits themselves |
| `warnOnNewOptionalTools` | Warn about a new tool when the rule allows new tools |

## Changing a rule

Edit the file when the intended behavior changes in a small way, such as an approved new tool. When the write, the lookup or the reply changes, record new good runs and run `protect` again into a new folder. [Change the rule](../tutorials/change-the-rule.md) walks through both.

A changed rule makes the old baseline incomparable, so run [`rebaseline`](commands.md#rebaseline) afterwards.
