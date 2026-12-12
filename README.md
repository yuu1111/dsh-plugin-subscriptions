# dsh-plugin-subscriptions

Fork of [V1ki/dsh-plugin-subscriptions](https://github.com/V1ki/dsh-plugin-subscriptions), maintained independently by [yuu1111](https://github.com/yuu1111).

## Requirements

DeepSeek Harness `0.2.2-rc.2` or later.

## Upgrading from older versions

The plugin no longer imports `plugins/router/auth.json` from the DSH home directory. If you only have credentials at that path, sign in again. The old file is left untouched.

The current auth store must use an `accounts` map per provider. If it still contains a single-account entry, the plugin refuses to read or overwrite the file. Back up the file, remove only the reported provider entry, and sign in again.

Usage aggregates in `pre-tracking.json` version 1 are no longer displayed. Back up any version 1 files you want to keep: the plugin can replace them with aggregates rebuilt from available session logs, but it cannot recover usage from deleted logs.

Antigravity model selections must match the current catalog IDs. Re-select any models saved under retired effort-suffixed IDs in the provider visibility and account pool settings.

## License

[MIT](LICENSE)

Copyright (c) 2026 V1ki, the original author. Modifications in this fork are released under the same license.
