// `eval-candidate` is the opt-in research lane: a plain llama-server on the research node EVO#3 (`evo-x2-3`, Tailscale
// address 100.107.65.34) that serves one candidate model at a time and binds 127.0.0.1:18090. That node has ufw active
// and no auth proxy, and the lane deploys neither a proxy nor a firewall port: the Mac reaches the server through an
// ssh tunnel the user or the bench driver opens (`ssh -N -L 18090:127.0.0.1:18090 evo-x2-3`). The tunnel is local to
// the machine that opened it, so the lane's base URL is loopback; the launcher does not open it, and with the tunnel
// down the lane is unreachable.
//
// Same delivery shape as cor-local-env.js: imported by bin/opencode-guardrails, the one entry point guaranteed to run
// before every invocation (managed deploy, the live wrapper, and a direct `opencode-guardrails` call alike), and split
// into its own file so it can be `import`-ed and unit tested without triggering the bin script's unconditional
// `spawnSync` of opencode itself. `{env:VAR}` substitution resolves an unset or empty variable to "" (see
// cor-local-env.js), so the defaults are supplied here. A caller-supplied non-empty value is never overridden.
import os from "node:os"
import path from "node:path"
import { loadCorLocalKeyFromFile } from "./cor-local-env.js"

export const DEFAULT_EVAL_CANDIDATE_BASE_URL = "http://127.0.0.1:18090/v1"
export const DEFAULT_EVAL_CANDIDATE_KEY_FILE = path.join(os.homedir(), "cluster-ops", "eval-candidate.key")

// Not a credential. llama-server on EVO#3 runs without an API key and ignores the bearer header, but the provider must
// not be handed an empty key: an empty key reads the environment instead (packages/ai/src/provider.ts `keySource`),
// this lane names no variable there, and the request then fails with `Missing auth credential: apiKey`. So the
// placeholder is public, the same on every machine, and guards nothing. It is not cor-local's key, and this lane never
// reads cor-local's key file (`~/cluster-ops/cor-local.key` belongs to the EVO#1 router). The word is doubled on
// purpose: the value stays under the entropy threshold (3.5) of gitleaks' generic-api-key rule.
export const EVAL_CANDIDATE_PLACEHOLDER_KEY = "nonsecret-nonsecret"

/**
 * Mutates `env` (defaults to `process.env`) in place: defaults `EVAL_CANDIDATE_BASE_URL` to the loopback tunnel end
 * when unset or empty, and `EVAL_CANDIDATE_API_KEY`, when unset or empty, to the key of `EVAL_CANDIDATE_KEY_FILE` (or
 * the default `~/cluster-ops/eval-candidate.key`) if that file validates (cor-local-env.js's reader: owner-only
 * permissions and exactly one line of a conservative charset; one that fails is ignored with a warning that never
 * includes its contents), else to the placeholder. Never overrides a caller-supplied, non-empty value for either.
 * @param {Record<string, string | undefined>} [env]
 * @param {{ warn?: (message: string) => void }} [options]
 */
export function applyEvalCandidateDefaults(env = process.env, { warn } = {}) {
  env.EVAL_CANDIDATE_BASE_URL ||= DEFAULT_EVAL_CANDIDATE_BASE_URL
  if (!env.EVAL_CANDIDATE_API_KEY) {
    const keyFile = env.EVAL_CANDIDATE_KEY_FILE || DEFAULT_EVAL_CANDIDATE_KEY_FILE
    const options = { label: "eval-candidate", ...(warn !== undefined ? { warn } : {}) }
    const key = loadCorLocalKeyFromFile(keyFile, options)
    env.EVAL_CANDIDATE_API_KEY = key || EVAL_CANDIDATE_PLACEHOLDER_KEY
  }
}
