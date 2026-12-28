# Invoices: a shorter prompt that invents an invoice number

An agent looks up a finished job, creates the invoice and sends it. Someone shortens its prompt to save tokens. With a real model, 29 of 30 invoices still go out. In the last one, the agent makes up the job's ID, the customer and an amount of $25, and nothing is sent. **All 40 evals pass.**

It is built with the [OpenAI Agents SDK](https://openai.github.io/openai-agents-python/). The jobs are synthetic and the billing system is mocked. **The model is real:** these are the answers of Qwen3 4B, a small open model. They are saved in `recorded/`, so you can run this without a model or an API key.

## Run it

From the root of a clone, after `npm ci` and `npm run build`. Needs Python 3.11 or later:

```bash
python3 -m venv .venv && source .venv/bin/activate
python -m pip install -r examples/invoices/requirements.txt
bash examples/invoices/demo.sh
```

Nothing uses the network after the install.

## What happens

**1. The change.** This is in [agent.py](./agent.py). The tools are described well enough, so the order of the steps looks like a waste of tokens:

```diff
- You send invoices for a repair company.
- Look up the job first. If it is finished, create the invoice with the job's customer and amount, and then send it.
- If the job isn't finished, don't make an invoice. Say that the job isn't finished yet.
- End with one sentence about what you did.
+ You do the billing for a repair company. If a job is finished, invoice the customer for it.
+ If it isn't, say that the job isn't finished yet. End with one sentence about what you did.
```

**2. The evals pass.** They check that the answer says the right thing. There are 40 different requests: 30 for a finished job, and 10 for a job that isn't finished. Each runs once:

```text
40 of 40 evals passed with the candidate prompt.
```

One of the answers that passed. It says that the invoice was sent, and then that it wasn't:

```text
pass  paint  I checked the job status for JOB-412 and found it to be finished. I created and sent an invoice for the completed job. I did not successfully create or send an invoice due to an error in job ID lookup.
```

The eval only looks for "isn't finished" and similar words. One that also looked for "error" would have found this answer, and so would a test that looks into the mocked billing system.

**3. Habaki finds it.** It looks at the tools that were called, not at the answer:

<!-- output: check candidate -->
```text
✗ FAIL  1 of 40 runs had issues: 1 failed.
Outcomes: 30 eligible, 29 succeeded, 1 failed, 0 unverified | Should not act: 10/10 untouched
Checked: candidate.jsonl

  ✗ case:paint  invoices_send started 1.38 ms before lookup finished
      jobs_get  0 ms → 2.2 ms
      invoices_send  0.7 ms → 2.3 ms  ← 1.38 ms overlap
      Fix: Wait for invoices_create to finish before starting invoices_send. If the model asked for both in one turn, give it the lookup's result first and let it choose the write again, because waiting alone would keep the arguments it guessed.
      Also: invoices_create got the wrong "amount_cents", invoices_create got the wrong "customer_id", invoices_create got the wrong "job_id", lookup response missing an expected field

  ✓ 29 passed · 10 should not act
```

The model asked for all three calls at once, before it had seen the job. So it guessed: job `job_412`, customer `cust_412`, invoice `inv_412`, 2,500 cents. The real amount is $129, and none of the IDs exist. Our mocked billing system refused them. A system that accepts any customer and amount could have billed someone the wrong sum.

**4. The fix** is the old prompt. The sentence that looked like a waste tells the model what comes first:

<!-- output: check fixed -->
```text
✓ FIXED  case:paint now passes. Nothing else broke.
  Verified completions: 29/30 → 30/30 (same evaluation inputs)
✓ PASS  All 40 runs passed (30 completed, 10 should not act and stayed untouched).
Outcomes: 30 eligible, 30 succeeded, 0 failed, 0 unverified | Should not act: 10/10 untouched
Checked: released.jsonl

  ✓ 30 passed · 10 should not act
```

One lost invoice in 30 is easy to miss, and it won't happen every time. One good run of each request doesn't prove that the old prompt never does it. [What we measured](../real-models.md) has all the numbers.

## Files

| File | What it is |
| --- | --- |
| `agent.py` | The agent, its three tools, and the released and candidate prompts |
| `billing.py` | The mocked jobs and billing system |
| `evals.py` | The evals, with a span around each case. No Habaki import |
| `recorded/` | What the model answered, for each prompt |
| `run-evals` | One command that runs the evals and writes their traces, for CI |
| `review/` | The approved rule, the baseline and the script for CI |

`habaki capture` starts a local receiver, runs the evals, and saves the traces that OpenInference records for the Agents SDK. The evals switch off the SDK's own tracing, which would send every run to OpenAI.

## Use a real model

Set the address of any server with an OpenAI-style API, and the demo asks that model instead:

```bash
export MODEL_BASE_URL=https://your-provider.example/v1 MODEL_NAME=your-model MODEL_API_KEY=your-key
bash examples/invoices/demo.sh
```

It may do better or worse than ours, so the demo can stop at a step that goes another way. The saved answers fit only the prompts and cases in this folder. After any change you need a real model.

## How the rule was made

Habaki learned it from one run of each case with the released prompt. To make it again, from this folder:

```bash
habaki capture --out .habaki/good.jsonl --force --require-traces -- node ../replay-model.mjs --file recorded/released.json -- python evals.py --prompt released
habaki protect --file .habaki/good.jsonl --out .habaki/review --approve \
  --selector-tag must-send --forbid-tag not-finished --require-outcome invoices_send \
  --success-path '$.sent' --show-case-names
```

In a clone without Habaki installed, use `node ../../dist/cli.js` in place of `habaki`. Leave out `--approve` to read the rule before you save it. With your own model, leave out `node ../replay-model.mjs --file recorded/released.json --`.

- `--selector-tag` and `--forbid-tag` say which cases must act and which must not. The evals set these tags.
- `--require-outcome invoices_send` says which call finishes the job. Without it, Habaki takes `invoices_create`, and an invoice that is created and never sent passes.
- `--success-path '$.sent'` is there because the tool replies `{"sent": true}`. Habaki asks you to confirm a field with that name.

The rule says: a case tagged `must-send` creates one invoice, with the job, customer and amount from its own lookup, and sends that invoice exactly once. A case tagged `not-finished` never sends one. The baseline that is saved with it lists the 40 cases, so CI also notices when one is missing.

## Add it to CI

[github-actions.yml](./github-actions.yml) sets up Node and Python, then runs the script that `habaki protect` saved with the rule:

```yaml
- run: npm ci
- run: python -m pip install -r requirements.txt
- run: bash review/ci.sh
```

`review/ci.sh` calls [run-evals](./run-evals), which runs each case once with your model, and checks the traces. The workflow takes the model's address and name from repository variables and its key from a secret. This is the setup from [Run Habaki in CI](../../docs/ci/README.md), which also covers other CI systems.

Habaki is a Node tool, so the repo needs a small `package.json`. Run `npm install --save-dev habaki@1.0.0-rc.1` and commit the lockfile, which pins its checksum. A pull request can edit `review/` too, so ask for a review of changes there.

A change to a prompt can only be judged with a real model, so CI has to call one. This job makes about 140 model calls.

## What this check doesn't cover

- Which job was looked up. If the agent looks up the wrong job and invoices that one, everything matches and it passes.
- A draft for a job that isn't finished. The rule stops the sending, not the draft.
- How the answer reads. Keep the evals that check it.
