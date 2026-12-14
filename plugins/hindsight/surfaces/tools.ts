import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  HindsightClientError,
  type HindsightPageNode,
  type HindsightRecallItem,
} from "../core/client.js";
import {
  parseThreadOverrides,
  resolveHostIdForEnvironment,
  resolveThreadConfig,
} from "../core/routing.js";
import type { ResolvedBankTarget, ServerRegistry } from "../core/servers.js";
import type { HindsightStore } from "../core/store.js";
import {
  formatBankRefLabel,
  type HindsightBudget,
  type HindsightServerSummary,
} from "../shared/types.js";
import type { RuntimeSettingsSnapshot } from "./rpc-handlers.js";

/**
 * Native BB agent tools (`bb.agents.registerTool`) + synchronous session gating
 * (`bb.agents.configure`).
 *
 * Multi-server native: every bank target (`<serverId>/<bankId>` or shorthand
 * `<bankId>`) resolves to its own Hindsight server client and 0600 API key
 * strictly on the server, executing multi-bank / cross-server calls in parallel.
 */

const MAX_TOOL_OUTPUT_CHARS = 24_000;
const PAGE_LIST_MAX_LINES = 160;
const PAGE_SNIPPET_CHARS = 180;

export const HINDSIGHT_TOOL_NAMES = [
  "hindsight_recall",
  "hindsight_reflect",
  "hindsight_retain",
  "hindsight_search_pages",
  "hindsight_read_page",
  "hindsight_list_pages",
  "hindsight_list_mental_models",
  "hindsight_get_mental_model",
] as const;

export const HINDSIGHT_SKILL_NAME = "hindsight";

export interface ToolsSurfaceDeps {
  bb: BbPluginApi;
  store: HindsightStore;
  registry: ServerRegistry;
  readSettings: () => Promise<RuntimeSettingsSnapshot>;
  /** Synchronous snapshot of current non-secret global settings for `configure()`. */
  getSyncSettings: () => {
    autoRecall: boolean;
    autoRetain: boolean;
    recallBudget: HindsightBudget;
    reflectBudget: HindsightBudget;
    timeoutMs: number;
  };
}

function truncateToolOutput(text: string): string {
  if (text.length <= MAX_TOOL_OUTPUT_CHARS) return text;
  return `${text.slice(0, MAX_TOOL_OUTPUT_CHARS).trimEnd()}\n\n[Output truncated at ${MAX_TOOL_OUTPUT_CHARS} characters]`;
}

function formatError(err: unknown): { content: [{ type: "text"; text: string }]; isError: true } {
  const message =
    err instanceof HindsightClientError
      ? err.message
      : err instanceof Error
        ? err.message
        : "Hindsight request failed.";
  return {
    content: [{ type: "text", text: `Hindsight error: ${message}` }],
    isError: true,
  };
}

function formatMemoryLine(item: HindsightRecallItem, bankLabel?: string): string {
  const meta: string[] = [];
  if (bankLabel) meta.push(`bank: ${bankLabel}`);
  if (item.mentionedAt) meta.push(`mentioned: ${item.mentionedAt.slice(0, 10)}`);
  if (item.occurredStart) {
    const start = item.occurredStart.slice(0, 10);
    const end = item.occurredEnd ? item.occurredEnd.slice(0, 10) : null;
    meta.push(end && end !== start ? `occurred: ${start} → ${end}` : `occurred: ${start}`);
  }
  const suffix = meta.length > 0 ? ` (${meta.join("; ")})` : "";
  return `${item.text}${suffix}`;
}

function formatPageTreeLines(nodes: readonly HindsightPageNode[], depth = 0): string[] {
  const lines: string[] = [];
  for (const node of nodes) {
    const indent = "  ".repeat(depth);
    const label = node.kind === "folder" ? `${node.name}/` : `${node.name} (${node.id})`;
    lines.push(`${indent}- ${label}`);
    if (node.children.length > 0) {
      lines.push(...formatPageTreeLines(node.children, depth + 1));
    }
  }
  return lines;
}

function cleanSnippet(raw: string): string {
  const compact = raw
    .replace(/^#+\s*/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  if (compact.length <= PAGE_SNIPPET_CHARS) return compact;
  return `${compact.slice(0, PAGE_SNIPPET_CHARS).trimEnd()}…`;
}

export function registerToolsSurface({
  bb,
  store,
  registry,
  readSettings,
  getSyncSettings,
}: ToolsSurfaceDeps): void {
  async function resolveTargetsForThread(
    threadId: string,
    direction: "recall" | "retain",
    explicitBank?: string,
    signal?: AbortSignal,
  ): Promise<{
    enabled: boolean;
    targets: ResolvedBankTarget[];
    servers: HindsightServerSummary[];
    settings: RuntimeSettingsSnapshot;
  }> {
    const trimmedExplicit = explicitBank?.trim();
    const [settings, rawMetadata, thread] = await Promise.all([
      readSettings(),
      Promise.resolve()
        .then(() => bb.sdk.threads.getPluginMetadata({ threadId, signal }))
        .catch(() => ({})),
      Promise.resolve()
        .then(() => bb.sdk.threads.get({ threadId, signal }))
        .catch(() => null),
    ]);
    const hostId = await resolveHostIdForEnvironment(bb, thread?.environmentId, signal);
    const servers = registry.listServerSummaries();
    const defaultServer = store.getDefaultServer();
    const defaultBanks = store.getDefaultBanks();

    const resolved = resolveThreadConfig(
      {
        hasConfiguredServer: defaultServer !== null,
        defaultServerId: defaultServer?.id ?? null,
        timeoutMs: settings.timeoutMs,
        autoRecall: settings.autoRecall,
        autoRetain: settings.autoRetain,
        recallBudget: settings.recallBudget,
        reflectBudget: settings.reflectBudget,
        defaultRecallBanks: defaultBanks.recallBanks,
        defaultRetainBanks: defaultBanks.retainBanks,
        serverSyncIntervalMinutes: store.getServerSyncIntervalMinutes(),
      },
      parseThreadOverrides(rawMetadata),
      {
        routingRules: store.getRoutingRules(),
        target: {
          projectId: thread?.projectId ?? null,
          hostId,
          providerId: thread?.providerId ?? null,
        },
      },
    );

    const rawRefs = trimmedExplicit
      ? [trimmedExplicit]
      : direction === "recall"
        ? resolved.recallBanks
        : resolved.retainBanks;

    const targets = rawRefs.map((ref) => registry.resolveBankTarget(ref));
    return { enabled: resolved.enabled, targets, servers, settings };
  }

  function missingBankResult(direction: "recall" | "retain") {
    return {
      content: [
        {
          type: "text" as const,
          text: `No Hindsight ${direction} bank is configured for this thread. Pick default banks in Settings → Hindsight, select banks from the composer Hindsight icon, or pass an explicit \`bank\` parameter (e.g. \`personal\` or \`local/work\`).`,
        },
      ],
      isError: true,
    };
  }

  const budgetSchema = z.enum(["low", "mid", "high"]).optional();
  const tagsMatchSchema = z
    .enum(["any", "all", "any_strict", "all_strict", "exact"])
    .optional();
  const bankOverrideSchema = z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "Optional bank override (`bankId` or `serverId/bankId`). Omit to use this thread's configured bank(s).",
    );

  bb.agents.registerTool({
    name: "hindsight_recall",
    description:
      "Search long-term memory in Hindsight using semantic, keyword, entity-graph, and reranked retrieval. Queries this thread's configured Recall-from bank(s) across configured servers unless `bank` is specified.",
    presentation: {
      icon: { glyph: "hindsight/recall" },
      label: {
        pending: "Recalling from Hindsight",
        completed: "Recalled from Hindsight",
      },
    },
    parameters: z.object({
      query: z.string().trim().min(1).describe("What to search for in long-term memory."),
      bank: bankOverrideSchema,
      budget: budgetSchema.describe("Retrieval thoroughness: low, mid (default), or high."),
      max_tokens: z
        .number()
        .int()
        .min(256)
        .max(16384)
        .optional()
        .describe("Maximum memory tokens to return per bank (default 4096)."),
      types: z
        .array(z.enum(["world", "experience", "observation"]))
        .optional()
        .describe("Optional fact type filter."),
      tags: z.array(z.string().trim().min(1)).optional().describe("Optional tag filter."),
      tags_match: tagsMatchSchema.describe(
        "How tags match: any (default), all, any_strict, all_strict, or exact.",
      ),
    }),
    async execute(params, { threadId, signal }) {
      try {
        const { enabled, targets, servers, settings } = await resolveTargetsForThread(
          threadId,
          "recall",
          params.bank,
          signal,
        );
        if (!enabled && !params.bank) {
          return "Hindsight is turned off for this thread.";
        }
        if (targets.length === 0) return missingBankResult("recall");

        const configuredRecallTypes = store.getAutoRecallConfig().recallTypes;
        const effectiveTypes =
          params.types && params.types.length > 0
            ? params.types
            : configuredRecallTypes.length > 0
              ? configuredRecallTypes
              : undefined;

        const perBank = await Promise.all(
          targets.map(async (target) => {
            const client = registry.getClientForServer(target.server);
            return {
              target,
              items: await client.recall(target.bankId, {
                query: params.query,
                budget: params.budget ?? settings.recallBudget,
                maxTokens: params.max_tokens,
                types: effectiveTypes,
                tags: params.tags,
                tagsMatch: params.tags_match,
                signal,
              }),
            };
          }),
        );

        const multiBank = targets.length > 1;
        const lines: string[] = [];
        let index = 1;
        for (const { target, items } of perBank) {
          const label = multiBank ? formatBankRefLabel(target.bankRef, servers) : undefined;
          for (const item of items) {
            lines.push(`${index}. ${formatMemoryLine(item, label)}`);
            index += 1;
          }
        }
        return truncateToolOutput(
          lines.length > 0 ? lines.join("\n") : "No relevant memories found.",
        );
      } catch (err) {
        return formatError(err);
      }
    },
  });

  bb.agents.registerTool({
    name: "hindsight_reflect",
    description:
      "Synthesize a reasoned answer across Hindsight memories, mental models, and directives. Use when you want Hindsight to reason across stored history rather than return raw recall hits.",
    presentation: {
      icon: { glyph: "hindsight/reflect" },
      label: {
        pending: "Reflecting in Hindsight",
        completed: "Reflected in Hindsight",
      },
    },
    parameters: z.object({
      query: z.string().trim().min(1).describe("The question to reflect on."),
      bank: bankOverrideSchema,
      budget: budgetSchema.describe("Reflection thoroughness: low, mid (default), or high."),
      context: z
        .string()
        .trim()
        .optional()
        .describe("Optional extra framing context for the reflection."),
      tags: z.array(z.string().trim().min(1)).optional().describe("Optional tag scope."),
      tags_match: tagsMatchSchema,
    }),
    async execute(params, { threadId, signal }) {
      try {
        const { enabled, targets, servers, settings } = await resolveTargetsForThread(
          threadId,
          "recall",
          params.bank,
          signal,
        );
        if (!enabled && !params.bank) {
          return "Hindsight is turned off for this thread.";
        }
        if (targets.length === 0) return missingBankResult("recall");

        const responses = await Promise.all(
          targets.map(async (target) => {
            const client = registry.getClientForServer(target.server);
            return {
              target,
              result: await client.reflect(target.bankId, {
                query: params.query,
                budget: params.budget ?? settings.reflectBudget,
                context: params.context,
                tags: params.tags,
                tagsMatch: params.tags_match,
                signal,
              }),
            };
          }),
        );

        const nonEmpty = responses.filter((entry) => entry.result.text.length > 0);
        if (nonEmpty.length === 0) return "No relevant memories found.";
        if (nonEmpty.length === 1 && targets.length === 1) {
          return truncateToolOutput(nonEmpty[0]!.result.text);
        }
        return truncateToolOutput(
          nonEmpty
            .map(
              (entry) =>
                `## Bank: ${formatBankRefLabel(entry.target.bankRef, servers)}\n\n${entry.result.text}`,
            )
            .join("\n\n---\n\n"),
        );
      } catch (err) {
        return formatError(err);
      }
    },
  });

  bb.agents.registerTool({
    name: "hindsight_retain",
    description:
      "Explicitly store a durable fact, user preference, decision, or correction into Hindsight long-term memory. Writes to this thread's configured Retain-to bank(s) unless `bank` is specified. Never store secrets or credentials.",
    presentation: {
      label: {
        pending: "Saving to Hindsight",
        completed: "Saved to Hindsight",
      },
    },
    parameters: z.object({
      content: z.string().trim().min(1).describe("The information to retain."),
      context: z
        .string()
        .trim()
        .optional()
        .describe("Short label describing the context (e.g. 'project decision', 'user preference')."),
      occurred_at: z
        .string()
        .trim()
        .optional()
        .describe("Optional ISO-8601 date or datetime when the event occurred."),
      tags: z.array(z.string().trim().min(1)).optional().describe("Optional tags to attach."),
      bank: bankOverrideSchema,
      async: z
        .boolean()
        .optional()
        .describe("Process asynchronously in background (default true)."),
    }),
    async execute(params, { threadId, projectId, signal }) {
      try {
        const { enabled, targets, servers } = await resolveTargetsForThread(
          threadId,
          "retain",
          params.bank,
          signal,
        );
        if (!enabled && !params.bank) {
          return "Hindsight is turned off for this thread.";
        }
        if (targets.length === 0) return missingBankResult("retain");

        const results = await Promise.all(
          targets.map(async (target) => {
            const client = registry.getClientForServer(target.server);
            return {
              target,
              result: await client.retain(target.bankId, {
                items: [
                  {
                    content: params.content,
                    context: params.context,
                    timestamp: params.occurred_at,
                    tags: params.tags,
                    metadata: {
                      bb_thread_id: threadId,
                      bb_project_id: projectId,
                      source: "bb-plugin-hindsight",
                    },
                    observationScopes: "shared",
                  },
                ],
                async: params.async ?? true,
                signal,
              }),
            };
          }),
        );

        const bankList = results
          .map((r) => formatBankRefLabel(r.target.bankRef, servers))
          .join(", ");
        const isAsync = results.every((r) => r.result.async);
        return isAsync
          ? `Memory queued for storage in bank(s): ${bankList}.`
          : `Memory stored successfully in bank(s): ${bankList}.`;
      } catch (err) {
        return formatError(err);
      }
    },
  });

  bb.agents.registerTool({
    name: "hindsight_search_pages",
    description:
      "Search Hindsight Knowledge Pages (curated living documents Hindsight keeps up to date from memory). Returns matching page names, IDs, and opening snippets; read a full page with hindsight_read_page.",
    presentation: {
      label: {
        pending: "Searching Hindsight pages",
        completed: "Searched Hindsight pages",
      },
    },
    parameters: z.object({
      query: z.string().trim().min(1).describe("Topic or keywords to search for."),
      bank: bankOverrideSchema,
      limit: z.number().int().min(1).max(20).optional().describe("Max pages per bank (default 5)."),
    }),
    async execute(params, { threadId, signal }) {
      try {
        const { enabled, targets, servers } = await resolveTargetsForThread(
          threadId,
          "recall",
          params.bank,
          signal,
        );
        if (!enabled && !params.bank) return "Hindsight is turned off for this thread.";
        if (targets.length === 0) return missingBankResult("recall");

        const perBank = await Promise.all(
          targets.map(async (target) => {
            const client = registry.getClientForServer(target.server);
            return {
              target,
              hits: await client.searchPages(target.bankId, {
                query: params.query,
                limit: params.limit ?? 5,
                signal,
              }),
            };
          }),
        );

        const multiBank = targets.length > 1;
        const lines: string[] = [];
        for (const { target, hits } of perBank) {
          const bankTag = multiBank
            ? ` [${formatBankRefLabel(target.bankRef, servers)}]`
            : "";
          for (const hit of hits) {
            const snippet = cleanSnippet(hit.snippet);
            lines.push(`- ${hit.name} (${hit.id})${bankTag}${snippet ? `: ${snippet}` : ""}`);
          }
        }
        return truncateToolOutput(lines.length > 0 ? lines.join("\n") : "No pages match.");
      } catch (err) {
        return formatError(err);
      }
    },
  });

  bb.agents.registerTool({
    name: "hindsight_read_page",
    description:
      "Read a Hindsight Knowledge Page in full markdown. Pass a page_id from hindsight_search_pages or hindsight_list_pages.",
    presentation: {
      label: {
        pending: "Reading Hindsight page",
        completed: "Read Hindsight page",
      },
    },
    parameters: z.object({
      page_id: z.string().trim().min(1).describe("The page ID to read."),
      bank: bankOverrideSchema,
    }),
    async execute(params, { threadId, signal }) {
      try {
        const { enabled, targets } = await resolveTargetsForThread(
          threadId,
          "recall",
          params.bank,
          signal,
        );
        if (!enabled && !params.bank) return "Hindsight is turned off for this thread.";
        if (targets.length === 0) return missingBankResult("recall");

        let lastErr: unknown;
        for (const target of targets) {
          try {
            const client = registry.getClientForServer(target.server);
            const page = await client.getPage(target.bankId, params.page_id, signal);
            const content =
              (page.body || page.markdown || "").trim() ||
              `Page "${page.name}" is not built yet.`;
            return truncateToolOutput(content);
          } catch (err) {
            lastErr = err;
            if (err instanceof HindsightClientError && err.status === 404) {
              continue;
            }
            throw err;
          }
        }
        return formatError(
          lastErr ?? new HindsightClientError(`Page "${params.page_id}" not found.`, 404),
        );
      } catch (err) {
        return formatError(err);
      }
    },
  });

  bb.agents.registerTool({
    name: "hindsight_list_pages",
    description:
      "List the folder and page tree of Hindsight Knowledge Pages without their body text. Prefer hindsight_search_pages to find pages on a specific topic.",
    presentation: {
      label: {
        pending: "Listing Hindsight pages",
        completed: "Listed Hindsight pages",
      },
    },
    parameters: z.object({
      bank: bankOverrideSchema,
    }),
    async execute(params, { threadId, signal }) {
      try {
        const { enabled, targets, servers } = await resolveTargetsForThread(
          threadId,
          "recall",
          params.bank,
          signal,
        );
        if (!enabled && !params.bank) return "Hindsight is turned off for this thread.";
        if (targets.length === 0) return missingBankResult("recall");

        const sections: string[] = [];
        for (const target of targets) {
          const client = registry.getClientForServer(target.server);
          const roots = await client.listPageTree(target.bankId, signal);
          const lines = formatPageTreeLines(roots);
          if (lines.length === 0) continue;
          const bounded =
            lines.length > PAGE_LIST_MAX_LINES
              ? [
                  ...lines.slice(0, PAGE_LIST_MAX_LINES),
                  `… ${lines.length - PAGE_LIST_MAX_LINES} more; use hindsight_search_pages to narrow.`,
                ]
              : lines;
          sections.push(
            targets.length > 1
              ? `## ${formatBankRefLabel(target.bankRef, servers)}\n${bounded.join("\n")}`
              : bounded.join("\n"),
          );
        }
        return truncateToolOutput(sections.length > 0 ? sections.join("\n\n") : "No pages yet.");
      } catch (err) {
        return formatError(err);
      }
    },
  });

  bb.agents.registerTool({
    name: "hindsight_list_mental_models",
    description:
      "List Hindsight Mental Models (pre-synthesized summaries over recurring topics and entities). Read one in full with hindsight_get_mental_model.",
    presentation: {
      label: {
        pending: "Listing Hindsight mental models",
        completed: "Listed Hindsight mental models",
      },
    },
    parameters: z.object({
      bank: bankOverrideSchema,
      query: z
        .string()
        .trim()
        .optional()
        .describe("Optional substring filter on name, source query, or tags."),
      tags: z.array(z.string().trim().min(1)).optional().describe("Optional tag filter."),
      limit: z.number().int().min(1).max(100).optional().describe("Max results per bank (default 30)."),
    }),
    async execute(params, { threadId, signal }) {
      try {
        const { enabled, targets, servers } = await resolveTargetsForThread(
          threadId,
          "recall",
          params.bank,
          signal,
        );
        if (!enabled && !params.bank) return "Hindsight is turned off for this thread.";
        if (targets.length === 0) return missingBankResult("recall");

        const needle = params.query?.toLowerCase() ?? "";
        const multiBank = targets.length > 1;
        const lines: string[] = [];

        for (const target of targets) {
          const client = registry.getClientForServer(target.server);
          const models = await client.listMentalModels(target.bankId, {
            limit: params.limit ?? 30,
            tags: params.tags,
            signal,
          });
          const filtered = needle
            ? models.filter(
                (m) =>
                  m.name.toLowerCase().includes(needle) ||
                  (m.sourceQuery?.toLowerCase().includes(needle) ?? false) ||
                  m.tags.some((t) => t.toLowerCase().includes(needle)),
              )
            : models;
          const bankTag = multiBank
            ? ` [${formatBankRefLabel(target.bankRef, servers)}]`
            : "";
          for (const model of filtered) {
            const queryHint = model.sourceQuery ? `: ${cleanSnippet(model.sourceQuery)}` : "";
            lines.push(`- ${model.name} (${model.id})${bankTag}${queryHint}`);
          }
        }
        return truncateToolOutput(
          lines.length > 0 ? lines.join("\n") : "No mental models found.",
        );
      } catch (err) {
        return formatError(err);
      }
    },
  });

  bb.agents.registerTool({
    name: "hindsight_get_mental_model",
    description:
      "Read a Hindsight Mental Model's full synthesized markdown content by ID.",
    presentation: {
      label: {
        pending: "Reading Hindsight mental model",
        completed: "Read Hindsight mental model",
      },
    },
    parameters: z.object({
      mental_model_id: z.string().trim().min(1).describe("The mental model ID to read."),
      bank: bankOverrideSchema,
    }),
    async execute(params, { threadId, signal }) {
      try {
        const { enabled, targets } = await resolveTargetsForThread(
          threadId,
          "recall",
          params.bank,
          signal,
        );
        if (!enabled && !params.bank) return "Hindsight is turned off for this thread.";
        if (targets.length === 0) return missingBankResult("recall");

        let lastErr: unknown;
        for (const target of targets) {
          try {
            const client = registry.getClientForServer(target.server);
            const model = await client.getMentalModel(
              target.bankId,
              params.mental_model_id,
              signal,
            );
            const body =
              (model.content ?? "").trim() ||
              `Mental model "${model.name}" has not been generated yet.`;
            return truncateToolOutput(`# ${model.name}\n\n${body}`);
          } catch (err) {
            lastErr = err;
            if (err instanceof HindsightClientError && err.status === 404) {
              continue;
            }
            throw err;
          }
        }
        return formatError(
          lastErr ??
            new HindsightClientError(`Mental model "${params.mental_model_id}" not found.`, 404),
        );
      } catch (err) {
        return formatError(err);
      }
    },
  });

  // Synchronous per-session gating: honors configured Hindsight servers,
  // per-provider exclusion list, and thread / staged new-thread overrides.
  bb.agents.configure((context) => {
    const servers = store.listServers();
    if (servers.length === 0) {
      return { tools: [], skills: [] };
    }

    const disabledProviders = store.getDisabledProviders();
    if (disabledProviders.includes(context.provider.id)) {
      return { tools: [], skills: [] };
    }

    const parsedMeta = parseThreadOverrides(context.pluginMetadata);
    const hasMetaKeys = Object.keys(parsedMeta).length > 0;
    const overrides = hasMetaKeys
      ? parsedMeta
      : (store.claimPendingNewThreadOverrides(context.project.id, context.thread.id) ?? {});
    if (overrides.enabled === false) {
      return { tools: [], skills: [] };
    }

    const sync = getSyncSettings();
    const defaultServer = servers.find((s) => s.isDefault) ?? servers[0]!;
    const defaultBanks = store.getDefaultBanks();
    const resolved = resolveThreadConfig(
      {
        hasConfiguredServer: true,
        defaultServerId: defaultServer.id,
        timeoutMs: sync.timeoutMs,
        autoRecall: sync.autoRecall,
        autoRetain: sync.autoRetain,
        recallBudget: sync.recallBudget,
        reflectBudget: sync.reflectBudget,
        defaultRecallBanks: defaultBanks.recallBanks,
        defaultRetainBanks: defaultBanks.retainBanks,
        serverSyncIntervalMinutes: store.getServerSyncIntervalMinutes(),
      },
      overrides,
      {
        isChildThread: Boolean(context.thread.parentThreadId),
        applyFirstTurnWaitToChildThreads:
          store.getAutoRecallConfig().applyFirstTurnWaitToChildThreads,
        routingRules: store.getRoutingRules(),
        target: {
          projectId: context.project.id,
          hostId: context.host?.id ?? null,
          providerId: context.provider.id,
        },
      },
    );
    if (!resolved.enabled) {
      return { tools: [], skills: [] };
    }

    const recallLabels = resolved.recallBanks.map((ref) => formatBankRefLabel(ref, servers));
    const retainLabels = resolved.retainBanks.map((ref) => formatBankRefLabel(ref, servers));
    const recallText = recallLabels.length > 0 ? JSON.stringify(recallLabels) : "none";
    const retainText = retainLabels.length > 0 ? JSON.stringify(retainLabels) : "none";

    return {
      tools: [...HINDSIGHT_TOOL_NAMES],
      skills: [HINDSIGHT_SKILL_NAME],
      instructions: `Hindsight shared memory is enabled for this BB thread (recall banks: ${recallText}; retain banks: ${retainText}). Use the hindsight_* tools for cross-session recall, reflection, pages, mental models, and durable saves.`,
    };
  });
}
