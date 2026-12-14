import type { JsonValue } from "@get-bb/plugin-sdk";
import {
  normalizeBankRefs,
  resolveEffectiveFirstTurnWait,
  type GlobalDefaults,
  type ResolvedThreadConfig,
  type ThreadHindsightOverrides,
  type ThreadOverridesPatch,
} from "../shared/types.js";

/**
 * Bank & Policy Router.
 *
 * Merges global defaults with per-thread `thread.pluginMetadata` overrides.
 */

export const THREAD_METADATA_KEYS = [
  "enabled",
  "autoRecall",
  "autoRetain",
  "recallBanks",
  "retainBanks",
  "firstTurnWait",
] as const;

function parseStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const strings = value.filter((item): item is string => typeof item === "string");
  return normalizeBankRefs(strings);
}

/**
 * Parse untrusted `thread.pluginMetadata` safely: malformed keys are ignored
 * rather than throwing, so an external edit can never break a thread UI.
 */
export function parseThreadOverrides(raw: unknown): ThreadHindsightOverrides {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const record = raw as Record<string, unknown>;
  const out: ThreadHindsightOverrides = {};

  if (typeof record.enabled === "boolean") out.enabled = record.enabled;
  if (typeof record.autoRecall === "boolean") out.autoRecall = record.autoRecall;
  if (typeof record.autoRetain === "boolean") out.autoRetain = record.autoRetain;
  if (typeof record.firstTurnWait === "boolean") out.firstTurnWait = record.firstTurnWait;

  const recallBanks = parseStringArray(record.recallBanks);
  if (recallBanks !== undefined) out.recallBanks = recallBanks;

  const retainBanks = parseStringArray(record.retainBanks);
  if (retainBanks !== undefined) out.retainBanks = retainBanks;

  return out;
}

/**
 * Translate a UI override patch into atomic `bb.sdk.threads.updatePluginMetadata`
 * `set` and `remove` instructions.
 */
export function buildMetadataUpdate(
  patch: ThreadOverridesPatch,
  defaultServerId?: string | null,
): {
  set: Record<string, JsonValue>;
  remove: string[];
} {
  const set: Record<string, JsonValue> = {};
  const remove: string[] = [];

  for (const key of THREAD_METADATA_KEYS) {
    const value = patch[key];
    if (value === undefined) continue;
    if (value === null) {
      remove.push(key);
    } else if (key === "recallBanks" || key === "retainBanks") {
      set[key] = normalizeBankRefs(value as string[], defaultServerId);
    } else {
      set[key] = value as boolean;
    }
  }

  return { set, remove };
}

/**
 * Resolve effective per-thread Hindsight settings by layering thread overrides
 * over global defaults.
 *
 * Bare legacy bank IDs (e.g. `"personal"`) are transparently canonicalized
 * against `defaults.defaultServerId` (`"cloud/personal"`) so existing threads
 * continue working seamlessly in multi-server mode.
 *
 * Note: `autoRecall` and `autoRetain` keep their underlying boolean value even
 * when `enabled` is false so toggling Hindsight off and back on preserves the
 * user's sub-toggle selections. Runtime hooks in Phases 3-4 check
 * `resolved.enabled && resolved.autoRecall` (and `resolved.enabled && resolved.autoRetain`).
 */
export function resolveThreadConfig(
  defaults: GlobalDefaults,
  overrides: ThreadHindsightOverrides,
  context?: {
    isChildThread?: boolean;
    applyFirstTurnWaitToChildThreads?: boolean;
  },
): ResolvedThreadConfig {
  const enabled = overrides.enabled ?? true;
  const autoRecall = overrides.autoRecall ?? defaults.autoRecall;
  const autoRetain = overrides.autoRetain ?? defaults.autoRetain;
  const fallbackServer = defaults.defaultServerId;
  const recallBanks = normalizeBankRefs(
    overrides.recallBanks ?? defaults.defaultRecallBanks,
    fallbackServer,
  );
  const retainBanks = normalizeBankRefs(
    overrides.retainBanks ?? defaults.defaultRetainBanks,
    fallbackServer,
  );
  const firstTurnWait = resolveEffectiveFirstTurnWait(
    {
      applyFirstTurnWaitToChildThreads:
        context?.applyFirstTurnWaitToChildThreads ?? true,
    },
    {
      isChildThread: context?.isChildThread ?? false,
      override: overrides.firstTurnWait,
    },
  );

  const overridden = {
    enabled: overrides.enabled !== undefined,
    autoRecall: overrides.autoRecall !== undefined,
    autoRetain: overrides.autoRetain !== undefined,
    recallBanks: overrides.recallBanks !== undefined,
    retainBanks: overrides.retainBanks !== undefined,
    firstTurnWait: overrides.firstTurnWait !== undefined,
  };

  const hasAnyOverride =
    overridden.enabled ||
    overridden.autoRecall ||
    overridden.autoRetain ||
    overridden.recallBanks ||
    overridden.retainBanks ||
    overridden.firstTurnWait;

  return {
    enabled,
    autoRecall,
    autoRetain,
    recallBanks,
    retainBanks,
    firstTurnWait,
    overridden,
    hasAnyOverride,
  };
}
