---
title: Azure Pipelines
description: Fail an Azure DevOps pull request when your agent skips a required action.
order: 6
---

# Azure Pipelines

First follow [Run Habaki in CI](./README.md) until `bash review/ci.sh` passes, and fails when you break the agent.

> **How this was tested:** `review/ci.sh` was run on Linux with Node.js 22. The pipeline file itself hasn't been run on Azure yet, so check it on a test branch first.

```yaml title="azure-pipelines.yml"
trigger: none

pr:
  - main

pool:
  vmImage: ubuntu-latest

steps:
  - task: UseNode@1
    inputs:
      version: 22.x
  - script: npm ci
    displayName: Install
  - script: bash review/ci.sh
    displayName: habaki
```

The `pr:` section works for repositories on GitHub and Bitbucket. **Azure Repos ignores it.** There, delete the section and use the build validation policy below.

For a Python agent, add this step and replace `npm ci`:

```yaml
  - task: UsePythonVersion@0
    inputs:
      versionSpec: "3.13"
  - script: pip install -r requirements.txt
```

## Make it block merges

- **Azure Repos:** open the branch policies for your main branch, add a build validation policy and choose this pipeline. Set it to required.
- **GitHub or Bitbucket:** require the pipeline's status check in the branch settings there.

To try it without blocking, set the policy to optional, or add `continueOnError: true` to the last step.
