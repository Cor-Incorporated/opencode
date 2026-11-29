import fs from "node:fs"
import path from "path"
import { commandName, noComments, rawSegments, shellWords } from "./guardrail-shell-words"

/**
 * The two sed judges of the runtime guard (opencode#351, #353, #352). `sedInPlace` feeds `bash()`: is this command an
 * in-place sed, a write. `sedReadOnly` is the positive shape in which a sed that names the runtime may run: everything
 * it accepts only reads. What it does not accept is refused.
 */

/**
 * `sed` with an in-place flag. Plain mode (no `eval` / `sh -c` / `$'…'` / `$(…)` / backtick) reads the command as the
 * shell hands it to sed: quotes and backslash escapes hold words together, a comment never reaches it, and only whole
 * words are flags, so a `-i` inside a script is text and a `sed` among the arguments of rg / grep is a search term
 * (#352 items 6, 7 and 8). Every other command may run the `sed` among its arguments (`xargs sed -i`, `find -exec
 * sed -i`, `timeout 5 sed -i`), so a sed word followed by a flag word is a write wherever it stands. Code mode — and
 * anything the tokenizer does not follow — keeps the old conservative shape: the quotes are stripped first, so a sed
 * inside `sh -c "…"` is seen, and the flag may sit anywhere in the segment (opencode#351, #353 acceptance P2-1: `-n
 * -i ''`, `-E -n -i`, `-ni`, `-i.bak`, BSD `-I`, `--in-place` and every GNU prefix of it, `--i` included).
 */
export function sedInPlace(cmd: string) {
  if (codeMode(cmd)) {
    return unescapeShell(noComments(cmd))
      .replace(/["'`]/g, " ")
      .split(/[;&|\n()]/)
      .some((segment) => /(?:^|[\s/])g?sed\s(?:.*\s)?(?:-[a-z]*i|--i[a-z-]*(?:=\S*)?(?=\s|$))/i.test(segment))
  }
  return rawSegments(cmd).some((segment) => {
    const searcher = /^(?:rg|grep|egrep|fgrep)$/.test(commandName(segment))
    if (searcher) return /`|\$\(/.test(segment) // a search term, not a command — unless a substitution runs in it
    const words = shellWords(segment)
    if (words === null) return true // a quote left open or a trailing backslash: not a shape we can judge
    // any path that ends in sed runs sed (`./sed` too); the read shape's command word is stricter (sedWord)
    return words.some(
      (word, i) => /(?:^|.*\/)g?sed$/.test(word.text) && words.slice(i + 1).some((w) => sedInPlaceFlag(w.text)),
    )
  })
}

/**
 * `eval`, `sh -c` and the like (their quoted text is code), `$'…'` / `$"…"` (bash decodes those before the command
 * runs, and the escapes defeat a tokenizer), or a command substitution (it runs whatever it holds): the conservative
 * shape judges them.
 */
function codeMode(cmd: string) {
  return /(?:^|[\s;&|(])(?:eval|(?:sh|bash|zsh)\s+-c)\b/i.test(cmd) || /\$['"(]|`/.test(cmd)
}

/**
 * An in-place flag word as getopt reads it: `-i`, `-I`, `-i.bak`, `-ni`, or `--i…` (`--i` is GNU getopt_long's
 * unambiguous prefix of --in-place). A letter that takes an argument (`-e`, `-f`, `-l`) ends the cluster, so
 * `-finit.sed` is a script file (#352 item 4). A word the shell still changes (`-$X`, `-?`: an expansion or a glob
 * may name -i) is not judged: a write.
 */
function sedInPlaceFlag(text: string) {
  if (!text.startsWith("-")) return false
  if (text.startsWith("--")) return /^--i/.test(text)
  if (/[$`*?[\]{}]/.test(text)) return true
  if (!/^-[a-zA-Z]/.test(text)) return false
  for (const c of text.slice(1)) {
    if (c === "i" || c === "I") return true
    if (c === "e" || c === "f" || c === "l") return false
    if (!/[a-zA-Z]/.test(c)) return false
  }
  return false
}

/** The sed the read shape accepts as the command: `sed`, `gsed`, `/usr/bin/sed` (a plain path), after quote removal. */
export function sedWord(text: string) {
  return /^(?:\/[\w./-]*\/)?g?sed$/.test(text)
}

/**
 * The shape of sed accepted as a read of the runtime (opencode#353 round 3, owner decision (A) 2026-10-24; widened
 * 2026-11-29 with the owner's approval on #352, now that #354 detects a write this misses): `sed [-n|--quiet|--silent]
 * [-E|-r] [-s] [-u] [-z] [-e <script>…] [-f <file>…] [--] <script> <path>…`. Rounds 1 and 2 enumerated the shapes
 * that spell `-i` and the acceptance found five more each time, so the allowance stays positive: every option is one of
 * the listed ones (a cluster naming any other letter, or an unknown long option, is not a read), and the script — a word
 * or a `-f` file's content — must be a sed program that only reads (`sedScriptReads`), with no `#`, NUL or CR, and no
 * `$` the shell could expand (a single-quoted word keeps `$` literal: it is sed's last line). Paths stay bare words.
 * A `-f` file is a bare path (the shell changes nothing on the way) that is read from `base`, the directory the shell
 * runs in; a relative one with no known base is not a read. The file is judged as it is now and run as it is then: a
 * concurrent writer can still swap it in between (a shell that has one running), which #354's file record is the
 * backstop for. What this does not accept is refused as before.
 */
export function sedReadOnly(segment: string, base: string | null) {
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
    if (text.startsWith("-") || /[`#\u0000\r]/.test(text) || (/\$/.test(text) && !script.single && !script.file))
      return false
    if (!sedScriptReads(text)) return false
  }
  return words.slice(i).every((word) => /^[\w./~+][\w./~+-]*$/.test(word.text))
}

/**
 * A `-f` script file: the bytes of a regular file up to a limit, read where sed reads it — through a symlinked
 * directory too, so `link/../x` is the file sed opens, not the one a lexical `..` names (Codex review of #408). The
 * last component itself must not be a link. The name holds no `..`: after a symlinked directory the kernel applies
 * `..` to the link's target (`link/../x` opened evil/x for real sed while a lexical resolve named x), and neither
 * realpath of Bun agreed with the kernel on this device, so such a name is not a read.
 */
function scriptFile(file: string, base: string | null) {
  const full = path.isAbsolute(file) ? file : base === null ? null : path.resolve(base, file)
  if (full === null) return null
  try {
    const stats = fs.lstatSync(full)
    const bytes = fs.readFileSync(full)
    if (stats.isSymbolicLink() || !stats.isFile() || stats.size > 1 << 20 || bytes.length > 1 << 20) return null
    return bytes.toString("utf8")
  } catch {
    return null
  }
}

/**
 * A path the shell hands over unchanged: no space, `$` or glob in it, no `..` segment, and no leading `~` (the shell
 * expands that; elsewhere, as in a Windows short name, it is an ordinary character). An absolute Windows path counts
 * with forward slashes only (a backslash is an escape for the tokenizer).
 */
function barePath(text: string) {
  return /^(?:[A-Za-z]:\/[\w./~+-]*|\/[\w./~+-]*|[\w.+][\w./~+-]*)$/.test(text) && !text.split("/").includes("..")
}

/**
 * A sed script that only reads, judged line by line as sed reads it. Every line is short: BSD sed cuts a longer one
 * into two command lines, so `b` + 2047 blanks + `w file` runs the `w` (Codex review of #408). No `#`, NUL or CR.
 * Every command on a line — after its optional address(es) and `!` — is one of the print / hold / branch / control
 * commands, `y`, or an `s` whose flags carry no `w` / `e`. A `/…/` part is read the way sed reads it: `\x` is an
 * escape, and a `[…]` bracket expression (a `]` right after `[` or `[^` is literal) may hold the delimiter, so a
 * delimiter inside one does not end the part, and nothing after an unclosed `[` is taken for a command (real BSD and
 * GNU sed wrote the file behind `/a[/:/]/w file` and `s/a[/]x/b/w file` while a `/`-only scanner saw a label). A label
 * ends at a blank, `;`, `}` or `#` (GNU; BSD takes the rest of the line), and what follows it on the line is judged as
 * commands (GNU ran `w file` behind `:x w file`). Anything else (the `w` / `W` / `r` / `R` / `e` commands, `s///w`,
 * `s///e`, an address or delimiter this does not parse) is not a read.
 */
function sedScriptReads(script: string) {
  if (/[\u0000#\r]/.test(script)) return false
  return script.split("\n").every((line) => Buffer.byteLength(line) <= 1000 && lineReads(line))
}

/** One line of commands: `;` separates them, `{` and `}` group them. */
function lineReads(line: string) {
  let rest: string | null = line
  for (let guard = 0; guard < 256 && rest !== null; guard++) {
    rest = rest.replace(/^[ \t]+/, "")
    if (rest === "") return true
    if (rest.startsWith(";")) {
      rest = rest.slice(1)
      continue
    }
    const addressed = address(rest)
    if (addressed === null) return false
    rest = addressed.replace(/^[ \t]*!?[ \t]*/, "")
    const c = rest[0]
    if (c === undefined) return false
    if ("pPlLnNdDhHgGxqQ={}".includes(c)) rest = rest.slice(1)
    // a label: GNU sed skips the blanks before it and ends it at a blank, `;`, `}` or `#` (BSD takes the line)
    else if ("btT:".includes(c)) rest = rest.slice(1).replace(/^[ \t]*[^ \t;}#]*/, "")
    else if (c === "s" || c === "y") rest = substitution(rest, c)
    else return false
  }
  return false
}

/**
 * The rest of the line after an optional address (`12`, `$`, `/regex/` with `I` / `M` flags) and an optional second
 * one after `,`, `~` or `+`; null when a `/regex/` does not close on the line. What follows an address and is none of
 * these is left for the command (so GNU's `0~2` is not a read).
 */
function address(rest: string) {
  const first = afterAddress(rest)
  if (first === null) return null
  const second = /^[ \t]*[,~+][ \t]*(?=\d|\$|\/)/.exec(first)
  if (!second) return first
  const after = afterAddress(first.slice(second[0].length))
  return after === null ? null : after.replace(/^[ \t]+/, "")
}

function afterAddress(text: string) {
  if (text.startsWith("/")) {
    const end = regexEnd(text, 0, "/")
    return end === -1 ? null : text.slice(end).replace(/^[IM]+/, "")
  }
  return text.replace(/^(?:\d+|\$)/, "")
}

/** The rest of the line after `s/…/…/[flags]` or `y/…/…/` with any delimiter; null when a part does not close. */
function substitution(rest: string, c: string) {
  const d = rest[1]
  if (d === undefined || /[\s\\\w]/.test(d)) return null
  const pattern = regexEnd(rest, 1, d) // past the delimiter that closes the pattern and opens the replacement
  const replacement = pattern === -1 ? -1 : regexEnd(rest, pattern - 1, d)
  if (replacement === -1) return null
  const flags = c === "s" ? /^[gpIimM0-9]*/.exec(rest.slice(replacement))![0] : ""
  return rest.slice(replacement + flags.length)
}

/**
 * The index just past the delimiter that closes the part opening at `text[i]`: `\x` is an escape, and a `[…]`
 * bracket expression may hold the delimiter. A class never reaches further than the first `]` that does not open it,
 * which is how GNU sed reads it; whatever BSD sed reads into a class beyond that is not a command for the judge
 * either. -1 when the part does not close on this line.
 */
function regexEnd(text: string, i: number, d: string) {
  for (let j = i + 1; j < text.length; j++) {
    const c = text[j]
    if (c === "\\") j++
    else if (c === d) return j + 1
    else if (c === "[") {
      j += text[j + 1] === "^" ? 2 : 1
      if (text[j] === "]") j++
      while (j < text.length && text[j] !== "]") j++
      if (text[j] !== "]") return -1
    }
  }
  return -1
}

/**
 * The words the shell hands to the command, for the parts quoting can hide: `\-i`, `-\i`, `\sed`, `s\ed` (a backslash
 * outside quotes escapes the next character and vanishes) and `$'-i'` / `$'\x2di'` (ANSI-C quoting, decoded by bash
 * before the command runs). Single-quoted text is kept as written. opencode#353 acceptance P1-1 / P1-2: real BSD sed
 * rewrote state.json through each of these while the check saw no `-i` or no `sed`.
 */
function unescapeShell(cmd: string) {
  const ansi = cmd.replace(/\$'((?:[^'\\]|\\.)*)'/g, (_, body: string) => {
    const decoded = body.replace(/\\(x[0-9a-fA-F]{1,2}|[0-7]{1,3}|.)/g, (m: string, esc: string) => {
      if (esc[0] === "x") return String.fromCharCode(parseInt(esc.slice(1), 16))
      if (/^[0-7]+$/.test(esc)) return String.fromCharCode(parseInt(esc, 8))
      return (
        (
          { n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", f: "\f", v: "\v", e: "\x1b", E: "\x1b" } as Record<
            string,
            string
          >
        )[esc] ?? esc
      )
    })
    return `'${decoded.replace(/'/g, "")}'`
  })
  let out = ""
  let quote = ""
  for (let i = 0; i < ansi.length; i++) {
    const ch = ansi[i]
    if (quote === "'") {
      if (ch === "'") quote = ""
      out += ch
    } else if (quote === '"') {
      // double-quoted text is kept as written (`"\-i"` reaches sed as a literal `\-i`); `\"` does not close the quote
      if (ch === "\\" && i + 1 < ansi.length) out += ch + ansi[++i]
      else {
        if (ch === '"') quote = ""
        out += ch
      }
    } else if (ch === "\\" && i + 1 < ansi.length) out += ansi[++i]
    else {
      if (ch === "'" || ch === '"') quote = ch
      out += ch
    }
  }
  return out
}
