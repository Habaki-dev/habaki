---
title: CircleCI
description: Fail a CircleCI build when your agent skips a required action.
order: 4
---

# CircleCI

First follow [Run Habaki in CI](./README.md) until `bash review/ci.sh` passes, and fails when you break the agent.

> **How this was tested:** the file matches CircleCI's published format, and the script passed and failed correctly inside the `cimg/node:22.12` image. It hasn't run on CircleCI itself yet, and neither has the Python version.

```yaml title=".circleci/config.yml"
version: 2.1

jobs:
  habaki:
    docker:
      - image: cimg/node:22.12
    steps:
      - checkout
      - run: npm ci
      - run: bash review/ci.sh

workflows:
  checks:
    jobs:
      - habaki
```

If you already have a config file, copy the job and add `habaki` to your workflow's list of jobs.

## A Python agent

CircleCI's Python images have a variant with Node.js. Check that its Node.js is version 22 or later, because Habaki doesn't run on older ones:

```yaml
    docker:
      - image: cimg/python:3.13-node
    steps:
      - checkout
      - run: node --version
      - run: pip install -r requirements.txt
      - run: bash review/ci.sh
```

## Make it block merges

CircleCI reports the job to GitHub or your other code host as a status check. Require that check there. On GitHub it's in the branch protection rule for your main branch.

## Secrets

If your evals call a real model, add its key as a project environment variable or in a context. CircleCI doesn't pass secrets to builds of forked pull requests unless you turn that on. Leave it off.
