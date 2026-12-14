// Project-local plugin sources are closed by default, by allow-list (Cor-Incorporated/opencode#411).
//
// A plugin the model wrote under a project's `.opencode/plugin(s)/` ran inside the next session's server: upstream
// discovers both directories under every config directory, a project's `.opencode/` included, and loads every
// `plugins` entry of every config document it reads — those of a project and of each of its ancestors up to `/`, the
// user's global file, and OPENCODE_CONFIG (config/discovery.ts). To deny them one by one would be to enumerate what a
// model may write next; so profile/opencode.json and managed/opencode.json deny `plugin.use` on every plugin and
// allow, after the deny, what the variables OPENCODE_GUARDRAILS_PLUGIN_ALLOW, _2 … _32 name: one allow statement per
// slot, and an empty slot names nothing. This module fills the slots on every launch with what is the caller's and not
// a project's:
//   - the plugins upstream discovers under the two directories that are not a project's — the profile's own
//     (OPENCODE_CONFIG_DIR) and the platform's system directory, both writable by the owner or an administrator only —
//     each as the exact target string upstream hands the policy;
//   - the plugin targets the caller's documents name: the user's global config file (OPENCODE_CONFIG), the content
//     layer the caller started with (OPENCODE_CONFIG_CONTENT), the extra plugin directories
//     (OPENCODE_GUARDRAILS_EXTRA_PLUGINS) and OPENCODE_GUARDRAILS_PLUGIN_DIRS — each as itself.
// No pattern carries a `*`: upstream's wildcard spans `/../`, so `<trusted>/*` would also match a path that climbs
// out of the trusted directory, and a document of the project could name one. A plugin that is not on disk at launch
// is not allowed until the next launch. Upstream substitutes `{env:…}` from the server's environment before it parses
// the document (packages/core/src/config/variable.ts), and the earlier-loaded document wins a policy tie, so no other
// document can allow what the profile denies. A plugin named as a package is denied too, and is allowed only by the
// opt-in.
//
// Agents, skills and commands under `.opencode/` are instructions, not code, and are not touched.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

/** Set by the caller to load every plugin a config names; a `.env` of the launch directory is not the caller. */
export const PROJECT_PLUGINS = "OPENCODE_GUARDRAILS_PROJECT_PLUGINS"
/** The first `plugin.use` allow the profile reads; _2 … _32 follow (SLOTS). Unset, a slot names nothing. */
export const PLUGIN_ALLOW = "OPENCODE_GUARDRAILS_PLUGIN_ALLOW"
/** Further plugin targets the caller allows, path-list separated; read before any `.env`. */
export const PLUGIN_DIRS = "OPENCODE_GUARDRAILS_PLUGIN_DIRS"
/** The allow statements the profile carries after its deny. */
export const SLOTS = 32

const splitPaths = (value) =>
  (value ?? "")
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "")
const pluginNames = (document) =>
  [
    ...(Array.isArray(document?.plugins) ? document.plugins : []),
    ...(Array.isArray(document?.plugin) ? document.plugin : []),
  ]
    .map((entry) =>
      typeof entry === "string" ? entry : typeof entry?.package === "string" ? entry.package : undefined,
    )
    .filter((entry) => entry !== undefined && !entry.startsWith("-"))

/** A JSON or JSONC document (line and block comments, trailing commas), read as far as it parses; an unreadable one names nothing. */
const readDocument = (text) => {
  const stripped = text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/,(\s*[}\]])/g, "$1")
  try {
    return JSON.parse(text)
  } catch {
    try {
      return JSON.parse(stripped)
    } catch {
      return {}
    }
  }
}

/**
 * The plugin targets a document names, as upstream hands them to the policy: `file://` as a path, `./` and `../`
 * against the document's directory, everything else as written (config/plugin/source.ts). A bare name is a package
 * and is not a target the policy can vouch for.
 */
const listed = (document, directory) =>
  pluginNames(document)
    .map((target) => {
      if (target.startsWith("file://")) return fileURLToPath(target)
      return target.startsWith("./") || target.startsWith("../") ? path.resolve(directory, target) : target
    })
    .filter(path.isAbsolute)

/** What the caller trusts, as plugin targets: its global config file, the content layer it started with, its extras. */
export function trustedTargets(env, givenDirs) {
  const file =
    env.OPENCODE_CONFIG && fs.existsSync(env.OPENCODE_CONFIG)
      ? readDocument(fs.readFileSync(env.OPENCODE_CONFIG, "utf8"))
      : {}
  const content = env.OPENCODE_CONFIG_CONTENT ? readDocument(env.OPENCODE_CONFIG_CONTENT) : {}
  return [
    ...new Set([
      ...listed(file, env.OPENCODE_CONFIG ? path.dirname(env.OPENCODE_CONFIG) : "/"),
      ...listed(content, "/"),
      ...splitPaths(env.OPENCODE_GUARDRAILS_EXTRA_PLUGINS).map((entry) => path.resolve(entry)),
      ...splitPaths(givenDirs).map((entry) => path.resolve(entry)),
    ]),
  ]
}

/** Upstream's platform system config directory (config/discovery.ts `systemDirectory`), an administrator's to write. */
export function systemDirectory(env, platform = process.platform) {
  if (platform === "darwin") return "/Library/Application Support/opencode"
  // Upstream takes ProgramData on the drive Windows runs from, never `%ProgramData%` (2026-12): it reads Windows' own
  // directory from the kernel. Node cannot call GetSystemWindowsDirectoryW, so the drive comes from `%SystemRoot%`,
  // which Windows sets for every process. Only a launcher whose `%SystemRoot%` was rewritten differs from core, and then
  // core's system plugins are simply not allowed (closed), while `%ProgramData%` no longer moves the directory at all.
  if (platform === "win32") {
    const windows = env.SystemRoot || env.windir || "C:\\Windows"
    return path.win32.join(path.win32.parse(windows).root, "ProgramData", "opencode")
  }
  return "/etc/opencode"
}

/**
 * The plugins upstream discovers under a config directory: every child of its `plugin/` and `plugins/` that is a
 * directory, or a file named `*.ts` or `*.js`, as the string upstream hands the policy — `path.join(directory,
 * source, name)` with `directory` as upstream holds it (plugin/source-directory.ts). A directory that is not there
 * names nothing.
 */
export function discovered(directory) {
  if (directory === undefined) return []
  return ["plugin", "plugins"].flatMap((source) => {
    const dir = path.join(directory, source)
    let names
    try {
      names = fs.readdirSync(dir).sort()
    } catch {
      return []
    }
    return names.flatMap((name) => {
      const target = path.join(dir, name)
      let stats
      try {
        stats = fs.statSync(target) // follows a symbolic link, as upstream's isFile and isDir do
      } catch {
        return []
      }
      return stats.isDirectory() || (stats.isFile() && /\.(ts|js)$/.test(name)) ? [target] : []
    })
  })
}

/**
 * The allow patterns of one launch: everything when opted in; otherwise the discovered plugins of the two
 * directories that are not a project's, then each trusted target as itself.
 */
export function pluginAllow(env, configDir, given) {
  if (given.projectPlugins) return ["*"]
  const system = given.system ?? systemDirectory(env)
  return [...new Set([...discovered(configDir), ...discovered(system), ...trustedTargets(env, given.dirs)])]
}

/**
 * Writes the allow patterns into `env`, whatever it held, and returns them: only the caller's opt-in opens every
 * plugin, and values that reached `env` through a `.env` do not count (`given` is what the launcher was started with).
 */
export function applyPluginPolicy(env, configDir, given) {
  const patterns = pluginAllow(env, configDir, given)
  for (let slot = 0; slot < SLOTS; slot++)
    env[slot === 0 ? PLUGIN_ALLOW : `${PLUGIN_ALLOW}_${slot + 1}`] = patterns[slot] ?? ""
  if (!given.projectPlugins) delete env[PROJECT_PLUGINS]
  return patterns
}
