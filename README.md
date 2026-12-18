# dsh-plugin-subscriptions

Fork of [V1ki/dsh-plugin-subscriptions](https://github.com/V1ki/dsh-plugin-subscriptions), maintained independently by [yuu1111](https://github.com/yuu1111).

## Requirements

DeepSeek Harness `0.3.0-rc.2` or later.

## Pool cooldowns

`pool.cooldown` defaults to `true`. The switch in Subscriptions settings saves an override for both chat and image request pools. Turning it off stops carrying cooldowns across requests; it does not disable failover within a request or override a provider’s retry delay.

## Codex reset credits

In Subscriptions settings, a manual reset uses the exact credit shown at confirmation. An exhausted 5-hour window is eligible on covered Plus or Business plans when that credit expires within three days. Weekly or monthly eligibility depends on the plan. If the result is uncertain, verify your credits and limits in Codex before trying again.

## Codex native compaction

In Settings → Subscriptions, find **Codex compaction method** below the usage badge display settings and select **Native compaction**. The change takes effect for the next Basic Compaction summary routed to Codex. The saved choice overrides the `llm-subscriptions` YAML setting `codexNativeCompaction`, which defaults to `false`.

The plugin saves the native result with the session checkpoint and reuses it on the same Codex account and model, without requesting a second summary. For a different route, it restores the original messages from the session log and requests a text summary only if needed to fit the target context. When safe restoration is not possible, it stops rather than continuing with missing history. Keep the plugin enabled when using sessions with native checkpoints; switching the compression setting to Standard only affects new checkpoints.

## Codex WebSocket context reuse

Set `codexWebSocketContextReuse: true` in the `llm-subscriptions` plugin config to reuse context on a WebSocket. It is off by default. On a matching connection for the same session, account, and model, an exact extension of the previous context sends only the new input. A changed history, a new connection, or a previous response that cannot be reconstructed from the local history sends the full current input. Calls without a session ID, auxiliary calls such as compaction, and connections with the plugin HTTP proxy enabled use SSE. This reduces transmitted input where continuation applies; the effect on Codex quota is not established.

## Upgrading from older versions

The plugin no longer imports `plugins/router/auth.json` from the DSH home directory. If you only have credentials at that path, sign in again. The old file is left untouched.

The current auth store must use an `accounts` map per provider. If it still contains a single-account entry, the plugin refuses to read or overwrite the file. Back up the file, remove only the reported provider entry, and sign in again.

Usage aggregates in `pre-tracking.json` version 1 are no longer displayed. Back up any version 1 files you want to keep: the plugin can replace them with aggregates rebuilt from available session logs, but it cannot recover usage from deleted logs.

## Switching from Antigravity to Google AI Ultra

Google AI Ultra uses a separate Google grant. DSH is not listed in the [Google AI Ultra coding-agent pilot](https://blog.google/innovation-and-ai/technology/developers-tools/google-ai-ultra-eligible-coding-agents/). Only enable this integration if Google has approved an OAuth client you operate for this access.

Set `GOOGLE_AI_ULTRA_APPROVED_CLIENT=1` in the DSH host environment and include `google-ai-ultra` in the plugin’s `providers` list. This flag confirms you operate an approved client; it does not grant Google approval. Use the first configured layer:

1. **Settings → Subscriptions → Google AI Ultra OAuth**: save both values in the DSH credential store. The secret cannot be read back from Settings. Clearing the override falls back to the next configured layer. Reload the plugin after saving or clearing a different client.
2. **Plugin YAML**: set `googleAiUltra.clientId` and `googleAiUltra.clientSecretEnv`. The second field is a credential reference (for example, `GOOGLE_AI_ULTRA_CLIENT_SECRET`), not a literal secret.
3. **Host environment**: set `GOOGLE_AI_ULTRA_CLIENT_ID` and `GOOGLE_AI_ULTRA_CLIENT_SECRET`.

A partial or invalid higher-priority layer does not fall back. There is no bundled client. Sign in separately to use Google AI Ultra and reselect your models. Antigravity is no longer available for new requests. Existing Antigravity credentials, preferences, and usage history are not moved or deleted.

With account pooling enabled, an allowance limit puts the affected Google account on cooldown and the pool can use another configured account. An explicitly selected account does not switch.

## GLM Coding Plan

Set `glm.station` in the plugin YAML to `bigmodel` (China, the default) or `zai` (international). This sets the initial choice for sign-in; you can override it for each new account. Existing accounts keep their saved station.

## License

[MIT](LICENSE)

Copyright (c) 2026 V1ki, the original author. Modifications in this fork are released under the same license.
