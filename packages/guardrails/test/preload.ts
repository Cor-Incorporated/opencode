// The plugin records what it wrote to state.json under the XDG state dir (profile/src/guardrail-integrity.ts,
// opencode#354). The tests create a project per case under the OS temp dir: keep their records out of the
// developer's real state dir, where every run would leave a new one behind.
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

process.env.XDG_STATE_HOME = mkdtempSync(path.join(tmpdir(), "guardrails-state-"))
