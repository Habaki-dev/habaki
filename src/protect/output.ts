import { mkdir, open, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import { sharedReportField } from "../analyze/redact.js";
import type { BehavioralContractFile } from "../ir/contract.js";
import type { ScanReport } from "../ir/workflow.js";
import { ReviewError } from "./review.js";

function ciStep(withPolicy: boolean): string {
  return `#!/usr/bin/env bash
# Written by habaki protect. Runs your evals, checks them against this rule, and exits 1 if a run broke it.
# From the top of your repository: bash review/ci.sh
#
# It needs two things of yours. Setup guide: docs/ci/README.md in the habaki package.
#   ./run-evals   an executable script that runs your evals with pretend tools and writes their traces to a
#                 file. It is called as: ./run-evals --mock --out FILE
#   habaki         on PATH, installed in node_modules, or as its package file in vendor/, looked for in that order
#
# The rule is read from the folder this script is in. Set HABAKI_REVIEW_DIR to read it from somewhere else,
# such as a checkout of the base branch.
# If the runner or habaki itself fails, a private log replaces .habaki/ci-error.log (or the
# file named by HABAKI_DIAGNOSTICS_LOG). It can contain trace data. Do not commit or upload it.
set -eu
review="\${HABAKI_REVIEW_DIR:-$(dirname -- "\${BASH_SOURCE[0]}")}"
contract="$review/contract.json"
policy=(--offline --no-config${withPolicy ? ' --config "${HABAKI_POLICY:?Set it to the path of the settings file that you gave habaki protect with --config}"' : ""})${withPolicy ? "" : `
# A settings file in the same folder as the rule, for example one that marks a tool as read-only.
[[ ! -e "$review/habaki.config.json" ]] || policy+=(--config "$review/habaki.config.json")`}
error_log="\${HABAKI_DIAGNOSTICS_LOG:-.habaki/ci-error.log}"
shown="\${HABAKI_DIAGNOSTICS_LOG:+the HABAKI_DIAGNOSTICS_LOG file}"
rm -f -- "$error_log" 2>/dev/null || true
run=$(mktemp -d)
step="finding habaki"
hint=""
check=0
diff=0

finish() {
  local status=$? reason report
  set +e
  reason="exit $status"
  (( status )) || reason="interrupted"
  if [[ -n "$step" ]]; then
    echo "Evaluation or report unavailable. Stopped at: $step ($reason)."
    if [[ "$step" == "mock evaluation" ]] && (( status == 126 || status == 127 )); then
      hint="A command is missing or not executable. Check that run-evals exists (chmod +x run-evals) and that what it calls is installed."
    fi
    [[ -z "$hint" ]] || echo "$hint"
    if (
      umask 077
      mkdir -p -- "$(dirname -- "$error_log")"
      rm -f -- "$error_log"
      set -C # Create a new file. Never write through a link.
      {
        echo "Stopped at: $step ($reason)"
        for name in install.log eval.log scan.log diagnostics.log; do
          [[ -s "$run/$name" ]] || continue
          echo "--- $name ---"
          cat -- "$run/$name"
        done
      } >"$error_log"
    ) 2>/dev/null; then
      echo "Diagnostics saved locally to \${shown:-.habaki/ci-error.log}. Keep that file private."
    else
      echo "Could not save diagnostics. Set HABAKI_DIAGNOSTICS_LOG to a writable file path."
    fi
  fi
  report="$run/report.md"
  if (( check == 0 && diff != 0 )); then
    # habaki check knows only the rule, so its heading says Pass. The job fails, so the heading must too.
    awk 'NR == 1 { sub(/Pass$/, "Fail"); print; print ""; print "The runs followed the rule, but the comparison with the baseline failed. The reason is below."; next } { print }' \\
      "$report" >"$run/failed.md" && report="$run/failed.md"
  fi
  # GitHub Actions shows this file on the job's page.
  [[ -z "\${GITHUB_STEP_SUMMARY:-}" ]] || cat -- "$report" >>"$GITHUB_STEP_SUMMARY"
  cat -- "$report" >&3
  # Few people open a job that passed, so GitHub also shows a change by a new tool as a warning on the run's page.
  [[ "\${GITHUB_ACTIONS:-}" != "true" ]] || sed -n 's/^> \\*\\*Unexpected change:\\*\\* /::warning title=Habaki unexpected change::/p' "$report" >&3
  rm -rf -- "$run"
}
exec 3>&1 >"$run/report.md" 2>"$run/diagnostics.log"
trap finish EXIT

if ! command -v habaki >/dev/null; then
  if [[ -x node_modules/.bin/habaki ]]; then
    PATH="$PWD/node_modules/.bin:$PATH"
  else
    hint="Run this from the top of your repository. Install habaki in the project, or commit its package file in vendor/. That needs npm."
    npm install --prefix "$run/habaki" --offline --ignore-scripts --no-audit --no-fund \\
      ./vendor/habaki-*.tgz >"$run/install.log" 2>&1
    PATH="$run/habaki/node_modules/.bin:$PATH"
  fi
  export PATH
fi

step="mock evaluation"
hint=""
# With set -e on, the bash on macOS reports 1 for a missing command, not 127.
set +e
./run-evals --mock --out "$run/traces.json" >"$run/eval.log" 2>&1
evals=$?
set -e
(( evals == 0 )) || exit "$evals"
step="mock export (missing or empty)"
test -s "$run/traces.json"
step="habaki check and scan"
# Blocks on violations and unverified outcomes. Latency, size, repeated lookups and some new tools only warn.
# Add --strict-warnings to block on every warning.
habaki check --contract "$contract" "\${policy[@]}" --file "$run/traces.json" --format markdown || check=$?
# Another program named habaki could exit 0 without checking anything.
if (( check == 0 )) && ! grep -q '^# Workflow check' "$run/report.md"; then
  hint="The habaki on PATH printed no result. Check that it isn't another program with the same name."
  exit 1
fi
scan_args=("\${policy[@]}")
# Without this file the comparison below stops with its own message.
if [[ -s "$review/baseline.json" ]]; then scan_args+=(--baseline "$review/baseline.json"); fi
habaki scan --contract "$contract" "\${scan_args[@]}" --file "$run/traces.json" --out "$run/report.json" >"$run/scan.log"
# Remove --allow-performance-drift to also block on tool latency or output size regressions.
# Add --strict-values to also block when a case sends another ID, amount, date or choice than its saved good run.
# Set HABAKI_MAX_TOTAL_USD (e.g. 5) to cap estimated spend across all attempts.
diff_args=(--format markdown --allow-performance-drift)
if [[ -n "\${HABAKI_MAX_TOTAL_USD:-}" ]]; then
  diff_args+=(--max-total-usd "$HABAKI_MAX_TOTAL_USD")
fi
step="habaki check or diff"
echo
habaki diff "$review/baseline.json" "$run/report.json" --fail-on-regression "\${diff_args[@]}" || diff=$?
echo
echo "habaki exit codes (check $check, diff $diff)"
${withPolicy ? "" : `[[ -z "\${HABAKI_POLICY:-}" ]] || echo "HABAKI_POLICY is not used, because this rule was saved without --config. To use a settings file, save it as habaki.config.json next to contract.json."
`}failed=$((check || diff))
# The findings are already printed above. Only an error from habaki itself needs the log.
if (( failed == 0 )) || [[ ! -s "$run/diagnostics.log" ]]; then step=""; fi
exit "$failed"
`;
}

/** Said before the preview when it can be, so that nobody answers questions about a rule that can't be saved. */
export const RULE_EXISTS = "The folder for the rule already exists (--out, or review/ without it), and habaki never overwrites a saved rule. To learn the rule again, move or delete the old folder first. To keep both, choose a new folder with --out.";

/** A rule with onlyOnce has no field for the ID or for success, and people read this file. */
const withoutEmptyPaths = (key: string, value: unknown): unknown => value === "" && (key === "requiredArgPath" || key === "successPath") ? undefined : value;

export async function saveReview(out: string, contract: BehavioralContractFile, baseline: ScanReport, withPolicy: boolean) {
  const files = [
    ["contract.json", JSON.stringify(contract, withoutEmptyPaths, 2) + "\n"],
    ["baseline.json", JSON.stringify(baseline, sharedReportField, 2) + "\n"],
    ["ci.sh", ciStep(withPolicy)],
  ] as const;
  const dir = path.resolve(out);
  try {
    await mkdir(path.dirname(dir), { recursive: true, mode: 0o700 });
    await mkdir(dir, { mode: 0o700 });
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "";
    if (code === "EEXIST") {
      throw new ReviewError(RULE_EXISTS);
    }
    if (code === "EACCES" || code === "EROFS") {
      throw new ReviewError("Cannot create --out (permission denied or read-only filesystem). Choose a writable directory.");
    }
    throw new ReviewError("Cannot create --out. Choose a new, writable directory. Existing paths are never overwritten.");
  }
  const created: string[] = [];
  try {
    for (const [name, contents] of files) {
      const file = path.join(dir, name);
      const handle = await open(file, "wx", 0o600);
      created.push(file);
      try { await handle.writeFile(contents); }
      finally { await handle.close(); }
    }
  } catch {
    for (const file of created) await unlink(file).catch(() => {});
    await rmdir(dir).catch(() => {});
    throw new ReviewError("Could not save the complete review. Check --out and available space.");
  }
}
