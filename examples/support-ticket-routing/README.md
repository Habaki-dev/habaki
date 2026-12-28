# Support ticket routing: the wrong ticket moves

> **This page is about the next version, which isn't on npm yet.** Do you have 1.0.0-rc.2? Read [this page for your version](https://github.com/habaki-dev/habaki/blob/v1.0.0-rc.2/examples/support-ticket-routing/README.md).

An agent reads a support message, looks up the ticket and routes it to a queue. A change that logs in once instead of every time makes it route some messages to another customer's ticket. All seven evals still pass.

The tickets are synthetic, the help desk is mocked and the model is a script. Nothing uses the network.

## Run it

From the root of a clone, after `npm ci` and `npm run build`:

```bash
bash examples/support-ticket-routing/demo.sh
```

## What happens

**1. The change.** Logging in for every ticket is slow, so someone reuses one session. This is in [session.mjs](./session.mjs):

```js
sharedSession ??= desk.login().then((token) => ({ token, ticketId: null }));
```

The session also remembers which ticket the agent is working on. Two tickets are handled at a time, so the second lookup overwrites the first ticket's ID before the first one is routed.

**2. The evals pass.** They check which queue the agent chose, and every queue is right:

<!-- output: evals candidate -->
```text
pass  t1  Routed to billing.
pass  t2  Routed to access.
pass  t3  Routed to shipping.
pass  t4  Routed to billing.
pass  t5  This is spam, so I left it alone.
pass  t6  Routed to access.
pass  t7  Routed to shipping.

7 of 7 evals passed for the candidate agent.
```

**3. Habaki fails the same runs.** It compares the ID that the lookup returned with the ID that was routed:

<!-- output: check candidate -->
```text
✗ FAIL  3 of 7 runs had issues: 3 failed.
Outcomes: 6 eligible, 3 succeeded, 3 failed, 0 unverified | Should not act: 1/1 untouched
Checked: candidate.json

  ✗ case:t1  tickets_route got the wrong "ticket_id"
      tickets_lookup  returned  ID A
      tickets_route  received  ID B  ← matches case:t2's lookup
      Nothing errored, so this looked like a success.
      Fix: Pass $.ticket.id from this run's tickets_lookup into tickets_route.ticket_id. Check for state shared between runs.

  ✗ case:t3  tickets_route got the wrong "ticket_id"
      tickets_lookup  returned  ID A
      tickets_route  received  ID B  ← matches case:t4's lookup
      Nothing errored, so this looked like a success.
      Fix: Pass $.ticket.id from this run's tickets_lookup into tickets_route.ticket_id. Check for state shared between runs.

  ✗ case:t6  tickets_route got the wrong "ticket_id"
      tickets_lookup  returned  ID A
      tickets_route  received  ID B  ← matches case:t7's lookup
      Nothing errored, so this looked like a success.
      Fix: Pass $.ticket.id from this run's tickets_lookup into tickets_route.ticket_id. Check for state shared between runs.

  ✓ 3 passed (case:t2, case:t4, case:t7) · 1 should not act (case:t5, 0 calls)
```

**4. The fix** shares the login and gives each ticket its own state:

```js
sharedToken ??= desk.login();
return { token: await sharedToken, ticketId: null };
```

<!-- output: check fixed -->
```text
✓ FIXED  case:t1, case:t3, case:t6 now pass. Nothing else broke.
  Verified completions: 3/6 → 6/6 (same evaluation inputs)
✓ PASS  All 7 runs passed (6 completed, 1 should not act and stayed untouched).
Outcomes: 6 eligible, 6 succeeded, 0 failed, 0 unverified | Should not act: 1/1 untouched
Checked: fixed.json

  ✓ 6 passed (case:t1, case:t2, case:t3, case:t4, case:t6, case:t7) · 1 should not act (case:t5, 0 calls)
```

## Files

| File | What it is |
| --- | --- |
| `agent.mjs` | The agent loop. The ticket ID comes from the session, not the model |
| `session.mjs` | The change: released, candidate and fixed versions |
| `mock-desk.mjs` | Mocked help desk |
| `scripted-model.mjs` | Stands in for the LLM. It decides only from the messages it is sent |
| `evals.mjs` | The evals, with a recorder around the tools. The only file that imports Habaki |
| `run-evals` | One command that runs the evals and writes their traces, for CI |
| `review/` | The approved rule, the baseline and the script for CI |

## How the rule was made

Habaki learned it from seven runs of the released version. To make it again, from this folder:

```bash
node evals.mjs --agent released --out .habaki/good.json
habaki protect --check-lookup --file .habaki/good.json --out .habaki/review --approve \
  --selector-tag route-required --forbid-tag no-route
```

In a clone without Habaki installed, use `node ../../dist/cli.js` in place of `habaki`. Leave out `--approve` to read the rule before you save it.

The rule says: a case tagged `route-required` routes exactly one ticket, the one its own lookup returned. A case tagged `no-route`, such as spam, never routes anything.

## Add it to CI

[github-actions.yml](./github-actions.yml) runs the script that `habaki protect` saved with the rule:

```yaml
- run: npm ci
- run: bash review/ci.sh
```

`review/ci.sh` calls [run-evals](./run-evals), which runs the evals, and checks the traces. This is the setup from [Run Habaki in CI](../../docs/ci/README.md), which also covers other CI systems.

`npm ci` needs Habaki in your `package.json`. Run `npm install --save-dev habaki@1.0.0-rc.2` and commit the lockfile, which pins its checksum. A pull request can edit `review/` too, so ask for a review of changes there.

## What this check doesn't cover

- The queue. Sending a billing ticket to shipping passes, so keep the eval that checks it.
- Which ticket was looked up. If the agent looks up the wrong reference and routes that same ticket, the IDs match and it passes.
- Bugs that only appear under real load. This one shows up because the evals run two tickets at a time, as production does.
