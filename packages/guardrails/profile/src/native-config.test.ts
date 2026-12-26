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

  // Upstream's `cd` tool stores a session cwd that core resolves every bare path against while the `machines` flag
  // is on (the default in local and dev builds), and under the same flag a machine-prefixed path names a file the
  // guardrail reads as a plain file name. The plugin cannot follow either and judges a path at the session's
  // Location, so a path could reach the plugin-owned `.opencode/guardrails` state unjudged (2026-11-28 reviews of
  // the upstream sync). Both profiles deny the tool and switch the flag off; the launcher also sets `-machines` in
  // OPENCODE_FLAGS, which a project config cannot shadow (machines-flag.test.ts). A denied tool is not offered to the
  // model at all (measured on the 2.4.1 CLI: it reports that no cd tool exists).
  for (const [name, config] of Object.entries({ managed, profile })) {
    test(`${name}: the cd tool is denied and the machines and opencode_api flags are off`, () => {
      const typed = config as { permission: Record<string, unknown>; experimental: Record<string, unknown> }
      expect(typed.permission.cd).toBe("deny")
      expect(typed.experimental.machines).toBe(false)
      expect(typed.experimental.opencode_api).toBe(false)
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
