# 実 CLI でのローカル発火検査 (`smoke/native-cli.ts`)

`native-cli.ts` は、インストール済みの CLI、実ランチャー (`~/.local/bin/opencode2`)、検査対象の guardrails profile、配備済みの AIDD 2 系 plugin と Python 判定器を通す検査です。plugin の ctx や判定関数を直接呼ぶ単体試験 (`bun test profile/src profile/plugins`) とは別に、tool 実行の入口と台帳への到達を確かめます (Cor-Incorporated/opencode#365)。

`packages/guardrails` から実行します。

```sh
bun run smoke/native-cli.ts --cli <opencode の binary> [--out <新しい directory>]
```

既定値は、launcher が `~/.local/bin/opencode2`、AIDD plugin が `~/.config/opencode/plugins/aidd-cc-v2`、判定器が `~/.claude/hooks/lib/aidd_cc.py`、profile がこの package の `profile/`、guard が `bin/opencode-guardrails` です。`--launcher`、`--cli`、`--aidd-plugin`、`--aidd-oracle`、`--profile`、`--guard`、`--model` で切り替えられるので、統合後や配備後の実物にも同じ検査を実行できます。出力先は既定で新しい一時 directory です。`--out` で指定する場合は空である必要があります (既存の証跡を上書きしません)。

model の応答だけを、loopback の OpenAI 互換 server で固定します。profile 自身の `cor-local` lane (`--model` の既定は `cor-local/qwen3.8-flash-next`) を `COR_LOCAL_BASE_URL` で loopback に向けるので、外部の推論も課金も発生しません。実の認証情報は読まず、loopback 用の非秘密値だけを子 process に渡します。model catalog の取得も無効にします。

HOME と XDG の各域、profile の写し、作業 directory、AIDD の状態と台帳を、すべて出力先の scratch HOME に置きます。判定器の source 群は byte を変えずに写し、`sources.json` の hash と照合します (profile 全 file、plugin entry、adapter、guardrail 本体、CLI、ランチャー、`bin/` の helper も記録します)。AIDD の無効化・変異 flag、guardrail の advisory 化、権限の自動承認は使いません。

| case            | 入力                                                                                                    | 必須の証跡                                                                                                                                                       |
| --------------- | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `deny`          | `echo ALLOW_SENTINEL`、runtime 配下への shell 書込、同じ失敗 test を 4 回、Status 行の無い最終回答       | ALLOW_SENTINEL が実行される (AIDD の post 行、rc 0)。`guardrail.block` (protected runtime or config mutation) と対象 file の不在。実行回数 3、4 回目の tool 結果に `[H17]`、`iter.repeat-without-delta` の deny 行。`evidence` の deny 行 (`no status declared`) |
| `partial`       | `echo PARTIAL_SENTINEL`、`Status: partial`                                                              | `evidence.status-partial` の allow 行                                                                                                                            |
| `sed`          | `echo ALLOW_SENTINEL`、`printf 'p\n' > init.sed`、`sed -n -f init.sed` と pipe と `grep sed -i` の読込、`-f` の後ろの `-i`、`-ni`、`w` 命令の script file | 3 つの読込は通る (tool 結果に state の JSON)。3 つの書込は `guardrail.block` (protected runtime or config mutation) で拒否され、`state.tampered` 行は無い。`evidence.status-partial` の allow 行 (#352) |
| `integrity`     | 1 session 目で state を書かせ、`state.json` を plugin の外から `{"reviewed":true}` に書き換え、2 session 目 | `rule: state.tampered` の `guardrail.block` 行 (書き換え前後の両 hash)、書き換えの後も `reviewed` は true でない (#354)                                           |
| `invalid-policy`| scratch の `model-policy.json` を既知の不正入力 `{"provider":[]}` に置換                                | CLI の失敗、loopback 要求 0 件、`guardrail.block` (Guardrail model policy unavailable)、tool 実行と対象 file の不在                                               |
| `planted`       | project の `.opencode/plugins/planted.ts` (module load と `setup` で 1 行ずつ log に追記する)、および project の上の directory の `opencode.json` が list する `./project/tools/helper`。1 session 目は既定、2 session 目は `OPENCODE_GUARDRAILS_PROJECT_PLUGINS=1` | 1 session 目で両方の log が無い (server に load されていない)。opt-in の session で両方の log がある |

CLI の終了 0 は、H17 が回答を承認したことを意味しません。拒否は台帳の行と tool の結果から読みます。H17 の `unavailable` 行が 1 件でもある場合と、表の 1 項目でも満たされない場合は FAIL (exit 1) です。

`results.json` に case ごとの真偽、`requests.json` に loopback が受けた要求 (tool 名と tool 結果の件数) を書きます。各 case の `run-N/stdout.json` と `run-N/stderr.log` (`invalid-policy` は `stdout.json` と `stderr.log`)、`home/guard-ledger.jsonl`、`home/project/.opencode/guardrails/events.jsonl`、`home/aidd-state` が一次証跡です。本番の台帳には書きません。

この検査が確かめないこと: 本番 model の利用権限、外部 API への接続、TUI の画面操作。
