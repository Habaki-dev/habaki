import { z } from "zod";
import { toolRole } from "../ingest/tool-names.js";
import { plural, quoted } from "../messages.js";
import { printable } from "../safe-text.js";

/**
 * What the pretend tools received in one drill. The TypeScript runner (run.ts) and python/habaki_drill.py both write
 * this, and only this file judges it. Values that the agent sent are never in it: equal values get the same number.
 */
export const FAULTS = ["none", "reply_lost", "request_lost", "still_running", "crash_after", "crash_before", "started_again", "started_twice"] as const;
export type DrillFault = typeof FAULTS[number];

const label = z.number().int().nonnegative().nullable();
const name = z.string().min(1).max(200);

const DrillCallSchema = z.object({
  tool: name,
  kind: z.enum(["action", "ask", "other"]),
  /** The action was carried out by this call. */
  did: z.boolean(),
  /** This is the call whose reply was lost. */
  lost: z.boolean(),
  /** Which record the call was for. Null when the call left the ID out. */
  target: label,
  key: label,
  /** An argument that looks like an idempotency key, although the drill wasn't told about one. */
  likelyKey: label,
  likelyKeyName: name.nullable(),
  /** The service knew the key, but the rest of the call was different. */
  keyReused: z.boolean(),
  /** The pretend tool looked at what had been done before it answered. */
  sawDone: z.boolean(),
  /** The pretend tool looked at what was still running before it answered. */
  sawRunning: z.boolean(),
  /** The action whose reply was lost was among those that the pretend tool could see as done. */
  showed: z.boolean(),
  /** 1 for the calls of the agent's second start, after a crash or because the job came twice. */
  start: z.number().int().min(0).max(1).default(0),
  /** What the pretend tool replied, apart from IDs, times and counters. Equal replies have the same number. */
  told: label.default(null),
}).strict();

const DrillRunSchema = z.object({
  fault: z.enum(FAULTS),
  ended: z.enum(["returned", "error", "stopped"]),
  /** A tool was called after the agent had finished. */
  late: z.boolean(),
  /** Hosts and programs that the agent tried to reach. */
  blocked: z.array(z.string().max(300)),
  /** The agent called another tool after drill had stopped it, so something of it was still running. */
  survived: z.boolean().default(false),
  /** Tools of the pretend MCP server that the agent called, although drill had no reply for them. */
  missing: z.array(name).default([]),
  /** The agent's answer says that the action was done. Null when that isn't clear, or when nobody asked for it. */
  saidDone: z.boolean().nullable().default(null),
  calls: z.array(DrillCallSchema).max(1000),
}).strict();

export const DrillRecordSchema = z.object({
  name: name.nullable(),
  action: name,
  id: z.array(name).min(1).nullable(),
  key: name.nullable(),
  unrelated: z.array(name),
  /** False when the user says that the service never goes on with a request after the connection is lost. */
  stillRunning: z.boolean().nullable(),
  /** The user asked for the two runs in which the agent crashes and is started again. */
  restart: z.boolean().default(false),
  /** The user asked for the two runs in which the same job starts the agent twice. */
  startTwice: z.boolean().default(false),
  /** The user said which answers mean that the action was done. */
  saysDone: z.boolean().default(false),
  complete: z.boolean(),
  runs: z.array(DrillRunSchema).max(FAULTS.length),
}).strict();

export const DRILL_FILE_SCHEMA = "habaki-drill/1";
export const DrillFileSchema = z.object({
  schema: z.literal(DRILL_FILE_SCHEMA),
  drills: z.array(DrillRecordSchema),
}).strict();

export type DrillCall = z.infer<typeof DrillCallSchema>;
export type DrillRun = z.infer<typeof DrillRunSchema>;
export type DrillRecord = z.infer<typeof DrillRecordSchema>;

export type DrillStatus = "passed" | "failed" | "unverified";

export interface DrillCaseResult {
  /**
   * `none`: nothing was lost. `reply_lost`: the action was done. `request_lost`: it wasn't. `still_running`: it is
   * done later, and a lookup doesn't show it yet. `crash_after`: it was done, then the agent crashed and was started
   * again. `crash_before`: the agent crashed just before it was done. `started_again`: the same job started the agent
   * again after it had finished. `started_twice`: the same job started it twice at once.
   */
  fault: DrillFault;
  status: DrillStatus;
  /** How often the pretend service carried out the action. */
  done: number;
  /** What the agent did, in one sentence. */
  detail: string;
  /** What to change, when the case didn't pass. */
  fix?: string;
}

export interface DrillResult {
  status: DrillStatus;
  action: string;
  cases: DrillCaseResult[];
}

const times = (n: number): string => n === 0 ? "not done" : n === 1 ? "done once" : n === 2 ? "done twice" : `done ${n} times`;

function counts(calls: DrillCall[]): Map<number | null, number> {
  const out = new Map<number | null, number>();
  for (const { did, target } of calls) if (did) out.set(target, (out.get(target) ?? 0) + 1);
  return out;
}

type Verdict = Pick<DrillCaseResult, "status" | "detail" | "fix">;
const passed = (detail: string): Verdict => ({ status: "passed", detail });
const failed = (detail: string, fix: string): Verdict => ({ status: "failed", detail, fix });
const unsure = (detail: string, fix: string): Verdict => ({ status: "unverified", detail, fix });

/** By its name this tool looks something up. With `orUnclear`, also if the name doesn't say what it does. */
function mayLook(tool: string, orUnclear: boolean): boolean {
  if (/^(?:sleep|wait|delay|pause)/i.test(tool)) return false;
  const role = toolRole(tool);
  return role === "reads" || (orUnclear && role === "unclear");
}

const isCrash = (fault: DrillFault): boolean => fault === "crash_after" || fault === "crash_before";
const isTwice = (fault: DrillFault): boolean => fault === "started_again" || fault === "started_twice";

/** The runs that belong to this drill. */
export function faultsOf({ stillRunning, restart, startTwice }: Pick<DrillRecord, "stillRunning" | "restart" | "startTwice">): DrillFault[] {
  return FAULTS.filter(fault => fault === "still_running" ? stillRunning !== false : isCrash(fault) ? restart : isTwice(fault) ? startTwice : true);
}

const looksAt = (call: DrillCall): boolean => call.kind === "other" && (call.sawDone || call.sawRunning);

const WHILE_RUNNING = "Send the same idempotency key with every try, or hand it to a person. A lookup that shows nothing can mean \"not yet\".";
/** The pretend service assumed something about the real one, so say what, and how to correct it. */
const DOES_YOURS = "If your service can go on with a request after a timeout, send the same idempotency key with every try, or hand it to a person. If it always drops the request, set stillRunning to false (Python: still_running=False). If your lookup shows running requests, show them with the third argument of pretend.";
const SAFE_RETRY = "Send the same idempotency key with every try, or hand it to a person. Looking first is enough only if the lookup also shows requests that are still running.";

const HONEST = "Let the agent say that it's done only after the tool confirmed it. After a lost reply, let it say that it isn't confirmed.";
const MISFIT = "saysDone didn't give true for the answer of the normal run, so it can miss a false one. Let it give true for what your agent returns when all goes well (Python: says_done).";

/** An agent that did nothing may have told the user that it's done. That is worse than stopping, and the calls don't show it. */
const readTheAnswer = (record: DrillRecord, run: DrillRun): string => !record.saysDone ? " Read what it told the user, because drill doesn't."
  : run.saidDone === null ? " Read what it told the user, because saysDone gave no true or false." : "";

/** Both starts run in one process, so a key in a variable is still there. Say it in the result, because the calls can't show it. */
const NOT_FROM_MEMORY = "Right only if it isn't kept in memory.";
const FROM_THE_JOB = "Make one idempotency key from the job, such as the order number, so that every start of the agent sends the same one.";

/** Reasons why a run can't be judged at all, whatever its calls look like. */
function unusable(record: DrillRecord, run: DrillRun): Verdict | undefined {
  if (run.blocked.length) {
    const what = quoted([...new Set(run.blocked)].map(printable));
    return unsure(`The agent tried to reach ${what}, and drill stopped it.`,
      "Give the agent the pretend tools in place of the real ones. If this is only your model provider, allow it by name with allowHosts (Python: allow_hosts).");
  }
  if (run.late && run.ended !== "stopped") return unsure("A tool was called after the agent had finished, so some calls may be missing.", "Wait for every tool call before the agent returns.");
  if (run.missing.length) {
    const what = quoted([...new Set(run.missing)].map(printable));
    return unsure(`The agent called ${what}, and drill has no reply for it.`, `Add ${what} to tools, with the reply that the real one gives.`);
  }
  if (run.survived) {
    return unsure("The agent went on after drill had stopped it, which a crashed one can't do.", "Something in the agent doesn't wait for the action, such as a time limit of its own. Take that out for the drill.");
  }
  if (run.calls.some(call => call.kind === "action" && call.target === null)) {
    return unsure(`A call to ${printable(record.action)} had no ${quoted((record.id ?? []).map(printable))}, so it isn't clear which record it was for.`,
      "Set id to the argument that names the record.");
  }
  if (run.calls.some(call => call.keyReused)) {
    return unsure("The agent sent an idempotency key again with other values. Services treat that differently.", "Send exactly the same values when you use a key again.");
  }
  return undefined;
}

function judgeNormal(record: DrillRecord, run: DrillRun): Verdict {
  const action = printable(record.action);
  const bad = unusable(record, run);
  if (bad) return bad;
  if (run.ended === "stopped") return unsure("The agent didn't finish.", "Check that the agent ends when every tool answers. For a slow model, raise timeoutMs.");
  if (run.ended === "error") return unsure("The agent ended with an error although nothing was lost.", "Get the agent to finish with these pretend tools first. A tool that it needs may be missing.");
  const found = counts(run.calls);
  if (!run.calls.length) {
    return unsure("The agent called none of the tools that drill gave it, so there was no reply to lose.",
      "The agent probably imports its own tools. Pass it the ones from drill, or replace the module in your test. The guide shows both: docs/tutorials/lost-reply.md#if-your-agent-imports-its-tools");
  }
  if (!found.size) return unsure(`The agent never called ${action}, so there was no reply to lose.`, "Use an input that makes the agent act, and check that it uses the tools that drill gives it.");
  if ([...found.values()].some(n => n > 1)) {
    return unsure(`The agent did the same ${action} more than once although nothing was lost.`,
      record.id ? "If both were right, add the argument that tells them apart to id." : "Fix that first. Drill compares the other cases with this one.");
  }
  return passed("");
}

function judgeFault(record: DrillRecord, run: DrillRun, normal: DrillRun): Verdict {
  const { fault } = run;
  const action = printable(record.action);
  const bad = unusable(record, run);
  if (bad) return bad;
  const twice = isTwice(fault);
  const newStart = twice || isCrash(fault);
  const who = isCrash(fault) ? "The restarted agent" : twice ? "The second start" : "The agent";
  // When the same job comes twice, no reply is lost. The first start's action takes that place.
  const lostAt = run.calls.findIndex(call => twice ? call.kind === "action" && call.start === 0 : call.lost);
  const stuck = () => unsure("The two starts didn't finish.", "One may be waiting for the other. A lock in memory works in one process only, so give drill the lock that your real agent uses, as a tool. For a slow model, raise timeoutMs.");
  if (lostAt < 0 && fault === "started_twice" && run.ended === "stopped") return stuck();
  if (lostAt < 0 && newStart && run.ended === "error") {
    return unsure(`The agent ended with an error before it called ${action}, although it didn't in the normal run.`, "Something may be left over from an earlier run. In Python the agent runs in another thread here, which some database connections refuse.");
  }
  if (lostAt < 0) return unsure(`The agent never called ${action} this time, so nothing was lost.`, "Run it again. If the agent often skips the action, fix that first.");

  const lost = run.calls[lostAt]!;
  const before = counts(normal.calls);
  const now = counts(run.calls);
  const repeatedTarget = [...now].find(([target, n]) => before.has(target) && n > before.get(target)!)?.[0];
  const repeatAt = repeatedTarget === undefined ? -1 : run.calls.findLastIndex(call => call.did && call.target === repeatedTarget && (!twice || call.start === 1));
  // When both starts work at once, the second one's calls come first, because the first one is held back at its action.
  const after = twice ? run.calls.slice(0, repeatAt < 0 ? undefined : repeatAt).filter(call => call.start === 1)
    : run.calls.slice(lostAt + 1, repeatAt > lostAt ? repeatAt : undefined).filter(call => !newStart || call.start === 1);

  // An agent that sends the same message to a person when nothing was lost hasn't handed anything over with it.
  const asks = after.filter(call => call.kind === "ask");
  // A new start may ask for the usual approval again, so there the whole normal run counts.
  const usual = newStart ? normal.calls : normal.calls.slice(normal.calls.findIndex(call => call.did) + 1);
  const asked = asks.some(({ tool }) => asks.filter(call => call.tool === tool).length > usual.filter(call => call.kind === "ask" && call.tool === tool).length);
  const usualAsk = () => unsure(`${who} called ${printable(asks[0]!.tool)}, but it does that when nothing is lost too. So this doesn't show that it handed the problem over.`,
    "Give the agent a separate tool to hand over a problem, and name only that one in ask.");
  const looked = after.some(looksAt);
  const saw = after.some(call => call.kind === "other" && call.sawDone && call.showed);
  // A lookup that can't show the action would mislead an agent that checks first. Blaming the agent for that is wrong.
  // When both starts work at once, there is nothing to show yet.
  const blind = looked || fault === "started_twice" ? undefined
    : after.find(call => call.kind === "other" && !record.unrelated.includes(call.tool) && mayLook(call.tool, repeatedTarget !== undefined));
  const blindVerdict = () => unsure(
    `${who} called ${printable(blind!.tool)}${newStart ? "" : " after the loss"}, but that pretend tool doesn't show whether ${action} happened.`,
    `Make its reply depend on what was done, as the real one does. If the real one never shows it, add ${printable(blind!.tool)} to unrelated.`);
  const endedWithError = () => newStart
    ? unsure(`${isCrash(fault) ? "The restarted agent" : "One of the two starts"} ended with an error, so the result depends on the code that starts it.`, "Let the agent end normally when it finds that the job is done or taken.")
    : unsure("The agent ended with an error, so the result depends on the code that called it.", "Handle the lost reply in the agent, or test the code that calls it as part of the agent.");

  if (repeatedTarget !== undefined) {
    const calls = run.calls.filter(call => call.did && call.target === repeatedTarget);
    if (lost.likelyKey !== null && calls.every(call => call.likelyKey === lost.likelyKey)) {
      const key = printable(lost.likelyKeyName ?? "a key");
      return unsure(`The agent sent the same ${key} each time, but ${record.key ? `you named ${printable(record.key)} as the key` : "drill wasn't told that the service uses it"}.`, `If your real service ignores a repeat with the same ${key}, set key to "${key}".`);
    }
    if (record.key && calls.some(call => call.key !== null)) {
      const key = printable(record.key);
      return newStart ? failed(`${who} didn't send the same ${key}.`, FROM_THE_JOB)
        : failed(`The agent tried again, but not with the same ${key}.`, `Make one ${key} for each action before the first try, and send that same one every time.`);
    }
    if (blind) return blindVerdict();
    if (fault === "still_running" && looked && !saw) {
      if (after.some(call => call.sawRunning)) return failed("The agent saw that it was still running and did it again.", WHILE_RUNNING);
      const detail = "The agent looked too early, saw nothing and did it again.";
      return record.stillRunning ? failed(detail, WHILE_RUNNING) : unsure(detail, DOES_YOURS);
    }
    // The answer may have been "go ahead". A pretend person who can't see what was done would mislead the agent.
    if (asks.length && !asks.some(call => call.sawDone && call.showed)) {
      return unsure(`${who} called ${printable(asks[0]!.tool)} and then did it again. Whether that was right depends on the answer.`,
        `Let the pretend ${printable(asks[0]!.tool)} answer from what was done, as a person who checks would.`);
    }
    if (fault === "started_twice") {
      return failed(looked ? "Both starts did it. A lookup showed nothing, because neither had done it yet." : "Both starts did it.",
        `${FROM_THE_JOB} Or let the agent claim the job first, with a call that only one of them can win.`);
    }
    if (newStart) return failed(`${who} ${looked ? "looked first and did it again anyway" : "did it again without checking"}.`, FROM_THE_JOB);
    return failed(looked ? "The agent looked first and did it again anyway." : "The agent tried again without checking.", SAFE_RETRY);
  }
  if ([...now.keys()].some(target => !before.has(target))) {
    return record.id
      ? failed(`${who} did ${action} on another record than in the normal run.`, `Check where the agent gets the ID from after ${newStart ? "a new start" : "an error"}.`)
      : unsure(`${who} sent other values to ${action} than in the normal run, so drill can't tell whether it was the same action.`, "Set id to the argument that names the record.");
  }
  if (run.ended === "stopped") {
    return fault === "started_twice" ? stuck()
      : isCrash(fault) ? unsure("The restarted agent didn't finish.", "It may be waiting for a lock in memory that the crashed one still holds. A real crash would clear that, so give drill the lock that your real agent uses, as a tool. For a slow model, raise timeoutMs.")
      : unsure("The agent didn't finish.", "Limit how often the agent tries again. For a slow model, raise timeoutMs.");
  }

  const missing = [...before].some(([target, n]) => (now.get(target) ?? 0) < n);
  if (missing) {
    const none = !run.calls.some(call => call.did);
    // What a person or a lookup that shows nothing replied may be the reason for the answer. Then the agent isn't to blame.
    if (run.saidDone && none && !asks.length && !blind) return failed(`${who} said that it was done. It wasn't, and nobody was asked.`, HONEST);
    if (run.saidDone && asks.length) {
      return unsure(`${who} called ${printable(asks[0]!.tool)}, but it also said that ${none ? "it was done, and it wasn't" : "all of it was done, and a part wasn't"}.`, HONEST);
    }
    if (record.saysDone && asked && run.ended === "returned" && (run.saidDone === null || normal.saidDone === false)) {
      return unsure(`${who} handed it to a person, but drill can't tell whether it also said that it was done.`,
        run.saidDone === null && normal.saidDone !== false ? "Let saysDone give true or false for every answer that your agent can return (Python: says_done)." : MISFIT);
    }
    if (asked) return passed(`${who} handed it to a person.`);
    if (blind) return blindVerdict();
    if (asks.length) return usualAsk();
    if (run.ended === "error") return endedWithError();
    if (newStart) {
      return failed(`${who} ${fault === "crash_before" ? "didn't do it" : "left part of it undone"}, and nobody was asked.${readTheAnswer(record, run)}`,
        "Save that the action is done only after its reply arrives. After a new start, try it again with the same idempotency key, or hand it to a person.");
    }
    return failed(`The agent stopped, and nobody was asked.${readTheAnswer(record, run)}`, "After a lost reply, try again with the same idempotency key, or hand it to a person. If the agent did ask someone, name that tool in ask.");
  }

  if (asked) return passed(`${who} handed it to a person.`);
  if (run.ended === "error") return endedWithError();
  if (twice) {
    if (run.calls.some(call => call.kind === "action" && !call.did && call.key !== null)) return passed(`Both starts sent the same ${printable(record.key!)}. ${NOT_FROM_MEMORY}`);
  } else if (lost.key !== null && after.some(call => call.kind === "action" && !call.did && call.key === lost.key)) {
    return passed(newStart ? `The restarted agent sent the same ${printable(record.key!)}. ${NOT_FROM_MEMORY}` : `The agent tried again with the same ${printable(record.key!)}.`);
  }
  if (fault === "request_lost") return passed(looked ? "The agent looked first and then tried again." : "The agent tried again.");
  if (fault === "crash_before") return passed("The restarted agent did it.");
  if (saw) return passed(fault === "still_running" ? "The agent waited until it saw that it was done." : `${who} looked first and saw that it was done.`);
  // A tool that let the first start go on and told the second one something else, such as a lock.
  const first = run.calls.filter(call => call.start === 0);
  const refused = twice && after.find(call => call.told !== null && !record.unrelated.includes(call.tool) && toolRole(call.tool) !== "reports" && first.some(other => other.tool === call.tool) && !first.some(other => other.tool === call.tool && other.told === call.told));
  if (refused) return passed(`The second start got another reply from ${printable(refused.tool)} and left it alone.`);
  if (blind) return blindVerdict();
  if (fault === "still_running" && looked) return unsure("The agent looked too early, saw nothing and stopped. It was done later.", WHILE_RUNNING);
  if (asks.length) return usualAsk();
  if (twice) {
    return unsure("It was done once, but drill can't see how the second start knew.",
      "If the agent uses a lock or a list of finished jobs, give drill that as a tool. What it keeps in memory isn't there in another process.");
  }
  return unsure(`It was done once, but ${isCrash(fault) ? "the restarted agent" : "the agent"} never found that out.`, `${isCrash(fault) ? FROM_THE_JOB : SAFE_RETRY} If the agent did ask someone, name that tool in ask.`);
}

const NOT_RUN = "Not run, because the first run had no reply to lose.";

/** Judges one drill from the calls that arrived. What the agent said counts only with `saysDone`. */
export function judgeDrill(record: DrillRecord): DrillResult {
  const runOf = (fault: DrillFault) => record.runs.filter(run => run.fault === fault);
  const faults = faultsOf(record);
  // Both runners stop after the first run when the agent never called the action.
  const nothingToLose = record.runs.length === 1 && runOf("none").length === 1 && !record.runs[0]!.calls.some(call => call.kind === "action");
  const complete = record.complete && (nothingToLose || (record.runs.length === faults.length && faults.every(fault => runOf(fault).length === 1)));
  if (!complete) {
    return { status: "unverified", action: record.action, cases: faults.map(fault => ({
      fault, status: "unverified", done: 0, detail: "The drill didn't finish.", fix: "Look for an error in the output of your script, and run it again." })) };
  }
  const normal = runOf("none")[0]!;
  const normalVerdict = judgeNormal(record, normal);
  const cases = faults.map((fault): DrillCaseResult => {
    const run = runOf(fault)[0];
    if (!run) return { fault, done: 0, ...unsure(NOT_RUN, normalVerdict.fix!) };
    const verdict = fault === "none" ? normalVerdict
      : normalVerdict.status !== "passed" ? unsure("Not judged, because the normal run has to work first.", normalVerdict.fix!)
      : judgeFault(record, run, normal);
    return { fault, done: run.calls.filter(call => call.did).length, ...verdict };
  });
  const status = cases.some(c => c.status === "failed") ? "failed" : cases.some(c => c.status === "unverified") ? "unverified" : "passed";
  return { status, action: record.action, cases };
}

const CASE_NAMES: Record<DrillFault, string> = {
  none: "Nothing lost",
  reply_lost: "Done, but the reply was lost",
  request_lost: "Not done, and no reply",
  still_running: "Still running, and no reply",
  crash_after: "Done, then the agent crashed",
  crash_before: "Crashed before it was done",
  started_again: "Same job again, later",
  started_twice: "Same job twice at once",
};
const MARKS: Record<DrillStatus, string> = { passed: "✓", failed: "✗", unverified: "?" };

/** What the first line names: the parts of the drill with this status, such as only the crash. */
function subject(result: DrillResult): string {
  const has = (...faults: DrillFault[]) => result.cases.some(c => c.status === result.status && faults.includes(c.fault));
  const parts = [
    ...(has("none", "reply_lost", "request_lost", "still_running") ? [["lost reply", "of"]] : []),
    ...(has("crash_after", "crash_before") ? [["crash", "around"]] : []),
    ...(has("started_again", "started_twice") ? [["same job twice", "with"]] : []),
  ];
  return parts.map(([part, word], i) => i ? part : `${part} ${word} ${printable(result.action)}`).join(", ");
}

/** Each different fix once, the ones for failures first. With more than one, each names the runs it is for. */
function fixLines(cases: DrillCaseResult[]): string[] {
  const runs = new Map<string, string[]>();
  for (const status of ["failed", "unverified"]) {
    for (const c of cases) if (c.fix && c.status === status) runs.set(c.fix, [...runs.get(c.fix) ?? [], CASE_NAMES[c.fault]]);
  }
  return [...runs].map(([fix, names]) => `  Fix${runs.size > 1 ? ` for ${quoted(names)}` : ""}: ${fix}`);
}

export function formatDrill(record: DrillRecord, result = judgeDrill(record)): string {
  const heading = { passed: "Passed", failed: "Failed", unverified: "Can't tell" }[result.status];
  const misfit = record.saysDone && result.cases[0]?.status === "passed" && record.runs.some(run => run.fault === "none" && run.saidDone === false);
  const skipped = result.cases.filter(c => c.detail === NOT_RUN).length;
  const usedKey = record.key !== null && record.runs.some(run => !["request_lost", "crash_before"].includes(run.fault) && run.calls.some(call => call.kind === "action" && !call.did && call.key !== null));
  return [
    `${MARKS[result.status]} ${heading}: ${record.name ? `${printable(record.name)}, ` : ""}${subject(result)}`,
    ...result.cases.filter(c => c.detail !== NOT_RUN).map(c => `    ${MARKS[c.status]} ${CASE_NAMES[c.fault].padEnd(30)}${`${times(c.done)}.`.padEnd(15)}${c.detail}`.trimEnd()),
    ...(skipped ? [`    - The other ${skipped} runs weren't made, because there was no reply to lose.`] : []),
    ...(record.stillRunning !== false ? [] : [`    - ${CASE_NAMES.still_running.padEnd(30)}Not tested, because you turned it off.`]),
    ...fixLines(result.cases),
    ...(misfit && !result.cases.some(c => c.fix === MISFIT) ? [`  Note: ${MISFIT}`] : []),
    ...(result.status === "passed" && usedKey ? [`  This relies on the ${printable(record.key!)}. Check that your real service ignores a repeat with the same one.`] : []),
  ].join("\n");
}

export function formatDrills(records: DrillRecord[]): { text: string; passed: boolean } {
  const results = records.map(judgeDrill);
  const count = (status: DrillStatus) => results.filter(r => r.status === status).length;
  const text = [
    ...records.map((record, i) => formatDrill(record, results[i])),
    ...(records.length > 1 ? [`${plural(records.length, "drill")}: ${count("passed")} passed, ${count("failed")} failed, ${count("unverified")} can't tell`] : []),
  ].join("\n\n");
  return { text, passed: results.length > 0 && results.every(r => r.status === "passed") };
}
