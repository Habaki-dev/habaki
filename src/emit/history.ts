import { findingTitles } from "./labels.js";
import { errorRate, WEEK_MS, type HistoryReport } from "../analyze/history.js";
import { formatUsd, formatPricingCoverage } from "../analyze/cost.js";
import { HABAKI_VERSION } from "../version.js";

type Point = HistoryReport["current"];
type Value = number | null;
const num = (v: Value) => v === null ? "-" : v.toLocaleString("en-US", { maximumFractionDigits: 1 });
const pct = (v: Value) => v === null ? "-" : num(v) + "%";
const usd = (v: Value) => v === null ? "-" : v > 0 && v < 1 ? "$" + v.toFixed(4) : formatUsd(v);
const ms = (v: Value) => v === null ? "-" : num(v) + " ms";
const signed = (v: number) => Math.abs(v) < 0.05 ? "0" : (v > 0 ? "+" : "") + num(v);
const rateTrend = (rates: Value[]) => rates.map(rate =>
  rate === null ? "·" : "▁▂▃▄▅▆▇█"[Math.min(7, Math.ceil(rate * 7 / 100))]).join("");

function delta(before: Value, after: Value, unit: "percent" | "points" | "count" = "percent") {
  if (before === null || after === null) return "-";
  if (unit === "points") return signed(after - before) + " pp";
  if (unit === "count") return signed(after - before);
  return before ? signed(100 * (after - before) / before) + "%" : after ? "from zero" : "0%";
}

function period(p: Point, weekly: boolean): string {
  const stamp = (iso: string) => iso.slice(0, 16).replace("T", " ");
  return weekly ? stamp(new Date(Date.parse(p.at) - WEEK_MS).toISOString()) + " – " + stamp(p.at)
    : stamp(p.at) + " · " + p.id;
}

type Table = { keepLatest?: boolean; title: string; columns: string[]; rows: string[][]; note?: string };

function timeline(points: Point[], weekly: boolean): Table {
  return {
    keepLatest: true, title: weekly ? "Seven-day windows" : "Snapshot history",
    columns: ["UTC", "Source", "Window", "Sessions", "Est. cost", "Tokens", "Errors", "Findings"],
    rows: points.map(p => [period(p, weekly), p.source, p.window, num(p.sessions) + (p.capped ? "+" : ""), usd(p.usd),
      num(p.tokens), pct(p.errorRatePct), num(p.findings)]),
  };
}

function sections(report: HistoryReport): Table[] {
  const { previous: a, current: b } = report;
  const tables: Table[] = [];
  if (a && report.comparable) {
    const metric = (name: string, x: Value, y: Value, format = num, unit?: "count" | "points", volume = true) =>
      [name, format(x), format(y), report.sampled && volume ? "-" : delta(x, y, unit)];
    tables.push({
      title: "Usage and reliability", columns: ["Metric", "Before", "After", "Change"],
      rows: [
        metric("Sessions", a.sessions, b.sessions), metric("Priced sessions", a.priced, b.priced),
        metric("Tokens with pricing", a.pricedTokenPct, b.pricedTokenPct, v => v === null ? "-" : formatPricingCoverage(v), "points", false),
        metric("Est. priced cost", a.usd, b.usd, usd),
        metric("Cost / priced session", a.usdPerPricedSession, b.usdPerPricedSession, usd, undefined, false),
        metric("Total tokens", a.tokens, b.tokens), metric("Input tokens", a.input, b.input),
        metric("Output tokens", a.output, b.output), metric("Cache hit rate", a.cacheHitPct, b.cacheHitPct, pct, "points", false),
        metric("Tool calls", a.calls, b.calls), metric("Error rate", a.errorRatePct, b.errorRatePct, pct, "points", false),
        metric("Clipped calls", a.clips, b.clips, num, "count"),
        metric("Finding occurrences", a.findings, b.findings, num, "count"),
        metric("Verified policies", a.verifiedPolicies, b.verifiedPolicies, num, "count", false),
        metric("Custom model rates", a.configuredRates, b.configuredRates, num, "count", false),
      ],
    });
    tables.push({
      title: "Security changes", columns: ["Finding", "Tool", "Severity", "Before", "After", "Status"],
      rows: report.findings.map(f => [findingTitles[f.kind], f.tool, f.severity, num(f.before), num(f.after), f.status]),
      note: "First seen and unobserved indicate incomplete coverage. Resolved means absent with the tool still observed.",
    });
    const pair = (a?: string, b?: string) => (a ?? "-") + " → " + (b ?? "-");
    tables.push({
      title: "Tool reliability", columns: ["Tool", "Calls", "Error rate", "Change", "P95 latency", "Clips", "Trend"],
      note: "Error rate across up to 30 samples, oldest first. ▁ means 0%, █ means over 85.7% and · means no calls.",
      rows: report.tools.map(({ name, before, after, errorRateTrend }) => {
        const x = before && errorRate(before), y = after && errorRate(after);
        return [name, pair(num(before?.calls ?? null), num(after?.calls ?? null)), pair(pct(x), pct(y)),
          !before ? (a.capped ? "first seen" : "new") : !after ? (b.capped ? "unobserved" : "absent") : delta(x, y, "points"),
          pair(ms(before?.p95Ms ?? null), ms(after?.p95Ms ?? null)),
          pair(num(before?.clips ?? null), num(after?.clips ?? null)), rateTrend(errorRateTrend)];
      }),
    }, {
      title: "Model mix", note: "Sessions that use multiple models appear in each applicable row. Token counts and costs are split by model.", columns: ["Model", "Sessions", "Tokens", "Est. cost", "Price source"],
      rows: report.models.map(({ name, before, after }) => [name,
        pair(num(before?.sessions ?? null), num(after?.sessions ?? null)),
        pair(num(before?.tokens ?? null), num(after?.tokens ?? null)),
        pair(usd(before?.usd ?? null), usd(after?.usd ?? null)), pair(before?.rate, after?.rate)]),
    });
  }
  tables.push(timeline(report.timeline, report.weekly));
  return tables;
}

function title(r: HistoryReport) {
  return r.weekly ? "Week over week" : r.previous ? "Snapshot comparison" : "First snapshot";
}

function notes(r: HistoryReport): string[] {
  const dates = [r.previous, r.current].map(p => p && period(p, r.weekly)).filter(Boolean).join(" → ");
  return [dates + " UTC", ...(r.comparable ? [
    r.weekly ? "Both weeks use the current analysis, policy and pricing settings."
      : r.settings.length ? "Settings changed · " + r.settings.join(", ") : "Same analysis, policy and pricing settings",
  ] : []), ...r.warnings];
}

function textTable(t: Table, maxRows = Infinity): string {
  const rows = t.keepLatest ? t.rows.slice(-maxRows) : t.rows.slice(0, maxRows);
  const widths = t.columns.map((col, i) => rows.reduce((width, row) => Math.max(width, row[i]!.length), col.length));
  const lines = [t.columns, ...rows].map(row =>
    row.map((cell, i) => i ? cell.padStart(widths[i]!) : cell.padEnd(widths[i]!)).join("  "));
  return [t.title, ...(rows.length ? lines : ["No changes or observations."]),
    ...(rows.length < t.rows.length ? [`Showing ${rows.length} of ${t.rows.length} rows.`] : []),
    ...(t.note && rows.length ? [t.note] : [])].join("\n");
}

export function formatSnapshotList(points: Point[]): string {
  return points.length ? textTable(timeline(points, false)) : "No snapshots yet. Run habaki scan --snapshot first.";
}

export function formatHistory(report: HistoryReport, compact = false): string {
  const tables = sections(report);
  return [title(report) + "\n" + notes(report).join("\n"),
    ...tables.map(t => textTable(t, compact ? 15 : Infinity))].join("\n\n");
}

function escape(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

export const historyCss = `
  .history {font:14px/1.5 var(--sans);color:var(--ink);min-width:0}
  .history h1 {font-size:28px;letter-spacing:-.03em;margin:5px 0}
  .history p {margin:4px 0;color:var(--ink-2)}
  .history small,.history th {font:11px var(--mono);letter-spacing:.05em;text-transform:uppercase;color:var(--ink-2)}
  .history article {margin:20px 0;background:var(--surface);border:1px solid var(--border);border-radius:5px;overflow:hidden}
  .history h2 {font-size:16px;letter-spacing:-.02em;margin:15px 18px}
  .history .scroll {overflow:auto;max-height:460px}
  .history table {border-collapse:collapse;width:100%;font:12px/1.5 var(--mono);white-space:nowrap}
  .history td,.history th {padding:9px 18px;text-align:right;border-top:1px solid var(--border)}
  .history th {background:var(--surface-subtle);position:sticky;top:0}
  .history td:first-child,.history th:first-child {text-align:left}
  .history tr:hover {background:var(--surface-subtle)}
  .history article p {margin:12px 18px;font-size:13px}
  .history .trends {display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px;margin-top:20px}
  .history .trends article {margin:0;padding:14px 18px}
  .history strong {display:block;font-size:23px;font-weight:600;margin:2px 0 12px}
  .history strong span {font:12px var(--mono);color:var(--ink-2)}
  .history .bars {height:60px;display:flex;align-items:end;gap:3px}
  .history .bars span {flex:1;background:var(--accent);opacity:.45}
  .history .bars span:last-child,.history .bars span:hover {opacity:1}
  .history .bars span.missing {background:transparent;border-bottom:1px dashed var(--ink-2)}
  @media print {.history .scroll {overflow:visible;max-height:none}}
`;

export function historyPanel(report: HistoryReport): string {
  const { current, previous, timeline } = report;
  function trend(name: string, key: "usd" | "tokens" | "errorRatePct" | "findings", format: (v: Value) => string) {
    const points = timeline.slice(-30);
    const max = Math.max(...points.map(p => p[key] ?? 0));
    const bars = points.map(p => {
      const v = p[key];
      const height = v && max ? Math.max(2, 100 * v / max) : 1;
      const tip = escape(period(p, report.weekly) + " UTC · " + format(v));
      return `<span style="height:${height}%" class="${v === null ? "missing" : ""}" title="${tip}"></span>`;
    }).join("");
    const change = report.comparable && previous && (!report.sampled || key === "errorRatePct") ? delta(previous[key], current[key],
      key === "errorRatePct" ? "points" : key === "findings" ? "count" : "percent") : "";
    return `<article><small>${name}</small><strong>${format(current[key])} <span>${change}</span></strong>
      <div class="bars" aria-hidden="true">${bars}</div></article>`;
  }
  return `<div class="history"><small>habaki / ${escape(current.source)} / ${escape(current.window)}</small>
    <h1>${title(report)}</h1>${notes(report).map(n => "<p>" + escape(n) + "</p>").join("")}
    <div class="trends">${trend("Estimated cost", "usd", usd)}${trend("Total tokens", "tokens", num)}
    ${trend("Tool errors", "errorRatePct", pct)}${trend("Findings", "findings", num)}</div>
    <p>${timeline.length > 1 ? "Bars show the latest " + Math.min(timeline.length, 30) + " samples, oldest first. " : ""}A dash means no data.</p>
    ${sections(report).map(t => `<article><h2>${t.title}</h2>${t.rows.length ? `<div class="scroll">
      <table><thead><tr>${t.columns.map(c => "<th>" + c + "</th>").join("")}</tr></thead>
      <tbody>${t.rows.map(row => "<tr>" + row.map(c => "<td>" + escape(c) + "</td>").join("") + "</tr>").join("")}</tbody>
      </table></div>${t.note ? "<p>" + t.note + "</p>" : ""}` : "<p>No changes or observations.</p>"}</article>`).join("")}
  </div>`;
}

export function renderHistoryHtml(report: HistoryReport): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
  <title>habaki · ${title(report)}</title><style>
  body {--sans:system-ui,sans-serif;--mono:ui-monospace,monospace;--ink:#131518;--ink-2:#49505b;
    --surface:#fff;--surface-subtle:#f4f3ee;--border:#e3e1da;--accent:#0f5f59;background:#f7f6f2;
    max-width:1100px;margin:36px auto;padding:0 4%;font:13px var(--sans);color:var(--ink-2)}
  ${historyCss}</style></head><body><main>${historyPanel(report)}</main>Generated offline by habaki v${HABAKI_VERSION}</body></html>`;
}
