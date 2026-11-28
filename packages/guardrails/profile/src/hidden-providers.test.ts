/**
 * The packaged profile admits providers by name (profile/opencode.json `policies`, default deny) and outranks every
 * config of the user's, so a credential for any other provider never makes it appear and nothing said why: on
 * 2026-11-28 a Gemini key was set and "Google" was missing from the picker. bin/hidden-providers.js names such
 * providers for bin/opencode-guardrails to print on stderr. It reads provider names only, never a credential, and a
 * missing or malformed file must never keep the CLI itself from starting.
 *
 * (a)-(h) unit-test the module. (i)-(o) run the real entry point as a subprocess against a stub CLI, offline: the
 * warning at launch and the one after `auth login` live in the bin script, not in the module.
 */
import { describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  denied,
  hiddenConnections,
  hiddenNotice,
  hiddenVariables,
  isLogin,
  providerPolicy,
  storedConnections,
} from "../../bin/hidden-providers.js"

const binPath = fileURLToPath(new URL("../../bin/opencode-guardrails", import.meta.url))

function withTmpDir<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const table = {
  google: ["GOOGLE_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "GEMINI_API_KEY"],
  anthropic: ["ANTHROPIC_API_KEY"],
  zai: ["ZHIPU_API_KEY"],
  "zai-coding-plan": ["ZHIPU_API_KEY"],
  openai: ["OPENAI_API_KEY"],
  "router-one": ["RELAY_API_KEY"],
  "router-two": ["RELAY_API_KEY"],
  github: ["GITHUB_TOKEN"],
  "amazon-bedrock": ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
}
const deny = { action: "provider.use", resource: "*", effect: "deny" }
const allow = (resource: string) => ({ action: "provider.use", resource, effect: "allow" })
const rules = [deny, allow("google"), allow("zai-coding-plan"), allow("openai")]

describe("hidden-providers.js", () => {
  test("(a) providerPolicy keeps the provider.use rules of a default-deny profile", () => {
    withTmpDir("hidden-profile-", (dir) => {
      writeFileSync(
        path.join(dir, "opencode.json"),
        JSON.stringify({
          policies: [
            deny,
            allow("openai"),
            { action: "tool.use", resource: "bash:rm *", effect: "deny" },
            allow("google"),
          ],
        }),
      )
      expect(providerPolicy(dir)).toEqual([deny, allow("openai"), allow("google")])
    })
  })

  test("(a) providerPolicy is undefined without a catch-all deny, a profile or usable JSON", () => {
    withTmpDir("hidden-profile-open-", (dir) => {
      // Without the catch-all a provider the profile does not name is allowed, so nothing is hidden.
      expect(providerPolicy(dir)).toBeUndefined()
      for (const text of [
        "{}",
        '{"policies": {}}',
        '{"policies": [null, "x"]}',
        JSON.stringify({ policies: [{ action: "provider.use", resource: "zai", effect: "deny" }] }),
        "{not json",
      ]) {
        writeFileSync(path.join(dir, "opencode.json"), text)
        expect(providerPolicy(dir)).toBeUndefined()
      }
    })
  })

  test("(b) denied follows the last rule that names the provider, wildcard included", () => {
    expect(denied(rules, "google")).toBe(false)
    expect(denied(rules, "anthropic")).toBe(true)
    expect(denied(rules, "unlisted-provider")).toBe(true)
    expect(
      denied([deny, ...rules.slice(1), { action: "provider.use", resource: "google", effect: "deny" }], "google"),
    ).toBe(true)
    expect(denied([deny, allow("google-*")], "google-vertex")).toBe(false)
    expect(denied([deny, allow("gmai?.com")], "gmail.com")).toBe(false)
    expect(denied([deny, allow("gmai?.com")], "gmailxcom")).toBe(true)
  })

  test("(c) hiddenVariables names each set API key that only denied providers declare", () => {
    expect(hiddenVariables({ ANTHROPIC_API_KEY: "x" }, table, rules)).toEqual([["ANTHROPIC_API_KEY", ["anthropic"]]])
    expect(hiddenVariables({ ANTHROPIC_API_KEY: "x", GEMINI_API_KEY: "y" }, table, rules)).toEqual([
      ["ANTHROPIC_API_KEY", ["anthropic"]],
    ])
  })

  test("(c) a variable a provider the rules admit also declares serves that provider and is not reported", () => {
    // ZHIPU_API_KEY names `zai` and `zai-coding-plan`; the launcher sets it for the Coding Plan lane.
    expect(hiddenVariables({ ZHIPU_API_KEY: "x" }, table, rules)).toEqual([])
  })

  test("(c) a variable shared by denied providers only is reported once with all of them", () => {
    expect(hiddenVariables({ RELAY_API_KEY: "x" }, table, rules)).toEqual([
      ["RELAY_API_KEY", ["router-one", "router-two"]],
    ])
  })

  test("(c) a general credential a provider merely accepts is not a vendor API key and is not reported", () => {
    // Nearly every machine has these for other tools; reporting them would be a warning on every launch.
    expect(
      hiddenVariables({ GITHUB_TOKEN: "x", AWS_ACCESS_KEY_ID: "x", AWS_SECRET_ACCESS_KEY: "x" }, table, rules),
    ).toEqual([])
  })

  test("(c) unset and empty variables are not credentials, and a malformed table entry is skipped", () => {
    const env = { XAI_API_KEY: "x", MISTRAL_API_KEY: "x", ANTHROPIC_API_KEY: "x" }
    expect(hiddenVariables({}, table, rules)).toEqual([])
    expect(hiddenVariables({ ANTHROPIC_API_KEY: "" }, table, rules)).toEqual([])
    expect(hiddenVariables(env, null, rules)).toEqual([])
    expect(hiddenVariables(env, "text", rules)).toEqual([])
    // A null provider, a non-array list and a null name are skipped; the well-formed entries beside them still count.
    expect(
      hiddenVariables(env, { anthropic: null, xai: [null, "XAI_API_KEY"], mistral: "MISTRAL_API_KEY" }, rules),
    ).toEqual([["XAI_API_KEY", ["xai"]]])
  })

  test("(d) hiddenConnections names catalog providers a stored credential connects when the rules deny them", () => {
    const token = "https://mcp.example.com/sse?token=not-for-stderr"
    const list = [
      { id: "google", name: "Google", connections: [{ type: "credential", label: "work" }] },
      {
        id: "anthropic",
        connections: [
          { type: "credential", label: "a" },
          { type: "env", name: "A" },
        ],
      },
      { id: "xai", connections: [{ type: "env", name: "X" }] },
      // An integration that is not a model provider is identified by the URL it was signed in with.
      { id: token, connections: [{ type: "credential", label: "tavily" }] },
      { id: "broken" },
    ]
    // An environment connection is the launch warning's business; a login stores a credential.
    expect(hiddenConnections(list, table, rules)).toEqual(["anthropic"])
    expect(hiddenConnections("not a list", table, rules)).toEqual([])
    expect(hiddenConnections([null, "x"], table, rules)).toEqual([])
    expect(hiddenConnections(list, null, rules)).toEqual([])
  })

  test("(e) isLogin recognises `auth login` and `login` wherever flags put them", () => {
    expect(isLogin(["auth", "login"])).toBe(true)
    expect(isLogin(["login"])).toBe(true)
    expect(isLogin(["--log-level", "debug", "auth", "login", "--provider", "google"])).toBe(true)
    expect(isLogin(["auth", "--server", "https://example.com", "login"])).toBe(true)
    expect(isLogin(["auth", "list"])).toBe(false)
    expect(isLogin(["auth"])).toBe(false)
    expect(isLogin(["run", "auth", "login"])).toBe(false)
    expect(isLogin([])).toBe(false)
  })

  test("(f) storedConnections asks for the list in the order every supported CLI routes to its handler", () => {
    withTmpDir("hidden-list-", (dir) => {
      const stub = path.join(dir, "stub-cli.mjs")
      writeFileSync(
        stub,
        [
          "#!/usr/bin/env node",
          'import { appendFileSync } from "node:fs"',
          'appendFileSync(process.env.STUB_LOG, JSON.stringify(process.argv.slice(2)) + "\\n")',
          'if (process.argv.slice(2).join(" ") === "auth list --standalone --format json") process.stdout.write("[{\\"id\\":\\"xai\\"}]")',
        ].join("\n"),
      )
      chmodSync(stub, 0o755)
      const log = path.join(dir, "stub.log")
      expect(storedConnections([process.execPath, stub], { PATH: process.env.PATH, STUB_LOG: log })).toEqual([
        { id: "xai" },
      ])
      expect(readFileSync(log, "utf8")).toBe('["auth","list","--standalone","--format","json"]\n')
    })
  })

  test("(f) storedConnections gives up at the deadline even when the CLI ignores SIGTERM", () => {
    withTmpDir("hidden-hang-", (dir) => {
      const stub = path.join(dir, "stub-hang.mjs")
      writeFileSync(
        stub,
        ["#!/usr/bin/env node", 'process.on("SIGTERM", () => {})', "setTimeout(() => {}, 60_000)"].join("\n"),
      )
      chmodSync(stub, 0o755)
      const started = Date.now()
      expect(storedConnections([process.execPath, stub], {}, 500)).toBeUndefined()
      // SIGKILL ends the child; waiting for a SIGTERM it ignores would hang the launcher after a successful login.
      expect(Date.now() - started).toBeLessThan(10_000)
    })
  })

  test("(g) hiddenNotice names the provider, the consequence and where to change it", () => {
    const one = hiddenNotice("GEMINI_API_KEY is set, but it only configures", ["google"])
    expect(one).toContain('provider "google", which the packaged provider policy does not admit, so it stays hidden')
    expect(one).toContain("packages/guardrails/profile/opencode.json")
    expect(one).toContain('see README "Provider admission"')
    const two = hiddenNotice("RELAY_API_KEY is set, but it only configures", ["router-one", "router-two"])
    expect(two).toContain('providers "router-one", "router-two"')
    expect(two).toContain("so they stay hidden")
  })
})

describe("bin/opencode-guardrails: hidden providers (subprocess, stub CLI)", () => {
  /** A stub CLI: records its argv and answers the credential list with the canned connections. */
  function run(opts: { argv: string[]; env?: Record<string, string>; profile?: unknown; connections?: unknown }) {
    return withTmpDir("hidden-entry-", (dir) => {
      const stub = path.join(dir, "stub-cli.mjs")
      writeFileSync(
        stub,
        [
          "#!/usr/bin/env node",
          'import { appendFileSync } from "node:fs"',
          'appendFileSync(process.env.STUB_LOG, JSON.stringify(process.argv.slice(2)) + "\\n")',
          "const [first] = process.argv.slice(2)",
          'if (first === "auth") process.stdout.write(process.env.STUB_CONNECTIONS ?? "[]")',
          "process.exit(Number(process.env.STUB_EXIT ?? 0))",
        ].join("\n"),
      )
      chmodSync(stub, 0o755)
      const profile = path.join(dir, "profile")
      for (const sub of [profile, path.join(dir, "scratch"), path.join(dir, "home")])
        mkdirSync(sub, { recursive: true })
      writeFileSync(path.join(profile, "opencode.json"), JSON.stringify(opts.profile ?? { policies: rules }))
      const log = path.join(dir, "stub.log")
      const run = Bun.spawnSync(["node", binPath, ...opts.argv], {
        cwd: path.join(dir, "scratch"),
        env: {
          PATH: process.env.PATH ?? "",
          HOME: path.join(dir, "home"),
          XDG_CONFIG_HOME: path.join(dir, "config"),
          XDG_DATA_HOME: path.join(dir, "data"),
          OPENCODE_BIN_PATH: stub,
          OPENCODE_CONFIG_DIR: profile,
          STUB_LOG: log,
          STUB_CONNECTIONS: JSON.stringify(opts.connections ?? []),
          ...opts.env,
        },
      })
      const calls = readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
      return { status: run.exitCode, stderr: new TextDecoder().decode(run.stderr), calls }
    })
  }

  // The catalog table (provider-env.json) is the real one; these ids are in it.
  const connections = [
    { id: "google", connections: [{ type: "credential", label: "work" }] },
    {
      id: "anthropic",
      connections: [
        { type: "credential", label: "a" },
        { type: "env", name: "A" },
      ],
    },
    { id: "xai", connections: [{ type: "env", name: "X" }] },
    { id: "https://mcp.example.com/sse?token=not-for-stderr", connections: [{ type: "credential", label: "tavily" }] },
  ]

  test("(i) a set API key for a provider the profile does not admit is named at launch", () => {
    const out = run({ argv: ["models"], env: { ANTHROPIC_API_KEY: "not-a-key" } })
    expect(out.status).toBe(0)
    expect(out.calls).toEqual([["models", "--standalone"]])
    expect(out.stderr).toContain(
      'ANTHROPIC_API_KEY is set, but it only configures provider "anthropic", which the packaged provider policy does not admit',
    )
    // The value is a credential: it never reaches the notice.
    expect(out.stderr).not.toContain("not-a-key")
  })

  test("(i) an admitted provider's variable, a shared variable, a general credential and no variable stay silent", () => {
    for (const env of [
      { GEMINI_API_KEY: "not-a-key" },
      { ZHIPU_API_KEY: "not-a-key" },
      { GITHUB_TOKEN: "not-a-key" },
      {},
    ]) {
      expect(run({ argv: ["models"], env }).stderr).toBe("")
    }
  })

  test("(i) a profile without the catch-all deny hides nothing and prints nothing", () => {
    const out = run({
      argv: ["models"],
      env: { ANTHROPIC_API_KEY: "not-a-key" },
      profile: { policies: [{ action: "provider.use", resource: "zai", effect: "deny" }] },
    })
    expect(out.stderr).toBe("")
  })

  test("(i) a rule after the allow denies the provider again, as upstream reads it", () => {
    const out = run({
      argv: ["models"],
      env: { GEMINI_API_KEY: "not-a-key" },
      profile: { policies: [...rules, { action: "provider.use", resource: "google", effect: "deny" }] },
    })
    expect(out.stderr).toContain('GEMINI_API_KEY is set, but it only configures provider "google"')
  })

  test("(j) a malformed profile never keeps the CLI from starting", () => {
    // A diagnostic must not be able to take the launcher down with it.
    for (const profile of [{ policies: {} }, { policies: [null] }, { policies: "deny everything" }]) {
      const out = run({ argv: ["models"], env: { ANTHROPIC_API_KEY: "not-a-key" }, profile })
      expect(out.status).toBe(0)
      expect(out.calls).toEqual([["models", "--standalone"]])
      expect(out.stderr).toBe("")
    }
  })

  test("(k) after a successful `auth login`, a credential stored for a hidden catalog provider is named", () => {
    const out = run({ argv: ["auth", "login"], connections })
    expect(out.status).toBe(0)
    expect(out.calls).toEqual([
      ["auth", "login", "--standalone"],
      ["auth", "list", "--standalone", "--format", "json"],
    ])
    expect(out.stderr).toContain('A stored credential connects provider "anthropic"')
    expect(out.stderr).not.toContain('"google"')
    expect(out.stderr).not.toContain('"xai"')
    // An integration that is not a model provider is known by a URL that may hold a token: it is never printed.
    expect(out.stderr).not.toContain("not-for-stderr")
  })

  test("(k) the `login` alias is checked too", () => {
    const out = run({ argv: ["login"], connections })
    expect(out.calls).toEqual([
      ["--standalone", "login"],
      ["auth", "list", "--standalone", "--format", "json"],
    ])
    expect(out.stderr).toContain('A stored credential connects provider "anthropic"')
  })

  test("(l) a login against another server is not followed by a look at this store", () => {
    const out = run({ argv: ["auth", "login", "--server", "https://example.com"], connections })
    expect(out.calls).toEqual([["auth", "login", "--server", "https://example.com"]])
    expect(out.stderr).toBe("")
    const grouped = run({ argv: ["auth", "--server", "https://example.com", "login"], connections })
    expect(grouped.stderr).toBe("")
  })

  test("(m) no list runs, and nothing is printed, for a failed login or any other command", () => {
    const failed = run({ argv: ["auth", "login"], connections, env: { STUB_EXIT: "1" } })
    expect(failed.status).toBe(1)
    expect(failed.calls).toEqual([["auth", "login", "--standalone"]])
    expect(failed.stderr).toBe("")
    const list = run({ argv: ["auth", "list"], connections })
    expect(list.calls).toEqual([["auth", "list", "--standalone"]])
    expect(list.stderr).toBe("")
  })

  test("(n) help and version requests stay silent", () => {
    expect(run({ argv: ["--version"], env: { ANTHROPIC_API_KEY: "not-a-key" } }).stderr).toBe("")
    expect(run({ argv: ["models", "--help"], env: { ANTHROPIC_API_KEY: "not-a-key" } }).stderr).toBe("")
  })

  test("(o) OPENCODE_GUARDRAILS_HIDDEN_NOTICE=off silences both warnings", () => {
    const off = { ANTHROPIC_API_KEY: "not-a-key", OPENCODE_GUARDRAILS_HIDDEN_NOTICE: "off" }
    expect(run({ argv: ["models"], env: off }).stderr).toBe("")
    const login = run({ argv: ["auth", "login"], connections, env: off })
    expect(login.calls).toEqual([["auth", "login", "--standalone"]])
    expect(login.stderr).toBe("")
  })
})
