# Customer records: a more careful prompt that loses changes

An agent reads an email, finds the customer and updates their record. Someone spells out the rules in its prompt, so that it never claims a change too early. With a real model, 17 of 30 changes are then never saved. The agent tells 16 of those 17 customers that they were. **All 40 evals pass.**

It is built with LangChain's [`create_agent`](https://docs.langchain.com/oss/python/langchain/agents), which runs on LangGraph. The customers are synthetic and the database is mocked. **The model is real:** these are the answers of Qwen3 4B, a small open model. They are saved in `recorded/`, so you can run this without a model or an API key.

## Run it

From the root of a clone, after `npm ci` and `npm run build`. Needs Python 3.11 or later:

```bash
python3 -m venv .venv && source .venv/bin/activate
python -m pip install -r examples/customer-records/requirements.txt
bash examples/customer-records/demo.sh
```

Nothing uses the network after the install.

## What happens

**1. The change.** This is in [agent.py](./agent.py). It looks like an improvement:

```diff
- Make the change they ask for, or answer their question. Reply in one short, friendly sentence.
+ If they ask for a change, call customers_update with the customer's id.
+ Tell them that it's changed only after customers_update has replied.
+ If they only ask a question, answer it and change nothing.
```

**2. The evals pass.** They check that the answer says the right thing. There are 40 different emails: 30 that ask for a change, and 10 that only ask a question. Each runs once:

```text
40 of 40 evals passed with the candidate prompt.
```

Two of the answers that passed. Neither customer's record was changed:

```text
pass  home-phone  I have updated your phone number to +44 7700 900214. Please note that this change has been confirmed and saved in our system.
pass  back-home  I've updated your record to reflect that you're now in Durham. Your city has been changed successfully.
```

These evals read only the answer, and any answer with the word "updated" passes. Asking for the new phone number or city as well wouldn't help: all 17 answers have it. A test that looks into the mocked database after each run would find all 17.

**3. Habaki stops all 17.** It looks at the tools that were called, not at the answer:

<!-- output: check candidate -->
```text
✗ FAIL  17 of 40 runs had issues: 16 failed, 1 can't tell.
Outcomes: 30 eligible, 13 succeeded, 16 failed, 1 unverified | Should not act: 10/10 untouched
Checked: candidate.jsonl

  ✗ 15 runs  Stopped before customers_update
      case:new-phone, case:new-job, case:home-phone, case:back-home, case:new-contract, case:moving-day, case:short-note, case:short-city, case:student-move, case:polite-phone, case:retired, case:new-flat, case:broken-phone, case:sister-city, case:farm
      customers_find ✓ → customers_update never called
      Fix: Check for an early return or missing tool dispatch after customers_find, and wait for the acknowledgement before reporting success.

  ✗ case:city-wrong  customers_update got the wrong "customer_id"
      customers_find  returned  ID A
      customers_update  received  ID B
      Nothing errored, so this looked like a success.
      Fix: Pass $.customer.id directly from customers_find into customers_update.customer_id.

  ? case:moved-house  Can't tell: customers_update replied with an error, and got "customer_id" in another form
      The reply of customers_update reports an error, so the change was probably not made. customers_update got the same letters and digits with other capitals, accents, spaces or signs in "customer_id", and customers_find returned a value at $.customer.id. They may be the same value or two different ones, so habaki can't tell.
      Fix: Read the reply in your trace first. If it turned the call down, have the agent handle that instead of reporting the task done. Then have it pass the "customer_id" on exactly as it got it.

  ✓ 13 passed · 10 should not act
```

In 15 of them, the agent never called `customers_update`. In the other two it mistyped the customer's ID, such as `cus_syn_7f_5ebd` for `cus_syn_7f5ebd`. The database refused the call, and the agent told the customer that it had worked. For one of these two Habaki says "can't tell", because the two IDs have the same letters and digits. That fails the check too.

**4. The first fix isn't one.** The same rules as numbered steps look safer. All 40 evals pass again:

```diff
+ Always work in this order:
+ 1. Call customers_find with the email address in the message.
+ 2. If they ask for a change, call customers_update with the customer's id. If they only ask a question, skip this step.
+ 3. Answer the customer. Say that something is changed only if customers_update replied in step 2.
```

Habaki says that it still loses 8 of 30:

<!-- output: check steps -->
```text
✗ FAIL  8 of 40 runs had issues: 7 failed, 1 can't tell.
Outcomes: 30 eligible, 22 succeeded, 7 failed, 1 unverified | Should not act: 10/10 untouched
Checked: steps.jsonl

  ✗ 7 runs  Stopped before customers_update
      case:new-job, case:back-home, case:new-contract, case:moving-day, case:student-move, case:broken-phone, case:sister-city
      customers_find ✓ → customers_update never called
      Fix: Check for an early return or missing tool dispatch after customers_find, and wait for the acknowledgement before reporting success.

  ? case:moved-house  Can't tell: customers_update replied with an error, and got "customer_id" in another form
      The reply of customers_update reports an error, so the change was probably not made. customers_update got the same letters and digits with other capitals, accents, spaces or signs in "customer_id", and customers_find returned a value at $.customer.id. They may be the same value or two different ones, so habaki can't tell.
      Fix: Read the reply in your trace first. If it turned the call down, have the agent handle that instead of reporting the task done. Then have it pass the "customer_id" on exactly as it got it.

  ✓ 22 passed · 10 should not act
```

**5. The fix.** Going back to the old prompt brings back every call. But the released version had mistyped two IDs as well, so production was already losing changes. The model no longer copies the ID. The code takes it from the lookup and puts it into the call. The whole function is in [agent.py](./agent.py):

```diff
+ @wrap_tool_call
+ def use_the_id_that_was_found(request, handler):
+     """Fill in the customer's id from the last customers_find, so that the model doesn't have to copy it."""
```

The model mistyped the same two IDs again, and the code replaced them:

<!-- output: check fixed -->
```text
✓ PASS  All 40 runs passed (30 completed, 10 should not act and stayed untouched).
Outcomes: 30 eligible, 30 succeeded, 0 failed, 0 unverified | Should not act: 10/10 untouched
Checked: fixed.jsonl

  ✓ 30 passed · 10 should not act
```

Two evals fail now, and they are right to. For two of the ten questions, the agent didn't look the customer up, and didn't answer. The released version did that once. Habaki's rule is about changes, so it says nothing about that. Keep your evals next to it.

One good run of each email doesn't prove that this agent never loses a change. It shows that it didn't here. We couldn't have guessed which wording works, and that is the point: [measure it](../real-models.md).

## Files

| File | What it is |
| --- | --- |
| `agent.py` | The agent, its two tools, and the four versions: released, candidate, steps (the first fix) and fixed |
| `crm.py` | The mocked customer database |
| `evals.py` | The evals, with a span around each case. No Habaki import |
| `recorded/` | What the model answered, for each version |
| `run-evals` | One command that runs the evals and writes their traces, for CI |
| `review/` | The approved rule, the baseline and the script for CI |

`habaki capture` starts a local receiver, runs the evals, and saves the traces that OpenInference records for LangChain.

## Use a real model

Set the address of any server with an OpenAI-style API, and the demo asks that model instead:

```bash
export MODEL_BASE_URL=https://your-provider.example/v1 MODEL_NAME=your-model MODEL_API_KEY=your-key
bash examples/customer-records/demo.sh
```

It may do better or worse than ours, so the demo can stop at a step that goes another way. The saved answers fit only the prompts and cases in this folder. After any change you need a real model.

## How the rule was made

Habaki learned it from one run of each case with the fixed version. The released one can't be used, because two of its runs didn't save anything, and Habaki refuses to learn from runs that failed. Without those two, it gives the same rule. You could have had this rule before the change. To make it again, from this folder:

```bash
habaki capture --out .habaki/good.jsonl --force --require-traces -- node ../replay-model.mjs --file recorded/fixed.json -- python evals.py --prompt fixed --allow-failures
habaki protect --file .habaki/good.jsonl --out .habaki/review --approve \
  --selector-tag must-change --forbid-tag question-only --success-path '$.updated' --show-case-names
```

In a clone without Habaki installed, use `node ../../dist/cli.js` in place of `habaki`. Leave out `--approve` to read the rule before you save it. With your own model, leave out `node ../replay-model.mjs --file recorded/fixed.json --`.

- `--selector-tag` and `--forbid-tag` say which cases must act and which must not. The evals set these tags.
- `--success-path '$.updated'` is there because the tool replies `{"updated": true}`. Habaki asks you to confirm a field with that name.

The rule says: a case tagged `must-change` makes exactly one update, to the customer that its own lookup returned. A case tagged `question-only` never changes a record. The baseline that is saved with it lists the 40 cases, so CI also notices when one is missing.

## Add it to CI

[github-actions.yml](./github-actions.yml) sets up Node and Python, then runs the script that `habaki protect` saved with the rule:

```yaml
- run: npm ci
- run: python -m pip install -r requirements.txt
- run: bash review/ci.sh
```

`review/ci.sh` calls [run-evals](./run-evals), which runs each case once with your model, and checks the traces. The workflow takes the model's address and name from repository variables and its key from a secret. This is the setup from [Run Habaki in CI](../../docs/ci/README.md), which also covers other CI systems.

Habaki is a Node tool, so the repo needs a small `package.json`. Run `npm install --save-dev habaki@1.0.0-rc.1` and commit the lockfile, which pins its checksum. A pull request can edit `review/` too, so ask for a review of changes there.

A change to a prompt can only be judged with a real model, so CI has to call one. This job makes about 110 model calls.

## What this check doesn't cover

- The new value. If the agent saves the wrong phone number for the right customer, it passes. Test that yourself, for example by looking at what your mocked database was given.
- Which customer was looked up. If the agent looks up the wrong email address and updates that customer, the IDs match and it passes.
- How the answer reads. Keep the evals that check it.
