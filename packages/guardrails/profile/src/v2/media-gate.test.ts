/**
 * F8 media gate: `generate_image` and `generate_video` send a model request that never reaches the session hooks the
 * gate sits on (core Generate.image / Generate.video), so until 2026-11-28 their models were the only ones an agent
 * could reach without the whitelist. The 2.x adapter gates both tools on tool.execute.before: a call that names a
 * model is judged on it; one that names none gets the admitted model written in that core would have picked.
 *
 * The real v2 entry (plugins/guardrail) is set up on a fake ctx that records every registration; its model catalog
 * holds a few media models with the facts the tests need (type, status, price, input modalities). The whitelist is
 * the profile's real model-policy.json, so a model removed from it turns these red.
 *
 * Run: bun test packages/guardrails/profile/src/v2/media-gate.test.ts
 */
import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import guardrailV2, { admissionConfig } from "../../plugins/guardrail/index"
import policy from "../../model-policy.json"
import guardrail from "../guardrail"
import { bridge, defaultMediaModel, parseModelRef, v1Input } from "./adapter"

type Fn = (input: any) => Promise<void> | void

const paid = { input: 0.25, output: 0, cache: { read: 0, write: 0 } }
const free = { input: 0, output: 0, cache: { read: 0, write: 0 } }
const textOnly = { input: ["text"], output: ["image"] }
const withImages = { input: ["text", "image"], output: ["image"] }

/** Catalog facts for the media models the tests name; each one is in the profile's whitelist. */
const catalog = [
  {
    id: "gpt-image-2.6-sunburst",
    providerID: "openai",
    type: "image",
    status: "active",
    cost: [paid],
    capabilities: withImages,
  },
  {
    id: "gpt-image-2",
    providerID: "openai",
    type: "image",
    status: "deprecated",
    cost: [paid],
    capabilities: withImages,
  },
  {
    id: "gemini-3.1-flash-lite-image",
    providerID: "google",
    type: "image",
    status: "active",
    cost: [paid],
    capabilities: textOnly,
  },
  {
    id: "recraft/recraft-v4.1-flash-v2:free",
    providerID: "openrouter",
    type: "image",
    status: "active",
    cost: [free],
    capabilities: withImages,
  },
  {
    id: "gemini-omni-1.2-flash",
    providerID: "google",
    type: "video",
    status: "active",
    cost: [paid],
    capabilities: textOnly,
  },
  {
    id: "not-in-policy",
    providerID: "openai",
    type: "image",
    status: "active",
    cost: [paid],
    capabilities: withImages,
  },
]
const admitted = (model: (typeof catalog)[number]) =>
  policy.provider[model.providerID]?.whitelist.includes(model.id) ?? false

const cleanups: (() => Promise<void>)[] = []

/** A recording 2.x ctx on a scratch directory; the guardrail keeps its state under that directory. */
function fakeCtx(opts: { models?: unknown[]; providerID?: string } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "guardrails-media-"))
  const hooks = new Map<string, Fn[]>()
  const lists: (string[] | null)[] = []
  const providerID = opts.providerID
  const ctx = {
    app: { name: "opencode", version: "2.4.1", channel: "latest" },
    location: { directory, project: { id: "p", directory, canonical: directory } },
    options: {},
    session: {
      hook: async (name: string, fn: Fn) => {
        hooks.set(`session.${name}`, [...(hooks.get(`session.${name}`) ?? []), fn])
        return { dispose: async () => {} }
      },
      get: async (input: { sessionID: string }) => ({
        id: input.sessionID,
        model: providerID === undefined ? undefined : { providerID, modelID: "gemini-4-hydrogen" },
        permissions: [],
      }),
    },
    model: {
      // Like core's Model.available: no types asks for the chat models, a type list for those.
      list: async (input?: { types?: string[] }) => {
        lists.push(input?.types ?? null)
        const models = opts.models ?? catalog.filter((model) => model.id !== "not-in-policy")
        return {
          data: models.filter((model) => (input?.types ? input.types.includes(model.type!) : model.type === "chat")),
        }
      },
    },
    tool: {
      hook: async (name: string, fn: Fn) => {
        hooks.set(`tool.${name}`, [...(hooks.get(`tool.${name}`) ?? []), fn])
        return { dispose: async () => {} }
      },
      transform: async () => ({ dispose: async () => {} }),
    },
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
  return { ctx, fire, hooks, lists }
}

const call = (tool: string, input: Record<string, unknown>) => ({
  tool,
  input,
  sessionID: "ses_1",
  agent: "implement",
  id: "c1",
})

afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup()
})

describe("media gate helpers", () => {
  test("parseModelRef reads providerID/modelID[#variant] the way core does", () => {
    expect(parseModelRef("openai/gpt-image-2.6-sunburst")).toEqual({
      providerID: "openai",
      id: "gpt-image-2.6-sunburst",
    })
    expect(parseModelRef("openrouter/vendor/model#hi")).toEqual({
      providerID: "openrouter",
      id: "vendor/model",
      variant: "hi",
    })
    expect(parseModelRef("nonsense")).toBeUndefined()
    expect(parseModelRef("/model")).toBeUndefined()
    expect(parseModelRef("openai/")).toBeUndefined()
  })

  test("defaultMediaModel picks the session's provider first, otherwise the first admitted model of the type", () => {
    expect(defaultMediaModel(catalog, "image", { providerID: "openai" }, admitted)?.id).toBe("gpt-image-2.6-sunburst")
    expect(defaultMediaModel(catalog, "image", { providerID: "google" }, admitted)?.id).toBe(
      "gemini-3.1-flash-lite-image",
    )
    expect(defaultMediaModel(catalog, "image", {}, admitted)?.id).toBe("gpt-image-2.6-sunburst")
    expect(defaultMediaModel(catalog, "video", { providerID: "openai" }, admitted)?.id).toBe("gemini-omni-1.2-flash")
  })

  test("defaultMediaModel skips the models the call cannot use and the ones the policy does not admit", () => {
    // An image call that passes images needs a model that takes them: google's takes none here.
    expect(defaultMediaModel(catalog, "image", { providerID: "google", images: true }, admitted)?.id).toBe(
      "gpt-image-2.6-sunburst",
    )
    const notOpenai = (model: (typeof catalog)[number]) => admitted(model) && model.providerID !== "openai"
    expect(defaultMediaModel(catalog, "image", { providerID: "openai" }, notOpenai)?.id).toBe(
      "gemini-3.1-flash-lite-image",
    )
    expect(defaultMediaModel(catalog, "video", {}, () => false)).toBeUndefined()
  })
})

describe("F8 media gate: generate_image and generate_video go through the whitelist gate", () => {
  test("the catalog facts the tests rely on are the profile's own", () => {
    for (const model of catalog.filter((model) => model.id !== "not-in-policy"))
      expect(policy.provider[model.providerID]?.whitelist, model.id).toContain(model.id)
    expect(policy.provider.openai?.whitelist).not.toContain("not-in-policy")
  })

  const f = fakeCtx({ providerID: "google" })
  let stop: (() => Promise<void>) | undefined

  test("setup registers the gate on tool.execute.before next to the session hooks", async () => {
    stop = await guardrailV2.setup(f.ctx)
    expect(f.hooks.has("tool.execute.before")).toBe(true)
    expect(f.hooks.has("session.context")).toBe(true)
  })

  test("a call that names a model outside the whitelist is blocked", async () => {
    await expect(
      f.fire("tool.execute.before", call("generate_image", { prompt: "a cat", model: "openai/not-in-policy" })),
    ).rejects.toThrow(/Guardrail policy blocked this action: openai\/not-in-policy is not admitted by provider policy/)
  })

  test("a call that names a deprecated or a free model is refused like a session request", async () => {
    await expect(
      f.fire("tool.execute.before", call("generate_image", { prompt: "a cat", model: "openai/gpt-image-2" })),
    ).rejects.toThrow(/openai\/gpt-image-2 is preview-only/)
    await expect(
      f.fire(
        "tool.execute.before",
        call("generate_image", { prompt: "a cat", model: "openrouter/recraft/recraft-v4.1-flash-v2:free" }),
      ),
    ).rejects.toThrow(/free-tier/)
  })

  test("a call that names an admitted model passes unchanged", async () => {
    const e = call("generate_image", { prompt: "a cat", model: "openai/gpt-image-2.6-sunburst" })
    await f.fire("tool.execute.before", e)
    expect(e.input).toEqual({ prompt: "a cat", model: "openai/gpt-image-2.6-sunburst" })
  })

  test("the catalog is read for the image and video models too: a call without types lists chat models only", async () => {
    // Core's Model.available answers chat models unless types are named, so the status and price of a media model
    // are unknown unless the adapter asks for them (a deprecated one would then pass as active).
    const fresh = fakeCtx({ providerID: "google" })
    const stopFresh = await guardrailV2.setup(fresh.ctx)
    try {
      await fresh.fire(
        "tool.execute.before",
        call("generate_video", { prompt: "waves", model: "google/gemini-omni-1.2-flash" }),
      )
      expect(fresh.lists).toContainEqual(["image", "video"])
    } finally {
      await stopFresh()
    }
  })

  test("a call that names no model gets the session's admitted image model written in, then passes the gate", async () => {
    const e = call("generate_image", { prompt: "a cat" })
    await f.fire("tool.execute.before", e)
    expect(e.input).toEqual({ prompt: "a cat", model: "google/gemini-3.1-flash-lite-image" })
  })

  test("an image call that passes images gets a model that takes them", async () => {
    const e = call("generate_image", { prompt: "a cat", images: ["/tmp/cat.png"] })
    await f.fire("tool.execute.before", e)
    expect(e.input).toEqual({ prompt: "a cat", images: ["/tmp/cat.png"], model: "openai/gpt-image-2.6-sunburst" })
  })

  test("generate_video picks from the video models", async () => {
    const e = call("generate_video", { prompt: "waves" })
    await f.fire("tool.execute.before", e)
    expect(e.input).toEqual({ prompt: "waves", model: "google/gemini-omni-1.2-flash" })
  })

  test("a model string the catalog cannot parse is left to the tool", async () => {
    const e = call("generate_image", { prompt: "a cat", model: "no-slash" })
    await f.fire("tool.execute.before", e)
    expect(e.input).toEqual({ prompt: "a cat", model: "no-slash" })
  })

  test("other tools are not touched", async () => {
    const e = call("read", { path: "notes.md" })
    await f.fire("tool.execute.before", e)
    expect(e.input).toEqual({ path: "notes.md" })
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

  afterAll(async () => {
    await stop?.()
  })
})

describe("F8 media gate without an admitted model", () => {
  test("with no admitted model of the type the call names core's own pick and is refused on it", async () => {
    // Only image models outside the whitelist are on offer; the admitted video model stays for the named call.
    const models = catalog.filter((model) => model.type !== "image" || !admitted(model))
    const blocked = fakeCtx({ models, providerID: "openai" })
    const stop = await guardrailV2.setup(blocked.ctx)
    try {
      const e = call("generate_image", { prompt: "a cat" })
      await expect(blocked.fire("tool.execute.before", e)).rejects.toThrow(
        /Guardrail policy blocked this action: openai\/not-in-policy is not admitted by provider policy/,
      )
      // The refusal is the 1.x gate's: it leaves the same ledger row as any other blocked model request.
      const rows = readFileSync(join(blocked.ctx.location.directory, ".opencode", "guardrails", "events.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter((event) => event.type === "guardrail.block")
      expect(rows.at(-1)).toMatchObject({ tool: "chat.params", model: "not-in-policy", provider: "openai" })
      const video = call("generate_video", { prompt: "waves", model: "google/gemini-omni-1.2-flash" })
      await blocked.fire("tool.execute.before", video)
      expect(video.input).toEqual({ prompt: "waves", model: "google/gemini-omni-1.2-flash" })
    } finally {
      await stop()
    }
  })

  test("a missing admission policy keeps the media gate closed like the session hooks", async () => {
    const missing = fakeCtx()
    const input = v1Input(missing.ctx)
    const hooks = await guardrail.server(input)
    const cleanup = await bridge(missing.ctx, hooks, { input, config: admissionConfig(missing.ctx.location.directory) })
    try {
      await expect(
        missing.fire(
          "tool.execute.before",
          call("generate_image", { prompt: "a cat", model: "openai/gpt-image-2.6-sunburst" }),
        ),
      ).rejects.toThrow(/Guardrail model policy unavailable/)
      await expect(missing.fire("tool.execute.before", call("generate_image", { prompt: "a cat" }))).rejects.toThrow(
        /Guardrail model policy unavailable/,
      )
    } finally {
      await cleanup()
    }
  })
})
