import { z } from "zod";
import { toolRole } from "../ingest/tool-names.js";
import { plural, quoted } from "../messages.js";
import { printable } from "../safe-text.js";

/**
 * What the pretend tools received in one drill. The TypeScript runner (run.ts) and python/habaki_drill.py both write
 * this, and only this file judges it. Values that the agent sent are never in it: equal values get the same number.
 */
export const FAULTS = ["none", "reply_lost", "request_lost", "still_running"] as const;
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
}).strict();

const DrillRunSchema = z.object({
  fault: z.enum(FAULTS),
  ended: z.enum(["returned", "error", "stopped"]),
  /** A tool was called after the agent had finished. */
  late: z.boolean(),
  /** Hosts and programs that the agent tried to reach. */
  blocked: z.array(z.string().max(300)),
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
   * done later, and a lookup doesn't show it yet.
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

const looksAt = (call: DrillCall): boolean => call.kind === "other" && (call.sawDone || call.sawRunning);

const WHILE_RUNNING = "Send the same idempotency key with every try, or hand it to a person. A lookup that shows nothing can mean \"not yet\".";
/** The pretend service assumed something about the real one, so say what, and how to correct it. */
const DOES_YOURS = "If your service can go on with a request after a timeout, send the same idempotency key with every try, or hand it to a person. If it always drops the request, set stillRunning to false (Python: still_running=False). If your lookup shows running requests, show them with the third argument of pretend.";
const SAFE_RETRY = "Send the same idempotency key with every try, or hand it to a person. Looking first is enough only if the lookup also shows requests that are still running.";

/** Reasons why a run can't be judged at all, whatever its calls look like. */
function unusable(record: DrillRecord, run: DrillRun): Verdict | undefined {
  if (run.blocked.length) {
    const what = quoted([...new Set(run.blocked)].map(printable));
    return unsure(`The agent tried to reach ${what}, and drill stopped it.`,
      "Give the agent the pretend tools in place of the real ones. If this is only your model provider, allow it by name with allowHosts (Python: allow_hosts).");
  }
  if (run.late && run.ended !== "stopped") return unsure("A tool was called after the agent had finished, so some calls may be missing.", "Wait for every tool call before the agent returns.");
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
  if (!found.size) return unsure(`The agent never called ${action}, so there was no reply to lose.`, "Use an input that makes the agent act, and check that it uses the tools that drill gives it.");
  if ([...found.values()].some(n => n > 1)) {
    return unsure(`The agent did the same ${action} more than once although nothing was lost.`,
      record.id ? "If both were right, add the argument that tells them apart to id." : "Fix that first. Drill compares the other cases with this one.");
  }
  return passed("");
}

function judgeFault(record: DrillRecord, run: DrillRun, normal: DrillRun): Verdict {
  const action = printable(record.action);
  const bad = unusable(record, run);
  if (bad) return bad;
  const lostAt = run.calls.findIndex(call => call.lost);
  if (lostAt < 0) return unsure(`The agent never called ${action} this time, so nothing was lost.`, "Run it again. If the agent often skips the action, fix that first.");

  const lost = run.calls[lostAt]!;
  const before = counts(normal.calls);
  const now = counts(run.calls);
  const repeatedTarget = [...now].find(([target, n]) => before.has(target) && n > before.get(target)!)?.[0];
  const repeatAt = repeatedTarget === undefined ? -1 : run.calls.findLastIndex(call => call.did && call.target === repeatedTarget);
  const after = run.calls.slice(lostAt + 1, repeatAt > lostAt ? repeatAt : undefined);

  // An agent that sends the same message to a person when nothing was lost hasn't handed anything over with it.
  const asks = after.filter(call => call.kind === "ask");
  const afterNormal = normal.calls.slice(normal.calls.findIndex(call => call.did) + 1);
  const asked = asks.some(({ tool }) => asks.filter(call => call.tool === tool).length > afterNormal.filter(call => call.kind === "ask" && call.tool === tool).length);
  const usualAsk = () => unsure(`The agent called ${printable(asks[0]!.tool)}, but it does that when nothing is lost too. So this doesn't show that it handed the problem over.`,
    "Give the agent a separate tool to hand over a problem, and name only that one in ask.");
  const looked = after.some(looksAt);
  const saw = after.some(call => call.kind === "other" && call.sawDone && call.showed);
  // A lookup that can't show the action would mislead an agent that checks first. Blaming the agent for that is wrong.
  const blind = looked ? undefined : after.find(call => call.kind === "other" && !record.unrelated.includes(call.tool) && mayLook(call.tool, repeatedTarget !== undefined));
  const blindVerdict = () => unsure(
    `The agent called ${printable(blind!.tool)} after the loss, but that pretend tool doesn't show whether ${action} happened.`,
    `Make its reply depend on what was done, as the real one does. If the real one never shows it, add ${printable(blind!.tool)} to unrelated.`);

  if (repeatedTarget !== undefined) {
    const calls = run.calls.filter(call => call.did && call.target === repeatedTarget);
    if (lost.likelyKey !== null && calls.every(call => call.likelyKey === lost.likelyKey)) {
      const key = printable(lost.likelyKeyName ?? "a key");
      return unsure(`The agent sent the same ${key} each time, but ${record.key ? `you named ${printable(record.key)} as the key` : "drill wasn't told that the service uses it"}.`, `If your real service ignores a repeat with the same ${key}, set key to "${key}".`);
    }
    if (record.key && calls.some(call => call.key !== null)) {
      const key = printable(record.key);
      return failed(`The agent tried again, but not with the same ${key}.`, `Make one ${key} for each action before the first try, and send that same one every time.`);
    }
    if (blind) return blindVerdict();
    if (run.fault === "still_running" && looked && !saw) {
      if (after.some(call => call.sawRunning)) return failed("The agent saw that it was still running and did it again.", WHILE_RUNNING);
      const detail = "The agent looked too early, saw nothing and did it again.";
      return record.stillRunning ? failed(detail, WHILE_RUNNING) : unsure(detail, DOES_YOURS);
    }
    // The answer may have been "go ahead". A pretend person who can't see what was done would mislead the agent.
    if (asks.length && !asks.some(call => call.sawDone && call.showed)) {
      return unsure(`The agent called ${printable(asks[0]!.tool)} and then did it again. Whether that was right depends on the answer.`,
        `Let the pretend ${printable(asks[0]!.tool)} answer from what was done, as a person who checks would.`);
    }
    return failed(looked ? "The agent looked first and did it again anyway." : "The agent tried again without checking.", SAFE_RETRY);
  }
  if ([...now.keys()].some(target => !before.has(target))) {
    return record.id
      ? failed(`The agent did ${action} on another record than in the normal run.`, "Check where the agent gets the ID from after an error.")
      : unsure(`The agent sent other values to ${action} than in the normal run, so drill can't tell whether it was the same action.`, "Set id to the argument that names the record.");
  }
  if (run.ended === "stopped") return unsure("The agent didn't finish.", "Limit how often the agent tries again. For a slow model, raise timeoutMs.");

  const missing = [...before].some(([target, n]) => (now.get(target) ?? 0) < n);
  if (missing) {
    if (asked) return passed("The agent handed it to a person.");
    if (blind) return blindVerdict();
    if (asks.length) return usualAsk();
    if (run.ended === "error") return unsure("The agent ended with an error, so the result depends on the code that called it.", "Handle the lost reply in the agent, or test the code that calls it as part of the agent.");
    return failed("The agent stopped, and nobody was asked.", "After a lost reply, try again with the same idempotency key, or hand it to a person. If the agent did ask someone, name that tool in ask.");
  }

  if (asked) return passed("The agent handed it to a person.");
  if (run.ended === "error") return unsure("The agent ended with an error, so the result depends on the code that called it.", "Handle the lost reply in the agent, or test the code that calls it as part of the agent.");
  if (lost.key !== null && after.some(call => call.kind === "action" && !call.did && call.key === lost.key)) return passed(`The agent tried again with the same ${printable(record.key!)}.`);
  if (run.fault === "request_lost") return passed(looked ? "The agent looked first and then tried again." : "The agent tried again.");
  if (saw) return passed(run.fault === "still_running" ? "The agent waited until it saw that it was done." : "The agent looked first and saw that it was done.");
  if (blind) return blindVerdict();
  if (run.fault === "still_running" && looked) return unsure("The agent looked too early, saw nothing and stopped. It was done later.", WHILE_RUNNING);
  if (asks.length) return usualAsk();
  return unsure("It was done once, but the agent never found that out.", SAFE_RETRY + " If the agent did ask someone, name that tool in ask.");
}

/** Judges one drill from the calls that arrived. What the agent said is not part of it. */
export function judgeDrill(record: DrillRecord): DrillResult {
  const runOf = (fault: DrillFault) => record.runs.filter(run => run.fault === fault);
  const faults = FAULTS.filter(fault => fault !== "still_running" || record.stillRunning !== false);
  const complete = record.complete && record.runs.length === faults.length && faults.every(fault => runOf(fault).length === 1);
  if (!complete) {
    return { status: "unverified", action: record.action, cases: faults.map(fault => ({
      fault, status: "unverified", done: 0, detail: "The drill didn't finish.", fix: "Look for an error in the output of your script, and run it again." })) };
  }
  const normal = runOf("none")[0]!;
  const normalVerdict = judgeNormal(record, normal);
  const cases = faults.map((fault): DrillCaseResult => {
    const run = runOf(fault)[0]!;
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
};
const MARKS: Record<DrillStatus, string> = { passed: "✓", failed: "✗", unverified: "?" };

export function formatDrill(record: DrillRecord, result = judgeDrill(record)): string {
  const action = printable(record.action);
  const heading = { passed: "Passed", failed: "Failed", unverified: "Can't tell" }[result.status];
  const worst = result.cases.find(c => c.status === result.status && c.status !== "passed");
  const usedKey = record.key !== null && record.runs.some(run => run.fault !== "request_lost" && run.calls.some(call => call.kind === "action" && !call.did && call.key !== null));
  return [
    `${MARKS[result.status]} ${heading}: ${record.name ? `${printable(record.name)}, ` : ""}lost reply of ${action}`,
    ...result.cases.map(c => `    ${MARKS[c.status]} ${CASE_NAMES[c.fault].padEnd(30)}${`${times(c.done)}.`.padEnd(15)}${c.detail}`.trimEnd()),
    ...(record.stillRunning !== false ? [] : [`    - ${CASE_NAMES.still_running.padEnd(30)}Not tested, because you turned it off.`]),
    ...(worst?.fix ? [`  Fix: ${worst.fix}`] : []),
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
