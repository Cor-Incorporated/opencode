import { homedir } from "os"
import path from "path"
import type { GuardrailContext } from "./guardrail-context"
import { bash } from "./guardrail-patterns"
import { sedReadOnly } from "./guardrail-sed"
import { commandName, noComments, rawSegments, shellWords, unquoted } from "./guardrail-shell-words"

/**
 * Additive shell checks for the plugin-owned runtime (opencode#349). guardrail-access.ts keeps the workdir and text
 * checks it had before and ORs these on top, so they can only add a block, never remove one (#350 review).
 *
 * A shell can change or name its directory in more ways than this can follow, so it does not track which `cd` runs: a
 * `cd` segment in any spelling (`builtin cd`, `\cd`, `X=1 cd`, `c'd'`, `c\d`), CDPATH, `git -C` and `$(…)` all count
 * as a possible change. When the command could change directory at all, every path token is a candidate base,
 * combined up to three deep, together with the workdir and the home dir. The command reaches the runtime when any
 * candidate base, or any token resolved at one, is a runtime dir or lies inside one. Without a directory change only
 * a path strictly inside the runtime counts, plus a glob that can match it, plus a dir-target writer (cp, mv, rm,
 * tar, find -delete, …) naming the runtime or its parent: the bare dir under `mkdir -p`, `git check-ignore` or
 * `echo … >> .gitignore` is not a mutation. Quoted text with spaces is prose except under eval, `sh -c` and inline
 * interpreters, whose quoted code is read as tokens too.
 */
export function shellReachesRuntime(rt: Runtime, cmd: string, workdir: string) {
  const { text, tokens } = words(cmd)
  const start = path.resolve(rt.input.directory, workdir)
  if (writes(rt, text, start)) return true
  if (tokens.some((token) => rt.hidden(path.resolve(start, token)) || glob(rt, path.resolve(start, token)))) return true
  if (!moves(text) && !changesDirectory(cmd)) return false
  const bases = candidates(start, tokens)
  return bases.some(
    (base) =>
      rt.runtime(base) ||
      tokens.some((token) => rt.runtime(path.resolve(base, token)) || glob(rt, path.resolve(base, token))),
  )
}

/** eval, `sh -c`, and an inline interpreter: whose quoted code is read as tokens, not as prose. */
const INLINE_CODE =
  /(?:^|[\s;&|(])(?:eval|(?:sh|bash|zsh)\s+-c|(?:python3?|ruby|perl|node|bun|deno)\s+(?:-\w*[ce]\b|--eval\b|eval\b))/i

/**
 * Whether `cmd` writes through an output redirection other than `>&N` and `>/dev/null`, in any shape the mutating
 * pattern of guardrail-patterns does not see (`>>`, a quoted target). The redirect must show in both readings of the
 * command (see shellReadOnly), so a `>` inside quotes is none and `\'` hides none.
 */
function redirects(cmd: string) {
  const redirect = />(?!\s*(?:&\d|\/dev\/null\b))/
  const bare = unquoted(cmd).replace(/\d>&\d/g, "")
  const kept = noComments(cmd)
    .replace(/["']/g, "")
    .replace(/\d>&\d/g, "")
  return redirect.test(bare) && redirect.test(kept)
}

/** Whether `cmd` writes through a redirection: the plugin-loading surfaces are checked for it too (opencode#411). */
export function shellRedirects(cmd: string) {
  return redirects(cmd)
}

/** `cmd` with its prose set aside (`text`) and its path-like words, quoted code included (`tokens`). */
function words(cmd: string) {
  const expanded = expand(cmd)
  const text = INLINE_CODE.test(prose(expanded)) ? expanded : prose(expanded)
  const tokens = text
    .split(/[\s;&|(){}<>`'",=]+|\$\(/)
    .map((token) => token.replace(/\\/g, ""))
    .filter((token) => token !== "" && !token.startsWith("-"))
  return { text, tokens }
}

/**
 * The plugin-loading surface a command names (opencode#411), as the reason it is refused; undefined when it names none.
 * Every path token resolved at the workdir, and — when the command could change directory — at every base the cd
 * machinery above finds, is handed to `where.planted`. The caller decides what counts as a write (guardrail-access.ts).
 */
export function shellNamesSurface(
  where: Pick<GuardrailContext, "input" | "planted">,
  cmd: string,
  workdir: string,
): string | undefined {
  const { text, tokens } = words(cmd)
  const start = path.resolve(where.input.directory, workdir)
  const named = (base: string) => tokens.map((token) => path.resolve(base, token)).find((file) => where.planted(file))
  const hit =
    named(start) ??
    (moves(text) || changesDirectory(cmd) ? candidates(start, tokens).map(named).find(Boolean) : undefined)
  return hit ? where.planted(hit) : undefined
}

/**
 * Read-only only when no segment writes: every segment is a cd or a listed reader, and nothing is redirected.
 * `base` is the directory the shell runs in, for a relative sed `-f` script file; null when that is not known.
 */
export function shellReadOnly(cmd: string, base: string | null) {
  if (bash(cmd)) return false
  if (/\bsed\b.*['"\s;{}/][wW]\s+\S/.test(cmd)) return false // sed's `w file` command writes
  // a command substitution runs whatever it holds, quoted or not; a read never needs one here (Codex review: the
  // quote state inside `"$(…)"` could not be tracked safely, so the whole command is not a read — ADR-012)
  if (/\$\(|`|\$['"]/.test(cmd)) return false // nor is `$'…'` / `$"…"` quoting (its escapes defeat a quote tracker)
  // a here-document's body is not the shell's code, and a read of the runtime never needs one
  if (/<</.test(unquoted(cmd).replaceAll("<<<", ""))) return false
  if (redirects(cmd)) return false
  // sed is judged on the raw segment (its quoted script intact): prose() would drop `'/review state/p'` and leave
  // the path in the script's place (review of #353 round 3, P2). Segments are cut outside quotes only, and every
  // segment's command is read once, from its own words: the cd that gives up a relative `-f` file's base is the same
  // cd the segment judge skips (`X='one<newline>two' cd sub` is a cd for the shell, for bash runs the command after
  // an assignment whatever it holds — Codex review of #408, round 2; the text `cd` elsewhere is an argument: `: cd;
  // sed -n -f x` reads x where it stands).
  const segments = rawSegments(cmd).map((raw) => ({ raw, name: commandName(raw) }))
  const scriptBase = segments.some(({ name }) => directoryChangers.test(name)) ? null : base
  return segments.every(({ raw, name }) => {
    // find's primaries are read from its words (`'-delete'` is the primary)
    const segment = (shellWords(raw) ?? []).map((word) => word.text).join(" ")
    // a find word the shell still changes (`P=-delete; find . $P`) may name a primary that writes
    if (name === "find")
      return (
        !findWrite.test(segment) &&
        !(shellWords(raw) ?? []).some((word) => [...word.text].some((c, k) => !word.fromSingle[k] && /[$*?{[]/.test(c)))
      )
    if (name === "sed" || name === "gsed") return sedReadOnly(raw, scriptBase) // gsed is judged the same way
    return readers.test(name)
  })
}

/** The primaries of find that write: -delete, -exec, -ok, the -fprint family, -fls (a listing written to a file). */
export const findWrite = /\s-(?:delete|exec|execdir|ok|okdir|fprint\w*|fls)\b/i
const directoryChangers = /^(?:cd|chdir|pushd|popd)$/
const readers =
  /^(?:|cd|pushd|popd|ls|cat|grep|egrep|fgrep|rg|pwd|stat|wc|head|tail|test|\[|readlink|file|du|true|:|fi|done|esac|jq|cut|tr|nl|shasum|md5|strings|realpath|basename|dirname)$/ // no uniq (an output operand), no base64 (-o)

type Runtime = Pick<GuardrailContext, "input" | "runtime" | "hidden" | "runtimes">

/** A dir-target writer naming the runtime, something inside it, or the dir that holds it. */
function writes(rt: Runtime, text: string, base: string) {
  return segments(text).some((segment) => {
    const name = commandName(segment)
    const writer = /^(?:cp|mv|rm|rmdir|rsync|install|ln|ditto|tar|unzip|chmod|chown)$/.test(name)
    if (!writer && !(name === "find" && findWrite.test(segment))) return false
    return segment
      .split(/\s+/)
      .filter((token) => token !== "" && !token.startsWith("-"))
      .some((token) => rt.runtime(path.resolve(base, token)) || rt.runtime(path.resolve(base, token, "guardrails")))
  })
}

/** `.opencode/guard*` style globs: true when a leading part of the pattern can match a runtime dir. */
function glob(rt: Runtime, file: string) {
  if (!/[*?[]/.test(file)) return false
  const parts = file.replaceAll("\\", "/").split("/")
  return parts.some((_, i) => {
    const prefix = parts.slice(0, i + 1).join("/")
    return (
      /[*?[]/.test(prefix) && rt.runtimes.some((dir) => new Bun.Glob(prefix.toLowerCase()).match(dir.toLowerCase()))
    )
  })
}

/** The workdir, home and every token resolved at every base found so far, three rounds deep (CDPATH, nested cd). */
function candidates(start: string, tokens: string[]) {
  const seen = new Set([start, homedir()])
  for (const _ of [1, 2, 3]) {
    for (const base of [...seen]) {
      for (const token of tokens) {
        if (seen.size >= 512) return [...seen]
        seen.add(path.resolve(base, token))
      }
    }
  }
  return [...seen]
}

/**
 * A `cd`, `pushd`, `popd` or zsh's `chdir` segment in any spelling the shell runs as one (`c\d`, `c'd'`,
 * `builtin cd`, `X=1 cd`), and only in command position: `: cd` and `echo cd` move nothing.
 */
function changesDirectory(cmd: string) {
  return rawSegments(cmd).some((raw) => directoryChangers.test(commandName(raw)))
}

/** true when the command could change its directory or run something in another one. */
function moves(text: string) {
  return /(?:^|[^\w.\/-])(?:cd|pushd|popd)(?![\w.-])|\bCDPATH\b|\$\(|`|(?:^|\s)(?:-C|--directory|--git-dir|--work-tree)(?:[\s=]|$)/i.test(
    text,
  )
}

/** `$NAME` / `${NAME}` replaced with the value assigned in the same command (`D=x; … $D/…`). */
function expand(cmd: string) {
  const vars = new Map(
    [...cmd.matchAll(/(?:^|[\s;&|(])(?:export\s+)?([A-Za-z_]\w*)=([^\s;&|)]*)/g)].map((m) => [m[1], m[2]]),
  )
  return cmd.replace(/\$\{?([A-Za-z_]\w*)\}?/g, (whole, name: string) => vars.get(name) ?? whole)
}

/** Quoted text with spaces (commit messages, PR bodies) is prose; quotes pair left to right. */
function prose(cmd: string) {
  return cmd.replace(/"[^"]*"|'[^']*'/g, (quoted) => (/\s/.test(quoted) ? " " : quoted))
}

function segments(text: string) {
  return text.split(/&&|\|\||[;|&\n(){}]|\b(?:then|else|elif|do)\b/)
}
