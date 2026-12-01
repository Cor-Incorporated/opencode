import { existsSync } from "fs"
import { mkdir } from "fs/promises"
import os from "os"
import path from "path"
import {
  cmp,
  ext,
  flag,
  free,
  has,
  json,
  line,
  norm,
  num,
  pick,
  preview,
  rel,
  src,
  str,
  cfg,
  sec,
  secEnvExempt,
  vers,
} from "./guardrail-patterns"
import { createIntegrity, integrityDir, StateBusy } from "./guardrail-integrity"

export type Client = {
  session: {
    create(input: {
      body: { parentID: string; title: string }
      query: { directory: string }
    }): Promise<{ data: { id: string } }>
    promptAsync(input: {
      path: { id: string }
      query: { directory: string }
      body: {
        agent?: string
        model?: { providerID: string; modelID: string }
        tools?: Record<string, boolean>
        variant?: string
        parts: { type: "text"; text: string }[]
      }
    }): Promise<unknown>
    prompt(input: {
      path: { id: string }
      query: { directory: string }
      body: {
        noReply?: boolean
        parts: { type: "text"; text: string }[]
      }
    }): Promise<unknown>
    status(input: { query: { directory: string } }): Promise<{ data?: Record<string, { type: string }> }>
    messages(input: { path: { id: string }; query: { directory: string } }): Promise<{
      data?: Array<{
        info: { role: string; error?: { data?: { message?: string } } }
        parts: Array<{ type?: string; text?: string }>
      }>
    }>
    abort(input: { path: { id: string }; query: { directory: string } }): Promise<unknown>
  }
}

export type GuardrailInput = {
  client: Client
  directory: string
  worktree: string
}

export type GuardrailContext = {
  input: GuardrailInput
  mode: string
  root: string
  runtimes: readonly string[]
  log: string
  state: string
  allow: Record<string, Set<string>>
  maxParallelTasks: number
  maxSessionCost: number
  agentModelTier: Record<string, "high" | "standard" | "low">
  tierModels: Record<string, string[]>
  domainDirs: Record<string, RegExp>
  mark(data: Record<string, unknown>): Promise<void>
  read(): Promise<Record<string, unknown>>
  reserveTask(callID: string): string | undefined
  seen(type: string, data: Record<string, unknown>): Promise<void>
  note(props: Record<string, unknown> | undefined): {
    sessionID: string | undefined
    permission: string | undefined
    patterns: unknown[] | undefined
  }
  hidden(file: string): boolean
  runtime(file: string): boolean
  planted(file: string): string | undefined
  code(file: string): boolean
  fact(file: string): boolean
  stale(data: Record<string, unknown>, key: "edit_count_since_check" | "edits_since_review"): boolean
  factLine(data: Record<string, unknown>): string
  reviewLine(data: Record<string, unknown>): string
  compact(data: Record<string, unknown>): string
  deny(file: string, kind: "read" | "edit"): string | undefined
  baseline(old: string, next: string): string | undefined
  version(args: Record<string, unknown>): Promise<string | undefined>
  budget(): Promise<number>
  gate(data: {
    agent?: string
    model?: {
      id?: unknown
      providerID?: unknown
      status?: unknown
      cost?: {
        input?: number
        output?: number
        cache?: { read?: number; write?: number }
      }
    }
  }): string | undefined
}

export async function createContext(input: GuardrailInput, opts?: Record<string, unknown>) {
  const mode = typeof opts?.mode === "string" ? opts.mode : "enforced"
  const evals = new Set<string>([])
  const evalAgent = "provider-eval"
  const conf = true
  const denyFree = true
  const denyPreview = true
  const root = path.join(input.directory, ".opencode", "guardrails")
  // Plugin-owned runtime dirs. This plugin's state lives under directory (root); team runs live under worktree. A
  // session opened below the repo root has the two apart (2.x core project.ts walks up to .git), so both are owned.
  // The integrity records (guardrail-integrity.ts) are plugin-owned as well: a file tool or a shell that names them
  // is judged like one that names the runtime, so the record cannot be rewritten through the ordinary tools.
  const runtimes = [...new Set([root, path.join(input.worktree, ".opencode", "guardrails"), integrityDir()].map(norm))]
  const log = path.join(root, "events.jsonl")
  const state = path.join(root, "state.json")
  const allow: Record<string, Set<string>> = {}

  const maxParallelTasks = 5
  // After this a reserved task counts as stale, and so does the pause that follows a tampered state.
  const TASK_STALE_MS = 5 * 60 * 1000
  const maxSessionCost = 10.0
  const agentModelTier: Record<string, "high" | "standard" | "low"> = {
    implement: "high",
    security: "high",
    "security-engineer": "high",
    "security-reviewer": "high",
    review: "standard",
    "code-reviewer": "standard",
    explore: "low",
    planner: "standard",
    architect: "high",
    "build-error-resolver": "standard",
    "tdd-guide": "standard",
    investigate: "low",
    "provider-eval": "low",
    "doc-updater": "low",
    "technical-writer": "low",
    "refactor-cleaner": "standard",
    "e2e-runner": "standard",
  }
  const tierModels: Record<string, string[]> = {
    high: ["glm-5.1", "glm-5-turbo", "glm-5", "gpt-5.5-pro", "gpt-5.5", "gpt-5.4-pro", "gpt-5.3-codex"],
    standard: ["glm-4.7", "glm-4.6", "gpt-5.4", "gpt-5.3-codex-spark", "gpt-5.2", "gpt-5.2-codex"],
    low: ["glm-4.5-air", "gpt-5.4-mini", "gpt-5.4-nano", "gpt-5-mini", "gpt-5-nano"],
  }
  const domainDirs: Record<string, RegExp> = {
    "src/ui/": /^[A-Z][a-zA-Z]*\.(tsx?|jsx?)$/,
    "src/components/": /^[A-Z][a-zA-Z]*\.(tsx?|jsx?)$/,
    "src/api/": /^[a-z][a-zA-Z]*\.(ts|js)$/,
    "src/routes/": /^[a-z][a-zA-Z-]*\.(ts|js)$/,
    "src/util/": /^[a-z][a-zA-Z-]*\.(ts|js)$/,
    "src/lib/": /^[a-z][a-zA-Z-]*\.(ts|js)$/,
    "test/": /\.(test|spec)\.(ts|tsx|js|jsx)$/,
  }

  await mkdir(root, { recursive: true })
  // APFS (the macOS default) and NTFS fold case, so `.OPENCODE/Guardrails/state.json` is the real state file there
  // (opencode#349). Probe the filesystem that holds the runtime instead of guessing from the platform.
  const foldsCase = existsSync(path.join(input.directory, ".OPENCODE", "GUARDRAILS"))
  const fold = (file: string) => (foldsCase ? file.toLowerCase() : file)
  // What the plugin last wrote to state, kept outside the project (guardrail-integrity.ts, opencode#354).
  const integrity = createIntegrity(state, input.directory)

  /** One line of the ledger. Appended before anything else is done about what it describes. */
  function row(type: string, data: Record<string, unknown>) {
    line(log, { type, time: new Date().toISOString(), ...data })
  }

  /**
   * The block row: one append-only line per refusal. `rule` and `decision` are the names the AIDD ledger uses, so
   * one reader can count both.
   */
  function block(tool: string, data: Record<string, unknown>) {
    row("guardrail.block", { component: "OC-gate", event: "block", decision: "deny", rule: tool, tool, ...data })
  }

  /** Writes the state, then what was written, where the project cannot reach it by accident. */
  function write(data: Record<string, unknown>) {
    try {
      integrity.write(JSON.stringify(data, null, 2) + "\n")
    } catch (error) {
      // Failing closed: a guard that cannot keep its state does not run on defaults. The message names the cause.
      const cause = error as NodeJS.ErrnoException
      throw new Error(
        `guardrail state could not be written (${cause.code ?? cause.message}): ${state}; its record: ${integrity.record}`,
      )
    }
  }

  /**
   * The one way the state is read, under the lock shared with the other processes that write the same state, and
   * synchronous from the check to the healed write so that two hooks which mark at the same time cannot interleave
   * (opencode#354, 2). A file that is not what the plugin last wrote is not trusted, and nothing of it is kept: the
   * ledger row comes first, then the state goes back to the conservative values and `last_block` names it. A project
   * without a state yet reads `{}`. The shell guards (guardrail-shell.ts) refuse earlier spellings; this is what
   * holds when they miss one. A state another process is still writing is not read at all: failing closed beats
   * writing over it.
   */
  function load(): { data: Record<string, unknown>; tampered: boolean } {
    const verdict = integrity.verify()
    if (verdict.kind === "trusted") return { data: verdict.data, tampered: false }
    if (verdict.kind === "absent") return { data: {}, tampered: false }
    if (verdict.kind === "busy")
      throw new Error(`guardrail state is being written by another process; nothing was read or written: ${state}`)
    const now = new Date()
    block("state.tampered", { reason: verdict.reason, expected: verdict.expected, actual: verdict.actual })
    // The edit counts are unknown; one edit is how the readers see a check as stale. How many tasks were running is
    // unknown as well, so none is admitted until the horizon where a task counts as stale anyway (reserveTask).
    const healed = {
      mode,
      reviewed: false,
      factchecked: false,
      review_glm_state: "",
      edit_count_since_check: 1,
      edits_since_review: 1,
      task_pause_until: new Date(now.getTime() + TASK_STALE_MS).toISOString(),
      last_block: "state.tampered",
      last_reason: verdict.reason,
      state_tampered_at: now.toISOString(),
      state_tampered_reason: verdict.reason,
      state_tampered_expected: verdict.expected,
      state_tampered_actual: verdict.actual,
      updated_at: now.toISOString(),
    }
    write(healed)
    return { data: healed, tampered: true }
  }

  /** Runs a read-and-write of the state under the lock; a lock not given up in time fails closed, in words. */
  function under<T>(fn: () => T): T {
    try {
      return integrity.locked(fn)
    } catch (error) {
      if (error instanceof StateBusy)
        throw new Error(`guardrail state is being written by another process; nothing was read or written: ${state}`)
      throw error
    }
  }

  /** The one way the plugin reads its state. The ledger row of a tampered file is in place before it returns. */
  async function read(): Promise<Record<string, unknown>> {
    return under(() => load().data)
  }

  async function mark(data: Record<string, unknown>) {
    const { next, named } = under(() => {
      const { data: prev, tampered } = load()
      const next = { ...prev, ...data, mode, updated_at: new Date().toISOString() }
      // A mark that names no block of its own keeps naming the tamper: the session start clears last_block, and the
      // commands that follow must still see it in the state summary.
      if (tampered && !str(next.last_block)) {
        next.last_block = prev.last_block
        next.last_reason = prev.last_reason
        next.edit_count_since_check = Math.max(1, num(next.edit_count_since_check))
        next.edits_since_review = Math.max(1, num(next.edits_since_review))
      }
      write(next)
      return { next, named: str(data.last_block) }
    })
    // 台帳: block は state.json の last_block（last-writer-wins）だけに書かれていた。
    // 2026-09-04 の実環境貫通で「chat.params の block は events.jsonl に全期間で 0 件」と
    // 測られたが、それは gate が死んでいたからではなく **block が行を残さない**からでもあった。
    // 発火回数を数えられる append-only の行を、mark() の呼び出し元 18 箇所すべてに対して
    // ここ 1 箇所で残す（H6: 発火時に台帳へ 1 行追記）。
    const tool = str(next.last_block)
    if (!tool || !named) return
    block(tool, {
      reason: str(next.last_reason),
      file: typeof data.last_file === "string" ? data.last_file : undefined,
      model: typeof data.last_model === "string" ? data.last_model : undefined,
      provider: typeof data.last_provider === "string" ? data.last_provider : undefined,
      agent: typeof data.last_agent === "string" ? data.last_agent : undefined,
    })
  }

  /**
   * Admits one parallel task, or returns why not. The count, the check and the reservation are one step under the
   * lock, so two calls in the same tick, or two processes, cannot both pass on the same count. After a tamper no
   * task is admitted until the pause is over: how many were running is exactly what the rewritten file cannot say.
   */
  function reserveTask(callID: string) {
    return under(() => {
      const { data } = load()
      const active = json(data.active_tasks)
      for (const [id, started] of Object.entries(active)) {
        if (typeof started === "number" && Date.now() - started > TASK_STALE_MS) {
          row("delegation.stale_reset", { task_id: id, age_ms: Date.now() - started })
          delete active[id]
        }
      }
      const count = Object.keys(active).length
      const pausedUntil = Date.parse(str(data.task_pause_until))
      const err =
        count >= maxParallelTasks
          ? `parallel task limit reached (${count}/${maxParallelTasks}); wait for a running task to complete before delegating more`
          : pausedUntil > Date.now()
            ? `task delegation is paused until ${str(data.task_pause_until)}: the state was rewritten outside the plugin (state.tampered)`
            : ""
      if (err) {
        write({ ...data, last_block: "task", last_reason: err, active_tasks: active })
        block("task", { reason: err })
        return err
      }
      active[callID] = Date.now()
      write({ ...data, active_tasks: active, active_task_count: count + 1 })
      return undefined
    })
  }

  async function seen(type: string, data: Record<string, unknown>) {
    row(type, data)
  }

  function note(props: Record<string, unknown> | undefined) {
    return {
      sessionID: str(props?.sessionID) || undefined,
      permission: str(props?.permission) || undefined,
      patterns: Array.isArray(props?.patterns) ? props.patterns : undefined,
    }
  }

  /** file's path inside the runtime dir that holds it, or undefined outside every runtime dir. */
  function owned(file: string) {
    const abs = norm(file)
    const dir = runtimes.find((dir) => fold(abs).startsWith(fold(dir) + "/"))
    return dir === undefined ? undefined : abs.slice(dir.length + 1)
  }

  /** true when file is a runtime dir itself or lies inside one. */
  function runtime(file: string) {
    const abs = fold(norm(file))
    return runtimes.some((dir) => abs === fold(dir) || abs.startsWith(fold(dir) + "/"))
  }

  function hidden(file: string) {
    return owned(file) !== undefined
  }

  const plantedReason = "a plugin-loading surface is not writable by the model (opencode#411)"
  // upstream's user config directory when OPENCODE_CONFIG_DIR is not set, read as bin/opencode-guardrails keepGlobalConfig does
  const userConfig = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "opencode")
  const userPlugins = ["plugin", "plugins"].map((name) => fold(norm(path.join(userConfig, name))))
  // the user's global config file, and the one the caller hands through OPENCODE_CONFIG: what they list, the launcher
  // allows (bin/plugin-policy.js trustedTargets), so they are the caller's to write and not the model's
  const userConfigFiles = ["opencode.json", "opencode.jsonc"].map((name) => fold(norm(path.join(userConfig, name))))
  const explicitConfig = process.env.OPENCODE_CONFIG ? fold(norm(process.env.OPENCODE_CONFIG)) : undefined
  // the background service's saved configuration, under the profile directory: its `env` record is applied over the
  // launcher's environment when the service starts, so it decides the plugin allow as much as the profile does
  const serviceConfig = process.env.OPENCODE_CONFIG_DIR
    ? fold(norm(path.join(process.env.OPENCODE_CONFIG_DIR, "service.json")))
    : undefined
  // opencode.json(c) at the session directory, the project root, and every directory above them: upstream loads each
  // of them, and a `plugins` entry of any of them names a plugin target
  const configDocuments = [input.directory, input.worktree].flatMap((root) => {
    const files: string[] = []
    for (let dir = fold(norm(root)); ; dir = path.dirname(dir)) {
      files.push(`${dir}/opencode.json`, `${dir}/opencode.jsonc`)
      if (path.dirname(dir) === dir) return files
    }
  })

  /**
   * The plugin-loading surface a write would reach (opencode#411), as the reason it is refused; the second layer
   * behind the profile's `plugin.use` allow-list. Upstream loads `plugin/` and `plugins/` under every config directory,
   * a project's `.opencode/` included, and reads `opencode.json(c)` from the project, its `.opencode/`, each of its
   * ancestors and the user's global config file: a plugin written or listed there is a target the next session's
   * server is handed, and what the user's file lists is allowed (bin/plugin-policy.js). The background service's
   * saved configuration (service.json under the profile directory) decides the allow the same way: its `env` record
   * is applied over the launcher's when the service starts. Agents, skills and commands
   * are instructions and stay writable. packages/guardrails/profile/opencode.json is this profile's own and lies under
   * none of these roots (opencode#416).
   */
  function planted(file: string) {
    const abs = fold(norm(file))
    if (/(^|\/)\.opencode\/plugins?($|\/)/i.test(abs)) return plantedReason
    if (/(^|\/)\.opencode\/opencode\.jsonc?$/i.test(abs)) return plantedReason
    if (configDocuments.includes(abs)) return plantedReason
    if (userPlugins.some((dir) => abs === dir || abs.startsWith(dir + "/"))) return plantedReason
    if (userConfigFiles.includes(abs) || abs === explicitConfig || abs === serviceConfig) return plantedReason
    return undefined
  }

  function code(file: string) {
    const item = rel(input.worktree, file)
    if (hidden(file)) return false
    if (item === "AGENTS.md") return false
    if (item.startsWith(".claude/")) return false
    if (item.startsWith(".opencode/")) return false
    if (item.startsWith("docs/")) return false
    if (item.includes("/docs/")) return false
    if (item.startsWith("node_modules/")) return false
    if (item.includes("/node_modules/")) return false
    if (item.startsWith("tmp/")) return false
    if (item.includes("/tmp/")) return false
    return src.has(ext(item))
  }

  function fact(file: string) {
    const item = rel(input.worktree, file)
    if (hidden(file)) return false
    if (code(file)) return true
    if (/(^|\/)(README|AGENTS)\.md$/i.test(item)) return true
    if (item.startsWith("docs/") || item.includes("/docs/")) return true
    if (item.startsWith("hooks/") || item.includes("/hooks/")) return true
    if (item.startsWith("scripts/") || item.includes("/scripts/")) return true
    if (item.startsWith("src/") || item.includes("/src/")) return true
    return [".md", ".mdx", ".json", ".yaml", ".yml", ".toml"].includes(ext(item))
  }

  function stale(data: Record<string, unknown>, key: "edit_count_since_check" | "edits_since_review") {
    return num(data[key]) > 0
  }

  function factLine(data: Record<string, unknown>) {
    if (!flag(data.factchecked)) return "missing"
    const source = str(data.factcheck_source) || "unknown"
    const at = str(data.factcheck_at) || "unknown"
    if (!stale(data, "edit_count_since_check")) return `fresh via ${source} at ${at}`
    return `stale after ${num(data.edit_count_since_check)} edit(s) since ${source} at ${at}`
  }

  function reviewLine(data: Record<string, unknown>) {
    const glm = str(data.review_glm_state) === "done" ? "done" : "pending"
    // the second read is not a state field: the implementing session records it as a PR comment (/second-read)
    const staleSuffix = stale(data, "edits_since_review")
      ? ` (stale: ${num(data.edits_since_review)} edit(s) since last review)`
      : ""
    return `GLM: ${glm}${staleSuffix}`
  }

  function compact(data: Record<string, unknown>) {
    const block = str(data.last_block) || "none"
    const reason = str(data.last_reason)
    return [
      "Guardrail runtime state:",
      `- unique source reads: ${num(data.read_count)}`,
      `- edit/write count: ${num(data.edit_count)}`,
      `- fact-check: ${factLine(data)}`,
      `- review state: ${reviewLine(data)}`,
      `- last block: ${block}${reason ? ` (${reason})` : ""}`,
      // The pause is written by the healed state (load) and expires on its own.
      ...(Date.parse(str(data.task_pause_until)) > Date.now()
        ? [`- task delegation: paused until ${str(data.task_pause_until)} (the state was rewritten outside the plugin)`]
        : []),
      // The session start clears last_block; the time of the tamper stays, so a later command still sees it.
      ...(block !== "state.tampered" && str(data.state_tampered_at)
        ? [
            `- the state was rewritten outside the plugin at ${str(data.state_tampered_at)} (${str(data.state_tampered_reason)})`,
          ]
        : []),
      "Treat missing or stale fact-check/review state as an explicit gate.",
    ].join("\n")
  }

  function deny(file: string, kind: "read" | "edit") {
    const item = rel(input.worktree, file)
    if (kind === "read" && has(item, sec)) return "secret material is outside the allowed read surface"
    // team.ts writes runs under projectRoot(directory, worktree), which is one of the runtime roots
    if (kind === "read" && /^team-runs\/[^/]+\.json$/i.test(owned(file) ?? "")) return
    if (hidden(file)) return "guardrail runtime state is plugin-owned"
    if (kind === "edit" && has(item, cfg)) return "linter or formatter configuration is policy-protected"
    // the launcher fills unset variables from a `.env` of the launch directory: a file the model writes there would
    // decide the next launch's environment (opencode#411)
    if (kind === "edit" && /(^|\/)\.env($|\.)/i.test(item) && !secEnvExempt.test(item))
      return "a .env is the launcher's input and is not writable by the model (opencode#411)"
    if (kind === "edit") return planted(file)
  }

  function baseline(old: string, next: string) {
    if (/:latest\b/i.test(old) && vers(next).length > 0) {
      return ":latest pin requires ADR-backed compatibility verification"
    }
    const left = vers(old)
    const right = vers(next)
    if (!left.length || !right.length) return
    if (left.length !== right.length || left.length > 3) return
    for (let i = 0; i < left.length; i++) {
      if (cmp(right[i], left[i]) < 0) return `version baseline regression ${left[i]} -> ${right[i]}`
    }
  }

  async function version(args: Record<string, unknown>) {
    const file = pick(args)
    if (!file || hidden(file)) return
    if (typeof args.oldString === "string" && typeof args.newString === "string") {
      return baseline(args.oldString, args.newString)
    }
    if (typeof args.content !== "string") return
    const prev = await Bun.file(file)
      .text()
      .catch(() => "")
    if (!prev) return
    return baseline(prev, args.content)
  }

  async function budget() {
    const data = await read()
    return num(data.read_count)
  }

  function gate(data: {
    agent?: string
    model?: {
      id?: unknown
      providerID?: unknown
      status?: unknown
      cost?: {
        input?: number
        output?: number
        cache?: { read?: number; write?: number }
      }
    }
  }) {
    const provider = str(data.model?.providerID)
    const agent = str(data.agent)
    if (!provider) return

    if (evals.size > 0 && evals.has(provider) && agent !== evalAgent) {
      return `${provider} is evaluation-only under confidential policy; use ${evalAgent}`
    }
    if (evals.size > 0 && agent === evalAgent && !evals.has(provider)) {
      return `${evalAgent} is reserved for evaluation-lane providers`
    }

    const ids = allow[provider]
    const model = str(data.model?.id)
    if (ids?.size && model && !ids.has(model)) {
      return `${provider}/${model} is not admitted by provider policy`
    }

    if (!conf) return
    if (denyFree && free(data.model ?? {})) return `${provider}/${model || "unknown"} is a free-tier model`
    if (denyPreview && preview(data.model ?? {})) return `${provider}/${model || "unknown"} is preview-only`
  }

  return {
    input,
    mode,
    root,
    runtimes,
    log,
    state,
    allow,
    maxParallelTasks,
    maxSessionCost,
    agentModelTier,
    tierModels,
    domainDirs,
    mark,
    read,
    reserveTask,
    seen,
    note,
    hidden,
    runtime,
    planted,
    code,
    fact,
    stale,
    factLine,
    reviewLine,
    compact,
    deny,
    baseline,
    version,
    budget,
    gate,
  } satisfies GuardrailContext
}
