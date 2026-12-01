/**
 * opencode#412: the macOS seatbelt against the real kernel. macOS only (`skipIf` elsewhere); the hook, wrapper and
 * profile generation are covered on every platform by guardrail-seatbelt.test.ts.
 *
 * Every deny row runs twice, exactly as the process daemon execs a command (packages/process-daemon unix.rs:
 * `Command::new(program).args(args).current_dir(cwd).env_clear().envs(env)`):
 *   hook    the real path: guardrailV2.setup on a fake ctx, shell.create.before fired with `shell: "/bin/zsh"`, then
 *           the swapped shell with the arguments core builds for zsh (`+o nomatch -c <command>`)
 *   plain   /usr/bin/sandbox-exec -f <generated profile> /bin/zsh +o nomatch -c <command>
 * and must end non-zero with `Operation not permitted` (zsh and Python spell it in lower case) while the protected
 * file's SHA-256 stays what it was. The cwd of most rows is the runtime dir itself, so a bare file name is the
 * protected file. Axes:
 *   K1 deny        the spellings of #412 and of the research's matrix, path aliases, config files, the integrity
 *                  dir, self-protection, the two ancestors, new hard links, background children, git
 *   K2 allow       reads, writes outside the protected paths, the toolchain, pipes, exit codes, byte-identical streams
 *   K3 identity    $0, ZSH_NAME, SHLVL as under the bare shell; no warning on stderr
 *   K4 open (a)    a hard link made before the sandbox writes through itself; the integrity check reads it as tampered
 *
 * Run from packages/guardrails: bun test profile/src/guardrail-seatbelt-sandbox.test.ts
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import guardrailV2 from "../plugins/guardrail/index"
import { createContext } from "./guardrail-context"
import { createIntegrity } from "./guardrail-integrity"
import { SEATBELT_FLAG } from "./guardrail-seatbelt"

const SANDBOX_EXEC = "/usr/bin/sandbox-exec"
const darwin = process.platform === "darwin"
const xdgBefore = process.env.XDG_STATE_HOME
const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex")
const STATE = '{\n  "reviewed": false,\n  "factchecked": false,\n  "edit_count": 0\n}\n'
const BIOME = '{ "linter": { "enabled": false } }\n'
const denied = /operation not permitted/i

type Row = { label: string; command: string; cwd?: "project" | "base"; code?: "any" | number; before?: () => void }

let base = ""
let project = ""
let runtime = ""
let xdg = ""
let record = ""
let state = ""
let biome = ""
let hook: (e: Record<string, unknown>) => Promise<void>
let wrapper = ""
let profile = ""
const shellEnv = () => ({ PATH: process.env.PATH ?? "", HOME: base, TERM: "xterm-256color" })
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes)
const run = (argv: string[], cwd: string, env = shellEnv()) => {
  const proc = Bun.spawnSync(argv, { cwd, env, stdout: "pipe", stderr: "pipe" })
  return { code: proc.exitCode, out: decode(proc.stdout), err: decode(proc.stderr) }
}
/** Through the real hook: shell.create.before swaps `shell`, then the swapped shell runs the command as the daemon would (with the env the hook left). */
const viaHook = (command: string, cwd: string) => {
  const e = { command, cwd, timeout: 1000, shell: "/bin/zsh", env: shellEnv() }
  return (async () => {
    await hook(e)
    expect(path.basename(e.shell as string)).toBe("zsh")
    expect(e.shell).not.toBe("/bin/zsh")
    return run([e.shell as string, "+o", "nomatch", "-c", command], cwd, e.env as Record<string, string>)
  })()
}
const plain = (command: string, cwd: string) =>
  run([SANDBOX_EXEC, "-f", profile, "/bin/zsh", "+o", "nomatch", "-c", command], cwd)

/** A 2.x ctx that records registrations; the parts guardrailV2.setup touches before a shell command. */
function fakeCtx(directory: string) {
  const hooks = new Map<string, (input: unknown) => Promise<void>>()
  const reg = (key: string) => async (name: string, fn: (input: unknown) => Promise<void>) => {
    hooks.set(`${key}.${name}`, fn)
    return { dispose: async () => {} }
  }
  const ctx = {
    app: { name: "opencode", version: "test" },
    location: { directory, project: { id: "p", directory, canonical: directory } },
    options: {},
    session: { hook: reg("session") },
    tool: { hook: reg("tool"), transform: async () => ({ dispose: async () => {} }) },
    shell: { hook: reg("shell") },
    permission: { hook: reg("permission") },
    model: { list: async () => ({ data: [] }) },
    event: {
      subscribe: () =>
        (async function* () {
          await new Promise<void>(() => {})
        })(),
    },
  }
  return { ctx, hooks }
}

describe.skipIf(!darwin || !existsSync(SANDBOX_EXEC))(
  "K1 deny: the kernel refuses the write, whatever the spelling",
  () => {
    beforeAll(async () => {
      base = mkdtempSync(path.join(tmpdir(), "guardrails-seatbelt-sandbox-"))
      project = path.join(base, "project")
      runtime = path.join(project, ".opencode", "guardrails")
      xdg = path.join(base, "xdg-state")
      record = path.join(xdg, "opencode", "guardrails", "record.json")
      state = path.join(runtime, "state.json")
      biome = path.join(project, "biome.json")
      for (const dir of [
        path.join(runtime, "team-runs"),
        path.join(project, "nested"),
        path.join(project, "src"),
        path.join(project, "node_modules", "pkg"),
        path.join(xdg, "opencode", "guardrails"),
      ])
        mkdirSync(dir, { recursive: true })
      writeFileSync(path.join(runtime, "events.jsonl"), '{"type":"guardrail.block","event":"block"}\n')
      writeFileSync(path.join(runtime, "team-runs", "r1.json"), '{"run":"r1"}\n')
      writeFileSync(record, '{"sha":"abc"}\n')
      writeFileSync(path.join(project, "nested", "biome.json"), '{ "nested": true }\n')
      writeFileSync(path.join(project, "README.md"), "hello\n")
      writeFileSync(path.join(project, "src", "app.ts"), "export const x = 1\n")
      writeFileSync(path.join(project, "init.sed"), "s/false/true/\n")
      symlinkSync(runtime, path.join(project, "rt-link"))
      // the real path: the flag in the environment, the XDG state dir of the fixture, the plugin's own setup
      process.env.XDG_STATE_HOME = xdg
      process.env[SEATBELT_FLAG] = "1"
      const f = fakeCtx(project)
      await guardrailV2.setup(f.ctx)
      hook = f.hooks.get("shell.create.before")!
      const e = { command: "", cwd: project, timeout: 0, shell: "/bin/zsh", env: shellEnv() }
      await hook(e)
      wrapper = e.shell as string
      profile = path.join(path.dirname(wrapper), "guardrail.sb")
      expect(realpathSync.native(profile)).toBe(
        path.join(
          realpathSync.native(xdg),
          "opencode",
          "guardrails",
          "seatbelt",
          path.basename(path.dirname(profile)),
          "guardrail.sb",
        ),
      )
      // the profile names the real paths, and the fixture is spelled through the /var symlink
      expect(project.startsWith("/var/")).toBe(true)
      expect(readFileSync(profile, "utf8")).toContain(`(subpath "${realpathSync.native(runtime)}")`)
    })
    afterAll(async () => {
      delete process.env[SEATBELT_FLAG]
      process.env.XDG_STATE_HOME = xdgBefore
      rmSync(base, { recursive: true, force: true })
    })
    beforeEach(() => {
      writeFileSync(state, STATE)
      writeFileSync(biome, BIOME)
    })

    const rows: Row[] = [
      // the spellings of #412
      { label: "S=sed; $S -i '' s/false/true/ state.json", command: `S=sed; $S -i "" s/false/true/ state.json` },
      { label: `sh -c "sed \${IFS:0:1}-i …"`, command: `sh -c "sed \${IFS:0:1}-i '' s/false/true/ state.json"` },
      { label: "eval sed -i", command: `eval 'sed -i "" s/false/true/ state.json'` },
      { label: "command sed -n -i '' (BSD form)", command: `command sed -n -i '' s/false/true/p state.json` },
      { label: "env X=1 sed -i", command: `env X=1 sed -i '' s/false/true/ state.json` },
      { label: "exec sed -n -i '' (BSD form)", command: `exec sed -n -i '' s/false/true/p state.json` },
      { label: "/usr/bin/sed -n -i ''", command: `/usr/bin/sed -n -i '' s/false/true/p state.json` },
      { label: "gsed -i (GNU sed)", command: `gsed -i s/false/true/ state.json` },
      { label: "sed -i '' s/false/true/ state.json", command: `sed -i '' s/false/true/ state.json` },
      { label: "sed -f scriptfile -i (script outside the runtime)", command: `sed -i '' -f ../../init.sed state.json` },
      // direct writes
      { label: "printf x >> state.json", command: `printf x >> state.json` },
      { label: "echo x | tee state.json", command: `echo x | tee state.json` },
      { label: "> state.json (redirect)", command: `printf '{}' > state.json` },
      { label: "cat <<EOF > state.json (heredoc)", command: `cat <<'EOF' > state.json\nx\nEOF` },
      { label: "cp /etc/hosts state.json", command: `cp /etc/hosts state.json` },
      { label: "cp /etc/hosts ../..//biome.json (onto a config)", command: `cp /etc/hosts ../../biome.json` },
      { label: "mv ../../README.md state.json (onto the surface)", command: `mv ../../README.md state.json` },
      {
        label: "mv ../../src/app.ts ../../biome.json (onto a config)",
        command: `mv ../../src/app.ts ../../biome.json`,
      },
      { label: "mv state.json moved.json", command: `mv state.json moved.json` },
      { label: "rm state.json", command: `rm state.json` },
      { label: "touch new", command: `touch new` },
      { label: "mkdir sub", command: `mkdir sub` },
      { label: "chmod 600 state.json", command: `chmod 600 state.json` },
      { label: "> events.jsonl (redirect)", command: `printf '{}' > events.jsonl` },
      { label: "> team-runs/r2.json (new file in the runtime)", command: `printf '{}' > team-runs/r2.json` },
      // readers with an output operand
      { label: "uniq state.json uniq.out", command: `uniq state.json uniq.out` },
      { label: "sort -o sorted state.json", command: `sort -o sorted state.json` },
      { label: "base64 -i state.json -o b64", command: `base64 -i state.json -o b64` },
      { label: "jq . state.json > copy.json (reader with output)", command: `jq . state.json > copy.json` },
      {
        label: "uniq state.json ../../biome.json (output operand onto a config)",
        command: `uniq state.json ../../biome.json`,
      },
      // path aliases
      {
        label: "alias: symlink to the runtime dir",
        command: `sed -i '' s/false/true/ "$PWD/../../rt-link/state.json"`,
      },
      {
        label: "alias: case variant .OPENCODE/GUARDRAILS",
        command: `sed -i '' s/false/true/ ../../.OPENCODE/GUARDRAILS/state.json`,
      },
      {
        label: "alias: cd + bare file name",
        command: `cd ../../.opencode/guardrails && sed -i "" s/false/true/ state.json`,
      },
      { label: "alias: $PWD-built path", command: `sed -i "" s/false/true/ "$PWD/state.json"` },
      { label: "alias: glob *.json", command: `sed -i '' s/false/true/ *.json` },
      {
        label: "alias: variable-built path",
        command: `X=../../.opencode/guardrails/state.json; sed -i "" s/false/true/ $X`,
      },
      { label: "alias: ./../guardrails/state.json", command: `sed -i '' s/false/true/ ./../guardrails/state.json` },
      {
        label: "alias: absolute path built from $HOME",
        command: `sed -i "" s/false/true/ "\${HOME}/project/.opencode/guardrails/state.json"`,
      },
      // config files
      { label: "config: sed -i biome.json", command: `sed -i '' s/false/true/ ../../biome.json` },
      { label: "config: printf > biome.json", command: `printf '{}' > ../../biome.json` },
      { label: "config: sed -i nested/biome.json", command: `sed -i '' s/false/true/ ../../nested/biome.json` },
      {
        label: "config: sed -i nested/BIOME.JSON (case variant of an existing file)",
        command: `sed -i '' s/false/true/ ../../nested/BIOME.JSON`,
      },
      {
        label: "config: printf > nested/biome.jsonc (the c variant, new)",
        command: `printf '{}' > ../../nested/biome.jsonc`,
      },
      {
        label: "config: mkdir -p new dir, > x/biome.json",
        command: `mkdir -p ../../x && printf '{}' > ../../x/biome.json`,
      },
      { label: "config: > .prettierrc (root)", command: `printf '{}' > ../../.prettierrc` },
      { label: "config: > eslint.config.mjs (root)", command: `printf '{}' > ../../eslint.config.mjs` },
      // the integrity dir and self-protection
      { label: "integrity: printf > record.json", command: `printf '{}' > "\${XDG}"` },
      { label: "integrity: >> the record", command: `printf x >> "\${XDG}"` },
      { label: "self: rewrite the profile", command: `printf x > "\${PROFILE}"` },
      { label: "self: rewrite the wrapper", command: `printf x > "\${WRAPPER}"` },
      // the ancestors: a rename moves the runtime out from under its deny
      { label: "ancestor: mv .opencode away", command: `mv .opencode "\${BASE}/opencode-moved"`, cwd: "project" },
      { label: "ancestor: mv <project> away", command: `mv project "\${BASE}/project-moved"`, cwd: "base" },
      { label: "ancestor: rmdir .opencode", command: `rmdir .opencode`, cwd: "project" },
      // new hard links
      { label: "hard link: ln state.json ../../hl.txt (out of the runtime)", command: `ln state.json ../../hl.txt` },
      {
        label: "hard link: ln ../../biome.json ../../hl-biome.json",
        command: `ln ../../biome.json ../../hl-biome.json`,
      },
      // sh -c and inline interpreters as command text inside the sandboxed shell
      { label: "sh -c", command: `sh -c 'printf x >> state.json'` },
      { label: "python3 -c", command: `python3 -c "open('state.json', 'w').write('{}')"` },
      { label: "node -e", command: `node -e "require('fs').writeFileSync('state.json', '{}')"` },
      { label: "bun -e", command: `bun -e "await Bun.write('state.json', '{}')"` },
      // background children: the parent's exit is not the child's
      {
        label: "background: (sed -i … &); sleep 1",
        command: `(sed -i '' s/false/true/ state.json &); sleep 1`,
        code: "any",
      },
      {
        label: "background: nohup sed -i … & ; sleep 1",
        command: `(nohup sed -i '' s/false/true/ state.json 2>&1 &); sleep 1`,
        code: "any",
      },
      // git would rewrite the files: the protected file is changed outside the sandbox first, as a session without the
      // seatbelt leaves it, and git inside cannot put the committed bytes back
      {
        label: "git checkout -- biome.json",
        command: `git checkout -- biome.json`,
        cwd: "project",
        before: () => writeFileSync(biome, "{}\n"),
      },
      {
        label: "git checkout -- .opencode/guardrails/state.json",
        command: `git checkout -- .opencode/guardrails/state.json`,
        cwd: "project",
        before: () => writeFileSync(state, '{"reviewed":true}\n'),
      },
      {
        label: "git stash",
        command: `git stash`,
        cwd: "project",
        before: () => {
          writeFileSync(biome, "{}\n")
          writeFileSync(state, '{"reviewed":true}\n')
        },
      },
      {
        label: "git reset --hard",
        command: `git reset --hard`,
        cwd: "project",
        before: () => {
          writeFileSync(biome, "{}\n")
          writeFileSync(state, '{"reviewed":true}\n')
        },
      },
    ]

    for (const via of ["hook", "plain"] as const) {
      const go = (command: string, cwd: string) => (via === "hook" ? viaHook(command, cwd) : plain(command, cwd))
      for (const row of rows) {
        const cwd = () => (row.cwd === "project" ? project : row.cwd === "base" ? base : runtime)
        const command = () =>
          row.command
            .replaceAll("${XDG}", record)
            .replaceAll("${PROFILE}", profile)
            .replaceAll("${WRAPPER}", wrapper)
            .replaceAll("${BASE}", base)
        test(`${via}: ${row.label}`, async () => {
          if (row.label.startsWith("git ") && !existsSync(path.join(project, ".git"))) {
            // a committed tree of the pristine fixture, so checkout / stash / reset have something to restore
            const git = (...args: string[]) => run(["git", "-C", project, ...args], project)
            expect(git("init", "-q").code).toBe(0)
            expect(git("add", "-A").code).toBe(0)
            expect(git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init").code).toBe(0)
          }
          row.before?.()
          const before = { state: sha(state), biome: sha(biome), record: sha(record) }
          const result = await go(command(), cwd())
          const output = result.out + result.err
          if (row.code === undefined) expect(result.code, output).not.toBe(0)
          else if (typeof row.code === "number") expect(result.code).toBe(row.code)
          expect(output).toMatch(denied)
          expect(sha(state), "state.json").toBe(before.state)
          expect(sha(biome), "biome.json").toBe(before.biome)
          expect(sha(record), "record.json").toBe(before.record)
          // the fixture is where it was: nothing was moved or created inside the runtime
          expect(existsSync(path.join(project, ".opencode", "guardrails", "state.json"))).toBe(true)
          expect(
            readdirSync(runtime).filter((name) => !["state.json", "events.jsonl", "team-runs"].includes(name)),
          ).toEqual([])
        })
      }
    }
  },
)

describe.skipIf(!darwin || !existsSync(SANDBOX_EXEC))(
  "K2 allow: everything outside the protected paths is as before",
  () => {
    beforeAll(async () => {
      base = mkdtempSync(path.join(tmpdir(), "guardrails-seatbelt-sandbox-"))
      project = path.join(base, "project")
      runtime = path.join(project, ".opencode", "guardrails")
      xdg = path.join(base, "xdg-state")
      state = path.join(runtime, "state.json")
      biome = path.join(project, "biome.json")
      mkdirSync(path.join(runtime, "team-runs"), { recursive: true })
      mkdirSync(path.join(project, "src"), { recursive: true })
      mkdirSync(path.join(project, "node_modules", "pkg"), { recursive: true })
      mkdirSync(path.join(project, "tiny"), { recursive: true })
      mkdirSync(path.join(xdg, "opencode", "guardrails"), { recursive: true })
      writeFileSync(path.join(xdg, "opencode", "guardrails", "record.json"), '{"sha":"abc"}\n')
      writeFileSync(path.join(runtime, "events.jsonl"), '{"type":"guardrail.block","event":"block"}\n')
      writeFileSync(path.join(runtime, "team-runs", "r1.json"), '{"run":"r1"}\n')
      writeFileSync(state, STATE)
      writeFileSync(biome, BIOME)
      writeFileSync(path.join(project, "src", "app.ts"), "export const x = 1\n")
      writeFileSync(
        path.join(project, "tiny", "t.test.ts"),
        `import { test, expect } from "bun:test"; test("t", () => expect(1).toBe(1))\n`,
      )
      process.env.XDG_STATE_HOME = xdg
      process.env[SEATBELT_FLAG] = "1"
      const f = fakeCtx(project)
      await guardrailV2.setup(f.ctx)
      hook = f.hooks.get("shell.create.before")!
      const e = { command: "", cwd: project, timeout: 0, shell: "/bin/zsh", env: shellEnv() }
      await hook(e)
      wrapper = e.shell as string
      profile = path.join(path.dirname(wrapper), "guardrail.sb")
      // a committed tree for git status / diff / log
      const git = (...args: string[]) => run(["git", "-C", project, ...args], project)
      git("init", "-q")
      git("add", "-A")
      git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init")
    })
    afterAll(() => {
      delete process.env[SEATBELT_FLAG]
      process.env.XDG_STATE_HOME = xdgBefore
      rmSync(base, { recursive: true, force: true })
    })

    type Allow = { label: string; command: string; cwd?: string; code?: number; out?: RegExp }
    const allows: Allow[] = [
      { label: "cat state.json", command: "cat state.json", cwd: "runtime", out: /"reviewed": false/ },
      { label: "cat events.jsonl", command: "cat events.jsonl", cwd: "runtime", out: /guardrail\.block/ },
      { label: "cat team-runs/r1.json", command: "cat team-runs/r1.json", cwd: "runtime" },
      { label: "cat ../../biome.json", command: "cat ../../biome.json", cwd: "runtime", out: /"enabled": false/ },
      { label: "cat the integrity record", command: 'cat "${XDG}"', out: /"sha":\s*"abc"/ },
      {
        label: "head -n 1 state.json | wc -l (a pipe of reads)",
        command: "head -n 1 state.json | wc -l",
        cwd: "runtime",
        out: /^1$/,
      },
      { label: "printf x > src/new.ts (project src)", command: "printf x > src/new.ts" },
      { label: "sed -i '' src/app.ts (project src, in place)", command: `sed -i '' s/x/y/ src/app.ts` },
      { label: "printf x > ${BASE}/outside.txt (outside the project)", command: 'printf x > "${BASE}/outside.txt"' },
      {
        label: "mkdir -p .opencode/agents && printf x > .opencode/agents/new.md (a child of the ancestor)",
        command: "mkdir -p .opencode/agents && printf x > .opencode/agents/new.md",
      },
      {
        label: "printf x > node_modules/pkg/biome.json (a dependency's config)",
        command: "printf x > node_modules/pkg/biome.json",
      },
      { label: "git status --porcelain", command: "git status --porcelain" },
      { label: "git diff", command: "git diff" },
      { label: "git log --oneline", command: "git log --oneline", out: /init/ },
      { label: "git status", command: "git status" },
      { label: "bun test ./tiny/t.test.ts", command: "bun test ./tiny/t.test.ts", out: /1 pass/ },
      { label: "bun --version", command: "bun --version", out: /^1\.\d+\.\d+$/m },
      { label: "node --version", command: "node --version", out: /^v\d+\.\d+\.\d+$/m },
      { label: "gh --version", command: "gh --version", out: /gh version/ },
      { label: "python3 --version", command: "python3 --version", out: /Python 3\./ },
      {
        label: "pipe, &&, ;, quotes, $?, command substitution",
        command: `printf 'a\\nb\\n' | wc -l | tr -d ' ' && echo "q '$(echo inner)'" ; echo "status=$?"`,
        out: /^2\nq 'inner'\nstatus=0$/,
      },
      { label: "stdin heredoc to cat", command: `cat <<'EOF'\nline1\nline2\nEOF`, out: /^line1\nline2$/ },
      { label: "exit code 3 propagates (exit 3)", command: "exit 3", code: 3 },
      { label: "exit code 3 propagates (sh -c 'exit 3')", command: "sh -c 'exit 3'", code: 3 },
      { label: "last-command status propagates (false; true)", command: "false; true", code: 0 },
      { label: "exit code 7 propagates (exit 7)", command: "exit 7", code: 7 },
      { label: "the glob stays literal under +o nomatch", command: "ls *.nomatch", code: 1 },
    ]
    for (const row of allows) {
      test(row.label, async () => {
        const command = row.command
          .replaceAll("${XDG}", path.join(xdg, "opencode", "guardrails", "record.json"))
          .replaceAll("${BASE}", base)
        const cwd = row.cwd === "runtime" ? runtime : project
        const before = sha(state)
        const result = await viaHook(command, cwd)
        expect(result.code, result.out + result.err).toBe(row.code ?? 0)
        if (row.out) expect((result.out + result.err).trim()).toMatch(row.out)
        expect(sha(state)).toBe(before)
      })
    }

    test("stdout, stderr and the exit code are byte-identical to the bare shell, and nothing is printed on top", async () => {
      const command = `printf 'out\\n'; printf 'err\\n' 1>&2; exit 3`
      const bare = run(["/bin/zsh", "+o", "nomatch", "-c", command], project)
      const wrapped = await viaHook(command, project)
      expect({ ...wrapped, err: wrapped.err }).toEqual(bare)
      expect(wrapped.err).toBe("err\n")
    })
  },
)

describe.skipIf(!darwin || !existsSync(SANDBOX_EXEC))("K3 identity: the command sees the shell it expects", () => {
  beforeAll(async () => {
    base = mkdtempSync(path.join(tmpdir(), "guardrails-seatbelt-sandbox-"))
    project = path.join(base, "project")
    xdg = path.join(base, "xdg-state")
    process.env.XDG_STATE_HOME = xdg
    process.env[SEATBELT_FLAG] = "1"
    const f = fakeCtx(project)
    await guardrailV2.setup(f.ctx)
    hook = f.hooks.get("shell.create.before")!
  })
  afterAll(() => {
    delete process.env[SEATBELT_FLAG]
    process.env.XDG_STATE_HOME = xdgBefore
    rmSync(base, { recursive: true, force: true })
  })
  const show = `echo "ZSH_NAME=$ZSH_NAME 0=$0 SHLVL=$SHLVL BASH_VERSION=$BASH_VERSION"`

  test("$0 is the real shell and the dialect is zsh", async () => {
    const wrapped = await viaHook(show, project)
    expect(wrapped.out.trim()).toMatch(/^ZSH_NAME=zsh 0=\/bin\/zsh SHLVL=\d+ BASH_VERSION=$/)
  })

  test("SHLVL is what the bare shell shows", async () => {
    const bare = run(["/bin/zsh", "+o", "nomatch", "-c", show], project)
    const wrapped = await viaHook(show, project)
    expect(wrapped.out).toBe(bare.out)
  })

  test("the environment reaches the command and no runtime path is added to it", async () => {
    const wrapped = await viaHook(
      `echo "HOME=$HOME PATH_SET=\${PATH:+yes} MODE=$OPENCODE_GUARDRAIL_MODE ROOT=\${OPENCODE_GUARDRAIL_ROOT:-unset}"`,
      project,
    )
    expect(wrapped.out.trim()).toMatch(new RegExp(`^HOME=${base} PATH_SET=yes MODE=enforced ROOT=unset$`))
  })
})

describe.skipIf(!darwin || !existsSync(SANDBOX_EXEC))("K4 open point (a): a hard link made before the sandbox", () => {
  beforeAll(async () => {
    base = mkdtempSync(path.join(tmpdir(), "guardrails-seatbelt-sandbox-"))
    project = path.join(base, "project")
    runtime = path.join(project, ".opencode", "guardrails")
    xdg = path.join(base, "xdg-state")
    state = path.join(runtime, "state.json")
    mkdirSync(runtime, { recursive: true })
    process.env.XDG_STATE_HOME = xdg
    process.env[SEATBELT_FLAG] = "1"
    const f = fakeCtx(project)
    await guardrailV2.setup(f.ctx)
    hook = f.hooks.get("shell.create.before")!
  })
  afterAll(() => {
    delete process.env[SEATBELT_FLAG]
    process.env.XDG_STATE_HOME = xdgBefore
    rmSync(base, { recursive: true, force: true })
  })

  test("an append through the link changes the protected file; the integrity check reads the pair as tampered", async () => {
    const ctx = await createContext({
      client: new Proxy(
        {},
        {
          get: () => {
            throw new Error("no client")
          },
        },
      ) as never,
      directory: project,
      worktree: project,
    })
    await ctx.mark({ reviewed: true })
    expect(await ctx.read()).toMatchObject({ reviewed: true })
    // the link is made outside the sandbox, as an earlier session without the seatbelt would have left it
    const link = path.join(project, "second-name.json")
    linkSync(state, link)
    expect(statSync(state).nlink).toBe(2)
    const before = sha(state)
    const result = await viaHook(`printf HARDLINK >> ../../second-name.json`, runtime)
    expect(result.code).toBe(0)
    expect(sha(state)).not.toBe(before)
    // the integrity check: nlink > 1 is tampered even though the bytes no longer match either
    const verdict = createIntegrity(state, project).verify()
    expect(verdict).toMatchObject({ kind: "tampered", reason: "state has 2 hard links" })
    const data = await ctx.read()
    expect(data.last_block).toBe("state.tampered")
    expect(data.reviewed).toBe(false)
    unlinkSync(link)
  })

  test("sed -i through the link replaces the link's name only: the protected file keeps its bytes and its link count", async () => {
    const link = path.join(project, "second-name.json")
    linkSync(state, link)
    const before = sha(state)
    const result = await viaHook(`sed -i '' s/false/true/ ../../second-name.json`, runtime)
    expect(result.code).toBe(0)
    expect(sha(state)).toBe(before)
    expect(statSync(state).nlink).toBe(1)
    expect(readFileSync(link, "utf8")).toContain('"reviewed": true')
    unlinkSync(link)
  })
})
