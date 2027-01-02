/**
 * The model whitelist lives in three places that must move together:
 *
 *   1. packages/guardrails/managed/model-policy.json   (admin admission policy)
 *   2. packages/guardrails/profile/model-policy.json   (packaged admission policy)
 *   3. guardrail-patterns.ts `paid` and `paidMedia`  (free-vs-paid classification)
 *
 * 2026-09-02: all three were stale. `glm-5.3-flash` (released 2026-08-26) was
 * absent everywhere, as were `claude-opus-5`, `claude-sonnet-5` and
 * `gpt-5.6-luna` -- the last being the model Codex itself runs. The provider
 * *routes* were all present, which is what made the staleness easy to miss:
 * checking "is deepseek wired up?" says yes while the model list rots.
 *
 * `--check-openrouter-catalog` compares the whitelist against the live catalog,
 * but needs network and only covers openrouter. These tests are offline and
 * cover the drift that actually breaks the runtime: a model offered by one copy
 * and rejected by another.
 *
 * Run: bun test packages/guardrails/profile/plugins/model-whitelist.test.ts
 */
import { describe, expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { ModelsDev } from "@opencode/core/models-dev"
import { Effect } from "effect"
import managedConfig from "../../managed/opencode.json"
import managedPolicy from "../../managed/model-policy.json"
import profileConfig from "../opencode.json"
import profilePolicy from "../model-policy.json"
import { free, paid, paidMedia, preview } from "./guardrail-patterns"
import { catalogCost } from "./v2/adapter"

const managed = { ...managedConfig, ...managedPolicy }
const profile = { ...profileConfig, ...profilePolicy }

type ModelLimit = { context?: number; output?: number }
type Config = {
  policies?: { action: string; resource: string; effect: string }[]
  providers?: Record<string, { models?: Record<string, { limit?: ModelLimit }>; settings?: Record<string, unknown> }>
  provider?: Record<
    string,
    {
      whitelist?: string[]
      models?: Record<string, { limit?: ModelLimit }>
      options?: Record<string, unknown>
    }
  >
}

const providers = (config: Config) => Object.keys(config.providers ?? {})
const whitelist = (config: Config, id: string) => config.provider?.[id]?.whitelist ?? []
const modelLimit = (config: Config, providerID: string, modelID: string) =>
  config.providers?.[providerID]?.models?.[modelID]?.limit ?? {}
const providerOptions = (config: Config, providerID: string) => config.providers?.[providerID]?.settings ?? {}

describe("model whitelist stays consistent across its copies", () => {
  test("managed and packaged profiles declare the same providers", () => {
    expect(providers(profile as Config).sort()).toEqual(providers(managed as Config).sort())
  })

  for (const id of providers(managed as Config)) {
    test(`${id}: managed and packaged whitelists match`, () => {
      // A model offered by one copy and missing from the other is silently
      // unusable: the CLI lists it, the guardrail rejects it.
      expect(whitelist(profile as Config, id)).toEqual(whitelist(managed as Config, id))
    })
  }

  // `paid` answers "is this zero-cost model actually free?". Plan-covered models
  // report cost 0 -- zai-coding-plan/glm-5.3-flash does -- so a model missing
  // from `paid` is misclassified as free and skips the paid-model handling.
  for (const id of Object.keys(paid)) {
    test(`${id}: every whitelisted model is classified in paid`, () => {
      const declared = whitelist(managed as Config, id)
      expect(declared.length).toBeGreaterThan(0)
      const unclassified = declared.filter((model) => !paid[id].has(model))
      expect(unclassified).toEqual([])
    })
  }

  test("models the user explicitly asked for are present", () => {
    // Regression pins for 2026-09-02. glm-5.3-flash is the model whose absence
    // surfaced the staleness; gpt-5.6-luna is what Codex runs today.
    expect(whitelist(managed as Config, "zai-coding-plan")).toContain("glm-5.3-flash")
    expect(whitelist(managed as Config, "zai-coding-plan")).toContain("glm-5.4")
    expect(whitelist(managed as Config, "openrouter")).toContain("z-ai/glm-5.3-flash")
    expect(whitelist(managed as Config, "openai")).toContain("gpt-5.6-luna")
  })

  test("models the 2.x CLI listed but the guardrail rejected on 2026-11-05 are present", () => {
    // The whitelist had not moved since 2026-09-12 (the refresh still read the 1.x cache), so models the CLI
    // offered failed with "is not admitted by provider policy". `-fast` is a mode id the 2.x catalog derives.
    expect(whitelist(managed as Config, "deepseek")).toContain("deepseek-v4-pro")
    expect(whitelist(managed as Config, "openai")).toContain("gpt-6.1-terra")
    expect(whitelist(managed as Config, "openai")).toContain("gpt-5.5-fast")
    expect(whitelist(managed as Config, "openrouter")).toContain("anthropic/claude-opus-5.5")
  })

  // The bundled catalog decoded by upstream's own normalizer: the model ids the 2.x CLI offers, mode ids included.
  // This is the reference independent of scripts/sync-model-whitelist.py, which reads the same file its own way.
  const offered = Bun.file(fileURLToPath(new URL("../../../core/src/models-dev/snapshot.txt", import.meta.url)))
    .text()
    .then((text) => Effect.runPromise(ModelsDev.decodeSnapshot(text)))
    .then((snapshots) => new Map(snapshots.map((snapshot) => [String(snapshot.info.id), snapshot.models])))

  test("every chat model with tools the upstream catalog offers for an admitted provider is whitelisted", async () => {
    const catalog = await offered
    for (const config of [managed as Config, profile as Config]) {
      const missing = providers(config).flatMap((providerID) =>
        (catalog.get(providerID) ?? [])
          .filter((model) => model.type === "chat" && model.capabilities.tools)
          .filter((model) => model.capabilities.output.length === 0 || model.capabilities.output.includes("text"))
          .map((model) => String(model.id))
          .filter((modelID) => !whitelist(config, providerID).includes(modelID))
          .map((modelID) => `${providerID}/${modelID}`),
      )
      expect(missing).toEqual([])
    }
  })

  // The image and video tools send a model request of their own; the 2.x adapter judges the model each of them
  // resolved on this whitelist (2026-11-28), so every image and video model of an admitted provider has to be in it.
  test("every image and video model the upstream catalog offers for an admitted provider is whitelisted", async () => {
    const catalog = await offered
    for (const config of [managed as Config, profile as Config]) {
      const missing = providers(config).flatMap((providerID) =>
        (catalog.get(providerID) ?? [])
          .filter((model) => model.type === "image" || model.type === "video")
          .map((model) => String(model.id))
          .filter((modelID) => !whitelist(config, providerID).includes(modelID))
          .map((modelID) => `${providerID}/${modelID}`),
      )
      expect(missing).toEqual([])
    }
  })

  // Core keeps per-token text prices only (packages/core/src/models-dev.ts `cost`), so a media model priced per image
  // or per second has an empty cost list. free() must still tell it from a free tier: `paidMedia` (and `paid` for the plan
  // providers) lists the billed ones. Billed here means the catalog's own text names a `price` above zero: read off the
  // raw snapshot, not through the sync script's `priced()`, so the two are checked against each other.
  // (A multiplier's `price` scales a price, so `multipliers` is dropped before the text is read.)
  const billed = (cost: unknown) =>
    JSON.stringify(cost ?? null, (key, value: unknown) => (key === "multipliers" ? undefined : value))
      .match(/"price":\s*\d+(?:\.\d+)?(?:e[+-]?\d+)?/gi)
      ?.some((price) => Number(price.split(":")[1]) > 0) ?? false
  const source = Bun.file(
    fileURLToPath(new URL("../../../core/src/models-dev/snapshot.txt", import.meta.url)),
  ).json() as Promise<Record<string, { models: Record<string, { cost?: unknown }> }>>
  const committed = Bun.file(
    fileURLToPath(new URL("../../model-catalog-snapshot.json", import.meta.url)),
  ).json() as Promise<Record<string, Record<string, { priced?: boolean }>>>

  test("a billed image or video model is not read as a free tier at its catalog cost, and a free one still is", async () => {
    const [catalog, raw] = await Promise.all([offered, source])
    const media = providers(managed as Config).flatMap((providerID) =>
      (catalog.get(providerID) ?? [])
        .filter((model) => model.type === "image" || model.type === "video")
        .map((model) => ({
          providerID,
          id: String(model.id),
          cost: catalogCost(model.cost),
          billed: billed(raw[providerID]?.models?.[String(model.modelID)]?.cost),
        })),
    )
    // Both kinds are in the catalog; otherwise the assertion below proves nothing.
    expect(new Set(media.map((model) => model.billed))).toEqual(new Set([true, false]))
    for (const model of media) {
      expect(whitelist(managed as Config, model.providerID), model.id).toContain(model.id)
      expect(free({ providerID: model.providerID, id: model.id, cost: model.cost }), model.id).toBe(!model.billed)
    }
  })

  test("`paidMedia` names admitted providers and holds exactly their billed image and video models", async () => {
    // The script replaces the set from the catalog (`--apply`), so a stale id fails here too: it would let a model
    // the catalog no longer prices through denyFree.
    const [catalog, raw, snapshot] = await Promise.all([offered, source, committed])
    for (const [id, ids] of Object.entries(paidMedia)) {
      expect(providers(managed as Config)).toContain(id)
      expect(Object.keys(paid)).not.toContain(id) // a provider is classified in one of the two
      // Every billed media model core offers is listed. (The script's snapshot also holds ids core does not offer,
      // such as openrouter's video models, so the sets are not compared for equality.)
      for (const model of (catalog.get(id) ?? []).filter((model) => model.type === "image" || model.type === "video"))
        if (billed(raw[id]?.models?.[String(model.modelID)]?.cost))
          expect(ids, `${id}/${model.id}`).toContain(String(model.id))
      // ...and nothing is listed that the committed snapshot does not bill.
      for (const model of ids) expect(snapshot[id]?.[model]?.priced, `${id}/${model}`).toBe(true)
      for (const model of ids) expect(whitelist(managed as Config, id), model).toContain(model)
    }
  })

  // The script writes ids into the `Set` entries of guardrail-patterns.ts as text. Its first pattern searched the whole
  // file and ran on from a one-line entry into the next literal, deleting `paidMedia` on the way; the writer now
  // works on one literal's body. The driver imports the script and prints what the writer makes of a small text.
  test("the sync script fills a Set entry, of any layout, without touching what follows it", () => {
    const text = [
      "export const paid: Record<string, Set<string>> = {",
      '  "zai-coding-plan": new Set([',
      '    "glm-5.3",',
      "  ]),",
      '  "cor-local": new Set(["qwen3.8-27b-unc"]),',
      "}",
      "",
      "/** media */",
      "export const paidMedia: Record<string, Set<string>> = {",
      "  google: new Set([]),",
      "}",
      "",
    ].join("\n")
    const driver = [
      "import importlib.util, sys",
      'spec = importlib.util.spec_from_file_location("sync_model_whitelist", sys.argv[1])',
      "module = importlib.util.module_from_spec(spec)",
      "spec.loader.exec_module(module)",
      "text = sys.argv[2]",
      'text = module.fill_set_literal(text, "paid", {"zai-coding-plan": ["glm-5.4"], "cor-local": ["qwen3.8-flash-next"]})',
      'text = module.fill_set_literal(text, "paidMedia", {"google": ["gemini-3-pro-image"]}, replace=True)',
      "sys.stdout.buffer.write(text.encode())", // bytes: a text-mode stdout on Windows would rewrite the line endings
    ].join("\n")
    const run = Bun.spawnSync(
      [
        "python3",
        "-B",
        "-",
        fileURLToPath(new URL("../../../../scripts/sync-model-whitelist.py", import.meta.url)),
        text,
      ],
      { stdin: Buffer.from(driver) },
    )
    expect(new TextDecoder().decode(run.stderr)).toBe("")
    expect(run.exitCode).toBe(0)
    expect(new TextDecoder().decode(run.stdout)).toBe(
      [
        "export const paid: Record<string, Set<string>> = {",
        '  "zai-coding-plan": new Set([',
        '    "glm-5.3",',
        '    "glm-5.4",',
        "  ]),",
        '  "cor-local": new Set([',
        '    "qwen3.8-27b-unc",',
        '    "qwen3.8-flash-next",',
        "  ]),",
        "}",
        "",
        "/** media */",
        "export const paidMedia: Record<string, Set<string>> = {",
        "  google: new Set([",
        '    "gemini-3-pro-image",',
        "  ]),",
        "}",
        "",
      ].join("\n"),
    )
  })

  // `paidMedia` is derived from the snapshot's prices, and a catalog without prices (a v1 `api.json`) leaves it alone;
  // the no-arg check reports a billed id the bundled catalog dropped. The driver imports the script and prints what
  // these two functions make of small inputs.
  test("the sync script derives `paidMedia` from the prices it is given, and reports a billed id the catalog dropped", () => {
    const driver = [
      "import importlib.util, json, sys",
      'spec = importlib.util.spec_from_file_location("sync_model_whitelist", sys.argv[1])',
      "module = importlib.util.module_from_spec(spec)",
      "spec.loader.exec_module(module)",
      'typed = {"openrouter": {"a": {"priced": True}, "b": {"priced": False}}, "google": {"c": {"priced": True}}}',
      'untyped = {"openrouter": {"a": {}}}',
      'untyped_check = [p for p in module.check(untyped) if "paidMedia" in p]',
      'gone = {"openrouter": {"zz-gone-media": {"priced": True}}}',
      "print(json.dumps({",
      '    "billed": module.billed_media(typed),',
      '    "untyped": module.billed_media(untyped),',
      '    "untypedCheck": untyped_check,',
      '    "gone": module.upstream_drift(gone),',
      "}, sort_keys=True))",
    ].join("\n")
    const run = Bun.spawnSync(
      [
        "python3",
        "-B",
        "-",
        fileURLToPath(new URL("../../../../scripts/sync-model-whitelist.py", import.meta.url)),
        "",
      ],
      { stdin: Buffer.from(driver) },
    )
    expect(new TextDecoder().decode(run.stderr)).toBe("")
    expect(run.exitCode).toBe(0)
    const out = JSON.parse(new TextDecoder().decode(run.stdout)) as {
      billed: Record<string, string[]>
      untyped: Record<string, string[]>
      untypedCheck: string[]
      gone: string[]
    }
    expect(out.billed).toEqual({ google: ["c"], openrouter: ["a"] })
    expect(out.untyped).toEqual({})
    // A snapshot without prices says nothing about billing: nothing in `paidMedia` is stale.
    expect(out.untypedCheck).toEqual([])
    expect(out.gone.some((problem) => /zz-gone-media/.test(problem) && /no longer offers/.test(problem))).toBe(true)
  })

  // A fork-side copy of a catalog model freezes its prices and capabilities on the day it was copied:
  // google/gemini-3.5-flash was copied on 2026-05-20, before models.dev listed it, and still narrowed its
  // reasoning efforts after the catalog gained it. Catalog models may only be switched off here.
  test("packaged providers do not redefine models the upstream catalog defines", async () => {
    const catalog = await offered
    for (const config of [managed as Config, profile as Config]) {
      const copies = Object.entries(config.providers ?? {}).flatMap(([providerID, provider]) =>
        Object.entries(provider.models ?? {})
          .filter(([modelID]) => catalog.get(providerID)?.some((model) => String(model.id) === modelID))
          .filter(([, model]) => Object.keys(model).join() !== "disabled")
          .map(([modelID]) => `${providerID}/${modelID}`),
      )
      expect(copies).toEqual([])
    }
  })

  test("the zai platform lane is not admitted in either copy", () => {
    // 2026-09-11: config-declared `zai` loaded keylessly (provider.ts's config
    // re-apply merge) and every zai/* call died with z.ai error 1001
    // "Authentication parameter not received in Header, unable to authenticate"
    // — the coding-plan key cannot authenticate the PAYG endpoint. The lane was
    // removed from both copies; re-adding it needs a credential story first
    // (guardrail.ts's dropKeylessCatalogLanes stays as defense-in-depth).
    for (const config of [managed as Config, profile as Config]) {
      expect(providers(config)).not.toContain("zai")
      expect(
        config.policies?.filter((rule) => rule.effect === "allow").map((rule) => rule.resource) ?? [],
      ).not.toContain("zai")
    }
  })

  // The three copies agreeing with each other says nothing about whether they
  // agree with the catalog -- on 2026-09-02 all three were stale together. The
  // committed snapshot is what makes that answerable offline, and this is the
  // check that fails when a model reaches the catalog and not the whitelist.
  // It also fails when upstream's bundled catalog (packages/core/src/models-dev/
  // snapshot.txt, brought in by an upstream sync) has models the snapshot lacks.
  test("the whitelist covers every model in the committed catalog snapshot", () => {
    const script = fileURLToPath(new URL("../../../../scripts/sync-model-whitelist.py", import.meta.url))
    const run = Bun.spawnSync(["python3", script])
    const output = new TextDecoder().decode(run.stdout) + new TextDecoder().decode(run.stderr)
    expect(output).not.toContain("snapshot missing")
    expect(run.exitCode, `sync-model-whitelist.py --check failed:\n${output}`).toBe(0)
  })

  test("Codex subscription models survive catalog-driven edits", () => {
    // models.dev does not list the gpt-5.x-codex ids, which are reachable only
    // through the Codex OAuth flow. A refresh that syncs blindly to the catalog
    // deletes them and quietly removes the subscription route.
    for (const model of ["gpt-5.1-codex", "gpt-5.1-codex-max", "gpt-5.2-codex", "gpt-5.3-codex"]) {
      expect(whitelist(managed as Config, "openai")).toContain(model)
    }
  })

  // Packet P5: cor-local (llama-server router on EVO-X2 evo-x2 since 2026-11-06, ai-cluster ADR-0023;
  // the Mac Studio router was retired 2026-10-12. Self-hosted, no model-vendor egress, opt-in).
  // These ids report cost 0 because the router is self-hosted, not because
  // they are a free tier -- pin the whitelist and the preview()/free() truth
  // table so a future edit cannot silently let denyFree block the local lane
  // or denyPreview reject these ids as previews.
  describe("cor-local (local llama-server router)", () => {
    // 2026-12-25: the router's resident set changed on 2026-12-21 (ai-cluster PR #745 syncs the declaration):
    // flint-40b-a2.5b-abliterated and inkling-2-mini-abliterated left (swap candidates), qwen3.6-35b-a3b and
    // qwen4-35b-a3b joined (resident). Still five ids. Source of truth: ai-cluster evo1-router.clients.json
    // (`evo_router.py client-diff` must print "no difference" for both copies).
    const ids = [
      "gemma4-26b-a4b-unc",
      "qwen3.6-35b-a3b",
      "qwen3.8-27b-unc",
      "qwen3.8-flash-next",
      "qwen4-35b-a3b",
    ]

    test("whitelist is exactly the 5 local model ids in both copies", () => {
      expect(whitelist(managed as Config, "cor-local")).toEqual(ids)
      expect(whitelist(profile as Config, "cor-local")).toEqual(ids)
    })

    // The runtime model blocks must hold exactly the whitelisted ids: a leftover model in one copy would otherwise
    // pass every other test here (they loop over `ids` only, and native-config.test.ts uses toMatchObject).
    test("the runtime model set equals the whitelist in both copies", () => {
      for (const config of [managed as Config, profile as Config]) {
        expect(Object.keys(config.providers?.["cor-local"]?.models ?? {}).sort()).toEqual(ids)
      }
    })

    // profile/AGENTS.md is loaded as `instructions`, so its id list reaches every session's system prompt.
    test("AGENTS.md names exactly the whitelisted cor-local ids", async () => {
      const text = await Bun.file(fileURLToPath(new URL("../AGENTS.md", import.meta.url))).text()
      const list = text.match(/`--model cor-local\/<id>` \(([^)]*)\)/)?.[1] ?? ""
      expect([...list.matchAll(/`([^`]+)`/g)].map((m) => m[1]).sort()).toEqual(ids)
      // and no other `cor-local/<id>` anywhere in the file names an id the lane does not serve
      const named = [...text.matchAll(/cor-local\/([A-Za-z0-9._-]+)/g)].map((m) => m[1])
      expect(named.filter((id) => !ids.includes(id))).toEqual([])
    })

    // Packet A3b (2026-09-05): baseURL/apiKey moved from the hardcoded
    // `http://127.0.0.1:18082/v1` / no-key pair to `{env:...}` substitution
    // so a MacBook can reach the router over tailnet with one key, without
    // touching this repo. `{env:VAR}` resolves an unset var to "" (see
    // packages/opencode/src/config/variable.ts) rather than erroring, so the
    // live wrapper (scripts/local-dev-deploy.sh) must supply a default for
    // baseURL -- pin the `{env:...}` form here so a future edit cannot
    // silently reintroduce a hardcoded URL/key and orphan the wrapper's
    // defaulting logic (covered separately in
    // cor-local-wrapper-env-defaults.test.ts).
    test("baseURL/apiKey are {env:...} substitutions in both copies", () => {
      for (const config of [managed as Config, profile as Config]) {
        const options = providerOptions(config, "cor-local")
        expect(options.baseURL).toBe("{env:COR_LOCAL_BASE_URL}")
        expect(options.apiKey).toBe("{env:COR_LOCAL_API_KEY}")
      }
    })

    // 2026-09-03: with limit.context at 32768, the guardrails profile's
    // AGENTS.md + system prompt + tool schemas left so little headroom that
    // opencode's compaction (packages/opencode/src/session/compaction.ts)
    // fired its synthetic "Continue if you have next steps..." after every
    // single step -- the Qwen3.8 27B lane and glm53-flash both fixed the target bug
    // (pytest green) but looped re-planning and never terminated. The router
    // (ai-cluster repo, llama-server launcher) moved to `-c 65536`; this pins
    // limit.context to the same value so the two sides cannot drift again.
    // 2026-09-07: the router moved again to `-c 262144` (a two-line config
    // edit on glm53-flash consumed 62% of the 64k window; all three GGUFs
    // have native context >= 262144 and the KV fits the coding budget).
    // 2026-11-06: the EVO-X2 router runs `-c 262144 -np 2` without kv-unified, so one request gets
    // 262144 / 2 = 131072 (the Mac router had the same split from 2026-09-13, ai-cluster #389 requested in #385,
    // while this said 262144). The ai-cluster
    // generator (scripts/cluster-ops/evo_router.py) emits this value from config/llama-router/evo1-router.yaml.
    // 2026-11-19: the lane served four ids with qwen3.8-flash-next at limit.context 32768
    // (ctx 131072 / parallel 4, so n_ctx_slot = 32768).
    // 2026-11-24: inkling-2-mini-abliterated joins at limit.context 32768 -- its model card
    // (orcarouter/Inkling-2-Mini-abliterated-GGUF) serves with `-c 32768` and lists long context
    // as unmeasured on these builds, so the 1M inherited limit is not advertised.
    // 2026-12-01: qwen3.8-flash-next moved to --ctx-size 131072 --parallel 1 (n_ctx_slot = 131072),
    // leaving full 16384 output headroom for 31700-token compactions (#387). Output stays 16384.
    // 2026-12-01: inkling-2-mini-abliterated follows the router's slot, not its model card: EVO#1 runs it at
    // -c 262144 -np 2 (n_ctx_slot = 131072, evo1-router.yaml), so its limit.context moves to 131072 too.
    // 2026-12-25: qwen3.6-35b-a3b and qwen4-35b-a3b are resident on EVO#1 at -c 262144 -np 2 (n_ctx_slot = 131072).
    for (const id of ids) {
      test(`${id}: limit.context matches the router and limit.output is 16384 in both copies`, () => {
        const context = 131072
        expect(modelLimit(managed as Config, "cor-local", id)).toEqual({
          context,
          output: 16384,
        })
        expect(modelLimit(profile as Config, "cor-local", id)).toEqual({
          context,
          output: 16384,
        })
      })
    }

    for (const id of ids) {
      test(`${id}: preview() is false`, () => {
        expect(preview({ id, status: "active" })).toBe(false)
      })

      test(`${id}: free() is false (self-hosted, not free-tier)`, () => {
        expect(
          free({
            providerID: "cor-local",
            id,
            cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
          }),
        ).toBe(false)
      })
    }
  })

  // eval-candidate (admitted 2026-12-26): the opt-in research lane on EVO#3 (`evo-x2-3`), cor-local's sibling. A plain
  // llama-server that serves one candidate model at a time, reached through an ssh tunnel the user or the driver opens;
  // self-hosted, no model-vendor egress. Same pins as the cor-local block above. One candidate was first served
  // under an alias ending in -preview; the alias was renamed to -base at the server (2026-12-26) and the gate was
  // left as it is, so every served id passes denyPreview, and the gate is proven unchanged on that alias below.
  describe("eval-candidate (EVO#3 research lane)", () => {
    // Sorted, the order scripts/sync-model-whitelist.py --apply writes, so a refresh of the whitelist changes nothing.
    const ids = [
      "agent-venus-125ba6b",
      "flint-40b-a2.5b-abliterated",
      "gemma4-26b-a4b-unc",
      "gemma4-31b-it",
      "inkling-2-mini-abliterated",
      "mistral-small-3.2-24b",
      "muse-glimmer-1.5-30b",
      "muse-glimmer-1.5-30b-unc",
      "nemochonk-nano-95b-a7b-base",
      "nemochonk-nano-95b-a7b-unc",
      "ornith-1.5-122b",
      "ornith-1.5-35b-a3b",
      "qwen3-8b",
      "qwen3.6-35b-a3b",
      "qwen3.8-27b",
      "qwen3.8-27b-unc",
      "qwen3.8-flash-next-r3c",
      "qwen3.8-flash-next-unc",
      "qwen4-35b-a3b",
    ]
    // The server's n_ctx_slot: 65536 for the six large ids, 131072 for the rest.
    const slot65536 = new Set([
      "agent-venus-125ba6b",
      "nemochonk-nano-95b-a7b-base",
      "nemochonk-nano-95b-a7b-unc",
      "ornith-1.5-122b",
      "qwen3.8-flash-next-r3c",
      "qwen3.8-flash-next-unc",
    ])
    // denyPreview reads the id (guardrail-patterns.ts preview()): under its former -preview alias this candidate
    // would still be admitted by the whitelist and refused by the request gate, which is why the alias was renamed.
    const previewAlias = "nemochonk-nano-95b-a7b-base".replace(/-base$/, "-preview")

    test("whitelist is exactly the 19 candidate ids in both copies", () => {
      expect(whitelist(managed as Config, "eval-candidate")).toEqual(ids)
      expect(whitelist(profile as Config, "eval-candidate")).toEqual(ids)
    })

    test("the runtime model set equals the whitelist in both copies", () => {
      for (const config of [managed as Config, profile as Config]) {
        expect(Object.keys(config.providers?.["eval-candidate"]?.models ?? {}).sort()).toEqual(ids)
      }
    })

    // profile/AGENTS.md is loaded as `instructions`, so its id list reaches every session's system prompt.
    test("AGENTS.md names exactly the whitelisted eval-candidate ids", async () => {
      const text = await Bun.file(fileURLToPath(new URL("../AGENTS.md", import.meta.url))).text()
      const list = text.match(/`--model eval-candidate\/<id>` \(([^)]*)\)/)?.[1] ?? ""
      expect([...list.matchAll(/`([^`]+)`/g)].map((m) => m[1]).sort()).toEqual(ids)
      // and no other `eval-candidate/<id>` anywhere in the file names an id the lane does not serve
      const named = [...text.matchAll(/eval-candidate\/([A-Za-z0-9._-]+)/g)].map((m) => m[1])
      expect(named.filter((id) => !ids.includes(id))).toEqual([])
    })

    test("baseURL/apiKey are {env:...} substitutions in both copies", () => {
      for (const config of [managed as Config, profile as Config]) {
        const options = providerOptions(config, "eval-candidate")
        expect(options.baseURL).toBe("{env:EVAL_CANDIDATE_BASE_URL}")
        expect(options.apiKey).toBe("{env:EVAL_CANDIDATE_API_KEY}")
      }
    })

    test("the gate is unchanged: under its former -preview alias the same candidate would still be refused", () => {
      expect(preview({ id: "nemochonk-nano-95b-a7b-base", status: "active" })).toBe(false)
      expect(ids).not.toContain(previewAlias)
      expect(preview({ id: previewAlias, status: "active" })).toBe(true)
    })

    for (const id of ids) {
      test(`${id}: limit.context is the server's slot and limit.output is 16384 in both copies`, () => {
        const limit = { context: slot65536.has(id) ? 65536 : 131072, output: 16384 }
        expect(modelLimit(managed as Config, "eval-candidate", id)).toEqual(limit)
        expect(modelLimit(profile as Config, "eval-candidate", id)).toEqual(limit)
      })

      test(`${id}: free() is false (self-hosted, not free-tier)`, () => {
        expect(
          free({
            providerID: "eval-candidate",
            id,
            cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
          }),
        ).toBe(false)
      })

      test(`${id}: preview() is false`, () => {
        expect(preview({ id, status: "active" })).toBe(false)
      })
    }
  })
})
