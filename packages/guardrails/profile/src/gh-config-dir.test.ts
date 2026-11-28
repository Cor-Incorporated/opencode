/**
 * gh reads its config from `$XDG_CONFIG_HOME/gh`. The live `opencode2` launcher overrides that variable for
 * opencode's own state, so without this repair every gh call of a session (the packaged `/ship` and `/review`
 * commands included) failed with "not logged into any GitHub hosts" (measured 2026-11-28). The real launcher is run
 * against a stub CLI that prints the GH_CONFIG_DIR it was given.
 */
import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const bin = fileURLToPath(new URL("../../bin/opencode-guardrails", import.meta.url))

function launch(opts: { xdg?: string; gh?: string; realGhConfig?: boolean }) {
  const dir = mkdtempSync(path.join(tmpdir(), "guardrails-gh-"))
  try {
    if (opts.realGhConfig) {
      mkdirSync(path.join(dir, ".config", "gh"), { recursive: true })
      writeFileSync(path.join(dir, ".config", "gh", "hosts.yml"), "github.com:\n    user: someone\n")
    }
    const stub = path.join(dir, "stub.js")
    writeFileSync(stub, "process.stdout.write(JSON.stringify({ gh: process.env.GH_CONFIG_DIR ?? null }))")
    const run = Bun.spawnSync(["node", bin, "models"], {
      cwd: dir,
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        USERPROFILE: dir,
        OPENCODE_BIN_PATH: stub,
        ...(opts.xdg ? { XDG_CONFIG_HOME: opts.xdg } : {}),
        ...(opts.gh ? { GH_CONFIG_DIR: opts.gh } : {}),
      },
    })
    expect(run.exitCode, new TextDecoder().decode(run.stderr)).toBe(0)
    const gh = (JSON.parse(new TextDecoder().decode(run.stdout)) as { gh: string | null }).gh
    return { gh, home: dir }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe("bin/opencode-guardrails hands gh its config back", () => {
  test("an XDG_CONFIG_HOME override without a gh config points gh at the real one", () => {
    const override = mkdtempSync(path.join(tmpdir(), "guardrails-xdg-"))
    try {
      const out = launch({ xdg: override, realGhConfig: true })
      expect(out.gh).toBe(path.join(out.home, ".config", "gh"))
    } finally {
      rmSync(override, { recursive: true, force: true })
    }
  })

  test("nothing is set when the override holds no gh config and neither does the home directory", () => {
    const override = mkdtempSync(path.join(tmpdir(), "guardrails-xdg-none-"))
    try {
      expect(launch({ xdg: override }).gh).toBeNull()
    } finally {
      rmSync(override, { recursive: true, force: true })
    }
  })

  test("an existing choice wins: no override, a gh config under the override, or GH_CONFIG_DIR already set", () => {
    expect(launch({ realGhConfig: true }).gh).toBeNull()
    const override = mkdtempSync(path.join(tmpdir(), "guardrails-xdg-gh-"))
    try {
      mkdirSync(path.join(override, "gh"), { recursive: true })
      writeFileSync(path.join(override, "gh", "hosts.yml"), "github.com:\n    user: someone\n")
      expect(launch({ xdg: override, realGhConfig: true }).gh).toBeNull()
      expect(launch({ xdg: override, realGhConfig: true, gh: "/already/set" }).gh).toBe("/already/set")
    } finally {
      rmSync(override, { recursive: true, force: true })
    }
  })
})
