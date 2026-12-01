// Writes the launchd plist and the daemon config of this machine and prints the launchctl commands
// (Cor-Incorporated/opencode#407, PR A). Nothing is installed or started here: bootstrapping the agent is the
// owner's step, and this script never runs launchctl.
//
//   bun packages/guardrails/notary/install.ts [--executable <path>] [--uuid <uuid>] [--enroll] [--bun <path>] [--home <dir>]
//
//   --executable  the opencode binary whose processes may `record` (default: $OPENCODE_BIN_PATH); its real path is
//                 written, because that is what the daemon reads from the peer's pid
//     --uuid      the UUID of that binary, when it is already known; the daemon can learn it instead (--enroll)
//    --enroll     the daemon starts with --enroll and keeps the UUID of the first peer that passes (a) and (b);
//                 remove it once the UUID is enrolled, so that a new build is refused, not adopted
//       --bun     the bun that runs the daemon (default: the bun running this script; Node has no ffi)
//      --home     the home directory the paths hang off (default: this user's)
//
// The plist always carries `XDG_STATE_HOME`: the install shell's value, else the launcher's default `~/.local/state`
// (bin/opencode-guardrails), which is where sessions started through it connect. Run this script from the same
// environment as the sessions.
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { readConfig } from "./notary.ts"

export const LABEL = "com.cor-incorporated.opencode-guardrails-notary"

export type InstallInput = {
  home: string
  /**
   * `XDG_STATE_HOME` of the install shell, when it sets one: the daemon must listen where the sessions connect. Unset,
   * the launcher's default is written (`~/.local/state`, which bin/opencode-guardrails sets for every session), never
   * the daemon's own fallback: sessions started through the launcher would not find that socket.
   */
  state: string | undefined
  executable: string
  bun: string
  uuid?: string
  enroll: boolean
  uid: number
}

export type Plan = {
  plistPath: string
  plist: string
  configPath: string
  config: string
  socketPath: string
  logPath: string
  commands: string[]
}

const xml = (text: string) =>
  text.replace(/[&<>"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char] ?? char)

export function planInstall(input: InstallInput): Plan {
  const libexec = path.join(input.home, ".opencode-2", "libexec")
  const state = input.state ?? path.join(os.homedir(), ".local", "state")
  const plistPath = path.join(input.home, "Library", "LaunchAgents", `${LABEL}.plist`)
  const logPath = path.join(libexec, "notary.log")
  const socketPath = path.join(state, "opencode", "guardrails", "notary.sock")
  const daemon = fileURLToPath(new URL("./notary.ts", import.meta.url))
  const template = readFileSync(new URL(`./${LABEL}.plist.tmpl`, import.meta.url), "utf8")
  const values: Record<string, string> = {
    BUN: xml(realpathSync(input.bun)),
    DAEMON: xml(daemon),
    ENROLL: input.enroll ? "\n    <string>--enroll</string>" : "",
    HOME: xml(input.home),
    STATE: xml(state),
    LOG: xml(logPath),
  }
  const plist = template.replace(/\{\{([A-Z]+)\}\}/g, (placeholder, name: string) => {
    const value = values[name]
    if (value === undefined) throw new Error(`${placeholder} in the plist template has no value`)
    return value
  })
  const target = `gui/${input.uid}/${LABEL}`
  return {
    plistPath,
    plist,
    configPath: path.join(libexec, "notary.json"),
    config: `${JSON.stringify(
      { executable: realpathSync(input.executable), ...(input.uuid === undefined ? {} : { uuid: input.uuid }) },
      null,
      2,
    )}\n`,
    socketPath,
    logPath,
    commands: [
      `launchctl bootstrap gui/${input.uid} ${plistPath}`,
      `launchctl print ${target}`,
      `launchctl kickstart -k ${target}`,
      `launchctl bootout ${target}`,
    ],
  }
}

/** Writes both files and has launchd's own parser (`plutil -lint`) read the plist back. */
export function applyInstall(plan: Plan) {
  mkdirSync(path.dirname(plan.plistPath), { recursive: true, mode: 0o700 })
  mkdirSync(path.dirname(plan.configPath), { recursive: true, mode: 0o700 })
  writeFileSync(plan.configPath, plan.config, { mode: 0o600 })
  writeFileSync(plan.plistPath, plan.plist)
  const lint = Bun.spawnSync(["/usr/bin/plutil", "-lint", plan.plistPath])
  if (lint.exitCode !== 0)
    throw new Error(`${plan.plistPath} is not a plist launchd can load: ${lint.stdout.toString()}`)
}

/** The uuid of an existing config, kept only when it names the same binary (another build has another uuid). */
function keptUuid(configPath: string, executable: string) {
  let existing
  try {
    existing = readConfig(configPath)
  } catch {
    return undefined
  }
  return existing.executable === executable ? existing.uuid : undefined
}

function argument(args: string[], name: string) {
  const index = args.indexOf(name)
  return index === -1 ? undefined : args[index + 1]
}

async function main() {
  const args = process.argv.slice(2)
  const home = argument(args, "--home") ?? os.homedir()
  const configPath = path.join(home, ".opencode-2", "libexec", "notary.json")
  const executable = argument(args, "--executable") ?? process.env.OPENCODE_BIN_PATH
  const bun = argument(args, "--bun") ?? (process.versions.bun ? process.execPath : undefined)
  if (executable === undefined || bun === undefined) {
    process.stderr.write("install: pass --executable <opencode binary>; run this script with bun, or pass --bun\n")
    process.exitCode = 1
    return
  }
  const uuid = argument(args, "--uuid") ?? keptUuid(configPath, realpathSync(executable))
  try {
    const plan = planInstall({
      home,
      state: process.env.XDG_STATE_HOME,
      executable,
      bun,
      uuid,
      enroll: args.includes("--enroll"),
      uid: process.getuid?.() ?? 0,
    })
    applyInstall(plan)
    process.stdout.write(report(plan, uuid, args.includes("--enroll")))
  } catch (error) {
    process.stderr.write(`install: ${(error as Error).message}\n`)
    process.exitCode = 1
  }
}

function report(plan: Plan, uuid: string | undefined, enroll: boolean) {
  return [
    `wrote ${plan.plistPath}`,
    `wrote ${plan.configPath}`,
    `the daemon listens on ${plan.socketPath} and logs to ${plan.logPath}`,
    uuid === undefined
      ? enroll
        ? "no uuid yet: the first qualifying peer enrolls it; run this script again without --enroll afterwards"
        : 'no uuid and no --enroll: record is refused with "not enrolled" until one is enrolled'
      : `enrolled uuid ${uuid}`,
    "start (owner's step; this script runs none of these):",
    ...plan.commands.map((command) => `  ${command}`),
    "",
  ].join("\n")
}

if (import.meta.main) void main()
