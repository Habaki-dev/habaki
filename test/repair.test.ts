import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { checkTracesAgainstContract } from "../src/analyze/check.js";
import { analyzeTraces } from "../src/analyze/pipeline.js";
import { runCli } from "../src/cli.js";
import { emptyConfig } from "../src/config.js";
import { buildContractFileFromReport } from "../src/emit/contract.js";
import { formatCheckMarkdown, sameEvaluationCases } from "../src/emit/repair.js";
import { loadTracesFromFile } from "../src/ingest/file.js";
import { handleMcpRequest } from "../src/mcp/server.js";

const fixture = "test/fixtures/multi-provider-routines.json";

describe("Markdown repair and verification", () => {
  it("compares multisets of full evaluation inputs in memory, including case selectors", async () => {
    const { traces } = await loadTracesFromFile(fixture, emptyConfig());
    const rerun = traces.map(t => ({ ...t, traceId: "fresh-" + t.traceId,
      tags: [...t.tags].reverse(),
      rootInput: Object.fromEntries(Object.entries(t.rootInput as object).reverse()),
    })).reverse();
    expect(sameEvaluationCases(traces, rerun)).toBe(true);
    expect(sameEvaluationCases([], [])).toBe(false);
    expect(sameEvaluationCases(traces, traces.slice(1))).toBe(false);
    expect(sameEvaluationCases(traces, [traces[0]!, ...traces.slice(0, 2)])).toBe(false);
    for (const rootInput of ["[REDACTED]", { issue: "***" }, "new ticket ... [truncated]"]) {
      const masked = [{ ...traces[0]!, rootInput }];
      expect(sameEvaluationCases(masked, masked)).toBe(false);
    }
    const clipped = structuredClone(traces);
    clipped[0]!.steps[0]!.ioTruncated = true;
    expect(sameEvaluationCases(traces, clipped)).toBe(false);
    for (const patch of [{ tags: ["unrelated"] }, { rootInput: null }, { rootInput: {} },
        { telemetryMode: "metadata_only" as const }]) {
      expect(sameEvaluationCases(traces, [{ ...traces[0]!, ...patch }, ...traces.slice(1)])).toBe(false);
    }
  });

  it("omits raw diagnostic text, contract identifiers, trace IDs and arbitrary metadata", async () => {
    const config = emptyConfig();
    const { traces } = await loadTracesFromFile(fixture, config);
    const contract = buildContractFileFromReport(analyzeTraces(traces, { source: "file", config }));
    const report = checkTracesAgainstContract(traces, contract);
    const secret = "private@example.com";
    const markdown = formatCheckMarkdown({ ...report, passed: false, violations: [{
      kind: "security_finding", message: secret, metadata: { findingKind: "sensitive_path_access", detail: secret },
      canonicalToolKey: secret, traceRef: secret, contractId: secret,
    }] });
    expect(markdown).toContain("Sensitive system");
    expect(markdown).not.toContain(secret);
    expect(markdown).toContain("redacted_tool_");
  });

  it("groups actionable findings and checks the fix with the same policy, preserving JSON and exit codes", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "habaki-repair-"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const config = emptyConfig();
      const { traces } = await loadTracesFromFile(fixture, config);
      const contract = buildContractFileFromReport(analyzeTraces(traces, { source: "file", config }));
      const contractPath = path.join(dir, "contract.json");
      await writeFile(contractPath, JSON.stringify(contract));
      const prior = JSON.parse(await readFile(fixture, "utf8"));
      for (const t of prior.data) t.observations[2].input.id = "WRONG-ID";
      const priorPath = path.join(dir, "failed.json");
      const json = path.join(dir, "check.json");
      await writeFile(priorPath, JSON.stringify(prior));
      const args = ["check", "--contract", contractPath, "--offline", "--no-config", "--format", "markdown",
        "--strict-warnings", "--include-trace-ids", "--out", json, "--file"];
      expect(await runCli([...args, priorPath])).toBe(1);
      const fail = log.mock.lastCall![0] as string;
      expect(fail).toContain("3 × **write_precondition_uncorrelated**");
      expect(fail).toContain("Bind the argument");
      expect(fail).not.toContain("WRONG-ID");
      expect(fail).not.toContain(prior.data[0].id);
      expect(JSON.parse(await readFile(json, "utf8")).passed).toBe(false);
      expect(await runCli([...args, fixture, "--before", priorPath])).toBe(0);
      expect(log.mock.lastCall![0]).toContain("previously failing evaluation now passes");
      const response = await handleMcpRequest({
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "habaki_check", arguments: {
          source: "file", path: fixture, contractPath, format: "markdown", beforePath: priorPath,
        } },
      });
      expect(response?.result).toMatchObject({
        content: [{ text: expect.stringContaining("previously failing evaluation now passes") }],
        structuredContent: { passed: true, tracesChecked: 3 },
      });
      expect(JSON.stringify(response)).not.toContain(prior.data[0].id);
      prior.data[0].input.prNumber = "different";
      prior.data[0].observations[0].input.prNumber = "different";
      await writeFile(priorPath, JSON.stringify(prior));
      expect(await runCli([...args, fixture, "--before", priorPath])).toBe(0);
      expect(log.mock.lastCall![0]).toContain("Comparison unavailable");
      expect(log.mock.lastCall![0]).not.toContain("now passes");
      expect(await runCli([...args, "-", "--before", "-"])).toBeGreaterThan(0);
      expect(err.mock.lastCall![0]).toContain("stdin");
    } finally {
      log.mockRestore();
      err.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
