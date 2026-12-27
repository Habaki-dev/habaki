// Runs the example projects the way a reader would: the demo, the README's output and commands,
// and the CI steps in a separate project with habaki installed from its tarball.
//
// If habaki's wording changes on purpose, refresh the README output with:
//   UPDATE_EXAMPLES=1 npx vitest run test/examples.test.ts
//
// The Python example needs `pip install -r examples/pr-triage/requirements.txt`. Without it, its
// recorded traces are still checked. Set HABAKI_REQUIRE_PYTHON=1 to fail instead of skipping.
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "..");
const cli = path.join(root, "dist/cli.js");
const tmp = mkdtempSync(path.join(tmpdir(), "habaki-examples-"));
const env: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  HOME: tmp,
  NO_COLOR: "1",
  PYTHONDONTWRITEBYTECODE: "1",
  npm_config_update_notifier: "false",
  npm_config_offline: "true",
};

const examples = [
  { name: "refunds", ext: "json", evals: 6, caught: ["t1", "t3", "t6"], problem: "Called refunds_create 2×" },
  { name: "support-ticket-routing", ext: "json", evals: 7, caught: ["t1", "t3", "t6"], problem: "wrong \"ticket_id\"" },
  { name: "pr-triage", ext: "jsonl", evals: 7, caught: ["t2", "t6"], problem: "Stopped before request_review" },
] as const;
type Example = (typeof examples)[number];

const pythonReady = spawnSync("python", ["-c", "import pydantic_ai, pytest, opentelemetry.exporter.otlp.proto.http"], { env }).status === 0;
const skipPython = !pythonReady && process.env.HABAKI_REQUIRE_PYTHON !== "1";
const needsPython = (example: Example) => example.name === "pr-triage";

const folder = (example: Example) => path.join(root, "examples", example.name);
const read = (example: Example, file: string) => readFileSync(path.join(folder(example), file), "utf8");

function bash(command: string, cwd: string) {
  const result = spawnSync("bash", ["-c", command], { cwd, env, encoding: "utf8" });
  return { status: result.status, output: result.stdout + result.stderr };
}

function failedCases(output: string) {
  return [...output.matchAll(/^ {2}[✗?] case:(t\d+)/gm)].map((match) => match[1]);
}

/** The same, from the Markdown report that review/ci.sh prints. */
function failedInReport(output: string) {
  return [...output.matchAll(/^- \*\*case:(t\d+)\*\* \[(?:FAIL|UNVERIFIED|FORBIDDEN)\]/gm)].map((match) => match[1]);
}

/** The commands in a workflow file, in order. */
const ciSteps = (example: Example) =>
  [...read(example, "github-actions.yml").matchAll(/^ +- run: (.+)$/gm)].map((match) => match[1]!);

afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe.each(examples)("examples/$name", (example) => {
  const skip = needsPython(example) && skipPython;

  it.skipIf(skip)("demo.sh shows the silent failure, the catch and the fix", () => {
    const { status, output } = bash("bash demo.sh", folder(example));
    expect(status, output).toBe(0);
    const [silent, caught, fixed] = output.split(/^[23]\. /m);
    expect(silent).toMatch(new RegExp(`${example.evals} (of ${example.evals} evals )?passed`));
    expect(silent).not.toMatch(/FAIL|failed/);
    expect(failedCases(caught!)).toEqual(example.caught);
    expect(caught).toContain(example.problem);
    expect(fixed).toMatch(new RegExp(`${example.evals} (of ${example.evals} evals )?passed`));
    expect(fixed).toContain("✓ PASS");
  }, 60_000);

  it("README output blocks match what the commands print", () => {
    const dir = path.join(tmp, `readme-${example.name}`);
    const traces = needsPython(example) ? path.join(root, "test/fixtures/examples/pr-triage") : dir;
    const evals: Record<string, string> = {};
    if (!needsPython(example)) {
      for (const agent of ["candidate", "fixed"]) {
        const run = bash(`node evals.mjs --agent ${agent} --out '${dir}/${agent}.json'`, folder(example));
        expect(run.status, run.output).toBe(0);
        evals[agent] = run.output;
      }
    }
    const check = (file: string, flags = "") => bash(
      `node '${cli}' check --contract review/contract.json ${flags} --file '${traces}/${file}.${example.ext}' --offline --no-config`,
      folder(example),
    );
    const candidate = check("candidate");
    const fixed = check("fixed", `--before '${traces}/candidate.${example.ext}'`);
    expect(candidate.status, candidate.output).toBe(1);
    expect(failedCases(candidate.output)).toEqual(example.caught);
    expect(fixed.status, fixed.output).toBe(0);

    const outputs: Record<string, string> = {
      "evals candidate": evals.candidate ?? "",
      "check candidate": candidate.output,
      "check fixed": fixed.output,
    };
    const readme = read(example, "README.md");
    const refreshed = readme.replace(
      /(<!-- output: (.+) -->\n```text\n)[\s\S]*?```/g,
      (_, start: string, name: string) => `${start}${outputs[name]!.trim()}\n\`\`\``,
    );
    if (process.env.UPDATE_EXAMPLES) writeFileSync(path.join(folder(example), "README.md"), refreshed);
    else expect(readme, "Run UPDATE_EXAMPLES=1 npx vitest run test/examples.test.ts").toBe(refreshed);
  }, 60_000);

  it.skipIf(skip)("the README's commands rebuild a rule that catches the same cases", () => {
    const section = read(example, "README.md").split("## How the rule was made")[1]!;
    const commands = section.match(/```bash\n([\s\S]*?)```/)![1]!;
    rmSync(path.join(folder(example), ".habaki/review"), { recursive: true, force: true });
    rmSync(path.join(folder(example), `.habaki/good.${example.ext}`), { force: true });
    const made = bash(`set -e; habaki() { node '${cli}' "$@"; }\n${commands}`, folder(example));
    expect(made.status, made.output).toBe(0);
    if (process.env.UPDATE_EXAMPLES) cpSync(path.join(folder(example), ".habaki/review/ci.sh"), path.join(folder(example), "review/ci.sh"));
    expect(read(example, "review/ci.sh"), "Run UPDATE_EXAMPLES=1 npx vitest run test/examples.test.ts")
      .toBe(read(example, ".habaki/review/ci.sh"));

    const candidate = needsPython(example)
      ? path.join(root, "test/fixtures/examples/pr-triage/candidate.jsonl")
      : path.join(tmp, `rebuild-${example.name}.json`);
    if (!needsPython(example)) bash(`node evals.mjs --agent candidate --out '${candidate}'`, folder(example));
    const { status, output } = bash(
      `node '${cli}' check --contract .habaki/review/contract.json --file '${candidate}' --offline --no-config`,
      folder(example),
    );
    expect(status, output).toBe(1);
    expect(failedCases(output)).toEqual(example.caught);
  }, 60_000);

  it("pins every action in github-actions.yml to a full commit", () => {
    const uses = [...read(example, "github-actions.yml").matchAll(/uses: (.+)$/gm)].map((match) => match[1]);
    expect(uses.length).toBeGreaterThan(0);
    for (const action of uses) expect(action).toMatch(/^actions\/[a-z-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
  });

  it("README shows the same CI commands as github-actions.yml", () => {
    const section = read(example, "README.md").split("## Add it to CI")[1]!;
    expect([...section.matchAll(/^- run: (.+)$/gm)].map((match) => match[1])).toEqual(ciSteps(example));
  });
});

it("all examples have the same review/ci.sh, also when the Python one can't be rebuilt here", () => {
  expect(new Set(examples.map((example) => read(example, "review/ci.sh"))).size).toBe(1);
});

describe("the examples' CI steps in a separate project", () => {
  let tarball: string;

  beforeAll(() => {
    const packed = bash(`npm pack --silent --pack-destination '${tmp}'`, root);
    expect(packed.status, packed.output).toBe(0);
    tarball = path.join(tmp, packed.output.trim());
  }, 60_000);

  it.for(examples)("$name passes on the fixed agent and fails on the broken one", (example, { skip }) => {
    if (needsPython(example) && skipPython) skip("Python packages are not installed");
    const project = path.join(tmp, `ci-${example.name}`);
    // Generated folders would hide a missing step, so copy only what is in Git.
    cpSync(folder(example), project, { recursive: true, filter: (file) => !/[/\\](\.habaki|__pycache__|\.pytest_cache|\.venv)$/.test(file) });
    writeFileSync(path.join(project, "package.json"), JSON.stringify({ private: true }));
    const install = bash(`npm install --save-dev --no-audit --no-fund '${tarball}'`, project);
    expect(install.status, install.output).toBe(0);

    // The packages are already installed here, and the test must not need the network.
    const steps = ciSteps(example).filter((step) => !step.includes("pip install"));
    const runAll = () => {
      for (const step of steps.slice(0, -1)) {
        const { status, output } = bash(step, project);
        expect(status, `${step}\n${output}`).toBe(0);
      }
      return bash(steps.at(-1)!, project);
    };

    const good = runAll();
    expect(good.status, good.output).toBe(0);

    // A pull request that brings the bug back.
    const file = path.join(project, needsPython(example) ? "conftest.py" : "evals.mjs");
    const before = readFileSync(file, "utf8");
    const after = before.replace(/(default[:=] ?)"fixed"/, '$1"candidate"');
    expect(after).not.toBe(before);
    writeFileSync(file, after);
    rmSync(path.join(project, ".habaki"), { recursive: true, force: true });
    const bad = runAll();
    expect(bad.status, bad.output).toBe(1);
    expect(failedInReport(bad.output)).toEqual(example.caught);
  }, 120_000);
});
