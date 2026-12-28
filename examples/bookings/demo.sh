#!/usr/bin/env bash
# The whole story in one command: a friendlier prompt skips cancellations, habaki catches it, the fix passes.
# Exits 0 only if each step goes as described. Plays back what a real model answered, so it needs no API key.
# Set MODEL_BASE_URL and MODEL_NAME to ask a model of your own instead. It may do better or worse.
set -euo pipefail
cd "$(dirname "$0")"

# In a clone, use the CLI built by `npm run build`. Anywhere else, use the installed one.
if [[ -f ../../dist/cli.js ]]; then habaki() { node ../../dist/cli.js "$@"; }; fi
if [[ ! -d node_modules/ai ]]; then
  echo "Install the packages first: npm install --prefix $PWD" >&2
  exit 2
fi

run() { printf '\n$ %s\n' "$*"; "$@"; }
record() {
  local evals=(node evals.mjs --prompt "$1")
  [[ -n "${MODEL_BASE_URL:-}" ]] || evals=(node ../replay-model.mjs --file "recorded/$1.json" -- "${evals[@]}")
  run habaki capture --out ".habaki/$1.jsonl" --force --require-traces -- "${evals[@]}" || echo "Some evals failed."
}

printf '1. The new prompt sounds friendlier. The evals mostly pass.\n'
record candidate
printf '\n2. habaki checks the same runs against the approved rule.\n'
if run habaki check --contract review/contract.json --file .habaki/candidate.jsonl --offline --no-config; then
  echo "Expected habaki to fail this run." >&2
  exit 1
fi

printf '\n3. The fix is as friendly, and passes.\n'
record fixed
run habaki check --contract review/contract.json --before .habaki/candidate.jsonl --file .habaki/fixed.jsonl --offline --no-config
