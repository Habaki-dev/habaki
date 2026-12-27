---
title: Jenkins
description: Fail a Jenkins pipeline when your agent skips a required action.
order: 5
---

# Jenkins

First follow [Run Habaki in CI](./README.md) until `bash review/ci.sh` passes, and fails when you break the agent.

> **How this was tested:** with Jenkinsfile Runner and `agent any`, for a good agent and a broken one. The Docker version below hasn't been run.

This `Jenkinsfile` runs in a Node.js container, which needs the Docker Pipeline plugin:

```groovy title="Jenkinsfile"
pipeline {
  agent {
    docker { image 'node:22' }
  }
  environment {
    HOME = "${env.WORKSPACE}/.home"
  }
  stages {
    stage('habaki') {
      steps {
        sh 'npm ci'
        sh 'bash review/ci.sh'
      }
    }
  }
}
```

Jenkins runs the container as its own user, who often has no home folder there. Setting `HOME` gives npm a place for its cache. Add `.home/` to `.gitignore`.

If your agents already have Bash and Node.js 22 or later, use `agent any` and leave out the `environment` block.

For a Python agent, use an image that has both Python and Node.js 22 or later, and replace `npm ci` with your own setup.

## Make it block merges

A failed `sh` step fails the build. Use a multibranch pipeline so that Jenkins builds each pull request, then require its status check in your code host.

To try it without blocking, wrap the step:

```groovy
catchError(buildResult: 'SUCCESS', stageResult: 'UNSTABLE') {
  sh 'bash review/ci.sh'
}
```

The stage shows as unstable, and the build still passes.
