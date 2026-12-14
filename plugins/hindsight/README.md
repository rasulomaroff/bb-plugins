# bb-plugin-hindsight

> **Status: Work in Progress (WIP)** — Active development; features, settings, and storage schemas may change between early releases.

Shared long-term memory across every BB agent and execution machine, backed by [Hindsight](https://hindsight.vectorize.io).

## Features

- **Multi-server Plugin Settings & Routing Rules:** connect one or more Hindsight servers (including single-bank-scoped endpoints like `/v1/default/banks/<id>`, `/mcp/<id>`, or `/banks/<id>`) with per-server server-only `0600` API keys, bank enable/disable toggles, configurable recurring server/bank sync, optional Private `@`-mention guardrail, server-grouped **Default Sync Banks** (independent Recall & Retain toggles), ordered **per-project / machine / provider Routing Rules** (`replace` or `append` banks, toggle Auto-Recall / Auto-Retain / Turn-1 wait, or disable Hindsight per scope), and per-provider tool/skill gating switches.
- **Composer Controls (Threads & New Threads):** Hindsight icon button with live hover tooltip opening inline server-grouped **Recall from** / **Retain to** pickers, per-session enable switch, independent Auto-Recall / Auto-Retain toggles, and Reset to defaults — plus a direct one-click **Recall this turn** toggle button in the composer bar whenever Auto-Recall is off.
- **Durable Auto-Recall & Auto-Reflect Pipeline:** strict discriminated `RecallSchedule` supporting both **Every turn** (with optional longer custom Turn-1 wait cap/strategy and fast Turn 2+ Async Background / Sync Recall / Sync Reflect) and **First turn only** (Turn-1 Recall or Reflect with configurable wait cap while disabling Turn 2+ recalls and pre-warming), configurable default + per-child-thread `firstTurnWait` control (`pluginMetadata` / `stageChildThreadOverrides` / composer toggle), SQLite-backed pre-warm job queue and `recall-queue-worker` service (surviving plugin reloads and recovering live BB queued messages on startup), per-message queued pre-warming, configurable fact types (`observation` default, plus optional `world`/`experience`), token/char caps, final ranking score floor, sliding-window deduplication, and current-thread + fork-source exclusion (including `include.source_facts` provenance filtering for shared observations).
- **Durable Auto-Retain:** one persistent Hindsight document per BB thread (`<threadId>` with `update_mode: "append"`), structured flat JSON transcripts with relayed-content attribution, strict per-`(thread, bank)` FIFO SQLite outbox with exponential-backoff retry worker, deterministic UUIDv5 idempotency keys, local Secret Guard (`redact` / `block` / `off`), customizable `{provider}` / `{machine}` / `{client}` / `{os}` / `{project}` / `{branch}` / `{workspace}` / `{thread}` retain tags, immutable fork/child lineage (`forked_from:` / `parent:`), flush on idle/failure/archive/delete, and manual full-thread `replace` re-sync.
- **Native Agent Tools & Bundled Skill:** `hindsight_recall`, `hindsight_reflect`, `hindsight_retain`, `hindsight_search_pages`, `hindsight_read_page`, `hindsight_list_pages`, `hindsight_list_mental_models`, and `hindsight_get_mental_model` with multi-server routing (`<server>/<bank>` or shorthand `<bank>`), plus `skills/hindsight/SKILL.md` injected synchronously via `bb.agents.configure()`.
- **Extensible `@hindsight` Mentions:** reference Knowledge Pages, Mental Models, Directives, or semantic Memories inline with Settings filters and composer prefixes (`page:`, `model:`, `directive:`, `mem:`, `bank:<id>` or `bank:<server>/<id>`).
- **Thread Memory Inspector & Sidebar Overview:** inspect per-thread recall lifecycles (`Warming` → `Ready for next turn` → `Injected` / `Injected mid-turn` / `Replaced` / `Expired`), deduped/filtered memories, outbox delivery logs, manual Retain/Re-sync actions, and global queue/SQLite stats from the Sidebar.

## Development

```sh
npm run typecheck
npm test
bb plugin build
bb plugin install .
```
