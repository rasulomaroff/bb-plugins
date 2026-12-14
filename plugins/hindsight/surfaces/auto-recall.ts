import { createHash } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  enrichRecallQuery,
  extractVisibleUserText,
  hasInjectedMemoryBlock,
  runRecallPipeline,
  type RecallPipelineOutput,
  type RecallTarget,
} from "../core/recall-pipeline.js";
import {
  parseThreadOverrides,
  resolveHostIdForEnvironment,
  resolveThreadConfig,
} from "../core/routing.js";
import type { ServerRegistry } from "../core/servers.js";
import {
  formatRecallSlotKey,
  type HindsightStore,
  type RecallSlot,
  type RunningRecallJob,
  type StoredRecallJob,
} from "../core/store.js";
import {
  REALTIME_CHANNELS,
  resolveTurnRecallPlan,
  shouldPrewarmSubsequentTurns,
  type AutoRecallConfig,
  type AutoRecallMode,
  type GlobalDefaults,
  type HindsightBudget,
  type RecallLogEntry,
} from "../shared/types.js";

/**
 * Durable SQLite-backed Auto-Recall & Auto-Reflect lifecycle hooks.
 *
 * Uses BB's native two-step admission protocol backed by SQLite `recall_jobs`
 * and a managed `recall-queue-worker` background service:
 * 1. `bb.experimental_hooks.on("message.dispatch")` holds eligible `start-turn`
 *    user messages ONLY when `ctx.thread.status !== "active"` (never while BB is
 *    merely parking a follow-up on `thread-busy`).
 * 2. Waiting queued messages (`waitingOn.kind !== "plugin"`) are persisted as
 *    isolated `qmsg:<queuedMessageId>` jobs in SQLite `recall_jobs` with
 *    `allowMidTurnSteer = false` so multiple queued messages warm concurrently
 *    for their own exact prompt without stealing each other's memories or
 *    interrupting the active turn.
 * 3. Completed pre-warms are stored in SQLite (`status = "ready"`), survive
 *    plugin reloads and BB restarts, and are claimed atomically (`ready → consumed`)
 *    when their message actually dispatches (~1 ms attach).
 * 4. On startup/reload, `recall-queue-worker` recovers interrupted jobs and
 *    reconciles with `bb.sdk.threads.queue.list()` so held rows are never stranded
 *    and waiting rows resume warming automatically.
 */

const MIN_RECALL_TEXT_CHARS = 3;
const MAX_TRACKED_QUEUED_IDS = 512;
const PREWARM_TTL_MS = 10 * 60 * 1000;
const MAX_PROMPT_HISTORY_THREADS = 128;
const MAX_CONCURRENT_RECALL_JOBS = 3;
const WORKER_SWEEP_INTERVAL_MS = 15_000;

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

type QueuedMessageEntry = Awaited<
  ReturnType<BbPluginApi["sdk"]["threads"]["queue"]["list"]>
>[number];

interface InFlightHandle {
  slotKey: string;
  generation: number;
  logId: number | null;
  startedAtMs: number;
  /**
   * Exclusive handoff callback set while an active turn is synchronously waiting
   * up to `joinTimeoutMs`. When non-null at pipeline completion, the worker hands
   * the result directly to the waiter and skips background cache/steer delivery —
   * eliminating any race between inline attach and background completion.
   */
  inlineJoinResolver: ((result: RecallPipelineOutput | null) => void) | null;
}

const JOIN_TIMEOUT_SENTINEL = Symbol("join-timeout");

function hashPromptText(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 24);
}

function scheduleAllowsMidTurnSteer(config: AutoRecallConfig): boolean {
  if (config.schedule.kind === "first-turn-only") {
    return (
      config.schedule.firstTurn.strategy === "recall" &&
      config.schedule.firstTurn.lateDelivery === "mid-turn-steer"
    );
  }
  return (
    config.schedule.subsequentTurns.strategy === "prewarmed" &&
    config.schedule.subsequentTurns.lateDelivery === "mid-turn-steer"
  );
}

function maxConfiguredWaitCapMs(config: AutoRecallConfig): number {
  if (config.schedule.kind === "first-turn-only") {
    return config.schedule.firstTurn.waitCapMs;
  }
  if (config.schedule.firstTurn.mode === "custom") {
    return config.schedule.firstTurn.waitCapMs;
  }
  return config.schedule.subsequentTurns.strategy === "prewarmed"
    ? config.schedule.subsequentTurns.joinTimeoutMs
    : config.timeoutMs;
}

function logModeForConfig(config: AutoRecallConfig): AutoRecallMode {
  if (config.schedule.kind === "first-turn-only") {
    return config.schedule.firstTurn.strategy === "reflect" ? "reflect" : "recall";
  }
  switch (config.schedule.subsequentTurns.strategy) {
    case "prewarmed":
      return "prewarmed";
    case "sync-reflect":
      return "reflect";
    case "sync-recall":
      return "recall";
  }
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

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function registerAutoRecallSurface(deps: AutoRecallSurfaceDeps): void {
  const { bb, store, registry, readSettings } = deps;

  let disposed = false;
  let startupRecovered = false;
  const completedQueuedIds = new Set<string>();
  const inFlightQueuedIds = new Set<string>();
  const lastVisiblePromptByThread = new Map<string, string>();
  // Ephemeral in-memory join handles for jobs currently executing HTTP recall.
  // All durable state (queued jobs, ready cached results, generations) lives in SQLite `recall_jobs`.
  const inFlightHandles = new Map<string, InFlightHandle>();

  const threadSlot = (threadId: string): RecallSlot => ({ kind: "thread", threadId });
  const queuedSlot = (threadId: string, queuedMessageId: string): RecallSlot => ({
    kind: "queued-message",
    threadId,
    queuedMessageId,
  });
  const threadSlotKey = (threadId: string) => formatRecallSlotKey(threadSlot(threadId));
  const queuedSlotKey = (queuedMessageId: string) => `qmsg:${queuedMessageId}`;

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
    if (lastVisiblePromptByThread.size > MAX_PROMPT_HISTORY_THREADS) {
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
      const trimmed = ref.trim();
      if (!trimmed) continue;
      try {
        const resolved = registry.resolveBankTarget(trimmed);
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
    environmentId?: string | null;
    parentThreadId?: string | null;
    pluginMetadata?: unknown;
  }) {
    const defaults = await buildDefaults();
    const autoRecallConfig = store.getAutoRecallConfig();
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
      const pending = args.parentThreadId
        ? store.getPendingChildThreadOverrides(args.parentThreadId)
        : store.getPendingNewThreadOverrides(args.projectId);
      if (Object.keys(pending).length > 0) {
        overrides = parseThreadOverrides(pending);
      }
    }

    const disabledProviders = store.getDisabledProviders();
    const providerExcluded =
      args.providerId !== null &&
      disabledProviders.includes(args.providerId) &&
      overrides.enabled !== true;

    const hostId = await resolveHostIdForEnvironment(bb, args.environmentId);
    const isChildThread = Boolean(args.parentThreadId);
    const resolved = resolveThreadConfig(defaults, overrides, {
      isChildThread,
      applyFirstTurnWaitToChildThreads: autoRecallConfig.applyFirstTurnWaitToChildThreads,
      routingRules: store.getRoutingRules(),
      target: {
        projectId: args.projectId,
        hostId,
        providerId: args.providerId,
      },
    });
    const effectiveEnabled = resolved.enabled && !providerExcluded;
    const oneShotRecall =
      store.hasOneShotRecall(args.threadId) ||
      (!isChildThread && store.claimPendingNewThreadOneShotRecall(args.projectId, args.threadId));
    const targets =
      effectiveEnabled && (resolved.autoRecall || oneShotRecall)
        ? resolveActiveRecallTargets(resolved.recallBanks)
        : [];
    return {
      resolved: {
        ...resolved,
        enabled: effectiveEnabled,
      },
      overrides,
      isChildThread,
      oneShotRecall,
      targets,
    };
  }

  function enqueueDurableRecallJob(args: {
    slot: RecallSlot;
    excludeThreadIds: readonly string[];
    query: string;
    visibleText: string;
    banksKey: string;
    bankRefs: readonly string[];
    allowMidTurnSteer: boolean;
    storeInThreadSlot: boolean;
    forceRequeue?: boolean;
  }): { job: StoredRecallJob; enqueued: boolean } {
    const slotKey = formatRecallSlotKey(args.slot);
    const threadId = args.slot.threadId;
    const queuedMessageId =
      args.slot.kind === "queued-message" ? args.slot.queuedMessageId : null;
    const contentHash = hashPromptText(args.visibleText || args.query);
    const existing = store.getRecallJob(slotKey);
    const nowIso = new Date().toISOString();

    if (
      !args.forceRequeue &&
      existing &&
      (existing.status === "pending" ||
        existing.status === "running" ||
        existing.status === "ready") &&
      existing.expiresAt > nowIso &&
      existing.banksKey === args.banksKey &&
      existing.contentHash === contentHash
    ) {
      if (existing.status === "pending") {
        kickWorker();
      }
      return { job: existing, enqueued: false };
    }

    const config = store.getAutoRecallConfig();
    let logId: number | null = null;
    try {
      const created = store.appendRecallLog({
        threadId,
        queuedMessageId,
        mode: "prewarmed",
        budget: config.budget,
        query: args.query,
        banks: [...args.bankRefs],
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
      bb.realtime.publish(REALTIME_CHANNELS.RECALL_LOG_UPDATED, {
        threadId,
      });
    } catch {
      logId = null;
    }

    const { job, enqueued, supersededLogId } = store.upsertRecallJob({
      slot: args.slot,
      banksKey: args.banksKey,
      contentHash,
      query: args.query,
      excludeThreadIds: args.excludeThreadIds,
      allowMidTurnSteer: args.allowMidTurnSteer,
      storeInThreadSlot: args.storeInThreadSlot,
      logId,
      ttlMs: PREWARM_TTL_MS,
      forceRequeue: args.forceRequeue,
    });

    if (supersededLogId !== null) {
      markLogStatus(supersededLogId, threadId, { status: "superseded" });
    }

    // If an older in-flight handle for this slot had an inline waiter, release it cleanly.
    const oldHandle = inFlightHandles.get(slotKey);
    if (oldHandle && oldHandle.generation !== job.generation && oldHandle.inlineJoinResolver) {
      const resolve = oldHandle.inlineJoinResolver;
      oldHandle.inlineJoinResolver = null;
      resolve(null);
    }

    if (enqueued) {
      kickWorker();
    }
    return { job, enqueued };
  }

  function runJob(job: RunningRecallJob): void {
    const handle: InFlightHandle = {
      slotKey: job.slotKey,
      generation: job.generation,
      logId: job.logId,
      startedAtMs: Date.now(),
      inlineJoinResolver: null,
    };
    inFlightHandles.set(job.slotKey, handle);

    void (async () => {
      try {
        const targets = resolveActiveRecallTargets(job.banksKey.split(","));
        if (targets.length === 0) {
          if (handle.inlineJoinResolver) {
            const resolve = handle.inlineJoinResolver;
            handle.inlineJoinResolver = null;
            store.completeRecallJob(job.slotKey, job.generation, { status: "consumed" });
            resolve(null);
            return;
          }
          store.completeRecallJob(job.slotKey, job.generation, {
            status: "failed",
            error: "No active Hindsight recall banks available",
          });
          markLogStatus(job.logId, job.threadId, {
            status: "empty",
            latencyMs: Math.max(0, Date.now() - handle.startedAtMs),
          });
          return;
        }

        const config = store.getAutoRecallConfig();
        const servers = registry.listServerSummaries();
        const recentMemoryIds = store.getRecentInjectedMemoryIds(
          job.threadId,
          config.dedupeWindowTurns,
        );
        const httpTimeoutMs = Math.max(
          config.timeoutMs,
          maxConfiguredWaitCapMs(config),
          35_000,
        );

        const result = await runRecallPipeline({
          query: job.query,
          targets,
          servers,
          config,
          threadId: job.threadId,
          excludeThreadIds: job.excludeThreadIds,
          effectiveMode: "prewarmed",
          recentMemoryIds,
          httpTimeoutMs,
        });

        // Re-check DB state: was this job cancelled or superseded while running?
        const liveJob = store.getRecallJob(job.slotKey);
        if (
          disposed ||
          !liveJob ||
          liveJob.generation !== job.generation ||
          (liveJob.status !== "running" && liveJob.status !== "pending")
        ) {
          if (handle.inlineJoinResolver) {
            const resolve = handle.inlineJoinResolver;
            handle.inlineJoinResolver = null;
            resolve(null);
          }
          if (!disposed && liveJob?.status !== "consumed") {
            markLogStatus(job.logId, job.threadId, { status: "superseded" });
          }
          return;
        }

        // Exclusive handoff to an active turn waiting within `joinTimeoutMs`!
        if (handle.inlineJoinResolver) {
          const resolve = handle.inlineJoinResolver;
          handle.inlineJoinResolver = null;
          store.completeRecallJob(job.slotKey, job.generation, { status: "consumed" });
          resolve(result);
          return;
        }

        // Background completion (either a waiting queued message, an idle warm, or a turn
        // that overflowed `joinTimeoutMs`).
        let steeredMidTurn = false;
        let injectedAt: string | null = null;
        const liveConfig = store.getAutoRecallConfig();

        if (
          result.formattedText &&
          liveJob.allowMidTurnSteer &&
          scheduleAllowsMidTurnSteer(liveConfig)
        ) {
          try {
            const liveThread = await bb.sdk.threads.get({ threadId: job.threadId });
            const recheck = store.getRecallJob(job.slotKey);
            if (
              !disposed &&
              recheck &&
              recheck.generation === job.generation &&
              recheck.status === "running" &&
              recheck.allowMidTurnSteer &&
              !handle.inlineJoinResolver &&
              liveThread.status === "active"
            ) {
              const steerRes = await bb.sdk.threads.send({
                threadId: job.threadId,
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
                  `Injected background Hindsight memory mid-turn via steer for ${job.threadId} (${result.injectedCount} items, ${result.latencyMs}ms)`,
                );
              }
            }
          } catch (steerErr) {
            bb.log.debug(
              `Mid-turn steer unavailable for ${job.threadId}; keeping warmed memory in SQLite (${steerErr instanceof Error ? steerErr.message : String(steerErr)})`,
            );
          }
        }

        if (disposed) return;

        // Re-check after optional async steer call in case job was cancelled mid-steer.
        const postJob = store.getRecallJob(job.slotKey);
        if (
          !postJob ||
          postJob.generation !== job.generation ||
          (postJob.status !== "running" && postJob.status !== "pending")
        ) {
          if (!steeredMidTurn) {
            markLogStatus(job.logId, job.threadId, { status: "superseded" });
          }
          return;
        }

        // If this job wasn't allowed to persist to the thread slot (e.g. `first-turn-only`
        // with `lateDelivery: "drop"` that overflowed `waitCapMs`), don't leave a dead
        // `prewarmed` cache entry that Turn 2+ will never consume.
        const shouldPersistReady =
          Boolean(result.formattedText) &&
          (postJob.slot.kind === "queued-message" || postJob.storeInThreadSlot);

        const nextStatus: RecallLogEntry["status"] = steeredMidTurn
          ? "steered"
          : shouldPersistReady
            ? "prewarmed"
            : result.formattedText
              ? "expired"
              : result.status === "error"
                ? "error"
                : "empty";

        if (steeredMidTurn) {
          store.completeRecallJob(job.slotKey, job.generation, { status: "consumed" });
        } else if (shouldPersistReady && result.formattedText) {
          const targetSlot = postJob.storeInThreadSlot
            ? threadSlotKey(job.threadId)
            : job.slotKey;
          const { supersededTargetLogId } = store.completeRecallJob(
            job.slotKey,
            job.generation,
            {
              status: "ready",
              result,
              ttlMs: PREWARM_TTL_MS,
              targetSlotKey: targetSlot,
              logId: job.logId,
            },
          );
          if (supersededTargetLogId !== null) {
            markLogStatus(supersededTargetLogId, job.threadId, { status: "superseded" });
          }
        } else if (result.formattedText) {
          store.completeRecallJob(job.slotKey, job.generation, { status: "consumed" });
        } else {
          store.completeRecallJob(job.slotKey, job.generation, {
            status: "failed",
            error: result.error ?? "No memories matched recall criteria",
          });
        }

        if (job.logId !== null) {
          markLogStatus(job.logId, job.threadId, {
            query: result.query || job.query,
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
        }

        bb.log.debug(
          `Durable Hindsight recall job finished for ${job.threadId} [${job.slotKey}]: ${nextStatus} (${result.injectedCount} items, ${result.latencyMs}ms)`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (handle.inlineJoinResolver) {
          const resolve = handle.inlineJoinResolver;
          handle.inlineJoinResolver = null;
          store.completeRecallJob(job.slotKey, job.generation, {
            status: "failed",
            error: msg,
          });
          markLogStatus(job.logId, job.threadId, {
            status: "error",
            error: msg,
            latencyMs: Math.max(0, Date.now() - handle.startedAtMs),
          });
          resolve(null);
          return;
        }
        store.completeRecallJob(job.slotKey, job.generation, {
          status: "failed",
          error: msg,
        });
        markLogStatus(job.logId, job.threadId, {
          status: "error",
          error: msg,
          latencyMs: Math.max(0, Date.now() - handle.startedAtMs),
        });
        bb.log.debug(`Durable Hindsight recall job failed for ${job.threadId} [${job.slotKey}]: ${msg}`);
      } finally {
        const current = inFlightHandles.get(job.slotKey);
        if (current && current.generation === job.generation) {
          inFlightHandles.delete(job.slotKey);
        }
        if (!disposed) {
          kickWorker();
        }
      }
    })();
  }

  function kickWorker(): void {
    if (disposed) return;
    while (inFlightHandles.size < MAX_CONCURRENT_RECALL_JOBS) {
      const next = store.claimNextPendingRecallJob();
      if (!next) break;
      if (inFlightHandles.has(next.slotKey)) {
        // Defensive guard: never run two concurrent HTTP fetches for the same slot.
        continue;
      }
      runJob(next);
    }
  }

  function joinInFlightJob(
    slotKey: string,
    generation: number,
    waitMs: number,
  ): Promise<RecallPipelineOutput | null | typeof JOIN_TIMEOUT_SENTINEL> {
    if (waitMs <= 0) {
      return Promise.resolve(JOIN_TIMEOUT_SENTINEL);
    }
    const handle = inFlightHandles.get(slotKey);
    if (!handle || handle.generation !== generation) {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (handle.inlineJoinResolver === onResult) {
          handle.inlineJoinResolver = null;
        }
        resolve(JOIN_TIMEOUT_SENTINEL);
      }, waitMs);

      const onResult = (result: RecallPipelineOutput | null) => {
        clearTimeout(timer);
        resolve(result);
      };
      handle.inlineJoinResolver = onResult;
    });
  }

  async function enqueueWaitingQueuedMessage(entry: QueuedMessageEntry): Promise<void> {
    if (
      entry.groupWithNext ||
      entry.initiator === "system" ||
      hasInjectedMemoryBlock(entry.content) ||
      completedQueuedIds.has(entry.id) ||
      store.isQueuedMessageReleased(entry.id)
    ) {
      return;
    }
    const visibleText = extractVisibleUserText(entry.content);
    if (visibleText.length < MIN_RECALL_TEXT_CHARS) return;

    const config = store.getAutoRecallConfig();
    if (!shouldPrewarmSubsequentTurns(config)) return;

    try {
      const thread = await bb.sdk.threads.get({ threadId: entry.threadId });
      const { resolved, oneShotRecall, targets } = await resolveEligibilityForThread({
        threadId: entry.threadId,
        projectId: thread.projectId ?? null,
        providerId: thread.providerId ?? null,
        environmentId: thread.environmentId ?? null,
        parentThreadId: thread.parentThreadId ?? null,
      });
      if (!resolved.enabled || (!resolved.autoRecall && !oneShotRecall) || targets.length === 0) {
        return;
      }
      const bankRefs = targets.map((t) => t.bankRef);
      const banksKey = bankRefs.join(",");
      const previousPrompt = lastVisiblePromptByThread.get(entry.threadId) ?? null;
      const query = enrichRecallQuery(visibleText, previousPrompt);
      enqueueDurableRecallJob({
        slot: queuedSlot(entry.threadId, entry.id),
        excludeThreadIds: resolveExcludeThreadIds(thread),
        query,
        visibleText,
        banksKey,
        bankRefs,
        // NEVER steer the currently running turn with a queued follow-up's memories!
        allowMidTurnSteer: false,
        storeInThreadSlot: false,
      });
    } catch (err) {
      bb.log.debug(
        `Queued-message Hindsight pre-warm skipped for ${entry.threadId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async function handleHeldQueuedMessage(entry: QueuedMessageEntry): Promise<void> {
    if (completedQueuedIds.has(entry.id) || store.isQueuedMessageReleased(entry.id)) {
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
      const { resolved, overrides, isChildThread, oneShotRecall, targets } =
        await resolveEligibilityForThread({
          threadId: entry.threadId,
          projectId: thread.projectId ?? null,
          providerId: thread.providerId ?? null,
          environmentId: thread.environmentId ?? null,
          parentThreadId: thread.parentThreadId ?? null,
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
      const plan = resolveTurnRecallPlan(config, {
        isFirstTurn: thread.status === "pending",
        isChildThread,
        firstTurnWaitOverride: overrides.firstTurnWait,
        oneShotRecall: consumedOneShot,
      });
      if (plan.kind === "skip") {
        return;
      }

      const servers = registry.listServerSummaries();
      const excludeThreadIds = resolveExcludeThreadIds(thread);
      const previousPrompt = lastVisiblePromptByThread.get(entry.threadId) ?? null;
      const query = enrichRecallQuery(visibleText, previousPrompt);
      rememberLastPrompt(entry.threadId, visibleText);

      const bankRefs = targets.map((t) => t.bankRef);
      const banksKey = bankRefs.join(",");
      const msgSlot = queuedSlotKey(entry.id);
      const thrSlot = threadSlotKey(entry.threadId);
      let result: RecallPipelineOutput | null = null;
      let attachLatencyMs: number | null = null;
      let warmLatencyMs: number | null = null;
      let existingLogId: number | null = null;

      if (plan.kind === "attach-ready-only") {
        // One-time catch-up for a late Turn-1 recall that finished after Turn 1's wait cap.
        // Never starts any new HTTP recall on Turns 2+!
        const claimed =
          store.claimReadyRecallJob(msgSlot, banksKey) ??
          store.claimReadyRecallJob(thrSlot, banksKey);
        if (!claimed) {
          return;
        }
        result = claimed.result;
        attachLatencyMs = 1;
        warmLatencyMs = claimed.result.latencyMs;
        existingLogId = claimed.logId;
      } else if (plan.kind === "prewarmed") {
        // Case A: Atomic SQLite claim — check this exact queued message's durable cache first,
        // then the thread's idle cache. Survives reloads and makes stealing impossible!
        const claimed =
          store.claimReadyRecallJob(msgSlot, banksKey) ??
          store.claimReadyRecallJob(thrSlot, banksKey);
        if (claimed) {
          result = claimed.result;
          attachLatencyMs = 1;
          warmLatencyMs = claimed.result.latencyMs;
          existingLogId = claimed.logId;
        } else {
          // Case B: Join this exact queued message's active job (preferred), or the thread's
          // idle job, or enqueue a fresh durable job for this active turn.
          const msgJob = store.getRecallJob(msgSlot);
          const thrJob = store.getRecallJob(thrSlot);
          const nowIso = new Date().toISOString();

          let activeJob: StoredRecallJob | null = null;
          if (
            msgJob &&
            (msgJob.status === "pending" || msgJob.status === "running") &&
            msgJob.banksKey === banksKey &&
            msgJob.expiresAt > nowIso
          ) {
            activeJob = store.promoteRecallJobForActiveTurn(msgSlot) ?? msgJob;
            kickWorker();
          } else if (
            thrJob &&
            (thrJob.status === "pending" || thrJob.status === "running") &&
            thrJob.banksKey === banksKey &&
            thrJob.expiresAt > nowIso
          ) {
            activeJob = store.promoteRecallJobForActiveTurn(thrSlot) ?? thrJob;
            kickWorker();
          } else {
            activeJob = enqueueDurableRecallJob({
              slot: threadSlot(entry.threadId),
              excludeThreadIds,
              query,
              visibleText,
              banksKey,
              bankRefs,
              allowMidTurnSteer: plan.lateDelivery === "mid-turn-steer",
              storeInThreadSlot: plan.storeInThreadSlotOnOverflow,
              forceRequeue: true,
            }).job;
          }

          // Re-check in case the worker already completed synchronously or right before joining.
          const postKickReady =
            store.claimReadyRecallJob(activeJob.slotKey, banksKey) ??
            (activeJob.slotKey !== thrSlot
              ? store.claimReadyRecallJob(thrSlot, banksKey)
              : null);
          if (postKickReady) {
            result = postKickReady.result;
            attachLatencyMs = 1;
            warmLatencyMs = postKickReady.result.latencyMs;
            existingLogId = postKickReady.logId;
          } else {
            const joinStartedAt = Date.now();
            const raced = await joinInFlightJob(
              activeJob.slotKey,
              activeJob.generation,
              plan.waitCapMs,
            );
            const waitedMs = Math.max(0, Date.now() - joinStartedAt);

            if (raced === JOIN_TIMEOUT_SENTINEL) {
              // Still running in the durable worker — mark `qmsg:<id>` released so even
              // a reload right now won't re-hold this message, and keep warming cleanly!
              store.markRecallJobReleased(msgSlot);
              markLogStatus(activeJob.logId, entry.threadId, {
                queuedMessageId: entry.id,
                latencyMs: waitedMs,
                status: "warming",
              });
              bb.log.debug(
                `Hindsight durable recall continuing in background for ${entry.threadId} (released turn after ${waitedMs}ms)`,
              );
              return;
            }

            if (raced) {
              result = raced;
              attachLatencyMs = waitedMs;
              warmLatencyMs = raced.latencyMs;
              existingLogId = activeJob.logId;
            } else {
              // Check one final time in case the job just landed in SQLite as `ready`.
              const lateClaim =
                store.claimReadyRecallJob(activeJob.slotKey, banksKey) ??
                store.claimReadyRecallJob(thrSlot, banksKey);
              if (lateClaim) {
                result = lateClaim.result;
                attachLatencyMs = waitedMs;
                warmLatencyMs = lateClaim.result.latencyMs;
                existingLogId = lateClaim.logId;
              } else {
                return;
              }
            }
          }
        }
      } else {
        // Sync Recall, Sync Auto-Reflect, First-turn Reflect, or One-Shot "Recall this turn".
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
          effectiveMode: plan.kind === "sync-reflect" ? "reflect" : "recall",
          fallbackToRecall: plan.kind === "sync-reflect" ? plan.fallbackToRecall : undefined,
          recentMemoryIds,
          httpTimeoutMs: plan.waitCapMs,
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
          mode: logModeForConfig(config),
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
      store.markRecallJobReleased(queuedSlotKey(entry.id));
      inFlightQueuedIds.delete(entry.id);
      bb.experimental_hooks.recheck("message.dispatch");
    }
  }

  async function runStartupRecovery(): Promise<void> {
    if (startupRecovered || disposed) return;
    startupRecovered = true;

    try {
      const { requeuedCount, expiredLogEntries } = store.recoverRecallJobsOnStartup();
      for (const exp of expiredLogEntries) {
        markLogStatus(exp.logId, exp.threadId, { status: "expired" });
      }
      if (requeuedCount > 0) {
        bb.log.debug(`Recovered ${requeuedCount} interrupted Hindsight recall job(s) from SQLite`);
      }

      // Reconcile against BB's live workspace-wide message queue (`bb.sdk.threads.queue.list`).
      if (typeof bb.sdk.threads.queue?.list === "function") {
        const liveQueued = await bb.sdk.threads.queue.list();
        const liveIds = new Set(liveQueued.map((entry) => entry.id));

        // Expire any persisted `qmsg:*` jobs whose queued message already sent/cancelled while down.
        for (const activeJob of store.listActiveQueuedRecallJobs()) {
          if (activeJob.queuedMessageId && !liveIds.has(activeJob.queuedMessageId)) {
            const cancelled = store.cancelRecallJob(activeJob.slotKey);
            if (cancelled.cancelled && cancelled.logId !== null) {
              markLogStatus(cancelled.logId, activeJob.threadId, { status: "expired" });
            }
          }
        }

        // Resume any live queued rows held by us OR waiting behind a busy turn.
        for (const entry of liveQueued) {
          if (disposed) break;
          const heldByUs =
            entry.waitingOn?.kind === "plugin" && entry.waitingOn.pluginId === bb.pluginId;
          if (heldByUs) {
            void handleHeldQueuedMessage(entry);
          } else {
            void enqueueWaitingQueuedMessage(entry);
          }
        }
      }
    } catch (err) {
      bb.log.debug(
        `Hindsight recall startup recovery skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    kickWorker();
  }

  // 1. Admission hook: hold eligible start-turn user messages only when the thread is
  //    actually ready to dispatch (NOT while `thread.status === "active"` and BB is merely
  //    parking a queued follow-up on `thread-busy`).
  bb.experimental_hooks.on("message.dispatch", async (ctx) => {
    if (ctx.initiator === "system") return { action: "proceed" };
    if (ctx.attempt !== "start-turn") return { action: "proceed" };
    if (ctx.thread.status === "active") {
      return { action: "proceed" };
    }

    if (hasInjectedMemoryBlock(ctx.input.blocks)) {
      return { action: "proceed" };
    }
    if (
      ctx.queuedMessages.length > 0 &&
      ctx.queuedMessages.every(
        (qm) => completedQueuedIds.has(qm.id) || store.isQueuedMessageReleased(qm.id),
      )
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
      const { resolved, overrides, isChildThread, oneShotRecall, targets } =
        await resolveEligibilityForThread({
          threadId: ctx.thread.id,
          projectId: ctx.thread.projectId ?? null,
          providerId,
          environmentId: ctx.thread.environmentId ?? null,
          parentThreadId: ctx.thread.parentThreadId ?? null,
        });

      if (!resolved.enabled || (!resolved.autoRecall && !oneShotRecall) || targets.length === 0) {
        return { action: "proceed" };
      }

      const config = store.getAutoRecallConfig();
      const plan = resolveTurnRecallPlan(config, {
        isFirstTurn: ctx.thread.status === "pending",
        isChildThread,
        firstTurnWaitOverride: overrides.firstTurnWait,
        oneShotRecall,
      });

      if (plan.kind === "skip") {
        return { action: "proceed" };
      }

      const bankRefs = targets.map((t) => t.bankRef);
      const banksKey = bankRefs.join(",");
      const qmsgIds = ctx.queuedMessages.map((qm) => qm.id);
      const hasReadyPrewarm =
        qmsgIds.some((id) => store.hasReadyRecallJob(queuedSlotKey(id), banksKey)) ||
        store.hasReadyRecallJob(threadSlotKey(ctx.thread.id), banksKey);

      if (plan.kind === "attach-ready-only") {
        return hasReadyPrewarm
          ? { action: "wait", reason: "Attaching late Turn-1 Hindsight memory…" }
          : { action: "proceed" };
      }

      // One-shot "Recall next turn" always runs synchronously for this turn.
      if (oneShotRecall) {
        return { action: "wait", reason: "Recalling Hindsight memory (this turn)…" };
      }

      // Pure non-blocking async (`waitCapMs === 0`) with no cached result yet:
      // enqueue durable job immediately and let this turn proceed with 0 ms delay!
      if (plan.kind === "prewarmed" && plan.waitCapMs === 0 && !hasReadyPrewarm) {
        const prev = lastVisiblePromptByThread.get(ctx.thread.id) ?? null;
        const query = enrichRecallQuery(visibleText, prev);
        rememberLastPrompt(ctx.thread.id, visibleText);

        const existingQueued = qmsgIds
          .map((id) => store.getRecallJob(queuedSlotKey(id)))
          .find(
            (j) =>
              j &&
              j.banksKey === banksKey &&
              (j.status === "pending" || j.status === "running"),
          );
        const existingThread = store.getRecallJob(threadSlotKey(ctx.thread.id));
        if (existingQueued) {
          store.promoteRecallJobForActiveTurn(existingQueued.slotKey);
          kickWorker();
        } else if (
          existingThread &&
          existingThread.banksKey === banksKey &&
          (existingThread.status === "pending" || existingThread.status === "running")
        ) {
          store.promoteRecallJobForActiveTurn(existingThread.slotKey);
          kickWorker();
        } else {
          enqueueDurableRecallJob({
            slot: threadSlot(ctx.thread.id),
            excludeThreadIds: resolveExcludeThreadIds(ctx.thread),
            query,
            visibleText,
            banksKey,
            bankRefs,
            allowMidTurnSteer: plan.lateDelivery === "mid-turn-steer",
            storeInThreadSlot: plan.storeInThreadSlotOnOverflow,
            forceRequeue: true,
          });
        }
        return { action: "proceed" };
      }

      const reason =
        plan.kind === "sync-reflect"
          ? "Reflecting on Hindsight memory…"
          : plan.kind === "prewarmed" && hasReadyPrewarm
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

  // 2. Queued-message lifecycle listener:
  //    - `!heldByUs`: pre-warm waiting follow-ups in isolated SQLite `qmsg:<id>` slots.
  //    - `heldByUs`: attach ready memory / join running job / run sync recall, then recheck.
  bb.events.on("message.queued", async ({ entry }) => {
    const heldByUs =
      entry.waitingOn?.kind === "plugin" && entry.waitingOn.pluginId === bb.pluginId;
    if (!heldByUs) {
      await enqueueWaitingQueuedMessage(entry);
      return;
    }
    await handleHeldQueuedMessage(entry);
  });

  // 3. Background pre-warmer: on `thread.idle`, warm next turn's memory off the critical path
  //    unless a queued follow-up already has its own exact-prompt job pending/ready.
  bb.events.on("thread.idle", async ({ thread, lastAssistantText }) => {
    const config = store.getAutoRecallConfig();
    if (!shouldPrewarmSubsequentTurns(config)) return;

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
        environmentId: thread.environmentId ?? null,
        parentThreadId: thread.parentThreadId ?? null,
      });
      if (!resolved.enabled || !resolved.autoRecall || targets.length === 0) return;

      const bankRefs = targets.map((t) => t.bankRef);
      const banksKey = bankRefs.join(",");
      const thrSlot = threadSlotKey(thread.id);
      const existing = store.getRecallJob(thrSlot);
      const nowIso = new Date().toISOString();
      if (
        existing &&
        existing.banksKey === banksKey &&
        existing.expiresAt > nowIso &&
        (existing.status === "pending" ||
          existing.status === "running" ||
          existing.status === "ready")
      ) {
        return;
      }
      if (store.hasActiveQueuedRecallJobForThread(thread.id)) return;

      const query = enrichRecallQuery(seedText);
      enqueueDurableRecallJob({
        slot: threadSlot(thread.id),
        excludeThreadIds: resolveExcludeThreadIds(thread),
        query,
        visibleText: seedText,
        banksKey,
        bankRefs,
        allowMidTurnSteer: false,
        storeInThreadSlot: true,
      });
    } catch (err) {
      bb.log.debug(
        `Hindsight background pre-warm skipped for ${thread.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  });

  // 4. Clean up queued-message recall jobs on cancel, send-now bypass, or thread archive/delete.
  bb.events.on("message.cancelled", ({ entry }) => {
    const cancelled = store.cancelRecallJob(queuedSlotKey(entry.id));
    if (cancelled.cancelled && cancelled.logId !== null) {
      markLogStatus(cancelled.logId, entry.threadId, { status: "superseded" });
    }
  });

  bb.events.on("message.dispatched", ({ entry }) => {
    const slot = queuedSlotKey(entry.id);
    const existing = store.getRecallJob(slot);
    // If a queued message dispatched without claiming its `qmsg:<id>` job (e.g. user clicked
    // Send-now overriding hooks), mark any unused `ready` warm superseded; let an actively
    // promoted `running` job finish into `thread:<threadId>`.
    if (existing && existing.status === "ready") {
      const cancelled = store.cancelRecallJob(slot);
      if (cancelled.cancelled && cancelled.logId !== null) {
        markLogStatus(cancelled.logId, entry.threadId, { status: "superseded" });
      }
    }
  });

  const handleThreadClosed = ({ thread }: { thread: { id: string } }) => {
    const cancelled = store.cancelThreadRecallJobs(thread.id);
    for (const c of cancelled) {
      if (c.logId !== null) {
        markLogStatus(c.logId, c.threadId, { status: "superseded" });
      }
    }
  };
  bb.events.on("thread.archived", handleThreadClosed);
  bb.events.on("thread.deleted", handleThreadClosed);

  // 5. Managed durable background worker (`recall-queue-worker`):
  //    Recovers interrupted SQLite jobs + reconciles BB's live queue on startup/reload,
  //    and periodically expires stale entries / drains any pending jobs.
  bb.background.service("recall-queue-worker", {
    async start(signal) {
      await runStartupRecovery();
      while (!signal.aborted && !disposed) {
        await sleepWithAbort(WORKER_SWEEP_INTERVAL_MS, signal);
        if (signal.aborted || disposed) break;
        try {
          const { expiredLogEntries } = store.sweepExpiredRecallJobs();
          for (const exp of expiredLogEntries) {
            markLogStatus(exp.logId, exp.threadId, { status: "expired" });
          }
          kickWorker();
        } catch {
          // Best-effort sweep.
        }
      }
    },
  });

  bb.onDispose(() => {
    disposed = true;
    // Release any active inline joiners cleanly without deleting persisted `ready` SQLite rows!
    for (const handle of inFlightHandles.values()) {
      if (handle.inlineJoinResolver) {
        const resolve = handle.inlineJoinResolver;
        handle.inlineJoinResolver = null;
        resolve(null);
      }
    }
    completedQueuedIds.clear();
    inFlightQueuedIds.clear();
    lastVisiblePromptByThread.clear();
    inFlightHandles.clear();
  });
}
