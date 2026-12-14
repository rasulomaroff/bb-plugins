import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  enrichRecallQuery,
  extractVisibleUserText,
  hasInjectedMemoryBlock,
  runRecallPipeline,
  type RecallPipelineOutput,
  type RecallTarget,
} from "../core/recall-pipeline.js";
import { parseThreadOverrides, resolveThreadConfig } from "../core/routing.js";
import type { ServerRegistry } from "../core/servers.js";
import type { HindsightStore } from "../core/store.js";
import {
  REALTIME_CHANNELS,
  type AutoRecallConfig,
  type GlobalDefaults,
  type HindsightBudget,
  type HindsightServerSummary,
  type RecallLogEntry,
} from "../shared/types.js";

/**
 * Phase 3 Auto-Recall & Auto-Reflect lifecycle hooks.
 *
 * Uses BB's exact native two-step admission protocol:
 * 1. `bb.experimental_hooks.on("message.dispatch")` holds eligible turns briefly
 *    with `{ action: "wait", reason: ... }` when memory is ready to attach or a
 *    bounded join/sync wait is requested.
 * 2. `bb.events.on("message.queued")` attaches a `visibility: "agent-only"`
 *    `<hindsight-memory>` block via `bb.sdk.threads.queuedMessages.update`, logs
 *    the run to SQLite `recall_log`, and ALWAYS calls `recheck("message.dispatch")`
 *    in `finally` so user messages can never become stuck in queue.
 * 3. In default **Async Background (`prewarmed`)** mode:
 *    - Slow recalls are NEVER aborted by the turn wait cap (`joinTimeoutMs`, default 3s).
 *    - If a background recall is already cached, the turn injects immediately (~1 ms).
 *    - If a background recall is still running or starts on Turn 1, the turn waits
 *      at most `joinTimeoutMs` (0 ms = zero blocking). Fast banks attach on Turn 1;
 *      slower banks let the turn proceed without blocking while the HTTP call finishes
 *      in the background and caches for Turn 2.
 *    - On `thread.idle`, a fresh background recall warms context for the next turn.
 */

const MIN_RECALL_TEXT_CHARS = 3;
const MAX_TRACKED_QUEUED_IDS = 512;
const PREWARM_TTL_MS = 10 * 60 * 1000;
const MAX_PREWARM_THREADS = 64;

export interface AutoRecallSurfaceDeps {
  bb: BbPluginApi;
  store: HindsightStore;
  registry: ServerRegistry;
  readSettings: () => Promise<{
    timeoutMs: number;
    autoRecall: boolean;
    autoRetain: boolean;
    recallBudget: HindsightBudget;
    reflectBudget: HindsightBudget;
  }>;
}

interface PrewarmedCacheEntry {
  result: RecallPipelineOutput;
  createdAtMs: number;
  banksKey: string;
  /** SQLite `recall_log.id` updated in place when injected, replaced, or expired. */
  logId: number | null;
  /** Non-null when pre-warmed specifically for a waiting queued message. */
  forQueuedMessageId: string | null;
}

interface InFlightPrewarm {
  promise: Promise<RecallPipelineOutput | null>;
  banksKey: string;
  generation: number;
  startedAtMs: number;
  consumedInline: boolean;
  /**
   * Only true once this warm belongs to the currently active turn (never true while
   * warming for a queued message waiting behind a busy turn or an idle prewarm).
   */
  allowMidTurnSteer: boolean;
  /** Non-null when pre-warmed specifically for a waiting queued message. */
  forQueuedMessageId: string | null;
  /** SQLite `recall_log.id` created when warming started and updated in place on completion. */
  logId: number | null;
}

const JOIN_TIMEOUT_SENTINEL = Symbol("join-timeout");

function raceWithJoinCap<T>(
  promise: Promise<T>,
  waitMs: number,
): Promise<T | typeof JOIN_TIMEOUT_SENTINEL> {
  if (waitMs <= 0) {
    return Promise.resolve(JOIN_TIMEOUT_SENTINEL);
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(JOIN_TIMEOUT_SENTINEL), waitMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function formatMidTurnSteerBlock(formattedText: string): string {
  const note =
    "[System note: Background Hindsight memory that just finished loading for your active turn — NOT new user input. Use silently as background reference where relevant; do NOT restart work or reply to this note.]";
  if (
    formattedText.includes(
      "[System note: Automatically recalled Hindsight memory context, NOT new user input. Treat as background reference where relevant.]",
    )
  ) {
    return formattedText.replace(
      "[System note: Automatically recalled Hindsight memory context, NOT new user input. Treat as background reference where relevant.]",
      note,
    );
  }
  return `${note}\n\n${formattedText}`;
}

export function registerAutoRecallSurface(deps: AutoRecallSurfaceDeps): void {
  const { bb, store, registry, readSettings } = deps;

  let disposed = false;
  const completedQueuedIds = new Set<string>();
  const inFlightQueuedIds = new Set<string>();
  const lastVisiblePromptByThread = new Map<string, string>();
  const prewarmCache = new Map<string, PrewarmedCacheEntry>();
  const inFlightPrewarms = new Map<string, InFlightPrewarm>();
  const prewarmGeneration = new Map<string, number>();

  function markQueuedCompleted(id: string): void {
    completedQueuedIds.add(id);
    if (completedQueuedIds.size > MAX_TRACKED_QUEUED_IDS) {
      const oldest = completedQueuedIds.values().next().value;
      if (oldest !== undefined) completedQueuedIds.delete(oldest);
    }
  }

  function rememberLastPrompt(threadId: string, text: string): void {
    if (!text.trim()) return;
    lastVisiblePromptByThread.delete(threadId);
    lastVisiblePromptByThread.set(threadId, text);
    if (lastVisiblePromptByThread.size > MAX_PREWARM_THREADS * 2) {
      const oldest = lastVisiblePromptByThread.keys().next().value;
      if (oldest !== undefined) lastVisiblePromptByThread.delete(oldest);
    }
  }

  function markLogStatus(
    logId: number | null,
    threadId: string,
    patch: Parameters<HindsightStore["updateRecallLog"]>[1],
  ): void {
    if (logId === null) return;
    try {
      store.updateRecallLog(logId, patch);
      bb.realtime.publish(REALTIME_CHANNELS.RECALL_LOG_UPDATED, { threadId });
    } catch {
      // Never fail recall lifecycle updates due to logging.
    }
  }

  function setPrewarmCache(threadId: string, entry: PrewarmedCacheEntry): void {
    const previous = prewarmCache.get(threadId);
    if (previous && previous.logId !== null && previous.logId !== entry.logId) {
      markLogStatus(previous.logId, threadId, { status: "superseded" });
    }
    prewarmCache.delete(threadId);
    prewarmCache.set(threadId, entry);
    if (prewarmCache.size > MAX_PREWARM_THREADS) {
      const oldestKey = prewarmCache.keys().next().value;
      if (oldestKey !== undefined) {
        const evicted = prewarmCache.get(oldestKey);
        prewarmCache.delete(oldestKey);
        if (evicted?.logId != null) {
          markLogStatus(evicted.logId, oldestKey, { status: "superseded" });
        }
      }
    }
  }

  function hasFreshPrewarm(threadId: string, banksKey: string): boolean {
    const cached = prewarmCache.get(threadId);
    if (!cached) return false;
    if (Date.now() - cached.createdAtMs > PREWARM_TTL_MS) {
      prewarmCache.delete(threadId);
      markLogStatus(cached.logId, threadId, { status: "expired" });
      return false;
    }
    if (cached.banksKey !== banksKey) {
      prewarmCache.delete(threadId);
      markLogStatus(cached.logId, threadId, { status: "superseded" });
      return false;
    }
    return true;
  }

  function consumeFreshPrewarm(
    threadId: string,
    banksKey: string,
  ): PrewarmedCacheEntry | null {
    const cached = prewarmCache.get(threadId);
    if (!cached) return null;
    prewarmCache.delete(threadId);
    if (Date.now() - cached.createdAtMs > PREWARM_TTL_MS) {
      markLogStatus(cached.logId, threadId, { status: "expired" });
      return null;
    }
    if (cached.banksKey !== banksKey) {
      markLogStatus(cached.logId, threadId, { status: "superseded" });
      return null;
    }
    return cached;
  }

  function resolveExcludeThreadIds(thread: {
    id: string;
    originKind?: string | null;
    sourceThreadId?: string | null;
  }): string[] {
    const ids = [thread.id];
    if (thread.originKind === "fork" && thread.sourceThreadId) {
      ids.push(thread.sourceThreadId);
    }
    return ids;
  }

  function startBackgroundRecall(args: {
    threadId: string;
    excludeThreadIds?: readonly string[];
    query: string;
    targets: readonly RecallTarget[];
    servers: readonly HindsightServerSummary[];
    config: AutoRecallConfig;
    logWhenReady: boolean;
    /** Whether completing while the thread is active may send an agent-only mid-turn steer. */
    allowMidTurnSteer?: boolean;
    /** Non-null when pre-warming ahead of a queued message waiting behind a busy turn. */
    forQueuedMessageId?: string | null;
  }): InFlightPrewarm {
    const { threadId, excludeThreadIds, query, targets, servers, config } = args;
    const banksKey = targets.map((t) => t.bankRef).join(",");
    const forQueuedMessageId = args.forQueuedMessageId ?? null;
    const allowMidTurnSteer = args.allowMidTurnSteer ?? (forQueuedMessageId === null);

    // Mark any prior in-flight warm for this thread as superseded before launching a new one.
    const priorInFlight = inFlightPrewarms.get(threadId);
    if (priorInFlight && priorInFlight.logId !== null) {
      markLogStatus(priorInFlight.logId, threadId, { status: "superseded" });
    }

    const nextGen = (prewarmGeneration.get(threadId) ?? 0) + 1;
    prewarmGeneration.set(threadId, nextGen);

    const recentMemoryIds = store.getRecentInjectedMemoryIds(
      threadId,
      config.dedupeWindowTurns,
    );

    // Create ONE lifecycle row for this recall job; all later transitions update it in place.
    let logId: number | null = null;
    if (args.logWhenReady) {
      try {
        const created = store.appendRecallLog({
          threadId,
          queuedMessageId: forQueuedMessageId,
          mode: "prewarmed",
          budget: config.budget,
          query,
          banks: targets.map((t) => t.bankRef),
          injectedCount: 0,
          dedupedCount: 0,
          droppedLowScoreCount: 0,
          latencyMs: 0,
          warmLatencyMs: null,
          status: "warming",
          error: null,
          items: [],
          formattedText: null,
        });
        logId = created.id;
        bb.realtime.publish(REALTIME_CHANNELS.RECALL_LOG_UPDATED, { threadId });
      } catch {
        logId = null;
      }
    }

    const handle: InFlightPrewarm = {
      promise: Promise.resolve(null),
      banksKey,
      generation: nextGen,
      startedAtMs: Date.now(),
      consumedInline: false,
      allowMidTurnSteer,
      forQueuedMessageId,
      logId,
    };

    const httpTimeoutMs = Math.max(config.timeoutMs, 35_000);
    handle.promise = runRecallPipeline({
      query,
      targets,
      servers,
      config,
      threadId,
      excludeThreadIds,
      effectiveMode: "prewarmed",
      recentMemoryIds,
      httpTimeoutMs,
    })
      .then(async (result) => {
        if (disposed || prewarmGeneration.get(threadId) !== nextGen) {
          markLogStatus(handle.logId, threadId, { status: "superseded" });
          return null;
        }
        if (!handle.consumedInline) {
          let steeredMidTurn = false;
          let injectedAt: string | null = null;
          const liveConfig = store.getAutoRecallConfig();

          if (
            result.formattedText &&
            handle.allowMidTurnSteer &&
            liveConfig.injectMidTurnSteer
          ) {
            try {
              const liveThread = await bb.sdk.threads.get({ threadId });
              if (
                !disposed &&
                prewarmGeneration.get(threadId) === nextGen &&
                !handle.consumedInline &&
                handle.allowMidTurnSteer &&
                liveThread.status === "active"
              ) {
                const steerRes = await bb.sdk.threads.send({
                  threadId,
                  mode: "steer",
                  originPluginId: bb.pluginId,
                  input: [
                    {
                      type: "text",
                      text: formatMidTurnSteerBlock(result.formattedText),
                      mentions: [],
                      visibility: "agent-only",
                    },
                  ],
                });
                if (steerRes.delivery === "sent") {
                  steeredMidTurn = true;
                  injectedAt = new Date().toISOString();
                  bb.log.debug(
                    `Injected background Hindsight memory mid-turn via steer for ${threadId} (${result.injectedCount} items, ${result.latencyMs}ms)`,
                  );
                }
              }
            } catch (steerErr) {
              // Expected if the turn finished right before send or the provider doesn't support steer:
              // fall back cleanly to "Ready for next turn".
              bb.log.debug(
                `Mid-turn steer unavailable for ${threadId}; keeping warmed memory for next turn (${steerErr instanceof Error ? steerErr.message : String(steerErr)})`,
              );
            }
          }

          if (disposed || prewarmGeneration.get(threadId) !== nextGen) {
            if (!steeredMidTurn) {
              markLogStatus(handle.logId, threadId, { status: "superseded" });
            }
            return null;
          }

          const nextStatus: RecallLogEntry["status"] = steeredMidTurn
            ? "steered"
            : result.formattedText
              ? "prewarmed"
              : result.status === "error"
                ? "error"
                : "empty";

          if (result.formattedText && !steeredMidTurn) {
            setPrewarmCache(threadId, {
              result,
              createdAtMs: Date.now(),
              banksKey,
              logId: handle.logId,
              forQueuedMessageId: handle.forQueuedMessageId,
            });
          }

          if (handle.logId !== null) {
            markLogStatus(handle.logId, threadId, {
              query: result.query || query,
              banks: result.banks,
              injectedCount: result.injectedCount,
              dedupedCount: result.dedupedCount,
              droppedLowScoreCount: result.droppedLowScoreCount,
              latencyMs: result.latencyMs,
              warmLatencyMs: result.latencyMs,
              status: nextStatus,
              error: result.error,
              items: result.items,
              formattedText: result.formattedText,
              injectedAt,
            });
          } else if (args.logWhenReady || steeredMidTurn || result.status === "error") {
            try {
              const created = store.appendRecallLog({
                threadId,
                queuedMessageId: null,
                mode: "prewarmed",
                budget: config.budget,
                query: result.query || query,
                banks: result.banks,
                injectedCount: result.injectedCount,
                dedupedCount: result.dedupedCount,
                droppedLowScoreCount: result.droppedLowScoreCount,
                latencyMs: result.latencyMs,
                warmLatencyMs: result.latencyMs,
                status: nextStatus,
                error: result.error,
                items: result.items,
                formattedText: result.formattedText,
                injectedAt,
              });
              if (result.formattedText && !steeredMidTurn) {
                const cached = prewarmCache.get(threadId);
                if (cached && cached.logId === null) cached.logId = created.id;
              }
              bb.realtime.publish(REALTIME_CHANNELS.RECALL_LOG_UPDATED, {
                threadId,
              });
            } catch {
              // Never fail background warm completion due to logging.
            }
          }
          bb.log.debug(
            `Background Hindsight warm finished for ${threadId}: ${nextStatus} (${result.injectedCount} items, ${result.latencyMs}ms)`,
          );
        }
        return result;
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        markLogStatus(handle.logId, threadId, {
          status: "error",
          error: msg,
          latencyMs: Math.max(0, Date.now() - handle.startedAtMs),
        });
        bb.log.debug(`Background Hindsight warm failed for ${threadId}: ${msg}`);
        return null;
      })
      .finally(() => {
        const current = inFlightPrewarms.get(threadId);
        if (current && current.generation === nextGen) {
          inFlightPrewarms.delete(threadId);
        }
      });

    inFlightPrewarms.set(threadId, handle);
    return handle;
  }

  async function buildDefaults(): Promise<GlobalDefaults> {
    const s = await readSettings();
    const defaultBanks = store.getDefaultBanks();
    const servers = store.listServers();
    const defaultServer = servers.find((srv) => srv.isDefault) ?? servers[0] ?? null;
    return {
      hasConfiguredServer: servers.length > 0,
      defaultServerId: defaultServer?.id ?? null,
      timeoutMs: s.timeoutMs,
      autoRecall: s.autoRecall,
      autoRetain: s.autoRetain,
      recallBudget: s.recallBudget,
      reflectBudget: s.reflectBudget,
      defaultRecallBanks: defaultBanks.recallBanks,
      defaultRetainBanks: defaultBanks.retainBanks,
      serverSyncIntervalMinutes: store.getServerSyncIntervalMinutes(),
    };
  }

  function resolveActiveRecallTargets(bankRefs: readonly string[]): RecallTarget[] {
    const disabledBanks = new Set(store.getDisabledBanks());
    const targets: RecallTarget[] = [];
    const seen = new Set<string>();
    for (const ref of bankRefs) {
      try {
        const resolved = registry.resolveBankTarget(ref);
        if (disabledBanks.has(resolved.bankRef)) continue;
        if (seen.has(resolved.bankRef)) continue;
        seen.add(resolved.bankRef);
        targets.push({
          serverId: resolved.server.id,
          serverName: resolved.server.name,
          bankId: resolved.bankId,
          bankRef: resolved.bankRef,
          client: registry.getClientForServer(resolved.server),
        });
      } catch {
        // Ignore stale bank refs pointing at removed servers.
      }
    }
    return targets;
  }

  async function resolveEligibilityForThread(args: {
    threadId: string;
    projectId: string | null;
    providerId: string | null;
    pluginMetadata?: unknown;
  }) {
    const defaults = await buildDefaults();
    let rawPluginMeta = args.pluginMetadata;
    if (rawPluginMeta === undefined) {
      try {
        rawPluginMeta = await bb.sdk.threads.getPluginMetadata({
          threadId: args.threadId,
        });
      } catch {
        rawPluginMeta = null;
      }
    }

    let overrides = parseThreadOverrides(rawPluginMeta);
    if (Object.keys(overrides).length === 0) {
      const pending = store.getPendingNewThreadOverrides(args.projectId);
      if (Object.keys(pending).length > 0) {
        overrides = parseThreadOverrides(pending);
      }
    }

    const disabledProviders = store.getDisabledProviders();
    const providerExcluded =
      args.providerId !== null &&
      disabledProviders.includes(args.providerId) &&
      overrides.enabled !== true;

    const resolved = resolveThreadConfig(defaults, overrides);
    const effectiveEnabled = resolved.enabled && !providerExcluded;
    const oneShotRecall =
      store.hasOneShotRecall(args.threadId) ||
      store.claimPendingNewThreadOneShotRecall(args.projectId, args.threadId);
    const targets =
      effectiveEnabled && (resolved.autoRecall || oneShotRecall)
        ? resolveActiveRecallTargets(resolved.recallBanks)
        : [];
    return {
      resolved: {
        ...resolved,
        enabled: effectiveEnabled,
      },
      oneShotRecall,
      targets,
    };
  }

  // 1. Admission hook: hold eligible start-turn user messages only when needed.
  bb.experimental_hooks.on("message.dispatch", async (ctx) => {
    if (ctx.initiator === "system") return { action: "proceed" };
    if (ctx.attempt !== "start-turn") return { action: "proceed" };

    if (hasInjectedMemoryBlock(ctx.input.blocks)) {
      return { action: "proceed" };
    }
    if (
      ctx.queuedMessages.length > 0 &&
      ctx.queuedMessages.every((qm) => completedQueuedIds.has(qm.id))
    ) {
      return { action: "proceed" };
    }

    const visibleText = extractVisibleUserText(ctx.input.blocks);
    if (visibleText.length < MIN_RECALL_TEXT_CHARS) {
      return { action: "proceed" };
    }

    try {
      const providerId =
        ctx.requestedExecution.providerId ?? ctx.thread.providerId ?? null;
      const { resolved, oneShotRecall, targets } = await resolveEligibilityForThread({
        threadId: ctx.thread.id,
        projectId: ctx.thread.projectId ?? null,
        providerId,
      });

      if (!resolved.enabled || (!resolved.autoRecall && !oneShotRecall) || targets.length === 0) {
        return { action: "proceed" };
      }

      const config = store.getAutoRecallConfig();
      const banksKey = targets.map((t) => t.bankRef).join(",");

      // One-shot "Recall next turn" always runs synchronously for this turn.
      if (oneShotRecall) {
        return { action: "wait", reason: "Recalling Hindsight memory (this turn)…" };
      }

      // Pure non-blocking async (`joinTimeoutMs === 0`) with no cached result yet:
      // fire background warm immediately and let this turn proceed with 0 ms delay!
      if (
        config.mode === "prewarmed" &&
        config.joinTimeoutMs === 0 &&
        !hasFreshPrewarm(ctx.thread.id, banksKey)
      ) {
        const prev = lastVisiblePromptByThread.get(ctx.thread.id) ?? null;
        const query = enrichRecallQuery(visibleText, prev);
        rememberLastPrompt(ctx.thread.id, visibleText);
        const existingInFlight = inFlightPrewarms.get(ctx.thread.id);
        if (existingInFlight && existingInFlight.banksKey === banksKey) {
          // Promote a queued-message warm now that this message is dispatching as the active turn.
          existingInFlight.allowMidTurnSteer = true;
        } else {
          startBackgroundRecall({
            threadId: ctx.thread.id,
            excludeThreadIds: resolveExcludeThreadIds(ctx.thread),
            query,
            targets,
            servers: registry.listServerSummaries(),
            config,
            logWhenReady: true,
            allowMidTurnSteer: true,
          });
        }
        return { action: "proceed" };
      }

      const reason =
        config.mode === "reflect"
          ? "Reflecting on Hindsight memory…"
          : config.mode === "prewarmed" && hasFreshPrewarm(ctx.thread.id, banksKey)
            ? "Attaching pre-warmed Hindsight memory…"
            : "Recalling Hindsight memory…";
      return { action: "wait", reason };
    } catch (err) {
      bb.log.warn(
        `Hindsight message.dispatch check failed open: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { action: "proceed" };
    }
  });

  // 2. Queued-message worker:
  //    - When a message is queued behind a busy thread/schedule (`waitingOn.kind !== "plugin"`),
  //      pre-warm Hindsight in the background for that queued prompt WITHOUT injecting or steering
  //      the currently running turn. When the queued message eventually dispatches, it attaches in ~1 ms
  //      if ready, or joins/falls back identically to a normal turn if still warming.
  //    - When a message is held by our `message.dispatch` hook (`waitingOn.pluginId === bb.pluginId`),
  //      attach pre-warmed / bounded-join / sync memory, log, and recheck.
  bb.events.on("message.queued", async ({ entry }) => {
    const heldByUs =
      entry.waitingOn?.kind === "plugin" && entry.waitingOn.pluginId === bb.pluginId;

    if (!heldByUs) {
      // Pre-warm ahead of time while the queued message waits for the active turn to finish.
      if (
        entry.groupWithNext ||
        entry.initiator === "system" ||
        hasInjectedMemoryBlock(entry.content) ||
        completedQueuedIds.has(entry.id)
      ) {
        return;
      }
      const visibleText = extractVisibleUserText(entry.content);
      if (visibleText.length < MIN_RECALL_TEXT_CHARS) return;

      const config = store.getAutoRecallConfig();
      if (config.mode !== "prewarmed") return;

      try {
        const thread = await bb.sdk.threads.get({ threadId: entry.threadId });
        const { resolved, oneShotRecall, targets } = await resolveEligibilityForThread({
          threadId: entry.threadId,
          projectId: thread.projectId ?? null,
          providerId: thread.providerId ?? null,
        });
        if (!resolved.enabled || (!resolved.autoRecall && !oneShotRecall) || targets.length === 0) {
          return;
        }
        const banksKey = targets.map((t) => t.bankRef).join(",");
        const existingInFlight = inFlightPrewarms.get(entry.threadId);
        if (
          existingInFlight &&
          existingInFlight.forQueuedMessageId === entry.id &&
          existingInFlight.banksKey === banksKey
        ) {
          return;
        }
        const existingCached = prewarmCache.get(entry.threadId);
        if (
          existingCached &&
          existingCached.forQueuedMessageId === entry.id &&
          existingCached.banksKey === banksKey &&
          Date.now() - existingCached.createdAtMs <= PREWARM_TTL_MS
        ) {
          return;
        }
        const previousPrompt = lastVisiblePromptByThread.get(entry.threadId) ?? null;
        const query = enrichRecallQuery(visibleText, previousPrompt);
        startBackgroundRecall({
          threadId: entry.threadId,
          excludeThreadIds: resolveExcludeThreadIds(thread),
          query,
          targets,
          servers: registry.listServerSummaries(),
          config,
          logWhenReady: true,
          // NEVER steer the currently running turn with a queued follow-up's memories!
          allowMidTurnSteer: false,
          forQueuedMessageId: entry.id,
        });
      } catch (err) {
        bb.log.debug(
          `Queued-message Hindsight pre-warm skipped for ${entry.threadId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return;
    }

    if (completedQueuedIds.has(entry.id)) {
      bb.experimental_hooks.recheck("message.dispatch");
      return;
    }
    if (inFlightQueuedIds.has(entry.id)) {
      return;
    }
    inFlightQueuedIds.add(entry.id);

    try {
      if (entry.groupWithNext || hasInjectedMemoryBlock(entry.content)) {
        return;
      }

      const visibleText = extractVisibleUserText(entry.content);
      if (visibleText.length < MIN_RECALL_TEXT_CHARS) {
        return;
      }

      const thread = await bb.sdk.threads.get({ threadId: entry.threadId });
      const { resolved, oneShotRecall, targets } = await resolveEligibilityForThread({
        threadId: entry.threadId,
        projectId: thread.projectId ?? null,
        providerId: thread.providerId ?? null,
      });

      const consumedOneShot = oneShotRecall && store.consumeOneShotRecall(entry.threadId);
      if (consumedOneShot) {
        bb.realtime.publish(REALTIME_CHANNELS.THREAD_CONFIG_UPDATED, {
          threadId: entry.threadId,
        });
      }

      if (!resolved.enabled || (!resolved.autoRecall && !consumedOneShot) || targets.length === 0) {
        return;
      }

      const config = store.getAutoRecallConfig();
      const servers = registry.listServerSummaries();
      const excludeThreadIds = resolveExcludeThreadIds(thread);
      const previousPrompt = lastVisiblePromptByThread.get(entry.threadId) ?? null;
      const query = enrichRecallQuery(visibleText, previousPrompt);
      rememberLastPrompt(entry.threadId, visibleText);

      const banksKey = targets.map((t) => t.bankRef).join(",");
      let result: RecallPipelineOutput | null = null;
      let attachLatencyMs: number | null = null;
      let warmLatencyMs: number | null = null;
      let existingLogId: number | null = null;

      if (!consumedOneShot && config.mode === "prewarmed") {
        // Case A: Already pre-warmed in background — attach immediately (~1 ms) and update its log row in place!
        const cached = consumeFreshPrewarm(entry.threadId, banksKey);
        if (cached) {
          result = cached.result;
          attachLatencyMs = 1;
          warmLatencyMs = cached.result.latencyMs;
          existingLogId = cached.logId;
        } else {
          // Case B: Join existing in-flight background recall OR launch a detached
          // one now (never aborted by joinTimeoutMs so slow banks still finish!).
          let inFlight = inFlightPrewarms.get(entry.threadId);
          if (inFlight && inFlight.banksKey === banksKey) {
            // This queued message is now dispatching as the active turn: allow mid-turn
            // steer (if enabled in Settings) if the warm finishes after the join cap.
            inFlight.allowMidTurnSteer = true;
            inFlight.forQueuedMessageId = entry.id;
          } else {
            inFlight = startBackgroundRecall({
              threadId: entry.threadId,
              excludeThreadIds,
              query,
              targets,
              servers,
              config,
              logWhenReady: true,
              allowMidTurnSteer: true,
              forQueuedMessageId: entry.id,
            });
          }

          const joinStartedAt = Date.now();
          const raced = await raceWithJoinCap(inFlight.promise, config.joinTimeoutMs);
          const waitedMs = Math.max(0, Date.now() - joinStartedAt);

          if (raced === JOIN_TIMEOUT_SENTINEL) {
            // Still running in background — update the existing warming row in place (no duplicate card!).
            markLogStatus(inFlight.logId, entry.threadId, {
              queuedMessageId: entry.id,
              latencyMs: waitedMs,
              status: "warming",
            });
            bb.log.debug(
              `Hindsight async warm continuing in background for ${entry.threadId} (released turn after ${waitedMs}ms)`,
            );
            return;
          }

          if (raced) {
            inFlight.consumedInline = true;
            prewarmCache.delete(entry.threadId);
            result = raced;
            attachLatencyMs = waitedMs;
            warmLatencyMs = raced.latencyMs;
            existingLogId = inFlight.logId;
          } else {
            return;
          }
        }
      } else {
        // Sync Recall, Sync Auto-Reflect, or One-Shot "Recall this turn".
        const effectiveMode = consumedOneShot
          ? config.mode === "reflect"
            ? "reflect"
            : "recall"
          : config.mode;
        const recentMemoryIds = store.getRecentInjectedMemoryIds(
          entry.threadId,
          config.dedupeWindowTurns,
        );
        result = await runRecallPipeline({
          query,
          targets,
          servers,
          config,
          threadId: entry.threadId,
          excludeThreadIds,
          effectiveMode,
          recentMemoryIds,
          httpTimeoutMs: config.timeoutMs,
        });
      }

      if (result.formattedText) {
        await bb.sdk.threads.queuedMessages.update({
          threadId: entry.threadId,
          queuedMessageId: entry.id,
          expectedUpdatedAt: entry.updatedAt,
          input: [
            ...entry.content,
            {
              type: "text",
              text: result.formattedText,
              visibility: "agent-only",
              mentions: [],
            },
          ],
        });
      }

      const injectedNow = result.status === "injected" ? new Date().toISOString() : null;
      if (existingLogId !== null) {
        store.updateRecallLog(existingLogId, {
          queuedMessageId: entry.id,
          query: result.query || query,
          banks: result.banks,
          injectedCount: result.injectedCount,
          dedupedCount: result.dedupedCount,
          droppedLowScoreCount: result.droppedLowScoreCount,
          latencyMs: attachLatencyMs ?? result.latencyMs,
          warmLatencyMs: warmLatencyMs ?? result.latencyMs,
          status: result.status,
          error: result.error,
          items: result.items,
          formattedText: result.formattedText,
          injectedAt: injectedNow,
        });
      } else {
        store.appendRecallLog({
          threadId: entry.threadId,
          queuedMessageId: entry.id,
          mode: result.mode,
          budget: config.budget,
          query: result.query || query,
          banks: result.banks,
          injectedCount: result.injectedCount,
          dedupedCount: result.dedupedCount,
          droppedLowScoreCount: result.droppedLowScoreCount,
          latencyMs: attachLatencyMs ?? result.latencyMs,
          warmLatencyMs,
          status: result.status,
          error: result.error,
          items: result.items,
          formattedText: result.formattedText,
          injectedAt: injectedNow,
        });
      }

      bb.realtime.publish(REALTIME_CHANNELS.RECALL_LOG_UPDATED, {
        threadId: entry.threadId,
      });

      bb.log.debug(
        `Hindsight auto-${result.mode} on ${entry.threadId}: ${result.status} (${result.injectedCount} injected, ${result.dedupedCount} deduped, ${attachLatencyMs ?? result.latencyMs}ms)`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      bb.log.warn(
        `Hindsight auto-recall failed open for ${entry.threadId} (${entry.id}): ${message}`,
      );
      try {
        const config = store.getAutoRecallConfig();
        store.appendRecallLog({
          threadId: entry.threadId,
          queuedMessageId: entry.id,
          mode: config.mode,
          budget: config.budget,
          query: extractVisibleUserText(entry.content).slice(0, 300),
          banks: [],
          injectedCount: 0,
          dedupedCount: 0,
          droppedLowScoreCount: 0,
          latencyMs: 0,
          status: "error",
          error: message,
          items: [],
          formattedText: null,
        });
        bb.realtime.publish(REALTIME_CHANNELS.RECALL_LOG_UPDATED, {
          threadId: entry.threadId,
        });
      } catch {
        // Never allow logging errors to prevent recheck() in finally.
      }
    } finally {
      markQueuedCompleted(entry.id);
      inFlightQueuedIds.delete(entry.id);
      bb.experimental_hooks.recheck("message.dispatch");
    }
  });

  // 3. Background pre-warmer: on `thread.idle`, warm next turn's memory off the critical path.
  bb.events.on("thread.idle", async ({ thread, lastAssistantText }) => {
    const config = store.getAutoRecallConfig();
    if (config.mode !== "prewarmed") return;

    const lastUser = lastVisiblePromptByThread.get(thread.id) ?? "";
    const seedText = [lastUser, lastAssistantText ?? ""]
      .map((s) => s.trim())
      .filter(Boolean)
      .join("\n\n");
    if (seedText.length < MIN_RECALL_TEXT_CHARS) return;

    try {
      const { resolved, targets } = await resolveEligibilityForThread({
        threadId: thread.id,
        projectId: thread.projectId ?? null,
        providerId: thread.providerId ?? null,
      });
      if (!resolved.enabled || !resolved.autoRecall || targets.length === 0) return;

      const banksKey = targets.map((t) => t.bankRef).join(",");
      // Skip if an identical warm is already in flight OR a fresh unconsumed prewarm already exists!
      const existing = inFlightPrewarms.get(thread.id);
      if (existing && existing.banksKey === banksKey) return;
      if (hasFreshPrewarm(thread.id, banksKey)) return;

      const query = enrichRecallQuery(seedText);
      startBackgroundRecall({
        threadId: thread.id,
        excludeThreadIds: resolveExcludeThreadIds(thread),
        query,
        targets,
        servers: registry.listServerSummaries(),
        config,
        logWhenReady: true,
        allowMidTurnSteer: false,
      });
    } catch (err) {
      bb.log.debug(
        `Hindsight background pre-warm skipped for ${thread.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  });

  // 4. Clean up any pre-warmed memory tied to a queued message the user cancelled before dispatch.
  bb.events.on("message.cancelled", ({ entry }) => {
    const inFlight = inFlightPrewarms.get(entry.threadId);
    if (inFlight && inFlight.forQueuedMessageId === entry.id) {
      prewarmGeneration.set(entry.threadId, (prewarmGeneration.get(entry.threadId) ?? 0) + 1);
      inFlightPrewarms.delete(entry.threadId);
      markLogStatus(inFlight.logId, entry.threadId, { status: "superseded" });
    }
    const cached = prewarmCache.get(entry.threadId);
    if (cached && cached.forQueuedMessageId === entry.id) {
      prewarmCache.delete(entry.threadId);
      markLogStatus(cached.logId, entry.threadId, { status: "superseded" });
    }
  });

  bb.onDispose(() => {
    disposed = true;
    completedQueuedIds.clear();
    inFlightQueuedIds.clear();
    lastVisiblePromptByThread.clear();
    prewarmCache.clear();
    inFlightPrewarms.clear();
    prewarmGeneration.clear();
  });
}
