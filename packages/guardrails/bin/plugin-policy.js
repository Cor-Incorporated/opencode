// Project-local plugin sources are closed by default, by allow-list (Cor-Incorporated/opencode#411).
//
// A plugin the model wrote under a project's `.opencode/plugin(s)/` ran inside the next session's server: upstream
// discovers both directories under every config directory (packages/core/src/config/plugin/source.ts), a project's
// `.opencode/` included, and loads every `plugins` entry of every config document it reads — those of a project and
// of each of its ancestors up to `/`, the user's global file, and OPENCODE_CONFIG (config/discovery.ts). To deny
// them one by one would be to enumerate what a model may write next; so profile/opencode.json and managed/opencode.json
// deny `plugin.use` on every plugin and allow, after the deny, what the variables OPENCODE_GUARDRAILS_PLUGIN_ALLOW,
// _2 … _16 name: one allow statement per slot, and an empty slot names nothing. This module fills the slots on every
// launch with what is the caller's and not a project's:
//   - plugins discovered under the profile's own `plugins/`, the user config directory's and the directory of the
//     user's global config file (`<dir>/*`);
//   - the plugin targets the caller's documents name: the user's global config file (OPENCODE_CONFIG), the content
//     layer the caller started with (OPENCODE_CONFIG_CONTENT), the extra plugin directories
//     (OPENCODE_GUARDRAILS_EXTRA_PLUGINS) and OPENCODE_GUARDRAILS_PLUGIN_DIRS — each as itself and as a directory.
// Upstream substitutes `{env:…}` from the server's environment before it parses the document
// (packages/core/src/config/variable.ts), and the earlier-loaded document wins a policy tie, so no other document can
// allow what the profile denies. A plugin named as a package is denied too, and is allowed only by the opt-in.
//
// Agents, skills and commands under `.opencode/` are instructions, not code, and are not touched.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

/** Set by the caller to load every plugin a config names; a `.env` of the launch directory is not the caller. */
export const PROJECT_PLUGINS = "OPENCODE_GUARDRAILS_PROJECT_PLUGINS"
/** The first `plugin.use` allow the profile reads; _2 … _16 follow (SLOTS). Unset, a slot names nothing. */
export const PLUGIN_ALLOW = "OPENCODE_GUARDRAILS_PLUGIN_ALLOW"
/** Further plugin directories the caller allows, path-list separated; read before any `.env`. */
export const PLUGIN_DIRS = "OPENCODE_GUARDRAILS_PLUGIN_DIRS"
/** The allow statements the profile carries after its deny. */
export const SLOTS = 16

const slash = (value) => value.replaceAll("\\", "/")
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

/** A JSON or JSONC document, read as far as it parses; an unreadable one names nothing. */
const readDocument = (text) => {
  try {
    return JSON.parse(text)
  } catch {
    try {
      return JSON.parse(text.replace(/^\s*\/\/.*$/gm, ""))
    } catch {
      return {}
    }
  }
}

/**
 * The plugin targets a document names, as upstream hands them to the policy: `file://` as a path, `./` and `../`
 * against the document's directory, everything else as written (config/plugin/source.ts).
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

/**
 * The allow patterns of one launch: everything when opted in; otherwise `<dir>/*` for the three discovery directories
 * that are not a project's, and each trusted target as itself and as a directory.
 */
export function pluginAllow(env, configDir, given) {
  if (given.projectPlugins) return ["*"]
  const user = path.join(env.XDG_CONFIG_HOME || path.join(env.HOME || os.homedir(), ".config"), "opencode")
  const global = env.OPENCODE_CONFIG ? path.dirname(env.OPENCODE_CONFIG) : undefined
  const discovered = [
    path.join(configDir, "plugins"),
    path.join(user, "plugins"),
    ...(global ? [path.join(global, "plugins")] : []),
  ]
  const targets = trustedTargets(env, given.dirs)
  return [
    ...new Set([
      ...discovered.map((dir) => `${slash(dir)}/*`),
      ...targets.flatMap((target) => [slash(target), `${slash(target)}/*`]),
    ]),
  ]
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
