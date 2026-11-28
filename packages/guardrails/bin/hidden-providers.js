// Providers that have a credential but stay hidden under the packaged provider policy.
//
// profile/opencode.json admits providers with `provider.use` policies behind a catch-all deny, and upstream removes
// every denied provider before anything lists them (packages/core/src/config/plugin/policy.ts). The earlier-loaded
// document wins a policy tie and the profile loads before the user's global, project and OPENCODE_CONFIG_CONTENT
// layers, so no config of the user's can add a provider: a key alone never makes it appear, and nothing says why. On
// 2026-11-28 a Gemini key was set and "Google" was missing from the picker. These functions name such providers so
// bin/opencode-guardrails can print them on stderr; they read provider names only, never a credential.
//
// Everything here is a diagnostic: a missing or malformed file skips the diagnostic and never keeps the CLI from
// starting.
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

export function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"))
  } catch {
    return undefined
  }
}

/**
 * The profile's `provider.use` rules when the profile denies by default; undefined when it does not, or when the
 * profile is missing or malformed. Only the catch-all deny hides a provider the file does not name.
 */
export function providerPolicy(profileDir) {
  const policies = readJson(path.join(profileDir, "opencode.json"))?.policies
  if (!Array.isArray(policies)) return undefined
  const rules = policies.filter(
    (rule) =>
      rule?.action === "provider.use" &&
      typeof rule.resource === "string" &&
      (rule.effect === "allow" || rule.effect === "deny"),
  )
  return rules.some((rule) => rule.resource === "*" && rule.effect === "deny") ? rules : undefined
}

/** Whether the last rule naming `id` denies it, which is the decision upstream reaches within one document. */
export function denied(rules, id) {
  return rules.findLast((rule) => wildcard(id, rule.resource))?.effect === "deny"
}

/** `*` and `?` are wildcards and everything else is literal, as in upstream's policy matcher. */
function wildcard(input, pattern) {
  const source = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".")
  return new RegExp(`^${source}$`, "s").test(input)
}

/**
 * `[variable, providers]` for every set environment variable that only providers the rules deny declare.
 * `table` maps a catalog provider to the variables that switch it on (packages/guardrails/provider-env.json).
 * Only a variable named as a vendor's API key (`_API_KEY`) counts: the catalog also lists general credentials
 * providers accept (GITHUB_TOKEN, AWS_ACCESS_KEY_ID, GOOGLE_APPLICATION_CREDENTIALS), which nearly every machine
 * has for other tools and which would make this a warning on every launch. A variable a provider the rules admit
 * also declares serves that provider: ZHIPU_API_KEY names `zai` and `zai-coding-plan`.
 */
export function hiddenVariables(env, table, rules) {
  if (typeof table !== "object" || table === null) return []
  const declared = new Map()
  const variables = (provider) =>
    Array.isArray(table[provider]) ? table[provider].filter((name) => typeof name === "string") : []
  for (const provider of Object.keys(table)) {
    if (!denied(rules, provider)) continue
    for (const name of variables(provider).filter((v) => v.endsWith("_API_KEY") && env[v]))
      declared.set(name, [...(declared.get(name) ?? []), provider])
  }
  const served = new Set(Object.keys(table).flatMap((provider) => (denied(rules, provider) ? [] : variables(provider))))
  return [...declared].filter(([name]) => !served.has(name))
}

/**
 * Catalog model providers a stored credential connects, from `opencode auth list --format json`, that the rules
 * deny. The list also carries integrations that are not model providers, and one of those can be identified by the
 * URL it was signed in with (which may hold a token in its path), so an id is reported only when the catalog names
 * it as a provider.
 */
export function hiddenConnections(list, table, rules) {
  if (!Array.isArray(list) || typeof table !== "object" || table === null) return []
  return list
    .filter((item) => Array.isArray(item?.connections) && item.connections.some((c) => c?.type === "credential"))
    .map((item) => item.id)
    .filter((id) => typeof id === "string" && Object.hasOwn(table, id) && denied(rules, id))
}

/**
 * The connections `opencode auth list --standalone --format json` reports, or undefined when the CLI does not answer
 * in time. `command` is the CLI as bin/cli-command.js resolves it. The flag order is the one every supported 2.x CLI
 * routes to the list handler (2.0.32 treats `auth --standalone list` as a help request). A CLI that ignores SIGTERM
 * is killed at the deadline all the same.
 */
export function storedConnections(command, env, timeout = 30000) {
  const list = spawnSync(command[0], [...command.slice(1), "auth", "list", "--standalone", "--format", "json"], {
    encoding: "utf8",
    env,
    timeout,
    killSignal: "SIGKILL",
    stdio: ["ignore", "pipe", "ignore"],
  })
  if (list.error || list.status !== 0 || typeof list.stdout !== "string") return undefined
  try {
    return JSON.parse(list.stdout)
  } catch {
    return undefined
  }
}

/** Whether `args` (the launcher's) is `auth login` or its `login` alias: flags that take a value are skipped. */
export function isLogin(args) {
  const words = []
  for (let i = 0; i < args.length && words.length < 2; i++) {
    if (args[i] === "--") break
    if (["--log-level", "--session", "-s", "--prompt", "--server"].includes(args[i])) i++
    else if (!args[i].startsWith("-")) words.push(args[i])
  }
  return words[0] === "login" || (words[0] === "auth" && words[1] === "login")
}

/** `lead` ends right before the provider list: "GEMINI_API_KEY is set, but it only configures". */
export function hiddenNotice(lead, providers) {
  const named = providers.map((provider) => `"${provider}"`).join(", ")
  const many = providers.length > 1
  return (
    `opencode-guardrails: ${lead} ${many ? "providers" : "provider"} ${named}, which the packaged provider policy ` +
    `does not admit, so ${many ? "they stay" : "it stays"} hidden. Only the providers named in ` +
    "packages/guardrails/profile/opencode.json (`policies`) appear, and no user or project config can add one; " +
    'see README "Provider admission".'
  )
}
