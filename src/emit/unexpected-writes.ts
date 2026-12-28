import type { CheckCaseDetail, CheckReport } from "../ir/contract.js";

/** One new tool that may have changed something in runs that passed. A green result must not hide it. */
export interface UnexpectedWrite { tool: string; runs: number; cases: string[]; text: string; howToFail: string }

const MAX_CASES = 3;

/** What every format shows beside the verdict. `tool` and `label` clean the names for formats that leave the machine. */
export function unexpectedWrites(
  report: CheckReport,
  cases: CheckCaseDetail[] = [],
  { tool = name => name, label = detail => detail.caseLabel }: { tool?: (name: string) => string; label?: (detail: CheckCaseDetail) => string } = {},
): UnexpectedWrite[] {
  const found = report.warnings.filter(({ kind }) => kind === "unexpected_write");
  return [...new Set(found.map(({ canonicalToolKey }) => canonicalToolKey!))].map(key => {
    const own = found.filter(warning => warning.canonicalToolKey === key);
    const runs = own.length;
    const names = cases.filter(detail => detail.selection !== "excluded" && detail.steps.some(step => step.canonicalToolKey === key)).map(label);
    // Several rules can judge one file, so the names are only given if they are those of the warnings.
    const listed = names.length === runs ? names : [];
    const where = listed.length ? ` (${listed.slice(0, MAX_CASES).join(", ")}${listed.length > MAX_CASES ? ` and ${listed.length - MAX_CASES} more` : ""})` : "";
    const allowed = own.some(({ metadata }) => metadata.allowedByFlag === true);
    return {
      tool: tool(key), runs, cases: listed,
      text: `${tool(key)} may have changed something else in ${runs} run${runs === 1 ? "" : "s"}${where}. The good runs never used it, and habaki doesn't check whether that was right.`,
      howToFail: allowed ? "To make this fail, learn the rule again without --allow-new-tools." : "To make this fail, learn the rule again with habaki protect --check-lookup --strict.",
    };
  });
}
