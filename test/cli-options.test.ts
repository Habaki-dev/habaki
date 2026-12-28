import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ticketRoutingCases } from "../examples/evaluation/ticket-routing.mjs";
import { COMMAND_HELP, runCli } from "../src/cli.js";
import { oldNodeWarning } from "../src/cli-options.js";
import { emptyConfig, readHabakiConfig } from "../src/config.js";
import { overlapFix } from "../src/emit/plain-english.js";
import { parseTraceText } from "../src/ingest/file.js";
import { invalidJsonLine } from "../src/ingest/json-line.js";
import { plural } from "../src/messages.js";
import { createTraceRecorder } from "../src/sdk/recorder.js";
import { fitTerminal, wrapText } from "../src/terminal.js";

const CLI = path.resolve("dist/cli.js");
const SECRET = "sk-live-do-not-print";
let dir: string;
const file = (name: string) => path.join(dir, name);
const write = (name: string, value: unknown) => {
  mkdirSync(path.dirname(file(name)), { recursive: true });
  writeFileSync(file(name), typeof value === "string" ? value : JSON.stringify(value));
};

/** Runs the built CLI in a folder of its own with an empty home. */
function habaki(args: string[], opts: { cwd?: string; home?: string; input?: string } = {}) {
  const run = spawnSync(process.execPath, [CLI, ...args], {
    cwd: opts.cwd ?? dir, encoding: "utf8", timeout: 40_000, input: opts.input ?? "",
    env: { HOME: opts.home ?? file("home"), TMPDIR: dir, PATH: file("bin"), CI: "1" },
  });
  return { code: run.status, out: run.stdout, err: run.stderr };
}

/** The ticket export with one tool renamed. */
const renamed = (data: unknown, name: string) =>
  JSON.stringify({ data }).replaceAll('"tickets_lookup"', JSON.stringify(name));

beforeAll(() => {
  dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "habaki-options-")));
  mkdirSync(file("home"));
  mkdirSync(file("bin"));
  const cases = ticketRoutingCases();
  write("good.json", { data: cases.repaired });
  write("train.json", { data: cases.train });
  write("held.json", { data: cases.holdout });
  write("before.json", { data: cases.before });
  write("one.json", { data: cases.train.slice(0, 1) });
  const saved = habaki(["protect", "--check-lookup", "--file", "train.json", "--holdout", "held.json", "--selector-tag", "route-required",
    "--forbid-tag", "draft", "--out", "review", "--approve"]);
  expect(saved.code, saved.err).toBe(0);
});
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

describe("options that would have been ignored", () => {
  it("rejects a bad --since for every source, before reading anything", () => {
    for (const source of [[], ["--local"], ["--codex"], ["--cursor"], ["--langfuse"]]) {
      const run = habaki(["scan", ...source, "--since", "banana"]);
      expect(run, source.join()).toMatchObject({ code: 1, out: "" });
      expect(run.err).toBe('Error: Invalid --since value "banana". Use a duration such as 14d or 24h, or a date such as 2026-01-31.\n');
    }
    // Date.parse reads a bare number as a year or month.
    expect(habaki(["scan", "--local", "--since", "7"]).code).toBe(1);
    expect(habaki(["doctor", "--since", "banana"]).code).toBe(1);
  });

  it("names options that have no effect on the source", () => {
    const cases: Array<[string[], string]> = [
      [["scan", "--file", "good.json", "--since", "7d"], "--since has no effect with --file."],
      [["scan", "--file", "good.json", "--limit", "2", "--match", "x"], "--limit and --match have no effect with --file."],
      [["scan", "--langfuse", "--session-id", "x"], "--session-id has no effect with --langfuse."],
      [["scan", "--codex", "--tags", "x"], "--tags has no effect with --codex."],
      [["scan", "--local", "--sessions-dir", "/nope"], "--sessions-dir needs one agent"],
      [["check", "--contract", "review/contract.json", "--file", "good.json", "--limit", "2"], "--limit has no effect with --file."],
      [["locate", "--file", "good.json", "--error", "any", "--since", "7d"], "--since has no effect with --file."],
    ];
    for (const [args, message] of cases) {
      const run = habaki(args);
      expect(run, args.join(" ")).toMatchObject({ code: 1, out: "" });
      expect(run.err).toContain(message);
    }
  });

  it("rejects the empty value that an unset shell variable leaves", () => {
    const run = habaki(["check", "--contract", "review/contract.json", "--file", "good.json", "--baseline", ""]);
    expect(run).toEqual({ code: 1, out: "", err: "Error: --baseline has an empty value. Check that the variable you passed is set.\n" });
  });

  it("rejects an empty value in every command and for every option that takes one", async () => {
    write("report.json", "{}");
    const commands: Record<string, string[]> = {
      scan: ["--file", "good.json"], check: ["--contract", "review/contract.json", "--file", "good.json"],
      rebaseline: ["--contract", "review/contract.json", "--file", "good.json", "--out", "new-baseline.json"],
      contract: ["--report", "report.json"], compliance: ["--report", "report.json"], diff: ["report.json", "report.json"],
      history: [], doctor: [], init: ["--preset", "codex"], html: [], inspect: ["c_1"], blueprint: ["c_1"], demo: [], locate: ["--file", "good.json"],
      "schema-audit": ["--catalog", "report.json"], protect: ["--file", "good.json", "--out", "r"], share: [], showcase: [],
    };
    const seen: string[] = [];
    const spies = (["log", "error"] as const).map(name => vi.spyOn(console, name).mockImplementation(text => { seen.push(String(text)); }));
    let tried = 0;
    try {
      for (const [command, args] of Object.entries(commands)) {
        const flags = new Set([...COMMAND_HELP[command]!.matchAll(/(--[a-z-]+) </g)].map(match => match[1]!));
        expect(flags.size, command).toBeGreaterThan(0);
        for (const flag of flags) {
          const others = args.flatMap((arg, i) => arg === flag || args[i - 1] === flag ? [] : [arg]);
          for (const value of ["", "  "]) {
            tried++;
            seen.length = 0;
            expect(await runCli([command, ...others, flag, value]), `${command} ${flag}`).toBe(1);
            expect(seen.join("\n"), `${command} ${flag}`).toContain(`${flag} has an empty value. Check that the variable you passed is set.`);
          }
        }
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(tried).toBeGreaterThan(150);
  });

  it("saves nothing when the settings file's variable is empty", () => {
    const args = ["rebaseline", "--contract", "review/contract.json", "--file", "good.json", "--out", "unset.json"];
    expect(habaki([...args, "--config", ""])).toEqual({ code: 1, out: "", err: "Error: --config has an empty value. Check that the variable you passed is set.\n" });
    expect(existsSync(file("unset.json"))).toBe(false);
    expect(habaki(["diff", "review/baseline.json", "review/baseline.json", "--out", ""]).err).toContain("--out has an empty value.");
  });

  it("says that --allow-performance-drift needs a baseline, and still checks", () => {
    const check = ["check", "--no-config", "--contract", "review/contract.json", "--file", "good.json", "--allow-performance-drift"];
    expect(habaki(check)).toMatchObject({ code: 0, err: expect.stringContaining("--allow-performance-drift has no effect without --baseline") });
    expect(habaki([...check, "--baseline", "review/baseline.json"]).err).not.toContain("no effect");
  });

  it("checks --theme and share paths before the scan", () => {
    // The missing file would be reported first if the scan had started.
    expect(habaki(["scan", "--file", "missing.json", "--share-svg", "a.svg", "--theme", "blue"]).err).toContain("Invalid --theme value");
    expect(habaki(["scan", "--file", "missing.json", "--badge", "-"]).err).toContain("Use a local file path with --badge");
  });
});

describe("what protect calls the files and replies it was given", () => {
  const recorded = (name: string, reply: unknown) => {
    const recorder = createTraceRecorder();
    for (const n of [1, 2, 3, 4]) {
      const run = recorder.case(`t${n}`, { input: { order: `A-${n}` } });
      run.tool("orders_get", { order: `A-${n}` }, { charge: `ch_${n}x`, email: `p${n}@example.com` });
      run.tool("refunds_create", { charge: `ch_${n}x` }, reply);
      run.tool("email_send", { to: `p${n}@example.com` }, { ok: true });
      run.finish({ output: "Done." });
    }
    write(name, recorder.toJson());
  };

  it("names the recorder in the fit check, and Langfuse only for a Langfuse export", () => {
    recorded("recorded.json", { ok: true });
    const row = (name: string) => /1\. Export +(.*?) ·/.exec(habaki(["protect", "--check-lookup", "--diagnose", "--file", name]).out)?.[1];
    expect(row("recorded.json")).toBe("habaki recorder");
    expect(row("good.json")).toBe("Langfuse");
  });

  it("calls a status word a status word, and a boolean a boolean", () => {
    const reply = (name: string, value: unknown) => {
      recorded(name, value);
      return habaki(["protect", "--check-lookup", "--diagnose", "--file", name, "--require-outcome", "refunds_create"]).out;
    };
    const word = reply("word.json", { state: "refunded" });
    expect(word).toContain("the reply has a word instead of true or false");
    expect(word).not.toContain("a field is true");
    expect(reply("flag.json", { refunded: true })).toContain("a field is true in every run, but its name doesn't say success");
  });

  it("names the file that was passed in a piped command, and the command works", () => {
    recorded("runs/recorded.json", { ok: true });
    const command = (...args: string[]) => /^ *habaki (protect --file .*)$/m.exec(habaki(["protect", "--check-lookup", ...args, "--require-outcome", "refunds_create", "--out", "saved"]).out)?.[1];
    const printed = command("--file", "runs/recorded.json")!;
    expect(printed).toBe("protect --file runs/recorded.json --check-lookup --require-outcome email_send --out ./review-email_send");
    expect(habaki([...printed.split(" "), "--approve"])).toMatchObject({ code: 0 });
    // The same for a file named by its full path, if it is in this folder.
    expect(command("--file", file("runs/recorded.json"))).toBe(printed);
  });

  it("keeps a path outside the folder, or a name that looks private, out of piped commands", () => {
    recorded("jane.doe@example.com.json", { ok: true });
    recorded("elsewhere/recorded.json", { ok: true });
    mkdirSync(file("here"), { recursive: true });
    const text = (name: string, cwd = dir) => habaki(["protect", "--check-lookup", "--file", name, "--require-outcome", "refunds_create", "--out", "saved"], { cwd }).out;
    for (const seen of [text("jane.doe@example.com.json"), text(file("elsewhere/recorded.json"), file("here")), text("../elsewhere/recorded.json", file("here"))]) {
      expect(seen).toContain("habaki protect --file <export> --check-lookup --require-outcome email_send");
      expect(seen).not.toMatch(/jane|elsewhere/);
    }
    // Phone numbers, customer IDs and trace IDs. A date is fine.
    for (const [name, shown] of [
      ["447700900123.json", "<export>"], ["020-7946-0958.json", "<export>"], ["cus_9f8s7d6f5gA1.json", "<export>"],
      ["acme/ticket-88213.json", "<export>"], ["550e8400-e29b-41d4-a716-446655440000.json", "<export>"],
      ["my runs/good runs.json", "<export>"], ["runs/good_v2-2026-12-24.json", "runs/good_v2-2026-12-24.json"],
    ] as const) {
      recorded(name, { ok: true });
      expect(text(name), name).toContain(`habaki protect --file ${shown} --check-lookup --require-outcome email_send`);
    }
    // People send the fit check to others, so it never names a file.
    expect(habaki(["protect", "--check-lookup", "--diagnose", "--file", "elsewhere/recorded.json"]).out).toMatch(/--file <export>(?![\s\S]*elsewhere)/);
  });
});

describe("the printed command that replaces a recording", () => {
  it("never names a file that is already there, such as the good runs the rule came from", () => {
    const next = (source: string, out: string) => habaki(["protect", "--check-lookup", "--file", source, "--holdout", "held.json",
      "--selector-tag", "route-required", "--forbid-tag", "draft", "--approve", "--out", out]).out;
    write("candidate.jsonl", readFileSync(file("train.json"), "utf8"));
    const text = next("candidate.jsonl", "from-candidate");
    expect(text).toContain("habaki capture --out candidate-2.jsonl --force -- npm run eval");
    expect(text).toContain("--file candidate-2.jsonl --no-config");
    expect(text).not.toContain("--out candidate.jsonl");
    rmSync(file("candidate.jsonl"));
    expect(next("train.json", "from-train")).toContain("habaki capture --out candidate.jsonl --force -- npm run eval");
  });

  it("doesn't tell someone with an empty --out to add the command they gave", () => {
    const help = 'Put the command to run after "--"';
    expect(habaki(["capture", "--out", "", "--", "true"])).toMatchObject({ code: 1, err: expect.not.stringContaining(help) });
    expect(habaki(["capture", "--out", "x.jsonl", "true"])).toMatchObject({ code: 1, err: expect.stringContaining(help) });
  });
});

describe("errors that name the place", () => {
  it("gives the file in the folder and the line, never the content", () => {
    write("runs/a.json", { data: ticketRoutingCases().train });
    write("runs/sub/bad.jsonl", `{"id":"a"}\n\n{"token":"${SECRET}"\n`);
    const run = habaki(["scan", "--file", "runs"]);
    expect(run.code).toBe(1);
    expect(run.err).toContain(`(${path.join("sub", "bad.jsonl")}, line 3)`);
    expect(run.err).not.toContain(SECRET);

    write("cut.json", `{\n  "data": [\n    { "token": "${SECRET}" },\n    { "id": oops }\n  ]\n}\n`);
    for (const args of [["scan"], ["check", "--contract", "review/contract.json"], ["locate", "--error", "any"], ["protect", "--check-lookup", "--out", "r2"]]) {
      const bad = habaki([...args, "--file", "cut.json"]);
      expect(bad.code, args[0]).toBe(1);
      expect(bad.err, args[0]).toContain("in --file (line 4)");
      expect(bad.err).not.toContain(SECRET);
    }
  });

  it("finds the line after a byte order mark", () => {
    expect(invalidJsonLine('\uFEFF{\n"a": 1,\n"b": }\n')).toBe(3);
  });

  it("finds the line after a tool output of many megabytes", () => {
    const text = `{\n"a": "${"x".repeat(12_000_000)}\\n",\n"b": `;
    expect(invalidJsonLine(text)).toBe(3);
    expect(() => parseTraceText(text, emptyConfig())).toThrow("Invalid trace data at line 3.");
  });

  it("finds the line where a JSON document breaks", () => {
    expect(invalidJsonLine('{\n"a": 1,\n}')).toBe(3);
    expect(invalidJsonLine('[\n1,\n2')).toBe(3);
    expect(invalidJsonLine('{"a": [1, 2}')).toBe(1);
    expect(invalidJsonLine('{\n"a":\n"line\nbreak"}')).toBe(3);
    expect(invalidJsonLine('{\n"a": 01\n}')).toBe(2);
    expect(invalidJsonLine('{}\n\n\nextra')).toBe(4);
  });

  it("names the size limit instead of calling a huge file invalid", () => {
    write("huge.json", "");
    // Node fails differently below and above 2 GB. The files are sparse, so they take no disk space.
    for (const size of [560 * 1024 ** 2, 3 * 1024 ** 3]) {
      truncateSync(file("huge.json"), size);
      expect(habaki(["scan", "--file", "huge.json"]).err).toMatch(/^Error: --file is too large\. .*512 MB\. Split it into smaller files/);
      expect(habaki(["protect", "--check-lookup", "--file", "huge.json", "--out", "r3"]).err).toContain("Export fewer runs");
    }
    rmSync(file("huge.json"));
  });

  it("explains a missing agent folder without Node's own wording", () => {
    for (const agent of ["claude-code", "codex", "factory-droid", "antigravity", "gemini-cli", "opencode", "cursor"]) {
      for (const command of [["scan"], ["locate", "--error", "any"]]) {
        const run = habaki([...command, `--${agent}`]);
        expect(run.code, agent).toBe(1);
        expect(run.err, agent).toMatch(/^Error: Could not find .+ sessions at "~\/.+"\. Run "habaki doctor"/);
        expect(run.err).not.toContain("ENOENT");
      }
    }
  });

  it("names the MCP host that refused the connection", async () => {
    const server = createServer();
    const port = await new Promise<number>(done => server.listen(0, "127.0.0.1", () => done((server.address() as { port: number }).port)));
    await new Promise(done => server.close(done));
    const run = habaki(["schema-audit", "--mcp-url", `http://127.0.0.1:${port}/mcp?key=${SECRET}`]);
    expect(run.code).toBe(1);
    expect(run.err).toContain(`Could not connect to 127.0.0.1:${port}.`);
    expect(run.err).not.toContain("fetch failed");
    expect(run.err).not.toContain(SECRET);
  });
});

it("doesn't skip the grade when --fail-below is empty", () => {
  write("tools.json", [{ name: "delete_all", inputSchema: { type: "object" } }]);
  const run = habaki(["schema-audit", "--catalog", "tools.json", "--fail-below", ""]);
  expect(run).toMatchObject({ code: 1, out: "", err: expect.stringContaining("--fail-below has an empty value") });
});

it("refuses to grade an empty tool catalog", () => {
  for (const catalog of [{ tools: [] }, []]) {
    write("empty.json", catalog);
    const run = habaki(["schema-audit", "--catalog", "empty.json"]);
    expect(run).toMatchObject({ code: 1, out: "" });
    expect(run.err).toContain("nothing to grade");
  }
});

describe("habaki.config.json problems", () => {
  const project = (name: string, config: unknown) => {
    write(`${name}/habaki.config.json`, config);
    return { cwd: file(name) };
  };

  it("warns about misspelled settings and carries on", () => {
    const at = project("typo", { version: 1, _note: "ok", toolAlias: {}, tools: { a: { sideEffects: "read_only" }, [SECRET]: { private_thing: 1 } } });
    const run = habaki(["scan", "--file", file("good.json")], at);
    expect(run.code).toBe(0);
    expect(run.err).toContain('Warning in habaki.config.json: ignored "toolAlias". Did you mean "toolAliases"?');
    expect(run.err).toContain('ignored "sideEffects" under tools. Did you mean "sideEffect"?');
    // An unfamiliar key could be a private name, and CI logs are shared.
    expect(run.err).toContain("ignored an unknown setting under tools.");
    expect(run.err).not.toMatch(/private_thing|_note|sk-live/);
    // JSON on standard output stays clean.
    const json = habaki(["check", "--contract", file("review/contract.json"), "--file", file("good.json"), "--format", "json"], at);
    expect(json.err).toContain("Warning in habaki.config.json");
    expect(JSON.parse(json.out).passed).toBe(true);
    expect(habaki(["protect", "--check-lookup", "--diagnose", "--file", file("train.json"), "--config", "habaki.config.json"], at).err).toContain('Warning in --config: ignored "toolAlias"');
  });

  it("has nothing to say about a correct config", async () => {
    write("right.json", { $schema: "x", version: 1, tools: { a: { sideEffect: "read_only", verified: true } }, bloat: { maxToolBytes: 5 },
      pricing: { m: { inputPer1M: 1, outputPer1M: 1 } }, toolAliases: { b: "c" }, safeLiterals: ["d"], stripToolPrefixes: ["e_"], workspaceRoot: "/w" });
    expect((await readHabakiConfig(file("right.json"))).ignored).toEqual([]);
  });

  it("says which setting is wrong, without the tool's name", () => {
    const at = project("wrong", { version: 1, tools: { [SECRET]: { verified: "yes" } } });
    for (const run of [
      habaki(["scan", "--file", file("good.json")], at),
      habaki(["locate", "--error", "any", "--file", file("good.json")], at),
      habaki(["protect", "--check-lookup", "--file", file("good.json"), "--out", "r", "--config", "habaki.config.json"], at),
    ]) {
      expect(run.code).toBe(1);
      expect(run.err).toContain("tools.<name>.verified");
      expect(run.err).not.toContain(SECRET);
    }
  });

  it("shows both in doctor", () => {
    const doctor = (name: string, config: unknown) => habaki(["doctor"], project(name, config));
    expect(doctor("d1", { version: 2 })).toMatchObject({ code: 0, out: expect.stringMatching(/Config +invalid .*habaki\.config\.json\n +version must be 1\./) });
    expect(doctor("d2", "{ nope")).toMatchObject({ code: 0, out: expect.stringMatching(/Config +invalid .*\n +It isn't valid JSON\./) });
    expect(doctor("d3", { version: 1, toolAlias: {} }).out).toMatch(/Config +found .*\n +habaki ignored "toolAlias"/);
    expect(doctor("d4", { version: 1 }).out).toMatch(/Config +found .*\n\n/);
  });

  it("repeats the policy that was used in the repair command", () => {
    const at = project("repair", { version: 1 });
    const args = ["check", "--contract", file("review/contract.json"), "--file", file("before.json"), "--format", "markdown"];
    expect(habaki([...args, "--no-config"], at).out).toMatch(/habaki check .*--no-config/);
    const auto = habaki(args, at).out;
    expect(auto).toMatch(/habaki check .*--config habaki\.config\.json/);
    expect(auto).not.toMatch(/habaki check .*--no-config/);
  });
});

describe("wording", () => {
  it("counts one of something in the singular", () => {
    expect([plural(1, "run"), plural(2, "run"), plural(1204, "run"), plural(2, "policy", "policies")]).toEqual(["1 run", "2 runs", "1,204 runs", "2 policies"]);
    const scan = ["scan", "--file", "one.json", "--no-config"];
    expect(habaki(scan).out).toContain("stood out in this agent run. Whether the agent did its job wasn't checked.");
    const out = habaki(scan).out + habaki([...scan, "--verbose"]).out;
    expect(out).not.toMatch(/(?<![\d.,/])1 (?:\w+ )?(?:runs|sessions|calls|traces|steps|tools|cases)\b/);
  });

  it("explains a hidden tool name once, and shows it after an alias", () => {
    write("names.json", renamed(ticketRoutingCases().train, "поиск"));
    const hidden = habaki(["scan", "--file", "names.json"]).out;
    expect(hidden).toContain("redacted_tool_");
    expect(hidden.match(/Tool names shown as redacted_tool_/g)).toHaveLength(1);
    expect(hidden).not.toContain("поиск");
    write("alias.json", { version: 1, toolAliases: { "поиск": "find_ticket" } });
    const shown = habaki(["scan", "--file", "names.json", "--config", "alias.json"]).out;
    expect(shown).toContain("find_ticket");
    expect(shown).not.toContain("redacted_tool_");
    expect(habaki(["scan", "--file", "good.json"]).out).not.toContain("redacted_tool_");
  });

  it("warns on a Node.js version below 22", () => {
    expect(oldNodeWarning("20.20.2")).toContain("habaki needs Node.js 22 or newer. You have 20.20.2");
    expect(oldNodeWarning("22.0.0")).toBeUndefined();
    expect(oldNodeWarning("26.1.0")).toBeUndefined();
  });

  it("doesn't call --out required for contract", () => {
    expect(habaki(["contract", "--help"]).out).toMatch(/--out <path> +Destination \(default: contracts\.schema\.json\)\. Replaces/);
  });

  it("tells you to return the lookup's result to the model when two calls overlap", () => {
    expect(habaki(["showcase"]).out).toContain(`Fix: ${overlapFix("tickets_lookup", "tickets_route")}`);
    expect(overlapFix("a", "b")).toMatch(/both in one turn, give it the lookup's result first/);
  });

  it("opens the showcase with the agent's false replies, before any failure", () => {
    const { out } = habaki(["showcase"]);
    const at = (text: string) => { expect(out).toContain(text); return out.indexOf(text); };
    expect(at("made-up replies")).toBeLessThan(at("Done! I've sent your ticket to billing."));
    expect(at("Sorted! Billing has your ticket now.")).toBeLessThan(at("4 failures · 2 can't tell"));
    expect(at("4 failures · 2 can't tell")).toBeLessThan(at("✗ FAIL"));
  });
});

it("keeps Node's SQLite notice out of the terminal, and only that one", async () => {
  const home = file("sqlite-home");
  for (const name of [".local/share/opencode/opencode.db", ".config/Cursor/User/globalStorage/state.vscdb"]) {
    mkdirSync(path.dirname(path.join(home, name)), { recursive: true });
    const db = new DatabaseSync(path.join(home, name));
    db.exec("CREATE TABLE ItemTable (key TEXT, value TEXT)");
    db.close();
  }
  const run = habaki(["doctor"], { home });
  expect(run.out).toMatch(/✓ OpenCode/);
  if (process.platform === "linux") expect(run.out).toMatch(/✓ Cursor/);
  expect(run.err).toBe("");
});

describe("line width", () => {
  const long = "      Fix: Check for an early return after the lookup, and wait for the acknowledgement before reporting success.";

  it("wraps between words, under the text", () => {
    const lines = wrapText(long, 60).split("\n");
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(60);
    for (const line of lines.slice(1)) expect(line).toMatch(/^ {11}\S/);
    expect(lines.map(line => line.trim()).join(" ")).toBe(long.trim());
  });

  it("wraps a heading that starts with a command name", () => {
    expect(wrapText("habaki protect: Learned an offline regression test from your known-good runs", 60).split("\n")).toHaveLength(2);
  });

  it("ignores color codes when measuring, and keeps commands and rules on one line", () => {
    const color = `\x1b[31m${"word ".repeat(11).trim()}\x1b[0m`;
    expect(wrapText(color, 60)).toBe(color);
    const command = `     habaki check --contract review/contract.json --file ${"x".repeat(60)} --no-config`;
    expect(wrapText(command, 60)).toBe(command);
    expect(wrapText("─".repeat(90), 60)).toBe("─".repeat(90));
  });

  it("leaves pipes, files and very narrow windows alone", () => {
    expect(fitTerminal(long, { isTTY: false, columns: 60 })).toBe(long);
    expect(fitTerminal(long, { isTTY: true, columns: 20 })).toBe(long);
    expect(fitTerminal(long, { isTTY: true })).toBe(long);
    expect(fitTerminal(long, { isTTY: true, columns: 60 })).toContain("\n");
  });
});

it("prints the count of unreadable records after the progress line is cleared", async () => {
  write("mixed.jsonl", `${JSON.stringify(ticketRoutingCases().train[0])}\n{"hello":1}\n`);
  const seen: string[] = [];
  const spies = [
    vi.spyOn(process.stderr, "write").mockImplementation(chunk => { seen.push(String(chunk)); return true; }),
    vi.spyOn(console, "error").mockImplementation(text => { seen.push(`${text}\n`); }),
    vi.spyOn(console, "log").mockImplementation(() => {}),
  ];
  const tty = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
  Object.defineProperty(process.stderr, "isTTY", { value: true, configurable: true });
  try {
    expect(await runCli(["scan", "--file", file("mixed.jsonl"), "--no-config"])).toBe(0);
  } finally {
    if (tty) Object.defineProperty(process.stderr, "isTTY", tty);
    else Reflect.deleteProperty(process.stderr, "isTTY");
    for (const spy of spies) spy.mockRestore();
  }
  const text = seen.join("");
  expect(text).toContain("Skipped 1 record in ");
  // Whatever comes before the message on its line has been erased.
  expect(text).toMatch(/(?:^|\n|\r\x1b\[2?K|\x1b\[2K\r)Skipped 1 record/);
});
