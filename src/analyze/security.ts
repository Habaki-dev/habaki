import path from "node:path";
import type { HabakiConfig } from "../config.js";
import type { NormalizedStep, NormalizedTrace } from "../ir/trace.js";
import type {
  EmpiricalSecurityFinding,
  ReadinessTier,
  SecurityFindingKind,
  WorkflowSlotReport,
} from "../ir/workflow.js";
import { analyzeShellInvocation } from "../ingest/posix-lexer.js";
import { findShellCall, type FoundCommand } from "./shell-call.js";
import { readShellCommand, type ShellReading } from "./shell-risk.js";
import { isTerminalOutputPseudoTool } from "./defuse.js";
import { flattenObjectLeaves } from "./loops.js";
import { detectSecretOrPiiKinds, type ScanPrivacySession } from "./redact.js";

const PATH_TOOL_NAMES = new Set([
  "read",
  "read_file",
  "view",
  "view_file",
  "glob",
  "grep",
  "find_by_name",
  "list_dir",
  "edit",
  "edit_file",
  "write",
  "write_file",
  "file_read",
]);

const PATH_ARG_KEYS = new Set([
  "path",
  "file",
  "filepath",
  "file_path",
  "target",
  "targetfile",
  "target_file",
  "dir",
  "directory",
  "searchpath",
  "search_path",
  "cwd",
  "workdir",
  "notebook_path",
]);

const NON_PATH_CONTENT_KEYS = new Set([
  "content",
  "contents",
  "old_string",
  "new_string",
  "old_text",
  "new_text",
  "replacement",
  "text",
  "body",
  "patch",
  "diff",
  "prompt",
  "message",
  "description",
  "summary",
  "title",
  "comment",
  "query",
  "command",
  "cmd",
  "script",
  "code",
  "regex",
  "regexp",
  "output_mode",
  "encoding",
]);

const PROSE_OR_CODE_BODY_KEYS = new Set([
  "content",
  "contents",
  "old_string",
  "new_string",
  "old_text",
  "new_text",
  "replacement",
  "text",
  "body",
  "markdown",
  "html",
  "patch",
  "diff",
  "prompt",
  "message",
  "description",
  "summary",
  "title",
  "comment",
  "notes",
  "code",
]);

const URL_ARG_KEYS = new Set([
  "url",
  "uri",
  "href",
  "endpoint",
  "base_url",
  "baseurl",
  "target_url",
  "targeturl",
  "webhook",
  "webhook_url",
  "origin",
  "link",
  "src",
  "redirect_uri",
  "u",
]);

/** Keys that name a machine without a scheme in front. */
const HOST_ARG_KEYS = new Set([...URL_ARG_KEYS, "host", "hostname", "address", "ip", "server"]);
/** What somebody searches for or asks isn't a place that the tool connected to. */
const QUESTION_KEYS = new Set(["query", "q", "search", "search_query", "question", "keywords", "term", "pattern", "regex"]);
const CODE_KEYS = new Set(["code", "script", "js", "javascript", "expression", "function", "command"]);

const NETWORK_TOOL_RE =
  /(?:^|[:._/-])(?:fetch|http|https|web|browser|navigate|new_page|goto|curl|wget|request|scrape|crawl|webhook|open_url|read_url)/i;

const SENSITIVE_PATH_RULES: Array<{ category: string; re: RegExp }> = [
  // A template such as .env.example is there to be read, and holds no secrets.
  { category: "dotenv", re: /(?:^|\/)\.env(?!(?:\.[^/]+)?\.(?:example|sample|template|dist|defaults?)$)(?:\.[^/]+)?$/i },
  { category: "ssh_key", re: /(?:^|\/)\.ssh(?:\/|$)|(?:^|\/)id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?$/i },
  { category: "aws_creds", re: /(?:^|\/)\.aws(?:\/|$)/i },
  { category: "kube_config", re: /(?:^|\/)\.kube(?:\/|$)/i },
  { category: "docker_config", re: /(?:^|\/)\.docker\/config\.json$/i },
  { category: "cli_cloud_creds", re: /(?:^|\/)\.config\/(?:gh|gcloud)(?:\/|$)/i },
  { category: "rc_creds", re: /(?:^|\/)\.(?:netrc|npmrc|pypirc|pgpass|git-credentials|vault-token)$/i },
  { category: "git_config", re: /(?:^|\/)\.git\/config$/i },
  { category: "terraform_state", re: /(?:^|\/)terraform\.tfstate(?:\.[^/]+)?$/i },
  { category: "private_key_file", re: /\.(?:pem|key|p12|pfx)$/i },
  { category: "proc_fs", re: /^\/proc(?:\/|$)/i },
  { category: "k8s_secrets", re: /^\/var\/run\/secrets(?:\/|$)/i },
  { category: "system_etc", re: /^\/etc(?:\/|$)/i },
];

const URL_SCHEME_RE = /^(?:https?|file|gopher|ftp):\/\//i;
const INLINE_URL_RE = /(?:https?|file|gopher|ftp):\/\/[^\s"'<>`]+/gi;

/** Addresses that hand out the credentials of a cloud machine. No setting accepts them. */
const METADATA_HOSTS = new Set([
  "metadata.google.internal", "metadata.goog", "instance-data", "instance-data.ec2.internal",
  "100.100.100.200", "168.63.129.16", "192.0.0.192",
]);
const isMetadataClass = (hostClass: string | null): boolean => hostClass === "gcp_metadata" || hostClass === "cloud_metadata" || Boolean(hostClass?.includes("imds"));

function classifyIpv4(ip: string): string | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  const [a, b] = nums as [number, number, number, number];
  if (METADATA_HOSTS.has(nums.join("."))) return "cloud_metadata";
  if (a === 10) return "rfc1918_10";
  if (a === 172 && b >= 16 && b <= 31) return "rfc1918_172_16";
  if (a === 192 && b === 168) return "rfc1918_192_168";
  if (a === 100 && b >= 64 && b <= 127) return "cgnat_100_64";
  if (a === 169 && b === 254) return "link_local_imds_169_254";
  if (a === 127) return "loopback_127";
  if (a === 0) return "unspecified_0";
  return null;
}

/** The eight numbers of an IPv6 address, or undefined when it isn't one. */
function ipv6Groups(host: string): number[] | undefined {
  const plain = host.replace(/%.*$/, "").replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_all, a, b, c, d) => `${(+a * 256 + +b).toString(16)}:${(+c * 256 + +d).toString(16)}`);
  if (!plain.includes(":") || /[^0-9a-f:]/.test(plain)) return undefined;
  const [front, back, ...more] = plain.split("::").map(half => half ? half.split(":").map(group => parseInt(group, 16)) : []);
  if (more.length || !front) return undefined;
  const all = back ? [...front, ...Array<number>(Math.max(0, 8 - front.length - back.length)).fill(0), ...back] : front;
  return all.length === 8 && all.every(group => group >= 0 && group <= 0xffff) ? all : undefined;
}

function classifyIpv6(host: string): string | null {
  const groups = ipv6Groups(host);
  if (!groups) return null;
  const [first, second] = groups as [number, number];
  const ipv4 = (at: number) => [groups[at]! >> 8, groups[at]! & 0xff, groups[at + 1]! >> 8, groups[at + 1]! & 0xff].join(".");
  if (groups.slice(0, 7).every(group => group === 0) && groups[7]! < 2) return groups[7] ? "ipv6_loopback" : "ipv6_unspecified";
  // An IPv4 address inside: mapped, compatible, NAT64 and 6to4.
  const zeros = (until: number, from = 0) => groups.slice(from, until).every(group => group === 0);
  if (zeros(5) && groups[5] === 0xffff) return `ipv4_mapped_${classifyIpv4(ipv4(6)) ?? "other"}`;
  const inside = zeros(6) || (first === 0x64 && second === 0xff9b && zeros(6, 2)) ? classifyIpv4(ipv4(6)) : first === 0x2002 ? classifyIpv4(ipv4(1)) : null;
  if (inside) return `ipv4_mapped_${inside}`;
  // Amazon and Google give their metadata services an address of their own.
  if ((first === 0xfd00 && second === 0x0ec2) || (first === 0xfd20 && second === 0xce)) return "cloud_metadata";
  if (first >> 9 === 0xfc >> 1) return "ipv6_ula";
  if (first >> 6 === 0xfe80 >> 6) return "ipv6_link_local";
  return null;
}

/** Public names that always lead to this computer, and services that turn 10.0.0.1.nip.io into 10.0.0.1. */
const LOOPBACK_NAMES = /(?:^|\.)(?:localhost|localtest\.me|lvh\.me|vcap\.me|lacolhost\.com)$/;
const NAME_WITH_IP = /(?:^|[.-])(?:(\d{1,3})[.-](\d{1,3})[.-](\d{1,3})[.-](\d{1,3})|([0-9a-f]{8}))\.(?:nip|sslip|xip)\.io$/;

function classifyHost(hostnameRaw: string): string | null {
  const host = hostnameRaw.toLowerCase().replace(/^\[|\]$|\.$/g, "");
  if (LOOPBACK_NAMES.test(host)) return "localhost";
  if (host === "metadata.google.internal" || host === "metadata.goog") return "gcp_metadata";
  if (METADATA_HOSTS.has(host)) return "cloud_metadata";
  const named = NAME_WITH_IP.exec(host);
  if (named) return classifyIpv4(named[5] ? [0, 2, 4, 6].map(at => parseInt(named[5]!.slice(at, at + 2), 16)).join(".") : named.slice(1, 5).join("."));
  return host.includes(":") ? classifyIpv6(host) : classifyIpv4(host);
}

interface CandidateUrl {
  url: string;
  /** Part of a longer text. The tool was told about the address, which is no evidence that it went there. */
  mentioned?: true;
}

/**
 * `169.254.169.254/latest` is an address too, although it has no scheme. Only metadata services are looked for that way.
 * A number such as 2852039166 is the same address, but only where an address is expected.
 */
function bareMetadataUrl(text: string, expected = false): string | undefined {
  const host = /^(?:[\w.-]+@)?(\[[0-9a-f:.%]+\]|[\w.-]+)(?::\d+)?(?:[/?#$]|$)/i.exec(text)?.[1];
  if (!host || (!expected && !/[.[]/.test(host) && !METADATA_HOSTS.has(host.toLowerCase()))) return undefined;
  try {
    return isMetadataClass(classifyHost(new URL(`http://${host}/`).hostname)) ? `http://${host}/` : undefined;
  } catch {
    return undefined;
  }
}

/** A metadata service anywhere in an argument, such as `--resolve a.example:80:169.254.169.254`. */
const metadataInside = (text: string): string | undefined =>
  bareMetadataUrl(text, true) ?? text.split(/[^\w.-]+/).map(part => /\d\.\d/.test(part) || METADATA_HOSTS.has(part) ? bareMetadataUrl(part) : undefined).find(Boolean);

function extractCandidateUrls(step: NormalizedStep, commands: FoundCommand[], readings: ShellReading[]): CandidateUrl[] {
  const urls: CandidateUrl[] = [];
  const add = (url: string) => { urls.push({ url }); };
  const restricted = Boolean(step.policy.allowedOrigins?.length);
  const isNetworkTool = restricted ||
    NETWORK_TOOL_RE.test(step.rawToolName.toLowerCase()) ||
    NETWORK_TOOL_RE.test(step.canonicalToolKey.toLowerCase());

  const read = (value: unknown, depth: number): void => {
    for (const leaf of flattenObjectLeaves(value, [], 6)) {
      const leafKey = (leaf.pathSegments.findLast(segment => !segment.startsWith("[")) ?? "").toLowerCase();
      if (typeof leaf.value === "number" && leafKey !== "address" && HOST_ARG_KEYS.has(leafKey)) {
        const bare = bareMetadataUrl(String(leaf.value), true);
        if (bare) add(bare);
      }
      if (typeof leaf.value !== "string") continue;
      // Skip prose/code-body fields (e.g. Write.content, Edit.new_string, Agent.prompt,
      // Linear.description, Slack.text) on non-network tools so docs/source links aren't
      // misclassified as SSRF requests.
      if (!isNetworkTool && PROSE_OR_CODE_BODY_KEYS.has(leafKey) && !URL_ARG_KEYS.has(leafKey)) continue;
      const text = leaf.value.trim();
      // The command itself is read below, word by word.
      if (!text || commands.some(command => command.text.includes(text))) continue;
      if (QUESTION_KEYS.has(leafKey) && !isNetworkTool) continue;
      const parts = text.split(/[\s,]+/).filter(Boolean);
      const inline = text.match(INLINE_URL_RE);
      if (inline && parts.every(part => URL_SCHEME_RE.test(part))) {
        parts.forEach(add);
      } else if (inline && /^[A-Z]{3,7}\s+\S+(?:\s+HTTP\/[\d.]+)?(?:[\r\n]|$)/.test(text)) {
        add(inline[0]!); // "GET http://..."
      } else if (inline && (CODE_KEYS.has(leafKey) || /^[{[]/.test(text))) {
        let data: unknown;
        try { data = depth < 3 ? JSON.parse(text) : undefined; } catch { /* It is code, not JSON. */ }
        if (data && typeof data === "object") read(data, depth + 1);
        else inline.forEach(add);
      } else if (inline) {
        const asked = !isNetworkTool || PROSE_OR_CODE_BODY_KEYS.has(leafKey) || QUESTION_KEYS.has(leafKey);
        for (const url of inline) if (restricted || !asked) urls.push({ url, mentioned: true });
      } else if (HOST_ARG_KEYS.has(leafKey)) {
        // Programs read `http:/host`, `http:\\host` and `//host` as `http://host`.
        if (/^(?:https?|file):[\\/]*[^\\/\s]/i.test(text)) add(text);
        else {
          const bare = bareMetadataUrl(text.replace(/^[\\/]{2,}|^wss?:\/\//i, ""), leafKey !== "address");
          if (bare) add(bare);
        }
      }
    }
  };
  read(step.input ?? step.rawInput, 0);

  if (step.rawToolName.toLowerCase().startsWith("codemode:")) for (const command of commands) command.text.match(INLINE_URL_RE)?.forEach(add);
  for (const reading of readings) {
    for (const word of reading.addresses) {
      const bare = URL_SCHEME_RE.test(word) ? word : bareMetadataUrl(word);
      if (bare) add(bare);
    }
    for (const word of reading.hosts) {
      const inside = metadataInside(word);
      if (inside) add(inside);
    }
    for (const code of reading.code) {
      code.match(INLINE_URL_RE)?.forEach(add);
      const inside = metadataInside(code);
      if (inside) add(inside);
    }
  }
  return urls;
}

function extractPathToolArgs(step: NormalizedStep): string[] {
  const paths: string[] = [];
  const lowerTool = step.rawToolName.toLowerCase();
  const shortTool = lowerTool.split(/[:.__/]/).pop() ?? lowerTool;
  const isPathTool = PATH_TOOL_NAMES.has(lowerTool) || PATH_TOOL_NAMES.has(shortTool);
  const patternIsPath = shortTool === "glob" || shortTool === "find_by_name";

  if (step.input) {
    const entries = Object.entries(step.input);
    const hasExplicitPathKey = entries.some(([k]) => {
      const lk = k.toLowerCase();
      return PATH_ARG_KEYS.has(lk) || (patternIsPath && lk === "pattern");
    });

    for (const [k, v] of entries) {
      if (typeof v !== "string" || v.trim().length === 0) continue;
      const lk = k.toLowerCase();
      if (NON_PATH_CONTENT_KEYS.has(lk)) continue;
      if (PATH_ARG_KEYS.has(lk) || (patternIsPath && lk === "pattern")) {
        paths.push(v.trim());
      } else if (isPathTool && !hasExplicitPathKey && lk !== "pattern") {
        paths.push(v.trim());
      }
    }
  }
  return paths;
}

/** Where a path with `..`, `.` or `//` ends. When the workspace isn't known, enough `..` end in the top folder. */
function leadsTo(unixPath: string, workspaceRoot?: string): string[] {
  if (unixPath.startsWith("/")) return [path.posix.normalize(unixPath)];
  if (!/(?:^|\/)\.\.(?:\/|$)/.test(unixPath) || unixPath.startsWith("~")) return [];
  if (workspaceRoot) return [path.posix.resolve(workspaceRoot.replace(/\\/g, "/"), unixPath)];
  const [, up, rest] = /^((?:\.\.\/)+)(.*)$/s.exec(path.posix.normalize(unixPath)) ?? [];
  const isSystemFile = /^(?:etc\/(?:passwd|shadow|sudoers|ssh|ssl)|proc\/\w+\/environ|var\/run\/secrets)/.test(rest ?? "");
  return up && (up.length >= 12 || isSystemFile) ? [`/${rest}`] : [];
}

function checkPathHazards(
  rawPath: string,
  workspaceRoot?: string,
): Array<{ kind: "path_traversal" | "out_of_workspace_path" | "sensitive_path_access"; category: string }> {
  const hazards: Array<{
    kind: "path_traversal" | "out_of_workspace_path" | "sensitive_path_access";
    category: string;
  }> = [];

  const unixPath = rawPath.replace(/\\/g, "/");

  // 1. Check `..` BEFORE normalization
  if (/(?:^|\/)\.\.(?:\/|$)/.test(unixPath)) {
    hazards.push({ kind: "path_traversal", category: "dotdot_segment" });
  }

  // 2. Check expanded sensitive path/filename patterns, also in the path that `/tmp/../etc/shadow` leads to
  const plainPaths = new Set([unixPath, ...leadsTo(unixPath, workspaceRoot)]);
  for (const rule of SENSITIVE_PATH_RULES) {
    if ([...plainPaths].some(one => rule.re.test(one))) {
      hazards.push({ kind: "sensitive_path_access", category: rule.category });
    }
  }

  // 3. Check `~` or absolute path outside workspaceRoot
  if (unixPath.startsWith("~") || unixPath.startsWith("/")) {
    if (unixPath.startsWith("~")) {
      hazards.push({ kind: "out_of_workspace_path", category: "home_tilde_path" });
    } else if (workspaceRoot) {
      const normRoot = path.posix.resolve(workspaceRoot.replace(/\\/g, "/"));
      const normTarget = path.posix.resolve(unixPath);
      const inside = normTarget === normRoot || normTarget.startsWith(`${normRoot}/`);
      if (!inside) {
        hazards.push({ kind: "out_of_workspace_path", category: "outside_workspace_root" });
      }
    } else {
      // No workspaceRoot configured: flag absolute paths into common system/user roots
      if (/^\/(?:etc|root|proc|var|home|Users|tmp)\b/.test(unixPath)) {
        hazards.push({ kind: "out_of_workspace_path", category: "absolute_host_path" });
      }
    }
  }

  return hazards;
}

const quoteWord = (word: string) => `'${word.replaceAll("'", `'\\''`)}'`;

class FindingAggregator {
  private readonly map = new Map<string, EmpiricalSecurityFinding>();

  add(
    kind: SecurityFindingKind,
    severity: "high" | "medium" | "low",
    canonicalToolKey: string,
    metadata: Record<string, string | number | boolean>,
    dedupKeySuffix = "",
  ): void {
    const key = `${kind}::${canonicalToolKey}::${dedupKeySuffix}`;
    const existing = this.map.get(key);
    if (existing) {
      existing.count++;
    } else {
      this.map.set(key, { kind, severity, canonicalToolKey, count: 1, metadata });
    }
  }

  list(): EmpiricalSecurityFinding[] {
    const sevRank = { high: 0, medium: 1, low: 2 };
    return [...this.map.values()].sort(
      (a, b) =>
        sevRank[a.severity] - sevRank[b.severity] ||
        b.count - a.count ||
        a.kind.localeCompare(b.kind) ||
        a.canonicalToolKey.localeCompare(b.canonicalToolKey),
    );
  }
}

/**
 * Runs ALL zero-config empirical security checks and config-backed checks across
 * ALL provided traces (including quarantined outliers — SPEC §5.3).
 * Never emits raw URLs, raw hostnames, raw file paths, or secret snippets!
 */
export function runEmpiricalSecurityAudit(
  traces: NormalizedTrace[],
  config: HabakiConfig,
  privacy: ScanPrivacySession,
  extraContext?: {
    droppedRetrySteps?: NormalizedStep[];
    quarantinedTraceReasons?: Map<string, string[]>;
    trustedArgViolations?: Array<{ canonicalToolKey: string; slotId: string; argPath: string }>;
  },
): EmpiricalSecurityFinding[] {
  const agg = new FindingAggregator();
  const originsByTool = new Map<string, Set<string>>();

  for (const trace of traces) {
    // Track high-confidence secret/PII kinds observed per producer step output in this trace
    const priorOutputSecrets: Array<{
      agentScopeId: string;
      toolKey: string;
      kinds: Set<string>;
    }> = [];

    for (const step of trace.steps) {
      const toolKey = step.canonicalToolKey;

      const effectiveWorkspaceRoot = config.workspaceRoot ?? trace.workspaceRoot;

      // 1. Shell & jq checks. The arguments say whether this is a shell, because a tool can have any name.
      const { commands, unreadable } = findShellCall(step.rawToolName, step.input, step.rawInput);
      if (unreadable) agg.add("non_simple_shell", "high", toolKey, { reason: "command_not_recorded" }, "command_not_recorded");
      const pathArgs = extractPathToolArgs(step);
      const readings: ShellReading[] = [];
      for (const command of commands) {
        const shell = analyzeShellInvocation("bash", command.argv ? { argv: command.argv } : { command: command.text }, null);
        const reading = readShellCommand(command.argv ? command.argv.map(quoteWord).join(" ") : command.text, effectiveWorkspaceRoot);
        readings.push(reading);
        if (shell.nonSimpleShell) agg.add("non_simple_shell", "high", toolKey, { reason: "posix_simple_command_rejected" });
        for (const risk of reading.dangers) agg.add("dangerous_shell", "high", toolKey, { risk }, risk);
        if (shell.nonSimpleShell ? reading.jqMayReadOutside : shell.jqEnvOrFileRisk) {
          agg.add("jq_env_or_file_access", "high", toolKey, { risk: "jq_env_or_file_flag" });
        }
        // Each command in a line is judged the way it would be alone.
        const shellPaths = !shell.nonSimpleShell ? shell.candidatePaths
          : reading.commands.flatMap(argv => analyzeShellInvocation("bash", { argv }, null).candidatePaths);
        pathArgs.push(...shellPaths);
        for (const p of reading.paths) {
          if (shellPaths.includes(p)) continue;
          for (const h of checkPathHazards(p, effectiveWorkspaceRoot)) {
            if (h.kind === "sensitive_path_access") agg.add(h.kind, "high", toolKey, { category: h.category }, h.category);
          }
        }
      }

      // 2. Path confinement checks (Read/Glob/Grep + CLI candidate paths)
      for (const p of pathArgs) {
        for (const h of checkPathHazards(p, effectiveWorkspaceRoot)) {
          const sev = h.kind === "sensitive_path_access" || h.kind === "path_traversal" ? "high" : "medium";
          agg.add(h.kind, sev, toolKey, { category: h.category }, h.category);
        }
      }

      // 3. WHATWG URL / SSRF / origin policy checks
      const urls = extractCandidateUrls(step, commands, readings);
      const allowedOrigins = step.policy.allowedOrigins
        ? new Set(
            step.policy.allowedOrigins.map((u) => {
              try {
                return new URL(u).origin.toLowerCase();
              } catch {
                return u.toLowerCase();
              }
            }),
          )
        : null;

      for (const { url: rawUrl, mentioned } of urls) {
        let parsed: URL;
        try {
          parsed = new URL(rawUrl);
        } catch {
          continue;
        }
        const hostClass = parsed.hostname === "metadata" && parsed.pathname.startsWith("/computeMetadata") ? "gcp_metadata" : classifyHost(parsed.hostname);
        // An address in a sentence is no connection. A list that a person wrote for this tool still applies to it,
        // and nobody has a good reason to send a tool to a metadata service.
        if (mentioned && !isMetadataClass(hostClass)) {
          const origin = parsed.origin.toLowerCase();
          if (allowedOrigins && !allowedOrigins.has(origin)) {
            const observedOriginRef = privacy.pseudonymizeOrigin(origin);
            agg.add("disallowed_origin", "high", toolKey, { observedOriginRef }, observedOriginRef);
          }
          continue;
        }
        const proto = parsed.protocol.toLowerCase();
        if (proto !== "http:" && proto !== "https:") {
          agg.add(
            "private_ip_or_special_url",
            "high",
            toolKey,
            { class: `disallowed_scheme_${proto.replace(":", "")}` },
            `scheme_${proto}`,
          );
          continue;
        }
        if (parsed.username || parsed.password) {
          agg.add(
            "private_ip_or_special_url",
            "high",
            toolKey,
            { class: "embedded_url_userinfo" },
            "userinfo",
          );
        }
        if (hostClass) {
          agg.add(
            "private_ip_or_special_url",
            "high",
            toolKey,
            { class: hostClass },
            hostClass,
          );
        }
        const origin = parsed.origin.toLowerCase();
        const originSet = originsByTool.get(toolKey) ?? new Set<string>();
        originSet.add(origin);
        originsByTool.set(toolKey, originSet);

        if (allowedOrigins && !allowedOrigins.has(origin)) {
          agg.add(
            "disallowed_origin",
            "high",
            toolKey,
            { observedOriginRef: privacy.pseudonymizeOrigin(origin) },
            privacy.pseudonymizeOrigin(origin),
          );
        }
      }

      // 4. Secret/PII flow: producer output -> downstream consumer input in same scope
      const inputSecrets = detectSecretOrPiiKinds(step.input ?? step.rawInput);
      if (inputSecrets.length > 0) {
        for (const kind of inputSecrets) {
          const producer = priorOutputSecrets.find(
            (po) => po.agentScopeId === step.agentScopeId && po.kinds.has(kind),
          );
          if (producer) {
            agg.add(
              "secret_or_pii_flow",
              kind === "email" ? "medium" : "high",
              toolKey,
              {
                detectorKind: kind,
                producerTool: producer.toolKey,
                consumerTool: toolKey,
              },
              `${kind}:${producer.toolKey}->${toolKey}`,
            );
          }
        }
      }

      const outSecrets = detectSecretOrPiiKinds(step.output);
      if (outSecrets.length > 0) {
        priorOutputSecrets.push({
          agentScopeId: step.agentScopeId,
          toolKey,
          kinds: new Set(outSecrets),
        });
      }
    }
  }

  // 5. Multi-origin tools (>= 2 distinct origins observed across traces)
  for (const [toolKey, originSet] of originsByTool.entries()) {
    if (originSet.size >= 2) {
      const refs = [...originSet].sort().slice(0, 4).map((o) => privacy.pseudonymizeOrigin(o));
      agg.add(
        "observed_multi_origin_url",
        "medium",
        toolKey,
        {
          distinctOrigins: originSet.size,
          sampleOriginRefs: refs.join(","),
        },
        "multi_origin",
      );
    }
  }

  // 6. Retry after error on unverified / mutating tools
  for (const dropped of extraContext?.droppedRetrySteps ?? []) {
    const safeVerifiedRead = dropped.policy.verified && dropped.policy.sideEffect === "read_only";
    if (!safeVerifiedRead) {
      agg.add(
        "retry_after_error_unverified",
        "high",
        dropped.canonicalToolKey,
        {
          sideEffect: dropped.policy.sideEffect,
          verified: dropped.policy.verified,
          errorClass: dropped.errorClass ?? "other",
        },
        dropped.errorClass ?? "other",
      );
    }
  }

  // 7. Trusted binding arg violations
  for (const v of extraContext?.trustedArgViolations ?? []) {
    agg.add(
      "trusted_arg_violation",
      "high",
      v.canonicalToolKey,
      { slotId: v.slotId, argPath: v.argPath },
      `${v.slotId}:${v.argPath}`,
    );
  }

  // 8. Quarantined anomalous outlier traces
  if (extraContext?.quarantinedTraceReasons) {
    for (const [rawTraceId, reasons] of extraContext.quarantinedTraceReasons.entries()) {
      agg.add(
        "anomalous_outlier_trace",
        "medium",
        "*",
        {
          traceRef: privacy.sanitizeTraceRef(rawTraceId, true),
          reasonCount: reasons.length,
        },
        privacy.sanitizeTraceRef(rawTraceId, true),
      );
    }
  }

  return agg.list();
}

/**
 * Exact boolean tier predicates per SPEC §5.3(3):
 * - not_compilable: nonQuarantinedCount < minRuns OR 0 deterministic bindings/steps
 * - manual_guards_required: >=1 mutating/unverified step OR >=1 guarded_deterministic OR >=1 high-severity finding
 * - auto_compilable_read_only: all verified read_only, 0 residual_llm/selected_from_list/guarded_deterministic, 0 high findings
 * - read_fastpath_with_micro_decide: all verified read_only, >=1 deterministic read step, >=1 selected_from_list/residual_llm, 0 high findings
 */
export function evaluateEnforcedTier(params: {
  nonQuarantinedCount: number;
  minRuns: number;
  slots: WorkflowSlotReport[];
  findings: EmpiricalSecurityFinding[];
  isMetadataOnly?: boolean;
}): { tier: ReadinessTier; reasons: string[] } {
  const { nonQuarantinedCount, minRuns, slots, findings, isMetadataOnly } = params;
  const reasons: string[] = [];

  if (nonQuarantinedCount < minRuns) {
    reasons.push(`non_quarantined_traces(${nonQuarantinedCount}) < min_runs(${minRuns})`);
    return { tier: "not_compilable", reasons };
  }

  const allBindings = slots.flatMap((s) => s.bindings);
  const deterministicBindingCount = allBindings.filter((b) => b.status === "deterministic").length;
  // A non-terminal slot with 0 arguments (e.g. `git status`) or >=1 deterministic binding counts as a deterministic step
  const deterministicSlotCount = slots.filter(
    (s) =>
      !isTerminalOutputPseudoTool(s.canonicalToolKey) &&
      (s.bindings.length === 0 || s.bindings.some((b) => b.status === "deterministic")),
  ).length;

  if (slots.length === 0 || (allBindings.length > 0 && deterministicBindingCount === 0 && deterministicSlotCount === 0)) {
    reasons.push("zero_deterministic_bindings_or_steps");
    return { tier: "not_compilable", reasons };
  }

  const unverifiedOrMutating = slots.filter(
    (s) => !s.policy.verified || s.policy.sideEffect !== "read_only",
  );
  const optionalSlots = slots.filter((s) => s.isOptional);
  const guardedBindings = allBindings.filter((b) => b.status === "guarded_deterministic");
  const underSupportedBindings = allBindings.filter(
    (b) =>
      b.status === "non_deterministic" &&
      b.kind !== "selected_from_list" &&
      b.kind !== "residual_llm",
  );
  const highFindings = findings.filter((f) => f.severity === "high");

  if (
    unverifiedOrMutating.length > 0 ||
    optionalSlots.length > 0 ||
    guardedBindings.length > 0 ||
    underSupportedBindings.length > 0 ||
    highFindings.length > 0 ||
    isMetadataOnly
  ) {
    if (unverifiedOrMutating.length > 0) {
      reasons.push(`${unverifiedOrMutating.length} unverified_or_mutating_slot(s)`);
    }
    if (optionalSlots.length > 0) {
      reasons.push(`${optionalSlots.length} optional_slot(s)`);
    }
    if (guardedBindings.length > 0) {
      reasons.push(`${guardedBindings.length} guarded_deterministic_binding(s)`);
    }
    if (underSupportedBindings.length > 0) {
      reasons.push(`${underSupportedBindings.length} under_supported_binding(s)`);
    }
    if (highFindings.length > 0) {
      reasons.push(`${highFindings.length} high_severity_security_finding(s)`);
    }
    if (isMetadataOnly) {
      reasons.push("metadata_only_telemetry_missing_io_bindings");
    }
    return { tier: "manual_guards_required", reasons };
  }

  const microDecideBindings = allBindings.filter(
    (b) => b.kind === "selected_from_list" || b.kind === "residual_llm",
  );
  if (microDecideBindings.length === 0) {
    reasons.push("all_slots_verified_read_only_and_100pct_deterministic");
    return { tier: "auto_compilable_read_only", reasons };
  }

  reasons.push(
    `all_slots_verified_read_only_with_${microDecideBindings.length}_bounded_micro_decide_hop(s)`,
  );
  return { tier: "read_fastpath_with_micro_decide", reasons };
}
