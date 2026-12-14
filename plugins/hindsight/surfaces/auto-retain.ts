import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  HindsightClientError,
  isAppendWithoutDocumentTextError,
} from "../core/client.js";
import {
  buildRetainDocumentId,
  buildRetainOperationId,
  buildThreadDocumentId,
  extractFullThreadTranscript,
  extractTurnFromEvents,
  isValidUuid,
  withRelayedContentNote,
  type ExtractableEventRow,
} from "../core/retain-extractor.js";
import {
  extractClientDeviceName,
  renderRetainTags,
  type RetainTagContext,
} from "../core/retain-tags.js";
import {
  parseThreadOverrides,
  resolveHostIdForEnvironment,
  resolveThreadConfig,
} from "../core/routing.js";
import { applySecretGuard } from "../core/secret-guard.js";
import type { ServerRegistry } from "../core/servers.js";
import type { HindsightStore } from "../core/store.js";
import {
  REALTIME_CHANNELS,
  type GlobalDefaults,
  type HindsightBudget,
  type RetainOutboxItem,
  type RetainWorkerStatus,
} from "../shared/types.js";

/**
 * Phase 4 Durable Auto-Retain surface & SQLite outbox worker.
 *
 * Lifecycle:
 * 1. Captures completed turns on `thread.idle` (and flushes on `thread.archived`
 *    / `thread.deleted` when `flushOnArchiveOrDelete` is enabled).
 * 2. Reads events strictly after `thread_retain_cursor.last_seq`, scrubs
 *    injected memory & `@hindsight` XML spans, runs the local Secret Guard
 *    (`redact` / `block` / `off` — never persisting raw secrets to SQLite even
 *    when blocked), renders `{placeholder}` tags, and enqueues one
 *    idempotent `retain_outbox` row per target `retainBanks[]` entry.
 * 3. Runs a `bb.background.service("retain-outbox-worker")` loop that drains
 *    pending/due items with capped exponential backoff and publishes realtime
 *    updates to the Sidebar Overview panel and Thread Memory Inspector.
 */

const BACKOFF_SCHEDULE_MS = [
  10_000,
  30_000,
  120_000,
  300_000,
  900_000,
  1_800_000,
] as const;

const IDLE_POLL_MS = 15_000;
const MAX_EVENT_PAGES = 5;
const EVENT_PAGE_LIMIT = 100;
const METADATA_CACHE_TTL_MS = 60_000;
const REPORTED_CLIENT_TTL_MS = 30 * 60 * 1000;
const ACCESS_FALLBACK_WINDOW_MS = 5 * 60 * 1000;
const MAX_TRACKED_THREAD_CLIENTS = 256;

export interface AutoRetainSurfaceDeps {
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

export interface FlushThreadRetainResult {
  enqueued: number;
  blocked: boolean;
  reason: string | null;
}

export interface AutoRetainController {
  /** Immediately wake the background worker (e.g. after enqueue or manual retry). */
  wakeWorker(): void;
  /** Snapshot of the background worker state for the Sidebar Overview panel. */
  getWorkerStatus(): RetainWorkerStatus;
  /** Record which connected BB client device is actively talking in a thread. */
  reportThreadClient(threadId: string, clientLabel: string, clientKind?: string): void;
  /** Extract and enqueue any unretained latest turn for a thread (appends to `<threadId>`). */
  flushThread(
    threadId: string,
    opts?: { fallbackAssistantText?: string | null; force?: boolean },
  ): Promise<FlushThreadRetainResult>;
  /** Rebuild and replace the full thread transcript into `<threadId>` (`update_mode: "replace"`). */
  resyncThread(threadId: string): Promise<FlushThreadRetainResult>;
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

function computeNextRetryIso(nextAttemptNumber: number): string {
  const idx = Math.max(
    0,
    Math.min(BACKOFF_SCHEDULE_MS.length - 1, nextAttemptNumber - 1),
  );
  return new Date(Date.now() + BACKOFF_SCHEDULE_MS[idx]!).toISOString();
}

function isPermanentHttpError(err: unknown): boolean {
  if (!(err instanceof HindsightClientError)) return false;
  if (err.status === undefined) return false;
  return (
    err.status === 400 ||
    err.status === 401 ||
    err.status === 403 ||
    err.status === 404 ||
    err.status === 422
  );
}

export function registerAutoRetainSurface(
  deps: AutoRetainSurfaceDeps,
): AutoRetainController {
  const { bb, store, registry, readSettings } = deps;

  let disposed = false;
  let workerRunning = false;
  let inFlightCount = 0;
  let lastTickAt: string | null = null;
  let nextWakeAt: string | null = null;
  let wakeResolve: (() => void) | null = null;

  const activeThreadFlushes = new Map<string, Promise<FlushThreadRetainResult>>();
  const inFlightThreadBankPairs = new Set<string>();
  const projectNameCache = new Map<string, CacheEntry<string | null>>();
  const hostInfoCache = new Map<string, CacheEntry<{ name: string | null; os: string | null }>>();
  const threadClientByThread = new Map<
    string,
    { label: string; kind: string | null; reportedAt: number }
  >();

  function reportThreadClient(
    threadId: string,
    clientLabel: string,
    clientKind?: string,
  ): void {
    const trimmedThread = threadId.trim();
    const trimmedLabel = clientLabel.trim();
    if (!trimmedThread || !trimmedLabel) return;
    threadClientByThread.delete(trimmedThread);
    threadClientByThread.set(trimmedThread, {
      label: trimmedLabel,
      kind: clientKind?.trim() || null,
      reportedAt: Date.now(),
    });
    if (threadClientByThread.size > MAX_TRACKED_THREAD_CLIENTS) {
      const oldest = threadClientByThread.keys().next().value;
      if (oldest !== undefined) threadClientByThread.delete(oldest);
    }
  }

  /**
   * Resolve which BB client device the user is talking from:
   * 1. Explicit per-thread client reported by the mounted BB client UI (`reportThreadClient`).
   * 2. Fallback: query `bb.sdk.experimental_access.listCredentials()` for the most recently
   *    active signed-in device within the last 5 minutes (covers CLI/mobile/background sends).
   */
  async function resolveClientDevice(
    threadId: string,
  ): Promise<{ device: string | null; label: string | null }> {
    const reported = threadClientByThread.get(threadId);
    if (reported && Date.now() - reported.reportedAt <= REPORTED_CLIENT_TTL_MS) {
      const device = extractClientDeviceName(reported.label) || reported.label;
      return { device, label: reported.label };
    }
    try {
      const res = await bb.sdk.experimental_access.listCredentials();
      const now = Date.now();
      const recent = (res?.credentials ?? [])
        .filter(
          (cred) =>
            typeof cred.lastUsedAt === "number" &&
            now - cred.lastUsedAt <= ACCESS_FALLBACK_WINDOW_MS &&
            typeof cred.label === "string" &&
            cred.label.trim() !== "",
        )
        .sort((a, b) => b.lastUsedAt - a.lastUsedAt)[0];
      if (recent) {
        const device = extractClientDeviceName(recent.label) || recent.label.trim();
        return { device, label: recent.label.trim() };
      }
    } catch {
      // Access API unavailable or unstubbed — leave client unset cleanly.
    }
    return { device: null, label: null };
  }

  function wakeWorker(): void {
    const fn = wakeResolve;
    wakeResolve = null;
    if (fn) fn();
  }

  function sleepUntilWake(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted || disposed) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        if (wakeResolve === done) wakeResolve = null;
        resolve();
      };
      const timer = setTimeout(done, Math.max(50, ms));
      wakeResolve = done;
      signal.addEventListener("abort", done, { once: true });
    });
  }

  function tryResolveBankTarget(bankRef: string) {
    try {
      return registry.resolveBankTarget(bankRef);
    } catch {
      return null;
    }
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

  async function resolveProjectName(projectId: string | null): Promise<string | null> {
    if (!projectId) return null;
    const cached = projectNameCache.get(projectId);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    try {
      const project = await bb.sdk.projects.get({ projectId });
      const name = project?.name?.trim() || null;
      projectNameCache.set(projectId, {
        value: name,
        expiresAt: Date.now() + METADATA_CACHE_TTL_MS,
      });
      return name;
    } catch {
      return null;
    }
  }

  async function resolveHostInfo(
    hostId: string | null,
  ): Promise<{ name: string | null; os: string | null }> {
    if (!hostId) return { name: null, os: null };
    const cached = hostInfoCache.get(hostId);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    try {
      const host = await bb.sdk.hosts.get({ hostId });
      const info = {
        name: host?.name?.trim() || null,
        os: host?.os?.id?.trim() || host?.os?.family?.trim() || null,
      };
      hostInfoCache.set(hostId, {
        value: info,
        expiresAt: Date.now() + METADATA_CACHE_TTL_MS,
      });
      return info;
    } catch {
      return { name: null, os: null };
    }
  }

  async function resolveRuntimeTagContext(thread: {
    id: string;
    projectId: string;
    providerId: string;
    environmentId: string | null;
  }): Promise<{ context: RetainTagContext; clientLabel: string | null }> {
    const projectName = await resolveProjectName(thread.projectId);
    let branch: string | null = null;
    let workspace: string | null = null;
    let hostId: string | null = null;

    if (thread.environmentId) {
      try {
        const env = await bb.sdk.environments.get({
          environmentId: thread.environmentId,
        });
        branch = env?.branchName?.trim() || null;
        workspace = env?.path?.trim() || null;
        hostId = env?.hostId?.trim() || null;
      } catch {
        // Environment may have been torn down; fall back gracefully.
      }
    }

    const [host, clientInfo] = await Promise.all([
      resolveHostInfo(hostId),
      resolveClientDevice(thread.id),
    ]);
    return {
      context: {
        provider: thread.providerId || null,
        machine: host.name,
        client: clientInfo.device,
        os: host.os,
        project: projectName,
        branch,
        workspace,
        thread: thread.id,
      },
      clientLabel: clientInfo.label,
    };
  }

  async function readEventsSinceCursor(
    threadId: string,
    afterSeq: number,
  ): Promise<ExtractableEventRow[]> {
    const rows: ExtractableEventRow[] = [];
    let cursorSeq = afterSeq;

    for (let page = 0; page < MAX_EVENT_PAGES; page += 1) {
      const batch = await bb.sdk.threads.events.list({
        threadId,
        ...(cursorSeq > 0 ? { afterSeq: cursorSeq } : {}),
        order: "asc",
        limit: EVENT_PAGE_LIMIT,
      });
      if (!Array.isArray(batch) || batch.length === 0) break;

      for (const row of batch) {
        rows.push({
          seq: row.seq,
          type: row.type,
          createdAt: row.createdAt,
          scope: row.scope,
          data: row.data as unknown as Record<string, unknown>,
        });
      }

      const lastInBatch = batch[batch.length - 1]!.seq;
      if (lastInBatch <= cursorSeq || batch.length < EVENT_PAGE_LIMIT) {
        break;
      }
      cursorSeq = lastInBatch;
    }

    return rows;
  }

  async function runThreadFlush(
    threadId: string,
    opts?: { fallbackAssistantText?: string | null; force?: boolean },
  ): Promise<FlushThreadRetainResult> {
    if (disposed) {
      return { enqueued: 0, blocked: false, reason: "Plugin disposed" };
    }

    const thread = await bb.sdk.threads.get({ threadId }).catch(() => null);
    if (!thread) {
      return { enqueued: 0, blocked: false, reason: "Thread not found" };
    }

    const disabledProviders = new Set(store.getDisabledProviders());
    if (!opts?.force && thread.providerId && disabledProviders.has(thread.providerId)) {
      return { enqueued: 0, blocked: false, reason: "Provider disabled in Settings" };
    }

    const defaults = await buildDefaults();
    let rawMetadata: unknown = {};
    try {
      rawMetadata = await bb.sdk.threads.getPluginMetadata({ threadId });
    } catch {
      rawMetadata = {};
    }
    const hostId = await resolveHostIdForEnvironment(bb, thread.environmentId);
    const overrides = parseThreadOverrides(rawMetadata);
    const resolved = resolveThreadConfig(defaults, overrides, {
      routingRules: store.getRoutingRules(),
      target: {
        projectId: thread.projectId ?? null,
        hostId,
        providerId: thread.providerId ?? null,
      },
    });

    if (!opts?.force && (!resolved.enabled || !resolved.autoRetain)) {
      return { enqueued: 0, blocked: false, reason: "Auto-retain disabled for thread" };
    }

    const disabledBanks = new Set(store.getDisabledBanks());
    const validTargets = resolved.retainBanks.filter(
      (bankRef) => !disabledBanks.has(bankRef) && tryResolveBankTarget(bankRef) !== null,
    );
    if (validTargets.length === 0) {
      return { enqueued: 0, blocked: false, reason: "No enabled retain banks configured" };
    }

    const retainConfig = store.getAutoRetainConfig();
    const cursor = store.getThreadRetainCursor(threadId);
    const afterSeq = cursor?.lastSeq ?? 0;

    // Resolve immutable lineage: once locked at first retain, sidebar re-parenting never churns Hindsight tags.
    const isFork = thread.originKind === "fork";
    const resolvedSourceThreadId =
      cursor?.sourceThreadId ?? (isFork ? (thread.sourceThreadId ?? null) : null);
    const resolvedParentThreadId = cursor?.lineageLocked
      ? cursor.initialParentThreadId
      : (cursor?.initialParentThreadId ?? thread.parentThreadId ?? null);

    let events = await readEventsSinceCursor(threadId, afterSeq);
    // Belt-and-suspenders fork guard: if a fork's cursor wasn't seeded at creation and BB
    // copied pre-fork parent events into the fork, skip events older than the fork's createdAt.
    if (cursor === null && isFork && typeof thread.createdAt === "number" && events.length > 0) {
      const forkCutoff = thread.createdAt - 1000;
      const postForkEvents = events.filter(
        (ev) => typeof ev.createdAt !== "number" || ev.createdAt >= forkCutoff,
      );
      if (postForkEvents.length < events.length) {
        const skippedMaxSeq = events
          .filter((ev) => typeof ev.createdAt === "number" && ev.createdAt < forkCutoff)
          .reduce((max, ev) => Math.max(max, ev.seq), 0);
        if (skippedMaxSeq > 0) {
          store.setThreadRetainCursor(threadId, skippedMaxSeq, null, {
            initialParentThreadId: resolvedParentThreadId,
            sourceThreadId: resolvedSourceThreadId,
          });
        }
        events = postForkEvents;
      }
    }

    const extracted = extractTurnFromEvents(events, {
      includeToolCalls: retainConfig.toolCalls.enabled,
      maxToolArgChars: retainConfig.toolCalls.enabled ? retainConfig.toolCalls.maxArgChars : 180,
      maxContentChars: retainConfig.maxContentChars,
      fallbackAssistantText: opts?.fallbackAssistantText,
    });

    if (!extracted) {
      // Advance cursor past control-only events so we don't rescan them repeatedly.
      if (events.length > 0) {
        const maxSeq = events[events.length - 1]!.seq;
        if (maxSeq > afterSeq) {
          store.setThreadRetainCursor(threadId, maxSeq, cursor?.lastTurnKey ?? null, {
            initialParentThreadId: resolvedParentThreadId,
            sourceThreadId: resolvedSourceThreadId,
          });
        }
      }
      return { enqueued: 0, blocked: false, reason: "No new turn messages to retain" };
    }

    const guard = applySecretGuard(extracted.content, retainConfig.secretGuard);
    const { context: tagContext } = await resolveRuntimeTagContext({
      id: thread.id,
      projectId: thread.projectId,
      providerId: thread.providerId,
      environmentId: thread.environmentId,
    });
    const renderedTags = renderRetainTags(retainConfig.tagTemplates, tagContext);
    // Attach immutable fork/child lineage tags (never mutated if thread is later re-parented in sidebar).
    const finalTags = [...renderedTags];
    if (resolvedSourceThreadId && resolvedSourceThreadId !== thread.id) {
      const forkTag = `forked_from:${resolvedSourceThreadId}`;
      if (!finalTags.includes(forkTag)) finalTags.push(forkTag);
    }
    if (
      resolvedParentThreadId &&
      resolvedParentThreadId !== thread.id &&
      resolvedParentThreadId !== resolvedSourceThreadId
    ) {
      const parentTag = `parent:${resolvedParentThreadId}`;
      if (!finalTags.includes(parentTag)) finalTags.push(parentTag);
    }

    // Keep document metadata strictly session-stable (omit volatile fields like
    // turn_key, retained_at, thread_title, or active client device so `update_mode: "append"`
    // never rewrites metadata on prior memories; client still goes in configurable tags).
    const metadata: Record<string, string> = {
      source: retainConfig.retainSource,
      thread_id: thread.id,
    };
    if (tagContext.provider) metadata.agent = tagContext.provider;
    if (tagContext.machine) metadata.machine = tagContext.machine;
    if (tagContext.os) metadata.os = tagContext.os;
    if (tagContext.project) metadata.project = tagContext.project;
    if (tagContext.branch) metadata.branch = tagContext.branch;
    if (resolvedSourceThreadId) metadata.forked_from = resolvedSourceThreadId;
    if (resolvedParentThreadId && resolvedParentThreadId !== thread.id) {
      metadata.parent_thread_id = resolvedParentThreadId;
    }

    const threadTitle = thread.title ?? thread.titleFallback ?? null;
    let enqueuedCount = 0;

    for (const bankRef of validTargets) {
      const operationId = buildRetainOperationId(threadId, extracted.turnKey, bankRef);
      const { inserted } = store.enqueueRetainItem({
        operationId,
        threadId,
        threadTitle,
        turnKey: extracted.turnKey,
        bankRef,
        updateMode: "append",
        status: guard.blocked ? "blocked" : "pending",
        maxAttempts: retainConfig.maxRetries,
        lastError: guard.blocked
          ? `Blocked by Secret Guard (${guard.kinds.join(", ") || "secret detected"})`
          : null,
        tags: finalTags,
        metadata,
        // Always persist the scanned/redacted JSON payload so raw secrets never sit in SQLite.
        content: guard.text,
        redactionCount: guard.redactionCount,
        redactedKinds: guard.kinds,
        toolCallCount: extracted.toolLines.length,
        createdAt: extracted.timestamp,
      });
      if (inserted) enqueuedCount += 1;
    }

    store.setThreadRetainCursor(threadId, extracted.lastSeq, extracted.turnKey, {
      initialParentThreadId: resolvedParentThreadId,
      sourceThreadId: resolvedSourceThreadId,
      lockLineage: true,
    });

    if (enqueuedCount > 0) {
      bb.realtime.publish(REALTIME_CHANNELS.RETAIN_OUTBOX_UPDATED, {
        reason: guard.blocked ? "blocked" : "enqueued",
        threadId,
        count: enqueuedCount,
      });
      if (!guard.blocked) {
        wakeWorker();
      }
    }

    return {
      enqueued: enqueuedCount,
      blocked: guard.blocked,
      reason: guard.blocked
        ? `Blocked by Secret Guard (${guard.kinds.join(", ")})`
        : enqueuedCount === 0
          ? "Turn already queued"
          : null,
    };
  }

  async function resyncThread(threadId: string): Promise<FlushThreadRetainResult> {
    if (disposed) {
      return { enqueued: 0, blocked: false, reason: "Plugin disposed" };
    }
    const thread = await bb.sdk.threads.get({ threadId }).catch(() => null);
    if (!thread) {
      return { enqueued: 0, blocked: false, reason: "Thread not found" };
    }

    const defaults = await buildDefaults();
    let rawMetadata: unknown = {};
    try {
      rawMetadata = await bb.sdk.threads.getPluginMetadata({ threadId });
    } catch {
      rawMetadata = {};
    }
    const hostId = await resolveHostIdForEnvironment(bb, thread.environmentId);
    const resolved = resolveThreadConfig(defaults, parseThreadOverrides(rawMetadata), {
      routingRules: store.getRoutingRules(),
      target: {
        projectId: thread.projectId ?? null,
        hostId,
        providerId: thread.providerId ?? null,
      },
    });
    const disabledBanks = new Set(store.getDisabledBanks());
    const validTargets = resolved.retainBanks.filter(
      (bankRef) => !disabledBanks.has(bankRef) && tryResolveBankTarget(bankRef) !== null,
    );
    if (validTargets.length === 0) {
      return { enqueued: 0, blocked: false, reason: "No enabled retain banks configured" };
    }

    const retainConfig = store.getAutoRetainConfig();
    const cursor = store.getThreadRetainCursor(threadId);
    const isFork = thread.originKind === "fork";
    const resolvedSourceThreadId =
      cursor?.sourceThreadId ?? (isFork ? (thread.sourceThreadId ?? null) : null);
    const resolvedParentThreadId = cursor?.lineageLocked
      ? cursor.initialParentThreadId
      : (cursor?.initialParentThreadId ?? thread.parentThreadId ?? null);

    let events = await readEventsSinceCursor(threadId, 0);
    if (isFork && typeof thread.createdAt === "number") {
      const forkCutoff = thread.createdAt - 1000;
      events = events.filter(
        (ev) => typeof ev.createdAt !== "number" || ev.createdAt >= forkCutoff,
      );
    }

    const full = extractFullThreadTranscript(events, {
      includeToolCalls: retainConfig.toolCalls.enabled,
      maxToolArgChars: retainConfig.toolCalls.enabled ? retainConfig.toolCalls.maxArgChars : 180,
      maxContentChars: retainConfig.maxContentChars,
    });
    if (!full) {
      return { enqueued: 0, blocked: false, reason: "No thread turns found to re-sync" };
    }

    const guard = applySecretGuard(full.content, retainConfig.secretGuard);
    const { context: tagContext } = await resolveRuntimeTagContext({
      id: thread.id,
      projectId: thread.projectId,
      providerId: thread.providerId,
      environmentId: thread.environmentId,
    });
    const finalTags = [...renderRetainTags(retainConfig.tagTemplates, tagContext)];
    if (resolvedSourceThreadId && resolvedSourceThreadId !== thread.id) {
      const forkTag = `forked_from:${resolvedSourceThreadId}`;
      if (!finalTags.includes(forkTag)) finalTags.push(forkTag);
    }
    if (
      resolvedParentThreadId &&
      resolvedParentThreadId !== thread.id &&
      resolvedParentThreadId !== resolvedSourceThreadId
    ) {
      const parentTag = `parent:${resolvedParentThreadId}`;
      if (!finalTags.includes(parentTag)) finalTags.push(parentTag);
    }

    const metadata: Record<string, string> = {
      source: retainConfig.retainSource,
      thread_id: thread.id,
    };
    if (tagContext.provider) metadata.agent = tagContext.provider;
    if (tagContext.machine) metadata.machine = tagContext.machine;
    if (tagContext.os) metadata.os = tagContext.os;
    if (tagContext.project) metadata.project = tagContext.project;
    if (tagContext.branch) metadata.branch = tagContext.branch;
    if (resolvedSourceThreadId) metadata.forked_from = resolvedSourceThreadId;
    if (resolvedParentThreadId && resolvedParentThreadId !== thread.id) {
      metadata.parent_thread_id = resolvedParentThreadId;
    }

    const turnKey = `resync:${Date.now()}`;
    const threadTitle = thread.title ?? thread.titleFallback ?? null;
    let enqueuedCount = 0;

    for (const bankRef of validTargets) {
      const operationId = buildRetainOperationId(threadId, turnKey, bankRef);
      const { inserted } = store.enqueueRetainItem({
        operationId,
        threadId,
        threadTitle,
        turnKey,
        bankRef,
        updateMode: "replace",
        status: guard.blocked ? "blocked" : "pending",
        maxAttempts: retainConfig.maxRetries,
        lastError: guard.blocked
          ? `Blocked by Secret Guard (${guard.kinds.join(", ") || "secret detected"})`
          : null,
        tags: finalTags,
        metadata,
        content: guard.text,
        redactionCount: guard.redactionCount,
        redactedKinds: guard.kinds,
        toolCallCount: full.toolCallCount,
        createdAt: full.timestamp,
      });
      if (inserted) enqueuedCount += 1;
    }

    store.setThreadRetainCursor(threadId, full.lastSeq, turnKey, {
      initialParentThreadId: resolvedParentThreadId,
      sourceThreadId: resolvedSourceThreadId,
      lockLineage: true,
    });

    if (enqueuedCount > 0) {
      bb.realtime.publish(REALTIME_CHANNELS.RETAIN_OUTBOX_UPDATED, {
        reason: guard.blocked ? "blocked" : "enqueued",
        threadId,
        count: enqueuedCount,
      });
      if (!guard.blocked) wakeWorker();
    }

    return {
      enqueued: enqueuedCount,
      blocked: guard.blocked,
      reason: guard.blocked
        ? `Blocked by Secret Guard (${guard.kinds.join(", ")})`
        : null,
    };
  }

  function flushThread(
    threadId: string,
    opts?: { fallbackAssistantText?: string | null; force?: boolean },
  ): Promise<FlushThreadRetainResult> {
    const existing = activeThreadFlushes.get(threadId);
    if (existing) return existing;

    const run = runThreadFlush(threadId, opts)
      .catch((err): FlushThreadRetainResult => {
        const msg = err instanceof Error ? err.message : String(err);
        bb.log.warn(`Auto-retain capture failed for ${threadId}: ${msg}`);
        return { enqueued: 0, blocked: false, reason: msg };
      })
      .finally(() => {
        if (activeThreadFlushes.get(threadId) === run) {
          activeThreadFlushes.delete(threadId);
        }
      });

    activeThreadFlushes.set(threadId, run);
    return run;
  }

  async function deliverOutboxItem(
    item: RetainOutboxItem,
    signal: AbortSignal,
  ): Promise<void> {
    const pairKey = `${item.threadId}\0${item.bankRef}`;
    if (inFlightThreadBankPairs.has(pairKey)) return;

    const target = tryResolveBankTarget(item.bankRef);
    if (!target) {
      store.markRetainFailure(item.id, {
        error: `Target server/bank "${item.bankRef}" is no longer configured.`,
        permanent: true,
        nextRetryAt: null,
      });
      bb.realtime.publish(REALTIME_CHANNELS.RETAIN_OUTBOX_UPDATED, {
        reason: "failed",
        id: item.id,
        threadId: item.threadId,
      });
      return;
    }

    inFlightThreadBankPairs.add(pairKey);
    inFlightCount += 1;
    try {
      const client = registry.getClientForServer(target.server);
      const threadDocumentId = buildThreadDocumentId(item.threadId);
      const contextParts = [
        item.metadata.project ? `project:${item.metadata.project}` : null,
        item.metadata.agent ? `agent:${item.metadata.agent}` : null,
        item.threadTitle ? item.threadTitle : null,
      ].filter((v): v is string => Boolean(v));
      const context = withRelayedContentNote(
        contextParts.length > 0
          ? `BB conversation (${contextParts.join(" · ")})`
          : "BB conversation between Agent and User",
      );

      // Ensure operation_id is always a valid UUID (upgrades any legacy pre-UUID outbox rows on retry).
      const effectiveOperationId = isValidUuid(item.operationId)
        ? item.operationId
        : buildRetainOperationId(item.threadId, item.turnKey, item.bankRef);

      let res;
      try {
        res = await client.retain(target.bankId, {
          items: [
            {
              content: item.content,
              context,
              timestamp: item.createdAt,
              documentId: threadDocumentId,
              updateMode: item.updateMode,
              tags: item.tags.length > 0 ? item.tags : undefined,
              metadata: item.metadata,
            },
          ],
          async: true,
          operationId: effectiveOperationId,
          signal,
        });
      } catch (err) {
        // Safeguard: if a bank explicitly disabled `store_document_text`,
        // Hindsight accepts Turn 1 and rejects Turn 2+ appends with HTTP 400.
        // Fall back to a unique per-turn document ID without `update_mode` so turns aren't lost.
        if (item.updateMode !== "append" || !isAppendWithoutDocumentTextError(err)) {
          throw err;
        }
        bb.log.warn(
          `Bank ${item.bankRef} rejected update_mode="append" (store_document_text disabled); falling back to per-turn document for ${item.threadId}`,
        );
        res = await client.retain(target.bankId, {
          items: [
            {
              content: item.content,
              context,
              timestamp: item.createdAt,
              documentId: buildRetainDocumentId(item.threadId, item.turnKey),
              tags: item.tags.length > 0 ? item.tags : undefined,
              metadata: item.metadata,
            },
          ],
          async: true,
          operationId: effectiveOperationId,
          signal,
        });
      }

      store.markRetainSent(item.id, res.operationId);
      bb.realtime.publish(REALTIME_CHANNELS.RETAIN_OUTBOX_UPDATED, {
        reason: "sent",
        id: item.id,
        threadId: item.threadId,
      });
    } catch (err) {
      if (signal.aborted || disposed) return;
      const msg = err instanceof Error ? err.message : String(err);
      const permanent = isPermanentHttpError(err);
      const nextRetryAt = permanent ? null : computeNextRetryIso(item.delivery.attempts + 1);
      store.markRetainFailure(item.id, {
        error: msg,
        permanent,
        nextRetryAt,
      });
      bb.realtime.publish(REALTIME_CHANNELS.RETAIN_OUTBOX_UPDATED, {
        reason: permanent ? "failed" : "retrying",
        id: item.id,
        threadId: item.threadId,
      });
      bb.log.warn(
        `Hindsight auto-retain delivery failed for ${item.bankRef} (attempt ${item.delivery.attempts + 1}/${item.delivery.maxAttempts}): ${msg}`,
      );
    } finally {
      inFlightThreadBankPairs.delete(pairKey);
      inFlightCount = Math.max(0, inFlightCount - 1);
    }
  }

  // On fork creation, immediately seed the fork's retain cursor past any copied pre-fork
  // parent events and record its immutable `sourceThreadId` / `initialParentThreadId`.
  bb.events.on("thread.created", async ({ thread }) => {
    if (thread.originKind !== "fork" && !thread.parentThreadId) return;
    try {
      let seedSeq = 0;
      if (thread.originKind === "fork") {
        const initialEvents = await readEventsSinceCursor(thread.id, 0);
        if (initialEvents.length > 0) {
          seedSeq = initialEvents[initialEvents.length - 1]!.seq;
        }
      }
      store.setThreadRetainCursor(thread.id, seedSeq, null, {
        initialParentThreadId: thread.parentThreadId ?? null,
        sourceThreadId: thread.originKind === "fork" ? (thread.sourceThreadId ?? null) : null,
      });
    } catch {
      // Non-fatal: belt-and-suspenders fork cutoff also runs in runThreadFlush.
    }
  });

  // Event triggers: thread.idle, thread.failed + optional flush on thread.archived / thread.deleted.
  bb.events.on("thread.idle", ({ thread, lastAssistantText }) => {
    void flushThread(thread.id, { fallbackAssistantText: lastAssistantText });
  });

  bb.events.on("thread.failed", ({ thread }) => {
    void flushThread(thread.id);
  });

  bb.events.on("thread.archived", ({ thread }) => {
    if (!store.getAutoRetainConfig().flushOnArchiveOrDelete) return;
    void flushThread(thread.id);
  });

  bb.events.on("thread.deleted", ({ thread }) => {
    if (!store.getAutoRetainConfig().flushOnArchiveOrDelete) return;
    void flushThread(thread.id);
  });

  // Durable SQLite outbox retry worker (`bb.background.service`).
  bb.background.service("retain-outbox-worker", {
    async start(signal) {
      workerRunning = true;
      try {
        while (!signal.aborted && !disposed) {
          lastTickAt = new Date().toISOString();
          const due = store.listDueRetainItems(lastTickAt, 8);
          for (const item of due) {
            if (signal.aborted || disposed) break;
            await deliverOutboxItem(item, signal);
          }

          if (signal.aborted || disposed) break;

          // If more items are immediately due (e.g. a large backlog), loop immediately.
          const moreDue = store.listDueRetainItems(new Date().toISOString(), 1);
          if (moreDue.length > 0) {
            nextWakeAt = new Date().toISOString();
            continue;
          }

          const upcomingIso = store.getNextRetainWakeAt();
          let sleepMs = IDLE_POLL_MS;
          if (upcomingIso) {
            const delta = Date.parse(upcomingIso) - Date.now();
            sleepMs = Number.isFinite(delta)
              ? Math.max(250, Math.min(IDLE_POLL_MS, delta))
              : IDLE_POLL_MS;
          }
          nextWakeAt = new Date(Date.now() + sleepMs).toISOString();
          await sleepUntilWake(sleepMs, signal);
        }
      } finally {
        workerRunning = false;
        nextWakeAt = null;
      }
    },
  });

  bb.onDispose(() => {
    disposed = true;
    wakeWorker();
  });

  return {
    wakeWorker,
    getWorkerStatus(): RetainWorkerStatus {
      return {
        running: workerRunning,
        inFlight: inFlightCount,
        lastTickAt,
        nextWakeAt,
      };
    },
    reportThreadClient,
    flushThread,
    resyncThread,
  };
}
