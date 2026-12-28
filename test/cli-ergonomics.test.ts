import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkTracesAgainstContract } from "../src/analyze/check.js";
import { attachEfficiency } from "../src/analyze/efficiency.js";
import { analyzeTraces } from "../src/analyze/pipeline.js";
import { runCli } from "../src/cli.js";
import { emptyConfig } from "../src/config.js";
import { buildExecutiveBrief } from "../src/emit/brief.js";
import { renderCheckHtmlReport, writeCheckHtmlReport } from "../src/emit/check-html.js";
import { readContractFile } from "../src/emit/contract.js";
import { diffScanReports } from "../src/emit/diff.js";
import {
  formatCheckMarkdown,
  formatCheckPrompt,
  formatPrComment,
} from "../src/emit/repair.js";
import { readScanReport } from "../src/emit/report.js";
import { loadTracesFromFile } from "../src/ingest/file.js";
import type { CheckCaseDetail } from "../src/ir/contract.js";
import { handleMcpRequest, MCP_TOOL_DEFINITIONS } from "../src/mcp/server.js";
import { diagnoseWorkflow, formatDiagnosis } from "../src/protect/diagnose.js";

let dir: string;
let stdout: string[];
let stderr: string[];
const file = (name: string) => path.join(dir, name);
const save = (name: string, data: unknown) =>
  writeFileSync(file(name), typeof data === "string" ? data : JSON.stringify(data, null, 2));

function iso(sec: number, ms = 0): string {
  return new Date(Date.UTC(2026, 11, 1, 10, 0, sec, ms)).toISOString();
}

function makeTicketTrace(
  n: number,
  opts: {
    draft?: boolean;
    skipWrite?: boolean;
    staleId?: string;
    overlapMs?: number;
    timeout?: boolean;
    stringAck?: boolean;
    slowWriteMs?: number;
    extraTokens?: number;
    tag?: string;
  } = {},
) {
  const id = `TK-SECRET-${1000 + n}`;
  const isDraft = Boolean(opts.draft);
  const obs: any[] = [
    {
      id: `root_${n}`,
      type: "SPAN",
      name: "ticket-agent",
      isRootObservation: true,
      startTime: iso(n * 10, 0),
      endTime: iso(n * 10, 2500),
    },
  ];
  if (!isDraft) {
    obs.push({
      id: `gen_${n}`,
      parentObservationId: `root_${n}`,
      type: "GENERATION",
      model: "claude-sonnet-4-5",
      startTime: iso(n * 10, 50),
      endTime: iso(n * 10, 90),
      usage: { input: 2000 + (opts.extraTokens ?? 0), output: 400 },
    });
    obs.push({
      id: `l_${n}`,
      parentObservationId: `root_${n}`,
      type: "TOOL",
      name: "tickets_lookup",
      input: { ref: `REF-${n}` },
      output: { ticket: { id } },
      startTime: iso(n * 10, 100),
      endTime: iso(n * 10, opts.overlapMs ? 500 + opts.overlapMs : 300),
    });
    if (!opts.skipWrite) {
      obs.push({
        id: `w_${n}`,
        parentObservationId: `root_${n}`,
        type: "TOOL",
        name: "tickets_route",
        input: { ticket_id: opts.staleId ?? id, queue: "billing" },
        output: opts.timeout
          ? null
          : { receipt: { acknowledged: opts.stringAck ? "true" : true } },
        level: opts.timeout ? "ERROR" : "DEFAULT",
        statusMessage: opts.timeout ? "HTTP 504 Gateway Timeout" : undefined,
        startTime: iso(n * 10, 500),
        endTime: iso(n * 10, 500 + (opts.slowWriteMs ?? 200)),
      });
    }
  }
  return {
    traceId: `raw-secret-trace-${n}`,
    tags: [`case:t${n}`, opts.tag ?? (isDraft ? "draft" : "route-required")],
    input: { prompt: `PRIVATE-PROMPT-${n}@corp.example`, ref: `REF-${n}` },
    observations: obs,
  };
}

function makeBillingTrace(n: number, opts: { skipWrite?: boolean } = {}) {
  const inv = `INV-SECRET-${2000 + n}`;
  const obs: any[] = [
    {
      id: `broot_${n}`,
      type: "SPAN",
      name: "billing-agent",
      isRootObservation: true,
      startTime: iso(n * 10, 0),
      endTime: iso(n * 10, 1500),
    },
    {
      id: `bl_${n}`,
      parentObservationId: `broot_${n}`,
      type: "TOOL",
      name: "invoice_fetch",
      input: { ref: `INVREF-${n}` },
      output: { invoice: { id: inv } },
      startTime: iso(n * 10, 100),
      endTime: iso(n * 10, 250),
    },
  ];
  if (!opts.skipWrite) {
    obs.push({
      id: `bw_${n}`,
      parentObservationId: `broot_${n}`,
      type: "TOOL",
      name: "invoice_send",
      input: { invoice_id: inv },
      output: { ok: true },
      startTime: iso(n * 10, 400),
      endTime: iso(n * 10, 600),
    });
  }
  return {
    traceId: `billing-secret-trace-${n}`,
    tags: [`case:t${100 + n}`, "billing-required"],
    input: { ref: `INVREF-${n}` },
    observations: obs,
  };
}

/** Create a no-op opener binary dir so `--open` tests never launch a real browser window. */
function makeNoopBrowserBinDir(): { binDir: string; logFile: string } {
  const binDir = file("noop-bin");
  const logFile = file("opened-files.log");
  mkdirSync(binDir, { recursive: true });
  for (const name of ["xdg-open", "open"]) {
    writeFileSync(
      path.join(binDir, name),
      `#!/usr/bin/env bash\necho "$1" >> ${JSON.stringify(logFile)}\n`,
      { mode: 0o700 },
    );
  }
  return { binDir, logFile };
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "habaki-cli-ergo-"));
  stdout = [];
  stderr = [];
  vi.spyOn(console, "log").mockImplementation(line => { stdout.push(String(line)); });
  vi.spyOn(console, "error").mockImplementation(line => { stderr.push(String(line)); });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("Markdown, Prompt, PR Comment & HTML emitters", () => {
  it("separates blocking unverified vs soft warnings, renders Affected Cases with zero PII, and produces prompt & PR comment", async () => {
    save("train.json", [1, 2, 3, 4].map(n => makeTicketTrace(n)));
    expect(await runCli([
      "protect", "--check-lookup", "--file", file("train.json"), "--out", file("rev"),
      "--selector-tag", "route-required", "--forbid-tag", "draft", "--approve",
    ])).toBe(0);
    const contract = await readContractFile(file("rev/contract.json"));
    const baseline = await readScanReport(file("rev/baseline.json"));

    save("cand.json", [
      makeTicketTrace(6),
      makeTicketTrace(8, { skipWrite: true }),
      makeTicketTrace(9, { staleId: "TK-SECRET-1006" }),
      makeTicketTrace(13, { timeout: true }),
      makeTicketTrace(16, { overlapMs: 1 }),
      makeTicketTrace(17, { slowWriteMs: 1500 }),
    ]);
    const loaded = await loadTracesFromFile(file("cand.json"), emptyConfig(), { strictEvaluation: true });
    const caseDetails: CheckCaseDetail[] = [];
    const report = checkTracesAgainstContract(loaded.traces, contract, {
      onCaseDetail: d => caseDetails.push(d),
    });
    const candScan = analyzeTraces(loaded.traces, { source: "file", config: emptyConfig() });
    attachEfficiency(candScan, loaded.traces, contract, emptyConfig());
    const diff = diffScanReports(baseline, candScan);

    const md = formatCheckMarkdown(report, undefined, { caseDetails, contractFile: contract });
    expect(md).toContain("6 traces checked · 3 failed · 1 unverified (blocks CI) · 1 soft warning");
    expect(md).toContain("## Violations");
    expect(md).toContain("## Unverified (blocks CI)");
    expect(md).toContain("## Soft Warnings (advisory)");
    expect(md).toContain("### Affected Cases");
    expect(md).toContain("case:t8");
    expect(md).toContain("case:t9");
    expect(md).toContain("ID A");
    expect(md).toContain("ID B");
    expect(md).toContain("matches case:t6's lookup");
    expect(md).toContain("1 ms overlap");
    expect(md).not.toMatch(/TK-SECRET|PRIVATE-PROMPT|raw-secret-trace|corp\.example/);

    const prompt = formatCheckPrompt(report, { caseDetails, contractFile: contract });
    expect(prompt).toContain("Fix the agent workflow issues caught by habaki:");
    expect(prompt).toContain("case:t9");
    expect(prompt).toContain("ID A");
    expect(prompt).toContain("ID B");
    expect(prompt).toContain("1 ms overlap");
    expect(prompt).toContain("habaki check --contract review/contract.json");
    expect(prompt).not.toMatch(/TK-SECRET|PRIVATE-PROMPT|raw-secret-trace|corp\.example/);

    const pr = formatPrComment(report, {
      caseDetails,
      contractFile: contract,
      diff,
      efficiency: candScan.summary.efficiency,
    });
    expect(pr.startsWith("<!-- habaki-pr-comment -->")).toBe(true);
    expect(pr).toContain("FAIL");
    expect(pr).toContain("**Rule:**");
    expect(pr).toContain("### Affected Cases");
    expect(pr).toContain("### Cost per Verified Completion & Diff");
    expect(pr).toContain("<details>");
    expect(pr).toContain("<summary>Copy fix prompt for Claude Code / Codex / Cursor</summary>");
    expect(pr).not.toMatch(/TK-SECRET|PRIVATE-PROMPT|raw-secret-trace|corp\.example/);

    // Adversarial PII injection into CheckCaseDetail fields must NEVER leak
    const dirtyCase: CheckCaseDetail = {
      ...caseDetails[2]!,
      caseLabel: "secret@evil.example",
      traceRef: "secret-trace-999",
      offendingTool: "https://internal.corp/secret-endpoint",
      observedReply: "leaked=Bearer_sk-secret-token",
      detail: "RAW SECRET DETAIL",
      fix: "RAW SECRET FIX",
    };
    const dirtyMd = formatCheckMarkdown(report, undefined, { caseDetails: [dirtyCase], contractFile: contract });
    const dirtyPrompt = formatCheckPrompt(report, { caseDetails: [dirtyCase], contractFile: contract });
    const dirtyPr = formatPrComment(report, { caseDetails: [dirtyCase], contractFile: contract });
    for (const out of [dirtyMd, dirtyPrompt, dirtyPr]) {
      expect(out).not.toMatch(/evil\.example|secret-trace-999|internal\.corp|Bearer_sk|RAW SECRET/);
    }
  });

  it("renders Copy PR Markdown button in HTML and enforces symlink-safe --force overwrite", async () => {
    save("train.json", [1, 2, 3, 4].map(n => makeTicketTrace(n)));
    expect(await runCli([
      "protect", "--check-lookup", "--file", file("train.json"), "--out", file("rev"),
      "--all-traces", "--approve",
    ])).toBe(0);
    const contract = await readContractFile(file("rev/contract.json"));
    const loaded = await loadTracesFromFile(file("train.json"), emptyConfig(), { strictEvaluation: true });
    const details: CheckCaseDetail[] = [];
    const report = checkTracesAgainstContract(loaded.traces, contract, { onCaseDetail: d => details.push(d) });
    const html = renderCheckHtmlReport({ report, contractFile: contract, caseDetails: details });

    expect(html).toContain('id="copy-pr-md"');
    expect(html).toContain("Copy PR Markdown");
    expect(html).toContain("Content-Security-Policy");
    expect(html).toMatch(/\.head-actions\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(html).toMatch(/\.privacy-tag\s*\{[^}]*white-space:\s*nowrap/);
    expect(html).toMatch(/\.theme-btn\s*\{[^}]*white-space:\s*nowrap/);
    expect(html).not.toMatch(/<(?:script|link|img)[^>]+https?:\/\//i);
    expect(html).not.toMatch(/TK-SECRET|PRIVATE-PROMPT|raw-secret-trace/);

    // Default refuses overwrite, overwrite: true succeeds with 0600, symlink ALWAYS refused
    const outPath = file("check.html");
    await writeCheckHtmlReport(html, outPath);
    expect(statSync(outPath).mode & 0o777).toBe(0o600);
    await expect(writeCheckHtmlReport(html, outPath)).rejects.toThrow();
    await writeCheckHtmlReport(html + "<!-- updated -->", outPath, { overwrite: true });
    expect(readFileSync(outPath, "utf8")).toContain("<!-- updated -->");
    expect(statSync(outPath).mode & 0o777).toBe(0o600);

    const victim = file("victim.html");
    writeFileSync(victim, "keep-me");
    const link = file("link.html");
    symlinkSync(victim, link);
    await expect(writeCheckHtmlReport(html, link, { overwrite: true })).rejects.toThrow(/symlink/i);
    expect(readFileSync(victim, "utf8")).toBe("keep-me");
  });
});

describe("Unified check gate, multi-workflow --dir, --force, --open, rebaseline & showcase", () => {
  it("runs unified habaki check --baseline with --max-total-usd, --allow-performance-drift, --format prompt|pr-comment, and --force", async () => {
    save("suite.json", [1, 2, 3, 4].map(n => makeTicketTrace(n)));
    expect(await runCli([
      "protect", "--check-lookup", "--file", file("suite.json"), "--out", file("rev"),
      "--selector-tag", "route-required", "--approve",
    ])).toBe(0);

    // 1. Clean candidate passes unified check + baseline diff in text, markdown, pr-comment, json
    stdout.length = 0;
    expect(await runCli([
      "check", "--offline", "--no-config",
      "--contract", file("rev/contract.json"),
      "--baseline", file("rev/baseline.json"),
      "--file", file("suite.json"),
      "--format", "pr-comment",
    ])).toBe(0);
    const cleanPr = stdout.at(-1)!;
    expect(cleanPr.startsWith("<!-- habaki-pr-comment -->")).toBe(true);
    expect(cleanPr).toContain("PASS");
    expect(cleanPr).toContain("Cost per Verified Completion & Diff");

    // 2. Budget exceeded fails unified gate even though contract check passes
    stdout.length = 0;
    expect(await runCli([
      "check", "--offline", "--no-config",
      "--contract", file("rev/contract.json"),
      "--baseline", file("rev/baseline.json"),
      "--max-total-usd", "0",
      "--file", file("suite.json"),
      "--format", "json",
    ])).toBe(1);
    const budgetJson = JSON.parse(stdout.at(-1)!);
    expect(budgetJson.passed).toBe(false);
    expect(budgetJson.diff.regressionReasons).toContain("total_budget_exceeded");

    // 3. Latency drift fails by default with --baseline, passes with --allow-performance-drift
    save("slow.json", [1, 2, 3, 4].map(n => makeTicketTrace(n, { slowWriteMs: 2500 })));
    stdout.length = 0;
    expect(await runCli([
      "check", "--offline", "--no-config",
      "--contract", file("rev/contract.json"),
      "--baseline", file("rev/baseline.json"),
      "--file", file("slow.json"),
    ])).toBe(1);
    stdout.length = 0;
    expect(await runCli([
      "check", "--offline", "--no-config",
      "--contract", file("rev/contract.json"),
      "--baseline", file("rev/baseline.json"),
      "--allow-performance-drift",
      "--file", file("slow.json"),
    ])).toBe(0);
    expect(stdout.at(-1)).toContain("does not fail");

    // 4. --format prompt outputs coding-agent brief for failing run
    save("broken.json", [
      makeTicketTrace(1),
      makeTicketTrace(2, { skipWrite: true }),
      makeTicketTrace(3),
      makeTicketTrace(4),
    ]);
    stdout.length = 0;
    expect(await runCli([
      "check", "--offline", "--no-config",
      "--contract", file("rev/contract.json"),
      "--file", file("broken.json"),
      "--format", "prompt",
    ])).toBe(1);
    expect(stdout.at(-1)).toContain("Fix the agent workflow issues caught by habaki:");
    expect(stdout.at(-1)).toContain("case:t2");

    // 5. --html without --force fails with helpful hint; --force overwrites regular file; symlink rejected
    const htmlFile = file("report.html");
    expect(await runCli([
      "check", "--offline", "--no-config",
      "--contract", file("rev/contract.json"),
      "--file", file("suite.json"),
      "--html", htmlFile,
    ])).toBe(0);

    stderr.length = 0;
    expect(await runCli([
      "check", "--offline", "--no-config",
      "--contract", file("rev/contract.json"),
      "--file", file("suite.json"),
      "--html", htmlFile,
    ])).toBe(1);
    expect(stderr.join("\n")).toContain("pass --force to overwrite an existing regular file");

    expect(await runCli([
      "check", "--offline", "--no-config",
      "--contract", file("rev/contract.json"),
      "--file", file("suite.json"),
      "--html", htmlFile,
      "--force",
    ])).toBe(0);

    const target = file("do-not-touch.html");
    writeFileSync(target, "ORIGINAL");
    const sym = file("sym.html");
    symlinkSync(target, sym);
    expect(await runCli([
      "check", "--offline", "--no-config",
      "--contract", file("rev/contract.json"),
      "--file", file("suite.json"),
      "--html", sym,
      "--force",
    ])).toBe(1);
    expect(readFileSync(target, "utf8")).toBe("ORIGINAL");
  });

  it("supports habaki check --open and habaki protect --open without requiring --html", async () => {
    const { binDir, logFile } = makeNoopBrowserBinDir();
    save("suite.json", [1, 2, 3, 4].map(n => makeTicketTrace(n)));
    const cli = path.resolve("dist/cli.js");
    const env = { ...process.env, PATH: binDir + path.delimiter + process.env.PATH, TMPDIR: dir, TEMP: dir, TMP: dir };

    const runSub = (args: string[]) => new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [cli, ...args], { cwd: dir, env });
      let out = "";
      let err = "";
      child.stdout.on("data", d => { out += d; });
      child.stderr.on("data", d => { err += d; });
      child.on("error", reject);
      child.on("close", code => resolve({ code, out, err }));
    });

    const pRes = await runSub([
      "protect", "--check-lookup", "--file", file("suite.json"), "--out", file("rev"),
      "--selector-tag", "route-required", "--open", "--approve",
    ]);
    expect(pRes.code, pRes.err).toBe(0);
    expect(pRes.out).toContain("Opened visual review report");

    const cRes = await runSub([
      "check", "--offline", "--no-config",
      "--contract", file("rev/contract.json"),
      "--file", file("suite.json"),
      "--open",
    ]);
    expect(cRes.code, cRes.err).toBe(0);

    // Wait briefly for detached opener script to append path
    await new Promise(r => setTimeout(r, 200));
    const opened = readFileSync(logFile, "utf8").trim().split(/\r?\n/).filter(Boolean);
    expect(opened.length).toBeGreaterThanOrEqual(2);
    expect(opened.some(p => p.endsWith("habaki-protect-preview.html"))).toBe(true);
    expect(opened.some(p => p.endsWith("habaki-check-report.html"))).toBe(true);
  }, 20_000);

  it("runs multi-workflow habaki check --dir across subdirectories", async () => {
    save("tickets.json", [1, 2, 3, 4].map(n => makeTicketTrace(n)));
    save("billing.json", [1, 2, 3, 4].map(n => makeBillingTrace(n)));
    mkdirSync(file("reviews"));

    expect(await runCli([
      "protect", "--check-lookup", "--file", file("tickets.json"), "--out", file("reviews/tickets"),
      "--selector-tag", "route-required", "--approve",
    ])).toBe(0);
    expect(await runCli([
      "protect", "--check-lookup", "--file", file("billing.json"), "--out", file("reviews/billing"),
      "--selector-tag", "billing-required", "--approve",
    ])).toBe(0);

    // Combined clean export -> both workflows pass
    save("all-clean.json", [
      ...[1, 2, 3, 4].map(n => makeTicketTrace(n)),
      ...[1, 2, 3, 4].map(n => makeBillingTrace(n)),
    ]);
    stdout.length = 0;
    expect(await runCli([
      "check", "--offline", "--no-config",
      "--dir", file("reviews"),
      "--file", file("all-clean.json"),
    ])).toBe(0);
    expect(stdout.at(-1)).toContain("2/2 workflows passed");
    expect(stdout.at(-1)).toContain("billing");
    expect(stdout.at(-1)).toContain("tickets");

    // Break billing workflow -> exits 1 and flags billing while tickets stays PASS
    save("one-broken.json", [
      ...[1, 2, 3, 4].map(n => makeTicketTrace(n)),
      makeBillingTrace(1),
      makeBillingTrace(2, { skipWrite: true }),
      makeBillingTrace(3),
      makeBillingTrace(4),
    ]);
    stdout.length = 0;
    expect(await runCli([
      "check", "--offline", "--no-config",
      "--dir", file("reviews"),
      "--file", file("one-broken.json"),
      "--format", "json",
    ])).toBe(1);
    const multiJson = JSON.parse(stdout.at(-1)!);
    expect(multiJson.passed).toBe(false);
    expect(multiJson.workflowsChecked).toBe(2);
    expect(multiJson.workflows.find((w: any) => w.workflow === "tickets").passed).toBe(true);
    expect(multiJson.workflows.find((w: any) => w.workflow === "billing").passed).toBe(false);
  });

  it("refreshes baseline via habaki rebaseline only when check passes and enforces overwrite/symlink safety", async () => {
    save("suite.json", [1, 2, 3, 4].map(n => makeTicketTrace(n)));
    expect(await runCli([
      "protect", "--check-lookup", "--file", file("suite.json"), "--out", file("rev"),
      "--selector-tag", "route-required", "--approve",
    ])).toBe(0);

    // Broken traces are refused
    save("broken.json", [
      makeTicketTrace(1),
      makeTicketTrace(2, { skipWrite: true }),
      makeTicketTrace(3),
      makeTicketTrace(4),
    ]);
    const originalBaseline = readFileSync(file("rev/baseline.json"), "utf8");
    stderr.length = 0;
    expect(await runCli([
      "rebaseline", "--offline", "--no-config",
      "--contract", file("rev/contract.json"),
      "--file", file("broken.json"),
      "--out", file("rev/baseline.json"),
      "--force",
    ])).toBe(1);
    expect(stderr.join("\n")).toContain("Refusing to rebaseline");
    expect(readFileSync(file("rev/baseline.json"), "utf8")).toBe(originalBaseline);

    // Existing file without --force is refused
    save("expanded.json", [1, 2, 3, 4, 5].map(n => makeTicketTrace(n)));
    expect(await runCli([
      "rebaseline", "--offline", "--no-config",
      "--contract", file("rev/contract.json"),
      "--file", file("expanded.json"),
      "--out", file("rev/baseline.json"),
    ])).toBe(1);

    // With --force updates baseline cleanly with 0600 perms and zero raw trace IDs / traceRefs
    expect(await runCli([
      "rebaseline", "--offline", "--no-config",
      "--contract", file("rev/contract.json"),
      "--file", file("expanded.json"),
      "--out", file("rev/baseline.json"),
      "--force",
    ])).toBe(0);
    expect(statSync(file("rev/baseline.json")).mode & 0o777).toBe(0o600);
    const updatedText = readFileSync(file("rev/baseline.json"), "utf8");
    expect(updatedText).not.toMatch(/raw-secret-trace|PRIVATE-PROMPT|TK-SECRET/);
    const updated = await readScanReport(file("rev/baseline.json"));
    expect(updated.summary.tracesClosed).toBe(5);
    expect(updated.summary.efficiency).toMatchObject({ eligible: 5, succeeded: 5, failed: 0 });
    expect(updated.clusters.every(c => c.traceRefs.length === 0)).toBe(true);

    // Symlink refused even with --force
    const victim = file("victim.json");
    writeFileSync(victim, "PROTECTED");
    const sym = file("sym-baseline.json");
    symlinkSync(victim, sym);
    expect(await runCli([
      "rebaseline", "--offline", "--no-config",
      "--contract", file("rev/contract.json"),
      "--file", file("expanded.json"),
      "--out", sym,
      "--force",
    ])).toBe(1);
    expect(readFileSync(victim, "utf8")).toBe("PROTECTED");
  });

  it("runs habaki showcase offline in RAM, catches all silent bug classes, shows recovery, and writes safe HTML", async () => {
    const outHtml = file("showcase.html");
    stdout.length = 0;
    expect(await runCli(["showcase", "--html", outHtml, "--no-color"])).toBe(0);
    const out = stdout.join("\n");
    expect(out).toContain("habaki showcase: agent failures that raise no error");
    expect(out).toContain("4 failures · 2 can't tell");
    expect(out).toContain("(4 failures, 2 can't tell, 1 clean pass, 1 draft guard)");
    expect(out).toContain("case:t8");
    expect(out).toContain("case:t9");
    expect(out).toContain("ID A");
    expect(out).toContain("ID B");
    expect(out).toContain("matches case:t6's lookup");
    expect(out).toContain("case:t10");
    expect(out).toContain("case:t13");
    expect(out).toContain("case:t14");
    expect(out).toContain("case:t16");
    expect(out).toContain("1 ms overlap");
    expect(out).toContain("case:t7");
    expect(out).toContain("FIXED");
    expect(out).toContain("1/3 → 3/3");
    // Zero raw synthetic ticket IDs leaked!
    expect(out).not.toMatch(/TK-4318|TK-1073|TK-5029|WEB-201|APP-351/);

    expect(existsSync(outHtml)).toBe(true);
    expect(statSync(outHtml).mode & 0o777).toBe(0o600);
    const html = readFileSync(outHtml, "utf8");
    expect(html).toContain("Sample: failures that raise no error");
    expect(html).toContain("Copy PR Markdown");
    expect(html).not.toMatch(/TK-4318|TK-1073|WEB-201/);

    // Overwrite requires --force
    expect(await runCli(["showcase", "--html", outHtml])).toBe(1);
    expect(await runCli(["showcase", "--html", outHtml, "--force"])).toBe(0);
  });
});

describe("Diagnose updates, protect confirmation prompt, brief focus, demo paths & bare habaki note", () => {
  it("updates outsideContractScope dynamically with forbid flags and adds interactive tip on needs_flags", async () => {
    save("train.json", [1, 2, 3].map(n => makeTicketTrace(n)));
    save("held.json", [makeTicketTrace(4)]);
    const trainLoaded = await loadTracesFromFile(file("train.json"), emptyConfig(), { strictEvaluation: true });
    const heldLoaded = await loadTracesFromFile(file("held.json"), emptyConfig(), { strictEvaluation: true });

    const withForbid = diagnoseWorkflow({
      choices: { selectorTags: ["route-required"], forbidTags: ["draft"], successEquals: true },
      hasConfig: false,
      hasHoldout: true,
      config: emptyConfig(),
      train: { traces: trainLoaded.traces, format: "langfuse" },
      held: { traces: heldLoaded.traces, format: "langfuse" },
    });
    expect(withForbid.outsideContractScope).toContain(
      "What the runs that must not act do otherwise. The rule only checks that they don't take this action",
    );
    expect(withForbid.outsideContractScope).not.toContain("Runs without the tag after --selector-tag");

    // needs_flags diagnosis prints the interactive terminal tip without leaking private names
    save("mixed.json", [...[1, 2, 3].map(n => makeTicketTrace(n)), makeTicketTrace(5, { draft: true })]);
    const mixedLoaded = await loadTracesFromFile(file("mixed.json"), emptyConfig(), { strictEvaluation: true });
    const needs = diagnoseWorkflow({
      choices: { successEquals: true },
      hasConfig: false,
      hasHoldout: true,
      config: emptyConfig(),
      train: { traces: mixedLoaded.traces, format: "langfuse" },
      held: { traces: heldLoaded.traces, format: "langfuse" },
    });
    expect(needs.verdict).toBe("needs_flags");
    const formatted = formatDiagnosis(needs);
    expect(formatted).toContain("Tip: run habaki protect --file <export> --out ./review in a terminal to see which runs these are.");
    expect(formatDiagnosis({ ...needs, reason: "ambiguous_acknowledgement", next: { ...needs.next, fix: "flags" } }))
      .toContain("Tip: run habaki protect --file <export> --out ./review in a terminal, and habaki asks you what it needs to know.");
    expect(formatted).not.toMatch(/TK-SECRET|PRIVATE-PROMPT|raw-secret-trace/);
  });

  it("prompts with [y/approve = save, Enter/n = cancel] and cancels immediately on bare Enter", async () => {
    save("suite.json", [1, 2, 3, 4].map(n => makeTicketTrace(n)));
    const cli = pathToFileURL(path.resolve("dist/cli.js")).href;
    const reviewDir = file("cancelled-review");
    const args = ["protect", "--check-lookup", "--file", file("suite.json"), "--out", reviewDir, "--selector-tag", "route-required"];

    const child = spawn(process.execPath, [
      "--input-type=module", "--eval", `
        import { runCli } from ${JSON.stringify(cli)};
        for (const s of [process.stdin, process.stdout]) Object.defineProperty(s, "isTTY", { value: true });
        process.exitCode = await runCli(${JSON.stringify(args)});
      `,
    ], { cwd: dir, env: { ...process.env, CI: "" }, timeout: 12_000 });

    let out = "";
    let sent = false;
    child.stdout.on("data", chunk => {
      out += chunk.toString("utf8");
      if (!sent && out.includes("Save this test? [y/approve = save, Enter/n = cancel] > ")) {
        sent = true;
        child.stdin.write("\n");
      }
    });
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    expect(code).toBe(0);
    expect(sent).toBe(true);
    expect(out).toContain("Preview only. Nothing saved.");
    expect(existsSync(reviewDir)).toBe(false);
  }, 15_000);

  it("suppresses workflow-compilation nags on contract-backed scans and eliminates <tools.json> placeholders in habaki demo", async () => {
    save("suite.json", [1, 2, 3, 4].map(n => makeTicketTrace(n)));
    expect(await runCli([
      "protect", "--check-lookup", "--file", file("suite.json"), "--out", file("rev"),
      "--selector-tag", "route-required", "--approve",
    ])).toBe(0);
    const contract = await readContractFile(file("rev/contract.json"));
    const loaded = await loadTracesFromFile(file("suite.json"), emptyConfig(), { strictEvaluation: true });
    const scanReport = analyzeTraces(loaded.traces, { source: "file", config: emptyConfig() });
    attachEfficiency(scanReport, loaded.traces, contract, emptyConfig());

    const brief = buildExecutiveBrief(scanReport);
    expect(brief.actions.some(a => a.headline.includes("Verify tool policies to unlock workflow compilation"))).toBe(false);

    // habaki demo replaces <tools.json> and <traces.json> placeholders with real bundled paths
    stdout.length = 0;
    expect(await runCli(["demo", "--html", file("demo.html"), "--no-color"])).toBe(0);
    const demoOut = stdout.join("\n");
    expect(demoOut).not.toContain("<tools.json>");
    expect(demoOut).not.toContain("<traces.json>");
  });

  it("prints a clear 1-line orientation note on bare habaki invocation", async () => {
    const fakeHome = file("empty-home");
    mkdirSync(fakeHome);
    const cli = path.resolve("dist/cli.js");
    const { out, err } = await new Promise<{ out: string; err: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [cli], {
        cwd: dir,
        env: {
          HOME: fakeHome,
          PATH: process.env.PATH,
          CI: "1",
          TMPDIR: dir,
          CLAUDE_CONFIG_DIR: path.join(fakeHome, ".claude"),
          CODEX_HOME: path.join(fakeHome, ".codex"),
          FACTORY_HOME: path.join(fakeHome, ".factory"),
          ANTIGRAVITY_HOME: path.join(fakeHome, ".antigravity"),
          GEMINI_CLI_HOME: path.join(fakeHome, ".gemini"),
          XDG_DATA_HOME: path.join(fakeHome, ".local/share"),
          CURSOR_DATA_DIR: path.join(fakeHome, ".cursor"),
        },
      });
      let text = "";
      let errors = "";
      child.stdout.on("data", d => { text += d; });
      child.stderr.on("data", d => { errors += d; });
      child.on("error", reject);
      child.on("close", () => resolve({ out: text, err: errors }));
    });
    expect(err).toBe("Reviewing coding agent sessions from the last 14 days. Nothing leaves this machine.\n");
    expect(out).toContain("habaki showcase");
    expect(out).toContain("habaki protect --file good.jsonl\n");
    expect(out).toContain("habaki --help");
  });
});

describe("MCP server autonomous self-heal tools", () => {
  it("exposes habaki_schema_audit, habaki_protect_diagnose, habaki_doctor read-only and upgrades habaki_check", async () => {
    expect(MCP_TOOL_DEFINITIONS.map(t => t.name)).toEqual(expect.arrayContaining([
      "habaki_schema_audit",
      "habaki_protect_diagnose",
      "habaki_doctor",
    ]));
    for (const def of MCP_TOOL_DEFINITIONS) {
      expect(def.annotations).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
    }

    // 1. habaki_schema_audit (offline local catalog only)
    const auditResp = await handleMcpRequest({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: {
        name: "habaki_schema_audit",
        arguments: { catalogPath: path.resolve("examples/demo-mcp-catalog.json"), format: "markdown" },
      },
    });
    const auditRes = auditResp?.result as { isError?: boolean; content: Array<{ text: string }>; structuredContent: { grade: string; score: number } };
    expect(auditRes.isError).toBeUndefined();
    expect(auditRes.structuredContent.grade).toMatch(/^[A-F]$/);
    expect(auditRes.content[0]!.text).toContain("Tool schema costs and safety annotations");

    // 2. habaki_protect_diagnose (strictly privacy-safe closed-set output, zero sentinel leakage!)
    save("zqxtrain.json", [1, 2, 3].map(n => makeTicketTrace(n)));
    save("zqxheld.json", [makeTicketTrace(4)]);
    const diagResp = await handleMcpRequest({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "habaki_protect_diagnose",
        arguments: { file: file("zqxtrain.json"), holdout: file("zqxheld.json") },
      },
    });
    const diagRes = diagResp?.result as { isError?: boolean; content: Array<{ text: string }>; structuredContent: { verdict: string } };
    expect(diagRes.isError).toBeUndefined();
    expect(diagRes.structuredContent.verdict).toBe("eligible");
    expect(JSON.stringify(diagRes)).not.toMatch(/zqx|TK-SECRET|PRIVATE-PROMPT|raw-secret-trace/i);

    // It judges the plain rule first, as the command does.
    const diagnose = async (more: Record<string, unknown>) => {
      const response = await handleMcpRequest({ jsonrpc: "2.0", id: 12, method: "tools/call", params: {
        name: "habaki_protect_diagnose", arguments: { file: file("zqxtrain.json"), holdout: file("zqxheld.json"), ...more },
      } });
      return JSON.stringify(response);
    };
    const plain = await diagnose({});
    expect(plain).toContain("not part of the plain rule");
    expect(await diagnose({ checkLookup: true })).not.toContain("plain rule");
    expect(await diagnose({ idSeenEarlier: true })).toContain("somewhere earlier in the run");
    expect(await diagnose({ idSeenEarlier: true, requiredArg: "ticket_id" })).toContain("somewhere earlier in the run");
    expect(await diagnose({ idSeenEarlier: true, checkLookup: true })).toContain("idSeenEarlier is an extra check for the plain rule");

    // 3. habaki_doctor (read-only)
    const docResp = await handleMcpRequest({
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: { name: "habaki_doctor", arguments: { since: "7d" } },
    });
    const docRes = docResp?.result as { isError?: boolean; content: Array<{ text: string }>; structuredContent: { agents: unknown[] } };
    expect(docRes.isError).toBeUndefined();
    expect(docRes.content[0]!.text).toContain("Local Environment Check");
    expect(docRes.structuredContent.agents).toHaveLength(7);

    // 4. Upgraded habaki_check with format="prompt" and sanitized caseDetails in structuredContent
    save("suite.json", [1, 2, 3, 4].map(n => makeTicketTrace(n)));
    expect(await runCli([
      "protect", "--check-lookup", "--file", file("suite.json"), "--out", file("rev"),
      "--selector-tag", "route-required", "--approve",
    ])).toBe(0);
    save("bugs.json", [
      makeTicketTrace(6),
      makeTicketTrace(9, { staleId: "TK-SECRET-1006" }),
      makeTicketTrace(16, { overlapMs: 1 }),
    ]);
    const checkResp = await handleMcpRequest({
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: {
        name: "habaki_check",
        arguments: {
          contractPath: file("rev/contract.json"),
          source: "file",
          path: file("bugs.json"),
          format: "prompt",
        },
      },
    });
    const checkRes = checkResp?.result as {
      isError?: boolean;
      content: Array<{ text: string }>;
      structuredContent: {
        passed: boolean;
        caseDetails: Array<{
          caseLabel: string;
          status: string;
          reason?: string;
          timingOverlapMs?: number;
          idComparison?: { lookupToken: string; writeToken: string; matchedCaseLabel?: string };
          fix?: string;
        }>;
      };
    };
    expect(checkRes.isError).toBeUndefined();
    expect(checkRes.structuredContent.passed).toBe(false);
    expect(checkRes.content[0]!.text).toContain("Fix the agent workflow issues caught by habaki:");
    expect(checkRes.content[0]!.text).toContain("ID A");
    expect(checkRes.content[0]!.text).toContain("1 ms overlap");

    const t9 = checkRes.structuredContent.caseDetails.find(c => c.caseLabel === "case:t9");
    expect(t9).toMatchObject({
      caseLabel: "case:t9",
      status: "failed",
      reason: "write_precondition_uncorrelated",
      idComparison: { lookupToken: "ID A", writeToken: "ID B", matchedCaseLabel: "case:t6" },
    });
    expect(t9?.fix).toBeTruthy();

    const t16 = checkRes.structuredContent.caseDetails.find(c => c.caseLabel === "case:t16");
    expect(t16).toMatchObject({
      caseLabel: "case:t16",
      status: "failed",
      reason: "write_precondition_missing",
      timingOverlapMs: 1,
    });

    // Zero raw trace IDs, secrets, or prompts in MCP response!
    expect(JSON.stringify(checkRes)).not.toMatch(/raw-secret-trace|TK-SECRET|PRIVATE-PROMPT|corp\.example/);
  });

  it("Round 2 QA polish: --dir markdown headings, --before CheckReport hint, known unknown flag, non-HTTP error prose, unpriced PR comment, protect next-step & MCP contractPath description", async () => {
    // 1. MCP habaki_check contractPath description mentions review/contract.json
    const checkTool = MCP_TOOL_DEFINITIONS.find(t => t.name === "habaki_check");
    expect(checkTool?.inputSchema.properties.contractPath.description).toContain("review/contract.json");

    // 2. Non-interactive protect prints clean review/contract.json + --baseline without literal "--out" or "<out>"
    save("tickets.json", [1, 2, 3, 4].map(n => makeTicketTrace(n)));
    save("billing.json", [1, 2, 3, 4].map(n => makeBillingTrace(n)));
    mkdirSync(file("reviews"));

    stdout.length = 0;
    expect(await runCli([
      "protect", "--check-lookup", "--file", file("tickets.json"), "--out", file("reviews/tickets"),
      "--selector-tag", "route-required", "--approve",
    ])).toBe(0);
    const protectOut = stdout.join("\n");
    expect(protectOut).not.toContain("in --out");
    expect(protectOut).not.toContain("<out>/contract.json");
    expect(protectOut).toContain("--contract review/contract.json --baseline review/baseline.json");

    expect(await runCli([
      "protect", "--check-lookup", "--file", file("billing.json"), "--out", file("reviews/billing"),
      "--selector-tag", "billing-required", "--approve",
    ])).toBe(0);

    // 3. check --dir --format markdown demotes embedded headings (zero H1 under H3) & uses workflow's contract path
    save("one-broken.json", [
      ...[1, 2, 3, 4].map(n => makeTicketTrace(n)),
      makeBillingTrace(1),
      makeBillingTrace(2, { skipWrite: true }),
      makeBillingTrace(3),
      makeBillingTrace(4),
    ]);
    stdout.length = 0;
    expect(await runCli([
      "check", "--offline", "--no-config",
      "--dir", file("reviews"),
      "--file", file("one-broken.json"),
      "--format", "markdown",
    ])).toBe(1);
    const dirMd = stdout.at(-1)!;
    expect(dirMd).not.toMatch(/^# /m);
    expect(dirMd).toContain("#### Workflow check · Fail");
    expect(dirMd).toContain("billing/contract.json");

    // 4. Unpriced diff in formatPrComment uses "### Baseline Comparison" and omits empty cost rows
    const billingContract = await readContractFile(file("reviews/billing/contract.json"));
    const billingBaseline = await readScanReport(file("reviews/billing/baseline.json"));
    const billingLoaded = await loadTracesFromFile(file("billing.json"), emptyConfig(), { strictEvaluation: true });
    const billingScan = analyzeTraces(billingLoaded.traces, { source: "file", config: emptyConfig() });
    attachEfficiency(billingScan, billingLoaded.traces, billingContract, emptyConfig());
    const unpricedDiff = diffScanReports(billingBaseline, billingScan);
    const billingCheck = checkTracesAgainstContract(billingLoaded.traces, billingContract);
    const unpricedPr = formatPrComment(billingCheck, { contractFile: billingContract, diff: unpricedDiff });
    expect(unpricedPr).toContain("### Baseline Comparison");
    expect(unpricedPr).not.toContain("### Cost per Verified Completion & Diff");
    expect(unpricedPr).not.toContain("Cost per completion");
    expect(unpricedPr).toContain("| unchanged |");

    // 5. Non-HTTP custom tool error (errorClass="other") never emits "failed with other." or "Propagate other"
    const customErrTrace = makeBillingTrace(9);
    customErrTrace.observations[2]!.level = "ERROR";
    customErrTrace.observations[2]!.statusMessage = "Custom widget error";
    customErrTrace.observations[2]!.output = null;
    save("custom-err.json", [customErrTrace]);
    const customLoaded = await loadTracesFromFile(file("custom-err.json"), emptyConfig(), { strictEvaluation: true });
    const errDetails: CheckCaseDetail[] = [];
    checkTracesAgainstContract(customLoaded.traces, billingContract, { onCaseDetail: d => errDetails.push(d) });
    expect(errDetails[0]?.detail).toContain("failed with a tool error.");
    expect(errDetails[0]?.detail).not.toContain("failed with other");
    expect(errDetails[0]?.fix).toContain("Propagate the error");
    expect(errDetails[0]?.fix).not.toContain("Propagate other");

    // 6. Unknown known flag names the flag safely; unknown arbitrary/private flag is NOT echoed
    stderr.length = 0;
    expect(await runCli(["scan", "--quiet", "--offline", "--no-config"])).toBe(1);
    expect(stderr.join("\n")).toContain('Unrecognized flag "--quiet" for scan.');

    stderr.length = 0;
    expect(await runCli(["scan", "--PRIVATE_SECRET_FLAG", "--offline", "--no-config"])).toBe(1);
    expect(stderr.join("\n")).toContain("Unrecognized flag for scan.");
    expect(stderr.join("\n")).not.toContain("PRIVATE_SECRET_FLAG");

    // 7. Passing a saved CheckReport JSON to check --before prints actionable hint pointing to habaki share
    const savedCheckJson = file("saved-check.json");
    expect(await runCli([
      "check", "--offline", "--no-config",
      "--contract", file("reviews/tickets/contract.json"),
      "--file", file("tickets.json"),
      "--out", savedCheckJson,
    ])).toBe(0);
    stderr.length = 0;
    expect(await runCli([
      "check", "--offline", "--no-config",
      "--contract", file("reviews/tickets/contract.json"),
      "--file", file("tickets.json"),
      "--before", savedCheckJson,
    ])).toBe(1);
    expect(stderr.join("\n")).toContain('habaki share --from-check after.json --before before.json');

    // 8. habaki scan --file examples/demo-traces.json emits zero "<tools.json>" placeholder & aligns "Unit cost "
    stdout.length = 0;
    expect(await runCli([
      "scan", "--file", path.resolve("examples/demo-traces.json"), "--offline", "--no-config", "--no-color",
    ])).toBe(0);
    const scanOut = stdout.join("\n");
    expect(scanOut).not.toContain("<tools.json>");
    expect(scanOut).toContain("Unit cost $");
    expect(scanOut).not.toContain("Unit cost  $");
  });

  it("Phase 1 P0 integrity: consistent gate verdict across all surfaces, cost-paradox delta, drift PR comment, forbid-tag bypasses, --dir budget/--out, and rebaseline guards", async () => {
    // 1. Protect a priced ticket workflow with --selector-tag + --forbid-tag
    const pricedTicket = (n: number, opts?: { skipWrite?: boolean; slowMs?: number; extraTags?: string[] }) => {
      const t = makeTicketTrace(n, { skipWrite: opts?.skipWrite });
      t.tags = [...t.tags, ...(opts?.extraTags ?? [])];
      if (opts?.slowMs) {
        const writeObs = t.observations.at(-1)!;
        writeObs.endTime = `2026-12-01T10:0${n}:0${5 + Math.floor(opts.slowMs / 1000)}.000Z`;
      }
      t.observations.splice(1, 0, {
        id: `gen-${n}`,
        traceId: t.traceId,
        parentObservationId: `root-${n}`,
        type: "GENERATION",
        model: "claude-sonnet-4-5",
        startTime: `2026-12-01T10:0${n}:00.010Z`,
        endTime: `2026-12-01T10:0${n}:00.050Z`,
        usage: { input: 50_000, output: 2_000 },
      } as never);
      return t;
    };

    const draftClean = (n: number) => ({
      traceId: `trace-draft-${n}`,
      name: "ticket-routing",
      tags: [`case:t${n}`, "draft"],
      input: { ref: `DRAFT-${n}`, state: "draft" },
      observations: [],
    });

    const baselineSuite = [1, 2, 3, 4].map(n => pricedTicket(n));
    baselineSuite.push(draftClean(5) as never);
    save("p1-base.json", baselineSuite);

    mkdirSync(file("p1-reviews"));
    expect(await runCli([
      "protect", "--check-lookup", "--file", file("p1-base.json"), "--out", file("p1-reviews/tickets"),
      "--selector-tag", "route-required", "--forbid-tag", "draft", "--approve",
    ])).toBe(0);

    const contractPath = file("p1-reviews/tickets/contract.json");
    const baselinePath = file("p1-reviews/tickets/baseline.json");

    // 2. Failing budget gate (--max-total-usd 0) must report FAIL across exit, JSON, --out, HTML, prompt, PR comment & badge!
    const failOutJson = file("p1-budget-out.json");
    const failHtml = file("p1-budget.html");
    const failBadge = file("p1-budget-badge.svg");
    stdout.length = 0;
    expect(await runCli([
      "check", "--offline", "--no-config",
      "--contract", contractPath, "--baseline", baselinePath,
      "--file", file("p1-base.json"),
      "--max-total-usd", "0",
      "--format", "prompt",
      "--out", failOutJson,
      "--html", failHtml,
      "--badge", failBadge,
    ])).toBe(1);
    const promptOut = stdout.join("\n");
    expect(promptOut).not.toContain("No repairs needed.");
    expect(promptOut).toContain("total_budget_exceeded");
    const savedOut = JSON.parse(readFileSync(failOutJson, "utf8"));
    expect(savedOut.passed).toBe(false);
    expect(savedOut.diffFailing).toBe(true);
    expect(savedOut.efficiency).toBeDefined();
    const htmlStr = readFileSync(failHtml, "utf8");
    expect(htmlStr).toContain("habaki: FAIL");
    expect(htmlStr).toContain('<span class="brand-mark" aria-hidden="true">');
    expect(htmlStr).not.toContain("—");
    expect(htmlStr).toContain("Download PNG");
    expect(htmlStr).toContain("total_budget_exceeded");
    const badgeStr = readFileSync(failBadge, "utf8");
    expect(badgeStr).toContain("FAIL");
    expect(badgeStr).not.toContain("4/4 Verified");

    // 3. Flagship cost paradox in PR comment: 1 skipped write -> completion drops 4/4 -> 3/4, cost/verified rises +33.3% (NEVER "0%")
    const paradoxSuite = [
      pricedTicket(1),
      pricedTicket(2),
      pricedTicket(3),
      pricedTicket(4, { skipWrite: true }),
      draftClean(5) as never,
    ];
    save("p1-paradox.json", paradoxSuite);
    stdout.length = 0;
    expect(await runCli([
      "check", "--offline", "--no-config",
      "--contract", contractPath, "--baseline", baselinePath,
      "--file", file("p1-paradox.json"),
      "--format", "pr-comment",
    ])).toBe(1);
    const paradoxPr = stdout.join("\n");
    expect(paradoxPr).toContain("+33.3% *(not comparable)*");
    expect(paradoxPr).not.toContain("| 0% |");
    expect(paradoxPr).toContain("**Unit cost note:**");

    // 4. Allowed performance drift exits 0 AND renders PASS (not FAIL!) in PR comment
    const slowSuite = [1, 2, 3, 4].map(n => pricedTicket(n, { slowMs: 3000 }));
    slowSuite.push(draftClean(5) as never);
    save("p1-slow.json", slowSuite);
    stdout.length = 0;
    expect(await runCli([
      "check", "--offline", "--no-config",
      "--contract", contractPath, "--baseline", baselinePath,
      "--file", file("p1-slow.json"),
      "--allow-performance-drift",
      "--format", "pr-comment",
    ])).toBe(0);
    const driftPr = stdout.join("\n");
    expect(driftPr).toContain("## ✅ habaki check · PASS");
    expect(driftPr).toContain("Performance drift (allowed by `--allow-performance-drift`)");

    // 5. Contradictory tags (both route-required AND draft) that execute a write MUST FAIL with outcome_forbidden
    const contradictory = pricedTicket(1, { extraTags: ["draft"] });
    save("p1-contradictory.json", [contradictory]);
    expect(await runCli([
      "check", "--offline", "--no-config",
      "--contract", contractPath,
      "--file", file("p1-contradictory.json"),
    ])).toBe(1);

    // 6. Dropping the draft tag from an excluded case & calling the write trips case_inputs_changed in baseline diff
    const droppedDraftTag = {
      ...pricedTicket(5),
      tags: ["case:t5", "untagged"],
      input: { ref: "DRAFT-5", state: "draft" },
    };
    const tamperedSuite = [...[1, 2, 3, 4].map(n => pricedTicket(n)), droppedDraftTag];
    save("p1-tampered-draft.json", tamperedSuite);
    stdout.length = 0;
    expect(await runCli([
      "check", "--offline", "--no-config",
      "--contract", contractPath, "--baseline", baselinePath,
      "--file", file("p1-tampered-draft.json"),
      "--format", "json",
    ])).toBe(1);
    const tamperedJson = JSON.parse(stdout.join("\n"));
    expect(tamperedJson.diff.regressionReasons).toContain("case_inputs_changed");

    // 7. check --dir refuses --max-total-usd when a workflow lacks baseline.json, and writes --out when valid
    mkdirSync(file("p1-reviews-nobase"));
    mkdirSync(file("p1-reviews-nobase/tickets"));
    writeFileSync(file("p1-reviews-nobase/tickets/contract.json"), readFileSync(contractPath, "utf8"));
    stderr.length = 0;
    expect(await runCli([
      "check", "--offline", "--no-config",
      "--dir", file("p1-reviews-nobase"),
      "--file", file("p1-base.json"),
      "--max-total-usd", "0",
    ])).toBe(1);
    expect(stderr.join("\n")).toContain("missing baseline.json");

    const dirOutJson = file("p1-dir-out.json");
    expect(await runCli([
      "check", "--offline", "--no-config",
      "--dir", file("p1-reviews"),
      "--file", file("p1-base.json"),
      "--out", dirOutJson,
    ])).toBe(0);
    expect(JSON.parse(readFileSync(dirOutJson, "utf8")).passed).toBe(true);

    // 8. rebaseline refuses 0/1 verified completions even when --allow-unverified is passed
    const timedOut = pricedTicket(1);
    const timedOutWrite = timedOut.observations.at(-1)!;
    timedOutWrite.level = "ERROR";
    timedOutWrite.statusMessage = "HTTP 504 Gateway Timeout";
    timedOutWrite.output = null;
    save("p1-timeout.json", [timedOut]);
    stderr.length = 0;
    expect(await runCli([
      "rebaseline", "--offline", "--no-config",
      "--contract", contractPath,
      "--file", file("p1-timeout.json"),
      "--out", file("p1-bad-baseline.json"),
      "--allow-unverified",
    ])).toBe(1);
    expect(stderr.join("\n")).toContain("0 eligible cases were verified");

    // 9. schema-audit --format json keeps stdout pure JSON, and --out moves the JSON to the file
    const auditOut = file("p1-audit.json");
    const auditArgs = ["schema-audit", "--catalog", path.resolve("examples/demo-mcp-catalog.json"), "--format", "json"];
    stdout.length = 0;
    expect(await runCli([...auditArgs, "--badge", file("p1-audit-badge.svg")])).toBe(0);
    const printed = JSON.parse(stdout.join("\n"));
    stdout.length = 0;
    expect(await runCli([...auditArgs, "--out", auditOut])).toBe(0);
    expect(stdout).toEqual([`Grade ${printed.grade} (${printed.score}/100). Saved JSON to ${auditOut}`]);
    expect(JSON.parse(readFileSync(auditOut, "utf8")).totals).toEqual(printed.totals);
  });

  it("documents 1500 default and --all in scan --help, warns when capped, and supports --all", async () => {
    stdout.length = 0;
    expect(await runCli(["scan", "--help"])).toBe(0);
    const help = stdout.join("\n");
    expect(help).toContain("1500");
    expect(help).toContain("--all");

    stderr.length = 0;
    expect(await runCli(["scan", "--all", "--limit", "10", "--offline"])).toBe(1);
    expect(stderr.join("\n")).toContain("--all and --limit cannot be used together");

    const claudeDir = file("claude-cap-test");
    mkdirSync(claudeDir, { recursive: true });
    const now = Date.now();
    for (let i = 1; i <= 3; i++) {
      const ts = new Date(now - (i + 2) * 60_000).toISOString();
      const lines = [
        JSON.stringify({
          type: "assistant",
          sessionId: `sess-${i}`,
          timestamp: ts,
          message: {
            role: "assistant",
            model: "claude-sonnet-4-5",
            usage: { input_tokens: 100, output_tokens: 20 },
            content: [{ type: "tool_use", id: `tu-${i}`, name: "Read", input: { file_path: `/tmp/f${i}.txt` } }],
          },
        }),
        JSON.stringify({
          type: "user",
          sessionId: `sess-${i}`,
          timestamp: new Date(now - (i + 2) * 60_000 + 500).toISOString(),
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: `tu-${i}`, content: "ok" }],
          },
        }),
      ];
      writeFileSync(path.join(claudeDir, `sess-${i}.jsonl`), lines.join("\n") + "\n");
    }

    stdout.length = 0;
    expect(await runCli([
      "scan", "--claude-code", "--sessions-dir", claudeDir,
      "--limit", "2", "--offline", "--no-config",
    ])).toBe(0);
    const cappedOut = stdout.join("\n");
    expect(cappedOut).toContain("2 sessions");
    expect(cappedOut).toContain("Capped");
    expect(cappedOut).toContain("--all");

    stdout.length = 0;
    expect(await runCli([
      "scan", "--claude-code", "--sessions-dir", claudeDir,
      "--all", "--offline", "--no-config",
    ])).toBe(0);
    const allOut = stdout.join("\n");
    expect(allOut).toContain("3 sessions");
    expect(allOut).not.toContain("Capped");
  });

  it("shows checked filename in habaki check text, HTML, and share SVG, and explains protect up front", async () => {
    save("checked-suite.json", [1, 2, 3, 4].map(n => makeTicketTrace(n)));
    stdout.length = 0;
    expect(await runCli([
      "protect", "--check-lookup", "--file", file("checked-suite.json"), "--out", file("rev-clarity"),
      "--all-traces", "--approve",
    ])).toBe(0);
    expect(stdout.join("\n")).toContain("Learned an offline regression test");

    stdout.length = 0;
    const htmlOut = file("checked-suite.html");
    expect(await runCli([
      "check", "--offline", "--no-config",
      "--contract", file("rev-clarity/contract.json"),
      "--file", file("checked-suite.json"),
      "--html", htmlOut,
    ])).toBe(0);
    expect(stdout.join("\n")).toContain("Checked: checked-suite.json");
    const html = readFileSync(htmlOut, "utf8");
    expect(html).toContain("checked-suite.json");
  });
});
