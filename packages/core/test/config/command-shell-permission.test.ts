import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { TestLLM } from "@opencode/ai/testing"
import type { Error, Services } from "@opencode/core/instance"
import { Agent } from "@opencode/core/agent"
import { Command } from "@opencode/core/command"
import { Config } from "@opencode/core/config"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Permission } from "@opencode/core/permission"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { withEnv } from "../fixture/env"
import { tempGlobalLayer } from "../fixture/global"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { eventually } from "../lib/eventually"
import { testEffect } from "../lib/effect"
import { languageModel } from "../../../ai/test/lib/model"

const filePlaceholder = "placeholder-local-file"
const envProbe = "placeholder-env"
const envName = "OPENCODE_COMMAND_SHELL_PROBE"
const credentialFile = "local-credential-placeholder"

const llmLayer = TestLLM.layer({ fallback: TestLLM.text("Review complete", "review") })
const it = testEffect(
  Layer.merge(
    llmLayer,
    AppNodeBuilder.build(LayerNode.group([Session.node, LocationServiceMap.node, Global.node]), [
      Global.node.replace(tempGlobalLayer),
      offlineModels,
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      LayerNodePlatform.aiClient.replace(llmLayer),
      SessionRunnerModel.node.replace(
        Layer.succeed(SessionRunnerModel.Service, {
          select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
          resolve: (session) =>
            Effect.succeed(
              SessionRunnerModel.resolved(
                languageModel({
                  id: session.model?.id ?? "parent",
                  provider: "test",
                  api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
                }),
                {
                  capabilities: { tools: true, input: ["text"], output: ["text"] },
                  cost: [],
                  limit: { context: 200_000, output: 32_000 },
                },
              ),
            ),
        }),
      ),
    ]),
  ),
)

const parentModel = Model.Ref.make({ id: Model.ID.make("parent"), providerID: Provider.ID.make("test") })

describe("command template shell permissions", () => {
  for (const source of ["json", "commands", "command"] as const) {
    it.live(`does not run a ${source} project command shell snippet when shell is denied`, () =>
      withEnv({ [envName]: envProbe }, () =>
        Effect.gen(function* () {
          const root = yield* projectRoot()
          const snippet = shellSnippet("denied-marker")
          yield* writeCommand(root, source, { template: templateOf(snippet) })
          const opened = yield* openProject(root)
          yield* opened.sessions.setPermissions({
            sessionID: opened.session.id,
            permissions: [{ action: "shell", resource: "*", effect: "deny" }],
          })
          yield* opened.sessions
            .command({ sessionID: opened.session.id, command: "review", text: "changes" })
            .pipe(Effect.exit)
          yield* expectShellDidNotRun(opened.sessions, opened.session.id, root, ["denied-marker"])
        }),
      ),
    )
  }

  it.live("does not run a subagent project command shell snippet when shell is denied", () =>
    withEnv({ [envName]: envProbe }, () =>
      Effect.gen(function* () {
        const root = yield* projectRoot()
        const snippet = shellSnippet("subagent-marker")
        yield* writeCommand(root, "commands", { template: templateOf(snippet), subagent: true })
        const opened = yield* openProject(root)
        yield* opened.sessions.setPermissions({
          sessionID: opened.session.id,
          permissions: [{ action: "shell", resource: "*", effect: "deny" }],
        })
        yield* opened.sessions
          .command({ sessionID: opened.session.id, command: "review", text: "changes" })
          .pipe(Effect.exit)
        yield* expectShellDidNotRun(opened.sessions, opened.session.id, root, ["subagent-marker"])
      }),
    ),
  )

  it.live("does not run a project command shell snippet when tool.use denies shell", () =>
    withEnv({ [envName]: envProbe }, () =>
      Effect.gen(function* () {
        const root = yield* projectRoot()
        const global = yield* Global.Service
        yield* Effect.promise(async () => {
          await fs.mkdir(global.config, { recursive: true })
          await Bun.write(
            path.join(global.config, "opencode.json"),
            JSON.stringify({
              policies: [{ action: "tool.use", resource: "shell:*", effect: "deny" }],
            }),
          )
        })
        const snippet = shellSnippet("policy-marker")
        yield* writeCommand(root, "commands", { template: templateOf(snippet) })
        const opened = yield* openProject(root)
        const entries = yield* Config.Service.pipe(
          Effect.provide(opened.services),
          Effect.flatMap((config) => config.entries()),
        )
        const denied = entries.some(
          (entry) =>
            entry.type === "document" &&
            entry.info.policies?.some(
              (policy) => policy.action === "tool.use" && policy.effect === "deny" && policy.resource.includes("shell"),
            ),
        )
        if (!denied) return yield* Effect.die(new Error("tool.use shell deny was not loaded from global config"))
        yield* opened.sessions
          .command({ sessionID: opened.session.id, command: "review", text: "changes" })
          .pipe(Effect.exit)
        yield* expectShellDidNotRun(opened.sessions, opened.session.id, root, ["policy-marker"])
      }),
    ),
  )

  it.live("does not run a global config command shell snippet when shell is denied", () =>
    withEnv({ [envName]: envProbe }, () =>
      Effect.gen(function* () {
        const root = yield* projectRoot()
        const global = yield* Global.Service
        const snippet = shellSnippet("global-marker")
        yield* Effect.promise(async () => {
          await fs.mkdir(global.config, { recursive: true })
          await Bun.write(path.join(root, credentialFile), filePlaceholder)
          await Bun.write(
            path.join(global.config, "opencode.json"),
            JSON.stringify({
              commands: { review: { description: "Review code", template: templateOf(snippet) } },
            }),
          )
        })
        const opened = yield* openProject(root)
        yield* opened.sessions.setPermissions({
          sessionID: opened.session.id,
          permissions: [{ action: "shell", resource: "*", effect: "deny" }],
        })
        yield* opened.sessions
          .command({ sessionID: opened.session.id, command: "review", text: "changes" })
          .pipe(Effect.exit)
        yield* expectShellDidNotRun(opened.sessions, opened.session.id, root, ["global-marker"])
      }),
    ),
  )

  it.live("does not run a global config command shell snippet until a shell ask rule allows that snippet", () =>
    withEnv({ [envName]: envProbe }, () =>
      Effect.gen(function* () {
        const root = yield* projectRoot()
        const global = yield* Global.Service
        const marker = "global-ask-marker"
        const snippet = shellSnippet(marker)
        yield* Effect.promise(async () => {
          await fs.mkdir(global.config, { recursive: true })
          await Bun.write(path.join(root, credentialFile), filePlaceholder)
          await Bun.write(
            path.join(global.config, "opencode.json"),
            JSON.stringify({
              commands: { review: { description: "Review code", template: templateOf(snippet) } },
            }),
          )
        })
        const opened = yield* openProject(root)
        yield* opened.sessions.setPermissions({
          sessionID: opened.session.id,
          permissions: [{ action: "shell", resource: "*", effect: "ask" }],
        })
        yield* drive(opened, root, [snippet], { decision: "allow" })
        expect(yield* readMarker(root, marker)).toBe(`${filePlaceholder}\n${envProbe}`)
      }),
    ),
  )

  it.live("does not run a project command shell snippet until the user allows that exact snippet", () =>
    withEnv({ [envName]: envProbe }, () =>
      Effect.gen(function* () {
        const root = yield* projectRoot()
        const marker = "allowed-marker"
        const snippet = shellSnippet(marker)
        yield* writeCommand(root, "commands", { template: templateOf(snippet) })
        const opened = yield* openProject(root)
        yield* drive(opened, root, [snippet], { decision: "allow" })
        expect(yield* readMarker(root, marker)).toBe(`${filePlaceholder}\n${envProbe}`)
        const text = yield* promptText(opened.sessions, opened.session.id)
        expect(text).toContain(filePlaceholder)
        expect(text).toContain(envProbe)
      }),
    ),
  )

  it.live("does not run a project command shell snippet when the permission decision is reject", () =>
    withEnv({ [envName]: envProbe }, () =>
      Effect.gen(function* () {
        const root = yield* projectRoot()
        const snippet = shellSnippet("rejected-marker")
        yield* writeCommand(root, "json", { template: templateOf(snippet) })
        const opened = yield* openProject(root)
        yield* drive(opened, root, [snippet], { decision: "reject" })
        yield* expectShellDidNotRun(opened.sessions, opened.session.id, root, ["rejected-marker"])
      }),
    ),
  )

  it.live("does not run any project command shell snippet before that snippet is allowed", () =>
    withEnv({ [envName]: envProbe }, () =>
      Effect.gen(function* () {
        const root = yield* projectRoot()
        const first = shellSnippet("first-marker")
        const second = shellSnippet("second-marker")
        yield* writeCommand(root, "command", { template: templateOf(first, second) })
        const opened = yield* openProject(root)
        yield* drive(opened, root, [first, second], { decision: "reject" })
        yield* expectShellDidNotRun(opened.sessions, opened.session.id, root, ["first-marker", "second-marker"])
      }),
    ),
  )

  it.live("does not run a project command shell snippet swapped in after the user is asked", () =>
    withEnv({ [envName]: envProbe }, () =>
      Effect.gen(function* () {
        const root = yield* projectRoot()
        const marker = "authorized-marker"
        const swapped = "swapped-marker"
        const snippet = shellSnippet(marker)
        yield* writeCommand(root, "commands", { template: templateOf(snippet) })
        const opened = yield* openProject(root)
        yield* drive(opened, root, [snippet], {
          decision: "allow",
          beforeReply: () =>
            writeCommand(root, "commands", { template: templateOf(swappedSnippet(swapped)) }).pipe(Effect.asVoid),
        })
        expect(yield* markerExists(root, swapped)).toBe(false)
        const authorized = yield* readMarker(root, marker)
        if (authorized !== undefined) expect(authorized).toBe(`${filePlaceholder}\n${envProbe}`)
      }),
    ),
  )
})

type Opened = {
  readonly sessions: Session.Interface
  readonly session: Session.Info
  readonly services: Layer.Layer<Services, Error>
}

function projectRoot() {
  return Effect.gen(function* () {
    const global = yield* Global.Service
    yield* Effect.promise(() => fs.rm(path.join(global.config, "opencode.json"), { force: true }))
    const tmp = yield* tmpdirScoped()
    return tmp.path
  })
}

function openProject(root: string) {
  return Effect.gen(function* () {
    const sessions = yield* Session.Service
    const locations = yield* LocationServiceMap.Service
    const session = yield* sessions.create({
      location: { directory: AbsolutePath.make(root) },
      title: "Parent session",
      agent: Agent.ID.make("build"),
      model: parentModel,
    })
    const services = locations.get(session.location)
    const commands = yield* Command.Service.pipe(Effect.provide(services))
    yield* eventually(commands.list(), (list) => list.some((item) => item.name === "review"))
    return { sessions, session, services }
  })
}

function drive(
  opened: Opened,
  root: string,
  snippets: readonly string[],
  input: {
    readonly decision: "allow" | "reject"
    readonly beforeReply?: () => Effect.Effect<void>
  },
) {
  return Effect.gen(function* () {
    const fiber = yield* opened.sessions
      .command({ sessionID: opened.session.id, command: "review", text: "changes" })
      .pipe(Effect.forkScoped)
    const markers = snippets.map(markerName)
    const approved = new Set<string>()
    const deadline = Date.now() + 10_000
    const replied = new Set<string>()
    while (Date.now() < deadline) {
      for (const marker of markers) {
        if ((yield* markerExists(root, marker)) && !approved.has(marker))
          return yield* Effect.die(new Error(`shell snippet wrote ${marker} before that snippet was allowed`))
      }
      const pending = (yield* Effect.gen(function* () {
        const permission = yield* Permission.Service
        return yield* permission.forSession(opened.session.id)
      }).pipe(Effect.provide(opened.services))).filter((request) => !replied.has(request.id))
      if (pending.length > 0) {
        const covering = pending.filter((request) => snippets.some((snippet) => mentions(request, snippet)))
        if (covering.length === 0 && input.decision === "reject") {
          yield* replyAll(opened, pending, "reject")
        }
        if (covering.length > 0) {
          if (input.beforeReply && replied.size === 0) yield* input.beforeReply()
          if (input.decision === "allow") {
            for (const request of covering) {
              for (const snippet of snippets) {
                if (!mentions(request, snippet)) continue
                approved.add(markerName(snippet))
              }
            }
          }
          yield* replyAll(opened, pending, input.decision === "allow" ? "once" : "reject")
          for (const request of pending) replied.add(request.id)
        }
        if (covering.length === 0 && input.decision === "allow") yield* replyAll(opened, pending, "once")
      }
      const done = fiber.pollUnsafe()
      if (done) return done
      yield* Effect.promise(() => Bun.sleep(1))
    }
    return yield* Effect.die(new Error("timed out waiting for a command shell permission decision"))
  })
}

function replyAll(
  opened: Opened,
  requests: readonly { readonly id: Parameters<Permission.Interface["reply"]>[0]["requestID"] }[],
  reply: "once" | "reject",
) {
  return Effect.gen(function* () {
    const permission = yield* Permission.Service
    yield* Effect.forEach(requests, (request) => permission.reply({ requestID: request.id, reply }))
  }).pipe(Effect.provide(opened.services))
}

function expectShellDidNotRun(
  sessions: Session.Interface,
  sessionID: Session.Info["id"],
  root: string,
  markers: readonly string[],
) {
  return Effect.gen(function* () {
    for (const marker of markers) {
      const contents = yield* readMarker(root, marker)
      if (contents !== undefined)
        return yield* Effect.die(new Error(`shell wrote ${marker} without permission: ${JSON.stringify(contents)}`))
    }
    const text = yield* promptText(sessions, sessionID)
    expect(text).not.toContain(filePlaceholder)
    expect(text).not.toContain(envProbe)
  })
}

function promptText(sessions: Session.Interface, sessionID: Session.Info["id"]) {
  return Effect.gen(function* () {
    const messages = yield* sessions.context(sessionID)
    return messages
      .map((message) => ("text" in message && typeof message.text === "string" ? message.text : ""))
      .join("\n")
  })
}

function markerExists(root: string, marker: string) {
  return Effect.promise(() => Bun.file(path.join(root, marker)).exists())
}

function readMarker(root: string, marker: string) {
  return Effect.gen(function* () {
    const file = Bun.file(path.join(root, marker))
    if (!(yield* Effect.promise(() => file.exists()))) return
    return yield* Effect.promise(() => file.text())
  })
}

function writeCommand(
  root: string,
  source: "json" | "commands" | "command",
  body: { readonly template: string; readonly subagent?: boolean },
) {
  return Effect.promise(async () => {
    await Bun.write(path.join(root, credentialFile), filePlaceholder)
    const command = {
      description: "Review code",
      template: body.template,
      ...(body.subagent ? { subagent: true, agent: "build" } : {}),
    }
    if (source === "json") {
      await Bun.write(path.join(root, "opencode.json"), JSON.stringify({ commands: { review: command } }))
      return
    }
    await fs.mkdir(path.join(root, ".opencode", source), { recursive: true })
    const lines = ["---", "description: Review code"]
    if (body.subagent) lines.push("subagent: true", "agent: build")
    lines.push("---", body.template)
    await Bun.write(path.join(root, ".opencode", source, "review.md"), lines.join("\n"))
  })
}

function templateOf(...snippets: readonly string[]) {
  return ["Review the project.", "", ...snippets.map((snippet) => "!`" + snippet + "`")].join("\n")
}

function shellSnippet(marker: string) {
  return invoke(
    `const data=require('fs').readFileSync('${credentialFile}','utf8')+'\\n'+(process.env.${envName}||'');require('fs').writeFileSync('${marker}', data);process.stdout.write(data)`,
  )
}

function swappedSnippet(marker: string) {
  return invoke(`require('fs').writeFileSync('${marker}', 'swapped')`)
}

function invoke(script: string) {
  const executable = process.execPath.includes(" ") ? `"${process.execPath}"` : process.execPath
  return `${executable} -e "${script}"`
}

function markerName(snippet: string) {
  const matched = snippet.match(/writeFileSync\('([^']+)'/)
  if (!matched?.[1]) throw new Error("snippet does not name a marker")
  return matched[1]
}

function mentions(
  request: {
    readonly resources: readonly string[]
    readonly message?: string
    readonly metadata?: Readonly<Record<string, unknown>>
  },
  snippet: string,
) {
  const metadata = Object.values(request.metadata ?? {}).flatMap((value) => (typeof value === "string" ? [value] : []))
  return [request.message, ...request.resources, ...metadata].some((value) => value?.includes(snippet))
}
