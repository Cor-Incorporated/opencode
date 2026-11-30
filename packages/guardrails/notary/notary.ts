// Notary daemon (Cor-Incorporated/opencode#407, PR A): keeps, outside what a session's tools can write, which SHA-256
// of a project's plugin state the opencode process itself wrote, and answers whether a hash is one of them.
//
// `record` is accepted only from the opencode process. The peer of the connection is read from the kernel (./peer.ts)
// and (a) its pid must be the pid the message names, (b) the executable of that pid must be the configured opencode
// binary, and (c) its code-signing UUID must be the enrolled one. A shell child cannot forge a socket peer. `verify`
// is unauthenticated. Memory is the trust root; ./store.ts keeps a copy for the next start and answers "record broken"
// for a copy that does not verify instead of trusting it.
//
// Protocol, one JSON object per connection on a unix socket; the answer is one JSON line, then the daemon closes:
//   {"op":"record","pid":<n>,"project":"…","sha256":"…"}  →  {"ok":true|false,"reason":"…"}
//   {"op":"verify","project":"…","sha256":"…"}             →  {"ok":true|false,"reason":"…"}
// A caller sends its object and may end its write side; the daemon answers as soon as the object parses, and closes a
// connection that has not produced one within `idleMs`. Run with `bun notary.ts [--enroll]`: launchd starts it
// (notary/install.ts writes the plist and the config). Node cannot run it: it has no ffi.
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createConnection, createServer } from "node:net"
import os from "node:os"
import path from "node:path"
import type { Socket } from "node:net"
import { executableOf, peerOf } from "./peer.ts"
import { openStore } from "./store.ts"
import type { Peer } from "./peer.ts"
import type { Store } from "./store.ts"

// A connection that has not produced its object by then is closed: the daemon never waits on a silent peer.
const IDLE_MS = 1000
const MAX_INPUT = 16 * 1024
const MAX_PROJECT = 4096
const SHA256 = /^[0-9a-f]{64}$/
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

export type Options = {
  configPath: string
  recordsDir: string
  socketPath: string
  /** Without an enrolled uuid, learn it from the first peer that passes (a) and (b) and write it to the config. */
  enroll: boolean
  idleMs: number
}

export type Config = { executable: string; uuid?: string }

export type Notary = { close: () => Promise<void> }

type RecordRequest = { op: "record"; pid: number; project: string; sha256: string }
type Request = RecordRequest | { op: "verify"; project: string; sha256: string }
type Response = { ok: boolean; reason: string }
type Context = { options: Options; config: Config; store: Store; uuid?: string }
type Log = (line: string) => void

const silent = () => {}
const BAD_REQUEST: Response = { ok: false, reason: "bad request" }

/** The paths under `~/.opencode-2` (the live `opencode2` wrapper's XDG dirs); `XDG_STATE_HOME` moves the socket as given. */
export function resolveOptions(env: Record<string, string | undefined>, args: string[], idleMs = IDLE_MS): Options {
  const unknown = args.find((arg) => arg !== "--enroll")
  if (unknown !== undefined) throw new Error(`unknown argument ${unknown}`)
  const base = path.join(env.HOME ?? os.homedir(), ".opencode-2")
  return {
    configPath: path.join(base, "libexec", "notary.json"),
    recordsDir: path.join(base, "libexec", "records"),
    socketPath: path.join(env.XDG_STATE_HOME ?? path.join(base, "state"), "opencode", "guardrails", "notary.sock"),
    enroll: args.includes("--enroll"),
    idleMs,
  }
}

export function readConfig(file: string): Config {
  let value: unknown
  try {
    value = JSON.parse(readFileSync(file, "utf8"))
  } catch (error) {
    throw new Error(`${file} cannot be read (${(error as Error).message}); run notary/install.ts`)
  }
  const config = value as { executable?: unknown; uuid?: unknown } | null
  if (typeof config?.executable !== "string" || !path.isAbsolute(config.executable))
    throw new Error(`${file}: "executable" must be an absolute path`)
  if (!existsSync(config.executable)) throw new Error(`${file}: executable ${config.executable} does not exist`)
  if (config.uuid !== undefined && (typeof config.uuid !== "string" || !UUID.test(config.uuid)))
    throw new Error(`${file}: "uuid" is not a UUID`)
  return {
    executable: realpathSync.native(config.executable),
    ...(config.uuid === undefined ? {} : { uuid: config.uuid.toUpperCase() }),
  }
}

export function writeConfig(file: string, config: Config) {
  mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmp, file)
}

export async function startNotary(options: Options, log: Log = silent): Promise<Notary> {
  if (process.platform !== "darwin")
    throw new Error("the notary daemon needs macOS: LOCAL_PEERPID and LOCAL_PEERUUID are macOS options")
  const config = readConfig(options.configPath)
  const store = openStore(options.recordsDir)
  await removeStaleSocket(options.socketPath)
  mkdirSync(path.dirname(options.socketPath), { recursive: true })
  const context: Context = { options, config, store, uuid: config.uuid }
  const sockets = new Set<Socket>()
  const server = createServer((socket) => serve(socket, context, sockets, log))
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(options.socketPath, () => resolve())
  })
  log(
    `notary: listening on ${options.socketPath}; executable ${config.executable}; ${
      context.uuid ? `enrolled ${context.uuid}` : options.enroll ? "enrolling" : "not enrolled"
    }; broken copies: ${store.brokenCount}`,
  )
  return {
    async close() {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      rmSync(options.socketPath, { force: true })
    },
  }
}

/** A leftover at the socket path (a daemon that was killed) goes, unless something still answers there. */
async function removeStaleSocket(file: string) {
  if (!existsSync(file)) return
  if (statSync(file).isDirectory()) throw new Error(`${file} is a directory`)
  if (await listening(file)) throw new Error(`${file} is served by another notary daemon`)
  rmSync(file)
}

function listening(file: string) {
  return new Promise<boolean>((resolve) => {
    const socket = createConnection(file)
    socket.once("connect", () => {
      socket.destroy()
      resolve(true)
    })
    socket.once("error", () => resolve(false))
  })
}

function serve(socket: Socket, context: Context, sockets: Set<Socket>, log: Log) {
  // Read at once: the executable is looked up through the peer's pid, which has to exist for that
  const peer = attempt(() => peerOf(socket))
  const deadline = setTimeout(() => socket.destroy(), context.options.idleMs)
  deadline.unref()
  sockets.add(socket)
  let input = ""
  let answered = false
  const finish = (response: Response) => {
    answered = true
    socket.end(`${JSON.stringify(response)}\n`)
  }
  socket.setEncoding("utf8")
  socket.on("data", (chunk) => {
    if (answered) return
    input += String(chunk)
    const request = requestOf(input)
    if (request === undefined && Buffer.byteLength(input) <= MAX_INPUT) return
    finish(request !== undefined && request !== "bad" ? handle(request, peer, context, log) : BAD_REQUEST)
  })
  socket.on("end", () => {
    if (!answered) finish(BAD_REQUEST)
  })
  socket.on("close", () => {
    clearTimeout(deadline)
    sockets.delete(socket)
  })
  // A peer that vanished before its answer arrived has nothing left to answer
  socket.on("error", () => {})
}

function attempt<T>(read: () => T): T | undefined {
  try {
    return read()
  } catch {
    return undefined
  }
}

/** undefined while the text is not yet one JSON value; "bad" for a value that is not a request. */
function requestOf(text: string): Request | "bad" | undefined {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return undefined
  }
  const request = value as { op?: unknown; pid?: unknown; project?: unknown; sha256?: unknown } | null
  if (request === null || typeof request.op !== "string") return "bad"
  if (!validHashes(request)) return "bad"
  if (request.op === "verify") return { op: "verify", project: request.project, sha256: request.sha256 }
  if (
    request.op === "record" &&
    typeof request.pid === "number" &&
    Number.isSafeInteger(request.pid) &&
    request.pid > 0
  )
    return { op: "record", project: request.project, sha256: request.sha256, pid: request.pid }
  return "bad"
}

function validHashes(request: { project?: unknown; sha256?: unknown }): request is { project: string; sha256: string } {
  if (typeof request.project !== "string" || request.project.length === 0 || request.project.length > MAX_PROJECT)
    return false
  return typeof request.sha256 === "string" && SHA256.test(request.sha256)
}

function handle(request: Request, peer: Peer | undefined, context: Context, log: Log): Response {
  if (request.op === "verify") return verify(request.project, request.sha256, context.store)
  return record(request, peer, context, log)
}

function verify(project: string, sha256: string, store: Store): Response {
  if (store.broken(project)) return { ok: false, reason: "record broken" }
  return store.has(project, sha256) ? { ok: true, reason: "recorded" } : { ok: false, reason: "unknown" }
}

function record(request: RecordRequest, peer: Peer | undefined, context: Context, log: Log): Response {
  if (context.uuid === undefined && !context.options.enroll) return { ok: false, reason: "not enrolled" }
  if (context.store.broken(request.project)) return { ok: false, reason: "record broken" }
  if (peer === undefined) return { ok: false, reason: "peer unknown" }
  if (peer.pid !== request.pid) return { ok: false, reason: "pid mismatch" }
  if (executableOf(peer.pid) !== context.config.executable) return { ok: false, reason: "executable mismatch" }
  if (context.uuid === undefined) return enroll(request, peer, context, log)
  if (peer.uuid !== context.uuid) return { ok: false, reason: "uuid mismatch" }
  return recorded(request, peer.pid, context.store, log)
}

/** The first peer that passes (a) and (b) is the opencode binary: its uuid is kept, in memory and in the config. */
function enroll(request: RecordRequest, peer: Peer, context: Context, log: Log): Response {
  try {
    writeConfig(context.options.configPath, { ...context.config, uuid: peer.uuid })
  } catch (error) {
    log(`notary: enrolling ${peer.uuid} from pid ${peer.pid} failed: ${(error as Error).message}`)
    return { ok: false, reason: "enroll failed" }
  }
  context.uuid = peer.uuid
  log(`notary: enrolled ${peer.uuid} from pid ${peer.pid} (${context.config.executable})`)
  return recorded(request, peer.pid, context.store, log)
}

function recorded(request: RecordRequest, pid: number, store: Store, log: Log): Response {
  try {
    store.add(request.project, request.sha256, pid)
  } catch (error) {
    // Memory is the trust root; after the next start this hash answers "unknown" rather than being trusted
    log(`notary: the copy of ${request.project} was not written: ${(error as Error).message}`)
  }
  return { ok: true, reason: "recorded" }
}

async function run(log: Log) {
  try {
    return await startNotary(resolveOptions(process.env, process.argv.slice(2)), log)
  } catch (error) {
    log(`notary: ${(error as Error).message}`)
  }
}

async function main() {
  const log: Log = (line) => process.stderr.write(`${new Date().toISOString()} ${line}\n`)
  const notary = await run(log)
  if (notary === undefined) return process.exit(1)
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.once(signal, () => void notary.close().then(() => process.exit(0)))
}

if (import.meta.main) void main()
