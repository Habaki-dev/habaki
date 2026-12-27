import { exploratoryReasons, errorTitles, findingTitles, tierTitles } from "./labels.js";
import { writePrivateFile } from "../private-file.js";
import type { ScanReport } from "../ir/workflow.js";
import { HABAKI_VERSION } from "../version.js";
import type { HistoryReport } from "../analyze/history.js";
import { historyCss, historyPanel } from "./history.js";
import { outcomeCss, outcomePanel } from "./outcome-panel.js";
import { buildExecutiveBrief } from "./brief.js";
import { sharedReportField } from "../analyze/redact.js";

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeJsonForScript(obj: unknown): string {
  return JSON.stringify(obj, sharedReportField)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function humanSourceLabel(source: string): string {
  const map: Record<string, string> = {
    local: "All Local Agents",
    claude_code: "Claude Code",
    codex: "Codex CLI",
    factory_droid: "Factory Droid",
    antigravity: "Antigravity",
    langfuse: "Langfuse",
    gemini_cli: "Gemini CLI",
    opencode: "OpenCode",
    cursor: "Cursor",
    file: "Trace Export",
  };
  return map[source] ?? source;
}

const FAVICON_SVG_DATA_URI =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none">' +
      '<rect x="2" y="2" width="20" height="20" rx="4" fill="#F7F6F2" stroke="#131518" stroke-width="1.5"/>' +
      '<rect x="6" y="6" width="5" height="5" fill="#0F5F59"/>' +
      '<rect x="13" y="6" width="5" height="5" fill="#D5D2C8"/>' +
      '<rect x="6" y="13" width="5" height="5" fill="#D5D2C8"/>' +
      '<rect x="13" y="13" width="5" height="5" fill="#131518"/>' +
      "</svg>",
  );

/**
 * Renders a strictly PII-free, zero-CDN, single-file interactive HTML X-Ray workbench
 * from a privacy-safe `ScanReport` and optional aggregate history.
 */
export function renderHtmlReport(report: ScanReport, history?: HistoryReport): string {
  const sourceLabel = humanSourceLabel(report.source);
  const title = `habaki: ${sourceLabel} report (${report.summary.tracesClosed} traces)`;
  const { efficiency, tracesClosed } = report.summary;
  const outcomes = efficiency && outcomePanel(efficiency, tracesClosed);
  // The downloadable JSON must use the same reviewed reason keys as the visible report.
  const embeddedJson = safeJsonForScript(efficiency?.reasons && outcomes ? {
    ...report, summary: { ...report.summary, efficiency: { ...efficiency, reasons: outcomes.reasons } },
  } : report);
  const embeddedBrief = safeJsonForScript(buildExecutiveBrief(report));
  const versionShort = HABAKI_VERSION.split(".").slice(0, 2).join(".");

  return `<!DOCTYPE html>
<html lang="en" data-theme="light">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:;" />
  <link rel="icon" type="image/svg+xml" href="${FAVICON_SVG_DATA_URI}" />
  <title>${escapeHtml(title)}</title>
  <style>
    /* ── Swiss Editorial Engineering Instrument Tokens ────────────────── */
    :root,
    [data-theme="light"] {
      color-scheme: light;
      --bg: #F7F6F2;
      --rail-bg: #F0EFE9;
      --surface: #FFFFFF;
      --surface-subtle: #F4F3EE;
      --surface-hover: #F8F7F3;
      --border: #E3E1DA;
      --border-strong: #CCC9BE;
      --ink: #131518;
      --ink-2: #49505B;
      --ink-3: #5D6572;
      --ink-4: #9BA2AD;
      --accent: #0F5F59;
      --accent-peak: #004641;
      --accent-soft: #EBF4F3;
      --accent-border: #B7D8D5;
      --ok: #15803D;
      --ok-soft: #EDF7F0;
      --ok-border: #B9DFC4;
      --warn: #B45309;
      --warn-soft: #FDF6EC;
      --warn-border: #EED0A7;
      --danger: #B91C1C;
      --danger-soft: #FDF2F2;
      --danger-border: #F2C4C4;
      --cmd-bg: #1B1F24;
      --cmd-border: #2C333B;
      --cmd-ink: #E8ECEF;
      --cmd-muted: #8B95A1;
      --bar-track: #ECEAE2;
      --hatch-stroke: #B8B5AA;
      --hatch-bg: #F5F4EE;
      --radius: 4px;
      --sans: -apple-system, BlinkMacSystemFont, "Inter", "SF Pro Text", "Segoe UI", system-ui, sans-serif;
      --mono: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, Monaco, Consolas, monospace;
      --rail-w: 236px;
    }

    [data-theme="dark"] {
      color-scheme: dark;
      --bg: #0E1114;
      --rail-bg: #13171C;
      --surface: #161B20;
      --surface-subtle: #1C2229;
      --surface-hover: #1E252D;
      --border: #252C35;
      --border-strong: #37414E;
      --ink: #EAEEF2;
      --ink-2: #A9B2BD;
      --ink-3: #8E98A5;
      --ink-4: #56606C;
      --accent: #3FB3A8;
      --accent-peak: #6EE7DB;
      --accent-soft: rgba(63, 179, 168, 0.12);
      --accent-border: rgba(63, 179, 168, 0.30);
      --ok: #4ADE80;
      --ok-soft: rgba(74, 222, 128, 0.11);
      --ok-border: rgba(74, 222, 128, 0.28);
      --warn: #F0A33A;
      --warn-soft: rgba(240, 163, 58, 0.12);
      --warn-border: rgba(240, 163, 58, 0.30);
      --danger: #F07178;
      --danger-soft: rgba(240, 113, 120, 0.12);
      --danger-border: rgba(240, 113, 120, 0.30);
      --cmd-bg: #0B0E11;
      --cmd-border: #27303A;
      --cmd-ink: #DFE5EC;
      --cmd-muted: #768290;
      --bar-track: #232A32;
      --hatch-stroke: #495462;
      --hatch-bg: #1A2027;
    }

    *, *::before, *::after { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      background: var(--bg);
      color: var(--ink);
      font-family: var(--sans);
      font-size: 13.5px;
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
      text-rendering: optimizeLegibility;
    }

    .mono { font-family: var(--mono); font-variant-numeric: tabular-nums; }
    .num { font-family: var(--mono); font-variant-numeric: tabular-nums; }

    .skip-link {
      position: fixed;
      top: 8px;
      left: 8px;
      z-index: 100;
      padding: 7px 12px;
      border-radius: var(--radius);
      border: 1px solid var(--accent);
      background: var(--surface);
      color: var(--ink);
      font-family: var(--mono);
      font-size: 12px;
      font-weight: 600;
      text-decoration: none;
      transform: translateY(-160%);
    }
    .skip-link:focus-visible {
      transform: translateY(0);
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }

    .nav-item:focus-visible,
    .rail-btn:focus-visible,
    .btn-ghost:focus-visible,
    .seg-btn:focus-visible,
    .cmd-chip:focus-visible,
    .action-link:focus-visible,
    .cluster-card:focus-visible,
    .posture-col:focus-visible,
    .input:focus-visible,
    .select:focus-visible,
    .spark-bar:focus-visible,
    .pipeline-flow:focus-visible,
    #mainContent:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }
    .exp-row:focus-visible,
    .kpi-cell.clickable:focus-visible,
    .row-toggle:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: -2px;
    }

    /* ── App Shell (Quiet Left Rail + Editorial Canvas) ────────────────── */
    .shell {
      display: flex;
      min-height: 100vh;
    }

    .rail {
      position: fixed;
      inset: 0 auto 0 0;
      width: var(--rail-w);
      background: var(--rail-bg);
      border-right: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      padding: 24px 16px 20px;
      z-index: 30;
    }

    .brand-row {
      display: flex;
      align-items: center;
      gap: 9px;
    }

    .brand-mark {
      width: 20px;
      height: 20px;
      border: 1px solid var(--border-strong);
      border-radius: 3px;
      background: var(--surface);
      padding: 2px;
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 2px;
      flex-shrink: 0;
    }
    .brand-mark i { display: block; border-radius: 1px; }
    .brand-mark i.a { background: var(--accent); }
    .brand-mark i.b { background: var(--border-strong); }
    .brand-mark i.c { background: var(--ink); }

    .brand-name {
      font-size: 17px;
      font-weight: 700;
      letter-spacing: -0.03em;
      color: var(--ink);
    }

    .brand-ver {
      font-family: var(--mono);
      font-size: 10.5px;
      color: var(--ink-3);
      background: var(--surface);
      border: 1px solid var(--border);
      padding: 1px 5px;
      border-radius: 3px;
    }

    .privacy-note {
      margin-top: 10px;
      display: flex;
      align-items: center;
      gap: 6px;
      font-family: var(--mono);
      font-size: 11px;
      color: var(--ink-3);
    }
    .privacy-note svg { width: 13px; height: 13px; flex-shrink: 0; color: var(--ink-3); }

    .nav-list {
      margin-top: 26px;
      display: flex;
      flex-direction: column;
      gap: 3px;
    }

    .nav-item {
      position: relative;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      width: 100%;
      padding: 8px 10px 8px 12px;
      border: 1px solid transparent;
      border-radius: var(--radius);
      background: transparent;
      color: var(--ink-2);
      font-family: var(--sans);
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
      text-align: left;
      transition: background 120ms ease, color 120ms ease;
    }

    .nav-item:hover {
      color: var(--ink);
      background: rgba(127, 127, 127, 0.06);
    }

    .nav-item.active {
      background: var(--surface);
      border-color: var(--border);
      color: var(--ink);
      font-weight: 600;
    }

    .nav-item.active::before {
      content: "";
      position: absolute;
      left: -1px;
      top: 6px;
      bottom: 6px;
      width: 3px;
      background: var(--accent);
      border-radius: 0 2px 2px 0;
    }

    .nav-left {
      display: inline-flex;
      align-items: center;
      gap: 9px;
      min-width: 0;
    }

    .nav-left svg {
      width: 15px;
      height: 15px;
      color: var(--ink-3);
      flex-shrink: 0;
    }
    .nav-item.active .nav-left svg { color: var(--accent); }

    .nav-count {
      font-family: var(--mono);
      font-size: 11px;
      font-variant-numeric: tabular-nums;
      color: var(--ink-3);
      flex-shrink: 0;
    }
    .nav-count.danger {
      color: var(--danger);
      background: var(--danger-soft);
      border: 1px solid var(--danger-border);
      padding: 1px 6px;
      border-radius: 3px;
      font-weight: 600;
      line-height: 1.3;
    }

    .rail-foot {
      padding-top: 16px;
      border-top: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      gap: 12px;
    }

    .rail-scope {
      font-family: var(--mono);
      font-size: 11px;
      line-height: 1.55;
      color: var(--ink-3);
    }

    .rail-actions {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 4px;
    }

    .rail-btn {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 5px 7px;
      border: 1px solid transparent;
      border-radius: var(--radius);
      background: transparent;
      color: var(--ink-2);
      font-family: var(--mono);
      font-size: 11px;
      cursor: pointer;
      transition: background 120ms ease, color 120ms ease, border-color 120ms ease;
    }
    .rail-btn:hover {
      background: var(--surface);
      border-color: var(--border);
      color: var(--ink);
    }
    .rail-btn svg { width: 14px; height: 14px; }

    /* ── Main Editorial Canvas ────────────────────────────────────────── */
    .canvas {
      margin-left: var(--rail-w);
      flex: 1;
      min-width: 0;
      padding: 36px 40px 56px;
    }

    .canvas-inner {
      max-width: 1100px;
      margin: 0 auto;
      min-width: 0;
    }

    .view { display: none; min-width: 0; }
    .view.active { display: block; }

    /* ── Open Masthead (No Enclosing Card!) ───────────────────────────── */
    .masthead {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 24px;
      margin-bottom: 24px;
    }
    .masthead > div { min-width: 0; }

    .eyebrow {
      font-family: var(--mono);
      font-size: 11px;
      font-weight: 500;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--ink-3);
      margin-bottom: 8px;
      overflow-wrap: break-word;
    }

    .masthead h1 {
      margin: 0 0 8px;
      font-size: 27px;
      font-weight: 650;
      line-height: 1.22;
      letter-spacing: -0.025em;
      color: var(--ink);
      max-width: 780px;
      overflow-wrap: break-word;
    }

    .masthead-sub {
      margin: 0;
      font-size: 14px;
      line-height: 1.55;
      color: var(--ink-2);
      max-width: 740px;
      overflow-wrap: break-word;
    }

    .status-pill {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      padding: 5px 11px;
      border-radius: var(--radius);
      border: 1px solid var(--border);
      background: var(--surface);
      font-family: var(--mono);
      font-size: 11.5px;
      font-weight: 500;
      color: var(--ink-2);
      white-space: nowrap;
      flex-shrink: 0;
      margin-top: 2px;
    }
    .status-pill i {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      display: inline-block;
      background: var(--ink-3);
    }
    .status-pill.ok { background: var(--ok-soft); border-color: var(--ok-border); color: var(--ok); }
    .status-pill.ok i { background: var(--ok); }
    .status-pill.warn { background: var(--warn-soft); border-color: var(--warn-border); color: var(--warn); }
    .status-pill.warn i { background: var(--warn); }
    .status-pill.danger { background: var(--danger-soft); border-color: var(--danger-border); color: var(--danger); }
    .status-pill.danger i { background: var(--danger); }

    /* ── Architectural Hairline KPI Strip ─────────────────────────────── */
    .kpi-strip {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      border-top: 1px solid var(--border);
      border-bottom: 1px solid var(--border);
      margin-bottom: 26px;
    }
    .kpi-strip.cols-3 { grid-template-columns: repeat(3, minmax(0, 1fr)); }

    .kpi-cell {
      padding: 16px 20px;
      border-right: 1px solid var(--border);
      min-width: 0;
    }
    :where(button.kpi-cell) {
      appearance: none;
      display: block;
      width: 100%;
      background: transparent;
      border: 0;
      border-right: 1px solid var(--border);
      font: inherit;
      color: inherit;
      text-align: left;
    }
    .kpi-cell:first-child { padding-left: 0; }
    .kpi-cell:last-child { border-right: 0; padding-right: 0; }
    .kpi-cell.clickable { cursor: pointer; transition: background 120ms ease; }
    .kpi-cell.clickable:hover { background: rgba(127, 127, 127, 0.035); }

    .kpi-k {
      font-family: var(--mono);
      font-size: 10.5px;
      font-weight: 500;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--ink-3);
      margin-bottom: 6px;
    }

    .kpi-v {
      font-family: var(--mono);
      font-variant-numeric: tabular-nums;
      font-size: 25px;
      font-weight: 500;
      line-height: 1.15;
      letter-spacing: -0.02em;
      color: var(--ink);
      overflow-wrap: break-word;
    }
    .kpi-v.warn { color: var(--warn); }
    .kpi-v.danger { color: var(--danger); }
    .kpi-v.ok { color: var(--ok); }
    .kpi-v.accent { color: var(--accent); }

    .kpi-sub {
      margin-top: 6px;
      font-size: 12px;
      color: var(--ink-3);
      line-height: 1.4;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .kpi-sub.ok { color: var(--ok); font-weight: 500; }

    /* ── Sheets & Asymmetric Layout ───────────────────────────────────── */
    .split-60-40 {
      display: grid;
      grid-template-columns: minmax(0, 1.48fr) minmax(300px, 1fr);
      gap: 22px;
      align-items: start;
      margin-bottom: 22px;
    }
    .split-60-40 > * { min-width: 0; }

    .stack { display: flex; flex-direction: column; gap: 20px; min-width: 0; }

    .sheet {
      position: relative;
      background: var(--surface);
      border: 1px solid var(--border-strong);
      border-radius: 6px;
      overflow: hidden;
      min-width: 0;
      box-shadow: 0 1px 2px rgba(19, 21, 24, 0.05), 0 10px 26px -14px rgba(19, 21, 24, 0.13);
    }

    .sheet-mb { margin-bottom: 22px; }

    .sheet-head {
      padding: 16px 20px 12px;
      display: flex;
      flex-wrap: wrap;
      align-items: flex-start;
      justify-content: space-between;
      gap: 6px 14px;
    }
    .sheet-head > div { min-width: 0; }

    .sheet-head.bordered {
      border-bottom: 1px solid var(--border);
      padding-bottom: 14px;
    }

    .sheet-eyebrow {
      font-family: var(--mono);
      font-size: 10.5px;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--ink-3);
      margin-bottom: 3px;
    }

    .sheet-title {
      margin: 0;
      font-size: 15.5px;
      font-weight: 600;
      letter-spacing: -0.015em;
      color: var(--ink);
      overflow-wrap: break-word;
    }

    .sheet-meta {
      font-family: var(--mono);
      font-size: 11px;
      color: var(--ink-3);
      max-width: 100%;
      overflow-wrap: anywhere;
      padding-top: 2px;
    }

    .sheet-body { padding: 4px 20px 18px; }

    /* ── Daily Activity Chart ─────────────────────────────────────────── */
    .chart-legend {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      margin-bottom: 12px;
      font-family: var(--mono);
      font-size: 11px;
      color: var(--ink-3);
    }

    .legend-items {
      display: inline-flex;
      align-items: center;
      gap: 14px;
    }

    .legend-dot {
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .legend-swatch {
      width: 9px;
      height: 9px;
      border-radius: 2px;
      display: inline-block;
    }
    .legend-swatch.priced { background: var(--accent); }
    .legend-swatch.unpriced {
      background: repeating-linear-gradient(
        -45deg,
        var(--hatch-bg),
        var(--hatch-bg) 2px,
        var(--hatch-stroke) 2px,
        var(--hatch-stroke) 3.5px
      );
      border: 1px solid var(--border-strong);
    }

    .chart-readout {
      color: var(--ink-2);
      font-weight: 500;
    }

    .spark-svg {
      width: 100%;
      height: auto;
      aspect-ratio: 560 / 148;
      max-height: 164px;
      min-height: 100px;
      display: block;
      overflow: visible;
    }

    .spark-bar { cursor: pointer; transition: opacity 100ms ease; }
    .spark-bar:hover { opacity: 0.82; }

    .spark-dates {
      display: flex;
      justify-content: space-between;
      margin-top: 6px;
      padding-left: 48px;
      font-family: var(--mono);
      font-size: 10.5px;
      color: var(--ink-3);
    }
    .spark-dates .peak-date {
      color: var(--ink);
      font-weight: 600;
    }

    .chart-tooltip {
      position: absolute;
      z-index: 20;
      pointer-events: none;
      background: var(--cmd-bg);
      color: var(--cmd-ink);
      border: 1px solid var(--cmd-border);
      border-radius: var(--radius);
      padding: 6px 9px;
      font-family: var(--mono);
      font-size: 11px;
      line-height: 1.4;
      box-shadow: 0 6px 18px rgba(0, 0, 0, 0.18);
      opacity: 0;
      transform: translateY(3px);
      transition: opacity 110ms ease, transform 110ms ease;
      max-width: calc(100% - 24px);
      white-space: normal;
    }
    .chart-tooltip.show {
      opacity: 1;
      transform: translateY(0);
    }
    .chart-tooltip-sub {
      color: var(--cmd-muted);
      font-size: 10.5px;
    }

    /* ── Payload Bloat Bars ───────────────────────────────────────────── */
    .bloat-list {
      display: flex;
      flex-direction: column;
      gap: 14px;
    }

    .bloat-row { display: flex; flex-direction: column; gap: 5px; }

    .bloat-top {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 4px 10px;
      font-size: 12.5px;
    }

    .bloat-name {
      display: inline-flex;
      align-items: baseline;
      gap: 7px;
      min-width: 0;
      max-width: 100%;
    }

    .bloat-tool {
      font-family: var(--mono);
      font-weight: 500;
      color: var(--ink);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .bloat-pct {
      font-family: var(--mono);
      font-size: 11px;
      color: var(--ink-3);
    }

    .bloat-right {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      flex-shrink: 0;
    }

    .bloat-bytes {
      font-family: var(--mono);
      font-size: 12px;
      color: var(--ink-2);
      min-width: 58px;
      text-align: right;
    }

    .bar-track {
      height: 6px;
      width: 100%;
      background: var(--bar-track);
      border-radius: 2px;
      overflow: hidden;
    }
    .bar-fill {
      height: 100%;
      background: var(--accent);
      border-radius: 2px;
    }
    .bar-fill.muted { background: var(--ink-4); }
    .bar-fill.warn { background: var(--warn); }
    .bar-fill.danger { background: var(--danger); }
    .bar-fill.ok { background: var(--ok); }

    /* ── Action Rail (Right Column) ───────────────────────────────────── */
    .action-item {
      padding: 16px 20px;
      border-bottom: 1px solid var(--border);
    }
    .action-item:last-of-type { border-bottom: 0; }

    .action-head {
      display: flex;
      align-items: baseline;
      gap: 8px;
      margin-bottom: 5px;
    }

    .action-idx {
      font-family: var(--mono);
      font-size: 11.5px;
      font-weight: 600;
      color: var(--warn);
      flex-shrink: 0;
    }
    .action-idx.danger { color: var(--danger); }
    .action-idx.ok { color: var(--ok); }
    .action-idx.accent { color: var(--accent); }

    .action-title {
      font-size: 13.5px;
      font-weight: 600;
      color: var(--ink);
      line-height: 1.35;
    }

    .action-desc {
      margin: 0 0 10px;
      font-size: 12.5px;
      line-height: 1.48;
      color: var(--ink-2);
    }

    .cmd-chip {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      width: 100%;
      padding: 7px 10px;
      border-radius: var(--radius);
      border: 1px solid var(--cmd-border);
      background: var(--cmd-bg);
      color: var(--cmd-ink);
      font-family: var(--mono);
      font-size: 11.5px;
      line-height: 1.4;
      cursor: pointer;
      text-align: left;
      transition: opacity 120ms ease;
    }
    .cmd-chip:hover { opacity: 0.92; }
    .cmd-chip.inline {
      width: auto;
      max-width: 100%;
      display: inline-flex;
    }

    .cmd-text {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      min-width: 0;
    }
    .cmd-chip.wrap .cmd-text {
      white-space: normal;
      overflow-wrap: anywhere;
      word-break: normal;
    }
    .cmd-prompt { color: var(--cmd-muted); margin-right: 6px; user-select: none; }
    .cmd-copy {
      font-family: var(--mono);
      font-size: 10px;
      color: var(--cmd-muted);
      flex-shrink: 0;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    .cmd-chip.copied .cmd-copy { color: #6EE7B7; }

    .action-link {
      margin-top: 9px;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 0;
      border: 0;
      background: transparent;
      font-family: var(--mono);
      font-size: 11.5px;
      color: var(--accent);
      text-decoration: none;
      cursor: pointer;
    }
    .action-link:hover { text-decoration: underline; text-underline-offset: 2px; }

    /* ── Posture Summary (Compact 3-Column Grid, Stacked Label/Verdict) ── */
    .posture-foot {
      padding: 14px 20px 18px;
      border-top: 1px solid var(--border);
      background: var(--surface-subtle);
    }

    .posture-grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 14px;
      margin-top: 10px;
    }

    .posture-col {
      appearance: none;
      display: flex;
      flex-direction: column;
      gap: 5px;
      width: 100%;
      padding: 2px 0;
      border: 0;
      border-radius: 3px;
      background: transparent;
      font: inherit;
      color: inherit;
      text-align: left;
      min-width: 0;
      cursor: pointer;
    }
    .posture-col:hover .posture-label { color: var(--ink); }

    .posture-meta {
      display: flex;
      flex-direction: column;
      gap: 1px;
    }
    .posture-label { color: var(--ink-3); font-size: 11px; font-weight: 500; line-height: 1.3; }
    .posture-verdict {
      font-family: var(--mono);
      font-size: 11px;
      font-weight: 600;
      line-height: 1.3;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .posture-verdict.ok { color: var(--ok); }
    .posture-verdict.warn { color: var(--warn); }
    .posture-verdict.danger { color: var(--danger); }

    /* ── Agent Monogram Badges ────────────────────────────────────────── */
    .agent-cell {
      display: inline-flex;
      align-items: center;
      gap: 9px;
      font-weight: 500;
    }
    .agent-mono {
      width: 21px;
      height: 21px;
      border-radius: 3px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-family: var(--mono);
      font-size: 10px;
      font-weight: 600;
      letter-spacing: -0.02em;
      background: var(--surface-subtle);
      border: 1px solid var(--border);
      color: var(--ink-3);
      flex-shrink: 0;
    }
    .agent-mono.priced {
      background: var(--accent-soft);
      border-color: var(--accent-border);
      color: var(--accent);
    }

    /* ── Policy Warning Banner & Compact Exploratory List ─────────────── */
    .policy-banner {
      display: flex;
      align-items: flex-start;
      gap: 9px;
      padding: 11px 14px;
      margin-bottom: 16px;
      border: 1px solid var(--warn-border);
      border-radius: var(--radius);
      background: var(--warn-soft);
      font-size: 12.5px;
      line-height: 1.48;
      color: var(--ink);
    }
    .policy-banner svg {
      width: 16px;
      height: 16px;
      color: var(--warn);
      flex-shrink: 0;
      margin-top: 2px;
    }
    .policy-banner > div { min-width: 0; overflow-wrap: anywhere; }
    .policy-banner strong { color: var(--warn); font-weight: 600; }

    .exp-list {
      border: 1px solid var(--border);
      border-radius: var(--radius);
      background: var(--surface);
      overflow: hidden;
    }
    .exp-row {
      width: 100%;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 9px 12px;
      border: 0;
      border-bottom: 1px solid var(--border);
      background: transparent;
      text-align: left;
      cursor: pointer;
      font-family: var(--mono);
      font-size: 11.5px;
      color: var(--ink-2);
      transition: background 110ms ease, color 110ms ease;
    }
    .exp-row:last-child { border-bottom: 0; }
    .exp-row:hover { background: var(--surface-hover); color: var(--ink); }
    .exp-row.active {
      background: var(--surface-subtle);
      color: var(--ink);
      font-weight: 600;
      box-shadow: inset 3px 0 0 var(--accent);
    }
    .exp-row-label {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      min-width: 0;
    }
    .exp-row-meta {
      color: var(--ink-3);
      font-size: 11px;
      flex-shrink: 0;
    }

    /* ── Subtle Copy Toast ────────────────────────────────────────────── */
    .toast {
      position: fixed;
      right: 22px;
      bottom: 22px;
      z-index: 90;
      max-width: min(460px, calc(100vw - 44px));
      padding: 8px 13px;
      border-radius: var(--radius);
      border: 1px solid var(--cmd-border);
      background: var(--cmd-bg);
      color: var(--cmd-ink);
      font-family: var(--mono);
      font-size: 11.5px;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.2);
      opacity: 0;
      pointer-events: none;
      transform: translateY(6px);
      transition: opacity 150ms ease, transform 150ms ease;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .toast.show {
      opacity: 1;
      transform: translateY(0);
    }

    /* ── Tags & Pills ─────────────────────────────────────────────────── */
    .tag {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 7px;
      border-radius: 3px;
      border: 1px solid var(--border);
      background: var(--surface-subtle);
      font-family: var(--mono);
      font-size: 10.5px;
      font-weight: 500;
      color: var(--ink-2);
      max-width: 100%;
      white-space: nowrap;
    }
    .tag.wrap {
      white-space: normal;
      overflow-wrap: anywhere;
      line-height: 1.35;
    }
    .tag.warn { background: var(--warn-soft); border-color: var(--warn-border); color: var(--warn); }
    .tag.danger { background: var(--danger-soft); border-color: var(--danger-border); color: var(--danger); }
    .tag.ok { background: var(--ok-soft); border-color: var(--ok-border); color: var(--ok); }
    .tag.accent { background: var(--accent-soft); border-color: var(--accent-border); color: var(--accent); }

    /* ── Architectural Data Tables ────────────────────────────────────── */
    .table-wrap { width: 100%; max-width: 100%; overflow-x: auto; container-type: inline-size; }
    table.ledger {
      width: 100%;
      border-collapse: collapse;
      font-size: 13px;
    }
    table.ledger thead th {
      text-align: left;
      padding: 10px 16px;
      border-top: 1px solid var(--border);
      border-bottom: 1px solid var(--border);
      background: var(--surface-subtle);
      font-family: var(--mono);
      font-size: 10.5px;
      font-weight: 500;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--ink-3);
      white-space: nowrap;
    }
    table.ledger thead th.r, table.ledger tbody td.r { text-align: right; }
    table.ledger tbody td {
      padding: 12px 16px;
      border-bottom: 1px solid var(--border);
      vertical-align: middle;
      color: var(--ink);
    }
    table.ledger tbody tr:last-child td { border-bottom: 0; }
    table.ledger tbody tr.expandable { cursor: pointer; }
    table.ledger tbody tr.expandable:hover td { background: var(--surface-hover); }
    table.ledger tbody tr.expanded td { background: var(--surface-subtle); }
    .row-toggle {
      appearance: none;
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 2px 4px;
      margin: -2px -4px;
      border: 0;
      border-radius: 3px;
      background: transparent;
      font: inherit;
      color: inherit;
      text-align: left;
      cursor: pointer;
    }

    .inline-vol {
      display: inline-flex;
      align-items: center;
      gap: 10px;
      justify-content: flex-end;
      width: 100%;
    }
    .inline-track {
      width: 72px;
      height: 5px;
      background: var(--bar-track);
      border-radius: 2px;
      overflow: hidden;
      flex-shrink: 0;
    }

    .row-detail-cell {
      padding: 0 !important;
      background: var(--surface-subtle);
    }
    .row-detail {
      position: sticky;
      left: 0;
      max-width: 100cqi;
      padding: 16px 20px;
      display: grid;
      grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
      gap: 18px;
      border-top: 1px solid var(--border);
    }
    .row-detail > * { min-width: 0; }
    .detail-box-label {
      font-family: var(--mono);
      font-size: 10px;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--ink-3);
      margin-bottom: 6px;
    }
    .detail-text {
      font-size: 12.5px;
      color: var(--ink-2);
      margin: 0 0 10px;
      line-height: 1.48;
    }
    .snippet-box {
      position: relative;
      padding: 9px 11px;
      border: 1px solid var(--border);
      border-radius: var(--radius);
      background: var(--surface);
      font-family: var(--mono);
      font-size: 11px;
      color: var(--ink);
      overflow-x: auto;
      white-space: pre;
    }

    /* ── Toolbars & Segmented Controls ────────────────────────────────── */
    .toolbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 12px 20px;
      border-bottom: 1px solid var(--border);
    }

    .seg-group {
      display: inline-flex;
      flex-wrap: wrap;
      max-width: 100%;
      border: 1px solid var(--border);
      border-radius: var(--radius);
      background: var(--surface-subtle);
      padding: 2px;
      gap: 2px;
    }

    .seg-btn {
      padding: 5px 11px;
      border: 0;
      border-radius: 3px;
      background: transparent;
      font-family: var(--mono);
      font-size: 11.5px;
      color: var(--ink-2);
      cursor: pointer;
      white-space: normal;
      text-align: center;
      transition: background 120ms ease, color 120ms ease;
    }
    .seg-btn:hover { color: var(--ink); }
    .seg-btn.active {
      background: var(--ink);
      color: var(--surface);
      font-weight: 500;
    }

    .toolbar-right {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      min-width: 0;
      max-width: 100%;
    }

    .input, .select {
      height: 31px;
      padding: 0 10px;
      border: 1px solid var(--border);
      border-radius: var(--radius);
      background: var(--surface);
      color: var(--ink);
      font-family: var(--sans);
      font-size: 12.5px;
      max-width: 100%;
      min-width: 0;
    }
    .input:focus, .select:focus { border-color: var(--accent); }

    .btn-ghost {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 5px 10px;
      border: 1px solid var(--border);
      border-radius: var(--radius);
      background: var(--surface);
      color: var(--ink);
      font-family: var(--mono);
      font-size: 11.5px;
      cursor: pointer;
    }
    .btn-ghost:hover { border-color: var(--border-strong); background: var(--surface-hover); }

    /* ── Security Findings Ledger ─────────────────────────────────────── */
    .sec-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 10px;
    }

    .context-strip {
      margin-bottom: 16px;
      padding: 9px 14px;
      border: 1px solid var(--border);
      border-radius: var(--radius);
      background: var(--rail-bg);
      font-size: 12.5px;
      color: var(--ink-2);
      line-height: 1.45;
    }

    .finding-row {
      padding: 18px 20px;
      border-bottom: 1px solid var(--border);
      border-left: 3px solid transparent;
    }
    .finding-row:last-child { border-bottom: 0; }
    .finding-row.sev-high { border-left-color: var(--danger); }
    .finding-row.sev-medium { border-left-color: var(--warn); }
    .finding-row.sev-low { border-left-color: var(--border-strong); }

    .finding-top {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      margin-bottom: 6px;
    }

    .finding-title-group {
      display: inline-flex;
      align-items: center;
      gap: 9px;
      flex-wrap: wrap;
    }

    .finding-title {
      font-size: 14.5px;
      font-weight: 600;
      color: var(--ink);
      letter-spacing: -0.01em;
    }

    .finding-desc {
      margin: 0 0 8px;
      font-size: 13px;
      color: var(--ink-2);
      line-height: 1.5;
      max-width: 78ch;
    }

    .finding-bottom {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-top: 8px;
    }

    .finding-fix {
      font-size: 12.5px;
      color: var(--ink);
      line-height: 1.45;
      flex: 1 1 220px;
      min-width: 0;
      overflow-wrap: break-word;
    }
    .finding-fix b { color: var(--accent); font-weight: 600; }

    /* ── Bottom Callout / Compliance Strip ────────────────────────────── */
    .callout-strip {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding: 16px 20px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      margin-top: 18px;
    }
    .callout-action {
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      gap: 6px;
      max-width: 100%;
      min-width: 0;
    }

    /* ── Automation Master-Detail & Visual Step Pipeline ──────────────── */
    .auto-split {
      display: grid;
      grid-template-columns: minmax(250px, 310px) minmax(0, 1fr);
      gap: 20px;
      align-items: start;
    }
    .auto-split > * { min-width: 0; }

    .cluster-group-title {
      font-family: var(--mono);
      font-size: 10.5px;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--ink-3);
      margin: 0 0 8px;
    }

    .cluster-card {
      display: block;
      width: 100%;
      max-width: 100%;
      min-width: 0;
      padding: 13px 14px;
      margin-bottom: 8px;
      border: 1px solid var(--border);
      border-radius: var(--radius);
      background: var(--surface);
      text-align: left;
      cursor: pointer;
      position: relative;
      transition: border-color 120ms ease, background 120ms ease;
    }
    .cluster-card:hover { border-color: var(--border-strong); }
    .cluster-card.active {
      border-color: var(--accent);
      box-shadow: inset 3px 0 0 var(--accent);
    }

    .cluster-card-id {
      font-family: var(--mono);
      font-size: 12.5px;
      font-weight: 600;
      color: var(--ink);
      margin-bottom: 4px;
      overflow-wrap: anywhere;
    }

    .cluster-card-meta {
      font-family: var(--mono);
      font-size: 11px;
      color: var(--ink-3);
      margin-bottom: 7px;
      overflow-wrap: anywhere;
    }

    .cluster-card-skel {
      padding: 5px 8px;
      border-radius: 3px;
      background: var(--surface-subtle);
      border: 1px solid var(--border);
      font-family: var(--mono);
      font-size: 11px;
      color: var(--ink-2);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .pipeline-flow {
      display: flex;
      align-items: stretch;
      gap: 10px;
      overflow-x: auto;
      padding: 6px 0 12px;
    }

    .step-node {
      min-width: 196px;
      max-width: 248px;
      flex: 0 0 auto;
      padding: 12px 14px;
      border: 1px solid var(--border);
      border-radius: var(--radius);
      background: var(--surface-subtle);
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .step-node.optional { border-style: dashed; }

    .step-arrow {
      align-self: center;
      font-family: var(--mono);
      color: var(--ink-4);
      font-size: 15px;
      flex-shrink: 0;
    }

    .step-eyebrow {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      font-family: var(--mono);
      font-size: 10px;
      color: var(--ink-3);
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }

    .step-tool {
      font-family: var(--mono);
      font-size: 12.5px;
      font-weight: 600;
      color: var(--ink);
      word-break: break-word;
    }

    .step-bindings {
      display: flex;
      flex-direction: column;
      gap: 4px;
      margin-top: 2px;
    }

    .binding-pill {
      padding: 4px 7px;
      border: 1px solid var(--border);
      border-radius: 3px;
      background: var(--surface);
      font-family: var(--mono);
      font-size: 10.5px;
      color: var(--ink-2);
      line-height: 1.35;
      word-break: break-word;
    }
    .binding-pill b { color: var(--ink); font-weight: 500; }

    /* ── Slide-Over Plain-English Guide Drawer ────────────────────────── */
    body.drawer-open { overflow: hidden; }
    .drawer-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(19, 21, 24, 0.34);
      opacity: 0;
      pointer-events: none;
      transition: opacity 150ms ease;
      z-index: 60;
    }
    .drawer-backdrop.open { opacity: 1; pointer-events: auto; }

    .drawer {
      position: fixed;
      top: 0;
      right: 0;
      bottom: 0;
      width: min(490px, 100vw);
      background: var(--surface);
      border-left: 1px solid var(--border);
      transform: translateX(100%);
      visibility: hidden;
      pointer-events: none;
      transition: transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1), visibility 0s linear 180ms;
      z-index: 70;
      display: flex;
      flex-direction: column;
    }
    .drawer.open {
      transform: translateX(0);
      visibility: visible;
      pointer-events: auto;
      transition: transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1), visibility 0s linear 0s;
    }

    .drawer-head {
      padding: 18px 22px;
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .drawer-head .btn-ghost { flex-shrink: 0; }

    .drawer-body {
      padding: 20px 22px 32px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 20px;
      overflow-wrap: anywhere;
    }

    .guide-block h3 {
      margin: 0 0 8px;
      font-family: var(--mono);
      font-size: 11px;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--ink-3);
    }

    .guide-list {
      border: 1px solid var(--border);
      border-radius: var(--radius);
      overflow: hidden;
    }

    .guide-item {
      padding: 10px 13px;
      border-bottom: 1px solid var(--border);
      background: var(--surface);
      font-size: 12.5px;
      line-height: 1.5;
      color: var(--ink-2);
    }
    .guide-item:last-child { border-bottom: 0; }
    .guide-item strong { color: var(--ink); font-weight: 600; }

    /* ── Footer & Empty States ────────────────────────────────────────── */
    .empty-state {
      padding: 36px 24px;
      text-align: center;
      color: var(--ink-2);
    }
    .empty-state h3 { margin: 0 0 6px; font-size: 15px; color: var(--ink); }
    .empty-state p { margin: 0 auto 14px; max-width: 52ch; font-size: 13px; color: var(--ink-3); }

    .report-footer {
      margin-top: 32px;
      padding-top: 16px;
      border-top: 1px solid var(--border);
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      font-family: var(--mono);
      font-size: 11px;
      color: var(--ink-3);
    }

    /* ── Responsive & Print ───────────────────────────────────────────── */
    @media (max-width: 980px) {
      .rail {
        position: static;
        width: 100%;
        height: auto;
        border-right: 0;
        border-bottom: 1px solid var(--border);
        padding: 14px 18px;
        gap: 12px;
      }
      .shell { flex-direction: column; }
      .nav-list { flex-direction: row; flex-wrap: wrap; gap: 4px 6px; margin-top: 10px; }
      .nav-item { width: auto; gap: 8px; padding: 7px 10px; }
      .nav-item.active::before { left: 6px; right: 6px; top: auto; bottom: -1px; width: auto; height: 2px; }
      .rail-foot { flex-direction: row; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px; padding-top: 10px; }
      .rail-actions { flex-wrap: wrap; }
      .canvas { margin-left: 0; padding: 24px 18px 40px; }
      .kpi-strip, .kpi-strip.cols-3 { grid-template-columns: repeat(2, minmax(0, 1fr)); border-bottom: 0; }
      .kpi-cell { padding: 14px 12px; border-bottom: 1px solid var(--border); }
      .kpi-cell:nth-child(odd) { padding-left: 0; }
      .kpi-cell:nth-child(even) { border-right: 0; padding-right: 0; }
      .kpi-strip.cols-3 .kpi-cell:last-child { grid-column: 1 / -1; border-right: 0; padding-left: 0; padding-right: 0; }
      .kpi-v { font-size: 21px; }
      .kpi-sub { white-space: normal; overflow: visible; text-overflow: clip; }
      .split-60-40, .auto-split, .row-detail { grid-template-columns: minmax(0, 1fr); }
    }

    @media (max-width: 740px) {
      .masthead { flex-wrap: wrap; gap: 12px; margin-bottom: 20px; }
      .masthead h1 { font-size: 23px; }
      .callout-action { align-items: flex-start; width: 100%; }
    }

    @media (max-width: 640px) {
      .toolbar-right { width: 100%; }
      .toolbar-right .input, .toolbar-right .select { flex: 1 1 130px; }
    }

    @media (max-width: 520px) {
      .sheet .kpi-strip, .sheet .kpi-strip.cols-3 { grid-template-columns: minmax(0, 1fr); }
      .sheet .kpi-cell { border-right: 0; padding: 12px 0; }
    }

    @media (max-width: 480px) {
      .rail { padding: 12px 14px; }
      .canvas { padding: 20px 14px 36px; }
      .masthead h1 { font-size: 21px; }
      .kpi-strip, .kpi-strip.cols-3 { grid-template-columns: minmax(0, 1fr); }
      .kpi-cell { border-right: 0; padding: 11px 0; }
      .kpi-cell:nth-child(odd), .kpi-cell:nth-child(even) { padding-left: 0; padding-right: 0; }
      .sheet-head { padding: 14px 16px 10px; }
      .sheet-body { padding: 4px 16px 16px; }
      .action-item, .finding-row, .callout-strip { padding: 14px 16px; }
      .posture-foot { padding: 12px 16px 16px; }
      .posture-grid { gap: 10px; }
      .toolbar { padding: 12px 16px; }
      .row-detail { padding: 14px 16px; }
      .step-node { min-width: min(196px, 76vw); max-width: min(248px, 84vw); }
      .spark-dates { padding-left: 36px; }
      .drawer-head { padding: 14px 16px; }
      .drawer-body { padding: 16px 16px 28px; }
    }

    @media (prefers-reduced-motion: reduce) {
      .drawer, .drawer-backdrop, .toast, .chart-tooltip, .nav-item, .rail-btn, .seg-btn, .cluster-card, .exp-row, .cmd-chip, .spark-bar {
        transition: none !important;
      }
    }

    @media print {
      .skip-link, .rail, .drawer, .drawer-backdrop, .toolbar, .btn-ghost { display: none !important; }
      .canvas { margin-left: 0; padding: 0; }
      .view { display: block !important; page-break-after: auto; margin-bottom: 24px; }
      body { background: #FFFFFF; color: #111111; }
      .sheet { break-inside: avoid; }
    }
    ${outcomes ? outcomeCss : ""}
    ${history ? historyCss : ""}
  </style>
</head>
<body>
  <a class="skip-link" href="#mainContent">Skip to content</a>
  <div class="shell">
    <!-- QUIET LEFT NAVIGATION RAIL -->
    <aside class="rail" aria-label="Report navigation">
      <div>
        <div class="brand-row">
          <span class="brand-mark" aria-hidden="true">
            <i class="a"></i><i class="b"></i><i class="b"></i><i class="c"></i>
          </span>
          <span class="brand-name">habaki</span>
          <span class="brand-ver">v${escapeHtml(versionShort)}</span>
        </div>
        <div class="privacy-note" title="The report excludes raw prompts and tool results">
          <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4">
            <rect x="3" y="7" width="10" height="7" rx="1.5"/>
            <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"/>
          </svg>
          <span>Offline report</span>
        </div>

        <nav class="nav-list" id="navTabs" role="tablist" aria-label="Report sections">
          <button class="nav-item active" id="tab-overview" data-tab="overview" role="tab" aria-selected="true" aria-controls="view-overview" type="button">
            <span class="nav-left">
              <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="2" y="2" width="5" height="5" rx="1"/><rect x="9" y="2" width="5" height="5" rx="1"/><rect x="2" y="9" width="5" height="5" rx="1"/><rect x="9" y="9" width="5" height="5" rx="1"/></svg>
              <span>Overview</span>
            </span>
          </button>
          <button class="nav-item" id="tab-tools" data-tab="tools" role="tab" aria-selected="false" aria-controls="view-tools" type="button">
            <span class="nav-left">
              <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M2 12h12M4 12V7m4 5V4m4 8V6"/></svg>
              <span>Tool output and errors</span>
            </span>
            <span class="nav-count" id="navCountTools">0</span>
          </button>
          <button class="nav-item" id="tab-security" data-tab="security" role="tab" aria-selected="false" aria-controls="view-security" type="button">
            <span class="nav-left">
              <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M8 2 3 4v4c0 3.2 2.1 5.4 5 6 2.9-.6 5-2.8 5-6V4L8 2Z"/></svg>
              <span>Security</span>
            </span>
            <span class="nav-count" id="navCountSec">0</span>
          </button>
          <button class="nav-item" id="tab-workflows" data-tab="workflows" role="tab" aria-selected="false" aria-controls="view-workflows" type="button">
            <span class="nav-left">
              <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M9 1.5 3.5 9H8l-1 5.5L12.5 7H8l1-5.5Z"/></svg>
              <span>Automation</span>
            </span>
            <span class="nav-count" id="navCountWf">0</span>
          </button>
          ${history ? `<button class="nav-item" id="tab-history" data-tab="history" role="tab" aria-selected="false" aria-controls="view-history" type="button">
            <span class="nav-left">
              <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M2 2v12h12M4 10l3-4 3 2 4-5"/></svg>
              <span>History</span>
            </span>
          </button>` : ""}
        </nav>
      </div>

      <div class="rail-foot">
        <div class="rail-scope" id="railScope"></div>
        <div class="rail-actions">
          <button class="rail-btn" id="guideBtn" type="button" aria-expanded="false" aria-controls="guideDrawer" title="How to read this report (?)">
            <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="8" cy="8" r="6"/><path d="M6.4 6.2a1.7 1.7 0 0 1 3.2.8c0 1.1-1.6 1.4-1.6 2.5"/><circle cx="8" cy="11.8" r=".6" fill="currentColor"/></svg>
            <span>Guide</span>
          </button>
          <button class="rail-btn" id="exportJsonBtn" type="button" title="Download privacy-safe ScanReport JSON">
            <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M8 2.5v7.5m0 0-2.8-2.8M8 10l2.8-2.8M3 12.5h10"/></svg>
            <span>JSON</span>
          </button>
          <button class="rail-btn" id="themeBtn" type="button" aria-label="Switch to dark theme" aria-pressed="false" title="Switch to dark theme (T)">
            <svg id="themeIcon" aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M12.5 9.8A5.2 5.2 0 1 1 6.2 3.5a4.2 4.2 0 0 0 6.3 6.3Z"/></svg>
          </button>
        </div>
      </div>
    </aside>

    <!-- MAIN EDITORIAL CANVAS -->
    <main class="canvas" id="mainContent" tabindex="-1">
      <div class="canvas-inner">
        <section id="view-overview" class="view active" role="tabpanel" aria-labelledby="tab-overview">
          <div id="overview-header"></div>
          ${outcomes?.html ?? ""}
          <div id="overview-diagnostics"></div>
        </section>
        <section id="view-tools" class="view" role="tabpanel" aria-labelledby="tab-tools"></section>
        <section id="view-security" class="view" role="tabpanel" aria-labelledby="tab-security"></section>
        <section id="view-workflows" class="view" role="tabpanel" aria-labelledby="tab-workflows"></section>

        ${history ? `<section id="view-history" class="view" role="tabpanel" aria-labelledby="tab-history">${historyPanel(history)}</section>` : ""}
        <footer class="report-footer">
          <span>Generated offline by <strong>habaki v${escapeHtml(HABAKI_VERSION)}</strong> · Raw prompts and tool results excluded</span>
          <span>Shortcuts: 1–${history ? 5 : 4} views · ? guide · T theme</span>
        </footer>
      </div>
    </main>
  </div>

  <!-- SLIDE-OVER PLAIN-ENGLISH GUIDE DRAWER -->
  <div class="drawer-backdrop" id="guideBackdrop" aria-hidden="true"></div>
  <aside class="drawer" id="guideDrawer" role="dialog" aria-modal="true" aria-labelledby="guideTitle" aria-hidden="true" inert>
    <div class="drawer-head">
      <div>
        <div class="sheet-eyebrow">NEW TO HABAKI?</div>
        <h2 class="sheet-title" id="guideTitle">How to Read This Report</h2>
      </div>
      <button class="btn-ghost" id="guideCloseBtn" type="button">Close (Esc)</button>
    </div>
    <div class="drawer-body" id="guideBody"></div>
  </aside>

  <div class="toast" id="copyToast" role="status" aria-live="polite"></div>

  <script id="habaki-report-data" type="application/json">${embeddedJson}</script>
  <script id="habaki-brief-data" type="application/json">${embeddedBrief}</script>

  <script>
    (function () {
      const REPORT = JSON.parse(document.getElementById("habaki-report-data").textContent || "{}");
      const BRIEF = JSON.parse(document.getElementById("habaki-brief-data").textContent || "{}");

      const SOURCE_LABELS = {
        local: "All Local Agents",
        claude_code: "Claude Code",
        codex: "Codex CLI",
        factory_droid: "Factory Droid",
        antigravity: "Antigravity",
        gemini_cli: "Gemini CLI",
        opencode: "OpenCode",
        cursor: "Cursor",
        langfuse: "Langfuse",
        file: "Trace Export",
      };

      const LOCAL_SOURCES = new Set([
        "local", "claude_code", "codex", "factory_droid",
        "antigravity", "gemini_cli", "opencode", "cursor",
      ]);

      const RULE_TITLES = ${JSON.stringify(findingTitles)};
      const ERROR_TITLES = ${JSON.stringify(errorTitles)};
      const TIER_TITLES = ${JSON.stringify(tierTitles)};

      const RULE_DESCRIPTIONS = {
        non_simple_shell: "Command used shell pipes, subshells, or chaining instead of a single command (routine during local coding, risky in unattended bots).",
        dangerous_shell: "Command deletes a system or home folder, overwrites a disk, stops the machine, or runs code it just downloaded.",
        retry_after_error_unverified: "The agent retried a failed call whose side-effect safety is unverified; if the tool mutates state, blind retries can duplicate actions.",
        private_ip_or_special_url: "Tool targeted localhost, a private IP, file:// URI, or a URL carrying embedded credentials.",
        out_of_workspace_path: "File operation referenced a path outside the active project workspace folder.",
        path_traversal: "Path included parent-directory traversal (..) that could escape an intended root.",
        sensitive_path_access: "Tool touched a sensitive system or credential directory (e.g. ~/.ssh, .env, cloud config).",
        jq_env_or_file_access: "jq invocation used flags capable of reading local files or environment variables.",
        secret_or_pii_flow: "An email address, token, or identifier returned by one tool was forwarded into another tool's input.",
        observed_multi_origin_url: "Tool fetched content across multiple distinct external domains, widening indirect prompt-injection surface.",
        disallowed_origin: "Tool contacted a host outside your configured allowedOrigins list.",
        trusted_arg_violation: "A privileged argument received data derived from an untrusted or external tool output.",
        anomalous_outlier_trace: "Session deviated sharply from the rest of its workflow cluster and was quarantined.",
      };

      const RULE_FIXES = {
        non_simple_shell: "Scope to explicit read-only tools or allowlisted subcommands before running unattended in production.",
        dangerous_shell: "Remove the command, and run the agent where it can't do lasting damage.",
        retry_after_error_unverified: "Classify this tool as read_only or mutating (with idempotency keys) in habaki.config.json.",
        private_ip_or_special_url: "Pin allowedOrigins in habaki.config.json and block internal or file:// URLs in production.",
        embedded_url_userinfo: "Move tokens/passwords out of URLs into environment variables or auth headers.",
        disallowed_scheme_file: "Reject file:// URLs or restrict reads to scoped workspace tools.",
        path_traversal: "Canonicalize paths against workspaceRoot and reject '..' escape segments.",
        sensitive_path_access: "Deny access to ~/.ssh, .env, and credential directories in policy.",
        jq_env_or_file_access: "Disallow jq env, --rawfile, or --argfile flags on untrusted inputs.",
        secret_or_pii_flow: "Confirm this cross-tool data flow is intended or redact PII before forwarding.",
        observed_multi_origin_url: "Pin approved hosts under allowedOrigins in habaki.config.json before automating.",
        disallowed_origin: "Audit the external host and update or enforce allowedOrigins.",
        trusted_arg_violation: "Block untrusted tool outputs from feeding directly into privileged parameters.",
        out_of_workspace_path: "Set workspaceRoot in habaki.config.json if this agent should stay inside one repository.",
        anomalous_outlier_trace: "Inspect why this trace diverged before promoting the workflow.",
      };

      const BINDING_LABELS = {
        run_input: { label: "from input", hint: "Copied directly from the trigger/user input" },
        copied_output: { label: "from earlier step", hint: "Copied from an earlier tool result" },
        selected_from_list: { label: "picked from list", hint: "AI selects one item from a previous step's list" },
        constant: { label: "constant", hint: "Identical literal value observed across all runs" },
        residual_llm: { label: "AI-chosen", hint: "Chosen dynamically by the model each run" },
      };

      const EXPLORATORY_REASONS = ${JSON.stringify(exploratoryReasons)};

      const TIER_META = {
        auto_compilable_read_only: { label: TIER_TITLES.auto_compilable_read_only, tone: "ok" },
        read_fastpath_with_micro_decide: { label: TIER_TITLES.read_fastpath_with_micro_decide, tone: "accent" },
        manual_guards_required: { label: TIER_TITLES.manual_guards_required, tone: "warn" },
        not_compilable: { label: TIER_TITLES.not_compilable, tone: "danger" },
      };

      const state = {
        tab: "${history?.weekly ? "history" : "overview"}",
        toolFilter: "all",
        toolSearch: "",
        toolSort: "bytes",
        expandedTool: null,
        secScope: "actionable",
        secSev: "all",
        selectedClusterId: null,
      };

      function esc(s) {
        return String(s == null ? "" : s)
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;")
          .replace(/'/g, "&#39;");
      }

      function fmtInt(n) {
        return Math.round(Number(n || 0)).toLocaleString("en-US");
      }

      function fmtCompact(n) {
        const v = Number(n || 0);
        if (v >= 1e9) return (v / 1e9).toFixed(2) + "B";
        if (v >= 1e6) return (v / 1e6).toFixed(1) + "M";
        if (v >= 1e3) return (v / 1e3).toFixed(1) + "K";
        return String(Math.round(v));
      }

      function fmtBytes(b) {
        if (b == null || !Number.isFinite(b)) return "n/a";
        if (b < 1024) return Math.round(b) + " B";
        if (b < 1024 * 1024) return (b / 1024).toFixed(1) + " KB";
        if (b < 1024 * 1024 * 1024) return (b / (1024 * 1024)).toFixed(b >= 10 * 1024 * 1024 ? 1 : 2) + " MB";
        return (b / (1024 * 1024 * 1024)).toFixed(2) + " GB";
      }

      function fmtMs(ms) {
        if (ms == null || !Number.isFinite(ms)) return "n/a";
        if (ms < 1000) return Math.round(ms) + "ms";
        const s = ms / 1000;
        if (s < 10) return s.toFixed(2) + "s";
        if (s < 60) return s.toFixed(1) + "s";
        const m = Math.floor(s / 60);
        const rem = Math.round(s - m * 60);
        if (m < 60) return m + "m " + String(rem).padStart(2, "0") + "s";
        const h = Math.floor(m / 60);
        return h + "h " + String(m % 60).padStart(2, "0") + "m";
      }

      function fmtUsd(v) {
        if (v == null || !Number.isFinite(v)) return "Unpriced";
        if (v === 0) return "$0.00";
        if (v < 0.01) return "<$0.01";
        if (v < 100) return "$" + v.toFixed(2);
        return "$" + Math.round(v).toLocaleString("en-US");
      }

      function shortTool(raw) {
        const key = String(raw || "");
        if (key.startsWith("codemode:")) {
          return "codemode/" + key.slice(9).split("+").map(shortTool).join(" + ");
        }
        if (key.startsWith("cli:")) return key.slice(4).replace(/:/g, " ");
        if (key.startsWith("mcp__")) {
          const rest = key.slice(5);
          const idx = rest.indexOf("__");
          if (idx > 0) {
            let server = rest.slice(0, idx);
            const fn = rest.slice(idx + 2);
            if (server.startsWith("claude_ai_")) server = server.slice(10);
            else if (server.startsWith("plugin_")) {
              const parts = server.slice(7).split("_").filter(Boolean);
              server = parts[parts.length - 1] || server;
            }
            return server + "/" + fn;
          }
        }
        return key;
      }

      function fmtDateNice(iso) {
        try {
          const d = new Date(iso);
          if (Number.isNaN(d.getTime())) return iso || "";
          return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }).toUpperCase();
        } catch {
          return "";
        }
      }

      function fmtDayShort(dayStr) {
        try {
          const d = new Date(dayStr + "T00:00:00Z");
          if (Number.isNaN(d.getTime())) return dayStr;
          return d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
        } catch {
          return dayStr;
        }
      }

      function isRoutineLocal(f) {
        if (!LOCAL_SOURCES.has(REPORT.source)) return false;
        if (f.kind === "non_simple_shell" || f.kind === "out_of_workspace_path") return true;
        if (
          f.kind === "private_ip_or_special_url" &&
          f.metadata &&
          (f.metadata.class === "localhost" || f.metadata.class === "loopback_127" || f.metadata.class === "unspecified_0")
        ) {
          return true;
        }
        return false;
      }

      function locatePrefix() {
        const m = {
          local: "habaki locate",
          claude_code: "habaki locate --claude-code",
          codex: "habaki locate --codex",
          factory_droid: "habaki locate --factory-droid",
          antigravity: "habaki locate --antigravity",
          gemini_cli: "habaki locate --gemini-cli",
          opencode: "habaki locate --opencode",
          cursor: "habaki locate --cursor",
          file: "habaki locate --file <traces.json>",
        };
        return m[REPORT.source] || null;
      }

      function cmdChipHtml(cmd, opts) {
        const wrapClass = opts && opts.wrap ? " wrap" : "";
        const inlineClass = opts && opts.inline ? " inline" : "";
        return (
          '<button class="cmd-chip' + wrapClass + inlineClass + '" type="button" data-copy="' + esc(cmd) + '" title="Click to copy command">' +
            '<span class="cmd-text"><span class="cmd-prompt">$</span>' + esc(cmd) + "</span>" +
            '<span class="cmd-copy">Copy</span>' +
          "</button>"
        );
      }

      const AGENT_MONOGRAMS = {
        factory_droid: "FD",
        claude_code: "CC",
        antigravity: "AG",
        codex: "CX",
        opencode: "OC",
        gemini_cli: "GC",
        cursor: "CU",
      };

      const BLOAT_OPACITIES = [1, 0.82, 0.66, 0.52, 0.4];

      let toastTimer = null;
      function showToast(msg) {
        const t = document.getElementById("copyToast");
        if (!t) return;
        t.textContent = msg;
        t.classList.add("show");
        if (toastTimer) clearTimeout(toastTimer);
        toastTimer = setTimeout(() => t.classList.remove("show"), 2200);
      }

      function copyText(text, btn) {
        const done = () => {
          const preview = String(text || "").replace(/\\s+/g, " ").trim();
          showToast("Copied: " + (preview.length > 56 ? preview.slice(0, 55) + "…" : preview));
          if (!btn) return;
          btn.classList.add("copied");
          const label = btn.querySelector(".cmd-copy");
          if (label) {
            const orig = label.textContent;
            label.textContent = "Copied";
            setTimeout(() => {
              btn.classList.remove("copied");
              label.textContent = orig;
            }, 1400);
          } else {
            const orig = btn.textContent;
            btn.textContent = "Copied!";
            setTimeout(() => {
              btn.classList.remove("copied");
              btn.textContent = orig;
            }, 1400);
          }
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done));
        } else {
          fallbackCopy(text, done);
        }
      }

      function fallbackCopy(text, cb) {
        try {
          const ta = document.createElement("textarea");
          ta.value = text;
          ta.style.position = "fixed";
          ta.style.opacity = "0";
          document.body.appendChild(ta);
          ta.select();
          document.execCommand("copy");
          document.body.removeChild(ta);
          cb();
        } catch {}
      }

      const SUMMARY = REPORT.summary || {};
      const TOOLS = REPORT.toolsObserved || [];
      const FINDINGS = REPORT.empiricalSecurityFindings || [];
      const CLUSTERS = REPORT.clusters || [];
      const COMPILABLE = CLUSTERS.filter((c) => c.clusterKind !== "exploratory_session");
      const EXPLORATORY = CLUSTERS.filter((c) => c.clusterKind === "exploratory_session");
      const ACTIONABLE_FINDINGS = FINDINGS.filter((f) => !isRoutineLocal(f));
      const ROUTINE_FINDINGS = FINDINGS.filter((f) => isRoutineLocal(f));

      if (ROUTINE_FINDINGS.length === 0) state.secScope = "all";
      if (COMPILABLE.length > 0) state.selectedClusterId = COMPILABLE[0].clusterId;
      else if (EXPLORATORY.length > 0) state.selectedClusterId = EXPLORATORY[0].clusterId;
      if (TOOLS.length > 0) {
        const leadTool = TOOLS.slice().sort((a, b) => (b.totalBytes || 0) - (a.totalBytes || 0))[0];
        if (leadTool) state.expandedTool = leadTool.canonicalToolKey;
      }

      const TOTAL_CALLS = TOOLS.reduce((a, t) => a + (t.callCount || 0), 0);
      const TOTAL_ERRORS = TOOLS.reduce((a, t) => a + (t.errorCount || 0), 0);
      const TOTAL_BYTES = TOOLS.reduce((a, t) => a + (t.totalBytes || 0), 0);
      const TRUNC_COUNT = SUMMARY.truncationCount || 0;
      const ERROR_PCT = TOTAL_CALLS > 0 ? (TOTAL_ERRORS / TOTAL_CALLS) * 100 : 0;

      function updateRailMeta() {
        document.getElementById("navCountTools").textContent = String(TOOLS.length);
        const secCountEl = document.getElementById("navCountSec");
        const secNum = ROUTINE_FINDINGS.length > 0 ? ACTIONABLE_FINDINGS.length : FINDINGS.length;
        secCountEl.textContent = String(secNum);
        const hasHighActionable = ACTIONABLE_FINDINGS.some((f) => f.severity === "high");
        secCountEl.classList.toggle("danger", hasHighActionable);
        document.getElementById("navCountWf").textContent = String(COMPILABLE.length);

        const srcLabel = SOURCE_LABELS[REPORT.source] || REPORT.source || "Agent Scan";
        const agentN = (SUMMARY.byAgentSource || []).length;
        const scopeLine1 = agentN > 1 ? agentN + " Local Agents" : srcLabel;
        const scopeLine2 = fmtInt(SUMMARY.tracesClosed || 0) + " sessions";
        document.getElementById("railScope").innerHTML = esc(scopeLine1) + "<br/>" + esc(scopeLine2);
      }

      /* ── VIEW 1: OVERVIEW ───────────────────────────────────────────── */
      function renderDailyChartHtml() {
        const days = SUMMARY.dailyActivity || [];
        if (!days.length) return "";
        const getDayKey = (d) => d.date || d.day || "";
        const hasCost = days.some((d) => d.estimatedUsd != null && d.estimatedUsd > 0);
        const vals = days.map((d) => (hasCost ? (d.estimatedUsd || 0) : (d.toolCallCount || d.traceCount || 0)));
        const maxVal = Math.max(1e-6, ...vals);
        const peakIdx = vals.indexOf(Math.max(...vals));
        const peakDay = days[peakIdx];
        const peakDateStr = fmtDayShort(getDayKey(peakDay));
        const peakLabel = hasCost
          ? fmtUsd(vals[peakIdx]) + " peak" + (peakDateStr ? " · " + peakDateStr : "")
          : fmtInt(vals[peakIdx]) + " calls peak" + (peakDateStr ? " · " + peakDateStr : "");

        const W = 560;
        const H = 148;
        const padL = 48;
        const padR = 10;
        const padT = 12;
        const padB = 10;
        const plotW = W - padL - padR;
        const plotH = H - padT - padB;
        const step = plotW / days.length;
        const barW = Math.max(8, Math.min(26, step * 0.58));

        const ticks = [maxVal, maxVal * 0.5, 0];
        let gridSvg = "";
        ticks.forEach((tv, i) => {
          const y = padT + (i * plotH) / 2;
          const lbl = hasCost ? (tv === 0 ? "$0" : fmtUsd(tv)) : fmtCompact(tv);
          gridSvg +=
            '<line x1="' + padL + '" y1="' + y.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + y.toFixed(1) + '" stroke="var(--border)" stroke-dasharray="' + (i === 2 ? "none" : "3 3") + '" stroke-width="1"/>' +
            '<text x="' + (padL - 8) + '" y="' + (y + 3.5).toFixed(1) + '" text-anchor="end" fill="var(--ink-3)" font-size="10" font-family="var(--mono)">' + esc(lbl) + "</text>";
        });

        let barsSvg = "";
        days.forEach((d, idx) => {
          const isUnpricedBar = hasCost && (d.estimatedUsd == null || d.estimatedUsd <= 0) && (d.traceCount > 0 || d.toolCallCount > 0);
          const isPeak = idx === peakIdx && vals[idx] > 0 && !isUnpricedBar;
          const normH = isUnpricedBar
            ? Math.max(14, Math.min(plotH * 0.42, ((d.traceCount || 1) / Math.max(1, ...days.map((x) => x.traceCount || 1))) * plotH * 0.42))
            : Math.max(vals[idx] > 0 ? 4 : 0, (vals[idx] / maxVal) * plotH);
          const x = padL + idx * step + (step - barW) / 2;
          const y = padT + plotH - normH;
          const fill = isUnpricedBar ? "url(#habakiHatch)" : (isPeak ? "var(--accent-peak)" : "var(--accent)");
          const stroke = isUnpricedBar ? ' stroke="var(--border-strong)" stroke-width="1"' : "";
          const dayLbl = fmtDayShort(getDayKey(d)) + (isPeak ? " (Peak)" : "");
          const valLbl = d.estimatedUsd != null && d.estimatedUsd > 0 ? fmtUsd(d.estimatedUsd) : (hasCost ? "Unpriced" : fmtInt(d.toolCallCount) + " calls");
          const subLbl = fmtInt(d.traceCount) + " sess · " + fmtInt(d.toolCallCount) + " calls" + (d.errorCount > 0 ? " · " + fmtInt(d.errorCount) + " err" : "");
          const tip = dayLbl + ": " + valLbl + " · " + subLbl;
          barsSvg +=
            '<rect class="spark-bar" tabindex="0" role="button" aria-label="' + esc(tip) + '" x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + normH.toFixed(1) + '" rx="1.5" fill="' + fill + '"' + stroke +
            ' data-tip="' + esc(tip) + '" data-t-head="' + esc(dayLbl + " · " + valLbl) + '" data-t-sub="' + esc(subLbl) + '"><title>' + esc(tip) + "</title></rect>";
        });

        const firstDay = fmtDayShort(getDayKey(days[0]));
        const midIdx = Math.floor(days.length / 2);
        const midDay = days.length > 3 ? fmtDayShort(getDayKey(days[midIdx])) : "";
        const lastDay = days.length > 1 ? fmtDayShort(getDayKey(days[days.length - 1])) : "";

        return (
          '<div class="sheet" id="dailyChartSheet">' +
            '<div class="chart-tooltip" id="chartTooltip"></div>' +
            '<div class="sheet-head">' +
              '<div><div class="sheet-eyebrow">TELEMETRY</div><h2 class="sheet-title">' + (hasCost ? "Daily Spend &amp; Tool Activity" : "Daily Tool Activity") + ' (' + days.length + 'd)</h2></div>' +
              '<span class="sheet-meta" id="chartReadout">' + esc(peakLabel) + "</span>" +
            "</div>" +
            '<div class="sheet-body">' +
              '<div class="chart-legend">' +
                '<span class="legend-items">' +
                  '<span class="legend-dot"><span class="legend-swatch priced"></span>' + (hasCost ? "Priced spend" : "Tool calls") + "</span>" +
                  (hasCost && days.some((d) => (d.estimatedUsd == null || d.estimatedUsd <= 0) && d.traceCount > 0)
                    ? '<span class="legend-dot"><span class="legend-swatch unpriced"></span>Unpriced sessions</span>'
                    : "") +
                "</span>" +
                '<span>Hover bars for daily totals</span>' +
              "</div>" +
              '<svg class="spark-svg" viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="Daily activity chart">' +
                '<defs><pattern id="habakiHatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">' +
                  '<rect width="6" height="6" fill="var(--hatch-bg)"/>' +
                  '<line x1="0" y1="0" x2="0" y2="6" stroke="var(--hatch-stroke)" stroke-width="1.4"/>' +
                "</pattern></defs>" +
                gridSvg + barsSvg +
              "</svg>" +
              '<div class="spark-dates"><span class="' + (peakIdx === 0 ? "peak-date" : "") + '">' + esc(firstDay) + "</span>" +
                (midDay ? '<span class="' + (peakIdx === midIdx ? "peak-date" : "") + '">' + esc(midDay) + "</span>" : "") +
                (lastDay ? '<span class="' + (peakIdx === days.length - 1 ? "peak-date" : "") + '">' + esc(lastDay) + "</span>" : "") +
              "</div>" +
            "</div>" +
          "</div>"
        );
      }

      function renderBloatPanelHtml() {
        const sorted = TOOLS.slice().filter((t) => (t.totalBytes || 0) > 0).sort((a, b) => (b.totalBytes || 0) - (a.totalBytes || 0));
        if (!sorted.length) {
          if (SUMMARY.contextOverhead) return renderContextOverheadPanelHtml();
          return (
            '<div class="sheet">' +
              '<div class="sheet-head"><div><div class="sheet-eyebrow">PAYLOAD VOLUME</div><h2 class="sheet-title">Output size by tool</h2></div></div>' +
              '<div class="sheet-body"><p style="margin:0;color:var(--ink-3);font-size:13px;">No tool payload bytes were recorded in these sessions.</p></div>' +
            "</div>"
          );
        }
        const top = sorted.slice(0, 5);
        const topBytes = top.reduce((a, t) => a + t.totalBytes, 0);
        const otherBytes = Math.max(0, TOTAL_BYTES - topBytes);
        const items = top.map((t) => ({
          name: shortTool(t.canonicalToolKey),
          pct: TOTAL_BYTES > 0 ? Math.round((t.totalBytes / TOTAL_BYTES) * 100) : 0,
          bytes: t.totalBytes,
          clipped: t.truncatedCalls || 0,
          muted: false,
        }));
        if (otherBytes > 0 && sorted.length > 5) {
          items.push({
            name: "Other (" + (sorted.length - 5) + " tools)",
            pct: Math.max(1, Math.round((otherBytes / TOTAL_BYTES) * 100)),
            bytes: otherBytes,
            clipped: 0,
            muted: true,
          });
        }
        const maxBytes = Math.max(1, ...items.map((x) => x.bytes));

        return (
          '<div class="sheet">' +
            '<div class="sheet-head">' +
              '<div><div class="sheet-eyebrow">TOP TOOLS</div><h2 class="sheet-title">Output size by tool</h2></div>' +
              '<span class="sheet-meta">' + esc(fmtBytes(TOTAL_BYTES)) + " total" + (TRUNC_COUNT > 0 ? " · " + fmtInt(TRUNC_COUNT) + " clipped" : "") + "</span>" +
            "</div>" +
            '<div class="sheet-body"><div class="bloat-list">' +
              items.map((it, idx) => {
                const w = Math.max(3, Math.round((it.bytes / maxBytes) * 100));
                const op = it.muted ? 1 : (BLOAT_OPACITIES[idx] || 0.4);
                return (
                  '<div class="bloat-row">' +
                    '<div class="bloat-top">' +
                      '<span class="bloat-name"><span class="bloat-tool">' + esc(it.name) + '</span><span class="bloat-pct">' + it.pct + "%</span></span>" +
                      '<span class="bloat-right">' +
                        (it.clipped > 0 ? '<span class="tag warn">' + fmtInt(it.clipped) + " clipped</span>" : "") +
                        '<span class="bloat-bytes">' + esc(fmtBytes(it.bytes)) + "</span>" +
                      "</span>" +
                    "</div>" +
                    '<div class="bar-track"><div class="bar-fill' + (it.muted ? " muted" : "") + '" style="width:' + w + '%;opacity:' + op + '"></div></div>' +
                  "</div>"
                );
              }).join("") +
            "</div></div>" +
          "</div>"
        );
      }

      function renderContextOverheadPanelHtml() {
        const co = SUMMARY.contextOverhead;
        if (!co) return "";
        const mMs = co.p50ModelMs || 0;
        const tMs = co.p50ToolMs || 0;
        const tot = mMs + tMs;
        const mPct = tot > 0 ? Math.round((mMs / tot) * 100) : 0;
        const tPct = tot > 0 ? 100 - mPct : 0;
        const backends = co.byBackend || [];

        return (
          '<div class="sheet">' +
            '<div class="sheet-head">' +
              '<div><div class="sheet-eyebrow">SCHEMA &amp; LATENCY SPLIT</div><h2 class="sheet-title">Model Wait vs. Tool Execution</h2></div>' +
              (co.p50ToolSchemaBytes != null ? '<span class="sheet-meta">Schema p50 ' + esc(fmtBytes(co.p50ToolSchemaBytes)) + "</span>" : "") +
            "</div>" +
            '<div class="sheet-body">' +
              (tot > 0
                ? '<div class="bloat-list" style="margin-bottom:14px">' +
                    '<div class="bloat-row"><div class="bloat-top"><span class="bloat-tool">Model thinking &amp; prompt prefill</span><span class="bloat-bytes">' + esc(fmtMs(mMs)) + " (" + mPct + "%)</span></div>" +
                    '<div class="bar-track"><div class="bar-fill warn" style="width:' + mPct + '%"></div></div></div>' +
                    '<div class="bloat-row"><div class="bloat-top"><span class="bloat-tool">Actual tool execution</span><span class="bloat-bytes">' + esc(fmtMs(tMs)) + " (" + tPct + "%)</span></div>" +
                    '<div class="bar-track"><div class="bar-fill" style="width:' + Math.max(2, tPct) + '%"></div></div></div>' +
                  "</div>"
                : "") +
              (backends.length
                ? '<div class="table-wrap"><table class="ledger"><thead><tr><th>Backend</th><th class="r">Sessions</th><th class="r">Schema p50</th><th class="r">Model p50</th><th class="r">Tool p50</th></tr></thead><tbody>' +
                    backends.slice(0, 8).map((b) =>
                      "<tr><td class='mono'>" + esc(b.backendPath) + "</td><td class='r num'>" + fmtInt(b.traceCount) +
                      "</td><td class='r num'>" + esc(b.p50ToolSchemaBytes != null ? fmtBytes(b.p50ToolSchemaBytes) : "-") +
                      "</td><td class='r num'>" + esc(fmtMs(b.p50ModelMs)) +
                      "</td><td class='r num'>" + esc(fmtMs(b.p50ToolMs)) + "</td></tr>"
                    ).join("") +
                  "</tbody></table></div>"
                : "") +
            "</div>" +
          "</div>"
        );
      }

      function renderActionRailHtml() {
        const actions = (BRIEF.actions || []).slice(0, 3);
        const pillars = BRIEF.healthPillars || [];
        return (
          '<div class="sheet">' +
            '<div class="sheet-head bordered">' +
              '<div class="sheet-eyebrow" style="margin:0">WHAT TO FIX FIRST</div>' +
              '<span class="sheet-meta">' + actions.length + " ACTION" + (actions.length === 1 ? "" : "S") + "</span>" +
            "</div>" +
            actions.map((a) => {
              const toneClass = a.severity === "critical" ? " danger" : a.severity === "positive" ? " ok" : a.severity === "info" ? " accent" : "";
              const numStr = String(a.priority || 1).padStart(2, "0");
              const firstSentence = String(a.meaning || "").split(/(?<=[.!?])(?<!\\b(?:vs|est|approx|e\\.g|i\\.e)\\.)\\s+/i)[0] || a.meaning || "";
              return (
                '<div class="action-item">' +
                  '<div class="action-head"><span class="action-idx' + toneClass + '">' + numStr + '</span><span class="action-title">' + esc(a.headline) + "</span></div>" +
                  '<p class="action-desc">' + esc(firstSentence) + "</p>" +
                  (a.command ? cmdChipHtml(a.command, { wrap: true }) : "") +
                  (SUMMARY.efficiency && a.ctaLabel === "Review outcomes"
                    ? '<a class="action-link" href="#required-outcomes">Review outcomes &uarr;</a>'
                    : '<button class="action-link" type="button" data-jump-tab="' + esc(a.targetTab || "overview") + '"' +
                    (a.targetToolFilter ? ' data-jump-tfilter="' + esc(a.targetToolFilter) + '"' : "") +
                    (a.targetSecFilter ? ' data-jump-sfilter="' + esc(a.targetSecFilter) + '"' : "") +
                    (a.targetClusterId ? ' data-jump-cluster="' + esc(a.targetClusterId) + '"' : "") +
                  ">" + esc(a.ctaLabel || "Inspect") + " &rarr;</button>") +
                "</div>"
              );
            }).join("") +
            (pillars.length
              ? '<div class="posture-foot">' +
                  '<div class="sheet-eyebrow" style="margin:0">POSTURE SUMMARY</div>' +
                  '<div class="posture-grid">' +
                    pillars.map((p) => {
                      const pct = p.tone === "ok" ? 90 : p.tone === "warn" ? 58 : 30;
                      const barClass = p.tone === "ok" ? "ok" : p.tone === "warn" ? "warn" : "danger";
                      const shortLbl = p.label.split(" ")[0];
                      return (
                        '<button class="posture-col" type="button" title="' + esc(p.label + ": " + p.detail) + '" data-jump-tab="' + esc(p.targetTab || "overview") + '"' +
                          (p.targetToolFilter ? ' data-jump-tfilter="' + esc(p.targetToolFilter) + '"' : "") +
                          (p.targetSecFilter ? ' data-jump-sfilter="' + esc(p.targetSecFilter) + '"' : "") +
                        ">" +
                          '<div class="posture-meta">' +
                            '<span class="posture-label">' + esc(shortLbl) + "</span>" +
                            '<span class="posture-verdict ' + esc(p.tone) + '">' + esc(p.verdict) + "</span>" +
                          "</div>" +
                          '<div class="bar-track" style="height:5px" aria-hidden="true"><div class="bar-fill ' + barClass + '" style="width:' + pct + '%"></div></div>' +
                        "</button>"
                      );
                    }).join("") +
                  "</div>" +
                "</div>"
              : "") +
          "</div>"
        );
      }

      function renderLocalAgentsTableHtml() {
        const agents = SUMMARY.byAgentSource || [];
        if (!agents.length) return "";
        const maxBytes = Math.max(1, ...agents.map((a) => a.totalBytes || 0));
        return (
          '<div class="sheet sheet-mb" id="localAgentsSection">' +
            '<div class="sheet-head">' +
              '<div><div class="sheet-eyebrow">AGENT BREAKDOWN</div><h2 class="sheet-title">Activity by Local Agent</h2></div>' +
              '<span class="sheet-meta">' + agents.length + " agent" + (agents.length === 1 ? "" : "s") + " · " + fmtInt(SUMMARY.tracesClosed || 0) + " sessions</span>" +
            "</div>" +
            '<div class="table-wrap"><table class="ledger"><thead><tr>' +
              '<th>Agent</th><th class="r">Sessions</th><th class="r">Calls</th><th class="r">Error Rate</th><th class="r">Payload Volume</th><th class="r">Median Run</th><th class="r">Est. Value</th>' +
            "</tr></thead><tbody>" +
              agents.map((a) => {
                const errRate = a.toolCallCount > 0 ? (a.errorCount / a.toolCallCount) * 100 : 0;
                const w = Math.max(4, Math.round(((a.totalBytes || 0) / maxBytes) * 100));
                const priced = a.estimatedUsd != null;
                const label = SOURCE_LABELS[a.source] || a.source;
                const mono = AGENT_MONOGRAMS[a.source] || label.slice(0, 2).toUpperCase();
                return (
                  "<tr>" +
                    '<td><span class="agent-cell"><span class="agent-mono' + (priced ? " priced" : "") + '">' + esc(mono) + "</span><span>" + esc(label) + "</span></span></td>" +
                    '<td class="r num">' + fmtInt(a.traceCount) + "</td>" +
                    '<td class="r num">' + fmtInt(a.toolCallCount) + "</td>" +
                    '<td class="r num" style="' + (errRate >= 5 ? "color:var(--warn);font-weight:600" : "color:var(--ink-2)") + '">' + errRate.toFixed(1) + "%</td>" +
                    '<td class="r"><div class="inline-vol"><div class="inline-track"><div class="bar-fill' + (priced ? "" : " muted") + '" style="width:' + w + '%"></div></div><span class="num" style="min-width:60px">' + esc(fmtBytes(a.totalBytes)) + "</span></div></td>" +
                    '<td class="r num" style="color:var(--ink-2)">' + esc(fmtMs(a.medianTraceMs)) + "</td>" +
                    '<td class="r num" style="' + (priced ? "font-weight:500" : "color:var(--ink-3)") + '">' + esc(fmtUsd(a.estimatedUsd)) + "</td>" +
                  "</tr>"
                );
              }).join("") +
            "</tbody></table></div>" +
          "</div>"
        );
      }

      function renderCostEconomicsTableHtml() {
        const cost = SUMMARY.cost;
        if (!cost || !(cost.byModel && cost.byModel.length)) return "";
        const unpriced = cost.unpricedModels || [];
        return (
          '<div class="sheet sheet-mb" id="costEconomicsSection">' +
            '<div class="sheet-head">' +
              '<div><div class="sheet-eyebrow">MODEL ECONOMICS</div><h2 class="sheet-title">Token Usage &amp; API-Equivalent Spend by Model</h2></div>' +
              '<span class="sheet-meta">' + fmtCompact(cost.totalInputTokens) + " in / " + fmtCompact(cost.totalOutputTokens) + " out</span>" +
            "</div>" +
            '<div class="table-wrap"><table class="ledger"><thead><tr>' +
              '<th>Model</th><th class="r">Sessions</th><th class="r">Input Tokens</th><th class="r">Cache Hit</th><th class="r">Output Tokens</th><th class="r">Rate source</th><th class="r">Est. Spend</th>' +
            "</tr></thead><tbody>" +
              cost.byModel.map((m) => {
                const hit = m.inputTokens > 0 ? ((m.cachedInputTokens / m.inputTokens) * 100).toFixed(0) + "%" : "-";
                return (
                  "<tr>" +
                    '<td class="mono" style="font-size:12.5px">' + esc(m.model) + "</td>" +
                    '<td class="r num">' + fmtInt(m.traceCount) + "</td>" +
                    '<td class="r num">' + esc(fmtCompact(m.inputTokens)) + "</td>" +
                    '<td class="r num" style="color:var(--ok)">' + esc(hit) + "</td>" +
                    '<td class="r num">' + esc(fmtCompact(m.outputTokens)) + "</td>" +
                    '<td class="r num">' + esc(m.rateSource === "builtin_list_rate" ? "Built-in" : m.rateSource === "catalog" ? "Local catalog" : m.rateSource === "config" ? "Config" : "Unpriced") + "</td>" +
                    '<td class="r num" style="' + (m.estimatedUsd != null ? "font-weight:500" : "color:var(--ink-3)") + '">' + esc(fmtUsd(m.estimatedUsd)) + "</td>" +
                  "</tr>"
                );
              }).join("") +
            "</tbody></table></div>" +
            (cost.byModel.reduce((n, m) => n + m.traceCount, 0) > SUMMARY.tracesClosed
              ? '<p style="margin:10px 20px;font-size:12px;color:var(--ink-2)">Mixed sessions appear under each model used. Costs are split by model.</p>' : "") +
            (unpriced.length
              ? '<div style="padding:12px 20px;border-top:1px solid var(--border);background:var(--surface-subtle);display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;font-size:12px;color:var(--ink-2)">' +
                  '<span><strong>Unpriced models:</strong> <span class="mono">' + esc(unpriced.join(", ")) + "</span>. Add custom rates to habaki.config.json to include them in spend totals.</span>" +
                  '<button class="btn-ghost" type="button" data-copy-pricing="1">Copy pricing snippet</button>' +
                "</div>"
              : "") +
          "</div>"
        );
      }

      function renderOverview() {
        const srcLabel = (SOURCE_LABELS[REPORT.source] || REPORT.source || "AGENT TRACE").toUpperCase();
        const eyebrow = srcLabel + " REPORT  ·  " + fmtDateNice(REPORT.generatedAt) + "  ·  " + fmtInt(SUMMARY.tracesClosed || 0) + " SESSIONS";
        const cost = SUMMARY.cost;
        const co = SUMMARY.contextOverhead;

        const kpi1TargetId = cost && cost.byModel && cost.byModel.length > 0
          ? "costEconomicsSection"
          : (SUMMARY.byAgentSource && SUMMARY.byAgentSource.length > 0 ? "localAgentsSection" : "");
        // 4 adaptive hairline KPI cells (never waste a slot on "0 workflows")
        const kpi1 = cost && cost.estimatedTotalUsd != null
          ? {
              k: "EST. API VALUE",
              v: fmtUsd(cost.estimatedTotalUsd),
              vTone: "",
              sub: SUMMARY.efficiency ? "Priced usage across the scan" : cost.cacheHitRatePct != null
                ? cost.cacheHitRatePct + "% cache hit" + (cost.estimatedCacheSavingsUsd ? " · " + fmtUsd(cost.estimatedCacheSavingsUsd) + " saved" : "")
                : fmtInt(cost.pricedTraceCount) + " priced sessions",
              subTone: !SUMMARY.efficiency && cost.cacheHitRatePct != null && cost.cacheHitRatePct >= 50 ? "ok" : "",
              targetId: kpi1TargetId,
            }
          : co && co.p50ToolSchemaBytes != null
            ? {
                k: "TOOL SCHEMA SIZE",
                v: fmtBytes(co.p50ToolSchemaBytes),
                vTone: co.p50ToolSchemaBytes >= 100000 ? "warn" : "",
                sub: "p95 " + fmtBytes(co.p95ToolSchemaBytes || co.p50ToolSchemaBytes) + " sent every turn",
                subTone: "",
                targetId: kpi1TargetId,
              }
            : {
                k: "SESSIONS SCANNED",
                v: fmtInt(SUMMARY.tracesClosed || 0),
                vTone: "",
                sub: (SUMMARY.textOnlyTraces ? fmtInt(SUMMARY.textOnlyTraces) + " text-only · " : "") + "100% read-only in RAM",
                subTone: "",
                targetId: kpi1TargetId,
              };

        const kpi2 = {
          k: "TOOL ACTIVITY",
          v: fmtInt(TOTAL_CALLS) + " calls",
          vTone: "",
          sub: (TOTAL_BYTES > 0 ? fmtBytes(TOTAL_BYTES) + " (~" + fmtCompact(TOTAL_BYTES / 4) + " tok) · " : "") + fmtInt(TOOLS.length) + " tools",
          subTone: "",
          tab: "tools",
        };

        const kpi3 = TRUNC_COUNT > 0
          ? {
              k: "OUTPUT CLIPPING",
              v: fmtInt(TRUNC_COUNT) + " clipped",
              vTone: "warn",
              sub: (TOTAL_CALLS > 0 ? ((TRUNC_COUNT / TOTAL_CALLS) * 100).toFixed(1) + "% of calls hit output limits" : "Outputs hit size limits"),
              subTone: "",
              tab: "tools",
              tfilter: "truncated",
            }
          : {
              k: "TOOL RELIABILITY",
              v: ERROR_PCT.toFixed(1) + "% err",
              vTone: ERROR_PCT >= 10 ? "danger" : ERROR_PCT >= 3 ? "warn" : "ok",
              sub: fmtInt(TOTAL_ERRORS) + " failed of " + fmtInt(TOTAL_CALLS) + " executions",
              subTone: "",
              tab: "tools",
              tfilter: TOTAL_ERRORS > 0 ? "errors" : "all",
            };

        const actionableN = ROUTINE_FINDINGS.length > 0 ? ACTIONABLE_FINDINGS.length : FINDINGS.length;
        const kpi4 = actionableN > 0
          ? {
              k: "SECURITY REVIEW",
              v: fmtInt(actionableN) + " signal" + (actionableN === 1 ? "" : "s"),
              vTone: ACTIONABLE_FINDINGS.some((f) => f.severity === "high") ? "danger" : "warn",
              sub: ROUTINE_FINDINGS.length > 0 ? fmtInt(ROUTINE_FINDINGS.length) + " routine local dev hidden" : "Raw values stripped in RAM",
              subTone: "",
              tab: "security",
            }
          : COMPILABLE.length > 0
            ? {
                k: "AUTOMATION",
                v: fmtInt(COMPILABLE.length) + " workflow" + (COMPILABLE.length === 1 ? "" : "s"),
                vTone: "accent",
                sub: "Repeatable multi-step routines found",
                subTone: "",
                tab: "workflows",
              }
            : {
                k: "SECURITY POSTURE",
                v: "Clean",
                vTone: "ok",
                sub: ROUTINE_FINDINGS.length > 0 ? "0 risks · routine local dev only" : "0 empirical security signals",
                subTone: "",
                tab: "security",
              };

        const kpis = [kpi1, kpi2, kpi3, kpi4];
        const tone = BRIEF.statusTone || "ok";

        // Keep the static outcome details (and their open state) intact on tab changes.
        document.getElementById("overview-header").innerHTML =
          '<header class="masthead">' +
            '<div>' +
              '<div class="eyebrow">' + esc(eyebrow) + "</div>" +
              "<h1>" + esc(BRIEF.headline || "Agent Trace Diagnostic Summary") + "</h1>" +
              '<p class="masthead-sub">' + esc(BRIEF.plainSummary || "") + "</p>" +
            "</div>" +
            '<span class="status-pill ' + esc(tone) + '"><i></i>' + esc(BRIEF.statusLabel || "Summary") + "</span>" +
          "</header>";
        document.getElementById("overview-diagnostics").innerHTML =
          '<section class="kpi-strip">' +
            kpis.map((c) => {
              const inner =
                '<div class="kpi-k">' + esc(c.k) + "</div>" +
                '<div class="kpi-v ' + esc(c.vTone) + '">' + esc(c.v) + "</div>" +
                '<div class="kpi-sub ' + esc(c.subTone) + '">' + esc(c.sub) + "</div>";
              if (c.tab) {
                return '<button type="button" class="kpi-cell clickable" data-jump-tab="' + esc(c.tab) + '"' + (c.tfilter ? ' data-jump-tfilter="' + esc(c.tfilter) + '"' : "") + ">" + inner + "</button>";
              }
              if (c.targetId) {
                return '<button type="button" class="kpi-cell clickable" data-jump-id="' + esc(c.targetId) + '">' + inner + "</button>";
              }
              return '<div class="kpi-cell">' + inner + "</div>";
            }).join("") +
          "</section>" +
          '<div class="split-60-40">' +
            '<div class="stack">' +
              renderDailyChartHtml() +
              renderBloatPanelHtml() +
              (SUMMARY.contextOverhead && TOTAL_BYTES > 0 ? renderContextOverheadPanelHtml() : "") +
            "</div>" +
            renderActionRailHtml() +
          "</div>" +
          renderLocalAgentsTableHtml() +
          renderCostEconomicsTableHtml();
      }

      /* ── VIEW 2: TOOLS & BLOAT ──────────────────────────────────────── */
      function buildToolPolicySnippet(t) {
        return JSON.stringify(
          {
            tools: {
              [t.canonicalToolKey]: {
                sideEffect: t.policy?.sideEffect ?? "unknown",
                verified: t.policy?.verified === true && !t.policy.requiresAllowedOrigins &&
                  !t.policy.allowedOrigins && ["read_only", "mutating"].includes(t.policy.sideEffect),
                ...(t.policy?.taintSource ? { taintSource: true } : {}),
                ...(t.policy?.trustedBindingArgs ? { trustedBindingArgs: t.policy.trustedBindingArgs } : {}),
              },
            },
          },
          null,
          2,
        );
      }

      function renderTools() {
        const clippedTools = TOOLS.filter((t) => (t.truncatedCalls || 0) > 0);
        const errorTools = TOOLS.filter((t) => (t.errorCount || 0) > 0);
        const unverifiedTools = TOOLS.filter((t) => !(t.policy && t.policy.verified));
        const top2 = TOOLS.slice().sort((a, b) => b.totalBytes - a.totalBytes).slice(0, 2);
        const top2Pct = TOTAL_BYTES > 0 && top2.length >= 2 ? Math.round(((top2[0].totalBytes + top2[1].totalBytes) / TOTAL_BYTES) * 100) : 0;
        const headline = top2Pct >= 40
          ? "Two tools account for " + top2Pct + "% of all data returned to your models."
          : TOOLS.length > 0
            ? fmtInt(TOOLS.length) + " tools executed across " + fmtInt(SUMMARY.tracesClosed || 0) + " sessions."
            : "No tool calls were recorded in these sessions.";

        const topClip = clippedTools.slice().sort((a, b) => (b.truncatedCalls || 0) - (a.truncatedCalls || 0))[0];

        let rows = TOOLS.slice();
        if (state.toolFilter === "truncated") rows = rows.filter((t) => (t.truncatedCalls || 0) > 0);
        else if (state.toolFilter === "errors") rows = rows.filter((t) => (t.errorCount || 0) > 0);
        else if (state.toolFilter === "unverified") rows = rows.filter((t) => !(t.policy && t.policy.verified));

        if (state.toolSearch.trim()) {
          const q = state.toolSearch.trim().toLowerCase();
          rows = rows.filter((t) => t.canonicalToolKey.toLowerCase().includes(q) || shortTool(t.canonicalToolKey).toLowerCase().includes(q));
        }

        rows.sort((a, b) => {
          if (state.toolSort === "calls") return b.callCount - a.callCount;
          if (state.toolSort === "errors") {
            const ra = a.callCount ? a.errorCount / a.callCount : 0;
            const rb = b.callCount ? b.errorCount / b.callCount : 0;
            return rb - ra || b.errorCount - a.errorCount;
          }
          if (state.toolSort === "latency") return (b.p95Ms || 0) - (a.p95Ms || 0);
          return b.totalBytes - a.totalBytes;
        });

        const maxBytes = Math.max(1, ...TOOLS.map((t) => t.totalBytes || 0));
        const locPref = locatePrefix();
        const unpriced = (SUMMARY.cost && SUMMARY.cost.unpricedModels) || [];

        const el = document.getElementById("view-tools");
        el.innerHTML =
          '<header class="masthead">' +
            '<div>' +
              '<div class="eyebrow">TOOL OUTPUT AND ERRORS  ·  ' + fmtInt(TOOLS.length) + " TOOLS OBSERVED  ·  " + esc(fmtBytes(TOTAL_BYTES)) + " TOTAL PAYLOAD</div>" +
              "<h1>" + esc(headline) + "</h1>" +
              '<p class="masthead-sub">Click a tool row to inspect clipping, copy a drilldown command, or review a policy snippet. Restore private origin restrictions before verifying a snippet.</p>' +
            "</div>" +
          "</header>" +
          '<section class="kpi-strip cols-3">' +
            '<div class="kpi-cell"><div class="kpi-k">TOTAL PAYLOAD</div><div class="kpi-v">' + esc(fmtBytes(TOTAL_BYTES)) + '</div><div class="kpi-sub">~' + esc(fmtCompact(TOTAL_BYTES / 4)) + " tok across " + fmtInt(TOTAL_CALLS) + " executions</div></div>" +
            '<div class="kpi-cell"><div class="kpi-k">TRUNCATED OUTPUTS</div><div class="kpi-v ' + (TRUNC_COUNT > 0 ? "warn" : "ok") + '">' + fmtInt(TRUNC_COUNT) + ' calls</div><div class="kpi-sub">' + (topClip ? "Most truncated outputs: " + esc(shortTool(topClip.canonicalToolKey)) + " (" + fmtInt(topClip.truncatedCalls) + " clipped)" : "0 outputs cut off at size limits") + "</div></div>" +
            '<div class="kpi-cell"><div class="kpi-k">TOOL ERRORS</div><div class="kpi-v ' + (ERROR_PCT >= 10 ? "danger" : TOTAL_ERRORS > 0 ? "warn" : "ok") + '">' + fmtInt(TOTAL_ERRORS) + ' failures</div><div class="kpi-sub">' + ERROR_PCT.toFixed(1) + "% error rate · " + fmtInt(errorTools.length) + " tools affected</div></div>" +
          "</section>" +
          '<div class="sheet">' +
            '<div class="sheet-head"><h2 class="sheet-title">Tool Performance &amp; Policy Ledger</h2><span class="sheet-meta">Showing ' + rows.length + " of " + TOOLS.length + "</span></div>" +
            '<div class="toolbar">' +
              '<div class="seg-group" role="group" aria-label="Filter tools by status">' +
                '<button class="seg-btn' + (state.toolFilter === "all" ? " active" : "") + '" type="button" aria-pressed="' + (state.toolFilter === "all" ? "true" : "false") + '" data-tfilter="all">All ' + TOOLS.length + "</button>" +
                '<button class="seg-btn' + (state.toolFilter === "truncated" ? " active" : "") + '" type="button" aria-pressed="' + (state.toolFilter === "truncated" ? "true" : "false") + '" data-tfilter="truncated">Clipped ' + clippedTools.length + "</button>" +
                '<button class="seg-btn' + (state.toolFilter === "errors" ? " active" : "") + '" type="button" aria-pressed="' + (state.toolFilter === "errors" ? "true" : "false") + '" data-tfilter="errors">Errors ' + errorTools.length + "</button>" +
                '<button class="seg-btn' + (state.toolFilter === "unverified" ? " active" : "") + '" type="button" aria-pressed="' + (state.toolFilter === "unverified" ? "true" : "false") + '" data-tfilter="unverified">Unverified ' + unverifiedTools.length + "</button>" +
              "</div>" +
              '<div class="toolbar-right">' +
                '<input class="input" id="toolSearchInput" type="search" aria-label="Filter tools" placeholder="Filter tools..." value="' + esc(state.toolSearch) + '"/>' +
                '<select class="select" id="toolSortSelect" aria-label="Sort tools">' +
                  '<option value="bytes"' + (state.toolSort === "bytes" ? " selected" : "") + ">Sort: Payload Bytes</option>" +
                  '<option value="calls"' + (state.toolSort === "calls" ? " selected" : "") + ">Sort: Call Count</option>" +
                  '<option value="errors"' + (state.toolSort === "errors" ? " selected" : "") + ">Sort: Error Rate</option>" +
                  '<option value="latency"' + (state.toolSort === "latency" ? " selected" : "") + ">Sort: p95 Latency</option>" +
                "</select>" +
              "</div>" +
            "</div>" +
            (rows.length === 0
              ? '<div class="empty-state"><h3>No tools match this filter</h3><p>Try switching back to All tools or clearing the search query.</p></div>'
              : '<div class="table-wrap"><table class="ledger"><thead><tr>' +
                  '<th>Tool Name</th><th class="r">Calls</th><th>Payload Share</th><th class="r">Latency (p50 / p95)</th><th>Errors</th><th>Policy</th>' +
                "</tr></thead><tbody>" +
                  rows.map((t, idx) => {
                    const expanded = state.expandedTool === t.canonicalToolKey;
                    const errRate = t.callCount > 0 ? (t.errorCount / t.callCount) * 100 : 0;
                    const barW = Math.max(2, Math.round(((t.totalBytes || 0) / maxBytes) * 100));
                    const barOp = BLOAT_OPACITIES[idx] || 0.36;
                    const topErr = t.errorBreakdown ? Object.entries(t.errorBreakdown).sort((a, b) => b[1] - a[1])[0] : null;
                    const polVerified = t.policy && t.policy.verified;
                    const polLabel = polVerified ? (t.policy.sideEffect === "read_only" ? "Read-only" : t.policy.sideEffect) : "Unverified";
                    const locateCmd = locPref
                      ? locPref + (t.truncatedCalls > 0 ? " --truncated" : t.errorCount > 0 ? " --error any" : "") + " --tool " + t.canonicalToolKey
                      : null;
                    const diag =
                      (t.truncatedCalls > 0
                        ? fmtInt(t.truncatedCalls) + " of " + fmtInt(t.callCount) + " outputs were truncated (p95 " + fmtBytes(t.p95Bytes) + "). "
                        : "p50 payload " + fmtBytes(t.p50Bytes) + ", p95 " + fmtBytes(t.p95Bytes) + ". ") +
                      (t.errorCount > 0 ? fmtInt(t.errorCount) + " calls failed (" + errRate.toFixed(1) + "%). " : "0 errors recorded. ") +
                      (!polVerified ? "Default-closed policy until classified in habaki.config.json." : "Policy verified as " + polLabel + ".");

                    return (
                      '<tr class="expandable' + (expanded ? " expanded" : "") + '" data-expand-tool="' + esc(t.canonicalToolKey) + '">' +
                        '<td><button class="row-toggle" type="button" aria-expanded="' + (expanded ? "true" : "false") + '" data-expand-tool-btn="' + esc(t.canonicalToolKey) + '"><span class="mono" aria-hidden="true" style="color:var(--ink-3)">' + (expanded ? "▾" : "▸") + '</span><span class="mono" style="font-weight:500">' + esc(shortTool(t.canonicalToolKey)) + "</span></button></td>" +
                        '<td class="r num">' + fmtInt(t.callCount) + "</td>" +
                        '<td><div style="display:flex;align-items:center;gap:10px;min-width:170px"><div class="inline-track" style="width:66px"><div class="bar-fill" style="width:' + barW + '%;opacity:' + barOp + '"></div></div><span class="num" style="min-width:58px">' + esc(fmtBytes(t.totalBytes)) + "</span>" +
                          (t.truncatedCalls > 0 ? '<span class="tag warn">' + fmtInt(t.truncatedCalls) + " clipped</span>" : "") +
                        "</div></td>" +
                        '<td class="r num" style="color:var(--ink-2)">' + esc(fmtMs(t.p50Ms)) + " / " + esc(fmtMs(t.p95Ms)) + "</td>" +
                        '<td>' + (t.errorCount > 0 ? '<span class="num" style="color:var(--danger);font-weight:600;margin-right:6px">' + errRate.toFixed(1) + "%</span>" + (topErr ? '<span class="tag danger">' + esc(ERROR_TITLES[topErr[0]] || topErr[0]) + " " + fmtInt(topErr[1]) + "</span>" : "") : '<span class="num" style="color:var(--ink-3)">0.0%</span>') + "</td>" +
                        '<td><span class="tag ' + (polVerified ? "accent" : "") + '">' + esc(polLabel) + "</span></td>" +
                      "</tr>" +
                      (expanded
                        ? '<tr><td colspan="6" class="row-detail-cell"><div class="row-detail">' +
                            '<div><div class="detail-box-label">DIAGNOSIS</div><p class="detail-text">' + esc(diag) + "</p>" + (locateCmd ? cmdChipHtml(locateCmd, { wrap: true }) : "") + "</div>" +
                            '<div><div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px"><span class="detail-box-label" style="margin:0">HABAKI.CONFIG.JSON</span><button class="btn-ghost" type="button" data-copy="' + esc(buildToolPolicySnippet(t)) + '">Copy snippet</button></div><pre class="snippet-box" style="margin:0">' + esc(buildToolPolicySnippet(t)) + "</pre></div>" +
                          "</div></td></tr>"
                        : "")
                    );
                  }).join("") +
                "</tbody></table></div>") +
          "</div>" +
          (unpriced.length
            ? '<div class="callout-strip">' +
                '<div style="font-size:13px"><strong>Unpriced models detected:</strong> <span class="mono" style="color:var(--ink-2)">' + esc(unpriced.join(", ")) + "</span></div>" +
                '<button class="btn-ghost" type="button" data-copy-pricing="1">Copy pricing config snippet</button>' +
              "</div>"
            : "");
      }

      /* ── VIEW 3: SECURITY ───────────────────────────────────────────── */
      function findingDisplayTitle(f) {
        const meta = f.metadata || {};
        if (f.kind === "private_ip_or_special_url") {
          if (meta.class === "disallowed_scheme_file") return "Local file:// URI access";
          if (meta.class === "embedded_url_userinfo") return "Credentials embedded directly in URL";
          if (meta.class === "localhost" || meta.class === "loopback_127" || meta.class === "unspecified_0") {
            return "Localhost / loopback network target";
          }
          if (meta.class === "cloud_metadata_169_254") return "Cloud instance metadata endpoint access";
        }
        if (f.kind === "secret_or_pii_flow" && meta.detectorKind) {
          return "Cross-tool " + String(meta.detectorKind).replace(/_/g, " ") + " transfer";
        }
        return RULE_TITLES[f.kind] || f.kind;
      }

      function findingDetailText(f) {
        const base = RULE_DESCRIPTIONS[f.kind] || "A tool call triggered a security rule.";
        const meta = f.metadata || {};
        if (f.kind === "secret_or_pii_flow" && meta.producerTool && meta.consumerTool) {
          return "Observed a " + String(meta.detectorKind || "sensitive data").replace(/_/g, " ") + " pattern returned by " + shortTool(meta.producerTool) + " flowing into " + shortTool(meta.consumerTool) + ".";
        }
        if (f.kind === "observed_multi_origin_url" && meta.distinctOrigins) {
          return "Tool fetched content across " + meta.distinctOrigins + " distinct external domains, widening indirect prompt-injection surface.";
        }
        if (f.kind === "private_ip_or_special_url" && meta.class === "embedded_url_userinfo") {
          return "Detected credentials or API tokens embedded directly inside a URL (user:pass@host).";
        }
        if (f.kind === "private_ip_or_special_url" && meta.class === "disallowed_scheme_file") {
          return "Tool passed a local file:// URI instead of a scoped workspace file path or HTTPS endpoint.";
        }
        return base;
      }

      function renderSecurity() {
        const baseList = state.secScope === "actionable" && ROUTINE_FINDINGS.length > 0 ? ACTIONABLE_FINDINGS : FINDINGS;
        const highN = baseList.filter((f) => f.severity === "high").length;
        const medN = baseList.filter((f) => f.severity === "medium").length;
        const shown = state.secSev === "all" ? baseList : baseList.filter((f) => f.severity === state.secSev);
        const routineEvents = ROUTINE_FINDINGS.reduce((a, f) => a + (f.count || 0), 0);
        const locPref = locatePrefix();

        const actionableCount = ROUTINE_FINDINGS.length > 0 ? ACTIONABLE_FINDINGS.length : FINDINGS.length;
        const headline = actionableCount > 0
          ? fmtInt(actionableCount) + " actionable security signal" + (actionableCount === 1 ? "" : "s") + " to review before automating."
          : ROUTINE_FINDINGS.length > 0
            ? "No high-risk security issues found (only routine local coding activity)."
            : "No security findings detected.";

        const el = document.getElementById("view-security");
        el.innerHTML =
          '<header class="masthead">' +
            '<div>' +
              '<div class="eyebrow">SECURITY &amp; GOVERNANCE  ·  EMPIRICAL TRACE AUDIT  ·  RAW VALUES STRIPPED</div>' +
              "<h1>" + esc(headline) + "</h1>" +
              '<p class="masthead-sub">All raw secrets, emails, URLs, and file paths were stripped in RAM. Routine local shell activity is separated below so real risks stand out.</p>' +
            "</div>" +
            '<span class="status-pill ok"><i></i>Safe to share</span>' +
          "</header>" +
          '<div class="sec-bar">' +
            (ROUTINE_FINDINGS.length > 0
              ? '<div class="seg-group" role="group" aria-label="Security signal scope">' +
                  '<button class="seg-btn' + (state.secScope === "actionable" ? " active" : "") + '" type="button" aria-pressed="' + (state.secScope === "actionable" ? "true" : "false") + '" data-sscope="actionable">Actionable Risks (' + ACTIONABLE_FINDINGS.length + ")</button>" +
                  '<button class="seg-btn' + (state.secScope === "all" ? " active" : "") + '" type="button" aria-pressed="' + (state.secScope === "all" ? "true" : "false") + '" data-sscope="all">All incl. Routine Local Dev (' + FINDINGS.length + ")</button>" +
                "</div>"
              : "") +
            '<div class="seg-group" role="group" aria-label="Filter by severity">' +
              '<button class="seg-btn' + (state.secSev === "all" ? " active" : "") + '" type="button" aria-pressed="' + (state.secSev === "all" ? "true" : "false") + '" data-ssev="all">All (' + baseList.length + ")</button>" +
              '<button class="seg-btn' + (state.secSev === "high" ? " active" : "") + '" type="button" aria-pressed="' + (state.secSev === "high" ? "true" : "false") + '" data-ssev="high">High (' + highN + ")</button>" +
              '<button class="seg-btn' + (state.secSev === "medium" ? " active" : "") + '" type="button" aria-pressed="' + (state.secSev === "medium" ? "true" : "false") + '" data-ssev="medium">Medium (' + medN + ")</button>" +
            "</div>" +
          "</div>" +
          (ROUTINE_FINDINGS.length > 0 && state.secScope === "actionable"
            ? '<div class="context-strip"><strong>' + fmtInt(highN) + " High + " + fmtInt(medN) + " Medium</strong> actionable rule groups shown (" + fmtInt(ACTIONABLE_FINDINGS.length) + " total). " + fmtInt(ROUTINE_FINDINGS.length) + " routine local dev rules (" + fmtInt(routineEvents) + " piped shell, localhost &amp; outside-workspace events) are hidden; switch to <strong>All incl. Routine Local Dev</strong> before running unattended in production.</div>"
            : "") +
          '<div class="sheet">' +
            (shown.length === 0
              ? '<div class="empty-state"><h3>Clean under this filter</h3><p>No findings match the selected scope and severity.</p></div>'
              : shown.map((f) => {
                  const meta = f.metadata || {};
                  const title = findingDisplayTitle(f);
                  const fix = (meta.class && RULE_FIXES[meta.class]) || RULE_FIXES[f.kind] || "Inspect the affected tool and tighten habaki.config.json.";
                  const sevTag = f.severity === "high" ? "danger" : f.severity === "medium" ? "warn" : "";
                  const toolTag = meta.producerTool && meta.consumerTool
                    ? shortTool(meta.producerTool) + " → " + shortTool(meta.consumerTool)
                    : shortTool(f.canonicalToolKey);
                  const locCmd = locPref ? locPref + " --finding " + (meta.class === "embedded_url_userinfo" ? "embedded_url_userinfo" : f.kind) : null;
                  return (
                    '<div class="finding-row sev-' + esc(f.severity) + '">' +
                      '<div class="finding-top">' +
                        '<div class="finding-title-group">' +
                          '<span class="tag ' + sevTag + '">' + esc(String(f.severity || "").toUpperCase()) + " · " + fmtInt(f.count) + "×</span>" +
                          '<span class="finding-title">' + esc(title) + "</span>" +
                          (isRoutineLocal(f) ? '<span class="tag">routine local</span>' : "") +
                        "</div>" +
                        '<span class="tag wrap">' + esc(f.kind) + " · " + esc(toolTag) + "</span>" +
                      "</div>" +
                      '<p class="finding-desc">' + esc(findingDetailText(f)) + "</p>" +
                      '<div class="finding-bottom">' +
                        '<div class="finding-fix"><b>Fix:</b> ' + esc(fix) + "</div>" +
                        (locCmd ? cmdChipHtml(locCmd, { inline: true, wrap: true }) : "") +
                      "</div>" +
                    "</div>"
                  );
                }).join("")) +
          "</div>" +
          '<div class="callout-strip">' +
            '<div style="max-width:520px;min-width:0">' +
              '<div class="sheet-eyebrow">COMPLIANCE READINESS</div>' +
              '<div style="font-size:14.5px;font-weight:600;margin-bottom:3px">SOC 2 / ISO 42001 Readiness Evidence</div>' +
              '<div style="font-size:12.5px;color:var(--ink-2)">Export these results as a Trust Services Criteria control matrix (CC6–CC8) and Vanta/Drata Custom Test JSON.</div>' +
            "</div>" +
            '<div class="callout-action">' +
              cmdChipHtml("habaki compliance --report report.json --out ./evidence", { inline: true, wrap: true }) +
              '<span style="font-family:var(--mono);font-size:10.5px;color:var(--ink-3)">Engineering evidence for review by an auditor</span>' +
            "</div>" +
          "</div>";
      }

      /* ── VIEW 4: AUTOMATION / WORKFLOWS ─────────────────────────────── */
      function renderClusterDetailHtml(c) {
        if (!c) return "";
        const isExp = c.clusterKind === "exploratory_session";
        const tier = TIER_META[c.enforcedTier] || { label: c.enforcedTier, tone: "warn" };
        const lat = c.latency || {};
        const cost = c.cost || {};
        const slots = c.slots || [];

        if (isExp) {
          const reason = EXPLORATORY_REASONS[c.clusterKindReason] || "Freeform exploratory session without deterministic input-to-output wiring.";
          return (
            '<div class="sheet">' +
              '<div class="sheet-head bordered">' +
                '<div><div class="sheet-eyebrow">DIAGNOSTIC PATTERN ONLY</div><h2 class="sheet-title mono">' + esc(c.clusterId) + "</h2></div>" +
                '<span class="tag">Exploratory Session</span>' +
              "</div>" +
              '<div class="sheet-body" style="padding-top:16px">' +
                '<p style="margin:0 0 14px;font-size:13.5px;color:var(--ink-2);line-height:1.55">' + esc(reason) + "</p>" +
                '<section class="kpi-strip cols-3" style="margin-bottom:16px">' +
                  '<div class="kpi-cell"><div class="kpi-k">SESSIONS</div><div class="kpi-v">' + fmtInt(c.nonQuarantinedCount) + '</div><div class="kpi-sub">Matched sessions</div></div>' +
                  '<div class="kpi-cell"><div class="kpi-k">MEDIAN RUNTIME</div><div class="kpi-v">' + esc(fmtMs(lat.medianTraceMs)) + '</div><div class="kpi-sub">Wall-clock median</div></div>' +
                  '<div class="kpi-cell"><div class="kpi-k">STEPS</div><div class="kpi-v">' + fmtInt(slots.length) + '</div><div class="kpi-sub">Observed tool sequence</div></div>' +
                "</section>" +
                '<div class="detail-box-label">OBSERVED SEQUENCE</div>' +
                '<div class="snippet-box" style="white-space:normal;word-break:break-word;margin-bottom:16px">' + esc((c.canonicalSkeleton || []).map(shortTool).join(" → ")) + "</div>" +
                '<div class="context-strip" style="margin:0">Interactive coding sessions rarely repeat identically enough to compile into static code. To find genuinely automatable routines, filter to a repeating slash command or workflow with <code class="mono">--match "/your-command"</code>.</div>' +
              "</div>" +
            "</div>"
          );
        }

        const savingsStr = cost.projectedSavingsPer1kRunsUsd != null && cost.projectedSavingsPer1kRunsUsd >= 1
          ? fmtUsd(cost.projectedSavingsPer1kRunsUsd) + " / 1k runs"
          : (lat.projectedLatencyDropPct != null ? "-" + lat.projectedLatencyDropPct + "% wait" : "Verify I/O");

        const unverifiedSlots = slots.filter((sl) => !(sl.policy && sl.policy.verified) || sl.policy.sideEffect === "mutating");
        const needsReviewBanner = c.enforcedTier !== "auto_compilable_read_only" && unverifiedSlots.length > 0;
        const flaggedNames = unverifiedSlots.slice(0, 3).map((sl) => shortTool(sl.canonicalToolKey)).join(", ") + (unverifiedSlots.length > 3 ? " (+" + (unverifiedSlots.length - 3) + " more)" : "");

        return (
          '<div class="sheet">' +
            '<div class="sheet-head bordered">' +
              '<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap"><h2 class="sheet-title mono">' + esc(c.clusterId) + '</h2><span class="tag ' + esc(tier.tone) + '">' + esc(tier.label) + "</span></div>" +
              '<span class="sheet-meta">' + fmtInt(c.nonQuarantinedCount) + " / " + fmtInt(c.traceCount) + " traces</span>" +
            "</div>" +
            '<div class="sheet-body" style="padding-top:16px">' +
              (needsReviewBanner
                ? '<div class="policy-banner">' +
                    '<svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M8 2.2 14.2 13H1.8L8 2.2Z"/><path d="M8 6.2v3.3"/><circle cx="8" cy="11.3" r=".6" fill="currentColor"/></svg>' +
                    '<div><strong>Policy Review Required:</strong> ' + fmtInt(unverifiedSlots.length) + " step" + (unverifiedSlots.length === 1 ? "" : "s") + ' (<code class="mono">' + esc(flaggedNames) + '</code>) ' + (unverifiedSlots.length === 1 ? "is" : "are") + ' unverified or mutating. Classify them in <code class="mono">habaki.config.json</code> before compiling.</div>' +
                  "</div>"
                : "") +
              '<section class="kpi-strip cols-3" style="margin-bottom:18px">' +
                '<div class="kpi-cell"><div class="kpi-k">LATENCY REDUCTION</div><div class="kpi-v" style="font-size:19px">' + esc(fmtMs(lat.medianTraceMs)) + " &rarr; " + esc(fmtMs(lat.projectedToolCriticalPathMs)) + '</div><div class="kpi-sub ok">' + (lat.projectedLatencyDropPct != null && Number.isFinite(Number(lat.projectedLatencyDropPct)) ? "-" + esc(String(Number(lat.projectedLatencyDropPct))) + "% LLM turn overhead" : "Tool critical path") + "</div></div>" +
                '<div class="kpi-cell"><div class="kpi-k">EST. SAVINGS</div><div class="kpi-v" style="font-size:19px">' + esc(savingsStr) + '</div><div class="kpi-sub">' + (cost.medianTraceUsd != null ? "Median " + esc(fmtUsd(cost.medianTraceUsd)) + "/run" : "Deterministic fast-path") + "</div></div>" +
                '<div class="kpi-cell"><div class="kpi-k">POLICY GATE</div><div class="kpi-v" style="font-size:19px">' + esc(fmtInt(slots.length)) + ' steps</div><div class="kpi-sub">' + esc((c.tierReasons || []).slice(0, 2).map((r) => String(r).replace(/_/g, " ").replace(/slot\\(s\\)/g, "steps")).join(" · ") || "Verified read-only") + "</div></div>" +
              "</section>" +
              '<div class="detail-box-label">DETERMINISTIC STEP PIPELINE</div>' +
              '<div class="pipeline-flow" tabindex="0" role="region" aria-label="Deterministic step pipeline">' +
                slots.map((sl, idx) => {
                  const pol = sl.policy && sl.policy.verified ? sl.policy.sideEffect : "unverified";
                  const binds = (sl.bindings || []).slice(0, 3);
                  return (
                    (idx > 0 ? '<div class="step-arrow" aria-hidden="true">&rarr;</div>' : "") +
                    '<div class="step-node' + (sl.isOptional ? " optional" : "") + '">' +
                      '<div class="step-eyebrow"><span>STEP ' + (idx + 1) + (sl.node && sl.node.kind === "Par" ? " · PARALLEL" : "") + '</span><span class="tag ' + (pol === "read_only" ? "ok" : "") + '">' + esc(pol) + "</span></div>" +
                      '<div class="step-tool">' + esc(shortTool(sl.canonicalToolKey)) + "</div>" +
                      '<div class="mono" style="font-size:11px;color:var(--ink-3)">p50 ' + esc(fmtMs(sl.p50Ms)) + " · " + esc(fmtBytes(sl.p95Bytes)) + "</div>" +
                      (binds.length
                        ? '<div class="step-bindings">' + binds.map((b) => {
                            const bl = BINDING_LABELS[b.kind] || { label: b.kind };
                            return '<div class="binding-pill" title="' + esc(bl.hint || b.kind) + '"><b>' + esc(b.argPath) + ":</b> " + esc(bl.label) + "</div>";
                          }).join("") + "</div>"
                        : "") +
                    "</div>"
                  );
                }).join("") +
              "</div>" +
              '<div style="margin-top:16px;padding-top:14px;border-top:1px solid var(--border)">' +
                '<div class="detail-box-label">PROTECT THIS WORKFLOW</div>' +
                '<p class="masthead-sub">Use known-good examples and a separate evaluation export to review an outcome rule. Replace the sample paths with your files.</p>' +
                cmdChipHtml("habaki protect --file train.json --holdout holdout.json --out ./review", { wrap: true }) +
              "</div>" +
              '<div style="margin-top:16px;padding-top:14px;border-top:1px solid var(--border)">' +
                '<div class="detail-box-label">COMPILE INTO TYPESCRIPT, PYTHON &amp; MCP TOOL</div>' +
                cmdChipHtml("habaki blueprint " + c.clusterId + " --report report.json --out ./workflows/" + c.clusterId, { wrap: true }) +
              "</div>" +
            "</div>" +
          "</div>"
        );
      }

      function renderWorkflows() {
        const headline = COMPILABLE.length > 0
          ? fmtInt(COMPILABLE.length) + " repeatable workflow" + (COMPILABLE.length === 1 ? "" : "s") + " can be compiled into deterministic code."
          : EXPLORATORY.length > 0
            ? "No repeatable workflows found (only freeform exploratory sessions)."
            : "No repeating multi-step workflows clustered in this window.";

        const selected = CLUSTERS.find((c) => c.clusterId === state.selectedClusterId) || COMPILABLE[0] || EXPLORATORY[0] || null;
        if (selected) state.selectedClusterId = selected.clusterId;

        const el = document.getElementById("view-workflows");
        el.innerHTML =
          '<header class="masthead">' +
            '<div>' +
              '<div class="eyebrow">AUTOMATION &amp; WORKFLOWS  ·  REPEATABLE DATAFLOW DISCOVERY</div>' +
              "<h1>" + esc(headline) + "</h1>" +
              '<p class="masthead-sub">When an agent repeats the same multi-step tool sequence with deterministic inputs, habaki compiles it into fast TypeScript, Python, or an MCP tool, skipping slow LLM turns.</p>' +
            "</div>" +
          "</header>" +
          (CLUSTERS.length === 0
            ? '<div class="sheet"><div class="empty-state"><h3>No repeating workflows discovered yet</h3><p>Ad-hoc coding chats are unique each session. Try scanning a longer window (<code class="mono">--since 30d</code>), filtering to a recurring slash command (<code class="mono">--match "/triage"</code>), or running <code class="mono">habaki demo --open</code> to see compiled workflows in action.</p></div></div>'
            : '<div class="auto-split">' +
                '<div>' +
                  (COMPILABLE.length > 0
                    ? '<div class="cluster-group-title">REPEATABLE WORKFLOWS (' + COMPILABLE.length + ")</div>" +
                      COMPILABLE.map((c) => {
                        const t = TIER_META[c.enforcedTier] || { label: c.enforcedTier };
                        const lat = c.latency || {};
                        const speed = lat.medianTraceMs != null && lat.projectedToolCriticalPathMs != null
                          ? fmtMs(lat.medianTraceMs) + " → " + fmtMs(lat.projectedToolCriticalPathMs) + (lat.projectedLatencyDropPct != null ? " (-" + lat.projectedLatencyDropPct + "%)" : "")
                          : "";
                        return (
                          '<button class="cluster-card' + (selected && selected.clusterId === c.clusterId ? " active" : "") + '" type="button" aria-pressed="' + (selected && selected.clusterId === c.clusterId ? "true" : "false") + '" data-select-cluster="' + esc(c.clusterId) + '">' +
                            '<div class="cluster-card-id">' + esc(c.clusterId) + ' <span style="font-weight:400;color:var(--ink-3)">· ' + esc(t.label) + "</span></div>" +
                            '<div class="cluster-card-meta">' + fmtInt(c.nonQuarantinedCount) + " sessions" + (speed ? " · " + esc(speed) : "") + "</div>" +
                            '<div class="cluster-card-skel">' + esc((c.canonicalSkeleton || []).map(shortTool).join(" → ")) + "</div>" +
                          "</button>"
                        );
                      }).join("")
                    : "") +
                  (EXPLORATORY.length > 0
                    ? '<div class="cluster-group-title" style="margin-top:' + (COMPILABLE.length > 0 ? "18px" : "0") + '">EXPLORATORY PATTERNS (' + EXPLORATORY.length + ")</div>" +
                      '<div style="font-size:12px;color:var(--ink-3);margin:-2px 0 8px">Freeform coding loops (diagnostic only):</div>' +
                      '<div class="exp-list">' +
                        EXPLORATORY.map((c) => {
                          const skel = (c.canonicalSkeleton || []).slice(0, 3).map(shortTool).join(" → ");
                          return (
                            '<button class="exp-row' + (selected && selected.clusterId === c.clusterId ? " active" : "") + '" type="button" aria-pressed="' + (selected && selected.clusterId === c.clusterId ? "true" : "false") + '" data-select-cluster="' + esc(c.clusterId) + '">' +
                              '<span class="exp-row-label">' + esc(c.clusterId) + ' <span style="color:var(--ink-3);font-weight:400">· ' + esc(skel) + "</span></span>" +
                              '<span class="exp-row-meta">' + fmtInt(c.nonQuarantinedCount) + " sess</span>" +
                            "</button>"
                          );
                        }).join("") +
                      "</div>"
                    : "") +
                "</div>" +
                renderClusterDetailHtml(selected) +
              "</div>");
      }

      /* ── GUIDE DRAWER ───────────────────────────────────────────────── */
      function renderGuide() {
        const unpriced = (SUMMARY.cost && SUMMARY.cost.unpricedModels) || [];
        const isLocalSource = LOCAL_SOURCES.has(REPORT.source);
        document.getElementById("guideBody").innerHTML =
          '<div class="guide-block"><h3>What habaki Just Did</h3><div class="guide-list">' +
            '<div class="guide-item"><strong>100% local &amp; read-only:</strong> ' +
              (isLocalSource
                ? "habaki read your agent session logs strictly in RAM and stripped every raw prompt, file path, secret, email, and URL before rendering this page."
                : "habaki read this trace export strictly in RAM and stripped every raw prompt, file path, secret, email, and URL before rendering this page.") +
            "</div>" +
            '<div class="guide-item"><strong>Safe to share:</strong> You can send this single HTML file or its JSON export to a teammate, CTO, or security reviewer with zero data leakage.</div>' +
          "</div></div>" +
          '<div class="guide-block"><h3>Key Terms in Plain English</h3><div class="guide-list">' +
            '<div class="guide-item"><strong>Output Clipping (Truncated):</strong> Tool responses grew so large they hit an output size limit and got cut off mid-stream, forcing the model to re-run commands and burn extra turns.</div>' +
            '<div class="guide-item"><strong>Cache Hit Rate:</strong> Share of input tokens served from prompt cache (much cheaper &amp; faster than uncached prefill).</div>' +
            '<div class="guide-item"><strong>Routine Local vs. Actionable Risks:</strong> Chained shell commands (<code class="mono">&&</code>, pipes) and <code class="mono">localhost</code> hits are normal when coding locally; habaki separates them from higher-signal risks like PII transfers, unverified retries, or <code class="mono">jq</code> env reads.</div>' +
            '<div class="guide-item"><strong>Unverified Policy:</strong> habaki defaults closed. Until a tool is classified as <code class="mono">read_only</code> or <code class="mono">mutating</code> in <code class="mono">habaki.config.json</code>, retries and automation stay flagged.</div>' +
          "</div></div>" +
          '<div class="guide-block"><h3>4 Commands to Try Next</h3><div class="guide-list">' +
            (isLocalSource
              ? '<div class="guide-item"><strong>Jump straight to a local session:</strong><div style="margin-top:6px">' + cmdChipHtml("habaki locate --truncated", { wrap: true }) + "</div></div>"
              : '<div class="guide-item"><strong>Review an offline workflow export for CI:</strong><div style="margin-top:6px">' + cmdChipHtml("habaki protect --file train.json --holdout holdout.json --out ./review", { wrap: true }) + "</div></div>") +
            '<div class="guide-item"><strong>Check MCP schema size and safety annotations (A–F):</strong><div style="margin-top:6px">' + cmdChipHtml('habaki schema-audit --mcp-cmd "<server-cmd>"', { wrap: true }) + "</div></div>" +
            '<div class="guide-item"><strong>Export JSON as report.json, then generate a starter policy:</strong><div style="margin-top:6px">' + cmdChipHtml("habaki init --preset auto --from-report report.json --out habaki.config.json", { wrap: true }) + "</div></div>" +
            '<div class="guide-item"><strong>Export SOC 2 / Vanta readiness evidence:</strong><div style="margin-top:6px">' + cmdChipHtml("habaki compliance --report report.json --out ./evidence", { wrap: true }) + "</div></div>" +
          "</div></div>" +
          (unpriced.length
            ? '<div class="guide-block"><h3>Why Some Models Say Unpriced</h3><div class="guide-list"><div class="guide-item">Custom or brand-new model IDs (<code class="mono">' + esc(unpriced.join(", ")) + "</code>) don't have a built-in API list price yet. Add custom rates under <code class='mono'>pricing</code> in <code class='mono'>habaki.config.json</code>.</div></div></div>"
            : "");
      }

      /* ── NAVIGATION & INTERACTION WIRING ────────────────────────────── */
      function setTab(tab, opts) {
        state.tab = tab;
        document.querySelectorAll("#navTabs .nav-item").forEach((b) => {
          const on = b.getAttribute("data-tab") === tab;
          b.classList.toggle("active", on);
          b.setAttribute("aria-selected", on ? "true" : "false");
        });
        document.querySelectorAll(".view").forEach((v) => {
          v.classList.toggle("active", v.id === "view-" + tab);
        });
        if (tab === "overview") renderOverview();
        else if (tab === "tools") renderTools();
        else if (tab === "security") renderSecurity();
        else if (tab === "workflows") renderWorkflows();
        if (opts && opts.focusTab) {
          const btn = document.getElementById("tab-" + tab);
          if (btn) btn.focus();
        }
        if (opts && opts.scrollTop) {
          window.scrollTo({ top: 0 });
        }
      }

      let lastGuideTrigger = null;
      function toggleGuide(open, opts) {
        const d = document.getElementById("guideDrawer");
        const b = document.getElementById("guideBackdrop");
        const trigger = document.getElementById("guideBtn");
        if (!d || !b) return;
        const wasOpen = d.classList.contains("open");
        const next = open == null ? !wasOpen : open;
        if (next && !wasOpen) {
          lastGuideTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : trigger;
        }
        d.classList.toggle("open", next);
        b.classList.toggle("open", next);
        document.body.classList.toggle("drawer-open", next);
        d.inert = !next;
        if (next) d.removeAttribute("inert");
        else d.setAttribute("inert", "");
        d.setAttribute("aria-hidden", next ? "false" : "true");
        document.querySelectorAll(".shell, .skip-link").forEach((bg) => {
          bg.inert = next;
          if (next) {
            bg.setAttribute("inert", "");
            bg.setAttribute("aria-hidden", "true");
          } else {
            bg.removeAttribute("inert");
            bg.removeAttribute("aria-hidden");
          }
        });
        if (trigger) trigger.setAttribute("aria-expanded", next ? "true" : "false");
        if (next && !(opts && opts.skipFocus)) {
          const closeBtn = document.getElementById("guideCloseBtn");
          if (closeBtn) closeBtn.focus();
        } else if (!next && wasOpen && !(opts && opts.skipFocus)) {
          const restore = lastGuideTrigger && document.contains(lastGuideTrigger) ? lastGuideTrigger : trigger;
          if (restore) restore.focus();
          lastGuideTrigger = null;
        }
      }

      function syncThemeUi() {
        const isDark = document.documentElement.getAttribute("data-theme") === "dark";
        const btn = document.getElementById("themeBtn");
        const icon = document.getElementById("themeIcon");
        const label = isDark ? "Switch to light theme" : "Switch to dark theme";
        if (btn) {
          btn.setAttribute("aria-label", label);
          btn.setAttribute("aria-pressed", isDark ? "true" : "false");
          btn.setAttribute("title", label + " (T)");
        }
        if (icon) {
          icon.innerHTML = isDark
            ? '<circle cx="8" cy="8" r="3"/><path d="M8 1.5v1.8M8 12.7v1.8M1.5 8h1.8M12.7 8h1.8M3.4 3.4l1.3 1.3M11.3 11.3l1.3 1.3M12.6 3.4l-1.3 1.3M4.7 11.3l-1.3 1.3"/>'
            : '<path d="M12.5 9.8A5.2 5.2 0 1 1 6.2 3.5a4.2 4.2 0 0 0 6.3 6.3Z"/>';
        }
      }

      function toggleTheme() {
        const root = document.documentElement;
        const next = root.getAttribute("data-theme") === "dark" ? "light" : "dark";
        root.setAttribute("data-theme", next);
        syncThemeUi();
        try { localStorage.setItem("habaki-theme", next); } catch {}
      }

      function showChartTip(bar) {
        const tip = document.getElementById("chartTooltip");
        const out = document.getElementById("chartReadout");
        if (out) out.textContent = bar.getAttribute("data-tip") || "";
        if (tip) {
          const sheet = document.getElementById("dailyChartSheet");
          const head = bar.getAttribute("data-t-head") || "";
          const sub = bar.getAttribute("data-t-sub") || "";
          tip.innerHTML = '<div><strong>' + esc(head) + '</strong></div><div class="chart-tooltip-sub">' + esc(sub) + "</div>";
          if (sheet) {
            const br = bar.getBoundingClientRect();
            const sr = sheet.getBoundingClientRect();
            const tipW = Math.min(tip.offsetWidth || 180, Math.max(120, sr.width - 24));
            const rawLeft = br.left - sr.left + br.width / 2 - tipW / 2;
            const left = Math.max(12, Math.min(sr.width - tipW - 12, rawLeft));
            const top = Math.max(10, br.top - sr.top - (tip.offsetHeight || 44) - 8);
            tip.style.left = left + "px";
            tip.style.top = top + "px";
          }
          tip.classList.add("show");
        }
      }

      function hideChartTip() {
        const tip = document.getElementById("chartTooltip");
        if (tip) tip.classList.remove("show");
      }

      function buildPricingSnippet() {
        const models = (SUMMARY.cost && SUMMARY.cost.unpricedModels) || [];
        const pricing = {};
        models.forEach((m) => {
          pricing[m] = { inputPer1M: 3.0, outputPer1M: 15.0, cachedInputPer1M: 0.3 };
        });
        return JSON.stringify({ pricing }, null, 2);
      }

      const navTabsEl = document.getElementById("navTabs");
      navTabsEl.addEventListener("click", (e) => {
        const btn = e.target.closest("[data-tab]");
        if (btn) setTab(btn.getAttribute("data-tab"));
      });
      navTabsEl.addEventListener("keydown", (e) => {
        const tabs = Array.from(navTabsEl.querySelectorAll('[role="tab"]'));
        const idx = tabs.indexOf(document.activeElement);
        if (idx === -1) return;
        let nextIdx = -1;
        if (e.key === "ArrowRight" || e.key === "ArrowDown") nextIdx = (idx + 1) % tabs.length;
        else if (e.key === "ArrowLeft" || e.key === "ArrowUp") nextIdx = (idx - 1 + tabs.length) % tabs.length;
        else if (e.key === "Home") nextIdx = 0;
        else if (e.key === "End") nextIdx = tabs.length - 1;
        if (nextIdx !== -1) {
          e.preventDefault();
          const targetTab = tabs[nextIdx].getAttribute("data-tab");
          setTab(targetTab, { focusTab: true });
        }
      });

      document.getElementById("guideBtn").addEventListener("click", () => toggleGuide(true));
      document.getElementById("guideCloseBtn").addEventListener("click", () => toggleGuide(false));
      document.getElementById("guideBackdrop").addEventListener("click", () => toggleGuide(false));
      document.getElementById("themeBtn").addEventListener("click", toggleTheme);

      document.getElementById("exportJsonBtn").addEventListener("click", () => {
        const blob = new Blob([JSON.stringify(REPORT, null, 2) + "\\n"], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = "report.json";
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      });

      function focusAfterRender(selector, attr, val) {
        let el = null;
        if (attr) {
          el = Array.from(document.querySelectorAll("[" + attr + "]")).find((node) => node.getAttribute(attr) === val) || null;
        } else if (selector) {
          el = document.querySelector(selector);
        }
        if (el && el.focus) el.focus();
      }

      document.addEventListener("click", (e) => {
        const copyBtn = e.target.closest("[data-copy]");
        if (copyBtn) {
          e.stopPropagation();
          copyText(copyBtn.getAttribute("data-copy") || "", copyBtn);
          return;
        }
        const priceBtn = e.target.closest("[data-copy-pricing]");
        if (priceBtn) {
          e.stopPropagation();
          copyText(buildPricingSnippet(), priceBtn);
          return;
        }
        const tFilter = e.target.closest("[data-tfilter]");
        if (tFilter) {
          const val = tFilter.getAttribute("data-tfilter");
          state.toolFilter = val;
          renderTools();
          focusAfterRender(null, "data-tfilter", val);
          return;
        }
        const expandRow = e.target.closest("[data-expand-tool]");
        if (expandRow) {
          const k = expandRow.getAttribute("data-expand-tool");
          state.expandedTool = state.expandedTool === k ? null : k;
          renderTools();
          focusAfterRender(null, "data-expand-tool-btn", k);
          return;
        }
        const sScope = e.target.closest("[data-sscope]");
        if (sScope) {
          const val = sScope.getAttribute("data-sscope");
          state.secScope = val;
          renderSecurity();
          focusAfterRender(null, "data-sscope", val);
          return;
        }
        const sSev = e.target.closest("[data-ssev]");
        if (sSev) {
          const val = sSev.getAttribute("data-ssev");
          state.secSev = val;
          renderSecurity();
          focusAfterRender(null, "data-ssev", val);
          return;
        }
        const cCard = e.target.closest("[data-select-cluster]");
        if (cCard) {
          const cid = cCard.getAttribute("data-select-cluster");
          state.selectedClusterId = cid;
          renderWorkflows();
          focusAfterRender(null, "data-select-cluster", cid);
          return;
        }
        const jumpId = e.target.closest("[data-jump-id]");
        if (jumpId) {
          const target = document.getElementById(jumpId.getAttribute("data-jump-id") || "");
          if (target) {
            target.scrollIntoView({ behavior: "smooth", block: "start" });
          }
          return;
        }
        const jump = e.target.closest("[data-jump-tab]");
        if (jump) {
          const tab = jump.getAttribute("data-jump-tab");
          const tf = jump.getAttribute("data-jump-tfilter");
          const sf = jump.getAttribute("data-jump-sfilter");
          const cid = jump.getAttribute("data-jump-cluster");
          if (tf) state.toolFilter = tf;
          if (sf) {
            if (sf === "actionable") { state.secScope = "actionable"; state.secSev = "all"; }
            else if (sf === "all") { state.secScope = "all"; state.secSev = "all"; }
            else { state.secSev = sf; }
          }
          if (cid) state.selectedClusterId = cid;
          setTab(tab, { focusTab: true, scrollTop: true });
        }
      });

      document.addEventListener("input", (e) => {
        if (e.target && e.target.id === "toolSearchInput") {
          state.toolSearch = e.target.value || "";
          renderTools();
          const el = document.getElementById("toolSearchInput");
          if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
        }
      });

      document.addEventListener("change", (e) => {
        if (e.target && e.target.id === "toolSortSelect") {
          state.toolSort = e.target.value;
          renderTools();
          focusAfterRender("#toolSortSelect");
        }
      });

      document.addEventListener("mouseover", (e) => {
        const bar = e.target && e.target.closest && e.target.closest(".spark-bar");
        if (bar) showChartTip(bar);
      });

      document.addEventListener("mouseout", (e) => {
        if (e.target && e.target.closest && e.target.closest(".spark-bar")) hideChartTip();
      });

      document.addEventListener("focusin", (e) => {
        const bar = e.target && e.target.closest && e.target.closest(".spark-bar");
        if (bar) showChartTip(bar);
      });

      document.addEventListener("focusout", (e) => {
        if (e.target && e.target.closest && e.target.closest(".spark-bar")) hideChartTip();
      });

      document.addEventListener("keydown", (e) => {
        const drawer = document.getElementById("guideDrawer");
        const guideOpen = !!(drawer && drawer.classList.contains("open"));
        if (guideOpen && e.key === "Tab") {
          const focusables = Array.from(drawer.querySelectorAll('a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])'));
          if (focusables.length > 0) {
            const first = focusables[0];
            const last = focusables[focusables.length - 1];
            if (!drawer.contains(document.activeElement)) { e.preventDefault(); (e.shiftKey ? last : first).focus(); return; }
            if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); return; }
            if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); return; }
          }
        }
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        if (e.key === "Escape" && guideOpen) {
          e.preventDefault();
          toggleGuide(false);
          return;
        }
        if (e.target && (e.target.tagName === "INPUT" || e.target.tagName === "SELECT" || e.target.tagName === "TEXTAREA" || e.target.isContentEditable)) return;
        if (e.key === "?") { e.preventDefault(); toggleGuide(); }
        else if (e.key === "t" || e.key === "T") toggleTheme();
        else if (!guideOpen && e.key === "1") setTab("overview", { focusTab: true });
        else if (!guideOpen && e.key === "2") setTab("tools", { focusTab: true });
        else if (!guideOpen && e.key === "3") setTab("security", { focusTab: true });
        else if (!guideOpen && e.key === "4") setTab("workflows", { focusTab: true });
        else if (!guideOpen && e.key === "5" && document.getElementById("view-history")) setTab("history", { focusTab: true });
      });

      // URL param support (?tab=tools|security|workflows, ?theme=dark, ?guide=1) for deep-linking & screenshot verification
      try {
        const savedTheme = localStorage.getItem("habaki-theme");
        if (savedTheme === "dark" || savedTheme === "light") {
          document.documentElement.setAttribute("data-theme", savedTheme);
        }
      } catch {}
      try {
        const params = new URLSearchParams(window.location.search);
        const t = params.get("theme");
        if (t === "dark" || t === "light") document.documentElement.setAttribute("data-theme", t);
        const tab = params.get("tab");
        if (tab && ["overview", "tools", "security", "workflows", "history"].includes(tab) && document.getElementById("view-" + tab)) state.tab = tab;
      } catch {}

      syncThemeUi();
      updateRailMeta();
      renderGuide();
      setTab(state.tab);
      try {
        const params = new URLSearchParams(window.location.search);
        if (params.get("guide") === "1") {
          const d = document.getElementById("guideDrawer");
          if (d) { d.style.transition = "none"; toggleGuide(true, { skipFocus: true }); void d.offsetWidth; d.style.transition = ""; }
        }
      } catch {}
    })();
  </script>
</body>
</html>
`;
}

/** Reports can name tools, models and spend. Keep them readable by the current user only. */
export async function writeHtmlReport(report: ScanReport, outPath: string, history?: HistoryReport): Promise<string> {
  return writePrivateFile(outPath, renderHtmlReport(report, history), { dirMode: 0o700 });
}
