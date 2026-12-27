import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ParseArgsConfig } from "node:util";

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
const { COMMAND_HELP, HELP_TEXT, runCli } = await import("../src/cli.js");

let output: string[];
beforeEach(() => {
  output = [];
  parsed.length = 0;
  vi.spyOn(console, "log").mockImplementation(value => { output.push(String(value)); });
  vi.spyOn(console, "error").mockImplementation(value => { output.push(String(value)); });
});
afterEach(() => { vi.restoreAllMocks(); });

// Every command takes --help, so only some of the help texts spell it out.
const EVERYWHERE = new Set(["help"]);

it.each(Object.keys(COMMAND_HELP))("habaki %s --help lists exactly the flags it accepts", async command => {
  expect(await runCli([command, "--not-a-real-flag"])).toBe(1);
  expect(output.join("\n")).toContain(`Unrecognized flag "--not-a-real-flag" for ${command}.`);
  const accepted = new Set(parsed.at(-1)!);
  // mcp takes no flags.
  expect(accepted.size > 0).toBe(command !== "mcp");
  const help = COMMAND_HELP[command]!;
  const missing = [...accepted].filter(flag => !EVERYWHERE.has(flag) && !new RegExp(`--${flag}(?![\\w-])`).test(help));
  // Only the option list counts here. Examples may show flags of other commands.
  const listed = help.split("\n").filter(line => /^ {2}(?:-\w, )?--/.test(line))
    .flatMap(line => [...line.trim().split(/ {2,}/)[0]!.matchAll(/--([a-z][a-z0-9-]*)/g)].map(m => m[1]!));
  expect({ missing, invented: listed.filter(flag => !accepted.has(flag)) }).toEqual({ missing: [], invented: [] });
});

it("lists every command in habaki --help except the ones left out on purpose", () => {
  const listed = [...HELP_TEXT.matchAll(/^ {2}([a-z][a-z-]+) {2,}\S/gm)].map(m => m[1]);
  // compliance works but is kept off the main list. test/quiet-ci.test.ts holds that decision.
  expect([...listed, "compliance"].sort()).toEqual(Object.keys(COMMAND_HELP).sort());
});
