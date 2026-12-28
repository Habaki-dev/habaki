---
title: How protect works
description: What habaki protect learns from good runs, what the saved rule checks and doesn't check, and what fails a build.
order: 3
---

# How protect works

> **This page is about the next version, which isn't on npm yet.** Do you have 1.0.0-rc.2? Read [this page for your version](https://github.com/habaki-dev/habaki/blob/v1.0.0-rc.2/docs/protect-design.md).

`habaki protect` reads recordings of good runs and works out one rule. You read the rule and approve it. `habaki check` then holds every new run to it.

There are two kinds of rule:

- **The plain rule** is what you get first. The action runs exactly once, and its reply shows no failure. It fits almost any agent. [What it finds and misses](#the-plain-rule).
- **The rule with a lookup** is what you get with `--check-lookup`. It also says which earlier lookup the action's ID must come from. It finds more wrong IDs, but it fits fewer agents and stops more runs that were right.

Most of this page is about the rule with a lookup, because that one has more to explain.

Both commands work offline. They never call your tools, and they read only the files you name. If you haven't used Habaki yet, start with the [quickstart](./quickstart.md).

## See it on bundled examples

```bash
habaki protect --demo
habaki showcase
```

The first is a pull request agent that skips a Slack message. The second is eight support tickets, where four runs fail without raising an error, two can't be judged, and a draft must be left alone. All the data is invented, and neither command saves anything.

## Approve a practice rule

The package includes a script that writes sample recordings to a temporary folder:

```bash
d=$(node node_modules/habaki/docs/protect-demo.mjs)
habaki protect --check-lookup --file "$d/train.json" --holdout "$d/holdout.json" --out "$d/review" --approve
```

`--file` holds the runs to learn from and `--holdout` holds a run to test the rule on. If you pass one file with four or more runs, Habaki holds back about a quarter of them itself.

Without `--approve`, Habaki shows the rule and asks in the terminal. Type `y` to save it. Enter on its own cancels.

Now check three recordings against the rule. In the first, the agent posted about another case's issue. In the second, it stopped before posting. The third is correct.

<!-- exit 1 -->
```bash
habaki check --offline --no-config --contract "$d/review/contract.json" --file "$d/wrong.json"
```

<!-- output -->
```text
  ✗ case:t4  mcp__slack__post_message got the wrong "issue_id"
      cli:gh:pr:view  returned  ID A
      mcp__slack__post_message  received  ID B
```

<!-- exit 1 -->
```bash
habaki check --offline --no-config --contract "$d/review/contract.json" --file "$d/stopped.json"
```

<!-- output -->
```text
  ✗ case:t4  Stopped before mcp__slack__post_message
```

```bash
habaki check --offline --no-config --contract "$d/review/contract.json" --file "$d/clean.json" --before "$d/stopped.json"
```

`--before` compares the repaired run with the failing one.

## What the rule checks

For every run that must act:

- The action was called exactly once.
- Its reply said that it worked.
- The ID it used came from an earlier lookup in the same run. If the lookup's reply leaves the ID out, Habaki checks that [the lookup was asked for it](#when-the-lookup-leaves-the-id-out). If the agent looked at another record after that, see [below](#when-the-agent-looks-at-more-than-one-record).
- If the lookup only repeats the ID it was given, the ID was also in the run's input, in what the model was told or in an earlier reply. See [below](#when-the-lookup-only-repeats-the-id).
- Any other field that was copied from a lookup in every good run still is, and so is an ID, a name or a date that the good runs took from a field of the run's input. The preview lists these under "Also checked". See [Which fields are checked](#which-fields-are-checked).
- If the action uses something that another tool made first, such as the invoice from `create_invoice`, that tool got the customer from the lookup or the input too, and made only one invoice. See [When one step makes what the next one uses](#when-one-step-makes-what-the-next-one-uses).
- A step that the action depends on didn't say no. An agent that is refused an approval and pays anyway fails. See [When an earlier step says no](#when-an-earlier-step-says-no).
- None of these fields was left out. A call without one fails with `outcome_argument_missing`, which names the field.
- That lookup succeeded and had finished before the action started. OpenTelemetry's JavaScript SDK cuts start times to a whole millisecond, so in its traces a real overlap of less than 1 ms isn't caught.
- If the good runs took several values from one item of a list, they came from one item again. An ID from one contact with the email address of another fails. See [When several values come from a list](#when-several-values-come-from-a-list).
- No tool was called that wasn't in the good runs, or only [a harmless one](#when-a-run-uses-a-new-tool), which gives a warning. A [lookup](#which-tools-count-as-lookups) may be made twice, and tried again up to twice after an error. See [When a lookup runs twice](#when-a-lookup-runs-twice). A tool that only asks for approval may [be tried again](#asking-again-after-a-timeout) too. The preview lists the tools this applies to.
- If the good runs waited for a job before the action, this run waited for it too. How often it asked doesn't matter. See [When the agent waits for a job](#when-the-agent-waits-for-a-job).

The ID can come from a single field, from one item in a list that the lookup returned, or from the run's input if a lookup confirmed it. The agent may also read a list page by page, or make one lookup that leads to the next, such as an order and then its invoice.

If the ID comes from a list, any item in it passes. Habaki can't tell which one was right, and the preview says so. The other values have to [come from the same item](#when-several-values-come-from-a-list). If the agent opened an item first, [the action has to be on that item](#which-lookup-the-id-has-to-match). Calls that differ only in the page, the limit or a cursor count as one lookup, so an item from any of those pages passes. If a request has only a page number, the run must have read every page in between. An item from a search for something else doesn't.

An ID in a list with one entry, such as `to: ["a@example.com"]`, counts the same as the plain value. Habaki can't check a list with several entries.

Before it asks for approval, Habaki tests the rule on altered copies of your runs: one without the action, one with an ID from another run, and one with the action done twice. The rule must catch all three.

### When a good run has a call that failed

A good run may have a call that failed. `protect` leaves these out when it works out the rule, and then tests the rule on the runs as they were recorded:

- A lookup that failed, for whatever reason.
- A call of the action that the tool [clearly turned down](reference/contract.md#calls-that-the-tool-turns-down), if the agent then sent another request that worked.
- A call of any other tool that was clearly turned down, if you name the action with `--require-outcome`. A tool that only ever said no isn't added to the approved tools.
- A call of the action that the agent sent again with [the same idempotency key](reference/contract.md#the-same-request-with-the-same-key).

Any other failed call, such as a refund that timed out and has no key, may have done something. Take that run out, or record it again. With `--strict`, nothing is left out.

### Which call is the action

Habaki goes by the names of the tools, and by your config where it says more. How a reply looks has no say, because a lookup can reply `"success": true` too.

- A [lookup](#which-tools-count-as-lookups), such as `get_payment`, is never the action, unless you name it with `--require-outcome` or your config marks it as changing something. If every tool is a lookup, `protect` refuses with `only_lookups`.
- `create_refund` comes before `send_email`, `create_note` or `update_ticket`, which often only report on the work. Those come before `validate_account` or `load_order`, which change nothing.
- If two tools are about as likely, such as `transfers_create` and `accounts_close`, Habaki asks.
- If a name doesn't say what the tool does, as with `call_api`, `process_order` or `crear_reembolso`, Habaki asks when another tool could be the action. Names in other languages are always unclear to it.
- It also asks when a tool that may be the action can't be checked and only a message is left.

When Habaki chose between tools, the preview says so under "Action & reply", with the command to choose another one. It also lists the tools that the rule doesn't require.

### Which fields are checked

| In every good run, the action's field | The rule |
| --- | --- |
| Equals a field that a lookup returned | Checks it, whether it's an ID, an amount, a date or a status. A word that is in a list [only by chance](#a-word-that-is-in-a-list-by-chance) is left out |
| Equals a field of the run's input, and no lookup returned it | Checks it if it's an ID or a single word, such as a service or a date. An amount may be less than the input says, but [not more](#amounts-from-the-input). Another number or a sentence is named under "Not checked", because a correct run may send another quantity or word a subject differently |
| Equals both | Checks both |
| Was copied in most runs, but not in all | Doesn't check it. The preview says that it may differ |
| Is an ID that is in neither | Can't check it, and names it under "Not checked" |
| Was copied, but was the same in all runs | Can't tell whether it has to be, and names it under "Not checked" |
| Was the same in all runs and copied from nowhere, such as `"status": "closed"` | Doesn't check it, unless you [say so](#a-value-that-is-always-the-same). The preview names it |
| Is text that the agent wrote | Doesn't check it. The preview names it if it was the same in all runs |

A number that is only somewhere in a list, or a value that one of the held-back runs contradicts, is left out as well. The preview names it if every run that Habaki learned from had copied it.

If the action sends an ID that nothing in the run shows, and only a word such as a category matches a lookup, `protect` refuses. A rule about the word would look like a check of the ID, and it isn't one. Pass `--required-arg` with the word's argument if that is the check you want.

An ID in a field of the input makes the rule stricter, never weaker. In a sentence, Habaki can't use it.

### A word that is in a list by chance

An agent lists the open tasks and then files a new one under a category. Most categories are already on that list, so the new one was there in every good run. A later run files a task under a new category, which is right, and it would fail.

Habaki counts how often the value from one good run is also in the list of another, and works out how likely it is that all good runs matched by chance. If that is 1 in 100 or more, the match shows little. The rule leaves the field out, and the preview names it under "Not checked". For 5 good runs that is the case when the values are in about 40% of the other lists, and for 13 runs when they are in about 70%. So more good runs can bring the check back.

This has a price: a wrong category in that field passes too. We chose it because a rule that fails correct runs gets switched off, and because the preview says what is missing. If the value has to be on the list, name the field with `--required-arg`. The rule is then about that field.

The rule still checks the field if any of these is true:

- It isn't a word that sorts things. Numbers, amounts, dates, times, codes such as `GBP` or `LON`, and fields for a person, an account or a place, such as `assignee` or `warehouse`, stay checked.
- It's an ID, or a name that is copied like one, such as an email address.
- The lookup returned one value and not a list of several.
- The list is the same in every good run and has each value once, so it says which values exist.
- The value comes [from the same item](#when-several-values-come-from-a-list) as the ID.

### A value that is always the same

In every good run the agent sent `"status": "closed"`. A later run sends `"open"`. That run passes, because Habaki can't know whether `closed` is the only right value or your test cases just happened to need it. The preview names each such field under "Not checked".

If no other value can be right, name the field:

<!-- not run: needs an agent that sends a status -->
```bash
habaki protect --file good.jsonl --out review --fixed-arg status
```

The rule then holds the value, and a run that sends another one fails with `outcome_argument_changed`. For several fields, write `--fixed-arg status,environment`. The value is saved in `contract.json`, so Habaki takes only `true`, `false`, a short number or one short word. It refuses a field that can be private, such as `cvv`, `pin`, `age` or `salary`, and a value that looks like an ID. The preview names those fields too, without the flag. Keep your own test for them. If the value should follow the input, such as the environment that the user asked for, don't use the flag. Add good runs with another environment, and Habaki compares it with the input.

If the tool sends the value back, Habaki also compares the reply with what the agent sent. `"enabled": true` answered with `"enabled": false` is [can't tell](./reference/contract.md#when-the-reply-shows-another-value), also when `"ok": true` is beside it. This needs no flag.

### When one tool does several jobs

A tool such as `save_note` may create a note with `"action": "create"` and change one with `"action": "update"`. The two jobs often send different fields. A rule learned from runs that create then fails a correct run that updates, because the update leaves out the ID that the rule checks. Learning from both kinds at once is refused.

Make one rule for each job. Have your test tag every run with its job, such as `kind:create` or `kind:update`, and make each rule from the runs of one kind:

<!-- not run: needs your own runs with these tags -->
```bash
habaki protect --check-lookup --file create.json --selector-tag kind:create --out reviews/create
habaki protect --check-lookup --file update.json --selector-tag kind:update --out reviews/update
```

[Check them together](#several-workflows). A run with neither tag is outside both rules, so make sure that every run has one. The tag says which job was right. Habaki can't tell by itself. If the agent updates in a run tagged `kind:create`, the run fails when the update leaves out the ID. To catch it in any case, add `--fixed-arg action` to both commands.

This doesn't help if one run does both jobs. A rule covers one action per run, so a run that creates and also updates calls the tool twice and fails.

If an argument such as `action` or `mode` was the same in all good runs, the preview points this out.

### Values written another way

A lookup returns `+447700900123` and the agent sends `+44 7700 900123`. That is the same number, so the run passes. If Habaki can't tell whether two forms mean the same, the result is [can't tell](./reference/results.md#cant-tell), which fails the check, even with `--allow-unverified`. The message names the two forms and doesn't show the values.

| Value | The same | Can't tell |
| --- | --- | --- |
| Phone number | Other spaces, brackets and dashes, `00` for `+` | With and without the country code: `+447700900123` and `07700 900123` |
| Email address | Other capitals, or with a name: `Ana <ana@example.com>` | |
| Date | Another way to write the same day: `2027-01-10` and `10 January 2027` | Day and month could be swapped: `01/02/2027`. A day and a day with a time: `2027-01-11` and `2027-01-11T00:00:00Z` |
| Time | The same moment in another time zone: `14:00Z` and `15:00+01:00` | With and without a time zone, or a zone given by its name, such as `CET` |
| Amount | `49.5`, `"49.50"` and `$49.50`, or `1,250` and `1250`, in a field whose name says that it is an amount or a count | `1.250`, which is one and a quarter or 1250. `49.50` for `49.5` in a field with another name, because `1.10` and `1.1` are two versions. `1,250` and `1250` in a weight, a percentage or a number of hours, because the comma can be a decimal comma there |
| Currency | `usd` and `USD`, `€` and `EUR` | `$` and `USD`, because other currencies use the sign too |
| ID | `#1042` and `1042`, a UUID with other capitals or without dashes | With and without a prefix: `ORD-1042` and `1042`. Other capitals: `ord-1042`. Zeros in front: `0123` and `123`. With and without spaces or dashes: `GB29 NWBK 6016` and `GB29NWBK6016` |
| Long number | The same digits, as a number or as text: `1187654321098765999` | One of the two looks rounded: `1187654321098766000` for `1187654321098765999` |
| Hash of a commit or an image | | The full hash and its first 7 or more characters: `9f8e7d6` |

Everything else counts as another value and fails: another digit, another day, `€100` and `£100`, or 243.75 and 24375 cents.

If one of two amounts is written with a currency, Habaki looks for the currency of the other one in a field beside it, such as `{"total": 100, "currency": "EUR"}`. `"€100"` then passes and `"100 USD"` fails. If nothing names the other currency, Habaki compares only the numbers.

If the agent rewrites a value on purpose, convert it in the tool's own code after the call is recorded, and have the agent send what it got. You can also let Habaki learn from a good run with the other form, but then the rule can lose something. For an ID, `protect` refuses the runs with `unclear_notation`. For another field, the rule no longer checks it. The preview names each such field under "Not checked", and the message in `check` says so before you do it.

### When the lookup leaves the ID out

Some lookups don't repeat what they were asked for: `get_ticket({"ticket_id": "TK-1"})` replies with only a subject and a queue. There is no ID in the reply to compare. Habaki then goes by the request. If the ID is a field of the run's input, the action has to send that ID, and a lookup that finished before the action has to have been asked for it. The preview says so under "Look up first" and "ID match".

This catches an action on another ticket than the input names, a lookup of another ticket, an action without the lookup, and a lookup that found nothing: an empty reply, `{"found": false}` or "Ticket not found". If the recording has no reply, Habaki can't tell. The same goes if the lookup was asked for the ID in another form, such as `tk-1`. It doesn't show that the lookup returned the record it was asked for. If you can, have the lookup return the ID. If the ID is only in a sentence of the input, `protect` refuses the runs and says that the reply leaves it out.

### When the ID is inside a text

Some lookups reply with a text and not with fields, such as one line for each message, or JSON inside a tag:

```text
msg_a81: Printer on fire
msg_b82: Invoice for March
```

If the action sends `msg_a81`, and nothing returned that ID in a field of its own, Habaki looks for it in the text. The preview then says `matched "message_id" to the text of earlier find_messages`, and the rule has [`inText`](reference/contract.md#writepreconditions).

- The value has to look like an ID: at least 4 characters, with a digit and without spaces. A date doesn't count. A plain number counts only if the name of its argument says that it is an ID, such as `ticket_id`.
- It has to stand in the text as a whole. `msg_a8` isn't found in `msg_a81`, `msg_a8-2`, `msg_a8/2` or `msg_a8…`.
- If the agent opened a record with a tool that was given the ID, and the reply is a text with the ID, the action has to be on that record.
- An ID that is there only in another form, such as in capitals, is "can't tell", which fails the check.
- A reply that is empty, says that nothing was found, or starts with an error doesn't count. If the lookup was given the ID, neither does a reply that says beside the ID that it failed, such as `HTTP 404 for msg_a81` or `msg_a81 could not be found`. Habaki knows common English wording only.
- Any ID in the text passes, also one of another kind. A plain number passes wherever it stands in the text, also in a price or a phone number. The preview says so under "Not checked". Return the ID in a field of its own to get the stricter check.

### When one step makes what the next one uses

Many agents do their work in two calls: create an invoice and send it, write a draft and send it, get a quote and confirm it, upload a file and publish it. The second call has only the new ID, so the customer is in the first one. Habaki checks both.

| The earlier tool | Its arguments | A second call |
| --- | --- | --- |
| Makes a record: `create_invoice`, `create_draft`, `upload_file` | Compared with the lookups and the run's input, by the [table above](#which-fields-are-checked) | Fails, if the first one had made a record. A call that was turned down and made nothing doesn't count. After a timeout or a server error, the same call again fails, because the first may have gone through. If a good run made two, more than one passes |
| Prepares: `preview_transfer`, `quote_shipping`, `get_or_create_cart`, or a tool that writes a text, such as `draft_reply` | Compared in the same way, in the call whose result is used later | Passes, because a quote may have expired |
| Adds to one record: `add_to_cart`, `add_line_item` | Compared in the same way. One of the calls has to match | Passes, whatever it adds |
| Has a name that says neither: `call_api`, `process_invoice`, or a name in another language | Not compared. The preview names the tool | Fails if it has the same arguments, and otherwise passes |

This goes back as far as the chain does: a cart, then a checkout, then the order. It also works if the agent reads the new invoice before it sends it.

If you use a rule from a Habaki that didn't check the earlier tool, `check` gives the same result as before and adds a [warning](./reference/results.md#warnings) that names the tool. Learn the rule again.

If the earlier tool has an unclear name and makes a record, mark it as `"sideEffect": "mutating"` in your [config](./reference/config.md#tool-entries) and learn the rule again.

Some of this can't be checked:

- If the input is a sentence and no lookup returned the customer, a wrong customer passes. The preview names the field. Put the customer in a field of its own.
- If a good run calls the earlier tool more than once, Habaki compares only what is the same in all of its calls, such as the customer of a cart, and not the products. The preview says so.
- If the lookup returned the customer and you don't name the second tool, Habaki may take `create_invoice` for the action. The rule then doesn't require that the invoice is sent. The preview says so and gives the command to choose `send_invoice`.

### When an earlier step says no

`request_approval` can reply `"status": "denied"` and still return an `approval_id`. An agent that pays with that ID has copied the right value, but it wasn't allowed to pay. So Habaki also reads what the earlier steps replied.

It learns the fields that said yes in every good run, such as `"status": "approved"`, `"approved": true` or `"ok": true`. The preview shows them under "Also checked". In a later run:

| The reply of the earlier step | Result |
| --- | --- |
| The same yes, or another clear one, such as `APPROVED`, `auto_approved` or `granted` | Passes |
| A no: `denied`, `rejected`, `expired`, `failed`, `"approved": false`, `"ok": false`, an HTTP code from 400, or an error instead of a reply | Fails with `outcome_step_refused` |
| `pending` or `submitted` where the good runs had `approved` | Fails with `outcome_step_refused`, because nobody has said yes yet |
| A yes to a smaller amount than the action sends | Fails with `outcome_step_refused` |
| A word that Habaki doesn't know, such as `conditionally_approved`, no such field, or an error beside the yes | [Can't tell](./reference/results.md#cant-tell), which fails the check, even with `--allow-unverified` |
| Hidden or cut short in the recording | Can't tell. `--allow-unverified` lets it through |

Only the answer that the action used counts:

- If a request is refused and a later one is approved, the run passes, also if both have the same ID. If the order is the other way round, it fails.
- If the good runs asked several times and an argument tells the calls apart, such as `"role": "manager"` and `"role": "finance"`, each of them needs its own yes. The preview then says `for each "role"`. If the action names some of them, as in a list of products, only those count.
- An amount is compared if it was the same in the approval and in the action in every good run, either in the request or in the reply, such as `approved_amount`. The action may send less, but not more.
- If the agent asks for approval of the invoice that it pays, that reply counts even when the payment doesn't send an approval ID. The preview then says "if it runs", because Habaki doesn't require the step.
- If the action itself passes the no on, such as `update_claim({"status": "denied"})` or an email that says the claim was refused, the run passes.

If the agent stops after a no, as it should, the run has no action and fails with `outcome_missing`, because Habaki expects the action in every run. Tag the cases that [must not act](./tutorials/must-not-act.md), and learn the rule with `--forbid-tag`. The result says so too.

A lookup is different, because it only reports. `get_order` with `"status": "denied"` found the order, and acting on a denied order can be the whole job. Of a lookup's reply only `ok` and `success` count. There are two exceptions, by name: a tool that looks up a decision, such as `get_approval` or `approval_status`, and a tool that checks something, such as `verify_identity` or `check_eligibility`. Of the second kind Habaki reads fields that are true or false, such as `verified`.

One case stays open. `{"payment_id": "pay_1", "success": false}` can be a lookup that failed, or a payment that failed and was found. If every good run had `true`, Habaki says "can't tell". If the agent was right, take `{"path": "$.success", "equals": true}` out of `fields` for that tool in [`stepReplies`](./reference/contract.md#stepreplies), as the result says. `success` may then be anything, and the action still has to send what the lookup returned. A good run with `false` does the same when you learn the rule again.

The preview names under "Not checked" what Habaki can't judge:

- A record that said yes in every good run, such as an order with `"status": "approved"`. If the action needs that, add the entry that the preview prints to [`stepReplies`](./reference/contract.md#stepreplies).
- A status in a word that Habaki doesn't know as a yes, also with the entry to add.
- An approval that says `"ok": true` in every good run, and has its answer in another field, such as `"decision": "GO"`, or in a sentence.
- A step whose reply has no field that says yes, such as `"Approved by the manager"` or `"risk": "low"`. The preview says whether a plain no still fails a run. Have the tool return a field such as `approved`.
- A step that good runs went on after although it said no. Habaki then doesn't check that answer. If one of the runs was wrong, remove it and learn the rule again.

If you use a rule from a Habaki that didn't read these replies, `check` gives the same result as before and adds a [warning](./reference/results.md#warnings) when a step said no. Learn the rule again.

#### Two approvals

A payment can send `manager_approval_id` and `finance_approval_id`. If the good runs always took each ID from the call with the same `role`, Habaki saves that, and the two approvals may arrive in any order. The order may also differ between the good runs. The preview says `must equal request_approval $.approval_id for role "manager"`.

If the argument is named after the role, only that approver's ID passes. Swapped IDs, the same ID twice and an ID from nowhere fail. With names such as `first_approval_id`, Habaki can't tell whether the first means the manager or whoever answered first, so both pass. Each of them still has to be an ID that `request_approval` returned, and the same ID twice fails.

Everyone whose ID the good runs sent has to be asked in every run. If finance never was, the run fails, whatever the payment sends. If it sends an ID from a `role` that no good run had, Habaki says "can't tell". Capitals, spaces and `_` in the role make no difference.

#### Asking again after a timeout

`request_approval` times out, and the agent asks again. At worst the approver gets the question twice, and nothing has been paid. So such a tool may be tried again up to twice after an error, as a lookup may. What counts is the answer: if the second request is refused, or the agent pays without one, the run fails. So does a run with two approvals for one payment. An error and a reply such as `{"error": "request timed out"}` count together.

Habaki goes by the name. It has to say that the tool asks and what for: `request_approval`, `ask_for_permission`, `send_approval_request`. A name that goes on, such as `request_approval_payout`, may do more than ask and doesn't count. The rule also has to read the answer, in [`stepReplies`](./reference/contract.md#stepreplies). If the tool only replies with a sentence and the action doesn't use its ID, a second try fails, because Habaki wouldn't notice a no. The preview lists the tools that may ask again after "Asks again". If a second request does do harm, mark the tool as `"sideEffect": "mutating"` in [your config](./reference/config.md#tool-entries).

Any other tool that isn't a lookup fails after a second try, because the first may have gone through. The same goes for a step that worked, was called again and got a timeout, a lost connection, a server error or a cancelled call the second time. If `charge_card` runs before `send_receipt`, the card may have been charged twice. If you know that a second one does no harm, for example because the service recognizes it by an idempotency key, add [`"safeToRetry": true`](./reference/contract.md#tools) to the tool in `contract.json`. That never works for the action itself. Habaki counts every request for it.

### Amounts from the input

If the input has an amount in a field of its own and every good run sent exactly that, a run that sends more fails. Ten times too much or cents instead of dollars is caught, for the action and for an earlier tool such as `create_invoice`. Less passes, because a part refund or a split payment can be right. Rounding up to a whole number passes too.

Both fields need a name that says it's an amount: `amount`, `total`, `subtotal`, `price` or `fee`, also as a part of a name, such as `refund_amount`. `"$1,200.00"` and `1200` are the same. If your agent sometimes adds tax or a fee, add a good run where it does. Habaki then leaves the amount out and names it under "Not checked". It does the same if the good runs always send another number, such as cents.

An amount in another currency fails too, if the input names the currency. An amount that a lookup returned has to be the same, not only less. If it is in a list and the input has it too, Habaki goes by the input.

### Which lookup the ID has to match

Several lookups in one run can return the same ID. The agent searches, opens one ticket, reads its history and then routes it. Habaki uses one rule: **the first lookup that opened the record decides.** A search only shows which records there were. The opened record shows which one the agent had in hand.

A tool opened the record if it returned a single one, or if it was asked for that ID and returned it. So a tool that always replies with rows, such as `{"rows": [{"id": "TK-4007"}]}`, counts too.

| What the good runs do | The ID has to match |
| --- | --- |
| Search, open a ticket, act | The opened ticket. An agent that opens one ticket and acts on another fails |
| Search, open a ticket, read its history, act | The opened ticket. The history has to be about a ticket that the run opened too |
| Search, open several tickets, act on one that isn't always the last | Any ticket that the run opened |
| Search, act | Any item in the list |
| Search, open a ticket whose reply doesn't hold the ID, act | Any item in the list, because nothing in a reply ties the action to the opened ticket. The preview names the tool |

Where the ticket stood in the list makes no difference. Neither does it matter whether the input is a sentence or names the ticket in a field. If every good run names it in a field, the ID has to match that field too.

The rule has to fit all your good runs:

- If they open several tickets and don't always act on the last one, any ticket that the run opened counts. The preview says so, and the saved rule has `"allowOlderLookup": true`. Habaki sets this by itself only here, where the alternative is to accept the whole list. It doesn't if that would loosen a check on another tool. Then it goes by the list.
- If one of them acts without opening a ticket, Habaki goes by the list, and the preview says that the agent may act on a ticket it didn't open.

Habaki goes by the tool's name to tell whether it can open a record. `tickets_get`, `issue_read`, `load_order` and `obtener_ticket` can. `tickets_claim` and `create_note` can't, because the name says that they change something. If the name leaves it open, as in `process_order`, `run_query` or `call_api`, Habaki goes by the list. The preview then asks you to [mark the tool as read-only](./reference/config.md#tool-entries) if it is.

Lookups after the first may run in any order, side by side, or not at all. Those that the action doesn't depend on are listed under "Not checked", because a run that skips them still passes.

### When the agent uses another lookup

The rule names the lookup that the good runs used, such as `find_customer`. A later run may skip it and find the order with `get_order`. That passes if the other lookup

- only reads, by its name or your config, and worked
- returned what the action sent, before the action ran, in a field that is named like an ID or like the field in the rule
- opened that record: it returned nothing else, or was asked for this ID. A search that only lists it isn't enough
- was given an ID that the run already had from somewhere, or found the ID itself

If the replies are texts, the ID has to stand there under the name that it has in the action, such as `user_id: u_7`. A text that has another ID under that name is a list. It only counts if the lookup was asked for this ID.

If the action copies several values, such as an ID and a total, one opened record has to have them all. If the lookup in the rule did run and returned something else, that still counts, and the run fails. An approval, or a step that makes something, can't be replaced.

**What you lose:** Habaki no longer notices that the agent skipped one lookup in favour of another. If the skipped one has something the agent needs to read first, such as a credit limit, save the rule with `habaki protect --check-lookup --strict`. Rules that were saved with 1.0.0-rc.1 still need the lookup that they name.

### When several values come from a list

A search returns three contacts, and the agent sends `contact_id` and `email`. Both can be in the list and still belong to two people. If both came from the same contact in every good run, they have to in every later run. Otherwise the check fails, names the field and says which item it should have come from:

| What the good runs do | A later run that takes the ID and the email from two contacts |
| --- | --- |
| Take both from one contact | Fails with `write_precondition_uncorrelated` |
| At least one takes them from two contacts, as when it merges them | Passes. The preview says after "Not checked" that any item passes |

- **Merges work.** If a call takes `keep_id` and `keep_email` from one contact and `drop_id` from another, only the first two are tied together.
- **A shared value is fine.** If two contacts have the same company, the company may be from either.
- **The agent may open the contact first.** The ID then comes from the opened contact, and the email still has to be from the same item of the list.
- **Nested lists work too.** The price of a line item has to be from the order whose ID was sent.

The preview shows this under "Also checked" as `in the same item as "contact_id"`, and the rule stores it as [`sameItem`](./reference/contract.md#writepreconditions). A rule from an older Habaki keeps its result. If such a rule takes both values from one lookup, `check` warns with `list_items_unchecked` when a run mixes two items. Learn the rule again to make that fail.

If mixing two items is right for your agent, add a good run that does it and learn the rule again. You need that too if a list may spread one record over several items, such as a contact with one item for the email address and another for the phone number.

Habaki can't do this for lists that stand side by side, such as `{"ids": [...], "emails": [...]}`, because nothing in the reply says which belong together.

### When a lookup runs twice

A run may make the same lookup twice:

- **Before the action,** the second reply has to be the same as the first. If it changed, you get the warning `repeated_lookup`, because the first call may have changed something.
- **After the action,** the reply may have changed. The action changes the record, so an agent that reads it again to check its work gets a new status or time.

A third call gives the same warning, unless a good run made that many. More than 10 calls fail the run with `repeat_loop_violation`, because the agent is stuck. So do repeats that made something, by their replies: each one has another ID of its own, such as `invoice_id: "INV-1"` and then `"INV-2"`, or says `created: true`. IDs inside a list don't count, because a search may find something else the next time. If your config marks the tool as verified and read-only, the reply may change before the action too.

With `--strict`, and in rules from 1.0.0-rc.1, every one of these repeats fails. A tool that isn't a lookup by its name or your config fails, in every rule, when it is repeated more often than its [`maxExactRepeats`](reference/contract.md#tools). In a rule from 1.0.0-rc.2 or older, that number [can be too high](limits.md#when-another-tool-repeats-a-call) for a tool other than the action.

### When the agent waits for a job

An agent that starts a deployment asks for its status until it is done. Some runs ask twice and some ask nine times. Habaki doesn't judge the number. It reads what the replies say:

| What the agent did | Result |
| --- | --- |
| Asked `deploy_status` nine times. The first eight replies said `running` and the last said `succeeded` | Passes |
| Asked nine times and never got another answer | Fails with `repeat_loop_violation` |
| Got `succeeded` and asked four more times | Fails with `repeat_loop_violation` |
| Acted while the last reply said `running` or `failed` | Fails with `wait_unfinished`, or with `outcome_step_refused` if the tool can [say no](#when-an-earlier-step-says-no) |
| Acted without asking, although every good run asked | Fails with `wait_unfinished` |
| Asked about another deployment than the one it started | Fails with `wait_unfinished` or `write_precondition_uncorrelated` |
| Called `deploy_start` twice, or another tool that changes something | Fails, whatever the replies say |

The rows with `wait_unfinished` need a rule that says when the job is done. `protect` learns it from good runs that waited: at least one has to have asked more than once and seen the reply change. The preview shows it after "Waiting" and "Also checked".

If each good run asked only once, `protect` learns the same rule when two things are true. The reply says that the work is finished, such as `completed`, `ready: true` or 100 percent. If it has a field such as `conclusion` as well, that one counts, because a GitHub Actions run can be `completed` and still have failed. And it is clearly about a job: the agent started it in the same run, or the tool's name says so, as in `get_build` or `export_status`. A run that doesn't ask at all then still passes, unless the action needs the ID from that reply. In every other case a run that acts too early passes. The preview says so under "Not checked" if the tool's name or the good runs show that the agent waits there.

Some runs with an unfinished job pass on purpose:

- The action tells somebody about it, and the text has the state in it: "Your refund is pending". After a failure, words such as "unfortunately" are enough, and so is an action that passes the state on, such as `update_claim({"status": "denied"})`.
- The job failed, the agent started a new one, and the action uses the new one. If the action uses two jobs, both have to be done.

An agent that reads a ticket, changes it and reads it again isn't waiting, so no such rule is made. If a status check fails with an error, it may be tried again twice. That count starts again each time the tool answers that the job is still running.

Another word for the same state passes, such as `success` for `succeeded` or `granted` for `approved`. `completed` isn't accepted for `succeeded`, because a job that failed can be completed too.

Some tools fall under two rules, because their reply can also be [a no](#when-an-earlier-step-says-no): `get_approval` can say `pending`, `approved` or `denied`. Asking until the answer changes is fine there too. Only the last answer counts, and a run that acts on a no fails once, with `outcome_step_refused`.

A later run may ask more often even without a rule, if the replies use a state that Habaki knows, such as `queued`, `pending`, `in_progress` or a word that ends in `-ing`.

A tool counts as a status check in these cases:

- It is a [lookup](#which-tools-count-as-lookups), or its name says that it asks how something is going: `deploy_status`, `export_progress`, `wait_for_build`, `check_deployment`.
- Its name says that it reads, such as `query_build`, and the good runs waited with it.
- Your config marks it as verified and read-only.

Habaki can't tell whether `capture_card` or `obtener_estado` only asks or changes something each time. Such a tool may not run more often than its limit in the rule, which `protect` takes from the good runs. In a rule from 1.0.0-rc.2 or older, it [can be too high](limits.md#when-another-tool-repeats-a-call). The result says so and prints the setting that allows it, and the preview asks about the tool before you save the rule.

A wait after the action, such as asking whether a refund has arrived, may take as long as it needs too. A run that skips it, or that gives up after one or two calls, still passes. The preview says so.

### When the agent looks at more than one record

An agent may look up ticket 4522, glance at ticket 4411, and then assign 4522. That can be right. It can also be a bug, where the agent looked up the right ticket and then used an old ID. The calls look the same in both cases, so Habaki goes by what else it knows:

| The ID came from | Result |
| --- | --- |
| The latest lookup | Passes, as long as it also matches the run's input when the rule includes that. The next row is the exception |
| The latest lookup, but the run's input names the record of another one | [Can't tell](./reference/results.md#cant-tell), which fails the check, even with `--allow-unverified`. See [below](#when-the-input-names-another-record) |
| An earlier lookup, and the run's input has that ID in a field of its own | Passes. The preview shows the field as `root $.ticket` |
| An earlier lookup that was made with a value from the run's input, when the other lookups weren't | Passes. With the input `{"order": "1001"}`, that is `orders_lookup({"order": "1001"})` and not `orders_lookup({"order": "1002"})` |
| An earlier lookup, and nothing in the input tells it from the others | [Can't tell](./reference/results.md#cant-tell), which fails the check, even with `--allow-unverified` |
| No finished lookup in the run | Fails |

An ID inside a sentence, such as "please assign 4522", isn't a field of its own, and Habaki doesn't search text for it. An input that names only the customer doesn't settle which of the customer's orders was meant.

If your correct agent gets "can't tell" here, you have two ways out:

1. **Name the record in the input.** Where you record the test case, add the value that the lookup is called with as its own field: `{"message": "please assign 4522", "ticket": 4522}`. Habaki then knows which record was meant and still catches an old ID. You don't have to learn the rule again. If the value has only one or two characters, give the field the same name as in the lookup.
2. **Accept any record that the run looked up,** with `--allow-older-lookup`. Habaki then no longer catches an old ID from the same run.

With `--allow-older-lookup`, the agent may act on any record that the run looked up. Use it when your agent often compares records, and keep a test of your own for which one it picks. You can also add `"allowOlderLookup": true` to the [`outcome`](./reference/contract.md#outcome) of a saved rule.

The other checked fields have to come from the same record as the ID, also when the records are [items of one list](#when-several-values-come-from-a-list). If the agent makes the same lookup again, only the newer reply counts.

### When the input names another record

The input is `{"order": "A-1005"}`. The agent looks up A-1005, then A-1099, and refunds A-1099. That can be a refund on the wrong order. It can also be right, for example when A-1099 replaced A-1005. Habaki can't see which, so it reports "can't tell".

It does this only when the input tells the two lookups apart: one was called with a value that the input has in a field of its own, and the other wasn't. The run passes when:

- The input names both records, also when one is only in a sentence.
- The agent wrote the same thing another way: `1005` and `A-1005`, `42` and `ORD-0042`, a phone number with and without its country code, or a name without its accents or in another order.
- A search was made again with more or fewer words, such as "usb cable" and then "usb-c charging cable". Entirely different words don't count as the same search.
- Only the page, the limit or a cursor differs.
- The requested ID wasn't found with one setting, and then it was with another, such as a second region.
- The requested record already holds the ID that the write sent, in a field with the same name. An order with `customer_id` leads to that customer.
- The requested lookup returned no ID of the kind the write needs, and what it returned names the record that was looked up next. A search that returns a list of orders works this way.

A field such as `replaced_by` isn't enough, because a wrong order can be in `previous_order` just as well. The same goes for an agent that looks up a person and then acts on their manager, or that books another date because the requested one was full.

If your correct agent gets "can't tell" here, use one of the same two ways out:

1. **Add the record to act on to the input**, as a field of its own: `{"order": "A-1005", "replacement": "A-1099"}`. You don't have to learn the rule again.
2. **Accept any record that the run looked up,** with `--allow-older-lookup`. Habaki then no longer catches this mistake, or an old ID from the same run.

### When the lookup only repeats the ID

`get_balance({"employee_id": "emp-2230"})` replies with `{"employee_id": "emp-2230", "days": 12}`. The agent gave that ID to the lookup, so finding it in the reply proves nothing. An agent that invents `emp-9999` and sends it to both tools would match as well.

So Habaki asks where the agent got the ID. It looks in the run's input, in the system prompt and user messages of the recorded model calls, and in every earlier reply, also inside sentences. A reply that only repeats the ID doesn't count as a source, and neither do the model's own messages.

| Where the ID was before the lookup | Result |
| --- | --- |
| In the run's input, as a field or in a sentence | Passes |
| In the system prompt, the chat history or a retrieved text, if the trace recorded the model call that got it | Passes |
| In an earlier reply, as a field or in a sentence | Passes |
| Nowhere | [Can't tell](./reference/results.md#cant-tell), which fails the check, even with `--allow-unverified` |
| The input or an earlier reply is missing, cut short or hidden, so Habaki can't look | Can't tell. `--allow-unverified` lets it through |
| Anywhere, but the lookup's reply has only the ID and an error, such as a filled `error` field or `"ok": false` | Fails. The lookup didn't find the record |

If your good runs don't show where the ID came from, `protect` still learns the rule, but says under "Not checked" that a made-up ID passes. The self-check doesn't count it as caught. To close the gap, record the source, which is usually the user's message or a tool that the trace leaves out, and learn the rule again.

The same goes for dates, times and plain names, such as a city or a product. An agent works out "tomorrow" or "NYC" itself, so the value it uses is often not in the run word for word. Habaki then accepts any value that both calls share, and says so.

A lookup can also return a record that has an error of its own, such as `{"job_id": "job-7", "status": "failed", "error": "out of memory"}`. That record was found, so an agent that retries the job passes. If your good runs act on replies with nothing but the ID and an error, the rule accepts those too, and the preview says so.

This finds an ID that came from nowhere. It doesn't find one that belongs to somebody else and was in the input, the model's instructions or an earlier reply.

### When no lookup gives the action its ID

Some agents find a record in many ways. One run searches by email address, another opens an order, and a third gets the ID in the request. Then no lookup has the ID in every good run, and `protect --check-lookup` refuses. The best fix is a lookup that always returns the ID, because only then can Habaki tell a right ID from a wrong one.

If you can't change the agent, use the plain rule, and add `--id-seen-earlier` to find made-up IDs.

### The plain rule

`protect` learns this rule unless you ask for the one with a lookup:

- the action runs exactly once
- its reply shows no failure, such as `"error"`, `"success": false`, `false`, a status like `rejected`, an exception's name, or a short text such as "Error: locked", "Refund failed", "Order 7 not found" or "HTTP 500". [Unusual wording passes](./limits.md)

An empty, cut or hidden reply is "can't tell", which fails the check. A call that was clearly turned down doesn't count if the agent then sent another request. The same request sent again with [the same idempotency key](reference/contract.md#the-same-request-with-the-same-key) counts as one call. `--strict` counts every call.

**It doesn't find a wrong ID, a wrong amount, a skipped lookup or harm by another tool.** It also passes when the tool hides its failure. The safety checks, such as the one for dangerous commands, are off in this rule. You could write this test yourself in a few lines, if your tests can already see the tool calls.

There are two ways to check more:

| Option | What it adds | What it costs |
| --- | --- | --- |
| `--id-seen-earlier` | An ID or email address that nothing earlier in the run shows is "can't tell", also with `--allow-unverified`. That finds one that the agent made up. An action that doesn't send the ID fails, also if the tool allows that | A wrong ID that the run also shows still passes, such as another customer from the same list. So does a skipped lookup |
| `--check-lookup` | The ID has to match an earlier lookup, the reply has to confirm success, and new tools and unsafe calls fail too | It fits fewer agents and stops more runs that were right |

Earlier in the run means in the run's input, in what the model was told, or in an earlier reply. A lookup that only repeats the ID it was asked for doesn't count. The option needs an ID with at least 4 characters and a digit, or an email address, that every good run shows before the action. A short number or a plain word is in many texts by chance. When your good runs allow it, the preview names the option, and in a terminal `protect` asks.

These flags only mean something in the rule with a lookup, so each of them turns it on: `--required-arg` (beside `--id-seen-earlier` it only names the ID to look for), `--success-path`, `--success-equals`, `--success-present`, `--success-text`, `--success-arg`, `--refused-path`, `--fixed-arg`, `--allow-older-lookup`, `--allow-new-tools` and `--accept-call`.

### Which tools count as lookups

- A tool that your [config](./reference/config.md#tool-entries) marks as verified and read-only.
- A tool whose name reads as a lookup: `orders_lookup`, `get_order`, `crm_get_customer`, `issue_read`, `get_merge_request`, `order_status`. A name that also says something else, such as `get_and_delete`, doesn't count, and neither does the action itself.

The name is a guess, so read the tools after "Lookups" in the preview. A tool that changes something but is called `get_...` may then run twice with the same reply.

Habaki can't tell what `query_db`, `load_order` or a name in another language, such as `obtener_ticket`, does, so it doesn't let them run twice. If such a tool only reads, mark it in your config and pass that with `--config`. This works on a saved rule too.

### When a run uses a new tool

An agent may use a tool that none of the good runs used. Most of the time that is fine, such as one more lookup. So the check only gives a warning in four cases:

- **The tool only reads.** Its name says that it reads or calculates, such as `get_policy` or `calculate_total`, and it wasn't given something that writes, such as `DELETE FROM orders`. A name with a second verb, such as `check_and_fix`, doesn't count.
- **It was only sent queries that read.** The tool runs database statements, such as `sql_exec_tool` or `run_query`, and every statement in the run is a plain `SELECT`, `SHOW`, `DESCRIBE` or `EXPLAIN`. It doesn't matter if the database answered. A statement that calls a function that Habaki doesn't know, such as `SELECT refund_all()`, fails, and so does a call with an argument that could send the result somewhere, such as `destination_table`.
- **It was used on another record that the agent had opened.** The call names a record by an ID of its own, and a lookup opened that record before. Every ID in the call came from an earlier reply or the run's input. It has neither the ID that the action uses, nor an ID that a lookup returned with that record, such as its customer. This warning has a code of its own, `unexpected_write`, and stands right beside the verdict: `UNEXPECTED CHANGE  cancel_order may have changed something else in 1 run`.
- **It was turned down.** The tool replied to every call with [an error that says what was wrong with the request](reference/contract.md#calls-that-the-tool-turns-down), so nothing changed.

The run fails with `unapproved_tool` if the new tool:

- was given the same record as the action, or the customer or another ID that belongs to it
- deletes or removes something, by its name, on any record
- runs commands, code or any other statement, or sends any request, such as `bash` or `call_api`
- doesn't name a record by an ID, or its arguments weren't recorded
- was given a record that the agent hadn't opened, such as a transfer to an account that no lookup returned

**What you lose:** Habaki doesn't check whether the new call was right. If the agent refunds the right order and then also cancels somebody else's, the run passes with a warning. So does a tool that is called `get_order` and changes the order, and a query on a view that calls a function which changes something. Read the warnings, or choose one of these. If the action may move money or be hard to undo, such as `create_refund` or `send_email`, `protect` suggests `--strict`, and in a terminal you can answer `s` to save the rule that way.

| You want | Do this |
| --- | --- |
| Every new tool fails | `habaki protect --check-lookup --strict` |
| Every warning fails, also about speed and size | `habaki check --strict-warnings` |
| No new tool fails | `habaki protect --allow-new-tools` |
| One tool that reads but has an unclear name passes | [Mark it as read-only](reference/config.md#tool-entries) |

Rules that were saved with 1.0.0-rc.1 fail on every new tool that your config doesn't mark as read-only, until you learn them again.

## What it doesn't check

- **Values the agent chose itself.** The ID can match while the queue, amount or message is wrong. Habaki checks one of those only if it was [copied in every good run](#which-fields-are-checked).
- **Whether the lookup fetched the record you meant.** If the agent looks up the wrong order and refunds that one, the IDs still match. Habaki notices it only [when the input names another record](#when-the-input-names-another-record) that the agent also looked up, or when the rule also matches the ID with the input.
- **Whether the agent picked the right item from a list.** Any item that the lookup returned passes, or any item that the agent opened. To check the choice, [name the right one in the test input](limits.md#what-a-pass-doesnt-prove).
- **Whether the agent skipped a safety step.** The rule covers one action. If the good runs call `request_approval` before the refund and a later run doesn't, the refund still passes. The preview names each such tool after "Other tools", with the command for a second rule that requires it.
- **What the agent said** in its final answer.
- **What really happened outside.** A reply of `{"ok": true}` shows what the tool returned, not that the refund arrived.

Keep your own tests for those.

## Runs that must not act

By default every run has to act. If some shouldn't, tag them and use `--selector-tag` with `--forbid-tag` or `--forbid-excluded`. See [When the agent must not act](./tutorials/must-not-act.md).

## When Habaki isn't sure what the action is

In a terminal, Habaki asks. In a script, use these options:

| Option | Use it when |
| --- | --- |
| `--require-outcome refunds_create` | More than one tool could be [the action](#which-call-is-the-action), or Habaki took another one |
| `--required-arg charge_id` | You want the preview and the messages to call another field the ID. Habaki checks every copied field anyway |
| `--fixed-arg status` | Only one value of that field can be right. See [above](#a-value-that-is-always-the-same) |
| `--success-path '$.status' --success-equals created` | The reply says it worked in an unusual field |
| `--success-present '$.receipt_url'` | The reply has a receipt but no yes or no. Confirm first that the tool returns one only when it made the change |
| `--success-present '$.rowCount'` | The reply has a count of changed rows. 0 then fails |
| `--success-path '$.ticket.assignee_id' --success-arg assignee_id` | The reply is the changed record. It has to show the value that the agent sent |
| `--success-text 'Refund # issued'` | The reply is a sentence. Any other reply then fails. See [Tools that reply in words](./reference/contract.md#tools-that-reply-in-words) |
| `--allow-older-lookup` | A good run looks at another record before it acts, and the input doesn't name the right one, or names another. See [above](#when-the-agent-looks-at-more-than-one-record) |
| `--check-lookup` | You want the rule with a lookup, and none of the flags below that turn it on. See [above](#the-plain-rule) |
| `--id-seen-earlier` | You want the plain rule to find made-up IDs too. See [above](#the-plain-rule) |
| `--accept-call` | A good run joins shell commands, or calls localhost, a private address or a path with `..`, and that is right for this agent. See [what the safety checks stop](troubleshooting.md#safety-policy-blocked-or-the-safety-checks-stop-a-call) |
| `--require-outcome refunds_create --refused-path '$.refused'` | Your own code sometimes refuses the call before it runs, and the agent asks again. See [Calls your code refuses](./reference/contract.md#calls-your-code-refuses) |

Habaki recognizes `true` in fields such as `ok`, `success` and `acknowledged`, and common words such as `created`, `sent` and `succeeded` in `status`, unless the lookup had already returned that status. When the tool sends the changed record back, Habaki uses the field that shows what the agent sent. It doesn't accept `open` without asking. [How a reply proves success](./reference/contract.md#how-a-reply-proves-success) lists the common replies.

`habaki protect --diagnose --file runs.json` says whether your recordings fit, without saving anything.

If some good runs never did the action, Habaki says how many and doesn't guess why. In a terminal, `protect` names them and offers tags that set them apart from the rest. Every choice covers both kinds of run, so none is left unchecked, and pressing Enter cancels. It offers nothing when the tags don't separate all of them, because a run that skipped the action by mistake looks the same as one that was right to stop.

## What gets saved

| File | What it's for |
| --- | --- |
| `contract.json` | The rule |
| `baseline.json` | Which cases you had, how many completed, what they cost, and fingerprints of what each one sent |
| `ci.sh` | The script for CI. [Run Habaki in CI](./ci/README.md) shows how to use it |

Read them before you commit them. They contain tool names, field names and the tags you selected. Recorded values are left out, apart from simple ones that were the same in every run, such as `true` or `open`. A customer's name can stay if every run uses it as a field name. [What Habaki keeps out of its reports](./redaction.md) has the full list.

## What fails the build

| What Habaki found | `check` with `--baseline` | To change it |
| --- | --- | --- |
| Action skipped, repeated, forbidden or refused, an ID that the run didn't look up, lookup not finished, or, in a run that has to act, [a new tool that may have done harm](#when-a-run-uses-a-new-tool) | Fails | Fix the agent, or [save a new rule](./tutorials/change-the-rule.md) if the change was intended |
| A run it can't judge, such as a timeout or a reply of `"true"` as text | Fails | Make the pretend tool give a clear answer. `--allow-unverified` lets these through, but the drop in completed runs still counts |
| A case is missing, fewer runs completed, more tool errors, or the cost of each completed action rose by 20% or more | Fails | `habaki rebaseline`, if you meant it |
| A case sent [another ID, amount, date or choice than its saved good run](#compare-a-case-with-its-saved-good-run) | Passes with a note | `--strict-values` makes it fail |
| A slower call or a larger reply | Fails | `--allow-performance-drift` turns this into a note |
| An extra tool that your config marks as read-only | Passes with a warning | `--strict-warnings` makes it fail |

`--max-total-usd 5` also fails the check if the runs cost more than $5 by Habaki's estimate, or if the cost can't be worked out.

## Compare a case with its saved good run

An agent can look up the right order and then pick the wrong item from it. Nothing in that run shows the mistake. A good run of the same case does, so `check --baseline` and `ci.sh` compare the two. In the terminal, a line under `PASS` tells you to look. The end of the result names the case:

```text
Another ID than the saved good run · case:late-order: return_item (item_id). Look whether the agent picked the right one. This doesn't fail the check. Use --strict-values to make it fail.
```

**Which runs are compared.** Two runs are the same case if they have the same `case:` tag and exactly the same input. Without a tag, the input alone counts. A case that has no saved good run isn't compared, and neither is a baseline whose runs have no recorded input. If a model plays the customer in your tests, the first message is often different each time, and then the case doesn't match. Record the fixed task as the input of the run instead, such as `{"task": "Return the lamp from order A-1005"}`.

**What you see.** Another ID, such as another `item_id`, `order_number` or `payment_method_id`, is printed as `Another ID than the saved good run`. Habaki goes by the name of the argument. Any other difference, such as an amount, a date or a reason, is printed as `Other values, same IDs`. Neither fails the check, because a task often has more than one right answer. Pass `--strict-values` if each of your cases has exactly one right answer and the test data stays the same. Then both fail with `case_values_changed`.

This comparison is new. We tried it on public test runs that we had already used while building it. In runs that we hadn't seen, only two wrong ones could be compared, so we don't know yet how often it finds a mistake. It also named some correct runs, mostly because each recording made new IDs. So read it as a hint.

**Which arguments are compared.** `protect` prints the list, and `baseline.json` has it under `caseValues`. It covers the action, and tools that [make what the action uses](#when-one-step-makes-what-the-next-one-uses), such as `create_invoice`. These aren't compared:

- text the agent writes itself, such as a note, a subject or a reason in its own words. A reason that comes from a short list is compared
- times, keys and IDs that nothing in the good run shows, and IDs that an earlier step made in that run, such as a draft ID
- what describes a person, such as a name, an email address, a phone number, an address, a birth date or a salary, and passwords, card numbers and similar secrets. [Nothing is saved for these](redaction.md#fingerprints-of-what-a-case-sent), so Habaki doesn't notice an email to the wrong person
- arguments that differ between good runs of one case, if that happens in at least two cases and in half of those that have several runs

The order of a list doesn't count, and neither do capitals, spaces or [another way to write](#values-written-another-way) a date, phone number or amount. An argument that only one of the two runs sent is reported and doesn't fail. In public test runs, agents did that more often when they were right than when they were wrong.

**When a case has several right answers.** Save several good runs of it in one file, and run `habaki rebaseline`. Any of those calls counts as the same, but not a mix of two. A case with more than 10 different answers isn't compared.

**When a new value is right too.** Run this on the new runs, and look at the cases it names before you commit:

<!-- not run: needs runs of your own -->
```bash
habaki rebaseline --contract review/contract.json --file new.jsonl --out review/baseline.json --offline --no-config --force --keep-values
```

Leave out `--keep-values` if the old value is now wrong. If an earlier `--keep-values` accepted a second answer, use it at every later refresh too. Otherwise only the answers in the new runs stay, and the command says so. If an argument should never be compared, add its name to `notCompared` in the baseline. That counts from the next check, and later refreshes keep it.

**What it can't tell.** It knows what a good run did, not what is right. If your saved run picked the wrong item, a correct one is named. If a task can be solved with several items and you saved one, the others are named. With `--strict-values` they fail. If the data that your lookups return changes from run to run, use fixed test data and leave `--strict-values` out.

## Several workflows

Runs of one job may need another number of lookups each time, or other ones. That is still one job if the tools that act are the same in every run. If Habaki can't tell from a name whether a tool acts, name the action with `--require-outcome`. Every good run has to call it exactly once.

The rule is only about that action. If some good runs also took another step, such as asking for approval, the preview says how many did. Habaki can't tell whether the others left it out by mistake.

Save each rule in its own folder, such as `reviews/refunds/` and `reviews/routing/`, and check them together:

<!-- not run: needs two saved rules -->
```bash
habaki check --dir reviews --file candidate.json --offline --no-config
```

Each rule needs `--selector-tag` when they share a file. Otherwise the refund rule expects a refund in every routing run too.
