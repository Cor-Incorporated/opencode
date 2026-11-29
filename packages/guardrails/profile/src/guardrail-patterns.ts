import { appendFileSync } from "fs"
import path from "path"

export const sec = [
  /(^|\/)\.env($|\.)/i,
  /(^|\/).*\.pem$/i,
  /(^|\/).*\.key$/i,
  /(^|\/).*\.p12$/i,
  /(^|\/).*\.pfx$/i,
  /(^|\/).*\.crt$/i,
  /(^|\/).*\.cer$/i,
  /(^|\/).*\.der$/i,
  /(^|\/).*id_rsa.*$/i,
  /(^|\/).*id_ed25519.*$/i,
  /(^|\/).*credentials.*$/i,
]

export const cfg = [
  /(^|\/)eslint\.config\.[^/]+$/i,
  /(^|\/)\.eslintrc(\.[^/]+)?$/i,
  /(^|\/)biome\.json(c)?$/i,
  /(^|\/)prettier\.config\.[^/]+$/i,
  /(^|\/)\.prettierrc(\.[^/]+)?$/i,
]

export const mut = [
  /\brm\s+/i,
  /\bmv\s+/i,
  /\bcp\s+/i,
  /\bchmod\b/i,
  /\bchown\b/i,
  /\btouch\b/i,
  /\btruncate\b/i,
  /\btee\b/i,
  /\bperl\s+-pi\b/i,
  /\s>\s*[\/~$._a-zA-Z]|^>/,
]

export const MUTATING_TOOLS = new Set(["edit", "write", "apply_patch", "multiedit"])

export const src = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".py",
  ".go",
  ".rs",
  ".swift",
  ".kt",
  ".java",
  ".rb",
  ".php",
  ".vue",
  ".svelte",
  ".css",
  ".scss",
  ".sql",
  ".prisma",
  ".graphql",
  ".sh",
])

export const paid: Record<string, Set<string>> = {
  // `zai` (Z.AI platform lane, api.z.ai/api/paas/v4) is deliberately absent:
  // it is not in enabled_providers (Coding Plan accounts have no platform
  // balance, so every model on the lane fails), and a `paid` entry with no
  // whitelist breaks model-whitelist.test.ts's paid-coverage loop.
  "zai-coding-plan": new Set([
    "glm-4.5-air",
    "glm-4.7",
    "glm-5-turbo",
    "glm-5.1",
    "glm-5.2",
    "glm-5.2-highspeed",
    "glm-5.3",
    "glm-5.3-flash",
    "glm-5.3-highspeed",
    "glm-5.4",
    "glm-5v-turbo",
  ]),
  openai: new Set([
    "chat-latest",
    "chatgpt-image-latest",
    "gpt-4",
    "gpt-4-turbo",
    "gpt-4.1",
    "gpt-4.1-fast",
    "gpt-4.1-mini",
    "gpt-4.1-mini-fast",
    "gpt-4.1-nano",
    "gpt-4.1-nano-fast",
    "gpt-4o",
    "gpt-4o-2024-05-13",
    "gpt-4o-2024-05-13-fast",
    "gpt-4o-2024-08-06",
    "gpt-4o-2024-11-20",
    "gpt-4o-fast",
    "gpt-4o-mini",
    "gpt-4o-mini-fast",
    "gpt-5",
    "gpt-5-fast",
    "gpt-5-flex",
    "gpt-5-mini",
    "gpt-5-mini-fast",
    "gpt-5-mini-flex",
    "gpt-5-nano",
    "gpt-5-nano-flex",
    "gpt-5-pro",
    "gpt-5.1",
    "gpt-5.1-codex",
    "gpt-5.1-codex-max",
    "gpt-5.1-codex-mini",
    "gpt-5.1-fast",
    "gpt-5.1-flex",
    "gpt-5.2",
    "gpt-5.2-chat-latest",
    "gpt-5.2-codex",
    "gpt-5.2-fast",
    "gpt-5.2-flex",
    "gpt-5.2-pro",
    "gpt-5.3-chat-latest",
    "gpt-5.3-codex",
    "gpt-5.3-codex-fast",
    "gpt-5.3-codex-spark",
    "gpt-5.4",
    "gpt-5.4-fast",
    "gpt-5.4-flex",
    "gpt-5.4-mini",
    "gpt-5.4-mini-fast",
    "gpt-5.4-mini-flex",
    "gpt-5.4-nano",
    "gpt-5.4-nano-flex",
    "gpt-5.4-pro",
    "gpt-5.4-pro-flex",
    "gpt-5.5",
    "gpt-5.5-fast",
    "gpt-5.5-flex",
    "gpt-5.5-pro",
    "gpt-5.5-pro-flex",
    "gpt-5.6",
    "gpt-5.6-cyber",
    "gpt-5.6-fast",
    "gpt-5.6-flex",
    "gpt-5.6-luna",
    "gpt-5.6-luna-fast",
    "gpt-5.6-luna-flex",
    "gpt-5.6-luna-pro",
    "gpt-5.6-pro",
    "gpt-5.6-sol",
    "gpt-5.6-sol-fast",
    "gpt-5.6-sol-flex",
    "gpt-5.6-sol-pro",
    "gpt-5.6-terra",
    "gpt-5.6-terra-fast",
    "gpt-5.6-terra-flex",
    "gpt-5.6-terra-pro",
    "gpt-6-astra",
    "gpt-6-astra-fast",
    "gpt-6-astra-flex",
    "gpt-6-astra-healthcare",
    "gpt-6-astra-healthcare-fast",
    "gpt-6-astra-pro",
    "gpt-6-astra-ultrafast",
    "gpt-6-cyber",
    "gpt-6-luna",
    "gpt-6-luna-fast",
    "gpt-6-luna-flex",
    "gpt-6-luna-pro",
    "gpt-6-sol",
    "gpt-6-sol-fast",
    "gpt-6-sol-flex",
    "gpt-6-sol-pro",
    "gpt-6.1-sol",
    "gpt-6.1-sol-fast",
    "gpt-6.1-sol-flex",
    "gpt-6.1-sol-healthcare",
    "gpt-6.1-sol-healthcare-fast",
    "gpt-6.1-sol-pro",
    "gpt-6.1-sol-ultrafast",
    "gpt-6.1-terra",
    "gpt-6.1-terra-fast",
    "gpt-6.1-terra-flex",
    "gpt-6.1-terra-pro",
    "gpt-6.2-astra",
    "gpt-6.2-astra-fast",
    "gpt-6.2-astra-healthcare",
    "gpt-6.2-astra-healthcare-fast",
    "gpt-6.2-astra-pro",
    "gpt-6.2-astra-ultrafast",
    "gpt-6.2-sol",
    "gpt-6.2-sol-fast",
    "gpt-6.2-sol-healthcare",
    "gpt-6.2-sol-healthcare-fast",
    "gpt-6.2-sol-pro",
    "gpt-6.2-sol-ultrafast",
    "gpt-audio",
    "gpt-audio-1.5",
    "gpt-audio-mini",
    "gpt-daybreak-blue-latest",
    "gpt-daybreak-blue-latest-fast",
    "gpt-daybreak-blue-latest-flex",
    "gpt-daybreak-red-latest",
    "gpt-image-1-mini",
    "gpt-image-1.5",
    "gpt-image-2",
    "gpt-image-2.5-flare",
    "gpt-image-2.5-sunburst",
    "gpt-image-2.6-flare",
    "gpt-image-2.6-sunburst",
    "gpt-realtime-2.1",
    "o1",
    "o1-pro",
    "o3",
    "o3-fast",
    "o3-flex",
    "o3-mini",
    "o3-pro",
    "o4-mini",
    "o4-mini-fast",
    "o4-mini-flex",
  ]),
  deepseek: new Set([
    "deepseek-chat",
    "deepseek-flash",
    "deepseek-reasoner",
    "deepseek-v4-flash",
    "deepseek-v4-flash-vision-exp",
    "deepseek-v4-pro",
  ]),
  // cor-local: self-hosted llama-server router (EVO-X2 evo-x2, ai-cluster ADR-0023). Cost is always 0 (no
  // billing), but these are not free-tier models — list them here so free() stays
  // false and denyFree does not block the opt-in local lane.
  "cor-local": new Set([
    "flint-40b-a2.5b-abliterated",
    "gemma4-26b-a4b-unc",
    "inkling-2-mini-abliterated",
    "qwen3.8-27b-unc",
    "qwen3.8-flash-next",
  ]),
  // cor-os: the Cor OS router (llm.cor-jp.com), self-hosted behind a Bearer token. No cost is declared; listing the
  // public aliases keeps free() false even if a catalog lookup ever reports a zero cost.
  "cor-os": new Set(["cor-qwen3.6-35b", "gemma4-12b"]),
}

/**
 * Image and video models that the catalog lists at cost 0 although they are billed. Core keeps only per-token text
 * prices (packages/core/src/models-dev.ts `cost`), and a model priced per image or per second has none. `paid` cannot
 * hold them: a provider listed there must have every whitelisted model in its set (model-whitelist.test.ts), and the
 * chat models of these providers report their real cost. Same role as `paid` in free(). Kept equal to the catalog by
 * scripts/sync-model-whitelist.py --apply (from the `priced` flag of its snapshot) for the providers outside
 * PAID_PROVIDERS; a media model the catalog lists with no price is left out and reads as a free tier. The gate of a
 * media request (v2/adapter.ts) reads billed or free from these two sets alone, never from a catalog row's cost.
 */
export const paidMedia: Record<string, Set<string>> = {
  google: new Set([
    "gemini-2.5-flash-image",
    "gemini-3-pro-image",
    "gemini-3.1-flash-image",
    "gemini-3.1-flash-lite-image",
    "gemini-nano-banana-2.1",
    "gemini-omni-1.1-flash",
    "gemini-omni-1.2-flash",
  ]),
  openrouter: new Set([
    "alibaba/happyhorse-1.0",
    "alibaba/happyhorse-1.1",
    "alibaba/wan-3.0",
    "alibaba/wan-3.0-prime",
    "black-forest-labs/flux-3-image",
    "black-forest-labs/flux-3-image-klein",
    "black-forest-labs/flux-3-video",
    "black-forest-labs/flux-video-edit",
    "black-forest-labs/flux.2-flex",
    "black-forest-labs/flux.2-klein-4b",
    "black-forest-labs/flux.2-max",
    "black-forest-labs/flux.2-pro",
    "bytedance-seed/seedream-4.5",
    "bytedance-seed/seedream-5-0-flash",
    "bytedance-seed/seedream-5-0-lite",
    "bytedance-seed/seedream-5-0-pro",
    "bytedance/seedance-2.0",
    "bytedance/seedance-2.0-fast",
    "bytedance/seedance-2.0-mini",
    "bytedance/seedance-2.5",
    "bytedance/seedance-2.5-flash",
    "google/gemini-2.5-flash-image",
    "google/gemini-3-pro-image",
    "google/gemini-3-pro-image-preview",
    "google/gemini-3.1-flash-image",
    "google/gemini-3.1-flash-image-preview",
    "google/gemini-3.1-flash-lite-image",
    "google/gemini-nano-banana-2.1",
    "google/gemini-omni-1.1-flash",
    "google/gemini-omni-1.2-flash",
    "google/veo-3.1",
    "google/veo-3.1-fast",
    "google/veo-3.1-lite",
    "heygen/avatar-iv",
    "heygen/heygen-avatar-6",
    "heygen/heygen-avatar-6-turbo",
    "meta/muse-image",
    "microsoft/mai-image-2.5",
    "microsoft/mai-image-2.5-pro",
    "microsoft/mai-image-2.6",
    "microsoft/mai-image-2.6-flash",
    "microsoft/mai-image-2.7",
    "microsoft/mai-image-2.7-flash",
    "openai/gpt-5-image",
    "openai/gpt-5-image-mini",
    "openai/gpt-5.4-image-2",
    "openai/gpt-image-1",
    "openai/gpt-image-1-mini",
    "openai/gpt-image-2",
    "openai/gpt-image-2.5-flare",
    "openai/gpt-image-2.5-sunburst",
    "openai/gpt-image-2.6-flare",
    "openai/gpt-image-2.6-sunburst",
    "qwen/qwen-image-2.1-pro",
    "qwen/qwen-image-2.1-turbo",
    "qwen/qwen-image-3",
    "qwen/qwen-image-3-pro",
    "recraft/recraft-v3",
    "recraft/recraft-v4",
    "recraft/recraft-v4-pro",
    "recraft/recraft-v4-pro-vector",
    "recraft/recraft-v4-vector",
    "recraft/recraft-v4.1",
    "recraft/recraft-v4.1-flash",
    "recraft/recraft-v4.1-flash-v2",
    "recraft/recraft-v4.1-pro",
    "recraft/recraft-v4.1-pro-vector",
    "recraft/recraft-v4.1-utility",
    "recraft/recraft-v4.1-utility-pro",
    "recraft/recraft-v4.1-vector",
    "runway/gen-4.5",
    "tbc/mischief-1",
    "tencent/hy-image-v3.5-preview",
    "tencent/hy-world-2.1-panorama",
    "x-ai/grok-imagine-image-2.0",
    "x-ai/grok-imagine-video",
    "x-ai/grok-imagine-video-1.5",
    "x-ai/grok-imagine-video-1.5-lite",
  ]),
}

export const secEnvExempt = /\.env\.(example|sample|template)$/i

export function norm(file: string) {
  return path.resolve(file).replaceAll("\\", "/")
}

export function rel(root: string, file: string) {
  const abs = norm(file)
  const dir = norm(root)
  if (!abs.startsWith(dir + "/")) return abs
  return abs.slice(dir.length + 1)
}

export function has(file: string, list: RegExp[]) {
  if (list === sec && secEnvExempt.test(file)) return false
  return list.some((item) => item.test(file))
}

/** OC-D1 helpers: path-like tokens only (not whole-command substring matches). */
export function pathLikeToken(token: string): boolean {
  const t = token.replaceAll("\\", "/")
  if (!t || t.startsWith("-")) return false
  if (t.includes("/")) return true
  if (/^\.?[\w.-]+\.[\w.-]+$/.test(t)) return true
  if (/^\.(?:env|pem|key|p12|pfx|crt|cer|der)$/i.test(t)) return true
  if (/^id_(?:rsa|ed25519)/i.test(t)) return true
  return false
}

export function splitShellTokens(cmd: string): string[] {
  const tokens: string[] = []
  let current = ""
  let quote = ""
  let escaped = false
  for (let index = 0; index < cmd.length; index++) {
    const char = cmd[index]
    if (escaped) {
      current += char
      escaped = false
      continue
    }
    if (char === "\\") {
      escaped = true
      continue
    }
    if (quote) {
      if (char === quote) quote = ""
      else current += char
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      continue
    }
    if (/\s/.test(char)) {
      if (current) {
        tokens.push(current)
        current = ""
      }
      continue
    }
    if (char === ";" || char === "|" || char === "&") {
      if (current) {
        tokens.push(current)
        current = ""
      }
      continue
    }
    current += char
  }
  if (current) tokens.push(current)
  return tokens
}

/** True when a bash command references secret paths as path-like tokens (not as search text). */
export function bashTouchesProtectedSecrets(cmd: string): boolean {
  const tokens = splitShellTokens(cmd)
  if (tokens.length === 0) return false
  const searchTools = new Set(["grep", "egrep", "fgrep", "rg", "find"])
  const skip = new Set<number>()
  for (let i = 0; i < tokens.length; i++) {
    const base = tokens[i].replace(/^.*\//, "")
    if (!searchTools.has(base)) continue
    let j = i + 1
    while (j < tokens.length && tokens[j].startsWith("-")) j++
    if (j < tokens.length) skip.add(j)
  }
  for (let i = 0; i < tokens.length; i++) {
    if (skip.has(i)) continue
    const token = tokens[i].replaceAll("\\", "/")
    if (!pathLikeToken(token)) continue
    if (has(token, sec)) return true
  }
  return false
}

export function ext(file: string) {
  return path.extname(file).toLowerCase()
}

/**
 * Appends one ledger line. O_APPEND adds the row to whatever is on disk. The earlier read-then-write
 * (`Bun.file(file).text()`, then `Bun.write(file, prev + row)`) lost the previous row whenever two appends
 * overlapped, or when the read returned the content from before the last append (that read was measured
 * in the 2.x server, 2026-11-29; with 50 appends at once in a test, 1 row survived).
 */
export function line(file: string, data: Record<string, unknown>) {
  appendFileSync(file, JSON.stringify(data) + "\n")
}

export function text(err: string) {
  return `Guardrail policy blocked this action: ${err}`
}

export function pick(args: unknown) {
  if (!args || typeof args !== "object") return
  if ("filePath" in args && typeof args.filePath === "string") return args.filePath
}

export function bash(cmd: string) {
  return mut.some((item) => item.test(cmd)) || sedInPlace(cmd)
}

/**
 * `sed` with an in-place flag. Plain mode (no `eval` / `sh -c`, no `$'…'`) reads the command as the shell hands it
 * to sed: quotes and backslash escapes hold words together, a comment never reaches it, and only whole words are
 * flags, so a `-i` inside a script is text and a `sed` among the arguments of rg / grep is a search term (#352
 * items 6, 7 and 8). Every other command may run the `sed` among its arguments (`xargs sed -i`, `find -exec sed -i`,
 * `timeout 5 sed -i`), so a sed word followed by a flag word is a write wherever it stands. Code mode and ANSI-C
 * quoting (its escapes defeat a tokenizer: `$'\x2di'`) keep the old conservative shape: the quotes are stripped
 * first, so a sed inside `sh -c "…"` is seen, and the flag may sit anywhere in the segment (opencode#351, #353
 * acceptance P2-1: `-n -i ''`, `-E -n -i`, `-ni`, `-i.bak`, BSD `-I`, `--in-place` and every GNU prefix of it).
 */
function sedInPlace(cmd: string) {
  if (codeMode(cmd)) {
    return unescapeShell(noComments(cmd))
      .replace(/["'`]/g, " ")
      .split(/[;&|\n()]/)
      .some((segment) => /(?:^|[\s/])g?sed\s(?:.*\s)?(?:-[a-z]*i|--i[a-z-]*(?:=\S*)?(?=\s|$))/i.test(segment))
  }
  return rawSegments(cmd).some((segment) => {
    if (/^(?:rg|grep|egrep|fgrep)$/.test(commandName(segment))) return false // a search term, not a command
    const words = shellWords(segment)
    if (words === null) return true // a quote left open or a trailing backslash: not a shape we can judge
    // any path that ends in sed runs sed (`./sed` too); the read shape's command word is stricter (sedWord)
    return words.some(
      (word, i) => /(?:^|.*\/)g?sed$/.test(word.text) && words.slice(i + 1).some((w) => sedInPlaceFlag(w.text)),
    )
  })
}

/**
 * `eval`, `sh -c` and the like (their quoted text is code), or `$'…'` / `$"…"`: bash decodes those before the
 * command runs, and the escapes defeat a tokenizer, so the conservative shape judges them.
 */
function codeMode(cmd: string) {
  return /(?:^|[\s;&|(])(?:eval|(?:sh|bash|zsh)\s+-c)\b/i.test(cmd) || /\$['"]/.test(cmd)
}

/**
 * An in-place flag word as getopt reads it: `-i`, `-I`, `-i.bak`, `-ni`, or `--i…` (`--i` is GNU getopt_long's
 * unambiguous prefix of --in-place). A letter that takes an argument (`-e`, `-f`, `-l`) ends the cluster, so
 * `-finit.sed` is a script file (#352 item 4). A word the shell still changes (`-$X`, `-?`: an expansion or a glob
 * may name -i) is not judged: a write.
 */
function sedInPlaceFlag(text: string) {
  if (!text.startsWith("-")) return false
  if (text.startsWith("--")) return /^--i/.test(text)
  if (/[$`*?[\]{}]/.test(text)) return true
  if (!/^-[a-zA-Z]/.test(text)) return false
  for (const c of text.slice(1)) {
    if (c === "i" || c === "I") return true
    if (c === "e" || c === "f" || c === "l") return false
    if (!/[a-zA-Z]/.test(c)) return false
  }
  return false
}

/** The sed the read shape accepts as the command: `sed`, `gsed`, `/usr/bin/sed` (a plain path), after quote removal. */
export function sedWord(text: string) {
  return /^(?:\/[\w./-]*\/)?g?sed$/.test(text)
}

/** The command a segment runs: leading assignments and wrappers are skipped, like guardrail-shell's command(). */
function commandName(segment: string) {
  const skip = /^(?:[A-Za-z_]\w*=\S*|builtin|command|sudo|env|exec|nohup|time|export|if|while|until|!)$/
  const word =
    segment
      .trim()
      .split(/\s+/)
      .map((w) => w.replace(/['"\\]/g, ""))
      .find((w) => w !== "" && !skip.test(w)) ?? ""
  return word.split("/").pop()!.toLowerCase()
}

/**
 * The words the shell hands to the command, for the parts quoting can hide: `\-i`, `-\i`, `\sed`, `s\ed` (a backslash
 * outside quotes escapes the next character and vanishes) and `$'-i'` / `$'\x2di'` (ANSI-C quoting, decoded by bash
 * before the command runs). Single-quoted text is kept as written. opencode#353 acceptance P1-1 / P1-2: real BSD sed
 * rewrote state.json through each of these while the check saw no `-i` or no `sed`.
 */
function unescapeShell(cmd: string) {
  const ansi = cmd.replace(/\$'((?:[^'\\]|\\.)*)'/g, (_, body: string) => {
    const decoded = body.replace(/\\(x[0-9a-fA-F]{1,2}|[0-7]{1,3}|.)/g, (m: string, esc: string) => {
      if (esc[0] === "x") return String.fromCharCode(parseInt(esc.slice(1), 16))
      if (/^[0-7]+$/.test(esc)) return String.fromCharCode(parseInt(esc, 8))
      return ({ n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", f: "\f", v: "\v", e: "\x1b", E: "\x1b" } as Record<string, string>)[esc] ?? esc
    })
    return `'${decoded.replace(/'/g, "")}'`
  })
  let out = ""
  let quote = ""
  for (let i = 0; i < ansi.length; i++) {
    const ch = ansi[i]
    if (quote === "'") {
      if (ch === "'") quote = ""
      out += ch
    } else if (quote === '"') {
      // double-quoted text is kept as written (`"\-i"` reaches sed as a literal `\-i`); `\"` does not close the quote
      if (ch === "\\" && i + 1 < ansi.length) out += ch + ansi[++i]
      else {
        if (ch === '"') quote = ""
        out += ch
      }
    } else if (ch === "\\" && i + 1 < ansi.length) out += ansi[++i]
    else {
      if (ch === "'" || ch === '"') quote = ch
      out += ch
    }
  }
  return out
}

export function list(data: unknown) {
  return Array.isArray(data) ? data.filter((item): item is string => typeof item === "string" && item !== "") : []
}

export function num(data: unknown) {
  return typeof data === "number" && Number.isFinite(data) ? data : 0
}

export function flag(data: unknown) {
  return data === true
}

export function str(data: unknown) {
  return typeof data === "string" ? data : ""
}

export function ciChecksGreen(output: string, exitCode: unknown) {
  if (exitCode !== 0) return false
  const text = output.trim()
  if (!text) return false
  const jsonResult = ciChecksJsonGreen(text)
  if (jsonResult !== undefined) return jsonResult
  return ciChecksTextGreen(text)
}

function ciChecksJsonGreen(text: string) {
  if (!/^\s*\[/.test(text)) return undefined
  try {
    const checks = JSON.parse(text) as unknown
    if (!Array.isArray(checks) || checks.length === 0) return false
    return checks.every((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return false
      return str((item as Record<string, unknown>).bucket).toLowerCase() === "pass"
    })
  } catch {
    return false
  }
}

function ciChecksTextGreen(text: string) {
  const rows = text.split(/\r?\n/).filter((line) => line.trim())
  if (rows.length === 0) return false
  return rows.every((line) => str(line.split("\t")[1]).toLowerCase() === "pass")
}

export function json(data: unknown): Record<string, number> {
  if (data && typeof data === "object" && !Array.isArray(data)) return data as Record<string, number>
  return {}
}

export async function git(dir: string, args: string[]) {
  const proc = Bun.spawn(["git", "-C", dir, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { stdout, stderr, code }
}

export function free(data: {
  id?: unknown
  providerID?: unknown
  cost?: {
    input?: number
    output?: number
    cache?: { read?: number; write?: number }
  }
}) {
  // 2.x port: the context hook only has a Model.Ref; when the catalog lookup finds no cost, unknown is not free.
  if (!data.cost) return false
  const inCost = data.cost?.input ?? 0
  const outCost = data.cost?.output ?? 0
  const readCost = data.cost?.cache?.read ?? 0
  const writeCost = data.cost?.cache?.write ?? 0
  if (!(inCost === 0 && outCost === 0 && readCost === 0 && writeCost === 0)) return false
  const provider = str(data.providerID)
  const id = str(data.id)
  return !(paid[provider]?.has(id) || paidMedia[provider]?.has(id))
}

export function preview(data: { id?: unknown; status?: unknown }) {
  const id = str(data.id)
  const status = str(data.status)
  if (status && status !== "active") return true
  return /(preview|alpha|beta|exp|experimental|:free\b|\bfree\b)/i.test(id)
}

export function vers(text: string) {
  return [...text.matchAll(/\bv?\d+\.\d+\.\d+\b/g)].map((item) => item[0]).slice(0, 8)
}

export function semver(text: string) {
  const hit = text.match(/^v?(\d+)\.(\d+)\.(\d+)$/)
  if (!hit) return
  return hit.slice(1).map((item) => Number(item))
}

export function cmp(left: string, right: string) {
  const a = semver(left)
  const b = semver(right)
  if (!a || !b) return 0
  if (a[0] !== b[0]) return a[0] - b[0]
  if (a[1] !== b[1]) return a[1] - b[1]
  return a[2] - b[2]
}

/**
 * The command's segments, cut at unquoted `;`, `|`, `&`, `(`, `)`, `{`, `}`, newline and the then / else / elif / do
 * words. A keyword inside quotes does not cut (`sed -n '/do work/p'` is one segment). Command substitutions are
 * not tracked here: shellReadOnly refuses any command that holds one.
 */
export function rawSegments(cmd: string) {
  const out: string[] = []
  let cur = ""
  let quote = ""
  let escaped = false // the last character appended came from a backslash escape (`x\ #` is not a comment)
  const cut = () => {
    out.push(cur)
    cur = ""
  }
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]
    const wasEscaped = escaped
    escaped = false
    if (quote === "'") {
      if (ch === "'") quote = ""
      cur += ch
    } else if (ch === "\\" && cmd[i + 1] === "\n") {
      i++ // a line continuation vanishes before the shell reads the word (Codex review: `-de\<newline>lete` hid -delete)
      escaped = wasEscaped // `x\ \<newline>#` — the escaped space still precedes the `#`
    } else if (ch === "\\") {
      cur += ch + (cmd[++i] ?? "")
      escaped = true
    } else if (quote === '"') {
      if (ch === '"') quote = ""
      cur += ch
    } else if (ch === "#" && !wasEscaped && /(?:^|[\s;|&(){}])$/.test(cur)) {
      // a comment runs to the end of the line and its quotes mean nothing (Codex review: `# '` swallowed the next line)
      while (i + 1 < cmd.length && cmd[i + 1] !== "\n") i++
    } else if (/[;|&(){}\n]/.test(ch)) cut()
    else if (/\W/.test(cmd[i - 1] ?? " ") && /^(?:then|else|elif|do)\b/.test(cmd.slice(i))) {
      cut()
      i += /^(?:then|else|elif|do)/.exec(cmd.slice(i))![0].length - 1
    } else {
      if (ch === "'" || ch === '"') quote = ch
      cur += ch
    }
  }
  cut()
  return out
}

/**
 * A `#` outside quotes, at the start of a word, runs to the end of the line and the shell never sees it (#352 item
 * 8): the checks judge the command without it. Quotes pair left to right; an escaped `#` (\#) is part of the word.
 */
function noComments(cmd: string) {
  let quote = ""
  let out = ""
  let escaped = false
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]
    const wasEscaped = escaped
    escaped = false
    if (ch === "\\") {
      out += ch + (cmd[++i] ?? "")
      escaped = true
      continue
    }
    if (quote !== "") {
      if (ch === quote) quote = ""
      out += ch
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      out += ch
      continue
    }
    if (ch === "#" && !wasEscaped && /(?:^|[\s;|&(){}])$/.test(out)) {
      while (i + 1 < cmd.length && cmd[i + 1] !== "\n") i++
      continue
    }
    out += ch
  }
  return out
}

/**
 * The segment as whole words with quote removal (single and double quotes, backslash escapes, line
 * continuations). `single` says the word came entirely from inside single quotes, where the shell expands
 * nothing; a word glued to a closing quote (`'p'x`) is not single. An empty quoted word (`''`, the suffix of
 * `-i`) is a word. The shell's expansions are not done: a `$`, `~` or glob stays in the text. null when a quote
 * is left open or a word ends in a bare backslash.
 */
export function shellWords(segment: string) {
  const words: { text: string; single: boolean }[] = []
  let text = ""
  let single = false
  let glued = false
  let quote = ""
  let quoted = false
  const push = () => {
    if (text !== "" || quoted) words.push({ text, single: single && !glued })
    text = ""
    single = false
    glued = false
    quoted = false
  }
  for (let i = 0; i < segment.length; i++) {
    const ch = segment.charAt(i)
    if (quote === "'") {
      if (ch === "'") quote = ""
      else text += ch
      continue
    }
    if (ch === "\\") {
      const next = segment[++i]
      if (next === undefined || next === "\n") return null
      // inside double quotes the shell keeps the backslash before anything but " $ ` and \\
      if (quote === '"' && !/[$`\\"]/.test(next)) text += ch + next
      else {
        text += next
        glued = true
      }
      continue
    }
    if (quote === '"') {
      if (ch === '"') quote = ""
      else text += ch
      continue
    }
    if (/\s/.test(ch)) {
      push()
      continue
    }
    if (ch === "'" || ch === '"') {
      if (text === "") single = ch === "'"
      else glued = true
      quote = ch
      quoted = true
      continue
    }
    if (text !== "" || glued) glued = true
    text += ch
  }
  if (quote !== "") return null
  push()
  return words
}
