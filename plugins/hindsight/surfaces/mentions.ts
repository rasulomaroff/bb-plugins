import type { BbPluginApi, PluginMentionItem } from "@get-bb/plugin-sdk";
import type { HindsightRecallItem } from "../core/client.js";
import {
  getMentionSource,
  MENTION_SOURCES,
  parseMentionItemId,
  parseMentionQuery,
  type MentionCandidate,
} from "../core/mentions.js";
import {
  evaluateRoutingRules,
  parseThreadOverrides,
  resolveHostIdForEnvironment,
} from "../core/routing.js";
import type { ResolvedBankTarget, ServerRegistry } from "../core/servers.js";
import type { HindsightStore } from "../core/store.js";
import { formatBankRefLabel, normalizeBankRefs } from "../shared/types.js";

/**
 * Extensible `@hindsight` composer mention provider.
 *
 * Multi-server native: resolves each selected BankRef (`<serverId>/<bankId>`)
 * to its own Hindsight server client, honors per-thread / New Thread composer
 * overrides, supports `bank:<server>/<bank>` inline filtering, and respects
 * each server's `isPrivate` guardrail when `bankScope === "all"`.
 */

const MAX_RESULTS_TOTAL = 20;
const PER_SOURCE_LIMIT = 8;
const MAX_BANKS_QUERIED = 5;
const MENTION_SEARCH_TIMEOUT_MS = 1800;

export interface MentionsSurfaceDeps {
  bb: BbPluginApi;
  store: HindsightStore;
  registry: ServerRegistry;
}

export function registerMentionsSurface({
  bb,
  store,
  registry,
}: MentionsSurfaceDeps): void {
  const memoryCache = new Map<string, { bankRef: string; item: HindsightRecallItem }>();

  async function resolveSearchBankRefs(
    threadId: string | null,
    projectId: string | null,
    explicitBank: string | null,
    signal: AbortSignal,
  ): Promise<string[]> {
    if (explicitBank) {
      return [explicitBank];
    }

    const defaultServerId = store.getDefaultServer()?.id ?? null;
    const mentionConfig = store.getMentionConfig();
    if (mentionConfig.bankScope.kind === "custom") {
      return mentionConfig.bankScope.banks.slice(0, MAX_BANKS_QUERIED);
    }

    if (mentionConfig.bankScope.kind === "all") {
      const privateServerIds = new Set(
        store
          .listServers()
          .filter((server) => server.isPrivate)
          .map((server) => server.id),
      );
      const publicCached = store
        .getBanks()
        .filter((bank) => !privateServerIds.has(bank.serverId))
        .map((bank) => bank.bankRef);
      if (publicCached.length > 0) return publicCached.slice(0, MAX_BANKS_QUERIED);
      return store.getDefaultBanks().recallBanks.slice(0, MAX_BANKS_QUERIED);
    }

    const routingRules = store.getRoutingRules();
    const defaultBanks = store.getDefaultBanks();
    let ruleTarget: {
      projectId: string | null;
      hostId: string | null;
      providerId: string | null;
    } = { projectId, hostId: null, providerId: null };

    if (threadId) {
      try {
        const [meta, thread] = await Promise.all([
          bb.sdk.threads.getPluginMetadata({ threadId, signal }),
          Promise.resolve()
            .then(() => bb.sdk.threads.get({ threadId, signal }))
            .catch(() => null),
        ]);
        const overrides = parseThreadOverrides(meta);
        if (overrides.enabled === false) return [];
        if (overrides.recallBanks && overrides.recallBanks.length > 0) {
          return normalizeBankRefs(overrides.recallBanks, defaultServerId).slice(
            0,
            MAX_BANKS_QUERIED,
          );
        }
        if (thread) {
          const hostId = await resolveHostIdForEnvironment(bb, thread.environmentId, signal);
          ruleTarget = {
            projectId: thread.projectId ?? projectId,
            hostId,
            providerId: thread.providerId ?? null,
          };
        }
      } catch {
        // Fall through to rules/defaults if thread metadata isn't reachable yet.
      }
    } else {
      const staged = store.getPendingNewThreadOverrides(projectId);
      if (staged.enabled === false) return [];
      if (staged.recallBanks && staged.recallBanks.length > 0) {
        return normalizeBankRefs(staged.recallBanks, defaultServerId).slice(
          0,
          MAX_BANKS_QUERIED,
        );
      }
    }

    if (routingRules.length > 0) {
      const ruleEval = evaluateRoutingRules(routingRules, ruleTarget, {
        defaultRecallBanks: defaultBanks.recallBanks,
        defaultRetainBanks: defaultBanks.retainBanks,
        defaultServerId,
      });
      if (ruleEval.enabled === false) return [];
      if (ruleEval.recallBanks && ruleEval.recallBanks.length > 0) {
        return ruleEval.recallBanks.slice(0, MAX_BANKS_QUERIED);
      }
    }

    const defaults = defaultBanks.recallBanks;
    if (defaults.length > 0) return defaults.slice(0, MAX_BANKS_QUERIED);

    const privateServerIds = new Set(
      store
        .listServers()
        .filter((server) => server.isPrivate)
        .map((server) => server.id),
    );
    return store
      .getBanks()
      .filter((bank) => !privateServerIds.has(bank.serverId))
      .map((bank) => bank.bankRef)
      .slice(0, MAX_BANKS_QUERIED);
  }

  bb.ui.registerMentionProvider({
    id: "hindsight",
    label: "Hindsight",
    async search(ctx): Promise<PluginMentionItem[]> {
      if (ctx.experimental_signal.aborted) return [];

      const servers = registry.listServerSummaries();
      if (servers.length === 0) return [];

      const mentionConfig = store.getMentionConfig();
      const parsed = parseMentionQuery(ctx.query);

      const activeSources = parsed.sourceFilter
        ? MENTION_SOURCES.filter((source) => source.id === parsed.sourceFilter)
        : MENTION_SOURCES.filter((source) =>
            mentionConfig.enabledSources.includes(source.id),
          );

      if (activeSources.length === 0) return [];

      const rawRefs = await resolveSearchBankRefs(
        ctx.threadId,
        ctx.projectId,
        parsed.bankFilter,
        ctx.experimental_signal,
      );
      if (rawRefs.length === 0 || ctx.experimental_signal.aborted) return [];

      const disabledSet = new Set(store.getDisabledBanks());
      const targets: ResolvedBankTarget[] = [];
      for (const ref of rawRefs) {
        try {
          const target = registry.resolveBankTarget(ref);
          if (!parsed.bankFilter && disabledSet.has(target.bankRef)) continue;
          targets.push(target);
        } catch {
          // Ignore stale or deleted server refs during autocomplete.
        }
      }
      if (targets.length === 0) return [];

      const tasks: Array<Promise<MentionCandidate[]>> = [];
      for (const target of targets) {
        const client = registry.getClientForServer(
          target.server,
          Math.min(target.server.timeoutMs, MENTION_SEARCH_TIMEOUT_MS),
        );
        const bankLabel = formatBankRefLabel(target.bankRef, servers);
        for (const source of activeSources) {
          tasks.push(
            source
              .search({
                client,
                bankId: target.bankId,
                bankRef: target.bankRef,
                bankLabel,
                query: parsed.query,
                limit: PER_SOURCE_LIMIT,
                signal: ctx.experimental_signal,
                memoryCache,
              })
              .catch(() => []),
          );
        }
      }

      const settled = await Promise.all(tasks);
      if (ctx.experimental_signal.aborted) return [];

      const merged: MentionCandidate[] = [];
      const seenIds = new Set<string>();
      for (const list of settled) {
        for (const item of list) {
          if (seenIds.has(item.id)) continue;
          seenIds.add(item.id);
          merged.push(item);
        }
      }

      merged.sort((a, b) => b.rank - a.rank || a.title.localeCompare(b.title));
      return merged.slice(0, MAX_RESULTS_TOTAL).map(({ id, title, subtitle, icon }) => ({
        id,
        title,
        ...(subtitle ? { subtitle } : {}),
        ...(icon ? { icon } : {}),
      }));
    },

    async resolve(itemId: string) {
      const parsed = parseMentionItemId(itemId);
      if (!parsed) {
        throw new Error(`Invalid Hindsight mention reference: "${itemId}".`);
      }

      const source = getMentionSource(parsed.sourceId);
      if (!source) {
        throw new Error(`Unsupported Hindsight mention source: "${parsed.sourceId}".`);
      }

      const target = registry.resolveBankTarget(parsed.bankRef);
      const client = registry.getClientForServer(target.server);

      const context = await source.resolve({
        client,
        bankId: target.bankId,
        bankRef: target.bankRef,
        entityId: parsed.entityId,
        memoryCache,
      });

      return { context };
    },
  });
}
