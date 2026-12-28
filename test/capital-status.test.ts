import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ScanPrivacySession } from "../src/analyze/redact.js";
import { runCli } from "../src/cli.js";
import { createTraceRecorder } from "../src/sdk/recorder.js";

/*
 * COMPLETED has the shape of a Slack ID: a C and seven or more capitals. It is a status, and a Slack ID is private.
 * All runs and IDs are invented.
 */
const WORDS = [
  "COMPLETED", "COMPLETE", "CONFIRMED", "CANCELLED", "CANCELED", "CAPTURED", "COMMITTED", "COMMENTED", "CONNECTED", "CREDITED",
  "DELIVERED", "DISPATCHED", "DEPLOYED", "DISABLED", "DEPOSITED", "TRANSFERRED", "TERMINATED", "TRIGGERED", "UPLOADED", "UNSUBSCRIBED", "WITHDRAWN", "GENERATED", "BROADCAST",
  "CANCELLING", "UNSUCCESSFUL", "UNAUTHORIZED", "DISAPPROVED", "TENTATIVE",
];
const SLACK_IDS = ["U02ABCDEF12", "C08PRIVCHAN", "T01ABCDEFGH", "W0123456789", "D07QWERTYUI", "B05ABCDEFGH", "G01ABCDEFGH", "UQWERTZUIO", "CABCDEFGH", "TXKQZWVPLM"];

let dir: string;
let output: string[];
const file = (name: string) => join(dir, name);
async function save(name: string, status: string) {
  const recorder = createTraceRecorder();
  for (let n = 1; n <= 5; n++) {
    const run = recorder.case(`t${n}`, { input: { order: `W-${n}0` } });
    run.tool("get_order", { order: `W-${n}0` }, { authorization_id: `AUTH-${n}77`, state: "OPEN" });
    run.tool("capture_payment", { authorization_id: `AUTH-${n}77` }, { id: `3C67${n}9`, status });
    run.finish({ output: "Done." });
  }
  await recorder.writeFile(file(name), { overwrite: true });
}
async function cli(...args: string[]) {
  output = [];
  const code = await runCli(args);
  return { code, text: output.join("\n") };
}
const protect = (...flags: string[]) => cli("protect", "--check-lookup", "--file", file("good.json"), "--out", file("review"), "--approve", ...flags);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "habaki-status-"));
  for (const method of ["log", "error", "warn"] as const) vi.spyOn(console, method).mockImplementation((...args) => { output.push(args.join(" ")); });
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("a status word in capitals", () => {
  it.each(WORDS)("%s gets the same answer as in small letters", async word => {
    const answers = [];
    for (const status of [word, word.toLowerCase()]) {
      await save("good.json", status);
      const fit = await cli("protect", "--check-lookup", "--diagnose", "--format", "json", "--file", file("good.json"));
      const { verdict, reason, next } = JSON.parse(fit.text);
      answers.push({ verdict, reason, flags: next.flags });
    }
    expect(answers[0]).toEqual(answers[1]);

    await save("good.json", word);
    const learned = await protect("--success-path", "$.status", "--success-equals", word);
    expect(learned.code, learned.text).toBe(0);
    expect(readFileSync(file("review/contract.json"), "utf8")).toContain(`"successEquals": "${word}"`);
    await save("later.json", "PENDING");
    const check = (name: string) => cli("check", "--contract", file("review/contract.json"), "--file", file(name), "--offline", "--no-config");
    expect((await check("good.json")).code).toBe(0);
    expect((await check("later.json")).code).toBe(1);
  });

  it("COMPLETED needs no flag at all", async () => {
    await save("good.json", "COMPLETED");
    expect((await protect()).code).toBe(0);
  });
});

describe("a real Slack ID", () => {
  it.each(SLACK_IDS)("%s stays hidden as a label, a status and a field name", id => {
    const privacy = new ScanPrivacySession();
    expect(privacy.sanitizeLabel(id, "scope")).not.toContain(id);
    expect(privacy.sanitizePathSegment(id)).not.toContain(id);
  });

  it("is refused as a status, and never printed or saved", async () => {
    await save("good.json", "CXKQZWVPLM");
    const { code, text } = await protect();
    expect(code).toBe(1);
    expect(text).toContain("a status field with the same word in every run");
    expect(text).toContain("--success-text");
    expect(text).not.toContain("CXKQZWVPLM");
    const fit = await cli("protect", "--check-lookup", "--diagnose", "--file", file("good.json"));
    expect(fit.text).toContain("needs flags (ack_text)");
    expect(fit.text).not.toContain("CXKQZWVPLM");
    expect(existsSync(file("review"))).toBe(false);
  });
});

describe("--success-equals names a value that it can't use", () => {
  it.each(["CXKQZWVPLM", "all good now", "yes"])("%s", async value => {
    await save("good.json", value);
    const { code, text } = await protect("--success-path", "$.status", "--success-equals", value);
    expect(code).toBe(1);
    expect(text).toContain(`--success-equals can't be ${JSON.stringify(value)}`);
    expect(text).toContain("--success-text");
    if (value === "yes") return;
    // The advice works.
    expect((await protect("--success-path", "$.status", "--success-text", value)).code).toBe(0);
  });

  it("doesn't repeat an address", async () => {
    await save("good.json", "ok");
    const { code, text } = await protect("--success-path", "$.status", "--success-equals", "private@example.com");
    expect(code).toBe(1);
    expect(text).toContain("--success-equals can't be that value");
    expect(text).not.toContain("private@");
  });
});
