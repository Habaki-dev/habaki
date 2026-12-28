import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as sourceApi from "../src/index.js";

const execFileAsync = promisify(execFile);
const packageName = "habaki";
const rootModules = path.resolve("node_modules");

/** Every name here is a promise to users. Removing one is a breaking change. */
const PUBLIC_VALUES = [
  "HabakiContractError",
  "HabakiDrillError",
  "ReviewError",
  "assertContract",
  "createMcpHttpClient",
  "createMcpStdioClient",
  "createMultiServerMcpRuntime",
  "createTraceRecorder",
  "drill",
  "emptyConfig",
  "loadHabakiConfig",
  "pretend",
  "reviewWorkflow",
].sort(); // sorted here, because the product's name may change and move its entry
const PUBLIC_TYPES = [
  "AssertContractOptions",
  "AssertContractResult",
  "BehavioralContractFile",
  "CheckCaseDetail",
  "CheckReport",
  "DrillArgs",
  "DrillCaseResult",
  "DrillFault",
  "DrillOptions",
  "DrillResult",
  "DrillStatus",
  "DrillTools",
  "PretendTool",
  "HabakiConfig",
  "FinishCaseOptions",
  "McpClientConnection",
  "McpHttpClientOptions",
  "McpListedTool",
  "McpStdioClientOptions",
  "MultiServerMcpRuntime",
  "MultiServerMcpRuntimeOptions",
  "NormalizedTrace",
  "RawObservation",
  "RawTraceBundle",
  "ReviewChoices",
  "ReviewCode",
  "ReviewTraceInput",
  "ToolCallOptions",
  "ToolRuntime",
  "TraceCaseHandle",
  "TraceCaseOptions",
  "TraceCaseUsage",
  "TraceInput",
  "TraceRecorder",
  "TraceRecorderOptions",
];

/** Every name imported from the package by text such as docs, examples and the code habaki generates. */
function importedNames(text: string): string[] {
  const from = `["'\`]habaki["'\`]`;
  const lists = [
    ...text.matchAll(new RegExp(`(?:import|export)\\s+(?:type\\s+)?\\{([^}]*)\\}\\s*from\\s*${from}`, "g")),
    ...text.matchAll(new RegExp(`\\{([^}]*)\\}\\s*=\\s*(?:await\\s+import|require)\\(\\s*${from}`, "g")),
    // Prose in generated code: import \`name\` from "habaki"
    ...text.matchAll(new RegExp(`import\\s+\\\\?\`(\\w+)\\\\?\`\\s+from\\s*${from}`, "g")),
  ];
  return lists.flatMap(match => match[1]!.replace(/\/\/.*$/gm, "").split(","))
    .map(name => name.trim().replace(/^type\s+/, "").split(/\s+as\s+|\s*:\s*/)[0]!)
    .filter(Boolean);
}

/** Learns a contract, passes a good run, and rejects a skipped write. Shared by every consumer below. */
const SCENARIO = `
function record(ids, { skipWrite = false } = {}) {
  const rec = createTraceRecorder({ defaultTags: ["route-required"] });
  for (const id of ids) {
    const run = rec.case(id, { input: { ref: "WEB-" + id } })
      .tool("tickets_lookup", { ref: "WEB-" + id }, { ticket: { id: "TK-" + id } });
    if (!skipWrite) run.tool("tickets_route", { ticket_id: "TK-" + id }, { receipt: { acknowledged: true } });
    run.finish();
  }
  return rec;
}
async function scenario() {
  const contract = reviewWorkflow(record(["t1", "t2", "t3"]), record(["t4"]), emptyConfig(),
    { selectorTags: ["route-required"] }, () => {});
  const good = await assertContract(record(["t5"]), contract);
  const error = await assertContract(record(["t6"], { skipWrite: true }), contract).catch(e => e);
  return { passed: good.passed, caught: error instanceof HabakiContractError, outcomes: error.report?.outcomes?.reasons };
}
`;
const NAMES = "assertContract, createTraceRecorder, HabakiContractError, emptyConfig, reviewWorkflow";
const EXPECTED = { passed: true, caught: true, outcomes: { outcome_missing: 1 } };

let tmp: string;
let cwd: string;
let env: NodeJS.ProcessEnv;

beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "habaki-sdk-"));
  cwd = path.join(tmp, "consumer");
  await mkdir(cwd);
  env = { HOME: tmp, PATH: process.env.PATH, npm_config_update_notifier: "false", NO_COLOR: "1" };
  let tarball = process.env.HABAKI_TARBALL;
  if (!tarball) {
    const { stdout } = await execFileAsync("npm", ["pack", "--offline", "--silent", "--pack-destination", tmp], { env });
    tarball = path.join(tmp, stdout.trim());
  }
  await writeFile(path.join(cwd, "package.json"), JSON.stringify({ name: "consumer", private: true }));
  await execFileAsync("npm", [
    "install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund",
    "--cache", path.join(tmp, "empty-cache"), path.resolve(tarball),
  ], { cwd, env });
}, 30_000);

afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const node = (args: string[]) =>
  execFileAsync(process.execPath, args, { cwd, env }).catch((err: { stdout?: string; stderr?: string; message: string }) => {
    throw new Error(`${err.message}\n${err.stdout ?? ""}${err.stderr ?? ""}`);
  });

describe("public API", () => {
  it("exports exactly the supported names", () => {
    expect(Object.keys(sourceApi).sort()).toEqual(PUBLIC_VALUES);

    const { config } = ts.readConfigFile("tsconfig.json", ts.sys.readFile);
    const { options } = ts.parseJsonConfigFileContent(config, ts.sys, process.cwd());
    const program = ts.createProgram(["src/index.ts"], { ...options, noEmit: true });
    const checker = program.getTypeChecker();
    const entry = checker.getSymbolAtLocation(program.getSourceFile("src/index.ts")!)!;
    const names = checker.getExportsOfModule(entry).map(symbol => symbol.name).sort();
    expect(names).toEqual([...PUBLIC_VALUES, ...PUBLIC_TYPES].sort());
  }, 20_000);

  it("exports every name that the docs, examples and generated code import", async () => {
    const files = ["README.md", "SPEC.md"];
    for (const dir of ["docs", "examples", "src"]) {
      for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
        const file = path.join(entry.parentPath, entry.name);
        if (entry.isFile() && !file.includes("node_modules") && /\.(md|html|[cm]?[jt]sx?)$/.test(file)) files.push(file);
      }
    }
    const used = new Map<string, string>();
    for (const file of files) {
      for (const name of importedNames(await readFile(file, "utf8"))) used.set(name, file);
    }
    // These prove the search works: a one-line import, a multi-line import and a generated comment.
    expect([...used.keys()]).toEqual(expect.arrayContaining(["assertContract", "createMultiServerMcpRuntime"]));
    expect(importedNames('import {\n  emptyConfig,\n  reviewWorkflow,\n} from "habaki";')).toEqual(["emptyConfig", "reviewWorkflow"]);
    const supported = new Set([...PUBLIC_VALUES, ...PUBLIC_TYPES]);
    expect([...used].filter(([name]) => !supported.has(name))).toEqual([]);
  });

  it("names its errors, so callers can tell them apart when both builds are loaded", () => {
    const error = (() => {
      try {
        sourceApi.reviewWorkflow([], undefined, undefined, undefined, () => {});
      } catch (err) {
        return err as Error;
      }
      throw new Error("Expected reviewWorkflow to reject an empty input.");
    })();
    expect(error).toBeInstanceOf(sourceApi.ReviewError);
    expect(error.name).toBe("ReviewError");
    expect(String(error)).toMatch(/^ReviewError: /);
  });
});

describe.concurrent("installed package", () => {
  it("loads with import", async () => {
    await writeFile(path.join(cwd, "esm.mjs"), `
import * as sdk from "${packageName}";
const { ${NAMES} } = sdk;
${SCENARIO}
console.log(JSON.stringify({ names: Object.keys(sdk).sort(), result: await scenario() }));`);
    const { stdout } = await node(["esm.mjs"]);
    expect(JSON.parse(stdout)).toEqual({ names: PUBLIC_VALUES, result: EXPECTED });
  });

  it("loads with require(), as real CommonJS", async () => {
    // Newer Node versions can require() an ES module. Jest and older tools can't, so rule that out here.
    await writeFile(path.join(cwd, "cjs.cjs"), `
const sdk = require("${packageName}");
const { ${NAMES} } = sdk;
${SCENARIO}
scenario().then(result => console.log(JSON.stringify({
  names: Object.keys(sdk).sort(), result,
  isEsm: require("node:util").types.isModuleNamespaceObject(sdk),
  manifest: require("${packageName}/package.json").name,
})));`);
    const { stdout } = await node(["cjs.cjs"]);
    expect(JSON.parse(stdout)).toEqual({ names: PUBLIC_VALUES, result: EXPECTED, isEsm: false, manifest: packageName });
  });

  it("keeps everything else in the package private", async () => {
    await writeFile(path.join(cwd, "deep.mjs"), `
await import("${packageName}/dist/analyze/redact.js").then(() => console.log("loaded"), e => console.log(e.code));`);
    expect((await node(["deep.mjs"])).stdout.trim()).toBe("ERR_PACKAGE_PATH_NOT_EXPORTED");
  });

  it("runs in a Jest project with no ES module flags", async () => {
    const dir = path.join(cwd, "jest");
    await mkdir(dir);
    // Compiles TypeScript tests to CommonJS, as ts-jest and babel-jest do by default.
    await writeFile(path.join(dir, "transform.cjs"), `
const ts = require(${JSON.stringify(path.join(rootModules, "typescript"))});
module.exports = { process: source => ({ code: ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText }) };`);
    await writeFile(path.join(dir, "jest.config.cjs"),
      `module.exports = { transform: { "\\\\.ts$": "<rootDir>/transform.cjs" }, testMatch: ["**/*.test.ts"] };`);
    await writeFile(path.join(dir, "contract.test.ts"), `
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ${NAMES} } from "${packageName}";
${SCENARIO}
test("catches a skipped write", async () => {
  expect(await scenario()).toEqual(${JSON.stringify(EXPECTED)});
});
test("reads the contract and the traces from files", async () => {
  const contractFile = join(__dirname, "contract.json");
  writeFileSync(contractFile, JSON.stringify(reviewWorkflow(
    record(["t1", "t2", "t3"]), record(["t4"]), emptyConfig(), { selectorTags: ["route-required"] }, () => {})));
  expect((await assertContract(record(["t5"]).toTraces(), contractFile)).passed).toBe(true);
  const traces = await record(["t6"], { skipWrite: true }).writeFile(join(__dirname, "traces.json"));
  await expect(assertContract(traces, contractFile)).rejects.toThrow(HabakiContractError);
});`);
    const { stderr } = await node([
      path.join(rootModules, "jest/bin/jest.js"), "--config", path.join(dir, "jest.config.cjs"),
      "--cacheDirectory", path.join(tmp, "jest-cache"), "--watchman=false", "--runInBand",
    ]);
    expect(stderr).toMatch(/Tests:\s+2 passed, 2 total/);
  }, 30_000);

  it("runs in a Vitest project", async () => {
    const dir = path.join(cwd, "vitest");
    await mkdir(path.join(dir, "node_modules"), { recursive: true });
    await symlink(path.join(rootModules, "vitest"), path.join(dir, "node_modules/vitest"));
    await writeFile(path.join(dir, "contract.test.ts"), `
import { expect, test } from "vitest";
import { ${NAMES} } from "${packageName}";
${SCENARIO}
test("catches a skipped write", async () => {
  expect(await scenario()).toEqual(${JSON.stringify(EXPECTED)});
});`);
    const { stdout } = await node([path.join(rootModules, "vitest/vitest.mjs"), "run", "--root", dir]);
    expect(stdout).toMatch(/Tests\s+1 passed \(1\)/);
  }, 30_000);

  it.each([
    ["NodeNext, ES module file", "mts", { module: "nodenext" }],
    ["NodeNext, CommonJS file", "cts", { module: "nodenext" }],
    ["CommonJS with classic Node resolution", "ts", { module: "commonjs", moduleResolution: "node10", esModuleInterop: true }],
    ["bundler resolution", "ts", { module: "esnext", moduleResolution: "bundler" }],
  ])("type-checks in TypeScript: %s", async (name, extension, compilerOptions) => {
    const dir = path.join(cwd, `types-${name.replace(/\W+/g, "-")}`);
    await mkdir(dir);
    // skipLibCheck stays off so a broken declaration file in the package fails too.
    await writeFile(path.join(dir, "tsconfig.json"), JSON.stringify({
      compilerOptions: { strict: true, noEmit: true, target: "es2022", types: [], ...compilerOptions },
      files: [`use.${extension}`],
    }));
    await writeFile(path.join(dir, `use.${extension}`), `
import { assertContract, createTraceRecorder, HabakiContractError, emptyConfig, reviewWorkflow } from "${packageName}";
import type { ${PUBLIC_TYPES.join(", ")} } from "${packageName}";
// @ts-expect-error Internal names stay internal.
import { ScanPrivacySession } from "${packageName}";

const recorder: TraceRecorder = createTraceRecorder({ defaultTags: ["route-required"] });
// @ts-expect-error A case id is a string. This fails if the types resolve to any.
recorder.case(1);
const contract: BehavioralContractFile = reviewWorkflow(recorder.toTraces(), undefined, emptyConfig());
export async function check(): Promise<CheckReport> {
  try {
    return (await assertContract(recorder, contract)).report;
  } catch (err) {
    if (err instanceof HabakiContractError) return err.report;
    throw err;
  }
}
`);
    await node([path.join(rootModules, "typescript/bin/tsc"), "-p", dir]);
  }, 30_000);
});

it("points every package entry at a file the build produces", async () => {
  const pkg = JSON.parse(await readFile("package.json", "utf8"));
  const entries = [pkg.main, pkg.types, ...Object.values<Record<string, string>>(pkg.exports["."]).flatMap(e => Object.values(e))];
  for (const entry of entries) expect((await readFile(entry, "utf8")).length).toBeGreaterThan(0);
  expect(JSON.parse(await readFile("dist/cjs/package.json", "utf8"))).toEqual({ type: "commonjs" });
});
