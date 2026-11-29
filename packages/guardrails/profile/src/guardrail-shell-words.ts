/**
 * The shell's reading of a command, for the guards that must see its words: where its segments are, what each one
 * runs, and the words the shell hands to a command. The shell's expansions are not done: a guard that cannot judge
 * around a `$`, a backtick or `$(` refuses the command.
 */

/**
 * The command's segments, cut at unquoted `;`, `|`, `&`, `(`, `)`, `{`, `}`, newline and the then / else / elif / do
 * words. A keyword cuts only where a command can start (right after such a cut), never inside a command's arguments:
 * `sed -n else -i p` keeps its flag (Codex review of #408). A keyword inside quotes does not cut (`sed -n
 * '/do work/p'` is one segment). A `#` outside quotes, after a blank or a separator, runs to the end of the line and
 * its quotes mean nothing (Codex reviews of #353 round 3: `# '` swallowed the next line; of #408: a CR, a form feed
 * or a non-breaking space is not a blank for the shell, so `:\r#` is a word and what follows is not a comment).
 * Command substitutions are not tracked here: shellReadOnly refuses any command that holds one.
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
    } else if (ch === "#" && !wasEscaped && /(?:^|[ \t;|&(){}])$/.test(cur)) {
      // a comment runs to the end of the line and its quotes mean nothing (Codex review: `# '` swallowed the next line)
      while (i + 1 < cmd.length && cmd[i + 1] !== "\n") i++
    } else if (/[;|&(){}\n]/.test(ch)) cut()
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
 * A `#` outside quotes, at the start of a word, runs to the end of the line and the shell never sees it (#352 item
 * 8): the checks judge the command without it. Quotes pair left to right; an escaped `#` (\#) is part of the word.
 */
export function noComments(cmd: string) {
  let quote = ""
  let out = ""
  let escaped: boolean = false
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd.charAt(i)
    const wasEscaped: boolean = escaped
    escaped = false
    if (ch === "\\") {
      out += ch + (cmd[++i] ?? "")
      escaped = true
      continue
    }
    if (quote !== "") {
      if (ch === quote) quote = ""
      out += ch
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      out += ch
      continue
    }
    if (ch === "#" && !wasEscaped && /(?:^|[ \t;|&(){}])$/.test(out)) {
      while (i + 1 < cmd.length && cmd[i + 1] !== "\n") i++
      continue
    }
    out += ch
  }
  return out
}

/**
 * The segment as whole words with quote removal (single and double quotes, backslash escapes, line continuations).
 * Blanks are spaces and tabs, as for the shell. `single` says the word came entirely from inside single quotes, where
 * the shell expands nothing; a word glued to a closing quote (`'p'x`) is not single. An empty quoted word (`''`, the
 * suffix of `-i`) is a word. The shell's expansions are not done: a `$`, `~` or glob stays in the text. null when a
 * quote is left open or a word ends in a bare backslash.
 */
export function shellWords(segment: string) {
  const words: { text: string; single: boolean }[] = []
  let text = ""
  let single = false
  let glued = false
  let quote = ""
  let quoted = false
  const push = () => {
    if (text !== "" || quoted) words.push({ text, single: single && !glued })
    text = ""
    single = false
    glued = false
    quoted = false
  }
  for (let i = 0; i < segment.length; i++) {
    const ch = segment.charAt(i)
    if (quote === "'") {
      if (ch === "'") quote = ""
      else text += ch
      continue
    }
    if (ch === "\\") {
      const next = segment[++i]
      if (next === undefined || next === "\n") return null
      // inside double quotes the shell keeps the backslash before anything but " $ ` and \\
      if (quote === '"' && !/[$`\\"]/.test(next)) text += ch + next
      else {
        text += next
        glued = true
      }
      continue
    }
    if (quote === '"') {
      if (ch === '"') quote = ""
      else text += ch
      continue
    }
    if (/[ \t]/.test(ch)) {
      push()
      continue
    }
    if (ch === "'" || ch === '"') {
      if (text === "") single = ch === "'"
      else glued = true
      quote = ch
      quoted = true
      continue
    }
    if (text !== "" || glued) glued = true
    text += ch
  }
  if (quote !== "") return null
  push()
  return words
}

/** The command a segment runs: leading assignments and wrappers are skipped, like the shell does (`FOO=1 builtin \cd` runs cd). */
export function commandName(segment: string) {
  const skip = /^(?:[A-Za-z_]\w*=\S*|builtin|command|sudo|env|exec|nohup|time|export|if|while|until|!)$/
  const word =
    segment
      .trim()
      .split(/\s+/)
      .map((w) => w.replace(/['"\\]/g, ""))
      .find((w) => w !== "" && !skip.test(w)) ?? ""
  return word.split("/").pop()!.toLowerCase()
}
