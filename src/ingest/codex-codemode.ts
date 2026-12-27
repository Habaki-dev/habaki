export interface ExtractedCodeModeCall {
  toolName: string;
  /** Statically parsed object literal argument, when the call's first arg is a static JS/JSON object literal. */
  staticArgs: Record<string, unknown> | null;
  /** True when at least one property value in the arg object used a dynamic JS expression/variable. */
  hasDynamicArgs: boolean;
}

export interface CodeModeAnalysis {
  isCodeMode: boolean;
  calls: ExtractedCodeModeCall[];
  /** True when the script uses `Promise.all` / `Promise.allSettled` across multiple tool calls. */
  isPromiseAllBatch: boolean;
  /** True when the script contains JS control flow / loops / functions outside simple straight-line calls. */
  hasControlFlow: boolean;
  /** True when all calls are static parallel siblings in a straight-line `Promise.all` batch. */
  canUnpackAsParallel: boolean;
}

function skipWsAndComments(src: string, pos: number): number {
  let i = pos;
  const n = src.length;
  while (i < n) {
    const ch = src[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      i += 2;
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i = Math.min(n, i + 2);
      continue;
    }
    break;
  }
  return i;
}

/** Templates nested deeper than this are read as unfinished, so an odd script can't overflow the stack. */
const MAX_TEMPLATE_DEPTH = 100;

function parseJsString(
  src: string,
  pos: number,
  nesting = 0,
): { value: string; next: number; dynamic?: boolean } | null {
  if (nesting > MAX_TEMPLATE_DEPTH) return null;
  const quote = src[pos];
  if (quote !== '"' && quote !== "'" && quote !== "`") return null;
  let i = pos + 1;
  let out = "";
  let dynamic = false;
  const n = src.length;

  while (i < n) {
    const ch = src[i]!;
    if (ch === "\\") {
      const next = src[i + 1];
      if (next === undefined) return null;
      if (next === "n") out += "\n";
      else if (next === "r") out += "\r";
      else if (next === "t") out += "\t";
      else if (next === "\\" || next === '"' || next === "'" || next === "`") out += next;
      else if (next === "u" && i + 5 < n && /^[0-9a-fA-F]{4}$/.test(src.slice(i + 2, i + 6))) {
        out += String.fromCharCode(parseInt(src.slice(i + 2, i + 6), 16));
        i += 4;
      } else {
        out += next;
      }
      i += 2;
      continue;
    }
    if (quote === "`" && ch === "$" && src[i + 1] === "{") {
      // Dynamic template interpolation: skip balanced braces and mark dynamic
      dynamic = true;
      i += 2;
      let depth = 1;
      while (i < n && depth > 0) {
        if (src[i] === '"' || src[i] === "'" || src[i] === "`") {
          const inner = parseJsString(src, i, nesting + 1);
          if (!inner) return null;
          i = inner.next;
          continue;
        }
        if (src[i] === "{") depth++;
        else if (src[i] === "}") depth--;
        i++;
      }
      continue;
    }
    if (ch === quote) {
      return { value: out, next: i + 1, dynamic };
    }
    out += ch;
    i++;
  }
  return null;
}

function skipBalancedExpression(src: string, pos: number, stopChars: Set<string>): number {
  let i = pos;
  const n = src.length;
  let paren = 0;
  let brace = 0;
  let bracket = 0;

  while (i < n) {
    i = skipWsAndComments(src, i);
    if (i >= n) break;
    const ch = src[i]!;
    if (paren === 0 && brace === 0 && bracket === 0 && stopChars.has(ch)) {
      return i;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const s = parseJsString(src, i);
      if (!s) return n;
      i = s.next;
      continue;
    }
    if (ch === "(") paren++;
    else if (ch === ")") {
      if (paren === 0) return i;
      paren--;
    } else if (ch === "{") brace++;
    else if (ch === "}") {
      if (brace === 0) return i;
      brace--;
    } else if (ch === "[") bracket++;
    else if (ch === "]") {
      if (bracket === 0) return i;
      bracket--;
    }
    i++;
  }
  return i;
}

interface ParseValResult {
  ok: boolean;
  value?: unknown;
  next: number;
  hasDynamic: boolean;
}

function parseStaticJsValue(src: string, pos: number, depth = 0): ParseValResult {
  if (depth > 8) {
    return { ok: false, next: skipBalancedExpression(src, pos, new Set([",", "}", "]", ")"])), hasDynamic: true };
  }
  let i = skipWsAndComments(src, pos);
  if (i >= src.length) return { ok: false, next: i, hasDynamic: true };

  const ch = src[i]!;
  if (ch === '"' || ch === "'" || ch === "`") {
    const s = parseJsString(src, i);
    if (!s) return { ok: false, next: src.length, hasDynamic: true };
    const after = skipWsAndComments(src, s.next);
    // Reject string concatenation (`"a" + b`) as dynamic
    if (src[after] === "+") {
      return { ok: false, next: skipBalancedExpression(src, i, new Set([",", "}", "]", ")"])), hasDynamic: true };
    }
    if (s.dynamic) {
      return { ok: false, next: s.next, hasDynamic: true };
    }
    return { ok: true, value: s.value, next: s.next, hasDynamic: false };
  }

  if (ch === "{") {
    return parseStaticJsObject(src, i, depth + 1);
  }

  if (ch === "[") {
    i++;
    const arr: unknown[] = [];
    let hasDynamic = false;
    let allStatic = true;
    while (i < src.length) {
      i = skipWsAndComments(src, i);
      if (src[i] === "]") {
        return { ok: allStatic, value: allStatic ? arr : undefined, next: i + 1, hasDynamic };
      }
      const elem = parseStaticJsValue(src, i, depth + 1);
      if (elem.ok) {
        arr.push(elem.value);
      } else {
        allStatic = false;
      }
      if (elem.hasDynamic) hasDynamic = true;
      i = skipWsAndComments(src, elem.next);
      if (src[i] === ",") {
        i++;
        continue;
      }
      if (src[i] === "]") {
        return { ok: allStatic, value: allStatic ? arr : undefined, next: i + 1, hasDynamic };
      }
      return { ok: false, next: skipBalancedExpression(src, i, new Set(["]"])) + 1, hasDynamic: true };
    }
    return { ok: false, next: src.length, hasDynamic: true };
  }

  // Primitives: true, false, null, numbers
  const slice = src.slice(i);
  const kw = /^(true|false|null)\b/.exec(slice);
  if (kw) {
    const val = kw[1] === "true" ? true : kw[1] === "false" ? false : null;
    return { ok: true, value: val, next: i + kw[1]!.length, hasDynamic: false };
  }
  const num = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?\b/.exec(slice);
  if (num) {
    const after = skipWsAndComments(src, i + num[0].length);
    if (after < src.length && /[+\-*/%]/.test(src[after]!)) {
      return { ok: false, next: skipBalancedExpression(src, i, new Set([",", "}", "]", ")"])), hasDynamic: true };
    }
    return { ok: true, value: Number(num[0]), next: i + num[0].length, hasDynamic: false };
  }

  return { ok: false, next: skipBalancedExpression(src, i, new Set([",", "}", "]", ")"])), hasDynamic: true };
}

function parseStaticJsObject(src: string, pos: number, depth = 0): ParseValResult {
  let i = skipWsAndComments(src, pos);
  if (src[i] !== "{") return { ok: false, next: i, hasDynamic: true };
  i++;

  const obj: Record<string, unknown> = {};
  let hasDynamic = false;
  let propCount = 0;

  while (i < src.length) {
    i = skipWsAndComments(src, i);
    if (src[i] === "}") {
      return { ok: true, value: obj, next: i + 1, hasDynamic };
    }
    // Spread (`...other`) marks dynamic
    if (src.slice(i, i + 3) === "...") {
      hasDynamic = true;
      i = skipBalancedExpression(src, i + 3, new Set([",", "}"]));
      if (src[i] === ",") i++;
      continue;
    }

    let key: string | null = null;
    const ch = src[i]!;
    if (ch === '"' || ch === "'") {
      const ks = parseJsString(src, i);
      if (!ks || ks.dynamic) {
        hasDynamic = true;
        i = skipBalancedExpression(src, i, new Set([",", "}"]));
        if (src[i] === ",") i++;
        continue;
      }
      key = ks.value;
      i = ks.next;
    } else {
      const id = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(src.slice(i));
      if (!id) {
        hasDynamic = true;
        i = skipBalancedExpression(src, i, new Set([",", "}"]));
        if (src[i] === ",") i++;
        continue;
      }
      key = id[0];
      i += key.length;
    }

    i = skipWsAndComments(src, i);
    if (src[i] !== ":") {
      // ES6 shorthand property `{ cmd }` -> dynamic variable value
      hasDynamic = true;
      if (src[i] === ",") i++;
      continue;
    }
    i++; // consume ':'

    const valRes = parseStaticJsValue(src, i, depth + 1);
    if (valRes.ok && key !== null) {
      obj[key] = valRes.value;
      propCount++;
    }
    if (!valRes.ok || valRes.hasDynamic) {
      hasDynamic = true;
    }
    i = skipWsAndComments(src, valRes.next);
    if (src[i] === ",") {
      i++;
      continue;
    }
    if (src[i] === "}") {
      return { ok: propCount > 0 || !hasDynamic, value: obj, next: i + 1, hasDynamic };
    }
    i = skipBalancedExpression(src, i, new Set([",", "}"]));
    if (src[i] === ",") i++;
  }

  return { ok: false, next: src.length, hasDynamic: true };
}

/**
 * Statically scans a Codex Code Mode JS `exec` snippet for `tools.<toolName>(...)` calls
 * without ever evaluating code. Ignores occurrences inside string literals and comments.
 */
export function analyzeCodexCodeModeScript(script: string): CodeModeAnalysis {
  const calls: ExtractedCodeModeCall[] = [];
  const n = script.length;
  let i = 0;
  let isPromiseAllBatch = false;
  let hasControlFlow = false;

  const CONTROL_FLOW_RE = /^(?:if|for|while|do|switch|try|catch|function|class)\b/;

  while (i < n) {
    const ch = script[i]!;
    if (ch === '"' || ch === "'" || ch === "`") {
      const s = parseJsString(script, i);
      i = s ? s.next : n;
      continue;
    }
    if (ch === "/" && script[i + 1] === "/") {
      i += 2;
      while (i < n && script[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && script[i + 1] === "*") {
      i += 2;
      while (i < n && !(script[i] === "*" && script[i + 1] === "/")) i++;
      i = Math.min(n, i + 2);
      continue;
    }

    // Detect arrow functions or ternary control flow outside strings/comments
    if (ch === "=" && script[i + 1] === ">") {
      hasControlFlow = true;
      i += 2;
      continue;
    }
    if (ch === "?" && script[i + 1] !== "." && script[i + 1] !== "?") {
      hasControlFlow = true;
    }

    const atIdentStart = i === 0 || !/[A-Za-z0-9_$.]/.test(script[i - 1]!);
    if (atIdentStart && CONTROL_FLOW_RE.test(script.slice(i))) {
      hasControlFlow = true;
    }
    if (
      atIdentStart &&
      (script.startsWith("Promise.all(", i) ||
        script.startsWith("Promise.allSettled(", i))
    ) {
      isPromiseAllBatch = true;
    }

    // Match word-boundary `tools.<ident>(`
    if (
      ch === "t" &&
      script.startsWith("tools.", i) &&
      atIdentStart
    ) {
      const afterDot = i + 6;
      const identMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)/.exec(script.slice(afterDot));
      if (identMatch) {
        const toolName = identMatch[1]!;
        const parenPos = skipWsAndComments(script, afterDot + toolName.length);
        if (script[parenPos] === "(") {
          const argStart = skipWsAndComments(script, parenPos + 1);
          let staticArgs: Record<string, unknown> | null = null;
          let hasDynamicArgs = false;

          if (script[argStart] === ")") {
            staticArgs = {};
          } else if (script[argStart] === "{") {
            const parsed = parseStaticJsObject(script, argStart, 0);
            if (parsed.value && typeof parsed.value === "object" && !Array.isArray(parsed.value)) {
              const obj = parsed.value as Record<string, unknown>;
              if (Object.keys(obj).length > 0 || !parsed.hasDynamic) {
                staticArgs = obj;
              }
            }
            hasDynamicArgs = parsed.hasDynamic;
          } else {
            hasDynamicArgs = true;
          }

          calls.push({ toolName, staticArgs, hasDynamicArgs });
          i = parenPos + 1;
          continue;
        }
      }
    }

    i++;
  }

  const canUnpackAsParallel =
    calls.length >= 2 &&
    isPromiseAllBatch &&
    !hasControlFlow &&
    calls.every((c) => c.staticArgs !== null && !c.hasDynamicArgs);

  return {
    isCodeMode: calls.length > 0,
    calls,
    isPromiseAllBatch,
    hasControlFlow,
    canUnpackAsParallel,
  };
}
