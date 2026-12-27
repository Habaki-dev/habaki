import { createHash } from "node:crypto";
import type { NormalizedTrace } from "../ir/trace.js";
import type { LiftedItem } from "./loops.js";

export interface PreparedScopeTrace {
  trace: NormalizedTrace;
  agentScopeId: string;
  items: LiftedItem[];
  skeleton: string[];
  retryWasteMs: number;
  retryWasteBytes: number;
  droppedRetryCount: number;
  unfoldedNestedLoops: string[];
}

export interface AlignedSlotInstance {
  traceIndex: number;
  trace: NormalizedTrace;
  item: LiftedItem | null;
}

export interface AlignedCluster {
  clusterId: string;
  agentScopeId: string;
  canonicalSkeleton: string[];
  medoidTraceId: string;
  allTraces: PreparedScopeTrace[];
  nonQuarantinedTraces: PreparedScopeTrace[];
  quarantinedTraces: PreparedScopeTrace[];
  quarantineReasons: Map<string, string[]>;
  /** Indexed WorkflowSlots aligned against the cluster medoid (over nonQuarantinedTraces). */
  slots: Array<{
    slotId: string;
    canonicalToken: string;
    instances: AlignedSlotInstance[];
  }>;
}

const ALIGN_SUB_THRESHOLD = 0.65;

function baseToolOfToken(tok: string): string {
  return tok.endsWith("+") ? tok.slice(0, -1) : tok;
}

export function parseParMembers(tok: string): string[] | null {
  if (!tok.startsWith("par(") || !tok.endsWith(")")) return null;
  const inner = tok.slice(4, -1);
  if (!inner) return [];
  return inner.split(",").map((s) => baseToolOfToken(s.trim())).filter(Boolean);
}

function memberToolsOfToken(tok: string): string[] {
  const par = parseParMembers(tok);
  if (par) return [...new Set(par)];
  return [baseToolOfToken(tok)];
}

function transitionToken(tok: string): string {
  return parseParMembers(tok) ? "par" : baseToolOfToken(tok);
}

/**
 * Substitution cost per SPEC §5.1, extended with Jaccard distance for `par(...)` batches:
 * - identical token: 0
 * - T vs T+: 0.25
 * - par(...) vs par(...) (or par(...) vs single tool):
 *     disjoint member sets -> 1.0
 *     same unique member set (multiplicity difference only) -> 0.15
 *     partial overlap -> 1 - |A ∩ B| / |A ∪ B| (Jaccard distance)
 * - all other substitutions: 1.0
 */
export function tokenSubCost(a: string, b: string): number {
  if (a === b) return 0;
  if (baseToolOfToken(a) === baseToolOfToken(b)) return 0.25;
  const parA = parseParMembers(a);
  const parB = parseParMembers(b);
  if (parA || parB) {
    const setA = new Set(parA ?? [baseToolOfToken(a)]);
    const setB = new Set(parB ?? [baseToolOfToken(b)]);
    let inter = 0;
    for (const t of setA) {
      if (setB.has(t)) inter++;
    }
    if (inter === 0) return 1.0;
    const union = setA.size + setB.size - inter;
    if (union === 0) return 1.0;
    if (inter === union) return 0.15;
    return 1 - inter / union;
  }
  return 1.0;
}

/**
 * Normalized token-level edit distance in [0, 1] using two-row Float64Array DP.
 * Optional `maxDist` enables exact early-exit pruning when the distance is
 * mathematically guaranteed to exceed `maxDist`.
 */
export function skeletonDistance(a: string[], b: string[], maxDist?: number): number {
  const m = a.length;
  const n = b.length;
  if (m === 0 && n === 0) return 0;
  const maxLen = Math.max(m, n);

  const maxCost = maxDist !== undefined ? maxDist * maxLen + 1e-9 : Infinity;
  if (Math.abs(m - n) > maxCost) return 1.0;

  let prev = new Float64Array(n + 1);
  let curr = new Float64Array(n + 1);
  const band = Number.isFinite(maxCost) ? Math.floor(maxCost) : maxLen;
  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    const ai = a[i - 1]!;
    const jStart = Math.max(1, i - band);
    const jEnd = Math.min(n, i + band);
    curr[0] = i;
    if (jStart > 1) curr[jStart - 1] = Infinity;
    if (jEnd < n) curr[jEnd + 1] = Infinity;
    let rowMin = jStart === 1 ? i : Infinity;
    for (let j = jStart; j <= jEnd; j++) {
      const del = (j <= i - 1 + band ? prev[j]! : Infinity) + 1.0;
      const ins = curr[j - 1]! + 1.0;
      const sub = prev[j - 1]! + tokenSubCost(ai, b[j - 1]!);
      const best = del < ins ? (del < sub ? del : sub) : (ins < sub ? ins : sub);
      curr[j] = best;
      if (best < rowMin) rowMin = best;
    }
    if (rowMin > maxCost) return 1.0;
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n]! / maxLen;
}

function skeletonDistanceIndexed(
  a: Int32Array,
  b: Int32Array,
  subCost: Float64Array,
  vocabSize: number,
  maxDist: number,
  prev: Float64Array,
  curr: Float64Array,
): number {
  const m = a.length;
  const n = b.length;
  if (m === 0 && n === 0) return 0;
  const maxLen = m > n ? m : n;
  const maxCost = maxDist * maxLen + 1e-9;
  if (Math.abs(m - n) > maxCost) return 1.0;

  // A path that strays from the diagonal has to come back, so with a fixed budget only the cells
  // within half the spare budget of the direct route can lie on a path that stays under it.
  const spare = Math.floor((maxCost - Math.abs(m - n)) / 2);
  const below = spare + (m > n ? m - n : 0);
  const above = spare + (n > m ? n - m : 0);
  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    const aRow = a[i - 1]! * vocabSize;
    const jStart = i - below > 1 ? i - below : 1;
    const jEnd = i + above < n ? i + above : n;
    curr[0] = i;
    if (jStart > 1) curr[jStart - 1] = Infinity;
    if (jEnd < n) curr[jEnd + 1] = Infinity;
    let rowMin = jStart === 1 ? i : Infinity;
    for (let j = jStart; j <= jEnd; j++) {
      const del = (j <= i - 1 + above ? prev[j]! : Infinity) + 1.0;
      const ins = curr[j - 1]! + 1.0;
      const sub = prev[j - 1]! + subCost[aRow + b[j - 1]!]!;
      const best = del < ins ? (del < sub ? del : sub) : (ins < sub ? ins : sub);
      curr[j] = best;
      if (best < rowMin) rowMin = best;
    }
    if (rowMin > maxCost) return 1.0;
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n]! / maxLen;
}

/**
 * Fast test for pairs that are certain to be further apart than `threshold`, so the full weighted
 * comparison only runs on pairs that might be close. Tokens that can stand in for each other at less
 * than full cost are treated as equal, which makes both checks lower bounds on the real cost:
 * 1. how many tokens one skeleton has that the other lacks, ignoring order;
 * 2. plain edit distance, 32 rows at a time (Myers' bit-parallel algorithm, in blocks).
 */
function farApartTest(
  codes: Int32Array[],
  subCost: Float64Array,
  vocabSize: number,
  threshold: number,
): (i: number, j: number) => boolean {
  const classOf = new Int32Array(vocabSize).fill(-1);
  let classes = 0;
  for (let u = 0; u < vocabSize; u++) {
    if (classOf[u] !== -1) continue;
    const queue = [u];
    classOf[u] = classes;
    for (const x of queue) {
      for (let v = 0; v < vocabSize; v++) {
        if (classOf[v] === -1 && subCost[x * vocabSize + v]! < 1) {
          classOf[v] = classes;
          queue.push(v);
        }
      }
    }
    classes++;
  }
  const classed = codes.map((code) => code.map((tok) => classOf[tok]!));
  const counts = classed.map((code) => {
    const m = new Map<number, number>();
    for (const c of code) m.set(c, (m.get(c) ?? 0) + 1);
    return { ids: Int32Array.from(m.keys()), n: Int32Array.from(m.values()) };
  });

  // Tables for skeleton `i`, rebuilt only when `i` changes.
  const longest = codes.reduce((max, code) => Math.max(max, code.length), 0);
  const maxWords = Math.max(1, Math.ceil(longest / 32));
  const countI = new Int32Array(classes);
  const rowsWith = new Int32Array(classes * maxWords);
  const plus = new Int32Array(maxWords);
  const minus = new Int32Array(maxWords);
  let loaded = -1;
  const load = (i: number) => {
    if (loaded >= 0) {
      for (const c of counts[loaded]!.ids) {
        countI[c] = 0;
        rowsWith.fill(0, c * maxWords, (c + 1) * maxWords);
      }
    }
    counts[i]!.ids.forEach((c, k) => { countI[c] = counts[i]!.n[k]!; });
    classed[i]!.forEach((c, row) => { rowsWith[c * maxWords + (row >> 5)]! |= 1 << (row & 31); });
    loaded = i;
  };

  return (i, j) => {
    const m = codes[i]!.length;
    const n = codes[j]!.length;
    const longer = Math.max(m, n);
    const limit = threshold * longer + 1e-6;
    if (Math.abs(m - n) > limit) return true;
    if (loaded !== i) load(i);

    const { ids, n: countJ } = counts[j]!;
    let shared = 0;
    for (let k = 0; k < ids.length; k++) shared += Math.min(countJ[k]!, countI[ids[k]!]!);
    if (longer - shared > limit) return true;

    const words = Math.ceil(m / 32);
    const lastBit = (m - 1) & 31;
    plus.fill(-1, 0, words);
    minus.fill(0, 0, words);
    let cost = m;
    for (const c of classed[j]!) {
      let carry = 1;
      for (let w = 0; w < words; w++) {
        const pv = plus[w]!;
        const mv = minus[w]!;
        let eq = rowsWith[c * maxWords + w]!;
        const xv = eq | mv;
        if (carry < 0) eq |= 1;
        const xh = ((((eq & pv) + pv) | 0) ^ pv) | eq;
        let ph = mv | ~(xh | pv);
        let mh = pv & xh;
        const top = w === words - 1 ? lastBit : 31;
        const out = ((ph >>> top) & 1) - ((mh >>> top) & 1);
        ph = (ph << 1) | (carry > 0 ? 1 : 0);
        mh = (mh << 1) | (carry < 0 ? 1 : 0);
        plus[w] = mh | ~(xv | ph);
        minus[w] = ph & xv;
        carry = out;
      }
      cost += carry;
    }
    return cost > limit;
  };
}

/**
 * Deterministic complete-linkage hierarchical clustering (SPEC §5.1).
 * Default threshold <= 0.35; deterministic tie-breaking by sorted traceId.
 */
export function clusterPreparedTraces(
  prepared: PreparedScopeTrace[],
  opts: { threshold?: number; minRuns?: number },
): { clusters: AlignedCluster[]; unclustered: PreparedScopeTrace[] } {
  const threshold = opts.threshold ?? 0.35;
  const minRuns = opts.minRuns ?? 3;

  // Partition by agentScopeId first (never mix root and subagent scopes)
  const byScope = new Map<string, PreparedScopeTrace[]>();
  for (const p of prepared) {
    if (p.skeleton.length === 0) continue;
    const arr = byScope.get(p.agentScopeId) ?? [];
    arr.push(p);
    byScope.set(p.agentScopeId, arr);
  }

  const alignedClusters: AlignedCluster[] = [];
  const unclustered: PreparedScopeTrace[] = prepared.filter((p) => p.skeleton.length === 0);

  for (const [scopeId, group] of [...byScope.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    // Deterministic initial ordering by traceId
    const sorted = [...group].sort((a, b) => a.trace.traceId.localeCompare(b.trace.traceId));

    // Intern unique skeleton tokens & precompute exact substitution cost table once per scope.
    const tokenToId = new Map<string, number>();
    const vocab: string[] = [];
    let maxSkelLen = 0;
    const encoded: Int32Array[] = sorted.map((p) => {
      const sk = p.skeleton;
      if (sk.length > maxSkelLen) maxSkelLen = sk.length;
      const arr = new Int32Array(sk.length);
      for (let k = 0; k < sk.length; k++) {
        const tok = sk[k]!;
        let id = tokenToId.get(tok);
        if (id === undefined) {
          id = vocab.length;
          tokenToId.set(tok, id);
          vocab.push(tok);
        }
        arr[k] = id;
      }
      return arr;
    });
    const vocabSize = vocab.length;
    const subCost = new Float64Array(vocabSize * vocabSize);
    for (let u = 0; u < vocabSize; u++) {
      subCost[u * vocabSize + u] = 0;
      for (let v = u + 1; v < vocabSize; v++) {
        const c = tokenSubCost(vocab[u]!, vocab[v]!);
        subCost[u * vocabSize + v] = c;
        subCost[v * vocabSize + u] = c;
      }
    }
    const dpPrev = new Float64Array(maxSkelLen + 2);
    const dpCurr = new Float64Array(maxSkelLen + 2);

    // Traces with the same skeleton are at distance 0, so complete linkage always merges them before
    // anything else. Start from those groups and compare each distinct skeleton once.
    // Groups are in order of their first member, and members stay in traceId order.
    const groups: Array<{ code: Int32Array; members: number[] }> = [];
    const groupByCode = new Map<string, number>();
    const groupOf = new Int32Array(sorted.length);
    for (let i = 0; i < sorted.length; i++) {
      const code = encoded[i]!;
      const key = threshold >= 0 ? code.join(",") : String(i);
      let g = groupByCode.get(key);
      if (g === undefined) {
        g = groups.length;
        groupByCode.set(key, g);
        groups.push({ code, members: [] });
      }
      groups[g]!.members.push(i);
      groupOf[i] = g;
    }
    const n = groups.length;

    // Pairwise distance matrix (flat Float64Array) with exact threshold pruning.
    // Any pair with distance > threshold can never merge under complete linkage.
    const farApart = farApartTest(groups.map((g) => g.code), subCost, vocabSize, threshold);
    const dist = new Float64Array(n * n);
    dist.fill(1.0);
    const hasCloseNeighbor = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      dist[i * n + i] = 0;
      if (groups[i]!.members.length > 1) hasCloseNeighbor[i] = 1;
      const skA = groups[i]!.code;
      for (let j = i + 1; j < n; j++) {
        if (farApart(i, j)) continue;
        const d = skeletonDistanceIndexed(skA, groups[j]!.code, subCost, vocabSize, threshold, dpPrev, dpCurr);
        if (d <= threshold + 1e-12) {
          dist[i * n + j] = d;
          dist[j * n + i] = d;
          hasCloseNeighbor[i] = 1;
          hasCloseNeighbor[j] = 1;
        }
      }
    }

    const build = (memberIdx: number[]): AlignedCluster =>
      buildAlignedCluster(
        scopeId,
        memberIdx.map((idx) => sorted[idx]!),
        memberIdx.map((idx) => groupOf[idx]!),
        (g, h) => dist[g * n + h]!,
      );

    // Isolated singletons with 0 neighbors within threshold can never merge.
    const active: number[][] = [];
    const activeGroup: number[] = [];
    for (let g = 0; g < n; g++) {
      const members = groups[g]!.members;
      if (hasCloseNeighbor[g]) {
        active.push(members);
        activeGroup.push(g);
      } else if (minRuns <= 1) {
        alignedClusters.push(build(members));
      } else {
        unclustered.push(sorted[members[0]!]!);
      }
    }

    // Maintain cluster-to-cluster complete-linkage distances incrementally in O(K^2)
    // instead of rescanning all member pairs in O(N^3).
    const k0 = active.length;
    const cDist = new Float64Array(k0 * k0);
    // Lower bound on each row's smallest distance to a later cluster. Merging only ever raises
    // distances, so a bound stays valid until the row is scanned again.
    const rowMin = new Float64Array(k0).fill(Infinity);
    for (let i = 0; i < k0; i++) {
      for (let j = i + 1; j < k0; j++) {
        const d = dist[activeGroup[i]! * n + activeGroup[j]!]!;
        cDist[i * k0 + j] = d;
        cDist[j * k0 + i] = d;
        if (d < rowMin[i]!) rowMin[i] = d;
      }
    }
    const alive: number[] = Array.from({ length: k0 }, (_, i) => i);

    while (alive.length > 1) {
      let bestPosI = -1;
      let bestPosJ = -1;
      let bestDist = Infinity;

      for (let pi = 0; pi < alive.length; pi++) {
        const ci = alive[pi]!;
        // Skip rows that cannot improve on the best pair so far; the pair chosen is the same.
        if (!(rowMin[ci]! < bestDist - 1e-12)) continue;
        const rowOffset = ci * k0;
        let min = Infinity;
        for (let pj = pi + 1; pj < alive.length; pj++) {
          const cj = alive[pj]!;
          const d = cDist[rowOffset + cj]!;
          if (d < min) min = d;
          if (d < bestDist - 1e-12) {
            bestDist = d;
            bestPosI = pi;
            bestPosJ = pj;
          }
        }
        rowMin[ci] = min;
      }

      if (bestPosI === -1 || bestDist > threshold) break;
      const ci = alive[bestPosI]!;
      const cj = alive[bestPosJ]!;
      active[ci] = [...active[ci]!, ...active[cj]!].sort((a, b) => a - b);
      active[cj] = [];

      // Complete linkage update: max(dist(ci, ck), dist(cj, ck))
      const rowI = ci * k0;
      const rowJ = cj * k0;
      for (let pk = 0; pk < alive.length; pk++) {
        if (pk === bestPosI || pk === bestPosJ) continue;
        const ck = alive[pk]!;
        const mergedD = Math.max(cDist[rowI + ck]!, cDist[rowJ + ck]!);
        cDist[rowI + ck] = mergedD;
        cDist[ck * k0 + ci] = mergedD;
      }
      alive.splice(bestPosJ, 1);
    }

    for (const ci of alive) {
      const members = active[ci]!;
      if (members.length < minRuns) {
        unclustered.push(...members.map((idx) => sorted[idx]!));
        continue;
      }
      alignedClusters.push(build(members));
    }
  }

  alignedClusters.sort(
    (a, b) => b.allTraces.length - a.allTraces.length || a.clusterId.localeCompare(b.clusterId),
  );
  return { clusters: alignedClusters, unclustered };
}

function buildAlignedCluster(
  agentScopeId: string,
  members: PreparedScopeTrace[],
  /** Skeleton group of each member, and the distance between two groups (0 for the same group). */
  memberGroups: number[],
  groupDistance: (g: number, h: number) => number,
): AlignedCluster {
  // 1. Choose cluster medoid (minimum sum of distances to peers, tie-break by traceId)
  let medoidIdx = 0;
  let bestSum = Infinity;
  const sumByGroup = new Map<number, number>();
  for (let i = 0; i < members.length; i++) {
    const g = memberGroups[i]!;
    let sum = sumByGroup.get(g);
    if (sum === undefined) {
      sum = 0;
      for (const h of memberGroups) sum += groupDistance(g, h);
      sumByGroup.set(g, sum);
    }
    if (
      sum < bestSum - 1e-12 ||
      (Math.abs(sum - bestSum) <= 1e-12 &&
        members[i]!.trace.traceId.localeCompare(members[medoidIdx]!.trace.traceId) < 0)
    ) {
      bestSum = sum;
      medoidIdx = i;
    }
  }
  const medoid = members[medoidIdx]!;

  // 2. Outlier quarantine (SPEC §5.1 & §5.3):
  // Flag trace if it introduces an underlying tool or adjacent transition with
  // support < 0.10 || (clusterSize >= 5 && count === 1 && hasUnseenTool).
  // Expand `par(...)` batches to their underlying tools so healthy parallel fan-outs
  // with slight subset variations are not falsely quarantined.
  const toolTraceSupport = new Map<string, Set<string>>();
  const transitionTraceSupport = new Map<string, Set<string>>();
  for (const m of members) {
    const uniqueTools = new Set(m.skeleton.flatMap(memberToolsOfToken));
    for (const t of uniqueTools) {
      const s = toolTraceSupport.get(t) ?? new Set<string>();
      s.add(m.trace.traceId);
      toolTraceSupport.set(t, s);
    }
    for (let k = 0; k < m.skeleton.length - 1; k++) {
      const edge = `${transitionToken(m.skeleton[k]!)}->${transitionToken(m.skeleton[k + 1]!)}`;
      const s = transitionTraceSupport.get(edge) ?? new Set<string>();
      s.add(m.trace.traceId);
      transitionTraceSupport.set(edge, s);
    }
  }

  const clusterSize = members.length;
  const nonQuarantined: PreparedScopeTrace[] = [];
  const quarantined: PreparedScopeTrace[] = [];
  const quarantineReasons = new Map<string, string[]>();

  for (const m of members) {
    const reasons: string[] = [];
    const uniqueTools = new Set(m.skeleton.flatMap(memberToolsOfToken));
    for (const t of uniqueTools) {
      const count = toolTraceSupport.get(t)?.size ?? 0;
      const support = count / clusterSize;
      if (support < 0.1 || (clusterSize >= 5 && count === 1)) {
        reasons.push(`rare_tool:${t}(${count}/${clusterSize})`);
      }
    }
    for (let k = 0; k < m.skeleton.length - 1; k++) {
      const edge = `${transitionToken(m.skeleton[k]!)}->${transitionToken(m.skeleton[k + 1]!)}`;
      const count = transitionTraceSupport.get(edge)?.size ?? 0;
      const support = count / clusterSize;
      if (support < 0.1) {
        reasons.push(`rare_transition:${edge}(${count}/${clusterSize})`);
      }
    }

    if (reasons.length > 0 && members.length - quarantined.length > 1) {
      quarantined.push(m);
      quarantineReasons.set(m.trace.traceId, reasons);
    } else {
      nonQuarantined.push(m);
    }
  }

  // Re-pick medoid from nonQuarantined if original medoid was quarantined
  let activeMedoid = nonQuarantined.find((m) => m.trace.traceId === medoid.trace.traceId);
  if (!activeMedoid) {
    activeMedoid = nonQuarantined[0] ?? medoid;
  }

  // 3. Weighted Needleman-Wunsch MSA against activeMedoid to build indexed WorkflowSlots
  // Allow insertion slots between medoid positions if a non-quarantined trace has optional steps
  const medoidToks = activeMedoid.skeleton;
  const alignedToMedoid = nonQuarantined.map((m) =>
    needlemanWunschAlign(medoidToks, m.skeleton, m.items),
  );

  // Build unified column sequence: for each gap position g in [0..medoidToks.length], collect inserted tools by token
  const slots: Array<{
    slotId: string;
    canonicalToken: string;
    instances: AlignedSlotInstance[];
  }> = [];

  const canonicalTokenForSlot = (
    defaultTok: string,
    instances: AlignedSlotInstance[],
  ): string => {
    const hasPar = instances.some((inst) => inst.item?.kind === "Par");
    if (hasPar) {
      // Canonical union of member tool tokens across aligned Par instances (preserving max multiplicity per tool)
      const maxCountByTool = new Map<string, number>();
      for (const inst of instances) {
        if (!inst.item) continue;
        const localCounts = new Map<string, number>();
        if (inst.item.kind === "Par") {
          for (const ch of inst.item.children) {
            const tk = ch.skeletonToken;
            localCounts.set(tk, (localCounts.get(tk) ?? 0) + 1);
          }
        } else {
          const tk = baseToolOfToken(inst.item.skeletonToken);
          localCounts.set(tk, (localCounts.get(tk) ?? 0) + 1);
        }
        for (const [tk, cnt] of localCounts.entries()) {
          if (cnt > (maxCountByTool.get(tk) ?? 0)) {
            maxCountByTool.set(tk, cnt);
          }
        }
      }
      const membersList: string[] = [];
      for (const tk of [...maxCountByTool.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
        const cnt = maxCountByTool.get(tk)!;
        for (let k = 0; k < cnt; k++) membersList.push(tk);
      }
      return `par(${membersList.join(",")})`;
    }
    const hasLoop = instances.some(
      (inst) =>
        inst.item?.kind === "WhilePaginate" ||
        inst.item?.kind === "ForEach" ||
        inst.item?.kind === "RepeatedBurst",
    );
    const baseTok = baseToolOfToken(defaultTok);
    return hasLoop ? `${baseTok}+` : defaultTok;
  };

  const pushGapInsertions = (gapPos: number) => {
    // Group compatible insertions at this gap (exact, T vs T+, or overlapping Par batches)
    const buckets: Array<{ repToken: string; byTrace: Map<number, LiftedItem> }> = [];
    for (let ti = 0; ti < alignedToMedoid.length; ti++) {
      for (const ins of alignedToMedoid[ti]!.insertionsAtGap.get(gapPos) ?? []) {
        let bestBucket: (typeof buckets)[number] | null = null;
        let bestCost = Infinity;
        for (const b of buckets) {
          if (b.byTrace.has(ti)) continue;
          const cost = tokenSubCost(b.repToken, ins.skeletonToken);
          if (cost <= ALIGN_SUB_THRESHOLD && cost < bestCost) {
            bestCost = cost;
            bestBucket = b;
          }
        }
        if (bestBucket) {
          bestBucket.byTrace.set(ti, ins);
        } else {
          const byTrace = new Map<number, LiftedItem>();
          byTrace.set(ti, ins);
          buckets.push({ repToken: ins.skeletonToken, byTrace });
        }
      }
    }

    const built = buckets.map((b) => {
      const instances: AlignedSlotInstance[] = nonQuarantined.map((m, ti) => ({
        traceIndex: ti,
        trace: m.trace,
        item: b.byTrace.get(ti) ?? null,
      }));
      const canonicalToken = canonicalTokenForSlot(b.repToken, instances);
      return { canonicalToken, instances };
    });
    built.sort((a, b) =>
      a.canonicalToken < b.canonicalToken ? -1 : a.canonicalToken > b.canonicalToken ? 1 : 0,
    );

    for (const b of built) {
      slots.push({
        slotId: `slot_${slots.length + 1}`,
        canonicalToken: b.canonicalToken,
        instances: b.instances,
      });
    }
  };

  for (let mp = 0; mp < medoidToks.length; mp++) {
    pushGapInsertions(mp);
    const instances: AlignedSlotInstance[] = nonQuarantined.map((m, ti) => ({
      traceIndex: ti,
      trace: m.trace,
      item: alignedToMedoid[ti]!.matchedAtMedoid[mp] ?? null,
    }));
    // 4. Post-clustering 1-vs-N loop unification & merged Par union canonicalization
    const canonicalToken = canonicalTokenForSlot(medoidToks[mp]!, instances);
    slots.push({
      slotId: `slot_${slots.length + 1}`,
      canonicalToken,
      instances,
    });
  }
  pushGapInsertions(medoidToks.length);

  const canonicalSkeleton = slots.map((s) => s.canonicalToken);
  const hash = createHash("sha256")
    .update(`${agentScopeId}::${canonicalSkeleton.join("|")}`)
    .digest("hex")
    .slice(0, 8);
  const clusterId = `c_${hash}`;

  const clusterObj: AlignedCluster = {
    clusterId,
    agentScopeId,
    canonicalSkeleton,
    medoidTraceId: activeMedoid.trace.traceId,
    allTraces: members,
    nonQuarantinedTraces: nonQuarantined,
    quarantinedTraces: quarantined,
    quarantineReasons,
    slots,
  };
  return clusterObj;
}

interface AlignmentOutcome {
  matchedAtMedoid: Array<LiftedItem | null>;
  insertionsAtGap: Map<number, LiftedItem[]>;
}

/**
 * Weighted Needleman-Wunsch alignment mapping `targetItems` onto `medoidTokens`.
 */
function needlemanWunschAlign(
  medoidTokens: string[],
  targetTokens: string[],
  targetItems: LiftedItem[],
): AlignmentOutcome {
  const m = medoidTokens.length;
  const n = targetTokens.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i]![0] = i;
  for (let j = 0; j <= n; j++) dp[0]![j] = j;

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const subCost = tokenSubCost(medoidTokens[i - 1]!, targetTokens[j - 1]!);
      dp[i]![j] = Math.min(
        dp[i - 1]![j]! + 1.0, // deletion from medoid (medoid slot missing in target)
        dp[i]![j - 1]! + 1.0, // insertion in target (extra optional step)
        dp[i - 1]![j - 1]! + subCost,
      );
    }
  }

  const matchedAtMedoid = new Array<LiftedItem | null>(m).fill(null);
  const insertionsAtGap = new Map<number, LiftedItem[]>();

  let i = m;
  let j = n;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0) {
      const subCost = tokenSubCost(medoidTokens[i - 1]!, targetTokens[j - 1]!);
      if (Math.abs(dp[i]![j]! - (dp[i - 1]![j - 1]! + subCost)) < 1e-9 && subCost <= ALIGN_SUB_THRESHOLD) {
        matchedAtMedoid[i - 1] = targetItems[j - 1]!;
        i--;
        j--;
        continue;
      }
    }
    if (j > 0 && Math.abs(dp[i]![j]! - (dp[i]![j - 1]! + 1.0)) < 1e-9) {
      const arr = insertionsAtGap.get(i) ?? [];
      arr.unshift(targetItems[j - 1]!);
      insertionsAtGap.set(i, arr);
      j--;
      continue;
    }
    // Deletion from medoid (or non-matching substitution split into delete+insert)
    if (
      i > 0 &&
      j > 0 &&
      Math.abs(dp[i]![j]! - (dp[i - 1]![j - 1]! + tokenSubCost(medoidTokens[i - 1]!, targetTokens[j - 1]!))) < 1e-9
    ) {
      // Treat incompatible token mismatch as optional insertion + missing medoid slot
      const arr = insertionsAtGap.get(i) ?? [];
      arr.unshift(targetItems[j - 1]!);
      insertionsAtGap.set(i, arr);
      i--;
      j--;
      continue;
    }
    i--;
  }

  return { matchedAtMedoid, insertionsAtGap };
}
