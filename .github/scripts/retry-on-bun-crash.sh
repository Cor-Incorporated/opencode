#!/usr/bin/env bash
# Runs a turbo test command, and runs it once more only when Bun itself crashed and nothing else failed.
#
# In the 60 latest check-test runs before this script (2026-11-30 to 2026-12-15), unit (windows) failed in 28 of 57
# attempts. 3 of them printed "oh no: Bun has crashed" once, had no failed test, had one failed turbo task that
# exited (3), the code abort() leaves on Windows, and turbo itself exited 3. The other failed attempts' failed tasks,
# 19 on Windows and 3 on Linux, all exited (1). A crash is not a verdict on the code, so it gets one more run; the
# second run's exit status is the verdict. The command is run once more only when its first run has exactly that shape:
#   - BUN_CRASH_RETRY is 1 (the workflow sets it on the fork's Windows rows only),
#   - the whole output was captured, and the command exited 3,
#   - the output, colours removed, says "Bun has crashed" exactly once,
#   - no test failed or errored ("(fail)", "Unhandled error", or a " N fail" / " N error" summary with N > 0),
#   - exactly one turbo task failed, a #test task that exited (3), and turbo's "Failed:" summary names it alone.
# Left over: core runs its suites in shards and reports the first non-zero shard; a second shard that died without
# printing a failure, beside a crashed one, is not told apart. The checks read the whole log, so a test title that
# contains "(fail)", "Unhandled error" or "Bun has crashed" blocks every rerun of a run it passes in
# (fork-ci.test.ts keeps its own titles free of all three).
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

# count <grep args...>: sets `matches` to the number of matching lines of the cleaned output; a grep error ends the run.
count() {
  matches="$(grep -c "$@" "$clean")"
  if [ "$?" -gt 1 ]; then
    keep "the captured output could not be read"
  fi
}

# occurrences <fixed string>: sets `matches` to how often the string occurs in the cleaned output, two on one line
# counting as two; a grep error ends the run.
occurrences() {
  local found
  found="$(grep -oF "$1" "$clean")"
  if [ "$?" -gt 1 ]; then
    keep "the captured output could not be read"
  fi
  matches=0
  if [ -n "$found" ]; then
    matches="$(printf '%s\n' "$found" | wc -l | tr -d ' ')"
  fi
}

if [ "${statuses[1]:-1}" -ne 0 ]; then
  keep "the output was not captured whole"
fi
esc=$'\033'
if ! sed "s/${esc}\[[0-9;]*m//g" "$log" > "$clean"; then
  keep "the captured output could not be read"
fi

occurrences 'Bun has crashed'
if [ "$matches" -eq 0 ]; then
  exit "$status"
fi
if [ "$matches" -ne 1 ]; then
  keep "Bun crashed $matches times"
fi
if [ "$status" -ne 3 ]; then
  keep "Bun crashed, but the command exited $status, not 3"
fi
count -F '(fail)'
failed=$matches
# A test file that fails while it loads prints "# Unhandled error between tests" and no "(fail)" (Bun 1.4.4); a crash
# before the summary would leave that the only trace.
count -F 'Unhandled error'
unhandled=$matches
count -E '^[[:space:]]*[1-9][0-9]* (fail|error)s?[[:space:]]*$'
if [ "$failed" -ne 0 ] || [ "$unhandled" -ne 0 ] || [ "$matches" -ne 0 ]; then
  keep "Bun crashed, and a test failed"
fi

# Whole lines. Two task results, on two lines or on one, are two "exited (": not one task.
tasks="$(grep -E 'ERROR +[^ ]+: command .* exited \([0-9]+\)' "$clean")" || keep "no failed task could be read"
task_re='^[[:space:]]*ERROR +([^ ]+#test): command .* exited \(3\)[[:space:]]*$'
if [[ "$tasks" == *"exited ("*"exited ("* ]] || ! [[ "$tasks" =~ $task_re ]]; then
  keep "Bun crashed, but the failed tasks are not one #test task that exited (3): ${tasks//$'\n'/; }"
fi
task="${BASH_REMATCH[1]}"
summary="$(grep -E '^[[:space:]]*Failed:' "$clean")" || keep "turbo's Failed: summary could not be read"
summary_re='^[[:space:]]*Failed:[[:space:]]+([^[:space:]]+)[[:space:]]*$'
if [[ "$summary" == *$'\n'* ]] || ! [[ "$summary" =~ $summary_re ]] || [ "${BASH_REMATCH[1]}" != "$task" ]; then
  keep "Bun crashed in $task, but turbo's summary says: ${summary//$'\n'/; }"
fi

echo "::warning::Bun crashed in $task with no failed test; running the tests once more" >&2
"$@"
