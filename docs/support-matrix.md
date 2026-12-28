---
title: Supported frameworks
description: Which agent frameworks and trace formats were run with Habaki, on which versions, and what happened.
order: 2
---

# Supported frameworks and trace formats

> **This page is about the next version, which isn't on npm yet.** Do you have 1.0.0-rc.2? Read [this page for your version](https://github.com/habaki-dev/habaki/blob/v1.0.0-rc.2/docs/support-matrix.md).

This page lists what was run, not what should work in theory. If your setup isn't here, it may still work, but nobody has tried it.

## How each setup was tested

Tested on 22 December 2026, and the Phoenix rows on 27 December 2026, with Node.js 22.24.0 and Python 3.13.

Each row is a small refund agent built with the real framework at the version shown. It looks up an order, then refunds the charge ID that came back. The model is a script and the orders are made up, so no model provider or account was involved. **The traces are synthetic data.**

Each agent ran three times over five orders, through `habaki capture` unless the row says otherwise:

1. **Good runs.** Every order is refunded once, correctly. Habaki learns a rule from these, and all five must pass it.
2. **Broken runs.** Three of the five go wrong: one order is refunded twice, one isn't refunded, and one gets another order's charge ID.
3. **A failing tool.** The refund tool raises an error for one order.

**Works** means that Habaki read every tool call, learned the rule, passed the good runs, and failed exactly the runs that were wrong in the other two sets. The recordings are in `test/fixtures/frameworks` in the source code, with the scripts that made them. `test/framework-traces.test.ts` repeats the checks offline.

## Frameworks

| Framework | Traces recorded by | Result | Recordings |
| --- | --- | --- | --- |
| Vercel AI SDK 5 (ai 5.0.303) | Its own telemetry | Works, with `generateText` and `streamText` | `ai-sdk-5`, `ai-sdk-5-stream` |
| Vercel AI SDK 6 (ai 6.0.352) | Its own telemetry | Works, with `generateText` and `streamText` | `ai-sdk-6`, `ai-sdk-6-stream` |
| Vercel AI SDK 7 (ai 7.1.18) | @ai-sdk/otel 1.0.209 | Works, with `generateText` and `streamText` | `ai-sdk-7`, `ai-sdk-7-stream` |
| LangGraph for Python (langgraph 1.3.6), with `ToolNode` | OpenInference, OpenLLMetry or LangSmith | Works | `langgraph-prebuilt-openinference`, `langgraph-prebuilt-openllmetry`, `langgraph-prebuilt-langsmith-otel` |
| LangGraph for Python, where your own nodes call the tools | OpenInference, OpenLLMetry or LangSmith | Works. See [the note on argument names](#argument-names-can-be-lost) | `langgraph-nodes-openinference`, `langgraph-nodes-openllmetry`, `langgraph-nodes-langsmith-otel` |
| LangChain for Python (langchain 1.7.1), `create_agent` | OpenInference, OpenLLMetry or LangSmith | Works | `langchain-create_agent-openinference`, `langchain-create_agent-openllmetry`, `langchain-create_agent-langsmith-otel` |
| LangGraph.js (@langchain/langgraph 1.8.2) | OpenInference | Works | `langgraphjs-openinference` |
| CrewAI (crewai 1.15.54), native tool calls | OpenInference, with its wrappers or its event listener | Works | `crewai-openinference`, `crewai-openinference-events` |
| CrewAI, text (ReAct) tool loop | OpenInference wrappers | **Doesn't work.** No tool runs are recorded | `crewai-react-openinference` |
| CrewAI | OpenLLMetry | **Doesn't work.** No tool runs are recorded | `crewai-openllmetry` |
| LlamaIndex (llama-index-core 0.14.26), `FunctionAgent` | OpenInference or OpenLLMetry | Works. OpenLLMetry also needs `llama-index-llms-openai` installed, or it fails to load | `llamaindex-openinference`, `llamaindex-openllmetry` |
| OpenAI Agents SDK for Python (openai-agents 0.29.0) | OpenInference or OpenLLMetry | Works, also when one agent hands over to another | `openai-agents-openinference`, `openai-agents-openllmetry`, `openai-agents-handoff-openinference`, `openai-agents-handoff-openllmetry` |
| OpenAI Agents SDK for JavaScript (@openai/agents 0.25.0) | OpenInference | Works | `openai-agents-js-openinference` |
| PydanticAI (pydantic-ai-slim 2.83.0) | Its own instrumentation | Works, also inside a parent span from a web server or eval suite | `pydantic-ai`, `pydantic-ai-in-parent-span` |
| Your own loop on the Anthropic SDK for Python (anthropic 2.25.0) | OpenInference or OpenLLMetry, plus your own span around each tool | Works | `anthropic-openinference-tool-spans`, `anthropic-openllmetry-tool-spans` |
| The same loop without tool spans | OpenInference or OpenLLMetry | **`protect` refuses it.** See [the note on tool spans](#tool-runs-need-their-own-spans) | `anthropic-openinference`, `anthropic-openllmetry` |
| Your own Python code | OpenInference's `@tracer.tool` and `@tracer.agent` | Works | `openinference-decorators` |
| Your own Python code (langfuse 5.3.0) | Langfuse's `@observe` | Works | `langfuse-observe` |
| LangGraph for Python | Langfuse's callback handler | Works | `langfuse-langgraph` |

### Subagents, parallel calls and structured answers

A second, busier version of the agent makes two lookups at once and asks a second agent about the refund policy through a tool. In LangChain and PydanticAI it also ends with a structured answer. It ran on the same three sets.

| Framework | Result | Recordings |
| --- | --- | --- |
| Vercel AI SDK 5, 6 and 7 | Works | `ai-sdk-5-subagent`, `ai-sdk-6-subagent`, `ai-sdk-7-subagent` |
| LangChain `create_agent` | Works with all three | `langchain-subagent-openinference`, `langchain-subagent-openllmetry`, `langchain-subagent-langsmith-otel` |
| PydanticAI | Works | `pydantic-ai-subagent` |
| OpenAI Agents SDK for Python, OpenInference | Works | `openai-agents-subagent-openinference` |
| OpenAI Agents SDK for Python, OpenLLMetry | Works, but the second agent's calls are listed with the main agent's, because OpenLLMetry records them side by side | `openai-agents-subagent-openllmetry` |

A rule covers the main agent's own calls. If a subagent repeats the protected action, the check still fails, because "exactly once" counts the whole run.

**Supervisors don't work yet.** If the main agent only delegates, and the lookup and the action both happen inside a subagent, `protect` says so and stops. This was run with LangChain `create_agent`, Vercel AI SDK 7, PydanticAI and the OpenAI Agents SDK with OpenInference. To protect what the subagent does, record runs that start that agent directly.

### Instrumentation versions

- **OpenInference for Python:** openinference-instrumentation 0.1.86, openinference-instrumentation-langchain 0.1.94, openinference-instrumentation-crewai 1.1.34, openinference-instrumentation-llama-index 4.7.15, openinference-instrumentation-openai-agents 2.9.4, openinference-instrumentation-anthropic 3.4.3
- **OpenInference for JavaScript:** @arizeai/openinference-instrumentation-langchain 4.2.6, @arizeai/openinference-instrumentation-openai-agents 0.4.4
- **OpenLLMetry:** opentelemetry-instrumentation-langchain 0.64.2, opentelemetry-instrumentation-crewai 0.64.2, opentelemetry-instrumentation-llamaindex 0.64.2, opentelemetry-instrumentation-openai-agents 0.64.2, opentelemetry-instrumentation-anthropic 0.64.2
- **LangSmith's OpenTelemetry export:** langsmith 0.18.2
- **Supporting packages:** langchain-core 1.9.6, @langchain/core 1.5.7, langchain 1.6.14 (JavaScript), llama-index-llms-openai 0.9.1

## Trace formats

| Format | What was run | Result |
| --- | --- | --- |
| OpenTelemetry (OTLP over HTTP), through `habaki capture` | Every row above, except LangSmith run records | Works |
| LangSmith run records (`run_type`), as `client.list_runs()` returns them | A LangGraph agent traced by the real LangSmith client. A stub server on the same machine stood in for LangSmith | Works. `langgraph-langsmith-runs`. **An export from a real LangSmith account hasn't been tried** |
| Arize Phoenix's REST API (arize-phoenix 23.3.0), pages of `/v1/projects/<name>/spans` | The agent with OpenInference's `@tracer.tool`, sent to a real Phoenix server on the same machine | Works, also from `/spans/otlpv1`. `phoenix-rest`, `phoenix-otlp` |
| Spans from Phoenix's Python client (arize-phoenix-client 5.1.1), as `get_spans()` returns them | A LangGraph agent, sent to the same kind of server | Works. `phoenix-client-langgraph` |
| Files from Phoenix's `px` command (@arizeai/phoenix-cli 1.27.0) and its download button | The agent with `@tracer.tool`, tried by hand on 27 December 2026 with the good runs only | `protect` learned the rule from `px trace list` and from "Traces" downloads. **"Spans" downloads don't work**, because they hold only the selected spans |
| Langfuse observations as JSON | Hand-written files in Langfuse's documented shape | Works on those files. **An export from a real Langfuse server hasn't been tried** |
| Habaki's own recorder, `createTraceRecorder` | Habaki's test suite | Works |

## Not tried

- Phoenix Cloud, a Phoenix server with sign-in, and Phoenix's data frame, Parquet and CSV exports.
- LangSmith's JavaScript SDK, and OpenInference's exporter for the Vercel AI SDK.
- Agent frameworks in Go, Java, .NET and other languages. Any program that sends the OpenTelemetry attributes for generative AI should be readable, but no such framework has been run.
- Mastra, AutoGen, Google ADK, Semantic Kernel, Haystack and other frameworks not in the tables.
- OTLP over gRPC. `habaki capture` accepts HTTP only.
- Hosted models. We ran small open models on our own server through the Vercel AI SDK, LangChain's `create_agent` and the OpenAI Agents SDK for Python, [without streaming](https://github.com/habaki-dev/habaki/blob/main/examples/real-models.md). Every other row used a scripted model. Streaming, retries and refusals from a live provider may record other things.

## Limits to know about

### Tool runs need their own spans

`protect` has to see that the lookup had finished before the action started. Only a span around each tool run shows that. A trace that holds nothing but model messages shows what was asked for, not when it ran, so `protect` stops and says so.

Model provider SDKs such as Anthropic's don't run your tools, so nothing records them for you. Wrap each tool in a span:

```python
with tracer.start_as_current_span(f"execute_tool {name}") as span:
    span.set_attributes({"gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": name, "gen_ai.tool.call.arguments": json.dumps(arguments)})
    result = tools[name](**arguments)
    span.set_attribute("gen_ai.tool.call.result", json.dumps(result))
```

### Argument names can be lost

When a LangGraph node calls a tool that takes one argument, and no model asked for the call, OpenInference records the value without its name. Habaki then calls it `input`. The rule still works, but it says `input` where your code says `charge_id`. OpenLLMetry and LangSmith keep the name.

### Results under `output`

LangSmith puts a tool's result object under a key called `output` when no model asked for the call. Habaki leaves it there, so paths in a rule start with `output.`.

### Recording has to be complete

If your instrumentation hides or shortens inputs and outputs, Habaki can't compare them. Leave content recording on for these runs, and use made-up data.

## Check your own setup

```bash
habaki capture --out good.jsonl -- <the command that runs your evals>
habaki protect --check-lookup --diagnose --file good.jsonl
```

If `capture` reports 0 tool spans, your instrumentation doesn't record tool runs in a form that Habaki can read.
