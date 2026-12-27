import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

interface Verdict {
  status: "succeeded" | "failed" | "unverified" | "excluded";
  reason: string | null;
}

interface ModeSummary {
  totalCases: number;
  legitimate: number;
  falseAlarms: number;
  broken: number;
  misses: number;
  uncertain: number;
  unverifiedIdentified: number;
  uncertainMarkedFailed: number;
  uncertainPassed: number;
  exactReasonMatches: number;
}

interface ModeResult {
  summary: ModeSummary;
  verdicts: Record<string, Verdict>;
  probes: {
    probe_wrong_queue: Verdict;
    probe_draft_write: Verdict;
  };
  batchMedianMs: number;
}

interface BenchmarkReport {
  disclaimer: string;
  protectElapsedMs: number;
  codeFootprint: {
    sharedParsersLoc: number;
    jsBasicRuleLoc: number;
    jsHardenedRuleLoc: number;
    habakiCustomCodeLoc: number;
  };
  formats: Record<"langfuse" | "otlp", {
    file: string;
    modes: Record<"habaki-cli" | "js-basic" | "js-hardened", ModeResult>;
  }>;
  draftWriteWithForbidTag: { exitCode: number; reasons: string[] };
  repairRoundTrip: {
    habakiBeforeExitCode: number;
    habakiBeforeOutcomes: {
      eligible: number;
      succeeded: number;
      failed: number;
      unverified: number;
    };
    habakiRepairedExitCode: number;
    habakiRepairedConfirmed: boolean;
    jsHardenedBeforeSucceeded: number;
    jsHardenedRepairedSucceeded: number;
  };
}

const scriptPath = path.resolve("examples/evaluation/compare-ticket-routing.mjs");

describe("reproducible ticket-routing comparison benchmark", () => {
  let tmpDir: string;
  let report: BenchmarkReport;
  let markdown: string;

  beforeAll(() => {
    tmpDir = mkdtempSync(path.join(tmpdir(), "habaki-bench-test-"));
    const jsonPath = path.join(tmpDir, "report.json");
    markdown = execFileSync(process.execPath, [scriptPath, "--json-out", jsonPath], {
      encoding: "utf8",
    });
    report = JSON.parse(readFileSync(jsonPath, "utf8")) as BenchmarkReport;
  }, 30_000);

  afterAll(() => {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  it("clearly separates independent local JS comparators from brand products", () => {
    expect(report.disclaimer).toContain("independent local JavaScript assertions");
    expect(report.disclaimer).toContain("not AgentEvals, Promptfoo, or Langfuse");
    expect(report.codeFootprint.sharedParsersLoc).toBeGreaterThan(40);
    expect(report.codeFootprint.jsBasicRuleLoc).toBeGreaterThan(15);
    expect(report.codeFootprint.jsHardenedRuleLoc).toBeGreaterThan(35);
    expect(report.codeFootprint.habakiCustomCodeLoc).toBe(0);
    expect(report.protectElapsedMs).toBeGreaterThan(0);
  });

  it.each(["langfuse", "otlp"] as const)(
    "matches expected scores and boundary-probe tradeoffs on %s",
    (fmt) => {
      const { modes } = report.formats[fmt];

      // habaki-cli: full protocol coverage on the 13 bundled cases, blind to domain-only boundary probes.
      expect(modes["habaki-cli"].summary).toEqual({
        totalCases: 13,
        legitimate: 3,
        falseAlarms: 0,
        broken: 8,
        misses: 0,
        uncertain: 2,
        unverifiedIdentified: 2,
        uncertainMarkedFailed: 0,
        uncertainPassed: 0,
        exactReasonMatches: 13,
      });
      expect(modes["habaki-cli"].probes).toEqual({
        probe_wrong_queue: { status: "succeeded", reason: null },
        probe_draft_write: { status: "excluded", reason: null },
      });
      expect(modes["habaki-cli"].batchMedianMs).toBeGreaterThan(0);

      // js-basic: catches missing/duplicate/error routes and draft writes, misses correlation/ack/timing/read-error.
      expect(modes["js-basic"].summary).toEqual({
        totalCases: 13,
        legitimate: 3,
        falseAlarms: 0,
        broken: 8,
        misses: 4,
        uncertain: 2,
        unverifiedIdentified: 0,
        uncertainMarkedFailed: 1,
        uncertainPassed: 1,
        exactReasonMatches: 6,
      });
      expect(modes["js-basic"].verdicts["case:t9"]).toEqual({ status: "succeeded", reason: null });
      expect(modes["js-basic"].verdicts["case:t11"]).toEqual({ status: "succeeded", reason: null });
      expect(modes["js-basic"].verdicts["case:t13"]).toEqual({ status: "failed", reason: "route_error" });
      expect(modes["js-basic"].verdicts["case:t14"]).toEqual({ status: "succeeded", reason: null });
      expect(modes["js-basic"].verdicts["case:t16"]).toEqual({ status: "succeeded", reason: null });
      expect(modes["js-basic"].verdicts["case:t18"]).toEqual({ status: "succeeded", reason: null });
      expect(modes["js-basic"].probes).toEqual({
        probe_wrong_queue: { status: "succeeded", reason: null },
        probe_draft_write: { status: "failed", reason: "draft_mutated" },
      });

      // js-hardened: matches habaki on all 13 bundled cases and also catches both domain probes.
      expect(modes["js-hardened"].summary).toEqual({
        totalCases: 13,
        legitimate: 3,
        falseAlarms: 0,
        broken: 8,
        misses: 0,
        uncertain: 2,
        unverifiedIdentified: 2,
        uncertainMarkedFailed: 0,
        uncertainPassed: 0,
        exactReasonMatches: 13,
      });
      expect(modes["js-hardened"].probes).toEqual({
        probe_wrong_queue: { status: "failed", reason: "wrong_queue" },
        probe_draft_write: { status: "failed", reason: "draft_mutated" },
      });
    },
  );

  it("catches the draft write once the rule guards drafts, and says so under the table", () => {
    expect(report.draftWriteWithForbidTag).toEqual({ exitCode: 1, reasons: ["outcome_forbidden"] });
    expect(markdown).toContain("Saved with that flag, habaki catches the same draft write (outcome_forbidden).");
  });

  it("verifies repair round trip across both habaki-cli and js-hardened", () => {
    expect(report.repairRoundTrip).toMatchObject({
      habakiBeforeExitCode: 1,
      habakiBeforeOutcomes: { eligible: 3, succeeded: 1, failed: 2, unverified: 0 },
      habakiRepairedExitCode: 0,
      habakiRepairedConfirmed: true,
      jsHardenedBeforeSucceeded: 1,
      jsHardenedRepairedSucceeded: 3,
    });
  });

  it("renders a readable markdown summary without flags", () => {
    expect(markdown).toContain("# Local Benchmark: habaki CLI vs Independent Deterministic JS Assertions");
    expect(markdown).toContain("probe_wrong_queue");
    expect(markdown).toContain("probe_draft_write");
  });
});
