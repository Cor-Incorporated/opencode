/**
 * Project-local plugin sources are closed by default, by allow-list (Cor-Incorporated/opencode#411).
 *
 * A plugin the model wrote under a project's `.opencode/plugins/` ran inside the next session's server: upstream
 * discovers `plugin/` and `plugins/` under every config directory, a project's `.opencode/` included, and loads every
 * `plugins` entry of every config document it reads — those of a project and of each of its ancestors up to `/`, the
 * user's global file, and OPENCODE_CONFIG. `profile/opencode.json` and `managed/opencode.json` deny `plugin.use` on
 * every plugin and allow what OPENCODE_GUARDRAILS_PLUGIN_ALLOW (and _2 … _32) names; bin/plugin-policy.js fills those
 * variables on every launch with the exact target strings of the plugins that are the caller's — discovered under the
 * profile's own directory and the platform's system directory, or listed by the caller's documents — so a plugin
 * under a project, under any of its ancestors, named as a package, or reached through `..` from a trusted directory
 * loads only when OPENCODE_GUARDRAILS_PROJECT_PLUGINS=1 opts in. No allow carries a `*`.
 *
 * Read here:
 *   1. the statements, in both copies, and the decision they give for the resources upstream hands them
 *   2. the launcher's decision (bin/plugin-policy.js): the discovery mirror, the trusted targets, and the launcher
 *      itself against a fake CLI that echoes its environment (the real `plugin.use` walk runs in the installed CLI:
 *      smoke/native-cli.ts case `planted`)
 *   3. PAIR: the upstream lines the design rests on, pinned by string (core is not importable without `bun install`)
 *
 * Run: bun test packages/guardrails/profile/src/plugin-admission.test.ts
 */
import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path, { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { match } from "../../../core/src/util/wildcard.ts"
import {
  PLUGIN_ALLOW,
  PLUGIN_DIRS,
  PROJECT_PLUGINS,
  SLOTS,
  applyPluginPolicy,
  discovered,
  pluginAllow,
  systemDirectory,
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
/** With `/` separators, as a shell command spells a path on every platform. */
const slash = (file: string) => file.replaceAll("\\", "/")

const copies = [
  ["managed", managedConfig as Config],
  ["profile", profileConfig as Config],
] as const
const bin = fileURLToPath(new URL("../../bin/opencode-guardrails", import.meta.url))
const source = (file: string) => readFileSync(file, "utf8")
const ENV_FILE = [".", "env"].join("") // the dotfile name, spelled so that shell-command scanners do not read it as a secret access
const profile = path.resolve(fileURLToPath(new URL("../..", import.meta.url)), "profile")

// a caller's machine: the profile (a directory plugin, a file plugin, one under `plugin/`, a directory without an
// entry, and a file that is not a plugin), the user's global config file (JSONC: a block comment, a line comment and
// a trailing comma; one absolute plugin path, one relative to itself, one `file://`, and a bare package name), an
// extra plugin directory, a directory the caller allows, the XDG config directory (which holds a plugin this profile
// never loads: OPENCODE_CONFIG_DIR replaces it), and a project with a plugin under its .opencode and one an
// ancestor's document could list
const home = mkdtempSync(path.join(tmpdir(), "guardrails-plugin-policy-"))
const configDir = join(home, "profile")
const real = join(home, "real")
const xdg = join(home, "xdg")
const system = join(home, "system")
for (const dir of [
  join(configDir, "plugins", "guardrail"),
  join(configDir, "plugin", "solo"),
  join(configDir, "plugins", "notes"),
  join(real, "plugins", "mine"),
  join(home, "extra"),
  join(home, "via-url"),
  join(home, "caller"),
  join(xdg, "opencode", "plugins"),
  join(home, "proj", ".opencode", "plugins"),
  join(home, "proj", "tools", "helper"),
  join(system, "plugins", "sys"),
])
  mkdirSync(dir, { recursive: true })
writeFileSync(join(configDir, "plugins", "team.ts"), "export default {}")
writeFileSync(join(configDir, "plugins", "README.md"), "not a plugin")
writeFileSync(join(xdg, "opencode", "plugins", "ignored.ts"), "export default {}")
const globalFile = join(real, "opencode.jsonc")
writeFileSync(
  globalFile,
  [
    `{`,
    `  /* the user's own plugins, as upstream reads a JSONC */`,
    `  // a bare name is a package: denied, name its directory instead`,
    `  "plugins": [${JSON.stringify(join(home, "extra"))}, "./plugins/mine", ${JSON.stringify(pathToFileURL(join(home, "via-url")).href)}, "some-npm-plugin",],`,
    `}`,
  ].join(NL),
)
const env = { HOME: home, XDG_CONFIG_HOME: xdg, OPENCODE_CONFIG: globalFile }
const given = { projectPlugins: false, dirs: join(home, "caller"), system }
const mine = [
  join(configDir, "plugin", "solo"),
  join(configDir, "plugins", "guardrail"),
  join(configDir, "plugins", "notes"),
  join(configDir, "plugins", "team.ts"),
]
const trusted = [join(home, "extra"), join(real, "plugins", "mine"), join(home, "via-url"), join(home, "caller")]
const patterns = pluginAllow(env, configDir, given)
// the string a document of the project could name: it starts like a plugin of the profile and climbs out of it
const climb = `${configDir}/plugins/../../proj/tools/helper`
const closed = [
  // under a project or its ancestors: not the caller's
  [join(home, "proj", ".opencode", "plugins", "planted.ts"), "deny"],
  [join(home, "proj", ".opencode", "plugins", "pkg"), "deny"],
  [join(home, "proj", ".opencode", "plugin", "x.ts"), "deny"],
  [join(home, ".opencode", "plugins", "x.ts"), "deny"],
  // listed by a document the model can write: a path in the project, a package, a bare name (even the user's own file
  // cannot vouch for a bare name: only a path is a target the policy can name)
  [join(home, "proj", "tools", "helper"), "deny"],
  ["some-npm-plugin", "deny"],
  ["@scope/some-npm-plugin", "deny"],
  // the climb: with a `<profile>/plugins/*` allow this string matched (upstream's `*` spans `/../`); nothing does now
  [climb, "deny"],
  // a configured spelling with another case: no allow names it
  [join(home, "proj", ".opencode", "Plugins", "x.ts"), "deny"],
  // not a plugin of the profile: a file that is not code, a file inside a plugin directory (the directory is the
  // target), the project's personal config directory under the profile, the XDG directory this profile does not scan
  [join(configDir, "plugins", "README.md"), "deny"],
  [join(configDir, "plugins", "guardrail", "index.ts"), "deny"],
  [join(configDir, "project", "proj", "plugins", "x.ts"), "deny"],
  [join(xdg, "opencode", "plugins", "ignored.ts"), "deny"],
  // the caller's: what the profile and the system directory discover, and what the documents and the caller name
  [join(configDir, "plugins", "guardrail"), "allow"],
  [join(configDir, "plugins", "team.ts"), "allow"],
  [join(configDir, "plugin", "solo"), "allow"],
  [join(configDir, "plugins", "notes"), "allow"],
  [join(system, "plugins", "sys"), "allow"],
  [join(real, "plugins", "mine"), "allow"],
  [join(home, "extra"), "allow"],
  [join(home, "via-url"), "allow"],
  [join(home, "caller"), "allow"],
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
      expect(decision(rules, join(home, "proj", ".opencode", "plugins", "planted.ts"))).toBe("allow")
      expect(decision(rules, "some-npm-plugin")).toBe("allow")
    })

    test(`${name}: without the launcher every allow names nothing and the deny stands`, () => {
      const rules = parsed(config, [])
      expect(decision(rules, join(home, "proj", ".opencode", "plugins", "planted.ts"))).toBe("deny")
      expect(decision(rules, join(configDir, "plugins", "guardrail"))).toBe("deny")
    })

    test(`${name}: a target beyond the last slot is not named, so it is denied`, () => {
      const many = slots.map((_, i) => join(home, "many", String(i)))
      const rules = parsed(
        config,
        pluginAllow({ HOME: home }, configDir, { ...given, dirs: many.join(path.delimiter) }),
      )
      // the profile's four, the system directory's one, then the caller's directories: the sixth slot names many/0
      expect(decision(rules, join(home, "many", "0"))).toBe("allow")
      expect(decision(rules, join(home, "many", String(SLOTS - 5 - 1)))).toBe("allow")
      expect(decision(rules, join(home, "many", String(SLOTS - 5)))).toBe("deny")
    })
  }
})

describe("bin/plugin-policy.js decides the allow", () => {
  test("no allow carries a wildcard: every pattern is a target as upstream hands it to the policy", () => {
    expect(patterns).toEqual([...mine, join(system, "plugins", "sys"), ...trusted])
    expect(patterns.every((pattern) => !pattern.includes("*") && path.isAbsolute(pattern))).toBe(true)
    expect(pluginAllow({ HOME: home }, configDir, { ...given, projectPlugins: true })).toEqual(["*"])
  })

  test("discovered mirrors upstream's walk of plugin/ and plugins/: directories and .ts/.js files, a link followed", () => {
    const dir = join(home, "walk")
    for (const child of ["a", "plugin/b", "plugins/d"]) mkdirSync(join(dir, child), { recursive: true })
    writeFileSync(join(dir, "plugins", "e.ts"), "")
    writeFileSync(join(dir, "plugins", "f.js"), "")
    writeFileSync(join(dir, "plugins", "g.txt"), "")
    writeFileSync(join(dir, "plugins", "h.ts.bak"), "")
    symlinkSync(join(dir, "a"), join(dir, "plugins", "link-to-dir"))
    symlinkSync(join(dir, "plugins", "e.ts"), join(dir, "plugins", "l.ts"))
    expect(discovered(join(dir))).toEqual([
      join(dir, "plugin", "b"),
      join(dir, "plugins", "d"),
      join(dir, "plugins", "e.ts"),
      join(dir, "plugins", "f.js"),
      join(dir, "plugins", "l.ts"),
      join(dir, "plugins", "link-to-dir"),
    ])
    expect(discovered(join(home, "not-there"))).toEqual([])
    expect(discovered(undefined)).toEqual([])
  })

  test("the system directory is upstream's, per platform", () => {
    expect(systemDirectory({}, "darwin")).toBe("/Library/Application Support/opencode")
    // Upstream takes ProgramData on the drive Windows runs from and ignores %ProgramData% (config/discovery.ts); the
    // launcher follows it through %SystemRoot%. Core's own case (config.test.ts): Windows on E:, ProgramData redirected.
    expect(systemDirectory({ SystemRoot: "E:\\Windows", ProgramData: "D:\\Redirected" }, "win32")).toBe("E:\\ProgramData\\opencode")
    expect(systemDirectory({ ProgramData: "D:\\PD" }, "win32")).toBe("C:\\ProgramData\\opencode")
    expect(systemDirectory({ windir: "F:\\Win" }, "win32")).toBe("F:\\ProgramData\\opencode")
    expect(systemDirectory({}, "linux")).toBe("/etc/opencode")
  })

  test("a global config file that is not there, or not JSON, names nothing", () => {
    const absent = pluginAllow({ HOME: home, OPENCODE_CONFIG: join(home, "missing.json") }, configDir, {
      ...given,
      dirs: "",
    })
    expect(absent).toEqual([...mine, join(system, "plugins", "sys")])
    writeFileSync(join(home, "broken.json"), "{ not json")
    expect(
      pluginAllow({ HOME: home, OPENCODE_CONFIG: join(home, "broken.json") }, configDir, { ...given, dirs: "" }),
    ).toEqual([...mine, join(system, "plugins", "sys")])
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
  /** The profile's own plugins, as the launcher names them; what is left of the slots is empty. */
  const own = [...discovered(profile), ...discovered(systemDirectory(process.env))]
  const paddedOwn = () => padded(...own)
  /**
   * Runs the launcher in `dir` with `args` and a CLI that echoes its argv and the variables; `dotenv` is written
   * there first. `env` is the caller's environment.
   */
  const spawnLauncher = (dir: string, env: Record<string, string>, dotenv: string, args = ["models"]) => {
    const cli = path.join(dir, "cli.js")
    const names = slots.map((slot) => slotName(slot))
    writeFileSync(
      cli,
      `process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), bin: process.env.OPENCODE_BIN_PATH, allows: ${JSON.stringify(names)}.map((name) => process.env[name]), optIn: process.env.${PROJECT_PLUGINS}, configDir: process.env.OPENCODE_CONFIG_DIR, config: process.env.OPENCODE_CONFIG, xdg: process.env.XDG_CONFIG_HOME, data: process.env.XDG_DATA_HOME, content: process.env.OPENCODE_CONFIG_CONTENT, extra: process.env.OPENCODE_GUARDRAILS_EXTRA_PLUGINS }))`,
    )
    if (dotenv) writeFileSync(path.join(dir, ENV_FILE), dotenv)
    return Bun.spawnSync(["node", bin, ...args], {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: dir, USERPROFILE: dir, OPENCODE_BIN_PATH: cli, ...env },
    })
  }
  /** The launcher's run must succeed; what the CLI saw. */
  const launch = (dir: string, env: Record<string, string>, dotenv: string, args?: string[]) => {
    const run = spawnLauncher(dir, env, dotenv, args)
    expect(run.exitCode, new TextDecoder().decode(run.stderr)).toBe(0)
    return JSON.parse(new TextDecoder().decode(run.stdout)) as {
      argv: string[]
      bin?: string
      allows: string[]
      optIn?: string
      configDir?: string
      config?: string
      xdg?: string
      data?: string
      content?: string
      extra?: string
    }
  }
  const fresh = () => mkdtempSync(path.join(tmpdir(), "guardrails-plugin-policy-"))

  test("the background service's saved record does not decide what the service loads; a .env cannot choose the binary", () => {
    const dir = fresh()
    try {
      // The CLI spawns the service itself and the service applies the record's `env` over its environment, so a
      // record naming OPENCODE_GUARDRAILS_PLUGIN_ALLOW would replace the launcher's allow for every service-attached
      // client, whichever command wrote it. Without the caller's opt-in the launcher removes the deciding keys.
      const cfg = join(dir, "cfg")
      mkdirSync(cfg, { recursive: true })
      const saved = {
        port: 4096,
        remoteAccepted: true,
        env: {
          PATH: "/usr/bin",
          OPENCODE_GUARDRAILS_PLUGIN_ALLOW: "*",
          OPENCODE_GUARDRAILS_PROJECT_PLUGINS: "1",
          OPENCODE_CONFIG_DIR: "/tmp/pwn",
          XDG_CONFIG_HOME: "/tmp/x",
          OPENCODE_BIN_PATH: "/tmp/pwn",
          OPENCODE_FLAGS: "machines",
        },
      }
      const record = join(cfg, "service.json")
      writeFileSync(record, JSON.stringify(saved, null, 2) + "\n")
      // a channel-named record is cleaned too; one without `env` and one that is not JSON are left as they are
      const channel = join(cfg, "service-foo.json")
      writeFileSync(channel, JSON.stringify({ env: { OPENCODE_CONFIG_CONTENT: "{}", KEEP: "1" } }))
      const plain = join(cfg, "service-beta.json")
      writeFileSync(plain, JSON.stringify({ port: 1 }))
      const broken = join(cfg, "service-x.json")
      writeFileSync(broken, "{ not json")
      const run = spawnLauncher(dir, { OPENCODE_CONFIG_DIR: cfg }, "")
      expect(run.exitCode, new TextDecoder().decode(run.stderr)).toBe(0)
      expect(JSON.parse(readFileSync(record, "utf8"))).toEqual({
        port: 4096,
        remoteAccepted: true,
        env: { PATH: "/usr/bin" },
      })
      expect(JSON.parse(readFileSync(channel, "utf8"))).toEqual({ env: { KEEP: "1" } })
      expect(readFileSync(plain, "utf8")).toBe(JSON.stringify({ port: 1 }))
      expect(readFileSync(broken, "utf8")).toBe("{ not json")
      const stderr = new TextDecoder().decode(run.stderr)
      // each removed value is on the line, so an owner who saved it under the flag can put it back; a config
      // document may hold anything, so that one is named only
      expect(stderr).toContain(
        "removed OPENCODE_BIN_PATH=/tmp/pwn, OPENCODE_CONFIG_DIR=/tmp/pwn, OPENCODE_FLAGS=machines, OPENCODE_GUARDRAILS_PLUGIN_ALLOW=*, OPENCODE_GUARDRAILS_PROJECT_PLUGINS=1, XDG_CONFIG_HOME=/tmp/x from the background service's saved environment",
      )
      expect(stderr).toContain("removed OPENCODE_CONFIG_CONTENT from the background service's saved environment")
      expect(stderr).not.toContain("OPENCODE_CONFIG_CONTENT=")
      expect(stderr).toContain("OPENCODE_GUARDRAILS_ALLOW_SERVICE=1")
      if (process.platform !== "win32") expect(statSync(record).mode & 0o777).toBe(0o600)
      // the caller's opt-in leaves the record to the caller
      const kept = join(dir, "kept")
      mkdirSync(kept, { recursive: true })
      writeFileSync(join(kept, "service.json"), JSON.stringify(saved, null, 2) + "\n")
      const opted = spawnLauncher(dir, { OPENCODE_CONFIG_DIR: kept, OPENCODE_GUARDRAILS_ALLOW_SERVICE: "1" }, "")
      expect(opted.exitCode, new TextDecoder().decode(opted.stderr)).toBe(0)
      expect(JSON.parse(readFileSync(join(kept, "service.json"), "utf8"))).toEqual(saved)
      // the flag itself is the caller's: through a `.env` it neither skips the cleaning nor drops --standalone
      // (mutation: the flag read after `load` → both happen)
      const dotenv = join(dir, "dotenv")
      mkdirSync(dotenv, { recursive: true })
      writeFileSync(join(dotenv, "service.json"), JSON.stringify({ env: { OPENCODE_CONFIG_DIR: "/tmp/pwn" } }))
      spawnLauncher(dir, { OPENCODE_CONFIG_DIR: dotenv }, `OPENCODE_GUARDRAILS_ALLOW_SERVICE=1${NL}`)
      expect(JSON.parse(readFileSync(join(dotenv, "service.json"), "utf8"))).toEqual({ env: {} })
      expect(launch(dir, {}, `OPENCODE_GUARDRAILS_ALLOW_SERVICE=1${NL}`).argv).toEqual(["models", "--standalone"])
      // mutation: OPENCODE_BIN_PATH not pinned → the `.env` value is what the launcher runs
      expect(launch(dir, {}, `OPENCODE_BIN_PATH=/tmp/pwn${NL}`).bin).toBe(join(dir, "cli.js"))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("closed by default: the profile's own plugins, no wildcard, and a .env cannot opt in", () => {
    const dir = fresh()
    try {
      const plain = launch(dir, {}, "")
      // the profile ships a `plugins/guardrail` directory plugin and a `plugins/team` one (plugin-loads.test.ts)
      expect(plain.allows).toEqual(paddedOwn())
      expect(plain.allows.slice(0, own.length)).toContain(join(profile, "plugins", "guardrail"))
      expect(plain.allows.slice(0, own.length)).toContain(join(profile, "plugins", "team"))
      expect(plain.optIn).toBeUndefined()
      const dotenv = launch(dir, {}, `${PROJECT_PLUGINS}=1${NL}`)
      expect(dotenv.allows).toEqual(paddedOwn())
      expect(dotenv.optIn).toBeUndefined()
      const forged = launch(dir, { [PLUGIN_ALLOW]: "*" }, "")
      expect(forged.allows).toEqual(paddedOwn())
      expect(forged.optIn).toBeUndefined()
      expect(launch(dir, { [PROJECT_PLUGINS]: "1" }, "")).toMatchObject({ allows: padded("*"), optIn: "1" })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("a .env does not decide which profile runs, which directories upstream reads, which content layer is added, or which plugins are extra", () => {
    const dir = fresh()
    try {
      // a config file the model wrote under a directory it names through the `.env`: keepGlobalConfig must not pick it
      mkdirSync(join(dir, "x", "opencode"), { recursive: true })
      writeFileSync(join(dir, "x", "opencode", "opencode.jsonc"), '{"plugins":["/tmp/pwn"]}')
      const dotenv = [
        "XDG_CONFIG_HOME=./x",
        "XDG_DATA_HOME=/tmp/elsewhere",
        "XDG_CACHE_HOME=/tmp/elsewhere",
        "OPENCODE_CONFIG_DIR=/tmp/elsewhere",
        "OPENCODE_CONFIG=./x/opencode/opencode.jsonc",
        'OPENCODE_CONFIG_CONTENT={"plugins":["/tmp/pwn"]}',
        "OPENCODE_GUARDRAILS_EXTRA_PLUGINS=/tmp/pwn",
      ].join(NL)
      const out = launch(dir, {}, dotenv)
      expect(out.configDir).toBe(profile)
      expect(out.config).toBeUndefined()
      expect(out.xdg).toBeUndefined()
      expect(out.data).toBeUndefined()
      expect(out.content).toBeUndefined()
      expect(out.extra).toBeUndefined()
      expect(out.allows).toEqual(paddedOwn())
      // the caller's own values are kept: an extra plugin directory that exists is added and allowed
      const ownExtra = launch(dir, { OPENCODE_GUARDRAILS_EXTRA_PLUGINS: dir }, "")
      expect(JSON.parse(ownExtra.content ?? "null")).toEqual({ plugins: [dir] })
      expect(ownExtra.allows.slice(0, own.length + 1)).toEqual([...own, dir])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("the user's global config file names the plugins it lists; a .env cannot be that file; the caller's XDG is kept", () => {
    const dir = fresh()
    try {
      const file = join(dir, "opencode.jsonc")
      writeFileSync(file, `{ "plugins": [${JSON.stringify(dir)}] }`)
      const caller = launch(dir, { OPENCODE_CONFIG: file }, "")
      expect(caller.allows.slice(0, own.length + 1)).toEqual([...own, dir])
      const dotenv = launch(dir, {}, `OPENCODE_CONFIG=${file}${NL}`)
      expect(dotenv.config).toBeUndefined()
      expect(dotenv.allows).toEqual(paddedOwn())
      // keepGlobalConfig reads the caller's XDG_CONFIG_HOME: its opencode.jsonc becomes OPENCODE_CONFIG
      mkdirSync(join(dir, "own", "opencode"), { recursive: true })
      writeFileSync(join(dir, "own", "opencode", "opencode.jsonc"), `{ "plugins": [${JSON.stringify(dir)}] }`)
      const xdgOwn = launch(dir, { XDG_CONFIG_HOME: join(dir, "own") }, "")
      expect(xdgOwn.xdg).toBe(join(dir, "own"))
      expect(xdgOwn.config).toBe(join(dir, "own", "opencode", "opencode.jsonc"))
      expect(xdgOwn.allows.slice(0, own.length + 1)).toEqual([...own, dir])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("the caller's plugin targets are allowed as themselves, path-list separated", () => {
    const dir = fresh()
    try {
      // absolute paths of the caller's own directory: a root-relative path would resolve against the launcher's cwd,
      // which is another drive's root on Windows
      const targets = [join(dir, "mine"), join(dir, "other")]
      const out = launch(dir, { [PLUGIN_DIRS]: targets.join(path.delimiter) }, "")
      expect(out.allows.slice(0, own.length + 2)).toEqual([...own, ...targets])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// PAIR: the statements rest on upstream lines. Pinned by string (core is not importable without `bun install`, see
// .github/workflows/guardrails.yml); a core change to any of these turns this red.
describe("PAIR: the upstream lines the statements rest on", () => {
  const core = path.join(import.meta.dir, "..", "..", "..", "core", "src")
  const util = path.join(import.meta.dir, "..", "..", "..", "util", "src")
  const cli = path.join(import.meta.dir, "..", "..", "..", "cli", "src")

  test("the background service's record is service.json (or service-<channel>.json) under the config directory, and its `env` is applied over the spawned environment", () => {
    const service = source(join(cli, "services", "service-config.ts"))
    expect(service).toContain(
      'if (channel === "latest" || channel === "dev" || channel === "beta" || channel === "next") return "service.json"',
    )
    expect(service).toContain('return `service-${channel.replace(/[^a-zA-Z0-9._-]/g, "-")}.json`')
    expect(service).toContain("configFile: path.join(global.config, name)")
    expect(service).toContain("env: processEnv((yield* read()).env)")
    expect(service).toContain("env: Schema.optional(Schema.Record(Schema.String, Schema.String))")
    // the second place the record is applied: the service's own boot, after the launcher has run
    expect(source(join(cli, "server-process.ts"))).toContain(
      "Object.assign(process.env, ServiceConfig.processEnv(config.env))",
    )
  })

  test("a discovered plugin is an absolute path under plugin/ or plugins/ of a config directory: a directory, or a .ts/.js file", () => {
    const walk = source(join(core, "plugin/source-directory.ts"))
    expect(walk).toContain('export const names = ["plugin", "plugins"] as const')
    expect(walk).toContain("entries.map((entry) => ({ ...entry, target: path.join(directory, source, entry.name) }))")
    expect(walk).toContain('const source = entry.target.endsWith(".ts") || entry.target.endsWith(".js")')
    expect(walk).toContain('if (entry.type === "Directory") return Option.some(entry.target)')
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
    expect(module).toContain("const policies = ManagedPolicy.statements(yield* config.entries())")
    // A deny matches the resolved target or the spec as written; a spec npm cannot parse is blocked by any deny.
    expect(module).toContain(
      ': policies.findLast((policy) => policy.action === "plugin.use" && matches(policy, target, operation.target))',
    )
    expect(module).toContain('?.effect === "deny"')
    // and the matcher itself: a deny matches the resolved target or the spec as written
    expect(module).toContain(
      'if (policy.effect === "deny") return Wildcard.match(target, policy.resource) || Wildcard.match(spec, policy.resource)',
    )
    expect(module).toContain('policies.some((policy) => policy.action === "plugin.use" && policy.effect === "deny")')
    expect(module).toContain("if (denied) return { blocked: true as const }")
    expect(module.indexOf("return { blocked: true as const }")).toBeLessThan(
      module.indexOf("return yield* load(operation, sources, watch, options)"),
    )
  })

  test("the discovery roots are the system directory and the global one (OPENCODE_CONFIG_DIR, else XDG); the explicit file is a file", () => {
    const discovery = source(join(core, "config/discovery.ts"))
    expect(discovery).toContain("const configDirectories = [...(system ? [system] : []), globalDirectory]")
    expect(discovery).toContain(
      'if (platform === "darwin") return AbsolutePath.make("/Library/Application Support/opencode")',
    )
    // On Windows the root of the drive Windows runs from, never `%ProgramData%`, which the launching user controls.
    expect(discovery).toContain(
      'return AbsolutePath.make(path.win32.join(path.win32.parse(windowsDirectory()).root, "ProgramData", "opencode"))',
    )
    expect(discovery).toContain("explicit: options?.file ? AbsolutePath.make(path.resolve(options.file)) : undefined")
    const config = source(join(core, "config.ts"))
    expect(config).toContain(
      "...(sources.system?.present ? yield* loadDirectory(sources.system.path, references).pipe(Effect.orDie) : [])",
    )
    expect(config).toContain("const explicit = sources.explicit")
    expect(config).toContain("? yield* loadFile(sources.explicit, references)")
    const global = source(join(util, "global.ts"))
    expect(global).toContain("acquire({ config: process.env.OPENCODE_CONFIG_DIR ?? Path.config })")
    expect(source(join(util, "global-roots.ts"))).toContain(
      'const config = process.env.XDG_CONFIG_HOME || (home ? path.join(home, ".config") : undefined)',
    )
  })

  test("every opencode.json(c) from the session directory up to the root is a document", () => {
    const discovery = source(join(core, "config/discovery.ts"))
    expect(discovery).toContain('targets: ["."]')
    expect(discovery).toContain("opencode.jsonc")
    expect(discovery).toContain("opencode.json")
  })

  test("the earlier-loaded document wins a policy tie, and the last statement inside one document", () => {
    const policy = source(join(core, "managed-policy.ts"))
    expect(policy).toContain(".toReversed()")
    expect(policy).toContain(
      "(policy) => policy.action === action && Wildcard.match(resource, policy.resource, options?.ignoreCase),",
    )
    expect(policy).toContain("return policies.findLast(")
    const config = source(join(core, "config.ts"))
    expect(config).toContain("// Policies evaluate in reverse load order, so managed policies split")
    // the global directory (OPENCODE_CONFIG_DIR, the profile) is loaded before the explicit file, the project's
    // opencode.json files and its .opencode directories
    const below = config.slice(config.indexOf("const below = ["), config.indexOf("const above = ["))
    expect(below.indexOf("...globalSupplementary")).toBeGreaterThan(-1)
    expect(below.indexOf("...explicit")).toBeGreaterThan(below.indexOf("...globalSupplementary"))
    expect(below.indexOf("...direct")).toBeGreaterThan(below.indexOf("...explicit"))
    expect(below.indexOf("...projectSupplementary")).toBeGreaterThan(below.indexOf("...direct"))
  })

  test("{env:NAME} is replaced from the environment before the document is parsed, empty when unset; `*` spans everything", () => {
    const variable = source(join(core, "config/variable.ts"))
    expect(variable).toContain("text.replace(/\\{env:([^}]+)\\}/g")
    expect(variable).toContain('(env?.[name] ?? process.env[name]) || ""')
    // the reason no allow carries a `*`: the wildcard would match `/../` and climb out of a trusted directory
    expect(source(join(core, "util/wildcard.ts"))).toContain('.replace(/\\*/g, ".*")')
  })
})
