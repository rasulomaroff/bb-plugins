import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  autoRecallConfigSchema,
  autoRetainConfigSchema,
  DEFAULT_AUTO_RECALL_CONFIG,
  DEFAULT_AUTO_RETAIN_CONFIG,
  DEFAULT_CONNECTION_STATUS,
  DEFAULT_MENTION_CONFIG,
  DEFAULT_SERVER_SYNC_INTERVAL_MINUTES,
  formatBankRef,
  mentionFilterConfigSchema,
  normalizeBankRefs,
  normalizeStringIds,
  parseAutoRecallConfig,
  parseAutoRetainConfig,
  parseBankRef,
  parseConnectionStatus,
  parseMentionFilterConfig,
  recallLogEntryStatusSchema,
  recallLogItemSchema,
  retainOutboxStatusSchema,
  routingRuleSchema,
  serverIdSchema,
  slugifyServerId,
  threadOverridesSchema,
  type AutoRecallConfig,
  type AutoRecallMode,
  type AutoRetainConfig,
  type BankRuleOverride,
  type ConnectionStatus,
  type GlobalRecallSummary,
  type HindsightBank,
  type HindsightBudget,
  type MentionFilterConfig,
  type RecallLogEntry,
  type RecallLogEntryStatus,
  type RecallLogItem,
  type RetainOutboxDelivery,
  type RetainOutboxItem,
  type RetainOutboxStatus,
  type RetainOutboxSummary,
  type RoutingRule,
  type ThreadHindsightOverrides,
} from "../shared/types.js";
import type { HindsightWireBank } from "./client.js";
import type { RecallPipelineOutput } from "./recall-pipeline.js";

/**
 * Plugin-owned SQLite persistence layer (`bb.storage.database()`).
 *
 * Migrations are strictly append-only (BB verifies migration hashes) so future
 * phases can add `recall_log`, `retain_outbox`, and `session_context_cache`
 * tables without disturbing existing user data.
 */

type PluginDb = ReturnType<BbPluginApi["storage"]["database"]>;
type MigrateFn = BbPluginApi["storage"]["migrate"];

const MIGRATIONS: readonly string[] = [
  // Migration 0 (immutable — shipped earlier): legacy single-server banks_cache + plugin_kv.
  `CREATE TABLE IF NOT EXISTS banks_cache (
    bank_id TEXT PRIMARY KEY,
    name TEXT,
    mission TEXT,
    fact_count INTEGER,
    display_alias TEXT,
    updated_at TEXT,
    last_write_at TEXT,
    fetched_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS plugin_kv (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );`,
  // Migration 1: multi-server registry + server-scoped bank roster.
  `CREATE TABLE IF NOT EXISTS servers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    api_url TEXT NOT NULL,
    timeout_ms INTEGER NOT NULL DEFAULT 10000,
    is_default INTEGER NOT NULL DEFAULT 0,
    is_private INTEGER NOT NULL DEFAULT 0,
    connection_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS server_banks (
    server_id TEXT NOT NULL,
    bank_id TEXT NOT NULL,
    name TEXT,
    mission TEXT,
    fact_count INTEGER,
    display_alias TEXT,
    updated_at TEXT,
    last_write_at TEXT,
    fetched_at TEXT NOT NULL,
    PRIMARY KEY (server_id, bank_id)
  );`,
  // Migration 2: optional single-bank scope for bank-scoped URLs & tokens.
  `ALTER TABLE servers ADD COLUMN pinned_bank_id TEXT;`,
  // Migration 3: per-thread auto-recall & auto-reflect audit log for the Inspector tab & sliding dedupe.
  `CREATE TABLE IF NOT EXISTS recall_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id TEXT NOT NULL,
    queued_message_id TEXT,
    mode TEXT NOT NULL,
    budget TEXT NOT NULL,
    query TEXT NOT NULL,
    banks_json TEXT NOT NULL,
    injected_count INTEGER NOT NULL DEFAULT 0,
    deduped_count INTEGER NOT NULL DEFAULT 0,
    dropped_low_score_count INTEGER NOT NULL DEFAULT 0,
    latency_ms INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    error TEXT,
    items_json TEXT NOT NULL,
    formatted_text TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_recall_log_thread_id ON recall_log (thread_id, id DESC);`,
  // Migration 4: Phase 4 durable Auto-Retain outbox + per-thread event watermark cursor.
  `CREATE TABLE IF NOT EXISTS retain_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    operation_id TEXT NOT NULL UNIQUE,
    thread_id TEXT NOT NULL,
    thread_title TEXT,
    turn_key TEXT NOT NULL,
    bank_ref TEXT NOT NULL,
    status TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 6,
    next_retry_at TEXT,
    last_error TEXT,
    remote_operation_id TEXT,
    tags_json TEXT NOT NULL,
    metadata_json TEXT NOT NULL,
    content TEXT NOT NULL,
    content_chars INTEGER NOT NULL DEFAULT 0,
    redaction_count INTEGER NOT NULL DEFAULT 0,
    redacted_kinds_json TEXT NOT NULL,
    tool_call_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    sent_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_retain_outbox_due ON retain_outbox (status, next_retry_at, id ASC);
  CREATE INDEX IF NOT EXISTS idx_retain_outbox_thread ON retain_outbox (thread_id, id DESC);
  CREATE TABLE IF NOT EXISTS thread_retain_cursor (
    thread_id TEXT PRIMARY KEY,
    last_seq INTEGER NOT NULL DEFAULT 0,
    last_turn_key TEXT,
    updated_at TEXT NOT NULL
  );`,
  // Migration 5: in-place recall lifecycle columns, frozen thread lineage, and FIFO session-document outbox mode.
  `ALTER TABLE recall_log ADD COLUMN warm_latency_ms INTEGER;
  ALTER TABLE recall_log ADD COLUMN updated_at TEXT;
  ALTER TABLE recall_log ADD COLUMN injected_at TEXT;
  ALTER TABLE thread_retain_cursor ADD COLUMN initial_parent_thread_id TEXT;
  ALTER TABLE thread_retain_cursor ADD COLUMN source_thread_id TEXT;
  ALTER TABLE thread_retain_cursor ADD COLUMN lineage_locked INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE retain_outbox ADD COLUMN update_mode TEXT NOT NULL DEFAULT 'append';
  CREATE INDEX IF NOT EXISTS idx_retain_outbox_fifo ON retain_outbox (thread_id, bank_ref, status, id ASC);`,
  // Migration 6: SQLite-backed durable Auto-Recall pre-warm job queue & reload-safe cache.
  `CREATE TABLE IF NOT EXISTS recall_jobs (
    slot_key TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    queued_message_id TEXT,
    banks_key TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    query TEXT NOT NULL,
    exclude_thread_ids_json TEXT NOT NULL,
    status TEXT NOT NULL,
    generation INTEGER NOT NULL DEFAULT 1,
    allow_mid_turn_steer INTEGER NOT NULL DEFAULT 0,
    store_in_thread_slot INTEGER NOT NULL DEFAULT 0,
    released_at TEXT,
    log_id INTEGER,
    result_json TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_recall_jobs_status ON recall_jobs (status, created_at ASC);
  CREATE INDEX IF NOT EXISTS idx_recall_jobs_thread ON recall_jobs (thread_id, status);`,
];

const KV_DEFAULT_RECALL_BANKS = "default_recall_banks";
const KV_DEFAULT_RETAIN_BANKS = "default_retain_banks";
const KV_SERVER_SYNC_INTERVAL_MINUTES = "server_sync_interval_minutes";
const KV_DISABLED_BANKS = "disabled_banks";
const KV_DISABLED_PROVIDERS = "disabled_providers";
const KV_ROUTING_RULES = "routing_rules";
const KV_MENTION_CONFIG = "mention_config";
const KV_AUTO_RECALL_CONFIG = "auto_recall_config";
const KV_AUTO_RETAIN_CONFIG = "auto_retain_config";
const KV_PENDING_NEW_THREAD_PREFIX = "pending_new_thread:";
const KV_PENDING_NEW_THREAD_ONE_SHOT_PREFIX = "pending_new_thread_one_shot:";
const KV_PENDING_CHILD_THREAD_PREFIX = "pending_child_thread:";
const KV_ONE_SHOT_RECALL_PREFIX = "one_shot_recall:";
const MAX_RECALL_LOG_PER_THREAD = 50;
const MAX_RETAIN_OUTBOX_ROWS = 500;
const MAX_CLAIMED_THREADS = 128;
const STALE_PREWARM_TTL_MS = 15 * 60 * 1000;
const STALE_WARMING_TTL_MS = 90 * 1000;

export interface StoredServer {
  id: string;
  name: string;
  apiUrl: string;
  pinnedBankId: string | null;
  timeoutMs: number;
  isDefault: boolean;
  isPrivate: boolean;
  connection: ConnectionStatus;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertServerInput {
  id?: string;
  name: string;
  apiUrl: string;
  pinnedBankId?: string | null;
  timeoutMs: number;
  isDefault?: boolean;
  isPrivate?: boolean;
}

export interface DefaultBanks {
  recallBanks: string[];
  retainBanks: string[];
}

export interface AppendRecallLogInput {
  threadId: string;
  queuedMessageId?: string | null;
  mode: AutoRecallMode;
  budget: HindsightBudget;
  query: string;
  banks: string[];
  injectedCount: number;
  dedupedCount: number;
  droppedLowScoreCount: number;
  latencyMs: number;
  warmLatencyMs?: number | null;
  status: RecallLogEntryStatus;
  error?: string | null;
  items: RecallLogItem[];
  formattedText?: string | null;
  createdAt?: string;
  injectedAt?: string | null;
}

export interface UpdateRecallLogPatch {
  queuedMessageId?: string | null;
  query?: string;
  banks?: string[];
  injectedCount?: number;
  dedupedCount?: number;
  droppedLowScoreCount?: number;
  latencyMs?: number;
  warmLatencyMs?: number | null;
  status?: RecallLogEntryStatus;
  error?: string | null;
  items?: RecallLogItem[];
  formattedText?: string | null;
  injectedAt?: string | null;
}

export interface EnqueueRetainInput {
  operationId: string;
  threadId: string;
  threadTitle?: string | null;
  turnKey: string;
  bankRef: string;
  updateMode?: "append" | "replace";
  status?: RetainOutboxStatus;
  maxAttempts: number;
  lastError?: string | null;
  tags: string[];
  metadata: Record<string, string>;
  content: string;
  redactionCount?: number;
  redactedKinds?: string[];
  toolCallCount?: number;
  createdAt?: string;
}

export interface ThreadRetainCursor {
  threadId: string;
  lastSeq: number;
  lastTurnKey: string | null;
  initialParentThreadId: string | null;
  sourceThreadId: string | null;
  lineageLocked: boolean;
  updatedAt: string;
}

export type RecallJobStatus =
  | "pending"
  | "running"
  | "ready"
  | "consumed"
  | "cancelled"
  | "expired"
  | "failed";

/**
 * Value object identifying a durable recall slot — makes a `qmsg:` slot
 * without a `queuedMessageId` unrepresentable at compile time.
 */
export type RecallSlot =
  | { readonly kind: "thread"; readonly threadId: string }
  | { readonly kind: "queued-message"; readonly threadId: string; readonly queuedMessageId: string };

export function formatRecallSlotKey(slot: RecallSlot): string {
  return slot.kind === "queued-message"
    ? `qmsg:${slot.queuedMessageId}`
    : `thread:${slot.threadId}`;
}

interface StoredRecallJobBase {
  slot: RecallSlot;
  slotKey: string;
  threadId: string;
  queuedMessageId: string | null;
  banksKey: string;
  contentHash: string;
  query: string;
  excludeThreadIds: string[];
  generation: number;
  allowMidTurnSteer: boolean;
  storeInThreadSlot: boolean;
  releasedAt: string | null;
  logId: number | null;
  attempts: number;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

export interface PendingRecallJob extends StoredRecallJobBase {
  status: "pending";
}

export interface RunningRecallJob extends StoredRecallJobBase {
  status: "running";
}

export interface ReadyRecallJob extends StoredRecallJobBase {
  status: "ready";
  /** Guaranteed non-null parsed pipeline output for every `ready` recall job. */
  result: RecallPipelineOutput;
}

export interface ConsumedRecallJob extends StoredRecallJobBase {
  status: "consumed";
  result: RecallPipelineOutput | null;
}

export interface CancelledRecallJob extends StoredRecallJobBase {
  status: "cancelled";
}

export interface ExpiredRecallJob extends StoredRecallJobBase {
  status: "expired";
}

export interface FailedRecallJob extends StoredRecallJobBase {
  status: "failed";
  lastError: string;
}

export type StoredRecallJob =
  | PendingRecallJob
  | RunningRecallJob
  | ReadyRecallJob
  | ConsumedRecallJob
  | CancelledRecallJob
  | ExpiredRecallJob
  | FailedRecallJob;

export interface UpsertRecallJobInput {
  slot: RecallSlot;
  banksKey: string;
  contentHash: string;
  query: string;
  excludeThreadIds: readonly string[];
  allowMidTurnSteer: boolean;
  storeInThreadSlot: boolean;
  logId: number | null;
  ttlMs: number;
  /** Force creating a fresh pending job even if an identical active job exists. */
  forceRequeue?: boolean;
}

export interface HindsightStore {
  listServers(): StoredServer[];
  getServer(serverId: string): StoredServer | null;
  getDefaultServer(): StoredServer | null;
  upsertServer(input: UpsertServerInput): StoredServer;
  deleteServer(serverId: string): { deleted: boolean; nextDefaultServerId: string | null };
  setServerConnection(serverId: string, connection: ConnectionStatus): void;

  getBanks(serverId?: string, options?: { includeDisabled?: boolean }): HindsightBank[];
  replaceServerBanks(
    serverId: string,
    banks: readonly HindsightWireBank[],
    fetchedAt?: string,
  ): void;
  getDisabledBanks(): string[];
  setBankEnabled(serverId: string, bankId: string, enabled: boolean): string[];

  getDefaultBanks(): DefaultBanks;
  setDefaultBanks(patch: { recallBanks?: string[]; retainBanks?: string[] }): DefaultBanks;
  getServerSyncIntervalMinutes(): number;
  setServerSyncIntervalMinutes(minutes: number): number;
  getDisabledProviders(): string[];
  setDisabledProviders(providerIds: readonly string[]): string[];
  getRoutingRules(): RoutingRule[];
  setRoutingRules(rules: readonly RoutingRule[]): RoutingRule[];
  getMentionConfig(): MentionFilterConfig;
  setMentionConfig(config: MentionFilterConfig): MentionFilterConfig;
  getAutoRecallConfig(): AutoRecallConfig;
  setAutoRecallConfig(config: AutoRecallConfig): AutoRecallConfig;
  getAutoRetainConfig(): AutoRetainConfig;
  setAutoRetainConfig(config: AutoRetainConfig): AutoRetainConfig;
  appendRecallLog(input: AppendRecallLogInput): RecallLogEntry;
  updateRecallLog(id: number, patch: UpdateRecallLogPatch): RecallLogEntry | null;
  expireStaleRecallLogs(nowMs?: number): number;
  expireOrphanedWarmingLogs(nowMs?: number): number;
  listThreadRecallLog(threadId: string, limit?: number): RecallLogEntry[];
  listRecentRecallLogs(limit?: number): RecallLogEntry[];
  getGlobalRecallSummary(): GlobalRecallSummary;
  getRecentInjectedMemoryIds(threadId: string, windowTurns: number): Set<string>;
  clearThreadRecallLog(threadId: string): number;

  // Durable SQLite-backed Auto-Recall job queue & pre-warm cache (Migration 6)
  upsertRecallJob(input: UpsertRecallJobInput): {
    job: StoredRecallJob;
    enqueued: boolean;
    supersededLogId: number | null;
  };
  getRecallJob(slotKey: string): StoredRecallJob | null;
  setRecallJobLogId(slotKey: string, generation: number, logId: number): void;
  hasReadyRecallJob(slotKey: string, banksKey: string, nowMs?: number): boolean;
  claimReadyRecallJob(
    slotKey: string,
    banksKey: string,
    nowMs?: number,
  ): ReadyRecallJob | null;
  claimNextPendingRecallJob(nowMs?: number): RunningRecallJob | null;
  promoteRecallJobForActiveTurn(slotKey: string): StoredRecallJob | null;
  markRecallJobReleased(slotKey: string): void;
  isQueuedMessageReleased(queuedMessageId: string): boolean;
  completeRecallJob(
    slotKey: string,
    generation: number,
    opts:
      | {
          status: "ready";
          result: RecallPipelineOutput;
          ttlMs?: number;
          /** Optional different slot (e.g. `thread:<threadId>`) to write the `ready` cache into. */
          targetSlotKey?: string | null;
          logId?: number | null;
        }
      | {
          status: "consumed";
          logId?: number | null;
        }
      | {
          status: "failed";
          error: string;
          logId?: number | null;
        },
  ): { applied: boolean; supersededTargetLogId: number | null };
  cancelRecallJob(slotKey: string): { cancelled: boolean; logId: number | null; threadId: string | null };
  cancelThreadRecallJobs(threadId: string): Array<{ logId: number | null; threadId: string }>;
  hasActiveQueuedRecallJobForThread(threadId: string, nowMs?: number): boolean;
  listActiveQueuedRecallJobs(): StoredRecallJob[];
  sweepExpiredRecallJobs(nowMs?: number): {
    expiredLogEntries: Array<{ logId: number; threadId: string }>;
  };
  recoverRecallJobsOnStartup(nowMs?: number): {
    requeuedCount: number;
    expiredLogEntries: Array<{ logId: number; threadId: string }>;
  };

  hasOneShotRecall(threadId: string): boolean;
  setOneShotRecall(threadId: string, enabled: boolean): boolean;
  consumeOneShotRecall(threadId: string): boolean;
  hasPendingNewThreadOneShotRecall(projectId: string | null): boolean;
  setPendingNewThreadOneShotRecall(projectId: string | null, enabled: boolean): boolean;
  claimPendingNewThreadOneShotRecall(projectId: string | null, threadId: string): boolean;

  getThreadRetainCursor(threadId: string): ThreadRetainCursor | null;
  setThreadRetainCursor(
    threadId: string,
    lastSeq: number,
    lastTurnKey: string | null,
    lineage?: {
      initialParentThreadId?: string | null;
      sourceThreadId?: string | null;
      lockLineage?: boolean;
    },
  ): void;
  enqueueRetainItem(input: EnqueueRetainInput): { item: RetainOutboxItem; inserted: boolean };
  listDueRetainItems(nowIso: string, limit?: number): RetainOutboxItem[];
  getNextRetainWakeAt(): string | null;
  markRetainSent(id: number, remoteOperationId: string | null): RetainOutboxItem | null;
  markRetainFailure(
    id: number,
    opts: { error: string; permanent?: boolean; nextRetryAt: string | null },
  ): RetainOutboxItem | null;
  retryRetainItem(id: number): RetainOutboxItem | null;
  retryAllFailedRetain(): number;
  deleteRetainItem(id: number): boolean;
  clearCompletedRetain(opts?: { includeFailed?: boolean; includeBlocked?: boolean }): number;
  listRetainOutbox(opts?: {
    status?: RetainOutboxStatus | "all" | "active";
    limit?: number;
  }): RetainOutboxItem[];
  listThreadRetainOutbox(threadId: string, limit?: number): RetainOutboxItem[];
  getRetainOutboxSummary(): RetainOutboxSummary;

  getPendingNewThreadOverrides(projectId: string | null): ThreadHindsightOverrides;
  setPendingNewThreadOverrides(
    projectId: string | null,
    overrides: ThreadHindsightOverrides,
  ): ThreadHindsightOverrides;
  clearPendingNewThreadOverrides(projectId: string | null): void;
  /**
   * Race-free handoff for staged New Thread composer overrides.
   * The first caller (`bb.agents.configure` or `thread.created`) claims and
   * clears the staged SQLite entry for this project (falling back to global),
   * caching it per `threadId` so the second caller receives the exact same
   * overrides without leaking them to any subsequent new thread.
   */
  claimPendingNewThreadOverrides(
    projectId: string | null,
    threadId: string,
  ): ThreadHindsightOverrides | null;

  getPendingChildThreadOverrides(parentThreadId: string): ThreadHindsightOverrides;
  setPendingChildThreadOverrides(
    parentThreadId: string,
    overrides: ThreadHindsightOverrides,
  ): ThreadHindsightOverrides;
  clearPendingChildThreadOverrides(parentThreadId: string): void;
  claimPendingChildThreadOverrides(
    parentThreadId: string,
    childThreadId: string,
  ): ThreadHindsightOverrides | null;
}

interface RecallLogRow {
  id: number;
  thread_id: string;
  queued_message_id: string | null;
  mode: string;
  budget: string;
  query: string;
  banks_json: string;
  injected_count: number;
  deduped_count: number;
  dropped_low_score_count: number;
  latency_ms: number;
  warm_latency_ms: number | null;
  status: string;
  error: string | null;
  items_json: string;
  formatted_text: string | null;
  created_at: string;
  updated_at: string | null;
  injected_at: string | null;
}

function mapRecallLogRow(row: RecallLogRow): RecallLogEntry {
  let banks: string[] = [];
  try {
    const parsed = JSON.parse(row.banks_json);
    if (Array.isArray(parsed)) {
      banks = parsed.filter((x): x is string => typeof x === "string");
    }
  } catch {
    banks = [];
  }

  let items: RecallLogItem[] = [];
  try {
    const parsed = JSON.parse(row.items_json);
    if (Array.isArray(parsed)) {
      items = parsed
        .map((raw) => recallLogItemSchema.safeParse(raw))
        .filter((res) => res.success)
        .map((res) => res.data);
    }
  } catch {
    items = [];
  }

  const mode: AutoRecallMode =
    row.mode === "reflect" || row.mode === "prewarmed" ? row.mode : "recall";
  const budget: HindsightBudget =
    row.budget === "low" || row.budget === "high" ? row.budget : "mid";
  const parsedStatus = recallLogEntryStatusSchema.safeParse(row.status);
  const status: RecallLogEntryStatus = parsedStatus.success
    ? parsedStatus.data
    : "empty";

  return {
    id: row.id,
    threadId: row.thread_id,
    queuedMessageId: row.queued_message_id,
    mode,
    budget,
    query: row.query,
    banks,
    injectedCount: row.injected_count,
    dedupedCount: row.deduped_count,
    droppedLowScoreCount: row.dropped_low_score_count,
    latencyMs: row.latency_ms,
    warmLatencyMs: row.warm_latency_ms ?? null,
    status,
    error: row.error,
    items,
    formattedText: row.formatted_text,
    createdAt: row.created_at,
    updatedAt: row.updated_at ?? null,
    injectedAt: row.injected_at ?? null,
  };
}

interface RetainOutboxRow {
  id: number;
  operation_id: string;
  thread_id: string;
  thread_title: string | null;
  turn_key: string;
  bank_ref: string;
  update_mode: string | null;
  status: string;
  attempts: number;
  max_attempts: number;
  next_retry_at: string | null;
  last_error: string | null;
  remote_operation_id: string | null;
  tags_json: string;
  metadata_json: string;
  content: string;
  content_chars: number;
  redaction_count: number;
  redacted_kinds_json: string;
  tool_call_count: number;
  created_at: string;
  updated_at: string;
  sent_at: string | null;
}

interface ThreadRetainCursorRow {
  thread_id: string;
  last_seq: number;
  last_turn_key: string | null;
  initial_parent_thread_id: string | null;
  source_thread_id: string | null;
  lineage_locked: number;
  updated_at: string;
}

interface RecallJobRow {
  slot_key: string;
  thread_id: string;
  queued_message_id: string | null;
  banks_key: string;
  content_hash: string;
  query: string;
  exclude_thread_ids_json: string;
  status: string;
  generation: number;
  allow_mid_turn_steer: number;
  store_in_thread_slot: number;
  released_at: string | null;
  log_id: number | null;
  result_json: string | null;
  attempts: number;
  last_error: string | null;
  created_at: string;
  updated_at: string;
  expires_at: string;
}

const VALID_RECALL_JOB_STATUSES = new Set<RecallJobStatus>([
  "pending",
  "running",
  "ready",
  "consumed",
  "cancelled",
  "expired",
  "failed",
]);

function parsePipelineOutputJson(raw: string | null): RecallPipelineOutput | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const obj = parsed as Partial<RecallPipelineOutput>;
    if (typeof obj.query !== "string" || !Array.isArray(obj.banks) || !Array.isArray(obj.items)) {
      return null;
    }
    return obj as RecallPipelineOutput;
  } catch {
    return null;
  }
}

function buildRecallSlot(row: Pick<RecallJobRow, "thread_id" | "queued_message_id">): RecallSlot {
  if (row.queued_message_id) {
    return {
      kind: "queued-message",
      threadId: row.thread_id,
      queuedMessageId: row.queued_message_id,
    };
  }
  return { kind: "thread", threadId: row.thread_id };
}

function mapRecallJobRow(row: RecallJobRow): StoredRecallJob {
  const status: RecallJobStatus = VALID_RECALL_JOB_STATUSES.has(row.status as RecallJobStatus)
    ? (row.status as RecallJobStatus)
    : "failed";
  const base: StoredRecallJobBase = {
    slot: buildRecallSlot(row),
    slotKey: row.slot_key,
    threadId: row.thread_id,
    queuedMessageId: row.queued_message_id,
    banksKey: row.banks_key,
    contentHash: row.content_hash,
    query: row.query,
    excludeThreadIds: parseJsonStringArray(row.exclude_thread_ids_json),
    generation: row.generation,
    allowMidTurnSteer: row.allow_mid_turn_steer === 1,
    storeInThreadSlot: row.store_in_thread_slot === 1,
    releasedAt: row.released_at,
    logId: row.log_id,
    attempts: row.attempts,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
  };

  switch (status) {
    case "pending":
      return { ...base, status: "pending" };
    case "running":
      return { ...base, status: "running" };
    case "ready": {
      const parsed = parsePipelineOutputJson(row.result_json);
      if (parsed) {
        return { ...base, status: "ready", result: parsed };
      }
      return {
        ...base,
        status: "failed",
        lastError: row.last_error || "Corrupt recall cache payload",
      };
    }
    case "consumed":
      return { ...base, status: "consumed", result: parsePipelineOutputJson(row.result_json) };
    case "cancelled":
      return { ...base, status: "cancelled" };
    case "expired":
      return { ...base, status: "expired" };
    case "failed":
      return { ...base, status: "failed", lastError: row.last_error || "Recall job failed" };
  }
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((v): v is string => typeof v === "string")
      : [];
  } catch {
    return [];
  }
}

function parseJsonStringRecord(raw: string): Record<string, string> {
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function buildOutboxDelivery(row: RetainOutboxRow): RetainOutboxDelivery {
  const parsedStatus = retainOutboxStatusSchema.safeParse(row.status);
  const status: RetainOutboxStatus = parsedStatus.success ? parsedStatus.data : "pending";
  const maxAttempts = Math.max(1, row.max_attempts);
  switch (status) {
    case "sent":
      return {
        status: "sent",
        attempts: Math.max(1, row.attempts),
        maxAttempts,
        sentAt: row.sent_at || row.updated_at || row.created_at,
        remoteOperationId: row.remote_operation_id,
      };
    case "retrying":
      return {
        status: "retrying",
        attempts: Math.max(1, row.attempts),
        maxAttempts,
        nextRetryAt: row.next_retry_at || row.updated_at || row.created_at,
        lastError: row.last_error || "Retain delivery failed; retry scheduled",
      };
    case "failed":
      return {
        status: "failed",
        attempts: Math.max(1, row.attempts),
        maxAttempts,
        lastError: row.last_error || "Retain delivery failed",
      };
    case "blocked":
      return {
        status: "blocked",
        attempts: Math.max(0, row.attempts),
        maxAttempts,
        lastError: row.last_error || "Blocked by secret guard",
      };
    case "pending":
    default:
      return {
        status: "pending",
        attempts: Math.max(0, row.attempts),
        maxAttempts,
      };
  }
}

function mapRetainOutboxRow(row: RetainOutboxRow): RetainOutboxItem {
  return {
    id: row.id,
    operationId: row.operation_id,
    threadId: row.thread_id,
    threadTitle: row.thread_title,
    turnKey: row.turn_key,
    bankRef: row.bank_ref,
    updateMode: row.update_mode === "replace" ? "replace" : "append",
    delivery: buildOutboxDelivery(row),
    tags: parseJsonStringArray(row.tags_json),
    metadata: parseJsonStringRecord(row.metadata_json),
    content: row.content,
    contentChars: row.content_chars,
    redactionCount: row.redaction_count,
    redactedKinds: parseJsonStringArray(row.redacted_kinds_json),
    toolCallCount: row.tool_call_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

interface ServerRow {
  id: string;
  name: string;
  api_url: string;
  pinned_bank_id: string | null;
  timeout_ms: number;
  is_default: number;
  is_private: number;
  connection_json: string | null;
  created_at: string;
  updated_at: string;
}

interface ServerBankRow {
  server_id: string;
  bank_id: string;
  name: string | null;
  mission: string | null;
  fact_count: number | null;
  display_alias: string | null;
  updated_at: string | null;
  last_write_at: string | null;
}

function parseConnectionJson(raw: string | null): ConnectionStatus {
  if (!raw) return DEFAULT_CONNECTION_STATUS;
  try {
    return parseConnectionStatus(JSON.parse(raw));
  } catch {
    return DEFAULT_CONNECTION_STATUS;
  }
}

function mapServerRow(row: ServerRow): StoredServer {
  return {
    id: row.id,
    name: row.name,
    apiUrl: row.api_url,
    pinnedBankId: row.pinned_bank_id?.trim() || null,
    timeoutMs: row.timeout_ms,
    isDefault: row.is_default === 1,
    isPrivate: row.is_private === 1,
    connection: parseConnectionJson(row.connection_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapBankRow(row: ServerBankRow, disabledSet: ReadonlySet<string>): HindsightBank {
  const bankRef = formatBankRef(row.server_id, row.bank_id);
  return {
    serverId: row.server_id,
    bankId: row.bank_id,
    bankRef,
    disabled: disabledSet.has(bankRef),
    name: row.name,
    mission: row.mission,
    factCount: row.fact_count,
    displayAlias: row.display_alias,
    updatedAt: row.updated_at,
    lastWriteAt: row.last_write_at,
  };
}

export function createHindsightStore(db: PluginDb, migrate: MigrateFn): HindsightStore {
  migrate(db, [...MIGRATIONS]);

  const selectServersStmt = db.prepare<[], ServerRow>(
    `SELECT id, name, api_url, pinned_bank_id, timeout_ms, is_default, is_private, connection_json, created_at, updated_at
     FROM servers
     ORDER BY is_default DESC, name COLLATE NOCASE ASC, id ASC`,
  );
  const selectServerByIdStmt = db.prepare<[string], ServerRow>(
    `SELECT id, name, api_url, pinned_bank_id, timeout_ms, is_default, is_private, connection_json, created_at, updated_at
     FROM servers
     WHERE id = ?`,
  );
  const clearDefaultServersStmt = db.prepare(`UPDATE servers SET is_default = 0`);
  const setDefaultServerStmt = db.prepare(`UPDATE servers SET is_default = 1 WHERE id = ?`);
  const insertServerStmt = db.prepare(
    `INSERT INTO servers (
      id, name, api_url, pinned_bank_id, timeout_ms, is_default, is_private, connection_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const updateServerStmt = db.prepare(
    `UPDATE servers
     SET name = ?, api_url = ?, pinned_bank_id = ?, timeout_ms = ?, is_default = ?, is_private = ?, updated_at = ?
     WHERE id = ?`,
  );
  const updateServerConnectionStmt = db.prepare(
    `UPDATE servers SET connection_json = ?, updated_at = ? WHERE id = ?`,
  );
  const deleteServerStmt = db.prepare(`DELETE FROM servers WHERE id = ?`);

  const selectAllBanksStmt = db.prepare<[], ServerBankRow>(
    `SELECT b.server_id, b.bank_id, b.name, b.mission, b.fact_count, b.display_alias, b.updated_at, b.last_write_at
     FROM server_banks b
     LEFT JOIN servers s ON s.id = b.server_id
     ORDER BY COALESCE(s.is_default, 0) DESC, COALESCE(s.name, b.server_id) COLLATE NOCASE ASC, b.bank_id ASC`,
  );
  const selectBanksForServerStmt = db.prepare<[string], ServerBankRow>(
    `SELECT server_id, bank_id, name, mission, fact_count, display_alias, updated_at, last_write_at
     FROM server_banks
     WHERE server_id = ?
     ORDER BY bank_id ASC`,
  );
  const clearBanksForServerStmt = db.prepare(`DELETE FROM server_banks WHERE server_id = ?`);
  const insertServerBankStmt = db.prepare(
    `INSERT INTO server_banks (
      server_id, bank_id, name, mission, fact_count, display_alias, updated_at, last_write_at, fetched_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const getKvStmt = db.prepare<[string], { value_json: string }>(
    `SELECT value_json FROM plugin_kv WHERE key = ?`,
  );
  const setKvStmt = db.prepare(
    `INSERT INTO plugin_kv (key, value_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  );
  const deleteKvStmt = db.prepare(`DELETE FROM plugin_kv WHERE key = ?`);
  const insertRecallLogStmt = db.prepare(
    `INSERT INTO recall_log (
      thread_id, queued_message_id, mode, budget, query, banks_json,
      injected_count, deduped_count, dropped_low_score_count, latency_ms,
      warm_latency_ms, status, error, items_json, formatted_text,
      created_at, updated_at, injected_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const updateRecallLogStmt = db.prepare(
    `UPDATE recall_log
     SET queued_message_id = ?,
         query = ?,
         banks_json = ?,
         injected_count = ?,
         deduped_count = ?,
         dropped_low_score_count = ?,
         latency_ms = ?,
         warm_latency_ms = ?,
         status = ?,
         error = ?,
         items_json = ?,
         formatted_text = ?,
         updated_at = ?,
         injected_at = ?
     WHERE id = ?`,
  );
  const expireStalePrewarmedStmt = db.prepare(
    `UPDATE recall_log
     SET status = 'expired',
         updated_at = ?
     WHERE status = 'prewarmed'
       AND COALESCE(updated_at, created_at) <= ?`,
  );
  const expireStaleWarmingStmt = db.prepare(
    `UPDATE recall_log
     SET status = 'expired',
         error = COALESCE(error, 'Warming did not complete before expiry'),
         updated_at = ?
     WHERE status = 'warming'
       AND COALESCE(updated_at, created_at) <= ?`,
  );
  const selectRecallLogByIdStmt = db.prepare<[number], RecallLogRow>(
    `SELECT * FROM recall_log WHERE id = ?`,
  );
  const selectThreadRecallLogStmt = db.prepare<[string, number], RecallLogRow>(
    `SELECT * FROM recall_log WHERE thread_id = ? ORDER BY id DESC LIMIT ?`,
  );
  const selectRecentInjectedLogsStmt = db.prepare<[string, number], { items_json: string }>(
    `SELECT items_json FROM recall_log
     WHERE thread_id = ? AND status IN ('injected', 'steered')
     ORDER BY id DESC LIMIT ?`,
  );
  const pruneThreadRecallLogStmt = db.prepare(
    `DELETE FROM recall_log
     WHERE thread_id = ?
       AND id NOT IN (
         SELECT id FROM recall_log WHERE thread_id = ? ORDER BY id DESC LIMIT ?
       )`,
  );
  const clearThreadRecallLogStmt = db.prepare(
    `DELETE FROM recall_log WHERE thread_id = ?`,
  );
  const selectRecentRecallLogsStmt = db.prepare<[number], RecallLogRow>(
    `SELECT * FROM recall_log ORDER BY id DESC LIMIT ?`,
  );
  const selectGlobalRecallStatsStmt = db.prepare<
    [],
    {
      total: number;
      injected: number;
      warming: number;
      prewarmed: number;
      empty: number;
      error: number;
      avg_latency_ms: number | null;
      total_memories_injected: number | null;
    }
  >(
    `SELECT
       COUNT(*) AS total,
       SUM(CASE WHEN status IN ('injected', 'steered') THEN 1 ELSE 0 END) AS injected,
       SUM(CASE WHEN status = 'warming' THEN 1 ELSE 0 END) AS warming,
       SUM(CASE WHEN status = 'prewarmed' THEN 1 ELSE 0 END) AS prewarmed,
       SUM(CASE WHEN status = 'empty' THEN 1 ELSE 0 END) AS empty,
       SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS error,
       AVG(latency_ms) AS avg_latency_ms,
       SUM(CASE WHEN status IN ('injected', 'steered') THEN injected_count ELSE 0 END) AS total_memories_injected
     FROM recall_log`,
  );

  // Migration 6: durable SQLite-backed Auto-Recall job queue & pre-warm cache
  const selectRecallJobStmt = db.prepare<[string], RecallJobRow>(
    `SELECT * FROM recall_jobs WHERE slot_key = ?`,
  );
  const upsertRecallJobStmt = db.prepare(
    `INSERT INTO recall_jobs (
       slot_key, thread_id, queued_message_id, banks_key, content_hash, query,
       exclude_thread_ids_json, status, generation, allow_mid_turn_steer,
       store_in_thread_slot, released_at, log_id, result_json, attempts, last_error,
       created_at, updated_at, expires_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(slot_key) DO UPDATE SET
       thread_id = excluded.thread_id,
       queued_message_id = excluded.queued_message_id,
       banks_key = excluded.banks_key,
       content_hash = excluded.content_hash,
       query = excluded.query,
       exclude_thread_ids_json = excluded.exclude_thread_ids_json,
       status = excluded.status,
       generation = excluded.generation,
       allow_mid_turn_steer = excluded.allow_mid_turn_steer,
       store_in_thread_slot = excluded.store_in_thread_slot,
       released_at = excluded.released_at,
       log_id = excluded.log_id,
       result_json = excluded.result_json,
       attempts = excluded.attempts,
       last_error = excluded.last_error,
       created_at = excluded.created_at,
       updated_at = excluded.updated_at,
       expires_at = excluded.expires_at`,
  );
  const setRecallJobLogIdStmt = db.prepare(
    `UPDATE recall_jobs SET log_id = ?, updated_at = ? WHERE slot_key = ? AND generation = ?`,
  );
  const claimReadyRecallJobStmt = db.prepare(
    `UPDATE recall_jobs
     SET status = 'consumed', updated_at = ?
     WHERE slot_key = ? AND status = 'ready' AND banks_key = ? AND expires_at > ?`,
  );
  const selectNextPendingRecallJobStmt = db.prepare<[string], RecallJobRow>(
    `SELECT * FROM recall_jobs
     WHERE status = 'pending' AND expires_at > ?
     ORDER BY created_at ASC, slot_key ASC
     LIMIT 1`,
  );
  const markRecallJobRunningStmt = db.prepare(
    `UPDATE recall_jobs
     SET status = 'running', attempts = attempts + 1, updated_at = ?
     WHERE slot_key = ? AND status = 'pending' AND generation = ?`,
  );
  const promoteRecallJobStmt = db.prepare(
    `UPDATE recall_jobs
     SET allow_mid_turn_steer = 1, store_in_thread_slot = 1, updated_at = ?
     WHERE slot_key = ? AND status IN ('pending', 'running')`,
  );
  const markRecallJobReleasedStmt = db.prepare(
    `UPDATE recall_jobs
     SET released_at = COALESCE(released_at, ?), updated_at = ?
     WHERE slot_key = ?`,
  );
  const completeRecallJobSameSlotStmt = db.prepare(
    `UPDATE recall_jobs
     SET status = ?, result_json = ?, last_error = ?, log_id = COALESCE(?, log_id), updated_at = ?, expires_at = ?
     WHERE slot_key = ? AND generation = ? AND status IN ('pending', 'running')`,
  );
  const cancelRecallJobStmt = db.prepare(
    `UPDATE recall_jobs
     SET status = 'cancelled', generation = generation + 1, result_json = NULL, updated_at = ?
     WHERE slot_key = ? AND status IN ('pending', 'running', 'ready')`,
  );
  const selectActiveThreadRecallJobsStmt = db.prepare<[string], RecallJobRow>(
    `SELECT * FROM recall_jobs
     WHERE thread_id = ? AND status IN ('pending', 'running', 'ready')`,
  );
  const cancelThreadRecallJobsStmt = db.prepare(
    `UPDATE recall_jobs
     SET status = 'cancelled', generation = generation + 1, result_json = NULL, updated_at = ?
     WHERE thread_id = ? AND status IN ('pending', 'running', 'ready')`,
  );
  const selectHasActiveQueuedJobStmt = db.prepare<[string, string], { cnt: number }>(
    `SELECT COUNT(*) AS cnt FROM recall_jobs
     WHERE thread_id = ?
       AND queued_message_id IS NOT NULL
       AND status IN ('pending', 'running', 'ready')
       AND expires_at > ?`,
  );
  const selectActiveQueuedRecallJobsStmt = db.prepare<[], RecallJobRow>(
    `SELECT * FROM recall_jobs
     WHERE queued_message_id IS NOT NULL
       AND status IN ('pending', 'running', 'ready')`,
  );
  const selectExpiredRecallJobsStmt = db.prepare<[string], RecallJobRow>(
    `SELECT * FROM recall_jobs
     WHERE status IN ('pending', 'running', 'ready') AND expires_at <= ?`,
  );
  const expireRecallJobsStmt = db.prepare(
    `UPDATE recall_jobs
     SET status = 'expired', result_json = NULL, updated_at = ?
     WHERE status IN ('pending', 'running', 'ready') AND expires_at <= ?`,
  );
  const requeueInterruptedRecallJobsStmt = db.prepare(
    `UPDATE recall_jobs
     SET status = 'pending', updated_at = ?
     WHERE status = 'running' AND expires_at > ?`,
  );
  const pruneOldTerminalRecallJobsStmt = db.prepare(
    `DELETE FROM recall_jobs
     WHERE status IN ('consumed', 'cancelled', 'expired', 'failed') AND updated_at <= ?`,
  );

  // Phase 4: durable retain outbox + per-thread event watermark cursor + frozen lineage
  const selectCursorStmt = db.prepare<[string], ThreadRetainCursorRow>(
    `SELECT thread_id, last_seq, last_turn_key, initial_parent_thread_id, source_thread_id, lineage_locked, updated_at
     FROM thread_retain_cursor WHERE thread_id = ?`,
  );
  const upsertCursorStmt = db.prepare(
    `INSERT INTO thread_retain_cursor (
       thread_id, last_seq, last_turn_key, initial_parent_thread_id, source_thread_id, lineage_locked, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(thread_id) DO UPDATE SET
       last_seq = MAX(thread_retain_cursor.last_seq, excluded.last_seq),
       last_turn_key = COALESCE(excluded.last_turn_key, thread_retain_cursor.last_turn_key),
       initial_parent_thread_id = CASE
         WHEN thread_retain_cursor.lineage_locked = 1 THEN thread_retain_cursor.initial_parent_thread_id
         ELSE COALESCE(excluded.initial_parent_thread_id, thread_retain_cursor.initial_parent_thread_id)
       END,
       source_thread_id = COALESCE(thread_retain_cursor.source_thread_id, excluded.source_thread_id),
       lineage_locked = MAX(thread_retain_cursor.lineage_locked, excluded.lineage_locked),
       updated_at = excluded.updated_at`,
  );
  const insertOutboxIgnoreStmt = db.prepare(
    `INSERT OR IGNORE INTO retain_outbox (
       operation_id, thread_id, thread_title, turn_key, bank_ref, update_mode, status,
       attempts, max_attempts, next_retry_at, last_error, remote_operation_id,
       tags_json, metadata_json, content, content_chars, redaction_count,
       redacted_kinds_json, tool_call_count, created_at, updated_at, sent_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
  );
  const selectOutboxByOpStmt = db.prepare<[string], RetainOutboxRow>(
    `SELECT * FROM retain_outbox WHERE operation_id = ?`,
  );
  const selectOutboxByIdStmt = db.prepare<[number], RetainOutboxRow>(
    `SELECT * FROM retain_outbox WHERE id = ?`,
  );
  // Strict per-(thread_id, bank_ref) FIFO ordering: only the oldest active row per
  // (thread_id, bank_ref) is eligible for delivery so a retrying turn never gets jumped
  // by a later turn on the same session document, while other threads/banks flow freely.
  const selectDueOutboxStmt = db.prepare<[string, number], RetainOutboxRow>(
    `SELECT r.*
     FROM retain_outbox r
     WHERE r.status IN ('pending', 'retrying')
       AND (r.next_retry_at IS NULL OR r.next_retry_at <= ?)
       AND NOT EXISTS (
         SELECT 1 FROM retain_outbox older
         WHERE older.thread_id = r.thread_id
           AND older.bank_ref = r.bank_ref
           AND older.status IN ('pending', 'retrying')
           AND older.id < r.id
       )
     ORDER BY r.id ASC
     LIMIT ?`,
  );
  const selectNextWakeStmt = db.prepare<[], { next_retry_at: string | null }>(
    `SELECT MIN(next_retry_at) AS next_retry_at
     FROM retain_outbox
     WHERE status IN ('pending', 'retrying') AND next_retry_at IS NOT NULL`,
  );
  const markOutboxSentStmt = db.prepare(
    `UPDATE retain_outbox
     SET status = 'sent',
         attempts = attempts + 1,
         next_retry_at = NULL,
         last_error = NULL,
         remote_operation_id = COALESCE(?, remote_operation_id),
         updated_at = ?,
         sent_at = ?
     WHERE id = ?`,
  );
  const markOutboxFailureStmt = db.prepare(
    `UPDATE retain_outbox
     SET status = ?,
         attempts = ?,
         next_retry_at = ?,
         last_error = ?,
         updated_at = ?
     WHERE id = ?`,
  );
  const retryOutboxItemStmt = db.prepare(
    `UPDATE retain_outbox
     SET status = 'pending',
         attempts = 0,
         next_retry_at = NULL,
         last_error = NULL,
         updated_at = ?
     WHERE id = ? AND status IN ('failed', 'retrying', 'blocked')`,
  );
  const retryAllFailedOutboxStmt = db.prepare(
    `UPDATE retain_outbox
     SET status = 'pending',
         attempts = 0,
         next_retry_at = NULL,
         last_error = NULL,
         updated_at = ?
     WHERE status IN ('failed', 'retrying')`,
  );
  const deleteOutboxItemStmt = db.prepare(`DELETE FROM retain_outbox WHERE id = ?`);
  const pruneSentOutboxStmt = db.prepare(
    `DELETE FROM retain_outbox
     WHERE status IN ('sent', 'blocked')
       AND id NOT IN (
         SELECT id FROM retain_outbox ORDER BY id DESC LIMIT ?
       )`,
  );
  const selectOutboxAllStmt = db.prepare<[number], RetainOutboxRow>(
    `SELECT * FROM retain_outbox ORDER BY id DESC LIMIT ?`,
  );
  const selectOutboxActiveStmt = db.prepare<[number], RetainOutboxRow>(
    `SELECT * FROM retain_outbox
     WHERE status IN ('pending', 'retrying')
     ORDER BY id DESC LIMIT ?`,
  );
  const selectOutboxByStatusStmt = db.prepare<[string, number], RetainOutboxRow>(
    `SELECT * FROM retain_outbox WHERE status = ? ORDER BY id DESC LIMIT ?`,
  );
  const selectThreadOutboxStmt = db.prepare<[string, number], RetainOutboxRow>(
    `SELECT * FROM retain_outbox WHERE thread_id = ? ORDER BY id DESC LIMIT ?`,
  );
  const selectOutboxSummaryStmt = db.prepare<
    [],
    {
      pending: number;
      retrying: number;
      sent: number;
      failed: number;
      blocked: number;
      total: number;
    }
  >(
    `SELECT
       SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
       SUM(CASE WHEN status = 'retrying' THEN 1 ELSE 0 END) AS retrying,
       SUM(CASE WHEN status = 'sent' THEN 1 ELSE 0 END) AS sent,
       SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
       SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END) AS blocked,
       COUNT(*) AS total
     FROM retain_outbox`,
  );

  const claimedByThread = new Map<string, ThreadHindsightOverrides | null>();

  function pendingKey(projectId: string | null): string {
    return `${KV_PENDING_NEW_THREAD_PREFIX}${projectId && projectId.trim() ? projectId.trim() : "__global__"}`;
  }

  function rememberClaim(threadId: string, overrides: ThreadHindsightOverrides | null): void {
    if (claimedByThread.has(threadId)) claimedByThread.delete(threadId);
    claimedByThread.set(threadId, overrides);
    while (claimedByThread.size > MAX_CLAIMED_THREADS) {
      const oldest = claimedByThread.keys().next().value;
      if (oldest === undefined) break;
      claimedByThread.delete(oldest);
    }
  }

  function hasAnyOverrideKeys(overrides: ThreadHindsightOverrides): boolean {
    return (
      overrides.enabled !== undefined ||
      overrides.autoRecall !== undefined ||
      overrides.autoRetain !== undefined ||
      overrides.recallBanks !== undefined ||
      overrides.retainBanks !== undefined ||
      overrides.firstTurnWait !== undefined
    );
  }

  function readJson<T>(key: string, fallback: T): T {
    const row = getKvStmt.get(key);
    if (!row) return fallback;
    try {
      return JSON.parse(row.value_json) as T;
    } catch {
      return fallback;
    }
  }

  function writeJson(key: string, value: unknown): void {
    setKvStmt.run(key, JSON.stringify(value), new Date().toISOString());
  }

  function getDefaultServerId(): string | null {
    const rows = selectServersStmt.all();
    return rows.find((r) => r.is_default === 1)?.id ?? rows[0]?.id ?? null;
  }

  function readBankList(key: string): string[] {
    const raw = readJson<unknown>(key, []);
    if (!Array.isArray(raw)) return [];
    const fallbackServerId = getDefaultServerId();
    return normalizeBankRefs(
      raw.filter((item): item is string => typeof item === "string"),
      fallbackServerId,
    );
  }

  function readDisabledBanks(): string[] {
    const raw = readJson<unknown>(KV_DISABLED_BANKS, []);
    if (!Array.isArray(raw)) return [];
    return normalizeBankRefs(raw.filter((item): item is string => typeof item === "string"));
  }

  function pruneBankOverride(
    override: BankRuleOverride | undefined,
    predicate: (ref: string) => boolean,
    fallbackServerId: string | null,
  ): BankRuleOverride | undefined {
    if (!override) return undefined;
    const filtered = normalizeBankRefs(override.banks, fallbackServerId).filter(predicate);
    if (override.mode === "append") {
      return filtered.length > 0 ? { mode: "append", banks: filtered } : undefined;
    }
    return { mode: "replace", banks: filtered };
  }

  function pruneRoutingRules(
    predicate: (ref: string) => boolean,
    fallbackServerId: string | null,
  ): void {
    const raw = readJson<unknown>(KV_ROUTING_RULES, null);
    if (!Array.isArray(raw) || raw.length === 0) return;
    let changed = false;
    const nextRules: RoutingRule[] = [];

    for (const item of raw) {
      const parsed = routingRuleSchema.safeParse(item);
      if (!parsed.success) {
        changed = true;
        continue;
      }
      const rule = parsed.data;
      if (rule.action.kind === "disable") {
        nextRules.push(rule);
        continue;
      }
      const nextRecall = pruneBankOverride(rule.action.recallBanks, predicate, fallbackServerId);
      const nextRetain = pruneBankOverride(rule.action.retainBanks, predicate, fallbackServerId);
      const recallChanged =
        JSON.stringify(nextRecall ?? null) !== JSON.stringify(rule.action.recallBanks ?? null);
      const retainChanged =
        JSON.stringify(nextRetain ?? null) !== JSON.stringify(rule.action.retainBanks ?? null);
      if (!recallChanged && !retainChanged) {
        nextRules.push(rule);
        continue;
      }
      changed = true;
      const nextAction = {
        kind: "configure" as const,
        ...(rule.action.autoRecall !== undefined ? { autoRecall: rule.action.autoRecall } : {}),
        ...(rule.action.autoRetain !== undefined ? { autoRetain: rule.action.autoRetain } : {}),
        ...(rule.action.firstTurnWait !== undefined
          ? { firstTurnWait: rule.action.firstTurnWait }
          : {}),
        ...(nextRecall ? { recallBanks: nextRecall } : {}),
        ...(nextRetain ? { retainBanks: nextRetain } : {}),
      };
      const validated = routingRuleSchema.safeParse({ ...rule, action: nextAction });
      if (validated.success) {
        nextRules.push(validated.data);
      }
    }

    if (changed) {
      writeJson(KV_ROUTING_RULES, nextRules);
    }
  }

  function pruneRefFromSettings(targetRef: string): void {
    const fallbackServerId = getDefaultServerId();
    for (const key of [KV_DEFAULT_RECALL_BANKS, KV_DEFAULT_RETAIN_BANKS]) {
      const raw = readJson<unknown>(key, []);
      if (!Array.isArray(raw)) continue;
      const normalized = normalizeBankRefs(
        raw.filter((x): x is string => typeof x === "string"),
        fallbackServerId,
      );
      const filtered = normalized.filter((ref) => ref !== targetRef);
      if (filtered.length !== normalized.length) {
        writeJson(key, filtered);
      }
    }

    const rawMentions = readJson<unknown>(KV_MENTION_CONFIG, null);
    if (rawMentions) {
      const parsedMentions = parseMentionFilterConfig(rawMentions);
      if (parsedMentions.bankScope.kind === "custom") {
        const normalized = normalizeBankRefs(parsedMentions.bankScope.banks, fallbackServerId);
        const filtered = normalized.filter((ref) => ref !== targetRef);
        if (filtered.length !== normalized.length) {
          writeJson(KV_MENTION_CONFIG, {
            ...parsedMentions,
            bankScope:
              filtered.length > 0
                ? { kind: "custom", banks: filtered }
                : { kind: "thread" },
          } satisfies MentionFilterConfig);
        }
      }
    }

    pruneRoutingRules((ref) => ref !== targetRef, fallbackServerId);
  }

  function pruneServerFromBankList(refs: readonly string[], serverId: string): string[] {
    return refs.filter((ref) => {
      const parsed = parseBankRef(ref);
      return !parsed || parsed.serverId !== serverId;
    });
  }

  const upsertServerTx = db.transaction((input: UpsertServerInput): StoredServer => {
    const now = new Date().toISOString();
    const existingRows = selectServersStmt.all();
    const trimmedUrl = input.apiUrl.trim().replace(/\/+$/, "");
    const trimmedName = input.name.trim();
    const normalizedPinned =
      input.pinnedBankId === undefined
        ? undefined
        : input.pinnedBankId?.trim() || null;

    if (input.id) {
      const validatedId = serverIdSchema.parse(input.id);
      const existing = selectServerByIdStmt.get(validatedId);
      if (existing) {
        const makeDefault =
          input.isDefault === true || (existing.is_default === 1 && input.isDefault !== false);
        if (makeDefault) {
          clearDefaultServersStmt.run();
        }
        updateServerStmt.run(
          trimmedName,
          trimmedUrl,
          normalizedPinned === undefined ? existing.pinned_bank_id : normalizedPinned,
          input.timeoutMs,
          makeDefault ? 1 : 0,
          input.isPrivate ?? existing.is_private === 1 ? 1 : 0,
          now,
          validatedId,
        );
        // Ensure at least one default server remains if the caller unchecked default.
        const after = selectServersStmt.all();
        if (after.length > 0 && !after.some((r) => r.is_default === 1)) {
          setDefaultServerStmt.run(after[0]!.id);
        }
        return mapServerRow(selectServerByIdStmt.get(validatedId)!);
      }

      const makeDefault = existingRows.length === 0 || input.isDefault === true;
      if (makeDefault) {
        clearDefaultServersStmt.run();
      }
      insertServerStmt.run(
        validatedId,
        trimmedName,
        trimmedUrl,
        normalizedPinned ?? null,
        input.timeoutMs,
        makeDefault ? 1 : 0,
        input.isPrivate ? 1 : 0,
        JSON.stringify(DEFAULT_CONNECTION_STATUS),
        now,
        now,
      );
      return mapServerRow(selectServerByIdStmt.get(validatedId)!);
    }

    const generatedId = slugifyServerId(
      trimmedName,
      existingRows.map((r) => r.id),
    );
    const makeDefault = existingRows.length === 0 || input.isDefault === true;
    if (makeDefault) {
      clearDefaultServersStmt.run();
    }
    insertServerStmt.run(
      generatedId,
      trimmedName,
      trimmedUrl,
      normalizedPinned ?? null,
      input.timeoutMs,
      makeDefault ? 1 : 0,
      input.isPrivate ? 1 : 0,
      JSON.stringify(DEFAULT_CONNECTION_STATUS),
      now,
      now,
    );
    return mapServerRow(selectServerByIdStmt.get(generatedId)!);
  });

  const deleteServerTx = db.transaction(
    (serverId: string): { deleted: boolean; nextDefaultServerId: string | null } => {
      const existing = selectServerByIdStmt.get(serverId);
      if (!existing) {
        return { deleted: false, nextDefaultServerId: getDefaultServerId() };
      }

      deleteServerStmt.run(serverId);
      clearBanksForServerStmt.run(serverId);

      const remaining = selectServersStmt.all();
      let nextDefaultServerId: string | null = null;
      if (remaining.length > 0) {
        const currentDefault = remaining.find((r) => r.is_default === 1);
        if (currentDefault) {
          nextDefaultServerId = currentDefault.id;
        } else {
          nextDefaultServerId = remaining[0]!.id;
          setDefaultServerStmt.run(nextDefaultServerId);
        }
      }

      // Prune deleted server's BankRefs from default recall/retain lists & custom mentions.
      const prevRecall = readJson<unknown>(KV_DEFAULT_RECALL_BANKS, []);
      if (Array.isArray(prevRecall)) {
        const filtered = pruneServerFromBankList(
          prevRecall.filter((x): x is string => typeof x === "string"),
          serverId,
        );
        writeJson(KV_DEFAULT_RECALL_BANKS, filtered);
      }
      const prevRetain = readJson<unknown>(KV_DEFAULT_RETAIN_BANKS, []);
      if (Array.isArray(prevRetain)) {
        const filtered = pruneServerFromBankList(
          prevRetain.filter((x): x is string => typeof x === "string"),
          serverId,
        );
        writeJson(KV_DEFAULT_RETAIN_BANKS, filtered);
      }
      const prevMentions = readJson<unknown>(KV_MENTION_CONFIG, null);
      if (prevMentions) {
        const parsedMentions = parseMentionFilterConfig(prevMentions);
        if (parsedMentions.bankScope.kind === "custom") {
          const nextCustom = pruneServerFromBankList(parsedMentions.bankScope.banks, serverId);
          if (nextCustom.length !== parsedMentions.bankScope.banks.length) {
            writeJson(KV_MENTION_CONFIG, {
              ...parsedMentions,
              bankScope:
                nextCustom.length > 0
                  ? { kind: "custom", banks: nextCustom }
                  : { kind: "thread" },
            } satisfies MentionFilterConfig);
          }
        }
      }

      const prevDisabled = readDisabledBanks();
      const nextDisabled = pruneServerFromBankList(prevDisabled, serverId);
      if (nextDisabled.length !== prevDisabled.length) {
        writeJson(KV_DISABLED_BANKS, nextDisabled);
      }
      const fallbackServerId = nextDefaultServerId;
      pruneRoutingRules((ref) => {
        const parsed = parseBankRef(ref, fallbackServerId);
        return !parsed || parsed.serverId !== serverId;
      }, fallbackServerId);

      return { deleted: true, nextDefaultServerId };
    },
  );

  const replaceServerBanksTx = db.transaction(
    (serverId: string, banks: readonly HindsightWireBank[], fetchedAt: string) => {
      clearBanksForServerStmt.run(serverId);
      for (const bank of banks) {
        insertServerBankStmt.run(
          serverId,
          bank.bankId,
          bank.name,
          bank.mission,
          bank.factCount,
          bank.displayAlias,
          bank.updatedAt,
          bank.lastWriteAt,
          fetchedAt,
        );
      }
    },
  );

  return {
    listServers(): StoredServer[] {
      return selectServersStmt.all().map(mapServerRow);
    },

    getServer(serverId: string): StoredServer | null {
      const row = selectServerByIdStmt.get(serverId);
      return row ? mapServerRow(row) : null;
    },

    getDefaultServer(): StoredServer | null {
      const servers = this.listServers();
      return servers.find((s) => s.isDefault) ?? servers[0] ?? null;
    },

    upsertServer(input: UpsertServerInput): StoredServer {
      return upsertServerTx(input);
    },

    deleteServer(serverId: string) {
      return deleteServerTx(serverId);
    },

    setServerConnection(serverId: string, connection: ConnectionStatus): void {
      updateServerConnectionStmt.run(
        JSON.stringify(connection),
        new Date().toISOString(),
        serverId,
      );
    },

    getBanks(serverId?: string, options?: { includeDisabled?: boolean }): HindsightBank[] {
      const includeDisabled = options?.includeDisabled ?? false;
      const disabledSet = new Set(readDisabledBanks());
      const rows = serverId
        ? selectBanksForServerStmt.all(serverId)
        : selectAllBanksStmt.all();
      const mapped = rows.map((row) => mapBankRow(row, disabledSet));
      return includeDisabled ? mapped : mapped.filter((bank) => !bank.disabled);
    },

    replaceServerBanks(
      serverId: string,
      banks: readonly HindsightWireBank[],
      fetchedAt = new Date().toISOString(),
    ): void {
      replaceServerBanksTx(serverId, banks, fetchedAt);
    },

    getDisabledBanks(): string[] {
      return readDisabledBanks();
    },

    setBankEnabled(serverId: string, bankId: string, enabled: boolean): string[] {
      const targetRef = formatBankRef(serverId, bankId);
      const current = readDisabledBanks();
      const next = enabled
        ? current.filter((ref) => ref !== targetRef)
        : normalizeBankRefs([...current, targetRef]);
      writeJson(KV_DISABLED_BANKS, next);
      if (!enabled) {
        pruneRefFromSettings(targetRef);
      }
      return next;
    },

    getDefaultBanks(): DefaultBanks {
      return {
        recallBanks: readBankList(KV_DEFAULT_RECALL_BANKS),
        retainBanks: readBankList(KV_DEFAULT_RETAIN_BANKS),
      };
    },

    getServerSyncIntervalMinutes(): number {
      const raw = readJson<unknown>(
        KV_SERVER_SYNC_INTERVAL_MINUTES,
        DEFAULT_SERVER_SYNC_INTERVAL_MINUTES,
      );
      if (typeof raw === "number" && Number.isFinite(raw)) {
        return Math.max(0, Math.min(1440, Math.round(raw)));
      }
      return DEFAULT_SERVER_SYNC_INTERVAL_MINUTES;
    },

    setServerSyncIntervalMinutes(minutes: number): number {
      const clamped = Number.isFinite(minutes)
        ? Math.max(0, Math.min(1440, Math.round(minutes)))
        : DEFAULT_SERVER_SYNC_INTERVAL_MINUTES;
      writeJson(KV_SERVER_SYNC_INTERVAL_MINUTES, clamped);
      return clamped;
    },

    setDefaultBanks(patch: { recallBanks?: string[]; retainBanks?: string[] }): DefaultBanks {
      const fallbackServerId = getDefaultServerId();
      if (patch.recallBanks !== undefined) {
        writeJson(
          KV_DEFAULT_RECALL_BANKS,
          normalizeBankRefs(patch.recallBanks, fallbackServerId),
        );
      }
      if (patch.retainBanks !== undefined) {
        writeJson(
          KV_DEFAULT_RETAIN_BANKS,
          normalizeBankRefs(patch.retainBanks, fallbackServerId),
        );
      }
      return this.getDefaultBanks();
    },

    getDisabledProviders(): string[] {
      const raw = readJson<unknown>(KV_DISABLED_PROVIDERS, []);
      if (!Array.isArray(raw)) return [];
      return normalizeStringIds(raw.filter((item): item is string => typeof item === "string"));
    },

    setDisabledProviders(providerIds: readonly string[]): string[] {
      const normalized = normalizeStringIds(providerIds);
      writeJson(KV_DISABLED_PROVIDERS, normalized);
      return normalized;
    },

    getRoutingRules(): RoutingRule[] {
      const raw = readJson<unknown>(KV_ROUTING_RULES, []);
      if (!Array.isArray(raw)) return [];
      const fallbackServerId = getDefaultServerId();
      const out: RoutingRule[] = [];
      for (const item of raw) {
        const parsed = routingRuleSchema.safeParse(item);
        if (!parsed.success) continue;
        const rule = parsed.data;
        if (rule.action.kind === "configure") {
          const nextRecall = rule.action.recallBanks
            ? {
                ...rule.action.recallBanks,
                banks: normalizeBankRefs(rule.action.recallBanks.banks, fallbackServerId),
              }
            : undefined;
          const nextRetain = rule.action.retainBanks
            ? {
                ...rule.action.retainBanks,
                banks: normalizeBankRefs(rule.action.retainBanks.banks, fallbackServerId),
              }
            : undefined;
          out.push({
            ...rule,
            action: {
              ...rule.action,
              ...(nextRecall ? { recallBanks: nextRecall as BankRuleOverride } : {}),
              ...(nextRetain ? { retainBanks: nextRetain as BankRuleOverride } : {}),
            },
          });
        } else {
          out.push(rule);
        }
      }
      return out;
    },

    setRoutingRules(rules: readonly RoutingRule[]): RoutingRule[] {
      const fallbackServerId = getDefaultServerId();
      const seenIds = new Set<string>();
      const normalized: RoutingRule[] = [];
      for (const raw of rules) {
        const parsed = routingRuleSchema.parse(raw);
        if (seenIds.has(parsed.id)) continue;
        seenIds.add(parsed.id);
        if (parsed.action.kind === "configure") {
          const nextRecall = parsed.action.recallBanks
            ? {
                ...parsed.action.recallBanks,
                banks: normalizeBankRefs(parsed.action.recallBanks.banks, fallbackServerId),
              }
            : undefined;
          const nextRetain = parsed.action.retainBanks
            ? {
                ...parsed.action.retainBanks,
                banks: normalizeBankRefs(parsed.action.retainBanks.banks, fallbackServerId),
              }
            : undefined;
          normalized.push({
            ...parsed,
            action: {
              ...parsed.action,
              ...(nextRecall ? { recallBanks: nextRecall as BankRuleOverride } : {}),
              ...(nextRetain ? { retainBanks: nextRetain as BankRuleOverride } : {}),
            },
          });
        } else {
          normalized.push(parsed);
        }
      }
      writeJson(KV_ROUTING_RULES, normalized);
      return normalized;
    },

    getMentionConfig(): MentionFilterConfig {
      const raw = readJson<unknown>(KV_MENTION_CONFIG, null);
      if (!raw) return DEFAULT_MENTION_CONFIG;
      const parsed = parseMentionFilterConfig(raw);
      if (parsed.bankScope.kind !== "custom") return parsed;
      const fallbackServerId = getDefaultServerId();
      const banks = normalizeBankRefs(parsed.bankScope.banks, fallbackServerId);
      return {
        ...parsed,
        bankScope:
          banks.length > 0 ? { kind: "custom", banks } : { kind: "thread" },
      };
    },

    setMentionConfig(config: MentionFilterConfig): MentionFilterConfig {
      const fallbackServerId = getDefaultServerId();
      const parsed = mentionFilterConfigSchema.parse(config);
      const normalized: MentionFilterConfig =
        parsed.bankScope.kind === "custom"
          ? {
              ...parsed,
              bankScope: {
                kind: "custom",
                banks: normalizeBankRefs(parsed.bankScope.banks, fallbackServerId),
              },
            }
          : parsed;
      writeJson(KV_MENTION_CONFIG, normalized);
      return normalized;
    },

    getAutoRecallConfig(): AutoRecallConfig {
      const raw = readJson<unknown>(KV_AUTO_RECALL_CONFIG, null);
      return raw ? parseAutoRecallConfig(raw) : DEFAULT_AUTO_RECALL_CONFIG;
    },

    setAutoRecallConfig(config: AutoRecallConfig): AutoRecallConfig {
      const parsed = autoRecallConfigSchema.parse(config);
      writeJson(KV_AUTO_RECALL_CONFIG, parsed);
      return parsed;
    },

    getAutoRetainConfig(): AutoRetainConfig {
      const raw = readJson<unknown>(KV_AUTO_RETAIN_CONFIG, null);
      return raw ? parseAutoRetainConfig(raw) : DEFAULT_AUTO_RETAIN_CONFIG;
    },

    setAutoRetainConfig(config: AutoRetainConfig): AutoRetainConfig {
      const parsed = autoRetainConfigSchema.parse(config);
      writeJson(KV_AUTO_RETAIN_CONFIG, parsed);
      return parsed;
    },

    appendRecallLog(input: AppendRecallLogInput): RecallLogEntry {
      const createdAt = input.createdAt ?? new Date().toISOString();
      const info = insertRecallLogStmt.run(
        input.threadId,
        input.queuedMessageId ?? null,
        input.mode,
        input.budget,
        input.query,
        JSON.stringify(input.banks),
        input.injectedCount,
        input.dedupedCount,
        input.droppedLowScoreCount,
        Math.max(0, Math.round(input.latencyMs)),
        input.warmLatencyMs != null ? Math.max(0, Math.round(input.warmLatencyMs)) : null,
        input.status,
        input.error ?? null,
        JSON.stringify(input.items),
        input.formattedText ?? null,
        createdAt,
        createdAt,
        input.injectedAt ?? (input.status === "injected" ? createdAt : null),
      );
      pruneThreadRecallLogStmt.run(
        input.threadId,
        input.threadId,
        MAX_RECALL_LOG_PER_THREAD,
      );
      const row = selectRecallLogByIdStmt.get(Number(info.lastInsertRowid))!;
      return mapRecallLogRow(row);
    },

    updateRecallLog(id: number, patch: UpdateRecallLogPatch): RecallLogEntry | null {
      const existing = selectRecallLogByIdStmt.get(id);
      if (!existing) return null;
      // State-machine invariant: a delivered recall (`injected` or `steered`) is terminal
      // and must never be downgraded to `superseded`, `expired`, `warming`, or `prewarmed`.
      const isTerminalDelivered =
        existing.status === "injected" || existing.status === "steered";
      if (
        isTerminalDelivered &&
        patch.status !== undefined &&
        patch.status !== "injected" &&
        patch.status !== "steered"
      ) {
        return mapRecallLogRow(existing);
      }
      const now = new Date().toISOString();
      const nextStatus = patch.status ?? existing.status;
      updateRecallLogStmt.run(
        patch.queuedMessageId !== undefined ? patch.queuedMessageId : existing.queued_message_id,
        patch.query !== undefined ? patch.query : existing.query,
        patch.banks !== undefined ? JSON.stringify(patch.banks) : existing.banks_json,
        patch.injectedCount !== undefined ? patch.injectedCount : existing.injected_count,
        patch.dedupedCount !== undefined ? patch.dedupedCount : existing.deduped_count,
        patch.droppedLowScoreCount !== undefined
          ? patch.droppedLowScoreCount
          : existing.dropped_low_score_count,
        patch.latencyMs !== undefined ? Math.max(0, Math.round(patch.latencyMs)) : existing.latency_ms,
        patch.warmLatencyMs !== undefined
          ? patch.warmLatencyMs != null
            ? Math.max(0, Math.round(patch.warmLatencyMs))
            : null
          : existing.warm_latency_ms,
        nextStatus,
        patch.error !== undefined ? patch.error : existing.error,
        patch.items !== undefined ? JSON.stringify(patch.items) : existing.items_json,
        patch.formattedText !== undefined ? patch.formattedText : existing.formatted_text,
        now,
        patch.injectedAt !== undefined
          ? patch.injectedAt
          : nextStatus === "injected" && !existing.injected_at
            ? now
            : existing.injected_at,
        id,
      );
      const updated = selectRecallLogByIdStmt.get(id);
      return updated ? mapRecallLogRow(updated) : null;
    },

    expireStaleRecallLogs(nowMs = Date.now()): number {
      const nowIso = new Date(nowMs).toISOString();
      const prewarmCutoff = new Date(nowMs - STALE_PREWARM_TTL_MS).toISOString();
      const warmingCutoff = new Date(nowMs - STALE_WARMING_TTL_MS).toISOString();
      const r1 = expireStalePrewarmedStmt.run(nowIso, prewarmCutoff);
      const r2 = expireStaleWarmingStmt.run(nowIso, warmingCutoff);
      return Number(r1.changes ?? 0) + Number(r2.changes ?? 0);
    },

    expireOrphanedWarmingLogs(nowMs = Date.now()): number {
      const nowIso = new Date(nowMs).toISOString();
      const r = expireStaleWarmingStmt.run(nowIso, nowIso);
      return Number(r.changes ?? 0);
    },

    listThreadRecallLog(threadId: string, limit = 30): RecallLogEntry[] {
      this.expireStaleRecallLogs();
      const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
      return selectThreadRecallLogStmt.all(threadId, safeLimit).map(mapRecallLogRow);
    },

    listRecentRecallLogs(limit = 30): RecallLogEntry[] {
      this.expireStaleRecallLogs();
      const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
      return selectRecentRecallLogsStmt.all(safeLimit).map(mapRecallLogRow);
    },

    getGlobalRecallSummary(): GlobalRecallSummary {
      this.expireStaleRecallLogs();
      const row = selectGlobalRecallStatsStmt.get();
      return {
        total: Number(row?.total ?? 0),
        injected: Number(row?.injected ?? 0),
        warming: Number(row?.warming ?? 0),
        prewarmed: Number(row?.prewarmed ?? 0),
        empty: Number(row?.empty ?? 0),
        error: Number(row?.error ?? 0),
        avgLatencyMs: Math.max(0, Math.round(Number(row?.avg_latency_ms ?? 0))),
        totalMemoriesInjected: Number(row?.total_memories_injected ?? 0),
      };
    },

    getRecentInjectedMemoryIds(threadId: string, windowTurns: number): Set<string> {
      const out = new Set<string>();
      if (windowTurns <= 0) return out;
      const rows = selectRecentInjectedLogsStmt.all(threadId, windowTurns);
      for (const row of rows) {
        try {
          const parsed = JSON.parse(row.items_json);
          if (!Array.isArray(parsed)) continue;
          for (const raw of parsed) {
            if (
              raw &&
              typeof raw === "object" &&
              (raw as { status?: unknown }).status === "injected" &&
              typeof (raw as { id?: unknown }).id === "string" &&
              (raw as { id: string }).id
            ) {
              out.add((raw as { id: string }).id);
            }
          }
        } catch {
          // Ignore malformed legacy row
        }
      }
      return out;
    },

    clearThreadRecallLog(threadId: string): number {
      const info = clearThreadRecallLogStmt.run(threadId);
      return Number(info.changes ?? 0);
    },

    upsertRecallJob(input: UpsertRecallJobInput): {
      job: StoredRecallJob;
      enqueued: boolean;
      supersededLogId: number | null;
    } {
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const expiresIso = new Date(nowMs + Math.max(1_000, input.ttlMs)).toISOString();
      const slotKey = formatRecallSlotKey(input.slot);
      const threadId = input.slot.threadId;
      const queuedMessageId =
        input.slot.kind === "queued-message" ? input.slot.queuedMessageId : null;
      const existing = selectRecallJobStmt.get(slotKey);

      if (
        existing &&
        !input.forceRequeue &&
        (existing.status === "pending" ||
          existing.status === "running" ||
          existing.status === "ready") &&
        existing.expires_at > nowIso &&
        existing.banks_key === input.banksKey &&
        existing.content_hash === input.contentHash
      ) {
        return {
          job: mapRecallJobRow(existing),
          enqueued: false,
          supersededLogId: null,
        };
      }

      const supersededLogId =
        existing &&
        (existing.status === "pending" ||
          existing.status === "running" ||
          existing.status === "ready") &&
        existing.log_id !== null &&
        existing.log_id !== input.logId
          ? existing.log_id
          : null;

      const nextGen = (existing?.generation ?? 0) + 1;
      upsertRecallJobStmt.run(
        slotKey,
        threadId,
        queuedMessageId,
        input.banksKey,
        input.contentHash,
        input.query,
        JSON.stringify([...input.excludeThreadIds]),
        "pending",
        nextGen,
        input.allowMidTurnSteer ? 1 : 0,
        input.storeInThreadSlot ? 1 : 0,
        null,
        input.logId,
        null,
        0,
        null,
        nowIso,
        nowIso,
        expiresIso,
      );
      const saved = selectRecallJobStmt.get(slotKey);
      return {
        job: mapRecallJobRow(saved!),
        enqueued: true,
        supersededLogId,
      };
    },

    getRecallJob(slotKey: string): StoredRecallJob | null {
      const row = selectRecallJobStmt.get(slotKey);
      return row ? mapRecallJobRow(row) : null;
    },

    setRecallJobLogId(slotKey: string, generation: number, logId: number): void {
      setRecallJobLogIdStmt.run(logId, new Date().toISOString(), slotKey, generation);
    },

    hasReadyRecallJob(slotKey: string, banksKey: string, nowMs = Date.now()): boolean {
      const row = selectRecallJobStmt.get(slotKey);
      if (!row || row.status !== "ready") return false;
      const nowIso = new Date(nowMs).toISOString();
      if (row.expires_at <= nowIso) {
        expireRecallJobsStmt.run(nowIso, nowIso);
        return false;
      }
      return row.banks_key === banksKey && Boolean(row.result_json);
    },

    claimReadyRecallJob(
      slotKey: string,
      banksKey: string,
      nowMs = Date.now(),
    ): ReadyRecallJob | null {
      const nowIso = new Date(nowMs).toISOString();
      const row = selectRecallJobStmt.get(slotKey);
      if (!row || row.status !== "ready") return null;
      if (row.expires_at <= nowIso) {
        expireRecallJobsStmt.run(nowIso, nowIso);
        return null;
      }
      if (row.banks_key !== banksKey || !row.result_json) {
        return null;
      }
      const parsedResult = parsePipelineOutputJson(row.result_json);
      if (!parsedResult) return null;
      const info = claimReadyRecallJobStmt.run(nowIso, slotKey, banksKey, nowIso);
      if (Number(info.changes ?? 0) !== 1) return null;
      const mapped = mapRecallJobRow(row);
      return mapped.status === "ready" ? { ...mapped, updatedAt: nowIso, result: parsedResult } : null;
    },

    claimNextPendingRecallJob(nowMs = Date.now()): RunningRecallJob | null {
      const nowIso = new Date(nowMs).toISOString();
      const candidate = selectNextPendingRecallJobStmt.get(nowIso);
      if (!candidate) return null;
      const info = markRecallJobRunningStmt.run(nowIso, candidate.slot_key, candidate.generation);
      if (Number(info.changes ?? 0) !== 1) return null;
      const updated = selectRecallJobStmt.get(candidate.slot_key);
      const mapped = updated ? mapRecallJobRow(updated) : null;
      return mapped?.status === "running" ? mapped : null;
    },

    promoteRecallJobForActiveTurn(slotKey: string): StoredRecallJob | null {
      const nowIso = new Date().toISOString();
      const info = promoteRecallJobStmt.run(nowIso, slotKey);
      if (Number(info.changes ?? 0) === 0) return null;
      const updated = selectRecallJobStmt.get(slotKey);
      return updated ? mapRecallJobRow(updated) : null;
    },

    markRecallJobReleased(slotKey: string): void {
      const nowIso = new Date().toISOString();
      markRecallJobReleasedStmt.run(nowIso, nowIso, slotKey);
    },

    isQueuedMessageReleased(queuedMessageId: string): boolean {
      const row = selectRecallJobStmt.get(`qmsg:${queuedMessageId}`);
      if (!row) return false;
      return row.released_at !== null || row.status === "consumed";
    },

    completeRecallJob(
      slotKey: string,
      generation: number,
      opts:
        | {
            status: "ready";
            result: RecallPipelineOutput;
            ttlMs?: number;
            targetSlotKey?: string | null;
            logId?: number | null;
          }
        | {
            status: "consumed";
            logId?: number | null;
          }
        | {
            status: "failed";
            error: string;
            logId?: number | null;
          },
    ): { applied: boolean; supersededTargetLogId: number | null } {
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const ttlMs = opts.status === "ready" ? (opts.ttlMs ?? STALE_PREWARM_TTL_MS) : STALE_PREWARM_TTL_MS;
      const expiresIso = new Date(nowMs + Math.max(1_000, ttlMs)).toISOString();
      const current = selectRecallJobStmt.get(slotKey);
      if (
        !current ||
        current.generation !== generation ||
        (current.status !== "pending" && current.status !== "running")
      ) {
        return { applied: false, supersededTargetLogId: null };
      }

      const resultJson = opts.status === "ready" ? JSON.stringify(opts.result) : null;
      const errorMsg = opts.status === "failed" ? opts.error : null;
      const targetSlot =
        opts.status === "ready" && opts.targetSlotKey && opts.targetSlotKey !== slotKey
          ? opts.targetSlotKey
          : null;

      if (targetSlot) {
        // Move the ready cache into `thread:<threadId>` while marking the original `qmsg:<id>` slot consumed.
        const existingTarget = selectRecallJobStmt.get(targetSlot);
        const supersededTargetLogId =
          existingTarget &&
          (existingTarget.status === "pending" ||
            existingTarget.status === "running" ||
            existingTarget.status === "ready") &&
          existingTarget.log_id !== null &&
          existingTarget.log_id !== (opts.logId ?? current.log_id)
            ? existingTarget.log_id
            : null;
        const targetGen = (existingTarget?.generation ?? 0) + 1;
        completeRecallJobSameSlotStmt.run(
          "consumed",
          null,
          null,
          opts.logId ?? current.log_id,
          nowIso,
          expiresIso,
          slotKey,
          generation,
        );
        upsertRecallJobStmt.run(
          targetSlot,
          current.thread_id,
          null,
          current.banks_key,
          current.content_hash,
          current.query,
          current.exclude_thread_ids_json,
          "ready",
          targetGen,
          0,
          1,
          null,
          opts.logId ?? current.log_id,
          resultJson,
          current.attempts,
          null,
          nowIso,
          nowIso,
          expiresIso,
        );
        return { applied: true, supersededTargetLogId };
      }

      const info = completeRecallJobSameSlotStmt.run(
        opts.status,
        resultJson,
        errorMsg,
        opts.logId ?? null,
        nowIso,
        expiresIso,
        slotKey,
        generation,
      );
      return {
        applied: Number(info.changes ?? 0) === 1,
        supersededTargetLogId: null,
      };
    },

    cancelRecallJob(slotKey: string): {
      cancelled: boolean;
      logId: number | null;
      threadId: string | null;
    } {
      const existing = selectRecallJobStmt.get(slotKey);
      if (
        !existing ||
        (existing.status !== "pending" &&
          existing.status !== "running" &&
          existing.status !== "ready")
      ) {
        return { cancelled: false, logId: null, threadId: null };
      }
      const info = cancelRecallJobStmt.run(new Date().toISOString(), slotKey);
      return {
        cancelled: Number(info.changes ?? 0) === 1,
        logId: existing.log_id,
        threadId: existing.thread_id,
      };
    },

    cancelThreadRecallJobs(threadId: string): Array<{ logId: number | null; threadId: string }> {
      const active = selectActiveThreadRecallJobsStmt.all(threadId);
      if (active.length === 0) return [];
      cancelThreadRecallJobsStmt.run(new Date().toISOString(), threadId);
      return active.map((r) => ({ logId: r.log_id, threadId: r.thread_id }));
    },

    hasActiveQueuedRecallJobForThread(threadId: string, nowMs = Date.now()): boolean {
      const row = selectHasActiveQueuedJobStmt.get(threadId, new Date(nowMs).toISOString());
      return Number(row?.cnt ?? 0) > 0;
    },

    listActiveQueuedRecallJobs(): StoredRecallJob[] {
      return selectActiveQueuedRecallJobsStmt.all().map(mapRecallJobRow);
    },

    sweepExpiredRecallJobs(nowMs = Date.now()): {
      expiredLogEntries: Array<{ logId: number; threadId: string }>;
    } {
      const nowIso = new Date(nowMs).toISOString();
      const expired = selectExpiredRecallJobsStmt.all(nowIso);
      if (expired.length > 0) {
        expireRecallJobsStmt.run(nowIso, nowIso);
      }
      const pruneBefore = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
      pruneOldTerminalRecallJobsStmt.run(pruneBefore);
      return {
        expiredLogEntries: expired
          .filter((r) => r.log_id !== null)
          .map((r) => ({ logId: r.log_id!, threadId: r.thread_id })),
      };
    },

    recoverRecallJobsOnStartup(nowMs = Date.now()): {
      requeuedCount: number;
      expiredLogEntries: Array<{ logId: number; threadId: string }>;
    } {
      const nowIso = new Date(nowMs).toISOString();
      const { expiredLogEntries } = this.sweepExpiredRecallJobs(nowMs);
      const requeued = requeueInterruptedRecallJobsStmt.run(nowIso, nowIso);
      return {
        requeuedCount: Number(requeued.changes ?? 0),
        expiredLogEntries,
      };
    },

    hasOneShotRecall(threadId: string): boolean {
      return readJson<boolean>(`${KV_ONE_SHOT_RECALL_PREFIX}${threadId}`, false) === true;
    },

    setOneShotRecall(threadId: string, enabled: boolean): boolean {
      const key = `${KV_ONE_SHOT_RECALL_PREFIX}${threadId}`;
      if (enabled) {
        writeJson(key, true);
        return true;
      }
      deleteKvStmt.run(key);
      return false;
    },

    consumeOneShotRecall(threadId: string): boolean {
      const key = `${KV_ONE_SHOT_RECALL_PREFIX}${threadId}`;
      const wasArmed = readJson<boolean>(key, false) === true;
      if (wasArmed) {
        deleteKvStmt.run(key);
      }
      return wasArmed;
    },

    hasPendingNewThreadOneShotRecall(projectId: string | null): boolean {
      const candidates = projectId
        ? [`${KV_PENDING_NEW_THREAD_ONE_SHOT_PREFIX}${projectId}`, `${KV_PENDING_NEW_THREAD_ONE_SHOT_PREFIX}__global__`]
        : [`${KV_PENDING_NEW_THREAD_ONE_SHOT_PREFIX}__global__`];
      return candidates.some((key) => readJson<boolean>(key, false) === true);
    },

    setPendingNewThreadOneShotRecall(projectId: string | null, enabled: boolean): boolean {
      const key = `${KV_PENDING_NEW_THREAD_ONE_SHOT_PREFIX}${projectId ?? "__global__"}`;
      if (enabled) {
        writeJson(key, true);
        return true;
      }
      deleteKvStmt.run(key);
      return false;
    },

    claimPendingNewThreadOneShotRecall(projectId: string | null, threadId: string): boolean {
      const candidates = projectId
        ? [`${KV_PENDING_NEW_THREAD_ONE_SHOT_PREFIX}${projectId}`, `${KV_PENDING_NEW_THREAD_ONE_SHOT_PREFIX}__global__`]
        : [`${KV_PENDING_NEW_THREAD_ONE_SHOT_PREFIX}__global__`];
      for (const key of candidates) {
        if (readJson<boolean>(key, false) === true) {
          deleteKvStmt.run(key);
          writeJson(`${KV_ONE_SHOT_RECALL_PREFIX}${threadId}`, true);
          return true;
        }
      }
      return false;
    },

    getThreadRetainCursor(threadId: string): ThreadRetainCursor | null {
      const row = selectCursorStmt.get(threadId);
      if (!row) return null;
      return {
        threadId: row.thread_id,
        lastSeq: row.last_seq,
        lastTurnKey: row.last_turn_key,
        initialParentThreadId: row.initial_parent_thread_id ?? null,
        sourceThreadId: row.source_thread_id ?? null,
        lineageLocked: row.lineage_locked === 1,
        updatedAt: row.updated_at,
      };
    },

    setThreadRetainCursor(
      threadId: string,
      lastSeq: number,
      lastTurnKey: string | null,
      lineage?: {
        initialParentThreadId?: string | null;
        sourceThreadId?: string | null;
        lockLineage?: boolean;
      },
    ): void {
      upsertCursorStmt.run(
        threadId,
        Math.max(0, Math.floor(lastSeq)),
        lastTurnKey,
        lineage?.initialParentThreadId ?? null,
        lineage?.sourceThreadId ?? null,
        lineage?.lockLineage ? 1 : 0,
        new Date().toISOString(),
      );
    },

    enqueueRetainItem(
      input: EnqueueRetainInput,
    ): { item: RetainOutboxItem; inserted: boolean } {
      const now = input.createdAt ?? new Date().toISOString();
      const status: RetainOutboxStatus = input.status ?? "pending";
      const updateMode = input.updateMode === "replace" ? "replace" : "append";
      const info = insertOutboxIgnoreStmt.run(
        input.operationId,
        input.threadId,
        input.threadTitle ?? null,
        input.turnKey,
        input.bankRef,
        updateMode,
        status,
        Math.max(1, Math.floor(input.maxAttempts)),
        input.lastError ?? null,
        JSON.stringify(input.tags),
        JSON.stringify(input.metadata),
        input.content,
        input.content.length,
        Math.max(0, Math.floor(input.redactionCount ?? 0)),
        JSON.stringify(input.redactedKinds ?? []),
        Math.max(0, Math.floor(input.toolCallCount ?? 0)),
        now,
        now,
      );
      const inserted = Number(info.changes ?? 0) > 0;
      if (inserted) {
        pruneSentOutboxStmt.run(MAX_RETAIN_OUTBOX_ROWS);
      }
      const row = selectOutboxByOpStmt.get(input.operationId)!;
      return { item: mapRetainOutboxRow(row), inserted };
    },

    listDueRetainItems(nowIso: string, limit = 10): RetainOutboxItem[] {
      const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
      return selectDueOutboxStmt.all(nowIso, safeLimit).map(mapRetainOutboxRow);
    },

    getNextRetainWakeAt(): string | null {
      const row = selectNextWakeStmt.get();
      return row?.next_retry_at ?? null;
    },

    markRetainSent(
      id: number,
      remoteOperationId: string | null,
    ): RetainOutboxItem | null {
      const now = new Date().toISOString();
      markOutboxSentStmt.run(remoteOperationId, now, now, id);
      const row = selectOutboxByIdStmt.get(id);
      return row ? mapRetainOutboxRow(row) : null;
    },

    markRetainFailure(
      id: number,
      opts: { error: string; permanent?: boolean; nextRetryAt: string | null },
    ): RetainOutboxItem | null {
      const existing = selectOutboxByIdStmt.get(id);
      if (!existing) return null;
      const nextAttempts = existing.attempts + 1;
      const exhausted = opts.permanent === true || nextAttempts >= existing.max_attempts;
      const nextStatus: RetainOutboxStatus = exhausted ? "failed" : "retrying";
      markOutboxFailureStmt.run(
        nextStatus,
        nextAttempts,
        exhausted ? null : opts.nextRetryAt,
        opts.error,
        new Date().toISOString(),
        id,
      );
      const updated = selectOutboxByIdStmt.get(id);
      return updated ? mapRetainOutboxRow(updated) : null;
    },

    retryRetainItem(id: number): RetainOutboxItem | null {
      retryOutboxItemStmt.run(new Date().toISOString(), id);
      const updated = selectOutboxByIdStmt.get(id);
      return updated ? mapRetainOutboxRow(updated) : null;
    },

    retryAllFailedRetain(): number {
      const info = retryAllFailedOutboxStmt.run(new Date().toISOString());
      return Number(info.changes ?? 0);
    },

    deleteRetainItem(id: number): boolean {
      const info = deleteOutboxItemStmt.run(id);
      return Number(info.changes ?? 0) > 0;
    },

    clearCompletedRetain(opts?: {
      includeFailed?: boolean;
      includeBlocked?: boolean;
    }): number {
      const statuses: string[] = ["sent"];
      if (opts?.includeFailed) statuses.push("failed");
      if (opts?.includeBlocked) statuses.push("blocked");
      const placeholders = statuses.map(() => "?").join(", ");
      const stmt = db.prepare(`DELETE FROM retain_outbox WHERE status IN (${placeholders})`);
      const info = stmt.run(...statuses);
      return Number(info.changes ?? 0);
    },

    listRetainOutbox(opts?: {
      status?: RetainOutboxStatus | "all" | "active";
      limit?: number;
    }): RetainOutboxItem[] {
      const limit = Math.max(1, Math.min(200, Math.floor(opts?.limit ?? 50)));
      const status = opts?.status ?? "all";
      if (status === "all") {
        return selectOutboxAllStmt.all(limit).map(mapRetainOutboxRow);
      }
      if (status === "active") {
        return selectOutboxActiveStmt.all(limit).map(mapRetainOutboxRow);
      }
      return selectOutboxByStatusStmt.all(status, limit).map(mapRetainOutboxRow);
    },

    listThreadRetainOutbox(threadId: string, limit = 30): RetainOutboxItem[] {
      const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
      return selectThreadOutboxStmt.all(threadId, safeLimit).map(mapRetainOutboxRow);
    },

    getRetainOutboxSummary(): RetainOutboxSummary {
      const row = selectOutboxSummaryStmt.get();
      return {
        pending: Number(row?.pending ?? 0),
        retrying: Number(row?.retrying ?? 0),
        sent: Number(row?.sent ?? 0),
        failed: Number(row?.failed ?? 0),
        blocked: Number(row?.blocked ?? 0),
        total: Number(row?.total ?? 0),
      };
    },

    getPendingNewThreadOverrides(projectId: string | null): ThreadHindsightOverrides {
      const raw = readJson<unknown>(pendingKey(projectId), null);
      const parsed = threadOverridesSchema.safeParse(raw);
      return parsed.success ? parsed.data : {};
    },

    setPendingNewThreadOverrides(
      projectId: string | null,
      overrides: ThreadHindsightOverrides,
    ): ThreadHindsightOverrides {
      const parsed = threadOverridesSchema.parse(overrides);
      const key = pendingKey(projectId);
      if (!hasAnyOverrideKeys(parsed)) {
        deleteKvStmt.run(key);
        return {};
      }
      writeJson(key, parsed);
      return parsed;
    },

    clearPendingNewThreadOverrides(projectId: string | null): void {
      deleteKvStmt.run(pendingKey(projectId));
    },

    claimPendingNewThreadOverrides(
      projectId: string | null,
      threadId: string,
    ): ThreadHindsightOverrides | null {
      if (claimedByThread.has(threadId)) {
        return claimedByThread.get(threadId) ?? null;
      }
      const candidates = projectId ? [pendingKey(projectId), pendingKey(null)] : [pendingKey(null)];
      for (const key of candidates) {
        const raw = readJson<unknown>(key, null);
        const parsed = threadOverridesSchema.safeParse(raw);
        if (parsed.success && hasAnyOverrideKeys(parsed.data)) {
          deleteKvStmt.run(key);
          rememberClaim(threadId, parsed.data);
          return parsed.data;
        }
      }
      rememberClaim(threadId, null);
      return null;
    },

    getPendingChildThreadOverrides(parentThreadId: string): ThreadHindsightOverrides {
      const raw = readJson<unknown>(`${KV_PENDING_CHILD_THREAD_PREFIX}${parentThreadId}`, null);
      const parsed = threadOverridesSchema.safeParse(raw);
      return parsed.success ? parsed.data : {};
    },

    setPendingChildThreadOverrides(
      parentThreadId: string,
      overrides: ThreadHindsightOverrides,
    ): ThreadHindsightOverrides {
      const parsed = threadOverridesSchema.parse(overrides);
      const key = `${KV_PENDING_CHILD_THREAD_PREFIX}${parentThreadId}`;
      if (!hasAnyOverrideKeys(parsed)) {
        deleteKvStmt.run(key);
        return {};
      }
      writeJson(key, parsed);
      return parsed;
    },

    clearPendingChildThreadOverrides(parentThreadId: string): void {
      deleteKvStmt.run(`${KV_PENDING_CHILD_THREAD_PREFIX}${parentThreadId}`);
    },

    claimPendingChildThreadOverrides(
      parentThreadId: string,
      childThreadId: string,
    ): ThreadHindsightOverrides | null {
      const claimKey = `child:${childThreadId}`;
      if (claimedByThread.has(claimKey)) {
        return claimedByThread.get(claimKey) ?? null;
      }
      const key = `${KV_PENDING_CHILD_THREAD_PREFIX}${parentThreadId}`;
      const raw = readJson<unknown>(key, null);
      const parsed = threadOverridesSchema.safeParse(raw);
      if (parsed.success && hasAnyOverrideKeys(parsed.data)) {
        deleteKvStmt.run(key);
        rememberClaim(claimKey, parsed.data);
        return parsed.data;
      }
      rememberClaim(claimKey, null);
      return null;
    },
  };
}
