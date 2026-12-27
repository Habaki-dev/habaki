// The CI setup that docs/ci describes, run the way a CI system would: in a fresh clone of a repository
// that holds only what the guide says to commit, on a machine that has no habaki.
import { execFileSync, spawnSync } from "node:child_process";
import { accessSync, chmodSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const workflow = readFileSync("examples/github-actions.yml", "utf8");
const steps = [...workflow.matchAll(/^ +- run: (.+)$/gm)].map((match) => match[1]!);
const root = mkdtempSync(path.join(os.tmpdir(), "habaki ci setup-"));
const has = (dir: string) => { try { accessSync(path.join(dir, "habaki"), constants.X_OK); return true; } catch { return false; } };
const PATH = [path.dirname(process.execPath), ...(process.env.PATH ?? "").split(path.delimiter)].filter((dir) => dir && !has(dir)).join(path.delimiter);
const env = {
  PATH, HOME: path.join(root, "home"), npm_config_update_notifier: "false", npm_config_offline: "true",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
};
const cli = path.resolve("dist/cli.js");

// Writes standard Langfuse-style JSON itself, so it stands in for an agent in any language.
const EVALS = `
const { writeFileSync } = require("node:fs");
const at = (ms) => new Date(Date.parse("2026-12-01T10:00:00Z") + ms).toISOString();
const call = (id, name, start, input, output) => ({ id, type: "TOOL", name, startTime: at(start), endTime: at(start + 50), input, output });
const skip = SKIP;
writeFileSync(process.argv[2], JSON.stringify([1, 2, 3, 4].map((n) => ({
  traceId: "trace-" + n, input: { order: "10" + n }, tags: ["case:t" + n],
  observations: [
    call("a", "orders_lookup", 0, { order: "10" + n }, { charge_id: "ch_a8" + n }),
    ...(n === skip ? [] : [call("b", "refunds_create", 100, { charge_id: "ch_a8" + n }, { ok: true })]),
  ],
}))));
`;

const sh = (command: string, cwd: string, extra: Record<string, string> = {}) => {
  const result = spawnSync("bash", ["-e", "-c", command], { cwd, encoding: "utf8", env: { ...env, ...extra } });
  return { code: result.status, text: result.stdout + result.stderr };
};
let tarball: string;

beforeAll(() => {
  mkdirSync(env.HOME);
  tarball = path.join(root, execFileSync("npm", ["pack", "--silent", "--pack-destination", root], { env: { ...process.env, HOME: env.HOME }, encoding: "utf8" }).trim());
}, 60_000);
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A repository with an approved rule. `node` adds habaki as a dependency, as a JavaScript project would. */
function repository(name: string, node: boolean) {
  const repo = path.join(root, name);
  mkdirSync(path.join(repo, "vendor"), { recursive: true });
  copyFileSync(tarball, path.join(repo, "vendor", path.basename(tarball)));
  writeFileSync(path.join(repo, "evals.cjs"), EVALS.replace("SKIP", "0"));
  writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n.habaki/\ngood.json\n");
  writeFileSync(path.join(repo, "run-evals"), '#!/usr/bin/env bash\nset -euo pipefail\nnode evals.cjs "$3"\n');
  chmodSync(path.join(repo, "run-evals"), 0o755);
  if (node) {
    writeFileSync(path.join(repo, "package.json"), JSON.stringify({ private: true }));
    const install = sh(`npm install --save-dev --ignore-scripts --no-audit --no-fund ./vendor/*.tgz`, repo);
    expect(install.code, install.text).toBe(0);
  }
  const saved = sh(`node evals.cjs good.json && "${process.execPath}" "${cli}" protect --file good.json --out review --approve`, repo);
  expect(saved.code, saved.text).toBe(0);
  expect(sh("git init -q && git add -A && git commit -qm setup", repo).code).toBe(0);
  return repo;
}

/** Clones the repository and runs the workflow's own steps in the clone. */
function job(repo: string, commands: string[], extra: Record<string, string> = {}) {
  const clone = mkdtempSync(path.join(root, "clone-"));
  expect(sh(`git clone -q "${repo}" .`, clone).code).toBe(0);
  const summary = path.join(clone, "..", `${path.basename(clone)}.md`);
  let last = { code: 0 as number | null, text: "" };
  for (const command of commands) {
    last = sh(command, clone, { GITHUB_STEP_SUMMARY: summary, ...extra });
    if (last.code) break;
  }
  return { ...last, clone, summary: existsSync(summary) ? readFileSync(summary, "utf8") : "" };
}

function breakAgent(repo: string) {
  writeFileSync(path.join(repo, "evals.cjs"), EVALS.replace("SKIP", "3"));
  expect(sh("git commit -qam 'Skip a refund'", repo).code).toBe(0);
}

describe("the CI setup in docs/ci", () => {
  it("shows the workflow file that the package has", () => {
    const guide = readFileSync("docs/ci/github-actions.md", "utf8");
    const shown = /```yaml title="\.github\/workflows\/habaki\.yml"\n([\s\S]*?)```/.exec(guide)![1]!;
    expect(workflow.slice(workflow.indexOf("name: habaki"))).toBe(shown);
    expect(steps).toEqual(["npm ci", "bash review/ci.sh"]);
  });

  it.each([["a JavaScript project", true], ["a project without a package.json", false]])("passes a good agent and fails a broken one from a fresh clone: %s", (_, node) => {
    const repo = repository(node ? "js" : "other", node);
    const commands = node ? steps : steps.filter((step) => step !== "npm ci");
    const good = job(repo, commands);
    expect(good.code, good.text).toBe(0);
    expect(good.text).toContain("# Workflow check · Pass");
    expect(good.summary).toBe(good.text.slice(good.text.indexOf("# Workflow check")));

    breakAgent(repo);
    const bad = job(repo, commands);
    expect(bad.code, bad.text).toBe(1);
    expect(bad.summary).toContain("**case:t3** [FAIL] Stopped before refunds_create");
  }, 60_000);

  it("says what is missing, and keeps the exit code", () => {
    const repo = repository("missing", false);
    const noEvals = job(repo, ["rm run-evals", "bash review/ci.sh"]);
    expect(noEvals.code).toBe(127);
    expect(noEvals.summary).toContain("Check that run-evals exists (chmod +x run-evals)");
    const noHabaki = job(repo, ["rm -r vendor", "bash review/ci.sh"]);
    expect(noHabaki.code).toBeGreaterThan(0);
    expect(noHabaki.summary).toContain("Stopped at: finding habaki");
    expect(noHabaki.summary).toContain("commit its package file in vendor/");
  }, 60_000);

  it("fails and says so at the top when evals stop early, with or without an error", () => {
    const repo = repository("partial", false);
    const crashed = job(repo, ["echo 'process.exit(7)' >> evals.cjs", "bash review/ci.sh"]);
    expect(crashed.code).toBe(7);
    expect(crashed.text).not.toContain("Workflow check");
    // Two of the four runs are written, and the script that lost the others exits 0.
    const partial = job(repo, ["sed -i.bak 's/\\[1, 2, 3, 4\\]/[1, 2]/' evals.cjs", "bash review/ci.sh"]);
    expect(partial.code, partial.text).toBe(1);
    expect(partial.summary).toMatch(/^# Workflow check · Fail\n\nThe runs followed the rule, but the comparison with the baseline failed\./);
    expect(partial.summary).toContain("evaluation_cases_missing");
    expect(partial.summary).not.toContain("· Pass");
  }, 60_000);

  it("doesn't pass because of another program named habaki", () => {
    const repo = repository("impostor", false);
    const other = path.join(root, "other-bin");
    mkdirSync(other);
    writeFileSync(path.join(other, "habaki"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const run = job(repo, ["bash review/ci.sh"], { PATH: other + path.delimiter + PATH });
    expect(run.code, run.text).toBe(1);
    expect(run.summary).toContain("another program with the same name");
  }, 60_000);

  it("reads the rule from the script's own folder, so a second rule can sit beside the first", () => {
    const repo = repository("second", false);
    expect(sh("git mv review review-refunds && git commit -qm move", repo).code).toBe(0);
    const good = job(repo, ["bash review-refunds/ci.sh"]);
    expect(good.code, good.text).toBe(0);
  }, 60_000);

  it("still runs a script that an earlier version saved", () => {
    const repo = repository("earlier", false);
    const script = path.join(repo, "review/ci.sh");
    copyFileSync("test/fixtures/ci-0.8.0-beta.4.sh", script);
    sh("git commit -qam 'Earlier script'", repo);
    // That version expected its command on PATH.
    const install = `npm install --prefix "$PWD/.habaki/cli" --offline --ignore-scripts --no-audit --no-fund ./vendor/*.tgz`;
    const run = 'PATH="$PWD/.habaki/cli/node_modules/.bin:$PATH" bash review/ci.sh';
    // The command had another name then. With that name the job stops, and doesn't pass by accident.
    const unchanged = job(repo, [install, run]);
    expect(unchanged.code, unchanged.text).not.toBe(0);
    expect(unchanged.text).not.toContain("# Workflow check · Pass");
    writeFileSync(script, readFileSync(script, "utf8").replaceAll("distr", "habaki").replaceAll("DISTR", "HABAKI")); // rename:keep
    sh("git commit -qam 'Change the name'", repo);
    const good = job(repo, [install, run]);
    expect(good.code, good.text).toBe(0);
    expect(good.text).toContain("# Workflow check · Pass");
    breakAgent(repo);
    const bad = job(repo, [install, run]);
    expect(bad.code, bad.text).toBe(1);
    expect(bad.text).toContain("**case:t3** [FAIL] Stopped before refunds_create");
  }, 60_000);
});
