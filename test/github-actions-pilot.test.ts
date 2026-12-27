import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { HABAKI_VERSION } from "../src/version.js";

const workflow = readFileSync("examples/github-actions-pilot.yml", "utf8");
// Execute the example's actual Bash step with two synthetic checkouts.
const script = workflow.split("        run: |\n")[1]!.replace(/^          /gm, "");
const root = mkdtempSync(path.join(os.tmpdir(), "habaki pilot-"));
const file = (name: string) => path.join(root, name);
const env = { HOME: root, PATH: process.env.PATH, npm_config_update_notifier: "false" };
let cases: string;
let tarballSha256: string;

function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

beforeAll(() => {
  for (const dir of ["base/vendor", "candidate/review", "temp"]) mkdirSync(file(dir), { recursive: true });
  const tarballPath = file(`base/vendor/habaki-${HABAKI_VERSION}.tgz`);
  if (process.env.HABAKI_TARBALL) {
    copyFileSync(process.env.HABAKI_TARBALL, tarballPath);
  } else {
    execFileSync("npm", ["pack", "--offline", "--ignore-scripts", "--silent", "--pack-destination", file("base/vendor")], { env });
  }
  tarballSha256 = sha256File(tarballPath);
  writeFileSync(`${tarballPath}.sha256`, `${tarballSha256}  habaki-${HABAKI_VERSION}.tgz\n`);

  const node = (name: string, ...args: string[]) => execFileSync(process.execPath, [path.resolve(name), ...args],
    { cwd: root, env, encoding: "utf8" }).trim();
  cases = file(node("docs/protect-demo.mjs"));
  node("dist/cli.js", "protect", "--approve", "--file", path.join(cases, "train.json"),
    "--holdout", path.join(cases, "holdout.json"), "--out", file("base/review"));

  writeFileSync(file("candidate/review/ci.sh"), 'echo "private-candidate-script"\nexit 0\n');
  writeFileSync(file("candidate/run-evals"), `#!/usr/bin/env bash
set -eu
test "$1" = --mock
test "$2" = --out
test -z "\${GITHUB_STEP_SUMMARY:-}\${PRIVATE_VALUE:-}"
echo "private-evaluation-output"
echo "private-diagnostics" >&2
cp current.json "$3"
`, { mode: 0o700 });
}, 15_000);

afterAll(() => rmSync(root, { recursive: true, force: true }));

function pilot(name: string, budget?: string, version = HABAKI_VERSION, sha256?: string) {
  copyFileSync(path.join(cases, name + ".json"), file("candidate/current.json"));
  const summaryPath = file("summary.md");
  writeFileSync(summaryPath, "");
  const runEnv: NodeJS.ProcessEnv = {
    ...env, GITHUB_WORKSPACE: root, RUNNER_TEMP: file("temp"), GITHUB_STEP_SUMMARY: summaryPath,
    PRIVATE_VALUE: "private-value", HABAKI_VERSION: version, HABAKI_MAX_TOTAL_USD: budget,
  };
  if (sha256 !== undefined) runEnv.HABAKI_TARBALL_SHA256 = sha256;
  const result = spawnSync("bash", ["-c", script], {
    cwd: root, encoding: "utf8", env: runEnv,
  });
  const summary = readFileSync(summaryPath, "utf8");
  const errorLogPath = file(".habaki/pilot-eval-error.log");
  const errorLog = existsSync(errorLogPath) ? readFileSync(errorLogPath, "utf8") : null;
  expect(result.stdout + result.stderr).toBe("");
  expect(summary).not.toMatch(/private-|ENG-4|C01TRIAGE99|11111111-1111|trace_0|case:t1/);
  expect(readdirSync(file("temp"))).toEqual([]);
  return { code: result.status, summary, errorLog, errorLogPath };
}

it("starts advisory with read-only, credential-free base and candidate checkouts", () => {
  expect(workflow).toContain("on: pull_request");
  expect(workflow).toContain("permissions:\n  contents: read");
  expect(workflow).toContain("continue-on-error: true");
  expect(workflow).toContain(`HABAKI_VERSION: "${HABAKI_VERSION}"`);
  expect(workflow).toContain("HABAKI_TARBALL_SHA256");
  expect(workflow).toContain(".habaki/pilot-eval-error.log");
  for (const [ref, dir] of [["base", "base"], ["head", "candidate"]]) {
    expect(workflow).toContain(`ref: \${{ github.event.pull_request.${ref}.sha }}\n          path: ${dir}\n          persist-credentials: false`);
  }
  expect(workflow).not.toMatch(/pull_request_target|upload-artifact|secrets\.|: write/);
});

it("reports both repair guidance and the completion drop after the candidate stops early", () => {
  const { code, summary, errorLog } = pilot("stopped");
  expect(code).toBe(1);
  expect(summary).toContain("outcome_missing");
  expect(summary).toContain("Repair and verify");
  expect(summary).toContain("Verified completions 4/4 → 3/4");
  expect(summary).toContain("completion_rate_dropped");
  expect(summary).toContain("check 1, diff 1");
  expect(errorLog).toBeNull();
}, 15_000);

it("keeps the default verdict and enforces a zero budget on the same fresh suite", () => {
  const clean = pilot("clean");
  expect(clean.code).toBe(0);
  expect(clean.summary).toContain("check 0, diff 0");
  expect(clean.summary).not.toContain("Total budget");
  expect(clean.errorLog).toBeNull();
  const capped = pilot("clean", "0");
  expect(capped.code).toBe(1);
  expect(capped.summary).toContain("total_budget_exceeded");
  expect(capped.summary).toContain("check 0, diff 1");
  expect(capped.errorLog).toBeNull();
}, 60_000);

it("fails an explicit budget if a generation lacks usage", () => {
  const unmetered = JSON.parse(readFileSync(path.join(cases, "clean.json"), "utf8"));
  delete unmetered[0].observations[0].usage;
  writeFileSync(path.join(cases, "unmetered.json"), JSON.stringify(unmetered));
  const { code, summary } = pilot("unmetered", "5");
  expect(code).toBe(1);
  expect(summary).toContain("total_budget_unverified");
}, 15_000);

it("rejects an older review script that silently ignores the requested budget", () => {
  const ciPath = file("base/review/ci.sh");
  const original = readFileSync(ciPath, "utf8");
  try {
    writeFileSync(ciPath, "unset HABAKI_MAX_TOTAL_USD\n" + original);
    const result = pilot("clean", "0");
    expect(result.code).toBe(1);
    expect(result.summary).toContain("Budget check missing");
    expect(result.errorLog).toContain("Budget check missing");
  } finally {
    writeFileSync(ciPath, original);
  }
}, 15_000);

it("gives safe guidance for an empty export or an invalid budget and preserves diagnostic logs", () => {
  writeFileSync(path.join(cases, "empty.json"), "");
  const empty = pilot("empty");
  expect(empty.code).toBe(1);
  expect(empty.summary).toContain("Check the mock export");
  expect(empty.summary).toContain(".habaki/pilot-eval-error.log");
  expect(empty.summary).not.toContain("Evaluation or report unavailable");
  expect(empty.errorLog).toContain("Mock evaluation failed (exit 1)");
  expect(statSync(empty.errorLogPath).mode & 0o777).toBe(0o600);

  const badBudget = pilot("clean", "5 --out private-file");
  expect(badBudget.code).toBe(1);
  expect(badBudget.summary).toContain("Check the reviewed baseline");
  expect(badBudget.summary).toContain(".habaki/pilot-eval-error.log");
  expect(badBudget.errorLog).toContain("Check the reviewed baseline");
}, 15_000);

it("preserves candidate mock runner stderr in .habaki/pilot-eval-error.log without leaking it to the summary", () => {
  const ciPath = file("base/review/ci.sh");
  const evalPath = file("candidate/run-evals");
  const originalCi = readFileSync(ciPath, "utf8");
  const originalEval = readFileSync(evalPath, "utf8");
  try {
    writeFileSync(ciPath, `#!/usr/bin/env bash
set -eu
./run-evals --mock --out "$TMPDIR/traces.json"
`);
    writeFileSync(evalPath, `#!/usr/bin/env bash
set -eu
echo "mock-runner-crash: private-db-endpoint-unreachable" >&2
exit 2
`, { mode: 0o700 });

    const failed = pilot("clean");
    expect(failed.code).toBe(2);
    expect(failed.summary).toContain("Mock evaluation failed (exit 2)");
    expect(failed.summary).toContain(".habaki/pilot-eval-error.log");
    expect(failed.summary).not.toContain("Evaluation or report unavailable");
    expect(failed.summary).not.toContain("mock-runner-crash");
    expect(failed.summary).not.toContain("private-db-endpoint");
    expect(failed.errorLog).toContain("--- eval stderr ---");
    expect(failed.errorLog).toContain("mock-runner-crash: private-db-endpoint-unreachable");
  } finally {
    writeFileSync(ciPath, originalCi);
    writeFileSync(evalPath, originalEval, { mode: 0o700 });
  }
}, 15_000);

it("verifies tarball SHA-256 before install and rejects mismatches even when --version matches", () => {
  const shaPath = file(`base/vendor/habaki-${HABAKI_VERSION}.tgz.sha256`);
  const originalShaFile = readFileSync(shaPath, "utf8");
  const wrongSha = "0".repeat(64);
  try {
    // Valid SHA-256 via HABAKI_TARBALL_SHA256 (uppercase hex, without .sha256 file) passes
    rmSync(shaPath, { force: true });
    const envPass = pilot("clean", undefined, HABAKI_VERSION, tarballSha256.toUpperCase());
    expect(envPass.code).toBe(0);
    expect(envPass.summary).toContain("check 0, diff 0");
    expect(envPass.errorLog).toBeNull();

    // Missing both .sha256 file and HABAKI_TARBALL_SHA256 fails closed
    const missingSha = pilot("clean", undefined, HABAKI_VERSION);
    expect(missingSha.code).toBe(1);
    expect(missingSha.summary).toContain("Tarball SHA-256 verification failed");
    expect(missingSha.errorLog).toContain("Missing SHA-256 checksum");

    // Wrong HABAKI_TARBALL_SHA256 fails before install even though tarball --version matches
    const wrongEnv = pilot("clean", undefined, HABAKI_VERSION, wrongSha);
    expect(wrongEnv.code).toBe(1);
    expect(wrongEnv.summary).toContain("Tarball SHA-256 verification failed");
    expect(wrongEnv.summary).toContain(".habaki/pilot-eval-error.log");
    expect(wrongEnv.errorLog).toContain("SHA-256 mismatch");
    expect(wrongEnv.errorLog).not.toContain("--- install log ---");

    // Wrong .sha256 file fails before install even though tarball --version matches
    writeFileSync(shaPath, `${wrongSha}  habaki-${HABAKI_VERSION}.tgz\n`);
    const wrongFile = pilot("clean", undefined, HABAKI_VERSION);
    expect(wrongFile.code).toBe(1);
    expect(wrongFile.summary).toContain("Tarball SHA-256 verification failed");
    expect(wrongFile.errorLog).toContain("SHA-256 mismatch");
    expect(wrongFile.errorLog).not.toContain("--- install log ---");

    // Conflicting HABAKI_TARBALL_SHA256 and .sha256 file fails closed
    const conflict = pilot("clean", undefined, HABAKI_VERSION, tarballSha256);
    expect(conflict.code).toBe(1);
    expect(conflict.summary).toContain("Tarball SHA-256 verification failed");
    expect(conflict.errorLog).toContain("Conflicting SHA-256 checksums");
  } finally {
    writeFileSync(shaPath, originalShaFile);
  }
}, 20_000);

it("rejects both a missing tarball and a renamed tarball with the wrong CLI version", () => {
  const missing = pilot("clean", undefined, "0.0.0");
  expect(missing.code).toBe(1);
  expect(missing.summary).toContain("bundled habaki version");

  const renamedTarball = file("base/vendor/habaki-0.0.0.tgz");
  copyFileSync(file(`base/vendor/habaki-${HABAKI_VERSION}.tgz`), renamedTarball);
  writeFileSync(`${renamedTarball}.sha256`, `${tarballSha256}  habaki-0.0.0.tgz\n`);
  const wrongVersion = pilot("clean", undefined, "0.0.0");
  expect(wrongVersion.code).toBe(1);
  expect(wrongVersion.summary).toContain("bundled habaki version");
}, 15_000);
