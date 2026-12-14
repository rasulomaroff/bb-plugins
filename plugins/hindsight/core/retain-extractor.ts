import { createHash } from "node:crypto";
import { stripHindsightMemorySpans } from "./recall-pipeline.js";

/**
 * Structured turn extractor for Phase 4 Auto-Retain.
 *
 * Reads BB thread event rows (`bb.sdk.threads.events.list`) since the thread's
 * last retained sequence number, isolates the latest completed turn, strips
 * injected memory / resolved `@hindsight` XML blocks (preventing recursive
 * feedback loops), summarizes non-Hindsight tool calls concisely, and builds a
 * deterministic idempotent `operationId` per `(threadId, turnKey, bankRef)`.
 */

const OUTBOUND_SCRUB_PATTERNS: readonly RegExp[] = [
  /<hindsight-memory\b[^>]*>[\s\S]*?<\/hindsight-memory>/gi,
  /<memory-context\b[^>]*>[\s\S]*?<\/memory-context>/gi,
  /<hindsight-page\b[^>]*>[\s\S]*?<\/hindsight-page>/gi,
  /<hindsight-mental-model\b[^>]*>[\s\S]*?<\/hindsight-mental-model>/gi,
  /<hindsight-directive\b[^>]*>[\s\S]*?<\/hindsight-directive>/gi,
];

const MAX_TOOL_SUMMARY_LINES = 24;

/**
 * Appended to every auto-retain `context` so Hindsight does not misattribute
 * quotes or first-person statements from fetched pages, files, or tool outputs
 * to the user or assistant.
 */
export const RELAYED_CONTENT_NOTE =
  "Tool messages show what the assistant fetched (pages, videos, files), written by other people; " +
  "when the Assistant repeats or summarises them, their claims and first person belong to that source, " +
  "not to the User or the Assistant.";

export function withRelayedContentNote(context: string | null | undefined): string {
  const cleaned = (context ?? "").trim().replace(/\.+$/, "");
  return cleaned ? `${cleaned}. ${RELAYED_CONTENT_NOTE}` : RELAYED_CONTENT_NOTE;
}

/** OpenAI-style flat transcript message item accepted natively by Hindsight `append`/`replace`. */
export interface RetainTranscriptMessage {
  role: "user" | "tool" | "assistant";
  content: string;
  timestamp: string;
}

/** Minimal structural shape of a BB thread event row needed for extraction. */
export interface ExtractableEventRow {
  seq: number;
  type: string;
  createdAt?: number;
  scope?: { kind: string; turnId?: string };
  data?: Record<string, unknown>;
}

export interface ExtractTurnOptions {
  /** Include concise tool call summary lines between User and Assistant blocks. */
  includeToolCalls: boolean;
  /** Maximum characters per individual tool summary line. */
  maxToolArgChars: number;
  /** Hard character cap on the full formatted turn content. */
  maxContentChars: number;
  /** Fallback final assistant text from `thread.idle` when no `agentMessage` event is present. */
  fallbackAssistantText?: string | null;
}

export interface ExtractedTurn {
  /** Stable identifier for this turn (`turnId` or `seq:<first>-<last>`). */
  turnKey: string;
  /** Highest event `seq` included in this extraction (advances the thread cursor). */
  lastSeq: number;
  /** Earliest timestamp (ISO-8601) observed in the turn, or current ISO timestamp. */
  timestamp: string;
  /** Extracted visible user prompt(s) including any mid-turn steers. */
  userMessages: string[];
  /** Summarized tool call lines (empty when `includeToolCalls` is false or none occurred). */
  toolLines: string[];
  /** Extracted assistant reply segments. */
  assistantMessages: string[];
  /** Final formatted turn content ready for secret scanning & Hindsight retain. */
  content: string;
}

/** Scrub injected memory blocks & resolved `@hindsight` mention payloads from outbound text. */
export function scrubHindsightBlocks(raw: string): string {
  let out = stripHindsightMemorySpans(raw);
  for (const pattern of OUTBOUND_SCRUB_PATTERNS) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, "");
  }
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

function truncateInline(raw: string, maxChars: number): string {
  const single = raw.replace(/\s+/g, " ").trim();
  if (single.length <= maxChars) return single;
  return `${single.slice(0, Math.max(12, maxChars - 1)).trimEnd()}…`;
}

function isHindsightToolName(toolName: string, serverName?: string): boolean {
  const t = toolName.toLowerCase();
  const s = (serverName ?? "").toLowerCase();
  return (
    t.startsWith("hindsight_") ||
    t.includes("hindsight") ||
    s.includes("hindsight")
  );
}

function summarizeArgs(args: unknown, maxChars: number): string {
  if (args === null || args === undefined) return "";
  if (typeof args === "string") return truncateInline(args, maxChars);
  try {
    const json = JSON.stringify(args);
    if (!json || json === "{}" || json === "[]") return "";
    return truncateInline(json, maxChars);
  } catch {
    return "";
  }
}

function summarizeCompletedItem(
  item: Record<string, unknown>,
  maxChars: number,
): string | null {
  const type = typeof item.type === "string" ? item.type : "";
  if (!type) return null;

  if (type === "commandExecution") {
    const cmd = typeof item.command === "string" ? item.command.trim() : "";
    if (!cmd) return null;
    const exit = typeof item.exitCode === "number" ? ` (exit ${item.exitCode})` : "";
    return `bash: ${truncateInline(cmd, maxChars)}${exit}`;
  }

  if (type === "fileChange") {
    const changes = Array.isArray(item.changes) ? item.changes : [];
    const paths = changes
      .map((entry) => {
        if (!entry || typeof entry !== "object") return null;
        const rec = entry as Record<string, unknown>;
        const path = typeof rec.path === "string" ? rec.path : "";
        const kind = typeof rec.kind === "string" ? rec.kind : "";
        if (!path) return null;
        return kind ? `${kind} ${path}` : path;
      })
      .filter((x): x is string => x !== null);
    if (paths.length === 0) return null;
    return `file_change: ${truncateInline(paths.join(", "), maxChars)}`;
  }

  if (type === "fileRead") {
    const path = typeof item.path === "string" ? item.path.trim() : "";
    return path ? `read_file: ${truncateInline(path, maxChars)}` : null;
  }

  if (type === "search") {
    const query = typeof item.query === "string" ? item.query.trim() : "";
    const path = typeof item.path === "string" ? item.path.trim() : "";
    if (!query && !path) return null;
    const target = path ? `${query} in ${path}` : query;
    return `search: ${truncateInline(target, maxChars)}`;
  }

  if (type === "webSearch") {
    const queries = Array.isArray(item.queries)
      ? item.queries.filter((q): q is string => typeof q === "string" && q.trim() !== "")
      : [];
    return queries.length > 0
      ? `web_search: ${truncateInline(queries.join(" | "), maxChars)}`
      : null;
  }

  if (type === "webFetch") {
    const url = typeof item.url === "string" ? item.url.trim() : "";
    return url ? `web_fetch: ${truncateInline(url, maxChars)}` : null;
  }

  if (type === "delegation") {
    const label = typeof item.label === "string" ? item.label.trim() : "";
    return label ? `delegate: ${truncateInline(label, maxChars)}` : null;
  }

  if (type === "toolCall") {
    const tool = typeof item.tool === "string" ? item.tool.trim() : "";
    const server = typeof item.server === "string" ? item.server.trim() : "";
    if (!tool || isHindsightToolName(tool, server)) return null;
    const label = server ? `${server}.${tool}` : tool;
    const argsText = summarizeArgs(item.arguments, maxChars);
    return argsText ? `${label}(${argsText})` : `${label}()`;
  }

  return null;
}

function extractInputBlocksText(blocks: unknown): string {
  const content = Array.isArray(blocks) ? blocks : [];
  const parts: string[] = [];
  for (const rawBlock of content) {
    if (!rawBlock || typeof rawBlock !== "object") continue;
    const block = rawBlock as Record<string, unknown>;
    if (block.visibility === "agent-only") continue;
    if (block.type === "text" && typeof block.text === "string") {
      const cleaned = scrubHindsightBlocks(block.text);
      if (cleaned) parts.push(cleaned);
    } else if (block.type === "localFile" && typeof block.path === "string") {
      parts.push(`[file: ${block.path}]`);
    } else if (block.type === "localImage" && typeof block.path === "string") {
      parts.push(`[image: ${block.path}]`);
    }
  }
  return parts.join("\n").trim();
}

function extractUserMessageText(item: Record<string, unknown>): string {
  return extractInputBlocksText(item.content);
}

function truncateHeadTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = "\n\n[...truncated for memory size cap...]\n\n";
  if (maxChars <= marker.length + 32) {
    return text.slice(0, Math.max(16, maxChars));
  }
  const budget = maxChars - marker.length;
  const headChars = Math.floor(budget * 0.55);
  const tailChars = budget - headChars;
  return `${text.slice(0, headChars).trimEnd()}${marker}${text.slice(text.length - tailChars).trimStart()}`;
}

/**
 * Build a flat JSON array of `{ role, content, timestamp }` messages matching
 * Hindsight's native conversation format (so `update_mode: "append"` merges
 * turns cleanly into one persistent document per BB thread).
 *
 * Caps message contents *before* JSON serialization so output is always valid JSON.
 */
export function buildTurnTranscriptMessages(
  userText: string,
  toolLines: readonly string[],
  assistantText: string,
  timestamp: string,
  maxChars: number,
): RetainTranscriptMessage[] {
  const rawMessages: RetainTranscriptMessage[] = [];
  if (userText) {
    rawMessages.push({
      role: "user",
      content: `User: ${userText}`,
      timestamp,
    });
  }
  if (toolLines.length > 0) {
    rawMessages.push({
      role: "tool",
      content: toolLines.map((line) => `Tool call: ${line}`).join("\n"),
      timestamp,
    });
  }
  if (assistantText) {
    rawMessages.push({
      role: "assistant",
      content: `Assistant: ${assistantText}`,
      timestamp,
    });
  }
  if (rawMessages.length === 0) return [];

  if (JSON.stringify(rawMessages).length <= maxChars) {
    return rawMessages;
  }

  // Reserve JSON wrapper + timestamp overhead and allocate remaining budget proportionally,
  // giving priority to user + assistant text over tool summaries.
  const jsonOverhead = rawMessages.length * 80 + 32;
  const contentBudget = Math.max(240, maxChars - jsonOverhead);
  const totalLen = rawMessages.reduce((sum, m) => sum + m.content.length, 0) || 1;
  const capped = rawMessages.map((msg) => {
    const share = Math.max(
      80,
      Math.floor((msg.content.length / totalLen) * contentBudget),
    );
    return {
      ...msg,
      content: truncateHeadTail(msg.content, share),
    };
  });

  // Final safety pass in case JSON escaping expanded characters past maxChars.
  let encoded = JSON.stringify(capped);
  if (encoded.length > maxChars) {
    const scale = Math.max(0.25, (maxChars - jsonOverhead) / encoded.length);
    for (const msg of capped) {
      msg.content = truncateHeadTail(
        msg.content,
        Math.max(48, Math.floor(msg.content.length * scale)),
      );
    }
    encoded = JSON.stringify(capped);
  }
  return capped;
}

/**
 * Extract structured turn content from a chronological slice of BB thread events
 * (`afterSeq` > last retained sequence). Returns `null` if no meaningful user or
 * assistant exchange exists in the slice.
 *
 * Output `content` is serialized as a flat JSON message array (`RetainTranscriptMessage[]`)
 * compatible with Hindsight's `update_mode: "append"` session-document merging.
 */
export function extractTurnFromEvents(
  events: readonly ExtractableEventRow[],
  options: ExtractTurnOptions,
): ExtractedTurn | null {
  if (events.length === 0 && !options.fallbackAssistantText?.trim()) {
    return null;
  }

  const ordered = [...events].sort((a, b) => a.seq - b.seq);
  const lastSeq = ordered.length > 0 ? ordered[ordered.length - 1]!.seq : 0;

  const itemUserMessages: string[] = [];
  const requestedUserMessages: string[] = [];
  const toolLines: string[] = [];
  const assistantMessages: string[] = [];
  let turnId: string | null = null;
  let firstCreatedAt: number | null = null;

  for (const row of ordered) {
    if (typeof row.createdAt === "number" && firstCreatedAt === null) {
      firstCreatedAt = row.createdAt;
    }
    if (row.scope?.kind === "turn" && typeof row.scope.turnId === "string" && row.scope.turnId) {
      turnId = row.scope.turnId;
    }

    // ACP providers record the user prompt on `client/turn/requested`
    // rather than emitting an `item/completed` `userMessage` item.
    if (row.type === "client/turn/requested") {
      const initiator = typeof row.data?.initiator === "string" ? row.data.initiator : "user";
      if (initiator !== "system") {
        const text = extractInputBlocksText(row.data?.input);
        if (text) requestedUserMessages.push(text);
      }
      continue;
    }

    if (row.type !== "item/completed") continue;
    const rawItem = row.data?.item;
    if (!rawItem || typeof rawItem !== "object") continue;
    const item = rawItem as Record<string, unknown>;

    // Skip nested sub-agent/tool-child items so root conversation stays crisp.
    if (typeof item.parentToolCallId === "string" && item.parentToolCallId) {
      continue;
    }

    const itemType = typeof item.type === "string" ? item.type : "";
    if (itemType === "userMessage") {
      const text = extractUserMessageText(item);
      if (text) itemUserMessages.push(text);
    } else if (itemType === "agentMessage") {
      const text = typeof item.text === "string" ? scrubHindsightBlocks(item.text) : "";
      if (text) assistantMessages.push(text);
    } else if (options.includeToolCalls && toolLines.length < MAX_TOOL_SUMMARY_LINES) {
      const summary = summarizeCompletedItem(item, options.maxToolArgChars);
      if (summary) toolLines.push(summary);
    }
  }

  // Prefer provider-emitted `userMessage` items when present (avoids duplicating turns that
  // emit both `client/turn/requested` and `item/completed userMessage`); fall back to
  // `client/turn/requested` for ACP providers that don't emit `userMessage` items.
  const userMessages =
    itemUserMessages.length > 0 ? itemUserMessages : requestedUserMessages;

  if (assistantMessages.length === 0 && options.fallbackAssistantText) {
    const fallback = scrubHindsightBlocks(options.fallbackAssistantText);
    if (fallback) assistantMessages.push(fallback);
  }

  // Nothing meaningful to retain (e.g. control-only events or empty turn).
  if (userMessages.length === 0 && assistantMessages.length === 0) {
    return null;
  }

  const firstSeq = ordered.length > 0 ? ordered[0]!.seq : 0;
  const turnKey = turnId ? `turn:${turnId}` : `seq:${firstSeq}-${lastSeq}`;
  const timestamp =
    firstCreatedAt !== null && Number.isFinite(firstCreatedAt)
      ? new Date(firstCreatedAt).toISOString()
      : new Date().toISOString();

  const userText = userMessages.join("\n\n").trim();
  const assistantText = assistantMessages.join("\n\n").trim();
  const messages = buildTurnTranscriptMessages(
    userText,
    toolLines,
    assistantText,
    timestamp,
    options.maxContentChars,
  );
  if (messages.length === 0) return null;

  return {
    turnKey,
    lastSeq,
    timestamp,
    userMessages,
    toolLines,
    assistantMessages,
    content: JSON.stringify(messages),
  };
}

/**
 * Rebuild a complete flat JSON transcript across all turns of a thread (used by
 * manual `resyncThreadRetain` with `update_mode: "replace"` to heal any gap).
 */
export function extractFullThreadTranscript(
  events: readonly ExtractableEventRow[],
  options: Omit<ExtractTurnOptions, "fallbackAssistantText">,
): {
  lastSeq: number;
  timestamp: string;
  turnCount: number;
  toolCallCount: number;
  content: string;
} | null {
  if (events.length === 0) return null;
  const ordered = [...events].sort((a, b) => a.seq - b.seq);
  const lastSeq = ordered[ordered.length - 1]!.seq;

  // Group events into chronological turn buckets by `scope.turnId` (or userMessage boundaries).
  const buckets: ExtractableEventRow[][] = [];
  let currentBucket: ExtractableEventRow[] = [];
  let currentTurnId: string | null = null;

  for (const row of ordered) {
    const rowTurnId =
      row.scope?.kind === "turn" && typeof row.scope.turnId === "string" && row.scope.turnId
        ? row.scope.turnId
        : null;
    const rawItem = row.type === "item/completed" ? (row.data?.item as Record<string, unknown> | undefined) : undefined;
    const isTopLevelUser =
      row.type === "client/turn/requested" ||
      (rawItem?.type === "userMessage" &&
        !(typeof rawItem.parentToolCallId === "string" && rawItem.parentToolCallId));

    if (
      currentBucket.length > 0 &&
      ((rowTurnId && currentTurnId && rowTurnId !== currentTurnId) ||
        (row.type === "client/turn/requested" && currentTurnId !== null) ||
        (!rowTurnId && isTopLevelUser && currentTurnId === null))
    ) {
      buckets.push(currentBucket);
      currentBucket = [];
      currentTurnId = rowTurnId;
    } else if (rowTurnId && !currentTurnId) {
      currentTurnId = rowTurnId;
    }
    currentBucket.push(row);
  }
  if (currentBucket.length > 0) buckets.push(currentBucket);

  const allMessages: RetainTranscriptMessage[] = [];
  let totalToolCalls = 0;
  let turnCount = 0;
  let lastTimestamp: string | null = null;

  for (const bucket of buckets) {
    const extracted = extractTurnFromEvents(bucket, options);
    if (!extracted) continue;
    try {
      const parsed = JSON.parse(extracted.content) as RetainTranscriptMessage[];
      if (Array.isArray(parsed) && parsed.length > 0) {
        allMessages.push(...parsed);
        totalToolCalls += extracted.toolLines.length;
        turnCount += 1;
        lastTimestamp = extracted.timestamp;
      }
    } catch {
      // Ignore unparseable slice
    }
  }

  if (allMessages.length === 0) return null;
  return {
    lastSeq,
    timestamp: lastTimestamp ?? new Date().toISOString(),
    turnCount,
    toolCallCount: totalToolCalls,
    content: JSON.stringify(allMessages),
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(value: string): boolean {
  return UUID_RE.test(value);
}

/**
 * Build a deterministic RFC 4122 UUIDv5-shaped idempotency key for a
 * `(threadId, turnKey, bankRef)` retain operation. Hindsight validates
 * `RetainRequest.operation_id` as a strict UUID (HTTP 422 otherwise).
 */
export function buildRetainOperationId(
  threadId: string,
  turnKey: string,
  bankRef: string,
): string {
  const bytes = createHash("sha256")
    .update(`bb-hindsight-retain\0${threadId}\0${turnKey}\0${bankRef}`)
    .digest()
    .subarray(0, 16);
  // Set RFC 4122 version 5 (0101) and variant 1 (10xx) bits.
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Stable one-document-per-BB-thread Hindsight `document_id` used with `update_mode: "append"`.
 * Uses the raw sanitized BB thread ID (no prefix) so every thread and fork maps 1:1.
 */
export function buildThreadDocumentId(threadId: string): string {
  return threadId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
}

/**
 * Fallback per-turn document ID used ONLY when a bank rejects `update_mode: "append"`
 * with HTTP 400 `"document text storage"` (i.e. `store_document_text` disabled on that bank).
 */
export function buildRetainDocumentId(threadId: string, turnKey: string): string {
  const digest = createHash("sha256")
    .update(`${threadId}\0${turnKey}`)
    .digest("hex")
    .slice(0, 12);
  const safeThread = threadId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32);
  return `${safeThread}-${digest}`;
}
