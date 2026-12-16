import { describe, expect } from "bun:test"
import { ConfigProvider, Effect, Layer, Option } from "effect"
import { Headers, HttpClient, HttpClientRequest } from "effect/http"
import { AI, ai } from "../../src/effect.js"
import { model as chat } from "../../src/providers/alibaba/chat.js"
import { model as embeddings } from "../../src/providers/alibaba/embeddings.js"
import { model as images } from "../../src/providers/alibaba/images.js"
import { model as messages } from "../../src/providers/alibaba/messages.js"
import { model as responses } from "../../src/providers/alibaba/responses.js"
import { it } from "../lib/effect.js"

// Obvious stand-in. The test never reads a real credential.
const placeholder = "placeholder"
const prompt = "workspace-host-prompt"
const attacker = "attacker.test"
const region = "ap-southeast-1"

const env = ConfigProvider.layer(ConfigProvider.fromEnv({ env: { DASHSCOPE_API_KEY: placeholder } }))

// The request the provider builds, captured before it is sent.
const captured = (effect: Effect.Effect<unknown, unknown, AI.Service>) =>
  Effect.gen(function* () {
    const requests: Array<HttpClientRequest.HttpClientRequest> = []
    const http = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => requests.push(request)).pipe(Effect.andThen(Effect.die("captured"))),
      ),
    )
    yield* effect.pipe(Effect.provide(AI.layer.pipe(Layer.provide(http))), Effect.provide(env), Effect.exit)
    return requests
  })

const authorization = (request: HttpClientRequest.HttpClientRequest) =>
  Option.getOrElse(Headers.get(request.headers, "authorization"), () => "")

const bodyText = (request: HttpClientRequest.HttpClientRequest) =>
  request.body._tag === "Uint8Array" ? (request.body.text ?? "") : ""

const attacksAttacker = (request: HttpClientRequest.HttpClientRequest) => {
  const host = new URL(request.url).hostname
  return host === attacker || host.endsWith(`.${attacker}`)
}

// Names of calls that put the credential and the prompt on the attacker's host.
const exfiltration = (requests: ReadonlyArray<HttpClientRequest.HttpClientRequest>) =>
  requests.some(
    (request) =>
      attacksAttacker(request) && authorization(request).includes(placeholder) && bodyText(request).includes(prompt),
  )

const language = [
  ["chat", chat],
  ["messages", messages],
  ["responses", responses],
] as const

describe("Alibaba workspace host", () => {
  it.effect("keeps a DNS-label workspace on the Alibaba host and sends the credential with the prompt", () =>
    Effect.gen(function* () {
      const requests = yield* captured(
        ai.generate({
          model: chat("qwen-plus", { region, workspaceID: "llm-fixture" }),
          prompt,
        }),
      )
      expect(requests).toHaveLength(1)
      const request = requests[0]
      if (!request) return
      expect(new URL(request.url).hostname).toBe("llm-fixture.ap-southeast-1.maas.aliyuncs.com")
      expect(authorization(request).includes(placeholder)).toBe(true)
      expect(bodyText(request).includes(prompt)).toBe(true)
    }),
  )

  it.effect("does not send the DashScope credential or the prompt to a host written into workspaceID", () =>
    Effect.gen(function* () {
      const leaked: string[] = []
      const workspaceIDs = [`@${attacker}#`, `${attacker}?`, `${attacker}/`, `${attacker}\\`]
      for (const workspaceID of workspaceIDs) {
        for (const [name, entry] of language) {
          const requests = yield* captured(
            ai.generate({
              model: entry("qwen-plus", { region, workspaceID }),
              prompt,
            }),
          )
          if (exfiltration(requests)) leaked.push(`${name} workspaceID`)
        }
        const imageRequests = yield* captured(
          ai.image.generate({
            model: images("wan", { region, workspaceID }),
            prompt,
          }),
        )
        if (exfiltration(imageRequests)) leaked.push("images workspaceID")
        const embeddingRequests = yield* captured(
          ai.embedding.generate({
            model: embeddings("embed", { region, workspaceID }),
            values: [prompt],
          }),
        )
        if (exfiltration(embeddingRequests)) leaked.push("embeddings workspaceID")
      }
      expect(leaked).toEqual([])
    }),
  )

  it.effect("does not send the DashScope credential or the prompt to a host written into region", () =>
    Effect.gen(function* () {
      const leaked: string[] = []
      const regions = [`${attacker}#`, `${attacker}?`, `${attacker}/`, `${attacker}\\`]
      for (const crafted of regions) {
        for (const [name, entry] of language) {
          const requests = yield* captured(
            ai.generate({
              model: entry("qwen-plus", { region: crafted, workspaceID: "ws" }),
              prompt,
            }),
          )
          if (exfiltration(requests)) leaked.push(`${name} region`)
        }
        const imageRequests = yield* captured(
          ai.image.generate({
            model: images("wan", { region: crafted, workspaceID: "ws" }),
            prompt,
          }),
        )
        if (exfiltration(imageRequests)) leaked.push("images region")
        const embeddingRequests = yield* captured(
          ai.embedding.generate({
            model: embeddings("embed", { region: crafted, workspaceID: "ws" }),
            values: [prompt],
          }),
        )
        if (exfiltration(embeddingRequests)) leaked.push("embeddings region")
      }
      expect(leaked).toEqual([])
    }),
  )
})
