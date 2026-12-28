import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { readContractFile } from "../src/emit/contract.js";
import { readScanReport } from "../src/emit/report.js";
import type { RawObservation } from "../src/ingest/normalizer.js";

const tool = "mcp__slack__post_message";
let dir: string;
let output: string[];
let args: string[];
const file = (name: string) => path.join(dir, name);
const read = (name: string) => readFileSync(file(name), "utf8");
const traces = (name: string) => JSON.parse(read(name + ".json"));
const save = (name: string, data: unknown) => writeFileSync(file(name + ".json"), JSON.stringify(data));
const approve = (...flags: string[]) => runCli([...args, "--approve", ...flags]);

beforeEach(() => {
  mkdirSync(".habaki", { recursive: true });
  dir = mkdtempSync(".habaki/protect-test-");
  const demo = JSON.parse(readFileSync("examples/demo-traces.json", "utf8"))
    .filter((trace: { name: string }) => trace.name === "pr-triage-routine");
  demo.forEach((trace: { tags: string[] }, i: number) => trace.tags.push("case:t" + (i + 1)));
  save("train", demo.slice(0, 3));
  save("held", demo.slice(3));
  args = ["protect", "--file", file("train.json"), "--holdout", file("held.json"), "--out", file("review"), "--check-lookup"];
  output = [];
  vi.spyOn(console, "log").mockImplementation(line => { output.push(line); });
  vi.spyOn(console, "error").mockImplementation(line => { output.push(line); });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("protect", () => {
  it("previews the documented demo in a pipe and never treats piped input as approval", () => {
    const generated = execFileSync(process.execPath, [path.resolve("docs/protect-demo.mjs")], { cwd: dir, encoding: "utf8" }).trim();
    const input = file(generated);
    const result = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "protect", "--check-lookup",
      "--file", path.join(input, "train.json"), "--holdout", path.join(input, "holdout.json"), "--out", file("review")],
      { input: "approve\n", encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("3/3 matched \"issue_id\"");
    expect(result.stdout).toContain("3 distinct values");
    expect(result.stdout).toContain("outcome_missing");
    expect(result.stdout).toContain("Holdout 1/1 passed");
    expect(result.stdout).toContain("--approve");
    expect(existsSync(file("review"))).toBe(false);
  });

  it("saves an unverified v2 rule, a four-case baseline and a CI step without trace refs or raw data", async () => {
    const held = traces("held");
    held[0].observations.at(-1).output.comment = "PRIVATE-PAYLOAD";
    held[0].output.posted = false; // The rule checks the acknowledgement, not the final answer.
    save("held", held);
    expect(await approve()).toBe(0);
    expect(readdirSync(file("review")).sort()).toEqual(["baseline.json", "ci.sh", "contract.json"]);
    const contract = await readContractFile(file("review/contract.json"));
    expect(contract.schemaVersion).toBe(2);
    const rule = contract.contracts[0]!;
    expect(rule.selector).toMatchObject({ allTraces: true });
    expect(rule.hardInvariants.outcome).toMatchObject({ canonicalToolKey: tool, requiredArgPath: "issue_id", successPath: "$.ok" });
    expect(Object.values(rule.tools).every(t => !t.verified)).toBe(true);
    const baseline = await readScanReport(file("review/baseline.json"));
    expect(baseline.summary.tracesClosed).toBe(4);
    expect(baseline.summary.efficiency).toMatchObject({
      eligible: 4, succeeded: 4, failed: 0, unverified: 0, distinctCases: 4, pricedAttempts: 4,
    });
    expect(baseline.summary.efficiency?.usdPerCompletion).toBeCloseTo(0.4576);
    expect(baseline.clusters[0]!.traceRefs).toEqual([]);
    const ci = read("review/ci.sh");
    expect(ci).toContain("./run-evals --mock");
    expect(ci).toMatch(/habaki check .*--format markdown \|\| check=\$\?/);
    expect(ci).toMatch(/habaki scan --contract[\s\S]+habaki diff .*--fail-on-regression/);
    const artifacts = [read("review/contract.json"), read("review/baseline.json"), ci, ...output].join("\n");
    expect(artifacts).not.toMatch(/PRIVATE-PAYLOAD|11111111-1111|trace_0|case:t|ENG-4|C01TRIAGE99|acme\//);
    const check = ["check", "--offline", "--no-config", "--strict-warnings", "--format", "markdown",
      "--contract", file("review/contract.json"), "--file", file("held.json")];
    expect(await runCli(check)).toBe(0);
    held[0].observations.pop();
    save("held", held);
    expect(await runCli(check)).toBe(1);
    expect(output.at(-1)).toContain("outcome_missing");
  });

  it("fits once on training and rejects a bad holdout without learning from it", async () => {
    expect(await approve()).toBe(0);
    const held = traces("held");
    const post = held[0].observations.at(-1);
    post.output = { ok: true, success: true, info: "x".repeat(400) };
    save("held", held);
    args[6] = file("other");
    expect(await approve()).toBe(0);
    expect(JSON.parse(read("other/contract.json")).contracts).toEqual(JSON.parse(read("review/contract.json")).contracts);
    args[6] = file("bad");
    post.input.issue_id = "PRIVATE-WRONG-ID";
    save("held", held);
    expect(await approve()).toBe(1);
    expect(output.at(-1)).toMatch(/not the run that it held back.*write_precondition_uncorrelated/);
    expect(output.join(" ")).not.toContain("PRIVATE-WRONG-ID");
    post.input.issue_id = held[0].observations[1].output.issueId;
    post.output = null;
    save("held", held);
    expect(await approve()).toBe(1);
    expect(output.at(-1)).toContain("outcome_ack_unknown");
    expect(existsSync(file("bad"))).toBe(false);
  });

  it("refuses insufficient, overlapping and duplicate cases even with fresh IDs", async () => {
    const train = traces("train");
    const held = traces("held")[0];
    save("train", train.slice(1));
    expect(await approve()).toBe(1);
    save("train", train);
    save("held", []);
    expect(await approve()).toBe(1);
    for (const [change, message] of [
      [{ traceId: train[0].traceId }, "Two of the good runs have the same trace ID."],
      [{ tags: ["CASE:T1"] }, "Two of the good runs have the same case: tag."],
      [{ input: train[0].input }, "Two of the good runs have the same input."],
    ] as const) {
      const candidate = structuredClone({ ...held, ...change });
      for (const observation of candidate.observations) observation.traceId = candidate.traceId;
      save("held", [candidate]);
      expect(await approve()).toBe(1);
      expect(output.at(-1)).toContain(message);
    }
    expect(existsSync(file("review"))).toBe(false);
  });

  it("rejects a malformed case alongside a valid holdout without leaking the row", async () => {
    const held = traces("held");
    save("held", [...held, { traceId: "private-case", input: "private-data", tags: ["case:t5"], output: { posted: false } }]);
    expect(await approve()).toBe(1);
    expect(output.at(-1)).toContain("check every record");
    expect(output.join(" ")).not.toContain("private-");
    expect(existsSync(file("review"))).toBe(false);
  });

  it("resolves ambiguous acknowledgements with reviewed flags and selects cases before checking tools", async () => {
    for (const name of ["train", "held"]) {
      const cases = traces(name);
      for (const t of cases) t.observations.at(-1).output = { ok: true, success: true, receipt: { isError: false } };
      save(name, cases);
    }
    expect(await approve()).toBe(1);
    expect(output.at(-1)).toMatch(/fields in the reply could each say.*--success-path/);
    const held = traces("held");
    held.push({ traceId: "optional", input: "optional", tags: ["draft"], observations: [] });
    save("held", held);
    const edit = ["--require-outcome", tool, "--required-arg", "issue_id",
      "--success-path", "$.receipt.isError", "--success-equals", "false"];
    expect(await approve(...edit, "--all-traces")).toBe(1);
    expect(output.at(-1)).toContain("1 of 5 runs never called the tool that the other 4 acted with");
    expect(existsSync(file("review"))).toBe(false);
    expect(await approve(...edit, "--selector-tag", "PR-triage")).toBe(0);
    const rule = JSON.parse(read("review/contract.json")).contracts[0];
    const baseline = await readScanReport(file("review/baseline.json"));
    expect(baseline.summary.tracesClosed).toBe(5);
    expect(baseline.summary.efficiency).toMatchObject({ eligible: 4, succeeded: 4, pricedAttempts: 4 });
    expect(rule.selector.tagsAny).toEqual(["PR-triage"]);
    expect(rule.hardInvariants.outcome).toMatchObject({ successPath: "$.receipt.isError", successEquals: false });
  });

  it("asks when several tools have full support, and checks every argument that does", async () => {
    for (const name of ["train", "held"]) {
      const cases = traces(name);
      for (const t of cases) {
        // A lookup that replies "ok" is no candidate. A second message is.
        t.observations.at(-3).output.ok = true;
        const post = t.observations.at(-1);
        post.input.other_id = post.input.issue_id;
        t.observations.push({ ...structuredClone(post), id: `${post.id}-mail`, name: "send_email",
          startTime: "2030-01-01T00:00:00.000Z", endTime: "2030-01-01T00:00:01.000Z" });
      }
      save(name, cases);
    }
    expect(await approve()).toBe(1);
    expect(output.at(-1)).toMatch(/2 tools in these runs could be the action.*--require-outcome/);
    expect(output.at(-1)).not.toMatch(/mcp__slack__post_message|mcp__linear__get_issue|send_email|other_id|issue_id/);
    expect(await approve("--require-outcome", tool)).toBe(0);
    // Both arguments are checked, so there is nothing to ask about them.
    expect(output.join("\n")).toMatch(/other_id.*must equal/);
    const { outcome, writePreconditions } = JSON.parse(read("review/contract.json")).contracts[0].hardInvariants;
    expect(outcome.requiredArgPath).toBe("issue_id");
    expect(writePreconditions.filter((r: any) => r.writeTool === tool).map((r: any) => r.correlatedArgPath).sort()).toEqual(["issue_id", "other_id"]);
  });

  it("rejects unsafe edits and existing outputs", async () => {
    for (const flags of [["--success-path", "$.__proto__"], ["--required-arg", "items[*]"],
      ["--selector-tag", "private@example.com"], ["--selector-tag", "routine", "--all-traces"],
      ["--require-outcome", "other"], ["--required-arg", "state"]]) {
      expect(await approve(...flags)).toBe(1);
    }
    expect(output.join(" ")).not.toContain("private@example.com");
    expect(existsSync(file("review"))).toBe(false);
    mkdirSync(file("review"));
    writeFileSync(file("review/contract.json"), "preserve");
    expect(await approve()).toBe(1);
    expect(read("review/contract.json")).toBe("preserve");
    expect(readdirSync(file("review"))).toEqual(["contract.json"]);
  });

  it("keeps reviewed policy through aliases without exporting private origins or safe literals", async () => {
    const policy = {
      version: 1,
      tools: {
        [tool]: { sideEffect: "mutating", verified: true, trustedBindingArgs: ["channel_id"],
          allowedOrigins: ["https://private.example.com"] },
        mcp__linear__get_issue: { sideEffect: "read_only", verified: true },
      },
      toolAliases: { [tool]: "notify" },
      safeLiterals: ["C01TRIAGE99"],
    };
    const flags = ["--config", file("policy.json")];
    save("policy", { ...policy, safeLiterals: [] });
    expect(await approve(...flags)).toBe(1);
    expect(output.at(-1)).toContain("trusted_arg_violation");
    save("policy", policy);
    expect(await approve(...flags)).toBe(0);
    const rule = (await readContractFile(file("review/contract.json"))).contracts[0]!;
    expect(rule.tools.notify).toMatchObject({
      verified: true, sideEffect: "mutating", trustedBindingArgs: ["channel_id"], requiresAllowedOrigins: true,
    });
    expect(rule.hardInvariants.writePreconditions).toContainEqual({
      writeTool: "notify", requiredReadTool: "mcp__linear__get_issue",
    });
    expect(read("review/ci.sh")).toContain("HABAKI_POLICY");
    expect([read("review/contract.json"), read("review/baseline.json"), read("review/ci.sh"), ...output].join(" "))
      .not.toMatch(/private\.example|C01TRIAGE99|mcp__slack__post_message|policy\.json/);
  });

  it("preserves a native server's private origin policy during approval and subsequent checks", async () => {
    const flags = ["--config", file("policy.json")];
    const allowed = "https://allowed.example";
    save("policy", { version: 1, tools: {
      host_native_notify: { sideEffect: "mutating", verified: true, allowedOrigins: [allowed] },
    } });
    function update(destination: string) {
      for (const name of ["train", "held"]) {
        const cases = traces(name);
        for (const t of cases) {
          const post = t.observations.at(-1);
          post.name = "host_native_notify";
          post.metadata = { attributes: { "mcp.server.name": "host_native" } };
          post.input.url = destination;
        }
        save(name, cases);
      }
    }
    update("https://other.example");
    expect(await approve(...flags)).toBe(1);
    expect(output.at(-1)).toContain("security_finding");
    expect(existsSync(file("review"))).toBe(false);
    update(allowed);
    expect(await approve(...flags), output.join("\n")).toBe(0);
    const contract = await readContractFile(file("review/contract.json"));
    expect(contract.contracts[0]!.tools.notify?.requiresAllowedOrigins).toBe(true);
    expect(read("review/contract.json") + read("review/baseline.json")).not.toContain(allowed);
    const check = ["check", "--offline", "--file", file("held.json"), "--strict-warnings",
      "--contract", file("review/contract.json"), "--format", "markdown"];
    expect(await runCli([...check, ...flags])).toBe(0);
    expect(await runCli([...check, "--no-config"])).toBe(1);
    update("https://other.example");
    expect(await runCli([...check, ...flags])).toBe(1);
    expect(output.at(-1)).toContain("origin");
  });

  it("blocks unsafe policy strings, read-only targets and high-severity findings", async () => {
    const config = ["--config", file("policy.json")];
    save("policy", { version: 1, tools: { [tool]: { trustedBindingArgs: ["private@example.com"] } } });
    expect(await approve(...config)).toBe(1);
    expect(output.join(" ")).not.toContain("private@example.com");
    save("policy", { version: 1, tools: { [tool]: { sideEffect: "read_only", verified: true } } });
    expect(await approve(...config)).toBe(1);
    const train = traces("train");
    train[0].observations.at(-1).input.url = "http://127.0.0.1/private";
    save("train", train);
    expect(await approve()).toBe(1);
    expect(output.at(-1)).toContain("security_finding");
    expect(output.join(" ")).not.toContain("127.0.0.1");
    expect(existsSync(file("review"))).toBe(false);
  });

  it("gives distinct, leak-free guidance for unsupported, empty, and ambiguous inputs and prints check next steps", async () => {
    const customTrace = (n: number) => {
      const traceId = `private-case-${n}`;
      const observations: [RawObservation, RawObservation] = [
        { traceId, id: `a${n}`, type: "TOOL", name: "private_lookup", input: { title: `Private title ${n}` }, output: { bookId: `BOOK-${n}` },
          startTime: "2026-12-01T10:00:00Z", endTime: "2026-12-01T10:00:00.500Z" },
        { traceId, id: `b${n}`, type: "TOOL", name: "private_write", input: { private_arg: `BOOK-${n}` }, output: { ok: true },
          startTime: "2026-12-01T10:00:02Z", endTime: "2026-12-01T10:00:02.500Z" },
      ];
      return { traceId, input: { title: `Private title ${n}` }, tags: ["private-reserve", `case:t${n}`], observations };
    };
    const baseTrain = [1, 2, 3].map(customTrace);
    const baseHeld = [customTrace(4)];
    save("held", baseHeld);
    save("train", baseTrain);

    const run = async (cmd: string[]) => {
      output.length = 0;
      const code = await runCli(cmd);
      return { code, text: output.join("\n") };
    };

    // Flag & file loading mistakes
    expect((await run(["protect"])).text).toMatch(/--demo[\s\S]*--file train\.json/);
    expect((await run(["protect", "--check-lookup", "--holdout", file("held.json")])).text).toMatch(/Missing required flag: --file/);
    expect((await run(["protect", "--check-lookup", "--file", "-", "--holdout", file("held.json"), "--out", file("r")])).text).toContain("stdin");

    const missing = await run(["protect", "--check-lookup", "--file", file("PRIVATE-missing.json"), "--holdout", file("held.json"), "--out", file("r")]);
    expect(missing.code).toBe(1);
    expect(missing.text).toContain("Could not find --file");
    expect(missing.text).not.toContain("PRIVATE-missing");

    mkdirSync(file("PRIVATE-dir"));
    const dirErr = await run(["protect", "--check-lookup", "--file", file("PRIVATE-dir"), "--holdout", file("held.json"), "--out", file("r")]);
    expect(dirErr.code).toBe(1);
    expect(dirErr.text).toContain("not a directory");
    expect(dirErr.text).not.toContain("PRIVATE-dir");

    writeFileSync(file("bad.json"), "{broken");
    expect((await run(["protect", "--check-lookup", "--file", file("bad.json"), "--holdout", file("held.json"), "--out", file("r")])).text)
      .toContain("Invalid JSON or JSONL");

    save("scan-report", { schemaVersion: 1, clusters: [], toolsObserved: [] });
    expect((await run(["protect", "--check-lookup", "--file", file("scan-report.json"), "--holdout", file("held.json"), "--out", file("r")])).text)
      .toContain("not a scan report");

    save("unsupported", baseTrain.map(({ traceId, observations }) => ({ traceId, calls: observations })));
    expect((await run(["protect", "--check-lookup", "--file", file("unsupported.json"), "--holdout", file("held.json"), "--out", file("r")])).text)
      .toMatch(/Unsupported or incomplete record[\s\S]*check every record/);

    const noObsId = structuredClone(baseTrain);
    for (const t of noObsId) for (const o of t.observations) delete (o as { id?: string }).id;
    save("no-obs-id", noObsId);
    expect((await run(["protect", "--check-lookup", "--file", file("no-obs-id.json"), "--holdout", file("held.json"), "--out", file("r")])).text)
      .toContain("Incomplete observation fields");

    // Stricter ingestion errors name the problem without echoing the rejected value.
    const withBad = async (name: string, change: (t: Record<string, any>) => void, expected: RegExp) => {
      const copy = structuredClone(baseTrain);
      change(copy[0]!);
      save(name, copy);
      for (const cmd of [
        ["protect", "--file", file(name + ".json"), "--holdout", file("held.json"), "--out", file("r"), "--check-lookup"],
        ["protect", "--file", file("train.json"), "--holdout", file(name + ".json"), "--out", file("r"), "--check-lookup"],
      ]) {
        const result = await run(cmd);
        expect(result.code).toBe(1);
        expect(result.text).toMatch(expected);
        expect(result.text).toContain(cmd[2] === file(name + ".json") ? "in --file" : "in --holdout");
        expect(result.text).not.toMatch(/PRIVATE|private|protect-test/);
      }
    };
    await withBad("conflicting-id", t => { t.observations[0].traceId = "PRIVATE-other"; }, /Conflicting observation traceId/);
    await withBad("no-type", t => { delete t.observations[1].type; }, /Incomplete observation fields.*supported type/);
    await withBad("bad-type", t => { t.observations[1].type = "PRIVATE-type"; }, /Incomplete observation fields.*supported type/);
    await withBad("bad-source", t => {
      Object.assign(t, { steps: [], agentScopes: [], agentSource: "PRIVATE-source" });
    }, /Invalid normalized trace.*agentSource/);

    // Empty / insufficient / tag mismatch / workflow shape
    save("empty", []);
    expect((await run(["protect", "--check-lookup", "--file", file("empty.json"), "--holdout", file("held.json"), "--out", file("r")])).text)
      .toContain("--file has no runs in it");
    expect((await run(["protect", "--check-lookup", "--file", file("train.json"), "--holdout", file("empty.json"), "--out", file("r")])).text)
      .toContain("--holdout has no runs in it");
    expect((await run(["protect", "--check-lookup", "--file", file("train.json"), "--holdout", file("held.json"), "--out", file("r"), "--selector-tag", "PRIVATE-tag"])).text)
      .toMatch(/--selector-tag fits 0 of 3/);
    expect(output.join("\n")).not.toContain("PRIVATE-tag");

    save("no-tools", baseTrain.map(t => ({ ...t, observations: [] })));
    expect((await run(["protect", "--check-lookup", "--file", file("no-tools.json"), "--holdout", file("held.json"), "--out", file("r")])).text)
      .toContain("These runs have no tool calls");

    // Rule-inference root causes — every mistake yields a distinct, leak-free hint
    const mutate = (name: string, fn: (obs: typeof baseTrain[number]["observations"], t: typeof baseTrain[number]) => void) => {
      const copy = structuredClone(baseTrain);
      for (const t of copy) fn(t.observations, t);
      save(name, copy);
      return run(["protect", "--check-lookup", "--file", file(name + ".json"), "--holdout", file("held.json"), "--out", file("r")]);
    };

    expect((await mutate("no-lookup", obs => { obs.shift(); })).text).toContain("These runs call only one tool");
    expect((await mutate("constant", ([, b], t) => { (t.observations[0]!.output as { bookId: string }).bookId = "BOOK-1"; (b!.input as { private_arg: string }).private_arg = "BOOK-1"; })).text)
      .toContain("All of these runs act on the same record");
    expect((await mutate("from-input-only", ([a, b], t) => { (t.input as Record<string, string>).private_arg = (b!.input as { private_arg: string }).private_arg; a!.output = { found: true } as unknown as typeof a.output; })).text)
      .toContain("Everything that the action sends was in the run's input or written by the agent");
    expect((await mutate("custom-ack", ([, b]) => { b!.output = { private_receipt: { accepted: true } } as unknown as typeof b.output; })).text)
      .toMatch(/One field is true in every run[\s\S]*--success-path/);
    expect(output.join("\n")).not.toContain("private_receipt");
    expect((await mutate("negative-ack", ([, b]) => { b!.output = { private_err: false } as unknown as typeof b.output; })).text)
      .toContain("--success-equals false");
    expect(output.join("\n")).not.toContain("private_err");
    expect((await mutate("string-ack", ([, b]) => { b!.output = { ok: "true" } as unknown as typeof b.output; })).text)
      .toContain('The reply says "true" or "false" as text');
    expect((await mutate("no-ack", ([, b]) => { delete (b as { output?: unknown }).output; })).text)
      .toContain("the export has no reply to the action");
    expect((await mutate("dup-write", (obs, t) => { obs.push({ ...obs[1]!, id: `c${t.traceId}` }); })).text)
      .toContain("The action runs more than once");

    // Ambiguous private tool & receipt fields must never echo private identifiers
    const amb = await mutate("amb-private", ([, b]) => {
      b!.output = { private_receipt: { ok: true, success: true } } as unknown as typeof b.output;
    });
    expect(amb.code).toBe(1);
    expect(amb.text).toMatch(/2 fields in the reply could each say that the action worked[\s\S]*--success-path/);
    expect(amb.text).not.toMatch(/private_write|private_arg|private_receipt|private_lookup|private-case/);

    // Sensitive tool name redacted to per-scan pseudonym (target write and non-outcome helper)
    const sens = await mutate("sensitive-tool", ([, b]) => { b!.name = "secret.internal.corp/post"; });
    expect(sens.code).toBe(1);
    expect(sens.text).toContain("toolAliases");
    expect(sens.text).not.toContain("secret.internal.corp");

    const sensHelper = await mutate("sensitive-helper", (obs, t) => {
      obs.splice(1, 0, {
        id: `h${t.traceId}`,
        traceId: t.traceId,
        type: "TOOL",
        name: "https://internal.corp/audit_helper",
        input: {},
        output: { ok: true },
        startTime: "2026-12-01T10:00:01Z",
        endTime: "2026-12-01T10:00:01.500Z",
      });
    });
    expect(sensHelper.code).toBe(1);
    expect(sensHelper.text).toContain("toolAliases");
    expect(sensHelper.text).not.toContain("unapproved_tool");
    expect(sensHelper.text).not.toContain("internal.corp");

    // Scan unknown CLI flag must not echo raw sentinel flag name
    const scanBadFlag = await run(["scan", "--PRIVATE_SCAN_FLAG", "--offline", "--no-config"]);
    expect(scanBadFlag.code).toBe(1);
    expect(scanBadFlag.text).toContain("habaki scan --help");
    expect(scanBadFlag.text).not.toContain("PRIVATE_SCAN_FLAG");

    // Explicit flag mismatch diagnostics without leaking supplied values
    const badTool = await run(["protect", "--check-lookup", "--file", file("train.json"), "--holdout", file("held.json"), "--out", file("r"), "--require-outcome", "PRIVATE_TYPO"]);
    expect(badTool.text).toContain("None of these runs calls the tool");
    expect(badTool.text).not.toContain("PRIVATE_TYPO");
    const badArg = await run(["protect", "--check-lookup", "--file", file("train.json"), "--holdout", file("held.json"), "--out", file("r"), "--required-arg", "PRIVATE_ARG"]);
    expect(badArg.text).toContain("The action has no argument with");
    expect(badArg.text).not.toContain("PRIVATE_ARG");
    const invertedAck = await run(["protect", "--check-lookup", "--file", file("train.json"), "--holdout", file("held.json"), "--out", file("r"), "--success-path", "$.ok", "--success-equals", "false"]);
    expect(invertedAck.text).toContain("--success-equals true");

    // Approved run prints a direct next step to check a candidate without echoing --out
    const ok = await run(["protect", "--check-lookup", "--file", file("train.json"), "--holdout", file("held.json"), "--out", file("PRIVATE-out"), "--approve"]);
    expect(ok.code).toBe(0);
    expect(ok.text).toContain("habaki check --contract review/contract.json --baseline review/baseline.json --file candidate.jsonl --no-config");
    expect(ok.text).toContain("Commit the review folder. Don't commit the trace files");
    expect(ok.text).not.toContain("--strict-warnings");
    expect(ok.text).not.toContain("PRIVATE-out");

    // Existing --out and check error hygiene (no paths or raw inputs leaked)
    const existsErr = await run(["protect", "--check-lookup", "--file", file("train.json"), "--holdout", file("held.json"), "--out", file("PRIVATE-out"), "--approve"]);
    expect(existsErr.code).toBe(1);
    expect(existsErr.text).toContain("The folder for the rule already exists (--out");
    expect(existsErr.text).not.toContain("PRIVATE-out");

    const checkMissing = await run(["check", "--offline", "--no-config", "--contract", file("PRIVATE-out/contract.json"), "--file", file("PRIVATE-cand.json")]);
    expect(checkMissing.code).toBe(1);
    expect(checkMissing.text).toContain("Could not find --file");
    expect(checkMissing.text).not.toContain("PRIVATE-cand");

    const checkBadFmt = await run(["check", "--offline", "--no-config", "--contract", file("PRIVATE-out/contract.json"), "--file", file("held.json"), "--format", "PRIVATE-fmt"]);
    expect(checkBadFmt.code).toBe(1);
    expect(checkBadFmt.text).toContain("Invalid --format value");
    expect(checkBadFmt.text).not.toContain("PRIVATE-fmt");

    const unknownCmd = await run(["PRIVATE-cmd"]);
    expect(unknownCmd.code).toBe(1);
    expect(unknownCmd.text).toContain("Unknown command");
    expect(unknownCmd.text).not.toContain("PRIVATE-cmd");
  });
});
