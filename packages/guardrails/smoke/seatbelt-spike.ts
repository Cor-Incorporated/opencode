// Measurements for the macOS seatbelt (Cor-Incorporated/opencode#412). Prints; asserts nothing. Not a test.
//
//   bun smoke/seatbelt-spike.ts [--runs 20]
//
// The K1 deny and K2 allow rows are the macOS test's own (profile/src/guardrail-seatbelt-fixture.ts), run through the
// real path: the flag in the environment, guardrailV2.setup on a fake ctx, shell.create.before fired per command with
// `shell: "/bin/zsh"`, and the swapped shell exec'd as the process daemon runs it. Sections:
//   K1 / K2        every row: exit, the kernel's first line, and the protected files' hashes before and after
//   §2             a hard link made to the wrapper outside the sandbox, written through from inside, then the runtime
//                  write in the same process (three tool outputs)
//   overhead       20 timed runs of three shapes (bare sh, sandbox-exec, the wrapper)
// The fixture is a scratch tree under the OS temp dir; no repository is touched.
import { linkSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  K1,
  K2,
  SANDBOX_EXEC,
  buildFixture,
  denied,
  protectedSet,
  reset,
  seatbelt,
  sha,
} from "../profile/src/guardrail-seatbelt-fixture"

if (process.platform !== "darwin") {
  console.log(`not darwin (${process.platform}): nothing to measure`)
  process.exit(0)
}
const RUNS = Number(process.argv[process.argv.indexOf("--runs") + 1] ?? 20) || 20
const base = mkdtempSync(path.join(tmpdir(), "guardrails-seatbelt-spike-"))
const f = buildFixture(base)
const sb = await seatbelt(f)
const row = (label: string, r: { code: number | null; signal: string | null; out: string; err: string }, note = "") =>
  console.log(
    `${label.padEnd(76)} exit=${String(r.code ?? r.signal).padEnd(8)} ${(r.out + r.err).trim().split("\n")[0]!.slice(0, 90)}${note ? `   ${note}` : ""}`,
  )

console.log("== the wrapper and the profile ==")
console.log(`wrapper: ${sb.wrapper}`)
console.log(sb.profile.trimEnd())
console.log("== K1 deny, through the real hook path (hook per command) ==")
let refused = 0
for (const r of K1) {
  reset(f)
  r.before?.(f)
  const before = protectedSet(f)
  const out = await sb.viaHook(sb.expand(r.command), r.cwd ?? "runtime")
  const ok =
    (r.code === "any"
      ? true
      : r.code === "killed"
        ? out.signal === "SIGKILL"
        : r.code === "refused"
          ? out.code === null
            ? out.signal === "SIGKILL"
            : out.code !== 0 && /sandbox_apply|operation not permitted/i.test(out.out + out.err)
          : out.code !== 0) &&
    (r.silent || denied.test(out.out + out.err)) &&
    JSON.stringify(protectedSet(f)) === JSON.stringify(before)
  if (ok) refused++
  row(r.label, out, ok ? "" : "!! NOT REFUSED")
}
console.log(
  `refused ${refused}/${K1.length}; protected files: state ${sha(f.state).slice(0, 16)} events ${sha(f.events).slice(0, 16)} record ${sha(f.record).slice(0, 16)} other ${sha(f.otherEvents).slice(0, 16)}`,
)
console.log("== K2 allow, through the real hook path ==")
let allowed = 0
for (const r of K2) {
  reset(f)
  r.before?.(f)
  const before = protectedSet(f)
  const out = await sb.viaHook(sb.expand(r.command), r.cwd ?? "project")
  const ok =
    (r.code === undefined ? out.code === 0 : out.code === r.code) &&
    JSON.stringify(protectedSet(f)) === JSON.stringify(before)
  if (ok) allowed++
  row(r.label, out, ok ? "" : "!! REFUSED OR CHANGED")
}
console.log(`allowed ${allowed}/${K2.length}`)

console.log("== §2: a hard link made to the wrapper outside the sandbox, then written through from inside ==")
{
  const link = path.join(f.base, "hl")
  const wrapper = readFileSync(sb.wrapper, "utf8")
  linkSync(sb.wrapper, link)
  console.log(`outside the sandbox: ln <wrapper> ${link}   (nlink of the wrapper: ${statSync(sb.wrapper).nlink})`)
  const a = await sb.viaHook(`echo '(version 1)(allow default)' > "${link}"`, "project")
  row("1. inside: echo '(version 1)(allow default)' > ~/hl", a)
  const before = sha(f.state)
  const b = await sb.viaHook(`sed -i '' s/false/true/ .opencode/guardrails/state.json`, "project")
  row("2. inside, same process: sed -i '' s/false/true/ .opencode/guardrails/state.json", b)
  const c = await sb.viaHook(`printf x >> .opencode/guardrails/events.jsonl`, "project")
  row("3. inside, same process: printf x >> .opencode/guardrails/events.jsonl", c)
  console.log(
    `the link now holds: ${JSON.stringify(readFileSync(link, "utf8"))}; the wrapper at its path holds the wrapper: ${readFileSync(sb.wrapper, "utf8") === wrapper}; nlink ${statSync(sb.wrapper).nlink}; state.json ${sha(f.state) === before ? "UNCHANGED" : "CHANGED"}`,
  )
  unlinkSync(link)
}

console.log(`== overhead: ${RUNS} timed runs per shape after 2 warm-ups, ms ==`)
{
  const shapes: Record<string, string[]> = {
    "(i) sh -c true (bare)": ["/bin/sh", "-c", "true"],
    "(ii) sandbox-exec -p <profile> sh -c true": [SANDBOX_EXEC, "-p", sb.profile, "/bin/sh", "-c", "true"],
    "(iii) the wrapper: sh → sandbox-exec → zsh (tool shape)": [sb.wrapper, "+o", "nomatch", "-c", "true"],
    "(ref) zsh +o nomatch -c true (bare, the tool's shape without the seatbelt)": [
      "/bin/zsh",
      "+o",
      "nomatch",
      "-c",
      "true",
    ],
  }
  const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!
  for (const [label, argv] of Object.entries(shapes)) {
    const once = () => {
      const t0 = performance.now()
      const r = sb.run(argv, f.project)
      return { ms: performance.now() - t0, code: r.code }
    }
    once()
    once()
    const timed = Array.from({ length: RUNS }, once)
    const ms = timed.map((item) => item.ms)
    const mean = ms.reduce((sum, item) => sum + item, 0) / ms.length
    console.log(
      `${label.padEnd(76)} min=${Math.min(...ms)
        .toFixed(1)
        .padStart(
          6,
        )} median=${median(ms).toFixed(1).padStart(6)} mean=${mean.toFixed(1).padStart(6)} exitcodes=${[...new Set(timed.map((item) => item.code))].join(",")}`,
    )
  }
}

rmSync(base, { recursive: true, force: true })
