import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { HABAKI_VERSION } from "../src/version.js";
import { workflowStep } from "./workflow-steps.js";

const workflow = readFileSync(".github/workflows/habaki-check.yml", "utf8");
const caller = readFileSync("examples/github-actions-ci.yml", "utf8");
const root = mkdtempSync(path.join(os.tmpdir(), "habaki static-check-"));
const file = (name: string) => path.join(root, name);
const env = { HOME: root, PATH: process.env.PATH, npm_config_update_notifier: "false" };
let cases: string;

// The values a customer gets by copying the example, on top of the workflow's own defaults.
const inputs: Record<string, string> = {};
for (const [, name, body] of workflow.slice(0, workflow.indexOf("\njobs:")).matchAll(/^ {6}([a-z-]+):\n((?: {8}.*\n)+)/gm)) {
  inputs[name!] = body!.match(/default: "?([^"\n]*)"?/)?.[1] ?? "";
}
for (const [, name, value] of caller.slice(caller.indexOf("    with:")).matchAll(/^ {6}([a-z-]+): "?([^"\n]*)"?$/gm)) {
  inputs[name!] = value!;
}

function step(name: string, overrides: Record<string, string>) {
  const { script, env } = workflowStep(".github/workflows/habaki-check.yml", "habaki-gate", name);
  const stepEnv = Object.fromEntries(Object.entries(env).map(([key, value]) => {
    const input = value.match(/^\$\{\{ inputs\.([a-z-]+) \}\}$/)![1]!;
    return [key, overrides[input] ?? inputs[input]!];
  }));
  return { script, stepEnv };
}

beforeAll(() => {
  for (const dir of ["repo/vendor", "repo/evals/traces", "temp"]) mkdirSync(file(dir), { recursive: true });
  const target = file(`repo/vendor/habaki-${HABAKI_VERSION}.tgz`);
  if (process.env.HABAKI_TARBALL) copyFileSync(process.env.HABAKI_TARBALL, target);
  else execFileSync("npm", ["pack", "--offline", "--ignore-scripts", "--silent", "--pack-destination", file("repo/vendor")], { env });
  const node = (name: string, ...args: string[]) => execFileSync(process.execPath, [path.resolve(name), ...args], { cwd: root, env, encoding: "utf8" }).trim();
  cases = file(node("docs/protect-demo.mjs"));
  node("dist/cli.js", "protect", "--approve", "--file", path.join(cases, "train.json"), "--holdout", path.join(cases, "holdout.json"), "--out", file("repo/review"));
}, 30_000);

afterAll(() => rmSync(root, { recursive: true, force: true }));

function gate(name: string, overrides: Record<string, string> = {}) {
  copyFileSync(path.join(cases, `${name}.json`), file("repo/evals/traces/runs.json"));
  rmSync(file("temp"), { recursive: true, force: true });
  mkdirSync(file("temp"));
  for (const output of ["env", "summary.md"]) writeFileSync(file(output), "");
  const codes: Array<number | null> = [];
  const logs: string[] = [];
  for (const stepName of ["Prepare pinned habaki CLI", "Run habaki behavioral contract check", "Generate X-Ray report & PR regression diff"]) {
    const { script, stepEnv } = step(stepName, overrides);
    const exported = Object.fromEntries(readFileSync(file("env"), "utf8").split("\n").filter(Boolean).map(line => line.split("=", 2)));
    const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", script], {
      cwd: file("repo"), encoding: "utf8",
      env: { ...env, ...exported, ...stepEnv, GITHUB_WORKSPACE: file("repo"), RUNNER_TEMP: file("temp"), GITHUB_ENV: file("env"), GITHUB_STEP_SUMMARY: file("summary.md") },
    });
    codes.push(result.status);
    logs.push(result.stdout + result.stderr);
  }
  return { codes, log: logs.join("\n"), summary: readFileSync(file("summary.md"), "utf8") };
}

it("works as copied: good runs pass and a skipped action fails", () => {
  expect(inputs).toMatchObject({ "habaki-version": HABAKI_VERSION, "config-path": "", "fail-on-regression": "true", "upload-html-report": "false" });
  const good = gate("clean");
  expect(good.codes, good.log).toEqual([0, 0, 0]);
  expect(good.summary).toContain("4 traces checked · 0 failed");
  const bad = gate("stopped");
  expect(bad.codes, bad.log).toEqual([0, 1, 1]);
  expect(bad.summary).toContain("outcome_missing");
}, 40_000);

it("treats a rule of version 3 like one of version 2", () => {
  const rule = file("repo/review/contract.json");
  const saved = readFileSync(rule, "utf8");
  writeFileSync(rule, JSON.stringify({ ...JSON.parse(saved), schemaVersion: 3 }));
  try {
    const bad = gate("stopped");
    expect(bad.codes, bad.log).toEqual([0, 1, 1]);
    expect(bad.summary).toContain("outcome_missing");
    expect(bad.log).not.toContain("::error");
  } finally {
    writeFileSync(rule, saved);
  }
}, 40_000);

it("writes the HTML report where the upload step looks for it", () => {
  expect(workflow).toContain("path: ${{ runner.temp }}/habaki-xray-report.html");
  expect(gate("clean", { "upload-html-report": "true" }).codes).toEqual([0, 0, 0]);
  expect(existsSync(file("temp/habaki-xray-report.html"))).toBe(true);
}, 40_000);
