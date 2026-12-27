import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as samples from "../docs/protect-demo.mjs";
import { runCli } from "../src/cli.js";

let dir: string;
let output: string[];
const file = (name: string) => path.join(dir, name);
const demo = (...flags: string[]) => runCli(["protect", "--demo", ...flags]);

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "habaki-protect-demo-"));
  output = [];
  vi.spyOn(console, "log").mockImplementation(line => { output.push(line); });
  vi.spyOn(console, "error").mockImplementation(line => { output.push(line); });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe("protect --demo", () => {
  it("runs from source outside the checkout without config, input, approval or output files", async () => {
    await writeFile(file("habaki.config.json"), "PRIVATE-invalid-config");
    await writeFile(file("contract.json"), "PRIVATE-saved-contract");
    const result = spawnSync(process.execPath, [
      "--import", createRequire(import.meta.url).resolve("tsx"), path.resolve("src/cli.ts"), "protect", "--demo",
    ], {
      cwd: dir, env: { HOME: dir, PATH: process.env.PATH }, input: "approve\n", encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/synthetic.*offline/);
    expect(result.stdout).toContain("Require exactly one mcp__slack__post_message call with $.ok = true");
    expect(result.stdout).toContain("3/3 matched \"issue_id\" to earlier cli:gh:pr:view $.issueId");
    expect(result.stdout).toMatch(/Holdout 1\/1 passed[\s\S]*FAIL · 3\/4 completed · outcome_missing/);
    expect(result.stdout).toMatch(/early return[\s\S]*wait for the acknowledgement/);
    expect(result.stdout).toMatch(/same contract[\s\S]*PASS · 4\/4 completed/);
    expect(result.stdout).toContain("habaki showcase --open");
    expect(result.stdout).toContain("habaki capture --out traces.jsonl");
    expect(result.stdout).toContain("habaki protect --file traces.json --out ./review");
    expect(result.stdout).toContain(
      "habaki check --offline --no-config --format markdown --contract review/contract.json --baseline review/baseline.json --file candidate.json",
    );
    expect(result.stdout + result.stderr).not.toMatch(/PRIVATE|Type approve|--approve|ENG-4|C01TRIAGE99|11111111-1111/);
    expect((await readdir(dir)).sort()).toEqual(["contract.json", "habaki.config.json"]);
    expect(await readFile(file("contract.json"), "utf8")).toBe("PRIVATE-saved-contract");
  });

  it("fails closed if the omission disappears or the repaired evaluation uses different inputs", async () => {
    const intact = samples.triageCases();
    const mismatch = samples.triageCases();
    mismatch.stopped[3]!.input = { prNumber: "another case" };
    vi.spyOn(samples, "triageCases")
      .mockReturnValueOnce({ ...intact, stopped: intact.clean })
      .mockReturnValueOnce(mismatch);
    expect(await demo()).toBe(1);
    expect(output.at(-1)).toContain("expected exactly one missing post");
    expect(await demo()).toBe(1);
    expect(output.at(-1)).toContain("Could not verify");
    expect(output.join("\n")).not.toContain("PASS ·");
  });

  it("rejects mixed modes and paths before processing examples or writing reports", async () => {
    const cases = vi.spyOn(samples, "triageCases");
    const report = file("demo.html");
    for (const flags of [
      ["--approve"], ["--out", dir], ["--file", "PRIVATE-train"], ["--holdout", "-"],
      ["--config=PRIVATE-policy"], ["--all-traces"], ["--allow-new-tools"], ["--selector-tag", "triage"],
      ["--require-outcome", "post"], ["--required-arg", "id"], ["--success-path", "$.ok"],
      ["--success-equals", "true"], ["--local"], ["--open"], ["PRIVATE-path"],
      ["--demo"], ["--html", file("second.html")],
    ]) {
      expect(await demo("--html", report, ...flags)).toBe(1);
    }
    for (const value of ["", "-", file("contract.json")]) expect(await demo("--html", value)).toBe(1);
    expect(await runCli(["protect", "--file", "PRIVATE-train", "--holdout", "held", "--out", dir,
      "--html", report])).toBe(1);
    expect(cases).not.toHaveBeenCalled();
    expect(output.join("\n")).not.toContain("PRIVATE");
    expect(await readdir(dir)).toEqual([]);
  });

  it("renders the broken v2 scan only on request and never overwrites an existing file", async () => {
    const target = file("skipped post.html");
    expect(await demo("--offline", "--no-config", "--html", target)).toBe(0);
    const html = await readFile(target, "utf8");
    const data = html.match(/<script id="habaki-report-data" type="application\/json">(.+?)<\/script>/)?.[1];
    expect(JSON.parse(data!).summary.efficiency).toMatchObject({
      eligible: 4, succeeded: 3, failed: 1, unverified: 0, distinctCases: 4, pricedAttempts: 4,
    });
    expect(html).not.toMatch(/ENG-4|C01TRIAGE99|11111111-1111/);
    await writeFile(target, "preserve");
    expect(await demo("--html", target)).toBe(1);
    expect(await readFile(target, "utf8")).toBe("preserve");
    expect(await readdir(dir)).toEqual(["skipped post.html"]);
  });
});
