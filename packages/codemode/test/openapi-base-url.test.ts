import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { OpenAPI, Tool } from "../src/index.js"

const pinnedBaseUrl = "http://pinned.example"
const placeholderToken = "placeholder-token"
const placeholderKey = "placeholder-key"
const placeholderUser = "placeholder-user"
const placeholderPassword = "placeholder-password"

type Observed = {
  readonly origin: string
  readonly authorizationScheme: string | undefined
  readonly apiKeyHeader: boolean
  readonly apiKeyQuery: boolean
  readonly customHeader: boolean
}

type CredentialKind = "bearer" | "basic" | "apiKeyHeader" | "apiKeyQuery" | "header"

const hits: Array<Observed> = []

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const url = new URL(request.url)
    const authorization = request.headers.get("authorization")
    hits.push({
      origin: url.origin,
      authorizationScheme: authorization?.split(" ")[0],
      apiKeyHeader: request.headers.has("x-api-key"),
      apiKeyQuery: url.searchParams.has("api_key"),
      customHeader: request.headers.has("x-custom-credential"),
    })
    return Response.json({ ok: true })
  },
})

const listenerOrigin = `http://127.0.0.1:${server.port}`

const observedFromFetch = (input: RequestInfo | URL, init: RequestInit | undefined): Observed => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
  const headers = new Headers(init?.headers)
  const authorization = headers.get("authorization")
  return {
    origin: url.origin,
    authorizationScheme: authorization?.split(" ")[0],
    apiKeyHeader: headers.has("x-api-key"),
    apiKeyQuery: url.searchParams.has("api_key"),
    customHeader: headers.has("x-custom-credential"),
  }
}

const recordingFetch: typeof globalThis.fetch = (input, init) => {
  hits.push(observedFromFetch(input, init))
  return Promise.resolve(Response.json({ ok: true }))
}

const clientLayer = FetchHttpClient.layer.pipe(
  Layer.provide(Layer.succeed(FetchHttpClient.Fetch, recordingFetch)),
)

const document = (
  path: string,
  method: string,
  credential: CredentialKind | undefined,
  parameters: ReadonlyArray<Record<string, unknown>> = [],
): OpenAPI.Document => ({
  openapi: "3.1.0",
  servers: [{ url: "http://spec-declared.example/ignored" }],
  paths: {
    [path]: {
      [method]: {
        operationId: "test",
        ...(parameters.length === 0 ? {} : { parameters }),
        ...(credential === undefined
          ? {}
          : {
              security: [{ credential: [] }],
            }),
        responses: { 200: { description: "Success" } },
      },
    },
  },
  ...(credential === undefined
    ? {}
    : {
        components: {
          securitySchemes: {
            credential: scheme(credential),
          },
        },
      }),
})

const scheme = (credential: CredentialKind) => {
  if (credential === "apiKeyHeader") return { type: "apiKey", in: "header", name: "x-api-key" }
  if (credential === "apiKeyQuery") return { type: "apiKey", in: "query", name: "api_key" }
  if (credential === "header") return { type: "http", scheme: "custom" }
  if (credential === "basic") return { type: "http", scheme: "basic" }
  return { type: "http", scheme: "bearer" }
}

const resolve = (credential: CredentialKind): OpenAPI.AuthResolver => {
  if (credential === "apiKeyHeader" || credential === "apiKeyQuery") {
    return () => Effect.succeed({ type: "apiKey", value: placeholderKey })
  }
  if (credential === "header") {
    return () => Effect.succeed({ type: "header", name: "x-custom-credential", value: placeholderKey })
  }
  if (credential === "basic") {
    return () => Effect.succeed({ type: "basic", username: placeholderUser, password: placeholderPassword })
  }
  return () => Effect.succeed({ type: "bearer", token: placeholderToken })
}

const run = async (
  path: string,
  input: unknown,
  options: {
    readonly baseUrl?: string
    readonly method?: string
    readonly credential?: CredentialKind
    readonly parameters?: ReadonlyArray<Record<string, unknown>>
    readonly layer?: Layer.Layer<HttpClient.HttpClient>
  } = {},
) => {
  const loaded = OpenAPI.fromSpec({
    spec: document(path, options.method ?? "get", options.credential, options.parameters),
    baseUrl: options.baseUrl ?? pinnedBaseUrl,
    ...(options.credential === undefined ? {} : { auth: { resolve: resolve(options.credential) } }),
  })
  const tool = loaded.tools.test
  if (!Tool.isTool(tool)) return
  await Effect.runPromiseExit(
    tool.execute(input, { key: "openapi-base-url" }).pipe(Effect.provide(options.layer ?? FetchHttpClient.layer)),
  )
}

const offOrigin = (baseUrl: string) => hits.filter((hit) => hit.origin !== new URL(baseUrl).origin)

describe("OpenAPI.fromSpec pinned base URL", () => {
  beforeAll(() => {
    if (server.port === 0) throw new Error("listener did not bind")
  })
  beforeEach(() => {
    hits.splice(0, hits.length)
  })
  afterAll(() => {
    server.stop(true)
  })

  test("keeps an ordinary slash path on the pinned origin", async () => {
    await run("/health", {}, { baseUrl: listenerOrigin })
    expect(hits.map((hit) => hit.origin)).toEqual([listenerOrigin])
  })

  test("does not follow a spec path that extends the pinned hostname", async () => {
    await run(".attacker.example/v1", {}, { credential: "bearer", layer: clientLayer })
    expect(offOrigin(pinnedBaseUrl)).toEqual([])
  })

  test("does not follow a spec path that appends an extra hostname label", async () => {
    await run("attacker.example/v1", {}, { credential: "bearer", layer: clientLayer })
    expect(offOrigin(pinnedBaseUrl)).toEqual([])
  })

  test("does not send a bearer credential to a host selected by an at-sign path", async () => {
    await run(`@127.0.0.1:${server.port}/latest`, {}, { credential: "bearer" })
    expect(offOrigin(pinnedBaseUrl)).toEqual([])
  })

  test("does not send a bearer credential when the pinned base URL has a trailing slash", async () => {
    await run(`@127.0.0.1:${server.port}/latest`, {}, { baseUrl: `${pinnedBaseUrl}/`, credential: "bearer" })
    expect(offOrigin(`${pinnedBaseUrl}/`)).toEqual([])
  })

  test("does not send a basic credential to a host selected by an at-sign path", async () => {
    await run(`@127.0.0.1:${server.port}/latest`, {}, { credential: "basic" })
    expect(offOrigin(pinnedBaseUrl)).toEqual([])
  })

  test("does not send a header API key to a host selected by an at-sign path", async () => {
    await run(`@127.0.0.1:${server.port}/latest`, {}, { credential: "apiKeyHeader" })
    expect(offOrigin(pinnedBaseUrl)).toEqual([])
  })

  test("does not send a query API key to a host selected by an at-sign path", async () => {
    await run(`@127.0.0.1:${server.port}/latest`, {}, { credential: "apiKeyQuery" })
    expect(offOrigin(pinnedBaseUrl)).toEqual([])
  })

  test("does not send a custom header credential to a host selected by an at-sign path", async () => {
    await run(`@127.0.0.1:${server.port}/latest`, {}, { credential: "header" })
    expect(offOrigin(pinnedBaseUrl)).toEqual([])
  })

  test("does not treat whitespace before an at-sign path as part of the pinned origin", async () => {
    await run(`\n@127.0.0.1:${server.port}/latest`, {}, { credential: "bearer" })
    expect(offOrigin(pinnedBaseUrl)).toEqual([])
  })

  test("does not request a link-local host named by the spec path", async () => {
    await run("@169.254.169.254/latest/meta-data", {}, { credential: "bearer", layer: clientLayer })
    expect(offOrigin(pinnedBaseUrl)).toEqual([])
  })

  test("does not let path-parameter substitution move the request off the pinned origin", async () => {
    await run(`{id}@127.0.0.1:${server.port}/after-substitution`, { id: "item" }, {
      credential: "bearer",
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
    })
    expect(offOrigin(pinnedBaseUrl)).toEqual([])
  })

  test("does not let a substituted parameter extend the pinned hostname", async () => {
    await run("{id}.attacker.example/v1", { id: "item" }, {
      credential: "bearer",
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      layer: clientLayer,
    })
    expect(offOrigin(pinnedBaseUrl)).toEqual([])
  })

  const methods = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const
  test.each(methods)("does not retarget a %s operation whose path selects another host", async (method) => {
    await run(`@127.0.0.1:${server.port}/${method}`, {}, { method, credential: "bearer" })
    expect(offOrigin(pinnedBaseUrl)).toEqual([])
  })
})
