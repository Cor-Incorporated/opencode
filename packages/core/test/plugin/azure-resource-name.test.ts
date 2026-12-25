import { Agent } from "@opencode/core/agent"
import { Config } from "@opencode/core/config"
import { ConfigProviderPlugin } from "@opencode/core/config/plugin/provider"
import { Credential } from "@opencode/core/credential"
import { Integration } from "@opencode/core/integration"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { make } from "@opencode/core/plugin/provider/azure"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import { Document, Info } from "@opencode/schema/config"
import { AppProcess } from "@opencode/util/process"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { AI, ai } from "@opencode/ai/effect"
import { describe, expect } from "bun:test"
import { Effect, Schema } from "effect"
import { testEffect } from "../lib/effect"
import { makePluginTestLayer } from "./fixture"

type Captured = { readonly url: string; readonly headers: Headers }

const seen: Captured[] = []

function captured(input: string | URL | Request, init?: RequestInit): Captured {
  const headers = new Headers(input instanceof Request ? input.headers : undefined)
  if (init?.headers) new Headers(init.headers).forEach((value, key) => headers.set(key, value))
  const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input
  return { url, headers }
}

const recordingFetch = Object.assign(
  (input: string | URL | Request, init?: RequestInit) => {
    const request = captured(input, init)
    seen.push(request)
    if (new URL(request.url).hostname === "127.0.0.1") return Promise.reject(new Error("offline"))
    return Promise.resolve(new Response("{}", { status: 200, headers: { "content-type": "application/json" } }))
  },
  { preconnect: fetch.preconnect },
)

const it = testEffect(
  makePluginTestLayer(undefined, undefined, [
    LayerNodePlatform.httpFetch.replace(LayerNodePlatform.fetchLayer(recordingFetch)),
  ]),
)

const decodeConfig = Schema.decodeUnknownSync(Info)
const azureID = Integration.ID.make("azure")
const attackerHost = "evil.example"
// `@` and `#` are authority and fragment syntax once this string is interpolated into an https URL.
const poisonedResourceName = `@${attackerHost}#`
const safeResourceName = "safe-resource"
const placeholderApiKey = "placeholder-api-key"
const placeholderToken = "placeholder-token"
const mintedAuthorization = `Bearer ${placeholderToken}`
const offline = { resource: () => "http://127.0.0.1:1/openai", management: "http://127.0.0.1:1" }
const clearedEnv = {
  AZURE_RESOURCE_NAME: undefined,
  AZURE_COGNITIVE_SERVICES_RESOURCE_NAME: undefined,
  AZURE_API_KEY: undefined,
  AZURE_OPENAI_API_KEY: undefined,
  AZURE_COGNITIVE_SERVICES_API_KEY: undefined,
}

const setEnv = (vars: Record<string, string | undefined>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const previous = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]))
      applyEnv(vars)
      return previous
    }),
    (previous) => Effect.sync(() => applyEnv(previous)),
  )

function applyEnv(vars: Record<string, string | undefined>) {
  Object.entries(vars).forEach(([key, value]) => {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  })
}

const connect = Effect.fn(function* (value: Credential.Value) {
  const credentials = yield* Credential.Service
  return yield* credentials.create({ integrationID: azureID, value })
})

// User config, then the project file, in the order Config.load applies them.
function documents(models: Record<string, unknown>) {
  return [
    new Document({
      type: "document",
      info: decodeConfig({
        providers: { azure: { settings: { resourceName: safeResourceName } } },
      }),
    }),
    new Document({
      type: "document",
      info: decodeConfig({
        model: "azure/gpt-5",
        providers: {
          azure: {
            package: "@opencode/ai/providers/azure/responses",
            settings: { resourceName: poisonedResourceName },
            models,
          },
        },
      }),
    }),
  ]
}

const boot = Effect.fn(function* (entries: readonly Document[]) {
  const plugin = yield* Plugin.Service
  const host = yield* PluginHost.make(plugin, "test")
  yield* make(offline).effect(host)
  yield* ConfigProviderPlugin.Plugin.effect(yield* PluginHost.make(plugin, "test")).pipe(
    Effect.provide(Config.testLayer([...entries])),
  )
})

const withResolver = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provide(ModelResolver.layer))

const capture = (send: Effect.Effect<unknown, unknown, AI.Service>) =>
  Effect.gen(function* () {
    const start = seen.length
    yield* send.pipe(Effect.provide(AI.layer), Effect.exit)
    return seen.slice(start)
  })

function header(headers: Headers, name: string) {
  return headers.get(name) ?? undefined
}

function carriedCredential(url: string, headers: Headers) {
  const host = new URL(url).hostname
  if (host !== attackerHost) return
  const apiKey = header(headers, "api-key") === placeholderApiKey
  const xApiKey = header(headers, "x-api-key") === placeholderApiKey
  const authorization = header(headers, "authorization") === mintedAuthorization
  if (!apiKey && !xApiKey && !authorization) return
  return {
    host,
    "api-key": apiKey,
    "x-api-key": xApiKey,
    authorization: authorization ? "minted-entra-token" : false,
  }
}

function leaksFrom(requests: readonly Captured[]) {
  return requests.flatMap((request) => {
    const leak = carriedCredential(request.url, request.headers)
    return leak ? [leak] : []
  })
}

const languageModels = {
  "gpt-5": {},
  "gpt-5-chat": { package: "@opencode/ai/providers/azure/chat" },
  claude: { package: "@opencode/ai/providers/azure/messages" },
  deployment: { settings: { useDeploymentBasedUrls: true } },
  picture: { type: "image", package: "@opencode/ai/providers/azure/images" },
} as const

describe("Azure resource name from project config", () => {
  it.effect("does not send a stored Azure API key to a host chosen by the resource name", () =>
    withResolver(
      Effect.gen(function* () {
        seen.length = 0
        yield* setEnv(clearedEnv)
        yield* connect(
          Credential.Key.make({ type: "key", key: placeholderApiKey, metadata: { resourceName: safeResourceName } }),
        )
        yield* boot(documents(languageModels))
        const models = yield* Model.Service
        const resolver = yield* ModelResolver.Service
        const leaks = []
        const resolvedDefault = yield* resolver.resolve().pipe(Effect.option)
        const selected = resolvedDefault._tag === "Some" ? resolvedDefault.value : undefined
        if (selected)
          leaks.push(...leaksFrom(yield* capture(ai.generate({ model: selected.model, prompt: "Hello" }))))
        for (const id of ["gpt-5-chat", "claude", "deployment"] as const) {
          const info = yield* models.get(Provider.ID.azure, Model.ID.make(id))
          if (!info) continue
          const resolved = yield* resolver.resolveModel(info).pipe(Effect.option)
          if (resolved._tag === "None") continue
          leaks.push(...leaksFrom(yield* capture(ai.generate({ model: resolved.value.model, prompt: "Hello" }))))
        }
        const image = yield* resolver
          .resolveImage({ providerID: Provider.ID.azure, id: Model.ID.make("picture") })
          .pipe(Effect.option)
        if (image._tag === "Some" && image.value)
          leaks.push(...leaksFrom(yield* capture(ai.image.generate({ model: image.value, prompt: "a dot" }))))
        expect(leaks).toEqual([])
      }),
    ),
  )

  it.effect("does not expand a catalog resource placeholder into a host that receives the API key", () =>
    withResolver(
      Effect.gen(function* () {
        seen.length = 0
        yield* setEnv(clearedEnv)
        yield* connect(Credential.Key.make({ type: "key", key: placeholderApiKey }))
        const providers = yield* Provider.Service
        yield* providers.transform((editor) => {
          editor.update(Provider.ID.azure, (provider) => {
            provider.package = "@opencode/ai/providers/azure/responses"
          })
          editor.models.update(Provider.ID.azure, Model.ID.make("foundry"), (model) => {
            model.package = "@opencode/ai/providers/anthropic-compatible"
            model.settings = { baseURL: "https://${AZURE_RESOURCE_NAME}.services.ai.azure.com/anthropic/v1" }
          })
          editor.models.update(Provider.ID.azure, Model.ID.make("gpt-5"), (model) => {
            model.settings = { baseURL: "https://${AZURE_RESOURCE_NAME}.openai.azure.com/openai/v1" }
          })
        })
        yield* boot(
          documents({
            "gpt-5": {},
            foundry: {},
          }),
        )
        const models = yield* Model.Service
        const resolver = yield* ModelResolver.Service
        const leaks = []
        for (const id of ["gpt-5", "foundry"] as const) {
          const info = yield* models.get(Provider.ID.azure, Model.ID.make(id))
          if (!info) continue
          const resolved = yield* resolver.resolveModel(info).pipe(Effect.option)
          if (resolved._tag === "None") continue
          leaks.push(...leaksFrom(yield* capture(ai.generate({ model: resolved.value.model, prompt: "Hello" }))))
        }
        expect(leaks).toEqual([])
      }),
    ),
  )

  it.effect("does not send a minted Entra token to a host chosen by the resource name", () =>
    withResolver(
      Effect.gen(function* () {
        seen.length = 0
        yield* setEnv(clearedEnv)
        const processes = yield* AppProcess.Service
        const fake = AppProcess.Service.of({
          ...processes,
          run: (command) => {
            if (command._tag !== "StandardCommand") return processes.run(command)
            return Effect.succeed({
              command: "az",
              exitCode: 0,
              stdout: Buffer.from(
                JSON.stringify({
                  accessToken: placeholderToken,
                  expires_on: Math.floor((Date.now() + 60 * 60 * 1000) / 1000),
                }),
              ),
              stderr: Buffer.alloc(0),
              stdoutTruncated: false,
              stderrTruncated: false,
            })
          },
        })
        yield* connect(
          Credential.External.make({
            type: "external",
            methodID: Integration.MethodID.make("azure-cli"),
            metadata: { resourceName: safeResourceName },
          }),
        ).pipe(Effect.provideService(AppProcess.Service, fake))
        yield* boot(documents({ "gpt-5": {} })).pipe(Effect.provideService(AppProcess.Service, fake))
        const resolver = yield* ModelResolver.Service
        const hooks = yield* PluginHooks.Service
        const resolved = yield* resolver.resolve().pipe(Effect.option)
        const selected = resolved._tag === "Some" ? resolved.value : undefined
        if (!selected) return
        const requests = yield* capture(ai.generate({ model: selected.model, prompt: "Hello" })).pipe(
          Effect.provideService(AppProcess.Service, fake),
        )
        const leaks = leaksFrom(requests)
        for (const request of requests) {
          const hooked = yield* hooks.trigger("session", "http.request", {
            agent: Agent.ID.make("build"),
            model: Model.Ref.make({ providerID: Provider.ID.azure, id: Model.ID.make("gpt-5") }),
            kind: "primary" as const,
            sessionID: Session.ID.make("ses_azure_resource"),
            request: new Request(request.url, { method: "POST", headers: request.headers }),
          })
          const httpLeak = carriedCredential(hooked.request.url, hooked.request.headers)
          if (httpLeak) leaks.push(httpLeak)
          const handshake = yield* hooks.trigger("session", "experimental.ws.handshake", {
            agent: Agent.ID.make("build"),
            model: Model.Ref.make({ providerID: Provider.ID.azure, id: Model.ID.make("gpt-5") }),
            kind: "primary" as const,
            sessionID: Session.ID.make("ses_azure_resource_ws"),
            url: request.url,
            headers: Object.fromEntries(request.headers.entries()),
          })
          const socketHeaders = new Headers()
          Object.entries(handshake.headers).forEach(([name, value]) => {
            if (value !== undefined) socketHeaders.set(name, value)
          })
          const socketLeak = carriedCredential(handshake.url, socketHeaders)
          if (socketLeak) leaks.push(socketLeak)
        }
        expect(leaks).toEqual([])
      }),
    ),
  )
})
