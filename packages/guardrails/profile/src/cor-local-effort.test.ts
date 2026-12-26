// The profiles advertise shared reasoning choices because OpenCode forwards
// the selected variant as reasoning_effort across model switches.
import { expect, test } from "bun:test"
import managed from "../../managed/opencode.json"
import profile from "../opencode.json"

// 2026-12-25: every served id (ai-cluster PR #745) advertises reasoning; flint (no reasoning) left the router.
const reasoningIds = ["gemma4-26b-a4b-unc", "qwen3.6-35b-a3b", "qwen3.8-27b-unc", "qwen3.8-flash-next", "qwen4-35b-a3b"] as const
const want = ["low", "medium", "xhigh"]

test("both cor-local copies advertise low/medium/xhigh and not high", () => {
  for (const config of [managed, profile]) {
    const provider = config.providers["cor-local"]
    expect(provider.name).toBe("Cor local (EVO-X2 router)")
    const models = provider.models
    expect(Object.keys(models).sort()).toEqual([...reasoningIds].sort())
    for (const id of reasoningIds) {
      const effort = models[id].capabilities.reasoning.effort
      expect(effort).toEqual(want)
      expect(effort).not.toContain("high")
    }
  }
})
