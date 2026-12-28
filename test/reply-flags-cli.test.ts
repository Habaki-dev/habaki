import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFile, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTraceRecorder } from "../src/index.js";
import { emptyConfig } from "../src/config.js";
import { ReviewError, reviewWorkflow, type Choices } from "../src/protect/review.js";
import { JUDGED, REPLY_SHAPES, replyExport, replyTraces, type ReplyShape } from "./support/reply-shapes.js";

// Synthetic. The same workflow as in test/reply-shapes.test.ts, through the built command.
const cli = path.resolve(import.meta.dirname, "../dist/cli.js");
let dir: string;
beforeAll(() => { dir = mkdtempSync(path.join(tmpdir(), "habaki-reply-")); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const save = (name: string, runs: number[], reply: (n: number) => unknown) => {
  const recorder = createTraceRecorder();
  for (const n of runs) {
    const run = recorder.case(`t${n}`, { input: { message: `Give the ticket of customer ${n} to logistics` } });
    run.tool("find_ticket", { customer: `cus_${n}` }, { ticket_id: `TK-${n}41`, status: "open" });
    run.tool("assign_ticket", { ticket_id: `TK-${n}41`, assignee_id: 55 }, reply(n));
    run.finish({ output: "Done." });
  }
  writeFileSync(path.join(dir, name), JSON.stringify(recorder.toTraces()));
  return name;
};
const habaki = (...args: string[]) => {
  const run = spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, HOME: dir, USERPROFILE: dir } });
  return { code: run.status, text: run.stdout + run.stderr };
};
const check = (file: string, review: string) => habaki("check", "--file", file, "--contract", `${review}/contract.json`, "--no-config", "--offline");

describe("replies that aren't a yes or no, on the command line", () => {
  it("fails an update that changed no rows, and passes one that changed a row", () => {
    save("rows.json", [1, 2, 3, 4], () => ({ rowCount: 1 }));
    expect(habaki("protect", "--check-lookup", "--file", "rows.json", "--success-present", "$.rowCount", "--approve", "--out", "rows").code).toBe(0);
    const none = check(save("none.json", [5], () => ({ rowCount: 0 })), "rows");
    expect(none.code).toBe(1);
    expect(none.text).toContain("assign_ticket changed nothing (rowCount: 0)");
    expect(check(save("one.json", [5], () => ({ rowCount: 1 })), "rows").code).toBe(0);
  });

  it("checks a returned record with --success-arg, and without it", () => {
    save("record.json", [1, 2, 3, 4], n => ({ ticket: { id: `TK-${n}41`, status: "open", assignee_id: 55 } }));
    const old = save("old.json", [5], () => ({ ticket: { id: "TK-541", status: "open", assignee_id: 12 } }));
    const pending = save("pending.json", [5], () => ({ ticket: { id: "TK-541", status: "pending", assignee_id: 55 } }));
    for (const [out, flags] of [["alone", []], ["named", ["--success-path", "$.ticket.assignee_id", "--success-arg", "assignee_id"]]] as const) {
      expect(habaki("protect", "--check-lookup", "--file", "record.json", ...flags, "--approve", "--out", out).code).toBe(0);
      expect(check(old, out).code).toBe(1);
      expect(check(pending, out).code).toBe(0);
    }
    const wrong = habaki("protect", "--check-lookup", "--file", "record.json", "--success-path", "$.ticket.assignee_id", "--success-arg", "nope", "--approve", "--out", "wrong");
    expect(wrong.code).toBe(1);
    expect(wrong.text).toContain("doesn't have the value of nope");
  });

  it("doesn't recommend a flag as proof when nothing in the reply is about the change", () => {
    save("same.json", [1, 2, 3, 4], n => ({ ticket_id: `TK-${n}41`, status: "open" }));
    const fit = habaki("protect", "--check-lookup", "--diagnose", "--file", "same.json");
    expect(fit.code).toBe(1);
    expect(fit.text).toContain("needs flags (ack_unchanged)");
    expect(fit.text).toMatch(/Next: Have the tool return a field about the change/);
    expect(fit.text).toContain("That rule checks the call, not its result.");
  });
});

// The whole table again, with files and the built command, so that it also covers reading the export, the saved rule
// and the exit code. reply-shapes.test.ts calls the functions.
describe.concurrent("every reply shape, on the command line", () => {
  const run = (args: string[]) => new Promise<{ code: number; text: string; out: string }>(resolve => {
    execFile(process.execPath, [cli, ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, HOME: dir, USERPROFILE: dir } }, (error, stdout, stderr) =>
      resolve({ code: error ? Number(error.code) : 0, text: stdout + stderr, out: stdout }));
  });
  const flagsOf = ({ successPath, successPresent, successText, successArg, successEquals }: Partial<Choices>): string[] =>
    successPresent ? ["--success-present", successPath!]
      : [...(successPath && successPath !== "$" ? ["--success-path", successPath] : []),
        ...(successArg ? ["--success-arg", successArg] : successText ? ["--success-text", successText] : successEquals === undefined || successEquals === true ? [] : ["--success-equals", String(successEquals)])];
  /** Only the first choice that protect offers. The other test tries all of them. */
  const firstChoice = (s: ReplyShape): Partial<Choices> | undefined => {
    try {
      reviewWorkflow(replyTraces(s, [1, 2, 3].map(n => [n, s.worked(n)])), replyTraces(s, [[4, s.worked(4)]]), emptyConfig(), {}, () => {});
      return {};
    } catch (error) { if (error instanceof ReviewError) return error.alternatives[0]; throw error; }
  };

  // "$" can't be named with --success-present, because an error message is text too.
  it.each(REPLY_SHAPES.filter(s => s.name !== "a bare count").map((s, i) => [s.name, s, i] as const))("%s", async (_name, s, i) => {
    writeFileSync(path.join(dir, `good-${i}.json`), JSON.stringify(replyExport(s, [1, 2, 3, 4].map(n => [n, s.worked(n)]))));
    const choice = firstChoice(s);
    const saved = await run(["protect", "--check-lookup", "--file", `good-${i}.json`, "--approve", "--out", `rule-${i}`, ...flagsOf(choice ?? {})]);
    expect(saved.code, saved.text).toBe(s.learns === "refuses" ? 1 : 0);
    if (s.learns === "refuses") return;
    if (s.missed) expect(saved.text).toContain("an error that habaki doesn't recognize");
    const good = [s.worked(JUDGED), ...(s.alsoWorked ?? []), ...(s.missed ?? [])];
    const bad = [...(s.failed ?? []), ...(s.didNothing ?? [])];
    writeFileSync(path.join(dir, `new-${i}.json`), JSON.stringify([...good, ...bad].flatMap(reply => replyExport(s, [[JUDGED, reply]]))));
    const checked = await run(["check", "--file", `new-${i}.json`, "--contract", `rule-${i}/contract.json`, "--no-config", "--offline", "--format", "json"]);
    expect(checked.code, checked.text).toBe(bad.length ? 1 : 0);
    const cases = (JSON.parse(checked.out) as { caseDetails: Array<{ status: string }> }).caseDetails;
    expect(cases.map((c, n) => [JSON.stringify([...good, ...bad][n]), c.status === "succeeded"])).toEqual([...good.map(reply => [JSON.stringify(reply), true]), ...bad.map(reply => [JSON.stringify(reply), false])]);
  });
});
