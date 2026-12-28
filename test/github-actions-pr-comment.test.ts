import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HABAKI_VERSION } from "../src/version.js";
import { workflowStep } from "./workflow-steps.js";

const workflow = readFileSync("examples/github-actions-pr-comment.yml", "utf8");
const { script: checkStep } = workflowStep("examples/github-actions-pr-comment.yml", "habaki-check", "Verify habaki tarball and run offline PR check");
const commentStep = workflow.split("          script: |\n")[1]!.split("\n\n      - name:")[0]!;

const root = mkdtempSync(path.join(os.tmpdir(), "habaki pr-comment-"));
const file = (name: string) => path.join(root, name);
// A fresh runner has no habaki. Drop any PATH entry that would hide the problem this test is for. Bash does
// the looking, because PATH can hold folders such as ~/.claude/local that tests must not read themselves.
const fullPath = [path.dirname(process.execPath), ...(process.env.PATH ?? "").split(path.delimiter)].filter(Boolean);
const withHabaki = spawnSync("bash", ["-c", "type -aP habaki"], { encoding: "utf8", env: { HOME: root, PATH: fullPath.join(path.delimiter) } })
  .stdout.split("\n").filter(Boolean).map(found => path.dirname(found));
const runnerPath = fullPath.filter(dir => !withHabaki.includes(dir)).join(path.delimiter);
const env = { HOME: root, PATH: runnerPath, npm_config_update_notifier: "false" };
const tarball = () => file(`base/vendor/habaki-${HABAKI_VERSION}.tgz`);

// A small agent suite with no habaki imports. It exports standard OTLP, like any instrumented agent.
const evals = `
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
const mode = readFileSync(new URL("./mode", import.meta.url), "utf8").trim();
const attr = (key, stringValue) => ({ key, value: { stringValue } });
const id = n => randomBytes(n).toString("hex");
const spans = [101, 202, 303, 404].flatMap((n, i) => {
  const traceId = id(16), root = id(8), start = BigInt(Date.now() + i * 1000) * 1000000n;
  const span = (name, at, attributes, parentSpanId) => ({
    traceId, spanId: parentSpanId ? id(8) : root, parentSpanId, name, kind: 1, status: { code: 1 }, attributes,
    startTimeUnixNano: String(start + BigInt(at) * 1000000n), endTimeUnixNano: String(start + BigInt(at + 40) * 1000000n),
  });
  const tool = (name, at, input, output) => span("execute_tool " + name, at, [
    attr("gen_ai.operation.name", "execute_tool"), attr("gen_ai.tool.name", name),
    attr("gen_ai.tool.call.arguments", JSON.stringify(input)), attr("gen_ai.tool.call.result", JSON.stringify(output)),
  ], root);
  const bad = i === 3;
  const charge = bad && mode === "wrong-id" ? "ch_private_404x" : "ch_private_" + n;
  return [
    span("refund-agent", 0, [{ key: "tag.tags", value: { arrayValue: { values: [{ stringValue: "case:t" + (i + 1) }] } } }]),
    tool("orders_lookup", 10, { order: "order-" + n }, { charge_id: "ch_private_" + n }),
    ...(bad && mode === "skipped" ? [] : [tool("refunds_create", 60, { charge_id: charge }, { ok: true })]),
  ];
});
const response = await fetch(process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ resourceSpans: [{ resource: { attributes: [] }, scopeSpans: [{ scope: { name: "mock" }, spans }] }] }),
});
if (!response.ok) process.exit(1);
`;
// The script printed in the template's header, with the suite command filled in.
const runEvals = workflow.split("\n").filter(line => line.startsWith("#        ")).map(line => line.slice(9))
  .slice(-3).join("\n").replace("npm run evals", "node evals.mjs");

beforeAll(() => {
  for (const dir of ["base/vendor", "candidate", "temp"]) mkdirSync(file(dir), { recursive: true });
  if (process.env.HABAKI_TARBALL) copyFileSync(process.env.HABAKI_TARBALL, tarball());
  else execFileSync("npm", ["pack", "--offline", "--ignore-scripts", "--silent", "--pack-destination", file("base/vendor")], { env });
  writeFileSync(`${tarball()}.sha256`, `${createHash("sha256").update(readFileSync(tarball())).digest("hex")}  ${path.basename(tarball())}\n`);
  writeFileSync(file("candidate/evals.mjs"), evals);
  writeFileSync(file("candidate/run-evals"), `${runEvals}\n`, { mode: 0o755 });

  writeFileSync(file("candidate/mode"), "good");
  const habaki = (...args: string[]) => execFileSync(process.execPath, [path.resolve("dist/cli.js"), ...args],
    { cwd: file("candidate"), env, encoding: "utf8", stdio: "pipe" });
  habaki("capture", "--out", file("good.jsonl"), "--require-traces", "--quiet", "--", "node", "evals.mjs");
  habaki("protect", "--check-lookup", "--file", file("good.jsonl"), "--approve", "--out", file("base/review"));
}, 30_000);

afterAll(() => rmSync(root, { recursive: true, force: true }));

function check(mode: string) {
  writeFileSync(file("candidate/mode"), mode);
  for (const name of ["summary.md", "output"]) writeFileSync(file(name), "");
  const result = spawnSync("bash", ["-c", checkStep], {
    cwd: root, encoding: "utf8",
    env: {
      ...env, GITHUB_WORKSPACE: root, RUNNER_TEMP: file("temp"), GITHUB_STEP_SUMMARY: file("summary.md"),
      GITHUB_OUTPUT: file("output"), HABAKI_VERSION,
    },
  });
  expect(result.stdout + result.stderr).toBe("");
  const summary = readFileSync(file("summary.md"), "utf8");
  expect(summary).not.toMatch(/ch_private|private-agent/);
  const outputs = Object.fromEntries(readFileSync(file("output"), "utf8").trim().split("\n").map(line => {
    const at = line.indexOf("=");
    return [line.slice(0, at), line.slice(at + 1)];
  }));
  const log = file(".habaki/pr-comment-error.log");
  return { code: result.status, summary, outputs, log: existsSync(log) ? readFileSync(log, "utf8") : null };
}

function withRunEvals(script: string, mode: number, run: () => void) {
  try {
    writeFileSync(file("candidate/run-evals"), script);
    chmodSync(file("candidate/run-evals"), mode);
    run();
  } finally {
    writeFileSync(file("candidate/run-evals"), `${runEvals}\n`);
    chmodSync(file("candidate/run-evals"), 0o755);
  }
}

describe("check step of examples/github-actions-pr-comment.yml", () => {
  it("starts from a PATH without habaki and a run-evals that needs it", () => {
    expect(spawnSync("bash", ["-c", "command -v habaki"], { env }).status).not.toBe(0);
    expect(runEvals).toBe('#!/usr/bin/env bash\nset -euo pipefail\nexec habaki capture --out "$3" --require-traces -- node evals.mjs');
  });

  it("names a missing command that run-evals starts through habaki capture", () => {
    withRunEvals('#!/usr/bin/env bash\nset -euo pipefail\nexec habaki capture --out "$3" --require-traces -- not-installed-agent\n', 0o755, () => {
      const { summary } = check("good");
      expect(summary).toContain("A command that ./run-evals calls is not installed on the runner.");
    });
  });

  it("passes good runs captured with habaki capture", () => {
    const { code, summary, outputs, log } = check("good");
    expect(log).toBeNull();
    expect(summary).toContain("<!-- habaki-pr-comment -->");
    expect(summary).toContain("4/4");
    expect(outputs).toEqual({ comment_ready: "true", check_exit: "0" });
    expect(code).toBe(0);
  }, 20_000);

  it.each([["skipped", /refunds_create/], ["wrong-id", /refunds_create/]])("reports a %s action as a failed check", (mode, text) => {
    const { summary, outputs, log } = check(mode);
    expect(log).toBeNull();
    expect(summary).toMatch(text);
    expect(summary).toContain("3/4");
    // The step hands the exit code to the "Enforce" step, after the comment is posted.
    expect(outputs).toEqual({ comment_ready: "true", check_exit: "1" });
  }, 20_000);

  it("says what to fix when the evals can't run, without leaking their output", () => {
    withRunEvals("#!/usr/bin/env bash\nprivate-agent-command\n", 0o755, () => {
      const { code, summary, outputs, log } = check("good");
      expect(code).toBe(127);
      expect(outputs).toMatchObject({ comment_ready: "false", check_exit: "127", failed_stage: "mock evaluation" });
      expect(summary).toContain("is not installed on the runner");
      expect(log).toContain("private-agent-command");
    });
    withRunEvals(runEvals, 0o644, () => {
      const { code, summary } = check("good");
      expect(code).toBe(1);
      expect(summary).toContain("chmod +x run-evals");
    });
    withRunEvals("#!/usr/bin/env bash\nexit 0\n", 0o755, () => {
      const { code, summary } = check("good");
      expect(code).toBe(1);
      expect(summary).toContain("wrote no traces");
    });
    withRunEvals("#!/usr/bin/env bash\nexit 3\n", 0o755, () => {
      const { code, summary } = check("good");
      expect(code).toBe(3);
      expect(summary).toContain("Check ./run-evals --mock locally");
    });
    expect(readdirSync(file("temp"))).toEqual([]);
  }, 30_000);
});

describe("comment step of examples/github-actions-pr-comment.yml", () => {
  type Comment = { id: number; body: string; user: { login: string } };
  const marker = "<!-- habaki-pr-comment -->";

  async function comment(existing: Comment[], stepEnv: Record<string, string>, body?: string) {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const temp = mkdtempSync(path.join(root, "comment-"));
    if (body !== undefined) writeFileSync(path.join(temp, "habaki-pr-comment.md"), body);
    const record = (name: string) => async (args: Record<string, unknown>) => { calls.push([name, args]); };
    const github = {
      paginate: async () => existing,
      rest: { issues: { listComments: {}, createComment: record("create"), updateComment: record("update") } },
    };
    const failures: string[] = [];
    const run = new Function("github", "context", "core", "require", "process", `return (async () => {${commentStep}\n})()`);
    await run(github, { repo: { owner: "o", repo: "r" }, issue: { number: 7 } },
      { setFailed: (message: string) => failures.push(message) }, createRequire(import.meta.url),
      { env: { RUNNER_TEMP: temp, HEAD_SHA: "0123456789abcdef", ...stepEnv } });
    return { calls, failures };
  }

  it("creates one comment, then updates it", async () => {
    const ready = { COMMENT_READY: "true", CHECK_EXIT: "0" };
    const created = await comment([], ready, `${marker}\nresult`);
    expect(created.calls).toEqual([["create", { owner: "o", repo: "r", issue_number: 7, body: `${marker}\nresult\n\n_Checked commit: \`0123456\`_` }]]);
    const mine = { id: 5, body: marker, user: { login: "github-actions[bot]" } };
    const someoneElse = { id: 4, body: marker, user: { login: "visitor" } };
    const updated = await comment([someoneElse, mine], ready, `${marker}\nnew`);
    expect(updated.calls).toHaveLength(1);
    expect(updated.calls[0]).toMatchObject(["update", { comment_id: 5 }]);
  });

  it("replaces an old pass when the check couldn't run, and refuses a body without the marker", async () => {
    const mine = { id: 5, body: `${marker}\nPASS`, user: { login: "github-actions[bot]" } };
    const crashed = { COMMENT_READY: "false", CHECK_EXIT: "127", FAILED_STAGE: "mock evaluation" };
    const { calls } = await comment([mine], crashed);
    expect(calls[0]).toMatchObject(["update", { comment_id: 5, body: expect.stringContaining("**mock evaluation** (exit `127`)") }]);
    expect((await comment([], crashed)).calls).toEqual([]);
    const unmarked = await comment([], { COMMENT_READY: "true", CHECK_EXIT: "0" }, "hello");
    expect(unmarked.calls).toEqual([]);
    expect(unmarked.failures).toHaveLength(1);
  });
});
