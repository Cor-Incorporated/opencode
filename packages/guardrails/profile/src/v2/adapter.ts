// 1.x hook object → 2.x plugin context bridge.
//
// guardrail.ts and team.ts are written against the fork's 1.x plugin API: `server(input) → hooks object` whose keys are
// hook names with `(input, output)` mutation signatures. Upstream 2.x (`@opencode/plugin` promise API) replaces that
// with `setup(ctx)` and per-domain registrations. This adapter keeps the two factories untouched and registers their
// hooks on a 2.x ctx:
//
//   1.x hook                              2.x registration                          notes
//   config(cfg)                           called once with the profile opencode.json  (no config hook in 2.x)
//   event({event:{type,properties}})      ctx.event.subscribe() loop                  {type,data} → {type,properties}
//   chat.message(in, {message,parts})     ctx.session.hook("prompt")                  appended parts → prompt.text
//   command.execute.before                ctx.session.hook("prompt")                  2.x expands a command into a plain
//                                                                                     prompt; the profile's command
//                                                                                     templates end with a marker
//                                                                                     `<!-- guardrails:command=NAME -->`
//   tool.execute.before(in, {args})       ctx.tool.hook("execute.before")             2.x names/keys → 1.x, written back
//   tool.execute.after(in, {output,…})    ctx.tool.hook("execute.after")              content/metadata written back
//   shell.env(in, {env})                  ctx.shell.hook("create.before")             keys merged into e.env
//   chat.params(item, params)             ctx.session.hook("context" | "compaction" | "generate" | "title"), and
//                                          ctx.permission.hook("evaluate") for generate_image / generate_video, whose
//                                          model request never reaches the session hooks (MEDIA_TOOLS)
//   experimental.chat.system.transform    ctx.session.hook("context")                 strings → SystemPart {type:"text"}
//   experimental.session.compacting       ctx.session.hook("compaction")              context[] → e.system parts
//   tool: { name: tool({...}) }           ctx.tool.transform(editor.add(...))         JSON-Schema input, defaults filled
//
// Tool vocabulary: 2.x renamed the built-in tools and their argument keys (packages/core/src/v1/config/migrate.ts
// `normalizeAction`: bash→shell, task→subagent, write/patch→edit; file tools take `path`, the subagent tool takes
// `agent`, the shell result carries `metadata.exit`). The 1.x guards compare against the old names, so every tool call
// is translated to the 1.x shape before the hook and back to the 2.x shape after it (`toV1Call` / `toV2Input`).
//
// Paths: a 2.x tool resolves a relative `path`, patch path or shell `workdir` against ctx.location.directory, while
// the 1.x guards (guardrail-patterns norm()/rel()) resolve against process.cwd(). The two differ whenever the server
// was started elsewhere — a team worker moved into its own worktree (team.ts session.create → session.move) keeps
// the server's startup cwd — so the 1.x view carries absolute paths resolved at the location (opencode#345), and a
// path the guard did not rewrite goes back to the 2.x tool exactly as the model wrote it.
//
// Throwing from a 1.x hook keeps its meaning: a thrown Error in execute.before denies the tool call (Tool.Error), in
// the context hook it aborts the model request (the provider gate).
import os from "node:os"
import path from "node:path"
import { paid, paidMedia } from "../guardrail-patterns"
import { createClient, type V1Client } from "./client"
import { EventStore } from "./events"
import { inputSchema, withDefaults, type ToolContext, type ToolDefinition } from "./tool"

export type V1Hooks = Record<string, any>

export type V1Input = { client: V1Client; directory: string; worktree: string }

type Part = { type: "text"; text: string }
const part = (text: string): Part => ({ type: "text", text })

type Ctx = any

/** 2.x tool name → the 1.x name the guards compare against. */
const TOOL_V1: Record<string, string> = { shell: "bash", subagent: "task" }
const TOOL_V2: Record<string, string> = { bash: "shell", task: "subagent" }

/**
 * Where a 2.x tool puts a path argument (core file-access.ts `resolvePath`): `~` / `~/…` under the home directory,
 * anything else resolved against `base` (ctx.location.directory). Without a base the path is kept as given.
 */
export function resolveIn(base: string | undefined, file: string): string {
  if (base === undefined || file === "") return file
  if (file === "~") return os.homedir()
  if (file.startsWith("~/")) return path.join(os.homedir(), file.slice(2))
  return path.resolve(base, file)
}

/**
 * The 1.x view of a 2.x tool call: renamed tool, `filePath` / `subagent_type` keys, a patch as an edit of its first
 * file. With `base` every path (file, patch headers and move destinations, shell workdir) is absolute at that base.
 */
export function toV1Call(tool: string, input: unknown, base?: string): { tool: string; args: Record<string, unknown> } {
  const raw = (input && typeof input === "object" ? input : {}) as Record<string, unknown>
  if (tool === "patch" && typeof raw.patchText === "string") {
    const files = [...new Set(patchTargets(raw.patchText).map((file) => resolveIn(base, file)))]
    return { tool: "edit", args: { ...raw, filePath: files[0] ?? "", content: raw.patchText, patchFiles: files } }
  }
  const args: Record<string, unknown> = { ...raw }
  if (typeof raw.path === "string" && raw.filePath === undefined) args.filePath = resolveIn(base, raw.path)
  if (tool === "shell" && typeof raw.workdir === "string") args.workdir = resolveIn(base, raw.workdir)
  if (tool === "subagent" && typeof raw.agent === "string" && raw.subagent_type === undefined) args.subagent_type = raw.agent
  return { tool: TOOL_V1[tool] ?? tool, args }
}

/** Every path a patch touches: Update/Add/Delete headers and `*** Move to:` destinations, in order, de-duplicated. */
export function patchTargets(patchText: string): string[] {
  const found = [...patchText.matchAll(/^\*\*\* (?:(?:Update|Add|Delete) File|Move to): (.+)$/gm)].map((m) => m[1].trim())
  return [...new Set(found)].filter(Boolean)
}

/**
 * The 1.x calls a 2.x call stands for. A multi-file patch is one 1.x `edit` per touched path (move destinations
 * included), so every path goes through the access guards — judging only the first file let a later protected path
 * through (Codex #343 r3 P1).
 */
export function toV1Calls(tool: string, input: unknown, base?: string): { tool: string; args: Record<string, unknown> }[] {
  const call = toV1Call(tool, input, base)
  const files = Array.isArray(call.args.patchFiles) ? (call.args.patchFiles as string[]) : []
  if (tool !== "patch" || files.length <= 1) return [call]
  return files.map((file) => ({ tool: call.tool, args: { ...call.args, filePath: file } }))
}

/**
 * Write a (possibly mutated) 1.x args object back into the 2.x input shape. A path still equal to its `base`
 * resolution (see `toV1Call`) was not rewritten by a guard and goes back as the model wrote it.
 */
export function toV2Input(tool: string, args: Record<string, unknown>, original: unknown, base?: string): unknown {
  const raw = (original && typeof original === "object" ? original : {}) as Record<string, unknown>
  if (tool === "patch") return raw // the guards only read a patch; its text is never rewritten
  const out: Record<string, unknown> = { ...args }
  if ("filePath" in out && typeof raw.path === "string") {
    if (out.filePath !== raw.path && out.filePath !== resolveIn(base, raw.path)) out.path = out.filePath
    delete out.filePath
  }
  if (tool === "shell" && typeof raw.workdir === "string" && out.workdir === resolveIn(base, raw.workdir)) out.workdir = raw.workdir
  if (tool === "subagent" && "subagent_type" in out) {
    if (out.subagent_type !== raw.agent) out.agent = out.subagent_type
    delete out.subagent_type
  }
  return out
}

/** The catalog model types the media tools pick from. */
const MEDIA_TYPES = ["image", "video"]
/** The cost the gate reads as a free tier (guardrail-patterns free()), handed in for a model the profile does not classify. */
const UNPRICED = { input: 0, output: 0, cache: { read: 0, write: 0 } }

// Core reports [] for a listed model without per-token text prices (#77052). Keep the guard's existing
// denyFree classification for those rows. A missing catalog row still has unknown cost.
export function catalogCost<T>(tiers: readonly T[]) {
  return tiers[0] ?? UNPRICED
}

/** The 1.x hooks that admit a model request: `model.admit` alone, or the whole of `chat.params` on an older factory. */
const ADMITS = ["model.admit", "chat.params"]

/**
 * Tools that send a model request of their own. Core runs them outside the session hooks the gate sits on
 * (Generate.image / Generate.video in packages/core/src/generate.ts), so until 2026-11-28 their models were the only
 * ones an agent could reach without the whitelist.
 *
 * They are gated one step later than the session requests: before the paid call, each tool asks permission for the
 * model it resolved — the one the call named, otherwise the one core picked (a configured default, the session's
 * provider, the newest available) — as `resources: ["providerID/modelID[#variant]"]` (core tool/plugin/
 * image-generate.ts and video-generate.ts), and core lets a plugin deny that evaluation (permission.ts
 * `hooks.trigger("permission", "evaluate")`). So the gate judges exactly the model that will run and substitutes
 * nothing. Tool action → the catalog model type the tool picks from. The names upstream registered before its
 * rename of 2026-11-22 (#65682) ask the same way and are gated too.
 */
export const MEDIA_TOOLS: Record<string, string> = {
  generate_image: "image",
  generate_video: "video",
  experimental_image_generate: "image",
  experimental_video_generate: "video",
  image_generate: "image",
}

export type ModelRef = { providerID: string; id: string; variant?: string }

/**
 * Every `providerID/modelID[#variant]` core writes for a catalog model of a type: the model itself, then one per
 * variant. Both media tools name the variant they resolved (video since upstream 2026-12, video-generate.ts `ref`).
 * A permission request is matched on the whole string against these, which tells a model id that itself contains a
 * `#` from a variant (core's own Model.Ref.parse cannot).
 */
export function modelRefs(
  model: { providerID: string; id: string; variants?: readonly { id: string }[] },
  _type: string,
) {
  const base = `${model.providerID}/${model.id}`
  return [base, ...(model.variants ?? []).map((variant) => `${base}#${variant.id}`)]
}

/** The 1.x `server(input)` argument built from a 2.x ctx; `events` must be fed by `bridge` (shared store). */
export function v1Input(ctx: Ctx, events = new EventStore()): V1Input & { events: EventStore } {
  const directory = String(ctx.location?.directory ?? process.cwd())
  const worktree = String(ctx.location?.project?.directory ?? directory)
  return { client: createClient(ctx, events), directory, worktree, events }
}

function resultText(result: unknown): string {
  if (!result || typeof result !== "object") return ""
  const r = result as { content?: unknown; output?: unknown }
  if (typeof r.content === "string") return r.content
  if (Array.isArray(r.content))
    return r.content
      .map((c) =>
        c && typeof c === "object" && (c as { type?: string }).type === "text"
          ? String((c as { text?: string }).text ?? "")
          : "",
      )
      .filter(Boolean)
      .join("\n")
  return typeof r.output === "string" ? r.output : ""
}

function warn(where: string, error: unknown) {
  process.stderr.write(`[guardrails/v2] ${where}: ${error instanceof Error ? error.message : String(error)}\n`)
}

const COMMANDS = ["implement", "auto", "review", "ship", "handoff"]
const SLASH = new RegExp(`^/(${COMMANDS.join("|")})\\b[ \\t]*([\\s\\S]*)$`)
const MARKER = new RegExp(`<!--\\s*guardrails:command=(${COMMANDS.join("|")})\\s*-->`)

/** Which packaged command produced this prompt: 2.x metadata, the template marker, or a literal slash command. */
function commandOf(e: any): { command: string; args: string } | undefined {
  const text = String(e?.prompt?.text ?? "")
  const meta = e?.metadata?.command ?? e?.prompt?.metadata?.command
  if (typeof meta === "string" && COMMANDS.includes(meta)) return { command: meta, args: "" }
  const marker = MARKER.exec(text)
  if (marker) return { command: marker[1], args: "" }
  const slash = SLASH.exec(text.trimStart())
  if (slash) return { command: slash[1], args: slash[2] ?? "" }
  return undefined
}

const CATALOG_TTL_MS = 60_000

/** Returns the 2.x `Cleanup`: stops the event loop so a plugin reload does not leave an old-generation subscriber. */
export async function bridge(ctx: Ctx, hooks: V1Hooks, opts: { input: V1Input & { events: EventStore }; config?: unknown }): Promise<() => Promise<void>> {
  const { events, directory, worktree } = opts.input

  if (typeof hooks.config === "function" && opts.config && typeof opts.config === "object") {
    await hooks.config(opts.config)
  }

  if (typeof hooks["chat.message"] === "function" || typeof hooks["command.execute.before"] === "function") {
    await ctx.session.hook("prompt", async (e: any) => {
      const sessionID = String(e?.sessionID ?? "")
      if (!e?.prompt || typeof e.prompt.text !== "string") return
      const cmd = commandOf(e)
      if (cmd && typeof hooks["command.execute.before"] === "function") {
        const out = { parts: [{ type: "subtask", prompt: e.prompt.text }] }
        await hooks["command.execute.before"]({ command: cmd.command, sessionID, arguments: cmd.args }, out)
        e.prompt.text = out.parts[0]?.prompt ?? e.prompt.text
      }
      if (typeof hooks["chat.message"] !== "function") return
      const messageID = String(e.messageID ?? "")
      const out = {
        message: { id: messageID, sessionID, role: "user" },
        parts: [{ id: `${messageID}-0`, sessionID, messageID, type: "text", text: e.prompt.text }],
      }
      await hooks["chat.message"]({ sessionID }, out)
      const texts = out.parts.filter((p) => p.type === "text" && p.text).map((p) => p.text)
      if (texts.length) e.prompt.text = texts.join("\n\n")
    })
  }

  if (typeof hooks["tool.execute.before"] === "function") {
    await ctx.tool.hook("execute.before", async (e: any) => {
      const tool = String(e?.tool ?? "")
      const calls = toV1Calls(tool, e?.input, directory)
      let first: Record<string, unknown> | undefined
      for (const call of calls) {
        const out = { args: call.args }
        await hooks["tool.execute.before"]({ tool: call.tool, sessionID: e?.sessionID, callID: e?.id }, out)
        first ??= out.args
      }
      e.input = toV2Input(tool, first ?? {}, e?.input, directory)
    })
  }

  if (typeof hooks["tool.execute.after"] === "function" || typeof hooks["tool.execute.error"] === "function") {
    await ctx.tool.hook("execute.after", async (e: any) => {
      const tool = String(e?.tool ?? "")
      const calls = toV1Calls(tool, e?.input, directory)
      const call = calls[0]
      const ok = e?.status === "completed"
      if (!ok && typeof hooks["tool.execute.error"] === "function") {
        // fork-specific 1.x hook: a failed call reports through status:"error" in 2.x
        await hooks["tool.execute.error"]({ tool: call.tool, sessionID: e?.sessionID, callID: e?.id }, { error: e?.error })
      }
      if (typeof hooks["tool.execute.after"] !== "function") return
      const text = ok ? resultText(e.result) : String(e?.error?.message ?? "")
      const meta: Record<string, unknown> = ok ? { ...(e.result?.metadata ?? {}) } : {}
      if (typeof meta.exit === "number" && meta.exitCode === undefined) meta.exitCode = meta.exit // 1.x shell metadata key
      if (!ok) meta.error = String(e?.error?.message ?? "error") // 1.x: a non-empty string marks a tool error
      const out = { title: ok ? "" : "Error", output: text, metadata: meta }
      await hooks["tool.execute.after"]({ tool: call.tool, sessionID: e?.sessionID, callID: e?.id, args: call.args }, out)
      // the remaining files of a multi-file patch are tracked too (edit counts, SSOT / hygiene advisories)
      for (const more of calls.slice(1))
        await hooks["tool.execute.after"]({ tool: more.tool, sessionID: e?.sessionID, callID: e?.id, args: more.args }, { title: out.title, output: out.output, metadata: { ...out.metadata } })
      if (!ok) return
      const next = { ...(e.result ?? {}) }
      if (out.output !== text) next.content = out.output // e.g. secret redaction of shell output
      next.metadata = { ...(e.result?.metadata ?? {}), ...out.metadata, ...(out.title ? { title: out.title } : {}) }
      e.result = next
    })
  }

  if (typeof hooks["shell.env"] === "function" || typeof hooks["shell.sandbox"] === "function") {
    await ctx.shell.hook("create.before", async (e: any) => {
      const out = { env: {} as Record<string, string>, shell: undefined as string | undefined }
      await hooks["shell.env"]?.({ cwd: e?.cwd }, out)
      Object.assign(e.env, out.env)
      // The macOS seatbelt (opencode#412) swaps `shell` alone for a wrapper whose basename is the real shell's: core
      // still builds that shell's arguments, and its permission scan still reads the untouched `command`. The swap is
      // made for every caller of Shell.create (the tool, the user's `!` commands, session shells) and whatever
      // `target.local` is: a remote target would get a wrapper path it cannot exec, which cannot happen while the
      // launcher keeps the `devices` flag off for guarded sessions (bin/opencode-guardrails keepPathsLocal).
      await hooks["shell.sandbox"]?.({ cwd: e?.cwd, shell: e?.shell }, out)
      if (out.shell !== undefined) e.shell = out.shell
    })
  }

  // 2.x hands the model hooks a Model.Ref ({ id, providerID, variant? }) while the 1.x chat.params gate judged a
  // Model.Info (status + cost: free()/preview()). The catalog snapshot is refreshed from ctx.model.list() after
  // CATALOG_TTL_MS (misses too); a model that is not in the catalog keeps cost undefined — unknown cost is not evidence of a
  // free tier (guardrail-patterns free()).
  //
  // The chat models are one read. The bridge that carries the admission policy also judges the media tools (below),
  // so it reads the image and video models too: core answers the chat models unless types are named.
  const gateMedia = ADMITS.some((hook) => typeof hooks[hook] === "function") && opts.config !== undefined
  const catalog: Record<"chat" | "media", Map<string, any>> = { chat: new Map(), media: new Map() }
  let catalogAt = 0
  // When the media rows were last read. Older than the TTL means the latest read failed, and a mapping
  // may have changed since: the media gate then refuses instead of judging on rows it cannot vouch for.
  let mediaAt = 0
  let refresh: Promise<void> | undefined
  const read = async (kind: keyof typeof catalog): Promise<Map<string, any> | undefined> => {
    try {
      const list = await ctx.model.list(kind === "media" ? { types: MEDIA_TYPES } : undefined)
      if (kind === "media") mediaAt = Date.now()
      return new Map((list?.data ?? []).map((m: any) => [`${m.providerID}/${m.id}`, m]))
    } catch (error) {
      warn(kind === "media" ? "model.list (image, video)" : "model.list", error)
      return undefined // the rows of the last good read stay
    }
  }
  const catalogList = async () => {
    // A caller that arrives during a read waits for it instead of judging on the rows before it. A failed read counts
    // as a read until the TTL has passed, as it did before the kinds were kept apart.
    if (refresh) await refresh
    else if (Date.now() - catalogAt > CATALOG_TTL_MS && typeof ctx.model?.list === "function") {
      catalogAt = Date.now()
      const pending = (async () => {
        const chat = await read("chat")
        if (chat) catalog.chat = chat
        if (!gateMedia) return
        const media = await read("media")
        if (media) catalog.media = media
      })()
      refresh = pending.finally(() => {
        refresh = undefined
      })
      await refresh
    }
    return [...catalog.chat.values(), ...catalog.media.values()]
  }
  const modelInfo = async (providerID: string, id: string) => {
    await catalogList()
    const key = `${providerID}/${id}`
    return catalog.chat.get(key) ?? catalog.media.get(key)
  }
  // The 1.x item for a model request: the Model.Ref a 2.x hook carries, with the status and cost the catalog holds
  // for the model, handed to the 1.x hook that admits it.
  const judged = async (e: any, hook: string) => {
    const ref = e?.model ?? {}
    const id = String(ref.id ?? ref.modelID ?? "")
    const info = await modelInfo(String(ref.providerID ?? ""), id)
    // A cost handed in (the media gate's) wins over the catalog row's.
    const cost = e?.cost !== undefined ? e.cost : Array.isArray(info?.cost) ? catalogCost(info.cost) : info?.cost
    await hooks[hook](
      {
        sessionID: e?.sessionID,
        agent: e?.agent,
        model: {
          id,
          providerID: ref.providerID,
          variant: ref.variant,
          status: info?.status ?? "active",
          cost: cost ? { input: cost.input, output: cost.output, cache: { read: cost.cache?.read, write: cost.cache?.write } } : undefined,
        },
        provider: { id: ref.providerID },
        // team.ts recordModel reads item.message.model.variant (Codex #343 r3 P2)
        message: { model: { providerID: ref.providerID, modelID: id, variant: ref.variant }, variant: ref.variant },
      },
      e.options ?? (e.options = {}),
    )
  }
  const gate = (e: any) => judged(e, "chat.params")

  if (typeof hooks["chat.params"] === "function" || typeof hooks["experimental.chat.system.transform"] === "function") {
    await ctx.session.hook("context", async (e: any) => {
      if (typeof hooks["chat.params"] === "function") await gate(e)
      if (typeof hooks["experimental.chat.system.transform"] !== "function") return
      const system: Array<{ type?: string; text?: string }> = Array.isArray(e?.system) ? e.system : (e.system = [])
      const original = system.map((p) => String(p?.text ?? ""))
      const out = { system: original.slice() }
      await hooks["experimental.chat.system.transform"]({ sessionID: e?.sessionID }, out)
      // keep the original SystemParts (they may carry provider options); map unshift/push positions of new strings
      const first = original.length ? out.system.indexOf(original[0]) : out.system.length
      const head = out.system.slice(0, Math.max(first, 0)).filter((s) => !original.includes(s))
      const tail = out.system.slice(Math.max(first, 0)).filter((s) => !original.includes(s))
      system.unshift(...head.map(part))
      system.push(...tail.map(part))
    })
  }

  if (typeof hooks["chat.params"] === "function") {
    // the 1.x gate ran on every model request; auxiliary 2.x requests have their own hooks
    for (const name of ["generate", "title"]) await ctx.session.hook(name, gate)
  }

  // The media tools are judged on the permission evaluation core makes for the model they resolved (MEDIA_TOOLS).
  // Only the bridge that carries the admission policy does it: team's chat.params is bridged the same way and
  // records the model it is shown as the session's lane for its workers, so it must never be shown a media model.
  if (gateMedia) {
    if (typeof ctx.permission?.hook !== "function") {
      warn("permission.hook", "not offered by this CLI: generate_image, generate_video and opencode_api are not gated")
    } else {
      // What a media tool asks permission for, as core writes it: `providerID/modelID[#variant]` of the model it
      // resolved. The catalog rows of the type the tool picks from are matched on the whole string, and a request
      // that is not exactly one model is refused rather than guessed.
      const named = async (e: any): Promise<{ model?: ModelRef; reason?: string }> => {
        const resource = String(e?.resources?.[0] ?? "")
        // An automation asks whether a tool may be used at all with the pattern `*` (core automation/code.ts
        // `authorize`); that names no model and is left as computed. Any other resource names one.
        if (resource === "*") return {}
        // Only the type the tool picks from: the same spelling can be an image variant and a video model.
        const type = MEDIA_TOOLS[String(e?.action ?? "")]
        const asked = `${e.action} asks for "${resource}"`
        const rows = await catalogList()
        if (Date.now() - mediaAt > CATALOG_TTL_MS)
          return {
            reason: `${asked}, and the model catalog could not be refreshed, so provider policy cannot tell which model would run`,
          }
        const hits = rows.filter((model: any) => model.type === type && modelRefs(model, type).includes(resource))
        if (hits.length !== 1)
          return {
            reason: `${asked}, which the model catalog does not list as one ${type} model, so provider policy cannot tell which model would run`,
          }
        const [model] = hits
        const listed = `${model.providerID}/${model.id}`
        // The model the provider is given can differ from the public id through configuration: `modelID`, or a model
        // name placed later in the request (`body.model`, or `settings.model`, which reaches the request as a provider
        // option). The overlays compose the way core composes them (model-resolver.ts `withVariant` and `prepare`):
        // a selected variant's over the model's, the model's options over the provider's; `#default` selects no
        // variant. Any name but the public id is refused: the gate admits the model as the catalog lists it.
        const selected = resource.slice(listed.length).replace(/^#/, "")
        const variant =
          selected && selected !== "default" ? (model.variants ?? []).find((item: any) => item.id === selected) : undefined
        // A provider whose settings cannot be read could carry a model name in them: refuse rather than judge without.
        let provider: any
        try {
          provider = await ctx.provider?.get?.({ providerID: model.providerID })
        } catch {
          return {
            reason: `${asked}, and the settings of provider ${model.providerID} could not be read, so provider policy cannot tell which model would run`,
          }
        }
        // The 2.x call answers `{ location, data }`.
        const providerSettings = (provider?.data ?? provider)?.settings
        // Settings merge variant over model over provider (model-resolver.ts `prepare`). The provider package then
        // spreads them into the request's native options with `native` over the earlier `providerOptions` over the
        // flat keys, and into the body with `body` over `extraBody` (ai/src/provider.ts, model-resolver.ts
        // `loadCatalogPackage`); the media protocols merge both after the model id (openai-images.ts,
        // openrouter-video.ts). A model name in any of those channels is a name the provider would be sent.
        const layers = [variant?.settings, model.settings, providerSettings]
        const pick = (...path: string[]) =>
          layers
            .map((layer: any) => path.reduce((value: any, key) => (value && typeof value === "object" ? value[key] : undefined), layer))
            .find((value: unknown) => value !== undefined)
        const sent = [
          model.modelID,
          variant?.body?.model ?? model.body?.model ?? pick("extraBody", "model"),
          pick("native", "model") ?? pick("providerOptions", "model") ?? pick("model"),
        ].filter((value: unknown) => typeof value === "string")
        const other = sent.find((value: string) => value !== model.id)
        if (other !== undefined)
          return {
            reason: `${listed} is mapped to "${other}" by configuration, so provider policy cannot tell which model the provider would run`,
          }
        return { model: { providerID: model.providerID, id: model.id, ...(variant ? { variant: selected } : {}) } }
      }
      const admitHook = () => ADMITS.find((hook) => typeof hooks[hook] === "function")!
      // Why the 1.x gate refuses the model, or nothing. "model.admit" judges without counting a request that is not
      // made yet (the user may decline the permission, or a later check stop the call).
      const refused = async (e: any, model: ModelRef) => {
        try {
          // Billed or free is the profile's classification (`paid`, `paidMedia`), not the catalog row's cost: a
          // provider's model config can set `cost` on a row. A model neither lists is handed to the gate as cost 0.
          const classified = paid[model.providerID]?.has(model.id) || paidMedia[model.providerID]?.has(model.id)
          await judged({ sessionID: e?.sessionID, agent: e?.agent, model, cost: classified ? undefined : UNPRICED }, admitHook())
        } catch (error) {
          return error instanceof Error ? error.message : String(error)
        }
      }
      // A request that matched no single model is refused through the 1.x `model.refuse` where there is one, so that
      // it leaves the same ledger row as a gate refusal.
      const unmatched = async (e: any, reason: string) => {
        const resource = String(e?.resources?.[0] ?? "")
        const slash = resource.indexOf("/")
        const spell = slash > 0
          ? { providerID: resource.slice(0, slash), id: resource.slice(slash + 1) }
          : { providerID: "", id: resource }
        try {
          await hooks["model.refuse"]?.(
            { sessionID: e?.sessionID, agent: e?.agent, model: spell },
            reason,
            "permission.evaluate",
          )
        } catch (error) {
          return error instanceof Error ? error.message : String(error)
        }
        return `Guardrail policy blocked this action: ${reason}`
      }
      await ctx.permission.hook("evaluate", async (e: any) => {
        // Code Mode now checks this permission instead of a feature flag. A later project rule can override
        // the profile's deny. Keep the request out of the API and its URL and body out of the ledger.
        if (e?.action === "opencode_api") {
          e.effect = "deny"
          e.message = await unmatched(
            { sessionID: e.sessionID, agent: e.agent },
            "opencode_api is disabled in guarded sessions",
          )
          return
        }
        if (!Object.hasOwn(MEDIA_TOOLS, String(e?.action ?? ""))) return
        const { model, reason } = await named(e)
        const refusal = model
          ? await refused(e, model)
          : reason === undefined
            ? undefined
            : await unmatched(e, reason)
        if (refusal === undefined) return
        e.effect = "deny"
        e.message = refusal // core hands the reason to the model as the error of the call
      })
    }
  }

  if (typeof hooks["experimental.session.compacting"] === "function" || typeof hooks["chat.params"] === "function") {
    await ctx.session.hook("compaction", async (e: any) => {
      if (typeof hooks["chat.params"] === "function") await gate(e)
      if (typeof hooks["experimental.session.compacting"] !== "function") return
      const out = { context: [] as string[], prompt: undefined as string | undefined }
      await hooks["experimental.session.compacting"]({ sessionID: e?.sessionID }, out)
      if (!Array.isArray(e.system)) e.system = []
      e.system.push(...out.context.map(part))
    })
  }

  const tools = hooks.tool && typeof hooks.tool === "object" ? (hooks.tool as Record<string, ToolDefinition>) : undefined
  if (tools && Object.keys(tools).length) {
    await ctx.tool.transform((editor: any) => {
      for (const [name, def] of Object.entries(tools)) {
        editor.add({
          name,
          description: def.description,
          input: inputSchema(def.args),
          execute: async (input: unknown, tctx: any) => {
            const context: ToolContext = {
              sessionID: String(tctx?.sessionID ?? ""),
              messageID: String(tctx?.messageID ?? ""),
              agent: String(tctx?.agent ?? ""),
              directory,
              worktree,
              abort: tctx?.signal ?? new AbortController().signal,
              metadata: (m) => {
                const update = { ...(m.metadata ?? {}), ...(m.title ? { title: m.title } : {}) }
                void Promise.resolve(tctx?.progress?.(update)).catch((error) => warn(`${name}.progress`, error))
              },
              // 1.x ask() opened a permission prompt; the 2.x tool context has no equivalent and team.ts never calls it
              ask: async () => {},
              permission: undefined,
            }
            const r = await def.execute(withDefaults(def.args, input) as never, context)
            if (typeof r === "string") return { content: r }
            return { content: r.output, metadata: { ...(r.metadata ?? {}), ...(r.title ? { title: r.title } : {}) } }
          },
        })
      }
    })
  }

  // Event loop: feeds the status store (client.session.status) and the 1.x `event` hook. One failing handler must
  // not end the subscription (each event is isolated) and a dropped stream is re-subscribed with backoff.
  let stopped = false
  let iterator: AsyncIterator<unknown> | undefined
  let wake: (() => void) | undefined
  const loop = (async () => {
    for (let attempt = 0; !stopped; attempt++) {
      try {
        const source = ctx.event.subscribe()
        iterator = source[Symbol.asyncIterator]()
        for (;;) {
          const next = await iterator.next()
          if (next.done || stopped) break
          const ev = next.value
          attempt = 0
          events.apply(ev)
        // A catalog change (a provider's models reloaded) ends the cache's life at once: the next request reads
        // again, and the media rows are not judged on until that read has succeeded.
        if ((ev as { type?: string })?.type === "model.updated") catalogAt = mediaAt = 0
          if (typeof hooks.event !== "function") continue
          const e = ev as { type?: string; data?: Record<string, unknown>; properties?: Record<string, unknown> }
          const data = e?.data ?? e?.properties ?? {}
          // 2.x permission.asked carries action/resources; the 1.x handlers read permission/patterns
          const properties = e?.type === "permission.asked" ? { ...data, permission: data.action, patterns: data.resources } : data
          try {
            await hooks.event({ event: { type: e?.type, properties } })
          } catch (error) {
            warn(`event ${e?.type}`, error)
          }
        }
        if (stopped) return
        warn("event stream", "ended; resubscribing")
      } catch (error) {
        if (stopped) return
        warn("event stream", error)
      }
      await new Promise<void>((r) => {
        wake = r
        setTimeout(r, Math.min(30_000, 1_000 * 2 ** Math.min(attempt, 5)))
      })
    }
  })()
  void loop
  return async () => {
    stopped = true
    wake?.()
    // not awaited: return() on an async generator parked in a pending next() settles only at its next yield; the
    // `stopped` flag makes the loop drop whatever arrives and never resubscribe
    void Promise.resolve()
      .then(() => iterator?.return?.())
      .catch(() => undefined)
  }
}
