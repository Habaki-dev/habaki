#!/usr/bin/env bash
# The whole story in one command: a change passes the evals, habaki catches the bug, the fix passes.
# Exits 0 only if each step goes as described. Offline, synthetic data, no API key.
set -euo pipefail
cd "$(dirname "$0")"

# In a clone, use the CLI built by `npm run build`. Anywhere else, use the installed one.
if [[ -f ../../dist/cli.js ]]; then habaki() { node ../../dist/cli.js "$@"; }; fi
if ! python -c "import pydantic_ai, pytest, opentelemetry.exporter.otlp.proto.http" 2>/dev/null; then
  echo "Install the Python packages first: python -m pip install -r $PWD/requirements.txt" >&2
  exit 2
fi

run() { printf '\n$ %s\n' "$*"; "$@"; }

printf '1. The change passes every eval. Two review requests were never sent.\n'
run habaki capture --out .habaki/candidate.jsonl --force --require-traces -- python -m pytest -q --agent candidate
printf '\n2. habaki checks the same runs against the approved rule.\n'
if run habaki check --contract review/contract.json --file .habaki/candidate.jsonl --offline --no-config; then
  echo "Expected habaki to fail this run." >&2
  exit 1
fi

printf '\n3. The fix passes the same evals, and habaki.\n'
run habaki capture --out .habaki/fixed.jsonl --force --require-traces -- python -m pytest -q --agent fixed
run habaki check --contract review/contract.json --before .habaki/candidate.jsonl --file .habaki/fixed.jsonl --offline --no-config
