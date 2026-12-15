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
  }[]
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
  test("the ripgrep archive is cached under its version, downloads are retried, and every path checks the checksum", () => {
    const steps = workflow("check-test.yml", "test.yml").jobs.unit.steps ?? []
    const cache = steps.find((step) => step.name === "Restore ripgrep archive")
    expect(cache?.uses).toStartWith("actions/cache@")
    const installs = ["Linux", "Windows"].map((os) => steps.find((step) => step.name === `Prepare ripgrep (${os})`))
    const versions = installs.map((step) => step?.run?.match(/ripgrep\/releases\/download\/([^/]+)\//)?.[1])
    // A version bump must change the cache key too, or a restored archive of the old version fails the checksum.
    expect(versions[1]).toBe(versions[0])
    expect(String(cache?.with?.["key"])).toBe(`ripgrep-${versions[0]}-\${{ runner.os }}`)
    for (const install of installs) {
      expect(steps.indexOf(cache!)).toBeLessThan(steps.indexOf(install!))
      // The checksum line sits outside the download's conditional, so a restored archive is checked as well.
      const checksum = install?.run?.split("\n").find((line) => /[a-f0-9]{64}/.test(line))
      expect(checksum).toMatch(/^\S/)
    }
    expect(installs[0]?.run).toContain("--retry 5 --retry-all-errors")
    expect(installs[1]?.run).toMatch(/foreach \(\$attempt in 1\.\.5\)/)
    expect(installs[1]?.run).toContain("Start-Sleep")
  })
  test("the fork's Windows unit runners start Windows PowerShell once, to completion, before the suites", () => {
    const steps = workflow("check-test.yml", "test.yml").jobs.unit.steps ?? []
    const warm = steps.find((step) => step.name === "Warm up Windows PowerShell")
    expect(warm?.run).toContain("WindowsPowerShell\\v1.0\\powershell.exe")
    expect(warm?.run).toContain("Get-Acl")
    const rows = [
      { repository: fork, os: "windows", expected: true },
      { repository: fork, os: "linux", expected: false },
      { repository: upstream, os: "windows", expected: false },
      { repository: upstream, os: "linux", expected: false },
    ]
    const mismatches = rows
      .map((row) => ({ ...row, actual: evaluate(warm?.if, row.repository, row.os) }))
      .filter(({ expected, actual }) => actual !== expected)
      .map(({ repository, os, expected, actual }) => `${repository} / ${os}: expected ${expected}, got ${actual}`)
    expect(mismatches).toEqual([])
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

// Bun segfaults on the fork's Windows runners ("oh no: Bun has crashed"): 3 of 28 failed Windows unit attempts from
// 2026-11-30 to 2026-12-15, each with 0 failed tests. The wrapper reruns only such a crash; a failed test is the verdict.
describe("retry-on-bun-crash.sh", () => {
  const script = path.join(root, ".github/scripts/retry-on-bun-crash.sh")
  const crash =
    "panic(thread 5936): Segmentation fault at address 0xFFFFFFFFFFFFFFFF\noh no: Bun has crashed. This indicates a bug in Bun, not your code."

  test("every unit test command of check-test.yml runs through the wrapper", () => {
    const step = workflow("check-test.yml", "test.yml").jobs.unit.steps?.find((step) => step.name === "Run unit tests")
    const commands = (step?.run ?? "").split("\n").filter((line) => /\bbun turbo test(?!:)/.test(line))
    expect(commands.length).toBe(3)
    expect(
      commands.filter((line) => !line.includes("bash .github/scripts/retry-on-bun-crash.sh bun turbo test")),
    ).toEqual([])
  })

  // Each run of the stand-in suite prints its planned output and exits with its planned code.
  function suite(plan: { out: string; code: number }[]) {
    const dir = mkdtempSync(path.join(tmpdir(), "bun-crash-retry-"))
    try {
      plan.forEach((run, index) => {
        writeFileSync(path.join(dir, `${index + 1}.out`), `${run.out}\n`)
        writeFileSync(path.join(dir, `${index + 1}.code`), `${run.code}\n`)
      })
      writeFileSync(
        path.join(dir, "suite.sh"),
        [
          'n=$(( $(cat "$SUITE/runs" 2>/dev/null || echo 0) + 1 ))',
          'echo "$n" > "$SUITE/runs"',
          '[ -f "$SUITE/$n.code" ] || { echo "unplanned run $n"; exit 99; }',
          'cat "$SUITE/$n.out"',
          'exit "$(cat "$SUITE/$n.code")"',
          "",
        ].join("\n"),
      )
      const result = Bun.spawnSync(["bash", script, "bash", path.join(dir, "suite.sh")], {
        env: { ...process.env, SUITE: dir },
      })
      const runs = existsSync(path.join(dir, "runs")) ? Number(readFileSync(path.join(dir, "runs"), "utf8").trim()) : 0
      return { code: result.exitCode, runs, stdout: result.stdout.toString(), stderr: result.stderr.toString() }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // The script is plain bash; on the Windows runners the workflow step itself exercises it.
  const unix = test.skipIf(process.platform === "win32")

  unix("a crash with no failed test runs the suite once more, and that run is the verdict", () => {
    expect(
      suite([
        { out: crash, code: 3 },
        { out: "(pass) a [1.00ms]", code: 0 },
      ]),
    ).toMatchObject({ code: 0, runs: 2 })
    expect(
      suite([
        { out: crash, code: 3 },
        { out: crash, code: 4 },
      ]),
    ).toMatchObject({ code: 4, runs: 2 })
  })
  unix("a crash in a run with a failed test is not retried", () => {
    expect(suite([{ out: `(fail) a > b [1.00ms]\n${crash}`, code: 1 }])).toMatchObject({ code: 1, runs: 1 })
  })
  unix("a failed test or another error is not retried", () => {
    expect(suite([{ out: "(fail) a > b [1.00ms]", code: 1 }])).toMatchObject({ code: 1, runs: 1 })
    expect(suite([{ out: 'error: script "test" exited with code 2', code: 2 }])).toMatchObject({ code: 2, runs: 1 })
  })
  unix("a passing suite runs once and its output passes through", () => {
    const result = suite([{ out: "(pass) a [1.00ms]", code: 0 }])
    expect(result).toMatchObject({ code: 0, runs: 1 })
    expect(result.stdout).toContain("(pass) a [1.00ms]")
  })
  unix("no command is a usage error", () => {
    const result = Bun.spawnSync(["bash", script])
    expect(result.exitCode).toBe(2)
    expect(result.stderr.toString()).toContain("usage:")
  })
})
