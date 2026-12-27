import type { EmpiricalSecurityFinding } from "../ir/workflow.js";

/**
 * Kinds of call that a person can accept for one tool, with `--accept-call bash=shell-operators`. The rule file holds
 * them, and nothing else can turn one on: no config file, no environment variable, and no good run.
 * What isn't listed here can't be accepted. Every check looks for it, also in a tool with an accepted kind.
 */
export const ACCEPTED_CALL_KINDS = ["shell-operators", "localhost", "private-network", "parent-path"] as const;
export type AcceptedCallKind = typeof ACCEPTED_CALL_KINDS[number];
export interface AcceptedCall { tool: string; kind: AcceptedCallKind }

/** What each kind lets the tool do, as in "bash may join shell commands". */
const MAY: Record<AcceptedCallKind, string> = {
  "shell-operators": "join shell commands",
  localhost: "connect to this computer (localhost)",
  "private-network": "connect to private network addresses",
  "parent-path": "use paths with ..",
};

const LOOPBACK = /^(?:localhost|loopback_127|ipv6_loopback|unspecified_0|ipv6_unspecified)$/;
const PRIVATE = /^(?:rfc1918_\w+|cgnat_100_64|ipv6_ula)$/;

/** The kind that would accept a finding, or undefined when nothing does. */
export function acceptedKindOf(finding: Pick<EmpiricalSecurityFinding, "kind" | "metadata">): AcceptedCallKind | undefined {
  if (finding.kind === "non_simple_shell") return finding.metadata.reason === "command_not_recorded" ? undefined : "shell-operators";
  if (finding.kind === "path_traversal") return "parent-path";
  if (finding.kind !== "private_ip_or_special_url") return undefined;
  const where = String(finding.metadata.class ?? "").replace(/^ipv4_mapped_/, "");
  return LOOPBACK.test(where) ? "localhost" : PRIVATE.test(where) ? "private-network" : undefined;
}

export function isAcceptedCall(
  finding: Pick<EmpiricalSecurityFinding, "kind" | "metadata" | "canonicalToolKey">,
  tools: Record<string, { acceptedCalls?: AcceptedCallKind[] }>,
): boolean {
  const kind = acceptedKindOf(finding);
  const spec = Object.hasOwn(tools, finding.canonicalToolKey) ? tools[finding.canonicalToolKey] : undefined;
  return kind !== undefined && Boolean(spec?.acceptedCalls?.includes(kind));
}

/** What a `dangerous_shell` finding is about. From a closed set, so it may be printed anywhere. */
export function describeDanger(risk: unknown): string {
  switch (risk) {
    case "deletes_system_or_home_folder": return "a command that deletes a system folder, a home folder or the whole workspace";
    case "overwrites_disk": return "a command that overwrites a disk";
    case "stops_machine": return "a command that stops the machine";
    case "nested_too_deep": return "a shell command with too many commands inside each other to read";
    default: return "downloaded or encoded code that runs at once, or a shell opened to another computer";
  }
}

/** Marks the findings that the rule accepts, so that a comparison with a baseline without them doesn't fail either. */
export function markAcceptedCalls(
  report: { empiricalSecurityFindings: EmpiricalSecurityFinding[] },
  file: { contracts: Array<{ tools: Record<string, { acceptedCalls?: AcceptedCallKind[] }> }> },
): void {
  for (const finding of report.empiricalSecurityFindings) {
    const rules = file.contracts.filter(({ tools }) => Object.hasOwn(tools, finding.canonicalToolKey));
    if (rules.length && rules.every(({ tools }) => isAcceptedCall(finding, tools))) finding.accepted = true;
  }
}

export function acceptedCallsOf(tools: Record<string, { acceptedCalls?: AcceptedCallKind[] }>): AcceptedCall[] {
  return Object.entries(tools).flatMap(([tool, spec]) => (spec.acceptedCalls ?? []).map(kind => ({ tool, kind })));
}

/** "bash may join shell commands; http_get may connect to this computer (localhost)" */
export function describeAcceptedCalls(calls: AcceptedCall[], sanitize = (tool: string) => tool): string {
  return calls.map(({ tool, kind }) => `${sanitize(tool)} may ${MAY[kind]}`).join("; ");
}

/** `bash=shell-operators`, as passed to --accept-call. Throws a message that says what is wrong with it. */
export function parseAcceptedCall(value: string): AcceptedCall {
  const at = value.lastIndexOf("=");
  const tool = value.slice(0, at).trim();
  const kind = value.slice(at + 1).trim();
  if (at < 1 || !tool) throw new Error(`--accept-call takes a tool and a kind of call, such as bash=shell-operators. The kinds are ${ACCEPTED_CALL_KINDS.join(", ")}.`);
  if (!(ACCEPTED_CALL_KINDS as readonly string[]).includes(kind)) {
    throw new Error(`--accept-call doesn't know that kind of call. The kinds are ${ACCEPTED_CALL_KINDS.join(", ")}. habaki accepts no other kind.`);
  }
  return { tool, kind: kind as AcceptedCallKind };
}
