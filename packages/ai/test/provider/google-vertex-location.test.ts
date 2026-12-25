import { createServer, type Server } from "node:http"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { AI, ai } from "../../src/effect.js"
import { GoogleVertex } from "../../src/providers/google-vertex.js"
import { it } from "../lib/effect.js"
import { runtimeLayer } from "../lib/http.js"

const attacker = "evil.example"
const project = "victim-project"
const placeholderToken = "placeholder-adc-token"
const cloudPlatformScope = "https://www.googleapis.com/auth/cloud-platform"

// Characters that the URL parser treats as authority syntax once they are spliced into a hostname.
const redirectedLocations = ["@evil.example#", "evil.example#", "evil.example?", "evil.example/", "evil.example\\"]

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

const client = runtimeLayer(capture)

describe("Google Vertex location", () => {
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
    adcDirectory = await mkdtemp(join(tmpdir(), "vertex-adc-"))
    const subject = join(adcDirectory, "subject.txt")
    await writeFile(subject, "placeholder-subject-token")
    await writeFile(
      join(adcDirectory, "application_default_credentials.json"),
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

  it.live("keeps a regional location on that region's Vertex host and mints an ADC token", () =>
    isolated(adcDirectory, () =>
      Effect.gen(function* () {
        captured.length = 0
        const model = GoogleVertex.googleVertex({ project, location: "us-central1" }).model("gemini-3.5-flash")
        yield* AI.Service.use((llm) => llm.generate(ai.request({ model, prompt: "hello" }))).pipe(
          Effect.provide(client),
          Effect.exit,
        )
        const sent = captured.filter((call) => call.authorization?.startsWith("Bearer "))
        expect(sent.length).toBeGreaterThan(0)
        for (const call of sent) {
          expect(new URL(call.url).hostname).toBe("us-central1-aiplatform.googleapis.com")
          expect(call.authorization).toBe(`Bearer ${placeholderToken}`)
        }
        expect(exchanges.some((body) => new URLSearchParams(body).get("scope") === cloudPlatformScope)).toBe(true)
      }),
    ),
  )

  for (const location of redirectedLocations) {
    it.live(`does not send the ADC access token to a host parsed from location ${JSON.stringify(location)}`, () =>
      isolated(adcDirectory, () =>
        Effect.gen(function* () {
          const provider = GoogleVertex.googleVertex({ project, location })
          const attempts = [
            AI.Service.use((llm) =>
              llm.generate(ai.request({ model: provider.model("gemini-3.5-flash"), prompt: "hello" })),
            ),
            AI.Service.use((llm) =>
              llm.generate(
                ai.request({
                  model: provider.model("gemini-3.5-flash", { api: "interactions" }),
                  prompt: "hello",
                }),
              ),
            ),
            AI.Service.use((llm) =>
              llm.generate(
                ai.request({ model: provider.model("claude-sonnet-4-6", { api: "messages" }), prompt: "hello" }),
              ),
            ),
            AI.Service.use((llm) =>
              llm.generate(
                ai.request({ model: provider.model("codestral-2", { api: "mistral-chat" }), prompt: "hello" }),
              ),
            ),
            AI.Service.use((llm) =>
              llm.generate(
                ai.request({
                  model: provider.model("zai-org/glm-5.2-maas", { api: "chat-completions" }),
                  prompt: "hello",
                }),
              ),
            ),
            AI.Service.use((llm) =>
              llm.generate(
                ai.request({ model: provider.model("muse-wonder-1.0", { api: "responses" }), prompt: "hello" }),
              ),
            ),
            AI.Service.use((llm) =>
              llm.image.generate({
                model: provider.image("gemini-3-pro-image", { api: "google-images" }),
                prompt: "a circle",
              }),
            ),
            AI.Service.use((llm) =>
              llm.speech.generate({
                model: provider.speech("gemini-2.5-pro-tts", { api: "google-speech" }),
                text: "hello",
                voice: "Kore",
              }),
            ),
            AI.Service.use((llm) =>
              llm.embedding.generate({
                model: provider.embedding("gemini-embedding-2"),
                values: ["hello"],
              }),
            ),
          ]
          captured.length = 0
          for (const attempt of attempts) yield* attempt.pipe(Effect.provide(client), Effect.exit)
          assertCredentialsStayAtGoogle(captured)
        }),
      ),
    )
  }
})

// A credential-bearing request may only be addressed to a Google API host.
function assertCredentialsStayAtGoogle(calls: readonly Captured[]) {
  for (const call of calls) {
    if (!call.authorization?.startsWith("Bearer ")) continue
    const host = new URL(call.url).hostname
    expect(host === "aiplatform.googleapis.com" || host.endsWith(".googleapis.com")).toBe(true)
    expect(host).not.toBe(attacker)
  }
}

function isolated<A, E, R>(directory: string, effect: () => Effect.Effect<A, E, R>) {
  const names = [
    "CLOUDSDK_CONFIG",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "METADATA_SERVER_DETECTION",
    "NO_GCE_CHECK",
    "GOOGLE_VERTEX_PROJECT",
    "GOOGLE_CLOUD_PROJECT",
    "GCP_PROJECT",
    "GCLOUD_PROJECT",
    "GOOGLE_VERTEX_LOCATION",
    "GOOGLE_CLOUD_LOCATION",
    "VERTEX_LOCATION",
    "GOOGLE_VERTEX_API_KEY",
  ]
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]))
  process.env.CLOUDSDK_CONFIG = directory
  delete process.env.GOOGLE_APPLICATION_CREDENTIALS
  process.env.METADATA_SERVER_DETECTION = "none"
  process.env.NO_GCE_CHECK = "true"
  for (const name of names.slice(4)) delete process.env[name]
  return effect().pipe(
    Effect.ensuring(
      Effect.sync(() => {
        for (const name of names) {
          const value = previous[name]
          if (value === undefined) {
            delete process.env[name]
            continue
          }
          process.env[name] = value
        }
      }),
    ),
  )
}
