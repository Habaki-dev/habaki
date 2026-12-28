export interface ToolNameNormalizationOptions {
  mcpServer?: string;
  toolAliases?: Record<string, string>;
  stripToolPrefixes?: string[];
  extraStripPrefixes?: Iterable<string>;
}

/**
 * Matches synthetic host-native MCP wrapper server names such as `host_native`, `app_native`, or `native`.
 */
const NATIVE_MCP_SERVER_RE = /^(?:[a-z0-9][a-z0-9-]{0,23}_)?native$/i;

export function isNativeMcpServer(server?: string): boolean {
  return typeof server === "string" && NATIVE_MCP_SERVER_RE.test(server.trim());
}

/**
 * Matches `<host>_native_<tool>` wrapper prefixes (e.g. `host_native_create_report`).
 * Only stripped automatically when either `mcpServer` confirms a native wrapper or the bare `<tool>`
 * name is also observed in the same scan (avoiding false strips on domain names like `acme_native_transfer`).
 */
const NATIVE_TOOL_PREFIX_RE = /^([a-z0-9][a-z0-9-]{0,15}_native_)(.+)$/i;

/**
 * Matches doubled leading MCP server prefixes such as `crm_crm_query`,
 * `billing_billing_list_invoices`, `stripe_stripe_api_search`, or `notion_notion-fetch`.
 */
const DOUBLED_SERVER_PREFIX_RE = /^([a-z0-9][a-z0-9-]{1,31})_\1([_-].+)$/i;

const NON_SERVER_LEADING_VERBS = new Set([
  "get",
  "set",
  "list",
  "read",
  "write",
  "run",
  "create",
  "update",
  "delete",
  "find",
  "search",
]);

/**
 * Normalizes multi-provider MCP and native tool name variants into a single canonical tool key:
 * 1. Explicit `toolAliases` and `stripToolPrefixes` from `habaki.config.json`
 * 2. Native wrapper server stripping (`mcpServer` matching `*_native` / `native`)
 * 3. Server-prefix restoration when a provider (e.g. Codex) drops `<mcpServer>_` while `mcpServer` metadata is present
 * 4. Doubled server-prefix deduplication (`crm_crm_query` -> `crm_query`, `notion_notion-fetch` -> `notion-fetch`)
 *
 * Preserves allowlisted `cli:*` keys and standard `mcp__*__*` names unless explicitly aliased.
 */
export function normalizeObservedToolName(
  rawName: string,
  opts?: ToolNameNormalizationOptions,
): string {
  const trimmed = rawName.trim();
  if (!trimmed) return rawName;

  if (trimmed.startsWith("cli:")) {
    return opts?.toolAliases?.[trimmed] ?? trimmed;
  }

  // 1. Exact alias on raw tool name always wins
  if (opts?.toolAliases && Object.prototype.hasOwnProperty.call(opts.toolAliases, trimmed)) {
    return opts.toolAliases[trimmed]!;
  }

  let name = trimmed;

  // 2. Strip configured / empirically proven prefixes (longest prefix first)
  const prefixes: string[] = [];
  if (opts?.stripToolPrefixes) prefixes.push(...opts.stripToolPrefixes);
  if (opts?.extraStripPrefixes) prefixes.push(...opts.extraStripPrefixes);
  if (prefixes.length > 0) {
    const sortedPrefixes = [...new Set(prefixes)].sort((a, b) => b.length - a.length);
    for (const prefix of sortedPrefixes) {
      if (prefix && name.startsWith(prefix) && name.length > prefix.length) {
        name = name.slice(prefix.length);
        break;
      }
    }
  }

  if (opts?.toolAliases && Object.prototype.hasOwnProperty.call(opts.toolAliases, name)) {
    return opts.toolAliases[name]!;
  }

  // Preserve canonical `mcp__<server>__<tool>` keys intact
  if (name.startsWith("mcp__")) {
    return name;
  }

  // 3. Reconcile `mcpServer` metadata (strip native wrapper server prefix or restore dropped server prefix)
  const server = opts?.mcpServer?.trim();
  if (server) {
    const lowerServer = server.toLowerCase();
    const lowerName = name.toLowerCase();
    if (NATIVE_MCP_SERVER_RE.test(server)) {
      const nativePrefix = `${lowerServer}_`;
      if (lowerName.startsWith(nativePrefix) && name.length > nativePrefix.length) {
        name = name.slice(nativePrefix.length);
      }
    } else if (
      lowerName !== lowerServer &&
      !lowerName.startsWith(`${lowerServer}_`) &&
      !lowerName.startsWith(`${lowerServer}-`) &&
      !lowerName.startsWith(`${lowerServer}.`)
    ) {
      name = `${server}_${name}`;
    }
  }

  // 4. Collapse doubled leading server prefix (`crm_crm_query` -> `crm_query`)
  const doubled = DOUBLED_SERVER_PREFIX_RE.exec(name);
  if (doubled) {
    const seg = doubled[1]!;
    const rest = doubled[2]!;
    if (!NON_SERVER_LEADING_VERBS.has(seg.toLowerCase())) {
      name = `${seg}${rest}`;
    }
  }

  // 5. Allow aliases targeting the normalized form
  if (opts?.toolAliases && Object.prototype.hasOwnProperty.call(opts.toolAliases, name)) {
    return opts.toolAliases[name]!;
  }

  return name;
}

/**
 * Empirically identifies `<host>_native_` wrapper prefixes within a batch of observed steps:
 * a prefix like `host_native_` is returned only when at least one `<host>_native_<tool>`
 * (whose `mcpServer` is either absent or itself matches `*_native`) co-occurs with the
 * bare `<tool>` in the same scan.
 */
export function detectEmpiricalNativePrefixes(
  steps: Iterable<{ canonicalToolKey: string; mcpServer?: string }>,
): string[] {
  const keySet = new Set<string>();
  const candidates: Array<{ key: string; mcpServer?: string }> = [];
  for (const s of steps) {
    const k = s.canonicalToolKey;
    if (!k || k.startsWith("cli:") || k.startsWith("mcp__")) continue;
    keySet.add(k);
    candidates.push({ key: k, mcpServer: s.mcpServer });
  }

  const proven = new Set<string>();
  for (const { key, mcpServer } of candidates) {
    // If an explicit non-native MCP server owns this tool (e.g. mcpServer="acme" on "acme_native_transfer"),
    // it is a domain tool on that server rather than a host-native wrapper prefix.
    if (mcpServer && !NATIVE_MCP_SERVER_RE.test(mcpServer.trim())) continue;
    const m = NATIVE_TOOL_PREFIX_RE.exec(key);
    if (!m) continue;
    const prefix = m[1]!;
    const bare = m[2]!;
    if (keySet.has(bare)) {
      proven.add(prefix);
    }
  }

  return [...proven].sort();
}

const LOOKUP_VERBS = new Set(["get", "lookup", "find", "search", "fetch", "retrieve"]);
/** These are read verbs at the start of a name. "subscribe_list" is a write. */
const LEADING_LOOKUP_VERBS = new Set(["list", "read", "describe", "inspect", "view", "show"]);
/** "order_status" and "ticket_details" name what comes back. */
const TRAILING_LOOKUP_NOUNS = new Set(["status", "details", "detail", "info"]);
/**
 * Nouns in most names, but the action when they come first: "post_search_result", "charge_get_fee". Before a lookup
 * verb in the middle of a name, or before a trailing noun, they leave it open what the tool does.
 */
const MAYBE_AN_ACTION = new Set([
  "archive", "bill", "block", "book", "call", "change", "charge", "check", "claim", "close", "comment", "email", "export", "flag", "grab", "import", "invite",
  "issue", "launch", "log", "message", "open", "ping", "place", "post", "process", "refund", "release", "reply", "report", "request",
  "restart", "restore", "retry", "return", "ship", "sync", "tag", "text", "toggle", "transfer", "transition", "upload", "void",
  "accept", "acquire", "activate", "allocate", "buy", "consume", "dequeue", "dismiss", "enqueue", "escalate", "fulfil", "fulfill", "hold",
  "join", "mint", "redeem", "rename", "renew", "reopen", "resolve", "rotate", "spend", "take", "use", "withdraw",
]);
const NOT_A_LOOKUP = new Set([
  "add", "and", "append", "apply", "approve", "assign", "cancel", "clear", "close", "complete", "confirm", "create", "decline",
  "delete", "deploy", "destroy", "disable", "drop", "edit", "enable", "ensure", "exec", "execute", "generate", "grant", "increment",
  "init", "insert", "invoke", "kill", "lock", "make", "mark", "merge", "modify", "move", "new", "notify", "or", "patch", "pay",
  "pop", "publish", "purge", "put", "register", "reject", "remove", "replace", "reserve", "reset", "revoke", "run", "save", "send",
  "set", "start", "stop", "submit", "subscribe", "then", "trigger", "unlock", "update", "upsert", "write",
]);

/** After "get", these name a thing: `get_merge_request`, `get_workflow_run`, `get_deploy_status`. */
const ALSO_A_NOUN = new Set(["deploy", "merge", "patch", "run", "start", "stop"]);
const PLAIN_READ_VERBS = new Set(["get", "retrieve", "describe", "show"]);
/** `issue_read` and `message_details` end in a word for reading, whatever the noun before it can mean. */
const READ_ENDINGS = new Set(["read", "view", "list", "show", "describe", ...TRAILING_LOOKUP_NOUNS]);
/** Verbs that only `mayBeLookupName` has to know, because `isLookupName` never takes them for a lookup. */
const ALSO_AN_ACTION = new Set([
  "adjust", "attach", "authorize", "ban", "convert", "deduct", "dispatch", "extend", "finalize", "freeze", "override", "pause", "provision",
  "reschedule", "route", "settle", "suspend", "swap", "switch", "triage", "unban", "undo", "unlink", "waive",
]);

/** In front of "status" these say what the tool does with it. Any other word there names the thing: `deploy_status`, `export_status`. */
const CHANGES_A_STATUS = new Set(["change", "close", "comment", "email", "flag", "log", "message", "open", "post", "reply", "report", "tag", "text", "toggle"]);

/** The words of a tool's name, without the server it runs on. */
function wordsOf(toolKey: string, mcpServer?: string): string[] {
  let name = toolKey.startsWith("mcp__") ? toolKey.split("__").slice(2).join("__") : toolKey;
  const server = mcpServer?.trim();
  if (server && name.toLowerCase().startsWith(server.toLowerCase()) && /^[._-]/.test(name.slice(server.length))) {
    name = name.slice(server.length + 1);
  }
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().replace(/look[^a-z0-9]?up/g, "lookup")
    .split(/[^a-z0-9]+/).filter(Boolean);
}

const saysItChanges = (words: string[]): boolean => {
  const read = words.findIndex(word => PLAIN_READ_VERBS.has(word));
  return words.some((word, i) => NOT_A_LOOKUP.has(word) && !(read >= 0 && i > read && ALSO_A_NOUN.has(word)));
};

/**
 * True when a tool's name says that it only looks something up: `orders_lookup`, `getOrder`, `crm_find_contact`,
 * `order_status`. Names prove nothing, so use this only as one condition among others, and never to mark a tool
 * as verified. When in doubt it answers false.
 */
export function isLookupName(toolKey: string, mcpServer?: string): boolean {
  const words = wordsOf(toolKey, mcpServer);
  if (!words.length || saysItChanges(words)) return false;
  if (LOOKUP_VERBS.has(words[0]!) || LOOKUP_VERBS.has(words.at(-1)!) || LEADING_LOOKUP_VERBS.has(words[0]!)) return true;
  // "issue_read", as GitHub's MCP server names it. "mark_read" has been ruled out above.
  if (words.at(-1) === "read") return true;
  // "crm_get_customer": the words before the verb name the service.
  const verb = words.findIndex(word => LOOKUP_VERBS.has(word));
  if (verb > 0) return !words.slice(0, verb).some(word => MAYBE_AN_ACTION.has(word));
  return words.length === 2 && TRAILING_LOOKUP_NOUNS.has(words[1]!) && !MAYBE_AN_ACTION.has(words[0]!);
}

/**
 * True when nothing in a tool's name says that it changes something: also for `open_ticket`, `load_order`,
 * `message_details` and `gh issue view`, which `isLookupName` leaves open.
 */
export function mayBeLookupName(toolKey: string, mcpServer?: string): boolean {
  if (isLookupName(toolKey, mcpServer)) return true;
  const words = wordsOf(toolKey, mcpServer);
  // In a command the last word is the verb: "gh run view".
  if (words[0] === "cli" && READ_ENDINGS.has(words.at(-1)!)) return true;
  if (!words.length || saysItChanges(words)) return false;
  return READ_ENDINGS.has(words.at(-1)!) ||
    !words.some(word => word !== "open" && word !== "check" && (MAYBE_AN_ACTION.has(word) || ALSO_AN_ACTION.has(word)));
}

/** True when a tool is no action by its name. Next to `isLookupName` that covers `orders_list` and `message_details`. */
export const readsByName = (toolKey: string, mcpServer?: string): boolean => isLookupName(toolKey, mcpServer) ||
  (mayBeLookupName(toolKey, mcpServer) && READ_ENDINGS.has(wordsOf(toolKey, mcpServer).at(-1)!));

/**
 * True when a name says that the tool tells how a job is going: `deploy_status`, `export_progress`, `wait_for_build`,
 * `check_deployment`. Like every name it proves nothing, so the replies have to look like a wait as well.
 */
export function isStatusCheckName(toolKey: string, mcpServer?: string): boolean {
  const words = wordsOf(toolKey, mcpServer);
  if (words.length < 2 || words.some(word => (NOT_A_LOOKUP.has(word) && !ALSO_A_NOUN.has(word)) || ALSO_AN_ACTION.has(word))) return false;
  if (/^(?:progress|state|status)$/.test(words.at(-1)!)) return !words.some(word => CHANGES_A_STATUS.has(word));
  if (/^(?:await|monitor|poll|wait|watch)$/.test(words[0]!)) return true;
  return words[0] === "check" && !/^(?:in|out)$/.test(words[1]!);
}

/** What somebody is asked for. "authorization" isn't here, because on a card it holds the money. */
const APPROVALS = new Set(["approval", "clearance", "confirmation", "consent", "permission", "signoff"]);
/** `create_approval_request` only asks. `create_approval` can be the approval itself. */
const SENDS_A_REQUEST = new Set(["create", "make", "new", "send", "submit"]);

/** Words after "approval" that add nothing to it. */
const ONLY_A_REQUEST_RE = /^(?:api|async|email|form|human|message|prompt|request|slack|step|sync|teams|ticket|tool|v?\d+)$/;

/**
 * True when a name says that the tool only asks somebody for a yes: `request_approval`, `ask_for_permission`,
 * `send_approval_request`. A second request leaves one more question behind, and nothing that has been done twice.
 */
export function asksForApproval(toolKey: string, mcpServer?: string): boolean {
  const words = wordsOf(toolKey, mcpServer).join("_").replace(/sign_offs?(?=_|$)/g, "signoff").split("_");
  const what = words.findIndex(word => APPROVALS.has(word.replace(/s$/, "")));
  const asks = words.findIndex(word => /^(?:ask|request|seek)s?$/.test(word));
  // `request_refund_with_approval` asks for the refund.
  if (what < 0 || asks < 0 || words.some(word => /^(?:after|and|if|on|or|then|with|without)$/.test(word))) return false;
  // `request_approval_from_manager` still only asks. `request_approval_payout` may pay as well.
  if (asks < what && words.length > what + 1 && !/^(?:for|from|in|of|via)$/.test(words[what + 1]!) && !words.slice(what + 1).every(word => ONLY_A_REQUEST_RE.test(word))) return false;
  // In `request_refund_approval` and `request_merge_approval`, the words between say what the approval is for.
  return words.every((word, i) => i === asks || (i > asks && i < what) || (what < asks && SENDS_A_REQUEST.has(word)) ||
    !(NOT_A_LOOKUP.has(word) || MAYBE_AN_ACTION.has(word) || ALSO_AN_ACTION.has(word) || CLEARLY_AN_ACTION.has(word)));
}

/** Things that take a while. An order or a ticket has a status as well, but an agent rarely has to wait for it before it acts. */
const JOBS = new Set([
  "backup", "batch", "build", "crawl", "deploy", "deployment", "export", "import", "job", "migration", "pipeline", "render", "rendering", "scan", "sync", "transcription",
]);

/** `get_build`, `export_status`: the name says that it is about something that takes a while. */
export const namesJob = (toolKey: string, mcpServer?: string): boolean => wordsOf(toolKey, mcpServer).some(word => JOBS.has(word) || JOBS.has(word.replace(/e?s$/, "")));

/** Tools that work something out and change nothing, whatever noun is in the name: `validate_refund`. */
const WORKS_OUT = new Set([
  "analyze", "calculate", "classify", "compare", "compute", "count", "detect", "diagnose", "estimate", "extract", "identify", "parse", "preview", "query",
  "rank", "score", "simulate", "sql", "summarize", "think", "translate", "validate", "verify",
]);
/** Verbs for reading that `isLookupName` leaves open. They count at the start of a name only: `load_order`, `check_inventory`. */
const LEADING_READS = new Set(["browse", "check", "crawl", "grep", "load", "monitor", "navigate", "peek", "poll", "query", "scan", "scrape", "select", "visit", "wait", "watch"]);
/** What a lookup returns. `refund_policy` and `return_eligibility` hold a verb, but only name a thing. */
const THINGS_TO_READ = new Set(["diff", "documentation", "eligibility", "history", "policies", "policy", "schema"]);
/** The same, but only if no word in the name can be an action: `customer_profile`, not `transfer_balance`. */
const PLAIN_THINGS = new Set([
  "availability", "balance", "base", "catalog", "content", "contents", "context", "docs", "forecast", "logs", "metrics", "price", "prices", "pricing", "profile", "rate", "rates",
  "retriever", "stats", "summary", "time", "timeline", "weather",
]);
/** Names made only of these words say nothing about what the tool does. */
const SAYS_NOTHING = new Set(["action", "api", "bash", "call", "code", "command", "do", "exec", "execute", "handle", "http", "invoke", "perform", "process", "python", "request", "run", "shell", "task", "tool"]);
/** Tools that report on the work or keep a note of it. An agent can also exist to do just this, so these words only break a tie. */
const REPORTS_ON_WORK = new Set([
  "alert", "audit", "chat", "comment", "discord", "draft", "email", "event", "label", "log", "mail", "message", "note", "notes", "notification",
  "notify", "post", "react", "remind", "reply", "send", "slack", "sms", "tag", "teams",
]);
/** `update_ticket` keeps a record of the work, but `update_address` can be the work itself. */
const CHANGES = new Set(["add", "archive", "close", "edit", "mark", "set", "track", "update"]);
const WORK_RECORDS = new Set([
  "case", "conversation", "crm", "issue", "read", "row", "sheet", "spreadsheet", "status", "task", "thread", "ticket", "todo",
]);
/** `send_payment` is the work itself. `send_payment_reminder` only reports on it. */
const MONEY = new Set(["fund", "money", "payment", "payout", "refund", "transaction"]);
const ABOUT_MONEY = new Set(["confirmation", "link", "receipt", "reminder", "request", "status", "update"]);
/** Words that don't settle whether a tool changes something, though a repeated call of it isn't safe to allow. */
const NOT_CLEARLY_AN_ACTION = new Set([
  "and", "call", "check", "convert", "exec", "execute", "export", "generate", "import", "init", "invoke", "new", "open", "or", "process", "report", "request", "resolve", "run", "take",
  "text", "then", "use",
]);
const CLEARLY_AN_ACTION = new Set([
  "acknowledge", "debit", "downgrade", "enroll", "isolate", "onboard", "quarantine", "raise", "rebook", "rollback", "scale", "sell", "snooze", "upgrade", "wire",
]);

/**
 * What a tool's name says about it, to find the action that a run is about:
 * - `acts`: it changes something, as in `create_refund`.
 * - `reports`: it tells somebody about the work or keeps a record, as in `send_email`, `add_note` or `update_ticket`.
 * - `reads`: it only reads or works something out, as in `load_order` or `validate_refund`.
 * - `unclear`: any other name, such as `call_api`, `process_order` or `crear_reembolso`. Never settle anything by it.
 */
export type ToolRole = "acts" | "unclear" | "reports" | "reads";

export function toolRole(toolKey: string, mcpServer?: string): ToolRole {
  const words = wordsOf(toolKey, mcpServer);
  const last = words.at(-1);
  if (words.every(word => SAYS_NOTHING.has(word))) return "unclear";
  // "schedule" and "record" can be things as well, as in `record_details`.
  if (words.length > 1 && /^(?:record|schedule)$/.test(words[0]!) && !/^(?:details?|history|info|list|status|view)$/.test(last!)) return "acts";
  const worksOut = words.findIndex(word => WORKS_OUT.has(word));
  const changes = words.some((word, i) => NOT_A_LOOKUP.has(word) && !NOT_CLEARLY_AN_ACTION.has(word) &&
    !(worksOut >= 0 && i > worksOut && ALSO_A_NOUN.has(word)));
  // "request" names a thing in `trace_request`. At the start of a name somebody is asked for something: `request_review`.
  const canAct = (words.length > 1 && words[0] === "request") || words.some(word => (MAYBE_AN_ACTION.has(word) || ALSO_AN_ACTION.has(word)) && !NOT_CLEARLY_AN_ACTION.has(word)) ||
    words.some(word => CLEARLY_AN_ACTION.has(word)) || /(?:^|_)roll_back(?:_|$)/.test(words.join("_"));
  if (readsByName(toolKey, mcpServer)) return "reads";
  // `classify_and_route` does both.
  const doesTwoThings = canAct && words.some(word => word === "and" || word === "then");
  if (!changes && !doesTwoThings) {
    // Somebody checks in and out. And `run_query` runs whatever it is given.
    const checksIn = words[0] === "check" && /^(?:in|out)$/.test(words[1] ?? "");
    const runs = words.some(word => /^(?:exec|execute|run)$/.test(word));
    if (words.includes("read") || (!checksIn && !runs && (LEADING_READS.has(words[0]!) || worksOut >= 0)) ||
      THINGS_TO_READ.has(last!) || (PLAIN_THINGS.has(last!) && !canAct)) return "reads";
  }
  const has = (known: Set<string>) => words.some(word => known.has(word) || known.has(word.replace(/s$/, "")));
  if (has(MONEY) && has(new Set(["make", "post", "send"])) && !has(ABOUT_MONEY) &&
    !words.some(word => REPORTS_ON_WORK.has(word) && word !== "send" && word !== "post")) return "acts";
  if (has(REPORTS_ON_WORK) || (has(CHANGES) && has(WORK_RECORDS))) return "reports";
  return changes || canAct ? "acts" : "unclear";
}

/** `delete_customer` and `purge_logs`: what they take away can't be put back. */
const REMOVES = new Set(["delete", "destroy", "drop", "erase", "kill", "purge", "remove", "terminate", "truncate", "wipe"]);
/** `run_sql`, `call_api` and `bash` do whatever they are given, so their names and arguments don't say what they touched. */
const RUNS_ANYTHING = new Set(["api", "bash", "browser", "cli", "code", "command", "eval", "exec", "execute", "http", "invoke", "powershell", "python", "query", "run", "script", "shell", "sql", "terminal"]);
export const runsAnything = (toolKey: string, mcpServer?: string): boolean => {
  const words = wordsOf(toolKey, mcpServer);
  return words.every(word => SAYS_NOTHING.has(word)) || words.some(word => RUNS_ANYTHING.has(word));
};
/** Words that may follow "and" in the name of a tool that only reads: `search_and_summarize`. */
const ALSO_READS = new Set([...LOOKUP_VERBS, ...LEADING_LOOKUP_VERBS, ...LEADING_READS, ...WORKS_OUT, "filter", "format", "sort"]);
/**
 * Stricter than the role "reads", for a tool that no good run used. `wipe_history` and `load_funds` end or begin like
 * lookups, and `score_and_hire` does a second thing.
 */
export const onlyReadsByName = (toolKey: string, mcpServer?: string): boolean => {
  const words = wordsOf(toolKey, mcpServer);
  return toolRole(toolKey, mcpServer) === "reads" && !removesByName(toolKey, mcpServer) &&
    !(words[0] === "load" && words.some(word => /^(?:card|cash|fund|into|money|wallet)s?$/.test(word))) &&
    !words.some((word, i) => (word === "and" || word === "then") && !ALSO_READS.has(words[i + 1]!));
};
/** `sql_exec_tool`, `run_query` and `execute_statement`: what they do is in the statement. `export_query` and `run_refund_query` do more. */
const STATEMENTS = new Set(["database", "db", "queries", "query", "sql", "statement"]);
export const runsStatements = (toolKey: string, mcpServer?: string): boolean => {
  const words = wordsOf(toolKey, mcpServer);
  return words.some(word => STATEMENTS.has(word)) && !words.some(word => word !== "exec" && word !== "execute" && word !== "run" &&
    [NOT_A_LOOKUP, MAYBE_AN_ACTION, ALSO_AN_ACTION, CLEARLY_AN_ACTION, CHANGES, REMOVES, REPORTS_ON_WORK, MONEY].some(known => known.has(word)) || /^(?:record|schedule)$/.test(word));
};
/** Verbs for things that can't be taken back, or only with help from somebody else. */
const HARD_TO_UNDO = new Set(["book", "buy", "cancel", "charge", "credit", "debit", "deploy", "email", "grant", "merge", "pay", "payroll", "publish", "purchase", "reset", "revoke", "sell", "send", "ship", "trade", "transfer", "wire", "withdraw"]);
/** `create_refund`, `send_email` and `delete_user`: a rule for one of these should be as strict as it can be. */
export const isHardToUndo = (toolKey: string, mcpServer?: string): boolean => removesByName(toolKey, mcpServer) ||
  wordsOf(toolKey, mcpServer).some(word => HARD_TO_UNDO.has(word) || MONEY.has(word) || MONEY.has(word.replace(/s$/, "")));
export const removesByName = (toolKey: string, mcpServer?: string): boolean => wordsOf(toolKey, mcpServer).some(word => REMOVES.has(word));

/**
 * These can run again before the action without leaving a second record behind: `preview_transfer`, `create_quote`,
 * `prepare_payment` and `update_draft`.
 */
const MAY_RUN_AGAIN = new Set([
  "calculate", "compute", "estimate", "prepare", "preview", "quote", "render", "simulate", "stage", "validate",
  "assign", "change", "edit", "ensure", "mark", "modify", "move", "patch", "put", "refresh", "rename", "replace", "save", "set", "sync",
  "track", "update", "upsert", "write",
]);

/** `add_to_cart` runs once for each item, and returns the same cart each time. */
const ADDED_ONE_BY_ONE = new Set(["attachment", "attachments", "basket", "cart", "item", "items", "line", "lines"]);

/** `add_to_cart`: each call adds something else to the same record. */
export function addsToOne(toolKey: string, mcpServer?: string): boolean {
  const words = wordsOf(toolKey, mcpServer);
  return words.includes("add") && words.some(word => ADDED_ONE_BY_ONE.has(word));
}

/** `get_or_create_cart` and `create_or_update_contact` return the record that is there, so a second call leaves none behind. */
function reusesWhatIsThere(words: string[]): boolean {
  const at = words.indexOf("or");
  return at > 0 && at < words.length - 1 && words.some(word => NOT_A_LOOKUP.has(word)) &&
    words.some(word => LOOKUP_VERBS.has(word) || /^(?:get|load|open|reuse|update)$/.test(word));
}

/**
 * What a tool that hands a new value to the action does, by its name:
 * - `makes`: it leaves a record behind, as in `create_invoice`, so a run that does it twice has one too many.
 * - `prepares`: it depends on what it is given in the same way, but it may run again.
 * - `unclear`: it may also be a lookup, as in `call_api` or a name in another language.
 * - `reads`: it only looks something up.
 */
export type PreparingRole = "makes" | "prepares" | "unclear" | "reads";

export function preparingRole(toolKey: string, mcpServer?: string): PreparingRole {
  if (readsByName(toolKey, mcpServer)) return "reads";
  const words = wordsOf(toolKey, mcpServer);
  if (words.some(word => MAY_RUN_AGAIN.has(word)) || addsToOne(toolKey, mcpServer) || reusesWhatIsThere(words)) return "prepares";
  const role = toolRole(toolKey, mcpServer);
  return role === "acts" || role === "reports" ? "makes" : role;
}

/** The words of a name without endings such as "s" and "id", to see that `tickets_reply` and `ticket_id` are about the same thing. */
export const subjectWords = (name: string, mcpServer?: string): Set<string> =>
  new Set(wordsOf(name, mcpServer).filter(word => !/^(?:ids?|key|ref|number)$/.test(word)).map(word => word.replace(/s$/, "")));

/** True when a name leaves it open whether the tool reads or changes something: `process_order`, `call_api`, `run_query`. */
export function hasUnclearName(toolKey: string, mcpServer?: string): boolean {
  const generic = new Set(["exec", "execute", "invoke", "run"]);
  return !mayBeLookupName(toolKey, mcpServer) && !wordsOf(toolKey, mcpServer).some(word => NOT_A_LOOKUP.has(word) && !generic.has(word));
}
