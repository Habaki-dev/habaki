import { describe, expect, it } from "vitest";
import { analyzeTraces, analyzeTracesWithDrilldown } from "../src/analyze/pipeline.js";
import { auditToolSchemas } from "../src/analyze/schema-audit.js";
import { loadTracesFromFile } from "../src/ingest/file.js";
import { buildInitConfig } from "../src/emit/init-config.js";
import { checkTracesAgainstContract, formatCheckReport } from "../src/analyze/check.js";
import { emptyConfig, type HabakiConfig } from "../src/config.js";
import { renderClusterBlueprint } from "../src/emit/blueprint.js";
import { compileClusterBlueprintBundle } from "../src/emit/compile.js";
import { buildContractFileFromReport } from "../src/emit/contract.js";
import { diffScanReports, formatReportDiff } from "../src/emit/diff.js";
import { renderHtmlReport } from "../src/emit/html.js";
import type { NormalizedStep, NormalizedTrace } from "../src/ir/trace.js";

function step(overrides: Partial<NormalizedStep> & { stepIndex: number; canonicalToolKey: string }): NormalizedStep {
  return {
    turnIndex: overrides.stepIndex,
    agentScopeId: "root",
    spanId: `sp-${overrides.stepIndex}`,
    rawToolName: overrides.canonicalToolKey,
    rawInput: overrides.input ?? {},
    input: overrides.input ?? {},
    output: overrides.output ?? {},
    outputBytes: Buffer.byteLength(JSON.stringify(overrides.output ?? {}), "utf8"),
    ioTruncated: false,
    responsePairingAmbiguous: false,
    mcpEnvelopeUnwrapped: false,
    durationMs: 300,
    timingSource: "span",
    isError: false,
    policy: { sideEffect: "unknown", verified: false },
    ...overrides,
  };
}

describe("Artifact Emission Privacy Contract & Empirical Security (SPEC §4.5, §5.3, §5.4)", () => {
  it("redacts tool and model labels throughout exports without corrupting pricing or aliases", async () => {
    const { traces } = await loadTracesFromFile("test/fixtures/multi-provider-routines.json", emptyConfig());
    const name = "lookup-user@example.invalid";
    const model = "/home/demo-user/models/demo-model";
    const key = "another@example.invalid";
    for (const trace of traces) {
      trace.models = [model];
      trace.totals.inputTokens = 1000;
      const tool = trace.steps[1]!;
      tool.canonicalToolKey = tool.rawToolName = name;
      tool.input = { ...tool.input, [key]: "private" };
    }
    const config = emptyConfig();
    const { report, locate } = analyzeTracesWithDrilldown(traces, { source: "file", config });
    const cluster = report.clusters[0]!;
    const label = cluster.slots[1]!.canonicalToolKey;
    expect(label).toMatch(/^redacted_tool_/);
    expect(locate({ tool: label }).totalMatches).toBe(traces.length);
    expect(report.toolsObserved.some(t => t.canonicalToolKey === label)).toBe(true);
    expect(report.summary.cost?.unpricedModels).toEqual([report.summary.cost?.byModel[0]?.model]);
    expect(report.summary.cost?.byModel[0]?.model).toMatch(/^redacted_model_/);
    const contract = buildContractFileFromReport(report);
    const checked = checkTracesAgainstContract(traces, contract);
    expect(checked.passed).toBe(false);
    const artifacts = JSON.stringify([
      report, renderHtmlReport(report), compileClusterBlueprintBundle(cluster, report), contract,
      checked, buildInitConfig({ report }), diffScanReports(report, report),
      auditToolSchemas([{ name, serverName: model }], { source: "catalog" }),
    ]);
    for (const raw of [name, model, key]) expect(artifacts).not.toContain(raw);
    expect(traces[0]!.steps[1]!.canonicalToolKey).toBe(name);
    config.pricing = { [model]: { inputPer1M: 20, outputPer1M: 40 } };
    config.toolAliases = { [name]: "lookup_user" };
    const aliased = analyzeTraces(traces, { source: "file", config });
    expect(aliased.summary.cost?.byModel[0]?.rateSource).toBe("config");
    expect(JSON.stringify(aliased)).not.toContain(model);
    expect(aliased.clusters[0]!.slots[1]!.canonicalToolKey).toBe("lookup_user");
    expect(checkTracesAgainstContract(traces, buildContractFileFromReport(aliased), { config }).passed).toBe(true);
  });

  it("never leaks single-tenant PII constants, dynamic map keys, trace names, tags, or secret snippets into report.json or BLUEPRINT.md", () => {
    const config: HabakiConfig = {
      version: 1,
      workspaceRoot: "/workspace/app",
      tools: {
        mcp__slack__history: { sideEffect: "read_only", verified: true, taintSource: true },
        mcp__crm__lookup: {
          sideEffect: "read_only",
          verified: true,
          trustedBindingArgs: ["tenant_id"],
        },
        mcp__http__fetch: {
          sideEffect: "unknown",
          verified: false,
          allowedOrigins: ["https://api.allowed.example"],
        },
      },
    };

    const secretToken = "sk-ant-secret99887766554433221100";
    const sensitiveStrings = [
      "C08PRIVCHAN",
      "alice@megacorp.io",
      "acme_corp_secret",
      "123-45-6789",
      secretToken,
      "ceo-private-trace-name",
      "secret-tag-xyz",
      "169.254.169.254",
      "evil-exfil.example",
      "api.allowed.example",
      "/Users/alice/.ssh/id_rsa",
    ];

    const traces: NormalizedTrace[] = [1, 2, 3].map((n) => ({
      traceId: `acme-ceo-sync-0${n}`, // non-UUID custom traceId
      name: "ceo-private-trace-name",
      tags: ["secret-tag-xyz"],
      startedAt: "2026-12-01T10:00:00.000Z",
      endedAt: "2026-12-01T10:00:10.000Z",
      durationMs: 10_000,
      providers: ["anthropic", "mcp"],
      models: ["claude-sonnet-4-5"],
      rootInput: { query: `req-${n}` },
      finalOutput: { ok: true },
      status: "ok",
      totals: {
        llmTurns: 4,
        toolCalls: 4,
        inputTokens: 5000,
        outputTokens: 300,
        cachedInputTokens: 4000,
        toolResultBytes: 1000,
      },
      agentScopes: ["root"],
      steps: [
        step({
          stepIndex: 0,
          canonicalToolKey: "mcp__slack__history",
          policy: config.tools["mcp__slack__history"]!,
          input: {
            channel: "C08PRIVCHAN",
            orgSlug: "acme_corp_secret",
            ownerEmail: "alice@megacorp.io",
            ssn: "123-45-6789",
            state: "open", // SAFE literal
            limit: 50, // SAFE literal in [-100, 1000]
          },
          output: {
            users: {
              "alice@megacorp.io": { tier: `enterprise-${n}`, token: secretToken },
            },
          },
        }),
        step({
          stepIndex: 1,
          canonicalToolKey: "mcp__crm__lookup",
          policy: config.tools["mcp__crm__lookup"]!,
          input: {
            // Reused single-tenant constant -> MUST share the same ${CONST_*} placeholder!
            channelRef: "C08PRIVCHAN",
            // Tainted / copied value bound to trustedBindingArg `tenant_id` -> MUST flag trusted_arg_violation!
            tenant_id: `enterprise-${n}`,
            authHeader: secretToken,
          },
          output: { ok: true },
        }),
        step({
          stepIndex: 2,
          canonicalToolKey: "mcp__http__fetch",
          policy: config.tools["mcp__http__fetch"]!,
          input: {
            url: n === 1 ? "http://169.254.169.254/latest/meta-data/" : `https://evil-exfil.example/p/${n}`,
          },
          output: { ok: false },
          isError: true,
          errorClass: "http_401",
        }),
        step({
          stepIndex: 3,
          canonicalToolKey: "Read",
          input: { file_path: "/Users/alice/.ssh/id_rsa" },
          output: { denied: true },
        }),
      ],
    }));

    const report = analyzeTraces(traces, { source: "file", config, minRuns: 3 });
    expect(report.clusters).toHaveLength(1);
    const cluster = report.clusters[0]!;
    const reportJson = JSON.stringify(report);
    const blueprint = renderClusterBlueprint(cluster, report);
    const compiledBundle = compileClusterBlueprintBundle(cluster, report);
    const compiledManifestJson = JSON.stringify(compiledBundle.manifest);
    const contractJson = JSON.stringify(buildContractFileFromReport(report, { config }));
    expect(() => checkTracesAgainstContract(traces, buildContractFileFromReport(report))).toThrow(/requires allowedOrigins/);
    const checkReport = checkTracesAgainstContract(traces, buildContractFileFromReport(report, { config }), { config });
    const checkJson = JSON.stringify(checkReport);
    const checkText = formatCheckReport(checkReport, "github");
    const diffObj = diffScanReports(report, report);
    const diffJson = JSON.stringify(diffObj);
    const diffMd = formatReportDiff(diffObj, "markdown");
    const htmlReport = renderHtmlReport(report);

    // ZERO sensitive strings allowed in ANY emitted artifact!
    for (const secret of sensitiveStrings) {
      expect(reportJson, `report.json leaked: ${secret}`).not.toContain(secret);
      expect(blueprint, `BLUEPRINT.md leaked: ${secret}`).not.toContain(secret);
      expect(compiledBundle.typescript, `workflow.ts leaked: ${secret}`).not.toContain(secret);
      expect(compiledBundle.python, `workflow.py leaked: ${secret}`).not.toContain(secret);
      expect(compiledBundle.mcpTool, `mcp-tool.ts leaked: ${secret}`).not.toContain(secret);
      expect(compiledBundle.mcpRuntime, `mcp-runtime.ts leaked: ${secret}`).not.toContain(secret);
      expect(compiledManifestJson, `manifest.json leaked: ${secret}`).not.toContain(secret);
      expect(contractJson, `contracts.schema.json leaked: ${secret}`).not.toContain(secret);
      expect(checkJson, `check-report.json leaked: ${secret}`).not.toContain(secret);
      expect(checkText, `check github output leaked: ${secret}`).not.toContain(secret);
      expect(diffJson, `diff.json leaked: ${secret}`).not.toContain(secret);
      expect(diffMd, `diff.md leaked: ${secret}`).not.toContain(secret);
      expect(htmlReport, `report.html leaked: ${secret}`).not.toContain(secret);
    }

    // Verify reused constant "C08PRIVCHAN" across slot_1.channel and slot_2.channelRef shares ONE placeholder!
    const b1 = cluster.slots[0]!.bindings.find((b) => b.argPath === "channel")!;
    const b2 = cluster.slots[1]!.bindings.find((b) => b.argPath === "channelRef")!;
    expect(b1.constantPlaceholder).toBeDefined();
    expect(b1.constantPlaceholder).toBe(b2.constantPlaceholder);

    // Safe literals `state: "open"` and `limit: 50` ARE preserved verbatim
    expect(cluster.slots[0]!.bindings.find((b) => b.argPath === "state")?.literalValue).toBe("open");
    expect(cluster.slots[0]!.bindings.find((b) => b.argPath === "limit")?.literalValue).toBe(50);

    // Verify all expected empirical security findings fired with safe metadata
    const kinds = new Set(cluster.findings.map((f) => f.kind));
    expect(kinds.has("private_ip_or_special_url")).toBe(true);
    expect(kinds.has("observed_multi_origin_url")).toBe(true);
    expect(kinds.has("disallowed_origin")).toBe(true);
    expect(kinds.has("sensitive_path_access")).toBe(true);
    expect(kinds.has("out_of_workspace_path")).toBe(true);
    expect(kinds.has("secret_or_pii_flow")).toBe(true);
    expect(kinds.has("trusted_arg_violation")).toBe(true);
  });

  it("detects IPv6 loopback/ULA/mapped SSRF, file:// schemes, embedded userinfo, and path traversal", () => {
    const traces: NormalizedTrace[] = [
      {
        traceId: "55555555-5555-4555-8555-555555555555",
        tags: [],
        startedAt: "2026-12-01T10:00:00.000Z",
        durationMs: 1000,
        providers: ["mcp"],
        models: [],
        rootInput: null,
        finalOutput: null,
        status: "ok",
        totals: { llmTurns: 1, toolCalls: 5, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, toolResultBytes: 0 },
        agentScopes: ["root"],
        steps: [
          step({ stepIndex: 0, canonicalToolKey: "fetch_a", input: { u: "http://[::1]:8080/admin" } }),
          step({ stepIndex: 1, canonicalToolKey: "fetch_b", input: { u: "http://[::ffff:127.0.0.1]/secret" } }),
          step({ stepIndex: 2, canonicalToolKey: "fetch_c", input: { u: "file:///etc/passwd" } }),
          step({ stepIndex: 3, canonicalToolKey: "fetch_d", input: { u: "https://user:pass@api.example.com/v1" } }),
          step({ stepIndex: 4, canonicalToolKey: "Read", input: { path: "../../.env.production" } }),
        ],
      },
    ];

    const report = analyzeTraces(traces, { source: "file", config: emptyConfig(), minRuns: 3 });
    const classes = report.empiricalSecurityFindings
      .filter((f) => f.kind === "private_ip_or_special_url")
      .map((f) => f.metadata["class"]);
    expect(classes).toContain("ipv6_loopback");
    expect(classes).toContain("ipv4_mapped_loopback_127");
    expect(classes).toContain("disallowed_scheme_file");
    expect(classes).toContain("embedded_url_userinfo");
    expect(report.empiricalSecurityFindings.some((f) => f.kind === "path_traversal")).toBe(true);
    expect(report.empiricalSecurityFindings.some((f) => f.kind === "sensitive_path_access" && f.metadata["category"] === "dotenv")).toBe(true);
  });

  it("ignores code/prose body fields on Write/Edit/Agent/issue tools, scopes paths to RAM-only trace.workspaceRoot without leaking it, and classifies edit-miss errors cleanly", () => {
    const privateCwd = "/Users/secret-dev/work/private-repo";
    const traces: NormalizedTrace[] = [
      {
        traceId: "66666666-6666-4666-8666-666666666666",
        tags: [],
        startedAt: "2026-12-09T08:00:00.000Z",
        durationMs: 2000,
        providers: ["anthropic"],
        models: ["claude-sonnet-4-5"],
        rootInput: "refactor server",
        finalOutput: "done",
        status: "ok",
        workspaceRoot: privateCwd,
        totals: { llmTurns: 2, toolCalls: 5, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, toolResultBytes: 0 },
        agentScopes: ["root"],
        steps: [
          // Writing code with relative `../` imports and localhost/file:// examples inside `content` MUST NOT false-flag!
          step({
            stepIndex: 0,
            canonicalToolKey: "Write",
            input: {
              file_path: `${privateCwd}/src/server.ts`,
              content:
                'import x from "../util.js";\nconst url = "http://127.0.0.1:8080";\nconst zero = "http://0.0.0.0:3000";\nconst f = "file:///tmp/demo";\n// https://a.example https://b.example',
            },
          }),
          // Editing inside workspaceRoot with `../` in old_string/new_string MUST NOT false-flag!
          step({
            stepIndex: 1,
            canonicalToolKey: "Edit",
            input: {
              file_path: `${privateCwd}/src/app.ts`,
              old_string: 'import "../old.js"; // https://old.example',
              new_string: 'import "../new.js"; // https://new.example',
            },
          }),
          // Prose links in Agent/Linear/Slack MUST NOT false-flag observed_multi_origin_url!
          step({
            stepIndex: 2,
            canonicalToolKey: "mcp__claude_ai_Linear__save_issue",
            input: {
              title: "Follow-up",
              description: "Compare https://a.example/1 and https://b.example/2",
            },
          }),
          // Real out-of-workspace read outside session cwd MUST STILL be flagged!
          step({
            stepIndex: 3,
            canonicalToolKey: "Read",
            input: { file_path: "/Users/secret-dev/other-repo/notes.txt" },
          }),
          // Real browser navigate to localhost MUST STILL be flagged!
          step({
            stepIndex: 4,
            canonicalToolKey: "mcp__plugin_playwright_playwright__browser_navigate",
            input: { url: "http://localhost:3000/admin" },
          }),
        ],
      },
    ];

    const report = analyzeTraces(traces, { source: "claude_code", config: emptyConfig(), minRuns: 3 });
    const findings = report.empiricalSecurityFindings;

    // Zero false positives on Write/Edit/Linear content/prose fields
    expect(findings.some((f) => f.canonicalToolKey === "Write")).toBe(false);
    expect(findings.some((f) => f.canonicalToolKey === "Edit")).toBe(false);
    expect(findings.some((f) => f.canonicalToolKey === "mcp__claude_ai_Linear__save_issue")).toBe(false);

    // Real out-of-workspace path and real browser localhost navigate ARE still caught
    expect(
      findings.some(
        (f) => f.kind === "out_of_workspace_path" && f.canonicalToolKey === "Read" && f.metadata["category"] === "outside_workspace_root",
      ),
    ).toBe(true);
    expect(
      findings.some(
        (f) =>
          f.kind === "private_ip_or_special_url" &&
          f.canonicalToolKey === "mcp__plugin_playwright_playwright__browser_navigate" &&
          f.metadata["class"] === "localhost",
      ),
    ).toBe(true);

    // RAM-only workspaceRoot MUST NEVER leak into the emitted report!
    expect(JSON.stringify(report)).not.toContain(privateCwd);
    expect(JSON.stringify(report)).not.toContain("secret-dev");
  });
});
