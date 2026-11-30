/**
 * The shell's reading of a command, for the guards that must see its words: where its segments are, what each one
 * runs, and the words the shell hands to a command. The shell's expansions are not done: a guard that cannot judge
 * around a `$`, a backtick or `$(` refuses the command.
 */

/**
 * The command's segments, cut at unquoted `;`, `|`, `&`, `(`, `)`, newline, a `{` in command position and a `}` that
 * stands as a word of its own (a brace group: `x; { y; }`, `if { y; }; then …`; a brace inside a word, as in
 * `sed -En /a{2}/p` or `${x}`, is part of that word — review of #408), and the then / else / elif / do words. A
 * keyword cuts only where a command can start (right after such a cut), never inside a command's arguments: `sed -n
 * else -i p` keeps its flag (review of #408). A keyword inside quotes does not cut (`sed -n '/do work/p'` is one
 * segment). A `#` outside quotes, after a blank, an operator or the start of a line, runs to the end of the line and
 * its quotes mean nothing; a brace is neither, so `x}#literal` keeps its `#` (Codex reviews of #353 round 3: `# '`
 * swallowed the next line; of #408: a CR, a form feed or a non-breaking space is not a blank for the shell, so
 * `:\r#` is a word and what follows is not a comment). Command substitutions are not tracked here: shellReadOnly
 * refuses any command that holds one.
 */
export function rawSegments(cmd: string) {
  const out: string[] = []
  let cur = ""
  let quote = ""
  let escaped: boolean = false // the last character appended came from a backslash escape (`x\ #` is not a comment)
  const cut = () => {
    out.push(cur)
    cur = ""
  }
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd.charAt(i)
    const wasEscaped: boolean = escaped
    escaped = false
    if (quote === "'") {
      if (ch === "'") quote = ""
      cur += ch
    } else if (ch === "\\" && cmd[i + 1] === "\n") {
      i++ // a line continuation vanishes before the shell reads the word (Codex review: `-de\<newline>lete` hid -delete)
      escaped = wasEscaped // `x\ \<newline>#` — the escaped space still precedes the `#`
    } else if (ch === "\\") {
      cur += ch + (cmd[++i] ?? "")
      escaped = true
    } else if (quote === '"') {
      if (ch === '"') quote = ""
      cur += ch
    } else if (ch === "#" && !wasEscaped && /(?:^|[ \t;|&()\n])$/.test(cur)) {
      // a comment runs to the end of the line and its quotes mean nothing (Codex review: `# '` swallowed the next line)
      while (i + 1 < cmd.length && cmd[i + 1] !== "\n") i++
    } else if (/[;|&()\n]/.test(ch)) cut()
    else if (ch === "{" && startsCommand(cur)) cut()
    else if (ch === "}" && cur.trim() === "" && !/[\w$]/.test(cmd[i + 1] ?? "")) cut()
    else if (cur.trim() === "" && /^(?:then|else|elif|do)\b/.test(cmd.slice(i))) {
      cut()
      i += /^(?:then|else|elif|do)/.exec(cmd.slice(i))![0].length - 1
    } else {
      if (ch === "'" || ch === '"') quote = ch
      cur += ch
    }
  }
  cut()
  return out
}

/**
 * True when the segment read so far holds nothing a command is made of: only blanks, operators and the reserved words
 * after which one starts (`if {`, `then {`, `do {`, `! {`). A `{` there opens a brace group (Codex review of #408,
 * round 2: `if { grep sed -i /etc/hosts; }` was read as a command named `{`); elsewhere it is part of a word.
 */
function startsCommand(cur: string) {
  return cur.replace(/[\s;&|(){}]|(?<![\w$])(?:if|then|else|elif|while|until|do|time|!)(?![\w$])/g, "") === ""
}

/**
 * A `#` outside quotes, at the start of a word or of a line, runs to the end of the line and the shell never sees
 * it (#352 item 8): the checks judge the command without it. Quotes pair left to right; a backslash is an escape
 * outside single quotes only; an escaped `#` (\#) is part of the word, and so is a `#` right after a brace.
 */
export function noComments(cmd: string) {
  return scan(cmd)
}

/**
 * The operators and bare words of a command, quotes paired as the shell pairs them (`\'` is a literal quote, not
 * the start of a quoted span), the text inside quotes left out and the quote marks kept: a `>` that is still there is
 * one the shell acts on, and a `#` right after a closing quote is part of its word (`'x'#c`). Comments are dropped as
 * the shell drops them (second read of #409, round 5: a quote inside a comment opened a span and hid the next line).
 */
export function unquoted(cmd: string) {
  return scan(cmd, false)
}

/** The same scanner as rawSegments, with the separators kept: the command as the shell reads it, comments dropped. */
function scan(cmd: string, quoted = true) {
  let cur = ""
  let quote = ""
  let escaped: boolean = false
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd.charAt(i)
    const wasEscaped: boolean = escaped
    escaped = false
    if (quote === "'") {
      if (ch === "'") {
        quote = ""
        cur += ch // the marks stay, the text between them is left out
      } else if (quoted) cur += ch
    } else if (ch === "\\" && cmd[i + 1] === "\n") {
      i++ // a line continuation vanishes before the shell reads the word: `ab\<newline>#cd` is the word `ab#cd`
      escaped = wasEscaped
    } else if (ch === "\\") {
      // inside double quotes the backslash stays before anything but " $ ` and \; quoted text is left out as a whole
      if (quoted || quote === "") cur += (quoted ? ch : "") + (cmd[++i] ?? "")
      else i++
      escaped = true
    } else if (quote === '"') {
      if (ch === '"') {
        quote = ""
        cur += ch
      } else if (quoted) cur += ch
    } else if (ch === "#" && !wasEscaped && /(?:^|[ \t;|&()\n])$/.test(cur)) {
      // a comment runs to the end of the line and its quotes mean nothing, in both modes
      while (i + 1 < cmd.length && cmd[i + 1] !== "\n") i++
    } else {
      if (ch === "'" || ch === '"') quote = ch
      cur += ch
    }
  }
  return cur
}

export type Word = { text: string; single: boolean; fromSingle: boolean[] }

/**
 * The segment as whole words with quote removal (single and double quotes, backslash escapes, line continuations).
 * Blanks are spaces and tabs, as for the shell. `single` says the word came entirely from inside single quotes, where
 * the shell expands nothing; a word glued to a closing quote (`'p'x`) is not single. `fromSingle[i]` says the i-th
 * character did (it tells a quoted part of a word apart, as in `-e'$p'`). An empty quoted word (`''`, the suffix of
 * `-i`) is a word. The shell's expansions are not done: a `$`, `~` or glob stays in the text. null when a quote is
 * left open or a word ends in a bare backslash.
 */
export function shellWords(segment: string) {
  const words: Word[] = []
  let text = ""
  let fromSingle: boolean[] = []
  let quoted = false
  let quote = ""
  const push = () => {
    if (text !== "" || quoted) words.push({ text, single: quoted && fromSingle.every(Boolean), fromSingle })
    text = ""
    fromSingle = []
    quoted = false
  }
  for (let i = 0; i < segment.length; i++) {
    const ch = segment.charAt(i)
    if (quote === "'") {
      if (ch === "'") quote = ""
      else {
        text += ch
        fromSingle.push(true)
      }
      continue
    }
    if (ch === "\\") {
      const next = segment[++i]
      if (next === undefined || next === "\n") return null
      // inside double quotes the shell keeps the backslash before anything but " $ ` and \\
      if (quote === '"' && !/[$`\\"]/.test(next)) {
        text += ch + next
        fromSingle.push(false, false)
      } else {
        text += next
        fromSingle.push(false)
      }
      continue
    }
    if (quote === '"') {
      if (ch === '"') quote = ""
      else {
        text += ch
        fromSingle.push(false)
      }
      continue
    }
    if (/[ \t]/.test(ch)) {
      push()
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      quoted = true
      continue
    }
    text += ch
    fromSingle.push(false)
  }
  if (quote !== "") return null
  push()
  return words
}

/**
 * The command a segment runs: leading assignments and wrappers are skipped, as the shell does (`FOO=1 builtin \cd`
 * runs cd). The words are the shell's (`X='two words' pwd` runs pwd, and so does `X='one<newline>two' pwd`: bash
 * runs the command after an assignment whatever the assignment holds — Codex review of #408, round 2); when they do
 * not divide (an open quote), the text is read as before.
 */
export function commandName(segment: string) {
  // an assignment word (`X=1`, `X='two words'`) and the wrappers are not the command
  const skip = /^(?:[A-Za-z_]\w*=[\s\S]*|builtin|command|sudo|env|exec|nohup|time|export|if|while|until|!)$/
  const words = shellWords(segment)
  const names = words
    ? words.map((word) => word.text) // quote removal is done: a literal quote in a word is part of its name
    : segment
        .trim()
        .split(/[ \t]+/)
        .map((text) => text.replace(/['"\\]/g, ""))
  const word = names.find((name) => name !== "" && !skip.test(name)) ?? ""
  return word.split("/").pop()!.toLowerCase()
}
