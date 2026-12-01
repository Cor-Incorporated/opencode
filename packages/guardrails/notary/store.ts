// The notary's records: memory is the trust root, and the file under `records/<project-hash>.json` is a copy kept
// for the next start and for diagnostics (Cor-Incorporated/opencode#407, PR A). Every entry in memory carries its
// source: "memory" when an accepted `record` wrote it in this daemon's lifetime, "copy" when it was loaded from a copy
// at the start. Only "memory" is a vouch. `has` returns the source, and the daemon answers "copy" for the other.
//
// A copy is loaded only when its HMAC verifies under the key beside it and its name is the hash of the project it
// names. One that does not is left as it is: nothing of it is kept, and its project answers "record broken" to every
// operation until the owner removes the file. The HMAC does not make a copy trustworthy: its key sits beside it under
// the same uid, so a session's tools can read it, forge a copy and bounce the daemon. The boundary is that a forged
// copy can only ever produce "copy" answers, which are not a vouch; it cannot produce "memory" (README, "Notary
// daemon").
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import path from "node:path"

// Kept per project, newest last; a hash older than this answers "unknown" (the safe direction).
const MAX_RECORDS = 1024
const KEY_FILE = ".key"
const COPY_NAME = /^[0-9a-f]{64}\.json$/
const HEX_64 = /^[0-9a-f]{64}$/

/** Where an in-memory entry came from: an accepted `record` in this daemon's lifetime, or a copy at its start. */
export type Source = "memory" | "copy"
type Entry = { sha256: string; at: string; pid: number }
type Copy = { version: 1; project: string; records: Entry[]; mac: string }
type Kept = Entry & { source: Source }

export type Store = {
  /** Projects whose copy did not verify at the last start. */
  readonly brokenCount: number
  broken: (project: string) => boolean
  /** The source of the project's entry for the hash, or undefined when it has none. */
  has: (project: string, sha256: string) => Source | undefined
  /** An accepted `record` names the hash: a "copy" entry becomes "memory", a "memory" one stays as it is. */
  add: (project: string, sha256: string, pid: number) => void
}

export function projectHash(project: string) {
  return createHash("sha256").update(project).digest("hex")
}

function mac(key: Buffer, copy: Omit<Copy, "mac">) {
  return createHmac("sha256", key)
    .update(`${copy.version}\n${copy.project}\n${JSON.stringify(copy.records)}`)
    .digest()
}

function isCopy(value: unknown): value is Copy {
  if (typeof value !== "object" || value === null) return false
  const copy = value as { version?: unknown; project?: unknown; records?: unknown; mac?: unknown }
  if (copy.version !== 1 || typeof copy.project !== "string" || typeof copy.mac !== "string" || !HEX_64.test(copy.mac))
    return false
  return (
    Array.isArray(copy.records) &&
    copy.records.every(
      (entry) =>
        typeof entry === "object" &&
        entry !== null &&
        typeof entry.sha256 === "string" &&
        HEX_64.test(entry.sha256) &&
        typeof entry.at === "string" &&
        typeof entry.pid === "number",
    )
  )
}

function readCopy(file: string, key: Buffer): Copy | undefined {
  let value: unknown
  try {
    value = JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return undefined
  }
  if (!isCopy(value)) return undefined
  const { mac: given, ...rest } = value
  return timingSafeEqual(mac(key, rest), Buffer.from(given, "hex")) ? value : undefined
}

/** The HMAC key of the copies; made on the first start, readable by the owner only. */
function keyOf(dir: string) {
  const file = path.join(dir, KEY_FILE)
  if (!existsSync(file)) writeFileSync(file, randomBytes(32), { mode: 0o600 })
  const key = readFileSync(file)
  if (key.length !== 32) throw new Error(`${file}: expected a 32-byte key, read ${key.length} bytes`)
  return key
}

function writeCopy(dir: string, project: string, kept: Kept[], key: Buffer) {
  const file = path.join(dir, `${projectHash(project)}.json`)
  // The copy carries no source: everything the next start loads from it is "copy" again
  const records = kept.map(({ sha256, at, pid }) => ({ sha256, at, pid }))
  const rest = { version: 1 as const, project, records }
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify({ ...rest, mac: mac(key, rest).toString("hex") }), { mode: 0o600 })
  renameSync(tmp, file)
}

export function openStore(dir: string): Store {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const key = keyOf(dir)
  const records = new Map<string, Kept[]>()
  const broken = new Set<string>()
  for (const name of readdirSync(dir).filter((name) => COPY_NAME.test(name))) {
    const copy = readCopy(path.join(dir, name), key)
    const hash = name.slice(0, -".json".length)
    if (copy === undefined || projectHash(copy.project) !== hash) {
      broken.add(hash)
      continue
    }
    records.set(
      copy.project,
      copy.records.map((entry) => ({ ...entry, source: "copy" as const })),
    )
  }
  return {
    brokenCount: broken.size,
    broken: (project) => broken.has(projectHash(project)),
    has: (project, sha256) => (records.get(project) ?? []).find((entry) => entry.sha256 === sha256)?.source,
    add(project, sha256, pid) {
      const entries = records.get(project) ?? []
      const kept = entries.find((entry) => entry.sha256 === sha256)
      // Promoted in place, not appended: its time and pid stay those of the first record, and the copy, which
      // carries no source, does not change
      if (kept !== undefined) {
        if (kept.source === "copy")
          records.set(
            project,
            entries.map((entry) => (entry === kept ? { ...entry, source: "memory" } : entry)),
          )
        return
      }
      const next = [
        ...entries.slice(1 - MAX_RECORDS),
        { sha256, at: new Date().toISOString(), pid, source: "memory" as const },
      ]
      records.set(project, next)
      writeCopy(dir, project, next, key)
    },
  }
}
