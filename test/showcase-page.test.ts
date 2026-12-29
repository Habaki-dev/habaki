import { readFile } from "node:fs/promises";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { auditCatalogFile } from "../src/analyze/schema-audit.js";

const SHOWCASE_PATH = path.resolve("docs/showcase/index.html");
const PRIVATE_LAUNCH_PATH = path.resolve("docs/private-launch/index.html");
const DEMO_CATALOG_PATH = path.resolve("examples/demo-mcp-catalog.json");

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
  disabled = false;
  width = 0;
  height = 0;
  focused = false;
  clicked = false;
  listeners: Record<string, Array<(e: unknown) => void>> = {};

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

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  getContext(type: string) {
    if (type !== "2d") return null;
    return {
      clearRect: () => {},
      drawImage: () => {},
    };
  }

  toDataURL(mime: string): string {
    return `data:${mime};base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB`;
  }

  addEventListener(event: string, fn: (e: unknown) => void): void {
    (this.listeners[event] ??= []).push(fn);
  }

  focus(): void {
    this.focused = true;
  }

  select(): void {}

  click(): void {
    this.clicked = true;
  }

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

function buildShowcaseHarness(scriptSource: string) {
  const byId = new Map<string, MockElement>();
  const allElements: MockElement[] = [];
  const createdElements: MockElement[] = [];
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

  // Section 01: Silent Bug Gallery
  const bugWorkbench = reg("div", "bugWorkbench", { "data-bug-state": "before" });
  const bugBeforeBtn = reg("button", "bugBeforeBtn", { "data-bug-mode": "before", "aria-selected": "true" }, ["seg-btn"]);
  const bugAfterBtn = reg("button", "bugAfterBtn", { "data-bug-mode": "after", "aria-selected": "false" }, ["seg-btn"]);
  const bugInspectorPanel = reg("div", "bugInspectorPanel", { "aria-labelledby": "bugBeforeBtn" });
  bugWorkbench.appendChild(bugBeforeBtn);
  bugWorkbench.appendChild(bugAfterBtn);
  bugWorkbench.appendChild(bugInspectorPanel);

  const bugList = reg("div", "bugList");
  const bugCards: Record<string, MockElement> = {};
  const bugPills: Record<string, MockElement> = {};
  for (const id of ["t8", "t9", "t16", "t14", "t13", "t10", "t7"]) {
    const card = reg("button", `btab-${id}`, { "data-bug": id, "aria-selected": id === "t8" ? "true" : "false" }, ["bug-card"]);
    const pill = reg("span", "", { "data-bug-pill": id }, ["status-pill"]);
    card.appendChild(pill);
    bugList.appendChild(card);
    bugCards[id] = card;
    bugPills[id] = pill;
  }
  bugWorkbench.appendChild(bugList);
  body.appendChild(bugWorkbench);

  const copyFixPromptBtn = reg("button", "copyFixPromptBtn");
  body.appendChild(copyFixPromptBtn);

  // Section 02: MCP Schema Grader
  const presetBtns: Record<string, MockElement> = {};
  for (const [id, key] of [
    ["presetBloatedBtn", "bloated"],
    ["presetHardenedBtn", "hardened"],
    ["presetMonolithBtn", "monolith"],
  ] as const) {
    const btn = reg("button", id, { "data-preset": key, "aria-pressed": key === "bloated" ? "true" : "false" }, ["preset-btn"]);
    body.appendChild(btn);
    presetBtns[key] = btn;
  }
  const schemaDropZone = reg("div", "schemaDropZone");
  const schemaJsonInput = reg("textarea", "schemaJsonInput");
  schemaDropZone.appendChild(schemaJsonInput);
  body.appendChild(schemaDropZone);

  const gradeJsonBtn = reg("button", "gradeJsonBtn");
  const chooseJsonFileBtn = reg("button", "chooseJsonFileBtn");
  const schemaFileInput = reg("input", "schemaFileInput", { type: "file" }) as MockElement & {
    files?: Array<{ name: string; content: string }>;
  };
  const downloadBadgeBtn = reg("button", "downloadBadgeBtn");
  const downloadPngBtn = reg("button", "downloadPngBtn");
  const copyShareSummaryBtn = reg("button", "copyShareSummaryBtn");
  const badgePreviewImg = reg("img", "badgePreviewImg");
  body.appendChild(gradeJsonBtn);
  body.appendChild(chooseJsonFileBtn);
  body.appendChild(schemaFileInput);
  body.appendChild(downloadBadgeBtn);
  body.appendChild(downloadPngBtn);
  body.appendChild(copyShareSummaryBtn);
  body.appendChild(badgePreviewImg);

  // Section 03: Cost Paradox Explorer
  const paradoxPresetBtns: Record<string, MockElement> = {};
  for (const [id, key] of [
    ["pPresetDemoBtn", "demo"],
    ["pPresetModelBtn", "model"],
    ["pPresetRetryBtn", "retry"],
  ] as const) {
    const btn = reg("button", id, { "data-paradox": key, "aria-pressed": key === "demo" ? "true" : "false" }, ["preset-btn"]);
    body.appendChild(btn);
    paradoxPresetBtns[key] = btn;
  }
  const sliderRuns = reg("input", "sliderRuns", { type: "range" });
  const sliderBaseRate = reg("input", "sliderBaseRate", { type: "range" });
  const sliderCandRate = reg("input", "sliderCandRate", { type: "range" });
  const sliderBillDelta = reg("input", "sliderBillDelta", { type: "range" });
  body.appendChild(sliderRuns);
  body.appendChild(sliderBaseRate);
  body.appendChild(sliderCandRate);
  body.appendChild(sliderBillDelta);

  // Display / output slots across all sections
  for (const id of [
    "bugModeCaption",
    "bugSuiteSummary",
    "bugDetailHeader",
    "bugDetailMeta",
    "bugHeadline",
    "bugDesc",
    "bugStatusBadge",
    "bugVisualDiff",
    "bugTimeline",
    "bugCliBadge",
    "bugCliOutput",
    "schemaError",
    "gradeTile",
    "gradeLetter",
    "gradeScore",
    "schemaSizeVal",
    "schemaToolsVal",
    "schema30TurnVal",
    "schemaCostVal",
    "schemaAnnVal",
    "schemaAnnSub",
    "schemaRiskVal",
    "schemaRiskSub",
    "deferralBanner",
    "bloatList",
    "findingsHeading",
    "findingsList",
    "sliderRunsVal",
    "sliderBaseRateVal",
    "sliderCandRateVal",
    "sliderBillDeltaVal",
    "paradoxVerdictBanner",
    "paradoxTotalPill",
    "paradoxUnitPill",
    "pTotalBaseLbl",
    "pTotalCandLbl",
    "pUnitBaseLbl",
    "pUnitCandLbl",
    "pTotalBaseVal",
    "pTotalCandVal",
    "pUnitBaseVal",
    "pUnitCandVal",
    "pTotalBaseBar",
    "pTotalCandBar",
    "pUnitBaseBar",
    "pUnitCandBar",
    "toast",
    "liveAnnounce",
  ]) {
    body.appendChild(reg("div", id));
  }

  const copyHeroCmdBtn = reg("button", "copyHeroCmdBtn", { "data-copy": "habaki showcase --open" }, ["cmd-chip"]);
  const copyHeroLbl = reg("span", "", {}, ["cmd-copy"]);
  copyHeroLbl.textContent = "Copy";
  copyHeroCmdBtn.appendChild(copyHeroLbl);
  body.appendChild(copyHeroCmdBtn);

  const listeners: Record<string, Array<(e: unknown) => void>> = {};
  const copiedTexts: string[] = [];

  const mockDocument = {
    documentElement,
    body,
    getElementById: (id: string) => byId.get(id) ?? null,
    createElement: (tag: string) => {
      const el = new MockElement(tag);
      createdElements.push(el);
      return el;
    },
    execCommand: () => true,
    querySelector: (selector: string) => allElements.find((el) => el.matches(selector)) ?? null,
    querySelectorAll: (selector: string) => {
      if (selector === "#bugList .bug-card") return Object.values(bugCards);
      return allElements.filter((el) => el.matches(selector));
    },
    addEventListener: (event: string, fn: (e: unknown) => void) => {
      (listeners[event] ??= []).push(fn);
    },
  };

  const loadedImages: Array<{ src: string }> = [];
  class MockImage {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    private _src = "";
    get src() {
      return this._src;
    }
    set src(val: string) {
      this._src = val;
      loadedImages.push({ src: val });
      if (this.onload) this.onload();
    }
  }

  class MockFileReader {
    onload: (() => void) | null = null;
    result: string | null = null;
    readAsText(file: { content?: string }) {
      this.result = file.content ?? "";
      if (this.onload) this.onload();
    }
  }

  runInNewContext(scriptSource, {
    document: mockDocument,
    window: {},
    Image: MockImage,
    FileReader: MockFileReader,
    navigator: {
      clipboard: {
        writeText: async (text: string) => {
          copiedTexts.push(text);
        },
      },
    },
    setTimeout: (_fn: () => void) => 1,
    clearTimeout: () => {},
  });

  const dispatch = (type: string, eventObj: Record<string, unknown>) => {
    for (const fn of listeners[type] ?? []) fn(eventObj);
  };

  return {
    byId,
    documentElement,
    createdElements,
    loadedImages,
    copiedTexts,
    bugBeforeBtn,
    bugAfterBtn,
    bugCards,
    bugPills,
    copyFixPromptBtn,
    presetBtns,
    schemaJsonInput,
    gradeJsonBtn,
    chooseJsonFileBtn,
    schemaFileInput,
    downloadBadgeBtn,
    downloadPngBtn,
    copyShareSummaryBtn,
    badgePreviewImg,
    paradoxPresetBtns,
    sliderRuns,
    sliderBaseRate,
    sliderCandRate,
    sliderBillDelta,
    copyHeroCmdBtn,
    click: (target: MockElement) => dispatch("click", { target }),
    input: (target: MockElement) => dispatch("input", { target }),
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

describe("Public Interactive Showcase & Offline MCP Schema Grader (docs/showcase/index.html)", () => {
  it("is strictly offline, CSP-locked, zero external URLs/network calls, valid in-page anchors, and excluded from npm package", async () => {
    const html = await readFile(SHOWCASE_PATH, "utf8");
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
    expect(html).toContain('class="brand-logo"');

    // Social preview tags (crawlers only; never trigger browser loads) + 1200x630 PNG exists
    expect(html).toContain('property="og:image" content="https://habaki-dev.github.io/habaki/og-card.png"');
    expect(html).toContain('name="twitter:card" content="summary_large_image"');
    const ogPng = await readFile(path.resolve("docs/showcase/og-card.png"));
    expect(ogPng.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(ogPng.readUInt32BE(16)).toBe(1200);
    expect(ogPng.readUInt32BE(20)).toBe(630);

    // Strictly zero external resource loads, zero network APIs, zero forms or iframes
    expect(html).not.toMatch(/<(?:script|link|img|iframe)[^>]+(?:https?:|\/\/)/i);
    expect(html).not.toMatch(/url\(\s*['"]?(?:https?:|\/\/)/i);
    expect(html).not.toMatch(/<(?:form|iframe)\b/i);
    expect(html).not.toMatch(/\b(?:fetch|XMLHttpRequest|WebSocket|sendBeacon|EventSource)\s*\(/);

    // Every static href must be an in-page #hash pointing to an existing id, the data-URI favicon,
    // or an allowlisted GitHub navigation link
    const allowedExternalHrefs = new Set([
      "https://github.com/habaki-dev/habaki",
      "https://github.com/habaki-dev/habaki/issues",
    ]);
    const hrefs = [...html.matchAll(/\bhref="([^"]+)"/g)].map((m) => m[1]!);
    const nonFaviconHrefs = hrefs.filter((h) => !h.startsWith("data:image/svg+xml,"));
    expect(nonFaviconHrefs.length).toBeGreaterThanOrEqual(8);
    let inPageCount = 0;
    let externalNavCount = 0;
    for (const href of nonFaviconHrefs) {
      if (href.startsWith("#")) {
        inPageCount++;
        expect(html).toContain(`id="${href.slice(1)}"`);
      } else {
        externalNavCount++;
        expect(allowedExternalHrefs.has(href), `Unexpected external href: ${href}`).toBe(true);
      }
    }
    expect(inPageCount).toBeGreaterThanOrEqual(5);
    expect(externalNavCount).toBeGreaterThanOrEqual(3);

    // Every external navigation anchor must set rel="noopener noreferrer"
    for (const match of html.matchAll(/<a\b[^>]*href="https:\/\/[^"]+"[^>]*>/g)) {
      expect(match[0]).toContain('rel="noopener noreferrer"');
    }

    // Strictly zero em dashes anywhere in the showcase page
    expect(html).not.toContain("—");

    // Excluded from npm package tarball files (docs/assets/showcase-card.svg is a separate README visual)
    expect(pkg.files.some((f) => f.includes("docs/showcase"))).toBe(false);

    // Never an install of habaki without a version, no banned phrasing
    expect(html).toContain(`habaki@${pkg.version}`);
    expect(html).not.toMatch(/\b(?:npx|npm (?:install|i|exec))\s+(?:-\S+\s+)*["']?habaki\b(?!@\d)/);
    expect(html).toMatch(/npm install [^'<]*habaki@\d/);
    expect(html).not.toContain("isn't on the public npm registry yet");

    // Wording ruled out by the positioning and docs audits
    expect(html).not.toMatch(/HTTP[- ]200|zero HTTP errors|real failure|zero[- ]PII|100% offline|Exact habaki check/i);
    expect(html).toContain("Based on habaki check output, shortened");
    expect(html).not.toMatch(/right record|stale or cross-case/i);

    // Exact scenario counts, clean draft label, and dogfood MCP self-audit proof
    expect(html).toContain("4 failed · 2 unverified · 1 draft clean");
    expect(html).not.toContain("5 failed · 2 unverified");
    expect(html).toContain("0 calls · clean");
    expect(html).not.toContain("0/0 clean");
    expect(html).toContain("Grade A (91/100)");
    expect(html).toContain('habaki schema-audit --offline --mcp-cmd "habaki mcp"');

    // Quickstart commands include protect before check and create audit.json before habaki share
    expect(html).toContain("habaki protect --file traces.jsonl --out ./review");
    expect(html).not.toContain("--from-check check.json");
    expect(html).toContain("Download PNG (1200×630 for X / LinkedIn)");
  });

  it("satisfies WCAG AA (>= 4.5:1) contrast across ALL light and dark theme token pairs", async () => {
    const html = await readFile(SHOWCASE_PATH, "utf8");
    const lightBlock = html.match(/\[data-theme="light"\]\s*\{([\s\S]*?)\}/)?.[1];
    const darkBlock = html.match(/\[data-theme="dark"\]\s*\{([\s\S]*?)\}/)?.[1];
    expect(lightBlock).toBeDefined();
    expect(darkBlock).toBeDefined();

    const themes = {
      light: parseCssColorTokens(lightBlock!),
      dark: parseCssColorTokens(darkBlock!),
    };
    const commonPairs: ReadonlyArray<readonly [string, string]> = [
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
      const extraPairs: ReadonlyArray<readonly [string, string]> =
        themeName === "light" ? [["surface", "accent"]] : [["bg", "accent"]];
      for (const [fg, bg] of [...commonPairs, ...extraPairs]) {
        expect(tokens[fg], `${themeName}: missing --${fg}`).toBeDefined();
        expect(tokens[bg], `${themeName}: missing --${bg}`).toBeDefined();
        const ratio = contrastRatio(tokens[fg]!, tokens[bg]!);
        expect(ratio, `${themeName} --${fg} on --${bg} (${ratio.toFixed(2)}:1)`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("supports switching all 7 silent-bug cases, Before/After repair mode, coding-agent fix prompt copy, and keyboard controls", async () => {
    const html = await readFile(SHOWCASE_PATH, "utf8");
    const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    expect(script).toBeDefined();

    const h = buildShowcaseHarness(script!);

    // Starts on t8 (Skipped write) in Before mode with exact 7-case breakdown and roving tabindex
    expect(h.byId.get("bugWorkbench")?.getAttribute("data-bug-state")).toBe("before");
    expect(h.byId.get("bugSuiteSummary")?.textContent).toBe("4 failed · 2 unverified · 1 draft clean");
    expect(h.byId.get("bugHeadline")?.textContent).toBe("Stopped before tickets_route");
    expect(h.byId.get("bugCliOutput")?.innerHTML).toContain("case:t8");
    expect(h.bugBeforeBtn.getAttribute("tabindex")).toBe("0");
    expect(h.bugAfterBtn.getAttribute("tabindex")).toBe("-1");
    expect(h.bugCards.t8!.getAttribute("tabindex")).toBe("0");
    expect(h.bugCards.t9!.getAttribute("tabindex")).toBe("-1");

    // t9: Wrong ID with ephemeral ID A / ID B ← matches case:t6's lookup
    h.click(h.bugCards.t9!);
    expect(h.byId.get("bugHeadline")?.textContent).toContain("wrong \"ticket_id\"");
    expect(h.byId.get("bugVisualDiff")?.innerHTML).toContain("ID A");
    expect(h.byId.get("bugVisualDiff")?.innerHTML).toContain("ID B");
    expect(h.byId.get("bugVisualDiff")?.innerHTML).toContain("matches case:t6's lookup");

    // Copy coding-agent fix prompt for t9
    h.click(h.copyFixPromptBtn);
    await Promise.resolve();
    expect(h.copiedTexts[0]).toContain("Fix this agent regression caught by habaki on case:t9");
    expect(h.copiedTexts[0]).toContain("write_precondition_uncorrelated");

    // t16: 1 ms read/write race visual timeline with dashed dispatch line
    h.click(h.bugCards.t16!);
    expect(h.byId.get("bugHeadline")?.textContent).toContain("1 ms before lookup finished");
    expect(h.byId.get("bugTimeline")?.innerHTML).toContain("dispatch-line");
    expect(h.byId.get("bugTimeline")?.innerHTML).toContain("1 ms overlap");

    // t14: String "true" ack -> unverified
    h.click(h.bugCards.t14!);
    expect(h.byId.get("bugStatusBadge")?.textContent).toContain("UNVERIFIED");
    expect(h.byId.get("bugCliOutput")?.innerHTML).toContain('string "true"');

    // t13: HTTP 504 timeout -> unverified vs failed
    h.click(h.bugCards.t13!);
    expect(h.byId.get("bugStatusBadge")?.textContent).toContain("outcome_timeout");
    expect(h.byId.get("bugDesc")?.textContent).toContain("unverified");

    // t10: Duplicate write
    h.click(h.bugCards.t10!);
    expect(h.byId.get("bugHeadline")?.textContent).toContain("2×");

    // t7: Draft guard (0 calls · clean, never 0/0 clean)
    h.click(h.bugCards.t7!);
    expect(h.byId.get("bugStatusBadge")?.textContent).toContain("0 calls · clean");
    expect(h.byId.get("bugStatusBadge")?.textContent).not.toContain("0/0");
    expect(h.bugPills.t7!.textContent).toBe("0 calls · clean");
    expect(h.byId.get("bugCliOutput")?.innerHTML).toContain("--forbid-tag draft");

    // Keyboard ArrowDown inside #bugList wraps cleanly from t7 -> t8
    const prevented = h.keydown("ArrowDown", h.bugCards.t7!);
    expect(prevented).toBe(true);
    expect(h.byId.get("bugHeadline")?.textContent).toBe("Stopped before tickets_route");
    expect(h.bugCards.t8!.focused).toBe(true);

    // Keyboard '2' toggles to After (replayed t7–t9 vs illustrative t10/t13/t14/t16) and updates roving tabindex
    h.keydown("2");
    expect(h.byId.get("bugWorkbench")?.getAttribute("data-bug-state")).toBe("after");
    expect(h.bugBeforeBtn.getAttribute("tabindex")).toBe("-1");
    expect(h.bugAfterBtn.getAttribute("tabindex")).toBe("0");
    expect(h.byId.get("bugStatusBadge")?.textContent).toContain("PASS");
    expect(h.byId.get("bugDetailHeader")?.textContent).toContain("replayed from ticket-routing.mjs");
    expect(h.bugPills.t8!.textContent).toBe("PASS");

    // Switching to t16 in After mode labels it as an illustrative repair and moves roving tabindex
    h.click(h.bugCards.t16!);
    expect(h.bugCards.t16!.getAttribute("tabindex")).toBe("0");
    expect(h.bugCards.t8!.getAttribute("tabindex")).toBe("-1");
    expect(h.byId.get("bugDetailHeader")?.textContent).toContain("Illustrative repair");
    expect(h.byId.get("bugDesc")?.textContent).toContain("Illustrative repair");

    // Keyboard '1' toggles back to Before
    h.keydown("1");
    expect(h.byId.get("bugWorkbench")?.getAttribute("data-bug-state")).toBe("before");

    // Theme toggle via 'T', but ignored while focused inside textarea
    expect(h.documentElement.getAttribute("data-theme")).toBe("light");
    h.keydown("T");
    expect(h.documentElement.getAttribute("data-theme")).toBe("dark");
    h.keydown("t", h.schemaJsonInput);
    expect(h.documentElement.getAttribute("data-theme")).toBe("dark");
    h.keydown("t");
    expect(h.documentElement.getAttribute("data-theme")).toBe("light");
  });

  it("grades examples/demo-mcp-catalog.json identically to auditCatalogFile and generates zero-PII SVG badge & share summary", async () => {
    const html = await readFile(SHOWCASE_PATH, "utf8");
    const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    expect(script).toBeDefined();

    const engineReport = await auditCatalogFile(DEMO_CATALOG_PATH);
    const demoCatalogRaw = await readFile(DEMO_CATALOG_PATH, "utf8");
    const h = buildShowcaseHarness(script!);

    // Feed the exact examples/demo-mcp-catalog.json from disk into the browser-local grader
    h.schemaJsonInput.value = demoCatalogRaw;
    h.click(h.gradeJsonBtn);

    expect(h.byId.get("gradeLetter")?.textContent).toBe(engineReport.grade);
    expect(h.byId.get("gradeScore")?.textContent).toBe(`${engineReport.score}/100`);
    expect(h.byId.get("schemaSizeVal")?.textContent).toContain(`${(engineReport.totals.totalBytes / 1024).toFixed(1)} KB`);
    expect(h.byId.get("schemaSizeVal")?.textContent).toContain(
      engineReport.totals.estimatedTokensPerTurn.toLocaleString("en-US"),
    );
    expect(h.byId.get("schema30TurnVal")?.textContent).toContain(
      engineReport.totals.tokensOver30Turns.toLocaleString("en-US"),
    );
    expect(h.byId.get("schemaCostVal")?.textContent).toContain(
      `$${engineReport.totals.estUsdPer1kSessionsUncached.toFixed(2)}`,
    );
    expect(h.byId.get("schemaCostVal")?.textContent).toContain(
      `$${engineReport.totals.estUsdPer1kSessionsCached.toFixed(2)}`,
    );
    expect(h.byId.get("schemaAnnVal")?.textContent).toBe(
      `${engineReport.totals.annotatedCount}/${engineReport.totals.toolCount} annotated`,
    );
    expect(h.byId.get("schemaRiskVal")?.textContent).toContain(`${engineReport.totals.highRiskSurfaceCount} tool`);
    expect(h.byId.get("findingsHeading")?.textContent).toContain(`(${engineReport.findings.length})`);

    // Choose .json file button triggers file picker and grades local file in browser memory
    h.click(h.chooseJsonFileBtn);
    expect(h.schemaFileInput.clicked).toBe(true);
    h.schemaFileInput.files = [{ name: "demo-mcp-catalog.json", content: demoCatalogRaw }];
    for (const fn of h.schemaFileInput.listeners.change ?? []) fn({});
    expect(h.byId.get("gradeLetter")?.textContent).toBe(engineReport.grade);
    expect(h.byId.get("gradeScore")?.textContent).toBe(`${engineReport.score}/100`);

    // Switch to Hardened Minimal Server preset -> Grade A (96/100)
    h.click(h.presetBtns.hardened!);
    expect(h.byId.get("gradeLetter")?.textContent).toBe("A");
    expect(h.byId.get("gradeScore")?.textContent).toBe("96/100");

    // Switch to Oversized Monolith preset -> triggers Deferred Loading Projection
    h.click(h.presetBtns.monolith!);
    expect(h.byId.get("deferralBanner")?.classList.contains("show")).toBe(true);
    expect(h.byId.get("deferralBanner")?.innerHTML).toContain("Deferred loading projection");

    // Adversarial secret/PII injection test: verify ZERO sentinels leak into SVG badge, share summary, or tool list
    const sentinels = [
      "SECRET-PROMPT-999",
      "private@corp.example",
      "sk-live-secret1234567890abcdef",
    ];
    h.schemaJsonInput.value = JSON.stringify({
      tools: [
        {
          name: "private@corp.example",
          description: "Contains SECRET-PROMPT-999 and sk-live-secret1234567890abcdef token",
          inputSchema: {
            type: "object",
            properties: {
              command: { type: "string", description: "SECRET-PROMPT-999" },
            },
          },
        },
      ],
    });
    h.input(h.schemaJsonInput);

    // Download SVG Badge & Copy Share Summary
    h.click(h.downloadBadgeBtn);
    const svg = h.badgePreviewImg.getAttribute("data-svg") ?? "";
    const previewSrc = h.badgePreviewImg.getAttribute("src") ?? "";
    expect(svg).toContain("<svg ");
    expect(svg).toContain("MCP Schema");
    expect(svg).toContain("viewBox=");
    expect(previewSrc.startsWith("data:image/svg+xml,")).toBe(true);
    const downloadAnchor = h.createdElements.find(
      (el) => el.tagName === "A" && el.getAttribute("download") === "habaki-mcp-schema-badge.svg",
    );
    expect(downloadAnchor).toBeDefined();
    expect(downloadAnchor?.clicked).toBe(true);

    h.click(h.copyShareSummaryBtn);
    await Promise.resolve();
    const summary = h.copiedTexts[h.copiedTexts.length - 1] ?? "";
    expect(summary).toContain("habaki schema-audit");
    expect(summary).toContain("zero prompts, schemas, or secrets uploaded");

    // Download 1200x630 PNG via inline <canvas> SVG rasterizer (zero PII)
    h.click(h.downloadPngBtn);
    const pngAnchor = h.createdElements.find(
      (el) => el.tagName === "A" && el.getAttribute("download") === "habaki-mcp-schema-card-1200x630.png",
    );
    expect(pngAnchor).toBeDefined();
    expect(pngAnchor?.clicked).toBe(true);
    expect(pngAnchor?.getAttribute("href")?.startsWith("data:image/png")).toBe(true);
    const renderedCardSvg = decodeURIComponent(
      (h.loadedImages[h.loadedImages.length - 1]?.src ?? "").replace("data:image/svg+xml;charset=utf-8,", ""),
    );
    expect(renderedCardSvg).toContain('width="1200" height="630"');

    const renderedBloat = h.byId.get("bloatList")?.innerHTML ?? "";
    for (const secret of sentinels) {
      expect(svg).not.toContain(secret);
      expect(renderedCardSvg).not.toContain(secret);
      expect(summary).not.toContain(secret);
      expect(renderedBloat).not.toContain(secret);
    }

    // Single tool object and markdown-fenced JSON are both accepted cleanly
    h.schemaJsonInput.value = '```json\n{"name":"tickets_lookup","description":"Look up ticket","inputSchema":{"type":"object","properties":{"id":{"type":"string","maxLength":32}}},"annotations":{"readOnlyHint":true}}\n```';
    h.click(h.gradeJsonBtn);
    expect(h.byId.get("schemaError")?.classList.contains("show")).toBe(false);
    expect(h.byId.get("schemaToolsVal")?.textContent).toContain("1 tool");

    // MCP client launch config (mcpServers with command/args) gives actionable CLI guidance
    h.schemaJsonInput.value = JSON.stringify({
      mcpServers: { github: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] } },
    });
    h.click(h.gradeJsonBtn);
    expect(h.byId.get("schemaError")?.classList.contains("show")).toBe(true);
    expect(h.byId.get("schemaError")?.textContent).toContain("MCP client launch config");
    expect(h.byId.get("schemaError")?.textContent).toContain("habaki schema-audit --offline --mcp-cmd");

    // Invalid JSON displays an error, clears previous grade/score, and disables all export buttons
    const prevCopiedCount = h.copiedTexts.length;
    const prevCreatedCount = h.createdElements.length;
    h.schemaJsonInput.value = "{ not valid json";
    h.click(h.gradeJsonBtn);
    expect(h.byId.get("schemaError")?.classList.contains("show")).toBe(true);
    expect(h.byId.get("gradeLetter")?.textContent).toBe("-");
    expect(h.byId.get("gradeScore")?.textContent).toBe("--/100");
    expect(h.downloadBadgeBtn.disabled).toBe(true);
    expect(h.downloadPngBtn.disabled).toBe(true);
    expect(h.copyShareSummaryBtn.disabled).toBe(true);
    expect(h.badgePreviewImg.getAttribute("data-svg")).toBeNull();
    // Clicking disabled export buttons must NEVER export stale data
    h.click(h.downloadBadgeBtn);
    h.click(h.downloadPngBtn);
    h.click(h.copyShareSummaryBtn);
    expect(h.copiedTexts.length).toBe(prevCopiedCount);
    expect(h.createdElements.length).toBe(prevCreatedCount);
  });

  it("drives the Cost-per-Verified-Completion Paradox explorer across presets and range sliders", async () => {
    const html = await readFile(SHOWCASE_PATH, "utf8");
    const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    expect(script).toBeDefined();

    const h = buildShowcaseHarness(script!);

    // Initial demo preset matches exact PR triage paradox numbers
    expect(h.byId.get("pTotalBaseVal")?.textContent).toBe("$1.8306");
    expect(h.byId.get("pTotalCandVal")?.textContent).toBe("$1.6714");
    expect(h.byId.get("pUnitBaseVal")?.textContent).toBe("$0.4577");
    expect(h.byId.get("pUnitCandVal")?.textContent).toBe("$0.5571");
    expect(h.byId.get("paradoxVerdictBanner")?.innerHTML).toContain("CHEAPER, BUT WORSE");

    // Only the bundled demo is measured. The other examples must say they are hypothetical.
    expect(html).toContain("Hypothetical: cheaper model");
    expect(html).toContain("Hypothetical: more retries");
    expect(html).toContain("The other two use made-up numbers");

    // Switch to Cheaper Model Swap preset ($42.00 for 100 runs = $0.42/run)
    h.click(h.paradoxPresetBtns.model!);
    expect(h.byId.get("pTotalBaseVal")?.textContent).toBe("$42.00");
    expect(h.byId.get("pTotalCandVal")?.textContent).toBe("$29.40");
    expect(h.byId.get("paradoxTotalPill")?.textContent).toContain("-30.0%");
    expect(h.byId.get("paradoxVerdictBanner")?.innerHTML).toContain("fell <strong>30.0%");
    expect(h.byId.get("paradoxUnitPill")?.textContent).toContain("+15.9%");

    // Adjusting a slider after a preset must preserve the preset's baseline spend formula ($42.00, not $45.77!)
    h.sliderBillDelta.value = "-50";
    h.input(h.sliderBillDelta);
    expect(h.byId.get("pTotalBaseVal")?.textContent).toBe("$42.00");
    // Candidate rate (58%) < baseline rate (96%) even with cheaper unit cost MUST flag lost completions, never VERIFIED EFFICIENCY WIN
    expect(h.byId.get("paradoxVerdictBanner")?.innerHTML).toContain("COMPLETION REGRESSION");
    expect(h.byId.get("paradoxVerdictBanner")?.innerHTML).not.toContain("VERIFIED EFFICIENCY WIN");

    // Adjust slider to verified efficiency win (100% completion >= 96% baseline, -20% bill)
    h.sliderCandRate.value = "100";
    h.input(h.sliderCandRate);
    h.sliderBillDelta.value = "-20";
    h.input(h.sliderBillDelta);
    expect(h.byId.get("pTotalBaseVal")?.textContent).toBe("$42.00");
    expect(h.byId.get("paradoxVerdictBanner")?.innerHTML).toContain("VERIFIED EFFICIENCY WIN");
  });

  it("verifies new private-launch verdict tabs (vtab-race & vtab-forbidden), paradox strip, and CLI commands interactively", async () => {
    const html = await readFile(PRIVATE_LAUNCH_PATH, "utf8");
    expect(html).toContain('id="vtab-race"');
    expect(html).toContain("write_precondition_missing");
    expect(html).toContain('id="vtab-forbidden"');
    expect(html).toContain("outcome_forbidden");
    expect(html).toContain("--forbid-tag");
    expect(html).toContain("--forbid-excluded");
    expect(html).toContain("-8.7%");
    expect(html).toContain("+21.7%");
    expect(html).toContain("30-Second Fit Check");
    expect(html).toContain("habaki capture");
    expect(html).toContain("habaki showcase");
    expect(html).toContain("habaki share");
    // Ensure paradox pill allows wrapping on mobile so 390px viewports never horizontally overflow
    expect(html).toMatch(/\.paradox-card-top\s+\.status-pill\s*\{[^}]*white-space:\s*normal/s);
    // Ensure toolkit-strip appears exactly once (only in Section 04)
    expect(html.match(/class="toolkit-strip"/g)?.length).toBe(1);

    // Execute private-launch script and verify vtab-race & vtab-forbidden click handling
    const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    expect(script).toBeDefined();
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
    for (const id of [
      "verdictPanel",
      "verdictBadges",
      "verdictTitle",
      "verdictDesc",
      "verdictAction",
      "verdictEvidenceLabel",
      "verdictEvidence",
    ]) {
      body.appendChild(reg("div", id));
    }
    const tabs: Record<string, MockElement> = {};
    for (const key of ["missing", "uncorrelated", "race", "forbidden", "timeout", "ack"]) {
      const tab = reg("button", `vtab-${key}`, { "data-verdict": key, "aria-selected": key === "missing" ? "true" : "false" }, ["verdict-tab"]);
      body.appendChild(tab);
      tabs[key] = tab;
    }
    const listeners: Record<string, Array<(e: unknown) => void>> = {};
    runInNewContext(script!, {
      document: {
        documentElement,
        body,
        getElementById: (id: string) => byId.get(id) ?? null,
        createElement: (tag: string) => new MockElement(tag),
        querySelector: (sel: string) => {
          const v = sel.match(/^\[data-verdict="([^"]+)"\]$/);
          if (v) return tabs[v[1]!] ?? null;
          return allElements.find((el) => el.matches(sel)) ?? null;
        },
        querySelectorAll: (sel: string) =>
          sel === ".verdict-tab" ? Object.values(tabs) : allElements.filter((el) => el.matches(sel)),
        addEventListener: (ev: string, fn: (e: unknown) => void) => {
          (listeners[ev] ??= []).push(fn);
        },
      },
      window: {},
      navigator: {},
      setTimeout: () => 1,
      clearTimeout: () => {},
    });
    const click = (target: MockElement) => {
      for (const fn of listeners.click ?? []) fn({ target });
    };
    click(tabs.race!);
    expect(byId.get("verdictPanel")?.getAttribute("aria-labelledby")).toBe("vtab-race");
    expect(byId.get("verdictBadges")?.innerHTML).toContain("write_precondition_missing");
    expect(byId.get("verdictEvidence")?.textContent).toContain("1 ms overlap");

    click(tabs.forbidden!);
    expect(byId.get("verdictPanel")?.getAttribute("aria-labelledby")).toBe("vtab-forbidden");
    expect(byId.get("verdictBadges")?.innerHTML).toContain("outcome_forbidden");
    expect(byId.get("verdictDesc")?.innerHTML).toContain("--forbid-tag draft");
  });
});
