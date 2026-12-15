/**
 * google: the Gemini API, switched on by `GEMINI_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY` or `GOOGLE_API_KEY`, or by
 * a credential from `opencode auth login`. Admitted on 2026-11-28. Until then a key was set and "Google" never
 * appeared: the profile's `policies` denied every provider it did not name, and no config of the user's can add one
 * (provider-admission.test.ts reads every place a provider is declared; this file pins the google lane itself).
 *
 * Run: bun test packages/guardrails/profile/src/google-provider-lane.test.ts
 */
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { ConfigNormalize } from "@opencode/core/config/normalize"
import { ModelsDev } from "@opencode/core/models-dev"
import { Effect } from "effect"
import managedConfig from "../../managed/opencode.json"
import managedPolicy from "../../managed/model-policy.json"
import profileConfig from "../opencode.json"
import profilePolicy from "../model-policy.json"
import { free, paid, preview } from "./guardrail-patterns"

type Config = { policies?: { action: string; resource: string; effect: string }[]; providers?: Record<string, unknown> }
type Policy = { provider: Record<string, { whitelist: string[] }> }
type Price = { input: number; output: number; cache: { read: number; write: number } }

const copies = [
  ["managed", managedConfig as Config, managedPolicy as Policy],
  ["profile", profileConfig as Config, profilePolicy as Policy],
] as const

// The bundled catalog decoded by upstream's own normalizer: the model ids, types, prices and statuses the 2.x CLI
// offers, speeds included. The assertions read their prices from here instead of repeating them.
const offered = Bun.file(fileURLToPath(new URL("../../../core/src/models-dev/snapshot.txt", import.meta.url)))
  .text()
  .then((text) => Effect.runPromise(ModelsDev.decodeSnapshot(text)))
  .then((snapshots) => {
    const google = snapshots.find((snapshot) => String(snapshot.info.id) === "google")
    return {
      models: (google?.models ?? []).map((model) => ({
        id: String(model.id),
        type: String(model.type),
        status: String(model.status),
        cost: (Array.isArray(model.cost) ? model.cost[0] : model.cost) as Price,
      })),
      environment: [...(google?.environment ?? [])],
    }
  })

describe("google (Gemini API)", () => {
  for (const [name, config, policy] of copies) {
    // Policies evaluate earliest-loaded first and, in one document, last match first: the leading `*` deny keeps every
    // provider the profile does not name out, and the later allow is what lets google through.
    test(`${name}: provider.use allows google after the catch-all deny`, () => {
      const rules = (config.policies ?? []).filter((rule) => rule.action === "provider.use")
      expect(rules[0]).toEqual({ action: "provider.use", resource: "*", effect: "deny" })
      expect(rules.findLast((rule) => rule.resource === "google")?.effect).toBe("allow")
    })

    test(`${name}: google is declared with an empty block, so the request gate has a whitelist for it`, () => {
      // An empty block marks the catalog provider as configured; its models, limits and prices stay the catalog's.
      expect(config.providers?.google).toEqual({})
      expect(policy.provider.google?.whitelist.length).toBeGreaterThan(0)
    })

    // Chat models only: the catalog now also offers `realtime` models (gemini-4-live, 2026-12), a modality the request
    // and media gates have not been assessed for, so sync-model-whitelist.py (TOOL_TYPES) leaves them out on purpose.
    test(`${name}: every Gemini 4 chat model the catalog offers is admitted`, async () => {
      const gemini4 = (await offered).models
        .filter((model) => model.type === "chat")
        .map((model) => model.id)
        .filter((id) => id.startsWith("gemini-4"))
      expect(gemini4.length).toBeGreaterThan(0)
      expect(gemini4.filter((id) => !policy.provider.google?.whitelist.includes(id))).toEqual([])
    })

    test(`${name}: no realtime model of the catalog is admitted`, async () => {
      const realtime = (await offered).models.filter((model) => model.type === "realtime").map((model) => model.id)
      expect(realtime.length).toBeGreaterThan(0)
      expect(realtime.filter((id) => policy.provider.google?.whitelist.includes(id))).toEqual([])
    })

    test(`${name}: the production normalizer keeps the google block without diagnostics`, () => {
      const result = ConfigNormalize.normalize(config)
      expect(result.type).toBe("normalized")
      if (result.type !== "normalized") throw new Error("profile rejected")
      expect(result.diagnostics).toEqual([])
      expect(result.encoded).toMatchObject({ providers: { google: {} } })
    })
  }

  test("google is not in `paid`: only the two zero-cost Gemma models read as a free tier", async () => {
    // `paid` is for lanes whose models report cost 0 while a plan bills them. Here a zero is a free tier, which
    // denyFree is right to stop, and every other chat model carries a price the catalog gives.
    expect(Object.keys(paid)).not.toContain("google")
    const chat = (await offered).models.filter((model) => model.type === "chat")
    const zero = chat.filter((model) => model.cost.input === 0 && model.cost.output === 0)
    expect(zero.map((model) => model.id).sort()).toEqual(["gemma-4-26b-a4b-it", "gemma-4-31b-it"])
    for (const model of chat) {
      expect(free({ providerID: "google", id: model.id, cost: model.cost }), model.id).toBe(zero.includes(model))
    }
    const hydrogen = (await offered).models.find((model) => model.id === "gemini-4-hydrogen")
    expect(hydrogen?.status).toBe("active")
    expect(preview({ id: hydrogen?.id, status: hydrogen?.status })).toBe(false)
  })

  // The launcher names a set Gemini variable that the profile does not act on (bin/hidden-providers.js); the names
  // come from provider-env.json, which must say what the catalog says.
  test("provider-env.json gives google the environment variables the catalog declares", async () => {
    const table = JSON.parse(readFileSync(fileURLToPath(new URL("../../provider-env.json", import.meta.url)), "utf8"))
    expect(table.google).toEqual((await offered).environment)
    expect(table.google).toContain("GEMINI_API_KEY")
  })
})
