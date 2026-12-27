import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { workflowJob, workflowStep } from "./workflow-steps.js";

const release = ".github/workflows/release.yml";
const workflows = readdirSync(".github/workflows").map(name => `.github/workflows/${name}`);
// Every workflow a customer copies, including those in example projects. team/ is absent from the public copy.
const templates = ["examples", "team/examples"].filter(dir => existsSync(dir)).flatMap(dir =>
  readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter(name => /^github-actions.*\.yml$/.test(path.basename(name))).map(name => path.posix.join(dir, name.split(path.sep).join("/"))));
const root = mkdtempSync(path.join(os.tmpdir(), "habaki release-"));
const file = (name: string) => path.join(root, name);

afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(file("bin"), { recursive: true });
  mkdirSync(file("release"));
  writeFileSync(file("output"), "");
});

/** Runs one step the way GitHub does. `npm` is a stub that records its arguments and never reaches a registry. */
function run(job: string, name: string, values: Record<string, string>, npm = "exit 0") {
  writeFileSync(file("bin/npm"), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${file("npm.log")}"\n${npm}\n`, { mode: 0o755 });
  writeFileSync(file("npm.log"), "");
  const { script, env } = workflowStep(release, job, name);
  // Every variable the step declares must be given a value here, so a renamed one can't pass unnoticed.
  expect(Object.keys(values).sort()).toEqual(Object.keys(env).sort());
  const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", script], {
    cwd: root, encoding: "utf8",
    env: { PATH: `${file("bin")}${path.delimiter}${process.env.PATH}`, HOME: root, RUNNER_TEMP: root, GITHUB_OUTPUT: file("output"), RETRY_SECONDS: "0", ...values },
  });
  return { code: result.status, log: result.stdout + result.stderr, npm: readFileSync(file("npm.log"), "utf8").trim() };
}

describe("workflow permissions and pins", () => {
  it.each([...workflows, ...templates])("%s pins every action to a commit and limits its token", name => {
    const text = readFileSync(name, "utf8");
    for (const [line] of text.matchAll(/^.*\buses:.*$/gm)) {
      if (!line.includes("uses: ./")) expect(line).toMatch(/uses: [\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
    }
    expect(text).toMatch(/^permissions:(?: \{\}|\n {2}contents: read(?:\n {2}pull-requests: write)?)\n(?! )/m);
    expect(text).not.toContain("pull_request_target:");
    expect(text).not.toMatch(/npm@latest/);
  });

  it("uses one version of each action everywhere, including commented suggestions", () => {
    const pins = new Map<string, Set<string>>();
    for (const name of [...workflows, ...templates]) {
      for (const [, action, pin] of readFileSync(name, "utf8").matchAll(/uses: ([\w-]+\/[\w-]+)@(.*)$/gm)) {
        pins.set(action!, (pins.get(action!) ?? new Set()).add(pin!));
      }
    }
    expect(pins.size).toBeGreaterThan(4);
    expect([...pins].filter(([, versions]) => versions.size > 1)).toEqual([]);
  });

  it("lets Dependabot update every folder that holds a template", () => {
    const config = readFileSync(".github/dependabot.yml", "utf8");
    const listed = [...config.split("package-ecosystem: github-actions")[1]!.matchAll(/^ {6}- (\/\S*)$/gm)].map(match => match[1]!);
    for (const dir of new Set(templates.map(name => `/${path.posix.dirname(name)}`))) {
      expect(listed.some(entry => path.posix.matchesGlob(dir, entry)), `${dir} in .github/dependabot.yml`).toBe(true);
    }
  });

  it("gives publishing rights only to a job that installs nothing and runs no project code", () => {
    const text = readFileSync(release, "utf8");
    expect(text).toMatch(/^permissions: \{\}$/m);
    expect(text.match(/id-token: write/g)).toHaveLength(1);
    const publish = workflowJob(release, "publish");
    expect(publish).toContain("    permissions:\n      id-token: write\n    steps:");
    expect(publish).toContain("needs: [build, verify]");
    expect(publish).toContain("github.ref == 'refs/heads/main'");
    expect(publish).not.toMatch(/actions\/checkout|npm (?:ci|install|test|run|exec|pack)|npx|secrets\./);
    const [major, minor] = publish.match(/node-version: (\d+\.\d+\.\d+)$/m)![1]!.split(".").map(Number);
    expect(major! > 24 || (major === 24 && minor! >= 5)).toBe(true);
    for (const job of ["build", "verify", "confirm"]) expect(workflowJob(release, job)).not.toContain("id-token");
  });
});

describe("release inputs", () => {
  const validate = (tag: string, distTag = "", confirm = "", access = "restricted", ref = "refs/heads/main") =>
    run("build", "Validate inputs", { RELEASE_TAG: tag, DIST_TAG_INPUT: distTag, CONFIRM_PUBLISH: confirm, PUBLISH_ACCESS: access, RUN_REF: ref });

  it.each([
    ["v0.8.0-beta.4", "", "beta"], ["v1.0.0-rc.1", "", "rc"], ["v1.0.0", "", "latest"], ["v1.0.0-1", "", "next"], ["v1.0.0-rc.1", "next", "next"],
  ])("%s with dist_tag '%s' goes out as %s", (tag, input, expected) => {
    const { code, log } = validate(tag, input);
    expect(code, log).toBe(0);
    expect(readFileSync(file("output"), "utf8")).toBe(`dist_tag=${expected}\n`);
  });

  it("rejects bad tags, near-miss confirmations, and a prerelease on latest", () => {
    expect(validate("0.8.0").code).toBe(1);
    expect(validate("v1.0.0; echo hi").code).toBe(1);
    expect(validate("v1.0.0", "$(id)").code).toBe(1);
    expect(validate("v1.0.0", "", "publish").log).toContain("exactly PUBLISH");
    expect(validate("v1.0.0", "", "", "private").code).toBe(1);
    expect(validate("v1.0.0-rc.1", "latest").log).toContain("Refusing");
  });

  it("says so when a publish is started from another branch, instead of skipping it and ending green", () => {
    expect(validate("v1.0.0", "", "PUBLISH", "public").code).toBe(0);
    expect(validate("v1.0.0", "", "PUBLISH").log).toContain("Set access to public");
    expect(validate("v1.0.0", "", "PUBLISH", "public", "refs/heads/fix").log).toContain("Start the run from main");
    expect(validate("v1.0.0", "", "", "public", "refs/heads/fix").code).toBe(0);
  });

  it("only publishes a tag that is on main", () => {
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: root, stdio: "pipe" });
    writeFileSync(file("package.json"), JSON.stringify({ version: "1.0.0" }));
    git("init", "-q", "-b", "main");
    git("add", "package.json");
    git("commit", "-qm", "on main");
    git("tag", "v1.0.0");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    const check = (tag: string, confirm: string) =>
      run("build", "Verify the tag matches package.json, and is on main when publishing", { RELEASE_TAG: tag, CONFIRM_PUBLISH: confirm });
    expect(check("v1.0.0", "PUBLISH").code).toBe(0);
    writeFileSync(file("package.json"), JSON.stringify({ version: "1.0.1" }));
    git("commit", "-qam", "not on main");
    expect(check("v1.0.0", "").log).toContain("does not match tag");
    git("tag", "v1.0.1");
    expect(check("v1.0.1", "").code).toBe(0);
    expect(check("v1.0.1", "PUBLISH").log).toContain("not on main");
    git("tag", "v9.9.9");
    expect(check("v9.9.9", "").log).toContain("does not match package.json");
  });
});

describe("publish and confirm", () => {
  const publish = (access: string, isPrivate: string, provenance = "true") => run("publish", "Publish the tested tarball to npm via OIDC Trusted Publishing", {
    TARBALL: "d.tgz", DIST_TAG: "beta", PUBLISH_ACCESS: access, ENABLE_PROVENANCE: provenance, REPO_PRIVATE: isPrivate,
  }).npm;

  it("publishes the given file and asks for provenance only when it can work", () => {
    const base = "publish ./release/d.tgz --ignore-scripts";
    expect(publish("restricted", "true")).toBe(`${base} --access restricted --tag beta --provenance=false`);
    expect(publish("public", "true")).toBe(`${base} --access public --tag beta --provenance=false`);
    expect(publish("public", "false")).toBe(`${base} --access public --tag beta --provenance`);
    expect(publish("public", "false", "false")).toBe(`${base} --access public --tag beta --provenance=false`);
  });

  function packed(version: string) {
    mkdirSync(file("package"), { recursive: true });
    writeFileSync(file("package/package.json"), JSON.stringify({ name: "habaki", version }));
    execFileSync("tar", ["-czf", "release/d.tgz", "package"], { cwd: root });
    return createHash("sha256").update(readFileSync(file("release/d.tgz"))).digest("hex");
  }

  it("refuses a file that isn't the tested one, or isn't this version", () => {
    const verify = (sha: string, tag: string) =>
      run("publish", "Verify the package is the one that was tested", { TARBALL: "d.tgz", RELEASE_TAG: tag, EXPECTED_SHA256: sha });
    const sha = packed("1.2.3");
    expect(verify(sha, "v1.2.3").code).toBe(0);
    expect(verify("0".repeat(64), "v1.2.3").code).not.toBe(0);
    expect(verify(sha, "v1.2.4").log).toContain("not habaki@1.2.4");
  });

  it("compares the published bytes, waits for the registry, and says when it can't check", () => {
    const sha = packed("1.2.3");
    const confirm = (access: string, token: string, expected: string, npm: string) => run("confirm", "Verify the published archive matches the tested bytes", {
      NPM_READ_TOKEN: token, PUBLISH_ACCESS: access, RELEASE_TAG: "v1.2.3", EXPECTED_SHA256: expected,
    }, npm);
    const deliver = `while [ "$1" != --pack-destination ]; do shift; done; cp "${file("release/d.tgz")}" "$2/d.tgz"; echo d.tgz`;
    expect(confirm("public", "", sha, deliver).code).toBe(0);
    expect(confirm("public", "", "0".repeat(64), deliver).code).not.toBe(0);
    const slow = confirm("public", "", sha, `[ "$(wc -l < "${file("npm.log")}")" -gt 2 ] || exit 1\n${deliver}`);
    expect(slow.code).toBe(0);
    expect(slow.npm.split("\n")).toHaveLength(3);
    expect(confirm("public", "", sha, "exit 1").log).toContain("did not return the package");
    const skipped = confirm("restricted", "", sha, deliver);
    expect(skipped).toMatchObject({ code: 0, npm: "" });
    expect(skipped.log).toContain("Skipping");
    expect(confirm("restricted", "token", sha, deliver).npm).toContain("--userconfig");
  });
});
