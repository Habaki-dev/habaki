import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { createTraceRecorder } from "../src/sdk/recorder.js";

// Every ticket and address here is invented. The rule protects close_ticket, and notify_reporter gets an address from the
// same lookup. A wrong address used to be reported as "close_ticket got the wrong \"to\"".
const TICKETS = [900, 917, 934, 951, 968];
type Change = (n: number, i: number) => { id?: string; to?: string; skipClose?: boolean; remove?: boolean };

let dir: string;
let out: string[];
const file = (name: string) => path.join(dir, name);

async function save(name: string, change: Change = () => ({})) {
  const recorder = createTraceRecorder({ baseTimeIso: "2026-12-01T10:00:00.000Z" });
  TICKETS.forEach((n, i) => {
    const { id = `k${n}z`, to = `user${n}@example.com`, skipClose, remove } = change(n, i);
    const run = recorder.case(`t${i + 1}`, { input: { ticket: `T-${n}` } });
    run.tool("ticket_get", { ticket: `T-${n}` }, { ticket: { id: `k${n}z`, reporter: `user${n}@example.com` } });
    if (!skipClose) run.tool("close_ticket", { ticket_id: id }, { ok: true });
    run.tool("notify_reporter", { to }, { sent: true });
    if (remove) run.tool("delete_ticket", { ticket_id: `k${n}z` }, { ok: true });
    run.finish({ output: "Done." });
  });
  await recorder.writeFile(file(name), { overwrite: true });
}
async function cli(...args: string[]) {
  out.length = 0;
  const code = await runCli(args);
  return { code, text: out.join("\n") };
}
const check = (name: string, format: string, ...more: string[]) =>
  cli("check", "--contract", file("review/contract.json"), "--file", file(name), "--offline", "--no-config", "--format", format, ...more);

const listen = () => {
  out = [];
  vi.spyOn(console, "log").mockImplementation(line => { out.push(String(line)); });
  vi.spyOn(console, "error").mockImplementation(line => { out.push(String(line)); });
};

beforeAll(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), "habaki-second-tool-"));
  listen();
  await save("good.json");
  await save("wrong-to.json", () => ({ to: "someone.else@example.com" }));
  await save("one-wrong-to.json", (_, i) => (i === 1 ? { to: "someone.else@example.com" } : {}));
  await save("both.json", (_, i) => (i === 0 ? { id: "k1z", to: "someone.else@example.com" } : {}));
  await save("mixed.json", (_, i) => (i === 0 ? { skipClose: true } : i === 1 ? { to: "someone.else@example.com" } : {}));
  const learned = await cli("protect", "--check-lookup", "--file", file("good.json"), "--require-outcome", "close_ticket", "--approve", "--out", file("review"));
  expect(learned.code, learned.text).toBe(0);
});
beforeEach(() => { vi.restoreAllMocks(); listen(); });
afterAll(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const FORMATS = ["text", "markdown", "pr-comment", "prompt"];

describe("a second tool that gets the wrong value", () => {
  it.each(FORMATS)("is named with its field in the %s format", async format => {
    const { code, text } = await check("wrong-to.json", format);
    expect(code).toBe(1);
    expect(text).toContain("notify_reporter got the wrong \"to\"");
    // The first tool got the right ID, so nothing may blame it.
    expect(text).not.toMatch(/close_ticket got|wrong "?ticket_id/);
    expect(text).toContain("5 broke another rule");
    expect(text).not.toMatch(/example\.com|k900z/);
  });

  it("has a fix for the right tool", async () => {
    expect((await check("wrong-to.json", "text")).text).toContain("Fix: Pass $.ticket.reporter directly from ticket_get into notify_reporter.to.");
    for (const format of ["pr-comment", "prompt"]) {
      const { text } = await check("wrong-to.json", format);
      expect(text.replaceAll("`", "")).toContain("Bind notify_reporter.to directly to ticket_get's result.");
      expect(text).not.toMatch(/Bind `?close_ticket/);
    }
  });

  it("is named in the GitHub annotations, the JSON and the HTML report", async () => {
    expect((await check("wrong-to.json", "github")).text).toMatch(/::error title=[^\n]*\(notify_reporter\)::/);
    const report = JSON.parse((await check("wrong-to.json", "json")).text);
    expect(report.outcomes).toMatchObject({ succeeded: 5, failed: 0, brokeOtherRules: 5 });
    expect(report.caseDetails[0]).toMatchObject({ offendingTool: "notify_reporter", mismatchedArgs: ["to"] });
    await check("wrong-to.json", "text", "--html", file("report.html"));
    const html = readFileSync(file("report.html"), "utf8").replace(/<[^>]+>/g, "").replaceAll("&quot;", '"');
    expect(html).toContain("notify_reporter got the wrong \"to\"");
    expect(html).not.toContain("close_ticket got the wrong");
  });

  it.each(FORMATS)("is listed too when the first tool is also wrong, in the %s format", async format => {
    const { code, text } = await check("both.json", format);
    expect(code).toBe(1);
    expect(text).toContain("close_ticket got the wrong \"ticket_id\"");
    expect(text).toContain("notify_reporter got the wrong \"to\"");
  });
});

describe("a second tool whose lookup only repeats the ID it was given", () => {
  const learn = async (name: string, lookup: (n: number) => [Record<string, unknown>, Record<string, unknown>]) => {
    const recorder = createTraceRecorder({ baseTimeIso: "2026-12-01T10:00:00.000Z" });
    TICKETS.forEach((n, i) => {
      const run = recorder.case(`t${i + 1}`, { input: { ticket: `T-${n}` } });
      run.tool("ticket_get", { ticket: `T-${n}` }, { ticket_id: `k${n}z` });
      run.tool("contact_get", ...lookup(n));
      run.tool("close_ticket", { ticket_id: `k${n}z` }, { ok: true });
      run.tool("notify_reporter", { contact_id: `con-${n}` }, { sent: true });
      run.finish({ output: "Done." });
    });
    await recorder.writeFile(file(name), { overwrite: true });
    return cli("protect", "--check-lookup", "--file", file(name), "--require-outcome", "close_ticket", "--approve", "--out", file(`${name}-review`));
  };
  const LIMIT = "A made-up \"contact_id\" in notify_reporter: contact_get only repeats the one it is given";

  it("is listed under what isn't checked", async () => {
    const { code, text } = await learn("echo.json", n => [{ contact_id: `con-${n}` }, { contact_id: `con-${n}`, tier: "gold" }]);
    expect(code, text).toBe(0);
    expect(text).toContain("notify_reporter \"contact_id\" must equal contact_get $.contact_id");
    expect(text).toContain(LIMIT);
  });

  it("isn't listed when the lookup supplied the ID", async () => {
    const { code, text } = await learn("supplied.json", n => [{ ticket: `T-${n}` }, { contact_id: `con-${n}` }]);
    expect(code, text).toBe(0);
    expect(text).toContain("notify_reporter \"contact_id\" must equal contact_get $.contact_id");
    expect(text).not.toContain(LIMIT);
  });
});

describe("a run with an unexpected tool besides", () => {
  it.each(["text", "markdown", "pr-comment", "prompt", "html"])("mentions both problems, in the %s format", async format => {
    await save("id-and-tool.json", (_, i) => (i === 0 ? { id: "k1z", remove: true } : {}));
    const page = file(`${format}.html`);
    const { text } = await check("id-and-tool.json", format === "html" ? "text" : format, ...(format === "html" ? ["--html", page] : []));
    const shown = format === "html" ? readFileSync(page, "utf8").replace(/<[^>]+>/g, "").replaceAll("&quot;", '"') : text;
    expect(shown).toContain("close_ticket got the wrong \"ticket_id\"");
    expect(shown).toMatch(/Also: called an unexpected tool|unapproved_tool\W+on\W+delete_ticket/);
  });

  it("doesn't call the approved tool unexpected in the HTML report", async () => {
    await save("to-and-tool.json", (_, i) => (i === 0 ? { to: "someone.else@example.com", remove: true } : {}));
    await check("to-and-tool.json", "text", "--html", file("both.html"));
    const html = readFileSync(file("both.html"), "utf8").replace(/<[^>]+>/g, " ").replaceAll("&quot;", '"').replace(/\s+/g, " ");
    expect(html).toContain("UNEXPECTED: delete_ticket");
    expect(html).not.toContain("UNEXPECTED: notify_reporter");
    expect(html).toContain("Also: notify_reporter got the wrong \"to\"");
    // The message was sent. Nothing blocked it.
    expect(html).not.toContain("BLOCKED");
  });
});

describe("the count of a failed check", () => {
  it.each([...FORMATS, "github"])("never says 0 failed without saying what did fail, in the %s format", async format => {
    const { text } = await check("one-wrong-to.json", format);
    const counts = text.split("\n").filter(line => /\b0 failed\b/.test(line));
    expect(counts.length).toBeGreaterThan(0);
    for (const line of counts) expect(line).toContain("1 broke another rule");
  });

  it("keeps the two kinds of failure apart", async () => {
    const { text } = await check("mixed.json", "text");
    expect(text).toContain("5 eligible, 4 succeeded, 1 failed, 0 unverified, 1 broke another rule");
  });

  it.each(["text", "markdown", "pr-comment", "prompt", "github", "json"])("never calls a lookup a write, in %s", async format => {
    // An agent that opens an order without the search it always made before. Every order is invented.
    const orders = async (name: string, broken: boolean) => {
      const recorder = createTraceRecorder({ baseTimeIso: "2026-12-01T10:00:00.000Z" });
      for (const n of [1, 2, 3, 4]) {
        const run = recorder.case(`t${n}`, { input: { message: `Refund for customer ${n}` } });
        if (!broken || n !== 2) run.tool("find_orders", { q: `customer ${n}` }, { orders: [{ id: `ord_${n}a` }] });
        run.tool("get_order", { id: `ord_${n}a` }, { id: `ord_${n}a`, charge: `ch_${n}x` });
        run.tool("refund_order", { charge: `ch_${n}x` }, { ok: true });
        run.finish({ output: "Done." });
      }
      await recorder.writeFile(file(name), { overwrite: true });
    };
    await orders("orders.json", false);
    await orders("no-search.json", true);
    const rule = file(`orders-review-${format}`);
    expect((await cli("protect", "--check-lookup", "--file", file("orders.json"), "--approve", "--out", rule)).code).toBe(0);
    const args = ["check", "--contract", path.join(rule, "contract.json"), "--file", file("no-search.json"), "--offline", "--no-config"];
    const page = file(`orders-${format}.html`);
    const { code, text } = await cli(...args, "--format", format, "--html", page);
    expect(code).toBe(1);
    expect(text).toContain("get_order");
    if (["text", "github", "json"].includes(format)) {
      expect(text.replaceAll('\\"', '"')).toContain('Tool "get_order" ran without "find_orders" before it, which this rule requires.');
    }
    // The reason code and the JSON key are names that scripts use. The rule's text has none, and mocks are "external writes".
    const words = (seen: string) => seen.replace(/write_precondition_missing|"writeTool"|external writes disabled/g, "");
    expect(words(text)).not.toMatch(/\bwrite\b/i);
    expect(words(readFileSync(page, "utf8").replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, "").replace(/<[^>]*>/g, " "))).not.toMatch(/\bwrite\b/i);
  });

  it("says nothing about other rules when they all held", async () => {
    const { code, text } = await check("good.json", "text");
    expect(code).toBe(0);
    expect(text).not.toContain("broke another rule");
  });
});
