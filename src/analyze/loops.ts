import type { NormalizedStep } from "../ir/trace.js";
import { MAX_ARRAY_ITEMS, MAX_PATH_DEPTH } from "./key-shape.js";
import { ScanPrivacySession } from "./redact.js";
import { canonicalJson } from "./retries.js";

export type LiftedItem =
  | {
      kind: "Call";
      toolKey: string;
      step: NormalizedStep;
      /** Token used for skeleton clustering (`toolKey`). */
      skeletonToken: string;
    }
  | {
      kind: "Par";
      children: LiftedItem[];
      skeletonToken: string;
    }
  | {
      kind: "ForEach";
      toolKey: string;
      steps: NormalizedStep[];
      itemArgPath: string;
      /** Raw argument key. RAM only: the report path is gated once all runs in the cluster are known. */
      itemArgKey: string;
      sourceStepIndex: number;
      sourceArrayPath: string;
      /** Raw path of the source array. RAM only, like `itemArgKey`. */
      sourceArraySegments: string[];
      observedParallel: boolean;
      skeletonToken: string;
    }
  | {
      kind: "WhilePaginate";
      toolKey: string;
      steps: NormalizedStep[];
      cursorArg: string;
      /** Raw argument key. RAM only, like `itemArgKey`. */
      cursorArgKey: string;
      mode: "cursor" | "offset_page";
      nextCursorPath?: string;
      /** Raw path of the next cursor. RAM only, like `itemArgKey`. */
      nextCursorSegments?: string[];
      /** Synthetic merged pages output exposed to downstream def-use as `pages[*]`. */
      mergedPagesOutput: { pages: unknown[] };
      skeletonToken: string;
    }
  | {
      /** Consecutive same-tool calls (metadata-only bursts or homogeneous parallel fan-outs). */
      kind: "RepeatedBurst";
      toolKey: string;
      steps: NormalizedStep[];
      observedParallel?: boolean;
      skeletonToken: string;
    };

export interface LoopLiftResult {
  items: LiftedItem[];
  unfoldedNestedLoops: string[];
}

const PAGINATION_ARG_RE = /^(page|offset|skip|start|cursor|token|next_?cursor|page_?token)$/i;

export interface LeafEntry {
  pathSegments: string[];
  value: unknown;
}

export function flattenObjectLeaves(
  val: unknown,
  prefix: string[] = [],
  maxDepth = MAX_PATH_DEPTH,
  out: LeafEntry[] = [],
): LeafEntry[] {
  if (val === null || val === undefined || typeof val !== "object") {
    out.push({ pathSegments: prefix, value: val });
    return out;
  }
  if (prefix.length >= maxDepth) {
    out.push({ pathSegments: prefix, value: val });
    return out;
  }
  if (Array.isArray(val)) {
    for (let i = 0; i < Math.min(val.length, MAX_ARRAY_ITEMS); i++) {
      flattenObjectLeaves(val[i], [...prefix, `[${i}]`], maxDepth, out);
    }
    return out;
  }
  const obj = val as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    flattenObjectLeaves(obj[k], [...prefix, k], maxDepth, out);
  }
  return out;
}

interface ArraySourceCandidate {
  sourceStepIndex: number;
  arrayPath: string;
  segments: string[];
  values: Set<string>;
}

function collectProducerArrays(priorSteps: NormalizedStep[], privacy: ScanPrivacySession): ArraySourceCandidate[] {
  const candidates: ArraySourceCandidate[] = [];

  const scanValue = (val: unknown, path: string[], stepIndex: number, depth: number) => {
    if (!val || typeof val !== "object" || depth > 5) return;
    if (Array.isArray(val)) {
      if (val.length >= 2) {
        // Primitive array (e.g. $.ids[*])
        const primVals = new Set<string>();
        for (const el of val) {
          if (typeof el === "string" || typeof el === "number") {
            primVals.add(String(el));
          }
        }
        if (primVals.size >= 2) {
          candidates.push({
            sourceStepIndex: stepIndex,
            arrayPath: privacy.sanitizeJsonPath([...path, "[*]"]),
            segments: [...path, "[*]"],
            values: primVals,
          });
        }

        // Array of objects: group per scalar field
        const fieldSets = new Map<string, Set<string>>();
        for (const el of val) {
          if (el && typeof el === "object" && !Array.isArray(el)) {
            for (const [k, v] of Object.entries(el as Record<string, unknown>)) {
              if (typeof v === "string" || typeof v === "number") {
                const s = fieldSets.get(k) ?? new Set<string>();
                s.add(String(v));
                fieldSets.set(k, s);
              }
            }
          }
        }
        for (const [field, vals] of fieldSets.entries()) {
          if (vals.size >= 2) {
            candidates.push({
              sourceStepIndex: stepIndex,
              arrayPath: privacy.sanitizeJsonPath([...path, "[*]", field]),
              segments: [...path, "[*]", field],
              values: vals,
            });
          }
        }
      }
      return;
    }

    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      scanValue(v, [...path, k], stepIndex, depth + 1);
    }
  };

  for (const s of priorSteps) {
    if (s.ioTruncated || s.responsePairingAmbiguous) continue;
    scanValue(s.output, [], s.stepIndex, 0);
  }
  return candidates;
}

function getEffectiveArgs(step: NormalizedStep): Record<string, unknown> {
  if (step.cliInvocation && Object.keys(step.cliInvocation.extractedArgs).length > 0) {
    return step.cliInvocation.extractedArgs;
  }
  return step.input ?? {};
}

/**
 * Finds the single varying argument key across a run of `steps`, requiring ALL
 * non-varying argument keys to be deep-equal across all steps (SPEC §5.1).
 */
function findSingleVaryingArg(
  steps: NormalizedStep[],
): { argKey: string; values: unknown[] } | null {
  if (steps.length < 2) return null;
  const argMaps = steps.map(getEffectiveArgs);
  const allKeys = new Set<string>();
  for (const m of argMaps) {
    for (const k of Object.keys(m)) allKeys.add(k);
  }

  const varyingKeys: string[] = [];
  for (const k of allKeys) {
    const serialized = new Set(argMaps.map((m) => canonicalJson(m[k])));
    if (serialized.size > 1) {
      varyingKeys.push(k);
    }
  }
  if (varyingKeys.length !== 1) return null;
  const argKey = varyingKeys[0]!;
  return {
    argKey,
    values: argMaps.map((m) => m[argKey]),
  };
}

function findMatchingOutputPath(output: unknown, targetVal: unknown, privacy: ScanPrivacySession): { path: string; segments: string[] } | null {
  if (targetVal === undefined || targetVal === null) return null;
  const targetStr = String(targetVal);
  if (targetStr.length === 0) return null;
  const leaves = flattenObjectLeaves(output, [], 6);
  for (const leaf of leaves) {
    if (leaf.value !== undefined && leaf.value !== null && String(leaf.value) === targetStr) {
      return { path: privacy.sanitizeJsonPath(leaf.pathSegments), segments: leaf.pathSegments };
    }
  }
  return null;
}

/**
 * Lifts single-tool `ForEach` BEFORE integer `WhilePaginate` (SPEC §5.1),
 * detects interleaved nested loops (`unfolded_nested_loop`), and groups remaining
 * same-turn parallel calls into `Par` with canonical lexicographical sorting.
 */
export function liftSingleToolLoops(cleanSteps: NormalizedStep[], privacy = new ScanPrivacySession()): LoopLiftResult {
  const items: LiftedItem[] = [];
  const unfoldedNestedLoops: string[] = [];
  const priorSteps: NormalizedStep[] = [];

  let i = 0;
  while (i < cleanSteps.length) {
    const first = cleanSteps[i]!;
    // Find maximal contiguous run of the same canonicalToolKey
    let j = i + 1;
    while (j < cleanSteps.length && cleanSteps[j]!.canonicalToolKey === first.canonicalToolKey) {
      j++;
    }
    const run = cleanSteps.slice(i, j);

    if (run.length >= 2) {
      const varying = findSingleVaryingArg(run);
      if (varying) {
        const { argKey, values } = varying;

        // 1. Try ForEach FIRST (prevents integer IDs 1,2,3 from false-triggering integer WhilePaginate)
        const strVals = values.filter((v) => v !== undefined && v !== null).map(String);
        const uniqueStrVals = new Set(strVals);
        if (strVals.length === run.length && uniqueStrVals.size >= 2) {
          const producerArrays = collectProducerArrays(priorSteps, privacy);
          const matchedSource = producerArrays.find((pa) =>
            strVals.every((v) => pa.values.has(v)),
          );
          if (matchedSource) {
            const pgIds = new Set(run.map((s) => s.parallelGroupId).filter(Boolean));
            const observedParallel = pgIds.size === 1 && run.every((s) => Boolean(s.parallelGroupId));
            items.push({
              kind: "ForEach",
              toolKey: first.canonicalToolKey,
              steps: run,
              itemArgPath: privacy.sanitizePathSegment(argKey),
              itemArgKey: argKey,
              sourceStepIndex: matchedSource.sourceStepIndex,
              sourceArrayPath: matchedSource.arrayPath,
              sourceArraySegments: matchedSource.segments,
              observedParallel,
              skeletonToken: `${first.canonicalToolKey}+`,
            });
            priorSteps.push(...run);
            i = j;
            continue;
          }
        }

        // 2. Try WhilePaginate: (a) strict opaque cursor advance
        let cursorPath: string | null = null;
        let cursorSegments: string[] = [];
        let isOpaqueCursor = true;
        for (let k = 1; k < run.length; k++) {
          const prevVal = values[k - 1];
          const currVal = values[k];
          // Strict cursor advance: input[k] !== input[k-1] (eliminates polling loops!)
          if (currVal === undefined || currVal === null || canonicalJson(currVal) === canonicalJson(prevVal)) {
            isOpaqueCursor = false;
            break;
          }
          const matched = findMatchingOutputPath(run[k - 1]!.output, currVal, privacy);
          if (!matched) {
            isOpaqueCursor = false;
            break;
          }
          if (cursorPath === null) {
            cursorPath = matched.path;
            cursorSegments = matched.segments;
          } else if (cursorPath !== matched.path) {
            isOpaqueCursor = false;
            break;
          }
        }

        if (isOpaqueCursor && cursorPath) {
          items.push({
            kind: "WhilePaginate",
            toolKey: first.canonicalToolKey,
            steps: run,
            cursorArg: privacy.sanitizePathSegment(argKey),
            cursorArgKey: argKey,
            mode: "cursor",
            nextCursorPath: cursorPath,
            nextCursorSegments: cursorSegments,
            mergedPagesOutput: { pages: run.map((s) => s.output) },
            skeletonToken: `${first.canonicalToolKey}+`,
          });
          priorSteps.push(...run);
          i = j;
          continue;
        }

        // 2(b). Monotonic integer pagination (arg name guard + constant positive delta + optional omitted page 1)
        if (PAGINATION_ARG_RE.test(argKey)) {
          const numVals: number[] = [];
          let validIntSeq = true;
          for (let k = 0; k < values.length; k++) {
            const v = values[k];
            if (k === 0 && (v === undefined || v === null)) {
              // Omitted first page (e.g., undefined -> 2 -> 3 or undefined -> 50 -> 100)
              continue;
            }
            if (typeof v !== "number" || !Number.isInteger(v)) {
              validIntSeq = false;
              break;
            }
            numVals.push(v);
          }

          if (validIntSeq && numVals.length >= 2) {
            const delta = numVals[1]! - numVals[0]!;
            const constantPositiveDelta =
              delta > 0 && numVals.every((nv, idx) => idx === 0 || nv - numVals[idx - 1]! === delta);
            // If first page was omitted, verify `numVals[0]` is sensible (page 2 with delta 1, or offset == delta)
            const omittedFirstValid =
              values[0] !== undefined && values[0] !== null
                ? true
                : (delta === 1 && numVals[0] === 2) || numVals[0] === delta;

            if (constantPositiveDelta && omittedFirstValid) {
              items.push({
                kind: "WhilePaginate",
                toolKey: first.canonicalToolKey,
                steps: run,
                cursorArg: argKey,
                cursorArgKey: argKey,
                mode: "offset_page",
                mergedPagesOutput: { pages: run.map((s) => s.output) },
                skeletonToken: `${first.canonicalToolKey}+`,
              });
              priorSteps.push(...run);
              i = j;
              continue;
            }
          }
        }
      }

      // 3. Metadata-only RepeatedBurst collapse: when I/O was privacy-stripped (null input/output),
      // collapse consecutive same-tool calls into `toolKey+` so clustering unifies variable burst lengths.
      const allMetadataOnly = run.every(
        (s) => s.hasIoPayload === false || (s.input === null && s.rawInput === null && s.output === null),
      );
      if (allMetadataOnly) {
        items.push({
          kind: "RepeatedBurst",
          toolKey: first.canonicalToolKey,
          steps: run,
          skeletonToken: `${first.canonicalToolKey}+`,
        });
        priorSteps.push(...run);
        i = j;
        continue;
      }
    }

    // Not a single-tool loop: check if part of a multi-tool same-turn parallel group
    if (first.parallelGroupId) {
      const pgId = first.parallelGroupId;
      let k = i + 1;
      while (k < cleanSteps.length && cleanSteps[k]!.parallelGroupId === pgId) {
        k++;
      }
      const pgSlice = cleanSteps.slice(i, k);
      if (pgSlice.length >= 2) {
        // Homogeneous same-tool parallel fan-out (e.g. 3 parallel crm_query calls)
        // collapses to `tool+` so 1x / 2x / 3x fan-outs unify cleanly across runs.
        const distinctTools = new Set(pgSlice.map((s) => s.canonicalToolKey));
        if (distinctTools.size === 1) {
          const toolKey = pgSlice[0]!.canonicalToolKey;
          items.push({
            kind: "RepeatedBurst",
            toolKey,
            steps: pgSlice,
            observedParallel: true,
            skeletonToken: `${toolKey}+`,
          });
          priorSteps.push(...pgSlice);
          i = k;
          continue;
        }
        const children: LiftedItem[] = pgSlice.map((s) => ({
          kind: "Call",
          toolKey: s.canonicalToolKey,
          step: s,
          skeletonToken: s.canonicalToolKey,
        }));
        // Canonicalize Par by lexicographically sorting children & member tokens (SPEC §5.1)
        // so parallel completion order never swaps child slots across traces in a cluster.
        children.sort((a, b) =>
          a.skeletonToken < b.skeletonToken ? -1 : a.skeletonToken > b.skeletonToken ? 1 : 0,
        );
        const sortedTokens = children.map((c) => c.skeletonToken);
        items.push({
          kind: "Par",
          children,
          skeletonToken: `par(${sortedTokens.join(",")})`,
        });
        priorSteps.push(...pgSlice);
        i = k;
        continue;
      }
    }

    items.push({
      kind: "Call",
      toolKey: first.canonicalToolKey,
      step: first,
      skeletonToken: first.canonicalToolKey,
    });
    priorSteps.push(first);
    i++;
  }

  // Detect interleaved ForEach-inside-WhilePaginate diagnostic (e.g., list -> get, get -> list -> get)
  const toolPositions = new Map<string, number[]>();
  items.forEach((it, idx) => {
    if (it.kind === "Call") {
      const arr = toolPositions.get(it.toolKey) ?? [];
      arr.push(idx);
      toolPositions.set(it.toolKey, arr);
    }
  });
  for (const [toolKey, positions] of toolPositions.entries()) {
    if (positions.length >= 2) {
      const firstPos = positions[0]!;
      const secondPos = positions[1]!;
      if (secondPos - firstPos >= 2) {
        const s1 = (items[firstPos] as Extract<LiftedItem, { kind: "Call" }>).step;
        const s2 = (items[secondPos] as Extract<LiftedItem, { kind: "Call" }>).step;
        const varying = findSingleVaryingArg([s1, s2]);
        if (varying) {
          const val2 = varying.values[1];
          const cursorMatch =
            val2 !== undefined &&
            canonicalJson(val2) !== canonicalJson(varying.values[0]) &&
            findMatchingOutputPath(s1.output, val2, privacy) !== null;
          if (cursorMatch) {
            unfoldedNestedLoops.push(toolKey);
          }
        }
      }
    }
  }

  return { items, unfoldedNestedLoops: [...new Set(unfoldedNestedLoops)].sort() };
}
