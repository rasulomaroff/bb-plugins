import { describe, expect, it } from "vitest";
import type { HindsightClient, HindsightRecallItem } from "../core/client.js";
import {
  enrichRecallQuery,
  extractItemProvenance,
  extractVisibleUserText,
  hasInjectedMemoryBlock,
  runRecallPipeline,
  type RecallTarget,
} from "../core/recall-pipeline.js";
import { DEFAULT_AUTO_RECALL_CONFIG } from "../shared/types.js";

function makeMockClient(overrides: Partial<HindsightClient>): HindsightClient {
  return {
    health: async () => ({ status: "ok", database: "connected", latencyMs: 5 }),
    listBanks: async () => [],
    inspectBank: async (bankId) => ({
      bank: {
        bankId,
        name: null,
        mission: null,
        factCount: null,
        displayAlias: null,
        updatedAt: null,
        lastWriteAt: null,
      },
      latencyMs: 5,
    }),
    recall: async () => [],
    reflect: async () => ({ text: "" }),
    retain: async () => ({ success: true, async: true, operationId: null }),
    searchPages: async () => [],
    listPageTree: async () => [],
    getPage: async () => ({
      id: "",
      name: "",
      type: "page",
      description: null,
      tags: [],
      body: null,
      markdown: "",
    }),
    listMentalModels: async () => [],
    getMentalModel: async () => ({
      id: "",
      bankId: "",
      name: "",
      sourceQuery: null,
      content: "",
      tags: [],
      lastRefreshedAt: null,
      isStale: false,
    }),
    listDirectives: async () => [],
    getDirective: async () => ({
      id: "",
      bankId: "",
      name: "",
      content: "",
      priority: 0,
      isActive: true,
      tags: [],
    }),
    ...overrides,
  };
}

describe("recall-pipeline", () => {
  it("extracts only visible user text and ignores agent-only memory blocks", () => {
    const blocks = [
      { type: "text", text: "Check my storage volume layout" },
      {
        type: "text",
        text: '<hindsight-memory mode="recall">secret sidecar</hindsight-memory>',
        visibility: "agent-only",
      },
      { type: "image", url: "https://example.com/a.png" },
    ];
    expect(extractVisibleUserText(blocks)).toBe("Check my storage volume layout");
    expect(hasInjectedMemoryBlock(blocks)).toBe(true);
    expect(hasInjectedMemoryBlock([{ type: "text", text: "plain" }])).toBe(false);
  });

  it("enriches short follow-up prompts with prior visible user context", () => {
    expect(
      enrichRecallQuery(
        "what about the second one?",
        "Compare the staging cluster and production database pools",
      ),
    ).toContain("Prior context: Compare the staging cluster");

    const longPrompt =
      "Please inspect the complete Docker Compose stack for Hindsight in staging and verify all environment overrides.";
    expect(enrichRecallQuery(longPrompt, "unrelated")).toBe(longPrompt);
  });

  it("extracts harness@machine provenance from metadata or tags", () => {
    expect(
      extractItemProvenance({
        tags: ["agent:claude-code", "machine:workstation"],
        metadata: {},
      }),
    ).toBe("claude-code@workstation");

    expect(
      extractItemProvenance({
        tags: ["origin:laptop-pro"],
        metadata: {},
      }),
    ).toBe("laptop-pro");

    expect(
      extractItemProvenance({
        tags: [],
        metadata: { harness: "pi", host: "laptop" },
      }),
    ).toBe("pi@laptop");
  });

  it("filters by minScore, deduplicates across banks and recent turns, and formats dates + provenance", async () => {
    const cloudItems: HindsightRecallItem[] = [
      {
        id: "mem-1",
        text: "User runs BB server on workstation.",
        type: "world",
        context: null,
        occurredStart: "2026-12-11T10:00:00Z",
        occurredEnd: null,
        mentionedAt: "2026-12-11T10:00:00Z",
        tags: ["agent:pi", "machine:workstation"],
        score: 0.91,
        metadata: {},
      },
      {
        id: "mem-stale",
        text: "Already injected on Turn 1.",
        type: "world",
        context: null,
        occurredStart: "2026-12-10T10:00:00Z",
        occurredEnd: null,
        mentionedAt: null,
        tags: [],
        score: 0.88,
        metadata: {},
      },
      {
        id: "mem-low",
        text: "Unrelated low-score noise.",
        type: "world",
        context: null,
        occurredStart: null,
        occurredEnd: null,
        mentionedAt: null,
        tags: [],
        score: 0.12,
        metadata: {},
      },
    ];

    const localItems: HindsightRecallItem[] = [
      {
        id: "mem-1",
        text: "User runs BB server on workstation.",
        type: "world",
        context: null,
        occurredStart: "2026-12-11T10:00:00Z",
        occurredEnd: null,
        mentionedAt: null,
        tags: [],
        score: 0.85,
        metadata: {},
      },
      {
        id: "mem-local-2",
        text: "Local bank stores private notes.",
        type: "world",
        context: null,
        occurredStart: null,
        occurredEnd: null,
        mentionedAt: "2026-12-12T08:00:00Z",
        tags: ["origin:local-llm"],
        score: 0.74,
        metadata: {},
      },
    ];

    const passedTypes: Array<string[] | undefined> = [];
    const targets: RecallTarget[] = [
      {
        serverId: "cloud",
        serverName: "Cloud",
        bankId: "personal",
        bankRef: "cloud/personal",
        client: makeMockClient({
          recall: async (_bank, opts) => {
            passedTypes.push(opts.types);
            return cloudItems;
          },
        }),
      },
      {
        serverId: "local",
        serverName: "Local",
        bankId: "work",
        bankRef: "local/work",
        client: makeMockClient({
          recall: async (_bank, opts) => {
            passedTypes.push(opts.types);
            return localItems;
          },
        }),
      },
    ];

    const out = await runRecallPipeline({
      query: "Where does BB server run?",
      targets,
      servers: [
        { id: "cloud", name: "Cloud" },
        { id: "local", name: "Local" },
      ],
      config: {
        ...DEFAULT_AUTO_RECALL_CONFIG,
        minScore: 0.4,
      },
      recentMemoryIds: new Set(["mem-stale"]),
    });

    expect(passedTypes).toEqual([["observation"], ["observation"]]);

    expect(out.status).toBe("injected");
    expect(out.injectedCount).toBe(2);
    expect(out.dedupedCount).toBe(2); // mem-stale (previous turn) + duplicate mem-1 (cross-bank)
    expect(out.droppedLowScoreCount).toBe(1); // mem-low
    expect(out.formattedText).toContain('<hindsight-memory mode="prewarmed"');
    expect(out.formattedText).toContain("occurred: 2026-12-11 · via pi@workstation");
    expect(out.formattedText).toContain("mentioned: 2026-12-12 · via local-llm");
    expect(out.formattedText).not.toContain("Already injected on Turn 1.");
    expect(out.formattedText).not.toContain("Unrelated low-score noise.");
  });

  it("supports auto-reflect mode and falls back to recall when reflect fails", async () => {
    const reflectTarget: RecallTarget = {
      serverId: "cloud",
      serverName: "Cloud",
      bankId: "personal",
      bankRef: "cloud/personal",
      client: makeMockClient({
        reflect: async () => ({
          text: "Synthesized answer: BB server runs on the workstation.",
        }),
      }),
    };

    const reflectOut = await runRecallPipeline({
      query: "Where does BB run?",
      targets: [reflectTarget],
      servers: [{ id: "cloud", name: "Cloud" }],
      config: {
        ...DEFAULT_AUTO_RECALL_CONFIG,
        schedule: {
          kind: "every-turn",
          firstTurn: { mode: "inherit" },
          subsequentTurns: { strategy: "sync-reflect" },
        },
      },
    });

    expect(reflectOut.status).toBe("injected");
    expect(reflectOut.mode).toBe("reflect");
    expect(reflectOut.formattedText).toContain("Synthesized answer: BB server runs");

    // Fallback when reflect throws
    const fallbackTarget: RecallTarget = {
      serverId: "cloud",
      serverName: "Cloud",
      bankId: "personal",
      bankRef: "cloud/personal",
      client: makeMockClient({
        reflect: async () => {
          throw new Error("reflect timed out");
        },
        recall: async () => [
          {
            id: "fb-1",
            text: "Fallback recalled memory.",
            type: "world",
            context: null,
            occurredStart: null,
            occurredEnd: null,
            mentionedAt: null,
            tags: [],
            score: 0.9,
            metadata: {},
          },
        ],
      }),
    };

    const fallbackOut = await runRecallPipeline({
      query: "Where does BB run?",
      targets: [fallbackTarget],
      servers: [{ id: "cloud", name: "Cloud" }],
      config: {
        ...DEFAULT_AUTO_RECALL_CONFIG,
        schedule: {
          kind: "every-turn",
          firstTurn: { mode: "inherit" },
          subsequentTurns: { strategy: "sync-reflect" },
        },
      },
    });

    expect(fallbackOut.status).toBe("injected");
    expect(fallbackOut.formattedText).toContain("Fallback recalled memory.");
  });
});