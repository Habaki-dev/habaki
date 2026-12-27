---
title: GitLab CI/CD
description: Fail a GitLab merge request when your agent skips a required action.
order: 3
---

# GitLab CI/CD

First follow [Run Habaki in CI](./README.md) until `bash review/ci.sh` passes, and fails when you break the agent.

> **How this was tested:** the first job below, with `gitlab-ci-local`, which runs GitLab jobs on your own machine, for a good agent and a broken one. It hasn't run on GitLab itself yet, and neither has the Python version.

Add this job to `.gitlab-ci.yml`:

```yaml title=".gitlab-ci.yml"
habaki:
  image: node:22
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
  script:
    - npm ci
    - bash review/ci.sh
```

The job uses the default `test` stage. If your file has its own `stages:` list without `test`, add a `stage:` line.

## A Python agent

The job needs both Python and Node.js 22. The `node:22` image has Python 3, so a virtual environment is enough:

```yaml
habaki:
  image: node:22
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
  before_script:
    - apt-get update && apt-get install -y python3-venv
    - python3 -m venv .venv
    - source .venv/bin/activate
    - pip install -r requirements.txt
  script:
    - bash review/ci.sh
```

If you need a particular Python version, build an image with both.

## Make it block merges

In the project's merge request settings, turn on **Pipelines must succeed**. To try the job without blocking, add `allow_failure: true` to it. GitLab then shows a warning instead of a failure.

## Secrets

If your evals call a real model, add its key as a masked CI/CD variable. A variable marked as protected is only given to protected branches and tags, so a merge request from an ordinary branch won't get it.
