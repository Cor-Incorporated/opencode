/**
 * Flash-Next's client window must match the server slot (131072), not a 4-way split (32768).
 *
 * When the resident ran --ctx-size 131072 --parallel 4 (n_ctx_slot = 32768), a 31700-token
 * compaction left ~1068 tokens of output headroom and terminated with finish=length.
 * Switching the resident to --parallel 1 keeps the same KV (131072) and gives one request
 * the full 131072 window while output remains 16384 (131072 - 31700 >= 16384).
 *
 *
 * Inkling on EVO#1 follows the same rule (ai-cluster config/llama-router/evo1-router.yaml: `-c 262144
 * -np 2`, n_ctx_slot = 131072; "client の limit.context はこの値にする", ADR-0023 §3). The profile had 32768
 * from Inkling's own model card (`-c 32768`), which is not the slot the router gives a request.
 *
 * 2026-12-25: the router's set changed on 2026-12-21 (ai-cluster PR #745): flint and inkling left, qwen3.6-35b-a3b
 * and qwen4-35b-a3b joined, all at n_ctx_slot = 131072. Every served id gets the full window.
 *
 * Run: bun test ./profile/src/cor-local-context.test.ts
 */
import { expect, test } from "bun:test"
import managed from "../../managed/opencode.json"
import profile from "../opencode.json"

const measuredCompactionInput = 31_700
const fullWindowIds = [
  "gemma4-26b-a4b-unc",
  "qwen3.6-35b-a3b",
  "qwen3.8-27b-unc",
  "qwen3.8-flash-next",
  "qwen4-35b-a3b",
] as const

test("both cor-local copies give every served id a 131072 window and 16384 output", () => {
  for (const config of [managed, profile]) {
    const provider = config.providers["cor-local"]
    expect(provider.name).toBe("Cor local (EVO-X2 router)")
    expect(Object.keys(provider.models).sort()).toEqual([...fullWindowIds].sort())
    for (const id of fullWindowIds) {
      const limit = provider.models[id].limit
      expect(limit).toEqual({ context: 131072, output: 16384 })
      expect(limit.context - measuredCompactionInput).toBeGreaterThanOrEqual(limit.output)
    }
  }
})
