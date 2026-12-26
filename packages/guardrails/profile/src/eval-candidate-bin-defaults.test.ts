/**
 * `eval-candidate`'s `settings.baseURL`/`settings.apiKey` are `{env:EVAL_CANDIDATE_BASE_URL}`/`{env:EVAL_CANDIDATE_API_KEY}`
 * (packages/guardrails/{managed,profile}/opencode.json), and `{env:VAR}` resolves an unset variable to "" (see
 * cor-local-bin-defaults.test.ts). The defaults come from `packages/guardrails/bin/eval-candidate-env.js`, imported by
 * `bin/opencode-guardrails`:
 *
 *   - the base URL is the loopback end of the ssh tunnel to EVO#3 (`ssh -N -L 18090:127.0.0.1:18090 evo-x2-3`), which the
 *     user or the driver opens; the launcher opens nothing;
 *   - the key falls back to a public placeholder, because that llama-server runs without an API key while the provider
 *     sends no request on an empty key (packages/ai/src/provider.ts `keySource`).
 *
 * The env cases unit-test the module. The ordering cases run the real entry point as a subprocess against a stub
 * "opencode" binary (OPENCODE_BIN_PATH) with a temporary HOME, offline: no key of this machine is read, and the stub
 * prints only the four lane variables it was handed.
 *
 * Run: bun test packages/guardrails/profile/src/eval-candidate-bin-defaults.test.ts
 */
import { describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  DEFAULT_EVAL_CANDIDATE_BASE_URL,
  DEFAULT_EVAL_CANDIDATE_KEY_FILE,
  EVAL_CANDIDATE_PLACEHOLDER_KEY,
  applyEvalCandidateDefaults,
} from "../../bin/eval-candidate-env.js"
import { DEFAULT_COR_LOCAL_KEY_FILE, VALID_KEY_RE, defaultCorLocalBaseUrl } from "../../bin/cor-local-env.js"

const binPath = fileURLToPath(new URL("../../bin/opencode-guardrails", import.meta.url))

function withTmpDir<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe("eval-candidate-env.js: EVAL_CANDIDATE_BASE_URL", () => {
  test("(a) unset -> the loopback end of the tunnel, never the node's tailnet address", () => {
    const env: Record<string, string> = {}
    applyEvalCandidateDefaults(env, { warn: () => {} })
    expect(env.EVAL_CANDIDATE_BASE_URL).toBe("http://127.0.0.1:18090/v1")
    expect(DEFAULT_EVAL_CANDIDATE_BASE_URL).not.toContain("100.107.65.34")
  })

  test("(a) empty -> the default as well, because an empty {env:} splice is an invalid URL", () => {
    const env: Record<string, string> = { EVAL_CANDIDATE_BASE_URL: "" }
    applyEvalCandidateDefaults(env, { warn: () => {} })
    expect(env.EVAL_CANDIDATE_BASE_URL).toBe(DEFAULT_EVAL_CANDIDATE_BASE_URL)
  })

  test("(b) already set -> the caller's value is never overridden", () => {
    const env: Record<string, string> = { EVAL_CANDIDATE_BASE_URL: "http://127.0.0.1:28090/v1" }
    applyEvalCandidateDefaults(env, { warn: () => {} })
    expect(env.EVAL_CANDIDATE_BASE_URL).toBe("http://127.0.0.1:28090/v1")
  })
})

describe("eval-candidate-env.js: EVAL_CANDIDATE_API_KEY", () => {
  test("no key file -> the public placeholder", () => {
    withTmpDir("eval-candidate-key-missing-", (dir) => {
      const env: Record<string, string> = { EVAL_CANDIDATE_KEY_FILE: path.join(dir, "does-not-exist.key") }
      applyEvalCandidateDefaults(env, { warn: () => {} })
      expect(env.EVAL_CANDIDATE_BASE_URL).toBe(DEFAULT_EVAL_CANDIDATE_BASE_URL)
      expect(env.EVAL_CANDIDATE_API_KEY).toBe(EVAL_CANDIDATE_PLACEHOLDER_KEY)
    })
  })

  test("the placeholder is shaped like a key and lives apart from cor-local's key file", () => {
    // {env:VAR} splices raw bytes into the JSON config text: the placeholder must pass the one-line charset of a key.
    expect(VALID_KEY_RE.test(EVAL_CANDIDATE_PLACEHOLDER_KEY)).toBe(true)
    // The cor-local key belongs to the EVO#1 router: this lane reads its own file, never that one.
    expect(DEFAULT_EVAL_CANDIDATE_KEY_FILE).not.toBe(DEFAULT_COR_LOCAL_KEY_FILE)
    expect(DEFAULT_EVAL_CANDIDATE_KEY_FILE).toBe(
      path.join(path.dirname(DEFAULT_COR_LOCAL_KEY_FILE), "eval-candidate.key"),
    )
  })

  test("a caller-supplied key is never overridden and no key file is read", () => {
    const env: Record<string, string> = {
      EVAL_CANDIDATE_API_KEY: "caller-value",
      EVAL_CANDIDATE_KEY_FILE: path.join(tmpdir(), "eval-candidate-never-read.key"),
    }
    applyEvalCandidateDefaults(env, { warn: () => {} })
    expect(env.EVAL_CANDIDATE_API_KEY).toBe("caller-value")
  })

  test("an empty key counts as unset", () => {
    const env: Record<string, string> = {
      EVAL_CANDIDATE_API_KEY: "",
      EVAL_CANDIDATE_KEY_FILE: path.join(tmpdir(), "eval-candidate-never-read.key"),
    }
    applyEvalCandidateDefaults(env, { warn: () => {} })
    expect(env.EVAL_CANDIDATE_API_KEY).toBe(EVAL_CANDIDATE_PLACEHOLDER_KEY)
  })

  // The reader is cor-local's (loadCorLocalKeyFromFile); what is this lane's own is the name in the warning and the
  // fallback. A second line fails validation on every platform, whichever check (permissions or content) rejects first.
  test("a key file that fails validation is ignored under this lane's name, then the placeholder is used", () => {
    withTmpDir("eval-candidate-key-2line-", (dir) => {
      const keyFile = path.join(dir, "eval-candidate.key")
      writeFileSync(keyFile, "sk-applied-value\nsecond-line\n")
      chmodSync(keyFile, 0o600)
      const warnings: string[] = []
      const env: Record<string, string> = { EVAL_CANDIDATE_KEY_FILE: keyFile }
      applyEvalCandidateDefaults(env, { warn: (message) => warnings.push(message) })
      expect(env.EVAL_CANDIDATE_API_KEY).toBe(EVAL_CANDIDATE_PLACEHOLDER_KEY)
      expect(warnings).toEqual(["eval-candidate: key file ignored (invalid format)"])
    })
  })

  // POSIX only: the mode bits are what make the file private here. Windows judges an ACL through PowerShell, and that
  // path of the shared reader is proven with a real ACL by cor-local-bin-defaults.test.ts.
  test.if(process.platform !== "win32")(
    "a valid owner-only key file supplies the key instead of the placeholder",
    () => {
      withTmpDir("eval-candidate-key-ok-", (dir) => {
        const keyFile = path.join(dir, "eval-candidate.key")
        writeFileSync(keyFile, "sk-applied-value\n")
        chmodSync(keyFile, 0o600)
        const warnings: string[] = []
        const env: Record<string, string> = { EVAL_CANDIDATE_KEY_FILE: keyFile }
        applyEvalCandidateDefaults(env, { warn: (message) => warnings.push(message) })
        expect(env.EVAL_CANDIDATE_API_KEY).toBe("sk-applied-value")
        expect(warnings).toEqual([])
      })
    },
  )
})

describe("bin/opencode-guardrails: the real entry point (subprocess, offline)", () => {
  /**
   * Runs the real bin/opencode-guardrails with a stub "opencode" binary (OPENCODE_BIN_PATH) that prints the four lane
   * variables it received and exits. HOME is a temporary directory, so no key file of this machine is read.
   */
  function runEntryPoint(opts: { projectDir: string; homeDir: string; env?: Record<string, string> }) {
    const stubPath = path.join(opts.projectDir, "stub-opencode.mjs")
    writeFileSync(
      stubPath,
      [
        "#!/usr/bin/env node",
        'for (const name of ["COR_LOCAL_BASE_URL", "COR_LOCAL_API_KEY", "EVAL_CANDIDATE_BASE_URL", "EVAL_CANDIDATE_API_KEY"]) {',
        '  process.stdout.write(`${name}=${process.env[name] ?? "<unset>"}\\n`)',
        "}",
      ].join("\n"),
    )
    chmodSync(stubPath, 0o755)

    const run = Bun.spawnSync(["node", binPath], {
      cwd: opts.projectDir,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: opts.homeDir,
        USERPROFILE: opts.homeDir,
        PSModuleAnalysisCachePath: process.env.PSModuleAnalysisCachePath,
        OPENCODE_BIN_PATH: stubPath,
        OPENCODE_DISABLE_MODELS_FETCH: "1",
        ...opts.env,
      },
    })
    expect(run.exitCode, new TextDecoder().decode(run.stderr)).toBe(0)
    return new TextDecoder().decode(run.stdout)
  }

  test("(c) a project .env's EVAL_CANDIDATE_BASE_URL wins over the built-in default", () => {
    withTmpDir("eval-candidate-entry-project-", (projectDir) => {
      withTmpDir("eval-candidate-entry-home-", (homeDir) => {
        writeFileSync(path.join(projectDir, ".env"), "EVAL_CANDIDATE_BASE_URL=http://127.0.0.1:28090/v1\n")
        const out = runEntryPoint({ projectDir, homeDir })
        expect(out).toContain("EVAL_CANDIDATE_BASE_URL=http://127.0.0.1:28090/v1")
      })
    })
  })

  test("(c) a project .env's EVAL_CANDIDATE_API_KEY wins over the placeholder", () => {
    withTmpDir("eval-candidate-entry-key-env-", (projectDir) => {
      withTmpDir("eval-candidate-entry-home4-", (homeDir) => {
        writeFileSync(path.join(projectDir, ".env"), "EVAL_CANDIDATE_API_KEY=env-file-key\n")
        const out = runEntryPoint({ projectDir, homeDir })
        expect(out).toContain("EVAL_CANDIDATE_API_KEY=env-file-key")
      })
    })
  })

  test("no .env, no variables: the entry point defaults the base URL and the key", () => {
    withTmpDir("eval-candidate-entry-noenv-", (projectDir) => {
      withTmpDir("eval-candidate-entry-home2-", (homeDir) => {
        const out = runEntryPoint({ projectDir, homeDir })
        expect(out).toContain(`EVAL_CANDIDATE_BASE_URL=${DEFAULT_EVAL_CANDIDATE_BASE_URL}`)
        expect(out).toContain(`EVAL_CANDIDATE_API_KEY=${EVAL_CANDIDATE_PLACEHOLDER_KEY}`)
        // The sibling's defaults are untouched: cor-local keeps its own platform default and stays keyless without its key file.
        expect(out).toContain(`COR_LOCAL_BASE_URL=${defaultCorLocalBaseUrl()}`)
        expect(out).toContain("COR_LOCAL_API_KEY=<unset>")
      })
    })
  })

  // POSIX only, for the mode bits (see above).
  test.if(process.platform !== "win32")(
    "HOME's ~/cluster-ops/eval-candidate.key is picked up when EVAL_CANDIDATE_API_KEY is unset",
    () => {
      withTmpDir("eval-candidate-entry-keyed-", (projectDir) => {
        withTmpDir("eval-candidate-entry-home3-", (homeDir) => {
          mkdirSync(path.join(homeDir, "cluster-ops"), { recursive: true })
          const keyFile = path.join(homeDir, "cluster-ops", "eval-candidate.key")
          writeFileSync(keyFile, "sk-from-home\n")
          chmodSync(keyFile, 0o600)

          const out = runEntryPoint({ projectDir, homeDir })
          expect(out).toContain("EVAL_CANDIDATE_API_KEY=sk-from-home")
          expect(out).toContain("COR_LOCAL_API_KEY=<unset>")
        })
      })
    },
  )
})
