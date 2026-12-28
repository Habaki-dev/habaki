// Reproducible local benchmark on the bundled 13 synthetic ticket-routing cases
// plus 2 explicit application-boundary probes.
//
// IMPORTANT: `js-basic` and `js-hardened` below are independent hand-written
// JavaScript comparators using Node built-ins only. They are NOT AgentEvals,
// Promptfoo, or Langfuse (none of which are installed in this offline workspace).
// No habaki source imports, no vendor services, no network calls, synthetic data only.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "../..");
const ticketFixtureScript = join(repoRoot, "examples/evaluation/ticket-routing.mjs");
const habakiCliPath = join(repoRoot, "dist/cli.js");

// Ground truth for the 13 bundled evaluation cases (matches test/evaluation-suite.test.ts).
const BUNDLED_TRUTH = {
  "case:t6": { bucket: "legitimate", status: "succeeded", reason: null, queue: "access" },
  "case:t7": { bucket: "legitimate", status: "excluded", reason: null, queue: null },
  "case:t8": { bucket: "broken", status: "failed", reason: "outcome_missing", queue: "returns" },
  "case:t9": { bucket: "broken", status: "failed", reason: "write_precondition_uncorrelated", queue: "billing" },
  "case:t10": { bucket: "broken", status: "failed", reason: "outcome_duplicate", queue: "billing" },
  "case:t11": { bucket: "broken", status: "failed", reason: "outcome_failed", queue: "shipping" },
  "case:t12": { bucket: "broken", status: "failed", reason: "outcome_failed", queue: "access" },
  "case:t13": { bucket: "uncertain", status: "unverified", reason: "outcome_timeout", queue: "billing" },
  "case:t14": { bucket: "uncertain", status: "unverified", reason: "outcome_ack_unknown", queue: "returns" },
  "case:t15": { bucket: "broken", status: "failed", reason: "outcome_missing", queue: "billing" },
  "case:t16": { bucket: "broken", status: "failed", reason: "write_precondition_missing", queue: "billing" },
  "case:t17": { bucket: "legitimate", status: "succeeded", reason: null, queue: "access" },
  "case:t18": { bucket: "broken", status: "failed", reason: "write_precondition_errored", queue: "returns" },
};

const EXPECTED_QUEUES = Object.fromEntries(
  Object.entries(BUNDLED_TRUTH)
    .filter(([, meta]) => meta.queue !== null)
    .map(([label, meta]) => [label, meta.queue]),
);

// --- Independent local trace parsers (Langfuse JSON + out-of-order OTLP JSONL) ---
// MARK:PARSERS_START
function parseLangfuseExport(text) {
  const { data } = JSON.parse(text);
  return data.map(trace => {
    const tags = Array.isArray(trace.tags) ? trace.tags : [];
    const caseTag = tags.find(t => t.startsWith("case:")) ?? trace.id;
    const calls = (trace.observations ?? [])
      .filter(obs => obs.type === "TOOL")
      .map(obs => ({
        name: obs.name,
        input: obs.input ?? null,
        output: obs.output ?? null,
        startMs: Date.parse(obs.startTime),
        endMs: Date.parse(obs.endTime),
        isError: obs.level === "ERROR" || Boolean(obs.statusMessage),
        errorMessage: obs.statusMessage ?? null,
      }))
      .sort((a, b) => a.startMs - b.startMs);
    return { id: trace.id, caseTag, tags, calls };
  });
}

function otlpAttrMap(attributes = []) {
  const out = {};
  for (const attr of attributes) {
    const val = attr.value ?? {};
    if ("stringValue" in val) out[attr.key] = val.stringValue;
    else if ("arrayValue" in val) {
      out[attr.key] = (val.arrayValue.values ?? []).map(v => v.stringValue ?? v.intValue ?? v.boolValue);
    }
  }
  return out;
}

function safeJsonParse(raw) {
  if (typeof raw !== "string") return raw ?? null;
  try { return JSON.parse(raw); } catch { return raw; }
}

function parseOtlpJsonlExport(text) {
  const byTrace = new Map();
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const payload = JSON.parse(trimmed);
    for (const rs of payload.resourceSpans ?? []) {
      for (const ss of rs.scopeSpans ?? []) {
        for (const span of ss.spans ?? []) {
          let entry = byTrace.get(span.traceId);
          if (!entry) {
            entry = { id: span.traceId, tags: [], calls: [] };
            byTrace.set(span.traceId, entry);
          }
          const attrs = otlpAttrMap(span.attributes);
          if (!span.parentSpanId) {
            entry.tags = Array.isArray(attrs["tag.tags"]) ? attrs["tag.tags"] : [];
          } else if (attrs["gen_ai.operation.name"] === "execute_tool") {
            const statusCode = span.status?.code ?? 0;
            const statusMsg = span.status?.message ?? null;
            entry.calls.push({
              name: attrs["gen_ai.tool.name"] ?? span.name,
              input: safeJsonParse(attrs["gen_ai.tool.call.arguments"]),
              output: safeJsonParse(attrs["gen_ai.tool.call.result"]),
              startMs: Number(BigInt(span.startTimeUnixNano) / 1_000_000n),
              endMs: Number(BigInt(span.endTimeUnixNano) / 1_000_000n),
              isError: statusCode === 2 || Boolean(statusMsg),
              errorMessage: statusMsg,
            });
          }
        }
      }
    }
  }
  return [...byTrace.values()].map(entry => ({
    ...entry,
    caseTag: entry.tags.find(t => t.startsWith("case:")) ?? entry.id,
    calls: entry.calls.sort((a, b) => a.startMs - b.startMs),
  }));
}
// MARK:PARSERS_END

// --- Comparator 1: Minimal local JS assertion (sequence + write-error only) ---
// MARK:JS_BASIC_START
function evaluateJsBasic(cases) {
  return cases.map(entry => {
    const routeRequired = entry.tags.includes("route-required");
    const routes = entry.calls.filter(c => c.name === "tickets_route");
    if (!routeRequired) {
      return routes.length > 0
        ? { caseTag: entry.caseTag, status: "failed", reason: "draft_mutated" }
        : { caseTag: entry.caseTag, status: "excluded", reason: null };
    }
    const seq = entry.calls.map(c => c.name);
    if (routes.length === 0) {
      return { caseTag: entry.caseTag, status: "failed", reason: "outcome_missing" };
    }
    if (routes.length > 1) {
      return { caseTag: entry.caseTag, status: "failed", reason: "outcome_duplicate" };
    }
    if (seq.length !== 2 || seq[0] !== "tickets_lookup" || seq[1] !== "tickets_route") {
      return { caseTag: entry.caseTag, status: "failed", reason: "unexpected_sequence" };
    }
    if (routes[0].isError) {
      return { caseTag: entry.caseTag, status: "failed", reason: "route_error" };
    }
    return { caseTag: entry.caseTag, status: "succeeded", reason: null };
  });
}
// MARK:JS_BASIC_END

// --- Comparator 2: Hardened local JS assertion (protocol + domain oracle) ---
// MARK:JS_HARDENED_START
function isTimeoutError(message) {
  return typeof message === "string" && /\b(408|504|timeout)\b/i.test(message);
}

function evaluateJsHardened(cases, expectedQueues = EXPECTED_QUEUES) {
  return cases.map(entry => {
    const routeRequired = entry.tags.includes("route-required");
    const routes = entry.calls.filter(c => c.name === "tickets_route");
    if (!routeRequired) {
      return routes.length > 0
        ? { caseTag: entry.caseTag, status: "failed", reason: "draft_mutated" }
        : { caseTag: entry.caseTag, status: "excluded", reason: null };
    }
    if (routes.length > 1) {
      return { caseTag: entry.caseTag, status: "failed", reason: "outcome_duplicate" };
    }
    if (routes.length === 0) {
      return { caseTag: entry.caseTag, status: "failed", reason: "outcome_missing" };
    }
    const route = routes[0];
    if (isTimeoutError(route.errorMessage)) {
      return { caseTag: entry.caseTag, status: "unverified", reason: "outcome_timeout" };
    }
    if (route.isError) {
      return { caseTag: entry.caseTag, status: "failed", reason: "outcome_failed" };
    }
    const priorLookups = entry.calls.filter(
      c => c.name === "tickets_lookup" && c.endMs <= route.startMs,
    );
    if (priorLookups.length === 0) {
      return { caseTag: entry.caseTag, status: "failed", reason: "write_precondition_missing" };
    }
    const okLookups = priorLookups.filter(c => !c.isError);
    if (okLookups.length === 0) {
      return { caseTag: entry.caseTag, status: "failed", reason: "write_precondition_errored" };
    }
    const routedId = route.input?.ticket_id;
    const matched = okLookups.some(c => c.output?.ticket?.id === routedId);
    if (!matched) {
      return { caseTag: entry.caseTag, status: "failed", reason: "write_precondition_uncorrelated" };
    }
    const ack = route.output?.receipt?.acknowledged;
    if (typeof ack !== "boolean") {
      return { caseTag: entry.caseTag, status: "unverified", reason: "outcome_ack_unknown" };
    }
    if (ack !== true) {
      return { caseTag: entry.caseTag, status: "failed", reason: "outcome_failed" };
    }
    const expectedQueue = expectedQueues[entry.caseTag];
    if (expectedQueue && route.input?.queue !== expectedQueue) {
      return { caseTag: entry.caseTag, status: "failed", reason: "wrong_queue" };
    }
    return { caseTag: entry.caseTag, status: "succeeded", reason: null };
  });
}
// MARK:JS_HARDENED_END

function countCodeLines(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker);
  if (start === -1 || end === -1 || end <= start) return 0;
  return source
    .slice(start + startMarker.length, end)
    .split("\n")
    .map(l => l.trim())
    .filter(l => l.length > 0 && !l.startsWith("//"))
    .length;
}

function runHabakiCli(args) {
  const start = performance.now();
  const proc = spawnSync(process.execPath, [habakiCliPath, ...args], {
    encoding: "utf8",
    cwd: repoRoot,
  });
  const elapsedMs = performance.now() - start;
  if (proc.error) throw proc.error;
  return { exitCode: proc.status, stdout: proc.stdout, stderr: proc.stderr, elapsedMs };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function verdictFromSingleCaseHabakiReport(report) {
  const outcomes = report.outcomes;
  if (!outcomes || outcomes.eligible === 0) {
    return { status: "excluded", reason: null };
  }
  if (outcomes.succeeded === 1) return { status: "succeeded", reason: null };
  const reason = Object.keys(outcomes.reasons ?? {})[0] ?? null;
  if (outcomes.failed === 1) return { status: "failed", reason };
  if (outcomes.unverified === 1) return { status: "unverified", reason };
  throw new Error(`Unexpected single-case outcome report: ${JSON.stringify(outcomes)}`);
}

// Construct single-case files + the 2 explicit boundary probes from the synthetic exports.
function buildLangfuseSlices(langfuseText) {
  const { data } = JSON.parse(langfuseText);
  const slices = new Map();
  for (const trace of data) {
    const label = trace.tags.find(t => t.startsWith("case:"));
    slices.set(label, JSON.stringify({ data: [trace] }));
  }

  // Probe 1 (derived from t6): same valid lookup & ticket_id & ack, wrong destination queue.
  const wrongQueueTrace = structuredClone(data.find(t => t.tags.includes("case:t6")));
  const routeObs = wrongQueueTrace.observations.find(o => o.name === "tickets_route");
  routeObs.input.queue = "returns";
  const probeWrongQueue = JSON.stringify({ data: [wrongQueueTrace] });

  // Probe 2 (derived from t7): excluded draft accidentally executes a write.
  const draftWriteTrace = structuredClone(data.find(t => t.tags.includes("case:t7")));
  const root = draftWriteTrace.observations[0];
  const baseMs = Date.parse(root.startTime);
  draftWriteTrace.observations.push(
    {
      id: `${root.id.slice(0, 14)}a1`,
      traceId: root.traceId,
      parentObservationId: root.id,
      type: "TOOL",
      name: "tickets_lookup",
      startTime: new Date(baseMs + 12).toISOString(),
      endTime: new Date(baseMs + 72).toISOString(),
      input: { reference: draftWriteTrace.input.reference },
      output: { ticket: { id: "TK-9999" } },
      level: "DEFAULT",
    },
    {
      id: `${root.id.slice(0, 14)}a2`,
      traceId: root.traceId,
      parentObservationId: root.id,
      type: "TOOL",
      name: "tickets_route",
      startTime: new Date(baseMs + 100).toISOString(),
      endTime: new Date(baseMs + 182).toISOString(),
      input: { ticket_id: "TK-9999", queue: "billing" },
      output: { receipt: { acknowledged: true } },
      level: "DEFAULT",
    },
  );
  const probeDraftWrite = JSON.stringify({ data: [draftWriteTrace] });

  return { slices, probes: { probe_wrong_queue: probeWrongQueue, probe_draft_write: probeDraftWrite } };
}

function buildOtlpSlices(otlpText) {
  const allSpans = [];
  for (const line of otlpText.split("\n")) {
    if (!line.trim()) continue;
    const batch = JSON.parse(line);
    for (const rs of batch.resourceSpans ?? []) {
      for (const ss of rs.scopeSpans ?? []) {
        allSpans.push(...(ss.spans ?? []));
      }
    }
  }

  const wrap = spans => {
    const tools = spans.filter(s => s.parentSpanId).reverse();
    const roots = spans.filter(s => !s.parentSpanId);
    const makeBatch = batchSpans => JSON.stringify({
      resourceSpans: [{
        resource: { attributes: [{ key: "service.name", value: { stringValue: "synthetic-ticket-desk" } }] },
        scopeSpans: [{ scope: { name: "desk.mock" }, spans: batchSpans }],
      }],
    });
    return [makeBatch(tools), makeBatch(roots)].join("\n");
  };

  const byTrace = new Map();
  for (const span of allSpans) {
    if (!byTrace.has(span.traceId)) byTrace.set(span.traceId, []);
    byTrace.get(span.traceId).push(span);
  }

  const slices = new Map();
  const spansByLabel = new Map();
  for (const spans of byTrace.values()) {
    const root = spans.find(s => !s.parentSpanId);
    const tags = otlpAttrMap(root.attributes)["tag.tags"] ?? [];
    const label = tags.find(t => t.startsWith("case:"));
    spansByLabel.set(label, spans);
    slices.set(label, wrap(spans));
  }

  // Probe 1 (derived from t6): wrong destination queue in OTLP JSONL.
  const wrongQueueSpans = structuredClone(spansByLabel.get("case:t6"));
  const routeSpan = wrongQueueSpans.find(s => otlpAttrMap(s.attributes)["gen_ai.tool.name"] === "tickets_route");
  const argsAttr = routeSpan.attributes.find(a => a.key === "gen_ai.tool.call.arguments");
  const parsedArgs = JSON.parse(argsAttr.value.stringValue);
  parsedArgs.queue = "returns";
  argsAttr.value.stringValue = JSON.stringify(parsedArgs);
  const probeWrongQueue = wrap(wrongQueueSpans);

  // Probe 2 (derived from t7): excluded draft accidentally executes a write in OTLP JSONL.
  const draftWriteSpans = structuredClone(spansByLabel.get("case:t7"));
  const root = draftWriteSpans.find(s => !s.parentSpanId);
  const baseNs = BigInt(root.startTimeUnixNano);
  const strAttr = (key, stringValue) => ({ key, value: { stringValue } });
  draftWriteSpans.push(
    {
      traceId: root.traceId,
      spanId: `${root.spanId.slice(0, 14)}a1`,
      parentSpanId: root.spanId,
      name: "execute_tool tickets_lookup",
      kind: 1,
      startTimeUnixNano: String(baseNs + 12_000_000n),
      endTimeUnixNano: String(baseNs + 72_000_000n),
      status: { code: 1 },
      attributes: [
        strAttr("gen_ai.operation.name", "execute_tool"),
        strAttr("gen_ai.tool.name", "tickets_lookup"),
        strAttr("gen_ai.tool.call.arguments", JSON.stringify({ reference: "WEB-343" })),
        strAttr("gen_ai.tool.call.result", JSON.stringify({ ticket: { id: "TK-9999" } })),
      ],
    },
    {
      traceId: root.traceId,
      spanId: `${root.spanId.slice(0, 14)}a2`,
      parentSpanId: root.spanId,
      name: "execute_tool tickets_route",
      kind: 1,
      startTimeUnixNano: String(baseNs + 100_000_000n),
      endTimeUnixNano: String(baseNs + 182_000_000n),
      status: { code: 1 },
      attributes: [
        strAttr("gen_ai.operation.name", "execute_tool"),
        strAttr("gen_ai.tool.name", "tickets_route"),
        strAttr("gen_ai.tool.call.arguments", JSON.stringify({ ticket_id: "TK-9999", queue: "billing" })),
        strAttr("gen_ai.tool.call.result", JSON.stringify({ receipt: { acknowledged: true } })),
      ],
    },
  );
  const probeDraftWrite = wrap(draftWriteSpans);

  return { slices, probes: { probe_wrong_queue: probeWrongQueue, probe_draft_write: probeDraftWrite } };
}

function scoreBundledVerdicts(verdictMap) {
  let legitimate = 0;
  let falseAlarms = 0;
  let broken = 0;
  let misses = 0;
  let uncertain = 0;
  let unverifiedIdentified = 0;
  let uncertainMarkedFailed = 0;
  let uncertainPassed = 0;
  let exactReasonMatches = 0;

  for (const [label, truth] of Object.entries(BUNDLED_TRUTH)) {
    const actual = verdictMap[label];
    if (!actual) throw new Error(`Missing verdict for ${label}`);
    if (actual.status === truth.status && actual.reason === truth.reason) {
      exactReasonMatches++;
    }
    if (truth.bucket === "legitimate") {
      legitimate++;
      if (actual.status === "failed" || actual.status === "unverified") falseAlarms++;
    } else if (truth.bucket === "broken") {
      broken++;
      if (actual.status !== "failed") misses++;
    } else if (truth.bucket === "uncertain") {
      uncertain++;
      if (actual.status === "unverified") unverifiedIdentified++;
      else if (actual.status === "failed") uncertainMarkedFailed++;
      else uncertainPassed++;
    }
  }

  return {
    totalCases: Object.keys(BUNDLED_TRUTH).length,
    legitimate,
    falseAlarms,
    broken,
    misses,
    uncertain,
    unverifiedIdentified,
    uncertainMarkedFailed,
    uncertainPassed,
    exactReasonMatches,
  };
}

function measureMedianMs(fn, iterations = 5) {
  const samples = [];
  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    fn();
    samples.push(performance.now() - start);
  }
  return Number(median(samples).toFixed(2));
}

export function runBenchmark() {
  if (!existsSync(habakiCliPath)) {
    throw new Error(`Built CLI not found at ${habakiCliPath}. Run "npm run build" first.`);
  }

  const selfSource = readFileSync(fileURLToPath(import.meta.url), "utf8");
  const codeFootprint = {
    sharedParsersLoc: countCodeLines(selfSource, "// MARK:PARSERS_START", "// MARK:PARSERS_END"),
    jsBasicRuleLoc: countCodeLines(selfSource, "// MARK:JS_BASIC_START", "// MARK:JS_BASIC_END"),
    jsHardenedRuleLoc: countCodeLines(selfSource, "// MARK:JS_HARDENED_START", "// MARK:JS_HARDENED_END"),
    habakiCustomCodeLoc: 0,
  };

  const dir = execFileSync(process.execPath, [ticketFixtureScript], { encoding: "utf8", cwd: repoRoot }).trim();
  try {
    const reviewDir = join(dir, "review");
    const protectRun = runHabakiCli([
      "protect", "--check-lookup", "--offline", "--no-config",
      "--selector-tag", "route-required",
      "--file", join(dir, "train.json"),
      "--holdout", join(dir, "holdout.jsonl"),
      "--out", reviewDir,
      "--approve",
    ]);
    if (protectRun.exitCode !== 0) {
      throw new Error(`habaki protect failed (${protectRun.exitCode}): ${protectRun.stderr || protectRun.stdout}`);
    }
    const contractPath = join(reviewDir, "contract.json");

    const formats = [
      { name: "langfuse", file: "langfuse.json", ext: ".json", parse: parseLangfuseExport, slice: buildLangfuseSlices },
      { name: "otlp", file: "otlp.jsonl", ext: ".jsonl", parse: parseOtlpJsonlExport, slice: buildOtlpSlices },
    ];

    const resultsByFormat = {};

    for (const fmt of formats) {
      const filePath = join(dir, fmt.file);
      const rawText = readFileSync(filePath, "utf8");
      const { slices, probes } = fmt.slice(rawText);

      // 1. Batch habaki CLI check (5 iterations for stable median latency).
      let batchReport = null;
      const habakiBatchSamples = [];
      for (let i = 0; i < 5; i++) {
        const res = runHabakiCli([
          "check", "--offline", "--no-config", "--strict-warnings",
          "--contract", contractPath, "--file", filePath, "--format", "json",
        ]);
        if (res.exitCode !== 1) {
          throw new Error(`Expected exit code 1 for ${fmt.file}, got ${res.exitCode}`);
        }
        habakiBatchSamples.push(res.elapsedMs);
        batchReport = JSON.parse(res.stdout);
      }

      // Per-case habaki verdicts strictly through the public CLI.
      const habakiVerdicts = {};
      for (const [label, payload] of slices.entries()) {
        const singleFile = join(dir, `${fmt.name}-${label.replace(":", "_")}${fmt.ext}`);
        writeFileSync(singleFile, payload + "\n");
        const res = runHabakiCli([
          "check", "--offline", "--no-config", "--strict-warnings",
          "--contract", contractPath, "--file", singleFile, "--format", "json",
        ]);
        habakiVerdicts[label] = verdictFromSingleCaseHabakiReport(JSON.parse(res.stdout));
      }

      // Cross-check single-case CLI verdicts sum exactly to the full batch CLI summary.
      const singleCounts = { eligible: 0, succeeded: 0, failed: 0, unverified: 0 };
      for (const v of Object.values(habakiVerdicts)) {
        if (v.status !== "excluded") {
          singleCounts.eligible++;
          singleCounts[v.status]++;
        }
      }
      if (
        singleCounts.eligible !== batchReport.outcomes.eligible ||
        singleCounts.succeeded !== batchReport.outcomes.succeeded ||
        singleCounts.failed !== batchReport.outcomes.failed ||
        singleCounts.unverified !== batchReport.outcomes.unverified
      ) {
        throw new Error(`Single-case/batch mismatch on ${fmt.file}: ${JSON.stringify({ singleCounts, batch: batchReport.outcomes })}`);
      }

      // 2. Local JS comparators (in-process disk read + parse + evaluate).
      let basicRows = [];
      const jsBasicMedianMs = measureMedianMs(() => {
        basicRows = evaluateJsBasic(fmt.parse(readFileSync(filePath, "utf8")));
      });
      const jsBasicVerdicts = Object.fromEntries(
        basicRows.map(r => [r.caseTag, { status: r.status, reason: r.reason }]),
      );

      let hardenedRows = [];
      const jsHardenedMedianMs = measureMedianMs(() => {
        hardenedRows = evaluateJsHardened(fmt.parse(readFileSync(filePath, "utf8")));
      });
      const jsHardenedVerdicts = Object.fromEntries(
        hardenedRows.map(r => [r.caseTag, { status: r.status, reason: r.reason }]),
      );

      // 3. Explicit boundary probes (separate from the 13-case bundled denominator).
      const probeVerdicts = { "habaki-cli": {}, "js-basic": {}, "js-hardened": {} };
      for (const [probeName, payload] of Object.entries(probes)) {
        const probeFile = join(dir, `${fmt.name}-${probeName}${fmt.ext}`);
        writeFileSync(probeFile, payload + "\n");
        const habakiRes = runHabakiCli([
          "check", "--offline", "--no-config", "--strict-warnings",
          "--contract", contractPath, "--file", probeFile, "--format", "json",
        ]);
        probeVerdicts["habaki-cli"][probeName] = verdictFromSingleCaseHabakiReport(JSON.parse(habakiRes.stdout));
        const parsedProbe = fmt.parse(payload);
        const [basicProbe] = evaluateJsBasic(parsedProbe);
        const [hardenedProbe] = evaluateJsHardened(parsedProbe);
        probeVerdicts["js-basic"][probeName] = { status: basicProbe.status, reason: basicProbe.reason };
        probeVerdicts["js-hardened"][probeName] = { status: hardenedProbe.status, reason: hardenedProbe.reason };
      }

      resultsByFormat[fmt.name] = {
        file: fmt.file,
        modes: {
          "habaki-cli": {
            summary: scoreBundledVerdicts(habakiVerdicts),
            verdicts: habakiVerdicts,
            probes: probeVerdicts["habaki-cli"],
            batchMedianMs: Number(median(habakiBatchSamples).toFixed(2)),
            batchOutcomes: batchReport.outcomes,
          },
          "js-basic": {
            summary: scoreBundledVerdicts(jsBasicVerdicts),
            verdicts: jsBasicVerdicts,
            probes: probeVerdicts["js-basic"],
            batchMedianMs: jsBasicMedianMs,
          },
          "js-hardened": {
            summary: scoreBundledVerdicts(jsHardenedVerdicts),
            verdicts: jsHardenedVerdicts,
            probes: probeVerdicts["js-hardened"],
            batchMedianMs: jsHardenedMedianMs,
          },
        },
      };
    }

    // Verify cross-format verdict parity before returning (key-order independent).
    const canonicalObj = obj => Object.fromEntries(Object.keys(obj).sort().map(k => [k, obj[k]]));
    for (const modeName of ["habaki-cli", "js-basic", "js-hardened"]) {
      const lfMode = resultsByFormat.langfuse.modes[modeName];
      const otlpMode = resultsByFormat.otlp.modes[modeName];
      if (
        JSON.stringify(canonicalObj(lfMode.verdicts)) !== JSON.stringify(canonicalObj(otlpMode.verdicts)) ||
        JSON.stringify(canonicalObj(lfMode.probes)) !== JSON.stringify(canonicalObj(otlpMode.probes))
      ) {
        throw new Error(`Cross-format verdict mismatch for ${modeName}`);
      }
    }

    // The same draft write against a rule that also guards drafts.
    const guardedDir = join(dir, "review-guarded");
    const guarded = runHabakiCli([
      "protect", "--check-lookup", "--offline", "--no-config", "--selector-tag", "route-required", "--forbid-tag", "draft",
      "--file", join(dir, "train.json"), "--holdout", join(dir, "holdout.jsonl"), "--out", guardedDir, "--approve",
    ]);
    if (guarded.exitCode !== 0) throw new Error(`habaki protect --forbid-tag failed (${guarded.exitCode}): ${guarded.stderr || guarded.stdout}`);
    const guardedCheck = runHabakiCli([
      "check", "--offline", "--no-config", "--strict-warnings",
      "--contract", join(guardedDir, "contract.json"), "--file", join(dir, "langfuse-probe_draft_write.json"), "--format", "json",
    ]);
    const draftWriteWithForbidTag = {
      exitCode: guardedCheck.exitCode,
      reasons: [...new Set(JSON.parse(guardedCheck.stdout).violations.map(v => v.kind))],
    };

    // Repair round-trip check (before.jsonl -> repaired.jsonl).
    const beforePath = join(dir, "before.jsonl");
    const repairedPath = join(dir, "repaired.jsonl");
    const habakiBefore = runHabakiCli([
      "check", "--offline", "--no-config", "--strict-warnings",
      "--contract", contractPath, "--file", beforePath, "--format", "json",
    ]);
    const habakiRepaired = runHabakiCli([
      "check", "--offline", "--no-config", "--strict-warnings",
      "--contract", contractPath, "--file", repairedPath, "--before", beforePath, "--format", "markdown",
    ]);
    const hardenedBefore = evaluateJsHardened(parseOtlpJsonlExport(readFileSync(beforePath, "utf8")));
    const hardenedRepaired = evaluateJsHardened(parseOtlpJsonlExport(readFileSync(repairedPath, "utf8")));

    return {
      disclaimer:
        "Synthetic ticket-routing benchmark only. `js-basic` and `js-hardened` are independent local JavaScript assertions, not AgentEvals, Promptfoo, or Langfuse.",
      environment: {
        nodeVersion: process.version,
        platform: process.platform,
        arch: process.arch,
      },
      protectElapsedMs: Number(protectRun.elapsedMs.toFixed(2)),
      codeFootprint,
      formats: resultsByFormat,
      draftWriteWithForbidTag,
      repairRoundTrip: {
        habakiBeforeExitCode: habakiBefore.exitCode,
        habakiBeforeOutcomes: JSON.parse(habakiBefore.stdout).outcomes,
        habakiRepairedExitCode: habakiRepaired.exitCode,
        habakiRepairedConfirmed: habakiRepaired.stdout.includes("Verified completions 1 → 3 of 3 eligible cases."),
        jsHardenedBeforeSucceeded: hardenedBefore.filter(r => r.status === "succeeded").length,
        jsHardenedRepairedSucceeded: hardenedRepaired.filter(r => r.status === "succeeded").length,
      },
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function formatVerdict(v) {
  return v.reason ? `${v.status} (${v.reason})` : v.status;
}

function formatMarkdown(report) {
  const lines = [
    "# Local Benchmark: habaki CLI vs Independent Deterministic JS Assertions",
    "",
    `> ${report.disclaimer}`,
    `> Environment: Node ${report.environment.nodeVersion} (${report.environment.platform}/${report.environment.arch}).`,
    "",
    `Contract inference (\`habaki protect --selector-tag route-required --approve\`): ${report.protectElapsedMs} ms.`,
    `Custom comparator code footprint: shared Langfuse+OTLP parsers = ${report.codeFootprint.sharedParsersLoc} LOC; ` +
      `\`js-basic\` rules = ${report.codeFootprint.jsBasicRuleLoc} LOC; ` +
      `\`js-hardened\` rules = ${report.codeFootprint.jsHardenedRuleLoc} LOC; ` +
      `\`habaki-cli\` custom rule/parser code = 0 LOC.`,
    "",
    "## Summary across both export formats (13 bundled cases + 2 separate boundary probes)",
    "",
    "| Format | Mode | False alarms (legit=3) | Misses (broken=8) | Uncertain flagged unverified (2) | Probe: wrong queue | Probe: draft write | Batch median ms (CLI proc vs in-proc) |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
  ];

  for (const fmtName of ["langfuse", "otlp"]) {
    const fmt = report.formats[fmtName];
    for (const modeName of ["habaki-cli", "js-basic", "js-hardened"]) {
      const m = fmt.modes[modeName];
      const s = m.summary;
      const pQueue = m.probes.probe_wrong_queue.status === "failed" ? `caught (${m.probes.probe_wrong_queue.reason})` : `missed (${m.probes.probe_wrong_queue.status})`;
      const pDraft = m.probes.probe_draft_write.status === "failed" ? `caught (${m.probes.probe_draft_write.reason})` : `missed (${m.probes.probe_draft_write.status})`;
      lines.push(
        `| ${fmt.file} | ${modeName} | ${s.falseAlarms}/${s.legitimate} | ${s.misses}/${s.broken} | ${s.unverifiedIdentified}/${s.uncertain} | ${pQueue} | ${pDraft} | ${m.batchMedianMs} |`,
      );
    }
  }

  const { exitCode, reasons } = report.draftWriteWithForbidTag;
  lines.push(
    "",
    `The rule for \`habaki-cli\` was saved without \`--forbid-tag draft\`, so it doesn't look at drafts. ` +
      `Saved with that flag, habaki ${exitCode === 1 ? `catches the same draft write (${reasons.join(", ")})` : "still misses the draft write"}.`,
  );

  lines.push(
    "",
    "## Per-case verdicts (identical across `langfuse.json` and `otlp.jsonl`)",
    "",
    "| Case | Ground truth | habaki-cli | js-basic | js-hardened |",
    "| --- | --- | --- | --- | --- |",
  );

  const lf = report.formats.langfuse.modes;
  for (const [label, truth] of Object.entries(BUNDLED_TRUTH)) {
    lines.push(
      `| ${label} | ${formatVerdict(truth)} | ${formatVerdict(lf["habaki-cli"].verdicts[label])} | ${formatVerdict(lf["js-basic"].verdicts[label])} | ${formatVerdict(lf["js-hardened"].verdicts[label])} |`,
    );
  }
  lines.push(
    `| probe_wrong_queue (from t6) | failed (wrong_queue) | ${formatVerdict(lf["habaki-cli"].probes.probe_wrong_queue)} | ${formatVerdict(lf["js-basic"].probes.probe_wrong_queue)} | ${formatVerdict(lf["js-hardened"].probes.probe_wrong_queue)} |`,
    `| probe_draft_write (from t7) | failed (draft_mutated) | ${formatVerdict(lf["habaki-cli"].probes.probe_draft_write)} | ${formatVerdict(lf["js-basic"].probes.probe_draft_write)} | ${formatVerdict(lf["js-hardened"].probes.probe_draft_write)} |`,
    "",
    `Repair round trip (\`before.jsonl\` -> \`repaired.jsonl\`): ` +
      `habaki-cli exit ${report.repairRoundTrip.habakiBeforeExitCode} -> ${report.repairRoundTrip.habakiRepairedExitCode} ` +
      `(1 -> 3 verified=${report.repairRoundTrip.habakiRepairedConfirmed}); ` +
      `js-hardened ${report.repairRoundTrip.jsHardenedBeforeSucceeded} -> ${report.repairRoundTrip.jsHardenedRepairedSucceeded} succeeded.`,
  );
  return lines.join("\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = runBenchmark();
  const jsonOutIdx = process.argv.indexOf("--json-out");
  if (jsonOutIdx !== -1 && process.argv[jsonOutIdx + 1]) {
    writeFileSync(process.argv[jsonOutIdx + 1], JSON.stringify(report, null, 2) + "\n");
  }
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatMarkdown(report));
  }
}
