#!/usr/bin/env bash
# Runs a test command, and runs it once more only when Bun itself crashed and no test failed.
#
# Bun segfaults on the fork's Windows runners ("oh no: Bun has crashed", 3 of 28 failed Windows unit attempts
# from 2026-11-30 to 2026-12-15, every one with 0 failed tests); upstream's own comment in check-test.yml puts it
# at about one run in five on its Windows runners. A crash is not a verdict on the code, so it gets one more run.
# A run in which any test failed is never retried, so a broken or flaky test still fails the job.
#
# Usage: retry-on-bun-crash.sh <command> [args...]
set -uo pipefail

if [ "$#" -eq 0 ]; then
  echo "usage: retry-on-bun-crash.sh <command> [args...]" >&2
  exit 2
fi

log="$(mktemp)"
trap 'rm -f "$log"' EXIT

run() {
  "$@" 2>&1 | tee "$log"
  return "${PIPESTATUS[0]}"
}

run "$@"
status=$?
if [ "$status" -eq 0 ]; then
  exit 0
fi
if ! grep -qF 'Bun has crashed' "$log"; then
  exit "$status"
fi
if grep -qF '(fail) ' "$log"; then
  echo "::warning::Bun crashed and tests failed; not retrying (exit $status)" >&2
  exit "$status"
fi
echo "::warning::Bun crashed with no failed test (exit $status); running the command once more" >&2
run "$@"
