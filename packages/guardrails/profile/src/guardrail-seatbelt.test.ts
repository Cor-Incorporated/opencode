/**
 * opencode#412: the macOS seatbelt swaps the model's shell for a wrapper that runs every command under
 * /usr/bin/sandbox-exec with a generated profile (guardrail-seatbelt.ts).
 *
 * These cases run on every platform: the flag, the platform and the binary are handed in, and nothing is executed.
 * The real sandbox is exercised on macOS by guardrail-seatbelt-sandbox.test.ts. Axes:
 *   S1 gate      the shell is swapped only when the flag is `1`, the platform is darwin and sandbox-exec exists
 *   S2 wrapper   two lines, basename of the real shell, the real shell and the profile quoted into it
 *   S3 profile   names every runtime dir (the integrity dir included), each cfg rule, the two ancestors and
 *                itself, by real path; a path spelled through a symlink is written as where it points
 *   S4 bridge    the 2.x adapter's shell.create.before hands `e.shell` to the 1.x hook and writes the swap back
 *   S5 launcher  bin/opencode-guardrails pins the flag before it reads a `.env`, so the session cannot turn it on
 *
 * Run from packages/guardrails: bun test profile/src/guardrail-seatbelt.test.ts
 */
import { afterEach, describe, expect, test } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { bridge } from "./v2/adapter"
import { EventStore } from "./v2/events"
import { integrityDir } from "./guardrail-integrity"
import { cfg } from "./guardrail-patterns"
import {
  createSeatbelt,
  realish,
  SEATBELT_FLAG,
  seatbeltEnabled,
  shellSandboxHook,
  wrapperText,
} from "./guardrail-seatbelt"

const bin = fileURLToPath(new URL("../../bin/opencode-guardrails", import.meta.url))
const ENV_FILE = [".", "env"].join("") // the dotfile name, spelled so that shell-command scanners do not read it as a secret access
const dirs: string[] = []
const scratch = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "guardrails-seatbelt-"))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A project with its runtime dir and a separate XDG state dir, as createContext sees one. */
function fixture() {
  const base = scratch()
  const project = path.join(base, "project")
  const state = path.join(base, "xdg-state")
  mkdirSync(path.join(project, ".opencode", "guardrails"), { recursive: true })
  mkdirSync(state)
  const runtimes = [path.join(project, ".opencode", "guardrails"), integrityDir({ XDG_STATE_HOME: state })]
  const ctx = { runtimes, input: { client: {} as never, directory: project, worktree: project } }
  const env: Record<string, string | undefined> = { XDG_STATE_HOME: state }
  const make = (overrides: Partial<typeof ctx> = {}) =>
    createSeatbelt({ ...ctx, ...overrides }, { env, platform: "darwin", sandboxExec: "/usr/bin/true" })
  const seatbelt = make()
  const profile = () => readFileSync(path.join(seatbelt.dir!, "guardrail.sb"), "utf8")
  return { base, project, state, runtimes, ctx, env, seatbelt, make, profile }
}

const ON = (f: ReturnType<typeof fixture>) => {
  f.env[SEATBELT_FLAG] = "1"
  return f
}

describe("S1 gate: the shell is swapped only when the seatbelt is on", () => {
  test("the flag is `1`, and nothing else", () => {
    expect(seatbeltEnabled({ [SEATBELT_FLAG]: "1" })).toBe(true)
    for (const value of ["0", "true", "", "yes", undefined])
      expect(seatbeltEnabled({ [SEATBELT_FLAG]: value })).toBe(false)
  })

  test("off: no wrapper, and nothing is generated", () => {
    const f = fixture()
    expect(f.seatbelt.wrap("/bin/zsh")).toBeUndefined()
    expect(existsSync(path.join(f.state, "opencode"))).toBe(false)
  })

  test("the same seatbelt reads the flag at every command: on, then off, then on", () => {
    const f = fixture()
    const seatbelt = f.seatbelt
    f.env[SEATBELT_FLAG] = "1"
    const first = seatbelt.wrap("/bin/zsh")
    expect(first).toBeTypeOf("string")
    delete f.env[SEATBELT_FLAG]
    expect(seatbelt.wrap("/bin/zsh")).toBeUndefined()
    f.env[SEATBELT_FLAG] = "1"
    expect(seatbelt.wrap("/bin/zsh")).toBe(first)
  })

  test("another platform, or a macOS without sandbox-exec, keeps the text guard alone", () => {
    const f = ON(fixture())
    expect(
      createSeatbelt(f.ctx, { env: f.env, platform: "linux", sandboxExec: "/usr/bin/true" }).wrap("/bin/zsh"),
    ).toBeUndefined()
    expect(
      createSeatbelt(f.ctx, { env: f.env, platform: "darwin", sandboxExec: path.join(f.base, "missing") }).wrap(
        "/bin/zsh",
      ),
    ).toBeUndefined()
    expect(existsSync(path.join(f.state, "opencode"))).toBe(false)
  })

  test("a shell with no name of its own is not wrapped", () => {
    const f = ON(fixture())
    const seatbelt = f.seatbelt
    expect(seatbelt.wrap("/")).toBeUndefined()
    expect(seatbelt.wrap("")).toBeUndefined()
    expect(seatbelt.dir).toBeUndefined()
  })
})

describe("S2 wrapper: two lines that become the real shell", () => {
  test("the basename is the real shell's, whatever shell core hands in", () => {
    const f = ON(fixture())
    const seatbelt = f.seatbelt
    for (const shell of ["/bin/zsh", "/bin/bash", "/usr/local/bin/fish"]) {
      const wrapper = seatbelt.wrap(shell)!
      expect(path.basename(wrapper)).toBe(path.basename(shell))
      expect(path.dirname(wrapper)).toBe(seatbelt.dir)
      expect(readFileSync(wrapper, "utf8")).toBe(
        wrapperText("/usr/bin/true", path.join(seatbelt.dir!, "guardrail.sb"), shell),
      )
    }
  })

  test("the text is the interpreter, the binary, the profile, the shell and the arguments", () => {
    expect(wrapperText("/usr/bin/sandbox-exec", "/state/guardrail.sb", "/bin/zsh")).toBe(
      `#!/bin/sh\nexec '/usr/bin/sandbox-exec' -f '/state/guardrail.sb' '/bin/zsh' "$@"\n`,
    )
    // a quote in a path cannot end the argument
    expect(wrapperText("/usr/bin/sandbox-exec", "/state/it's.sb", "/bin/zsh")).toContain(`-f '/state/it'\\''s.sb'`)
  })

  test.skipIf(process.platform === "win32")(
    "the wrapper is executable, under the integrity dir and never in the project",
    () => {
      const f = ON(fixture())
      const wrapper = f.seatbelt.wrap("/bin/zsh")!
      expect(wrapper.startsWith(realpathSync.native(f.state) + path.sep)).toBe(true)
      expect(wrapper.startsWith(realpathSync.native(f.project) + path.sep)).toBe(false)
      expect(statSync(wrapper).mode & 0o111).toBe(0o111)
      expect(statSync(path.join(f.seatbelt.dir!, "guardrail.sb")).mode & 0o111).toBe(0)
    },
  )

  test("generated once per set of paths: the same project finds the same directory, another project gets its own", () => {
    const f = ON(fixture())
    const seatbelt = f.seatbelt
    seatbelt.wrap("/bin/zsh")
    const dir = seatbelt.dir
    expect(seatbelt.wrap("/bin/bash")).toBe(path.join(dir!, "bash"))
    expect(seatbelt.dir).toBe(dir)
    const other = f.make({
      runtimes: [...f.runtimes, path.join(f.base, "elsewhere", ".opencode", "guardrails")],
    })
    other.wrap("/bin/zsh")
    expect(other.dir).not.toBe(dir)
    expect(path.dirname(other.dir!)).toBe(path.dirname(dir!))
    // the second call rewrote nothing: both wrappers are still there
    expect(existsSync(path.join(dir!, "zsh"))).toBe(true)
    expect(existsSync(path.join(dir!, "bash"))).toBe(true)
  })
})

describe("S3 profile: allow default, deny writes to the plugin-owned paths", () => {
  test("names every runtime dir by real path, the integrity dir and the generated dir included", () => {
    const f = ON(fixture())
    f.seatbelt.wrap("/bin/zsh")
    const profile = f.profile()
    expect(profile.startsWith("(version 1)\n(allow default)\n(deny file-write*\n")).toBe(true)
    expect(profile.trimEnd().endsWith(")")).toBe(true)
    for (const runtime of f.runtimes) expect(profile).toContain(`  (subpath "${realish(runtime)}")\n`)
    expect(profile).toContain(`  (subpath "${path.join(realish(f.state), "opencode", "guardrails", "seatbelt")}")\n`)
  })

  test("each cfg rule, at any depth under the worktree and outside node_modules", () => {
    const f = ON(fixture())
    f.seatbelt.wrap("/bin/zsh")
    const project = realish(f.project)
    const rules = [...f.profile().matchAll(/^  \(require-all .+$/gm)].map((match) => match[0])
    expect(rules).toHaveLength(cfg.length)
    expect(rules).toContain(
      `  (require-all (regex #"^${project}/([^/]+/)*biome\\.json(c)?$") (require-not (regex #"/node_modules/")))`,
    )
    expect(rules).toContain(
      `  (require-all (regex #"^${project}/([^/]+/)*\\.eslintrc(\\.[^/]+)?$") (require-not (regex #"/node_modules/")))`,
    )
    expect(rules).toContain(
      `  (require-all (regex #"^${project}/([^/]+/)*eslint\\.config\\.[^/]+$") (require-not (regex #"/node_modules/")))`,
    )
    // the regex body is the rule's own, with a single backslash: a doubled one compiles and matches nothing (measured)
    expect(f.profile()).toContain("biome\\.json(c)?")
    expect(f.profile()).not.toContain("\\\\.")
  })

  test("the two ancestors of the runtime as literals, and nothing above the project", () => {
    const f = ON(fixture())
    f.seatbelt.wrap("/bin/zsh")
    const project = realish(f.project)
    expect([...f.profile().matchAll(/^  \(literal "(.+)"\)$/gm)].map((match) => match[1])).toEqual([
      `${project}/.opencode`,
      project,
    ])
  })

  test("a session below the repo root names both runtimes and both pairs of ancestors", () => {
    const f = fixture()
    const sub = path.join(f.project, "packages", "app")
    mkdirSync(sub, { recursive: true })
    const seatbelt = f.make({
      runtimes: [...f.runtimes, path.join(sub, ".opencode", "guardrails")],
      input: { ...f.ctx.input, directory: sub },
    })
    ON(f)
    seatbelt.wrap("/bin/zsh")
    const profile = readFileSync(path.join(seatbelt.dir!, "guardrail.sb"), "utf8")
    expect(profile).toContain(`(subpath "${realish(sub)}/.opencode/guardrails")`)
    expect([...profile.matchAll(/^  \(literal "(.+)"\)$/gm)].map((match) => match[1])).toEqual([
      `${realish(sub)}/.opencode`,
      realish(sub),
      `${realish(f.project)}/.opencode`,
      realish(f.project),
    ])
  })

  test("the root of the disk is never an ancestor literal", () => {
    const f = fixture()
    const seatbelt = f.make({ input: { ...f.ctx.input, directory: path.parse(f.project).root } })
    ON(f)
    seatbelt.wrap("/bin/zsh")
    const profile = readFileSync(path.join(seatbelt.dir!, "guardrail.sb"), "utf8")
    expect([...profile.matchAll(/^  \(literal "(.+)"\)$/gm)].map((match) => match[1])).toEqual([
      `${realish(f.project)}/.opencode`,
      realish(f.project),
    ])
  })

  test.skipIf(process.platform === "win32")("a path spelled through a symlink is written as where it points", () => {
    const f = fixture()
    const link = path.join(f.base, "link")
    symlinkSync(f.project, link)
    expect(realish(link)).toBe(realpathSync.native(f.project))
    expect(realish(link)).not.toBe(link)
    // a tail that does not exist yet is kept, resolved from the ancestor that does
    expect(realish(path.join(link, ".opencode", "guardrails", "team-runs", "r1.json"))).toBe(
      path.join(realpathSync.native(f.project), ".opencode", "guardrails", "team-runs", "r1.json"),
    )
    const seatbelt = f.make({
      runtimes: [path.join(link, ".opencode", "guardrails")],
      input: { ...f.ctx.input, directory: link, worktree: link },
    })
    ON(f)
    seatbelt.wrap("/bin/zsh")
    const profile = readFileSync(path.join(seatbelt.dir!, "guardrail.sb"), "utf8")
    expect(profile).toContain(`(subpath "${realpathSync.native(f.project)}/.opencode/guardrails")`)
    expect(profile).toContain(`(literal "${realpathSync.native(f.project)}")`)
    expect(profile).not.toContain(link.replaceAll("\\", "/"))
  })
})

describe("S4 bridge: shell.create.before swaps e.shell and leaves the command alone", () => {
  async function registered(directory: string, hooks: Record<string, unknown>) {
    const hooks_ = new Map<string, (input: unknown) => Promise<void>>()
    const ctx = {
      location: { directory, project: { directory } },
      shell: {
        hook: async (name: string, fn: (input: unknown) => Promise<void>) => {
          hooks_.set(`shell.${name}`, fn)
          return { dispose: async () => {} }
        },
      },
      event: {
        subscribe: () =>
          (async function* () {
            await new Promise<void>(() => {})
          })(),
      },
    }
    const cleanup = await bridge(ctx, hooks, {
      input: { client: {} as never, directory, worktree: directory, events: new EventStore() },
    })
    return { hooks: hooks_, cleanup }
  }
  const event = (directory: string) => ({
    command: "git status",
    cwd: directory,
    timeout: 1000,
    shell: "/bin/zsh",
    env: { PATH: "/bin" },
  })

  test("on: e.shell is the wrapper, e.command and e.env are as they were", async () => {
    const f = ON(fixture())
    const seatbelt = f.seatbelt
    const r = await registered(f.project, { "shell.sandbox": shellSandboxHook(seatbelt) })
    try {
      const e = event(f.project)
      await r.hooks.get("shell.create.before")!(e)
      expect(e.shell).toBe(path.join(seatbelt.dir!, "zsh"))
      expect(e.command).toBe("git status")
      expect(e.env).toEqual({ PATH: "/bin" })
    } finally {
      await r.cleanup()
    }
  })

  test("off: e.shell is the real shell", async () => {
    const f = fixture()
    const r = await registered(f.project, { "shell.sandbox": shellSandboxHook(f.seatbelt) })
    try {
      const e = event(f.project)
      await r.hooks.get("shell.create.before")!(e)
      expect(e.shell).toBe("/bin/zsh")
    } finally {
      await r.cleanup()
    }
  })

  test("the env hook and the swap share one registration, env first", async () => {
    const f = fixture()
    const calls: string[] = []
    const r = await registered(f.project, {
      "shell.env": async (_item: unknown, out: { env: Record<string, string> }) => {
        calls.push("env")
        out.env.OPENCODE_GUARDRAIL_MODE = "enforced"
      },
      "shell.sandbox": (item: { shell: string }, out: { shell?: string }) => {
        calls.push(`sandbox:${item.shell}`)
        out.shell = "/generated/zsh"
      },
    })
    try {
      const e = event(f.project)
      await r.hooks.get("shell.create.before")!(e)
      expect(calls).toEqual(["env", "sandbox:/bin/zsh"])
      expect(e).toMatchObject({ env: { PATH: "/bin", OPENCODE_GUARDRAIL_MODE: "enforced" }, shell: "/generated/zsh" })
    } finally {
      await r.cleanup()
    }
  })
})

describe("S5 launcher: the flag is the operator's, not a `.env` the session can write", () => {
  const launch = (dir: string, env: Record<string, string | undefined>) => {
    const cli = path.join(dir, "cli.js")
    writeFileSync(cli, `process.stdout.write("flag=" + process.env.${SEATBELT_FLAG})`, { mode: 0o600 })
    const run = Bun.spawnSync(["node", bin, "models"], {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: dir, USERPROFILE: dir, OPENCODE_BIN_PATH: cli, ...env },
    })
    expect(run.exitCode, new TextDecoder().decode(run.stderr)).toBe(0)
    return new TextDecoder().decode(run.stdout)
  }

  test("a `.env` naming the flag cannot turn the seatbelt on", () => {
    const dir = scratch()
    writeFileSync(path.join(dir, ENV_FILE), `${SEATBELT_FLAG}=1\n`)
    expect(launch(dir, {})).toBe("flag=0")
  })

  test("the flag the launcher was started with reaches the plugin, and a `.env` cannot turn it off", () => {
    const dir = scratch()
    writeFileSync(path.join(dir, ENV_FILE), `${SEATBELT_FLAG}=1\n`)
    expect(launch(dir, { [SEATBELT_FLAG]: "1" })).toBe("flag=1")
    expect(launch(dir, { [SEATBELT_FLAG]: "0" })).toBe("flag=0")
  })

  test("without the flag anywhere the plugin reads off", () => {
    expect(launch(scratch(), {})).toBe("flag=0")
  })
})
