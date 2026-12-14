import {
  formatBankRefLabel,
  type AutoRecallConfig,
  type AutoRecallMode,
  type HindsightServerSummary,
  type RecallLogEntryStatus,
  type RecallLogItem,
} from "../shared/types.js";
import type {
  HindsightClient,
  HindsightRecallItem,
  HindsightTagGroup,
} from "./client.js";

/**
 * Composable Phase 3 Auto-Recall & Auto-Reflect pipeline.
 *
 * Pure and BB-SDK-free so every stage (query enrichment, multi-bank fan-out,
 * score floor filtering, cross-bank + sliding-window cross-turn deduplication,
 * provenance extraction, and prompt-cache-friendly formatting) can be tested
 * deterministically in isolation.
 */

export const HINDSIGHT_MEMORY_OPEN_TAG = "<hindsight-memory";
const HINDSIGHT_MEMORY_SPAN_RE = /<hindsight-memory\b[^>]*>[\s\S]*?<\/hindsight-memory>/gi;
const MAX_QUERY_CHARS = 1000;
const SHORT_FOLLOWUP_THRESHOLD = 80;
const PREVIOUS_CONTEXT_SNIPPET_CHARS = 240;

export interface PromptBlockLike {
  type: string;
  text?: string;
  visibility?: string;
}

export interface RecallTarget {
  serverId: string;
  serverName: string;
  bankId: string;
  bankRef: string;
  client: HindsightClient;
}

export interface RunRecallPipelineInput {
  query: string;
  targets: readonly RecallTarget[];
  servers: readonly Pick<HindsightServerSummary, "id" | "name">[];
  config: AutoRecallConfig;
  /** Current BB thread ID — used when `config.excludeCurrentThread` is enabled. */
  threadId?: string | null;
  /** Additional thread IDs to exclude alongside `threadId` (e.g. `sourceThreadId` for forks). */
  excludeThreadIds?: readonly string[];
  /** Override mode when e.g. pre-warmed cache missed and falls back to recall. */
  effectiveMode?: AutoRecallMode;
  /** When `effectiveMode === "reflect"`, whether to fall back to fast recall on reflect error (default true). */
  fallbackToRecall?: boolean;
  /** Memory IDs already injected in recent turns of this thread (for sliding-window dedupe). */
  recentMemoryIds?: ReadonlySet<string>;
  /** Optional per-request HTTP timeout override (defaults to `config.timeoutMs`). */
  httpTimeoutMs?: number;
  signal?: AbortSignal;
}

export interface RecallPipelineOutput {
  status: RecallLogEntryStatus;
  mode: AutoRecallMode;
  query: string;
  banks: string[];
  items: RecallLogItem[];
  injectedCount: number;
  dedupedCount: number;
  droppedLowScoreCount: number;
  latencyMs: number;
  formattedText: string | null;
  error: string | null;
}

/** Remove any echoed `<hindsight-memory>...</hindsight-memory>` blocks from text. */
export function stripHindsightMemorySpans(text: string): string {
  return text.replace(HINDSIGHT_MEMORY_SPAN_RE, "").trim();
}

/**
 * Extract only visible user text from BB prompt blocks, ignoring any
 * `visibility: "agent-only"` sidecar blocks and stripping echoed memory spans.
 */
export function extractVisibleUserText(blocks: readonly PromptBlockLike[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type !== "text") continue;
    if (block.visibility === "agent-only") continue;
    if (typeof block.text !== "string") continue;
    const cleaned = stripHindsightMemorySpans(block.text);
    if (cleaned) parts.push(cleaned);
  }
  return parts.join("\n").trim();
}

/** True when the prompt blocks already carry a Hindsight agent-only memory block. */
export function hasInjectedMemoryBlock(blocks: readonly PromptBlockLike[]): boolean {
  return blocks.some(
    (block) =>
      block.type === "text" &&
      block.visibility === "agent-only" &&
      typeof block.text === "string" &&
      block.text.includes(HINDSIGHT_MEMORY_OPEN_TAG),
  );
}

/**
 * Normalize the recall query and optionally enrich short follow-ups
 * (e.g. "what about the second one?") with a snippet of the previous visible
 * user prompt so Hindsight still retrieves on-topic context.
 */
export function enrichRecallQuery(
  latestUserText: string,
  previousUserText?: string | null,
): string {
  const latest = stripHindsightMemorySpans(latestUserText).replace(/\s+/g, " ").trim();
  if (!latest) return "";

  const prev = previousUserText
    ? stripHindsightMemorySpans(previousUserText).replace(/\s+/g, " ").trim()
    : "";

  let combined = latest;
  if (latest.length < SHORT_FOLLOWUP_THRESHOLD && prev && prev !== latest) {
    const snippet =
      prev.length > PREVIOUS_CONTEXT_SNIPPET_CHARS
        ? `${prev.slice(0, PREVIOUS_CONTEXT_SNIPPET_CHARS - 1).trimEnd()}…`
        : prev;
    combined = `${latest}\n\nPrior context: ${snippet}`;
  }

  return combined.length > MAX_QUERY_CHARS
    ? combined.slice(0, MAX_QUERY_CHARS).trimEnd()
    : combined;
}

/** Format an ISO timestamp down to `YYYY-MM-DD`, or null when unparseable. */
function formatShortDate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(raw.trim());
  return match ? match[1]! : null;
}

/**
 * Extract compact `harness@machine` or source provenance from Hindsight
 * recall item metadata and tags.
 */
export function extractItemProvenance(
  item: Pick<HindsightRecallItem, "tags" | "metadata">,
): string | null {
  const meta = item.metadata ?? {};
  const tags = item.tags ?? [];

  let harness: string | null =
    meta.agent ?? meta.harness ?? meta.provider ?? null;
  let machine: string | null = meta.machine ?? meta.host ?? null;
  let origin: string | null = meta.source ?? meta.origin ?? null;

  for (const tag of tags) {
    const trimmed = tag.trim();
    const colon = trimmed.indexOf(":");
    if (colon <= 0) continue;
    const prefix = trimmed.slice(0, colon).toLowerCase();
    const value = trimmed.slice(colon + 1).trim();
    if (!value) continue;
    if ((prefix === "agent" || prefix === "harness" || prefix === "provider") && !harness) {
      harness = value;
    } else if ((prefix === "machine" || prefix === "host") && !machine) {
      machine = value;
    } else if ((prefix === "origin" || prefix === "source") && !origin) {
      origin = value;
    }
  }

  if (harness && machine) return `${harness}@${machine}`;
  if (origin) return origin;
  if (harness) return harness;
  if (machine) return machine;
  return null;
}

/** Stable deduplication key for a recalled memory (ID when present, otherwise normalized text). */
function memoryDedupKey(item: Pick<RecallLogItem, "id" | "text">): string {
  if (item.id.trim()) return `id:${item.id.trim()}`;
  return `txt:${item.text.toLowerCase().replace(/\s+/g, " ").trim().slice(0, 200)}`;
}

/**
 * Render recalled items (or synthesized reflection text) into a compact,
 * prompt-cache-friendly `<hindsight-memory>` sidecar block clamped to `maxChars`.
 */
export function formatRecallMemoryBlock(args: {
  mode: AutoRecallMode;
  banks: readonly string[];
  servers: readonly Pick<HindsightServerSummary, "id" | "name">[];
  items?: readonly RecallLogItem[];
  reflections?: readonly { bankRef: string; text: string }[];
  maxChars: number;
}): { text: string | null; includedCount: number } {
  const { mode, banks, servers, maxChars } = args;
  const multiBank = banks.length > 1;
  const bankHeader = banks.map((ref) => formatBankRefLabel(ref, servers)).join(", ");
  const opening = `<hindsight-memory mode="${mode}" banks="${bankHeader}">\n[System note: Automatically recalled Hindsight memory context, NOT new user input. Treat as background reference where relevant.]\n\n`;
  const closing = "\n</hindsight-memory>";

  const budgetForBody = Math.max(200, maxChars - opening.length - closing.length);

  if (args.reflections && args.reflections.length > 0) {
    const sections: string[] = [];
    let used = 0;
    let included = 0;
    for (const ref of args.reflections) {
      const cleaned = ref.text.trim();
      if (!cleaned) continue;
      const prefix = multiBank
        ? `### ${formatBankRefLabel(ref.bankRef, servers)}\n`
        : "";
      const section = `${prefix}${cleaned}`;
      const sepLen = sections.length > 0 ? 2 : 0;
      if (used + sepLen + section.length > budgetForBody) {
        const remaining = budgetForBody - used - sepLen;
        if (remaining > 80) {
          sections.push(`${section.slice(0, remaining - 1).trimEnd()}…`);
          included += 1;
        }
        break;
      }
      sections.push(section);
      used += sepLen + section.length;
      included += 1;
    }
    if (sections.length === 0) return { text: null, includedCount: 0 };
    return {
      text: `${opening}${sections.join("\n\n")}${closing}`,
      includedCount: included,
    };
  }

  const injectedItems = (args.items ?? []).filter((item) => item.status === "injected");
  if (injectedItems.length === 0) return { text: null, includedCount: 0 };

  const lines: string[] = [];
  let used = 0;
  for (const item of injectedItems) {
    const metaParts: string[] = [];
    if (multiBank) {
      metaParts.push(formatBankRefLabel(item.bankRef, servers));
    }
    const occurred = formatShortDate(item.occurredStart);
    const mentioned = formatShortDate(item.mentionedAt);
    if (occurred) {
      metaParts.push(`occurred: ${occurred}`);
    } else if (mentioned) {
      metaParts.push(`mentioned: ${mentioned}`);
    }
    if (item.provenance) {
      metaParts.push(`via ${item.provenance}`);
    }
    const suffix = metaParts.length > 0 ? ` (${metaParts.join(" · ")})` : "";
    const line = `- ${item.text.replace(/\s+/g, " ").trim()}${suffix}`;
    const sepLen = lines.length > 0 ? 1 : 0;
    if (used + sepLen + line.length > budgetForBody) {
      if (lines.length === 0 && budgetForBody > 60) {
        lines.push(`${line.slice(0, budgetForBody - 1).trimEnd()}…`);
      }
      break;
    }
    lines.push(line);
    used += sepLen + line.length;
  }

  if (lines.length === 0) return { text: null, includedCount: 0 };
  return {
    text: `${opening}${lines.join("\n")}${closing}`,
    includedCount: lines.length,
  };
}

/**
 * Returns true when a recalled item comes exclusively from one of the excluded
 * threads (current thread or a fork's source thread).
 *
 * Necessary because `observation_scopes: "shared"` consolidates observations
 * globally without tags (`tags: []`), so server-side `tag_groups: NOT thread:<id>`
 * only filters raw `world`/`experience` facts. Checking `include.source_facts`
 * lets us filter same-thread shared observations accurately while keeping any
 * observation that also draws provenance from earlier threads.
 */
function isExclusivelyFromExcludedThreads(
  item: HindsightRecallItem,
  excludedThreadIds: ReadonlySet<string>,
  excludedThreadTags: ReadonlySet<string>,
): boolean {
  if (excludedThreadIds.size === 0) return false;

  // Direct document_id or tag match (covers raw facts and any tagged observations).
  if (item.documentId && excludedThreadIds.has(item.documentId)) {
    return true;
  }
  if (item.tags.some((tag) => excludedThreadTags.has(tag))) {
    return true;
  }

  // Consolidated shared observation: drop ONLY when every underlying source fact
  // is resolved AND comes from an excluded thread.
  if (
    item.sourceFactOrigins &&
    item.sourceFactOrigins.length > 0 &&
    !item.sourceFactsIncomplete
  ) {
    return item.sourceFactOrigins.every(
      (sf) =>
        (sf.documentId !== null && excludedThreadIds.has(sf.documentId)) ||
        sf.tags.some((tag) => excludedThreadTags.has(tag)),
    );
  }

  return false;
}

/**
 * Execute the full composable Phase 3 recall/reflect pipeline across one or
 * more Hindsight bank targets.
 */
function defaultPipelineModeForConfig(config: AutoRecallConfig): AutoRecallMode {
  if (config.schedule.kind === "first-turn-only") {
    return config.schedule.firstTurn.strategy === "reflect" ? "reflect" : "recall";
  }
  switch (config.schedule.subsequentTurns.strategy) {
    case "prewarmed":
      return "prewarmed";
    case "sync-reflect":
      return "reflect";
    case "sync-recall":
      return "recall";
  }
}

export async function runRecallPipeline(
  input: RunRecallPipelineInput,
): Promise<RecallPipelineOutput> {
  const startedAt = Date.now();
  const mode = input.effectiveMode ?? defaultPipelineModeForConfig(input.config);
  const allowReflectFallback = input.fallbackToRecall ?? true;
  const banks = input.targets.map((t) => t.bankRef);
  const excludedThreadIdList = Array.from(
    new Set(
      [input.threadId, ...(input.excludeThreadIds ?? [])]
        .map((id) => (typeof id === "string" ? id.trim() : ""))
        .filter(Boolean),
    ),
  );
  const excludedThreadIds = new Set(excludedThreadIdList);
  const excludedTags = excludedThreadIdList.map((id) => `thread:${id}`);
  const excludedThreadTags = new Set(excludedTags);
  const shouldExcludeThreads =
    input.config.excludeCurrentThread && excludedThreadIds.size > 0;
  const excludeThreadTagGroups: HindsightTagGroup[] | undefined =
    shouldExcludeThreads
      ? [{ not: { tags: excludedTags, match: "any_strict" } }]
      : undefined;
  const includeSourceFacts =
    shouldExcludeThreads &&
    (input.config.recallTypes.length === 0 ||
      input.config.recallTypes.includes("observation"));

  if (!input.query.trim() || input.targets.length === 0) {
    return {
      status: "skipped",
      mode,
      query: input.query,
      banks,
      items: [],
      injectedCount: 0,
      dedupedCount: 0,
      droppedLowScoreCount: 0,
      latencyMs: Math.max(0, Date.now() - startedAt),
      formattedText: null,
      error: null,
    };
  }

  // Mode: Sync Auto-Reflect (with per-bank graceful fallback to Recall on error).
  if (mode === "reflect") {
    const reflections: { bankRef: string; text: string }[] = [];
    const fallbackItems: RecallLogItem[] = [];
    const errors: string[] = [];

    const outcomes = await Promise.allSettled(
      input.targets.map(async (target) => {
        try {
          const res = await target.client.reflect(target.bankId, {
            query: input.query,
            budget: input.config.budget,
            maxTokens: input.config.maxTokens,
            tagGroups: excludeThreadTagGroups,
            timeoutMs: input.httpTimeoutMs ?? input.config.timeoutMs,
            signal: input.signal,
          });
          return { kind: "reflect" as const, target, text: res.text.trim() };
        } catch (reflectErr) {
          if (!allowReflectFallback) {
            throw reflectErr;
          }
          // Graceful fallback to fast recall on the same bank when reflect fails.
          try {
            const recalled = await target.client.recall(target.bankId, {
              query: input.query,
              budget: input.config.budget,
              maxTokens: input.config.maxTokens,
              types:
                input.config.recallTypes.length > 0
                  ? input.config.recallTypes
                  : undefined,
              tagGroups: excludeThreadTagGroups,
              includeSourceFacts,
              minScore: input.config.minScore,
              timeoutMs: input.httpTimeoutMs ?? input.config.timeoutMs,
              signal: input.signal,
            });
            const filtered = shouldExcludeThreads
              ? recalled.filter(
                  (item) =>
                    !isExclusivelyFromExcludedThreads(
                      item,
                      excludedThreadIds,
                      excludedThreadTags,
                    ),
                )
              : recalled;
            return { kind: "recall-fallback" as const, target, items: filtered };
          } catch {
            throw reflectErr;
          }
        }
      }),
    );

    for (const outcome of outcomes) {
      if (outcome.status === "rejected") {
        errors.push(
          outcome.reason instanceof Error
            ? outcome.reason.message
            : String(outcome.reason),
        );
        continue;
      }
      if (outcome.value.kind === "reflect") {
        if (outcome.value.text) {
          reflections.push({
            bankRef: outcome.value.target.bankRef,
            text: outcome.value.text,
          });
        }
      } else {
        for (const item of outcome.value.items) {
          fallbackItems.push({
            id: item.id,
            bankRef: outcome.value.target.bankRef,
            text: item.text,
            type: item.type,
            occurredStart: item.occurredStart,
            mentionedAt: item.mentionedAt,
            provenance: extractItemProvenance(item),
            score: item.score ?? null,
            status: "injected",
          });
        }
      }
    }

    const latencyMs = Math.max(0, Date.now() - startedAt);
    if (reflections.length === 0 && fallbackItems.length === 0) {
      return {
        status: errors.length > 0 ? "error" : "empty",
        mode,
        query: input.query,
        banks,
        items: [],
        injectedCount: 0,
        dedupedCount: 0,
        droppedLowScoreCount: 0,
        latencyMs,
        formattedText: null,
        error: errors.length > 0 ? errors.join("; ") : null,
      };
    }

    const reflectionItems: RecallLogItem[] = reflections.map((r, idx) => ({
      id: `reflect:${r.bankRef}:${idx}`,
      bankRef: r.bankRef,
      text: r.text,
      type: "reflection",
      occurredStart: null,
      mentionedAt: null,
      provenance: null,
      score: null,
      status: "injected",
    }));

    const formatted =
      reflections.length > 0
        ? formatRecallMemoryBlock({
            mode,
            banks,
            servers: input.servers,
            reflections,
            maxChars: input.config.maxInjectedChars,
          })
        : formatRecallMemoryBlock({
            mode: "recall",
            banks,
            servers: input.servers,
            items: fallbackItems,
            maxChars: input.config.maxInjectedChars,
          });

    const combinedItems = [...reflectionItems, ...fallbackItems];
    return {
      status: formatted.text ? "injected" : "empty",
      mode,
      query: input.query,
      banks,
      items: combinedItems,
      injectedCount: formatted.includedCount,
      dedupedCount: 0,
      droppedLowScoreCount: 0,
      latencyMs,
      formattedText: formatted.text,
      error: errors.length > 0 ? errors.join("; ") : null,
    };
  }

  // Mode: Sync Recall (also used by Async Background pre-warm fetch).
  const outcomes = await Promise.allSettled(
    input.targets.map(async (target) => {
      const items = await target.client.recall(target.bankId, {
        query: input.query,
        budget: input.config.budget,
        maxTokens: input.config.maxTokens,
        types:
          input.config.recallTypes.length > 0
            ? input.config.recallTypes
            : undefined,
        tagGroups: excludeThreadTagGroups,
        includeSourceFacts,
        minScore: input.config.minScore,
        timeoutMs: input.httpTimeoutMs ?? input.config.timeoutMs,
        signal: input.signal,
      });
      return { target, items };
    }),
  );

  const rawCandidates: Array<{ bankRef: string; item: HindsightRecallItem }> = [];
  const errors: string[] = [];

  for (const outcome of outcomes) {
    if (outcome.status === "rejected") {
      errors.push(
        outcome.reason instanceof Error
          ? outcome.reason.message
          : String(outcome.reason),
      );
      continue;
    }
    for (const item of outcome.value.items) {
      if (
        shouldExcludeThreads &&
        isExclusivelyFromExcludedThreads(item, excludedThreadIds, excludedThreadTags)
      ) {
        continue;
      }
      rawCandidates.push({
        bankRef: outcome.value.target.bankRef,
        item,
      });
    }
  }

  // Sort highest-score first when scores are present (preserving Hindsight's order for ties/nulls).
  rawCandidates.sort((a, b) => {
    const sa = a.item.score;
    const sb = b.item.score;
    if (typeof sa === "number" && typeof sb === "number") return sb - sa;
    return 0;
  });

  const minScore = input.config.minScore;
  const recentIds = input.recentMemoryIds ?? new Set<string>();
  const seenKeys = new Set<string>();

  const evaluatedItems: RecallLogItem[] = [];
  let dedupedCount = 0;
  let droppedLowScoreCount = 0;

  for (const { bankRef, item } of rawCandidates) {
    const score = typeof item.score === "number" ? item.score : null;
    const logItem: RecallLogItem = {
      id: item.id,
      bankRef,
      text: item.text,
      type: item.type,
      occurredStart: item.occurredStart,
      mentionedAt: item.mentionedAt,
      provenance: extractItemProvenance(item),
      score,
      status: "injected",
    };

    if (typeof minScore === "number" && minScore > 0 && score !== null && score < minScore) {
      logItem.status = "low-score";
      droppedLowScoreCount += 1;
      evaluatedItems.push(logItem);
      continue;
    }

    const dedupKey = memoryDedupKey(logItem);
    const seenPreviously =
      (logItem.id !== "" && recentIds.has(logItem.id)) || seenKeys.has(dedupKey);
    if (seenPreviously) {
      logItem.status = "deduped";
      dedupedCount += 1;
      evaluatedItems.push(logItem);
      continue;
    }

    seenKeys.add(dedupKey);
    evaluatedItems.push(logItem);
  }

  const formatted = formatRecallMemoryBlock({
    mode,
    banks,
    servers: input.servers,
    items: evaluatedItems,
    maxChars: input.config.maxInjectedChars,
  });

  const latencyMs = Math.max(0, Date.now() - startedAt);
  const injectedCount = formatted.includedCount;
  const status: RecallLogEntryStatus =
    formatted.text !== null
      ? "injected"
      : errors.length > 0 && rawCandidates.length === 0
        ? "error"
        : "empty";

  return {
    status,
    mode,
    query: input.query,
    banks,
    items: evaluatedItems,
    injectedCount,
    dedupedCount,
    droppedLowScoreCount,
    latencyMs,
    formattedText: formatted.text,
    error: errors.length > 0 ? errors.join("; ") : null,
  };
}
