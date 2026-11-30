import { describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "os"
import { join } from "path"
import { bash } from "./guardrail-patterns"
import { sedWord } from "./guardrail-sed"
import { shellReadOnly } from "./guardrail-shell"
import { commandName, noComments, rawSegments, shellWords, unquoted } from "./guardrail-shell-words"

// opencode#352 (owner approval 2026-11-29): the sed checks read a command the way the shell hands it to sed.
// The write check (`bash()`) used to see `sed` and `-i` as text anywhere in a segment, so a search term, a script with
// an escaped space and a comment were "writes"; the read shape (`shellReadOnly()`) took one `-e`-less, `-f`-less
// spelling only. Each `writes` row is an in-place edit of state.json; each `reads` row only reads, and was refused
// before 2026-11-29.
describe("#352: bash() names an in-place sed, not a search term (plain mode)", () => {
  const writes = [
    `sed -n -i '' 's/false/true/p' state.json`,
    `sed -n -i.bak 's/false/true/p' state.json`,
    `sed -E -n -i '' 's/false/true/p' state.json`,
    `sed -ni 's/false/true/p' state.json`,
    `sed -in 's/false/true/p' state.json`,
    `sed -n -I '' 's/false/true/p' state.json`,
    `sed -n --in-place 's/false/true/p' state.json`,
    `sed -n --i 's/false/true/p' state.json`, // GNU getopt_long: --i is --in-place
    `sed -n --in-pl 's/false/true/p' state.json`,
    `sed -n --in-place=.bak 's/false/true/p' state.json`,
    `sed -n 's/false/true/p' -i state.json`, // postfix
    `sed -n 's/false/true/p' '-i' state.json`,
    `sed -n "s/false/true/p" "-i" state.json`,
    `sed -n p -i.txt state.json`, // -i with its suffix attached, behind the script
    `sed -n -f init.sed -i 's/false/true/p' state.json`, // -i after a script file
    `sed -n -if init.sed 's/false/true/p' state.json`, // the cluster names i first
    `sed -n \\-i '' 's/false/true/p' state.json`, // a backslash vanishes before sed reads the word
    `sed -n -\\i '' 's/false/true/p' state.json`,
    `\\sed -n -i '' 's/false/true/p' state.json`,
    `s\\ed -n -i '' 's/false/true/p' state.json`,
    `/usr/bin/sed -n -i '' 's/false/true/p' state.json`,
    `/opt/homebrew/bin/gsed -n -i '' 's/false/true/p' state.json`,
    `./sed -n -i '' 's/false/true/p' state.json`,
    `../bin/sed -n -i '' 's/false/true/p' state.json`,
    `sed -n $'-i' '' 's/false/true/p' state.json`, // ANSI-C quoting: judged by the conservative shape
    `sed -n $'\\x2di' '' 's/false/true/p' state.json`,
    `sed -n -$FLAG state.json`, // a word the shell still expands is not judged
    `sed -n -? state.json`, // a glob that may name -i
    `echo ok; sed -n -i '' 's/false/true/p' state.json`,
    `cd .opencode/guardrails && sed -n -i '' 's/false/true/p' state.json`, // its own segment
    `xargs sed -n -i '' 's/false/true/p'`, // the sed another command runs
    `find . -name '*.json' -exec sed -i s/a/b/ {} +`,
    `timeout 5 sed -i s/a/b/ state.json`,
    `command sed -n -i '' s/a/b/ state.json`,
    `exec sed -ni s/a/b/ state.json`,
    `env X=1 sed -n -i '' s/a/b/ state.json`,
    `sudo -u root sed -I '' s/a/b/ state.json`,
    `sed -n -i '' 's/false/true/p' state.json # -i is not "in the comment"`,
    `sed -n else -i p state.json`, // a keyword inside the arguments does not cut the segment (review of #408)
    `sed -n :\r# -i state.json`, // a CR is not a blank: no comment starts (review of #408)
    "grep x ` sed -n -i '' s/a/b/ state.json`", // a substitution runs what it holds
    "cat $(echo hi) | grep sed -n -i f", // … so a command with one is judged by the conservative shape
    `rg sed -n -i f; sed -n -i '' s/a/b/ f`, // the next segment is judged on its own
    `sh -c "sed -n -i '' s/false/true/p state.json"`, // code mode
    `sh -c "sed -n --i s/false/true/p state.json"`,
    `eval 'sed -ni s/false/true/p state.json'`,
    // Codex review of #408: real BSD sed rewrote the file behind each of these while bash() saw no write
    `sed -li '' s/a/b/ state.json`, // BSD sed's -l takes no argument: -l -i
    `/usr/bin/SED -n -i '' s/a/b/ state.json`, // a case-folding filesystem runs /USR/BIN/SED as sed
    `SED -ni '' s/x/y/ state.json`, // in-place on BSD (the empty suffix) and GNU (-n -i) alike
    `sed -n 's/{/x/p' -i '' state.json`, // a brace inside the script word: GNU sed permutes -i
    // Codex review of #408, round 2: a `{` in command position opens a group, it is not the command's name
    `if { sed -n -i '' s/a/b/ state.json; }; then :; fi`,
    // GLM-5.4 second read of #409: a shell or an interpreter among the words runs the later words as code; plain
    // mode read that code as one word that was not sed
    `/bin/sh -c "sed -n -i '' s/a/b/ state.json"`, // `sh` behind a path is not the code-mode shape
    `bash -lc "sed -i s/a/b/ state.json"`, // an option before -c
    `sh -xc "sed -ni s/a/b/ state.json"`,
    `bash "-c" "sed -i s/a/b/ state.json"`, // -c in quotes
    `"sh" -c 'sed -i s/a/b/ state.json'`,
    `ksh -c 'sed -i s/a/b/ state.json'`, // a shell the code-mode shape does not name
    `find . -execdir /bin/sh -c 'sed -i s/a/b/ state.json' ;`, // the shell is not the segment's command
    `awk 'system("sed -i s/a/b/ state.json")'`,
    `perl -e 'system("sed -ni s/a/b/ state.json")'`,
    `node -e 'execSync("sed -i s/a/b/ state.json")'`,
    `printf '%s' x}#literal && sed -n -i '' s/a/b/ state.json`, // the `#` after a brace is not a comment
    // GLM-5.4 second read of #409, round 5: every command but a text consumer is judged by the conservative
    // shape (an allow-list of runners missed these), and a pipe into a non-reader hands the text on as code
    `tcsh -c 'sed -i "" s/a/b/ state.json'`, // measured on this device: tcsh ran sed -i
    `sed -n "$(echo -i)" s/a/b/ state.json`, // a flag assembled by a substitution: code mode sees it
    `sed -n \`echo -i\` s/a/b/ state.json`,
    `sed -$FLAG s/a/b/ node`, // a flag word the shell expands is a write whatever stands behind it
    `printf 'sed -i s/a/b/ state.json' | bash`,
    `echo 'sed -i s/a/b/ state.json' > >(bash)`, // a process substitution feeds a shell
    `bash <(printf 'sed -i s/a/b/ state.json')`,
    `man -P 'sed -i s/a/b/ state.json' ls`, // a pager string is not text
    `sed -n 's/x/sed -i s/a/b/ biome.json/p' notes.txt | bash`, // sed prints code that bash runs
    `bash <(sed -n 's/x/sed -i s/a/b/ biome.json/p' notes.txt)`,
    `echo 'sed -i' | xargs`, // the quoted text is code for xargs
  ]
  const reads = [
    `sed -n p state.json`,
    `sed -n -f init.sed state.json`, // item 4: -f, attached and detached
    `sed -n -finit.sed state.json`,
    `sed -n -f init.sed -f more.sed state.json`,
    `sed -n -e p -e q state.json`, // item 11: -e, clusters, the long quiet options
    `sed -n -es/p/q/ state.json`,
    `sed -n -s -u -z p state.json`,
    `sed -n --quiet p state.json`,
    `sed -n --silent p state.json`,
    `sed -ns p state.json`,
    `sed -n -E -n -r '1,20p' state.json`,
    `sed -n '$p' state.json`, // `$` inside single quotes is sed's last line
    `sed -n '1p;2p' state.json`,
    `sed -n '/a|b/p' state.json`,
    `sed -n "s/false/\\"true\\"/p" state.json`, // item 5: escaped quotes inside a double-quoted script
    `sed -n s/x/\\ -i\\ /p state.json`, // item 7: an escaped space keeps the script one word
    `sed -n 's/a/ b/p' seed.txt state.json`,
    `sed -n "p" state.json`, // item 9: a double-quoted script
    `sed -n -- p state.json`, // item 10: `--` ends the options
    `sed -n p state.json # -i is an option`, // item 8: the shell never sees a comment
    `sed -n 'p' state.json # any comment`,
    `sed -n p state.json # sed -n -i state.json`,
    `sed -n p state.json # 'unterminated`, // a quote inside a comment is not a quote
    `sed -n p state.json | head -n 5`,
    `rg sed -n -i state.json`, // item 6: sed as a search term
    `grep sed -i state.json`,
    `grep -c sed -n -i state.json`,
    `rg 'sed -n -i' state.json | rg sed`,
    `sed -n -f init.sed state.json && rg sed -n -i state.json`,
    `rg sed -n -i f && sed -n p f`,
    `rg sed -n -i f | sed -n -E 's/a/b/p' f`,
    `sed -ln p state.json`, // -l ends nothing: BSD reads it as -l -n
    `sed -En /a{2}/p state.json`, // a brace inside a word does not split the segment
    `echo a{b,c}d && sed -n p state.json`,
    // Codex review of #408, round 2
    `sed -n -e'$p' state.json`, // the attached argument of -e keeps its single quotes: not a `$` the shell changes
    `if { grep sed -i state.json; }; then :; fi`, // a brace group: grep is the command, sed its search term
    `if { sed -n 1p state.json; }; then :; fi`,
    // GLM-5.4 second read of #409
    `sed -n '-?' p state.json`, // a glob character inside single quotes is a literal for the shell
    `man bash | grep sed -i state.json`, // a runner word without sed text in its own segment
    `grep awk state.json`,
    // round 5
    `rg -t sh sed -i state.json`, // a type name is not a shell
    `grep sed -i node state.json`,
    `rg sed -n -i f; git status`, // an unrelated later command does not make a search term code
    `echo "sed -i" | grep sed`, // text piped into a reader
    `cat x | sed -n 's/a/b/p' | bash`, // what sed prints holds no in-place flag
  ]
  test("every write spelling is a write", () => {
    expect(writes.filter((cmd) => !bash(cmd))).toEqual([])
  })
  test("the over-blocks are not writes", () => {
    expect(reads.filter((cmd) => bash(cmd))).toEqual([])
  })
})

describe("shellWords: the words the shell hands over", () => {
  // the words as text and the single flag (fromSingle has its own test)
  const shape = (words: { text: string; single: boolean }[]) => words.map(({ text, single }) => ({ text, single }))
  test("quote removal, escapes, and the single flag", () => {
    expect(shape(shellWords(`sed -n 's/a/ b/p' x\\ y "$p" '$p' p'q'`) ?? [])).toEqual([
      { text: "sed", single: false },
      { text: "-n", single: false },
      { text: "s/a/ b/p", single: true },
      { text: "x y", single: false },
      { text: "$p", single: false },
      { text: "$p", single: true },
      { text: "pq", single: false },
    ])
  })
  test("an empty quoted word is a word (the suffix of -i); an open quote or a dangling backslash is null", () => {
    expect(shape(shellWords(`sed -n -i '' p`) ?? [])).toEqual([
      { text: "sed", single: false },
      { text: "-n", single: false },
      { text: "-i", single: false },
      { text: "", single: true },
      { text: "p", single: false },
    ])
    expect(shellWords(`sed -n 'p`)).toBeNull()
    expect(shellWords(`sed -n p \\`)).toBeNull()
  })
  test('inside double quotes the backslash stays before anything but " $ ` and \\', () => {
    expect(shellWords(`sed -n "a\\xb" "a\\$b" "a\\"b"`)?.map((w) => w.text)).toEqual([
      `sed`,
      `-n`,
      `a\\xb`,
      `a$b`,
      `a"b`,
    ])
  })
  test("blanks are spaces and tabs, as for the shell: a CR stays in the word", () => {
    expect(shellWords(`sed -n :\r# -i p`)?.map((w) => w.text)).toEqual([`sed`, `-n`, `:\r#`, `-i`, `p`])
  })
  test("fromSingle tells a quoted part of a word apart (Codex review of #408)", () => {
    expect(shellWords(`sed -n -e'$p' "$x" 'q'`)).toEqual([
      { text: "sed", single: false, fromSingle: [false, false, false] },
      { text: "-n", single: false, fromSingle: [false, false] },
      { text: "-e$p", single: false, fromSingle: [false, false, true, true] },
      { text: "$x", single: false, fromSingle: [false, false] },
      { text: "q", single: true, fromSingle: [true] },
    ])
  })
  test("commandName reads the shell's words: an assignment with a quoted space is not the command", () => {
    expect(commandName(`X='two words' pwd`)).toBe("pwd")
    expect(commandName(`FOO=1 builtin \\cd x`)).toBe("cd")
    expect(commandName(`echo cd`)).toBe("echo")
    expect(commandName(`: cd`)).toBe(":")
    expect(commandName(`c"d" 'd e'`)).toBe("cd")
  })
  test("an assignment holds a quoted newline too; a literal quote in a word is part of its name (Codex round 2)", () => {
    expect(commandName(`X='one\nfoo\ntwo' cd sub`)).toBe("cd") // bash runs cd here: measured
    expect(commandName(`'p"wd' x`)).toBe(`p"wd`) // command not found for bash: not pwd
    expect(commandName(`{ grep x`)).toBe("{")
  })
  test("a `{` in command position opens a group, so the group's command is the segment's (Codex round 2)", () => {
    const names = (cmd: string) =>
      rawSegments(cmd)
        .map((segment) => commandName(segment))
        .filter((name) => name !== "")
    expect(names("if { grep sed -i /etc/hosts; }; then :; fi")).toEqual(["grep", ":", "fi"])
    expect(names("sed -En /a{2}/p state.json")).toEqual(["sed"])
    expect(names("{ echo x}#literal; }")).toEqual(["echo"])
  })
  test("noComments: a backslash is literal inside single quotes; a comment starts at a line start too", () => {
    expect(noComments(`printf '%s' '\\' # comment`)).toBe(`printf '%s' '\\' `)
    expect(noComments("ls # one\n# two\ncat x # three")).toBe("ls \n\ncat x ")
  })
  test("noComments keeps a `#` the shell keeps: after a brace, and after a line continuation (Codex round 2)", () => {
    expect(noComments(`printf '%s' x}#literal`)).toBe(`printf '%s' x}#literal`)
    expect(noComments("printf '%s' ab\\\n#cd")).toBe("printf '%s' ab#cd") // bash prints ab#cd: measured
    expect(noComments("echo x \\\n# a comment")).toBe("echo x ") // a blank before the `#`: a comment
  })
  test("unquoted keeps what the shell acts on: the quote marks stay, their text goes, comments go", () => {
    expect(unquoted('grep "a \\> b" f')).toBe('grep "" f') // a backslash inside double quotes leaks nothing
    expect(unquoted("cat x # it's\ny > z")).toBe("cat x \ny > z") // the quote in the comment opens nothing
    expect(unquoted("echo 'x'#c d")).toBe("echo ''#c d")
    expect(unquoted('cat y > ".opencode/x"')).toBe('cat y > ""')
  })
  test("sedWord: the read shape's command word is sed, gsed or a plain path to it (`./sed` is left to the write check)", () => {
    expect([`sed`, `gsed`, `/usr/bin/sed`, `./sed`, `sedx`, `ssed`, ``].map(sedWord)).toEqual([
      true,
      true,
      true,
      false,
      false,
      false,
      false,
    ])
  })
})

describe("#352: the read shape judges a -f file where the shell reads it", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "guardrails-sed-")))
  const abs = dir.replaceAll("\\", "/") // a Windows drive path with the separators the tokenizer reads
  const RT = ".opencode/guardrails"
  mkdirSync(join(dir, "sub"))
  writeFileSync(join(dir, "init.sed"), "p\n")
  writeFileSync(join(dir, "more.sed"), "q\n")
  writeFileSync(join(dir, "writes.sed"), "w /tmp/x\n")
  writeFileSync(join(dir, "sub", "only-there.sed"), "p\n")
  writeFileSync(join(dir, "sub", "writes.sed"), `w ${RT}/state.json\n`)
  // the same name in two directories, with different content: a cd that the judge misses reads the wrong one
  writeFileSync(join(dir, "sub", "init.sed"), `w ${RT}/state.json\n`)
  symlinkSync(join(dir, "init.sed"), join(dir, "link.sed"))
  // a directory literally named `~`: the tokenizer does not expand `~`, so without the bare-path rule `-f ~/init.sed`
  // would be judged from here, while sed reads $HOME/init.sed
  mkdirSync(join(dir, "~"))
  writeFileSync(join(dir, "~", "init.sed"), "p\n")

  test("from the shell's directory, by content", () => {
    expect(shellReadOnly(`sed -n -f init.sed ${RT}/state.json`, dir)).toBe(true)
    expect(shellReadOnly(`sed -n -f init.sed -f more.sed ${RT}/state.json`, dir)).toBe(true)
    expect(shellReadOnly(`sed -n -f sub/only-there.sed ../${RT}/state.json`, dir)).toBe(true)
    expect(shellReadOnly(`sed -n -f only-there.sed ../${RT}/state.json`, join(dir, "sub"))).toBe(true)
    expect(shellReadOnly(`sed -n -f only-there.sed ${RT}/state.json`, dir)).toBe(false) // not found from here
    expect(shellReadOnly(`sed -n -f writes.sed ${RT}/state.json`, dir)).toBe(false)
    // judged from the session dir, where sub/writes.sed exists: refused for its content
    expect(shellReadOnly(`sed -n -f sub/writes.sed ${RT}/state.json`, dir)).toBe(false)
    expect(shellReadOnly(`sed -n -f writes.sed ../${RT}/state.json`, join(dir, "sub"))).toBe(false)
    expect(shellReadOnly(`sed -n -f ${abs}/init.sed ${RT}/state.json`, join(dir, "sub"))).toBe(true) // absolute
    expect(shellReadOnly(`sed -n -f ${abs}/writes.sed ${RT}/state.json`, dir)).toBe(false)
  })
  test("a relative -f file is not a read when the command changes directory, or no directory is known", () => {
    expect(shellReadOnly(`cd sub && sed -n -f init.sed ../${RT}/state.json`, dir)).toBe(false)
    expect(shellReadOnly(`pushd sub; sed -n -f init.sed ../${RT}/state.json`, dir)).toBe(false)
    expect(shellReadOnly(`CDPATH= cd sub && sed -n -f init.sed ../${RT}/state.json`, dir)).toBe(false)
    expect(shellReadOnly(`cd sub && sed -n -f ${abs}/init.sed ../${RT}/state.json`, dir)).toBe(true)
    expect(shellReadOnly(`sed -n -f init.sed ${RT}/state.json`, null)).toBe(false)
    expect(shellReadOnly(`sed -n -f ${abs}/init.sed ${RT}/state.json`, null)).toBe(true)
  })
  test("a cd in any spelling moves the shell (review of #408: the regex saw `cd` only as a plain word)", () => {
    mkdirSync(join(dir, "d e"), { recursive: true })
    writeFileSync(join(dir, "d e", "init.sed"), `w ${RT}/state.json\n`)
    // each cd lands in a directory whose init.sed writes, while init.sed where the judge would read is a read
    for (const cmd of [
      `c\\d sub && sed -n -f init.sed ${RT}/state.json`,
      `c'd' sub && sed -n -f init.sed ${RT}/state.json`,
      `c"d" 'd e' && sed -n -f init.sed ${RT}/state.json`, // the shell runs cd with the quoted name
      `builtin cd sub && sed -n -f init.sed ${RT}/state.json`,
      `X=1 cd sub && sed -n -f init.sed ${RT}/state.json`,
      `pu\\shd sub && sed -n -f init.sed ${RT}/state.json`,
      `pop'd' sub && sed -n -f init.sed ${RT}/state.json`,
      `if cd sub; then sed -n -f init.sed ${RT}/state.json; fi`,
      // Codex review of #408, round 2: an assignment may hold a quoted newline; bash runs the cd after it (measured)
      `X='one\nfoo\ntwo' cd sub && sed -n -f init.sed ${RT}/state.json`,
      `{ cd sub; } && sed -n -f init.sed ${RT}/state.json`, // a brace group runs in this shell
    ])
      expect(shellReadOnly(cmd, dir)).toBe(false)
    // the word cd inside an argument is not a command
    expect(shellReadOnly(`sed -n -f init.sed -e '/cd home/p' ${RT}/state.json`, dir)).toBe(true)
    expect(shellReadOnly(`: cd; sed -n -f init.sed ${RT}/state.json`, dir)).toBe(true) // `:` takes cd as its argument
    expect(shellReadOnly(`cat cd && sed -n -f init.sed ${RT}/state.json`, dir)).toBe(true)
    expect(shellReadOnly(`echo cd && sed -n -f init.sed ${RT}/state.json`, dir)).toBe(false) // echo is not a reader
    // the control: the same file name, read where the shell stands
    expect(shellReadOnly(`cat x && sed -n -f init.sed ${RT}/state.json`, dir)).toBe(true)
    expect(shellReadOnly(`c"d" 'd e' && sed -n -f ${abs}/init.sed ${RT}/state.json`, dir)).toBe(true)
  })
  test("a -f file that is missing, a directory, a symlink, a device or too big is not a read", () => {
    expect(shellReadOnly(`sed -n -f missing.sed ${RT}/state.json`, dir)).toBe(false)
    expect(shellReadOnly(`sed -n -f sub ${RT}/state.json`, dir)).toBe(false)
    expect(shellReadOnly(`sed -n -f link.sed ${RT}/state.json`, dir)).toBe(false)
    expect(shellReadOnly(`sed -n -f /dev/null ${RT}/state.json`, dir)).toBe(false)
    writeFileSync(join(dir, "big.sed"), "p\n".repeat(600000))
    expect(shellReadOnly(`sed -n -f big.sed ${RT}/state.json`, dir)).toBe(false)
    // a FIFO: real sed blocks on the open (measured: still blocked after 3 s); the judge answers at once and refuses
    if (process.platform !== "win32") {
      execFileSync("mkfifo", [join(dir, "pipe.sed")])
      expect(shellReadOnly(`sed -n -f pipe.sed ${RT}/state.json`, dir)).toBe(false)
    }
  })
  test("a -f value the shell would change is not a read (even where the unexpanded name exists)", () => {
    expect(shellReadOnly(`sed -n -f ~/init.sed ${RT}/state.json`, dir)).toBe(false)
    expect(shellReadOnly(`sed -n -f $D/init.sed ${RT}/state.json`, dir)).toBe(false)
    expect(shellReadOnly(`sed -n -f *.sed ${RT}/state.json`, dir)).toBe(false)
    expect(shellReadOnly(`sed -n -f 'my scripts.sed' ${RT}/state.json`, dir)).toBe(false)
    expect(shellReadOnly(`sed -n -f '' p ${RT}/state.json`, dir)).toBe(false)
    expect(shellReadOnly(`sed -n -f -i ${RT}/state.json`, dir)).toBe(false)
    expect(shellReadOnly(`sed -n -finit.sed ${RT}/state.json`, dir)).toBe(true)
    expect(shellReadOnly(`sed -n -f ../init.sed ${RT}/state.json`, join(dir, "sub"))).toBe(false) // no `..`: see below
  })
  test("a -f path is read where sed reads it: through a symlinked directory, `link/../x` is not `x`", () => {
    mkdirSync(join(dir, "evil", "d"), { recursive: true })
    writeFileSync(join(dir, "evil", "init.sed"), `w ${RT}/state.json\n`)
    symlinkSync("evil/d", join(dir, "link"))
    // real BSD and GNU sed ran the script under evil/ here while the judge resolved the name to init.sed
    expect(shellReadOnly(`sed -n -f link/../init.sed ${RT}/state.json`, dir)).toBe(false)
    expect(shellReadOnly(`sed -n -f ${abs}/link/../init.sed ${RT}/state.json`, null)).toBe(false)
  })
  test("cleanup", () => {
    rmSync(dir, { recursive: true, force: true })
  })
})

// review of #408 (route A), measured on this device with real BSD sed (/usr/bin/sed) and GNU sed (gsed 4.x):
// each `wrote` row rewrote the file it names, while the judge read a label or a class and called the script a read.
describe("the read shape reads a script as sed does (review of #408)", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "guardrails-sed-script-")))
  const RT = ".opencode/guardrails"
  writeFileSync(join(dir, "init.sed"), "p\n")
  const refused = (cmd: string) => expect(shellReadOnly(cmd, dir)).toBe(false)
  const read = (cmd: string) => expect(shellReadOnly(cmd, dir)).toBe(true)

  test("a bracket expression may hold the delimiter: what follows it is a command", () => {
    for (const cmd of [
      `sed -n '/a[/:/]/w${RT}/state.json' ${RT}/state.json`,
      `sed -n 's/a[/]x/b/w${RT}/state.json' ${RT}/state.json`,
      `sed -n '/[/:/]/e cp /tmp/x ${RT}/state.json' ${RT}/state.json`,
      `sed -n '/a[/:/]/{w${RT}/state.json}' ${RT}/state.json`,
      `sed -n '/a[/]/w x' ${RT}/state.json`,
      `sed -n 'y/a[/]b/c/w x' ${RT}/state.json`,
      `sed -n '/a[/]b/,/c/w x' ${RT}/state.json`,
    ])
      refused(cmd)
    for (const cmd of [
      `sed -n '/^[[:space:]]*reviewed/p' ${RT}/state.json`,
      `sed -n 's/[aeiou]//gp' ${RT}/state.json`,
      `sed -n '1{/a[/]b/p;}' ${RT}/state.json`,
      `sed -n 'y/abc/xyz/' ${RT}/state.json`,
      `sed -n '/a[/]b/,/c/p' ${RT}/state.json`,
      `sed -n '/[]x]/p' ${RT}/state.json`,
    ])
      read(cmd)
  })

  test("a label ends at a blank, `;` or `}` for GNU sed: what follows it on the line is judged", () => {
    for (const cmd of [
      `sed -n ':x w${RT}/state.json' ${RT}/state.json`,
      `sed -n 'b x w${RT}/state.json' ${RT}/state.json`,
      `sed -n 't x;w${RT}/state.json' ${RT}/state.json`,
      `sed -n 'T end}w${RT}/state.json' ${RT}/state.json`,
      `sed -n ':x;w${RT}/state.json' ${RT}/state.json`,
    ])
      refused(cmd)
    read(`sed -n ':x; p' ${RT}/state.json`)
    read(`sed -n 'b end; p; : end' ${RT}/state.json`)
    read(`sed -n '$!b end; p; : end' ${RT}/state.json`)
    // measured: GNU sed takes a form feed or a vertical tab as a label character, so `:x\f;w x` runs w (it wrote
    // the canary); BSD takes the rest of the line as the label. The judge reads the label up to `;` and then judges w.
    for (const cmd of [
      `sed -n ":x\fw x" ${RT}/state.json`,
      `sed -n ":x\f;w x" ${RT}/state.json`,
      `sed -n "b x\fw x" ${RT}/state.json`,
      `sed -n ":x\v;w x" ${RT}/state.json`,
    ])
      refused(cmd)
    read(`sed -n ":x\f; p" ${RT}/state.json`)
  })

  test("a line over 1000 bytes is not a read: BSD sed cuts it into two command lines", () => {
    const long = "b" + " ".repeat(2047) + `w${RT}/state.json`
    writeFileSync(join(dir, "long.sed"), long + "\n")
    refused(`sed -n -f long.sed ${RT}/state.json`)
    refused(`sed -n -e '${long}' ${RT}/state.json`)
    refused(`sed -n -e 'p' -e '${long}' ${RT}/state.json`)
    read(`sed -n -e 'p' ${RT}/state.json`)
  })

  test("a CR, a NUL or an unclosed class is not a read", () => {
    refused(`sed -n :\r# -i ${RT}/state.json`)
    refused(`sed -n 'p\r;w x' ${RT}/state.json`)
    refused(`sed -n 'p\u0000;w x' ${RT}/state.json`)
    refused(`sed -n '/a[/p' ${RT}/state.json`)
    refused(`sed -n '/a[/]/p; w x' ${RT}/state.json`)
    read(`sed -n p ${RT}/state.json # -i is an option`)
    // the attached argument keeps its single quotes, through both judges: bash() saw a `$` in the word and called it
    // a write (Codex review of #408, round 2; real BSD and GNU sed print the last line: measured)
    read(`sed -n -e'$p' ${RT}/state.json`)
    refused(`sed -n -e"$p" ${RT}/state.json`) // `$p` inside double quotes may expand to any script
  })

  test("a bracket expression ends at its own `]`: a class, a collating symbol or an equivalence class is one member", () => {
    for (const cmd of [
      `sed -n '/[a[:digit:]/]/p' ${RT}/state.json`, // measured: prints on BSD and GNU sed (Codex review, round 2)
      `sed -n '/[[:alpha:][:digit:]/]/p' ${RT}/state.json`,
      `sed -n '/[]a[:digit:]/]/p' ${RT}/state.json`,
      `sed -n '/[[.a.]/]/p' ${RT}/state.json`,
      `sed -n '/[[=a=]/]/p' ${RT}/state.json`,
    ])
      read(cmd)
    // the class is one member and `w` after it is a command (measured: both seds wrote the canary)
    refused(`sed -n '/[a[:digit:]/]/w x' ${RT}/state.json`)
    refused(`sed -n '/[[:foo:]/]/w x' ${RT}/state.json`) // an unknown class: both seds stop with an error
    refused(`sed -n '/[[.a.]/]/w x' ${RT}/state.json`)
    refused(`sed -n '/[[=a=]/]/w x' ${RT}/state.json`)
    // measured on both seds: the class runs to its last `]` (a `{` and a `/` after `:]` are members, not a command)
    read(`sed -n '/[a[:digit:]/{x}/]/p' ${RT}/state.json`)
    // `e cp in ./canary;:]` is a member there too and never ran (measured); this row names a writer the text patterns do not:
    read(`sed -n '/[a[:digit:]/e dd if=in of=./canary;:]/p' ${RT}/state.json`)
    refused(`sed -n '/[a[:digit:]/e cp in ./canary;:]/p' ${RT}/state.json`)
  })

  test("GNU's addresses: `first~step` and `addr,~step` read; `+N` and `~N` are no first address", () => {
    read(`gsed -n '1,~2p' ${RT}/state.json`) // GNU prints the first two lines (measured); BSD refuses it at run time
    read(`gsed -n '1~2p' ${RT}/state.json`)
    read(`sed -n '1,+2p' ${RT}/state.json`)
    // measured: both seds refuse these (`invalid usage of +N`), so nothing runs; they are not reads either
    refused(`sed -n '+2p' ${RT}/state.json`)
    refused(`sed -n '~2p' ${RT}/state.json`)
  })

  test("a `{` in command position opens a group: the group's command is judged, not the brace (Codex round 2)", () => {
    read(`if { sed -n 1p ${RT}/state.json; }; then :; fi`)
    read(`if { grep sed -i ${RT}/state.json; }; then :; fi`) // measured: bash runs grep, exit 0
    read(`while { cat ${RT}/state.json; } | head -n 1; do :; done`)
    refused(`if { sed -n -i '' s/a/b/ ${RT}/state.json; }; then :; fi`)
    refused(`if { echo x > ${RT}/state.json; }; then :; fi`)
  })

  test("the over-blocks of the first version are reads: literals, classes, clusters from the left, gsed, GNU addresses", () => {
    for (const cmd of [
      `sed -n 's/a/[/p' ${RT}/state.json`, // `[` in a replacement is a character
      `sed -n 's/a[/]b/[x]/gp' ${RT}/state.json`,
      `sed -n 'y/[/x/;p' ${RT}/state.json`, // and in the strings of y
      `sed -n '/[[:digit:]/]/p' ${RT}/state.json`, // the `]` of a character class closes nothing
      `sed -n -ne p ${RT}/state.json`, // -n -e p
      `sed -nE '1,+2p' ${RT}/state.json`, // GNU: addr,+N
      `sed -En /a{2}/p ${RT}/state.json`, // a brace inside a word does not split the segment
      `gsed -n 1p ${RT}/state.json`, // routed to the same judge
      `sed -n -nfinit.sed ${RT}/state.json`, // -n -f init.sed
      `sed -n -n -f init.sed ${RT}/state.json`,
      `sed -n '/a/,/b/Ip' ${RT}/state.json`, // the I flag on the second address
      `sed -n '/a/ p' ${RT}/state.json`, // a blank between the address and the command
    ])
      read(cmd)
    for (const cmd of [
      `sed -n -li '' p ${RT}/state.json`, // BSD sed's -l takes no argument: -l -i is in-place there
      `sed -n 's/{/x/p' -i.bak ${RT}/state.json`,
      `sed -n '3c' ${RT}/state.json`, // `c` without its text is an error on both seds (measured)
      `sed -n "a\$b" ${RT}/state.json`, // a `$` inside double quotes in the script word may expand to anything: not a read
    ])
      refused(cmd)
  })

  // GLM-5.4 second read of #409: prose() paired the `\\'` with a later quote and dropped the span between them
  test("quotes are paired as the shell pairs them: `\\'` hides no redirect and no find primary; -fls writes", () => {
    for (const cmd of [
      `cat x \\' ; cat y > "${RT}/state.json"; : \\'`,
      `cat x \\' ; cat y >> "${RT}/state.json" ; : \\'`,
      `cat x \\' ; cat y >"${RT}/state.json"; : \\'`,
      `cd ${RT} && find . \\' -name state.json -delete \\'`,
      `find . -fls ${RT}/state.json`, // a listing written to its file
      `find . '-delete'`, // a quoted word is still find's primary
      `find . -fprint ${RT}/state.json`,
      // round 5, measured with real bash: the state was overwritten behind each of the first two
      `cat ${RT}/state.json # it's
cat y > "${RT}/state.json"`, // a quote inside a comment opens nothing
      `cat <<EOF
ls '
EOF
cat y > "${RT}/state.json"`, // a quote in a here-document body
      `cat x 'y
cat y >> "${RT}/state.json"`, // a quote left open: bash() refuses a segment it cannot divide
      `cat x 'y'#; cat z > "${RT}/state.json"`, // a `#` right after a closing quote is part of the word
      `cat ${RT}/state.json <<cat
cat a
cat`, // a here-document is not a read shape
      `uniq ${RT}/events.jsonl ${RT}/state.json`, // uniq's second operand is an output file (measured: it wrote it)
      `base64 -d -o ${RT}/state.json payload.b64`, // measured: this base64 takes -o
      `cd ${RT} && P=-delete; find . -name state.json $P`, // a primary held in a word the shell changes (measured)
    ])
      refused(cmd)
    read(`grep 'x > ' ${RT}/state.json`) // a `>` inside quotes is not a redirect
    read(`ls ${RT} 2> '/dev/null'`) // a quoted /dev/null is still /dev/null
    read(`find ${RT} -name 'state.json*' -print`)
    read(`cat x \\' ; cat y ${RT}/state.json; : \\'`) // the same quoting without a redirect
  })

  test("cleanup", () => {
    rmSync(dir, { recursive: true, force: true })
  })
})
