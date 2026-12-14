import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { createHindsightStore } from "../core/store.js";
import {
  autoRecallConfigSchema,
  autoRetainConfigSchema,
  connectionStatusSchema,
  DEFAULT_AUTO_RECALL_CONFIG,
  formatAutoRecallModeLabel,
  hasFirstTurnWaitBehavior,
  mentionFilterConfigSchema,
  parseAutoRecallConfig,
  parseAutoRetainConfig,
  parseConnectionStatus,
  parseMentionFilterConfig,
  resolveEffectiveFirstTurnWait,
  resolveTurnRecallPlan,
  retainOutboxDeliverySchema,
  routingRuleSchema,
  shouldPrewarmSubsequentTurns,
  type AutoRecallConfig,
  type GlobalDefaults,
  type RoutingRule,
} from "../shared/types.js";
import { resolveThreadConfig } from "../core/routing.js";

describe("Domain ADTs & Anti-Corruption Legacy Decoders", () => {
  it("rejects impossible states across strict Zod discriminated unions", () => {
    // 1. MentionBankScope: custom scope cannot have empty banks
    expect(
      mentionFilterConfigSchema.safeParse({
        enabledSources: ["pages"],
        bankScope: { kind: "custom", banks: [] },
      }).success,
    ).toBe(false);

    // 2. ConnectionStatus: connected cannot omit checkedAt or carry negative latency; error must have non-empty message
    expect(
      connectionStatusSchema.safeParse({
        status: "connected",
        checkedAt: "",
        latencyMs: 12,
        database: null,
        bankCount: 1,
      }).success,
    ).toBe(false);
    expect(
      connectionStatusSchema.safeParse({
        status: "error",
        checkedAt: "2026-12-14T00:00:00Z",
        error: "",
        latencyMs: null,
      }).success,
    ).toBe(false);

    // 3. RecallSchedule: first-turn-only cannot have waitCapMs < 1000 or invalid lateDelivery
    expect(
      autoRecallConfigSchema.safeParse({
        ...DEFAULT_AUTO_RECALL_CONFIG,
        schedule: {
          kind: "first-turn-only",
          firstTurn: {
            strategy: "recall",
            waitCapMs: 500,
            lateDelivery: "drop",
          },
        },
      }).success,
    ).toBe(false);
    expect(
      autoRecallConfigSchema.safeParse({
        ...DEFAULT_AUTO_RECALL_CONFIG,
        schedule: {
          kind: "first-turn-only",
          firstTurn: {
            strategy: "recall",
            waitCapMs: 15000,
            lateDelivery: "invalid-mode",
          },
        },
      }).success,
    ).toBe(false);

    // 4. RetainOutboxDelivery: sent requires sentAt; retrying requires nextRetryAt & lastError
    expect(
      retainOutboxDeliverySchema.safeParse({
        status: "sent",
        attempts: 1,
        maxAttempts: 6,
        sentAt: "",
        remoteOperationId: null,
      }).success,
    ).toBe(false);
    expect(
      retainOutboxDeliverySchema.safeParse({
        status: "retrying",
        attempts: 1,
        maxAttempts: 6,
        nextRetryAt: "",
        lastError: "503",
      }).success,
    ).toBe(false);

    // 5. AutoRetainConfig toolCalls ADT accepts enabled:false cleanly without maxArgChars
    const parsedRetain = autoRetainConfigSchema.parse({
      secretGuard: "redact",
      toolCalls: { enabled: false },
      maxContentChars: 16000,
      tagTemplates: ["thread:{thread}"],
      retainSource: "bb",
      maxRetries: 6,
      flushOnArchiveOrDelete: true,
    });
    expect(parsedRetain.toolCalls).toEqual({ enabled: false });
  });

  it("upgrades legacy flat plugin_kv JSON cleanly through anti-corruption decoders", () => {
    // Legacy AutoRecallConfig (v0.1.0 / v0.1.1 flat shape)
    const migratedPrewarm = parseAutoRecallConfig({
      mode: "prewarmed",
      budget: "mid",
      recallTypes: ["observation", "world"],
      maxTokens: 4096,
      maxInjectedChars: 8000,
      minScore: 0.4,
      dedupeWindowTurns: 10,
      excludeCurrentThread: true,
      joinTimeoutMs: 4500,
      injectMidTurnSteer: true,
      timeoutMs: 30000,
    });
    expect(migratedPrewarm.schedule).toEqual({
      kind: "every-turn",
      firstTurn: { mode: "inherit" },
      subsequentTurns: {
        strategy: "prewarmed",
        joinTimeoutMs: 4500,
        lateDelivery: "mid-turn-steer",
      },
    });
    expect(migratedPrewarm.applyFirstTurnWaitToChildThreads).toBe(true);
    expect(migratedPrewarm.minScore).toBe(0.4);

    const migratedReflect = parseAutoRecallConfig({ mode: "reflect", budget: "low" });
    expect(migratedReflect.schedule).toEqual({
      kind: "every-turn",
      firstTurn: { mode: "inherit" },
      subsequentTurns: { strategy: "sync-reflect" },
    });

    // Legacy MentionFilterConfig
    expect(
      parseMentionFilterConfig({
        enabledSources: ["pages", "directives"],
        bankScope: "custom",
        customBanks: ["cloud/work"],
      }),
    ).toEqual({
      enabledSources: ["pages", "directives"],
      bankScope: { kind: "custom", banks: ["cloud/work"] },
    });
    // Empty legacy customBanks safely degrades to thread scope
    expect(
      parseMentionFilterConfig({
        enabledSources: ["pages"],
        bankScope: "custom",
        customBanks: [],
      }),
    ).toEqual({
      enabledSources: ["pages"],
      bankScope: { kind: "thread" },
    });

    // Legacy ConnectionStatus
    expect(
      parseConnectionStatus({
        status: "unknown",
        checkedAt: null,
        latencyMs: null,
        database: null,
        error: null,
        bankCount: 0,
      }),
    ).toEqual({ status: "unknown" });

    expect(
      parseConnectionStatus({
        status: "connected",
        checkedAt: "2026-12-14T00:00:00Z",
        latencyMs: 42,
        database: "ok",
        error: null,
        bankCount: 3,
      }),
    ).toEqual({
      status: "connected",
      checkedAt: "2026-12-14T00:00:00Z",
      latencyMs: 42,
      database: "ok",
      bankCount: 3,
    });

    // Legacy AutoRetainConfig
    const migratedRetain = parseAutoRetainConfig({
      secretGuard: "block",
      includeToolCalls: true,
      maxToolArgChars: 240,
      maxContentChars: 12000,
    });
    expect(migratedRetain.toolCalls).toEqual({ enabled: true, maxArgChars: 240 });
    expect(migratedRetain.secretGuard).toBe("block");

    const migratedRetainOff = parseAutoRetainConfig({
      includeToolCalls: false,
      maxToolArgChars: 240,
    });
    expect(migratedRetainOff.toolCalls).toEqual({ enabled: false });
  });

  it("resolves TurnRecallPlan accurately across Turn 1, Turn 2+, first-turn-only, and child-thread overrides", () => {
    const customFirstTurnConfig: AutoRecallConfig = {
      ...DEFAULT_AUTO_RECALL_CONFIG,
      applyFirstTurnWaitToChildThreads: true,
      schedule: {
        kind: "every-turn",
        firstTurn: { mode: "custom", strategy: "recall", waitCapMs: 20000 },
        subsequentTurns: {
          strategy: "prewarmed",
          joinTimeoutMs: 0,
          lateDelivery: "next-turn",
        },
      },
    };

    expect(shouldPrewarmSubsequentTurns(customFirstTurnConfig)).toBe(true);
    expect(hasFirstTurnWaitBehavior(customFirstTurnConfig)).toBe(true);
    expect(formatAutoRecallModeLabel(customFirstTurnConfig)).toBe("Async Background · Turn 1 20s");

    // Top-level Turn 1 waits 20s
    expect(
      resolveTurnRecallPlan(customFirstTurnConfig, {
        isFirstTurn: true,
        isChildThread: false,
        oneShotRecall: false,
      }),
    ).toEqual({
      kind: "prewarmed",
      waitCapMs: 20000,
      lateDelivery: "next-turn",
      storeInThreadSlotOnOverflow: true,
    });

    // Top-level Turn 2+ uses normal 0s cap
    expect(
      resolveTurnRecallPlan(customFirstTurnConfig, {
        isFirstTurn: false,
        isChildThread: false,
        oneShotRecall: false,
      }),
    ).toEqual({
      kind: "prewarmed",
      waitCapMs: 0,
      lateDelivery: "next-turn",
      storeInThreadSlotOnOverflow: true,
    });

    // Child thread inherits default true -> waits 20s; per-child override false -> uses 0s
    expect(
      resolveEffectiveFirstTurnWait(customFirstTurnConfig, { isChildThread: true }),
    ).toBe(true);
    expect(
      resolveTurnRecallPlan(customFirstTurnConfig, {
        isFirstTurn: true,
        isChildThread: true,
        firstTurnWaitOverride: false,
        oneShotRecall: false,
      }),
    ).toEqual({
      kind: "prewarmed",
      waitCapMs: 0,
      lateDelivery: "next-turn",
      storeInThreadSlotOnOverflow: true,
    });

    // When global child default is false, explicit child override true re-enables Turn-1 20s wait
    const childDefaultOff: AutoRecallConfig = {
      ...customFirstTurnConfig,
      applyFirstTurnWaitToChildThreads: false,
    };
    expect(
      resolveTurnRecallPlan(childDefaultOff, {
        isFirstTurn: true,
        isChildThread: true,
        oneShotRecall: false,
      }),
    ).toEqual({
      kind: "prewarmed",
      waitCapMs: 0,
      lateDelivery: "next-turn",
      storeInThreadSlotOnOverflow: true,
    });
    expect(
      resolveTurnRecallPlan(childDefaultOff, {
        isFirstTurn: true,
        isChildThread: true,
        firstTurnWaitOverride: true,
        oneShotRecall: false,
      }),
    ).toEqual({
      kind: "prewarmed",
      waitCapMs: 20000,
      lateDelivery: "next-turn",
      storeInThreadSlotOnOverflow: true,
    });

    // First-turn-only mode disables Turn 2+ recalls AND background pre-warming
    const firstTurnOnly: AutoRecallConfig = {
      ...DEFAULT_AUTO_RECALL_CONFIG,
      applyFirstTurnWaitToChildThreads: true,
      schedule: {
        kind: "first-turn-only",
        firstTurn: { strategy: "recall", waitCapMs: 15000, lateDelivery: "drop" },
      },
    };
    expect(shouldPrewarmSubsequentTurns(firstTurnOnly)).toBe(false);
    expect(formatAutoRecallModeLabel(firstTurnOnly)).toBe("Turn 1 only (15s)");
    expect(
      resolveTurnRecallPlan(firstTurnOnly, {
        isFirstTurn: true,
        isChildThread: false,
        oneShotRecall: false,
      }),
    ).toEqual({
      kind: "prewarmed",
      waitCapMs: 15000,
      lateDelivery: "drop",
      storeInThreadSlotOnOverflow: false,
    });
    expect(
      resolveTurnRecallPlan(firstTurnOnly, {
        isFirstTurn: false,
        isChildThread: false,
        oneShotRecall: false,
      }),
    ).toEqual({ kind: "skip" });
    // Child opting out of Turn-1 wait on first-turn-only (drop) skips completely
    expect(
      resolveTurnRecallPlan(firstTurnOnly, {
        isFirstTurn: true,
        isChildThread: true,
        firstTurnWaitOverride: false,
        oneShotRecall: false,
      }),
    ).toEqual({ kind: "skip" });

    // First-turn-only with lateDelivery: "next-turn" caches late Turn-1 recall and uses attach-ready-only on Turn 2+
    const firstTurnNextTurn: AutoRecallConfig = {
      ...DEFAULT_AUTO_RECALL_CONFIG,
      schedule: {
        kind: "first-turn-only",
        firstTurn: { strategy: "recall", waitCapMs: 15000, lateDelivery: "next-turn" },
      },
    };
    expect(shouldPrewarmSubsequentTurns(firstTurnNextTurn)).toBe(false);
    expect(
      resolveTurnRecallPlan(firstTurnNextTurn, {
        isFirstTurn: true,
        isChildThread: false,
        oneShotRecall: false,
      }),
    ).toEqual({
      kind: "prewarmed",
      waitCapMs: 15000,
      lateDelivery: "next-turn",
      storeInThreadSlotOnOverflow: true,
    });
    expect(
      resolveTurnRecallPlan(firstTurnNextTurn, {
        isFirstTurn: false,
        isChildThread: false,
        oneShotRecall: false,
      }),
    ).toEqual({ kind: "attach-ready-only" });
  });

  it("never re-queues live running jobs during periodic sweeps and treats injected/steered recall logs as terminal", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "hindsight" });
    const store = createHindsightStore(bb.storage.database(), bb.storage.migrate);

    // 1. Periodic sweep must NOT touch an actively running job (preventing duplicate 15s-requeued fetches!)
    const log = store.appendRecallLog({
      threadId: "thr_slow_1",
      queuedMessageId: "q_1",
      mode: "prewarmed",
      budget: "low",
      query: "Slow 40s recall",
      banks: ["cloud/personal"],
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
    store.upsertRecallJob({
      slot: { kind: "thread", threadId: "thr_slow_1" },
      banksKey: "cloud/personal",
      contentHash: "hash_1",
      query: "Slow 40s recall",
      excludeThreadIds: ["thr_slow_1"],
      allowMidTurnSteer: false,
      storeInThreadSlot: false,
      logId: log.id,
      ttlMs: 120_000,
    });
    const claimed = store.claimNextPendingRecallJob();
    expect(claimed?.status).toBe("running");

    // Periodic sweep runs while job is still actively executing:
    const swept = store.sweepExpiredRecallJobs();
    expect(swept.expiredLogEntries).toEqual([]);
    expect(store.getRecallJob("thread:thr_slow_1")?.status).toBe("running");
    expect(store.claimNextPendingRecallJob()).toBeNull();

    // Only startup recovery re-queues orphaned running jobs (after a process restart/reload):
    const recovered = store.recoverRecallJobsOnStartup();
    expect(recovered.requeuedCount).toBe(1);
    expect(store.getRecallJob("thread:thr_slow_1")?.status).toBe("pending");

    // 2. Delivered recall logs (`injected` / `steered`) are terminal and cannot be downgraded:
    const injected = store.updateRecallLog(log.id, {
      status: "injected",
      injectedCount: 14,
      latencyMs: 41449,
      warmLatencyMs: 41449,
    });
    expect(injected?.status).toBe("injected");
    expect(injected?.injectedAt).not.toBeNull();

    const attemptedDowngrade = store.updateRecallLog(log.id, { status: "superseded" });
    expect(attemptedDowngrade?.status).toBe("injected");
    const attemptedExpire = store.updateRecallLog(log.id, { status: "expired" });
    expect(attemptedExpire?.status).toBe("injected");

    await harness.lifecycle.dispose();
  });

  it("enforces RoutingRule ADT invariants, priority cascade (replace/append/disable), thread precedence, and disabled-bank pruning", async () => {
    // 1. Impossible routing rules rejected at schema boundary:
    // - empty match criteria (no silent wildcard rules)
    expect(
      routingRuleSchema.safeParse({
        id: "r_empty_match",
        name: "Empty match",
        enabled: true,
        match: { projectIds: [], hostIds: [], providerIds: [] },
        action: { kind: "disable" },
      }).success,
    ).toBe(false);
    // - empty configure action (no no-op rules)
    expect(
      routingRuleSchema.safeParse({
        id: "r_empty_action",
        name: "Empty action",
        enabled: true,
        match: { projectIds: ["proj_1"], hostIds: [], providerIds: [] },
        action: { kind: "configure" },
      }).success,
    ).toBe(false);
    // - empty append bank list
    expect(
      routingRuleSchema.safeParse({
        id: "r_empty_append",
        name: "Empty append",
        enabled: true,
        match: { projectIds: ["proj_1"], hostIds: [], providerIds: [] },
        action: {
          kind: "configure",
          recallBanks: { mode: "append", banks: [] },
        },
      }).success,
    ).toBe(false);

    // 2. Priority evaluation & replace/append cascading:
    const defaults: GlobalDefaults = {
      hasConfiguredServer: true,
      defaultServerId: "cloud",
      timeoutMs: 10000,
      autoRecall: true,
      autoRetain: true,
      recallBudget: "mid",
      reflectBudget: "mid",
      defaultRecallBanks: ["cloud/general"],
      defaultRetainBanks: ["cloud/general"],
      serverSyncIntervalMinutes: 15,
    };

    const rules: RoutingRule[] = [
      {
        id: "r_secrets",
        name: "Secrets repo off",
        enabled: true,
        match: { projectIds: ["proj_secrets"], hostIds: [], providerIds: [] },
        action: { kind: "disable" },
      },
      {
        id: "r_game_append",
        name: "Game project append",
        enabled: true,
        match: { projectIds: ["proj_game"], hostIds: [], providerIds: [] },
        action: {
          kind: "configure",
          recallBanks: { mode: "append", banks: ["cloud/game"] },
          firstTurnWait: false,
        },
      },
      {
        id: "r_work_host",
        name: "Work machine",
        enabled: true,
        match: { projectIds: [], hostIds: ["host_work"], providerIds: ["codex", "pi"] },
        action: {
          kind: "configure",
          recallBanks: { mode: "replace", banks: ["work/team"] },
          retainBanks: { mode: "replace", banks: ["work/team"] },
          autoRetain: false,
        },
      },
    ];

    // Rule #1 disables proj_secrets unless explicitly re-enabled by thread override
    const secretsResolved = resolveThreadConfig(defaults, {}, {
      routingRules: rules,
      target: { projectId: "proj_secrets", hostId: "host_work", providerId: "codex" },
    });
    expect(secretsResolved.enabled).toBe(false);
    expect(secretsResolved.matchedRules).toEqual([{ id: "r_secrets", name: "Secrets repo off" }]);

    const secretsOverridden = resolveThreadConfig(defaults, { enabled: true }, {
      routingRules: rules,
      target: { projectId: "proj_secrets", hostId: "host_work", providerId: "codex" },
    });
    expect(secretsOverridden.enabled).toBe(true);

    // Rule #2 (append cloud/game) + Rule #3 (replace work/team on host_work + codex) cascade cleanly!
    const cascaded = resolveThreadConfig(defaults, {}, {
      routingRules: rules,
      target: { projectId: "proj_game", hostId: "host_work", providerId: "codex" },
    });
    expect(cascaded.recallBanks).toEqual(["work/team", "cloud/game"]);
    expect(cascaded.retainBanks).toEqual(["work/team"]);
    expect(cascaded.autoRetain).toBe(false);
    expect(cascaded.firstTurnWait).toBe(false);
    expect(cascaded.matchedRules).toEqual([
      { id: "r_game_append", name: "Game project append" },
      { id: "r_work_host", name: "Work machine" },
    ]);

    // Thread override still beats matching routing rules
    const threadWins = resolveThreadConfig(
      defaults,
      { recallBanks: ["cloud/custom"], autoRetain: true },
      {
        routingRules: rules,
        target: { projectId: "proj_game", hostId: "host_work", providerId: "codex" },
      },
    );
    expect(threadWins.recallBanks).toEqual(["cloud/custom"]);
    expect(threadWins.autoRetain).toBe(true);

    // 3. Disabling a bank prunes it from routing rules without leaving invalid empty append rules!
    const { bb, harness } = createFakePluginHost({ pluginId: "hindsight" });
    const store = createHindsightStore(bb.storage.database(), bb.storage.migrate);
    store.upsertServer({
      id: "cloud",
      name: "Cloud",
      apiUrl: "https://cloud.example",
      timeoutMs: 10000,
      isDefault: true,
    });
    store.setRoutingRules([
      {
        id: "r_only_game",
        name: "Only append game",
        enabled: true,
        match: { projectIds: ["proj_game"], hostIds: [], providerIds: [] },
        action: {
          kind: "configure",
          recallBanks: { mode: "append", banks: ["cloud/game"] },
        },
      },
      {
        id: "r_multi",
        name: "Multi append",
        enabled: true,
        match: { projectIds: ["proj_game"], hostIds: [], providerIds: [] },
        action: {
          kind: "configure",
          recallBanks: { mode: "append", banks: ["cloud/game", "cloud/general"] },
        },
      },
    ]);

    store.setBankEnabled("cloud", "game", false);
    const remaining = store.getRoutingRules();
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.id).toBe("r_multi");
    expect(remaining[0]!.action).toEqual({
      kind: "configure",
      recallBanks: { mode: "append", banks: ["cloud/general"] },
    });

    await harness.lifecycle.dispose();
  });
});
