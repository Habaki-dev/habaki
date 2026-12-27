import { readFile } from "node:fs/promises";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { triageCases } from "../docs/protect-demo.mjs";
import { checkTracesAgainstContract } from "../src/analyze/check.js";
import { attachEfficiency } from "../src/analyze/efficiency.js";
import { analyzeTraces } from "../src/analyze/pipeline.js";
import { emptyConfig } from "../src/config.js";
import { normalizeTraceBundle, type RawTraceBundle } from "../src/ingest/normalizer.js";
import { reviewWorkflow } from "../src/protect/review.js";

const PAGE_PATH = path.resolve("docs/private-launch/index.html");

function relativeLuminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((idx) => {
    const channel = parseInt(hex.slice(idx, idx + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : Math.pow((channel + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function parseCssColorTokens(block: string): Record<string, string> {
  const tokens: Record<string, string> = {};
  for (const match of block.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)) {
    tokens[match[1]!] = match[2]!;
  }
  return tokens;
}

class MockElement {
  tagName: string;
  id = "";
  attrs = new Map<string, string>();
  classListSet = new Set<string>();
  children: MockElement[] = [];
  parent: MockElement | null = null;
  textContent = "";
  innerHTML = "";
  value = "";
  style: Record<string, string> = {};
  focused = false;

  constructor(tag: string, id = "", attrs: Record<string, string> = {}, classes: string[] = []) {
    this.tagName = tag.toUpperCase();
    this.id = id;
    for (const [k, v] of Object.entries(attrs)) this.attrs.set(k, v);
    for (const c of classes) this.classListSet.add(c);
  }

  get className(): string {
    return [...this.classListSet].join(" ");
  }

  set className(val: string) {
    this.classListSet = new Set(val.split(/\s+/).filter(Boolean));
  }

  classList = {
    add: (...names: string[]) => names.forEach((n) => this.classListSet.add(n)),
    remove: (...names: string[]) => names.forEach((n) => this.classListSet.delete(n)),
    toggle: (name: string, force?: boolean) => {
      const next = force ?? !this.classListSet.has(name);
      if (next) this.classListSet.add(name);
      else this.classListSet.delete(name);
      return next;
    },
    contains: (name: string) => this.classListSet.has(name),
  };

  appendChild(child: MockElement): MockElement {
    child.parent = this;
    this.children.push(child);
    return child;
  }

  removeChild(child: MockElement): MockElement {
    this.children = this.children.filter((c) => c !== child);
    child.parent = null;
    return child;
  }

  getAttribute(name: string): string | null {
    if (name === "id") return this.id || null;
    return this.attrs.get(name) ?? null;
  }

  setAttribute(name: string, value: string): void {
    if (name === "id") this.id = value;
    this.attrs.set(name, String(value));
  }

  focus(): void {
    this.focused = true;
  }

  select(): void {}

  matches(selector: string): boolean {
    if (selector.startsWith("#")) return this.id === selector.slice(1);
    if (selector.startsWith(".")) return this.classListSet.has(selector.slice(1));
    const attrEq = selector.match(/^\[([^=\]]+)="([^"]*)"\]$/);
    if (attrEq) return this.getAttribute(attrEq[1]!) === attrEq[2]!;
    const attrHas = selector.match(/^\[([^=\]]+)\]$/);
    if (attrHas) return this.attrs.has(attrHas[1]!);
    return false;
  }

  closest(selector: string): MockElement | null {
    let cur: MockElement | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parent;
    }
    return null;
  }

  querySelector(selector: string): MockElement | null {
    for (const child of this.children) {
      if (child.matches(selector)) return child;
      const found = child.querySelector(selector);
      if (found) return found;
    }
    return null;
  }
}

function buildInteractiveHarness(
  scriptSource: string,
  options: { clipboard?: { writeText: (t: string) => Promise<void> } | null; execCommandResult?: boolean } = {},
) {
  const byId = new Map<string, MockElement>();
  const allElements: MockElement[] = [];
  const reg = (tag: string, id = "", attrs: Record<string, string> = {}, classes: string[] = []) => {
    const el = new MockElement(tag, id, attrs, classes);
    if (id) byId.set(id, el);
    allElements.push(el);
    return el;
  };

  const documentElement = reg("html", "", { "data-theme": "light" });
  const body = reg("body");
  documentElement.appendChild(body);

  const themeBtn = reg("button", "themeBtn", { "aria-pressed": "false" }, ["theme-btn"]);
  themeBtn.appendChild(reg("span", "themeBtnLabel"));
  body.appendChild(themeBtn);

  const sheet = reg("div", "workbenchSheet", { "data-sim-state": "before" });
  const modeBeforeBtn = reg("button", "modeBeforeBtn", { "data-mode": "before", "aria-selected": "true" }, ["seg-btn"]);
  const modeAfterBtn = reg("button", "modeAfterBtn", { "data-mode": "after", "aria-selected": "false" }, ["seg-btn"]);
  const panel = reg("div", "workbenchPanel", { "aria-labelledby": "modeBeforeBtn" });
  sheet.appendChild(modeBeforeBtn);
  sheet.appendChild(modeAfterBtn);
  sheet.appendChild(panel);
  body.appendChild(sheet);

  for (const id of [
    "simCaption",
    "kpiErrors",
    "kpiErrorsSub",
    "kpiOutcomes",
    "kpiOutcomesSub",
    "kpiVerdict",
    "kpiVerdictSub",
    "kpiCost",
    "kpiCostSub",
    "barOk",
    "barFail",
    "suiteCallSummary",
    "detailHeading",
    "detailMeta",
    "proofCircuit",
    "causalFlow",
    "termExitBadge",
    "termOutput",
    "verdictPanel",
    "verdictBadges",
    "verdictTitle",
    "verdictDesc",
    "verdictAction",
    "verdictEvidenceLabel",
    "verdictEvidence",
    "toast",
    "liveAnnounce",
  ]) {
    body.appendChild(reg("div", id));
  }

  const caseList = reg("div", "caseList");
  const caseRows: Record<string, MockElement> = {};
  for (const id of ["t1", "t2", "t3", "t4"]) {
    const row = reg("button", "", { "data-case": id, "aria-pressed": id === "t4" ? "true" : "false" }, ["case-row"]);
    if (id === "t4") {
      row.appendChild(reg("span", "rowT4Status"));
      row.appendChild(reg("div", "rowT4Steps"));
    }
    caseList.appendChild(row);
    caseRows[id] = row;
  }
  body.appendChild(caseList);

  const verdictTabs: Record<string, MockElement> = {};
  for (const key of ["missing", "uncorrelated", "timeout", "ack"]) {
    const tab = reg("button", `vtab-${key}`, { "data-verdict": key, "aria-selected": key === "missing" ? "true" : "false" }, ["verdict-tab"]);
    body.appendChild(tab);
    verdictTabs[key] = tab;
  }

  const copyBtn = reg("button", "copyDemoBtn", { "data-copy": "habaki protect --demo" }, ["cmd-chip"]);
  const copyTextSpan = reg("span", "", {}, ["cmd-text"]);
  copyTextSpan.textContent = "$habaki protect --demo";
  const copyLabel = reg("span", "", {}, ["cmd-copy"]);
  copyLabel.textContent = "Copy";
  copyBtn.appendChild(copyTextSpan);
  copyBtn.appendChild(copyLabel);
  body.appendChild(copyBtn);

  const listeners: Record<string, Array<(e: unknown) => void>> = {};
  const execCommandCalls: string[] = [];

  const mockDocument = {
    documentElement,
    body,
    getElementById: (id: string) => byId.get(id) ?? null,
    createElement: (tag: string) => new MockElement(tag),
    createRange: () => ({ selectNodeContents: () => {} }),
    execCommand: (cmd: string) => {
      execCommandCalls.push(cmd);
      return options.execCommandResult ?? true;
    },
    querySelector: (selector: string) => {
      const m = selector.match(/^#caseList \[data-case="([^"]+)"\]$/);
      if (m) return caseRows[m[1]!] ?? null;
      const v = selector.match(/^\[data-verdict="([^"]+)"\]$/);
      if (v) return verdictTabs[v[1]!] ?? null;
      return allElements.find((el) => el.matches(selector)) ?? null;
    },
    querySelectorAll: (selector: string) => {
      if (selector === "#caseList .case-row") return Object.values(caseRows);
      if (selector === ".verdict-tab") return Object.values(verdictTabs);
      return allElements.filter((el) => el.matches(selector));
    },
    addEventListener: (event: string, fn: (e: unknown) => void) => {
      (listeners[event] ??= []).push(fn);
    },
  };

  const mockWindow = {
    getSelection: () => ({ removeAllRanges: () => {}, addRange: () => {} }),
  };

  runInNewContext(scriptSource, {
    document: mockDocument,
    window: mockWindow,
    navigator: options.clipboard ? { clipboard: options.clipboard } : {},
    setTimeout: (fn: () => void, _ms?: number) => {
      // Hold timers instead of auto-firing immediately so UI feedback state can be asserted.
      void fn;
      return 1;
    },
    clearTimeout: () => {},
  });

  const dispatch = (type: string, eventObj: Record<string, unknown>) => {
    for (const fn of listeners[type] ?? []) fn(eventObj);
  };

  return {
    byId,
    documentElement,
    modeBeforeBtn,
    modeAfterBtn,
    caseRows,
    verdictTabs,
    copyBtn,
    copyLabel,
    execCommandCalls,
    click: (target: MockElement) => dispatch("click", { target }),
    keydown: (key: string, target: MockElement = body) => {
      let prevented = false;
      dispatch("keydown", {
        key,
        target,
        preventDefault: () => {
          prevented = true;
        },
      });
      return prevented;
    },
  };
}

describe("Private pre-release landing page and interactive demo (docs/private-launch/index.html)", () => {
  it("is strictly self-contained, offline CSP-guarded, package-excluded, and free of forms/trackers/dead links", async () => {
    const html = await readFile(PAGE_PATH, "utf8");
    const pkg = JSON.parse(await readFile(path.resolve("package.json"), "utf8")) as {
      version: string;
      files: string[];
    };

    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(html).toContain('charset="utf-8"');
    expect(html).toContain('name="viewport"');
    expect(html).toContain(
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:;",
    );
    expect(html).toContain('href="data:image/svg+xml,');
    // 4-square brand mark in favicon and header
    expect(html).toContain("%230F5F59");
    expect(html).toContain("%23131518");
    expect(html).toContain('class="brand-mark"');

    // Zero external network assets, trackers, forms, or runtime networking calls
    expect(html).not.toMatch(/<(?:script|link|img|iframe)[^>]+(?:https?:|\/\/)/i);
    expect(html).not.toMatch(/https?:\/\//i);
    expect(html).not.toMatch(/url\(\s*['"]?(?:https?:|\/\/)/i);
    expect(html).not.toMatch(/<(?:form|input|textarea|iframe)\b/i);
    expect(html).not.toMatch(/\b(?:fetch|XMLHttpRequest|WebSocket|sendBeacon|EventSource)\s*\(/);

    // Every anchor link must be either an in-page hash pointing to an existing element id
    // or a verified relative sibling link (such as ../showcase/index.html)
    const hrefs = [...html.matchAll(/\bhref="([^"]+)"/g)].map((m) => m[1]!);
    const nonFaviconHrefs = hrefs.filter((h) => !h.startsWith("data:image/svg+xml,"));
    expect(nonFaviconHrefs.length).toBeGreaterThan(0);
    for (const href of nonFaviconHrefs) {
      if (href.startsWith("#")) {
        const targetId = href.slice(1);
        expect(html).toContain(`id="${targetId}"`);
      } else {
        expect(href).toBe("../showcase/index.html");
      }
    }

    // Excluded from npm tarball manifest
    expect(pkg.files.some((f) => f.includes("private-launch"))).toBe(false);

    // Tarball & Node 22+ instructions present, never an install of habaki without a version
    expect(html).toContain(`habaki-${pkg.version}.tgz`);
    expect(html).toContain("Node 22+");
    expect(html).toContain("habaki protect --demo");
    expect(html).toContain("Based on habaki protect --demo output, shortened");
    expect(html).not.toMatch(/HTTP[- ]200|zero[- ]PII|Matching habaki protect/i);
    expect(html).not.toMatch(/\b(?:npx|npm (?:install|i|exec))\s+(?:-\S+\s+)*["']?habaki\b(?!@\d)/);
  });

  it("matches verified ground-truth counts and cost estimates from the actual habaki protect --demo engine", async () => {
    const html = await readFile(PAGE_PATH, "utf8");
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const config = emptyConfig();
      const cases = triageCases();
      const norm = (t: RawTraceBundle) => normalizeTraceBundle(t, config);
      const train = cases.train.map(norm);
      const held = cases.holdout.map(norm);
      const stopped = cases.stopped.map(norm);
      const clean = [...train, ...held];

      const contract = reviewWorkflow(train, held, config, { successEquals: true });
      const brokenCheck = checkTracesAgainstContract(stopped, contract, { config, strictWarnings: true });
      const fixedCheck = checkTracesAgainstContract(clean, contract, { config, strictWarnings: true });
      const brokenReport = analyzeTraces(stopped, { source: "file", config });
      attachEfficiency(brokenReport, stopped, contract, config);
      const fixedReport = analyzeTraces(clean, { source: "file", config });
      attachEfficiency(fixedReport, clean, contract, config);

      const brokenCalls = brokenReport.toolsObserved.reduce((sum, t) => sum + t.callCount, 0);
      const brokenErrors = brokenReport.toolsObserved.reduce((sum, t) => sum + t.errorCount, 0);
      const fixedCalls = fixedReport.toolsObserved.reduce((sum, t) => sum + t.callCount, 0);
      const fixedErrors = fixedReport.toolsObserved.reduce((sum, t) => sum + t.errorCount, 0);

      expect(brokenCalls).toBe(11);
      expect(brokenErrors).toBe(0);
      expect(brokenCheck.outcomes?.succeeded).toBe(3);
      expect(brokenCheck.outcomes?.eligible).toBe(4);
      expect(brokenCheck.violations[0]?.kind).toBe("outcome_missing");

      expect(fixedCalls).toBe(12);
      expect(fixedErrors).toBe(0);
      expect(fixedCheck.outcomes?.succeeded).toBe(4);
      expect(fixedCheck.outcomes?.eligible).toBe(4);

      const money = new Intl.NumberFormat("en-US", {
        style: "currency",
        currency: "USD",
        maximumFractionDigits: 4,
      });
      const brokenTotal = money.format(brokenReport.summary.efficiency!.estimatedTotalUsd!);
      const brokenUnit = money.format(brokenReport.summary.efficiency!.usdPerCompletion!);
      const fixedTotal = money.format(fixedReport.summary.efficiency!.estimatedTotalUsd!);
      const fixedUnit = money.format(fixedReport.summary.efficiency!.usdPerCompletion!);

      expect(html).toContain(`0 / ${brokenCalls} calls`);
      expect(html).toContain(`0 / ${fixedCalls} calls`);
      expect(html).toContain("3/4 completed");
      expect(html).toContain("4/4 completed");
      expect(html).toContain("outcome_missing");
      expect(html).toContain("cli:gh:pr:view");
      expect(html).toContain("mcp__slack__post_message");
      expect(html).toContain("$.issueId");
      expect(html).toContain("$.ok");

      // Exact demo cost figures must appear and be explicitly marked as estimates
      expect(html).toContain(`${brokenUnit} est.`);
      expect(html).toContain(`${brokenTotal} est.`);
      expect(html).toContain(`${fixedUnit} est.`);
      expect(html).toContain(`${fixedTotal} est.`);
      expect(html).toMatch(/Cost figures are estimates/i);

      // Required positioning, verdict separation, and explicit limits
      expect(html).toContain("Langfuse JSON");
      expect(html).toContain("OTLP JSONL");
      expect(html).toContain("outcome_timeout");
      expect(html).toContain("outcome_ack_unknown");
      expect(html).toContain("write_precondition_uncorrelated");
      expect(html).toContain("unverified");
      expect(html).toMatch(/destination queue|routing policy/i);
      expect(html).toMatch(/excluded/i);
      expect(html).toMatch(/cannot prove.*external|cannot prove.*downstream/i);
      expect(html).toMatch(/complementing, not replacing/i);
      // Claim only what the contract checks, and match the blocking default for uncertainty.
      expect(html).not.toMatch(/right record|stale or cross-case/i);
      expect(html).toContain("must use an ID returned by an earlier completed lookup");
      expect(html).toContain("that lookup may itself have fetched the wrong record");
      expect(html).not.toContain("--strict-warnings");
    } finally {
      logSpy.mockRestore();
    }
  });

  it("satisfies WCAG AA (>= 4.5:1) contrast across all light and dark theme token pairs", async () => {
    const html = await readFile(PAGE_PATH, "utf8");
    const lightBlock = html.match(/\[data-theme="light"\]\s*\{([\s\S]*?)\}/)?.[1];
    const darkBlock = html.match(/\[data-theme="dark"\]\s*\{([\s\S]*?)\}/)?.[1];
    expect(lightBlock).toBeDefined();
    expect(darkBlock).toBeDefined();

    const themes = {
      light: parseCssColorTokens(lightBlock!),
      dark: parseCssColorTokens(darkBlock!),
    };
    const pairs: ReadonlyArray<readonly [string, string]> = [
      ["ink", "bg"],
      ["ink", "surface"],
      ["ink", "surface-subtle"],
      ["ink", "bg-recessed"],
      ["ink-2", "bg"],
      ["ink-2", "surface"],
      ["ink-2", "surface-subtle"],
      ["ink-2", "bg-recessed"],
      ["ink-3", "bg"],
      ["ink-3", "surface"],
      ["ink-3", "surface-subtle"],
      ["ink-3", "bg-recessed"],
      ["accent", "bg"],
      ["accent", "surface"],
      ["accent", "accent-soft"],
      ["accent-peak", "accent-soft"],
      ["ok", "surface"],
      ["ok", "ok-soft"],
      ["warn", "surface"],
      ["warn", "warn-soft"],
      ["danger", "surface"],
      ["danger", "danger-soft"],
      ["cmd-ink", "cmd-bg"],
      ["cmd-muted", "cmd-bg"],
      ["cmd-ok", "cmd-bg"],
    ];

    for (const [themeName, tokens] of Object.entries(themes)) {
      for (const [fg, bg] of pairs) {
        expect(tokens[fg], `${themeName}: missing --${fg}`).toBeDefined();
        expect(tokens[bg], `${themeName}: missing --${bg}`).toBeDefined();
        const ratio = contrastRatio(tokens[fg]!, tokens[bg]!);
        expect(ratio, `${themeName} --${fg} on --${bg} (${ratio.toFixed(2)}:1)`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("starts on the missed-post state and supports before/after toggle, case inspection, keyboard controls, verdict tabs, and copy fallback", async () => {
    const html = await readFile(PAGE_PATH, "utf8");
    const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    expect(script).toBeDefined();

    const copiedViaClipboard: string[] = [];
    const h = buildInteractiveHarness(script!, {
      clipboard: {
        writeText: async (text: string) => {
          copiedViaClipboard.push(text);
        },
      },
    });

    // Initial state shows the missed post (3/4 completed, 0/11 errors, case:t4 selected)
    expect(h.byId.get("workbenchSheet")?.getAttribute("data-sim-state")).toBe("before");
    expect(h.modeBeforeBtn.getAttribute("aria-selected")).toBe("true");
    expect(h.modeAfterBtn.getAttribute("aria-selected")).toBe("false");
    expect(h.byId.get("kpiErrors")?.textContent).toBe("0 / 11 calls");
    expect(h.byId.get("kpiOutcomes")?.textContent).toBe("3/4 completed");
    expect(h.byId.get("kpiVerdict")?.textContent).toBe("outcome_missing");
    expect(h.byId.get("kpiCost")?.textContent).toBe("$0.5571 est.");
    expect(h.byId.get("detailHeading")?.textContent).toContain("case:t4");
    expect(h.byId.get("causalFlow")?.innerHTML).toContain("Not called");

    // Keyboard shortcut '2' switches to After (post restored, 4/4 completed, 0/12 errors)
    h.keydown("2");
    expect(h.byId.get("workbenchSheet")?.getAttribute("data-sim-state")).toBe("after");
    expect(h.modeAfterBtn.getAttribute("aria-selected")).toBe("true");
    expect(h.byId.get("kpiErrors")?.textContent).toBe("0 / 12 calls");
    expect(h.byId.get("kpiOutcomes")?.textContent).toBe("4/4 completed");
    expect(h.byId.get("kpiVerdict")?.textContent).toBe("All rules passed");
    expect(h.byId.get("kpiCost")?.textContent).toBe("$0.4577 est.");
    expect(h.byId.get("proofCircuit")?.innerHTML).toContain("$.ok === true");
    expect(h.byId.get("termOutput")?.innerHTML).toContain("PASS · 4/4 completed");
    expect(h.byId.get("liveAnnounce")?.textContent).toContain("4 of 4 completed");

    // ArrowLeft on focused mode tab toggles back to Before and moves focus
    const prevented = h.keydown("ArrowLeft", h.modeAfterBtn);
    expect(prevented).toBe(true);
    expect(h.byId.get("workbenchSheet")?.getAttribute("data-sim-state")).toBe("before");
    expect(h.modeBeforeBtn.focused).toBe(true);

    // Inspecting cases by click and ArrowDown inside #caseList
    h.click(h.caseRows.t1!);
    expect(h.byId.get("detailHeading")?.textContent).toContain("case:t1");
    expect(h.byId.get("detailHeading")?.textContent).toContain("PR #412");
    expect(h.byId.get("causalFlow")?.innerHTML).toContain("ENG-412");

    h.keydown("ArrowDown", h.caseRows.t1!);
    expect(h.byId.get("detailHeading")?.textContent).toContain("case:t2");
    expect(h.caseRows.t2!.focused).toBe(true);

    // Verdict explorer separates hard failures from unverified outcomes
    h.click(h.verdictTabs.timeout!);
    expect(h.byId.get("verdictPanel")?.getAttribute("aria-labelledby")).toBe("vtab-timeout");
    expect(h.byId.get("verdictBadges")?.innerHTML).toContain("Unverified");
    expect(h.byId.get("verdictBadges")?.innerHTML).toContain("outcome_timeout");

    h.keydown("ArrowRight", h.verdictTabs.timeout!);
    expect(h.byId.get("verdictPanel")?.getAttribute("aria-labelledby")).toBe("vtab-ack");
    expect(h.byId.get("verdictBadges")?.innerHTML).toContain("outcome_ack_unknown");

    // Theme toggle via keyboard 'T'
    expect(h.documentElement.getAttribute("data-theme")).toBe("light");
    h.keydown("T");
    expect(h.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(h.byId.get("themeBtn")?.getAttribute("aria-pressed")).toBe("true");
    h.keydown("t");
    expect(h.documentElement.getAttribute("data-theme")).toBe("light");

    // Copy button uses navigator.clipboard.writeText when available
    h.click(h.copyBtn);
    await Promise.resolve();
    expect(copiedViaClipboard).toEqual(["habaki protect --demo"]);
    expect(h.copyLabel.textContent).toBe("Copied");
    expect(h.byId.get("toast")?.textContent).toContain("Copied: habaki protect --demo");

    // Copy fallback uses execCommand("copy") when navigator.clipboard is absent
    const fallbackHarness = buildInteractiveHarness(script!, { clipboard: null, execCommandResult: true });
    fallbackHarness.click(fallbackHarness.copyBtn);
    expect(fallbackHarness.execCommandCalls).toEqual(["copy"]);
    expect(fallbackHarness.copyLabel.textContent).toBe("Copied");
    expect(fallbackHarness.byId.get("toast")?.textContent).toContain("Copied: habaki protect --demo");

    // Manual selection fallback when clipboard & execCommand both fail
    const manualHarness = buildInteractiveHarness(script!, { clipboard: null, execCommandResult: false });
    manualHarness.click(manualHarness.copyBtn);
    expect(manualHarness.byId.get("toast")?.textContent).toContain("Ctrl/Cmd+C");
  });
});
