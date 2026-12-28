---
title: Configuration
description: habaki.config.json, price files, environment variables and the settings for ci.sh.
order: 3
---

# Configuration

Habaki works without any configuration. Add a file when you want to tell it which tools are safe to repeat, limit where tools may connect, or use your own model prices.

- [`habaki.config.json`](#habakiconfigjson)
- [Price files](#price-files)
- [Environment variables](#environment-variables)
- [Settings for `ci.sh`](#settings-for-cish)

## habaki.config.json

Create a starter file with [`habaki init`](commands.md#init), or write one by hand:

```json
{
  "version": 1,
  "tools": {
    "tickets_lookup": { "sideEffect": "read_only", "verified": true },
    "tickets_route": { "sideEffect": "mutating", "verified": true, "trustedBindingArgs": ["workspace"] },
    "fetch_page": { "sideEffect": "read_only", "allowedOrigins": ["https://docs.example.com"] }
  },
  "toolAliases": { "old_tickets_lookup": "tickets_lookup" },
  "pricing": {
    "my-model": { "inputPer1M": 3, "outputPer1M": 15, "cachedInputPer1M": 0.3 }
  }
}
```

### When it is loaded

`scan`, `check`, `rebaseline`, `contract`, `locate` and `compliance` load `./habaki.config.json` from the current folder. `--config <path>` names another file, and `--no-config` loads none.

`protect` never loads it by itself. Pass `--config` when you want it. If you do, use the same file with `check`.

In a test, `assertContract` doesn't load it either. See [SDK reference](sdk.md#loadhabakiconfig).

Habaki ignores a key it doesn't know and prints a warning, with the key it thinks you meant. A key that starts with `$`, `_` or `/` gives no warning, so you can use one for notes. A known key with a wrong value stops the command.

### Keys

| Key | Meaning |
| --- | --- |
| `version` | Always `1`. Required |
| `tools` | One entry for each tool, by the name Habaki shows. See [Tool entries](#tool-entries) |
| `toolAliases` | `{ "name in the trace": "name to use" }`. Joins two names for one tool, or replaces a name you don't want in reports |
| `stripToolPrefixes` | Prefixes to drop from tool names, such as `["staging_"]` |
| `safeLiterals` | Exact values that may appear in reports, and that a restricted argument may always have |
| `workspaceRoot` | Folder the agent should stay in. File paths outside it are reported. Without it, Habaki uses the folder recorded in the trace, if any |
| `bloat` | `maxToolBytes` is the largest output size, in bytes, that a generated rule allows before it warns. `p95HeadroomMultiplier` is how far above the usual large output that limit starts. Default 1.5 |
| `pricing` | Your own prices for models. See [Model prices](#model-prices) |

### Tool entries

| Key | Meaning |
| --- | --- |
| `sideEffect` | `read_only`, `mutating` (it changes something) or `unknown`. Default `unknown` |
| `verified` | `true` when a person has confirmed `sideEffect`. Default `false`. Habaki treats an unconfirmed read-only tool as unknown |
| `allowedOrigins` | The only sites this tool may connect to, such as `["https://api.example.com"]`. A call to any other fails the check. It doesn't allow a private address or `localhost`. For those, see [`--accept-call`](commands.md#protect) |
| `trustedBindingArgs` | Arguments that must come from the run's own input, under the same name, or from `safeLiterals`. A value taken from a tool's output fails the check |
| `taintSource` | `true` when the tool returns text from outside, such as a web page. Habaki looks for another source first when it works out where a value came from |

Marking a tool as verified and read-only has real effects. `check` then lets it run twice, even if the reply changed in between, and as often as it takes [while the agent waits for a job](../protect-design.md#when-the-agent-waits-for-a-job), lets it retry twice after an error, and only warns when a run uses it for the first time. A rule that you learn with the config doesn't check which record the tool was asked about. This applies to a rule you saved earlier too, as long as you pass the config. Do that only for tools you know change nothing.

If two entries turn out to be the same tool, Habaki uses the stricter value of each.

### Model prices

Prices are US dollars for one million tokens.

| Key | Meaning |
| --- | --- |
| `inputPer1M` | Input tokens. Required |
| `outputPer1M` | Output tokens. Required |
| `cachedInputPer1M` | Input tokens read from a cache. Without it, Habaki assumes a quarter of the input price |
| `cacheWritePer1M` | Tokens written to a cache |
| `cacheWrite1hPer1M` | Tokens written to a one-hour cache |

Habaki looks for a price in this file first, then in a [price file](#price-files), then in its built-in list. The built-in list is a copy of list prices from December 13, 2026. It goes out of date and doesn't know your discounts, so treat costs as estimates. A model with no price anywhere is counted as unpriced, never as free. A name in `pricing` also covers longer names that start with it, and the longest match wins.

## Price files

`scan --prices <path>` reads another list of prices. Without the flag, `scan` looks for `.habaki/prices.json` and then `.habaki/prices.defaults.json`. When two files list the same model, the first one wins.

```json
{
  "models": [
    { "match": "my-model", "input": 3, "output": 15, "cache_read": 0.3, "cache_write": 3.75, "cache_write_1h": 6 }
  ]
}
```

Every field is required except `cache_write_1h`. A model uses an entry when its name contains `match`, and the longest `match` wins.

## Environment variables

Habaki reads these. It doesn't read a `.env` file.

| Variable | What it does |
| --- | --- |
| `NO_COLOR` | Any value turns color off |
| `CI` | Any value turns off the menu after a scan |
| `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY` | Keys for `scan --langfuse`. Habaki doesn't take them as flags, because flags end up in shell history |
| `LANGFUSE_BASE_URL` | Your Langfuse address. Default `https://cloud.langfuse.com` |
| `NO_PROXY` | If `HTTP_PROXY` or `ALL_PROXY` is set, `capture` adds `127.0.0.1` to it for the program it starts |
| `XDG_STATE_HOME` | Saved scans go to `$XDG_STATE_HOME/habaki/history`. Default `~/.local/state/habaki/history` |
| `CLAUDE_CONFIG_DIR` | Claude Code profile. Default `~/.claude` |
| `CODEX_HOME` | Codex profile. Default `~/.codex` |
| `FACTORY_HOME` | Factory Droid profile. Default `~/.factory` |
| `ANTIGRAVITY_HOME` | Antigravity profile. Default `~/.gemini/antigravity` |
| `GEMINI_CLI_HOME` | Gemini CLI profile. Default `~/.gemini` |
| `XDG_DATA_HOME` | OpenCode data is read from `$XDG_DATA_HOME/opencode`. Default `~/.local/share` |
| `CURSOR_DATA_DIR` | Cursor data. The default is Cursor's own folder for your system |

`capture` sets four `OTEL_EXPORTER_OTLP_*` variables for the program it starts. They are listed under [`capture`](commands.md#capture).

## Settings for ci.sh

`protect` writes `ci.sh` next to the rule. It calls your `./run-evals` script, checks the result, and compares cost with the baseline. [Run Habaki in CI](../ci/README.md) shows how to set it up.

| Variable | What it does |
| --- | --- |
| `HABAKI_REVIEW_DIR` | Folder with `contract.json` and `baseline.json`. The default is the folder that `ci.sh` is in |
| `HABAKI_POLICY` | Path of the policy file. Required when you ran `protect` with `--config`. Not used otherwise |
| `HABAKI_MAX_TOTAL_USD` | Fail when the runs cost more than this in total |
| `HABAKI_DIAGNOSTICS_LOG` | Where to save the private log when something other than the check fails. Default `.habaki/ci-error.log`. It can contain trace data, so don't upload it |
