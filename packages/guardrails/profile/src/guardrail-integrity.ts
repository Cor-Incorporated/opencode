import { createHash } from "node:crypto"
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import os from "os"
import path from "path"

/**
 * The plugin's state (`state.json`) is a file in the project, and a shell can write it in more spellings than
 * guardrail-shell.ts can judge from its text (opencode#352, #354, ADR-012). So the guarantee does not come from
 * preventing every write: the plugin records what it wrote, outside the project, and trusts the state only while the
 * file still is what it recorded. This is the layer where the question is finite: the file changed, or it did not.
 *
 * All of it is synchronous `node:fs`. `Bun.file(path).text()` returned the content from before a resolved write of
 * the same path inside the 2.x server (measured 2026-11-29, Bun 1.4.4: the read was stale while `readFileSync` saw
 * the new bytes, same inode, same millisecond), and an `await` between reading the state and writing it lets two
 * hooks that mark at once leave the file and the record from different writes.
 */

/** The records live in the user's XDG state dir, outside every repo and not under `.opencode/` (opencode#354, 1). */
export function integrityDir(env: Record<string, string | undefined> = process.env, home = os.homedir()) {
  return path.join(env.XDG_STATE_HOME || path.join(home, ".local", "state"), "opencode", "guardrails")
}

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex")
// The plugin writes about a kilobyte of state and a few hundred bytes of record; more than this was not written by it.
const STATE_LIMIT = 1 << 20
const RECORD_LIMIT = 64 << 10
// The pauses between the looks at a pair of files that is changing or mismatched (milliseconds). A writer of
// another process that is descheduled between its two replacements is behind by microseconds as a rule; a rewrite
// is still there after all of them.
const PAUSES = [2, 5, 10, 20]

/** A synchronous pause; only a read that found the files changing or mismatched gets here. */
function pause(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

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

type Read = { bytes: Buffer } | { missing: true } | { problem: string }

/** The bytes of a regular file up to `limit`, or why there are none. A link, a FIFO or a directory is not a file here. */
function read(file: string, limit: number): Read {
  const code = (error: unknown) => (error as NodeJS.ErrnoException).code ?? "error"
  let stats
  try {
    stats = lstatSync(file)
  } catch (error) {
    return code(error) === "ENOENT" ? { missing: true } : { problem: `could not be read (${code(error)})` }
  }
  if (stats.isSymbolicLink()) return { problem: "is a symbolic link" }
  if (!stats.isFile()) return { problem: "is not a regular file" }
  if (stats.size > limit) return { problem: `is larger than ${limit} bytes` }
  try {
    return { bytes: readFileSync(file) }
  } catch (error) {
    return { problem: `could not be read (${code(error)})` }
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

/** Replaces the entry at `to` with the file at `from`, never writing through what is at `to` now. */
function replace(from: string, to: string) {
  try {
    renameSync(from, to)
    return
  } catch {
    // Windows refuses to rename over a file another process holds open. A directory at the name is not the plugin's.
    if (lstatSync(to, { throwIfNoEntry: false })?.isDirectory()) rmSync(to, { recursive: true, force: true })
    try {
      renameSync(from, to)
    } catch {
      copyFileSync(from, to)
      rmSync(from, { force: true })
    }
  }
}

export function createIntegrity(state: string, project: string, dir = integrityDir()) {
  const record = integrityRecord(project, dir)

  /**
   * Writes the state as a new file renamed over the name, then what was written, with nothing between that could
   * yield. A link planted at `state` is replaced, not followed. A process that dies between the two leaves a record
   * that does not match, which the next read reports: the safe side.
   */
  function write(text: string) {
    // The runtime dir is made when the context starts; a cleanup can remove it while the server runs.
    mkdirSync(path.dirname(state), { recursive: true })
    const entry: IntegrityRecord = {
      schema: 1,
      project,
      sha256: sha256(Buffer.from(text)),
      size: Buffer.byteLength(text),
      recorded_at: new Date().toISOString(),
    }
    mkdirSync(path.dirname(record), { recursive: true })
    const next = `${state}.${process.pid}.tmp`
    const beside = `${record}.${process.pid}.tmp`
    writeFileSync(next, text)
    writeFileSync(beside, JSON.stringify(entry, null, 2) + "\n")
    // The two replacements follow each other with nothing in between: a reader of another process that lands
    // between them sees a state that is already new and a record that is not yet, and verify() must not report it.
    replace(next, state)
    replace(beside, record)
  }

  /**
   * Compares the state file with the record. Anything but an exact match of a file the plugin wrote is `tampered`,
   * and a mismatch is reported once the pair has held still across every pause: a writer in another process
   * replaces the state, then the record, and a reader that lands in between sees a state that does not change and
   * a record that lags. While the files keep changing a writer is active and nothing is reported; the caller then
   * reads no state, which trusts nothing.
   */
  function verify(): Verified {
    let last: { state: Read; record: Read } | undefined
    let steady = 0
    for (const ms of [0, ...PAUSES]) {
      pause(ms)
      const first = read(state, STATE_LIMIT)
      const stored = read(record, RECORD_LIMIT)
      const again = read(state, STATE_LIMIT)
      const changing =
        !same(first, again) || (last !== undefined && (!same(last.state, first) || !same(last.record, stored)))
      last = { state: again, record: stored }
      if (changing) {
        steady = 0
        continue
      }
      const verdict = judge(first, stored)
      if (verdict.kind !== "tampered") return verdict
      // A mismatch is a rewrite once the pair has held still across every pause.
      if (++steady === PAUSES.length) return verdict
    }
    // Still changing after the last pause: a writer is active. Nothing of it is trusted, and nothing is reported.
    return { kind: "absent" }
  }

  return { record, write, verify }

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
