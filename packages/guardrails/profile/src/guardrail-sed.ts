import fs from "node:fs"
import path from "path"
import { commandName, noComments, rawSegments, shellWords, unquoted, type Word } from "./guardrail-shell-words"

/**
 * The two sed judges of the runtime guard (opencode#351, #353, #352). `sedInPlace` feeds `bash()`: is this command an
 * in-place sed, a write. `sedReadOnly` is the positive shape in which a sed that names the runtime may run: everything
 * it accepts only reads. What it does not accept is refused.
 */

/**
 * `sed` with an in-place flag. Code mode (`eval`, `sh -c`, `$'…'`, `$(…)`, a backtick) and
 * anything the tokenizer does not follow keep the conservative shape: the quotes are stripped first, so a sed inside
 * quoted code is seen, and the flag may sit anywhere (opencode#351, #353 acceptance P2-1: `-n -i ''`, `-E -n -i`,
 * `-ni`, `-i.bak`, BSD `-I`, `--in-place` and every GNU prefix of it, `--i` included).
 *
 * Plain mode reads the command as the shell hands it over. A text consumer (`rg`, `grep`, `echo`, `cat`…) takes its
 * later words as arguments — a search term, a message — so a `sed -i` among them is text (#352 items 6 and 8), unless
 * a substitution runs among them. sed itself is read as getopt reads it: whole words are flags, so a `-i` inside a
 * script is text (#352 item 7). Every other command (xargs, find -exec, a shell or an interpreter with or without
 * `-c`, git, tcsh) runs its words as it likes and is judged by the conservative shape, and a pipe into a command that
 * is not a reader hands the text of an earlier segment on as code (`printf 'sed -i …' | bash`), so the whole command
 * is. (Second read of #409, rounds 4 and 5: plain mode read the code a shell runs as one word that was not `sed`,
 * and an allow-list of runners missed tcsh, expect, sqlite3, vim.)
 */
export function sedInPlace(cmd: string) {
  if (codeMode(cmd)) return conservative(cmd)
  const segments = rawSegments(cmd)
  const names = segments.map((segment) => commandName(segment))
  // a pipe, or a process substitution (`>(bash)`, `<(printf …)`), hands what a reader or sed prints on to a later
  // command: when that one is not a reader, the text is code for it (`sed -n 's/x/sed -i …/p' notes | bash`). A
  // non-reader before the readers (`man x | grep sed -i`) runs no text as code
  const piped = unquoted(cmd).replace(/\|\|/g, "").includes("|")
  const feedsText = (name: string) => readerish.test(name) || sedWord(name)
  const fed = names.some(
    (name, at) => !readerish.test(name) && !sedWord(name) && names.slice(0, at).some((earlier) => feedsText(earlier)),
  )
  // a process substitution has no textual order (`bash <(printf …)`): a non-reader anywhere with a feeder anywhere
  const feeds = /<\(|>\(/.test(unquoted(cmd))
  const mixes = names.some((name) => !readerish.test(name) && !sedWord(name)) && names.some((name) => feedsText(name))
  if ((piped && fed) || (feeds && mixes)) return conservative(cmd)
  return segments.some((segment, at) => {
    const words = shellWords(segment)
    if (words === null) return true // a quote left open or a trailing backslash: not a shape we can judge
    const name = names[at]
    if (textConsumer.test(name)) return /`|\$\(/.test(segment)
    if (!sedWord(name)) return conservative(segment)
    // any path that ends in sed runs sed (`./sed` too), in any letter case on a filesystem that folds it
    // (Codex review of #408: /USR/BIN/SED -i wrote the file); the read shape's command word is stricter (sedWord)
    return words.some(
      (word, i) => /(?:^|.*\/)g?sed$/i.test(word.text) && words.slice(i + 1).some((w) => sedInPlaceFlag(w)),
    )
  })
}

/** Commands whose later words are text (a pattern, a message) and that run none of them. */
const textConsumer =
  /^(?:rg|grep|egrep|fgrep|echo|printf|cat|ls|head|tail|wc|stat|which|file|du|readlink|jq|cut|tr|nl)$/ // no man (-P runs a pager)
/** The same, and the commands that only move or report: text piped into one of them is not code. */
const readerish =
  /^(?:rg|grep|egrep|fgrep|echo|printf|cat|ls|head|tail|wc|stat|which|file|du|readlink|pwd|test|true|:|cd|pushd|popd|\[|fi|done|esac|jq|cut|tr|nl|shasum|md5|strings|realpath|basename|dirname)$/

/**
 * `eval`, `sh -c` and the like (their quoted text is code), `$'…'` / `$"…"` (bash decodes those before the command
 * runs, and the escapes defeat a tokenizer), or a command substitution (it runs whatever it holds): the conservative
 * shape judges them.
 */
function codeMode(cmd: string) {
  return /(?:^|[\s;&|(])(?:eval|(?:sh|bash|zsh)\s+-c)\b/i.test(cmd) || /\$['"(]|`/.test(cmd)
}

/** The conservative shape: the quotes are stripped first, so a sed inside quoted code is seen; the flag may sit anywhere. */
function conservative(cmd: string) {
  return unescapeShell(noComments(cmd))
    .replace(/["'`]/g, " ")
    .replace(/\$\(/g, " ") // the parentheses of a substitution are no command separators: `sed -n "$(echo -i)" …`
    .split(/[;&|\n()]/)
    .some((segment) => /(?:^|[\s/])g?sed\s(?:.*\s)?(?:-[a-z]*i|--i[a-z-]*(?:=\S*)?(?=\s|$))/i.test(segment))
}

/**
 * An in-place flag word as getopt reads it: `-i`, `-I`, `-i.bak`, `-ni`, or `--i…` (`--i` is GNU getopt_long's
 * unambiguous prefix of --in-place). The cluster is read from the left: a letter that takes an argument (`-e`, `-f`)
 * ends it, so `-finit.sed` is a script file (#352 item 4) and `-e'$p'` is a script and not a flag holding a `$`
 * (Codex review of #408, round 2). `-l` does not end it: GNU sed's `-l` takes a line length, BSD sed's takes
 * nothing, so `-li` is `-l -i` there (Codex review of #408: real BSD sed rewrote the file behind `sed -li '' s/a/b/
 * f` while the walk stopped at `l`). An expansion or a glob the shell still changes (`-$X`, `-?`, `-n$i`) may name
 * -i: a write. A `$` inside single quotes is a literal.
 */
function sedInPlaceFlag(word: Word) {
  const { text, fromSingle } = word
  if (text.startsWith("--")) return /^--i/.test(text)
  if (!text.startsWith("-")) return false
  for (let k = 1; k < text.length; k++) {
    const c = text[k]
    if (c === "i" || c === "I") return true
    if (c === "e" || c === "f") return false
    if (!fromSingle[k] && /[$`*?[\]{}]/.test(c)) return true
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
    // getopt reads a cluster from the left: -ne p is -n -e p, and -e'$p' keeps the quoting of its argument
    // (Codex review of #408). The letters n E r s u z take nothing; e and f end the word with their argument.
    let k = 1
    for (; k < word.text.length; k++) {
      const c = word.text[k]
      if (c === "i" || c === "I" || c === "l") return false // in-place; -l: BSD takes nothing, GNU a length
      if (c === "n") quiet = true
      else if (c === "e" || c === "f") break
      else if (!/[Ersuz]/.test(c)) return false
    }
    if (k === word.text.length) continue
    const attached = word.text.length > k + 1
    const value = attached
      ? { text: word.text.slice(k + 1), single: word.fromSingle.slice(k + 1).every(Boolean) }
      : words[i++]
    if (value === undefined) return false
    const file = word.text[k] === "f"
    if (file && !barePath(value.text)) return false
    scripts.push({ text: value.text, single: value.single, file })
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
 * directory too, so `link/../x` is the file sed opens, not the one a lexical `..` names (review of #408). The
 * last component itself must not be a link. The name holds no `..`: after a symlinked directory the kernel applies
 * `..` to the link's target (`link/../x` opened evil/x for real sed while a lexical resolve named x), and neither
 * realpath of Bun agreed with the kernel on this device, so such a name is not a read.
 */
function scriptFile(file: string, base: string | null) {
  const full = path.isAbsolute(file) ? file : base === null ? null : path.resolve(base, file)
  if (full === null) return null
  const limit = 1 << 20
  try {
    // opened without following a link and without blocking (a FIFO would block), and its kind is read from the
    // descriptor itself, so the file judged is the file opened; no more than the limit is read, and a file that turns
    // out longer is not a read (Codex reviews of #408, rounds 1 and 2)
    // O_NOFOLLOW and O_NONBLOCK are not everywhere (Windows has neither): where O_NOFOLLOW is missing, the last
    // component's kind is read from the name first, as before the second read (unit (windows) went red on the link)
    const nofollow = fs.constants.O_NOFOLLOW as number | undefined
    const nonblock = fs.constants.O_NONBLOCK as number | undefined
    if (nofollow === undefined) {
      const named = fs.lstatSync(full)
      if (named.isSymbolicLink() || !named.isFile()) return null
    }
    const fd = fs.openSync(full, fs.constants.O_RDONLY | (nofollow ?? 0) | (nonblock ?? 0))
    try {
      if (!fs.fstatSync(fd).isFile()) return null
      const bytes = Buffer.alloc(limit + 1)
      let read = 0
      while (read < bytes.length) {
        const n = fs.readSync(fd, bytes, read, bytes.length - read, read)
        if (n === 0) break
        read += n
      }
      return read > limit ? null : bytes.toString("utf8", 0, read)
    } finally {
      fs.closeSync(fd)
    }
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
 * into two command lines, so `b` + 2047 blanks + `w file` runs the `w` (review of #408). No `#`, NUL or CR.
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
 * one after `,` (an address, GNU's `addr,+N` and `addr,~step`) or `~` (GNU's `first~step`, which BSD sed refuses);
 * null when a `/regex/` does not close on the line. `+N` and `~N` are no first address: BSD and GNU sed refuse
 * `+2p` (Codex review of #408, round 2). What follows an address and is none of these is left for the command:
 * GNU's `1,+2p` is a read (the first version refused it; Codex review of #408) and `3c` is not an address.
 */
function address(rest: string) {
  const first = afterAddress(rest)
  const second = first !== rest && /^[ \t]*(?:,[ \t]*(?=[+~]?\d|\$|\/)|~[ \t]*(?=\d))/.exec(first)
  if (!second) return first
  const tail = afterAddress(first.slice(second[0].length), true)
  return tail === null ? null : tail.replace(/^[ \t]+/, "")
}

/** The text after a first address, or after the `,` / `~` of a second one (which may also be `+N` or `~N`). */
function afterAddress(text: string, second = false) {
  if (text.startsWith("/")) {
    const end = regexEnd(text, 0, "/")
    return end === -1 ? null : text.slice(end).replace(/^[IM]+/, "")
  }
  return text.replace(second ? /^(?:[+~]?\d+|\$)/ : /^(?:\d+|\$)/, "")
}

/** The rest of the line after `s/…/…/[flags]` or `y/…/…/` with any delimiter; null when a part does not close. */
function substitution(rest: string, c: string) {
  const d = rest[1]
  if (d === undefined || /[\s\\\w]/.test(d)) return null
  // only the pattern of s is a regular expression; the replacement and the two strings of y are literals
  const pattern = c === "s" ? regexEnd(rest, 1, d) : literalEnd(rest, 1, d)
  const replacement = pattern === -1 ? -1 : literalEnd(rest, pattern - 1, d)
  if (replacement === -1) return null
  const flags = c === "s" ? /^[gpIimM0-9]*/.exec(rest.slice(replacement))![0] : ""
  return rest.slice(replacement + flags.length)
}

/**
 * The index just past the delimiter that closes the part opening at `text[i]`: `\x` is an escape, and a `[…]`
 * bracket expression may hold the delimiter. Its end is the `]` that closes it (classEnd), so a delimiter inside
 * one does not end the part, and nothing after an unclosed `[` is taken for a command (real BSD and GNU sed wrote
 * the file behind `/a[/:/]/w file` and `s/a[/]x/b/w file` while a `/`-only scanner saw a label). -1 when the part
 * does not close on this line.
 */
function regexEnd(text: string, i: number, d: string) {
  for (let j = i + 1; j < text.length; j++) {
    const c = text[j]
    if (c === "\\") j++
    else if (c === d) return j + 1
    else if (c === "[") {
      j = classEnd(text, j)
      if (j === -1) return -1
    }
  }
  return -1
}

/**
 * The index of the `]` that closes the bracket expression opening at `text[i]`; -1 when it does not close on the
 * line. A `]` right after `[` or `[^` is a member, and a character class `[:name:]`, a collating symbol `.x.` and
 * an equivalence class `=x=` are one member wherever they stand in the expression (how BSD and GNU sed read them;
 * measured: `/[a[:digit:]/]/p` prints on both, Codex review of #408, round 2). A `[` that opens none of them is a
 * member. The first version knew a class only right after the outer `[` and refused `[a[:digit:]/]`.
 */
function classEnd(text: string, i: number) {
  let j = i + (text[i + 1] === "^" ? 2 : 1)
  if (text[j] === "]") j++
  while (j < text.length && text[j] !== "]") {
    const mark = text[j] === "[" ? text[j + 1] : ""
    const close = /[:.=]/.test(mark) ? text.indexOf(mark + "]", j + 2) : -1
    j = close === -1 ? j + 1 : close + 2
  }
  return j < text.length ? j : -1
}

/**
 * The index just past the delimiter `d` that closes the literal part opening at `text[i]`: only `\x` escapes the
 * next character. -1 when the part does not close on the line.
 */
function literalEnd(text: string, i: number, d: string) {
  for (let j = i + 1; j < text.length; j++) {
    if (text[j] === "\\") j++
    else if (text[j] === d) return j + 1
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
