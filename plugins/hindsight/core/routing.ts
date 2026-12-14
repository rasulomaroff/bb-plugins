import type { BbPluginApi, JsonValue } from "@get-bb/plugin-sdk";
import {
  normalizeBankRefs,
  resolveEffectiveFirstTurnWait,
  type BankRuleOverride,
  type GlobalDefaults,
  type MatchedRoutingRule,
  type ResolvedThreadConfig,
  type RoutingRule,
  type ThreadHindsightOverrides,
  type ThreadOverridesPatch,
} from "../shared/types.js";

/**
 * Bank & Policy Router.
 *
 * Precedence (highest → lowest):
 * 1. Explicit per-thread overrides (`thread.pluginMetadata` / composer popup)
 * 2. Ordered enabled Routing Rules (project / machine / provider matchers)
 * 3. Global Defaults
 */

export interface RoutingTargetContext {
  projectId?: string | null;
  hostId?: string | null;
  providerId?: string | null;
}

const ENV_HOST_CACHE_MAX = 256;
const envHostCache = new Map<string, string | null>();

/**
 * Resolve a thread's execution `hostId` from its `environmentId` (cached per environmentId
 * since an environment's host is immutable). Safely returns `null` if unavailable.
 */
export async function resolveHostIdForEnvironment(
  bb: BbPluginApi,
  environmentId: string | null | undefined,
  signal?: AbortSignal,
): Promise<string | null> {
  const id = environmentId?.trim();
  if (!id) return null;
  if (envHostCache.has(id)) {
    return envHostCache.get(id) ?? null;
  }
  const env = await Promise.resolve()
    .then(() => bb.sdk.environments.get({ environmentId: id, signal }))
    .catch(() => null);
  const hostId = typeof env?.hostId === "string" && env.hostId.trim() ? env.hostId.trim() : null;
  if (envHostCache.size >= ENV_HOST_CACHE_MAX) {
    const oldest = envHostCache.keys().next().value;
    if (oldest !== undefined) envHostCache.delete(oldest);
  }
  if (env) {
    envHostCache.set(id, hostId);
  }
  return hostId;
}

export function routingRuleMatchesTarget(
  rule: RoutingRule,
  target: RoutingTargetContext,
): boolean {
  if (!rule.enabled) return false;
  const { projectIds, hostIds, providerIds } = rule.match;
  if (projectIds.length > 0 && (!target.projectId || !projectIds.includes(target.projectId))) {
    return false;
  }
  if (hostIds.length > 0 && (!target.hostId || !hostIds.includes(target.hostId))) {
    return false;
  }
  if (providerIds.length > 0 && (!target.providerId || !providerIds.includes(target.providerId))) {
    return false;
  }
  return true;
}

interface EvaluatedRoutingRules {
  matchedRules: MatchedRoutingRule[];
  enabled?: boolean;
  autoRecall?: boolean;
  autoRetain?: boolean;
  firstTurnWait?: boolean;
  recallBanks?: string[];
  retainBanks?: string[];
}

function resolveBankCascade(
  overridesInOrder: readonly BankRuleOverride[],
  baseBanks: readonly string[],
  fallbackServer: string | null,
): string[] | undefined {
  if (overridesInOrder.length === 0) return undefined;
  const appended: string[] = [];
  let base: readonly string[] = baseBanks;
  for (const ov of overridesInOrder) {
    if (ov.mode === "replace") {
      base = ov.banks;
      break;
    }
    appended.push(...ov.banks);
  }
  return normalizeBankRefs([...base, ...appended], fallbackServer);
}

export function evaluateRoutingRules(
  rules: readonly RoutingRule[],
  target: RoutingTargetContext,
  defaults: Pick<GlobalDefaults, "defaultRecallBanks" | "defaultRetainBanks" | "defaultServerId">,
): EvaluatedRoutingRules {
  const matchedRules: MatchedRoutingRule[] = [];
  let disabledByRule = false;
  let autoRecall: boolean | undefined;
  let autoRetain: boolean | undefined;
  let firstTurnWait: boolean | undefined;
  const recallCascade: BankRuleOverride[] = [];
  const retainCascade: BankRuleOverride[] = [];
  let recallReplaced = false;
  let retainReplaced = false;

  for (const rule of rules) {
    if (!routingRuleMatchesTarget(rule, target)) continue;
    matchedRules.push({ id: rule.id, name: rule.name });

    if (rule.action.kind === "disable") {
      disabledByRule = true;
      break;
    }

    if (autoRecall === undefined && rule.action.autoRecall !== undefined) {
      autoRecall = rule.action.autoRecall;
    }
    if (autoRetain === undefined && rule.action.autoRetain !== undefined) {
      autoRetain = rule.action.autoRetain;
    }
    if (firstTurnWait === undefined && rule.action.firstTurnWait !== undefined) {
      firstTurnWait = rule.action.firstTurnWait;
    }
    if (!recallReplaced && rule.action.recallBanks !== undefined) {
      recallCascade.push(rule.action.recallBanks);
      if (rule.action.recallBanks.mode === "replace") recallReplaced = true;
    }
    if (!retainReplaced && rule.action.retainBanks !== undefined) {
      retainCascade.push(rule.action.retainBanks);
      if (rule.action.retainBanks.mode === "replace") retainReplaced = true;
    }
  }

  return {
    matchedRules,
    enabled: disabledByRule ? false : undefined,
    autoRecall,
    autoRetain,
    firstTurnWait,
    recallBanks: resolveBankCascade(
      recallCascade,
      defaults.defaultRecallBanks,
      defaults.defaultServerId,
    ),
    retainBanks: resolveBankCascade(
      retainCascade,
      defaults.defaultRetainBanks,
      defaults.defaultServerId,
    ),
  };
}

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
    routingRules?: readonly RoutingRule[];
    target?: RoutingTargetContext;
  },
): ResolvedThreadConfig {
  const ruleEval =
    context?.routingRules && context.routingRules.length > 0 && context.target
      ? evaluateRoutingRules(context.routingRules, context.target, defaults)
      : { matchedRules: [] as MatchedRoutingRule[] };

  const enabled = overrides.enabled ?? ruleEval.enabled ?? true;
  const autoRecall = overrides.autoRecall ?? ruleEval.autoRecall ?? defaults.autoRecall;
  const autoRetain = overrides.autoRetain ?? ruleEval.autoRetain ?? defaults.autoRetain;
  const fallbackServer = defaults.defaultServerId;
  const recallBanks = normalizeBankRefs(
    overrides.recallBanks ?? ruleEval.recallBanks ?? defaults.defaultRecallBanks,
    fallbackServer,
  );
  const retainBanks = normalizeBankRefs(
    overrides.retainBanks ?? ruleEval.retainBanks ?? defaults.defaultRetainBanks,
    fallbackServer,
  );
  const firstTurnWait = resolveEffectiveFirstTurnWait(
    {
      applyFirstTurnWaitToChildThreads:
        context?.applyFirstTurnWaitToChildThreads ?? true,
    },
    {
      isChildThread: context?.isChildThread ?? false,
      override: overrides.firstTurnWait ?? ruleEval.firstTurnWait,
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
    matchedRules: ruleEval.matchedRules,
  };
}
