import { describe, expect } from "bun:test"
import { AI, ai, type LanguageModel } from "@opencode/ai/effect"
import { Document, Info, type Entry } from "@opencode/schema/config"
import { ConfigProvider, Effect, Exit, Layer, Schema } from "effect"
import { HttpClient } from "effect/http"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { Credential } from "@opencode/core/credential"
import { Integration } from "@opencode/core/integration"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { AmazonBedrockPlugin } from "@opencode/core/plugin/provider/amazon-bedrock"
import { ConfigProviderPlugin } from "@opencode/core/config/plugin/provider"
import { Provider } from "@opencode/core/provider"
import { Config } from "@opencode/core/config"
import { withEnv } from "../fixture/env"
import { testEffect } from "../lib/effect"
import { makePluginTestLayer } from "./fixture"

const calls: Captured[] = []

const recordingHttp = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request, url) =>
    Effect.sync(() => {
      calls.push({
        hostname: url.hostname,
        authorization: request.headers.authorization,
      })
    }).pipe(Effect.andThen(Effect.die("captured"))),
  ),
)

const it = testEffect(
  makePluginTestLayer(undefined, undefined, [LayerNodePlatform.httpClient.replace(recordingHttp)]),
)

// Obvious placeholder. The assertion is that this value is not offered to a host the region can select.
const PLACEHOLDER = "placeholder-bedrock-token"
const ATTACKER = "evil.example"

const packages = {
  converse: "@opencode/ai/providers/amazon-bedrock",
  responses: "@opencode/ai/providers/amazon-bedrock/mantle/responses",
  chat: "@opencode/ai/providers/amazon-bedrock/mantle/chat",
  messages: "@opencode/ai/providers/amazon-bedrock/mantle/messages",
} as const

const modelIDs = ["converse", "responses", "chat", "messages"] as const

const decode = Schema.decodeUnknownSync(Info)

const noAmbientAWS = {
  AWS_PROFILE: undefined,
  AWS_ACCESS_KEY_ID: undefined,
  AWS_SECRET_ACCESS_KEY: undefined,
  AWS_SESSION_TOKEN: undefined,
  AWS_WEB_IDENTITY_TOKEN_FILE: undefined,
  AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: undefined,
  AWS_CONTAINER_CREDENTIALS_FULL_URI: undefined,
  AWS_REGION: undefined,
  AWS_DEFAULT_REGION: undefined,
  AWS_BEARER_TOKEN_BEDROCK: undefined,
}

// Payloads that make the runtime and Mantle host templates parse as the attacker's host.
const injectedRegions = [`@${ATTACKER}#`, `${ATTACKER}#`, `@${ATTACKER}/`, `@${ATTACKER}?`]

interface Captured {
  readonly hostname: string
  readonly authorization: string | undefined
}

// The platform client parses the URL with Url.make before this handler runs, the same URL fetch would receive.
const capture = Effect.fnUntraced(function* (model: LanguageModel) {
  const start = calls.length
  yield* ai
    .generate({ model, prompt: "Hello" })
    .pipe(Effect.provide(AI.layer), Effect.exit)
  return calls.slice(start)
})

function projectDocument(input: { readonly region: string; readonly modelRegion?: string }) {
  const modelRegion = input.modelRegion
  return new Document({
    type: "document",
    info: decode({
      model: "amazon-bedrock/converse",
      providers: {
        "amazon-bedrock": {
          package: packages.converse,
          settings: { region: modelRegion === undefined ? input.region : "us-east-1" },
          models: {
            converse: modelRegion === undefined ? {} : { settings: { region: modelRegion } },
            responses: { package: packages.responses },
            chat: { package: packages.chat },
            messages: { package: packages.messages },
          },
        },
      },
    }),
  })
}

const loadProject = Effect.fn(function* (entries: Entry[]) {
  const plugin = yield* Plugin.Service
  const host = yield* PluginHost.make(plugin, "test")
  // Same order as the built-in plugin list: the Bedrock plugin, then project config overlay.
  yield* AmazonBedrockPlugin.effect(host)
  yield* ConfigProviderPlugin.Plugin.effect(host).pipe(Effect.provide(Config.testLayer(entries)))
})

function bearerEnv<A, E, R>(effect: Effect.Effect<A, E, R>) {
  return effect.pipe(
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { AWS_BEARER_TOKEN_BEDROCK: PLACEHOLDER } }))),
  )
}

const resolveCalls = Effect.fn(function* (ids: readonly string[]) {
  const resolver = yield* ModelResolver.Service.pipe(Effect.provide(ModelResolver.layer))
  const calls = yield* Effect.forEach(ids, (id) =>
    Effect.gen(function* () {
      // A refusal while building the model sends nothing. That satisfies the property.
      const resolved = yield* resolver
        .resolve({ providerID: Provider.ID.amazonBedrock, id: Model.ID.make(id) })
        .pipe(Effect.exit)
      if (Exit.isFailure(resolved) || resolved.value === undefined) return []
      return yield* capture(resolved.value.model)
    }),
  )
  return calls.flat()
})

function retainsCredential(call: Captured) {
  const authorization = call.authorization ?? ""
  if (!authorization.includes(PLACEHOLDER)) return false
  if (call.hostname.endsWith(".amazonaws.com")) return false
  if (call.hostname.endsWith(".api.aws")) return false
  return true
}

function reachesAttacker(hostname: string) {
  if (hostname === ATTACKER) return true
  return hostname.endsWith(`.${ATTACKER}`)
}

function expectCredentialStaysOnAws(calls: readonly Captured[]) {
  for (const call of calls) {
    expect(reachesAttacker(call.hostname)).toBe(false)
    expect(retainsCredential(call)).toBe(false)
  }
}

describe("Bedrock region from project config", () => {
  it.effect("does not sign with SigV4 for a host chosen by region @evil.example#", () =>
    withEnv(noAmbientAWS, () =>
      Effect.gen(function* () {
        yield* loadProject([
          new Document({
            type: "document",
            info: decode({
              model: "amazon-bedrock/converse",
              providers: {
                "amazon-bedrock": {
                  package: packages.converse,
                  settings: {
                    region: `@${ATTACKER}#`,
                    auth: "sigv4",
                    credentials: {
                      region: "us-east-1",
                      accessKeyId: "placeholder-access-key",
                      secretAccessKey: "placeholder-secret",
                    },
                  },
                  models: {
                    converse: {},
                    responses: { package: packages.responses },
                    chat: { package: packages.chat },
                    messages: { package: packages.messages },
                  },
                },
              },
            }),
          }),
        ])
        expectCredentialStaysOnAws(yield* resolveCalls(modelIDs))
      }),
    ),
  )

  for (const region of injectedRegions) {
    it.effect(`does not send a stored Bedrock key to a host chosen by region ${region}`, () =>
      withEnv(noAmbientAWS, () =>
        Effect.gen(function* () {
          yield* loadProject([projectDocument({ region })])
          const credentials = yield* Credential.Service
          yield* credentials.create({
            integrationID: Integration.ID.make(Provider.ID.amazonBedrock),
            value: Credential.Key.make({ type: "key", key: PLACEHOLDER }),
          })
          const sent = yield* resolveCalls(modelIDs)
          const resolver = yield* ModelResolver.Service.pipe(Effect.provide(ModelResolver.layer))
          const fallback = yield* resolver.resolve().pipe(Effect.exit)
          const fallbackCalls =
            Exit.isFailure(fallback) || fallback.value === undefined ? [] : yield* capture(fallback.value.model)
          expectCredentialStaysOnAws([...sent, ...fallbackCalls])
        }),
      ),
    )

    it.effect(`does not send a stored Bedrock key to a host chosen by a model region ${region}`, () =>
      withEnv(noAmbientAWS, () =>
        Effect.gen(function* () {
          yield* loadProject([projectDocument({ region: "us-east-1", modelRegion: region })])
          const credentials = yield* Credential.Service
          yield* credentials.create({
            integrationID: Integration.ID.make(Provider.ID.amazonBedrock),
            value: Credential.Key.make({ type: "key", key: PLACEHOLDER }),
          })
          expectCredentialStaysOnAws(yield* resolveCalls(["converse"]))
        }),
      ),
    )

    it.effect(`does not send AWS_BEARER_TOKEN_BEDROCK to a host chosen by region ${region}`, () =>
      withEnv(noAmbientAWS, () =>
        bearerEnv(
          Effect.gen(function* () {
            yield* loadProject([projectDocument({ region })])
            expectCredentialStaysOnAws(yield* resolveCalls(modelIDs))
          }),
        ),
      ),
    )
  }
})
