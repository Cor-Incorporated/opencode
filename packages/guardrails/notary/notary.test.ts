// Notary daemon tests (Cor-Incorporated/opencode#407, PR A).
//
// The peer checks need macOS socket options (LOCAL_PEERPID, LOCAL_PEERUUID) read through bun:ffi, so those tests
// run on darwin only and are reported as skipped elsewhere; the path, store and install-plan tests run anywhere.
// The daemon is started in-process on a temp home: nothing under the real ~/.opencode-2 is read or written. Each test
// names the rule it proves and fails without it (the mutation is in a comment beside it).
import { afterAll, describe, expect, test } from "bun:test"
import { createHmac } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { connect, createServer } from "node:net"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { LABEL, applyInstall, planInstall } from "./install.ts"
import { resolveOptions, startNotary, writeConfig } from "./notary.ts"
import { executableOf, peerOf } from "./peer.ts"
import { openStore, projectHash } from "./store.ts"
import type { Options } from "./notary.ts"
import type { Peer } from "./peer.ts"

const PROJECT = "/Users/example/project"
const OTHER_PROJECT = "/Users/example/other"
const HASH = "a".repeat(64)
const OTHER = "b".repeat(64)
const OTHER_UUID = "00000000-0000-0000-0000-000000000000"
const BUN = realpathSync(process.execPath)
const DAEMON = fileURLToPath(new URL("./notary.ts", import.meta.url))
const IDLE_MS = 1000
const UUID = /^[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12}$/
const BAD_REQUEST = { ok: false, reason: "bad request" }

type Answer = { ok: boolean; reason: string }
type Request =
  | { op: "record"; pid: number; project: string; sha256: string }
  | { op: "verify"; project: string; sha256: string }

// Short name: a unix socket path is limited to 103 bytes and the OS temp dir is long already
const homes: string[] = []
function home() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "n-"))
  homes.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of homes) rmSync(dir, { recursive: true, force: true })
})

function options(home: string, args: string[] = []): Options {
  return resolveOptions({ HOME: home, XDG_STATE_HOME: path.join(home, "s") }, args)
}

function config(home: string, value: { executable: string; uuid?: string }) {
  writeConfig(resolveOptions({ HOME: home }, []).configPath, value)
}

const record = (project: string, sha256: string, pid = process.pid): Request => ({ op: "record", pid, project, sha256 })
const verify = (project: string, sha256: string): Request => ({ op: "verify", project, sha256 })

/** One connection: the request, then the answer and the time until the daemon closed. */
function ask(socketPath: string, request: unknown) {
  return new Promise<{ answer: Answer; ms: number }>((resolve, reject) => {
    const started = performance.now()
    const socket = connect(socketPath)
    let text = ""
    socket.setEncoding("utf8")
    socket.on("connect", () => socket.end(JSON.stringify(request)))
    socket.on("data", (chunk: string) => (text += chunk))
    socket.on("error", reject)
    socket.on("close", () => resolve({ answer: JSON.parse(text), ms: performance.now() - started }))
  })
}

async function withNotary<T>(
  opts: Options,
  fn: (socketPath: string) => Promise<T>,
  log: (line: string) => void = () => {},
) {
  const notary = await startNotary(opts, log)
  try {
    return await fn(opts.socketPath)
  } finally {
    await notary.close()
  }
}

/** This process as a socket peer, as the daemon reads it: a throwaway listener in this process. */
function ownPeer(): Promise<Peer> {
  const file = path.join(home(), "p.sock")
  const found = Promise.withResolvers<Peer>()
  const server = createServer((socket) => {
    socket.end()
    server.close()
    try {
      found.resolve(peerOf(socket))
    } catch (error) {
      found.reject(error)
    }
  })
  server.on("error", found.reject)
  server.listen(file, () => {
    const client = connect(file)
    client.on("error", found.reject)
  })
  return found.promise
}

/** A daemon on `dir` recorded HASH from this process and stopped: its copy is what the next start loads. */
async function recordThenStop(dir: string) {
  config(dir, { executable: BUN, uuid: (await ownPeer()).uuid })
  const opts = options(dir)
  await withNotary(opts, async (socketPath) => {
    expect((await ask(socketPath, record(PROJECT, HASH))).answer).toEqual({ ok: true, reason: "recorded" })
  })
  return opts
}

describe("notary paths", () => {
  test("the socket is $XDG_STATE_HOME/opencode/guardrails/notary.sock (default ~/.opencode-2/state); config and copies under ~/.opencode-2/libexec", () => {
    // joined with path.join, as the code joins them: the separator is the platform's (CI runs this on Windows too)
    expect(resolveOptions({ HOME: "/h" }, [])).toEqual({
      configPath: path.join("/h", ".opencode-2", "libexec", "notary.json"),
      recordsDir: path.join("/h", ".opencode-2", "libexec", "records"),
      socketPath: path.join("/h", ".opencode-2", "state", "opencode", "guardrails", "notary.sock"),
      enroll: false,
      idleMs: IDLE_MS,
    })
    // a caller's XDG_STATE_HOME is honored as given
    expect(resolveOptions({ HOME: "/h", XDG_STATE_HOME: "/s" }, ["--enroll"])).toMatchObject({
      socketPath: path.join("/s", "opencode", "guardrails", "notary.sock"),
      enroll: true,
    })
    expect(() => resolveOptions({ HOME: "/h" }, ["--enroll", "--forever"])).toThrow("unknown argument --forever")
  })
})

describe("notary store", () => {
  test("a record is written as a copy without the source; the next start loads it as copy", () => {
    const dir = path.join(home(), "records")
    const store = openStore(dir)
    expect(store.has(PROJECT, HASH)).toBeUndefined()
    store.add(PROJECT, HASH, 7)
    expect(store.has(PROJECT, HASH)).toBe("memory")
    const file = path.join(dir, `${projectHash(PROJECT)}.json`)
    expect(readdirSync(dir).sort()).toEqual([".key", `${projectHash(PROJECT)}.json`])
    const copy = JSON.parse(readFileSync(file, "utf8"))
    expect(copy).toMatchObject({ version: 1, project: PROJECT })
    // the copy carries no source field (format version 1, unchanged)
    expect(copy.records).toEqual([{ sha256: HASH, at: expect.any(String), pid: 7 }])
    // mutation: a store that keeps nothing on disk → undefined after the reopen; one that loads a copy as memory → "memory"
    expect(openStore(dir).has(PROJECT, HASH)).toBe("copy")
  })

  test("a hash loaded from a copy is promoted by the next accepted record, not duplicated; a memory entry is left alone", () => {
    const dir = path.join(home(), "records")
    openStore(dir).add(PROJECT, HASH, 7)
    const file = path.join(dir, `${projectHash(PROJECT)}.json`)
    const store = openStore(dir)
    store.add(PROJECT, HASH, 8)
    // mutation: an add that leaves a copy entry as "copy" → the daemon would keep answering copy for a recorded hash
    expect(store.has(PROJECT, HASH)).toBe("memory")
    store.add(PROJECT, HASH, 9)
    // mutation: an add that appends the hash again → two entries; the copy keeps the first record's time and pid
    expect(JSON.parse(readFileSync(file, "utf8")).records).toEqual([{ sha256: HASH, at: expect.any(String), pid: 7 }])
    expect(store.has(PROJECT, OTHER)).toBeUndefined()
  })

  test("a rewritten copy is not loaded: its project is broken, here and under another name", () => {
    const dir = path.join(home(), "records")
    openStore(dir).add(PROJECT, HASH, 7)
    const file = path.join(dir, `${projectHash(PROJECT)}.json`)
    const copy = JSON.parse(readFileSync(file, "utf8"))
    copy.records[0].sha256 = OTHER
    writeFileSync(file, JSON.stringify(copy))
    // mutation: a store that loads what the file says → has(PROJECT, OTHER) is defined
    const store = openStore(dir)
    expect(store.has(PROJECT, OTHER)).toBeUndefined()
    expect(store.broken(PROJECT)).toBe(true)
    expect(store.brokenCount).toBe(1)
    // the same bytes under another project's name are not that project's records either
    writeFileSync(
      path.join(dir, `${projectHash(OTHER_PROJECT)}.json`),
      JSON.stringify({ ...copy, project: OTHER_PROJECT }),
    )
    const moved = openStore(dir)
    expect(moved.has(OTHER_PROJECT, OTHER)).toBeUndefined()
    expect(moved.broken(OTHER_PROJECT)).toBe(true)
    expect(moved.brokenCount).toBe(2)
  })

  test("only the newest 1024 hashes of a project are kept; an older one answers unknown", () => {
    const store = openStore(path.join(home(), "records"))
    for (let i = 0; i < 1025; i++) store.add(PROJECT, i.toString(16).padStart(64, "0"), 7)
    expect(store.has(PROJECT, (1024).toString(16).padStart(64, "0"))).toBe("memory")
    expect(store.has(PROJECT, "0".repeat(64))).toBeUndefined()
  })
})

describe.skipIf(process.platform !== "darwin")("notary daemon", () => {
  test("the kernel names the peer of a connection: this process, its uuid and its executable", async () => {
    const peer = await ownPeer()
    expect(peer.pid).toBe(process.pid)
    // mutation: option 0x2 read as the uuid → 4 bytes, not a uuid
    expect(peer.uuid).toMatch(UUID)
    expect(executableOf(peer.pid)).toBe(BUN)
    expect(executableOf(2147483000)).toBeUndefined()
  })

  test("a record from a peer whose executable is not the configured one is refused", async () => {
    const dir = home()
    // (a) and (c) hold for this process (its own pid, its own uuid): only (b) fails
    config(dir, { executable: "/usr/bin/true", uuid: (await ownPeer()).uuid })
    await withNotary(options(dir), async (socketPath) => {
      // mutation: rule (b) dropped → the record is accepted
      expect((await ask(socketPath, record(PROJECT, HASH))).answer).toEqual({
        ok: false,
        reason: "executable mismatch",
      })
      expect((await ask(socketPath, verify(PROJECT, HASH))).answer).toEqual({ ok: false, reason: "unknown" })
    })
  })

  test("a record whose pid is not the peer's pid is refused", async () => {
    const dir = home()
    config(dir, { executable: BUN, uuid: (await ownPeer()).uuid })
    await withNotary(options(dir), async (socketPath) => {
      // mutation: rule (a) dropped → accepted: the peer is the configured binary with the enrolled uuid
      expect((await ask(socketPath, record(PROJECT, HASH, process.pid + 1))).answer).toEqual({
        ok: false,
        reason: "pid mismatch",
      })
      expect((await ask(socketPath, record(PROJECT, HASH, process.ppid))).answer).toEqual({
        ok: false,
        reason: "pid mismatch",
      })
      expect((await ask(socketPath, verify(PROJECT, HASH))).answer).toEqual({ ok: false, reason: "unknown" })
    })
  })

  test("a record whose uuid is not the enrolled one is refused", async () => {
    const dir = home()
    config(dir, { executable: BUN, uuid: OTHER_UUID })
    await withNotary(options(dir), async (socketPath) => {
      // mutation: rule (c) dropped → accepted: (a) and (b) hold for this process
      expect((await ask(socketPath, record(PROJECT, HASH))).answer).toEqual({ ok: false, reason: "uuid mismatch" })
    })
  })

  test("without --enroll and without a uuid, record is refused as not enrolled; verify answers", async () => {
    const dir = home()
    config(dir, { executable: BUN })
    const opts = options(dir)
    await withNotary(opts, async (socketPath) => {
      // mutation: enrolling without the flag → accepted
      expect((await ask(socketPath, record(PROJECT, HASH))).answer).toEqual({ ok: false, reason: "not enrolled" })
      expect((await ask(socketPath, verify(PROJECT, HASH))).answer).toEqual({ ok: false, reason: "unknown" })
    })
    expect(JSON.parse(readFileSync(opts.configPath, "utf8"))).toEqual({ executable: BUN })
  })

  test("--enroll learns the uuid from the first qualifying peer; then record is accepted and verify answers", async () => {
    const dir = home()
    config(dir, { executable: BUN })
    const lines: string[] = []
    await withNotary(
      options(dir, ["--enroll"]),
      async (socketPath) => {
        expect((await ask(socketPath, record(PROJECT, HASH))).answer).toEqual({ ok: true, reason: "recorded" })
        expect((await ask(socketPath, verify(PROJECT, HASH))).answer).toEqual({ ok: true, reason: "recorded" })
        expect((await ask(socketPath, verify(PROJECT, OTHER))).answer).toEqual({ ok: false, reason: "unknown" })
        expect((await ask(socketPath, verify(OTHER_PROJECT, HASH))).answer).toEqual({ ok: false, reason: "unknown" })
      },
      (line) => lines.push(line),
    )
    // mutation: enroll keeps the uuid in memory only → the config has none
    const enrolled = JSON.parse(readFileSync(options(dir).configPath, "utf8"))
    expect(enrolled).toEqual({ executable: BUN, uuid: (await ownPeer()).uuid })
    expect(lines).toContain(`notary: enrolled ${enrolled.uuid} from pid ${process.pid} (${BUN})`)
    // a daemon started from that config, without --enroll, holds this process to the enrolled uuid. HASH, which it
    // has from the copy the first run wrote, answers copy until a record of this lifetime names it; OTHER is such a record
    await withNotary(options(dir), async (socketPath) => {
      expect((await ask(socketPath, verify(PROJECT, HASH))).answer).toEqual({ ok: false, reason: "copy" })
      expect((await ask(socketPath, record(PROJECT, OTHER))).answer).toEqual({ ok: true, reason: "recorded" })
      expect((await ask(socketPath, verify(PROJECT, OTHER))).answer).toEqual({ ok: true, reason: "recorded" })
    })
  })

  test("a rewritten copy is not trusted after a restart: the project answers record broken", async () => {
    const dir = home()
    config(dir, { executable: BUN, uuid: (await ownPeer()).uuid })
    const opts = options(dir)
    await withNotary(opts, (socketPath) => ask(socketPath, record(PROJECT, HASH)))
    const file = path.join(opts.recordsDir, `${projectHash(PROJECT)}.json`)
    const copy = JSON.parse(readFileSync(file, "utf8"))
    copy.records[0].sha256 = OTHER
    writeFileSync(file, JSON.stringify(copy))
    await withNotary(opts, async (socketPath) => {
      // mutation: a copy loaded without its HMAC compared → HASH answers recorded and OTHER is trusted
      expect((await ask(socketPath, verify(PROJECT, HASH))).answer).toEqual({ ok: false, reason: "record broken" })
      expect((await ask(socketPath, verify(PROJECT, OTHER))).answer).toEqual({ ok: false, reason: "record broken" })
      expect((await ask(socketPath, record(PROJECT, OTHER))).answer).toEqual({ ok: false, reason: "record broken" })
    })
  })

  test("after a restart, a hash that reached memory only through the copy answers copy, not recorded", async () => {
    const opts = await recordThenStop(home())
    await withNotary(opts, async (socketPath) => {
      // mutation: a copy loaded without its source (as "memory") → HASH answers recorded with no record in this lifetime
      expect((await ask(socketPath, verify(PROJECT, HASH))).answer).toEqual({ ok: false, reason: "copy" })
      expect((await ask(socketPath, verify(PROJECT, OTHER))).answer).toEqual({ ok: false, reason: "unknown" })
    })
  })

  test("after a restart, an accepted record of the same hash promotes it: verify answers recorded", async () => {
    const opts = await recordThenStop(home())
    await withNotary(opts, async (socketPath) => {
      expect((await ask(socketPath, verify(PROJECT, HASH))).answer).toEqual({ ok: false, reason: "copy" })
      expect((await ask(socketPath, record(PROJECT, HASH))).answer).toEqual({ ok: true, reason: "recorded" })
      // mutation: a record that leaves the copy entry as "copy" → a recorded hash still answers copy
      expect((await ask(socketPath, verify(PROJECT, HASH))).answer).toEqual({ ok: true, reason: "recorded" })
    })
    // and the copy holds one entry for it, not two
    const copy = JSON.parse(readFileSync(path.join(opts.recordsDir, `${projectHash(PROJECT)}.json`), "utf8"))
    expect(copy.records).toHaveLength(1)
  })

  test("a forged copy with a recomputed HMAC answers copy after the restart it caused, never recorded", async () => {
    const opts = await recordThenStop(home())
    // The attack this bound is for: the key sits beside the copies, so a session's tools read it, add a hash to a
    // copy and recompute its MAC as the daemon would, then bounce the daemon (launchd KeepAlive starts it again).
    // The MAC is recomputed here from the file format alone, as the attacker has nothing else.
    const file = path.join(opts.recordsDir, `${projectHash(PROJECT)}.json`)
    const rest = {
      version: 1,
      project: PROJECT,
      records: [
        ...JSON.parse(readFileSync(file, "utf8")).records,
        { sha256: OTHER, at: new Date().toISOString(), pid: process.pid },
      ],
    }
    const mac = createHmac("sha256", readFileSync(path.join(opts.recordsDir, ".key")))
      .update(`${rest.version}\n${rest.project}\n${JSON.stringify(rest.records)}`)
      .digest("hex")
    writeFileSync(file, JSON.stringify({ ...rest, mac }))
    await withNotary(opts, async (socketPath) => {
      // the forgery passes the HMAC (HASH answers copy, not record broken) and vouches nothing
      // mutation: a copy loaded as "memory" → OTHER answers recorded: a forged hash is vouched
      expect((await ask(socketPath, verify(PROJECT, OTHER))).answer).toEqual({ ok: false, reason: "copy" })
      expect((await ask(socketPath, verify(PROJECT, HASH))).answer).toEqual({ ok: false, reason: "copy" })
    })
  })

  test("verify answers a peer that is not opencode at all, with nothing enrolled", async () => {
    const dir = home()
    config(dir, { executable: "/usr/bin/true" })
    await withNotary(options(dir), async (socketPath) => {
      // mutation: verify behind the peer check → nc is refused
      const nc = Bun.spawn(["/usr/bin/nc", "-U", socketPath], {
        stdin: Buffer.from(`${JSON.stringify(verify(PROJECT, HASH))}\n`),
        stdout: "pipe",
        stderr: "pipe",
        timeout: 5000,
      })
      expect([await nc.exited, await nc.stderr.text()]).toEqual([0, ""])
      expect(await nc.stdout.text()).toBe(`${JSON.stringify({ ok: false, reason: "unknown" })}\n`)
    })
  })

  test("an unknown op, a malformed request and a bad hash are refused", async () => {
    const dir = home()
    config(dir, { executable: BUN, uuid: (await ownPeer()).uuid })
    await withNotary(options(dir), async (socketPath) => {
      // mutation: an op that is neither record nor verify falls through to record → not "bad request"
      for (const request of [
        { op: "sign", pid: process.pid, project: PROJECT, sha256: HASH },
        { op: "verify", project: PROJECT, sha256: "not-a-hash" },
        { op: "verify", project: "", sha256: HASH },
        { op: "record", pid: process.pid, project: PROJECT },
        { op: "record", pid: 0, project: PROJECT, sha256: HASH },
        [1, 2],
        "not json",
        "{",
      ]) {
        expect((await ask(socketPath, request)).answer, JSON.stringify(request)).toEqual(BAD_REQUEST)
      }
    })
  })

  test("answers within 100 ms and does not wait on a peer that sends nothing", async () => {
    const dir = home()
    config(dir, { executable: BUN, uuid: (await ownPeer()).uuid })
    await withNotary(options(dir), async (socketPath) => {
      // A silent peer on one connection while another asks. Timing-sensitive: the bound is the requirement's.
      const silent = connect(socketPath)
      silent.on("error", () => {})
      const first = await ask(socketPath, verify(PROJECT, HASH))
      expect(first.ms).toBeLessThan(100)
      expect(first.answer).toEqual({ ok: false, reason: "unknown" })
      const second = await ask(socketPath, record(PROJECT, HASH))
      expect(second.ms).toBeLessThan(100)
      expect(second.answer).toEqual({ ok: true, reason: "recorded" })
      // mutation: no idle deadline → the silent connection is never closed and the test times out
      const started = performance.now()
      await new Promise<void>((resolve) => silent.on("close", () => resolve()))
      expect(performance.now() - started).toBeLessThan(IDLE_MS * 3)
      // and the daemon still answers once the deadline has fired
      expect((await ask(socketPath, verify(PROJECT, HASH))).answer).toEqual({ ok: true, reason: "recorded" })
    })
  })

  test("a socket file left behind does not stop the next start; a served one does", async () => {
    const dir = home()
    config(dir, { executable: BUN, uuid: (await ownPeer()).uuid })
    const opts = options(dir)
    // the file a killed daemon leaves: a listener that is killed, not closed (a closed listener unlinks its socket)
    mkdirSync(path.dirname(opts.socketPath), { recursive: true })
    const holder = Bun.spawn(
      [process.execPath, fileURLToPath(new URL("./hold-socket.ts", import.meta.url)), opts.socketPath],
      {
        stdout: "ignore",
        stderr: "ignore",
      },
    )
    for (let i = 0; !existsSync(opts.socketPath) && i < 400; i++) await new Promise((done) => setTimeout(done, 5))
    expect(existsSync(opts.socketPath)).toBe(true)
    holder.kill("SIGKILL")
    await holder.exited
    expect(existsSync(opts.socketPath)).toBe(true)
    await withNotary(opts, async (socketPath) => {
      expect((await ask(socketPath, verify(PROJECT, HASH))).answer).toEqual({ ok: false, reason: "unknown" })
      // mutation: a start that unlinks a served socket → a second daemon takes the first one's place
      await expect(startNotary(opts)).rejects.toThrow("served by another notary daemon")
    })
  })

  test("the entry point starts from the environment, and SIGTERM stops it cleanly", async () => {
    const dir = home()
    config(dir, { executable: BUN })
    const opts = options(dir, ["--enroll"])
    const child = Bun.spawn([process.execPath, DAEMON, "--enroll"], {
      env: { HOME: dir, XDG_STATE_HOME: path.join(dir, "s"), PATH: process.env.PATH },
      stdout: "pipe",
      stderr: "pipe",
    })
    const deadline = performance.now() + 5000
    while (!existsSync(opts.socketPath) && performance.now() < deadline) await Bun.sleep(10)
    const answer = await ask(opts.socketPath, record(PROJECT, HASH))
    child.kill("SIGTERM")
    expect(await child.exited).toBe(0)
    expect(existsSync(opts.socketPath)).toBe(false)
    expect(answer.answer).toEqual({ ok: true, reason: "recorded" })
    const log = await child.stderr.text()
    expect(log).toContain(`notary: listening on ${opts.socketPath}`)
    expect(log).toContain(`notary: enrolled ${(await ownPeer()).uuid} from pid ${process.pid} (${BUN})`)
  })

  test("a config whose executable is relative or missing is not loaded", async () => {
    const dir = home()
    config(dir, { executable: "opencode" })
    await expect(startNotary(options(dir))).rejects.toThrow('"executable" must be an absolute path')
    config(dir, { executable: "/nonexistent/opencode" })
    await expect(startNotary(options(dir))).rejects.toThrow("does not exist")
    config(dir, { executable: BUN, uuid: "not-a-uuid" })
    await expect(startNotary(options(dir))).rejects.toThrow('"uuid" is not a UUID')
  })
})

describe.skipIf(process.platform !== "darwin")("notary install", () => {
  test("writes a plist launchd loads, with this machine's paths, and prints the commands without running them", () => {
    // a home with the characters of XML markup: every path goes through escaping
    const dir = path.join(home(), `a&b<c>"d'e`)
    mkdirSync(dir)
    const plan = planInstall({
      home: dir,
      state: undefined,
      executable: process.execPath,
      bun: process.execPath,
      enroll: true,
      uid: 501,
    })
    applyInstall(plan)
    // mutation: a placeholder left in the template, or a path not escaped → launchd refuses the file
    expect(plan.plist).not.toContain("{{")
    const loaded = JSON.parse(
      Bun.spawnSync(["/usr/bin/plutil", "-convert", "json", "-o", "-", plan.plistPath]).stdout.toString(),
    )
    expect(loaded.Label).toBe(LABEL)
    expect(loaded.KeepAlive).toBe(true)
    expect(loaded.ProgramArguments).toEqual([BUN, DAEMON, "--enroll"])
    // mutation: the daemon's own fallback (~/.opencode-2/state) written instead → sessions started through the
    // launcher, which sets XDG_STATE_HOME to ~/.local/state, never find the socket
    expect(loaded.EnvironmentVariables).toEqual({
      HOME: dir,
      XDG_STATE_HOME: path.join(os.homedir(), ".local", "state"),
    })
    expect(loaded.StandardErrorPath).toBe(path.join(dir, ".opencode-2", "libexec", "notary.log"))
    expect(plan.plistPath).toBe(path.join(dir, "Library", "LaunchAgents", `${LABEL}.plist`))
    expect(plan.socketPath).toBe(path.join(os.homedir(), ".local", "state", "opencode", "guardrails", "notary.sock"))
    expect(JSON.parse(readFileSync(plan.configPath, "utf8"))).toEqual({ executable: BUN })
    expect(plan.commands[0]).toBe(`launchctl bootstrap gui/501 ${plan.plistPath}`)
    // the script prints the commands and runs none of them
    const source = readFileSync(fileURLToPath(new URL("./install.ts", import.meta.url)), "utf8")
    expect(source).not.toMatch(/spawn\w*\([^)]*launchctl/s)
  })

  test("without --enroll the plist has no such argument; a known uuid goes into the config; the shell's XDG_STATE_HOME is the daemon's", () => {
    const plan = planInstall({
      home: home(),
      state: "/s",
      executable: process.execPath,
      bun: process.execPath,
      uuid: OTHER_UUID,
      enroll: false,
      uid: 501,
    })
    expect(plan.plist).not.toContain("--enroll")
    // mutation: the install shell's XDG_STATE_HOME not written into the plist → the daemon listens under the default
    expect(plan.plist).toMatch(/<key>XDG_STATE_HOME<\/key>\s*<string>\/s<\/string>/)
    expect(JSON.parse(plan.config)).toEqual({ executable: BUN, uuid: OTHER_UUID })
    expect(plan.socketPath).toBe("/s/opencode/guardrails/notary.sock")
  })
})
