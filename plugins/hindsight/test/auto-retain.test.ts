import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import type { HindsightClient, HindsightTagGroup } from "../core/client.js";
import { HindsightClientError } from "../core/client.js";
import { runRecallPipeline, type RecallTarget } from "../core/recall-pipeline.js";
import {
  buildRetainDocumentId,
  buildRetainOperationId,
  extractTurnFromEvents,
  scrubHindsightBlocks,
} from "../core/retain-extractor.js";
import { extractClientDeviceName, renderRetainTags } from "../core/retain-tags.js";
import { applySecretGuard } from "../core/secret-guard.js";
import { createHindsightPlugin } from "../server.js";
import {
  DEFAULT_AUTO_RECALL_CONFIG,
  type OverviewStatsResponse,
  type RetainOutboxSummary,
} from "../shared/types.js";
import { HINDSIGHT_SKILL_NAME } from "../surfaces/tools.js";

function makeMinimalClient(overrides: Partial<HindsightClient> = {}): HindsightClient {
  return {
    health: async () => ({ status: "healthy", database: "connected", latencyMs: 5 }),
    listBanks: async () => [
      {
        bankId: "bb-test",
        name: "BB Test",
        mission: null,
        factCount: 0,
        displayAlias: null,
        updatedAt: null,
        lastWriteAt: null,
      },
    ],
    inspectBank: async (bankId) => ({
      bank: {
        bankId,
        name: bankId,
        mission: null,
        factCount: 0,
        displayAlias: null,
        updatedAt: null,
        lastWriteAt: null,
      },
      latencyMs: 5,
    }),
    recall: async () => [],
    reflect: async () => ({ text: "" }),
    retain: async () => ({ success: true, async: true, operationId: "remote-op-1" }),
    searchPages: async () => [],
    getPage: async () => ({
      id: "p1",
      name: "Page",
      type: "page",
      description: null,
      tags: [],
      body: null,
      markdown: "",
    }),
    listPageTree: async () => [],
    listMentalModels: async () => [],
    getMentalModel: async () => ({
      id: "m1",
      bankId: "bb-test",
      name: "Model",
      sourceQuery: null,
      content: null,
      tags: [],
      lastRefreshedAt: null,
      isStale: false,
    }),
    listDirectives: async () => [],
    getDirective: async () => ({
      id: "d1",
      bankId: "bb-test",
      name: "Directive",
      content: "",
      priority: 0,
      isActive: true,
      tags: [],
    }),
    ...overrides,
  };
}

describe("Phase 4 Secret Guard", () => {
  it("redacts high-confidence tokens, PEM keys, URL passwords, and env secrets while ignoring placeholders", () => {
    const sample = [
      "OpenAI: sk-proj-abcdefghijklmnopqrstuvwxyz123456",
      "Anthropic: sk-ant-api03-abcdefghijklmnopqrstuvwxyz12345",
      "GitHub: ghp_1234567890abcdefghijklmnopqrstuv",
      "Hindsight: hsk_abcdef1234567890abcd",
      "DB: postgres://admin:s3cr3tPass!@db.internal:5432/app",
      "Header: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature12345",
      "Env: MY_API_KEY=realSecretValue987654",
      "Placeholder: MY_API_KEY=your_api_key_here",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtokenpayload1234567890\n-----END RSA PRIVATE KEY-----",
    ].join("\n");

    const res = applySecretGuard(sample, "redact");
    expect(res.blocked).toBe(false);
    expect(res.redactionCount).toBeGreaterThanOrEqual(8);
    expect(res.kinds).toContain("openai_key");
    expect(res.kinds).toContain("anthropic_key");
    expect(res.kinds).toContain("github_token");
    expect(res.kinds).toContain("hindsight_key");
    expect(res.kinds).toContain("url_credentials");
    expect(res.kinds).toContain("bearer_token");
    expect(res.kinds).toContain("env_secret");
    expect(res.kinds).toContain("private_key");
    expect(res.text).not.toContain("s3cr3tPass!");
    expect(res.text).not.toContain("realSecretValue987654");
    expect(res.text).toContain("your_api_key_here");
  });

  it("flags blocked=true in block mode while still scrubbing raw secrets from text", () => {
    const res = applySecretGuard("Use key hsk_1234567890abcdef1234", "block");
    expect(res.blocked).toBe(true);
    expect(res.redactionCount).toBe(1);
    expect(res.text).not.toContain("hsk_1234567890abcdef1234");
    expect(res.text).toContain("[REDACTED:hindsight_key]");
  });

  it("bypasses scanning in off mode", () => {
    const raw = "Token hsk_1234567890abcdef1234";
    const res = applySecretGuard(raw, "off");
    expect(res.blocked).toBe(false);
    expect(res.redactionCount).toBe(0);
    expect(res.text).toBe(raw);
  });
});

describe("Phase 4 Retain Tag Templates", () => {
  it("resolves short placeholders and {bb_*} aliases including distinct execution {machine} vs talking {client}", () => {
    expect(extractClientDeviceName("bb desktop on Laptop")).toBe("Laptop");
    expect(extractClientDeviceName("bb mobile on Phone Pro")).toBe("Phone Pro");
    expect(extractClientDeviceName("bb desktop on dev-workstation")).toBe(
      "dev-workstation",
    );

    const tags = renderRetainTags(
      [
        "bb",
        "agent:{provider}",
        "machine:{machine}",
        "client:{client}",
        "os:{os}",
        "project:{project}",
        "branch:{branch}",
        "ws:{workspace}",
        "thread:{thread}",
        "alias:{bb_provider}",
        "clientAlias:{bb_client}",
        "unknown:{custom_var}",
      ],
      {
        provider: "claude-code",
        machine: "Dev Workstation",
        client: "bb mobile on Phone Pro",
        os: "linux",
        project: "demo-repo",
        branch: "",
        workspace: "/workspace/demo-repo/",
        thread: "thr_abc123",
      },
    );

    expect(tags).toEqual([
      "bb",
      "agent:claude-code",
      "machine:Dev-Workstation",
      "client:Phone-Pro",
      "os:linux",
      "project:demo-repo",
      "ws:demo-repo",
      "thread:thr_abc123",
      "alias:claude-code",
      "clientAlias:Phone-Pro",
      "unknown:{custom_var}",
    ]);
  });
});

describe("Phase 4 Structured Turn Extractor", () => {
  it("extracts visible prompt, non-Hindsight tool summaries, and scrubbed assistant reply", () => {
    const turn = extractTurnFromEvents(
      [
        {
          seq: 10,
          type: "item/completed",
          createdAt: 1_765_000_000_000,
          scope: { kind: "turn", turnId: "turn_01" },
          data: {
            item: {
              type: "userMessage",
              content: [
                {
                  type: "text",
                  text: "Fix the outbox retry loop\n<hindsight-memory>old injected</hindsight-memory>",
                },
                {
                  type: "text",
                  visibility: "agent-only",
                  text: "<hindsight-memory>hidden agent block</hindsight-memory>",
                },
              ],
            },
          },
        },
        {
          seq: 11,
          type: "item/completed",
          scope: { kind: "turn", turnId: "turn_01" },
          data: {
            item: {
              type: "toolCall",
              tool: "hindsight_recall",
              arguments: { query: "should be skipped" },
            },
          },
        },
        {
          seq: 12,
          type: "item/completed",
          scope: { kind: "turn", turnId: "turn_01" },
          data: {
            item: {
              type: "commandExecution",
              command: "npm test",
              exitCode: 0,
            },
          },
        },
        {
          seq: 13,
          type: "item/completed",
          scope: { kind: "turn", turnId: "turn_01" },
          data: {
            item: {
              type: "fileChange",
              changes: [{ kind: "edit", path: "core/store.ts" }],
            },
          },
        },
        {
          seq: 14,
          type: "item/completed",
          scope: { kind: "turn", turnId: "turn_01" },
          data: {
            item: {
              type: "agentMessage",
              text: "Done! <memory-context>do not echo</memory-context> All retries now back off exponentially.",
            },
          },
        },
      ],
      {
        includeToolCalls: true,
        maxToolArgChars: 120,
        maxContentChars: 8000,
      },
    );

    expect(turn).not.toBeNull();
    expect(turn!.turnKey).toBe("turn:turn_01");
    expect(turn!.lastSeq).toBe(14);
    expect(turn!.toolLines).toEqual([
      "bash: npm test (exit 0)",
      "file_change: edit core/store.ts",
    ]);
    expect(turn!.content).toContain("Fix the outbox retry loop");
    expect(turn!.content).not.toContain("old injected");
    expect(turn!.content).not.toContain("hidden agent block");
    expect(turn!.content).not.toContain("do not echo");
    expect(turn!.content).not.toContain("hindsight_recall");
    expect(turn!.content).toContain("All retries now back off exponentially.");

    const opA = buildRetainOperationId("thr_1", turn!.turnKey, "srv/personal");
    const opB = buildRetainOperationId("thr_1", turn!.turnKey, "srv/personal");
    const opC = buildRetainOperationId("thr_1", turn!.turnKey, "srv/other");
    expect(opA).toBe(opB);
    expect(opA).not.toBe(opC);
    expect(opA).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(buildRetainDocumentId("thr_1", turn!.turnKey)).toMatch(/^thr_1-[a-f0-9]{12}$/);
  });

  it("extracts ACP user prompts from client/turn/requested without duplicating userMessage items", () => {
    const acpOnly = extractTurnFromEvents(
      [
        {
          seq: 1,
          createdAt: 1_700_000_000_000,
          scope: { kind: "thread" },
          type: "client/turn/requested",
          data: {
            initiator: "user",
            input: [
              { type: "text", text: "Test ACP prompt extraction" },
              { type: "text", text: "<hindsight-memory>injected</hindsight-memory>", visibility: "agent-only" },
            ],
          },
        },
        {
          seq: 2,
          createdAt: 1_700_000_005_000,
          scope: { kind: "turn", turnId: "acp-t1" },
          type: "item/completed",
          data: {
            item: { type: "agentMessage", text: "ACP assistant reply" },
          },
        },
      ],
      { includeToolCalls: true, maxToolArgChars: 120, maxContentChars: 4000 },
    );
    expect(acpOnly).not.toBeNull();
    expect(acpOnly!.userMessages).toEqual(["Test ACP prompt extraction"]);
    expect(acpOnly!.assistantMessages).toEqual(["ACP assistant reply"]);
    expect(acpOnly!.content).toContain("User: Test ACP prompt extraction");
    expect(acpOnly!.content).not.toContain("injected");

    // When a provider emits BOTH client/turn/requested and item/completed userMessage, do not duplicate!
    const both = extractTurnFromEvents(
      [
        {
          seq: 1,
          createdAt: 1_700_000_000_000,
          scope: { kind: "thread" },
          type: "client/turn/requested",
          data: { initiator: "user", input: [{ type: "text", text: "Hello once" }] },
        },
        {
          seq: 2,
          createdAt: 1_700_000_001_000,
          scope: { kind: "turn", turnId: "codex-t1" },
          type: "item/completed",
          data: { item: { type: "userMessage", content: [{ type: "text", text: "Hello once" }] } },
        },
        {
          seq: 3,
          createdAt: 1_700_000_002_000,
          scope: { kind: "turn", turnId: "codex-t1" },
          type: "item/completed",
          data: { item: { type: "agentMessage", text: "Reply" } },
        },
      ],
      { includeToolCalls: true, maxToolArgChars: 120, maxContentChars: 4000 },
    );
    expect(both!.userMessages).toEqual(["Hello once"]);
  });

  it("scrubs resolved @hindsight mention XML tags cleanly", () => {
    const cleaned = scrubHindsightBlocks(
      'Check <hindsight-page name="Arch">huge body</hindsight-page> and update.',
    );
    expect(cleaned).toBe("Check  and update.");
  });
});

describe("Phase 4 Current-Thread Exclusion in Auto-Recall", () => {
  it("sends tag_groups NOT thread:<id> (any_strict) when excludeCurrentThread is enabled", async () => {
    const capturedTagGroups: Array<HindsightTagGroup[] | undefined> = [];
    const target: RecallTarget = {
      serverId: "local",
      serverName: "Local",
      bankId: "bb-test",
      bankRef: "local/bb-test",
      client: makeMinimalClient({
        recall: async (_bank, opts) => {
          capturedTagGroups.push(opts.tagGroups);
          return [];
        },
      }),
    };

    await runRecallPipeline({
      query: "What did we decide about retries?",
      targets: [target],
      servers: [{ id: "local", name: "Local" }],
      config: { ...DEFAULT_AUTO_RECALL_CONFIG, excludeCurrentThread: true },
      threadId: "thr_current_42",
    });

    await runRecallPipeline({
      query: "What did we decide about retries?",
      targets: [target],
      servers: [{ id: "local", name: "Local" }],
      config: { ...DEFAULT_AUTO_RECALL_CONFIG, excludeCurrentThread: false },
      threadId: "thr_current_42",
    });

    expect(capturedTagGroups[0]).toEqual([
      { not: { tags: ["thread:thr_current_42"], match: "any_strict" } },
    ]);
    expect(capturedTagGroups[1]).toBeUndefined();
  });

  it("filters untagged shared observations whose source_facts all belong to the excluded thread(s), while keeping cross-thread observations", async () => {
    let sawIncludeSourceFacts = false;
    const target: RecallTarget = {
      serverId: "local",
      serverName: "Local",
      bankId: "personal",
      bankRef: "local/personal",
      client: makeMinimalClient({
        recall: async (_bank, opts) => {
          sawIncludeSourceFacts = opts.includeSourceFacts === true;
          return [
            {
              id: "obs_same_thread_only",
              text: "Turn 1 observation from the active thread only",
              type: "observation",
              context: null,
              occurredStart: null,
              occurredEnd: null,
              mentionedAt: "2026-12-14",
              tags: [],
              score: 0.92,
              sourceFactOrigins: [
                { documentId: "thr_current_42", tags: ["thread:thr_current_42"] },
              ],
              sourceFactsIncomplete: false,
            },
            {
              id: "obs_fork_source_only",
              text: "Observation solely from fork source thread",
              type: "observation",
              context: null,
              occurredStart: null,
              occurredEnd: null,
              mentionedAt: "2026-12-14",
              tags: [],
              score: 0.89,
              sourceFactOrigins: [
                { documentId: "thr_parent_src", tags: ["thread:thr_parent_src"] },
              ],
              sourceFactsIncomplete: false,
            },
            {
              id: "obs_cross_thread",
              text: "Observation consolidated across current thread and an earlier thread",
              type: "observation",
              context: null,
              occurredStart: null,
              occurredEnd: null,
              mentionedAt: "2026-12-13",
              tags: [],
              score: 0.85,
              sourceFactOrigins: [
                { documentId: "thr_current_42", tags: ["thread:thr_current_42"] },
                { documentId: "thr_earlier_99", tags: ["thread:thr_earlier_99"] },
              ],
              sourceFactsIncomplete: false,
            },
            {
              id: "obs_truncated_keep",
              text: "Observation with truncated source_facts (conservatively kept)",
              type: "observation",
              context: null,
              occurredStart: null,
              occurredEnd: null,
              mentionedAt: "2026-12-12",
              tags: [],
              score: 0.8,
              sourceFactOrigins: [
                { documentId: "thr_current_42", tags: ["thread:thr_current_42"] },
              ],
              sourceFactsIncomplete: true,
            },
          ];
        },
      }),
    };

    const result = await runRecallPipeline({
      query: "What did we test?",
      targets: [target],
      servers: [{ id: "local", name: "Local" }],
      config: { ...DEFAULT_AUTO_RECALL_CONFIG, excludeCurrentThread: true },
      threadId: "thr_current_42",
      excludeThreadIds: ["thr_parent_src"],
    });

    expect(sawIncludeSourceFacts).toBe(true);
    expect(result.items.map((i) => i.id)).toEqual([
      "obs_cross_thread",
      "obs_truncated_keep",
    ]);
    expect(result.formattedText).toContain("Observation consolidated across current thread");
    expect(result.formattedText).not.toContain("Turn 1 observation from the active thread only");
    expect(result.formattedText).not.toContain("Observation solely from fork source thread");
  });
});

describe("Phase 4 End-to-End Durable Outbox & Overview RPCs", () => {
  it("captures turns via flushThreadRetain, tracks failures & retries, and exposes SQLite overview stats", async () => {
    let failRetain = true;
    const retainedPayloads: Array<{
      bankId: string;
      content: string;
      context?: string;
      documentId?: string;
      updateMode?: "replace" | "append";
      tags?: string[];
      metadata?: Record<string, string>;
      operationId?: string;
    }> = [];

    const { bb, harness } = createFakePluginHost({
      pluginId: "hindsight",
      agentSkillIds: [HINDSIGHT_SKILL_NAME],
      experimental_declaredIconNames: ["recall", "reflect"],
      settings: {
        autoRecall: true,
        autoRetain: true,
        recallBudget: "mid",
        reflectBudget: "mid",
        timeoutMs: 10000,
      },
      sdk: {
        threads: {
          get: (async ({ threadId }: { threadId: string }) => ({
            id: threadId,
            projectId: "proj_1",
            providerId: "claude-code",
            environmentId: "env_1",
            title: "Outbox integration test",
            titleFallback: null,
            status: "idle",
          })) as never,
          getPluginMetadata: async () => ({}),
          events: {
            list: (async ({ afterSeq }: { afterSeq?: number | string }) => {
              const seqFloor = Number(afterSeq ?? 0);
              const rows = [
                {
                  id: "ev_1",
                  threadId: "thr_demo",
                  seq: 1,
                  createdAt: Date.now(),
                  scope: { kind: "turn", turnId: "t1" },
                  type: "item/completed",
                  data: {
                    item: {
                      type: "userMessage",
                      content: [
                        {
                          type: "text",
                          text: "Deploy using key hsk_1234567890abcdef1234",
                        },
                      ],
                    },
                  },
                },
                {
                  id: "ev_2",
                  threadId: "thr_demo",
                  seq: 2,
                  createdAt: Date.now(),
                  scope: { kind: "turn", turnId: "t1" },
                  type: "item/completed",
                  data: {
                    item: {
                      type: "agentMessage",
                      text: "Deployed successfully.",
                    },
                  },
                },
              ];
              return rows.filter((r) => r.seq > seqFloor);
            }) as never,
          },
        },
        projects: {
          get: (async () => ({
            id: "proj_1",
            name: "demo-repo",
            kind: "standard",
          })) as never,
        },
        environments: {
          get: (async () => ({
            id: "env_1",
            hostId: "host_1",
            branchName: "master",
            path: "/workspace/demo-repo",
          })) as never,
        },
        hosts: {
          get: (async () => ({
            id: "host_1",
            name: "workstation",
            os: {
              family: "linux",
              id: "linux",
              idLike: ["arch"],
              name: "Linux",
              version: null,
            },
          })) as never,
        },
      },
    });

    const plugin = createHindsightPlugin({
      createClient: () =>
        makeMinimalClient({
          retain: async (bankId, opts) => {
            if (failRetain) {
              throw new HindsightClientError("Service Unavailable", 503);
            }
            retainedPayloads.push({
              bankId,
              content: opts.items[0]!.content,
              context: opts.items[0]!.context,
              documentId: opts.items[0]!.documentId,
              updateMode: opts.items[0]!.updateMode,
              tags: opts.items[0]!.tags,
              metadata: opts.items[0]!.metadata,
              operationId: opts.operationId,
            });
            return { success: true, async: true, operationId: "remote-ok-1" };
          },
        }),
    });

    await plugin(bb);

    try {
      await harness.callRpc("addServer", {
        name: "Local",
        apiUrl: "http://local-hindsight:8888",
        isDefault: true,
        isPrivate: false,
      });
      await harness.callRpc("setDefaultBanks", {
        recallBanks: ["local/bb-test"],
        retainBanks: ["local/bb-test"],
      });

      // Report that user is talking from their laptop while execution runs on workstation
      await harness.callRpc("reportThreadClient", {
        threadId: "thr_demo",
        clientLabel: "bb desktop on Laptop",
        clientKind: "browser",
      });

      // Trigger manual flush for thr_demo (secret guard defaults to redact)
      const flushed = (await harness.callRpc("flushThreadRetain", {
        threadId: "thr_demo",
      })) as { enqueued: number; blocked: boolean; reason: string | null };
      expect(flushed.enqueued).toBe(1);
      expect(flushed.blocked).toBe(false);

      // Re-flushing the same thread produces zero duplicates thanks to cursor + idempotency
      const secondFlush = (await harness.callRpc("flushThreadRetain", {
        threadId: "thr_demo",
      })) as { enqueued: number; blocked: boolean };
      expect(secondFlush.enqueued).toBe(0);

      // Start the background worker briefly while server returns 503 -> item moves to `retrying`
      const svc1 = harness.runService("retain-outbox-worker");
      await new Promise((r) => setTimeout(r, 80));
      svc1.controller.abort();
      await svc1.done;

      const statsAfterFail = (await harness.callRpc("getOverviewStats", {
        status: "all",
      })) as OverviewStatsResponse;
      expect(statsAfterFail.outboxSummary.retrying).toBe(1);
      expect(statsAfterFail.outboxItems[0]!.redactionCount).toBe(1);
      expect(statsAfterFail.outboxItems[0]!.content).toContain("[REDACTED:hindsight_key]");
      expect(statsAfterFail.outboxItems[0]!.content).not.toContain("hsk_1234567890abcdef1234");
      expect(statsAfterFail.outboxItems[0]!.tags).toEqual([
        "agent:claude-code",
        "machine:workstation",
        "client:Laptop",
        "project:demo-repo",
        "thread:thr_demo",
      ]);
      expect(statsAfterFail.outboxItems[0]!.metadata.machine).toBe("workstation");
      // Session-stable metadata only (Hindsight append): no volatile per-turn/device/title fields in metadata
      // (connected client device is captured via configurable `client:{client}` tag above).
      expect(statsAfterFail.outboxItems[0]!.metadata.client).toBeUndefined();
      expect(statsAfterFail.outboxItems[0]!.metadata.thread_title).toBeUndefined();
      expect(statsAfterFail.outboxItems[0]!.metadata.turn_key).toBeUndefined();
      expect(statsAfterFail.outboxItems[0]!.metadata.retained_at).toBeUndefined();
      expect(statsAfterFail.outboxItems[0]!.updateMode).toBe("append");

      // Fix server, manually retry all failed/retrying, and run worker -> delivers cleanly!
      failRetain = false;
      const retryRes = (await harness.callRpc("retryAllFailedOutbox", null)) as {
        requeued: number;
        summary: RetainOutboxSummary;
      };
      expect(retryRes.requeued).toBe(1);

      const svc2 = harness.runService("retain-outbox-worker");
      await new Promise((r) => setTimeout(r, 80));
      svc2.controller.abort();
      await svc2.done;

      expect(retainedPayloads).toHaveLength(1);
      expect(retainedPayloads[0]!.bankId).toBe("bb-test");
      // One stable document per BB thread with update_mode="append" + flat JSON transcript array + relayed note
      expect(retainedPayloads[0]!.documentId).toBe("thr_demo");
      expect(retainedPayloads[0]!.updateMode).toBe("append");
      expect(retainedPayloads[0]!.context).toContain("Tool messages show what the assistant fetched");
      const parsedMessages = JSON.parse(retainedPayloads[0]!.content) as Array<{
        role: string;
        content: string;
        timestamp: string;
      }>;
      expect(Array.isArray(parsedMessages)).toBe(true);
      expect(parsedMessages[0]!.role).toBe("user");
      expect(parsedMessages[0]!.content).toContain("[REDACTED:hindsight_key]");
      expect(parsedMessages[parsedMessages.length - 1]!.role).toBe("assistant");
      expect(retainedPayloads[0]!.tags).toContain("thread:thr_demo");

      const badge = (await harness.callRpc("getOutboxBadgeSummary", null)) as RetainOutboxSummary;
      expect(badge.sent).toBe(1);
      expect(badge.pending).toBe(0);
      expect(badge.retrying).toBe(0);
      expect(badge.failed).toBe(0);

      // Manual full-thread re-sync queues update_mode="replace" onto the same thr_demo document
      const resyncRes = (await harness.callRpc("resyncThreadRetain", {
        threadId: "thr_demo",
      })) as { enqueued: number; blocked: boolean };
      expect(resyncRes.enqueued).toBe(1);
      expect(resyncRes.blocked).toBe(false);

      const svc3 = harness.runService("retain-outbox-worker");
      await new Promise((r) => setTimeout(r, 80));
      svc3.controller.abort();
      await svc3.done;

      expect(retainedPayloads).toHaveLength(2);
      expect(retainedPayloads[1]!.documentId).toBe("thr_demo");
      expect(retainedPayloads[1]!.updateMode).toBe("replace");

      // Clear completed entries
      const cleared = (await harness.callRpc("clearCompletedOutbox", {
        includeFailed: false,
      })) as { cleared: number; summary: RetainOutboxSummary };
      expect(cleared.cleared).toBe(2);
      expect(cleared.summary.total).toBe(0);
    } finally {
      await harness.dispose();
    }
  });

  it("enforces strict per-(thread, bank) FIFO, skips pre-fork copied events, freezes child parent tag, and falls back on store_document_text=false", async () => {
    const delivered: Array<{
      documentId?: string;
      updateMode?: string;
      tags?: string[];
      content: string;
    }> = [];
    let failTurn1OfThreadA = true;
    let rejectAppendWithNoDocText = false;

    const forkCreatedAt = 1_700_000_100_000;
    const threadRecords: Record<string, Record<string, unknown>> = {
      thr_a: {
        id: "thr_a",
        projectId: "proj_1",
        providerId: "claude-code",
        environmentId: null,
        title: "Thread A",
        titleFallback: null,
        status: "idle",
        originKind: null,
        sourceThreadId: null,
        parentThreadId: "thr_root_parent",
        createdAt: 1_700_000_000_000,
      },
      thr_b: {
        id: "thr_b",
        projectId: "proj_1",
        providerId: "claude-code",
        environmentId: null,
        title: "Thread B",
        titleFallback: null,
        status: "idle",
        originKind: null,
        sourceThreadId: null,
        parentThreadId: null,
        createdAt: 1_700_000_000_000,
      },
      thr_fork: {
        id: "thr_fork",
        projectId: "proj_1",
        providerId: "claude-code",
        environmentId: null,
        title: "Forked Thread",
        titleFallback: null,
        status: "idle",
        originKind: "fork",
        sourceThreadId: "thr_source_99",
        parentThreadId: "thr_source_99",
        createdAt: forkCreatedAt,
      },
    };

    const eventsByThread: Record<string, Array<Record<string, unknown>>> = {
      thr_a: [
        {
          id: "a1",
          threadId: "thr_a",
          seq: 1,
          createdAt: 1_700_000_001_000,
          scope: { kind: "turn", turnId: "a_t1" },
          type: "item/completed",
          data: { item: { type: "userMessage", content: [{ type: "text", text: "Turn 1 on Thread A" }] } },
        },
        {
          id: "a2",
          threadId: "thr_a",
          seq: 2,
          createdAt: 1_700_000_002_000,
          scope: { kind: "turn", turnId: "a_t1" },
          type: "item/completed",
          data: { item: { type: "agentMessage", text: "Reply 1 on Thread A" } },
        },
      ],
      thr_b: [
        {
          id: "b1",
          threadId: "thr_b",
          seq: 1,
          createdAt: 1_700_000_003_000,
          scope: { kind: "turn", turnId: "b_t1" },
          type: "item/completed",
          data: { item: { type: "userMessage", content: [{ type: "text", text: "Turn 1 on Thread B" }] } },
        },
        {
          id: "b2",
          threadId: "thr_b",
          seq: 2,
          createdAt: 1_700_000_004_000,
          scope: { kind: "turn", turnId: "b_t1" },
          type: "item/completed",
          data: { item: { type: "agentMessage", text: "Reply 1 on Thread B" } },
        },
      ],
      thr_fork: [
        // Copied pre-fork parent turn (older than forkCreatedAt) -> must be skipped!
        {
          id: "f_old_1",
          threadId: "thr_fork",
          seq: 1,
          createdAt: forkCreatedAt - 50_000,
          scope: { kind: "turn", turnId: "parent_t1" },
          type: "item/completed",
          data: { item: { type: "userMessage", content: [{ type: "text", text: "Pre-fork turn already in parent" }] } },
        },
        {
          id: "f_old_2",
          threadId: "thr_fork",
          seq: 2,
          createdAt: forkCreatedAt - 49_000,
          scope: { kind: "turn", turnId: "parent_t1" },
          type: "item/completed",
          data: { item: { type: "agentMessage", text: "Pre-fork reply already in parent" } },
        },
        // Post-fork turn -> MUST be retained into bb-thr_fork with forked_from:thr_source_99!
        {
          id: "f_new_1",
          threadId: "thr_fork",
          seq: 3,
          createdAt: forkCreatedAt + 5_000,
          scope: { kind: "turn", turnId: "fork_t1" },
          type: "item/completed",
          data: { item: { type: "userMessage", content: [{ type: "text", text: "Post-fork diverging question" }] } },
        },
        {
          id: "f_new_2",
          threadId: "thr_fork",
          seq: 4,
          createdAt: forkCreatedAt + 6_000,
          scope: { kind: "turn", turnId: "fork_t1" },
          type: "item/completed",
          data: { item: { type: "agentMessage", text: "Post-fork diverging answer" } },
        },
      ],
    };

    const { bb, harness } = createFakePluginHost({
      pluginId: "hindsight",
      agentSkillIds: [HINDSIGHT_SKILL_NAME],
      experimental_declaredIconNames: ["recall", "reflect"],
      settings: {
        autoRecall: true,
        autoRetain: true,
        recallBudget: "mid",
        reflectBudget: "mid",
        timeoutMs: 10000,
      },
      sdk: {
        threads: {
          get: (async ({ threadId }: { threadId: string }) => threadRecords[threadId]) as never,
          getPluginMetadata: (async () => ({})) as never,
          events: {
            list: (async ({ threadId, afterSeq }: { threadId: string; afterSeq?: number }) => {
              const floor = afterSeq ?? 0;
              return (eventsByThread[threadId] ?? []).filter((r) => (r.seq as number) > floor);
            }) as never,
          },
        },
      },
    });

    const plugin = createHindsightPlugin({
      createClient: () =>
        makeMinimalClient({
          retain: async (_bankId, opts) => {
            const item = opts.items[0]!;
            if (failTurn1OfThreadA && item.content.includes("Turn 1 on Thread A")) {
              throw new HindsightClientError("Temporary 503", 503);
            }
            if (rejectAppendWithNoDocText && item.updateMode === "append") {
              throw new HindsightClientError(
                "Cannot use update_mode=append when document text storage is disabled on bank",
                400,
              );
            }
            delivered.push({
              documentId: item.documentId,
              updateMode: item.updateMode,
              tags: item.tags,
              content: item.content,
            });
            return { success: true, async: true, operationId: `op-${delivered.length}` };
          },
        }),
    });

    await plugin(bb);

    try {
      await harness.callRpc("addServer", {
        name: "Local",
        apiUrl: "http://local-hindsight:8888",
        isDefault: true,
        isPrivate: false,
      });
      await harness.callRpc("setDefaultBanks", {
        recallBanks: ["local/bb-test"],
        retainBanks: ["local/bb-test"],
      });

      // Flush Turn 1 of Thread A (locks initial parent:thr_root_parent)
      await harness.callRpc("flushThreadRetain", { threadId: "thr_a" });

      // Simulate user re-parenting Thread A in the sidebar, then adding Turn 2
      threadRecords.thr_a!.parentThreadId = "thr_reparented_later";
      eventsByThread.thr_a!.push(
        {
          id: "a3",
          threadId: "thr_a",
          seq: 3,
          createdAt: 1_700_000_010_000,
          scope: { kind: "turn", turnId: "a_t2" },
          type: "item/completed",
          data: { item: { type: "userMessage", content: [{ type: "text", text: "Turn 2 on Thread A" }] } },
        },
        {
          id: "a4",
          threadId: "thr_a",
          seq: 4,
          createdAt: 1_700_000_011_000,
          scope: { kind: "turn", turnId: "a_t2" },
          type: "item/completed",
          data: { item: { type: "agentMessage", text: "Reply 2 on Thread A" } },
        },
      );
      await harness.callRpc("flushThreadRetain", { threadId: "thr_a" });

      // Flush Thread B and Forked Thread
      await harness.callRpc("flushThreadRetain", { threadId: "thr_b" });
      await harness.callRpc("flushThreadRetain", { threadId: "thr_fork" });

      // Run worker while Turn 1 of Thread A fails -> Turn 2 of Thread A MUST stay blocked (FIFO!),
      // while Thread B and Forked Thread deliver immediately!
      const svc1 = harness.runService("retain-outbox-worker");
      await new Promise((r) => setTimeout(r, 90));
      svc1.controller.abort();
      await svc1.done;

      expect(delivered.map((d) => d.documentId)).toEqual(["thr_b", "thr_fork"]);
      // Forked thread skipped pre-fork parent events and tagged forked_from:thr_source_99
      expect(delivered[1]!.content).toContain("Post-fork diverging question");
      expect(delivered[1]!.content).not.toContain("Pre-fork turn already in parent");
      expect(delivered[1]!.tags).toContain("forked_from:thr_source_99");
      expect(delivered[1]!.tags).not.toContain("parent:thr_source_99");

      // Now fix Turn 1 of Thread A and retry -> Turn 1 delivers FIRST, then Turn 2 delivers SECOND!
      // Also enable store_document_text=false rejection to verify clean fallback without losing Turn 2!
      failTurn1OfThreadA = false;
      await harness.callRpc("retryAllFailedOutbox", null);
      const svc2 = harness.runService("retain-outbox-worker");
      await new Promise((r) => setTimeout(r, 90));
      svc2.controller.abort();
      await svc2.done;

      expect(delivered).toHaveLength(4);
      expect(delivered[2]!.documentId).toBe("thr_a");
      expect(delivered[2]!.content).toContain("Turn 1 on Thread A");
      expect(delivered[3]!.documentId).toBe("thr_a");
      expect(delivered[3]!.content).toContain("Turn 2 on Thread A");
      // Immutable parent tag frozen at Turn 1 (survived sidebar re-parenting!)
      expect(delivered[2]!.tags).toContain("parent:thr_root_parent");
      expect(delivered[3]!.tags).toContain("parent:thr_root_parent");
      expect(delivered[3]!.tags).not.toContain("parent:thr_reparented_later");

      // Verify store_document_text=false fallback sends per-turn fallback document without update_mode
      rejectAppendWithNoDocText = true;
      eventsByThread.thr_b!.push(
        {
          id: "b3",
          threadId: "thr_b",
          seq: 3,
          createdAt: 1_700_000_020_000,
          scope: { kind: "turn", turnId: "b_t2" },
          type: "item/completed",
          data: { item: { type: "userMessage", content: [{ type: "text", text: "Turn 2 fallback test" }] } },
        },
        {
          id: "b4",
          threadId: "thr_b",
          seq: 4,
          createdAt: 1_700_000_021_000,
          scope: { kind: "turn", turnId: "b_t2" },
          type: "item/completed",
          data: { item: { type: "agentMessage", text: "Turn 2 fallback reply" } },
        },
      );
      await harness.callRpc("flushThreadRetain", { threadId: "thr_b" });
      const svc3 = harness.runService("retain-outbox-worker");
      await new Promise((r) => setTimeout(r, 90));
      svc3.controller.abort();
      await svc3.done;

      expect(delivered).toHaveLength(5);
      expect(delivered[4]!.documentId).toMatch(/^thr_b-[0-9a-f]{12}$/);
      expect(delivered[4]!.updateMode).toBeUndefined();
    } finally {
      await harness.dispose();
    }
  });
});
