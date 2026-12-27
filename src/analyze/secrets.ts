/**
 * Detects secrets and personal data inside trace values.
 *
 * Trace text is untrusted and can be megabytes long, so every check here does a bounded amount of
 * work per starting position. Open-ended token bodies are matched up to their minimum length only
 * (`{20}`, not `{20,}`), and anything that needs to look further walks the text by hand.
 */

export type SecretOrPiiKind =
  | "email"
  | "bearer_or_jwt"
  | "basic_auth"
  | "api_key_token"
  | "password"
  | "private_key"
  | "ssn"
  | "credit_card"
  | "iban";

/** Token formats with a fixed prefix. Keep the table in docs/redaction.md in step with this list. */
const API_KEY_FORMATS = [
  // AWS access key IDs, long-lived and temporary
  "(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])",
  // OpenAI, Anthropic, Langfuse and other sk- keys. The digit keeps names such as sk-learn-pipeline-view out.
  "sk-(?=[A-Za-z_-]{0,64}\\d)[A-Za-z0-9_-]{16}",
  // Other model providers, search and vector services that agents call
  "gsk_[A-Za-z0-9]{40}",
  "xai-[A-Za-z0-9]{40}",
  "pplx-[A-Za-z0-9]{40}",
  "r8_[A-Za-z0-9]{37}",
  "tvly-[A-Za-z0-9-]{24}",
  "pcsk_[A-Za-z0-9_]{40}",
  "lsv2_(?:pt|sk)_[0-9a-f]{32}",
  // Stripe
  "(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16}",
  "pk_live_[A-Za-z0-9]{16}",
  "whsec_[A-Za-z0-9+/]{24}",
  // GitHub
  "gh[pousr]_[A-Za-z0-9]{20}",
  "github_pat_[A-Za-z0-9_]{22}",
  // GitLab
  "gl(?:pat|oas|dt|rt|cbt|ptt|ft|soat|agent|imt)-[A-Za-z0-9_-]{20}",
  // Package registries
  "npm_[A-Za-z0-9]{36}",
  "pypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{20}",
  // Hugging Face
  "hf_[A-Za-z0-9]{30}",
  // SendGrid
  "SG\\.[A-Za-z0-9_-]{22}\\.[A-Za-z0-9_-]{43}",
  // Slack tokens and webhooks
  "xox[abeoprs][-.][A-Za-z0-9.-]{16}",
  "xapp-\\d-[A-Za-z0-9-]{16}",
  "hooks\\.slack\\.com/(?:services|workflows|triggers)/[A-Za-z0-9/_-]{20}",
  // Discord webhooks
  "discord(?:app)?\\.com/api/webhooks/\\d{17,20}/[A-Za-z0-9_-]{20}",
  // Google API keys, OAuth access tokens and OAuth client secrets
  "AIza[A-Za-z0-9_-]{35}",
  "ya29\\.[A-Za-z0-9_-]{20}",
  "GOCSPX-[A-Za-z0-9_-]{28}",
  // Twilio API keys, DigitalOcean, Shopify
  "SK[0-9a-f]{32}(?![A-Za-z0-9])",
  "do[opr]_v1_[a-f0-9]{64}",
  "shp(?:at|ca|pa|ss)_[a-fA-F0-9]{32}",
  // Workplace tools: Atlassian, Notion, Linear, Figma
  "ATATT3[A-Za-z0-9_=-]{40}",
  "ntn_[A-Za-z0-9]{40}",
  "lin_api_[A-Za-z0-9]{40}",
  "figd_[A-Za-z0-9_-]{36}",
  // Infrastructure: Databricks, Docker Hub, HashiCorp Vault, Grafana, Sentry, Supabase, New Relic, Postman
  "dapi[0-9a-f]{32}(?![A-Za-z0-9])",
  "dckr_pat_[A-Za-z0-9_-]{24}",
  "hvs\\.[A-Za-z0-9_-]{24}",
  "glsa_[A-Za-z0-9]{32}_[0-9a-fA-F]{8}",
  "sntrys_[A-Za-z0-9+/=_-]{40}",
  "sbp_[0-9a-f]{40}",
  "NRAK-[A-Z0-9]{27}",
  "PMAK-[0-9a-f]{24}-[0-9a-f]{34}",
];

const API_KEY_RE = new RegExp(`(?<![A-Za-z0-9])(?:${API_KEY_FORMATS.join("|")})`);
/** An AWS secret access key has no prefix of its own, so it is recognised by its label. */
const AWS_SECRET_RE =
  /secret_?access_?key\\?["']?\s{0,4}[:=]\s{0,4}\\?["']?[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+])/i;
const AWS_SECRET_KEY_RE = /secret_?access_?key$/i;
/** Keys from services without a prefix are recognised by the field they are stored in. */
const KEY_LABEL = "(?:api[_-]?key|client[_-]?secret|secret[_-]?key|account[_-]?key)";
const LABELLED_KEY_RE = new RegExp(`${KEY_LABEL}\\\\?["']?\\s{0,4}[:=]\\s{0,4}\\\\?["']?([A-Za-z0-9+/=_.~-]{20,256})`, "gi");
const KEY_FIELD_RE = new RegExp(`${KEY_LABEL}$`, "i");
const PRIVATE_KEY_RE = /-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----/;
const SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/;
const BEARER_RE = /\bBearer\s{1,8}[A-Za-z0-9._~+/-]{16}/;
/** HTTP/2 headers are lower case. A digit keeps prose such as "bearer responsibilities" out. */
const LOWER_BEARER_RE = /\b(?:bearer|BEARER)\s{1,8}(?=[A-Za-z._~+/-]{0,64}\d)[A-Za-z0-9._~+/-]{16}/;
const BASIC_AUTH_RE = /\b[Bb]asic\s{1,8}([A-Za-z0-9+/]{8,512})(={0,2})/g;
const PASSWORD_ASSIGNMENT_RE =
  /(?<![A-Za-z0-9])(?:password|passwd|pwd)\\?["']?\s{0,4}[:=]\s{0,4}\\?["']?([^\s"'\\,;&<>]{8,128})/gi;
const URL_PASSWORD_RE = /:\/\/[^\s/:@"'\\]{0,64}:([^\s/@"'\\]{3,128})@/g;
const PASSWORD_KEY_RE = /^(?:.{0,64}[_.-])?(?:password|passwd|pwd)$/i;
const PASSWORD_PLACEHOLDER_RE = /^(?:pass(?:word|wd)?|pwd|secret|changeme|example|redacted|x{3,}|\*{3,}|\.{3,})$/i;

function luhnValid(digits: string): boolean {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

/** Issuer prefix and length. Without this, one timestamp or order number in ten passes Luhn. */
const CARD_NUMBER_RE =
  /^(?:4\d{12}(?:\d{3}(?:\d{3})?)?|5[1-5]\d{14}|2(?:22[1-9]|2[3-9]\d|[3-6]\d\d|7[01]\d|720)\d{12}|3[47]\d{13}|3(?:0[0-5]|[68]\d)\d{11}|35(?:2[89]|[3-8]\d)\d{12}|6(?:011|5\d\d|4[4-9]\d)\d{12}|62\d{14,17})$/;

function isCardNumber(digits: string): boolean {
  return CARD_NUMBER_RE.test(digits) && luhnValid(digits);
}

const longNumbers = new Set<string>();
/**
 * Remembers an ID that the trace has as a number, with too many digits for JavaScript. It is read as text, and one in a
 * hundred looks like a card number then. In memory only.
 */
export function noteLongNumber(digits: string): void {
  if (isCardNumber(digits)) longNumbers.add(digits);
}

const isDigit = (code: number): boolean => code >= 48 && code <= 57;
const isAlnum = (code: number): boolean =>
  isDigit(code) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);

/**
 * Checks every card candidate: one unbroken number, or groups of four or more digits joined by a
 * hyphen or one or two spaces (the last group may be three digits).
 */
function hasCardNumber(text: string): boolean {
  // Most text has no run of 13 digits, and this check is much faster than the walk below.
  if (!/\d(?:[ -]{0,2}\d){12}/.test(text)) return false;
  let i = 0;
  while (i < text.length) {
    if (!isDigit(text.charCodeAt(i))) {
      i++;
      continue;
    }
    // Collect one chain of digit groups. Scanning resumes after it, so this stays linear.
    const start = i;
    const groups: string[] = [];
    let end = i;
    for (;;) {
      const groupStart = i;
      while (isDigit(text.charCodeAt(i))) i++;
      groups.push(text.slice(groupStart, i));
      end = i;
      const separator = text[i];
      if ((separator === " " || separator === "-") && isDigit(text.charCodeAt(i + 1))) i++;
      else if (separator === " " && text[i + 1] === " " && isDigit(text.charCodeAt(i + 2))) i += 2;
      else break;
    }
    const before = start > 0 ? text.charCodeAt(start - 1) : 0;
    const after = text.charCodeAt(end);
    const gluedStart = isAlnum(before) || before === 95;
    const gluedEnd = isAlnum(after) || after === 95;
    // Digits on either side of a dot are a decimal such as 0.4111111111111111, not a card.
    const fraction = before === 46 && start > 1 && isDigit(text.charCodeAt(start - 2));
    const decimal = after === 46 && isDigit(text.charCodeAt(end + 1));
    const first = gluedStart || fraction ? 1 : 0;
    const last = groups.length - (gluedEnd || decimal ? 1 : 0);
    for (let a = first; a < last; a++) {
      let digits = "";
      for (let b = a; b < last && digits.length < 19; b++) {
        const group = groups[b]!;
        if (group.length > 19 || (b > a && group.length < 3)) break;
        digits += group;
        if (digits.length >= 13 && digits.length <= 19 && isCardNumber(digits)) return true;
        if (group.length < 4) break;
      }
    }
  }
  return false;
}

const GIT_REMOTE_RE = /(?:^|[^A-Za-z0-9._%+-])git@$/;

/** Letters outside ASCII, for addresses such as josé@example.com. Punctuation there ends an address. */
const isWordCode = (code: number): boolean =>
  isAlnum(code) || (code > 127 && /[\p{L}\p{N}\p{M}]/u.test(String.fromCharCode(code)));

const isEmailLocal = (code: number): boolean =>
  isWordCode(code) || code === 46 || code === 95 || code === 37 || code === 43 || code === 45;

function hasEmail(text: string): boolean {
  for (let at = text.indexOf("@"); at !== -1; at = text.indexOf("@", at + 1)) {
    let hasLocal = false;
    for (let i = at - 1; i >= 0 && isEmailLocal(text.charCodeAt(i)); i--) {
      if (isWordCode(text.charCodeAt(i))) {
        hasLocal = true;
        break;
      }
    }
    if (!hasLocal) continue;
    // git@github.com:owner/repo is a remote, not a person.
    if (GIT_REMOTE_RE.test(text.slice(Math.max(0, at - 4), at + 1))) continue;
    let end = at + 1;
    while (end < text.length && end - at <= 255) {
      const code = text.charCodeAt(end);
      if (!isWordCode(code) && code !== 46 && code !== 45) break;
      end++;
    }
    const labels = text.slice(at + 1, end).split(".");
    if (text[end] === "_") labels.pop();
    if (labels[0] && labels.slice(1).some(label => /^(?:\p{L}{2,}(?:-|$)|xn--)/u.test(label))) return true;
  }
  return false;
}

/** Three dot-separated base64url parts, the first starting with `eyJ` (an encoded `{"`). */
function hasJwt(text: string): boolean {
  if (!text.includes("eyJ")) return false;
  for (const run of text.split(/[^A-Za-z0-9_.-]+/)) {
    if (!run.includes("eyJ")) continue;
    const parts = run.split(".");
    for (let i = 0; i + 2 < parts.length; i++) {
      if (parts[i + 1]!.length < 10 || parts[i + 2]!.length < 10) continue;
      const header = /(?:^|-)eyJ[A-Za-z0-9_-]{10}/.exec(parts[i]!);
      if (header) return true;
    }
  }
  return false;
}

function hasBasicAuth(text: string): boolean {
  for (const match of text.matchAll(BASIC_AUTH_RE)) {
    const decoded = Buffer.from(match[1]! + match[2]!, "base64").toString("latin1");
    // "Basic information" is also valid base64. Real credentials decode to printable user:password.
    if (/^[\x20-\x7e]+$/.test(decoded) && /^[^:]*:./.test(decoded)) return true;
  }
  return false;
}

/** Skip type names, templates and code so `password: string` is not reported as a leak. */
function looksLikePassword(value: string): boolean {
  return value.length >= 8 && /[A-Za-z]/.test(value) && /\d/.test(value) &&
    !/^[$%{[<*(]|[(){}]|\$\{/.test(value) &&
    !/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+$/.test(value) &&
    // PWD=/srv/app2 is a folder, and "password: https://..." is a reset link.
    !/^(?:~?\/|\.{1,2}\/|[A-Za-z]:\\|[a-z][a-z0-9+.-]*:\/\/)/.test(value);
}

/** Real keys mix letters and digits. Code such as `apiKey: process.env.KEY_1` and paths don't count. */
function looksLikeKey(value: string): boolean {
  return /^[A-Za-z0-9+/=_.~-]{20,256}$/.test(value) && looksLikePassword(value);
}

function hasLabelledKey(text: string): boolean {
  for (const match of text.matchAll(LABELLED_KEY_RE)) {
    if (looksLikeKey(match[1]!)) return true;
  }
  return false;
}

function hasPassword(text: string): boolean {
  for (const match of text.matchAll(PASSWORD_ASSIGNMENT_RE)) {
    if (looksLikePassword(match[1]!)) return true;
  }
  for (const match of text.matchAll(URL_PASSWORD_RE)) {
    const value = match[1]!;
    if (!/^[$%{[<*]|\$\{/.test(value) && !PASSWORD_PLACEHOLDER_RE.test(value)) return true;
  }
  return false;
}

/** Country code and total length. The mod 97 check does the rest. */
const IBAN_LENGTHS = new Map(
  ("AD24 AE23 AL28 AT20 AZ28 BA20 BE16 BG22 BH22 BR29 CH21 CY28 CZ24 DE22 DK18 EE20 EG29 ES24 FI18 FO18 FR27 " +
    "GB22 GE22 GI23 GL18 GR27 HR21 HU28 IE22 IL23 IS26 IT27 JO30 KW30 KZ20 LB28 LI21 LT20 LU20 LV21 MC27 MD24 " +
    "ME22 MK19 MT31 NL18 NO15 PK24 PL28 PT25 QA29 RO24 RS22 SA24 SE24 SI19 SK24 SM27 TN24 TR26 UA29 XK20")
    .split(" ").map(entry => [entry.slice(0, 2), Number(entry.slice(2))]),
);

function hasIban(text: string): boolean {
  for (const match of text.matchAll(/(?<![A-Za-z0-9])[A-Z]{2}\d{2}(?= ?[A-Z0-9]{4})/g)) {
    const length = IBAN_LENGTHS.get(match[0].slice(0, 2));
    if (!length) continue;
    let iban = "";
    let i = match.index;
    while (iban.length < length && i < text.length) {
      const code = text.charCodeAt(i);
      if (isDigit(code) || (code >= 65 && code <= 90)) iban += text[i];
      // Printed form: a single space after every fourth character.
      else if (code !== 32 || iban.length % 4 !== 0 || text[i - 1] === " ") break;
      i++;
    }
    if (iban.length !== length || isAlnum(text.charCodeAt(i))) continue;
    let remainder = 0;
    for (const char of iban.slice(4) + iban.slice(0, 4)) {
      const value = parseInt(char, 36);
      remainder = (remainder * (value > 9 ? 100 : 10) + value) % 97;
    }
    if (remainder === 1) return true;
  }
  return false;
}

const TEXT_CHECKS: Array<[SecretOrPiiKind, (text: string) => boolean]> = [
  ["private_key", text => PRIVATE_KEY_RE.test(text)],
  ["api_key_token", text => API_KEY_RE.test(text) || AWS_SECRET_RE.test(text) || hasLabelledKey(text)],
  ["bearer_or_jwt", text => BEARER_RE.test(text) || LOWER_BEARER_RE.test(text) || hasJwt(text)],
  ["basic_auth", hasBasicAuth],
  ["password", hasPassword],
  ["email", hasEmail],
  ["ssn", text => SSN_RE.test(text)],
  ["credit_card", hasCardNumber],
  ["iban", hasIban],
];

/** The same text as a reader would see it: URL and JSON escapes decoded, look-alike characters folded. */
function decodeText(raw: string): string {
  let text = raw;
  if (text.includes("\\u")) text = text.replace(/\\{1,8}u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  if (text.includes("%")) text = text.replace(/%([2-7][0-9a-fA-F])/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  // eslint-disable-next-line no-control-regex
  if (/[^\x00-\x7f]/.test(text)) {
    text = text.normalize("NFKC").replace(/[\u00ad\u200b-\u200f\u2060\ufeff]/g, "").replace(/[\u2010-\u2015\u2212]/g, "-");
  }
  return text;
}

function scanText(raw: string, found: Set<SecretOrPiiKind>): void {
  if (raw.length < 6) return;
  // Tool output is often JSON inside a string. There, a line break is the two characters `\n`, and
  // the `n` would hide the start of the token that follows it.
  const text = decodeText(raw.includes("\\") ? raw.replace(/\\[nrtbf]/g, "  ") : raw);
  for (const [kind, matches] of TEXT_CHECKS) {
    if (!found.has(kind) && matches(text)) found.add(kind);
  }
}

/** Kinds of secret or personal data found anywhere in the value, including object keys. */
export function detectSecretOrPiiKinds(value: unknown): SecretOrPiiKind[] {
  const found = new Set<SecretOrPiiKind>();
  // An explicit stack, because a hostile trace can nest deeper than the call stack allows.
  const pending: unknown[] = [value];
  const seen = new Set<object>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (typeof current === "string") {
      if (!longNumbers.has(current)) scanText(current, found);
    }
    else if (typeof current === "number") {
      if (Number.isSafeInteger(current) && isCardNumber(String(current))) found.add("credit_card");
    } else if (current && typeof current === "object") {
      if (seen.has(current)) continue;
      seen.add(current);
      if (Array.isArray(current)) {
        for (const item of current) pending.push(item);
        continue;
      }
      for (const [key, item] of Object.entries(current)) {
        scanText(key, found);
        if (typeof item === "string" && PASSWORD_KEY_RE.test(key) && looksLikePassword(item)) found.add("password");
        if (typeof item === "string" && KEY_FIELD_RE.test(key) && looksLikeKey(item)) found.add("api_key_token");
        if (typeof item === "string" && AWS_SECRET_KEY_RE.test(key) && /^[A-Za-z0-9/+]{40}$/.test(item)) {
          found.add("api_key_token");
        }
        pending.push(item);
      }
    }
  }
  return TEXT_CHECKS.map(([kind]) => kind).filter(kind => found.has(kind));
}
