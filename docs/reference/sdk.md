---
title: SDK reference
nav: SDK
description: The functions and types that habaki exports for tests and generated workflows.
order: 6
---

# SDK reference

Use the package inside your own tests to record runs, check them against a saved rule, or learn a rule in memory. It gives the same results as the command line. Recording and checking don't use the network.

```ts
import { assertContract, createTraceRecorder } from "habaki";
```

`import` and `require()` both work. So do Node.js 22 and later, Vitest, and Jest with its default settings. Only the names on this page are public. Everything else in the package can change in any release.

- Record and check runs: [`createTraceRecorder`](#createtracerecorder), [`assertContract`](#assertcontract), [`HabakiContractError`](#habakicontracterror)
- Learn a rule: [`reviewWorkflow`](#reviewworkflow), [`ReviewError`](#reviewerror)
- Configuration: [`loadHabakiConfig`](#loadhabakiconfig), [`emptyConfig`](#emptyconfig)
- MCP servers for generated code: [`createMcpStdioClient`](#createmcpstdioclient), [`createMcpHttpClient`](#createmcphttpclient), [`createMultiServerMcpRuntime`](#createmultiservermcpruntime)
- [Types](#types)

## Example

This test records one run and checks it. `review/contract.json` comes from [`habaki protect`](commands.md#protect).

```ts title="routing.test.ts"
import { test } from "vitest";
import { assertContract, createTraceRecorder } from "habaki";

test("routes the ticket it looked up", async () => {
  const runs = createTraceRecorder();
  runs
    .case("t1", { tags: ["route-required"], input: { reference: "WEB-201" } })
    .tool("tickets_lookup", { reference: "WEB-201" }, { ticket: { id: "TK-7851" } })
    .tool("tickets_route", { ticket_id: "TK-7851" }, { receipt: { acknowledged: true } })
    .finish();

  await assertContract(runs, "review/contract.json");
});
```

In a real test, call `.tool()` from your mocked tools, so that it records what the agent did. [Test an agent in your unit tests](../tutorials/unit-test.md) shows how.

## createTraceRecorder

`createTraceRecorder(options?: TraceRecorderOptions): TraceRecorder`

Records runs in memory.

| Option | Meaning |
| --- | --- |
| `defaultTags` | Tags for every run |
| `defaultModel` | Model name for every run, used to work out cost |
| `baseTimeIso` | Start time of the first run. Default `2026-01-01T00:00:00.000Z`, so results don't depend on the clock |

The recorder has these methods:

| Method | What it does |
| --- | --- |
| `case(id, options?)` | Starts a run and returns a handle for it. An ID can be used once |
| `toTraces()` | All runs, in the form that `assertContract` and `reviewWorkflow` take |
| `toNormalizedTraces(config?)` | All runs, in Habaki's internal form |
| `toJson()` | All runs as JSON text |
| `writeFile(path, { overwrite? })` | Saves the runs for `habaki check` or `habaki protect`. The file is readable only by you, and isn't replaced unless `overwrite` is `true` |

Options for `case`:

| Option | Meaning |
| --- | --- |
| `tags` | Tags for this run. If none of them starts with `case:`, the ID becomes the [case tag](results.md#case-names), such as `case:late-order`. It lets Habaki name the run and match it between two versions |
| `input` | What the run was asked to do |
| `output` | The agent's final answer |
| `model` | Model name |
| `usage` | Tokens used: `input`, `output` and `cachedInput` |
| `startTime` | Start time of this run |

The handle has these methods:

| Method | What it does |
| --- | --- |
| `tool(name, input, output, options?)` | Records one tool call, and returns the handle so you can chain |
| `finish({ output?, status? })` | Ends the run. `status` is `ok` (default), `error` or `timeout`. No calls can be added after it |
| `toBundle()` | This run on its own |

Options for `tool`:

| Option | Meaning |
| --- | --- |
| `durationMs` | How long the call took. Default 100 |
| `startOffsetMs` | When it started, counted from the start of the run. By default each call starts 10 ms after the one before it ended. Set this to record calls that overlap |
| `isError` | The call failed |
| `errorMessage` | The error text |
| `httpStatus` | The HTTP status. 400 and above marks the call as failed |

By default the recorder makes up times that never overlap. It then can't catch a write that started before its lookup finished. Pass real times to check for that.

## assertContract

`assertContract(traces, contract, options?): Promise<AssertContractResult>`

Checks runs against a rule. It throws a [`HabakiContractError`](#habakicontracterror) when the check fails, so a test fails without another assertion.

| Argument | Meaning |
| --- | --- |
| `traces` | A recorder, the result of `toTraces()`, or the path of a trace file |
| `contract` | The path of a `contract.json`, or the object itself |
| `options.config` | Tool policy. **`habaki.config.json` isn't loaded by itself.** Pass `await loadHabakiConfig("habaki.config.json")` to match the command line |
| `options.strictWarnings` | Fail on warnings too |
| `options.allowUnverified` | Don't fail when Habaki can't tell whether the write worked |

The result has `passed`, `report` and `caseDetails`.

## HabakiContractError

The error that `assertContract` throws. `message` is the same text that `habaki check` prints. `report` and `caseDetails` hold the details, with the [reason codes](results.md#failures).

If one process loads the package with both `import` and `require()`, check `error.name === "HabakiContractError"` instead of using `instanceof`.

## reviewWorkflow

`reviewWorkflow(training, holdout, config?, choices?, log?): BehavioralContractFile`

Learns a rule from good runs, as `habaki protect` does, and returns it. It saves nothing and asks nothing, so nobody has approved the result. For a rule that guards a real workflow, use `habaki protect` and review the file.

```ts
const contract = reviewWorkflow(training, holdout, emptyConfig(), {
  selectorTags: ["route-required"],
  forbidTags: ["draft"],
}, () => {});
```

| Argument | Meaning |
| --- | --- |
| `training` | At least three good runs: a recorder or `toTraces()` |
| `holdout` | At least one other good run, to test the rule on. With `undefined` the rule is only a preview |
| `config` | Tool policy. Default [`emptyConfig()`](#emptyconfig) |
| `choices` | The same choices as the flags of `protect`: `selectorTags`, `forbidTags`, `forbidExcluded`, `tool`, `arg`, `successPath`, `successEquals`, `successPresent`, `successText`, `successArg`, `fixedArgs` (a list such as `["status"]`), `refusedPath`, `refusedEquals`, `allowOlderLookup`, `acceptCalls` (a list such as `[{ tool: "bash", kind: "shell-operators" }]`), `allowNewTools` |
| `log` | Gets each line of the review. **By default it prints to the console.** Pass `() => {}` to keep it quiet |

With `successPresent: true`, put the path in `successPath`. With `successText`, `successPath` is the field that holds the text. Leave it out when the whole reply is text. With `successArg`, `successPath` is the reply field that has to show the value of that argument.

## ReviewError

The error that `reviewWorkflow` throws when the runs don't fit. `code` is one of the [reasons](results.md#why-runs-dont-fit). `reasons` lists the failure codes when `code` is `verification_failed`.

The messages are written for the command line, so they mention flags such as `--file` and `--selector-tag`. Here, `--file` is your `training` argument, `--holdout` is `holdout`, and the others are fields of `choices`. Don't log `alternatives`. It can hold tool and field names from your traces.

## loadHabakiConfig

`loadHabakiConfig(path?: string): Promise<HabakiConfig>`

Reads and checks one [`habaki.config.json`](config.md#habakiconfigjson). Without a path it returns an empty configuration. It doesn't look for `habaki.config.json` in the current folder.

## emptyConfig

`emptyConfig(): HabakiConfig`

A configuration with nothing in it, the same as `--no-config`.

## createMcpStdioClient

`createMcpStdioClient(options: McpStdioClientOptions): McpClientConnection`

Starts an MCP server as a program and talks to it over standard input and output. The code that [`habaki blueprint`](commands.md#blueprint) generates uses it. You don't need it to check runs.

| Option | Meaning |
| --- | --- |
| `serverName` | A name for messages |
| `command`, `args`, `env`, `cwd` | How to start the server |
| `timeoutMs` | Longest wait for one reply. Default 30000 |
| `protocolVersion` | MCP version to ask for. Default `2025-03-26` |

The connection has `initialize()`, `listTools()`, `callTool(name, args)` and `close()`. **`callTool` calls the real tool.**

## createMcpHttpClient

`createMcpHttpClient(options: McpHttpClientOptions): McpClientConnection`

The same, for a server at a URL. This uses the network.

| Option | Meaning |
| --- | --- |
| `serverName` | A name for messages |
| `url` | The server's address. It can't contain a user name or password |
| `headers` | Extra headers, such as authorization |
| `allowInsecureHttp` | Allow `http://` to a host other than this computer |
| `timeoutMs`, `protocolVersion` | As above |
| `fetchImpl` | Another `fetch`, for tests |

## createMultiServerMcpRuntime

`createMultiServerMcpRuntime(options: MultiServerMcpRuntimeOptions): MultiServerMcpRuntime`

Sends each tool call of a generated workflow to the right MCP server.

| Option | Meaning |
| --- | --- |
| `servers` | Connections by server name |
| `toolRouteMap` | For each tool key, the `server` and `remoteToolName` to call |
| `localHandlers` | Functions to call instead of a server |
| `autoInitialize` | Connect on the first call. Default `true` |

It has `callTool(key, args)`, `initializeAll()`, `listDiscoveredTools()` and `close()`.

## Types

These are exported for TypeScript. Your editor shows their fields.

| Type | What it describes |
| --- | --- |
| `TraceRecorder`, `TraceRecorderOptions` | The recorder and its options |
| `TraceCaseHandle`, `TraceCaseOptions`, `TraceCaseUsage` | One run, its options and its token counts |
| `ToolCallOptions`, `FinishCaseOptions` | Options for `tool` and `finish` |
| `TraceInput` | What `assertContract` accepts as runs |
| `AssertContractOptions`, `AssertContractResult` | Its options and result |
| `CheckReport`, `CheckCaseDetail` | The result as a whole, and for one run |
| `BehavioralContractFile` | A [contract file](contract.md) |
| `ReviewTraceInput`, `ReviewChoices`, `ReviewCode` | What `reviewWorkflow` accepts, and the codes of `ReviewError` |
| `HabakiConfig` | A [configuration](config.md) |
| `RawTraceBundle`, `RawObservation` | One run and one step of it, as recorded |
| `NormalizedTrace` | One run in Habaki's internal form |
| `McpClientConnection`, `McpStdioClientOptions`, `McpHttpClientOptions`, `McpListedTool` | MCP connections |
| `ToolRuntime`, `MultiServerMcpRuntime`, `MultiServerMcpRuntimeOptions` | The runtime for generated workflows |

TypeScript 5.0 or later works. If your project turns `skipLibCheck` off, use 5.4 or later.
