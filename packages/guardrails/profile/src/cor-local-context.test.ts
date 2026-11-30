/**
 * Flash-Next's client window must match the server slot (131072), not a 4-way split (32768).
 *
 * When the resident ran --ctx-size 131072 --parallel 4 (n_ctx_slot = 32768), a 31700-token
 * compaction left ~1068 tokens of output headroom and terminated with finish=length.
 * Switching the resident to --parallel 1 keeps the same KV (131072) and gives one request
 * the full 131072 window while output remains 16384 (131072 - 31700 >= 16384).
 *
 * Run: bun test ./profile/src/cor-local-context.test.ts
 */
import { expect, test } from "bun:test"
import managed from "../../managed/opencode.json"
import profile from "../opencode.json"

const measuredCompactionInput = 31_700
const fullWindowIds = [
  "flint-40b-a2.5b-abliterated",
  "gemma4-26b-a4b-unc",
  "qwen3.8-27b-unc",
  "qwen3.8-flash-next",
] as const

test("both cor-local copies give flash-next and the 131k ids a 131072 window and 16384 output", () => {
  for (const config of [managed, profile]) {
    const provider = config.providers["cor-local"]
    expect(provider.name).toBe("Cor local (EVO-X2 router)")
    for (const id of fullWindowIds) {
      const limit = provider.models[id].limit
      expect(limit).toEqual({ context: 131072, output: 16384 })
      expect(limit.context - measuredCompactionInput).toBeGreaterThanOrEqual(limit.output)
    }
  }
})
