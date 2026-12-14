> **Work in Progress (WIP):** Active early development; features, settings, and storage schemas may evolve between releases.

Connect BB to one or more Hindsight servers once at the server layer, configure Auto-Recall and durable Auto-Retain in Settings, and override memory routing per thread or New Thread right from the composer.

## What you get

- **Multi-server Settings & Bank Sync:** connect multiple Hindsight servers (including single-bank-scoped endpoints) with per-server server-only `0600` API keys, bank enable/disable toggles, configurable recurring server/bank refresh, server-grouped **Default Sync Banks**, and per-provider tool/skill gating.
- **Composer Controls (Threads & New Threads):** click the Hindsight icon in any thread or New Thread composer to pause Hindsight, toggle Auto-Recall and Auto-Retain independently, or pick per-thread Recall/Retain banks — plus a direct one-click **Recall this turn** toggle button whenever Auto-Recall is off.
- **Auto-Recall & Auto-Reflect Pipeline:** async background pre-warming (with queued-message pre-warming and bounded turn wait cap) or sync Recall/Reflect, configurable fact types (`observation` default), score floors, sliding-window deduplication, and current-thread + fork-source exclusion.
- **Durable Auto-Retain:** one persistent Hindsight document per BB thread (`update_mode: "append"`), strict per-`(thread, bank)` FIFO SQLite outbox with automatic retries, local Secret Guard (`redact` / `block` / `off`), customizable `{provider}` / `{machine}` / `{client}` / `{os}` / `{project}` / `{branch}` / `{workspace}` / `{thread}` tags, immutable fork/child lineage, and manual full-thread re-sync.
- **Native Tools, `@hindsight` Mentions, Inspector & Overview:** 8 native `hindsight_*` agent tools, filterable `@hindsight` mentions (`page:`, `model:`, `directive:`, `mem:`, `bank:`), per-thread Memory Inspector, and a Sidebar Overview panel with live outbox status.
