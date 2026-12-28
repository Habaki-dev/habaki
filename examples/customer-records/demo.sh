#!/usr/bin/env bash
# The whole story in one command: a more careful prompt loses changes, and so does the first try at a fix.
# habaki catches both, and passes the version that works.
# Exits 0 only if each step goes as described. Plays back what a real model answered, so it needs no API key.
# Set MODEL_BASE_URL and MODEL_NAME to ask a model of your own instead. It may do better or worse.
set -euo pipefail
cd "$(dirname "$0")"

# In a clone, use the CLI built by `npm run build`. Anywhere else, use the installed one.
if [[ -f ../../dist/cli.js ]]; then habaki() { node ../../dist/cli.js "$@"; }; fi
if ! python -c "import langchain_openai, langgraph, openinference.instrumentation.langchain, opentelemetry.exporter.otlp.proto.http" 2>/dev/null; then
  echo "Install the Python packages first: python -m pip install -r $PWD/requirements.txt" >&2
  exit 2
fi

run() { printf '\n$ %s\n' "$*"; "$@"; }
record() {
  local evals=(python evals.py --prompt "$1")
  [[ -n "${MODEL_BASE_URL:-}" ]] || evals=(node ../replay-model.mjs --file "recorded/$1.json" -- "${evals[@]}")
  run habaki capture --out ".habaki/$1.jsonl" --force --require-traces -- "${evals[@]}" || echo "Some evals failed."
}

check() { run habaki check --contract review/contract.json "$@" --offline --no-config; }
must_fail() {
  if check "$@"; then
    echo "Expected habaki to fail this run." >&2
    exit 1
  fi
}

printf '1. The new prompt spells out the rules. Every eval passes.\n'
record candidate
printf '\n2. habaki checks the same runs against the approved rule.\n'
must_fail --file .habaki/candidate.jsonl

printf '\n3. A first try at a fix: the same rules as numbered steps. Every eval passes, and habaki still fails.\n'
record steps
must_fail --file .habaki/steps.jsonl

printf '\n4. Back to the old prompt, and the code fills in the ID.\n'
record fixed
check --file .habaki/fixed.jsonl
