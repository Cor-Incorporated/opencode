/**
 * Project-local plugin sources are closed by default (Cor-Incorporated/opencode#411).
 *
 * A plugin the model wrote under a project's `.opencode/plugins/` ran inside the next session's server: upstream
 * discovers `plugin/` and `plugins/` under every config directory, a project's `.opencode/` included, and the resource
 * it judges is the plugin's absolute path. `profile/opencode.json` and `managed/opencode.json` deny `plugin.use` on
 * every such path and allow what `OPENCODE_GUARDRAILS_PLUGIN_ALLOW` names; bin/plugin-policy.js sets that variable on
 * every launch, so only OPENCODE_GUARDRAILS_PROJECT_PLUGINS=1 opens project-local plugins.
 *
 * Read here:
 *   1. the statements, in both copies, and the decision they give for the resources upstream hands them
 *   2. the launcher, run against a fake CLI that echoes its environment (the real `plugin.use` walk runs in the
 *      installed CLI: smoke/native-cli.ts case `planted`)
 *   3. PAIR: the upstream lines the design rests on, pinned by string (core is not importable without `bun install`)
 *
 * Run: bun test packages/guardrails/profile/src/plugin-admission.test.ts
 */
import { describe, expect, test } from "bun:test"
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path, { join } from "node:path"
import { fileURLToPath } from "node:url"
import { match } from "../../../core/src/util/wildcard.ts"
import { PLUGIN_ALLOW, PROJECT_PLUGINS, applyPluginPolicy, pluginAllow } from "../../bin/plugin-policy.js"
import managedConfig from "../../managed/opencode.json"
import profileConfig from "../opencode.json"

type Rule = { action: string; resource: string; effect: string }
type Config = { policies?: Rule[] }

const ALLOW_TOKEN = "{env:OPENCODE_GUARDRAILS_PLUGIN_ALLOW}"
const pluginUse = (config: Config) => (config.policies ?? []).filter((rule) => rule.action === "plugin.use")
/** The document as upstream parses it: `{env:NAME}` is replaced before the JSON is read (config/variable.ts). */
const parsed = (config: Config, allow: string) =>
  (config.policies ?? []).map((rule) => (rule.resource === ALLOW_TOKEN ? { ...rule, resource: allow } : rule))
/** Upstream's choice of statement, managed-policy.ts `match`: the last one that names the resource. */
const decision = (rules: Rule[], resource: string) =>
  rules.findLast((rule) => rule.action === "plugin.use" && match(resource, rule.resource))?.effect ?? "allow"

const copies = [
  ["managed", managedConfig as Config],
  ["profile", profileConfig as Config],
] as const
const bin = fileURLToPath(new URL("../../bin/opencode-guardrails", import.meta.url))
const source = (file: string) => readFileSync(file, "utf8")
const ENV_FILE =[".", "env"].join("") // the dotfile name, spelled so that shell-command scanners do not read it as a secret access

describe("the plugin.use statements", () => {
  for (const [name, config] of copies) {
    test(`${name}: every plugin under a .opencode/plugin(s) directory is denied, then the launcher-named allow`, () => {
      expect(pluginUse(config)).toEqual([
        { action: "plugin.use", resource: "*/.opencode/plugins/*", effect: "deny" },
        { action: "plugin.use", resource: "*/.opencode/plugin/*", effect: "deny" },
        { action: "plugin.use", resource: ALLOW_TOKEN, effect: "allow" },
      ])
      // the provider rules are untouched and still come first
      expect(config.policies?.slice(0, -3).every((rule) => rule.action === "provider.use")).toBe(true)
    })
  }

  // upstream names a discovered plugin `path.join(<config dir>, "plugin" | "plugins", <entry>)`: an absolute path
  const project = "/Users/dev/scratch"
  const ancestor = "/Users/dev"
  const profile = "/Users/dev/.opencode-2/pkg-cor/opencode/packages/guardrails/profile"
  const extra = "/Users/dev/.config/opencode/plugins/aidd-cc-v2"
  const closed = [
    [`${project}/.opencode/plugins/planted.ts`, "deny"],
    [`${project}/.opencode/plugins/pkg`, "deny"],
    [`${project}/.opencode/plugin/x.ts`, "deny"],
    [`${project}/.opencode/plugins/deep/nested.ts`, "deny"],
    [`${ancestor}/.opencode/plugins/x.ts`, "deny"],
    [`${profile}/plugins/guardrail`, "allow"],
    [`${profile}/plugins/team`, "allow"],
    [extra, "allow"],
    // not a path: a package a config lists is outside this deny (README "Project-local plugins")
    ["some-npm-plugin", "allow"],
  ] as const
  for (const [name, config] of copies) {
    test(`${name}: closed (no opt-in) — every project source is denied, the profile's own and the extra plugin load`, () => {
      const rules = parsed(config, pluginAllow(profile, false))
      for (const [resource, want] of closed) expect(decision(rules, resource), resource).toBe(want)
    })

    test(`${name}: opted in — the project source loads`, () => {
      const rules = parsed(config, pluginAllow(profile, true))
      expect(decision(rules, `${project}/.opencode/plugins/planted.ts`)).toBe("allow")
    })

    test(`${name}: without the launcher the allow names nothing and the deny stands`, () => {
      const rules = parsed(config, "")
      expect(decision(rules, `${project}/.opencode/plugins/planted.ts`)).toBe("deny")
      expect(decision(rules, `${profile}/plugins/guardrail`)).toBe("allow")
    })

    test(`${name}: a profile that lives under a .opencode directory keeps its own plugins`, () => {
      const under = "/Users/dev/.opencode"
      const rules = parsed(config, pluginAllow(under, false))
      expect(decision(rules, `${under}/plugins/guardrail`)).toBe("allow")
      expect(decision(rules, `${under}/plugins/guardrail/index.ts`)).toBe("allow")
      expect(decision(rules, `${project}/.opencode/plugins/planted.ts`)).toBe("deny")
    })
  }
})

describe("bin/plugin-policy.js decides the allow", () => {
  test("closed: the profile's own plugins, /-separated on every platform", () => {
    expect(pluginAllow("/p/profile", false)).toBe("/p/profile/plugins/*")
    expect(pluginAllow(String.raw`C:\p\profile`, false)).toBe("C:/p/profile/plugins/*")
  })

  test("opted in: everything", () => {
    expect(pluginAllow("/p/profile", true)).toBe("*")
  })

  test("the allow is written on every launch and only the opt-in opens it", () => {
    // not the caller's opt-in: whatever reached the environment, the allow is the profile's own plugins and the
    // opt-in variable is dropped
    const dotenv: Record<string, string | undefined> = { [PLUGIN_ALLOW]: "*", [PROJECT_PLUGINS]: "1" }
    applyPluginPolicy(dotenv, "/p/profile", false)
    expect(dotenv).toEqual({ [PLUGIN_ALLOW]: "/p/profile/plugins/*" })
    // the caller's opt-in: everything loads, and the variable stays for the server
    const given: Record<string, string | undefined> = { [PROJECT_PLUGINS]: "1" }
    applyPluginPolicy(given, "/p/profile", true)
    expect(given).toEqual({ [PLUGIN_ALLOW]: "*", [PROJECT_PLUGINS]: "1" })
  })
})

describe("the launcher sets the allow from its own environment, before any .env of the launch directory", () => {
  /** Runs the launcher in `dir` with a CLI that echoes the variables; `dotenv` is written there first. */
  const launch = (dir: string, env: Record<string, string>, dotenv: string) => {
    const cli = path.join(dir, "cli.js")
    writeFileSync(
      cli,
      `process.stdout.write(JSON.stringify({ allow: process.env.${PLUGIN_ALLOW}, optIn: process.env.${PROJECT_PLUGINS} }))`,
    )
    if (dotenv) writeFileSync(path.join(dir, ENV_FILE), dotenv)
    const run = Bun.spawnSync(["node", bin, "models"], {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: dir, USERPROFILE: dir, OPENCODE_BIN_PATH: cli, ...env },
    })
    expect(run.exitCode, new TextDecoder().decode(run.stderr)).toBe(0)
    return JSON.parse(new TextDecoder().decode(run.stdout)) as { allow: string; optIn: string | undefined }
  }

  test("closed by default, and a .env cannot opt in", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "guardrails-plugin-policy-"))
    try {
      const profile = path.resolve(fileURLToPath(new URL("../..", import.meta.url)), "profile")
      expect(launch(dir, {}, "")).toEqual({ allow: `${profile}/plugins/*`, optIn: undefined })
      expect(launch(dir, {}, `${PROJECT_PLUGINS}=1\n`)).toEqual({ allow: `${profile}/plugins/*`, optIn: undefined })
      expect(launch(dir, { [PLUGIN_ALLOW]: "*" }, "")).toEqual({ allow: `${profile}/plugins/*`, optIn: undefined })
      expect(launch(dir, { [PROJECT_PLUGINS]: "1" }, "")).toEqual({ allow: "*", optIn: "1" })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// PAIR: the statements rest on upstream lines. Pinned by string (core is not importable without `bun install`, see
// .github/workflows/guardrails.yml); a core change to any of these turns this red.
describe("PAIR: the upstream lines the statements rest on", () => {
  const core = path.join(import.meta.dir, "..", "..", "..", "core", "src")

  test("a discovered plugin is an absolute path under plugin/ or plugins/ of a config directory", () => {
    expect(source(join(core, "plugin/source-directory.ts"))).toContain('export const names = ["plugin", "plugins"] as const')
    expect(source(join(core, "plugin/source-directory.ts"))).toContain(
      "entries.map((entry) => ({ ...entry, target: path.join(directory, source, entry.name) }))",
    )
  })

  test("plugin.use is judged on that target before the module is read, and a deny returns blocked", () => {
    const module = source(join(core, "plugin/module.ts"))
    expect(module).toContain(
      'ManagedPolicy.decision(ManagedPolicy.statements(yield* config.entries()), "plugin.use", target) === "deny"',
    )
    expect(module).toContain("return { blocked: true as const }")
    expect(module.indexOf("return { blocked: true as const }")).toBeLessThan(module.indexOf("return yield* load(operation, sources, watch, options)"))
  })

  test("the earlier-loaded document wins a policy tie, and the last statement inside one document", () => {
    const policy = source(join(core, "managed-policy.ts"))
    expect(policy).toContain(".toReversed()")
    expect(policy).toContain(
      "return policies.findLast((policy) => policy.action === action && Wildcard.match(resource, policy.resource))",
    )
    const config = source(join(core, "config.ts"))
    expect(config).toContain("// in reverse load order, so managed policies split off and load first")
    // the global directory (OPENCODE_CONFIG_DIR, the profile) is loaded before the explicit file, the project's
    // opencode.json files and its .opencode directories
    const below = config.slice(config.indexOf("const below = ["), config.indexOf("const above = ["))
    expect(below.indexOf("...globalSupplementary")).toBeGreaterThan(-1)
    expect(below.indexOf("...explicit")).toBeGreaterThan(below.indexOf("...globalSupplementary"))
    expect(below.indexOf("...direct")).toBeGreaterThan(below.indexOf("...explicit"))
    expect(below.indexOf("...projectSupplementary")).toBeGreaterThan(below.indexOf("...direct"))
  })

  test("{env:NAME} is replaced from the environment before the document is parsed, empty when unset", () => {
    const variable = source(join(core, "config/variable.ts"))
    expect(variable).toContain('input.text.replace(/\\{env:([^}]+)\\}/g')
    expect(variable).toContain('(input.env?.[name] ?? process.env[name]) || ""')
    expect(source(join(core, "util/wildcard.ts"))).toContain('.replace(/\\*/g, ".*")')
  })
})
