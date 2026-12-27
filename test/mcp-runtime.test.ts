import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { auditLiveMcpStdio, auditToolSchemas } from "../src/analyze/schema-audit.js";
import { runCli } from "../src/cli.js";
import { compileClusterBlueprintBundle, writeBlueprintBundle } from "../src/emit/compile.js";
import type { ClusterReport, ScanReport } from "../src/ir/workflow.js";
import {
  createMcpHttpClient,
  createMcpStdioClient,
  createMultiServerMcpRuntime,
  validateMcpHttpUrl,
} from "../src/runtime/mcp-client.js";

const execFileAsync = promisify(execFile);
const tmpDirs: string[] = [];

afterEach(async () => {
  while (tmpDirs.length > 0) {
    await rm(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Zero-Dependency MCP Client ToolRuntime Adapter", () => {
  it("grades the complete paged stdio catalog, including risks after the first page", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "habaki-paged-"));
    tmpDirs.push(tmp);
    const server = path.join(tmp, "paged.mjs");
    const tools = [
      { name: "get_item", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
      ...Array.from({ length: 5 }, (_, i) => ({
        name: "modify_item_" + i,
        inputSchema: { type: "object", properties: { command: { type: "string" } } },
      })),
    ];
    await writeFile(server, `
      import { createInterface } from "node:readline";
      const tools = ${JSON.stringify(tools)};
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method, params } = JSON.parse(line);
        if (id === undefined) continue;
        if (method !== "initialize" && method !== "tools/list") process.exit(2);
        const result = method === "initialize" ? {} : params?.cursor === "more"
          ? { tools: tools.slice(1) } : { tools: tools.slice(0, 1), nextCursor: "more" };
        console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      }`);
    const actual = await auditLiveMcpStdio(process.execPath, [server]);
    const full = auditToolSchemas(tools, { source: "mcp_stdio" });
    expect(actual.totals).toEqual(full.totals);
    expect(actual.grade).toBe("D");
    expect(await runCli(["schema-audit", "--mcp-cmd", "node", "--mcp-arg", server, "--fail-below", "B"])).toBe(1);
  });

  it("follows opaque HTTP cursors and rejects cyclic or malformed pages", async () => {
    const cursors: unknown[] = [];
    let lastPage: unknown = { tools: [{ name: "second" }] };
    const client = createMcpHttpClient({
      serverName: "paged", url: "https://example.invalid/mcp",
      fetchImpl: async (_url, init) => {
        const { id, method, params } = JSON.parse(String(init?.body));
        if (method !== "tools/list") return Response.json({ id, result: {} });
        cursors.push(params?.cursor);
        const result = params ? lastPage : { tools: [{ name: "first" }], nextCursor: "opaque +/=" };
        return Response.json({ id, result });
      },
    });
    expect((await client.listTools()).map(t => t.name)).toEqual(["first", "second"]);
    expect(cursors).toEqual([undefined, "opaque +/="]);
    lastPage = { tools: [], nextCursor: "opaque +/=" };
    await expect(client.listTools()).rejects.toThrow(/repeated.*cursor/);
    lastPage = {};
    await expect(client.listTools()).rejects.toThrow(/partial catalog/);
    await client.close();
  });

  it("connects createMcpStdioClient to live `habaki mcp` over stdio and lists/calls tools", async () => {
    const client = createMcpStdioClient({
      serverName: "habaki",
      command: process.execPath,
      args: [path.resolve("dist/cli.js"), "mcp"],
      timeoutMs: 10_000,
    });
    const runtime = createMultiServerMcpRuntime({
      servers: { habaki: client },
    });

    try {
      const discovered = await runtime.listDiscoveredTools();
      expect(discovered["habaki"]?.map((t) => t.name)).toContain("habaki_scan");

      // Route via canonical mcp__<server>__<tool> AND via discovered tool name
      const res = (await runtime.callTool("mcp__habaki__habaki_scan", {
        source: "file",
        path: "test/fixtures/multi-provider-routines.json",
      })) as { summary: { tracesClosed: number; clustersFound: number } };
      expect(res.summary.tracesClosed).toBe(3);
      expect(res.summary.clustersFound).toBe(1);
    } finally {
      await runtime.close();
    }
  });

  it("executes a compiled workflow.ts live against a real spawned stdio MCP server through createMultiServerMcpRuntime", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "habaki-live-wf-"));
    tmpDirs.push(tmp);

    // 1. Spawnable mock stdio MCP server for "github"
    const mockServerPath = path.join(tmp, "mock-github-mcp.mjs");
    await writeFile(
      mockServerPath,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
  if (msg.method === "initialize") {
    return reply({ protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "mock-github", version: "1.0.0" } });
  }
  if (msg.method === "tools/list") {
    return reply({ tools: [{ name: "get_pull_request" }, { name: "list_checks" }] });
  }
  if (msg.method === "tools/call") {
    const { name, arguments: args } = msg.params;
    if (name === "get_pull_request") {
      return reply({ content: [{ type: "text", text: JSON.stringify({ sha: "abc1234", number: args.pr, repo: args.repo }) }] });
    }
    if (name === "list_checks") {
      return reply({ content: [{ type: "text", text: JSON.stringify({ sha: args.sha, status: "passing", count: 5 }) }] });
    }
    return reply({ isError: true, content: [{ type: "text", text: "unknown tool " + name }] });
  }
});
`,
      "utf8",
    );

    // 2. Compile a deterministic 2-step read-only cluster (mcp__github__get_pull_request -> mcp__github__list_checks)
    const cluster: ClusterReport = {
      clusterId: "c_live0001",
      canonicalSkeleton: ["mcp__github__get_pull_request", "mcp__github__list_checks"],
      agentScopeId: "root",
      traceCount: 3,
      nonQuarantinedCount: 3,
      quarantinedCount: 0,
      traceRefs: ["trace_01", "trace_02", "trace_03"],
      quarantinedTraceRefs: [],
      enforcedTier: "auto_compilable_read_only",
      tierReasons: ["all_slots_verified_read_only_and_100pct_deterministic"],
      workflow: [],
      slots: [
        {
          slotId: "slot_1",
          node: { kind: "Call", slotId: "slot_1", toolKey: "mcp__github__get_pull_request", supportCount: 3, clusterSize: 3 },
          canonicalToolKey: "mcp__github__get_pull_request",
          supportCount: 3,
          clusterSize: 3,
          isOptional: false,
          p50Ms: 120,
          p95Ms: 150,
          p50Bytes: 120,
          p95Bytes: 150,
          timingCoverage: { span: 3, estimate: 0, unknown: 0 },
          policy: { sideEffect: "read_only", verified: true },
          bindings: [
            {
              argPath: "pr",
              kind: "run_input",
              status: "deterministic",
              counters: { verified: 3, skippedTruncated: 0, missingStep: 0, contradicted: 0 },
              sourcePath: "$.pr",
            },
            {
              argPath: "repo",
              kind: "constant",
              status: "deterministic",
              counters: { verified: 3, skippedTruncated: 0, missingStep: 0, contradicted: 0 },
              constantPlaceholder: "${CONST_REPO_1}",
            },
          ],
          dependsOnSlotIds: [],
        },
        {
          slotId: "slot_2",
          node: { kind: "Call", slotId: "slot_2", toolKey: "mcp__github__list_checks", supportCount: 3, clusterSize: 3 },
          canonicalToolKey: "mcp__github__list_checks",
          supportCount: 3,
          clusterSize: 3,
          isOptional: false,
          p50Ms: 140,
          p95Ms: 180,
          p50Bytes: 120,
          p95Bytes: 150,
          timingCoverage: { span: 3, estimate: 0, unknown: 0 },
          policy: { sideEffect: "read_only", verified: true },
          bindings: [
            {
              argPath: "sha",
              kind: "copied_output",
              status: "deterministic",
              counters: { verified: 3, skippedTruncated: 0, missingStep: 0, contradicted: 0 },
              sourceSlotId: "slot_1",
              sourcePath: "$.sha",
            },
          ],
          dependsOnSlotIds: ["slot_1"],
        },
      ],
      latency: {
        medianTraceMs: 8000,
        toolCriticalPathMs: 260,
        llmTurnOverheadMs: 7740,
        projectedToolCriticalPathMs: 260,
        projectedLatencyDropPct: 96.8,
        projectionMode: "parallel_dag",
        spanTimedPct: 100,
      },
      retryWaste: { totalDroppedCalls: 0, totalWasteMs: 0, totalWasteBytes: 0 },
      repeatLoops: [],
      unfoldedNestedLoops: [],
      findings: [],
      constantPlaceholders: [
        { placeholder: "${CONST_REPO_1}", argNames: ["repo"], valueType: "string", usageCount: 1 },
      ],
    };
    const report: ScanReport = {
      schemaVersion: 1,
      generatedAt: "2026-12-09T12:00:00.000Z",
      source: "file",
      summary: {
        tracesScanned: 3,
        tracesClosed: 3,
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

    const genDir = path.join(tmp, "gen");
    const distDir = path.join(tmp, "dist");
    const bundle = compileClusterBlueprintBundle(cluster, report, { toolName: "pr_check_fastpath" });
    await writeBlueprintBundle(bundle, genDir, "all");
    await writeFile(path.join(tmp, "package.json"), JSON.stringify({ type: "module" }), "utf8");
    await writeFile(
      path.join(genDir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          outDir: distDir,
        },
        include: ["workflow.ts", "mcp-tool.ts", "mcp-runtime.ts"],
      }),
      "utf8",
    );
    await execFileAsync(path.resolve("node_modules/.bin/tsc"), ["-p", path.join(genDir, "tsconfig.json")]);

    const wfMod = (await import(pathToFileURL(path.join(distDir, "workflow.js")).href)) as {
      runWorkflow: (opts: Record<string, unknown>) => Promise<{ finalOutput: unknown; slotOutputs: Record<string, unknown> }>;
    };

    // 3. Wire live stdio MCP runtime and execute the compiled deterministic workflow!
    const runtime = createMultiServerMcpRuntime({
      servers: {
        github: createMcpStdioClient({
          serverName: "github",
          command: process.execPath,
          args: [mockServerPath],
        }),
      },
    });
    try {
      const result = await wfMod.runWorkflow({
        runtime,
        input: { pr: 42 },
        constants: { CONST_REPO_1: "acme/core" },
      });
      expect(result.slotOutputs["slot_1"]).toEqual({ sha: "abc1234", number: 42, repo: "acme/core" });
      expect(result.finalOutput).toEqual({ sha: "abc1234", status: "passing", count: 5 });
    } finally {
      await runtime.close();
    }
  });

  it("enforces HTTPS on createMcpHttpClient, propagates Mcp-Session-Id, parses SSE responses, and surfaces isError", async () => {
    expect(() => validateMcpHttpUrl("http://api.example.com/mcp")).toThrow(/insecure http/);
    expect(() => validateMcpHttpUrl("https://user:pass@api.example.com/mcp")).toThrow(/userinfo/);
    expect(validateMcpHttpUrl("http://127.0.0.1:8787/mcp")).toBe("http://127.0.0.1:8787/mcp");

    const seenSessions: Array<string | null> = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      seenSessions.push(hdrs["Mcp-Session-Id"] ?? null);
      const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string; params?: { name?: string } };
      if (body.method === "initialize") {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } }),
          {
            status: 200,
            headers: { "content-type": "application/json", "mcp-session-id": "sess-99" },
          },
        );
      }
      if (body.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (body.method === "tools/call" && body.params?.name === "sse_tool") {
        const sse = `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { content: [{ type: "text", text: JSON.stringify({ streamed: true }) }] },
        })}\n\n`;
        return new Response(sse, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { isError: true, content: [{ type: "text", text: "boom" }] },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const httpClient = createMcpHttpClient({
      serverName: "remote",
      url: "https://mcp.example.com/v1",
      fetchImpl: mockFetch,
    });
    const sseRes = await httpClient.callTool("sse_tool", { q: "test" });
    expect(sseRes).toEqual({ streamed: true });
    expect(seenSessions).toEqual([null, "sess-99", "sess-99"]);

    await expect(httpClient.callTool("bad_tool", {})).rejects.toThrow(/isError=true: boom/);
    await httpClient.close();
  });
});
