import type { NormalizedStep } from "../ir/trace.js";

export interface RetryCollapseResult {
  /** Steps remaining after folding dropped transient retry attempts into the surviving final attempt. */
  cleanSteps: NormalizedStep[];
  /** Indices of dropped retry steps from the original scope step list. */
  droppedSteps: NormalizedStep[];
  retryWasteMs: number;
  retryWasteBytes: number;
}

export function canonicalJson(val: unknown): string {
  if (val === null || val === undefined) return "null";
  if (typeof val !== "object") return JSON.stringify(val);
  if (Array.isArray(val)) return "[" + val.map(canonicalJson).join(",") + "]";
  const obj = val as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return "{" + keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",") + "}";
}

function deepEqual(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

/**
 * Returns true when raw tool call arguments were actually observed (not stripped/missing).
 */
function hasObservedRawInput(step: NormalizedStep): boolean {
  if (step.hasIoPayload === false) return false;
  return step.input !== null || (step.rawInput !== null && step.rawInput !== undefined);
}

/**
 * Returns true when tool inputs can be reliably compared — either via observed raw arguments
 * OR via a per-trace salted `inputHash` (e.g. `tool.input_hash`) in metadata-only telemetry.
 * Prevents metadata-only null inputs from matching `null === null` as confirmed retries.
 */
function hasComparableInput(step: NormalizedStep): boolean {
  return Boolean(step.inputHash) || hasObservedRawInput(step);
}

/**
 * Collapses transient retries strictly within a single agentScopeId (SPEC §5.1):
 * - Same or immediately next turn (`step[j].turnIndex - step[i].turnIndex <= 1`)
 * - `step[i].isError === true` and same `canonicalToolKey`
 * - Both steps MUST have comparable inputs (observed raw args or per-trace `inputHash`);
 *   when both are missing, retry status is treated as unknown and NOT collapsed
 * - `sameArgs` (raw deepEqual or matching `inputHash`) OR (`step[i].errorClass === "validation"`)
 * - Explicitly preserves `http_404` / `enoent` fallback probes where arguments change target!
 * - Chains `i -> j -> k` cleanly into the surviving final attempt.
 */
export function collapseScopeRetries(scopeSteps: NormalizedStep[]): RetryCollapseResult {
  if (scopeSteps.length <= 1) {
    return {
      cleanSteps: [...scopeSteps],
      droppedSteps: [],
      retryWasteMs: 0,
      retryWasteBytes: 0,
    };
  }

  const droppedIndices = new Set<number>();
  const droppedSteps: NormalizedStep[] = [];
  let retryWasteMs = 0;
  let retryWasteBytes = 0;

  // Map surviving step index -> earliest failed attempt index
  const retryOrigin = new Map<number, number>();

  for (let i = 0; i < scopeSteps.length - 1; i++) {
    const curr = scopeSteps[i]!;
    if (!curr.isError || !hasComparableInput(curr)) continue;

    // Look for the next step of the same tool within the same or immediately next turn
    for (let j = i + 1; j < scopeSteps.length; j++) {
      const next = scopeSteps[j]!;
      if (next.turnIndex - curr.turnIndex > 1) break;
      if (next.canonicalToolKey !== curr.canonicalToolKey) continue;

      // Without comparable inputs on both calls, retry status is unknown
      const canCompareHash = Boolean(curr.inputHash && next.inputHash);
      const canCompareRaw = hasObservedRawInput(curr) && hasObservedRawInput(next);
      if (!canCompareHash && !canCompareRaw) break;

      const sameArgs = canCompareHash
        ? curr.inputHash === next.inputHash
        : deepEqual(curr.input ?? curr.rawInput, next.input ?? next.rawInput);
      const isFallbackProbe =
        (curr.errorClass === "http_404" || curr.errorClass === "enoent") && !sameArgs;

      if (isFallbackProbe) {
        // Legitimate control-flow probe (e.g., read override -> ENOENT -> read default): DO NOT collapse
        break;
      }

      const isValidationCorrection = curr.errorClass === "validation" && !sameArgs;
      if (sameArgs || isValidationCorrection) {
        droppedIndices.add(i);
        droppedSteps.push(curr);
        retryWasteMs += curr.durationMs ?? 0;
        retryWasteBytes += curr.outputBytes;
        const origin = retryOrigin.get(i) ?? curr.stepIndex;
        retryOrigin.set(j, origin);
        break;
      }
      break;
    }
  }

  const cleanSteps: NormalizedStep[] = [];
  for (let i = 0; i < scopeSteps.length; i++) {
    if (droppedIndices.has(i)) continue;
    const step = scopeSteps[i]!;
    const origin = retryOrigin.get(i);
    cleanSteps.push(origin !== undefined ? { ...step, retryOfStepIndex: origin } : step);
  }

  return { cleanSteps, droppedSteps, retryWasteMs, retryWasteBytes };
}
