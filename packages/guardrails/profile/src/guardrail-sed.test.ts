import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "os"
import { join } from "path"
import { bash, sedWord, shellWords } from "./guardrail-patterns"
import { shellReadOnly } from "./guardrail-shell"

// opencode#352 (owner approval 2026-11-29): the sed checks read a command the way the shell hands it to sed.
// The write check (`bash()`) used to see `sed` and `-i` as text anywhere in a segment, so a search term, a script with
// an escaped space and a comment were "writes"; the read shape (`shellReadOnly()`) took one `-e`-less, `-f`-less
// spelling only. Each `writes` row is a real in-place edit of state.json (BSD or GNU sed, opencode#353); each `reads`
// row was refused before and prints now.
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
    `./sed -n -i '' 's/false/true/p' state.json`,
    `../bin/sed -n -i '' 's/false/true/p' state.json`,
    `/opt/homebrew/bin/gsed -n -i '' 's/false/true/p' state.json`,
    `sed -n $'-i' '' 's/false/true/p' state.json`, // ANSI-C quoting: judged by the conservative shape
    `sed -n $'\\x2di' '' 's/false/true/p' state.json`,
    `sed -n -$FLAG state.json`, // a word the shell still expands is not judged
    `sed -n -? state.json`, // a glob that may name -i
    `echo ok; sed -n -i '' 's/false/true/p' state.json`,
    `cd .opencode/guardrails && sed -n -i '' 's/false/true/p' state.json`, // its own segment
    `xargs sed -n -i '' 's/false/true/p'`, // the sed another command runs
    `find . -name '*.json' -exec sed -i s/a/b/ {} +`,
    `timeout 5 sed -i s/a/b/ state.json`,
    `sed -n -i '' 's/false/true/p' state.json # -i is not "in the comment"`,
    `sh -c "sed -n -i '' s/false/true/p state.json"`, // code mode
    `sh -c "sed -n --i s/false/true/p state.json"`,
    `eval 'sed -ni s/false/true/p state.json'`,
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
  ]
  test("every write spelling is a write", () => {
    expect(writes.filter((cmd) => !bash(cmd))).toEqual([])
  })
  test("the over-blocks are not writes", () => {
    expect(reads.filter((cmd) => bash(cmd))).toEqual([])
  })
})

describe("shellWords: the words the shell hands over", () => {
  test("quote removal, escapes, and the single flag", () => {
    expect(shellWords(`sed -n 's/a/ b/p' x\\ y "$p" '$p' p'q'`)).toEqual([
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
    expect(shellWords(`sed -n -i '' p`)).toEqual([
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
  const RT = ".opencode/guardrails"
  mkdirSync(join(dir, "sub"))
  writeFileSync(join(dir, "init.sed"), "p\n")
  writeFileSync(join(dir, "more.sed"), "q\n")
  writeFileSync(join(dir, "writes.sed"), "w /tmp/x\n")
  writeFileSync(join(dir, "sub", "only-there.sed"), "p\n")
  writeFileSync(join(dir, "sub", "writes.sed"), `w ${RT}/state.json\n`)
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
    expect(shellReadOnly(`sed -n -f sub/writes.sed ../${RT}/state.json`, join(dir, "sub"))).toBe(false)
    expect(shellReadOnly(`sed -n -f ${dir}/init.sed ${RT}/state.json`, join(dir, "sub"))).toBe(true) // absolute
    expect(shellReadOnly(`sed -n -f ${dir}/writes.sed ${RT}/state.json`, dir)).toBe(false)
  })
  test("a relative -f file is not a read when the command changes directory, or no directory is known", () => {
    expect(shellReadOnly(`cd sub && sed -n -f init.sed ../${RT}/state.json`, dir)).toBe(false)
    expect(shellReadOnly(`pushd sub; sed -n -f init.sed ../${RT}/state.json`, dir)).toBe(false)
    expect(shellReadOnly(`CDPATH= cd sub && sed -n -f init.sed ../${RT}/state.json`, dir)).toBe(false)
    expect(shellReadOnly(`cd sub && sed -n -f ${dir}/init.sed ../${RT}/state.json`, dir)).toBe(true)
    expect(shellReadOnly(`sed -n -f init.sed ${RT}/state.json`, null)).toBe(false)
    expect(shellReadOnly(`sed -n -f ${dir}/init.sed ${RT}/state.json`, null)).toBe(true)
    // the word `cd` inside a script is text
    expect(shellReadOnly(`sed -n -f init.sed -e '/cd home/p' ${RT}/state.json`, dir)).toBe(true)
  })
  test("a -f value the shell would change is not a read (even where the unexpanded name exists)", () => {
    expect(shellReadOnly(`sed -n -f ~/init.sed ${RT}/state.json`, dir)).toBe(false)
    expect(shellReadOnly(`sed -n -f $D/init.sed ${RT}/state.json`, dir)).toBe(false)
    expect(shellReadOnly(`sed -n -f *.sed ${RT}/state.json`, dir)).toBe(false)
    expect(shellReadOnly(`sed -n -f 'my scripts.sed' ${RT}/state.json`, dir)).toBe(false)
    expect(shellReadOnly(`sed -n -f '' p ${RT}/state.json`, dir)).toBe(false)
    expect(shellReadOnly(`sed -n -f -i ${RT}/state.json`, dir)).toBe(false)
    expect(shellReadOnly(`sed -n -finit.sed ${RT}/state.json`, dir)).toBe(true)
  })
  test("a -f file that is missing, a directory, a symlink or too big is not a read", () => {
    expect(shellReadOnly(`sed -n -f missing.sed ${RT}/state.json`, dir)).toBe(false)
    expect(shellReadOnly(`sed -n -f sub ${RT}/state.json`, dir)).toBe(false)
    expect(shellReadOnly(`sed -n -f link.sed ${RT}/state.json`, dir)).toBe(false)
    expect(shellReadOnly(`sed -n -f /dev/null ${RT}/state.json`, dir)).toBe(false)
    writeFileSync(join(dir, "big.sed"), "p\n".repeat(600000))
    expect(shellReadOnly(`sed -n -f big.sed ${RT}/state.json`, dir)).toBe(false)
  })
  test("cleanup", () => {
    rmSync(dir, { recursive: true, force: true })
  })
})
