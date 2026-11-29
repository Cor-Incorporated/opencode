/**
 * The guardrail ledger (`events.jsonl`, `seen()` in guardrail-context.ts) is append-only: the rows are how often a
 * guard fired is counted (H6). Its append used to read the file and write it back with the new row
 * (`Bun.file(file).text()`, then `Bun.write(file, prev + row)`). Two appends that overlap, or a read that returns the
 * content from before the last append (the staleness guardrail-integrity.ts measures inside the 2.x server), dropped
 * the previous row. `line()` now appends with O_APPEND.
 *
 * Run: bun test packages/guardrails/profile/src/guardrail-ledger.test.ts
 */
import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { createContext, type GuardrailInput } from "./guardrail-context"

const dirs: string[] = []
// seen() は client を触らない。触ったら例外で落ちる (gate-fires.test.ts と同じ表明)。
// oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
const client = new Proxy({}, { get: (_t, prop) => `unexpected client.${String(prop)}` }) as GuardrailInput["client"]
const events = (directory: string) => path.join(directory, ".opencode", "guardrails", "events.jsonl")

describe("the ledger is append-only", () => {
  test("rows appended at the same time are all kept, in order of arrival", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "guardrail-ledger-"))
    dirs.push(dir)
    const ctx = await createContext({ client, directory: dir, worktree: dir })
    await Promise.all(Array.from({ length: 50 }, (_, i) => ctx.seen("probe.row", { i })))
    const rows = readFileSync(events(dir), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
    expect(rows.map((row) => row.i).sort((a, b) => Number(a) - Number(b))).toEqual(
      Array.from({ length: 50 }, (_, i) => i),
    )
    expect(rows.every((row) => row.type === "probe.row" && typeof row.time === "string")).toBe(true)
  })

  test("a row that follows a block row keeps it", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "guardrail-ledger-"))
    dirs.push(dir)
    const ctx = await createContext({ client, directory: dir, worktree: dir })
    await ctx.mark({ last_block: "bash", last_reason: "probe" })
    await ctx.seen("probe.after", {})
    const rows = readFileSync(events(dir), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
    expect(rows.map((row) => row.type)).toEqual(["guardrail.block", "probe.after"])
  })

  // PAIR: line() appends through node:fs; pinned by string, because the Bun calls are what returned stale content in
  // the server (guardrail-integrity.ts).
  test("PAIR: line() appends and does not read the file back", () => {
    const code = readFileSync(fileURLToPath(new URL("./guardrail-patterns.ts", import.meta.url)), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "")
    expect(code).toContain('appendFileSync(file, JSON.stringify(data) + "\\n")')
    expect(code).not.toContain("prev + JSON.stringify(data)")
  })
})

process.on("exit", () => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})
