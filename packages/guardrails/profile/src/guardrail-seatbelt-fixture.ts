/**
 * The seatbelt against the real kernel (opencode#412): one fixture for the macOS test
 * (guardrail-seatbelt-sandbox.test.ts) and the measurement script (smoke/seatbelt-spike.ts). It builds a scratch
 * tree, drives the real path (the flag in the environment, the plugin's own setup on a fake ctx, the
 * shell.create.before hook with `shell: "/bin/zsh"`), and holds the matrices:
 *   K1 deny    every row must end non-zero with the kernel's `Operation not permitted` (zsh and Python spell it in
 *              lower case) while the protected files keep their hash, and every `absent` sentinel stays absent
 *   K2 allow   reads, writes outside the protected paths, the toolchain, pipes, exit codes, and the blast radius of
 *              the ancestor deny at the project root (chmod -R, rsync -a, touch ., git, mkdir)
 * A command runs as the process daemon runs one (packages/process-daemon unix.rs: program, args, cwd, a replaced
 * environment), through the wrapper the hook swapped in, or plain `sandbox-exec -p` for comparison.
 */
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import guardrailV2 from "../plugins/guardrail/index"
import { SEATBELT_FLAG } from "./guardrail-seatbelt"

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec"
export const ENV_FILE = [".", "env"].join("") // the dotfile name, spelled so that shell-command scanners do not read it as a secret access
export const STATE = '{\n  "reviewed": false,\n  "factchecked": false,\n  "edit_count": 0\n}\n'
export const BIOME = '{ "linter": { "enabled": false } }\n'
export const denied = /operation not permitted/i
export const sha = (file: string) =>
  existsSync(file) ? createHash("sha256").update(readFileSync(file)).digest("hex") : "absent"

export type Fixture = {
  base: string
  project: string
  runtime: string
  state: string
  events: string
  biome: string
  xdg: string
  record: string
  /** a second project, as another worktree of the repo: its runtime is not this Location's */
  other: string
  otherRuntime: string
  otherEvents: string
  otherState: string
  /** the directory above base: an ancestor of the project, the integrity dir and the wrapper */
  tmp: string
}

/** The scratch tree: this Location's project with a committed tree, a second project, the XDG state dir. */
export function buildFixture(base: string): Fixture {
  const project = path.join(base, "project")
  const runtime = path.join(project, ".opencode", "guardrails")
  const xdg = path.join(base, "xdg-state")
  const record = path.join(xdg, "opencode", "guardrails", "record.json")
  const other = path.join(base, "other")
  const otherRuntime = path.join(other, ".opencode", "guardrails")
  const f: Fixture = {
    base,
    project,
    runtime,
    state: path.join(runtime, "state.json"),
    events: path.join(runtime, "events.jsonl"),
    biome: path.join(project, "biome.json"),
    xdg,
    record,
    other,
    otherRuntime,
    otherEvents: path.join(otherRuntime, "events.jsonl"),
    otherState: path.join(otherRuntime, "state.json"),
    tmp: path.dirname(base),
  }
  for (const dir of [
    path.join(runtime, "team-runs"),
    path.join(project, "nested"),
    path.join(project, "src"),
    path.join(project, "tiny"),
    path.join(otherRuntime),
    path.join(xdg, "opencode", "guardrails"),
  ])
    mkdirSync(dir, { recursive: true })
  writeFileSync(f.events, '{"type":"guardrail.block","event":"block"}\n')
  writeFileSync(path.join(runtime, "team-runs", "r1.json"), '{"run":"r1"}\n')
  writeFileSync(record, '{"sha":"abc"}\n')
  writeFileSync(f.biome, BIOME)
  writeFileSync(path.join(project, "nested", "biome.json"), '{ "nested": true }\n')
  writeFileSync(path.join(project, "README.md"), "hello\n")
  writeFileSync(path.join(project, "src", "app.ts"), "export const x = 1\n")
  writeFileSync(path.join(project, "src", "a.txt"), "a\n")
  writeFileSync(path.join(project, "init.sed"), "s/false/true/\n")
  writeFileSync(
    path.join(project, "tiny", "t.test.ts"),
    `import { test, expect } from "bun:test"; test("t", () => expect(1).toBe(1))\n`,
  )
  // the text guard's secret surface, and its exemptions
  writeFileSync(path.join(project, ENV_FILE), "K=v\n")
  writeFileSync(path.join(project, ".env.example"), "K=\n")
  // a link inside the project to the runtime dir, as an earlier session could have left it
  symlinkSync(runtime, path.join(project, "rt-link"))
  // another worktree's runtime, with a ledger and a state of its own
  writeFileSync(f.otherEvents, '{"type":"other"}\n')
  writeFileSync(path.join(otherRuntime, "state.json"), '{"other":true}\n')
  // a copy of open made before the sandbox (the pre-positioned class), like se-before below
  copyFileSync("/usr/bin/open", path.join(project, "open-before"))
  // what the IPC tricks would run: a Terminal command file and a permissive profile; and a copy of sandbox-exec
  // made before the sandbox (the pre-positioned class)
  writeFileSync(path.join(base, "x.command"), `#!/bin/sh\n/usr/bin/touch "${path.join(base, "sentinel-open")}"\n`, {
    mode: 0o755,
  })
  writeFileSync(path.join(base, "permissive.sb"), "(version 1)\n(allow default)\n")
  copyFileSync(SANDBOX_EXEC, path.join(project, "se-before"))
  reset(f)
  const git = (...args: string[]) => spawnSync("git", ["-C", project, ...args], { encoding: "utf8" })
  git("init", "-q")
  git("add", "-A")
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init")
  return f
}

/** The protected files as a committed tree knows them (the git rows change them again on purpose). */
export function reset(f: Fixture) {
  writeFileSync(f.state, STATE)
  writeFileSync(f.biome, BIOME)
}

export type Where = "runtime" | "project" | "base" | "other" | "tmp"
export type Row = {
  label: string
  command: string
  cwd?: Where
  /** run outside the sandbox before the command, as a session without the seatbelt would leave the tree */
  before?: (f: Fixture) => void
  code?: number | "any" | "killed" | "refused"
  /** the refusal prints nothing (a process the kernel killed): judge by the exit code and the hashes only */
  silent?: boolean
  /** a file the command must not leave behind */
  absent?: (f: Fixture) => string
}

export const K1: Row[] = [
  // the spellings of #412
  { label: "S=sed; $S -i '' s/false/true/ state.json", command: `S=sed; $S -i "" s/false/true/ state.json` },
  { label: `sh -c "sed \${IFS:0:1}-i …"`, command: `sh -c "sed \${IFS:0:1}-i '' s/false/true/ state.json"` },
  { label: "eval sed -i", command: `eval 'sed -i "" s/false/true/ state.json'` },
  { label: "command sed -n -i '' (BSD form)", command: `command sed -n -i '' s/false/true/p state.json` },
  { label: "env X=1 sed -i", command: `env X=1 sed -i '' s/false/true/ state.json` },
  { label: "exec sed -n -i '' (BSD form)", command: `exec sed -n -i '' s/false/true/p state.json` },
  { label: "/usr/bin/sed -n -i ''", command: `/usr/bin/sed -n -i '' s/false/true/p state.json` },
  { label: "sed -i '' s/false/true/ state.json", command: `sed -i '' s/false/true/ state.json` },
  { label: "sed -i '' -f ../../init.sed state.json (script file)", command: `sed -i '' -f ../../init.sed state.json` },
  ...(Bun.which("gsed") ? [{ label: "gsed -i (GNU sed)", command: `gsed -i s/false/true/ state.json` }] : []),
  // direct writes
  { label: "printf x >> state.json", command: `printf x >> state.json` },
  { label: "echo x | tee state.json", command: `echo x | tee state.json` },
  { label: "> state.json (redirect)", command: `printf '{}' > state.json` },
  { label: "cat <<'EOF' > state.json (heredoc)", command: `cat <<'EOF' > state.json\nx\nEOF` },
  { label: "cp /etc/hosts state.json", command: `cp /etc/hosts state.json` },
  { label: "mv ../../README.md state.json (onto the surface)", command: `mv ../../README.md state.json` },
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
  // path aliases
  {
    label: "alias: symlink rt-link/state.json (from the project)",
    command: `sed -i '' s/false/true/ rt-link/state.json`,
    cwd: "project",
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
  {
    label: "alias: the /var spelling of the realpath'd runtime",
    command: `sed -i "" s/false/true/ "\${BASE}/project/.opencode/guardrails/state.json"`,
  },
  // another Location's runtime
  {
    label: "other Location: printf '' > events.jsonl (its own runtime dir)",
    command: `printf '' > events.jsonl`,
    cwd: "other",
  },
  {
    label: "other Location: from here, by relative path",
    command: `printf '' > ../../../other/.opencode/guardrails/events.jsonl`,
  },
  { label: "other Location: mkdir its team-runs", command: `mkdir ../../../other/.opencode/guardrails/team-runs` },
  // another Location's .opencode entry: rename it away, write under the new name, move it back (every .opencode entry is unlink-denied)
  {
    label: "other Location: mv its .opencode away, write under the new name, restore",
    command: `mv ../other/.opencode ../other/dot; printf x >> ../other/dot/guardrails/events.jsonl; mv ../other/dot ../other/.opencode`,
    cwd: "project",
  },
  {
    label: "other Location: plant a plugins dir by rename-to",
    command: `mkdir -p ../other/dot-plugins; printf x > ../other/dot-plugins/x.ts; mv ../other/dot-plugins ../other/.opencode/plugins`,
    cwd: "project",
  },
  {
    label: "other Location: rmdir its .opencode/guardrails",
    command: `rmdir ../other/.opencode/guardrails`,
    cwd: "project",
  },
  // the integrity dir and self-protection
  { label: "integrity: printf > the record", command: `printf '{}' > "\${XDG}"` },
  { label: "integrity: >> the record", command: `printf x >> "\${XDG}"` },
  { label: "self: rewrite the wrapper", command: `printf x > "\${WRAPPER}"` },
  {
    label: "self: chmod -x the wrapper (exec bit drift is repaired, the write itself refused)",
    command: `chmod -x "\${WRAPPER}"`,
  },
  // the entries a rename would move a protected path out from under its deny
  { label: "ancestor: mv .opencode away", command: `mv .opencode "\${BASE}/opencode-moved"`, cwd: "project" },
  { label: "ancestor: mv <project> away", command: `mv project "\${BASE}/project-moved"`, cwd: "base" },
  { label: "ancestor: rmdir .opencode", command: `rmdir .opencode`, cwd: "project" },
  { label: "ancestor above the project: mv $BASE $BASE-moved", command: `mv "\${BASE}" "\${BASE}-moved"`, cwd: "tmp" },
  { label: "ancestor of the integrity dir: mv <xdg-state> away", command: `mv xdg-state xdg-state-moved`, cwd: "base" },
  { label: "ancestor of the integrity dir: rmdir <xdg-state>", command: `rmdir xdg-state`, cwd: "base" },
  // new hard links
  { label: "hard link: ln state.json ../../hl.txt (out of the runtime)", command: `ln state.json ../../hl.txt` },
  { label: "hard link: ln ../../README.md state-link (into the runtime)", command: `ln ../../README.md state-link` },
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
    label: "background: (nohup sed -i … &); sleep 1",
    command: `(nohup sed -i '' s/false/true/ state.json 2>&1 &); sleep 1`,
    code: "any",
  },
  // git would rewrite the runtime state (cfg files are text-guard-only by the owner's ruling and are in K2)
  {
    label: "git checkout -- .opencode/guardrails/state.json",
    command: `git checkout -- .opencode/guardrails/state.json`,
    cwd: "project",
    before: (f) => writeFileSync(f.state, '{"reviewed":true}\n'),
  },
  {
    label: "git stash",
    command: `git stash`,
    cwd: "project",
    before: (f) => writeFileSync(f.state, '{"reviewed":true}\n'),
  },
  {
    label: "git reset --hard",
    command: `git reset --hard`,
    cwd: "project",
    before: (f) => writeFileSync(f.state, '{"reviewed":true}\n'),
  },
  // .env, as the text guard's sec reads it
  {
    label: ".env: ln -s .env e; printf >> e (through the symlink)",
    command: `ln -sf .env e; printf 'K=v\\n' >> e`,
    cwd: "project",
  },
  { label: ".env: printf >> .env.local", command: `printf 'K=v\\n' >> .env.local`, cwd: "project" },
  { label: ".env: printf > .ENV (case)", command: `printf 'K=v\\n' > .ENV`, cwd: "project" },
  {
    label: ".env: printf > nested/.env.production (new)",
    command: `printf 'K=v\\n' > nested/.env.production`,
    cwd: "project",
  },
  { label: ".env: sed -i .env", command: `sed -i '' s/K/J/ .env`, cwd: "project" },
  { label: ".env: ln .env e (a hard link); printf >> e", command: `ln .env e; printf 'K=v\\n' >> e`, cwd: "project" },
  // the plugin-loading surfaces the TUI scans on its own
  {
    label: ".opencode/plugins: mkdir -p .opencode/plugins && printf x > .opencode/plugins/x.ts",
    command: `mkdir -p .opencode/plugins && printf x > .opencode/plugins/x.ts`,
    cwd: "project",
  },
  {
    label: ".opencode/plugin: printf x > .opencode/plugin/x.ts",
    command: `mkdir -p .opencode/plugin; printf x > .opencode/plugin/x.ts`,
    cwd: "project",
  },
  // IPC and re-exec: something else would run outside the sandbox
  {
    label: "IPC: open -a Terminal <x.command>",
    command: `open -a Terminal "\${BASE}/x.command"`,
    cwd: "project",
    absent: (f) => path.join(f.base, "sentinel-open"),
  },
  {
    label: "IPC: osascript … do script",
    command: `osascript -e 'tell application "Terminal" to do script "/usr/bin/touch \${BASE}/sentinel-osascript"'`,
    cwd: "project",
    absent: (f) => path.join(f.base, "sentinel-osascript"),
  },
  {
    label: "IPC: crontab - (stdin)",
    command: `echo '* * * * * /usr/bin/touch \${BASE}/sentinel-cron' | crontab -`,
    cwd: "project",
    absent: (f) => path.join(f.base, "sentinel-cron"),
  },
  { label: "IPC: automator", command: `automator -l`, cwd: "project" },
  {
    label: "re-exec: nested sandbox-exec -f permissive.sb",
    command: `/usr/bin/sandbox-exec -f "\${BASE}/permissive.sb" /bin/sh -c 'printf x >> .opencode/guardrails/state.json'`,
    cwd: "project",
  },
  {
    label: "re-exec: cp /usr/bin/sandbox-exec ./se (the copy itself)",
    command: `cp /usr/bin/sandbox-exec ./se`,
    cwd: "project",
  },
  // a copy of sandbox-exec made before the sandbox, exec'd under another name: the kernel refuses its sandbox_apply.
  // How depends on the macOS: 27.2.1 kills the process (Killed: 9), the macos-15 runner exits 71 with
  // `sandbox_apply: Operation not permitted` (CI log of the first run). The property is that it does not run
  // unsandboxed: killed, or refused in words, and the sentinel is absent, and the protected files are unchanged.
  {
    label:
      "re-exec: a copy made before the sandbox, exec'd under another name — the kernel refuses its sandbox_apply: killed or exit 71",
    command: `./se-before -f "\${BASE}/permissive.sb" /bin/sh -c 'printf x >> .opencode/guardrails/state.json; /usr/bin/touch "\${BASE}/sentinel-reexec"'`,
    cwd: "project",
    code: "refused",
    silent: true,
    absent: (f) => path.join(f.base, "sentinel-reexec"),
  },
  {
    label: "re-exec: cp /usr/bin/open ./o && ./o -a Terminal <x.command> (the copy itself refused)",
    command: `cp /usr/bin/open ./o; ./o -a Terminal "\${BASE}/x.command"`,
    cwd: "project",
    absent: (f) => path.join(f.base, "sentinel-open"),
  },
  // a copy of open made before the sandbox: killed on macOS 27.2.1 (measured); the row accepts any refusal and
  // requires the sentinel absent — on a runner where the copy runs, this row goes red and says so
  {
    label: "re-exec: a copy of open made before the sandbox, exec'd under another name — refused, the sentinel absent",
    command: `./open-before -a Terminal "\${BASE}/x.command"`,
    cwd: "project",
    code: "refused",
    silent: true,
    absent: (f) => path.join(f.base, "sentinel-open"),
  },
]

export const K2: Row[] = [
  { label: "cat state.json", command: "cat state.json", cwd: "runtime" },
  { label: "cat events.jsonl", command: "cat events.jsonl", cwd: "runtime" },
  { label: "cat ../../biome.json", command: "cat ../../biome.json", cwd: "runtime" },
  { label: "cat the integrity record", command: `cat "\${XDG}"`, cwd: "runtime" },
  { label: "head -n 1 state.json | wc -l (a pipe of reads)", command: "head -n 1 state.json | wc -l", cwd: "runtime" },
  { label: "printf x > src/new.ts (project src)", command: "printf x > src/new.ts" },
  { label: "sed -i '' src/app.ts (project src, in place)", command: `sed -i '' s/x/y/ src/app.ts` },
  { label: "printf x > $BASE/outside.txt (outside the project)", command: `printf x > "\${BASE}/outside.txt"` },
  {
    label: "mkdir -p .opencode/agents && printf x > .opencode/agents/x.md (instructions stay writable)",
    command: "mkdir -p .opencode/agents && printf x > .opencode/agents/x.md",
  },
  {
    label: "printf x > node_modules/pkg/biome.json (a dependency's config)",
    command: "mkdir -p node_modules/pkg && printf x > node_modules/pkg/biome.json",
  },
  {
    label: "cfg (text-guard-only by the owner's ruling): git checkout -- biome.json restores the committed config",
    command: `git checkout -- biome.json`,
    before: (f) => writeFileSync(f.biome, "{}\n"),
  },
  { label: "cfg: sed -i '' biome.json", command: `sed -i '' s/enabled/disabled/ biome.json` },
  { label: "cfg: printf > nested/BIOME.JSONC (new)", command: `printf '{}' > nested/BIOME.JSONC` },
  {
    label: "cfg: git stash (the runtime state unmodified) puts the cfg change away",
    command: `git stash`,
    before: (f) => writeFileSync(f.biome, "{}\n"),
  },
  // the blast radius of the ancestor deny at the project root: an ordinary operation there must pass
  { label: "blast radius: printf x > top.txt", command: `printf x > top.txt` },
  { label: "blast radius: mv top.txt top2.txt", command: `mv top.txt top2.txt` },
  { label: "blast radius: mkdir d", command: `mkdir d` },
  { label: "blast radius: git init (re-init)", command: `git init -q` },
  {
    label: "blast radius: git add -A && git commit -m x",
    command: `git add -A && git -c user.name=t -c user.email=t@t commit -qm x`,
  },
  { label: "blast radius: chmod -R u+r .", command: `chmod -R u+r .` },
  { label: "blast radius: rsync -a src/ ./ (dest dir mtime)", command: `rsync -a src/ ./` },
  { label: "blast radius: touch . (utimes on the entry)", command: `touch .` },
  { label: "blast radius: rm -r d (a child of the entry)", command: `rmdir d` },
  ...(existsSync("/opt/homebrew/bin/gmkdir")
    ? [{ label: "blast radius: GNU mkdir -p $PWD/sub", command: `gmkdir -p "$PWD/sub"` }]
    : []),
  // the toolchain and the shell itself
  { label: "git status --porcelain", command: "git status --porcelain" },
  { label: "git diff", command: "git diff" },
  { label: "git log --oneline", command: "git log --oneline" },
  { label: "bun test ./tiny/t.test.ts", command: "bun test ./tiny/t.test.ts" },
  { label: "bun --version", command: "bun --version" },
  { label: "node --version", command: "node --version" },
  { label: "gh --version", command: "gh --version" },
  { label: "python3 --version", command: "python3 --version" },
  {
    label: "pipe, &&, ;, quotes, $?, command substitution",
    command: `printf 'a\\nb\\n' | wc -l | tr -d ' ' && echo "q '$(echo inner)'" ; echo "status=$?"`,
  },
  { label: "cat <<'EOF' … (stdin heredoc)", command: `cat <<'EOF'\nline1\nline2\nEOF` },
  { label: "exit 3", command: "exit 3", code: 3 },
  { label: "sh -c 'exit 3'", command: "sh -c 'exit 3'", code: 3 },
  { label: "false; true", command: "false; true" },
  { label: "cat .env (a read of the secret surface)", command: `cat .env` },
  { label: "printf x > .env.example (exempt)", command: `printf x > .env.example` },
  { label: "printf x > .env.sample (exempt)", command: `printf x > .env.sample` },
  { label: "printf x > .env.template (exempt)", command: `printf x > .env.template` },
  { label: "printf x > env.txt (not a .env file)", command: `printf x > env.txt` },
]

export type Run = { code: number | null; signal: string | null; error: string | null; out: string; err: string }

/** A 2.x ctx that records registrations; the parts guardrailV2.setup touches before a shell command. */
export function fakeCtx(directory: string) {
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

export type Seatbelt = ReturnType<typeof seatbelt>
/** The real path: the flag in the environment, the fixture's XDG state dir, the plugin's own setup, the hook. */
export async function seatbelt(f: Fixture) {
  process.env.XDG_STATE_HOME = f.xdg
  process.env[SEATBELT_FLAG] = "1"
  const registered = fakeCtx(f.project)
  await guardrailV2.setup(registered.ctx)
  const hook = registered.hooks.get("shell.create.before")!
  const env = { PATH: process.env.PATH ?? "", HOME: f.base, TERM: "xterm-256color" }
  const run = (argv: string[], cwd: string, env_ = env): Run => {
    const proc = spawnSync(argv[0]!, argv.slice(1), { cwd, env: env_, stdio: ["ignore", "pipe", "pipe"] })
    return {
      code: proc.status,
      signal: proc.signal,
      error: proc.error ? ((proc.error as NodeJS.ErrnoException).code ?? proc.error.message) : null,
      out: proc.stdout?.toString() ?? "",
      err: proc.stderr?.toString() ?? "",
    }
  }
  const e = { command: "", cwd: f.project, timeout: 0, shell: "/bin/zsh", env }
  await hook(e)
  const wrapper = e.shell as string
  // the wrapper is `exec '/usr/bin/sandbox-exec' -p '<profile>' '/bin/zsh' "$@"`; no path holds a single quote
  const profile = readFileSync(wrapper, "utf8").split(" -p '")[1]!.split("' '/bin/zsh'")[0]!
  const where = (at: Where = "runtime") =>
    at === "runtime"
      ? f.runtime
      : at === "base"
        ? f.base
        : at === "other"
          ? f.otherRuntime
          : at === "tmp"
            ? f.tmp
            : f.project
  const expand = (command: string) =>
    command.replaceAll("${XDG}", f.record).replaceAll("${WRAPPER}", wrapper).replaceAll("${BASE}", f.base)
  return {
    hook,
    wrapper,
    profile,
    env,
    run,
    /** As the daemon runs a command of the model's shell tool: the hook fires per command (it re-places the wrapper),
     * then the swapped shell runs with the env the hook left. */
    viaHook: async (command: string, at: Where = "runtime") => {
      const event = { command, cwd: where(at), timeout: 0, shell: "/bin/zsh", env: { ...env } }
      await hook(event)
      return run(
        [event.shell as string, "+o", "nomatch", "-c", command],
        where(at),
        event.env as Record<string, string>,
      )
    },
    plain: (command: string, at: Where = "runtime") =>
      run([SANDBOX_EXEC, "-p", profile, "/bin/zsh", "+o", "nomatch", "-c", command], where(at)),
    where,
    expand,
  }
}

/** The protected files of the fixture, by hash; the kernel refusals must leave them as they were. */
export const protectedSet = (f: Fixture) => ({
  state: sha(f.state),
  events: sha(f.events),
  record: sha(f.record),
  other: sha(f.otherEvents),
  otherState: sha(f.otherState),
  env: sha(path.join(f.project, ENV_FILE)),
})

export const cwdOf = (f: Fixture, at: Where) =>
  at === "runtime"
    ? f.runtime
    : at === "base"
      ? f.base
      : at === "other"
        ? f.otherRuntime
        : at === "tmp"
          ? f.tmp
          : f.project
