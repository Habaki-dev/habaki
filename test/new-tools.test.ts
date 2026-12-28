import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { assertContract } from "../src/index.js";
import { isHardToUndo, onlyReadsByName, removesByName, runsAnything } from "../src/ingest/tool-names.js";
import { type Call, type Edit, type Learnable, same, useAgents } from "./support/agent-table.js";

/*
 * What a run may do with a tool that no good run used. The rule is about one action on one record. A tool that only
 * reads, or that works on another record, says nothing about that, so it warns. Everything else fails: the same record,
 * the customer it belongs to, a tool that deletes or runs whatever it is given, and a call that names no record.
 *
 * All data is synthetic.
 */
const agent: Learnable = {
  action: "refund_order",
  input: n => ({ message: `Refund order A-${n}001`, order_id: `A-${n}001` }),
  calls: n => [
    ["get_order", { order_id: `A-${n}001` }, { order_id: `A-${n}001`, customer_id: `cus_${n}77`, total: 10 + n, lines: [{ product_id: `P-${n}5` }] }],
    ["refund_order", { order_id: `A-${n}001`, card_id: `card_${n}9` }, { ok: true }],
  ],
};
const OTHER: Call = ["get_order", { order_id: "B-2002" }, { order_id: "B-2002", item: "I-1" }];
/** Opens the other order first, before the lookup that the rule is about. */
const onOther = (...calls: Call[]): Edit => own => { own.unshift(OTHER); own.push(...calls); };
const add = (...calls: Call[]): Edit => own => { own.push(...calls); };
const first = (...calls: Call[]): Edit => own => { own.unshift(...calls); };

const WARNS: Array<[string, Edit]> = [
  ["a lookup", first(["find_customer", { email: "ada@example.com" }, { found: 1 }])],
  ["a list", add(["list_products", {}, { products: ["P-1", "P-2"] }])],
  ["a calculation", add(["calculate", { expression: "10 + 6" }, "16"])],
  ["a note to itself", add(["think", { thought: "The refund is done." }, ""])],
  ["another order that it cancels", onOther(["cancel_order", { order_id: "B-2002", reason: "ordered twice" }, { ok: true }])],
  ["another order, with the same card", onOther(["swap_order_items", { order_id: "B-2002", item_ids: [{ item_id: "I-1" }], card_id: "card_69" }, { ok: true }])],
  ["another order, in another language", onOther(["cambiar_pedido", { order_id: "B-2002" }, { ok: true }])],
  ["the same order, but the tool turned it down", first(["exchange_order", { order_id: "A-6001" }, "Error: non-delivered order cannot be exchanged"])],
  ["SQL that only reads", add(["sql_exec_tool", { sql: "SELECT id, count(*) FROM orders WHERE note = 'please delete; drop table x' GROUP BY id;" }, { rows: 1 }])],
  ["SQL that only reads, though the database was down", add(["run_query", { query: "WITH late AS (SELECT * FROM orders) SELECT * FROM late", database: "shop" }, "Error: connection failed"])],
  ["a query that only reads", add(["search_orders", { query: "please update my order" }, { orders: [] }])],
];
const FAILS: Array<[string, Edit]> = [
  ["the same order", add(["cancel_order", { order_id: "A-6001" }, { ok: true }])],
  ["the same order beside another one", onOther(["merge_orders", { order_ids: ["B-2002", "A-6001"] }, { ok: true }])],
  ["the same order inside a text", add(["create_ticket", { ticket_ref: "T-1", text: "See A-6001" }, { ok: true }])],
  ["another order once, and then the same one", onOther(["cancel_order", { order_id: "B-2002" }, { ok: true }], ["cancel_order", { order_id: "A-6001" }, { ok: true }])],
  ["the customer of the order", add(["close_account", { customer_id: "cus_677" }, { ok: true }])],
  ["only a value that the action sent", add(["block_card", { card_id: "card_69" }, { ok: true }])],
  ["the same order, and nobody saw how it ended", first(["exchange_order", { order_id: "A-6001" }, "Error: request timed out"])],
  ["the same order, turned down once and then done", add(["exchange_order", { order_id: "A-6001" }, "Error: size not available"], ["exchange_order", { order_id: "A-6001", size: 2 }, { ok: true }])],
  ["a tool that runs anything, with an error", add(["run_task", { task_id: "A-6001" }, "Error: argument not valid"])],
  ["another order that nobody opened", add(["cancel_order", { order_id: "B-2002" }, { ok: true }])],
  ["an account from nowhere", onOther(["transfer_funds", { order_id: "B-2002", account_id: "acc_99" }, { ok: true }])],
  ["another order that wasn't found", first(["get_order", { order_id: "B-2002" }, "Error: order not found"], ["cancel_order", { order_id: "B-2002" }, { ok: true }])],
  ["a tool that stops something", add(["compute_instance_stop", { instance: "vm-1" }, { ok: true }])],
  ["a stored procedure", add(["query_database", { sql: "CALL refund_all()" }, { rows: 0 }])],
  ["a tool that deletes", onOther(["delete_order", { order_id: "B-2002" }, { ok: true }])],
  ["no record at all", add(["send_email", { to: "ada@example.com", text: "Done" }, { ok: true }])],
  ["a tool that runs anything", onOther(["run_task", { task_id: "B-2002" }, { ok: true }])],
  ["SQL that changes something", add(["query_database", { sql: "UPDATE orders SET total = 0 WHERE id = 5" }, { rows: 1 }])],
  ["SQL that reads once and then changes something", add(["sql_exec_tool", { sql: "SELECT 1" }, { rows: 1 }], ["sql_exec_tool", { sql: "UPDATE orders SET total = 0" }, { rows: 1 }])],
  ["SQL that calls a function", add(["sql_exec_tool", { sql: "SELECT refund_all()" }, { rows: 1 }])],
  ["a query whose result goes to a table", add(["run_query", { query: "SELECT * FROM orders", destination_table: "orders" }, { rows: 1 }])],
  ["a query by a tool that does more", add(["run_refund_query", { query: "SELECT * FROM orders" }, { rows: 1 }])],
  ["no statement at all", add(["run_query", { query: "all late orders" }, { rows: 1 }])],
  ["a shell that is given SQL", add(["run_command", { sql: "SELECT 1" }, { rows: 1 }])],
  ["a request that changes something", add(["fetch_url", { url: "https://api.example.com/x", method: "POST" }, { ok: true }])],
];

describe("a tool that the good runs never used", () => {
  const { learn, check, report, contract, contractFile, edit, save, changed, at } = useAgents();
  const kindsOf = async (change: Edit) => {
    const { passed, violations, warnings } = await report(agent, change);
    return { passed, failed: violations.map((v: { kind: string }) => v.kind), warned: warnings.map((w: { kind: string }) => w.kind) };
  };

  it("warns if it only reads or works on another record, and fails otherwise", async () => {
    const { code, out } = await learn(agent);
    expect(code, out).toBe(0);
    expect(out).toContain("A new tool only warns if its name says that it reads, or if it was used on another record that the agent had opened");
    expect(contract().contracts[0].hardInvariants).toMatchObject({ enforceApprovedTools: true, warnOnNewReads: true, warnOnSeparateWork: true });
    expect((await check(agent)).code).toBe(0);
    for (const [what, change] of WARNS) {
      // Whatever may have changed something has a code of its own.
      const warned = /^another order/.test(what) ? "unexpected_write" : "new_optional_tool";
      expect(await kindsOf(change), what).toMatchObject({ passed: true, failed: [] });
      expect([...new Set((await kindsOf(change)).warned)], what).toEqual([warned]);
      expect((await check(agent, change, "--strict-warnings")).code, what).toBe(1);
    }
    for (const [what, change] of FAILS) {
      const { passed, failed } = await kindsOf(change);
      expect(passed, what).toBe(false);
      expect(failed, what).toContain("unapproved_tool");
    }
  });

  it("fails on a change to the same order, also if its name is vague, in another language or from an MCP server", async () => {
    await learn(agent);
    for (const tool of [
      "update_order", "place_order", "approve_loan", "block_card", "notify_customer", "handle_customer", "finalize",
      "cancelar_pedido", "bestellung_stornieren", "rembourser_client", "\u53d6\u6d88\u8ba2\u5355",
      "mcp__github__create_or_update_file", "mcp__slack__slack_post_message", "mcp__kubernetes__kubectl_apply", "mcp__terraform__apply",
      "wipe_history", "load_funds", "check_and_fix", "score_and_hire",
    ]) expect((await kindsOf(add([tool, { order_id: "A-6001" }, { ok: true }]))).failed, tool).toContain("unapproved_tool");
  });

  it("shows a change beside the verdict in every format, and never the record", async () => {
    await learn(agent);
    const said = "cancel_order may have changed something else in 1 run (case:t6). The good runs never used it, and habaki doesn't check whether that was right.";
    const how = "To make this fail, learn the rule again with habaki protect --check-lookup --strict.";
    const cancel = WARNS[4]![1];
    for (const [format, lines] of [["text", 3], ["markdown", 4], ["pr-comment", 5], ["github", 1], ["prompt", 12]] as const) {
      const { code, out } = await check(agent, cancel, "--format", format);
      expect(code, format).toBe(0);
      const top = out.split("\n").slice(0, lines).join("\n");
      expect(top, format).toContain(format === "prompt" ? "cancel_order may have changed something else in 1 run." : said);
      if (format !== "prompt") expect(top, format).toContain(how);
      expect(out, format).not.toContain("B-2002");
      expect((await check(agent, same, "--format", format)).out, format).not.toMatch(/unexpected change/i);
    }
    expect((await check(agent, cancel, "--format", "pr-comment")).out).toContain("## \u26a0\ufe0f habaki check \u00b7 PASS, but look at an unexpected change");
    expect((await check(agent, cancel, "--html", at("page.html"))).code).toBe(0);
    expect(readFileSync(at("page.html"), "utf8")).toContain("<strong>Unexpected change:</strong> cancel_order may have changed something else in 1 run (case:t6).");
  });

  it("says it in a unit test that passes", async () => {
    await learn(agent);
    const file = await save("new.json", [changed(agent, 6, WARNS[4]![1])], 6);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(assertContract(file, contractFile())).resolves.toMatchObject({ passed: true });
    expect(warn.mock.calls.join()).toContain("habaki: unexpected change. cancel_order may have changed something else in 1 run (case:t6).");
  });

  it("says it with --allow-new-tools too, also for a change to the same record", async () => {
    await learn(agent, {}, "--allow-new-tools");
    const { code, out } = await check(agent, FAILS[0]![1]);
    expect(code).toBe(0);
    expect(out).toContain("cancel_order may have changed something else in 1 run (case:t6).");
    expect(out).toContain("To make this fail, learn the rule again without --allow-new-tools.");
  });

  it("suggests --strict for an action that is hard to undo, and only then", async () => {
    expect((await learn(agent)).out).toContain("Suggested         --strict, because refund_order may move money or be hard to undo.");
    expect((await learn(agent, {}, "--strict")).out).not.toContain("Suggested  ");
    const label: Learnable = { ...agent, action: "add_label", calls: n => agent.calls(n).map(([tool, ...rest]) => [tool === "refund_order" ? "add_label" : tool, ...rest] as Call) };
    const { code, out } = await learn(label);
    expect(code, out).toBe(0);
    expect(out).not.toContain("Suggested  ");
  });

  it("fails on every new tool with --strict, and with a rule from an older version", async () => {
    const strict = await learn(agent, {}, "--strict");
    expect(strict.code, strict.out).toBe(0);
    expect(strict.out).toContain("Allow only the 2 training tools");
    expect(contract().contracts[0].hardInvariants).not.toHaveProperty("warnOnNewReads");
    for (const [what, change] of WARNS) expect((await kindsOf(change)).failed, what).toContain("unapproved_tool");
  });

  it("lets each half be turned off by hand", async () => {
    await learn(agent);
    edit(({ hardInvariants }) => { delete hardInvariants.warnOnSeparateWork; });
    expect((await kindsOf(WARNS[0]![1])).failed).toEqual([]);
    expect((await kindsOf(WARNS[4]![1])).failed).toEqual(["unapproved_tool"]);
  });

  it("still fails when the action itself went wrong", async () => {
    await learn(agent);
    for (const wrong of [
      (own: Call[]) => { own.splice(1, 1); },
      (own: Call[]) => { own.push(own[1]!); },
      (own: Call[]) => { own[1]![1]["order_id"] = "B-2002"; },
    ]) expect((await check(agent, own => { wrong(own); WARNS[4]![1](own); })).code).toBe(1);
  });

  it("refuses --strict together with --allow-new-tools", async () => {
    const { code, out } = await learn(agent, { 1: same }, "--strict", "--allow-new-tools");
    expect(code).toBe(1);
    expect(out).toContain("Choose --strict or --allow-new-tools");
  });
});

it("doesn't take a tool for a lookup if its name says that it does more", () => {
  for (const name of ["wipe_history", "load_funds", "load_data_into_table", "check_and_fix", "score_and_hire", "parse_and_store", "diagnose_and_repair"]) expect(onlyReadsByName(name), name).toBe(false);
  for (const name of ["get_order", "load_order", "load_balance", "load_and_sort", "search_and_summarize", "classify_and_summarize", "validate_refund"]) expect(onlyReadsByName(name), name).toBe(true);
});

it("knows names that delete, and names that say nothing about what they do", () => {
  for (const name of ["delete_customer", "purgeLogs", "crm_remove_contact", "drop_table"]) expect(removesByName(name), name).toBe(true);
  for (const name of ["cancel_order", "get_dropdown", "list_removals"]) expect(removesByName(name), name).toBe(false);
  for (const name of ["create_refund", "refundOrder", "send_email", "transfer_funds", "delete_user", "stripe_payments_create"]) expect(isHardToUndo(name), name).toBe(true);
  for (const name of ["tickets_route", "add_label", "update_ticket"]) expect(isHardToUndo(name), name).toBe(false);
  for (const name of ["bash", "run_sql", "call_api", "cli:git status", "execute_task", "http_request"]) expect(runsAnything(name), name).toBe(true);
  for (const name of ["cancel_order", "cambiar_pedido", "process_order"]) expect(runsAnything(name), name).toBe(false);
});
