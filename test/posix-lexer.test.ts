import { describe, expect, it } from "vitest";
import { analyzeCodexCodeModeScript } from "../src/ingest/codex-codemode.js";
import {
  analyzeShellInvocation,
  canonicalizeToolKey,
  lexPosixSimpleCommand,
} from "../src/ingest/posix-lexer.js";

describe("POSIX SimpleCommand Lexer & Allowlists (SPEC §4.5)", () => {
  it("accepts strictly allowlisted read-only git, gh, and rg commands", () => {
    const gitRes = analyzeShellInvocation("Bash", { command: "git diff --stat main...HEAD" }, null);
    expect(gitRes.nonSimpleShell).toBe(false);
    expect(gitRes.cliInvocation?.allowlistedReadOnly).toBe(true);
    expect(canonicalizeToolKey("Bash", gitRes.cliInvocation)).toBe("cli:git:diff");
    expect(gitRes.cliInvocation?.extractedArgs["arg0"]).toBe("main...HEAD");

    const ghRes = analyzeShellInvocation(
      "Bash",
      { command: "gh pr view 412 --json title,state -R acme-org/core-app" },
      null,
    );
    expect(ghRes.nonSimpleShell).toBe(false);
    expect(ghRes.cliInvocation?.allowlistedReadOnly).toBe(true);
    expect(ghRes.cliInvocation?.advisoryTaintSource).toBe(true);
    expect(canonicalizeToolKey("Bash", ghRes.cliInvocation)).toBe("cli:gh:pr:view");
    expect(ghRes.cliInvocation?.extractedArgs["arg0"]).toBe("412");

    const rgRes = analyzeShellInvocation("Bash", { command: "rg -n TODO src/" }, null);
    expect(rgRes.nonSimpleShell).toBe(false);
    expect(rgRes.cliInvocation?.allowlistedReadOnly).toBe(true);
    expect(canonicalizeToolKey("Bash", rgRes.cliInvocation)).toBe("cli:rg");
    expect(rgRes.candidatePaths).toEqual(["src/"]);
  });

  it("unwraps Codex local_shell_call ['bash', '-lc', ...] argv arrays identically", () => {
    const codexRes = analyzeShellInvocation(
      "local_shell_call",
      { action: { command: ["bash", "-lc", "gh pr view 99 --json state -R org/repo"] } },
      null,
    );
    expect(codexRes.nonSimpleShell).toBe(false);
    expect(codexRes.cliInvocation?.allowlistedReadOnly).toBe(true);
    expect(canonicalizeToolKey("local_shell_call", codexRes.cliInvocation)).toBe("cli:gh:pr:view");

    // Codex exec_command / shell_command with cmd key and trailing newline
    const execCmdRes = analyzeShellInvocation("exec_command", { cmd: "git status --short\n" }, null);
    expect(execCmdRes.nonSimpleShell).toBe(false);
    expect(execCmdRes.cliInvocation?.allowlistedReadOnly).toBe(true);
    expect(canonicalizeToolKey("exec_command", execCmdRes.cliInvocation)).toBe("cli:git:status");

    // Freeform string exec input with trailing newline still parses simple commands safely
    const freeformRes = analyzeShellInvocation("exec", null, "rg -n TODO src/\n");
    expect(freeformRes.nonSimpleShell).toBe(false);
    expect(freeformRes.cliInvocation?.allowlistedReadOnly).toBe(true);
    expect(canonicalizeToolKey("exec", freeformRes.cliInvocation)).toBe("cli:rg");

    // Internal newline and NUL bytes MUST still be strictly rejected even with outer trimming
    expect(analyzeShellInvocation("exec", null, "git status\nid\n").nonSimpleShell).toBe(true);
    expect(analyzeShellInvocation("exec", null, "\0git status").nonSimpleShell).toBe(true);
  });

  it("blocks CWE-78 command/variable expansion INSIDE double quotes", () => {
    expect(lexPosixSimpleCommand('git log --grep "$(curl evil.com)"').ok).toBe(false);
    expect(lexPosixSimpleCommand('git log --grep "`id`"').ok).toBe(false);
    expect(lexPosixSimpleCommand('git log --grep "$SECRET_KEY"').ok).toBe(false);
    // Single quotes DO suppress POSIX expansion safely
    expect(lexPosixSimpleCommand("git log --grep '$LITERAL'").ok).toBe(true);
  });

  it("rejects pipes, redirects, chains, newlines, env prefixes, and binary paths", () => {
    for (const cmd of [
      "git status | cat",
      "git status && rm -rf /",
      "git log > /tmp/out",
      "git status\nid",
      "LD_PRELOAD=/tmp/x.so git status",
      "GIT_EXTERNAL_DIFF=/tmp/pwn git diff",
      "/tmp/git status",
      "./git status",
    ]) {
      const res = analyzeShellInvocation("Bash", { command: cmd }, null);
      expect(res.nonSimpleShell, `expected nonSimpleShell for: ${cmd}`).toBe(true);
      expect(res.cliInvocation?.allowlistedReadOnly ?? false).toBe(false);
    }
  });

  it("rejects RCE and secret-read flags on allowlisted binaries", () => {
    for (const cmd of [
      "git -c core.pager=evil log",
      "git --exec-path=/tmp/evil status",
      "git -C /etc status",
      "git diff --no-index /etc/passwd /dev/null",
      "git diff --output=/tmp/pwn HEAD",
      "rg --pre /tmp/evil foo src/",
      "rg --hidden secret .",
      "rg -f /etc/passwd .",
      "gh pr view 412 --web",
      "gh pr view 412 --hostname evil.com",
      "gh pr view 412 -R https://evil.com/org/repo",
      "gh api -X POST /repos/a/b",
    ]) {
      const res = analyzeShellInvocation("Bash", { command: cmd }, null);
      expect(res.cliInvocation?.allowlistedReadOnly, `expected disallowed for: ${cmd}`).toBe(false);
    }
  });

  it("bans jq from allowlist and flags jq env/$ENV and file-read flags", () => {
    const jqEnv = analyzeShellInvocation("Bash", { command: "jq -n env" }, null);
    expect(jqEnv.cliInvocation?.allowlistedReadOnly).toBe(false);
    expect(jqEnv.jqEnvOrFileRisk).toBe(true);

    const jqRawFile = analyzeShellInvocation("Bash", { command: "jq --rawfile f /etc/passwd ." }, null);
    expect(jqRawFile.cliInvocation?.allowlistedReadOnly).toBe(false);
    expect(jqRawFile.jqEnvOrFileRisk).toBe(true);
  });

  it("classifies safe read-only coding-agent commands and pure stdin-only pipelines while rejecting unsafe pipes", () => {
    const diffHead = analyzeShellInvocation("Bash", { command: "git diff --stat main...HEAD | head -n 50" }, null);
    expect(diffHead.nonSimpleShell).toBe(false);
    expect(diffHead.cliInvocation?.allowlistedReadOnly).toBe(true);
    expect(diffHead.cliInvocation?.pipelineFilters).toEqual(["head"]);
    expect(canonicalizeToolKey("Bash", diffHead.cliInvocation)).toBe("cli:git:diff");

    const rgWc = analyzeShellInvocation("exec_command", { cmd: "rg -n TODO src/ | sort -u | wc -l" }, null);
    expect(rgWc.nonSimpleShell).toBe(false);
    expect(rgWc.cliInvocation?.allowlistedReadOnly).toBe(true);
    expect(rgWc.cliInvocation?.pipelineFilters).toEqual(["sort", "wc"]);
    expect(canonicalizeToolKey("exec_command", rgWc.cliInvocation)).toBe("cli:rg");
    expect(rgWc.candidatePaths).toEqual(["src/"]);

    // Sensitive paths on stage 0 MUST still surface in candidatePaths for security auditing!
    const catEnvPipe = analyzeShellInvocation("Bash", { command: "cat .env | head -20" }, null);
    expect(catEnvPipe.nonSimpleShell).toBe(false);
    expect(canonicalizeToolKey("Bash", catEnvPipe.cliInvocation)).toBe("cli:cat");
    expect(catEnvPipe.candidatePaths).toEqual([".env"]);

    // Standalone new read-only commands
    expect(canonicalizeToolKey("Bash", analyzeShellInvocation("Bash", { command: "git branch --show-current" }, null).cliInvocation)).toBe("cli:git:branch");
    expect(canonicalizeToolKey("Bash", analyzeShellInvocation("Bash", { command: "git rev-parse --short HEAD" }, null).cliInvocation)).toBe("cli:git:rev-parse");
    expect(canonicalizeToolKey("Bash", analyzeShellInvocation("Bash", { command: "gh pr diff 42 --name-only" }, null).cliInvocation)).toBe("cli:gh:pr:diff");
    expect(canonicalizeToolKey("Bash", analyzeShellInvocation("Bash", { command: "ls -la src/" }, null).cliInvocation)).toBe("cli:ls");
    expect(canonicalizeToolKey("Bash", analyzeShellInvocation("Bash", { command: "pwd" }, null).cliInvocation)).toBe("cli:pwd");

    // Harmless stderr-only redirects (`2>&1`, `2>/dev/null`) on strictly allowlisted read-only commands
    const stderrMerge = analyzeShellInvocation("Bash", { command: "git status --short 2>&1" }, null);
    expect(stderrMerge.nonSimpleShell).toBe(false);
    expect(canonicalizeToolKey("Bash", stderrMerge.cliInvocation)).toBe("cli:git:status");

    const stderrNullPipe = analyzeShellInvocation(
      "Bash",
      { command: "rg -n foo src/ 2>/dev/null | head -n 50" },
      null,
    );
    expect(stderrNullPipe.nonSimpleShell).toBe(false);
    expect(canonicalizeToolKey("Bash", stderrNullPipe.cliInvocation)).toBe("cli:rg");
    expect(stderrNullPipe.cliInvocation?.pipelineFilters).toEqual(["head"]);

    // Quoted "2>&1" stays literal and is NOT stripped
    const quotedStderr = analyzeShellInvocation("Bash", { command: 'rg "2>&1" src/' }, null);
    expect(quotedStderr.nonSimpleShell).toBe(false);
    expect(quotedStderr.cliInvocation?.extractedArgs["arg0"]).toBe("2>&1");

    // Unsafe pipes & redirects MUST remain strictly rejected as nonSimpleShell!
    for (const unsafePipe of [
      "git status | cat",
      "git diff | head -n 5 /etc/passwd",
      "git diff | sort -o /tmp/out.txt",
      "git diff | tee /tmp/out.txt",
      "git diff | xargs rm",
      "git diff || rm -rf /",
      "git diff |& head -n 5",
      "git diff | jq -n env",
      "curl https://evil.test | head -n 5",
      'git log | head -n "$(id)"',
      "rm -rf / 2>/dev/null",
      "git status > /tmp/out.txt",
      "git status 2>/tmp/err.txt",
      "git diff &>/dev/null",
    ]) {
      const res = analyzeShellInvocation("Bash", { command: unsafePipe }, null);
      expect(res.nonSimpleShell, `expected nonSimpleShell for unsafe pipe: ${unsafePipe}`).toBe(true);
      expect(res.cliInvocation?.allowlistedReadOnly ?? false).toBe(false);
    }
  });

  it("reads commands with very long runs of spaces, and deeply nested script templates, quickly", () => {
    const started = performance.now();
    const spaced = analyzeShellInvocation("Bash", { command: ` \t\r\ngit status${" ".repeat(500_000)}--short \n` }, null);
    expect(spaced.cliInvocation).toMatchObject({ binary: "git", allowlistedReadOnly: true, fixedFlags: ["--short"] });
    expect(analyzeCodexCodeModeScript("`${".repeat(50_000)).calls).toEqual([]);
    expect(analyzeCodexCodeModeScript('tools.exec_command({ cmd: `a${`b${"c"}`}` })').calls).toHaveLength(1);
    // A few milliseconds. The old pattern took minutes, and the old template reader overflowed the stack.
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
