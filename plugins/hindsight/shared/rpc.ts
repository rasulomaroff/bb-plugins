import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  autoRecallConfigSchema,
  autoRetainConfigSchema,
  bankIdListSchema,
  globalDefaultsSchema,
  hindsightBankSchema,
  hindsightServerSummarySchema,
  mentionFilterConfigSchema,
  newThreadConfigResponseSchema,
  overviewStatsResponseSchema,
  pluginStateResponseSchema,
  providerIdListSchema,
  retainOutboxItemSchema,
  retainOutboxStatusSchema,
  retainOutboxSummarySchema,
  routingRuleSchema,
  serverIdSchema,
  serverUrlSchema,
  threadConfigResponseSchema,
  threadOverridesPatchSchema,
  threadRecallLogResponseSchema,
} from "./types.js";

/**
 * Typed RPC boundary between the BB plugin backend and React frontend.
 * Frontend modules import ONLY `type { rpcContract }` so Zod and backend code
 * are completely erased from dist/app.js.
 */
export const rpcContract = defineRpcContract({
  /** Return current non-secret global defaults, configured servers, cached banks, providers, and mentions. */
  getState: {
    input: z.null(),
    output: pluginStateResponseSchema,
  },

  /** Add a new Hindsight server (storing any API key in a 0600 file) and immediately fetch its banks. */
  addServer: {
    input: z
      .object({
        id: serverIdSchema.optional(),
        name: z.string().trim().min(1, "Server name is required").max(64),
        apiUrl: serverUrlSchema,
        pinnedBankId: z.string().trim().min(1).max(128).optional(),
        apiKey: z.string().max(4096).optional(),
        timeoutMs: z.number().int().min(1000).max(60000).optional(),
        isDefault: z.boolean().optional(),
        isPrivate: z.boolean().optional(),
      })
      .strict(),
    output: z.object({
      server: hindsightServerSummarySchema,
      servers: z.array(hindsightServerSummarySchema),
      banks: z.array(hindsightBankSchema),
      defaults: globalDefaultsSchema,
      fetchOk: z.boolean(),
    }),
  },

  /** Update an existing Hindsight server's config, rotate/clear its API key, or mark it default/private. */
  updateServer: {
    input: z
      .object({
        id: serverIdSchema,
        name: z.string().trim().min(1).max(64).optional(),
        apiUrl: serverUrlSchema.optional(),
        pinnedBankId: z.string().trim().min(1).max(128).nullable().optional(),
        apiKey: z.string().max(4096).optional(),
        clearApiKey: z.boolean().optional(),
        timeoutMs: z.number().int().min(1000).max(60000).optional(),
        isDefault: z.boolean().optional(),
        isPrivate: z.boolean().optional(),
      })
      .strict(),
    output: z.object({
      server: hindsightServerSummarySchema,
      servers: z.array(hindsightServerSummarySchema),
      banks: z.array(hindsightBankSchema),
      defaults: globalDefaultsSchema,
      fetchOk: z.boolean().nullable(),
    }),
  },

  /** Remove a Hindsight server, delete its 0600 key file, and prune stale bank references. */
  deleteServer: {
    input: z.object({ id: serverIdSchema }).strict(),
    output: z.object({
      servers: z.array(hindsightServerSummarySchema),
      banks: z.array(hindsightBankSchema),
      defaults: globalDefaultsSchema,
    }),
  },

  /** Fetch health + bank roster for one server (if `serverId` is set) or all servers in parallel. */
  fetchBanks: {
    input: z
      .object({
        serverId: serverIdSchema.optional(),
      })
      .strict()
      .nullable(),
    output: z.object({
      ok: z.boolean(),
      servers: z.array(hindsightServerSummarySchema),
      banks: z.array(hindsightBankSchema),
    }),
  },

  /** Enable or disable (hide) a specific bank on a server across BB surfaces. */
  setBankEnabled: {
    input: z
      .object({
        serverId: serverIdSchema,
        bankId: z.string().trim().min(1).max(128),
        enabled: z.boolean(),
      })
      .strict(),
    output: z.object({
      banks: z.array(hindsightBankSchema),
      defaults: globalDefaultsSchema,
      mentions: mentionFilterConfigSchema,
    }),
  },

  /** Persist global default Recall-from and/or Retain-to BankRefs in plugin SQLite. */
  setDefaultBanks: {
    input: z
      .object({
        recallBanks: bankIdListSchema.optional(),
        retainBanks: bankIdListSchema.optional(),
      })
      .strict(),
    output: z.object({
      defaults: globalDefaultsSchema,
    }),
  },

  /** Update background server/bank auto-refresh interval in minutes (0 = manual only). */
  setServerSyncInterval: {
    input: z
      .object({
        intervalMinutes: z.number().int().min(0).max(1440),
      })
      .strict(),
    output: z.object({
      defaults: globalDefaultsSchema,
    }),
  },

  /** Persist excluded BB provider IDs (exclusion list for bb.agents.configure). */
  setDisabledProviders: {
    input: z
      .object({
        disabledProviders: providerIdListSchema,
      })
      .strict(),
    output: z.object({
      disabledProviders: z.array(z.string()),
    }),
  },

  /** Replace the ordered list of per-project / machine / provider routing rules. */
  setRoutingRules: {
    input: z
      .object({
        rules: z.array(routingRuleSchema).max(64),
      })
      .strict(),
    output: z.object({
      routingRules: z.array(routingRuleSchema),
    }),
  },

  /** Persist extensible `@hindsight` composer mention filters & bank scope. */
  setMentionConfig: {
    input: mentionFilterConfigSchema.strict(),
    output: z.object({
      mentions: mentionFilterConfigSchema,
    }),
  },

  /** Resolve effective Hindsight settings + per-thread overrides for one thread. */
  getThreadConfig: {
    input: z.object({ threadId: z.string().min(1) }).strict(),
    output: threadConfigResponseSchema,
  },

  /** Apply a partial override patch to `thread.pluginMetadata` and return resolved config. */
  updateThreadOverrides: {
    input: z
      .object({
        threadId: z.string().min(1),
        patch: threadOverridesPatchSchema,
      })
      .strict(),
    output: threadConfigResponseSchema,
  },

  /** Clear all per-thread Hindsight overrides so the thread inherits defaults again. */
  resetThreadOverrides: {
    input: z.object({ threadId: z.string().min(1) }).strict(),
    output: threadConfigResponseSchema,
  },

  /** Resolve effective defaults + staged overrides for the New Thread composer. */
  getNewThreadConfig: {
    input: z.object({ projectId: z.string().min(1).nullable() }).strict(),
    output: newThreadConfigResponseSchema,
  },

  /** Stage Hindsight overrides for the next thread created from the New Thread composer. */
  updateNewThreadOverrides: {
    input: z
      .object({
        projectId: z.string().min(1).nullable(),
        patch: threadOverridesPatchSchema,
      })
      .strict(),
    output: newThreadConfigResponseSchema,
  },

  /** Clear staged New Thread composer overrides back to inherited defaults. */
  resetNewThreadOverrides: {
    input: z.object({ projectId: z.string().min(1).nullable() }).strict(),
    output: newThreadConfigResponseSchema,
  },

  /**
   * Stage Hindsight overrides (e.g. `firstTurnWait: false`) for the next child thread
   * spawned under `parentThreadId` (claimed atomically on child creation / Turn 1).
   */
  stageChildThreadOverrides: {
    input: z
      .object({
        parentThreadId: z.string().min(1),
        patch: threadOverridesPatchSchema,
      })
      .strict(),
    output: z.object({
      parentThreadId: z.string(),
      overrides: z.object({
        enabled: z.boolean().optional(),
        autoRecall: z.boolean().optional(),
        autoRetain: z.boolean().optional(),
        recallBanks: z.array(z.string()).optional(),
        retainBanks: z.array(z.string()).optional(),
        firstTurnWait: z.boolean().optional(),
      }),
    }),
  },

  /** Read any staged Hindsight overrides queued for the next child thread of `parentThreadId`. */
  getChildThreadOverrides: {
    input: z.object({ parentThreadId: z.string().min(1) }).strict(),
    output: z.object({
      parentThreadId: z.string(),
      overrides: z.object({
        enabled: z.boolean().optional(),
        autoRecall: z.boolean().optional(),
        autoRetain: z.boolean().optional(),
        recallBanks: z.array(z.string()).optional(),
        retainBanks: z.array(z.string()).optional(),
        firstTurnWait: z.boolean().optional(),
      }),
    }),
  },

  /** Persist Phase 3 auto-recall & auto-reflect pipeline settings. */
  setAutoRecallConfig: {
    input: autoRecallConfigSchema.strict(),
    output: z.object({
      autoRecall: autoRecallConfigSchema,
    }),
  },

  /** Read per-thread auto-recall log entries for the Thread Memory Inspector tab. */
  getThreadRecallLog: {
    input: z
      .object({
        threadId: z.string().min(1),
        limit: z.number().int().min(1).max(100).optional(),
      })
      .strict(),
    output: threadRecallLogResponseSchema,
  },

  /** Clear stored recall log entries for a thread. */
  clearThreadRecallLog: {
    input: z.object({ threadId: z.string().min(1) }).strict(),
    output: z.object({
      cleared: z.number().int().nonnegative(),
    }),
  },

  /** Persist Phase 4 auto-retain settings (secret guard, tag templates, retries, caps). */
  setAutoRetainConfig: {
    input: autoRetainConfigSchema.strict(),
    output: z.object({
      autoRetain: autoRetainConfigSchema,
    }),
  },

  /** Read global SQLite stats, outbox queue, worker status, and recent activity for the Sidebar Overview panel. */
  getOverviewStats: {
    input: z
      .object({
        status: z.union([retainOutboxStatusSchema, z.literal("all"), z.literal("active")]).optional(),
        outboxLimit: z.number().int().min(1).max(200).optional(),
        recallLimit: z.number().int().min(1).max(100).optional(),
      })
      .strict()
      .nullable(),
    output: overviewStatsResponseSchema,
  },

  /** Lightweight outbox summary for the Sidebar navigation badge. */
  getOutboxBadgeSummary: {
    input: z.null(),
    output: retainOutboxSummarySchema,
  },

  /** Reset a single failed/retrying/blocked outbox item back to pending and wake the worker immediately. */
  retryOutboxItem: {
    input: z.object({ id: z.number().int().positive() }).strict(),
    output: z.object({
      item: retainOutboxItemSchema.nullable(),
      summary: retainOutboxSummarySchema,
    }),
  },

  /** Re-queue all failed or retrying outbox items for immediate delivery. */
  retryAllFailedOutbox: {
    input: z.null(),
    output: z.object({
      requeued: z.number().int().nonnegative(),
      summary: retainOutboxSummarySchema,
    }),
  },

  /** Remove one outbox item from SQLite. */
  deleteOutboxItem: {
    input: z.object({ id: z.number().int().positive() }).strict(),
    output: z.object({
      deleted: z.boolean(),
      summary: retainOutboxSummarySchema,
    }),
  },

  /** Prune sent (and optionally failed/blocked) outbox entries from SQLite. */
  clearCompletedOutbox: {
    input: z
      .object({
        includeFailed: z.boolean().optional(),
        includeBlocked: z.boolean().optional(),
      })
      .strict()
      .nullable(),
    output: z.object({
      cleared: z.number().int().nonnegative(),
      summary: retainOutboxSummarySchema,
    }),
  },

  /** Arm or disarm a one-shot synchronous recall for the next user turn when Auto-Recall is off. */
  setThreadRecallNextTurn: {
    input: z
      .object({
        threadId: z.string().min(1),
        enabled: z.boolean(),
      })
      .strict(),
    output: z.object({
      recallNextTurn: z.boolean(),
    }),
  },

  /** Arm or disarm a staged one-shot synchronous recall for a New Thread composer. */
  setNewThreadRecallNextTurn: {
    input: z
      .object({
        projectId: z.string().min(1).nullable(),
        enabled: z.boolean(),
      })
      .strict(),
    output: z.object({
      recallNextTurn: z.boolean(),
    }),
  },

  /** Manually extract and enqueue any unretained latest turn for a thread. */
  flushThreadRetain: {
    input: z.object({ threadId: z.string().min(1) }).strict(),
    output: z.object({
      enqueued: z.number().int().nonnegative(),
      blocked: z.boolean(),
      reason: z.string().nullable(),
    }),
  },

  /** Rebuild and replace the entire thread's Hindsight session document (`bb-<threadId>`). */
  resyncThreadRetain: {
    input: z.object({ threadId: z.string().min(1) }).strict(),
    output: z.object({
      enqueued: z.number().int().nonnegative(),
      blocked: z.boolean(),
      reason: z.string().nullable(),
    }),
  },

  /** Record which connected BB client device is actively talking in a thread (used for `{client}` tags). */
  reportThreadClient: {
    input: z
      .object({
        threadId: z.string().min(1),
        clientLabel: z.string().trim().min(1).max(128),
        clientKind: z.string().trim().min(1).max(32).optional(),
      })
      .strict(),
    output: z.object({
      ok: z.boolean(),
    }),
  },
});

export type HindsightRpcContract = typeof rpcContract;
