import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import {
  compileClusterBlueprintBundle,
  writeBlueprintBundle,
  type CompiledWorkflowManifest,
} from "../src/emit/compile.js";
import { readScanReport } from "../src/emit/report.js";
import type { ClusterReport, ScanReport } from "../src/ir/workflow.js";
import { handleMcpRequest } from "../src/mcp/server.js";

const execFileAsync = promisify(execFile);
const tmpDirs: string[] = [];

afterEach(async () => {
  while (tmpDirs.length > 0) {
    await rm(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function makeRichTestCluster(): { cluster: ClusterReport; report: ScanReport } {
  const cluster: ClusterReport = {
    clusterId: "c_rich1234",
    canonicalSkeleton: [
      "par(fetch_repo_meta,list_open_prs)",
      "fetch_pr_checks*",
      "post_status_comment",
    ],
    agentScopeId: "root",
    traceCount: 4,
    nonQuarantinedCount: 4,
    quarantinedCount: 0,
    traceRefs: ["trace_01", "trace_02", "trace_03", "trace_04"],
    quarantinedTraceRefs: [],
    enforcedTier: "manual_guards_required",
    tierReasons: ["1 unverified_or_mutating_slot(s)"],
    workflow: [],
    slots: [
      {
        slotId: "slot_1",
        node: {
          kind: "Call",
          slotId: "slot_1",
          toolKey: "fetch_repo_meta",
          supportCount: 4,
          clusterSize: 4,
        },
        canonicalToolKey: "fetch_repo_meta",
        supportCount: 4,
        clusterSize: 4,
        isOptional: false,
        p50Ms: 120,
        p95Ms: 180,
        p50Bytes: 400,
        p95Bytes: 512,
        timingCoverage: { span: 4, estimate: 0, unknown: 0 },
        policy: { sideEffect: "read_only", verified: true },
        bindings: [
          {
            argPath: "repo",
            kind: "run_input",
            status: "deterministic",
            counters: { verified: 4, skippedTruncated: 0, missingStep: 0, contradicted: 0 },
            sourcePath: "$.repo",
          },
          {
            argPath: "org",
            kind: "constant",
            status: "deterministic",
            counters: { verified: 4, skippedTruncated: 0, missingStep: 0, contradicted: 0 },
            constantPlaceholder: "${CONST_ORG_1}",
          },
        ],
        dependsOnSlotIds: [],
      },
      {
        slotId: "slot_2",
        node: {
          kind: "WhilePaginate",
          slotId: "slot_2",
          toolKey: "list_open_prs",
          cursorArg: "cursor",
          mode: "cursor",
          nextCursorPath: "$.next_cursor",
          minPages: 1,
          medianPages: 2,
          maxPages: 3,
        },
        canonicalToolKey: "list_open_prs",
        supportCount: 4,
        clusterSize: 4,
        isOptional: false,
        p50Ms: 250,
        p95Ms: 400,
        p50Bytes: 1200,
        p95Bytes: 2400,
        timingCoverage: { span: 4, estimate: 0, unknown: 0 },
        policy: { sideEffect: "read_only", verified: true },
        bindings: [
          {
            argPath: "repo",
            kind: "run_input",
            status: "deterministic",
            counters: { verified: 4, skippedTruncated: 0, missingStep: 0, contradicted: 0 },
            sourcePath: "$.repo",
          },
          {
            argPath: "state",
            kind: "constant",
            status: "deterministic",
            counters: { verified: 4, skippedTruncated: 0, missingStep: 0, contradicted: 0 },
            literalValue: "open",
          },
        ],
        dependsOnSlotIds: [],
      },
      {
        slotId: "slot_3",
        node: {
          kind: "ForEach",
          slotId: "slot_3",
          toolKey: "fetch_pr_checks",
          itemArgPath: "pr_id",
          sourceSlotId: "slot_2",
          sourceArrayPath: "$[*].items[*].id",
          observedParallel: true,
          minItems: 1,
          medianItems: 2,
          maxItems: 4,
        },
        canonicalToolKey: "fetch_pr_checks",
        supportCount: 4,
        clusterSize: 4,
        isOptional: false,
        p50Ms: 180,
        p95Ms: 300,
        p50Bytes: 600,
        p95Bytes: 900,
        timingCoverage: { span: 4, estimate: 0, unknown: 0 },
        policy: { sideEffect: "read_only", verified: true },
        bindings: [
          {
            argPath: "default_branch",
            kind: "copied_output",
            status: "deterministic",
            counters: { verified: 4, skippedTruncated: 0, missingStep: 0, contradicted: 0 },
            sourceSlotId: "slot_1",
            sourcePath: "$.defaultBranch",
          },
        ],
        dependsOnSlotIds: ["slot_1", "slot_2"],
      },
      {
        slotId: "slot_4",
        node: {
          kind: "Call",
          slotId: "slot_4",
          toolKey: "post_status_comment",
          supportCount: 4,
          clusterSize: 4,
        },
        canonicalToolKey: "post_status_comment",
        supportCount: 4,
        clusterSize: 4,
        isOptional: false,
        p50Ms: 300,
        p95Ms: 420,
        p50Bytes: 120,
        p95Bytes: 160,
        timingCoverage: { span: 4, estimate: 0, unknown: 0 },
        policy: { sideEffect: "mutating", verified: true },
        bindings: [
          {
            argPath: "target_pr_id",
            kind: "selected_from_list",
            status: "non_deterministic",
            counters: { verified: 4, skippedTruncated: 0, missingStep: 0, contradicted: 0 },
            sourceSlotId: "slot_2",
            sourcePath: "$[*].items[*].id",
          },
          {
            argPath: "summary",
            kind: "residual_llm",
            status: "non_deterministic",
            counters: { verified: 0, skippedTruncated: 0, missingStep: 0, contradicted: 4 },
          },
        ],
        dependsOnSlotIds: ["slot_1", "slot_2", "slot_3"],
      },
    ],
    latency: {
      medianTraceMs: 15_000,
      toolCriticalPathMs: 730,
      llmTurnOverheadMs: 14_270,
      projectedToolCriticalPathMs: 730,
      projectedLatencyDropPct: 95.1,
      projectionMode: "parallel_dag",
      spanTimedPct: 100,
    },
    retryWaste: { totalDroppedCalls: 0, totalWasteMs: 0, totalWasteBytes: 0 },
    repeatLoops: [],
    unfoldedNestedLoops: [],
    findings: [],
    constantPlaceholders: [
      {
        placeholder: "${CONST_ORG_1}",
        argNames: ["org"],
        valueType: "string",
        usageCount: 1,
      },
    ],
  };

  const report: ScanReport = {
    schemaVersion: 1,
    generatedAt: "2026-12-09T12:00:00.000Z",
    source: "file",
    summary: {
      tracesScanned: 4,
      tracesClosed: 4,
      tracesSkippedInFlight: 0,
      telemetryMode: "full_io",
      clustersFound: 1,
      unclusteredTraces: 0,
      quarantinedTraces: 0,
      truncationCount: 0,
    },
    toolsObserved: [],
    bloatHotspots: [],
    toolReliabilityHotspots: [],
    empiricalSecurityFindings: [],
    clusters: [cluster],
  };

  return { cluster, report };
}

describe("Runnable Blueprint & MCP Tool Wrapper Compilation (TS + Python + MCP)", () => {
  it("compiles a rich DAG workflow to strict TypeScript + MCP wrapper that typechecks and executes end-to-end with safety guards", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "habaki-compile-ts-"));
    tmpDirs.push(tmp);

    const { cluster, report } = makeRichTestCluster();
    const bundle = compileClusterBlueprintBundle(cluster, report, {
      toolName: "triage_open_prs",
    });

    const outDir = path.join(tmp, "generated");
    const written = await writeBlueprintBundle(bundle, outDir, "all");
    expect(written.files.map((f) => path.basename(f)).sort()).toEqual([
      "BLUEPRINT.md",
      "manifest.json",
      "mcp-runtime.ts",
      "mcp-tool.ts",
      "workflow.py",
      "workflow.ts",
    ]);

    const manifest = JSON.parse(
      await readFile(path.join(outDir, "manifest.json"), "utf8"),
    ) as CompiledWorkflowManifest;
    expect(manifest.toolName).toBe("triage_open_prs");
    expect(manifest.executionWaves).toEqual([["slot_1", "slot_2"], ["slot_3"], ["slot_4"]]);
    expect(manifest.requiredConstants[0]?.envVar).toBe("CONST_ORG_1");

    // 1. Strict TypeScript compilation of generated workflow.ts + mcp-tool.ts (including noUnusedLocals + noUnusedParameters)
    const distDir = path.join(tmp, "compiled");
    await writeFile(
      path.join(outDir, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "NodeNext",
            moduleResolution: "NodeNext",
            strict: true,
            noUnusedLocals: true,
            noUnusedParameters: true,
            esModuleInterop: true,
            skipLibCheck: true,
            outDir: distDir,
          },
          include: ["workflow.ts", "mcp-tool.ts", "mcp-runtime.ts"],
        },
        null,
        2,
      ),
      "utf8",
    );
    await writeFile(path.join(distDir, "package.json").replace(/compiled\/package\.json$/, "package.json"), JSON.stringify({ type: "module" }), "utf8");

    const tscBin = path.resolve("node_modules/.bin/tsc");
    try {
      await execFileAsync(tscBin, ["-p", path.join(outDir, "tsconfig.json")]);
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string; message?: string };
      throw new Error(`tsc failed: ${e.stdout ?? ""}\n${e.stderr ?? ""}\n${e.message ?? ""}`);
    }

    // 2. Dynamically import compiled workflow.js & mcp-tool.js and execute real runtime behavior!
    const wfMod = (await import(pathToFileURL(path.join(distDir, "workflow.js")).href)) as {
      runWorkflow: (opts: Record<string, unknown>) => Promise<{
        clusterId: string;
        executedSlotIds: string[];
        slotOutputs: Record<string, unknown>;
        finalOutput: unknown;
      }>;
      loadConstantsFromEnv: (env: Record<string, string>) => Record<string, unknown>;
      ApprovalDeniedError: new (...args: unknown[]) => Error;
      OutcomeUnknownError: new (...args: unknown[]) => Error;
    };
    const mcpMod = (await import(pathToFileURL(path.join(distDir, "mcp-tool.js")).href)) as {
      MCP_TOOL_DEFINITION: {
        name: string;
        annotations: { readOnlyHint: boolean; destructiveHint: boolean };
        inputSchema: { required: string[]; properties: Record<string, unknown> };
      };
      createMcpWorkflowTool: (deps: Record<string, unknown>) => {
        handler: (args: Record<string, unknown>) => Promise<{
          content: Array<{ text: string }>;
          structuredContent?: { finalOutput: unknown; executedSlotIds: string[] };
          isError?: boolean;
        }>;
      };
    };

    expect(mcpMod.MCP_TOOL_DEFINITION.name).toBe("triage_open_prs");
    expect(mcpMod.MCP_TOOL_DEFINITION.annotations.readOnlyHint).toBe(false);
    expect(mcpMod.MCP_TOOL_DEFINITION.annotations.destructiveHint).toBe(true);
    expect(mcpMod.MCP_TOOL_DEFINITION.inputSchema.required).toEqual(["repo"]);

    const constants = wfMod.loadConstantsFromEnv({ CONST_ORG_1: "acme-oss" });
    expect(constants).toEqual({ CONST_ORG_1: "acme-oss" });

    const callLog: Array<{ toolKey: string; args: Record<string, unknown> }> = [];
    let inflightWave1 = 0;
    let maxConcurrentWave1 = 0;

    const makeMockRuntime = (opts?: { cursorCycle?: boolean; failWrite?: boolean }) => ({
      callTool: async (toolKey: string, args: Record<string, unknown>) => {
        callLog.push({ toolKey, args });
        if (toolKey === "fetch_repo_meta" || toolKey === "list_open_prs") {
          inflightWave1++;
          maxConcurrentWave1 = Math.max(maxConcurrentWave1, inflightWave1);
          await new Promise((r) => setTimeout(r, 20));
          inflightWave1--;
        }
        if (toolKey === "fetch_repo_meta") {
          return { defaultBranch: "main", org: args["org"] };
        }
        if (toolKey === "list_open_prs") {
          if (opts?.cursorCycle) {
            return { items: [{ id: "pr-1" }], next_cursor: "loop-token" };
          }
          if (!args["cursor"]) {
            return { items: [{ id: "pr-10" }, { id: "pr-11" }], next_cursor: "page-2" };
          }
          return { items: [{ id: "pr-12" }], next_cursor: null };
        }
        if (toolKey === "fetch_pr_checks") {
          return { prId: args["pr_id"], branch: args["default_branch"], green: true };
        }
        if (toolKey === "post_status_comment") {
          if (opts?.failWrite) throw new Error("socket hangup after send");
          return { posted: true, pr: args["target_pr_id"], summary: args["summary"] };
        }
        throw new Error(`Unexpected tool: ${toolKey}`);
      },
    });

    // Happy path through MCP tool wrapper!
    const mcpTool = mcpMod.createMcpWorkflowTool({
      runtime: makeMockRuntime(),
      constants,
      microDecide: async (req: { reason: string; allowedValues?: unknown[] }) => {
        if (req.reason === "selected_from_list") {
          expect(req.allowedValues).toEqual(["pr-10", "pr-11", "pr-12"]);
          return "pr-11";
        }
        return "All 3 PR checks are green.";
      },
      approvalGuard: async () => true,
    });

    const res = await mcpTool.handler({ repo: "habaki" });
    expect(res.isError).toBeUndefined();
    expect(maxConcurrentWave1).toBe(2); // Wave 1 genuinely ran slot_1 + slot_2 in parallel!
    expect(res.structuredContent?.executedSlotIds).toEqual(["slot_1", "slot_2", "slot_3", "slot_4"]);
    expect(res.structuredContent?.finalOutput).toEqual({
      posted: true,
      pr: "pr-11",
      summary: "All 3 PR checks are green.",
    });

    // Verify ForEach ran for all 3 PRs across both paginated pages with copied_output defaultBranch
    const checkCalls = callLog.filter((c) => c.toolKey === "fetch_pr_checks");
    expect(checkCalls.map((c) => c.args)).toEqual([
      { default_branch: "main", pr_id: "pr-10" },
      { default_branch: "main", pr_id: "pr-11" },
      { default_branch: "main", pr_id: "pr-12" },
    ]);

    // Safety gate 1: selected_from_list MUST reject hallucinated ID outside fetched set
    await expect(
      wfMod.runWorkflow({
        runtime: makeMockRuntime(),
        input: { repo: "habaki" },
        constants,
        microDecide: async (req: { reason: string }) =>
          req.reason === "selected_from_list" ? "pr-999-hallucinated" : "ok",
        approvalGuard: () => true,
      }),
    ).rejects.toThrow(/Closed-set validation failed/);

    // Safety gate 2: Stage 3 mutating slot MUST fail closed without approvalGuard
    await expect(
      wfMod.runWorkflow({
        runtime: makeMockRuntime(),
        input: { repo: "habaki" },
        constants,
        microDecide: async (req: { reason: string }) =>
          req.reason === "selected_from_list" ? "pr-10" : "ok",
      }),
    ).rejects.toBeInstanceOf(wfMod.ApprovalDeniedError);

    // Safety gate 3: Stage 3 write exception MUST throw OutcomeUnknownError without retry
    let writeAttempts = 0;
    const baseFailRuntime = makeMockRuntime({ failWrite: true });
    await expect(
      wfMod.runWorkflow({
        runtime: {
          callTool: async (k: string, a: Record<string, unknown>) => {
            if (k === "post_status_comment") writeAttempts++;
            return baseFailRuntime.callTool(k, a);
          },
        },
        input: { repo: "habaki" },
        constants,
        microDecide: async (req: { reason: string }) =>
          req.reason === "selected_from_list" ? "pr-10" : "ok",
        approvalGuard: () => true,
      }),
    ).rejects.toBeInstanceOf(wfMod.OutcomeUnknownError);
    expect(writeAttempts).toBe(1);

    // Safety gate 4: Pagination cursor cycle detection halts cleanly
    await expect(
      wfMod.runWorkflow({
        runtime: makeMockRuntime({ cursorCycle: true }),
        input: { repo: "habaki" },
        constants,
        microDecide: async () => "pr-1",
        approvalGuard: () => true,
      }),
    ).rejects.toThrow(/Pagination cursor cycle detected/);
  });

  it("compiles a valid Python 3.11+ async workflow that passes py_compile and executes end-to-end with guards", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "habaki-compile-py-"));
    tmpDirs.push(tmp);

    const { cluster, report } = makeRichTestCluster();
    const bundle = compileClusterBlueprintBundle(cluster, report, {
      toolName: "triage_open_prs",
    });
    const pyPath = path.join(tmp, "workflow.py");
    await writeFile(pyPath, bundle.python, "utf8");

    // 1. Bytecode syntax check via python3 -m py_compile
    await execFileAsync("python3", ["-m", "py_compile", pyPath]);

    // 2. Execute real async Python harness testing parallel wave, pagination, ForEach, closed-set check, and Stage 3 guard
    const runnerPath = path.join(tmp, "run_test.py");
    await writeFile(
      runnerPath,
      `
import asyncio
import json
import workflow

class MockRuntime:
    def __init__(self, fail_write=False, cursor_cycle=False):
        self.fail_write = fail_write
        self.cursor_cycle = cursor_cycle
        self.calls = []
        self.inflight_w1 = 0
        self.max_w1 = 0

    async def call_tool(self, tool_key, args):
        self.calls.append((tool_key, args))
        if tool_key in ("fetch_repo_meta", "list_open_prs"):
            self.inflight_w1 += 1
            self.max_w1 = max(self.max_w1, self.inflight_w1)
            await asyncio.sleep(0.02)
            self.inflight_w1 -= 1
        if tool_key == "fetch_repo_meta":
            return {"defaultBranch": "main", "org": args["org"]}
        if tool_key == "list_open_prs":
            if self.cursor_cycle:
                return {"items": [{"id": "pr-1"}], "next_cursor": "same"}
            if not args.get("cursor"):
                return {"items": [{"id": "pr-10"}, {"id": "pr-11"}], "next_cursor": "p2"}
            return {"items": [{"id": "pr-12"}], "next_cursor": None}
        if tool_key == "fetch_pr_checks":
            return {"prId": args["pr_id"], "branch": args["default_branch"], "green": True}
        if tool_key == "post_status_comment":
            if self.fail_write:
                raise RuntimeError("write timeout")
            return {"posted": True, "pr": args["target_pr_id"], "summary": args["summary"]}
        raise AssertionError(f"unexpected tool {tool_key}")

async def main():
    consts = workflow.load_constants_from_env({"CONST_ORG_1": "acme-oss"})
    rt = MockRuntime()

    async def micro_decide(req):
        if req.reason == "selected_from_list":
            assert req.allowed_values == ["pr-10", "pr-11", "pr-12"], req.allowed_values
            return "pr-12"
        return "Python workflow green"

    res = await workflow.run_workflow(
        workflow.WorkflowRunOptions(
            runtime=rt,
            input={"repo": "habaki"},
            constants=consts,
            micro_decide=micro_decide,
            approval_guard=lambda req: True,
        )
    )
    assert rt.max_w1 == 2, f"expected parallel wave1, got {rt.max_w1}"
    assert res.final_output == {"posted": True, "pr": "pr-12", "summary": "Python workflow green"}

    # Closed-set rejection
    try:
        await workflow.run_workflow(
            workflow.WorkflowRunOptions(
                runtime=MockRuntime(),
                input={"repo": "habaki"},
                constants=consts,
                micro_decide=lambda req: asyncio.sleep(0, result="pr-bad" if req.reason == "selected_from_list" else "ok"),
                approval_guard=lambda req: True,
            )
        )
        raise AssertionError("expected closed-set failure")
    except ValueError as e:
        assert "Closed-set validation failed" in str(e)

    # Approval denied fail-closed
    try:
        await workflow.run_workflow(
            workflow.WorkflowRunOptions(
                runtime=MockRuntime(),
                input={"repo": "habaki"},
                constants=consts,
                micro_decide=micro_decide,
            )
        )
        raise AssertionError("expected ApprovalDeniedError")
    except workflow.ApprovalDeniedError:
        pass

    # OutcomeUnknownError on write failure
    try:
        await workflow.run_workflow(
            workflow.WorkflowRunOptions(
                runtime=MockRuntime(fail_write=True),
                input={"repo": "habaki"},
                constants=consts,
                micro_decide=micro_decide,
                approval_guard=lambda req: True,
            )
        )
        raise AssertionError("expected OutcomeUnknownError")
    except workflow.OutcomeUnknownError:
        pass

    print(json.dumps({"ok": True, "slots": res.executed_slot_ids}))

asyncio.run(main())
`,
      "utf8",
    );

    const { stdout } = await execFileAsync("python3", [runnerPath]);
    const parsed = JSON.parse(stdout.trim()) as { ok: boolean; slots: string[] };
    expect(parsed.ok).toBe(true);
    expect(parsed.slots).toEqual(["slot_1", "slot_2", "slot_3", "slot_4"]);
  });

  it("supports CLI --format all|md|ts|py|mcp|manifest and MCP habaki_blueprint format selection", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "habaki-bp-cli-"));
    tmpDirs.push(tmp);

    const reportPath = path.join(tmp, "report.json");
    expect(
      await runCli([
        "scan",
        "--file",
        "test/fixtures/multi-provider-routines.json",
        "--offline",
        "--out",
        reportPath,
      ]),
    ).toBe(0);
    const report = await readScanReport(reportPath);
    const clusterId = report.clusters[0]!.clusterId;

    // Default directory output emits all 5 files
    const allDir = path.join(tmp, "bundle-all");
    expect(
      await runCli([
        "blueprint",
        clusterId,
        "--report",
        reportPath,
        "--out",
        allDir,
        "--name",
        "nightly_summary",
      ]),
    ).toBe(0);
    expect(await readFile(path.join(allDir, "BLUEPRINT.md"), "utf8")).toContain(clusterId);
    expect(await readFile(path.join(allDir, "workflow.ts"), "utf8")).toContain("export async function runWorkflow");
    expect(await readFile(path.join(allDir, "workflow.py"), "utf8")).toContain("async def run_workflow");
    expect(await readFile(path.join(allDir, "mcp-tool.ts"), "utf8")).toContain('"nightly_summary"');

    // Explicit --format ts to single .ts file
    const singleTs = path.join(tmp, "only.ts");
    expect(
      await runCli([
        "blueprint",
        clusterId,
        "--report",
        reportPath,
        "--format",
        "ts",
        "--out",
        singleTs,
      ]),
    ).toBe(0);
    expect(await readFile(singleTs, "utf8")).toContain("export async function runWorkflow");

    // MCP habaki_blueprint with format="py" and format="mcp"
    const pyResp = await handleMcpRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "habaki_blueprint",
        arguments: { reportPath, clusterId, format: "py", toolName: "nightly_summary" },
      },
    });
    const pyRes = pyResp?.result as { content: Array<{ text: string }>; isError?: boolean };
    expect(pyRes.isError).toBeUndefined();
    expect(pyRes.content[0]!.text).toContain("async def run_workflow");

    const mcpResp = await handleMcpRequest({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "habaki_blueprint",
        arguments: { reportPath, clusterId, format: "mcp", toolName: "nightly_summary" },
      },
    });
    const mcpRes = mcpResp?.result as { content: Array<{ text: string }>; isError?: boolean };
    expect(mcpRes.isError).toBeUndefined();
    expect(mcpRes.content[0]!.text).toContain("createMcpWorkflowTool");
    expect(mcpRes.content[0]!.text).toContain('"nightly_summary"');
  });
});
