---
name: hindsight
description: Use shared Hindsight long-term memory tools for cross-session recall, reflection, knowledge pages, mental models, and durable saves.
---

# Hindsight Shared Memory

When Hindsight is active on a BB thread, you have native tools backed by the user's shared Hindsight memory server. All tools automatically default to the thread's configured **Recall from** / **Retain to** bank(s) from the composer Hindsight popup (or Settings defaults).

## Choosing the right tool

- **Specific facts, preferences, or past decisions:** call `hindsight_recall` with a focused query.
- **Cross-session synthesis or "where does X stand / what was decided":**
  - First check curated living docs with `hindsight_search_pages`, then read full matches with `hindsight_read_page` (or browse the tree with `hindsight_list_pages`).
  - Use `hindsight_reflect` when you need Hindsight to reason across memories, mental models, and directives.
  - Use `hindsight_list_mental_models` / `hindsight_get_mental_model` to inspect pre-synthesized mental models directly.
- **Saving durable facts or corrections:** call `hindsight_retain` with clear, standalone facts and optional `context`, `occurred_at` (ISO-8601), and `tags`. When correcting an outdated memory, state both what changed and what is true now.

## Guardrails

- **Never retain secrets:** do not pass API keys, passwords, bearer tokens, private keys, or raw `.env` contents to `hindsight_retain`.
- **Keep bank routing clean:** omit `bank` unless the user explicitly asks to query or write a specific bank outside the thread's configured selection. When multiple Hindsight servers are configured, pass `serverId/bankId` (e.g. `local/work`) to disambiguate banks with the same ID across servers.
- **Respect thread state:** if a user turned Hindsight off for the thread, do not force writes with an explicit `bank` override unless asked.

## Spawning child threads with custom Turn-1 wait

Child threads inherit Settings' **"Apply Turn-1 wait to child threads"** default (enabled by default). To explicitly enable or disable Turn-1 recall waiting for the next child thread you spawn:

- **Programmatic (`threads.create`):** pass `pluginMetadata: { hindsight: { firstTurnWait: false } }` (or `true`).
- **Before `bb thread spawn --parent-self`:** stage a one-shot override for your next child thread via the plugin RPC `stageChildThreadOverrides` with `{ parentThreadId: "<currentThreadId>", patch: { firstTurnWait: false } }` (or `true`). It is claimed atomically by the spawned child thread.
