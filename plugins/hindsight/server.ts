import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { HindsightClient, HindsightClientOptions } from "./core/client.js";
import { buildMetadataUpdate } from "./core/routing.js";
import { createServerSecretStore } from "./core/secrets.js";
import { createServerRegistry } from "./core/servers.js";
import { createHindsightStore } from "./core/store.js";
import {
  hindsightBudgetSchema,
  REALTIME_CHANNELS,
  type HindsightBudget,
} from "./shared/types.js";
import { registerAutoRecallSurface } from "./surfaces/auto-recall.js";
import { registerAutoRetainSurface } from "./surfaces/auto-retain.js";
import { registerMentionsSurface } from "./surfaces/mentions.js";
import { registerRpcSurface } from "./surfaces/rpc-handlers.js";
import { registerToolsSurface } from "./surfaces/tools.js";

export { rpcContract, type HindsightRpcContract } from "./shared/rpc.js";
export type {
  AutoRecallConfig,
  AutoRecallMode,
  AutoRetainConfig,
  BankRef,
  BankRuleOverride,
  ConnectionStatus,
  EveryTurnFirstTurnPolicy,
  FirstTurnOnlyPolicy,
  GlobalDefaults,
  GlobalRecallSummary,
  HindsightBank,
  HindsightBudget,
  HindsightServerSummary,
  HostSummary,
  MatchedRoutingRule,
  MentionBankScope,
  MentionFilterConfig,
  MentionSourceDescriptor,
  MentionSourceId,
  NewThreadConfigResponse,
  OverviewStatsResponse,
  PluginStateResponse,
  ProjectSummary,
  ProviderInfoSummary,
  RecallFactType,
  RecallLogEntry,
  RecallLogEntryStatus,
  RecallLogItem,
  RecallLogItemStatus,
  RecallSchedule,
  ResolvedThreadConfig,
  RetainOutboxDelivery,
  RetainOutboxItem,
  RetainOutboxStatus,
  RetainOutboxSummary,
  RetainToolCallsPolicy,
  RetainWorkerStatus,
  RoutingRule,
  RoutingRuleAction,
  RoutingRuleMatch,
  SecretGuardMode,
  ServerId,
  SubsequentTurnsPolicy,
  ThreadConfigResponse,
  ThreadHindsightOverrides,
  ThreadOverridesPatch,
  ThreadRecallLogResponse,
  TurnRecallPlan,
} from "./shared/types.js";

/**
 * bb-plugin-hindsight — server entrypoint.
 *
 * Keeps the factory intentionally thin: declares global behavior settings,
 * initializes multi-server SQLite storage + 0600 per-server secret storage,
 * and wires RPC, native agent tools, `@hindsight` mentions, and New Thread
 * override handoff.
 */

const BUDGET_OPTION_LABELS: Record<HindsightBudget, string> = {
  low: "Low (fast)",
  mid: "Mid (balanced)",
  high: "High (thorough)",
};

function parseBudget(raw: unknown): HindsightBudget {
  const parsed = hindsightBudgetSchema.safeParse(raw);
  return parsed.success ? parsed.data : "mid";
}

export interface PluginFactoryOptions {
  /** Test seam for injecting a mocked Hindsight HTTP client in Vitest. */
  createClient?: (options: HindsightClientOptions) => HindsightClient;
}

export function createHindsightPlugin(options: PluginFactoryOptions = {}) {
  return async function plugin(bb: BbPluginApi): Promise<void> {
    const settings = bb.settings.define({
      autoRecall: {
        type: "boolean",
        label: "Auto-memory injection by default",
        description:
          "Automatically inject Hindsight memory (Recall or Reflect, on Turn 1 only or every turn per schedule below) for threads without a per-thread override.",
        default: true,
      },
      autoRetain: {
        type: "boolean",
        label: "Auto-retain by default",
        description:
          "Default auto-retain state inherited by threads that have no per-thread override.",
        default: true,
      },
      recallBudget: {
        type: "select",
        label: "Recall budget",
        description:
          "Default retrieval depth for hindsight_recall tool calls when the agent does not pass a budget.",
        options: ["low", "mid", "high"],
        experimental_optionLabels: BUDGET_OPTION_LABELS,
        default: "mid",
      },
      reflectBudget: {
        type: "select",
        label: "Reflect budget",
        description:
          "Default reasoning depth for hindsight_reflect synthesis calls when the agent does not pass a budget.",
        options: ["low", "mid", "high"],
        experimental_optionLabels: BUDGET_OPTION_LABELS,
        default: "mid",
      },
      timeoutMs: {
        type: "number",
        label: "Default request timeout (ms)",
        description:
          "Default per-request timeout applied to newly added Hindsight servers (1000–60000 ms).",
        default: 10000,
        experimental_schema: z.number().int().min(1000).max(60000),
      },
    });

    const db = bb.storage.database();
    const store = createHindsightStore(db, bb.storage.migrate);
    const secrets = createServerSecretStore(bb.storage.experimental_directory());
    const registry = createServerRegistry({
      store,
      secrets,
      createClient: options.createClient,
    });

    async function readSettings() {
      const current = await settings.get();
      return {
        timeoutMs: current.timeoutMs,
        autoRecall: current.autoRecall,
        autoRetain: current.autoRetain,
        recallBudget: parseBudget(current.recallBudget),
        reflectBudget: parseBudget(current.reflectBudget),
      };
    }

    const initial = await settings.get();
    let syncSettings = {
      timeoutMs: initial.timeoutMs,
      autoRecall: initial.autoRecall,
      autoRetain: initial.autoRetain,
      recallBudget: parseBudget(initial.recallBudget),
      reflectBudget: parseBudget(initial.reflectBudget),
    };

    const autoRetain = registerAutoRetainSurface({
      bb,
      store,
      registry,
      readSettings,
    });

    registerRpcSurface({
      bb,
      store,
      secrets,
      registry,
      readSettings,
      autoRetain,
    });

    registerToolsSurface({
      bb,
      store,
      registry,
      readSettings,
      getSyncSettings: () => syncSettings,
    });

    registerMentionsSurface({
      bb,
      store,
      registry,
    });

    registerAutoRecallSurface({
      bb,
      store,
      registry,
      readSettings,
    });

    // Apply staged Child Thread overrides (when spawned under a parent) or New Thread
    // composer overrides & one-shot recall onto newly created threads.
    bb.events.on("thread.created", async ({ thread }) => {
      const isChild = Boolean(thread.parentThreadId);
      const claimedChild = isChild
        ? store.claimPendingChildThreadOverrides(thread.parentThreadId!, thread.id)
        : null;
      const claimedOneShot = isChild
        ? false
        : store.claimPendingNewThreadOneShotRecall(thread.projectId, thread.id);
      const claimedNew = isChild
        ? null
        : store.claimPendingNewThreadOverrides(thread.projectId, thread.id);
      const claimed = claimedChild ?? claimedNew;

      if (claimedOneShot) {
        bb.realtime.publish(REALTIME_CHANNELS.THREAD_CONFIG_UPDATED, {
          threadId: thread.id,
        });
        bb.realtime.publish(REALTIME_CHANNELS.STATE_UPDATED, {
          reason: "new-thread-one-shot-applied",
          projectId: thread.projectId,
        });
      }
      if (!claimed) return;
      const defaultServerId = store.getDefaultServer()?.id ?? null;
      const { set } = buildMetadataUpdate(claimed, defaultServerId);
      if (Object.keys(set).length === 0) return;
      try {
        // Respect any explicit metadata already passed at thread creation (e.g. `threads.create({ pluginMetadata })`).
        const existingMeta = await bb.sdk.threads
          .getPluginMetadata({ threadId: thread.id })
          .catch(() => null);
        const existingObj =
          existingMeta && typeof existingMeta === "object" && !Array.isArray(existingMeta)
            ? (existingMeta as Record<string, unknown>)
            : {};
        const mergedSet: Record<string, (typeof set)[string]> = {};
        for (const [k, v] of Object.entries(set)) {
          if (existingObj[k] === undefined) {
            mergedSet[k] = v;
          }
        }
        if (Object.keys(mergedSet).length === 0) return;
        await bb.sdk.threads.updatePluginMetadata({
          threadId: thread.id,
          set: mergedSet,
        });
        bb.realtime.publish(REALTIME_CHANNELS.THREAD_CONFIG_UPDATED, {
          threadId: thread.id,
        });
        bb.realtime.publish(REALTIME_CHANNELS.STATE_UPDATED, {
          reason: isChild ? "child-thread-overrides-applied" : "new-thread-overrides-applied",
          projectId: thread.projectId,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        bb.log.warn(`Failed to apply staged Hindsight overrides to ${thread.id}: ${msg}`);
      }
    });

    // Keep synchronous snapshot current for `bb.agents.configure()` and notify
    // open Settings panels / composer popups whenever global settings change.
    settings.onChange((next) => {
      syncSettings = {
        timeoutMs: next.timeoutMs,
        autoRecall: next.autoRecall,
        autoRetain: next.autoRetain,
        recallBudget: parseBudget(next.recallBudget),
        reflectBudget: parseBudget(next.reflectBudget),
      };
      bb.realtime.publish(REALTIME_CHANNELS.STATE_UPDATED, {
        reason: "settings-changed",
      });
    });

    // Keep the plugin in `running` state even before any Hindsight server is
    // added so Settings and composer RPCs stay responsive and show inline setup.
    bb.onDispose(() => {
      bb.log.debug("Hindsight plugin disposed");
    });

    bb.log.info(
      "Hindsight plugin loaded (Phase 4: multi-server auto-recall, durable auto-retain, Overview & Memory Inspector)",
    );
  };
}

export default createHindsightPlugin();
