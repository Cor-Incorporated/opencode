import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  type Stats,
} from "node:fs"
import path from "node:path"
import type { GuardrailContext } from "./guardrail-context"
import { integrityDir } from "./guardrail-integrity"

/**
 * The macOS seatbelt (opencode#412). guardrail-shell.ts judges the command's text, and a shell can name a file in
 * more spellings than a reader of text can follow (`S=sed; $S -i`, a symlink, `cd`, a variable). Here the kernel
 * refuses the write by path instead: every command of the model's shell tool runs under /usr/bin/sandbox-exec with a
 * profile that denies, for any Location:
 *   - writes into any `.opencode/guardrails` (the runtime of every project, other worktrees of the repo included),
 *     into this Location's integrity dir and its parent, and into the generated wrapper's directory;
 *   - the removal or rename of every directory that holds one of those, up to the root (`file-write-unlink` only:
 *     `chmod -R`, `rsync -a` and `touch` on those directories still pass — a `file-write*` there broke them, measured);
 *   - writes into `.env` files (as the text guard's `sec` reads them, examples excepted) and into `.opencode/plugin(s)`
 *     (the TUI scans those on its own, opencode#411);
 *   - Apple events, and the exec of the binaries that would run something outside the sandbox (`open`, `osascript`,
 *     `automator`, `crontab`, `sandbox-exec`); none of them can be copied from inside (`file-read*` denied on each),
 *     and the LaunchServices lookup is denied too (`mach-lookup` on `com.apple.coreservices.launchservicesd`;
 *     text-checked only, K0: the K2 controls stayed green under it, but no row drives a binary into that lookup, and
 *     on the macos-15 runner it did not stop a copy of `open` placed before the sandbox — see the open points below).
 *     `appleevent-send` is compile-checked only (K0): every binary that could send one is denied exec, and none was
 *     driven to send one in a test. * Nothing else is denied: reads, the network, and every write outside those paths are as before. The linter and
 * formatter configuration (`cfg`) is text-guard-only by the owner's ruling: a kernel deny on a tracked config breaks
 * git's restore of it (`unable to unlink old 'biome.json'`) and scaffolders mid-generation. The text guard stays as
 * the second layer everywhere.
 *
 * `shell` is swapped, never `command`: core runs its permission scan on `invocation.command` after the hooks
 * (packages/core/src/shell.ts `create`), and wrapping the text would turn each command into one
 * `/usr/bin/sandbox-exec …` word that matches none of the profile's allow rules and none of its deny rules. The
 * wrapper's basename is the real shell's, so core keeps building that shell's arguments (`+o nomatch -c` for zsh,
 * ShellSelect.args) and parsing the command in its dialect.
 *
 * The profile is embedded in the wrapper (`sandbox-exec -p`), never written as a file: a file would be placed once
 * per server and re-read by every exec, so a hard link made to it outside the sandbox could rewrite it from inside
 * and the next command would run unsandboxed (second read of #418). The wrapper is re-placed before every command
 * (content, mode and link count compared, written through a rename), so a link made to it names a dead inode.
 *
 * Seatbelt sandboxes are monotonic: a `sandbox_init` inside intersects with the one in force and can only remove
 * rights. That is what stands behind the `sandbox-exec` exec deny: a copied binary under another name can be exec'd
 * (the deny is by literal path) but cannot loosen this profile — measured on macOS 27.2.1, where a copy made before
 * the sandbox was killed (Killed: 9) when it tried, and on a macos-15 runner, where it exited 71 with
 * `sandbox_apply: Operation not permitted`. A copy of `open` exec'd from inside was killed the same way on 27.2.1
 * and the copy itself is refused now, for every denied binary; **a copy of `open` made before the sandbox ran with
 * exit 0 on the macos-15 runner** (the LaunchServices lookup deny in the profile did not stop it there) — an open
 * point, named in the README.
 *
 * Measured on macOS 27.2.1 (the PR of #412): `(regex …)` folds case on APFS, `^` must open the pattern (`(?i)` does
 * not compile), a `\.` is written as such inside `#"…"` (a `\\.` compiles and matches nothing), and a `(?!…)`
 * lookahead silently stops the nested matches. No path is ever interpolated into a regex: paths go into `subpath`
 * and `literal` strings, with `\` and `"` escaped.
 */

/** `1` turns the seatbelt on; the launcher pins it before it reads a `.env` (bin/opencode-guardrails). */
export const SEATBELT_FLAG = "OPENCODE_GUARDRAILS_SEATBELT"
const SANDBOX_EXEC = "/usr/bin/sandbox-exec"
/** Exec'd inside the sandbox these would run something outside it; the deny is by literal path. */
const NO_EXEC = ["/usr/bin/open", "/usr/bin/osascript", "/usr/bin/automator", "/usr/bin/crontab", SANDBOX_EXEC]

export type SeatbeltOptions = {
  env: Record<string, string | undefined>
  platform: string
  /** The sandbox-exec binary; with the flag on and the binary missing every command fails closed. */
  sandboxExec: string
}

export function seatbeltEnabled(env: Record<string, string | undefined>) {
  return env[SEATBELT_FLAG] === "1"
}

/**
 * The real path of `file`, whose last components may not exist yet (the worktree's runtime dir before the first team
 * run): the nearest existing ancestor is resolved and the rest is appended. A path with a non-directory in the
 * middle is returned resolved, which is what the plugin would have built anyway.
 */
export function realish(file: string) {
  let current = path.resolve(file)
  const tail: string[] = []
  for (;;) {
    try {
      return path.join(realpathSync.native(current), ...tail)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || path.dirname(current) === current)
        return path.resolve(file)
      tail.unshift(path.basename(current))
      current = path.dirname(current)
    }
  }
}

/** `file` and every directory above it up to (not including) the root: the entries a rename of which moves what it holds. */
export function ancestors(file: string) {
  const out: string[] = []
  for (let current = realish(file); current !== path.parse(current).root; current = path.dirname(current))
    out.push(current)
  return out
}

/** An SBPL string (`\` and `"` escaped); exported so a test compares the generated text the same way. A path never goes into a `#"…"` regex. */
export const sbplString = (text: string) => text.replaceAll("\\", "\\\\").replaceAll('"', '\\"')

export type SeatbeltPaths = {
  runtimes: readonly string[]
  directory: string
  worktree: string
  integrity: string
  /** Where the wrapper is generated, under the integrity dir. */
  dir: string
}

export function seatbeltProfile({ runtimes, directory, worktree, integrity, dir }: SeatbeltPaths) {
  const writes = [
    ...runtimes.map((runtime) => `(subpath "${sbplString(realish(runtime))}")`),
    // every Location's runtime, another worktree's included
    `(regex #"/\\.opencode/guardrails(/|$)")`,
    // the plugin-loading surfaces the TUI scans on its own (opencode#411)
    `(regex #"/\\.opencode/plugins?(/|$)")`,
    // .env and .env.*, the examples and templates excepted (guardrail-patterns sec and secEnvExempt)
    `(require-all (require-any (regex #"/\\.env$") (regex #"/\\.env\\.[^/]+$")) (require-not (regex #"/\\.env\\.(example|sample|template)$")))`,
    // self-protection: the wrapper's directory
    `(subpath "${sbplString(realish(dir))}")`,
  ]
  const entries = [
    ...runtimes.map((runtime) => path.dirname(realish(runtime))),
    ...ancestors(directory),
    ...ancestors(worktree),
    ...ancestors(integrity),
  ]
  return [
    "(version 1)",
    "(allow default)",
    "(deny file-write*",
    ...writes.map((write) => `  ${write}`),
    ")",
    // every `.opencode` entry anywhere: another Location's can be renamed away and written under its new name otherwise
    "(deny file-write-unlink",
    `  (regex #"/\\.opencode$")`,
    ...[...new Set(entries)].map((entry) => `  (literal "${sbplString(entry)}")`),
    ")",
    // compile-checked only (K0): every binary that could send one is denied exec below
    "(deny appleevent-send)",
    // LaunchServices: `open` reaches it over Mach, and any other binary can too; measured with every K2 control green
    `(deny mach-lookup (global-name "com.apple.coreservices.launchservicesd"))`,
    // a copy made inside: exec'd under another name the kernel still refuses its sandbox_apply (measured: Killed: 9 on
    // macOS 27.2.1, exit 71 on a macos-15 runner), and the copy itself is refused here for every denied binary
    "(deny file-read*",
    ...NO_EXEC.map((binary) => `  (literal "${binary}")`),
    ")",
    "(deny process-exec",
    ...NO_EXEC.map((binary) => `  (literal "${binary}")`),
    ")",
  ].join("\n")
}

/**
 * The wrapper: the interpreter applies the embedded profile to itself and becomes the real shell, so no process
 * stays behind and no profile file exists to be swapped.
 */
export function wrapperText(sandboxExec: string, profile: string, shell: string) {
  const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`
  return `#!/bin/sh\nexec ${quote(sandboxExec)} -p ${quote(profile)} ${quote(shell)} "$@"\n`
}

/** Windows reports neither a POSIX mode nor a link count for a file; there the bytes alone say whether it is the file. */
const sameFile = (current: Stats, mode: number) =>
  process.platform === "win32" || (current.nlink === 1 && (current.mode & 0o777) === mode)

/**
 * Writes `text` to `file` unless what is there is exactly that (bytes, mode, a plain file with one name), through a
 * rename, so a process still executing the old file keeps it and a link made to the old file names a dead inode.
 */
function place(file: string, text: string, mode: number, flag: string) {
  try {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const current = lstatSync(file, { throwIfNoEntry: false })
    if (current?.isFile() && sameFile(current, mode) && readFileSync(file, "utf8") === text) return
    const next = `${file}.${process.pid}.tmp`
    // A link planted at the temporary name before the sandbox would be followed by the write; unlink it first (the
    // link, not its target), and refuse to create the file if anything is still there
    rmSync(next, { force: true })
    writeFileSync(next, text, { mode, flag: "wx" })
    chmodSync(next, mode)
    renameSync(next, file)
  } catch (error) {
    const cause = error as NodeJS.ErrnoException
    throw new Error(
      `${flag}=1 but the seatbelt wrapper could not be written under ${path.dirname(file)} (${cause.code ?? cause.message}); ` +
        "unset the flag to run without the sandbox, or make the XDG state directory writable",
    )
  }
}

export function createSeatbelt(
  ctx: Pick<GuardrailContext, "runtimes" | "input">,
  given: Partial<SeatbeltOptions> = {},
) {
  const { env, platform, sandboxExec } = {
    env: process.env,
    platform: process.platform,
    sandboxExec: SANDBOX_EXEC,
    ...given,
  }
  let dir: string | undefined
  let profile: string | undefined

  /** Failing closed: the operator asked for the sandbox and it cannot be had, so no command runs without it. */
  function installed() {
    if (platform === "darwin" && existsSync(sandboxExec)) return
    if (platform !== "darwin")
      throw new Error(`${SEATBELT_FLAG}=1 is macOS only (sandbox-exec); unset the flag on ${platform}`)
    throw new Error(`${SEATBELT_FLAG}=1 but ${sandboxExec} is missing; unset the flag to run without the sandbox`)
  }

  /**
   * One directory per distinct profile, named by its hash, so a Location finds the last one in place. A `seatbelt`
   * directory that is not what it seems (a symlink planted at the name before the sandbox) would move the wrapper
   * out from under the deny, so the generated directory must resolve to itself.
   */
  /** The two failures of `install()`, named apart: a link planted at the directory's name, and a directory that cannot be made. */
  function unwritable(seatbelt: string, error: unknown) {
    const cause = error as NodeJS.ErrnoException
    return new Error(
      `${SEATBELT_FLAG}=1 but the seatbelt directory could not be made under ${seatbelt} (${cause.code ?? cause.message}); ` +
        "unset the flag to run without the sandbox, or make the XDG state directory writable",
    )
  }

  function install() {
    const seatbelt = path.join(realish(integrityDir(env)), "seatbelt")
    profile = seatbeltProfile({ runtimes: ctx.runtimes, ...ctx.input, integrity: integrityDir(env), dir: seatbelt })
    const generated = path.join(seatbelt, createHash("sha256").update(profile).digest("hex").slice(0, 16))
    // a link planted at the name before the sandbox would move the wrapper out from under the deny: refuse before
    // anything is created through it
    let linked: boolean
    try {
      linked = lstatSync(seatbelt, { throwIfNoEntry: false })?.isSymbolicLink() ?? false
    } catch (error) {
      throw unwritable(seatbelt, error)
    }
    if (linked)
      throw new Error(
        `${SEATBELT_FLAG}=1 but ${seatbelt} is a link, not the plugin's directory; unset the flag, or remove the link`,
      )
    try {
      mkdirSync(generated, { recursive: true, mode: 0o700 })
      if (realpathSync.native(generated) !== generated)
        throw new Error(`resolves elsewhere (${realpathSync.native(generated)})`)
    } catch (error) {
      throw unwritable(seatbelt, error)
    }
    return generated
  }

  return {
    /** The flag is on: a command that ran went through the wrapper (a missing binary throws first). */
    get on() {
      return seatbeltEnabled(env)
    },
    get dir() {
      return dir
    },
    get profile() {
      return profile
    },
    /** The wrapper to run `shell` under, or undefined when the seatbelt is off or `shell` names nothing. */
    wrap(shell: unknown) {
      if (!seatbeltEnabled(env) || typeof shell !== "string" || shell === "") return undefined
      const name = path.basename(shell)
      if (!name || name === "..") return undefined
      installed()
      dir ??= install()
      const wrapper = path.join(dir, name)
      place(wrapper, wrapperText(sandboxExec, profile!, shell), 0o755, SEATBELT_FLAG)
      return wrapper
    },
  }
}

/** The 1.x hook the adapter calls from shell.create.before: `out.shell` is the wrapper when the seatbelt is on. */
export function shellSandboxHook(seatbelt: ReturnType<typeof createSeatbelt>) {
  return (item: { shell: unknown }, out: { shell?: string }) => {
    const shell = seatbelt.wrap(item.shell)
    if (shell !== undefined) out.shell = shell
  }
}

/** What the kernel says when it refuses a write; zsh and Python spell it in lower case. */
export const KERNEL_REFUSAL = /operation not permitted/i
/** Appended to the tool output so the model knows which layer refused, and why no text rule did. */
export const SEATBELT_NOTE =
  "[guardrails] the seatbelt denied a write to a protected path; the text guard did not judge this command"

/**
 * Best effort: the shell printed the kernel's refusal and the command did not succeed. The exit code is the tool's
 * (`metadata.exit` as 2.x reports it, `exitCode` in the 1.x shape), else the `Exit code: N` line of the output. A
 * command that prints the words and exits 0 forges nothing; a refusal whose stderr was suppressed leaves no row.
 */
export function kernelRefusal(output: string, metadata: Record<string, unknown>) {
  if (!KERNEL_REFUSAL.test(output)) return false
  const exit = metadata.exit ?? metadata.exitCode
  return typeof exit === "number" ? exit !== 0 : /^Exit code: [1-9]\d*$/m.test(output)
}
