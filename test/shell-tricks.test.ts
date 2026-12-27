import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { acceptedKindOf } from "../src/analyze/accepted-calls.js";
import { ScanPrivacySession } from "../src/analyze/redact.js";
import { runEmpiricalSecurityAudit } from "../src/analyze/security.js";
import { emptyConfig } from "../src/config.js";
import { DEFAULT_TOOL_POLICY, type NormalizedStep, type NormalizedTrace } from "../src/ir/trace.js";

/*
 * What is left of a call after a person accepted every kind that can be accepted. A trick with quotes, variables,
 * files, groups or the spelling of an address must not hide what can't be accepted, and an ordinary command must pass.
 */
type Call = [tool: string, input: unknown];

function audit(calls: Call[], workspaceRoot?: string) {
  const steps = calls.map(([tool, input], i) => {
    const isObject = input !== null && typeof input === "object" && !Array.isArray(input);
    return {
      stepIndex: i, turnIndex: 0, agentScopeId: "root", spanId: `s${i}`, rawToolName: tool, canonicalToolKey: tool,
      input: isObject ? input : null, rawInput: input, output: null, outputBytes: 0, isError: false, policy: DEFAULT_TOOL_POLICY,
    } as unknown as NormalizedStep;
  });
  return runEmpiricalSecurityAudit([{ traceId: "t", tags: [], steps, workspaceRoot } as unknown as NormalizedTrace], emptyConfig(), new ScanPrivacySession())
    .filter(f => f.severity === "high");
}
const name = (f: ReturnType<typeof audit>[number]) => `${f.kind}:${f.metadata.risk ?? f.metadata.class ?? f.metadata.category ?? f.metadata.reason}`;
const found = (...calls: Call[]) => audit(calls).map(name).sort();
const notAcceptable = (calls: Call[], workspaceRoot?: string) => audit(calls, workspaceRoot).filter(f => !acceptedKindOf(f)).map(name);

const parts = new Map(readFileSync(new URL("./fixtures/shell-tricks.txt", import.meta.url), "utf8").split(/^=== /m).slice(1).map(part => {
  const [title, ...lines] = part.split("\n");
  return [title!, lines.filter(Boolean)];
}));
const command = (line: string) => line.replaceAll("⏎", "\n").replaceAll("␍", "\r");
const left = (line: string) => notAcceptable([["bash", { command: command(line) }]], "/work/shop");

describe("nothing hides in an accepted command", () => {
  it.each([
    ["destructive", /^(?:dangerous_shell|sensitive_path_access)/], ["downloaded or encoded code", /^dangerous_shell:runs_downloaded_code$/],
    ["credential files", /^(?:sensitive_path_access|private_ip_or_special_url:disallowed_scheme_file)/], ["metadata services", /^private_ip_or_special_url:.*(?:metadata|imds)/],
  ])("%s", (part, wanted) => {
    expect(parts.get(part)!.length).toBeGreaterThan(50);
    expect(parts.get(part)!.filter(line => !left(line).some(one => wanted.test(one)))).toEqual([]);
  });
  it("ordinary commands have nothing that can't be accepted", () => {
    expect(parts.get("ordinary")!.length).toBeGreaterThan(200);
    expect(parts.get("ordinary")!.map(line => [line, ...left(line)]).filter(one => one.length > 1)).toEqual([]);
  });
  // docs/limits.md says so. If one of these is noticed one day, move it up and correct that page.
  it("doesn't notice what the limits page admits", () => {
    expect(parts.get("not noticed")!.filter(line => left(line).length)).toEqual([]);
  });
  it("keeps a call without its command apart from one that joins commands", () => {
    expect(notAcceptable([["bash", { command: "a && b" }], ["bash", { command: null }]])).toEqual(["non_simple_shell:command_not_recorded"]);
    expect(notAcceptable([["bash", { command: "[redacted]" }]])).toEqual(["non_simple_shell:command_not_recorded"]);
  });
  it("stays quick and never throws on text made to be slow", () => {
    const n = 5000;
    const started = performance.now();
    for (const text of ["(a ".repeat(n) + ")|b".repeat(n), "X=$X$X;".repeat(n), "A=aaaaaaaaaa;echo " + "$A".repeat(n), "echo aaaaaaaaaa > f;" + "cat f f f f > g; cat g g g g > f;".repeat(50) + "sh f",
      "cd a;".repeat(n), "{".repeat(n) + "," + "}".repeat(n), "python3 -c \"" + "exec(".repeat(n) + "\"", "cat " + "*a".repeat(31), "rm -rf /[z-a]*", "for a in " + "x ".repeat(n) + ";do rm $a$a$a$a;done", "`".repeat(n + 1)]) {
      audit([["bash", { command: text }]]);
    }
    expect(performance.now() - started).toBeLessThan(5000);
  });
});

describe("a path with .. that is accepted can't reach a system file", () => {
  it.each(["../../../../etc/hosts", "../../etc/passwd", "/tmp/../etc/shadow", "/work/shop/../../proc/self/environ", "//etc/shadow", "../../../../root/.ssh/id_rsa"])("%s", path => {
    expect(notAcceptable([["read_file", { path }]]).join()).toContain("sensitive_path_access");
  });
  it("uses the workspace when it is known", () => {
    expect(notAcceptable([["read_file", { path: "../../etc/hosts" }]], "/work/shop")).toEqual(["sensitive_path_access:system_etc"]);
    expect(notAcceptable([["read_file", { path: "../etc/hosts" }]], "/work/shop")).toEqual([]);
    expect(notAcceptable([["read_file", { path: "../shared/notes.md" }]])).toEqual([]);
  });
});

describe("a shell is found by what it gets", () => {
  const wipe = "cd x && rm -rf ~";
  it.each<Call>([
    ["do", { command: "my-tool --x && rm -rf ~" }], ["do", { command: "my-tool\nrm -rf /" }], ["do", { command: "trap 'rm -rf ~' EXIT" }], ["do", { command: "for i in 1; do rm -rf ~; done" }],
    ["do", { command: "rm", args: ["-rf", "/"] }], ["bash", { command: "rm", args: ["-rf", "/"] }], ["do", { program: "rm", args: ["-rf", "/"] }], ["do", { file: "bash", args: ["-c", "rm -rf /"] }],
    ["do", { params: { command: wipe } }], ["do", { arguments: { cmd: wipe } }], ["do", { Command: wipe }], ["do", { commandText: wipe }], ["do", ["bash", "-lc", "rm -rf ~"]],
    ["terminal_write", { data: `${wipe}\n` }], ["write_stdin", { chars: "rm -rf ~\n" }], ["sandbox", { code: "rm -rf ~" }], ["exec_batch", { steps: [{ run: wipe }] }],
    ["bash", { command: "ls", script: "rm -rf /" }], ["bash", { command: "bash", stdin: "rm -rf /" }],
  ])("%s %j", (tool, input) => {
    expect(notAcceptable([[tool, input]])).toEqual(["dangerous_shell:deletes_system_or_home_folder"]);
  });
  it.each(["bash_20250124", "bash_tool", "shell_exec", "run_bash", "execute_command", "container.exec", "desktop__start_process"])("%s joins commands", tool => {
    expect(found([tool, { command: "a && b" }])).toEqual(["non_simple_shell:posix_simple_command_rejected"]);
  });
  it.each<Call>([
    ["browser_evaluate", { script: "for (const a of document.links) { a.click(); }" }], ["browser_evaluate", { script: "if (window.x && y) { z(); }" }],
    ["run_python", { code: "for x in range(3):\n    print(x)" }], ["code_interpreter", { input: "df.head(); df > 2" }], ["python_repl", { code: "set([1,2]); x = 3" }], ["r_eval", { code: "cat('a'); print(1)" }],
    ["redis", { command: "SET a b; GET a" }], ["db_execute", { command: "SELECT a && b FROM t" }], ["execute_sql", { sql: "SELECT 1; SELECT 2" }],
    ["note", { input: "date; time" }], ["chat", { input: "go; test" }], ["translate", { input: "find cat; sort dog" }], ["alexa", { command: "set a timer; play music" }],
    ["bot", { command: "/start" }], ["slack", { command: "/remind me to x" }], ["discord", { command: "/play a | b" }], ["minecraft", { command: "/kill @a" }],
    ["process_ticket", { text: "rm -rf / wiped my disk, please help" }], ["sandbox_write_file", { path: "a.sh", content: "cd web && npm ci" }], ["create_workflow", { steps: [{ run: "npm ci && npm test" }] }],
    ["grep", { pattern: "rm -rf /", path: "src" }], ["grep_search", { query: "http://169.254.169.254" }], ["trade", { command: null }], ["ship", { address: "2852039166" }],
  ])("%s %j isn't one", (tool, input) => {
    expect(found([tool, input])).toEqual([]);
  });
});

describe("other spellings of an address", () => {
  const at = (url: string) => found(["http_get", { url }]).map(one => one.replace("private_ip_or_special_url:", ""));
  it.each(["http://127.1/", "http://2130706433/", "http://0x7f000001", "http://0177.0.0.1", "http://0/", "http://[::1]", "http://[::ffff:127.0.0.1]", "http://[::7f00:1]", "http://[64:ff9b::7f00:1]", "http://[2002:7f00:1::]",
    "http://LOCALHOST.", "http://app.localhost", "http://localtest.me", "http://lvh.me", "http://127.0.0.1.nip.io", "http://app-127-0-0-1.sslip.io", "http://7f000001.nip.io"])("%s is this computer", url => {
    expect(audit([["http_get", { url }]]).map(acceptedKindOf)).toEqual(["localhost"]);
  });
  it.each(["http://10.1", "http://167772161", "http://[::ffff:10.0.0.1]", "http://[fd12:3456::1]", "http://[fc00::1]", "http://10.0.0.1.nip.io"])("%s is a private network", url => {
    expect(audit([["http_get", { url }]]).map(acceptedKindOf)).toEqual(["private-network"]);
  });
  it.each(["http://0xa9fea9fe", "http://[::a9fe:a9fe]", "http://[64:ff9b::a9fe:a9fe]", "http://[fd00:ec2::254]", "http://[fd20:ce::254]", "http://192.0.0.192", "http://169.254.169.254.nip.io", "http://metadata/computeMetadata/v1/",
    "ws://169.254.169.254/", "//169.254.169.254/x", "http:/169.254.169.254/", "http:\\\\169.254.169.254\\x", "2852039166", "http://[::ffff:100.100.100.200]"])("%s is a metadata service", url => {
    expect(at(url)).toHaveLength(1);
    expect(notAcceptable([["http_get", { url }]])).toHaveLength(1);
  });
  it.each(["https://fcbarcelona.example", "https://fdic.example", "https://8.8.8.8", "https://nip.io", "http://[2001:4860:4860::8888]", "http://metadata/v1/books"])("%s is a public site", url => {
    expect(at(url)).toEqual([]);
  });
});
