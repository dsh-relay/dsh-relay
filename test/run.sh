#!/usr/bin/env bash
# Run the dsh-relay tests with the running DSH runtime as Node, so the
# @deepseek-ai/* peer dependencies resolve exactly as they do in the Host.
set -euo pipefail
cd "$(dirname "$0")/.."

if [ -z "${DSH_NODE_EXECUTABLE:-}" ]; then
  echo "DSH_NODE_EXECUTABLE is not set; run this from a DSH shell" >&2
  exit 1
fi
if [ -z "${DSH_INSTALL_DIR:-}" ]; then
  echo "DSH_INSTALL_DIR is not set; set it to the DSH package directory used by test/dsh-resolve-hook.mjs" >&2
  exit 1
fi

fail=0
suites=()
for f in test/*.test.mjs; do
  suites+=("$f")
done
for f in \
  test/docs-check.mjs \
  test/verify-message-row.mjs \
  test/verify-message-row-runtime.mjs \
  test/verify-popovers.mjs \
  test/verify-thread-context.mjs
do
  [ -f "$f" ] && suites+=("$f")
done

for f in "${suites[@]}"
do
  echo "=== $f"
  if ! ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --import ./test/register-dsh-hook.mjs "$f"; then
    fail=1
  fi
done

if [ "$fail" -ne 0 ]; then
  echo "some tests failed" >&2
  exit 1
fi
echo "all tests passed"
