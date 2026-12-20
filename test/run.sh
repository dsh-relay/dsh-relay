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
# Every test file must be listed in TESTS below; the script fails when a
# test/*.test.mjs or test/verify-*.mjs file is missing from the list.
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

TESTS=(
  test/github-client.test.mjs
  test/github-attachment.test.mjs
  test/comment-pagination.test.mjs
  test/recruit.test.mjs
  test/bundle-defaults.test.mjs
  test/spaces-normalize.test.mjs
  test/watcher.test.mjs
  test/chat-service.test.mjs
  test/project.test.mjs
  test/workspace-match.test.mjs
  test/clone-project.test.mjs
  test/watch-hub.test.mjs
  test/gitee.test.mjs
  test/gitee-watcher.test.mjs
  test/mentions.test.mjs
  test/memory.test.mjs
  test/followups.test.mjs
  test/usage.test.mjs
  test/multi-provider.test.mjs
  test/provider-branches.test.mjs
  test/read-cache.test.mjs
  test/inbox-sessions.test.mjs
  test/inbox-persistence.test.mjs
  test/profiles.test.mjs
  test/plugin-entry.test.mjs
  test/http-api.test.mjs
  test/client.test.mjs
  test/thread-list-fold.test.mjs
  test/space-switch-cache.test.mjs
  test/thread-window.test.mjs
  test/view-persistence.test.mjs
  test/tabs.test.mjs
  test/chat-panel.test.mjs
  test/panels.test.mjs
  test/coverage-views.test.mjs
  test/coverage-projects-invites.test.mjs
  test/coverage-chat-thread.test.mjs
  test/components.test.mjs
  test/lib-edges.test.mjs
  test/wizard.test.mjs
  test/collaboration.test.mjs
  test/conventions.test.mjs
  test/readonly-guard.test.mjs
  test/task-proposals.test.mjs
  test/two-hosts.test.mjs
  test/coverage-host-tools.test.mjs
  test/coverage-host-ops.test.mjs
  test/coverage-lib-edges.test.mjs
  test/coverage-lib-branches.test.mjs
  test/coverage-popout-recruit.test.mjs
  test/coverage-host-commands.test.mjs
  test/render.test.mjs
  test/pr-card.test.mjs
  test/verify-message-row.mjs
  test/verify-message-row-runtime.mjs
  test/verify-popovers.mjs
  test/verify-thread-context.mjs
)

fail=0

echo "=== syntax"
for f in client.js index.js lib/*.js test/*.mjs test/dsh-stubs/*.js; do
  if ! run --check "$f"; then fail=1; fi
done

for f in test/*.test.mjs test/verify-*.mjs; do
  listed=0
  for t in "${TESTS[@]}"; do [ "$t" = "$f" ] && listed=1; done
  if [ "$listed" -ne 1 ]; then
    echo "test/run.sh: $f exists but is not in the TESTS list; add it" >&2
    fail=1
  fi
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
