import { describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const root = path.resolve(import.meta.dir, "../../../..")
const directory = path.join(root, ".github/workflows")
const upstream = "anomalyco/opencode"
const fork = "Cor-Incorporated/opencode"

type Job = {
  "runs-on"?: string
  if?: string
  strategy?: {
    matrix?: Record<string, unknown>
  }
  steps?: {
    name?: string
    id?: string
    if?: string
    run?: string
    uses?: string
    with?: Record<string, string | number>
    env?: Record<string, string>
    "timeout-minutes"?: number | string
    "continue-on-error"?: boolean | string
    shell?: string
  }[]
  defaults?: { run?: { shell?: string } }
}

type Workflow = { on?: unknown; jobs: Record<string, Job> }

function workflow(...names: string[]) {
  const name = names.find((name) => existsSync(path.join(directory, name)))
  if (!name) throw new Error(`Missing workflow: ${names.join(" / ")}`)
  return Bun.YAML.parse(readFileSync(path.join(directory, name), "utf8")) as Workflow
}

// These workflow expressions use the shared JavaScript/GitHub subset: property access, strings, ==, && and ||.
// Evaluate the actual YAML expressions, not a second runner-selection implementation.
function evaluate(
  value: unknown,
  repository: string,
  name = "linux",
  event = "push",
  base = "",
  inputs: Record<string, boolean> = { quarantine: false, release_gate: false },
  matrix: Record<string, unknown> = {},
): unknown {
  if (value === undefined) return true
  if (typeof value === "number") return value
  if (typeof value !== "string") return value
  if (!value.includes("${{") && !value.includes("github.")) return value
  const expression = value.replace(/^\$\{\{\s*|\s*\}\}$/g, "")
  const runner = { os: name === "windows" ? "Windows" : name === "macos" ? "macOS" : "Linux" }
  return new Function(
    "github",
    "matrix",
    "steps",
    "inputs",
    "fromJSON",
    "cancelled",
    "runner",
    `return (${expression})`,
  )(
    {
      repository,
      event_name: event,
      ref: "refs/heads/dev",
      event: { pull_request: { draft: false } },
    },
    { settings: { name, host: `blacksmith-4vcpu-${name === "windows" ? "windows-2025" : "ubuntu-2404"}` }, ...matrix },
    { lint_base: { outputs: { base } } },
    inputs,
    JSON.parse,
    () => false,
    runner,
  )
}

// A push reaches this repository on dev. Tag-only pushes and other branches do not run the fork's checks.
function triggers(config: Workflow, event: "pull_request" | "push") {
  const on = config.on
  if (typeof on === "string") return on === event
  if (Array.isArray(on)) return on.includes(event)
  if (!on || typeof on !== "object") return false
  const value = (on as Record<string, unknown>)[event]
  if (!(event in (on as Record<string, unknown>))) return false
  if (event === "pull_request") return true
  if (value === null || value === undefined) return true
  if (typeof value !== "object" || Array.isArray(value)) return true
  const push = value as Record<string, unknown>
  if (push.branches !== undefined) return Array.isArray(push.branches) && push.branches.includes("dev")
  return push.tags === undefined
}

// Expand the matrix the way GitHub does for these workflows: every axis value, plus explicit include rows.
function matrixRows(matrix: unknown, repository: string, event: string): Record<string, unknown>[] {
  if (!matrix || typeof matrix !== "object" || Array.isArray(matrix)) return [{}]
  const entries = Object.entries(matrix as Record<string, unknown>).filter(
    ([key]) => key !== "include" && key !== "exclude",
  )
  const rows = entries.reduce<Record<string, unknown>[]>(
    (rows, [key, value]) =>
      rows.flatMap((row) =>
        (Array.isArray(value) ? value : [value]).map((item) => ({
          ...row,
          [key]: typeof item === "string" ? evaluate(item, repository, "linux", event) : item,
        })),
      ),
    [{}],
  )
  const include = (matrix as Record<string, unknown>).include
  if (Array.isArray(include)) {
    for (const entry of include) {
      if (!entry || typeof entry !== "object") continue
      rows.push(
        Object.fromEntries(
          Object.entries(entry).map(([key, value]) => [
            key,
            typeof value === "string" ? evaluate(value, repository, "linux", event) : value,
          ]),
        ),
      )
    }
  }
  return rows
}

// A switch for the fork's Windows rows only: `on` there, `off` for the fork's Linux and every upstream row, on pushes
// and pull requests alike. Returns the rows that disagree, each with both values.
function forkWindowsOnly(value: unknown, on: unknown = true, off: unknown = false) {
  const rows = [fork, upstream].flatMap((repository) =>
    ["windows", "linux"].flatMap((os) => ["push", "pull_request"].map((event) => ({ repository, os, event }))),
  )
  return rows
    .map((row) => ({
      ...row,
      expected: row.repository === fork && row.os === "windows" ? on : off,
      actual: evaluate(value, row.repository, row.os, row.event),
    }))
    .filter(({ expected, actual }) => actual !== expected)
    .map(
      ({ repository, os, event, expected, actual }) =>
        `${repository} / ${os} / ${event}: expected ${expected}, got ${actual}`,
    )
}

function runsInFork(job: Job, event: string, matrix: Record<string, unknown>) {
  try {
    return evaluate(job.if, fork, "linux", event, "", undefined, matrix) !== false
  } catch {
    // An expression the evaluator does not model (for example needs.*) cannot prove the job is skipped.
    return true
  }
}

describe("fork CI runner eligibility", () => {
  for (const names of [
    ["check.yml"],
    ["check-test.yml", "test.yml"],
    ["check-nix.yml", "nix-eval.yml"],
    ["check-cli-rs.yml"],
    ["storybook.yml"],
  ]) {
    if (names[0] === "storybook.yml" && !existsSync(path.join(directory, names[0]))) continue
    for (const [id, job] of Object.entries(workflow(...names).jobs)) {
      test(`${names[0]} / ${id} keeps upstream runners and uses standard fork runners`, () => {
        for (const name of ["linux", "windows"]) {
          expect(["ubuntu-24.04", "windows-2025"]).toContain(evaluate(job["runs-on"], fork, name))
          expect(String(evaluate(job["runs-on"], upstream, name))).toStartWith("blacksmith-")
        }
      })
    }
  }
  test("clean unit runners install verified ripgrep before exercising the real search tools", () => {
    const steps = workflow("check-test.yml", "test.yml").jobs.unit.steps ?? []
    for (const os of ["Linux", "Windows"]) {
      const install = steps.find((step) => step.name === `Prepare ripgrep (${os})`)
      expect(install?.if).toBe(`runner.os == '${os}'`)
      expect(install?.run).toContain("https://github.com/BurntSushi/ripgrep/releases/download/15.1.0/")
      expect(install?.run).toMatch(/[a-f0-9]{64}/)
    }
    const verify = steps.find((step) => step.name === "Verify search tool prerequisites")
    expect(verify?.run).toContain("script/test.ts test/ripgrep.test.ts test/tool-search.test.ts")
    expect(steps.indexOf(verify!)).toBeLessThan(steps.findIndex((step) => step.name === "Run unit tests"))
  })
  // GitHub's release download answered `618 jwt:expired` and failed five Windows runs on 2026-12-01.
  test("the ripgrep archive is cached under its version, downloads are retried, and the checksum guards every use", () => {
    const steps = workflow("check-test.yml", "test.yml").jobs.unit.steps ?? []
    const cache = steps.find((step) => step.name === "Restore ripgrep archive")
    expect(cache?.uses).toStartWith("actions/cache@")
    expect(String(cache?.with?.["path"])).toBe("${{ runner.temp }}/ripgrep-archive")
    const installs = ["Linux", "Windows"].map((os) => steps.find((step) => step.name === `Prepare ripgrep (${os})`))
    const versions = installs.map((step) => step?.run?.match(/ripgrep\/releases\/download\/([^/]+)\//)?.[1])
    // A version bump must change the cache key too, or every restored archive of the old version is downloaded again.
    expect(versions[1]).toBe(versions[0])
    expect(String(cache?.with?.["key"])).toBe(`ripgrep-${versions[0]}-\${{ runner.os }}`)
    for (const install of installs) {
      expect(steps.indexOf(cache!)).toBeLessThan(steps.indexOf(install!))
      expect(install?.run).toContain("ripgrep-archive")
    }
    // A restored archive that fails the checksum is downloaded again, and nothing is unpacked before the final check.
    // Each check is matched as a whole command line, so commenting one out fails here.
    const linux = (installs[0]?.run ?? "").split("\n")
    expect(linux).toContainEqual(expect.stringMatching(/^checksum=[a-f0-9]{64}$/))
    expect(linux).toContain(
      String.raw`if ! printf '%s  %s\n' "$checksum" "$archive" | sha256sum -c --status - 2>/dev/null; then`,
    )
    const linuxCheck = linux.indexOf(String.raw`printf '%s  %s\n' "$checksum" "$archive" | sha256sum -c -`)
    expect(linuxCheck).toBeGreaterThan(-1)
    expect(linuxCheck).toBeLessThan(linux.findIndex((line) => line.startsWith("tar -xzf")))
    // The downloads are command lines too, each with its retry.
    expect(linux.map((line) => line.trim())).toContainEqual(
      expect.stringMatching(
        /^curl -fsSL --proto '=https' --retry 5 --retry-all-errors --retry-delay 5 https:\/\/\S+ -o "\$archive"$/,
      ),
    )
    expect(installs[1]?.shell).toBe("pwsh")
    const windows = (installs[1]?.run ?? "").split("\n")
    expect(windows.map((line) => line.trim())).toContainEqual(
      expect.stringMatching(/^Invoke-WebRequest 'https:\/\/\S+' -OutFile \$archive$/),
    )
    expect(windows).toContainEqual(expect.stringMatching(/^\$checksum = '[a-f0-9]{64}'$/))
    expect(windows).toContain(
      "$restored = (Test-Path -LiteralPath $archive) -and ((Get-FileHash $archive -Algorithm SHA256).Hash -eq $checksum)",
    )
    expect(windows).toContain("if (-not $restored) {")
    const windowsCheck = windows.indexOf(
      "if ((Get-FileHash $archive -Algorithm SHA256).Hash -ne $checksum) { throw 'ripgrep checksum mismatch' }",
    )
    expect(windowsCheck).toBeGreaterThan(-1)
    expect(windowsCheck).toBeLessThan(windows.findIndex((line) => line.startsWith("Expand-Archive")))
    expect(installs[1]?.run).toMatch(/foreach \(\$attempt in 1\.\.5\)/)
    expect(installs[1]?.run).toMatch(/Invoke-WebRequest \S+ -OutFile \$archive\n\s+break\n/)
    expect(installs[1]?.run).toContain("Start-Sleep -Seconds (5 * $attempt)")
  })
  test("the fork's Windows unit runners start Windows PowerShell three times, to completion, before the suites", () => {
    const steps = workflow("check-test.yml", "test.yml").jobs.unit.steps ?? []
    const warm = steps.find((step) => step.name === "Warm up Windows PowerShell")
    const lines = (warm?.run ?? "").split("\n")
    expect(lines).toContain(
      String.raw`$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'`,
    )
    expect(lines).toContain("foreach ($start in 1..3) {")
    expect(lines.map((line) => line.trim())).toContain(
      "& $powershell -NoLogo -NoProfile -NonInteractive -Command 'Get-Acl -LiteralPath $env:SystemRoot | Out-Null'",
    )
    expect(warm?.shell).toBe("pwsh")
    // A warm-up that fails or hangs never fails the job; the suites still judge PowerShell.
    expect(warm?.["continue-on-error"]).toBe(true)
    expect(warm?.["timeout-minutes"]).toBe(5)
    expect(lines.filter((line) => line.trim()).at(-1)).toBe("exit 0")
    expect(forkWindowsOnly(warm?.if)).toEqual([])
    expect(steps.indexOf(warm!)).toBeLessThan(steps.findIndex((step) => step.name === "Run unit tests"))
  })
  test("guardrails installs the frozen workspace before importing the native normalizer", () => {
    const steps = workflow("guardrails.yml").jobs.test.steps ?? []
    const install = steps.find((step) => step.run === "bun install --frozen-lockfile")
    const run = steps.findIndex((step) => step.run === "bun test profile/src profile/plugins")
    expect(install).toBeDefined()
    expect(steps.indexOf(install!)).toBeLessThan(run)
  })
  test("fork pull requests keep complete history without changing upstream checkout depth", () => {
    const checkout = workflow("check.yml").jobs.check.steps?.find((step) => step.name === "Checkout repository")
    expect(evaluate(checkout?.with?.["fetch-depth"], fork, "linux", "pull_request")).toBe("0")
    expect(String(evaluate(checkout?.with?.["fetch-depth"], fork))).toBe("2")
    expect(String(evaluate(checkout?.with?.["fetch-depth"], upstream, "linux", "pull_request"))).toBe("2")
  })
  test("only fork pull requests resolve and consume the upstream merge base", () => {
    const steps = workflow("check.yml").jobs.check.steps ?? []
    const resolve = steps.find((step) => step.id === "lint_base")
    const lint = steps.find((step) => step.name === "Lint changed files")
    expect(resolve).toBeDefined()
    expect(evaluate(resolve?.if, fork, "linux", "pull_request")).toBe(true)
    expect(evaluate(resolve?.if, upstream, "linux", "pull_request")).toBe(false)
    expect(evaluate(resolve?.if, fork)).toBe(false)
    expect(steps.indexOf(resolve!)).toBeLessThan(steps.indexOf(lint!))
    const sha = "55276f2108c8853f94cf16dc530e7754a6ce8318"
    expect(evaluate(lint?.env?.LINT_BASE, fork, "linux", "pull_request", sha)).toBe(sha)
    expect(evaluate(lint?.env?.LINT_BASE, upstream, "linux", "pull_request", sha)).toBe("HEAD^1")
    expect(evaluate(lint?.env?.LINT_BASE, fork, "linux", "pull_request")).toBe("")
  })
})

describe("fork workflow runners", () => {
  test("no job that runs on a fork pull request or dev push waits for an upstream runner", () => {
    const violations: string[] = []
    const files = readdirSync(directory)
      .filter((file) => file.endsWith(".yml") || file.endsWith(".yaml"))
      .sort()
    for (const file of files) {
      const config = Bun.YAML.parse(readFileSync(path.join(directory, file), "utf8")) as Workflow
      for (const event of ["pull_request", "push"] as const) {
        if (!triggers(config, event)) continue
        for (const [id, job] of Object.entries(config.jobs ?? {})) {
          if (!job || typeof job !== "object" || job["runs-on"] === undefined) continue
          for (const matrix of matrixRows(job.strategy?.matrix, fork, event)) {
            if (!runsInFork(job, event, matrix)) continue
            const runner = evaluate(job["runs-on"], fork, "linux", event, "", undefined, matrix)
            for (const name of Array.isArray(runner) ? runner : [runner]) {
              if (typeof name === "string" && name.startsWith("blacksmith"))
                violations.push(`${file} / ${id} / ${name}`)
            }
          }
        }
      }
    }
    expect([...new Set(violations)].sort()).toEqual([])
  })
})

describe("fork pull request test tier", () => {
  const jobs = workflow("check-test.yml", "test.yml").jobs

  function runs(expression: string | number | undefined, repository: string, event: string) {
    return Boolean(evaluate(expression, repository, "linux", event))
  }

  function buildRows() {
    const settings = jobs.build.strategy?.matrix?.settings
    return Array.isArray(settings) ? (settings as { name: string }[]).map((row) => row.name) : []
  }

  function unitRunners(repository: string, event: string) {
    const settings = jobs.unit.strategy?.matrix?.settings
    if (typeof settings !== "string") return []
    const value = evaluate(settings, repository, "linux", event)
    const rows = Array.isArray(value) ? value : typeof value === "string" ? JSON.parse(value) : []
    return (rows as { name: string }[]).map((entry) => entry.name)
  }

  // Upstream removed the browser suites (and their affected-packages job) from check-test.yml in 2026-12; the full
  // tier is now the Windows unit row, the web build and the compiled builds.
  for (const event of ["pull_request", "push"]) {
    for (const repository of [fork, upstream]) {
      test(`${repository} ${event}: unit (windows), build web and build run in the expected tier`, () => {
        const expected = repository === fork || event === "push"
        const actual = {
          "unit (windows)": unitRunners(repository, event).includes("windows"),
          "build web": runs(jobs["build-web"].if, repository, event),
          "build (linux)": runs(jobs.build.if, repository, event) && buildRows().includes("linux"),
          "build (windows)": runs(jobs.build.if, repository, event) && buildRows().includes("windows"),
        }
        expect(actual).toEqual(Object.fromEntries(Object.keys(actual).map((job) => [job, expected])))
      })
    }
  }
})

describe("fork unit time limit", () => {
  test("the fork's serial Windows unit step allows 45 minutes while upstream and the fork's Linux keep 20", () => {
    const step = workflow("check-test.yml", "test.yml").jobs.unit.steps?.find((step) => step.name === "Run unit tests")
    expect(step).toBeDefined()
    const rows = [
      { repository: fork, os: "windows", expected: 45 },
      { repository: fork, os: "linux", expected: 20 },
      { repository: upstream, os: "windows", expected: 20 },
      { repository: upstream, os: "linux", expected: 20 },
    ]
    const mismatches = rows
      .map(({ repository, os, expected }) => ({
        repository,
        os,
        expected,
        actual: evaluate(step!["timeout-minutes"], repository, os),
      }))
      .filter(({ expected, actual }) => actual !== expected)
      .map(({ repository, os, expected, actual }) => `${repository} / ${os}: expected ${expected}, got ${actual}`)
    expect(mismatches).toEqual([])
  })
})

describe("upstream-only automation", () => {
  test("process daemon publishing is upstream-only while fork builds remain eligible", () => {
    const jobs = workflow("release-process-daemon.yml").jobs
    expect(evaluate(jobs.release.if, fork)).toBe(false)
    expect(evaluate(jobs.release.if, upstream)).toBe(true)
    for (const id of ["checks", "build", "build-windows"]) expect(evaluate(jobs[id].if, fork)).toBe(true)
  })
  for (const names of [
    ["triage-close-prs.yml", "close-prs.yml"],
    ["triage-close-issues.yml", "close-issues.yml"],
  ]) {
    test(`${names[0]} cannot operate on the upstream repository from a fork`, () => {
      expect(evaluate(workflow(...names).jobs.close.if, fork)).toBe(false)
      expect(evaluate(workflow(...names).jobs.close.if, upstream)).toBe(true)
    })
  }
  test("fork-owned compliance automation remains available", () => {
    const config = workflow("triage-compliance-close.yml", "compliance-close.yml")
    expect(Object.values(config.jobs).some((job) => evaluate(job.if, fork) !== false)).toBe(true)
  })
  for (const names of [["triage.yml"], ["bot-nix-hashes.yml", "nix-hashes.yml"]]) {
    if (!names.some((name) => existsSync(path.join(directory, name)))) continue
    test(`${names[0]} does not start upstream credential or model automation on a fork`, () => {
      for (const job of Object.values(workflow(...names).jobs)) {
        expect(evaluate(job.if, fork)).toBe(false)
        expect(evaluate(job.if, upstream)).toBe(true)
      }
    })
  }
})

// In the 60 latest check-test runs before the wrapper (2026-11-30 to 2026-12-15), 3 unit (windows) attempts printed
// "oh no: Bun has crashed" once, had no failed test, had one failed turbo task that exited (3), and turbo exited 3; the
// failed tasks of the other failed attempts (19 on Windows, 3 on Linux) all exited (1). The wrapper runs the suites once
// more only for a run of exactly that shape, on the fork's Windows rows.
describe("retry-on-bun-crash.sh", () => {
  const script = path.join(root, ".github/scripts/retry-on-bun-crash.sh").replaceAll("\\", "/")
  // Git Bash, named by path on Windows (`bash` on a Windows PATH can be WSL's launcher), for the wrapper and the suite.
  const bash =
    process.platform === "win32"
      ? path.join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "bin", "bash.exe")
      : "bash"
  // Shaped like those three attempts' logs.
  const task = (name: string, code: number, kind = "test") =>
    `  ERROR  @opencode/${name}#${kind}: command (${["D:", "a", "opencode", "opencode", "packages", name].join("\\")}) ` +
    `C:\\Users\\runneradmin\\.bun\\bin\\bun.exe run ${kind} exited (${code})`
  const panic = [
    "panic(thread 5936): Segmentation fault at address 0xFFFFFFFFFFFFFFFF",
    "oh no: Bun has crashed. This indicates a bug in Bun, not your code.",
  ].join("\n")
  const summary = (failed: string) =>
    ` Tasks:    23 successful, 28 total\nCached:    0 cached, 28 total\nFailed:    ${failed}`
  const crash = [
    panic,
    'error: script "test" exited with code 3',
    task("core", 3),
    "  ERROR  run failed: command  exited (3)",
    summary("@opencode/core#test"),
  ].join("\n")

  // A change to the wrapper alone must still run the suites it wraps and the tests that run it.
  test("a change to the wrapper alone runs every unit suite and the guardrails workflow", () => {
    // Parsed as turbo reads it (JSONC), so an entry that is commented out does not count.
    const turbo = Bun.JSONC.parse(readFileSync(path.join(root, "turbo.json"), "utf8")) as {
      globalDependencies?: string[]
    }
    expect(turbo.globalDependencies).toContain(".github/scripts/retry-on-bun-crash.sh")
    const on = workflow("guardrails.yml").on as Record<string, { paths?: string[] }>
    expect([on.pull_request?.paths, on.push?.paths].map((paths) => paths?.includes(".github/scripts/**"))).toEqual([
      true,
      true,
    ])
  })
  test("only the fork's Windows rows let the wrapper run the suites again", () => {
    const step = workflow("check-test.yml", "test.yml").jobs.unit.steps?.find((step) => step.name === "Run unit tests")
    expect(forkWindowsOnly(step?.env?.BUN_CRASH_RETRY, "1", "0")).toEqual([])
  })
  test("every unit test command of check-test.yml runs through the wrapper", () => {
    const step = workflow("check-test.yml", "test.yml").jobs.unit.steps?.find((step) => step.name === "Run unit tests")
    const commands = (step?.run ?? "").split("\n").filter((line) => /\bbun turbo test(?!:)/.test(line))
    expect(commands.length).toBe(3)
    expect(
      commands.filter(
        (line) =>
          !/^GITHUB_ACTIONS=false bash \.github\/scripts\/retry-on-bun-crash\.sh bun turbo test [^|;&]*$/.test(
            line.trim().replace(/\$\{\{.*?\}\}/g, ""),
          ),
      ),
    ).toEqual([])
  })
  // The step's own script under the shell its job gives it (bash, which GitHub runs as `bash --noprofile --norc -eo
  // pipefail`), its expressions filled in and the wrapped command replaced by a stand-in that prints its arguments and
  // fails with 17: each branch must run its own turbo command and end the step with that status.
  test("a failing test command fails the unit step on each of its three branches", () => {
    const job = workflow("check-test.yml", "test.yml").jobs.unit
    const step = job.steps?.find((step) => step.name === "Run unit tests")
    expect(step?.shell ?? job.defaults?.run?.shell).toBe("bash")
    const body = (step?.run ?? "")
      .replace(/\$\{\{.*?\}\}/g, "1")
      .replaceAll("bash .github/scripts/retry-on-bun-crash.sh bun turbo test", "fails")
    expect(body.match(/GITHUB_ACTIONS=false fails /g)?.length).toBe(3)
    const branches = [
      { env: { PACKAGES: "@opencode/core", AFFECTED: "true" }, args: "--filter=@opencode/core --concurrency=3" },
      { env: { PACKAGES: "", AFFECTED: "true" }, args: "--affected --concurrency=1" },
      { env: { PACKAGES: "", AFFECTED: "false" }, args: "--concurrency=1" },
    ]
    const results = branches.map(({ env }) => {
      const result = Bun.spawnSync(
        [bash, "--noprofile", "--norc", "-eo", "pipefail", "-c", `fails() { echo "fails $*"; return 17; }\n${body}`],
        { env: { ...process.env, ...env } },
      )
      return { code: result.exitCode, ran: result.stdout.toString().trim() }
    })
    expect(results).toEqual(branches.map(({ args }) => ({ code: 17, ran: `fails ${args}` })))
  }, 30_000)

  // Each run of the stand-in suite prints its planned stdout and stderr and exits with its planned code.
  function suite(plan: { out?: string; err?: string; code: number }[], retry: string | null = "1") {
    const dir = mkdtempSync(path.join(tmpdir(), "bun-crash-retry-"))
    const shared = dir.replaceAll("\\", "/")
    try {
      plan.forEach((run, index) => {
        writeFileSync(path.join(dir, `${index + 1}.out`), run.out === undefined ? "" : `${run.out}\n`)
        writeFileSync(path.join(dir, `${index + 1}.err`), run.err === undefined ? "" : `${run.err}\n`)
        writeFileSync(path.join(dir, `${index + 1}.code`), `${run.code}\n`)
      })
      writeFileSync(
        path.join(dir, "suite.sh"),
        [
          'n=$(( $(cat "$SUITE/runs" 2>/dev/null || echo 0) + 1 ))',
          'echo "$n" > "$SUITE/runs"',
          '[ -f "$SUITE/$n.code" ] || { echo "unplanned run $n"; exit 99; }',
          'cat "$SUITE/$n.out"',
          'cat "$SUITE/$n.err" >&2',
          'exit "$(cat "$SUITE/$n.code")"',
          "",
        ].join("\n"),
      )
      const { BUN_CRASH_RETRY: _, ...env } = process.env
      const result = Bun.spawnSync([bash, script, bash.replaceAll("\\", "/"), `${shared}/suite.sh`], {
        env: { ...env, ...(retry === null ? {} : { BUN_CRASH_RETRY: retry }), SUITE: shared },
      })
      const runs = existsSync(path.join(dir, "runs")) ? Number(readFileSync(path.join(dir, "runs"), "utf8").trim()) : 0
      return { code: result.exitCode, runs, stdout: result.stdout.toString(), stderr: result.stderr.toString() }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  // Each test runs one input: Git Bash starts slowly on Windows, so every input has its own 30 s.
  const behaviour = (name: string, fn: () => void) => test(name, fn, 30_000)
  const esc = "\u001b"

  behaviour("a crash of exactly the recorded shape runs the suites once more, and a pass then passes", () => {
    expect(
      suite([
        { out: crash, code: 3 },
        { out: "(pass) a [1.00ms]", code: 0 },
      ]),
    ).toMatchObject({ code: 0, runs: 2 })
  })
  behaviour("the second run decides: a second crash fails the step", () => {
    expect(
      suite([
        { out: crash, code: 3 },
        { out: crash, code: 3 },
      ]),
    ).toMatchObject({ code: 3, runs: 2 })
  })
  behaviour("the second run decides: a failed test fails the step", () => {
    expect(
      suite([
        { out: crash, code: 3 },
        { out: "(fail) a > b [1.00ms]", code: 1 },
      ]),
    ).toMatchObject({ code: 1, runs: 2 })
  })
  behaviour("a crash of the recorded shape is recognised through turbo's colours", () => {
    const coloured = crash
      .replace("  ERROR  @opencode/core#test", `  ${esc}[31mERROR${esc}[0m  @opencode/core#test`)
      .replace("Failed:    @opencode/core#test", `${esc}[1mFailed:${esc}[0m    ${esc}[31m@opencode/core#test${esc}[0m`)
    expect(suite([{ out: coloured, code: 3 }, { code: 0 }])).toMatchObject({ code: 0, runs: 2 })
  })
  behaviour("a crash reported on stderr is seen", () => {
    expect(suite([{ err: crash, code: 3 }, { code: 0 }])).toMatchObject({ code: 0, runs: 2 })
  })

  const failedTests: [string, string][] = [
    ["a failed test", "(fail) a > b [1.00ms]"],
    ["a coloured failed test", `${esc}[31m(fail)${esc}[0m a > b [1.00ms]`],
    ["a line that ends in the fail marker", "a > b (fail)"],
    ["a fail summary", " 0 pass\n 1 fail"],
    ["an error summary", " 3 pass\n 0 fail\n 1 error"],
    // What Bun 1.4.4 prints for a test file that fails while it loads: no "(fail)", and the crash can cut the summary.
    [
      "a test file that failed while it loaded",
      [
        "a.test.ts:",
        "",
        "# Unhandled error between tests",
        "-------------------------------",
        "2 | expect(1).toBe(2)",
        "error: expect(received).toBe(expected)",
        "-------------------------------",
      ].join("\n"),
    ],
  ]
  for (const [name, failed] of failedTests) {
    behaviour(`a crash beside ${name} is not retried`, () => {
      expect(suite([{ out: `${failed}\n${crash}`, code: 3 }])).toMatchObject({ code: 3, runs: 1 })
    })
  }

  const otherShapes: [string, string[]][] = [
    ["a task that exited (1)", [panic, task("cli", 1), summary("@opencode/cli#test")]],
    [
      "the crashed task and a task that exited (1)",
      [panic, task("core", 3), task("cli", 1), summary("@opencode/core#test, @opencode/cli#test")],
    ],
    ["a task that exited (137)", [panic, task("cli", 137), summary("@opencode/cli#test")]],
    [
      "two tasks that exited (3)",
      [panic, task("core", 3), task("cli", 3), summary("@opencode/core#test, @opencode/cli#test")],
    ],
    [
      "the same task named twice, with one summary",
      [panic, task("core", 3), task("core", 3), summary("@opencode/core#test")],
    ],
    [
      "two task results on one line",
      [panic, `${task("core", 1)} ${task("core", 3).trim()}`, summary("@opencode/core#test")],
    ],
    ["a #build task", [panic, task("core", 3, "build"), summary("@opencode/core#build")]],
    ["a summary that names another task", [panic, task("core", 3), summary("@opencode/cli#test")]],
    [
      "a second Failed: line from a test's output",
      [panic, task("core", 3), "Failed: a line a test printed", summary("@opencode/core#test")],
    ],
    ["no summary", [panic, task("core", 3)]],
    ["no failed task", [panic, summary("@opencode/core#test")]],
    ["a second crash", [panic, panic, task("core", 3), summary("@opencode/core#test")]],
    [
      "two crash messages on one line",
      [`${panic.split("\n")[1]} ${panic.split("\n")[1]}`, task("core", 3), summary("@opencode/core#test")],
    ],
    // A task line with more after its result is not the line turbo prints.
    [
      "a task line that goes on after its result",
      [panic, `${task("core", 3)} then more`, summary("@opencode/core#test")],
    ],
  ]
  for (const [name, lines] of otherShapes) {
    behaviour(`a crash with ${name} is not retried`, () => {
      expect(suite([{ out: lines.join("\n"), code: 3 }])).toMatchObject({ code: 3, runs: 1 })
    })
  }
  behaviour("the recorded shape is not retried when the command did not exit 3", () => {
    expect(suite([{ out: crash, code: 1 }])).toMatchObject({ code: 1, runs: 1 })
  })

  behaviour("a failed test without a crash is not retried", () => {
    expect(suite([{ out: ["(fail) a > b [1.00ms]", task("cli", 1)].join("\n"), code: 1 }])).toMatchObject({
      code: 1,
      runs: 1,
    })
  })
  behaviour("another error without a crash is not retried", () => {
    expect(suite([{ out: 'error: script "test" exited with code 2', code: 2 }])).toMatchObject({ code: 2, runs: 1 })
  })
  behaviour("a task that exited (3) without Bun's crash message is not retried, and says nothing", () => {
    const quiet = suite([{ out: [task("core", 3), summary("@opencode/core#test")].join("\n"), code: 3 }])
    expect(quiet).toMatchObject({ code: 3, runs: 1 })
    // Without a crash there is nothing to explain: no notice about a rerun.
    expect(quiet.stderr).not.toContain("not running the tests again")
  })
  behaviour("with BUN_CRASH_RETRY unset the wrapper only runs the command", () => {
    expect(suite([{ out: crash, code: 3 }], null)).toMatchObject({ code: 3, runs: 1 })
  })
  behaviour("with BUN_CRASH_RETRY=0 the wrapper only runs the command", () => {
    expect(suite([{ out: crash, code: 3 }], "0")).toMatchObject({ code: 3, runs: 1 })
  })
  behaviour("a passing suite runs once and its stdout and stderr pass through", () => {
    const result = suite([{ out: "(pass) a [1.00ms]", err: "a warning", code: 0 }])
    expect(result).toMatchObject({ code: 0, runs: 1 })
    expect(result.stdout).toContain("(pass) a [1.00ms]")
    expect(`${result.stdout}${result.stderr}`).toContain("a warning")
  })
  behaviour("no command is a usage error", () => {
    const result = Bun.spawnSync([bash, script])
    expect(result.exitCode).toBe(2)
    expect(result.stderr.toString()).toContain("usage:")
  })

  // The wrapper reads the whole log, and bun prints every test title into it: a title carrying a marker would block
  // the rerun of any run it passes in, as the title "a line that ends in (fail)" did.
  test("no test title in this file carries a marker the wrapper reads", () => {
    const source = readFileSync(import.meta.path, "utf8")
    const titles = [
      ...[...source.matchAll(/\b(?:test|behaviour)\(\s*(["`])((?:(?!\1)[^\\]|\\.)*)\1/g)].map((match) => match[2]),
      ...failedTests.map(([name]) => name),
      ...otherShapes.map(([name]) => name),
    ]
    expect(titles.length).toBeGreaterThan(30)
    expect(titles.filter((title) => /\(fail\)|Unhandled error|Bun has crashed/.test(title))).toEqual([])
  })
})
