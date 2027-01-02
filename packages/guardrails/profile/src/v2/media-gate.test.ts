/**
 * F8 media gate: `generate_image` and `generate_video` send a model request that never reaches the session hooks the
 * gate sits on (core Generate.image / Generate.video), so until 2026-11-28 their models were the only ones an agent
 * could reach without the whitelist. Each tool asks permission for the model it resolved — the one the call named,
 * otherwise the one core picked — and the adapter denies that evaluation through the same 1.x gate the session hooks
 * use (`ctx.permission.hook("evaluate")`). The model is matched in the catalog and judged as it is, never substituted;
 * a request that is not exactly one catalog model of the tool's type, or one that configuration sends elsewhere, is
 * refused rather than guessed.
 *
 * The real v2 entries (plugins/guardrail, plugins/team) are set up on fake ctxs that record every registration; the
 * guardrail's model catalog holds a few media models with the facts the tests need (type, status, price, variants,
 * overlays). The whitelist is the profile's real model-policy.json, so a model removed from it turns these red.
 *
 * Run: bun test packages/guardrails/profile/src/v2/media-gate.test.ts
 */
import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, test } from "bun:test"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import guardrailV2, { admissionConfig } from "../../plugins/guardrail/index"
import teamV2 from "../../plugins/team/index"
import policy from "../../model-policy.json"
import guardrail from "../guardrail"
import { paid, paidMedia } from "../guardrail-patterns"
import { bridge, modelRefs, v1Input } from "./adapter"

type Fn = (input: any) => Promise<void> | void

const start = Date.UTC(2026, 10, 4)
const ttl = 60_000
const textOnly = { input: ["text"], output: ["image"] }
const withImages = { input: ["text", "image"], output: ["image"] }
// Older hosts reported a zero tier for missing text prices. Current hosts return an empty tier list.
const perToken = { input: 1.5, output: 9, cache: { read: 0, write: 0 } }
const zero = { input: 0, output: 0, cache: { read: 0, write: 0 } }
const image = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  providerID: "openai",
  type: "image",
  status: "active",
  cost: [zero],
  ...extra,
})

/** Catalog rows for the models the tests name. `outside` ones are not in the profile's whitelist, by design. */
const outside = [
  "not-in-policy",
  "not-in-policy-video",
  "gpt-image-2.6-sunburst#x",
  "remapped-image",
  "body-remapped",
  "settings-remapped",
  "native-remapped",
  "options-remapped",
  "extra-remapped",
  "native-back",
  "options-back",
  "native-over-options",
  "options-under-native",
  "body-over-extra",
  "vid-var",
  "variant-flip",
  "default-flip",
  "dup",
  "dup#v",
  "gpt-image-2.6-sunburst#high",
  "star*model",
]
const catalog = [
  { id: "gpt-5.6-luna", providerID: "openai", type: "chat", status: "active", cost: [zero] },
  image("gpt-image-2.6-sunburst", { capabilities: withImages, variants: [{ id: "high" }, { id: "low" }] }),
  image("gpt-image-2", { status: "deprecated", capabilities: withImages }),
  {
    id: "meta/muse-image",
    providerID: "openrouter",
    type: "image",
    status: "active",
    cost: [],
    capabilities: textOnly,
  },
  { id: "recraft/recraft-v4.1-flash-v2:free", providerID: "openrouter", type: "image", status: "active", cost: [zero] },
  { id: "gemini-omni-1.2-flash", providerID: "google", type: "video", status: "active", cost: [perToken] },
  // Whitelisted and unclassified (the catalog gives it no price): a cost set on the row must not make it billed.
  { id: "runway/aleph-2", providerID: "openrouter", type: "video", status: "active", cost: [perToken] },
  image("not-in-policy"),
  { id: "not-in-policy-video", providerID: "google", type: "video", status: "active", cost: [perToken] },
  // An id with a `#` in it, which core's own reference parser would read as a model and a variant.
  image("gpt-image-2.6-sunburst#x"),
  // Public ids that configuration sends elsewhere: by `modelID`, by the request body, by a provider option.
  image("remapped-image", { modelID: "gpt-image-2-pro" }),
  image("body-remapped", { body: { model: "gpt-image-2-pro" } }),
  image("settings-remapped", { settings: { model: "gpt-image-2-pro" } }),
  // The channels core merges into the request after the model id: `native`, the earlier `providerOptions`, `extraBody`.
  image("native-remapped", { settings: { native: { model: "gpt-image-2-pro" } } }),
  image("options-remapped", { settings: { providerOptions: { model: "gpt-image-2-pro" } } }),
  image("extra-remapped", { settings: { extraBody: { model: "gpt-image-2-pro" } } }),
  // `native` wins over the flat key, as core spreads it: a flat remap that `native` names back is the public id.
  image("native-back", { settings: { model: "gpt-image-2-pro", native: { model: "native-back" } } }),
  // Each precedence on its own: providerOptions over flat, native over providerOptions, body over extraBody.
  image("options-back", { settings: { model: "gpt-image-2-pro", providerOptions: { model: "options-back" } } }),
  image("native-over-options", {
    settings: { providerOptions: { model: "gpt-image-2-pro" }, native: { model: "native-over-options" } },
  }),
  image("options-under-native", {
    settings: { providerOptions: { model: "options-under-native" }, native: { model: "gpt-image-2-pro" } },
  }),
  image("body-over-extra", { body: { model: "body-over-extra" }, settings: { extraBody: { model: "gpt-image-2-pro" } } }),
  // A video model with a variant: upstream names the variant for video too.
  { id: "vid-var", providerID: "google", type: "video", status: "active", cost: [perToken], variants: [{ id: "hq" }] },
  // A variant's overlay wins over the model's, and `#default` selects no variant at all.
  image("variant-flip", {
    body: { model: "gpt-image-2-pro" },
    variants: [{ id: "back", body: { model: "variant-flip" } }],
  }),
  image("default-flip", { variants: [{ id: "default", body: { model: "gpt-image-2-pro" } }] }),
  // Two image models whose reference core would spell the same way.
  image("dup", { variants: [{ id: "v" }] }),
  image("dup#v"),
  // A video model spelled like a variant of the image model above, and an id with a wildcard character in it.
  { id: "gpt-image-2.6-sunburst#high", providerID: "openai", type: "video", status: "active", cost: [zero] },
  image("star*model"),
]

const cleanups: (() => Promise<void>)[] = []

/** A recording 2.x ctx on a scratch directory; the guardrail keeps its state under that directory. */
function fakeCtx(
  opts: {
    read?: (types?: string[]) => unknown[] | Promise<unknown[]>
    providerSettings?: Record<string, unknown>
    providerFails?: boolean
  } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), "guardrails-media-"))
  const hooks = new Map<string, Fn[]>()
  const lists: (string[] | null)[] = []
  const queue: unknown[] = []
  let wake: (() => void) | undefined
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
    provider: {
      // The 2.x call answers `{ location, data }`.
      get: async (input: { providerID: string }) => {
        if (opts.providerFails) throw new Error("provider service unavailable")
        return { location: {}, data: { id: input.providerID, settings: opts.providerSettings?.[input.providerID] } }
      },
    },
    permission: { hook: reg("permission") },
    tool: { hook: reg("tool"), transform: async () => ({ dispose: async () => {} }) },
    shell: { hook: async () => ({ dispose: async () => {} }) },
    event: {
      subscribe: () =>
        (async function* () {
          for (;;) {
            if (queue.length) {
              yield queue.shift()
              continue
            }
            await new Promise<void>((resolve) => (wake = resolve))
          }
        })(),
    },
  }
  const fire = (name: string, input: unknown) =>
    (async () => {
      for (const fn of hooks.get(name) ?? []) await fn(input)
    })()
  const emit = (event: unknown) => {
    queue.push(event)
    wake?.()
  }
  const state = async () => JSON.parse(readFileSync(join(directory, ".opencode", "guardrails", "state.json"), "utf8"))
  /** The ledger rows of one type, oldest first; none yet is an empty list. */
  const ledger = async (type: string) => {
    let text = ""
    try {
      text = readFileSync(join(directory, ".opencode", "guardrails", "events.jsonl"), "utf8")
    } catch {}
    return text
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((event) => event.type === type)
  }
  cleanups.push(async () => rmSync(directory, { recursive: true, force: true }))
  return { ctx, fire, emit, hooks, lists, directory, state, ledger }
}

/** What core hands the evaluate hook when a tool asks permission; a media tool names the model it resolved. */
const ask = (action: string, resource?: string, effect = "allow") => ({
  sessionID: "ses_1",
  agent: "implement",
  action,
  resources: resource === undefined ? [] : [resource],
  metadata: {},
  effect,
  message: undefined as string | undefined,
})
/** Fire one evaluation and return it. */
async function evaluate(f: ReturnType<typeof fakeCtx>, action: string, resource?: string, effect = "allow") {
  const e = ask(action, resource, effect)
  await f.fire("permission.evaluate", e)
  return e
}
const chat = { sessionID: "ses_1", agent: "implement", model: { id: "gpt-5.6-luna", providerID: "openai" } }

afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup()
})
afterEach(() => setSystemTime())

test("classify accepts inline input but refuses file paths and URLs before a provider can receive them", async () => {
  const f = fakeCtx()
  await guardrailV2.setup(f.ctx)
  const before = (input: Record<string, unknown>) =>
    f.fire("tool.execute.before", {
      tool: "classify",
      sessionID: "ses_1",
      agent: "implement",
      messageID: "m1",
      id: "c-classify",
      input,
    })
  const inline = { input: "sample text", questions: [{ type: "predicate", name: "a", instructions: "A" }] }
  await before(inline)
  expect(await f.ledger("guardrail.block")).toHaveLength(0)
  await expect(before({ files: [".opencode/guardrails/state.json"], questions: inline.questions })).rejects.toThrow(
    /classify.*files/,
  )
  await expect(before({ ...inline, files: ["https://example.invalid/private"] })).rejects.toThrow(/classify.*files/)
  const rows = await f.ledger("guardrail.block")
  expect(rows).toHaveLength(2)
  for (const row of rows) {
    expect(row).toMatchObject({ rule: "classify", decision: "deny" })
    expect(JSON.stringify(row)).not.toMatch(/state\.json|example\.invalid|sample text/)
  }
})

test("a project allow or ask cannot re-enable Code Mode API access in a guarded session", async () => {
  const f = fakeCtx()
  await guardrailV2.setup(f.ctx)
  for (const effect of ["allow", "ask"]) {
    const request = ask("opencode_api", "POST /api/session/ses_fixture/generate", effect)
    request.metadata = { input: { body: "fixture-body" } }
    await f.fire("permission.evaluate", request)
    expect(request.effect).toBe("deny")
    expect(request.message).toContain("opencode_api")
    expect(await evaluate(f, "webfetch", "https://example.com/", effect)).toEqual(
      ask("webfetch", "https://example.com/", effect),
    )
  }
  expect(f.lists).toEqual([])
  const rows = await f.ledger("guardrail.block")
  expect(rows).toHaveLength(2)
  for (const row of rows) {
    expect(row).toMatchObject({ rule: "permission.evaluate", decision: "deny" })
    expect(row.reason).toContain("opencode_api")
    expect(JSON.stringify(row)).not.toMatch(/ses_fixture|fixture-body/)
  }
})

describe("F8 media gate: generate_image and generate_video go through the whitelist gate", () => {
  test("the catalog facts the tests rely on are the profile's own", () => {
    for (const model of catalog.filter((model) => !outside.includes(model.id)))
      expect(policy.provider[model.providerID]?.whitelist, model.id).toContain(model.id)
    for (const id of outside) expect(policy.provider.openai?.whitelist, id).not.toContain(id)
    // A media model can lack per-token text prices: openai's are in `paid`, openrouter's in `paidMedia`,
    // and a free or unpriced tier is in neither.
    expect(paid.openai.has("gpt-image-2.6-sunburst")).toBe(true)
    expect(paidMedia.openrouter.has("meta/muse-image")).toBe(true)
    expect(paidMedia.openrouter.has("recraft/recraft-v4.1-flash-v2:free")).toBe(false)
    expect(paidMedia.openrouter.has("runway/aleph-2")).toBe(false)
  })

  test("modelRefs spells a model as each tool does: itself, plus one reference per variant (both tools name the variant)", () => {
    const model = { providerID: "p", id: "a#b", variants: [{ id: "v" }] }
    expect(modelRefs(model, "image")).toEqual(["p/a#b", "p/a#b#v"])
    // upstream 2026-12: video-generate.ts names the resolved variant too, so a video variant must be matched, not refused
    expect(modelRefs(model, "video")).toEqual(["p/a#b", "p/a#b#v"])
  })

  test("a video variant is matched to its one catalog model and judged by provider policy", async () => {
    // Matched (not "does not list as one video model"), then refused because the fixture keeps it out of the whitelist.
    const e = await evaluate(f, "generate_video", "google/vid-var#hq")
    expect(e.effect).toBe("deny")
    expect(e.message).toMatch(/google\/vid-var is not admitted by provider policy/)
    expect(modelRefs({ providerID: "openai", id: "gpt-image-2.6-sunburst" }, "image")).toEqual([
      "openai/gpt-image-2.6-sunburst",
    ])
  })

  const f = fakeCtx()
  beforeAll(async () => {
    await guardrailV2.setup(f.ctx)
  })

  test("setup registers the gate on permission.evaluate next to the session hooks", () => {
    expect(f.hooks.get("permission.evaluate")).toHaveLength(1)
    for (const name of ["session.context", "session.compaction", "session.generate", "session.title"])
      expect(f.hooks.get(name), name).toHaveLength(1)
  })

  test("a model outside the whitelist is denied with the gate's message, whichever way the tool came to it", async () => {
    for (const [action, resource] of [
      ["generate_image", "openai/not-in-policy"],
      ["generate_video", "google/not-in-policy-video"],
    ]) {
      const e = await evaluate(f, action, resource)
      expect(e).toMatchObject({
        effect: "deny",
        message: `Guardrail policy blocked this action: ${resource} is not admitted by provider policy`,
      })
    }
  })

  test("a deprecated or a free model is refused like a session request", async () => {
    const deprecated = await evaluate(f, "generate_image", "openai/gpt-image-2")
    expect(deprecated).toMatchObject({ effect: "deny" })
    expect(deprecated.message).toMatch(/openai\/gpt-image-2 is preview-only/)
    const free = await evaluate(f, "generate_image", "openrouter/recraft/recraft-v4.1-flash-v2:free")
    expect(free).toMatchObject({ effect: "deny" })
    expect(free.message).toMatch(/free-tier/)
  })

  test("billed or free is the profile's classification: a per-image price passes, a cost set on an unclassified row does not", async () => {
    // Core keeps per-token text prices only, so muse-image has no tiers although it is billed; `paidMedia` says so.
    expect(await evaluate(f, "generate_image", "openrouter/meta/muse-image")).toEqual(
      ask("generate_image", "openrouter/meta/muse-image"),
    )
    // The catalog gives runway/aleph-2 no price, so the profile does not classify it: a `cost` on its row (a provider's
    // model config can set one) does not make it billed.
    const lied = await evaluate(f, "generate_video", "openrouter/runway/aleph-2")
    expect(lied.effect).toBe("deny")
    expect(lied.message).toMatch(/openrouter\/runway\/aleph-2 is a free-tier model/)
  })

  test("an admitted model passes: effect and message are left as core computed them", async () => {
    for (const effect of ["allow", "ask"]) {
      expect(await evaluate(f, "generate_image", "openai/gpt-image-2.6-sunburst", effect)).toEqual(
        ask("generate_image", "openai/gpt-image-2.6-sunburst", effect),
      )
    }
    expect(await evaluate(f, "generate_video", "google/gemini-omni-1.2-flash")).toEqual(
      ask("generate_video", "google/gemini-omni-1.2-flash"),
    )
  })

  test("a variant of an admitted model passes, and a variant the catalog does not list is refused", async () => {
    expect(await evaluate(f, "generate_image", "openai/gpt-image-2.6-sunburst#high")).toEqual(
      ask("generate_image", "openai/gpt-image-2.6-sunburst#high"),
    )
    expect((await evaluate(f, "generate_image", "openai/gpt-image-2.6-sunburst#ultra")).message).toMatch(
      /does not list as one image model/,
    )
  })

  test("a model id that itself contains a `#` is judged on the whole id, not on the part before it", async () => {
    // Read as a reference, this would be the admitted gpt-image-2.6-sunburst with a variant.
    const e = await evaluate(f, "generate_image", "openai/gpt-image-2.6-sunburst#x")
    expect(e.effect).toBe("deny")
    expect(e.message).toMatch(/openai\/gpt-image-2\.6-sunburst#x is not admitted by provider policy/)
  })

  test("a model id that contains a wildcard character is judged like any other; only the automation's bare `*` is not a model", async () => {
    const e = await evaluate(f, "generate_image", "openai/star*model")
    expect(e.effect).toBe("deny")
    expect(e.message).toMatch(/openai\/star\*model is not admitted by provider policy/)
  })

  test("the same spelling is told apart by the type the tool picks from", async () => {
    // An image variant of the admitted model, and a video model spelled the same way.
    expect(await evaluate(f, "generate_image", "openai/gpt-image-2.6-sunburst#high")).toEqual(
      ask("generate_image", "openai/gpt-image-2.6-sunburst#high"),
    )
    const video = await evaluate(f, "generate_video", "openai/gpt-image-2.6-sunburst#high")
    expect(video.effect).toBe("deny")
    expect(video.message).toMatch(/openai\/gpt-image-2\.6-sunburst#high is not admitted by provider policy/)
  })

  test("a public id that configuration sends to another model is refused: modelID, the request body, a provider option", async () => {
    for (const id of ["remapped-image", "body-remapped", "settings-remapped", "native-remapped", "options-remapped", "extra-remapped"]) {
      const e = await evaluate(f, "generate_image", `openai/${id}`)
      expect(e.effect, id).toBe("deny")
      expect(e.message, id).toMatch(
        new RegExp(
          `^Guardrail policy blocked this action: openai/${id} is mapped to "gpt-image-2-pro" by configuration, so provider policy cannot tell which model the provider would run$`,
        ),
      )
    }
    // Each precedence decides alone: the winning channel names the public id (passes the mapping check and meets
    // the whitelist), or names another model (refused as mapped).
    for (const id of ["options-back", "native-over-options", "body-over-extra"])
      expect((await evaluate(f, "generate_image", `openai/${id}`)).message, id).toMatch(
        new RegExp(`openai/${id} is not admitted by provider policy`),
      )
    expect((await evaluate(f, "generate_image", "openai/options-under-native")).message).toMatch(
      /is mapped to "gpt-image-2-pro" by configuration/,
    )
    // A provider-level `native.model` is a name the provider would be sent too.
    const n = fakeCtx({ providerSettings: { openrouter: { native: { model: "gpt-image-2-pro" } } } })
    const stopN = await guardrailV2.setup(n.ctx)
    try {
      expect((await evaluate(n, "generate_image", "openrouter/meta/muse-image")).message).toMatch(
        /openrouter\/meta\/muse-image is mapped to "gpt-image-2-pro" by configuration/,
      )
    } finally {
      await stopN()
    }
    // Settings that cannot be read are not judged as empty.
    const x = fakeCtx({ providerFails: true })
    const stopX = await guardrailV2.setup(x.ctx)
    try {
      const e = await evaluate(x, "generate_image", "openrouter/meta/muse-image")
      expect(e.effect).toBe("deny")
      expect(e.message).toMatch(/the settings of provider openrouter could not be read/)
    } finally {
      await stopX()
    }
    // `native` is spread over the flat keys: naming the public id there sends the public id.
    expect((await evaluate(f, "generate_image", "openai/native-back")).message).toMatch(
      /openai\/native-back is not admitted by provider policy/,
    )
    // The provider's own options come last: core merges the model's settings over the provider's.
    const g = fakeCtx({ providerSettings: { openrouter: { model: "gpt-image-2-pro" } } })
    const stop = await guardrailV2.setup(g.ctx)
    try {
      const e = await evaluate(g, "generate_image", "openrouter/meta/muse-image")
      expect(e.message).toMatch(
        /^Guardrail policy blocked this action: openrouter\/meta\/muse-image is mapped to "gpt-image-2-pro" by configuration/,
      )
    } finally {
      await stop()
    }
  })

  test("the overlays compose the way core composes them: a selected variant's over the model's, and `#default` is no variant", async () => {
    // variant-flip's own body names another model, its variant `back` names the public id again.
    expect((await evaluate(f, "generate_image", "openai/variant-flip")).message).toMatch(
      /is mapped to "gpt-image-2-pro"/,
    )
    expect((await evaluate(f, "generate_image", "openai/variant-flip#back")).message).toMatch(
      /openai\/variant-flip is not admitted by provider policy/,
    )
    // default-flip's `default` variant names another model, but core applies no variant to `#default`.
    expect((await evaluate(f, "generate_image", "openai/default-flip#default")).message).toMatch(
      /openai\/default-flip is not admitted by provider policy/,
    )
  })

  test("a request that two catalog models of the type could spell is refused", async () => {
    const e = await evaluate(f, "generate_image", "openai/dup#v")
    expect(e.effect).toBe("deny")
    expect(e.message).toMatch(/does not list as one image model/)
  })

  test("a request that names no model, or one the catalog does not hold, is denied: the gate cannot admit what it is not told", async () => {
    for (const resource of [
      undefined,
      "",
      "no-slash",
      "openai/",
      "openai/never-listed",
      "a#b/c",
      "openai/*",
      "generate_image:*",
    ]) {
      const e = await evaluate(f, "generate_image", resource)
      expect(e.effect, String(resource)).toBe("deny")
      expect(e.message, String(resource)).toMatch(
        new RegExp(
          `^Guardrail policy blocked this action: generate_image asks for "${String(resource ?? "").replaceAll("*", "\\*")}", which the model catalog does not list as one image model, so provider policy cannot tell which model would run$`,
        ),
      )
    }
  })

  test("an automation's probe, whether the tool may be used at all, is the bare pattern `*`: it names no model and is left as computed", async () => {
    // core automation/code.ts `authorize` asks for each tool of a Code Mode program with `resources: ["*"]`.
    for (const effect of ["allow", "ask"]) {
      expect(await evaluate(f, "generate_image", "*", effect)).toEqual(ask("generate_image", "*", effect))
      expect(await evaluate(f, "generate_video", "*", effect)).toEqual(ask("generate_video", "*", effect))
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

  test("every refusal leaves a guardrail.block row: the gate's for a judged model, the adapter's for one it could not match", async () => {
    const before = (await f.ledger("guardrail.block")).length
    await evaluate(f, "generate_video", "google/not-in-policy-video")
    await evaluate(f, "generate_image", "openai/never-listed")
    await evaluate(f, "generate_image", "openai/remapped-image")
    const rows = (await f.ledger("guardrail.block")).slice(before)
    expect(rows.map((row) => row.tool)).toEqual(["chat.params", "permission.evaluate", "permission.evaluate"])
    expect(rows[0]).toMatchObject({ model: "not-in-policy-video", provider: "google" })
    expect(rows[0].reason).toMatch(/not admitted by provider policy/)
    expect(rows[1]).toMatchObject({ model: "never-listed", provider: "openai" })
    expect(rows[1].reason).toMatch(/does not list as one image model/)
    expect(rows[2]).toMatchObject({ model: "remapped-image", provider: "openai" })
    expect(rows[2].reason).toMatch(/is mapped to "gpt-image-2-pro" by configuration/)
  })

  test("a missing admission policy keeps the media gate closed like the session hooks", async () => {
    const missing = fakeCtx()
    const input = v1Input(missing.ctx)
    const hooks = await guardrail.server(input)
    const cleanup = await bridge(missing.ctx, hooks, { input, config: admissionConfig(missing.directory) })
    try {
      const named = await evaluate(missing, "generate_image", "openai/gpt-image-2.6-sunburst")
      expect(named.effect).toBe("deny")
      expect(named.message).toMatch(/Guardrail model policy unavailable/)
      expect((await evaluate(missing, "generate_image")).effect).toBe("deny")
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
    const f = await spied({ "model.admit": async (item: any) => void seen.push(item) })
    await f.fire("permission.evaluate", ask("generate_image", "openai/gpt-image-2.6-sunburst#high"))
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({
      sessionID: "ses_1",
      agent: "implement",
      model: { providerID: "openai", id: "gpt-image-2.6-sunburst", variant: "high", status: "active" },
    })
    await f.fire("permission.evaluate", ask("generate_video", "google/gemini-omni-1.2-flash"))
    expect(seen[1]).toMatchObject({ model: { providerID: "google", id: "gemini-omni-1.2-flash", status: "active" } })
  })

  test("the 1.x factory admits on its own: a media evaluation is judged by model.admit and never counted as a request", async () => {
    const f = fakeCtx()
    await guardrailV2.setup(f.ctx)
    // Refused like any request for a model outside the whitelist...
    expect((await evaluate(f, "generate_image", "openai/not-in-policy")).message).toMatch(
      /not admitted by provider policy/,
    )
    expect((await evaluate(f, "generate_image", "openrouter/meta/muse-image")).effect).toBe("allow")
    // ...and not counted: no request has been made yet.
    expect((await f.state()).llm_call_count).toBeUndefined()
    await f.fire("session.context", chat)
    expect((await f.state()).llm_call_count).toBe(1)
    const hooks = await guardrail.server(v1Input(f.ctx))
    expect(typeof hooks["model.admit"]).toBe("function")
    expect(typeof hooks["model.refuse"]).toBe("function")
  })

  test("other actions never reach it, whatever their resource", async () => {
    const seen: any[] = []
    const f = await spied({ "model.admit": async (item: any) => void seen.push(item) })
    for (const action of ["read", "edit", "shell", "webfetch", "generate_text", "constructor", "toString", ""])
      await f.fire("permission.evaluate", ask(action, "openai/gpt-image-2.6-sunburst"))
    expect(seen).toEqual([])
  })

  test("the names upstream registered before its rename of 2026-11-22 are gated the same way", async () => {
    const seen: any[] = []
    const f = await spied({ "model.admit": async (item: any) => void seen.push(item) })
    for (const [action, resource] of [
      ["image_generate", "openai/gpt-image-2.6-sunburst"],
      ["experimental_image_generate", "openai/gpt-image-2.6-sunburst"],
      ["experimental_video_generate", "google/gemini-omni-1.2-flash"],
    ]) {
      expect(await evaluate(f, action, resource), action).toEqual(ask(action, resource))
    }
    expect(seen).toHaveLength(3)
  })

  test("a refusal without a message still denies", async () => {
    const f = await spied({ "model.admit": async () => Promise.reject(new Error("")) })
    expect(await evaluate(f, "generate_image", "openai/gpt-image-2.6-sunburst")).toEqual({
      ...ask("generate_image", "openai/gpt-image-2.6-sunburst"),
      effect: "deny",
      message: "",
    })
  })
})

describe("F8 media gate: the catalog behind the gate", () => {
  test("a failed read of the media models refuses media until one succeeds; the session's requests keep their rows", async () => {
    setSystemTime(new Date(start))
    let failing = false
    const f = fakeCtx({
      read: (types) => {
        if (types && failing) throw new Error("catalog unavailable")
        return catalog
      },
    })
    await guardrailV2.setup(f.ctx)
    // The model is whitelisted and in `paid`: only its status, read from the catalog, refuses it.
    expect((await evaluate(f, "generate_image", "openai/gpt-image-2")).message).toMatch(/preview-only/)
    failing = true
    setSystemTime(new Date(start + ttl + 1))
    const stale = await evaluate(f, "generate_image", "openai/gpt-image-2.6-sunburst")
    expect(f.lists).toEqual([null, ["image", "video"], null, ["image", "video"]])
    // Rows older than the TTL may no longer say where a model is sent, so they are not judged on.
    expect(stale.effect).toBe("deny")
    expect(stale.message).toMatch(
      /the model catalog could not be refreshed, so provider policy cannot tell which model would run/,
    )
    // The chat models are a read of their own, so the session hooks are not held back by it.
    await f.fire("session.context", chat)
    failing = false
    setSystemTime(new Date(start + 2 * ttl + 2))
    expect((await evaluate(f, "generate_image", "openai/gpt-image-2.6-sunburst")).effect).toBe("allow")
  })

  test("while the media models have never been read, media is refused and the session's requests are not", async () => {
    setSystemTime(new Date(start))
    let failing = true
    const f = fakeCtx({
      read: (types) => {
        if (types && failing) throw new Error("catalog unavailable")
        return catalog
      },
    })
    await guardrailV2.setup(f.ctx)
    const refused = await evaluate(f, "generate_image", "openrouter/meta/muse-image")
    expect(refused.effect).toBe("deny")
    expect(refused.message).toMatch(
      /and the model catalog could not be refreshed, so provider policy cannot tell which model would run$/,
    )
    await f.fire("session.context", chat)
    failing = false
    setSystemTime(new Date(start + ttl + 1))
    expect((await evaluate(f, "generate_image", "openrouter/meta/muse-image")).effect).toBe("allow")
  })

  test("a catalog event ends the rows' life at once: the next request reads again, and the old rows are not judged on meanwhile", async () => {
    setSystemTime(new Date(start))
    let failing = false
    const f = fakeCtx({
      read: (types) => {
        if (types && failing) throw new Error("catalog unavailable")
        return catalog
      },
    })
    await guardrailV2.setup(f.ctx)
    expect((await evaluate(f, "generate_video", "google/gemini-omni-1.2-flash")).effect).toBe("allow")
    expect(f.lists).toEqual([null, ["image", "video"]])
    // core publishes `model.updated` when a provider's models are reloaded: a mapping may have changed.
    setSystemTime(new Date(start + 1000))
    f.emit({ type: "model.updated", data: {} })
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
    failing = true
    const stale = await evaluate(f, "generate_video", "google/gemini-omni-1.2-flash")
    expect(f.lists).toEqual([null, ["image", "video"], null, ["image", "video"]])
    expect(stale.effect).toBe("deny")
    expect(stale.message).toMatch(
      /the model catalog could not be refreshed, so provider policy cannot tell which model would run/,
    )
    failing = false
    setSystemTime(new Date(start + ttl + 2000))
    expect((await evaluate(f, "generate_video", "google/gemini-omni-1.2-flash")).effect).toBe("allow")
    expect(f.lists).toEqual([null, ["image", "video"], null, ["image", "video"], null, ["image", "video"]])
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
    // The first call starts the read; the other two arrive while it runs. Judged before any row was read, both of
    // the first two would be refused as not read.
    const calls = [
      ask("generate_image", "openai/gpt-image-2"),
      ask("generate_video", "google/gemini-omni-1.2-flash"),
      ask("generate_image", "openai/not-in-policy"),
    ]
    await Promise.all(calls.map((call) => f.fire("permission.evaluate", call)))
    expect(calls.map((call) => call.effect)).toEqual(["deny", "allow", "deny"])
    expect(calls[0].message).toMatch(/preview-only/)
    expect(calls[2].message).toMatch(/not admitted by provider policy/)
    expect(f.lists).toEqual([null, ["image", "video"]])
  })
})

describe("F8 media gate: only the plugin that owns the admission policy gates media", () => {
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
    const e = await evaluate(f, "generate_image", "openai/not-in-policy")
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
    const imageText = src("core/src/tool/plugin/image-generate.ts")
    const videoText = src("core/src/tool/plugin/video-generate.ts")
    expect(imageText).toContain('export const name = "generate_image"')
    expect(videoText).toContain('export const name = "generate_video"')
    const imageRef = imageText.indexOf('const ref = `${model.providerID}/${model.id}${variant ? `#${variant}` : ""}`')
    const videoRef = videoText.indexOf('const ref = `${model.providerID}/${model.id}${variant ? `#${variant}` : ""}`')
    const imageResolve = imageText.indexOf("const resolved = yield* resolveModel(input.model, context.sessionID")
    const videoResolve = videoText.indexOf("const resolved = yield* resolveModel(input.model, context.sessionID")
    expect(imageResolve).toBeGreaterThan(-1)
    expect(videoResolve).toBeGreaterThan(-1)
    expect(imageRef).toBeGreaterThan(imageResolve)
    expect(videoRef).toBeGreaterThan(videoResolve)
    expect(asksFor(imageText)).toBeGreaterThan(imageRef)
    expect(asksFor(videoText)).toBeGreaterThan(videoRef)
    expect(imageText.indexOf(".image({")).toBeGreaterThan(asksFor(imageText))
    expect(videoText.indexOf("const started = yield* videos.start(")).toBeGreaterThan(asksFor(videoText))
  })

  test("they are the only tools that send an image or video request", () => {
    const tools = readdirSync(join(packages, "core", "src", "tool", "plugin")).filter((file) => file.endsWith(".ts"))
    const senders = tools.filter((file) =>
      /\bgenerate\s*\.image\(|Generate\.Service|VideoGeneration\.Service/.test(src(`core/src/tool/plugin/${file}`)),
    )
    expect(senders.sort()).toEqual(["image-generate.ts", "video-generate.ts"])
  })

  test("an automation asks whether a tool may be used at all with the bare pattern `*` first, which names no model", () => {
    const code = src("core/src/automation/code.ts")
    expect(code).toMatch(
      /const request = \(item: string\) => \(\{\s*action: item,\s*resources: \["\*"\],/,
    )
    expect(code).toContain("...(invocation ?? { sessionID: session.id, agent: agent.id }),")
    expect(code).toContain(
      "yield* Effect.forEach(all, (item) => permission.assertNotDenied(request(item), patternOptions), { discard: true })",
    )
  })

  test("the model a catalog row sends can differ from its id: configuration sets modelID, and names a model later in the request", () => {
    // The gate refuses such a row for media; judgement on the public id alone would let a remapped model through.
    expect(src("core/src/config/plugin/provider.ts")).toContain(
      "if (config.modelID !== undefined) model.modelID = config.modelID",
    )
    // The media builder itself (not only the chat builder of the same spelling) sends `modelID`.
    const resolverText = src("core/src/model-resolver.ts")
    const mediaStart = resolverText.indexOf("const fromCatalogMedia")
    const mediaEnd = resolverText.indexOf("\nconst ", mediaStart + 1)
    const media = resolverText.slice(mediaStart, mediaEnd === -1 ? undefined : mediaEnd)
    expect(media.indexOf("const fromCatalogMedia")).toBe(0)
    expect(media).toContain("const runtime = yield* constructPackageModel(resolved, module, settings)")
    const constructStart = resolverText.indexOf("const constructPackageModel")
    const constructEnd = resolverText.indexOf("\nconst ", constructStart + 1)
    const construct = resolverText.slice(constructStart, constructEnd === -1 ? undefined : constructEnd)
    expect(construct.indexOf("const constructPackageModel")).toBe(0)
    expect(construct).toContain("try: () => module.model(resolved.modelID ?? resolved.id, settings),")
    // `extraBody` reaches the request body under `body` (the channel the gate reads as body.model after extraBody.model).
    expect(resolverText).toContain(
      "body: isRecord(mapped.extraBody) ? Provider.mergeOverlay(mapped.extraBody, resolved.body) : resolved.body,",
    )
    // How the overlays compose: a selected variant's over the model's (`withVariant`), the model's options over the
    // provider's inherited connection settings (`prepare`); `#default` selects no variant.
    const resolver = src("core/src/model-resolver.ts")
    expect(resolver).toContain('const id = variantID === "default" ? undefined : variantID')
    expect(resolver).toContain("body: Provider.mergeOverlay(model.body, variant.body),")
    expect(resolver).toContain("const defaults = inheritedSettings(provider, selectedVariant.package)")
    expect(resolver).toContain(
      "const settings = Provider.mergeOverlay(defaults, Provider.modelSettings(selectedVariant.settings))",
    )
    // A `model` among the settings travels as a native provider option, and the media protocols merge those after the
    // model.
    expect(src("ai/src/provider.ts")).toContain(
      "const { apiKey, baseURL, headers, body, native: named, providerOptions: earlier, ...flat } = settings",
    )
    expect(src("ai/src/provider.ts")).toContain("const native = { ...rest, ...(isRecord(earlier) ? earlier : undefined), ...named }")
    expect(src("ai/src/protocols/openai-images.ts")).toMatch(/\{\s*model: request\.model\.id,[\s\S]*?\},\s*fields,/)
    expect(src("ai/src/protocols/openai-images.ts")).toMatch(/request\.http\?\.body,/)
    expect(src("ai/src/protocols/openrouter-video.ts")).toMatch(
      /\{\s*model: request\.model\.id,[\s\S]*?\},\s*request\.native,\s*request\.http\?\.body,/,
    )
  })

  test("a catalog change is published, and the catalog is read through the model list", () => {
    expect(src("core/src/model.ts")).toContain("yield* bus.publish(")
    expect(src("core/src/model.ts")).toContain("Model.Event.Updated,")
    const host = src("core/src/plugin/host.ts")
    expect(host).toContain(
      "list: (input) => fromLocation(input, Model.Service, models, (models) => models.available(input?.types)),",
    )
    expect(host).toContain("return use(current).pipe(Effect.map((data) => ({ location: locationInfo(), data })))")
  })

  test("Code Mode checks opencode_api before dispatching an internal API request", () => {
    const fetch = src("core/src/codemode/fetch.ts")
    const check = fetch.indexOf('action: "opencode_api"')
    expect(check).toBeGreaterThan(0)
    expect(fetch).toMatch(/yield\* ask\(permission, canonical, \{\s*action: "opencode_api",/)
    // The unavailable stub fails immediately without dispatch. The live request must follow permission.assert.
    expect(fetch).toContain("if (!CodeModeApi.isAvailable(api)) return streamingResponse(yield* api.fetch(")
    expect(fetch.match(/yield\* api\.fetch\(/g)).toHaveLength(2)
    expect(fetch.indexOf("const response = yield* api.fetch(")).toBeGreaterThan(check)
  })

  test("core runs the evaluate hooks before it decides, and a deny carries the hook's message", () => {
    const permission = src("core/src/permission.ts")
    expect(permission).toMatch(
      /hooks\.trigger\("permission", "evaluate", \{\s*sessionID: input\.sessionID,\s*agent: input\.agent,\s*action: input\.action,\s*resources: input\.resources,/,
    )
    expect(permission).toContain('if (result.effect === "deny") return yield* blocked(input, result)')
    expect(permission).toMatch(/const blocked = \([\s\S]*?new BlockedError\(\{[\s\S]*?reason: result\.message,/)
    // The promise plugin API hands the hook the evaluation object itself, so a write to `effect` is what core reads.
    expect(src("plugin/src/promise/adapter.ts")).toContain(
      "register(host.permission.hook(name, (event) => Effect.promise(() => Promise.resolve(callback(event))))),",
    )
    expect(src("plugin/src/promise/permission.ts")).toContain("readonly evaluate: PermissionEvaluation")
  })
})
