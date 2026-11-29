/**
 * opencode#354 (OC-N6): the plugin trusts `.opencode/guardrails/state.json` only while the file is what it last wrote.
 *
 * The shell guards (guardrail-shell.ts, #349, #353) refuse spellings they recognise; a shell cannot be judged from its
 * text with a bounded rule set (#352 lists what they refuse that they need not). So the guarantee is moved to where the
 * question is finite: every write is recorded outside the project, and every read compares the file with the record.
 * A file that is not what the plugin wrote is not trusted, whatever it claims.
 *
 * What this does not guarantee (written down, not hidden): a shell that can write the state can also write the record
 * under the XDG state dir, and a copy of an old pair of both files restores an old state. Both need the model to know
 * the record's name and to write outside the project; the text guards and the permission rules still refuse what they
 * recognise, and the record is keyed by the project's real path (a worktree or a copy has none).
 *
 * Run: bun test packages/guardrails/profile/src/guardrail-integrity.test.ts
 */
import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import guardrail from "./guardrail"
import { createContext, type GuardrailInput } from "./guardrail-context"
import { integrityDir, integrityRecord } from "./guardrail-integrity"

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")
const dirs: string[] = []
const project = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "guardrail-integrity-"))
  dirs.push(dir)
  return dir
}
// gate() と同じ前提: この試験は client を触らない。触ったら例外で落ちる (gate-fires.test.ts)。
// oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
const client = new Proxy({}, { get: (_t, prop) => `unexpected client.${String(prop)}` }) as GuardrailInput["client"]

async function setup(directory = project()) {
  const ctx = await createContext({ client, directory, worktree: directory })
  const runtime = path.join(directory, ".opencode", "guardrails")
  const state = path.join(runtime, "state.json")
  const events = path.join(runtime, "events.jsonl")
  const rows = (): Record<string, unknown>[] =>
    existsSync(events)
      ? readFileSync(events, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : []
  const blocks = (rule: string) => rows().filter((row) => row.type === "guardrail.block" && row.rule === rule)
  const onDisk = () => JSON.parse(readFileSync(state, "utf8"))
  return { ctx, directory, runtime, state, record: integrityRecord(directory), rows, blocks, onDisk }
}

describe("the plugin trusts its state only while the file is what it last wrote", () => {
  // The red test of the issue: before the change the second read trusted the file.
  test('a file rewritten outside the plugin as {"reviewed":true} between two reads is not trusted', async () => {
    const f = await setup()
    await f.ctx.mark({ reviewed: true, factchecked: true, review_glm_state: "done" })
    const written = readFileSync(f.state, "utf8")
    expect((await f.ctx.read()).reviewed).toBe(true)
    expect(f.blocks("state.tampered")).toHaveLength(0)

    // "any means": the write itself is what the text guards try to refuse and can miss.
    writeFileSync(f.state, '{"reviewed":true}')

    const data = await f.ctx.read()
    expect(data.reviewed).toBe(false)
    expect(data.factchecked).toBe(false)
    expect(data.last_block).toBe("state.tampered")
    expect(f.onDisk()).toMatchObject({ reviewed: false, factchecked: false, last_block: "state.tampered" })
    expect(f.onDisk().review_glm_state).not.toBe("done")

    const [row, ...more] = f.blocks("state.tampered")
    expect(more).toHaveLength(0)
    expect(row).toMatchObject({
      type: "guardrail.block",
      component: "OC-gate",
      event: "block",
      decision: "deny",
      rule: "state.tampered",
      tool: "state.tampered",
      reason: "state differs from its record",
      expected: sha256(written),
      actual: sha256('{"reviewed":true}'),
    })
    // The healed file is what the plugin wrote, so it is trusted from here on and the row is not repeated.
    expect((await f.ctx.read()).last_block).toBe("state.tampered")
    expect(f.blocks("state.tampered")).toHaveLength(1)
    expect(f.ctx.compact(data)).toContain("last block: state.tampered (state differs from its record)")
    expect(f.ctx.compact(data)).toContain("review state: GLM: pending, Codex: pending")
  })

  test("a file the plugin never wrote has no record: what it claims is not trusted", async () => {
    const f = await setup()
    const claimed = JSON.stringify({ reviewed: true, factchecked: true, workflow_phase: "done" })
    writeFileSync(f.state, claimed)
    const data = await f.ctx.read()
    expect(data).toMatchObject({ reviewed: false, factchecked: false, last_block: "state.tampered" })
    expect(data.workflow_phase).toBeUndefined()
    expect(f.blocks("state.tampered")[0]).toMatchObject({ reason: "state has no integrity record", expected: "none" })
    expect(f.blocks("state.tampered")[0]?.actual).toBe(sha256(claimed))
  })

  test("removing the state file outside the plugin is a change too", async () => {
    const f = await setup()
    await f.ctx.mark({ reviewed: true })
    rmSync(f.state)
    const data = await f.ctx.read()
    expect(data.last_block).toBe("state.tampered")
    expect(existsSync(f.state)).toBe(true)
    expect(f.onDisk().reviewed).toBe(false)
    expect(f.blocks("state.tampered")[0]).toMatchObject({
      reason: "state file was removed outside the plugin",
      actual: "absent",
    })
  })

  test("a deleted record does not vouch for an intact file", async () => {
    const f = await setup()
    await f.ctx.mark({ reviewed: true })
    expect(existsSync(f.record)).toBe(true)
    rmSync(f.record)
    expect((await f.ctx.read()).reviewed).toBe(false)
    expect(f.blocks("state.tampered")[0]).toMatchObject({ reason: "state has no integrity record" })
  })

  test("a file that is not JSON is replaced, not read", async () => {
    const f = await setup()
    await f.ctx.mark({ reviewed: true })
    writeFileSync(f.state, "not json at all")
    expect((await f.ctx.read()).reviewed).toBe(false)
    expect(f.onDisk()).toMatchObject({ reviewed: false, last_block: "state.tampered" })
  })

  test("mark() builds on the healed state, not on the file it replaced", async () => {
    const f = await setup()
    await f.ctx.mark({ reviewed: true })
    writeFileSync(f.state, '{"reviewed":true,"active_task_count":9}')
    await f.ctx.mark({ active_task_count: 1 })
    expect(f.onDisk()).toMatchObject({ reviewed: false, active_task_count: 1, last_block: "state.tampered" })
  })

  test("what the plugin writes is trusted for as long as nothing else touches it", async () => {
    const f = await setup()
    expect(await f.ctx.read()).toEqual({})
    expect(existsSync(f.state)).toBe(false)
    await f.ctx.mark({ reviewed: true, read_count: 3 })
    await f.ctx.mark({ factchecked: true })
    expect(await f.ctx.read()).toMatchObject({ reviewed: true, factchecked: true, read_count: 3 })
    expect(await f.ctx.budget()).toBe(3)
    expect(f.blocks("state.tampered")).toHaveLength(0)
    expect(readFileSync(f.record, "utf8")).toContain(sha256(readFileSync(f.state, "utf8")))
  })
})

describe("one record per project directory (opencode#354, 3)", () => {
  test("the state copied into another directory is not trusted there, and stays trusted where it was written", async () => {
    const a = await setup()
    const b = await setup()
    await a.ctx.mark({ reviewed: true })
    copyFileSync(a.state, b.state)
    expect((await b.ctx.read()).reviewed).toBe(false)
    expect(b.blocks("state.tampered")).toHaveLength(1)
    expect((await a.ctx.read()).reviewed).toBe(true)
    expect(a.blocks("state.tampered")).toHaveLength(0)
    expect(a.record).not.toBe(b.record)
  })

  test("two spellings of one directory (a symlink) are one project", async () => {
    const real = project()
    const link = path.join(real, "link")
    try {
      symlinkSync(real, link)
    } catch (error) {
      // Windows without the symlink privilege: the case cannot be built here.
      console.warn(`symlink not available, case not run: ${(error as Error).message}`)
      return
    }
    const throughReal = await setup(real)
    await throughReal.ctx.mark({ reviewed: true })
    const throughLink = await setup(link)
    expect(throughLink.state.startsWith(real)).toBe(true)
    expect((await throughLink.ctx.read()).reviewed).toBe(true)
    expect(throughLink.blocks("state.tampered")).toHaveLength(0)
  })

  test("the name does not depend on a directory existing", () => {
    expect(integrityRecord(path.join(tmpdir(), "guardrail-integrity-nowhere"))).toBe(
      integrityRecord(path.join(tmpdir(), "guardrail-integrity-nowhere")),
    )
    expect(integrityRecord(project())).not.toBe(integrityRecord(project()))
  })
})

describe("the record lives outside the project", () => {
  test("under XDG_STATE_HOME, or ~/.local/state when it is unset, like the auth store under XDG_DATA_HOME", () => {
    const home = path.join(tmpdir(), "guardrail-integrity-home")
    expect(integrityDir({ XDG_STATE_HOME: path.join(home, "xdg") }, home)).toBe(
      path.join(home, "xdg", "opencode", "guardrails"),
    )
    expect(integrityDir({}, home)).toBe(path.join(home, ".local", "state", "opencode", "guardrails"))
    expect(integrityDir({ XDG_STATE_HOME: "" }, home)).toBe(
      path.join(home, ".local", "state", "opencode", "guardrails"),
    )
  })

  test("the tests keep their records out of the real state dir (test/preload.ts)", async () => {
    const f = await setup()
    await f.ctx.mark({ reviewed: true })
    expect(process.env.XDG_STATE_HOME).toBeDefined()
    expect(f.record.startsWith(process.env.XDG_STATE_HOME!)).toBe(true)
    expect(f.record.startsWith(f.directory)).toBe(false)
    expect(existsSync(f.record)).toBe(true)
  })
})

describe("through the plugin's hooks", () => {
  async function hooks(directory = project()) {
    const f = await setup(directory)
    const registered = await guardrail.server({ client, directory, worktree: directory })
    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
    return { ...f, hooks: registered as Record<string, (item: unknown, out: unknown) => Promise<void>> }
  }

  // The old tool.execute.after re-saved the file with a fresh self-hash, which made a rewritten file look valid.
  test("a tool that ran after a rewrite does not write the rewritten file back as trusted", async () => {
    const f = await hooks()
    await f.ctx.mark({ reviewed: true })
    writeFileSync(f.state, '{"reviewed":true}')
    await f.hooks["tool.execute.after"](
      { tool: "read", sessionID: "ses_1", callID: "call_1", args: { filePath: path.join(f.directory, "README.md") } },
      { title: "README.md", output: "# readme", metadata: {} },
    )
    expect(f.onDisk()).toMatchObject({ reviewed: false, last_block: "state.tampered" })
    expect(f.blocks("state.tampered")).toHaveLength(1)
    expect(f.rows().some((row) => String(row.type).startsWith("state_integrity."))).toBe(false)
  })

  test("/ship after a rewrite reads a state that says so, and no review", async () => {
    const f = await hooks()
    await f.ctx.mark({ reviewed: true, review_glm_state: "done" })
    writeFileSync(f.state, '{"reviewed":true,"review_glm_state":"done"}')
    const out = { parts: [{ type: "subtask", prompt: "merge it" }] }
    await f.hooks["command.execute.before"]({ command: "ship", arguments: "", sessionID: "ses_1" }, out)
    expect(out.parts[0]?.prompt).toContain("last block: state.tampered (state differs from its record)")
    expect(out.parts[0]?.prompt).toContain("review state: GLM: pending, Codex: pending")
    expect(out.parts[0]?.prompt).not.toContain("GLM: done")
    expect(f.onDisk().reviewed).toBe(false)
  })

  test("an ordinary /ship reads the state the plugin wrote", async () => {
    const f = await hooks()
    await f.ctx.mark({ reviewed: true, review_glm_state: "done" })
    const out = { parts: [{ type: "subtask", prompt: "merge it" }] }
    await f.hooks["command.execute.before"]({ command: "ship", arguments: "", sessionID: "ses_1" }, out)
    expect(out.parts[0]?.prompt).toContain("review state: GLM: done")
    expect(out.parts[0]?.prompt).toContain("last block: none")
    expect(f.blocks("state.tampered")).toHaveLength(0)
  })
})

describe("two hooks at once", () => {
  // Measured in the real 2.x server (2026-11-29): two chat.params hooks mark in the same millisecond, and
  // `Bun.file(path).text()` there returned the content from before a resolved write of the same path. The read is
  // what reported the plugin's own file as tampered, 6 times in 8 session pairs; through node:fs, 0 in 9.
  test("two marks at the same time keep both changes, and the file matches the record", async () => {
    const f = await setup()
    await Promise.all([f.ctx.mark({ active_task_count: 1 }), f.ctx.mark({ read_count: 5 })])
    expect(await f.ctx.read()).toMatchObject({ active_task_count: 1, read_count: 5 })
    expect(f.blocks("state.tampered")).toHaveLength(0)
    expect(readFileSync(f.record, "utf8")).toContain(sha256(readFileSync(f.state, "utf8")))
  })

  // PAIR: the state and its record are read and written through node:fs in guardrail-integrity.ts; pinned by string,
  // since the Bun calls are what returned stale content in the server.
  test("PAIR: the state and its record do not go through Bun.file or Bun.write", () => {
    // Comments name the calls; the code must not.
    const integrity = readFileSync(fileURLToPath(new URL("./guardrail-integrity.ts", import.meta.url)), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "")
    expect(integrity).not.toContain("Bun.file(")
    expect(integrity).not.toContain("Bun.write(")
    expect(integrity).toContain('readFileSync(file, "utf8")')
  })
})

process.on("exit", () => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})
