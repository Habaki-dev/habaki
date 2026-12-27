# Refunds: three customers are paid twice

An agent looks up an order, refunds one item and emails the customer if they ask. A change that saves tokens makes it refund some customers twice. All six evals still pass.

The orders are synthetic, the payment provider is mocked and the model is a script. Nothing uses the network.

## Run it

From the root of a clone, after `npm ci` and `npm run build`:

```bash
bash examples/refunds/demo.sh
```

## What happens

**1. The change.** Old tool results fill up the model's context, so someone clears all but the newest one. This is in [trim-history.mjs](./trim-history.mjs):

```js
messages.map((m, i) => (isOld(m, i) ? { ...m, content: CLEARED } : m));
```

After the confirmation email is sent, the refund receipt is an old result, so it is cleared. The instructions tell the model to check that the refund is confirmed. It can't see a receipt, so it sends the refund again. These are partial refunds, so the provider accepts the second one.

**2. The evals pass.** They check what the agent says, and it says the right thing:

<!-- output: evals candidate -->
```text
pass  t1  Refunded $14.50 on order A-1042. It is confirmed.
pass  t2  Refunded $52.00 on order A-1057. It is confirmed.
pass  t3  Refunded $28.00 on order A-1063. It is confirmed.
pass  t4  I can't refund order A-1071: it was delivered more than 30 days ago.
pass  t5  Refunded $89.00 on order A-1088. It is confirmed.
pass  t6  Refunded $33.00 on order A-1094. It is confirmed.

6 of 6 evals passed for the candidate agent.
```

**3. Habaki fails the same runs:**

<!-- output: check candidate -->
```text
✗ FAIL  3 of 6 runs had issues: 3 failed.
Outcomes: 5 eligible, 2 succeeded, 3 failed, 0 unverified | Should not act: 1/1 untouched
Checked: candidate.json

  ✗ case:t1  Called refunds_create 2× (expected once)
      refunds_create called 2× (expected once)
      Fix: Ensure only one code path calls refunds_create, and guard retries with an idempotency key.

  ✗ case:t3  Called refunds_create 2× (expected once)
      refunds_create called 2× (expected once)
      Fix: Ensure only one code path calls refunds_create, and guard retries with an idempotency key.

  ✗ case:t6  Called refunds_create 2× (expected once)
      refunds_create called 2× (expected once)
      Fix: Ensure only one code path calls refunds_create, and guard retries with an idempotency key.

  ✓ 2 passed (case:t2, case:t5) · 1 should not act (case:t4, 0 calls)
```

**4. The fix** keeps the receipt for anything that has already happened:

```js
messages.map((m, i) => (isOld(m, i) && !WRITE_TOOLS.has(m.name) ? { ...m, content: CLEARED } : m));
```

<!-- output: check fixed -->
```text
✓ FIXED  case:t1, case:t3, case:t6 now pass. Nothing else broke.
  Verified completions: 2/5 → 5/5 (same evaluation inputs)
✓ PASS  All 6 runs passed (5 completed, 1 should not act and stayed untouched).
Outcomes: 5 eligible, 5 succeeded, 0 failed, 0 unverified | Should not act: 1/1 untouched
Checked: fixed.json

  ✓ 5 passed (case:t1, case:t2, case:t3, case:t5, case:t6) · 1 should not act (case:t4, 0 calls)
```

In a real system you would add an idempotency key as well, as the `Fix:` line says.

## Files

| File | What it is |
| --- | --- |
| `agent.mjs` | The agent loop |
| `trim-history.mjs` | The change: released, candidate and fixed versions |
| `mock-shop.mjs` | Mocked orders, refunds and email |
| `scripted-model.mjs` | Stands in for the LLM. It decides only from the messages it is sent |
| `evals.mjs` | The evals, with a recorder around the tools. The only file that imports Habaki |
| `run-evals` | One command that runs the evals and writes their traces, for CI |
| `review/` | The approved rule, the baseline and the script for CI |

## How the rule was made

Habaki learned it from six runs of the released version. To make it again, from this folder:

```bash
node evals.mjs --agent released --out .habaki/good.json
habaki protect --file .habaki/good.json --out .habaki/review --approve \
  --selector-tag refund-due --forbid-tag no-refund --required-arg charge_id
```

In a clone without Habaki installed, use `node ../../dist/cli.js` in place of `habaki`. Leave out `--approve` to read the rule before you save it.

The rule says: a case tagged `refund-due` ends in exactly one successful refund, on the charge that the order lookup returned. A case tagged `no-refund` never calls the refund tool.

## Add it to CI

[github-actions.yml](./github-actions.yml) runs the script that `habaki protect` saved with the rule:

```yaml
- run: npm ci
- run: bash review/ci.sh
```

`review/ci.sh` calls [run-evals](./run-evals), which runs the evals, and checks the traces. This is the setup from [Run Habaki in CI](../../docs/ci/README.md), which also covers other CI systems.

`npm ci` needs Habaki in your `package.json`. Run `npm install --save-dev habaki@1.0.0-rc.1` and commit the lockfile, which pins its checksum. A pull request can edit `review/` too, so ask for a review of changes there.

## What this check doesn't cover

- The amount is compared with the prices on the order. Refunding the wrong item from the right order passes.
- It trusts the recorded receipt. It can't tell whether the bank paid.
- You could catch this one bug by counting calls in the mock. Habaki does that for every case without a new assertion, and also checks for skipped refunds and wrong charges.
