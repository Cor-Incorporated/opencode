/**
 * Provider admission is read from places that must name the same providers:
 *
 *   1. profile/opencode.json   `policies` (provider.use allows behind the catch-all deny) and `providers`
 *   2. managed/opencode.json   the same two
 *   3. model-policy.json       one whitelist per declared provider, in both copies (the request gate)
 *   4. guardrail-patterns.ts   `paid`, and PAID_PROVIDERS in scripts/sync-model-whitelist.py
 *   5. packages/guardrails/README.md, the "### Provider admission" section
 *
 * They moved independently until 2026-11-28. A Gemini key was set and the Google provider never appeared: `policies`
 * hides every provider it does not name (upstream removes a denied provider before anything lists it), and the
 * profile loads before the user's global, project and OPENCODE_CONFIG_CONTENT layers, so no config of the user's can
 * add one. A provider added to one place and missed in another now fails here with the place named.
 */
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { ManagedPolicy } from "@opencode/core/managed-policy"
import managedConfig from "../../managed/opencode.json"
import managedPolicy from "../../managed/model-policy.json"
import profileConfig from "../opencode.json"
import profilePolicy from "../model-policy.json"
import { paid } from "./guardrail-patterns"

type Rule = { action: string; resource: string; effect: string }
type Config = { policies?: Rule[]; providers?: Record<string, unknown> }
type Policy = { provider: Record<string, { whitelist: string[] }> }

const copies = [
  ["managed", managedConfig as Config, managedPolicy as Policy],
  ["profile", profileConfig as Config, profilePolicy as Policy],
] as const
const use = (config: Config) => (config.policies ?? []).filter((rule) => rule.action === "provider.use")
const allowed = (config: Config) =>
  use(config)
    .slice(1)
    .map((rule) => rule.resource)
const declared = (config: Config) => Object.keys(config.providers ?? {})
const sorted = (ids: readonly string[]) => [...ids].sort()
const script = readFileSync(
  fileURLToPath(new URL("../../../../scripts/sync-model-whitelist.py", import.meta.url)),
  "utf8",
)
// A Windows checkout can hand this file over with CRLF; the matches below are written for LF.
const readme = readFileSync(fileURLToPath(new URL("../../README.md", import.meta.url)), "utf8").replaceAll("\r\n", "\n")

describe("provider admission is declared in every place that reads it", () => {
  for (const [name, config] of copies.map(([name, config]) => [name, config] as const)) {
    test(`${name}: the catch-all deny comes first and every later provider.use rule is an exact allow`, () => {
      expect(use(config)[0]).toEqual({ action: "provider.use", resource: "*", effect: "deny" })
      expect(
        use(config)
          .slice(1)
          .every((rule) => rule.effect === "allow" && !/[*?]/.test(rule.resource)),
      ).toBe(true)
    })

    test(`${name}: every allowed provider is declared and every declared provider is allowed`, () => {
      // Declared but not allowed, upstream still removes it; allowed but not declared, the request gate has no
      // whitelist for it and every one of its models passes.
      expect(sorted(allowed(config))).toEqual(sorted(declared(config)))
    })
  }

  test("managed and profile admit and declare the same providers in the same order", () => {
    for (const read of [allowed, declared]) {
      expect(read(profileConfig as Config)).toEqual(read(managedConfig as Config))
    }
  })

  test("the model policy covers exactly the declared providers in both copies", () => {
    expect(sorted(Object.keys(profilePolicy.provider))).toEqual(sorted(declared(profileConfig as Config)))
    expect(sorted(Object.keys(managedPolicy.provider))).toEqual(sorted(declared(managedConfig as Config)))
  })

  test("`paid` and the sync script's PAID_PROVIDERS name exactly the same providers", () => {
    // The script writes `paid` for the providers it lists; a provider in one and not the other is a lane whose
    // zero-cost models get misread as a free tier the next time the catalog adds one.
    const tuple = script.match(/^PAID_PROVIDERS = \((.*)\)$/m)?.[1] ?? ""
    const names = [...tuple.matchAll(/"([^"]+)"/g)].map((m) => m[1])
    expect(names.length).toBeGreaterThan(0)
    expect(sorted(names)).toEqual(sorted(Object.keys(paid)))
    expect(sorted(Object.keys(paid)).filter((id) => !allowed(profileConfig as Config).includes(id))).toEqual([])
  })

  test("upstream's policy engine admits each named provider and denies every other catalog provider", () => {
    const catalog = JSON.parse(
      readFileSync(fileURLToPath(new URL("../../../core/src/models-dev/snapshot.txt", import.meta.url)), "utf8"),
    ) as Record<string, unknown>
    const policies = profileConfig.policies ?? []
    for (const id of allowed(profileConfig as Config)) {
      expect(ManagedPolicy.decision(policies, "provider.use", id), id).toBe("allow")
    }
    for (const id of Object.keys(catalog).filter((id) => !allowed(profileConfig as Config).includes(id))) {
      expect(ManagedPolicy.decision(policies, "provider.use", id), id).toBe("deny")
    }
  })

  // The list is where a person looks first; a provider missing from it reads as not admitted, and one extra reads
  // as admitted. The sentence is compared as a whole, not by looking for each name somewhere in the section.
  test("README lists exactly the admitted providers", () => {
    const section = readme.match(/^### Provider admission\n([\s\S]*?)(?=^#{2,3} )/m)?.[1] ?? ""
    const sentence = section.match(/The admitted providers are ([^.]*\.)/)?.[1] ?? ""
    const listed = [...sentence.matchAll(/`([^`]+)`/g)].map((m) => m[1])
    expect(sorted(listed)).toEqual(sorted(allowed(profileConfig as Config)))
  })
})
