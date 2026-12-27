import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ParseArgsConfig } from "node:util";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ZodType } from "zod";

// The reference must name everything a user can type, set or be told. When a test here fails after you
// change the code, add the missing name to the page it mentions. See "Changing a command" in CLAUDE.md.

const parsed = vi.hoisted(() => [] as string[][]);
vi.mock("node:util", async original => {
  const util = await original<typeof import("node:util")>();
  return {
    ...util,
    parseArgs: (config: ParseArgsConfig) => {
      parsed.push(Object.keys(config.options ?? {}));
      return util.parseArgs(config);
    },
  };
});
const { COMMAND_HELP, runCli } = await import("../src/cli.js");
const { HabakiConfigSchema } = await import("../src/config.js");
const { BehavioralContractFileSchema } = await import("../src/ir/contract.js");

const page = (name: string) => readFileSync(`docs/reference/${name}`, "utf8");
const own = [
  ...readdirSync("docs/reference").map(name => `docs/reference/${name}`),
  "docs/faq.md", "docs/limits.md", "docs/troubleshooting.md", "CLAUDE.md", "CONTRIBUTING.md",
];

/** Text under one heading, up to the next heading of the same or a higher level. */
function section(source: string, heading: string): string {
  const lines = source.split("\n");
  const start = lines.findIndex(line => new RegExp(`^#+ ${heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`).test(line));
  if (start < 0) return "";
  const level = /^#+/.exec(lines[start]!)![0].length;
  const length = lines.slice(start + 1).findIndex(line => (/^#+(?= )/.exec(line)?.[0].length ?? 99) <= level);
  return lines.slice(start + 1, length < 0 ? undefined : start + 1 + length).join("\n");
}

/** Everything in backticks in the first column of the tables in this text. */
function listed(source: string): string[] {
  return source.split("\n").filter(line => line.startsWith("| "))
    .flatMap(line => [...line.replaceAll("\\|", "/").split("|")[1]!.matchAll(/`([^`]+)`/g)].map(m => m[1]!));
}

const flagsIn = (source: string) => listed(source).flatMap(cell => /^--([a-z][a-z0-9-]*)/.exec(cell)?.[1] ?? []);
const missing = (wanted: Iterable<string>, have: string[]) => [...new Set(wanted)].filter(name => !have.includes(name));

/** The flags a command accepts, seen from the parser and not from the help text. */
async function acceptedFlags(...args: string[]): Promise<string[]> {
  parsed.length = 0;
  expect(await runCli([...args, "--not-a-real-flag"])).toBe(1);
  // Every command takes --help. The page says so once.
  return parsed.at(-1)!.filter(flag => flag !== "help");
}

const program = ts.createProgram(["src/index.ts", "src/cli.ts"], { ...ts.parseConfigFileTextToJson("tsconfig.json", readFileSync("tsconfig.json", "utf8")).config.compilerOptions,
  target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, lib: undefined, noEmit: true });
const checker = program.getTypeChecker();
const exportsOf = (file: string) => checker.getExportsOfModule(checker.getSymbolAtLocation(program.getSourceFile(path.resolve(file))!)!);

/** The members of an exported union of strings. */
function members(file: string, name: string): string[] {
  const symbol = exportsOf(file).find(s => s.name === name);
  expect(symbol, `${name} is no longer exported by ${file}. Point this test at its new place`).toBeDefined();
  const type = checker.getDeclaredTypeOfSymbol(symbol!);
  const values = (type.isUnion() ? type.types : [type]).flatMap(t => t.isStringLiteral() ? [t.value] : []);
  expect(values.length, `${name} has no string members`).toBeGreaterThan(1);
  return values;
}

/** Every key in a schema, at any depth. Keys that users choose, such as tool names, aren't in the schema. */
function keysOf(schema: ZodType): string[] {
  const def = (schema as unknown as { def: Record<string, any> }).def;
  if (def.type === "object") {
    return Object.entries(def.shape as Record<string, ZodType>).flatMap(([key, value]) => [key, ...keysOf(value)]);
  }
  return [def.innerType, def.element, def.valueType, def.in, ...(def.options ?? [])].filter(Boolean).flatMap(keysOf);
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); });

describe("docs/reference/commands.md", () => {
  const source = page("commands.md");

  it.each(Object.keys(COMMAND_HELP))("documents habaki %s and exactly the flags it accepts", async command => {
    const text = section(source, command);
    expect(text, `add a "## ${command}" section`).not.toBe("");
    const accepted = await acceptedFlags(command);
    // The demo has its own parser.
    if (command === "protect") accepted.push(...await acceptedFlags("protect", "--demo"));
    const documented = flagsIn(text);
    expect({ undocumented: missing(accepted, documented), invented: missing(documented, accepted) })
      .toEqual({ undocumented: [], invented: [] });
  });

  it("documents no command that doesn't exist", () => {
    const sections = [...source.matchAll(/^## ([a-z][a-z-]*)$/gm)].map(m => m[1]!);
    expect(missing(sections, Object.keys(COMMAND_HELP))).toEqual([]);
  });

  it("lists every tool of habaki mcp", () => {
    const tools = [...readFileSync("src/mcp/server.ts", "utf8").matchAll(/name: "(habaki_[a-z_]+)"/g)].map(m => m[1]!);
    expect(tools.length).toBeGreaterThan(4);
    expect(missing(tools, listed(section(source, "mcp")))).toEqual([]);
  });
});

describe("docs/reference/config.md", () => {
  it("documents every key of habaki.config.json", () => {
    const keys = keysOf(HabakiConfigSchema);
    expect(keys).toEqual(expect.arrayContaining(["version", "sideEffect", "maxToolBytes", "inputPer1M"]));
    const text = section(page("config.md"), "habaki.config.json").replace(/^```[\s\S]*?^```$/gm, "");
    // Not only first columns: the two keys inside bloat are described on its row.
    expect(missing(keys, [...text.matchAll(/`([^`]+)`/g)].map(m => m[1]!))).toEqual([]);
  });

  it("documents every environment variable that habaki reads", () => {
    const files = readdirSync("src", { recursive: true, encoding: "utf8" }).filter(name => name.endsWith(".ts"));
    // Without comments, which may show an example such as process.env.KEY_1.
    const names = files.flatMap(name => [...readFileSync(path.join("src", name), "utf8").replace(/^\s*(?:\/\*|\*|\/\/).*$/gm, "")
      .matchAll(/\benv(?:\.|\[")([A-Z][A-Z0-9_]+)/g)].map(m => m[1]!)).filter(name => name !== "PATH");
    expect(names).toContain("LANGFUSE_SECRET_KEY");
    expect(missing(names, listed(section(page("config.md"), "Environment variables")))).toEqual([]);
  });

  it("documents every setting of the generated ci.sh", () => {
    const names = [...readFileSync("src/protect/output.ts", "utf8").matchAll(/\bHABAKI_[A-Z_]+/g)].map(m => m[0]);
    expect(names.length).toBeGreaterThan(0);
    expect(missing(names, listed(section(page("config.md"), "Settings for ci.sh")))).toEqual([]);
  });
});

it("docs/reference/contract.md documents every key of contract.json", () => {
  const keys = keysOf(BehavioralContractFileSchema);
  expect(keys).toEqual(expect.arrayContaining(["schemaVersion", "writePreconditions", "successPresent", "softMaxMs"]));
  // Some rows name the keys inside a value in their second column.
  const tables = page("contract.md").split("\n").filter(line => line.startsWith("| ")).join("\n");
  expect(missing(keys, [...tables.matchAll(/`([^`]+)`/g)].map(m => m[1]!))).toEqual([]);
});

describe("docs/reference/results.md", () => {
  const source = page("results.md");
  const pushed = (file: string, list: string) => [...readFileSync(file, "utf8")
    .matchAll(new RegExp(`\\b${list}\\.push\\(\\s*[^;]*?["\`]([a-z][a-z0-9]*_[a-z0-9_]+)`, "g"))].map(m => m[1]!);

  it.each([
    ["Failures", "src/ir/contract.ts", "CheckViolationKind"],
    ["Can't tell", "src/ir/contract.ts", "OutcomeUnverifiedReason"],
    ["Security findings", "src/ir/workflow.ts", "SecurityFindingKind"],
    ["Error classes", "src/ir/trace.ts", "ErrorClass"],
    ["Why runs don't fit", "src/protect/review.ts", "ReviewCode"],
  ])("%s lists every code, and only real ones", (heading, file, type) => {
    const codes = members(file, type);
    const documented = listed(section(source, heading)).filter(code => /^[a-z][a-z0-9_]+$/.test(code));
    const verdicts = ["eligible", "needs_flags", "unsupported", "invalid_export"];
    expect(missing(codes, documented)).toEqual([]);
    expect(missing(documented, heading === "Why runs don't fit" ? [...codes, ...verdicts] : codes)).toEqual([]);
  });

  it("Warnings lists every code", () => {
    const warnings = missing(members("src/ir/contract.ts", "CheckWarningKind"), members("src/ir/contract.ts", "OutcomeUnverifiedReason"));
    expect(listed(section(source, "Warnings")).sort()).toEqual(warnings.sort());
  });

  it("Regressions lists every code, and only real ones", () => {
    const cost = pushed("src/analyze/efficiency.ts", "regressions");
    const tools = [...pushed("src/emit/diff.ts", "regressions"), ...pushed("src/emit/diff.ts", "regressionReasons")];
    // If these fail, the code that names regressions has moved and this test can't see it any more.
    expect(cost).toEqual(expect.arrayContaining(["total_budget_exceeded", "evaluation_cases_missing", "cost_increase"]));
    expect(tools).toEqual(expect.arrayContaining(["error_rate", "p95_ms", "new_high_security"]));
    expect(listed(section(source, "Regressions against the baseline")).sort()).toEqual([...new Set([...cost, ...tools])].sort());
  });

  it("lists every output format of check", () => {
    const formats = /--format <([a-z|-]+)>/.exec(COMMAND_HELP["check"]!)![1]!.split("|");
    expect(listed(section(source, "Output formats")).sort()).toEqual(formats.sort());
  });
});

it("docs/reference/sdk.md documents every export of the package, and nothing else", () => {
  const source = page("sdk.md");
  const names = exportsOf("src/index.ts").map(symbol => {
    const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
    return { name: symbol.name, value: Boolean(target.flags & ts.SymbolFlags.Value) };
  });
  const values = names.filter(n => n.value).map(n => n.name);
  const types = names.filter(n => !n.value).map(n => n.name);
  expect(values).toContain("assertContract");
  expect(values.filter(name => !section(source, name)), "exports without a section").toEqual([]);
  expect(listed(section(source, "Types")).sort()).toEqual(types.sort());
  const code = [...source.matchAll(/^## ([a-zA-Z]+)$/gm)].map(m => m[1]!).filter(name => !["Example", "Types"].includes(name));
  expect(missing(code, values)).toEqual([]);
});

describe.each(own)("%s", file => {
  const source = readFileSync(file, "utf8");
  const blocks = [...source.matchAll(/^```bash\n([\s\S]*?)^```$/gm)].map(m => m[1]!.replace(/\\\n/g, " "));

  it("uses only real commands and flags in its examples", async () => {
    const commands = [
      ...blocks.flatMap(block => block.split("\n")),
      ...[...source.replace(/^```[\s\S]*?^```$/gm, "").matchAll(/`((?:npm run )?habaki [^`]+)`/g)].map(m => m[1]!),
    ].map(line => /^(?:npm run habaki --|habaki) (.*)$/.exec(line.trim())?.[1]).filter(line => line !== undefined);
    for (const line of commands) {
      const words = line.split(" -- ")[0]!.replace(/"[^"]*"|'[^']*'/g, "VALUE").split(/\s+/);
      const command = words[0]!;
      if (/^(<.*>|help|version|--.*|-v|init-config)$/.test(command)) continue;
      expect(Object.keys(COMMAND_HELP), `${file}: habaki ${line}`).toContain(command);
      const accepted = [...await acceptedFlags(command), "help", ...(command === "protect" ? ["demo"] : [])];
      const used = words.flatMap(word => /^--([a-z][a-z0-9-]*)/.exec(word)?.[1] ?? []);
      expect(missing(used, accepted), `${file}: habaki ${line}`).toEqual([]);
    }
  });

  it("is plain Markdown with one title, working links and no long dashes", () => {
    const prose = source.replace(/^```[\s\S]*?^```$/gm, "");
    expect(prose.match(/^# /gm)).toHaveLength(1);
    expect(source).not.toContain("\u2014");
    const slugs = (text: string) => text.replace(/^```[\s\S]*?^```$/gm, "").split("\n").filter(line => /^#+ /.test(line))
      .map(line => line.replace(/^#+ /, "").replace(/`/g, "").toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").trim().replace(/\s/g, "-"));
    const broken: string[] = [];
    for (const [, href] of prose.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^(https?:|mailto:)/.test(href!)) continue;
      const [target, anchor] = href!.split("#");
      const full = target ? path.join(path.dirname(file), target) : file;
      if (!existsSync(full) || (anchor && !slugs(readFileSync(full, "utf8")).includes(anchor))) broken.push(href!);
    }
    expect(broken).toEqual([]);
  });
});
