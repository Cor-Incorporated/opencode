import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync, readdirSync } from "node:fs"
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
    ["check-ai-blood.yml"],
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
  test("check-worker keeps both native platforms on the fork and upstream", () => {
    const config = workflow("check-worker.yml")
    const job = config.jobs.check
    for (const repository of [fork, upstream]) {
      for (const event of ["pull_request", "push"] as const) {
        expect(triggers(config, event)).toBe(true)
        expect(evaluate(job.if, repository, "linux", event)).toBe(true)
        const rows = matrixRows(job.strategy?.matrix, repository, event).filter((row) => row.name)
        const runners = Object.fromEntries(
          rows.map((row) => [row.name, evaluate(job["runs-on"], repository, "linux", event, "", undefined, row)]),
        )
        expect(runners).toEqual({
          "linux-x86_64": repository === fork ? "ubuntu-24.04" : "blacksmith-4vcpu-ubuntu-2404",
          "darwin-arm64": repository === fork ? "macos-15" : "blacksmith-6vcpu-macos-15",
        })
      }
    }
  })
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
  test("fork PR standards still check titles and linked issues in the current repository", () => {
    const config = workflow("triage-pr-standards.yml")
    expect(config.on).toHaveProperty("pull_request_target")
    const job = config.jobs["check-standards"]
    expect(evaluate(job.if, fork, "linux", "pull_request_target")).toBe(true)
    const script = job.steps?.find((step) => step.uses?.startsWith("actions/github-script@"))?.with?.script
    expect(script).toContain("owner: context.repo.owner")
    expect(script).toContain("repo: context.repo.repo")
    expect(script).not.toContain(upstream)
    expect(script).toContain("needs:title")
    expect(script).toContain("needs:issue")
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
