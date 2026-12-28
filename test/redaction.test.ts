import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { analyzeTraces } from "../src/analyze/pipeline.js";
import { isGenericFieldName, KeyShape } from "../src/analyze/key-shape.js";
import { detectSecretOrPiiKinds, ScanPrivacySession } from "../src/analyze/redact.js";
import { checkTracesAgainstContract } from "../src/analyze/check.js";
import { emptyConfig, type HabakiConfig } from "../src/config.js";
import { runCli } from "../src/cli.js";
import { buildContractFileFromReport, readContractFile } from "../src/emit/contract.js";
import { renderHtmlReport } from "../src/emit/html.js";
import { compileClusterBlueprintBundle } from "../src/emit/compile.js";
import { parseTraceText } from "../src/ingest/file.js";

// Every name, key and number in this file is invented. Tokens are assembled from parts so that
// secret scanners don't flag the source.
const filler = "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5bC7dE9fG1hJ3kL5mN7pQ9rS1tU3v";
const hex = "0a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9";
const upper = "Q7W3E5R2T4Y6U7I2";

type Tool = { name: string; input: unknown; output: unknown; level?: string };

function exportText(runs: Tool[][], input: (run: number) => unknown = run => ({ request: run })): string {
  const at = (ms: number) => new Date(Date.UTC(2026, 0, 5) + ms).toISOString();
  return JSON.stringify({
    data: runs.map((tools, run) => ({
      id: `run-${run}`,
      tags: [`case:t${run + 1}`],
      input: input(run),
      observations: [
        { id: `run-${run}-root`, traceId: `run-${run}`, type: "SPAN", name: "root", isRootObservation: true,
          startTime: at(run * 60_000), endTime: at(run * 60_000 + 50_000), input: input(run) },
        ...tools.map((tool, i) => ({
          id: `run-${run}-${i}`, traceId: `run-${run}`, parentObservationId: `run-${run}-root`, type: "TOOL",
          startTime: at(run * 60_000 + i * 1000), endTime: at(run * 60_000 + i * 1000 + 500), ...tool,
        })),
      ],
    })),
  });
}

function scan(runs: Tool[][], opts: { config?: HabakiConfig; input?: (run: number) => unknown } = {}) {
  const config = opts.config ?? emptyConfig();
  const { traces } = parseTraceText(exportText(runs, opts.input), config);
  return analyzeTraces(traces, { source: "file", config });
}

const people = ["jane_doe", "omar_haddad", "acme_corp", "li_wei", "ana_souza"];
const argPaths = (report: ReturnType<typeof scan>, tool: string) =>
  report.clusters.flatMap(c => c.slots).filter(s => s.canonicalToolKey === tool)
    .flatMap(s => s.bindings.map(b => b.argPath)).sort();

describe("object keys that are recorded data", () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(path.join(os.tmpdir(), "habaki-redaction-")); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const mailMerge = (key: (run: number) => string): Tool[][] => people.map((_, run) => [
    { name: "find_customer", input: { q: run }, output: { customer: { id: `U-${run}77` } } },
    { name: "send_email", input: { customer_id: `U-${run}77`, merge_fields: { [key(run)]: `v${run}` } }, output: { ok: true } },
  ]);

  it("keeps per-run keys out of every file that protect saves", async () => {
    const file = path.join(dir, "traces.json");
    await writeFile(file, exportText(mailMerge(run => people[run]!)));
    const html = path.join(dir, "review.html");
    expect(await runCli(["protect", "--check-lookup", "--file", file, "--require-outcome", "send_email", "--required-arg", "customer_id",
      "--success-path", "$.ok", "--out", path.join(dir, "review"), "--html", html, "--approve"])).toBe(0);
    const saved = await Promise.all(
      ["review/baseline.json", "review/contract.json", "review/ci.sh", "review.html"].map(f => readFile(path.join(dir, f), "utf8")),
    );
    for (const text of saved) for (const person of people) expect(text.toLowerCase()).not.toContain(person);
    expect(saved[0]).toContain("merge_fields[*]");
  });

  it("keeps them out of the JSON report, HTML, contract and generated code", () => {
    // The name is an argument key, an output key on the path to a used value, and an input key.
    const report = scan(people.map((person, run) => [
      { name: "list_accounts", input: { q: "all" }, output: { accounts: { [person]: { id: `A-${run}00` } } } },
      { name: "notify", input: { account_id: `A-${run}00`, [person]: true }, output: { ok: true } },
    ]), { input: run => ({ [people[run]!]: { note: `n-${run}00` } }) });
    const cluster = report.clusters[0]!;
    const text = JSON.stringify([
      report, renderHtmlReport(report), compileClusterBlueprintBundle(cluster, report),
      buildContractFileFromReport(report),
    ]).toLowerCase();
    for (const person of people) expect(text).not.toContain(person);
    expect(argPaths(report, "notify")).toEqual(["[*]", "account_id"]);
  });

  it("hides a key that some runs lack, and one that only a single run can vouch for", () => {
    const most = scan(mailMerge(run => run === 0 ? "someone_else" : "jane_doe"));
    expect(argPaths(most, "send_email")).toEqual(["customer_id", "merge_fields[*]"]);
    const once = scan([0, 1, 2].map(run => [
      { name: "send_email", input: { to: `c-${run}`, ...(run === 1 ? { merge_fields: { jane_doe: 1 } } : {}) }, output: { ok: true } },
    ]));
    expect(argPaths(once, "send_email")).toEqual(["[*][*]", "to"]);
  });

  it("hides keys that look like secrets even when every run has them", () => {
    for (const key of ["sk_" + "live_" + filler.slice(0, 20), "ghp_" + filler.slice(0, 24)]) {
      expect(JSON.stringify(scan(mailMerge(() => key)))).not.toContain(key);
    }
  });

  it("hides per-run keys in loop arguments, source arrays and cursors", () => {
    const report = scan(people.map(person => [
      { name: "search", input: { q: "x" }, output: { [person]: { ids: ["a1", "a2"] } } },
      { name: "get", input: { [person]: "a1" }, output: { v: 1 } },
      { name: "get", input: { [person]: "a2" }, output: { v: 2 } },
      { name: "list", input: {}, output: { [person]: "cur-1" } },
      { name: "list", input: { [person]: "cur-1" }, output: { done: true } },
    ]));
    expect(report.clusters[0]!.workflow.map(n => n.kind)).toEqual(expect.arrayContaining(["ForEach", "WhilePaginate"]));
    for (const person of people) expect(JSON.stringify(report)).not.toContain(person);
  });

  it("still names real fields: always present, everyday words, or declared", () => {
    const runs = (extra: string): Tool[][] => [0, 1, 2].map(run => [
      { name: "crm.update", input: { zorblax: run, ...(run ? { [extra]: run * 5 } : {}) }, output: { ok: true } },
    ]);
    expect(argPaths(scan(runs("dueDate")), "crm.update")).toEqual(["dueDate", "zorblax"]);
    expect(argPaths(scan(runs("frobnicate")), "crm.update")).toEqual(["[*]", "zorblax"]);

    const config = emptyConfig();
    config.safeLiterals = ["frobnicate"];
    expect(argPaths(scan(runs("frobnicate"), { config }), "crm.update")).toEqual(["frobnicate", "zorblax"]);

    // A trusted argument must stay visible, or its trust rule could never match.
    const trusted = emptyConfig();
    trusted.tools["crm.update"] = { sideEffect: "mutating", verified: true, trustedBindingArgs: ["frobnicate"] };
    expect(argPaths(scan(runs("frobnicate"), { config: trusted }), "crm.update")).toEqual(["frobnicate", "zorblax"]);

    const { traces } = parseTraceText(exportText(runs("frobnicate")), emptyConfig());
    const withCatalog = analyzeTraces(traces, {
      source: "file", config: emptyConfig(),
      catalog: { tools: [{ name: "crm.update", inputSchema: { properties: { frobnicate: {} } } }] },
    });
    expect(argPaths(withCatalog, "crm.update")).toEqual(["frobnicate", "zorblax"]);
  });

  it("keeps the cursor name when some runs have a single page", () => {
    const page = (cursor: string | undefined, next: string | null): Tool =>
      ({ name: "list_rows", input: cursor ? { continuation: cursor } : {}, output: { rows: [], continuation: next } });
    const report = scan([
      [page(undefined, "p-2"), page("p-2", null)], [page(undefined, "p-3"), page("p-3", null)], [page(undefined, null)],
    ]);
    const node = report.clusters[0]!.slots[0]!.node;
    expect(node).toMatchObject({ kind: "WhilePaginate", cursorArg: "continuation", nextCursorPath: "$.continuation" });
  });

  it("keeps the lookup rule when the lookup returns records under hidden keys", async () => {
    const lookup = (id: (run: number) => string): Tool[][] => people.map((person, run) => [
      { name: "get_account", input: { q: run }, output: { accounts: { [person]: { id: `A-${run}00` } } } },
      { name: "notify", input: { account_id: id(run) }, output: { ok: true } },
    ]);
    const good = path.join(dir, "good.json");
    const bad = path.join(dir, "bad.json");
    await writeFile(good, exportText(lookup(run => `A-${run}00`)));
    await writeFile(bad, exportText(lookup(run => `A-${(run + 1) % 5}00`)));
    const out = path.join(dir, "review");
    expect(await runCli(["protect", "--check-lookup", "--file", good, "--approve", "--out", out])).toBe(0);
    const contract = await readFile(path.join(out, "contract.json"), "utf8");
    expect(contract).toContain("$.accounts[*].id");
    for (const person of people) expect(contract).not.toContain(person);
    const check = (file: string) => runCli(["check", "--contract", path.join(out, "contract.json"), "--file", file, "--offline", "--no-config"]);
    expect(await check(good)).toBe(0);
    expect(await check(bad)).toBe(1);
  });

  it("doesn't lose a rule because one known-good run got an error body", () => {
    const report = scan(Array.from({ length: 10 }, (_, run) => [
      { name: "get_shipment", input: { id: run }, output: run === 3 ? { error: "not found" } : { shipment: { waybill: `W-${run}00` } } },
      { name: "notify", input: { waybill: `W-${run}00` }, output: { ok: true } },
    ]));
    expect(buildContractFileFromReport(report).contracts[0]!.hardInvariants.writePreconditions).toEqual([{
      writeTool: "notify", requiredReadTool: "get_shipment", correlatedArgPath: "waybill", correlatedSourcePath: "$[*].waybill",
    }]);
  });

  it("doesn't tie arguments to hidden keys by short values that match by chance", () => {
    const report = scan(people.map((person, run) => [
      { name: "count", input: { q: "x" }, output: { [person]: run, [`${person}_b`]: 7 } },
      { name: "resize", input: { size: run }, output: { ok: true } },
    ]), { input: () => "go" });
    expect(report.clusters[0]!.slots[1]!.bindings[0]).toMatchObject({ argPath: "size", kind: "residual_llm" });
  });

  it("asks for a value whose only source is a hidden input key, instead of sending every value", () => {
    const report = scan(people.map((_, run) => [
      { name: "post", input: { body: `note-${run}00` }, output: { ok: true } },
    ]), { input: run => ({ [people[run]!]: `note-${run}00` }) });
    expect(report.clusters[0]!.slots[0]!.bindings[0]).toMatchObject({ argPath: "body", kind: "residual_llm" });
    expect(compileClusterBlueprintBundle(report.clusters[0]!, report).manifest.hasMicroDecideHops).toBe(true);
  });

  it("prints a one-word status in check results, but never one that looks like a secret", async () => {
    const runs = (status: string): Tool[][] => people.map((_, run) => [
      { name: "find_customer", input: { q: run }, output: { id: `U-${run}77` } },
      { name: "send_email", input: { customer_id: `U-${run}77` }, output: { status } },
    ]);
    const good = path.join(dir, "good.json");
    await writeFile(good, exportText(runs("sent")));
    const out = path.join(dir, "review");
    expect(await runCli(["protect", "--check-lookup", "--file", good, "--required-arg", "customer_id", "--success-path", "$.status",
      "--success-equals", "sent", "--approve", "--out", out])).toBe(0);
    const comment = async (status: string): Promise<string> => {
      const file = path.join(dir, "bad.json");
      await writeFile(file, exportText(runs(status)));
      const { traces } = parseTraceText(await readFile(file, "utf8"), emptyConfig());
      const contract = await readContractFile(path.join(out, "contract.json"));
      const cases: unknown[] = [];
      checkTracesAgainstContract(traces, contract, { config: emptyConfig(), onCaseDetail: detail => cases.push(detail) });
      return JSON.stringify(cases);
    };
    expect(await comment("queued")).toContain("queued");
    const token = "ghp_" + filler.slice(0, 26);
    expect(await comment(token)).not.toContain(token);
  });

  it("recognises fields inside per-run keys without naming the keys", () => {
    const shape = new KeyShape();
    people.forEach((person, run) => shape.observe(`r${run}`, { users: { [person]: { zorblax: 1 } } }));
    expect(shape.classify(["users", "jane_doe", "zorblax"])).toEqual([true, false, true]);
    expect(new ScanPrivacySession().sanitizeObservedPath(["users", "jane_doe", "zorblax"], shape)).toBe("$.users[*].zorblax");
  });

  it("does not treat names as everyday field words", () => {
    for (const name of [...people, "mark", "will", "grace", "bill", "max", "min", "Target", "stripe", "customer_jane", "__proto__"]) {
      expect(isGenericFieldName(name), name).toBe(false);
    }
    for (const field of ["limit", "customer_id", "dueDate", "max_results", "includeArchived", "page_token"]) {
      expect(isGenericFieldName(field), field).toBe(true);
    }
  });
});

describe("secret and personal data detection", () => {
  const formats: Array<[string, string, string]> = [
    ["AWS access key", "api_key_token", "AKIA" + upper],
    ["AWS temporary key", "api_key_token", "ASIA" + upper],
    ["AWS secret key", "api_key_token", "aws_secret_access_key = " + filler.slice(0, 40)],
    ["OpenAI style key", "api_key_token", "sk-" + "proj-" + filler.slice(0, 32)],
    ["Stripe live secret", "api_key_token", "sk_" + "live_" + filler.slice(0, 24)],
    ["Stripe restricted", "api_key_token", "rk_" + "live_" + filler.slice(0, 24)],
    ["Stripe test secret", "api_key_token", "sk_" + "test_" + filler.slice(0, 24)],
    ["Stripe publishable", "api_key_token", "pk_" + "live_" + filler.slice(0, 24)],
    ["Stripe webhook secret", "api_key_token", "whsec_" + filler.slice(0, 32)],
    ["GitHub classic", "api_key_token", "ghp_" + filler.slice(0, 36)],
    ["GitHub fine-grained", "api_key_token", "github_pat_" + filler.slice(0, 22) + "_" + filler.slice(0, 59)],
    ["GitLab", "api_key_token", "glpat-" + filler.slice(0, 20)],
    ["npm", "api_key_token", "npm_" + filler.slice(0, 36)],
    ["PyPI", "api_key_token", "pypi-" + "AgEIcHlwaS5vcmc" + filler.slice(0, 40)],
    ["Hugging Face", "api_key_token", "hf_" + filler.slice(0, 34)],
    ["SendGrid", "api_key_token", "SG." + filler.slice(0, 22) + "." + filler.slice(0, 43)],
    ["Slack bot", "api_key_token", "xoxb-" + "123456789012-" + filler.slice(0, 24)],
    ["Slack app", "api_key_token", "xapp-" + "1-A0123456789-" + filler.slice(0, 24)],
    ["Slack webhook", "api_key_token", "https://hooks.slack" + ".com/services/T00000000/B00000000/" + filler.slice(0, 24)],
    ["Discord webhook", "api_key_token", "https://discord" + ".com/api/webhooks/123456789012345678/" + filler.slice(0, 40)],
    ["Google API key", "api_key_token", "AIza" + filler.slice(0, 35)],
    ["Google OAuth token", "api_key_token", "ya29." + filler.slice(0, 40)],
    ["Google client secret", "api_key_token", "GOCSPX-" + filler.slice(0, 28)],
    ["Twilio", "api_key_token", "SK" + hex.slice(0, 32)],
    ["DigitalOcean", "api_key_token", "dop_v1_" + hex],
    ["Shopify", "api_key_token", "shpat_" + hex.slice(0, 32)],
    ["Anthropic", "api_key_token", "sk-" + "ant-api03-" + filler.slice(0, 40)],
    ["Groq", "api_key_token", "gsk_" + filler.slice(0, 52)],
    ["xAI", "api_key_token", "xai-" + filler.slice(0, 60)],
    ["Perplexity", "api_key_token", "pplx-" + filler.slice(0, 48)],
    ["Replicate", "api_key_token", "r8_" + filler.slice(0, 37)],
    ["Tavily", "api_key_token", "tvly-" + "dev-" + filler.slice(0, 32)],
    ["Pinecone", "api_key_token", "pcsk_" + filler.slice(0, 50)],
    ["LangSmith", "api_key_token", "lsv2_" + "pt_" + hex.slice(0, 32) + "_" + hex.slice(0, 10)],
    ["Atlassian", "api_key_token", "ATATT3" + "xFfGF0" + filler.slice(0, 60)],
    ["Notion", "api_key_token", "ntn_" + filler.slice(0, 46)],
    ["Linear", "api_key_token", "lin_" + "api_" + filler.slice(0, 40)],
    ["Figma", "api_key_token", "figd_" + filler.slice(0, 40)],
    ["Databricks", "api_key_token", "dapi" + hex.slice(0, 32)],
    ["Docker Hub", "api_key_token", "dckr_" + "pat_" + filler.slice(0, 27)],
    ["HashiCorp Vault", "api_key_token", "hvs." + filler.slice(0, 40)],
    ["Grafana", "api_key_token", "glsa_" + filler.slice(0, 32) + "_" + hex.slice(0, 8)],
    ["Sentry", "api_key_token", "sntrys_" + filler.slice(0, 50)],
    ["Supabase", "api_key_token", "sbp_" + hex.slice(0, 40)],
    ["New Relic", "api_key_token", "NRAK-" + (upper + upper).slice(0, 27)],
    ["Postman", "api_key_token", "PMAK-" + hex.slice(0, 24) + "-" + hex.slice(0, 34)],
    ["key without a prefix, by label", "api_key_token", "X-API-Key: " + filler.slice(0, 32)],
    ["client secret in JSON text", "api_key_token", `{"client_secret": "${filler.slice(0, 32)}"}`],
    ["Azure storage account key", "api_key_token", "AccountName=x;AccountKey=" + filler + "=="],
    ["upper-case bearer", "bearer_or_jwt", "AUTHORIZATION: BEARER " + filler.slice(0, 32)],
    ["bearer token", "bearer_or_jwt", "Authorization: Bearer " + filler.slice(0, 32)],
    ["lower-case bearer", "bearer_or_jwt", "authorization: bearer " + filler.slice(0, 32)],
    ["JWT", "bearer_or_jwt", `eyJ${filler.slice(0, 20)}.eyJ${filler.slice(0, 20)}.${filler.slice(0, 30)}`],
    ["basic auth", "basic_auth", "Authorization: Basic " + Buffer.from("ana:not-a-real-pass").toString("base64")],
    ["password assignment", "password", "DB_PASSWORD=" + "hunter2hunter2"],
    ["password in JSON text", "password", '{"password": "hunter2hunter2"}'],
    ["password in a URL", "password", "postgres://app:" + "hunter2x@db.internal/app"],
    ["private key", "private_key", "-----BEGIN " + "OPENSSH PRIVATE KEY-----"],
    ["PGP private key", "private_key", "-----BEGIN PGP " + "PRIVATE KEY BLOCK-----"],
    ["email", "email", "write to ana.souza@example.com today"],
    ["email with accents", "email", "write to josé@example.com today"],
    ["email on an international domain", "email", "ana@exämple.de"],
    ["email with full-width letters", "email", "ana.souza＠example．com"],
    ["email with a hidden character", "email", "ana\u200b@example.com"],
    ["email in a URL", "email", "https://x.example/?to=ana.souza%40example.com"],
    ["email with a JSON escape", "email", String.raw`ana.souza\u0040example.com`],
    ["token after a URL escape", "api_key_token", "?q=token%3D" + "ghp_" + filler.slice(0, 36)],
    ["token after a JSON escape", "api_key_token", String.raw`token\u003d` + "ghp_" + filler.slice(0, 36)],
    ["card in a URL", "credit_card", "?pan=4111%201111%201111%201111"],
    ["card with no-break spaces", "credit_card", "4111\u00a01111\u00a01111\u00a01111"],
    ["card with en dashes", "credit_card", "4111–1111–1111–1111"],
    ["card with double spaces", "credit_card", "4111  1111  1111  1111"],
    ["US social security number", "ssn", "ssn 078-05-1120"],
    ["Visa", "credit_card", "4111 1111 1111 1111"],
    ["Mastercard", "credit_card", "5555-5555-5555-4444"],
    ["Amex", "credit_card", "3782 822463 10005"],
    ["IBAN", "iban", "GB82 WEST 1234 5698 7654 32"],
    ["IBAN without spaces", "iban", "pay DE89370400440532013000 now"],
  ];

  it.each(formats)("finds %s", (_name, kind, text) => {
    expect(detectSecretOrPiiKinds(text)).toContain(kind);
    expect(detectSecretOrPiiKinds({ nested: [{ log: `first line\n${text}\nlast line` }] })).toContain(kind);
    // The same text after one more round of JSON encoding, which is how most tool output arrives.
    expect(detectSecretOrPiiKinds(JSON.stringify({ log: `first line\n${text}` }))).toContain(kind);
  });

  it("tests every card candidate, not only the first long number", () => {
    expect(detectSecretOrPiiKinds("ref 1234567890123456 card 4111111111111111")).toEqual(["credit_card"]);
    expect(detectSecretOrPiiKinds("1234567890123456 4111111111111111")).toEqual(["credit_card"]);
    expect(detectSecretOrPiiKinds({ amount: 10, pan: 4111111111111111 })).toEqual(["credit_card"]);
  });

  it("looks at object keys and values stored under a password key", () => {
    expect(detectSecretOrPiiKinds({ "ana@example.com": 1 })).toEqual(["email"]);
    expect(detectSecretOrPiiKinds({ db_password: "hunter2hunter2" })).toEqual(["password"]);
    expect(detectSecretOrPiiKinds({ apiKey: filler.slice(0, 32) })).toEqual(["api_key_token"]);
    expect(detectSecretOrPiiKinds({ SecretAccessKey: filler.slice(0, 40) })).toEqual(["api_key_token"]);
  });

  it.each([
    ["a millisecond timestamp", { at: 1767571200006, text: "1767571200006" }],
    ["a decimal", "score 0.4111111111111111"],
    ["a number that fails the card checksum", "4111111111111112"],
    ["a UUID", "4111a111-1111-4111-8111-411111111111"],
    ["type declarations", "password: string; pwd: z.string().min(8); password = config.db1Password"],
    ["password templates", "password=${DB_PASSWORD_1} url postgres://user:password@localhost/db"],
    ["a password reset link", "password: https://app.example.com/reset?id=12"],
    ["a working folder", "PWD=/home/runner/work/repo1/repo1 OLDPWD=~/src/app2x"],
    ["a git remote", "origin git@github.com:acme/app2.git (fetch)"],
    ["a class name that starts with sk-", "sk-toggleable__content-arrow"],
    ["code that reads a key", "apiKey: process.env.EXAMPLE_API_KEY_1, client_secret=${CLIENT_SECRET_VALUE_1}"],
    ["a page token", { next_page_token: "CAUQAA" + filler.slice(0, 20) }],
    ["prose", "Basic information about bearer responsibilities and basic understanding"],
    ["a package version", "react@18.2.0 and @types/node"],
    ["an IBAN with a wrong check digit", "GB83 WEST 1234 5698 7654 32"],
    ["a phone number, which is not covered", "+44 20 7946 0958"],
    ["empty values", [null, undefined, "", 0, {}, []]],
  ])("does not report %s", (_name, value) => {
    expect(detectSecretOrPiiKinds(value)).toEqual([]);
  });

  it("uses the same formats to hide tool names", () => {
    const token = "github_pat_" + filler.slice(0, 22) + "_" + filler.slice(0, 36);
    expect(new ScanPrivacySession().sanitizeLabel(token, "tool")).toMatch(/^redacted_tool_/);
  });

  it("reports a flow for a secret passed from one tool to the next", () => {
    const secret = "sk_" + "live_" + filler.slice(0, 24);
    const report = scan([0, 1, 2].map(run => [
      { name: "vault_read", input: { q: run }, output: { value: secret } },
      { name: "post_message", input: { text: secret }, output: { ok: true } },
    ]));
    expect(report.empiricalSecurityFindings).toContainEqual(expect.objectContaining({
      kind: "secret_or_pii_flow",
      metadata: { detectorKind: "api_key_token", producerTool: "vault_read", consumerTool: "post_message" },
    }));
    expect(JSON.stringify(report)).not.toContain(secret);
  });

  it("takes time in line with input size on text built to make it backtrack", () => {
    const patterns = ["a.", "-eyJ", "eyJaaaaaaaaaaaa.", "a@", "@", "4", "4111 ", "4 ", "Bearer ", "basic A", "DE89 ",
      "password=", "://:", "secret_access_key", "\\", "-----BEGIN ", "hooks.slack.com/services/",
      "sk-", "api_key=a", "%40", "%4", "\\u0040", "\\\\u004", "é@", "\ufdfa", "4  "];
    for (const pattern of patterns) {
      const text = pattern.repeat(Math.ceil((1 << 20) / pattern.length));
      const start = performance.now();
      detectSecretOrPiiKinds(text);
      // About 0.1 s in practice. The old patterns needed minutes at this size.
      expect(performance.now() - start, JSON.stringify(pattern)).toBeLessThan(2000);
    }
  });
});
