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

/** Build a canonical `<serverId>/<bankId>` reference string. */
export function formatBankRef(serverId: string, bankId: string): string {
  return `${serverId.trim()}${BANK_REF_SEPARATOR}${bankId.trim()}`;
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

export const mentionBankScopeSchema = z.enum(["thread", "all", "custom"]);
export type MentionBankScope = z.infer<typeof mentionBankScopeSchema>;

export const mentionFilterConfigSchema = z.object({
  enabledSources: z
    .array(mentionSourceIdSchema)
    .transform((items) => Array.from(new Set(items))),
  bankScope: mentionBankScopeSchema,
  customBanks: bankIdListSchema,
});
export type MentionFilterConfig = z.infer<typeof mentionFilterConfigSchema>;

export const DEFAULT_MENTION_CONFIG: MentionFilterConfig = {
  enabledSources: ["pages", "mental_models"],
  bankScope: "thread",
  customBanks: [],
};

export const providerInfoSummarySchema = z.object({
  id: z.string(),
  displayName: z.string(),
  available: z.boolean(),
});
export type ProviderInfoSummary = z.infer<typeof providerInfoSummarySchema>;

export const connectionStatusSchema = z.object({
  status: z.enum(["unknown", "connected", "error"]),
  checkedAt: z.string().nullable(),
  latencyMs: z.number().nonnegative().nullable(),
  database: z.string().nullable(),
  error: z.string().nullable(),
  bankCount: z.number().int().nonnegative(),
});
export type ConnectionStatus = z.infer<typeof connectionStatusSchema>;

export const DEFAULT_CONNECTION_STATUS: ConnectionStatus = {
  status: "unknown",
  checkedAt: null,
  latencyMs: null,
  database: null,
  error: null,
  bankCount: 0,
};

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
});
export type ThreadHindsightOverrides = z.infer<typeof threadOverridesSchema>;

/**
 * Patch payload sent by the UI when editing a thread's overrides.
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
  })
  .strict();
export type ThreadOverridesPatch = z.infer<typeof threadOverridesPatchSchema>;

export const resolvedThreadConfigSchema = z.object({
  enabled: z.boolean(),
  autoRecall: z.boolean(),
  autoRetain: z.boolean(),
  recallBanks: z.array(z.string()),
  retainBanks: z.array(z.string()),
  overridden: z.object({
    enabled: z.boolean(),
    autoRecall: z.boolean(),
    autoRetain: z.boolean(),
    recallBanks: z.boolean(),
    retainBanks: z.boolean(),
  }),
  hasAnyOverride: z.boolean(),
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

export const autoRecallConfigSchema = z.object({
  /**
   * - `prewarmed` (default): runs recall asynchronously in the
   *   background without aborting slow banks; waits up to `joinTimeoutMs` (default 3s)
   *   and keeps running in the background so the next turn attaches instantly.
   * - `recall`: sync Hindsight `/memories/recall` before each turn (blocks up to `timeoutMs`).
   * - `reflect`: sync Hindsight `/reflect` before each turn (falls back to recall on error).
   */
  mode: autoRecallModeSchema,
  /** Separate budget for automatic per-turn recall/reflect (independent of agent tool budgets). */
  budget: hindsightBudgetSchema,
  /**
   * Fact types surfaced by auto-recall and `hindsight_recall` when no explicit `types`
   * are passed. Defaults to `["observation"]` for consolidated,
   * deduplicated knowledge without duplicate raw world/experience rows.
   */
  recallTypes: z.array(recallFactTypeSchema).default(["observation"]),
  /** Maximum tokens requested from Hindsight per bank during auto-recall. */
  maxTokens: z.number().int().min(256).max(16384),
  /** Hard character cap on the formatted `<hindsight-memory>` block injected into a turn. */
  maxInjectedChars: z.number().int().min(500).max(24000),
  /** Optional minimum reranker/final relevance score (0–1); null disables score filtering. */
  minScore: z.number().min(0).max(1).nullable(),
  /** Number of previous turns in the same thread to deduplicate already-injected memories against (0 disables). */
  dedupeWindowTurns: z.number().int().min(0).max(20),
  /**
   * Exclude memories tagged `thread:<currentThreadId>` during auto-recall via Hindsight's
   * `tag_groups: [{ not: { tags: ["thread:<id>"], match: "any_strict" } }]` and `include.source_facts`
   * so active threads do not echo what was just retained from their own context window.
   */
  excludeCurrentThread: z.boolean().default(true),
  /**
   * Max wait (ms) before letting a turn proceed in Async Background (`prewarmed`) mode
   * while the recall continues in the background (0 = never wait, default 3000 ms).
   */
  joinTimeoutMs: z.number().int().min(0).max(15000).default(3000),
  /**
   * Experimental: in Async Background (`prewarmed`) mode, if a background recall finishes
   * while the current turn is still `active`, deliver the memories mid-turn via an
   * `agent-only` steer message instead of waiting for the next turn. Off by default
   * because some providers interrupt an active model response on steer.
   */
  injectMidTurnSteer: z.boolean().default(false),
  /** HTTP timeout (ms) for sync recall/reflect and background fetches (default 30000 ms). */
  timeoutMs: z.number().int().min(3000).max(60000),
});
export type AutoRecallConfig = z.infer<typeof autoRecallConfigSchema>;

export const DEFAULT_AUTO_RECALL_CONFIG: AutoRecallConfig = {
  mode: "prewarmed",
  budget: "low",
  recallTypes: ["observation"],
  maxTokens: 2048,
  maxInjectedChars: 6000,
  minScore: null,
  dedupeWindowTurns: 5,
  excludeCurrentThread: true,
  joinTimeoutMs: 3000,
  injectMidTurnSteer: false,
  timeoutMs: 30000,
};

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

export const autoRetainConfigSchema = z.object({
  /** Deterministic local secret guard before persisting or sending turns (`redact` default). */
  secretGuard: secretGuardModeSchema.default("redact"),
  /** Include concise non-Hindsight tool call summaries between User and Assistant blocks. */
  includeToolCalls: z.boolean().default(true),
  /** Maximum characters per retained turn (head+tail truncated if larger). */
  maxContentChars: z.number().int().min(1000).max(64000).default(16000),
  /** Maximum characters per summarized tool call argument snippet. */
  maxToolArgChars: z.number().int().min(40).max(1000).default(180),
  /**
   * `{placeholder}` tag templates attached to retained turns.
   * Empty placeholders are cleanly dropped; static tags pass through verbatim.
   */
  tagTemplates: z.array(z.string().trim().min(1).max(128)).max(24).default([
    "agent:{provider}",
    "machine:{machine}",
    "client:{client}",
    "project:{project}",
    "thread:{thread}",
  ]),
  /** Source metadata label stored on retained items (e.g. `bb`). */
  retainSource: z.string().trim().min(1).max(48).default("bb"),
  /** Maximum delivery attempts per outbox entry before marking as `failed`. */
  maxRetries: z.number().int().min(1).max(20).default(6),
  /** Flush any unretained latest turn when a thread is archived or deleted. */
  flushOnArchiveOrDelete: z.boolean().default(true),
});
export type AutoRetainConfig = z.infer<typeof autoRetainConfigSchema>;

export const DEFAULT_AUTO_RETAIN_CONFIG: AutoRetainConfig = {
  secretGuard: "redact",
  includeToolCalls: true,
  maxContentChars: 16000,
  maxToolArgChars: 180,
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

export const retainOutboxStatusSchema = z.enum([
  "pending",
  "retrying",
  "sent",
  "failed",
  "blocked",
]);
export type RetainOutboxStatus = z.infer<typeof retainOutboxStatusSchema>;

export const retainOutboxItemSchema = z.object({
  id: z.number().int().positive(),
  operationId: z.string(),
  threadId: z.string(),
  threadTitle: z.string().nullable(),
  turnKey: z.string(),
  bankRef: z.string(),
  updateMode: z.enum(["append", "replace"]).default("append"),
  status: retainOutboxStatusSchema,
  attempts: z.number().int().nonnegative(),
  maxAttempts: z.number().int().positive(),
  nextRetryAt: z.string().nullable(),
  lastError: z.string().nullable(),
  remoteOperationId: z.string().nullable(),
  tags: z.array(z.string()),
  metadata: z.record(z.string(), z.string()),
  content: z.string(),
  contentChars: z.number().int().nonnegative(),
  redactionCount: z.number().int().nonnegative(),
  redactedKinds: z.array(z.string()),
  toolCallCount: z.number().int().nonnegative(),
  createdAt: z.string(),
  updatedAt: z.string(),
  sentAt: z.string().nullable(),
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
  disabledProviders: z.array(z.string()),
  mentions: mentionFilterConfigSchema,
  mentionSources: z.array(mentionSourceDescriptorSchema),
  autoRecall: autoRecallConfigSchema,
  autoRetain: autoRetainConfigSchema,
});
export type PluginStateResponse = z.infer<typeof pluginStateResponseSchema>;

export const threadConfigResponseSchema = z.object({
  threadId: z.string(),
  resolved: resolvedThreadConfigSchema,
  overrides: threadOverridesSchema,
  defaults: globalDefaultsSchema,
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
