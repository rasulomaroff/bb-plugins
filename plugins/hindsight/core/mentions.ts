import type {
  MentionSourceDescriptor,
  MentionSourceId,
} from "../shared/types.js";
import type { HindsightClient, HindsightPageNode, HindsightRecallItem } from "./client.js";

/**
 * Extensible `@hindsight` mention source registry.
 *
 * Adding a new mentionable Hindsight category (e.g. documents or entities) is
 * adding one `MentionSource` entry here — it automatically wires into Settings
 * filters, inline prefix parsing, composer search, and send-time resolution.
 *
 * Multi-server native: mention item IDs carry the canonical `bankRef`
 * (`<serverId>/<bankId>`), while `bankLabel` displays plain `<bankId>` on
 * single-server setups and `<serverName>/<bankId>` when multiple servers exist.
 */

const MAX_CONTEXT_CHARS = 24_000;
const MAX_SNIPPET_CHARS = 120;
const MEMORY_CACHE_MAX = 200;

export interface MentionCandidate {
  id: string;
  title: string;
  subtitle?: string;
  icon?: string;
  /** Higher scores sort first when merging across banks and sources. */
  rank: number;
}

export interface MentionSourceSearchContext {
  client: HindsightClient;
  /** Raw Hindsight API bank ID on the target server (e.g. `work`). */
  bankId: string;
  /** Canonical BankRef (`<serverId>/<bankId>`). */
  bankRef: string;
  /** Display label (`work` for single server, `Local/work` for multi-server). */
  bankLabel: string;
  query: string;
  limit: number;
  signal: AbortSignal;
  memoryCache: Map<string, { bankRef: string; item: HindsightRecallItem }>;
}

export interface MentionSourceResolveContext {
  client: HindsightClient;
  bankId: string;
  bankRef: string;
  entityId: string;
  memoryCache: Map<string, { bankRef: string; item: HindsightRecallItem }>;
}

export interface MentionSource {
  id: MentionSourceId;
  label: string;
  description: string;
  /** Primary inline filter prefix shown in hints (e.g. `page:`). */
  prefix: string;
  /** Additional inline aliases (lowercase, without trailing colon). */
  aliases: readonly string[];
  defaultEnabled: boolean;
  search(ctx: MentionSourceSearchContext): Promise<MentionCandidate[]>;
  resolve(ctx: MentionSourceResolveContext): Promise<string>;
}

export interface ParsedMentionQuery {
  sourceFilter: MentionSourceId | null;
  bankFilter: string | null;
  query: string;
}

export function buildMentionItemId(
  sourceId: MentionSourceId,
  bankRef: string,
  entityId: string,
): string {
  return [
    encodeURIComponent(sourceId),
    encodeURIComponent(bankRef),
    encodeURIComponent(entityId),
  ].join("|");
}

export function parseMentionItemId(raw: string): {
  sourceId: MentionSourceId;
  bankRef: string;
  entityId: string;
} | null {
  const parts = raw.split("|");
  if (parts.length !== 3) return null;
  try {
    const sourceId = decodeURIComponent(parts[0] ?? "") as MentionSourceId;
    const bankRef = decodeURIComponent(parts[1] ?? "");
    const entityId = decodeURIComponent(parts[2] ?? "");
    if (!sourceId || !bankRef || !entityId) return null;
    if (!MENTION_SOURCES.some((source) => source.id === sourceId)) return null;
    return { sourceId, bankRef, entityId };
  } catch {
    return null;
  }
}

/**
 * Parse optional inline prefixes in the composer query:
 * - `page:<text>`, `model:<text>`, `directive:<text>`, `mem:<text>`
 * - `bank:<bankId> <text>` or `bank:<serverId>/<bankId> <text>`
 */
export function parseMentionQuery(rawQuery: string): ParsedMentionQuery {
  let remaining = rawQuery.trim();
  let sourceFilter: MentionSourceId | null = null;
  let bankFilter: string | null = null;

  // Allow up to two leading prefix tokens in either order (e.g. `bank:local/work page:plan`)
  for (let i = 0; i < 2; i += 1) {
    const match = /^([a-zA-Z_-]+):([^\s]*)(?:\s+(.*))?$/.exec(remaining);
    if (!match) break;
    const key = (match[1] ?? "").toLowerCase();
    const inlineVal = match[2] ?? "";
    const rest = (match[3] ?? "").trim();

    if (key === "bank" && inlineVal) {
      bankFilter = inlineVal;
      remaining = rest;
      continue;
    }

    const matchedSource = MENTION_SOURCES.find(
      (source) => source.prefix.slice(0, -1) === key || source.aliases.includes(key),
    );
    if (matchedSource) {
      sourceFilter = matchedSource.id;
      remaining = [inlineVal, rest].filter(Boolean).join(" ").trim();
      continue;
    }
    break;
  }

  return { sourceFilter, bankFilter, query: remaining };
}

function cleanSnippet(text: string | null | undefined, maxLen = MAX_SNIPPET_CHARS): string {
  if (!text) return "";
  const compact = text
    .replace(/^#+\s*/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, maxLen).trimEnd()}…`;
}

function truncateContext(text: string): string {
  if (text.length <= MAX_CONTEXT_CHARS) return text;
  return `${text.slice(0, MAX_CONTEXT_CHARS).trimEnd()}\n\n[Truncated at ${MAX_CONTEXT_CHARS} characters]`;
}

function flattenPageTree(
  nodes: readonly HindsightPageNode[],
  prefixPath = "",
): Array<{ id: string; name: string; path: string; description: string | null }> {
  const out: Array<{ id: string; name: string; path: string; description: string | null }> = [];
  for (const node of nodes) {
    const nextPath = prefixPath ? `${prefixPath} / ${node.name}` : node.name;
    if (node.kind === "page") {
      out.push({
        id: node.id,
        name: node.name,
        path: nextPath,
        description: node.description,
      });
    }
    if (node.children.length > 0) {
      out.push(...flattenPageTree(node.children, nextPath));
    }
  }
  return out;
}

function rememberInCache(
  cache: Map<string, { bankRef: string; item: HindsightRecallItem }>,
  key: string,
  value: { bankRef: string; item: HindsightRecallItem },
): void {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  while (cache.size > MEMORY_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

export const MENTION_SOURCES: readonly MentionSource[] = [
  {
    id: "pages",
    label: "Knowledge Pages",
    description: "Curated markdown pages Hindsight keeps up to date from memory.",
    prefix: "page:",
    aliases: ["pages", "p"],
    defaultEnabled: true,
    async search({ client, bankId, bankRef, bankLabel, query, limit, signal }) {
      if (query) {
        const hits = await client.searchPages(bankId, { query, limit, signal });
        return hits.map((hit, idx) => ({
          id: buildMentionItemId("pages", bankRef, hit.id),
          title: hit.name,
          subtitle: [
            `Page · ${bankLabel}`,
            cleanSnippet(hit.snippet, 80) || null,
          ]
            .filter(Boolean)
            .join(" — "),
          icon: "FileText",
          rank: 100 - idx + (hit.score ?? 0) * 20,
        }));
      }

      const tree = await client.listPageTree(bankId, signal);
      const flat = flattenPageTree(tree).slice(0, limit);
      return flat.map((page, idx) => ({
        id: buildMentionItemId("pages", bankRef, page.id),
        title: page.name,
        subtitle: [`Page · ${bankLabel}`, page.path !== page.name ? page.path : null]
          .filter(Boolean)
          .join(" — "),
        icon: "FileText",
        rank: 95 - idx,
      }));
    },
    async resolve({ client, bankId, bankRef, entityId }) {
      const page = await client.getPage(bankId, entityId);
      const content =
        (page.body || page.markdown || "").trim() ||
        `Page "${page.name}" has no content yet.`;
      return truncateContext(
        `<hindsight-page bank="${bankRef}" id="${page.id}" name="${page.name}">\n${content}\n</hindsight-page>`,
      );
    },
  },

  {
    id: "mental_models",
    label: "Mental Models",
    description: "Pre-synthesized summaries over recurring topics and entities.",
    prefix: "model:",
    aliases: ["models", "mm"],
    defaultEnabled: true,
    async search({ client, bankId, bankRef, bankLabel, query, limit, signal }) {
      const models = await client.listMentalModels(bankId, { limit: 50, signal });
      const needle = query.toLowerCase();
      const filtered = needle
        ? models.filter(
            (m) =>
              m.name.toLowerCase().includes(needle) ||
              (m.sourceQuery?.toLowerCase().includes(needle) ?? false) ||
              m.tags.some((t) => t.toLowerCase().includes(needle)),
          )
        : models;

      return filtered.slice(0, limit).map((model, idx) => ({
        id: buildMentionItemId("mental_models", bankRef, model.id),
        title: model.name,
        subtitle: [
          `Mental Model · ${bankLabel}`,
          cleanSnippet(model.sourceQuery, 70) || null,
        ]
          .filter(Boolean)
          .join(" — "),
        icon: "hindsight/reflect",
        rank: 85 - idx,
      }));
    },
    async resolve({ client, bankId, bankRef, entityId }) {
      const model = await client.getMentalModel(bankId, entityId);
      const body =
        (model.content ?? "").trim() ||
        `Mental model "${model.name}" has not been generated yet.`;
      return truncateContext(
        `<hindsight-mental-model bank="${bankRef}" id="${model.id}" name="${model.name}">\n${body}\n</hindsight-mental-model>`,
      );
    },
  },

  {
    id: "directives",
    label: "Directives",
    description: "Standing rules and instructions stored in a Hindsight bank.",
    prefix: "directive:",
    aliases: ["directives", "rule"],
    defaultEnabled: false,
    async search({ client, bankId, bankRef, bankLabel, query, limit, signal }) {
      const directives = await client.listDirectives(bankId, {
        limit: 50,
        activeOnly: true,
        signal,
      });
      const needle = query.toLowerCase();
      const filtered = needle
        ? directives.filter(
            (d) =>
              d.name.toLowerCase().includes(needle) ||
              d.content.toLowerCase().includes(needle) ||
              d.tags.some((t) => t.toLowerCase().includes(needle)),
          )
        : directives;

      return filtered.slice(0, limit).map((directive, idx) => ({
        id: buildMentionItemId("directives", bankRef, directive.id),
        title: directive.name,
        subtitle: [
          `Directive · ${bankLabel}`,
          cleanSnippet(directive.content, 80) || null,
        ]
          .filter(Boolean)
          .join(" — "),
        icon: "SecurityCheck",
        rank: 75 - idx,
      }));
    },
    async resolve({ client, bankId, bankRef, entityId }) {
      const directive = await client.getDirective(bankId, entityId);
      return truncateContext(
        `<hindsight-directive bank="${bankRef}" id="${directive.id}" name="${directive.name}">\n${directive.content}\n</hindsight-directive>`,
      );
    },
  },

  {
    id: "memories",
    label: "Memories (semantic search)",
    description:
      "Live low-budget semantic recall over individual Hindsight memories (type 3+ chars).",
    prefix: "mem:",
    aliases: ["memory", "memories"],
    defaultEnabled: false,
    async search({ client, bankId, bankRef, bankLabel, query, limit, signal, memoryCache }) {
      if (query.length < 3) return [];
      const items = await client.recall(bankId, {
        query,
        budget: "low",
        maxTokens: 1024,
        signal,
      });
      return items.slice(0, limit).map((item, idx) => {
        const entityId = item.id || `hit-${idx}-${item.text.slice(0, 24)}`;
        const cacheKey = `${bankRef}|${entityId}`;
        rememberInCache(memoryCache, cacheKey, { bankRef, item });
        return {
          id: buildMentionItemId("memories", bankRef, entityId),
          title: cleanSnippet(item.text, 72),
          subtitle: [
            `Memory · ${bankLabel}`,
            item.mentionedAt ? item.mentionedAt.slice(0, 10) : null,
          ]
            .filter(Boolean)
            .join(" · "),
          icon: "hindsight/recall",
          rank: 65 - idx,
        };
      });
    },
    async resolve({ bankRef, entityId, memoryCache }) {
      const cached = memoryCache.get(`${bankRef}|${entityId}`);
      if (!cached) {
        return `<hindsight-memory bank="${bankRef}" id="${entityId}">\nMemory snippet expired from mention cache; call hindsight_recall to re-query.\n</hindsight-memory>`;
      }
      const metaParts = [
        cached.item.type ? `type: ${cached.item.type}` : null,
        cached.item.mentionedAt ? `mentioned: ${cached.item.mentionedAt.slice(0, 10)}` : null,
        cached.item.occurredStart ? `occurred: ${cached.item.occurredStart.slice(0, 10)}` : null,
      ].filter(Boolean);
      const header = metaParts.length > 0 ? `[${metaParts.join(", ")}]\n` : "";
      return truncateContext(
        `<hindsight-memory bank="${bankRef}" id="${entityId}">\n${header}${cached.item.text}\n</hindsight-memory>`,
      );
    },
  },
];

export function getMentionSourceDescriptors(): MentionSourceDescriptor[] {
  return MENTION_SOURCES.map((source) => ({
    id: source.id,
    label: source.label,
    description: source.description,
    prefix: source.prefix,
    defaultEnabled: source.defaultEnabled,
  }));
}

export function getMentionSource(id: MentionSourceId): MentionSource | undefined {
  return MENTION_SOURCES.find((source) => source.id === id);
}
