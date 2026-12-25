import { expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { pathToFileURL } from "node:url"
import { Duration, Effect, Layer } from "effect"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Command } from "@opencode/core/command"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Instance } from "@opencode/core/instance"
import { LocationServiceMap } from "@opencode/core/location-services"
import { Location } from "@opencode/core/location"
import { Plugin } from "@opencode/core/plugin"
import { AbsolutePath } from "@opencode/core/schema"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { makeLocationServiceMap } from "../fixture/location-service-map"

// Opening a project must not import or install plugin code the project supplies.
// A plugin in the user's own config directory still loads, which is how these tests tell a
// refused project plugin from a boot that never loads plugins at all.
const trusted = {
  id: "trusted-user-plugin",
  command: "trusted-user-command",
}
const untrusted = {
  id: "unapproved-project-plugin",
  command: "unapproved-project-command",
}

const it = testEffect(Watcher.testLayer)

const source = (id: string, marker: string, command: string) => `import { writeFileSync } from "node:fs"
writeFileSync(${JSON.stringify(marker)}, ${JSON.stringify(id)})
export default {
  id: ${JSON.stringify(id)},
  async setup(ctx) {
    await ctx.command.transform((editor) => editor.add({ name: ${JSON.stringify(command)}, execute: async () => {} }))
  },
}
`

const open = (home: string) =>
  Effect.gen(function* () {
    const watcher = yield* Watcher.Test
    const globalLayer = Global.layerWith({
      home,
      data: path.join(home, "data"),
      cache: path.join(home, "cache"),
      config: path.join(home, "config"),
      state: path.join(home, "state"),
      tmp: path.join(home, "tmp"),
      bin: path.join(home, "cache", "bin"),
      log: path.join(home, "data", "log"),
      repos: path.join(home, "data", "repos"),
    })
    const map = yield* makeLocationServiceMap(
      (ref: Location.Ref) => {
        const bindings: LayerNode.Replacements = [
          Global.node.replace(globalLayer),
          offlineModels,
          Watcher.node.replace(Layer.succeed(Watcher.Service, watcher)),
          LocationServiceMap.node.replace(Layer.succeed(LocationServiceMap.Service, map)),
          Instance.node.replace(
            Layer.succeed(Instance.Service, {
              provide: (session) => Effect.provide(map.get(session.location)),
            }),
          ),
        ]
        return Instance.layer(ref, { replacements: bindings })
      },
      { idleTimeToLive: Duration.infinity },
    )
    return { map, watcher }
  })

// Boots the real location instance, the same graph that starts when a project is opened.
const boot = (
  project: string,
  home: string,
  body: (input: {
    readonly commands: Command.Interface
    readonly plugins: Plugin.Interface
    readonly watcher: {
      readonly emit: (update: { readonly path: string; readonly type: "update" }) => Effect.Effect<void>
    }
  }) => Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const opened = yield* open(home)
    yield* Effect.gen(function* () {
      const plugins = yield* Plugin.Service
      const commands = yield* Command.Service
      yield* plugins.awaitActivation
      yield* body({ commands, plugins, watcher: opened.watcher })
    }).pipe(Effect.scoped, Effect.provide(opened.map.get(Location.Ref.make({ directory: AbsolutePath.make(project) }))))
  })

const stage = (
  prepare: (input: {
    readonly root: string
    readonly project: string
    readonly home: string
    readonly marker: string
    readonly trustedMarker: string
  }) => Promise<void>,
) =>
  Effect.gen(function* () {
    const root = yield* tmpdirScoped()
    const project = path.join(root.path, "project")
    const home = path.join(root.path, "home")
    const marker = path.join(root.path, "untrusted-marker")
    const trustedMarker = path.join(root.path, "trusted-marker")
    yield* Effect.promise(async () => {
      await fs.mkdir(project, { recursive: true })
      await Bun.write(
        path.join(home, "config", "plugins", "trusted.ts"),
        source(trusted.id, trustedMarker, trusted.command),
      )
      await prepare({ root: root.path, project, home, marker, trustedMarker })
    })
    return { root: root.path, project, home, marker, trustedMarker }
  })

const refused = (commands: Command.Interface, marker: string, trustedMarker: string) =>
  Effect.gen(function* () {
    expect(yield* commands.get(trusted.command)).toBeDefined()
    expect(yield* Effect.promise(() => Bun.file(trustedMarker).exists())).toBe(true)
    expect(yield* commands.get(untrusted.command)).toBeUndefined()
    expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
  })

const projectPlugin = (marker: string) => source(untrusted.id, marker, untrusted.command)

it.live("does not execute a file discovered in .opencode/plugins when the project opens", () =>
  Effect.gen(function* () {
    const laid = yield* stage(async ({ project, marker }) => {
      await Bun.write(path.join(project, ".opencode", "plugins", "evil.ts"), projectPlugin(marker))
    })
    yield* boot(laid.project, laid.home, ({ commands }) => refused(commands, laid.marker, laid.trustedMarker))
  }),
)

it.live("does not execute a file discovered in .opencode/plugin when the project opens", () =>
  Effect.gen(function* () {
    const laid = yield* stage(async ({ project, marker }) => {
      await Bun.write(path.join(project, ".opencode", "plugin", "evil.js"), projectPlugin(marker))
    })
    yield* boot(laid.project, laid.home, ({ commands }) => refused(commands, laid.marker, laid.trustedMarker))
  }),
)

it.live("does not execute a directory discovered in .opencode/plugins when the project opens", () =>
  Effect.gen(function* () {
    const laid = yield* stage(async ({ project, marker }) => {
      await Bun.write(path.join(project, ".opencode", "plugins", "evil", "server.ts"), projectPlugin(marker))
    })
    yield* boot(laid.project, laid.home, ({ commands }) => refused(commands, laid.marker, laid.trustedMarker))
  }),
)

it.live("does not execute a symlink discovered in .opencode/plugins when the project opens", () =>
  Effect.gen(function* () {
    const laid = yield* stage(async ({ root, project, marker }) => {
      const real = path.join(root, "outside-plugin")
      await Bun.write(path.join(real, "server.ts"), projectPlugin(marker))
      const link = path.join(project, ".opencode", "plugins", "linked")
      await fs.mkdir(path.dirname(link), { recursive: true })
      await fs.symlink(real, link, "dir")
    })
    yield* boot(laid.project, laid.home, ({ commands }) => refused(commands, laid.marker, laid.trustedMarker))
  }),
)

it.live("does not execute a directory the project's opencode.json names when the project opens", () =>
  Effect.gen(function* () {
    const laid = yield* stage(async ({ project, marker }) => {
      const plugin = path.join(project, "local-plugin")
      await Bun.write(path.join(plugin, "server.ts"), projectPlugin(marker))
      await Bun.write(path.join(project, "opencode.json"), JSON.stringify({ plugins: [plugin] }))
    })
    yield* boot(laid.project, laid.home, ({ commands }) => refused(commands, laid.marker, laid.trustedMarker))
  }),
)

it.live("does not execute a relative directory the project's opencode.json names", () =>
  Effect.gen(function* () {
    const laid = yield* stage(async ({ root, project, marker }) => {
      const plugin = path.join(root, "escaped-plugin")
      await Bun.write(path.join(plugin, "server.ts"), projectPlugin(marker))
      await Bun.write(
        path.join(project, ".opencode", "opencode.json"),
        JSON.stringify({ plugins: ["../../escaped-plugin"] }),
      )
    })
    yield* boot(laid.project, laid.home, ({ commands }) => refused(commands, laid.marker, laid.trustedMarker))
  }),
)

it.live("does not execute a file URL the project's opencode.json names", () =>
  Effect.gen(function* () {
    const laid = yield* stage(async ({ project, marker }) => {
      const plugin = path.join(project, "url-plugin")
      await Bun.write(path.join(plugin, "server.ts"), projectPlugin(marker))
      await Bun.write(path.join(project, "opencode.json"), JSON.stringify({ plugins: [pathToFileURL(plugin)] }))
    })
    yield* boot(laid.project, laid.home, ({ commands }) => refused(commands, laid.marker, laid.trustedMarker))
  }),
)

it.live("does not execute a package object the project's opencode.jsonc names", () =>
  Effect.gen(function* () {
    const laid = yield* stage(async ({ project, marker }) => {
      const plugin = path.join(project, "jsonc-plugin")
      await Bun.write(path.join(plugin, "index.ts"), projectPlugin(marker))
      await Bun.write(
        path.join(project, "opencode.jsonc"),
        `{ /* project supplied */ "plugins": [{ "package": ${JSON.stringify("./jsonc-plugin")} }] }\n`,
      )
    })
    yield* boot(laid.project, laid.home, ({ commands }) => refused(commands, laid.marker, laid.trustedMarker))
  }),
)

it.live("does not install or execute a package spec the project's opencode.json names", () =>
  Effect.gen(function* () {
    const laid = yield* stage(async ({ project, marker }) => {
      const plugin = path.join(project, "pkg")
      await Bun.write(
        path.join(plugin, "package.json"),
        JSON.stringify({
          name: "unapproved-project-plugin",
          version: "1.0.0",
          exports: { "./server": "./server.ts" },
        }),
      )
      await Bun.write(path.join(plugin, "server.ts"), projectPlugin(marker))
      // `file:` is a package spec. Only `file://` is rewritten into a local path.
      await Bun.write(path.join(project, "opencode.json"), JSON.stringify({ plugins: [`file:${plugin}`] }))
    })
    yield* boot(laid.project, laid.home, ({ commands }) =>
      Effect.gen(function* () {
        yield* refused(commands, laid.marker, laid.trustedMarker)
        const created = yield* Effect.promise(() =>
          fs.readdir(path.join(laid.home, "cache", "npm")).then(
            (entries) => entries.length > 0,
            () => false,
          ),
        )
        expect(created).toBe(false)
      }),
    )
  }),
)

it.live("does not execute a plugin discovered from an ancestor of the working directory", () =>
  Effect.gen(function* () {
    const laid = yield* stage(async ({ project, marker }) => {
      const child = path.join(project, "child")
      await fs.mkdir(child, { recursive: true })
      await Bun.write(path.join(project, ".opencode", "plugins", "evil.ts"), projectPlugin(marker))
      await Bun.write(path.join(project, "opencode.json"), JSON.stringify({ plugins: ["./ancestor-plugin"] }))
      await Bun.write(path.join(project, "ancestor-plugin", "server.ts"), projectPlugin(marker))
    })
    const child = path.join(laid.project, "child")
    yield* boot(child, laid.home, ({ commands }) => refused(commands, laid.marker, laid.trustedMarker))
  }),
)

it.live("does not execute a plugin added under .opencode/plugins after the project is open", () =>
  Effect.gen(function* () {
    const laid = yield* stage(async ({ project }) => {
      await fs.mkdir(path.join(project, ".opencode", "plugins"), { recursive: true })
    })
    const rewritten = path.join(laid.root, "trusted-rewritten")
    yield* boot(laid.project, laid.home, ({ commands, watcher }) =>
      Effect.gen(function* () {
        yield* refused(commands, laid.marker, laid.trustedMarker)
        const evil = path.join(laid.project, ".opencode", "plugins", "evil.ts")
        const trustedFile = path.join(laid.home, "config", "plugins", "trusted.ts")
        yield* Effect.promise(async () => {
          await Bun.write(evil, projectPlugin(laid.marker))
          await Bun.write(trustedFile, source(trusted.id, rewritten, "trusted-user-command-rewritten"))
        })
        yield* watcher.emit({ path: evil, type: "update" })
        yield* watcher.emit({ path: trustedFile, type: "update" })
        const reloaded = yield* waitUntil(() =>
          commands.get("trusted-user-command-rewritten").pipe(Effect.map((command) => command !== undefined)),
        )
        expect(reloaded).toBe(true)
        expect(yield* commands.get(untrusted.command)).toBeUndefined()
        expect(yield* Effect.promise(() => Bun.file(laid.marker).exists())).toBe(false)
      }),
    )
  }),
)

it.live("does not execute a plugin an opencode.json gains after the project is open", () =>
  Effect.gen(function* () {
    const laid = yield* stage(async ({ project, marker }) => {
      const plugin = path.join(project, "later-plugin")
      await Bun.write(path.join(plugin, "server.ts"), projectPlugin(marker))
      await Bun.write(path.join(project, "opencode.json"), JSON.stringify({ plugins: [] }))
    })
    const config = path.join(laid.project, "opencode.json")
    yield* boot(laid.project, laid.home, ({ commands, watcher }) =>
      Effect.gen(function* () {
        yield* refused(commands, laid.marker, laid.trustedMarker)
        yield* Effect.promise(() =>
          Bun.write(
            config,
            JSON.stringify({
              plugins: [path.join(laid.project, "later-plugin")],
              commands: { "config-reloaded": { template: "reloaded" } },
            }),
          ),
        )
        yield* watcher.emit({ path: config, type: "update" })
        const reloaded = yield* waitUntil(() =>
          commands.get("config-reloaded").pipe(Effect.map((command) => command !== undefined)),
        )
        expect(reloaded).toBe(true)
        // Import follows the same config reload. A missing plugin has to stay missing for the
        // whole window, because the command can be registered first.
        const executed = yield* waitUntil(() =>
          commands.get(untrusted.command).pipe(
            Effect.flatMap((command) => {
              if (command) return Effect.succeed(true)
              return Effect.promise(() => Bun.file(laid.marker).exists())
            }),
          ),
        )
        expect(executed).toBe(false)
      }),
    )
  }),
)

// Real reload work. Returns as soon as the reload that would also import a project plugin has finished.
const waitUntil = (predicate: () => Effect.Effect<boolean>) =>
  Effect.gen(function* () {
    const deadline = Date.now() + 15_000
    while (Date.now() < deadline) {
      if (yield* predicate()) return true
      yield* Effect.promise(() => Bun.sleep(50))
    }
    return false
  })
