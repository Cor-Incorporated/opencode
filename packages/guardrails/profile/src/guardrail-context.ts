import { existsSync } from "fs"
import { mkdir } from "fs/promises"
import path from "path"
import {
  cmp,
  ext,
  flag,
  free,
  has,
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
  vers,
} from "./guardrail-patterns"
import { createIntegrity, type Verified } from "./guardrail-integrity"

export type Client = {
  session: {
    create(input: { body: { parentID: string; title: string }; query: { directory: string } }): Promise<{ data: { id: string } }>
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
    messages(input: { path: { id: string }; query: { directory: string } }): Promise<{ data?: Array<{ info: { role: string; error?: { data?: { message?: string } } }; parts: Array<{ type?: string; text?: string }> }> }>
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
  hasCodexMcp: boolean
  maxParallelTasks: number
  maxSessionCost: number
  agentModelTier: Record<string, "high" | "standard" | "low">
  tierModels: Record<string, string[]>
  domainDirs: Record<string, RegExp>
  mark(data: Record<string, unknown>): Promise<void>
  read(): Promise<Record<string, unknown>>
  seen(type: string, data: Record<string, unknown>): Promise<void>
  note(props: Record<string, unknown> | undefined): {
    sessionID: string | undefined
    permission: string | undefined
    patterns: unknown[] | undefined
  }
  hidden(file: string): boolean
  runtime(file: string): boolean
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
  const runtimes = [...new Set([root, path.join(input.worktree, ".opencode", "guardrails")].map(norm))]
  const log = path.join(root, "events.jsonl")
  const state = path.join(root, "state.json")
  const allow: Record<string, Set<string>> = {}

  const maxParallelTasks = 5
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

  /** Writes the state, then what was written, where the project cannot reach it by accident. */
  function write(data: Record<string, unknown>) {
    integrity.write(JSON.stringify(data, null, 2) + "\n")
  }

  /**
   * The one way the state is read, synchronous from the check to the healed write so that two hooks which mark at
   * the same time cannot interleave (opencode#354, 2). A file that is not what the plugin last wrote is not trusted,
   * and nothing of it is kept: the state goes back to the conservative values and `last_block` names it. A project
   * without a state yet reads `{}`. The shell guards (guardrail-shell.ts) refuse earlier spellings; this is what
   * holds when they miss one. `tampered` is what the ledger row is written for afterwards.
   */
  function load(): { data: Record<string, unknown>; tampered?: Extract<Verified, { kind: "tampered" }> } {
    const verdict = integrity.verify()
    if (verdict.kind === "trusted") return { data: verdict.data }
    if (verdict.kind === "absent") return { data: {} }
    const now = new Date().toISOString()
    // The edit counts are unknown; one edit is how the readers see a check as stale.
    const healed = {
      mode,
      reviewed: false,
      factchecked: false,
      review_glm_state: "",
      review_codex_state: "",
      edit_count_since_check: 1,
      edits_since_review: 1,
      last_block: "state.tampered",
      last_reason: verdict.reason,
      state_tampered_at: now,
      state_tampered_expected: verdict.expected,
      state_tampered_actual: verdict.actual,
      updated_at: now,
    }
    write(healed)
    return { data: healed, tampered: verdict }
  }

  /** The block row of a tampered state, with both hashes. */
  const tamperRow = (verdict: Extract<Verified, { kind: "tampered" }>) =>
    block("state.tampered", { reason: verdict.reason, expected: verdict.expected, actual: verdict.actual })

  /** The one way the plugin reads its state. The ledger row of a tampered file is in place before it returns. */
  async function read(): Promise<Record<string, unknown>> {
    const { data, tampered } = load()
    if (tampered) await tamperRow(tampered)
    return data
  }

  async function mark(data: Record<string, unknown>) {
    const { data: prev, tampered } = load()
    write({ ...prev, ...data, mode, updated_at: new Date().toISOString() })
    if (tampered) await tamperRow(tampered)
    // 台帳: block は state.json の last_block（last-writer-wins）だけに書かれていた。
    // 2026-09-04 の実環境貫通で「chat.params の block は events.jsonl に全期間で 0 件」と
    // 測られたが、それは gate が死んでいたからではなく **block が行を残さない**からでもあった。
    // 発火回数を数えられる append-only の行を、mark() の呼び出し元 18 箇所すべてに対して
    // ここ 1 箇所で残す（H6: 発火時に台帳へ 1 行追記）。
    const tool = typeof data.last_block === "string" ? data.last_block : ""
    if (!tool) return
    await block(tool, {
      reason: typeof data.last_reason === "string" ? data.last_reason : "",
      file: typeof data.last_file === "string" ? data.last_file : undefined,
      model: typeof data.last_model === "string" ? data.last_model : undefined,
      provider: typeof data.last_provider === "string" ? data.last_provider : undefined,
      agent: typeof data.last_agent === "string" ? data.last_agent : undefined,
    })
  }

  /**
   * The block row: one append-only line per refusal. `rule` and `decision` are the names the AIDD ledger uses,
   * so one reader can count both. A tampered state leaves the same row with rule `state.tampered` (read).
   */
  async function block(tool: string, data: Record<string, unknown>) {
    await seen("guardrail.block", { component: "OC-gate", event: "block", decision: "deny", rule: tool, tool, ...data })
  }

  async function seen(type: string, data: Record<string, unknown>) {
    await line(log, { type, time: new Date().toISOString(), ...data })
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
    const codex = str(data.review_codex_state) === "done" ? "done" : "pending"
    const staleSuffix = stale(data, "edits_since_review")
      ? ` (stale: ${num(data.edits_since_review)} edit(s) since last review)`
      : ""
    return `GLM: ${glm}, Codex: ${codex}${staleSuffix}`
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
    const prev = await Bun.file(file).text().catch(() => "")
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
    hasCodexMcp: false as boolean,
    maxParallelTasks,
    maxSessionCost,
    agentModelTier,
    tierModels,
    domainDirs,
    mark,
    read,
    seen,
    note,
    hidden,
    runtime,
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
