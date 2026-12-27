---
title: Which workflows fit
description: Ten invented agent workflows, and whether Habaki can learn a rule for each one as it is, with an option, or not at all.
order: 8
---

# Which workflows fit

**This is a synthetic test. It is not customer evidence.** We wrote every trace by hand to resemble common agent workflows. No real team, export or session is involved. The results show which kinds of workflow `habaki protect` accepts today. They don't predict how many real ones will fit.

## Result

As exported, **5 of 10** workflows were approved. **2 more** were approved with options. **3** are unsupported.

Measured on 24 December 2026 with Habaki 1.0.0-rc.1. Each export has three training runs and one holdout, except #2, which adds a draft to both files. The test ran `protect --diagnose` and then `protect --approve` on the same files. The two agreed every time.

| # | Workflow | Format | `--diagnose` | Reason | `--approve` |
| --- | --- | --- | --- | --- | --- |
| 1 | GitHub PR triage to Slack post | Langfuse | eligible | | saved |
| 2 | Ticket routing with excluded drafts | Langfuse | needs_flags | `skipped_action` | rejected |
| | with `--selector-tag route-required --forbid-tag draft` | | eligible | | saved |
| 3 | Stripe refund, charge ID already in root input | Langfuse | eligible | | saved |
| 4 | Jira ticket creator returning `{id, key, status}` | Langfuse | eligible | | saved |
| 5 | Zendesk reply returning text with a URL | LangSmith | needs_flags | `ack_text` | rejected |
| | with `--success-path $.output --success-text 'Comment added: #'` | | eligible | | saved |
| 6 | Slack notifier, optional read in 2 of 3 runs | Langfuse | eligible | | saved |
| 7 | Batch processor writing twice per run | Langfuse | unsupported | `repeated_write` | rejected |
| 8 | LangGraph-style spans, boolean inside MCP text | OTLP | eligible | | saved |
| 9 | Read-only research agent | Langfuse | unsupported | `only_lookups` | rejected |
| 10 | Text-only Q&A agent | Langfuse | unsupported | `no_tool_calls` | rejected |

Each diagnosis took between 258 and 424 ms, including Node.js startup, on a Linux cloud machine with four Intel Xeon 2.1 GHz cores and Node.js 22.24.0.

Reproduce with a source checkout. The harness and this report are not in the npm package.

```bash
npm ci && npm run build
node examples/evaluation/fit-harness.mjs    # add --json for the result of each check
```

## Why five workflows needed options or were rejected

These are the exact messages from `--approve`. `--diagnose` shows which check failed, the same reason in short, and one next step.

- **#2** "2 of 6 runs never called the tool that the other 4 acted with, and nothing failed in them. If they were right not to act, pass the tags that say so, and habaki checks both kinds of run. If one of them should have acted, that is a bug to fix first. docs/tutorials/must-not-act.md shows how." `--diagnose` names the two flags only after the full review passes with them. In a terminal, `habaki protect` names the runs and offers the tags. <!-- rename:short -->
- **#5** "The reply says in words that the action worked, with no true or false field and no status. Rerun with --success-text to require the wording that every good run shares. Any other reply then fails." In a terminal, `habaki protect` shows the wording, `Comment added: #`, and saves the rule once you confirm it. A reply that says anything else then fails.
- **#7** "The action runs more than once in some of these good runs. A habaki rule covers one action per run. If the second call was a mistake, take that run out. If two parts of your tracing setup record the same call, turn one of them off. If one run rightly does several, protect another tool that runs once with --require-outcome." <!-- rename:short -->
- **#9** "Every tool in these runs reads as a lookup, so there may be no action to protect. If one of them changes something, name it with --require-outcome <tool>."
- **#10** "These runs have no tool calls, only 3 calls to a model. habaki checks what an agent does with its tools. If your agent uses tools, export their calls too, with inputs and replies. docs/support-matrix.md lists the frameworks and formats that were tested." <!-- rename:short -->

#9 and #10 have no action to protect, so rejecting them is correct. Of the eight workflows that change something (#1 to #8), five work as they are, two need options, and one, #7, doesn't fit, because a rule covers one action per run.

## What small changes do

These variants are not counted above.

| Change | Result | What it means |
| --- | --- | --- |
| 3b. The refund also returns a boolean | **eligible** | An ID that is in both the run's input and the lookup works with either kind of reply |
| 6b. One run skips two optional reads, not one | **eligible** | Extra lookups can vary from run to run |
| 8b. The lookup returns a list | **eligible** | Habaki can check that the ID is one of those in the list |
| 9b. The read-only search returns a boolean | **unsupported** | A lookup is not the action, whatever it replies |

**Habaki goes by the tool names here.** A read-only tool with an unclear name, such as `build_report`, can still be taken for the action if no other tool could be it. The preview then says that the name doesn't show it. An `eligible` verdict needs a person to confirm that the target is a write and that its acknowledgement means success. The CLI says so each time.

The Slack and routing tools are modeled as in-house wrappers that accept a record ID. Slack's own posting API has no such argument, so a team that calls it directly may still need a correlated field or explicit assertions.
