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
   - Verify the guardrail review_state (the plugin enforces this at merge time)
   - Review tier is based on changed files, not branch name:
     - docs-only: docs/, specs/, issue templates, and passive README-style docs may merge with green CI and no CHANGES_REQUESTED
     - low-risk: tests/fixtures/examples/generated files may merge with green CI, either review path, or CRITICAL=0 HIGH=0 review checks
     - full: source, guardrail profile, workflow, agent instruction, package, lockfile, and config diffs require both review paths:
       - `/review` (the read-only code-reviewer), and
       - a second-opinion read in a fresh session on GLM-5.4: `opencode2 run --agent review --model zai-coding-plan/glm-5.4 "<prompt>"` (the second reader since 2026-11-30; it replaced Codex CLI), recorded as a PR comment that starts with `Second read (zai-coding-plan/glm-5.4)` and ends with no open P0 or P1. The `review` agent runs no tests or probes (its permission block allows read-only `git` and `gh` queries only), so the prompt carries the diff range and the implementer's probe outputs; a claim that evidence cannot check goes back to the implementer as a question to measure, not a finding.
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
