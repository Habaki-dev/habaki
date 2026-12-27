import { emptyConfig } from "../../src/config.js";
import { normalizeTraceBundle } from "../../src/ingest/normalizer.js";
import type { NormalizedTrace } from "../../src/ir/trace.js";
import { createTraceRecorder } from "../../src/sdk/recorder.js";

/**
 * The common ways a tool replies to an action, and what habaki should make of each. The agent looks a ticket up and
 * gives it to assignee 55. All data is made up. test/reply-shapes.test.ts runs every row, and docs/reference/contract.md
 * says the same in words.
 *
 * - learns "alone": protect finds the rule without a question.
 * - learns "asks": protect offers choices, and `rule` is the first one. `unproven` means that no choice shows whether
 *   the action worked, which habaki has to say.
 * - learns "refuses": nothing in the reply can prove success, so no rule is saved.
 */
export interface ReplyShape {
  name: string;
  /** What the lookup returns besides the ticket's ID. */
  before?: (n: number) => Record<string, unknown>;
  /** The reply when the action worked. */
  worked: (n: number) => unknown;
  learns: "alone" | "asks" | "refuses";
  rule?: string;
  unproven?: true;
  /** Replies of other runs that worked too. They must pass. */
  alsoWorked?: unknown[];
  /** The action failed, or did nothing. These must not pass. */
  failed?: unknown[];
  didNothing?: unknown[];
  /** The action failed or isn't done yet, and habaki can't see it. These pass, and the preview has to say that they can. */
  missed?: unknown[];
}

export const ticket = (n: number) => `TK-${n}41`;
/** The run that the check judges. Training uses runs 1 to 4. */
export const JUDGED = 5;
const id = ticket(JUDGED);

export const REPLY_SHAPES: ReplyShape[] = [
  // A true or false field
  { name: "a success flag", worked: () => ({ ok: true }), learns: "alone", rule: "$.ok = true",
    alsoWorked: [{ ok: true, error: null }, { ok: true, error: "" }, { ok: true, errors: [] }, { ok: true, error: "none" }, { ok: true, status: "pending" },
      { ok: true, errorCode: "0" }, { ok: true, errors: 0, failed: [] }, { ok: true, isError: false, partial: false, dry_run: false }, { ok: true, exit_code: 0 }, { ok: true, code: "SAVE20" }, { ok: true, results: [{ id: 1, ok: true }] },
      { ok: true, status: "partially_refunded" }, { ok: true, data: { id: 7, status: "failed", failure_reason: "an old one" } }, { ok: true, tickets: [{ id: 7, error: "an old one" }] }, { ok: true, last_error: "an old one" }],
    failed: [{ ok: false }, { ok: false, error: "locked" }, {}, null, "Error: locked", { ok: true, error: "ticket locked" }, { ok: true, errors: [{ message: "locked" }] }, { ok: true, status: "failed" },
      { ok: true, success: false }, { ok: true, result: { ok: false } }, { ok: true, is_error: true }, { ok: true, err: "locked" }, { ok: true, failure_reason: "locked" }, { ok: true, errcode: 40001 }, { ok: true, code: 403 }, { ok: true, exit_code: 1 }, { ok: true, status: "error: locked" }, { ok: true, data: { status: "failed" } },
      { ok: true, status: "partial_success" }, { ok: true, partial: true }, { ok: true, succeeded: 2, failed: 1 }, { ok: true, failed_ids: ["TK-9"] }, { ok: true, results: [{ id: 1, ok: true }, { id: 2, ok: false }] }, { ok: true, error: "チケットがロックされています" }],
    didNothing: [{ ok: true, rowCount: 0 }, { ok: true, updated: 0 }, { ok: true, changed: false }, { ok: true, dry_run: true }],
    missed: [{ ok: true, status: "queued" }, { ok: true, status: "pending_approval" }, { ok: true, estado: "fallido" }, { ok: true, status: "fehlgeschlagen" }, { ok: true, warning: "assignee not found" }] },
  { name: "a success flag around the data", worked: n => ({ success: true, data: { ticket_id: ticket(n) } }), learns: "alone", rule: "$.success = true",
    failed: [{ success: false, data: null }, { success: true, data: { error: "ticket locked" } }], didNothing: [{ success: true, data: { modified: 0 } }] },
  { name: "the same flag in the lookup", before: () => ({ ok: true }), worked: n => ({ ok: true, ticket_id: ticket(n) }), learns: "alone", rule: "$.ok = true",
    failed: [{ ok: false, ticket_id: id }] },
  { name: "a flag with its own name", worked: () => ({ assigned: true }), learns: "asks", rule: "$.assigned = true",
    failed: [{ assigned: false }, { error: "locked" }, { assigned: true, error: "locked" }] },
  { name: "a flag that is false on success", worked: n => ({ isError: false, ref: `ref_${n}x` }), learns: "asks", rule: "$.isError = false",
    failed: [{ isError: true, ref: "ref_5x" }] },
  { name: "a flag as text", worked: () => ({ ok: "true" }), learns: "refuses" },
  { name: "a GraphQL mutation", worked: () => ({ data: { ticketUpdate: { success: true } } }), learns: "alone", rule: "$.data.ticketUpdate.success = true",
    failed: [{ data: { ticketUpdate: null }, errors: [{ message: "denied" }] }, { data: { ticketUpdate: { success: true } }, errors: [{ message: "denied" }] }] },

  { name: "a GraphQL mutation with its own errors", worked: n => ({ data: { ticketUpdate: { ticket: { id: ticket(n), url: `https://desk.example.com/${n}x` }, userErrors: [] } } }), learns: "asks", rule: "non-empty $.data.ticketUpdate.ticket.url",
    failed: [{ data: { ticketUpdate: { ticket: { id, url: "https://desk.example.com/5x" }, userErrors: [{ message: "locked" }] } } }] },

  // A status word
  { name: "a status that every tool returns", before: () => ({ status: "success" }), worked: () => ({ status: "success" }), learns: "alone", rule: '$.status = "success"',
    failed: [{ status: "error", message: "locked" }, { status: "fail" }], didNothing: [{ status: "success", rows_affected: 0 }] },
  { name: "the status of a new record", before: () => ({ status: "succeeded" }), worked: n => ({ id: `re_${n}k`, ticket_id: ticket(n), status: "succeeded" }), learns: "alone", rule: '$.status = "succeeded"',
    failed: [{ id: "re_5k", status: "failed" }, { id: "re_5k", status: "pending" }] },
  { name: "a status that the action changed", before: () => ({ status: "open" }), worked: n => ({ ticket_id: ticket(n), status: "resolved" }), learns: "alone", rule: '$.status = "resolved"',
    didNothing: [{ ticket_id: id, status: "open" }] },
  { name: "a status word that habaki doesn't know", worked: () => ({ status: "confirmed" }), learns: "asks", rule: '$.status = "confirmed"', failed: [{ status: "rejected" }] },
  { name: "a status word in another language", worked: () => ({ status: "成功" }), learns: "asks", rule: '$.status reading "成功"', failed: [{ status: "失败" }, { status: "" }] },
  { name: "a status that only takes the request", worked: () => ({ status: "queued" }), learns: "alone", rule: '$.status = "queued"', failed: [{ status: "failed" }, { status: "queued", error: "locked" }] },
  { name: "a status that the ticket had before", before: () => ({ status: "approved" }), worked: n => ({ ticket_id: ticket(n), status: "approved" }), learns: "asks", rule: '$.status = "approved"', unproven: true },
  { name: "the status open", worked: n => ({ ticket_id: ticket(n), status: "open" }), learns: "asks", rule: '$.status = "open"' },
  { name: "a search engine's result word", worked: n => ({ _id: ticket(n), result: "updated", _shards: { successful: 1, failed: 0 } }), learns: "alone", rule: '$.result = "updated"', didNothing: [{ _id: id, result: "noop" }] },
  { name: "an HTTP status", worked: () => ({ status: 200 }), learns: "asks", rule: "success code at $.status", failed: [{ status: 404 }, { status: 500, message: "oops" }] },
  { name: "an HTTP status with a body", worked: n => ({ statusCode: 200, body: { ticket_id: ticket(n) } }), learns: "asks", rule: "success code at $.statusCode", failed: [{ statusCode: 409, body: { message: "locked" } }] },
  { name: "an HTTP status as text", worked: () => ({ statusCode: "200" }), learns: "asks", rule: "success code at $.statusCode", failed: [{ statusCode: "404" }, { statusCode: "locked" }] },
  { name: "an exit code", worked: () => ({ exit_code: 0, stdout: "" }), learns: "asks", rule: "success code at $.exit_code", failed: [{ exit_code: 1, stdout: "" }] },
  { name: "an error code that is 0", worked: () => ({ code: 0, msg: "ok" }), learns: "asks", rule: "success code or an ID at $.code", failed: [{ code: 40001, msg: "denied" }] },

  // The record
  { name: "the ticket, with its old status", before: () => ({ status: "open", assignee_id: null }), worked: n => ({ ticket: { id: ticket(n), status: "open", assignee_id: 55 } }), learns: "alone", rule: "$.ticket.assignee_id = the \"assignee_id\" that the agent sent",
    alsoWorked: [{ ticket: { id, status: "pending", assignee_id: 55 } }, { ticket: { id, status: "open", assignee_id: "55" } }],
    failed: [{ error: "locked" }, { error: "locked", ticket: { id, status: "open", assignee_id: 55 } }],
    didNothing: [{ ticket: { id, status: "open", assignee_id: null } }, { ticket: { id, status: "open", assignee_id: 12 } }, { ticket: { id, status: "open" } }] },
  { name: "the ticket, flat", worked: n => ({ ticket_id: ticket(n), assignee_id: 55, updated_at: `2026-12-0${n}T10:00:00Z` }), learns: "alone", rule: "$.assignee_id = the \"assignee_id\" that the agent sent",
    didNothing: [{ ticket_id: id, assignee_id: 12, updated_at: "2026-12-05T10:00:00Z" }] },
  { name: "the ticket, when the lookup had the same value", before: () => ({ assignee_id: 55 }), worked: n => ({ ticket_id: ticket(n), assignee_id: 55 }), learns: "asks", rule: "non-empty $.ticket_id", unproven: true },
  { name: "a list on the ticket that now has the value", before: () => ({ assignees: [] }), worked: n => ({ ticket_id: ticket(n), state: "open", assignees: [{ id: 7 }, { id: 55 }] }), learns: "alone", rule: "$.assignees = the \"assignee_id\" that the agent sent",
    alsoWorked: [{ ticket_id: id, state: "closed", assignees: [{ id: 55 }] }], didNothing: [{ ticket_id: id, state: "open", assignees: [{ id: 7 }] }, { ticket_id: id, state: "open", assignees: [] }] },
  { name: "the ID of a new record", worked: n => ({ id: `evt_${n}k`, ticket_id: ticket(n) }), learns: "asks", rule: "non-empty $.id",
    failed: [{ id: null }, { id: "" }, { id: "失败" }, { error: "locked" }, { id: "evt_5k", error: "locked" }, { id: "evt_5k", status: "failed" }], missed: [{ id: "evt_5k", fehler: "gesperrt" }] },
  { name: "the ID of a new record, with a copy of the request", worked: n => ({ id: `evt_${n}k`, ticket_id: ticket(n), assignee_id: 55, status: "pending" }), learns: "asks", rule: "non-empty $.id", failed: [{ id: "evt_5k", ticket_id: id, assignee_id: 55, status: "failed" }] },
  { name: "the new value without a ticket", worked: () => ({ assignee_id: 55 }), learns: "asks", rule: "$.assignee_id = the \"assignee_id\" that the agent sent", didNothing: [{ assignee_id: 12 }, { assignee_id: null }] },
  { name: "a new record that is open", before: () => ({ status: "active" }), worked: n => ({ number: 400 + n, state: "open", url: `https://git.example.com/i/${n}` }), learns: "asks", rule: "non-empty $.number", failed: [{ message: "Not Found" }] },
  { name: "only the ID that was sent", worked: n => ({ ticket_id: ticket(n) }), learns: "asks", rule: "non-empty $.ticket_id", unproven: true },

  { name: "the ID of a new record, with the value that was sent as text", before: () => ({ assignee_id: null }), worked: n => ({ id: 1000 + n, assignee_id: "55" }), learns: "asks", rule: "non-empty $.id", failed: [{ message: "Not Found" }] },

  // A count
  { name: "a row count", worked: () => ({ rowCount: 1 }), learns: "asks", rule: "number above 0 at $.rowCount", alsoWorked: [{ rowCount: 3 }], didNothing: [{ rowCount: 0 }, { rowCount: "0" }, { rowCount: null }] },
  { name: "a row count that was 0 in a good run", worked: n => ({ rowCount: n === 2 ? 0 : 1 }), learns: "refuses" },
  { name: "a client that returns the changed rows", worked: n => ({ data: [{ ticket_id: ticket(n) }], error: null, status: 200 }), learns: "asks", rule: "success code at $.status", failed: [{ data: null, error: { message: "locked" }, status: 403 }], didNothing: [{ data: [], error: null, status: 200 }] },
  { name: "a row count with a command", worked: () => ({ command: "UPDATE", rowCount: 1, rows: [] }), learns: "asks", rule: "number above 0 at $.rowCount", didNothing: [{ command: "UPDATE", rowCount: 0, rows: [] }] },
  { name: "MySQL counts", worked: () => ({ affectedRows: 1, insertId: 0, changedRows: 1 }), learns: "asks", rule: "number above 0 at $.affectedRows", alsoWorked: [{ affectedRows: 1, insertId: 0, changedRows: 0 }], didNothing: [{ affectedRows: 0, insertId: 0, changedRows: 0 }] },
  { name: "MongoDB counts beside a flag", worked: () => ({ acknowledged: true, matchedCount: 1, modifiedCount: 1 }), learns: "alone", rule: "$.acknowledged = true",
    alsoWorked: [{ acknowledged: true, matchedCount: 1, modifiedCount: 0 }], didNothing: [{ acknowledged: true, matchedCount: 0, modifiedCount: 0 }] },
  { name: "a bare count", worked: () => 1, learns: "asks", rule: "non-empty $", didNothing: [0] },

  // Text
  { name: "a sentence", worked: n => `Ticket ${ticket(n)} assigned`, learns: "asks", rule: '$ reading "Ticket TK-* assigned"', failed: [`Ticket ${id} not assigned`, "Error: ticket locked", ""] },
  { name: "a sentence in a field", worked: () => ({ message: "Ticket assigned" }), learns: "asks", rule: '$.message reading "Ticket assigned"', failed: [{ message: "Ticket not found" }, { message: "Ticket assigned", error: "locked" }] },
  { name: "a sentence with a count", worked: () => "1 row updated", learns: "asks", rule: '$ reading "# row updated"', alsoWorked: ["2 rows updated"], didNothing: ["0 rows updated"] },
  { name: "an SQL command tag", worked: () => "UPDATE 1", learns: "asks", rule: '$ reading "UPDATE #"', didNothing: ["UPDATE 0"] },
  { name: "a sentence where one count is 0", worked: () => "1 row updated, 0 errors", learns: "asks", rule: '$ reading "# row updated, #0 errors"', alsoWorked: ["2 rows updated, 0 errors"], didNothing: ["0 rows updated, 0 errors"] },
  { name: "JSON as text", worked: () => '{"ok": true}', learns: "alone", rule: "$.ok = true", failed: ['{"ok": false}'] },
  { name: "an MCP result", worked: n => ({ content: [{ type: "text", text: `Assigned ${ticket(n)}` }], isError: false }), learns: "asks", rule: '$ reading "Assigned TK-*"', failed: [{ content: [{ type: "text", text: "Ticket locked" }], isError: true }] },

  // Nothing that proves success
  { name: "null", worked: () => null, learns: "refuses" },
  { name: "empty text", worked: () => "", learns: "refuses" },
  { name: "an empty object", worked: () => ({}), learns: "refuses" },
  { name: "an empty list", worked: () => [], learns: "refuses" },
  { name: "a list of results", worked: n => ({ results: [{ ticket_id: ticket(n), ok: true }] }), learns: "refuses" },
];

/** The runs as habaki's recorder saves them, in a file that the command line can read. */
export function replyExport(shape: ReplyShape, replies: Array<[n: number, reply: unknown]>) {
  const recorder = createTraceRecorder();
  for (const [n, reply] of replies) {
    const run = recorder.case(`t${n}`, { input: { message: `Give the ticket of customer ${n} to logistics` } });
    run.tool("find_ticket", { customer: `cus_${n}` }, { ticket_id: ticket(n), ...shape.before?.(n) });
    run.tool("assign_ticket", { ticket_id: ticket(n), assignee_id: 55 }, reply);
    run.finish({ output: "Done." });
  }
  return recorder.toTraces();
}

export function replyTraces(shape: ReplyShape, replies: Array<[n: number, reply: unknown]>): NormalizedTrace[] {
  return replyExport(shape, replies).map(t => normalizeTraceBundle(t, emptyConfig(), { strictEvaluation: true }));
}
