#!/usr/bin/env bash
# Start advisory. Run in the candidate checkout with a trusted pinned distr on PATH.
# Mount the reviewed base revision's files at review/ or set DISTR_REVIEW_DIR.
# If the runner or distr itself fails, a private log replaces .distr/ci-error.log (or the
# file named by DISTR_DIAGNOSTICS_LOG). It can contain trace data. Do not commit or upload it.
set -eu
review="${DISTR_REVIEW_DIR:-review}"
contract="$review/contract.json"
policy=(--offline --no-config)
error_log="${DISTR_DIAGNOSTICS_LOG:-.distr/ci-error.log}"
shown="${DISTR_DIAGNOSTICS_LOG:+the DISTR_DIAGNOSTICS_LOG file}"
rm -f -- "$error_log" 2>/dev/null || true
run=$(mktemp -d)
step="mock evaluation"

finish() {
  local status=$? reason
  set +e
  reason="exit $status"
  (( status )) || reason="interrupted"
  if [[ -n "$step" ]]; then
    echo "Evaluation or report unavailable. Stopped at: $step ($reason)."
    if (
      umask 077
      mkdir -p -- "$(dirname -- "$error_log")"
      rm -f -- "$error_log"
      set -C # Create a new file. Never write through a link.
      {
        echo "Stopped at: $step ($reason)"
        for name in eval.log scan.log diagnostics.log; do
          [[ -s "$run/$name" ]] || continue
          echo "--- $name ---"
          cat -- "$run/$name"
        done
      } >"$error_log"
    ) 2>/dev/null; then
      echo "Diagnostics saved locally to ${shown:-.distr/ci-error.log}. Keep that file private."
    else
      echo "Could not save diagnostics. Set DISTR_DIAGNOSTICS_LOG to a writable file path."
    fi
  fi
  rm -rf -- "$run"
}
trap finish EXIT
exec 2>"$run/diagnostics.log"

# Replace this with your mock evaluation of the candidate revision. Disable live writes.
./run-evals --mock --out "$run/traces.json" >"$run/eval.log" 2>&1
step="mock export (missing or empty)"
test -s "$run/traces.json"
check=0
diff=0
step="distr check and scan"
# Blocks on violations and unverified outcomes. Latency, size and verified read-only drift only warn.
# Add --strict-warnings to block on that drift too.
distr check --contract "$contract" "${policy[@]}" --file "$run/traces.json" --format markdown || check=$?
distr scan --contract "$contract" "${policy[@]}" --file "$run/traces.json" --out "$run/report.json" >"$run/scan.log"
# Remove --allow-performance-drift to also block on tool latency or output size regressions.
# Set DISTR_MAX_TOTAL_USD (e.g. 5) to cap estimated spend across all attempts.
diff_args=(--format markdown --allow-performance-drift)
if [[ -n "${DISTR_MAX_TOTAL_USD:-}" ]]; then
  diff_args+=(--max-total-usd "$DISTR_MAX_TOTAL_USD")
fi
step="distr check or diff"
distr diff "$review/baseline.json" "$run/report.json" --fail-on-regression "${diff_args[@]}" || diff=$?
echo "distr exit codes (check $check, diff $diff)"
failed=$((check || diff))
# The findings are already printed above. Only an error from distr itself needs the log.
if (( failed == 0 )) || [[ ! -s "$run/diagnostics.log" ]]; then step=""; fi
exit "$failed"
