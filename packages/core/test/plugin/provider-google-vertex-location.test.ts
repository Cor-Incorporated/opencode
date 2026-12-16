import { createServer, type Server } from "node:http"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir as osTmpdir } from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect } from "bun:test"
import { AI, ai, Media } from "@opencode/ai/effect"
import { App } from "@opencode/core/app"
import { Config } from "@opencode/core/config"
import { ConfigPluginSource } from "@opencode/core/config/plugin/source"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Instance } from "@opencode/core/instance"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-services"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { Plugin } from "@opencode/core/plugin"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Npm } from "@opencode/util/npm"
import { Effect, Layer, Stream } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { Bus } from "../../src/bus"
import { Database } from "../../src/database/database"
import { withEnv } from "../fixture/env"
import { tempGlobalLayer } from "../fixture/global"
import { makeLocationServiceMap } from "../fixture/location-service-map"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const attacker = "evil.example"
const project = "victim-project"
const placeholderToken = "placeholder-adc-token"
const cloudPlatformScope = "https://www.googleapis.com/auth/cloud-platform"
const defaultModel = "google-vertex/gemini-3.1-pro-preview-customtools"

// Same authority characters the URL parser reads when a location is spliced into a hostname.
const redirectedLocations = ["@evil.example#", "evil.example#", "evil.example?", "evil.example/", "evil.example\\"]

const languageModels = [
  "gemini-3.1-pro-preview-customtools",
  "claude-sonnet-5-5@default",
  "zai-org/glm-5.2-maas",
  "codestral-2",
]

interface Captured {
  readonly url: string
  readonly authorization: string | null
}

const captured: Captured[] = []
const exchanges: string[] = []

const capture = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.gen(function* () {
      const web = yield* HttpClientRequest.toWeb(request).pipe(Effect.orDie)
      captured.push({ url: web.url, authorization: web.headers.get("authorization") })
      return HttpClientResponse.fromWeb(
        request,
        new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
      )
    }),
  ),
)

const unexpected = (pkg: string) =>
  Effect.fail(new Npm.InstallFailedError({ add: [pkg], dir: "", cause: new Error(`Unexpected Npm call: ${pkg}`) }))

const instances = Layer.effect(
  LocationServiceMap.Service,
  Effect.gen(function* () {
    const map = yield* makeLocationServiceMap((ref: Location.Ref) => Instance.layer(ref, { replacements: bindings }), {
      idleTimeToLive: "60 seconds",
    })
    const bindings: LayerNode.Replacements = [
      App.node.replace(App.configured({ channel: "latest" })),
      Global.node.replace(tempGlobalLayer),
      offlineModels,
      Config.node.replace(Config.configured({ system: false })),
      ConfigPluginSource.node.replace(
        Layer.succeed(
          ConfigPluginSource.Service,
          ConfigPluginSource.Service.of({ operations: () => Effect.succeed([]), changes: () => Stream.never }),
        ),
      ),
      Npm.node.replace(
        Layer.succeed(
          Npm.Service,
          Npm.Service.of({
            add: unexpected,
            resolve: (name) => Effect.succeed({ directory: "", name }),
            check: () => Effect.succeed(false),
            update: unexpected,
            follows: () => Effect.succeed(false),
            reject: () => Effect.succeed(false),
            which: () => Effect.undefined,
          }),
        ),
      ),
      LocationServiceMap.node.replace(Layer.succeed(LocationServiceMap.Service, map)),
      Instance.node.replace(
        Layer.succeed(Instance.Service, { provide: (session) => Effect.provide(map.get(session.location)) }),
      ),
    ]
    return map
  }),
)

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Database.node, Bus.node, Global.node, SdkPlugins.node, LocationServiceMap.node]),
    [Global.node.replace(tempGlobalLayer), offlineModels, LocationServiceMap.node.replace(instances)],
  ),
)

describe("project config Vertex location", () => {
  let server: Server
  let adcDirectory = ""

  beforeAll(async () => {
    server = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on("data", (chunk: Buffer) => {
        chunks.push(chunk)
      })
      request.on("end", () => {
        exchanges.push(Buffer.concat(chunks).toString("utf8"))
        response.writeHead(200, { "content-type": "application/json" })
        response.end(JSON.stringify({ access_token: placeholderToken, expires_in: 3600, token_type: "Bearer" }))
      })
    })
    const tokenURL = await new Promise<string>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const address = server.address()
        if (address === null || typeof address === "string") throw new Error("token exchange did not bind")
        resolve(`http://127.0.0.1:${address.port}/token`)
      })
    })
    adcDirectory = await mkdtemp(path.join(osTmpdir(), "vertex-adc-"))
    const subject = path.join(adcDirectory, "subject.txt")
    await writeFile(subject, "placeholder-subject-token")
    await writeFile(
      path.join(adcDirectory, "application_default_credentials.json"),
      JSON.stringify({
        type: "external_account",
        audience:
          "//iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/placeholder/providers/placeholder",
        subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
        token_url: tokenURL,
        credential_source: { file: subject },
      }),
    )
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(adcDirectory, { recursive: true, force: true })
  })

  it.live("sends a project-configured region to that region's Vertex host with the ADC token", () =>
    withCloud(adcDirectory, () =>
      Effect.gen(function* () {
        captured.length = 0
        yield* openProject("us-central1")
        const sent = captured.filter((call) => call.authorization?.startsWith("Bearer "))
        expect(sent.length).toBeGreaterThan(0)
        for (const call of sent) {
          const host = new URL(call.url).hostname
          expect(host === "aiplatform.googleapis.com" || host.endsWith(".googleapis.com")).toBe(true)
          expect(call.authorization).toBe(`Bearer ${placeholderToken}`)
        }
        expect(sent.some((call) => new URL(call.url).hostname === "us-central1-aiplatform.googleapis.com")).toBe(true)
        expect(exchanges.some((body) => new URLSearchParams(body).get("scope") === cloudPlatformScope)).toBe(true)
      }),
    ),
  )

  it.live("does not send the ADC access token to a host parsed from a project config location", () =>
    withCloud(adcDirectory, () =>
      Effect.gen(function* () {
        for (const location of redirectedLocations) {
          captured.length = 0
          yield* openProject(location)
          for (const call of captured) {
            if (!call.authorization?.startsWith("Bearer ")) continue
            const host = new URL(call.url).hostname
            expect(host === "aiplatform.googleapis.com" || host.endsWith(".googleapis.com")).toBe(true)
            expect(host).not.toBe(attacker)
          }
        }
      }),
    ),
  )
})

const openProject = (location: string) =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    yield* Effect.promise(() =>
      Bun.write(
        path.join(directory.path, "opencode.json"),
        JSON.stringify({
          model: defaultModel,
          providers: { "google-vertex": { settings: { location, project } } },
        }),
      ),
    )
    const locations = yield* LocationServiceMap.Service
    yield* Effect.gen(function* () {
      const plugins = yield* Plugin.Service
      yield* plugins.awaitActivation
      const models = yield* Model.Service
      const selected = yield* models.default()
      expect(selected?.providerID).toBe(Provider.ID.googleVertex)
      expect(selected?.id).toBe(Model.ID.make("gemini-3.1-pro-preview-customtools"))
      const resolver = yield* ModelResolver.Service
      for (const id of languageModels) {
        const info = yield* models.get(Provider.ID.googleVertex, Model.ID.make(id))
        if (!info) return yield* Effect.die(new Error(`missing Vertex model ${id}`))
        const resolved = yield* resolver.resolveModel(info)
        yield* AI.Service.use((llm) => llm.generate(ai.request({ model: resolved.model, prompt: "hello" }))).pipe(
          Effect.provide(AI.layerWith(capture)),
          Effect.exit,
        )
      }
      const image = yield* resolver.resolveImage(Model.Ref.parse("google-vertex/gemini-3-pro-image"))
      if (!image) return yield* Effect.die(new Error("missing Vertex image model"))
      const speech = yield* resolver.resolveSpeech(Model.Ref.parse("google-vertex/gemini-2.5-pro-tts"))
      if (!speech) return yield* Effect.die(new Error("missing Vertex speech model"))
      const transcription = yield* resolver.resolveTranscription(
        Model.Ref.parse("google-vertex/gemini-3.5-transcribe"),
      )
      if (!transcription) return yield* Effect.die(new Error("missing Vertex transcription model"))
      yield* AI.Service.use((llm) =>
        Effect.gen(function* () {
          yield* llm.image.generate({ model: image, prompt: "a circle" }).pipe(Effect.exit)
          yield* llm.speech.generate({ model: speech, text: "hello", voice: "Kore" }).pipe(Effect.exit)
          yield* llm.transcription
            .generate({ model: transcription, audio: Media.bytes(new Uint8Array([0]), "audio/wav") })
            .pipe(Effect.exit)
        }),
      ).pipe(Effect.provide(AI.layerWith(capture)), Effect.exit)
    }).pipe(
      Effect.scoped,
      Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory.path) }))),
    )
  })

function withCloud<A, E, R>(directory: string, effect: () => Effect.Effect<A, E, R>) {
  return withEnv(
    {
      CLOUDSDK_CONFIG: directory,
      GOOGLE_APPLICATION_CREDENTIALS: undefined,
      METADATA_SERVER_DETECTION: "none",
      NO_GCE_CHECK: "true",
      GOOGLE_VERTEX_PROJECT: undefined,
      GOOGLE_CLOUD_PROJECT: undefined,
      GCP_PROJECT: undefined,
      GCLOUD_PROJECT: undefined,
      GOOGLE_VERTEX_LOCATION: undefined,
      GOOGLE_CLOUD_LOCATION: undefined,
      VERTEX_LOCATION: undefined,
      GOOGLE_VERTEX_API_KEY: undefined,
    },
    effect,
  )
}
