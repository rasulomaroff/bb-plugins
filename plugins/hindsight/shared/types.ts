import { z } from "zod";

/**
 * Shared domain schemas, constants, and pure helpers used by both the backend
 * (server.ts / core / surfaces) and the frontend (ui/).
 *
 * Keeping realtime channel names and pure formatting helpers here ensures the
 * frontend bundle can import types from shared/rpc.ts without pulling in any
 * server-only code.
 */

export const REALTIME_CHANNELS = {
  /** Broadcast whenever servers, settings, default banks, cached banks, providers, or mentions change. */
  STATE_UPDATED: "state-updated",
  /** Broadcast whenever a specific thread's Hindsight overrides change. */
  THREAD_CONFIG_UPDATED: "thread-config-updated",
  /** Broadcast whenever a thread's recall log receives a new entry or is cleared. */
  RECALL_LOG_UPDATED: "recall-log-updated",
  /** Broadcast whenever the durable retain outbox changes (enqueue, retry, sent, failed, blocked, cleared). */
  RETAIN_OUTBOX_UPDATED: "retain-outbox-updated",
} as const;

/** Separator between serverId and bankId in canonical BankRef strings (`<serverId>/<bankId>`). */
export const BANK_REF_SEPARATOR = "/";

/**
 * Branded canonical bank reference (`<serverId>/<bankId>`).
 * Use `formatBankRef` / `asBankRef` / `bankRefSchema` to construct or parse.
 */
export type BankRef = string & { readonly __brand: "BankRef" };

/** Branded Hindsight server identifier slug. */
export type ServerId = string & { readonly __brand: "ServerId" };

/** Trim, drop blanks, and deduplicate string identifiers while preserving order. */
export function normalizeStringIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** Build a canonical `<serverId>/<bankId>` BankRef value object. */
export function formatBankRef(serverId: string, bankId: string): BankRef {
  return `${serverId.trim()}${BANK_REF_SEPARATOR}${bankId.trim()}` as BankRef;
}

/**
 * Parse a BankRef (`<serverId>/<bankId>`) or bare bank ID (`<bankId>`).
 * When bare and `fallbackServerId` is provided, binds it to that default server.
 */
export function parseBankRef(
  raw: string,
  fallbackServerId?: string | null,
): { serverId: string; bankId: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const sepIndex = trimmed.indexOf(BANK_REF_SEPARATOR);
  if (sepIndex !== -1) {
    const serverId = trimmed.slice(0, sepIndex).trim();
    const bankId = trimmed.slice(sepIndex + 1).trim();
    if (!serverId || !bankId) return null;
    return { serverId, bankId };
  }
  const fallback = fallbackServerId?.trim();
  if (!fallback) return null;
  return { serverId: fallback, bankId: trimmed };
}

/** Parse and return a branded canonical `BankRef`, or `null` if invalid/unqualified. */
export function asBankRef(raw: string, fallbackServerId?: string | null): BankRef | null {
  const parsed = parseBankRef(raw, fallbackServerId);
  return parsed ? formatBankRef(parsed.serverId, parsed.bankId) : null;
}

/** Extract the bare bank ID portion of a BankRef (or return the input if already bare). */
export function extractBankId(ref: string): string {
  const trimmed = ref.trim();
  const sepIndex = trimmed.indexOf(BANK_REF_SEPARATOR);
  return sepIndex === -1 ? trimmed : trimmed.slice(sepIndex + 1).trim();
}

/**
 * Trim, drop blanks, optionally qualify bare IDs against `fallbackServerId`,
 * and deduplicate BankRefs while preserving selection order.
 */
export function normalizeBankRefs(
  refs: readonly string[],
  fallbackServerId?: string | null,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const fallback = fallbackServerId?.trim() || null;

  for (const raw of refs) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const sepIndex = trimmed.indexOf(BANK_REF_SEPARATOR);
    let canonical: string;
    if (sepIndex !== -1) {
      const serverId = trimmed.slice(0, sepIndex).trim();
      const bankId = trimmed.slice(sepIndex + 1).trim();
      if (!serverId || !bankId) continue;
      canonical = formatBankRef(serverId, bankId);
    } else {
      canonical = fallback ? formatBankRef(fallback, trimmed) : trimmed;
    }
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    out.push(canonical);
  }
  return out;
}

/** Trim, drop blanks, and deduplicate bank references while preserving selection order. */
export function normalizeBankIds(ids: readonly string[]): string[] {
  return normalizeBankRefs(ids);
}

/** Convert a user-facing server name (e.g. "Local Hindsight") into a clean immutable slug. */
export function slugifyServerId(name: string, existingIds: Iterable<string> = []): string {
  const taken = new Set<string>();
  for (const id of existingIds) {
    taken.add(id.toLowerCase());
  }
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "server";

  if (!taken.has(base)) return base;
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${base.slice(0, 43)}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base.slice(0, 36)}-${Date.now().toString(36)}`;
}

/**
 * Parse a Hindsight server URL, detecting single-bank-scoped URLs such as:
 * - `https://host/v1/default/banks/<bankId>` (and subpaths like `/memories/recall`)
 * - `https://host/mcp/<bankId>` (Hindsight single-bank MCP URL)
 * - `https://host/banks/<bankId>` (Web UI bank URL)
 *
 * Preserves any reverse-proxy prefix before the matched suffix (e.g.
 * `https://host/hindsight/v1/default/banks/work` → baseUrl `https://host/hindsight`,
 * scopedBankId `work`).
 */
export function parseServerEndpointUrl(raw: string): {
  baseUrl: string;
  scopedBankId: string | null;
} {
  const trimmed = raw.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { baseUrl: trimmed, scopedBankId: null };
  }

  const pathname = parsed.pathname.replace(/\/+$/, "");
  const patterns = [
    /^(.*)\/v1\/default\/banks\/([^/]+)(?:\/.*)?$/i,
    /^(.*)\/mcp\/([^/]+)(?:\/.*)?$/i,
    /^(.*)\/banks\/([^/]+)(?:\/.*)?$/i,
  ];

  for (const pattern of patterns) {
    const match = pattern.exec(pathname);
    if (!match) continue;
    const prefix = (match[1] ?? "").replace(/\/+$/, "");
    let bankId: string;
    try {
      bankId = decodeURIComponent(match[2] ?? "").trim();
    } catch {
      bankId = (match[2] ?? "").trim();
    }
    if (!bankId) continue;
    return {
      baseUrl: `${parsed.origin}${prefix}`,
      scopedBankId: bankId,
    };
  }

  return {
    baseUrl: `${parsed.origin}${pathname}`,
    scopedBankId: null,
  };
}

export const serverIdSchema = z
  .string()
  .trim()
  .regex(
    /^[a-z0-9][a-z0-9_-]{0,47}$/,
    "Server ID must start with a letter or digit and use only lowercase letters, digits, hyphens, or underscores.",
  );

export const serverUrlSchema = z
  .string()
  .trim()
  .refine(
    (value) => /^https?:\/\/[^\s/$.?#].[^\s]*$/i.test(value),
    "Server URL must be a valid http:// or https:// URL",
  );

export const bankIdSchema = z
  .string()
  .trim()
  .min(1, "Bank reference cannot be empty")
  .max(192, "Bank reference must be at most 192 characters");

export const bankRefSchema = bankIdSchema
  .refine((val) => parseBankRef(val) !== null, "Bank reference must be <serverId>/<bankId>")
  .transform((val) => {
    const parsed = parseBankRef(val)!;
    return formatBankRef(parsed.serverId, parsed.bankId);
  });

export const bankIdListSchema = z
  .array(bankIdSchema)
  .max(32, "At most 32 banks may be selected")
  .transform((ids) => normalizeBankRefs(ids));

export const providerIdListSchema = z
  .array(z.string().trim().min(1).max(128))
  .max(64)
  .transform(normalizeStringIds);

export const mentionSourceIdSchema = z.enum([
  "pages",
  "mental_models",
  "directives",
  "memories",
]);
export type MentionSourceId = z.infer<typeof mentionSourceIdSchema>;

export const mentionSourceDescriptorSchema = z.object({
  id: mentionSourceIdSchema,
  label: z.string(),
  description: z.string(),
  prefix: z.string(),
  defaultEnabled: z.boolean(),
});
export type MentionSourceDescriptor = z.infer<typeof mentionSourceDescriptorSchema>;

/**
 * Strict ADT for `@hindsight` bank scope:
 * - `thread`: search the active thread's Recall banks (or defaults)
 * - `all`: search all enabled non-private banks
 * - `custom`: search a guaranteed non-empty custom bank list
 */
export const mentionBankScopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("thread") }),
  z.object({ kind: z.literal("all") }),
  z.object({
    kind: z.literal("custom"),
    banks: bankIdListSchema.refine(
      (banks) => banks.length > 0,
      "Select at least one bank for custom mention bank scope.",
    ),
  }),
]);
export type MentionBankScope = z.infer<typeof mentionBankScopeSchema>;

export const mentionFilterConfigSchema = z.object({
  enabledSources: z
    .array(mentionSourceIdSchema)
    .transform((items) => Array.from(new Set(items))),
  bankScope: mentionBankScopeSchema,
});
export type MentionFilterConfig = z.infer<typeof mentionFilterConfigSchema>;

export const DEFAULT_MENTION_CONFIG: MentionFilterConfig = {
  enabledSources: ["pages", "mental_models"],
  bankScope: { kind: "thread" },
};

/**
 * Anti-corruption decoder: upgrades legacy flat
 * `{ enabledSources, bankScope: "thread" | "all" | "custom", customBanks: [...] }`
 * cleanly into the strict `MentionBankScope` ADT.
 */
export function parseMentionFilterConfig(raw: unknown): MentionFilterConfig {
  const direct = mentionFilterConfigSchema.safeParse(raw);
  if (direct.success) return direct.data;

  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    const sourcesParsed = z
      .array(mentionSourceIdSchema)
      .transform((items) => Array.from(new Set(items)))
      .safeParse(obj.enabledSources);
    const enabledSources = sourcesParsed.success
      ? sourcesParsed.data
      : DEFAULT_MENTION_CONFIG.enabledSources;

    if (typeof obj.bankScope === "string") {
      if (obj.bankScope === "all") {
        return { enabledSources, bankScope: { kind: "all" } };
      }
      if (obj.bankScope === "custom") {
        const banks = Array.isArray(obj.customBanks)
          ? normalizeBankRefs(obj.customBanks.filter((b): b is string => typeof b === "string"))
          : [];
        if (banks.length > 0) {
          return { enabledSources, bankScope: { kind: "custom", banks } };
        }
      }
      return { enabledSources, bankScope: { kind: "thread" } };
    }

    if (obj.bankScope && typeof obj.bankScope === "object") {
      const scopeObj = obj.bankScope as Record<string, unknown>;
      if (scopeObj.kind === "all") return { enabledSources, bankScope: { kind: "all" } };
      if (scopeObj.kind === "custom" && Array.isArray(scopeObj.banks)) {
        const banks = normalizeBankRefs(
          scopeObj.banks.filter((b): b is string => typeof b === "string"),
        );
        if (banks.length > 0) {
          return { enabledSources, bankScope: { kind: "custom", banks } };
        }
      }
      return { enabledSources, bankScope: { kind: "thread" } };
    }
  }

  return DEFAULT_MENTION_CONFIG;
}

export const providerInfoSummarySchema = z.object({
  id: z.string(),
  displayName: z.string(),
  available: z.boolean(),
});
export type ProviderInfoSummary = z.infer<typeof providerInfoSummarySchema>;

export const projectSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(["personal", "standard"]).default("standard"),
});
export type ProjectSummary = z.infer<typeof projectSummarySchema>;

export const hostSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  status: z.enum(["connected", "disconnected"]).default("connected"),
});
export type HostSummary = z.infer<typeof hostSummarySchema>;

// ─────────────────────────────────────────────────────────────────────────────
// Routing Rules (Per-Project / Machine / Provider Strict ADT)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Strict ADT for bank list overrides inside a routing rule:
 * - `replace`: replace inherited bank list with `banks` (empty array intentionally clears)
 * - `append`: append a guaranteed non-empty list of extra banks onto inherited banks
 */
export const bankRuleOverrideSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("replace"),
    banks: bankIdListSchema,
  }),
  z.object({
    mode: z.literal("append"),
    banks: bankIdListSchema.refine(
      (banks) => banks.length > 0,
      "Append bank rule requires at least one bank.",
    ),
  }),
]);
export type BankRuleOverride = z.infer<typeof bankRuleOverrideSchema>;

/**
 * Rule matcher: AND across non-empty dimensions, OR within each list.
 * Must target at least one project, machine, or provider (no silent wildcard rules).
 */
export const routingRuleMatchSchema = z
  .object({
    projectIds: z
      .array(z.string().trim().min(1).max(128))
      .max(64)
      .default([])
      .transform(normalizeStringIds),
    hostIds: z
      .array(z.string().trim().min(1).max(128))
      .max(64)
      .default([])
      .transform(normalizeStringIds),
    providerIds: z
      .array(z.string().trim().min(1).max(128))
      .max(64)
      .default([])
      .transform(normalizeStringIds),
  })
  .refine(
    (m) => m.projectIds.length > 0 || m.hostIds.length > 0 || m.providerIds.length > 0,
    "A routing rule must match at least one project, machine, or provider.",
  );
export type RoutingRuleMatch = z.infer<typeof routingRuleMatchSchema>;

/**
 * Strict ADT for rule action:
 * - `disable`: pauses Hindsight completely for matching threads (carries no bank/toggle fields)
 * - `configure`: overrides one or more settings for matching threads (must override >= 1 field)
 */
export const routingRuleActionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("disable") }),
  z
    .object({
      kind: z.literal("configure"),
      autoRecall: z.boolean().optional(),
      autoRetain: z.boolean().optional(),
      recallBanks: bankRuleOverrideSchema.optional(),
      retainBanks: bankRuleOverrideSchema.optional(),
      firstTurnWait: z.boolean().optional(),
    })
    .refine(
      (a) =>
        a.autoRecall !== undefined ||
        a.autoRetain !== undefined ||
        a.recallBanks !== undefined ||
        a.retainBanks !== undefined ||
        a.firstTurnWait !== undefined,
      "A configure routing rule must override at least one setting.",
    ),
]);
export type RoutingRuleAction = z.infer<typeof routingRuleActionSchema>;

export const routingRuleSchema = z.object({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(80),
  enabled: z.boolean().default(true),
  match: routingRuleMatchSchema,
  action: routingRuleActionSchema,
});
export type RoutingRule = z.infer<typeof routingRuleSchema>;

export const matchedRoutingRuleSchema = z.object({
  id: z.string(),
  name: z.string(),
});
export type MatchedRoutingRule = z.infer<typeof matchedRoutingRuleSchema>;

export const connectionStatusSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("unknown") }),
  z.object({
    status: z.literal("connected"),
    checkedAt: z.string().min(1),
    latencyMs: z.number().nonnegative(),
    database: z.string().nullable(),
    bankCount: z.number().int().nonnegative(),
  }),
  z.object({
    status: z.literal("error"),
    checkedAt: z.string().min(1),
    error: z.string().min(1),
    latencyMs: z.number().nonnegative().nullable(),
  }),
]);
export type ConnectionStatus = z.infer<typeof connectionStatusSchema>;

export const DEFAULT_CONNECTION_STATUS: ConnectionStatus = {
  status: "unknown",
};

/**
 * Anti-corruption decoder: upgrades legacy flat ConnectionStatus rows stored in
 * SQLite (`{ status, checkedAt, latencyMs, database, error, bankCount }`) cleanly.
 */
export function parseConnectionStatus(raw: unknown): ConnectionStatus {
  const direct = connectionStatusSchema.safeParse(raw);
  if (direct.success) return direct.data;

  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    const nowIso = new Date().toISOString();
    const checkedAt =
      typeof obj.checkedAt === "string" && obj.checkedAt.trim() ? obj.checkedAt : nowIso;
    if (obj.status === "connected") {
      return {
        status: "connected",
        checkedAt,
        latencyMs:
          typeof obj.latencyMs === "number" && Number.isFinite(obj.latencyMs) && obj.latencyMs >= 0
            ? obj.latencyMs
            : 0,
        database: typeof obj.database === "string" ? obj.database : null,
        bankCount:
          typeof obj.bankCount === "number" && Number.isInteger(obj.bankCount) && obj.bankCount >= 0
            ? obj.bankCount
            : 0,
      };
    }
    if (obj.status === "error") {
      return {
        status: "error",
        checkedAt,
        error:
          typeof obj.error === "string" && obj.error.trim()
            ? obj.error
            : "Connection failed",
        latencyMs:
          typeof obj.latencyMs === "number" && Number.isFinite(obj.latencyMs) && obj.latencyMs >= 0
            ? obj.latencyMs
            : null,
      };
    }
  }
  return DEFAULT_CONNECTION_STATUS;
}

export const hindsightServerSummarySchema = z.object({
  id: serverIdSchema,
  name: z.string().min(1),
  apiUrl: z.string(),
  /**
   * Optional single-bank scope: set automatically when adding a bank-scoped URL
   * (`/v1/default/banks/<id>`, `/mcp/<id>`, `/banks/<id>`) or manually for
   * bank-scoped API keys where `GET /v1/default/banks` is restricted.
   */
  pinnedBankId: z.string().nullable(),
  hasApiKey: z.boolean(),
  timeoutMs: z.number().int().positive(),
  isDefault: z.boolean(),
  /**
   * Privacy guardrail: when true, this server's banks are excluded from
   * "All cached banks" `@` mentions unless explicitly selected on the thread
   * or custom mention bank list.
   */
  isPrivate: z.boolean(),
  connection: connectionStatusSchema,
});
export type HindsightServerSummary = z.infer<typeof hindsightServerSummarySchema>;

export const hindsightBankSchema = z.object({
  serverId: z.string(),
  bankId: z.string(),
  /** Canonical `<serverId>/<bankId>` target identifier. */
  bankRef: z.string(),
  /** When true, this bank is hidden across Settings pickers, composer popups, and `@` mentions. */
  disabled: z.boolean(),
  name: z.string().nullable(),
  mission: z.string().nullable(),
  factCount: z.number().int().nonnegative().nullable(),
  displayAlias: z.string().nullable(),
  updatedAt: z.string().nullable(),
  lastWriteAt: z.string().nullable(),
});
export type HindsightBank = z.infer<typeof hindsightBankSchema>;

export const hindsightBudgetSchema = z.enum(["low", "mid", "high"]);
export type HindsightBudget = z.infer<typeof hindsightBudgetSchema>;

export const DEFAULT_SERVER_SYNC_INTERVAL_MINUTES = 15;

export const globalDefaultsSchema = z.object({
  hasConfiguredServer: z.boolean(),
  defaultServerId: z.string().nullable(),
  timeoutMs: z.number().int().positive(),
  autoRecall: z.boolean(),
  autoRetain: z.boolean(),
  recallBudget: hindsightBudgetSchema,
  reflectBudget: hindsightBudgetSchema,
  defaultRecallBanks: z.array(z.string()),
  defaultRetainBanks: z.array(z.string()),
  /** Background server/bank refresh interval in minutes (`0` = manual only). */
  serverSyncIntervalMinutes: z
    .number()
    .int()
    .min(0)
    .max(1440)
    .default(DEFAULT_SERVER_SYNC_INTERVAL_MINUTES),
});
export type GlobalDefaults = z.infer<typeof globalDefaultsSchema>;

/**
 * Raw per-thread overrides stored under this plugin's namespace in
 * `thread.pluginMetadata`. Omitted keys inherit from global/project defaults.
 */
export const threadOverridesSchema = z.object({
  enabled: z.boolean().optional(),
  autoRecall: z.boolean().optional(),
  autoRetain: z.boolean().optional(),
  recallBanks: z.array(z.string()).optional(),
  retainBanks: z.array(z.string()).optional(),
  /**
   * Optional per-thread override for whether Turn 1 (`thread.status === "pending"`)
   * waits up to the configured first-turn wait cap. Useful when launching child threads
   * or starting a fresh thread that should skip or force Turn-1 waiting.
   */
  firstTurnWait: z.boolean().optional(),
});
export type ThreadHindsightOverrides = z.infer<typeof threadOverridesSchema>;

/**
 * Patch payload sent by the UI or agent RPC when editing a thread's overrides.
 * - `undefined`: leave key untouched
 * - `null`: remove override (revert to inheriting default)
 * - concrete value: set per-thread override
 */
export const threadOverridesPatchSchema = z
  .object({
    enabled: z.boolean().nullable().optional(),
    autoRecall: z.boolean().nullable().optional(),
    autoRetain: z.boolean().nullable().optional(),
    recallBanks: bankIdListSchema.nullable().optional(),
    retainBanks: bankIdListSchema.nullable().optional(),
    firstTurnWait: z.boolean().nullable().optional(),
  })
  .strict();
export type ThreadOverridesPatch = z.infer<typeof threadOverridesPatchSchema>;

export const resolvedThreadConfigSchema = z.object({
  enabled: z.boolean(),
  autoRecall: z.boolean(),
  autoRetain: z.boolean(),
  recallBanks: z.array(z.string()),
  retainBanks: z.array(z.string()),
  firstTurnWait: z.boolean(),
  overridden: z.object({
    enabled: z.boolean(),
    autoRecall: z.boolean(),
    autoRetain: z.boolean(),
    recallBanks: z.boolean(),
    retainBanks: z.boolean(),
    firstTurnWait: z.boolean(),
  }),
  hasAnyOverride: z.boolean(),
  /** Ordered list of enabled routing rules that matched this thread context. */
  matchedRules: z.array(matchedRoutingRuleSchema).default([]),
});
export type ResolvedThreadConfig = z.infer<typeof resolvedThreadConfigSchema>;

export const autoRecallModeSchema = z.enum(["prewarmed", "recall", "reflect"]);
export type AutoRecallMode = z.infer<typeof autoRecallModeSchema>;

export const recallFactTypeSchema = z.enum(["observation", "world", "experience"]);
export type RecallFactType = z.infer<typeof recallFactTypeSchema>;

export const ALL_RECALL_FACT_TYPES: readonly RecallFactType[] = [
  "observation",
  "world",
  "experience",
] as const;

export const firstTurnOnlyPolicySchema = z.discriminatedUnion("strategy", [
  z.object({
    strategy: z.literal("recall"),
    waitCapMs: z.number().int().min(1000).max(120000),
    lateDelivery: z.enum(["next-turn", "mid-turn-steer", "drop"]),
  }),
  z.object({
    strategy: z.literal("reflect"),
    waitCapMs: z.number().int().min(1000).max(120000),
    fallbackToRecall: z.boolean(),
  }),
]);
export type FirstTurnOnlyPolicy = z.infer<typeof firstTurnOnlyPolicySchema>;

export const everyTurnFirstTurnSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("inherit") }),
  z.object({
    mode: z.literal("custom"),
    strategy: z.enum(["recall", "reflect"]),
    waitCapMs: z.number().int().min(1000).max(120000),
  }),
]);
export type EveryTurnFirstTurnPolicy = z.infer<typeof everyTurnFirstTurnSchema>;

export const subsequentTurnsPolicySchema = z.discriminatedUnion("strategy", [
  z.object({
    strategy: z.literal("prewarmed"),
    joinTimeoutMs: z.number().int().min(0).max(15000),
    lateDelivery: z.enum(["next-turn", "mid-turn-steer"]),
  }),
  z.object({ strategy: z.literal("sync-recall") }),
  z.object({ strategy: z.literal("sync-reflect") }),
]);
export type SubsequentTurnsPolicy = z.infer<typeof subsequentTurnsPolicySchema>;

export const recallScheduleSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("first-turn-only"),
    firstTurn: firstTurnOnlyPolicySchema,
  }),
  z.object({
    kind: z.literal("every-turn"),
    firstTurn: everyTurnFirstTurnSchema,
    subsequentTurns: subsequentTurnsPolicySchema,
  }),
]);
export type RecallSchedule = z.infer<typeof recallScheduleSchema>;

export const autoRecallConfigSchema = z.object({
  schedule: recallScheduleSchema,
  applyFirstTurnWaitToChildThreads: z.boolean().default(true),
  budget: hindsightBudgetSchema,
  recallTypes: z.array(recallFactTypeSchema).default(["observation"]),
  maxTokens: z.number().int().min(256).max(16384),
  maxInjectedChars: z.number().int().min(500).max(24000),
  minScore: z.number().min(0).max(1).nullable(),
  dedupeWindowTurns: z.number().int().min(0).max(20),
  excludeCurrentThread: z.boolean().default(true),
  timeoutMs: z.number().int().min(3000).max(120000),
});
export type AutoRecallConfig = z.infer<typeof autoRecallConfigSchema>;

export const DEFAULT_AUTO_RECALL_CONFIG: AutoRecallConfig = {
  schedule: {
    kind: "every-turn",
    firstTurn: { mode: "inherit" },
    subsequentTurns: {
      strategy: "prewarmed",
      joinTimeoutMs: 3000,
      lateDelivery: "next-turn",
    },
  },
  applyFirstTurnWaitToChildThreads: true,
  budget: "low",
  recallTypes: ["observation"],
  maxTokens: 2048,
  maxInjectedChars: 6000,
  minScore: null,
  dedupeWindowTurns: 5,
  excludeCurrentThread: true,
  timeoutMs: 30000,
};

/**
 * Anti-corruption decoder: transparently migrates legacy flat AutoRecallConfig rows
 * (`{ mode, joinTimeoutMs, injectMidTurnSteer, ... }`) into the strict `RecallSchedule` ADT.
 */
export function parseAutoRecallConfig(raw: unknown): AutoRecallConfig {
  const direct = autoRecallConfigSchema.safeParse(raw);
  if (direct.success) return direct.data;

  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    const clampInt = (val: unknown, min: number, max: number, fallback: number): number => {
      if (typeof val !== "number" || !Number.isFinite(val)) return fallback;
      return Math.max(min, Math.min(max, Math.round(val)));
    };
    const legacyMode =
      obj.mode === "recall" || obj.mode === "reflect" || obj.mode === "prewarmed"
        ? obj.mode
        : "prewarmed";
    const joinTimeoutMs = clampInt(obj.joinTimeoutMs, 0, 15000, 3000);
    const lateDelivery: "next-turn" | "mid-turn-steer" =
      obj.injectMidTurnSteer === true ? "mid-turn-steer" : "next-turn";

    const schedule: RecallSchedule =
      legacyMode === "recall"
        ? {
            kind: "every-turn",
            firstTurn: { mode: "inherit" },
            subsequentTurns: { strategy: "sync-recall" },
          }
        : legacyMode === "reflect"
          ? {
              kind: "every-turn",
              firstTurn: { mode: "inherit" },
              subsequentTurns: { strategy: "sync-reflect" },
            }
          : {
              kind: "every-turn",
              firstTurn: { mode: "inherit" },
              subsequentTurns: {
                strategy: "prewarmed",
                joinTimeoutMs,
                lateDelivery,
              },
            };

    const budgetParsed = hindsightBudgetSchema.safeParse(obj.budget);
    const recallTypesParsed = z.array(recallFactTypeSchema).safeParse(obj.recallTypes);
    const minScore =
      typeof obj.minScore === "number" &&
      Number.isFinite(obj.minScore) &&
      obj.minScore >= 0 &&
      obj.minScore <= 1
        ? obj.minScore
        : null;

    const migrated = autoRecallConfigSchema.safeParse({
      schedule,
      applyFirstTurnWaitToChildThreads:
        typeof obj.applyFirstTurnWaitToChildThreads === "boolean"
          ? obj.applyFirstTurnWaitToChildThreads
          : true,
      budget: budgetParsed.success ? budgetParsed.data : DEFAULT_AUTO_RECALL_CONFIG.budget,
      recallTypes: recallTypesParsed.success
        ? recallTypesParsed.data
        : DEFAULT_AUTO_RECALL_CONFIG.recallTypes,
      maxTokens: clampInt(obj.maxTokens, 256, 16384, DEFAULT_AUTO_RECALL_CONFIG.maxTokens),
      maxInjectedChars: clampInt(
        obj.maxInjectedChars,
        500,
        24000,
        DEFAULT_AUTO_RECALL_CONFIG.maxInjectedChars,
      ),
      minScore,
      dedupeWindowTurns: clampInt(
        obj.dedupeWindowTurns,
        0,
        20,
        DEFAULT_AUTO_RECALL_CONFIG.dedupeWindowTurns,
      ),
      excludeCurrentThread:
        typeof obj.excludeCurrentThread === "boolean"
          ? obj.excludeCurrentThread
          : DEFAULT_AUTO_RECALL_CONFIG.excludeCurrentThread,
      timeoutMs: clampInt(obj.timeoutMs, 3000, 120000, DEFAULT_AUTO_RECALL_CONFIG.timeoutMs),
    });
    if (migrated.success) return migrated.data;
  }

  return DEFAULT_AUTO_RECALL_CONFIG;
}

export type TurnRecallPlan =
  | { readonly kind: "skip" }
  | { readonly kind: "attach-ready-only" }
  | {
      readonly kind: "prewarmed";
      readonly waitCapMs: number;
      readonly lateDelivery: "next-turn" | "mid-turn-steer" | "drop";
      readonly storeInThreadSlotOnOverflow: boolean;
    }
  | { readonly kind: "sync-recall"; readonly waitCapMs: number }
  | { readonly kind: "sync-reflect"; readonly waitCapMs: number; readonly fallbackToRecall: boolean };

export function shouldPrewarmSubsequentTurns(config: AutoRecallConfig): boolean {
  return (
    config.schedule.kind === "every-turn" &&
    config.schedule.subsequentTurns.strategy === "prewarmed"
  );
}

export function hasFirstTurnWaitBehavior(config: AutoRecallConfig): boolean {
  return (
    config.schedule.kind === "first-turn-only" ||
    config.schedule.firstTurn.mode === "custom"
  );
}

export function resolveEffectiveFirstTurnWait(
  config: Pick<AutoRecallConfig, "applyFirstTurnWaitToChildThreads">,
  opts: { isChildThread: boolean; override?: boolean },
): boolean {
  if (typeof opts.override === "boolean") return opts.override;
  return opts.isChildThread ? config.applyFirstTurnWaitToChildThreads : true;
}

export function resolveTurnRecallPlan(
  config: AutoRecallConfig,
  ctx: {
    isFirstTurn: boolean;
    isChildThread: boolean;
    firstTurnWaitOverride?: boolean;
    oneShotRecall: boolean;
  },
): TurnRecallPlan {
  if (ctx.oneShotRecall) {
    const isReflect =
      config.schedule.kind === "first-turn-only"
        ? config.schedule.firstTurn.strategy === "reflect"
        : config.schedule.subsequentTurns.strategy === "sync-reflect";
    return isReflect
      ? { kind: "sync-reflect", waitCapMs: config.timeoutMs, fallbackToRecall: true }
      : { kind: "sync-recall", waitCapMs: config.timeoutMs };
  }

  const allowFirstTurnWait = resolveEffectiveFirstTurnWait(config, {
    isChildThread: ctx.isChildThread,
    override: ctx.firstTurnWaitOverride,
  });

  if (config.schedule.kind === "first-turn-only") {
    const ft = config.schedule.firstTurn;
    if (!ctx.isFirstTurn) {
      return ft.strategy === "recall" && ft.lateDelivery === "next-turn"
        ? { kind: "attach-ready-only" }
        : { kind: "skip" };
    }
    if (!allowFirstTurnWait) {
      if (ft.strategy === "recall" && ft.lateDelivery === "mid-turn-steer") {
        return {
          kind: "prewarmed",
          waitCapMs: 0,
          lateDelivery: "mid-turn-steer",
          storeInThreadSlotOnOverflow: false,
        };
      }
      return { kind: "skip" };
    }
    if (ft.strategy === "reflect") {
      return {
        kind: "sync-reflect",
        waitCapMs: ft.waitCapMs,
        fallbackToRecall: ft.fallbackToRecall,
      };
    }
    return {
      kind: "prewarmed",
      waitCapMs: ft.waitCapMs,
      lateDelivery: ft.lateDelivery,
      storeInThreadSlotOnOverflow: ft.lateDelivery === "next-turn",
    };
  }

  const sub = config.schedule.subsequentTurns;
  if (ctx.isFirstTurn && config.schedule.firstTurn.mode === "custom" && allowFirstTurnWait) {
    const ft = config.schedule.firstTurn;
    if (ft.strategy === "reflect") {
      return { kind: "sync-reflect", waitCapMs: ft.waitCapMs, fallbackToRecall: true };
    }
    if (sub.strategy === "prewarmed") {
      return {
        kind: "prewarmed",
        waitCapMs: ft.waitCapMs,
        lateDelivery: sub.lateDelivery,
        storeInThreadSlotOnOverflow: true,
      };
    }
    return { kind: "sync-recall", waitCapMs: ft.waitCapMs };
  }

  if (sub.strategy === "prewarmed") {
    return {
      kind: "prewarmed",
      waitCapMs: sub.joinTimeoutMs,
      lateDelivery: sub.lateDelivery,
      storeInThreadSlotOnOverflow: true,
    };
  }
  if (sub.strategy === "sync-reflect") {
    return { kind: "sync-reflect", waitCapMs: config.timeoutMs, fallbackToRecall: true };
  }
  return { kind: "sync-recall", waitCapMs: config.timeoutMs };
}

export function formatAutoRecallModeLabel(config: AutoRecallConfig): string {
  if (config.schedule.kind === "first-turn-only") {
    const secs = Math.round(config.schedule.firstTurn.waitCapMs / 1000);
    return config.schedule.firstTurn.strategy === "reflect"
      ? `Turn 1 Reflect (${secs}s)`
      : `Turn 1 only (${secs}s)`;
  }
  const sub = config.schedule.subsequentTurns;
  const base =
    sub.strategy === "prewarmed"
      ? "Async Background"
      : sub.strategy === "sync-reflect"
        ? "Sync Reflect"
        : "Sync Recall";
  if (config.schedule.firstTurn.mode === "custom") {
    const secs = Math.round(config.schedule.firstTurn.waitCapMs / 1000);
    return `${base} · Turn 1 ${secs}s`;
  }
  return base;
}

export const secretGuardModeSchema = z.enum(["redact", "block", "off"]);
export type SecretGuardMode = z.infer<typeof secretGuardModeSchema>;

export const RETAIN_TAG_PLACEHOLDERS = [
  { key: "provider", token: "{provider}", example: "claude-code", description: "BB agent provider ID" },
  { key: "machine", token: "{machine}", example: "workstation", description: "Execution machine where the agent runs" },
  { key: "client", token: "{client}", example: "Mac", description: "Connected client device you talk from" },
  { key: "os", token: "{os}", example: "linux", description: "Execution host OS identifier or family" },
  { key: "project", token: "{project}", example: "my-repo", description: "BB project name" },
  { key: "branch", token: "{branch}", example: "main", description: "Active Git branch name" },
  { key: "workspace", token: "{workspace}", example: "my-repo", description: "Workspace folder name" },
  { key: "thread", token: "{thread}", example: "thr_abc123", description: "BB thread ID (used for current-thread exclusion)" },
] as const;

export const retainToolCallsPolicySchema = z.discriminatedUnion("enabled", [
  z.object({ enabled: z.literal(false) }),
  z.object({
    enabled: z.literal(true),
    maxArgChars: z.number().int().min(40).max(1000).default(180),
  }),
]);
export type RetainToolCallsPolicy = z.infer<typeof retainToolCallsPolicySchema>;

export const autoRetainConfigSchema = z.object({
  secretGuard: secretGuardModeSchema.default("redact"),
  toolCalls: retainToolCallsPolicySchema.default({ enabled: true, maxArgChars: 180 }),
  maxContentChars: z.number().int().min(1000).max(64000).default(16000),
  tagTemplates: z.array(z.string().trim().min(1).max(128)).max(24).default([
    "agent:{provider}",
    "machine:{machine}",
    "client:{client}",
    "project:{project}",
    "thread:{thread}",
  ]),
  retainSource: z.string().trim().min(1).max(48).default("bb"),
  maxRetries: z.number().int().min(1).max(20).default(6),
  flushOnArchiveOrDelete: z.boolean().default(true),
});
export type AutoRetainConfig = z.infer<typeof autoRetainConfigSchema>;

export const DEFAULT_AUTO_RETAIN_CONFIG: AutoRetainConfig = {
  secretGuard: "redact",
  toolCalls: { enabled: true, maxArgChars: 180 },
  maxContentChars: 16000,
  tagTemplates: [
    "agent:{provider}",
    "machine:{machine}",
    "client:{client}",
    "project:{project}",
    "thread:{thread}",
  ],
  retainSource: "bb",
  maxRetries: 6,
  flushOnArchiveOrDelete: true,
};

/**
 * Anti-corruption decoder: upgrades legacy flat AutoRetainConfig
 * (`{ includeToolCalls, maxToolArgChars, ... }`) cleanly into strict `toolCalls` ADT.
 */
export function parseAutoRetainConfig(raw: unknown): AutoRetainConfig {
  if (raw && typeof raw === "object" && "toolCalls" in (raw as Record<string, unknown>)) {
    const direct = autoRetainConfigSchema.safeParse(raw);
    if (direct.success) return direct.data;
  }

  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    const includeToolCalls =
      typeof obj.includeToolCalls === "boolean" ? obj.includeToolCalls : true;
    const maxArgChars =
      typeof obj.maxToolArgChars === "number" && Number.isFinite(obj.maxToolArgChars)
        ? Math.max(40, Math.min(1000, Math.round(obj.maxToolArgChars)))
        : 180;
    const toolCalls: RetainToolCallsPolicy = includeToolCalls
      ? { enabled: true, maxArgChars }
      : { enabled: false };

    const migrated = autoRetainConfigSchema.safeParse({
      secretGuard: obj.secretGuard ?? DEFAULT_AUTO_RETAIN_CONFIG.secretGuard,
      toolCalls,
      maxContentChars: obj.maxContentChars ?? DEFAULT_AUTO_RETAIN_CONFIG.maxContentChars,
      tagTemplates: obj.tagTemplates ?? DEFAULT_AUTO_RETAIN_CONFIG.tagTemplates,
      retainSource: obj.retainSource ?? DEFAULT_AUTO_RETAIN_CONFIG.retainSource,
      maxRetries: obj.maxRetries ?? DEFAULT_AUTO_RETAIN_CONFIG.maxRetries,
      flushOnArchiveOrDelete:
        obj.flushOnArchiveOrDelete ?? DEFAULT_AUTO_RETAIN_CONFIG.flushOnArchiveOrDelete,
    });
    if (migrated.success) return migrated.data;
  }

  return DEFAULT_AUTO_RETAIN_CONFIG;
}

export const retainOutboxStatusSchema = z.enum([
  "pending",
  "retrying",
  "sent",
  "failed",
  "blocked",
]);
export type RetainOutboxStatus = z.infer<typeof retainOutboxStatusSchema>;

export const retainOutboxDeliverySchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("pending"),
    attempts: z.number().int().nonnegative(),
    maxAttempts: z.number().int().positive(),
  }),
  z.object({
    status: z.literal("retrying"),
    attempts: z.number().int().positive(),
    maxAttempts: z.number().int().positive(),
    nextRetryAt: z.string().min(1),
    lastError: z.string().min(1),
  }),
  z.object({
    status: z.literal("sent"),
    attempts: z.number().int().positive(),
    maxAttempts: z.number().int().positive(),
    sentAt: z.string().min(1),
    remoteOperationId: z.string().nullable(),
  }),
  z.object({
    status: z.literal("failed"),
    attempts: z.number().int().positive(),
    maxAttempts: z.number().int().positive(),
    lastError: z.string().min(1),
  }),
  z.object({
    status: z.literal("blocked"),
    attempts: z.number().int().nonnegative(),
    maxAttempts: z.number().int().positive(),
    lastError: z.string().min(1),
  }),
]);
export type RetainOutboxDelivery = z.infer<typeof retainOutboxDeliverySchema>;

export const retainOutboxItemSchema = z.object({
  id: z.number().int().positive(),
  operationId: z.string(),
  threadId: z.string(),
  threadTitle: z.string().nullable(),
  turnKey: z.string(),
  bankRef: z.string(),
  updateMode: z.enum(["append", "replace"]).default("append"),
  delivery: retainOutboxDeliverySchema,
  tags: z.array(z.string()),
  metadata: z.record(z.string(), z.string()),
  content: z.string(),
  contentChars: z.number().int().nonnegative(),
  redactionCount: z.number().int().nonnegative(),
  redactedKinds: z.array(z.string()),
  toolCallCount: z.number().int().nonnegative(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type RetainOutboxItem = z.infer<typeof retainOutboxItemSchema>;

export const retainOutboxSummarySchema = z.object({
  pending: z.number().int().nonnegative(),
  retrying: z.number().int().nonnegative(),
  sent: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  blocked: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
});
export type RetainOutboxSummary = z.infer<typeof retainOutboxSummarySchema>;

export const globalRecallSummarySchema = z.object({
  total: z.number().int().nonnegative(),
  injected: z.number().int().nonnegative(),
  warming: z.number().int().nonnegative(),
  prewarmed: z.number().int().nonnegative(),
  empty: z.number().int().nonnegative(),
  error: z.number().int().nonnegative(),
  avgLatencyMs: z.number().int().nonnegative(),
  totalMemoriesInjected: z.number().int().nonnegative(),
});
export type GlobalRecallSummary = z.infer<typeof globalRecallSummarySchema>;

export const retainWorkerStatusSchema = z.object({
  running: z.boolean(),
  inFlight: z.number().int().nonnegative(),
  lastTickAt: z.string().nullable(),
  nextWakeAt: z.string().nullable(),
});
export type RetainWorkerStatus = z.infer<typeof retainWorkerStatusSchema>;

export const recallLogItemStatusSchema = z.enum(["injected", "deduped", "low-score"]);
export type RecallLogItemStatus = z.infer<typeof recallLogItemStatusSchema>;

export const recallLogItemSchema = z.object({
  id: z.string(),
  bankRef: z.string(),
  text: z.string(),
  type: z.string().nullable(),
  occurredStart: z.string().nullable(),
  mentionedAt: z.string().nullable(),
  provenance: z.string().nullable(),
  score: z.number().nullable(),
  status: recallLogItemStatusSchema,
});
export type RecallLogItem = z.infer<typeof recallLogItemSchema>;

export const recallLogEntryStatusSchema = z.enum([
  "injected",
  "steered",
  "warming",
  "prewarmed",
  "superseded",
  "expired",
  "empty",
  "skipped",
  "error",
]);
export type RecallLogEntryStatus = z.infer<typeof recallLogEntryStatusSchema>;

export const recallLogEntrySchema = z.object({
  id: z.number().int().positive(),
  threadId: z.string(),
  queuedMessageId: z.string().nullable(),
  mode: autoRecallModeSchema,
  budget: hindsightBudgetSchema,
  query: z.string(),
  banks: z.array(z.string()),
  injectedCount: z.number().int().nonnegative(),
  dedupedCount: z.number().int().nonnegative(),
  droppedLowScoreCount: z.number().int().nonnegative(),
  latencyMs: z.number().int().nonnegative(),
  /** Background Hindsight HTTP latency preserved when a prewarmed entry is later injected. */
  warmLatencyMs: z.number().int().nonnegative().nullable().default(null),
  status: recallLogEntryStatusSchema,
  error: z.string().nullable(),
  items: z.array(recallLogItemSchema),
  formattedText: z.string().nullable(),
  createdAt: z.string(),
  /** Last status transition timestamp (e.g. warming -> prewarmed -> injected/superseded/expired). */
  updatedAt: z.string().nullable().default(null),
  /** Timestamp when a prewarmed or synchronous recall was actually injected into a turn. */
  injectedAt: z.string().nullable().default(null),
});
export type RecallLogEntry = z.infer<typeof recallLogEntrySchema>;

export const threadRecallLogResponseSchema = z.object({
  threadId: z.string(),
  entries: z.array(recallLogEntrySchema),
  retainEntries: z.array(retainOutboxItemSchema).default([]),
  servers: z.array(hindsightServerSummarySchema),
  resolved: resolvedThreadConfigSchema,
  autoRecall: autoRecallConfigSchema,
  autoRetain: autoRetainConfigSchema,
});
export type ThreadRecallLogResponse = z.infer<typeof threadRecallLogResponseSchema>;

export const overviewStatsResponseSchema = z.object({
  defaults: globalDefaultsSchema,
  servers: z.array(hindsightServerSummarySchema),
  banks: z.array(hindsightBankSchema),
  autoRecall: autoRecallConfigSchema,
  autoRetain: autoRetainConfigSchema,
  outboxSummary: retainOutboxSummarySchema,
  outboxItems: z.array(retainOutboxItemSchema),
  recallSummary: globalRecallSummarySchema,
  recentRecalls: z.array(recallLogEntrySchema),
  worker: retainWorkerStatusSchema,
});
export type OverviewStatsResponse = z.infer<typeof overviewStatsResponseSchema>;

export const pluginStateResponseSchema = z.object({
  defaults: globalDefaultsSchema,
  servers: z.array(hindsightServerSummarySchema),
  banks: z.array(hindsightBankSchema),
  providers: z.array(providerInfoSummarySchema),
  projects: z.array(projectSummarySchema).default([]),
  hosts: z.array(hostSummarySchema).default([]),
  disabledProviders: z.array(z.string()),
  routingRules: z.array(routingRuleSchema).default([]),
  mentions: mentionFilterConfigSchema,
  mentionSources: z.array(mentionSourceDescriptorSchema),
  autoRecall: autoRecallConfigSchema,
  autoRetain: autoRetainConfigSchema,
});
export type PluginStateResponse = z.infer<typeof pluginStateResponseSchema>;

export const threadConfigResponseSchema = z.object({
  threadId: z.string(),
  /** Whether this thread has never started its first turn (`status === "pending"`). */
  isPendingFirstTurn: z.boolean().default(false),
  /** Whether this thread was spawned as a child of another thread. */
  isChildThread: z.boolean().default(false),
  resolved: resolvedThreadConfigSchema,
  overrides: threadOverridesSchema,
  defaults: globalDefaultsSchema,
  autoRecall: autoRecallConfigSchema,
  servers: z.array(hindsightServerSummarySchema),
  banks: z.array(hindsightBankSchema),
  /** One-shot "Recall next turn" flag when Auto-Recall is off for this thread. */
  recallNextTurn: z.boolean().default(false),
});
export type ThreadConfigResponse = z.infer<typeof threadConfigResponseSchema>;

export const newThreadConfigResponseSchema = z.object({
  projectId: z.string().nullable(),
  resolved: resolvedThreadConfigSchema,
  overrides: threadOverridesSchema,
  defaults: globalDefaultsSchema,
  autoRecall: autoRecallConfigSchema,
  servers: z.array(hindsightServerSummarySchema),
  banks: z.array(hindsightBankSchema),
  /** Staged one-shot "Recall this turn" flag for the next newly created thread. */
  recallNextTurn: z.boolean().default(false),
});
export type NewThreadConfigResponse = z.infer<typeof newThreadConfigResponseSchema>;

/**
 * Format a BankRef for UI display:
 * - Single server (0–1 servers configured): shows plain `<bankId>` (`personal`).
 * - Multi-server (2+ servers configured): shows `<serverName>/<bankId>` (`Local/work`).
 */
export function formatBankRefLabel(
  ref: string,
  servers: readonly Pick<HindsightServerSummary, "id" | "name">[] = [],
): string {
  const trimmed = ref.trim();
  const sepIndex = trimmed.indexOf(BANK_REF_SEPARATOR);
  if (sepIndex === -1) return trimmed;
  const serverId = trimmed.slice(0, sepIndex).trim();
  const bankId = trimmed.slice(sepIndex + 1).trim();
  if (servers.length <= 1) return bankId;
  const server = servers.find((s) => s.id === serverId);
  return `${server?.name ?? serverId}/${bankId}`;
}

export interface ServerFormInput {
  name: string;
  apiUrl: string;
  pinnedBankId?: string;
  apiKey: string;
  clearApiKey?: boolean;
  isDefault: boolean;
  isPrivate: boolean;
}

/**
 * Build a strict JSON-only `addServer` RPC payload with no `undefined` values
 * (BB's RPC boundary rejects objects that carry explicit `undefined` keys).
 */
export function buildAddServerInput(values: ServerFormInput) {
  const pinned = values.pinnedBankId?.trim() ?? "";
  return {
    name: values.name.trim(),
    apiUrl: values.apiUrl.trim(),
    ...(pinned ? { pinnedBankId: pinned } : {}),
    ...(values.apiKey.trim() ? { apiKey: values.apiKey.trim() } : {}),
    ...(values.isDefault ? { isDefault: true } : {}),
    isPrivate: values.isPrivate,
  };
}

/**
 * Build a strict JSON-only `updateServer` RPC payload with no `undefined` values.
 */
export function buildUpdateServerInput(serverId: string, values: ServerFormInput) {
  const pinned = values.pinnedBankId?.trim() ?? "";
  return {
    id: serverId,
    name: values.name.trim(),
    apiUrl: values.apiUrl.trim(),
    pinnedBankId: pinned || null,
    ...(values.apiKey.trim() ? { apiKey: values.apiKey.trim() } : {}),
    ...(values.clearApiKey ? { clearApiKey: true } : {}),
    isDefault: values.isDefault,
    isPrivate: values.isPrivate,
  };
}

/** Compact summary label for composer tooltips and popup headers. */
export function formatThreadSummary(
  resolved: ResolvedThreadConfig,
  servers: readonly Pick<HindsightServerSummary, "id" | "name">[] = [],
): string {
  if (!resolved.enabled) return "Off";
  const recall = resolved.recallBanks;
  const retain = resolved.retainBanks;
  const sameBanks =
    recall.length === retain.length &&
    recall.every((bank, index) => bank === retain[index]);

  if (recall.length === 0 && retain.length === 0) {
    return "No bank";
  }
  if (sameBanks && recall.length === 1) {
    const modeSuffix =
      resolved.autoRecall && resolved.autoRetain
        ? ""
        : resolved.autoRecall
          ? " · recall"
          : resolved.autoRetain
            ? " · retain"
            : " · manual";
    return `${formatBankRefLabel(recall[0]!, servers)}${modeSuffix}`;
  }
  return `${recall.length}↓ ${retain.length}↑`;
}
