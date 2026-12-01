import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { GuardrailContext } from "./guardrail-context"
import { integrityDir } from "./guardrail-integrity"
import { cfg } from "./guardrail-patterns"

/**
 * The macOS seatbelt (opencode#412). guardrail-shell.ts judges the command's text, and a shell can name a file in
 * more spellings than a reader of text can follow (`S=sed; $S -i`, a symlink, `cd`, a variable). Here the kernel
 * refuses the write by path instead: every command of the model's shell tool runs under /usr/bin/sandbox-exec with a
 * profile that denies `file-write*` on the plugin-owned runtime dirs (the integrity dir included), the
 * policy-protected configuration files, and the two directories a rename would move a runtime out from under its
 * deny. Nothing else is denied: reads, the network, and every write outside those paths are as before. The text
 * guard stays as the second layer, for other platforms and for a macOS without sandbox-exec.
 *
 * `shell` is swapped, never `command`: core runs its permission scan on `invocation.command` after the hooks
 * (packages/core/src/shell.ts `create`), and wrapping the text would turn each command into one
 * `/usr/bin/sandbox-exec …` word that matches none of the profile's allow rules and none of its deny rules. The
 * wrapper's basename is the real shell's, so core keeps building that shell's arguments (`+o nomatch -c` for zsh,
 * ShellSelect.args) and parsing the command in its dialect.
 *
 * Measured on macOS 27.2.1 (the PR of #412): `(regex …)` folds case on APFS, `^` must open the pattern (`(?i)`
 * does not compile), a `\.` is written as such (a `\\.` compiles and matches nothing), and a `(?!…)` lookahead
 * silently stops the nested matches, so `node_modules` is excluded with `require-not`. Package managers must be
 * able to write a `biome.json` that a dependency ships.
 */

/** `1` turns the seatbelt on; the launcher pins it before it reads a `.env` (bin/opencode-guardrails). */
export const SEATBELT_FLAG = "OPENCODE_GUARDRAILS_SEATBELT"
const SANDBOX_EXEC = "/usr/bin/sandbox-exec"
const PROFILE = "guardrail.sb"

export type SeatbeltOptions = {
  env: Record<string, string | undefined>
  platform: string
  /** The sandbox-exec binary; a macOS without it keeps the text guard alone. */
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

export type SeatbeltPaths = {
  runtimes: readonly string[]
  directory: string
  worktree: string
  /** Where the profile and the wrapper are generated, under the integrity dir. */
  dir: string
}

const literal = (file: string) => `(literal "${realish(file).replaceAll('"', '\\"')}")`

/**
 * `(^|/)name$` on a path relative to the worktree (guardrail-patterns cfg, judged by deny(file, "edit")) becomes
 * `^<worktree>/([^/]+/)*name$` on the absolute path, at any depth but not under a `node_modules` component.
 */
function configRule(rule: RegExp, worktree: string) {
  const body = rule.source
    .replace(/^\(\^\|\\\/\)/, "")
    .replace(/\$$/, "")
    .replaceAll("\\/", "/")
  const pattern = `^${realish(worktree)}/([^/]+/)*${body}$`.replaceAll('"', '\\"')
  return `(require-all (regex #"${pattern}") (require-not (regex #"/node_modules/")))`
}

/** The directories a runtime dir sits in: renaming one moves the runtime out from under its deny (the root of the disk cannot be renamed). */
function ancestors(directory: string, worktree: string) {
  return [...new Set([directory, worktree])].flatMap((project) => {
    const real = realish(project)
    if (real === path.parse(real).root) return []
    return [path.join(real, ".opencode"), real]
  })
}

export function seatbeltProfile({ runtimes, directory, worktree, dir }: SeatbeltPaths) {
  const filters = [
    ...runtimes.map((runtime) => `(subpath "${realish(runtime).replaceAll('"', '\\"')}")`),
    ...cfg.map((rule) => configRule(rule, worktree)),
    ...ancestors(directory, worktree).map(literal),
    // self-protection: the profile and the wrapper
    `(subpath "${realish(dir).replaceAll('"', '\\"')}")`,
  ]
  return (
    [`(version 1)`, `(allow default)`, `(deny file-write*`, ...filters.map((filter) => `  ${filter}`), `)`].join("\n") +
    "\n"
  )
}

/** Two lines: the interpreter applies the profile to itself and becomes the real shell, so no process stays behind. */
export function wrapperText(sandboxExec: string, profile: string, shell: string) {
  const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`
  return `#!/bin/sh\nexec ${quote(sandboxExec)} -f ${quote(profile)} ${quote(shell)} "$@"\n`
}

/** Writes `text` to `file` through a rename, so a process still executing the old file keeps it; equal content is left alone. */
function place(file: string, text: string, mode: number) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  if (existsSync(file) && readFileSync(file, "utf8") === text) return
  const next = `${file}.${process.pid}.tmp`
  writeFileSync(next, text, { mode })
  chmodSync(next, mode)
  renameSync(next, file)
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

  /** One directory per distinct set of paths, named by the profile's hash, so a session finds the last one in place. */
  function install() {
    const seatbelt = path.join(realish(integrityDir(env)), "seatbelt")
    const profile = seatbeltProfile({ runtimes: ctx.runtimes, ...ctx.input, dir: seatbelt })
    const generated = path.join(seatbelt, createHash("sha256").update(profile).digest("hex").slice(0, 16))
    place(path.join(generated, PROFILE), profile, 0o644)
    return generated
  }

  return {
    get dir() {
      return dir
    },
    /** The wrapper to run `shell` under, or undefined when the seatbelt is off, not on this platform, or not installed. */
    wrap(shell: string) {
      const name = path.basename(shell)
      if (!seatbeltEnabled(env) || platform !== "darwin" || !existsSync(sandboxExec) || !name || name === "..")
        return undefined
      dir ??= install()
      const wrapper = path.join(dir, name)
      place(wrapper, wrapperText(sandboxExec, path.join(dir, PROFILE), shell), 0o755)
      return wrapper
    },
  }
}

/** The 1.x hook the adapter calls from shell.create.before: `out.shell` is the wrapper when the seatbelt is on. */
export function shellSandboxHook(seatbelt: ReturnType<typeof createSeatbelt>) {
  return (item: { shell: string }, out: { shell?: string }) => {
    const shell = seatbelt.wrap(item.shell)
    if (shell !== undefined) out.shell = shell
  }
}
