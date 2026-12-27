import { createHmac, randomBytes } from "node:crypto";
import type { NormalizedStep, ToolPolicyEntry } from "../ir/trace.js";
import type { ConstantPlaceholderEntry, SafeLiteralValue } from "../ir/workflow.js";
import { printable } from "../safe-text.js";
import { isGenericFieldName, type KeyShape } from "./key-shape.js";
import { detectSecretOrPiiKinds } from "./secrets.js";

export { detectSecretOrPiiKinds, type SecretOrPiiKind } from "./secrets.js";

const CLOSED_SAFE_VOCAB = new Set([
  "open",
  "closed",
  "all",
  "asc",
  "desc",
  "json",
  "text",
  "active",
  "archived",
  "draft",
  "merged",
  "pending",
  "hour",
  "day",
  "week",
]);

const SAFE_IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,31}$/;
const SAFE_LABEL_RE = /^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,127}$/;
const OPAQUE_TRACE_ID_RE = /^[0-9a-fA-F-]{16,64}$/;
const LOOKS_LIKE_ID_KEY_RE =
  /^(?:[CUWTBGD][0-9A-Z]{7,}|(?:sk|pk|rk|ghp|gho|xox[baprs])_[A-Za-z0-9]+|[0-9a-f]{16,})$/;

/**
 * Status words that tools send in capitals and that have the shape of a Slack ID: one of these first letters, and at
 * least 8 capitals. A list of words rather than a pattern, because one real Slack ID in about twenty has no digit.
 */
const STATUS_WORDS = new Set((
  "CALCULATED CALLBACK CANCELED CANCELING CANCELLED CANCELLING CANCELLATION CAPTURED CATEGORIZED CERTIFIED CHARGEBACK CLASSIFIED CLEARING " +
  "COLLECTED COMMENTED COMMITTED COMPILED COMPLETE COMPLETED COMPLETING COMPLETION COMPUTED CONDITIONAL CONFIGURED CONFIRMED CONFIRMING CONFLICT " +
  "CONNECTED CONNECTING CONSUMED CONTACTED CONTINUE CONTINUED CONVERTED CORRECTED CREATING CREDITED CUSTOMIZED " +
  "COLLECTING COMMENCED COMPLIANT COMPROMISED CONCLUDED CONSOLIDATED CONTESTED " +
  "UNASSIGNED UNAVAILABLE UNBLOCKED UNCHANGED UNDELIVERED UNDERWAY UNFULFILLED UNINSTALLED UNLOCKED UNPUBLISHED UNRESOLVED UNSUBSCRIBED UNVERIFIED UPDATING UPGRADED UPLOADED UPLOADING " +
  "UNAPPROVED UNAUTHORIZED UNCLAIMED UNCONFIRMED UNDEFINED UNHEALTHY UNLISTED UNPROCESSED UNREACHABLE UNRELEASED UNSETTLED UNSHIPPED UNSUCCESSFUL UNSUPPORTED UNTRUSTED " +
  "WAITLISTED WAREHOUSED WHITELISTED WITHDRAWN WITHHELD " +
  "TENTATIVE TEMPORARY THROTTLED TOKENIZED TRANSIENT TRIALING " +
  "TERMINATED TERMINATING TRANSCRIBED TRANSFERRED TRANSFERRING TRANSITIONED TRANSLATED TRANSMITTED TRIGGERED TRUNCATED " +
  "BACKFILLED BALANCED BLOCKING BUILDING " +
  "BACKORDERED BLACKLISTED BOOKMARKED BROADCAST BROADCASTED BUFFERED " +
  "GENERATED GENERATING GRADUATED GUARANTEED " +
  "DEFAULTED DELINQUENT DETERMINED DISALLOWED DISAPPROVED DISPENSED DISQUALIFIED " +
  "DEACTIVATED DECLINED DECOMMISSIONED DECREASED DEDUPLICATED DEFERRED DELETING DELEGATED DELIVERED DELIVERING DEPLOYED DEPLOYING DEPOSITED DEPRECATED DESTROYED " +
  "DETACHED DETECTED DISABLED DISBURSED DISCARDED DISCONNECTED DISCONTINUED DISMISSED DISPATCHED DISPATCHING DISPLAYED DISPUTED DISTRIBUTED DOCUMENTED " +
  "DOWNGRADED DOWNLOADED DOWNLOADING DUPLICATE DUPLICATED"
).split(" "));
const looksLikeId = (value: string): boolean => LOOKS_LIKE_ID_KEY_RE.test(value) && !STATUS_WORDS.has(value);

export class ScanPrivacySession {
  private readonly key: Buffer;
  private readonly safeLiterals: Set<string>;
  private readonly catalogEnums: Map<string, Set<string>>;
  private readonly catalogArgs: Map<string, Set<string>>;
  private readonly includeTraceIds: boolean;

  private readonly tracePseudonyms = new Map<string, string>();
  private readonly originPseudonyms = new Map<string, string>();
  private readonly dynamicKeyPlaceholders = new Map<string, string>();
  private readonly constantByHmac = new Map<
    string,
    { placeholder: string; argNames: Set<string>; valueType: "string" | "number" | "object" | "array"; usageCount: number }
  >();

  constructor(opts?: {
    safeLiterals?: string[];
    catalogEnums?: Map<string, Set<string>>;
    /** Argument names that `--mcp-catalog` declares for each tool. */
    catalogArgs?: Map<string, Set<string>>;
    includeTraceIds?: boolean;
  }) {
    this.key = randomBytes(32);
    this.safeLiterals = new Set(opts?.safeLiterals ?? []);
    this.catalogEnums = opts?.catalogEnums ?? new Map();
    this.catalogArgs = opts?.catalogArgs ?? new Map();
    this.includeTraceIds = opts?.includeTraceIds === true;
  }

  hmacHex(value: string): string {
    return createHmac("sha256", this.key).update(value).digest("hex");
  }

  /** Preserve structural names, never paths, URLs, free text or detected secrets.
   * Per-scan pseudonyms cannot accidentally approve a different tool in a later run. */
  sanitizeLabel(value: string, kind: "tool" | "model" | "scope" | "server" | "backend" | "error"): string {
    if (
      SAFE_LABEL_RE.test(value) &&
      !Object.hasOwn(Object.prototype, value) &&
      !looksLikeId(value) &&
      !/(?:\d{1,3}\.){3}\d{1,3}|(?:[A-Za-z0-9-]+\.){2,}[A-Za-z]{2,}/.test(value) &&
      !detectSecretOrPiiKinds(value).length
    ) return value;
    return `redacted_${kind}_${this.hmacHex(kind + ":" + value).slice(0, 16)}`;
  }

  /** Run after alias and policy resolution. Keep rawToolName in RAM for the security audit. */
  sanitizeStep(step: NormalizedStep): NormalizedStep {
    const canonicalToolKey = this.sanitizeLabel(step.canonicalToolKey, "tool");
    const agentScopeId = this.sanitizeLabel(step.agentScopeId, "scope");
    const errorType = step.errorType && this.sanitizeLabel(step.errorType, "error");
    const renamed = canonicalToolKey !== step.canonicalToolKey;
    if (!renamed && agentScopeId === step.agentScopeId && errorType === step.errorType) return step;
    return {
      ...step, canonicalToolKey, agentScopeId, errorType,
      policy: renamed ? { ...step.policy, verified: false } : step.policy,
    };
  }

  /**
   * Returns a privacy-safe trace reference for report.json (pseudonymized by default unless
   * explicit `--include-trace-ids` opt-in is enabled) or always a pseudonym (`trace_01`) for
   * BLUEPRINT.md / contracts.
   */
  sanitizeTraceRef(rawTraceId: string, forBlueprintOrContract = false): string {
    let pseudo = this.tracePseudonyms.get(rawTraceId);
    if (!pseudo) {
      pseudo = `trace_${String(this.tracePseudonyms.size + 1).padStart(2, "0")}`;
      this.tracePseudonyms.set(rawTraceId, pseudo);
    }
    if (forBlueprintOrContract) return pseudo;
    if (this.includeTraceIds) {
      return printable(rawTraceId);
    }
    return pseudo;
  }

  pseudonymizeOrigin(origin: string): string {
    let pseudo = this.originPseudonyms.get(origin);
    if (!pseudo) {
      pseudo = `origin_${String(this.originPseudonyms.size + 1).padStart(2, "0")}`;
      this.originPseudonyms.set(origin, pseudo);
    }
    return pseudo;
  }

  /**
   * Strict JSONPath property key gate (SPEC §5.4):
   * Emits key literally ONLY if static schema-like identifier failing PII/ID checks.
   */
  sanitizePathSegment(segment: string, isDynamicMapKey = false): string {
    if (segment === "$" || segment === "[*]" || /^\[\d+\]$/.test(segment)) {
      return segment;
    }
    if (
      !isDynamicMapKey &&
      SAFE_IDENTIFIER_RE.test(segment) &&
      !looksLikeId(segment) &&
      detectSecretOrPiiKinds(segment).length === 0
    ) {
      return segment;
    }
    if (isDynamicMapKey) return "[*]";
    const h = this.hmacHex(`key:${segment}`);
    let ph = this.dynamicKeyPlaceholders.get(h);
    if (!ph) {
      ph = `[\${CONST_KEY_${this.dynamicKeyPlaceholders.size + 1}}]`;
      this.dynamicKeyPlaceholders.set(h, ph);
    }
    return ph;
  }

  sanitizeJsonPath(segments: string[], dynamicSegmentIndices?: Set<number>): string {
    let out = "$";
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      if (seg === "$") continue;
      if (seg === "[*]" || /^\[\d+\]$/.test(seg)) {
        out += seg;
        continue;
      }
      const clean = this.sanitizePathSegment(seg, dynamicSegmentIndices?.has(i) === true);
      if (clean.startsWith("[")) out += clean;
      else out += `.${clean}`;
    }
    return out;
  }

  /**
   * Path gate for keys read from recorded values (SPEC §5.4). A key is written out only when the
   * recorded runs show it is a field name, or when someone declared it. Any other key may be a
   * person, customer or account, so it becomes `[*]`.
   */
  sanitizeObservedPath(
    segments: string[],
    shape: KeyShape,
    declared: { toolKey?: string; fields?: string[] } = {},
  ): string {
    const catalogArgs = declared.toolKey === undefined ? undefined : this.catalogArgs.get(declared.toolKey);
    const fields = new Set(declared.fields?.flatMap(field => field.toLowerCase().split(/[.[\]]/)));
    const isField = shape.classify(segments);
    let out = "$";
    segments.forEach((segment, i) => {
      if (segment === "[*]" || /^\[\d+\]$/.test(segment)) {
        out += segment;
        return;
      }
      const known = isField[i] || isGenericFieldName(segment) || this.safeLiterals.has(segment) ||
        fields.has(segment.toLowerCase()) || (i === 0 && catalogArgs?.has(segment) === true);
      const clean = this.sanitizePathSegment(segment, !known);
      out += clean.startsWith("[") ? clean : `.${clean}`;
    });
    return out;
  }

  /**
   * Strict Safe-Literal ALLOWLIST (SPEC §5.4):
   * - boolean | null
   * - integer strictly in [-100, 1000]
   * - bare allowlisted CLI flag (isAllowlistedCliFlag === true && !value.includes("="))
   * - value in --mcp-catalog enum for toolKey OR closed static protocol/state vocabulary
   * - explicitly allowlisted in habaki.config.json safeLiterals
   */
  classifyConstant(
    value: unknown,
    argPath: string,
    toolKey: string,
    isAllowlistedCliFlag = false,
  ): { isSafeLiteral: true; literalValue: SafeLiteralValue } | { isSafeLiteral: false; placeholder: string } {
    if (value === null || typeof value === "boolean") {
      return { isSafeLiteral: true, literalValue: value };
    }
    if (typeof value === "number" && Number.isInteger(value) && value >= -100 && value <= 1000) {
      return { isSafeLiteral: true, literalValue: value };
    }
    if (typeof value === "string") {
      if (isAllowlistedCliFlag && !value.includes("=")) {
        return { isSafeLiteral: true, literalValue: value };
      }
      if (CLOSED_SAFE_VOCAB.has(value)) {
        return { isSafeLiteral: true, literalValue: value };
      }
      const catEnums = this.catalogEnums.get(toolKey);
      if (catEnums && catEnums.has(value)) {
        return { isSafeLiteral: true, literalValue: value };
      }
      if (this.safeLiterals.has(value)) {
        return { isSafeLiteral: true, literalValue: value };
      }
    }

    // Parameterize non-safe constant keyed by ephemeral HMAC so reused values share one symbol
    const serialized = typeof value === "string" ? `s:${value}` : `j:${JSON.stringify(value)}`;
    const h = this.hmacHex(serialized);
    const existing = this.constantByHmac.get(h);
    const leafArg = argPath
      .split(/[.:[\]]/)
      .filter(Boolean)
      .pop() ?? "VALUE";
    const safeArgTag = leafArg
      .replace(/[^a-zA-Z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .toUpperCase()
      .slice(0, 20) || "VALUE";

    if (existing) {
      existing.argNames.add(argPath);
      existing.usageCount++;
      return { isSafeLiteral: false, placeholder: existing.placeholder };
    }

    const idx = this.constantByHmac.size + 1;
    const placeholder = `\${CONST_${safeArgTag}_${idx}}`;
    const valueType: "string" | "number" | "object" | "array" = Array.isArray(value)
      ? "array"
      : typeof value === "number"
        ? "number"
        : typeof value === "object"
          ? "object"
          : "string";

    this.constantByHmac.set(h, {
      placeholder,
      argNames: new Set([argPath]),
      valueType,
      usageCount: 1,
    });
    return { isSafeLiteral: false, placeholder };
  }

  getConstantPlaceholders(onlyPlaceholders?: Set<string>): ConstantPlaceholderEntry[] {
    const out: ConstantPlaceholderEntry[] = [];
    for (const entry of this.constantByHmac.values()) {
      if (onlyPlaceholders && !onlyPlaceholders.has(entry.placeholder)) continue;
      out.push({
        placeholder: entry.placeholder,
        argNames: [...entry.argNames].sort(),
        valueType: entry.valueType,
        usageCount: entry.usageCount,
      });
    }
    return out.sort((a, b) => a.placeholder.localeCompare(b.placeholder));
  }
}

/** Private origin lists stay in runtime config. Reports carry only the requirement. */
export function reportPolicy(policy: ToolPolicyEntry): ToolPolicyEntry {
  const { allowedOrigins, ...rest } = policy;
  return allowedOrigins ? { ...rest, requiresAllowedOrigins: true } : rest;
}

/** Shareable baselines and HTML never need per-trace references or literal values,
 * even if a private config allowed them in the detailed local JSON report. */
export function sharedReportField(key: string, value: unknown): unknown {
  if (key === "traceRefs" || key === "quarantinedTraceRefs") return [];
  if (key === "minorityTraceRefs" || key === "traceRef" || key === "literalValue") return undefined;
  return value;
}

export function isRedacted(value: unknown): boolean {
  return typeof value === "string" &&
    /^(?:[<\[]?(?:redacted|masked|filtered|omitted|truncated)[>\]]?|\*{3,})$/i.test(value.trim());
}
