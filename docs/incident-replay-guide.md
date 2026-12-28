---
title: Compare Habaki with your own tests
description: Replay one past incident with a script that shows whether your tests, Habaki, both or neither would have caught it.
site: false
---

# Compare Habaki with your own tests

This script takes recordings of one past incident and tells you whether your own tests, Habaki, both or neither would have caught it. It also reports the incidents that Habaki misses.

The script is [examples/pilot/incident-replay.mjs](../examples/pilot/incident-replay.mjs). It isn't in the npm package, so you need the source code or a copy that we sent you. [Try Habaki on a past incident](./evaluation-pilot.md) does the same by hand.

Everything runs on your machine with Node.js 22 or later, and nothing is sent anywhere. The script works in a temporary folder that only you can read, and deletes it at the end. Its summary leaves out prompts, trace IDs, file paths and the contents of your config, but it can name your tools and fields. Read it before you share it. [What Habaki keeps out of its reports](./redaction.md) lists what can remain.

## 1. Try the example

With the package file, `habaki-1.0.0-rc.2.tgz`, which `npm pack habaki@1.0.0-rc.2` downloads:

```bash
pilot=$(mktemp -d)
npm install --prefix "$pilot" --offline --ignore-scripts --no-audit --no-fund ./habaki-1.0.0-rc.2.tgz
node examples/pilot/incident-replay.mjs --demo --habaki-bin "$pilot/node_modules/.bin/habaki"
```

If you were sent a SHA-256 checksum, compare it with the file first: `sha256sum` on Linux, `shasum -a 256` on macOS.

From the source code:

```bash
npm ci
npm run build
node examples/pilot/incident-replay.mjs --demo
```

You should see two invented incidents:

- **Incident A:** the agent used an ID from another case. The sample tests pass and Habaki fails it.
- **Incident B:** the agent sent the ticket to the wrong queue. The sample tests fail it and Habaki passes it, because Habaki doesn't check the queue.

## 2. Make the recordings

Use pretend tools and invented data, and keep the files outside Git.

| File | What goes in it |
| --- | --- |
| `train.json` | At least three good runs with different IDs |
| `holdout.json` | At least one more good run. Add a run that shouldn't act, if you have that kind of case |
| `before.json` | The same cases as both files together, with the incident in one of them |
| `after.json` | Optional. The same cases again, after the fix |

Use the same `case:t1`, `case:t2` tags in every file. If `before.json` or `after.json` leaves out a case, the baseline comparison fails for that reason.

**Run your own tests first**, unchanged, on the version with the incident. Write down whether they pass. That's what makes the comparison fair.

## 3. Run it

```bash
node examples/pilot/incident-replay.mjs \
  --train ./private/train.json \
  --holdout ./private/holdout.json \
  --before ./private/before.json \
  --after ./private/after.json \
  --selector-tag route-required \
  --existing-tests pass \
  --out-summary ./private/replay.md
```

Set `--existing-tests` to `pass`, `fail` or `unknown`. Leave out `--selector-tag` if every run must act. If you installed the package, add `--habaki-bin` as in step 1. `--help` lists the other options.

## 4. Read the result

| Result | What it means |
| --- | --- |
| `habaki-exclusive` | Your tests passed and Habaki caught it |
| `both-caught` | Both caught it, so Habaki added nothing here |
| `missed-by-habaki` | Habaki passed it. Keep a test of your own for this |
| `unverified-catch` | Habaki saw a problem but couldn't be sure. Don't count it as a catch |
| `unknown-baseline` | Habaki caught it, but your tests weren't run. Run them and repeat |

Then check two things yourself. Did Habaki fail for the right reason? Did the good runs, and any run that shouldn't act, pass?

Costs in the summary are estimates from token counts and list prices, not your bill.

When you've finished, delete the recordings and the temporary install: `rm -r "$pilot"`.
