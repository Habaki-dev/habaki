import { mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkTracesAgainstContract } from "../src/analyze/check.js";
import { handleCapture, CAPTURE_HELP } from "../src/capture/command.js";
import {
  captureOtlpTraces,
  decodeOtlpProtobufTraces,
  startOtlpLoopbackReceiver,
} from "../src/capture/otlp-server.js";
import { emptyConfig } from "../src/config.js";
import { writeContractFile } from "../src/emit/contract.js";
import { loadTracesFromFile } from "../src/ingest/file.js";
import { normalizeTraceBundle } from "../src/ingest/normalizer.js";
import { reviewWorkflow } from "../src/protect/review.js";
import {
  assertContract,
  createTraceRecorder,
  HabakiContractError,
} from "../src/sdk/recorder.js";

const tmpDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tmpDirs.length > 0) {
    await rm(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("habaki capture (offline loopback OTLP JSONL receiver)", () => {
  it("captures plain JSON and gzip OTLP traces from a real child process and feeds directly into loadTracesFromFile, reviewWorkflow, and checkTracesAgainstContract", async () => {
    const dir = await makeTempDir("habaki-capture-e2e-");
    const outFile = path.join(dir, "captured.jsonl");
    const childScript = path.join(dir, "emit-otlp.mjs");

    const scriptSource = `
import { gzipSync } from "node:zlib";

const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
const tracesEndpoint = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
const protocol = process.env.OTEL_EXPORTER_OTLP_PROTOCOL;

if (!endpoint || !endpoint.startsWith("http://127.0.0.1:")) {
  console.error("Bad OTEL_EXPORTER_OTLP_ENDPOINT:", endpoint);
  process.exit(11);
}
if (tracesEndpoint !== endpoint + "/v1/traces") {
  console.error("Bad OTEL_EXPORTER_OTLP_TRACES_ENDPOINT:", tracesEndpoint);
  process.exit(12);
}
if (protocol !== "http/protobuf") {
  console.error("Bad OTEL_EXPORTER_OTLP_PROTOCOL:", protocol);
  process.exit(13);
}

const baseNs = BigInt(Date.parse("2026-12-01T10:00:00.000Z")) * 1_000_000n;

function makeCaseSpans(n) {
  const traceId = "0000000000000000000000000000000" + n;
  const offset = BigInt(n) * 10_000_000_000n;
  const t0 = baseNs + offset;
  const issueId = "ENG-" + (400 + n);
  const prNum = String(400 + n);

  const rootSpan = {
    traceId,
    spanId: "root-" + n,
    name: "pr-triage",
    startTimeUnixNano: String(t0),
    endTimeUnixNano: String(t0 + 500_000_000n),
    attributes: [
      { key: "input.value", value: { stringValue: JSON.stringify({ prNumber: prNum }) } },
      { key: "output.value", value: { stringValue: JSON.stringify({ posted: true }) } },
      {
        key: "tag.tags",
        value: {
          arrayValue: {
            values: [{ stringValue: "case:t" + n }, { stringValue: "pr-triage" }],
          },
        },
      },
    ],
  };

  const readSpan = {
    traceId,
    spanId: "read-" + n,
    parentSpanId: "root-" + n,
    name: "execute_tool linear_get_issue",
    startTimeUnixNano: String(t0 + 50_000_000n),
    endTimeUnixNano: String(t0 + 150_000_000n),
    attributes: [
      { key: "gen_ai.operation.name", value: { stringValue: "execute_tool" } },
      { key: "gen_ai.tool.name", value: { stringValue: "linear_get_issue" } },
      { key: "gen_ai.tool.call.arguments", value: { stringValue: JSON.stringify({ pr: prNum }) } },
      { key: "gen_ai.tool.call.result", value: { stringValue: JSON.stringify({ id: issueId, state: "open" }) } },
    ],
  };

  const writeSpan = {
    traceId,
    spanId: "write-" + n,
    parentSpanId: "root-" + n,
    name: "execute_tool slack_post_message",
    startTimeUnixNano: String(t0 + 200_000_000n),
    endTimeUnixNano: String(t0 + 350_000_000n),
    attributes: [
      { key: "gen_ai.operation.name", value: { stringValue: "execute_tool" } },
      { key: "gen_ai.tool.name", value: { stringValue: "slack_post_message" } },
      { key: "gen_ai.tool.call.arguments", value: { stringValue: JSON.stringify({ channel: "C_TRIAGE", issue_id: issueId }) } },
      { key: "gen_ai.tool.call.result", value: { stringValue: JSON.stringify({ ok: true, ts: "1733044200." + n }) } },
    ],
  };

  return { rootSpan, readSpan, writeSpan };
}

async function postJson(url, payload, gzip = false) {
  const raw = Buffer.from(JSON.stringify(payload), "utf8");
  const body = gzip ? gzipSync(raw) : raw;
  const headers = { "Content-Type": "application/json" };
  if (gzip) headers["Content-Encoding"] = "gzip";
  const res = await fetch(url, { method: "POST", headers, body });
  const text = await res.text();
  if (res.status !== 200 || text !== "{}") {
    console.error("Unexpected receiver response:", res.status, text);
    process.exit(14);
  }
}

const c1 = makeCaseSpans(1);
const c2 = makeCaseSpans(2);
const c3 = makeCaseSpans(3);
const c4 = makeCaseSpans(4);

// Split case 1 across two separate POSTs to verify multi-line JSONL merging by traceId
await postJson(tracesEndpoint, { resourceSpans: [{ scopeSpans: [{ spans: [c1.rootSpan, c1.readSpan] }] }] });
await postJson(tracesEndpoint, { resourceSpans: [{ scopeSpans: [{ spans: [c1.writeSpan] }] }] });
// Plain JSON batch for case 2
await postJson(tracesEndpoint, { resourceSpans: [{ scopeSpans: [{ spans: [c2.rootSpan, c2.readSpan, c2.writeSpan] }] }] });
// Gzip-compressed OTLP payload for case 3
await postJson(tracesEndpoint, { resourceSpans: [{ scopeSpans: [{ spans: [c3.rootSpan, c3.readSpan, c3.writeSpan] }] }] }, true);
// Root "/" path accepted as well for case 4
await postJson(endpoint + "/", { resourceSpans: [{ scopeSpans: [{ spans: [c4.rootSpan, c4.readSpan, c4.writeSpan] }] }] });
`;

    await writeFile(childScript, scriptSource, "utf8");

    const stderrLines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      stderrLines.push(args.map(String).join(" "));
    });

    const exitCode = await handleCapture(["--out", outFile, "--", process.execPath, childScript]);
    expect(exitCode).toBe(0);

    const stderrText = stderrLines.join("\n");
    expect(stderrText).toContain("4 traces");
    expect(stderrText).toContain("8 tool spans");
    expect(stderrText).toContain(outFile);
    expect(stderrText).toContain(`Next: habaki protect --file ${outFile}`);

    // Strict 0o600 permissions on captured trace file
    const st = await stat(outFile);
    expect(st.mode & 0o777).toBe(0o600);

    // JSONL has 5 clean lines (5 valid POSTs)
    const rawLines = (await readFile(outFile, "utf8")).trim().split("\n");
    expect(rawLines).toHaveLength(5);

    // Feeds directly into loadTracesFromFile(..., { strictEvaluation: true }) -> reviewWorkflow -> checkTracesAgainstContract
    const config = emptyConfig();
    const { traces } = await loadTracesFromFile(outFile, config, { strictEvaluation: true });
    expect(traces).toHaveLength(4);
    for (const tr of traces) {
      expect(tr.steps.map((s) => s.canonicalToolKey)).toEqual(["linear_get_issue", "slack_post_message"]);
    }

    const contract = reviewWorkflow(traces.slice(0, 3), traces.slice(3), config, {}, () => {});
    expect(contract.schemaVersion).toBe(2);
    expect(contract.contracts[0]!.hardInvariants.outcome?.canonicalToolKey).toBe("slack_post_message");

    const cleanCheck = checkTracesAgainstContract(traces, contract, { config });
    expect(cleanCheck.passed).toBe(true);
    expect(cleanCheck.outcomes?.succeeded).toBe(4);

    // Mutate one trace to omit the Slack write and verify contract catches it
    const broken = traces.map((t, idx) =>
      idx === 3 ? { ...t, steps: t.steps.filter((s) => s.canonicalToolKey !== "slack_post_message") } : t,
    );
    const brokenCheck = checkTracesAgainstContract(broken, contract, { config });
    expect(brokenCheck.passed).toBe(false);
    expect(brokenCheck.outcomes?.reasons.outcome_missing).toBe(1);
  });

  it("propagates non-zero child exit codes, supports --quiet, --help, and forwards child flags after --", async () => {
    const dir = await makeTempDir("habaki-capture-exit-");
    const outFile = path.join(dir, "exit.jsonl");

    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      stdoutLines.push(args.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      stderrLines.push(args.map(String).join(" "));
    });

    // --help prints CAPTURE_HELP and exits 0
    expect(await handleCapture(["--help"])).toBe(0);
    expect(stdoutLines.join("\n")).toBe(CAPTURE_HELP);

    // Validation errors return 1
    expect(await handleCapture([])).toBe(1);
    expect(await handleCapture(["--out", "-", "--", process.execPath, "-e", "process.exit(0)"])).toBe(1);
    expect(await handleCapture(["--out", outFile])).toBe(1);
    expect(await handleCapture(["--out", outFile, "--"])).toBe(1);
    expect(await handleCapture(["--unknown-flag", "--out", outFile, "--", process.execPath])).toBe(1);

    // Child exit code 42 preserved, --quiet silences summary, child "--help" / "--out" after "--" are forwarded verbatim,
    // and traces emitted before a non-zero exit are still flushed to disk.
    const exitScript = path.join(dir, "exit-child.mjs");
    await writeFile(
      exitScript,
      `const args = process.argv.slice(2);
if (args[0] !== "--help" || args[1] !== "--out" || args[2] !== "child-out") process.exit(99);
const res = await fetch(process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: "tr-nonzero", spanId: "sp-nonzero", name: "root" }] }] }],
  }),
});
if (res.status !== 200) process.exit(98);
process.exit(42);
`,
      "utf8",
    );
    stderrLines.length = 0;
    const code = await handleCapture([
      "--out",
      outFile,
      "--quiet",
      "--",
      process.execPath,
      exitScript,
      "--help",
      "--out",
      "child-out",
    ]);
    expect(code).toBe(42);
    expect(stderrLines).toEqual([]);
    const saved = await readFile(outFile, "utf8");
    expect(saved).toContain("tr-nonzero");

    // captureOtlpTraces merges caller env with process.env while enforcing loopback OTLP vars
    const envOutFile = path.join(dir, "env-merge.jsonl");
    const envRes = await captureOtlpTraces({
      outPath: envOutFile,
      env: {
        HABAKI_CAPTURE_CUSTOM_TEST: "ok-123",
        OTEL_EXPORTER_OTLP_PROTOCOL: "grpc",
      },
      command: [
        process.execPath,
        "-e",
        `if (process.env.HABAKI_CAPTURE_CUSTOM_TEST !== "ok-123") process.exit(21);
         if (!process.env.PATH) process.exit(22);
         if (process.env.OTEL_EXPORTER_OTLP_PROTOCOL !== "http/protobuf") process.exit(23);
         process.exit(0);`,
      ],
    });
    expect(envRes.exitCode).toBe(0);

    // A program that sends every http request to a proxy must still send its traces here.
    for (const [before, after] of [
      [{ HTTP_PROXY: "http://proxy.example:1", NO_PROXY: "intern.example" }, "intern.example,127.0.0.1"],
      [{ http_proxy: "", all_proxy: "http://proxy.example:1", no_proxy: "*" }, "*"],
      [{ HTTP_PROXY: "http://proxy.example:1" }, "127.0.0.1"],
      [{ HTTPS_PROXY: "http://proxy.example:1" }, "-"],
    ] as Array<[Record<string, string>, string]>) {
      const none = Object.fromEntries(Object.keys(process.env).filter(name => /_proxy$/i.test(name)).map(name => [name, undefined]));
      const proxied = await captureOtlpTraces({
        outPath: path.join(dir, `proxy-${after.length}.jsonl`),
        env: { ...none, ...before, EXPECTED: after },
        command: [process.execPath, "-e", "for (const name of ['NO_PROXY', 'no_proxy']) if ((process.env[name] ?? '-') !== process.env.EXPECTED) process.exit(24)"],
      });
      expect(proxied.exitCode, after).toBe(0);
    }

    // Zero payloads received -> warns and omits "Next: habaki protect"
    const emptyOutFile = path.join(dir, "empty.jsonl");
    stderrLines.length = 0;
    const emptyCode = await handleCapture([
      "--out",
      emptyOutFile,
      "--",
      process.execPath,
      "-e",
      "process.exit(0)",
    ]);
    expect(emptyCode).toBe(0);
    const emptyStderr = stderrLines.join("\n");
    expect(emptyStderr).toContain("0 traces");
    expect(emptyStderr).toContain("No traces arrived.");
    expect(emptyStderr).toContain("habaki needs OTLP over HTTP");
    expect(emptyStderr).not.toContain("Next: habaki protect");

    // Empty OTLP batch ({ resourceSpans: [] }, 0 traces) -> omits "Next: habaki protect"
    const zeroTraceFile = path.join(dir, "zero-traces.jsonl");
    stderrLines.length = 0;
    const zeroTraceCode = await handleCapture([
      "--out",
      zeroTraceFile,
      "--",
      process.execPath,
      "-e",
      `fetch(process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ resourceSpans: [] }),
      }).then(r => process.exit(r.status === 200 ? 0 : 2))`,
    ]);
    expect(zeroTraceCode).toBe(0);
    const zeroTraceStderr = stderrLines.join("\n");
    expect(zeroTraceStderr).toContain("0 traces");
    expect(zeroTraceStderr).toContain("contained 0 traces");
    expect(zeroTraceStderr).not.toContain("Next: habaki protect");
  });

  it("refuses overwriting without --force, succeeds with --force (enforcing 0o600), and refuses symlinks even with --force", async () => {
    const dir = await makeTempDir("habaki-capture-sec-");
    const existingFile = path.join(dir, "existing.jsonl");
    await writeFile(existingFile, "sentinel-original\n", { mode: 0o644 });

    const stderrLines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      stderrLines.push(args.map(String).join(" "));
    });

    // Refuses overwrite without --force and preserves original contents
    const refused = await handleCapture([
      "--out",
      existingFile,
      "--",
      process.execPath,
      "-e",
      "process.exit(0)",
    ]);
    expect(refused).toBe(1);
    expect(await readFile(existingFile, "utf8")).toBe("sentinel-original\n");
    expect(stderrLines.join("\n")).toMatch(/already exists/i);

    // Succeeds with --force and tightens file mode to 0o600
    const forced = await handleCapture([
      "--out",
      existingFile,
      "--force",
      "--quiet",
      "--",
      process.execPath,
      "-e",
      `fetch(process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ resourceSpans: [] }),
      }).then(r => process.exit(r.status === 200 ? 0 : 2))`,
    ]);
    expect(forced).toBe(0);
    expect((await stat(existingFile)).mode & 0o777).toBe(0o600);
    expect(await readFile(existingFile, "utf8")).toBe('{"resourceSpans":[]}\n');

    // Live symlink refusal (even with --force!)
    const targetFile = path.join(dir, "victim.txt");
    await writeFile(targetFile, "do-not-touch\n", "utf8");
    const liveLink = path.join(dir, "live-link.jsonl");
    await symlink(targetFile, liveLink);

    const liveLinkCode = await handleCapture([
      "--out",
      liveLink,
      "--force",
      "--",
      process.execPath,
      "-e",
      "process.exit(0)",
    ]);
    expect(liveLinkCode).toBe(1);
    expect(await readFile(targetFile, "utf8")).toBe("do-not-touch\n");

    // Dangling symlink refusal (even with overwrite: true!)
    const danglingLink = path.join(dir, "dangling-link.jsonl");
    await symlink(path.join(dir, "does-not-exist.txt"), danglingLink);
    await expect(
      captureOtlpTraces({
        outPath: danglingLink,
        overwrite: true,
        command: [process.execPath, "-e", "process.exit(0)"],
      }),
    ).rejects.toThrow(/symbolic link/i);
  });

  it("enforces loopback 127.0.0.1 binding, rejects bad payloads (400), non-POST (405), unknown paths (404), and oversized bodies (413) without leaking PII", async () => {
    const dir = await makeTempDir("habaki-capture-http-");
    const outFile = path.join(dir, "http-test.jsonl");

    const receiver = await startOtlpLoopbackReceiver({
      outPath: outFile,
      maxPayloadBytes: 4096,
    });
    try {
      expect(receiver.host).toBe("127.0.0.1");
      expect(receiver.port).toBeGreaterThan(0);
      expect(receiver.endpoint).toBe(`http://127.0.0.1:${receiver.port}`);
      expect(receiver.tracesEndpoint).toBe(`http://127.0.0.1:${receiver.port}/v1/traces`);

      // Non-POST -> 405
      const getRes = await fetch(receiver.tracesEndpoint, { method: "GET" });
      expect(getRes.status).toBe(405);
      expect(getRes.headers.get("allow")).toBe("POST");

      // Unsupported path -> 404
      const notFoundRes = await fetch(`${receiver.endpoint}/v1/metrics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ resourceSpans: [] }),
      });
      expect(notFoundRes.status).toBe(404);

      // Invalid JSON containing sensitive token -> 400 and NEVER echoes PII
      const secret = "sk-live-secret-pii-value-99999";
      const badJsonRes = await fetch(receiver.tracesEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: `{"broken": "${secret}`,
      });
      expect(badJsonRes.status).toBe(400);
      const badJsonBody = await badJsonRes.text();
      expect(badJsonBody).not.toContain(secret);

      // Valid JSON but non-OTLP (no resourceSpans array) -> 400
      for (const badPayload of [{ hello: "world" }, [], { resourceSpans: "not-an-array" }]) {
        const res = await fetch(receiver.tracesEndpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(badPayload),
        });
        expect(res.status).toBe(400);
      }

      // Corrupt protobuf payload -> 400
      const protoRes = await fetch(receiver.tracesEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-protobuf" },
        body: Buffer.from([0x0a, 0xff, 0xff, 0xff]),
      });
      expect(protoRes.status).toBe(400);
      expect(await protoRes.text()).toContain("protobuf");

      // Span missing spanId or traceId -> 400 (never writes un-ingestible JSONL)
      for (const badSpan of [
        { traceId: "tr-missing-spanid", name: "missing-span-id" },
        { spanId: "sp-missing-traceid", name: "missing-trace-id" },
        { traceId: "  ", spanId: "sp-blank-traceid", name: "blank" },
      ]) {
        const res = await fetch(receiver.tracesEndpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [badSpan] }] }] }),
        });
        expect(res.status).toBe(400);
      }

      // Corrupt gzip -> 400
      const badGzipRes = await fetch(receiver.tracesEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Content-Encoding": "gzip" },
        body: Buffer.from("not-valid-gzip"),
      });
      expect(badGzipRes.status).toBe(400);

      // Oversized uncompressed body -> 413
      const bigRes = await fetch(receiver.tracesEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "x".repeat(5000),
      });
      expect(bigRes.status).toBe(413);

      // Gzip bomb (small compressed, > maxPayloadBytes uncompressed) -> 413
      const bomb = gzipSync(Buffer.from(JSON.stringify({ resourceSpans: [{ pad: "a".repeat(12_000) }] })));
      expect(bomb.length).toBeLessThan(4096);
      const bombRes = await fetch(receiver.tracesEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Content-Encoding": "gzip" },
        body: bomb,
      });
      expect(bombRes.status).toBe(413);

      // Valid payload after errors -> 200 {} and accurately counted
      const okPayload = {
        resourceSpans: [
          {
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: "tr-ok-1",
                    spanId: "sp-1",
                    name: "execute_tool fetch_order",
                    attributes: [
                      { key: "gen_ai.operation.name", value: { stringValue: "execute_tool" } },
                      { key: "gen_ai.tool.name", value: { stringValue: "fetch_order" } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      };
      const okRes = await fetch(receiver.tracesEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(okPayload),
      });
      expect(okRes.status).toBe(200);
      expect(await okRes.text()).toBe("{}");
    } finally {
      const stats = await receiver.close();
      expect(stats.payloadsCaptured).toBe(1);
      expect(stats.rejectedRequests).toBeGreaterThanOrEqual(12);
      expect(stats.writeErrors).toBe(0);
      expect(stats.traceCount).toBe(1);
      expect(stats.spanCount).toBe(1);
      expect(stats.toolSpanCount).toBe(1);
    }

    const lines = (await readFile(outFile, "utf8")).trim().split("\n");
    expect(lines).toHaveLength(1);
  });

  it("decodes binary OTLP protobuf (plain and gzipped) into ingestible OTLP JSONL", async () => {
    const dir = await makeTempDir("habaki-capture-proto-");
    const outFile = path.join(dir, "proto.jsonl");

    // Minimal protobuf wire encoder helpers for test fixtures
    const varint = (n: bigint | number): Buffer => {
      let v = BigInt.asUintN(64, BigInt(n));
      const out: number[] = [];
      do {
        let byte = Number(v & 0x7fn);
        v >>= 7n;
        if (v !== 0n) byte |= 0x80;
        out.push(byte);
      } while (v !== 0n);
      return Buffer.from(out);
    };
    const tag = (field: number, wire: number) => varint((field << 3) | wire);
    const lenField = (field: number, data: Buffer) => Buffer.concat([tag(field, 2), varint(data.length), data]);
    const strField = (field: number, s: string) => lenField(field, Buffer.from(s, "utf8"));
    const fixed64Field = (field: number, v: bigint) => {
      const b = Buffer.alloc(8);
      b.writeBigUInt64LE(v, 0);
      return Buffer.concat([tag(field, 1), b]);
    };
    const doubleField = (field: number, v: number) => {
      const b = Buffer.alloc(8);
      b.writeDoubleLE(v, 0);
      return Buffer.concat([tag(field, 1), b]);
    };
    const kv = (key: string, anyVal: Buffer) => Buffer.concat([strField(1, key), lenField(2, anyVal)]);
    const strVal = (s: string) => strField(1, s);
    const boolVal = (b: boolean) => Buffer.concat([tag(2, 0), varint(b ? 1 : 0)]);
    const intVal = (n: number) => Buffer.concat([tag(3, 0), varint(n)]);
    const dblVal = (n: number) => doubleField(4, n);
    const arrVal = (vals: Buffer[]) => lenField(5, Buffer.concat(vals.map((v) => lenField(1, v))));
    const kvListVal = (kvs: Buffer[]) => lenField(6, Buffer.concat(kvs.map((k) => lenField(1, k))));

    const traceIdBytes = Buffer.from("0123456789abcdef0123456789abcdef", "hex");
    const rootSpanIdBytes = Buffer.from("1111111111111111", "hex");
    const toolSpanIdBytes = Buffer.from("2222222222222222", "hex");
    const t0 = BigInt(Date.parse("2026-12-01T10:00:00.000Z")) * 1_000_000n;

    const rootSpan = Buffer.concat([
      lenField(1, traceIdBytes),
      lenField(2, rootSpanIdBytes),
      strField(5, "agent-run"),
      Buffer.concat([tag(6, 0), varint(1)]),
      fixed64Field(7, t0),
      fixed64Field(8, t0 + 500_000_000n),
      lenField(9, kv("tag.tags", arrVal([strVal("case:t1"), strVal("proto-suite")]))),
      lenField(9, kv("custom.meta", kvListVal([kv("retries", intVal(0)), kv("score", dblVal(0.95)), kv("ok", boolVal(true))]))),
      lenField(15, Buffer.concat([strField(2, "ok"), tag(3, 0), varint(1)])),
    ]);

    const toolSpan = Buffer.concat([
      lenField(1, traceIdBytes),
      lenField(2, toolSpanIdBytes),
      lenField(4, rootSpanIdBytes),
      strField(5, "execute_tool tickets_lookup"),
      fixed64Field(7, t0 + 100_000_000n),
      fixed64Field(8, t0 + 250_000_000n),
      lenField(9, kv("gen_ai.operation.name", strVal("execute_tool"))),
      lenField(9, kv("gen_ai.tool.name", strVal("tickets_lookup"))),
      lenField(9, kv("gen_ai.tool.call.arguments", strVal(JSON.stringify({ ref: "WEB-1" })))),
      lenField(9, kv("gen_ai.tool.call.result", strVal(JSON.stringify({ id: "TK-1" })))),
    ]);

    const resource = lenField(1, kv("service.name", strVal("py-agent")));
    const scope = Buffer.concat([strField(1, "opentelemetry.sdk"), strField(2, "1.27.0")]);
    const scopeSpans = Buffer.concat([lenField(1, scope), lenField(2, rootSpan), lenField(2, toolSpan)]);
    const resourceSpans = Buffer.concat([lenField(1, resource), lenField(2, scopeSpans)]);
    const reqBuf = lenField(1, resourceSpans);

    const decoded = decodeOtlpProtobufTraces(reqBuf);
    const rs = (decoded["resourceSpans"] as Array<Record<string, unknown>>)[0]!;
    const ss = (rs["scopeSpans"] as Array<Record<string, unknown>>)[0]!;
    const spans = ss["spans"] as Array<Record<string, unknown>>;
    expect(spans).toHaveLength(2);
    expect(spans[0]!["traceId"]).toBe("0123456789abcdef0123456789abcdef");
    expect(spans[0]!["spanId"]).toBe("1111111111111111");
    expect(spans[1]!["parentSpanId"]).toBe("1111111111111111");
    expect(spans[1]!["startTimeUnixNano"]).toBe(String(t0 + 100_000_000n));

    const receiver = await startOtlpLoopbackReceiver({ outPath: outFile });
    try {
      const plainRes = await fetch(receiver.tracesEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-protobuf" },
        body: reqBuf,
      });
      expect(plainRes.status).toBe(200);
      expect(plainRes.headers.get("content-type")).toContain("application/x-protobuf");

      const gzRes = await fetch(receiver.tracesEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-protobuf", "Content-Encoding": "gzip" },
        body: gzipSync(reqBuf),
      });
      expect(gzRes.status).toBe(200);
    } finally {
      const stats = await receiver.close();
      expect(stats.payloadsCaptured).toBe(2);
      expect(stats.traceCount).toBe(1);
      expect(stats.toolSpanCount).toBe(2);
    }

    const loaded = await loadTracesFromFile(outFile, emptyConfig(), { strictEvaluation: true });
    expect(loaded.traces).toHaveLength(1);
    expect(loaded.traces[0]!.tags).toEqual(["case:t1", "proto-suite"]);
    expect(loaded.traces[0]!.steps[0]!.canonicalToolKey).toBe("tickets_lookup");
  });

  it("handles lazy file creation on spawn errors, aggregate capture limits, --require-traces, and <4 trace guidance", async () => {
    const dir = await makeTempDir("habaki-capture-lazy-");
    const existing = path.join(dir, "keep-me.jsonl");
    await writeFile(existing, "important-existing-data\n", "utf8");
    const freshPath = path.join(dir, "never-created.jsonl");

    const stderrLines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      stderrLines.push(args.map(String).join(" "));
    });

    // Typoed command with --force must NOT truncate an existing file
    const badForce = await handleCapture(["--out", existing, "--force", "--", "nonexistent-cmd-xyz-99999"]);
    expect(badForce).toBe(127);
    expect(await readFile(existing, "utf8")).toBe("important-existing-data\n");

    // Typoed command on a new path must NOT create a 0-byte file blocking retry
    const badFresh = await handleCapture(["--out", freshPath, "--", "nonexistent-cmd-xyz-99999"]);
    expect(badFresh).toBe(127);
    await expect(stat(freshPath)).rejects.toMatchObject({ code: "ENOENT" });

    // --require-traces exits 1 when child exits 0 but emits 0 traces
    stderrLines.length = 0;
    const reqFail = await handleCapture([
      "--out",
      path.join(dir, "req-empty.jsonl"),
      "--require-traces",
      "--",
      process.execPath,
      "-e",
      "process.exit(0)",
    ]);
    expect(reqFail).toBe(1);
    expect(stderrLines.join("\n")).toContain("--require-traces failed");

    // Capturing 2 traces (< 4) prints single-file >=4 / --holdout guidance instead of a failing Next: command,
    // and surfaces rejectedRequests warning when bad payloads were also posted
    stderrLines.length = 0;
    const fewFile = path.join(dir, "two-traces.jsonl");
    const fewCode = await handleCapture([
      "--out",
      fewFile,
      "--",
      process.execPath,
      "-e",
      `async function run() {
        const url = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
        await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: "t-bad" }] }] }] }) });
        for (const id of ["tr-1", "tr-2"]) {
          await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: id, spanId: "sp-" + id, name: "root" }] }] }] }) });
        }
      }
      run().then(() => process.exit(0));`,
    ]);
    expect(fewCode).toBe(0);
    const fewStderr = stderrLines.join("\n");
    expect(fewStderr).toContain("1 OTLP request rejected");
    expect(fewStderr).toContain("Next: record at least 4 good runs. You have 2.");
    expect(fewStderr).toContain("--holdout");
    expect(fewStderr).not.toContain("Next: habaki protect --file");

    // Aggregate capture byte limit rejects further payloads with HTTP 413
    const capFile = path.join(dir, "capped.jsonl");
    const capReceiver = await startOtlpLoopbackReceiver({
      outPath: capFile,
      maxPayloadBytes: 4096,
      maxCaptureBytes: 260,
    });
    try {
      const payload = {
        resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: "tr-cap-1", spanId: "sp-1", name: "a".repeat(80) }] }] }],
      };
      const first = await fetch(capReceiver.tracesEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      expect(first.status).toBe(200);
      const second = await fetch(capReceiver.tracesEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      expect(second.status).toBe(413);
    } finally {
      const stats = await capReceiver.close();
      expect(stats.payloadsCaptured).toBe(1);
      expect(stats.rejectedRequests).toBe(1);
    }
  });
});

describe("in-process TypeScript SDK (createTraceRecorder & assertContract)", () => {
  it("records train + holdout + broken candidate (missing write, wrong ID, 1 ms overlap), passes clean, and throws HabakiContractError with plain-English ID A / ID B & 1 ms overlap messages", async () => {
    const dir = await makeTempDir("habaki-sdk-e2e-");
    const config = emptyConfig();

    // 1. Build training cases (t1..t3) with recorder
    const trainRec = createTraceRecorder({
      defaultTags: ["eval"],
      defaultModel: "claude-sonnet-4-5",
      baseTimeIso: "2026-12-01T10:00:00.000Z",
    });
    for (let i = 1; i <= 3; i++) {
      trainRec
        .case(`t${i}`, {
          input: { prNumber: `${100 + i}` },
          usage: { input: 2400, output: 180, cachedInput: 1200 },
        })
        .tool("lookup_issue", { pr: `${100 + i}` }, { issueId: `ENG-${100 + i}` }, { durationMs: 120 })
        .tool("post_slack", { issue_id: `ENG-${100 + i}`, channel: "C_OPS" }, { ok: true }, { durationMs: 90 })
        .finish({ output: { posted: true } });
    }

    const trainBundles = trainRec.toTraces();
    expect(trainBundles).toHaveLength(3);
    // Unique traceIds, auto case:t1..t3 tags, root SPAN + GENERATION + 2 TOOL observations
    expect(new Set(trainBundles.map((b) => b.traceId)).size).toBe(3);
    expect(trainBundles.map((b) => b.tags)).toEqual([
      ["eval", "case:t1"],
      ["eval", "case:t2"],
      ["eval", "case:t3"],
    ]);
    expect(trainBundles[0]!.observations.map((o) => o.type)).toEqual(["SPAN", "GENERATION", "TOOL", "TOOL"]);

    // Verify writeFile writes 0o600, refuses overwrite without flag, refuses symlinks, and reloads with strictEvaluation: true
    const trainFile = path.join(dir, "train.json");
    const writtenPath = await trainRec.writeFile(trainFile);
    expect(writtenPath).toBe(path.resolve(trainFile));
    expect((await stat(trainFile)).mode & 0o777).toBe(0o600);
    await expect(trainRec.writeFile(trainFile)).rejects.toThrow(/already exists/i);
    await expect(trainRec.writeFile(trainFile, { overwrite: true })).resolves.toBe(path.resolve(trainFile));

    const linkPath = path.join(dir, "link.json");
    await symlink(trainFile, linkPath);
    await expect(trainRec.writeFile(linkPath, { overwrite: true })).rejects.toThrow(/symbolic link/i);

    const loadedTrain = await loadTracesFromFile(trainFile, config, { strictEvaluation: true });
    expect(loadedTrain.traces).toHaveLength(3);
    expect(loadedTrain.traces[0]!.models).toEqual(["claude-sonnet-4-5"]);
    expect(loadedTrain.traces[0]!.totals.inputTokens).toBe(2400);
    expect(loadedTrain.traces[0]!.totals.outputTokens).toBe(180);
    expect(loadedTrain.traces[0]!.totals.cachedInputTokens).toBe(1200);

    // 2. Build holdout case (t4) in a separate recorder to verify traceIds never collide across recorders
    const holdoutRec = createTraceRecorder({
      defaultTags: ["eval"],
      defaultModel: "claude-sonnet-4-5",
      baseTimeIso: "2026-12-01T11:00:00.000Z",
    });
    holdoutRec
      .case("t4", {
        input: { prNumber: "104" },
        usage: { input: 2500, output: 190 },
      })
      .tool("lookup_issue", { pr: "104" }, { issueId: "ENG-104" }, { durationMs: 110 })
      .tool("post_slack", { issue_id: "ENG-104", channel: "C_OPS" }, { ok: true }, { durationMs: 85 })
      .finish({ output: { posted: true } });

    const holdoutNormalized = holdoutRec
      .toTraces()
      .map((b) => normalizeTraceBundle(b, config, { strictEvaluation: true }));

    // 3. Review workflow -> frozen contract.json
    const contract = reviewWorkflow(loadedTrain.traces, holdoutNormalized, config, {}, () => {});
    const contractFile = path.join(dir, "contract.json");
    await writeContractFile(contract, contractFile);

    // 4. Clean candidate passes assertContract via RawTraceBundle[], NormalizedTrace[], and file path
    const cleanBundles = [...trainBundles, ...holdoutRec.toTraces()];
    const passFromRaw = await assertContract(cleanBundles, contract);
    expect(passFromRaw.passed).toBe(true);
    expect(passFromRaw.report.outcomes?.succeeded).toBe(4);
    expect(passFromRaw.caseDetails).toHaveLength(4);

    const passFromNormalized = await assertContract(
      [...loadedTrain.traces, ...holdoutNormalized],
      contractFile,
    );
    expect(passFromNormalized.passed).toBe(true);

    const cleanFile = path.join(dir, "clean.json");
    await writeFile(cleanFile, JSON.stringify(cleanBundles, null, 2), "utf8");
    const passFromFiles = await assertContract(cleanFile, contractFile);
    expect(passFromFiles.passed).toBe(true);

    // 5. Broken candidate containing ALL 3 silent bugs:
    //    - t1: clean (returns ENG-101, posts ENG-101)
    //    - t2: missing write (returns ENG-102, never calls post_slack)
    //    - t3: wrong ID (lookup returns ENG-103, but post_slack uses ENG-101 from t1!)
    //    - t4: 1 ms overlap (lookup_issue 0..100ms, post_slack 99..179ms)
    const brokenRec = createTraceRecorder({
      defaultTags: ["eval"],
      baseTimeIso: "2026-12-01T12:00:00.000Z",
    });

    brokenRec
      .case("t1", { input: { prNumber: "101" } })
      .tool("lookup_issue", { pr: "101" }, { issueId: "ENG-101" }, { durationMs: 100 })
      .tool("post_slack", { issue_id: "ENG-101", channel: "C_OPS" }, { ok: true }, { durationMs: 80 })
      .finish({ output: { posted: true } });

    brokenRec
      .case("t2", { input: { prNumber: "102" } })
      .tool("lookup_issue", { pr: "102" }, { issueId: "ENG-102" }, { durationMs: 100 })
      .finish({ output: { posted: false } });

    brokenRec
      .case("t3", { input: { prNumber: "103" } })
      .tool("lookup_issue", { pr: "103" }, { issueId: "ENG-103" }, { durationMs: 100 })
      .tool("post_slack", { issue_id: "ENG-101", channel: "C_OPS" }, { ok: true }, { durationMs: 80 })
      .finish({ output: { posted: true } });

    brokenRec
      .case("t4", { input: { prNumber: "104" } })
      .tool("lookup_issue", { pr: "104" }, { issueId: "ENG-104" }, { startOffsetMs: 0, durationMs: 100 })
      .tool("post_slack", { issue_id: "ENG-104", channel: "C_OPS" }, { ok: true }, { startOffsetMs: 99, durationMs: 80 })
      .finish({ output: { posted: true } });

    let caught: unknown;
    try {
      await assertContract(brokenRec.toTraces(), contractFile);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    expect(caught).toBeInstanceOf(HabakiContractError);
    const contractErr = caught as HabakiContractError;
    expect(contractErr.name).toBe("HabakiContractError");
    expect(contractErr.report.passed).toBe(false);
    expect(contractErr.caseDetails).toHaveLength(4);

    // Plain-English, ANSI-free message with ID A / ID B cross-case clue, 1 ms overlap, and missing write
    expect(contractErr.message).not.toMatch(/\x1b\[/);
    expect(contractErr.message).toContain("ID A");
    expect(contractErr.message).toContain("ID B");
    expect(contractErr.message).toContain("matches case:t1's lookup");
    expect(contractErr.message).toContain("1 ms overlap");
    expect(contractErr.message).toContain("post_slack never called");

    // Zero raw IDs leaked in HabakiContractError.message!
    for (const rawId of ["ENG-101", "ENG-102", "ENG-103", "ENG-104"]) {
      expect(contractErr.message).not.toContain(rawId);
    }

    // Verify structured caseDetails match all 3 bugs
    const byCase = new Map(contractErr.caseDetails.map((d) => [d.caseLabel, d]));
    expect(byCase.get("case:t1")?.status).toBe("succeeded");
    expect(byCase.get("case:t2")?.reason).toBe("outcome_missing");
    expect(byCase.get("case:t3")?.reason).toBe("write_precondition_uncorrelated");
    expect(byCase.get("case:t3")?.idComparison?.lookupToken).toBe("ID A");
    expect(byCase.get("case:t3")?.idComparison?.writeToken).toBe("ID B");
    expect(byCase.get("case:t3")?.idComparison?.matchedCaseLabel).toBe("case:t1");
    expect(byCase.get("case:t4")?.reason).toBe("write_precondition_missing");
    expect(byCase.get("case:t4")?.timingOverlapMs).toBe(1);
  });

  it("handles tag deduplication, custom non-tN caseIds, error/httpStatus tool options, and timeout status cleanly", async () => {
    const rec = createTraceRecorder({ defaultTags: ["suite"] });

    // Any caseId becomes the case: tag
    rec
      .case("smoke-test", { tags: ["suite", "extra"] })
      .tool("fetch_item", { id: 1 }, { error: "timeout" }, {
        isError: true,
        errorMessage: "upstream gateway timeout",
        httpStatus: 504,
      })
      .finish({ status: "timeout", output: null });

    // Already-tagged t1 does not add duplicate case: tag
    rec
      .case("t1", { tags: ["case:t9"] })
      .tool("fetch_item", { id: 2 }, { ok: true });

    const bundles = rec.toTraces();
    expect(bundles).toHaveLength(2);
    expect(bundles[0]!.tags).toEqual(["suite", "extra", "case:smoke-test"]);
    expect(bundles[1]!.tags).toEqual(["suite", "case:t9"]);

    const normalized = bundles.map((b) => normalizeTraceBundle(b, emptyConfig(), { strictEvaluation: true }));
    expect(normalized[0]!.status).toBe("timeout");
    expect(normalized[0]!.steps[0]!.isError).toBe(true);
    expect(normalized[0]!.steps[0]!.httpStatus).toBe(504);
    expect(normalized[0]!.steps[0]!.errorClass).toBe("timeout");
    expect(normalized[1]!.status).toBe("ok");

    // Verify assertContract respects allowUnverified and strictWarnings options
    const trainRec = createTraceRecorder({ baseTimeIso: "2026-12-01T10:00:00.000Z" });
    for (let i = 1; i <= 4; i++) {
      trainRec
        .case(`t${i}`, { input: { req: i } })
        .tool("read_item", { req: i }, { itemId: `IT-${i}` }, { durationMs: 100 })
        .tool("write_item", { item_id: `IT-${i}` }, { ok: true }, { durationMs: 100 })
        .finish();
    }
    const norm = trainRec.toTraces().map((b) => normalizeTraceBundle(b, emptyConfig(), { strictEvaluation: true }));
    const contract = reviewWorkflow(norm.slice(0, 3), norm.slice(3), emptyConfig(), {}, () => {});

    // Uncertain timeout write blocks by default, allowed with allowUnverified: true
    const timeoutRec = createTraceRecorder({ baseTimeIso: "2026-12-01T11:00:00.000Z" });
    timeoutRec
      .case("t1", { input: { req: 1 } })
      .tool("read_item", { req: 1 }, { itemId: "IT-1" }, { durationMs: 100 })
      .tool("write_item", { item_id: "IT-1" }, null, {
        durationMs: 100,
        isError: true,
        httpStatus: 504,
        errorMessage: "Gateway Timeout",
      })
      .finish({ status: "timeout" });

    await expect(assertContract(timeoutRec, contract)).rejects.toBeInstanceOf(HabakiContractError);
    const allowed = await assertContract(timeoutRec, contract, { allowUnverified: true });
    expect(allowed.passed).toBe(true);
    expect(allowed.report.outcomes?.unverified).toBe(1);

    // Latency drift passes by default, blocks with strictWarnings: true
    const slowRec = createTraceRecorder({ baseTimeIso: "2026-12-01T12:00:00.000Z" });
    slowRec
      .case("t1", { input: { req: 1 } })
      .tool("read_item", { req: 1 }, { itemId: "IT-1" }, { durationMs: 100 })
      .tool("write_item", { item_id: "IT-1" }, { ok: true }, { durationMs: 5000 })
      .finish();

    const softPass = await assertContract(slowRec.toTraces(), contract);
    expect(softPass.passed).toBe(true);
    await expect(assertContract(slowRec.toTraces(), contract, { strictWarnings: true })).rejects.toBeInstanceOf(
      HabakiContractError,
    );
  });

  it("supports Cookbook Recipe 2 directly: reviewWorkflow accepts RawTraceBundle[] and TraceRecorder, and toNormalizedTraces() works with optional config", async () => {
    const trainRec = createTraceRecorder({
      defaultTags: ["eval", "ticket-routing"],
      defaultModel: "claude-sonnet-4-5",
      baseTimeIso: "2026-12-02T09:00:00.000Z",
    });
    for (let i = 1; i <= 3; i++) {
      trainRec
        .case(`t${i}`, { input: { subject: `Billing ticket ${i}` }, usage: { input: 1200, output: 140 } })
        .tool("tickets_get", { idx: i }, { ticket_id: `TK-20${i}`, priority: "high" })
        .tool("tickets_route", { ticket_id: `TK-20${i}`, queue: "billing" }, { ok: true })
        .finish({ output: { routed: true } });
    }

    const holdoutRec = createTraceRecorder({
      defaultTags: ["eval", "ticket-routing"],
      defaultModel: "claude-sonnet-4-5",
      baseTimeIso: "2026-12-02T10:00:00.000Z",
    });
    holdoutRec
      .case("t4", { input: { subject: "Billing ticket 4" }, usage: { input: 1250, output: 150 } })
      .tool("tickets_get", { idx: 4 }, { ticket_id: "TK-204", priority: "high" })
      .tool("tickets_route", { ticket_id: "TK-204", queue: "billing" }, { ok: true })
      .finish({ output: { routed: true } });

    // 1. Direct RawTraceBundle[] (Cookbook Recipe 2 exact call pattern)
    const contractFromRaw = reviewWorkflow(
      trainRec.toTraces(),
      holdoutRec.toTraces(),
      emptyConfig(),
      {},
      () => {},
    );
    expect(contractFromRaw.schemaVersion).toBe(2);
    expect(contractFromRaw.contracts[0]!.hardInvariants.outcome?.canonicalToolKey).toBe("tickets_route");

    // 2. Direct TraceRecorder instances
    const contractFromRecorders = reviewWorkflow(trainRec, holdoutRec, emptyConfig(), {}, () => {});
    expect(contractFromRecorders.contracts[0]!.hardInvariants.outcome).toEqual(
      contractFromRaw.contracts[0]!.hardInvariants.outcome,
    );

    // 3. recorder.toNormalizedTraces(config?) applies tool policy/aliases synchronously
    const normalizedDefault = trainRec.toNormalizedTraces();
    expect(normalizedDefault).toHaveLength(3);
    expect(normalizedDefault[0]!.steps.map((s) => s.canonicalToolKey)).toEqual([
      "tickets_get",
      "tickets_route",
    ]);

    const normalizedWithConfig = trainRec.toNormalizedTraces({
      version: 1,
      tools: {
        tickets_get: { sideEffect: "read_only", verified: true },
        tickets_route: { sideEffect: "mutating", verified: true },
      },
    });
    expect(normalizedWithConfig[0]!.steps[0]!.policy.sideEffect).toBe("read_only");
    expect(normalizedWithConfig[0]!.steps[0]!.policy.verified).toBe(true);
    expect(normalizedWithConfig[0]!.steps[1]!.policy.sideEffect).toBe("mutating");

    // 4. End-to-end assertContract on clean vs broken candidate using contractFromRaw
    const cleanCheck = await assertContract(holdoutRec, contractFromRaw);
    expect(cleanCheck.passed).toBe(true);

    const brokenRec = createTraceRecorder({ defaultTags: ["eval", "ticket-routing"] });
    brokenRec
      .case("t4", { input: { subject: "Billing ticket 4" } })
      .tool("tickets_get", { idx: 4 }, { ticket_id: "TK-204", priority: "high" })
      .finish({ output: { routed: false } });
    await expect(assertContract(brokenRec, contractFromRaw)).rejects.toBeInstanceOf(HabakiContractError);
  });

  it("deep-clones recorded data, blocks post-finish mutations & duplicate caseIds, preserves developer caseId labels, and strictly validates NormalizedTrace[]", async () => {
    const config = emptyConfig();

    // 1. Duplicate caseId throws
    const dupRec = createTraceRecorder();
    dupRec.case("route-x");
    expect(() => dupRec.case("route-x")).toThrow(/Duplicate caseId/i);

    // 2. .tool() or .finish() after .finish() throws
    const finRec = createTraceRecorder();
    const h = finRec.case("route-once").tool("lookup", { q: 1 }, { id: "ID-1" });
    h.finish({ output: { ok: true } });
    expect(() => h.tool("write", { id: "ID-1" }, { ok: true })).toThrow(/after \.finish\(\)/i);
    expect(() => h.finish()).toThrow(/more than once/i);

    // 3. Train a contract on 4 valid cases
    const trainRec = createTraceRecorder({ baseTimeIso: "2026-12-03T10:00:00.000Z" });
    for (let i = 1; i <= 4; i++) {
      trainRec
        .case(`t${i}`, { input: { req: i } })
        .tool("lookup_ticket", { req: i }, { ticket_id: `TK-${i}` })
        .tool("route_ticket", { ticket_id: `TK-${i}` }, { ok: true })
        .finish();
    }
    const norm = trainRec.toNormalizedTraces(config);
    const contract = reviewWorkflow(norm.slice(0, 3), norm.slice(3), config, {}, () => {});

    // 4. Deep-cloning prevents caller mutation after recording from flipping assertContract verdict
    const mutInput = { req: 10 };
    const mutToolIn = { ticket_id: "TK-10" };
    const mutToolOut = { ok: true };
    const mutUsage = { input: 500, output: 100 };
    const cloneRec = createTraceRecorder({ baseTimeIso: "2026-12-03T11:00:00.000Z" });
    cloneRec
      .case("route-clean", { input: mutInput, usage: mutUsage })
      .tool("lookup_ticket", mutInput, { ticket_id: "TK-10" })
      .tool("route_ticket", mutToolIn, mutToolOut)
      .finish({ output: mutToolOut });

    // Mutate every caller object after recording!
    mutInput.req = 9999;
    mutToolIn.ticket_id = "WRONG-ID";
    mutToolOut.ok = false;
    mutUsage.input = 999999;

    const clonePass = await assertContract(cloneRec, contract);
    expect(clonePass.passed).toBe(true);
    expect(clonePass.caseDetails[0]!.caseLabel).toBe("case:route-clean");

    // 5. Developer-chosen caseId labels are preserved in HabakiContractError (without leaking PII)
    const namedRec = createTraceRecorder({ baseTimeIso: "2026-12-03T12:00:00.000Z" });
    namedRec
      .case("route-billing", { input: { req: 1 } })
      .tool("lookup_ticket", { req: 1 }, { ticket_id: "TK-1" })
      .tool("route_ticket", { ticket_id: "TK-1" }, { ok: true })
      .finish();
    namedRec
      .case("route-wrong-id", { input: { req: 2 } })
      .tool("lookup_ticket", { req: 2 }, { ticket_id: "TK-2" })
      .tool("route_ticket", { ticket_id: "TK-1" }, { ok: true })
      .finish();
    namedRec
      .case("user@corp.example", { input: { req: 3 } })
      .tool("lookup_ticket", { req: 3 }, { ticket_id: "TK-3" })
      .finish();

    let caughtErr: HabakiContractError | undefined;
    try {
      await assertContract(namedRec, contract);
    } catch (err) {
      caughtErr = err as HabakiContractError;
    }
    expect(caughtErr).toBeInstanceOf(HabakiContractError);
    expect(caughtErr!.message).toContain("case:route-wrong-id");
    expect(caughtErr!.message).toContain("matches case:route-billing's lookup");
    expect(caughtErr!.message).not.toContain("user@corp.example");
    expect(caughtErr!.message).toContain("Hidden case 1");
    expect(caughtErr!.message).toContain("could be private");

    // 6. Strict validation of pre-normalized NormalizedTrace[] catches mismatched totals.toolCalls & invalid timestamps
    const badTotals = structuredClone(norm[0]!);
    badTotals.totals.toolCalls = 99;
    await expect(assertContract([badTotals], contract)).rejects.toThrow(/Invalid normalized trace/i);

    const badTimestamp = structuredClone(norm[0]!);
    badTimestamp.startedAt = "not-a-timestamp";
    await expect(assertContract([badTimestamp], contract)).rejects.toThrow(/Invalid normalized trace/i);

    const badStepOrder = structuredClone(norm[0]!);
    badStepOrder.steps[0]!.stepIndex = 5;
    await expect(assertContract([badStepOrder], contract)).rejects.toThrow(/Invalid normalized trace/i);
  });
});
