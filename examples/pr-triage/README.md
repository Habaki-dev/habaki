# Pull request triage: the review that was never requested

> **This page is about the next version, which isn't on npm yet.** Do you have 1.0.0-rc.2? Read [this page for your version](https://github.com/habaki-dev/habaki/blob/v1.0.0-rc.2/examples/pr-triage/README.md).

An agent reads a pull request and asks the team that owns the code to review it. A one-word setting makes it skip the request on some pull requests, while its summary still says it asked. All seven tests still pass.

It is a [PydanticAI](https://ai.pydantic.dev/) agent tested with pytest. The pull requests are synthetic, GitHub is mocked and the model is a script. Nothing uses the network after the install.

## Run it

From the root of a clone, after `npm ci` and `npm run build`. Needs Python 3.11 or later:

```bash
python3 -m venv .venv && source .venv/bin/activate
python -m pip install -r examples/pr-triage/requirements.txt
bash examples/pr-triage/demo.sh
```

## What happens

**1. The change.** The agent returns a typed result, so someone tells it to stop as soon as it has one. This is in [triage_agent.py](./triage_agent.py):

```python
"candidate": {"end_strategy": "early"},
```

Models can make several tool calls in one turn. On single-file pull requests this one asks for the review and hands in its result together. With `early`, PydanticAI takes the result and drops the review request. `early` was the default in PydanticAI v1.

**2. The tests pass.** They check the agent's result, which names the right team:

```text
7 passed
```

**3. Habaki fails the same runs.** The model asked for the review, but the trace shows that PydanticAI never ran the call:

<!-- output: check candidate -->
```text
✗ FAIL  2 of 7 runs had issues: 2 failed.
Outcomes: 5 eligible, 3 succeeded, 2 failed, 0 unverified | Should not act: 2/2 untouched
Checked: candidate.jsonl

  ✗ case:t2  Stopped before request_review
      get_pull_request ✓ → request_review never called
      Fix: Check for an early return or missing tool dispatch after get_pull_request, and wait for the acknowledgement before reporting success.

  ✗ case:t6  Stopped before request_review
      get_pull_request ✓ → request_review never called
      Fix: Check for an early return or missing tool dispatch after get_pull_request, and wait for the acknowledgement before reporting success.

  ✓ 3 passed (case:t1, case:t4, case:t7) · 2 should not act (case:t3, case:t5, 0 calls)
```

**4. The fix** runs the other tool calls before stopping:

```python
"fixed": {"end_strategy": "graceful"},
```

<!-- output: check fixed -->
```text
✓ FIXED  case:t2, case:t6 now pass. Nothing else broke.
  Verified completions: 3/5 → 5/5 (same evaluation inputs)
✓ PASS  All 7 runs passed (5 completed, 2 should not act and stayed untouched).
Outcomes: 5 eligible, 5 succeeded, 0 failed, 0 unverified | Should not act: 2/2 untouched
Checked: fixed.jsonl

  ✓ 5 passed (case:t1, case:t2, case:t4, case:t6, case:t7) · 2 should not act (case:t3, case:t5, 0 calls)
```

## Files

| File | What it is |
| --- | --- |
| `triage_agent.py` | The agent, in released, candidate and fixed versions |
| `fake_github.py` | Mocked GitHub |
| `scripted_model.py` | Stands in for the LLM. It decides only from the messages and tools it is given |
| `test_triage.py` | The tests, one per pull request, with the case labels Habaki reads |
| `conftest.py` | OpenTelemetry setup. No Habaki import |
| `run-evals` | One command that runs the evals and writes their traces, for CI |
| `review/` | The approved rule, the baseline and the script for CI |

`habaki capture` starts a local receiver, runs pytest, and saves the traces that PydanticAI already sends through OpenTelemetry.

## How the rule was made

Habaki learned it from seven runs of the released version. To make it again, from this folder:

```bash
habaki capture --out .habaki/good.jsonl --require-traces -- python -m pytest -q --agent released
habaki protect --check-lookup --file .habaki/good.jsonl --out .habaki/review --approve \
  --selector-tag review-required --forbid-tag no-review
```

In a clone without Habaki installed, use `node ../../dist/cli.js` in place of `habaki`. Leave out `--approve` to read the rule before you save it.

The rule says: a case tagged `review-required` asks for exactly one review, on the pull request it read. A case tagged `no-review`, such as a draft, never asks.

## Add it to CI

[github-actions.yml](./github-actions.yml) sets up Node and Python, then runs the script that `habaki protect` saved with the rule:

```yaml
- run: npm ci
- run: python -m pip install -r requirements.txt
- run: bash review/ci.sh
```

`review/ci.sh` calls [run-evals](./run-evals), which runs pytest under `habaki capture`, and checks the traces. This is the setup from [Run Habaki in CI](../../docs/ci/README.md), which also covers other CI systems.

Habaki is a Node tool, so the repo needs a small `package.json`. Run `npm install --save-dev habaki@1.0.0-rc.2` and commit the lockfile, which pins its checksum. A pull request can edit `review/` too, so ask for a review of changes there.

## What this check doesn't cover

- The team. Asking payments to review an auth change passes, so keep the test that checks it.
- Whether anyone reviewed it. Habaki sees that GitHub accepted the request, nothing after that.
