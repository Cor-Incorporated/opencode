/**
 * The `machines` flag is on by default in local and dev builds. Under it core follows a session cwd and resolves a
 * machine-prefixed path to the file it names, while the guardrail plugin judges every path at the session's Location
 * and reads such a path as a plain file name. The launcher therefore sets `-machines` in OPENCODE_FLAGS, which a
 * project config cannot shadow (unlike `experimental.machines` in the packaged profile: a project document that
 * defines `experimental` replaces the whole block). The real launcher is run against a stub CLI that prints the
 * flags it was given.
 *
 * `opencode_api` is kept off the same way (upstream #66924 turned it on by default in local and dev builds): under
 * it a Code Mode script calls the server's HTTP API signed in, as the `opencode api` shell command, and so reaches
 * the generation endpoints outside the model gate.
 */
import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const bin = fileURLToPath(new URL("../../bin/opencode-guardrails", import.meta.url))

function flags(given?: string) {
  const dir = mkdtempSync(path.join(tmpdir(), "guardrails-machines-"))
  try {
    const stub = path.join(dir, "stub.js")
    writeFileSync(stub, "process.stdout.write(process.env.OPENCODE_FLAGS ?? '<unset>')")
    const run = Bun.spawnSync(["node", bin, "models"], {
      cwd: dir,
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        USERPROFILE: dir,
        OPENCODE_BIN_PATH: stub,
        ...(given === undefined ? {} : { OPENCODE_FLAGS: given }),
      },
    })
    expect(run.exitCode, new TextDecoder().decode(run.stderr)).toBe(0)
    return new TextDecoder().decode(run.stdout)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const OFF = "-machines,-opencode_api"

describe("bin/opencode-guardrails keeps the machines and opencode_api flags off", () => {
  test("no flags of the caller: the launcher adds both", () => {
    expect(flags()).toBe(OFF)
  })

  test("the caller's flags are kept and an explicit key wins over their `all`", () => {
    expect(flags("all")).toBe(`${OFF},all`)
    expect(flags("artifacts,-todo")).toBe(`${OFF},artifacts,-todo`)
  })

  test("a caller that names a flag has made that decision and is left alone for it", () => {
    expect(flags("machines")).toBe("-opencode_api,machines")
    expect(flags("-machines")).toBe("-opencode_api,-machines")
    expect(flags("artifacts, machines ,todo")).toBe("-opencode_api,artifacts, machines ,todo")
    expect(flags("opencode_api")).toBe("-machines,opencode_api")
    expect(flags("-opencode_api")).toBe("-machines,-opencode_api")
    expect(flags("all, opencode_api")).toBe("-machines,all, opencode_api")
    expect(flags("opencode_api,machines")).toBe("opencode_api,machines")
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
