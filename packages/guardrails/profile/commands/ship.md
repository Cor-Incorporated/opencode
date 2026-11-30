---
description: Execute the merge workflow after all gates pass.
agent: ship
subtask: true
---

Execute the ship workflow for the current work:

1. Identify the current PR:
   - Run `gh pr list --head $(git branch --show-current)` to find the PR
   - If no PR exists, report "No PR found for current branch"

2. Verify all gates:
   - Run `gh pr checks <PR_NUMBER>` — all checks must pass
   - Run `gh pr view <PR_NUMBER> --json reviews` — no CHANGES_REQUESTED
   - Run `gh pr view <PR_NUMBER> --json comments,headRefOid`: the full tier's second read is recorded in the comments (below)
   - Review tier is based on changed files, not branch name:
     - docs-only: docs/, specs/, issue templates, and passive README-style docs may merge with green CI and no CHANGES_REQUESTED
     - low-risk: tests/fixtures/examples/generated files may merge with green CI, either review path, or CRITICAL=0 HIGH=0 review checks
     - full: source, guardrail profile, workflow, agent instruction, package, lockfile, and config diffs require both review paths:
       - `/review` (the `review` agent, in the implementing session), and
       - the second read, run by the implementing session (`/second-read`: a fresh read-only session on GLM-5.4) and recorded as a PR comment whose first line is `Head: <sha>`. The newest comment that holds a `Second read (zai-coding-plan/glm-5.4):` line decides, and its `Head:` must be the PR's `headRefOid`: `Second read (zai-coding-plan/glm-5.4): no open P0/P1` passes, `Second read (zai-coding-plan/glm-5.4): open P0/P1: N` fails, and no such comment fails. (`gh pr view` returns the first 100 comments: a longer PR fails closed.)
   - Do not try to approve your own PR. GitHub rejects self-approval; record review evidence as a comment or external review result instead.
   - For AI agent instrumentation or metric changes, verify the guardrail instrumentation quality gate: source-level hooks only, no global monkey patches, traceability matrix, integration/smoke test, metric semantics/code path, dependency availability probe, cleanup/finally path, and explicit unavailable reason.

3. If all gates pass:
   - Run `gh pr merge <PR_NUMBER> --merge`
   - Verify the merge succeeded with `gh pr view <PR_NUMBER> --json state`
   - Report: "PR #<N> merged successfully"

4. If any gate fails:
   - List each failing gate with evidence (CI output, review status)
   - Suggest specific remediation for each failure
   - Do NOT attempt to merge

Default scope is the current branch unless $ARGUMENTS specifies a PR number.

$ARGUMENTS

<!-- guardrails:command=ship -->
