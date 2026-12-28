import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { isLookupName } from "../src/ingest/tool-names.js";
import { assertContract } from "../src/sdk/recorder.js";

/** Every run here is synthetic. Times are nanoseconds from the start of the run. */
interface Call { tool: string; input: unknown; output: unknown; start: number; end: number; error?: string }
interface Run { name: string; tags: string[]; input: unknown; calls: Call[] }

const MS = 1_000_000;
const EPOCH = BigInt(Date.UTC(2026, 0, 5, 9)) * 1_000_000n;
const ORDERS = [["ord_7710", 18], ["ord_3142", 65], ["ord_8806", 27], ["ord_2459", 90], ["ord_5518", 42], ["ord_6021", 71]] as const;

let dir: string;
let output: string[];
const file = (name: string) => path.join(dir, name);
const contract = () => file("review/contract.json");
const text = () => output.join("\n");

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "habaki-messages-"));
  output = [];
  vi.spyOn(console, "log").mockImplementation(line => { output.push(String(line)); });
  vi.spyOn(console, "error").mockImplementation(line => { output.push(String(line)); });
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

/** The shape an OpenTelemetry collector writes, so the nanosecond times go through the real reader. */
function save(name: string, runs: Run[], reverse = false): string {
  const attr = (key: string, value: unknown) => ({ key, value: { stringValue: typeof value === "string" ? value : JSON.stringify(value) } });
  const spans = runs.flatMap((run, i) => {
    const traceId = Buffer.from(`${name}:${run.name}`.padEnd(16, "0").slice(-16)).toString("hex");
    const t0 = EPOCH + BigInt(i) * 60_000_000_000n;
    const id = (n: number) => String(i * 100 + n + 1).padStart(16, "0");
    const end = Math.max(100 * MS, ...run.calls.map(c => c.end)) + MS;
    const tools = run.calls.map((c, j) => ({
      traceId, spanId: id(j + 1), parentSpanId: id(0), name: `execute_tool ${c.tool}`, kind: 1,
      startTimeUnixNano: String(t0 + BigInt(c.start)), endTimeUnixNano: String(t0 + BigInt(c.end)),
      attributes: [
        attr("gen_ai.operation.name", "execute_tool"), attr("gen_ai.tool.name", c.tool),
        ...(c.input === undefined ? [] : [attr("gen_ai.tool.call.arguments", c.input)]),
        ...(c.output === undefined ? [] : [attr("gen_ai.tool.call.result", c.output)]),
      ],
      status: c.error ? { code: 2, message: c.error } : { code: 1 },
    }));
    const root = {
      traceId, spanId: id(0), name: "invoke_agent refunds", kind: 1,
      startTimeUnixNano: String(t0), endTimeUnixNano: String(t0 + BigInt(end)),
      attributes: [
        attr("gen_ai.operation.name", "invoke_agent"), ...(run.input === undefined ? [] : [attr("input.value", run.input)]),
        ...(run.tags.length ? [{ key: "langfuse.trace.tags", value: { arrayValue: { values: run.tags.map(t => ({ stringValue: t })) } } }] : []),
      ],
      status: { code: 1 },
    };
    return [root, ...(reverse ? tools.reverse() : tools)];
  });
  writeFileSync(file(`${name}.json`), JSON.stringify({ resourceSpans: [{ resource: { attributes: [] }, scopeSpans: [{ scope: { name: "test" }, spans }] }] }));
  return file(`${name}.json`);
}

function refund(n: number, edit: (calls: [Call, Call]) => void = () => {}, tags = ["refund"]): Run {
  const [id, total] = ORDERS[n - 1]!;
  const calls: [Call, Call] = [
    { tool: "orders_lookup", input: { ref: `A-100${n}` }, output: { order: { id, total } }, start: 10 * MS, end: 60 * MS },
    { tool: "refunds_create", input: { order_id: id, amount: total }, output: { ok: true }, start: 90 * MS, end: 170 * MS },
  ];
  edit(calls);
  return { name: `r${n}`, tags: [`case:t${n}`, ...tags], input: { message: `Please refund A-100${n}` }, calls };
}

const four = (edit?: (calls: [Call, Call]) => void) => [1, 2, 3, 4].map(n => refund(n, edit));
const ORDER_RULE = ["--require-outcome", "refunds_create", "--required-arg", "order_id"];
const protect = (input: string, ...flags: string[]) =>
  runCli(["protect", "--check-lookup", "--file", input, "--out", file("review"), "--no-config", ...flags]);
const check = (input: string, ...flags: string[]) =>
  runCli(["check", "--contract", contract(), "--file", input, "--offline", "--no-config", ...flags]);
async function learn(...flags: string[]): Promise<void> {
  expect(await protect(save("train", four()), ...ORDER_RULE, ...flags, "--approve"), text()).toBe(0);
  output = [];
}

describe("clock rounding in the OpenTelemetry JavaScript SDK", () => {
  // Taken from a run of @opentelemetry/sdk-trace-node 2.12.0 with mocks that return at once.
  const instant = ([lookup, write]: [Call, Call]) => {
    Object.assign(lookup, { start: 66 * MS, end: 66 * MS + 28_986 });
    Object.assign(write, { start: 66 * MS, end: 66 * MS + 41_250 });
  };

  it("accepts runs whose lookup appears to end under 1 ms after the write starts", async () => {
    expect(await protect(save("instant", four(instant)), ...ORDER_RULE, "--approve"), text()).toBe(0);
    expect(await check(save("next", [refund(5, instant)]))).toBe(0);
  });

  it.each([
    ["an overlap of exactly 1 ms", 66 * MS, 67 * MS, 66 * MS],
    ["an overlap of 40 ms", 26 * MS, 106 * MS, 66 * MS],
    ["a short overlap from a clock that keeps microseconds", 66 * MS + 3_000, 66 * MS + 28_986, 66 * MS + 10_000],
    ["a lookup that starts after the write", 67 * MS, 67 * MS + 28_986, 66 * MS],
  ])("still fails %s", async (_, start, end, dispatch) => {
    await learn();
    const run = refund(5, ([lookup, write]) => {
      Object.assign(lookup, { start, end });
      Object.assign(write, { start: dispatch, end: dispatch + MS });
    });
    expect(await check(save("late", [run]))).toBe(1);
    expect(text()).toContain("✗ FAIL");
  });

  it("still fails a missing lookup, and names a wrong ID as a wrong ID", async () => {
    await learn();
    const missing = refund(5, instant);
    missing.calls.shift();
    expect(await check(save("missing", [missing]))).toBe(1);
    expect(text()).toContain("orders_lookup did not complete before refunds_create started.");
    output = [];
    const wrong = refund(5, calls => { instant(calls); calls[1].input = { order_id: "ord_9034", amount: 42 }; });
    expect(await check(save("wrong", [wrong]))).toBe(1);
    expect(text()).toMatch(/refunds_create\s+received\s+ID B/);
  });

  it("can't tell the order of two calls that start together and are exported write first", async () => {
    await learn();
    expect(await check(save("reversed", [refund(5, instant)], true))).toBe(1);
    expect(text()).toContain("CAN'T TELL");
  });
});

describe("a mismatch names the field that is wrong", () => {
  const wrongOrder = refund(5, calls => { calls[1].input = { order_id: "ord_7710", amount: 42 }; });
  const wrongAmount = refund(5, calls => { calls[1].input = { order_id: "ord_5518", amount: 420 }; });
  const bothWrong = refund(5, calls => { calls[1].input = { order_id: "ord_9034", amount: 420 }; });

  it.each(["order_id", "amount"])("whichever argument was reviewed (%s)", async reviewed => {
    expect(await protect(save("train", four()), "--require-outcome", "refunds_create", "--required-arg", reviewed, "--approve"), text()).toBe(0);
    for (const [run, right, other] of [[wrongOrder, "order_id", "amount"], [wrongAmount, "amount", "order_id"]] as const) {
      output = [];
      expect(await check(save("one", [run]))).toBe(1);
      expect(text()).toContain(`refunds_create got the wrong "${right}"`);
      expect(text()).toContain(`refunds_create.${right}`);
      expect(text()).not.toContain(other);
      for (const format of ["markdown", "prompt", "pr-comment", "json", "github"]) {
        output = [];
        expect(await check(file("one.json"), "--format", format)).toBe(1);
        if (format === "json") expect(JSON.parse(text()).violations[0].metadata.mismatchedArgs).toBe(right);
        else if (format === "github") expect(text()).toContain(`Mismatched: "${right}".`);
        else expect(text()).toContain(`refunds_create got the wrong "${right}"`);
      }
    }
  });

  it("calls an amount a value and not an ID, and names both when both are wrong", async () => {
    await learn();
    expect(await check(save("amount", [wrongAmount]))).toBe(1);
    expect(text()).toMatch(/orders_lookup\s+returned\s+value A/);
    expect(text()).toContain("If a different value can be right, add a good run that has one and learn the rule again.");
    output = [];
    expect(await check(save("both", [bothWrong]))).toBe(1);
    expect(text()).toContain("refunds_create got the wrong \"order_id\"");
    expect(text()).toContain('"amount" did not match either');
  });

  it("keeps the clue about which run a reused ID came from", async () => {
    await learn();
    expect(await check(save("stale", [refund(1), wrongOrder]))).toBe(1);
    expect(text()).toContain("← matches case:t1's lookup");
  });
});

describe("lookup names", () => {
  it.each(["orders_lookup", "getOrder", "look_up_order", "tickets.get", "mcp__crm__get_contact", "list_orders", "refund_lookup", "crm_get_contact"])("reads %s as a lookup", name => {
    expect(isLookupName(name)).toBe(true);
  });
  it.each(["charges_create", "get_or_create_customer", "charge_and_get_receipt", "mark_read", "subscribe_list", "createLookup", "crm_get_and_delete_contact", "refund", ""])("doesn't read %s as a lookup", name => {
    expect(isLookupName(name)).toBe(false);
  });
  it("leaves out the server's name", () => {
    expect(isLookupName("crm_list_contacts")).toBe(false);
    expect(isLookupName("crm_list_contacts", "crm")).toBe(true);
    expect(isLookupName("mcp__get__pay")).toBe(false);
  });
});

describe("protect shows what it saves", () => {
  const partial = (n: number) => refund(n, calls => { calls[1].input = { order_id: ORDERS[n - 1]![0], amount: 5 }; });

  it("reviews the ID without being asked, and lists the amount it also enforces", async () => {
    expect(await protect(save("train", four()))).toBe(0);
    expect(text()).toContain("matched \"order_id\" to earlier orders_lookup $.order.id");
    expect(text()).toMatch(/Also checked\s+refunds_create "amount" must equal orders_lookup \$\.order\.total/);
    expect(text()).toContain("If a correct run can differ, add one to the training cases and learn again.");
  });

  it("lists every saved precondition and output rule, one line each", async () => {
    // A second write and a lookup that feeds another lookup, so every kind of rule is present.
    const runs = [1, 2, 3, 4].map(n => {
      const run = refund(n);
      const [id] = ORDERS[n - 1]!;
      run.calls.unshift({ tool: "customers_find", input: { q: `c${n}` }, output: { customer: { email: `c${n}@example.com`, ref: `A-100${n}` } }, start: MS, end: 5 * MS });
      run.calls.push({ tool: "email_send", input: { about: id, to: `c${n}@example.com` }, output: { sent: "yes" }, start: 180 * MS, end: 190 * MS });
      return run;
    });
    expect(await protect(save("train", runs), ...ORDER_RULE, "--approve"), text()).toBe(0);
    const saved = JSON.parse(readFileSync(contract(), "utf8")).contracts[0].hardInvariants;
    expect(saved.writePreconditions.length).toBeGreaterThan(3);
    for (const p of saved.writePreconditions) {
      if (p.writeTool === "refunds_create" && p.correlatedArgPath === "order_id") continue;
      expect(text()).toContain(p.correlatedArgPath
        ? `${p.writeTool} "${p.correlatedArgPath}" must equal ${p.requiredReadTool} ${p.correlatedSourcePath}`
        : `${p.requiredReadTool} must finish before ${p.writeTool}`);
    }
    for (const rule of saved.consumerOutputPaths) {
      for (const source of rule.requiredSuccessPaths) {
        expect(text()).toMatch(new RegExp(`${rule.canonicalToolKey}[^\\n]* ${source.replace(/[$.]/g, "\\$&")}`));
      }
    }
  });

  it("drops the amount rule once a good training run has a partial refund", async () => {
    expect(await protect(save("train", [partial(1), refund(2), refund(3), refund(4)]), "--approve"), text()).toBe(0);
    expect(text()).not.toContain("Also checked");
    expect(await check(save("partial", [partial(5)]))).toBe(0);
    expect(await check(save("wrong", [refund(5, calls => { calls[1].input = { order_id: "ord_9034", amount: 42 }; })]))).toBe(1);
  });

  it("says how to fix a holdout run that breaks a rule the training runs share", async () => {
    expect(await protect(save("train", [refund(1), refund(2), refund(3), partial(4)]), "--approve")).toBe(1);
    expect(text()).toContain("not the run that it held back to test it on");
    expect(text()).toContain("have habaki learn from it too");
  });

  it("explains the holdout when the export's newest run is the partial refund, and the advice works", async () => {
    const all = save("train", [1, 2, 3, 4].map(n => refund(n)).concat(partial(5)));
    expect(await protect(all, "--approve")).toBe(1);
    expect(text()).toContain("keep it in --file and pass other good runs with --holdout");
    output = [];
    // One differing run in five used to leave the amount rule in place, and training then failed on it.
    const others = save("others", [1, 2].map(n => ({ name: `h${n}`, tags: [`case:t${n + 7}`], input: { message: `another ${n}` }, calls: refund(n).calls.map(c =>
      JSON.parse(JSON.stringify(c).replaceAll(ORDERS[n - 1]![0], `ord_99${n}`).replaceAll("A-100", "B-200"))) })));
    expect(await protect(all, "--holdout", others, "--approve"), text()).toBe(0);
    expect(text()).toContain("refunds_create \"amount\" doesn't match orders_lookup $.order.total in 1 of 5 training runs");
    expect(text()).not.toContain("\"amount\" must equal");
    expect(await check(save("partial", [partial(5)])), text()).toBe(0);
    expect(await check(save("wrong", [refund(5, calls => { calls[1].input = { order_id: "ord_9034", amount: 5 }; })]))).toBe(1);
  });

  it.each([["left out", undefined], ["null", null]])("treats an amount that a good run has %s as optional", async (_, amount) => {
    const without = (n: number) => refund(n, calls => { calls[1].input = { order_id: ORDERS[n - 1]![0], amount }; });
    expect(await protect(save("train", [refund(1), refund(2), without(3), refund(4), refund(5), refund(6)]), "--approve"), text()).toBe(0);
    expect(text()).toContain("\"amount\" doesn't match orders_lookup $.order.total in 1 of 5 training runs");
    expect(await check(save("next", [without(5)])), text()).toBe(0);
  });

  it("still refuses to learn when the reviewed ID is wrong in a training run", async () => {
    const wrong = refund(1, calls => { calls[1].input = { order_id: "ord_9034", amount: 18 }; });
    expect(await protect(save("train", [wrong, ...[2, 3, 4, 5, 6].map(n => refund(n))]), ...ORDER_RULE, "--approve")).toBe(1);
    expect(text()).toContain("the action sends something else than the lookup returned");
  });

  it("names the checks that every contract has", async () => {
    expect(await protect(save("train", four()))).toBe(0);
    expect(text()).toMatch(/Always fails on\s+The same call repeated .*a retry after an error\s+on a tool .* high-severity security finding/);
  });

  it("only says nothing was saved when nothing was", async () => {
    const train = save("train", four());
    expect(await protect(train)).toBe(0);
    expect(text()).toContain("Preview only. Nothing saved.");
    output = [];
    expect(await protect(train, "--approve")).toBe(0);
    expect(text()).toContain("Saved in your --out directory");
    expect(text()).not.toMatch(/nothing saved/i);
    expect(text()).not.toContain("—");
  });
});

describe("an ambiguous rule names its choices", () => {
  const twoIds = four().map((run, i) => {
    const lookup = run.calls[0]!, write = run.calls[1]!;
    lookup.output = { order: { id: ORDERS[i]![0], charge_id: `ch_${i}` } };
    write.input = { order_id: ORDERS[i]![0], charge_id: `ch_${i}` };
    write.output = { ok: true, success: true };
    return run;
  });

  const twoWrites = twoIds.map(run => {
    const [, write] = run.calls, last = run.calls.at(-1)!;
    return { ...run, calls: [...run.calls, { ...write!, tool: "orders_cancel", input: { order_id: write!.input.order_id }, start: last.end + 5 * MS, end: last.end + 10 * MS }] };
  });

  it("prints commands that work when pasted into a shell", async () => {
    const input = save("it's two ids", twoIds);
    const tty = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
    Object.defineProperty(process.stderr, "isTTY", { value: true, configurable: true });
    try {
      // Two IDs are no question, because the rule checks both.
      expect(await protect(input, "--approve")).toBe(1);
      expect(text()).toContain("2. refunds_create, matching \"charge_id\", confirmed by $.success = true");
      expect(await protect(save("two writes", twoWrites), "--success-path=$.ok", "--approve")).toBe(1);
      expect(text()).toContain("2. orders_cancel");
    } finally {
      if (tty) Object.defineProperty(process.stderr, "isTTY", tty);
      else delete (process.stderr as { isTTY?: boolean }).isTTY;
    }
    const commands = text().split("\n").map(l => l.trim()).filter(l => l.startsWith("habaki protect --check-lookup --file"));
    expect(commands).toHaveLength(4);
    for (const [i, command] of commands.entries()) {
      const script = `habaki() { "${process.execPath}" --import tsx src/cli.ts "$@"; }\n${command.replace(file("review"), file(`review${i}`))}`;
      const result = spawnSync("bash", ["-c", script], { encoding: "utf8" });
      expect(result.status, command + result.stderr).toBe(0);
      const { outcome, writePreconditions } = JSON.parse(readFileSync(file(`review${i}/contract.json`), "utf8")).contracts[0].hardInvariants;
      expect(command).toContain(i < 2 ? `--required-arg ${outcome.requiredArgPath} --success-path '${outcome.successPath}'`
        : `'--success-path=$.ok' --approve --require-outcome ${outcome.canonicalToolKey}`);
      expect(writePreconditions.filter((r: any) => r.writeTool === "refunds_create").map((r: any) => r.correlatedArgPath).sort()).toEqual(["charge_id", "order_id"]);
    }
  });

  it("keeps the names out of piped output and says where to see them", async () => {
    expect(await protect(save("two", twoIds), "--approve")).toBe(1);
    expect(text()).toContain("Run this in a terminal, and habaki asks you");
    expect(text()).not.toMatch(/refunds_create|charge_id|order_id/);
  });
});

describe("looking up the same record more than once", () => {
  const again = (times: number, reply: (i: number, first: unknown) => unknown = (_, first) => first) => {
    const run = refund(5);
    const lookup = run.calls[0]!;
    for (let i = 1; i <= times; i++) {
      run.calls.splice(i, 0, { ...lookup, output: reply(i, lookup.output), start: 60 * MS + i * 5 * MS, end: 62 * MS + i * 5 * MS });
    }
    return run;
  };

  it("passes when a correct run looks twice", async () => {
    await learn();
    expect(await check(save("twice", [again(1)])), text()).toBe(0);
  });

  it("fails a repeated create that a rule copies from, even when a mock gives the same reply twice", async () => {
    const charge = (n: number, times = 1): Run => ({
      name: `c${n}`, tags: [`case:t${n}`], input: { message: `Charge customer ${n}` },
      calls: [
        ...Array.from({ length: times }, (_, i) => ({ tool: "charges_create", input: { customer: `cus_${n}` }, output: { charge: { id: `ch_77${n}` } }, start: (10 + 20 * i) * MS, end: (20 + 20 * i) * MS })),
        { tool: "receipts_send", input: { charge_id: `ch_77${n}` }, output: { ok: true }, start: 90 * MS, end: 95 * MS },
      ],
    });
    expect(await protect(save("train", [1, 2, 3, 4].map(n => charge(n))), "--approve"), text()).toBe(0);
    expect(await check(save("once", [charge(5)]))).toBe(0);
    output = [];
    expect(await check(save("twice", [charge(5, 2)]))).toBe(1);
    expect(text()).toContain("Repeated charges_create in a loop");
  });

  it("still fails a loop, a repeated create and a repeated write with --strict", async () => {
    await learn("--strict");
    expect(await check(save("loop", [again(2)]))).toBe(1);
    expect(text()).toContain("Repeated orders_lookup in a loop");
    output = [];
    // A tool that makes a new record each time gives a different reply, so it isn't a lookup.
    expect(await check(save("create", [again(1, (i, first) => ({ ...first as object, created: `new_${i}` }))]))).toBe(1);
    expect(text()).toContain("Repeated orders_lookup in a loop");
    output = [];
    const write = refund(5);
    write.calls.push({ ...write.calls[1]!, start: 180 * MS, end: 190 * MS });
    expect(await check(save("write", [write]))).toBe(1);
    expect(text()).toContain("Called refunds_create 2×");
  });
});

describe("runs exported without tool inputs and outputs", () => {
  // What PydanticAI writes with InstrumentationSettings(include_content=False): tool spans with names and times only.
  const bare = (input?: string) => [1, 2, 3, 4].map(n => {
    const run = refund(n, calls => { for (const c of calls) { c.input = undefined; c.output = undefined; } }, []);
    return { ...run, tags: [], input: input && `${input} ${n}` };
  });

  it.each([["without root inputs", undefined], ["with root inputs", "Please refund order"]])("names the missing content %s", async (_, input) => {
    const file = save("bare", bare(input));
    expect(await runCli(["protect", "--check-lookup", "--diagnose", "--file", file, "--no-config"])).toBe(1);
    expect(text()).toContain("the inputs or replies of tool calls are missing or cut off");
    expect(text()).toContain("Turn on full content capture");
    expect(text()).toContain("(evidence_missing)");
    expect(text()).not.toMatch(/repeat the same case|have the same input/);
  });

  it("still reports runs that really repeat", async () => {
    const same = [1, 1, 1, 1].map((n, i) => ({ ...refund(n, undefined, []), name: `r${i}`, tags: [], input: undefined }));
    expect(await runCli(["protect", "--check-lookup", "--diagnose", "--file", save("same", same), "--no-config"])).toBe(1);
    expect(text()).toContain("(overlapping_cases)");
  });

  it("explains runs with the same input, for one file and for two, and the advice works", async () => {
    // Invented: an agent that always gets the same instruction, and a suite with several runs of a case.
    const inbox = (field: boolean) => [1, 2, 3, 4].map(n => ({ ...refund(n), input: field ? { message: "Empty the inbox", inbox: `test-${n}` } : { message: "Empty the inbox" } }));
    for (const runs of [inbox(false), [refund(1), refund(2), refund(3), { ...refund(1), name: "again", tags: ["refund"] }]]) {
      for (const args of [[save("same", runs)], [save("first", runs.slice(0, 3)), "--holdout", save("held", runs.slice(3))]]) {
        output = [];
        expect(await runCli(["protect", "--check-lookup", "--file", ...args, "--out", file("none"), "--approve"])).toBe(1);
        expect(text()).toContain("Two of the good runs have the same input.");
        expect(text()).toContain("learn the rule from one run of each case");
        expect(text()).toContain("record what was different as another field of the input");
        expect(output.find(line => line.startsWith("Error"))).not.toContain("--holdout");
      }
    }
    output = [];
    expect(await protect(save("differs", inbox(true)), ...ORDER_RULE, "--approve"), text()).toBe(0);
  });
});

describe("a check that covers no runs", () => {
  const learnTagged = async () => {
    expect(await protect(save("train", four()), ...ORDER_RULE, "--selector-tag", "refund", "--approve"), text()).toBe(0);
    output = [];
  };
  const formats = ["text", "markdown", "pr-comment", "prompt", "github", "json"];
  /** Every format, the HTML report and the SDK error, for one candidate file. */
  async function everywhere(input: string): Promise<Record<string, string>> {
    const seen: Record<string, string> = {};
    for (const format of formats) {
      output = [];
      expect(await check(input, "--format", format)).toBe(1);
      seen[format] = text();
    }
    await check(input, "--html", file(`${path.basename(input)}.html`));
    seen["html"] = readFileSync(file(`${path.basename(input)}.html`), "utf8").replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, "").replaceAll("&quot;", '"');
    seen["sdk"] = await assertContract(input, contract()).then(() => "", (error: Error) => error.message);
    return seen;
  }

  it("names the needed tag and the tags it found, and never blames the agent", async () => {
    await learnTagged();
    const wrong = [refund(1, undefined, ["draft"]), refund(2, undefined, ["draft", "eu"]), refund(5, undefined, ["person@example.com"])];
    for (const [format, seen] of Object.entries(await everywhere(save("wrong-tag", wrong)))) {
      const plain = format === "json" ? JSON.parse(seen).warnings[0].message : seen;
      expect(plain, format).toContain('None of the 3 runs in this export is tagged "refund", which this test needs. Tags found: "draft", "eu" and 1 more.');
      expect(plain, format).toContain("Tag the runs that should act, or pass the export that has them.");
      expect(seen, format).not.toMatch(/person@example|[Aa]dvisory|Check failed|Only 0 of 0|does not block|Fix the agent/);
      expect(seen, format).not.toMatch(/case:t\d.{0,40}(FAIL|failed)/);
    }
  });

  it("counts tags that could name a customer, without printing them", async () => {
    await learnTagged();
    const seen = await everywhere(save("ids", [refund(1, undefined, ["draft", "cust-4411223344", "user:jane"])]));
    for (const [format, found] of Object.entries(seen)) {
      expect(format === "json" ? JSON.parse(found).warnings[0].message : found, format).toContain('Tags found: "draft" and 2 more.');
      expect(found, format).not.toMatch(/4411223344|jane/);
    }
  });

  it("says when the export is empty", async () => {
    await learnTagged();
    writeFileSync(file("empty.json"), "[]");
    for (const [format, seen] of Object.entries(await everywhere(file("empty.json")))) {
      const plain = format === "json" ? JSON.parse(seen).warnings[0].message : seen;
      expect(plain, format).toContain('The export has no runs in it. This test needs runs tagged "refund".');
      expect(seen, format).not.toMatch(/[Aa]dvisory|Check failed|Only 0 of 0|Fix the agent/);
    }
  });

  it("uses the same words for one run and for a rule without a tag", async () => {
    await learnTagged();
    expect(await check(save("one", [refund(5, undefined, [])]))).toBe(1);
    expect(text()).toContain('The 1 run in this export isn\'t tagged "refund", which this test needs. No other tags were found.');
    output = [];
    rmSync(file("review"), { recursive: true });
    await learn();
    writeFileSync(file("empty.json"), "[]");
    expect(await check(file("empty.json"))).toBe(1);
    expect(output[0]!.split("\n")[0]).toBe("✗ FAIL  Nothing was checked. The export has no runs in it.");
  });

  it("still reports a forbidden write when no run has the needed tag", async () => {
    expect(await protect(save("train", four()), ...ORDER_RULE, "--selector-tag", "refund", "--forbid-excluded", "--approve"), text()).toBe(0);
    output = [];
    expect(await check(save("forbidden", [refund(5, undefined, ["draft"])]))).toBe(1);
    expect(text()).toContain("Called refunds_create when it should not act");
  });
});

describe("the first line agrees with the exit code", () => {
  const first = () => text().split("\n").find(l => l.trim() && !l.startsWith("<!--"))!;

  it("says FAIL in every format when only the comparison with the baseline fails", async () => {
    await learn();
    const missing = save("missing-case", [refund(1), refund(2), refund(3)]);
    for (const [format, fail] of [["text", "✗ FAIL"], ["markdown", "# Workflow check · Fail"], ["pr-comment", "habaki check · FAIL"], ["github", "habaki check FAILED"]] as const) {
      output = [];
      expect(await check(missing, "--baseline", file("review/baseline.json"), "--format", format)).toBe(1);
      expect(first()).toContain(fail);
      expect(text()).not.toMatch(/\bPASS(ED)?\b|· Pass\b/);
      if (format !== "github") expect(text()).toContain("The rules passed, but the runs are worse than the baseline.");
    }
    expect(await runCli(["check", "--dir", dir, "--file", missing, "--offline", "--no-config"])).toBe(1);
  });

  it("calls a clean comparison clean, and says why cost was left out", async () => {
    await learn();
    const same = save("same", four());
    expect(await check(same, "--baseline", file("review/baseline.json"))).toBe(0);
    expect(first()).toContain("✓ PASS");
    expect(text()).toContain("habaki diff: No regressions. Cost not compared: no token usage in these traces.");
    expect(text()).not.toMatch(/PARTIAL|—/);
    output = [];
    expect(await runCli(["diff", file("review/baseline.json"), file("review/baseline.json")])).toBe(0);
    expect(first()).toBe("habaki diff: No regressions. Cost not compared: no token usage in these traces.");
  });
});

describe("check --before says why it can't compare", () => {
  const noReply = refund(1, calls => { calls[1].output = { note: "queued" }; });
  const cases = [
    ["a run habaki can't judge", [noReply, refund(2)], [refund(1), refund(2)], "habaki can't tell whether 1 run in the earlier export passed"],
    ["different runs", [refund(1), refund(2)], [refund(1), refund(3)], "the two exports don't have the same runs"],
  ] as const;

  it.each(cases)("for %s", async (_, before, after, reason) => {
    await learn();
    const [old, next] = [save("before", [...before]), save("after", [...after])];
    for (const format of ["text", "markdown", "pr-comment"]) {
      output = [];
      expect(await check(next, "--before", old, "--format", format)).toBe(0);
      expect(text()).toContain(reason);
      if (reason.includes("can't tell")) expect(text()).not.toMatch(/inputs, tags|inputs differ/);
    }
    expect(await check(next, "--before", old, "--html", file("before.html"))).toBe(0);
    expect(readFileSync(file("before.html"), "utf8")).toContain(reason.slice(1).replaceAll("'", "&#39;"));
  });

  it("puts the verdict first unless a failure was fixed", async () => {
    await learn();
    const bad = save("bad", [refund(1, calls => { calls[1].input = { order_id: "ord_9034", amount: 18 }; })]);
    const good = save("good", [refund(1)]);
    expect(await check(good, "--before", bad)).toBe(0);
    expect(output[0]).toMatch(/^✓ FIXED/);
    output = [];
    expect(await check(bad, "--before", good)).toBe(1);
    expect(output[0]).toMatch(/^✗ FAIL/);
  });
});

describe("printed text", () => {
  it("has no em dashes in any string the package can print", () => {
    const src = path.join(import.meta.dirname, "../src");
    const found = readdirSync(src, { recursive: true, encoding: "utf8" }).filter(name => name.endsWith(".ts")).flatMap(name =>
      readFileSync(path.join(src, name), "utf8").split("\n")
        // Comments aren't printed, and a character class in a pattern only strips dashes.
        .filter(line => /—|&mdash;|\\u2014/.test(line) && !/^\s*(\/\/|\*|\/\*)/.test(line) && !/\[[^\]]*—[^\]]*\]\+/.test(line))
        .map(line => `${name}: ${line.trim()}`));
    expect(found).toEqual([]);
  });
});
