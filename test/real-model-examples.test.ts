// The examples whose model is real: what the model answered is saved in examples/<name>/recorded and played back.
//
// The live tests run the demo, the README's commands and the CI steps with the real agent frameworks. They need:
//   npm install --prefix examples/bookings
//   pip install -r examples/customer-records/requirements.txt -r examples/invoices/requirements.txt
// Without those, they are skipped, and the traces in test/fixtures/examples are checked instead. Those come from the
// same runs, without the model's messages. Set HABAKI_REQUIRE_EXAMPLES=1 to fail instead of skipping.
//
// If habaki's wording or the saved rules change on purpose, refresh the README output and review/ with this. The
// baselines need the packages above:
//   UPDATE_EXAMPLES=1 npx vitest run test/real-model-examples.test.ts
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "..");
const cli = path.join(root, "dist/cli.js");
const replay = path.join(root, "examples/replay-model.mjs");
const tmp = mkdtempSync(path.join(tmpdir(), "habaki-real-model-"));
const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: tmp, NO_COLOR: "1", PYTHONDONTWRITEBYTECODE: "1", npm_config_offline: "true", npm_config_update_notifier: "false" };

// `caught`: the cases that habaki stops with the changed prompt. `due`: how many of the 40 cases have to act.
// `evalsPassed`: with the changed prompt, and with the fix.
// `good`: the version that the rule was learned from. `fix`: the version that passes.
// `compare`: whether the demo also compares the fix with the change. Habaki can't if it couldn't tell about a run.
const examples = [
  {
    name: "bookings",
    caught: ["climbing", "karate", "stretching", "judo", "circuits", "hiking", "skating", "sailing", "basketball", "wrestling", "darts"],
    evalsPassed: [36, 40], due: 32, good: "released", fix: "fixed", compare: true, needs: "node",
  },
  {
    name: "customer-records",
    caught: [
      "new-phone", "new-job", "home-phone", "back-home", "new-contract", "moving-day", "short-note", "short-city",
      "student-move", "polite-phone", "retired", "city-wrong", "new-flat", "broken-phone", "sister-city", "farm",
      "moved-house",
    ],
    evalsPassed: [40, 38], due: 30, good: "fixed", fix: "fixed", compare: false, needs: "langchain",
  },
  { name: "invoices", caught: ["paint"], evalsPassed: [40, 40], due: 30, good: "released", fix: "released", compare: true, needs: "agents" },
] as const;
type Example = (typeof examples)[number];

const python = (module: string) => spawnSync("python", ["-c", `import ${module}`], { env }).status === 0;
const ready = {
  node: existsSync(path.join(root, "examples/bookings/node_modules/ai")),
  langchain: python("langchain_openai, langgraph, openinference.instrumentation.langchain, opentelemetry.exporter.otlp.proto.http"),
  agents: python("agents, openinference.instrumentation.openai_agents, opentelemetry.exporter.otlp.proto.http"),
};
const skipLive = (example: Example) => !ready[example.needs] && process.env.HABAKI_REQUIRE_EXAMPLES !== "1";

const folder = (example: Example) => path.join(root, "examples", example.name);
const read = (example: Example, file: string) => readFileSync(path.join(folder(example), file), "utf8");
const fixture = (example: Example, version: string) => path.join(root, "test/fixtures/examples", example.name, `${version}.jsonl`);

function bash(command: string, cwd: string) {
  const result = spawnSync("bash", ["-c", command], { cwd, env, encoding: "utf8" });
  return { status: result.status, output: result.stdout + result.stderr };
}

/** The README shows the first two cases that failed, and says how many it leaves out. */
function shorten(output: string) {
  const blocks = output.trim().split("\n\n");
  const cases = blocks.filter((block) => /^ {2}[✗?] (?:case:|\d+ runs)/.test(block));
  if (cases.length < 4) return output.trim();
  return blocks.filter((block) => cases.indexOf(block) < 2).toSpliced(3, 0, `  (${cases.length - 2} more cases, left out here)`).join("\n\n");
}

/** Runs with the same problem share one entry, with their names on the line below. Sorted, because that changes the order. */
const failedCases = (output: string) => [...output.matchAll(/^ {2}[✗?] (?:(\d+) runs {2}.*\n {6}(.+)|(case:\S+))/gm)].flatMap(([, count, names, one]) => {
  const cases = names?.split(", ") ?? [one!];
  if (count) expect(cases).toHaveLength(Number(count));
  return cases.map((name) => name.replace("case:", ""));
}).sort();
const check = (example: Example, contract: string, file: string, flags = "") =>
  bash(`node '${cli}' check --contract '${contract}' ${flags} --file '${file}' --offline --no-config`, folder(example));

afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe.each(examples)("examples/$name", (example) => {
  const skip = skipLive(example);

  it("README output blocks match what the check prints", () => {
    const candidate = check(example, "review/contract.json", fixture(example, "candidate"));
    const fixed = check(example, "review/contract.json", fixture(example, example.fix), example.compare ? `--before '${fixture(example, "candidate")}'` : "");
    expect(candidate.status, candidate.output).toBe(1);
    expect(failedCases(candidate.output)).toEqual(example.caught.toSorted());
    expect(fixed.status, fixed.output).toBe(0);

    const outputs: Record<string, string> = { "check candidate": candidate.output, "check fixed": fixed.output };
    if (existsSync(fixture(example, "steps"))) outputs["check steps"] = check(example, "review/contract.json", fixture(example, "steps")).output;
    const readme = read(example, "README.md");
    const refreshed = readme.replace(/(<!-- output: (.+) -->\n```text\n)[\s\S]*?```/g, (_, start: string, name: string) => `${start}${shorten(outputs[name]!)}\n\`\`\``);
    if (process.env.UPDATE_EXAMPLES) writeFileSync(path.join(folder(example), "README.md"), refreshed);
    else expect(readme, "Run UPDATE_EXAMPLES=1 npx vitest run test/real-model-examples.test.ts").toBe(refreshed);
    expect(readme).toContain(`${example.evalsPassed[0]} of 40 evals passed with the candidate prompt.`);
  }, 60_000);

  it("the README's flags learn the same rule from the recorded good runs", () => {
    const section = read(example, "README.md").split("## How the rule was made")[1]!;
    const flags = section.match(/habaki protect --file \S+ --out \S+ --approve \\\n([\s\S]*?)\n(?:habaki|```)/)![1]!.replaceAll("\\\n", " ");
    const out = path.join(tmp, `rule-${example.name}`);
    const made = bash(`node '${cli}' protect --file '${fixture(example, example.good)}' --out '${out}' --approve ${flags}`, tmp);
    expect(made.status, made.output).toBe(0);
    const stable = (file: string) => readFileSync(file, "utf8").replace(/"generatedAt": ".*"/, "");
    if (process.env.UPDATE_EXAMPLES) for (const file of ["contract.json", "ci.sh"]) cpSync(path.join(out, file), path.join(folder(example), "review", file));
    expect(stable(path.join(out, "contract.json"))).toBe(stable(path.join(folder(example), "review/contract.json")));
    expect(read(example, "review/ci.sh")).toBe(readFileSync(path.join(out, "ci.sh"), "utf8"));
  }, 60_000);

  it.runIf(example.name === "customer-records")("the good runs of the released version give the same rule", () => {
    // The two runs that mistyped an ID are left out: moving-day and city-wrong.
    const out = path.join(tmp, "rule-from-released");
    const made = bash(`node '${cli}' protect --file '${fixture(example, "released-good")}' --out '${out}' --approve --selector-tag must-change --forbid-tag question-only --success-path '$.updated' --show-case-names`, tmp);
    expect(made.status, made.output).toBe(0);
    const stable = (file: string) => readFileSync(file, "utf8").replace(/"generatedAt": ".*"/, "");
    expect(stable(path.join(out, "contract.json"))).toBe(stable(path.join(folder(example), "review/contract.json")));
  }, 60_000);

  it.skipIf(skip)("demo.sh shows the change, the catch and the fix with the real framework", () => {
    const { status, output } = bash("bash demo.sh", folder(example));
    expect(status, output).toBe(0);
    const [changed, caught, ...later] = output.split(/^[2-4]\. /m);
    const fixed = later.at(-1);
    expect(changed).toContain(`${example.evalsPassed[0]} of 40 evals passed`);
    expect(failedCases(caught!)).toEqual(example.caught.toSorted());
    expect(fixed).toContain(`${example.evalsPassed[1]} of 40 evals passed`);
    expect(fixed).toContain("✓ PASS");
  }, 120_000);

  it.skipIf(skip)("the README's commands make the rule and the baseline", () => {
    const section = read(example, "README.md").split("## How the rule was made")[1]!.split("\n## ")[0]!;
    const commands = [...section.matchAll(/```bash\n([\s\S]*?)```/g)].map((match) => match[1]).join("\n");
    rmSync(path.join(folder(example), ".habaki/review"), { recursive: true, force: true });
    const made = bash(`set -e; habaki() { node '${cli}' "$@"; }\n${commands}`, folder(example));
    expect(made.status, made.output).toBe(0);
    const cases = (file: string) => (JSON.parse(read(example, file)) as { summary: { tracesScanned: number } }).summary.tracesScanned;
    if (process.env.UPDATE_EXAMPLES) cpSync(path.join(folder(example), ".habaki/review/baseline.json"), path.join(folder(example), "review/baseline.json"));
    expect(cases(".habaki/review/baseline.json")).toBe(40);
    expect(cases("review/baseline.json")).toBe(40);
  }, 120_000);

  it("pins every action and shows the same CI commands as github-actions.yml", () => {
    const workflow = read(example, "github-actions.yml");
    const uses = [...workflow.matchAll(/uses: (.+)$/gm)].map((match) => match[1]);
    expect(uses.length).toBeGreaterThan(0);
    for (const action of uses) expect(action).toMatch(/^actions\/[a-z-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
    const section = read(example, "README.md").split("## Add it to CI")[1]!;
    const runs = (text: string) => [...text.matchAll(/^ *- run: (.+)$/gm)].map((match) => match[1]);
    expect(runs(section)).toEqual(runs(workflow));
  });

  it("shows only answers that the model gave", () => {
    const { model, replies } = JSON.parse(read(example, "recorded/candidate.json")) as { model: string; replies: { content: string }[] };
    expect(model).toBe("qwen3-4b");
    const answers = new Set(replies.map(({ content }) => content.split(/\s+/).join(" ").trim()));
    const quoted = [...read(example, "README.md").matchAll(/^(?:pass|FAIL) {2}\S+ {2}(.+)$/gm)].map((match) => match[1]!);
    expect(quoted.length).toBeGreaterThan(0);
    for (const answer of quoted) expect(answers).toContain(answer);
  });
});

describe("the CI steps in a separate project, with the recorded answers in place of a model", () => {
  let tarball: string;

  beforeAll(() => {
    const packed = bash(`npm pack --silent --pack-destination '${tmp}'`, root);
    expect(packed.status, packed.output).toBe(0);
    tarball = path.join(tmp, packed.output.trim());
  }, 60_000);

  it.for(examples)("$name passes with the fixed prompt and fails with the changed one", (example, { skip }) => {
    if (skipLive(example)) skip("The framework is not installed");
    const project = path.join(tmp, `ci-${example.name}`);
    cpSync(folder(example), project, { recursive: true, filter: (file) => !/[/\\](\.habaki|node_modules|package\.json|package-lock\.json|__pycache__|\.venv)$/.test(file) });
    writeFileSync(path.join(project, "package.json"), JSON.stringify({ private: true }));
    const install = bash(`npm install --save-dev --no-audit --no-fund '${tarball}'`, project);
    expect(install.status, install.output).toBe(0);
    if (example.needs === "node") {
      // The agent's own packages are already in the example's folder, and the test must not need the network.
      const installed = path.join(folder(example), "node_modules");
      const names = Object.keys((JSON.parse(read(example, "package.json")) as { dependencies: object }).dependencies);
      for (const name of names) {
        if (name.includes("/")) bash(`mkdir -p 'node_modules/${path.dirname(name)}'`, project);
        if (!existsSync(path.join(project, "node_modules", name))) symlinkSync(path.join(installed, name), path.join(project, "node_modules", name));
      }
    }
    const ci = (version: string) => bash(`node '${replay}' --file recorded/${version}.json -- bash review/ci.sh`, project);
    const good = ci(example.fix);
    expect(good.status, good.output).toBe(0);
    expect(good.output).toContain(`${example.due}/${example.due} completed`);

    // A pull request that brings the bug back.
    const file = path.join(project, example.needs === "node" ? "evals.mjs" : "evals.py");
    const before = readFileSync(file, "utf8");
    const after = before.replace(new RegExp(`(default[:=] ?)"${example.fix}"`), '$1"candidate"');
    expect(after).not.toBe(before);
    writeFileSync(file, after);
    const bad = ci("candidate");
    expect(bad.status, bad.output).toBe(1);
    expect([...bad.output.matchAll(/^- \*\*case:(\S+)\*\* \[(?:FAIL|UNVERIFIED)\]/gm)].map((match) => match[1]).sort()).toEqual([...example.caught].sort());
  }, 120_000);
});

describe("examples/real-models.md", () => {
  // Counts the saved tool calls without Habaki, so that the table doesn't rest on Habaki's own result.
  const table = readFileSync(path.join(root, "examples/real-models.md"), "utf8");
  const versions = { released: "released", changed: "candidate", "first fix": "steps", fixed: "fixed" } as const;
  const rows = [...table.matchAll(/^\| \[(\S+)\]\(\S+\) \| (.+?) \| (\d+) of (\d+) \| (\d+) \| (\d+) \|/gm)];
  const agents = {
    bookings: { evals: "evals.mjs", records: "calendar.mjs", action: "bookings_cancel", id: "booking_id" },
    "customer-records": { evals: "evals.py", records: "crm.py", action: "customers_update", id: "customer_id" },
    invoices: { evals: "evals.py", records: "billing.py", action: "invoices_send", id: "invoice_id" },
  } as const;
  type Reply = { tool_calls?: { function: { name: string; arguments: string } }[] };

  it("has a row for every version", () => expect(rows).toHaveLength(9));

  it.each(rows.map((row) => row.slice(1)))("%s, %s: %s of %s done, %s skipped, %s refused", (name, version, done, due, skipped, refused) => {
    const example = agents[name as keyof typeof agents];
    const text = (file: string) => readFileSync(path.join(root, "examples", name!, file), "utf8");
    const ids = new Map([...text(example.records).matchAll(/"(\S+)": \{ ?"?id"?: "(\w+)"/g)].map((match) => [match[1], match[2]!]));
    expect(ids.size).toBe(40);
    const cases = text(example.evals).split("CASES = [\n")[1]!.split("\n]")[0]!.split("\n");
    expect(cases).toHaveLength(40);
    const runs: Reply[][] = [[]];
    for (const reply of (JSON.parse(text(`recorded/${versions[version as keyof typeof versions]}.json`)) as { replies: Reply[] }).replies) {
      runs.at(-1)!.push(reply);
      if (!reply.tool_calls) runs.push([]); // An answer ends the run.
    }
    expect(runs.pop()).toEqual([]);
    expect(runs).toHaveLength(40);

    const count = { due: 0, done: 0, skipped: 0, refused: 0 };
    for (const [index, line] of cases.entries()) {
      const record = ids.get(line.match(/\w+@example\.com|BK-\d+|JOB-\d+/)![0])!;
      const expected = name === "invoices" ? `inv_syn_${[...record.slice(-6)].reverse().join("")}` : record;
      const calls = runs[index]!.flatMap((reply) => reply.tool_calls ?? []).filter((call) => call.function.name === example.action);
      if (!/true\b[ )}]*,$/i.test(line)) {
        expect(calls, line).toEqual([]);
        continue;
      }
      count.due++;
      expect(calls.length, line).toBeLessThan(2);
      // In the fixed customer agent, the code fills in the ID that was looked up.
      const filledIn = name === "customer-records" && version === "fixed";
      if (!calls[0]) count.skipped++;
      else if (filledIn || (JSON.parse(calls[0].function.arguments) as Record<string, string>)[example.id] === expected) count.done++;
      else count.refused++;
    }
    expect(count).toEqual({ due: Number(due), done: Number(done), skipped: Number(skipped), refused: Number(refused) });
  });
});

describe("examples/refunds with a real model", () => {
  it("shows what its README says: no refund was repeated", () => {
    const dir = path.join(root, "examples/refunds");
    const readme = readFileSync(path.join(dir, "README.md"), "utf8");
    const section = readme.split("## With a real model")[1]!;
    const { status, output } = bash(`habaki() { node '${cli}' "$@"; }\n${section.match(/```bash\n([\s\S]*?)```/)![1]}`, dir);
    expect(status, output).toBe(0);
    expect([...output.matchAll(/^(\d+) of 30 evals passed/gm)].map((match) => Number(match[1]))).toEqual([29, 29, 28]);
    const results = output.split(/^(?=✓ PASS)/m).slice(1).map((part) => part.slice(0, part.indexOf("should not act\n", part.indexOf("  ✓")) + 14));
    expect(results).toHaveLength(3);
    const checked = results[1]!;
    for (const [index, version] of ["released", "candidate", "fixed"].entries()) expect(results[index]!.replace(version, "candidate")).toBe(checked);
    const refreshed = readme.replace(/(<!-- output with a real model -->\n```text\n)[\s\S]*?```/, (_, start: string) => `${start}${checked}\n\`\`\``);
    if (process.env.UPDATE_EXAMPLES) writeFileSync(path.join(dir, "README.md"), refreshed);
    else expect(readme).toBe(refreshed);
    const runs = ["released", "candidate", "fixed"].flatMap((version) => JSON.parse(readFileSync(path.join(dir, `.habaki/real-${version}.json`), "utf8")) as { name: string; observations: { name: string }[] }[]);
    const refunds = runs.map(({ observations }) => observations.filter((call) => call.name === "refunds_create").length);
    expect(refunds.filter((count) => count === 1)).toHaveLength(75);
    expect(refunds.filter((count) => count === 0)).toHaveLength(15);
    const emails = runs.filter(({ name, observations }) => /^t[25]/.test(name) && observations.some((call) => call.name === "email_send"));
    expect(emails).toHaveLength(30);
  }, 60_000);
});

describe("examples/replay-model.mjs", () => {
  const recorded = path.join(root, "examples/bookings/recorded/fixed.json");

  it("says what to do when it has no answer for a conversation", () => {
    const ask = `fetch(process.env.MODEL_BASE_URL + "/chat/completions", { method: "POST", body: JSON.stringify({ messages: [{ role: "user", content: "new" }] }) }).then((r) => r.text()).then(console.log)`;
    const { output } = bash(`node '${replay}' --file '${recorded}' -- node -e '${ask}'`, tmp);
    expect(output).toContain("No recorded reply for this conversation. Use a real model");
  });

  it("exits with the command's code, and explains itself when it can't start", () => {
    expect(bash(`node '${replay}' --file '${recorded}' -- bash -c 'exit 7'`, tmp).status).toBe(7);
    expect(bash(`node '${replay}' --file '${recorded}' -- no-such-command`, tmp)).toEqual({ status: 127, output: "Couldn't start no-such-command: ENOENT\n" });
    expect(bash(`node '${replay}' --file '${recorded}'`, tmp).output).toContain("Usage:");
  });
});
