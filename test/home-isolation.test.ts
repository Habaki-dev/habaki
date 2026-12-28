import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { runDoctorCheck } from "../src/analyze/doctor.js";
import { forbidPath, KEEP, realHomes, takeViolations } from "./support/isolate-home.js";

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "habaki-isolation-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("test isolation", () => {
  it("runs with an empty home folder and none of the developer's settings", () => {
    expect(os.homedir()).toContain("habaki-test-home-");
    expect(realHomes).not.toContain(os.homedir());
    expect(readdirSync(os.homedir())).toEqual([]);
    expect(Object.keys(process.env).filter((name) =>
      /^(?:XDG_|CLAUDE|CODEX|FACTORY|ANTIGRAVITY|GEMINI|CURSOR|OPENCODE|LANGFUSE|LANGSMITH|OTEL_|HABAKI_(?!TARBALL|REQUIRE_PYTHON|REQUIRE_EXAMPLES|DOCS_)|NO_COLOR|FORCE_COLOR|CI$|npm_)/.test(name),
    )).toEqual([]);
  });

  it("keeps every setting that a test file reads", () => {
    // A setting that is missing from KEEP is removed without a word, so CI could skip tests it asked for.
    const removed = readdirSync("test").filter((file) => file.endsWith(".test.ts")).flatMap((file) => {
      const source = readFileSync(path.join("test", file), "utf8");
      return [...source.matchAll(/process\.env\.((?:HABAKI|UPDATE)_\w+)/g)]
        .map((match) => match[1]!)
        .filter((name) => !KEEP.test(name) && !source.includes(`${name}: `)) // skips settings that the file sets itself
        .map((name) => `${file}: ${name}`);
    });
    expect(removed, "Add these to KEEP in test/support/isolate-home.ts").toEqual([]);
  });

  it("gives child processes the same empty home folder", () => {
    const child = spawnSync(process.execPath, ["-p", "require('node:os').homedir()"], { encoding: "utf8" });
    expect(child.stdout.trim()).toBe(os.homedir());
  });

  it("catches a read of a real agent store even when the code under test hides the error", async () => {
    const store = path.join(tempDir(), "sessions");
    await mkdir(store);
    const allowAgain = forbidPath(store);
    await expect(readdir(store)).rejects.toThrow("touched a real agent store");
    expect(() => existsSync(path.join(store, "a.jsonl"))).toThrow("touched a real agent store");
    expect(takeViolations()).toHaveLength(2);

    const report = await runDoctorCheck({ env: { CODEX_HOME: store } });
    expect(report.agents.find((agent) => agent.source === "codex")!.found).toBe(false);
    expect(takeViolations()[0]).toContain(store);
    allowAgain();
  });

  it("knows where the real agent stores are", () => {
    const real = path.join(realHomes[0]!, ".claude", "projects");
    expect(() => existsSync(real)).toThrow("touched a real agent store");
    expect(takeViolations()).toHaveLength(1);
  });

  it("leaves programs and checkouts that agents keep beside their sessions alone", () => {
    for (const beside of [".claude/plugins/x/bin/habaki", ".codex/worktrees/1/habaki/package.json", ".cursor/worktrees/habaki"]) {
      existsSync(path.join(realHomes[0]!, beside));
    }
    expect(takeViolations()).toEqual([]);
  });

  it("refuses to start a child process that would fall back to the real home folder", async () => {
    const args = ["-e", ""];
    expect(() => spawnSync(process.execPath, args, { env: { PATH: process.env.PATH, USERPROFILE: os.homedir() } })).toThrow("without HOME");
    expect(() => spawnSync(process.execPath, args, { env: { HOME: realHomes[0] } })).toThrow("real home folder");
    await expect(promisify(execFile)(process.execPath, args, { env: {} })).rejects.toThrow("without HOME");
    const settings = { HOME: os.homedir(), CODEX_HOME: path.join(realHomes[0]!, ".codex") };
    expect(() => spawnSync(process.execPath, args, { env: settings })).toThrow("touched a real agent store");
    expect(takeViolations()).toHaveLength(4);
  });
});
