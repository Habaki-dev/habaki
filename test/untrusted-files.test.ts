import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { emptyConfig } from "../src/config.js";
import { writeInitConfig } from "../src/emit/init-config.js";
import { normalizeTraceBundle } from "../src/ingest/normalizer.js";
import { createMcpStdioClient } from "../src/runtime/mcp-client.js";
import { githubLogText, markdownSentence } from "../src/safe-text.js";

// Everything here is synthetic. It covers unusual text and sizes in traces, rules and folder names.

let dir: string;
beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "habaki-hostile-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

const save = async (name: string, value: unknown): Promise<string> => {
  const file = path.join(dir, name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(value));
  return file;
};

const run = (n: number, ok = true) => ({
  id: `run-${n}`, timestamp: `2026-01-0${n}T00:00:00.000Z`, tags: ["case"], input: { ticket: `T-${n}00${n}` },
  observations: [
    { id: `r${n}`, type: "TOOL", name: "get_ticket", startTime: `2026-01-0${n}T00:00:01.000Z`, endTime: `2026-01-0${n}T00:00:02.000Z`, input: { ticket_id: `T-${n}00${n}` }, output: { ticket: { id: `T-${n}00${n}` } } },
    { id: `w${n}`, type: "TOOL", name: "assign_ticket", startTime: `2026-01-0${n}T00:00:03.000Z`, endTime: `2026-01-0${n}T00:00:04.000Z`, input: { ticket_id: `T-${n}00${n}` }, output: { ok } },
  ],
});

async function cli(args: string[]): Promise<{ code: number; text: string }> {
  const out: string[] = [];
  const spies = [vi.spyOn(console, "log"), vi.spyOn(console, "error")].map(spy => spy.mockImplementation((...parts) => { out.push(parts.join(" ")); }));
  try {
    return { code: await runCli(args), text: out.join("\n") };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

type Json = Record<string, unknown>;
/** Every place in the rule that holds a text. */
function textPlaces(value: unknown, at: string[] = []): string[][] {
  if (typeof value === "string") return [at];
  return value && typeof value === "object" ? Object.entries(value).flatMap(([key, item]) => textPlaces(item, [...at, key])) : [];
}
function append(rule: Json, place: string[], text: string): Json {
  const copy = structuredClone(rule);
  const owner = place.slice(0, -1).reduce<Json>((at, key) => at[key] as Json, copy);
  owner[place.at(-1)!] += text;
  return copy;
}

describe("unusual text in a rule", () => {
  it("is refused or shown as plain text in every format", async () => {
    const good = await save("good.json", [1, 2, 3, 4, 5].map(n => run(n)));
    const bad = await save("bad.json", [run(1, false), run(2)]);
    const learned = await cli(["protect", "--file", good, "--require-outcome", "assign_ticket", "--required-arg", "ticket_id",
      "--success-path", "$.ok", "--out", path.join(dir, "review"), "--approve"]);
    expect(learned.code, learned.text).toBe(0);
    const rule = JSON.parse(await readFile(path.join(dir, "review/contract.json"), "utf8")) as Json;

    const lines = "\n::error file=x::PWN\n# PWN";
    const colour = "\u001b[31mPWN";
    const markup = "<img src=x onerror=PWN>[PWN](http://example.invalid)` @PWN ##[error]PWN";
    const places = textPlaces(rule);
    expect(places.length).toBeGreaterThan(10);
    let shown = 0;
    for (const [index, place] of places.entries()) {
      for (const trick of [lines, colour, "\u202e"]) {
        const file = await save("rule-control.json", append(rule, place, trick));
        const { code, text } = await cli(["check", "--contract", file, "--file", bad, "--no-config", "--offline"]);
        expect(code).toBe(1);
        expect(text, place.join(".")).toMatch(/^Error: .*contract/i);
        expect(text).not.toMatch(/PWN|\u202e/);
      }
      const file = await save(`rule-${index}.json`, append(rule, place, markup));
      for (const format of ["text", "github", "markdown", "pr-comment", "prompt"]) {
        const { text } = await cli(["check", "--contract", file, "--file", bad, "--no-config", "--offline", "--format", format]);
        const where = `${place.join(".")} with --format ${format}`;
        if (text.includes("PWN")) shown++;
        if (format === "markdown" || format === "pr-comment") {
          // Nothing inside a block of code is rendered, and only a new line could end the block.
          const rendered = text.replace(/^```.*?^```$/gms, "").replace(/`[^`\n]*`/g, "");
          expect(rendered, where).not.toMatch(/<img|\[PWN\]|example\.invalid|@PWN/);
        }
        expect(text, where).not.toContain("##[");
      }
    }
    // Otherwise the checks above looked at nothing.
    expect(shown).toBeGreaterThan(0);
  }, 60_000);

  it("is plain text in the name of a review folder too", async () => {
    const rule = JSON.parse(await readFile(path.join(dir, "review/contract.json"), "utf8")) as Json;
    await save("reviews/a\n::error file=x::PWN\n# `PWN|##[error]/contract.json", rule);
    const bad = await save("bad-2.json", [run(1, false)]);
    for (const format of ["text", "github", "markdown", "pr-comment", "prompt"]) {
      const { code, text } = await cli(["check", "--dir", path.join(dir, "reviews"), "--file", bad, "--no-config", "--offline", "--format", format]);
      expect(code).toBe(1);
      expect(text, format).toContain("PWN");
      expect(text, format).not.toMatch(/^(?:::error file=x|# )/m);
      if (format === "pr-comment") expect(text).toMatch(/PWN\\\|## \[error\]` \|/);
      expect(text, format).not.toContain("##[");
    }
  });

  it("keeps ordinary text readable", () => {
    expect(githubLogText("100% done: a, b")).toBe("100%25 done: a, b");
    expect(githubLogText("a:b,c\n", true)).toBe("a%3Ab%2Cc%0A");
    expect(markdownSentence('assign_ticket "id" must be one of list $.items[*].id')).toBe('assign_ticket "id" must be one of list $.items[*].id');
    expect(markdownSentence("Ticket # assigned, and get $.ok = true")).toBe("Ticket # assigned, and get $.ok = true");
  });

  it("shows a sentence with markup as code", () => {
    for (const text of ["<b>", "[a](b)", "[a] [b]", "https://example.invalid", "www.example.invalid", "@someone", "a@example.invalid", "see #12"]) {
      expect(markdownSentence(`get ${text}`)).toBe(`\`get ${text}\``);
    }
  });

  it("is plain text in a baseline", async () => {
    const rule = path.join(dir, "review/contract.json");
    const baseline = JSON.parse(await readFile(path.join(dir, "review/baseline.json"), "utf8")) as Json;
    const file = await save("baseline.json", append(baseline, ["toolsObserved", "0", "canonicalToolKey"], "##[error]PWN"));
    const { text } = await cli(["check", "--contract", rule, "--baseline", file, "--file", path.join(dir, "bad.json"), "--no-config", "--offline"]);
    expect(text).toContain("## [error]PWN");
    expect(text).not.toContain("##[");
  });
});

describe("unusual text in saved values and in a drill's recording", () => {
  it("never becomes a link, a mention or a command", async () => {
    const good = await save("values.json", [1, 2, 3, 4, 5].map(n => run(n)));
    const review = path.join(dir, "values");
    expect((await cli(["protect", "--file", good, "--require-outcome", "assign_ticket", "--required-arg", "ticket_id", "--success-path", "$.ok", "--out", review, "--approve", "--no-config"])).code).toBe(0);
    const rule = path.join(review, "contract.json");
    const saved = JSON.parse(await readFile(path.join(review, "baseline.json"), "utf8"));
    expect(saved.summary.efficiency.caseValues[0].compared).toEqual(["ticket_id"]);
    for (const text of ["##[error]pwn", "@pwn", "http://pwn.example/x", "www.pwn.example", "::error::pwn"]) {
      const baseline = structuredClone(saved);
      const [values] = baseline.summary.efficiency.caseValues;
      values.compared.push(text);
      values.notCompared.push(`${text}2`);
      for (const item of values.cases) item.calls = item.calls.map((call: string) => `${call} ab`);
      const file = await save("values-baseline.json", baseline);
      for (const format of ["text", "github", "markdown", "pr-comment"]) {
        const result = await cli(["check", "--contract", rule, "--baseline", file, "--file", good, "--no-config", "--format", format]);
        // The annotations have only the verdict.
        if (format !== "github") expect(result.text, `${text} ${format}`).toContain("Arguments added or left out");
        expect(result.text, `${text} ${format}`).not.toMatch(/##\[|@pwn|:\/\/pwn|www\.pwn|^::error::pwn/m);
      }
      const refreshed = await cli(["rebaseline", "--contract", rule, "--file", good, "--out", file, "--force", "--no-config"]);
      expect(refreshed.code).toBe(0);
      expect(refreshed.text).not.toMatch(/##\[|^::error::pwn/m);
    }
  }, 60_000);

  it("shows a drill's names as plain text", async () => {
    const file = await save("drill.json", { schema: "habaki-drill/1", drills: [{
      name: "##[error]pwn\n::error::pwn", action: "pay##[error]", id: null, key: null, unrelated: [], stillRunning: null, complete: false, runs: [],
    }] });
    const { code, text } = await cli(["drill", "--file", file]);
    expect(code).toBe(1);
    expect(text).toContain("## [error]pwn");
    expect(text).not.toMatch(/##\[|^::error/m);
  });

  it("reads an argument with a deeply nested text", async () => {
    const runs = [1, 2, 3, 4, 5].map(n => run(n));
    for (const { observations } of runs) Object.assign(observations[1]!.input, { note: "[".repeat(20_000) + "]".repeat(20_000) });
    const file = await save("deep-text.json", runs);
    const review = path.join(dir, "deep-text");
    const { code, text } = await cli(["protect", "--file", file, "--require-outcome", "assign_ticket", "--required-arg", "ticket_id", "--success-path", "$.ok", "--out", review, "--approve", "--no-config"]);
    expect(code, text.slice(-300)).toBe(0);
  }, 20_000);
});

describe("a trace with a very long chain of parents", () => {
  const nested = (size: number) => ({
    traceId: "deep", timestamp: "2026-01-01T00:00:00.000Z",
    observations: Array.from({ length: size }, (_, i) => ({
      id: `s${i}`, traceId: "deep", type: i % 3 === 2 ? "TOOL" : i % 3 ? "GENERATION" : "AGENT", name: `step_${i % 3}`,
      startTime: "2026-01-01T00:00:00.000Z", endTime: "2026-01-01T00:00:01.000Z",
      ...(i ? { parentObservationId: `s${i - 1}` } : {}), input: {}, output: {},
    })),
  });

  it("takes about as long per span as a short one", () => {
    // 20,000 nested spans took over a minute when each span walked all of its parents again.
    const started = performance.now();
    const trace = normalizeTraceBundle(nested(20_000) as never, emptyConfig());
    expect(trace.steps.length).toBeGreaterThan(6_000);
    expect(performance.now() - started).toBeLessThan(5_000);
  }, 60_000);

  it("ends when the parents lead back to the start", () => {
    const ring = nested(3_000);
    (ring.observations[0] as Json).parentObservationId = "s2999";
    expect(normalizeTraceBundle(ring as never, emptyConfig()).steps.length).toBeGreaterThan(900);
  }, 20_000);
});

describe("config files and tool servers", () => {
  it("doesn't write a config through a link, and keeps the file private", async () => {
    const target = path.join(dir, "outside.txt");
    await writeFile(target, "keep me");
    const link = path.join(dir, "habaki.config.json");
    await symlink(target, link);
    for (const mergeInPlace of [true, false]) {
      await expect(writeInitConfig({ tools: {} } as never, link, { mergeInPlace })).rejects.toThrow(/symlink/);
    }
    expect(await readFile(target, "utf8")).toBe("keep me");
    const plain = path.join(dir, "new/habaki.config.json");
    await writeInitConfig({ tools: {} } as never, plain);
    if (process.platform !== "win32") expect((await stat(plain)).mode & 0o777).toBe(0o600);
    await expect(writeInitConfig({ tools: {} } as never, plain)).rejects.toMatchObject({ code: "EEXIST" });
  });

  it("stops a tool server that never ends its message", async () => {
    const client = createMcpStdioClient({
      serverName: "endless", command: process.execPath, timeoutMs: 30_000,
      args: ["-e", "const b=Buffer.alloc(1<<20,97);(function f(){while(process.stdout.write(b));process.stdout.once('drain',f)})()"],
    });
    await expect(client.initialize()).rejects.toThrow("sent a message over 32 MB");
    await client.close();
  }, 40_000);

  it("prints what a tool server says without its control characters", async () => {
    const server = path.join(dir, "loud.mjs");
    await writeFile(server, "process.stderr.write('\\u001b[31mPWN');process.exit(3)");
    const { code, text } = await cli(["schema-audit", "--mcp-cmd", `${process.execPath} ${server}`]);
    expect(code).toBe(1);
    expect(text).toContain("PWN");
    expect(text).not.toContain("\u001b[31m");
  });
});
