#!/usr/bin/env bash
# Run the dsh-relay tests.
#
# Two ways to run, picked by the environment:
#
#   inside DSH   DSH_NODE_EXECUTABLE is set: the tests run with DSH's Electron
#                as Node and the real @deepseek-ai/* packages, exactly as the
#                Host resolves them. A release must pass this run.
#   anywhere else (CI, a plain checkout): plain `node`, and the four
#                @deepseek-ai/* packages the Host imports are stood in by
#                test/dsh-stubs, so every test file still executes.
#
# Every test/*.test.mjs and test/verify-*.mjs file runs, plus EXTRA below. The
# script fails when a test/*.mjs file is neither run nor listed in HELPERS, so
# no suite can be left out by mistake.
set -euo pipefail
cd "$(dirname "$0")/.."

if [ -n "${DSH_NODE_EXECUTABLE:-}" ]; then
  if [ -z "${DSH_INSTALL_DIR:-}" ]; then
    echo "DSH_INSTALL_DIR is not set; it must be node_modules/@deepseek-ai/<package> of the running DSH" >&2
    exit 1
  fi
  node_bin="$DSH_NODE_EXECUTABLE"
  hook=./test/register-dsh-hook.mjs
  mode="inside DSH"
else
  node_bin="$(command -v node)"
  hook=./test/register-stub-hook.mjs
  mode="plain node, @deepseek-ai/* stood in by test/dsh-stubs; a release must also pass inside DSH"
  echo "DSH_NODE_EXECUTABLE is not set: running with $mode"
fi

# ELECTRON_RUN_AS_NODE only matters for the Electron binary; node ignores it.
run() { ELECTRON_RUN_AS_NODE=1 "$node_bin" "$@"; }

# Suites whose names do not match test/*.test.mjs or test/verify-*.mjs.
EXTRA=(
  test/docs-check.mjs
)
# Scripts under test/ that the suites load, or that run on their own (CI steps).
HELPERS=(
  test/coverage-report.mjs
  test/dsh-resolve-hook.mjs
  test/dsh-stub-hook.mjs
  test/i18n-audit.mjs
  test/load-client.mjs
  test/pack-check.mjs
  test/register-dsh-hook.mjs
  test/register-stub-hook.mjs
)

TESTS=()
for f in test/*.test.mjs test/verify-*.mjs "${EXTRA[@]}"; do TESTS+=("$f"); done

fail=0

echo "=== syntax"
for f in client.js index.js lib/*.js test/*.mjs test/dsh-stubs/*.js; do
  if ! run --check "$f"; then fail=1; fi
done

known=" ${TESTS[*]} ${HELPERS[*]} "
for f in test/*.mjs; do
  case "$known" in
    *" $f "*) ;;
    *) echo "test/run.sh: $f is neither run nor listed in HELPERS; add it to one of them" >&2; fail=1 ;;
  esac
done

for f in "${TESTS[@]}"; do
  echo "=== $f"
  if ! run --import "$hook" "$f"; then
    fail=1
  fi
done

if [ "$fail" -ne 0 ]; then
  echo "some tests failed" >&2
  exit 1
fi
echo "all tests passed (${#TESTS[@]} files)"
