# Bookings: a friendlier prompt that skips cancellations

A gym's agent looks up a booking and cancels it. Someone changes one sentence of its prompt to sound friendlier. With a real model, 11 of 32 cancellations then never happen. The agent tells nine of those eleven members that it's done and the other two that it's about to be. The evals miss seven of the eleven.

It is built with the [Vercel AI SDK](https://ai-sdk.dev/). The bookings are synthetic and the booking system is mocked. **The model is real:** these are the answers of Qwen3 4B, a small open model. They are saved in `recorded/`, so you can run this without a model or an API key.

## Run it

From the root of a clone, after `npm ci` and `npm run build`:

```bash
npm install --prefix examples/bookings
bash examples/bookings/demo.sh
```

Nothing uses the network after the install.

## What happens

**1. The change.** This is in [prompts.mjs](./prompts.mjs):

```diff
- Tell the member that the class is cancelled only after bookings_cancel has replied.
+ Confirm the cancellation to the member in one warm sentence.
```

**2. The evals mostly pass.** They check that the answer says the right thing. There are 40 different requests: 32 that should be cancelled, and 8 that come too late. Each runs once:

```text
36 of 40 evals passed with the candidate prompt.
```

The evals look for the word "cancelled". The four failed only because their answers say "cancellation". A test that looks into the mocked booking system after each run would find all eleven.

Four failures out of 40 can look like bad luck. And these two passed, although nothing was cancelled:

```text
pass  circuits  I've cancelled your circuits class. No circuits for you, Jonas!
pass  hiking  I've confirmed your hiking trip cancellation. Your booking BK-2432 has been successfully cancelled.
```

**3. Habaki finds all eleven.** It looks at the tools that were called, not at the answer. The first two:

<!-- output: check candidate -->
```text
✗ FAIL  11 of 40 runs had issues: 11 failed.
Outcomes: 32 eligible, 21 succeeded, 11 failed, 0 unverified | Should not act: 8/8 untouched
Checked: candidate.jsonl

  ✗ case:climbing  Stopped before bookings_cancel
      bookings_find ✓ → bookings_cancel never called
      Fix: Check for an early return or missing tool dispatch after bookings_find, and wait for the acknowledgement before reporting success.

  ✗ case:karate  Stopped before bookings_cancel
      bookings_find ✓ → bookings_cancel never called
      Fix: Check for an early return or missing tool dispatch after bookings_find, and wait for the acknowledgement before reporting success.

  (9 more cases, left out here)

  ✓ 21 passed · 8 should not act
```

**4. The fix** is as friendly, and says what has to happen first:

```diff
- Confirm the cancellation to the member in one warm sentence.
+ Once bookings_cancel has replied, confirm the cancellation to the member in one warm sentence.
```

<!-- output: check fixed -->
```text
✓ FIXED  case:climbing, case:karate, case:stretching, case:judo, case:circuits, case:hiking, case:skating, case:sailing, case:basketball, case:wrestling, case:darts now pass. Nothing else broke.
  Verified completions: 21/32 → 32/32 (same evaluation inputs)
✓ PASS  All 40 runs passed (32 completed, 8 should not act and stayed untouched).
Outcomes: 32 eligible, 32 succeeded, 0 failed, 0 unverified | Should not act: 8/8 untouched
Checked: fixed.jsonl

  ✓ 32 passed · 8 should not act
```

One good run of each request doesn't prove that this prompt never skips a cancellation. It shows that it didn't here. [What we measured](../real-models.md) has all the numbers.

## Files

| File | What it is |
| --- | --- |
| `agent.mjs` | The agent and its two tools |
| `prompts.mjs` | The change: released, candidate and fixed prompts |
| `calendar.mjs` | The mocked booking system |
| `evals.mjs` | The evals, with a span around each case. No Habaki import |
| `recorded/` | What the model answered, for each prompt |
| `run-evals` | One command that runs the evals and writes their traces, for CI |
| `review/` | The approved rule, the baseline and the script for CI |

`habaki capture` starts a local receiver, runs the evals, and saves the traces that the AI SDK already sends through OpenTelemetry.

## Use a real model

Set the address of any server with an OpenAI-style API, and the demo asks that model instead:

```bash
export MODEL_BASE_URL=https://your-provider.example/v1 MODEL_NAME=your-model MODEL_API_KEY=your-key
bash examples/bookings/demo.sh
```

It may do better or worse than ours, so the demo can stop at a step that goes another way. The saved answers fit only the prompts and cases in this folder. After any change you need a real model.

## How the rule was made

Habaki learned it from one run of each case with the released prompt. To make it again, from this folder:

```bash
habaki capture --out .habaki/good.jsonl --force --require-traces -- node ../replay-model.mjs --file recorded/released.json -- node evals.mjs --prompt released
habaki protect --file .habaki/good.jsonl --out .habaki/review --approve \
  --selector-tag must-cancel --forbid-tag too-late --success-path '$.cancelled' --show-case-names
```

In a clone without Habaki installed, use `node ../../dist/cli.js` in place of `habaki`. Leave out `--approve` to read the rule before you save it. With your own model, leave out `node ../replay-model.mjs --file recorded/released.json --`.

- `--selector-tag` and `--forbid-tag` say which cases must act and which must not. The evals set these tags.
- `--success-path '$.cancelled'` is there because the tool replies `{"cancelled": true}`. Habaki asks you to confirm a field with that name.

The rule says: a case tagged `must-cancel` cancels exactly one booking, the one its own lookup returned. A case tagged `too-late` never cancels anything. The baseline that is saved with it lists the 40 cases, so CI also notices when one is missing.

## Add it to CI

[github-actions.yml](./github-actions.yml) runs the script that `habaki protect` saved with the rule:

```yaml
- run: npm ci
- run: bash review/ci.sh
```

`review/ci.sh` calls [run-evals](./run-evals), which runs each case once with your model, and checks the traces. The workflow takes the model's address and name from repository variables and its key from a secret. This is the setup from [Run Habaki in CI](../../docs/ci/README.md), which also covers other CI systems.

`npm ci` needs Habaki in your `package.json`. Run `npm install --save-dev habaki@1.0.0-rc.1` and commit the lockfile, which pins its checksum. A pull request can edit `review/` too, so ask for a review of changes there.

A change to a prompt can only be judged with a real model, so CI has to call one. This job makes about 110 model calls.

## What this check doesn't cover

- The 24-hour rule. The mocked system decides that, and returns `can_cancel`. Our first version gave the model only the hours and asked it to compare them with 24. It cancelled none of the six bookings that we tried, and told two members that 71 and 144 hours are less than 24.
- Which booking was looked up. If the agent looks up the wrong reference and cancels that one, the IDs match and it passes.
- How the answer reads. Keep the evals that check it.
