import { TestAI, TestLLM } from "@opencode/ai/testing"
import { expect, test } from "bun:test"
import { AIError, StreamEvent, Message, ToolDefinition, type LLMRequest } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { Google } from "@opencode/ai/providers/google"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { aiClient } from "@opencode/core/effect/app-node-platform"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Bus } from "@opencode/core/bus"
import { EventTable } from "@opencode/core/event/sql"
import { Instructions } from "@opencode/core/instructions/index"
import { Flag } from "@opencode/core/flag"
import { Job } from "@opencode/core/job"
import { SessionCompaction } from "@opencode/core/session/compaction"
import { SessionCompactionBackground } from "@opencode/core/session/compaction-background"
import { CodeModeAgents } from "@opencode/core/codemode/agents"
import { SessionCompactionSubagents } from "@opencode/core/session/compaction-subagents"
import { SessionContext } from "@opencode/core/session/context"
import { MessageDecodeError } from "@opencode/core/session/error"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Token } from "@opencode/core/util/token"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionRecentText } from "@opencode/core/session/recent-text"
import { SessionRunner } from "@opencode/core/session/runner/index"
import { SessionRunnerLLM } from "@opencode/core/session/runner/llm"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { toLLMMessages } from "@opencode/core/session/runner/to-llm-message"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { Session } from "@opencode/core/session"
import { Location } from "@opencode/core/location"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { App } from "@opencode/core/app"
import { Agent } from "@opencode/core/agent"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { Plugin } from "@opencode/core/plugin"
import { Snapshot } from "@opencode/core/snapshot"
import { AbsolutePath } from "@opencode/core/schema"
import { Money } from "@opencode/schema/money"
import { Skill } from "@opencode/schema/skill"
import { Shell } from "@opencode/schema/shell"
import { TuiEvent } from "@opencode/schema/tui-event"
import { DateTime, Deferred, Effect, Fiber, Layer, Schema, Stream, Tracer } from "effect"
import { TestClock } from "effect/testing"
import { asc, eq, inArray, sql } from "drizzle-orm"
import { testEffect } from "./lib/effect"
import { languageModel } from "../../ai/test/lib/model"

let requests: LLMRequest[] = []
/** Runs before a request's response streams; tests hold it back to keep a background summary in flight. */
let beforeResponse: Effect.Effect<void> = Effect.void
let reject: ((request: LLMRequest) => boolean) | undefined
/**
 * When set, the mock provider behaves like a model slot of that token window: a request whose conservative input plus
 * its output limit passes the window is cut at the window and ends with `length`, as the machine does.
 */
let slot: number | undefined
/**
 * The tokens the mock provider counts per token of the character estimate; dense text such as Japanese or code runs
 * above the 4 characters per token the estimate assumes. Unset keeps the conservative margin.
 */
let density: number | undefined
/**
 * When set, the mock provider ends the summary with `length` after this many output tokens, or the request's limit
 * when that is lower: a provider whose own output cap is below what the request asked for, or a summary that used
 * all of it.
 */
let exhaust: number | undefined
/** When set, the mock provider ends the summary with `length` and reports no usage at all. */
let noUsage: boolean | undefined
/** How many tokens the mock provider counts for one token of the character estimate. */
const DENSE_TEXT_DENSITY = 2.8
/** What `estimateRequest` counts for the fields the mock provider sees, tool results included. */
const characterInput = (request: LLMRequest) =>
  request.system.reduce((sum, part) => sum + Token.estimate(part.text), 0) +
  request.messages.reduce(
    (sum, message) =>
      sum +
      message.content.reduce((content, part) => {
        if (part.type === "text") return content + Token.estimate(part.text)
        if (part.type === "tool-call") return content + Token.estimate(part.name + (JSON.stringify(part.input) ?? ""))
        if (part.type !== "tool-result") return content
        if (part.result.type === "content")
          return content + part.result.value.reduce((n, c) => n + (c.type === "text" ? Token.estimate(c.text) : 0), 0)
        const value = part.result.value
        return content + Token.estimate(typeof value === "string" ? value : (JSON.stringify(value) ?? ""))
      }, 0),
    0,
  )
/** The prompt in measured units: the character estimate raised by the margin the provider counted above it. */
const conservativeInput = (request: LLMRequest) =>
  Math.ceil(characterInput(request) * (1 + SessionModelRequest.ESTIMATE_ERROR))
/** The prompt in measured units for dense text: the character estimate at its measured density. */
const denseInput = (request: LLMRequest) => Math.ceil(characterInput(request) * DENSE_TEXT_DENSITY)

const openAIChat = { baseURL: "https://api.openai.com/v1", metadataKey: "openai" }
const model = languageModel({ id: "summary-model", provider: "test", api: ChatCompletions.with(openAIChat) })
const cost = [
  {
    input: Money.USDPerMillionTokens.make(1),
    output: Money.USDPerMillionTokens.make(2),
    cache: {
      read: Money.USDPerMillionTokens.make(0.1),
      write: Money.USDPerMillionTokens.make(0.5),
    },
  },
]
const client = TestAI.layer({
  stream: (request: LLMRequest) => {
    requests.push(request)
    if (slot !== undefined) {
      const input = density === undefined ? conservativeInput(request) : Math.ceil(characterInput(request) * density)
      const maxTokens = request.maxTokens ?? 0
      // A prompt past the window is rejected before any token is generated; one that fits, with too little room
      // left, is generated up to the window and ends `length`.
      if (input > slot) {
        return Stream.fail(new AIError({ reason: new AIError.ContextOverflow({ message: "prompt too long" }) }))
      }
      if (input + maxTokens > slot) {
        return Stream.make(
          StreamEvent.finish({
            reason: "length",
            usage: {
              inputTokens: input,
              outputTokens: Math.max(0, slot - input),
              nonCachedInputTokens: input,
              cacheReadInputTokens: 0,
              cacheWriteInputTokens: 0,
              reasoningTokens: 0,
            },
          }),
        )
      }
    }
    if (reject?.(request)) {
      return Stream.fail(
        new AIError({
          reason: new AIError.ContextOverflow({ message: "prompt too long" }),
        }),
      )
    }
    if (exhaust !== undefined) {
      return Stream.make(
        StreamEvent.finish({
          reason: "length",
          usage: {
            inputTokens: conservativeInput(request),
            outputTokens: Math.min(exhaust, request.maxTokens ?? exhaust),
            nonCachedInputTokens: conservativeInput(request),
            cacheReadInputTokens: 0,
            cacheWriteInputTokens: 0,
            reasoningTokens: 0,
          },
        }),
      )
    }
    if (noUsage) return Stream.make(StreamEvent.finish({ reason: "length" }))
    return Stream.fromEffect(beforeResponse).pipe(
      Stream.drain,
      Stream.concat(
        Stream.make(
          StreamEvent.textDelta({ id: "summary", text: "## Objective\n- manual summary" }),
          StreamEvent.finish({
            reason: "stop",
            usage: {
              inputTokens: 15,
              outputTokens: 6,
              nonCachedInputTokens: 10,
              cacheReadInputTokens: 3,
              cacheWriteInputTokens: 2,
              reasoningTokens: 2,
            },
          }),
        ),
      ),
    )
  },
  generate: () => Effect.die("unused"),
})
const resolved = SessionRunnerModel.resolved(model, {
  capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
  cost,
  limit: { context: 200_000, output: 32_000 },
})
const wideModel = SessionRunnerModel.resolved(
  languageModel({ id: "wide-model", provider: "wide", api: ChatCompletions.with(openAIChat) }),
  { capabilities: resolved.capabilities, cost, limit: { context: 1_000_000, output: 32_000 } },
)
const narrowOutputModel = SessionRunnerModel.resolved(
  languageModel({ id: "narrow-output-model", provider: "wide", api: ChatCompletions.with(openAIChat) }),
  { capabilities: resolved.capabilities, cost, limit: { context: 1_000_000, output: 8_192 } },
)
const compactionModels = Layer.mock(SessionRunnerModel.Service)({
  resolve: (session) => {
    const ref = session.model
    if (!ref) return Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id }))
    const model = [wideModel, narrowOutputModel].find(
      (model) => ref.id === model.ref.id && ref.providerID === model.ref.providerID,
    )
    if (!model)
      return Effect.fail(new SessionRunnerModel.ModelUnavailableError({ providerID: ref.providerID, modelID: ref.id }))
    return Effect.succeed(model)
  },
})
const nodes = [
  Agent.node,
  Database.node,
  Bus.node,
  Job.node,
  SessionProjector.node,
  SessionStore.node,
  SessionCompaction.node,
  SessionModelRequest.node,
  PluginHooks.node,
] as const
const replacements = [
  Bus.node.replace(Bus.configured({ persist: true })),
  Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
  SessionRunnerModel.node.replace(compactionModels),
]
const layer = AppNodeBuilder.build(LayerNode.group(nodes), [...replacements, aiClient.replace(client)])
// Tests channels keep flags off; the subagent tests turn theirs on.
const it = testEffect(layer)
const flagged = testEffect(layer.pipe(Layer.provide(Layer.succeed(Flag.Overrides, "compaction_jobs"))))

it.effect("compaction describes tool media without embedding base64", () =>
  Effect.gen(function* () {
    const base64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB"
    const recent = yield* recentWithToolOutput(Session.ID.make("ses_tool_media"), [
      { type: "text", text: "Image read successfully" },
      {
        type: "file",
        uri: `data:image/png;base64,${base64}`,
        mime: "image/png",
        name: "pixel.png",
      },
    ])

    expect(recent).toContain("[Tool result]: Image read successfully\n[Attached image/png: pixel.png]")
    expect(recent).not.toContain(base64)
  }),
)

it.effect("compaction truncation does not split surrogate pairs", () =>
  Effect.gen(function* () {
    const prefix = "a".repeat(1_249)
    const split = yield* recentWithToolOutput(Session.ID.make("ses_truncate_split"), [
      { type: "text", text: `${prefix}😀suffix` },
    ])
    const whole = yield* recentWithToolOutput(Session.ID.make("ses_truncate_whole"), [
      { type: "text", text: "😀".repeat(1_250) },
    ])

    expect(split).toEndWith(`[Tool result]: ${prefix}😀\n[truncated]`)
    expect(whole).toEndWith(`[Tool result]: ${"😀".repeat(1_250)}`)
  }),
)

it.effect("summaries written before kept-message references keep their stored recent text", () =>
  Effect.gen(function* () {
    const id = Session.ID.make("ses_legacy_recent")
    yield* insertSession(id)
    yield* storeMessages(id, [textUser("Kept question")])
    const db = (yield* Database.Service).db
    // Stored before v2.1: the kept text sits in `recent`, with no reference.
    const legacy = {
      status: "completed" as const,
      reason: "auto" as const,
      summary: "## Objective\n- legacy",
      recent: "[User]: Kept question as flattened then",
      time: { created: 0 },
    }
    yield* db
      .insert(SessionMessageTable)
      .values({
        id: SessionMessage.ID.create(),
        session_id: id,
        type: "compaction",
        seq: 2,
        time_created: 0,
        data: legacy,
      })
      .run()
      .pipe(Effect.orDie)
    const store = yield* SessionStore.Service
    const [compaction] = yield* store.context(id)
    expect(compaction).toMatchObject({
      type: "compaction",
      metadata: { recent: "[User]: Kept question as flattened then" },
    })
    expect(compaction).not.toHaveProperty("recent")
  }),
)

it.effect("forks rebuild the recent text of a summary they copied", () =>
  Effect.gen(function* () {
    const parentID = Session.ID.make("ses_fork_recent_parent")
    const childID = Session.ID.make("ses_fork_recent_child")
    const session = yield* insertSession(parentID)
    const messages = [textUser("Earlier question"), textUser("Kept question")]
    yield* storeMessages(parentID, messages)
    expect(yield* compactManually(session, messages)).toEqual({ status: "completed" })
    const store = yield* SessionStore.Service
    const [parent] = yield* store.context(parentID)
    expect(parent).toMatchObject({ type: "compaction", metadata: { recent: "[User]: Kept question" } })

    const bus = yield* Bus.Service
    yield* bus.publish(SessionEvent.Forked, {
      sessionID: childID,
      parentID,
      boundary: { type: "through", messageID: parent.id },
    })
    const [child] = yield* store.context(childID)
    expect(child).toMatchObject({ type: "compaction", metadata: { recent: "[User]: Kept question" } })
    expect(child.metadata?.keepID).not.toBe(parent.metadata?.keepID)
  }),
)

it.effect("ignores non-message keepID strings when loading history or forking", () =>
  Effect.gen(function* () {
    const parentID = Session.ID.make("ses_invalid_keepid_parent")
    const childID = Session.ID.make("ses_invalid_keepid_child")
    yield* insertSession(parentID)
    const compaction = SessionMessage.CompactionCompleted.make({
      id: SessionMessage.ID.create(),
      type: "compaction",
      status: "completed",
      reason: "manual",
      summary: "## Objective\n- plugin summary",
      metadata: { keepID: "not-a-msg-id" },
      time: { created: DateTime.makeUnsafe(0) },
    })
    yield* storeMessages(parentID, [textUser("Earlier question"), compaction])

    const store = yield* SessionStore.Service
    const [parent] = yield* store.context(parentID)
    expect(parent).toMatchObject({
      type: "compaction",
      metadata: { keepID: "not-a-msg-id" },
    })

    const bus = yield* Bus.Service
    yield* bus.publish(SessionEvent.Forked, {
      sessionID: childID,
      parentID,
      boundary: { type: "through", messageID: compaction.id },
    })
    const [child] = yield* store.context(childID)
    expect(child).toMatchObject({
      type: "compaction",
      metadata: { keepID: "not-a-msg-id" },
    })
  }),
)

it.effect("history from the latest completed compaction matches the full transcript cut there", () =>
  Effect.gen(function* () {
    const store = yield* SessionStore.Service
    const db = (yield* Database.Service).db
    const failed = SessionMessage.CompactionFailed.make({
      id: SessionMessage.ID.create(),
      type: "compaction",
      status: "failed",
      reason: "auto",
      error: { type: "unknown", message: "failed" },
      time: { created: DateTime.makeUnsafe(0) },
    })
    const scenarios = {
      none: [textUser("a"), textUser("b")],
      one: [textUser("a"), completedSummary("one"), textUser("b")],
      several: [textUser("a"), completedSummary("one"), textUser("b"), completedSummary("two"), textUser("c")],
      failed: [textUser("a"), completedSummary("one"), textUser("b"), failed, textUser("c")],
    }
    for (const [name, messages] of Object.entries(scenarios)) {
      const id = Session.ID.make(`ses_history_bound_${name}`)
      yield* insertSession(id)
      yield* storeMessages(id, messages)
      const all = yield* store.messages({ sessionID: id, order: "asc" })
      const start = Math.max(
        0,
        all.findLastIndex((message) => message.type === "compaction" && message.status === "completed"),
      )
      const history = yield* SessionHistory.load(db, id, resolved)
      expect(toLLMMessages(history, resolved.ref)).toEqual(toLLMMessages(all.slice(start), resolved.ref))
    }
  }),
)

it.effect("history never decodes rows before the latest compaction or its kept tail", () =>
  Effect.gen(function* () {
    const id = Session.ID.make("ses_history_bound_kept")
    yield* insertSession(id)
    const kept = textUser("Kept question")
    const compaction = SessionMessage.CompactionCompleted.make({
      ...completedSummary("two"),
      metadata: { keepID: kept.id },
    })
    const tail = textUser("After")
    const earlier = [textUser("old 1"), completedSummary("one"), textUser("old 2")]
    yield* storeMessages(id, [...earlier, kept, compaction, tail])
    const db = (yield* Database.Service).db
    // Rows the model no longer sees, made undecodable: reading any of them would fail the load.
    yield* db
      .update(SessionMessageTable)
      .set({ data: sql`json('{}')` })
      .where(
        inArray(
          SessionMessageTable.id,
          earlier.map((message) => message.id),
        ),
      )
      .run()
      .pipe(Effect.orDie)
    const store = yield* SessionStore.Service
    expect(yield* store.messages({ sessionID: id }).pipe(Effect.flip)).toBeInstanceOf(MessageDecodeError)

    const history = yield* SessionHistory.load(db, id, resolved)
    expect(toLLMMessages(history, resolved.ref)).toEqual(
      toLLMMessages(
        [{ ...compaction, metadata: { keepID: kept.id, recent: "[User]: Kept question" } }, tail],
        resolved.ref,
      ),
    )
  }),
)

const completedSummary = (summary: string) =>
  SessionMessage.CompactionCompleted.make({
    id: SessionMessage.ID.create(),
    type: "compaction",
    status: "completed",
    reason: "auto",
    summary,
    time: { created: DateTime.makeUnsafe(0) },
  })

const textUser = (text: string) =>
  SessionMessage.User.make({
    id: SessionMessage.ID.create(),
    type: "user",
    text,
    time: { created: DateTime.makeUnsafe(0) },
  })

test("compaction prompt requires the checkpoint headings in order", () => {
  const prompt = SessionCompaction.buildPrompt(false)
  expect(prompt.match(/^#{2,3} .+$/gm)).toEqual([
    "## Objective",
    "## Requirements",
    "## Decisions",
    "## Work State",
    "### Completed",
    "### Active",
    "### Blocked",
    "## Next Move",
    "## Relevant Files",
    "## Important Context",
  ])
})

test("compaction update prompt rewrites legacy checkpoints only when asked", () => {
  const rewrite = "The existing checkpoint was written with an earlier format"
  expect(SessionCompaction.buildPrompt(true, true)).toContain(rewrite)
  expect(SessionCompaction.buildPrompt(true)).not.toContain(rewrite)
  expect(SessionCompaction.buildPrompt(false, true)).not.toContain(rewrite)
})

test("compaction prompts prohibit task execution", () => {
  for (const update of [false, true])
    expect(SessionCompaction.buildPrompt(update)).toContain("Do not continue the task or call tools")
})

it.effect("auto compaction estimates current content against the buffered prompt ceiling", () =>
  Effect.gen(function* () {
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_input_limit"))
    const input = (tokens: number, limit: { context: number; input?: number; output: number }) => ({
      session,
      model: SessionRunnerModel.resolved(model, {
        capabilities: { tools: true, input: ["text", "image", "pdf"], output: ["text"] },
        cost: [],
        limit,
      }),
      messages: [
        Schema.decodeUnknownSync(SessionMessage.Assistant)({
          id: SessionMessage.ID.make("msg_assistant"),
          type: "assistant",
          agent: Agent.defaultID,
          model: { id: "summary-model", providerID: "test" },
          content: [{ type: "text", text: "Done" }],
          tokens: { input: tokens, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 0, completed: 0 },
        }),
      ],
      agent: {
        id: Agent.defaultID,
        info: { ...Agent.Info.default(Agent.defaultID), system: "You are a helpful assistant." },
      },
      initial: [{ key: Instructions.Key.make("test/project"), text: "Project instructions." }],
      tools: {
        definitions: [
          ToolDefinition.make({ name: "read", description: "Read files", inputSchema: { type: "object" } }),
        ],
        execute: () => Effect.die("unused"),
      },
    })
    // An automatic compaction that is not due is skipped.
    const due = (context: SessionContext.Loaded, estimate?: SessionCompaction.Estimate) =>
      compaction
        .compact({ reason: "auto", context, estimate })
        .pipe(Effect.map((outcome) => outcome.status !== "skipped"))

    // 85% of the input limit, which takes precedence over the context window.
    const inputLimited = { context: 400_000, input: 272_000, output: 128_000 }
    expect(yield* due(input(231_199, inputLimited))).toBe(false)
    expect(yield* due(input(231_200, inputLimited))).toBe(true)
    const native = (tokens: number, limit: { context: number; input?: number; output: number } = inputLimited) => {
      const selected = input(tokens, limit)
      return { ...selected, model: { ...selected.model, compaction: { type: "native" as const } } }
    }
    expect(yield* due(native(231_199))).toBe(false)
    expect(yield* due(native(231_200))).toBe(true)
    expect(yield* due(native(1_000_000, { context: 0, input: undefined, output: 0 }))).toBe(false)

    // An input limit above the context window, as some catalogs and config overrides report, cannot be used in full.
    const overstated = { context: 128_000, input: 272_000, output: 128_000 }
    expect(yield* due(input(108_799, overstated))).toBe(false)
    expect(yield* due(input(108_800, overstated))).toBe(true)
    expect(yield* due(input(200_000, { context: 0, input: 272_000, output: 0 }))).toBe(false)

    // The summary's 16k output limit is more than 15% of a 100k window, so it sets the ceiling.
    const contextLimited = { context: 100_000, output: 10_000 }
    expect(yield* due(input(83_999, contextLimited))).toBe(false)
    expect(yield* due(input(84_000, contextLimited))).toBe(true)

    // The reply limit does not lower the ceiling.
    const outputLimited = { context: 100_000, output: 30_000 }
    expect(yield* due(input(83_999, outputLimited))).toBe(false)
    expect(yield* due(input(84_000, outputLimited))).toBe(true)

    // A buffer that leaves the model no room, such as one set for a larger model, falls back to the default reserve.
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* compaction.transform((editor) => editor.configure({ buffer: 100_000 }))
        expect(yield* due(input(60_000, contextLimited))).toBe(false)
        expect(yield* due(input(84_000, contextLimited))).toBe(true)
      }),
    )

    // A percentage buffer is a share of the model's window.
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* compaction.transform((editor) => editor.configure({ buffer: "25%" }))
        expect(yield* due(input(74_999, contextLimited))).toBe(false)
        expect(yield* due(input(75_000, contextLimited))).toBe(true)
      }),
    )

    const assistant = input(89_000, contextLimited).messages[0]
    const tool = SessionMessage.AssistantTool.make({
      type: "tool",
      id: "call_read",
      name: "read",
      state: { status: "completed", input: {}, content: [{ type: "text", text: "x".repeat(4_000) }] },
      time: { created: DateTime.makeUnsafe(0), ran: DateTime.makeUnsafe(0) },
    })
    const grown = { ...input(89_000, contextLimited), messages: [{ ...assistant, content: [tool] }] }
    expect(SessionCompaction.estimateContext(grown)).toBe(90_000)
    expect(yield* due(grown)).toBe(true)
    // A step estimates its prompt once and passes it; compaction decides on that instead of estimating again.
    expect(yield* due(grown, { measured: 0, estimated: 0 })).toBe(false)
    expect(yield* due(input(1_000, contextLimited), { measured: 84_000, estimated: 0 })).toBe(true)

    const interrupted = { ...assistant, id: SessionMessage.ID.create(), tokens: undefined }
    expect(SessionCompaction.estimateContext({ ...grown, messages: [...grown.messages, interrupted] })).toBe(90_001)
    // Without provider usage, include 20 tokens for the system prompt, instructions, and tool definition.
    expect(SessionCompaction.estimateContext({ ...grown, messages: [interrupted] })).toBe(21)
    // Another provider's usage is not trusted either.
    const foreign = { ...assistant, model: { ...assistant.model, providerID: Provider.ID.make("other") } }
    expect(SessionCompaction.estimateContext({ ...grown, messages: [foreign] })).toBe(21)
    expect(
      SessionCompaction.estimateContext({
        ...grown,
        messages: [{ ...interrupted, tokens: input(0, contextLimited).messages[0].tokens }],
      }),
    ).toBe(21)

    const media = [
      { type: "file", mime: "image/png", uri: `data:image/png;base64,${"a".repeat(100_000)}` },
      { type: "file", mime: "application/pdf", uri: `data:application/pdf;base64,${"a".repeat(100_000)}` },
    ] as const
    const messages = [
      { ...assistant, content: [{ ...tool, state: { status: "completed" as const, input: {}, content: media } }] },
    ]
    expect(SessionCompaction.estimateContext({ ...grown, messages })).toBe(92_500)
    const user = Schema.decodeUnknownSync(SessionMessage.User)({
      id: SessionMessage.ID.create(),
      type: "user",
      text: "",
      files: media.map((file) => ({ mime: file.mime, data: "a".repeat(100_000), source: { type: "inline" } })),
      time: { created: 0 },
    })
    expect(SessionCompaction.estimateContext({ ...grown, messages: [...messages, user] })).toBe(96_000)
    for (const [modalities, tokens, fallback] of [
      [["text", "image"], 92_040, 1_520],
      [["text", "pdf"], 93_042, 2_021],
      [["text"], 89_082, 41],
    ] as const) {
      const selected = {
        ...grown,
        model: { ...grown.model, capabilities: { ...grown.model.capabilities, input: modalities } },
      }
      expect(SessionCompaction.estimateContext({ ...selected, messages: [...messages, user] })).toBe(tokens)
      expect(SessionCompaction.estimateContext({ ...selected, messages: [user] })).toBe(fallback + 20)
    }

    // On a model that takes them, audio and video count by their size, a video at least as much as an image.
    const gemini = {
      ...grown,
      model: {
        ...grown.model,
        model: Google.google({ apiKey: "fixture" }).model("gemini-fixture"),
        capabilities: { ...grown.model.capabilities, input: ["text", "video", "audio"] },
      },
    }
    for (const [video, audio, tokens] of [
      [100_000, 0, 1_500],
      [3_000_000, 0, 6_000],
      [0, 650_000, 1_000],
      [3_000_000, 650_000, 7_000],
    ] as const) {
      const clip = Schema.decodeUnknownSync(SessionMessage.User)({
        id: SessionMessage.ID.create(),
        type: "user",
        text: "",
        files: [
          ...(video ? [{ mime: "video/mp4", data: "a".repeat(video), source: { type: "inline" } }] : []),
          ...(audio ? [{ mime: "audio/mpeg", data: "a".repeat(audio), source: { type: "inline" } }] : []),
        ],
        time: { created: 0 },
      })
      expect(SessionCompaction.estimateContext({ ...gemini, messages: [clip] })).toBe(tokens + 20)
    }

    const checkpoint = Schema.decodeUnknownSync(SessionMessage.CompactionCompleted)({
      id: SessionMessage.ID.create(),
      type: "compaction",
      status: "completed",
      reason: "auto",
      summary: "x".repeat(400_000),
      time: { created: 0, completed: 0 },
    })
    expect(yield* due({ ...grown, messages: [checkpoint] })).toBe(false)
  }),
)

/** Seeds the global project plus one session row, returning the projected session. */
const insertSession = (id: Session.ID, overrides?: Partial<typeof SessionTable.$inferInsert>) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(SessionTable)
      .values({
        id,
        project_id: Project.ID.global,
        slug: id,
        directory: "/project",
        title: id,
        version: "test",
        ...overrides,
      })
      .run()
      .pipe(Effect.orDie)
    const store = yield* SessionStore.Service
    return yield* store
      .get(id)
      .pipe(Effect.flatMap((session) => (session ? Effect.succeed(session) : Effect.die(`session missing: ${id}`))))
  })

const loaded = (session: Session.Info, messages: readonly SessionMessage.Info[]) => ({
  session,
  messages,
  model: resolved,
  agent: { id: Agent.defaultID, info: Agent.Info.default(Agent.defaultID) },
  initial: [{ key: Instructions.Key.make("test/session"), text: "Session instructions" }],
  tools: { definitions: [], execute: () => Effect.die("Compaction must not execute tools") },
})

/** Opens the compaction's message as the runner does when it delivers `/compact`, then compacts. */
const compactManually = (
  session: Session.Info,
  messages: readonly SessionMessage.Info[],
  inputID = SessionMessage.ID.create(),
  model = resolved,
) =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const compaction = yield* SessionCompaction.Service
    yield* bus.publish(SessionEvent.Compaction.Started, {
      sessionID: session.id,
      reason: "manual",
      inputID,
    })
    return yield* compaction.compact({ reason: "manual", context: { ...loaded(session, messages), model }, inputID })
  })

/** Stores messages as the session's history so far, ahead of anything published next. */
const storeMessages = (sessionID: Session.ID, messages: readonly SessionMessage.Info[]) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    yield* db
      .insert(SessionMessageTable)
      .values(
        messages.map((message, index) => {
          const { id, type, ...data } = Schema.encodeSync(SessionMessage.Info)(message)
          return { id: SessionMessage.ID.make(id), session_id: sessionID, type, seq: index + 1, time_created: 0, data }
        }),
      )
      .run()
      .pipe(Effect.orDie)
    yield* Bus.reserveSequence(db, sessionID, messages.length)
  })

/** The recent text a manual compaction keeps when the latest exchange is one tool call with this output. */
const recentWithToolOutput = (id: Session.ID, content: SessionMessage.ToolStateCompleted["content"]) =>
  Effect.gen(function* () {
    const session = yield* insertSession(id)
    const user = (text: string) =>
      SessionMessage.User.make({
        id: SessionMessage.ID.create(),
        type: "user",
        text,
        time: { created: DateTime.makeUnsafe(0) },
      })
    const assistant = Schema.decodeUnknownSync(SessionMessage.Assistant)({
      id: SessionMessage.ID.create(),
      type: "assistant",
      agent: Agent.defaultID,
      model: { id: "summary-model", providerID: "test" },
      content: [
        {
          type: "tool",
          id: "call_read",
          name: "read",
          state: { status: "completed", input: {}, content },
          time: { created: 0 },
        },
      ],
      time: { created: 0, completed: 0 },
    })
    const messages = [user("Earlier question"), user("Read it"), assistant]
    yield* storeMessages(id, messages)
    expect(yield* compactManually(session, messages)).toEqual({
      status: "completed",
    })
    const store = yield* SessionStore.Service
    const stored = (yield* store.context(id))[0]
    return stored?.type === "compaction" && stored.status === "completed" ? stored.metadata?.recent : ""
  })

it.effect("manual compaction summarizes short context instead of no-op", () =>
  Effect.gen(function* () {
    requests = []
    const db = (yield* Database.Service).db
    const bus = yield* Bus.Service
    const store = yield* SessionStore.Service
    const sessionID = Session.ID.make("ses_manual_compaction")
    const parentID = Session.ID.make("ses_manual_compaction_parent")
    const userMessage = {
      id: SessionMessage.ID.create(),
      type: "user" as const,
      text: "Manual compaction should include this short conversation.",
      skills: [
        {
          id: Skill.ID.make("effect"),
          name: Skill.Name.make("Effect"),
          text: "Use Effect services and generators.",
        },
      ],
      time: { created: DateTime.makeUnsafe(0) },
    }
    const session = yield* insertSession(sessionID, { parent_id: parentID })
    const hooks = yield* PluginHooks.Service
    let hooked = 0
    yield* hooks.register("session", "compaction", (event) =>
      Effect.sync(() => {
        hooked = event.messages.length
        expect(JSON.stringify(event.messages)).not.toContain("Summarize only what")
      }),
    )
    const messages = [
      userMessage,
      SessionMessage.Shell.make({
        id: SessionMessage.ID.create(),
        type: "shell",
        shellID: Shell.ID.make("sh_background"),
        status: "exited",
        command: "pwd",
        metadata: { background: true },
        output: { output: "display-only-output", cursor: 19, size: 19, truncated: false },
        time: { created: DateTime.makeUnsafe(0), completed: DateTime.makeUnsafe(1) },
      }),
      SessionMessage.Synthetic.make({
        id: SessionMessage.ID.create(),
        type: "synthetic",
        text: "User shell pwd completed: /project",
        time: { created: DateTime.makeUnsafe(2) },
      }),
    ]

    const delta = yield* bus
      .subscribe(SessionEvent.Compaction.Delta)
      .pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)
    yield* Effect.yieldNow
    expect(yield* compactManually(session, messages, SessionMessage.ID.make("msg_manual_compaction"))).toEqual({
      status: "completed",
    })
    expect(Array.from(yield* Fiber.join(delta)).map((event) => event.data.text)).toEqual([
      "## Objective\n- manual summary",
    ])

    expect(requests).toHaveLength(1)
    expect(requests[0]?.affinity).toBe(parentID)
    expect(requests[0]?.http?.headers).toEqual({
      "x-opencode-session-id": session.id,
      "x-opencode-parent-session-id": parentID,
      "x-session-affinity": parentID,
      "X-Session-Id": parentID,
      "x-parent-session-id": parentID,
      "User-Agent": App.useragent(App.make()),
      "x-opencode-project": Project.ID.global,
      "x-opencode-session": parentID,
      "x-opencode-client": "opencode",
    })
    expect(requests[0]?.maxTokens).toBe(30_000)
    expect(JSON.stringify(requests[0]?.messages)).toContain("Manual compaction should include this short conversation.")
    expect(JSON.stringify(requests[0]?.messages)).toContain("Use Effect services and generators.")
    expect(JSON.stringify(requests[0]?.messages)).toContain("User shell pwd completed: /project")
    expect(requests[0]?.messages).toHaveLength(hooked + 1)
    expect(JSON.stringify(requests[0]?.messages.at(-1))).toContain("Summarize only what")
    expect(JSON.stringify(requests[0]?.messages)).not.toContain("display-only-output")
    // The compaction message carries its own request usage so clients can show what compacting cost.
    expect(yield* store.context(sessionID)).toMatchObject([
      {
        type: "compaction",
        reason: "manual",
        summary: "## Objective\n- manual summary",
        cost: 0.0000233,
        tokens: { input: 10, output: 4, reasoning: 2, cache: { read: 3, write: 2 } },
      },
    ])
    expect(yield* store.get(sessionID)).toMatchObject({
      cost: 0.0000233,
      tokens: { input: 10, output: 4, reasoning: 2, cache: { read: 3, write: 2 } },
    })
    expect(
      yield* db
        .select({ type: EventTable.type })
        .from(EventTable)
        .where(eq(EventTable.aggregate_id, sessionID))
        .orderBy(asc(EventTable.seq))
        .all()
        .pipe(Effect.orDie),
    ).toEqual([
      { type: Bus.versionedType(SessionEvent.Compaction.Started.type, 1) },
      { type: Bus.versionedType(SessionEvent.UsageRecorded.type, 1) },
      { type: Bus.versionedType(SessionEvent.Compaction.Ended.type, 1) },
    ])
  }),
)

it.effect("summary updates include the retained tail in compaction hooks and the model request", () =>
  Effect.gen(function* () {
    requests = []
    const session = yield* insertSession(Session.ID.make("ses_compaction_full_update"))
    const messages = [
      SessionMessage.CompactionCompleted.make({
        id: SessionMessage.ID.create(),
        type: "compaction",
        status: "completed",
        reason: "auto",
        summary: "## Objective\n- Previous objective",
        metadata: { recent: "[User]: Previous exact request" },
        time: { created: DateTime.makeUnsafe(0) },
      }),
      SessionMessage.User.make({
        id: SessionMessage.ID.create(),
        type: "user",
        text: "The latest request supersedes the previous objective.",
        time: { created: DateTime.makeUnsafe(1) },
      }),
    ]
    const context = loaded(session, messages)
    const expected = SessionModelRequest.baseTranscript({ ...context, agent: context.agent.info }).messages
    const hooks = yield* PluginHooks.Service
    yield* hooks.register("session", "compaction", (event) =>
      Effect.sync(() => {
        expect(event.messages).toEqual(expected)
      }),
    )

    expect(yield* compactManually(session, messages)).toEqual({ status: "completed" })
    expect(requests).toHaveLength(1)
    // Hooks read the checkpoint's stored metadata; the model request does not carry it.
    expect(expected[0]?.metadata).toEqual({ recent: "[User]: Previous exact request" })
    expect(requests[0].messages.slice(0, -1)).toEqual(expected.map((message) => Message.make({ ...message })))
    expect(requests[0].messages.at(-1)?.content).toEqual([{ type: "text", text: SessionCompaction.buildPrompt(true) }])
    const store = yield* SessionStore.Service
    expect(yield* store.context(session.id)).toMatchObject([
      { type: "compaction", metadata: { keepID: messages[1].id } },
    ])
  }),
)

it.effect("summary compaction past the ceiling keeps the conversation unchanged while the window fits", () =>
  Effect.gen(function* () {
    requests = []
    const session = yield* insertSession(Session.ID.make("ses_compaction_near_window"))
    // About 182k estimated tokens: past the 170k ceiling, within the 184k left after reserving room for the summary.
    const messages = ["first", "second"].map((label) =>
      SessionMessage.User.make({
        id: SessionMessage.ID.create(),
        type: "user",
        text: `${label} ${"x".repeat(364_000)}`,
        time: { created: DateTime.makeUnsafe(0) },
      }),
    )

    expect(yield* compactManually(session, messages)).toEqual({ status: "completed" })
    expect(requests).toHaveLength(1)
    expect(requests[0].messages).toHaveLength(3)
    expect(requests[0].messages[0].content).toEqual([{ type: "text", text: messages[0].text }])
    expect(requests[0].maxTokens).toBeLessThan(20_000)
  }),
)

it.effect(
  "summary compaction sends the history before the tail unchanged when the whole conversation does not fit",
  () =>
    Effect.gen(function* () {
      requests = []
      const compaction = yield* SessionCompaction.Service
      yield* compaction.transform((editor) => editor.configure({ keep: 32_000 }))
      const session = yield* insertSession(Session.ID.make("ses_compaction_older_fallback"))
      // About 190k estimated tokens in total, past the 184k left for the summary. The 160k before the retained
      // 30k latest exchange fits the 170k ceiling.
      const messages = [
        ["older", 640_000],
        ["latest", 120_000],
      ].map(([label, size]) =>
        SessionMessage.User.make({
          id: SessionMessage.ID.create(),
          type: "user",
          text: `${label} ${"x".repeat(Number(size))}`,
          time: { created: DateTime.makeUnsafe(0) },
        }),
      )

      expect(yield* compactManually(session, messages)).toEqual({ status: "completed" })
      expect(requests).toHaveLength(1)
      expect(requests[0].messages).toHaveLength(2)
      expect(requests[0].messages[0].content).toEqual([{ type: "text", text: messages[0].text }])
      expect(requests[0].messages[1].content).toEqual([{ type: "text", text: SessionCompaction.buildPrompt(false) }])
    }),
)

/** The completed compaction a manual compaction of these stored messages leaves. */
const compactStored = (id: Session.ID, messages: readonly SessionMessage.Info[]) =>
  Effect.gen(function* () {
    const session = yield* insertSession(id)
    yield* storeMessages(id, messages)
    expect(yield* compactManually(session, messages)).toEqual({ status: "completed" })
    return yield* completedCheckpoint(id)
  })

const completedCheckpoint = (id: Session.ID) =>
  Effect.gen(function* () {
    const store = yield* SessionStore.Service
    const stored = (yield* store.context(id))[0]
    if (stored?.type !== "compaction" || stored.status !== "completed") return yield* Effect.die("compaction missing")
    return stored
  })

it.effect("a long run without user messages keeps only the newest messages within keep", () =>
  Effect.gen(function* () {
    requests = []
    // An earlier request, then one request followed by 60 tool steps of about 330 estimated tokens each with a synthetic note after every fifth:
    // about 20k tokens since the only user message, past the 15k allowance.
    const steps = Array.from({ length: 60 }, (_, index) => [
      Schema.decodeUnknownSync(SessionMessage.Assistant)({
        id: SessionMessage.ID.create(),
        type: "assistant",
        agent: Agent.defaultID,
        model: { id: "summary-model", providerID: "test" },
        content: [
          {
            type: "tool",
            id: `call_${index}`,
            name: "read",
            state: { status: "completed", input: { index }, content: [{ type: "text", text: "x".repeat(1_250) }] },
            time: { created: 0 },
          },
        ],
        time: { created: 0, completed: 0 },
      }),
      ...(index % 5 === 4
        ? [
            SessionMessage.Synthetic.make({
              id: SessionMessage.ID.create(),
              type: "synthetic",
              text: `Step ${index} checked`,
              time: { created: DateTime.makeUnsafe(0) },
            }),
          ]
        : []),
    ])
    const messages = [textUser("Earlier question"), textUser("Run the migration"), ...steps.flat()]

    const stored = yield* compactStored(Session.ID.make("ses_compaction_long_run"), messages)
    const kept = messages.findIndex((message) => message.id === stored.metadata?.keepID)
    expect(kept).toBeGreaterThan(1)
    const recent = SessionRecentText.kept(stored)
    expect(Token.estimate(recent)).toBeLessThanOrEqual(15_000)
    expect(Token.estimate(recent)).toBeGreaterThan(14_000)
    expect(recent).not.toContain("Run the migration")
  }),
)

it.effect("compaction keeps no tail when the newest message alone exceeds keep", () =>
  Effect.gen(function* () {
    requests = []
    const stored = yield* compactStored(Session.ID.make("ses_compaction_oversized_latest"), [
      textUser("Earlier question"),
      textUser(`Latest ${"x".repeat(80_000)}`),
    ])
    expect(stored.metadata?.keepID).toBeUndefined()
    expect(SessionRecentText.kept(stored)).toBe("")
  }),
)

it.effect("compaction lowers the output limit when it sends a request it could not shrink", () =>
  Effect.gen(function* () {
    requests = []
    const session = yield* insertSession(Session.ID.make("ses_unshrinkable_compaction"))
    // A previous summary estimated at 250k tokens, past the 200k window; it always stays whole.
    const messages = [
      SessionMessage.CompactionCompleted.make({
        id: SessionMessage.ID.create(),
        type: "compaction",
        status: "completed",
        reason: "manual",
        summary: "x".repeat(1_000_000),
        time: { created: DateTime.makeUnsafe(0) },
      }),
      textUser("Next question"),
    ]

    expect(yield* compactManually(session, messages)).toEqual({ status: "completed" })
    expect(requests).toHaveLength(1)
    expect(requests[0]?.maxTokens).toBe(1_024)
  }),
)

it.effect("compaction keeps the output limit for a request that fits its target", () =>
  Effect.gen(function* () {
    requests = []
    const session = yield* insertSession(Session.ID.make("ses_fitting_compaction"))
    // About 160k estimated tokens, under the 170k target, leaving 40k of the 200k window.
    const messages = [
      SessionMessage.User.make({
        id: SessionMessage.ID.create(),
        type: "user",
        text: "x".repeat(640_000),
        time: { created: DateTime.makeUnsafe(0) },
      }),
    ]

    expect(yield* compactManually(session, messages)).toEqual({ status: "completed" })
    expect(requests).toHaveLength(1)
    expect(requests[0]?.maxTokens).toBe(30_000)
  }),
)

const configureCompactionModel = Effect.fnUntraced(function* (model: SessionRunnerModel.Resolved) {
  const agents = yield* Agent.Service
  yield* agents.transform((editor) =>
    editor.update(Agent.ID.make("compaction"), (agent) => {
      agent.model = model.ref
    }),
  )
})

const compactWithConfiguredModel = Effect.fnUntraced(function* (
  model: SessionRunnerModel.Resolved,
  limit: SessionRunnerModel.Resolved["limit"],
  settings: { buffer: number; keep: number },
  messages: readonly SessionMessage.Info[],
) {
  requests = []
  yield* configureCompactionModel(model)
  const compaction = yield* SessionCompaction.Service
  yield* compaction.transform((editor) => editor.configure(settings))
  const session = yield* insertSession(Session.ID.create())
  yield* storeMessages(session.id, messages)
  expect(yield* compactManually(session, messages, undefined, { ...resolved, limit })).toEqual({ status: "completed" })
  const checkpoint = yield* completedCheckpoint(session.id)
  expect(requests).toHaveLength(1)
  const request = requests[0]
  expect(request.model.id).toBe(model.model.id)
  return { checkpoint, request }
})

it.effect("configured compaction can exceed the conversation model's output limit while keeping the tail", () =>
  Effect.gen(function* () {
    const limit = { context: 72_000, output: 4_096 }
    // The buffer lets the compaction model request its full output limit, while the conversation has a 32k ceiling.
    const buffer = 40_000
    const tail = textUser(tokenText(15_000))
    const { checkpoint, request } = yield* compactWithConfiguredModel(wideModel, limit, { buffer, keep: 30_000 }, [
      textUser("Earlier question"),
      tail,
    ])

    expect(checkpoint.metadata?.keepID).toBe(tail.id)
    const maxTokens = request.maxTokens ?? 0
    expect(maxTokens).toBeGreaterThan(limit.output)
    expect(maxTokens).toBeLessThanOrEqual(wideModel.limit.output)
    expect(maxTokens).toBeLessThan(wideModel.limit.output)
    const keptTokens = Token.estimate(SessionRecentText.kept(checkpoint))
    // The margin and checkpoint overhead further reduce the room below the buffered window.
    expect(maxTokens + keptTokens).toBeLessThanOrEqual(limit.context - buffer)

    // With the same history and no retained tail, the request can spend those tokens on the summary.
    const withoutTail = yield* compactWithConfiguredModel(wideModel, limit, { buffer, keep: 0 }, [
      textUser("Earlier question"),
      textUser(tail.text),
    ])
    expect(SessionRecentText.kept(withoutTail.checkpoint)).toBe("")
    expect(withoutTail.request.maxTokens).toBe(maxTokens + keptTokens)
  }),
)

it.effect("configured compaction keeps more tail when the compaction model's output is smaller", () =>
  Effect.gen(function* () {
    const limit = { context: 131_072, output: 16_384 }
    // The buffered window leaves about 27k tokens of checkpoint room, so 14k fits only with the smaller reserve.
    const tail = textUser(tokenText(14_000))
    const { checkpoint, request } = yield* compactWithConfiguredModel(
      narrowOutputModel,
      limit,
      { buffer: 100_000, keep: 15_000 },
      [textUser("Earlier question"), tail],
    )

    expect(request.maxTokens).toBe(8_192)
    expect(checkpoint.metadata?.keepID).toBe(tail.id)
  }),
)

it.effect("configured compaction cuts a large kept tail to leave room for the summary reserve", () =>
  Effect.gen(function* () {
    const limit = { context: 40_000, output: 16_384 }
    const tail = textUser(tokenText(11_000))
    // The two newest messages fit keep together, but exceed the room left after reserving 8,192 tokens.
    const { checkpoint, request } = yield* compactWithConfiguredModel(
      narrowOutputModel,
      limit,
      { buffer: 10_000, keep: 30_000 },
      [textUser(tokenText(10_000)), textUser(tokenText(11_000)), tail],
    )

    expect(checkpoint.metadata?.keepID).toBe(tail.id)
    expect(request.maxTokens).toBe(8_192)
    expect(request.maxTokens ?? 0).toBeGreaterThanOrEqual(narrowOutputModel.limit.output)
  }),
)

it.effect("configured compaction cuts the kept tail at the conversation model's output reserve as before", () =>
  Effect.gen(function* () {
    const limit = { context: 40_000, output: 4_096 }
    const tail = textUser(tokenText(12_000))
    // The newest 24k tokens fit in about 26k of checkpoint room, but exceed the roughly 22k left after the reserve.
    const { checkpoint, request } = yield* compactWithConfiguredModel(wideModel, limit, { buffer: 10_000, keep: 30_000 }, [
      textUser(tokenText(10_000)),
      textUser(tokenText(12_000)),
      tail,
    ])

    expect(checkpoint.metadata?.keepID).toBe(tail.id)
    expect(request.maxTokens ?? 0).toBeGreaterThanOrEqual(limit.output)
  }),
)

for (const scenario of [
  { name: "configured wide compaction keeps the full attachment on auto", reason: "auto", configured: true },
  { name: "configured wide compaction keeps the full attachment on overflow", reason: "overflow", configured: true },
  { name: "unconfigured overflow compaction still shortens the attachment", reason: "overflow", configured: false },
] as const) {
  it.effect(scenario.name, () =>
    Effect.gen(function* () {
      requests = []
      if (scenario.configured) yield* configureCompactionModel(wideModel)

      const session = yield* insertSession(Session.ID.make("ses_compaction_attachment"))
      const marker = "Marker halfway through the attachment"
      const padding = "word ".repeat(108_000)
      const attachment = {
        ...textUser("Read the attachment."),
        files: [
          {
            mime: "text/plain",
            data: Buffer.from(`${padding}\n${marker}\n${padding}`).toString("base64"),
            source: { type: "inline" as const },
          },
        ],
      }
      const context = {
        ...loaded(session, [
          attachment,
          measured("Attachment received.", 270_000),
          textUser("What did the attachment say?"),
        ]),
        model: { ...resolved, limit: { context: 131_072, output: 16_384 } },
      }
      if (scenario.configured) yield* storeMessages(session.id, context.messages)
      const compaction = yield* SessionCompaction.Service
      expect(yield* compaction.compact({ reason: scenario.reason, context })).toEqual({ status: "completed" })

      expect(requests).toHaveLength(1)
      const request = requests[0]
      expect(request.model.id).toBe(scenario.configured ? wideModel.model.id : resolved.model.id)
      expect(
        request.messages.some((message) =>
          message.content.some((part) => part.type === "text" && part.text.includes(marker)),
        ),
      ).toBe(scenario.configured)
      expect(request.maxTokens).toBe(scenario.configured ? wideModel.limit.output : 16_384)
      if (!scenario.configured) expect(characterInput(request)).toBeLessThan(10_000)
      if (scenario.configured) {
        const checkpoint = yield* completedCheckpoint(session.id)
        const tail = Token.estimate(SessionRecentText.kept(checkpoint))
        // The default buffer reserves at least 16,000 tokens here. The margin and overhead reduce room further.
        expect((request.maxTokens ?? Infinity) + tail).toBeLessThanOrEqual(context.model.limit.context - 16_000)
      }
    }),
  )
}

it.effect("summary compaction fits a measured request and still asks for a full output limit", () =>
  Effect.gen(function* () {
    requests = []
    slot = 131_072
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        slot = undefined
      }),
    )
    const session = yield* insertSession(Session.ID.make("ses_compaction_measured_slot"))
    // One exchange whose attachment estimates at about 100k tokens while the provider measured 118440 in all. Its
    // input plus the 16384-token output limit passes the 131072-token window, so the history has to be shortened.
    const user = textUser("x".repeat(420_000))
    const answer = Schema.decodeUnknownSync(SessionMessage.Assistant)({
      id: SessionMessage.ID.create(),
      type: "assistant",
      agent: Agent.defaultID,
      model: { id: "summary-model", providerID: "test" },
      content: [{ type: "text", text: "Attachment received." }],
      tokens: { input: 93_190, output: 0, reasoning: 0, cache: { read: 25_250, write: 0 } },
      time: { created: 0, completed: 0 },
    })
    const context = {
      ...loaded(session, [user, answer]),
      model: { ...resolved, limit: { context: 131_072, output: 16_384 } },
    }

    expect(SessionCompaction.estimateContext(context)).toBe(118_440)
    const compaction = yield* SessionCompaction.Service
    expect(yield* compaction.compact({ reason: "auto", context })).toEqual({ status: "completed" })

    expect(requests).toHaveLength(1)
    expect(requests[0].maxTokens).toBeGreaterThanOrEqual(16_000)
    expect(conservativeInput(requests[0]!) + requests[0].maxTokens!).toBeLessThanOrEqual(131_072)
  }),
)

it.effect("summary compaction fits a dense request whose estimate runs far below its measured tokens", () =>
  Effect.gen(function* () {
    requests = []
    slot = 131_072
    density = DENSE_TEXT_DENSITY
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        slot = undefined
        density = undefined
      }),
    )
    const session = yield* insertSession(Session.ID.make("ses_compaction_dense_text"))
    // One exchange of dense text: 240000 Japanese characters estimate at 60000 tokens (4 characters per token), but
    // the provider counts about 2.8 tokens per character, so the real input is about 168000 tokens. The measured
    // 118440 covers the counted exchange, while the character estimate of the request stays far below the target.
    const user = textUser("あ".repeat(240_000))
    const answer = Schema.decodeUnknownSync(SessionMessage.Assistant)({
      id: SessionMessage.ID.create(),
      type: "assistant",
      agent: Agent.defaultID,
      model: { id: "summary-model", providerID: "test" },
      content: [{ type: "text", text: "Attachment received." }],
      tokens: { input: 93_190, output: 0, reasoning: 0, cache: { read: 25_250, write: 0 } },
      time: { created: 0, completed: 0 },
    })
    const context = {
      ...loaded(session, [user, answer]),
      model: { ...resolved, limit: { context: 131_072, output: 16_384 } },
    }

    expect(Token.estimate(user.text)).toBe(60_000)
    expect(SessionCompaction.estimateContext(context)).toBe(118_440)
    const compaction = yield* SessionCompaction.Service
    expect(yield* compaction.compact({ reason: "auto", context })).toEqual({ status: "completed" })

    expect(requests).toHaveLength(1)
    expect(requests[0].maxTokens).toBeGreaterThanOrEqual(16_000)
    expect(denseInput(requests[0]!) + requests[0].maxTokens!).toBeLessThanOrEqual(131_072)
  }),
)

it.effect("summary compaction shrinks from the prompt a slot server cut, when no count of this model exists", () =>
  Effect.gen(function* () {
    requests = []
    slot = 131_072
    density = DENSE_TEXT_DENSITY
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        slot = undefined
        density = undefined
      }),
    )
    const session = yield* insertSession(Session.ID.make("ses_compaction_slot_cut"))
    // The session switched models: the stored count belongs to another provider, so only the character estimate sizes
    // the request. 171400 Japanese characters estimate at about 43000 tokens, far inside the window, so the whole
    // conversation goes out; the provider counts about 120000 and its 131072-token slot leaves 11000 of the 16384
    // the request asked for, so it stops the summary there with `length` (measured 2026-12-01 on a llama.cpp slot:
    // 126856 in, 4216 out, of a 131072 slot). The cut prompt is the size to shrink from, and corrects the estimate.
    const user = textUser("あ".repeat(171_400))
    const answer = Schema.decodeUnknownSync(SessionMessage.Assistant)({
      id: SessionMessage.ID.create(),
      type: "assistant",
      agent: Agent.defaultID,
      model: { id: "summary-model", providerID: "another-provider" },
      content: [{ type: "text", text: "Attachment received." }],
      tokens: { input: 93_190, output: 0, reasoning: 0, cache: { read: 25_250, write: 0 } },
      time: { created: 0, completed: 0 },
    })
    const context = {
      ...loaded(session, [user, answer]),
      model: { ...resolved, limit: { context: 131_072, output: 16_384 } },
    }

    const compaction = yield* SessionCompaction.Service
    // Manual, so the trigger's estimate does not decide: the runner reached the same request on `auto` with a count
    // of an earlier, smaller context on this provider.
    expect(yield* compaction.compact({ reason: "manual", context, inputID: user.id })).toEqual({ status: "completed" })

    // the whole conversation first, cut by the slot; then a transcript sized from the prompt the provider reported
    expect(requests).toHaveLength(2)
    expect(requests[0]!.maxTokens).toBeGreaterThanOrEqual(16_000)
    expect(denseInput(requests[0]!) + requests[0]!.maxTokens!).toBeGreaterThan(131_072)
    expect(requests[1]!.tools).toHaveLength(0)
    expect(denseInput(requests[1]!) + requests[1]!.maxTokens!).toBeLessThanOrEqual(131_072)
  }),
)

it.effect("summary compaction still fails when the summary itself uses all the output it asked for", () =>
  Effect.gen(function* () {
    requests = []
    exhaust = 16_384
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        exhaust = undefined
      }),
    )
    const session = yield* insertSession(Session.ID.make("ses_compaction_exhausted_summary"))
    // A prompt near the window, so that only "it used all the output it asked for" tells this cut from a slot's: the
    // mutation that drops `generated < request.maxTokens` sends this down the ladder (mutation: red, 2+ requests).
    const user = textUser("x".repeat(450_000))
    const context = {
      ...loaded(session, [
        user,
        Schema.decodeUnknownSync(SessionMessage.Assistant)({
          id: SessionMessage.ID.create(),
          type: "assistant",
          agent: Agent.defaultID,
          model: { id: "summary-model", providerID: "test" },
          content: [{ type: "text", text: "Noted." }],
          tokens: { input: 10, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 0, completed: 0 },
        }),
      ]),
      model: { ...resolved, limit: { context: 131_072, output: 16_384 } },
    }

    const compaction = yield* SessionCompaction.Service
    expect(yield* compaction.compact({ reason: "manual", context, inputID: user.id })).toMatchObject({
      status: "failed",
      error: { type: "compaction.failed", message: "Compaction summary reached the output token limit" },
    })
    // a summary that is too long is not a prompt that is too big: nothing is shrunk and nothing is sent again
    expect(requests).toHaveLength(1)
  }),
)

/** An exchange whose reply carries `outputs` tool results of `chars` dense characters each, counted by no provider. */
const toolExchange = (index: number, outputs: number, chars: number) => [
  textUser(`質問 ${index}`),
  Schema.decodeUnknownSync(SessionMessage.Assistant)({
    id: SessionMessage.ID.create(),
    type: "assistant",
    agent: Agent.defaultID,
    model: { id: "summary-model", providerID: "another-provider" },
    content: Array.from({ length: outputs }, (_, i) => ({
      type: "tool",
      id: `call_${index}_${i}`,
      name: "read",
      state: { status: "completed", input: {}, content: [{ type: "text", text: "あ".repeat(chars) }] },
      time: { created: 0, ran: 0 },
    })),
    time: { created: 0, completed: 0 },
  }),
]
const slotContext = (session: Session.Info, messages: readonly SessionMessage.Info[]) => ({
  ...loaded(session, messages),
  model: { ...resolved, limit: { context: 131_072, output: 16_384 } },
})

it.effect("summary compaction sizes the retry from the prompt the slot reported, not from the clip", () =>
  Effect.gen(function* () {
    requests = []
    slot = 131_072
    density = DENSE_TEXT_DENSITY
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        slot = undefined
        density = undefined
      }),
    )
    const session = yield* insertSession(Session.ID.make("ses_compaction_slot_sized"))
    // 19 exchanges of two tool results each, 4400 Japanese characters: about 117000 tokens to the provider, 42000 to
    // the estimate. Cut once (about 14000 of 16384 output), the retry aims at 85% of the 131072 the slot filled,
    // with the estimate corrected: the oldest results are clipped, 2000 characters each, until the transcript fits
    // it, which lands near 111000, where clipping every exchange to the minimum would land under 10000.
    const messages = Array.from({ length: 19 }, (_, i) => toolExchange(i, 2, 4_400)).flat()
    const context = slotContext(session, messages)

    const compaction = yield* SessionCompaction.Service
    expect(yield* compaction.compact({ reason: "manual", context, inputID: messages[0]!.id })).toEqual({
      status: "completed",
    })

    expect(requests).toHaveLength(2)
    expect(requests[0]!.messages.some((m) => m.content.some((p) => p.type === "tool-result"))).toBe(true)
    expect(denseInput(requests[0]!) + requests[0]!.maxTokens!).toBeGreaterThan(131_072)
    expect(requests[1]!.messages.some((m) => m.content.some((p) => p.type === "tool-result"))).toBe(false)
    const retry = denseInput(requests[1]!)
    expect(retry).toBeGreaterThan(0.5 * 131_072)
    expect(retry).toBeLessThanOrEqual(0.9 * 131_072)
    expect(retry + requests[1]!.maxTokens!).toBeLessThanOrEqual(131_072)
  }),
)

it.effect("summary compaction still fails when the provider's own output cap ends the reply short", () =>
  Effect.gen(function* () {
    requests = []
    exhaust = 4_096
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        exhaust = undefined
      }),
    )
    const session = yield* insertSession(Session.ID.make("ses_compaction_capped_summary"))
    const user = textUser("Summarize this conversation.")
    const context = slotContext(session, [
      user,
      Schema.decodeUnknownSync(SessionMessage.Assistant)({
        id: SessionMessage.ID.create(),
        type: "assistant",
        agent: Agent.defaultID,
        model: { id: "summary-model", providerID: "test" },
        content: [{ type: "text", text: "Noted." }],
        tokens: { input: 10, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: 0, completed: 0 },
      }),
    ])

    const compaction = yield* SessionCompaction.Service
    // the reply stopped short of what it asked for, but far from the window: a cap, not the window
    expect(yield* compaction.compact({ reason: "manual", context, inputID: user.id })).toMatchObject({
      status: "failed",
      error: { type: "compaction.failed", message: "Compaction summary reached the output token limit" },
    })
    expect(requests).toHaveLength(1)
  }),
)

it.effect("summary compaction still fails when the provider ends the reply short without any usage", () =>
  Effect.gen(function* () {
    requests = []
    noUsage = true
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        noUsage = undefined
      }),
    )
    const session = yield* insertSession(Session.ID.make("ses_compaction_usageless_summary"))
    const user = textUser("Summarize this conversation.")
    const context = slotContext(session, [user])

    const compaction = yield* SessionCompaction.Service
    expect(yield* compaction.compact({ reason: "manual", context, inputID: user.id })).toMatchObject({
      status: "failed",
      error: { type: "compaction.failed", message: "Compaction summary reached the output token limit" },
    })
    expect(requests).toHaveLength(1)
  }),
)

// A model whose window the catalog does not report has no nearness gate, so only the explicit "no usage" check keeps
// a usage-less `length` from being read as a cut (counting it as zero tokens would retry it as a slot cut).
it.effect("summary compaction fails once when a model of unknown window ends the reply short without any usage", () =>
  Effect.gen(function* () {
    requests = []
    noUsage = true
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        noUsage = undefined
      }),
    )
    const session = yield* insertSession(Session.ID.make("ses_compaction_usageless_unknown_window"))
    const user = textUser("Summarize this conversation.")
    const context = { ...loaded(session, [user]), model: { ...resolved, limit: { context: 0, output: 16_384 } } }

    const compaction = yield* SessionCompaction.Service
    expect(yield* compaction.compact({ reason: "manual", context, inputID: user.id })).toMatchObject({
      status: "failed",
      error: { type: "compaction.failed", message: "Compaction summary reached the output token limit" },
    })
    expect(requests).toHaveLength(1)
  }),
)

it.effect("summary compaction shrinks from the slot, not from an earlier rejection's estimate", () =>
  Effect.gen(function* () {
    requests = []
    slot = 131_072
    density = DENSE_TEXT_DENSITY
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        slot = undefined
        density = undefined
      }),
    )
    const session = yield* insertSession(Session.ID.make("ses_compaction_rejected_then_cut"))
    // 13 exchanges of two tool results of 8000 characters: about 146000 tokens to the provider, past the slot, so
    // the whole conversation is rejected before any token is generated. The rejection shrinks from the estimate
    // (52000 tokens): the oldest results clipped until the transcript fits 85% of it, which is about 123000 tokens
    // to the provider, inside the slot as a prompt but not with 16384 of output, so the slot cuts the reply. That
    // cut, not the rejection's estimate, is what the next step shrinks from: 70% of the 131072 the slot filled.
    const messages = Array.from({ length: 13 }, (_, i) => toolExchange(i, 2, 8_000)).flat()
    const context = slotContext(session, messages)

    const compaction = yield* SessionCompaction.Service
    expect(yield* compaction.compact({ reason: "manual", context, inputID: messages[0]!.id })).toEqual({
      status: "completed",
    })

    expect(requests).toHaveLength(3)
    // rejected: the prompt itself is past the slot
    expect(denseInput(requests[0]!)).toBeGreaterThan(131_072)
    // cut: the prompt fits, the prompt and its output do not
    expect(denseInput(requests[1]!)).toBeLessThanOrEqual(131_072)
    expect(denseInput(requests[1]!) + requests[1]!.maxTokens!).toBeGreaterThan(131_072)
    // 70% of the slot the cut filled, not 70% of the rejection's 52000-token estimate
    expect(denseInput(requests[2]!)).toBeGreaterThan(0.5 * 131_072)
    expect(denseInput(requests[2]!) + requests[2]!.maxTokens!).toBeLessThanOrEqual(131_072)
  }),
)

it.effect("compaction hooks can supply the summary instead of the model", () =>
  Effect.gen(function* () {
    requests = []
    const db = (yield* Database.Service).db
    const hooks = yield* PluginHooks.Service
    const store = yield* SessionStore.Service
    const sessionID = Session.ID.make("ses_hooked_compaction")
    const session = yield* insertSession(sessionID)
    const messages = [
      {
        id: SessionMessage.ID.create(),
        type: "user" as const,
        text: "Hooked compaction should see this conversation.",
        time: { created: DateTime.makeUnsafe(0) },
      },
    ]
    let contexts = 0
    yield* hooks.register("session", "context", () => Effect.sync(() => contexts++))
    yield* hooks.register("session", "compaction", (event) =>
      Effect.sync(() => {
        expect(event.sessionID).toBe(sessionID)
        expect(event.agent).toBe(Agent.defaultID)
        expect(JSON.stringify(event.messages)).toContain("Hooked compaction should see this conversation.")
        event.result = { summary: "## Objective\n- hooked summary" }
      }),
    )

    expect(yield* compactManually(session, messages, SessionMessage.ID.make("msg_hooked_compaction"))).toEqual({
      status: "completed",
    })

    expect(contexts).toBe(0)
    expect(requests).toEqual([])
    expect(yield* store.context(sessionID)).toMatchObject([
      { type: "compaction", reason: "manual", summary: "## Objective\n- hooked summary" },
    ])
    expect(
      yield* db
        .select({ type: EventTable.type })
        .from(EventTable)
        .where(eq(EventTable.aggregate_id, sessionID))
        .orderBy(asc(EventTable.seq))
        .all()
        .pipe(Effect.orDie),
    ).toEqual([
      { type: Bus.versionedType(SessionEvent.Compaction.Started.type, 1) },
      { type: Bus.versionedType(SessionEvent.Compaction.Ended.type, 1) },
    ])
  }),
)

// The compaction agent's model never sees a window a hook supplies, so the window must replay on the session's model.
testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      Job.node,
      SessionProjector.node,
      SessionStore.node,
      SessionCompaction.node,
      SessionModelRequest.node,
      PluginHooks.node,
      Agent.node,
    ]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      aiClient.replace(client),
      Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
      SessionRunnerModel.node.replace(
        Layer.succeed(
          SessionRunnerModel.Service,
          SessionRunnerModel.Service.of({
            select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
            resolve: () =>
              Effect.succeed(
                SessionRunnerModel.resolved(
                  languageModel({
                    id: "compaction-model",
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
      ),
    ],
  ),
).effect("a window supplied by a compaction hook replays on the session's model", () =>
  Effect.gen(function* () {
    requests = []
    const db = (yield* Database.Service).db
    const hooks = yield* PluginHooks.Service
    yield* Agent.Service.use((agents) =>
      agents.transform((editor) => {
        editor.update(Agent.ID.make("compaction"), (agent) => {
          agent.model = { providerID: Provider.ID.make("test"), id: Model.ID.make("compaction-model") }
        })
      }),
    )
    const sessionID = Session.ID.make("ses_hooked_window")
    const session = yield* insertSession(sessionID)
    yield* hooks.register("session", "compaction", (event) =>
      Effect.sync(() => {
        event.result = {
          summary: "hooked summary",
          native: { messages: [{ role: "user", content: [{ type: "text", text: "hooked window" }] }] },
        }
      }),
    )

    const messages = [textUser("old conversation")]
    yield* storeMessages(sessionID, messages)
    expect(yield* compactManually(session, messages)).toEqual({ status: "completed" })

    expect(requests).toEqual([])
    const history = yield* SessionHistory.load(db, sessionID, resolved)
    const sent = JSON.stringify(toLLMMessages(history, resolved.ref))
    expect(sent).toContain("hooked window")
    expect(sent).not.toContain("old conversation")
  }),
)

it.effect("native compaction fails without a model call on a route that cannot compact", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_native_unsupported"))
    const messages = [
      SessionMessage.User.make({
        id: SessionMessage.ID.create(),
        type: "user",
        text: "Compact this natively.",
        time: { created: DateTime.makeUnsafe(0) },
      }),
    ]
    expect(
      yield* compaction.compact({
        reason: "manual",
        context: { ...loaded(session, messages), model: { ...resolved, compaction: { type: "native" } } },
        inputID: SessionMessage.ID.create(),
      }),
    ).toEqual({
      status: "failed",
      error: {
        type: "provider.unsupported-operation",
        message: "Native compaction is not supported for test/chat-completions",
      },
    })
    expect(requests).toHaveLength(0)
  }),
)

it.effect("forked session compaction reuses the fork root prompt cache key", () =>
  Effect.gen(function* () {
    requests = []
    const sessionID = Session.ID.make("ses_fork_compaction")
    const rootID = Session.ID.make("ses_fork_compaction_root")
    const session = yield* insertSession(sessionID, {
      fork_session_id: rootID,
      fork_boundary: { type: "before", messageID: SessionMessage.ID.create() },
    })
    const messages = [
      SessionMessage.User.make({
        id: SessionMessage.ID.create(),
        type: "user",
        text: "Summarize the forked conversation.",
        time: { created: DateTime.makeUnsafe(0) },
      }),
    ]
    expect(yield* compactManually(session, messages, SessionMessage.ID.make("msg_fork_compaction"))).toEqual({
      status: "completed",
    })

    expect(requests).toHaveLength(1)
    expect(requests[0]?.affinity).toBe(rootID)
  }),
)

const measured = (text: string, input: number, created = 0) =>
  Schema.decodeUnknownSync(SessionMessage.Assistant)({
    id: SessionMessage.ID.create(),
    type: "assistant",
    agent: Agent.defaultID,
    model: { id: "summary-model", providerID: "test" },
    content: [{ type: "text", text }],
    tokens: { input, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created, completed: created + 1 },
  })

const switchTarget = { ...resolved, limit: { context: 16_000, output: 1_000 } }
const priorModel = (id: string, context: number) =>
  SessionRunnerModel.resolved(languageModel({ id, provider: "test", api: ChatCompletions.with(openAIChat) }), {
    capabilities: resolved.capabilities,
    cost,
    limit: { context, output: 1_000 },
  })
const switchSources = [wideModel, switchTarget, priorModel("equal", 16_000), priorModel("smaller", 8_000)] as const
const switchCatalog = Layer.mock(Model.Service, {
  get: (providerID, id) => {
    const match = switchSources.find((model) => model.ref.providerID === providerID && model.ref.id === id)
    return Effect.succeed(match && { ...Model.Info.default(providerID, id), limit: match.limit })
  },
  available: () => Effect.succeed([]),
})
const switchContext = makeLocationNode({
  service: SessionContext.Service,
  layer: Layer.effect(
    SessionContext.Service,
    Effect.gen(function* () {
      const store = yield* SessionStore.Service
      const request = yield* SessionModelRequest.Service
      return SessionContext.Service.of({
        select: Effect.fnUntraced(function* (sessionID) {
          const session = yield* store.get(sessionID)
          if (!session) return yield* Effect.die(`session missing: ${sessionID}`)
          const fixture = loaded(session, [])
          return { session, agent: fixture.agent, tools: fixture.tools, instructions: Instructions.empty }
        }),
        load: (selection) =>
          store.context(selection.session.id).pipe(
            Effect.orDie,
            Effect.map((messages) => ({ ...loaded(selection.session, messages), model: switchTarget })),
          ),
        resolveModel: () => Effect.succeed(switchTarget),
        selectTitle: () => Effect.undefined,
        attachmentPaths: () => Effect.undefined,
        replay: () => Effect.succeed(undefined),
        request,
      })
    }),
  ),
  deps: [SessionStore.node, SessionModelRequest.node],
})

const switchLayer = AppNodeBuilder.build(LayerNode.group([...nodes, SessionRunnerLLM.node]), [
  ...replacements,
  aiClient.replace(
    TestAI.layer({
      stream: (request) => {
        requests.push(request)
        return Stream.fromIterable(TestLLM.text("## Objective\n- summary", "switch-text"))
      },
    }),
  ),
  Model.node.replace(switchCatalog),
  Plugin.node.replace(Layer.mock(Plugin.Service, { awaitActivation: Effect.void })),
  Snapshot.node.replace(Snapshot.noopLayer),
  SessionContext.node.replace(switchContext),
])
const switchTests = testEffect(
  switchLayer.pipe(Layer.provide(Layer.succeed(Flag.Overrides, "-compaction_switch_guard"))),
)
const guardedSwitchTests = testEffect(
  switchLayer.pipe(Layer.provide(Layer.succeed(Flag.Overrides, "compaction_switch_guard"))),
)

const switchNotice =
  "This conversation exceeds the new model's automatic compaction threshold. To keep its content, switch back to the previous model and run /compact first."
const switchBack = /switch back to (?:the )?previous model and run \/compact first/i

const observeSwitchNotices = <A, E, R>(location: Session.Info["location"], check: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const observed = yield* bus.subscribe([TuiEvent.ToastShow, TuiEvent.PromptAppend]).pipe(
      Stream.takeUntil((event) => event.type === TuiEvent.PromptAppend.type),
      Stream.runCollect,
      Effect.forkChild({ startImmediately: true }),
    )
    const outcome = yield* check
    yield* bus.publish(TuiEvent.PromptAppend, { text: "" }, { location })
    const notices = (yield* Fiber.join(observed)).flatMap((event) =>
      event.type === TuiEvent.ToastShow.type ? [{ location: event.location, message: event.data.message }] : [],
    )
    return { outcome, notices }
  })

for (const scenario of [
  { name: "guard disabled with oversized history", previous: switchSources[0], fits: false, tests: switchTests },
  { name: "same model", previous: switchSources[1], fits: false, tests: guardedSwitchTests },
  { name: "equal window", previous: switchSources[2], fits: false, tests: guardedSwitchTests },
  { name: "larger window", previous: switchSources[3], fits: false, tests: guardedSwitchTests },
  { name: "smaller window with fitting history", previous: switchSources[0], fits: true, tests: guardedSwitchTests },
]) {
  scenario.tests.effect(`context-window switch notice: ${scenario.name}`, () =>
    Effect.gen(function* () {
      requests = []
      const sessionID = Session.ID.create()
      const session = yield* insertSession(sessionID, { model: switchTarget.ref })
      const input = scenario.fits ? 100 : 24_000
      yield* storeMessages(sessionID, [
        textUser("text".repeat(input)),
        { ...measured("Earlier answer", input), model: scenario.previous.ref },
        textUser("Continue"),
      ])
      const runner = yield* SessionRunner.Service
      const compaction = yield* SessionCompaction.Service
      yield* compaction.transform((editor) =>
        editor.configure({ auto: true, background: false, buffer: 1_000, keep: 1_000 }),
      )

      const runStep = observeSwitchNotices(
        session.location,
        runner.drain({ sessionID, at: { _tag: "Fresh", forced: true } }),
      )
      const first = yield* runStep
      const target = [switchTarget.model.provider, switchTarget.model.id]
      const targets = () => requests.map((request) => [request.model.provider, request.model.id])
      const firstTargets = scenario.fits ? [target] : [target, target]
      expect(targets()).toEqual(firstTargets)

      const second = yield* runStep
      expect(targets()).toEqual([...firstTargets, target])
      expect(JSON.stringify(requests)).not.toContain(switchNotice)
      expect(second.notices).toEqual([])
      expect(first.notices).toEqual([])
    }),
  )
}

const switchedConversation = (text: string, input: number | undefined, followUp = "Continue") =>
  Effect.gen(function* () {
    const session = yield* insertSession(Session.ID.create(), { model: switchTarget.ref })
    const previous = measured("Earlier answer", input ?? 0)
    const context = {
      ...loaded(session, [
        textUser(text),
        { ...previous, model: wideModel.ref, tokens: input === undefined ? undefined : previous.tokens },
        textUser(followUp),
      ]),
      model: switchTarget,
    }
    yield* storeMessages(session.id, context.messages)
    return context
  })

guardedSwitchTests.effect("the runner stops an oversized model switch once and compacts after the next message", () =>
  Effect.gen(function* () {
    requests = []
    const context = yield* switchedConversation("text".repeat(24_000), 8_000)
    const sessionID = context.session.id
    const runner = yield* SessionRunner.Service
    const compaction = yield* SessionCompaction.Service
    yield* compaction.transform((editor) =>
      editor.configure({ auto: true, background: false, buffer: 1_000, keep: 1_000 }),
    )

    const first = yield* observeSwitchNotices(
      context.session.location,
      runner.drain({ sessionID, at: { _tag: "Fresh", forced: true } }).pipe(Effect.flip),
    )
    expect(first.outcome).toMatchObject({
      _tag: "Session.StepFailedError",
      error: { type: "compaction.failed", message: expect.stringMatching(switchBack) },
    })
    expect(first.notices).toEqual([{ location: context.session.location, message: switchNotice }])
    expect(requests).toHaveLength(0)

    const bus = yield* Bus.Service
    const text = "Continue again"
    yield* bus.publish(SessionEvent.InboxEnqueued, {
      sessionID,
      inboxID: SessionMessage.ID.create(),
      item: { type: "user", delivery: "steer", payload: { text } },
    })
    const second = yield* observeSwitchNotices(context.session.location, runner.drain({ sessionID }))
    expect(second.outcome).toEqual(SessionRunner.DrainResult.Complete())
    expect(second.notices).toEqual([])
    expect(requests).toHaveLength(2)
    const resumedPrompt = JSON.stringify(requests[1].messages)
    expect(resumedPrompt).toContain("<conversation-checkpoint>")
    expect(resumedPrompt).toContain(text)
    expect(JSON.stringify(requests)).not.toContain(switchNotice)
  }),
)

guardedSwitchTests.effect("a switch to a smaller window stops one automatic check before compacting", () =>
  Effect.gen(function* () {
    requests = []
    const context = yield* switchedConversation("text".repeat(24_000), 8_000)
    const compaction = yield* SessionCompaction.Service
    yield* compaction.transform((editor) =>
      editor.configure({ auto: true, background: false, buffer: 1_000, keep: 1_000 }),
    )
    const check = observeSwitchNotices(context.session.location, compaction.compact({ reason: "auto", context }))

    const first = yield* check
    expect(first.outcome.status).toBe("failed")
    if (first.outcome.status === "failed") {
      const message = first.outcome.error.message
      expect(message).toMatch(switchBack)
      const retry = message.split(switchBack)[1] ?? ""
      expect(retry).toMatch(/send(?:ing)?(?: (?:it|(?:the|your) message))? again\b/i)
      expect(retry).toMatch(/\bcompact\w*\b/i)
      expect(retry).toMatch(/\bcurrent model\b/i)
      expect(retry).toMatch(/\b(?:can|may|could|might) fail\b/i)
      expect(retry).toMatch(/\b(?:large|long)\b/i)
    }
    expect(first.notices).toEqual([{ location: context.session.location, message: switchNotice }])
    expect(requests).toHaveLength(0)

    const second = yield* check
    expect(second.outcome).toEqual({ status: "completed" })
    expect(second.notices).toEqual([])
    expect(requests).toHaveLength(1)
    expect(requests[0].model.id).toBe(switchTarget.model.id)
    expect(JSON.stringify(requests)).not.toContain(switchNotice)
  }),
)

for (const scenario of [
  { name: "automatic compaction disabled", auto: false, compactionModel: undefined, status: "skipped" },
  { name: "configured compaction model fits", auto: true, compactionModel: wideModel, status: "completed" },
] as const) {
  guardedSwitchTests.effect(`a switch to a smaller window keeps its usual outcome with ${scenario.name}`, () =>
    Effect.gen(function* () {
      requests = []
      const context = yield* switchedConversation("text".repeat(24_000), 24_000)
      if (scenario.compactionModel) yield* configureCompactionModel(scenario.compactionModel)
      const compaction = yield* SessionCompaction.Service
      yield* compaction.transform((editor) =>
        editor.configure({ auto: scenario.auto, background: false, buffer: 1_000, keep: 1_000 }),
      )
      const result = yield* observeSwitchNotices(
        context.session.location,
        compaction.compact({ reason: "auto", context }),
      )

      expect(result.outcome).toEqual({ status: scenario.status })
      expect(result.notices).toEqual([])
      expect(requests.map((request) => request.model.id)).toEqual(
        scenario.compactionModel ? [scenario.compactionModel.model.id] : [],
      )
    }),
  )
}

const japaneseSwitchContext = () =>
  Effect.gen(function* () {
    const session = yield* insertSession(Session.ID.create(), { model: resolved.ref })
    const context = slotContext(session, [
      textUser("日本語の会話を続けます。".repeat(16_500)),
      { ...measured("これまでの内容を確認しました。", 140_000), model: wideModel.ref },
      textUser("続けてください。"),
    ])
    yield* storeMessages(session.id, context.messages)
    return context
  })

for (const scenario of [
  { language: "Japanese", context: japaneseSwitchContext },
  {
    language: "English",
    // About 8k by character count and 24k measured against a 15k ceiling.
    context: () => switchedConversation("Continue the earlier discussion. ".repeat(1_000), 24_000),
    buffer: 1_000,
  },
]) {
  switchTests.effect(`a measured ${scenario.language} conversation skips automatic compaction with the guard off`, () =>
    Effect.gen(function* () {
      requests = []
      const context = yield* scenario.context()
      const compaction = yield* SessionCompaction.Service
      yield* compaction.transform((editor) =>
        editor.configure({ auto: true, background: false, buffer: scenario.buffer, keep: 1_000 }),
      )

      expect(
        yield* compaction.compact({ reason: "auto", context, estimate: SessionCompaction.estimatePrompt(context) }),
      ).toEqual({ status: "skipped" })
      expect(requests).toHaveLength(0)
    }),
  )

  guardedSwitchTests.effect(`a measured ${scenario.language} conversation stops with a switch notice`, () =>
    Effect.gen(function* () {
      requests = []
      const context = yield* scenario.context()
      const compaction = yield* SessionCompaction.Service
      yield* compaction.transform((editor) =>
        editor.configure({ auto: true, background: false, buffer: scenario.buffer, keep: 1_000 }),
      )
      const result = yield* observeSwitchNotices(
        context.session.location,
        compaction.compact({ reason: "auto", context, estimate: SessionCompaction.estimatePrompt(context) }),
      )

      expect(result.outcome).toMatchObject({ status: "failed" })
      expect(result.notices).toEqual([{ location: context.session.location, message: switchNotice }])
      expect(requests).toHaveLength(0)
    }),
  )

  guardedSwitchTests.effect(`a measured ${scenario.language} conversation compacts on the next check`, () =>
    Effect.gen(function* () {
      requests = []
      const context = yield* scenario.context()
      const compaction = yield* SessionCompaction.Service
      yield* compaction.transform((editor) =>
        editor.configure({ auto: true, background: false, buffer: scenario.buffer, keep: 1_000 }),
      )
      const check = compaction.compact({ reason: "auto", context, estimate: SessionCompaction.estimatePrompt(context) })

      yield* check
      expect(requests).toHaveLength(0)
      expect(yield* check).toEqual({ status: "completed" })
      expect(requests).toHaveLength(1)
    }),
  )
}

guardedSwitchTests.effect("a switch counts a new message after the measured prompt", () =>
  Effect.gen(function* () {
    requests = []
    // Both the ~9k character estimate and the 12k measured prompt fit on their own, but the ~6k follow-up adds to it.
    const context = yield* switchedConversation(
      "Earlier discussion. ".repeat(600),
      12_000,
      "New details. ".repeat(2_000),
    )
    const compaction = yield* SessionCompaction.Service
    yield* compaction.transform((editor) =>
      editor.configure({ auto: true, background: false, buffer: 1_000, keep: 1_000 }),
    )

    expect(
      yield* compaction.compact({ reason: "auto", context, estimate: SessionCompaction.estimatePrompt(context) }),
    ).toMatchObject({ status: "failed" })
    expect(requests).toHaveLength(0)
  }),
)

guardedSwitchTests.effect("the previous provider's measurement does not change the compaction request size", () =>
  Effect.gen(function* () {
    const compaction = yield* SessionCompaction.Service
    yield* compaction.transform((editor) =>
      editor.configure({ auto: true, background: false, buffer: 10_000, keep: 1_000 }),
    )

    const requestSize = (input?: number) =>
      Effect.gen(function* () {
        requests = []
        // Both histories pass the 6k automatic ceiling by character count alone and fit the 16k window.
        const context = yield* switchedConversation("text".repeat(8_000), input)
        const check = compaction.compact({
          reason: "auto",
          context,
          estimate: SessionCompaction.estimatePrompt(context),
        })
        expect(yield* check).toMatchObject({ status: "failed" })
        expect(requests).toHaveLength(0)
        expect(yield* check).toEqual({ status: "completed" })
        expect(requests).toHaveLength(1)
        const request = requests[0]
        return { input: characterInput(request), maxTokens: request.maxTokens }
      })

    const withoutMeasurement = yield* requestSize()
    expect(yield* requestSize(100_000)).toEqual(withoutMeasurement)
  }),
)

/**
 * A 200k window compacts at 170k. The first response measured 80k, so a background summary starts half that room,
 * 45k, before the threshold, at 125k. `near` ends past that point; `due` continues it past the threshold.
 */
const precomputeHistory = () => {
  const near = [textUser("First question"), measured("First answer", 80_000), textUser("Second question")]
  const anchor = measured("Second answer", 156_000)
  const due = [...near, anchor, textUser("Third question"), measured("Third answer", 182_000)]
  return { near: [...near, anchor], due, anchor }
}

const summaryWindow = resolved.limit.context
const summaryBuffer = summaryWindow / 8
const summaryCeiling = summaryWindow - summaryBuffer
const summaryInput = summaryCeiling * 0.9 // Past precompute's trigger, below the compaction ceiling.
const tokenText = (tokens: number) => "text".repeat(Math.ceil(tokens / Token.estimate("text")))
const oldReasoning = (input = summaryInput) => ({
  ...measured("Earlier answer", input),
  content: [{ type: "reasoning" as const, text: tokenText(summaryWindow * 3) }],
})
const summaryFixture = Effect.fnUntraced(function* (messages: readonly SessionMessage.Info[]) {
  requests = []
  const context = {
    ...loaded(yield* insertSession(Session.ID.create()), messages),
    tools: {
      definitions: [ToolDefinition.make({ name: "read", description: "Read files", inputSchema: { type: "object" } })],
      execute: () => Effect.die("Compaction must not execute tools"),
    },
  }
  const compaction = yield* SessionCompaction.Service
  yield* compaction.transform((editor) => editor.configure({ buffer: summaryBuffer }))
  return {
    context,
    compaction,
    run: (input = context) =>
      compaction.compact({ reason: "manual", context: input, inputID: SessionMessage.ID.create() }),
  }
})

for (const background of [false, true]) {
  it.effect(`summary cache prefix uses measured input with old reasoning (background=${background})`, () =>
    Effect.gen(function* () {
      const messages = [
        textUser("Earlier question"),
        // The cycle starts low, so the latest response is past the point where a background summary starts.
        oldReasoning(summaryInput / 4),
        textUser("Latest question"),
        measured("Latest answer", summaryInput),
      ]
      const fixture = yield* summaryFixture(messages)
      const builder = yield* SessionModelRequest.Service
      const normal = yield* builder.primary({
        ...fixture.context,
        agent: fixture.context.agent.id,
        ...SessionModelRequest.baseTranscript({
          ...fixture.context,
          agent: fixture.context.agent.info,
          messages: background ? messages.slice(0, -1) : messages,
        }),
      })
      if (background) yield* fixture.compaction.precompute(Effect.succeed(fixture.context))
      expect(yield* fixture.run()).toEqual({ status: "completed" })
      expect(requests).toHaveLength(1)
      expect(requests[0]).toMatchObject({
        system: normal.request.system,
        tools: normal.request.tools,
        messages: [...normal.request.messages, Message.user(SessionCompaction.buildPrompt(false))],
        maxTokens: summaryBuffer,
      })
    }),
  )
}

it.effect("summary cache prefix still flattens genuinely oversized measured input", () =>
  Effect.gen(function* () {
    const fixture = yield* summaryFixture([
      textUser(tokenText(summaryCeiling)),
      measured("Latest answer", summaryWindow + summaryBuffer),
    ])
    expect(yield* fixture.run()).toEqual({ status: "completed" })
    expect(requests).toHaveLength(1)
    expect(requests[0].tools).toEqual([])
    expect(requests[0].messages).toHaveLength(2)
    expect(JSON.stringify(requests[0].messages[0])).toContain("characters omitted")
  }),
)

it.effect("summary measured recovery shrinks from the rejected measured size", () =>
  Effect.gen(function* () {
    const text = tokenText(summaryCeiling / 2)
    const fixture = yield* summaryFixture([
      textUser(text),
      oldReasoning(summaryCeiling / 2),
      textUser(text),
      measured("Latest answer", summaryCeiling),
    ])
    // Reject until the original exchange is actually shortened, without duplicating a token estimator in the mock.
    reject = (request) =>
      request.messages.some((message) =>
        message.content.some((part) => part.type === "text" && part.text.includes(text)),
      )
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        reject = undefined
      }),
    )
    expect(yield* fixture.run()).toEqual({ status: "completed" })
    // The retained exchange fits the 85% and 70% targets; 50% of the measured input forces truncation.
    expect(requests).toHaveLength(4)
    expect(JSON.stringify(requests.at(-1)?.messages)).toContain("characters omitted")
  }),
)

it.effect("summary cache prefix survives hooks that shape every request alike", () =>
  Effect.gen(function* () {
    const fixture = yield* summaryFixture([
      textUser("Earlier question"),
      oldReasoning(),
      textUser("Latest question"),
      measured("Latest answer", summaryInput),
    ])
    // Built-in tool plugins register one hook for both normal and compaction requests.
    const hooks = yield* PluginHooks.Service
    const describe = (event: { tools: Record<string, { description: string }> }) =>
      Effect.sync(() => {
        if (event.tools.read) event.tools.read.description = "Read files from the project"
      })
    yield* hooks.register("session", "context", describe)
    yield* hooks.register("session", "compaction", describe)
    expect(yield* fixture.run()).toEqual({ status: "completed" })
    expect(requests).toHaveLength(1)
    expect(requests[0].tools.map((tool) => tool.description)).toEqual(["Read files from the project"])
  }),
)

it.effect("summary resends as text when a hook makes the request larger than the measured count", () =>
  Effect.gen(function* () {
    const fixture = yield* summaryFixture([
      textUser("Earlier question"),
      oldReasoning(),
      textUser("Latest question"),
      measured("Latest answer", summaryInput),
    ])
    const hooks = yield* PluginHooks.Service
    yield* hooks.register("session", "compaction", (event) =>
      Effect.sync(() => {
        event.system.push({ type: "text", text: "Plugin guidance" })
      }),
    )
    // The provider rejects the unchanged request, which the measured count said would fit.
    reject = (request) => request.tools.length > 0
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        reject = undefined
      }),
    )
    expect(yield* fixture.run()).toEqual({ status: "completed" })
    expect(requests).toHaveLength(2)
    expect(requests[0].tools).toEqual(fixture.context.tools.definitions)
    expect(requests[1].tools).toEqual([])
  }),
)

it.effect("summary measured recovery reuses usage only for the matching agent", () =>
  Effect.gen(function* () {
    const fixture = yield* summaryFixture([textUser("Earlier question"), oldReasoning()])
    const agent = Agent.ID.make("other")
    const context = {
      ...fixture.context,
      agent: {
        id: agent,
        info: { ...Agent.Info.default(agent), system: tokenText(summaryWindow - summaryBuffer / 5) },
      },
    }
    expect(yield* fixture.run(context)).toEqual({ status: "completed" })
    expect(requests).toHaveLength(1)
    expect(requests[0].maxTokens).toBeLessThanOrEqual(summaryBuffer / 5)
    // Switching back restores the measured prefix; discarding usage for every agent is not sufficient.
    expect(yield* fixture.run()).toEqual({ status: "completed" })
    expect(requests).toHaveLength(2)
    expect(requests[1]).toMatchObject({
      tools: fixture.context.tools.definitions,
      messages: [
        ...toLLMMessages(fixture.context.messages, resolved.ref),
        Message.user(SessionCompaction.buildPrompt(false)),
      ],
      maxTokens: summaryBuffer,
    })
  }),
)

const idleTests = testEffect(layer.pipe(Layer.provide(Layer.succeed(Flag.Overrides, "idle_compaction"))))

const idleFixture = Effect.fnUntraced(function* (input = 200_000, age = 53) {
  requests = []
  const compaction = yield* SessionCompaction.Service
  const session = yield* insertSession(Session.ID.create())
  // By default start the clock a minute before the idle timer is due.
  const messages = [
    textUser("First question"),
    measured("First answer", 80_000, -(age + 1) * 60_000),
    textUser("Latest question"),
    measured("Latest answer", input, -age * 60_000),
  ]
  yield* storeMessages(session.id, messages)
  const context = {
    ...loaded(session, messages),
    model: { ...resolved, limit: { context: 1_000_000, output: 32_000 }, cache: { ttl: "1h" as const } },
  }
  const resume = () => compaction.resume(session.id, Effect.succeed(context))
  const prepare = (loaded: SessionContext.Loaded = context, ttl?: string) =>
    compaction.precompute(Effect.succeed(loaded), { idle: { started: -age * 60_000, ttl } })
  return { compaction, context, resume, prepare }
})

idleTests.effect("idle compaction writes at 54 minutes and uses the summary only on a cold resume", () =>
  Effect.gen(function* () {
    const { prepare, context, resume } = yield* idleFixture()
    const store = yield* SessionStore.Service
    yield* prepare()
    yield* TestClock.adjust("59 seconds")
    expect(requests).toHaveLength(0)
    yield* TestClock.adjust("1 second")
    expect(requests).toHaveLength(1)
    expect((yield* store.context(context.session.id)).at(-1)?.type).toBe("assistant")
    yield* TestClock.adjust("6 minutes")
    expect(yield* resume()).toBeTrue()
    expect(requests).toHaveLength(1)
    expect(yield* store.context(context.session.id)).toMatchObject([
      {
        type: "compaction",
        summary: "## Objective\n- manual summary",
        metadata: { recent: "[User]: Latest question\n\n[Assistant]: Latest answer" },
      },
    ])
  }),
)

idleTests.effect("idle compaction times an unknown lifetime from inactivity, not the start of a long request", () =>
  Effect.gen(function* () {
    const { prepare, context } = yield* idleFixture()
    yield* prepare({ ...context, model: { ...context.model, cache: undefined } })
    yield* TestClock.adjust("53 minutes")
    expect(requests).toHaveLength(0)
    yield* TestClock.adjust("1 minute")
    expect(requests).toHaveLength(1)
  }),
)

idleTests.effect("idle compaction cancels the pending request on activity", () =>
  Effect.gen(function* () {
    const { prepare, resume } = yield* idleFixture()
    yield* prepare()
    yield* TestClock.adjust("30 seconds")
    expect(yield* resume()).toBeFalse()
    yield* TestClock.adjust("1 minute")
    expect(requests).toHaveLength(0)
  }),
)

idleTests.effect("idle compaction skips prompts below 200k input tokens", () =>
  Effect.gen(function* () {
    const { prepare } = yield* idleFixture(199_999)
    yield* prepare()
    yield* TestClock.adjust("2 minutes")
    expect(requests).toHaveLength(0)
  }),
)

idleTests.effect("idle compaction skips five-minute caches", () =>
  Effect.gen(function* () {
    const { prepare, context } = yield* idleFixture(200_000, 0)
    const short: SessionContext.Loaded = { ...context, model: { ...context.model, cache: { ttl: "5m" } } }
    yield* prepare(short)
    yield* TestClock.adjust("5 minutes")
    expect(requests).toHaveLength(0)
  }),
)

idleTests.effect("idle compaction respects reported five-minute writes over a configured hour", () =>
  Effect.gen(function* () {
    const { prepare, context } = yield* idleFixture()
    yield* prepare(context, "5m")
    yield* TestClock.adjust("2 minutes")
    expect(requests).toHaveLength(0)
  }),
)

idleTests.effect("idle compaction skips a timer while a descendant has outstanding work", () =>
  Effect.gen(function* () {
    const { context, prepare } = yield* idleFixture()
    yield* prepare()
    const subagent = yield* child(context.session.id, "ses_idle_busy_child", 1)
    yield* runningShell(subagent.id, "sh_idle_busy")
    yield* TestClock.adjust("2 minutes")
    expect(requests).toHaveLength(0)
  }),
)

idleTests.effect("idle compaction leaves a ready summary unused while background work is running", () =>
  Effect.gen(function* () {
    const { context, prepare, resume } = yield* idleFixture()
    yield* prepare()
    yield* TestClock.adjust("2 minutes")
    expect(requests).toHaveLength(1)
    yield* runningShell(context.session.id, "sh_resume_busy")
    yield* TestClock.adjust("5 minutes")
    expect(yield* resume()).toBeFalse()
  }),
)

it.effect("idle compaction requires the experimental flag", () =>
  Effect.gen(function* () {
    const { prepare } = yield* idleFixture()
    yield* prepare()
    yield* TestClock.adjust("2 minutes")
    expect(requests).toHaveLength(0)
  }),
)

idleTests.effect("idle compaction rechecks background compaction when the timer fires", () =>
  Effect.gen(function* () {
    const { compaction, prepare } = yield* idleFixture()
    yield* prepare()
    yield* compaction.transform((editor) => editor.configure({ background: false }))
    yield* TestClock.adjust("2 minutes")
    expect(requests).toHaveLength(0)
  }),
)

idleTests.effect("idle compaction reuses a near-limit summary and leaves a warm resume alone", () =>
  Effect.gen(function* () {
    const { prepare, resume } = yield* idleFixture(805_000)
    yield* prepare()
    yield* TestClock.adjust("1 minute")
    expect(requests).toHaveLength(1)
    yield* TestClock.adjust("1 minute")
    expect(yield* resume()).toBeFalse()
    expect(requests).toHaveLength(1)
    yield* TestClock.adjust("5 minutes")
    expect(yield* resume()).toBeTrue()
    expect(requests).toHaveLength(1)
  }),
)

it.effect("background summaries stay off when disabled", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    yield* compaction.transform((editor) => editor.configure({ background: false }))
    const session = yield* insertSession(Session.ID.make("ses_precompute_off"))
    const history = precomputeHistory()

    yield* compaction.precompute(Effect.succeed(loaded(session, history.near)))
    expect(yield* compaction.compact({ reason: "auto", context: loaded(session, history.due) })).toEqual({
      status: "completed",
    })
    expect(requests).toHaveLength(1)
    expect(JSON.stringify(requests[0].messages)).toContain("Third answer")
  }),
)

it.effect("automatic compaction swaps in the background summary without another model call", () =>
  Effect.gen(function* () {
    requests = []
    const db = (yield* Database.Service).db
    const store = yield* SessionStore.Service
    const compaction = yield* SessionCompaction.Service
    const sessionID = Session.ID.make("ses_precompute_swap")
    const session = yield* insertSession(sessionID)
    const history = precomputeHistory()
    yield* storeMessages(sessionID, history.due)

    yield* compaction.precompute(Effect.succeed(loaded(session, history.near)))
    expect(yield* compaction.compact({ reason: "auto", context: loaded(session, history.due) })).toEqual({
      status: "completed",
    })

    // The one request summarized the prefix the latest response was generated from.
    expect(requests).toHaveLength(1)
    expect(JSON.stringify(requests[0].messages)).toContain("Second question")
    expect(JSON.stringify(requests[0].messages)).not.toContain("Second answer")
    expect(yield* store.context(sessionID)).toMatchObject([
      {
        type: "compaction",
        reason: "auto",
        summary: "## Objective\n- manual summary",
        metadata: {
          keepID: history.anchor.id,
          recent: "[Assistant]: Second answer\n\n[User]: Third question\n\n[Assistant]: Third answer",
        },
        tokens: { input: 10, output: 4, reasoning: 2, cache: { read: 3, write: 2 } },
      },
    ])
    // The background call is billed once, when it finishes, and the compaction ends after it.
    const types = (yield* db
      .select({ type: EventTable.type })
      .from(EventTable)
      .where(eq(EventTable.aggregate_id, sessionID))
      .orderBy(asc(EventTable.seq))
      .all()
      .pipe(Effect.orDie)).map((row) => row.type)
    expect(types.at(-1)).toBe(Bus.versionedType(SessionEvent.Compaction.Ended.type, 1))
    expect(types.toSorted()).toEqual(
      [
        Bus.versionedType(SessionEvent.UsageRecorded.type, 1),
        Bus.versionedType(SessionEvent.Compaction.Started.type, 1),
        Bus.versionedType(SessionEvent.Compaction.Ended.type, 1),
      ].toSorted(),
    )
  }),
)

it.effect("automatic compaction waits for a background summary still being written", () =>
  Effect.gen(function* () {
    requests = []
    const release = yield* Deferred.make<void>()
    beforeResponse = Deferred.await(release)
    const bus = yield* Bus.Service
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_precompute_join"))
    const history = precomputeHistory()
    const started = yield* bus
      .subscribe(SessionEvent.Compaction.Started)
      .pipe(Stream.take(1), Stream.runCollect, Effect.forkChild({ startImmediately: true }))

    yield* compaction.precompute(Effect.succeed(loaded(session, history.near)))
    const compacting = yield* compaction
      .compact({ reason: "auto", context: loaded(session, history.due) })
      .pipe(Effect.forkChild({ startImmediately: true }))

    // The compaction shows as running while the summary it waits for is still being written.
    expect(yield* Fiber.join(started)).toHaveLength(1)
    expect(compacting.pollUnsafe()).toBeUndefined()
    yield* Deferred.succeed(release, undefined)

    expect(yield* Fiber.join(compacting)).toEqual({ status: "completed" })
    expect(requests).toHaveLength(1)
  }).pipe(Effect.ensuring(Effect.sync(() => (beforeResponse = Effect.void)))),
)

it.effect("traces the background summary and the wait for it", () =>
  Effect.gen(function* () {
    requests = []
    const spans: Tracer.NativeSpan[] = []
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options)
        spans.push(span)
        return span
      },
    })
    const release = yield* Deferred.make<void>()
    beforeResponse = Deferred.await(release)
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_precompute_traced"))
    const history = precomputeHistory()

    yield* compaction.precompute(Effect.succeed(loaded(session, history.near))).pipe(Effect.withTracer(tracer))
    const compacting = yield* compaction
      .compact({ reason: "auto", context: loaded(session, history.due) })
      .pipe(Effect.withTracer(tracer), Effect.forkChild({ startImmediately: true }))
    yield* Deferred.succeed(release, undefined)
    expect(yield* Fiber.join(compacting)).toEqual({ status: "completed" })

    const background = spans.find((span) => span.name === "SessionCompaction.background")
    expect(background?.attributes.get("session.id")).toBe(session.id)
    expect(background?.attributes.get("compaction.keep_id")).toBe(history.anchor.id)
    expect(background?.status._tag).toBe("Ended")
    const compact = spans.find((span) => span.name === "SessionCompaction.compact")
    expect(compact?.attributes.get("compaction.background.pending")).toBe(true)
    expect(compact?.attributes.get("compaction.background.failed")).toBe(false)
    expect(typeof compact?.attributes.get("compaction.background.wait_ms")).toBe("number")
  }).pipe(Effect.ensuring(Effect.sync(() => (beforeResponse = Effect.void)))),
)

it.effect("a model switch waits for the new model's first response before summarizing in the background", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_precompute_switch"))
    const history = precomputeHistory()
    const switched = (messages: readonly SessionMessage.Info[]) => ({
      ...loaded(session, messages),
      model: { ...resolved, ref: { ...resolved.ref, id: Model.ID.make("other") } },
    })

    // The latest response came from the previous model, so the new one has no cached prefix to summarize from.
    yield* compaction.precompute(Effect.succeed(switched(history.near)))
    expect(yield* compaction.compact({ reason: "auto", context: switched(history.due) })).toEqual({
      status: "completed",
    })
    expect(requests).toHaveLength(1)
    expect(JSON.stringify(requests[0].messages)).toContain("Third answer")
  }),
)

it.effect("a background summary that fell too far behind is replaced from a newer response", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_precompute_behind"))
    const history = precomputeHistory()
    // About 75k tokens arrived after the summarized prefix, past the 68k (40% of the 170k budget) that may stay
    // verbatim beside it.
    const behind = [...history.near, textUser("x".repeat(300_000)), measured("Burst handled", 160_000)]

    yield* compaction.precompute(Effect.succeed(loaded(session, history.near)))
    yield* compaction.precompute(Effect.succeed(loaded(session, behind)))
    const due = [...behind, textUser("Next question"), measured("Next answer", 182_000)]
    expect(yield* compaction.compact({ reason: "auto", context: loaded(session, due) })).toEqual({
      status: "completed",
    })

    // Compaction swapped in the newer summary, which ends before the latest response, instead of writing one.
    const summarized = JSON.stringify(requests.at(-1)?.messages)
    expect(summarized).toContain("x".repeat(1_000))
    expect(summarized).not.toContain("Burst handled")
  }),
)

it.effect("a failed background summary is retried from a newer response, then left until compaction", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_precompute_failed"))
    const history = precomputeHistory()
    const later = [...history.near, textUser("Third question"), measured("Third answer", 160_000)]
    const latest = [...later, textUser("Fourth question"), measured("Fourth answer", 165_000)]
    const precomputeFailing = (messages: readonly SessionMessage.Info[]) =>
      Effect.gen(function* () {
        const reached = yield* Deferred.make<void>()
        beforeResponse = Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.die("provider down")))
        yield* compaction.precompute(Effect.succeed(loaded(session, messages)))
        yield* Deferred.await(reached)
        yield* Effect.yieldNow
      })

    yield* precomputeFailing(history.near)
    expect(requests).toHaveLength(1)
    // The same response would send the same request again.
    yield* compaction.precompute(Effect.succeed(loaded(session, history.near)))
    expect(requests).toHaveLength(1)

    yield* precomputeFailing(later)
    expect(requests).toHaveLength(2)
    expect(JSON.stringify(requests[1].messages)).toContain("Second answer")

    // Two failures in a row stop background summaries until the next compaction.
    yield* compaction.precompute(Effect.succeed(loaded(session, latest)))
    expect(requests).toHaveLength(2)
  }).pipe(Effect.ensuring(Effect.sync(() => (beforeResponse = Effect.void)))),
)

it.effect("compaction summarizes as usual when the background summary no longer fits the conversation", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_precompute_stale"))
    const history = precomputeHistory()
    // About 75k tokens arrived after the summarized prefix, past the 68k that may stay verbatim beside it.
    const burst = [...history.near, textUser("x".repeat(300_000)), measured("Burst handled", 182_000)]

    yield* compaction.precompute(Effect.succeed(loaded(session, history.near)))
    expect(yield* compaction.compact({ reason: "auto", context: loaded(session, burst) })).toEqual({
      status: "completed",
    })
    // The background summary is stopped; the summary that is kept covers the whole conversation.
    expect(JSON.stringify(requests.at(-1)?.messages)).toContain("Burst handled")
  }),
)

// The summary is plain text, so it still serves after a model switch, and after the compaction agent's own model
// stands in for the session's.
it.effect("a background summary is swapped in for a different model", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_precompute_other_model"))
    const history = precomputeHistory()

    yield* compaction.precompute(Effect.succeed(loaded(session, history.near)))
    const switched = {
      ...loaded(session, history.due),
      model: { ...resolved, ref: { ...resolved.ref, id: Model.ID.make("other") } },
    }
    expect(yield* compaction.compact({ reason: "auto", context: switched })).toEqual({ status: "completed" })

    // The one request ended before the response the summary started from.
    expect(requests).toHaveLength(1)
    expect(JSON.stringify(requests[0].messages)).not.toContain("Second answer")
  }),
)

it.effect("an overflow compaction swaps in the background summary", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_precompute_overflow"))
    const history = precomputeHistory()

    yield* compaction.precompute(Effect.succeed(loaded(session, history.near)))
    expect(yield* compaction.compact({ reason: "overflow", context: loaded(session, history.due) })).toEqual({
      status: "completed",
    })

    // The one request ended before the response the summary started from.
    expect(requests).toHaveLength(1)
    expect(JSON.stringify(requests[0].messages)).not.toContain("Second answer")
  }),
)

it.effect("a background summary starts when the latest response already passed the threshold", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_precompute_past"))
    const history = precomputeHistory()

    // The turn ended past the threshold; the summary is written while the session is idle.
    yield* compaction.precompute(Effect.succeed(loaded(session, history.due)))
    const next = [...history.due, textUser("Fourth question")]
    expect(yield* compaction.compact({ reason: "auto", context: loaded(session, next) })).toEqual({
      status: "completed",
    })

    expect(requests).toHaveLength(1)
    const summarized = JSON.stringify(requests[0].messages)
    expect(summarized).toContain("Third question")
    expect(summarized).not.toContain("Third answer")
  }),
)

it.effect("a background summary keeps a tail longer than twice keep while it stays under 40% of the budget", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_precompute_long_tail"))
    const history = precomputeHistory()
    // About 35k tokens arrived after the summarized prefix: more than twice keep, less than 68k.
    const burst = [...history.near, textUser("x".repeat(140_000)), measured("Burst handled", 160_000)]
    const due = [...burst, textUser("Next question"), measured("Next answer", 182_000)]

    yield* compaction.precompute(Effect.succeed(loaded(session, history.near)))
    yield* compaction.precompute(Effect.succeed(loaded(session, burst)))
    expect(yield* compaction.compact({ reason: "auto", context: loaded(session, due) })).toEqual({
      status: "completed",
    })

    // The first summary was kept and swapped in: one request, ending before the response it was started from.
    expect(requests).toHaveLength(1)
    const summarized = JSON.stringify(requests[0].messages)
    expect(summarized).toContain("Second question")
    expect(summarized).not.toContain("Second answer")
  }),
)

it.effect("a background summary starts a fixed lead before the threshold, not at a share of it", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_precompute_lead"))
    // A 1M window compacts at 850k, so a background summary starts 60k before that, at 790k.
    const large = (messages: readonly SessionMessage.Info[]) => ({
      ...loaded(session, messages),
      model: { ...resolved, limit: { context: 1_000_000, output: 128_000 } },
    })
    const early = [textUser("First question"), measured("First answer", 100_000), textUser("Second question")]
    const before = [...early, measured("Second answer", 760_000)]
    const within = [...before, textUser("Third question"), measured("Third answer", 800_000)]
    const due = [...within, textUser("Fourth question"), measured("Fourth answer", 860_000)]

    // 760k is past 85% of the threshold, but still more than the lead away from it.
    yield* compaction.precompute(Effect.succeed(large(before)))
    yield* compaction.precompute(Effect.succeed(large(within)))
    expect(yield* compaction.compact({ reason: "auto", context: large(due) })).toEqual({ status: "completed" })

    expect(requests).toHaveLength(1)
    const summarized = JSON.stringify(requests[0].messages)
    expect(summarized).toContain("Third question")
    expect(summarized).not.toContain("Third answer")
  }),
)

it.effect("a background summary starts on a window whose threshold is under 64k", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_precompute_small"))
    // A 64k window compacts at 48k. The first response measured 20k, so half that room, 14k, sets the start at 34k.
    const small = (messages: readonly SessionMessage.Info[]) => ({
      ...loaded(session, messages),
      model: { ...resolved, limit: { context: 64_000, output: 16_000 } },
    })
    const early = [textUser("First question"), measured("First answer", 20_000), textUser("Second question")]
    const before = [...early, measured("Second answer", 30_000)]
    const within = [...before, textUser("Third question"), measured("Third answer", 40_000)]
    const due = [...within, textUser("Fourth question"), measured("Fourth answer", 50_000)]

    yield* compaction.precompute(Effect.succeed(small(before)))
    yield* compaction.precompute(Effect.succeed(small(within)))
    expect(yield* compaction.compact({ reason: "auto", context: small(due) })).toEqual({ status: "completed" })

    expect(requests).toHaveLength(1)
    const summarized = JSON.stringify(requests[0].messages)
    expect(summarized).toContain("Third question")
    expect(summarized).not.toContain("Third answer")
  }),
)

it.effect("a background summary waits for a response whose prompt is still cached", () =>
  Effect.gen(function* () {
    const compaction = yield* SessionCompaction.Service
    const history = precomputeHistory()
    const later = (created: number) => [
      ...history.near,
      textUser("Third question"),
      measured("Third answer", 160_000, created),
    ]
    const summarizedAfterBreak = (sessionID: string, ttl?: "1h") =>
      Effect.gen(function* () {
        requests = []
        const session = yield* insertSession(Session.ID.make(sessionID))
        const context = (messages: readonly SessionMessage.Info[]) => ({
          ...loaded(session, messages),
          model: { ...resolved, ...(ttl ? { cache: { ttl } } : {}) },
        })
        const now = DateTime.toEpochMillis(yield* DateTime.now)
        // The latest response was written ten minutes ago; then a new one arrives.
        yield* compaction.precompute(Effect.succeed(context(history.near)))
        const resumed = later(now)
        yield* compaction.precompute(Effect.succeed(context(resumed)))
        const due = [...resumed, textUser("Fourth question"), measured("Fourth answer", 182_000, now)]
        expect(yield* compaction.compact({ reason: "auto", context: context(due) })).toEqual({ status: "completed" })
        expect(requests).toHaveLength(1)
        return JSON.stringify(requests[0].messages)
      })

    yield* TestClock.adjust("10 minutes")
    // Past the default five-minute cache, the summary starts from the next response instead.
    expect(yield* summarizedAfterBreak("ses_precompute_cold")).toContain("Third question")
    // A model that keeps its cache for an hour summarizes the older response right away.
    expect(yield* summarizedAfterBreak("ses_precompute_hour", "1h")).not.toContain("Third question")
  }),
)

test("compaction prompt mentions subagents only under the compaction_jobs flag", () => {
  expect(SessionCompaction.buildPrompt(true, false, true)).toContain("<subagents>")
  expect(SessionCompaction.buildPrompt(true)).not.toContain("<subagents>")
})

/** A direct child of `parentID`; a `time_busy` with no later `time_idle` marks it running. */
const child = (
  parentID: Session.ID,
  id: string,
  updated: number,
  overrides?: Partial<typeof SessionTable.$inferInsert>,
) =>
  insertSession(Session.ID.make(id), {
    parent_id: parentID,
    agent: Agent.ID.make("explore"),
    title: id,
    time_updated: updated,
    ...overrides,
  })

const subagentsOf = (sessionID: Session.ID) =>
  SessionStore.Service.use((store) => store.context(sessionID)).pipe(
    Effect.map(([checkpoint]) => checkpoint?.metadata?.subagents),
  )

/** Keeps a background shell job running in `sessionID` until the test ends. */
const runningShell = (sessionID: Session.ID, shellID: string, command = `run ${shellID}`) =>
  runningJob(shellID, { kind: "shell", sessionID, shellID, command })

/** Keeps a background subagent job for `childSessionID` running until the test ends. */
const runningSubagent = (parentSessionID: Session.ID, childSessionID: Session.ID) =>
  runningJob(childSessionID, {
    kind: "subagent",
    parentSessionID,
    childSessionID,
    agent: "explore",
    description: "Run",
  })

const runningJob = (id: string, recovery: Job.Recovery) =>
  Effect.gen(function* () {
    const jobs = yield* Job.Service
    const release = yield* Deferred.make<void>()
    yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
    yield* jobs.start({
      id,
      type: recovery.kind,
      background: true,
      recovery,
      run: Deferred.await(release).pipe(Effect.as("")),
    })
  })

it.effect("compaction lists no subagents while the compaction_jobs flag is off", () =>
  Effect.gen(function* () {
    const parent = yield* insertSession(Session.ID.make("ses_subagents_off"))
    yield* child(parent.id, "ses_subagents_off_child", 100)
    const messages = [textUser("Question")]
    yield* storeMessages(parent.id, messages)
    expect(yield* compactManually(parent, messages)).toEqual({ status: "completed" })
    expect(yield* subagentsOf(parent.id)).toBeUndefined()
  }),
)

flagged.effect("compaction lists running children first, then the newest idle direct children", () =>
  Effect.gen(function* () {
    const parent = yield* insertSession(Session.ID.make("ses_subagents"))
    yield* child(parent.id, "ses_sub_running", 1, { time_busy: 1 })
    const idle = Array.from(
      { length: SessionCompactionSubagents.MAX_IDLE + 1 },
      (_, index) => `ses_sub_idle_${index + 10}`,
    )
    yield* Effect.forEach(idle, (id, index) => child(parent.id, id, 10 + index))
    yield* child(parent.id, "ses_sub_archived", 100, { time_archived: 100 })
    yield* child(Session.ID.make("ses_sub_idle_10"), "ses_sub_grandchild", 100)
    const messages = [textUser("Question")]
    yield* storeMessages(parent.id, messages)
    expect(yield* compactManually(parent, messages)).toEqual({ status: "completed" })

    expect(yield* subagentsOf(parent.id)).toMatchObject([
      { id: "ses_sub_running", status: "running" },
      ...idle
        .slice(1)
        .toReversed()
        .map((id) => ({ id, status: "idle" })),
    ])
  }),
)

flagged.effect("compaction lists at most MAX subagents, even when more are running", () =>
  Effect.gen(function* () {
    const parent = yield* insertSession(Session.ID.make("ses_subagents_cap"))
    yield* Effect.forEach(Array.from({ length: SessionCompactionSubagents.MAX + 1 }), (_, index) =>
      child(parent.id, `ses_sub_cap_${index}`, index, { time_busy: index }),
    )
    const messages = [textUser("Question")]
    yield* storeMessages(parent.id, messages)
    expect(yield* compactManually(parent, messages)).toEqual({ status: "completed" })
    expect(yield* subagentsOf(parent.id)).toHaveLength(SessionCompactionSubagents.MAX)
  }),
)

flagged.effect(
  "compaction lists the session's own running background jobs, and counts a subagent with its own as running",
  () =>
    Effect.gen(function* () {
      const parent = yield* insertSession(Session.ID.make("ses_background"))
      yield* child(parent.id, "ses_background_child", 100)
      yield* runningShell(parent.id, "sh_background_parent")
      yield* runningShell(Session.ID.make("ses_background_child"), "sh_background_child")
      const messages = [textUser("Question")]
      yield* storeMessages(parent.id, messages)
      expect(yield* compactManually(parent, messages)).toEqual({ status: "completed" })
      const [checkpoint] = yield* SessionStore.Service.use((store) => store.context(parent.id))
      expect(checkpoint?.metadata?.background).toEqual([
        { kind: "shell", sessionID: parent.id, shellID: "sh_background_parent", command: "run sh_background_parent" },
      ])
      expect(checkpoint?.metadata?.subagents).toMatchObject([{ id: "ses_background_child", status: "running" }])
    }),
)

flagged.effect("compaction lists an automation run's child only while the parent continues it as a subagent", () =>
  Effect.gen(function* () {
    const parent = yield* insertSession(Session.ID.make("ses_subagents_automation"))
    yield* child(parent.id, "ses_sub_real", 1)
    // Newer than the real subagent, so without the filter they would fill every idle slot.
    yield* Effect.forEach(Array.from({ length: SessionCompactionSubagents.MAX_IDLE }), (_, index) =>
      child(parent.id, `ses_aut_idle_${index}`, 10 + index),
    )
    yield* child(parent.id, "ses_aut_shell_1", 100)
    yield* runningShell(Session.ID.make("ses_aut_shell_1"), "sh_automation")
    yield* child(parent.id, "ses_aut_continued_1", 100)
    yield* runningSubagent(parent.id, Session.ID.make("ses_aut_continued_1"))
    const messages = [textUser("Question")]
    yield* storeMessages(parent.id, messages)
    expect(yield* compactManually(parent, messages)).toEqual({ status: "completed" })
    expect(yield* subagentsOf(parent.id)).toMatchObject([
      { id: "ses_aut_continued_1", status: "running" },
      { id: "ses_sub_real", status: "idle" },
    ])
  }),
)

flagged.effect("compaction lists a Code Mode agent() child only while the parent continues it as a subagent", () =>
  Effect.gen(function* () {
    const parent = yield* insertSession(Session.ID.make("ses_subagents_codemode"))
    yield* child(parent.id, "ses_sub_real_cm", 1)
    const marker = (id: string) => ({ [CodeModeAgents.METADATA_KEY]: { childID: id, structured: false } })
    yield* Effect.forEach(Array.from({ length: SessionCompactionSubagents.MAX_IDLE }), (_, index) => {
      const id = `ses_cm_idle_${index}`
      return child(parent.id, id, 10 + index, { metadata: marker(id) })
    })
    yield* child(parent.id, "ses_cm_continued_1", 100, { metadata: marker("ses_cm_continued_1") })
    yield* runningSubagent(parent.id, Session.ID.make("ses_cm_continued_1"))
    const messages = [textUser("Question")]
    yield* storeMessages(parent.id, messages)
    expect(yield* compactManually(parent, messages)).toEqual({ status: "completed" })
    expect(yield* subagentsOf(parent.id)).toMatchObject([
      { id: "ses_cm_continued_1", status: "running" },
      { id: "ses_sub_real_cm", status: "idle" },
    ])
  }),
)

flagged.effect("compaction cuts a long background shell command", () =>
  Effect.gen(function* () {
    const parent = yield* insertSession(Session.ID.make("ses_background_long"))
    yield* runningShell(parent.id, "sh_long", `python - <<'EOF'\n${"print(1)\n".repeat(500)}EOF`)
    const messages = [textUser("Question")]
    yield* storeMessages(parent.id, messages)
    expect(yield* compactManually(parent, messages)).toEqual({ status: "completed" })
    const [checkpoint] = yield* SessionStore.Service.use((store) => store.context(parent.id))
    // Whitespace collapses to single spaces, then the command is cut to MAX_COMMAND_CHARS with an ellipsis.
    const command = `python - <<'EOF'${" print(1)".repeat(20)} pr…`
    expect(Array.from(command)).toHaveLength(SessionCompactionBackground.MAX_COMMAND_CHARS)
    expect(checkpoint?.metadata?.background).toEqual([
      { kind: "shell", sessionID: parent.id, shellID: "sh_long", command },
    ])
  }),
)

flagged.effect("a swapped-in background summary lists subagents started after it was written", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    const parent = yield* insertSession(Session.ID.make("ses_subagents_precompute"))
    const history = precomputeHistory()
    yield* storeMessages(parent.id, history.due)
    yield* compaction.precompute(Effect.succeed(loaded(parent, history.near)))
    yield* child(parent.id, "ses_sub_late", 100)
    expect(yield* compaction.compact({ reason: "auto", context: loaded(parent, history.due) })).toEqual({
      status: "completed",
    })
    expect(requests).toHaveLength(1)
    expect(yield* subagentsOf(parent.id)).toMatchObject([{ id: "ses_sub_late" }])
  }),
)

flagged.effect("a fork drops the subagents and background jobs its parent's checkpoint listed", () =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const parent = yield* insertSession(Session.ID.make("ses_subagents_fork_parent"))
    yield* child(parent.id, "ses_sub_fork_child", 100)
    yield* runningShell(parent.id, "sh_fork_parent")
    const messages = [textUser("Earlier question"), textUser("Kept question")]
    yield* storeMessages(parent.id, messages)
    expect(yield* compactManually(parent, messages)).toEqual({ status: "completed" })
    const [checkpoint] = yield* SessionStore.Service.use((store) => store.context(parent.id))
    expect(Object.keys(checkpoint?.metadata ?? {})).toEqual(expect.arrayContaining(["subagents", "background"]))

    const forkID = Session.ID.make("ses_subagents_fork")
    yield* bus.publish(SessionEvent.Forked, {
      sessionID: forkID,
      parentID: parent.id,
      boundary: { type: "through", messageID: checkpoint.id },
    })
    const [forked] = yield* SessionStore.Service.use((store) => store.context(forkID))
    expect(forked).toMatchObject({ type: "compaction", metadata: { recent: "[User]: Kept question" } })
    expect(forked?.metadata).not.toHaveProperty("subagents")
    expect(forked?.metadata).not.toHaveProperty("background")
  }),
)
