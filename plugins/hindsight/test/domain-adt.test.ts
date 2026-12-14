import { describe, expect, it } from "vitest";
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
  shouldPrewarmSubsequentTurns,
  type AutoRecallConfig,
} from "../shared/types.js";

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

    // 3. RecallSchedule: first-turn-only cannot choose next-turn lateDelivery or waitCapMs < 1000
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
            lateDelivery: "next-turn",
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
  });
});
