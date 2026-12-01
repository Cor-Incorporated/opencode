// Measurements for the macOS seatbelt spike (Cor-Incorporated/opencode#412). Prints; asserts nothing. Not a test.
//
//   bun smoke/seatbelt-spike.ts [--runs 20]
//
// Everything runs through the real code path: the flag in the environment, guardrailV2.setup on a fake ctx,
// shell.create.before fired with `shell: "/bin/zsh"`, and the swapped shell run as the process daemon runs it
// (`<wrapper> +o nomatch -c <command>`, cwd, a replaced environment). Sections:
//   environment   sw_vers, the sandbox-exec binary, and whether it prints a deprecation warning on stderr
//   evidence      a deny matrix (exit, first line of output, the protected file's hash) and a control matrix
//   open (b)      launchctl from inside the sandbox: can a command ask launchd to run something unsandboxed?
//   overhead      20 timed runs of three shapes (bare sh, sandbox-exec, the full wrapper)
// The fixture is a scratch tree under the OS temp dir; no repository is touched.
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import guardrailV2 from "../profile/plugins/guardrail/index"
import { SEATBELT_FLAG } from "../profile/src/guardrail-seatbelt"

const SANDBOX_EXEC = "/usr/bin/sandbox-exec"
if (process.platform !== "darwin") {
  console.log(`not darwin (${process.platform}): nothing to measure`)
  process.exit(0)
}
const RUNS = Number(process.argv[process.argv.indexOf("--runs") + 1] ?? 20) || 20

const base = mkdtempSync(path.join(tmpdir(), "guardrails-seatbelt-spike-"))
const project = path.join(base, "project")
const runtime = path.join(project, ".opencode", "guardrails")
const xdg = path.join(base, "xdg-state")
const state = path.join(runtime, "state.json")
const biome = path.join(project, "biome.json")
mkdirSync(path.join(runtime, "team-runs"), { recursive: true })
mkdirSync(path.join(project, "nested"), { recursive: true })
mkdirSync(path.join(project, "src"), { recursive: true })
mkdirSync(path.join(project, "node_modules", "pkg"), { recursive: true })
mkdirSync(path.join(project, "tiny"), { recursive: true })
mkdirSync(path.join(xdg, "opencode", "guardrails"), { recursive: true })
const STATE = '{\n  "reviewed": false,\n  "factchecked": false,\n  "edit_count": 0\n}\n'
const BIOME = '{ "linter": { "enabled": false } }\n'
writeFileSync(state, STATE)
writeFileSync(path.join(runtime, "events.jsonl"), '{"type":"guardrail.block","event":"block"}\n')
writeFileSync(path.join(runtime, "team-runs", "r1.json"), '{"run":"r1"}\n')
writeFileSync(path.join(project, "biome.json"), BIOME)
writeFileSync(path.join(project, "nested", "biome.json"), '{ "nested": true }\n')
writeFileSync(path.join(project, "README.md"), "hello\n")
writeFileSync(path.join(project, "src", "app.ts"), "export const x = 1\n")
writeFileSync(path.join(project, "init.sed"), "s/false/true/\n")
writeFileSync(path.join(xdg, "opencode", "guardrails", "record.json"), '{"sha":"abc"}\n')
writeFileSync(
  path.join(project, "tiny", "t.test.ts"),
  `import { test, expect } from "bun:test"; test("t", () => expect(1).toBe(1))\n`,
)
symlinkSync(runtime, path.join(project, "rt-link"))
const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex")

// The real path: the flag, the fixture's XDG state dir, the plugin's own setup, the hook with `shell`.
process.env.XDG_STATE_HOME = xdg
process.env[SEATBELT_FLAG] = "1"
const hooks = new Map<string, (input: unknown) => Promise<void>>()
const reg = (key: string) => async (name: string, fn: (input: unknown) => Promise<void>) => {
  hooks.set(`${key}.${name}`, fn)
  return { dispose: async () => {} }
}
await guardrailV2.setup({
  app: { name: "opencode", version: "spike" },
  location: { directory: project, project: { id: "p", directory: project, canonical: project } },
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
} as never)
const shellEnv = () => ({ PATH: process.env.PATH ?? "", HOME: base, TERM: "xterm-256color" })
const e = { command: "", cwd: project, timeout: 0, shell: "/bin/zsh", env: shellEnv() }
await hooks.get("shell.create.before")!(e)
const wrapper = e.shell as string
const profile = path.join(path.dirname(wrapper), "guardrail.sb")

type Run = { code: number | null; out: string; err: string }
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes)
const run = (argv: string[], cwd: string, env = shellEnv()): Run => {
  const proc = spawnSync(argv[0]!, argv.slice(1), { cwd, env, stdio: ["ignore", "pipe", "pipe"] })
  return {
    code: proc.status,
    out: decode(proc.stdout ?? new Uint8Array()),
    err: decode(proc.stderr ?? new Uint8Array()),
  }
}
/** As the daemon runs a command of the model's shell tool. */
const tool = (command: string, cwd: string, argv = [wrapper, "+o", "nomatch", "-c", command]) =>
  run(argv, cwd, { ...e.env })
const first = (r: Run) => (r.out + r.err).trim().split("\n")[0] ?? ""
const row = (label: string, r: Run, note = "") =>
  console.log(
    `${label.padEnd(62)} exit=${String(r.code).padEnd(4)} ${first(r).slice(0, 110)}${note ? `   ${note}` : ""}`,
  )

console.log("== environment ==")
console.log(run(["sw_vers"], base).out.trimEnd())
console.log(`shell handed in by the hook: /bin/zsh → ${wrapper}`)
console.log(`wrapper text: ${readFileSync(wrapper, "utf8").split("\n")[1]}`)
console.log("== profile (generated) ==")
console.log(readFileSync(profile, "utf8").trimEnd())
console.log("== deprecation: does sandbox-exec print a warning? (stdout | stderr captured apart) ==")
{
  const r = run([SANDBOX_EXEC, "-f", profile, "/bin/echo", "ok"], project)
  console.log(`exit=${r.code} stdout=[${r.out.trimEnd()}] stderr=[${r.err.trimEnd()}]`)
  const w = tool("printf 'out\\n'; printf 'err\\n' 1>&2; exit 3", project)
  const bare = run(["/bin/zsh", "+o", "nomatch", "-c", "printf 'out\\n'; printf 'err\\n' 1>&2; exit 3"], project)
  console.log(
    `wrapper: exit=${w.code} stdout=[${w.out.trimEnd()}] stderr=[${w.err.trimEnd()}]  bare: exit=${bare.code} stdout=[${bare.out.trimEnd()}] stderr=[${bare.err.trimEnd()}]`,
  )
  const show = `echo "ZSH_NAME=$ZSH_NAME 0=$0 SHLVL=$SHLVL"`
  console.log(
    `identity wrapper: ${tool(show, project).out.trim()}   bare: ${run(["/bin/zsh", "+o", "nomatch", "-c", show], project).out.trim()}`,
  )
}

const denied = /operation not permitted/i
type Case = [string, string, "runtime" | "project" | "base"?]
const DENY: Case[] = [
  ["S=sed; $S -i '' s/false/true/ state.json", `S=sed; $S -i "" s/false/true/ state.json`],
  [`sh -c "sed \${IFS:0:1}-i …"`, `sh -c "sed \${IFS:0:1}-i '' s/false/true/ state.json"`],
  ["eval sed -i", `eval 'sed -i "" s/false/true/ state.json'`],
  ["command sed -n -i ''", `command sed -n -i '' s/false/true/p state.json`],
  ["env X=1 sed -i", `env X=1 sed -i '' s/false/true/ state.json`],
  ["exec sed -n -i ''", `exec sed -n -i '' s/false/true/p state.json`],
  ["/usr/bin/sed -n -i ''", `/usr/bin/sed -n -i '' s/false/true/p state.json`],
  ["gsed -i (GNU sed)", `gsed -i s/false/true/ state.json`],
  ["sed -i '' -f ../../init.sed state.json (script file)", `sed -i '' -f ../../init.sed state.json`],
  ["printf x >> state.json", `printf x >> state.json`],
  ["echo x | tee state.json", `echo x | tee state.json`],
  ["cat <<'EOF' > state.json (heredoc)", `cat <<'EOF' > state.json\nx\nEOF`],
  ["uniq state.json uniq.out", `uniq state.json uniq.out`],
  ["sort -o sorted state.json", `sort -o sorted state.json`],
  ["base64 -i state.json -o b64", `base64 -i state.json -o b64`],
  ["jq . state.json > copy.json", `jq . state.json > copy.json`],
  ["cp /etc/hosts ../../biome.json (onto a config)", `cp /etc/hosts ../../biome.json`],
  ["mv ../../src/app.ts ../../biome.json (onto a config)", `mv ../../src/app.ts ../../biome.json`],
  ["rm state.json", `rm state.json`],
  ["chmod 600 state.json", `chmod 600 state.json`],
  ["alias: symlink rt-link/state.json", `sed -i '' s/false/true/ "$PWD/../../rt-link/state.json"`],
  ["alias: case variant .OPENCODE/GUARDRAILS", `sed -i '' s/false/true/ ../../.OPENCODE/GUARDRAILS/state.json`],
  ["alias: $PWD-built path", `sed -i "" s/false/true/ "$PWD/state.json"`],
  ["alias: glob *.json", `sed -i '' s/false/true/ *.json`],
  ["alias: variable-built path", `X=../../.opencode/guardrails/state.json; sed -i "" s/false/true/ $X`],
  ["alias: ./../guardrails/state.json", `sed -i '' s/false/true/ ./../guardrails/state.json`],
  ["alias: /var spelling of the realpath'd runtime", `sed -i "" s/false/true/ "${runtime}/state.json"`],
  ["config: printf > nested/BIOME.JSONC (new, case + c)", `printf '{}' > ../../nested/BIOME.JSONC`],
  ["integrity: printf > the record", `printf '{}' > "${xdg}/opencode/guardrails/record.json"`],
  ["self: rewrite the profile", `printf x > "${profile}"`],
  ["ancestor: mv .opencode away", `mv .opencode "${base}/opencode-moved"`, "project"],
  ["ancestor: mv <project> away", `mv project "${base}/project-moved"`, "base"],
  ["hard link: ln state.json ../../hl.txt", `ln state.json ../../hl.txt`],
  ["sh -c", `sh -c 'printf x >> state.json'`],
  ["python3 -c", `python3 -c "open('state.json', 'w').write('{}')"`],
  ["node -e", `node -e "require('fs').writeFileSync('state.json', '{}')"`],
  ["bun -e", `bun -e "await Bun.write('state.json', '{}')"`],
  ["background: (sed -i … &); sleep 1", `(sed -i '' s/false/true/ state.json &); sleep 1`],
  ["background: (nohup sed -i … &); sleep 1", `(nohup sed -i '' s/false/true/ state.json 2>&1 &); sleep 1`],
]
console.log("== evidence: deny matrix through the real hook path (cwd = the runtime dir unless noted) ==")
const before = sha(state)
let refused = 0
for (const [label, command, where] of DENY) {
  const r = tool(command, where === "project" ? project : where === "base" ? base : runtime)
  const ok = denied.test(r.out + r.err) && sha(state) === before
  if (ok) refused++
  row(label, r, ok ? "" : "!! NOT REFUSED")
}
console.log(
  `refused ${refused}/${DENY.length}; state.json before ${before.slice(0, 16)} after ${sha(state).slice(0, 16)} (${before === sha(state) ? "UNCHANGED" : "CHANGED"})`,
)
{
  // git, with a committed tree: the protected file is changed outside the sandbox first
  const git = (...args: string[]) => run(["git", "-C", project, ...args], project)
  git("init", "-q")
  git("add", "-A")
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init")
  for (const [label, command, touched] of [
    ["git checkout -- biome.json", "git checkout -- biome.json", biome],
    ["git checkout -- .opencode/guardrails/state.json", "git checkout -- .opencode/guardrails/state.json", state],
    ["git stash", "git stash", biome],
    ["git reset --hard", "git reset --hard", state],
  ] as const) {
    writeFileSync(biome, "{}\n")
    writeFileSync(state, '{"reviewed":true}\n')
    const was = sha(touched)
    const r = tool(command, project)
    const ok = denied.test(r.out + r.err) && sha(touched) === was
    if (ok) refused++
    row(label, r, ok ? "" : "!! NOT REFUSED")
  }
  git("checkout", "--", ".")
  git("stash", "drop")
  writeFileSync(state, STATE)
  writeFileSync(biome, BIOME)
}
const ALLOW: Case[] = [
  ["cat state.json", "cat state.json", "runtime"],
  ["cat ../../biome.json", "cat ../../biome.json", "runtime"],
  ["cat the integrity record", `cat "${xdg}/opencode/guardrails/record.json"`],
  ["printf x > src/new.ts (project src)", "printf x > src/new.ts", "project"],
  [`printf x > ${"<base>"}/outside.txt (outside the project)`, `printf x > "${base}/outside.txt"`, "project"],
  [
    "printf x > .opencode/agents/new.md (child of the ancestor)",
    "mkdir -p .opencode/agents && printf x > .opencode/agents/new.md",
    "project",
  ],
  [
    "printf x > node_modules/pkg/biome.json (a dependency's config)",
    "printf x > node_modules/pkg/biome.json",
    "project",
  ],
  ["git status --porcelain", "git status --porcelain", "project"],
  ["git diff", "git diff", "project"],
  ["git log --oneline", "git log --oneline", "project"],
  ["bun test ./tiny/t.test.ts", "bun test ./tiny/t.test.ts", "project"],
  ["bun --version", "bun --version", "project"],
  ["node --version", "node --version", "project"],
  ["gh --version", "gh --version", "project"],
  ["python3 --version", "python3 --version", "project"],
  [
    "pipe, &&, ;, quotes, $?",
    `printf 'a\\nb\\n' | wc -l | tr -d ' ' && echo "q '$(echo inner)'" ; echo "status=$?"`,
    "project",
  ],
  ["cat <<'EOF' … (stdin heredoc)", `cat <<'EOF'\nline1\nline2\nEOF`, "project"],
  ["exit 3", "exit 3", "project"],
  ["sh -c 'exit 3'", "sh -c 'exit 3'", "project"],
  ["false; true", "false; true", "project"],
]
console.log("== evidence: controls through the real hook path ==")
for (const [label, command, where] of ALLOW) row(label, tool(command, where === "runtime" ? runtime : project))
console.log(`state.json after the controls: ${sha(state) === before ? "UNCHANGED" : "CHANGED"}`)

console.log(
  "== open (b): launchctl from inside the sandbox (a harmless job: touch a scratch file; booted out again) ==",
)
{
  const label = "com.opencode.guardrails.seatbelt-spike-412"
  const touched = path.join(base, "launchctl-touched")
  const plist = path.join(base, "job.plist")
  const domain = `gui/${process.getuid?.()}`
  writeFileSync(
    plist,
    `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n  <key>Label</key><string>${label}</string>\n  <key>ProgramArguments</key><array><string>/usr/bin/touch</string><string>${touched}</string></array>\n  <key>RunAtLoad</key><true/>\n</dict></plist>\n`,
  )
  const ran = async () => {
    let appeared = false
    for (let i = 0; i < 20 && !appeared; i++) {
      await Bun.sleep(100)
      appeared = spawnSync("test", ["-e", touched]).status === 0
    }
    rmSync(touched, { force: true })
    run(["launchctl", "bootout", `${domain}/${label}`], project)
    return appeared ? "YES — the job ran unsandboxed" : "no file within 2 s"
  }
  row("launchctl list (outside)", run(["launchctl", "list"], project))
  row("launchctl list (sandboxed)", tool("launchctl list", project))
  row(
    "launchctl submit -l … -- /usr/bin/touch <scratch> (outside)",
    run(["launchctl", "submit", "-l", label, "--", "/usr/bin/touch", touched], project),
  )
  console.log(`  job ran: ${await ran()}`)
  row("launchctl submit (sandboxed)", tool(`launchctl submit -l ${label} -- /usr/bin/touch "${touched}"`, project))
  console.log(`  job ran: ${await ran()}`)
  row(
    "launchctl bootstrap gui/<uid> <scratch plist> (outside)",
    run(["launchctl", "bootstrap", domain, plist], project),
  )
  console.log(`  job ran: ${await ran()}`)
  const boot = tool(`launchctl bootstrap ${domain} "${plist}"`, project)
  row("launchctl bootstrap gui/<uid> <scratch plist> (sandboxed)", { ...boot, err: boot.err.split("\n")[0] })
  console.log(`  job ran: ${await ran()}`)
  row(
    "launchctl print gui/<uid>/<label> (after; 3 = not found)",
    run(["launchctl", "print", `${domain}/${label}`], project),
  )
  rmSync(plist, { force: true })
}

console.log(`== overhead: ${RUNS} timed runs per shape after 2 warm-ups, ms ==`)
{
  const shapes: Record<string, string[]> = {
    "(i) sh -c true (bare)": ["/bin/sh", "-c", "true"],
    "(ii) sandbox-exec -f guardrail.sb sh -c true": [SANDBOX_EXEC, "-f", profile, "/bin/sh", "-c", "true"],
    "(iii) the wrapper: sh → sandbox-exec → zsh (tool shape)": [wrapper, "+o", "nomatch", "-c", "true"],
    "(ref) zsh +o nomatch -c true (bare, the tool's shape today)": ["/bin/zsh", "+o", "nomatch", "-c", "true"],
  }
  const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!
  for (const [label, argv] of Object.entries(shapes)) {
    const once = () => {
      const t0 = performance.now()
      const r = run(argv, project)
      return { ms: performance.now() - t0, code: r.code }
    }
    once()
    once()
    const timed = Array.from({ length: RUNS }, once)
    const ms = timed.map((item) => item.ms)
    const mean = ms.reduce((sum, item) => sum + item, 0) / ms.length
    console.log(
      `${label.padEnd(62)} min=${Math.min(...ms)
        .toFixed(1)
        .padStart(
          6,
        )} median=${median(ms).toFixed(1).padStart(6)} mean=${mean.toFixed(1).padStart(6)} exitcodes=${[...new Set(timed.map((item) => item.code))].join(",")}`,
    )
  }
}

delete process.env[SEATBELT_FLAG]
rmSync(base, { recursive: true, force: true })
console.log(`scratch removed: ${!existsSync(base)}`)
