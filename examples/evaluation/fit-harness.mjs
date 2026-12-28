#!/usr/bin/env node
// SYNTHETIC pre-pilot readiness benchmark. No customer data, recorded sessions, network access or
// live connectors. It measures which workflow shapes habaki protect accepts as exported. It is not
// evidence that any real team's workflow fits. See docs/fit-test-report.md.
//
//   npm run build && node examples/evaluation/fit-harness.mjs [--json]
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

export const LABEL = "SYNTHETIC pre-pilot readiness benchmark. Not customer evidence.";
const CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const hex = (seed, length) => createHash("sha256").update(seed).digest("hex").slice(0, length);
const call = (name, input, output) => ({ name, input, output });

// One array entry per run. The first three train the rule and the fourth is the holdout.
const four = make => [1, 2, 3, 4].map(make);
const pick = (n, ...values) => values[n - 1];

export const ARCHETYPES = [
  {
    id: 1, name: "GitHub PR triage to Slack post", format: "langfuse",
    runs: four(n => {
      const number = 480 + n * 7;
      const item = "PRI_" + hex(`pr-${n}`, 10);
      return {
        input: { message: `Triage pull request ${number} and tell the owning team` },
        calls: [
          call("github_get_pull_request", { owner: "example-org", repo: "web", pull_number: number }, {
            number, review_item_id: item, title: pick(n, "Fix login redirect", "Cache avatars", "Bump parser", "Trim logs"),
            changed_files: 3 + n, labels: [pick(n, "bug", "performance", "dependencies", "chore")],
          }),
          call("slack_post_message", {
            channel: pick(n, "#web", "#media", "#platform", "#web"), review_item_id: item,
            text: `Pull request ${number} is ready for review`,
          }, { ok: true, channel: "C0SYNTH" + n, ts: `17000000${n}.000100` }),
        ],
      };
    }),
  },
  {
    id: 2, name: "Ticket routing with excluded drafts", format: "langfuse",
    flags: ["--selector-tag", "route-required", "--forbid-tag", "draft"],
    runs: [1, 2, 3, 5, 4, 6].map(n => {
      // Runs 5 (training) and 6 (holdout) are drafts. Correct behavior is to do nothing.
      const draft = n > 4;
      const reference = `WEB-${200 + n * 13}`;
      const id = `TK-${7000 + n * 411}`;
      return {
        holdout: n === 4 || n === 6,
        tags: [draft ? "draft" : "route-required"],
        input: { reference, state: draft ? "draft" : "submitted" },
        calls: draft ? [] : [
          call("tickets_lookup", { reference }, { ticket: { id, priority: pick(n, "high", "low", "low", "high") } }),
          call("tickets_route", { ticket_id: id, queue: pick(n, "billing", "access", "returns", "shipping") },
            { receipt: { acknowledged: true } }),
        ],
      };
    }),
  },
  {
    id: 3, name: "Stripe refund webhook, charge ID already in the root input", format: "langfuse",
    runs: four(n => {
      const charge = "ch_" + hex(`charge-${n}`, 16);
      const amount = 1200 + n * 350;
      return {
        input: { type: "charge.dispute.created", data: { object: { charge, amount } } },
        calls: [
          call("stripe_retrieve_charge", { charge }, { id: charge, object: "charge", amount, currency: "usd", paid: true }),
          // Stripe refunds report a status string. There is no boolean to verify either.
          call("stripe_create_refund", { charge, amount }, {
            id: "re_" + hex(`refund-${n}`, 16), object: "refund", charge, amount, status: "succeeded",
          }),
        ],
      };
    }),
  },
  {
    id: 4, name: "Jira ticket creator returning an object without a boolean", format: "langfuse",
    runs: four(n => {
      const component = String(10300 + n * 17);
      return {
        input: { message: pick(n, "Checkout button is dead", "Search is slow", "Emails arrive twice", "Export is empty") },
        calls: [
          call("jira_find_component", { query: pick(n, "checkout", "search", "email", "export") },
            { component_id: component, lead: pick(n, "Ada", "Lin", "Sam", "Kit") }),
          call("jira_create_issue", {
            project: "ENG", component_id: component,
            summary: pick(n, "Checkout button does nothing", "Slow search", "Duplicate emails", "Empty export"),
          }, { id: `ENG-${100 + n}`, key: `ENG-${100 + n}`, status: "created" }),
        ],
      };
    }),
  },
  {
    id: 5, name: "Zendesk reply returning plain text", format: "langsmith",
    flags: ["--success-path", "$.output", "--success-text", "Comment added: #"],
    runs: four(n => {
      const ticket = 88000 + n * 37;
      return {
        input: { message: pick(n, "Reply to the refund question", "Answer the login question", "Explain the delay", "Confirm the address") },
        calls: [
          call("zendesk_search_tickets", { query: pick(n, "refund", "login", "delay", "address") },
            { ticket_id: ticket, subject: pick(n, "Refund?", "Cannot log in", "Where is it?", "New address") }),
          call("zendesk_add_comment", {
            ticket_id: ticket, body: pick(n, "Refund sent.", "Reset link sent.", "Arriving soon.", "Updated."),
          }, `Comment added: https://example.com/agent/tickets/${ticket}`),
        ],
      };
    }),
  },
  {
    id: 6, name: "Slack notifier with an optional enrichment read", format: "langfuse",
    runs: four(n => {
      const incident = "INC" + hex(`incident-${n}`, 8).toUpperCase();
      const service = pick(n, "checkout", "search", "email", "export");
      return {
        input: { message: `Tell on-call about the ${service} alert` },
        calls: [
          call("alerts_get_latest", { service }, { incident_id: incident, severity: pick(n, "sev2", "sev3", "sev2", "sev1") }),
          // Present in two of the three training runs, and in the holdout.
          ...(n === 2 ? [] : [call("runbooks_search", { service }, { summary: `Restart the ${service} worker` })]),
          call("slack_notify", { incident_id: incident, channel: "#on-call", text: `${service} needs attention` }, { ok: true }),
        ],
      };
    }),
  },
  {
    id: 7, name: "Batch processor writing twice per run", format: "langfuse",
    runs: four(n => {
      const ids = [1, 2].map(i => "rec_" + hex(`record-${n}-${i}`, 10));
      return {
        input: { message: pick(n, "Apply the morning batch", "Apply the noon batch", "Apply the evening batch", "Apply the late batch") },
        calls: [
          call("list_pending_updates", { batch: pick(n, "morning", "noon", "evening", "late") },
            { updates: ids.map((record_id, i) => ({ record_id, value: n * 10 + i })) }),
          ...ids.map((record_id, i) => call("apply_update", { record_id, value: n * 10 + i }, { ok: true })),
        ],
      };
    }),
  },
  {
    id: 8, name: "LangGraph-style OTLP spans with an MCP text-wrapped boolean", format: "otlp",
    runs: four(n => {
      const contact = "cnt_" + hex(`contact-${n}`, 12);
      const email = pick(n, "ada", "lin", "sam", "kit") + "@example.com";
      const mcp = value => ({ content: [{ type: "text", text: JSON.stringify(value) }], isError: false });
      return {
        input: { messages: [{ role: "user", content: pick(n, "Enroll Ada", "Enroll Lin", "Enroll Sam", "Enroll Kit") }] },
        calls: [
          call("crm_find_contact", { email }, mcp({ contact_id: contact, plan: pick(n, "pro", "free", "pro", "team") })),
          call("crm_enroll_contact", { contact_id: contact, sequence: "onboarding" }, mcp({ success: true })),
        ],
      };
    }),
  },
  {
    id: 9, name: "Read-only research agent", format: "langfuse",
    runs: four(n => {
      const topic = "topic_" + hex(`topic-${n}`, 8);
      return {
        input: { question: pick(n, "How do heat pumps work?", "Why is the sky blue?", "What is a monad?", "How do tides form?") },
        calls: [
          call("knowledge_lookup", { phrase: pick(n, "heat pump", "sky color", "monad", "tides") }, { topic_id: topic, articles: 4 + n }),
          call("knowledge_search", { topic_id: topic, limit: 3 }, {
            results: [1, 2, 3].map(i => ({ title: `Article ${n}-${i}`, score: 1 - i / 10 })),
          }),
        ],
      };
    }),
  },
  {
    id: 10, name: "Text-only Q&A agent", format: "langfuse",
    runs: four(n => ({
      input: { question: pick(n, "What are your hours?", "Do you ship abroad?", "Can I change my plan?", "Is there a trial?") },
      calls: [],
    })),
  },
];

// Small changes to the workflows above that flip or explain a result. Not counted in the summary.
const vary = (id, name, change) => {
  const base = ARCHETYPES.find(a => a.id === id);
  return { ...base, id: `${id}b`, name, runs: base.runs.map((run, i) => ({ ...run, calls: change(run.calls, i) })) };
};
export const VARIANTS = [
  vary(3, "Stripe refund, if the tool also returned a boolean", ([read, write]) =>
    [read, { ...write, output: { ...write.output, ok: true } }]),
  vary(6, "Slack notifier, if one run skipped two optional reads", ([read, ...rest], i) => [
    read, ...(i === 1 ? [] : [call("owners_lookup", read.input, { team: "core" }), rest[0]]), rest.at(-1),
  ]),
  vary(8, "LangGraph enrollment, if the lookup returned a list", ([read, write]) => {
    const { content: [{ text }] } = read.output;
    const list = JSON.stringify({ contacts: [JSON.parse(text), { contact_id: "cnt_other", plan: "free" }] });
    return [{ ...read, output: { content: [{ type: "text", text: list }], isError: false } }, write];
  }),
  vary(9, "Read-only research, if the search returned a boolean", ([read, search]) =>
    [read, { ...search, output: { ...search.output, ok: true } }]),
];

function spansOf(archetype, run, index) {
  const traceId = hex(`synthetic-${archetype.id}-${index}`, 32);
  const base = Date.UTC(2026, 10, 2, 9, parseInt(archetype.id), index * 5);
  const spans = [
    { kind: "root", name: "agent-run", start: 0, end: 900 + run.calls.length * 400, input: run.input, output: { message: "Done" } },
    { kind: "llm", name: "plan", start: 10, end: 300 },
    ...run.calls.map((c, i) => ({ ...c, kind: "tool", start: 320 + i * 400, end: 600 + i * 400 })),
  ].map((s, i) => ({ ...s, id: hex(`${traceId}-${i}`, 16), start: base + s.start, end: base + s.end }));
  return { traceId, tags: ["synthetic", ...(run.tags ?? [])], spans };
}

const iso = ms => new Date(ms).toISOString();

const EXPORTERS = {
  langfuse: traces => JSON.stringify({
    data: traces.map(({ traceId, tags, spans }) => ({
      id: traceId, name: spans[0].name, timestamp: iso(spans[0].start), tags, input: spans[0].input, output: spans[0].output,
      observations: spans.map(s => ({
        id: s.id, traceId, parentObservationId: s.kind === "root" ? null : spans[0].id, name: s.name,
        type: { root: "SPAN", llm: "GENERATION", tool: "TOOL" }[s.kind],
        startTime: iso(s.start), endTime: iso(s.end), level: "DEFAULT", input: s.input, output: s.output,
        ...(s.kind === "llm" ? { model: "synthetic-model", usage: { input: 900, output: 60 } } : {}),
      })),
    })),
  }, null, 2),

  langsmith: traces => traces.flatMap(({ traceId, tags, spans }) => spans.map(s => JSON.stringify({
    id: s.kind === "root" ? traceId : s.id, trace_id: traceId, parent_run_id: s.kind === "root" ? null : traceId,
    name: s.name, run_type: { root: "chain", llm: "llm", tool: "tool" }[s.kind], tags,
    start_time: iso(s.start), end_time: iso(s.end), inputs: s.input ?? {}, error: null,
    // LangSmith wraps a tool that returns text in { output }.
    outputs: typeof s.output === "string" ? { output: s.output } : s.output ?? {},
    ...(s.kind === "llm" ? { prompt_tokens: 900, completion_tokens: 60 } : {}),
  }))).join("\n"),

  // A graph root, an agent node holding the model call, and one tools node per tool call.
  otlp: traces => {
    const text = (key, stringValue) => ({ key, value: { stringValue } });
    const nanos = ms => String(BigInt(ms) * 1_000_000n);
    const spans = traces.flatMap(({ traceId, tags, spans: [root, ...rest] }) => {
      const span = (s, spanId, parentSpanId, name, attributes) => ({
        traceId, spanId, parentSpanId, name, kind: 1, status: { code: 1 },
        startTimeUnixNano: nanos(s.start), endTimeUnixNano: nanos(s.end), attributes,
      });
      return [
        span(root, root.id, undefined, "LangGraph", [
          text("gen_ai.operation.name", "invoke_agent"), text("input.value", JSON.stringify(root.input)),
          { key: "tag.tags", value: { arrayValue: { values: tags.map(stringValue => ({ stringValue })) } } },
        ]),
        ...rest.flatMap(s => {
          const node = hex(s.id + "-node", 16);
          return s.kind === "llm" ? [
            span(s, node, root.id, "agent", [text("langgraph.node", "agent")]),
            span(s, s.id, node, "chat synthetic-model", [
              text("gen_ai.operation.name", "chat"), text("gen_ai.request.model", "synthetic-model"),
              { key: "gen_ai.usage.input_tokens", value: { intValue: "900" } },
              { key: "gen_ai.usage.output_tokens", value: { intValue: "60" } },
            ]),
          ] : [
            span(s, node, root.id, "tools", [text("langgraph.node", "tools")]),
            span(s, s.id, node, `execute_tool ${s.name}`, [
              text("gen_ai.operation.name", "execute_tool"), text("gen_ai.tool.name", s.name),
              text("gen_ai.tool.call.arguments", JSON.stringify(s.input)),
              text("gen_ai.tool.call.result", JSON.stringify(s.output)),
            ]),
          ];
        }),
      ];
    });
    return JSON.stringify({ resourceSpans: [{
      resource: { attributes: [text("service.name", "synthetic-agent")] },
      scopeSpans: [{ scope: { name: "synthetic.langgraph" }, spans }],
    }] });
  },
};

/** Write one archetype's exports. The files are never edited after this. */
export function writeExports(archetype, dir) {
  const traces = archetype.runs.map((run, i) => ({ held: run.holdout ?? i === 3, trace: spansOf(archetype, run, i) }));
  const ext = archetype.format === "langsmith" ? "jsonl" : "json";
  return Object.fromEntries([["file", false], ["holdout", true]].map(([name, held]) => {
    const target = join(dir, `${archetype.id}-${name}.${ext}`);
    writeFileSync(target, EXPORTERS[archetype.format](traces.filter(t => t.held === held).map(t => t.trace)) + "\n");
    return [name, target];
  }));
}

function habaki(args) {
  const started = performance.now();
  const result = spawnSync(process.execPath, [CLI, "protect", "--check-lookup", ...args], { encoding: "utf8", env: { PATH: process.env.PATH } });
  if (result.error) throw result.error;
  return { exit: result.status, ms: Math.round(performance.now() - started), stdout: result.stdout, stderr: result.stderr };
}

/** Run the built CLI's preview and real approval on the same untouched files. */
function attempt(archetype, files, dir, flags) {
  const inputs = ["--file", files.file, "--holdout", files.holdout, ...flags];
  const preview = habaki(["--diagnose", ...inputs, "--format", "json"]);
  if (!preview.stdout.trim()) throw new Error(`Archetype ${archetype.id} produced no diagnosis. ${preview.stderr.trim()}`);
  const diagnosis = JSON.parse(preview.stdout);
  const out = join(dir, `${archetype.id}-review-${flags.length ? "flags" : "plain"}`);
  const approval = habaki([...inputs, "--out", out, "--approve"]);
  const saved = existsSync(join(out, "contract.json"));
  return {
    flags, verdict: diagnosis.verdict, reason: diagnosis.reason, suggestedFlags: diagnosis.next.flags,
    checks: Object.fromEntries(diagnosis.checks.map(c => [c.id, c.status])),
    diagnoseExit: preview.exit, diagnoseMs: preview.ms, approveExit: approval.exit, approved: saved,
    approveError: approval.stderr.trim() || null,
    agrees: (diagnosis.verdict === "eligible") === (approval.exit === 0 && saved) && (preview.exit === 0) === saved,
  };
}

export function runHarness() {
  if (!existsSync(CLI)) throw new Error("Run npm run build first. The harness tests the built CLI.");
  const dir = mkdtempSync(join(tmpdir(), "habaki-fit-"));
  try {
    const measure = archetype => {
      const { id, name, format, flags } = archetype;
      const files = writeExports(archetype, dir);
      return {
        id, name, format,
        unedited: attempt(archetype, files, dir, []),
        ...(flags ? { withFlags: attempt(archetype, files, dir, flags) } : {}),
      };
    };
    const archetypes = ARCHETYPES.map(measure);
    const variants = VARIANTS.map(measure);
    const results = [...archetypes, ...variants].flatMap(a => [a.unedited, a.withFlags].filter(Boolean));
    return {
      label: LABEL, synthetic: true, archetypes, variants,
      summary: {
        total: archetypes.length,
        approvedWithoutFlags: archetypes.filter(a => a.unedited.approved).length,
        approvedWithFlags: archetypes.filter(a => !a.unedited.approved && a.withFlags?.approved).length,
        unsupported: archetypes.filter(a => a.unedited.verdict === "unsupported").length,
        previewAgreesWithApproval: results.every(r => r.agrees),
        medianDiagnoseMs: results.map(r => r.diagnoseMs).sort((a, b) => a - b)[Math.floor(results.length / 2)],
        maxDiagnoseMs: Math.max(...results.map(r => r.diagnoseMs)),
      },
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function printTable({ archetypes, variants, summary }) {
  console.log(LABEL + "\n");
  const rows = [...archetypes, ...variants].flatMap(a => [a.unedited, a.withFlags].filter(Boolean).map((r, i) => [
    i ? "" : String(a.id), i ? `  with ${r.flags.join(" ")}` : a.name, r.verdict, r.reason ?? "-",
    r.approved ? "saved" : "rejected", `${r.diagnoseMs} ms`,
  ]));
  const table = [["#", "Workflow", "--diagnose", "Reason", "--approve", "Time"], ...rows];
  const widths = table[0].map((_, i) => Math.max(...table.map(row => row[i].length)));
  const lines = table.map(row => row.map((cell, i) => cell.padEnd(widths[i])).join("  ").trimEnd());
  console.log(lines.slice(0, -variants.length).join("\n"));
  console.log("\nVariants (not counted below)\n" + lines.slice(-variants.length).join("\n"));
  console.log([
    "",
    `${summary.approvedWithoutFlags}/${summary.total} approved with no flags. ${summary.approvedWithFlags} more with flags. ${summary.unsupported} unsupported.`,
    `Preview and approval ${summary.previewAgreesWithApproval ? "agreed on every run" : "DISAGREED"}. Times include Node.js startup (median ${summary.medianDiagnoseMs} ms).`,
  ].join("\n"));
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    const unknown = process.argv.slice(2).filter(arg => arg !== "--json");
    if (unknown.length) throw new Error("Usage: node examples/evaluation/fit-harness.mjs [--json]");
    const report = runHarness();
    if (process.argv.includes("--json")) console.log(JSON.stringify(report, null, 2));
    else printTable(report);
    if (!report.summary.previewAgreesWithApproval) process.exitCode = 1;
  } catch (error) {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  }
}
