import { execFile, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { HABAKI_MCP_VERSION } from "../src/mcp/server.js";
import { createMcpStdioClient } from "../src/runtime/mcp-client.js";
import { HABAKI_VERSION } from "../src/version.js";

const packageName = "habaki";
const execFileAsync = promisify(execFile);
const tmpDirs: string[] = [];

afterEach(async () => {
  while (tmpDirs.length > 0) {
    await rm(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

async function walkFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push(...(await walkFiles(full)));
    } else if (ent.isFile()) {
      out.push(full);
    }
  }
  return out;
}

describe("Distribution, Packaging & CLI Entrypoint Hygiene", () => {
  it("keeps package.json, src/version.ts, MCP server, and built CLI --version in strict sync", async () => {
    const pkg = JSON.parse(await readFile("package.json", "utf8")) as {
      name: string;
      version: string;
      files: string[];
      bin: Record<string, string>;
      exports: Record<string, unknown>;
      publishConfig?: { access?: string };
      dependencies: Record<string, string>;
    };

    expect(pkg.name).toBe(packageName);
    expect(pkg.version).toBe(HABAKI_VERSION);
    const lock = JSON.parse(await readFile("package-lock.json", "utf8"));
    expect(lock.name).toBe(pkg.name);
    expect(lock.packages[""].name).toBe(pkg.name);
    expect(lock.version).toBe(pkg.version);
    expect(lock.packages[""].version).toBe(pkg.version);
    expect(HABAKI_MCP_VERSION).toBe(HABAKI_VERSION);
    expect(pkg.files).toEqual([
      "dist",
      "python/habaki_drill.py",
      "examples/demo-traces.json",
      "examples/demo-mcp-catalog.json",
      "examples/evaluation/ticket-routing.mjs",
      "examples/github-actions.yml",
      "examples/github-actions-pilot.yml",
      "examples/github-actions-pr-comment.yml",
      "docs/assets/mcp-grade-badge.svg",
      "docs/assets/showcase-card.svg",
      "docs/protect-demo.mjs",
      "docs/quickstart.md",
      "docs/upgrading.md",
      "docs/support-matrix.md",
      "docs/tutorials",
      "docs/traces",
      "docs/ci",
      "docs/reference",
      "docs/troubleshooting.md",
      "docs/faq.md",
      "docs/limits.md",
      "docs/protect-design.md",
      "docs/trace-export-cookbook.md",
      "docs/cost-per-completion.md",
      "docs/evaluation-pilot.md",
      "docs/evaluation-suite.md",
      "docs/redaction.md",
      "README.md",
      "CHANGELOG.md",
      "LICENSE",
    ]);
    expect(pkg.bin["habaki"]).toBe("./dist/cli.js");
    expect(pkg.exports).toEqual({
      ".": {
        import: { types: "./dist/index.d.ts", default: "./dist/index.js" },
        default: { types: "./dist/cjs/index.d.ts", default: "./dist/cjs/index.js" },
      },
      "./package.json": "./package.json",
    });
    // A plain `npm publish` fails, because a package without a scope can't be restricted. Publishing needs --access public.
    expect(pkg.publishConfig?.access).toBe("restricted");
    // Single minimal runtime dependency guarantee
    expect(Object.keys(pkg.dependencies)).toEqual(["zod"]);

    const cliPath = path.resolve("dist/cli.js");
    const cliText = await readFile(cliPath, "utf8");
    expect(cliText.startsWith("#!/usr/bin/env node\n")).toBe(true);
    const cliStat = await stat(cliPath);
    expect((cliStat.mode & 0o111) !== 0).toBe(true);

    const { stdout } = await execFileAsync(process.execPath, [cliPath, "--version"]);
    expect(stdout.trim()).toBe(HABAKI_VERSION);

    // Symlink invocation (mirrors npx / npm link / global bin installs)
    const tmp = await mkdtemp(path.join(os.tmpdir(), "habaki-bin-link-"));
    tmpDirs.push(tmp);
    const linkPath = path.join(tmp, "habaki-custom-bin");
    await symlink(cliPath, linkPath);
    const { stdout: linkOut } = await execFileAsync(process.execPath, [linkPath, "--version"]);
    expect(linkOut.trim()).toBe(HABAKI_VERSION);
  });

  it("pins the package version and tarball in CI and the install examples", async () => {
    const workflow = await readFile(".github/workflows/habaki-check.yml", "utf8");
    const releaseWorkflow = await readFile(".github/workflows/release.yml", "utf8");
    const example = await readFile("examples/github-actions-ci.yml", "utf8");
    const readme = await readFile("README.md", "utf8");
    const { stdout: help } = await execFileAsync(process.execPath, ["dist/cli.js", "mcp", "--help"]);
    expect(workflow.match(/habaki-version:.*?default: "([^"]+)"/s)?.[1]).toBe(HABAKI_VERSION);
    expect(workflow.match(/upload-html-report:.*?default: (true|false)/s)?.[1]).toBe("false");
    expect(workflow).toContain(packageName + "@${HABAKI_VERSION}");
    // Manual-only release workflow: no automatic tag-push publishing, cross-platform verify, guarded provenance
    expect(releaseWorkflow).toContain("workflow_dispatch:");
    expect(releaseWorkflow).not.toMatch(/^\s*push:\s*$/m);
    expect(releaseWorkflow).toContain("ubuntu-latest");
    expect(releaseWorkflow).toContain("macos-latest");
    expect(releaseWorkflow).toContain("environment: npm-release");
    expect(releaseWorkflow).toContain("confirm_publish == 'PUBLISH'");
    expect(releaseWorkflow).toContain("github.event.repository.private");
    expect(releaseWorkflow).toMatch(/access:[\s\S]*?default:\s*"restricted"/);
    expect(releaseWorkflow).not.toContain("--access public");
    expect(releaseWorkflow).toContain('--access "$PUBLISH_ACCESS"');
    expect(releaseWorkflow).toContain("id-token: write");
    expect(releaseWorkflow).not.toContain("NODE_AUTH_TOKEN:");
    expect(releaseWorkflow).toMatch(/Verify the published archive matches the tested bytes[\s\S]*?NPM_READ_TOKEN:/);
    expect(example).toContain(`habaki-version: "${HABAKI_VERSION}"`);
    expect(example).toContain(`habaki-${HABAKI_VERSION}.tgz`);
    // The README installs this package, from its file or by name and version, and names no other version.
    expect(readme).toMatch(/npm install .*(?:habaki-\*\.tgz|habaki@)/);
    for (const [, version] of readme.matchAll(/\bhabaki[-@]v?(\d[\w.-]*?)(?=\.tgz|[`\s"']|$)/gm)) expect(version).toBe(HABAKI_VERSION);
    for (const text of [readme, help, workflow, example]) {
      expect(text).not.toMatch(/\b(?:npx|npm (?:install|i|exec))\s+(?:-\S+\s+)*["']?habaki\b(?!@\d)/);
      expect(text).not.toMatch(/"args"\s*:\s*\[\s*(?:"-y",\s*)?"habaki"/);
    }
  });

  it("writes fixtures when docs/protect-demo.mjs and ticket-routing.mjs are invoked through symlinks", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "habaki-demo-symlink-"));
    tmpDirs.push(tmp);

    // 1. Symlinked parent directory (mirrors macOS /var -> /private/var)
    const dirLink = path.join(tmp, "docs-symlink");
    await symlink(path.resolve("docs"), dirLink);
    const cwdDir = path.join(tmp, "run-via-dir-link");
    await mkdir(cwdDir);
    const dirRun = await execFileAsync(process.execPath, [path.join(dirLink, "protect-demo.mjs")], { cwd: cwdDir });
    const dirOut = dirRun.stdout.trim();
    expect(dirOut).toMatch(/^\.habaki[/\\]protect-/);
    for (const [name, expectedLen] of [
      ["train.json", 3], ["holdout.json", 1], ["clean.json", 4], ["wrong.json", 4], ["stopped.json", 4],
    ] as const) {
      const parsed = JSON.parse(await readFile(path.join(cwdDir, dirOut, name), "utf8"));
      expect(parsed).toHaveLength(expectedLen);
    }

    // 2. Direct file symlink
    const fileLink = path.join(tmp, "protect-demo-link.mjs");
    await symlink(path.resolve("docs/protect-demo.mjs"), fileLink);
    const cwdFile = path.join(tmp, "run-via-file-link");
    await mkdir(cwdFile);
    const fileRun = await execFileAsync(process.execPath, [fileLink], { cwd: cwdFile });
    const fileOut = fileRun.stdout.trim();
    expect(fileOut).toMatch(/^\.habaki[/\\]protect-/);
    expect(JSON.parse(await readFile(path.join(cwdFile, fileOut, "train.json"), "utf8"))).toHaveLength(3);

    // 3. Importing through a symlink must not write .habaki/ fixtures
    const cwdImport = path.join(tmp, "import-only");
    await mkdir(cwdImport);
    const importRun = await execFileAsync(process.execPath, [
      "--input-type=module", "--eval",
      `import { triageCases } from ${JSON.stringify(fileLink)}; console.log(triageCases().clean.length);`,
    ], { cwd: cwdImport });
    expect(importRun.stdout.trim()).toBe("4");
    await expect(stat(path.join(cwdImport, ".habaki"))).rejects.toMatchObject({ code: "ENOENT" });

    // 4. Symlinked invocation of examples/evaluation/ticket-routing.mjs
    const ticketLink = path.join(tmp, "ticket-routing-link.mjs");
    await symlink(path.resolve("examples/evaluation/ticket-routing.mjs"), ticketLink);
    const ticketRun = await execFileAsync(process.execPath, [ticketLink], { cwd: tmp });
    const ticketDir = ticketRun.stdout.trim();
    expect(ticketDir.length).toBeGreaterThan(0);
    tmpDirs.push(ticketDir);
    expect((await stat(path.join(ticketDir, "train.json"))).isFile()).toBe(true);
    expect((await stat(path.join(ticketDir, "otlp.jsonl"))).isFile()).toBe(true);
  });

  it("installs the tarball offline with an empty npm cache and runs the CLI, demo and MCP tools/list", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "habaki-pack-"));
    tmpDirs.push(tmp);
    const cwd = path.join(tmp, "consumer");
    await mkdir(cwd);
    const env = {
      HOME: tmp,
      PATH: process.env.PATH,
      npm_config_update_notifier: "false",
    };
    // Release CI supplies the exact file it will publish. Normal test runs pack the current build.
    let tarball = process.env.HABAKI_TARBALL;
    if (!tarball) {
      const { stdout } = await execFileAsync("npm", [
        "pack", "--offline", "--silent", "--pack-destination", tmp,
      ], { env });
      tarball = path.join(tmp, stdout.trim());
    }
    expect((await stat(tarball)).isFile()).toBe(true);
    await execFileAsync("npm", [
      "install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund",
      "--cache", path.join(tmp, "empty-cache"), "--prefix", cwd, path.resolve(tarball),
    ], { cwd, env });

    const installed = JSON.parse(await readFile(path.join(cwd, "node_modules", packageName, "package.json"), "utf8"));
    expect(installed).toMatchObject({ name: packageName, version: HABAKI_VERSION });
    const bin = path.join(cwd, "node_modules/.bin/habaki");
    const { stdout } = await execFileAsync(bin, ["--version"], { cwd, env });
    expect(stdout.trim()).toBe(HABAKI_VERSION);

    await execFileAsync(bin, ["demo", "--out", "demo.json", "--html", "demo.html"], { cwd, env });
    const report = JSON.parse(await readFile(path.join(cwd, "demo.json"), "utf8"));
    expect(report.summary.tracesClosed).toBeGreaterThan(0);
    expect(await readFile(path.join(cwd, "demo.html"), "utf8")).toContain("habaki-report-data");

    const root = path.join(cwd, "node_modules", packageName);
    for (const file of ["examples/github-actions.yml", "examples/github-actions-pilot.yml", "examples/github-actions-pr-comment.yml",
      "examples/evaluation/ticket-routing.mjs",
      "docs/assets/mcp-grade-badge.svg", "docs/assets/showcase-card.svg",
      "docs/trace-export-cookbook.md", "docs/evaluation-suite.md", "docs/evaluation-pilot.md"]) {
      expect((await stat(path.join(root, file))).isFile()).toBe(true);
    }
    for (const internal of ["docs/pilot-playbook.md", "launch"]) {
      await expect(stat(path.join(root, internal))).rejects.toMatchObject({ code: "ENOENT" });
    }
    // Links between the guides have to work inside the package too.
    const guides = (await readdir(path.join(root, "docs"), { recursive: true })).filter((name) => name.endsWith(".md"));
    expect(guides).toContain("quickstart.md");
    for (const guide of guides) {
      const text = (await readFile(path.join(root, "docs", guide), "utf8")).replace(/```[\s\S]*?```/g, "");
      for (const [, href] of text.matchAll(/\]\((\.[^)#\s]+)/g)) {
        const target = path.resolve(root, "docs", path.dirname(guide), href!);
        await expect(stat(target), `docs/${guide} links to ${href}, which isn't in the package`).resolves.toBeTruthy();
      }
    }
    const demo = await execFileAsync(bin, ["protect", "--demo", "--html", "skipped-post.html"], { cwd, env });
    expect(demo.stdout).toMatch(/3\/4 completed[\s\S]*outcome_missing[\s\S]*4\/4 completed/);
    const html = await readFile(path.join(cwd, "skipped-post.html"), "utf8");
    expect(html).toContain('id="required-outcomes"');
    expect(html).toContain("Check for an early return");
    expect(html).not.toMatch(/ENG-4|C01TRIAGE99|11111111-1111/);

    const client = createMcpStdioClient({
      serverName: "habaki", command: bin, args: ["mcp"], cwd, env, timeoutMs: 5_000,
    });
    try {
      const tools = await client.listTools();
      expect(tools.map(tool => tool.name)).toEqual(expect.arrayContaining([
        "habaki_scan", "habaki_inspect", "habaki_blueprint", "habaki_check", "habaki_diff",
      ]));
    } finally {
      await client.close();
    }

    await exerciseInstalledReview(cwd, bin, env);
  }, 60_000);

  it("prices a scan offline in a clean directory without any dashboard files", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "habaki-builtin-"));
    tmpDirs.push(cwd);
    await writeFile(path.join(cwd, "sample.json"), JSON.stringify([{
      traceId: "sample", observations: [{
        id: "gen", traceId: "sample", type: "GENERATION", model: "gemini-4-neon-xhigh",
        startTime: "2026-12-01T10:00:00Z", endTime: "2026-12-01T10:00:01Z",
        usage: { input: 1_000_000, output: 100_000 },
      }],
    }]));
    await execFileAsync(process.execPath, [path.resolve("dist/cli.js"), "scan", "--offline",
      "--no-config", "--file", "sample.json", "--out", "report.json"], { cwd });
    const report = JSON.parse(await readFile(path.join(cwd, "report.json"), "utf8"));
    expect(report.summary.cost.estimatedTotalUsd).toBe(4);
    expect(report.summary.cost.byModel[0].rateSource).toBe("builtin_list_rate");
  });

  it("packs only the CLI, its docs and examples, never repo-only folders such as launch/ or site/", async () => {
    const { stdout } = await execFileAsync("npm", ["pack", "--dry-run", "--json", "--offline"], {
      maxBuffer: 16 * 1024 * 1024,
    });
    const [{ files }] = JSON.parse(stdout) as [{ files: Array<{ path: string }> }];
    const topLevel = [...new Set(files.map((f) => f.path.split("/")[0]))].sort();
    expect(topLevel).toEqual(["CHANGELOG.md", "LICENSE", "README.md", "dist", "docs", "examples", "node_modules", "package.json", "python"]);
  });

  it("ensures dist/ mirrors src/ with zero stale compiled files, source maps, or test artifacts", async () => {
    const srcFiles = (await walkFiles("src"))
      .filter((f) => f.endsWith(".ts"))
      .map((f) => path.relative("src", f).replace(/\.ts$/, ".js"))
      .sort();
    const distFiles = await walkFiles("dist");
    const builtJsFiles = distFiles
      .filter((f) => f.endsWith(".js"))
      .map((f) => path.relative("dist", f))
      .sort();
    const distJsFiles = builtJsFiles.filter((f) => !f.startsWith(`cjs${path.sep}`));
    // The CommonJS build holds only the public entry and what it imports.
    const cjsJsFiles = builtJsFiles
      .filter((f) => f.startsWith(`cjs${path.sep}`))
      .map((f) => path.relative("cjs", f));
    const distMapFiles = distFiles
      .filter((f) => f.endsWith(".map"))
      .map((f) => path.relative("dist", f));

    expect(distJsFiles).toEqual(srcFiles);
    expect(cjsJsFiles).toContain("index.js");
    expect(cjsJsFiles).not.toContain("cli.js");
    expect(cjsJsFiles.filter((f) => !srcFiles.includes(f))).toEqual([]);
    expect(distMapFiles).toEqual([]);
  });
});

// Exercise the exact files in the archive, without access to the source checkout,
// user config, personal sessions or live connectors.
async function exerciseInstalledReview(cwd: string, bin: string, env: NodeJS.ProcessEnv) {
  const generator = path.join(cwd, "node_modules", packageName, "docs/protect-demo.mjs");
  const { stdout } = await execFileAsync(process.execPath, [generator], { cwd, env });
  const dir = path.resolve(cwd, stdout.trim());
  const review = path.join(dir, "approved review");
  const protect = ["protect", "--check-lookup", "--file", path.join(dir, "train.json"),
    "--holdout", path.join(dir, "holdout.json"), "--out", review];
  const preview = await execFileAsync(bin, protect, { cwd, env });
  expect(preview.stdout).toContain("Preview only");
  await expect(stat(review)).rejects.toMatchObject({ code: "ENOENT" });
  await execFileAsync(bin, [...protect, "--approve"], { cwd, env });

  const { stdout: verified } = await execFileAsync(bin, ["check", "--offline", "--no-config",
    "--strict-warnings", "--format", "markdown", "--contract", path.join(review, "contract.json"),
    "--file", path.join(dir, "clean.json"), "--before", path.join(dir, "stopped.json")], { cwd, env });
  expect(verified).toContain("Verified completions 3 → 4");
  expect(verified).toContain("now passes");

  const costly = JSON.parse(await readFile(path.join(dir, "clean.json"), "utf8"));
  for (const t of costly) {
    for (const o of t.observations) {
      for (const key of Object.keys(o.usage ?? {})) o.usage[key] *= 2;
    }
  }
  await writeFile(path.join(dir, "costly.json"), JSON.stringify(costly));
  await writeFile(path.join(dir, "empty.json"), "");
  await writeFile(path.join(dir, "missing.json"), JSON.stringify(costly.slice(1)));
  await writeFile(path.join(cwd, "run-evals"), `#!/usr/bin/env bash
set -eu
test "$1" = --mock
test "$2" = --out
echo "private-eval-log"
echo "private-diagnostics" >&2
cp "$FIXTURE" "$3"
`, { mode: 0o700 });
  for (const [name, code, evidence] of [
    ["clean", 0, "check 0, diff 0"], ["stopped", 1, "outcome_missing"],
    ["wrong", 1, "write_precondition_uncorrelated"], ["costly", 1, "cost_increase:+100%"],
    ["missing", 1, "evaluation_cases_missing"], ["empty", 1, "Evaluation or report unavailable"],
  ] as const) {
    const result = spawnSync("bash", [path.join(review, "ci.sh")], {
      cwd, encoding: "utf8", env: {
        ...env, PATH: path.dirname(bin) + path.delimiter + env.PATH, HABAKI_REVIEW_DIR: review,
        FIXTURE: path.join(dir, name + ".json"),
      },
    });
    expect(result.status, result.stderr + result.stdout).toBe(code);
    expect(result.stdout).toContain(evidence);
    if (name === "stopped") expect(result.stdout).toContain("check 1, diff 1");
    expect(result.stdout + result.stderr).not.toMatch(/private-|ENG-4|C01TRIAGE99|11111111-1111/);
  }
}
