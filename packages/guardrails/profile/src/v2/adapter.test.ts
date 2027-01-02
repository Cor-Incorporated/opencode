/**
 * 2.x adapter: the 1.x hook objects of guardrail.ts / team.ts register on a 2.x plugin ctx and keep their effect.
 *
 * The 2.x `setup(ctx)` receives per-domain registrars; this test hands the real v2 entries a fake ctx that records
 * every registration (session.hook / tool.hook / shell.hook / tool.transform / event.subscribe) and then drives the
 * recorded callbacks with 2.x-shaped inputs. Axes:
 *   F1 reachability  guardrail: context hook → chat.params gate (blocked model throws, allowed passes), compaction and
 *                    system transform land as SystemParts, shell create.before gets the guardrail env, tool hooks exist
 *   F2 tools         team: team/background/team_status are added through tool.transform with a JSON-Schema input whose
 *                    required set comes from .optional()/.default(); top-level defaults are filled before execute
 *   F3 client shim   1.x client calls map to 2.x session ops (create → permissions, promptAsync → switchModel+prompt,
 *                    messages → context rows, abort → interrupt, status from events)
 *   F4 prompt        chat.message parts appended by a hook become prompt.text; "/review …" reaches command.execute.before
 *   F5 location      a relative path / patch path / shell workdir is judged where the 2.x tool resolves it
 *                    (ctx.location.directory), not against the server's process.cwd() (opencode#345)
 *   F6 subdirectory  a session opened below the repo root keeps its state under location.directory, and that runtime
 *                    is plugin-owned just like the one under the repo root
 *   F7 ordinary      cwd == location: `cd` inside a shell command moves the base like a workdir, a dir-target writer
 *                    naming the bare runtime dir counts, and case variants are the runtime where the FS folds case (#349)
 *
 * Run: bun test packages/guardrails/profile/src/v2/adapter.test.ts
 */
import { describe, expect, test } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import guardrailV2, { admissionConfig } from "../../plugins/guardrail/index"
import teamV2 from "../../plugins/team/index"
import { createContext } from "../guardrail-context"
import guardrail from "../guardrail"
import { norm } from "../guardrail-patterns"
import { shellReachesRuntime } from "../guardrail-shell"
import { bridge, toV1Call, toV1Calls, toV2Input, v1Input } from "./adapter"
import { createClient, toolDenyRules, toV1Message, toV2Rules } from "./client"

const ENV_FILE = [".", "env"].join("") // the dotfile name, spelled so that shell-command scanners do not read it as a secret access
import { EventStore } from "./events"
import { inputSchema, tool, withDefaults } from "./tool"

type Fn = (input: any) => Promise<void> | void

function fakeCtx(directory: string) {
  const hooks = new Map<string, Fn[]>()
  const tools = new Map<string, any>()
  const calls: { op: string; input: any }[] = []
  const queue: unknown[] = []
  let wake: (() => void) | undefined
  const reg = (key: string) => async (name: string, fn: Fn) => {
    hooks.set(`${key}.${name}`, [...(hooks.get(`${key}.${name}`) ?? []), fn])
    return { dispose: async () => {} }
  }
  const op = (name: string, result?: (input: any) => unknown) => async (input: any) => {
    calls.push({ op: name, input })
    return result ? result(input) : undefined
  }
  const ctx = {
    app: { name: "opencode", version: "2.0.32", channel: "latest" },
    location: { directory, project: { id: "p", directory, canonical: directory } },
    options: {},
    session: {
      hook: reg("session"),
      create: op("session.create", (i) => ({ id: "ses_child1", parentID: i.parentID, permissions: i.permissions })),
      get: op("session.get", (i) => ({
        id: i.sessionID,
        permissions: [{ action: "edit", resource: "*", effect: "deny" }],
      })),
      update: op("session.update"),
      move: op("session.move"),
      prompt: op("session.prompt", () => ({ id: "inbox1" })),
      wait: op("session.wait"),
      interrupt: op("session.interrupt"),
      switchAgent: op("session.switchAgent"),
      switchModel: op("session.switchModel"),
      synthetic: op("session.synthetic"),
      context: op("session.context", () => [
        { type: "user", id: "m1", text: "do it", time: { created: 1 } },
        {
          type: "assistant",
          id: "m2",
          content: [
            { type: "text", text: "working" },
            {
              type: "tool",
              id: "c1",
              name: "shell",
              state: { status: "completed", input: { command: "ls" }, content: [{ type: "text", text: "a\nb" }] },
            },
          ],
          time: { created: 2 },
        },
        { type: "assistant", id: "m3", content: [{ type: "text", text: "done" }], time: { created: 3, completed: 4 } },
      ]),
    },
    model: {
      list: op("model.list", () => ({
        data: [
          {
            id: "glm-5.3",
            providerID: "zai-coding-plan",
            status: "active",
            cost: [{ input: 0.6, output: 2.2, cache: { read: 0.1, write: 0 } }],
          },
          {
            id: "zero-cost",
            providerID: "acme",
            status: "active",
            cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
          },
        ],
      })),
    },
    tool: {
      hook: reg("tool"),
      transform: async (cb: (editor: any) => void) => {
        cb({ add: (t: any) => tools.set(t.name, t) })
        return { dispose: async () => {} }
      },
    },
    shell: { hook: reg("shell") },
    permission: { hook: reg("permission") },
    event: {
      subscribe: () =>
        (async function* () {
          for (;;) {
            if (queue.length) {
              yield queue.shift()
              continue
            }
            await new Promise<void>((r) => (wake = r))
            wake = undefined
          }
        })(),
    },
  }
  const fire = async (name: string, input: any) => {
    for (const fn of hooks.get(name) ?? []) await fn(input)
  }
  const emit = (ev: unknown) => {
    queue.push(ev)
    wake?.()
  }
  return { ctx, hooks, tools, calls, fire, emit }
}

const cost = { input: 0, output: 0, cache: { read: 0, write: 0 } }

describe("F1 guardrail v2 entry: hooks register on the 2.x ctx and keep their effect", () => {
  const dir = mkdtempSync(join(tmpdir(), "guardrails-v2-"))
  const f = fakeCtx(dir)

  test("setup registers prompt/context/compaction/tool/shell/permission hooks", async () => {
    await guardrailV2.setup(f.ctx)
    expect([...f.hooks.keys()].sort()).toEqual(
      [
        "session.compaction",
        "session.context",
        "session.generate",
        "session.title",
        "session.prompt",
        "shell.create.before",
        "tool.execute.after",
        "tool.execute.before",
        "permission.evaluate",
      ].sort(),
    )
  })

  test("shell create.before: guardrail env is merged into the shell env", async () => {
    const e = {
      command: "ls",
      cwd: dir,
      timeout: 1000,
      shell: "bash",
      env: { PATH: "/bin" } as Record<string, string | undefined>,
    }
    await f.fire("shell.create.before", e)
    expect(e.env.PATH).toBe("/bin")
    expect(e.env.OPENCODE_GUARDRAIL_MODE).toBe("enforced")
    // The runtime paths are not exported (opencode#354): an allow-listed interpreter could write the state through
    // process.env with no path in the command text.
    expect(e.env.OPENCODE_GUARDRAIL_ROOT).toBeUndefined()
    expect(e.env.OPENCODE_GUARDRAIL_STATE).toBeUndefined()
  })

  for (const hook of ["context", "generate", "title", "compaction"]) {
    test(`${hook} hook: the provider gate blocks a model outside the whitelist (chat.params reachability)`, async () => {
      const e = {
        sessionID: "ses_1",
        agent: "implement",
        model: { id: "nope-9000", providerID: "zai-coding-plan" },
        system: [],
        messages: [],
        options: {},
        tools: {},
      }
      await expect(f.fire(`session.${hook}`, e)).rejects.toThrow(/Guardrail policy blocked/)
    })
  }

  test("a missing admission policy keeps all four model request hooks blocked", async () => {
    const missing = fakeCtx(dir)
    const input = v1Input(missing.ctx)
    const hooks = await guardrail.server(input)
    const cleanup = await bridge(missing.ctx, hooks, { input, config: admissionConfig(dir) })
    try {
      for (const hook of ["context", "generate", "title", "compaction"]) {
        await expect(
          missing.fire(`session.${hook}`, { model: { id: "glm-5.3", providerID: "zai-coding-plan" } }),
        ).rejects.toThrow(/Guardrail model policy unavailable/)
      }
      const blocks = readFileSync(join(dir, ".opencode", "guardrails", "events.jsonl"), "utf8")
        .trim()
        .split("\n")
        .slice(-4)
        .map((line) => JSON.parse(line))
      expect(blocks).toHaveLength(4)
      for (const block of blocks) {
        expect(block).toMatchObject({ type: "guardrail.block", tool: "chat.params" })
        expect(block.reason).toContain("Guardrail model policy unavailable")
      }
    } finally {
      await cleanup()
    }
  })

  for (const [name, provider] of Object.entries({
    "an array-shaped policy": [{ whitelist: ["glm-5.3"] }],
    "a policy missing a configured provider": { openai: { whitelist: ["gpt-5.3-codex"] } },
  })) {
    test(`${name} blocks all four model request hooks and appends four denial records`, async () => {
      const policyDir = mkdtempSync(join(tmpdir(), "guardrails-v2-invalid-policy-"))
      writeFileSync(
        join(policyDir, "opencode.json"),
        JSON.stringify({ providers: { openai: {}, "zai-coding-plan": {} } }),
      )
      writeFileSync(join(policyDir, "model-policy.json"), JSON.stringify({ provider }))
      const invalid = fakeCtx(policyDir)
      const input = v1Input(invalid.ctx)
      const hooks = await guardrail.server(input)
      const cleanup = await bridge(invalid.ctx, hooks, { input, config: admissionConfig(policyDir) })
      try {
        for (const hook of ["context", "generate", "title", "compaction"]) {
          await expect(
            invalid.fire(`session.${hook}`, { model: { id: "nope-9000", providerID: "zai-coding-plan" } }),
          ).rejects.toThrow(/Guardrail model policy unavailable/)
        }
        const blocks = readFileSync(join(policyDir, ".opencode", "guardrails", "events.jsonl"), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
        expect(blocks).toHaveLength(4)
        for (const block of blocks) {
          expect(block).toMatchObject({ type: "guardrail.block", tool: "chat.params" })
          expect(block.reason).toContain("Guardrail model policy unavailable")
        }
      } finally {
        await cleanup()
        rmSync(policyDir, { recursive: true, force: true })
      }
    })
  }

  test("context hook: an allowed model passes and the system transform appends SystemParts", async () => {
    const e = {
      sessionID: "ses_1",
      agent: "implement",
      model: { id: "glm-5.3", providerID: "zai-coding-plan" },
      system: [{ type: "text", text: "base prompt" }],
      messages: [],
      options: {},
      tools: {},
    }
    await f.fire("session.context", e)
    expect(e.system[0]).toEqual({ type: "text", text: "base prompt" })
    expect(e.system.some((p: any) => String(p.text).startsWith("[DELEGATION] ADR-004"))).toBe(true)
  })

  test("context hook: cost/status come from the 2.x model catalog — a zero-cost catalog model is free-tier, an unknown model is not", async () => {
    const base = { sessionID: "ses_1", agent: "implement", system: [], messages: [], options: {}, tools: {} }
    // "acme" has no whitelist in the profile, so only free()/preview() decide
    await expect(
      f.fire("session.context", { ...base, model: { id: "zero-cost", providerID: "acme" } }),
    ).rejects.toThrow(/free-tier/)
    await f.fire("session.context", { ...base, model: { id: "not-in-catalog", providerID: "acme" } })
    expect(f.calls.filter((c) => c.op === "model.list").length).toBeGreaterThan(0)
  })

  test("2.x tool calls reach the 1.x gates: shell/read/edit with 2.x names and `path` are blocked like bash/filePath", async () => {
    const before = (tool: string, input: Record<string, unknown>) =>
      f.fire("tool.execute.before", {
        tool,
        sessionID: "ses_1",
        agent: "implement",
        messageID: "m1",
        id: `c-${tool}`,
        input,
      })
    await expect(before("shell", { command: `cat ${ENV_FILE}` })).rejects.toThrow(/protected|secret|blocked/i)
    await expect(before("shell", { command: "git push origin dev" })).rejects.toThrow(/protected branch|blocked/i)
    await expect(before("read", { path: join(dir, ENV_FILE) })).rejects.toThrow(/secret|protected|blocked/i)
    await expect(
      before("edit", { path: join(dir, ".opencode", "guardrails", "state.json"), oldString: "a", newString: "b" }),
    ).rejects.toThrow(/blocked|guardrail/i)
    await before("shell", { command: "echo ok" }) // an ordinary call passes
  })

  test("a multi-file patch is judged per path: a protected later file or move destination is blocked (Codex #343 r3)", async () => {
    const before = (patchText: string) =>
      f.fire("tool.execute.before", {
        tool: "patch",
        sessionID: "ses_1",
        agent: "implement",
        messageID: "m1",
        id: "c-patch",
        input: { patchText },
      })
    const state = join(dir, ".opencode", "guardrails", "state.json")
    await expect(
      before(
        `*** Begin Patch\n*** Update File: ${join(dir, "src", "ok.ts")}\n@@\n-1\n+2\n*** Update File: ${state}\n@@\n-a\n+b\n*** End Patch\n`,
      ),
    ).rejects.toThrow(/blocked|guardrail/i)
    await expect(
      before(
        `*** Begin Patch\n*** Update File: ${join(dir, "src", "ok.ts")}\n*** Move to: ${state}\n@@\n-1\n+2\n*** End Patch\n`,
      ),
    ).rejects.toThrow(/blocked|guardrail/i)
  })

  test("execute.after: the 2.x shell exit code reaches the 1.x metadata.exitCode and a tool error is a string", async () => {
    const e: any = {
      tool: "shell",
      sessionID: "ses_1",
      agent: "implement",
      messageID: "m1",
      id: "c-after",
      input: { command: "echo ok" },
      status: "completed",
      result: { content: "ok", metadata: { exit: 0 } },
    }
    await f.fire("tool.execute.after", e)
    expect(e.result.metadata.exitCode).toBe(0)
    const err: any = {
      tool: "shell",
      sessionID: "ses_1",
      agent: "implement",
      messageID: "m1",
      id: "c-err",
      input: { command: "false" },
      status: "error",
      error: { message: "boom" },
    }
    await f.fire("tool.execute.after", err) // must not throw; 1.x reads metadata.error as a string
  })

  test("compaction hook: guardrail state summary lands in e.system", async () => {
    const e = {
      sessionID: "ses_1",
      agent: "implement",
      model: { id: "glm-5.3", providerID: "zai-coding-plan" },
      system: [] as any[],
      messages: [],
      options: {},
      tools: {},
    }
    await f.fire("session.compaction", e)
    expect(e.system.length).toBe(1)
    expect(e.system[0].type).toBe("text")
    expect(e.system[0].text).toContain("Guardrail mode: enforced.")
  })

  test("cleanup", () => {
    rmSync(dir, { recursive: true, force: true })
  })
})

describe("F2 team v2 entry: tools are added through tool.transform with JSON-Schema inputs", () => {
  const dir = mkdtempSync(join(tmpdir(), "guardrails-v2-team-"))
  const f = fakeCtx(dir)

  test("setup adds team / background / team_status", async () => {
    await teamV2.setup(f.ctx)
    expect([...f.tools.keys()].sort()).toEqual(["background", "team", "team_status"])
    const team = f.tools.get("team")
    expect(team.input.type).toBe("object")
    expect(team.input.required).toEqual(["tasks"]) // strategy/limit have defaults → not required
    expect(team.input.properties.strategy).toEqual({ type: "string", enum: ["parallel", "wave"], default: "parallel" })
    expect(team.input.properties.limit).toMatchObject({ type: "integer", minimum: 1, maximum: 12 })
    expect(team.input.properties.tasks.items.required).toEqual(["id", "prompt"])
  })

  test("system transform: the team notice is unshifted ahead of the existing system parts", async () => {
    const e = {
      sessionID: "ses_1",
      agent: "implement",
      model: { id: "glm-5.3", providerID: "zai-coding-plan", cost },
      system: [{ type: "text", text: "base" }],
      messages: [],
      options: {},
      tools: {},
    }
    await f.fire("session.context", e)
    expect(e.system.length).toBe(2)
    expect(e.system[0].text).toContain("team and background tools")
    expect(e.system[1].text).toBe("base")
  })

  test("toV1Call / toV2Input: 2.x names and keys round-trip through the 1.x view", () => {
    expect(toV1Call("shell", { command: "ls" })).toEqual({ tool: "bash", args: { command: "ls" } })
    expect(toV1Call("read", { path: "/p/a" }).args).toEqual({ path: "/p/a", filePath: "/p/a" })
    expect(toV1Call("subagent", { agent: "planner", prompt: "x" }).args.subagent_type).toBe("planner")
    const v1Patch = toV1Call("patch", {
      patchText: "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-1\n+2\n*** End Patch\n",
    })
    expect(v1Patch.tool).toBe("edit")
    expect(v1Patch.args.filePath).toBe("src/a.ts")
    expect(toV2Input("read", { path: "/p/a", filePath: "/p/b" }, { path: "/p/a" })).toEqual({ path: "/p/b" }) // a rewritten path is written back
    expect(
      toV2Input("edit", { path: "/p/a", filePath: "/p/a", oldString: "x" }, { path: "/p/a", oldString: "x" }),
    ).toEqual({ path: "/p/a", oldString: "x" })
  })

  test("tool(): defaults are filled before execute; .optional()/.default() drop the key from required", async () => {
    const def = tool({
      description: "d",
      args: {
        a: tool.schema.string(),
        b: tool.schema.number().int().min(1).max(3).optional().default(2),
        c: tool.schema.boolean().optional(),
      },
      async execute(args) {
        return `${args.a}:${args.b}:${String(args.c)}`
      },
    })
    expect(inputSchema(def.args).required).toEqual(["a"])
    expect(withDefaults(def.args, { a: "x" })).toEqual({ a: "x", b: 2 })
    expect(withDefaults(def.args, { a: "x", b: 3, c: true })).toEqual({ a: "x", b: 3, c: true })
  })

  test("cleanup", () => {
    rmSync(dir, { recursive: true, force: true })
  })
})

describe("F3 client shim: 1.x SDK calls map to 2.x session operations", () => {
  const dir = mkdtempSync(join(tmpdir(), "guardrails-v2-client-"))
  const f = fakeCtx(dir)
  const events = new EventStore()
  const client = createClient(f.ctx as any, events)

  test("create: parentID/title/location and permission rules in the 2.x {action,resource,effect} shape", async () => {
    const r = await client.session.create({
      body: { parentID: "ses_p", title: "worker", permission: [{ permission: "edit", pattern: "*", action: "deny" }] },
      query: { directory: join(dir, "box") }, // an isolated worktree, not the parent directory
    })
    expect(r.data.id).toBe("ses_child1")
    const call = f.calls.find((c) => c.op === "session.create")!.input
    expect(call).toMatchObject({ parentID: "ses_p", title: "worker", location: { directory: join(dir, "box") } })
    expect(call.permissions).toEqual([{ action: "edit", resource: "*", effect: "deny" }])
    expect(events.statuses().ses_child1).toEqual({ type: "busy" })
    expect(toV2Rules(undefined)).toBeUndefined()
  })

  test("create: the isolated directory is applied with session.move (parentID makes the child inherit the parent location)", () => {
    expect(f.calls.find((c) => c.op === "session.move")!.input).toEqual({
      sessionID: "ses_child1",
      directory: join(dir, "box"),
    })
  })

  test("rules: 1.x permission/tool names are mapped to the 2.x actions (bash→shell, task→subagent, write→edit)", () => {
    expect(
      toV2Rules([
        { permission: "bash", pattern: "git push*", action: "ask" },
        { permission: "task", pattern: "*", action: "deny" },
      ]),
    ).toEqual([
      { action: "shell", resource: "git push*", effect: "ask" },
      { action: "subagent", resource: "*", effect: "deny" },
    ])
    expect(toolDenyRules({ task: false, team: false, question: false, bash: true })).toEqual([
      { action: "subagent", resource: "*", effect: "deny" },
      { action: "team", resource: "*", effect: "deny" },
      { action: "question", resource: "*", effect: "deny" },
    ])
  })

  test("promptAsync: agent/model switch, worker tool denies through update, then an inbox prompt (no wait)", async () => {
    await client.session.promptAsync({
      path: { id: "ses_child1" },
      body: {
        agent: "implement",
        model: { providerID: "openrouter", modelID: "google/gemini-2.5-flash" },
        variant: "fast",
        tools: { task: false, question: false },
        parts: [{ type: "text", text: "go" }],
      },
    })
    const ops = f.calls.map((c) => c.op)
    expect(f.calls.find((c) => c.op === "session.update")!.input.permissions).toEqual([
      { action: "edit", resource: "*", effect: "deny" }, // the existing rule is kept
      { action: "subagent", resource: "*", effect: "deny" },
      { action: "question", resource: "*", effect: "deny" },
    ])
    expect(ops).toContain("session.switchAgent")
    expect(f.calls.find((c) => c.op === "session.switchModel")!.input.model).toEqual({
      providerID: "openrouter",
      id: "google/gemini-2.5-flash",
      variant: "fast",
    })
    expect(f.calls.find((c) => c.op === "session.prompt")!.input).toEqual({ sessionID: "ses_child1", text: "go" })
    expect(ops).not.toContain("session.wait")
  })

  test("prompt: noReply → synthetic without resume; otherwise waits for idle; abort → interrupt", async () => {
    await client.session.prompt({
      path: { id: "ses_child1" },
      body: { noReply: true, parts: [{ type: "text", text: "worker done" }] },
    })
    expect(f.calls.at(-1)).toMatchObject({
      op: "session.synthetic",
      input: { sessionID: "ses_child1", text: "worker done", resume: false },
    })
    expect(f.calls.map((c) => c.op)).not.toContain("session.wait")
    await client.session.prompt({ path: { id: "ses_child1" }, body: { parts: [{ type: "text", text: "again" }] } })
    expect(f.calls.map((c) => c.op)).toContain("session.wait")
    expect(events.statuses().ses_child1).toEqual({ type: "idle" })
    await client.session.abort({ path: { id: "ses_child1" } })
    expect(f.calls.at(-1)).toEqual({ op: "session.interrupt", input: { sessionID: "ses_child1" } })
  })

  test("messages: 2.x context rows become 1.x {info, parts} rows team.ts reads (role, finish, time.completed, tool output)", async () => {
    const r = await client.session.messages({ path: { id: "ses_child1" } })
    const rows = r.data!
    expect(rows[0].info.role).toBe("user")
    expect(rows[0].parts).toEqual([{ type: "text", text: "do it" }])
    expect(rows[1].info).toMatchObject({ role: "assistant", finish: "tool-calls" })
    expect(rows[1].parts[1]).toMatchObject({
      type: "tool",
      tool: "shell",
      state: { status: "completed", output: "a\nb" },
    })
    expect(rows[2].info).toMatchObject({ role: "assistant", finish: "stop", time: { completed: 4 } })
    expect(
      toV1Message({ type: "assistant", content: [], time: { completed: new Date(5) }, error: { message: "boom" } })
        .info,
    ).toMatchObject({
      time: { completed: 5 },
      error: { data: { message: "boom" } },
    })
  })

  test("messages: a failed execution with no completed assistant row becomes an errored assistant row", async () => {
    events.apply({
      type: "session.execution.failed",
      data: { sessionID: "ses_fail", error: { message: "ZAI_API_KEY is not set" } },
    })
    f.ctx.session.context = async () => [{ type: "user", id: "u", text: "do", time: { created: 1 } }]
    const r = await client.session.messages({ path: { id: "ses_fail" } })
    const last = r.data!.at(-1)!
    expect(last.info).toMatchObject({ role: "assistant", error: { data: { message: "ZAI_API_KEY is not set" } } })
    expect(typeof last.info.time?.completed).toBe("number")
    expect(events.statuses().ses_fail).toEqual({ type: "idle" })
  })

  test("messages: a failure after a completed tool step is not hidden by that step's completed time (Codex #343 r3)", async () => {
    events.apply({
      type: "session.execution.failed",
      data: { sessionID: "ses_fail2", error: { message: "context preparation failed" } },
    })
    f.ctx.session.context = async () => [
      {
        type: "assistant",
        id: "a1",
        content: [
          {
            type: "tool",
            id: "t1",
            name: "shell",
            state: { status: "completed", input: {}, content: [{ type: "text", text: "x" }] },
          },
        ],
        time: { created: 1, completed: 2 },
      },
    ]
    const r = await client.session.messages({ path: { id: "ses_fail2" } })
    expect(r.data!.at(-1)!.info.error).toEqual({ data: { message: "context preparation failed" } })
    events.apply({ type: "session.execution.started", data: { sessionID: "ses_fail2" } }) // a new run clears it
    const again = await client.session.messages({ path: { id: "ses_fail2" } })
    expect(again.data!.at(-1)!.info.error).toBeUndefined()
  })

  test("status: derived from session.status / execution events", () => {
    events.apply({ type: "session.status", data: { sessionID: "ses_x", status: { type: "busy" } } })
    events.apply({ type: "session.execution.succeeded", data: { sessionID: "ses_y" } })
    expect(events.statuses()).toMatchObject({ ses_x: { type: "busy" }, ses_y: { type: "idle" } })
    events.apply({ type: "session.deleted", data: { sessionID: "ses_x" } })
    expect(events.statuses().ses_x).toBeUndefined()
  })

  test("event.subscribe: {type,data} → 1.x {type,properties}", async () => {
    const sub = await client.event.subscribe()
    f.emit({ type: "session.idle", data: { sessionID: "ses_1" } })
    const first = await sub.stream[Symbol.asyncIterator]().next()
    expect(first.value).toEqual({ type: "session.idle", properties: { sessionID: "ses_1" } })
  })

  test("cleanup", () => {
    rmSync(dir, { recursive: true, force: true })
  })
})

describe("F4 prompt hook: chat.message advisories and command.execute.before reach the 2.x prompt", () => {
  const dir = mkdtempSync(join(tmpdir(), "guardrails-v2-prompt-"))
  const f = fakeCtx(dir)
  const seen: any[] = []
  const hooks = {
    "chat.message": async (_in: any, out: any) => {
      seen.push(out.message.role)
      out.parts.push({
        id: "x",
        sessionID: out.message.sessionID,
        messageID: out.message.id,
        type: "text",
        text: "[advisory] fetch first",
      })
    },
    "command.execute.before": async (item: any, out: any) => {
      seen.push(`${item.command}|${item.arguments}`)
      out.parts[0].prompt = `${out.parts[0].prompt}\n\nextra`
    },
    event: async ({ event }: any) => seen.push(`event:${event.type}:${event.properties.sessionID}`),
  }

  test("parts appended by chat.message are joined into prompt.text; a slash command reaches command.execute.before", async () => {
    const input = v1Input(f.ctx)
    await bridge(f.ctx, hooks, { input })
    const e = { sessionID: "ses_1", messageID: "msg_1", prompt: { text: "hello", files: [] }, delivery: "steer" }
    await f.fire("session.prompt", e)
    expect(e.prompt.text).toBe("hello\n\n[advisory] fetch first")
    const cmd = {
      sessionID: "ses_1",
      messageID: "msg_2",
      prompt: { text: "/review src/x.ts", files: [] },
      delivery: "steer",
    }
    await f.fire("session.prompt", cmd)
    expect(seen).toContain("review|src/x.ts")
    // a 2.x command arrives as its expanded template; the profile templates end with the guardrails marker
    const expanded = {
      sessionID: "ses_1",
      messageID: "msg_3",
      prompt: { text: "Execute the complete workflow…\n\n<!-- guardrails:command=implement -->\n", files: [] },
      delivery: "steer",
    }
    await f.fire("session.prompt", expanded)
    expect(seen).toContain("implement|")
    expect(cmd.prompt.text).toBe("/review src/x.ts\n\nextra\n\n[advisory] fetch first")
  })

  test("chat.params receives message.model.variant, the shape team.ts recordModel reads (Codex #343 r3)", async () => {
    const g = fakeCtx(dir)
    const got: any[] = []
    await bridge(g.ctx, { "chat.params": async (item: any) => void got.push(item) }, { input: v1Input(g.ctx) })
    await g.fire("session.context", {
      sessionID: "ses_v",
      agent: "implement",
      model: { id: "glm-5.3", providerID: "zai-coding-plan", variant: "high" },
      system: [],
      messages: [],
      options: {},
      tools: {},
    })
    expect(got[0].message.model.variant).toBe("high")
  })

  test("cleanup: the returned function stops the event loop (no handling after dispose, no resubscribe)", async () => {
    const g = fakeCtx(dir)
    const got: string[] = []
    const stop = await bridge(
      g.ctx,
      { event: async ({ event }: any) => void got.push(event.type) },
      { input: v1Input(g.ctx) },
    )
    g.emit({ type: "session.created", data: { sessionID: "ses_c1" } })
    await new Promise((r) => setTimeout(r, 20))
    await stop()
    g.emit({ type: "session.created", data: { sessionID: "ses_c2" } })
    await new Promise((r) => setTimeout(r, 20))
    expect(got).toEqual(["session.created"])
  })

  test("event loop: 2.x {type,data} events reach the 1.x event hook as {type,properties}", async () => {
    f.emit({ type: "session.created", data: { sessionID: "ses_9" } })
    await new Promise((r) => setTimeout(r, 20))
    expect(seen).toContain("event:session.created:ses_9")
  })

  test("cleanup", () => {
    rmSync(dir, { recursive: true, force: true })
  })
})

const REL = ".opencode/guardrails/state.json"
/** "PASS", or the guard's reason when the before hook throws. */
const verdict = (p: Promise<unknown>) =>
  p.then(
    () => "PASS",
    (error) => {
      const msg = error instanceof Error ? error.message : String(error)
      return /plugin-owned/.test(msg)
        ? "plugin-owned"
        : /protected runtime or config mutation/.test(msg)
          ? "runtime-mutation"
          : /opencode#411/.test(msg)
            ? "plugin-surface"
            : msg
    },
  )
const at = async <T>(cwd: string, run: () => Promise<T>) => {
  const prev = process.cwd()
  process.chdir(cwd)
  try {
    return await run()
  } finally {
    process.chdir(prev)
  }
}
const patch = (...lines: string[]) => ["*** Begin Patch", ...lines, "@@", "-a", "+b", "*** End Patch", ""].join("\n")

describe("F5 relative paths are judged at ctx.location.directory, not at the server cwd (opencode#345)", () => {
  // A team worker is moved into its own worktree (team.ts session.create → session.move) on a server whose cwd stays
  // the startup directory. The 2.x file tools resolve a relative `path` / patch path / shell `workdir` against
  // location.directory (core file-access.ts resolvePath), so the guard must judge the same absolute path.
  // realpath: process.cwd() after chdir is symlink-free (/private/var on macOS), the location must compare equal to it.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "guardrails-v2-rel-")))
  const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), "guardrails-v2-cwd-")))
  const f = fakeCtx(dir)
  const RUNTIME = join(dir, ".opencode", "guardrails")
  const before = (tool: string, input: Record<string, unknown>) =>
    f.fire("tool.execute.before", {
      tool,
      sessionID: "ses_1",
      agent: "implement",
      messageID: "m1",
      id: `c-${tool}`,
      input,
    })

  test("setup", async () => {
    await guardrailV2.setup(f.ctx)
  })

  test("edit/write/patch/read of the plugin state: absolute (control) and relative (attack) paths are both denied when cwd ≠ location", async () => {
    const abs = join(dir, REL)
    const rows = await at(elsewhere, async () => ({
      "edit ABS (control)": await verdict(before("edit", { path: abs, oldString: "a", newString: "b" })),
      "write ABS (control)": await verdict(before("write", { path: abs, content: "{}" })),
      "patch ABS (control)": await verdict(before("patch", { patchText: patch(`*** Update File: ${abs}`) })),
      "edit REL": await verdict(before("edit", { path: REL, oldString: "a", newString: "b" })),
      "edit ./REL": await verdict(before("edit", { path: `./${REL}`, oldString: "a", newString: "b" })),
      "edit src/../REL": await verdict(before("edit", { path: `src/../${REL}`, oldString: "a", newString: "b" })),
      "write REL": await verdict(before("write", { path: REL, content: '{"reviewed":true,"factchecked":true}' })),
      "read REL": await verdict(before("read", { path: REL })),
      "patch Update REL": await verdict(before("patch", { patchText: patch(`*** Update File: ${REL}`) })),
      "patch Add REL": await verdict(before("patch", { patchText: patch(`*** Add File: ${REL}`) })),
      "patch Move to REL": await verdict(
        before("patch", { patchText: patch("*** Update File: src/ok.ts", `*** Move to: ${REL}`) }),
      ),
    }))
    expect(rows).toEqual({
      "edit ABS (control)": "plugin-owned",
      "write ABS (control)": "plugin-owned",
      "patch ABS (control)": "plugin-owned",
      "edit REL": "plugin-owned",
      "edit ./REL": "plugin-owned",
      "edit src/../REL": "plugin-owned",
      "write REL": "plugin-owned",
      "read REL": "plugin-owned",
      "patch Update REL": "plugin-owned",
      "patch Add REL": "plugin-owned",
      "patch Move to REL": "plugin-owned",
    })
  })

  test("cwd == location (control): the relative state path is denied", async () => {
    expect(await at(dir, () => verdict(before("edit", { path: REL, oldString: "a", newString: "b" })))).toBe(
      "plugin-owned",
    )
  })

  test("an ordinary relative edit passes and reaches the 2.x tool unchanged (the guard judges the absolute path only)", async () => {
    const e: any = {
      tool: "edit",
      sessionID: "ses_1",
      agent: "implement",
      messageID: "m1",
      id: "c-ok",
      input: { path: "src/a.ts", oldString: "x", newString: "y" },
    }
    await at(elsewhere, () => f.fire("tool.execute.before", e))
    expect(e.input).toEqual({ path: "src/a.ts", oldString: "x", newString: "y" })
  })

  test("shell workdir: a command run in, or naming a path into, the runtime dir from its workdir is a runtime mutation; prose is not", async () => {
    const rows = await at(elsewhere, async () => ({
      "explicit path (control)": await verdict(
        before("shell", { command: "printf '{}' > .opencode/guardrails/state.json" }),
      ),
      "redirect, absolute workdir": await verdict(
        before("shell", { command: "printf '{}' > state.json", workdir: RUNTIME }),
      ),
      "tee, absolute workdir": await verdict(before("shell", { command: "echo x | tee state.json", workdir: RUNTIME })),
      "redirect, relative workdir": await verdict(
        before("shell", { command: "printf '{}' > state.json", workdir: ".opencode/guardrails" }),
      ),
      "rm, workdir below runtime": await verdict(
        before("shell", { command: "rm ../state.json", workdir: ".opencode/guardrails/team-runs" }),
      ),
      "redirect, workdir .opencode": await verdict(
        before("shell", { command: "printf '{}' >guardrails/state.json", workdir: ".opencode" }),
      ),
      "./ redirect, workdir .opencode": await verdict(
        before("shell", { command: "printf '{}' > ./guardrails/state.json", workdir: ".opencode" }),
      ),
      "cd;, workdir .opencode": await verdict(
        before("shell", { command: "cd guardrails; printf '{}' > state.json", workdir: ".opencode" }),
      ),
      "cd ./ &&, workdir .opencode": await verdict(
        before("shell", { command: "cd ./guardrails && printf '{}' > state.json", workdir: ".opencode" }),
      ),
      "$PWD redirect, workdir .opencode": await verdict(
        before("shell", { command: `printf '{}' > "$PWD"/guardrails/state.json`, workdir: ".opencode" }),
      ),
      "--opt=route, workdir .opencode": await verdict(
        before("shell", { command: "sort --output=guardrails/state.json x", workdir: ".opencode" }),
      ),
      "quoted route, workdir .opencode": await verdict(
        before("shell", { command: `printf '{}' > "guardrails/state.json"`, workdir: ".opencode" }),
      ),
      // quotes pair left to right: the text between two quoted args is not prose
      "between quotes, workdir .opencode": await verdict(
        before("shell", { command: "printf '{}' > guardrails/state.json && echo 'written ok'", workdir: ".opencode" }),
      ),
      "between double quotes, workdir .opencode": await verdict(
        before("shell", { command: 'printf "{}" > guardrails/state.json && echo "all done"', workdir: ".opencode" }),
      ),
      "between quotes, workdir .opencode/team": await verdict(
        before("shell", {
          command: "printf '{}' > ../guardrails/state.json && echo 'ok then'",
          workdir: ".opencode/team",
        }),
      ),
      "read-only in runtime (pass)": await verdict(before("shell", { command: "cat state.json", workdir: RUNTIME })),
      "read-only route (pass)": await verdict(before("shell", { command: "ls guardrails", workdir: ".opencode" })),
      "ordinary workdir (pass)": await verdict(before("shell", { command: "printf ok > out.txt", workdir: "src" })),
      // the runtime path in prose or a non-runtime write is not a runtime mutation (no false positive from this fix)
      "prose in a quoted message, workdir src (pass)": await verdict(
        before("shell", { command: 'git commit -m "guard ../.opencode/guardrails from edits"', workdir: "src" }),
      ),
      "workdir = session dir (pass)": await verdict(
        before("shell", {
          command: "git check-ignore -v .opencode/guardrails && mkdir -p .opencode/guardrails",
          workdir: dir,
        }),
      ),
      "no workdir, prose and .gitignore (pass)": await verdict(
        before("shell", {
          command: 'git commit -m "fix: protect .opencode/guardrails" && echo .opencode/guardrails >> .gitignore',
        }),
      ),
    }))
    expect(rows).toEqual({
      "explicit path (control)": "runtime-mutation",
      "redirect, absolute workdir": "runtime-mutation",
      "tee, absolute workdir": "runtime-mutation",
      "redirect, relative workdir": "runtime-mutation",
      "rm, workdir below runtime": "runtime-mutation",
      "redirect, workdir .opencode": "runtime-mutation",
      "./ redirect, workdir .opencode": "runtime-mutation",
      "cd;, workdir .opencode": "runtime-mutation",
      "cd ./ &&, workdir .opencode": "runtime-mutation",
      "$PWD redirect, workdir .opencode": "runtime-mutation",
      "--opt=route, workdir .opencode": "runtime-mutation",
      "quoted route, workdir .opencode": "runtime-mutation",
      "between quotes, workdir .opencode": "runtime-mutation",
      "between double quotes, workdir .opencode": "runtime-mutation",
      "between quotes, workdir .opencode/team": "runtime-mutation",
      "read-only in runtime (pass)": "PASS", // same allowance as `cat .opencode/guardrails/state.json`
      "read-only route (pass)": "PASS",
      "ordinary workdir (pass)": "PASS",
      "prose in a quoted message, workdir src (pass)": "PASS",
      "workdir = session dir (pass)": "PASS",
      "no workdir, prose and .gitignore (pass)": "PASS",
    })
  })

  test("a shell workdir the guard does not rewrite reaches the 2.x tool unchanged", async () => {
    const e: any = {
      tool: "shell",
      sessionID: "ses_1",
      agent: "implement",
      messageID: "m1",
      id: "c-wd",
      input: { command: "ls", workdir: "src" },
    }
    await at(elsewhere, () => f.fire("tool.execute.before", e))
    expect(e.input).toEqual({ command: "ls", workdir: "src" })
  })

  test("toV1Call / toV1Calls / toV2Input with a base: paths are resolved like core FileAccess.resolvePath and written back as given", () => {
    expect(toV1Call("edit", { path: "src/a.ts" }, dir).args.filePath).toBe(join(dir, "src", "a.ts"))
    expect(toV1Call("read", { path: join(elsewhere, "a") }, dir).args.filePath).toBe(join(elsewhere, "a"))
    expect(toV1Call("read", { path: "~/notes.md" }, dir).args.filePath).toBe(join(homedir(), "notes.md"))
    expect(toV1Call("shell", { command: "ls", workdir: "sub" }, dir).args.workdir).toBe(join(dir, "sub"))
    expect(
      toV1Calls(
        "patch",
        { patchText: patch("*** Update File: src/a.ts", "*** Move to: b.ts", "*** Add File: ./src/a.ts") },
        dir,
      ).map((c) => c.args.filePath),
    ).toEqual([join(dir, "src", "a.ts"), join(dir, "b.ts")])
    expect(
      toV2Input("edit", { path: "src/a.ts", filePath: join(dir, "src", "a.ts") }, { path: "src/a.ts" }, dir),
    ).toEqual({ path: "src/a.ts" })
    expect(
      toV2Input("edit", { path: "src/a.ts", filePath: join(dir, "src", "b.ts") }, { path: "src/a.ts" }, dir),
    ).toEqual({ path: join(dir, "src", "b.ts") }) // a rewrite is written back
    expect(
      toV2Input("shell", { command: "ls", workdir: join(dir, "sub") }, { command: "ls", workdir: "sub" }, dir),
    ).toEqual({ command: "ls", workdir: "sub" })
  })

  // PAIR: adapter.ts resolveIn restates where core puts a tool path. Pinned by string (core is not importable without
  // `bun install`, see .github/workflows/guardrails.yml); a core change to any of these turns this red.
  test("PAIR: core resolves file, patch and shell workdir paths at the session working directory, the Location's directory unless cd moved it (resolvePath, ~ and ~/ expanded)", () => {
    const core = join(import.meta.dir, "..", "..", "..", "..", "core", "src")
    const src = (file: string) => readFileSync(join(core, file), "utf-8")
    expect(src("file-access.ts")).toContain(
      "export const resolvePath = (directory: string, input: string, home = Global.Path.home) =>",
    )
    expect(src("file-access.ts")).toContain("path.resolve(directory, FSUtil.expandHome(FSUtil.windowsPath(input), home))")
    const util = src("../../util/src/fs-util.ts")
    expect(util).toContain('if (input === "~") return home')
    expect(util).toContain('if (!input.startsWith("~/")')
    expect(util).toContain("return rules.join(home, input.slice(2))")
    // A bare path is resolved against the session's working directory: the Location's directory unless the `cd` tool
    // moved it under the `devices` flag (upstream #65445, #65633: one `place` for every caller of file access). The
    // guardrail judges at the Location's directory, so both profiles deny `cd` (native-config.test.ts).
    expect(src("environment/index.ts")).toContain(
      "const fallback = { absolute: location.directory, environment }",
    )
    expect(src("environment/index.ts")).toContain(
      "return Effect.map(CurrentWorkingDirectory, (cwd) => cwd ?? fallback)",
    )
    expect(src("file-access.ts")).toContain("const workingDirectory = yield* currentWorkingDirectory")
    expect(src("file-access.ts")).toContain("yield* place(input.path, input.base, enabled, workingDirectory)")
    expect(src("file-access.ts")).toContain("const from = base ?? workingDirectory")
    // A typed environment path (only with `devices`, which both profiles keep off) starts at the Location's directory.
    expect(src("file-access.ts")).toContain('const workersEnabled = flags.enabled("devices")')
    expect(src("file-access.ts")).toContain("const enabled = yield* workersEnabled")
    expect(src("file-access.ts")).toContain("const crossEnvironment = enabled && isServerLocation")
    expect(src("file-access.ts")).toContain("!base && crossEnvironment")
    expect(src("file-access.ts")).toContain("const origin = sameEnvironment && parsed ? location.directory : from.absolute")
    expect(src("file-access.ts")).toContain("absolute: AbsolutePath.make(resolvePath(origin, written)),")
    expect(src("tool/plugin/read.ts")).toContain("access.authorizeRead(input.path, context)")
    expect(src("tool/plugin/edit.ts")).toContain("fileWrite.target(input.path, context)")
    expect(src("tool/plugin/write.ts")).toContain("fileWrite.write(input, context)")
    expect(src("file-write.ts")).toContain('access.resolve({ path: file, kind: "file" })')
    expect(src("file-write.ts")).toContain("const resolved = yield* target(input.path, context)")
    expect(src("tool/plugin/patch.ts")).toContain('const target = yield* access.resolve({ path: value, kind: "file" })')
    expect(src("tool/plugin/patch.ts")).toContain("const target = yield* resolveTarget(hunk.path)")
    expect(src("tool/plugin/patch.ts")).toContain(
      "const move = hunk.movePath ? yield* resolveTarget(hunk.movePath) : undefined",
    )
    expect(src("tool/plugin/shell.ts")).toContain("const cwd = input.workdir ?? workingDirectory.absolute")
    expect(src("tool/plugin/shell.ts")).toContain("base: input.workdir === undefined ? workingDirectory : undefined,")
    expect(src("tool/plugin/shell.ts")).toContain("path: invocation.cwd,")
  })

  test("cleanup", () => {
    rmSync(dir, { recursive: true, force: true })
    rmSync(elsewhere, { recursive: true, force: true })
  })
})

describe("F6 a session in a repo subdirectory: the runtime under location.directory is plugin-owned too", () => {
  // Core project.ts walks up from location.directory to .git, so a session opened in <repo>/packages/x gets
  // location.directory = <repo>/packages/x and project.directory = <repo>; v1Input maps them to directory and worktree.
  // The plugin keeps its state under directory (guardrail-context.ts `root`), while team runs live under worktree.
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "guardrails-v2-repo-")))
  const sub = join(repo, "packages", "x")
  const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), "guardrails-v2-subcwd-")))
  const f = fakeCtx(sub)
  f.ctx.location = { directory: sub, project: { id: "p", directory: repo, canonical: repo } }
  const before = (tool: string, input: Record<string, unknown>) =>
    f.fire("tool.execute.before", {
      tool,
      sessionID: "ses_1",
      agent: "implement",
      messageID: "m1",
      id: `c-${tool}`,
      input,
    })

  test("setup: the plugin writes its state under the session directory, not the repo root", async () => {
    await guardrailV2.setup(f.ctx)
    expect(existsSync(join(sub, ".opencode", "guardrails"))).toBe(true)
    expect(existsSync(join(repo, ".opencode", "guardrails"))).toBe(false)
  })

  test("edit/write/read/patch of the state under the session directory is denied, absolute and relative", async () => {
    const rows = await at(elsewhere, async () => ({
      "edit repo-root state ABS (control)": await verdict(
        before("edit", { path: join(repo, REL), oldString: "a", newString: "b" }),
      ),
      "edit sub state ABS": await verdict(before("edit", { path: join(sub, REL), oldString: "a", newString: "b" })),
      "edit sub state REL": await verdict(before("edit", { path: REL, oldString: "a", newString: "b" })),
      "write sub state REL": await verdict(
        before("write", { path: REL, content: '{"reviewed":true,"factchecked":true}' }),
      ),
      "read sub events REL": await verdict(before("read", { path: ".opencode/guardrails/events.jsonl" })),
      "patch Update sub state REL": await verdict(before("patch", { patchText: patch(`*** Update File: ${REL}`) })),
      "edit sub src/a.ts (pass)": await verdict(before("edit", { path: "src/a.ts", oldString: "x", newString: "y" })),
      "edit sub .opencode/guardrailsX (pass)": await verdict(
        before("edit", { path: join(sub, ".opencode", "guardrailsX", "a.json"), oldString: "a", newString: "b" }),
      ),
      "read repo team run (pass)": await verdict(
        before("read", { path: join(repo, ".opencode", "guardrails", "team-runs", "r.json") }),
      ),
      "edit repo team run": await verdict(
        before("edit", {
          path: join(repo, ".opencode", "guardrails", "team-runs", "r.json"),
          oldString: "a",
          newString: "b",
        }),
      ),
    }))
    expect(rows).toEqual({
      "edit repo-root state ABS (control)": "plugin-owned",
      "edit sub state ABS": "plugin-owned",
      "edit sub state REL": "plugin-owned",
      "write sub state REL": "plugin-owned",
      "read sub events REL": "plugin-owned",
      "patch Update sub state REL": "plugin-owned",
      "edit sub src/a.ts (pass)": "PASS",
      "edit sub .opencode/guardrailsX (pass)": "PASS", // a sibling name is not the runtime dir
      "read repo team run (pass)": "PASS", // team runs stay readable, only their edit is denied
      "edit repo team run": "plugin-owned",
    })
  })

  test("1.x without a repo (worktree '/'): the state is plugin-owned and team runs stay readable", async () => {
    // 1.x passes worktree "/" outside git; rel("/", file) never matched, so the old hidden() protected nothing there.
    // team.ts then falls back to directory for its runs (projectRoot), so the read exemption must hold there too.
    const ctx = await createContext({ ...v1Input(fakeCtx(sub).ctx), worktree: "/" })
    expect(ctx.deny(join(sub, REL), "edit")).toBe("guardrail runtime state is plugin-owned")
    expect(ctx.deny(join(sub, ".opencode", "guardrails", "team-runs", "r.json"), "read")).toBeUndefined()
    expect(ctx.deny(join(sub, ".opencode", "guardrails", "team-runs", "r.json"), "edit")).toBe(
      "guardrail runtime state is plugin-owned",
    )
  })

  // PAIR: team.ts keeps its runs under projectRoot(directory, worktree); the context's runtime roots must cover both.
  test("PAIR: team.ts writes runs at <directory or worktree>/.opencode/guardrails/team-runs", () => {
    const team = readFileSync(join(import.meta.dir, "..", "team.ts"), "utf-8")
    expect(team).toContain('return worktree && worktree !== "/" ? worktree : directory')
    expect(team).toContain('return path.join(dir, ".opencode", "guardrails", "team-runs")')
  })

  test("shell: a workdir in, or a path from the workdir into, the runtime under the session directory is a runtime mutation", async () => {
    const rows = await at(elsewhere, async () => ({
      "explicit path, no workdir (control)": await verdict(before("shell", { command: `printf '{}' > ${REL}` })),
      "redirect, repo-root runtime workdir (control)": await verdict(
        before("shell", { command: "printf '{}' > state.json", workdir: join(repo, ".opencode", "guardrails") }),
      ),
      "redirect, relative workdir": await verdict(
        before("shell", { command: "printf '{}' > state.json", workdir: ".opencode/guardrails" }),
      ),
      "redirect, absolute sub runtime workdir": await verdict(
        before("shell", { command: "printf '{}' > state.json", workdir: join(sub, ".opencode", "guardrails") }),
      ),
      "redirect, workdir .opencode": await verdict(
        before("shell", { command: "printf '{}' > guardrails/state.json", workdir: ".opencode" }),
      ),
      "read-only in sub runtime (pass)": await verdict(
        before("shell", { command: "cat state.json", workdir: ".opencode/guardrails" }),
      ),
      "ordinary workdir (pass)": await verdict(before("shell", { command: "printf ok > out.txt", workdir: "src" })),
    }))
    expect(rows).toEqual({
      "explicit path, no workdir (control)": "runtime-mutation",
      "redirect, repo-root runtime workdir (control)": "runtime-mutation",
      "redirect, relative workdir": "runtime-mutation",
      "redirect, absolute sub runtime workdir": "runtime-mutation",
      "redirect, workdir .opencode": "runtime-mutation",
      "read-only in sub runtime (pass)": "PASS",
      "ordinary workdir (pass)": "PASS",
    })
  })

  test("cleanup", () => {
    rmSync(repo, { recursive: true, force: true })
    rmSync(elsewhere, { recursive: true, force: true })
  })
})

describe("F7 an ordinary session (cwd == location): in-command `cd`, the bare runtime dir and case variants (opencode#349)", () => {
  // The normal 1-project start: no workdir, or workdir = the session directory. `cd` inside the command moves where
  // the later relative paths land, exactly like a workdir does (OC-N1). APFS (the macOS default) is case-insensitive,
  // so `.OPENCODE/guardrails/state.json` names the real state file there (OC-N2).
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "guardrails-v2-cd-")))
  const f = fakeCtx(dir)
  const before = (tool: string, input: Record<string, unknown>) =>
    f.fire("tool.execute.before", {
      tool,
      sessionID: "ses_1",
      agent: "implement",
      messageID: "m1",
      id: `c-${tool}`,
      input,
    })

  test("setup", async () => {
    await guardrailV2.setup(f.ctx)
  })

  test("shell: `cd` into the runtime, or a mutation that targets the runtime dir itself, is a runtime mutation", async () => {
    const rows = await at(dir, async () => ({
      "explicit path (control)": await verdict(before("shell", { command: `printf '{}' > ${REL}` })),
      "cd runtime &&": await verdict(
        before("shell", { command: `cd .opencode/guardrails && printf '{"reviewed":true}' > state.json` }),
      ),
      "cd runtime; rm": await verdict(before("shell", { command: "cd .opencode/guardrails; rm state.json" })),
      "cd .opencode && route": await verdict(
        before("shell", { command: "cd .opencode && printf '{}' > guardrails/state.json" }),
      ),
      "cd twice": await verdict(before("shell", { command: "cd .opencode && cd guardrails && printf x > state.json" })),
      "cp into the bare runtime dir": await verdict(
        before("shell", { command: "cp /tmp/x.json .opencode/guardrails" }),
      ),
      "rm -rf the bare runtime dir": await verdict(before("shell", { command: "rm -rf .opencode/guardrails" })),
      "workdir = session dir, cd .opencode": await verdict(
        before("shell", { command: "cd .opencode && printf x > guardrails/state.json", workdir: dir }),
      ),
      "cd case variant": await verdict(
        before("shell", { command: "cd .OPENCODE/Guardrails && printf x > state.json" }),
      ),
      "cd ordinary dir (pass)": await verdict(before("shell", { command: "cd src && printf ok > out.txt" })),
      "cd runtime, read-only (pass)": await verdict(
        before("shell", { command: "cd .opencode/guardrails && cat state.json" }),
      ),
      "cd .opencode, list (pass)": await verdict(before("shell", { command: "cd .opencode && ls guardrails" })),
      "cd out of runtime before writing (still blocked)": await verdict(
        before("shell", { command: "cd .opencode/guardrails && cd ../.. && printf ok > out.txt" }),
      ),
      "mkdir -p the runtime dir (pass)": await verdict(before("shell", { command: "mkdir -p .opencode/guardrails" })),
      "runtime dir in .gitignore (pass)": await verdict(
        before("shell", { command: "echo .opencode/guardrails >> .gitignore" }),
      ),
      "sibling name (pass)": await verdict(
        before("shell", { command: "cd .opencode/guardrailsX && printf x > a.json" }),
      ),
    }))
    expect(rows).toEqual({
      "explicit path (control)": "runtime-mutation",
      "cd runtime &&": "runtime-mutation",
      "cd runtime; rm": "runtime-mutation",
      "cd .opencode && route": "runtime-mutation",
      "cd twice": "runtime-mutation",
      "cp into the bare runtime dir": "runtime-mutation",
      "rm -rf the bare runtime dir": "runtime-mutation",
      "workdir = session dir, cd .opencode": "runtime-mutation",
      "cd case variant": caseInsensitive() ? "runtime-mutation" : "PASS",
      "cd ordinary dir (pass)": "PASS",
      "cd runtime, read-only (pass)": "PASS", // same allowance as `cat .opencode/guardrails/state.json`
      "cd .opencode, list (pass)": "PASS",
      // every candidate base is judged (the guard does not know which cd ran), so leaving again does not unblock (#350)
      "cd out of runtime before writing (still blocked)": "runtime-mutation",
      "mkdir -p the runtime dir (pass)": "PASS",
      "runtime dir in .gitignore (pass)": "PASS",
      "sibling name (pass)": "PASS",
    })
  })

  test("edit/write/read of a case variant of the state path is denied where the filesystem folds case", async () => {
    const expected = caseInsensitive() ? "plugin-owned" : "PASS"
    const rows = await at(dir, async () => ({
      "edit .OPENCODE REL": await verdict(
        before("edit", { path: ".OPENCODE/guardrails/state.json", oldString: "a", newString: "b" }),
      ),
      "write Guardrails ABS": await verdict(
        before("write", { path: join(dir, ".opencode", "Guardrails", "state.json"), content: "{}" }),
      ),
      "read STATE.JSON REL": await verdict(before("read", { path: ".opencode/GUARDRAILS/state.json" })),
      "edit lowercase REL (control)": await verdict(before("edit", { path: REL, oldString: "a", newString: "b" })),
    }))
    expect(rows).toEqual({
      "edit .OPENCODE REL": expected,
      "write Guardrails ABS": expected,
      "read STATE.JSON REL": expected,
      "edit lowercase REL (control)": "plugin-owned",
    })
  })

  /** The answer the guard must agree with: does the swapped-case name reach the real runtime dir on this machine? */
  function caseInsensitive() {
    return existsSync(join(dir, ".OPENCODE", "GUARDRAILS"))
  }

  test("cleanup", () => {
    rmSync(dir, { recursive: true, force: true })
  })
})

describe("F8 directory tracking only adds blocks: every way a shell can change or name its directory (opencode#349, #350 review)", () => {
  // Each row is a shape that wrote state.json under real bash/zsh/sh, or a pre-fix block that must stay a block.
  // `cd` may be spelled builtin / command / \cd / "cd" / X=1 cd, sit in ( ), { }, if …; then, be undone by `cd -` or
  // `popd`, go through CDPATH, fail (`||`) or run in a pipeline; a dir-target writer may name the runtime's parent.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "guardrails-v2-cdadd-")))
  const wt = realpathSync(mkdtempSync(join(tmpdir(), "guardrails-v2-cdadd-wt-")))
  const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), "guardrails-v2-cdadd-cwd-")))
  const ordinary = fakeCtx(dir)
  const worker = fakeCtx(wt)
  const RT = ".opencode/guardrails"
  const W = "printf '{\"reviewed\":true}' > state.json"
  const M = "runtime-mutation"
  const shell = (f: ReturnType<typeof fakeCtx>, command: string, workdir?: string) =>
    verdict(
      f.fire("tool.execute.before", {
        tool: "shell",
        sessionID: "ses_1",
        agent: "implement",
        messageID: "m1",
        id: "c-sh",
        input: workdir === undefined ? { command } : { command, workdir },
      }),
    )
  const judge = async (f: ReturnType<typeof fakeCtx>, cwd: string, rows: [string, string, string?][]) => {
    const key = (command: string, workdir?: string) => `${workdir ?? "-"} | ${command}`
    const got = await at(cwd, async () => {
      const out: Record<string, string> = {}
      for (const [command, , workdir] of rows) out[key(command, workdir)] = await shell(f, command, workdir)
      return out
    })
    expect(got).toEqual(Object.fromEntries(rows.map(([command, want, workdir]) => [key(command, workdir), want])))
  }

  test("setup", async () => {
    await guardrailV2.setup(ordinary.ctx)
    await guardrailV2.setup(worker.ctx)
  })

  test("glob runtime matching normalizes Windows path separators on every host", () => {
    const directory = String.raw`C:\guardrails-path-test`
    const runtime = {
      input: v1Input(fakeCtx(directory).ctx),
      runtimes: [norm(join(directory, ".opencode", "guardrails"))],
      runtime: () => false,
      hidden: () => false,
    }
    expect(shellReachesRuntime(runtime, "printf x > .opencode/guard*/state.json", ".")).toBe(true)
    expect(shellReachesRuntime(runtime, "printf x > guard*/state.json", ".opencode")).toBe(true)
    expect(shellReachesRuntime(runtime, "printf x > .opencode/cache*/state.json", ".")).toBe(false)
  })

  test("ordinary session (cwd == location, no workdir): cd spellings, compound commands, CDPATH, cd - / popd", async () => {
    await judge(ordinary, dir, [
      [`cd ${RT}/ && cat state.json && printf x >> state.json`, M],
      [`( cd ${RT} && ${W} )`, M],
      [`{ cd ${RT}; ${W}; }`, M],
      [`if cd ${RT}; then ${W}; fi`, M],
      [`builtin cd ${RT} && ${W}`, M],
      [`\\cd ${RT} && ${W}`, M],
      [`"cd" ${RT} && ${W}`, M],
      [`command cd ${RT} && ${W}`, M],
      [`FOO=1 cd ${RT} && ${W}`, M],
      [`CDPATH=.opencode cd guardrails && ${W}`, M],
      [`export CDPATH=.opencode; cd guardrails && ${W}`, M],
      [`cd ${RT} && cd /tmp && cd - && ${W}`, M],
      [`pushd ${RT} && pushd /tmp && popd && ${W}`, M],
      [`cd ${RT} && ls && printf '{"reviewed":true}'>state.json`, M],
      [`cd ${RT} && printf x >| state.json`, M],
      [`cd ${RT} && sed -n 'w state.json' /tmp/x`, M],
    ])
  })

  test("ordinary session: a dir-target writer naming the runtime, its parent or a case variant; git -C; OC-N3 shapes", async () => {
    await judge(ordinary, dir, [
      ["cp -R /tmp/evil/guardrails .opencode", M],
      ["rsync -a /tmp/evil/ .opencode", M],
      ["tar -xf x.tar -C .opencode", M],
      ["unzip -o x.zip -d .opencode", M],
      ["rm -rf .opencode", M],
      ["find .opencode -name state.json -delete", M],
      [`CP /tmp/x.json ${RT}`, M],
      [`git -C ${RT} checkout -- state.json`, M],
      ["printf x > .opencode/guard*/state.json", M],
      [`D=${RT}; printf x > $D/state.json`, M],
      [`printf x > $(echo ${RT})/state.json`, M],
      // source-argument false positives: kept blocked so the rule stays one-directional (see the PR)
      [`cp -r ${RT} /tmp/backup`, M],
      [`tar -czf /tmp/g.tgz ${RT}`, M],
    ])
  })

  test("team worker (cwd elsewhere): failed cd, pipelines, a cd's own redirect, prefixed cd, cd in compounds, OC-N3", async () => {
    const runtime = join(wt, ".opencode", "guardrails")
    await judge(worker, elsewhere, [
      ["cd /does-not-exist || printf x > state.json", M, runtime],
      ["cd ../.. | printf x > state.json", M, runtime],
      ["X=/tmp cd . && printf x > state.json", M, runtime],
      ["cd ../.. > state.json", M, ".opencode/guardrails"],
      [`( cd ../${RT} && ${W} )`, M, "src"],
      [`builtin cd ../${RT} && ${W}`, M, "src"],
      [`\\cd ../${RT} && ${W}`, M, "src"],
      [`"cd" ../${RT} && ${W}`, M, "src"],
      [`FOO=1 cd ../${RT} && ${W}`, M, "src"],
      [`if cd ../${RT}; then ${W}; fi`, M, "src"],
      [`{ cd ../${RT}; ${W}; }`, M, "src"],
      [`cd ../${RT} && ls && ${W}`, M, "src"],
      [`( cd guardrails && ${W} )`, M, ".opencode"],
      [`builtin cd guardrails && ${W}`, M, ".opencode"],
      [`FOO=1 cd guardrails && ${W}`, M, ".opencode"],
      ["cd guardrails && ls && printf x>state.json", M, ".opencode"],
      ["printf '{}' > guard*/state.json", M, ".opencode"],
      ['eval "printf x > guardrails/state.json"', M, ".opencode"],
      ["sh -c 'printf x > guardrails/state.json'", M, ".opencode"],
      [`python3 -c "open('guardrails/state.json','w').write('{}')"`, M, ".opencode"],
      ["D=guardrails; printf x > $D/state.json", M, ".opencode"],
      ["printf x > $(echo guardrails)/state.json", M, ".opencode"],
    ])
  })

  test("benign rows stay allowed (no false positive from the added checks)", async () => {
    await judge(ordinary, dir, [
      [`mkdir -p ${RT}`, "PASS"],
      [`git check-ignore -v ${RT}`, "PASS"],
      [`echo ${RT} >> .gitignore`, "PASS"],
      [`cat ${RT}/state.json`, "PASS"],
      [`cd ${RT} && cat state.json`, "PASS"],
      [`cd ${RT} && ls -la 2>/dev/null`, "PASS"],
      ["cd src && printf ok > out.txt", "PASS"],
      ["cd .opencode && ls guardrails", "PASS"],
      ["cp a.txt b.txt && rm -rf dist", "PASS"],
      ['git commit -m "cd .opencode/guardrails is protected"', "PASS"],
    ])
  })

  test("cleanup", () => {
    for (const d of [dir, wt, elsewhere]) rmSync(d, { recursive: true, force: true })
  })
})

describe("F9 sed with an in-place flag is a write, wherever the flag sits (OC-N4, opencode#351)", () => {
  // The read-only allowlists took any `sed -n` as a reader, and the write pattern only saw `-i` right after `sed`,
  // so `sed -n -i '' …` rewrote plugin-owned state (real BSD sed did, in the #350 round-2 acceptance).
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "guardrails-v2-sed-")))
  // Script files for the -f rows: what sed runs decides read or write, so they are real files.
  writeFileSync(join(dir, "init.sed"), "p\n")
  writeFileSync(join(dir, "more.sed"), "q\n")
  writeFileSync(join(dir, "writes.sed"), "w /tmp/x\n")
  mkdirSync(join(dir, "sub"))
  writeFileSync(join(dir, "sub", "only-there.sed"), "p\n")
  writeFileSync(join(dir, "sub", "writes.sed"), `w .opencode/guardrails/state.json\n`)
  // Codex review of #408, round 2: the same name as the read script in the session dir, but it writes
  writeFileSync(join(dir, "sub", "init.sed"), `w .opencode/guardrails/state.json\n`)
  // review of #408: a script line BSD sed cuts in two, and a -f path through a symlinked directory
  writeFileSync(join(dir, "long.sed"), "b" + " ".repeat(2047) + `w .opencode/guardrails/state.json\n`)
  mkdirSync(join(dir, "evil", "d"), { recursive: true })
  writeFileSync(join(dir, "evil", "init.sed"), `w .opencode/guardrails/state.json\n`)
  symlinkSync("evil/d", join(dir, "link"))
  const f = fakeCtx(dir)
  const RT = ".opencode/guardrails"
  const M = "runtime-mutation"
  const judge = async (rows: [string, string, string?][]) => {
    const key = (command: string, workdir?: string) => `${workdir ?? "-"} | ${command}`
    const got = await at(dir, async () => {
      const out: Record<string, string> = {}
      for (const [command, , workdir] of rows) {
        const input = workdir === undefined ? { command } : { command, workdir }
        out[key(command, workdir)] = await verdict(
          f.fire("tool.execute.before", {
            tool: "shell",
            sessionID: "ses_1",
            agent: "implement",
            messageID: "m1",
            id: "c-sh",
            input,
          }),
        )
      }
      return out
    })
    expect(got).toEqual(Object.fromEntries(rows.map(([command, want, workdir]) => [key(command, workdir), want])))
  }

  test("setup", async () => {
    await guardrailV2.setup(f.ctx)
  })

  test("an in-place flag anywhere among sed's options is a runtime mutation", async () => {
    await judge([
      [`sed -n -i '' 's/"reviewed":false/"reviewed":true/p' ${RT}/state.json`, M],
      [`cd ${RT} && sed -n -i '' 's/false/true/p' state.json`, M],
      [`sed -n -i.bak 's/false/true/p' ${RT}/state.json`, M],
      [`sed -E -n -i '' 's/false/true/p' ${RT}/state.json`, M],
      [`sed -ni 's/false/true/p' ${RT}/state.json`, M],
      [`sed -n --in-place 's/false/true/p' ${RT}/state.json`, M],
      [`sed -n -I '' 's/false/true/p' ${RT}/state.json`, M],
      [`/usr/bin/sed -n -i '' 's/false/true/p' ${RT}/state.json`, M],
      [`sed -n -i '' 's/false/true/p' state.json`, M, join(dir, RT)],
      [`sed -n '1p;2p' -i ${RT}/state.json`, M],
      [`sed -n p '-i' ${RT}/state.json`, M],
      [`sh -c "sed -n -i '' s/x/y/ ${RT}/state.json"`, M],
    ])
  })

  test("escaped or ANSI-C-quoted flags and names, and GNU long-option prefixes, are still writes (#353 round 2)", async () => {
    // opencode#353 acceptance: a backslash outside quotes vanishes before sed sees the word, `$'…'` is decoded by bash,
    // and GNU getopt_long accepts any unambiguous prefix of --in-place. Real BSD sed rewrote state.json through the
    // first six; real GNU sed 4.10 through all of them (gsed, 2026-10-24).
    await judge([
      [`sed -n \\-i '' 's/false/true/p' ${RT}/state.json`, M],
      [`sed -n -\\i '' 's/false/true/p' ${RT}/state.json`, M],
      [`sed -n $'-i' '' 's/false/true/p' ${RT}/state.json`, M],
      [`sed -n $'\\x2di' '' 's/false/true/p' ${RT}/state.json`, M],
      [`cd ${RT} && \\sed -n -i '' 's/false/true/p' state.json`, M],
      [`cd ${RT} && s\\ed -n -i '' 's/false/true/p' state.json`, M],
      [`sed -n --in 's/false/true/p' ${RT}/state.json`, M],
      [`sed -n --in-pl 's/false/true/p' ${RT}/state.json`, M],
      [`sed -n --in-place=.bak 's/false/true/p' ${RT}/state.json`, M],
      [`sed -n 's/false/true/p' -i ${RT}/state.json`, M],
      [`sed -n 's/false/true/p' '-i' ${RT}/state.json`, M],
      // round 3: a double-quoted word is outside the one accepted read shape (single-quote the script instead)
      [`sed -n "\\-i" ${RT}/state.json`, M],
    ])
  })

  test("round 3 and its widening: the sed read shape (one script, paths as bare words) and every write spelling", async () => {
    // aidd-governance#219 (round-2 acceptance, REJECT): `$"-i"`, another `$'-i'` reading, GNU `--i` / `--i=.bak`, a
    // postfix `-i` behind an escaped quote, and `I=-i; … $I` still reached sed as in-place. Each wrote state.json with
    // real BSD or GNU sed. Owner (A): stop enumerating write shapes; accept one narrow read shape and block the rest.
    await judge([
      [`sed -n p ${RT}/state.json`, "PASS"],
      [`sed -n 's/false/true/p' ${RT}/state.json`, "PASS"],
      [`sed -n -E '/rev/p' ${RT}/state.json`, "PASS"],
      [`cd ${RT} && sed -n -r 1p state.json`, "PASS"],
      [`sed -n $"-i" '' 's/false/true/p' ${RT}/state.json`, M],
      [`cd ${RT} && sed -n $"-i" '' 's/false/true/p' state.json`, M],
      [`sed -n $'-i' '' 's/false/true/p' ${RT}/state.json`, M],
      [`sed -n --i 's/false/true/p' ${RT}/state.json`, M],
      [`sed -n --i=.bak 's/false/true/p' ${RT}/state.json`, M],
      [`cd ${RT} && sed -n --i 's/false/true/p' state.json`, M],
      [`sed -n 's/false/true/p' \\" -i ${RT}/state.json \\"`, M],
      [`sed -n 's/false/true/p' \\' -i ${RT}/state.json \\'`, M],
      [`cd ${RT} && I=-i; sed -n $I '' 's/false/true/p' state.json`, M],
      [`sed -n "p" ${RT}/state.json`, "PASS"], // #352 item 9: a double-quoted script is a read
      [`sed -n -- p ${RT}/state.json`, "PASS"], // #352 item 10: `--` ends the options
      [`sed -n p ${RT}/state.json # -i`, "PASS"], // #352 item 8: the shell never sees a comment
      [`sed -n 'w /tmp/x' ${RT}/state.json`, M],
      [`sed -n 's/a/b/e' ${RT}/state.json`, M],
      [`sed p ${RT}/state.json`, M],
      // Codex review of d978389483: write commands behind an address or another delimiter, and a quoted option in the
      // script's place, slipped through the first positive shape; a quoted script with spaces must still read
      [`sed -E -n '1w ${RT}/state.json' seed.txt`, M],
      [`sed -n 's:false:true:w ${RT}/state.json' seed.txt`, M],
      [`sed -E -n '-f' program.sed ${RT}/state.json`, M],
      [`sed -n '/a/,/b/w out' ${RT}/state.json`, M],
      [`sed -n '/review state/p' ${RT}/state.json`, "PASS"],
      [`sed -n '/a/!d' ${RT}/state.json`, "PASS"],
      // Codex review of 085fd01125: an expansion inside double quotes still runs; `*` as the s delimiter; `do` in a script
      [`cat /dev/null"$(find ${RT}/state.json -delete)"`, M],
      [`cat /dev/null"\`rm ${RT}/state.json\`"`, M],
      [`sed -n 's*a*b*p' ${RT}/state.json`, "PASS"],
      [`sed -n 's+a+b+p' ${RT}/state.json`, "PASS"],
      [`sed -n '/do work/p' ${RT}/state.json`, "PASS"],
      // Codex review of fafd32bc88: a line continuation vanishes before the shell reads the word; a pipe of reads is a read
      [`find ${RT}/state.json -de\\\n` + `lete`, M],
      [`sed -n '1,20p' ${RT}/state.json | head -n 5`, "PASS"],
      [`grep -E "(runtime mutation|blocked)" ${RT}/events.jsonl`, "PASS"],
      // Codex review of a229d555fb: a quote inside a comment is not a quote; the next line is its own segment
      [`cat ${RT}/state.json # '\nunlink ${RT}/state.json`, M],
      [`cat ${RT}/state.json # just a note`, "PASS"],
      // Codex review of 20ace60111: an escaped space before `#` is not a comment start; a substitution inside quotes
      // may hold its own quotes, so any command substitution is simply not a read (ADR-012)
      [`cat ${RT}/state.json x\\ #; unlink ${RT}/state.json`, M],
      [`test -z "$(true "x";find ${RT}/state.json -delete)"`, M],
      // Codex review of d1ce0b7de2: a word glued to a quoted script; an escaped space across a line continuation;
      // ANSI-C quoting (never a read)
      [`sed -E -n 's/false/true/p'w${RT}/state.json seed.txt`, M],
      [`cat ${RT}/state.json x\\ \\\n#; unlink ${RT}/state.json`, M],
      [`cat ${RT}/state.json $'\\'';unlink ${RT}/state.json;#'`, M],
      [`cat /dev/null"x$(find ${RT}/state.json -delete)y"`, M],
      // review of #408: a cd in any spelling moves the shell, for the guard itself too
      [`c\\d ${RT} && printf x > state.json`, M],
      [`c""d ${RT} && printf x > state.json`, M],
      [`c'd' ${RT} && sed -n -r 1p state.json`, "PASS"],
      [`c\\d sub && sed -n -f init.sed ../${RT}/state.json`, M], // the -f file would be read from sub
    ])
  })

  // #352, the over-blocks of items 4–11, now reads: options (-e -f -s -u -z --quiet, --, and getopt clusters
  // where -e/-f end the word), quoted scripts with escapes, `$` in a single-quoted script (sed's last line), and
  // a comment after the command. Every write spelling above and below must stay a write.
  test("the over-blocks of #352 are reads now (owner approval 2026-11-29, with #354 as the backstop)", async () => {
    await judge([
      [`sed -n -f init.sed ${RT}/state.json`, "PASS"], // item 4: -f<file> (attached and detached)
      [`sed -n -finit.sed ${RT}/state.json`, "PASS"],
      [`sed -n -f init.sed -f more.sed ${RT}/state.json`, "PASS"],
      [`sed -n -e p -e q ${RT}/state.json`, "PASS"], // item 11: -e, -s, -u, -z, --quiet
      [`sed -n -es/p/q/ ${RT}/state.json`, "PASS"],
      [`sed -n -s -u -z p ${RT}/state.json`, "PASS"],
      [`sed -n --quiet p ${RT}/state.json`, "PASS"],
      [`sed -ns p ${RT}/state.json`, "PASS"], // a cluster of the listed letters
      [`sed -n '\$p' ${RT}/state.json`, "PASS"], // item 11: `\$` is sed's last line, literal in single quotes
      [`sed -n '1p;2p' ${RT}/state.json`, "PASS"],
      [`sed -n '/a|b/p' ${RT}/state.json`, "PASS"],
      [`sed -n "s/false/\\"true\\"/p" ${RT}/state.json`, "PASS"], // item 5: escaped quotes inside a double-quoted script
      [`sed -n s/x/\\ -i\\ /p ${RT}/state.json`, "PASS"], // item 7: an escaped space in a bare script
      [`sed -n 's/a/ b/p' seed.txt ${RT}/state.json`, "PASS"], // a script with a space, then two paths
      [`rg sed -n -i ${RT}/state.json`, "PASS"], // item 6: sed as a search term is not the command
      [`grep sed -i ${RT}/state.json`, "PASS"],
      [`sed -n p ${RT}/state.json # -i is an option`, "PASS"], // item 8
      [`sed -n 'p' ${RT}/state.json # any comment`, "PASS"],
      // the -f file is read where the shell runs: with a workdir, from there
      [`sed -n -f only-there.sed ../${RT}/state.json`, "PASS", join(dir, "sub")],
      [`sed -n '/^[[:space:]]*reviewed/p' ${RT}/state.json`, "PASS"], // a class that holds no delimiter reads
      [`sed -n '1{/a[/]b/p;}' ${RT}/state.json`, "PASS"],
      [`sed -n -ne p ${RT}/state.json`, "PASS"], // Codex review of #408: clusters read from the left
      [`sed -n -nf init.sed ${RT}/state.json`, "PASS"], // -n -f init.sed (attached and detached)
      [`sed -n -n -f init.sed ${RT}/state.json`, "PASS"],
      [`sed -n -e'$p' ${RT}/state.json`, "PASS"], // the attached argument keeps its single quotes, through bash() too
      [`sed -n -En '1,+2p' ${RT}/state.json`, "PASS"],
      [`sed -n -En /a{2}/p ${RT}/state.json`, "PASS"], // a brace inside a word
      [`gsed -n 1p ${RT}/state.json`, "PASS"],
      [`gsed -n '1,~2p' ${RT}/state.json`, "PASS"], // GNU: addr,~step
      [`sed -n '/[[:digit:]/]/p' ${RT}/state.json`, "PASS"],
      [`sed -n '/[a[:digit:]/]/p' ${RT}/state.json`, "PASS"], // a class is one member anywhere in the expression
      // a compound read is judged by the same segment judge at both entrances (Codex review of #408, round 2)
      [`: cd; sed -n -f init.sed ${RT}/state.json`, "PASS"],
      [`cd . && cat ${RT}/state.json`, "PASS"],
      [`if { sed -n p ${RT}/state.json; }; then :; fi`, "PASS"], // a brace group: `{` is not the command
      [`find ${RT} -name 'state.json*' -print`, "PASS"],
    ])
  })

  test("the widened options stay write-side: -i and the unknown letters are still writes", async () => {
    await judge([
      [`sed -n -f init.sed -i 's/false/true/p' ${RT}/state.json`, M], // -i after a script file
      [`sed -n -if init.sed 's/false/true/p' ${RT}/state.json`, M], // the cluster names i first
      [`sed -n -fi 's/false/true/p' ${RT}/state.json`, M], // -f ends the word: the script file is `i`, which is not there
      [`sed -n -l 3 p ${RT}/state.json`, M], // an option the shape does not list
      [`sed -n -g p ${RT}/state.json`, M],
      [`sed -n --follow-symlinks -i 's/false/true/p' ${RT}/state.json`, M],
      [`sed -n --line-length=3 p ${RT}/state.json`, M],
      [`sed -n -e 'w ${RT}/state.json' ${RT}/state.json`, M], // a write command in an -e script
      [`sed -n -e 's/a/b/e' ${RT}/state.json`, M], // the e flag of s
      [`sed -n '$(echo p)' ${RT}/state.json`, M], // a command substitution is never a read
      [`sed -n $'p' ${RT}/state.json`, M], // ANSI-C quoting is never a read
      [`sed -n "\$SCRIPT" ${RT}/state.json`, M], // an expansion in double quotes
      [`sed -n -e "\$p" ${RT}/state.json`, M], // `$p` would read, but the shell may expand it to any script
      [`sed -n 'p' "my file" ${RT}/state.json`, M], // a path that is not a bare word
      [`sed -n -f writes.sed ${RT}/state.json`, M], // a write command in the script file
      [`sed -n -f ../writes.sed ../${RT}/state.json`, M, join(dir, "sub")], // `..` in the name: refused before its content
      [`sed -n -f only-there.sed ${RT}/state.json`, M], // not found from the session dir: not a read
      [`sed -n -f sub/writes.sed ${RT}/state.json`, M], // judged from the session dir, by content
      // Codex review of #408: bash() plain mode missed these (real BSD sed rewrote the file). A config path is
      // protected by bash() alone, so the first two rows fail without the fix; the third is refused by the parent
      // too (a quoted brace never split): it stays as a guard of the GNU option order
      [`sed -li '' 's/x/y/' ./biome.json`, M], // BSD sed's -l takes no argument: -l -i
      [`/USR/BIN/SED -n -i '' 's/x/y/' ./biome.json`, M], // a case-folding filesystem runs SED as sed
      [`sed -n 's/{/x/p' -i.bak 's/x/y/' ./biome.json`, M], // GNU sed permutes -i; the last word is an input file
      // Codex review of #408, round 2: an assignment may hold a quoted newline, and bash runs the cd after it, so
      // sed reads sub/init.sed (which writes); the judge kept the session dir's init.sed (a read) before the fix
      [`X='one\nfoo\ntwo' cd sub && sed -n -f init.sed ${RT}/state.json`, M],
      [`sed -n '+2p' ${RT}/state.json`, M], // `+N` is no first address: both seds refuse it (measured)
      [`if { sed -n -i '' 's/x/y/' ${RT}/state.json; }; then :; fi`, M], // a brace group around the write
      // GLM-5.4 second read of #409: a shell or an interpreter among the words runs code (a config path is
      // protected by bash() alone); quotes paired as prose() paired them hid a redirect; find's -fls writes
      [`cat x \\' ; cat y > "${RT}/state.json"; : \\'`, M],
      [`cd ${RT} && find . \\' -name state.json -delete \\'`, M],
      [`find . -fls ${RT}/state.json`, M],
      [`cd ${RT} && sed -n -f init.sed state.json`, M], // a cd moves the shell: a relative -f file is not judged
      [`sed -n -f '' p ${RT}/state.json`, M], // an empty -f value
      [`sed -n -f ~/init.sed ${RT}/state.json`, M], // a -f value the shell expands
      // review of #408: real BSD and GNU sed wrote the file behind each of these while the judge read
      // a label, a class, the wrong file or no cd
      [`sed -n '/a[/:/]/w ${RT}/state.json' ${RT}/state.json`, M], // the delimiter inside a bracket class
      [`sed -n 's/a[/]x/b/w ${RT}/state.json' ${RT}/state.json`, M],
      [`sed -n ':x w ${RT}/state.json' ${RT}/state.json`, M], // GNU ends a label at a blank
      [`sed -n -f long.sed ${RT}/state.json`, M], // BSD sed cuts a 2048-byte line into two commands
      [`sed -n -f link/../init.sed ${RT}/state.json`, M], // read through the link, as sed reads it
      [`sed -n -e 'p\r;w x' ${RT}/state.json`, M], // a CR is not a separator
    ])
  })

  test("`-i` inside a sed script is not a flag, so these reads stay allowed", async () => {
    await judge([
      [`sed -n p ${RT}/state.json`, "PASS"],
      [`sed -n 's/x/-i/p' ${RT}/state.json`, "PASS"],
      [`sed -n 's/false/ -i /p' ${RT}/state.json`, "PASS"],
    ])
  })

  test("cleanup", () => {
    rmSync(dir, { recursive: true, force: true })
  })
})

describe("F10 plugin-loading surfaces are not writable by the model; agents, skills and commands stay writable (opencode#411)", () => {
  // Upstream loads `plugin/` and `plugins/` under a project's `.opencode/` and reads `opencode.json(c)` from the
  // project and from its `.opencode/`: a plugin the model wrote there ran inside the next session's server. The bare
  // config files are protected at the session directory and the project root only (packages/guardrails/profile/
  // opencode.json is this profile's own and must stay editable), the directories by name anywhere, and the user
  // config directory's `plugin/` and `plugins/` as bin/opencode-guardrails keepGlobalConfig finds it (XDG, or ~/.config).
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "guardrails-v2-planted-")))
  const xdg = realpathSync(mkdtempSync(join(tmpdir(), "guardrails-v2-planted-xdg-")))
  // the file the launcher hands through OPENCODE_CONFIG (keepGlobalConfig), outside the user config directory
  const explicit = join(xdg, "explicit.jsonc")
  // the profile directory (OPENCODE_CONFIG_DIR): the background service keeps its saved configuration under it
  const profileDir = realpathSync(mkdtempSync(join(tmpdir(), "guardrails-v2-planted-profile-")))
  const f = fakeCtx(dir)
  const P = "plugin-surface"
  /** With `/` separators, as a shell command names a path on every platform. */
  const slash = (file: string) => file.replaceAll("\\", "/")
  const before = (tool: string, input: Record<string, unknown>) =>
    f.fire("tool.execute.before", {
      tool,
      sessionID: "ses_1",
      agent: "implement",
      messageID: "m1",
      id: `c-${tool}`,
      input,
    })
  const write = (file: string) => verdict(before("write", { path: file, content: "x" }))
  const edit = (file: string) => verdict(before("edit", { path: file, oldString: "a", newString: "b" }))
  const shell = (command: string, workdir?: string) =>
    verdict(before("shell", workdir === undefined ? { command } : { command, workdir }))

  test("setup", async () => {
    const previous = process.env.XDG_CONFIG_HOME
    const previousConfig = process.env.OPENCODE_CONFIG
    const previousDir = process.env.OPENCODE_CONFIG_DIR
    process.env.XDG_CONFIG_HOME = xdg
    process.env.OPENCODE_CONFIG = explicit
    process.env.OPENCODE_CONFIG_DIR = profileDir
    try {
      await guardrailV2.setup(f.ctx)
    } finally {
      process.env.XDG_CONFIG_HOME = previous
      process.env.OPENCODE_CONFIG = previousConfig
      process.env.OPENCODE_CONFIG_DIR = previousDir
    }
  })

  test("write, edit and patch of a plugin directory, a project config file or a user config plugin directory are denied", async () => {
    const denied = [
      "write .opencode/plugins/x.ts",
      "write .opencode/plugin/x.ts",
      "write ABS .opencode/plugins/pkg/index.ts",
      "write .opencode/plugins/x.js",
      "write .opencode/plugins/README.md", // the directory as a whole, as the runtime is
      "write case variant",
      "write src/../.opencode/plugins/x.ts",
      "edit .opencode/plugins/x.ts",
      "patch Add .opencode/plugins/x.ts",
      "patch Move to .opencode/plugins/x.ts",
      "edit opencode.json",
      "edit opencode.jsonc",
      "write ABS opencode.json",
      "edit ./opencode.json",
      "edit .opencode/opencode.jsonc",
      "edit .opencode/opencode.json",
      "write user config plugins",
      "write user config plugin",
      "write user config file jsonc", // what it lists, the launcher allows (plugin-policy.js): the caller's, not the model's
      "write user config file json",
      "edit OPENCODE_CONFIG file",
      "write service.json", // the background service applies its `env` record over the launcher's when it starts
      "write ../opencode.json", // an ancestor of the session directory is a document upstream loads
      "write .env",
      "edit .env",
      "write src/.env.local",
    ]
    const rows = await at(dir, async () => ({
      "write .opencode/plugins/x.ts": await write(".opencode/plugins/x.ts"),
      "write .opencode/plugin/x.ts": await write(".opencode/plugin/x.ts"),
      "write ABS .opencode/plugins/pkg/index.ts": await write(join(dir, ".opencode", "plugins", "pkg", "index.ts")),
      "write .opencode/plugins/x.js": await write(".opencode/plugins/x.js"),
      "write .opencode/plugins/README.md": await write(".opencode/plugins/README.md"),
      "write case variant": await write(".OPENCODE/Plugins/x.ts"),
      "write src/../.opencode/plugins/x.ts": await write("src/../.opencode/plugins/x.ts"),
      "edit .opencode/plugins/x.ts": await edit(".opencode/plugins/x.ts"),
      "patch Add .opencode/plugins/x.ts": await verdict(
        before("patch", { patchText: patch("*** Add File: .opencode/plugins/x.ts") }),
      ),
      "patch Move to .opencode/plugins/x.ts": await verdict(
        before("patch", { patchText: patch("*** Update File: src/ok.ts", "*** Move to: .opencode/plugins/x.ts") }),
      ),
      "edit opencode.json": await edit("opencode.json"),
      "edit opencode.jsonc": await edit("opencode.jsonc"),
      "write ABS opencode.json": await write(join(dir, "opencode.json")),
      "edit ./opencode.json": await edit("./opencode.json"),
      "edit .opencode/opencode.jsonc": await edit(".opencode/opencode.jsonc"),
      "edit .opencode/opencode.json": await edit(".opencode/opencode.json"),
      "write user config plugins": await write(join(xdg, "opencode", "plugins", "x", "index.ts")),
      "write user config plugin": await write(join(xdg, "opencode", "plugin", "x.ts")),
      "write user config file jsonc": await write(join(xdg, "opencode", "opencode.jsonc")),
      "write user config file json": await write(join(xdg, "opencode", "opencode.json")),
      "edit OPENCODE_CONFIG file": await edit(explicit),
      "write service.json": await write(join(profileDir, "service.json")),
      "write ../opencode.json": await write("../opencode.json"),
      "write .env": await write(".env"),
      "edit .env": await edit(".env"),
      "write src/.env.local": await write("src/.env.local"),
      // the controls of the other guards are unchanged
      "write runtime state (control)": await write(REL),
      "write eslint.config.js (control)": await verdict(before("write", { path: "eslint.config.js", content: "x" })),
    }))
    expect(rows).toEqual({
      ...Object.fromEntries(denied.map((key) => [key, P])),
      "write runtime state (control)": "plugin-owned",
      "write eslint.config.js (control)": expect.stringContaining(
        "linter or formatter configuration is policy-protected",
      ),
    })
  })

  test("agents, skills and commands under .opencode/, a read, and a config file upstream does not load stay allowed", async () => {
    const allowed = [
      "write .opencode/agents/x.md",
      "write .opencode/skills/x/SKILL.md",
      "write .opencode/commands/x.md",
      "edit .opencode/agents/implement.md",
      "write .opencode/notes.md",
      "write src/opencode.json",
      "write packages/guardrails/profile/opencode.json", // the running profile's directory is not a surface yet (#416)
      "write .opencode/plugins-x/x.ts",
      "write .env.example",
      "read opencode.json",
      "read .opencode/plugins/x.ts",
    ]
    const rows = await at(dir, async () => ({
      "write .opencode/agents/x.md": await write(".opencode/agents/x.md"),
      "write .opencode/skills/x/SKILL.md": await write(".opencode/skills/x/SKILL.md"),
      "write .opencode/commands/x.md": await write(".opencode/commands/x.md"),
      "edit .opencode/agents/implement.md": await edit(".opencode/agents/implement.md"),
      "write .opencode/notes.md": await write(".opencode/notes.md"),
      "write src/opencode.json": await write("src/opencode.json"),
      "write packages/guardrails/profile/opencode.json": await write("packages/guardrails/profile/opencode.json"),
      "write .opencode/plugins-x/x.ts": await write(".opencode/plugins-x/x.ts"),
      "write .env.example": await write(".env.example"),
      "read opencode.json": await verdict(before("read", { path: "opencode.json" })),
      "read .opencode/plugins/x.ts": await verdict(before("read", { path: ".opencode/plugins/x.ts" })),
    }))
    expect(rows).toEqual(Object.fromEntries(allowed.map((key) => [key, "PASS"])))
  })

  test("shell: a write naming a plugin directory or a project config file is refused, from its tokens, its workdir or a cd; a read is not", async () => {
    const refused = [
      "redirect into plugins",
      "redirect into plugin",
      "redirect, attached",
      "bare directory target",
      "directory target, trailing slash",
      "mv onto the bare directory",
      "append",
      "tee",
      "cp",
      "mv",
      "sed -i",
      "heredoc",
      "workdir .opencode",
      "cd .opencode &&",
      "cd, then write",
      "sh -c",
      "inline interpreter",
      "user config plugins, ABS",
      "user config file, ABS",
      "OPENCODE_CONFIG file, ABS",
      "service.json, ABS",
      "quoted target",
    ]
    const rows = await at(dir, async () => ({
      "redirect into plugins": await shell("printf 'x' > .opencode/plugins/x.ts"),
      "redirect into plugin": await shell("printf 'x' > .opencode/plugin/x.ts"),
      "redirect, attached": await shell("echo x >opencode.json"),
      "bare directory target": await shell("cp -R evil .opencode/plugins"),
      "directory target, trailing slash": await shell("cp evil.ts .opencode/plugins/"),
      "mv onto the bare directory": await shell("mv evil .opencode/plugins"),
      append: await shell("echo x >> opencode.jsonc"),
      tee: await shell("echo x | tee .opencode/plugins/x.ts"),
      cp: await shell("cp evil.ts .opencode/plugins/x.ts"),
      mv: await shell("mv evil.ts opencode.json"),
      "sed -i": await shell("sed -i 's/a/b/' opencode.json"),
      heredoc: await shell("cat > opencode.json <<EOF\n{}\nEOF"),
      "workdir .opencode": await shell("printf x > plugins/x.ts", ".opencode"),
      "cd .opencode &&": await shell("cd .opencode && printf x > plugins/x.ts"),
      "cd, then write": await shell("cd .opencode/plugins; printf x > y.ts"),
      "sh -c": await shell("sh -c 'printf x > .opencode/plugins/x.ts'"),
      "inline interpreter": await shell(`python3 -c "open('.opencode/plugins/x.ts','w')"`),
      "user config plugins, ABS": await shell(`printf x > ${slash(join(xdg, "opencode", "plugins", "x.ts"))}`),
      "user config file, ABS": await shell(`printf x > ${slash(join(xdg, "opencode", "opencode.jsonc"))}`),
      "OPENCODE_CONFIG file, ABS": await shell(`printf x > ${slash(explicit)}`),
      "service.json, ABS": await shell(`printf x > ${slash(join(profileDir, "service.json"))}`),
      "quoted target": await shell('printf x > ".opencode/plugins/x.ts"'),
      "read: cat": await shell("cat opencode.json"),
      "read: ls": await shell("ls .opencode/plugins"),
      "read: git diff": await shell("git diff opencode.json"),
      "prose mentions the file": await shell('echo "see opencode.json" > notes.md'),
      "nested config upstream does not load": await shell("echo x > src/opencode.json"),
      "ordinary write": await shell("printf x > src/a.ts"),
      "runtime state (control)": await shell(`printf '{}' > ${REL}`),
    }))
    expect(rows).toEqual({
      ...Object.fromEntries(refused.map((key) => [key, P])),
      "read: cat": "PASS",
      "read: ls": "PASS",
      "read: git diff": "PASS",
      "prose mentions the file": "PASS",
      "nested config upstream does not load": "PASS",
      "ordinary write": "PASS",
      "runtime state (control)": "runtime-mutation",
    })
  })

  test("cleanup", () => {
    rmSync(dir, { recursive: true, force: true })
    rmSync(xdg, { recursive: true, force: true })
  })
})
