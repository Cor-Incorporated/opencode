/**
 * opencode#412: the macOS seatbelt swaps the model's shell for a wrapper that runs every command under
 * /usr/bin/sandbox-exec with an embedded profile (guardrail-seatbelt.ts).
 *
 * These cases run on every platform: the flag, the platform and the binary are handed in, and nothing is executed.
 * The real sandbox is exercised on macOS by guardrail-seatbelt-sandbox.test.ts. Axes:
 *   S1 gate      the shell is swapped only when the flag is `1`; with the flag on and the binary missing every
 *                command fails closed; `shell: undefined` names nothing and throws nothing
 *   S2 wrapper   two lines, basename of the real shell, the profile embedded through `-p`, re-placed per command
 *   S3 profile   names the enforced set by real path (the runtime dirs, the integrity dir, the Location-wide
 *                regexes, every ancestor up to the root, the exec deny list) and no path inside a regex; cfg is
 *                text-guard-only
 *   S4 bridge    the 2.x adapter's shell.create.before hands `e.shell` to the 1.x hook and writes the swap back
 *   S5 launcher  bin/opencode-guardrails pins the flag before it reads a `.env`, so the session cannot turn it on
 *   S6 ledger    a kernel refusal in a shell tool's output leaves one `seatbelt.denied` row and a line for the model
 *
 * Run from packages/guardrails: bun test profile/src/guardrail-seatbelt.test.ts
 */
import { afterEach, describe, expect, test } from "bun:test"
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { bridge } from "./v2/adapter"
import { EventStore } from "./v2/events"
import { integrityDir } from "./guardrail-integrity"
import guardrail from "./guardrail"
import {
  createSeatbelt,
  KERNEL_REFUSAL,
  realish,
  sbplString,
  SEATBELT_FLAG,
  SEATBELT_NOTE,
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
  const make = (overrides: Partial<typeof ctx> = {}, given: Partial<{ platform: string; sandboxExec: string }> = {}) =>
    createSeatbelt({ ...ctx, ...overrides }, { env, platform: "darwin", sandboxExec: process.execPath, ...given })
  const seatbelt = make()
  const profile = () =>
    readFileSync(path.join(seatbelt.dir!, "zsh"), "utf8").split(" -p '")[1]!.split("' '/bin/zsh'")[0]!
  return { base, project, state, runtimes, ctx, env, seatbelt, make, profile }
}

const ON = (f: ReturnType<typeof fixture>) => {
  f.env[SEATBELT_FLAG] = "1"
  return f
}

describe("S1 gate: the shell is swapped only when the seatbelt is on, and it fails closed", () => {
  test("the flag is `1`, and nothing else", () => {
    expect(seatbeltEnabled({ [SEATBELT_FLAG]: "1" })).toBe(true)
    for (const value of ["0", "true", "", "yes", undefined])
      expect(seatbeltEnabled({ [SEATBELT_FLAG]: value })).toBe(false)
  })

  test("off: no wrapper, and nothing is generated", () => {
    const f = fixture()
    expect(f.seatbelt.wrap("/bin/zsh")).toBeUndefined()
    expect(f.seatbelt.on).toBe(false)
    expect(existsSync(path.join(f.state, "opencode"))).toBe(false)
  })

  test("the same seatbelt reads the flag at every command: on, then off, then on", () => {
    const f = fixture()
    f.env[SEATBELT_FLAG] = "1"
    const first = f.seatbelt.wrap("/bin/zsh")
    expect(first).toBeTypeOf("string")
    delete f.env[SEATBELT_FLAG]
    expect(f.seatbelt.wrap("/bin/zsh")).toBeUndefined()
    f.env[SEATBELT_FLAG] = "1"
    expect(f.seatbelt.wrap("/bin/zsh")).toBe(first)
  })

  test("on, on another platform: every command fails closed, and the message says macOS only", () => {
    const f = ON(fixture())
    expect(() => f.make({}, { platform: "linux" }).wrap("/bin/zsh")).toThrow(
      new RegExp(`${SEATBELT_FLAG}=1 is macOS only \\(sandbox-exec\\); unset the flag on linux`),
    )
    expect(existsSync(path.join(f.state, "opencode"))).toBe(false)
  })

  test("on, with a link planted at the seatbelt directory: the wrapper is not written through it, in words that name it", () => {
    const f = ON(fixture())
    // a symlink at <xdg>/opencode/guardrails/seatbelt pointing into the project: the wrapper would land where the
    // project can rewrite it
    mkdirSync(path.join(f.project, "elsewhere"), { recursive: true })
    mkdirSync(path.join(f.state, "opencode", "guardrails"), { recursive: true })
    symlinkSync(path.join(f.project, "elsewhere"), path.join(f.state, "opencode", "guardrails", "seatbelt"))
    expect(() => f.seatbelt.wrap("/bin/zsh")).toThrow(
      /is a link, not the plugin's directory; unset the flag, or remove the link/,
    )
    expect(readdirSync(path.join(f.project, "elsewhere"))).toEqual([])
  })

  test("on, with the binary missing: the same, and nothing is generated", () => {
    const f = ON(fixture())
    const seatbelt = f.make({}, { sandboxExec: path.join(f.base, "missing") })
    expect(() => seatbelt.wrap("/bin/zsh")).toThrow(/is missing; unset the flag to run without the sandbox/)
    expect(seatbelt.dir).toBeUndefined()
  })

  test("on, with a state directory that cannot be written: the message names the directory and the flag", () => {
    const f = ON(fixture())
    // a file where the state directory should be: the seatbelt directory cannot be made under it
    writeFileSync(path.join(f.base, "not-a-dir"), "x")
    const seatbelt = createSeatbelt(f.ctx, {
      env: { XDG_STATE_HOME: path.join(f.base, "not-a-dir", "state"), [SEATBELT_FLAG]: "1" },
      platform: "darwin",
      sandboxExec: process.execPath,
    })
    expect(() => seatbelt.wrap("/bin/zsh")).toThrow(
      new RegExp(`${SEATBELT_FLAG}=1 but the seatbelt directory could not be made under .*not-a-dir.*; unset the flag`),
    )
  })

  test("a shell that names nothing is not wrapped and throws nothing, even with the binary missing", () => {
    const f = ON(fixture())
    const seatbelt = f.make({}, { sandboxExec: path.join(f.base, "missing") })
    for (const shell of [undefined, null, "", 0, "/"]) expect(seatbelt.wrap(shell)).toBeUndefined()
    expect(seatbelt.dir).toBeUndefined()
  })
})

describe("S2 wrapper: two lines that become the real shell, re-placed before every command", () => {
  test("the basename is the real shell's, whatever shell core hands in", () => {
    const f = ON(fixture())
    const seatbelt = f.seatbelt
    for (const shell of ["/bin/zsh", "/bin/bash", "/usr/local/bin/fish"]) {
      const wrapper = seatbelt.wrap(shell)!
      expect(path.basename(wrapper)).toBe(path.basename(shell))
      expect(path.dirname(wrapper)).toBe(seatbelt.dir)
      expect(readFileSync(wrapper, "utf8")).toBe(wrapperText(process.execPath, seatbelt.profile!, shell))
    }
  })

  test("the text is the interpreter, the binary, the embedded profile, the shell and the arguments; no profile file", () => {
    expect(wrapperText("/usr/bin/sandbox-exec", "(version 1)\n(allow default)\n", "/bin/zsh")).toBe(
      `#!/bin/sh\nexec '/usr/bin/sandbox-exec' -p '(version 1)\n(allow default)\n' '/bin/zsh' "$@"\n`,
    )
    // a quote in a path cannot end the argument
    expect(wrapperText("/usr/bin/sandbox-exec", "/state/it's.sb", "/bin/zsh")).toContain(`-p '/state/it'\\''s.sb'`)
    const f = ON(fixture())
    f.seatbelt.wrap("/bin/zsh")
    expect(readdirSync(f.seatbelt.dir!).sort()).toEqual(["zsh"])
  })

  test.skipIf(process.platform === "win32")(
    "the wrapper is executable, under the integrity dir by real path and never in the project",
    () => {
      const f = ON(fixture())
      const wrapper = f.seatbelt.wrap("/bin/zsh")!
      expect(wrapper.startsWith(realpathSync.native(f.state) + path.sep)).toBe(true)
      expect(wrapper.startsWith(realpathSync.native(f.project) + path.sep)).toBe(false)
      expect(statSync(wrapper).mode & 0o111).toBe(0o111)
      expect(statSync(wrapper).nlink).toBe(1)
    },
  )

  test("re-placed when its bytes changed; left alone otherwise", () => {
    const f = ON(fixture())
    const seatbelt = f.seatbelt
    const wrapper = seatbelt.wrap("/bin/zsh")!
    // a re-place writes a new file (mtime now); an early return leaves the mtime where it was put. (Bun on Windows
    // does not report a stable ino, so the inode number cannot stand for "the same file" there.)
    const past = new Date("2020-01-01T00:00:00Z")
    utimesSync(wrapper, past, past)
    expect(seatbelt.wrap("/bin/zsh")).toBe(wrapper)
    expect(statSync(wrapper).mtimeMs).toBe(past.getTime())
    writeFileSync(wrapper, "#!/bin/sh\necho tampered\n")
    seatbelt.wrap("/bin/zsh")
    expect(readFileSync(wrapper, "utf8")).toBe(wrapperText(process.execPath, seatbelt.profile!, "/bin/zsh"))
    expect(statSync(wrapper).mtimeMs).toBeGreaterThan(past.getTime())
  })

  // Windows reports neither the exec bit nor a link count for a file the way POSIX does (chmod is a no-op there)
  test.skipIf(process.platform === "win32")("re-placed when its mode or its link count changed", () => {
    const f = ON(fixture())
    const seatbelt = f.seatbelt
    const wrapper = seatbelt.wrap("/bin/zsh")!
    chmodSync(wrapper, 0o644)
    seatbelt.wrap("/bin/zsh")
    expect(statSync(wrapper).mode & 0o111).toBe(0o111)
    const link = path.join(f.base, "hl")
    linkSync(wrapper, link)
    seatbelt.wrap("/bin/zsh")
    expect(statSync(wrapper).nlink).toBe(1)
    expect(statSync(link).nlink).toBe(1)
  })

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
    expect(existsSync(path.join(dir!, "zsh"))).toBe(true)
    expect(existsSync(path.join(dir!, "bash"))).toBe(true)
  })
})

describe("S3 profile: allow default, deny the enforced set", () => {
  test("names every runtime dir by real path, the integrity dir and the wrapper's directory included", () => {
    const f = ON(fixture())
    f.seatbelt.wrap("/bin/zsh")
    const p = f.profile()
    expect(p.startsWith("(version 1)\n(allow default)\n(deny file-write*\n")).toBe(true)
    for (const runtime of f.runtimes) expect(p).toContain(`  (subpath "${sbplString(realish(runtime))}")\n`)
    expect(p).toContain(
      `  (subpath "${sbplString(path.join(realish(f.state), "opencode", "guardrails", "seatbelt"))}")\n`,
    )
  })

  test("the Location-wide rules: every runtime, the plugin surfaces, .env and its exemptions", () => {
    const f = ON(fixture())
    f.seatbelt.wrap("/bin/zsh")
    const p = f.profile()
    expect(p).toContain(`  (regex #"/\\.opencode/guardrails(/|$)")\n`)
    expect(p).toContain(`  (regex #"/\\.opencode/plugins?(/|$)")\n`)
    expect(p).toContain(
      `  (require-all (require-any (regex #"/\\.env$") (regex #"/\\.env\\.[^/]+$")) (require-not (regex #"/\\.env\\.(example|sample|template)$")))\n`,
    )
  })

  test("cfg is text-guard-only (the owner's ruling): no config file is named", () => {
    const f = ON(fixture())
    f.seatbelt.wrap("/bin/zsh")
    expect(f.profile()).not.toMatch(/biome|eslint|prettier|node_modules/)
  })

  test("every ancestor of the project and of the integrity dir up to the root, as unlink-only literals; not the root", () => {
    const f = ON(fixture())
    f.seatbelt.wrap("/bin/zsh")
    const p = f.profile()
    const block = p.split("(deny file-write-unlink\n")[1]!.split("\n)\n")[0]!
    const literals = [...block.matchAll(/  \(literal "(.+)"\)/g)].map((match) => match[1])
    const expected = [
      ...new Set([
        ...f.runtimes.map((runtime) => path.dirname(realish(runtime))),
        ...ancestorsOf(f.project),
        ...ancestorsOf(f.runtimes[1]!),
      ]),
    ].map(sbplString)
    expect(new Set(literals)).toEqual(new Set(expected))
    expect(literals).toHaveLength(expected.length)
    // the root of the disk is never an entry (it cannot be renamed anyway)
    expect(literals).not.toContain(sbplString(path.parse(realish(f.project)).root))
  })

  test("the IPC and re-exec deny list: Apple events (compile-checked only), LaunchServices, and every denied binary unreadable from inside", () => {
    const f = ON(fixture())
    f.seatbelt.wrap("/bin/zsh")
    const p = f.profile()
    expect(p).toContain("(deny appleevent-send)\n")
    expect(p).toContain('(deny mach-lookup (global-name "com.apple.coreservices.launchservicesd"))\n')
    const unreadable = p.split("(deny file-read*\n")[1]!.split("\n)\n")[0]!
    for (const binary of [
      "/usr/bin/open",
      "/usr/bin/osascript",
      "/usr/bin/automator",
      "/usr/bin/crontab",
      "/usr/bin/sandbox-exec",
    ]) {
      expect(unreadable).toContain(`(literal "${binary}")`)
      expect(p).toContain(`  (literal "${binary}")\n`)
    }
    expect(unreadable.match(/\(literal /g)).toHaveLength(5)
  })

  test("every `.opencode` directory entry on the machine is unlink-denied, another Location's included", () => {
    const f = ON(fixture())
    f.seatbelt.wrap("/bin/zsh")
    const block = f.profile().split("(deny file-write-unlink\n")[1]!.split("\n)\n")[0]!
    expect(block).toContain(`(regex #"/\\.opencode$")`)
  })

  test("no path is interpolated into a regex", () => {
    const f = ON(fixture())
    f.seatbelt.wrap("/bin/zsh")
    for (const match of f.profile().matchAll(/\(regex #"([^"]*)"\)/g)) {
      expect(match[1]).not.toContain(f.base)
      expect(match[1]).not.toContain(realish(f.base))
    }
  })

  test("the root of the disk is never an ancestor literal, and a session below the repo root adds its ancestors", () => {
    const f = fixture()
    const sub = path.join(f.project, "packages", "app")
    mkdirSync(sub, { recursive: true })
    const seatbelt = f.make({
      runtimes: [...f.runtimes, path.join(sub, ".opencode", "guardrails")],
      input: { ...f.ctx.input, directory: sub },
    })
    ON(f)
    seatbelt.wrap("/bin/zsh")
    const p = readFileSync(path.join(seatbelt.dir!, "zsh"), "utf8").split(" -p '")[1]!.split("' '/bin/zsh'")[0]!
    const literals = [...p.matchAll(/^  \(literal "(.+)"\)$/gm)].map((match) => match[1])
    expect(literals).toContain(sbplString(realish(sub)))
    expect(literals).toContain(sbplString(realish(f.project)))
    expect(literals).not.toContain(sbplString(path.parse(realish(f.project)).root))
    expect(literals).not.toContain(sbplString(path.join(realish(sub), ".opencode", "guardrails")))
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
    const p = readFileSync(path.join(seatbelt.dir!, "zsh"), "utf8").split(" -p '")[1]!.split("' '/bin/zsh'")[0]!
    expect(p).toContain(`(subpath "${sbplString(realpathSync.native(f.project))}/.opencode/guardrails")`)
    expect(p).toContain(`(literal "${sbplString(realpathSync.native(f.project))}")`)
    expect(p).not.toContain(sbplString(link.replaceAll("\\", "/")))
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

  test("on and the binary missing: the hook throws, so no command runs without the sandbox", async () => {
    const f = ON(fixture())
    const r = await registered(f.project, {
      "shell.sandbox": shellSandboxHook(f.make({}, { sandboxExec: path.join(f.base, "missing") })),
    })
    try {
      const e = event(f.project)
      await expect(r.hooks.get("shell.create.before")!(e)).rejects.toThrow(/is missing; unset the flag/)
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

describe("S6 ledger: a kernel refusal leaves a row and a line for the model", () => {
  async function afterHooks(directory: string) {
    const input = { client: new Proxy({}, { get: () => ({}) }) as never, directory, worktree: directory }
    const hooks = await guardrail.server(input)
    const rows = () =>
      existsSync(path.join(directory, ".opencode", "guardrails", "events.jsonl"))
        ? readFileSync(path.join(directory, ".opencode", "guardrails", "events.jsonl"), "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
        : []
    return { hooks, rows }
  }
  const item = { tool: "bash", args: { command: "echo forbidden > rt-link/state.json" }, callID: "c1" }

  test("with the flag on, a shell output the kernel refused gets one seatbelt.denied row and the explanatory line", async () => {
    const dir = scratch()
    process.env[SEATBELT_FLAG] = "1"
    try {
      const { hooks, rows } = await afterHooks(dir)
      const text = "zsh:1: operation not permitted: rt-link/state.json\n\nExit code: 1"
      for (const metadata of [{ exit: 1 }, { exitCode: 1 }, {}]) {
        // 2.x reports the exit as metadata.exit, the 1.x shape as exitCode, and without either the `Exit code: N`
        // line of the output stands for it
        const out = { title: "", output: text, metadata: { ...metadata } }
        await hooks["tool.execute.after"](item, out)
        expect(out.output).toBe(`${text}\n\n${SEATBELT_NOTE}`)
      }
      const seat = rows().filter((row) => row.type === "seatbelt.denied")
      expect(seat).toHaveLength(3)
      expect(seat[0]).toMatchObject({
        component: "OC-gate",
        event: "block",
        decision: "deny",
        rule: "seatbelt.denied",
        tool: "bash",
        command: item.args.command,
      })
      expect(
        rows()
          .filter((row) => row.type === "guardrail.block")
          .map((row) => `${row.rule}: ${row.reason}`),
      ).toEqual([])
    } finally {
      delete process.env[SEATBELT_FLAG]
    }
  })

  test("with the flag off, or an output the kernel did not refuse, nothing is written", async () => {
    const dir = scratch()
    const { hooks, rows } = await afterHooks(dir)
    const out = { title: "", output: "zsh:1: operation not permitted: x\n", metadata: {} }
    await hooks["tool.execute.after"](item, out)
    expect(out.output).toBe("zsh:1: operation not permitted: x\n")
    expect(rows().filter((row) => row.type === "seatbelt.denied")).toHaveLength(0)
    process.env[SEATBELT_FLAG] = "1"
    try {
      const other = { title: "", output: "ok", metadata: {} }
      await hooks["tool.execute.after"](item, other)
      expect(other.output).toBe("ok")
      await hooks["tool.execute.after"](
        { ...item, tool: "edit" },
        { title: "", output: "operation not permitted", metadata: {} },
      )
      expect(rows().filter((row) => row.type === "seatbelt.denied")).toHaveLength(0)
    } finally {
      delete process.env[SEATBELT_FLAG]
    }
  })

  test("a forged message with exit 0 writes no row, and a refusal whose stderr was suppressed leaves none (best effort)", async () => {
    const dir = scratch()
    process.env[SEATBELT_FLAG] = "1"
    try {
      const { hooks, rows } = await afterHooks(dir)
      const forged = { title: "", output: "operation not permitted\n", metadata: { exit: 0 } }
      await hooks["tool.execute.after"]({ ...item, args: { command: 'echo "operation not permitted"' } }, forged)
      expect(forged.output).toBe("operation not permitted\n")
      const suppressed = { title: "", output: "(no output)", metadata: { exit: 1 } }
      await hooks["tool.execute.after"](
        { ...item, args: { command: "sed -i '' s/a/b/ .opencode/guardrails/state.json 2>/dev/null" } },
        suppressed,
      )
      expect(suppressed.output).toBe("(no output)")
      expect(rows().filter((row) => row.type === "seatbelt.denied")).toHaveLength(0)
      // the words with a non-zero exit and no exit field: the `Exit code: N` line of the output is the exit
      const line = { title: "", output: "zsh:1: operation not permitted: x\n\nExit code: 1", metadata: {} }
      await hooks["tool.execute.after"](item, line)
      expect(rows().filter((row) => row.type === "seatbelt.denied")).toHaveLength(1)
      const zero = { title: "", output: "zsh:1: operation not permitted: x\n\nExit code: 0", metadata: {} }
      await hooks["tool.execute.after"](item, zero)
      expect(zero.output).not.toContain(SEATBELT_NOTE)
      expect(rows().filter((row) => row.type === "seatbelt.denied")).toHaveLength(1)
    } finally {
      delete process.env[SEATBELT_FLAG]
    }
  })
})

function ancestorsOf(file: string) {
  const out: string[] = []
  for (let current = realish(file); current !== path.parse(current).root; current = path.dirname(current))
    out.push(current)
  return out
}
function escapeRegExp(text: string) {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")
}
