import type { NormalizedTrace } from "../ir/trace.js";

/** Far beyond any real tool payload, and well inside what the recursive analysis code can walk. */
export const MAX_NESTING_DEPTH = 500;

export class TraceDepthError extends Error {}

export function exceedsNestingDepth(value: unknown, limit = MAX_NESTING_DEPTH): boolean {
  if (!value || typeof value !== "object") return false;
  let level: object[] = [value];
  for (let depth = 1; level.length > 0; depth++) {
    if (depth > limit) return true;
    const next: object[] = [];
    for (const node of level) {
      for (const child of Array.isArray(node) ? node : Object.values(node)) {
        if (child && typeof child === "object") next.push(child);
      }
    }
    level = next;
  }
  return false;
}

/** Name the trace by position. Its ID and tool names are recorded data and stay out of errors. */
export function assertTraceDepth(traces: NormalizedTrace[]): void {
  traces.forEach((trace, index) => {
    const fail = (where: string): never => {
      throw new TraceDepthError(
        `Trace ${index + 1} has ${where} nested more than ${MAX_NESTING_DEPTH} levels deep, which habaki can't analyze. ` +
          "Remove that trace or flatten the value, then run the command again.",
      );
    };
    if (exceedsNestingDepth(trace.rootInput)) fail("an input");
    if (exceedsNestingDepth(trace.finalOutput)) fail("a final output");
    trace.steps.forEach((step, i) => {
      if (exceedsNestingDepth(step.input) || exceedsNestingDepth(step.rawInput)) fail(`the input of tool call ${i + 1}`);
      if (exceedsNestingDepth(step.output)) fail(`the output of tool call ${i + 1}`);
    });
  });
}
