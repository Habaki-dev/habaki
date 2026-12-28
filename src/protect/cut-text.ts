import { flattenObjectLeaves } from "../analyze/loops.js";
import type { NormalizedTrace } from "../ir/trace.js";

/*
 * Some tracing setups keep only the start of a long text. The ID is then missing from the lookup's reply, and inputs
 * that begin alike become the same one. Nothing else about such a recording looks wrong, so habaki has to say it.
 */

export interface CutTexts {
  /** Runs in which a call before the last one, or its reply, was cut. */
  calls: number;
  /** Runs with a cut input. */
  inputs: number;
  runs: number;
  /** The length at which texts stop, if they all stop at the same one. */
  length?: number;
}

const SHORTEST_LIMIT = 200;
const isRound = (length: number): boolean => length % 50 === 0 || Number.isInteger(Math.log2(length));
const textsIn = (data: unknown): string[] => flattenObjectLeaves(data).flatMap(({ value }) => typeof value === "string" ? [value] : []);

/**
 * The length at which every long text of the file stops. No text may be longer, and the length has to be a round number,
 * as people set one. Then either three different texts have it, or one that ends in dots.
 */
function commonLimit(texts: string[]): number | undefined {
  const longest = texts.reduce((most, text) => Math.max(most, text.length), 0);
  if (longest < SHORTEST_LIMIT || !isRound(longest)) return undefined;
  const at = new Set(texts.filter(text => text.length === longest));
  return at.size >= 3 || [...at].some(text => /(?:\.\.\.|…)$/.test(text)) ? longest : undefined;
}

export function findCutTexts(runs: NormalizedTrace[]): CutTexts | undefined {
  const root = runs.map(run => run.steps.filter(step => step.agentScopeId === "root"));
  const limit = commonLimit(runs.flatMap((run, i) => [run.rootInput, ...root[i]!.flatMap(step => [step.input, step.output])].flatMap(textsIn)));
  const isCut = (data: unknown): boolean => limit !== undefined && textsIn(data).some(text => text.length === limit);
  // The last call is the action or comes after it, so nothing was copied from its reply.
  const calls = root.filter(steps => steps.slice(0, -1).some(step => step.ioOmittedReason === "truncated" || isCut(step.output))).length;
  const inputs = runs.filter(run => run.inputTruncated || isCut(run.rootInput)).length;
  return calls || inputs ? { calls, inputs, runs: runs.length, ...(limit === undefined ? {} : { length: limit }) } : undefined;
}

export function describeCutTexts({ calls, inputs, runs, length }: CutTexts): string {
  const of = (count: number) => `in ${count} of ${runs} runs`;
  const what = [
    ...(calls ? [`a call before the action or its reply ${of(calls)}`] : []),
    ...(inputs ? [`the run's input ${of(inputs)}`] : []),
  ].join(", and ");
  return `This recording ${length === undefined ? "has texts that were cut short" : `seems to cut long texts at ${length.toLocaleString("en-US")} characters`}: ${what}. ` +
    "An ID that stood further on is missing from it. Turn off the limit or the preview mode in your tracing setup, so that it keeps the full text, and record the runs again.";
}
