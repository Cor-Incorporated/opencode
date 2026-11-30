// The notary's records: memory is the trust root, and the file under `records/<project-hash>.json` is a copy for the
// next start (Cor-Incorporated/opencode#407, PR A).
//
// A copy is loaded only when its HMAC verifies under the key beside it and its name is the hash of the project it
// names. One that does not is left as it is: nothing of it is kept, and its project answers "record broken" to every
// operation until the owner removes the file. This detects a rewritten copy; a writer that reads the key and recomputes
// the HMAC is indistinguishable from the daemon (README, "Notary daemon").
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import path from "node:path"

// Kept per project, newest last; a hash older than this answers "unknown" (the safe direction).
const MAX_RECORDS = 1024
const KEY_FILE = ".key"
const COPY_NAME = /^[0-9a-f]{64}\.json$/
const HEX_64 = /^[0-9a-f]{64}$/

type Entry = { sha256: string; at: string; pid: number }
type Copy = { version: 1; project: string; records: Entry[]; mac: string }

export type Store = {
  /** Projects whose copy did not verify at the last start. */
  readonly brokenCount: number
  broken: (project: string) => boolean
  has: (project: string, sha256: string) => boolean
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

function writeCopy(dir: string, project: string, records: Entry[], key: Buffer) {
  const file = path.join(dir, `${projectHash(project)}.json`)
  const rest = { version: 1 as const, project, records }
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify({ ...rest, mac: mac(key, rest).toString("hex") }), { mode: 0o600 })
  renameSync(tmp, file)
}

export function openStore(dir: string): Store {
  mkdirSync(dir, { recursive: true })
  const key = keyOf(dir)
  const records = new Map<string, Entry[]>()
  const broken = new Set<string>()
  for (const name of readdirSync(dir).filter((name) => COPY_NAME.test(name))) {
    const copy = readCopy(path.join(dir, name), key)
    const hash = name.slice(0, -".json".length)
    if (copy === undefined || projectHash(copy.project) !== hash) broken.add(hash)
    else records.set(copy.project, copy.records)
  }
  return {
    brokenCount: broken.size,
    broken: (project) => broken.has(projectHash(project)),
    has: (project, sha256) => (records.get(project) ?? []).some((entry) => entry.sha256 === sha256),
    add(project, sha256, pid) {
      const entries = records.get(project) ?? []
      if (entries.some((entry) => entry.sha256 === sha256)) return
      const next = [...entries.slice(1 - MAX_RECORDS), { sha256, at: new Date().toISOString(), pid }]
      records.set(project, next)
      writeCopy(dir, project, next, key)
    },
  }
}
