import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { HindsightClientError } from "../core/client.js";
import { getMentionSourceDescriptors } from "../core/mentions.js";
import {
  buildMetadataUpdate,
  parseThreadOverrides,
  resolveHostIdForEnvironment,
  resolveThreadConfig,
  THREAD_METADATA_KEYS,
} from "../core/routing.js";
import type { AutoRetainController } from "./auto-retain.js";
import type { ServerSecretStore } from "../core/secrets.js";
import type { ServerRegistry } from "../core/servers.js";
import type { HindsightStore, StoredServer } from "../core/store.js";
import { rpcContract } from "../shared/rpc.js";
import {
  parseServerEndpointUrl,
  REALTIME_CHANNELS,
  type ConnectionStatus,
  type GlobalDefaults,
  type HindsightBudget,
  type HostSummary,
  type NewThreadConfigResponse,
  type ProjectSummary,
  type ProviderInfoSummary,
  type ThreadConfigResponse,
  type ThreadHindsightOverrides,
  type ThreadOverridesPatch,
} from "../shared/types.js";

/**
 * Backend RPC surface backing Settings (multi-server management, default banks,
 * providers, mention filters) and the Composer Hindsight popup (thread & new-thread).
 */

export interface RuntimeSettingsSnapshot {
  timeoutMs: number;
  autoRecall: boolean;
  autoRetain: boolean;
  recallBudget: HindsightBudget;
  reflectBudget: HindsightBudget;
}

export interface RpcSurfaceDeps {
  bb: BbPluginApi;
  store: HindsightStore;
  secrets: ServerSecretStore;
  registry: ServerRegistry;
  readSettings: () => Promise<RuntimeSettingsSnapshot>;
  autoRetain: AutoRetainController;
}

export function registerRpcSurface({
  bb,
  store,
  secrets,
  registry,
  readSettings,
  autoRetain,
}: RpcSurfaceDeps): void {
  async function readDefaults(): Promise<GlobalDefaults> {
    const [settings, defaultBanks] = await Promise.all([
      readSettings(),
      Promise.resolve(store.getDefaultBanks()),
    ]);
    const defaultServer = store.getDefaultServer();
    return {
      hasConfiguredServer: defaultServer !== null,
      defaultServerId: defaultServer?.id ?? null,
      timeoutMs: settings.timeoutMs,
      autoRecall: settings.autoRecall,
      autoRetain: settings.autoRetain,
      recallBudget: settings.recallBudget,
      reflectBudget: settings.reflectBudget,
      defaultRecallBanks: defaultBanks.recallBanks,
      defaultRetainBanks: defaultBanks.retainBanks,
      serverSyncIntervalMinutes: store.getServerSyncIntervalMinutes(),
    };
  }

  function applyPatchToOverrides(
    current: ThreadHindsightOverrides,
    patch: ThreadOverridesPatch,
    defaultServerId: string | null,
  ): ThreadHindsightOverrides {
    const next: ThreadHindsightOverrides = { ...current };
    const { set, remove } = buildMetadataUpdate(patch, defaultServerId);
    for (const key of remove) {
      delete next[key as keyof ThreadHindsightOverrides];
    }
    if (typeof set.enabled === "boolean") next.enabled = set.enabled;
    if (typeof set.autoRecall === "boolean") next.autoRecall = set.autoRecall;
    if (typeof set.autoRetain === "boolean") next.autoRetain = set.autoRetain;
    if (typeof set.firstTurnWait === "boolean") next.firstTurnWait = set.firstTurnWait;
    if (Array.isArray(set.recallBanks)) next.recallBanks = set.recallBanks as string[];
    if (Array.isArray(set.retainBanks)) next.retainBanks = set.retainBanks as string[];
    return next;
  }

  async function fetchServerBanks(
    server: StoredServer,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const checkedAt = new Date().toISOString();
    try {
      const client = registry.getClientForServer(server);

      if (server.pinnedBankId) {
        // Single-bank-scoped URL or bank-scoped API key: probe the bank
        // directly via `/stats` & `/profile` rather than listing all banks.
        const [health, inspected] = await Promise.all([
          client.health(signal).catch(() => null),
          client.inspectBank(server.pinnedBankId, signal),
        ]);

        store.replaceServerBanks(server.id, [inspected.bank], checkedAt);
        const connection: ConnectionStatus = {
          status: "connected",
          checkedAt,
          latencyMs: health?.latencyMs ?? inspected.latencyMs,
          database: health?.database ?? null,
          bankCount: 1,
        };
        store.setServerConnection(server.id, connection);
        bb.log.info(
          `Verified single-bank Hindsight server "${server.name}" (${server.id}) → bank "${inspected.bank.bankId}"`,
        );
        return true;
      }

      const [health, banks] = await Promise.all([
        client.health(signal).catch(() => null),
        client.listBanks(signal),
      ]);

      store.replaceServerBanks(server.id, banks, checkedAt);
      const connection: ConnectionStatus = {
        status: "connected",
        checkedAt,
        latencyMs: health?.latencyMs ?? 0,
        database: health?.database ?? null,
        bankCount: banks.length,
      };
      store.setServerConnection(server.id, connection);
      bb.log.info(
        `Fetched ${banks.length} Hindsight bank(s) from server "${server.name}" (${server.id})`,
      );
      return true;
    } catch (err) {
      let message =
        err instanceof HindsightClientError
          ? err.message
          : "Failed to fetch banks from Hindsight server.";
      if (
        !server.pinnedBankId &&
        err instanceof HindsightClientError &&
        (err.status === 403 || err.status === 404)
      ) {
        message +=
          " If this endpoint or key is scoped to one bank, set Pinned bank ID in Edit or paste the bank-scoped URL.";
      }
      const connection: ConnectionStatus = {
        status: "error",
        checkedAt,
        latencyMs: null,
        error: message,
      };
      store.setServerConnection(server.id, connection);
      bb.log.warn(`Hindsight bank fetch failed for "${server.id}": ${message}`);
      return false;
    }
  }

  async function buildNewThreadConfigResponse(
    projectId: string | null,
    explicitOverrides?: ThreadHindsightOverrides,
    signal?: AbortSignal,
  ): Promise<NewThreadConfigResponse> {
    const defaults = await readDefaults();
    const autoRecall = store.getAutoRecallConfig();
    const overrides = explicitOverrides ?? store.getPendingNewThreadOverrides(projectId);
    const routingRules = store.getRoutingRules();
    let providerId: string | null = null;
    let hostId: string | null = null;
    if (projectId && routingRules.length > 0) {
      const exec = await Promise.resolve()
        .then(() => bb.sdk.projects.newThreadExecution({ projectId, signal }))
        .catch(() => null);
      if (exec) {
        providerId = typeof exec.providerId === "string" ? exec.providerId : null;
        if ("hostId" in exec && typeof (exec as { hostId?: unknown }).hostId === "string") {
          hostId = (exec as { hostId: string }).hostId;
        }
      }
    }
    const resolved = resolveThreadConfig(defaults, overrides, {
      isChildThread: false,
      applyFirstTurnWaitToChildThreads: autoRecall.applyFirstTurnWaitToChildThreads,
      routingRules,
      target: {
        projectId,
        hostId,
        providerId,
      },
    });
    return {
      projectId,
      resolved,
      overrides,
      defaults,
      autoRecall,
      servers: registry.listServerSummaries(),
      banks: store.getBanks(),
      recallNextTurn: store.hasPendingNewThreadOneShotRecall(projectId),
    };
  }

  async function buildThreadConfigResponse(
    threadId: string,
    rawMetadata?: unknown,
    signal?: AbortSignal,
  ): Promise<ThreadConfigResponse> {
    const [defaults, metadata, thread] = await Promise.all([
      readDefaults(),
      rawMetadata !== undefined
        ? Promise.resolve(rawMetadata)
        : bb.sdk.threads.getPluginMetadata({ threadId, signal }),
      Promise.resolve()
        .then(() => bb.sdk.threads.get({ threadId, signal }))
        .catch(() => null),
    ]);
    const hostId = await resolveHostIdForEnvironment(bb, thread?.environmentId, signal);
    const autoRecall = store.getAutoRecallConfig();
    const isPendingFirstTurn = thread?.status === "pending";
    const isChildThread = Boolean(thread?.parentThreadId);
    const overrides = parseThreadOverrides(metadata);
    const resolved = resolveThreadConfig(defaults, overrides, {
      isChildThread,
      applyFirstTurnWaitToChildThreads: autoRecall.applyFirstTurnWaitToChildThreads,
      routingRules: store.getRoutingRules(),
      target: {
        projectId: thread?.projectId ?? null,
        hostId,
        providerId: thread?.providerId ?? null,
      },
    });
    return {
      threadId,
      isPendingFirstTurn,
      isChildThread,
      resolved,
      overrides,
      defaults,
      autoRecall,
      servers: registry.listServerSummaries(),
      banks: store.getBanks(),
      recallNextTurn: store.hasOneShotRecall(threadId),
    };
  }

  async function readProviders(signal?: AbortSignal): Promise<ProviderInfoSummary[]> {
    try {
      const list = await bb.sdk.providers.list({ signal });
      return list
        .map((p) => ({
          id: p.id,
          displayName: p.displayName || p.id,
          available: Boolean(p.available),
        }))
        .sort((a, b) => a.displayName.localeCompare(b.displayName));
    } catch {
      return [];
    }
  }

  async function readProjects(signal?: AbortSignal): Promise<ProjectSummary[]> {
    try {
      const list = await bb.sdk.projects.list({ signal });
      return list
        .map((p) => ({
          id: p.id,
          name: p.name || p.id,
          kind: p.kind === "personal" ? ("personal" as const) : ("standard" as const),
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return [];
    }
  }

  async function readHosts(signal?: AbortSignal): Promise<HostSummary[]> {
    try {
      const list = await bb.sdk.hosts.list({ signal });
      return list
        .map((h) => ({
          id: h.id,
          name: h.name || h.id,
          status:
            h.status === "disconnected" ? ("disconnected" as const) : ("connected" as const),
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return [];
    }
  }

  let syncWakeResolver: (() => void) | null = null;
  let syncRefreshInFlight = false;

  function wakeServerSync(): void {
    const resolve = syncWakeResolver;
    syncWakeResolver = null;
    resolve?.();
  }

  function waitForSyncWake(ms: number | null, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const done = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        signal.removeEventListener("abort", done);
        if (syncWakeResolver === done) syncWakeResolver = null;
        resolve();
      };
      syncWakeResolver = done;
      signal.addEventListener("abort", done, { once: true });
      if (ms !== null) {
        // Clamp to 1 hour max per timer tick to avoid 32-bit timer overflow.
        timer = setTimeout(done, Math.max(250, Math.min(ms, 60 * 60 * 1000)));
      }
    });
  }

  bb.background.service("server-bank-sync", {
    async start(signal) {
      while (!signal.aborted) {
        const intervalMinutes = store.getServerSyncIntervalMinutes();
        if (intervalMinutes <= 0) {
          // Manual-only mode: sleep until interval is changed or plugin stops.
          await waitForSyncWake(null, signal);
          continue;
        }

        const intervalMs = intervalMinutes * 60 * 1000;
        const servers = store.listServers();
        if (servers.length === 0) {
          await waitForSyncWake(intervalMs, signal);
          continue;
        }

        const now = Date.now();
        const dueServers: StoredServer[] = [];
        let nextDueAt = now + intervalMs;

        for (const server of servers) {
          const checkedMs =
            server.connection.status !== "unknown"
              ? Date.parse(server.connection.checkedAt)
              : Number.NaN;
          if (!Number.isFinite(checkedMs) || now - checkedMs >= intervalMs) {
            dueServers.push(server);
          } else {
            const dueAt = checkedMs + intervalMs;
            if (dueAt < nextDueAt) nextDueAt = dueAt;
          }
        }

        if (dueServers.length > 0 && !syncRefreshInFlight) {
          syncRefreshInFlight = true;
          try {
            await Promise.all(
              dueServers.map((server) => fetchServerBanks(server, signal)),
            );
            if (!signal.aborted) {
              bb.realtime.publish(REALTIME_CHANNELS.STATE_UPDATED, {
                reason: "scheduled-server-sync",
              });
            }
          } catch (err) {
            if (!signal.aborted) {
              const msg = err instanceof Error ? err.message : String(err);
              bb.log.warn(`Scheduled server/bank sync error: ${msg}`);
            }
          } finally {
            syncRefreshInFlight = false;
          }
          // Re-evaluate immediately so newly updated checkedAt sets the exact sleep window.
          continue;
        }

        const waitMs = Math.max(1000, nextDueAt - Date.now());
        await waitForSyncWake(waitMs, signal);
      }
    },
  });

  bb.rpc.register(rpcContract, {
    async getState(_input, context) {
      const [defaults, providers, projects, hosts] = await Promise.all([
        readDefaults(),
        readProviders(context.experimental_signal),
        readProjects(context.experimental_signal),
        readHosts(context.experimental_signal),
      ]);
      return {
        defaults,
        servers: registry.listServerSummaries(),
        banks: store.getBanks(undefined, { includeDisabled: true }),
        providers,
        projects,
        hosts,
        disabledProviders: store.getDisabledProviders(),
        routingRules: store.getRoutingRules(),
        mentions: store.getMentionConfig(),
        mentionSources: getMentionSourceDescriptors(),
        autoRecall: store.getAutoRecallConfig(),
        autoRetain: store.getAutoRetainConfig(),
      };
    },

    async addServer(input, context) {
      const settings = await readSettings();
      if (input.id && store.getServer(input.id)) {
        throw new Error(`A Hindsight server with ID "${input.id}" already exists.`);
      }
      const parsedEndpoint = parseServerEndpointUrl(input.apiUrl);
      const resolvedPinnedBankId =
        input.pinnedBankId?.trim() || parsedEndpoint.scopedBankId || null;

      const created = store.upsertServer({
        id: input.id,
        name: input.name,
        apiUrl: parsedEndpoint.baseUrl,
        pinnedBankId: resolvedPinnedBankId,
        timeoutMs: input.timeoutMs ?? settings.timeoutMs,
        isDefault: input.isDefault,
        isPrivate: input.isPrivate ?? false,
      });
      if (input.apiKey !== undefined && input.apiKey.trim() !== "") {
        secrets.setApiKey(created.id, input.apiKey);
      }

      const fetchOk = await fetchServerBanks(created, context.experimental_signal);
      const defaults = await readDefaults();
      const servers = registry.listServerSummaries();
      const server = registry.getServerSummary(created.id)!;

      wakeServerSync();
      bb.realtime.publish(REALTIME_CHANNELS.STATE_UPDATED, {
        reason: "server-added",
        serverId: created.id,
      });

      return {
        server,
        servers,
        banks: store.getBanks(undefined, { includeDisabled: true }),
        defaults,
        fetchOk,
      };
    },

    async updateServer(input, context) {
      const existing = store.getServer(input.id);
      if (!existing) {
        throw new Error(`Hindsight server "${input.id}" not found.`);
      }

      const parsedEndpoint =
        input.apiUrl !== undefined
          ? parseServerEndpointUrl(input.apiUrl)
          : { baseUrl: existing.apiUrl, scopedBankId: null };

      const nextUrl = parsedEndpoint.baseUrl;
      const nextPinnedBankId =
        input.pinnedBankId !== undefined
          ? input.pinnedBankId?.trim() || parsedEndpoint.scopedBankId || null
          : parsedEndpoint.scopedBankId ?? existing.pinnedBankId;

      const connectionInputsChanged =
        nextUrl !== existing.apiUrl ||
        nextPinnedBankId !== existing.pinnedBankId ||
        input.clearApiKey === true ||
        (input.apiKey !== undefined && input.apiKey.trim() !== "");

      const updated = store.upsertServer({
        id: existing.id,
        name: input.name ?? existing.name,
        apiUrl: nextUrl,
        pinnedBankId: nextPinnedBankId,
        timeoutMs: input.timeoutMs ?? existing.timeoutMs,
        isDefault: input.isDefault ?? existing.isDefault,
        isPrivate: input.isPrivate ?? existing.isPrivate,
      });

      if (input.clearApiKey) {
        secrets.deleteApiKey(existing.id);
      } else if (input.apiKey !== undefined && input.apiKey.trim() !== "") {
        secrets.setApiKey(existing.id, input.apiKey);
      }

      let fetchOk: boolean | null = null;
      if (connectionInputsChanged) {
        fetchOk = await fetchServerBanks(updated, context.experimental_signal);
      }

      const defaults = await readDefaults();
      const servers = registry.listServerSummaries();
      const server = registry.getServerSummary(updated.id)!;

      bb.realtime.publish(REALTIME_CHANNELS.STATE_UPDATED, {
        reason: "server-updated",
        serverId: updated.id,
      });

      return {
        server,
        servers,
        banks: store.getBanks(undefined, { includeDisabled: true }),
        defaults,
        fetchOk,
      };
    },

    async deleteServer({ id }) {
      const result = store.deleteServer(id);
      if (result.deleted) {
        secrets.deleteApiKey(id);
      }
      const defaults = await readDefaults();
      const servers = registry.listServerSummaries();
      bb.realtime.publish(REALTIME_CHANNELS.STATE_UPDATED, {
        reason: "server-deleted",
        serverId: id,
      });
      return {
        servers,
        banks: store.getBanks(undefined, { includeDisabled: true }),
        defaults,
      };
    },

    async fetchBanks(input, context) {
      const requestedId = input?.serverId;
      const targets = requestedId
        ? (() => {
            const found = store.getServer(requestedId);
            if (!found) {
              throw new Error(`Hindsight server "${requestedId}" not found.`);
            }
            return [found];
          })()
        : store.listServers();

      if (targets.length === 0) {
        return {
          ok: false,
          servers: [],
          banks: [],
        };
      }

      const outcomes = await Promise.all(
        targets.map((server) => fetchServerBanks(server, context.experimental_signal)),
      );
      const ok = outcomes.every(Boolean);

      bb.realtime.publish(REALTIME_CHANNELS.STATE_UPDATED, {
        reason: ok ? "banks-fetched" : "fetch-error",
        ...(requestedId ? { serverId: requestedId } : {}),
      });

      return {
        ok,
        servers: registry.listServerSummaries(),
        banks: store.getBanks(undefined, { includeDisabled: true }),
      };
    },

    async setBankEnabled({ serverId, bankId, enabled }) {
      if (!store.getServer(serverId)) {
        throw new Error(`Hindsight server "${serverId}" not found.`);
      }
      store.setBankEnabled(serverId, bankId, enabled);
      const defaults = await readDefaults();
      const mentions = store.getMentionConfig();
      bb.realtime.publish(REALTIME_CHANNELS.STATE_UPDATED, {
        reason: "bank-visibility-updated",
        serverId,
        bankId,
        enabled,
      });
      return {
        banks: store.getBanks(undefined, { includeDisabled: true }),
        defaults,
        mentions,
      };
    },

    async setDefaultBanks(input) {
      store.setDefaultBanks(input);
      const defaults = await readDefaults();
      bb.realtime.publish(REALTIME_CHANNELS.STATE_UPDATED, { reason: "default-banks-updated" });
      return { defaults };
    },

    async setServerSyncInterval({ intervalMinutes }) {
      store.setServerSyncIntervalMinutes(intervalMinutes);
      wakeServerSync();
      const defaults = await readDefaults();
      bb.realtime.publish(REALTIME_CHANNELS.STATE_UPDATED, {
        reason: "server-sync-interval-updated",
      });
      return { defaults };
    },

    async setDisabledProviders({ disabledProviders }) {
      const saved = store.setDisabledProviders(disabledProviders);
      bb.realtime.publish(REALTIME_CHANNELS.STATE_UPDATED, {
        reason: "disabled-providers-updated",
      });
      return { disabledProviders: saved };
    },

    async setRoutingRules({ rules }) {
      const saved = store.setRoutingRules(rules);
      bb.realtime.publish(REALTIME_CHANNELS.STATE_UPDATED, {
        reason: "routing-rules-updated",
      });
      return { routingRules: saved };
    },

    async setMentionConfig(input) {
      const mentions = store.setMentionConfig(input);
      bb.realtime.publish(REALTIME_CHANNELS.STATE_UPDATED, {
        reason: "mention-config-updated",
      });
      return { mentions };
    },

    async getThreadConfig({ threadId }, context) {
      return buildThreadConfigResponse(threadId, undefined, context.experimental_signal);
    },

    async updateThreadOverrides({ threadId, patch }, context) {
      const defaultServerId = store.getDefaultServer()?.id ?? null;
      const { set, remove } = buildMetadataUpdate(patch, defaultServerId);
      let updatedMetadata: unknown;
      if (Object.keys(set).length > 0 || remove.length > 0) {
        updatedMetadata = await bb.sdk.threads.updatePluginMetadata({
          threadId,
          ...(Object.keys(set).length > 0 ? { set } : {}),
          ...(remove.length > 0 ? { remove } : {}),
          signal: context.experimental_signal,
        });
        bb.realtime.publish(REALTIME_CHANNELS.THREAD_CONFIG_UPDATED, { threadId });
      }
      return buildThreadConfigResponse(threadId, updatedMetadata, context.experimental_signal);
    },

    async resetThreadOverrides({ threadId }, context) {
      const updatedMetadata = await bb.sdk.threads.updatePluginMetadata({
        threadId,
        remove: [...THREAD_METADATA_KEYS],
        signal: context.experimental_signal,
      });
      bb.realtime.publish(REALTIME_CHANNELS.THREAD_CONFIG_UPDATED, { threadId });
      return buildThreadConfigResponse(threadId, updatedMetadata, context.experimental_signal);
    },

    async getNewThreadConfig({ projectId }) {
      return buildNewThreadConfigResponse(projectId);
    },

    async updateNewThreadOverrides({ projectId, patch }) {
      const defaultServerId = store.getDefaultServer()?.id ?? null;
      const current = store.getPendingNewThreadOverrides(projectId);
      const updated = store.setPendingNewThreadOverrides(
        projectId,
        applyPatchToOverrides(current, patch, defaultServerId),
      );
      bb.realtime.publish(REALTIME_CHANNELS.STATE_UPDATED, {
        reason: "new-thread-overrides-updated",
        projectId,
      });
      return buildNewThreadConfigResponse(projectId, updated);
    },

    async resetNewThreadOverrides({ projectId }) {
      store.clearPendingNewThreadOverrides(projectId);
      store.setPendingNewThreadOneShotRecall(projectId, false);
      bb.realtime.publish(REALTIME_CHANNELS.STATE_UPDATED, {
        reason: "new-thread-overrides-reset",
        projectId,
      });
      return buildNewThreadConfigResponse(projectId, {});
    },

    async stageChildThreadOverrides({ parentThreadId, patch }) {
      const defaultServerId = store.getDefaultServer()?.id ?? null;
      const current = store.getPendingChildThreadOverrides(parentThreadId);
      const overrides = store.setPendingChildThreadOverrides(
        parentThreadId,
        applyPatchToOverrides(current, patch, defaultServerId),
      );
      bb.realtime.publish(REALTIME_CHANNELS.THREAD_CONFIG_UPDATED, {
        threadId: parentThreadId,
      });
      return { parentThreadId, overrides };
    },

    async getChildThreadOverrides({ parentThreadId }) {
      return {
        parentThreadId,
        overrides: store.getPendingChildThreadOverrides(parentThreadId),
      };
    },

    async setAutoRecallConfig(input) {
      const autoRecall = store.setAutoRecallConfig(input);
      bb.realtime.publish(REALTIME_CHANNELS.STATE_UPDATED, {
        reason: "auto-recall-config-updated",
      });
      return { autoRecall };
    },

    async getThreadRecallLog({ threadId, limit }, context) {
      const configRes = await buildThreadConfigResponse(
        threadId,
        undefined,
        context.experimental_signal,
      );
      return {
        threadId,
        entries: store.listThreadRecallLog(threadId, limit ?? 30),
        retainEntries: store.listThreadRetainOutbox(threadId, limit ?? 30),
        servers: configRes.servers,
        resolved: configRes.resolved,
        autoRecall: store.getAutoRecallConfig(),
        autoRetain: store.getAutoRetainConfig(),
      };
    },

    async clearThreadRecallLog({ threadId }) {
      const cleared = store.clearThreadRecallLog(threadId);
      bb.realtime.publish(REALTIME_CHANNELS.RECALL_LOG_UPDATED, {
        threadId,
      });
      return { cleared };
    },

    async setAutoRetainConfig(input) {
      const autoRetainConfig = store.setAutoRetainConfig(input);
      bb.realtime.publish(REALTIME_CHANNELS.STATE_UPDATED, {
        reason: "auto-retain-config-updated",
      });
      return { autoRetain: autoRetainConfig };
    },

    async getOverviewStats(input) {
      const defaults = await readDefaults();
      return {
        defaults,
        servers: registry.listServerSummaries(),
        banks: store.getBanks(undefined, { includeDisabled: true }),
        autoRecall: store.getAutoRecallConfig(),
        autoRetain: store.getAutoRetainConfig(),
        outboxSummary: store.getRetainOutboxSummary(),
        outboxItems: store.listRetainOutbox({
          status: input?.status ?? "all",
          limit: input?.outboxLimit ?? 60,
        }),
        recallSummary: store.getGlobalRecallSummary(),
        recentRecalls: store.listRecentRecallLogs(input?.recallLimit ?? 25),
        worker: autoRetain.getWorkerStatus(),
      };
    },

    async getOutboxBadgeSummary() {
      return store.getRetainOutboxSummary();
    },

    async retryOutboxItem({ id }) {
      const item = store.retryRetainItem(id);
      const summary = store.getRetainOutboxSummary();
      bb.realtime.publish(REALTIME_CHANNELS.RETAIN_OUTBOX_UPDATED, {
        reason: "retry",
        id,
      });
      autoRetain.wakeWorker();
      return { item, summary };
    },

    async retryAllFailedOutbox() {
      const requeued = store.retryAllFailedRetain();
      const summary = store.getRetainOutboxSummary();
      if (requeued > 0) {
        bb.realtime.publish(REALTIME_CHANNELS.RETAIN_OUTBOX_UPDATED, {
          reason: "retry-all",
          requeued,
        });
        autoRetain.wakeWorker();
      }
      return { requeued, summary };
    },

    async deleteOutboxItem({ id }) {
      const deleted = store.deleteRetainItem(id);
      const summary = store.getRetainOutboxSummary();
      if (deleted) {
        bb.realtime.publish(REALTIME_CHANNELS.RETAIN_OUTBOX_UPDATED, {
          reason: "deleted",
          id,
        });
      }
      return { deleted, summary };
    },

    async clearCompletedOutbox(input) {
      const cleared = store.clearCompletedRetain({
        includeFailed: input?.includeFailed,
        includeBlocked: input?.includeBlocked,
      });
      const summary = store.getRetainOutboxSummary();
      if (cleared > 0) {
        bb.realtime.publish(REALTIME_CHANNELS.RETAIN_OUTBOX_UPDATED, {
          reason: "cleared",
          cleared,
        });
      }
      return { cleared, summary };
    },

    async setThreadRecallNextTurn({ threadId, enabled }) {
      const recallNextTurn = store.setOneShotRecall(threadId, enabled);
      bb.realtime.publish(REALTIME_CHANNELS.THREAD_CONFIG_UPDATED, { threadId });
      return { recallNextTurn };
    },

    async setNewThreadRecallNextTurn({ projectId, enabled }) {
      const recallNextTurn = store.setPendingNewThreadOneShotRecall(projectId, enabled);
      bb.realtime.publish(REALTIME_CHANNELS.STATE_UPDATED, {
        reason: "new-thread-one-shot-updated",
        projectId,
      });
      return { recallNextTurn };
    },

    async flushThreadRetain({ threadId }) {
      return autoRetain.flushThread(threadId, { force: true });
    },

    async resyncThreadRetain({ threadId }) {
      return autoRetain.resyncThread(threadId);
    },

    async reportThreadClient({ threadId, clientLabel, clientKind }) {
      autoRetain.reportThreadClient(threadId, clientLabel, clientKind);
      return { ok: true };
    },
  });
}
