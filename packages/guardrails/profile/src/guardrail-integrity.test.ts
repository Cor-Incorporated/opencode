/**
 * opencode#354 (OC-N6): the plugin trusts `.opencode/guardrails/state.json` only while the file is what it last wrote.
 *
 * The shell guards (guardrail-shell.ts, #349, #353) refuse spellings they recognise; a shell cannot be judged from its
 * text with a bounded rule set (#352 lists what they refuse that they need not). So the guarantee is moved to where the
 * question is finite: every write is recorded outside the project, and every read compares the file with the record.
 * A file that is not what the plugin wrote is not trusted, whatever it claims.
 *
 * What this does not guarantee (written down, not hidden, and in packages/guardrails/README.md): a shell that can
 * write the state can also try the record under the XDG state dir, which is plugin-owned for the file tools and the
 * shell guard like the runtime itself; an old pair of both files restores an old state; a write of the same bytes is
 * not a change; two processes that mark at once keep the last write only, as before this change.
 *
 * Run from packages/guardrails: bun test profile/src/guardrail-integrity.test.ts
 */
import { describe, expect, spyOn, test } from "bun:test"
import { createHash } from "node:crypto"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import guardrail from "./guardrail"
import { createContext, type GuardrailContext, type GuardrailInput } from "./guardrail-context"
import { createIntegrity, integrityDir, integrityRecord } from "./guardrail-integrity"
import { shellReadOnly, shellReachesRuntime } from "./guardrail-shell"

const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex")
const dirs: string[] = []
const project = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "guardrail-integrity-"))
  dirs.push(dir)
  return dir
}
const isRoot = typeof process.getuid === "function" && process.getuid() === 0
// seen() と mark() は client を触らない。触ったら例外で落ちる (gate-fires.test.ts と同じ表明)。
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
    const written = readFileSync(f.state)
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
    expect(f.ctx.compact(data)).toContain("review state: GLM: pending")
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

  // A record outlives the project it was made for. A worktree recreated under the same name has the record and no
  // state, and must not be accused of anything; a missing file is already the conservative state.
  test("a removed state file reads as no state and is not reported", async () => {
    const f = await setup()
    await f.ctx.mark({ reviewed: true })
    rmSync(f.state)
    expect(await f.ctx.read()).toEqual({})
    expect(f.blocks("state.tampered")).toHaveLength(0)
    await f.ctx.mark({ read_count: 2 })
    expect(f.onDisk().read_count).toBe(2)
    expect(f.onDisk().last_block).toBeUndefined()
    expect(f.blocks("state.tampered")).toHaveLength(0)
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

  // The session start clears last_block and the edit counts. A tamper found by that very mark must outlive it, or
  // /review and /ship read "last block: none" with the row in the ledger.
  test("a mark that names no block of its own keeps naming the tamper", async () => {
    const f = await setup()
    await f.ctx.mark({ reviewed: true })
    writeFileSync(f.state, '{"reviewed":true}')
    await f.ctx.mark({
      last_block: "",
      last_reason: "",
      reviewed: false,
      factchecked: false,
      edits_since_review: 0,
      edit_count_since_check: 0,
    })
    expect(f.onDisk()).toMatchObject({
      last_block: "state.tampered",
      last_reason: "state differs from its record",
      edits_since_review: 1,
      edit_count_since_check: 1,
    })
    expect(f.blocks("state.tampered")).toHaveLength(1)
    await f.ctx.mark({ last_block: "bash", last_reason: "probe" })
    expect(f.onDisk().last_block).toBe("bash")
  })

  test("what the plugin writes is trusted for as long as nothing else touches it", async () => {
    const f = await setup()
    expect(await f.ctx.read()).toEqual({})
    expect(existsSync(f.state)).toBe(false)
    await f.ctx.mark({ reviewed: true, read_count: 3 })
    await f.ctx.mark({ factchecked: true })
    expect(await f.ctx.read()).toMatchObject({ reviewed: true, factchecked: true, read_count: 3 })
    expect(await f.ctx.read()).not.toHaveProperty("task_pause_until")
    expect(await f.ctx.budget()).toBe(3)
    expect(f.blocks("state.tampered")).toHaveLength(0)
    expect(readFileSync(f.record, "utf8")).toContain(sha256(readFileSync(f.state)))
  })

  // A link at the state name would make a plain write overwrite whatever it points at.
  test("a link planted at the state name is replaced, not followed", async () => {
    const f = await setup()
    await f.ctx.mark({ reviewed: true })
    const victim = path.join(f.directory, "victim.txt")
    writeFileSync(victim, "keep me")
    rmSync(f.state)
    try {
      symlinkSync(victim, f.state)
    } catch (error) {
      // Windows without the symlink privilege: the case cannot be built here.
      console.warn(`symlink not available, case not run: ${(error as Error).message}`)
      return
    }
    const data = await f.ctx.read()
    expect(data.last_block).toBe("state.tampered")
    expect(f.blocks("state.tampered")[0]).toMatchObject({ reason: "state is a symbolic link" })
    expect(readFileSync(victim, "utf8")).toBe("keep me")
    expect(lstatSync(f.state).isFile()).toBe(true)
    expect(f.onDisk()).toMatchObject({ reviewed: false, last_block: "state.tampered" })
  })

  // A hard link made before the macOS seatbelt started is a second name for the state that no path-based deny
  // closes (guardrail-seatbelt.ts): a write through it changes the file under its protected name as well.
  test("a state with a second hard link is not trusted, even while its bytes still match the record", async () => {
    const f = await setup()
    await f.ctx.mark({ reviewed: true })
    expect(await f.ctx.read()).toMatchObject({ reviewed: true })
    linkSync(f.state, path.join(f.directory, "second-name.json"))
    const data = await f.ctx.read()
    expect(data.last_block).toBe("state.tampered")
    expect(f.blocks("state.tampered")[0]).toMatchObject({ reason: "state has 2 hard links" })
    expect(f.onDisk()).toMatchObject({ reviewed: false, last_block: "state.tampered" })
    // the link itself is untouched: the plugin replaced the name it owns, and the link now names the old bytes
    expect(readFileSync(path.join(f.directory, "second-name.json"), "utf8")).toContain('"reviewed": true')
  })

  test("a directory at the state name is replaced", async () => {
    const f = await setup()
    rmSync(f.state, { force: true })
    mkdirSync(f.state)
    expect((await f.ctx.read()).last_block).toBe("state.tampered")
    expect(lstatSync(f.state).isFile()).toBe(true)
    expect(f.onDisk()).toMatchObject({ reviewed: false, last_block: "state.tampered" })
  })

  test("a file larger than the plugin ever writes is not read", async () => {
    const f = await setup()
    writeFileSync(f.state, "x".repeat((16 << 20) + 1))
    expect((await f.ctx.read()).reviewed).toBe(false)
    expect(f.blocks("state.tampered")[0]?.reason).toContain("larger than")
    expect(existsSync(f.state) && lstatSync(f.state).size).toBeLessThan(4096)
  })

  test("the writer never writes more than a reader accepts", async () => {
    const f = await setup()
    expect(() => createIntegrity(f.state, f.directory).write("x".repeat((16 << 20) + 1))).toThrow(/larger than/)
    await expect(f.ctx.mark({ read_files: ["x".repeat((16 << 20) + 1)] })).rejects.toThrow(/larger than/)
    expect(f.blocks("state.tampered")).toHaveLength(0)
  })

  // The row is the audit trail; it is appended before the state is written back, so a heal that fails on disk still
  // leaves it. chmod is a no-op on Windows and root ignores it, where the case cannot be built.
  test("the ledger row is written before the healed state, so a failed heal keeps the evidence", async () => {
    if (process.platform === "win32" || isRoot) return
    const f = await setup()
    await f.ctx.mark({ reviewed: true })
    await f.ctx.mark({ last_block: "bash", last_reason: "probe" }) // the ledger file has to exist: a read-only dir refuses a new one
    writeFileSync(f.state, '{"reviewed":true}')
    // The record dir cannot be written; the runtime dir can, so the lock, the row and the state are written.
    const records = path.dirname(f.record)
    chmodSync(records, 0o500)
    try {
      await expect(f.ctx.read()).rejects.toThrow(/guardrail state could not be written \(EACCES\)/)
    } finally {
      chmodSync(records, 0o700)
    }
    expect(f.blocks("state.tampered")).toHaveLength(1)
    expect(f.blocks("bash")).toHaveLength(1)
    // The next read finds the file still rewritten: it reports again, and now the heal succeeds.
    expect((await f.ctx.read()).reviewed).toBe(false)
    expect(f.blocks("state.tampered")).toHaveLength(2)
    expect(f.onDisk()).toMatchObject({ reviewed: false, last_block: "state.tampered" })
  })

  test("the healed state says so in the summary, and delegation is paused for the stale horizon", async () => {
    const f = await setup()
    await f.ctx.mark({ reviewed: true })
    writeFileSync(f.state, '{"reviewed":true}')
    const data = await f.ctx.read()
    const pause = Date.parse(String(data.task_pause_until)) - Date.now()
    expect(pause).toBeGreaterThan(4 * 60 * 1000)
    expect(pause).toBeLessThanOrEqual(5 * 60 * 1000)
    const summary = f.ctx.compact(data)
    expect(summary).toContain("task delegation: paused until")
    expect(summary).toContain("the state was rewritten outside the plugin")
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

  test("two spellings of one directory (a link) are one project", async () => {
    const real = project()
    const link = path.join(real, "link")
    symlinkSync(real, link, process.platform === "win32" ? "junction" : "dir")
    const throughReal = await setup(real)
    await throughReal.ctx.mark({ reviewed: true })
    const throughLink = await setup(link)
    expect(realpathSync(throughLink.state)).toBe(realpathSync(throughReal.state))
    expect((await throughLink.ctx.read()).reviewed).toBe(true)
    expect(throughLink.blocks("state.tampered")).toHaveLength(0)
  })

  // APFS and NTFS fold case. Where they do not, the two names are two directories and the case cannot be built.
  test("two spellings that differ in case only are one project", async () => {
    const base = project()
    mkdirSync(path.join(base, "Repo"))
    if (!existsSync(path.join(base, "repo"))) return
    const upper = await setup(path.join(base, "Repo"))
    const lower = await setup(path.join(base, "repo"))
    expect(lower.record).toBe(upper.record)
    await upper.ctx.mark({ reviewed: true })
    expect((await lower.ctx.read()).reviewed).toBe(true)
  })

  test("the record is named by the hash of the directory's real path, computed independently here", async () => {
    const f = await setup()
    expect(path.basename(f.record)).toBe(`${sha256(realpathSync.native(f.directory)).slice(0, 32)}.integrity.json`)
    expect(path.dirname(f.record)).toBe(path.join(integrityDir()))
    const nowhere = path.join(tmpdir(), "guardrail-integrity-nowhere")
    expect(path.basename(integrityRecord(nowhere))).toBe(`${sha256(path.resolve(nowhere)).slice(0, 32)}.integrity.json`)
  })

  // POSIX: a backslash is an ordinary character of a file name, so `a\b` and `a/b` are two directories.
  test("a backslash in a directory name does not collide with a separator", async () => {
    if (process.platform === "win32") return
    const base = project()
    mkdirSync(path.join(base, "a\\b"))
    mkdirSync(path.join(base, "a", "b"), { recursive: true })
    expect(integrityRecord(path.join(base, "a\\b"))).not.toBe(integrityRecord(path.join(base, "a", "b")))
  })
})

describe("the record lives outside the project and is plugin-owned", () => {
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

  // Both packaged profiles allow `edit` and `external_directory`, so a record any tool may write is no record.
  test("file tools and the shell guard treat the record like the runtime", async () => {
    const f = await setup()
    await f.ctx.mark({ reviewed: true })
    const sibling = path.join(path.dirname(f.record), "another.integrity.json")
    expect(f.ctx.hidden(f.record)).toBe(true)
    expect(f.ctx.hidden(sibling)).toBe(true)
    expect(f.ctx.runtime(path.dirname(f.record))).toBe(true)
    expect(f.ctx.deny(f.record, "edit")).toBe("guardrail runtime state is plugin-owned")
    expect(f.ctx.deny(sibling, "read")).toBe("guardrail runtime state is plugin-owned")
    expect(f.ctx.hidden(path.join(f.directory, "README.md"))).toBe(false)
    expect(f.ctx.runtime(f.directory)).toBe(false)
    // The shell check the access handler runs: a write naming the record reaches a runtime and is not read-only.
    // Spelled with forward slashes: the guard strips backslashes from a token, so that spelling is the one it
    // can match on every platform.
    const spelled = f.record.replaceAll("\\", "/")
    expect(shellReachesRuntime(f.ctx, `printf '{}' > ${spelled}`, f.directory)).toBe(true)
    expect(shellReadOnly(`printf '{}' > ${spelled}`, null)).toBe(false)
    expect(shellReadOnly(`cat ${spelled}`, null)).toBe(true)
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
    expect(out.parts[0]?.prompt).toContain("review state: GLM: pending")
    expect(out.parts[0]?.prompt).toContain("task delegation: paused until")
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
    expect(out.parts[0]?.prompt).not.toContain("task delegation")
    expect(f.blocks("state.tampered")).toHaveLength(0)
  })

  // The runtime paths in the shell env let an allow-listed interpreter write the state through process.env with no
  // path in the command text, which is all the text guards judge.
  test("the shell env carries the mode and no path", async () => {
    const f = await hooks()
    const out = { env: {} as Record<string, string> }
    await f.hooks["shell.env"]({ cwd: f.directory }, out)
    expect(out.env).toEqual({ OPENCODE_GUARDRAIL_MODE: "enforced" })
  })
})

describe("parallel tasks", () => {
  test("the sixth task is refused and the five stay reserved", async () => {
    const f = await setup()
    for (let i = 0; i < 5; i++) expect(f.ctx.reserveTask(`t${i}`)).toBeUndefined()
    expect(f.ctx.reserveTask("t5")).toBe(
      "parallel task limit reached (5/5); wait for a running task to complete before delegating more",
    )
    expect(f.onDisk()).toMatchObject({ last_block: "task", active_task_count: 5 })
    expect(f.blocks("task")).toHaveLength(1)
  })

  test("two admissions in the same tick cannot both pass on the same count", async () => {
    const f = await setup()
    for (let i = 0; i < 4; i++) f.ctx.reserveTask(`t${i}`)
    const verdicts = [f.ctx.reserveTask("a"), f.ctx.reserveTask("b")]
    expect(verdicts.filter((verdict) => verdict === undefined)).toHaveLength(1)
    expect(f.onDisk().active_task_count).toBe(5)
  })

  test("after a tamper no task is admitted until the pause is over", async () => {
    const f = await setup()
    await f.ctx.mark({ reviewed: true })
    writeFileSync(f.state, '{"reviewed":true,"active_tasks":{}}')
    const refused = f.ctx.reserveTask("x")
    expect(refused).toMatch(
      /^task delegation is paused until .*: the state was rewritten outside the plugin \(state\.tampered\)$/,
    )
    expect(f.onDisk().active_tasks).toEqual({})
    await f.ctx.mark({ task_pause_until: new Date(Date.now() - 1000).toISOString() })
    expect(f.ctx.reserveTask("x")).toBeUndefined()
    expect(f.onDisk().active_task_count).toBe(1)
  })
})

describe("parallel tasks through the hook", () => {
  // The access handler runs reserveTask for a task call and nothing else: a fifth task with four running is admitted
  // and runs, a sixth is refused (2026-11-29, second review of #354: a leftover count after the reservation refused
  // the fifth one it had just reserved).
  test("with four running, the fifth task passes and the sixth is refused, and nothing is reserved twice", async () => {
    const f = await setup()
    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
    const hooks = (await guardrail.server({ client, directory: f.directory, worktree: f.directory })) as Record<
      string,
      (item: unknown, out: unknown) => Promise<void>
    >
    const call = (callID: string) => hooks["tool.execute.before"]({ tool: "task", callID, args: {} }, { args: {} })
    for (const id of ["t1", "t2", "t3", "t4", "t5"]) await expect(call(id)).resolves.toBeUndefined()
    expect(f.onDisk().active_task_count).toBe(5)
    expect(Object.keys(f.onDisk().active_tasks).sort()).toEqual(["t1", "t2", "t3", "t4", "t5"])
    await expect(call("t6")).rejects.toThrow(/parallel task limit reached \(5\/5\)/)
    expect(f.onDisk().active_task_count).toBe(5)
    expect(Object.keys(f.onDisk().active_tasks).sort()).toEqual(["t1", "t2", "t3", "t4", "t5"])
    expect(f.blocks("task")).toHaveLength(1)
  })
})

describe("two writers at once", () => {
  // Measured in the real 2.x server (2026-11-29): two chat.params hooks mark in the same millisecond, and
  // `Bun.file(path).text()` there returned the content from before a resolved write of the same path. The read is
  // what reported the plugin's own file as tampered, 6 times in 8 session pairs; through node:fs, 0 of 9.
  test("two marks at the same time keep both changes, and the file matches the record", async () => {
    const f = await setup()
    await Promise.all([f.ctx.mark({ active_task_count: 1 }), f.ctx.mark({ read_count: 5 })])
    expect(await f.ctx.read()).toMatchObject({ active_task_count: 1, read_count: 5 })
    expect(f.blocks("state.tampered")).toHaveLength(0)
    expect(readFileSync(f.record, "utf8")).toContain(sha256(readFileSync(f.state)))
  })

  test("releasing a lock leaves the next holder's directory intact", async () => {
    const dir = project()
    const state = path.join(dir, "state.json")
    const mutex = `${state}.lock`
    const integrity = createIntegrity(state, dir, dir)
    const fs = await import("node:fs")
    const remove = fs.rmSync
    let acquired = false
    // The next writer can take the lock as soon as the directory is removed.
    const spy = spyOn(fs, "rmSync").mockImplementation((file, options) => {
      remove(file, options)
      if (file !== mutex || acquired) return
      mkdirSync(mutex)
      acquired = true
    })
    try {
      integrity.locked(() => expect(existsSync(mutex)).toBe(true))
      expect(acquired).toBe(true)
      expect(existsSync(mutex)).toBe(true)
    } finally {
      spy.mockRestore()
    }
  })

  // A writer in another process replaces the state, then the record. A reader in between must not report it.
  // Explicit timeout: on a shared CI runner each of the writer's 600 writes costs a lock, two files and two renames.
  test("a writer in another process is never reported by this one", async () => {
    const f = await setup()
    const integrity = createIntegrity(f.state, f.directory)
    const writer = path.join(f.directory, "writer.ts")
    writeFileSync(
      writer,
      `import { createIntegrity } from ${JSON.stringify(fileURLToPath(new URL("./guardrail-integrity.ts", import.meta.url)))}\n` +
        `const [state, project, dir] = process.argv.slice(2)\n` +
        `const integrity = createIntegrity(state, project, dir)\n` +
        `for (let i = 0; i < 600; i++) integrity.write(JSON.stringify({ n: i }) + "\\n")\n`,
    )
    const child = Bun.spawn(["bun", writer, f.state, f.directory, integrityDir()], { stdout: "ignore", stderr: "pipe" })
    let reads = 0
    let reported = 0
    while (child.exitCode === null && reads < 20000) {
      if (integrity.verify().kind === "tampered") reported++
      reads++
      if (reads % 50 === 0) await Bun.sleep(0)
    }
    const code = await child.exited
    expect(code, await new Response(child.stderr).text()).toBe(0)
    expect(reads).toBeGreaterThan(100)
    expect(reported).toBe(0)
    expect(integrity.verify()).toMatchObject({ kind: "trusted", data: { n: 599 } })
  }, 20_000)

  // A writer that does not take the lock (an older plugin, a shell) may sit between its two files. Its state is
  // new for 3 ms while its record is still the old one: exactly the pair a reader must not report. While it runs
  // the caller writes nothing over it and fails closed; it is never reported. A writer that writes both files
  // consistently is indistinguishable from the plugin (README, limits), so nothing is reported afterwards either.
  test("a writer between its two files is never reported, and nothing is written over it", async () => {
    const f = await setup()
    await f.ctx.mark({ reviewed: true })
    const integrity = createIntegrity(f.state, f.directory)
    const rogue = path.join(f.directory, "rogue.ts")
    writeFileSync(
      rogue,
      `import { createHash } from "node:crypto"\n` +
        `import { writeFileSync } from "node:fs"\n` +
        `const [state, record] = process.argv.slice(2)\n` +
        `const sha = (t: string) => createHash("sha256").update(t).digest("hex")\n` +
        `for (let i = 0; i < 1500; i++) {\n` +
        `  const text = JSON.stringify({ n: i }) + "\\n"\n` +
        `  writeFileSync(state, text)\n` +
        `  Bun.sleepSync(3)\n` +
        `  writeFileSync(record, JSON.stringify({ schema: 1, sha256: sha(text) }) + "\\n")\n` +
        `  Bun.sleepSync(1)\n` +
        `}\n`,
    )
    const child = Bun.spawn(["bun", rogue, f.state, integrity.record], { stdout: "ignore", stderr: "pipe" })
    // The first attempt begins once the writer has started, not while its process is still starting.
    const pluginState = readFileSync(f.state, "utf8")
    for (let i = 0; i < 400 && readFileSync(f.state, "utf8") === pluginState; i++) await Bun.sleep(2)
    let refused = 0
    let attempts = 0
    for (let i = 0; i < 12 && child.exitCode === null; i++) {
      const result = await f.ctx.mark({ probe: i }).then(
        () => "written",
        (error: Error) =>
          error instanceof Error && /being written by another process/.test(error.message)
            ? "refused"
            : `other: ${error.message}`,
      )
      attempts++
      if (result === "refused") refused++
      else if (result !== "written") throw new Error(result)
      expect(f.blocks("state.tampered")).toHaveLength(0)
    }
    child.kill()
    await child.exited
    expect(attempts).toBeGreaterThan(2)
    expect(refused).toBeGreaterThan(0)
    expect(f.blocks("state.tampered")).toHaveLength(0)
  })

  test("a lock left by a process that died is cleared, and one that is held is waited for", async () => {
    const f = await setup()
    await f.ctx.mark({ reviewed: true })
    const mutex = `${f.state}.lock`
    const old = new Date(Date.now() - 10_000)
    mkdirSync(mutex)
    utimesSync(mutex, old, old)
    expect((await f.ctx.read()).reviewed).toBe(true)
    expect(existsSync(mutex)).toBe(false)
    mkdirSync(mutex)
    await expect(f.ctx.read()).rejects.toThrow(/being written by another process/)
    expect(existsSync(mutex)).toBe(true)
    rmdirSync(mutex)
    expect((await f.ctx.read()).reviewed).toBe(true)
  })

  // The lock is made in the runtime dir. When that cannot be written, the error is the real one and not "held by
  // another process" (chmod is a no-op on Windows and root ignores it, where the case cannot be built).
  test("a runtime dir that cannot be written fails with the real error, not as a held lock", async () => {
    if (process.platform === "win32" || isRoot) return
    const f = await setup()
    chmodSync(f.runtime, 0o500)
    try {
      await expect(f.ctx.read()).rejects.toThrow(/EACCES/)
    } finally {
      chmodSync(f.runtime, 0o700)
    }
    expect((await f.ctx.read()).reviewed).toBeUndefined()
  })

  test("a directory with content at the state name is not removed: the write fails closed", async () => {
    const f = await setup()
    rmSync(f.state, { force: true })
    mkdirSync(f.state)
    writeFileSync(path.join(f.state, "keep.txt"), "keep")
    await expect(f.ctx.read()).rejects.toThrow()
    expect(readFileSync(path.join(f.state, "keep.txt"), "utf8")).toBe("keep")
    expect(f.blocks("state.tampered")).toHaveLength(1)
  })

  // PAIR: the state and its record are read and written through node:fs in guardrail-integrity.ts; pinned on the code
  // (comments removed), since the Bun calls are what returned stale content in the server.
  test("PAIR: the state and its record do not go through Bun.file or Bun.write", () => {
    const code = readFileSync(fileURLToPath(new URL("./guardrail-integrity.ts", import.meta.url)), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "")
    expect(code).not.toMatch(/\bBun\s*(?:\.|\[\s*["'])\s*(?:file|write)\b/)
    expect(code).toContain("readSync(fd, buffer")
    expect(code).toContain("renameSync(from, to)")
    expect(code.split('{ flag: "wx" }').length).toBe(3) // both temporary files
    // The reader and the writer share one lock; the two replacements are adjacent inside it.
    expect(code).toContain("locked(() => {")
  })
})

process.on("exit", () => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})
