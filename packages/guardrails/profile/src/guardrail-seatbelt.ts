import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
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
 *     `automator`, `crontab`, `sandbox-exec`). * Nothing else is denied: reads, the network, and every write outside those paths are as before. The linter and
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
 * (the deny is by literal path) but cannot loosen this profile. Apple events are denied for the same reason — a
 * copied `open` still cannot ask another application to run something through them.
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
    "(deny file-write-unlink",
    ...[...new Set(entries)].map((entry) => `  (literal "${sbplString(entry)}")`),
    ")",
    "(deny appleevent-send)",
    // a copy of sandbox-exec made inside: exec'd under another name the kernel still kills its sandbox_apply (measured:
    // Killed: 9), and the copy itself is refused here
    `(deny file-read* (literal "${SANDBOX_EXEC}"))`,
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
    writeFileSync(next, text, { mode })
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
    throw new Error(`${SEATBELT_FLAG}=1 but ${sandboxExec} is missing; unset the flag to run without the sandbox`)
  }

  /** One directory per distinct profile, named by its hash, so a Location finds the last one in place. */
  function install() {
    const seatbelt = path.join(realish(integrityDir(env)), "seatbelt")
    profile = seatbeltProfile({ runtimes: ctx.runtimes, ...ctx.input, integrity: integrityDir(env), dir: seatbelt })
    return path.join(seatbelt, createHash("sha256").update(profile).digest("hex").slice(0, 16))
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
