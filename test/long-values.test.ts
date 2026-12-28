import { expect, it } from "vitest";
import { hasExactly, holdsValue, showsValue, standsInText } from "../src/analyze/same-value.js";
import { type Call, useAgents } from "./support/agent-table.js";

/* A memo or an uploaded file can be a very long text. No regular expression may be built from it. All data is synthetic. */
const { learn, check } = useAgents();
const memo = (n: number, long: number) => `Synthetic memo ${n}. ${"All of this is made up. ".repeat(long / 24)}`;
const WHY = "Nothing that the action sends was in an earlier lookup's reply";

it("gives the same reason for a long text as for a short one, and never repeats it", async () => {
  for (const long of [240, 240_000]) {
    const { code, out } = await learn({
      action: "save_memo",
      calls: (n): Call[] => [["read_template", { kind: "memo" }, { text: "Use short sentences." }], ["save_memo", { content: memo(n, long) }, { status: "saved", id: `memo-90${n}` }]],
    });
    expect(code).toBe(1);
    expect(out).toContain(WHY);
    expect(out).not.toContain("made up");
    expect(out.length).toBeLessThan(5000);
  }
});

it("still checks an agent that sends a long text beside the ID, or copies one", async () => {
  const blob = (n: number) => `${n}`.repeat(200_000);
  const agent = {
    action: "attach_file",
    calls: (n: number): Call[] => [
      ["get_ticket", { q: memo(n, 24_000) }, { ticket_id: `TK-${n}001`, file: blob(n), text: `see ${blob(n)} there` }],
      ["attach_file", { ticket_id: `TK-${n}001`, file: blob(n) }, { ok: true }],
    ],
  };
  const { code, out } = await learn(agent);
  expect(code, out.slice(0, 2000)).toBe(0);
  expect((await check(agent)).code).toBe(0);
  expect((await check(agent, calls => { calls[1]![1].ticket_id = "TK-9001"; })).code).toBe(1);
  expect((await check(agent, calls => { calls[1]![1].file = blob(7); })).code).toBe(1);
});

it("finds a long value only on its own", () => {
  const long = "ab1".repeat(100_000);
  for (const has of [hasExactly, standsInText]) {
    expect(has(`x ${long}, y`, long)).toBe(true);
    expect(has(`x${long}`, long)).toBe(false);
    expect(has(`${long}7`, long)).toBe(false);
  }
  const words = "lamp ".repeat(9) + "z".repeat(200_000);
  for (const has of [holdsValue, showsValue]) {
    expect(has({ text: `a ${words} b` }, words)).toBe(true);
    expect(has({ text: "a chair" }, words)).toBe(false);
  }
  expect(hasExactly("abc", "")).toBe(false);
});
