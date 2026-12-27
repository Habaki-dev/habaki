import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { readScanReport } from "../src/emit/report.js";
import { handleMcpRequest, type JsonRpcResponse } from "../src/mcp/server.js";
import { createTraceRecorder } from "../src/sdk/recorder.js";

const tmpDirs: string[] = [];

afterEach(async () => {
  while (tmpDirs.length > 0) {
    await rm(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

async function runMcpSubprocessExchange(requests: unknown[]): Promise<JsonRpcResponse[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["dist/cli.js", "mcp"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`habaki mcp exited ${code}: ${stderr}`));
        return;
      }
      const lines = stdout
        .trim()
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      try {
        resolve(lines.map((l) => JSON.parse(l) as JsonRpcResponse));
      } catch (err) {
        reject(new Error(`Invalid JSON-RPC stdout: ${stdout}\n${(err as Error).message}`));
      }
    });

    for (const req of requests) {
      child.stdin.write(`${JSON.stringify(req)}\n`);
    }
    child.stdin.end();
  });
}

describe("Read-Only MCP Server Mode (habaki mcp)", () => {
  it("speaks MCP JSON-RPC 2.0 over stdio and serves habaki_scan, habaki_inspect, habaki_blueprint, habaki_check, and habaki_diff", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "habaki-mcp-"));
    tmpDirs.push(tmp);

    const reportPath = path.join(tmp, "report.json");
    const contractPath = path.join(tmp, "contracts.schema.json");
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
    expect(
      await runCli(["contract", clusterId, "--report", reportPath, "--out", contractPath]),
    ).toBe(0);

    // Full real subprocess exchange against `node dist/cli.js mcp`
    const responses = await runMcpSubprocessExchange([
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "test-client", version: "1.0.0" },
        },
      },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "ping" },
      { jsonrpc: "2.0", id: 3, method: "tools/list" },
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "habaki_scan",
          arguments: { source: "file", path: "test/fixtures/multi-provider-routines.json" },
        },
      },
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "habaki_inspect",
          arguments: { reportPath, clusterId },
        },
      },
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "habaki_blueprint",
          arguments: { reportPath, clusterId },
        },
      },
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "habaki_check",
          arguments: {
            contractPath,
            source: "file",
            path: "test/fixtures/multi-provider-routines.json",
          },
        },
      },
      {
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: {
          name: "habaki_diff",
          arguments: {
            beforeReportPath: reportPath,
            afterReportPath: reportPath,
            format: "markdown",
          },
        },
      },
    ]);

    expect(responses).toHaveLength(8); // notification produces no response

    // 1. initialize
    const init = responses[0]!.result as Record<string, unknown>;
    expect(init["protocolVersion"]).toBe("2025-03-26");
    expect((init["serverInfo"] as Record<string, unknown>)["name"]).toBe("habaki");

    // 2. ping
    expect(responses[1]!.result).toEqual({});

    // 3. tools/list — every tool MUST carry readOnlyHint: true, openWorldHint: false
    const listRes = responses[2]!.result as {
      tools: Array<{ name: string; title: string; description: string; inputSchema: { properties: Record<string, { description: string }> }; annotations: Record<string, boolean> }>;
    };
    expect(listRes.tools.map((t) => t.name)).toEqual([
      "habaki_scan",
      "habaki_inspect",
      "habaki_blueprint",
      "habaki_check",
      "habaki_diff",
      "habaki_schema_audit",
      "habaki_protect_diagnose",
      "habaki_doctor",
    ]);
    for (const tool of listRes.tools) {
      expect(tool.title).toBeTruthy();
      expect(tool.description).toBeTruthy();
      for (const field of Object.values(tool.inputSchema.properties)) expect(field.description).toBeTruthy();
      expect(tool.annotations["readOnlyHint"]).toBe(true);
      expect(tool.annotations["destructiveHint"]).toBe(false);
      expect(tool.annotations["openWorldHint"]).toBe(false);
    }

    // 4. habaki_scan
    const scanRes = responses[3]!.result as {
      content: Array<{ text: string }>;
      structuredContent: { summary: { tracesClosed: number; clustersFound: number } };
      isError?: boolean;
    };
    expect(scanRes.isError).toBeUndefined();
    expect(scanRes.content[0]!.text).toContain("habaki scan: Agent trace report");
    expect(scanRes.structuredContent.summary.tracesClosed).toBe(3);
    expect(scanRes.structuredContent.summary.clustersFound).toBe(1);

    // 5. habaki_inspect
    const inspectRes = responses[4]!.result as { content: Array<{ text: string }> };
    expect(inspectRes.content[0]!.text).toContain(`Cluster ${clusterId}`);

    // 6. habaki_blueprint
    const bpRes = responses[5]!.result as { content: Array<{ text: string }> };
    expect(bpRes.content[0]!.text).toContain(`# Workflow Blueprint: Cluster \`${clusterId}\``);

    // 7. habaki_check
    const checkRes = responses[6]!.result as {
      content: Array<{ text: string }>;
      structuredContent: { passed: boolean };
    };
    expect(checkRes.structuredContent.passed).toBe(true);
    expect(checkRes.content[0]!.text).toContain("PASS");

    // 8. habaki_diff
    const diffRes = responses[7]!.result as {
      content: Array<{ text: string }>;
      structuredContent: { hasRegressions: boolean };
    };
    expect(diffRes.structuredContent.hasRegressions).toBe(false);
    expect(diffRes.content[0]!.text).toContain("No regressions");
  });

  it.each([2, 3])("refuses a broken record for a rule of version %i, as the command line does", async version => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "habaki-mcp-strict-"));
    tmpDirs.push(tmpDir);
    const rule = path.join(tmpDir, `rule-${version}.json`);
    const runs = path.join(tmpDir, "broken.json");
    const saved = JSON.parse(await readFile("test/fixtures/contracts-0.8.0-beta.4/refund.json", "utf8"));
    await writeFile(rule, JSON.stringify({ ...saved, schemaVersion: version }));
    const recorder = createTraceRecorder();
    recorder.case("t1", { input: { order: "A-1010" } })
      .tool("orders_lookup", { order: "A-1010" }, { order: { id: "A-1010", charge_id: "ch_7137", total: 27 } })
      .tool("refunds_create", { charge_id: "ch_7137", amount: 27 }, { refund: { id: "re_4113", status: "succeeded" } })
      .finish();
    const check = async () => (await handleMcpRequest({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "habaki_check", arguments: { contractPath: rule, source: "file", path: runs } },
    }))!.result as { isError?: boolean; structuredContent?: { passed: boolean } };
    await writeFile(runs, recorder.toJson());
    expect((await check()).structuredContent?.passed).toBe(true);
    await writeFile(runs, JSON.stringify([...recorder.toTraces(), { note: "not a trace" }]));
    expect((await check()).isError).toBe(true);
  });

  it("identifies invalid fields without echoing rejected values or parser output", async () => {
    const response = await handleMcpRequest({
      jsonrpc: "2.0",
      id: 101,
      method: "tools/call",
      params: { name: "habaki_scan", arguments: { source: "private-value", limit: 501 } },
    });
    const result = response?.result as { isError: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("habaki_scan: source must be one of file, local");
    expect(result.content[0]!.text).toMatch(/limit.*500/);
    expect(result.content[0]!.text).not.toContain("private-value");
  });

  it("identifies malformed reports without quoting their contents", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "habaki-invalid-report-"));
    tmpDirs.push(dir);
    const report = path.join(dir, "broken.json");
    await writeFile(report, "private-value");
    await expect(readScanReport(report)).rejects.toThrow(
      `Invalid JSON in scan report "${report}". Check the file for syntax errors.`,
    );
  });

  it("returns clean JSON-RPC errors for unknown methods and invalid tool arguments", async () => {
    const unknownMethod = await handleMcpRequest({
      jsonrpc: "2.0",
      id: 99,
      method: "resources/unknown",
    });
    expect(unknownMethod?.error?.code).toBe(-32601);

    const badArgs = await handleMcpRequest({
      jsonrpc: "2.0",
      id: 100,
      method: "tools/call",
      params: { name: "habaki_scan", arguments: { source: "file" } }, // missing required path
    });
    const res = badArgs?.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain("Missing required 'path'");
  });

  it("rejects unknown/unsupported properties via strict Zod schemas and abbreviates homedir in habaki_doctor structuredContent", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "habaki-mcp-strict-"));
    tmpDirs.push(tmp);
    const reportPath = path.join(tmp, "report.json");
    const contractPath = path.join(tmp, "contract.json");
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
    expect(
      await runCli(["contract", report.clusters[0]!.clusterId, "--report", reportPath, "--out", contractPath]),
    ).toBe(0);

    // Unsupported properties on habaki_check (like baselinePath or maxTotalUsd) MUST fail with an error, never silently strip!
    const strictCheck = await handleMcpRequest({
      jsonrpc: "2.0",
      id: 201,
      method: "tools/call",
      params: {
        name: "habaki_check",
        arguments: {
          contractPath,
          source: "file",
          path: "test/fixtures/multi-provider-routines.json",
          baselinePath: reportPath,
          maxTotalUsd: 0.01,
        },
      },
    });
    const strictCheckRes = strictCheck?.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(strictCheckRes.isError).toBe(true);
    expect(strictCheckRes.content[0]!.text).toContain("unknown field");

    // Unknown property on habaki_doctor also rejected
    const strictDoctor = await handleMcpRequest({
      jsonrpc: "2.0",
      id: 202,
      method: "tools/call",
      params: { name: "habaki_doctor", arguments: { unsupportedFlag: true } },
    });
    const strictDoctorRes = strictDoctor?.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(strictDoctorRes.isError).toBe(true);
    expect(strictDoctorRes.content[0]!.text).toContain("unknown field");

    // habaki_doctor structuredContent abbreviates os.homedir() to "~"
    const docResp = await handleMcpRequest({
      jsonrpc: "2.0",
      id: 203,
      method: "tools/call",
      params: { name: "habaki_doctor", arguments: { since: "14d" } },
    });
    const docRes = docResp?.result as {
      isError?: boolean;
      structuredContent: {
        cwdConfigPath: string | null;
        agents: Array<{ resolvedPath: string }>;
      };
    };
    expect(docRes.isError).toBeUndefined();
    const home = os.homedir().replace(/[\\/]+$/, "");
    expect(JSON.stringify(docRes.structuredContent)).not.toContain(home);
    expect(docRes.structuredContent.agents.some((a) => a.resolvedPath.startsWith("~"))).toBe(true);
  });
});
