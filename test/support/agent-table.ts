import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { runCli } from "../../src/cli.js";
import { createTraceRecorder } from "../../src/sdk/recorder.js";

/** Runs made-up agents through the real `protect` and `check`. */
export type Call = [name: string, input: Record<string, any>, output: any, options?: { isError?: boolean; errorMessage?: string; httpStatus?: number }];
export type Edit = (calls: Call[]) => unknown;
/** A failing change ends with the code that the run has to fail with. */
export type Change = [what: string, change: Edit, reason?: string];
export interface Agent {
  calls: (n: number) => Call[];
  input?: (n: number) => Record<string, unknown>;
  action: string;
  passes: Change[];
  fails: Change[];
}
export type Learnable = Pick<Agent, "calls" | "input" | "action">;

/** The good runs are 1 to 5, and this is the later run. */
export const FRESH = 6;
export const same: Edit = () => undefined;
export const both = (...edits: Edit[]): Edit => calls => edits.forEach(edit => edit(calls));
export const sends = (at: number, change: Record<string, unknown>): Edit => calls => { Object.assign(calls[at]![1], change); };

/** Lookups in another number and order in each run, so that the runs have no steps in common but the main ones. */
export const looksAround = (n: number, calls: Call[]): Call[] => {
  const extra = ["get_weather", "get_store_hours", "list_plans", "get_news", "list_offers", "get_faq"].map((tool, i): Call => [tool, { page: n * 10 + i }, { text: `Page ${i}` }]);
  return [...extra.slice(n % 6), ...extra.slice(0, n % 6).reverse()].slice(0, 1 + (n * 2) % 5).concat(calls);
};

export function useAgents() {
  let dir = "";
  let output: string[] = [];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "habaki-agents-"));
    output = [];
    for (const method of ["log", "error", "warn"] as const) vi.spyOn(console, method).mockImplementation((...line) => void output.push(line.join(" ")));
    vi.spyOn(process.stdout, "write").mockImplementation(chunk => { output.push(String(chunk)); return true; });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });
  const at = (name: string) => join(dir, name);
  const run = async (...argv: string[]): Promise<{ code: number; out: string }> => {
    output = [];
    return { code: await runCli(argv), out: output.join("\n") };
  };
  const save = async (name: string, runs: Array<{ input: unknown; calls: Call[] }>, first = 1): Promise<string> => {
    const recorder = createTraceRecorder();
    runs.forEach(({ input, calls }, i) => {
      const recorded = recorder.case(`t${first + i}`, { input });
      for (const [tool, args, reply, options] of calls) recorded.tool(tool, args, reply, options);
      recorded.finish({ output: "Done." });
    });
    await recorder.writeFile(at(name), { overwrite: true });
    return at(name);
  };
  const changed = ({ calls, input = n => ({ task: n }) }: Learnable, n: number, change: Edit) => {
    const own = structuredClone(calls(n));
    change(own);
    return { input: input(n), calls: own };
  };
  const contractFile = () => join(at("rule"), "contract.json");
  const contract = () => JSON.parse(readFileSync(contractFile(), "utf8"));
  const edit = (change: (contract: any, file: any) => unknown) => {
    const file = contract();
    change(file.contracts[0], file);
    writeFileSync(contractFile(), JSON.stringify(file));
  };
  const learn = async (agent: Learnable, odd: Record<number, Edit> = {}, ...flags: string[]) => {
    rmSync(at("rule"), { recursive: true, force: true });
    return run("protect", "--check-lookup", "--file", await save("good.json", [1, 2, 3, 4, 5].map(n => changed(agent, n, odd[n] ?? same))), "--out", at("rule"), "--approve", "--require-outcome", agent.action, ...flags);
  };
  const check = async (agent: Learnable, change: Edit = same, ...flags: string[]) =>
    run("check", "--contract", contractFile(), "--file", await save("new.json", [changed(agent, FRESH, change)], FRESH), "--offline", ...flags.includes("--config") ? [] : ["--no-config"], ...flags);
  const report = async (agent: Learnable, change: Edit) => JSON.parse((await check(agent, change, "--format", "json")).out);
  const issuesOf = async (agent: Learnable, change: Edit): Promise<string[]> => {
    const { outcomes, violations } = await report(agent, change);
    return [...Object.keys(outcomes.reasons), ...violations.map((v: { kind: string }) => v.kind)];
  };
  /** Learns the rule and tries every change of the table. */
  const tryAll = async (agent: Agent) => {
    const { code, out } = await learn(agent);
    expect(code, out).toBe(0);
    for (const [what, change] of [["the same again", same] as Change, ...agent.passes]) {
      const result = await check(agent, change);
      expect(result.code, `${what}\n${result.out}`).toBe(0);
    }
    for (const [what, change, reason] of agent.fails) {
      expect((await check(agent, change)).code, what).toBe(1);
      expect(await issuesOf(agent, change), what).toContain(reason);
    }
  };
  return { at, run, save, changed, contract, contractFile, edit, learn, check, report, issuesOf, tryAll };
}
