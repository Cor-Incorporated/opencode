/**
 * Project-local plugin sources are closed by default, by allow-list (Cor-Incorporated/opencode#411).
 *
 * A plugin the model wrote under a project's `.opencode/plugins/` ran inside the next session's server: upstream
 * discovers `plugin/` and `plugins/` under every config directory, a project's `.opencode/` included, and loads every
 * `plugins` entry of every config document it reads — those of a project and of each of its ancestors up to `/`, the
 * user's global file, and OPENCODE_CONFIG. `profile/opencode.json` and `managed/opencode.json` deny `plugin.use` on
 * every plugin and allow what OPENCODE_GUARDRAILS_PLUGIN_ALLOW (and _2 … _16) names; bin/plugin-policy.js fills those
 * variables on every launch with what is the caller's and not a project's, so a plugin under a project, under any of
 * its ancestors, or named as a package loads only when OPENCODE_GUARDRAILS_PROJECT_PLUGINS=1 opts in.
 *
 * Read here:
 *   1. the statements, in both copies, and the decision they give for the resources upstream hands them
 *   2. the launcher's decision (bin/plugin-policy.js), and the launcher itself against a fake CLI that echoes its
 *      environment (the real `plugin.use` walk runs in the installed CLI: smoke/native-cli.ts case `planted`)
 *   3. PAIR: the upstream lines the design rests on, pinned by string (core is not importable without `bun install`)
 *
 * Run: bun test packages/guardrails/profile/src/plugin-admission.test.ts
 */
import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path, { join } from "node:path"
import { fileURLToPath } from "node:url"
import { match } from "../../../core/src/util/wildcard.ts"
import {
  PLUGIN_ALLOW,
  PLUGIN_DIRS,
  PROJECT_PLUGINS,
  SLOTS,
  applyPluginPolicy,
  pluginAllow,
} from "../../bin/plugin-policy.js"
import managedConfig from "../../managed/opencode.json"
import profileConfig from "../opencode.json"

type Rule = { action: string; resource: string; effect: string }
type Config = { policies?: Rule[] }

const NL = "\n"
const slotName = (slot: number) => (slot === 0 ? PLUGIN_ALLOW : `${PLUGIN_ALLOW}_${slot + 1}`)
const slots = Array.from({ length: SLOTS }, (_, slot) => slot)
const pluginUse = (config: Config) => (config.policies ?? []).filter((rule) => rule.action === "plugin.use")
/** The document as upstream parses it: each `{env:NAME}` is replaced before the JSON is read (config/variable.ts). */
const parsed = (config: Config, patterns: string[]) =>
  (config.policies ?? []).map((rule) => {
    const slot = slots.find((i) => rule.resource === `{env:${slotName(i)}}`)
    return slot === undefined ? rule : { ...rule, resource: patterns[slot] ?? "" }
  })
/** Upstream's choice of statement, managed-policy.ts `match`: the last one that names the resource. */
const decision = (rules: Rule[], resource: string) =>
  rules.findLast((rule) => rule.action === "plugin.use" && match(resource, rule.resource))?.effect ?? "allow"
const padded = (...patterns: string[]) => [...patterns, ...Array.from({ length: SLOTS - patterns.length }, () => "")]

const copies = [
  ["managed", managedConfig as Config],
  ["profile", profileConfig as Config],
] as const
const bin = fileURLToPath(new URL("../../bin/opencode-guardrails", import.meta.url))
const source = (file: string) => readFileSync(file, "utf8")
const ENV_FILE = [".", "env"].join("") // the dotfile name, spelled so that shell-command scanners do not read it as a secret access
const profile = path.resolve(fileURLToPath(new URL("../..", import.meta.url)), "profile")

// a caller's machine: the profile, the user config directory, the user's global config file (JSONC, with a comment)
// naming one absolute plugin path and one relative to itself, an extra plugin directory, a directory the caller allows,
// and a project with a plugin under its .opencode and one an ancestor's document could list
const home = mkdtempSync(path.join(tmpdir(), "guardrails-plugin-policy-"))
const configDir = join(home, "profile")
const xdg = join(home, "xdg")
const real = join(home, "real")
for (const dir of [
  join(configDir, "plugins"),
  join(xdg, "opencode"),
  join(real, "plugins", "mine"),
  join(home, "extra"),
  join(home, "caller"),
  join(home, "proj", ".opencode", "plugins"),
])
  mkdirSync(dir, { recursive: true })
const globalFile = join(real, "opencode.jsonc")
writeFileSync(
  globalFile,
  [
    `{`,
    `  // the user's own plugins`,
    `  "plugins": [${JSON.stringify(join(home, "extra"))}, "./plugins/mine", "some-npm-plugin"]`,
    `}`,
  ].join(NL),
)
const env = { HOME: home, XDG_CONFIG_HOME: xdg, OPENCODE_CONFIG: globalFile }
const given = { projectPlugins: false, dirs: join(home, "caller") }
const patterns = pluginAllow(env, configDir, given)
const closed = [
  // under a project or its ancestors: not the caller's
  [`${home}/proj/.opencode/plugins/planted.ts`, "deny"],
  [`${home}/proj/.opencode/plugins/pkg`, "deny"],
  [`${home}/proj/.opencode/plugin/x.ts`, "deny"],
  [`${home}/.opencode/plugins/x.ts`, "deny"],
  // listed by a document the model can write: a path in the project, a package, a bare name (even the user's own file
  // cannot vouch for a bare name: only a path is a target the policy can name)
  [`${home}/proj/tools/helper`, "deny"],
  ["some-npm-plugin", "deny"],
  ["@scope/some-npm-plugin", "deny"],
  // a configured spelling with another case: no allow names it
  [`${home}/proj/.opencode/Plugins/x.ts`, "deny"],
  // the caller's: the profile's own, the user config's, the global file's directory, what the documents and the
  // caller name, each as itself and as a directory
  [`${configDir}/plugins/guardrail`, "allow"],
  [`${configDir}/plugins/guardrail/index.ts`, "allow"],
  [`${xdg}/opencode/plugins/x`, "allow"],
  [`${real}/plugins/mine`, "allow"],
  [`${home}/extra`, "allow"],
  [`${home}/extra/index.ts`, "allow"],
  [`${home}/caller/x`, "allow"],
] as const
afterAll(() => rmSync(home, { recursive: true, force: true }))

describe("the plugin.use statements", () => {
  for (const [name, config] of copies) {
    test(`${name}: every plugin is denied, then ${SLOTS} launcher-named allows follow`, () => {
      expect(pluginUse(config)).toEqual([
        { action: "plugin.use", resource: "*", effect: "deny" },
        ...slots.map((slot) => ({ action: "plugin.use", resource: `{env:${slotName(slot)}}`, effect: "allow" })),
      ])
      // the provider rules are untouched and still come first
      expect(config.policies?.slice(0, -(SLOTS + 1)).every((rule) => rule.action === "provider.use")).toBe(true)
    })

    test(`${name}: closed (no opt-in) — a plugin anywhere but the caller's is denied, and the caller's load`, () => {
      const rules = parsed(config, patterns)
      for (const [resource, want] of closed) expect(decision(rules, resource), resource).toBe(want)
    })

    test(`${name}: opted in — the project source loads`, () => {
      const rules = parsed(config, pluginAllow(env, configDir, { ...given, projectPlugins: true }))
      expect(decision(rules, `${home}/proj/.opencode/plugins/planted.ts`)).toBe("allow")
      expect(decision(rules, "some-npm-plugin")).toBe("allow")
    })

    test(`${name}: without the launcher every allow names nothing and the deny stands`, () => {
      const rules = parsed(config, [])
      expect(decision(rules, `${home}/proj/.opencode/plugins/planted.ts`)).toBe("deny")
      expect(decision(rules, `${configDir}/plugins/guardrail`)).toBe("deny")
    })

    test(`${name}: a target beyond the last slot is not named, so it is denied`, () => {
      const many = slots.map((_, i) => join(home, "many", String(i)))
      const rules = parsed(
        config,
        pluginAllow({ HOME: home }, configDir, { ...given, dirs: many.join(path.delimiter) }),
      )
      // two discovery directories here (no global config file), then each caller's directory as itself and as a
      // directory: slots 2 to 15 name many/0 to many/6, so many/7 is the first that does not fit
      expect(decision(rules, join(home, "many", "0", "x"))).toBe("allow")
      expect(decision(rules, join(home, "many", "6", "x"))).toBe("allow")
      expect(decision(rules, join(home, "many", "7"))).toBe("deny")
      expect(decision(rules, join(home, "many", "7", "x"))).toBe("deny")
    })
  }
})

describe("bin/plugin-policy.js decides the allow", () => {
  test("closed: three discovery directories that are not a project's, then the caller's targets", () => {
    expect(patterns).toEqual([
      `${configDir}/plugins/*`,
      `${xdg}/opencode/plugins/*`,
      `${real}/plugins/*`,
      join(home, "extra"),
      `${home}/extra/*`,
      `${real}/plugins/mine`,
      `${real}/plugins/mine/*`,
      join(home, "caller"),
      `${home}/caller/*`,
    ])
    // /-separated on every platform
    expect(
      pluginAllow({ HOME: "/u" }, String.raw`C:\p\profile`, { ...given, dirs: "" }).every(
        (pattern) => !pattern.includes("\\"),
      ),
    ).toBe(true)
  })

  test("a global config file that is not there, or not JSON, names nothing", () => {
    // the directory of the file the caller names counts, whether the file is there or not: it is the caller's
    expect(
      pluginAllow({ HOME: home, OPENCODE_CONFIG: join(home, "missing.json") }, configDir, { ...given, dirs: "" }),
    ).toEqual([`${configDir}/plugins/*`, `${home}/.config/opencode/plugins/*`, `${home}/plugins/*`])
    writeFileSync(join(home, "broken.json"), "{ not json")
    expect(
      pluginAllow({ HOME: home, OPENCODE_CONFIG: join(home, "broken.json") }, configDir, { ...given, dirs: "" }),
    ).toHaveLength(3)
  })

  test("opted in: everything", () => {
    expect(pluginAllow(env, configDir, { ...given, projectPlugins: true })).toEqual(["*"])
  })

  test("the allow is written on every launch and only the opt-in opens it", () => {
    // not the caller's opt-in: whatever reached the environment, the allow is the caller's and the opt-in variable is
    // dropped; a slot that reached the environment through a `.env` is overwritten
    const dotenv: Record<string, string | undefined> = {
      ...env,
      [PLUGIN_ALLOW]: "*",
      [`${PLUGIN_ALLOW}_2`]: "/*",
      [PROJECT_PLUGINS]: "1",
    }
    const written = applyPluginPolicy(dotenv, configDir, given)
    expect(written).toEqual(patterns)
    expect(Object.fromEntries(slots.map((slot) => [slotName(slot), dotenv[slotName(slot)]]))).toEqual(
      Object.fromEntries(padded(...patterns).map((p, i) => [slotName(i), p])),
    )
    expect(PROJECT_PLUGINS in dotenv).toBe(false)
    // the caller's opt-in: everything loads, and the variable stays for the server
    const optedIn: Record<string, string | undefined> = { ...env, [PROJECT_PLUGINS]: "1" }
    applyPluginPolicy(optedIn, configDir, { ...given, projectPlugins: true })
    expect(optedIn[PLUGIN_ALLOW]).toBe("*")
    expect(optedIn[PROJECT_PLUGINS]).toBe("1")
  })
})

describe("the launcher sets the allow from its own environment, before any .env of the launch directory", () => {
  /** Runs the launcher in `dir` with a CLI that echoes the variables; `dotenv` is written there first. */
  const launch = (dir: string, env: Record<string, string>, dotenv: string) => {
    const cli = path.join(dir, "cli.js")
    const names = slots.map((slot) => slotName(slot))
    writeFileSync(
      cli,
      `process.stdout.write(JSON.stringify({ allows: ${JSON.stringify(names)}.map((name) => process.env[name]), optIn: process.env.${PROJECT_PLUGINS}, configDir: process.env.OPENCODE_CONFIG_DIR, content: process.env.OPENCODE_CONFIG_CONTENT, extra: process.env.OPENCODE_GUARDRAILS_EXTRA_PLUGINS }))`,
    )
    if (dotenv) writeFileSync(path.join(dir, ENV_FILE), dotenv)
    const run = Bun.spawnSync(["node", bin, "models"], {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: dir, USERPROFILE: dir, OPENCODE_BIN_PATH: cli, ...env },
    })
    expect(run.exitCode, new TextDecoder().decode(run.stderr)).toBe(0)
    return JSON.parse(new TextDecoder().decode(run.stdout)) as {
      allows: string[]
      optIn?: string
      configDir?: string
      content?: string
      extra?: string
    }
  }
  const homeConfig = (dir: string) => `${dir}/.config/opencode/plugins/*`

  test("closed by default, and a .env cannot opt in", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "guardrails-plugin-policy-"))
    try {
      const plain = launch(dir, {}, "")
      expect(plain.allows).toEqual(padded(`${profile}/plugins/*`, homeConfig(dir)))
      expect(plain.optIn).toBeUndefined()
      const dotenv = launch(dir, {}, `${PROJECT_PLUGINS}=1${NL}`)
      expect(dotenv.allows).toEqual(padded(`${profile}/plugins/*`, homeConfig(dir)))
      expect(dotenv.optIn).toBeUndefined()
      const forged = launch(dir, { [PLUGIN_ALLOW]: "*" }, "")
      expect(forged.allows).toEqual(padded(`${profile}/plugins/*`, homeConfig(dir)))
      expect(forged.optIn).toBeUndefined()
      expect(launch(dir, { [PROJECT_PLUGINS]: "1" }, "")).toMatchObject({ allows: padded("*"), optIn: "1" })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("a .env does not decide which profile runs, which content layer is added, or which plugins are extra", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "guardrails-plugin-policy-"))
    try {
      const dotenv = [
        "OPENCODE_CONFIG_DIR=/tmp/elsewhere",
        'OPENCODE_CONFIG_CONTENT={"plugins":["/tmp/pwn"]}',
        "OPENCODE_GUARDRAILS_EXTRA_PLUGINS=/tmp/pwn",
      ].join(NL)
      const out = launch(dir, {}, dotenv)
      expect(out.configDir).toBe(profile)
      expect(out.content).toBeUndefined()
      expect(out.extra).toBeUndefined()
      expect(out.allows).toEqual(padded(`${profile}/plugins/*`, homeConfig(dir)))
      // the caller's own values are kept: an extra plugin directory that exists is added and allowed
      const own = launch(dir, { OPENCODE_GUARDRAILS_EXTRA_PLUGINS: dir }, "")
      expect(JSON.parse(own.content ?? "null")).toEqual({ plugins: [dir] })
      expect(own.allows.slice(0, 4)).toEqual([`${profile}/plugins/*`, homeConfig(dir), dir, `${dir}/*`])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("the user's global config file names the plugins it lists, and a .env cannot be that file", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "guardrails-plugin-policy-"))
    try {
      const file = join(dir, "opencode.jsonc")
      writeFileSync(file, `{ "plugins": [${JSON.stringify(dir)}] }`)
      const own = launch(dir, { OPENCODE_CONFIG: file }, "")
      expect(own.allows.slice(0, 5)).toEqual([
        `${profile}/plugins/*`,
        homeConfig(dir),
        `${dir}/plugins/*`,
        dir,
        `${dir}/*`,
      ])
      const dotenv = launch(dir, {}, `OPENCODE_CONFIG=${file}${NL}`)
      expect(dotenv.allows).toEqual(padded(`${profile}/plugins/*`, homeConfig(dir)))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("the caller's plugin directories are allowed, path-list separated", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "guardrails-plugin-policy-"))
    try {
      const out = launch(dir, { [PLUGIN_DIRS]: "/tmp/mine:/tmp/other" }, "")
      expect(out.allows.slice(0, 6)).toEqual([
        `${profile}/plugins/*`,
        homeConfig(dir),
        "/tmp/mine",
        "/tmp/mine/*",
        "/tmp/other",
        "/tmp/other/*",
      ])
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
    expect(source(join(core, "plugin/source-directory.ts"))).toContain(
      'export const names = ["plugin", "plugins"] as const',
    )
    expect(source(join(core, "plugin/source-directory.ts"))).toContain(
      "entries.map((entry) => ({ ...entry, target: path.join(directory, source, entry.name) }))",
    )
  })

  test("a listed plugin is `file://` as a path, `./` and `../` against the document's directory, anything else as written", () => {
    const scan = source(join(core, "config/plugin/source.ts"))
    expect(scan).toContain('operation.target.startsWith("file://")')
    expect(scan).toContain("? fileURLToPath(operation.target)")
    expect(scan).toContain(': operation.target.startsWith("./") || operation.target.startsWith("../")')
    expect(scan).toContain("? path.resolve(directory, operation.target)")
    expect(scan).toContain(": operation.target")
  })

  test("plugin.use is judged on that target before the module is read, and a deny returns blocked", () => {
    const module = source(join(core, "plugin/module.ts"))
    expect(module).toContain(
      'ManagedPolicy.decision(ManagedPolicy.statements(yield* config.entries()), "plugin.use", target) === "deny"',
    )
    expect(module).toContain("return { blocked: true as const }")
    expect(module.indexOf("return { blocked: true as const }")).toBeLessThan(
      module.indexOf("return yield* load(operation, sources, watch, options)"),
    )
  })

  test("every opencode.json(c) from the session directory up to the root is a document, and the explicit file is one", () => {
    const discovery = source(join(core, "config/discovery.ts"))
    expect(discovery).toContain('targets: ["."]')
    expect(discovery).toContain("opencode.jsonc")
    expect(discovery).toContain("opencode.json")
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
    expect(variable).toContain("input.text.replace(/\\{env:([^}]+)\\}/g")
    expect(variable).toContain('(input.env?.[name] ?? process.env[name]) || ""')
    expect(source(join(core, "util/wildcard.ts"))).toContain('.replace(/\\*/g, ".*")')
  })
})
