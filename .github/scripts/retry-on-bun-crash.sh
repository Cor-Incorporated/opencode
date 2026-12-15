#!/usr/bin/env bash
# Runs a turbo test command, and runs it once more only when Bun itself crashed and no test failed.
#
# Bun segfaults on the fork's Windows runners: 3 of 28 failed Windows unit attempts from 2026-11-30 to 2026-12-15
# printed "oh no: Bun has crashed", had 0 failed tests, and their one failed turbo task exited (3), the code abort()
# leaves on Windows. The 21 failed tasks of the other attempts all exited (1). A crash is not a verdict on the code,
# so it gets one more run. Nothing else does: the command is run once more only when
#   - BUN_CRASH_RETRY is 1 (the workflow sets it on the fork's Windows rows only),
#   - the whole output was captured,
#   - the output says "Bun has crashed",
#   - no test failed or errored ("(fail)", or a " N fail" / " N error" summary with N > 0), and
#   - every failed turbo task exited (3).
# The second run's exit status is the verdict.
#
# Usage: retry-on-bun-crash.sh <command> [args...]
set -uo pipefail

if [ "$#" -eq 0 ]; then
  echo "usage: retry-on-bun-crash.sh <command> [args...]" >&2
  exit 2
fi
if [ "${BUN_CRASH_RETRY:-0}" != 1 ]; then
  exec "$@"
fi
log="$(mktemp)" || exec "$@"
clean="$(mktemp)" || { rm -f "$log"; exec "$@"; }
trap 'rm -f "$log" "$clean"' EXIT

"$@" 2>&1 | tee "$log"
statuses=("${PIPESTATUS[@]}")
status="${statuses[0]}"
if [ "$status" -eq 0 ]; then
  exit 0
fi

keep() {
  echo "::notice::not running the tests again: $1 (exit $status)" >&2
  exit "$status"
}

# found <grep args...>: 0 when the pattern is in the cleaned output, 1 when it is not; a grep error ends the run.
found() {
  grep -q "$@" "$clean"
  local code=$?
  if [ "$code" -gt 1 ]; then
    keep "the captured output could not be read"
  fi
  return "$code"
}

if [ "${statuses[1]:-1}" -ne 0 ]; then
  keep "the output was not captured whole"
fi
esc=$'\033'
if ! sed "s/${esc}\[[0-9;]*m//g" "$log" > "$clean"; then
  keep "the captured output could not be read"
fi
if ! found -F 'Bun has crashed'; then
  exit "$status"
fi
if found -F '(fail)' || found -E '^[[:space:]]*[1-9][0-9]* (fail|error)s?[[:space:]]*$'; then
  keep "Bun crashed, and a test failed"
fi
exits="$(grep -oE 'ERROR +[^ ]+#[^ :]+: command .* exited \([0-9]+\)' "$clean" | grep -oE '[0-9]+\)$' | tr -d ')' | sort -u)"
if [ "$exits" != 3 ]; then
  keep "Bun crashed, but the failed tasks exited (${exits//$'\n'/,})"
fi
echo "::warning::Bun crashed with no failed test, and every failed task exited (3); running the tests once more" >&2
"$@"
