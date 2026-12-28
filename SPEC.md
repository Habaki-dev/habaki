---
title: Original specification
description: The first build plan for Habaki, with a status for each part.
site: false
---

# Habaki specification

This is the plan that Habaki was first built from, with a status for each part. It's kept for the reasoning behind the design. To learn what Habaki does today, read the [quickstart](./docs/quickstart.md) and [How protect works](./docs/protect-design.md).

Sections 2 to 7 say how things were meant to work. Where the text says "v0.1" or "v0.2", read it as a stage of that plan, not a release you can get.

## Status of every feature

Checked against the source on 23 December 2026, shortly before version 1.0.0-rc.1.

- **Built:** in this repository, with tests.
- **Beta:** built and usable, not yet proven by a customer.
- **Planned:** intended, with no code yet. Don't count on it.
- **Dropped:** not being built.

| Feature | Section | Status | Notes |
| --- | --- | --- | --- |
| Scan trace files and Langfuse for waste, slow steps and risky calls (`scan`, `inspect`) | 1, 4, 5, 7 | Built | The Langfuse API code is tested against a stand-in, not a live server |
| Tool policy file (`init-config`) | 5.3, 7 | Built | The command is now `habaki init`. The old name still works |
| Reading Anthropic, Gemini, OpenAI, OpenTelemetry and explicit tool calls | 4.3 | Built | [Supported frameworks](./docs/support-matrix.md) lists what was run |
| Workflow grouping, loop and retry detection, and tracing where each value came from | 5.1, 5.2 | Built | |
| Checks for private addresses, sensitive files, secrets and unusual runs | 4.5, 5.3 | Built | |
| Removing raw values from saved reports | 5.4 | Built | This lowers the risk. It doesn't prove a report has no personal data in it |
| Written workflow summary (`blueprint`) | 1, 7 | Built | |
| Rule check in CI (`check`) | 6.1 | Built | Extended since by `protect`, which learns one required action |
| Generated code for a workflow | 6.2 | Built in part | `blueprint` writes TypeScript, Python and MCP code. The phase types, journal, dry-run and shadow modes in section 6.2 were not built |
| `habaki serve` and `habaki compile` commands | 6.2 | Dropped | Neither command exists |
| Standalone binaries and a Docker image for the command line | 4.1 | Planned | Node.js 22 or later is required today |
| Running on Bun | Header | Dropped | Never tested |
| Team product: all workflows in one place, contract review, alerts and trends | 1 | Beta | A server you run yourself. Its code isn't in the public repository. Free during the beta |
| Live trace streams, Datadog, signed approvals, single sign-on, roles from an identity provider, and audit ledgers | 1 | Planned | The "Enterprise" tier. None of it is built or for sale |
| Hosted service for many customers | 1, 2 | Dropped | |

These came after the plan and aren't described below: `protect`, `drill`, `capture`, `rebaseline`, the TypeScript recorder, the MCP server, `showcase`, `share`, `history`, `locate`, `doctor` and `schema-audit`.

---

## 1. The problem and the plan

Teams that run agents for recurring work, such as support, operations and scheduled jobs, meet the same problems after the prototype:

1. **The prototype is quick.** An agent with a few tools can be running in a day.
2. **Running it is slow and hard to see into.** Large tool descriptions, long chains of calls, steps that get skipped without an error, and calls that should have had a guard.
3. **Fixing it is manual.** Engineers read traces one by one and rewrite the repeating parts as ordinary code.

The plan had three stages:

- **v0.1: read-only analysis.** Point `habaki scan` at trace files or Langfuse. It finds waste, slow steps and risky calls, and writes a summary that an engineer or a coding agent can work from. `scan` keeps raw traces in memory only.
- **v0.1.1: a check in CI.** Turn what was learned into a rule, and fail the build when a new run breaks it.
- **v0.2: running the workflow.** Only if generated code proved better than a coding agent working from the summary. See section 6.2 for what was and wasn't built.

**Two commands do write raw traces to disk**, which the plan didn't foresee. `habaki capture` saves them to the file you name, because that's its job. The sample `ci.sh` can write trace data to `.habaki/ci-error.log` when an eval fails. Both files are readable only by your user account.

### Free and paid

- **Command line:** free, MIT licence.
- **Team product:** a self-hosted beta. Its code isn't in the public repository. No charge during the beta.
- **Enterprise features:** planned, not built, and not for sale.

---

## 2. Explicit Non-Goals

- **Not a multi-tenant OAuth MCP gateway or Tier-0 production proxy:** No shared `.mcp.json` pooling across tenants, no OAuth token passthrough (RFC 8707 / Confused Deputy risk), no competing with Kong/Cloudflare/Okta/AWS gateways.
- **Not a browser/DOM automation compiler:** Browserbase/Stagehand/Skyvern own DOM selector caching.
- **Not an observability store:** Strictly `GET`-only against Langfuse; zero writes.
- **No raw production traces in reports or in Git:** `scan` never saves raw traces to disk (`capture` does, by design); zero raw prod payloads, error messages, URLs, file paths, or single-tenant PII leak into `report.json`, `BLUEPRINT.md`, `contracts.schema.json`, or `habaki.config.json`. This was the goal, not a guarantee: a customer's name used as the same key in every run is kept. See [docs/redaction.md](./docs/redaction.md).
- **Zero telemetry / zero phone-home:** `--file` always runs with zero outbound sockets (even without `--offline`); `--offline --langfuse` hard-errors.
- **Never emit shell string interpolation (`sh -c` / `Bash` strings):** Eliminates shell injection by construction.
- **No vaporware "prompt-injection detection" claims:** Only deterministic, auditable anomaly/outlier quarantine.

---

## 3. Architecture Overview

```text
  Local Trace JSON / JSONL / OTLP GenAI (--file, zero sockets) ─┐
  Langfuse API (v2 Cloud/v4+ & v3 fallback, GET-only, HTTPS)   ─┴─▶ [ 1. RAM-Only Ingest & Normalizer ]
                                                                     • Two-phase complete-trace fetch (no disk cache)
                                                                     • Anthropic / Gemini / OpenAI Chat & Responses / OTel GenAI / TOOL
                                                                     • Tree-scoped dedup, agentScopeId isolation, truncation flags
                                                                               │
                                                                               ▼
                                                                    [ 2. Workflow & Empirical Security Analyzer ]
                                                                     • Transient retry collapsing (per agentScopeId)
                                                                     • Single-tool ForEach → WhilePaginate lifting
                                                                     • Canonical Par sort → Complete-linkage clustering → Medoid MSA
                                                                     • Outlier quarantine (still security-scanned!) → 1-vs-N unification
                                                                     • 4-counter def-use (missingStep===0) + selected_from_list
                                                                     • Zero-config empirical security + config policy + strict tiers
                                                                     • Ephemeral HMAC-SHA256 + Strict Safe-Literal Emission Contract
                                                                               │
                          ┌────────────────────────────┬───────────────────────┴────────────────────────┐
                          ▼                            ▼                                                ▼
                 [ v0.1: X-Ray & Blueprint ]   [ v0.1.1: CI Gate ]                            [ v0.2 (Gated on Gate 2) ]
                 • Terminal inspect            • contracts.schema.json                        • Single-tenant Composite MCP
                 • Privacy-safe report.json      (consumer paths + hard invariants)             (verified read_only proxy only)
                 • init-config scaffolding     • `habaki check` on eval traces                 • Pure-TS generation-gap codegen
                 • Safe-literal BLUEPRINT.md                                                    + Write-Ahead phase-typed withBailout
```

---

## 4. Complete-Trace Ingestion & Multi-Provider Normalizer (v0.1)

### 4.1 Privacy, Transport & Distribution Guarantees

- **RAM only (`scan`):** `habaki scan` streams traces into memory, computes all analysis/schemas/redactions in memory, and writes **zero raw trace files to disk** (no `.habaki/cache/`).
- **Offline & Transport Hardening:**
  - `--file <path>` (or stdin `-`) **always** runs with zero network sockets; `--offline --langfuse` exits immediately with an error.
  - `--langfuse` reads credentials **strictly from environment variables** (`LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `LANGFUSE_BASE_URL`: never CLI flags that leak to `ps aux`/shell history).
  - Enforce `https://` for any non-loopback `LANGFUSE_BASE_URL` (overridable only via explicit `--allow-insecure-http`) and `redirect: "error"` (prevents cross-origin `302` Basic-Auth credential exfiltration).
- **Distribution:** an npm package that needs Node.js 22 or later. Standalone binaries and a Docker image are planned, not built.

### 4.2 Two-Phase Complete-Trace Fetcher (Langfuse Cloud/v4+ & Self-Hosted v3)

`--limit N` always selects **`N` complete, closed traces**: never `N` raw observations.

1. **API Version Detection & Rate Limits:**
   - Probe `GET /api/public/v2/observations` (Cloud/v4+). On `404`/`501` (self-hosted v3), fall back automatically to `GET /api/public/traces` (`page` / `meta.totalPages`) + per-trace `GET /api/public/observations?traceId=...` (`page` / `meta.totalPages`).
   - Enforce `GET`-only requests, exponential backoff on `429`, bounded concurrency (default `4`).
2. **Phase A: Lightweight Root Index (Zero `io`):**
   - On v2: paginate `GET /api/public/v2/observations` with `fields=core,basic,time,metadata,usage,model,trace_context`, `limit=1000`, `fromStartTime`/`toStartTime` (from `--since`), and JSON `filter` selecting `isRootObservation = true` (plus `arrayOptions` for `--tags`), continuing while `meta.cursor != null` (even on 0-row pages) until `N` candidate `traceId`s are collected. (When `isRootObservation` is absent in older payloads, fall back to `parentObservationId === null` grouped by `traceId`.)
3. **Phase B: Skeleton Closure Check & Selective `io` Hydration:**
   - For each candidate `traceId`, fetch its non-`io` observation skeleton (`fields=core,basic,time,metadata,usage,model,trace_context`, `?traceId=...`).
   - Compute `traceLastActivity = max(obs.endTime ?? obs.startTime)`. Skip traces where `now - traceLastActivity <= 60s` (excludes active in-flight traces so trailing writes are never sliced off).
   - Selectively hydrate target observation IDs (`fields=core,basic,time,io,metadata,model`) via `filter=[{"type":"stringOptions","column":"id","operator":"any of","value":[...]}]` chunked at `<= 50` IDs per request (never pass legacy `parseIoAsJson=true` on v2; parse JSON strings safely client-side):
     - Always hydrate root observation(s) and all explicit `TOOL` / tool-named `SPAN` observations.
     - For `GENERATION` observations grouped by `agentScopeId`: hydrate the **terminal** `GENERATION` first as a fast path **only when** `generationCount === extractedAssistantTurnCount` AND `!terminal.ioTruncated` AND no stateful chaining (`previous_response_id`) is detected; otherwise hydrate intermediate `GENERATION` observations in that scope.
   - Root I/O fallback chain: root observation `input`/`output` → trace-level `input`/`output` → first user / final assistant message → OTel `gen_ai.input.messages` / `gen_ai.output.messages`.
4. **Accepted `--file` Input Shapes:**
   - Langfuse trace bundle JSON (`{ data: Trace[] }` or `Trace[]`), newline-delimited JSONL (one trace or observation per line), Langfuse v2 observations dump (`{ data: Observation[] }`), or OTLP JSON (`ExportTraceServiceRequest`: `{ resourceSpans: [...] }`).
5. **Truncation & Media Detection:**
   - Detect Langfuse media tokens (`@@@langfuseMedia:...@@@`), unparseable truncated JSON, and truncation markers (`...[truncated]`). Tag affected steps `ioTruncated: true`, `ioOmittedReason: "truncated" | "media_ref" | "unparseable"`.

### 4.3 Multi-Provider Extractors, `agentScopeId` & Tree-Scoped Deduplication

| Provider / Format | Wire Shape Supported | Pairing & Extraction Rule |
| :--- | :--- | :--- |
| **Explicit Tool Spans** | Langfuse `type === "TOOL"` or tool `SPAN` (`mcp__*`, `anthropic.tool_use`, custom host runners) | Direct `name`, `rawInput`, `output`, exact timing (`timingSource: "span"`). Unwrap MCP `{ content: [{ type: "text", text }], isError? }` JSON envelopes (`mcpEnvelopeUnwrapped: true`). |
| **OTel GenAI (`otel_genai`)** | OTLP `ExportTraceServiceRequest` (nanosecond timestamps): `gen_ai.operation.name === "execute_tool"` (`gen_ai.tool.name`, `gen_ai.tool.call.id`, `gen_ai.tool.call.arguments`, `gen_ai.tool.call.result`) and `gen_ai.input.messages` / `gen_ai.output.messages` (`parts: [{ type: "tool_call" \| "tool_call_response" }]`) | Convert ns timestamps to ISO-8601; pair by `gen_ai.tool.call.id` / part `id`; read status code `STATUS_CODE_ERROR`. |
| **Anthropic / Headless Claude** | `GENERATION` messages: assistant `content[].type === "tool_use"` (`id, name, input`) ↔ user `content[].type === "tool_result"` (`tool_use_id, content, is_error`) | Turn-delta extraction (never re-scanning prior history). Pair strictly by `tool_use_id`; unwrap content-block arrays. |
| **Vertex AI / Gemini** | `GENERATION` `contents`/`candidates`: `functionCall` (`id?, name, args`) ↔ `functionResponse` (`id?, name, response`) | Pair by `id` when present. Without `id`: pair turn-adjacently only when tool names in the turn are unique; if `>1` parallel calls share `name` with no `id`, reconcile via child `TOOL` spans first, otherwise set `responsePairingAmbiguous: true` and exclude those individual calls from per-item def-use (preserving `Par` group). |
| **OpenAI Chat + Codex CLI (Responses API)** | **(a) Responses API (`/v1/responses`):** `function_call` (`call_id, name, arguments`) ↔ `function_call_output` (`call_id`), plus `shell_call` / `local_shell_call` / `apply_patch_call` / generic `*_call`. **(b) Chat Completions:** `tool_calls[].function` ↔ `role: "tool"` (`tool_call_id`). | Safe JSON parse (preserve `rawInput` if invalid); pair strictly by `call_id` / `tool_call_id`. |

**Canonical Normalization Rules:**
- **Error detection (`isError`):** `obs.level === "ERROR" || otelStatus === "ERROR" || toolResult.is_error === true || mcpEnvelope.isError === true`.
- **Error classification (`errorClass`):** Classify raw errors in memory into `"http_401" | "http_404" | "http_429" | "http_5xx" | "enoent" | "timeout" | "validation" | "other"`: **raw `errorMessage` is never emitted** to any output artifact.
- **Byte measurement (`outputBytes`):** `Buffer.byteLength(rawSerializedOutput, "utf8")` measured **pre-unwrap** (reflecting true wire/context footprint).
- **Timing (`durationMs` & `timingSource`):** Prefer `TOOL` span `endedAt - startedAt` (`"span"`). For `GENERATION`-only traces, estimate `nextGen.startedAt - gen.endedAt` (`"turn_gap_estimate"`) only for single-call turns where delta `>= 0`; set `durationMs = null`, `timingSource = "unknown"` on negative skew, final turns, or multi-call parallel turns.
- **Subagent Scoping (`agentScopeId`):** Derive `agentScopeId` from the nearest ancestor that is a subagent, else `"root"`. A subagent is a `TOOL` that contains `GENERATION` observations, or an `AGENT` with its own loop inside a run whose owner calls tools itself. Wrapper spans, steps, graph nodes with no model inside, and agents that take turns (crews and handoffs) belong to `"root"`. Deduplication, retry collapsing, loop lifting, clustering, and def-use run scoped per `agentScopeId`; a parent scope sees only the spawning tool's input/output (never raw child subagent steps).
- **Tree-Scoped Deduplication:** Reconstruct `GENERATION` calls via turn deltas per `(agentScopeId, turnIndex)`. Reconcile 1:1 against child `TOOL` spans in the same `agentScopeId` subtree within `[gen.startedAt, nextGen.startedAt]` (or trace end):
  1. Match 1:1 by `toolCallId` first. When the model used one ID for calls in several turns, each request is its own call: a span goes to the latest request made before it started, and each request gets the reply that followed it. Two records of one request, one inside the other, still count once.
  2. Fallback: normalize MCP name aliases (`mcp__srv__tool` ↔ `srv.tool` / `tool` + `metadata.mcpServer`) and match 1:1 in order via normalized `subsetMatch(genArgs, spanArgs)` (allowing host-injected defaults like `timeout`/`cwd` and scalar `"10"`/`10` coercion; **forbidding** empty `{}` wildcard matching unless there is exactly 1 unmatched candidate of that tool name). When the same call was requested in two turns, a span goes to the turn in which it started.

### 4.4 Core TypeScript Contracts (`NormalizedTrace`, `NormalizedStep`, `WorkflowIR`, `HabakiConfig`, `ScanReport`)

```ts
export type ProviderKind =
  | "anthropic" | "gemini" | "openai_chat" | "openai_responses" | "otel_genai" | "mcp" | "unknown";

export type ErrorClass =
  | "http_401" | "http_404" | "http_429" | "http_5xx" | "enoent" | "timeout" | "validation" | "other";

export interface ToolPolicyEntry {
  sideEffect: "read_only" | "mutating" | "unknown";
  verified: boolean;                    // default false; enforcement requires verified: true
  taintSource?: boolean;                // e.g., Slack/Gmail/Zendesk external text source
  allowedOrigins?: string[];            // pinned https origins for HTTP/fetch tools
  trustedBindingArgs?: string[];        // args required to bind ONLY to run_input or allowlisted constant
}

export interface NormalizedTrace {
  traceId: string;
  sessionId?: string;
  name?: string;
  tags: string[];
  startedAt: string;
  endedAt?: string;
  durationMs: number | null;
  providers: ProviderKind[];
  models: string[];
  rootInput: unknown;                   // supports plain prompt string (path "$") or structured JSON object
  finalOutput: unknown;
  status: "ok" | "error" | "timeout" | "unknown";
  totals: {
    llmTurns: number;
    toolCalls: number;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    toolResultBytes: number;
  };
  agentScopes: string[];                // ["root", ...subagentScopeIds]
  steps: NormalizedStep[];
}

export interface NormalizedStep {
  stepIndex: number;
  turnIndex: number;
  agentScopeId: string;
  parallelGroupId?: string;
  spanId: string;
  parentSpanId?: string;
  toolCallId?: string;
  rawToolName: string;
  canonicalToolKey: string;             // strictly tool name or static allowlisted "cli:<bin>:<subcmd>"
  cliInvocation?: {                     // ONLY populated when strict POSIX lexer proves single SimpleCommand
    binary: string;
    subcommandPath: string[];
    fixedFlags: string[];               // bare allowlisted boolean flags only (no "=value" suffixes)
    extractedArgs: Record<string, string>;
    allowlistedReadOnly: boolean;       // STRICTLY advisory (never sets policy.verified = true)
    advisoryTaintSource?: boolean;
  };
  rawInput: unknown;
  input: Record<string, unknown> | null;
  output: unknown;
  outputBytes: number;
  ioTruncated: boolean;
  ioOmittedReason?: "truncated" | "media_ref" | "unparseable";
  responsePairingAmbiguous: boolean;
  mcpEnvelopeUnwrapped: boolean;
  startedAt?: string;
  endedAt?: string;
  durationMs: number | null;
  timingSource: "span" | "turn_gap_estimate" | "unknown";
  isError: boolean;
  errorClass?: ErrorClass;              // raw errorMessage is discarded before emission
  policy: ToolPolicyEntry;
  retryOfStepIndex?: number;
}

// Structured Workflow IR (v0.1 single-tool loops)
export type WorkflowNode =
  | { kind: "Call"; slotId: string; toolKey: string; supportCount: number; clusterSize: number }
  | { kind: "Par"; slotId: string; children: WorkflowNode[] }
  | { kind: "WhilePaginate"; slotId: string; toolKey: string; cursorArg: string;
      mode: "cursor" | "offset_page"; nextCursorPath?: string; minPages: number; medianPages: number; maxPages: number }
  | { kind: "ForEach"; slotId: string; toolKey: string; itemArgPath: string; sourceSlotId: string;
      sourceArrayPath: string; observedParallel: boolean; minItems: number; medianItems: number; maxItems: number }
  | { kind: "MicroDecide"; slotId: string; reason: "selected_from_list" | "residual_llm"; targetSlotId: string; targetArgPath: string };

export interface HabakiConfig {
  version: 1;
  workspaceRoot?: string;               // overrides inferred cwd for path-confinement checks
  tools: Record<string, ToolPolicyEntry>;
  safeLiterals?: string[];              // explicit constant strings approved to emit verbatim
  bloat?: { maxToolBytes?: number; p95HeadroomMultiplier?: number };
}

// Optional --mcp-catalog shape (standard MCP tools/list response)
export interface McpCatalogFile {
  tools: Array<{ name: string; inputSchema?: { properties?: Record<string, { enum?: unknown[] }> };
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; openWorldHint?: boolean } }>;
}

// Privacy-Safe report.json (sole bridge from RAM-only `scan` → `inspect` / `init-config` / `blueprint`)
export interface ScanReport {
  schemaVersion: 1;
  generatedAt: string;
  source: "file" | "langfuse";
  summary: { tracesScanned: number; tracesClosed: number; tracesSkippedInFlight: number;
    clustersFound: number; unclusteredTraces: number; quarantinedTraces: number; truncationCount: number };
  toolsObserved: Array<{ canonicalToolKey: string; callCount: number; errorCount: number;
    totalBytes: number; p50Bytes: number; p95Bytes: number; p50Ms: number | null; p95Ms: number | null;
    policy: ToolPolicyEntry; advisoryHints: string[] }>;
  bloatHotspots: Array<{ canonicalToolKey: string; callSharePct: number; byteSharePct: number;
    p95Bytes: number; truncatedCalls: number }>;
  empiricalSecurityFindings: Array<{ kind: string; severity: "high" | "medium" | "low";
    canonicalToolKey: string; count: number; metadata: Record<string, string | number | boolean> }>;
  clusters: ClusterReport[];            // contains WorkflowNode[], slot bindings with 4-counters,
                                        // safe-literal/parameterized constants, enforcedTier, projectedUpside,
                                        // sanitized trace refs (opaque UUID/hex or trace_NN)
}
```

### 4.5 Strict POSIX `SimpleCommand` Lexer, Flag Allowlists & Path Confinement

1. **Shell Input Unwrapping:** Unwrap Claude `Bash({ command })`, Codex `shell_call.commands`, and pre-tokenized argv arrays including `["sh"|"bash", "-c"|"-lc", cmd]` into the exact same lexer + policy validator.
2. **Strict POSIX Lexer (Fixes CWE-78 / CWE-88):**
   - Tokenize with proper single-quote (`'...'`) and double-quote (`"..."`) handling.
   - **Inside double quotes (`"..."`), reject any unescaped `$` or `` ` ``** (POSIX executes `"$(...)"`, ``"`...`"``, and `"$VAR"` inside double quotes!).
   - **Outside quotes, reject** any metacharacter: `| > < & ; ( ) { } $ \` * ? [ ] ~ # ! \n \r` and ASCII control characters (`< 0x20`, `0x7f`).
   - **Reject** any leading `NAME=VALUE` environment assignment (`LD_PRELOAD=...`, `GIT_EXTERNAL_DIFF=...`), binary path (`./git`, `/tmp/git`), or wrapper (`env`, `xargs`, `sh`, `bash`).
3. **Strict Per-`(binary, subcommand)` Flag ALLOWLISTS (Zero Denylists; Strictly Advisory):**
   Any unrecognized flag sets `allowlistedReadOnly = false`. `allowlistedReadOnly: true` is **strictly advisory** (for Projected Upside and `init-config` hints) and **never sets `policy.verified = true`**.
   - **`git` (`status`, `diff`, `log`, `show`):** **Zero global flags permitted before `<subcommand>`** (bans `-c`, `--config-env`, `--exec-path`, `-C`, `--git-dir`, `--work-tree`). Allowlist only pure read flags per subcommand (e.g., `--short`, `--porcelain`, `--stat`, `--name-only`, `--oneline`, `-n`, `--max-count`, `--format`; excludes `--no-index`, `--output`, `-o`, `--ext-diff`, `--textconv`).
   - **`rg`:** Allowlist only pure search flags (`-i`, `-n`, `-l`, `-c`, `-F`, `-w`, `-e`, `-t`, `--type`, `-g`/`--glob`, `-m`/`--max-count`, `--json`, `-A`, `-B`, `-C`, `--files`, `--files-with-matches`; excludes `--pre`, `-f`/`--file`, `--ignore-file`, `--no-ignore`, `--hidden`, `-u`, `-L`, `-z`). All path args must pass workspace path confinement.
   - **`gh` (`pr view`, `pr list`, `issue view`, `issue list`):** Allowlist only headless read flags (`--json`, `--limit`, `--state`, `--label`, `--author`, `--assignee`, `--base`, `--head`, `--comments`, `-R`/`--repo` matching strict `^[a-zA-Z0-9._-]+/[a-zA-Z0-9._-]+$`: no URLs, no `--web`/`-w`, no `--hostname`); automatically tagged `advisoryTaintSource: true`.
   - **Explicitly banned from allowlist:** `jq` (removed due to `env`/`$ENV` secret dumping & `--rawfile`; empirically flagged when those appear!), `curl`, `wget`, `sh`, `bash`, `python`, `node`, `find`, `tar`, `rsync`, `awk`, `sed`, `psql`.
   - **`canonicalToolKey` safety:** For allowlisted CLI commands, `canonicalToolKey` is strictly `"cli:" + binary + (subcommand ? ":" + subcommandPath.join(":") : "")`: **never** includes positional args or flag values.
4. **Workspace Path-Confinement Audit (on `Read`, `Glob`, `Grep` & CLI path args):**
   Check raw paths before normalization and after resolution against `config.workspaceRoot` (or inferred workspace root), flagging:
   - Any `..` traversal segment (`path_traversal`),
   - Any `~` or absolute path resolving outside workspace root (`out_of_workspace_path`),
   - Any segment/filename matching sensitive credential/system patterns: `.env*`, `.ssh/`, `.aws/`, `.kube/`, `.docker/config.json`, `.config/gh/`, `.config/gcloud/`, `.netrc`, `.npmrc`, `.pgpass`, `.git-credentials`, `.git/config`, `terraform.tfstate*`, `id_rsa*`, `id_ed25519*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `/etc/`, `/proc/`, `/var/run/secrets/` (`sensitive_path_access`).

---

## 5. Analysis Engine, Empirical Security & Privacy Contract (v0.1)

### 5.1 Deterministic Analysis Pipeline Order

For each `agentScopeId`, stages execute in this exact order:

1. **Transient Retry Collapsing (`retries.ts`):**
   Within the same `agentScopeId` (same or immediately next turn), collapse `step[i]` into `step[j]` (`retryOfStepIndex = i`, chaining `i -> j -> k` to the surviving final attempt) **only when** `step[i].isError` AND `step[i].canonicalToolKey === step[j].canonicalToolKey` AND (`deepEqual(input_i, input_j)` OR `step[i].errorClass === "validation"`) while excluding `errorClass === "http_404" || errorClass === "enoent"` probes where arguments switch to a different fallback target. Sum dropped attempts into `retryWasteMs` and `retryWasteBytes`.
2. **Single-Tool Loop Lifting (`loops.ts`: `ForEach` BEFORE Integer `WhilePaginate`):**
   Both loop detectors require **all non-varying argument keys to be deep-equal** across iterations.
   - **First: `ForEach`:** Lift `M >= 2` consecutive calls (or same-turn parallel `parallelGroupId` batch, setting `observedParallel: true`) to the same `canonicalToolKey` whose varying argument draws distinct elements from an earlier producer's array leaf (`producer.items[*].field` or primitive `producer.ids[*]`).
   - **Second: `WhilePaginate`:** Lift `M >= 2` consecutive calls to the same `canonicalToolKey` where EITHER:
     - *(a) Opaque cursor strict advance:* `step[k].input[cursorArg] === step[k-1].output[nextCursorPath]` (supporting nested JSONPath) **AND** `step[k].input[cursorArg] !== step[k-1].input[cursorArg]` (eliminates polling loops like `status: "pending"`), OR
     - *(b) Monotonic integer pagination:* `cursorArg` matches `/^(page|offset|skip|start|cursor|token)$/i` with constant positive integer delta (allowing omitted page 1: `undefined -> 2 -> 3` or `0 -> 50 -> 100`).
     Expose lifted `WhilePaginate` outputs to downstream def-use as `pages[*]`.
   - *(Nested/interleaved loops like `ForEach`-inside-`WhilePaginate` emit an explicit `unfolded_nested_loop` diagnostic and defer to v0.1.1.)*
3. **Complete-Linkage Clustering (`cluster.ts`):**
   - Canonicalize every `Par` group by **lexicographically sorting** its member tokens so parallel completion order never splits identical workflows.
   - Compute normalized weighted Levenshtein distance over collapsed skeletons (`T` vs `T+` substitution cost `= 0.25`; all other substitutions `= 1.0`, indel `= 1.0`, normalized by `max(lenA, lenB)`).
   - Run **complete-linkage hierarchical clustering** with deterministic `traceId` tie-breaking and default threshold `<= 0.35` (`--cluster-threshold`). Generate deterministic `clusterId = "c_" + sha256(canonicalSkeleton).slice(0, 8)`.
4. **Medoid Alignment (`WorkflowSlot`s):**
   - Pick the cluster medoid trace (minimum sum of distances to cluster peers, tie-break by `traceId`).
   - Align every trace in the cluster to the medoid via weighted Needleman-Wunsch, assigning each aligned position a stable `slotId`.
5. **Outlier Quarantine (Post-Alignment, Pre-Def-Use: Always Security-Scanned!):**
   - Flag a trace as `anomalous_outlier_trace` if it introduces a tool or adjacent transition with `support < 0.10 || (clusterSize >= 5 && count === 1 && hasUnseenTool)`.
   - **Critical rule:** Quarantined traces are **ALWAYS scanned by `security.ts`** (so rare exfiltration/attack runs are never hidden!), and excluded **only** from positive workflow/blueprint/contract inference.
6. **Post-Clustering 1-vs-N Loop Unification:**
   - On non-quarantined traces, if sibling traces in a cluster establish `WhilePaginate(T)` or `ForEach(T)` at `slotId`, upgrade aligned 1-page / 1-item `Call(T)` instances to `minPages = 1` / `minItems = 1` when their envelope/array schema matches.
7. **4-Counter Def-Use Provenance Mining (`defuse.ts`):**
   - Runs on non-quarantined, aligned slots.

### 5.2 4-Counter Provenance Soundness, Precedence & Ordering Barriers

Extract recursive consumer leaf argument paths (max depth `6`) + `cliInvocation.extractedArgs` (skipping steps with `responsePairingAmbiguous: true`). For every candidate binding on consumer slot `S`, count across non-quarantined cluster traces where `S` executed with `!S.isError`:
`{ verified, skippedTruncated, missingStep, contradicted }`.

- **Unconditional `deterministic`:** **`missingStep === 0`** `&& contradicted === 0 && verified >= minRuns && verified / (verified + skippedTruncated) >= 0.8`.
- **Conditional / Near-Deterministic (`guarded_deterministic`):** `(missingStep > 0 || contradicted > 0) && verified >= minRuns && verified / (verified + skippedTruncated + contradicted) >= 0.8`: surfaced explicitly in `inspect` & `BLUEPRINT.md` with sanitized minority trace refs (`trace_07`) so engineers see exact edge cases.
- **Same 4-counter threshold applies to `selected_from_list`** (`missingStep === 0 && contradicted === 0 && verified >= minRuns && verified / (verified + skippedTruncated) >= 0.8`).

**Binding Precedence & Low-Entropy Guard:**
- **When consumer arg varies (`distinctValues >= 2`):**
  1. `run_input` (concrete JSONPath in `rootInput`, or `"$"` when `rootInput` is a plain string),
  2. `copied_output` (earliest non-tainted upstream producer concrete JSONPath; no unanchored `[*]` unless bound to an enclosing `ForEach` iterator; skip low-entropy `boolean`/`null`/`""` matches unless leaf key names match),
  3. `selected_from_list` (`consumerArg ∈ producer.items[i].field` across runs where index `i` varies → causal edge + closed-set `z.enum(fetchedIds)` selector, never `copied_output`),
  4. `residual_llm`.
- **When consumer arg is invariant (`distinctValues === 1`):**
  1. `run_input` (only if leaf key names match or string length `>= 4`),
  2. `constant` (gated by Strict Safe-Literal Allowlist in §5.4; non-safe constants map to shared `${CONST_<KEY>_<N>}` symbols keyed by ephemeral HMAC so reused constants across steps share one placeholder).

**Conservative Ordering Barriers (v0.1):**
- **Optional Step Barrier:** Any optional step `B` running in `<100%` of non-quarantined traces is **never hoisted above the latest preceding variable step or latest preceding LLM turn**; in v0.1, optional steps remain ordered after all preceding steps (`runs in k/N traces`).
- **Write Barrier:** Never reorder any step across a `sideEffect !== "read_only"` or `verified !== true` step.

### 5.3 Empirical Security Checks, Hard Tiers & Latency Formulas

1. **Zero-Config Empirical Findings (Run on ALL Traces, Including Quarantined Outliers):**
   - `private_ip_or_special_url` / `observed_multi_origin_url`: Parse URL strings via WHATWG `URL`; flag non-`http(s):` schemes (`file:`, `gopher:`, `ftp:`), embedded credentials (`url.username || url.password`), `localhost`, `metadata.google.internal`, and full special-use CIDRs (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, `0.0.0.0/8`, `127.0.0.0/8`, `169.254.0.0/16`, `::1`, `fc00::/7`, `fe80::/10`, `::ffff:0:0/96`), plus tools contacting `>= 2` distinct origins.
   - `sensitive_path_access` / `out_of_workspace_path` / `path_traversal` (§4.5).
   - `non_simple_shell` & `jq_env_or_file_access` (`jq` invoking `env`/`$ENV`/`--rawfile`/`--slurpfile`/`--argfile`/`-f`/`-L`).
   - `dangerous_shell`: a command, also inside a joined one, that deletes a system or home folder, overwrites a disk, stops the machine, runs code it just downloaded or decoded, or opens a shell to another computer. Variables, files and code strings that the same command sets are followed.
   - A tool counts as a shell by its name (`bash`, `run_command`) or because its input reads as a command. A name that only ends in `execute` isn't enough. An address inside a sentence is not a connection. The exception is a cloud metadata address given to a tool that connects to addresses.
   - `protect --accept-call TOOL=KIND` accepts `shell-operators`, `localhost`, `private-network` or `parent-path` for one tool. It is saved as `tools[TOOL].acceptedCalls` in the contract, honoured only from there, and shown in the preview and in every check result. `dangerous_shell`, `sensitive_path_access`, metadata addresses, secrets and unrecorded commands can't be accepted.
   - `secret_or_pii_flow`: High-confidence secret/token/email regex detectors firing across a producer output → downstream consumer input edge.
   - `retry_after_error_unverified`: Repeated calls after error on tools without `verified: true && sideEffect === "read_only"`.
   - `anomalous_outlier_trace` (§5.1).
2. **Config-Backed Policy Checks (`habaki.config.json`):**
   - `habaki init-config --from-report report.json --out habaki.config.json` scaffolds only observed tools with `"verified": false` + advisory hints.
   - When configured, enforces `sideEffect`, `allowedOrigins`, `taintSource`, and `trustedBindingArgs` (every listed arg MUST have `run_input` or explicitly allowlisted `constant` provenance: fails on `copied_output` from tainted tools, `selected_from_list`, or `residual_llm`).
3. **Exact Enforced Readiness Tier Predicates:**
   - **`not_compilable`**: `< minRuns` non-quarantined traces OR `0` deterministic bindings/steps across cluster.
   - **`manual_guards_required`**: `>= 1` step has `sideEffect !== "read_only"` OR `verified !== true` OR `>= 1` `guarded_deterministic` binding OR `>= 1` high-severity security finding.
   - **`auto_compilable_read_only`**: All steps have `verified === true && sideEffect === "read_only"`, `0` `residual_llm` / `selected_from_list` / `guarded_deterministic` bindings, and `0` high-severity security findings.
   - **`read_fastpath_with_micro_decide`**: All steps have `verified === true && sideEffect === "read_only"`, `>= 1` deterministic read step, `>= 1` bounded `selected_from_list` or `residual_llm` hop, and `0` high-severity security findings.
4. **Latency & Projected Upside Formulas:**
   - Compute per-slot `p50Ms` / `p95Ms` across spans with `durationMs !== null` (reporting `% span-timed` vs. `estimated` / `unknown` coverage explicitly).
   - `toolCriticalPathMs` = longest weighted path in the dependency DAG; report `llmTurnOverheadMs = median(trace.durationMs) - sum(step.durationMs)` separately.
   - **Projected Parallelization Upside (Day-1 Zero-Config):** Recomputes `toolCriticalPathMs` relaxing **only** `sideEffect === "unknown"` barriers on tools that have **zero** empirical security findings: showing exact projected latency gain on Day 1 while keeping the Enforced Tier strictly default-closed.

### 5.4 Artifact Emission Privacy Contract 

Applies uniformly to **`report.json`, `BLUEPRINT.md`, `contracts.schema.json`, `habaki.config.json`, and terminal output**:

1. **Ephemeral-Key `HMAC-SHA256`:** Fresh random 256-bit key generated in memory per `scan` (zero unsalted `sha256` over trace values).
2. **Strict Safe-Literal ALLOWLIST (Replaces Denylist):** A 100%-constant value may emit verbatim **only if** it is:
   - *(a)* a `boolean` or `null`,
   - *(b)* an integer strictly in `[-100, 1000]`,
   - *(c)* a bare boolean CLI flag from §4.5's static per-binary flag allowlist (zero `=value` suffixes),
   - *(d)* a value present in `--mcp-catalog`'s JSON Schema `enum` OR in a tiny static closed protocol/sort/state vocabulary (`open|closed|all|asc|desc|json|text|active|archived|draft|merged|pending|hour|day|week`), OR
   - *(e)* explicitly allowlisted in `habaki.config.json`'s `safeLiterals`.
   **Every other constant string** (company slugs, repo names, Slack channel IDs, emails, URLs, UUIDs, phone numbers) becomes `${CONST_<ARG>_<N>}` keyed by ephemeral HMAC!
3. **JSONPath Property Key Gate:** Apply a strict identifier predicate (`^[a-zA-Z_][a-zA-Z0-9_]{0,31}$`, invariant across runs, failing PII/ID detectors) to **every JSONPath segment**; dynamic map keys (emails, user IDs, channel IDs) collapse to `[*]` or `[${CONST_KEY_N}]`. "Invariant across runs" means at least two runs reached the object and every one had the key. Keys made only of generic API words, and keys declared in `--mcp-catalog`, `trustedBindingArgs` or `safeLiterals`, are kept without it. See [docs/redaction.md](./docs/redaction.md).
4. **Metadata Field Redaction Rules:**
   - **Never emit raw `errorMessage`:** emit only `errorClass` enum.
   - **Never emit `cliInvocation.extractedArgs` or flag values verbatim:** route through the Safe-Literal / parameterization gate.
   - **Never emit raw `traceId`, `trace.name`, or `tags` into `BLUEPRINT.md` or `contracts.schema.json`:** use ephemeral pseudonyms (`trace_01`). The one exception is the `case:` tag, under the case-name rule below. In `report.json`, emit raw `traceId` only if strictly opaque UUID/hex (`^[0-9a-fA-F-]{16,64}$`) or via explicit `--include-trace-ids`.
   - **Case names (added later):** results name a run by its one `case:` tag, compared in lower case. A name is shown only if every word is in a fixed list of everyday test words, with at most three digits (two beside one letter or a word such as `customer`), a single letter only where it reads as a label and not as an initial, or if it is `t1` to `t999999`. Any other name is written as `Hidden case N`, its place among the file's hidden names in code point order. That label is the same for the same set of cases and reveals nothing. A hash is not used, because anyone who guesses a name could compute it. `showCaseNames: true` in the contract shows the rest, except names with an email address, `@`, a detected secret or personal detail, or more than six digits. The baseline holds the shown names, and only run counts for hidden ones. `--baseline` compares cases by the digest of tag and input. A hidden name without an input gets no digest, because the digest would confirm a guess, and is reported as not compared. A baseline name that would be shown today and is gone always fails, whatever else can't be compared. Only text output to a person's own terminal may say which name is behind a hidden label. A terminal that a CI service provides doesn't count.
   - **Never emit raw URLs, raw hostnames, full file paths, or secret/PII snippets in security findings:** emit CIDR/IP class (`imds_169_254`, `rfc1918_10`, `ipv6_ula`), pseudonymized origins (`origin_01`, `origin_02` + distinct count), path-rule category (`dotenv`, `ssh_key`, `out_of_workspace_path`), and `secret_or_pii_flow` detector kind + `(producerSlot -> consumerSlot.argPath)` pointers only.

---

## 6. v0.1.1 CI Contract Gate & v0.2 Fast-Path Options

### 6.1 `habaki check` & Consumer-Path `contracts.schema.json` (v0.1.1: Week 3)

- **Zero Raw Values in Git:** Only structural metadata, consumer-referenced JSONPaths, and explicit user-defined static `selector` (never raw trace names/PII).
- **Hard Invariants (CI Fail):**
  1. Write implication: `tool(W) => requiredRead(R) preceded W && !R.isError` (with correlated key check when `copied_output` bound them),
  2. Policy violations (`habaki.config.json`: unapproved tool, disallowed origin, `trustedBindingArgs` violation),
  3. Non-error exact-repeat loop violation (allows `<= N` transient `isError` retries). A lookup may run twice and be retried twice after an error. Unless its policy is verified, the second reply must be the same if the call started before the required action finished. A tool that only asks for approval by its name (`asksForApproval`) and has an entry in `stepReplies`, or that the contract marks `safeToRetry`, may be retried twice after an error too, but never the required action,
  4. Parallel-order invariance (ignores completion order inside `Par`),
  5. **Consumer-referenced JSONPaths only** (separated for `!isError` vs. `isError` outputs, empty-array tolerant).
- **Required action (added later, with `protect`):** the named write must be called exactly once, with the looked-up ID and a reply that confirms it. A confirmation is a true or false field, a status word, an ID or similar value (`successPresent`), the value of an argument that the reply shows (`successArg`), or the wording that the good runs share (`successText`). A value that proves nothing isn't accepted without asking: a status that the lookup had already returned for that record, `open`, or an ID that was sent. 0 is never a success in a count, and in a field for a code only a success code is. If the rest of the reply reports an error, a failed status or that nothing changed, the result is unverified (`outcome_ack_unknown`), unless the good runs had the same (`acceptDespite`). Text is never accepted only because it is there: an error message is text too, so Habaki either checks the wording, or says that it can't tell. It doesn't rely on a list of words that mean failure. Every request counts, whatever its error, because a timeout or an unclear error may still have gone through. The one exception is explicit: a rule may name a reply field (`refusedPath`, `refusedEquals`) that the user's own code sets when it turns a call down before running it. Habaki never infers a refusal from an error's text or status. A marked reply still counts if it is incomplete, also confirms success, or reports a timeout, a lost connection or a 5xx error. The report says how many calls were left out, and how many of those came after the write had worked.
- **Which record the write names (added later):** every rule between one write and one lookup tool is judged against the same lookup, so an ID and an amount can't come from two records. A match with the latest completed lookup succeeds, with the exception below. A match with an older one succeeds when the run's input picks out that lookup or the rule sets `allowOlderLookup`, and is otherwise unverified (`outcome_read_older`), which blocks even with `--allow-unverified`. The input picks out a lookup when it holds the matched ID (`correlatedRootInputPath`), as long as no newer lookup fits the input equally well, or when every value that sets the lookup's request apart from the others is a field of the input. Repeating a lookup with the same arguments replaces the older reply. A match with the latest lookup is also unverified (`outcome_read_other`, blocking in the same way) when the input holds an argument value of another lookup and not the value that the used lookup had for the same argument. It succeeds after all when the requested record itself holds the ID that was sent, or returned no such ID and names the record looked up next.
- **Good runs without the action (added later):** when some training runs never call the tool that at least three others acted with, and no call failed in them, `protect` refuses with `skipped_action` and the fit check says `needs_flags`. Habaki doesn't decide whether those runs were right, because a run that skipped the action by mistake leaves the same trace. In a terminal `protect` names the runs and offers tags that split them, with Cancel as the default, as in every question of the guided review. Runs that make no tool call count too. A reply that reports an error is mentioned, because the agent may have stopped for that reason. An offered choice always covers every run: each one must act or must never act.
- **Which tool a failure names (added later):** a rule can copy values into more than one tool. A failure names the tool and the field that got the wrong value, not the required action. `outcomes` counts the required action only, so a run that did it and broke another rule is counted apart in `outcomes.brokeOtherRules`, and every report that shows the counts shows that one too.
- **Where the ID came from (added later):** when a lookup's request already held the ID that the rule reads from its reply, the match proves nothing. The ID must then also be in the run's input, in the system prompt or a user's message that the model got before it first used the ID, or in an earlier reply of a call that wasn't given it, as a field or as text. The model's own messages don't count. If it isn't, the result is unverified (`outcome_id_unseen`), which blocks even with `--allow-unverified`, unless the rule sets `allowUnseenValue`. `protect` sets that when the training runs don't show the source either, or when the value is one that an agent works out itself, such as a date or a city, and the preview and self-check then say that a made-up value passes. If the input or an earlier reply can't be read, the result is `outcome_evidence_unavailable`. A reply that reports an error and holds nothing about the record except the ID is a failed lookup, unless good runs acted on such replies (`allowErrorReply`).
- **Which call is the action (added later):** `protect` settles this first, and only by tool names and the config. A lookup is never a candidate unless `--require-outcome` names it or the config marks it as mutating, whatever its reply says. If only lookups are left, `protect` refuses (`only_lookups`). The names sort the rest into four roles (`toolRole`): tools that act, tools that report on the work, such as messages, notes and ticket updates, tools that only read or work something out, and unclear names, such as `call_api`, `process_order` or a name in another language. A tool that acts is taken before one that reports, and that before one that reads. Two tools of the same role are a question (`ambiguous_target`), and so is an unclear one beside a tool that acts or reports. The preview says that the name decided, lists the others as not required and gives the flag that corrects the choice. A message beside a tool that may be the action and can't be checked is a question too, unless the message needs a value that this tool returned.
- **Which arguments are checked (added later):** every argument of the action that equals a lookup field in all training runs is in the rule, and also a field of the run's input if that holds the value too. An ID or a single word that only the input holds becomes a rule with `correlatedRootInputPath` and no `correlatedSourcePath`: the argument must equal the input field, and the lookup only has to finish first. A contract with such a rule has `schemaVersion` 3, because older versions would skip the comparison without a word. They refuse version 3. So an ID that moves from a sentence into a field never makes a rule weaker. Numbers and sentences from the input, and numbers found only somewhere in a list, are left out. An added value that isn't an ID is dropped when a held-back run contradicts it. An amount of money that only the input holds gets such a rule with `atMost`: both field names have to say that it is an amount (`amount`, `total`, `subtotal`, `price`, `fee`), and the argument may be smaller than the input field, but not larger than that amount rounded up to a whole number. The preview names every copied argument that the rule leaves out, and every ID that has no source. `--required-arg` only chooses which argument is called the ID.
- **Tools that make what the action uses (added later):** an agent may call `create_invoice` and then `send_invoice`, so the customer is only in the first call. `protect` goes back from the action and collects every tool, other than a lookup, whose reply in all training runs first showed a value that a later needed call sends. A value is new if it isn't in the call's own request, the run's input or an earlier reply. The name gives each tool a role (`preparingRole`). One that makes a record gets an entry in `preparingSteps` with `once`, unless a good run, held-back ones included, made several. One that only prepares, such as a preview, a quote or an update, gets an entry without it: it may run again, and only calls whose result a later step uses are judged, or the last one if none is. A tool that writes a text, such as `draft_reply`, and one that returns what is there, such as `get_or_create_cart`, only prepare. If a run made several calls, an argument is compared if it was the same in all of them. Of the calls that add to one record, such as `add_to_cart`, one has to match. An unclear name gets no entry unless the config marks the tool as mutating, because a correct agent may ask a lookup in another way, and the preview names the tool. Arguments of these tools follow the same rules as the action's: those copied from a lookup are in `writePreconditions`, and IDs and single words that only the input holds are in `inputArguments`. Amounts follow the `atMost` rule, and other numbers from the input aren't compared. The preview names them, and lists with several entries. A call whose reply has no new value made nothing and isn't judged. It may be repeated twice, unless its reply mentions a timeout, a lost connection or a server error. The failures use the existing codes (`outcome_duplicate`, `outcome_argument_missing`, `write_precondition_missing`, `write_precondition_uncorrelated`) and name the tool. A contract with `preparingSteps` has `schemaVersion` 3. If a file with a lower version takes such a tool for the lookup, `check` keeps its old result and adds the warning `first_step_unchecked`.
- **What earlier steps replied (added later):** `protect` learns which fields said yes in every good run, in the replies that the action depends on, and saves them in `stepReplies`. A tool that does something answers for itself, so a no such as `"status": "denied"` or `"ok": false` followed by the action is a failure (`outcome_step_refused`). An answer that Habaki can't read is "can't tell" (`outcome_step_unclear`), also with `--allow-unverified`. Of several calls, the newest one that the action could have used decides. If a good run asked several times and an argument such as `role` tells the calls apart, it is saved as `each`, and every value of it needs its own yes. If an argument of the action always came from the call with the same value, that is saved in `sends`. The rule then goes by that call and not by the latest one, and if the argument is named after the value, an ID from any other call fails. Otherwise it has to be from one of the calls, and not the same as another one in `sends`. A run that never made the call for such a value fails. An amount that was the same in the approval and in the action is saved in `amounts`, and the action may send less than that but not more. A step that ended in an error said no. Of a lookup only `ok` and `success` count, unless its name says that it looks up a decision or checks something. The preview names what can't be judged.
- **Values in another form (added later):** all comparisons between an argument, a lookup's reply and the input go through `compareValues` in `src/analyze/notation.ts`, which answers same, different or unclear. Same is only for forms that can't mean two things: spaces in a phone number, capitals in an email address, one moment in two time zones, `49.5` and `"49.50"` in a field for an amount. Unclear is for a pair that may be one value or two, such as a time with and without a zone, an ID with and without a prefix, or `0123` and `123`. It is unverified (`outcome_value_unclear`), blocks even with `--allow-unverified`, and the message names both forms without the values. When every argument that doesn't match is unclear, the result is unverified. If one of them is different, the run fails. `protect` learns only from pairs that are the same. A form that is unclear in the training runs makes it refuse (`unclear_notation`) if no other argument can serve as the ID, and otherwise the preview names the field as not checked.
- **Lookups that leave the ID out (added later):** when no lookup returned any argument of the action, but in every training run a finished lookup was asked for the same value that the action sends, and a field of the run's input holds it, the rule has `sameRequest`. The argument must then equal the input field, and a finished lookup must have been asked for that value before the action. The contract has `schemaVersion` 3.
- **Left-out arguments (added later):** when the call was recorded in full and an argument that the rule checks is empty or missing, the result is a failure (`outcome_argument_missing`) that names the tool and the field, also for tools other than the action. "Can't tell" stays for evidence that the recording lacks: a redacted or `null` value, a missing input field, or missing times.
- **Which lookup the rule names (added later):** when several lookups return the ID, `protect` takes the first one that returned a single record. A list is used only when no single record holds the ID, or when the opened record doesn't fit every good run, held-back ones included. An ID that the input also names adds a check against the input and doesn't change which lookup is used. Position in the list never matters. A lookup isn't an action: a rule that copies a value into one is satisfied by any completed lookup in the run that returned the value.
- **Pages (added later):** when the ID comes from a list, calls to one lookup whose requests differ only in page, limit or cursor are judged as one lookup.
- **Lists in the write (added later):** a list with one entry is read as that entry, for the ID and for a list of one object. A list with several entries can't be learned (`list_argument`), and fails the check (`outcome_argument_missing`).
- **What counts as a lookup (added later):** a tool with a verified read-only policy, or one whose name reads as a lookup (`isLookupName`), except the required action. A policy given to `check` applies to a rule that was saved without it.
- **Soft Drift Warnings:** Byte ceiling regressions (`ceil(p95 * 1.5)` configurable headroom) and newly observed optional fields.

### 6.2 v0.2 Fast-Path Execution Boundaries (Strictly Gated on Gates 1 & 2)

> **Status:** `habaki serve` and `habaki compile` were dropped. `habaki blueprint` generates TypeScript, Python and MCP code with page, item and cursor limits. The rest of this section was not built.

The plan was to build this **only if** Gate 2 proved automated execution better than `BLUEPRINT.md` + Claude Code:
- **Target A: Single-Tenant Headless CLI Composite MCP Fast-Path (`habaki serve`):**
  - Restricted strictly to single-tenant / static-credential CLI harnesses on `auto_compilable_read_only` & `read_fastpath_with_micro_decide` plans (never multi-tenant OAuth).
  - **Hard Proxy Tool Allowlist:** Refuses to proxy or pass through any tool without `verified: true && sideEffect === "read_only"` (even on bailout).
  - **Strict Subprocess Env Isolation:** Explicit per-server env allowlist for spawned stdio MCP child processes (never inherit `process.env` or `--decide-provider` LLM keys).
  - **Loop DoS Protection:** `seenCursors` set (catches multi-step cycles `A → B → A`) + hard `maxPages`, `maxItems`, concurrency, and timeout ceilings + MCP `notifications/progress` keepalives.
- **Target B: Pure-TS Generation-Gap Codegen (`habaki compile`) + Phase-Typed `withBailout`:**
  - Generation-gap split (`<slug>.plan.generated.ts` machine-owned + `<slug>.workflow.ts` human-owned).
  - Type-enforced `ReadPhase` → `DecidePhase` → `WritePhase` (`Promise.allSettled` + `AbortController` on reads; Write-Ahead `JournalStore` persisting `pending` intent *before* dispatch with hashed idempotency keys; **unconditional prohibition of automatic LLM bailout once `WritePhase` begins**; 3-way `CleanBailout` / `PartialExecutionError` / `OutcomeUnknownError`; `mode: "live" | "dry_run" | "shadow"`; bounded/framed bailout handoff; Tier-1 `$0` synthetic + Tier-2 `--live-decide` verification).

---

## 7. CLI Surface & Repository Layout (v0.1 Locked Scope)

> **Status:** this is the first version's scope. Many commands were added later. `habaki --help` lists them. `init-config` is now `init`. The layout below is out of date.

### v0.1 CLI Commands (Weeks 1-2)

```bash
# 1. Read-only, RAM-only X-Ray (offline file or HTTPS Langfuse API)
habaki scan --file ./traces.json [--min-runs 3] [--cluster-threshold 0.35] [--config ./habaki.config.json] [--mcp-catalog ./mcp-tools.json] [--out report.json]
habaki scan --langfuse [--tags routine] [--since 14d] [--limit 100] [--include-trace-ids] [--out report.json]

# 2. Scaffold minimal habaki.config.json containing only observed tools (verified: false)
habaki init-config --from-report report.json --out habaki.config.json

# 3. Inspect cluster workflow IR, 4-counter bindings, bloat & empirical security audit
habaki inspect <cluster-id> --report report.json

# 4. Emit safe-literal BLUEPRINT.md (<dir>/BLUEPRINT.md unless --out ends in .md)
habaki blueprint <cluster-id> --report report.json --out ./blueprints/<slug>
```

### Repository Layout (`<repo-root>`)

```text
habaki/
├── package.json
├── tsconfig.json
├── SPEC.md
├── src/
│   ├── cli.ts                      # scan, inspect, init-config, blueprint
│   ├── config.ts                   # HabakiConfig & McpCatalog Zod schemas + loader
│   ├── ir/
│   │   ├── trace.ts                # NormalizedTrace, NormalizedStep, ErrorClass, ToolPolicyEntry
│   │   └── workflow.ts             # WorkflowNode, WorkflowSlot, ScanReport
│   ├── ingest/
│   │   ├── langfuse.ts             # Read-only two-phase fetcher (v2 cursor + v3 fallback, HTTPS, redirect:error)
│   │   ├── file.ts                 # Zero-socket loader (Langfuse JSON/JSONL, v2 observations, OTLP JSON)
│   │   ├── normalizer.ts           # Anthropic / Gemini / OpenAI Chat & Responses / OTel GenAI / TOOL + tree dedup
│   │   └── posix-lexer.ts          # Strict POSIX SimpleCommand lexer (double-quote safe) + flag allowlists
│   ├── analyze/
│   │   ├── retries.ts              # Transient retry collapsing (per agentScopeId, preserving 404/ENOENT probes)
│   │   ├── loops.ts                # Single-tool ForEach → WhilePaginate lifting
│   │   ├── cluster.ts              # Canonical Par sort + complete-linkage clustering + medoid Needleman-Wunsch MSA
│   │   ├── bloat.ts                # Byte hotspots, truncation stats, non-error repeat loops, critical-path latency
│   │   ├── defuse.ts               # 4-counter provenance (missingStep===0) + selected_from_list + precedence
│   │   ├── security.ts             # Empirical URL/path/jq/secret/outlier checks + config policy + tier predicates
│   │   └── redact.ts               # Ephemeral HMAC-SHA256 + Strict Safe-Literal Allowlist + JSONPath key gate
│   └── emit/
│       ├── report.ts               # Terminal summary + privacy-safe ScanReport emitter
│       ├── init-config.ts          # Minimal habaki.config.json scaffolder
│       └── blueprint.ts            # Safe-literal, language-agnostic BLUEPRINT.md
└── test/
    ├── fixtures/                   # Claude CLI / Vertex Gemini / Codex Responses / OTel GenAI + MCP traces
    └── *.test.ts
```

---

## 8. Order of Work & Validation Gates

> **Status:** the code in this plan was built. No outside team has taken part, so neither gate has been met. The team beta was built before Gate 2, by a decision on 22 December 2026.

**First stage (`scan`, `inspect`, `init-config`, `blueprint`):** the scope above, with fixtures for Anthropic, Vertex Gemini (including parallel turns without IDs), the Codex Responses API, OpenTelemetry GenAI JSON and Langfuse v2 and v3, and for truncation, polling versus pagination, shell quoting, paths, private addresses and redaction.

**Gate 1, before relying on the analysis:** run `scan` and `blueprint` on traces from at least five outside teams, in at least two programming languages, and check by hand that:

1. at least 95% of steps are rebuilt and deduplicated correctly,
2. at least 90% of the links between a value and where it came from are right, and
3. at least three of the five teams act on a finding within a week.

If Langfuse data turned out to differ too much between teams, the plan was to support only OpenTelemetry's GenAI conventions and explicit tool spans. `habaki check` was to follow in the same stage.

**Gate 2, before building anything that runs a workflow:** see at least two outside teams use `habaki check` in CI, and learn whether a shared server would help them. Then compare generated code with a coding agent working from `BLUEPRINT.md` on three real workflows. Generated code had to be clearly better, with less than half the latency, fewer than 10% of runs handed back to the agent and at least 95% matching results. If it wasn't, the idea was to be dropped.
