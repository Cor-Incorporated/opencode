import { createHash, randomBytes } from "node:crypto"
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "path"

/**
 * The plugin's state (`state.json`) is a file in the project, and a shell can write it in more spellings than
 * guardrail-shell.ts can judge from its text (opencode#352, #354, ADR-012). So the guarantee does not come from
 * preventing every write: the plugin records what it wrote, outside the project, and trusts the state only while the
 * file still is what it recorded. This is the layer where the question is finite: the file changed, or it did not.
 *
 * All of it is synchronous `node:fs`, under a lock shared with the other processes that write the same state. An
 * `await` between reading the state and writing it lets two hooks that mark at once leave the file and the record
 * from different writes, and `Bun.file(path).text()` returned the content from before a resolved write of the same
 * path inside the 2.x server (measured 2026-11-29, Bun 1.4.4: the read was stale while `readFileSync` saw the new
 * bytes, same inode, same millisecond).
 */

/** The records live in the user's XDG state dir, outside every repo and not under `.opencode/` (opencode#354, 1). */
export function integrityDir(env: Record<string, string | undefined> = process.env, home = os.homedir()) {
  return path.join(env.XDG_STATE_HOME || path.join(home, ".local", "state"), "opencode", "guardrails")
}

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex")
// The lists of read and edited paths grow for as long as a project is used, so the state is allowed more than the
// kilobyte it starts with; a writer never writes more than a reader accepts.
const STATE_LIMIT = 16 << 20
const RECORD_LIMIT = 64 << 10
// The pauses between the looks at a pair that mismatches under the lock: a writer that does not take the lock may be
// between its two files, and is behind by microseconds as a rule; a rewrite is still there after all of them.
const PAUSES = [2, 5, 10, 20]
// How long a reader or writer waits for the lock of another process, and when a lock counts as left by a process
// that died holding it.
const LOCK_WAIT_MS = 1_000
const LOCK_STALE_MS = 2_000

/** The lock is held by another process and was not given up in time. */
export class StateBusy extends Error {}

// Windows answers these for a moment when another process has the file open (a reader between its open and its
// close, a scanner that looks at every new file); POSIX answers them for good, and a few retries cost nothing.
const TRANSIENT = ["EPERM", "EBUSY", "EACCES"]
/** Calls `fn` again, with a pause before each, while it fails with a transient error and tries remain. */
function retry<T>(tries: number, fn: () => T): T {
  for (let attempt = 0; ; attempt++) {
    try {
      return fn()
    } catch (error) {
      if (!TRANSIENT.includes(code(error)) || attempt >= tries) throw error
      pause(1)
    }
  }
}

/** A synchronous pause of a few milliseconds; only a read that has to look again, or wait for the lock, gets here. */
function pause(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

const code = (error: unknown) => (error as NodeJS.ErrnoException).code ?? "error"

/**
 * One record per project directory (opencode#354, 3), named by the directory's real path: two spellings of one
 * directory (a symlink such as /tmp → /private/tmp, or a case variant on a filesystem that folds case) share it,
 * while a worktree or a copy of the repo at another path has none. The path is taken as the OS reports it, with
 * nothing normalized: on POSIX a backslash is an ordinary character of a file name.
 */
export function integrityRecord(project: string, dir = integrityDir()) {
  let real: string
  try {
    real = realpathSync.native(project)
  } catch {
    real = path.resolve(project)
  }
  return path.join(dir, createHash("sha256").update(real).digest("hex").slice(0, 32) + ".integrity.json")
}

export type IntegrityRecord = {
  schema: 1
  project: string
  sha256: string
  size: number
  recorded_at: string
}

export type Verified =
  | { kind: "absent" }
  | { kind: "trusted"; data: Record<string, unknown> }
  | { kind: "tampered"; reason: string; expected: string; actual: string }
  /** Another process holds the lock, or a writer that does not take it keeps changing the files. */
  | { kind: "busy" }

type Read = { bytes: Buffer } | { missing: true } | { problem: string }

/**
 * The bytes of a regular file up to `limit`, or why there are none. The file is opened without blocking (a FIFO
 * would stop the server otherwise) and judged through the open descriptor, so nothing can change between the check
 * and the read; a link is refused before that.
 */
function read(file: string, limit: number): Read {
  let stats
  try {
    stats = retry(5, () => lstatSync(file))
  } catch (error) {
    return code(error) === "ENOENT" ? { missing: true } : { problem: `could not be read (${code(error)})` }
  }
  if (stats.isSymbolicLink()) return { problem: "is a symbolic link" }
  let fd: number
  try {
    fd = retry(5, () => openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)))
  } catch (error) {
    return code(error) === "ENOENT" ? { missing: true } : { problem: `could not be read (${code(error)})` }
  }
  try {
    const opened = fstatSync(fd)
    if (!opened.isFile()) return { problem: "is not a regular file" }
    // A second name for the file is a way in that no path-based sandbox closes (a hard link made before the macOS
    // seatbelt, guardrail-seatbelt.ts): a write through it lands here. The plugin never writes one.
    if (opened.nlink > 1) return { problem: `has ${opened.nlink} hard links` }
    if (opened.size > limit) return { problem: `is larger than ${limit} bytes` }
    // Read from the position, not from the descriptor's offset: a retry starts over.
    return retry(5, () => {
      const buffer = Buffer.allocUnsafe(opened.size)
      let done = 0
      while (done < opened.size) {
        const n = readSync(fd, buffer, done, opened.size - done, done)
        if (n === 0) return { problem: "changed while it was being read" }
        done += n
      }
      return { bytes: buffer }
    })
  } catch (error) {
    return { problem: `could not be read (${code(error)})` }
  } finally {
    closeSync(fd)
  }
}

const same = (a: Read, b: Read) =>
  "bytes" in a && "bytes" in b
    ? a.bytes.equals(b.bytes)
    : "missing" in a
      ? "missing" in b
      : "problem" in b && a.problem === b.problem

function object(text: string): Record<string, unknown> | undefined {
  try {
    const data = JSON.parse(text)
    return data && typeof data === "object" && !Array.isArray(data) ? data : undefined
  } catch {
    return undefined
  }
}

/** A new file name beside `file` that nothing can have planted: the pid, random bytes, and created exclusively. */
const beside = (file: string) => `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`

/**
 * Replaces the entry at `to` with the file at `from`, never writing through what is at `to` now. An empty directory
 * at the name is removed (Windows can refuse the renaming over a directory); one with content is not the plugin's and
 * fails the write.
 */
function replace(from: string, to: string) {
  try {
    return retry(25, () => renameSync(from, to))
  } catch (error) {
    const target = lstatSync(to, { throwIfNoEntry: false })
    if (!target?.isDirectory()) throw error
    rmdirSync(to)
    renameSync(from, to)
  }
}

export function createIntegrity(state: string, project: string, dir = integrityDir()) {
  const record = integrityRecord(project, dir)
  const mutex = `${state}.lock`
  let held = 0

  /**
   * Takes the lock for this process (re-entrant), waiting for another process; a lock left by a dead one is cleared.
   * Windows answers EPERM or EACCES, not EEXIST, while the previous holder's directory is still being removed, so
   * the lock is looked at before any of those counts as a holder.
   */
  function acquire() {
    if (held++ > 0) return
    mkdirSync(path.dirname(state), { recursive: true })
    const until = Date.now() + LOCK_WAIT_MS
    for (;;) {
      try {
        mkdirSync(mutex)
        return
      } catch (error) {
        if (!["EEXIST", "EPERM", "EACCES", "EBUSY"].includes(code(error))) {
          held = 0
          throw error
        }
        const age = holderAge()
        if (age === undefined) {
          // Nothing holds it, so making the directory is what failed: a directory that cannot be made here.
          if (Date.now() > until) {
            held = 0
            throw error
          }
          pause(1)
          continue
        }
        if (age > LOCK_STALE_MS) {
          clear()
          continue
        }
        if (Date.now() > until) {
          held = 0
          throw new StateBusy(`guardrail state lock held by another process: ${mutex}`)
        }
        pause(1)
      }
    }
  }

  /** How long ago the lock directory was made; undefined when there is none. */
  function holderAge() {
    try {
      return Date.now() - lstatSync(mutex).mtimeMs
    } catch (error) {
      return code(error) === "ENOENT" ? undefined : 0
    }
  }

  /** Removes the lock directory, retrying when Windows reports it is still in use. */
  function clear() {
    for (let attempt = 0; attempt < 10 && holderAge() !== undefined; attempt++) {
      try {
        rmSync(mutex, { recursive: true, force: true })
        // Another writer can already own a new directory at this path.
        return
      } catch (error) {
        if (code(error) === "ENOENT") return
        // In use by the process that is looking at it; the next attempt looks again.
      }
      if (holderAge() !== undefined) pause(1)
    }
  }

  function release() {
    if (--held > 0) return
    held = 0
    clear()
  }

  /** Runs `fn` under the lock. Nothing in it may yield. */
  function locked<T>(fn: () => T): T {
    acquire()
    try {
      return fn()
    } finally {
      release()
    }
  }

  /**
   * Writes the state as a new file renamed over the name, then what was written, under the lock and with nothing
   * between the two replacements that could yield. A link planted at `state` is replaced, not followed. A process
   * that dies between the two leaves a record that does not match, which the next read reports: the safe side.
   */
  function write(text: string) {
    if (Buffer.byteLength(text) > STATE_LIMIT)
      throw new Error(`guardrail state is larger than ${STATE_LIMIT} bytes, more than a read of it accepts: ${state}`)
    const entry: IntegrityRecord = {
      schema: 1,
      project,
      sha256: sha256(Buffer.from(text)),
      size: Buffer.byteLength(text),
      recorded_at: new Date().toISOString(),
    }
    locked(() => {
      mkdirSync(path.dirname(record), { recursive: true })
      const next = beside(state)
      const copy = beside(record)
      writeFileSync(next, text, { flag: "wx" })
      writeFileSync(copy, JSON.stringify(entry, null, 2) + "\n", { flag: "wx" })
      replace(next, state)
      replace(copy, record)
    })
  }

  /**
   * Compares the state file with the record, under the lock. Anything but an exact match of a file the plugin wrote
   * is `tampered`, reported once the pair has held still across every pause: a writer that does not take the lock
   * may be between its two files. A pair that keeps changing means a writer is active, and the caller reads no state
   * and writes none (`busy`).
   */
  function verify(): Verified {
    try {
      return locked(look)
    } catch (error) {
      if (error instanceof StateBusy) return { kind: "busy" }
      throw error
    }
  }

  return { record, write, verify, locked }

  function look(): Verified {
    const first = read(state, STATE_LIMIT)
    const stored = read(record, RECORD_LIMIT)
    if (!same(first, read(state, STATE_LIMIT))) return { kind: "busy" }
    const verdict = judge(first, stored)
    if (verdict.kind !== "tampered") return verdict
    let last = { state: first, record: stored }
    let steady = 0
    for (const ms of PAUSES) {
      pause(ms)
      const stateRead = read(state, STATE_LIMIT)
      const recordRead = read(record, RECORD_LIMIT)
      if (!same(stateRead, read(state, STATE_LIMIT))) return { kind: "busy" }
      const changing = !same(last.state, stateRead) || !same(last.record, recordRead)
      last = { state: stateRead, record: recordRead }
      if (changing) {
        steady = 0
        continue
      }
      // A mismatch is a rewrite once the pair has held still across every pause.
      if (++steady === PAUSES.length) return verdict
    }
    return { kind: "busy" }
  }

  function judge(stateRead: Read, stored: Read): Verified {
    // No file is no state: nothing to trust and nothing to report. The record may be left from an earlier project at
    // this path (a worktree recreated under the same name), which must not be accused of anything.
    if ("missing" in stateRead) return { kind: "absent" }
    const actual = "bytes" in stateRead ? sha256(stateRead.bytes) : "unreadable"
    const tampered = (reason: string, expected: string): Verified => ({ kind: "tampered", reason, expected, actual })
    if ("problem" in stateRead) return tampered(`state ${stateRead.problem}`, expectedOf(stored))
    if ("missing" in stored) return tampered("state has no integrity record", "none")
    const expected = expectedOf(stored)
    if ("problem" in stored) return tampered(`integrity record ${stored.problem}`, expected)
    if (expected !== actual) return tampered("state differs from its record", expected)
    const data = object(stateRead.bytes.toString("utf8"))
    return data ? { kind: "trusted", data } : tampered("state is not a JSON object", expected)
  }

  function expectedOf(stored: Read) {
    if ("missing" in stored) return "none"
    if ("problem" in stored) return "unreadable"
    const sha = object(stored.bytes.toString("utf8"))?.sha256
    return typeof sha === "string" ? sha : "unreadable"
  }
}
