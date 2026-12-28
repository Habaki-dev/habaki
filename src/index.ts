/**
 * The public API of `habaki`.
 *
 * Everything exported here is supported under semantic versioning. Anything else in the package
 * is internal: it can't be imported by package name and can change in any release.
 * `test/sdk-package.test.ts` pins this list, so adding or removing a name is a deliberate change.
 */

// Record runs in a test, then check them against an approved contract.
export { assertContract, createTraceRecorder, HabakiContractError } from "./sdk/recorder.js";
export type {
  AssertContractOptions,
  AssertContractResult,
  FinishCaseOptions,
  ToolCallOptions,
  TraceCaseHandle,
  TraceCaseOptions,
  TraceCaseUsage,
  TraceInput,
  TraceRecorder,
  TraceRecorderOptions,
} from "./sdk/recorder.js";

// Lose the reply of an action on purpose, and check what the agent does next.
export { drill, HabakiDrillError, pretend } from "./drill/run.js";
export type { DrillArgs, DrillOptions, DrillTools, PretendTool } from "./drill/run.js";
export type { DrillCaseResult, DrillFault, DrillResult, DrillStatus } from "./drill/judge.js";

// Learn a contract in memory from known-good runs.
export { ReviewError, reviewWorkflow } from "./protect/review.js";
export type { Choices as ReviewChoices, ReviewCode, ReviewTraceInput } from "./protect/review.js";

// Load a habaki.config.json by path, to apply the same settings as the CLI.
export { emptyConfig, loadHabakiConfig } from "./config.js";
export type { HabakiConfig } from "./config.js";

// Call MCP servers from the TypeScript that `habaki blueprint` generates.
export {
  createMcpHttpClient,
  createMcpStdioClient,
  createMultiServerMcpRuntime,
} from "./runtime/mcp-client.js";
export type {
  McpClientConnection,
  McpHttpClientOptions,
  McpListedTool,
  McpStdioClientOptions,
  MultiServerMcpRuntime,
  MultiServerMcpRuntimeOptions,
  ToolRuntime,
} from "./runtime/mcp-client.js";

// Data that the functions above accept and return.
export type { BehavioralContractFile, CheckCaseDetail, CheckReport } from "./ir/contract.js";
export type { NormalizedTrace } from "./ir/trace.js";
export type { RawObservation, RawTraceBundle } from "./ingest/normalizer.js";
