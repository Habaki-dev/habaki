import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { type Call, type Edit, same, sends, useAgents } from "./support/agent-table.js";

// Invented shop. Every agent finds the order in the list and returns one item of it.
const { at, save, run, changed, learn, contractFile } = useAgents();
const shop = {
  action: "return_item",
  input: (n: number) => ({ request: `Customer ${n} wants to return the lamp` }),
  calls: (n: number): Call[] => [
    ["get_order", { order_id: `ord_${n}00` }, { order_id: `ord_${n}00`, items: [{ item_id: `itm_${n}01`, name: "Lamp" }, { item_id: `itm_${n}02`, name: "Chair" }] }],
    ["return_item", { order_id: `ord_${n}00`, item_id: `itm_${n}01`, reason: n % 2 ? "damaged" : "unwanted", note: `Returned for customer ${n}` }, { ok: true }],
  ],
};
type Shop = typeof shop;
const otherItem = (n: number): Edit => sends(1, { item_id: `itm_${n}02` });
const good = (agent: Shop, edits: Record<number, Edit> = {}, name = "again.json") => save(name, [1, 2, 3, 4, 5].map(n => changed(agent, n, edits[n] ?? same)));
const baseline = () => `${at("rule")}/baseline.json`;
const saved = () => JSON.parse(readFileSync(baseline(), "utf8")).summary.efficiency.caseValues;
const again = async (agent: Shop, edits: Record<number, Edit> = {}, ...flags: string[]) =>
  run("check", "--contract", contractFile(), "--baseline", baseline(), "--file", await good(agent, edits), "--offline", "--no-config", "--allow-performance-drift", ...flags);

it("names a case that picks another item than its saved good run, and fails with --strict-values", async () => {
  const learned = await learn(shop);
  expect(learned.code, learned.out).toBe(0);
  expect(learned.out).toContain("Compared: return_item (item_id, order_id, reason)");
  expect(learned.out).toContain("Not compared: return_item (note)");
  expect((await again(shop)).code).toBe(0);

  const noted = await again(shop, { 3: otherItem(3) });
  expect(noted.code, noted.out).toBe(0);
  expect(noted.out).toContain("Another ID than the saved good run · case:t3: return_item (item_id).");
  expect(noted.out).not.toContain("case_values_changed");
  // A reader who sees PASS stops reading, so the pointer comes right after it.
  expect(noted.out).toMatch(/PASS[^\n]*\n! Look at 1 case that sent something else than the saved good run\. It can be right\. See "Another ID than the saved good run" below\.\n/);
  expect((await again(shop)).out).not.toContain("! Look at");
  const strictly = (...flags: string[]) => again(shop, { 3: otherItem(3) }, "--strict-values", ...flags);
  const wrong = await strictly();
  expect(wrong.code).toBe(1);
  expect(wrong.out).toContain("case_values_changed");
  expect(wrong.out).toContain("Changed values · case:t3: return_item (item_id).");
  for (const format of ["markdown", "pr-comment", "prompt"]) expect((await strictly("--format", format)).out).toContain("case:t3: return_item (item_id)");
  for (const format of ["markdown", "pr-comment"]) expect((await again(shop, { 3: otherItem(3) }, "--format", format)).out).toMatch(/Another ID than the saved good run.*case:t3: return_item \(item_id\)/);
  expect((await strictly("--html", at("check.html"))).code).toBe(1);
  expect(readFileSync(at("check.html"), "utf8")).toContain("case:t3: return_item (item_id)");
  expect((await again(shop, { 3: otherItem(3) }, "--html", at("note.html"))).code).toBe(0);
  expect(readFileSync(at("note.html"), "utf8")).toContain("case:t3: return_item (item_id)");
  const { diff, efficiency } = JSON.parse((await strictly("--format", "json")).out);
  expect(diff.efficiency.changedValues).toEqual([{ case: "case:t3", tool: "return_item", arguments: ["item_id"] }]);
  expect(efficiency?.caseValues).toBeUndefined();
});

it("lets free text, notation and optional arguments differ", async () => {
  await learn(shop);
  const passes: Record<string, Edit> = {
    note: sends(1, { note: "Another sentence" }),
    capitals: sends(1, { reason: "Damaged" }),
    "an empty argument": sends(1, { coupon: "", tags: [] }),
  };
  for (const [what, edit] of Object.entries(passes)) {
    const { code, out } = await again(shop, { 3: edit });
    expect(code, `${what}\n${out}`).toBe(0);
    expect(out, what).not.toContain("Arguments added");
  }
  for (const edit of [sends(1, { priority: "high" }), ((calls: Call[]) => { delete calls[1]![1].reason; }) as Edit]) {
    const { code, out } = await again(shop, { 3: edit });
    expect(code, out).toBe(0);
    expect(out).toContain("Arguments added or left out · case:t3: return_item (");
  }
});

it("doesn't show a key that may be somebody's name, and tells true from false", async () => {
  const split = { ...shop, calls: (n: number) => { const calls = shop.calls(n); Object.assign(calls[1]![1], { shares: { [`jane_doe_${n}`]: 1 }, notify: true }); return calls; } };
  const learned = await learn(split);
  expect(learned.code, learned.out).toBe(0);
  expect(readFileSync(baseline(), "utf8")).not.toContain("jane");
  const other = await again(split, { 3: sends(1, { shares: { john_roe: 1 } }) });
  expect(other.code).toBe(0);
  expect(other.out).toContain("return_item (shares)");
  expect(other.out).not.toContain("john");
  expect((await again(split, { 3: sends(1, { notify: false }) })).out).toContain("return_item (notify)");
});

it("compares a text that is the same in every case", async () => {
  const team = { ...shop, calls: (n: number) => { const calls = shop.calls(n); Object.assign(calls[1]![1], { team: "Tier 2 Support", shipped_at: `2026-03-0${n}T10:00:00Z` }); return calls; } };
  const learned = await learn(team);
  expect(learned.out).toContain("Not compared: return_item (note, shipped_at)");
  expect((await again(team, { 3: sends(1, { team: "Tier 1 Support" }) })).out).toContain("return_item (team)");
});

it("accepts any of several right answers, but not a mix", async () => {
  await learn(shop);
  const twice = async (name: string) => {
    const other: Edit = calls => { Object.assign(calls[1]![1], { item_id: "itm_302", reason: "unwanted" }); };
    const runs = [1, 2, 3, 4, 5].map(n => changed(shop, n, same));
    // save() numbers the cases, so the second answer for case 3 comes from a file of its own.
    const second = await save("second.json", [changed(shop, 3, other)], 3);
    const file = await save(name, runs);
    return [file, second] as const;
  };
  const [file, second] = await twice("several.json");
  const [first, extra] = [file, second].map(path => JSON.parse(readFileSync(path, "utf8")));
  writeFileSync(at("both.json"), JSON.stringify(Array.isArray(first) ? [...first, ...extra] : { ...first, traces: [...first.traces, ...extra.traces] }));
  const refreshed = await run("rebaseline", "--contract", contractFile(), "--file", at("both.json"), "--out", baseline(), "--offline", "--no-config", "--force");
  expect(refreshed.code, refreshed.out).toBe(0);
  expect(saved()[0].cases.find((item: { case: string }) => item.case === "t3").calls).toHaveLength(2);
  const flagged = async (change: Record<string, unknown>) => JSON.parse((await again(shop, { 3: sends(1, change) }, "--format", "json", "--strict-values")).out).diff.efficiency.changedValues;
  expect(await flagged({ item_id: "itm_302", reason: "unwanted" })).toBeUndefined();
  expect(await flagged({ item_id: "itm_302", reason: "damaged" })).toHaveLength(1);
});

it("accepts a new right value, alone or beside the old one", async () => {
  await learn(shop);
  copyFileSync(baseline(), at("first.json"));
  const refresh = async (...flags: string[]) =>
    run("rebaseline", "--contract", contractFile(), "--file", await good(shop, { 3: otherItem(3) }), "--out", baseline(), "--offline", "--no-config", "--force", ...flags);

  const replaced = await refresh();
  expect(replaced.code, replaced.out).toBe(0);
  expect(replaced.out).toContain("1 case is now compared with other values: case:t3: return_item (item_id)");
  expect((await again(shop, { 3: otherItem(3) }, "--strict-values")).code).toBe(0);
  expect((await again(shop, {}, "--strict-values")).code).toBe(1);

  copyFileSync(at("first.json"), baseline());
  const both = await refresh("--keep-values");
  expect(both.out).toContain("1 case may now send either value: case:t3: return_item (item_id)");
  expect((await again(shop, { 3: otherItem(3) }, "--strict-values")).code).toBe(0);
  expect((await again(shop, {}, "--strict-values")).code).toBe(0);
  expect((await again(shop, { 3: sends(1, { item_id: "itm_301", reason: "unwanted" }) }, "--strict-values")).code).toBe(1);

  // A refresh for the cost alone, with runs that happen to use one of the two answers.
  const refreshed = await refresh();
  expect(refreshed.code, refreshed.out).toBe(0);
  expect(refreshed.out).toContain("1 case had more right answers in the old baseline than in these runs.");
});

it("keeps an argument out when somebody lists it under notCompared", async () => {
  await learn(shop);
  const file = JSON.parse(readFileSync(baseline(), "utf8"));
  file.summary.efficiency.caseValues[0].notCompared.push("reason");
  writeFileSync(baseline(), JSON.stringify(file));
  expect((await again(shop, { 3: sends(1, { reason: "unwanted" }) })).code).toBe(0);
  await run("rebaseline", "--contract", contractFile(), "--file", await good(shop), "--out", baseline(), "--offline", "--no-config", "--force");
  expect(saved()[0].notCompared).toEqual(["note", "reason"]);
});

it("saves no value, and nothing that can be tried out without the input", async () => {
  await learn(shop);
  const text = readFileSync(baseline(), "utf8");
  for (const value of ["itm_", "ord_", "damaged", "unwanted", "Returned", "Customer"]) expect(text).not.toContain(value);
  const [{ cases }] = saved();
  expect(cases).toHaveLength(5);
  // Four characters fit one value in 65,536. The same value has another digest in every case and argument.
  // What isn't an ID has two, because nothing fails for it and a short list of values is easy to try out.
  expect(cases.every((item: { calls: string[] }) => /^[0-9a-f]{4} [0-9a-f]{4} [0-9a-f]{2}$/.test(item.calls[0]!))).toBe(true);
  expect(new Set(cases.map((item: { calls: string[] }) => item.calls[0]!.split(" ")[2])).size).toBe(5);
  const personal = { birth_date: "1961-03-11", email: "ann@example.test", to: "+44 7700 900123", customerName: "Ann Example", city: "Leeds", salary: 41000, customer: "Ann Example", guests: ["ann@example.test"], reply_with: "ann@example.test" };
  const private_ = { ...shop, calls: (n: number) => { const calls = shop.calls(n); Object.assign(calls[0]![2] as object, { person: personal }); Object.assign(calls[1]![1], personal); return calls; } };
  await learn(private_);
  expect(saved()[0].compared).toEqual(["item_id", "order_id", "reason"]);
  const secret = { ...shop, calls: (n: number) => { const calls = shop.calls(n); calls[1]![1].password = `hunter${n}`; return calls; } };
  await learn(secret);
  expect(saved()[0].notCompared).toContain("password");
});

it("tells another ID from another amount, date or choice", async () => {
  const pays = { ...shop, calls: (n: number) => { const calls = shop.calls(n); Object.assign(calls[1]![1], { amount: 10 + n, day: `2026-03-0${n}`, extra_ids: [`ext_${n}1`, `ext_${n}2`] }); Object.assign(calls[0]![2] as object, { total: 10 + n, day: `2026-03-0${n}`, extras: [`ext_${n}1`, `ext_${n}2`, `ext_${n}3`] }); return calls; } };
  const learned = await learn(pays);
  expect(learned.code, learned.out).toBe(0);
  const other = await again(pays, { 3: sends(1, { reason: "unwanted" }) });
  expect(other.code, other.out).toBe(0);
  expect(other.out).toContain("Other values, same IDs · case:t3: return_item (reason).");
  const strict = await again(pays, { 3: sends(1, { reason: "unwanted" }) }, "--strict-values");
  expect(strict.code).toBe(1);
  expect(strict.out).toContain("case_values_changed");
  expect((await again(pays, { 3: sends(1, { extra_ids: ["ext_31", "ext_33"] }) })).out).toContain("Another ID than the saved good run · case:t3: return_item (extra_ids[*]).");
});

it("doesn't stay silent when a case has another input", async () => {
  await learn(shop);
  const { code, out } = await again({ ...shop, input: n => ({ request: `Hello, I am customer ${n}` }) }, { 3: otherItem(3) });
  expect(code).toBe(1);
  expect(out).toContain("case_inputs_changed");
  expect(out).not.toMatch(/Changed values|Another ID than/);
});

it("says so when it can't compare", async () => {
  const silent = { ...shop, input: () => null } as unknown as Shop;
  const learned = await learn(silent);
  expect(learned.code, learned.out).toBe(0);
  expect(learned.out).toContain("Values: not saved, because the runs have no recorded input.");
  expect((await again(silent, { 3: otherItem(3) })).out).toContain("Values not compared · The saved good runs have no recorded input");

  await learn(shop);
  const file = JSON.parse(readFileSync(baseline(), "utf8"));
  delete file.summary.efficiency.caseValues;
  writeFileSync(baseline(), JSON.stringify(file));
  const old = await again(shop, { 3: otherItem(3) });
  expect(old.code, old.out).toBe(0);
  expect(old.out).toContain("Values not compared · An earlier version of habaki saved the baseline without them.");
});

it("compares in the two steps of ci.sh too", async () => {
  await learn(shop);
  const compare = async (edits: Record<number, Edit>, ...scan: string[]) => {
    await run("scan", "--contract", contractFile(), "--file", await good(shop, edits), "--out", at("report.json"), "--offline", "--no-config", ...scan);
    return run("diff", baseline(), at("report.json"), "--fail-on-regression", "--allow-performance-drift", "--strict-values");
  };
  expect((await compare({}, "--baseline", baseline())).code).toBe(0);
  const wrong = await compare({ 3: otherItem(3) }, "--baseline", baseline());
  expect(wrong.code).toBe(1);
  expect(wrong.out).toContain("case:t3: return_item (item_id)");
  expect((await compare({ 3: otherItem(3) })).out).toContain("Pass --baseline to habaki scan.");
  expect(readFileSync(`${at("rule")}/ci.sh`, "utf8")).toContain('scan_args+=(--baseline "$review/baseline.json")');
  expect(existsSync(at("report.json"))).toBe(true);
  await compare({ 3: otherItem(3) }, "--baseline", baseline());
  const noted = await run("diff", baseline(), at("report.json"), "--fail-on-regression", "--allow-performance-drift");
  expect(noted.code, noted.out).toBe(0);
  expect(noted.out).toContain("Another ID than the saved good run · case:t3: return_item (item_id)");
});

it("ignores the order of a list, but not which values belong together", async () => {
  const swap = {
    action: "swap_items",
    input: (n: number) => ({ request: `Swap both items of order ${n}` }),
    calls: (n: number): Call[] => [
      ["get_order", { order_id: `ord_${n}00` }, { order_id: `ord_${n}00`, items: [1, 2, 3, 4].map(i => ({ item_id: `itm_${n}0${i}` })) }],
      ["swap_items", { order_id: `ord_${n}00`, old_ids: [`itm_${n}01`, `itm_${n}02`], new_ids: [`itm_${n}03`, `itm_${n}04`] }, { ok: true }],
    ],
  };
  const learned = await learn(swap);
  expect(learned.code, learned.out).toBe(0);
  const pair = (olds: number[], news: number[]) => sends(1, { old_ids: olds.map(i => `itm_30${i}`), new_ids: news.map(i => `itm_30${i}`) });
  expect((await again(swap, { 3: pair([2, 1], [4, 3]) }, "--strict-values")).code).toBe(0);
  expect((await again(swap, { 3: pair([1, 2], [4, 3]) }, "--strict-values")).code).toBe(1);
});
