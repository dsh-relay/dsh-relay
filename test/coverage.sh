#!/usr/bin/env bash
# Run every suite under NODE_V8_COVERAGE and print a line-coverage report for
# the plugin's own sources (lib/ + index.js + client.js).
#
#   bash test/coverage.sh [threshold]          default threshold 90
#   COVERAGE_MISSED=1 bash test/coverage.sh    also list the missed line numbers
#   COVERAGE_MISSED=95 bash test/coverage.sh   … of every file below 95%, say
#
# The suites are the ones test/run.sh runs, each in its own child process; V8
# writes one JSON per process into a temp dir and coverage-report.mjs merges
# them. Runs inside DSH or on a plain checkout, exactly like test/run.sh.
# Zero third-party tooling: V8's own coverage output is the only input.
set -uo pipefail
cd "$(dirname "$0")/.."

THRESHOLD="${1:-90}"
COVERAGE_DIR="$(mktemp -d -t relay-cov-XXXXXX)"
trap 'rm -rf "$COVERAGE_DIR"' EXIT

NODE_V8_COVERAGE="$COVERAGE_DIR" bash test/run.sh > "$COVERAGE_DIR/run.log" 2>&1
tests=$?
grep -E '^=== |FAIL|AssertionError|some tests failed|all tests passed' "$COVERAGE_DIR/run.log" | grep -v '^=== test/' | tail -6

if [ -n "${DSH_NODE_EXECUTABLE:-}" ]; then
  report() { ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" "$@"; }
else
  report() { node "$@"; }
fi

echo
echo "line coverage (lib/ + index.js + client.js):"
report test/coverage-report.mjs "$COVERAGE_DIR" "$THRESHOLD"
cov=$?
[ "$tests" -ne 0 ] && echo "(some suites failed; their uncovered lines still count against the total)" && exit 1
exit $cov
