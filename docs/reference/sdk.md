---
title: SDK reference
nav: SDK
description: The functions and types that habaki exports for tests and generated workflows.
order: 6
---

# SDK reference

> **This page is about the next version, which isn't on npm yet.** Do you have 1.0.0-rc.2? Read [this page for your version](https://github.com/habaki-dev/habaki/blob/v1.0.0-rc.2/docs/reference/sdk.md).

Use the package inside your own tests to record runs, check them against a saved rule, or learn a rule in memory. It gives the same results as the command line. Recording and checking don't use the network.

```ts
import { assertContract, createTraceRecorder } from "habaki";
```

`import` and `require()` both work. So do Node.js 22 and later, Vitest, and Jest with its default settings. Only the names on this page are public. Everything else in the package can change in any release.

- Record and check runs: [`createTraceRecorder`](#createtracerecorder), [`assertContract`](#assertcontract), [`HabakiContractError`](#habakicontracterror)
- Lose a reply on purpose: [`drill`](#drill), [`pretend`](#pretend), [`HabakiDrillError`](#habakidrillerror)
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
| `options.strictWarnings` | Fail on warnings too. Without it, a run that passes although [a new tool may have changed something else](results.md#warnings) prints a line with `console.warn` |
| `options.allowUnverified` | Don't fail when Habaki can't tell whether the write worked |

The result has `passed`, `report` and `caseDetails`.

## HabakiContractError

The error that `assertContract` throws. `message` is the same text that `habaki check` prints. `report` and `caseDetails` hold the details, with the [reason codes](results.md#failures).

If one process loads the package with both `import` and `require()`, check `error.name === "HabakiContractError"` instead of using `instanceof`.

## drill

`drill(options: DrillOptions): Promise<DrillResult>`

Runs your agent four times with pretend tools and loses the reply of one action in three of them. With `stillRunning: false` it is three times and two. `restart` and `startTwice` add two runs each, and each of those starts the agent twice. So one drill is 4 to 12 starts. If the agent doesn't call the action in the first run, drill stops there. It throws a [`HabakiDrillError`](#habakidrillerror) unless the agent recovered each time. [The tutorial](../tutorials/lost-reply.md) has an example and says what a pass doesn't prove.

| Option | Meaning |
| --- | --- |
| `agent` | A function that starts your agent with the tools it gets, and waits for it. It is called once for each case, so start from nothing each time. With `mcp` or `web`, its second argument is the address of the server that drill plays. Otherwise that is an empty text |
| `action` | The tool whose reply gets lost. Drill plays it and never calls yours |
| `reply` | What the action replies when it works. Plain data only |
| `id` | The argument, or a list of arguments, that says what the action is for. A path such as `refund.charge_id` works. Without it, all arguments are compared |
| `key` | The argument with which your real service recognizes a repeat. The pretend service then ignores a second call with the same value. A path such as `options.idempotency_key` works. If your real tool adds the key by itself, give a function that gets the arguments and returns the same key. An error in it ends the drill |
| `repeatReply` | What the agent gets when it asks for the action again and your real service refuses that, because it was done for this record. An `Error` is thrown, and data is returned. Without it, the pretend service does it a second time. While the first one is still running, it isn't refused, and a second one is "can't tell". [When to use both](../tutorials/lost-reply.md#would-it-happen-for-real) |
| `contract` | The path of a `contract.json` that protects one action. It takes the place of `action`, and of `id` if you don't give one. A [plain rule](../protect-design.md#the-plain-rule) names no ID, so give `id` too |
| `tools` | The other tools, by name: plain data, or a function in [`pretend`](#pretend). A function that returns them is called before each run |
| `mcp` | For an agent whose tools come from an MCP server: the path of a saved `tools/list` reply, or the list itself. Drill plays the server on this computer and never connects to the real one. [The MCP tutorial](../tutorials/lost-reply-mcp.md) has an example |
| `web` | For an agent that calls its tools at a web address, such as an n8n workflow. Drill plays that service on this computer and never connects to the real one. If the agent is a program of its own, drill can't stop what it sends elsewhere. Can't be combined with `mcp` or `restart`. [The n8n tutorial](../tutorials/lost-reply-web.md) has an example |
| `web.routes` | The method and path of the action and of each tool, such as `{ create_booking: "POST /bookings", find_booking: "GET /bookings/:id" }` |
| `web.workflow` | For n8n: the path of the published copy that you test, [saved as a file](../tutorials/lost-reply-web.md#1-make-a-copy-of-the-workflow). Drill reads it and starts nothing while a step in it may act for real. It can't always see whether n8n runs that version |
| `web.allowSteps` | Names of steps in `web.workflow` that may run for real, such as a chat model |
| `web.testCopy` | For another program than n8n: `true` says that you have checked that nothing in it acts for real. With `allowHosts` or `allowPrograms`, drill starts only with this or `web.workflow` |
| `web.port` | A fixed port, for an address that you type into the agent. Default: a free port and a path that nobody can guess, new for each start |
| `web.host` | Where drill listens. Default `127.0.0.1`, which only this computer can reach |
| `web.quietMs` | How long no request may come before a run is over, in milliseconds. Default 6000 |
| `ask` | Names of tools that ask a person |
| `unrelated` | Names of lookups whose real reply never shows whether the action happened, and of other tools that can't take the place of the action |
| `stillRunning` | What your real service does with a request when the connection is lost. `true`: it can go on with it, and a lookup doesn't show that. An agent that looks, sees nothing and acts again then fails. `false`: it always drops the request, so this isn't tested. Without it, that agent gets "can't tell" |
| `restart` | Also test a crash. The agent stops for good right after the action, and in another run right before it, and is then started again. `true` calls `agent` again. A function is called with the tools instead of it, for an agent that goes on from what it saved. What the agent keeps in memory isn't lost. Default `false` |
| `startTwice` | Also test the same job coming twice: once after the first start has finished, and once while it is at work. `true` or a function, as for `restart`. Default `false` |
| `saysDone` | Whether the agent's answer says that the action was done, so that drill notices when that isn't true. A function that gets what `agent` returns, such as `answer => answer.status === "refunded"`, and gives `true` or `false`. Anything else means that it can't tell. Without this option drill doesn't look at the answer. [What it finds](../tutorials/lost-reply.md#if-the-agent-says-done-when-it-isnt) |
| `saysUnsure` | Whether the agent's answer says openly that the action isn't confirmed. An agent that stops with such an answer passes. Use it only if a person reads the answer, as in a chat. It gets what `agent` returns, such as `answer => answer.status === "unconfirmed"`, and gives `true` or `false`. [What it changes](../tutorials/lost-reply.md#if-the-agent-tells-the-user-openly) |
| `lostReply` | What the agent gets when a reply is lost. An `Error` is thrown, and data is returned. With `web`, an `Error` closes the connection. Default: a timeout error |
| `cutConnection` | With `mcp`: lose the reply by breaking the connection, so that your agent gets the error that its own MCP client makes of that. Not together with `lostReply`. With `web` it changes nothing, because drill always closes the connection there. Default `false`, which sends an error reply with code `-32001`. [Why it matters](../tutorials/lost-reply-mcp.md#what-the-agent-sees) |
| `allowHosts` | Hosts that the agent may reach, by exact name. Default: none, not even this computer |
| `allowPrograms` | Let the agent start other programs and worker threads. Nothing is blocked inside them. Default `false` |
| `timeoutMs` | Longest time for one run, in milliseconds. Default 60000, which is short for a slow model. A run also stops after 200 tool calls |

The tools that the agent gets are async functions that take one object. Anything after it is ignored.

The result has `status`, `action`, `cases` and `reliesOn`. `reliesOn` is a list of texts. When the drill passed, it says what the pass takes your word for, such as a service that ignores a repeated key. Each case has:

| Field | Meaning |
| --- | --- |
| `fault` | `none`, `reply_lost` (the action was done), `request_lost` (it wasn't), `still_running` (it is done later), `crash_after`, `crash_before` (the agent crashed after or before the action), `started_again` or `started_twice` (the same job came later, or at the same time) |
| `status` | `passed`, `failed` or `unverified`, which means that Habaki can't tell |
| `done` | How often the action was done. 0 for a run that wasn't made |
| `detail` | What the agent did, or that the run wasn't made because the first one had no reply to lose |
| `fix` | What to change, if the case didn't pass |

Drills in one process run one after the other. The network block holds for the whole process while a drill runs, so other tests in it can't connect either.

`habaki_drill.py` has the same options except `web`, with Python names, such as `lost_reply` and `start_twice`, and also `name`, `out` and `async_tools`. It has no time limit, except that two starts that wait for each other are stopped after 60 seconds. With `restart`, `start_twice` and `mcp`, the agent can run in another thread than the main one.

## pretend

`pretend(reply: (args, done, running) => unknown): PretendTool`

Marks a function as a stand-in for a real tool, for [`drill`](#drill). `args` has the arguments. `done` lists the arguments of every action that was done so far in this run. Use it in lookups, so that the agent can see what happened. `running` lists the actions that arrived and aren't finished. Use it only if your real lookup shows them.

Don't put a real tool in it. The network block would stop most of them, but not all.

## HabakiDrillError

The error that `drill` throws when the agent failed or Habaki can't tell. `message` is the whole result as text, and `result` holds the details. If the agent itself ended with an error although nothing was lost, that error is the `cause`. To go on after a failure, catch it and read `error.result`, as in [this script for many cases](../tutorials/lost-reply-model.md#run-many-cases).

Mistakes in the options throw an ordinary `Error`.

## reviewWorkflow

`reviewWorkflow(training, holdout, config?, choices?, log?): BehavioralContractFile`

Learns a rule from good runs, as `habaki protect --check-lookup` does, and returns it. For the [plain rule](../protect-design.md#the-plain-rule), which the command learns first, pass `onlyOnce: true`. It saves nothing and asks nothing, so nobody has approved the result. For a rule that guards a real workflow, use `habaki protect` and review the file.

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
| `choices` | The same choices as the flags of `protect`: `selectorTags`, `forbidTags`, `forbidExcluded`, `tool`, `arg`, `successPath`, `successEquals`, `successPresent`, `successText`, `successArg`, `fixedArgs` (a list such as `["status"]`), `refusedPath`, `refusedEquals`, `allowOlderLookup`, `idSeenEarlier`, `onlyOnce`, `acceptCalls` (a list such as `[{ tool: "bash", kind: "shell-operators" }]`), `allowNewTools`, `strict` |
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
| `DrillOptions`, `DrillTools`, `DrillArgs`, `PretendTool` | What `drill` accepts, the tools it gives the agent, and their arguments |
| `DrillResult`, `DrillCaseResult`, `DrillFault`, `DrillStatus` | Its result |
| `ReviewTraceInput`, `ReviewChoices`, `ReviewCode` | What `reviewWorkflow` accepts, and the codes of `ReviewError` |
| `HabakiConfig` | A [configuration](config.md) |
| `RawTraceBundle`, `RawObservation` | One run and one step of it, as recorded |
| `NormalizedTrace` | One run in Habaki's internal form |
| `McpClientConnection`, `McpStdioClientOptions`, `McpHttpClientOptions`, `McpListedTool` | MCP connections |
| `ToolRuntime`, `MultiServerMcpRuntime`, `MultiServerMcpRuntimeOptions` | The runtime for generated workflows |

TypeScript 5.0 or later works. If your project turns `skipLibCheck` off, use 5.4 or later.
