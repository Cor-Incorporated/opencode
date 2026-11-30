---
description: Implement a bounded change with the guarded primary agent.
agent: implement
---

Implement the requested change under the guardrail profile.

Requirements:

- keep the scope bounded to the stated goal
- prefer upstream-compatible extension points over core runtime patches
- run the smallest relevant verification before claiming completion
- if review, ship, or handoff gates are needed, use `/review`, `/second-read`, `/ship`, or `/handoff`
- for AI agent instrumentation or metric work, use source-level hooks only, add integration/smoke coverage, and include traceability from acceptance criteria to code paths

$ARGUMENTS

<!-- guardrails:command=implement -->
