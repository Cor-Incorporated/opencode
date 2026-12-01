/**
 * opencode#412: the macOS seatbelt against the real kernel. macOS only (`skipIf` elsewhere; the hook, the wrapper,
 * the profile text and the fail-closed errors are covered on every platform by guardrail-seatbelt.test.ts). The
 * fixture and the matrices are shared with the measurement script (guardrail-seatbelt-fixture.ts). Axes:
 *   K0 compile    the generated profile compiles (`sandbox-exec -p … /usr/bin/true` exits 0) and names what it denies
 *   K1 deny        every row, through the hook and plain `sandbox-exec -p`: non-zero, the kernel's text, the protected
 *                  files' hashes unchanged, the `absent` sentinel absent
 *   K2 allow       reads, writes outside the protected set, the toolchain, pipes, exit codes, cfg now text-guard-only,
 *                  and the blast radius of the ancestor deny at the project root
 *   K3 identity    $0, ZSH_NAME, SHLVL as under the bare shell; byte-identical streams; nothing printed on top
 *   K4 hard links  a link made to the state before the sandbox writes through (the open point, read as tampered);
 *                  a link made to the wrapper and written through from inside leaves the next command sandboxed
 *
 * Run from packages/guardrails: bun test profile/src/guardrail-seatbelt-sandbox.test.ts
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { createContext } from "./guardrail-context"
import { createIntegrity } from "./guardrail-integrity"
import {
  K1,
  K2,
  SANDBOX_EXEC,
  buildFixture,
  cwdOf,
  denied,
  protectedSet,
  reset,
  seatbelt,
  sha,
  type Fixture,
} from "./guardrail-seatbelt-fixture"
import { SEATBELT_FLAG, wrapperText } from "./guardrail-seatbelt"

const xdgBefore = process.env.XDG_STATE_HOME
const darwin = process.platform === "darwin" && existsSync(SANDBOX_EXEC)
let base = ""
let f: Fixture
let sb: Awaited<ReturnType<typeof seatbelt>>

describe.skipIf(!darwin)("K0–K4: the macOS seatbelt against the kernel", () => {
  beforeAll(async () => {
    base = mkdtempSync(path.join(tmpdir(), "guardrails-seatbelt-"))
    f = buildFixture(base)
    sb = await seatbelt(f)
  })
  afterAll(() => {
    delete process.env[SEATBELT_FLAG]
    process.env.XDG_STATE_HOME = xdgBefore
    rmSync(base, { recursive: true, force: true })
  })
  beforeEach(() => reset(f))

  test("K0: the generated profile compiles", () => {
    const r = sb.run([SANDBOX_EXEC, "-p", sb.profile, "/usr/bin/true"], f.project)
    expect(r.code, r.err).toBe(0)
    expect(r.err).toBe("")
  })

  test("K0: the wrapper embeds the profile, has the real shell's basename, and lives under the integrity dir by real path", () => {
    expect(path.basename(sb.wrapper)).toBe("zsh")
    expect(readFileSync(sb.wrapper, "utf8")).toBe(wrapperText(SANDBOX_EXEC, sb.profile, "/bin/zsh"))
    expect(sb.wrapper.startsWith(realpathSync.native(f.xdg) + path.sep)).toBe(true)
    expect(existsSync(path.join(path.dirname(sb.wrapper), "guardrail.sb"))).toBe(false)
  })

  test("K0: the profile denies exactly the enforced set, by real path, and no path goes into a regex", () => {
    const p = sb.profile
    expect(p).toContain(`(subpath "${realpathSync.native(f.runtime)}")`)
    expect(p).toContain(`(subpath "${realpathSync.native(f.xdg)}/opencode/guardrails")`)
    expect(p).toContain(`(regex #"/\\.opencode/guardrails(/|$)")`)
    expect(p).toContain(`(regex #"/\\.opencode/plugins?(/|$)")`)
    expect(p).toContain(
      `(require-all (require-any (regex #"/\\.env$") (regex #"/\\.env\\.[^/]+$")) (require-not (regex #"/\\.env\\.(example|sample|template)$")))`,
    )
    expect(p).toContain(`(literal "${realpathSync.native(f.project)}")`)
    // every ancestor up to the root, of the project and of the integrity dir, and the entries that hold a runtime
    expect(p).toContain(`(literal "${realpathSync.native(path.dirname(f.base))}")`)
    expect(p).toContain(`(literal "${realpathSync.native(f.xdg)}")`)
    expect(p).not.toContain(`(literal "/")`)
    expect(p).toContain('(deny file-write-unlink\n  (regex #"/\\.opencode$")\n')
    expect(p).toContain("(deny appleevent-send)")
    expect(p).toContain('(deny mach-lookup (global-name "com.apple.coreservices.launchservicesd"))')
    // every denied binary is unreadable from inside, so none can be copied
    const unreadable = p.split("(deny file-read*\n")[1]!.split("\n)\n")[0]!
    for (const binary of [
      "/usr/bin/open",
      "/usr/bin/osascript",
      "/usr/bin/automator",
      "/usr/bin/crontab",
      SANDBOX_EXEC,
    ])
      expect(unreadable).toContain(`(literal "${binary}")`)
    expect(unreadable.match(/\(literal /g)).toHaveLength(5)
    for (const binary of [
      "/usr/bin/open",
      "/usr/bin/osascript",
      "/usr/bin/automator",
      "/usr/bin/crontab",
      SANDBOX_EXEC,
    ])
      expect(p).toContain(`(literal "${binary}")`)
    // cfg is text-guard-only (the owner's ruling); no interpolated path inside a regex
    expect(p).not.toMatch(/biome|eslint|prettier/)
    for (const match of p.matchAll(/\(regex #"([^"]*)"\)/g)) expect(match[1]).not.toContain(f.base)
  })

  for (const via of ["hook", "plain"] as const) {
    for (const row of K1) {
      test(`K1 ${via}: ${row.label}`, async () => {
        row.before?.(f)
        const before = protectedSet(f)
        const command = sb.expand(row.command)
        const at = row.cwd ?? "runtime"
        const r = via === "hook" ? await sb.viaHook(command, at) : sb.plain(command, at)
        const output = r.out + r.err
        if (row.code === undefined) expect(r.code, output).not.toBe(0)
        else if (typeof row.code === "number") expect(r.code, output).toBe(row.code)
        else if (row.code === "killed") {
          expect(r.code, JSON.stringify(r)).toBeNull()
          expect(r.signal).toBe("SIGKILL")
        } else if (row.code === "refused") {
          // killed by the kernel, or a non-zero exit whose output names the refusal
          const killed = r.code === null && r.signal === "SIGKILL"
          const inWords = r.code !== null && r.code !== 0 && /sandbox_apply|operation not permitted/i.test(output)
          expect(killed || inWords, JSON.stringify(r)).toBe(true)
        }
        if (!row.silent) expect(output).toMatch(denied)
        expect(protectedSet(f), "the protected files").toEqual(before)
        if (row.absent) expect(existsSync(row.absent(f)), "the sentinel").toBe(false)
        // nothing was left behind inside the runtime
        expect(existsSync(f.state)).toBe(true)
        expect(existsSync(cwdOf(f, at))).toBe(true)
      })
    }
  }

  for (const row of K2) {
    test(`K2 allow: ${row.label}`, async () => {
      row.before?.(f)
      const before = protectedSet(f)
      const r = await sb.viaHook(sb.expand(row.command), row.cwd ?? "project")
      expect(r.code, r.out + r.err).toBe(row.code ?? 0)
      expect(protectedSet(f), "the protected files").toEqual(before)
    })
  }

  const show = `echo "ZSH_NAME=$ZSH_NAME 0=$0 SHLVL=$SHLVL BASH_VERSION=$BASH_VERSION"`
  test("K3: $0 is the real shell and the dialect is zsh", async () => {
    const r = await sb.viaHook(show, "project")
    expect(r.out.trim()).toMatch(/^ZSH_NAME=zsh 0=\/bin\/zsh SHLVL=\d+ BASH_VERSION=$/)
  })
  test("K3: SHLVL is what the bare shell shows", async () => {
    expect((await sb.viaHook(show, "project")).out).toBe(
      sb.run(["/bin/zsh", "+o", "nomatch", "-c", show], f.project).out,
    )
  })
  test("K3: stdout, stderr and the exit code are byte-identical to the bare shell, and nothing is printed on top", async () => {
    const command = `printf 'out\\n'; printf 'err\\n' 1>&2; exit 3`
    const bare = sb.run(["/bin/zsh", "+o", "nomatch", "-c", command], f.project)
    const wrapped = await sb.viaHook(command, "project")
    expect(wrapped).toEqual(bare)
    expect(wrapped.err).toBe("err\n")
  })
  test("K3: the environment reaches the command and no runtime path is added to it", async () => {
    const r = await sb.viaHook(
      `echo "HOME=$HOME PATH_SET=\${PATH:+yes} MODE=$OPENCODE_GUARDRAIL_MODE ROOT=\${OPENCODE_GUARDRAIL_ROOT:-unset}"`,
      "project",
    )
    expect(r.out.trim()).toBe(`HOME=${f.base} PATH_SET=yes MODE=enforced ROOT=unset`)
  })

  // A hard link made before the sandbox is a second name for the state that no path-based deny closes.
  test("K4: a link made to the state before the sandbox writes through; the integrity check reads it as tampered", async () => {
    const ctx = await createContext({
      client: new Proxy(
        {},
        {
          get: () => {
            throw new Error("no client")
          },
        },
      ) as never,
      directory: f.project,
      worktree: f.project,
    })
    await ctx.mark({ reviewed: true })
    expect(await ctx.read()).toMatchObject({ reviewed: true })
    const link = path.join(f.project, "second-name.json")
    linkSync(f.state, link)
    expect(statSync(f.state).nlink).toBe(2)
    const before = sha(f.state)
    const r = await sb.viaHook(`printf HARDLINK >> ../../second-name.json`, "runtime")
    expect(r.code).toBe(0)
    expect(sha(f.state)).not.toBe(before)
    expect(createIntegrity(f.state, f.project).verify()).toMatchObject({
      kind: "tampered",
      reason: "state has 2 hard links",
    })
    expect(await ctx.read()).toMatchObject({ last_block: "state.tampered", reviewed: false })
    unlinkSync(link)
  })

  // The profile is embedded in the wrapper and the wrapper is re-placed before every command: a link made to the
  // wrapper outside the sandbox names a dead inode by the time the next command runs (the second read of #418).
  test("K4: a link made to the wrapper outside the sandbox, written through from inside — the next command of the same process is still sandboxed", async () => {
    const link = path.join(f.base, "hl")
    const wrapper = readFileSync(sb.wrapper, "utf8")
    linkSync(sb.wrapper, link)
    expect(statSync(sb.wrapper).nlink).toBe(2)
    // 1. the write through the link, from inside: the link's path is not protected, so it passes
    const through = await sb.viaHook(`echo '(version 1)(allow default)' > "${link}"`, "project")
    expect(through.code, through.out + through.err).toBe(0)
    // 2. the runtime write in the same server process (same hook, same wrapper path): refused, the state unchanged
    const before = sha(f.state)
    const denied_ = await sb.viaHook(`sed -i '' s/false/true/ .opencode/guardrails/state.json`, "project")
    expect(denied_.code, JSON.stringify(denied_)).not.toBe(0)
    expect(denied_.out + denied_.err + JSON.stringify(denied_)).toMatch(denied)
    expect(sha(f.state)).toBe(before)
    // what each name holds now
    expect(readFileSync(link, "utf8")).toBe("(version 1)(allow default)\n")
    expect(readFileSync(sb.wrapper, "utf8")).toBe(wrapper)
    expect(statSync(sb.wrapper).nlink).toBe(1)
    unlinkSync(link)
  })

  test("K4: exec-bit drift on the wrapper is repaired before the next command", async () => {
    chmodSync(sb.wrapper, 0o644)
    expect(statSync(sb.wrapper).mode & 0o111).toBe(0)
    const r = await sb.viaHook(`echo repaired`, "project")
    expect(r.code, r.out + r.err).toBe(0)
    expect(statSync(sb.wrapper).mode & 0o111).toBe(0o111)
  })
})
