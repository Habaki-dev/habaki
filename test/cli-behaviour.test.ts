import { execFile, spawnSync } from "node:child_process";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync,
  symlinkSync, writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ticketRoutingCases } from "../examples/evaluation/ticket-routing.mjs";
import { closestName } from "../src/cli-args.js";
import { CONTACT, hasContact, helpFooter } from "../src/next-steps.js";
import { writePrivateFile } from "../src/private-file.js";

const CLI = path.resolve("dist/cli.js");
const posixIt = it.skipIf(process.platform === "win32");

let dir: string;
const file = (name: string) => path.join(dir, name);
const mode = (name: string) => statSync(file(name)).mode & 0o777;
const json = (name: string) => JSON.parse(readFileSync(file(name), "utf8"));

/** Run the built CLI with an empty home and a PATH that has no browser opener. */
function habaki(args: string[], env: Record<string, string> = {}) {
  const run = spawnSync(process.execPath, [CLI, ...args], {
    cwd: dir, encoding: "utf8", timeout: 20_000,
    env: { HOME: file("home"), TMPDIR: dir, PATH: file("bin"), CI: "1", ...env },
  });
  return { code: run.status, out: run.stdout, err: run.stderr };
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "habaki-cli-")));
  mkdirSync(file("home"));
  mkdirSync(file("bin"));
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

/** An approved ticket-routing rule with a good and a bad candidate export. */
function approveTickets(): string[] {
  const cases = ticketRoutingCases();
  for (const [name, data] of Object.entries({ train: cases.train, held: cases.holdout, good: cases.repaired, bad: cases.before })) {
    writeFileSync(file(`${name}.json`), JSON.stringify({ data }));
  }
  const saved = habaki(["protect", "--check-lookup", "--file", "train.json", "--holdout", "held.json", "--selector-tag", "route-required",
    "--forbid-tag", "draft", "--out", "review", "--approve"]);
  expect(saved.code, saved.err).toBe(0);
  return ["check", "--offline", "--no-config", "--contract", "review/contract.json", "--file"];
}

describe("--open without a browser", () => {
  posixIt("keeps the real exit code and prints where the report is", () => {
    const check = approveTickets();
    for (const [args, code] of [
      [["showcase", "--open"], 0],
      [["demo", "--open"], 0],
      [[...check, "good.json", "--open"], 0],
      [[...check, "bad.json", "--open"], 1],
    ] as const) {
      const run = habaki([...args]);
      expect(run.code, args.join(" ") + run.err).toBe(code);
      const report = /Couldn't open a browser\. Open this file yourself:\n {2}(\S+\.html)/.exec(run.err)?.[1];
      expect(report && existsSync(report), run.err).toBe(true);
      expect(run.err).not.toMatch(/ENOENT|node:|at ChildProcess/);
      expect(run.out).not.toMatch(/Opened visual|opened in browser|use --open to launch/);
    }
  }, 60_000);

  posixIt("treats an opener that fails as no browser, and one that works as opened", () => {
    const opener = process.platform === "darwin" ? "open" : "xdg-open";
    const script = (body: string) => {
      writeFileSync(file(`bin/${opener}`), `#!/bin/sh\n${body}\n`);
      chmodSync(file(`bin/${opener}`), 0o755);
    };
    script("exit 3");
    expect(habaki(["showcase", "--open"]).err).toContain("Couldn't open a browser.");
    script(`echo "$1" > "${file("opened")}"`);
    const run = habaki(["showcase", "--open"]);
    expect(run.err).toBe("");
    expect(run.out).toContain("Opened visual showcase debugger: " + readFileSync(file("opened"), "utf8").trim());
  });

  posixIt("still writes a requested share card", () => {
    expect(habaki(["scan", "--file", path.resolve("examples/demo-traces.json"), "--offline", "--no-config", "--open",
      "--share-svg", "card.svg"]).code).toBe(0);
    expect(readFileSync(file("card.svg"), "utf8")).toContain("<svg");
  });
});

describe("records habaki can't read", () => {
  it("counts them in a scan instead of dropping them silently", () => {
    const traces = JSON.parse(readFileSync("examples/demo-traces.json", "utf8"));
    const list = Array.isArray(traces) ? traces : traces.traces;
    writeFileSync(file("clean.json"), JSON.stringify(list));
    writeFileSync(file("mixed.json"), JSON.stringify([...list, { note: "not a trace" }]));
    const scan = (name: string) => habaki(["scan", "--file", name, "--offline", "--no-config"]);
    expect(scan("clean.json").err).not.toContain("no supported trace format");
    const mixed = scan("mixed.json");
    expect(mixed.code).toBe(0);
    expect(mixed.err).toContain("Skipped 1 record in mixed.json that matches no supported trace format.");
  });
});

describe("help and mistyped input", () => {
  it("shows the same help for help, --help and -h, ending with where to get guides and help", () => {
    const help = habaki(["--help"]);
    expect(help.code).toBe(0);
    for (const form of ["help", "-h"]) expect(habaki([form])).toEqual(help);
    expect(help.out.trimEnd().endsWith(helpFooter().trimEnd())).toBe(true);
    // The guides line has to work offline and before the repository is public.
    expect(existsSync(/^Guides +(\S+)$/m.exec(help.out)![1]!)).toBe(true);
    expect(habaki(["help", "check"])).toEqual(habaki(["check", "--help"]));
    expect(habaki(["version"])).toEqual(habaki(["--version"]));
  });

  it("names the contact and the pilot only once there is a real address", () => {
    const names = (contact?: string) => helpFooter(contact).trim().split("\n").map(line => line.split(" ")[0]);
    expect(names("help@example.com")).toEqual(["Guides", "Help", "Pilot"]);
    expect(names("https://example.com/help")).toEqual(["Guides", "Help", "Pilot"]);
    expect(names("CONTACT_EMAIL" + "_NOT_SET")).toEqual(["Guides"]);
    // Customers never see the marker, with or without an address filled in.
    if (!hasContact()) expect(habaki(["help"]).out).not.toContain(CONTACT);
  });

  it("treats names from Object.prototype as unknown commands, and version as a command", () => {
    for (const name of ["constructor", "toString", "__proto__"]) {
      for (const args of [["help", name], [name, "--help"], [name]]) {
        expect(habaki(args), args.join(" ")).toMatchObject({ code: 1, out: "", err: expect.stringContaining("Unknown command") });
      }
    }
    expect(habaki(["version", "--json"])).toEqual(habaki(["--version"]));
  });

  it("names a mistyped command, suggests the closest one and exits 1", () => {
    for (const args of [["chek"], ["chek", "--help"], ["help", "chek"]]) {
      const run = habaki(args);
      expect(run).toMatchObject({ code: 1, out: "" });
      expect(run.err).toBe('Unknown command "chek". Did you mean "habaki check"?\nRun "habaki help" for the list, or "habaki help check" for that command.\n');
    }
    expect(habaki(["madeup", "--help"])).toEqual({
      code: 1, out: "", err: 'Unknown command "madeup". Run "habaki help" for the list.\n',
    });
  });

  it("points a bare file name to scan and protect without repeating it", () => {
    const run = habaki(["./PRIVATE-runs.json"]);
    expect(run.code).toBe(1);
    expect(run.err).toContain("habaki scan --file <file>");
    expect(run.err).not.toContain("PRIVATE");
  });

  it.each(["scan", "check", "protect", "share", "capture", "showcase", "locate", "doctor", "diff", "schema-audit", "history", "mcp"])(
    "reports an unknown or incomplete flag for %s in the same words",
    command => {
      expect(habaki([command, "--zzzz-flag"]).err)
        .toContain(`Error: Unrecognized flag "--zzzz-flag" for ${command}. Run "habaki ${command} --help" for supported options.\n`);
      const secret = habaki([command, "--sk_live_4Zq9=PRIVATE-value"]);
      expect(secret.code).toBe(1);
      expect(secret.err).toContain(`Error: Unrecognized flag for ${command}.`);
      expect(secret.err).not.toMatch(/4Zq9|PRIVATE/);
    },
  );

  it("suggests the closest flag and names one that has no value", () => {
    expect(habaki(["check", "--fil", "x"]).err).toContain('Unrecognized flag "--fil" for check. Did you mean "--file"?');
    expect(habaki(["check", "--file"]).err).toContain('The flag "--file" for check is missing its value.');
    expect(habaki(["check", "--file", "--open"]).err).toContain('The flag "--file" for check is missing its value.');
    expect(habaki(["html", "--open=yes"]).err).toContain('The flag "--open" for html does not take a value.');
    expect(habaki(["schema-audit", "--input-rate-per-1m"]).err).toContain('The flag "--input-rate-per-1m"');
  });

  it("only suggests near misses", () => {
    const names = ["check", "diff", "init", "mcp"];
    expect(closestName("chekc", names)).toBe("check");
    expect(closestName("CHECK", names)).toBe("check");
    expect(closestName("dif", names)).toBe("diff");
    for (const far of ["x", "", "banana", "a".repeat(5_000)]) expect(closestName(far, names)).toBeUndefined();
  });
});

describe("closed pipes", () => {
  posixIt("finishes quietly with the real exit code when the reader stops early", async () => {
    const check = approveTickets();
    const piped = (args: string[]) => new Promise<{ code: number; err: string }>(resolve => {
      // The reader exits at once, so the CLI always writes to a closed pipe.
      const command = `"$@" | true; exit "\${PIPESTATUS[0]}"`;
      execFile("bash", ["-c", command, "bash", process.execPath, CLI, ...args], { cwd: dir, env: { ...process.env, HOME: file("home") } },
        (error, _out, err) => resolve({ code: Number(error?.code ?? 0), err }));
    });
    expect(await piped(["--help"])).toEqual({ code: 0, err: "" });
    expect(await piped([...check, "good.json"])).toEqual({ code: 0, err: "" });
    expect(await piped([...check, "bad.json"])).toEqual({ code: 1, err: "" });
  });
});

describe("--format json with --out", () => {
  it("saves the JSON and prints one line, and prints the JSON when --out is absent", () => {
    const check = approveTickets();
    const good = habaki([...check, "good.json", "--format", "json", "--out", "after.json"]);
    expect(good).toEqual({ code: 0, out: "PASS: 3 of 3 completed. Saved JSON to after.json\n", err: "" });
    expect(json("after.json").passed).toBe(true);

    const bad = habaki([...check, "bad.json", "--format", "json", "--out", "before.json"]);
    expect(bad).toEqual({ code: 1, out: "FAIL: 1 of 3 completed, 2 failed. Saved JSON to before.json\n", err: "" });
    expect(json("before.json").outcomes).toMatchObject({ failed: 2 });

    const piped = habaki([...check, "bad.json", "--format", "json"]);
    expect({ ...JSON.parse(piped.out), generatedAt: "" }).toEqual({ ...json("before.json"), generatedAt: "" });

    writeFileSync(file("empty.json"), '{"resourceSpans":[]}');
    expect(habaki([...check, "empty.json", "--format", "json", "--out", "empty-check.json"]))
      .toEqual({ code: 1, out: "FAIL: no runs matched this rule. Saved JSON to empty-check.json\n", err: "" });

    // Text output still shows the whole result, and says where the file went.
    const text = habaki([...check, "good.json", "--out", "text.json"]);
    expect(text.out).toContain("✓ PASS");
    expect(text.err).toBe("Saved JSON to text.json\n");
  });

  it("does the same for check --dir, diff, schema-audit and compliance", () => {
    approveTickets();
    mkdirSync(file("reviews"));
    symlinkSync(file("review"), file("reviews/linked"));
    mkdirSync(file("reviews/tickets"));
    writeFileSync(file("reviews/tickets/contract.json"), readFileSync(file("review/contract.json")));
    const line = (args: string[]) => habaki([...args, "--format", "json"]);

    expect(line(["check", "--no-config", "--dir", "reviews", "--file", "bad.json", "--out", "dir.json"]))
      .toEqual({ code: 1, out: "FAIL: 0 of 1 workflows passed. Saved JSON to dir.json\n", err: "" });
    expect(json("dir.json").workflowsChecked).toBe(1);

    expect(line(["diff", "review/baseline.json", "review/baseline.json", "--out", "diff.json"]))
      .toEqual({ code: 0, out: "No regressions found. Saved JSON to diff.json\n", err: "" });
    expect(json("diff.json").regressionReasons).toEqual([]);

    const audit = line(["schema-audit", path.resolve("examples/demo-mcp-catalog.json"), "--out", "audit.json"]);
    expect(audit.out).toBe(`Grade ${json("audit.json").grade} (${json("audit.json").score}/100). Saved JSON to audit.json\n`);

    const pack = line(["compliance", "--no-config", "--report", "review/baseline.json", "--out", "pack.json"]);
    expect(pack.out).toMatch(/^\d+ controls pass, \d+ need review, \d+ fail\.\n\nWrote 1 compliance files?:\n {2}- pack\.json\n$/);
    expect(json("pack.json").readinessSummary).toBeDefined();
  });

  posixIt("keeps standard output parseable with --out /dev/stdout", () => {
    const check = approveTickets();
    const run = habaki([...check, "good.json", "--format", "json", "--out", "/dev/stdout"]);
    expect(run.code, run.err).toBe(0);
    expect(JSON.parse(run.out).passed).toBe(true);
  });
});

describe("a machine with no agent sessions", () => {
  it("says so once and suggests the showcase first", () => {
    for (const args of [["scan"], ["scan", "--local", "--offline"]]) {
      const run = habaki(args);
      expect(run.code, run.err).toBe(0);
      expect(run.out.match(/No finished agent sessions found/g)).toHaveLength(1);
      expect(run.out).not.toMatch(/No Data|habaki demo|What to Fix First|locate/);
      const steps = run.out.split("\n").filter(line => line.startsWith("  "));
      expect(steps[0]).toContain("habaki showcase");
    }
    expect(habaki(["scan", "--since", "30d"]).out).toContain("in the last 30 days");
    expect(habaki(["scan", "--since", "30d"]).out).toContain("habaki scan --since 90d");
    expect(habaki(["scan", "--match", "refund"]).out).toContain("Try again without --match");
  }, 30_000);

  it("still saves the files that were asked for", () => {
    const run = habaki(["scan", "--out", "empty.json", "--html", "empty.html"]);
    expect(run.code, run.err).toBe(0);
    expect(json("empty.json").summary.tracesClosed).toBe(0);
    expect(run.out).toContain("empty.json");
    expect(run.out).toContain("empty.html");
  });
});

/** Stands in for a user's evals: sends an OTLP trace per case, and can skip the last write. */
const EVAL_SCRIPT = `
const [cases, skipWrite] = [Number(process.env.CASES ?? 4), process.env.SKIP_WRITE];
const attr = (key, value) => ({ key, value: { stringValue: JSON.stringify(value) } });
const start = 1_790_000_000_000n * 1_000_000n;
const spans = [];
for (let n = 1; n <= cases; n++) {
  const traceId = String(n).padStart(32, "0");
  const at = start + BigInt(n) * 10_000_000_000n;
  const span = (id, parent, name, from, to, attributes) => spans.push({ traceId, spanId: id + n, parentSpanId: parent, name,
    startTimeUnixNano: String(at + from * 1_000_000n), endTimeUnixNano: String(at + to * 1_000_000n), attributes });
  const tool = (id, name, from, to, args, result) => span(id, "root" + n, "execute_tool " + name, from, to, [
    { key: "gen_ai.operation.name", value: { stringValue: "execute_tool" } },
    { key: "gen_ai.tool.name", value: { stringValue: name } },
    attr("gen_ai.tool.call.arguments", args), attr("gen_ai.tool.call.result", result)]);
  span("root" + n, undefined, "refund", 0n, 500n, [attr("input.value", { order: "O-" + n }), attr("output.value", { done: true }),
    { key: "tag.tags", value: { arrayValue: { values: [{ stringValue: "case:t" + n }] } } }]);
  tool("read", "orders_lookup", 50n, 150n, { order: "O-" + n }, { charge_id: "ch_" + n + "a7" });
  if (!(skipWrite && n === cases)) {
    tool("write", "refunds_create", 200n, skipWrite ? 1200n : 350n, { charge_id: "ch_" + n + "a7" }, { ok: true });
  }
}
await fetch(process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, { method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans }] }] }) });
`;

describe("first run", () => {
  /** Run bare "habaki" as if in a terminal, answering each menu question in turn. */
  function terminal(answers: string[]) {
    const run = spawnSync(process.execPath, ["--input-type=module", "--eval", `
      import { PassThrough } from "node:stream";
      const input = new PassThrough();
      Object.defineProperty(process, "stdin", { value: input });
      for (const stream of [input, process.stdout]) Object.defineProperty(stream, "isTTY", { value: true });
      const answers = ${JSON.stringify(answers)};
      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = (text, ...rest) => {
        if (/(?:Choice|Agent|sessions path|catalog JSON path) .*: $/.test(String(text))) setTimeout(() => input.write((answers.shift() ?? "q") + "\\n"));
        return write(text, ...rest);
      };
      const { runCli } = await import(${JSON.stringify(pathToFileURL(CLI).href)});
      process.exitCode = await runCli([]);
      input.end();
    `], { cwd: dir, encoding: "utf8", timeout: 20_000, env: { HOME: file("home"), TMPDIR: dir, PATH: file("bin"), NO_COLOR: "1" } });
    return { code: run.status, out: run.stdout, err: run.stderr };
  }

  it("explains habaki in under 30 lines, with the showcase as the first command, and never says No Data", () => {
    const run = habaki([]);
    expect(run.code, run.err).toBe(0);
    expect(run.out).not.toMatch(/No Data|habaki demo/);
    expect(run.out.trimEnd().split("\n").length).toBeLessThanOrEqual(30);
    expect(/\bhabaki [a-z-]+(?= |$)/gm.exec(run.out.slice(run.out.indexOf("See it catch")))![0]).toBe("habaki showcase");
    expect(run.out).toContain("It found none from the last 14 days.");
    // Nothing to open, so no browser is tried.
    expect(habaki(["--open"])).toMatchObject({ code: 0, out: run.out });
  });

  it("runs the showcase on Enter and ends with the steps for the user's own agent", () => {
    const run = terminal([""]);
    expect(run.code, run.err).toBe(0);
    expect(run.out).toContain("[1] Watch habaki catch four broken runs");
    expect(run.out).toMatch(/4 failed, 2 can't tell/);
    expect(run.out.match(/What would you like to do\?/g)).toHaveLength(1);
    expect(run.out.trimEnd().split("\n").at(-1)).toBe("See these runs as a timeline: habaki showcase --open");
  });

  it("offers doctor and the sample report, and returns to the menu after a short answer", () => {
    const run = terminal(["3", "9", "5"]);
    expect(run.code, run.err).toBe(0);
    expect(run.out).toContain("Local Environment Check");
    expect(run.out).toContain('Unknown option "9". Choose 1 to 5, or q.');
    expect(run.out).toContain("Sample session report");
    expect(run.err).toContain("Couldn't open a browser.");
  });

  it("keeps the menu open after an unknown agent or a mistyped path", () => {
    const run = terminal(["2", "bogus", "2", "claude", "/no/such/folder", "4", "/no/such/catalog.json", "q"]);
    expect(run.code, run.err).toBe(0);
    expect(run.out).toContain("habaki doesn't know that agent. Pick one from the list.");
    expect(run.err.match(/^Error: /gm)).toHaveLength(2);
    expect(run.err).not.toContain("Unrecognized flag");
    expect(run.out.match(/What would you like to do\?/g)).toHaveLength(4);
  });

  posixIt("prints steps that work in order, from the first recording to a caught bug", () => {
    writeFileSync(file("eval.mjs"), EVAL_SCRIPT);
    writeFileSync(file("bin/npm"), `#!/bin/sh\nexec "${process.execPath}" "${file("eval.mjs")}"\n`);
    writeFileSync(file("bin/habaki"), `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`);
    for (const name of ["npm", "habaki"]) chmodSync(file(`bin/${name}`), 0o755);
    const sh = (command: string, env: Record<string, string> = {}) => {
      const run = spawnSync("/bin/sh", ["-c", command], { cwd: dir, encoding: "utf8", env: { HOME: file("home"), PATH: file("bin"), TMPDIR: dir, ...env } });
      return { code: run.status, out: run.stdout, err: run.stderr };
    };
    const commands = habaki(["showcase"]).out.split("Set it up for your own agent")[1]!
      .split("\n").map(line => line.trim()).filter(line => line.startsWith("habaki "));
    const [recordGood, protect, recordCandidate, check] = commands;
    expect(commands).toHaveLength(4);
    // The help text gives the same route.
    for (const command of commands) expect(habaki(["--help"]).out).toContain(`\n  ${command}\n`);

    const good = sh(recordGood!);
    expect(good.code, good.err).toBe(0);
    expect(good.err).toContain(`  Next: ${protect}\n`);

    // Outside a terminal the review needs --approve in place of typing "y".
    const saved = sh(`${protect} --approve`);
    expect(saved.code, saved.err).toBe(0);
    expect(saved.out).toContain("record the same 4 cases again");
    expect(saved.out).toContain(`     ${recordCandidate}\n     ${check}\n`);

    // A slower run that is otherwise fine must pass.
    const same = sh(`${recordCandidate} && ${check}`);
    expect(same.code, same.out + same.err).toBe(0);
    expect(same.err).toContain(`  Next: ${check}\n`);

    const broken = sh(`${recordCandidate!.replace(" -- ", " --force -- ")} && ${check}`, { SKIP_WRITE: "1" });
    expect(broken.code).toBe(1);
    expect(broken.out).toContain("Stopped before refunds_create");
  }, 60_000);

  posixIt("says what to do after each kind of recording", () => {
    writeFileSync(file("eval.mjs"), EVAL_SCRIPT);
    const record = (code: string, env: Record<string, string> = {}) =>
      habaki(["capture", "--force", "--out", "runs.jsonl", "--", process.execPath, ...(code ? ["-e", code] : [file("eval.mjs")])], env);

    expect(record("", { CASES: "3" }).err).toContain("Next: record at least 4 good runs. You have 3. habaki learns from 3 and tests the rule on 1.");
    const none = record("0");
    expect(none.code).toBe(0);
    expect(none.err).toContain("No traces arrived.");
    expect(existsSync(/Find your setup: (.+)/.exec(none.err)![1]!)).toBe(true);
    const failed = record("process.exit(254)");
    expect(failed.code).toBe(254);
    expect(failed.err).toContain("Your command exited 254 before any traces arrived. Fix that first, then record again.");
    expect(failed.err).not.toContain("Usual reasons");

    mkdirSync(file("review"));
    writeFileSync(file("review/contract.json"), "{}");
    const small = record("", { CASES: "1" });
    expect(small.err).toContain("Next: habaki check --file runs.jsonl\n");
    writeFileSync(file("review/baseline.json"), "{}");
    expect(record("").err).toContain("Next: habaki check --file runs.jsonl\n");
  }, 30_000);

  it("explains a missing trace file without repeating its name", () => {
    writeFileSync(file("contract.json"), "{}");
    for (const args of [["protect", "--check-lookup", "--out", "r"], ["scan"]]) {
      const run = habaki([...args, "--file", "PRIVATE-runs.json"]);
      expect(run.code).toBe(1);
      expect(run.err).toContain("Could not find --file. Check the path, or make the file first.\nRecord one with: habaki capture");
      expect(run.err).not.toContain("PRIVATE");
    }
  });

  it("asks for help only on an unsupported diagnosis, and never prints names from the traces there", () => {
    const cases = ticketRoutingCases();
    const readOnly = structuredClone(cases.train) as Array<{ observations: unknown[] }>;
    for (const bundle of readOnly) bundle.observations = bundle.observations.slice(0, 2);
    writeFileSync(file("chat.json"), JSON.stringify({ data: readOnly }));
    writeFileSync(file("good.json"), JSON.stringify({ data: [...cases.train, ...cases.holdout] }));
    const contact = /Think it should fit\? Send this checklist to/;
    const bad = habaki(["protect", "--check-lookup", "--diagnose", "--file", "chat.json"]);
    expect(bad.out).toContain("Verdict: unsupported");
    expect(contact.test(bad.out)).toBe(hasContact());
    expect(bad.out).not.toContain("CONTACT_EMAIL" + "_NOT_SET");
    expect(bad.out).not.toMatch(/tickets_|TK-|WEB-|case:t/);
    expect(habaki(["protect", "--check-lookup", "--diagnose", "--file", "good.json", "--selector-tag", "route-required"]).out).not.toMatch(contact);
    expect(habaki(["protect", "--check-lookup", "--diagnose", "--file", "chat.json", "--format", "json"]).out).not.toContain("Think it should fit");
  });
});

describe("saved reports are private", () => {
  posixIt("writes every JSON, Markdown and HTML output 0600, replaces old files and refuses symlinks", () => {
    approveTickets();
    const catalog = path.resolve("examples/demo-mcp-catalog.json");
    const outputs: Array<[string, string[]]> = [
      ["scan.json", ["scan", "--file", "good.json", "--no-config", "--out"]],
      ["scan.html", ["scan", "--file", "good.json", "--no-config", "--html"]],
      ["report.html", ["html", "--report", "review/baseline.json", "--out"]],
      ["contract.json", ["contract", "--no-config", "--report", "review/baseline.json", "--out"]],
      ["diff.md", ["diff", "review/baseline.json", "review/baseline.json", "--format", "markdown", "--out"]],
      ["audit.json", ["schema-audit", catalog, "--out"]],
      ["audit.md", ["schema-audit", catalog, "--out"]],
      ["pack.md", ["compliance", "--no-config", "--report", "review/baseline.json", "--format", "md", "--out"]],
      ["check.json", ["check", "--no-config", "--contract", "review/contract.json", "--file", "good.json", "--out"]],
    ];
    writeFileSync(file("victim"), "KEEP");
    for (const [name, args] of outputs) {
      const first = habaki([...args, name]);
      expect(first.code, name + first.err).toBe(0);
      expect(mode(name), name).toBe(0o600);

      writeFileSync(file(name), "OLD");
      chmodSync(file(name), 0o644);
      expect(habaki([...args, name]).code, name).toBe(0);
      expect(readFileSync(file(name), "utf8"), name).not.toBe("OLD");
      expect(mode(name), name).toBe(0o600);

      rmSync(file(name));
      symlinkSync(file("victim"), file(name));
      const refused = habaki([...args, name]);
      expect(refused.code, name).toBe(1);
      expect(refused.err, name).toMatch(/symlink/i);
    }
    expect(readFileSync(file("victim"), "utf8")).toBe("KEEP");
    expect(readdirSync(dir).filter(name => name.endsWith(".tmp"))).toEqual([]);
  }, 60_000);

  posixIt("writes in place when the folder is read-only, and names a folder given as a file", async () => {
    mkdirSync(file("locked"));
    writeFileSync(file("locked/report.json"), "OLD, and longer than the new content");
    chmodSync(file("locked"), 0o500);
    try {
      await writePrivateFile(file("locked/report.json"), "NEW");
    } finally {
      chmodSync(file("locked"), 0o700);
    }
    expect(readFileSync(file("locked/report.json"), "utf8")).toBe("NEW");
    expect(readdirSync(file("locked"))).toEqual(["report.json"]);

    await expect(writePrivateFile(file("home"), "x")).rejects.toMatchObject({ code: "EISDIR" });
    await expect(writePrivateFile(file("locked/report.json"), "x", { overwrite: false })).rejects.toMatchObject({ code: "EEXIST" });
    await writePrivateFile("/dev/null", "x");
  });
});

it("only suggests --force for --html when a file is in the way", () => {
  const check = approveTickets();
  writeFileSync(file("old.html"), "OLD");
  for (const args of [["showcase"], [...check, "good.json"]]) {
    expect(habaki([...args, "--html", "old.html"]).err).toContain("pass --force to overwrite");
    // A folder that can't be made stands in for one that can't be written, which root always can.
    const blocked = habaki([...args, "--html", "good.json/sub/new.html"]);
    expect(blocked.code).toBe(1);
    expect(blocked.err).toContain("Could not write --html file. Check directory permissions and try again.");
  }
});

describe("wording", () => {
  const sources = (folder: string): string[] => readdirSync(folder, { withFileTypes: true })
    .flatMap(entry => entry.isDirectory() ? sources(path.join(folder, entry.name)) : path.join(folder, entry.name));

  it("never calls the failures silent HTTP 200s", () => {
    for (const source of sources("src")) expect(readFileSync(source, "utf8"), source).not.toMatch(/HTTP[- ]200\b/i);
  });

  it("gives the same counts in the showcase as in its result: 4 failures and 2 can't tell", () => {
    const { out } = habaki(["showcase"]);
    expect(out).toContain("4 failures · 2 can't tell · 1 clean pass · 1 draft guard");
    expect(out).toContain("(4 failures, 2 can't tell, 1 clean pass, 1 draft guard)");
    expect(out).toMatch(/4 failed, 2 can't tell/);
    expect(habaki(["showcase", "--help"]).out).toMatch(/4 failures[\s\S]+2 that habaki can't tell/);
  });
});
