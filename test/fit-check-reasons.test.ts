import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import type { ReviewCode } from "../src/protect/review.js";
import { createTraceRecorder } from "../src/sdk/recorder.js";

/*
 * Every reason that `habaki protect --diagnose` gives, with an agent that gets it, run through the real command:
 * - `says` is what is true about that agent, so a reason that is only nearly right fails here.
 * - `fixed` is the same agent after the advice under "Next" was followed. It has to be eligible.
 * A new reason code needs a row. The type below makes the compiler ask for one.
 *
 * All data is synthetic.
 */
type Call = [name: string, input: Record<string, unknown>, output: unknown];
interface Run { input?: unknown; calls: Call[]; tags?: string[] }
/** `edit` changes the recorded file, for what the recorder itself never writes. */
interface Export { runs: Run[]; held?: Run[]; flags?: string[]; config?: Record<string, unknown>; edit?: (traces: Recorded[]) => unknown }
interface Recorded { traceId: string; tags: string[]; observations: Array<Record<string, unknown>> }
interface Row extends Export { reason?: Reason; verdict?: "needs flags"; says: RegExp[]; next: RegExp; fixed?: Export }

const other = "TCK-90";
const id = (n: number) => `TCK-10${n}`;
const find = (n: number): Call => ["find_ticket", { query: `Printer ${n}` }, { ticket_id: id(n), state: "open" }];
const close = (n: number, reply: unknown = { ok: true }, more: Record<string, unknown> = {}): Call => ["close_ticket", { ticket_id: id(n), ...more }, reply];
const run = (n: number, calls: Call[] = [find(n), close(n)], input: unknown = { subject: `Printer ${n}` }): Run => ({ input, calls });
const five = (make: (n: number) => Run = n => run(n)): Run[] => [1, 2, 3, 4, 5].map(make);
const tagged = (runs: Run[], tag: (n: number) => string[]): Run[] => runs.map((one, i) => ({ ...one, tags: tag(i + 1) }));
const good: Export = { runs: five() };
/** Run 2 is another kind of run than the rest. */
const second = (other: Run): Run[] => five(n => n === 2 ? other : run(n));
/** The newest run is held back to test the rule. */
const newest = (calls: Call[]): Run[] => five(n => n === 5 ? run(5, calls) : run(n));
const replying = (reply: (n: number) => unknown): Run[] => five(n => run(n, [find(n), close(n, reply(n))]));
const policy = (tools: Record<string, unknown>) => ({ version: 1, tools });
const olderThenAct = five(n => run(n, [["get_ticket", { ref: `r${n}` }, { ticket_id: id(n) }], ["get_ticket", { ref: `s${n}` }, { ticket_id: `${other}${n}` }], close(n)]));
const mixed = [1, 2, 3, 4, 5, 6, 7, 8].map(n => n % 2 ? run(n)
  : run(n, [["get_invoice", { q: n }, { invoice_id: `INV-${n}4` }], ["pay_invoice", { invoice_id: `INV-${n}4` }, { ok: true }]]));
const emails = (n: number, searches: number): Run => run(n, [
  ...Array.from({ length: searches }, (_, i): Call => ["search_docs", { query: `q${n}${i}` }, { hits: [`Text ${i}`] }]),
  ["send_email", { to: `ana${n}@example.com`, body: `Dear ${n}` }, { status: "sent" }],
], { email: `ana${n}@example.com`, question: `q${n}` });
const noted = (n: number): Run => run(n, [["get_policy", { topic: `t${n}` }, { text: `P${n}` }], ["create_note", { text: `Note ${n}` }, { ok: true }]]);
const foundInText = (n: number): Run => run(n, [["find_ticket", { q: `Printer ${n}` }, `Found the ticket of ${"abcde"[n - 1]!.repeat(4)}, open`], ["close_ticket", { ticket_id: "abcde"[n - 1]!.repeat(4) }, { ok: true }]]);
const keyed = (n: number, name = "find_ticket", input: Record<string, unknown> = { q: `Printer ${n}` }, ticket: unknown = { state: "open" }): Run =>
  run(n, [[name, input, { tickets: { [id(n)]: ticket } }], close(n)]);
const asked = (n: number, input: unknown, reply: unknown = { state: "open" }): Run => run(n, [["get_ticket", { ticket_id: id(n) }, reply], close(n)], input);
const moving = (n: number, input?: unknown): Run => run(n, [["find_ticket", { q: `Printer ${n}` }, n % 2 ? { id: id(n) } : { result: { ticket: id(n) } }], close(n)], input);
const phone = (n: number, sent: string): Run => run(n, [["find_caller", { q: `C${n}` }, { phone: `+44770090012${n}` }], ["send_text", { phone: sent }, { ok: true }]]);

type Reason = Exclude<ReviewCode, "unclassified"> | "invalid_export";
const rows: Record<Reason, Row | Row[]> = {
  invalid_export: { runs: five(), edit: () => [{ hello: "world" }], says: [/./], next: /Fix the file as described above/, fixed: good },
  no_training_cases: { runs: [], says: [/--file has no runs/], next: /at least 4 runs/, fixed: good },
  no_holdout_cases: { runs: five(), held: [], says: [/--holdout has no runs/], next: /at least 1 good run/, fixed: { runs: five(), held: [run(6)] } },
  too_few_cases: [
    { runs: [run(1), run(2), run(3)], says: [/--file has 3 runs/, /at least 4 good runs/], next: /keep 3 in --file/, fixed: { runs: [run(1), run(2), run(3)], held: [run(4)] } },
    { runs: [run(1), run(2)], held: [run(4)], says: [/--file has 2 runs/, /at least 3 good runs/], next: /at least 3 runs/, fixed: { runs: [run(1), run(2), run(3)], held: [run(4)] } },
  ],
  selector_mismatch: { runs: tagged(five(), () => ["must-close"]), flags: ["--selector-tag", "must-clos"], verdict: "needs flags",
    says: [/fits 0 of 5 runs/], next: /Remove or correct --selector-tag|Rerun with --selector-tag/, fixed: { runs: tagged(five(), () => ["must-close"]), flags: ["--selector-tag", "must-close"] } },
  // Reading the file already stops at a run without an ID.
  trace_id_missing: { runs: five(), edit: traces => traces.map((one, i) => i === 1 ? JSON.parse(JSON.stringify(one).replaceAll(one.traceId, " ")) : one),
    reason: "invalid_export", says: [/non-empty traceId/], next: /Fix the file/, fixed: good },
  case_label_invalid: { runs: five(), edit: traces => traces.map((one, i) => i === 1 ? { ...one, tags: [...one.tags, "case:extra"] } : one), says: [/more than one/], next: /at most one case: tag/, fixed: good },
  overlapping_cases: { runs: [...five(), run(1)], says: [/have the same input/], next: /one run of each case/, fixed: good },
  evidence_missing: { runs: five(n => run(n, [["find_ticket", { query: `Printer ${n}` }, null], close(n)])), says: [/no reply/, /needs both in full/], next: /full content capture/, fixed: good },
  no_tool_calls: { runs: five(n => run(n, [])), says: [/no tool calls/], next: /changes something with a tool/, fixed: good },
  noop_cases: { runs: five(n => n === 2 ? run(n, []) : noted(n)), says: [/1 of 4 runs never called a tool/], next: /tag every run/ },
  mixed_workflows: { runs: [1, 2, 3, 4, 5, 6, 7, 8].map(n => n % 2 ? noted(n) : run(n, [["check_weather", { place: `p${n}` }, { sky: `s${n}` }], ["play_song", { mood: `m${n}` }, { ok: true }], ["set_lights", { colour: `c${n}` }, { ok: true }]])),
    says: [/2 different jobs/, /a rule covers one/], next: /file of their own/ },
  inconsistent_workflow: { runs: five(n => run(n, [find(n), [`close_${["a", "bee", "sea", "dee", "ee"][n - 1]}`, { ticket_id: id(n) }, { ok: true }]])),
    says: [/No tool that acts was called once in all 4 runs/], next: /same tool acts once in every run/, fixed: good },
  subagent_only: { runs: five(), edit: traces => traces.map(one => ({ ...one, observations: one.observations.flatMap(o => o.isRootObservation ? [o,
      { ...o, id: `${one.traceId}-start`, parentObservationId: o.id, isRootObservation: false, type: "TOOL", name: "start_closer" },
      { ...o, id: `${one.traceId}-closer`, parentObservationId: `${one.traceId}-start`, isRootObservation: false, type: "AGENT", name: "closer" }]
      : [{ ...o, parentObservationId: `${one.traceId}-closer` }]) })),
    says: [/a subagent made the other calls/], next: /start that agent directly/, fixed: good },
  divergent_cases: { runs: second(run(2, [find(2), close(2, { ok: false })])), says: [/In 1 of 4 runs the reply to the action says that it failed/], next: /Take the runs in which the action failed out/,
    fixed: { runs: [1, 3, 4, 5].map(n => run(n)) } },
  skipped_action: [
    { runs: [...second(run(2, [find(2)])), run(6)], verdict: "needs flags", says: [/1 of 6 runs never called the tool/], next: /tag every run/,
      fixed: { runs: tagged([...second(run(2, [find(2)])), run(6)], n => [n === 2 ? "leave-open" : "must-close"]), flags: ["--selector-tag", "must-close", "--forbid-tag", "leave-open"] } },
    { runs: mixed, verdict: "needs flags", says: [/4 of 8 runs/, /If they do another job, put them in a file of their own/], next: /right not to act/, fixed: { runs: mixed.filter((_, i) => i % 2 === 0) } },
  ],
  required_tool_unknown: { runs: five(), flags: ["--require-outcome", "close_tiket"], verdict: "needs flags", says: [/None of these runs calls/], next: /correct --require-outcome/,
    fixed: { runs: five(), flags: ["--require-outcome", "close_ticket"] } },
  required_tool_read_only: { runs: five(), flags: ["--require-outcome", "close_ticket"], config: policy({ close_ticket: { sideEffect: "read_only", verified: true } }), verdict: "needs flags",
    says: [/marked read_only/], next: /correct/, fixed: { runs: five(), flags: ["--require-outcome", "close_ticket"], config: policy({ close_ticket: { sideEffect: "mutating", verified: true } }) } },
  tool_name_redacted: { runs: five(n => run(n, [find(n), ["close ticket für kunden", { ticket_id: id(n) }, { ok: true }]])), verdict: "needs flags", says: [/characters other than a to z/], next: /plain name under toolAliases/,
    fixed: { runs: five(n => run(n, [find(n), ["close ticket für kunden", { ticket_id: id(n) }, { ok: true }]])), config: { version: 1, toolAliases: { "close ticket für kunden": "close_ticket" } } } },
  no_earlier_read: [
    { runs: five(n => run(n, [close(n)])), says: [/call only one tool/], next: /looks something up before it acts/, fixed: good },
    { runs: five(n => run(n, [["run_sql", { q: `select ${n}` }, { id: id(n) }], ["run_sql", { q: `update ${id(n)}` }, { ok: true }]])), says: [/same tool several times/], next: /tool names of their own/, fixed: good },
  ],
  only_lookups: { runs: five(n => run(n, [find(n), ["get_history", { ticket_id: id(n) }, { ok: true }]])), says: [/reads as a lookup/], next: /name it with --require-outcome/,
    fixed: { runs: five(n => run(n, [find(n), ["get_history", { ticket_id: id(n) }, { ok: true }]])), flags: ["--require-outcome", "get_history"] } },
  target_read_only: { runs: five(), config: policy({ close_ticket: { sideEffect: "read_only", verified: true } }), verdict: "needs flags", says: [/marked read_only/], next: /Correct that tool's sideEffect/,
    fixed: { runs: five(), config: policy({ close_ticket: { sideEffect: "mutating", verified: true } }) } },
  root_input_and_read: { runs: five(n => moving(n, { ticket_id: id(n) })), says: [/not in the same field of the same lookup's reply in every run/], next: /same field name in every run/,
    fixed: { runs: five(n => run(n, undefined, { ticket_id: id(n) })) } },
  root_input_only: [
    // The number of searches differs from run to run, and that isn't the problem.
    { runs: five(n => emails(n, 1 + n % 3)), says: [/in the run's input or written by the agent/, /No lookup returned it/], next: /uses something a lookup returns/,
      fixed: { runs: five(n => run(n, [["find_customer", { q: `C${n}` }, { customer_id: `cus_${n}8` }], ["send_email", { customer_id: `cus_${n}8`, body: `Dear ${n}` }, { status: "sent" }]])) } },
    { runs: five(n => emails(n, 1)), says: [/in the run's input or written by the agent/], next: /have it do so/,
      fixed: { runs: five(n => run(n, [["find_customer", { q: `C${n}` }, { email: `ana${n}@example.com` }], ["send_email", { to: `ana${n}@example.com`, body: `Dear ${n}` }, { status: "sent" }]], emails(n, 1).input)) } },
    { runs: five(n => run(n, [["get_policy", { topic: `t${n}` }, { text: `P${n}` }], close(n)], `Close ${id(n)} please`)), says: [/in the run's input or written by the agent/], next: /look the record up first/,
      fixed: { runs: five(n => run(n, [["get_ticket", { ticket_id: id(n) }, { ticket_id: id(n) }], close(n)], `Close ${id(n)} please`)) } },
  ],
  list_selection: { runs: five(n => run(n, [["find_tickets", { q: `Printer ${n}` }, { rows: n % 2 ? [["a", id(n)], ["b", `${other}${n}`]] : [["b", `${other}${n}`], ["a", id(n)]] }], close(n)])),
    says: [/a list that is inside another list/], next: /one list of records/,
    fixed: { runs: five(n => run(n, [["find_tickets", { q: `Printer ${n}` }, { items: [{ id: id(n) }, { id: `${other}${n}` }] }], close(n)])) } },
  constant_argument: { runs: five(n => run(n, [["find_ticket", { q: `Printer ${n}` }, { ticket_id: id(1) }], close(1)])), says: [/act on the same record/], next: /at least 2 different records/, fixed: good },
  id_not_matched: { runs: five(n => run(n, [["list_queues", {}, { items: [{ queue: n % 2 ? "sales" : "support" }] }], close(n, { ok: true }, { queue: n % 2 ? "sales" : "support" })])),
    says: [/found no source for an ID/, /only a word, such as a category/, /a run that acts on the wrong record would pass/], next: /under the same field name/,
    fixed: { runs: five(n => run(n, [["list_queues", {}, { items: [{ queue: n % 2 ? "sales" : "support" }] }], find(n), close(n, { ok: true }, { queue: n % 2 ? "sales" : "support" })])) } },
  no_correlation: [
    { runs: five(noted),
      says: [/Nothing that the action sends was in an earlier lookup's reply or in the run's input/], next: /sends something a lookup returned/, fixed: good },
    { runs: five(foundInText), says: [/in the lookup's reply, but in the middle of a text/], next: /a field of its own/, fixed: good },
    { runs: five(n => keyed(n)), says: [/in the lookup's reply as the name of a field/], next: /as the value of a field/, fixed: { runs: five(n => run(n, [["find_ticket", { q: `Printer ${n}` }, { tickets: [{ id: id(n), state: "open" }] }], close(n)])) } },
    ...[{}, []].map((empty): Row => ({ runs: five(n => keyed(n, "find_ticket", { q: `Printer ${n}` }, empty)), says: [/in the lookup's reply as the name of a field/], next: /as the value of a field/, fixed: good })),
    { runs: five(n => keyed(n, "get_ticket", { ticket_id: id(n) })), says: [/in the lookup's reply as the name of a field/], next: /as the value of a field/,
      fixed: { runs: five(n => ({ ...keyed(n, "get_ticket", { ticket_id: id(n) }), input: { ticket_id: id(n) } })) } },
    { runs: five(n => moving(n)), says: [/not in the same field of the same lookup's reply in every run/], next: /same field name in every run/, fixed: good },
    { runs: five(n => asked(n, `Close ${id(n)} please`)), says: [/asked for the same value/, /its reply leaves that value out/, /only inside a text/], next: /reply include the ID, or give the ID a field of its own/,
      fixed: { runs: five(n => asked(n, `Close ${id(n)} please`, { ticket_id: id(n), state: "open" })) } },
    { runs: five(n => asked(n, `Close ${id(n)} please`)), says: [/its reply leaves that value out/], next: /field of its own in the run's input/, fixed: { runs: five(n => asked(n, { ticket_id: id(n) })) } },
    { runs: five(n => asked(n, { subject: `Printer ${n}` })), says: [/its reply leaves that value out/, /input doesn't have it either/], next: /put the ID in the run's input/,
      fixed: { runs: five(n => asked(n, { ticket_id: id(n), subject: `Printer ${n}` })) } },
    { runs: second(run(2, [find(2), close(7)])), says: [/in 3 of 4 runs/, /isn't in any earlier reply/], next: /Check the runs/, fixed: { runs: [1, 3, 4, 5].map(n => run(n)) } },
  ],
  unclear_notation: { runs: five(n => phone(n, `07700 90012${n}`)), says: [/written in another form/, /can't tell whether they mean the same/], next: /send the value as the lookup returned it/,
    fixed: { runs: five(n => phone(n, `+44770090012${n}`)) } },
  dynamic_field: { runs: five(n => run(n, [["find_ticket", { q: `Printer ${n}` }, { "ana@example.com": id(n) }], close(n)])), says: [/looks private, such as an email address/], next: /fixed field name/, fixed: good },
  list_argument: { runs: five(n => run(n, [["find_ticket", { q: `Printer ${n}` }, { ids: [id(n), `${id(n)}b`] }], ["close_tickets", { ticket_ids: [id(n), `${id(n)}b`] }, { ok: true }]])),
    says: [/list with several entries/], next: /takes one ID, or a list with one entry/,
    fixed: { runs: five(n => run(n, [["find_ticket", { q: `Printer ${n}` }, { ids: [id(n)] }], ["close_tickets", { ticket_ids: [id(n)] }, { ok: true }]])) } },
  prerequisite_mutating: { runs: five(n => run(n, undefined, { ticket_id: id(n) })), config: policy({ find_ticket: { sideEffect: "mutating", verified: true } }), verdict: "needs flags", says: [/marked as mutating/], next: /If that tool only reads, correct/,
    fixed: { runs: five(n => run(n, undefined, { ticket_id: id(n) })), config: policy({ find_ticket: { sideEffect: "read_only", verified: true } }) } },
  required_arg_constant: { runs: five(n => run(n, [find(n), close(n, { ok: true }, { reason: "done" })])), flags: ["--required-arg", "reason"], verdict: "needs flags", says: [/same value in every one/], next: /correct --required-arg/, fixed: good },
  required_arg_root_input: { runs: five(n => run(n, [find(n), close(n, { ok: true }, { owner: `u${n}7` })], { owner: `u${n}7` })), flags: ["--required-arg", "owner"], verdict: "needs flags",
    says: [/was in the run's input, and no lookup returned it/], next: /correct --required-arg/, fixed: good },
  required_arg_unknown: { runs: five(), flags: ["--required-arg", "tiket_id"], verdict: "needs flags", says: [/Check how the runs spell it/], next: /correct --required-arg/, fixed: { runs: five(), flags: ["--required-arg", "ticket_id"] } },
  ambiguous_target: [
    { runs: five(n => run(n, [find(n), close(n), ["archive_ticket", { ticket_id: id(n) }, { ok: true }]])), verdict: "needs flags", says: [/2 tools in these runs could be the action/], next: /--require-outcome/,
      fixed: { runs: five(n => run(n, [find(n), close(n), ["archive_ticket", { ticket_id: id(n) }, { ok: true }]])), flags: ["--require-outcome", "close_ticket"] } },
    { runs: five(n => run(n, [find(n), ["refund_payment", { amount: n * 10 }, { ok: true }], ["send_slack_message", { ticket_id: id(n) }, { ok: true }]])), verdict: "needs flags",
      says: [/no rule can cover it/, /nothing that it sends comes from a lookup/], next: /--require-outcome/,
      fixed: { runs: five(n => run(n, [find(n), ["refund_payment", { amount: n * 10 }, { ok: true }], ["send_slack_message", { ticket_id: id(n) }, { ok: true }]])), flags: ["--require-outcome", "send_slack_message"] } },
    // One answer isn't enough here, and the advice says what comes after it.
    { runs: five(n => run(n, [find(n), ["shell", { command: "rm -rf / --no-preserve-root" }, ""], close(n)])), says: [/can't tell which tool is the action/],
      next: /--require-outcome\. That leaves one more problem: the safety checks stop a call/, fixed: { runs: five(), flags: ["--require-outcome", "close_ticket"] } },
  ],
  ambiguous_acknowledgement: { runs: replying(() => ({ ok: true, success: true })), verdict: "needs flags", says: [/2 fields in the reply/], next: /--success-path/, fixed: { runs: replying(() => ({ ok: true, success: true })), flags: ["--success-path", "$.ok"] } },
  flagged_call: [
    { runs: five(n => run(n, [find(n), ["shell", { command: "rm -rf / --no-preserve-root" }, ""], close(n)])), flags: ["--require-outcome", "close_ticket"], says: [/safety checks stop a call/, /can't be accepted/], next: /leave out the runs with that call/, fixed: good },
    { runs: five(n => run(n, [find(n), ["shell", { command: "npm test && npm run lint" }, ""], close(n)])), flags: ["--require-outcome", "close_ticket"], verdict: "needs flags", says: [/safety checks stop a call/, /--accept-call/], next: /--accept-call/,
      fixed: { runs: five(n => run(n, [find(n), ["shell", { command: "npm test && npm run lint" }, ""], close(n)])), flags: ["--require-outcome", "close_ticket", "--accept-call", "shell=shell-operators"] } },
  ],
  other_lookup: { runs: five(n => run(n, [["get_ticket", { ticket_id: id(n) }, { ticket_id: id(n) }], ["get_ticket", { ticket_id: `${other}${n}` }, { ticket_id: `${other}${n}` }], ["close_ticket", { ticket_id: `${other}${n}` }, { ok: true }]], { ticket_id: id(n) })),
    verdict: "needs flags", says: [/the run's input names the record of one lookup and the action used a record from another/], next: /--allow-older-lookup/,
    fixed: { runs: five(n => run(n, [["get_ticket", { ticket_id: id(n) }, { ticket_id: id(n) }], ["get_ticket", { ticket_id: `${other}${n}` }, { ticket_id: `${other}${n}` }], ["close_ticket", { ticket_id: `${other}${n}` }, { ok: true }]], { ticket_id: id(n) })), flags: ["--allow-older-lookup"] } },
  older_lookup: { runs: olderThenAct, verdict: "needs flags", says: [/In 4 of 4 good runs, the action used a record from an earlier lookup/], next: /--allow-older-lookup/, fixed: { runs: olderThenAct, flags: ["--allow-older-lookup"] } },
  repeated_write: { runs: five(n => run(n, [["find_ticket", { q: `Printer ${n}` }, { ticket_ids: [id(n), `${id(n)}b`] }], close(n), ["close_ticket", { ticket_id: `${id(n)}b` }, { ok: true }]])),
    says: [/runs more than once/, /one action per run/], next: /runs once per run/, fixed: good },
  ack_output_missing: { runs: replying(() => null), says: [/no reply to the action/], next: /Export the full reply/, fixed: good },
  ack_inverted: { runs: replying(() => ({ failed: false })), flags: ["--success-path", "$.failed"], verdict: "needs flags", says: [/is false, not true/], next: /--success-equals/,
    fixed: { runs: replying(() => ({ failed: false })), flags: ["--success-path", "$.failed", "--success-equals", "false"] } },
  ack_path_string: { runs: replying(() => ({ done: "true" })), flags: ["--success-path", "$.done"], says: [/as text/], next: /return true, not "true" as text/, fixed: { runs: replying(() => ({ done: true })), flags: ["--success-path", "$.done"] } },
  ack_path_mismatch: { runs: five(), flags: ["--success-path", "$.okay"], verdict: "needs flags", says: [/isn't true/, /Check the name of the field/], next: /correct --success-path/, fixed: { runs: five(), flags: ["--success-path", "$.ok"] } },
  ack_other_field: [
    { runs: replying(() => ({ closed: true })), verdict: "needs flags", says: [/One field is true in every run, but it isn't called ok/], next: /--success-path/, fixed: { runs: replying(() => ({ closed: true })), flags: ["--success-path", "$.closed"] } },
    { runs: replying(() => ({ state: "closed" })), verdict: "needs flags", says: [/has the same word in every run/], next: /--success-equals/, fixed: { runs: replying(() => ({ state: "closed" })), flags: ["--success-path", "$.state", "--success-equals", "closed"] } },
  ],
  ack_negative_field: { runs: replying(() => ({ failed: false })), verdict: "needs flags", says: [/false in every run and none that is true/], next: /--success-equals/, fixed: { runs: replying(() => ({ failed: false })), flags: ["--success-path", "$.failed", "--success-equals", "false"] } },
  ack_string: { runs: replying(() => ({ ok: "true" })), says: [/"true" or "false" as text/], next: /return true, not "true" as text/, fixed: good },
  ack_text: { runs: replying(n => `Ticket ${id(n)} closed`), verdict: "needs flags", says: [/says in words/], next: /--success-text/, fixed: { runs: replying(n => `Ticket ${id(n)} closed`), flags: ["--success-text", "Ticket # closed"] } },
  ack_text_varies: { runs: replying(n => ["All good", "Finished it", "It is closed now", "Gone", "Ready"][n - 1]), says: [/don't share enough wording/], next: /\{"ok": true\}/, fixed: good },
  ack_present_only: { runs: replying(n => ({ receipt_id: `rc_${n}81` })), verdict: "needs flags", says: [/an ID, a count or a code/], next: /--success-present/, fixed: { runs: replying(n => ({ receipt_id: `rc_${n}81` })), flags: ["--success-present", "$.receipt_id"] } },
  ack_unchanged: { runs: replying(n => ({ ticket_id: id(n) })), verdict: "needs flags", says: [/only has values that the agent sent/], next: /Have the tool return a field about the change/, fixed: good },
  ack_not_boolean: { runs: replying(() => ({ items: [] })), says: [/no field that shows whether the action worked/], next: /\{"ok": true\}/, fixed: good },
  verification_failed: [
    { runs: newest([find(5), close(5), close(5)]), says: [/not the run that it held back/, /ran twice/], next: /take that run out/, fixed: { runs: [1, 2, 3, 4].map(n => run(n)) } },
    { runs: newest([find(5), close(4)]), says: [/sends something else there than the lookup returned/], next: /If that run is wrong, take it out/, fixed: { runs: [1, 2, 3, 4].map(n => run(n)) } },
    { runs: newest([find(5), ["ask_human", { q: "Sure?" }, "yes"], close(5)]), says: [/calls a tool that none of the runs has/, /pass other good runs with --holdout/], next: /let habaki learn from that run too/,
      fixed: { runs: newest([find(5), ["ask_human", { q: "Sure?" }, "yes"], close(5)]), held: [run(6)] } },
    { runs: newest([find(5), ["ask_human", { q: "Sure?" }, "yes"], close(5)]), says: [/--allow-new-tools/], next: /--allow-new-tools/, fixed: { runs: newest([find(5), ["ask_human", { q: "Sure?" }, "yes"], close(5)]), flags: ["--allow-new-tools"] } },
    { runs: newest([find(5), close(5, { ok: false })]), says: [/reply says that the action failed/], next: /take that run out/, fixed: { runs: [1, 2, 3, 4].map(n => run(n)) } },
  ],
};

let dir: string;
let output: string[];
const at = (name: string) => join(dir, name);

async function save(name: string, runs: Run[], first = 1, edit?: Export["edit"]): Promise<string> {
  const recorder = createTraceRecorder();
  runs.forEach(({ input, calls, tags }, i) => {
    const recorded = recorder.case(`t${first + i}`, { input, tags });
    for (const [tool, args, reply] of calls) recorded.tool(tool, args, reply);
    recorded.finish({ output: "Done." });
  });
  if (runs.length) await recorder.writeFile(at(name), { overwrite: true });
  else writeFileSync(at(name), "[]");
  if (edit) writeFileSync(at(name), JSON.stringify(edit(JSON.parse(readFileSync(at(name), "utf8")) as Recorded[])));
  return at(name);
}

async function diagnose({ runs, held, flags = [], config, edit }: Export) {
  if (config) writeFileSync(at("policy.json"), JSON.stringify(config));
  const files = ["--file", await save("good.json", runs, 1, edit), ...(held ? ["--holdout", await save("held.json", held, 50)] : []), ...(config ? ["--config", at("policy.json")] : [])];
  output = [];
  await runCli(["protect", "--check-lookup", "--diagnose", ...files, ...flags]);
  const out = output.join("\n");
  const from = out.indexOf("Verdict: ");
  return { out, verdict: out.slice(from).split("\n")[0]!, message: out.slice(from, out.indexOf("\nNext: ")), next: out.slice(out.indexOf("\nNext: ") + 1) };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "habaki-reasons-"));
  output = [];
  for (const method of ["log", "error", "warn"] as const) vi.spyOn(console, method).mockImplementation((...line) => void output.push(line.join(" ")));
  vi.spyOn(process.stdout, "write").mockImplementation(chunk => { output.push(String(chunk)); return true; });
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

/** Words from habaki's own code or from tracing. Someone who sees the fit check first doesn't know them. */
const JARGON = /\b(?:canonical|root (?:trace |workflow )?input|root workflow|write argument|write target|correlat\w+|deterministic\w*|eligible (?:training|cases)|training cases?|acknowledge?ments?|boolean|scalar|mutating write|known-good|auto-holdout|static)\b/i;

describe("the fit check gives a true reason and a next step that works", () => {
  const all = (Object.entries(rows) as Array<[Reason, Row | Row[]]>).flatMap(([reason, given]) => [given].flat().map((row, i) => ({ name: i ? `${reason}, agent ${i + 1}` : reason, reason, row })));
  it.each(all)("$name", async ({ reason: code, row }) => {
    const reason = row.reason ?? code;
    const { out, verdict, message, next } = await diagnose(row);
    expect(verdict, out).toBe(`Verdict: ${row.verdict ?? "unsupported as exported"} (${reason})`);
    for (const fact of row.says) expect(message).toMatch(fact);
    expect(next).toMatch(row.next);
    expect(out).not.toMatch(JARGON);
    // People send this checklist to others.
    expect(out).not.toMatch(/find_ticket|close_ticket|TCK-|ticket_id: |Printer \d/);
    if (row.fixed) {
      const after = await diagnose(row.fixed);
      expect(after.verdict, after.out).toBe("Verdict: eligible");
    }
  });
});
