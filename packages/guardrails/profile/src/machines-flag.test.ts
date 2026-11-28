/**
 * The `machines` flag is on by default in local and dev builds. Under it core follows a session cwd and resolves a
 * machine-prefixed path to the file it names, while the guardrail plugin judges every path at the session's Location
 * and reads such a path as a plain file name. The launcher therefore sets `-machines` in OPENCODE_FLAGS, which a
 * project config cannot shadow (unlike `experimental.machines` in the packaged profile: a project document that
 * defines `experimental` replaces the whole block). The real launcher is run against a stub CLI that prints the
 * flags it was given.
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

describe("bin/opencode-guardrails keeps the machines flag off", () => {
  test("no flags of the caller: the launcher adds -machines", () => {
    expect(flags()).toBe("-machines")
  })

  test("the caller's flags are kept and an explicit key wins over their `all`", () => {
    expect(flags("all")).toBe("-machines,all")
    expect(flags("artifacts,-todo")).toBe("-machines,artifacts,-todo")
  })

  test("a caller that names the flag has made that decision and is left alone", () => {
    expect(flags("machines")).toBe("machines")
    expect(flags("-machines")).toBe("-machines")
    expect(flags("artifacts, machines ,todo")).toBe("artifacts, machines ,todo")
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
