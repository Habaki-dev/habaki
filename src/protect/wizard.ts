import { createInterface } from "node:readline";
import { labelCases } from "../analyze/case-names.js";
import { ScanPrivacySession } from "../analyze/redact.js";
import { quoteArg } from "../messages.js";
import type { HabakiConfig } from "../config.js";
import type { BehavioralContractFile } from "../ir/contract.js";
import type { NormalizedTrace } from "../ir/trace.js";
import { isCountField, readCode } from "../analyze/reply-fields.js";
import { describeSuccess } from "../ir/contract.js";
import { describeFlagged, describeStopped, eligible, needsLookupFlag, ReviewError, reviewWorkflow, splitAutoHoldout, type Choices, type SkippedAction } from "./review.js";

export interface WizardIo {
  ask: (question: string) => Promise<string>;
  print: (line: string) => void;
}

export interface WizardResult {
  train: NormalizedTrace[];
  held: NormalizedTrace[];
  choices: Choices;
  contract: BehavioralContractFile;
  usedWizard: boolean;
}

function createTtyIo(): { io: WizardIo; close: () => void } {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let closed = false;
  rl.once("close", () => { closed = true; });
  return {
    io: {
      ask(question: string): Promise<string> {
        if (closed) return Promise.resolve("");
        return new Promise<string>(resolve => {
          const onClose = () => resolve("");
          rl.once("close", onClose);
          rl.question(question, answer => {
            rl.off("close", onClose);
            resolve(answer);
          });
        });
      },
      print(line: string) {
        console.log(line);
      },
    },
    close() {
      rl.close();
    },
  };
}

function safeTagCounts(traces: NormalizedTrace[]): Array<{ tag: string; total: number; withTools: number }> {
  const privacy = new ScanPrivacySession();
  const map = new Map<string, { tag: string; total: number; withTools: number }>();
  for (const trace of traces) {
    const hasTools = trace.steps.some(s => s.agentScopeId === "root");
    const seen = new Set<string>();
    for (const raw of trace.tags) {
      const tag = raw.trim();
      const lower = tag.toLowerCase();
      if (!tag || seen.has(lower) || lower.startsWith("case:") || tag.includes(",")) continue;
      if (privacy.sanitizeLabel(tag, "scope") !== tag) continue;
      seen.add(lower);
      const entry = map.get(lower) ?? { tag, total: 0, withTools: 0 };
      entry.total++;
      if (hasTools) entry.withTools++;
      map.set(lower, entry);
    }
  }
  return [...map.values()].sort((a, b) => b.withTools - a.withTools || b.total - a.total || a.tag.localeCompare(b.tag));
}

const MAX_RUNS_SHOWN = 10;

/** Names the runs that never took the action. Case tags come from the export, so print this in a terminal only. */
export function describeSkipped({ tool, runs }: SkippedAction): string {
  // A tag is free text, so drop anything that could move the cursor or hide part of the line.
  const shown = runs.slice(0, MAX_RUNS_SHOWN).map(run => run.replace(/[^\p{L}\p{N}\p{P}\p{S} ]/gu, "").slice(0, 60));
  return `Never called ${tool}: ${shown.join(", ")}${runs.length > shown.length ? ` and ${runs.length - shown.length} more` : ""}`;
}

/** What a choice of tags makes habaki check, in words. */
export function describeTagChoice({ selectorTags, forbidTags }: Partial<Choices>, tool: string): string {
  const names = (tags: string[]) => tags.map(tag => `"${tag}"`).join(" or ");
  if (!selectorTags?.length) return `runs tagged ${names(forbidTags ?? [])} must never call ${tool}, and all other runs must call it`;
  return `runs tagged ${names(selectorTags)} must call ${tool}, and ${forbidTags?.length ? `runs tagged ${names(forbidTags)}` : "all other runs"} must never call it`;
}

function describeAlternative(alt: Partial<Choices>): string {
  const parts: string[] = [];
  if (alt.tool) parts.push(`tool ${alt.tool}`);
  if (alt.arg) parts.push(`arg "${alt.arg}"`);
  if (alt.successPath) {
    if (alt.successArg !== undefined) {
      parts.push(`${describeSuccess({ successPath: alt.successPath, successArg: alt.successArg })}`);
    } else if (alt.successText !== undefined) {
      parts.push(`reply at ${describeSuccess({ successPath: alt.successPath, successText: alt.successText })}`);
    } else if (alt.successPresent && (isCountField(alt.successPath) || readCode(alt.successPath, 200))) {
      parts.push(`${describeSuccess({ successPath: alt.successPath, successPresent: true })} (--success-present '${alt.successPath}')`);
    } else if (alt.successPresent) {
      parts.push(`any value at ${alt.successPath}, if the tool only returns one on success (--success-present '${alt.successPath}')`);
    } else {
      const val = typeof alt.successEquals === "string"
        ? JSON.stringify(alt.successEquals)
        : String(alt.successEquals ?? true);
      parts.push(`${alt.successPath} = ${val}`);
    }
  }
  return parts.join(" · ") || "default option";
}

function dedupeAlternatives(alts: Array<Partial<Choices>>): Array<Partial<Choices>> {
  const seen = new Set<string>();
  const out: Array<Partial<Choices>> = [];
  for (const alt of alts) {
    const key = JSON.stringify([alt.tool, alt.arg, alt.successPath, alt.successEquals, alt.successPresent, alt.successText, alt.successArg]);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(alt);
  }
  return out;
}

async function pickFromList<T>(
  io: WizardIo,
  header: string,
  items: Array<{ label: string; value: T }>,
): Promise<T | null> {
  io.print("");
  io.print(header);
  items.forEach((item, i) => io.print(`  ${i + 1}. ${item.label}`));
  io.print(`  ${items.length + 1}. Cancel`);
  // Enter must not approve something that nobody read.
  const raw = (await io.ask("Choice [cancel] > ")).trim();
  const idx = Number(raw);
  if (!raw || !Number.isInteger(idx) || idx < 1 || idx > items.length) return null;
  return items[idx - 1]!.value;
}

function summarizeLoadedRuns(traces: NormalizedTrace[]): string {
  const withTools = traces.filter(t => t.steps.some(s => s.agentScopeId === "root"));
  const noTools = traces.length - withTools.length;
  const { labels } = labelCases(traces);
  const noToolLabels = traces
    .map((t, i) => ({ t, i }))
    .filter(({ t }) => !t.steps.some(s => s.agentScopeId === "root"))
    .map(({ i }) => labels[i]!.replace(/^Case #/, "run #"));
  const commonSeq = withTools.length > 0
    ? [...new Set(withTools[0]!.steps.filter(s => s.agentScopeId === "root").map(s => s.canonicalToolKey))].join(" → ")
    : "";
  const parts = [`Read ${traces.length} run${traces.length === 1 ? "" : "s"}`];
  if (withTools.length) {
    parts.push(`${withTools.length} called tools${commonSeq ? ` (${commonSeq})` : ""}`);
  }
  if (noTools) {
    const sample = noToolLabels.length <= 3 ? ` (${noToolLabels.join(", ")})` : "";
    parts.push(`${noTools} made no tool calls${sample}`);
  }
  return parts.join(" · ");
}

/** The plain rule with its extra step, or undefined if these runs don't show one ID that it could check. */
function learnWithId(train: NormalizedTrace[], held: NormalizedTrace[], config: HabakiConfig, choices: Choices, log: (line: string) => void) {
  const withId = { ...choices, idSeenEarlier: true };
  try {
    const contract = reviewWorkflow(train, held, config, withId, log);
    return { contract, choices: withId, arg: contract.contracts[0]!.hardInvariants.outcome!.requiredArgPath };
  } catch (error) {
    if (error instanceof ReviewError) return undefined;
    throw error;
  }
}

/**
 * Interactive local TTY guided wizard for `habaki protect`.
 * Never runs in pipes, CI, `--approve`, or `--diagnose`. Keeps all trace inspection in RAM.
 */
export async function runGuidedReview(params: {
  allSingleFile?: NormalizedTrace[];
  train: NormalizedTrace[];
  held: NormalizedTrace[];
  config: HabakiConfig;
  initialChoices: Choices;
  io?: WizardIo;
}): Promise<WizardResult | null> {
  const tty = params.io ? null : createTtyIo();
  const io = params.io ?? tty!.io;
  try {
    let choices: Choices = { ...params.initialChoices };
    let train = params.train;
    let held = params.held;
    let usedWizard = false;

    const initialAll = params.allSingleFile ?? [...train, ...held];
    io.print(summarizeLoadedRuns(initialAll));

    const resplitIfSingleFile = () => {
      if (!params.allSingleFile) return;
      const split = splitAutoHoldout(params.allSingleFile, choices.selectorTags, choices.forbidTags);
      train = split.train;
      held = split.held;
    };

    const previewLines: string[] = [];
    let contract: BehavioralContractFile | null = null;

    for (let step = 0; step < 6; step++) {
      previewLines.length = 0;
      try {
        contract = reviewWorkflow(train, held, params.config, choices, line => previewLines.push(line));
        break;
      } catch (error) {
        if (!(error instanceof ReviewError)) throw error;

        // Some runs never took the action. That can be right, or it can be the bug, so nothing is chosen for the person.
        if (error.code === "skipped_action" && error.skipped && error.alternatives.length) {
          const { skipped } = error;
          const total = skipped.acted + skipped.runs.length;
          const picked = await pickFromList(
            io,
            `${skipped.runs.length} of ${total} runs never called ${skipped.tool}${describeStopped(skipped)}\n${describeSkipped(skipped)}\n` +
              "Were they right not to act? If one of them should have acted, cancel and fix that first.\n" +
              "Use only tags that your test sets before the run. A tag that the agent sets can hide its own mistake.",
            error.alternatives.map(alt => ({ label: `Yes, ${describeTagChoice(alt, skipped.tool)}`, value: alt })),
          );
          if (!picked) return null;
          choices = { ...choices, ...picked };
          resplitIfSingleFile();
          usedWizard = true;
          continue;
        }

        // 1. Scope selection (no-op cases / mixed workflows / verification failure with tag partition)
        const needsScope =
          !choices.selectorTags &&
          (error.code === "noop_cases" || error.code === "mixed_workflows" || error.code === "verification_failed");
        if (needsScope) {
          const allTraces = params.allSingleFile ?? [...train, ...held];
          const minNeeded = params.allSingleFile ? 4 : 3;
          const tagCandidates = safeTagCounts(allTraces).filter(t => {
            if (t.withTools < minNeeded || t.total >= allTraces.length) return false;
            if (!params.allSingleFile) {
              return eligible(train, [t.tag]).length >= 3 && eligible(held, [t.tag]).length >= 1;
            }
            return true;
          });
          if (tagCandidates.length > 0) {
            const picked = await pickFromList(
              io,
              "Which runs are supposed to perform the action?\n(Some runs in this export do something else.)",
              tagCandidates.map(t => ({
                label: `Tag "${t.tag}": ${t.withTools} run${t.withTools === 1 ? "" : "s"} with tool calls (${t.total} total)`,
                value: t.tag,
              })),
            );
            if (!picked) return null;
            choices = { ...choices, selectorTags: [picked] };
            resplitIfSingleFile();
            usedWizard = true;
            continue;
          }
        }

        // 2. Ambiguous target / arg / acknowledgement or non-empty receipt confirmation
        const alts = dedupeAlternatives(error.alternatives).filter(alt =>
          alt.tool !== undefined || alt.arg !== undefined || alt.successPath !== undefined || alt.successEquals !== undefined,
        );
        if (alts.length > 0 && (
          error.code === "ambiguous_target" ||
          error.code === "ambiguous_acknowledgement" ||
          error.code === "ack_other_field" ||
          error.code === "ack_negative_field" ||
          error.code === "ack_inverted" ||
          error.code === "ack_text" ||
          error.code === "ack_present_only" ||
          error.code === "ack_unchanged"
        )) {
          const action = error.tool ?? "the action";
          const heading = error.code === "ack_text"
            ? `How should habaki confirm that ${action} succeeded?\n(This tool answers in words. Below is the wording that every good run shares: # is a number or an ID, * is a word that can differ, and ... is any text.\nAny other reply will fail. Pick it only if a reply about a failure could never fit it.)`
            : error.code === "ack_unchanged"
            ? `The reply of ${action} doesn't show that it worked. It only has values that the agent sent, or that the lookup returned before.\nThe best fix is to cancel and have the tool return a field about the change, such as {"ok": true}.\nTo save a rule that checks the call but not its result, pick a field.`
            : error.code === "ack_present_only"
            ? `How should habaki confirm that ${action} succeeded?\n(This tool returns an ID, a number or a similar value, not true or false. Pick a field that is missing or different when the action fails. A count of 0 and an error code fail.)`
            : error.code === "ambiguous_target"
              ? error.tool
                ? `Should habaki protect another tool than ${error.tool}?\n(It may well be the action, but habaki can't check it: nothing that it sends comes from an earlier lookup, or it runs more than once.)`
                : "Which tool is the action that must happen?\n(More than one of the tools in your training runs could be it. The others won't be required.)"
              : `Which reply field proves that ${action} succeeded?`;
          const picked = await pickFromList(
            io,
            heading,
            alts.map(alt => ({ label: describeAlternative(alt), value: alt })),
          );
          if (!picked) return null;
          choices = { ...choices, ...picked };
          usedWizard = true;
          continue;
        }

        if (error.code === "older_lookup" || error.code === "other_lookup") {
          const accept = await pickFromList(
            io,
            `${error.message.split(" If ")[0]}\n${error.code === "older_lookup" ? "Is acting on an earlier lookup right in this workflow?" : "Is acting on another record than the input names right in this workflow?"}`,
            [{ label: "Yes, accept any record that the run looked up (--allow-older-lookup)", value: true }],
          );
          if (!accept) return null;
          choices = { ...choices, allowOlderLookup: true };
          usedWizard = true;
          continue;
        }

        // Nobody but the person can say that such a call is right, so each one is named and Enter cancels.
        if (error.code === "flagged_call" && error.flagged && error.alternatives.length) {
          const accept = await pickFromList(
            io,
            `The safety checks stop calls in your good runs:\n${describeFlagged(error.flagged).map(line => `  ${line}`).join("\n")}\n` +
              "Are these calls right for this agent? The saved rule and every check result will show what you accept.\n" +
              "From then on, habaki doesn't judge what such a call of that tool does. Common destructive commands, credential files and cloud metadata still fail. Other dangerous commands, such as terraform destroy, don't.",
            [{ label: "Yes, accept these kinds of call for these tools", value: true }],
          );
          if (!accept) return null;
          choices = { ...choices, ...error.alternatives[0] };
          usedWizard = true;
          continue;
        }

        if (error.onlyOnce) {
          const accept = await pickFromList(
            io,
            `${error.message}\n\nhabaki can still learn the plain rule: ${error.onlyOnce} runs exactly once, and its reply shows no failure.\n` +
              "It doesn't find a wrong ID, a wrong amount, a lookup that was skipped or another tool that did harm.",
            [{ label: "Yes, learn the plain rule (without --check-lookup)", value: true }],
          );
          if (!accept) return null;
          const { selectorTags, forbidTags, forbidExcluded, strict, showCaseNames } = choices;
          choices = { selectorTags, forbidTags, forbidExcluded, strict, showCaseNames, tool: error.onlyOnce, onlyOnce: true };
          usedWizard = true;
          continue;
        }

        // Unrecoverable error — let caller display the exact ReviewError message.
        throw error;
      }
    }

    if (!contract) return null;

    // 3. Bonus safety check: if selectorTags excluded cases that made 0 writes and no forbid rule is set yet, offer it!
    const outcome = contract.contracts[0]?.hardInvariants.outcome;
    if (outcome && choices.selectorTags?.length && !choices.forbidTags?.length && !choices.forbidExcluded) {
      const allTraces = [...train, ...held];
      const eligibleSet = new Set(eligible(allTraces, choices.selectorTags));
      const excludedTraces = allTraces.filter(t => !eligibleSet.has(t));
      const cleanExcluded = excludedTraces.length > 0 &&
        excludedTraces.every(t => !t.steps.some(s => s.canonicalToolKey === outcome.canonicalToolKey));
      if (cleanExcluded) {
        const selectedLower = new Set(choices.selectorTags.map(t => t.toLowerCase()));
        const exclTags = safeTagCounts(excludedTraces)
          .filter(t => !selectedLower.has(t.tag.toLowerCase()) && t.total === excludedTraces.length);
        const LEAVE_UNCHECKED = Symbol("leave_unchecked");
        const options: Array<{ label: string; value: Partial<Choices> | typeof LEAVE_UNCHECKED }> = [];
        if (exclTags.length === 1) {
          options.push({
            label: `Yes, runs tagged "${exclTags[0]!.tag}" must never call ${outcome.canonicalToolKey} (--forbid-tag ${exclTags[0]!.tag})`,
            value: { forbidTags: [exclTags[0]!.tag] },
          });
        }
        options.push({
          label: `Yes, all ${excludedTraces.length} other run${excludedTraces.length === 1 ? "" : "s"} must never call ${outcome.canonicalToolKey} (--forbid-excluded)`,
          value: { forbidExcluded: true },
        });
        options.push({
          label: "No, leave other runs unchecked",
          value: LEAVE_UNCHECKED,
        });
        const picked = await pickFromList(
          io,
          `Should the ${excludedTraces.length} other run${excludedTraces.length === 1 ? "" : "s"} be blocked from calling ${outcome.canonicalToolKey}?\n(None of them called ${outcome.canonicalToolKey} in your examples. If one of them should have, cancel and fix that first.)`,
          options,
        );
        if (picked === null) return null;
        if (picked !== LEAVE_UNCHECKED) {
          choices = { ...choices, ...picked };
          usedWizard = true;
          previewLines.length = 0;
          contract = reviewWorkflow(train, held, params.config, choices, line => previewLines.push(line));
        }
      }
    }

    // The extra step of the plain rule. Enter leaves it out, and the rule still has to be approved.
    if (choices.onlyOnce && !choices.idSeenEarlier) {
      const lines: string[] = [];
      const seen = learnWithId(train, held, params.config, choices, line => lines.push(line));
      const answer = seen && (await io.ask(
        `\nAlso fail a run if its "${seen.arg}" is nowhere earlier in the run? That finds an ID that the agent made up,\n` +
        "but not a wrong one that the run also shows. (--id-seen-earlier) [y/N] > ")).trim().toLowerCase();
      if (seen && (answer === "y" || answer === "yes")) {
        choices = seen.choices;
        contract = seen.contract;
        previewLines.splice(0, previewLines.length, ...lines);
        usedWizard = true;
      }
    }

    for (const line of previewLines) io.print(line);
    if (usedWizard) {
      const flags: string[] = [];
      if (choices.selectorTags?.length) flags.push(`--selector-tag ${choices.selectorTags.join(",")}`);
      if (choices.forbidTags?.length) flags.push(`--forbid-tag ${choices.forbidTags.join(",")}`);
      if (choices.forbidExcluded) flags.push("--forbid-excluded");
      if (choices.tool) flags.push(`--require-outcome ${choices.tool}`);
      if (choices.arg) flags.push(`--required-arg ${choices.arg}`);
      if (choices.successPresent && choices.successPath) {
        flags.push(`--success-present '${choices.successPath}'`);
      } else {
        if (choices.successPath && !(choices.successText !== undefined && choices.successPath === "$")) flags.push(`--success-path '${choices.successPath}'`);
        if (choices.successArg !== undefined) flags.push(`--success-arg ${choices.successArg}`);
        if (choices.successText !== undefined) flags.push(`--success-text ${quoteArg(choices.successText)}`);
        if (choices.successEquals === false || typeof choices.successEquals === "string") {
          flags.push(`--success-equals ${choices.successEquals}`);
        }
      }
      if (choices.refusedPath) flags.push(`--refused-path '${choices.refusedPath}'`);
      if (choices.refusedPath && choices.refusedEquals !== undefined && choices.refusedEquals !== true) flags.push(`--refused-equals ${choices.refusedEquals}`);
      if (choices.allowOlderLookup) flags.push("--allow-older-lookup");
      if (needsLookupFlag(choices)) flags.push("--check-lookup");
      if (choices.idSeenEarlier) flags.push("--id-seen-earlier");
      if (choices.fixedArgs?.length) flags.push(`--fixed-arg ${choices.fixedArgs.join(",")}`);
      if (choices.showCaseNames) flags.push("--show-case-names");
      for (const { tool, kind } of choices.acceptCalls ?? []) flags.push(`--accept-call ${quoteArg(`${tool}=${kind}`)}`);
      if (flags.length) io.print(`Selected flags · ${flags.join(" ")}`);
    }

    return { train, held, choices, contract, usedWizard };
  } finally {
    tty?.close();
  }
}
