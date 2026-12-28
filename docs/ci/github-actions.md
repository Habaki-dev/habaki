---
title: GitHub Actions
description: Fail a pull request on GitHub when your agent skips a required action, or post the result as a comment.
order: 2
---

# GitHub Actions

First follow [Run Habaki in CI](./README.md) until `bash review/ci.sh` passes, and fails when you break the agent.

> **How this was tested:** with `act`, which runs GitHub workflows on your own machine, for a good agent and a broken one. Node.js 22 was already installed, so the `setup-node` step did nothing. It hasn't run on GitHub itself yet.

## The workflow

```yaml title=".github/workflows/habaki.yml"
name: habaki

on: pull_request

permissions:
  contents: read

jobs:
  habaki:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    # Uncomment to try it without blocking merges.
    # continue-on-error: true
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version: 22
      - run: npm ci
      - run: bash review/ci.sh
```

The same file is in the package, so you can copy it instead:

```bash
mkdir -p .github/workflows
cp "$(npm root)/habaki/examples/github-actions.yml" .github/workflows/habaki.yml
```

The report shows on the job's page, under the job summary. A run can pass and still have [a change by a new tool](../protect-design.md#when-a-run-uses-a-new-tool) that somebody should look at. GitHub then shows a warning on that page, but the pull request only shows the green check. To see it there, use the [workflow that writes a comment](#longer-workflows-if-you-need-them). The long codes are the exact versions of GitHub's own actions, so that nobody can change them under you.

For a Python agent, replace `npm ci` with your own setup. Node.js is still needed, because Habaki runs on it:

```yaml
      - uses: actions/setup-python@6d4fd22b20465ccc0f7354476588e8df7c9ca0e0 # v7.1.0
        with:
          python-version: "3.13"
      - run: pip install -r requirements.txt
```

> **A pull request can change the rule it is checked against**, because this workflow uses the pull request's own files. [Who can change the rule](./README.md#who-can-change-the-rule) says which files need a person's review. If that isn't enough, use one of the [longer workflows](#longer-workflows-if-you-need-them).

## Make it block merges

In the repository's settings, add a branch protection rule or ruleset for your main branch, turn on required status checks and choose `habaki`. GitHub lists a check there only after it has run once.

Until then a failure shows on the pull request but doesn't stop a merge. If you have already required the check and want to go back to trying it out, uncomment `continue-on-error: true` in the workflow.

## Longer workflows, if you need them

Start with the short one. The package has two longer ones that use the same `review/` folder and `run-evals`, so you can switch later without redoing anything:

- **`github-actions-pr-comment.yml`: when you want the result as a comment on the pull request.** It updates the same comment on each push. It needs permission to write comments, which pull requests from forks don't get, so for those the result is only in the job summary.
- **`github-actions-pilot.yml`: when an edit to the rule in a pull request must have no effect on its own check**, and you don't want comments.

Both read the rule and the package file from the base branch, and check the file against a checksum that you commit. A changed rule counts only once it's merged. A pull request can still change the workflow file and `run-evals`, so keep a person's review for those.

Both start in a mode that doesn't block merges. If you saved the rule with a settings file, use the comment workflow and set `HABAKI_CONFIG_PATH` in it, because the other one can't read that file. If you added `review/habaki.config.json` later, both can use it, but the comment workflow needs `HABAKI_CONFIG_PATH: review/habaki.config.json`. To switch, copy one in place of the short workflow and follow the notes at the top of the file:

```bash
cp "$(npm root)/habaki/examples/github-actions-pr-comment.yml" .github/workflows/habaki.yml
```

## Secrets

If your evals call a real model, add its key as a repository secret and pass it to the last step:

```yaml
      - run: bash review/ci.sh
        env:
          MODEL_API_KEY: ${{ secrets.MODEL_API_KEY }}
```

GitHub doesn't give secrets to pull requests from forks, so those runs will fail. Don't switch to `pull_request_target` to get around it. That would run a stranger's code with your secrets.
