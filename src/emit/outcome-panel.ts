import { formatPricingCoverage } from "../analyze/cost.js";
import type { EfficiencySummary } from "../ir/workflow.js";
import { outcomeRepair } from "./repair.js";

const count = (n: number) => Number.isSafeInteger(n) && n >= 0 ? n.toLocaleString("en-US") : "-";
const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 4 });
const usd = (n: number) => n > 0 && n < 0.0001 ? "&lt;$0.0001" : money.format(n);
const text = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

function pricing(e: EfficiencySummary): string {
  if (!e.eligible) return '<p class="kpi-v">Unavailable</p><p>No eligible attempts to price.</p>';

  const { pricedTokenPct: pct, estimatedTotalUsd: total, usdPerCompletion: unit } = e;
  const hasTotal = total != null && Number.isFinite(total) && total >= 0;
  const hasUsage = pct != null && Number.isFinite(pct) && pct >= 0 && pct <= 100;
  const partial = e.pricedAttempts !== e.eligible || pct !== 100 || e.unmeteredTurns !== 0 || !hasTotal;
  const available = !partial && e.succeeded > 0 && !e.unverified && unit != null && Number.isFinite(unit) && unit >= 0;
  const limits: string[] = [];
  if (!e.succeeded) limits.push("No verified completions.");
  if (e.unverified) limits.push("Resolve unverified outcomes before estimating unit cost.");
  if (partial) {
    if (!hasUsage || e.unmeteredTurns || (e.pricedAttempts < e.eligible && pct === 100)) {
      limits.push("Record token usage for every turn.");
    }
    if (hasUsage && pct < 100) limits.push("Add rates for unpriced models.");
    if (!limits.length) limits.push("Check usage and model pricing.");
  }
  if (!available && !limits.length) limits.push("This report has no unit estimate.");
  if (e.pricingBasis === "custom") limits.push("Custom rates cannot be compared across reports.");
  else if (!e.pricingBasis && hasTotal) limits.push("This report lacks a rate card for comparison.");

  const coverage = [
    `${count(e.pricedAttempts)}/${count(e.eligible)} attempts with pricing`,
    hasUsage ? `${text(formatPricingCoverage(pct))} of recorded tokens priced` : "No measured token usage",
    ...(e.unmeteredTurns ? [`${count(e.unmeteredTurns)} unmetered turn${e.unmeteredTurns === 1 ? "" : "s"}`] : []),
  ];
  // The saved total is rounded to four decimals. A positive unit price can survive that rounding.
  const spend = hasTotal ? (total === 0 && available && unit > 0 ? "&lt;$0.0001" : usd(total)) : "";
  const scope = partial ? "for priced usage in eligible attempts only"
    : "across all eligible attempts" + (e.failed ? ", including failures" : "");
  return `<p class="kpi-v">${available ? usd(unit) : "Unavailable"}</p>
    ${spend ? `<p>${spend} ${scope}.</p>` : ""}
    <p>${coverage.join(" · ")}</p>
    ${limits.length ? `<p class="outcome-note">${limits.join(" ")}</p>` : ""}`;
}

export function outcomePanel(e: EfficiencySummary, closed: number) {
  const { eligible, succeeded, failed, unverified } = e;
  const reasons: NonNullable<EfficiencySummary["reasons"]> = {};
  const remaining = { failed, unverified };
  const rows = Object.entries(e.reasons ?? {}).flatMap(([key, n]) => {
    const repair = outcomeRepair(key);
    if (!repair || !Number.isSafeInteger(n) || n <= 0 || n > remaining[repair.status]) return [];
    remaining[repair.status] -= n;
    reasons[repair.kind] = n;
    return [{ ...repair, n }];
  }).sort((a, b) => b.n - a.n);

  const details = rows.map(({ label, status, advice, n }, index) => `
    <details${index === 0 ? " open" : ""}>
      <summary><span class="outcome-${status}">${count(n)} ${status}</span> ${text(label)}</summary>
      <p>${text(advice)}</p>
    </details>`).join("");
  const guidance = !eligible
    ? "Check the contract selector and agent scope. Include a known eligible case in the export."
    : remaining.failed || remaining.unverified
      ? "Some reasons are unavailable in this report. Run habaki check with the same contract, policy and traces."
      : failed || unverified
        ? "Test the fix with simulated tool responses. Repeat the same cases with external writes disabled."
        : "All eligible attempts met the outcome rules. Run habaki check to verify the full contract.";

  const result = eligible ? `<div class="outcome-counts">
      <span class="${succeeded ? "outcome-completed" : ""}"><strong class="kpi-v">${count(succeeded)}/${count(eligible)}</strong> completed</span>
      <span class="${failed ? "outcome-failed" : ""}">${count(failed)} failed</span>
      <span class="${unverified ? "outcome-unverified" : ""}">${count(unverified)} unverified</span>
    </div>
    <div class="bar-track" aria-hidden="true">
      <span class="bar-fill ok" style="flex:${Number(succeeded)}"></span>
      <span class="bar-fill danger" style="flex:${Number(failed)}"></span>
      <span class="bar-fill warn" style="flex:${Number(unverified)}"></span>
    </div>` : '<p class="kpi-v">No eligible attempts</p>';

  const html = `<section id="required-outcomes" class="sheet sheet-mb outcomes" tabindex="-1" aria-labelledby="outcome-title">
    <div class="outcome-metrics">
      <div>
        <h2 id="outcome-title" class="sheet-eyebrow">Required outcomes · v2 contract</h2>
        ${result}
        <p>${count(eligible)} eligible · ${count(closed - eligible)} excluded from ${count(closed)} closed trace${closed === 1 ? "" : "s"}</p>
      </div>
      <div>
        <h3 class="sheet-eyebrow">Estimated cost per completion</h3>
        ${pricing(e)}
      </div>
    </div>
    ${details ? `<h3 class="outcome-reasons">Reasons and next steps <span>One reason per failed or unverified attempt</span></h3>${details}` : ""}
    <p class="outcome-next">${guidance}</p>
  </section>`;
  return { html, reasons };
}

export const outcomeCss = `
  .outcomes {overflow-wrap:anywhere; scroll-margin-top:16px}
  .outcomes p {margin:5px 0 0; font-size:12.5px; color:var(--ink-2)}
  .outcomes .sheet-eyebrow {margin:0 0 8px; color:var(--ink-2); font-weight:600}
  .outcome-metrics {display:grid; grid-template-columns:repeat(2,minmax(0,1fr))}
  .outcome-metrics > div {padding:18px 20px}
  .outcome-metrics > div + div {border-left:1px solid var(--border)}
  .outcomes .kpi-v {font-size:23px; color:var(--ink); margin:0}
  .outcome-counts {display:flex; gap:6px 16px; flex-wrap:wrap; align-items:baseline; color:var(--ink-2)}
  .outcome-counts, .outcomes summary span {font:500 12px/1.5 var(--mono)}
  .outcome-completed, .outcome-completed .kpi-v {color:var(--ok)}
  .outcome-failed {color:var(--danger)}
  .outcome-unverified {color:var(--warn)}
  .outcomes .bar-track {display:flex; height:8px; margin:11px 0 8px}
  .outcomes .bar-fill {border-radius:0}
  .outcomes .outcome-note {color:var(--ink); font-weight:500}
  .outcome-reasons, .outcomes .outcome-next {margin:0; padding:10px 20px; border-top:1px solid var(--border)}
  .outcome-reasons {display:flex; flex-wrap:wrap; gap:4px 16px; justify-content:space-between; font-size:13px; background:var(--surface-subtle)}
  .outcome-reasons span {color:var(--ink-2); font-weight:400; font-size:12px}
  .outcomes details {border-top:1px solid var(--border)}
  .outcomes summary {display:grid; grid-template-columns:9rem 1fr 10px; align-items:center; gap:12px; padding:12px 20px; cursor:pointer; font-weight:550; list-style:none}
  .outcomes summary::-webkit-details-marker {display:none}
  .outcomes summary::after {content:""; width:7px; height:7px; color:var(--accent); border:solid; border-width:0 1.5px 1.5px 0; transform:rotate(45deg); margin-top:-2px; transition:transform 140ms ease}
  .outcomes details[open] summary::after {transform:rotate(225deg); margin-top:2px}
  .outcomes summary:hover {background:var(--surface-hover)}
  .outcomes summary:focus-visible, .outcomes:focus-visible {outline:2px solid var(--accent); outline-offset:-3px}
  .outcomes details p {margin:0 20px 14px calc(9rem + 32px); max-width:82ch; font-size:13px}
  @media (max-width:740px) {
    #overview-header .masthead {flex-wrap:wrap; gap:10px}
    .outcome-metrics {grid-template-columns:minmax(0,1fr)}
    .outcome-metrics > div + div {border-left:0; border-top:1px solid var(--border)}
    .outcomes summary {grid-template-columns:1fr 10px; row-gap:4px}
    .outcomes summary span {grid-column:1 / -1}
    .outcomes details p {margin-left:20px}
  }
  @media (max-width:480px) {
    .outcome-metrics > div {padding:14px 16px}
    .outcomes .kpi-v {font-size:21px}
    .outcome-reasons, .outcomes .outcome-next {padding:10px 16px}
    .outcomes summary {padding:12px 16px}
    .outcomes details p {margin:0 16px 14px}
  }
  @media (prefers-reduced-motion:reduce) {
    .outcomes summary::after {transition:none}
  }
`;
