import type { NormalizedTrace } from "../ir/trace.js";

export const WEEK_MS = 7 * 86_400_000;

function weekOf(trace: NormalizedTrace, end: number) {
  const start = Date.parse(trace.startedAt);
  if (start >= end - WEEK_MS && start < end) return "current";
  if (start >= end - 2 * WEEK_MS && start < end - WEEK_MS) return "previous";
  return null;
}

// Local stores generally return recent activity first. Keep reading past a
// full week until the other one has enough sessions or the store is exhausted.
export function weeklyLoadOptions(end: number, quota: number, onExcluded: () => void) {
  const counts = { current: 0, previous: 0 };
  return {
    limit: quota * 2,
    acceptTrace(trace: NormalizedTrace) {
      const week = weekOf(trace, end);
      if (!week) {
        onExcluded();
        return false;
      }
      if (counts[week] >= quota) return false;
      counts[week]++;
      return true;
    },
  };
}

export function splitWeeks(traces: NormalizedTrace[], end: number, limit = Infinity) {
  const weeks = { previous: [] as NormalizedTrace[], current: [] as NormalizedTrace[],
    previousCapped: false, currentCapped: false, excluded: 0 };
  for (const trace of traces) {
    const week = weekOf(trace, end);
    if (!week) weeks.excluded++;
    else if (weeks[week].length < limit) weeks[week].push(trace);
    else if (week === "previous") weeks.previousCapped = true;
    else weeks.currentCapped = true;
  }
  return weeks;
}
