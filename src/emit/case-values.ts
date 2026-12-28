import type { ChangedValues } from "../analyze/case-values.js";
import type { CostComparison } from "../analyze/efficiency.js";
import type { CaseValues } from "../ir/workflow.js";
import { ciLog, printable } from "../safe-text.js";

const MAX_CASES = 10;

const showNames = (names: string[]): string => names.map(name => name === "$" ? "an argument whose name isn't shown" : ciLog(printable(name))).join(", ");

export const listCases = (cases: ChangedValues[]): string => {
  const shown = cases.slice(0, MAX_CASES).map(({ case: label, tool, arguments: names, hidden }) =>
    `${label ?? "a case without a name that results can show"}: ${tool} (${showNames(names)})${hidden ? ", not recorded, so habaki can't tell" : ""}`);
  return shown.join("; ") + (cases.length > MAX_CASES ? `; and ${cases.length - MAX_CASES} more` : "");
};

/** What a comparison with a baseline says about the values of each case. It names arguments, and never a value. */
export function describeCaseValueChanges(e: CostComparison): Array<{ title: string; text: string }> {
  const notes: Array<{ title: string; text: string }> = [];
  if (e.changedValues?.length) {
    notes.push({
      title: "Changed values",
      text: `${listCases(e.changedValues)}. The saved good run of the same case sent something else. If the new value is right too, run habaki rebaseline with --keep-values.`,
    });
  }
  if (e.otherIds?.length) {
    notes.push({ title: "Another ID than the saved good run", text: `${listCases(e.otherIds)}. Look whether the agent picked the right one. This doesn't fail the check. Use --strict-values to make it fail.` });
  }
  if (e.otherChoices?.length) {
    notes.push({ title: "Other values, same IDs", text: `${listCases(e.otherChoices)}. The saved good run of the same case sent something else, and both can be right. This doesn't fail the check. Use --strict-values to make it fail.` });
  }
  if (e.addedOrLeftOut?.length) {
    notes.push({ title: "Arguments added or left out", text: `${listCases(e.addedOrLeftOut)}. The saved good run differs here. This doesn't fail the check.` });
  }
  if (e.valuesNotCompared) notes.push({ title: "Values not compared", text: e.valuesNotCompared });
  return notes;
}

/**
 * Puts a line under the verdict of a check that passed, when a case sent something else than its good run. The full
 * note is at the end of the comparison, where a reader who sees a pass doesn't look.
 */
export function withValueNote(rendered: string, e: CostComparison): string {
  const differing = [...(e.otherIds ?? []), ...(e.otherChoices ?? [])].filter(({ hidden }) => !hidden);
  if (!differing.length) return rendered;
  // Runs without a case name can't be told apart here, so they aren't counted.
  const named = new Set(differing.map(item => item.case));
  const count = named.has(undefined) ? "the cases" : named.size === 1 ? "1 case" : `${named.size} cases`;
  const titles = [...(e.otherIds?.length ? ["Another ID than the saved good run"] : []), ...(e.otherChoices?.length ? ["Other values, same IDs"] : [])];
  const note = `! Look at ${count} that sent something else than the saved good run. It can be right. See ${titles.map(title => `"${title}"`).join(" and ")} below.`;
  const [verdict, ...rest] = rendered.split("\n");
  return [verdict, note, ...rest].join("\n");
}

/** What `protect` and `rebaseline` say about the values they saved. */
export function describeSavedValues(caseValues: CaseValues[] = []): string {
  const cases = new Set(caseValues.flatMap(item => item.cases.map(({ key }) => key))).size;
  const compared = caseValues.filter(item => item.compared.length);
  if (!cases || !compared.length) {
    return cases ? "Values: nothing to compare. Every argument may differ from run to run, or describes a person."
      : "Values: not saved, because the runs have no recorded input. A run that picks the wrong item for its case can still pass.";
  }
  const free = caseValues.filter(item => item.notCompared.length);
  return [
    `Values: a later run with the same case name and the same input is compared with these. Another ID or value is a note, and --strict-values makes it fail (${cases} ${cases === 1 ? "case" : "cases"}, saved as short fingerprints).`,
    ...compared.map(({ tool, compared }) => `  Compared: ${tool} (${showNames(compared)})`),
    ...free.map(({ tool, notCompared }) => `  Not compared: ${tool} (${showNames(notCompared)})`),
  ].join("\n");
}
