---
title: Run Habaki in CI
nav: Overview
description: One script, saved with your rule, that runs your evals, checks them and fails the build. Works in any CI system.
order: 1
---

# Run Habaki in CI

> **This page is about the next version, which isn't on npm yet.** Do you have 1.0.0-rc.2? Read [this page for your version](https://github.com/habaki-dev/habaki/blob/v1.0.0-rc.2/docs/ci/README.md).

When you save a rule, `habaki protect` also writes the script that CI runs, `review/ci.sh`. It runs your evals, checks the recorded runs against the rule, and exits 1 if the agent broke it. You add one small script that starts your evals. Your CI system then has one command to run:

<!-- not run: the files are made below -->
```bash
bash review/ci.sh
```

Try it on your own machine first. You need Bash, Node.js 22 or later, and a saved rule from the [quickstart](../quickstart.md) or a [tutorial](../tutorials/README.md).

## What you commit

```text
review/contract.json                the rule you approved
review/baseline.json                which cases you have, and what they cost
review/ci.sh                        the script for CI. You don't need to edit it
run-evals                           your script that starts your evals
vendor/habaki-….tgz    the habaki package file
```

Don't commit trace files. They can contain customer data, and CI makes new ones each time.

Read the two JSON files in `review/` before you commit them. Habaki removes recorded values, but it keeps tool names, and any field name that is the same in every run, even if that is a customer's name. [What Habaki keeps out of its reports](../redaction.md) explains what to look for.

In a Node.js project, run `npm install --save-dev habaki@1.0.0-rc.2` and commit `package-lock.json`. You don't need `vendor/` then. In any other project, or if your CI can't reach npm, keep the package file in your repository. The one library Habaki uses is inside the file, so it installs without the network. `review/ci.sh` uses the `habaki` command if the machine has one, then the one in your project's `node_modules`. If there is neither, as in a Python project, it installs the file from `vendor/` into a temporary folder.

<!-- not run: vendor/ is filled in below -->
```bash
mkdir -p vendor
npm pack habaki@1.0.0-rc.2 --pack-destination vendor
```

If you no longer have the file, make it again from the copy that is installed in your project: `npm pack ./node_modules/habaki --ignore-scripts --pack-destination vendor`.

If you were given a SHA-256 checksum with the file, compare it before you commit: `sha256sum vendor/*.tgz` on Linux, `shasum -a 256 vendor/*.tgz` on macOS.

## Set it up

To try this without a project of your own, start in the folder from the README or the quickstart, where Habaki is installed, and make a small one inside it. `npm pack` makes the package file from that installed copy. If you opened a new terminal, run the `export` line from the quickstart again first. With your own project, skip to [`run-evals`](#start-your-evals).

```bash
mkdir -p ci-demo && cd ci-demo
npm init -y
mkdir -p vendor
npm pack ../node_modules/habaki --ignore-scripts --pack-destination vendor
npm install --save-dev ./vendor/habaki-*.tgz
```

```js title="evals.mjs"
import { createTraceRecorder } from "habaki";

const charges = { 1001: "ch_a81", 1002: "ch_b47", 1003: "ch_c12", 1004: "ch_d95" };
const recorder = createTraceRecorder();
for (const [i, order] of Object.keys(charges).entries()) {
  const run = recorder.case(`t${i + 1}`, { input: { order } });
  run.tool("orders_lookup", { order }, { charge_id: charges[order] });
  if (order !== process.env.SKIP) run.tool("refunds_create", { charge_id: charges[order] }, { ok: true });
  run.finish();
}
await recorder.writeFile(process.argv[2], { overwrite: true });
```

This makes four good runs and saves a rule from them. In your own project, leave out `--approve` and read the rule first.

```bash
npm pkg set scripts.evals="node evals.mjs"
node evals.mjs good.json
habaki protect --check-lookup --file good.json --out review --approve
```

### Start your evals

`review/ci.sh` calls a script named `run-evals` at the top of your repository, as `./run-evals --mock --out FILE`. It has to run your evals with pretend tools and write their traces to that file, which is `$3`:

```bash title="run-evals"
#!/usr/bin/env bash
set -euo pipefail

# Keep the line that fits and delete the other.
npm run evals -- "$3"                                        # writes the file with the recorder
# habaki capture --out "$3" --require-traces -- pytest evals  # sends OpenTelemetry traces
```

If your evals import the recorder, your project needs Habaki too. Add it as a development dependency with `npm install --save-dev ./vendor/habaki-*.tgz`, and commit the changed `package.json` and lock file.

### Run it

The script should pass:

```bash
chmod +x run-evals
bash review/ci.sh
```

<!-- output -->
```text
# Workflow check · Pass
...
**4/4 completed** · 0 failed · 0 unverified
```

Now make sure it can fail. `SKIP` makes this example leave out one refund. In your own project, comment out the action in the agent.

<!-- exit 1 -->
```bash
SKIP=1003 bash review/ci.sh
```

<!-- output -->
```text
# Workflow check · Fail
...
- **case:t3** [FAIL] Stopped before refunds_create (`outcome_missing`): `orders_lookup` ✓ → `refunds_create` never called
```

The report is in Markdown, so that GitHub can show it on the job's page. After the check it compares the runs with `baseline.json`, and also fails if a case has disappeared or each completed action costs at least 20% more. Slower tools don't fail it. The traces go in a temporary folder that is deleted at the end, so they never become a build artifact.

Commit `package.json`, `package-lock.json`, `evals.mjs`, `run-evals`, `review/` and `vendor/`, and ignore `node_modules/`, `.habaki/` and the trace files. The CI job starts with `npm ci`, which needs the lock file.

Do this again after your first push, so you know a failure blocks the merge.

### If it says "Evaluation or report unavailable"

Your evals stopped before Habaki could check anything. The script keeps their output out of the CI log, because it can contain trace data, and saves it to `.habaki/ci-error.log`. Run `bash review/ci.sh` on your own machine and read that file. If it works there and fails only in CI, the usual cause is a missing install step.

### If you use a settings file

A settings file can make the check less strict, so the script doesn't read the `habaki.config.json` at the top of your repository by itself.

- **You added settings later,** for example to mark a tool as read-only. Save them as `review/habaki.config.json`. The script uses that file if it is there, and whoever reviews changes to the rule sees it too.
- **You passed `--config` to `habaki protect`.** Commit that file, and set `HABAKI_POLICY` to its path for the step that runs the script: `HABAKI_POLICY=habaki.config.json bash review/ci.sh`. Without it the script stops. Add the file to the [list below](#who-can-change-the-rule).

[Settings for ci.sh](../reference/config.md#settings-for-cish) lists this and the others, such as a spending limit.

## Set up your CI system

- [GitHub Actions](./github-actions.md)
- [GitLab CI/CD](./gitlab.md)
- [CircleCI](./circleci.md)
- [Jenkins](./jenkins.md)
- [Azure Pipelines](./azure-pipelines.md)

For any other system, run `bash review/ci.sh` in a job with Bash and Node.js 22 or later, plus whatever your evals need.

## Who can change the rule

**With this setup, a pull request can change the rule it is checked against.** The job uses the pull request's own copy of everything: the rule, `ci.sh`, `run-evals`, the Habaki package and the CI configuration. Someone who edits those can make a broken agent pass, by mistake or on purpose. That applies to every CI system here.

So a person has to look at changes to these files. On GitHub you can require that with a `CODEOWNERS` file:

```text title="CODEOWNERS"
/review/            @your-org/agent-owners
/run-evals          @your-org/agent-owners
/vendor/            @your-org/agent-owners
/.github/           @your-org/agent-owners
/package.json       @your-org/agent-owners
/package-lock.json  @your-org/agent-owners
```

The last two are there because `npm ci` installs the Habaki that they name. Leave them out if your project isn't a Node.js one. If they change too often for that, look for changes to the `habaki` lines in review.

Code owners block nothing by themselves. You also have to require their approval in the branch protection settings. GitHub has code owners for public repositories on every plan, and for private ones on paid plans. GitLab has them on Premium and Ultimate: use the same file, with `/.gitlab-ci.yml` in place of `/.github/`. Without code owners, agree that a person reviews these files.

GitHub also has [a stricter workflow](./github-actions.md#longer-workflows-if-you-need-them) that takes the rule and Habaki from the base branch.

The job runs code from the pull request. Give it no production credentials and no live tools. A model key is enough if your evals call a real model.

## Start without blocking

If you're not sure your evals are stable, let the job fail without blocking merges for a week. Look at each failure and decide whether it was right. Then make it required. Each page shows the setting.

## What the exit codes mean

| Code | Meaning |
| --- | --- |
| 0 | Every run followed the rule |
| 1 | A run broke the rule, a run couldn't be judged, a case is missing, or Habaki couldn't read its files. The output says which |
| Other | Your evals failed before the check, and this is their exit code |
