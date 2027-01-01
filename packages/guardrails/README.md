# Guardrails Distribution

This package is the thin internal distribution layer for the guardrails plan.

It should be understood as the Cor-Incorporated-specific layer that sits on top of upstream-compatible OpenCode, not as a separate reimplementation of the core runtime.

It keeps upstream OpenCode as the runtime and adds organization policy at the edges:

- `bin/opencode-guardrails` sets `OPENCODE_CONFIG_DIR` to the packaged profile and then runs the upstream 2.x CLI (`@opencode/cli`) on a private server — see Usage
- `managed/opencode.json` is the admin-managed profile for system deployment
- `profile/` contains the packaged custom config dir defaults, including `AGENTS.md`, `opencode.json`, and the guardrail plugin

## Design intent

This package exists to preserve the operating model imported from `claude-code-skills` without turning OpenCode into a deep fork.

- mechanism-first guardrails
- fast feedback before slower workflow gates
- pointer-based instructions instead of bloated always-loaded prompts
- runtime verifiability over "the code exists, so it must work"

Those principles come from `claude-code-skills` epic `#130` and are tracked in this fork under `specs/ai-guardrails-anti-patterns.md`.
They now also explicitly inherit Anthropic's `The Complete Guide to Building Skills for Claude` as the BDF-equivalent source for progressive disclosure, use-case-first design, and measurable testing discipline.

## Positioning

When describing this package or this fork externally, use wording close to:

- forked from OpenCode
- compatibility with upstream preserved where practical
- Cor-Incorporated-specific policy and workflow layer added in `packages/guardrails`

Avoid wording that implies this package replaces OpenCode itself. The intended architecture is still upstream engine plus thin internal distribution.

## Upstream strategy

- The fork `dev` is re-based on upstream `anomalyco/opencode` `dev` (2.x, `@opencode/cli`); this package is the only
  fork-owned code and it carries no core patches (2026-10-19 re-platform, Cor-Incorporated/opencode#342)
- Upgrade upstream first, then update this package only where the extension surface changed
- Prefer `managed/` and `profile/` assets over core patches

## 2.x plugin API (how the 1.x plugins run on upstream)

Upstream 2.x replaced the 1.x plugin API (`server(input) → hooks object`, `@opencode-ai/plugin`) with
`@opencode/plugin`'s `setup(ctx)` and per-domain registrations, and a configured local plugin is a **directory** whose
`index.ts` default-exports `{ id, setup }`. 2.x also auto-discovers every top-level `*.ts` under `<config dir>/plugins/`
as a plugin, so the 1.x sources moved to `profile/src/` and `profile/plugins/` holds only the two entry directories.
`profile/src/guardrail.ts` and `profile/src/team.ts` are kept in their 1.x shape (every policy test runs against them
unchanged); `profile/src/v2/` is the bridge:

| file                                                  | role                                                                                                                                                                                               |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/v2/adapter.ts`                                   | 1.x hook object → 2.x registrations (`session.hook` prompt/context/compaction, `tool.hook`, `shell.hook("create.before")`, `tool.transform`, `event.subscribe`). Mapping table in the file header. |
| `src/v2/client.ts`                                    | 1.x SDK-shaped `client.session.*` over `ctx.session.*` (create / promptAsync / prompt / messages / status / abort) for team.ts                                                                     |
| `src/v2/events.ts`                                    | session status derived from `session.status` / `session.execution.*` events (2.x has no status call in the plugin domain)                                                                          |
| `src/v2/tool.ts`                                      | 1.x `tool({ args: tool.schema.* })` helper emitting JSON Schema (no zod), defaults filled before `execute`                                                                                         |
| `src/v2/background.ts`                                | local copy of the 19-line `Background` registry team.ts used from core                                                                                                                             |
| `plugins/guardrail/index.ts`, `plugins/team/index.ts` | the directory entries listed in `profile/opencode.json` `plugins`                                                                                                                                  |

Tool vocabulary: 2.x renamed the built-in tools and their argument keys (`bash→shell`, `task→subagent`,
`write/patch→edit`; file tools take `path`, the subagent tool `agent`, the shell result `metadata.exit` — the same table
upstream applies to migrated v1 config in `packages/core/src/v1/config/migrate.ts`). The 1.x guards compare against the
old names, so the adapter translates every tool call to the 1.x shape before the hook and back afterwards
(`toV1Call` / `toV2Input`); a native `patch` is judged as one `edit` per touched path (move destinations included).
A 2.x tool resolves a relative `path`, patch path or shell `workdir` against `ctx.location.directory`, while the 1.x
guards resolve against `process.cwd()`; the two differ for a team worker moved into its own worktree on a server
started elsewhere, so the 1.x view carries those paths already absolute at the location. For a shell `workdir` other
than the session directory the runtime guard resolves the command's path tokens at that workdir instead of matching
`.opencode/guardrails/` text only (Cor-Incorporated/opencode#345). `guardrail-shell.ts` adds blocks on top of that and
never removes one (#349). When a command could change its directory (`cd` in any spelling, `pushd`/`popd`, CDPATH,
`-C`, `$(…)`), every path token counts as a possible base. The guard does not try to work out which `cd` ran. It also
blocks a dir-target writer (`cp`, `mv`, `rm`, `tar`, `find -delete`, …) that names the runtime or `.opencode`, a glob
that can match the runtime, and quoted code under `eval`, `sh -c` and inline interpreters. Such a command passes only
when every segment is read-only. A path no guard rewrote goes back to the tool as written.
The plugin keeps its state in `<session directory>/.opencode/guardrails` and team runs in
`<project root>/.opencode/guardrails/team-runs`. A session opened below the repo root has the two roots apart (core walks
up to `.git` for the project), so both are plugin-owned for file tools and for the shell check
(Cor-Incorporated/opencode#347). On a filesystem that folds case (APFS, NTFS) a case variant such as
`.OPENCODE/Guardrails/state.json` is the same file and is plugin-owned as well (#349).
The shell guards judge a command from its text and cannot see every spelling that writes the state: #352 lists what
they refuse that they need not. Its sed items were lifted on 2026-11-29 with the owner's approval: a sed is a read in
the shape `sed [-n|--quiet|--silent] [-E|-r] [-s] [-u] [-z] [-e <script>…] [-f <file>…] [--] <script> <path>…` whose
scripts only read (`sedReadOnly` in `guardrail-sed.ts`), and the write check (`bash()`) reads a plain command as the
shell hands it over, so a `sed` among the arguments of `rg` / `grep`, a `-i` inside a script and a comment are not
writes. A `-f` file is judged by its content, read from the shell's `workdir`; after a `cd` in the command a relative
one is not a read, and a file swapped between that read and sed's is not seen (the integrity record below is the
backstop). A script is read as sed reads it (`guardrail-sed.ts`): a `[…]` class may hold the delimiter, a label
ends at a blank for GNU sed, and a line over 1000 bytes is not a read (BSD sed cuts it in two). Still refused
although they only read, and not in #352's list: `sed … >/dev/null` and a `>` inside a quoted
script (the redirect pattern), `sed … 2>/dev/null` (a redirection in the segment), `sed … | grep -c w x` (the `w file`
text check), `--expression=` / `--file=` (GNU `--option=value` is not in the shape), and a pipe into `sort` or `echo`,
or a wrapper such as `timeout`, which are not readers. One known bypass is still open on this tree.
`cd .open""code/guardrails && printf … >
state.json` splits the runtime path with quotes (OC-N5, aidd-governance #216; measured 2026-11-29 on
`shellReachesRuntime`, which does not take the command as reaching the runtime, while the plain `cd` form is refused), and
a `{` inside a word is reported to reset the comment state (Codex route A r8, unmeasured). They are listed here, not fixed
one by one (ADR-012, #354): the text guard is an early, best-effort refusal, and integrity detection is the guarantee.

**Integrity of the state** (#354, `src/guardrail-integrity.ts`): every write to `state.json` is recorded as the SHA-256 of
the file's bytes (with its size and the time) in `$XDG_STATE_HOME/opencode/guardrails/<id>.integrity.json` (or
`~/.local/state/opencode/guardrails/` when the variable is unset), outside the project by default; a caller's own
`XDG_STATE_HOME` is honored as given. `<id>` is the first 32 hex digits of the SHA-256 of the project directory's real
path, so a worktree or a copy of the repo at another path has no record, and two spellings of one directory (a symlink,
a case variant on a filesystem that folds case) share one. The record directory is plugin-owned like the runtime: file
tools are denied on it and the shell guard judges a command that names it as one that reaches the runtime. The
launcher reads the caller's `XDG_STATE_HOME` before it loads a `.env` of the launch directory, so that file cannot move
the records into the project. The shell env carries the guardrail mode and no path (`OPENCODE_GUARDRAIL_STATE` and
`OPENCODE_GUARDRAIL_ROOT` are gone: nothing read them, and an allow-listed interpreter could write the state through
`process.env` with no path in the command text).

Readers and writers share a lock beside the state (`state.json.lock`), taken by `mkdir` and held for microseconds, so
two processes do not interleave a read and the write that follows it; a lock older than two seconds belonged to a
process that died holding it and is cleared. The plugin reads its state only through `ctx.read()`. A file that is not
what the plugin last wrote (rewritten, a link or something else than a regular file, larger than the plugin writes, or
written without a record) is not trusted and nothing of it is kept: the ledger gets one `guardrail.block` row with
`rule: "state.tampered"`, `decision: "deny"` and both hashes, written before the state goes back to the conservative
values (`reviewed: false`, `factchecked: false`, both reviews pending), and `last_block` names it, which the state
summary of `/review`, `/ship` and the other commands shows; the summary keeps the time of the tamper after a session
start has cleared `last_block`. How many tasks were running is exactly what the rewritten file cannot say, so the
`task` tool admits none for the five minutes after which a task counts as stale anyway (the packaged `team` and
`background` tools start worker sessions of their own and are not paused). The state is replaced by a new file renamed
over the name, so a link planted there is replaced and not followed; a directory with content at the name is left
alone and the write fails. After the upgrade, the first read in a project finds no record and reports one such row.

What this does not do, written down rather than hidden: a missing state file is no state and is not reported (the
record may be left from an earlier project at the same path, a worktree recreated under the same name, which must
not be accused of anything), so deleting the file resets the state as it did before this change; a write of the same
bytes is not a change; an old pair of both files restores an old state; each `XDG_STATE_HOME` has its own records, so a
project opened from two different ones (the desktop app's isolated mode sets its own) reports one row at each switch.
The guarantee is for every write the text guards, the file tools and the permission rules refuse, and for any other
rewrite of the state alone: a shell that can write the state can write the record under the XDG state dir too, and a
writer that writes both consistently is indistinguishable from the plugin. A root of trust outside what a session's
tools can write is not something the plugin provides on its own; that is the owner's design decision (#354, ADR-012).
"Notary daemon" below is that root, for the daemon's lifetime (Cor-Incorporated/opencode#407, PR A; the client side is PR B).
A writer that does not take the lock (an older plugin, a shell) and sits between its two files is not reported while
it runs: a mismatch counts once the pair has held still across pauses of 2, 5, 10 and 20 ms, files that keep changing
mean a writer is active, and the hook then fails closed with a message and writes nothing. The guards and the
permission rules still refuse what they recognise.

The state, the record and the ledger are read and written through `node:fs`, synchronously, and nothing yields between a
read and the write that follows it. `Bun.file(path).text()` returned the content from before a resolved `Bun.write` of the
same path inside the 2.x server (measured 2026-11-29 with `readFileSync` side by side: same inode, same millisecond, other
bytes), so the first shape of this change reported the plugin's own file as tampered in 6 of 8 session pairs; through
`node:fs`, none in 40 sessions since. A guard that cannot write its state or its record fails closed with a message
that names both paths. The ledger (`events.jsonl`) is appended with `O_APPEND`: its earlier read-then-write lost the
previous row when two appends overlapped (1 row of 50 survived).
Worker permission rules and the 1.x per-prompt `tools: { x: false }` lists go through the same mapping as 2.x
`permissions` (deny rules), and a worker
created with `parentID` is moved to its isolated directory afterwards because the 2.x host lets a child inherit the
parent's location.

Known gaps of the bridge (documented, not hidden): 2.x expands a command into a plain prompt and offers no wrap point
(`CommandEditor` only adds commands), so the five packaged command templates end with a marker
`<!-- guardrails:command=NAME -->` that the prompt hook recognises to run the 1.x `command.execute.before`
(`workflow_phase`, state summary); a command without the marker is only recognised as literal `/name` text.
`dropKeylessCatalogLanes` cannot mutate the live 2.x config and only shapes the whitelist. The provider gate runs on
the `context`, `compaction`, `generate` and `title` hooks and reads model cost/status from `ctx.model.list()`
(cached, misses included); a model missing from the catalog has unknown cost, which is not treated as free-tier.
`session.status` / `session.idle` have no publisher in 2.x core; worker status is derived from the
`session.execution.*` events and a failed execution is surfaced to team.ts as an errored assistant row.

Tests: `bun test profile/src profile/plugins` (from `packages/guardrails`; `bunfig.toml` preloads `test/preload.ts`, which
points `XDG_STATE_HOME` at a temp dir so the integrity records of the test projects stay out of the developer's).
Above them, `smoke/native-cli.ts` (`smoke/README.md`) runs the installed CLI through the real launcher, this profile
and the deployed AIDD plugin against a loopback model, and reads the two ledgers: the allowed shell, the refused
runtime write, H17's iteration and completion refusals, the tampered-state row and the invalid policy (#365). `src/v2/adapter.test.ts` drives the real v2
entries with a recording 2.x ctx; `src/plugin-loads.test.ts` pins the loader facts against upstream source.
Runtime settings use the native 2.x `providers` schema in both `opencode.json` copies. The plugin-owned allowlists
live separately in `profile/model-policy.json` and `managed/model-policy.json`; the guardrail entry reads the
packaged policy and enforces it on all four model request hooks. The policy must be a provider record covering every
provider declared by the same profile's native configuration; an array or partial policy keeps those hooks blocked
and records the denials. Explicitly configured additional providers can supply their own matching policy entries.
`src/native-config.test.ts` passes both runtime files through the real normalizer and requires zero
unsupported, invalid, or conflicting settings. Catalog synchronization updates the two policies and the `paid` sets
without changing runtime model overrides.

The catalog source is upstream's bundled models.dev catalog, `packages/core/src/models-dev/snapshot.txt`, which every
upstream sync brings along. Refresh with `python3 scripts/sync-model-whitelist.py --refresh-snapshot --apply` and
commit the snapshot and both policies together; the no-argument check (CI `guardrails` job) fails when that catalog has
a model the committed snapshot lacks. 2.x offers each `experimental.modes` entry as its own model id (`gpt-5.5-fast`),
so those ids are admitted with their model. For a model the catalog defines, runtime `providers` may only switch it
off (`disabled`); `model-whitelist.test.ts` fails on a fork-side copy of such a model, because the copy freezes its
prices and capabilities on the day it was made. Fork-only lanes (`cor-local`, `eval-candidate`) keep their own model definitions.

### Notary daemon

The integrity record above is written by the plugin, under the same uid as the session, so a shell that can write
`state.json` can write the record too. The notary daemon (`notary/notary.ts`, Cor-Incorporated/opencode#407, PR A) is a
trust root outside that: a process of its own that keeps, in memory, the SHA-256 of a project's plugin state as the
opencode process itself wrote it, and answers whether a hash is one of them. What a session's tools cannot do is write
that memory; every file the daemon writes under `~/.opencode-2` they can write as well (same uid). The guarantee holds
within one daemon lifetime.

Protocol: one JSON object per connection on a unix socket, one JSON line back, then the daemon closes the connection.

- `{"op":"record","pid":<n>,"project":"…","sha256":"…"}`: the opencode process names the hash of its project's plugin state
- `{"op":"verify","project":"…","sha256":"…"}`: anyone who reaches the socket asks whether a hash is recorded
- `{"ok":true|false,"reason":"…"}`: the answer. `verify` answers `recorded` (ok), `copy`, `unknown` or `record broken`;
  `record` answers `recorded` (ok), `record broken`, `peer unknown`, `pid mismatch`, `executable mismatch`,
  `uuid mismatch`, `not enrolled` or `enroll failed`; a value that is neither request answers `bad request`

Trust boundary, plainly. Memory is the root. `notary/store.ts` keeps a copy of the records under
`~/.opencode-2/libexec/records/<project-hash>.json`, HMAC-signed with a key beside them, and the daemon loads the copies
at its start; one that does not verify makes its project answer `record broken`. The copy is what lets the daemon answer `copy` instead of `unknown` after a restart, and nothing more: every hash the daemon has only from a copy answers `copy`, which is never a vouch, and the client (PR B)
treats it as unverified. The reason is that the key sits beside the copies under the same uid, so a session's tools can
read it, forge a copy with a valid HMAC and bounce the daemon (launchd `KeepAlive` starts it again). A forged copy can
only ever produce `copy` answers; an accepted `record` in the current lifetime is what turns a hash into `recorded`.
The Keychain does not help a script daemon of the same uid: an item the daemon reads without a prompt, the session's
tools read through the same bun.

The peer check: `record` is accepted only from a process of the configured executable whose code-signing UUID is the
enrolled one. The daemon reads the peer from the kernel (`LOCAL_PEERPID` and `LOCAL_PEERUUID` through `bun:ffi`, the
executable through `proc_pidpath`; Node 24 has no ffi, measured 2026-11-30) and holds that (a) the pid is the one the
message names, (b) the executable of that pid is the configured opencode binary and (c) its UUID is the enrolled one,
compared in upper case on both sides so that it does not depend on the case a library prints. A shell child cannot
forge a socket peer. The limit: any process of that binary passes, the TUI, `opencode run` and ACP alike; the check
tells the binary, not the command. `verify` is unauthenticated.

Install is the owner's step: `bun notary/install.ts [--executable <path>] [--uuid <uuid>] [--enroll]` writes the launchd
plist and `~/.opencode-2/libexec/notary.json` and prints the `launchctl` commands; it runs none of them. macOS only
(`LOCAL_PEERPID` and `LOCAL_PEERUUID` are macOS socket options; launchd).

Paths: the socket is `$XDG_STATE_HOME/opencode/guardrails/notary.sock`; the config and the copies are under
`~/.opencode-2/libexec`. `XDG_STATE_HOME` must be the same for the install shell and the sessions, or the daemon listens
where nobody connects, so `install.ts` always writes it into the plist: the install shell's value, else the launcher's
default `~/.local/state` (`bin/opencode-guardrails` sets it for every session). Tests: `bun test notary` from
`packages/guardrails`, under bun (Node cannot load `bun:ffi`); the daemon and install tests run on macOS only, the path
and store tests anywhere. CI runs them as the job `notary (macos)` in `.github/workflows/guardrails.yml`.

## Current scope

Current contents focus on the first thin-distribution slice:

- packaged wrapper entrypoint
- managed enterprise defaults
- packaged custom config dir profile
- packaged plugin for runtime guardrail hooks
- guarded `implement` and `review` agents plus packaged `/implement`, `/review`, `/second-read`, `/ship`, and `/handoff` workflow commands
- declarative provider admission policy; the admitted providers are listed under "Provider admission" below
- scenario coverage for managed config precedence, project-local asset compatibility, plugin behavior, and workflow safety defaults

Planned next slices are tracked in the fork:

- epic [#1](https://github.com/Cor-Incorporated/opencode/issues/1)
- MVP readiness epic [#16](https://github.com/Cor-Incorporated/opencode/issues/16)
- safe agents and commands [#5](https://github.com/Cor-Incorporated/opencode/issues/5)
- provider policy [#6](https://github.com/Cor-Incorporated/opencode/issues/6)
- scenario/replay harness [#7](https://github.com/Cor-Incorporated/opencode/issues/7)
- plugin hardening wave 2 [#13](https://github.com/Cor-Incorporated/opencode/issues/13)
- post-MVP CI and release gates [#14](https://github.com/Cor-Incorporated/opencode/issues/14)
- post-MVP broader asset migration [#12](https://github.com/Cor-Incorporated/opencode/issues/12)

## AI agent instrumentation quality gate

Historical note: a Traceability Matrix that pointed at a deleted instrumentation plugin (removed in #277) was retired from this README. Live push protection is implemented by `profile/src/guardrail-git.ts`. Acceptance evidence for anti-pattern work lives in `specs/ai-guardrails-anti-patterns.md`.

## Usage

Run the wrapper directly:

```sh
opencode-guardrails
```

What the wrapper does on the 2.x CLI (since the 2026-10-19 re-platform, #343):

- **CLI binary**: `OPENCODE_BIN_PATH`, else the first `opencode` on `PATH` that is not a wrapper around this launcher. A monorepo checkout is not used (`bun install` does not fetch the `@opencode/cli-*` binaries).
- **Private server**: server-backed commands get `--standalone` after the command leaf, and the TUI gets it first. Local configuration commands and server lifecycle commands pass through; `debug` leaves are checked against the selected CLI version. See [launcher arguments](./launcher-arguments.md). The background service retains its startup environment; `OPENCODE_GUARDRAILS_ALLOW_SERVICE=1` deliberately keeps that connection.
- **`run` stdin**: upstream `run` reads a non-TTY stdin to EOF before it starts, so a socket nobody closes (the stdio of a Node/libuv harness or an agent's shell tool) would hang it. For a socket stdin, input that starts within `OPENCODE_GUARDRAILS_STDIN_WAIT_MS` (default 1000) is read to EOF and passed on unchanged; with none by then the CLI gets an empty stdin and the launcher prints a one-line notice. This also holds with `OPENCODE_GUARDRAILS_ALLOW_SERVICE=1` and when no message argument is given (the CLI then stops with "You must provide a message" instead of waiting; upstream's own fix, anomalyco/opencode#61911, waits only when a message argument is given). Pipes, files, terminals and help/version requests are left to the CLI. Retire it once the CLI includes #61911. See `bin/run-stdin.js`.
- **Config layering**: in 2.x `OPENCODE_CONFIG_DIR` _replaces_ the global config directory, so the user's global `opencode.json(c)` is handed back through `OPENCODE_CONFIG`. Extra plugin directories (for example the AIDD H17 control) go in `OPENCODE_GUARDRAILS_EXTRA_PLUGINS` (`:`-separated) and are merged into `OPENCODE_CONFIG_CONTENT`.
- **gh config**: gh reads its config from `$XDG_CONFIG_HOME/gh`. When a wrapper overrides `XDG_CONFIG_HOME` for opencode's own state (the live `opencode2` launcher does) and keeps no gh config there, the launcher hands the real directory back through `GH_CONFIG_DIR`, so `gh`, and with it the packaged `/ship` and `/review` commands, stay signed in.
- On this Mac the entry point is `~/.local/bin/opencode` → `opencode2` (claude-code-skills `opencode/launcher/opencode2`), which calls this wrapper from the main checkout.

Paths under `packages/opencode/src/…` cited further below describe the 1.x runtime the fork ran before the re-platform; that package no longer exists upstream.

It respects an existing `OPENCODE_CONFIG_DIR` so project- or environment-specific overrides can still replace the packaged profile when needed.

The packaged profile defaults to the `implement` agent. Review and release-readiness work should run through the packaged `/review`, `/second-read`, `/ship`, and `/handoff` commands so the workflow stays read-only at the gate layer. The full tier of `/ship` takes two reads: `/review`, then `/second-read` — a fresh read-only session on GLM-5.4 (`opencode2 run --agent review --model zai-coding-plan/glm-5.4`, run from the PR worktree; the second reader since 2026-11-30, in place of Codex CLI), posted verbatim as a PR comment. `/ship` takes the newest such comment, requires its `Head:` line to be the PR's head, and passes only with the exact line `Second read (zai-coding-plan/glm-5.4): no open P0/P1`. That reader runs no tests or probes (read-only `git` and `gh` queries only): it judges the diff against the probe outputs the implementer supplies and returns what the evidence cannot settle as a question to measure, so the proof of a fix stays with the tests that fail without it.

**Working directory**: the `machines` flag stays off for guarded sessions and both profiles deny the `cd` tool (`permission.cd`). Under that flag (on by default in local and dev builds) core follows a session cwd set by `cd` and resolves a machine-prefixed path to the file it names, while the guardrail plugin cannot read that cwd, judges a path at the session's directory and reads such a path as a plain file name; after `cd ..`, or with a path such as `local:<location>/.opencode/guardrails/state.json`, a write would reach the plugin-owned state unjudged. `bin/opencode-guardrails` sets `-machines` in `OPENCODE_FLAGS` (a project config cannot shadow it; a caller that names `machines` in the environment it starts the launcher with is left alone, while a `.env` in the launch directory is not the caller's decision: the launcher reads the environment before it loads that file and appends its entries last, where core keeps them), both profiles also set `experimental.machines: false`, and a denied tool is not offered to the model at all. Agents change directory with a shell `workdir` or an absolute path instead (`profile/src/native-config.test.ts` and `profile/src/machines-flag.test.ts` pin both). The `opencode_api` flag is kept off the same way: upstream turned it on by default in local and dev builds on 2026-11-28 (#66924), and under it a Code Mode script calls the server's HTTP API signed in, as the `opencode api` shell command, which reaches the generation endpoints outside the model gate. Both profiles set `experimental.opencode_api: false`, the launcher adds `-opencode_api` next to `-machines`, and releases do not offer the flag.

### Provider admission

Admission is default-deny and lives in `profile/opencode.json` and `managed/opencode.json`: `policies` denies `provider.use` on `*` and allows the providers named after it, and upstream removes a denied provider before anything lists it. The profile loads before the user's global, project and `OPENCODE_CONFIG_CONTENT` layers, and the earlier-loaded document wins a policy tie, so **a credential alone never makes a provider appear, and no user or project config can add one**. On 2026-11-28 a Gemini key was set and "Google" was missing from the picker for that reason.

The admitted providers are `zai-coding-plan`, `openai`, `deepseek`, `openrouter`, `google`, `cor-local` and `eval-candidate`. Each is also declared under `providers` (an empty block for a catalog provider) and has a whitelist in both `model-policy.json` copies. The guardrail plugin checks that whitelist on the model requests the session's hooks see (the prompt, compaction, `generate` and `title` hooks) and on the two tools that send a request of their own, `generate_image` and `generate_video`; until 2026-11-28 those two were the one way from a built-in tool to a model outside the whitelist. Each of them asks permission for the model it resolved — the one the call named, otherwise the one core picked (a configured default, the session's provider, the newest available) — and the plugin denies that evaluation (`ctx.permission.hook("evaluate")`, `MEDIA_TOOLS` in `profile/src/v2/adapter.ts`) through the same gate. The request is matched against the catalog as a whole, so the model is judged as it is and never substituted: a model id that itself contains a `#` is told from a variant, and a request that is not exactly one catalog model (one the catalog does not list, or one that configuration sends to another model: through `modelID`, or through a model name placed later in the request, in the `body` or the `settings` of the provider, of the model or of the selected variant — the flat `model` key, `native.model`, the earlier `providerOptions.model` and `extraBody.model` included, composed the way core merges them) is refused rather than guessed. When core reports a catalog change the rows are read again at the next request, and are not judged on until that read has succeeded; rows that could not be refreshed for a minute are not judged on either, since a mapping may have changed. For that reason the whitelist also carries the image and video models of the admitted providers (`scripts/sync-model-whitelist.py` admits every image and video model of an admitted provider). As for the other providers, preview ids, models whose status is not active and free-tier models are refused, so a deprecated image model such as `openai/gpt-image-2` is refused too. Core keeps per-token text prices only, so an image or video model priced per image or per second reads as cost 0; `paidMedia` in `profile/src/guardrail-patterns.ts` lists the billed ones for the providers that are not in `paid`, every media model the catalog gives a price, so that they are not taken for a free tier (the plan providers' media models are in `paid`). One the catalog lists without a price is taken for a free tier and refused, as a chat model without text prices is. Whether a media model is billed is read from those two sets alone, not from the cost of its catalog row, which a provider's model config can set. The gate sees the two tools and nothing else: not a plugin's own tool that calls the host's generation API, not the `opencode api` command run from a shell, nor, in a local or dev build with the `opencode_api` flag on, a Code Mode `fetch` to the server's generation endpoints. Those are outside this gate, and so is a change made while a permission prompt is open: core resolves the model again when it sends the request. A host whose plugin API has no permission hook cannot carry the gate: the adapter says so on stderr and the media tools are not gated there (no CLI that ships the media tools lacks the hook).

To take image or video generation away from an agent, deny the tool where permissions are set: `"generate_image": "deny"` under `permission` in `opencode.json` (the way `cd` is denied), a `{ "action": "generate_image", "resource": "*", "effect": "deny" }` rule in an agent's `permissions`, or a `policies` entry `{ "action": "tool.use", "resource": "generate_image:*", "effect": "deny" }`. Core then refuses the call before any model is requested. To withdraw one model, disable it where core decides availability (`providers.<id>.models.<model>.disabled: true` in `opencode.json`). The whitelist itself covers the catalog: `scripts/sync-model-whitelist.py` fails on a catalog model missing from it, and `--apply` adds such a model back.

A declared catalog provider is listed before it has a key; its requests then fail at the provider until one is set (`GEMINI_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY` or `GOOGLE_API_KEY` for `google`, or `opencode auth login`). `google` is not in `paid`: every chat model it offers carries a price except the two Gemma models, which are a free tier. The `zai` platform lane (`api.z.ai/api/paas/v4`) is not admitted; enabling it requires its own Standard API credential and billing entitlement (see "ZHIPU_API_KEY (z.ai lane credential bridge)" below).

To admit a provider, name it everywhere `profile/src/provider-admission.test.ts` reads; the test names what is missing:

1. `policies`: one more `provider.use` allow after the catch-all deny, in both `opencode.json` copies.
2. `providers`: one block in both copies (`{}` for a catalog provider; a full definition for a fork-only lane such as `cor-local`).
3. Model ids. For a provider the catalog lists, `python3 scripts/sync-model-whitelist.py --refresh-snapshot --apply` writes its whitelist into both `model-policy.json` copies. For a provider defined in the profile, list its configured model ids in both copies. The runtime loader rejects the whole policy if any whitelist is empty.
4. Cost. A provider whose models report cost 0 while a plan bills them goes into `PAID_PROVIDERS` in that script and gets a `paid` entry in `profile/src/guardrail-patterns.ts`. The script only fills entries that already exist, so add the `paid` entry first. A provider outside that tuple gets a `paidMedia` entry instead, for the image and video models the catalog bills: they read as cost 0 too, having no per-token text prices. That entry the script makes equal to the catalog on `--apply`, and the check fails on an id the catalog no longer prices, so it also goes first.
5. The list of admitted providers above.

Two warnings keep a hidden provider from being a mystery, and `OPENCODE_GUARDRAILS_HIDDEN_NOTICE=off` turns both off. At every launch `bin/opencode-guardrails` prints on stderr an environment variable that is set, ends in `_API_KEY`, and is declared only by providers the profile denies (`provider-env.json`, which the same script refreshes from the catalog). A variable an admitted provider also declares, such as `ZHIPU_API_KEY`, is not reported; neither is a general credential a provider merely accepts, such as `GITHUB_TOKEN` or `AWS_ACCESS_KEY_ID`. A key with another name (`BAILING_API_TOKEN`), or one the catalog does not list for its provider, is not reported either, and a few catalog names are generic enough to belong to another tool (`NOVA_API_KEY`, `ECHO_API_KEY`). After a successful `opencode auth login` on the private server, the launcher names the catalog providers a credential was stored for that the profile denies; it does not look after a login against another server. Both warnings read provider names only (`bin/hidden-providers.js`).

### Project-local plugins

The server of this profile does not load a plugin a project can bring: not one under a project's `.opencode/plugin(s)/`, not one that an `opencode.json(c)` of the project or of any directory above it lists, not one named as a package, not one whose path climbs out of a trusted directory through `..`. A plugin the model wrote under a project's `.opencode/plugins/` ran inside the next session's server (measured, opencode#411): upstream discovers both directories under every config directory, a project's `.opencode/` included, and loads the `plugins` entries of every document it reads. So `profile/opencode.json` and `managed/opencode.json` deny `plugin.use` on every plugin and allow, after the deny, what `OPENCODE_GUARDRAILS_PLUGIN_ALLOW` (and `_2` … `_32`) names; `bin/plugin-policy.js` fills those on every launch with the exact target strings of the plugins that are the caller's and not a project's: what upstream discovers under the two directories that are not a project's — the profile's own (`OPENCODE_CONFIG_DIR`) and the platform's system directory (on Windows ProgramData on the drive of `%SystemRoot%`, as core reads it from the kernel; `%ProgramData%` does not move it), both writable by the owner or an administrator only — and the targets the caller's documents name: the user's global config file (`OPENCODE_CONFIG`), the content layer the caller started with, `OPENCODE_GUARDRAILS_EXTRA_PLUGINS` and `OPENCODE_GUARDRAILS_PLUGIN_DIRS`. No allow carries a `*`: upstream's wildcard spans `/../`, so a `<trusted>/*` would also match a path that climbs out of the trusted directory, and a document of the project could name one. A plugin that is not on disk at launch is not allowed until the next launch; a plugin beyond the 32 slots is not allowed, and the launcher says so on stderr. Upstream substitutes `{env:…}` before it parses the document, and the earlier-loaded document wins a policy tie, so no other document can allow what the profile denies. `OPENCODE_GUARDRAILS_PROJECT_PLUGINS=1` in the environment the launcher is started with opens every plugin; a value that arrives through a `.env` of the launch directory does not count, and neither does one for `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`, `OPENCODE_CONFIG_DIR`, `OPENCODE_CONFIG`, `OPENCODE_CONFIG_CONTENT` or `OPENCODE_GUARDRAILS_EXTRA_PLUGINS`: the launcher reads its environment before that file and keeps those as it found them. A plugin a config names as a bare package name is denied like any other; name its directory instead.

The write and edit tools also refuse the plugin-loading surfaces — `.opencode/plugin(s)/` and the directories themselves, `.opencode/opencode.json(c)`, the `opencode.json(c)` of the session directory, the project root and every directory above them, the `plugin`/`plugins` under the user config directory, the user's global config file, the file the caller hands through `OPENCODE_CONFIG` and the background service's saved `service.json` under the profile directory — and `.env` files, and the shell guard refuses a mutating command, an inline interpreter or a redirection that names one. The background service applies the `env` record of its saved configuration (`<profile>/service.json`, written by `opencode service set env` in any spelling) over the launcher's environment when it starts, and the CLI spawns the service itself; so, unless `OPENCODE_GUARDRAILS_ALLOW_SERVICE=1` is set, the launcher removes on every start the keys that decide the profile, the plugin allow, the binary and the config directories from every service record under the profile directory, and says so on stderr — the service inherits them from the launcher's environment instead. No command is refused by its spelling. A key saved under the flag does not survive a launch without it: keep the flag on every service command, or export the key — the stderr line carries each removed value, `OPENCODE_CONFIG_CONTENT` excepted. This is the second layer: the TUI process scans `<project>/.opencode/plugins/*/` for a `tui` entry on its own, with no `plugin.use` check, so for the TUI only this layer stands in front of a planted plugin, and its reading of a shell command is not complete (a path assembled from quoted pieces or a symlinked directory is not seen). The profile's own directory is not a surface yet (opencode#416). Agents, skills and commands under `.opencode/` are instructions and stay writable.

`profile/src/plugin-admission.test.ts` holds the statements, the launcher's decision and the launcher itself; the `planted` case of `smoke/native-cli.ts` holds the real CLI: a plugin under the project and one an ancestor's document lists are not loaded, and are loaded with the opt-in.

## macOS seatbelt: the shell cannot write the runtime, whatever the spelling (opencode#412)

The text guard (`profile/src/guardrail-shell.ts`) judges the command's words, and a shell can name a file in more spellings than a reader of text follows (`S=sed; $S -i`, a symlink, `cd`, a variable). On macOS the kernel refuses the write by path instead: with `OPENCODE_GUARDRAILS_SEATBELT=1` the plugin swaps the model's `shell` for a two-line wrapper that runs every command under `/usr/bin/sandbox-exec` with an embedded profile (`profile/src/guardrail-seatbelt.ts`). The profile is `(allow default)` plus, for any Location:

- `(deny file-write* …)` on this Location's runtime dirs (the integrity dir included), on every `.opencode/guardrails` anywhere (another worktree's runtime included), on `.env` files as the text guard's `sec` reads them (`.env.example`, `.sample`, `.template` excepted), on every `.opencode/plugin(s)` (the TUI scans those on its own, #411), and on the wrapper's own directory under the integrity dir;
- `(deny file-write-unlink …)` on every `.opencode` directory entry on the machine (another Location's can be renamed away and written under its new name otherwise — closed, with the K1 row for the rename → rewrite → restore sequence) and on the directories that hold a protected path: the project, the worktree, the integrity dir and each of their ancestors up to the root. The rule covers those entries, nothing else. It is `file-write-unlink` only: `chmod -R`, `rsync -a` and `touch` on them still pass (a `file-write*` there broke `rsync`, measured), and new links into the runtime are refused by the write deny;
- `(deny appleevent-send)` (compile-checked only: every binary that could send one is denied exec, and none was driven to send one in a test) and `(deny process-exec (literal …))` for `open`, `osascript`, `automator`, `crontab` and `sandbox-exec`, each of which is also `(deny file-read*)` so none can be copied from inside. `open` talks to LaunchServices over Mach, so `(deny mach-lookup (global-name "com.apple.coreservices.launchservicesd"))` denies that lookup too (text-checked only, like `appleevent-send`: every K2 control stayed green under it, but no row drives a binary into that lookup, and on the macos-15 runner it did not stop a copy of `open` placed before the sandbox — see the open points below; measured with every K2 control green — `git`, `gh`, `bun test`, `node`, `python3`, `rsync`, `chmod` and the rest; it did not stop a copy of `open` made before the sandbox on the macos-15 runner, see "Not closed"). A copied `open` or `sandbox-exec` exec'd from inside is refused at the copy; one made before the sandbox is killed on macOS 27.2.1 (`Killed: 9`; the macos-15 runner answers `sandbox_apply: Operation not permitted`, exit 71, for `sandbox-exec`);
- `~/.config/opencode/plugin(s)` is **not** in the kernel deny: it stays text-guard-only, as on `dev`. The kernel deny covers `.opencode/plugin(s)` everywhere.

**`cfg` files are protected by the text guard only** (the owner's ruling): a kernel deny on a tracked linter/formatter configuration breaks `git checkout` / `pull` / `merge` / `stash` when it differs (`unable to unlink old 'biome.json': Operation not permitted`) and kills scaffolders mid-generation, and the kernel cannot tell "restore committed" from "weaken". Nothing else is denied: reads, the network, and every write outside those paths are as before. Paths are written by real path, never into a regex; the wrapper's basename is the real shell's, so core keeps building that shell's arguments and its permission scan still reads the untouched command. The profile is embedded in the wrapper and the wrapper is re-placed before every command (bytes, mode and link count compared), so a hard link made to it outside the sandbox names a dead inode by the next command; a link planted at the `seatbelt/` directory's name before the sandbox is refused.

Off by default, macOS only. With the flag on and `/usr/bin/sandbox-exec` missing, the XDG state directory unwritable, or the `seatbelt/` directory a link, every shell command fails closed with a message that names the flag; on another platform the message says so. The launcher pins the flag before it reads a `.env`, so only the operator's environment turns it on — and it must be in the **server's** environment: the plugin runs in the server process, so a client started with the flag does not change an already-running elected server (nothing happens; the running server's environment decides). The user's `!` commands go through `Shell.create` too and are sandboxed the same way. The cost is about +10 ms per command for `sandbox-exec` itself and +16 ms through the wrapper (median of 20 runs; the per-command `place()` in the server is outside that number).

**The ledger row is best effort.** A refusal the shell printed and exited non-zero on leaves one `seatbelt.denied` row and a line in the tool output naming the layer; the exit is the tool's (`metadata.exit`), else the `Exit code: N` line. A command that prints the words and exits 0 forges nothing, and a refusal whose stderr was suppressed (`2>/dev/null`) leaves no row.

**Not closed, named plainly:**

- **Automation runs**: `packages/core/src/automation/shell.ts` resets `input.shell` after the hooks, so automation commands run unsandboxed (and outside the text guard, as before this change).
- **A hard link made to a protected file before the sandbox**: the sandbox refuses new links inside, but a link made earlier (an earlier session, or a legitimate `cp -al` / `rsync --link-dest` of the project) writes through. `state.json` is read as tampered on the plugin's next read (`nlink > 1`, `guardrail-integrity.ts`): the review state goes back to the conservative values and delegation is paused for five minutes, on every platform, always on, and heals on the next read once the link count is one again. **`events.jsonl`, `team-runs/*`, `.env` and the `cfg` files have no integrity check**, and a pre-sandbox link to one of them is the open point.
- **Other processes, other channels**: **a copy of `open` made before the sandbox ran with exit 0 under this profile on the macos-15 CI runner** (on macOS 27.2.1 the kernel killed it, `Killed: 9` — measured before the lookup deny existed, a property of the copied platform binary, not evidence that the deny works); the same holds for a copy of `osascript`, `automator` or `crontab` placed before the sandbox, and for a LaunchServices client compiled from inside (`clang` and `swiftc` are allowed and the network is open); the `(deny mach-lookup … launchservicesd)` rule did not stop it there, so whatever `open` talks to on that macOS is not the denied lookup (unverified which). Docker or a VM socket, `ssh localhost`, or a non-listed binary that reaches LaunchServices some other way, run something outside the sandbox. An escape the kernel kills (`Killed: 9`) prints no `operation not permitted`, so it leaves no `seatbelt.denied` row either. Before the flag is ever defaulted on: one K row that compiles a LaunchServices client from inside and drives it, on 27.2.1. `launchctl submit` and `bootstrap` are refused by launchd from inside (measured on macOS 27.2.1); the rest was not measured.
- **Stale `seatbelt/<hash>/` directories** (one per Location, never collected; they hold the wrapper only).
- **`sandbox-exec` is deprecated** by Apple although macOS 27.2.1 runs it without a warning; if it disappears, the flag fails closed and the text guard is what remains. Linux (bwrap / landlock) and Windows have no kernel deny here.
- A transcript shows the wrapper's path as the shell.

## Z.AI Coding Plan credentials and model access

[Z.AI's OpenCode guide](https://docs.z.ai/devpack/tool/opencode) requires the `Z.AI Coding Plan` integration and the
Coding endpoint `https://api.z.ai/api/coding/paas/v4`. The provider ID and endpoint alone do not establish the key's
scope. The API Keys management page separates **Standard** and **Personal Coding Plan** keys; keys issued in the
Standard tab since 2026-10-16 are for the Standard API. Select an existing key from **Personal Coding Plan** and use
`opencode auth login --standalone` with `Z.AI Coding Plan`. Keep the key out of logs and repository files.

Error `1113` can therefore occur with the correct endpoint when a Standard-only key is stored under the Coding Plan
integration. The account quota API returning a plan level or unused quota does not prove that key can make Coding
Plan model requests. Check the key scope and a bounded request through OpenCode before concluding that funds are
missing. See the [official FAQ](https://docs.z.ai/devpack/faq).

Model access is a separate entitlement. `glm-5.3` is the default; `glm-5.2-highspeed` and `glm-5.3-highspeed` are
disabled in native configuration because a Coding Plan subscription does not by itself establish Highspeed access.
A correct Coding Plan key can still receive `1311` stating that the current subscription excludes Highspeed. After
confirming the account's Highspeed entitlement, an explicit user or project override can enable that model:

```json
{
  "providers": {
    "zai-coding-plan": {
      "models": {
        "glm-5.3-highspeed": { "disabled": false }
      }
    }
  }
}
```

The allowlist retains the model ID so this explicit opt-in still passes the request gate. Catalog synchronization
changes only admission policy data and cannot remove the native `disabled` defaults.

## ZHIPU_API_KEY (z.ai lane credential bridge)

`zai` and `zai-coding-plan` declare the same catalog environment variable, `ZHIPU_API_KEY`. That shared name does not
make credentials interchangeable between the two products.

`bin/zai-auth-env.js` is a legacy `auth.json` compatibility helper imported by the launcher. It does not read the
2.x credential database, and its selection cannot establish a key's product entitlement. In 2.x, saved active
integration credentials take precedence over an environment credential; changing an environment variable does not
replace the selected account. Use the native authentication commands to select the intended credential. Legacy
helper behavior is covered by `profile/src/zai-auth-bin-defaults.test.ts`.

`model-whitelist.test.ts` pins the exclusion of the platform lane in both runtime files and policies. The legacy
`dropKeylessCatalogLanes` helper only shapes admission data; it does not remove models from the native 2.x picker.

## cor-local (ローカル lane)

`cor-local` is an opt-in provider for the company's `llama-server` router exposing an OpenAI-compatible endpoint, today
`http://100.91.85.86:18082/v1` on EVO-X2 (`evo-x2`, Tailscale only, key required). Set `COR_LOCAL_BASE_URL` to that
address: the loopback default `http://127.0.0.1:18082/v1` (below) reaches no router on any machine today. Both runtime
files use `@opencode/ai/providers/openai-compatible` with the same model settings. It does not change the default model
(`zai-coding-plan/glm-5.3`).

### baseURL / apiKey (env vars)

`settings.baseURL` and `settings.apiKey` use `{env:COR_LOCAL_BASE_URL}` / `{env:COR_LOCAL_API_KEY}` substitutions so the
router address and authentication stay outside the repository.

`{env:VAR}` resolves an _unset_ variable to `""` unconditionally (`variable.ts`'s `substitute()` never errors on a missing env var, unlike `{file:...}`), so an empty `COR_LOCAL_BASE_URL` would break every cor-local call the moment this change lands. `packages/guardrails/bin/opencode-guardrails` — the single Node entry point that runs before every invocation (managed deploy, the deployed live wrapper, and a direct `opencode-guardrails` call alike) — is the layer that keeps that from happening, via `packages/guardrails/bin/cor-local-env.js`:

- `COR_LOCAL_BASE_URL` defaults to `http://127.0.0.1:18082/v1` when unset or empty. A project `.env` (loaded earlier in the entry point) or an exported shell value both win over this default.
- `COR_LOCAL_API_KEY`, when unset or empty, is read from a key file: `COR_LOCAL_KEY_FILE` if set, else `~/cluster-ops/cor-local.key`. The file must be owner-only permissions (`chmod 600`) and contain exactly one line matching `[A-Za-z0-9._~+/=-]+` — because `{env:VAR}` splices raw, unescaped bytes into the JSON config text (unlike `{file:...}`, which is `JSON.stringify`-escaped), a key containing `"`, `\`, or a newline would corrupt the whole config and take down every provider, not just cor-local. A file that fails validation is ignored with `cor-local: key file ignored (invalid format)` on stderr — the warning never includes the file's contents.

`@ai-sdk/openai-compatible` only adds an `Authorization: Bearer ...` header when `apiKey` is a non-empty string (`...options.apiKey && { Authorization: ... }`), so with `apiKey` resolving to `""` no header is sent. The EVO-X2 router requires the key (`--api-key-file`), so such requests are rejected; only a keyless router would accept them. This defaulting is covered by `packages/guardrails/profile/src/cor-local-bin-defaults.test.ts`, which unit-tests `cor-local-env.js` directly and runs the real `bin/opencode-guardrails` entry point against a stub binary to prove the `.env`-vs-default ordering, offline.

**`opencode debug config` prints the resolved config, including the substituted `apiKey` — never paste its output into a GitHub issue or share it outside a private channel.**

Key rotation: replace `~/cluster-ops/cor-local.key`'s contents (owner-only permissions) and every subsequent `opencode-guardrails` invocation picks up the new key — no redeploy needed. To point at a different file instead, set `COR_LOCAL_KEY_FILE=/path/to/key` before invoking.

MacBook usage (the router runs on EVO-X2 `evo-x2`, bound to its Tailscale address only — ai-cluster ADR-0023,
`docs/03-runbooks/evo-x2-shared-llm-router.md`; no `tailscale serve`):

```sh
export COR_LOCAL_BASE_URL=http://100.91.85.86:18082/v1
opencode run --model cor-local/qwen3.8-27b-unc "..."
```

No key export is needed: the key is read from `~/cluster-ops/cor-local.key` when `COR_LOCAL_API_KEY` is unset, including under a managed deploy. Do not type the key into a shell (it lands in the history). The Mac Studio router this lane used until 2026-10 is retired.

Five model ids are whitelisted: `flint-40b-a2.5b-abliterated`, `gemma4-26b-a4b-unc`, `inkling-2-mini-abliterated`, `qwen3.8-27b-unc`, `qwen3.8-flash-next`. All five report cost 0 (self-hosted, no billing) but are classified in `profile/src/guardrail-patterns.ts`'s `paid["cor-local"]` set so the `denyFree` guardrail does not mistake "no cost" for "free tier" and block them. `denyPreview` first checks `status !== "active"` (config-defined models default to `active`, see `provider.ts`'s config-provider merge) and only then tests the id against `/(preview|alpha|beta|exp|experimental|:free\b|\bfree\b)/i` — none of the five ids trip either check.

Usage:

```sh
opencode run --model cor-local/qwen3.8-27b-unc "..."
```

or, in a project `opencode.json`:

```json
{ "model": "cor-local/qwen3.8-27b-unc" }
```

Vendor-egress-free recipe (no model-vendor calls, no auto-update, no telemetry; requests still go over Tailscale to the EVO-X2 router):

```sh
OPENCODE_DISABLE_MODELS_FETCH=1 OPENCODE_DISABLE_AUTOUPDATE=1 opencode run --model cor-local/qwen3.8-27b-unc "..."
```

`share` is already `disabled` in both guardrails profiles, so no extra flag is needed for that.

Cold-start note: the router loads models on first request. `settings.headerTimeout` is 900000ms, `settings.timeout`
is `false`, and `settings.chunkTimeout` is 120000ms, bounding stalled streams separately from cold loading.
`compatibility.reasoningField` preserves `reasoning_content`. The `cor-local` profiles offer
`low`, `medium`, and `xhigh` for models with reasoning controls. OpenCode sends the selected variant as
`reasoning_effort` and carries it across model switches. Configure choices that the endpoint accepts
for every model that shares the setting.

Set `limit.context` to the endpoint's context window per request and `limit.output` to its maximum
output. Keep both `managed/opencode.json` and `profile/opencode.json` in sync.

Offline verification: from `packages/guardrails`, run `bun run test:ci` for the guardrail tests and catalog snapshot
consistency check across the two admission policies and `paid` sets. These checks make no model requests.

## eval-candidate (研究 lane)

`eval-candidate` is an opt-in research lane for candidate models, the sibling of `cor-local`: a plain `llama-server` on
the research node EVO#3 (`evo-x2-3`) exposes an OpenAI-compatible endpoint — self-hosted, no model-vendor egress — and
**serves one candidate model at a time**. The bench driver picks the served id, so an id below answers only while it
is the one loaded; every other id fails at the server. Both runtime files use `@opencode/ai/providers/openai-compatible`
with the same model settings. It does not change the default model (`zai-coding-plan/glm-5.3`); select it explicitly:

```sh
opencode run --model eval-candidate/qwen3.6-35b-a3b "..."
```

### Reachability: loopback through an ssh tunnel

EVO#3 has `ufw` active and no auth proxy (unlike the EVO#1 router), and this lane deploys neither a proxy nor an open
firewall port. Its `llama-server` binds `127.0.0.1:18090`. The Mac reaches it through an ssh tunnel that **the user or
the driver opens — the launcher does not open it**:

```sh
ssh -N -L 18090:127.0.0.1:18090 evo-x2-3
```

`evo-x2-3` is EVO#3's Tailscale address (`100.107.65.34`), reached through the tunnel; the tunnel (ssh key + Tailscale)
is the access control. So the provider points at loopback, `http://127.0.0.1:18090/v1`. If the tunnel is down the lane
is unreachable — the same failure class as `cor-local`'s loopback default today.

### Env vars and defaults

`settings.baseURL` and `settings.apiKey` use `{env:EVAL_CANDIDATE_BASE_URL}` / `{env:EVAL_CANDIDATE_API_KEY}`
substitutions, so the address and the key stay outside the repository. `packages/guardrails/bin/eval-candidate-env.js`,
imported by `packages/guardrails/bin/opencode-guardrails` (the entry point that runs before every invocation), supplies
the defaults on the same terms as `cor-local-env.js`: a project `.env` (loaded earlier in the entry point) or an
exported shell value wins over both.

- `EVAL_CANDIDATE_BASE_URL` defaults to `http://127.0.0.1:18090/v1` when unset or empty.
- `EVAL_CANDIDATE_API_KEY`, when unset or empty, is read from a key file: `EVAL_CANDIDATE_KEY_FILE` if set, else
  `~/cluster-ops/eval-candidate.key`, validated like cor-local's (owner-only permissions and exactly one line matching
  `[A-Za-z0-9._~+/=-]+`; a file that fails is ignored with `eval-candidate: key file ignored (invalid format)` on
  stderr, which never includes the file's contents). With no valid key file the value is the placeholder
  `nonsecret-nonsecret`: the `llama-server` on EVO#3 runs without an API key and ignores the bearer header, but the
  provider sends no request on an empty key (`packages/ai/src/provider.ts` `keySource`: an empty key reads the
  environment, and this lane names no variable there). The placeholder is public and guards nothing. The lane never
  reads `~/cluster-ops/cor-local.key`: that key belongs to the EVO#1 router.

This defaulting is covered by `packages/guardrails/profile/src/eval-candidate-bin-defaults.test.ts`, which unit-tests
`eval-candidate-env.js` and runs the real `bin/opencode-guardrails` entry point against a stub binary, offline.

### Model ids (18) and limits

`limit.context` is the server's `n_ctx_slot` for the id and `limit.output` is 16384, as on cor-local. Reasoning ids
advertise `low`, `medium` and `xhigh` — the list cor-local uses, and not `high` — with
`compatibility.reasoningField: "reasoning_content"`; OpenCode sends the selected variant as `reasoning_effort` and
carries it across model switches. The two non-reasoning ids advertise none.

| id                            | limit.context | reasoning | basis                                                      |
| ----------------------------- | ------------- | --------- | ---------------------------------------------------------- |
| `flint-40b-a2.5b-abliterated` | 131072        | no        | router declaration: reasoning budget 0                     |
| `gemma4-26b-a4b-unc`          | 131072        | yes       | router declaration                                         |
| `gemma4-31b-it`               | 131072        | yes       | model catalog (`thinking`)                                 |
| `inkling-2-mini-abliterated`  | 131072        | yes       | router declaration                                         |
| `mistral-small-3.2-24b`       | 131072        | no        | Instruct-2506 build (arch `llama`)                         |
| `muse-glimmer-1.5-30b`        | 131072        | yes       | inferred (no declaration yet)                              |
| `muse-glimmer-1.5-30b-unc`    | 131072        | yes       | inferred (same weights, abliterated)                       |
| `nemochonk-nano-95b-a7b-base` | 65536         | yes       | inferred (no declaration yet)                              |
| `nemochonk-nano-95b-a7b-unc`  | 65536         | yes       | inferred (same weights, abliterated)                       |
| `ornith-1.5-122b`             | 65536         | yes       | inferred (the `qwen35moe` shape of ornith-1.5-35b-a3b)     |
| `ornith-1.5-35b-a3b`          | 131072        | yes       | router declaration                                         |
| `qwen3-8b`                    | 131072        | yes       | inferred (the `qwen3` family thinks)                       |
| `qwen3.6-35b-a3b`             | 131072        | yes       | router declaration                                         |
| `qwen3.8-27b`                 | 131072        | yes       | router declaration                                         |
| `qwen3.8-27b-unc`             | 131072        | yes       | router declaration                                         |
| `qwen3.8-flash-next-r3c`      | 65536         | yes       | inferred (the qwen3.8-flash-next arch, declared reasoning) |
| `qwen3.8-flash-next-unc`      | 65536         | yes       | inferred (same arch, abliterated)                          |
| `agent-venus-125ba6b`  | 65536         | yes       | inferred (same arch, agent post-training)                 |
| `qwen4-35b-a3b`               | 131072        | yes       | router declaration                                         |

An inference is corrected in one `capabilities` block per copy; the architectures no declaration describes yet follow
the lane's default, reasoning, as every id cor-local serves today does. All nineteen report cost 0 (self-hosted, no
billing) and are classified in `profile/src/guardrail-patterns.ts`'s `paid["eval-candidate"]` set, so `denyFree` does
not mistake "no cost" for "free tier" and block them.

All nineteen ids pass `denyPreview`, which tests the id against
`/(preview|alpha|beta|exp|experimental|:free\b|\bfree\b)/i` once `status` is `active` (config-defined models default to
it). `nemochonk-nano-95b-a7b-base` was served under an alias ending in `-preview` until 2026-12-26: such an id is
admitted by the whitelist and still refused by the request gate as `is preview-only`, so its `llama-server` alias
was renamed at the server and the gate was left unchanged. A candidate whose name contains one of those words needs
the same rename.

Offline verification: from `packages/guardrails`, `bun test profile/src` runs `eval-candidate-lane.test.ts`,
`eval-candidate-bin-defaults.test.ts` and the `eval-candidate` block of `model-whitelist.test.ts`; none makes a model
request.

## Managed deployment

Copy [managed/opencode.json](/Users/teradakousuke/Developer/opencode/packages/guardrails/managed/opencode.json) into the system managed config directory:

- macOS: `/Library/Application Support/opencode/opencode.json`
- Linux: `/etc/opencode/opencode.json`
- Windows: `%ProgramData%\\opencode\\opencode.json`

For macOS MDM deployments, use the same keys in the `ai.opencode.managed` payload that OpenCode already reads through managed preferences.
