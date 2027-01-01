/**
 * `eval-candidate`: the opt-in research lane, admitted 2026-12-26 as the sibling of `cor-local`. A plain `llama-server` on
 * the research node EVO#3 (`evo-x2-3`) binds 127.0.0.1:18090 and serves one candidate model at a time; the Mac reaches it
 * through an ssh tunnel that the user or the driver opens, so the lane's base URL is loopback. Self-hosted, no
 * model-vendor egress, selected with `--model eval-candidate/<id>`, and it changes no default model.
 *
 * This file pins the lane itself, the way google-provider-lane.test.ts pins google. What names every provider together
 * (both `policies`, the declared block, both whitelists, `paid`, PAID_PROVIDERS, the README list) is read by
 * provider-admission.test.ts; the whitelist, the AGENTS.md id list and the preview()/free() truth table by
 * model-whitelist.test.ts; the launcher's defaults by eval-candidate-bin-defaults.test.ts.
 *
 * Run: bun test packages/guardrails/profile/src/eval-candidate-lane.test.ts
 */
import { describe, expect, test } from "bun:test"
import managed from "../../managed/opencode.json"
import managedPolicy from "../../managed/model-policy.json"
import profile from "../opencode.json"
import profilePolicy from "../model-policy.json"
import { denied } from "../../bin/hidden-providers.js"

const copies = [
  ["managed", managed, managedPolicy],
  ["profile", profile, profilePolicy],
] as const

// The declaration's own order: the first thirteen ids get the server's 131072 slot, the six large ones 65536.
const slot131072 = [
  "qwen3-8b",
  "mistral-small-3.2-24b",
  "muse-glimmer-1.5-30b",
  "qwen3.8-27b",
  "gemma4-31b-it",
  "ornith-1.5-35b-a3b",
  "qwen3.6-35b-a3b",
  "qwen4-35b-a3b",
  "inkling-2-mini-abliterated",
  "gemma4-26b-a4b-unc",
  "qwen3.8-27b-unc",
  "muse-glimmer-1.5-30b-unc",
  "flint-40b-a2.5b-abliterated",
] as const
const slot65536 = [
  "nemochonk-nano-95b-a7b-unc",
  "nemochonk-nano-95b-a7b-base",
  "ornith-1.5-122b",
  "qwen3.8-flash-next-unc",
  "qwen3.8-flash-next-r3c",
  "agent-venus-125ba6b",
] as const
// Sorted, the order both copies hold the ids in (what scripts/sync-model-whitelist.py --apply writes).
const ids = [...slot131072, ...slot65536].sort()
const slot = new Map<string, number>([
  ...slot131072.map((id) => [id, 131072] as const),
  ...slot65536.map((id) => [id, 65536] as const),
])

// The server's slot for one of the lane's ids; any other id is a mistake in this file and stops it.
const slotOf = (id: string) => {
  const context = slot.get(id)
  if (context === undefined) throw new Error(`${id} is not one of the lane's ids`)
  return context
}

// Which models reason. Declared `reasoning: true` for the same weights on the EVO#1 router (ai-cluster
// config/llama-router/evo1-router.yaml) or `thinking: true` in its model catalog: qwen3.6-35b-a3b, qwen3.8-27b and
// qwen3.8-27b-unc, gemma4-26b-a4b-unc, qwen4-35b-a3b, ornith-1.5-35b-a3b and inkling-2-mini-abliterated. Inferred from
// the architecture and the id family: qwen3-8b (qwen3), gemma4-31b-it (gemma4), qwen3.8-flash-next-unc and -r3c (the
// qwen3.8-flash-next arch, reasoning on EVO#1), ornith-1.5-122b (qwen35moe, the shape of ornith-1.5-35b-a3b), and by
// default the two archs no declaration describes yet, muse-glimmer and nemochonk. Not reasoning: mistral-small-3.2-24b
// is the Instruct-2506 build (arch `llama`), and flint runs with a reasoning budget of 0, so the router declares it false.
const nonReasoning = new Set(["mistral-small-3.2-24b", "flint-40b-a2.5b-abliterated"])
const reasoning = (id: string) => !nonReasoning.has(id)

describe("eval-candidate (EVO#3 research lane)", () => {
  for (const [name, config, policy] of copies) {
    test(`${name}: provider.use allows eval-candidate after the catch-all deny, and only that allow admits it`, () => {
      const rules = (config.policies ?? []).filter((rule) => rule.action === "provider.use")
      expect(rules[0]).toEqual({ action: "provider.use", resource: "*", effect: "deny" })
      expect(rules.filter((rule) => rule.resource === "eval-candidate")).toEqual([
        { action: "provider.use", resource: "eval-candidate", effect: "allow" },
      ])
      // The decision the launcher reads from the same document (the last rule naming the provider); upstream's own engine
      // on these rules is exercised for every allowed provider, this one included, by provider-admission.test.ts.
      expect(denied(rules, "eval-candidate")).toBe(false)
      // The negative: without its own allow rule the lane is hidden by the catch-all deny, whatever key is set.
      const without = rules.filter((rule) => rule.resource !== "eval-candidate")
      expect(denied(without, "eval-candidate")).toBe(true)
    })

    test(`${name}: the block reaches the loopback end of the tunnel through {env:...} substitutions`, () => {
      const provider = config.providers["eval-candidate"]
      expect(provider.name).toBe("Eval candidate (EVO3 research node)")
      expect(provider.package).toBe("@opencode/ai/providers/openai-compatible")
      expect(provider.settings).toEqual({
        baseURL: "{env:EVAL_CANDIDATE_BASE_URL}",
        apiKey: "{env:EVAL_CANDIDATE_API_KEY}",
        headerTimeout: 900000,
        timeout: false,
        chunkTimeout: 120000,
        provider: "eval-candidate",
      })
    })

    test(`${name}: the model set and the whitelist are exactly the 19 ids`, () => {
      expect(Object.keys(config.providers["eval-candidate"].models).sort()).toEqual(ids)
      expect(policy.provider["eval-candidate"].whitelist).toEqual(ids)
    })

    for (const id of ids) {
      test(`${name}: ${id} gets the server's slot as limit.context and 16384 as limit.output`, () => {
        const limit = config.providers["eval-candidate"].models[id].limit
        expect(limit).toEqual({ context: slotOf(id), output: 16384 })
        // The 31700-token compaction that looped in a 32768 window (cor-local-context.test.ts) keeps its output headroom.
        expect(limit.context - 31_700).toBeGreaterThanOrEqual(limit.output)
      })

      test(`${name}: ${id} advertises reasoning exactly when the model reasons`, () => {
        const model = config.providers["eval-candidate"].models[id]
        if (reasoning(id)) {
          // One choice list for the whole lane: OpenCode forwards the selected variant across model switches.
          expect(model.capabilities).toEqual({
            tools: true,
            reasoning: { supported: true, effort: ["low", "medium", "xhigh"] },
          })
          expect("compatibility" in model ? model.compatibility : undefined).toEqual({
            reasoningField: "reasoning_content",
          })
        } else {
          expect(model.capabilities).toEqual({ tools: true })
          expect("compatibility" in model ? model.compatibility : undefined).toBeUndefined()
        }
      })
    }
  }

  test("both copies carry the same block, and no id offers a high effort", () => {
    expect(profile.providers["eval-candidate"]).toEqual(managed.providers["eval-candidate"])
    for (const model of Object.values(managed.providers["eval-candidate"].models)) {
      const effort = "reasoning" in model.capabilities ? model.capabilities.reasoning.effort : []
      expect(effort).not.toContain("high")
    }
  })
})
