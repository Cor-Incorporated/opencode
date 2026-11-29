import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import os from "os"
import path from "path"
import { norm } from "./guardrail-patterns"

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

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")

/**
 * One record per project directory (opencode#354, 3), named by the directory's real path: two spellings of one
 * directory (a symlink such as /tmp → /private/tmp) share it, while a worktree or a copy of the repo at another path
 * has none. The directory is the session's, where the state file is.
 */
export function integrityRecord(project: string, dir = integrityDir()) {
  let real = norm(project)
  try {
    real = norm(realpathSync(project))
  } catch {}
  return path.join(dir, createHash("sha256").update(real).digest("hex").slice(0, 32) + ".integrity.json")
}

export type IntegrityRecord = {
  schema: 1
  project: string
  sha256: string
  size: number
  mtime: string
  recorded_at: string
}

export type Verified =
  | { kind: "absent" }
  | { kind: "trusted"; data: Record<string, unknown> }
  | { kind: "tampered"; reason: string; expected: string; actual: string }

const ABSENT = "absent"

function read(file: string) {
  try {
    return readFileSync(file, "utf8")
  } catch {
    return undefined
  }
}

function object(text: string): Record<string, unknown> | undefined {
  try {
    const data = JSON.parse(text)
    return data && typeof data === "object" && !Array.isArray(data) ? data : undefined
  } catch {
    return undefined
  }
}

export function createIntegrity(state: string, project: string, dir = integrityDir()) {
  const record = integrityRecord(project, dir)

  /**
   * Writes the state, then what was written, with nothing between the two that could yield. A process that dies
   * between them leaves a record that does not match, which the next read reports: the safe side.
   */
  function write(text: string) {
    writeFileSync(state, text)
    const entry: IntegrityRecord = {
      schema: 1,
      project,
      sha256: sha256(text),
      size: Buffer.byteLength(text),
      mtime: statSync(state, { throwIfNoEntry: false })?.mtime.toISOString() ?? "",
      recorded_at: new Date().toISOString(),
    }
    const body = JSON.stringify(entry, null, 2) + "\n"
    mkdirSync(path.dirname(record), { recursive: true })
    const beside = `${record}.${process.pid}.tmp`
    writeFileSync(beside, body)
    try {
      renameSync(beside, record)
    } catch {
      // Windows refuses to rename over a file another process holds open; the content is what matters.
      writeFileSync(record, body)
      rmSync(beside, { force: true })
    }
  }

  /** Compares the state file with the record. Anything but an exact match of a file the plugin wrote is `tampered`. */
  function verify(): Verified {
    const text = read(state)
    const stored = read(record)
    const actual = text === undefined ? ABSENT : sha256(text)
    const tampered = (reason: string, expected: string): Verified => ({ kind: "tampered", reason, expected, actual })
    if (stored === undefined) {
      return text === undefined ? { kind: "absent" } : tampered("state has no integrity record", "none")
    }
    const expected = object(stored)?.sha256
    if (typeof expected !== "string") return tampered("integrity record is unreadable", "unreadable")
    if (expected !== actual) {
      return tampered(
        actual === ABSENT ? "state file was removed outside the plugin" : "state differs from its record",
        expected,
      )
    }
    const data = text === undefined ? undefined : object(text)
    return data ? { kind: "trusted", data } : tampered("state is not a JSON object", expected)
  }

  return { record, write, verify }
}
