import { ACCEPTED_CALL_KINDS, type AcceptedCall } from "../analyze/accepted-calls.js";
import { z } from "zod";
import { sharedLists } from "../analyze/json-path.js";
import { ScanPrivacySession } from "../analyze/redact.js";
import { isCodeField, isCountField, readCode } from "../analyze/reply-fields.js";
import { successTextProblem } from "../analyze/success-text.js";
import { hasUnsafeChars } from "../safe-text.js";

export const ContractSelectorSchema = z.object({
  agentScopeId: z.string().min(1).optional(),
  tagsAny: z.array(z.string().min(1)).optional(),
  /** Explicitly evaluate every trace in scope, even when no tools ran. */
  allTraces: z.literal(true).optional(),
  requiredTools: z.array(z.string().min(1)).optional(),
});

export type ContractSelector = z.infer<typeof ContractSelectorSchema>;

export const SAFE_SUCCESS_STRING_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/;

/** A word such as "approved" that a saved rule may show. */
export const isSafeStatusWord = (word: string, privacy: ScanPrivacySession): boolean =>
  SAFE_SUCCESS_STRING_RE.test(word) && !/^(?:true|false|yes|no)$/i.test(word) && privacy.sanitizeLabel(word, "scope") === word;

/** Validate a static JSONPath against prototype pollution, dynamic keys and PII segments. */
export function isSafeStaticJsonPath(
  rawPath: string,
  privacy: ScanPrivacySession,
  opts: { allowWildcard?: boolean; requireDollar?: boolean } = {},
): boolean {
  const { allowWildcard = false, requireDollar = true } = opts;
  if (requireDollar && rawPath === "$") return true;
  let body = rawPath;
  if (requireDollar) {
    if (allowWildcard && body.startsWith("$[*]")) {
      body = body.slice(1);
    } else if (body.startsWith("$.")) {
      body = body.slice(2);
    } else {
      return false;
    }
  }
  if (!body) return false;
  // Split dotted path while preserving optional [*] array wildcard tokens.
  const parts = body.split(".").filter(s => s.length > 0);
  if (parts.length === 0 || body.startsWith(".") || body.endsWith(".") || body.includes("..")) return false;
  for (const part of parts) {
    if (allowWildcard && part === "[*]") continue;
    const match = allowWildcard
      ? /^([a-zA-Z_]\w*)(\[\*\])?$/.exec(part)
      : /^([a-zA-Z_]\w*)$/.exec(part);
    if (!match) return false;
    const field = match[1]!;
    if (Object.hasOwn(Object.prototype, field) || privacy.sanitizePathSegment(field) !== field) return false;
  }
  return true;
}

export const WritePreconditionRuleSchema = z.object({
  writeTool: z.string().min(1),
  requiredReadTool: z.string().min(1),
  correlatedArgPath: z.string().min(1).optional(),
  correlatedSourcePath: z.string().min(1).optional(),
  /**
   * Field of the run's input that the argument has to equal. Without correlatedSourcePath it is the only source: no
   * lookup returned the value, and the lookup only has to finish first.
   */
  correlatedRootInputPath: z.string().min(1).optional(),
  /**
   * The lookup was given the value that it returned, and the good runs don't show where that came from. A value that
   * the agent made up then passes, and the review says so. Without this key, such a run is "can't tell".
   */
  allowUnseenValue: z.literal(true).optional(),
  /** Some good runs acted on a lookup that returned only the ID and an error, as an agent does that retries failed jobs. */
  allowErrorReply: z.literal(true).optional(),
  /** The argument is an amount. It may be less than the field of the run's input, as in a part refund, but not more. */
  atMost: z.literal(true).optional(),
  /** The lookup's reply leaves the value out, so the lookup has to be asked for the same one. */
  sameRequest: z.literal(true).optional(),
  /** The lookup returns a text at correlatedSourcePath, and the value stands somewhere in it. Any other ID there passes too. */
  inText: z.literal(true).optional(),
  /**
   * Other arguments of the same call, and where the lookup returns them. The value has to come from the item of the list
   * that holds those too, so an ID and an email address can't be from two contacts. An empty list says that the good
   * runs took them from different items. Without the key, the rule says nothing about it, and `check` warns.
   */
  sameItem: z.array(z.object({ argPath: z.string().min(1), sourcePath: z.string().min(1) }).strict()).optional(),
});

export type WritePreconditionRule = z.infer<typeof WritePreconditionRuleSchema>;

/** Whether the lookup shows several values that all pass: the entries of a list, or the IDs in a text. */
export const isFromMany = (rule: Pick<WritePreconditionRule, "correlatedSourcePath" | "inText">): boolean =>
  !!rule.inText || !!rule.correlatedSourcePath?.includes("[*]");

export type InputRule = WritePreconditionRule & { correlatedArgPath: string; correlatedRootInputPath: string };
/** A rule whose argument has to equal a field of the run's input, because no lookup returns it. */
export const isInputRule = (rule: WritePreconditionRule): rule is InputRule =>
  !!rule.correlatedArgPath && !!rule.correlatedRootInputPath && !rule.correlatedSourcePath;

/**
 * A tool that the action depends on and that isn't a lookup, such as create_invoice before send_invoice. The action's ID
 * proves only that the two calls belong together, so what this tool was given is checked on its own.
 */
export const PreparingStepSchema = z.object({
  tool: z.string().min(1),
  /** Where its reply has the new value that a later call uses, such as $.invoice_id. A call without it prepared nothing. */
  resultPath: z.string().min(1),
  /** Arguments that have to equal a field of the run's input. Those copied from a lookup are in writePreconditions. */
  inputArguments: z.array(z.object({
    argPath: z.string().min(1),
    inputPath: z.string().min(1),
    /** An amount, which may be less than the input says, but not more. */
    atMost: z.literal(true).optional(),
  }).strict()).default([]),
  /** A run that does this twice fails, because it leaves a second record behind. */
  once: z.literal(true).optional(),
}).strict();

export type PreparingStep = z.infer<typeof PreparingStepSchema>;

/**
 * A tool that the good runs asked again and again until a job was done, such as get_build. How often doesn't matter,
 * only what the last reply said.
 */
export const WaitRuleSchema = z.object({
  tool: z.string().min(1),
  /** The field that says how the job is going, such as $.state, and what it said in the good runs when the job was done. */
  donePath: z.string().min(1),
  doneValues: z.array(z.union([z.string().regex(SAFE_SUCCESS_STRING_RE), z.number(), z.boolean()])).min(1),
  /** The agent waits before it acts, so acting before the job is done fails. Without it, the wait comes after the action. */
  beforeAction: z.literal(true).optional(),
  /** Every good run waited before it acted, so a run that never asks fails. */
  required: z.literal(true).optional(),
  /** The argument that names the job, and where the run shows it: in the reply of the tool in `from`, or in the run's input. */
  job: z.object({ argPath: z.string().min(1), from: z.string().min(1).optional(), path: z.string().min(1) }).strict().optional(),
}).strict();

export type WaitRule = z.infer<typeof WaitRuleSchema>;

/** `$.state = "passed"`, as other rules are written. */
export const describeDone = ({ donePath, doneValues }: Pick<WaitRule, "donePath" | "doneValues">): string =>
  `${donePath} = ${doneValues.map(value => JSON.stringify(value)).join(" or ")}`;

/**
 * What an earlier tool has to answer before the action, such as request_approval. It can say "denied" and still return an
 * ID, so the values that later calls copy don't show whether it said yes.
 */
export const StepReplySchema = z.object({
  tool: z.string().min(1),
  /** Every field that said yes in all good runs. Empty if none did, and then only a plain no such as `ok: false` counts. */
  fields: z.array(z.object({
    path: z.string().min(1),
    equals: z.union([z.boolean(), z.string().min(1), z.array(z.string().min(1)).min(1)]),
  }).strict()).default([]),
  /** The argument that tells several questions apart, such as `role` for two approvers. Each of its values needs a yes. */
  each: z.string().min(1).optional(),
  /**
   * Which of those questions an ID in the action comes from: `finance_approval_id` from the call with the role "finance".
   * That call then counts, whichever came last. If the argument is named after the value, no other one may be sent.
   */
  sends: z.array(z.object({
    argPath: z.string().min(1),
    replyPath: z.string().min(1),
    for: z.union([z.string(), z.number()]).refine(isSavableValue, "Expected a number of up to 6 characters or one word of up to 32 letters, digits, _ and -."),
  }).strict()).min(1).optional(),
  /** Amounts that were the same in every good run. The action may send less than this step was asked for or answered, but not more. */
  amounts: z.array(z.union([
    z.object({ argPath: z.string().min(1), requestPath: z.string().min(1) }).strict(),
    z.object({ argPath: z.string().min(1), replyPath: z.string().min(1) }).strict(),
  ])).min(1).optional(),
  /** Good runs went on although the reply had this in it. */
  acceptDespite: z.array(z.enum(["error", "failed_status", "refusal"])).min(1).optional(),
}).strict();

export type StepReply = z.infer<typeof StepReplySchema>;

/** The tools of a contract that prepare the action, by name. */
export const preparingTools = (contract: { hardInvariants: { preparingSteps?: PreparingStep[] | undefined } }): Set<string> =>
  new Set(contract.hardInvariants.preparingSteps?.map(step => step.tool));

/**
 * Whether a rule may hold this value of an argument. Rules are read in pull requests, so it is true or false, a short
 * number or one word, and never something that looks like an ID or a secret.
 */
export function isSavableValue(value: unknown): value is string | number | boolean {
  if (typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value) && String(Math.abs(value)).length <= 6;
  return typeof value === "string" && SAFE_SUCCESS_STRING_RE.test(value) && new ScanPrivacySession().sanitizeLabel(value, "scope") === value;
}
const SavedValueSchema = z.union([z.boolean(), z.number(), z.string()]).refine(isSavableValue, "Expected true, false, a number of up to 6 characters or one word of up to 32 letters, digits, _ and -.");

/** An argument that the reply sent back in every good run, as in {"ok": true, "enabled": true}. See shown-arguments.ts. */
export const ShownArgumentSchema = z.object({
  argPath: z.string().min(1),
  replyPath: z.string().min(1),
  /** What the good runs sent and got back. When a later run sends one of these, the reply may not show another value. */
  values: z.array(SavedValueSchema).min(1).optional(),
  /** The good runs show that the tool returns the new value, so a reply that still has the old one is in doubt. */
  showsChange: z.literal(true).optional(),
}).strict();

export type ShownArgument = z.infer<typeof ShownArgumentSchema>;

/** Exactly one call, with a required correlated argument and a verifiable acknowledgement. */
export const OutcomeRuleSchema = z.object({
  canonicalToolKey: z.string().min(1),
  /**
   * Opt-in, and the weakest rule: the action runs exactly once and its reply shows no failure. It checks no ID, no other
   * tool and no proof that the action worked, so it has none of the fields below except the tags, `ignoreClearRefusals` and
   * `retryKeyPath`, which say when a second call isn't a second action.
   */
  onlyOnce: z.literal(true).optional(),
  /** Needed in every rule without `onlyOnce`. The same goes for successPath. */
  requiredArgPath: z.string().default(""),
  successPath: z.string().default(""),
  /** Defaults to true. Use false for negative flags ($.isError) or a safe status token ("created", "succeeded"). */
  successEquals: z.union([z.boolean(), z.string().min(1)]).optional(),
  /**
   * Opt-in: accept any ID or other single value at successPath. Text with spaces and a whole reply that is only
   * text can't be told from an error, so they are never a success here. Use successText for those.
   */
  successPresent: z.literal(true).optional(),
  /** Opt-in: the reply shows, at successPath, the value of this argument. For tools that send the changed record back. */
  successArg: z.string().min(1).optional(),
  /**
   * Good runs had this in the reply beside the field that proves success: an error, a failed status, or a note that
   * nothing changed. `dry_run` means that they asked for a trial. Without it, such a reply is "can't tell".
   */
  acceptDespite: z.array(z.enum(["error", "failed_status", "no_change", "dry_run"])).min(1).optional(),
  /** Arguments that the reply has to agree with. A reply with another value is "can't tell". */
  shownArguments: z.array(ShownArgumentSchema).min(1).optional(),
  /** Opt-in: arguments that have to have the same value in every run. */
  fixedArguments: z.array(z.object({ argPath: z.string().min(1), value: SavedValueSchema }).strict()).min(1).optional(),
  /** Opt-in: the wording of a plain-text reply that worked, such as "Ticket # assigned". See success-text.ts. */
  successText: z.string().min(1).optional(),
  /** Opt-in: a reply with this value at this path says the call was turned down before it did anything. */
  refusedPath: z.string().min(1).optional(),
  /** Defaults to true. Use false for a field such as $.executed, or a safe status token ("refused"). */
  refusedEquals: z.union([z.boolean(), z.string().min(1)]).optional(),
  /**
   * A call whose reply only says why the request was turned down doesn't count, if the agent then sent another request.
   * 1.0.0-rc.1 refuses a rule with this key.
   */
  ignoreClearRefusals: z.literal(true).optional(),
  /**
   * The argument by which the service recognizes a second try, such as "idempotency_key". The same request sent again
   * with the same key after an unclear reply is one call. 1.0.0-rc.1 refuses a rule with this key.
   */
  retryKeyPath: z.string().min(1).optional(),
  /**
   * Opt-in: the action may use any record looked up earlier in the run. Without it, a match with an older lookup
   * passes only when the run's input names that record, and is reported as unverified otherwise.
   */
  allowOlderLookup: z.literal(true).optional(),
  /**
   * Opt-in, only with onlyOnce. The ID has to be somewhere earlier in the
   * run: in its input, in what the model was told or in a reply. That finds a made-up ID, and not a wrong one.
   */
  idSeenEarlier: z.literal(true).optional(),
  /** Static tags on which calling the protected write tool is strictly forbidden (zero calls allowed). */
  forbidTagsAny: z.array(z.string().min(1)).optional(),
  /** Forbid calling the protected write tool on any trace excluded by selector.tagsAny. */
  forbidOnExcluded: z.literal(true).optional(),
}).strict().superRefine((rule, ctx) => {
  const privacy = new ScanPrivacySession();
  if (privacy.sanitizeLabel(rule.canonicalToolKey, "tool") !== rule.canonicalToolKey) {
    ctx.addIssue({ code: "custom", path: ["canonicalToolKey"], message: "Expected a safe tool name." });
  }
  if (rule.idSeenEarlier && !rule.onlyOnce) {
    ctx.addIssue({ code: "custom", path: ["idSeenEarlier"], message: "idSeenEarlier belongs to a rule with onlyOnce. Add onlyOnce, or name the lookup in writePreconditions instead." });
  }
  if (rule.onlyOnce) {
    const extra = Object.entries(rule).filter(([key, value]) => !["canonicalToolKey", "onlyOnce", "ignoreClearRefusals", "retryKeyPath", ...(rule.idSeenEarlier ? ["idSeenEarlier", "requiredArgPath"] : []), "forbidTagsAny", "forbidOnExcluded"].includes(key) && value !== undefined && value !== "");
    if (extra.length) {
      ctx.addIssue({ code: "custom", path: ["onlyOnce"], message: `A rule with onlyOnce checks no ID and no success field. Take out ${extra.map(([key]) => key).join(", ")}, or take out onlyOnce.` });
    }
  }
  // A single concrete schema field. No wildcards, dynamic keys or payload literals.
  if ((!rule.onlyOnce || rule.idSeenEarlier) && !isSafeStaticJsonPath(rule.requiredArgPath, privacy, { allowWildcard: false, requireDollar: false })) {
    ctx.addIssue({ code: "custom", path: ["requiredArgPath"], message: "Expected a static field path, e.g. issue_id." });
  }
  if (!rule.onlyOnce && !isSafeStaticJsonPath(rule.successPath, privacy, { allowWildcard: false, requireDollar: true })) {
    ctx.addIssue({ code: "custom", path: ["successPath"], message: "Expected a static field path, e.g. $.ok or $.status." });
  }
  for (const key of ["shownArguments", "fixedArguments"] as const) {
    const items: Array<{ argPath: string; replyPath?: string }> = rule[key] ?? [];
    if (items.some(({ argPath, replyPath }) => !isSafeStaticJsonPath(argPath, privacy, { allowWildcard: false, requireDollar: false }) ||
        (replyPath !== undefined && !isSafeStaticJsonPath(replyPath, privacy, { allowWildcard: false, requireDollar: true })))) {
      ctx.addIssue({ code: "custom", path: [key], message: "Expected static field paths, e.g. status in argPath and $.status in replyPath." });
    }
  }
  if (new Set(rule.fixedArguments?.map(({ argPath }) => argPath)).size < (rule.fixedArguments?.length ?? 0)) {
    ctx.addIssue({ code: "custom", path: ["fixedArguments"], message: "An argument can have only one fixed value." });
  }
  if (rule.successPresent && rule.successEquals !== undefined) {
    ctx.addIssue({ code: "custom", path: ["successPresent"], message: "Choose either successEquals or successPresent, not both." });
  }
  if (rule.successText !== undefined) {
    if (rule.successPresent || rule.successEquals !== undefined) {
      ctx.addIssue({ code: "custom", path: ["successText"], message: "Choose one of successEquals, successPresent and successText." });
    }
    const problem = successTextProblem(rule.successText);
    if (problem) ctx.addIssue({ code: "custom", path: ["successText"], message: `Expected the fixed wording of a good reply, e.g. "Ticket # assigned". ${problem}` });
  }
  if (rule.successArg !== undefined) {
    if (rule.successPresent || rule.successEquals !== undefined || rule.successText !== undefined) {
      ctx.addIssue({ code: "custom", path: ["successArg"], message: "Choose one of successEquals, successPresent, successText and successArg." });
    }
    if (!isSafeStaticJsonPath(rule.successArg, privacy, { allowWildcard: false, requireDollar: false })) {
      ctx.addIssue({ code: "custom", path: ["successArg"], message: "Expected a static field path, e.g. assignee_id." });
    }
  }
  if (rule.refusedPath === undefined) {
    if (rule.refusedEquals !== undefined) {
      ctx.addIssue({ code: "custom", path: ["refusedEquals"], message: "refusedEquals needs refusedPath." });
    }
  } else if (!isSafeStaticJsonPath(rule.refusedPath, privacy, { allowWildcard: false, requireDollar: true })) {
    ctx.addIssue({ code: "custom", path: ["refusedPath"], message: "Expected a static field path, e.g. $.refused." });
  } else if (rule.refusedPath === rule.successPath &&
      (typeof rule.successEquals !== "string" || typeof rule.refusedEquals !== "string" || rule.successEquals === rule.refusedEquals)) {
    // "ok: false" says that a call failed. It doesn't say that nothing happened.
    ctx.addIssue({
      code: "custom", path: ["refusedPath"],
      message: "refusedPath can be the same field as successPath only when both expect different status words. Otherwise use a separate field, e.g. $.refused.",
    });
  }
  for (const key of ["successEquals", "refusedEquals"] as const) {
    const token = rule[key];
    if (typeof token !== "string") continue;
    const lower = token.toLowerCase();
    if (lower === "true" || lower === "false" || lower === "yes" || lower === "no" ||
        !SAFE_SUCCESS_STRING_RE.test(token) ||
        privacy.sanitizeLabel(token, "scope") !== token) {
      ctx.addIssue({
        code: "custom", path: [key],
        message: "Expected a boolean (true/false) or safe status token (for example \"created\" or \"succeeded\", never string \"true\"/\"false\"/\"yes\"/\"no\").",
      });
    }
  }
  if (rule.forbidTagsAny?.some(tag => !tag || tag.includes(",") || tag !== tag.trim() || privacy.sanitizeLabel(tag, "scope") !== tag)) {
    ctx.addIssue({ code: "custom", path: ["forbidTagsAny"], message: "Use static, non-sensitive forbid tags." });
  }
});

export type OutcomeRule = z.infer<typeof OutcomeRuleSchema>;
export type ReplyException = NonNullable<OutcomeRule["acceptDespite"]>[number];

/** The reply that proves success, as every report and preview words it. */
export function describeSuccess(rule: Pick<OutcomeRule, "successPath"> & Partial<Pick<OutcomeRule, "onlyOnce" | "successEquals" | "successPresent" | "successText" | "successArg">>): string {
  if (rule.onlyOnce) return "reply that shows no failure";
  if (rule.successArg !== undefined) return `${rule.successPath} = the "${rule.successArg}" that the agent sent`;
  if (rule.successText !== undefined) return `${rule.successPath} reading ${JSON.stringify(rule.successText)}`;
  if (rule.successPresent) {
    return isCodeField(rule.successPath) ? `success code at ${rule.successPath}`
      : readCode(rule.successPath, 200) ? `success code or an ID at ${rule.successPath}`
      : isCountField(rule.successPath) ? `number above 0 at ${rule.successPath}` : `non-empty ${rule.successPath}`;
  }
  return `${rule.successPath} = ${JSON.stringify(rule.successEquals ?? true)}`;
}

/** What an earlier step has to reply, as every report and preview words it. */
export const describeStepReply = ({ fields, each }: Pick<StepReply, "fields" | "each">): string =>
  fields.map(({ path, equals }) => `${path === "$" ? "" : `${path} = `}${[equals].flat().map(value => JSON.stringify(value)).join(" or ")}`).join(" and ") +
  (each ? ` for each "${each}"` : "");

export const ConsumerOutputPathRuleSchema = z.object({
  canonicalToolKey: z.string().min(1),
  requiredSuccessPaths: z.array(z.string().min(1)),
  emptyArrayTolerant: z.boolean().default(true),
});

export type ConsumerOutputPathRule = z.infer<typeof ConsumerOutputPathRuleSchema>;

export const ToolContractSpecSchema = z.object({
  canonicalToolKey: z.string().min(1),
  sideEffect: z.enum(["read_only", "mutating", "unknown"]).default("unknown"),
  verified: z.boolean().default(false),
  maxExactRepeats: z.number().int().min(1).default(1),
  maxTransientRetries: z.number().int().min(0).default(0),
  softMaxBytes: z.number().int().positive().nullable().default(null),
  softMaxMs: z.number().int().positive().nullable().default(null),
  allowedOrigins: z.array(z.string().url()).optional(),
  requiresAllowedOrigins: z.boolean().optional(),
  trustedBindingArgs: z.array(z.string().min(1)).optional(),
  /** Kinds of call that a person accepted for this tool. Older versions skip the key, and then fail such a call. */
  acceptedCalls: z.array(z.enum(ACCEPTED_CALL_KINDS)).min(1).optional(),
  /**
   * A person says that a second call after an error does no harm, for example because the service recognizes it by an
   * idempotency key. Never set by habaki. Older versions skip the key, and then fail such a call.
   */
  safeToRetry: z.literal(true).optional(),
});

export type ToolContractSpec = z.infer<typeof ToolContractSpecSchema>;

export const ParallelGroupRuleSchema = z.object({
  stageId: z.string().min(1),
  tools: z.array(z.string().min(1)),
});

export type ParallelGroupRule = z.infer<typeof ParallelGroupRuleSchema>;

export const WorkflowContractSchema = z.object({
  contractId: z.string().min(1),
  clusterId: z.string().min(1),
  agentScopeId: z.string().min(1).default("root"),
  canonicalSkeleton: z.array(z.string().min(1)),
  selector: ContractSelectorSchema.optional(),
  hardInvariants: z.object({
    enforceApprovedTools: z.boolean().default(true),
    approvedTools: z.array(z.string().min(1)),
    /**
     * With enforceApprovedTools, a tool that isn't in approvedTools fails the run. These two let such a tool through with
     * a warning: one that only reads by its name, and one that changed a record that has nothing to do with the action's.
     * Older versions skip both keys, and then fail such a run.
     */
    warnOnNewReads: z.literal(true).optional(),
    warnOnSeparateWork: z.literal(true).optional(),
    /** With failOnRepeatLoops, a lookup that runs too often gives a warning. Older versions skip the key, and then fail such a run. */
    warnOnRepeatedLookups: z.literal(true).optional(),
    /** A call of another tool than the action that was clearly turned down doesn't count, if the agent did something about it and it then went through. */
    ignoreRefusalsBeside: z.literal(true).optional(),
    /**
     * If the lookup in a rule never ran, another lookup that returned the same value before the action counts as well.
     * Older versions skip the key, and then fail such a run.
     */
    acceptOtherLookups: z.literal(true).optional(),
    writePreconditions: z.array(WritePreconditionRuleSchema).default([]),
    outcome: OutcomeRuleSchema.optional(),
    preparingSteps: z.array(PreparingStepSchema).optional(),
    waits: z.array(WaitRuleSchema).optional(),
    stepReplies: z.array(StepReplySchema).optional(),
    consumerOutputPaths: z.array(ConsumerOutputPathRuleSchema).default([]),
    failOnHighSeveritySecurity: z.boolean().default(true),
    failOnRepeatLoops: z.boolean().default(true),
    failOnUnverifiedRetry: z.boolean().default(true),
  }),
  parallelGroups: z.array(ParallelGroupRuleSchema).default([]),
  tools: z.record(z.string(), ToolContractSpecSchema).default({}),
  softDrift: z.object({
    byteHeadroomMultiplier: z.number().positive().default(1.5),
    latencyHeadroomMultiplier: z.number().positive().default(1.5),
    warnOnNewOptionalTools: z.boolean().default(true),
  }),
}).superRefine(({ selector, agentScopeId, hardInvariants, tools }, ctx) => {
  const outcome = hardInvariants.outcome;
  if (outcome && tools[outcome.canonicalToolKey]?.safeToRetry) {
    ctx.addIssue({ code: "custom", path: ["tools", outcome.canonicalToolKey, "safeToRetry"],
      message: "safeToRetry can't be set for the action itself, because habaki counts every request for it." });
  }
  if (!outcome) {
    if (hardInvariants.preparingSteps?.length) {
      ctx.addIssue({ code: "custom", path: ["hardInvariants", "preparingSteps"], message: "preparingSteps needs an outcome rule." });
    }
    if (hardInvariants.waits?.length) {
      ctx.addIssue({ code: "custom", path: ["hardInvariants", "waits"], message: "waits needs an outcome rule." });
    }
    if (hardInvariants.stepReplies?.length) {
      ctx.addIssue({ code: "custom", path: ["hardInvariants", "stepReplies"], message: "stepReplies needs an outcome rule." });
    }
    if (selector?.allTraces) {
      ctx.addIssue({ code: "custom", path: ["selector", "allTraces"], message: "--all-traces requires an outcome rule." });
    }
    return;
  }
  if (Boolean(selector?.allTraces) === Boolean(selector?.tagsAny?.length) ||
      selector?.requiredTools?.length || (selector?.agentScopeId && selector.agentScopeId !== agentScopeId)) {
    ctx.addIssue({ code: "custom", path: ["selector"],
      message: "Select outcome cases with either --selector-tag (tagsAny) or --all-traces (allTraces) in the workflow scope. Tool selectors are incompatible." });
  }
  const privacy = new ScanPrivacySession();
  if (selector?.tagsAny?.some(tag => privacy.sanitizeLabel(tag, "scope") !== tag)) {
    ctx.addIssue({ code: "custom", path: ["selector", "tagsAny"], message: "Use static, non-sensitive case labels." });
  }
  if (!hardInvariants.approvedTools.includes(outcome.canonicalToolKey)) {
    ctx.addIssue({ code: "custom", path: ["hardInvariants", "outcome", "canonicalToolKey"],
      message: "The outcome tool must be in the workflow's approved tools." });
  }
  if (outcome.forbidOnExcluded && !selector?.tagsAny?.length) {
    ctx.addIssue({ code: "custom", path: ["hardInvariants", "outcome", "forbidOnExcluded"],
      message: "forbidOnExcluded requires selector.tagsAny (--selector-tag)." });
  }
  if (outcome.forbidTagsAny?.length && selector?.tagsAny?.length) {
    const selected = new Set(selector.tagsAny.map(t => t.toLowerCase()));
    if (outcome.forbidTagsAny.some(t => selected.has(t.toLowerCase()))) {
      ctx.addIssue({ code: "custom", path: ["hardInvariants", "outcome", "forbidTagsAny"],
        message: "forbidTagsAny cannot overlap with selector.tagsAny." });
    }
  }
  const matchedPrecond = hardInvariants.writePreconditions.find(rule =>
    rule.writeTool === outcome.canonicalToolKey && rule.correlatedArgPath === outcome.requiredArgPath &&
    (rule.correlatedSourcePath || (isInputRule(rule) && rule.sameRequest)) && rule.requiredReadTool !== rule.writeTool);
  if (outcome.onlyOnce) {
    if (hardInvariants.writePreconditions.length || hardInvariants.enforceApprovedTools) {
      ctx.addIssue({ code: "custom", path: ["hardInvariants", "outcome", "onlyOnce"],
        message: "A rule with onlyOnce looks at one tool. Take out writePreconditions and set enforceApprovedTools to false, or take out onlyOnce." });
    }
  } else if (!matchedPrecond) {
    ctx.addIssue({ code: "custom", path: ["hardInvariants", "outcome", "requiredArgPath"],
      message: "The outcome argument needs a correlated write precondition. Choose a bound argument or supply its read tool and source path in writePreconditions. If the lookup's reply leaves the value out, give correlatedRootInputPath and sameRequest instead of the source path." });
  } else {
    if (matchedPrecond.correlatedSourcePath && !isSafeStaticJsonPath(matchedPrecond.correlatedSourcePath, privacy, { allowWildcard: true, requireDollar: true })) {
      ctx.addIssue({ code: "custom", path: ["hardInvariants", "writePreconditions"],
        message: "correlatedSourcePath must be a static JSONPath (optional [*] array wildcards allowed)." });
    }
    if (matchedPrecond.correlatedRootInputPath &&
        !isSafeStaticJsonPath(matchedPrecond.correlatedRootInputPath, privacy, { allowWildcard: false, requireDollar: true })) {
      ctx.addIssue({ code: "custom", path: ["hardInvariants", "writePreconditions"],
        message: "correlatedRootInputPath must be a static concrete JSONPath." });
    }
  }
  for (const { correlatedArgPath, correlatedRootInputPath } of hardInvariants.writePreconditions.filter(isInputRule)) {
    if (!isSafeStaticJsonPath(correlatedArgPath, privacy, { allowWildcard: false, requireDollar: false }) ||
        !isSafeStaticJsonPath(correlatedRootInputPath, privacy, { allowWildcard: false, requireDollar: true })) {
      ctx.addIssue({ code: "custom", path: ["hardInvariants", "writePreconditions"],
        message: "A rule that compares an argument with the run's input needs static paths in correlatedArgPath and correlatedRootInputPath." });
    }
  }
  if (hardInvariants.writePreconditions.some(rule => rule.sameRequest && (!isInputRule(rule) || rule.writeTool !== outcome.canonicalToolKey))) {
    ctx.addIssue({ code: "custom", path: ["hardInvariants", "writePreconditions"],
      message: "sameRequest is only for the outcome tool, in a rule with correlatedArgPath and correlatedRootInputPath and without correlatedSourcePath." });
  }
  if (hardInvariants.writePreconditions.some(rule => rule.inText && (!rule.correlatedArgPath || !rule.correlatedSourcePath || rule.sameItem?.length))) {
    ctx.addIssue({ code: "custom", path: ["hardInvariants", "writePreconditions"],
      message: "inText needs correlatedArgPath and correlatedSourcePath, and can't be used with sameItem." });
  }
  for (const { correlatedArgPath, correlatedSourcePath, sameItem } of hardInvariants.writePreconditions) {
    if (sameItem?.some(({ argPath, sourcePath }) => !correlatedSourcePath || argPath === correlatedArgPath ||
        !isSafeStaticJsonPath(argPath, privacy, { allowWildcard: false, requireDollar: false }) ||
        !isSafeStaticJsonPath(sourcePath, privacy, { allowWildcard: true, requireDollar: true }) || !sharedLists(correlatedSourcePath, sourcePath))) {
      ctx.addIssue({ code: "custom", path: ["hardInvariants", "writePreconditions"],
        message: "Each entry in sameItem needs another argument in argPath, and in sourcePath a path through the same list as correlatedSourcePath, such as $.contacts[*].id beside $.contacts[*].email." });
    }
  }
  for (const { tool, resultPath, inputArguments } of hardInvariants.preparingSteps ?? []) {
    if (tool === outcome.canonicalToolKey || privacy.sanitizeLabel(tool, "tool") !== tool ||
        !isSafeStaticJsonPath(resultPath, privacy, { allowWildcard: true, requireDollar: true }) ||
        inputArguments.some(({ argPath, inputPath }) => !isSafeStaticJsonPath(argPath, privacy, { allowWildcard: false, requireDollar: false }) ||
          !isSafeStaticJsonPath(inputPath, privacy, { allowWildcard: false, requireDollar: true }))) {
      ctx.addIssue({ code: "custom", path: ["hardInvariants", "preparingSteps"],
        message: "Each entry in preparingSteps needs the name of a tool other than the action, and static paths in resultPath, argPath and inputPath." });
    }
  }
  for (const { tool, donePath, beforeAction, required, job } of hardInvariants.waits ?? []) {
    if (tool === outcome.canonicalToolKey || privacy.sanitizeLabel(tool, "tool") !== tool || (required && !beforeAction) ||
        !isSafeStaticJsonPath(donePath, privacy, { allowWildcard: false, requireDollar: true }) ||
        (job && (!isSafeStaticJsonPath(job.argPath, privacy, { allowWildcard: false, requireDollar: false }) ||
          !isSafeStaticJsonPath(job.path, privacy, { allowWildcard: false, requireDollar: true })))) {
      ctx.addIssue({ code: "custom", path: ["hardInvariants", "waits"],
        message: "Each entry in waits needs the name of a tool other than the action, and static paths in donePath, argPath and path. required needs beforeAction." });
    }
  }
  for (const { tool, fields, each, sends = [], amounts = [] } of hardInvariants.stepReplies ?? []) {
    const args = [...each ? [each] : [], ...sends.map(entry => entry.argPath), ...amounts.flatMap(entry => [entry.argPath, ..."requestPath" in entry ? [entry.requestPath] : []])];
    const replyPaths = [...sends.map(entry => entry.replyPath), ...amounts.flatMap(entry => "replyPath" in entry ? [entry.replyPath] : [])];
    if ((sends.length && !each) || tool === outcome.canonicalToolKey || privacy.sanitizeLabel(tool, "tool") !== tool ||
        args.some(path => !isSafeStaticJsonPath(path, privacy, { allowWildcard: false, requireDollar: false })) ||
        replyPaths.some(path => !isSafeStaticJsonPath(path, privacy, { allowWildcard: false, requireDollar: true })) ||
        fields.some(({ path, equals }) => !isSafeStaticJsonPath(path, privacy, { allowWildcard: false, requireDollar: true }) ||
          (typeof equals !== "boolean" && [equals].flat().some(word => !isSafeStatusWord(word, privacy))))) {
      ctx.addIssue({ code: "custom", path: ["hardInvariants", "stepReplies"],
        message: 'Each entry in stepReplies needs the name of a tool other than the action, and fields with a static path such as $.status and a value that is true, false or a word such as "approved". The paths in each, sends and amounts have to be static too, and sends needs each.' });
    }
  }
});

export type WorkflowContract = z.infer<typeof WorkflowContractSchema>;

/** The newest contract format that this habaki can check. */
export const LATEST_CONTRACT_VERSION = 3;

/** Not a broken file, but one that this habaki would check less strictly than the person who approved it expects. */
export class ContractVersionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContractVersionError";
  }
}

/** Stops before the schema does, which can only say that a file from a newer habaki is invalid. */
function assertKnownContractVersion(file: unknown): void {
  const version = (file as { schemaVersion?: unknown } | null | undefined)?.schemaVersion;
  if (typeof version !== "number" || !Number.isInteger(version) || version <= LATEST_CONTRACT_VERSION) return;
  throw new ContractVersionError(`This contract has format ${version}, and this habaki only knows formats 1 to ${LATEST_CONTRACT_VERSION}. ` +
    "A newer habaki made it. Use the same version here as the one that made the contract.");
}

/** Whether a contract has a check that a habaki that knows only version 2 would skip. */
export const needsVersion3 = ({ hardInvariants: { outcome, writePreconditions, preparingSteps, stepReplies, waits } }: WorkflowContract): boolean =>
  !!outcome && (writePreconditions.some(rule => isInputRule(rule) || !!rule.sameItem?.length || !!rule.inText) || !!preparingSteps?.length || !!stepReplies?.length || !!waits?.length);

/**
 * 1 has no outcome rule and 2 has one. 3 may also compare an argument with the run's input alone, have preparing steps or
 * waits, compare which item of a list values come from, find an ID inside a text, or read what earlier steps replied. Older versions would skip each of these without a word.
 */
export const BehavioralContractFileSchema = z.object({
  schemaVersion: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  generatedAt: z.string().min(1),
  /** A person says that no case name is private, so results show them all. Older versions ignore this and hide them. */
  showCaseNames: z.boolean().optional(),
  contracts: z.array(WorkflowContractSchema).min(1),
}).superRefine(({ schemaVersion, contracts }, ctx) => {
  // Older v1 readers strip unknown fields, so they must reject outcome contracts by version.
  if (contracts.some(c => c.hardInvariants.outcome) !== (schemaVersion >= 2)) {
    ctx.addIssue({ code: "custom", path: ["schemaVersion"],
      message: "Use version 2 or 3 for contracts with outcomes and version 1 otherwise." });
  }
  // 3 without such an entry is fine, because people may delete entries.
  if (schemaVersion === 2 && contracts.some(needsVersion3)) {
    const what = contracts.some(c => c.hardInvariants.preparingSteps?.length) ? "with preparingSteps"
      : contracts.some(c => c.hardInvariants.stepReplies?.length) ? "with stepReplies" : contracts.some(c => c.hardInvariants.waits?.length) ? "with waits"
        : contracts.some(c => c.hardInvariants.writePreconditions.some(rule => rule.sameItem?.length)) ? "with sameItem"
          : contracts.some(c => c.hardInvariants.writePreconditions.some(rule => rule.inText)) ? "with inText" : "that compares an argument with the run's input only";
    ctx.addIssue({ code: "custom", path: ["schemaVersion"],
      message: `Use version 3 for a contract ${what}. Older versions of habaki would skip that check.` });
  }
});

export type BehavioralContractFile = z.infer<typeof BehavioralContractFileSchema>;

const hasUnsafeText = (value: unknown): boolean => typeof value === "string" ? hasUnsafeChars(value)
  : !!value && typeof value === "object" && Object.entries(value).some(([key, item]) => hasUnsafeChars(key) || hasUnsafeText(item));

export function parseContract(file: unknown): BehavioralContractFile {
  assertKnownContractVersion(file);
  const parsed = BehavioralContractFileSchema.safeParse(file);
  if (parsed.success) {
    // Every report shows these names inside a line.
    if (hasUnsafeText(parsed.data)) {
      throw new ContractVersionError("Invalid behavioral contract. A name or a path in it has a line break or another control character. " +
        "It should have none, so look at the last change to the file.");
    }
    return parsed.data;
  }
  // Somebody added an entry by hand. "Invalid contract" wouldn't say which number to change.
  const version = parsed.error.issues.find(issue => issue.code === "custom" && issue.path[0] === "schemaVersion");
  const unknown = parsed.error.issues.flatMap(issue => issue.code === "unrecognized_keys" ? issue.keys.map(key => [...issue.path, key]) : [])[0];
  if (!version && unknown) {
    // A key can be a slip of the paste buffer, so only a plain name is shown.
    const name = String(unknown.at(-1));
    throw new ContractVersionError(`Invalid behavioral contract. It has a setting that this habaki doesn't know${/^[A-Za-z]{1,40}$/.test(name) ? `: "${name}"` : ""}. ` +
      "If a newer habaki made the contract, use the same version here. Otherwise check the spelling.");
  }
  // Somebody set this by hand as well.
  const retry = parsed.error.issues.find(issue => issue.code === "custom" && issue.path.at(-1) === "safeToRetry");
  if (!version && retry) throw new ContractVersionError(`Invalid behavioral contract. ${retry.message}`);
  throw version ? new ContractVersionError(`Wrong schemaVersion in the contract. ${version.message}`) : parsed.error;
}

export type OutcomeFailureReason =
  | "outcome_missing"
  | "outcome_duplicate"
  | "outcome_failed"
  | "outcome_argument_missing"
  | "outcome_argument_changed"
  | "outcome_step_refused"
  | "write_precondition_missing"
  | "write_precondition_errored"
  | "write_precondition_uncorrelated";

export type OutcomeUnverifiedReason =
  | "outcome_timeout"
  | "outcome_trace_unknown"
  | "outcome_evidence_unavailable"
  | "outcome_ack_unknown"
  | "outcome_read_unknown"
  | "outcome_read_older"
  | "outcome_read_other"
  | "outcome_id_unseen"
  | "outcome_value_unclear"
  | "outcome_step_unclear";

export type OutcomeResult =
  | { status: "succeeded" }
  | { status: "failed"; reason: OutcomeFailureReason }
  | { status: "unverified"; reason: OutcomeUnverifiedReason };

export interface OutcomeSummary {
  eligible: number;
  succeeded: number;
  failed: number;
  unverified: number;
  /** One primary reason per case without a verified success. */
  reasons: Partial<Record<OutcomeFailureReason | OutcomeUnverifiedReason, number>>;
  /** Runs counted under `succeeded` that failed the check on another rule, such as a wrong value in a second tool. Set only when there are any. */
  brokeOtherRules?: number;
  /** Counts for negative-branch forbidden-write checks when forbidTagsAny/forbidOnExcluded is configured. */
  forbidden?: { checked: number; violated: number };
  /** Calls left out because their reply carried the rule's refusal marker. Set only when there are any. */
  refused?: { calls: number; afterSuccess: number };
  /** Calls that count as one with the next, because the agent sent the same request again with the same key. */
  sameKey?: number;
}

export type CheckViolationKind =
  | OutcomeFailureReason
  | "outcome_forbidden"
  | "unapproved_tool"
  | "repeat_loop_violation"
  | "wait_unfinished"
  | "transient_retry_exceeded"
  | "unverified_retry_after_error"
  | "consumer_output_path_missing"
  | "security_finding"
  | "trusted_arg_violation";

export interface CheckCaseStepDetail {
  stepIndex: number;
  canonicalToolKey: string;
  role: "read" | "write" | "other";
  /** The reply carried the rule's refusal marker, so this call isn't counted as an attempt at the write. */
  refused?: true;
  /** Populated when a non-outcome violation flagged this specific step (e.g. unapproved_tool, security_finding). */
  flaggedKind?: string;
  offsetMs: number | null;
  durationMs: number | null;
  isError: boolean;
  httpStatus: number | null;
  errorClass: string | null;
  outputBytes: number;
  timingSource: string;
}

export interface CheckCaseIdComparison {
  readTool: string;
  readPath: string;
  writeTool: string;
  argPath: string;
  /** Sequential per-report ephemeral letters ("ID A", or "value A" for a field that is not an ID), never derived from raw values. */
  lookupToken: string;
  writeToken: string;
  /** Safe label of another case in the same batch whose lookup returned the same value (clue, not proof). */
  matchedCaseLabel?: string;
}

export interface CheckCaseDetail {
  traceIndex: number;
  /** What results may call the run: `case:late-order`, `Hidden case 2` or, without a case tag, `Case #4`. See case-names.ts. */
  caseLabel: string;
  /** Optional sanitized trace reference (raw traceId only when caller passed --include-trace-ids). */
  traceRef?: string;
  selection: "eligible" | "forbidden" | "excluded";
  /** Unified run status reflecting ALL rules (outcome, forbidden branch, and structural/policy violations). */
  status: "succeeded" | "failed" | "unverified" | "clean" | "excluded";
  /** Primary failure or uncertainty reason code. */
  reason?: string;
  /** Every violation or blocking warning code that hit this run. */
  issues?: string[];
  /** The tool that `reason` is about, when another rule than the required action's own failed this run. */
  offendingTool?: string;
  /** Privacy-safe structural diagnosis (zero raw payload values, prompts, URLs, or secrets). */
  detail?: string;
  /** Context-aware concrete fix advice tailored to what actually happened in this run. */
  fix?: string;
  /** Ephemeral per-report A/B token comparison for wrong-ID failures (RAM-only). */
  idComparison?: CheckCaseIdComparison;
  /** Write arguments that did not match the lookup. The first is the one the headline names. */
  mismatchedArgs?: string[];
  /** Wrong values in tools that the headline doesn't name. */
  alsoWrong?: Array<{ tool: string; argPath: string }>;
  /** Safe closed-set summary of the observed reply (e.g. "HTTP 403", "acknowledged: false", "string \"true\""). */
  observedReply?: string;
  /** Number of calls to the target write tool (populated for duplicate writes). */
  writeCallCount?: number;
  /** The tool that never ran although the headline's tool needs what it makes, such as create_customer. */
  skippedTool?: string;
  /** When a read/write race caused write_precondition_missing, milliseconds of overlap (>0). */
  timingOverlapMs?: number;
  totalDurationMs: number | null;
  steps: CheckCaseStepDetail[];
}

export type CheckWarningKind =
  | OutcomeUnverifiedReason
  | "byte_ceiling_regression"
  | "latency_ceiling_regression"
  | "new_optional_tool"
  | "unexpected_write"
  | "repeated_lookup"
  | "first_step_unchecked"
  | "list_items_unchecked"
  | "no_matching_traces";

export interface CheckViolation {
  kind: CheckViolationKind;
  contractId: string;
  traceRef: string;
  canonicalToolKey: string;
  message: string;
  /** Strictly privacy-safe metadata (no raw trace payloads, URLs, paths, or PII). */
  metadata: Record<string, string | number | boolean>;
}

export interface CheckWarning {
  kind: CheckWarningKind;
  contractId: string;
  traceRef?: string;
  canonicalToolKey?: string;
  message: string;
  metadata: Record<string, string | number | boolean>;
}

export interface ContractCheckSummary {
  contractId: string;
  clusterId: string;
  tracesEvaluated: number;
  passed: boolean;
  violationCount: number;
  warningCount: number;
  outcomes?: OutcomeSummary;
}

export interface CheckReport {
  schemaVersion: 1;
  generatedAt: string;
  passed: boolean;
  strictWarnings: boolean;
  /** The rule says that every case name may be shown. */
  showCaseNames?: true;
  tracesChecked: number;
  /** Each eligible input trace counts once, even if matched by multiple outcomes. */
  outcomes?: OutcomeSummary;
  contractsEvaluated: ContractCheckSummary[];
  violations: CheckViolation[];
  warnings: CheckWarning[];
  /** What the rules accept although the safety checks would stop it. Present whenever a rule accepts anything. */
  acceptedCalls?: AcceptedCall[];
}
