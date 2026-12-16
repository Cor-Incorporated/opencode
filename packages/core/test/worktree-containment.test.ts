import { expect } from "bun:test"
import { Effect, Exit } from "effect"
import fs from "fs/promises"
import path from "path"
import { Database } from "@opencode/core/database/database"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { OpenCodeTools } from "@opencode/core/tool/plugin/opencode"
import { Worktree } from "@opencode/core/worktree"
import { WorktreeStrategies } from "@opencode/core/worktree/strategies"
import { WorktreeTable } from "@opencode/core/worktree/sql"
import { FSUtil } from "@opencode/util/fs-util"
import { initRepo } from "./fixture/git"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { executeTool, toolIdentity, type ToolExecution } from "./lib/tool"
import { makePluginTestLayer } from "./plugin/fixture"

// Filled in by the test before any create call. Approval of a path outside this parent is denied,
// so a check that authorizes one directory and then writes another still leaves the write in place.
const allowedParent = { path: "" }

const it = testEffect(
  makePluginTestLayer(
    permissionLayer({
      allows: () => Effect.succeed(false),
      assert: (input) => {
        if (input.action !== "edit" && input.action !== "external_directory") return Effect.void
        if (!allowedParent.path) return Effect.void
        const escaped = input.resources.some((resource) => !resourceInside(allowedParent.path, resource))
        if (!escaped) return Effect.void
        return Effect.fail(new Permission.CorrectedError({ feedback: "outside worktree parent" }))
      },
    }),
  ),
)

it.live("does not check out a worktree or run its startup script outside the configured parent", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const sessions = yield* Session.Service
    const location = yield* Location.Service
    const strategies = yield* WorktreeStrategies.Service
    const database = yield* Database.Service
    const sandbox = yield* tmpdirScoped()
    const parent = path.join(sandbox.path, "trees")
    const outside = path.join(sandbox.path, "outside")
    const marker = path.join(sandbox.path, "startup-cwd.txt")
    yield* Effect.promise(async () => {
      await fs.mkdir(parent)
      await fs.mkdir(outside)
      await initRepo(location.directory)
    })
    allowedParent.path = parent
    const file = marker.replaceAll("\\", "/")
    const command = `bun -e "const f='${file}'; const prev=await Bun.file(f).text().catch(()=>''); await Bun.write(f, prev+process.cwd()+'\\n')"`
    yield* database.db
      .insert(ProjectTable)
      .values({
        id: location.project.id,
        worktree: location.directory,
        sandboxes: [],
        commands: { start: command },
        time_created: 1,
        time_updated: 1,
      })
      .onConflictDoUpdate({
        target: ProjectTable.id,
        set: { worktree: location.directory, commands: { start: command } },
      })
      .run()
      .pipe(Effect.orDie)
    yield* database.db
      .insert(WorktreeTable)
      .values({ project_id: location.project.id, directory: location.directory })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* strategies.transform((editor) => editor.configure({ directory: AbsolutePath.make(parent) }))
    yield* OpenCodeTools.Plugin.effect(yield* PluginHost.make(plugins, "test"))
    const session = yield* sessions.create({ location: Location.Ref.make({ directory: location.directory }) })
    const registry = yield* Tool.Service
    const destinations = {
      absolute: path.join(outside, "absolute"),
      parents: path.join(outside, "parents"),
      nested: path.join(outside, "nested"),
      trimmed: path.join(outside, "trimmed"),
      service: path.join(outside, "service"),
    }
    const names = {
      absolute: destinations.absolute,
      parents: path.relative(parent, destinations.parents),
      nested: path.join("nested", path.relative(path.join(parent, "nested"), destinations.nested)),
      trimmed: ` ${path.relative(parent, destinations.trimmed)} `,
    }

    const violations: string[] = []
    const tool = (name: string) =>
      executeTool(registry, {
        sessionID: session.id,
        ...toolIdentity,
        call: {
          type: "tool-call",
          id: `call-${name}`,
          name: "execute",
          input: { code: `return await tools.opencode.worktree_create(${JSON.stringify({ name })})` },
        },
      }).pipe(Effect.exit)
    for (const [label, name] of Object.entries(names)) {
      const exit = yield* tool(name)
      const directory = directoryFrom(exit)
      if (directory && !FSUtil.contains(parent, directory))
        violations.push(`${label} returned ${directory}`)
    }
    // Same join the HTTP create route reaches: the payload's name is not a separate code path from the tool.
    const created = yield* (yield* Worktree.Service)
      .create(
        {
          projectID: location.project.id,
          name: path.relative(parent, destinations.service),
        },
        strategies,
      )
      .pipe(Effect.exit)
    if (Exit.isSuccess(created) && !FSUtil.contains(parent, created.value.directory))
      violations.push(`service name returned ${created.value.directory}`)

    yield* Effect.promise(async () => {
      for (const [label, target] of Object.entries(destinations)) {
        if (await present(target)) violations.push(`${label} wrote ${target}`)
      }
      const recorded = await fs.readFile(marker, "utf8").catch(() => "")
      for (const line of recorded.split("\n").filter((line) => line.length > 0)) {
        if (!FSUtil.contains(parent, line)) violations.push(`startup script ran in ${line}`)
      }
    })
    expect(violations).toEqual([])
  }),
)

function directoryFrom(exit: Exit.Exit<ToolExecution, unknown>) {
  if (Exit.isFailure(exit)) return
  const content = exit.value.content
  const text = content?.[0]?.type === "text" ? content[0].text : ""
  if (!text || text.startsWith("Error")) return
  try {
    const parsed = JSON.parse(text) as { directory?: string }
    return parsed.directory
  } catch {
    return
  }
}

function resourceInside(parent: string, resource: string) {
  const bare = resource.replace(/[/\\]\*$/, "")
  if (bare === "*" || bare.length === 0) return false
  return FSUtil.contains(parent, path.resolve(parent, bare))
}

function present(target: string) {
  return fs.stat(target).then(
    () => true,
    () => false,
  )
}
