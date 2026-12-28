import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { copyFile, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { createTraceRecorder } from "../src/index.js";

const tmpDirs: string[] = [];
afterEach(async () => {
  for (const tmp of tmpDirs.splice(0)) await rm(tmp, { recursive: true, force: true });
});

function createCanonicalTempDir(): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "habaki-menu-")));
  tmpDirs.push(dir);
  return dir;
}

// Simulate a terminal in an isolated child. Wait for each readline prompt
// before sending input so tests exercise the same flow as a person typing.
async function interactiveScan(cwd: string, choices: string[], extraArgs: string[] = []) {
  const cli = pathToFileURL(path.resolve("dist/cli.js")).href;
  const args = ["scan", "--interactive", "--file", "sample data.json", "--offline", "--no-color", ...extraArgs];
  const child = spawn(process.execPath, ["--input-type=module", "--eval", `
    import { runCli } from ${JSON.stringify(cli)};
    for (const stream of [process.stdin, process.stdout]) {
      Object.defineProperty(stream, "isTTY", { value: true });
    }
    process.exitCode = await runCli(${JSON.stringify(args)});
  `], { cwd, env: { ...process.env, CI: "", TMPDIR: cwd, TEMP: cwd, TMP: cwd }, timeout: 12_000 });
  let output = "";
  let pending = "";
  let errors = "";
  child.stderr.on("data", chunk => { errors += chunk; });
  child.stdout.on("data", chunk => {
    output += chunk;
    pending += chunk;
    if (pending.includes("Choice [1]: ") || pending.includes("Write policy config to [./habaki.config.json]: ")) {
      pending = "";
      child.stdin.write((choices.shift() ?? "q") + "\n");
    }
  });
  const status = await new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  expect(status, errors + output).toBe(0);
  expect(choices).toEqual([]);
  return output;
}

describe("Interactive scan", () => {
  it("offers a working default report, locates within the selected file and keeps existing configuration", async () => {
    const tmp = createCanonicalTempDir();
    await copyFile("examples/demo-traces.json", path.join(tmp, "sample data.json"));
    const configPath = path.join(tmp, "habaki.config.json");
    const original = JSON.stringify({
      version: 1,
      tools: { custom: { sideEffect: "mutating", verified: true } },
      pricing: { personal: { inputPer1M: 1, outputPer1M: 2 } },
    });
    await writeFile(configPath, original);
    const output = await interactiveScan(tmp, ["2", "5", "", "5", "starter.json", "q"]);
    expect(output).toContain("[1] Open the interactive HTML report");
    const reports = (await readdir(tmp)).filter(name => name.startsWith("habaki-report-"));
    expect(reports).toHaveLength(1);
    const report = path.join(tmp, reports[0]!, "habaki-xray-latest.html");
    expect(await readFile(report, "utf8")).toContain("habaki-report-data");
    if (process.platform !== "win32") {
      expect((await stat(path.dirname(report))).mode & 0o777).toBe(0o700);
      expect((await stat(report)).mode & 0o777).toBe(0o600);
    }
    expect(output).toContain("Local Session Drilldown");
    expect(output).toContain("embedded_url_userinfo");
    expect(output).toContain("File: " + path.join(tmp, "sample data.json"));
    expect(output).not.toContain("<traces.json>");
    expect(output).toContain("Kept existing file");
    expect(await readFile(configPath, "utf8")).toBe(original);
    expect(JSON.parse(await readFile(path.join(tmp, "starter.json"), "utf8")).version).toBe(1);
    expect(await runCli(["init", "--preset", "codex", "--out", configPath])).toBe(1);
    expect(await readFile(configPath, "utf8")).toBe(original);
    expect(await runCli(["init", "--preset", "codex", "--merge", configPath, "--out", configPath])).toBe(0);
    expect(JSON.parse(await readFile(path.join(tmp, "habaki.config.json"), "utf8"))).toMatchObject(JSON.parse(original));
  }, 20_000);

  it("honors the explicit opt-out in a TTY", async () => {
    const tmp = createCanonicalTempDir();
    await copyFile("examples/demo-traces.json", path.join(tmp, "sample data.json"));
    expect(await interactiveScan(tmp, [], ["--no-interactive"])).not.toContain("Choice [1]");
  }, 20_000);
});

describe("Saving a rule for something that is hard to undo", () => {
  it("offers to save it as --strict", async () => {
    const tmp = createCanonicalTempDir();
    const recorder = createTraceRecorder();
    for (const n of [1, 2, 3, 4, 5]) {
      const run = recorder.case(`t${n}`, { input: { message: `Refund order A-${n}001` } });
      run.tool("get_order", { order_id: `A-${n}001` }, { order_id: `A-${n}001`, total: 10 + n });
      run.tool("refund_order", { order_id: `A-${n}001` }, { ok: true });
      run.finish({ output: "Done." });
    }
    await recorder.writeFile(path.join(tmp, "good.json"));
    const save = async (answer: string) => {
      const out = path.join(tmp, answer);
      const child = spawn(process.execPath, ["--input-type=module", "--eval", `
        import { runCli } from ${JSON.stringify(pathToFileURL(path.resolve("dist/cli.js")).href)};
        for (const stream of [process.stdin, process.stdout]) Object.defineProperty(stream, "isTTY", { value: true });
        process.exitCode = await runCli(${JSON.stringify(["protect", "--check-lookup", "--file", "good.json", "--out", out, "--require-outcome", "refund_order"])});
      `], { cwd: tmp, env: { ...process.env, CI: "" }, timeout: 12_000 });
      let output = "";
      let pending = "";
      child.stdout.on("data", chunk => {
        output += chunk;
        pending += chunk;
        if (/Save this test\?.* > /.test(pending)) {
          pending = "";
          child.stdin.write(`${answer}\n`);
        } else if (/\] > /.test(pending)) {
          pending = "";
          child.stdin.write("1\n");
        }
      });
      const status = await new Promise(resolve => { child.on("close", resolve); });
      expect(status, output).toBe(0);
      expect(output).toContain("s = save it as --strict");
      return JSON.parse(await readFile(path.join(out, "contract.json"), "utf8")).contracts[0].hardInvariants;
    };
    expect(await save("y")).toMatchObject({ warnOnSeparateWork: true, outcome: { ignoreClearRefusals: true } });
    const strict = await save("s");
    for (const key of ["warnOnNewReads", "warnOnSeparateWork", "acceptOtherLookups"]) expect(strict).not.toHaveProperty(key);
    expect(strict.outcome).not.toHaveProperty("ignoreClearRefusals");
  });
});
