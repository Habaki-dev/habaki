---
title: Getting traces in
nav: Overview
description: What Habaki needs from your agent's traces, which guide fits your setup, and how to check a file before you rely on it.
order: 1
---

# Getting traces in

> **This page is about the next version, which isn't on npm yet.** Do you have 1.0.0-rc.2? Read [this page for your version](https://github.com/habaki-dev/habaki/blob/v1.0.0-rc.2/docs/traces/README.md).

Habaki reads recordings of your agent's runs. Each recording has to show which tools were called, with what input, what came back, and when.

## Find your guide

| Your setup | Guide |
| --- | --- |
| A test or eval suite in JavaScript or TypeScript | [TypeScript recorder](./typescript-recorder.md) |
| An agent in JavaScript or TypeScript that gets its tools from an MCP server | [TypeScript recorder](./typescript-recorder.md#tools-from-an-mcp-server) |
| Your own code in Python, JavaScript or another language with OpenTelemetry | [OpenTelemetry](./opentelemetry.md) |
| PydanticAI | [PydanticAI](./pydantic-ai.md) |
| Langfuse | [Langfuse](./langfuse.md). One flag, no code to change |
| LangSmith | [LangSmith](./langsmith.md) |
| OpenInference | [OpenInference](./openinference.md) |
| Arize Phoenix | [Runs from Arize Phoenix](./openinference.md#runs-from-arize-phoenix) |
| LangGraph or LangChain | [LangGraph](./langgraph.md). Three packages, no code to change |
| Vercel AI SDK | [Vercel AI SDK](./vercel-ai-sdk.md) |
| Claude Code, Codex and other coding agents | [Coding agent sessions](./coding-agents.md). Reports only |

CrewAI, LlamaIndex, the OpenAI Agents SDK and others were also tried. [Supported frameworks](../support-matrix.md) has the versions, the results and what doesn't work.

If yours isn't there but it can send OpenTelemetry traces over HTTP, try the OpenTelemetry guide and then the check below. If it can't, record the tool calls yourself with the TypeScript recorder or a few lines of OpenTelemetry.

## What a good recording has

- **Four or more good runs** in one file, each with a different input. Habaki learns from three or more and tests the rule on the rest.
- **A lookup, then an action.** The action has to use a value that the lookup returned, such as a charge ID, and that value has to differ between runs.
- **Complete inputs and outputs** for every tool call. Many tracing tools shorten long values or leave them out by default.
- **Start and end times** for every tool call. Habaki uses them to check that the lookup had finished.
- **A clear reply from the action**, such as `{"ok": true}` or `{"status": "created"}`.
- **A case tag on each run**, such as `case:late-order` or `case:t1`. Give the same test case the same tag every time. The tag lets Habaki name the case that broke and compare runs before and after a change. Never put customer details in a tag. Habaki hides [a name that could be private](../reference/results.md#case-names).

Record with pretend tools and invented data. Trace files contain whatever your agent saw, so keep them out of Git: add their names, and `.habaki/`, to `.gitignore`.

## Check a file before you use it

`--diagnose` reads the file, saves nothing, and tells you whether Habaki can learn a rule from it. This small script makes a file to try it on:

```js title="make-runs.mjs"
import { createTraceRecorder } from "habaki";

const recorder = createTraceRecorder();
for (const [i, charge] of ["ch_a81", "ch_b47", "ch_c12", "ch_d95"].entries()) {
  const order = `100${i + 1}`;
  recorder.case(`t${i + 1}`, { input: { order } })
    .tool("orders_lookup", { order }, { charge_id: charge })
    .tool("refunds_create", { charge_id: charge }, { ok: true })
    .finish();
}
await recorder.writeFile("good.json", { overwrite: true });
```

```bash
node make-runs.mjs
habaki protect --check-lookup --diagnose --file good.json
```

It ends with a verdict:

| Verdict | What to do |
| --- | --- |
| `eligible` | Go on to `habaki protect --file good.json` |
| `needs_flags` | It fits once you do what the `Next` line says, such as naming the tag of the runs that must act |
| `unsupported` | It says which check failed and what to change in the export |

## Next

[Run Habaki in CI](../ci/README.md) once a rule is saved, or read [when the agent must not act](../tutorials/must-not-act.md) if some of your cases should do nothing.
