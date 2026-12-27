#!/usr/bin/env bash
# The whole story in one command: a change passes the evals, habaki catches the bug, the fix passes.
# Exits 0 only if each step goes as described. Offline, synthetic data, no API key.
set -euo pipefail
cd "$(dirname "$0")"

# In a clone, use the CLI built by `npm run build`. Anywhere else, use the installed one.
if [[ -f ../../dist/cli.js ]]; then habaki() { node ../../dist/cli.js "$@"; }; fi

run() { printf '\n$ %s\n' "$*"; "$@"; }

printf '1. The change passes every eval. Three messages went to the wrong ticket.\n'
run node evals.mjs --agent candidate --out .habaki/candidate.json
printf '\n2. habaki checks the same runs against the approved rule.\n'
if run habaki check --contract review/contract.json --file .habaki/candidate.json --offline --no-config; then
  echo "Expected habaki to fail this run." >&2
  exit 1
fi

printf '\n3. The fix passes the same evals, and habaki.\n'
run node evals.mjs --agent fixed --out .habaki/fixed.json
run habaki check --contract review/contract.json --before .habaki/candidate.json --file .habaki/fixed.json --offline --no-config
