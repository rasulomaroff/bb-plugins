import { z } from "zod";
import { parseServerEndpointUrl, type HindsightBudget } from "../shared/types.js";

/** Raw bank metadata returned by one Hindsight server (before attaching `serverId`). */
export interface HindsightWireBank {
  bankId: string;
  name: string | null;
  mission: string | null;
  factCount: number | null;
  displayAlias: string | null;
  updatedAt: string | null;
  lastWriteAt: string | null;
}

/**
 * Typed Hindsight HTTP client wrapper with Zod wire-response validation.
 *
 * Single transport seam shared across Settings, native agent tools, `@hindsight`
 * mentions, and future auto-recall / auto-retain pipelines so every BB surface
 * shares consistent timeouts, auth headers, schema parsing, and secret redaction.
 */

const USER_AGENT = "bb-plugin-hindsight/0.1.0";
const MAX_ERROR_BODY_CHARS = 240;
const BANK_PAGE_LIMIT = 200;
const MAX_BANKS_TOTAL = 500;

export type { HindsightBudget };

export interface HindsightClientOptions {
  apiUrl: string;
  apiKey?: string;
  timeoutMs: number;
  /** Optional fetch implementation override for deterministic unit testing. */
  fetchImpl?: typeof fetch;
}

export interface HindsightHealthResult {
  status: string;
  database: string | null;
  latencyMs: number;
}

export type HindsightTagsMatch = "any" | "all" | "any_strict" | "all_strict" | "exact";

export type HindsightTagGroup =
  | { tags: string[]; match?: HindsightTagsMatch }
  | { not: HindsightTagGroup }
  | { and: HindsightTagGroup[] }
  | { or: HindsightTagGroup[] };

export interface HindsightRecallOptions {
  query: string;
  budget?: HindsightBudget;
  maxTokens?: number;
  types?: string[];
  tags?: string[];
  tagsMatch?: HindsightTagsMatch;
  tagGroups?: HindsightTagGroup[];
  /** Request `include.source_facts` so observations carry underlying source-fact provenance. */
  includeSourceFacts?: boolean;
  minScore?: number | null;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface HindsightSourceFactOrigin {
  documentId: string | null;
  tags: string[];
}

export interface HindsightRecallItem {
  id: string;
  text: string;
  type: string | null;
  context: string | null;
  occurredStart: string | null;
  occurredEnd: string | null;
  mentionedAt: string | null;
  tags: string[];
  /** Hindsight document_id (e.g. BB thread ID) for raw facts, or null for untagged observations. */
  documentId?: string | null;
  /** Source fact provenance for consolidated observations when `includeSourceFacts` is requested. */
  sourceFactOrigins?: HindsightSourceFactOrigin[];
  /** True when Hindsight truncated or omitted one or more `source_fact_ids` from `source_facts`. */
  sourceFactsIncomplete?: boolean;
  /** Relevance score (final ranking score when available, otherwise reranker score), or null if absent. */
  score?: number | null;
  /** String metadata pairs returned by Hindsight (e.g. `source`, `machine`, `agent`). */
  metadata?: Record<string, string>;
}

export interface HindsightReflectOptions {
  query: string;
  budget?: HindsightBudget;
  maxTokens?: number;
  context?: string;
  tags?: string[];
  tagsMatch?: HindsightTagsMatch;
  tagGroups?: HindsightTagGroup[];
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface HindsightReflectResult {
  text: string;
}

export interface HindsightRetainItemInput {
  content: string;
  context?: string;
  timestamp?: string;
  documentId?: string;
  /** `"append"` concatenates onto an existing document (Hindsight >= 0.5.0); `"replace"` overwrites it. */
  updateMode?: "replace" | "append";
  tags?: string[];
  metadata?: Record<string, string>;
  observationScopes?: "shared" | "combined" | "per_tag";
}

export interface HindsightRetainOptions {
  items: HindsightRetainItemInput[];
  async?: boolean;
  documentTags?: string[];
  operationId?: string;
  signal?: AbortSignal;
}

export interface HindsightRetainResult {
  success: boolean;
  async: boolean;
  operationId: string | null;
}

export interface HindsightPageSearchHit {
  id: string;
  name: string;
  snippet: string;
  score: number | null;
  updatedAt: string | null;
}

export interface HindsightPageNode {
  id: string;
  kind: "folder" | "page";
  name: string;
  description: string | null;
  tags: string[];
  children: HindsightPageNode[];
}

export interface HindsightPage {
  id: string;
  name: string;
  type: string;
  description: string | null;
  tags: string[];
  body: string | null;
  markdown: string;
}

export interface HindsightMentalModel {
  id: string;
  bankId: string;
  name: string;
  sourceQuery: string | null;
  content: string | null;
  tags: string[];
  lastRefreshedAt: string | null;
  isStale: boolean;
}

export interface HindsightDirective {
  id: string;
  bankId: string;
  name: string;
  content: string;
  priority: number;
  isActive: boolean;
  tags: string[];
}

export class HindsightClientError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "HindsightClientError";
  }
}

/**
 * True when Hindsight returns HTTP 400 rejecting `update_mode: "append"`
 * because the target bank has `store_document_text` disabled.
 */
export function isAppendWithoutDocumentTextError(err: unknown): boolean {
  if (!(err instanceof HindsightClientError)) return false;
  if (err.status !== 400) return false;
  return /document text storage/i.test(err.message);
}

/** Validate and normalize a Hindsight base URL (strips trailing slashes). */
export function normalizeApiUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new HindsightClientError(
      "API URL is not configured. Enter your Hindsight server URL in Settings.",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HindsightClientError(
      "API URL must be a valid http:// or https:// address.",
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new HindsightClientError("API URL must start with http:// or https://.");
  }
  return parseServerEndpointUrl(trimmed).baseUrl;
}

/** Ensure API keys never leak into error messages or UI banners. */
export function redactSecret(text: string, secret?: string): string {
  if (!secret) return text;
  return text.split(secret).join("***");
}

function encodeSegment(segment: string): string {
  return encodeURIComponent(segment.trim());
}

function buildAbortSignal(timeoutMs: number, externalSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(Math.max(1000, timeoutMs));
  if (!externalSignal) return timeoutSignal;
  return AbortSignal.any([externalSignal, timeoutSignal]);
}

// ---------------------------------------------------------------------------
// Declarative Zod schemas for Hindsight HTTP API responses
// ---------------------------------------------------------------------------

const nullableTrimmedString = z
  .unknown()
  .optional()
  .transform((value) =>
    typeof value === "string" && value.trim() !== "" ? value.trim() : null,
  );

const nonNegIntOrNull = z
  .unknown()
  .optional()
  .transform((value) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0
      ? Math.trunc(value)
      : null,
  );

const finiteNumberOrNull = z
  .unknown()
  .optional()
  .transform((value) =>
    typeof value === "number" && Number.isFinite(value) ? value : null,
  );

const stringListFallback = z
  .unknown()
  .optional()
  .transform((value) => {
    if (!Array.isArray(value)) return [] as string[];
    return value
      .filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
      .map((entry) => entry.trim());
  });

const wireHealthSchema = z
  .object({
    status: nullableTrimmedString,
    database: nullableTrimmedString,
  })
  .loose();

const wireBankSchema = z
  .object({
    bank_id: nullableTrimmedString,
    bankId: nullableTrimmedString,
    id: nullableTrimmedString,
    name: nullableTrimmedString,
    mission: nullableTrimmedString,
    fact_count: nonNegIntOrNull,
    factCount: nonNegIntOrNull,
    display_alias: nullableTrimmedString,
    displayAlias: nullableTrimmedString,
    updated_at: nullableTrimmedString,
    updatedAt: nullableTrimmedString,
    last_write_at: nullableTrimmedString,
    lastWriteAt: nullableTrimmedString,
  })
  .loose()
  .transform((raw, ctx): HindsightWireBank => {
    const bankId = raw.bank_id ?? raw.bankId ?? raw.id;
    if (!bankId) {
      ctx.addIssue({ code: "custom", message: "Missing bank_id" });
      return z.NEVER;
    }
    return {
      bankId,
      name: raw.name,
      mission: raw.mission,
      factCount: raw.fact_count ?? raw.factCount,
      displayAlias: raw.display_alias ?? raw.displayAlias,
      updatedAt: raw.updated_at ?? raw.updatedAt,
      lastWriteAt: raw.last_write_at ?? raw.lastWriteAt,
    };
  });

const wireBankProfileSchema = z
  .object({
    bank_id: nullableTrimmedString,
    bankId: nullableTrimmedString,
    name: nullableTrimmedString,
    mission: nullableTrimmedString,
    background: nullableTrimmedString,
  })
  .loose();

const wireBankStatsSchema = z
  .object({
    bank_id: nullableTrimmedString,
    bankId: nullableTrimmedString,
    total_nodes: nonNegIntOrNull,
    totalNodes: nonNegIntOrNull,
    fact_count: nonNegIntOrNull,
    factCount: nonNegIntOrNull,
    last_memory_write_at: nullableTrimmedString,
    lastMemoryWriteAt: nullableTrimmedString,
    last_write_at: nullableTrimmedString,
    lastWriteAt: nullableTrimmedString,
  })
  .loose();

const wireBanksPageSchema = z.union([
  z.array(z.unknown()).transform((banks) => ({ banks, total: null as number | null })),
  z
    .object({
      banks: z.array(z.unknown()).catch([]),
      total: nonNegIntOrNull,
    })
    .loose(),
]);

const wireRecallScoresSchema = z
  .object({
    final: z.number().nullable().optional(),
    reranker: z.number().nullable().optional(),
    semantic: z.number().nullable().optional(),
    keyword: z.number().nullable().optional(),
  })
  .loose();

const stringRecordFallback = z
  .unknown()
  .optional()
  .transform((v): Record<string, string> => {
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    const out: Record<string, string> = {};
    for (const [key, val] of Object.entries(v as Record<string, unknown>)) {
      if (typeof val === "string" && val.trim()) {
        out[key] = val.trim();
      } else if (typeof val === "number" || typeof val === "boolean") {
        out[key] = String(val);
      }
    }
    return out;
  });

const wireRecallItemSchema = z
  .object({
    id: nullableTrimmedString,
    text: z.string().trim().min(1),
    type: nullableTrimmedString,
    context: nullableTrimmedString,
    occurred_start: nullableTrimmedString,
    occurredStart: nullableTrimmedString,
    occurred_end: nullableTrimmedString,
    occurredEnd: nullableTrimmedString,
    mentioned_at: nullableTrimmedString,
    mentionedAt: nullableTrimmedString,
    document_id: nullableTrimmedString,
    documentId: nullableTrimmedString,
    source_fact_ids: stringListFallback,
    sourceFactIds: stringListFallback,
    tags: stringListFallback,
    score: z
      .unknown()
      .optional()
      .transform((v) => (typeof v === "number" && Number.isFinite(v) ? v : null)),
    scores: z
      .unknown()
      .optional()
      .transform((v) => {
        const parsed = wireRecallScoresSchema.safeParse(v);
        return parsed.success ? parsed.data : null;
      }),
    metadata: stringRecordFallback,
  })
  .loose()
  .transform((raw) => ({
    item: {
      id: raw.id ?? "",
      text: raw.text,
      type: raw.type,
      context: raw.context,
      occurredStart: raw.occurred_start ?? raw.occurredStart,
      occurredEnd: raw.occurred_end ?? raw.occurredEnd,
      mentionedAt: raw.mentioned_at ?? raw.mentionedAt,
      documentId: raw.document_id ?? raw.documentId,
      tags: raw.tags,
      score:
        raw.scores?.final ??
        raw.scores?.reranker ??
        (typeof raw.score === "number" ? raw.score : null),
      metadata: raw.metadata,
    } satisfies HindsightRecallItem,
    sourceFactIds: raw.source_fact_ids.length > 0 ? raw.source_fact_ids : raw.sourceFactIds,
  }));

const wireSourceFactOriginSchema = z
  .object({
    document_id: nullableTrimmedString,
    documentId: nullableTrimmedString,
    tags: stringListFallback,
  })
  .loose()
  .transform(
    (raw): HindsightSourceFactOrigin => ({
      documentId: raw.document_id ?? raw.documentId,
      tags: raw.tags,
    }),
  );

const wireRecallResponseSchema = z
  .object({
    results: z.array(z.unknown()).catch([]),
    source_facts: z.record(z.string(), z.unknown()).nullable().optional(),
    source_facts_truncated: z.boolean().nullable().optional(),
  })
  .loose();

const wireReflectResponseSchema = z
  .object({
    text: z.string().catch(""),
  })
  .loose()
  .transform((raw): HindsightReflectResult => ({ text: raw.text.trim() }));

const wireRetainResponseSchema = z
  .object({
    success: z.boolean().optional(),
    async: z.boolean().optional(),
    operation_id: nullableTrimmedString,
    operationId: nullableTrimmedString,
  })
  .loose();

const wirePageSearchHitSchema = z
  .object({
    id: z.string().trim().min(1),
    name: z.string().trim().min(1),
    snippet: z.string().catch(""),
    score: finiteNumberOrNull,
    updated_at: nullableTrimmedString,
    updatedAt: nullableTrimmedString,
  })
  .loose()
  .transform(
    (raw): HindsightPageSearchHit => ({
      id: raw.id,
      name: raw.name,
      snippet: raw.snippet.trim(),
      score: raw.score,
      updatedAt: raw.updated_at ?? raw.updatedAt,
    }),
  );

const wirePageSearchResponseSchema = z
  .object({
    results: z.array(z.unknown()).catch([]),
  })
  .loose();

const wirePageSchema = z
  .object({
    id: nullableTrimmedString,
    name: nullableTrimmedString,
    type: nullableTrimmedString,
    description: nullableTrimmedString,
    tags: stringListFallback,
    body: z.string().nullable().optional().catch(null),
    markdown: z.string().catch(""),
  })
  .loose();

const wirePageNodeSchema: z.ZodType<HindsightPageNode> = z.lazy(() =>
  z
    .object({
      id: z.string().trim().min(1),
      kind: z.unknown(),
      name: z.string().trim().min(1),
      description: nullableTrimmedString,
      tags: stringListFallback,
      children: z.array(z.unknown()).catch([]),
    })
    .loose()
    .transform(
      (raw): HindsightPageNode => ({
        id: raw.id,
        kind: raw.kind === "folder" ? "folder" : "page",
        name: raw.name,
        description: raw.description,
        tags: raw.tags,
        children: parseListItems(raw.children, wirePageNodeSchema),
      }),
    ),
);

const wirePageTreeResponseSchema = z
  .object({
    roots: z.array(z.unknown()).catch([]),
  })
  .loose();

function makeWireMentalModelSchema(fallbackBankId: string) {
  return z
    .object({
      id: z.string().trim().min(1),
      bank_id: nullableTrimmedString,
      bankId: nullableTrimmedString,
      name: z.string().trim().min(1),
      source_query: nullableTrimmedString,
      sourceQuery: nullableTrimmedString,
      content: z.string().nullable().optional().catch(null),
      tags: stringListFallback,
      last_refreshed_at: nullableTrimmedString,
      lastRefreshedAt: nullableTrimmedString,
      is_stale: z.boolean().optional(),
    })
    .loose()
    .transform(
      (raw): HindsightMentalModel => ({
        id: raw.id,
        bankId: raw.bank_id ?? raw.bankId ?? fallbackBankId,
        name: raw.name,
        sourceQuery: raw.source_query ?? raw.sourceQuery,
        content: raw.content ?? null,
        tags: raw.tags,
        lastRefreshedAt: raw.last_refreshed_at ?? raw.lastRefreshedAt,
        isStale: raw.is_stale === true,
      }),
    );
}

const wireItemsEnvelopeSchema = z
  .object({
    items: z.array(z.unknown()).catch([]),
  })
  .loose();

function makeWireDirectiveSchema(fallbackBankId: string) {
  return z
    .object({
      id: z.string().trim().min(1),
      bank_id: nullableTrimmedString,
      bankId: nullableTrimmedString,
      name: z.string().trim().min(1),
      content: z.string().catch(""),
      priority: finiteNumberOrNull,
      is_active: z.boolean().optional(),
      tags: stringListFallback,
    })
    .loose()
    .transform(
      (raw): HindsightDirective => ({
        id: raw.id,
        bankId: raw.bank_id ?? raw.bankId ?? fallbackBankId,
        name: raw.name,
        content: raw.content.trim(),
        priority: raw.priority ?? 0,
        isActive: raw.is_active !== false,
        tags: raw.tags,
      }),
    );
}

function parseListItems<T>(rawItems: readonly unknown[], schema: z.ZodType<T>): T[] {
  const out: T[] = [];
  for (const item of rawItems) {
    const parsed = schema.safeParse(item);
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Client interface & implementation
// ---------------------------------------------------------------------------

export interface HindsightClient {
  health(signal?: AbortSignal): Promise<HindsightHealthResult>;
  listBanks(signal?: AbortSignal): Promise<HindsightWireBank[]>;
  /**
   * Probe and load metadata for a single bank directly via
   * `GET /v1/default/banks/{bank_id}/stats` & `/profile`. Used for
   * bank-scoped URLs and tokens where `GET /v1/default/banks` is restricted.
   */
  inspectBank(
    bankId: string,
    signal?: AbortSignal,
  ): Promise<{ bank: HindsightWireBank; latencyMs: number }>;
  recall(bankId: string, opts: HindsightRecallOptions): Promise<HindsightRecallItem[]>;
  reflect(bankId: string, opts: HindsightReflectOptions): Promise<HindsightReflectResult>;
  retain(bankId: string, opts: HindsightRetainOptions): Promise<HindsightRetainResult>;
  searchPages(
    bankId: string,
    opts: { query: string; limit?: number; signal?: AbortSignal },
  ): Promise<HindsightPageSearchHit[]>;
  getPage(bankId: string, pageId: string, signal?: AbortSignal): Promise<HindsightPage>;
  listPageTree(bankId: string, signal?: AbortSignal): Promise<HindsightPageNode[]>;
  listMentalModels(
    bankId: string,
    opts?: { limit?: number; tags?: string[]; signal?: AbortSignal },
  ): Promise<HindsightMentalModel[]>;
  getMentalModel(
    bankId: string,
    mentalModelId: string,
    signal?: AbortSignal,
  ): Promise<HindsightMentalModel>;
  listDirectives(
    bankId: string,
    opts?: { limit?: number; activeOnly?: boolean; signal?: AbortSignal },
  ): Promise<HindsightDirective[]>;
  getDirective(
    bankId: string,
    directiveId: string,
    signal?: AbortSignal,
  ): Promise<HindsightDirective>;
}

export function createHindsightClient(options: HindsightClientOptions): HindsightClient {
  const baseUrl = normalizeApiUrl(options.apiUrl);
  const apiKey = options.apiKey?.trim() ?? "";
  const timeoutMs = options.timeoutMs;
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  async function requestJson(
    path: string,
    init: {
      method?: "GET" | "POST";
      body?: unknown;
      signal?: AbortSignal;
      timeoutOverrideMs?: number;
    } = {},
  ): Promise<unknown> {
    const effectiveTimeout = init.timeoutOverrideMs ?? timeoutMs;
    const signal = buildAbortSignal(effectiveTimeout, init.signal);
    const headers: Record<string, string> = {
      Accept: "application/json",
      "User-Agent": USER_AGENT,
    };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }
    let serializedBody: string | undefined;
    if (init.body !== undefined) {
      headers["Content-Type"] = "application/json";
      serializedBody = JSON.stringify(init.body);
    }

    let response: Response;
    try {
      response = await fetchFn(`${baseUrl}${path}`, {
        method: init.method ?? "GET",
        headers,
        body: serializedBody,
        signal,
      });
    } catch (cause) {
      if (init.signal?.aborted) {
        throw new HindsightClientError("Request cancelled.");
      }
      if (signal.aborted) {
        throw new HindsightClientError(`Request timed out after ${effectiveTimeout} ms.`);
      }
      const detail =
        cause instanceof Error ? redactSecret(cause.message, apiKey) : "network error";
      throw new HindsightClientError(`Could not reach Hindsight server (${detail}).`);
    }

    const bodyText = await response.text().catch(() => "");
    if (!response.ok) {
      const safeBody = redactSecret(bodyText, apiKey).trim().slice(0, MAX_ERROR_BODY_CHARS);
      const hint =
        response.status === 401 || response.status === 403
          ? "Check your API Key in Settings."
          : safeBody || response.statusText || "Request failed.";
      throw new HindsightClientError(
        `Hindsight API returned HTTP ${response.status}: ${hint}`,
        response.status,
      );
    }

    if (!bodyText.trim()) return null;
    try {
      return JSON.parse(bodyText);
    } catch {
      throw new HindsightClientError(
        "Hindsight API returned invalid JSON. Verify that API URL points to the API server, not the web UI.",
      );
    }
  }

  return {
    async health(signal?: AbortSignal): Promise<HindsightHealthResult> {
      const startedAt = Date.now();
      const payload = await requestJson("/health", { signal });
      const latencyMs = Math.max(0, Date.now() - startedAt);
      const parsed = wireHealthSchema.safeParse(payload);
      return {
        status: parsed.success ? (parsed.data.status ?? "ok") : "ok",
        database: parsed.success ? parsed.data.database : null,
        latencyMs,
      };
    },

    async listBanks(signal?: AbortSignal): Promise<HindsightWireBank[]> {
      const collected: HindsightWireBank[] = [];
      const seen = new Set<string>();
      let offset = 0;

      while (collected.length < MAX_BANKS_TOTAL) {
        const payload = await requestJson(
          `/v1/default/banks?limit=${BANK_PAGE_LIMIT}&offset=${offset}`,
          { signal },
        );

        const page = wireBanksPageSchema.safeParse(payload);
        if (!page.success) break;
        const { banks: rawItems, total } = page.data;

        let addedInPage = 0;
        for (const bank of parseListItems(rawItems, wireBankSchema)) {
          if (seen.has(bank.bankId)) continue;
          seen.add(bank.bankId);
          collected.push(bank);
          addedInPage += 1;
          if (collected.length >= MAX_BANKS_TOTAL) break;
        }

        if (rawItems.length < BANK_PAGE_LIMIT || addedInPage === 0) break;
        if (total !== null && offset + rawItems.length >= total) break;
        offset += rawItems.length;
      }

      collected.sort((a, b) => a.bankId.localeCompare(b.bankId));
      return collected;
    },

    async inspectBank(
      bankId: string,
      signal?: AbortSignal,
    ): Promise<{ bank: HindsightWireBank; latencyMs: number }> {
      const trimmedBank = bankId.trim();
      if (!trimmedBank) {
        throw new HindsightClientError("Pinned bank ID cannot be empty.");
      }
      const startedAt = Date.now();
      const seg = encodeSegment(trimmedBank);
      const [statsOutcome, profileOutcome] = await Promise.allSettled([
        requestJson(`/v1/default/banks/${seg}/stats`, { signal }),
        requestJson(`/v1/default/banks/${seg}/profile`, { signal }),
      ]);
      const latencyMs = Math.max(0, Date.now() - startedAt);

      if (statsOutcome.status === "rejected" && profileOutcome.status === "rejected") {
        throw statsOutcome.reason instanceof Error
          ? statsOutcome.reason
          : new HindsightClientError(
              `Could not reach Hindsight bank "${trimmedBank}".`,
            );
      }

      const parsedStats =
        statsOutcome.status === "fulfilled"
          ? wireBankStatsSchema.safeParse(statsOutcome.value)
          : null;
      const parsedProfile =
        profileOutcome.status === "fulfilled"
          ? wireBankProfileSchema.safeParse(profileOutcome.value)
          : null;

      const stats = parsedStats?.success ? parsedStats.data : null;
      const profile = parsedProfile?.success ? parsedProfile.data : null;

      const resolvedId = profile?.bank_id ?? profile?.bankId ?? stats?.bank_id ?? stats?.bankId ?? trimmedBank;
      return {
        bank: {
          bankId: resolvedId,
          name: profile?.name ?? null,
          mission: profile?.mission ?? profile?.background ?? null,
          factCount:
            stats?.total_nodes ??
            stats?.totalNodes ??
            stats?.fact_count ??
            stats?.factCount ??
            null,
          displayAlias: null,
          updatedAt: null,
          lastWriteAt:
            stats?.last_memory_write_at ??
            stats?.lastMemoryWriteAt ??
            stats?.last_write_at ??
            stats?.lastWriteAt ??
            null,
        },
        latencyMs,
      };
    },

    async recall(bankId: string, opts: HindsightRecallOptions): Promise<HindsightRecallItem[]> {
      const body: Record<string, unknown> = {
        query: opts.query,
        budget: opts.budget ?? "mid",
        max_tokens: opts.maxTokens ?? 4096,
      };
      if (opts.types && opts.types.length > 0) body.types = opts.types;
      if (opts.tags && opts.tags.length > 0) {
        body.tags = opts.tags;
        if (opts.tagsMatch) body.tags_match = opts.tagsMatch;
      }
      if (opts.tagGroups && opts.tagGroups.length > 0) {
        body.tag_groups = opts.tagGroups;
      }
      if (opts.includeSourceFacts) {
        body.include = { source_facts: { max_tokens: -1 } };
      }
      if (typeof opts.minScore === "number" && opts.minScore > 0) {
        // Use `min_scores.final` rather than `min_scores.reranker`: Hindsight rejects
        // `min_scores.reranker` with HTTP 400 whenever the server uses a rank-position
        // reranker (e.g. `decision_model` or `TypeSafe`), whereas `final` works on all rerankers.
        body.min_scores = { final: opts.minScore };
      }

      const payload = await requestJson(
        `/v1/default/banks/${encodeSegment(bankId)}/memories/recall`,
        {
          method: "POST",
          body,
          signal: opts.signal,
          timeoutOverrideMs: opts.timeoutMs ?? Math.max(timeoutMs, 35_000),
        },
      );
      const envelope = wireRecallResponseSchema.safeParse(payload);
      if (!envelope.success) return [];

      const rawSourceFacts = envelope.data.source_facts ?? null;
      const sourceFactsTruncated = envelope.data.source_facts_truncated === true;
      const parsedSourceFacts = new Map<string, HindsightSourceFactOrigin>();
      if (rawSourceFacts) {
        for (const [factId, rawFact] of Object.entries(rawSourceFacts)) {
          const parsed = wireSourceFactOriginSchema.safeParse(rawFact);
          if (parsed.success) {
            parsedSourceFacts.set(factId, parsed.data);
          }
        }
      }

      const parsedRows = parseListItems(envelope.data.results, wireRecallItemSchema);
      return parsedRows.map(({ item, sourceFactIds }) => {
        if (sourceFactIds.length === 0 || parsedSourceFacts.size === 0) {
          return item;
        }
        const origins: HindsightSourceFactOrigin[] = [];
        let missingAny = sourceFactsTruncated;
        for (const fid of sourceFactIds) {
          const origin = parsedSourceFacts.get(fid);
          if (origin) {
            origins.push(origin);
          } else {
            missingAny = true;
          }
        }
        return {
          ...item,
          sourceFactOrigins: origins,
          sourceFactsIncomplete: missingAny,
        };
      });
    },

    async reflect(bankId: string, opts: HindsightReflectOptions): Promise<HindsightReflectResult> {
      const body: Record<string, unknown> = {
        query: opts.query,
        budget: opts.budget ?? "mid",
        max_tokens: opts.maxTokens ?? 4096,
      };
      if (opts.context) body.context = opts.context;
      if (opts.tags && opts.tags.length > 0) {
        body.tags = opts.tags;
        if (opts.tagsMatch) body.tags_match = opts.tagsMatch;
      }
      if (opts.tagGroups && opts.tagGroups.length > 0) {
        body.tag_groups = opts.tagGroups;
      }

      const payload = await requestJson(
        `/v1/default/banks/${encodeSegment(bankId)}/reflect`,
        {
          method: "POST",
          body,
          signal: opts.signal,
          timeoutOverrideMs: opts.timeoutMs ?? Math.max(timeoutMs, 45_000),
        },
      );
      const parsed = wireReflectResponseSchema.safeParse(payload);
      return parsed.success ? parsed.data : { text: "" };
    },

    async retain(bankId: string, opts: HindsightRetainOptions): Promise<HindsightRetainResult> {
      const items = opts.items.map((item) => {
        const wire: Record<string, unknown> = {
          content: item.content,
          observation_scopes: item.observationScopes ?? "shared",
        };
        if (item.context) wire.context = item.context;
        if (item.timestamp) wire.timestamp = item.timestamp;
        if (item.documentId) wire.document_id = item.documentId;
        if (item.updateMode) wire.update_mode = item.updateMode;
        if (item.tags && item.tags.length > 0) wire.tags = item.tags;
        if (item.metadata && Object.keys(item.metadata).length > 0) {
          wire.metadata = item.metadata;
        }
        return wire;
      });
      const body: Record<string, unknown> = {
        items,
        async: opts.async ?? true,
      };
      if (opts.documentTags && opts.documentTags.length > 0) {
        body.document_tags = opts.documentTags;
      }
      if (opts.operationId) body.operation_id = opts.operationId;

      const payload = await requestJson(
        `/v1/default/banks/${encodeSegment(bankId)}/memories`,
        {
          method: "POST",
          body,
          signal: opts.signal,
          timeoutOverrideMs: opts.async === false ? Math.max(timeoutMs, 45_000) : timeoutMs,
        },
      );
      const parsed = wireRetainResponseSchema.safeParse(payload);
      if (!parsed.success) {
        return { success: true, async: opts.async ?? true, operationId: null };
      }
      return {
        success: parsed.data.success !== false,
        async: Boolean(parsed.data.async ?? opts.async ?? true),
        operationId: parsed.data.operation_id ?? parsed.data.operationId,
      };
    },

    async searchPages(
      bankId: string,
      opts: { query: string; limit?: number; signal?: AbortSignal },
    ): Promise<HindsightPageSearchHit[]> {
      const params = new URLSearchParams();
      params.set("q", opts.query);
      params.set("limit", String(Math.min(Math.max(opts.limit ?? 10, 1), 20)));
      const payload = await requestJson(
        `/v1/default/banks/${encodeSegment(bankId)}/pages/search?${params.toString()}`,
        { signal: opts.signal },
      );
      const envelope = wirePageSearchResponseSchema.safeParse(payload);
      return envelope.success
        ? parseListItems(envelope.data.results, wirePageSearchHitSchema)
        : [];
    },

    async getPage(bankId: string, pageId: string, signal?: AbortSignal): Promise<HindsightPage> {
      const payload = await requestJson(
        `/v1/default/banks/${encodeSegment(bankId)}/pages/${encodeSegment(pageId)}`,
        { signal },
      );
      const parsed = wirePageSchema.safeParse(payload);
      if (!parsed.success) {
        throw new HindsightClientError(`Page "${pageId}" was not found.`, 404);
      }
      return {
        id: parsed.data.id ?? pageId,
        name: parsed.data.name ?? pageId,
        type: parsed.data.type ?? "page",
        description: parsed.data.description,
        tags: parsed.data.tags,
        body: parsed.data.body ?? null,
        markdown: parsed.data.markdown,
      };
    },

    async listPageTree(bankId: string, signal?: AbortSignal): Promise<HindsightPageNode[]> {
      const payload = await requestJson(
        `/v1/default/banks/${encodeSegment(bankId)}/pages/tree`,
        { signal },
      );
      const envelope = wirePageTreeResponseSchema.safeParse(payload);
      return envelope.success ? parseListItems(envelope.data.roots, wirePageNodeSchema) : [];
    },

    async listMentalModels(
      bankId: string,
      opts: { limit?: number; tags?: string[]; signal?: AbortSignal } = {},
    ): Promise<HindsightMentalModel[]> {
      const params = new URLSearchParams();
      params.set("limit", String(Math.min(Math.max(opts.limit ?? 50, 1), 100)));
      params.set("exclude_pages", "true");
      params.set("exclude_knowledge_pages", "true");
      for (const tag of opts.tags ?? []) {
        if (tag.trim()) params.append("tags", tag.trim());
      }
      const payload = await requestJson(
        `/v1/default/banks/${encodeSegment(bankId)}/mental-models?${params.toString()}`,
        { signal: opts.signal },
      );
      const envelope = wireItemsEnvelopeSchema.safeParse(payload);
      return envelope.success
        ? parseListItems(envelope.data.items, makeWireMentalModelSchema(bankId))
        : [];
    },

    async getMentalModel(
      bankId: string,
      mentalModelId: string,
      signal?: AbortSignal,
    ): Promise<HindsightMentalModel> {
      const payload = await requestJson(
        `/v1/default/banks/${encodeSegment(bankId)}/mental-models/${encodeSegment(mentalModelId)}`,
        { signal },
      );
      const parsed = makeWireMentalModelSchema(bankId).safeParse(payload);
      if (!parsed.success) {
        throw new HindsightClientError(`Mental model "${mentalModelId}" was not found.`, 404);
      }
      return parsed.data;
    },

    async listDirectives(
      bankId: string,
      opts: { limit?: number; activeOnly?: boolean; signal?: AbortSignal } = {},
    ): Promise<HindsightDirective[]> {
      const params = new URLSearchParams();
      params.set("limit", String(Math.min(Math.max(opts.limit ?? 50, 1), 100)));
      if (opts.activeOnly !== false) {
        params.set("active_only", "true");
      }
      const payload = await requestJson(
        `/v1/default/banks/${encodeSegment(bankId)}/directives?${params.toString()}`,
        { signal: opts.signal },
      );
      const envelope = wireItemsEnvelopeSchema.safeParse(payload);
      return envelope.success
        ? parseListItems(envelope.data.items, makeWireDirectiveSchema(bankId))
        : [];
    },

    async getDirective(
      bankId: string,
      directiveId: string,
      signal?: AbortSignal,
    ): Promise<HindsightDirective> {
      const payload = await requestJson(
        `/v1/default/banks/${encodeSegment(bankId)}/directives/${encodeSegment(directiveId)}`,
        { signal },
      );
      const parsed = makeWireDirectiveSchema(bankId).safeParse(payload);
      if (!parsed.success) {
        throw new HindsightClientError(`Directive "${directiveId}" was not found.`, 404);
      }
      return parsed.data;
    },
  };
}
