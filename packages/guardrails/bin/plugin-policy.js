// Project-local plugin sources are closed by default (Cor-Incorporated/opencode#411).
//
// A plugin the model wrote under a project's `.opencode/plugin(s)/` ran inside the next session's server: upstream
// discovers both directories under every config directory (packages/core/src/config/plugin/source.ts), and a project's
// `.opencode/` is one. profile/opencode.json and managed/opencode.json deny `plugin.use` on every such source and
// allow, after the deny, the resource this module names through OPENCODE_GUARDRAILS_PLUGIN_ALLOW. Upstream substitutes
// `{env:…}` from the server's environment before it parses the document (packages/core/src/config/variable.ts), and
// the earlier-loaded document wins a policy tie, so a project config cannot re-allow what the profile denies. The
// resource of a local plugin is its absolute path (packages/core/src/plugin/module.ts), so the deny reaches every
// project and the allow reaches exactly what is named.
//
// Agents, skills and commands under `.opencode/` are instructions, not code, and are not touched.
import path from "node:path"

/** Set by the caller to load project-local plugins; a `.env` of the launch directory is not the caller. */
export const PROJECT_PLUGINS = "OPENCODE_GUARDRAILS_PROJECT_PLUGINS"
/** The `plugin.use` allow the profile reads; unset, it names nothing and the deny stands. */
export const PLUGIN_ALLOW = "OPENCODE_GUARDRAILS_PLUGIN_ALLOW"

/**
 * The allow for one launch: everything when project-local plugins are opted in, otherwise the profile's own plugins,
 * which the deny would reach as well if the profile lived under a `.opencode` directory. Upstream's matcher compares
 * `/`-separated on every platform (packages/core/src/util/wildcard.ts).
 */
export function pluginAllow(configDir, projectPlugins) {
  if (projectPlugins) return "*"
  return path.join(configDir, "plugins", "*").replaceAll("\\", "/")
}

/**
 * Writes the allow into `env`, whatever it held: only PROJECT_PLUGINS opens project-local plugins, and a value that
 * reached `env` through a `.env` does not count (`given` is what the launcher was started with).
 */
export function applyPluginPolicy(env, configDir, given) {
  env[PLUGIN_ALLOW] = pluginAllow(configDir, given)
  if (!given) delete env[PROJECT_PLUGINS]
}
