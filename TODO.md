# TODO: モデル切り替え時の圧縮先を確認する

2026-12-17 時点で調査を中断。切り替え時に圧縮（compact）が必要なら、プラグイン側で切り替え先のモデルとアカウントを使う。切り替え元が認証エラーでも移行できるようにする。DSH 本体と認証クールダウンは変更していない。

## 実際に起きたこと

- DSH 0.3.0-rc.2 で Claude Opus から Codex `gpt-6.3-astra` に変更すると、圧縮が Claude 側で失敗し、変更前のリクエストモデルが維持された。
- Claude 側のエラーは `pool "claude-opus-5-5" exhausted`。実際に HTTP 403 `oauth_not_allowed_for_organization` が返った試行もあった。24 時間はプラグインの `AUTH_COOLDOWN_MS`。
- その後の再試行でも `No eligible account for claude/claude-opus-5-5` が出た。これは最新の診断表示修正より前の結果で、タグがなかったことだけではフックが未実行とは判断できない。
- 後にこのセッションは Codex `gpt-6.2-sol` に切り替わり、応答できた。その切り替えで圧縮が走ったか、`gpt-6.3-astra` でも成功するかは未確認。

## 作業ツリーに残した変更

- [実装](src/plugin/switch-compaction.ts): `agent/request` では圧縮に間に合わないため、`agent/pre-step` で切り替え先を取得し、同じセッション・シグナルの `llm/stream` のうち `purpose: "compaction"` の送信先を変更する。対象エージェントの圧縮設定を参照し、明示指定は維持する。
- 圧縮失敗時に `[switch-compact: ...]` を付ける。DSH の Agent Loop は `Error.message` ではなく `LlmError.failure` を記録するので、最新の変更では `LlmError.fromFailure` で表示用のエラーを作り直す。
- [回帰テスト](test/switch-compaction.spec.ts) 3 件、TypeScript 型チェック、oxlint、Biome、`git diff --check`、`pnpm run build` は成功。インストール済みの `BasicCompactionEngine` を使い、通信部分を差し替えたオフライン検証でも Codex が選ばれたが、実際のセッションでの圧縮成功は未確認。
- Web プロファイルにはこのリポジトリからリンク導入済み。最新ビルド後に `include:llm-subscriptions` を `set_plugin` した結果は `applied` / `changed: false`。実際の失敗ターンで最新の診断コードが動くかはまだ確認できていない。

## 再発したら別セッションで確認すること

- [ ] 切り替え元・先のモデル、エラーの `context compaction failed:` 以降、`[switch-compact: ...]` の有無を控える。アカウント ID や認証情報は残さない。
- [ ] `git status --short` と `git diff` を確認する。稼働中の DSH がリンク先の最新ビルドを読んでいるか、導入先と起動時刻も照合する。
- [ ] `routed-to-codex` ならフックでの差し替え後の送信先を追う。`no-stream` なら対象ストリームが観測されていない。`different-signal` ならシグナルの不一致、`summary-policy` なら設定の取得元と明示指定を確認する。タグなしなら、稼働中のコード、フックの発火順とスコープ、エラーの表示経路を確認する。
- [ ] 圧縮が必要な切り替えで、圧縮リクエストが切り替え先のモデル・アカウントに届き、その後のターンまで進むことを確認する。単に応答できただけで圧縮も成功したとはみなさない。

関連する DSH 本体の実装は、インストール先の `node_modules/@deepseek-ai/` 配下にある `dsh-compaction-basic/lib/index.js`、`dsh-agent-loop/lib/index.js`、`dsh-llm/lib/index.js`。

別セッションでの再開用: 「このリポジトリの @TODO.md を読んで、モデル切り替え時の compact の調査を再開して」。
