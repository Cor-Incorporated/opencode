import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { ConfigMarkdown } from "@opencode/core/config/markdown"
import { ConfigNormalize } from "@opencode/core/config/normalize"
import { PermissionPolicy } from "@opencode/core/permission/policy"
import managed from "../../managed/opencode.json"
import profile from "../opencode.json"
import { profileConfig } from "../plugins/guardrail"

describe("packaged review agent permissions", () => {
  const markdown = Bun.file(new URL("../agents/review.md", import.meta.url)).text()

  function reviewPolicy(content: string) {
    const result = ConfigNormalize.normalize({ agent: { review: ConfigMarkdown.parse(content).data } })
    if (result.type !== "normalized") throw new Error("review agent rejected")
    expect(result.diagnostics).toEqual([])
    const rules = result.encoded.agents?.review?.permissions
    if (!rules) throw new Error("review agent has no permission rules")
    return PermissionPolicy.fromRules(rules)
  }

  test.each(["bash", "shell"])("legacy %s key enforces the shell allow-list", async (key) => {
    const policy = reviewPolicy((await markdown).replace(/^  bash:$/m, `  ${key}:`))
    for (const command of ["git diff", "git status", "git show", "git log", "gh pr checks", "gh pr view", "gh pr diff"]) {
      expect(PermissionPolicy.evaluate(policy, "shell", command).effect, command).toBe("allow")
    }
    expect(PermissionPolicy.evaluate(policy, "shell", "gh api repos/example/project").effect).toBe("ask")
    expect(PermissionPolicy.evaluate(policy, "shell", "rm x").effect).toBe("deny")
    expect(PermissionPolicy.evaluate(policy, "shell", "git config --get core.editor").effect).toBe("deny")
  })

  test("denies webfetch", async () => {
    const result = PermissionPolicy.evaluate(reviewPolicy(await markdown), "webfetch", "https://example.test")
    expect(result.effect).toBe("deny")
  })
})

describe("packaged 2.x provider configuration", () => {
  for (const [name, config] of Object.entries({ managed, profile })) {
    test(`${name}: the production normalizer preserves native settings without diagnostics`, () => {
      const result = ConfigNormalize.normalize(config)
      expect(result.type).toBe("normalized")
      if (result.type !== "normalized") throw new Error("profile rejected")
      expect(result.diagnostics).toEqual([])
      expect(result.encoded).toMatchObject({
        model: { providerID: "zai-coding-plan", model: "glm-5.3" },
        providers: {
          "zai-coding-plan": {
            models: {
              "glm-5.2-highspeed": { disabled: true },
              "glm-5.3-highspeed": { disabled: true },
            },
          },
          "cor-local": {
            package: "@opencode/ai/providers/openai-compatible",
            settings: { baseURL: "{env:COR_LOCAL_BASE_URL}", apiKey: "{env:COR_LOCAL_API_KEY}", provider: "cor-local" },
            models: {
              "gemma4-26b-a4b-unc": { capabilities: { reasoning: { supported: true } } },
              "qwen3.6-35b-a3b": { capabilities: { tools: true } },
              "qwen3.8-27b-unc": { capabilities: { reasoning: { supported: true } } },
              "qwen3.8-flash-next": { capabilities: { reasoning: { supported: true } } },
              "qwen4-35b-a3b": { capabilities: { reasoning: { supported: true } } },
            },
          },
          "eval-candidate": {
            package: "@opencode/ai/providers/openai-compatible",
            settings: {
              baseURL: "{env:EVAL_CANDIDATE_BASE_URL}",
              apiKey: "{env:EVAL_CANDIDATE_API_KEY}",
              provider: "eval-candidate",
            },
            models: {
              "qwen3.6-35b-a3b": { capabilities: { reasoning: { supported: true } } },
              "flint-40b-a2.5b-abliterated": { capabilities: { tools: true } },
            },
          },
        },
      })
    })
  }

  // Test what core actually decodes. A removed experimental key can be present in JSON but ignored by core.
  for (const [name, config] of Object.entries({ managed, profile })) {
    test(`${name}: keep paths local and deny signed-in Code Mode API requests`, () => {
      const result = ConfigNormalize.normalize(config)
      if (result.type !== "normalized") throw new Error("profile rejected")
      expect(result.encoded.experimental?.devices).toBe(false)
      const policy = PermissionPolicy.fromRules(result.encoded.permissions ?? [])
      expect(PermissionPolicy.evaluate(policy, "cd", "*").effect).toBe("deny")
      expect(PermissionPolicy.evaluate(policy, "opencode_api", "GET /api/session").effect).toBe("deny")
      expect(PermissionPolicy.evaluate(policy, "opencode_api", "POST /api/session").effect).toBe("deny")
    })
  }

  test("the admission policy loader rejects absent or malformed policies", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "guardrail-policy-"))
    try {
      writeFileSync(path.join(dir, "opencode.json"), JSON.stringify({ providers: { openai: {} } }))
      expect(() => profileConfig(dir)).toThrow()
      writeFileSync(path.join(dir, "model-policy.json"), JSON.stringify({ provider: { openai: { whitelist: [] } } }))
      expect(() => profileConfig(dir)).toThrow(/model policy/)
      writeFileSync(
        path.join(dir, "model-policy.json"),
        JSON.stringify({ provider: { openai: { whitelist: ["gpt-5.3-codex"] } } }),
      )
      expect(profileConfig(dir)).toEqual({ provider: { openai: { whitelist: ["gpt-5.3-codex"] } } })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  for (const [name, provider] of Object.entries({
    "array instead of a provider record": [{ whitelist: ["glm-5.3"] }],
    "missing a natively configured provider": { openai: { whitelist: ["gpt-5.3-codex"] } },
  })) {
    test(`the admission policy loader rejects ${name}`, () => {
      const dir = mkdtempSync(path.join(tmpdir(), "guardrail-policy-coverage-"))
      try {
        writeFileSync(
          path.join(dir, "opencode.json"),
          JSON.stringify({ providers: { openai: {}, "zai-coding-plan": {} } }),
        )
        writeFileSync(path.join(dir, "model-policy.json"), JSON.stringify({ provider }))
        expect(() => profileConfig(dir)).toThrow(/model policy/)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })
  }

  test("coverage follows explicitly configured providers instead of a fixed packaged provider list", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "guardrail-policy-custom-provider-"))
    const provider = {
      openai: { whitelist: ["gpt-5.3-codex"] },
      custom: { whitelist: ["custom-model"] },
    }
    try {
      writeFileSync(path.join(dir, "opencode.json"), JSON.stringify({ providers: { openai: {}, custom: {} } }))
      writeFileSync(path.join(dir, "model-policy.json"), JSON.stringify({ provider }))
      expect(profileConfig(dir)).toEqual({ provider })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
