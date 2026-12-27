import type { ErrorClass } from "../ir/trace.js";
import type { ReadinessTier, SecurityFindingKind } from "../ir/workflow.js";

export const findingTitles: Record<SecurityFindingKind, string> = {
  non_simple_shell: "Shell command could not be verified as a single command",
  dangerous_shell: "Destructive command, or downloaded code run in a shell",
  retry_after_error_unverified: "Tool retried after an error without a verified read-only policy",
  private_ip_or_special_url: "Private network address or restricted URL",
  out_of_workspace_path: "File path outside the workspace",
  path_traversal: "Parent directory reference (..) in path",
  sensitive_path_access: "Sensitive system or credential path",
  jq_env_or_file_access: "jq command may read environment variables or files",
  secret_or_pii_flow: "Possible transfer of sensitive data between tools",
  observed_multi_origin_url: "Tool used URLs from multiple origins",
  disallowed_origin: "URL origin outside the allowed list",
  trusted_arg_violation: "Untrusted data supplied to a restricted argument",
  anomalous_outlier_trace: "Trace differs from the usual workflow",
};

export const errorTitles: Record<ErrorClass, string> = {
  http_401: "Authentication required (HTTP 401)",
  http_403: "Access denied (HTTP 403)",
  http_404: "Resource not found (HTTP 404)",
  http_429: "Rate limit reached (HTTP 429)",
  http_5xx: "Server error (HTTP 5xx)",
  enoent: "File or command not found",
  timeout: "Request timed out",
  validation: "Validation failed",
  network: "Network error",
  startup_failed: "Tool failed to start",
  cancelled: "Call cancelled",
  other: "Unclassified error",
};

export const tierTitles: Record<ReadinessTier, string> = {
  auto_compilable_read_only: "Ready to compile (read-only)",
  read_fastpath_with_micro_decide: "Read-only workflow with model decisions",
  manual_guards_required: "Needs policy review",
  not_compilable: "Cannot compile",
};

export function errorLabel(code: string): string {
  return Object.hasOwn(errorTitles, code) ? `${errorTitles[code as ErrorClass]} [${code}]` : code;
}

export function tierReason(reason: string): string {
  return reason
    .replace(/^non_quarantined_traces\((\d+)\) < min_runs\((\d+)\)$/, "$1 usable traces, minimum $2")
    .replace(/^all_slots_verified_read_only_with_(\d+)_bounded_micro_decide_hop\(s\)$/, "All steps are verified read-only. Model decisions required: $1")
    .replace("all_slots_verified_read_only_and_100pct_deterministic", "All steps are verified read-only and use predictable inputs")
    .replace("metadata_only_telemetry_missing_io_bindings", "Trace inputs and outputs are missing")
    .replace("zero_deterministic_bindings_or_steps", "No steps or predictable argument sources found")
    .replace("unverified_or_mutating_slot(s)", "steps that may change data or lack a verified policy")
    .replace("optional_slot(s)", "optional steps")
    .replace("guarded_deterministic_binding(s)", "argument sources requiring checks")
    .replace("under_supported_binding(s)", "argument sources with insufficient evidence")
    .replace("high_severity_security_finding(s)", "high-severity security findings")
    .replace(/^1 steps /, "1 step ")
    .replace(/^1 optional steps$/, "1 optional step")
    .replace(/^1 argument sources /, "1 argument source ")
    .replace(/^1 high-severity security findings$/, "1 high-severity security finding");
}

export function shortToolName(rawKey: string): string {
  if (rawKey.startsWith("codemode:")) {
    const parts = rawKey
      .slice("codemode:".length)
      .split("+")
      .map((p) => shortToolName(p));
    return `codemode/${parts.join(" + ")}`;
  }
  if (rawKey.startsWith("cli:")) {
    return rawKey.slice(4).replace(/:/g, " ");
  }
  if (rawKey.startsWith("mcp__")) {
    const rest = rawKey.slice(5);
    const idx = rest.indexOf("__");
    if (idx > 0) {
      let server = rest.slice(0, idx);
      const fn = rest.slice(idx + 2);
      if (server.startsWith("claude_ai_")) {
        server = server.slice("claude_ai_".length);
      } else if (server.startsWith("plugin_")) {
        const segs = server.slice("plugin_".length).split("_").filter(Boolean);
        server = segs[segs.length - 1] ?? server;
      }
      return `${server}/${fn}`;
    }
  }
  return rawKey;
}

export const exploratoryReasons: Record<string, string> = {
  llm_driven_without_dataflow: "The model chose new arguments at each step. No consistent source was found for those values.",
  opaque_shell_without_dataflow: "Most steps are shell commands with no consistent source for their arguments.",
  opaque_shell_session_chain: "Most steps are shell commands, and the trace omits their inputs and outputs.",
  terminal_output_only: "These steps only format the final response.",
  high_variance_without_dataflow: "Steps varied across runs and no consistent source was found for their arguments.",
  empty_slots: "No tool calls were recorded in this cluster.",
};
