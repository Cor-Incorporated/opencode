/**
 * F8 media gate: `generate_image` and `generate_video` send a model request that never reaches the session hooks the
 * gate sits on (core Generate.image / Generate.video), so until 2026-11-28 their models were the only ones an agent
 * could reach without the whitelist. Each tool asks permission for the model it resolved — the one the call named,
 * otherwise the one core picked — and the adapter denies that evaluation through the same 1.x gate the session hooks
 * use (`ctx.permission.hook("evaluate")`). The model is judged, never substituted.
 *
 * The real v2 entries (plugins/guardrail, plugins/team) are set up on fake ctxs that record every registration; the
 * guardrail's model catalog holds a few media models with the facts the tests need (type, status, price). The
 * whitelist is the profile's real model-policy.json, so a model removed from it turns these red.
 *
 * Run: bun test packages/guardrails/profile/src/v2/media-gate.test.ts
 */
import { afterAll, afterEach, describe, expect, setSystemTime, test } from "bun:test"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Ref } from "@opencode/core/model"
import guardrailV2, { admissionConfig } from "../../plugins/guardrail/index"
import teamV2 from "../../plugins/team/index"
import policy from "../../model-policy.json"
import guardrail from "../guardrail"
import { paid, paidMedia } from "../guardrail-patterns"
import { bridge, parseModelRef, v1Input } from "./adapter"

type Fn = (input: any) => Promise<void> | void

const start = Date.UTC(2026, 10, 4)
const ttl = 60_000
const textOnly = { input: ["text"], output: ["image"] }
const withImages = { input: ["text", "image"], output: ["image"] }
// What core reports for a model's cost: per-token text prices only, so a model priced per image or per second reads as 0.
const perToken = { input: 1.5, output: 9, cache: { read: 0, write: 0 } }
const zero = { input: 0, output: 0, cache: { read: 0, write: 0 } }

/** Catalog rows for the models the tests name; each one but `not-in-policy` is in the profile's whitelist. */
const catalog = [
  { id: "gpt-5.6-luna", providerID: "openai", type: "chat", status: "active", cost: [zero] },
  {
    id: "gpt-image-2.6-sunburst",
    providerID: "openai",
    type: "image",
    status: "active",
    cost: [zero],
    capabilities: withImages,
  },
  {
    id: "gpt-image-2",
    providerID: "openai",
    type: "image",
    status: "deprecated",
    cost: [zero],
    capabilities: withImages,
  },
  {
    id: "meta/muse-image",
    providerID: "openrouter",
    type: "image",
    status: "active",
    cost: [zero],
    capabilities: textOnly,
  },
  { id: "recraft/recraft-v4.1-flash-v2:free", providerID: "openrouter", type: "image", status: "active", cost: [zero] },
  { id: "gemini-omni-1.2-flash", providerID: "google", type: "video", status: "active", cost: [perToken] },
  { id: "not-in-policy", providerID: "openai", type: "image", status: "active", cost: [zero] },
]

const cleanups: (() => Promise<void>)[] = []

/** A recording 2.x ctx on a scratch directory; the guardrail keeps its state under that directory. */
function fakeCtx(opts: { read?: (types?: string[]) => unknown[] | Promise<unknown[]> } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "guardrails-media-"))
  const hooks = new Map<string, Fn[]>()
  const lists: (string[] | null)[] = []
  const reg = (key: string) => async (name: string, fn: Fn) => {
    hooks.set(`${key}.${name}`, [...(hooks.get(`${key}.${name}`) ?? []), fn])
    return { dispose: async () => {} }
  }
  const ctx = {
    app: { name: "opencode", version: "2.4.1", channel: "latest" },
    location: { directory, project: { id: "p", directory, canonical: directory } },
    options: {},
    session: {
      hook: reg("session"),
      get: async (input: { sessionID: string }) => ({ id: input.sessionID, permissions: [] }),
    },
    model: {
      // Like core's Model.available: no types asks for the chat models, a type list for those.
      list: async (input?: { types?: string[] }) => {
        lists.push(input?.types ?? null)
        const rows = ((await opts.read?.(input?.types)) ?? catalog) as typeof catalog
        return {
          data: rows.filter((model) => (input?.types ? input.types.includes(model.type) : model.type === "chat")),
        }
      },
    },
    permission: { hook: reg("permission") },
    tool: { hook: reg("tool"), transform: async () => ({ dispose: async () => {} }) },
    shell: { hook: async () => ({ dispose: async () => {} }) },
    event: {
      subscribe: () =>
        (async function* () {
          await new Promise<void>(() => {})
        })(),
    },
  }
  const fire = (name: string, input: unknown) =>
    (async () => {
      for (const fn of hooks.get(name) ?? []) await fn(input)
    })()
  cleanups.push(async () => rmSync(directory, { recursive: true, force: true }))
  return { ctx, fire, hooks, lists, directory }
}

/** What core hands the evaluate hook when a media tool asks permission for the model it resolved. */
const ask = (action: string, resource?: string, effect = "allow") => ({
  sessionID: "ses_1",
  agent: "implement",
  action,
  resources: resource === undefined ? [] : [resource],
  metadata: {},
  effect,
  message: undefined as string | undefined,
})

afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup()
})
afterEach(() => setSystemTime())

describe("F8 media gate: generate_image and generate_video go through the whitelist gate", () => {
  test("the catalog facts the tests rely on are the profile's own", () => {
    for (const model of catalog.filter((model) => model.id !== "not-in-policy"))
      expect(policy.provider[model.providerID]?.whitelist, model.id).toContain(model.id)
    expect(policy.provider.openai?.whitelist).not.toContain("not-in-policy")
    // A media model with no per-token text prices reads as cost 0: openai's are in `paid`, openrouter's in `paidMedia`,
    // and a free tier is in neither.
    expect(paid.openai.has("gpt-image-2.6-sunburst")).toBe(true)
    expect(paidMedia.openrouter.has("meta/muse-image")).toBe(true)
    expect(paidMedia.openrouter.has("recraft/recraft-v4.1-flash-v2:free")).toBe(false)
  })

  const f = fakeCtx()

  test("setup registers the gate on permission.evaluate next to the session hooks", async () => {
    await guardrailV2.setup(f.ctx)
    expect(f.hooks.get("permission.evaluate")).toHaveLength(1)
    for (const name of ["session.context", "session.compaction", "session.generate", "session.title"])
      expect(f.hooks.get(name), name).toHaveLength(1)
  })

  test("a model outside the whitelist is denied with the gate's message, whichever way the tool came to it", async () => {
    for (const action of ["generate_image", "generate_video"]) {
      const e = ask(action, "openai/not-in-policy")
      await f.fire("permission.evaluate", e)
      expect(e).toMatchObject({
        effect: "deny",
        message: "Guardrail policy blocked this action: openai/not-in-policy is not admitted by provider policy",
      })
    }
  })

  test("a deprecated or a free model is refused like a session request", async () => {
    const deprecated = ask("generate_image", "openai/gpt-image-2")
    await f.fire("permission.evaluate", deprecated)
    expect(deprecated).toMatchObject({ effect: "deny" })
    expect(deprecated.message).toMatch(/openai\/gpt-image-2 is preview-only/)
    const free = ask("generate_image", "openrouter/recraft/recraft-v4.1-flash-v2:free")
    await f.fire("permission.evaluate", free)
    expect(free).toMatchObject({ effect: "deny" })
    expect(free.message).toMatch(/free-tier/)
  })

  test("a model the catalog prices per image is not read as a free tier", async () => {
    // Core keeps per-token text prices only, so this one reads as cost 0 although it is billed; `paidMedia` says so.
    const e = ask("generate_image", "openrouter/meta/muse-image")
    await f.fire("permission.evaluate", e)
    expect(e).toEqual(ask("generate_image", "openrouter/meta/muse-image"))
  })

  test("an admitted model passes: effect and message are left as core computed them", async () => {
    for (const effect of ["allow", "ask"]) {
      const e = ask("generate_image", "openai/gpt-image-2.6-sunburst", effect)
      await f.fire("permission.evaluate", e)
      expect(e).toEqual(ask("generate_image", "openai/gpt-image-2.6-sunburst", effect))
    }
    const video = ask("generate_video", "google/gemini-omni-1.2-flash")
    await f.fire("permission.evaluate", video)
    expect(video).toEqual(ask("generate_video", "google/gemini-omni-1.2-flash"))
  })

  test("the media models are read from the catalog for their status and price", () => {
    expect(f.lists).toEqual([null, ["image", "video"]])
  })

  test("a resource that names no model is denied: the gate cannot admit a model it is not told", async () => {
    for (const resource of [undefined, "", "no-slash", "openai/", "a#b/c", "openai/m#", "openai/m#a#b"]) {
      const e = ask("generate_image", resource)
      await f.fire("permission.evaluate", e)
      expect(e.effect, String(resource)).toBe("deny")
      expect(e.message, String(resource)).toMatch(
        /Guardrail policy blocked this action: generate_image did not name the model it would run/,
      )
    }
  })

  test("the session hooks still gate their own requests", async () => {
    await expect(
      f.fire("session.context", {
        sessionID: "ses_1",
        agent: "implement",
        model: { id: "not-in-policy", providerID: "openai" },
      }),
    ).rejects.toThrow(/not admitted by provider policy/)
  })

  test("a refused evaluation leaves the guardrail.block row of the 1.x gate", async () => {
    const e = ask("generate_video", "openai/not-in-policy")
    await f.fire("permission.evaluate", e)
    const rows = readFileSync(join(f.directory, ".opencode", "guardrails", "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((event) => event.type === "guardrail.block")
    expect(rows.at(-1)).toMatchObject({ tool: "chat.params", model: "not-in-policy", provider: "openai" })
  })

  test("a missing admission policy keeps the media gate closed like the session hooks", async () => {
    const missing = fakeCtx()
    const input = v1Input(missing.ctx)
    const hooks = await guardrail.server(input)
    const cleanup = await bridge(missing.ctx, hooks, { input, config: admissionConfig(missing.directory) })
    try {
      const named = ask("generate_image", "openai/gpt-image-2.6-sunburst")
      await missing.fire("permission.evaluate", named)
      expect(named.effect).toBe("deny")
      expect(named.message).toMatch(/Guardrail model policy unavailable/)
      const unnamed = ask("generate_image")
      await missing.fire("permission.evaluate", unnamed)
      expect(unnamed.effect).toBe("deny")
    } finally {
      await cleanup()
    }
  })
})

describe("F8 media gate: what reaches the 1.x gate", () => {
  async function spied(hooks: Record<string, Fn>) {
    const f = fakeCtx()
    const input = v1Input(f.ctx)
    await bridge(f.ctx, hooks, { input, config: policy })
    return f
  }

  test("the model with its variant, and the session and agent of the call", async () => {
    const seen: any[] = []
    const f = await spied({ "chat.params": async (item: any) => void seen.push(item) })
    await f.fire("permission.evaluate", ask("generate_image", "openai/gpt-image-2.6-sunburst#high"))
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({
      sessionID: "ses_1",
      agent: "implement",
      model: { providerID: "openai", id: "gpt-image-2.6-sunburst", variant: "high" },
    })
    await f.fire("permission.evaluate", ask("generate_video", "google/gemini-omni-1.2-flash"))
    expect(seen[1]).toMatchObject({ model: { providerID: "google", id: "gemini-omni-1.2-flash", status: "active" } })
  })

  test("other actions never reach it, whatever their resource", async () => {
    const seen: any[] = []
    const f = await spied({ "chat.params": async (item: any) => void seen.push(item) })
    for (const action of ["read", "edit", "shell", "webfetch", "generate_text", "constructor", "toString", ""])
      await f.fire("permission.evaluate", ask(action, "openai/not-in-policy"))
    expect(seen).toEqual([])
  })

  test("the names upstream registered before its rename of 2026-11-22 are gated the same way", async () => {
    const seen: any[] = []
    const f = await spied({ "chat.params": async (item: any) => void seen.push(item) })
    for (const action of ["image_generate", "experimental_image_generate", "experimental_video_generate"]) {
      const e = ask(action, "openai/gpt-image-2.6-sunburst")
      await f.fire("permission.evaluate", e)
      expect(e, action).toEqual(ask(action, "openai/gpt-image-2.6-sunburst"))
    }
    expect(seen).toHaveLength(3)
  })

  test("a refusal without a message still denies", async () => {
    const f = await spied({ "chat.params": async () => Promise.reject(new Error("")) })
    const e = ask("generate_image", "openai/gpt-image-2.6-sunburst")
    await f.fire("permission.evaluate", e)
    expect(e).toEqual({ ...ask("generate_image", "openai/gpt-image-2.6-sunburst"), effect: "deny", message: "" })
  })
})

describe("F8 media gate: the catalog behind the gate", () => {
  test("a failed read of the media models keeps the last ones: their status stays known and the whitelist still decides", async () => {
    setSystemTime(new Date(start))
    let failing = false
    const f = fakeCtx({
      read: (types) => {
        if (types && failing) throw new Error("catalog unavailable")
        return catalog
      },
    })
    await guardrailV2.setup(f.ctx)
    const evaluate = async () => {
      const e = ask("generate_image", "openai/gpt-image-2")
      await f.fire("permission.evaluate", e)
      return e
    }
    // The model is whitelisted and in `paid`: only its status, read from the catalog, refuses it.
    expect((await evaluate()).message).toMatch(/preview-only/)
    failing = true
    setSystemTime(new Date(start + ttl + 1))
    const after = await evaluate()
    expect(f.lists).toEqual([null, ["image", "video"], null, ["image", "video"]])
    expect(after.effect).toBe("deny")
    expect(after.message).toMatch(/preview-only/)
    const outside = ask("generate_image", "openai/not-in-policy")
    await f.fire("permission.evaluate", outside)
    expect(outside.message).toMatch(/not admitted by provider policy/)
    // The chat models are a read of their own, so the session hooks are not held back by it.
    await f.fire("session.context", {
      sessionID: "ses_1",
      agent: "implement",
      model: { id: "gpt-5.6-luna", providerID: "openai" },
    })
  })

  test("callers that arrive during a read wait for it and share it", async () => {
    setSystemTime(new Date(start))
    const f = fakeCtx({
      read: async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 20))
        return catalog
      },
    })
    await guardrailV2.setup(f.ctx)
    // The first call starts the read; the other two arrive while it runs. Judged on the empty rows from before it, the
    // deprecated model would pass as active.
    const calls = [
      ask("generate_image", "openai/gpt-image-2"),
      ask("generate_video", "google/gemini-omni-1.2-flash"),
      ask("generate_image", "openai/gpt-image-2"),
    ]
    await Promise.all(calls.map((call) => f.fire("permission.evaluate", call)))
    expect(calls.map((call) => call.effect)).toEqual(["deny", "allow", "deny"])
    expect(calls[2].message).toMatch(/preview-only/)
    expect(f.lists).toEqual([null, ["image", "video"]])
  })
})

describe("F8 media gate: only the plugin that owns the admission policy gates media", () => {
  const chat = { sessionID: "ses_1", agent: "implement", model: { id: "gpt-5.6-luna", providerID: "openai" } }

  test("the team plugin's bridge registers no media gate and reads the chat models only", async () => {
    const f = fakeCtx()
    await teamV2.setup(f.ctx)
    expect(f.hooks.has("permission.evaluate")).toBe(false)
    await f.fire("session.context", chat)
    expect(f.lists).toEqual([null])
  })

  test("both packaged plugins on one ctx leave exactly one media gate, the guardrail's", async () => {
    const f = fakeCtx()
    await guardrailV2.setup(f.ctx)
    await teamV2.setup(f.ctx)
    expect(f.hooks.get("permission.evaluate")).toHaveLength(1)
    const e = ask("generate_image", "openai/not-in-policy")
    await f.fire("permission.evaluate", e)
    expect(e.effect).toBe("deny")
    expect(e.message).toMatch(/not admitted by provider policy/)
  })

  test("a CLI that offers no permission hook is reported on stderr and the rest of the gate still registers", async () => {
    const f = fakeCtx()
    delete (f.ctx as { permission?: unknown }).permission
    await expect(guardrailV2.setup(f.ctx)).resolves.toBeFunction()
    expect(f.hooks.has("permission.evaluate")).toBe(false)
    expect(f.hooks.get("session.context")).toHaveLength(1)
  })
})

describe("PAIR: the core facts the media gate rests on", () => {
  // Pinned by string like the path pins in adapter.test.ts: an upstream rename, a tool that stops naming its model, or
  // a new tool that sends media requests turns these red instead of leaving the gate silently off.
  const packages = join(import.meta.dir, "..", "..", "..", "..")
  const src = (file: string) => readFileSync(join(packages, file), "utf-8")
  const asksFor = (text: string) => text.search(/yield\* permission\.assert\(\{\s*action: name,\s*resources: \[ref\],/)

  test("both media tools ask permission for the model they resolved, as the resource of their own action, before the paid call", () => {
    const image = src("core/src/tool/plugin/image-generate.ts")
    const video = src("core/src/tool/plugin/video-generate.ts")
    expect(image).toContain('export const name = "generate_image"')
    expect(video).toContain('export const name = "generate_video"')
    const imageRef = image.indexOf('const ref = `${model.providerID}/${model.id}${variant ? `#${variant}` : ""}`')
    const videoRef = video.indexOf("const ref = `${model.providerID}/${model.id}`")
    expect(imageRef).toBeGreaterThan(
      image.indexOf("const resolved = yield* resolveModel(input.model, context.sessionID"),
    )
    expect(videoRef).toBeGreaterThan(video.indexOf("const model = yield* resolveModel(input.model, context.sessionID)"))
    expect(asksFor(image)).toBeGreaterThan(imageRef)
    expect(asksFor(video)).toBeGreaterThan(videoRef)
    expect(image.indexOf(".image({")).toBeGreaterThan(asksFor(image))
    expect(video.indexOf("const started = yield* videos.start(")).toBeGreaterThan(asksFor(video))
  })

  test("they are the only tools that send an image or video request", () => {
    const tools = readdirSync(join(packages, "core", "src", "tool", "plugin")).filter((file) => file.endsWith(".ts"))
    const senders = tools.filter((file) =>
      /\bgenerate\s*\.image\(|Generate\.Service|VideoGeneration\.Service/.test(src(`core/src/tool/plugin/${file}`)),
    )
    expect(senders.sort()).toEqual(["image-generate.ts", "video-generate.ts"])
  })

  test("core runs the evaluate hooks before it decides, and a deny carries the hook's message", () => {
    const permission = src("core/src/permission.ts")
    expect(permission).toMatch(
      /hooks\.trigger\("permission", "evaluate", \{\s*sessionID: input\.sessionID,\s*agent: input\.agent,\s*action: input\.action,\s*resources: input\.resources,/,
    )
    expect(permission).toMatch(
      /if \(result\.effect === "deny"\) \{\s*return yield\* new BlockedError\(\{[\s\S]*?reason: result\.message,/,
    )
    // The promise plugin API hands the hook the evaluation object itself, so a write to `effect` is what core reads.
    expect(src("plugin/src/promise/adapter.ts")).toContain(
      "register(host.permission.hook(name, (event) => Effect.promise(() => Promise.resolve(callback(event))))),",
    )
    expect(src("plugin/src/promise/permission.ts")).toContain("readonly evaluate: PermissionEvaluation")
  })

  test("the catalog lists the chat models unless types are named", () => {
    expect(src("core/src/plugin/host.ts")).toContain("list: (input) => response(models.available(input?.types)),")
  })

  test("parseModelRef reads a model reference exactly as core's Model.Ref.parse does", () => {
    const inputs = [
      "openai/gpt-image-2.6-sunburst",
      "openrouter/vendor/model#hi",
      "openai/m#",
      "openai/m#a#b",
      "a#b/c",
      "/model",
      "openai/",
      "nonsense",
      "",
    ]
    for (const input of inputs) {
      let core: unknown
      try {
        core = Ref.parse(input)
      } catch {
        core = undefined
      }
      expect(parseModelRef(input), JSON.stringify(input)).toEqual(core)
    }
  })
})
