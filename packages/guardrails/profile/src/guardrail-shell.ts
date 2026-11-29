import fs from "node:fs"
import { homedir } from "os"
import path from "path"
import type { GuardrailContext } from "./guardrail-context"
import { bash, rawSegments, sedWord, shellWords } from "./guardrail-patterns"

/**
 * Additive shell checks for the plugin-owned runtime (opencode#349). guardrail-access.ts keeps the workdir and text
 * checks it had before and ORs these on top, so they can only add a block, never remove one (#350 review).
 *
 * A shell can change or name its directory in more ways than this can parse (`builtin cd`, `\cd`, `X=1 cd`, `( cd … )`,
 * `if cd …`, `cd -`, `popd`, CDPATH, `git -C`, `$(…)`), so it does not track which `cd` runs. When the command could
 * change directory at all, every path token is a candidate base, combined up to three deep, together with the workdir
 * and the home dir. The command reaches the runtime when any candidate base, or any token resolved at one, is a runtime
 * dir or lies inside one. Without a directory change only a path strictly inside the runtime counts, plus a glob that
 * can match it, plus a dir-target writer (cp, mv, rm, tar, find -delete, …) naming the runtime or its parent: the bare
 * dir under `mkdir -p`, `git check-ignore` or `echo … >> .gitignore` is not a mutation. Quoted text with spaces is
 * prose except under eval, `sh -c` and inline interpreters, whose quoted code is read as tokens too.
 */
export function shellReachesRuntime(rt: Runtime, cmd: string, workdir: string) {
  const expanded = expand(cmd)
  const code = /(?:^|[\s;&|(])(?:eval|(?:sh|bash|zsh)\s+-c|(?:python3?|ruby|perl|node|bun|deno)\s+(?:-\w*[ce]\b|--eval\b|eval\b))/i.test(prose(expanded))
  const text = code ? expanded : prose(expanded)
  const tokens = text
    .split(/[\s;&|(){}<>`'",=]+|\$\(/)
    .map((token) => token.replace(/\\/g, ""))
    .filter((token) => token !== "" && !token.startsWith("-"))
  const start = path.resolve(rt.input.directory, workdir)
  if (writes(rt, text, start)) return true
  if (tokens.some((token) => rt.hidden(path.resolve(start, token)) || glob(rt, path.resolve(start, token)))) return true
  if (!moves(text)) return false
  const bases = candidates(start, tokens)
  return bases.some((base) => rt.runtime(base) || tokens.some((token) => rt.runtime(path.resolve(base, token)) || glob(rt, path.resolve(base, token))))
}

/**
 * Read-only only when no segment writes: every segment is a cd or a listed reader, and nothing is redirected.
 * `base` is the directory the shell runs in, for a relative sed `-f` script file; null when that is not known.
 */
export function shellReadOnly(cmd: string, base: string | null = ".") {
  if (bash(cmd)) return false
  if (/\bsed\b.*['"\s;{}/][wW]\s+\S/.test(cmd)) return false // sed's `w file` command writes
  // a command substitution runs whatever it holds, quoted or not; a read never needs one here (Codex review: the
  // quote state inside `"$(…)"` could not be tracked safely, so the whole command is not a read — ADR-012)
  if (/\$\(|`|\$['"]/.test(cmd)) return false // nor is `$'…'` / `$"…"` quoting (its escapes defeat a quote tracker)
  const text = prose(cmd)
  if (/>(?!\s*(?:&\d|\/dev\/null\b))/.test(text.replace(/\d>&\d/g, ""))) return false
  // sed is judged on the raw segment (its quoted script intact): prose() would drop `'/review state/p'` and leave the
  // path in the script's place (Codex review of #353 round 3, P2). Segments are cut outside quotes only. A relative
  // `-f` file is read where the shell runs, and a `cd` in the command moves that: the file is then not judged.
  const scriptBase = moves(prose(cmd)) ? null : base
  return rawSegments(cmd).every((raw) => {
    const segment = prose(raw)
    const name = command(segment)
    if (name === "find") return !/\s-(?:delete|exec|execdir|ok|okdir|fprint\w*)\b/.test(segment)
    if (name === "sed") return sedReadOnly(raw, scriptBase)
    return /^(?:|cd|pushd|popd|ls|cat|grep|egrep|fgrep|rg|pwd|stat|wc|head|tail|test|\[|readlink|file|du|true|:|fi|done|esac)$/.test(name)
  })
}

/**
 * The shape of sed accepted as a read of the runtime (opencode#353 round 3, owner decision (A) 2026-10-24; widened
 * 2026-11-29 with the owner's approval on #352, now that #354 detects a write this misses): `sed [-n|--quiet|--silent]
 * [-E|-r] [-s] [-u] [-z] [-e <script>…] [-f <file>…] [--] <script|file> <path>…`. Rounds 1 and 2 enumerated the shapes
 * that spell `-i` and the acceptance found five more each time, so the allowance stays positive: every option is one of
 * the listed ones (a cluster naming any other letter, or an unknown long option, is not a read), and the script — a word
 * or a `-f` file's content — must be a sed program that only reads (`sedScriptReads`, unchanged), with no `#`, no backtick
 * and no `$` the shell could expand (a single-quoted word keeps `$` literal: it is sed's last line). Paths stay bare
 * words. A `-f` file is a bare path (the shell changes nothing on the way) that is read from `base`, the directory the
 * shell runs in; a relative one with no known base is not a read. The file is judged as it is now and run as it is
 * then: a concurrent writer can still swap it in between (a shell that has one running), which #354's file record
 * is the backstop for. What this does not accept is refused as before.
 */
export function sedReadOnly(segment: string, base: string | null = ".") {
  const words = shellWords(segment)
  if (words === null) return false
  if (!sedWord(words[0]?.text ?? "")) return false
  const scripts: { text: string; single: boolean; file: boolean }[] = []
  let quiet = false
  let i = 1
  // the options run until the first operand (`--` included); -e / -f take the rest of the word, or the next one
  for (let word = words[i]; word !== undefined && word.text.length > 1 && word.text.startsWith("-"); word = words[i]) {
    i++
    if (word.text === "--") break
    if (word.text.startsWith("--")) {
      if (/^--(?:quiet|silent)$/.test(word.text)) quiet = true
      else if (!/^--(?:separate|unbuffered|null-data)$/.test(word.text)) return false
      continue
    }
    // getopt clusters: a letter that takes an argument ends the word with it, so -finit.sed is a script file.
    const letters = word.text.replace(/^-/, "")
    if (!/^[ef]/.test(letters)) {
      if (/i/i.test(letters)) return false
      if (!/^[nErsuz]+$/.test(letters)) return false
      if (letters.includes("n")) quiet = true
      continue
    }
    const value = letters.length > 1 ? { text: letters.slice(1), single: false } : words[i++]
    if (value === undefined) return false
    const file = letters[0] === "f"
    if (file && !barePath(value.text)) return false
    scripts.push({ ...value, file })
  }
  const operand = words[i]
  if (scripts.length === 0) {
    if (operand === undefined) return false
    scripts.push({ ...operand, file: false })
    i++
  }
  if (!quiet) return false
  for (const script of scripts) {
    // A script from a file is read from disk: it is what sed runs, so it is judged like a given script.
    const text = script.file ? scriptFile(script.text, base) : script.text
    if (text === null) return false
    if (text.startsWith("-") || /[`#]/.test(text) || (/\$/.test(text) && !script.single && !script.file)) return false
    if (!sedScriptReads(text)) return false
  }
  return words.slice(i).every((word) => /^[\w./~+][\w./~+-]*$/.test(word.text))
}

/** A `-f` script file: the bytes of a regular file up to a limit, resolved at the directory the shell runs in. */
function scriptFile(file: string, base: string | null) {
  const full = path.isAbsolute(file) ? file : base === null ? null : path.resolve(base, file)
  if (full === null) return null
  let stats
  try {
    stats = fs.lstatSync(full)
  } catch {
    return null
  }
  if (stats.isSymbolicLink() || !stats.isFile() || stats.size > 1 << 20) return null
  try {
    return fs.readFileSync(full, "utf8")
  } catch {
    return null
  }
}

/**
 * A sed script that only reads: every command, after its optional address(es) and `!`, is one of the print / hold /
 * branch / control commands, `y`, or an `s` whose flags carry no `w` or `e`, with any delimiter. Anything else (the
 * `w` / `W` / `r` / `R` / `e` commands, `s///w file`, `s///e`, an address or delimiter this does not parse) is not a
 * read (Codex review of round 3: `'1w file'` and `s:a:b:w file` had slipped past a `/`-only flag check).
 */
function sedScriptReads(script: string) {
  const addr = String.raw`(?:\d+|\$|/(?:[^/\\]|\\.)*/)[IM]*`
  const prefix = new RegExp(String.raw`^\s*(?:${addr}(?:\s*[,~+]\s*(?:${addr}|\d+))?\s*)?!?\s*`)
  let rest = script
  for (let guard = 0; guard < 256 && rest.trim() !== ""; guard++) {
    rest = rest.slice((prefix.exec(rest) ?? [""])[0].length)
    const c = rest[0]
    if (c === undefined) return true
    if ("pPlnNdDhHgGxqQ={}".includes(c)) rest = rest.slice(1)
    else if ("btT:".includes(c)) rest = rest.replace(/^.[^;\n]*/, "")
    else if (c === "s" || c === "y") {
      const d = rest[1]
      if (d === undefined || /[\s\\\n\w]/.test(d)) return false
      const lit = d.replace(/[.*+?^${}()|[\]\\\/-]/g, "\\$&")
      const part = String.raw`(?:[^\\${lit}]|\\.)*`
      const m = new RegExp(String.raw`^${c}${lit}${part}${lit}${part}${lit}([gpIimM0-9]*)`).exec(rest)
      if (!m) return false
      rest = rest.slice(m[0].length)
    } else return false
    rest = rest.replace(/^\s*(?:;\s*|\n\s*)*/, "")
  }
  return rest.trim() === ""
}

type Runtime = Pick<GuardrailContext, "input" | "runtime" | "hidden" | "runtimes">

/** A path the shell hands over unchanged: no space, `~`, `$` or glob in it. */
function barePath(text: string) {
  return /^(?:\/[\w./+-]*|[\w.+][\w./+-]*)$/.test(text)
}

/** A dir-target writer naming the runtime, something inside it, or the dir that holds it. */
function writes(rt: Runtime, text: string, base: string) {
  return segments(text).some((segment) => {
    const name = command(segment)
    const writer = /^(?:cp|mv|rm|rmdir|rsync|install|ln|ditto|tar|unzip|chmod|chown)$/.test(name)
    if (!writer && !(name === "find" && /\s-(?:delete|exec|execdir|ok|okdir)\b/.test(segment))) return false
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
    return /[*?[]/.test(prefix) && rt.runtimes.some((dir) => new Bun.Glob(prefix.toLowerCase()).match(dir.toLowerCase()))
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

/** true when the command could change its directory or run something in another one. */
function moves(text: string) {
  return /(?:^|[^\w.\/-])(?:cd|pushd|popd)(?![\w.-])|\bCDPATH\b|\$\(|`|(?:^|\s)(?:-C|--directory|--git-dir|--work-tree)(?:[\s=]|$)/i.test(text)
}

/** `$NAME` / `${NAME}` replaced with the value assigned in the same command (`D=x; … $D/…`). */
function expand(cmd: string) {
  const vars = new Map([...cmd.matchAll(/(?:^|[\s;&|(])(?:export\s+)?([A-Za-z_]\w*)=([^\s;&|)]*)/g)].map((m) => [m[1], m[2]]))
  return cmd.replace(/\$\{?([A-Za-z_]\w*)\}?/g, (whole, name: string) => vars.get(name) ?? whole)
}

/** Quoted text with spaces (commit messages, PR bodies) is prose; quotes pair left to right. */
function prose(cmd: string) {
  return cmd.replace(/"[^"]*"|'[^']*'/g, (quoted) => (/\s/.test(quoted) ? " " : quoted))
}

function segments(text: string) {
  return text.split(/&&|\|\||[;|&\n(){}]|\b(?:then|else|elif|do)\b/)
}

/** The command a segment runs, after assignments and wrappers: `FOO=1 builtin \cd` → `cd`, `/bin/CP` → `cp`. */
function command(segment: string) {
  const skip = /^(?:[A-Za-z_]\w*=\S*|builtin|command|sudo|env|exec|nohup|time|export|if|while|until|!)$/
  const word = segment.trim().split(/\s+/).map((w) => w.replace(/['"\\]/g, "")).find((w) => w !== "" && !skip.test(w)) ?? ""
  return path.basename(word).toLowerCase()
}
