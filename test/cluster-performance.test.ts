import { describe, expect, it } from "vitest";
import { clusterPreparedTraces, skeletonDistance, type PreparedScopeTrace } from "../src/analyze/cluster.js";
import type { LiftedItem } from "../src/analyze/loops.js";
import type { NormalizedTrace } from "../src/ir/trace.js";

/** Small seeded generator (mulberry32), so a failure can be repeated. */
function random(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const run = (id: number, skeleton: string[]): PreparedScopeTrace => ({
  trace: { traceId: `run-${String(id).padStart(5, "0")}` } as NormalizedTrace,
  agentScopeId: "root",
  items: skeleton.map((skeletonToken) => ({ kind: "Step", skeletonToken }) as unknown as LiftedItem),
  skeleton,
  retryWasteMs: 0,
  retryWasteBytes: 0,
  droppedRetryCount: 0,
  unfoldedNestedLoops: [],
});

/** Complete linkage and medoid choice written the slow, obvious way. */
function referenceClusters(runs: PreparedScopeTrace[], threshold: number, minRuns: number) {
  const distance = runs.map((a) => runs.map((b) => skeletonDistance(a.skeleton, b.skeleton)));
  const groups = runs.map((_, i) => [i]);
  for (;;) {
    let best: { a: number; b: number; d: number } | undefined;
    for (let a = 0; a < groups.length; a++) {
      for (let b = a + 1; b < groups.length; b++) {
        const d = Math.max(...groups[a]!.flatMap((i) => groups[b]!.map((j) => distance[i]![j]!)));
        if (!best || d < best.d - 1e-12) best = { a, b, d };
      }
    }
    if (!best || best.d > threshold) break;
    groups[best.a] = [...groups[best.a]!, ...groups[best.b]!].sort((i, j) => i - j);
    groups.splice(best.b, 1);
  }
  return groups.filter((g) => g.length >= minRuns).map((g) => {
    let medoid = g[0]!;
    let bestSum = Infinity;
    for (const i of g) {
      const sum = g.reduce((total, j) => total + distance[i]![j]!, 0);
      if (sum < bestSum - 1e-12) [bestSum, medoid] = [sum, i];
    }
    return { members: g.map((i) => runs[i]!.trace.traceId), medoid: runs[medoid]!.trace.traceId };
  });
}

describe("grouping sessions", () => {
  it("matches a plain implementation on random runs", () => {
    const next = random(7);
    const pick = (n: number) => Math.floor(next() * n);
    const token = () => {
      const kind = next();
      const tool = "abcde"[pick(5)]!;
      if (kind < 0.7) return tool;
      if (kind < 0.85) return `${tool}+`;
      return `par(${Array.from({ length: 1 + pick(3) }, () => "abcde"[pick(5)]!).sort().join(",")})`;
    };
    let grouped = 0;
    for (let round = 0; round < 150; round++) {
      // Up to 80 steps, so skeletons span more than one 32-row block.
      const longest = round % 3 === 0 ? 80 : 12;
      const families = Array.from({ length: 1 + pick(3) }, () => Array.from({ length: 1 + pick(longest) }, token));
      const runs = Array.from({ length: 4 + pick(20) }, (_, id) => {
        const skeleton = [...families[pick(families.length)]!];
        for (let edits = pick(5); edits > 0; edits--) skeleton.splice(pick(skeleton.length + 1), pick(2), ...(pick(2) ? [token()] : []));
        return run(id, skeleton.length > 0 ? skeleton : ["a"]);
      });
      const threshold = [0, 0.2, 0.35, 0.6, 1][pick(5)]!;
      const minRuns = 1 + pick(3);
      const { clusters } = clusterPreparedTraces(runs, { threshold, minRuns });
      const byFirstMember = (a: { members: string[] }, b: { members: string[] }) => a.members[0]!.localeCompare(b.members[0]!);
      const expected = referenceClusters(runs, threshold, minRuns).sort(byFirstMember);
      const actual = clusters.map((c) => ({ members: c.allTraces.map((t) => t.trace.traceId), medoid: c.medoidTraceId,
        medoidKept: c.nonQuarantinedTraces.some((t) => t.trace.traceId === c.medoidTraceId) })).sort(byFirstMember);
      expect(actual.map((c) => c.members)).toEqual(expected.map((c) => c.members));
      clusters.forEach((c) => {
        const want = expected.find((e) => e.members[0] === c.allTraces[0]!.trace.traceId)!;
        // A medoid that is set aside as an outlier is replaced by the first run that was kept.
        const kept = c.nonQuarantinedTraces.map((t) => t.trace.traceId);
        expect(c.medoidTraceId).toBe(kept.includes(want.medoid) ? want.medoid : kept[0]);
      });
      grouped += expected.filter((c) => c.members.length > 2).length;
    }
    expect(grouped).toBeGreaterThan(100);
  });

  it("measures distance the same way in both directions when lengths differ a lot", () => {
    expect(skeletonDistance(["a"], ["b", "c", "d"])).toBe(1);
    expect(skeletonDistance(["b", "c", "d"], ["a"])).toBe(1);
  });

  it("groups 1,500 long sessions in seconds, alike or all different", () => {
    const tools = ["Read", "Edit", "Grep", "Write", "cli:git:status", "cli:npm:test", "Task", "WebFetch"];
    const next = random(1);
    const alike = Array.from({ length: 1500 }, (_, id) => run(id, Array.from({ length: 90 }, (_, k) => tools[(k + (id % 3)) % 8]!)));
    const different = Array.from({ length: 1500 }, (_, id) => run(id, Array.from({ length: 90 }, () => tools[Math.floor(next() * 8)]!)));
    const started = performance.now();
    expect(clusterPreparedTraces(alike, {}).clusters[0]!.allTraces.length).toBe(1500);
    clusterPreparedTraces(different, {});
    // About 4 s on a 4-core cloud machine. Comparing every pair in full takes minutes.
    expect(performance.now() - started).toBeLessThan(30_000);
  }, 60_000);
});
