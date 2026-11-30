---
description: Run the second-opinion read on GLM-5.4 and record it as a PR comment.
agent: implement
---

Run the second-opinion read for the current PR, after `/review` and before `/ship`.

1. Collect what the reader cannot produce itself. It runs no test and no probe (its permission block allows read-only `git` and `gh` queries only), so gather: the diff range (`git merge-base origin/<default-branch> HEAD` to `HEAD`), the test summary line, the raw output of every probe or mutation run that a claim of the PR rests on, and the PR's number (`gh pr list --head $(git branch --show-current)`).
2. Write the prompt to a file outside the worktree (the answer, the head file and the body file of the next steps stay there too). It names the worktree and the diff range, says what the change guards, lists the evidence (file paths the reader can open, or the raw output pasted in), and carries the output contract below.
3. From the PR worktree, after the push, record the head in a file (each shell call is a fresh shell) and run the reader:

   ```bash
   git rev-parse HEAD > <head-file>
   opencode2 run --agent review --model zai-coding-plan/glm-5.4 "$(cat <prompt-file>)" > <answer-file>
   ```

   Post the answer only when the reader's command exited 0.

4. Prepend the head and post the answer verbatim as a PR comment:

   ```bash
   [ "$(git rev-parse HEAD)" = "$(cat <head-file>)" ] && printf 'Head: %s\n' "$(cat <head-file>)" | cat - <answer-file> > <body-file> && gh pr comment <PR_NUMBER> --body-file <body-file>
   ```

   When the head moved, the command sends nothing: the tree changed under the read, so start again from step 1. `/ship` takes the newest comment that holds a `Second read (zai-coding-plan/glm-5.4):` line, requires the last `Head: <sha>` line in it to be the PR's head, and passes only on `Second read (zai-coding-plan/glm-5.4): no open P0/P1`.
5. Answer every item under `Questions for the implementer` with a measurement, fix what the table finds, and run this again from step 1 when the diff changed.

The reader's output contract (put it in the prompt):

- A table with one row per finding: severity (P0 breaks the change's main guarantee, loses data, or opens a security hole / P1 a real regression / P2 a bug with a concrete command / P3 quality; the prompt may define P0 for this PR), the file:line or command, what the code does, what the evidence shows, a suggested fix.
- One line per checked category: the count of findings, or `no finding`.
- `Questions for the implementer`: claims the evidence cannot settle, each with the probe that would.
- The last two lines: `Second read (zai-coding-plan/glm-5.4): no open P0/P1`, or `Second read (zai-coding-plan/glm-5.4): open P0/P1: N`, then `Status: partial`.

A second read by the same model family is a fresh context, not an independent vendor: the proof of a fix stays with the tests that fail without it.

$ARGUMENTS
