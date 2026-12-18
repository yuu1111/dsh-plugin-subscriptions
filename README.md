# dsh-plugin-subscriptions

Fork of [V1ki/dsh-plugin-subscriptions](https://github.com/V1ki/dsh-plugin-subscriptions), maintained independently by [yuu1111](https://github.com/yuu1111).

## Requirements

DeepSeek Harness `0.3.0-rc.2` or later.

## Install from a release

Download the `.tgz` asset from the [fork’s GitHub Releases](https://github.com/yuu1111/dsh-plugin-subscriptions/releases), then run `dsh plugin add ./dsh-plugin-subscriptions-0.11.1-fork.1.tgz` for the intended profile. Use the `.tgz` asset, not GitHub’s source archive, which does not include the built plugin.

## Pool cooldowns

`pool.cooldown` defaults to `true`. The switch in Subscriptions settings saves an override for both chat and image request pools. Turning it off stops carrying cooldowns across requests; it does not disable failover within a request or override a provider’s retry delay.

## Codex reset credits

In Subscriptions settings, a manual reset uses the exact credit shown at confirmation. An exhausted 5-hour window is eligible on covered Plus or Business plans when that credit expires within three days. Weekly or monthly eligibility depends on the plan. If the result is uncertain, verify your credits and limits in Codex before trying again.

## Upgrading from older versions

The plugin no longer imports `plugins/router/auth.json` from the DSH home directory. If you only have credentials at that path, sign in again. The old file is left untouched.

The current auth store must use an `accounts` map per provider. If it still contains a single-account entry, the plugin refuses to read or overwrite the file. Back up the file, remove only the reported provider entry, and sign in again.

Usage aggregates in `pre-tracking.json` version 1 are no longer displayed. Back up any version 1 files you want to keep: the plugin can replace them with aggregates rebuilt from available session logs, but it cannot recover usage from deleted logs.

Antigravity model selections must match the current catalog IDs. Re-select any models saved under retired effort-suffixed IDs in the provider visibility and account pool settings.

## Switching from Antigravity to Google AI Ultra

Google AI Ultra uses a separate Google grant. DSH is not listed in the [Google AI Ultra coding-agent pilot](https://blog.google/innovation-and-ai/technology/developers-tools/google-ai-ultra-eligible-coding-agents/). Only enable this integration if Google has approved an OAuth client you operate for this access.

Set `GOOGLE_AI_ULTRA_APPROVED_CLIENT=1`, `GOOGLE_AI_ULTRA_CLIENT_ID`, and `GOOGLE_AI_ULTRA_CLIENT_SECRET` in the DSH host environment. The first variable records your confirmation; it does not grant Google approval. Add `google-ai-ultra` to the plugin’s `providers` list and remove `antigravity` from that list to stop routing new requests there. Sign in to Google AI Ultra separately and reselect your models. Existing Antigravity credentials, preferences, and usage history are not moved or deleted.

Google AI Ultra uses the selected account directly. It does not fail over to another account when the Google allowance is exhausted.

## License

[MIT](LICENSE)

Copyright (c) 2026 V1ki, the original author. Modifications in this fork are released under the same license.
