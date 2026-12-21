#!/usr/bin/env bash
# Run every suite under NODE_V8_COVERAGE and print a line-coverage report for
# the plugin's own sources (lib/ + index.js + client.js).
#
#   bash test/coverage.sh [threshold]     default threshold 80
#   COVERAGE_MISSED=1 bash test/coverage.sh   also list missed line numbers
#
# Each suite runs in its own child so one suite's exit does not stop the
# others; V8 writes one JSON per process into COVERAGE_DIR, and
# coverage-report.mjs merges them. Zero third-party tooling: the DSH Electron
# runtime is Node 24 and emits V8 coverage natively.
set -uo pipefail
cd "$(dirname "$0")/.."
: "${DSH_NODE_EXECUTABLE:?DSH_NODE_EXECUTABLE is not set; run this from a DSH shell}"

THRESHOLD="${1:-80}"
COVERAGE_DIR="$(mktemp -d -t relay-cov-XXXXXX)"
trap 'rm -rf "$COVERAGE_DIR"' EXIT

suites=(
  test/github-client.test.mjs test/watcher.test.mjs test/chat-service.test.mjs
  test/project.test.mjs test/watch-hub.test.mjs test/gitee.test.mjs
  test/mentions.test.mjs test/memory.test.mjs test/multi-provider.test.mjs
  test/read-cache.test.mjs test/inbox-sessions.test.mjs test/plugin-entry.test.mjs
  test/client.test.mjs test/render.test.mjs test/verify-message-row.mjs
  test/verify-message-row-runtime.mjs test/verify-popovers.mjs
  test/verify-thread-context.mjs test/wizard.test.mjs
)
# Anything else under test/ that looks like a suite but is not listed above.
for f in test/*.test.mjs; do
  case " ${suites[*]} " in *" $f "*) ;; *) suites+=("$f") ;; esac
done

fail=0
for f in "${suites[@]}"; do
  [ -f "$f" ] || continue
  out="$(NODE_V8_COVERAGE="$COVERAGE_DIR" ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --import ./test/register-dsh-hook.mjs "$f" 2>&1)"
  code=$?
  summary="$(printf '%s\n' "$out" | grep -E 'passed|: ok$|ok$' | tail -1)"
  if [ "$code" -ne 0 ]; then fail=1; printf '  FAIL  %-42s %s\n' "$f" "$summary"; else printf '  ok    %-42s %s\n' "$f" "$summary"; fi
done

echo
echo "line coverage (lib/ + index.js + client.js):"
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" test/coverage-report.mjs "$COVERAGE_DIR" "$THRESHOLD"
cov=$?
[ "$fail" -ne 0 ] && echo "(some suites failed; their uncovered lines still count against the total)" && exit 1
exit $cov
