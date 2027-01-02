// Core 2.7 renamed machines to devices. Older clients sharing the launcher still read machines and opencode_api.
// The launcher pins all three before project settings can opt in. Core 2.7 checks opencode_api as a permission
// instead (native-config.test.ts).
import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const bin = fileURLToPath(new URL("../../bin/opencode-guardrails", import.meta.url))

/** `given` is the caller's OPENCODE_FLAGS; `dotenv` is written as the launch directory's `.env`. */
/**
 * What the stub CLI sees: the value of `variable` and its HOME. `given` is the caller's value; `dotenv` is written as
 * the launch directory's `.env`.
 */
function seen(variable: string, given?: string, dotenv?: string) {
  const dir = mkdtempSync(path.join(tmpdir(), "guardrails-launcher-"))
  try {
    if (dotenv !== undefined) writeFileSync(path.join(dir, ".env"), dotenv)
    const stub = path.join(dir, "stub.js")
    writeFileSync(
      stub,
      `process.stdout.write(JSON.stringify({ home: process.env.HOME, value: process.env[${JSON.stringify(variable)}] ?? null }))`,
    )
    const run = Bun.spawnSync(["node", bin, "models"], {
      cwd: dir,
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        USERPROFILE: dir,
        OPENCODE_BIN_PATH: stub,
        ...(given === undefined ? {} : { [variable]: given }),
      },
    })
    expect(run.exitCode, new TextDecoder().decode(run.stderr)).toBe(0)
    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
    return JSON.parse(new TextDecoder().decode(run.stdout)) as { home: string; value: string | null }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function flags(given?: string, dotenv?: string) {
  return seen("OPENCODE_FLAGS", given, dotenv).value ?? "<unset>"
}

// The launcher appends its entries: core keeps the last value of a flag, so they also follow what a `.env` added.
const OFF = "-opencode_api,-machines,-devices"

describe("bin/opencode-guardrails keeps devices and legacy flags off", () => {
  test("no flags of the caller: the launcher adds all three", () => {
    expect(flags()).toBe(OFF)
  })

  test("the caller's flags are kept and an explicit key wins over their `all`", () => {
    expect(flags("all")).toBe(`all,${OFF}`)
    expect(flags("artifacts,-todo")).toBe(`artifacts,-todo,${OFF}`)
  })

  test("a caller that names a flag has made that decision and is left alone for it", () => {
    expect(flags("devices")).toBe("devices,-opencode_api,-machines")
    expect(flags("-devices")).toBe("-devices,-opencode_api,-machines")
    expect(flags("machines")).toBe("machines,-opencode_api,-devices")
    expect(flags("-machines")).toBe("-machines,-opencode_api,-devices")
    expect(flags("artifacts, machines ,todo")).toBe("artifacts, machines ,todo,-opencode_api,-devices")
    expect(flags("opencode_api")).toBe("opencode_api,-machines,-devices")
    expect(flags("-opencode_api")).toBe("-opencode_api,-machines,-devices")
    expect(flags("all, opencode_api")).toBe("all, opencode_api,-machines,-devices")
    expect(flags("opencode_api,machines")).toBe("opencode_api,machines,-devices")
  })

  // 2026-11-29 review of the upstream sync: the launcher loads a `.env` of the launch directory before it decides,
  // and the session can write that file. A flag named there is not the caller's decision.
  test("a `.env` of the launch directory cannot turn a flag on", () => {
    expect(flags(undefined, "OPENCODE_FLAGS=opencode_api,artifacts\n")).toBe(`opencode_api,artifacts,${OFF}`)
    expect(flags(undefined, "OPENCODE_FLAGS=devices\n")).toBe(`devices,${OFF}`)
    expect(flags(undefined, "OPENCODE_FLAGS=machines\n")).toBe(`machines,${OFF}`)
    expect(flags(undefined, "export OPENCODE_FLAGS=all\n")).toBe(`all,${OFF}`)
  })

  test("the caller's flags decide when both are present: a `.env` only fills an unset variable", () => {
    expect(flags("machines", "OPENCODE_FLAGS=opencode_api\n")).toBe("machines,-opencode_api,-devices")
  })

  // PAIR: core reads OPENCODE_FLAGS at packages/core/src/flag/resolve.ts and a later entry wins over an earlier one
  // for the same flag; pinned by string, a core change to either turns this red.
  test("PAIR: core reads OPENCODE_FLAGS from the environment and keeps the last value of a flag", () => {
    const core = readFileSync(fileURLToPath(new URL("../../../core/src/flag/resolve.ts", import.meta.url)), "utf8")
    expect(core).toContain("defaultValue: () => process.env.OPENCODE_FLAGS")
    expect(core).toContain(
      '.map((item): [string, boolean] => (item.startsWith("-") ? [item.slice(1), false] : [item, true]))',
    )
  })
})

// The guardrail plugin keeps its integrity records under XDG_STATE_HOME (guardrail-integrity.ts, opencode#354). The
// launcher loads a `.env` of the launch directory, which the session can write; pinned before that, like the flags.
describe("bin/opencode-guardrails pins XDG_STATE_HOME before it loads .env", () => {
  test("a `.env` of the launch directory cannot move the state directory", () => {
    const xdg = seen("XDG_STATE_HOME", undefined, "XDG_STATE_HOME=./inside-the-project\n")
    expect(xdg.value).toBe(path.join(xdg.home, ".local", "state"))
  })

  test("the caller's own value is kept", () => {
    expect(seen("XDG_STATE_HOME", "/xdg/state", "XDG_STATE_HOME=./inside-the-project\n").value).toBe("/xdg/state")
    expect(seen("XDG_STATE_HOME", "/xdg/state").value).toBe("/xdg/state")
  })
})
