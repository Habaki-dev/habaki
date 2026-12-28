---
title: Try Habaki on a past incident
nav: Try it on an incident
description: A worksheet for finding out whether Habaki would have caught something that already went wrong with your agent.
order: 6
---

# Try Habaki on a past incident

> **This page is about the next version, which isn't on npm yet.** Do you have 1.0.0-rc.2? Read [this page for your version](https://github.com/habaki-dev/habaki/blob/v1.0.0-rc.2/docs/evaluation-pilot.md).

This worksheet helps you find out whether Habaki would have caught something that already went wrong, and whether it raises false alarms. Everything runs on your machine. Allow about an hour once you can reproduce the incident.

Use pretend tools and invented data. Keep trace files out of Git.

## 1. Install it and see a failure

You need Bash, Node.js 22 or later and npm. Install Habaki as in the [quickstart](./quickstart.md#1-install). If you were sent the package file with a SHA-256 checksum, compare the two before you install it:

<!-- not run: needs the file you were sent -->
```bash
sha256sum habaki-1.0.0-rc.2.tgz        # Linux
shasum -a 256 habaki-1.0.0-rc.2.tgz    # macOS
```

Then run the example, which misses one action and repairs it:

```bash
habaki protect --demo
```

<!-- output -->
```text
  ✗ FAIL · 3/4 completed · outcome_missing
...
  ✓ PASS · 4/4 completed · Verified completions 3 → 4
```

## 2. Pick the workflow and the incident

Choose a workflow that looks something up and then changes something, such as finding a pull request's issue and posting about it. A good incident is one where the action was skipped, repeated, done with an ID that the agent never looked up, or started too early. An agent that looked up the wrong record and acted on that one is caught only in a test case with exactly the same input as a saved good run. Habaki can't catch a badly written answer, or a wrong amount or queue that the agent chose itself.

Write down what should happen before you run anything:

| Case | What should happen | Did your own tests notice? | What did Habaki say? |
| --- | --- | --- | --- |
| The incident | Fails | | |
| A normal run | Passes | | |
| A run that should do nothing, such as a draft | Passes, with no action | | |
| A run where the action times out | Can't tell | | |

## 3. Record good runs and save the rule

Record at least four good runs with different IDs. Leave the incident out. [Getting traces in](./traces/README.md) has a guide for each kind of setup. Tag runs that must act, for example `needs-post`, and include runs that shouldn't.

<!-- not run: needs your own recording -->
```bash
habaki protect --check-lookup --file good.jsonl --selector-tag needs-post --forbid-tag draft --out review
```

Read the rule before you approve it. Is that the action you care about? Does the ID come from the right lookup? Does the reply really mean that it worked?

## 4. Replay the incident

1. Reproduce the incident with one of the same cases, and record all the cases again.
2. Run your own tests on that version, unchanged. Write down whether they fail.
3. Check the recording with Habaki:

   <!-- not run: needs your own recording -->
   ```bash
   habaki check --contract review/contract.json --baseline review/baseline.json --file incident.jsonl --offline --no-config --allow-performance-drift
   ```

4. Fix the agent, record again, and add `--before incident.jsonl` to see that the repair worked.

Count it as a catch only if Habaki failed for the right reason. One false alarm matters as much as one catch.

## 5. Keep it running

If it was useful, [add it to CI](./ci/README.md). Let it report without blocking for two real changes, then decide whether to make it required.

## What to write down

| Question | Answer |
| --- | --- |
| Which language and trace format? | |
| How long until the first useful result? How long did recording take? | |
| Incidents caught by both, only your tests, only Habaki, or neither | |
| False alarms, out of how many good runs? | |
| Runs that Habaki couldn't judge, and why | |
| Will you keep it in CI? Why? | |

You don't have to share any of this. If you do, share counts and reasons, and leave out names, IDs, file paths and message text. Delete the recordings when you've finished.
