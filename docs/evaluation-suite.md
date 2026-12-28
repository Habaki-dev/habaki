---
title: The test suite behind Habaki's claims
nav: How it was tested
description: The 13 invented support tickets that Habaki is tested on, what it should say about each, and how to run them yourself.
order: 7
---

# The test suite behind Habaki's claims

> **This page is about the next version, which isn't on npm yet.** Do you have 1.0.0-rc.2? Read [this page for your version](https://github.com/habaki-dev/habaki/blob/v1.0.0-rc.2/docs/evaluation-suite.md).

Habaki's claims about what it catches come from a small set of invented support tickets. This page lists them and shows how to run them yourself. **All of this is synthetic data.** It shows that Habaki handles these cases, not how often your agent would hit them.

## The workflow

An agent looks up a ticket with `tickets_lookup`, then sends it to a team with `tickets_route`. Submitted tickets must be routed exactly once, using the ticket ID that the lookup returned. Drafts must be left alone.

Habaki learns the rule from three good runs and tests it on a fourth run and a draft. It then checks 13 other runs:

| Cases | What happened | What Habaki should say |
| --- | --- | --- |
| t6, t17 | A normal run, and one where the lookup finished at the same moment the routing started | Passes |
| t7 | A draft, with no tool calls | Left out of the count |
| t8, t15 | Stopped after the lookup, and never called a tool | Fails, `outcome_missing` |
| t9 | Routed the ticket from case t6 | Fails, `write_precondition_uncorrelated` |
| t10 | Routed twice, to different queues | Fails, `outcome_duplicate` |
| t11, t12 | The routing tool said no, and it returned an HTTP 403 error | Fails, `outcome_failed` |
| t16 | Routing started 1 ms before the lookup finished | Fails, `write_precondition_missing` |
| t18 | The lookup failed but returned an old ID | Fails, `write_precondition_errored` |
| t13, t14 | Routing timed out, and it replied with the text `"true"` | Can't tell, `outcome_timeout` and `outcome_ack_unknown` |

Habaki gives the expected answer for all 13, from Langfuse files and from OpenTelemetry files. That's eight failures caught out of eight, no false alarms on the three runs that were fine, and two marked "can't tell". The two file formats hold the same 13 cases, so this is 13 cases, not 26.

It doesn't test whether a ticket went to the right queue. In these runs the agent chooses the queue and the lookup doesn't return one, so Habaki has nothing to compare it with.

## Run it

The package includes the script that makes the files. In a project with Habaki installed:

```bash
pkg=node_modules/habaki
d=$(node "$pkg/examples/evaluation/ticket-routing.mjs")
habaki protect --check-lookup --file "$d/train.json" --holdout "$d/holdout.jsonl" --selector-tag route-required --out "$d/review" --approve
```

<!-- exit 1 -->
```bash
habaki check --contract "$d/review/contract.json" --file "$d/otlp.jsonl" --offline --no-config
```

<!-- output -->
```text
Outcomes: 12 eligible, 2 succeeded, 8 failed, 2 unverified
```

The same cases in Langfuse's format give the same counts:

<!-- exit 1 -->
```bash
habaki check --contract "$d/review/contract.json" --file "$d/langfuse.json" --offline --no-config
```

<!-- output -->
```text
Outcomes: 12 eligible, 2 succeeded, 8 failed, 2 unverified
```

A second pair of files holds four of the cases before and after a repair. Two of the three tickets that should be routed failed at first, and all three pass afterwards:

```bash
habaki check --contract "$d/review/contract.json" --file "$d/repaired.jsonl" --before "$d/before.jsonl" --offline --no-config
```

<!-- output -->
```text
  Verified completions: 1/3 → 3/3 (same evaluation inputs)
```

In the source repository, `test/evaluation-suite.test.ts` checks the status and reason of every case.
