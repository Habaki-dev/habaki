import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { readContractFile } from "../src/emit/contract.js";

// The first week of CI should stay quiet for harmless changes and loud for broken or
// uncertain ones. Every case runs through both habaki check and the generated ci.sh.

interface Observation {
  id: string; type: string; name: string; startTime: string; endTime?: string;
  input: Record<string, unknown>; output: unknown; level?: string; statusMessage?: string;
}
interface Case { traceId: string; input: unknown; tags: string[]; observations: Observation[] }

const at = (ms: number) => new Date(Date.parse("2026-12-01T10:00:00Z") + ms).toISOString();

function call(id: string, name: string, start: number, input: Record<string, unknown>, output: unknown, ms = 100): Observation {
  return { id, type: "TOOL", name, startTime: at(start), endTime: at(start + ms), input, output };
}

// Training looks up each ticket twice, so the contract learns a repeat limit of two.
function ticket(n: number): Case {
  const lookup = (id: string, start: number) => call(id, "lookup", start, { title: `Ticket ${n}` }, { ticketId: `TK-${n}` });
  return {
    traceId: `trace-${n}`, input: { title: `Ticket ${n}` }, tags: [`case:t${n}`],
    observations: [lookup("a", 0), lookup("b", 200), call("w", "route", 1000, { ticket_id: `TK-${n}` }, { ok: true })],
  };
}

/** Wrap each case in an agent span, as real exports do, so a failed lookup is not the trace root. */
const suite = (cases: Case[]) => cases.map(c => ({
  ...c, observations: [
    { id: "root", type: "SPAN", name: "agent", isRootObservation: true, startTime: at(0), endTime: at(5000) },
    ...c.observations.map(o => ({ ...o, parentObservationId: "root" })),
  ],
}));

const policy = {
  version: 1, tools: {
    lookup: { sideEffect: "read_only", verified: true },
    audit: { sideEffect: "read_only", verified: true },
    route: { sideEffect: "mutating", verified: true },
  },
};

let dir: string;
let output: string[];
const file = (name: string) => path.join(dir, name);
const read = (name: string) => readFileSync(file(name), "utf8");
const mode = (name: string) => statSync(file(name)).mode & 0o777;
const save = (name: string, data: unknown) => writeFileSync(file(name), JSON.stringify(data));

function runner(body: string) {
  writeFileSync(file("run-evals"), `#!/usr/bin/env bash\nset -eu\n${body}\n`, { mode: 0o700 });
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "habaki-quiet-ci-"));
  mkdirSync(file("bin"));
  writeFileSync(file("bin/habaki"), `#!/usr/bin/env bash\nexec "${process.execPath}" "${path.resolve("dist/cli.js")}" "$@"\n`, { mode: 0o700 });
  runner('cp candidate.json "$3"');
  save("train.json", suite([1, 2, 3].map(ticket)));
  save("holdout.json", suite([ticket(4)]));
  save("policy.json", policy);
  output = [];
  vi.spyOn(console, "log").mockImplementation(line => { output.push(line); });
  vi.spyOn(console, "error").mockImplementation(line => { output.push(line); });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

async function approve(...flags: string[]) {
  const code = await runCli(["protect", "--check-lookup", "--file", file("train.json"), "--holdout", file("holdout.json"),
    "--out", file("review"), "--approve", ...flags]);
  expect(code, output.join("\n")).toBe(0);
}

function ci(env: Record<string, string> = {}) {
  const result = spawnSync("bash", ["review/ci.sh"], {
    cwd: dir, encoding: "utf8",
    env: { HOME: dir, PATH: file("bin") + path.delimiter + process.env.PATH, HABAKI_POLICY: file("policy.json"), ...env },
  });
  expect(result.stderr).toBe("");
  return { code: result.status, text: result.stdout };
}

const check = (...flags: string[]) => runCli(["check", "--offline", "--contract", file("review/contract.json"),
  "--file", file("candidate.json"), ...flags]);

/** Change only the last case and return both exit codes under the default flags. */
async function verdict(change: (c: Case) => void, config: string[]) {
  const cases = [1, 2, 3, 4].map(ticket);
  change(cases[3]!);
  save("candidate.json", suite(cases));
  output.length = 0;
  const direct = await check(...config, "--format", "json");
  const report = JSON.parse(output.at(-1)!);
  const script = ci();
  const kinds = [...report.violations, ...report.warnings].map((f: { kind: string }) => f.kind).sort();
  return { direct, script: script.code, text: script.text, kinds: [...new Set(kinds)] };
}

const extraRead = (c: Case) => { c.observations.splice(2, 0, call("x", "audit", 400, { q: "policy" }, { found: true })); };
const slowWrite = (c: Case) => { c.observations.at(-1)!.endTime = at(2200); };
const retriedRead = (c: Case) => {
  c.observations.splice(0, 2,
    { ...call("a", "lookup", 0, { title: "Ticket 4" }, null), level: "ERROR", statusMessage: "HTTP 503 Service Unavailable" },
    call("b", "lookup", 200, { title: "Ticket 4" }, { ticketId: "TK-4" }));
};

describe("quiet CI defaults", () => {
  it("passes all four harmless variations under a verified read-only policy", async () => {
    await approve("--config", file("policy.json"));
    const config = ["--config", file("policy.json")];
    expect((await readContractFile(file("review/contract.json"))).contracts[0]!.tools.lookup!.maxExactRepeats).toBe(2);
    for (const [change, kinds] of [
      [extraRead, ["new_optional_tool"]],
      [() => {}, []], // The learned repeated lookup.
      [retriedRead, []],
      [slowWrite, ["latency_ceiling_regression"]],
    ] as const) {
      expect(await verdict(change, config)).toMatchObject({ direct: 0, script: 0, kinds });
    }
    expect(existsSync(file(".habaki"))).toBe(false);

    // Soft drift blocks only when the team asks for it.
    expect(await check(...config, "--strict-warnings")).toBe(1);
    const report = (name: string) => ["scan", "--offline", ...config, "--contract", file("review/contract.json"),
      "--file", file("candidate.json"), "--out", file(name)];
    expect(await runCli(report("slow.json"))).toBe(0);
    const diff = ["diff", file("review/baseline.json"), file("slow.json"), "--fail-on-regression"];
    expect(await runCli(diff)).toBe(1);
    expect(await runCli([...diff, "--allow-performance-drift"])).toBe(0);
    expect(output.at(-1)).toContain("does not fail");
    expect(await runCli([...diff, "--allow-performance-drift", "--max-total-usd", "0"])).toBe(1);

    // Flat exports without a root wrapper span must not turn a retried read's 503 into a trace-level error.
    const flatCases = [1, 2, 3, 4].map(ticket);
    retriedRead(flatCases[3]!);
    save("candidate.json", flatCases);
    output.length = 0;
    expect(await check(...config, "--format", "json")).toBe(0);
    expect(ci().code).toBe(0);
  }, 60_000);

  it("blocks every broken and uncertain outcome in the same setup", async () => {
    // Without --strict, a repeated lookup only warns. See test/repeated-lookups.test.ts.
    await approve("--config", file("policy.json"), "--strict");
    const write = (c: Case) => c.observations.at(-1)!;
    for (const [kind, change] of [
      ["outcome_missing", c => { c.observations.pop(); }],
      ["outcome_duplicate", c => { c.observations.push({ ...write(c), id: "w2", startTime: at(3000), endTime: at(3100) }); }],
      ["outcome_failed", c => { write(c).output = { ok: false }; }],
      ["write_precondition_uncorrelated", c => { write(c).input.ticket_id = "TK-1"; }],
      ["repeat_loop_violation", c => { c.observations.splice(2, 0, { ...c.observations[1]!, id: "c", startTime: at(400), endTime: at(500) }); }],
      ["unapproved_tool", c => { c.observations.push(call("x", "unknown_tool", 2000, {}, { ok: true })); }],
      ["outcome_timeout", c => { Object.assign(write(c), { output: null, level: "ERROR", statusMessage: "HTTP 504 Gateway Timeout" }); }],
      ["outcome_ack_unknown", c => { write(c).output = { ok: "true" }; }],
      ["outcome_read_unknown", c => { for (const o of c.observations.slice(0, 2)) delete o.endTime; }],
    ] as Array<[string, (c: Case) => void]>) {
      const result = await verdict(change, ["--config", file("policy.json")]);
      expect(result, kind).toMatchObject({ direct: 1, script: 1 });
      expect(result.kinds).toContain(kind);
      expect(result.text).toContain("habaki exit codes (check 1,");
    }
    // Findings are on stdout, so an ordinary failure leaves no log behind.
    expect(existsSync(file(".habaki"))).toBe(false);
  }, 60_000);

  it("offers --allow-unverified without relaxing violations, and lets --strict-warnings override it", async () => {
    await approve("--no-config");
    const cases = [1, 2, 3, 4].map(ticket);
    cases[3]!.observations.at(-1)!.output = { ok: "true" };
    save("candidate.json", suite(cases));
    expect(await check("--no-config")).toBe(1);
    expect(await check("--no-config", "--allow-unverified")).toBe(0);
    expect(await check("--no-config", "--allow-unverified", "--strict-warnings")).toBe(1);
    cases[3]!.observations.at(-1)!.output = { ok: false };
    save("candidate.json", suite(cases));
    expect(await check("--no-config", "--allow-unverified")).toBe(1);
  });

  it("only lets unfamiliar tools through after an explicit --allow-new-tools approval", async () => {
    // The name "audit" doesn't say what the tool does, and it isn't given a record.
    await approve("--no-config", "--strict");
    expect(output.join("\n")).toContain("Allow only the 2 training tools");
    expect(await verdict(extraRead, ["--no-config"])).toMatchObject({ direct: 1, script: 1, kinds: ["unapproved_tool"] });
    rmSync(file("review"), { recursive: true });
    output.length = 0;
    await approve("--no-config");
    expect(output.join("\n")).toContain("Any of the 2 training tools");
    expect(await verdict(extraRead, ["--no-config"])).toMatchObject({ direct: 1, script: 1, kinds: ["unapproved_tool"] });
    rmSync(file("review"), { recursive: true });

    // An exploratory holdout would also block approval without the flag.
    const held = ticket(4);
    extraRead(held);
    save("holdout.json", suite([held]));
    const preview = ["protect", "--check-lookup", "--file", file("train.json"), "--holdout", file("holdout.json"), "--out", file("review")];
    expect(await runCli(preview)).toBe(1);
    expect(output.at(-1)).toMatch(/unapproved_tool.*--allow-new-tools/);
    output.length = 0;
    await approve("--no-config", "--allow-new-tools");
    expect(output.join("\n")).toMatch(/Only warn on tools outside the 2 in training, including writes/);
    expect(output.join("\n")).toContain("Warnings that will not block CI · unexpected_write");
    const rule = (await readContractFile(file("review/contract.json"))).contracts[0]!;
    expect(rule.hardInvariants.enforceApprovedTools).toBe(false);
    expect(await verdict(extraRead, ["--no-config"])).toMatchObject({ direct: 0, script: 0, kinds: ["unexpected_write"] });
    expect(await verdict(c => { extraRead(c); c.observations.pop(); }, ["--no-config"])).toMatchObject({ direct: 1, script: 1 });
  }, 60_000);
});

describe("the advice for a tool that only reads", () => {
  it("works as printed for someone without a settings file, in check and in ci.sh", async () => {
    // Synthetic runs. "ledger" doesn't say whether it reads, and one run asks it the same thing twice.
    const runs = (repeat: boolean) => [1, 2, 3, 4].map(n => {
      const c = ticket(n);
      const audit = (id: string, at: number) => call(id, "ledger", at, { q: `n${n}` }, { found: true });
      c.observations.splice(2, 0, audit("x", 400), ...(repeat && n === 2 ? [audit("y", 420)] : []));
      return c;
    });
    save("train.json", suite(runs(false).slice(0, 3)));
    save("holdout.json", suite(runs(false).slice(3)));
    save("candidate.json", suite(runs(true)));
    await approve("--no-config");
    output.length = 0;
    expect(await check("--no-config")).toBe(1);
    const advice = output.join("\n");
    const settings = /save (\{.*\}) as habaki\.config\.json next to contract\.json, where ci\.sh finds it\./.exec(advice)![1]!;
    expect(advice).toContain("run check with --config and the path of that file, in place of --no-config");

    // Only the file beside the rule counts. A variable for another rule, or a file at the top of the project, changes nothing.
    writeFileSync(file("habaki.config.json"), settings);
    for (const stray of ["", file("habaki.config.json")]) {
      const run = ci({ HABAKI_POLICY: stray });
      expect(run.code).toBe(1);
      expect(run.text.includes("HABAKI_POLICY is not used, because this rule was saved without --config.")).toBe(stray !== "");
    }
    renameSync(file("habaki.config.json"), file("review/habaki.config.json"));
    expect(await check("--config", file("review/habaki.config.json")), output.join("\n")).toBe(0);
    expect(ci({ HABAKI_POLICY: "" })).toMatchObject({ code: 0 });

    // A file that can't be read stops the script. It never falls back to checking without it.
    writeFileSync(file("review/habaki.config.json"), "{");
    expect(ci({ HABAKI_POLICY: "" }).text).toContain("Evaluation or report unavailable.");
  }, 60_000);
});

describe("protect preview", () => {
  it("states the contract's limits before anyone can approve", async () => {
    expect(await runCli(["protect", "--check-lookup", "--file", file("train.json"), "--holdout", file("holdout.json"), "--out", file("review")])).toBe(0);
    const text = output.join("\n");
    const limits = text.indexOf("Not checked by this contract");
    expect(limits).toBeGreaterThan(text.indexOf("Holdout 1/1 passed"));
    expect(text.indexOf("Preview only. Nothing saved.")).toBeGreaterThan(limits);
    for (const phrase of ["destination queue, channel policy", "--all-traces", "does not prove the external service", "Which record was requested"]) {
      expect(text.slice(limits)).toContain(phrase);
    }
    expect(existsSync(file("review"))).toBe(false);
  });
});

describe("ci.sh diagnostics", () => {
  beforeEach(async () => {
    await approve("--no-config");
    save("candidate.json", suite([1, 2, 3, 4].map(ticket)));
  });

  it("keeps a crashed runner's output in a private local file and off stdout", () => {
    runner('echo "private-stdout"; echo "private-endpoint unreachable" >&2; exit 7');
    const crashed = ci();
    expect(crashed.code).toBe(7);
    expect(crashed.text).toContain("Stopped at: mock evaluation (exit 7)");
    expect(crashed.text).toContain(".habaki/ci-error.log");
    expect(crashed.text).not.toContain("private-");
    expect(read(".habaki/ci-error.log")).toMatch(/eval\.log[\s\S]*private-stdout[\s\S]*private-endpoint unreachable/);
    expect(mode(".habaki/ci-error.log")).toBe(0o600);
    expect(mode(".habaki")).toBe(0o700);

    // A later successful run must not leave the old failure lying around.
    runner('cp candidate.json "$3"');
    expect(ci().code).toBe(0);
    expect(existsSync(file(".habaki/ci-error.log"))).toBe(false);
  }, 30_000);

  it("keeps errors from habaki itself, including a diff that cannot read its baseline", () => {
    runner('echo "{broken" > "$3"');
    const unreadable = ci();
    expect(unreadable.code).toBe(1);
    expect(unreadable.text).toContain("Stopped at: habaki check and scan");
    expect(read(".habaki/ci-error.log")).toContain("Invalid JSON or JSONL syntax");

    runner(': > "$3"');
    expect(ci().text).toContain("Stopped at: mock export (missing or empty)");

    runner('cp candidate.json "$3"');
    rmSync(file("review/baseline.json"));
    const noBaseline = ci();
    expect(noBaseline.code).toBe(1);
    expect(noBaseline.text).toContain("check 0, diff 1");
    expect(read(".habaki/ci-error.log")).toContain("baseline.json");
  }, 30_000);

  it("replaces a planted link instead of writing through it and honors HABAKI_DIAGNOSTICS_LOG", () => {
    runner("echo private-output; exit 1");
    writeFileSync(file("victim"), "keep");
    mkdirSync(file(".habaki"));
    symlinkSync(file("victim"), file(".habaki/ci-error.log"));
    expect(ci().code).toBe(1);
    expect(read("victim")).toBe("keep");
    expect(read(".habaki/ci-error.log")).toContain("private-output");
    rmSync(file(".habaki"), { recursive: true });

    const custom = ci({ HABAKI_DIAGNOSTICS_LOG: "private logs/run.log" });
    expect(custom.text).toContain("the HABAKI_DIAGNOSTICS_LOG file");
    expect(custom.text).not.toMatch(/private logs|private-/);
    expect(mode("private logs/run.log")).toBe(0o600);
    expect(existsSync(file(".habaki"))).toBe(false);

    const blocked = ci({ HABAKI_DIAGNOSTICS_LOG: file("review") });
    expect(blocked.code).toBe(1);
    expect(blocked.text).toContain("Could not save diagnostics");
    expect(readdirSync(file("review")).sort()).toEqual(["baseline.json", "ci.sh", "contract.json"]);
  }, 30_000);
});

describe("positioning", () => {
  it("leads with one plain sentence and makes no compliance or right-record claims", async () => {
    expect(await runCli(["--help"])).toBe(0);
    const help = output.at(-1)!;
    const readme = readFileSync("README.md", "utf8");
    const guide = readFileSync("docs/protect-design.md", "utf8");
    for (const text of [help, readme]) expect(text).not.toMatch(/SOC ?2|ISO 42001|\bcompliance\b/i);
    expect(help).toMatch(/\n  protect .*\n  check .*\n  diff /);
    // The README, npm and the site all introduce habaki with the same sentence.
    expect(readme.slice(0, 600)).toContain(JSON.parse(readFileSync("package.json", "utf8")).description);
    for (const command of ["protect", "check"]) expect(readme).toMatch(new RegExp(`^habaki ${command} `, "m"));
    for (const text of [help, readme, guide]) expect(text).not.toMatch(/right record/i);
    expect(readme).toContain("uses an ID returned by an earlier completed lookup");
    for (const name of ["blueprint", "history", "schema-audit", "mcp", "locate"]) {
      expect(help.indexOf(`\n  ${name} `)).toBeGreaterThan(help.indexOf("Other tools"));
      expect(readme.indexOf("**`" + name + "`**")).toBeGreaterThan(readme.indexOf("## Other tools"));
    }
    // The command itself still works for existing users.
    expect(await runCli(["compliance", "--help"])).toBe(0);
    expect(output.at(-1)).toContain("habaki compliance");
    expect(await runCli(["check", "--help"])).toBe(0);
    expect(output.at(-1)).toContain("--allow-unverified");
    expect(await runCli(["protect", "--check-lookup", "--help"])).toBe(0);
    expect(output.at(-1)).toContain("--allow-new-tools");
  });
});
