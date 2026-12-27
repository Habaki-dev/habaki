import { describe, expect, it } from "vitest";
import { emptyConfig } from "../src/config.js";
import { parseTraceText } from "../src/ingest/file.js";
import { fetchTracesFromLangfuse, validateLangfuseBaseUrl } from "../src/ingest/langfuse.js";
import { normalizeTraceBundle, type RawTraceBundle } from "../src/ingest/normalizer.js";

describe("Multi-Provider Trace Normalizer & Ingest (SPEC §4)", () => {
  const cfg = emptyConfig();

  it("keeps standalone span errors and results without trusting the span's own arguments", () => {
    for (const type of ["TOOL", "GENERATION"]) {
      const observation = {
        id: "root", traceId: "one", isRootObservation: true, type, name: "lookup", level: "ERROR",
        input: { destination: "not-from-caller" }, output: { ok: false },
      };
      const trace = normalizeTraceBundle({ traceId: "one", observations: [observation] }, cfg);
      expect(trace).toMatchObject({ name: "lookup", status: "error", rootInput: null, finalOutput: { ok: false } });
    }
  });

  it("extracts Anthropic cumulative multi-turn history without O(T^2) duplicates and reconciles child TOOL spans", () => {
    const bundle: RawTraceBundle = {
      traceId: "11111111-1111-4111-8111-111111111111",
      name: "claude-routine",
      observations: [
        {
          id: "root-1",
          traceId: "11111111-1111-4111-8111-111111111111",
          parentObservationId: null,
          isRootObservation: true,
          type: "SPAN",
          name: "claude-routine",
          startTime: "2026-12-01T10:00:00.000Z",
          endTime: "2026-12-01T10:00:08.000Z",
          input: { repo: "acme/web", pr: 42 },
        },
        {
          id: "gen-1",
          traceId: "11111111-1111-4111-8111-111111111111",
          parentObservationId: "root-1",
          type: "GENERATION",
          model: "claude-sonnet-4-5",
          startTime: "2026-12-01T10:00:00.100Z",
          endTime: "2026-12-01T10:00:01.000Z",
          input: { messages: [{ role: "user", content: "Inspect PR 42" }] },
          output: {
            role: "assistant",
            content: [
              { type: "tool_use", id: "toolu_1", name: "mcp__github__get_pr", input: { pr: 42 } },
            ],
          },
        },
        {
          id: "tool-1",
          traceId: "11111111-1111-4111-8111-111111111111",
          parentObservationId: "root-1",
          type: "TOOL",
          name: "mcp__github__get_pr",
          startTime: "2026-12-01T10:00:01.050Z",
          endTime: "2026-12-01T10:00:01.450Z",
          metadata: { tool_use_id: "toolu_1" },
          input: { pr: 42, timeoutMs: 30000 }, // host-injected default arg
          output: { content: [{ type: "text", text: JSON.stringify({ title: "Fix bug", sha: "abc1234" }) }] },
        },
        {
          id: "gen-2",
          traceId: "11111111-1111-4111-8111-111111111111",
          parentObservationId: "root-1",
          type: "GENERATION",
          model: "claude-sonnet-4-5",
          startTime: "2026-12-01T10:00:01.500Z",
          endTime: "2026-12-01T10:00:02.500Z",
          input: {
            messages: [
              { role: "user", content: "Inspect PR 42" },
              {
                role: "assistant",
                content: [{ type: "tool_use", id: "toolu_1", name: "mcp__github__get_pr", input: { pr: 42 } }],
              },
              {
                role: "user",
                content: [{ type: "tool_result", tool_use_id: "toolu_1", content: '{"title":"Fix bug","sha":"abc1234"}' }],
              },
            ],
          },
          output: { role: "assistant", content: [{ type: "text", text: "Done" }] },
        },
      ],
    };

    const trace = normalizeTraceBundle(bundle, cfg);
    expect(trace.steps).toHaveLength(1);
    const step = trace.steps[0]!;
    expect(step.canonicalToolKey).toBe("mcp__github__get_pr");
    expect(step.timingSource).toBe("span");
    expect(step.durationMs).toBe(400);
    expect(step.mcpEnvelopeUnwrapped).toBe(true);
    expect(step.output).toEqual({ title: "Fix bug", sha: "abc1234" });
    expect(step.outputBytes).toBeGreaterThan(30);
  });

  it("flags un-ID'd parallel same-tool Gemini calls as responsePairingAmbiguous", () => {
    const bundle: RawTraceBundle = {
      traceId: "22222222-2222-4222-8222-222222222222",
      observations: [
        {
          id: "g1",
          traceId: "22222222-2222-4222-8222-222222222222",
          type: "GENERATION",
          model: "gemini-4-hydrogen",
          startTime: "2026-12-01T10:00:00.000Z",
          endTime: "2026-12-01T10:00:01.000Z",
          input: { contents: [{ role: "user", parts: [{ text: "Check issues 1 and 2" }] }] },
          output: {
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [
                    { functionCall: { name: "get_issue", args: { id: "ISS-1" } } },
                    { functionCall: { name: "get_issue", args: { id: "ISS-2" } } },
                  ],
                },
              },
            ],
          },
        },
        {
          id: "g2",
          traceId: "22222222-2222-4222-8222-222222222222",
          type: "GENERATION",
          model: "gemini-4-hydrogen",
          startTime: "2026-12-01T10:00:02.000Z",
          endTime: "2026-12-01T10:00:03.000Z",
          input: {
            contents: [
              {
                role: "user",
                parts: [
                  { functionResponse: { name: "get_issue", response: { id: "ISS-2", state: "open" } } },
                  { functionResponse: { name: "get_issue", response: { id: "ISS-1", state: "closed" } } },
                ],
              },
            ],
          },
          output: { candidates: [{ content: { role: "model", parts: [{ text: "Done" }] } }] },
        },
      ],
    };

    const trace = normalizeTraceBundle(bundle, cfg);
    expect(trace.providers).toContain("gemini");
    expect(trace.steps).toHaveLength(2);
    expect(trace.steps[0]!.responsePairingAmbiguous).toBe(true);
    expect(trace.steps[1]!.responsePairingAmbiguous).toBe(true);
    expect(trace.steps[0]!.parallelGroupId).toBe(trace.steps[1]!.parallelGroupId);
  });

  it("extracts Codex CLI OpenAI Responses API function_call and local_shell_call cleanly", () => {
    const bundle: RawTraceBundle = {
      traceId: "33333333-3333-4333-8333-333333333333",
      observations: [
        {
          id: "c1",
          traceId: "33333333-3333-4333-8333-333333333333",
          type: "GENERATION",
          model: "codex-latest",
          startTime: "2026-12-01T10:00:00.000Z",
          endTime: "2026-12-01T10:00:01.000Z",
          input: { input: [{ role: "user", content: "Check PR 77" }] },
          output: {
            output: [
              {
                type: "local_shell_call",
                call_id: "call_sh_1",
                action: { command: ["bash", "-lc", "gh pr view 77 --json state -R org/repo"] },
              },
              {
                type: "function_call",
                call_id: "call_fn_2",
                name: "mcp__linear__get_issue",
                arguments: '{"id":"ENG-77"}',
              },
            ],
          },
        },
        {
          id: "c2",
          traceId: "33333333-3333-4333-8333-333333333333",
          type: "GENERATION",
          model: "codex-latest",
          startTime: "2026-12-01T10:00:02.000Z",
          endTime: "2026-12-01T10:00:03.000Z",
          input: {
            input: [
              { type: "local_shell_call_output", call_id: "call_sh_1", output: '{"state":"OPEN"}' },
              { type: "function_call_output", call_id: "call_fn_2", output: '{"id":"ENG-77","status":"open"}' },
            ],
          },
          output: { output: [{ role: "assistant", content: "All good" }] },
        },
      ],
    };

    const trace = normalizeTraceBundle(bundle, cfg);
    expect(trace.providers).toContain("openai_responses");
    expect(trace.steps).toHaveLength(2);
    expect(trace.steps[0]!.canonicalToolKey).toBe("cli:gh:pr:view");
    expect(trace.steps[1]!.canonicalToolKey).toBe("mcp__linear__get_issue");
    expect(trace.steps[1]!.output).toEqual({ id: "ENG-77", status: "open" });
  });

  it("rejects malformed or unidentified OTLP evaluation spans without echoing the record", () => {
    const span = { traceId: "case-a", spanId: "one", name: "root" };
    const payload = (spans: unknown[]) => JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans }] }] });
    const strict = { strictEvaluation: true };
    for (const broken of [null, { spanId: "private" }, { traceId: "private", spanId: "" }]) {
      for (const text of [payload([span, broken]), payload([span]) + "\n" + payload([broken])]) {
        expect(() => parseTraceText(text, cfg, strict)).toThrow(/^Invalid OTLP evaluation (?!.*private)/);
        expect(() => parseTraceText(text, cfg)).not.toThrow();
      }
    }
    const incomplete = JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [span] }, {}] }] });
    expect(() => parseTraceText(incomplete, cfg, strict)).toThrow(/Expected a spans array/);
    const valid = payload([span]) + "\n" + payload([{ ...span, spanId: "two", parentSpanId: "one" }]);
    expect(parseTraceText(valid, cfg, strict).traces).toHaveLength(1);
  });

  it("never converts a malformed OTLP boolean into a positive tool acknowledgement", () => {
    for (const ack of [false, true, "false"]) {
      const span = {
        traceId: "case-a", spanId: "post", name: "notify",
        attributes: [
          { key: "gen_ai.operation.name", value: { stringValue: "execute_tool" } },
          { key: "gen_ai.tool.call.result", value: { kvlistValue: {
            values: [{ key: "ok", value: { boolValue: ack } }],
          } } },
        ],
      };
      const text = JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [span] }] }] });
      const { traces } = parseTraceText(text, cfg, { strictEvaluation: true });
      expect(traces[0]!.steps[0]!.output).toEqual({ ok: typeof ack === "boolean" ? ack : undefined });
    }
  });

  it("parses OTLP ExportTraceServiceRequest GenAI tool spans and isolates subagent scopes", () => {
    const otlp = {
      resourceSpans: [
        {
          scopeSpans: [
            {
              spans: [
                {
                  traceId: "44444444444444444444444444444444",
                  spanId: "root",
                  name: "ops-triage",
                  startTimeUnixNano: "1764583200000000000",
                  endTimeUnixNano: "1764583205000000000",
                  attributes: [{ key: "input.value", value: { stringValue: '{"accountId":"ACC-9"}' } }],
                },
                {
                  traceId: "44444444444444444444444444444444",
                  spanId: "t1",
                  parentSpanId: "root",
                  name: "execute_tool",
                  startTimeUnixNano: "1764583201000000000",
                  endTimeUnixNano: "1764583201500000000",
                  attributes: [
                    { key: "gen_ai.operation.name", value: { stringValue: "execute_tool" } },
                    { key: "gen_ai.tool.name", value: { stringValue: "mcp__crm__get_account" } },
                    { key: "gen_ai.tool.call.id", value: { stringValue: "c1" } },
                    { key: "gen_ai.tool.call.arguments", value: { stringValue: '{"accountId":"ACC-9"}' } },
                    { key: "gen_ai.tool.call.result", value: { stringValue: '{"tier":"enterprise"} ...[truncated]' } },
                  ],
                },
                {
                  traceId: "44444444444444444444444444444444",
                  spanId: "subagent-1",
                  parentSpanId: "root",
                  name: "research-subagent",
                  startTimeUnixNano: "1764583202000000000",
                  endTimeUnixNano: "1764583204000000000",
                  attributes: [{ key: "gen_ai.operation.name", value: { stringValue: "invoke_agent" } }],
                },
                {
                  traceId: "44444444444444444444444444444444",
                  spanId: "sub-t1",
                  parentSpanId: "subagent-1",
                  name: "execute_tool",
                  startTimeUnixNano: "1764583202500000000",
                  endTimeUnixNano: "1764583203000000000",
                  attributes: [
                    { key: "gen_ai.operation.name", value: { stringValue: "execute_tool" } },
                    { key: "gen_ai.tool.name", value: { stringValue: "mcp__docs__search" } },
                    { key: "gen_ai.tool.call.arguments", value: { stringValue: '{"q":"sla"}' } },
                    { key: "gen_ai.tool.call.result", value: { stringValue: "@@@langfuseMedia:type=text/plain|id=m1@@@" } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };

    const res = parseTraceText(JSON.stringify(otlp), cfg);
    expect(res.traces).toHaveLength(1);
    const trace = res.traces[0]!;
    expect(trace.providers).toContain("otel_genai");
    expect(trace.agentScopes).toContain("root");
    expect(trace.agentScopes).toContain("subagent-1");

    const rootStep = trace.steps.find((s) => s.spanId === "t1")!;
    const subStep = trace.steps.find((s) => s.spanId === "sub-t1")!;
    expect(rootStep.agentScopeId).toBe("root");
    expect(rootStep.ioTruncated).toBe(true);
    expect(rootStep.ioOmittedReason).toBe("truncated");
    expect(subStep.agentScopeId).toBe("subagent-1");
    expect(subStep.ioTruncated).toBe(true);
    expect(subStep.ioOmittedReason).toBe("media_ref");
  });

  it("enforces HTTPS on non-loopback Langfuse URLs, skips in-flight traces, and falls back to v3 on 404", async () => {
    expect(() => validateLangfuseBaseUrl("http://langfuse.corp.internal")).toThrow(/insecure http/i);
    expect(validateLangfuseBaseUrl("http://127.0.0.1:3000")).toBe("http://127.0.0.1:3000");

    const nowMs = Date.parse("2026-12-07T12:00:00.000Z");
    const calls: string[] = [];

    // Mock v3 fallback (v2 returns 404)
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push(`${init?.method}:${init?.redirect}:${url}`);
      if (url.includes("/api/public/v2/observations")) {
        return new Response("Not Found", { status: 404 });
      }
      if (url.includes("/api/public/traces")) {
        return new Response(
          JSON.stringify({
            data: [
              { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", name: "closed-run" },
              { id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", name: "inflight-run" },
            ],
            meta: { totalPages: 1 },
          }),
          { status: 200 },
        );
      }
      if (url.includes("traceId=aaaaaaaa")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "obs-1",
                traceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
                type: "TOOL",
                name: "mcp__crm__get_account",
                startTime: "2026-12-07T11:50:00.000Z",
                endTime: "2026-12-07T11:50:01.000Z",
                input: { id: "A1" },
                output: { ok: true },
              },
            ],
            meta: { totalPages: 1 },
          }),
          { status: 200 },
        );
      }
      // In-flight trace ended only 10s ago -> MUST be skipped!
      return new Response(
        JSON.stringify({
          data: [
            {
              id: "obs-2",
              traceId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
              type: "TOOL",
              name: "mcp__crm__get_account",
              startTime: "2026-12-07T11:59:45.000Z",
              endTime: "2026-12-07T11:59:50.000Z",
              input: { id: "A2" },
              output: { ok: true },
            },
          ],
          meta: { totalPages: 1 },
        }),
        { status: 200 },
      );
    };

    const res = await fetchTracesFromLangfuse(
      {
        baseUrl: "https://selfhosted.langfuse.local",
        publicKey: "pk-test",
        secretKey: "sk-test",
        limit: 10,
        nowMs,
        fetchImpl: mockFetch,
      },
      cfg,
    );

    expect(res.apiMode).toBe("v3_fallback");
    expect(res.skippedInFlight).toBe(1);
    expect(res.traces).toHaveLength(1);
    expect(res.traces[0]!.traceId).toBe("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    expect(calls.every((c) => c.startsWith("GET:error:"))).toBe(true);
  });

  it("paginates Langfuse v2 cursors, selectively hydrates IDs, and falls back to intermediate GENERATIONs on truncation", async () => {
    const nowMs = Date.parse("2026-12-07T12:00:00.000Z");
    const hydratedBatches: string[][] = [];

    const mockFetch: typeof fetch = async (input) => {
      const url = new URL(String(input));
      const filterRaw = url.searchParams.get("filter");
      const traceIdParam = url.searchParams.get("traceId");
      const cursor = url.searchParams.get("cursor");

      // Phase A: root observation cursor pagination (page 1 -> page 2)
      if (!traceIdParam) {
        if (!cursor) {
          return new Response(
            JSON.stringify({
              data: [],
              meta: { cursor: "cur_p2" }, // 0-row page with non-null cursor MUST continue!
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "root-v2",
                traceId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
                isRootObservation: true,
                type: "SPAN",
                name: "v2-run",
                startTime: "2026-12-07T11:00:00.000Z",
                endTime: "2026-12-07T11:01:00.000Z",
              },
            ],
            meta: { cursor: null },
          }),
          { status: 200 },
        );
      }

      // Phase B1: non-io skeleton fetch
      if (!filterRaw) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "root-v2",
                traceId: traceIdParam,
                isRootObservation: true,
                type: "SPAN",
                name: "v2-run",
                startTime: "2026-12-07T11:00:00.000Z",
                endTime: "2026-12-07T11:01:00.000Z",
              },
              {
                id: "gen-1",
                traceId: traceIdParam,
                parentObservationId: "root-v2",
                type: "GENERATION",
                model: "claude-sonnet-4-5",
                startTime: "2026-12-07T11:00:01.000Z",
                endTime: "2026-12-07T11:00:05.000Z",
              },
              {
                id: "gen-2",
                traceId: traceIdParam,
                parentObservationId: "root-v2",
                type: "GENERATION",
                model: "claude-sonnet-4-5",
                startTime: "2026-12-07T11:00:10.000Z",
                endTime: "2026-12-07T11:00:15.000Z",
              },
            ],
            meta: { cursor: null },
          }),
          { status: 200 },
        );
      }

      // Phase B2/B3: selective ID hydration
      const parsedFilter = JSON.parse(filterRaw) as Array<{ value: string[] }>;
      const reqIds = parsedFilter[0]!.value;
      hydratedBatches.push(reqIds);

      const obsMap: Record<string, unknown> = {
        "root-v2": {
          id: "root-v2",
          traceId: traceIdParam,
          input: { target: "T-1" },
        },
        "gen-1": {
          id: "gen-1",
          traceId: traceIdParam,
          input: { messages: [{ role: "user", content: "Fetch T-1" }] },
          output: {
            role: "assistant",
            content: [{ type: "tool_use", id: "tu_1", name: "mcp__crm__get", input: { id: "T-1" } }],
          },
        },
        "gen-2": {
          id: "gen-2",
          traceId: traceIdParam,
          // Truncated terminal generation -> MUST trigger fallback hydration of gen-1!
          input: '{"messages": [...[truncated]',
          output: { role: "assistant", content: [{ type: "text", text: "Done" }] },
        },
      };

      return new Response(
        JSON.stringify({
          data: reqIds.map((id) => obsMap[id]).filter(Boolean),
        }),
        { status: 200 },
      );
    };

    const res = await fetchTracesFromLangfuse(
      {
        baseUrl: "https://cloud.langfuse.com",
        publicKey: "pk-test",
        secretKey: "sk-test",
        limit: 5,
        nowMs,
        fetchImpl: mockFetch,
      },
      cfg,
    );

    expect(res.apiMode).toBe("v2");
    expect(res.traces).toHaveLength(1);
    // First batch hydrates root-v2 + terminal gen-2; second batch falls back to hydrate gen-1!
    expect(hydratedBatches).toHaveLength(2);
    expect(hydratedBatches[0]).toContain("gen-2");
    expect(hydratedBatches[1]).toEqual(["gen-1"]);
    expect(res.traces[0]!.steps).toHaveLength(1);
    expect(res.traces[0]!.steps[0]!.canonicalToolKey).toBe("mcp__crm__get");
  });

  it("falls back cleanly to /api/public/traces when v2 observations returns HTTP 500", async () => {
    const nowMs = Date.parse("2026-12-07T12:00:00.000Z");
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/api/public/v2/observations")) {
        return new Response("Internal Server Error", { status: 500 });
      }
      if (url.includes("/api/public/traces")) {
        return new Response(
          JSON.stringify({
            data: [{ id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", name: "fallback-500" }],
            meta: { totalPages: 1 },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          data: [
            {
              id: "obs-500",
              traceId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
              type: "TOOL",
              name: "mcp__linear__get_issue",
              startTime: "2026-12-07T11:00:00.000Z",
              endTime: "2026-12-07T11:00:01.000Z",
              input: { id: "ENG-1" },
              output: { ok: true },
            },
          ],
          meta: { totalPages: 1 },
        }),
        { status: 200 },
      );
    };

    const res = await fetchTracesFromLangfuse(
      {
        baseUrl: "https://cloud.langfuse.com",
        publicKey: "pk-test",
        secretKey: "sk-test",
        limit: 5,
        nowMs,
        fetchImpl: mockFetch,
      },
      cfg,
    );

    expect(res.apiMode).toBe("v3_fallback");
    expect(res.traces).toHaveLength(1);
    expect(res.traces[0]!.steps[0]!.canonicalToolKey).toBe("mcp__linear__get_issue");
  });

  it("extracts numeric bytes, errors, and context/schema overhead from privacy-stripped OTel metadata.attributes", async () => {
    const { analyzeTraces } = await import("../src/analyze/pipeline.js");

    const makeOtelPrivacyTrace = (id: string): RawTraceBundle => ({
      traceId: id,
      observations: [
        {
          id: `${id}-gen`,
          traceId: id,
          parentObservationId: null,
          isRootObservation: true,
          type: "GENERATION",
          name: "chat.turn",
          startTime: "2026-12-08T09:00:00.000Z",
          endTime: "2026-12-08T09:00:12.000Z",
          input: null,
          output: null,
          metadata: {
            attributes: {
              "langfuse.observation.type": "GENERATION",
              "langfuse.observation.model.name": "claude-opus-4-5",
              "app.provider": "claudecli",
              "app.tool_schema_bytes": 180000,
              "app.context_tokens_last_request": 245000,
              "app.compaction_triggered": true,
              "app.model_ms": 9200,
              "app.tool_ms": 2800,
            },
          },
        },
        {
          id: `${id}-t1`,
          traceId: id,
          parentObservationId: `${id}-gen`,
          type: "TOOL",
          name: "notion_search",
          startTime: "2026-12-08T09:00:01.000Z",
          endTime: "2026-12-08T09:00:02.500Z",
          input: null,
          output: null,
          metadata: {
            attributes: {
              "langfuse.observation.type": "TOOL",
              "app.mcp_server": "notion",
              "app.tool_status": "ok",
              "app.result_bytes": 92000,
            },
          },
        },
        {
          id: `${id}-t2`,
          traceId: id,
          parentObservationId: `${id}-gen`,
          type: "TOOL",
          name: "notion_search",
          startTime: "2026-12-08T09:00:03.000Z",
          endTime: "2026-12-08T09:00:04.200Z",
          input: null,
          output: null,
          metadata: {
            attributes: {
              "langfuse.observation.type": "TOOL",
              "app.mcp_server": "notion",
              "app.tool_status": "error",
              "app.result_bytes": 400,
            },
          },
        },
      ],
    });

    const traces = [1, 2, 3].map((n) =>
      normalizeTraceBundle(makeOtelPrivacyTrace(`eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee${n}`), cfg),
    );
    expect(traces[0]!.telemetryMode).toBe("metadata_only");
    expect(traces[0]!.models).toContain("claude-opus-4-5");
    expect(traces[0]!.steps[0]!.outputBytes).toBe(92000);
    expect(traces[0]!.steps[1]!.isError).toBe(true);

    const report = analyzeTraces(traces, { source: "langfuse", config: cfg, minRuns: 3 });
    expect(report.summary.telemetryMode).toBe("metadata_only");
    expect(report.summary.contextOverhead?.p50ToolSchemaBytes).toBe(180000);
    expect(report.summary.contextOverhead?.maxContextTokens).toBe(245000);
    expect(report.summary.contextOverhead?.compactionTriggeredTraces).toBe(3);
    expect(report.bloatHotspots[0]?.canonicalToolKey).toBe("notion_search");
    expect(report.bloatHotspots[0]?.p95Bytes).toBe(92000);
    // Must NOT false-flag null-input calls as exact repeat loops!
    expect(report.clusters[0]?.repeatLoops).toEqual([]);
  });

  it("excludes zero-tool traces (totalToolMs === 0) from contextOverhead.p50ToolMs", async () => {
    const { analyzeTraces } = await import("../src/analyze/pipeline.js");

    const makeChatOnlyTrace = (id: string, modelMs: number, toolMs: number): RawTraceBundle => ({
      traceId: id,
      observations: [
        {
          id: `${id}-gen`,
          traceId: id,
          parentObservationId: null,
          isRootObservation: true,
          type: "GENERATION",
          name: "chat.turn",
          startTime: "2026-12-08T09:00:00.000Z",
          endTime: "2026-12-08T09:00:20.000Z",
          input: null,
          output: null,
          metadata: {
            attributes: {
              "langfuse.observation.type": "GENERATION",
              "app.model_ms": modelMs,
              "app.tool_ms": toolMs,
            },
          },
        },
      ],
    });

    // 3 chat-only traces with tool_ms = 0, plus 1 tool-using trace with tool_ms = 4500
    const mixed = [
      normalizeTraceBundle(makeChatOnlyTrace("ffffffff-ffff-4fff-8fff-fffffffffff1", 20_000, 0), cfg),
      normalizeTraceBundle(makeChatOnlyTrace("ffffffff-ffff-4fff-8fff-fffffffffff2", 22_000, 0), cfg),
      normalizeTraceBundle(makeChatOnlyTrace("ffffffff-ffff-4fff-8fff-fffffffffff3", 18_000, 0), cfg),
      normalizeTraceBundle(makeChatOnlyTrace("ffffffff-ffff-4fff-8fff-fffffffffff4", 25_000, 4_500), cfg),
    ];

    const report = analyzeTraces(mixed, { source: "langfuse", config: cfg, minRuns: 2 });
    expect(report.summary.contextOverhead?.p50ToolMs).toBe(4_500);
    expect(report.summary.contextOverhead?.p50ModelMs).toBe(20_000);

    // When all traces have tool_ms = 0, p50ToolMs should be null (not misleading 0ms)
    const zeroOnly = mixed.slice(0, 3);
    const zeroReport = analyzeTraces(zeroOnly, { source: "langfuse", config: cfg, minRuns: 2 });
    expect(zeroReport.summary.contextOverhead?.p50ToolMs).toBeNull();
  });

  it("ignores epoch-zero (1970-01-01) sentinel startTime timestamps instead of computing 56-year durations", async () => {
    const { analyzeTraces } = await import("../src/analyze/pipeline.js");
    const bundle: RawTraceBundle = {
      traceId: "99999999-9999-4999-8999-999999999999",
      observations: [
        {
          id: "err-startup-1",
          traceId: "99999999-9999-4999-8999-999999999999",
          type: "TOOL",
          name: "mcp_startup",
          level: "ERROR",
          startTime: "1970-01-01T00:00:00.000Z",
          endTime: "2026-12-07T13:19:30.512Z",
          input: null,
          output: null,
        },
        {
          id: "err-startup-2",
          traceId: "99999999-9999-4999-8999-999999999999",
          type: "TOOL",
          name: "mcp_startup",
          level: "ERROR",
          startTime: "1970-01-01T00:00:00.000Z",
          endTime: "2026-12-07T13:19:31.000Z",
          input: null,
          output: null,
        },
      ],
    };

    const trace = normalizeTraceBundle(bundle, cfg);
    expect(trace.durationMs).toBeNull();
    expect(trace.steps[0]!.durationMs).toBeNull();
    expect(trace.steps[0]!.timingSource).toBe("unknown");

    const report = analyzeTraces([trace], { source: "langfuse", config: cfg, minRuns: 2 });
    const hotspot = report.toolReliabilityHotspots.find((h) => h.canonicalToolKey === "mcp_startup")!;
    expect(hotspot).toBeDefined();
    expect(hotspot.p50Ms).toBeNull();
    expect(hotspot.p95Ms).toBeNull();
    expect(hotspot.reasons).toEqual(["high_error_rate"]);
  });

  it("merges host-native prefixes, doubled server prefixes, Codex dropped server prefixes, and config aliases without false-stripping domain names", async () => {
    const { analyzeTraces } = await import("../src/analyze/pipeline.js");

    // Existing config using legacy pre-merge names + conflicting native policy to test fail-closed merge
    const legacyConfig = {
      version: 1 as const,
      tools: {
        crm_crm_query: { sideEffect: "read_only" as const, verified: true },
        create_pdf_document: { sideEffect: "mutating" as const, verified: true },
        host_native_create_pdf_document: { sideEffect: "read_only" as const, verified: false },
      },
    };

    const claudeBundle: RawTraceBundle = {
      traceId: "12121212-1212-4121-8121-121212121211",
      observations: [
        {
          id: "c-1",
          traceId: "12121212-1212-4121-8121-121212121211",
          type: "TOOL",
          name: "crm_crm_query",
          startTime: "2026-12-08T10:00:00.000Z",
          endTime: "2026-12-08T10:00:01.000Z",
          metadata: { attributes: { "app.mcp_server": "crm" } },
        },
        {
          id: "c-2",
          traceId: "12121212-1212-4121-8121-121212121211",
          type: "TOOL",
          name: "create_pdf_document",
          startTime: "2026-12-08T10:00:02.000Z",
          endTime: "2026-12-08T10:00:02.200Z",
        },
        {
          id: "c-3",
          traceId: "12121212-1212-4121-8121-121212121211",
          type: "TOOL",
          name: "analytics_execute_query",
          startTime: "2026-12-08T10:00:03.000Z",
          endTime: "2026-12-08T10:00:04.000Z",
          metadata: { attributes: { "app.mcp_server": "analytics" } },
        },
        {
          id: "c-4",
          traceId: "12121212-1212-4121-8121-121212121211",
          type: "TOOL",
          name: "notion_notion-fetch",
          startTime: "2026-12-08T10:00:05.000Z",
          endTime: "2026-12-08T10:00:05.500Z",
          metadata: { attributes: { "app.mcp_server": "notion" } },
        },
        {
          id: "c-5",
          traceId: "12121212-1212-4121-8121-121212121211",
          type: "TOOL",
          name: "acme_native_transfer",
          startTime: "2026-12-08T10:00:06.000Z",
          endTime: "2026-12-08T10:00:06.500Z",
          metadata: { attributes: { "app.mcp_server": "acme" } },
        },
        {
          id: "c-6",
          traceId: "12121212-1212-4121-8121-121212121211",
          type: "TOOL",
          name: "transfer",
          startTime: "2026-12-08T10:00:07.000Z",
          endTime: "2026-12-08T10:00:07.500Z",
        },
      ],
    };

    const codexBundle: RawTraceBundle = {
      traceId: "12121212-1212-4121-8121-121212121212",
      observations: [
        {
          id: "x-1",
          traceId: "12121212-1212-4121-8121-121212121212",
          type: "TOOL",
          name: "crm_query",
          startTime: "2026-12-08T10:01:00.000Z",
          endTime: "2026-12-08T10:01:01.000Z",
          metadata: { attributes: { "app.mcp_server": "crm" } },
        },
        {
          id: "x-2",
          traceId: "12121212-1212-4121-8121-121212121212",
          type: "TOOL",
          // No mcpServer attribute: should still strip empirically because `create_pdf_document` co-occurs in batch
          name: "host_native_create_pdf_document",
          startTime: "2026-12-08T10:01:02.000Z",
          endTime: "2026-12-08T10:01:02.200Z",
        },
        {
          id: "x-3",
          traceId: "12121212-1212-4121-8121-121212121212",
          type: "TOOL",
          // Bare `list_skills` never appeared, but `host_native_` is proven in the batch -> strips cleanly
          name: "host_native_list_skills",
          startTime: "2026-12-08T10:01:02.500Z",
          endTime: "2026-12-08T10:01:02.600Z",
        },
        {
          id: "x-4",
          traceId: "12121212-1212-4121-8121-121212121212",
          type: "TOOL",
          // Codex dropped server prefix while keeping mcp_server attribute -> restores `analytics_execute_query`
          name: "execute_query",
          startTime: "2026-12-08T10:01:03.000Z",
          endTime: "2026-12-08T10:01:04.000Z",
          metadata: { attributes: { "app.mcp_server": "analytics" } },
        },
        {
          id: "x-5",
          traceId: "12121212-1212-4121-8121-121212121212",
          type: "TOOL",
          name: "notion-fetch",
          startTime: "2026-12-08T10:01:05.000Z",
          endTime: "2026-12-08T10:01:05.500Z",
          metadata: { attributes: { "app.mcp_server": "notion" } },
        },
      ],
    };

    const t1 = normalizeTraceBundle(claudeBundle, legacyConfig);
    const t2 = normalizeTraceBundle(codexBundle, legacyConfig);
    const report = analyzeTraces([t1, t2], { source: "langfuse", config: legacyConfig, minRuns: 2 });

    const byKey = new Map(report.toolsObserved.map((t) => [t.canonicalToolKey, t]));
    expect(byKey.get("crm_query")?.callCount).toBe(2);
    expect(byKey.get("crm_query")?.policy).toEqual({ sideEffect: "read_only", verified: true });
    expect(byKey.has("crm_crm_query")).toBe(false);

    expect(byKey.get("create_pdf_document")?.callCount).toBe(2);
    // Conflicting config entries (`mutating/verified` vs `read_only/unverified`) merge fail-closed!
    expect(byKey.get("create_pdf_document")?.policy).toEqual({ sideEffect: "mutating", verified: false });
    expect(byKey.has("host_native_create_pdf_document")).toBe(false);

    expect(byKey.get("list_skills")?.callCount).toBe(1);
    expect(byKey.has("host_native_list_skills")).toBe(false);

    expect(byKey.get("analytics_execute_query")?.callCount).toBe(2);
    expect(byKey.has("execute_query")).toBe(false);

    expect(byKey.get("notion-fetch")?.callCount).toBe(2);
    expect(byKey.has("notion_notion-fetch")).toBe(false);

    // Domain tool `acme_native_transfer` owned by mcpServer="acme" must NOT be falsely stripped to `transfer`
    expect(byKey.get("acme_native_transfer")?.callCount).toBe(1);
    expect(byKey.get("transfer")?.callCount).toBe(1);

    // Explicit config `stripToolPrefixes` and `toolAliases` work on a single trace without batch co-occurrence
    const aliasCfg = {
      version: 1 as const,
      stripToolPrefixes: ["custom_host_"],
      toolAliases: { legacy_search_v1: "search_docs" },
      tools: {
        search_docs: { sideEffect: "read_only" as const, verified: true },
      },
    };
    const singleTrace = normalizeTraceBundle(
      {
        traceId: "12121212-1212-4121-8121-121212121213",
        observations: [
          {
            id: "a-1",
            traceId: "12121212-1212-4121-8121-121212121213",
            type: "TOOL",
            name: "custom_host_legacy_search_v1",
            startTime: "2026-12-08T10:02:00.000Z",
            endTime: "2026-12-08T10:02:01.000Z",
          },
        ],
      },
      aliasCfg,
    );
    expect(singleTrace.steps[0]!.canonicalToolKey).toBe("search_docs");
    expect(singleTrace.steps[0]!.policy).toEqual({ sideEffect: "read_only", verified: true });

    // Legacy config containing ONLY `host_native_list_skills` resolves cleanly when span has mcpServer="host_native"
    const legacyNativeOnly = {
      version: 1 as const,
      tools: {
        host_native_list_skills: { sideEffect: "read_only" as const, verified: true },
      },
    };
    const nativeOnlyTrace = normalizeTraceBundle(
      {
        traceId: "12121212-1212-4121-8121-121212121214",
        observations: [
          {
            id: "n-1",
            traceId: "12121212-1212-4121-8121-121212121214",
            type: "TOOL",
            name: "host_native_list_skills",
            startTime: "2026-12-08T10:03:00.000Z",
            endTime: "2026-12-08T10:03:00.100Z",
            metadata: { attributes: { "mcp.server": "host_native" } },
          },
        ],
      },
      legacyNativeOnly,
    );
    expect(nativeOnlyTrace.steps[0]!.canonicalToolKey).toBe("list_skills");
    expect(nativeOnlyTrace.steps[0]!.policy).toEqual({ sideEffect: "read_only", verified: true });
  });

  it("reads flat OTel error_type/error_code/http_status, result_full_chars truncation, provider+billing_mode, startup_failure, result_item_count, and Langfuse-typed OTLP exports", async () => {
    const { analyzeTraces } = await import("../src/analyze/pipeline.js");
    const { parseOtlpTraceExport } = await import("../src/ingest/file.js");
    const { formatScanSummary } = await import("../src/emit/report.js");

    // Raw OTLP JSON using Langfuse observation types + vendor-neutral agent/tool attributes (without gen_ai.operation.name)
    const otlpPayload = {
      resourceSpans: [
        {
          scopeSpans: [
            {
              spans: [
                {
                  traceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                  spanId: "root-1",
                  name: "chat.turn",
                  startTimeUnixNano: "1796720000000000000",
                  endTimeUnixNano: "1796720020000000000",
                  attributes: [
                    { key: "langfuse.observation.type", value: { stringValue: "GENERATION" } },
                    { key: "langfuse.observation.model.name", value: { stringValue: "claude-opus-4-5" } },
                    { key: "gen_ai.provider.name", value: { stringValue: "anthropic" } },
                    { key: "agent.billing_mode", value: { stringValue: "subscription" } },
                    { key: "agent.tool_schema_bytes", value: { intValue: 450000 } },
                    { key: "agent.tool_schema_sent_bytes", value: { intValue: 48000 } },
                    { key: "agent.model_ms", value: { intValue: 18000 } },
                    { key: "agent.tool_ms", value: { intValue: 2000 } },
                    { key: "agent.run_kind", value: { stringValue: "routine" } },
                    { key: "agent.routine_id", value: { stringValue: "rt_01abc" } },
                  ],
                },
                {
                  traceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                  spanId: "tool-1",
                  parentSpanId: "root-1",
                  name: "analytics_execute_query",
                  startTimeUnixNano: "1796720001000000000",
                  endTimeUnixNano: "1796720002500000000",
                  attributes: [
                    { key: "langfuse.observation.type", value: { stringValue: "TOOL" } },
                    { key: "mcp.server.name", value: { stringValue: "analytics" } },
                    { key: "tool.result_bytes", value: { intValue: 28000 } },
                    { key: "tool.result_full_chars", value: { intValue: 120000 } },
                    { key: "tool.result_item_count", value: { intValue: 450 } },
                  ],
                },
                {
                  traceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                  spanId: "tool-2",
                  parentSpanId: "root-1",
                  name: "crm_crm_query",
                  startTimeUnixNano: "1796720003000000000",
                  endTimeUnixNano: "1796720004000000000",
                  status: { code: 2 },
                  attributes: [
                    { key: "langfuse.observation.type", value: { stringValue: "TOOL" } },
                    { key: "mcp.server.name", value: { stringValue: "crm" } },
                    { key: "tool.error_type", value: { stringValue: "invalid_request" } },
                    { key: "http.response.status_code", value: { intValue: 400 } },
                  ],
                },
                {
                  traceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                  spanId: "tool-3",
                  parentSpanId: "root-1",
                  name: "crm_crm_query",
                  startTimeUnixNano: "1796720005000000000",
                  endTimeUnixNano: "1796720006000000000",
                  status: { code: 2 },
                  attributes: [
                    { key: "langfuse.observation.type", value: { stringValue: "TOOL" } },
                    { key: "mcp.server.name", value: { stringValue: "crm" } },
                    { key: "tool.error_type", value: { stringValue: "upstream_timeout" } },
                    { key: "http.response.status_code", value: { intValue: 504 } },
                  ],
                },
                {
                  traceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                  spanId: "tool-4",
                  parentSpanId: "root-1",
                  name: "codex_mcp_startup",
                  startTimeUnixNano: "0",
                  endTimeUnixNano: "1796720007000000000",
                  status: { code: 2 },
                  attributes: [
                    { key: "langfuse.observation.type", value: { stringValue: "TOOL" } },
                    { key: "tool.startup_failure", value: { boolValue: true } },
                    // Prose in error_type must be rejected by strict closed-token sanitizer (no PII leak)
                    { key: "tool.error_type", value: { stringValue: "raw prose with alice@example.com secret" } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };

    const bundles = parseOtlpTraceExport(otlpPayload);
    expect(bundles).toHaveLength(1);
    const t1 = normalizeTraceBundle(bundles[0]!, cfg);

    // Second trace on openai-api backend to test per-backend breakdown
    const t2 = normalizeTraceBundle(
      {
        traceId: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        observations: [
          {
            id: "o-root",
            traceId: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            type: "GENERATION",
            name: "chat.turn",
            startTime: "2026-12-08T10:00:00.000Z",
            endTime: "2026-12-08T10:00:25.000Z",
            metadata: {
              attributes: {
                "gen_ai.provider.name": "openai-api",
                "agent.billing_mode": "api",
                "agent.tool_schema_bytes": 910000,
                "agent.model_ms": 25000,
              },
            },
          },
        ],
      },
      cfg,
    );

    expect(t1.backendPath).toBe("anthropic/subscription");
    expect(t1.runKind).toBe("routine");
    expect(t1.routineId).toBe("rt_01abc");
    // Must prefer tool_schema_sent_bytes (48000) over total tool_schema_bytes (450000)
    expect(t1.totals.maxToolSchemaBytes).toBe(48000);
    expect(t2.providers).toContain("openai_chat");
    expect(t2.backendPath).toBe("openai-api/api");

    const analyticsStep = t1.steps.find((s) => s.canonicalToolKey === "analytics_execute_query")!;
    expect(analyticsStep.ioTruncated).toBe(true);
    expect(analyticsStep.outputFullChars).toBe(120000);
    expect(analyticsStep.outputItemCount).toBe(450);

    const startupStep = t1.steps.find((s) => s.canonicalToolKey === "codex_mcp_startup")!;
    expect(startupStep.durationMs).toBeNull();
    expect(startupStep.isStartupFailure).toBe(true);
    expect(startupStep.errorClass).toBe("startup_failed");
    expect(startupStep.errorType).toBeUndefined(); // prose rejected by closed-token gate!

    const report = analyzeTraces([t1, t2], { source: "file", config: cfg, minRuns: 2 });
    expect(report.summary.truncationCount).toBe(1);
    expect(report.summary.contextOverhead?.byBackend).toHaveLength(2);
    expect(report.summary.contextOverhead?.byBackend?.find((b) => b.backendPath === "anthropic/subscription")?.p50ToolSchemaBytes).toBe(48000);
    expect(report.summary.contextOverhead?.byBackend?.find((b) => b.backendPath === "openai-api/api")?.p50ToolSchemaBytes).toBe(910000);

    const crmHotspot = report.toolReliabilityHotspots.find((h) => h.canonicalToolKey === "crm_query")!;
    expect(crmHotspot.errorBreakdown).toEqual({ timeout: 1, validation: 1 });

    const startupHotspot = report.toolReliabilityHotspots.find((h) => h.canonicalToolKey === "codex_mcp_startup")!;
    expect(startupHotspot.reasons).toEqual(["startup_failure"]);
    expect(startupHotspot.startupFailureCount).toBe(1);

    const analyticsTool = report.toolsObserved.find((t) => t.canonicalToolKey === "analytics_execute_query")!;
    expect(analyticsTool.truncatedCalls).toBe(1);
    expect(analyticsTool.p95ItemCount).toBe(450);

    const summary = formatScanSummary(report);
    expect(summary).toContain("anthropic/subscription");
    expect(summary).toContain("openai-api/api");
    expect(summary).toContain("Request timed out [timeout]: 1");
    expect(summary).toContain("Validation failed [validation]: 1");
    expect(summary).toContain("1 truncated");
    expect(summary).not.toContain("alice@example.com");
  });

  it("maps structured error_type ('validation', 'auth') and error_code ('auth_expired', 'crm_invalid_field') cleanly", async () => {
    const { classifyErrorText, classifyStructuredError } = await import("../src/ir/trace.js");
    expect(classifyStructuredError({ errorType: "validation" })).toBe("validation");
    expect(classifyStructuredError({ errorType: "auth" })).toBe("http_401");
    expect(classifyStructuredError({ errorCode: "auth_expired" })).toBe("http_401");
    expect(classifyStructuredError({ errorCode: "crm_invalid_field" })).toBe("validation");

    // Bare 3-digit numbers in shell outputs (e.g. macOS UID 501, byte count 404) must NOT trigger HTTP errors
    expect(classifyErrorText("ls: drwxr-xr-x 12 501 staff 404 Dec 9 foo")).toBe("other");
    expect(classifyErrorText("Exit code 1 at line 502 column 401")).toBe("other");
    // Explicit HTTP/status contexts still classify accurately
    expect(classifyErrorText("HTTP 502 Bad Gateway")).toBe("http_5xx");
    expect(classifyErrorText("Request failed with status: 503")).toBe("http_5xx");
    expect(classifyErrorText("Error 404 Not Found")).toBe("http_404");
    expect(classifyErrorText("HTTP/1.1 401 Unauthorized")).toBe("http_401");
    expect(classifyErrorText("status_code=429")).toBe("http_429");
  });
});
