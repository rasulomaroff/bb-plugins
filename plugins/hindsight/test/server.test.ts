import path from "node:path";
import { fileURLToPath } from "node:url";
import type { JsonValue, PluginAgentConfigurationContext } from "@get-bb/plugin-sdk";
import {
  createFakePluginHost,
  experimental_scanPublicSdkOnly,
} from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import type { HindsightClient, HindsightWireBank } from "../core/client.js";
import { HindsightClientError } from "../core/client.js";
import {
  buildAddServerInput,
  buildUpdateServerInput,
  type GlobalDefaults,
  type HindsightBank,
  type HindsightServerSummary,
  type NewThreadConfigResponse,
  type PluginStateResponse,
  type ThreadConfigResponse,
} from "../shared/types.js";
import { createHindsightPlugin } from "../server.js";
import { HINDSIGHT_SKILL_NAME, HINDSIGHT_TOOL_NAMES } from "../surfaces/tools.js";

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

interface FakeCallRecord {
  apiUrl: string;
  apiKey: string | undefined;
  op: string;
  bankId: string;
  arg?: unknown;
}

function makeFakeClient(
  apiUrl: string,
  apiKey: string | undefined,
  banksFixture: HindsightWireBank[],
  callsLog: FakeCallRecord[],
): HindsightClient {
  const isScoped = apiUrl.includes("scoped");
  const tag = isScoped ? "SCOPED" : apiUrl.includes("local") ? "LOCAL" : "CLOUD";
  return {
    health: async () => {
      if (isScoped) {
        throw new HindsightClientError("Not exposed on bank-scoped proxy", 404);
      }
      return { status: "healthy", database: "connected", latencyMs: 12 };
    },
    listBanks: async () => {
      if (isScoped) {
        throw new HindsightClientError("Bank listing forbidden for scoped token", 403);
      }
      return banksFixture;
    },
    inspectBank: async (bankId) => {
      callsLog.push({ apiUrl, apiKey, op: "inspectBank", bankId });
      const found = banksFixture.find((b) => b.bankId === bankId);
      return {
        bank: found ?? {
          bankId,
          name: `${tag} ${bankId}`,
          mission: null,
          factCount: 77,
          displayAlias: null,
          updatedAt: null,
          lastWriteAt: null,
        },
        latencyMs: 19,
      };
    },
    recall: async (bankId, opts) => {
      callsLog.push({
        apiUrl,
        apiKey,
        op: "recall",
        bankId,
        arg: `${opts.query}|${opts.budget ?? ""}`,
      });
      return [
        {
          id: `mem-${tag}-${bankId}-1`,
          text: `[${tag}] Remembered from ${bankId}: ${opts.query}`,
          type: "world",
          context: null,
          occurredStart: null,
          occurredEnd: null,
          mentionedAt: "2026-12-13T00:00:00Z",
          tags: [],
        },
      ];
    },
    reflect: async (bankId, opts) => {
      callsLog.push({
        apiUrl,
        apiKey,
        op: "reflect",
        bankId,
        arg: `${opts.query}|${opts.budget ?? ""}`,
      });
      return { text: `[${tag}] Reflected on ${bankId}: ${opts.query}` };
    },
    retain: async (bankId, opts) => {
      callsLog.push({
        apiUrl,
        apiKey,
        op: "retain",
        bankId,
        arg: opts.items[0]?.content,
      });
      return { success: true, async: opts.async ?? true, operationId: "op_1" };
    },
    searchPages: async (bankId, opts) => {
      callsLog.push({ apiUrl, apiKey, op: "searchPages", bankId, arg: opts.query });
      return [
        {
          id: `pg_${tag}_${bankId}`,
          name: `${tag} Architecture Plan`,
          snippet: `# ${tag} Architecture\nDetails about Hindsight BB plugin.`,
          score: 0.95,
          updatedAt: null,
        },
      ];
    },
    getPage: async (bankId, pageId) => {
      callsLog.push({ apiUrl, apiKey, op: "getPage", bankId, arg: pageId });
      return {
        id: pageId,
        name: `${tag} Architecture Plan`,
        type: "page",
        description: null,
        tags: [],
        body: `# ${tag} Architecture Plan\nFull page markdown from ${tag}/${bankId}.`,
        markdown: `# ${tag} Architecture Plan\nFull page markdown from ${tag}/${bankId}.`,
      };
    },
    listPageTree: async (bankId) => {
      callsLog.push({ apiUrl, apiKey, op: "listPageTree", bankId });
      return [
        {
          id: `pg_${tag}_${bankId}`,
          kind: "page",
          name: `${tag} Architecture Plan`,
          description: null,
          tags: [],
          children: [],
        },
      ];
    },
    listMentalModels: async (bankId) => {
      callsLog.push({ apiUrl, apiKey, op: "listMentalModels", bankId });
      return [
        {
          id: `mm_${tag}_${bankId}`,
          bankId,
          name: `${tag} Setup`,
          sourceQuery: `How ${tag} is configured`,
          content: `${tag} runs cleanly.`,
          tags: ["bb"],
          lastRefreshedAt: null,
          isStale: false,
        },
      ];
    },
    getMentalModel: async (bankId, id) => {
      callsLog.push({ apiUrl, apiKey, op: "getMentalModel", bankId, arg: id });
      return {
        id,
        bankId,
        name: `${tag} Setup`,
        sourceQuery: `How ${tag} is configured`,
        content: `${tag} runs cleanly.`,
        tags: ["bb"],
        lastRefreshedAt: null,
        isStale: false,
      };
    },
    listDirectives: async (bankId) => {
      callsLog.push({ apiUrl, apiKey, op: "listDirectives", bankId });
      return [
        {
          id: `dir_${tag}_${bankId}`,
          bankId,
          name: `${tag} No Secrets`,
          content: `Never commit ${tag} API keys.`,
          priority: 1,
          isActive: true,
          tags: [],
        },
      ];
    },
    getDirective: async (bankId, id) => {
      callsLog.push({ apiUrl, apiKey, op: "getDirective", bankId, arg: id });
      return {
        id,
        bankId,
        name: `${tag} No Secrets`,
        content: `Never commit ${tag} API keys.`,
        priority: 1,
        isActive: true,
        tags: [],
      };
    },
  };
}

function makeConfigContext(
  providerId: string,
  pluginMetadata: Record<string, JsonValue> = {},
): PluginAgentConfigurationContext {
  return {
    pluginMetadata,
    thread: { id: "thr_1", title: "Test", parentThreadId: null, sourceThreadId: null },
    project: { id: "proj_1", kind: "standard", name: "demo-repo", gitRemoteUrl: null },
    environment: {
      id: "env_1",
      name: "master",
      path: "/tmp/repo",
      branchName: "master",
      workspaceProvisionType: null,
    },
    host: { id: "host_1", name: "desktop" },
    provider: {
      id: providerId,
      model: "default",
      capabilities: { supportsNativeUserQuestion: false },
    },
    origin: { kind: null, pluginId: null },
  };
}

describe("bb-plugin-hindsight server (multi-server)", () => {
  it("uses only public SDK imports", async () => {
    const scan = await experimental_scanPublicSdkOnly(PACKAGE_ROOT, {
      allow: [
        /^react(\/.*)?$/,
        /^react-dom(\/.*)?$/,
        /^sonner$/,
        /^clsx$/,
        /^tailwind-merge$/,
        /^class-variance-authority$/,
        /^vaul$/,
        /^@radix-ui\//,
        /^vitest(\/.*)?$/,
        /^@\//,
      ],
    });
    expect(scan.violations).toEqual([]);
    expect(scan.privateDependencies).toEqual([]);
  });

  it("manages multiple Hindsight servers with isolated keys, cross-server routing, privacy guardrails, and New Thread staging", async () => {
    const cloudBanks: HindsightWireBank[] = [
      {
        bankId: "notes",
        name: "Notes",
        mission: null,
        factCount: 120,
        displayAlias: null,
        updatedAt: null,
        lastWriteAt: null,
      },
      {
        bankId: "personal",
        name: "Personal Cloud",
        mission: "Shared assistant memory",
        factCount: 2400,
        displayAlias: null,
        updatedAt: null,
        lastWriteAt: null,
      },
    ];
    const localBanks: HindsightWireBank[] = [
      {
        bankId: "personal",
        name: "Personal Local",
        mission: "Local copy",
        factCount: 300,
        displayAlias: null,
        updatedAt: null,
        lastWriteAt: null,
      },
      {
        bankId: "private",
        name: "Private Vault",
        mission: "Private local bank",
        factCount: 800,
        displayAlias: null,
        updatedAt: null,
        lastWriteAt: null,
      },
    ];

    const metadataByThread = new Map<string, Record<string, JsonValue>>();
    const callsLog: FakeCallRecord[] = [];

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
          getPluginMetadata: async ({ threadId }) => metadataByThread.get(threadId) ?? {},
          updatePluginMetadata: async ({ threadId, set, remove }) => {
            const next: Record<string, JsonValue> = {
              ...(metadataByThread.get(threadId) ?? {}),
            };
            for (const key of remove ?? []) {
              delete next[key];
            }
            if (set) {
              Object.assign(next, set);
            }
            metadataByThread.set(threadId, next);
            return next;
          },
        },
      },
    });

    const plugin = createHindsightPlugin({
      createClient: ({ apiUrl, apiKey }) =>
        makeFakeClient(
          apiUrl,
          apiKey,
          apiUrl.includes("local") ? localBanks : cloudBanks,
          callsLog,
        ),
    });

    await plugin(bb);
    expect(harness.inspection.needsConfigurationMessages).toEqual([]);

    // Before any server is added, configure() withholds tools & skill cleanly
    const unconfiguredCfg = await harness.behavior.resolveAgentConfiguration(
      makeConfigContext("pi"),
    );
    expect(unconfiguredCfg.tools).toEqual([]);
    expect(unconfiguredCfg.skills).toEqual([]);

    const emptyState = (await harness.behavior.callRpc("getState", null)) as PluginStateResponse;
    expect(emptyState.servers).toEqual([]);
    expect(emptyState.defaults.hasConfiguredServer).toBe(false);

    // 1. Add primary Cloud server via the exact UI payload builder (with isDefault: false,
    // empty/populated optional fields) so strict JSON-value RPC validation is tested end-to-end.
    const addCloudPayload = buildAddServerInput({
      name: "Cloud",
      apiUrl: "https://api.hindsight-cloud.test",
      apiKey: "cloud-secret-token",
      isDefault: false,
      isPrivate: false,
    });
    expect(Object.values(addCloudPayload).includes(undefined as never)).toBe(false);
    const addedCloud = (await harness.behavior.callRpc("addServer", addCloudPayload)) as {
      server: HindsightServerSummary;
      servers: HindsightServerSummary[];
      banks: HindsightBank[];
      defaults: GlobalDefaults;
      fetchOk: boolean;
    };
    expect(addedCloud.fetchOk).toBe(true);
    expect(addedCloud.server.id).toBe("cloud");
    expect(addedCloud.server.isDefault).toBe(true);
    expect(addedCloud.server.hasApiKey).toBe(true);
    expect(addedCloud.server.connection.status).toBe("connected");
    expect(addedCloud.banks.map((b) => b.bankRef)).toEqual(["cloud/notes", "cloud/personal"]);
    // Secret must NEVER leak in RPC DTOs
    expect(JSON.stringify(addedCloud)).not.toContain("cloud-secret-token");

    // 2. Add secondary Private Local server (same `personal` bank ID + unique `private` bank)
    const addedLocal = (await harness.behavior.callRpc("addServer", {
      name: "Local",
      apiUrl: "http://hindsight-local.test:8888",
      apiKey: "local-secret-token",
      isPrivate: true,
    })) as {
      server: HindsightServerSummary;
      servers: HindsightServerSummary[];
      banks: HindsightBank[];
      fetchOk: boolean;
    };
    expect(addedLocal.fetchOk).toBe(true);
    expect(addedLocal.server.id).toBe("local");
    expect(addedLocal.server.isDefault).toBe(false);
    expect(addedLocal.server.isPrivate).toBe(true);
    expect(addedLocal.server.hasApiKey).toBe(true);
    expect(addedLocal.banks.map((b) => b.bankRef)).toEqual([
      "cloud/notes",
      "cloud/personal",
      "local/personal",
      "local/private",
    ]);
    expect(JSON.stringify(addedLocal)).not.toContain("local-secret-token");

    // 3. Set default banks (bare "personal" canonicalizes to default server `cloud/personal`)
    await harness.behavior.callRpc("setDefaultBanks", {
      recallBanks: ["personal"],
      retainBanks: ["cloud/personal"],
    });
    await harness.behavior.callRpc("setDisabledProviders", {
      disabledProviders: ["acp-custom-agent"],
    });

    const state = (await harness.behavior.callRpc("getState", null)) as PluginStateResponse;
    expect(state.defaults.defaultRecallBanks).toEqual(["cloud/personal"]);
    expect(state.defaults.defaultRetainBanks).toEqual(["cloud/personal"]);
    expect(state.servers).toHaveLength(2);
    expect(state.banks).toHaveLength(4);

    // Provider gating: Pi gets tools + skill; excluded provider skipped; disabled thread excluded
    const piCfg = await harness.behavior.resolveAgentConfiguration(makeConfigContext("pi"));
    expect(piCfg.tools.map((t) => t.name)).toEqual([...HINDSIGHT_TOOL_NAMES]);
    expect(piCfg.skills).toEqual([HINDSIGHT_SKILL_NAME]);

    const excludedProviderCfg = await harness.behavior.resolveAgentConfiguration(
      makeConfigContext("acp-custom-agent"),
    );
    expect(excludedProviderCfg.tools).toEqual([]);
    expect(excludedProviderCfg.skills).toEqual([]);

    const disabledThreadCfg = await harness.behavior.resolveAgentConfiguration(
      makeConfigContext("pi", { enabled: false }),
    );
    expect(disabledThreadCfg.tools).toEqual([]);

    // 4. Cross-server directional thread overrides:
    // Recall from BOTH Cloud/personal and Local/private, retain ONLY to Local/private
    const updatedThread = (await harness.behavior.callRpc("updateThreadOverrides", {
      threadId: "thr_1",
      patch: {
        autoRetain: false,
        recallBanks: ["cloud/personal", "local/private"],
        retainBanks: ["local/private"],
      },
    })) as ThreadConfigResponse;
    expect(updatedThread.resolved.recallBanks).toEqual(["cloud/personal", "local/private"]);
    expect(updatedThread.resolved.retainBanks).toEqual(["local/private"]);

    // Recall hits BOTH servers with each server's own API key + Settings budget
    await harness.behavior.setSettings({ recallBudget: "high", reflectBudget: "low" });
    const recallText = await harness.behavior.callAgentTool(
      "hindsight_recall",
      { query: "network setup" },
      { threadId: "thr_1", projectId: "proj_1" },
    );
    expect(recallText).toContain("[CLOUD] Remembered from personal: network setup");
    expect(recallText).toContain("[LOCAL] Remembered from private: network setup");
    expect(recallText).toContain("bank: Cloud/personal");
    expect(recallText).toContain("bank: Local/private");
    expect(
      callsLog.some(
        (c) =>
          c.op === "recall" &&
          c.apiUrl === "https://api.hindsight-cloud.test" &&
          c.apiKey === "cloud-secret-token" &&
          c.bankId === "personal" &&
          c.arg === "network setup|high",
      ),
    ).toBe(true);
    expect(
      callsLog.some(
        (c) =>
          c.op === "recall" &&
          c.apiUrl === "http://hindsight-local.test:8888" &&
          c.apiKey === "local-secret-token" &&
          c.bankId === "private" &&
          c.arg === "network setup|high",
      ),
    ).toBe(true);

    // Explicit bank disambiguation:
    // - `local/personal` routes strictly to Local's `personal` bank
    // - bare `private` uniquely resolves to Local's `private` bank even though Cloud is default
    const localPersonalReflect = await harness.behavior.callAgentTool(
      "hindsight_reflect",
      { query: "status", bank: "local/personal" },
      { threadId: "thr_1", projectId: "proj_1" },
    );
    expect(localPersonalReflect).toContain("[LOCAL] Reflected on personal: status");
    expect(
      callsLog.some(
        (c) =>
          c.op === "reflect" &&
          c.apiUrl === "http://hindsight-local.test:8888" &&
          c.bankId === "personal" &&
          c.arg === "status|low",
      ),
    ).toBe(true);

    const bareUniqueRecall = await harness.behavior.callAgentTool(
      "hindsight_recall",
      { query: "private note", bank: "private" },
      { threadId: "thr_1", projectId: "proj_1" },
    );
    expect(bareUniqueRecall).toContain("[LOCAL] Remembered from private: private note");

    // Retain writes strictly to Local/private (NOT Cloud)
    const retainText = await harness.behavior.callAgentTool(
      "hindsight_retain",
      { content: "Local private decision", context: "note" },
      { threadId: "thr_1", projectId: "proj_1" },
    );
    expect(retainText).toContain("Local/private");
    expect(
      callsLog.some(
        (c) =>
          c.op === "retain" &&
          c.apiUrl === "http://hindsight-local.test:8888" &&
          c.bankId === "private",
      ),
    ).toBe(true);
    expect(
      callsLog.some(
        (c) => c.op === "retain" && c.apiUrl === "https://api.hindsight-cloud.test",
      ),
    ).toBe(false);

    // 5. Privacy guardrail in `@` mentions:
    // When bankScope === "all", Private server (`local`) is skipped automatically,
    // while explicit `bank:local/private` still works on demand.
    const mentionProvider = harness.inspection.registrations.mentionProviders.find(
      (p) => p.id === "hindsight",
    );
    expect(mentionProvider).toBeDefined();

    await harness.behavior.callRpc("setMentionConfig", {
      enabledSources: ["pages"],
      bankScope: { kind: "all" },
    });

    const allScopeHits = await mentionProvider!.search({
      trigger: "@",
      query: "arch",
      projectId: "proj_1",
      threadId: "thr_1",
      experimental_signal: new AbortController().signal,
    });
    expect(allScopeHits.length).toBeGreaterThan(0);
    expect(allScopeHits.every((hit) => hit.title.startsWith("CLOUD"))).toBe(true);

    const explicitPrivateHits = await mentionProvider!.search({
      trigger: "@",
      query: "bank:local/private page:arch",
      projectId: "proj_1",
      threadId: "thr_1",
      experimental_signal: new AbortController().signal,
    });
    expect(explicitPrivateHits).toHaveLength(1);
    expect(explicitPrivateHits[0]?.title).toBe("LOCAL Architecture Plan");
    const resolvedPrivatePage = await mentionProvider!.resolve(explicitPrivateHits[0]!.id);
    expect(resolvedPrivatePage.context).toContain("Full page markdown from LOCAL/private");

    // 6. New Thread composer staging with multi-server bank ref
    const staged = (await harness.behavior.callRpc("updateNewThreadOverrides", {
      projectId: "proj_1",
      patch: { enabled: false, recallBanks: ["local/private"] },
    })) as NewThreadConfigResponse;
    expect(staged.resolved.enabled).toBe(false);
    expect(staged.resolved.recallBanks).toEqual(["local/private"]);

    const newThreadTurn1Cfg = await harness.behavior.resolveAgentConfiguration({
      ...makeConfigContext("pi"),
      thread: { id: "thr_new_1", title: "New", parentThreadId: null, sourceThreadId: null },
    });
    expect(newThreadTurn1Cfg.tools).toEqual([]);

    await harness.behavior.emitThreadEvent("thread.created", {
      thread: {
        id: "thr_new_1",
        projectId: "proj_1",
        title: "New",
      } as Parameters<typeof harness.behavior.emitThreadEvent<"thread.created">>[1]["thread"],
    });
    expect(metadataByThread.get("thr_new_1")).toEqual({
      enabled: false,
      recallBanks: ["local/private"],
    });

    // 7. Per-server disabled banks: disabling `local/private` hides it from composer
    // pickers, prunes it from defaults & custom mention banks, and survives re-fetch.
    await harness.behavior.callRpc("setDefaultBanks", {
      recallBanks: ["cloud/personal", "local/private"],
      retainBanks: ["local/private"],
    });
    await harness.behavior.callRpc("setMentionConfig", {
      enabledSources: ["pages"],
      bankScope: { kind: "custom", banks: ["cloud/personal", "local/private"] },
    });

    const afterDisable = (await harness.behavior.callRpc("setBankEnabled", {
      serverId: "local",
      bankId: "private",
      enabled: false,
    })) as {
      banks: HindsightBank[];
      defaults: GlobalDefaults;
      mentions: { bankScope: { kind: "custom"; banks: string[] } | { kind: "thread" | "all" } };
    };
    expect(afterDisable.banks.find((b) => b.bankRef === "local/private")?.disabled).toBe(true);
    expect(afterDisable.defaults.defaultRecallBanks).toEqual(["cloud/personal"]);
    expect(afterDisable.defaults.defaultRetainBanks).toEqual([]);
    expect(afterDisable.mentions.bankScope).toEqual({
      kind: "custom",
      banks: ["cloud/personal"],
    });

    // Composer configs exclude disabled banks completely
    const threadWhileDisabled = (await harness.behavior.callRpc("getThreadConfig", {
      threadId: "thr_1",
    })) as ThreadConfigResponse;
    expect(threadWhileDisabled.banks.some((b) => b.bankRef === "local/private")).toBe(false);

    const newThreadWhileDisabled = (await harness.behavior.callRpc("getNewThreadConfig", {
      projectId: "proj_1",
    })) as NewThreadConfigResponse;
    expect(newThreadWhileDisabled.banks.some((b) => b.bankRef === "local/private")).toBe(false);

    // Re-fetching banks from the server preserves disabled status
    await harness.behavior.callRpc("fetchBanks", { serverId: "local" });
    const stateAfterRefetch = (await harness.behavior.callRpc(
      "getState",
      null,
    )) as PluginStateResponse;
    expect(stateAfterRefetch.banks.find((b) => b.bankRef === "local/private")?.disabled).toBe(true);

    // Re-enabling makes it visible again
    const afterReenable = (await harness.behavior.callRpc("setBankEnabled", {
      serverId: "local",
      bankId: "private",
      enabled: true,
    })) as { banks: HindsightBank[] };
    expect(afterReenable.banks.find((b) => b.bankRef === "local/private")?.disabled).toBe(false);

    // 8. Server update (clear API key) and delete (prunes banks & default refs, promotes next default)
    await harness.behavior.callRpc("setDefaultBanks", {
      recallBanks: ["cloud/personal", "local/private"],
      retainBanks: ["local/private"],
    });
    // Also verify buildAddServerInput/buildUpdateServerInput omit empty optional keys
    const noKeyAddPayload = buildAddServerInput({
      name: "No Key",
      apiUrl: "http://localhost:8888",
      apiKey: "",
      isDefault: false,
      isPrivate: false,
    });
    expect("apiKey" in noKeyAddPayload).toBe(false);
    expect("isDefault" in noKeyAddPayload).toBe(false);

    const clearedKeyPayload = buildUpdateServerInput("local", {
      name: "Local",
      apiUrl: "http://hindsight-local.test:8888",
      apiKey: "",
      clearApiKey: true,
      isDefault: false,
      isPrivate: true,
    });
    expect("apiKey" in clearedKeyPayload).toBe(false);
    const clearedKey = (await harness.behavior.callRpc(
      "updateServer",
      clearedKeyPayload,
    )) as { server: HindsightServerSummary };
    expect(clearedKey.server.hasApiKey).toBe(false);

    const afterDelete = (await harness.behavior.callRpc("deleteServer", {
      id: "local",
    })) as {
      servers: HindsightServerSummary[];
      banks: HindsightBank[];
      defaults: GlobalDefaults;
    };
    expect(afterDelete.servers.map((s) => s.id)).toEqual(["cloud"]);
    expect(afterDelete.banks.map((b) => b.bankRef)).toEqual(["cloud/notes", "cloud/personal"]);
    expect(afterDelete.defaults.defaultRecallBanks).toEqual(["cloud/personal"]);
    expect(afterDelete.defaults.defaultRetainBanks).toEqual([]);

    // 9. Single-bank-scoped URL (where /health 404s and /v1/default/banks 403s):
    // auto-extracts base URL + pinnedBankId, inspects the bank directly, and routes tools cleanly.
    const scopedAdd = (await harness.behavior.callRpc(
      "addServer",
      buildAddServerInput({
        name: "Scoped Team",
        apiUrl: "https://scoped.hindsight.test/v1/default/banks/team-alpha/",
        apiKey: "team-token",
        isDefault: false,
        isPrivate: false,
      }),
    )) as {
      server: HindsightServerSummary;
      banks: HindsightBank[];
      fetchOk: boolean;
    };
    expect(scopedAdd.fetchOk).toBe(true);
    expect(scopedAdd.server.apiUrl).toBe("https://scoped.hindsight.test");
    expect(scopedAdd.server.pinnedBankId).toBe("team-alpha");
    expect(scopedAdd.server.connection.status).toBe("connected");
    if (scopedAdd.server.connection.status === "connected") {
      expect(scopedAdd.server.connection.latencyMs).toBe(19);
    }
    expect(scopedAdd.banks.some((b) => b.bankRef === "scoped-team/team-alpha")).toBe(true);

    const scopedRecall = await harness.behavior.callAgentTool(
      "hindsight_recall",
      { query: "roadmap", bank: "scoped-team/team-alpha" },
      { threadId: "thr_1", projectId: "proj_1" },
    );
    expect(scopedRecall).toContain("[SCOPED] Remembered from team-alpha: roadmap");

    // Resetting thread overrides works cleanly
    const resetThread = (await harness.behavior.callRpc("resetThreadOverrides", {
      threadId: "thr_1",
    })) as ThreadConfigResponse;
    expect(resetThread.resolved.hasAnyOverride).toBe(false);
    expect(resetThread.resolved.recallBanks).toEqual(["cloud/personal"]);

    await harness.lifecycle.dispose();
  });

  it("runs Phase 3 auto-recall, sliding dedupe, auto-reflect, pre-warm, and fail-open hooks with recall_log", async () => {
    const metadataByThread = new Map<string, Record<string, JsonValue>>();
    const queuedUpdates: Array<{
      threadId: string;
      queuedMessageId: string;
      input: unknown[];
    }> = [];
    let failRecall = false;
    let recallCallCount = 0;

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
          get: async ({ threadId }) =>
            ({
              id: threadId,
              projectId: "proj_1",
              providerId: "pi",
            }) as never,
          getPluginMetadata: async ({ threadId }) => metadataByThread.get(threadId) ?? {},
          updatePluginMetadata: async ({ threadId, set, remove }) => {
            const next: Record<string, JsonValue> = {
              ...(metadataByThread.get(threadId) ?? {}),
            };
            for (const key of remove ?? []) delete next[key];
            if (set) Object.assign(next, set);
            metadataByThread.set(threadId, next);
            return next;
          },
          queuedMessages: {
            update: async (args) => {
              queuedUpdates.push({
                threadId: args.threadId,
                queuedMessageId: args.queuedMessageId,
                input: [...(args.input ?? [])],
              });
              return {} as never;
            },
          },
        },
      },
    });

    const fakeCalls: FakeCallRecord[] = [];
    const plugin = createHindsightPlugin({
      createClient: ({ apiUrl, apiKey }) => {
        const base = makeFakeClient(
          apiUrl,
          apiKey,
          [
            {
              bankId: "personal",
              name: "Personal",
              mission: null,
              factCount: 100,
              displayAlias: null,
              updatedAt: null,
              lastWriteAt: null,
            },
          ],
          fakeCalls,
        );
        return {
          ...base,
          recall: async (bankId, opts) => {
            recallCallCount += 1;
            if (failRecall) throw new Error("Hindsight server unreachable");
            return [
              {
                id: "mem-stable-1",
                text: `Fact from ${bankId}: user runs Linux workstation`,
                type: "world",
                context: null,
                occurredStart: "2026-12-12T00:00:00Z",
                occurredEnd: null,
                mentionedAt: "2026-12-12T00:00:00Z",
                tags: ["agent:pi", "machine:workstation"],
                score: 0.92,
                metadata: {},
              },
              {
                id: `mem-turn-${recallCallCount}`,
                text: `Turn-specific fact for "${opts.query.slice(0, 24)}"`,
                type: "world",
                context: null,
                occurredStart: null,
                occurredEnd: null,
                mentionedAt: "2026-12-13T00:00:00Z",
                tags: [],
                score: 0.81,
                metadata: {},
              },
            ];
          },
        };
      },
    });

    await plugin(bb);

    // Add server & pick default Recall bank
    await harness.behavior.callRpc(
      "addServer",
      buildAddServerInput({
        name: "Cloud",
        apiUrl: "https://api.hindsight-cloud.test",
        apiKey: "cloud-key",
        isDefault: true,
        isPrivate: false,
      }),
    );
    await harness.behavior.callRpc("setDefaultBanks", {
      recallBanks: ["cloud/personal"],
      retainBanks: ["cloud/personal"],
    });

    // Verify setAutoRecallConfig persists (sync recall mode for deterministic turn tests)
    await harness.behavior.callRpc("setAutoRecallConfig", {
      schedule: {
        kind: "every-turn",
        firstTurn: { mode: "inherit" },
        subsequentTurns: { strategy: "sync-recall" },
      },
      applyFirstTurnWaitToChildThreads: true,
      budget: "low",
      recallTypes: ["observation"],
      maxTokens: 2048,
      maxInjectedChars: 6000,
      minScore: 0.5,
      dedupeWindowTurns: 5,
      excludeCurrentThread: true,
      timeoutMs: 30000,
    });

    const dispatchHook = harness.inspection.registrations.hooks["message.dispatch"];
    expect(dispatchHook).not.toBeNull();

    const makeDispatchCtx = (
      text: string,
      opts?: {
        queuedIds?: string[];
        extraBlocks?: Array<{ type: "text"; text: string; visibility?: "agent-only" }>;
        providerId?: string;
        initiator?: "user" | "system";
        attempt?: "start-turn" | "join-turn";
      },
    ) =>
      ({
        thread: { id: "thr_auto", projectId: "proj_1", providerId: opts?.providerId ?? "pi" },
        project: { id: "proj_1" },
        environment: null,
        host: null,
        environmentIntent: null,
        input: {
          blocks: [{ type: "text", text }, ...(opts?.extraBlocks ?? [])],
          text,
        },
        requestedExecution: {
          providerId: opts?.providerId ?? "pi",
          model: "test-model",
          reasoningLevel: "medium",
          serviceTier: "default",
          permissionMode: "auto",
        },
        executionSources: {
          providerId: null,
          model: null,
          reasoningLevel: null,
          serviceTier: null,
          permissionMode: null,
        },
        attempt: opts?.attempt ?? "start-turn",
        initiator: opts?.initiator ?? "user",
        senderThreadId: null,
        queuedMessages: (opts?.queuedIds ?? []).map((id) => ({ id })),
        experimental_submission: null,
        origin: "app",
        originPluginId: null,
        parentThreadId: null,
      }) as never;

    // System messages & join-turn steers proceed immediately without waiting
    expect(
      await dispatchHook!(makeDispatchCtx("System notice", { initiator: "system" })),
    ).toEqual({ action: "proceed" });
    expect(
      await dispatchHook!(makeDispatchCtx("Mid-turn steer", { attempt: "join-turn" })),
    ).toEqual({ action: "proceed" });

    // Turn 1: eligible user prompt is held briefly with `wait`
    const waitDecision = await dispatchHook!(
      makeDispatchCtx("Check my Linux workstation Docker setup"),
    );
    expect(waitDecision).toEqual({
      action: "wait",
      reason: "Recalling Hindsight memory…",
    });

    // BB fires `message.queued` for our plugin wait → injects agent-only block + rechecks
    const recheckBefore = harness.inspection.recheckCount;
    await harness.behavior.emitThreadEvent("message.queued", {
      entry: {
        id: "qm_1",
        threadId: "thr_auto",
        content: [{ type: "text", text: "Check my Linux workstation Docker setup", mentions: [] }],
        groupWithNext: false,
        updatedAt: 1000,
        waitingOn: { kind: "plugin", pluginId: "hindsight", reason: "Recalling Hindsight memory…" },
      } as never,
    });
    expect(harness.inspection.recheckCount).toBe(recheckBefore + 1);
    expect(queuedUpdates).toHaveLength(1);
    const turn1Blocks = queuedUpdates[0]!.input as Array<{
      type: string;
      text?: string;
      visibility?: string;
    }>;
    expect(turn1Blocks).toHaveLength(2);
    expect(turn1Blocks[1]!.visibility).toBe("agent-only");
    expect(turn1Blocks[1]!.text).toContain("<hindsight-memory");
    expect(turn1Blocks[1]!.text).toContain("via pi@workstation");

    // Re-evaluating message.dispatch for qm_1 now proceeds immediately (no infinite wait!)
    expect(
      await dispatchHook!(
        makeDispatchCtx("Check my Linux workstation Docker setup", { queuedIds: ["qm_1"] }),
      ),
    ).toEqual({ action: "proceed" });

    // Turn 2: sliding-window dedupe skips `mem-stable-1` already injected on Turn 1!
    await harness.behavior.emitThreadEvent("message.queued", {
      entry: {
        id: "qm_2",
        threadId: "thr_auto",
        content: [{ type: "text", text: "Now inspect the Traefik labels", mentions: [] }],
        groupWithNext: false,
        updatedAt: 2000,
        waitingOn: { kind: "plugin", pluginId: "hindsight", reason: "Recalling Hindsight memory…" },
      } as never,
    });
    expect(queuedUpdates).toHaveLength(2);
    const turn2Injected = (queuedUpdates[1]!.input[1] as { text: string }).text;
    expect(turn2Injected).not.toContain("user runs Linux workstation");
    expect(turn2Injected).toContain("Turn-specific fact");

    // Turn 3: fail-open when Hindsight errors (still calls recheck() and logs error!)
    failRecall = true;
    const recheckBeforeFail = harness.inspection.recheckCount;
    await harness.behavior.emitThreadEvent("message.queued", {
      entry: {
        id: "qm_3",
        threadId: "thr_auto",
        content: [{ type: "text", text: "What happened to Hindsight?", mentions: [] }],
        groupWithNext: false,
        updatedAt: 3000,
        waitingOn: { kind: "plugin", pluginId: "hindsight", reason: "Recalling Hindsight memory…" },
      } as never,
    });
    expect(harness.inspection.recheckCount).toBe(recheckBeforeFail + 1);
    expect(queuedUpdates).toHaveLength(2); // Nothing appended on error
    expect(
      await dispatchHook!(
        makeDispatchCtx("What happened to Hindsight?", { queuedIds: ["qm_3"] }),
      ),
    ).toEqual({ action: "proceed" });
    failRecall = false;

    // Recall log RPC returns all 3 entries (newest first) with exact dedupe & error counts
    const logRes = (await harness.behavior.callRpc("getThreadRecallLog", {
      threadId: "thr_auto",
    })) as {
      entries: Array<{
        queuedMessageId: string | null;
        status: string;
        injectedCount: number;
        dedupedCount: number;
        error: string | null;
      }>;
    };
    expect(logRes.entries).toHaveLength(3);
    expect(logRes.entries[0]!.queuedMessageId).toBe("qm_3");
    expect(logRes.entries[0]!.status).toBe("error");
    expect(logRes.entries[1]!.queuedMessageId).toBe("qm_2");
    expect(logRes.entries[1]!.dedupedCount).toBe(1);
    expect(logRes.entries[2]!.queuedMessageId).toBe("qm_1");
    expect(logRes.entries[2]!.injectedCount).toBe(2);

    // Pre-warmed (Async Background) mode: thread.idle warms memory, next turn consumes cache without a new recall call
    await harness.behavior.callRpc("setAutoRecallConfig", {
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
    });
    const callsBeforeIdle = recallCallCount;
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: { id: "thr_auto", projectId: "proj_1", providerId: "pi" } as never,
      lastAssistantText: "Traefik labels look healthy across all routes.",
    });
    // Background warm fires immediately and resolves on the microtask queue
    await new Promise((r) => setTimeout(r, 25));
    expect(recallCallCount).toBe(callsBeforeIdle + 1);

    const callsBeforeTurn4 = recallCallCount;
    await harness.behavior.emitThreadEvent("message.queued", {
      entry: {
        id: "qm_4",
        threadId: "thr_auto",
        content: [{ type: "text", text: "Great, next check Beszel", mentions: [] }],
        groupWithNext: false,
        updatedAt: 4000,
        waitingOn: { kind: "plugin", pluginId: "hindsight", reason: "Attaching pre-warmed Hindsight memory…" },
      } as never,
    });
    expect(recallCallCount).toBe(callsBeforeTurn4); // Zero network recall on Turn 4 — used pre-warm cache!
    expect(queuedUpdates).toHaveLength(3);

    // Clear recall log RPC clears history (3 sync turns + 1 prewarm updated in place to injected = 4)
    const cleared = (await harness.behavior.callRpc("clearThreadRecallLog", {
      threadId: "thr_auto",
    })) as { cleared: number };
    expect(cleared.cleared).toBe(4);

    // Slow-bank Async Background test: Turn 1 releases at joinTimeoutMs
    // WITHOUT aborting the slow HTTP call; background finishes into cache and Turn 2 attaches instantly!
    const slowGate: { release: () => void } = { release: () => {} };
    const slowBase = createFakePluginHost({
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
          get: async ({ threadId }) =>
            ({ id: threadId, projectId: "proj_1", providerId: "pi" }) as never,
          getPluginMetadata: async () => ({}),
          queuedMessages: {
            update: async (args) => {
              queuedUpdates.push({
                threadId: args.threadId,
                queuedMessageId: args.queuedMessageId,
                input: [...(args.input ?? [])],
              });
              return {} as never;
            },
          },
        },
      },
    });
    let slowRecallCount = 0;
    const slowPlugin = createHindsightPlugin({
      createClient: ({ apiUrl, apiKey }) => ({
        ...makeFakeClient(
          apiUrl,
          apiKey,
          [
            {
              bankId: "personal",
              name: "Personal",
              mission: null,
              factCount: 13000,
              displayAlias: null,
              updatedAt: null,
              lastWriteAt: null,
            },
          ],
          [],
        ),
        recall: async () => {
          slowRecallCount += 1;
          await new Promise<void>((resolve) => {
            slowGate.release = resolve;
          });
          return [
            {
              id: "slow-mem-1",
              text: "Project uses PostgreSQL 17 with pooled connections.",
              type: "observation",
              context: null,
              occurredStart: "2026-12-12T00:00:00Z",
              occurredEnd: null,
              mentionedAt: "2026-12-12T00:00:00Z",
              tags: [],
              score: 0.94,
              metadata: {},
            },
          ];
        },
      }),
    });
    await slowPlugin(slowBase.bb);
    await slowBase.harness.behavior.callRpc(
      "addServer",
      buildAddServerInput({
        name: "Slow Cloud",
        apiUrl: "https://api.slow-cloud.test",
        apiKey: "key",
        isDefault: true,
        isPrivate: false,
      }),
    );
    await slowBase.harness.behavior.callRpc("setDefaultBanks", {
      recallBanks: ["slow-cloud/personal"],
      retainBanks: ["slow-cloud/personal"],
    });
    await slowBase.harness.behavior.callRpc("setAutoRecallConfig", {
      schedule: {
        kind: "every-turn",
        firstTurn: { mode: "inherit" },
        subsequentTurns: {
          strategy: "prewarmed",
          joinTimeoutMs: 25,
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
    });

    const updatesBeforeSlow = queuedUpdates.length;
    await slowBase.harness.behavior.emitThreadEvent("message.queued", {
      entry: {
        id: "qm_slow_1",
        threadId: "thr_slow",
        content: [{ type: "text", text: "Check database pool settings", mentions: [] }],
        groupWithNext: false,
        updatedAt: 5000,
        waitingOn: { kind: "plugin", pluginId: "hindsight", reason: "Recalling Hindsight memory…" },
      } as never,
    });
    // Turn 1 released after ~25ms join cap without blocking or aborting — ONE warming row created
    expect(slowRecallCount).toBe(1);
    expect(queuedUpdates.length).toBe(updatesBeforeSlow);
    const midWarmLog = (await slowBase.harness.behavior.callRpc("getThreadRecallLog", {
      threadId: "thr_slow",
    })) as { entries: Array<{ id: number; status: string }> };
    expect(midWarmLog.entries).toHaveLength(1);
    expect(midWarmLog.entries[0]!.status).toBe("warming");
    const trackedLogId = midWarmLog.entries[0]!.id;

    // Now the slow 15s Hindsight call finishes in the background -> SAME row updates in place to "prewarmed"!
    slowGate.release();
    await new Promise((r) => setTimeout(r, 25));
    const readyLog = (await slowBase.harness.behavior.callRpc("getThreadRecallLog", {
      threadId: "thr_slow",
    })) as { entries: Array<{ id: number; status: string; warmLatencyMs: number | null }> };
    expect(readyLog.entries).toHaveLength(1);
    expect(readyLog.entries[0]!.id).toBe(trackedLogId);
    expect(readyLog.entries[0]!.status).toBe("prewarmed");
    expect(readyLog.entries[0]!.warmLatencyMs).not.toBeNull();

    // Turn 2 attaches the pre-warmed memory immediately with ZERO new HTTP recall -> SAME row updates to "injected"!
    await slowBase.harness.behavior.emitThreadEvent("message.queued", {
      entry: {
        id: "qm_slow_2",
        threadId: "thr_slow",
        content: [{ type: "text", text: "Also check connection timeout", mentions: [] }],
        groupWithNext: false,
        updatedAt: 6000,
        waitingOn: { kind: "plugin", pluginId: "hindsight", reason: "Attaching pre-warmed Hindsight memory…" },
      } as never,
    });
    expect(slowRecallCount).toBe(1);
    expect(queuedUpdates.length).toBe(updatesBeforeSlow + 1);
    expect((queuedUpdates[queuedUpdates.length - 1]!.input[1] as { text: string }).text).toContain(
      "Project uses PostgreSQL 17",
    );

    const slowLog = (await slowBase.harness.behavior.callRpc("getThreadRecallLog", {
      threadId: "thr_slow",
    })) as { entries: Array<{ id: number; status: string; warmLatencyMs: number | null; injectedAt: string | null }> };
    expect(slowLog.entries).toHaveLength(1);
    expect(slowLog.entries[0]!.id).toBe(trackedLogId);
    expect(slowLog.entries[0]!.status).toBe("injected");
    expect(slowLog.entries[0]!.warmLatencyMs).not.toBeNull();
    expect(slowLog.entries[0]!.injectedAt).not.toBeNull();

    await slowBase.harness.lifecycle.dispose();
    await harness.lifecycle.dispose();
  });

  it("supports one-shot 'Recall this turn' when Auto-Recall is off and excludes source thread on forks", async () => {
    const capturedTagGroups: Array<unknown> = [];
    const queuedUpdates: Array<{ threadId: string; queuedMessageId: string; input: unknown[] }> = [];

    const { bb, harness } = createFakePluginHost({
      pluginId: "hindsight",
      agentSkillIds: [HINDSIGHT_SKILL_NAME],
      experimental_declaredIconNames: ["recall", "reflect"],
      settings: {
        autoRecall: false,
        autoRetain: false,
        recallBudget: "mid",
        reflectBudget: "mid",
        timeoutMs: 10000,
      },
      sdk: {
        threads: {
          get: async ({ threadId }) =>
            ({
              id: threadId,
              projectId: "proj_1",
              providerId: "pi",
              originKind: "fork",
              sourceThreadId: "thr_parent_src",
            }) as never,
          getPluginMetadata: async () => ({}),
          queuedMessages: {
            update: async (args) => {
              queuedUpdates.push({
                threadId: args.threadId,
                queuedMessageId: args.queuedMessageId,
                input: [...(args.input ?? [])],
              });
              return {} as never;
            },
          },
        },
      },
    });

    const plugin = createHindsightPlugin({
      createClient: ({ apiUrl, apiKey }) => ({
        ...makeFakeClient(
          apiUrl,
          apiKey,
          [
            {
              bankId: "personal",
              name: "Personal",
              mission: null,
              factCount: 100,
              displayAlias: null,
              updatedAt: null,
              lastWriteAt: null,
            },
          ],
          [],
        ),
        recall: async (_bankId, opts) => {
          capturedTagGroups.push(opts.tagGroups);
          return [
            {
              id: "oneshot-1",
              text: "User prefers dark mode and compact settings.",
              type: "observation",
              context: null,
              occurredStart: "2026-12-13T00:00:00Z",
              occurredEnd: null,
              mentionedAt: "2026-12-13T00:00:00Z",
              tags: [],
              score: 0.91,
              metadata: {},
            },
          ];
        },
      }),
    });
    await plugin(bb);
    await harness.behavior.callRpc("addServer", {
      name: "Cloud",
      apiUrl: "https://api.cloud.test",
      isDefault: true,
      isPrivate: false,
    });
    await harness.behavior.callRpc("setDefaultBanks", {
      recallBanks: ["cloud/personal"],
      retainBanks: ["cloud/personal"],
    });

    const makeForkCtx = (text: string) =>
      ({
        thread: {
          id: "thr_fork_1",
          projectId: "proj_1",
          providerId: "pi",
          originKind: "fork",
          sourceThreadId: "thr_parent_src",
        },
        input: { blocks: [{ type: "text", text }], text },
        requestedExecution: {
          providerId: "pi",
          model: "m",
          reasoningLevel: "medium",
          serviceTier: "default",
          permissionMode: "auto",
        },
        executionSources: {
          providerId: null,
          model: null,
          reasoningLevel: null,
          serviceTier: null,
          permissionMode: null,
        },
        attempt: "start-turn",
        initiator: "user",
        senderThreadId: null,
        queuedMessages: [],
        experimental_submission: null,
        origin: "app",
        originPluginId: null,
        parentThreadId: "thr_parent_src",
      }) as never;

    const dispatchHook = harness.inspection.registrations.hooks["message.dispatch"];
    expect(dispatchHook).not.toBeNull();

    // Auto-recall is OFF globally -> proceeds without waiting
    expect(
      await dispatchHook!(makeForkCtx("Check my preferences")),
    ).toEqual({ action: "proceed" });

    // Arm one-shot "Recall this turn" via composer RPC
    const armed = (await harness.behavior.callRpc("setThreadRecallNextTurn", {
      threadId: "thr_fork_1",
      enabled: true,
    })) as { recallNextTurn: boolean };
    expect(armed.recallNextTurn).toBe(true);

    const cfgBefore = (await harness.behavior.callRpc("getThreadConfig", {
      threadId: "thr_fork_1",
    })) as { recallNextTurn: boolean };
    expect(cfgBefore.recallNextTurn).toBe(true);

    // Next message waits for one-shot synchronous recall!
    const waitDecision = await dispatchHook!(makeForkCtx("Check my preferences"));
    expect(waitDecision).toMatchObject({ action: "wait" });

    // Queued handler consumes one-shot flag, recalls with BOTH fork + source thread excluded, injects memory
    await harness.behavior.emitThreadEvent("message.queued", {
      entry: {
        id: "qm_oneshot_1",
        threadId: "thr_fork_1",
        content: [{ type: "text", text: "Check my preferences", mentions: [] }],
        groupWithNext: false,
        updatedAt: 9000,
        waitingOn: { kind: "plugin", pluginId: "hindsight", reason: "Recalling Hindsight memory (this turn)…" },
      } as never,
    });

    expect(queuedUpdates).toHaveLength(1);
    expect((queuedUpdates[0]!.input[1] as { text: string }).text).toContain(
      "User prefers dark mode and compact settings.",
    );
    expect(capturedTagGroups[0]).toEqual([
      { not: { tags: ["thread:thr_fork_1", "thread:thr_parent_src"], match: "any_strict" } },
    ]);

    // Flag automatically disarmed after that turn -> subsequent turn proceeds immediately!
    const cfgAfter = (await harness.behavior.callRpc("getThreadConfig", {
      threadId: "thr_fork_1",
    })) as { recallNextTurn: boolean };
    expect(cfgAfter.recallNextTurn).toBe(false);
    expect(
      await dispatchHook!(makeForkCtx("Next normal message")),
    ).toEqual({ action: "proceed" });

    // New Thread composer staging: arming one-shot recall before a chat exists transfers
    // cleanly onto the newly created thread's first turn and clears the staged flag!
    await harness.behavior.callRpc("setNewThreadRecallNextTurn", {
      projectId: "proj_1",
      enabled: true,
    });
    const stagedNewCfg = (await harness.behavior.callRpc("getNewThreadConfig", {
      projectId: "proj_1",
    })) as { recallNextTurn: boolean };
    expect(stagedNewCfg.recallNextTurn).toBe(true);

    const newThreadDispatch = await dispatchHook!({
      ...(makeForkCtx("First message in brand-new chat") as Record<string, unknown>),
      thread: {
        id: "thr_brand_new_99",
        projectId: "proj_1",
        providerId: "pi",
      },
    } as never);
    expect(newThreadDispatch).toMatchObject({ action: "wait" });

    const newCfgAfterClaim = (await harness.behavior.callRpc("getNewThreadConfig", {
      projectId: "proj_1",
    })) as { recallNextTurn: boolean };
    expect(newCfgAfterClaim.recallNextTurn).toBe(false);

    await harness.lifecycle.dispose();
  });

  it("persists configurable server auto-refresh interval and supports manual-only (0) mode", async () => {
    const fakeCalls: FakeCallRecord[] = [];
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
    });

    const plugin = createHindsightPlugin({
      createClient: ({ apiUrl, apiKey }) =>
        makeFakeClient(apiUrl, apiKey, [], fakeCalls),
    });
    await plugin(bb);

    const initial = (await harness.behavior.callRpc("getState", null)) as PluginStateResponse;
    expect(initial.defaults.serverSyncIntervalMinutes).toBe(15);

    const updated = (await harness.behavior.callRpc("setServerSyncInterval", {
      intervalMinutes: 30,
    })) as { defaults: PluginStateResponse["defaults"] };
    expect(updated.defaults.serverSyncIntervalMinutes).toBe(30);

    const disabled = (await harness.behavior.callRpc("setServerSyncInterval", {
      intervalMinutes: 0,
    })) as { defaults: PluginStateResponse["defaults"] };
    expect(disabled.defaults.serverSyncIntervalMinutes).toBe(0);

    const reloaded = (await harness.behavior.callRpc("getState", null)) as PluginStateResponse;
    expect(reloaded.defaults.serverSyncIntervalMinutes).toBe(0);

    await harness.lifecycle.dispose();
  });

  it("optionally delivers slow background recall mid-turn via agent-only steer when active, and falls back to prewarmed when disabled or idle", async () => {
    const fakeCalls: FakeCallRecord[] = [];
    const steeredPayloads: Array<{
      threadId: string;
      mode: string;
      text: string;
      visibility?: string;
    }> = [];
    const queuedUpdates: Array<{ queuedMessageId: string; input: unknown[] }> = [];
    let threadStatus: "active" | "idle" = "active";
    let releaseRecall: (() => void) | null = null;

    const { bb, harness } = createFakePluginHost({
      pluginId: "hindsight",
      agentSkillIds: [HINDSIGHT_SKILL_NAME],
      experimental_declaredIconNames: ["recall", "reflect"],
      settings: {
        autoRecall: true,
        autoRetain: false,
        recallBudget: "mid",
        reflectBudget: "mid",
        timeoutMs: 10000,
      },
      sdk: {
        threads: {
          get: async ({ threadId }) =>
            ({
              id: threadId,
              projectId: "proj_1",
              providerId: "pi",
              status: threadStatus,
            }) as never,
          getPluginMetadata: async () => ({}),
          send: async (args) => {
            const firstBlock = args.input?.[0] as
              | { type?: string; text?: string; visibility?: string }
              | undefined;
            steeredPayloads.push({
              threadId: args.threadId,
              mode: args.mode,
              text: firstBlock?.text ?? "",
              visibility: firstBlock?.visibility,
            });
            return { ok: true, delivery: "sent", messageSequence: 10 } as never;
          },
          queuedMessages: {
            update: async (args) => {
              queuedUpdates.push({
                queuedMessageId: args.queuedMessageId,
                input: [...(args.input ?? [])],
              });
              return {} as never;
            },
          },
        },
      },
    });

    const plugin = createHindsightPlugin({
      createClient: ({ apiUrl, apiKey }) => {
        const base = makeFakeClient(
          apiUrl,
          apiKey,
          [
            {
              bankId: "personal",
              name: "Personal",
              displayAlias: null,
              mission: null,
              factCount: 5,
              updatedAt: null,
              lastWriteAt: null,
            },
          ],
          fakeCalls,
        );
        return {
          ...base,
          async recall(bankId, opts) {
            fakeCalls.push({ op: "recall", apiUrl, apiKey, bankId, arg: opts });
            await new Promise<void>((resolve) => {
              releaseRecall = resolve;
            });
            return [
              {
                id: "mem_mid_1",
                text: "Mid-turn steered fact about BB Hindsight",
                type: "observation",
                context: null,
                score: 0.91,
                mentionedAt: "2026-12-13T00:00:00Z",
                occurredStart: null,
                occurredEnd: null,
                tags: [],
              },
            ];
          },
        };
      },
    });
    await plugin(bb);

    await harness.behavior.callRpc("addServer", {
      name: "Local",
      apiUrl: "http://127.0.0.1:8888",
      isDefault: true,
      isPrivate: false,
    });
    await harness.behavior.callRpc("setDefaultBanks", {
      recallBanks: ["local/personal"],
      retainBanks: [],
    });

    // 1. lateDelivery = "mid-turn-steer" + active thread -> steers mid-turn and transitions warming -> steered
    await harness.behavior.callRpc("setAutoRecallConfig", {
      schedule: {
        kind: "every-turn",
        firstTurn: { mode: "inherit" },
        subsequentTurns: {
          strategy: "prewarmed",
          joinTimeoutMs: 25,
          lateDelivery: "mid-turn-steer",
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
      timeoutMs: 10000,
    });

    const emitQueued = async (id: string, threadId: string, prompt: string) => {
      await harness.behavior.emitThreadEvent("message.queued", {
        entry: {
          id,
          threadId,
          groupWithNext: false,
          updatedAt: 5000,
          waitingOn: { kind: "plugin", pluginId: "hindsight", reason: "Recalling Hindsight memory…" },
          content: [{ type: "text", text: prompt, mentions: [] }],
        } as never,
      });
    };

    await emitQueued("q_steer_1", "thr_steer_1", "Long turn waiting for background recall");
    expect(releaseRecall).not.toBeNull();
    releaseRecall!();
    releaseRecall = null;
    await new Promise((r) => setTimeout(r, 60));

    expect(steeredPayloads).toHaveLength(1);
    expect(steeredPayloads[0]).toMatchObject({
      threadId: "thr_steer_1",
      mode: "steer",
      visibility: "agent-only",
    });
    expect(steeredPayloads[0]!.text).toContain("Mid-turn steered fact about BB Hindsight");
    expect(steeredPayloads[0]!.text).toContain("NOT new user input");

    const steeredLogs = (await harness.behavior.callRpc("getThreadRecallLog", {
      threadId: "thr_steer_1",
      limit: 10,
    })) as { entries: Array<{ status: string; injectedAt: string | null }> };
    expect(steeredLogs.entries).toHaveLength(1);
    expect(steeredLogs.entries[0]!.status).toBe("steered");
    expect(steeredLogs.entries[0]!.injectedAt).not.toBeNull();

    // 2. lateDelivery = "next-turn" -> skips steer even when thread is active, leaves prewarmed
    await harness.behavior.callRpc("setAutoRecallConfig", {
      schedule: {
        kind: "every-turn",
        firstTurn: { mode: "inherit" },
        subsequentTurns: {
          strategy: "prewarmed",
          joinTimeoutMs: 50,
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
      timeoutMs: 10000,
    });

    threadStatus = "active";
    await emitQueued("q_steer_2", "thr_steer_2", "Turn with mid-turn steer disabled");
    expect(releaseRecall).not.toBeNull();
    releaseRecall!();
    releaseRecall = null;
    await new Promise((r) => setTimeout(r, 60));

    expect(steeredPayloads).toHaveLength(1); // still 1 — did NOT steer thr_steer_2!
    const prewarmedLogs = (await harness.behavior.callRpc("getThreadRecallLog", {
      threadId: "thr_steer_2",
      limit: 10,
    })) as { entries: Array<{ status: string; injectedAt: string | null }> };
    expect(prewarmedLogs.entries).toHaveLength(1);
    expect(prewarmedLogs.entries[0]!.status).toBe("prewarmed");
    expect(prewarmedLogs.entries[0]!.injectedAt).toBeNull();

    // 3. Queued follow-ups behind a busy turn:
    //    - `message.dispatch` while `thread.status === "active"` MUST return `proceed` without
    //      holding or marking completed (so BB parks on `thread-busy` and drains again when idle).
    //    - Two queued follow-ups (q_busy_1, q_busy_2) warm in isolated per-message slots WITHOUT
    //      steering the running turn or stealing each other's memories!
    await harness.behavior.callRpc("setAutoRecallConfig", {
      schedule: {
        kind: "every-turn",
        firstTurn: { mode: "inherit" },
        subsequentTurns: {
          strategy: "prewarmed",
          joinTimeoutMs: 25,
          lateDelivery: "mid-turn-steer",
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
      timeoutMs: 10000,
    });
    const recallCountBeforeQueued = fakeCalls.filter((c) => c.op === "recall").length;
    const updatesBeforeQueued = queuedUpdates.length;

    threadStatus = "active";
    const dispatchHook = harness.inspection.registrations.hooks["message.dispatch"]!;
    const activeDispatchDecision = await dispatchHook({
      initiator: "user",
      attempt: "start-turn",
      thread: { id: "thr_busy_q", projectId: "proj-1", providerId: "codex", status: "active" } as never,
      input: {
        text: "Queued follow-up one while turn 1 runs",
        blocks: [{ type: "text", text: "Queued follow-up one while turn 1 runs", mentions: [] }],
      },
      queuedMessages: [{ id: "q_busy_1" }] as never,
      requestedExecution: {} as never,
    } as never);
    expect(activeDispatchDecision).toEqual({ action: "proceed" });

    // BB parks q_busy_1 on thread-busy -> emits message.queued -> starts isolated qmsg:q_busy_1 warm.
    await harness.behavior.emitThreadEvent("message.queued", {
      entry: {
        id: "q_busy_1",
        threadId: "thr_busy_q",
        initiator: "user",
        groupWithNext: false,
        updatedAt: 7000,
        waitingOn: { kind: "thread-busy" },
        content: [{ type: "text", text: "Queued follow-up one while turn 1 runs", mentions: [] }],
      } as never,
    });
    expect(releaseRecall).not.toBeNull();
    releaseRecall!();
    releaseRecall = null;
    await new Promise((r) => setTimeout(r, 60));

    // User queues a SECOND follow-up q_busy_2 while turn 1 is STILL active -> MUST NOT steal q_busy_1!
    const activeDispatch2 = await dispatchHook({
      initiator: "user",
      attempt: "start-turn",
      thread: { id: "thr_busy_q", projectId: "proj-1", providerId: "codex", status: "active" } as never,
      input: {
        text: "Queued follow-up two while turn 1 runs",
        blocks: [{ type: "text", text: "Queued follow-up two while turn 1 runs", mentions: [] }],
      },
      queuedMessages: [{ id: "q_busy_2" }] as never,
      requestedExecution: {} as never,
    } as never);
    expect(activeDispatch2).toEqual({ action: "proceed" });

    await harness.behavior.emitThreadEvent("message.queued", {
      entry: {
        id: "q_busy_2",
        threadId: "thr_busy_q",
        initiator: "user",
        groupWithNext: false,
        updatedAt: 7100,
        waitingOn: { kind: "thread-busy" },
        content: [{ type: "text", text: "Queued follow-up two while turn 1 runs", mentions: [] }],
      } as never,
    });
    expect(releaseRecall).not.toBeNull();
    releaseRecall!();
    releaseRecall = null;
    await new Promise((r) => setTimeout(r, 60));

    // Neither queued warm may steer the running Turn 1 — BOTH remain cached (`prewarmed`)!
    expect(steeredPayloads).toHaveLength(1);
    const busyWarmLogs = (await harness.behavior.callRpc("getThreadRecallLog", {
      threadId: "thr_busy_q",
      limit: 10,
    })) as { entries: Array<{ id: number; status: string; queuedMessageId: string | null }> };
    expect(busyWarmLogs.entries).toHaveLength(2);
    expect(busyWarmLogs.entries.every((e) => e.status === "prewarmed")).toBe(true);

    // Turn 1 finishes -> thread is now idle -> q_busy_1 dispatches and attaches its OWN warm in 1ms!
    threadStatus = "idle";
    const idleDispatch1 = await dispatchHook({
      initiator: "user",
      attempt: "start-turn",
      thread: { id: "thr_busy_q", projectId: "proj-1", providerId: "codex", status: "idle" } as never,
      input: {
        text: "Queued follow-up one while turn 1 runs",
        blocks: [{ type: "text", text: "Queued follow-up one while turn 1 runs", mentions: [] }],
      },
      queuedMessages: [{ id: "q_busy_1" }] as never,
      requestedExecution: {} as never,
    } as never);
    expect(idleDispatch1).toEqual({
      action: "wait",
      reason: "Attaching pre-warmed Hindsight memory…",
    });
    await emitQueued("q_busy_1", "thr_busy_q", "Queued follow-up one while turn 1 runs");
    // Now q_busy_2 dispatches -> attaches its OWN warm in 1ms with ZERO extra HTTP recalls!
    await emitQueued("q_busy_2", "thr_busy_q", "Queued follow-up two while turn 1 runs");
    expect(fakeCalls.filter((c) => c.op === "recall").length).toBe(recallCountBeforeQueued + 2);
    expect(queuedUpdates).toHaveLength(updatesBeforeQueued + 2);
    expect(queuedUpdates[queuedUpdates.length - 2]!.queuedMessageId).toBe("q_busy_1");
    expect(queuedUpdates[queuedUpdates.length - 1]!.queuedMessageId).toBe("q_busy_2");
    const busyInjectedLogs = (await harness.behavior.callRpc("getThreadRecallLog", {
      threadId: "thr_busy_q",
      limit: 10,
    })) as { entries: Array<{ id: number; status: string; queuedMessageId: string | null }> };
    expect(busyInjectedLogs.entries).toHaveLength(2);
    expect(busyInjectedLogs.entries.every((e) => e.status === "injected")).toBe(true);

    // 4. Cancelling a queued message (`message.cancelled`) supersedes its pre-warmed memory cleanly.
    await harness.behavior.emitThreadEvent("message.queued", {
      entry: {
        id: "q_cancel_1",
        threadId: "thr_cancel_q",
        initiator: "user",
        groupWithNext: false,
        updatedAt: 8000,
        waitingOn: { kind: "busy" },
        content: [{ type: "text", text: "Draft I am about to cancel", mentions: [] }],
      } as never,
    });
    releaseRecall!();
    releaseRecall = null;
    await new Promise((r) => setTimeout(r, 60));
    await harness.behavior.emitThreadEvent("message.cancelled", {
      entry: {
        id: "q_cancel_1",
        threadId: "thr_cancel_q",
      } as never,
    });
    const cancelLogs = (await harness.behavior.callRpc("getThreadRecallLog", {
      threadId: "thr_cancel_q",
      limit: 10,
    })) as { entries: Array<{ status: string }> };
    expect(cancelLogs.entries).toHaveLength(1);
    expect(cancelLogs.entries[0]!.status).toBe("superseded");

    await harness.lifecycle.dispose();
  });

  it("persists queued-message prewarms across plugin reload, recovers live BB queue on startup, and detects queued edits", async () => {
    const fakeCalls: FakeCallRecord[] = [];
    const queuedUpdates: Array<{ queuedMessageId: string; input: unknown[] }> = [];
    let liveQueueEntries: Array<Record<string, unknown>> = [];
    let threadStatus: "active" | "idle" = "active";

    const plugin = createHindsightPlugin({
      createClient: ({ apiUrl, apiKey }) => {
        const base = makeFakeClient(
          apiUrl,
          apiKey,
          [
            {
              bankId: "personal",
              name: "Personal",
              displayAlias: null,
              mission: null,
              factCount: 5,
              updatedAt: null,
              lastWriteAt: null,
            },
          ],
          fakeCalls,
        );
        return {
          ...base,
          async recall(bankId, opts) {
            fakeCalls.push({ op: "recall", apiUrl, apiKey, bankId, arg: opts });
            return [
              {
                id: `mem_${fakeCalls.length}`,
                text: `Memory for query: ${opts.query}`,
                type: "observation",
                context: null,
                score: 0.88,
                mentionedAt: "2026-12-13T00:00:00Z",
                occurredStart: null,
                occurredEnd: null,
                tags: [],
              },
            ];
          },
        };
      },
    });

    const { bb, harness } = createFakePluginHost({
      pluginId: "hindsight",
      agentSkillIds: ["hindsight"],
      experimental_declaredIconNames: ["recall", "reflect"],
      settings: {
        autoRecall: true,
        autoRetain: false,
        recallBudget: "low",
        reflectBudget: "mid",
        timeoutMs: 10000,
      },
      sdk: {
        threads: {
          get: async ({ threadId }) =>
            ({
              id: threadId,
              projectId: "proj_1",
              providerId: "pi",
              status: threadStatus,
            }) as never,
          getPluginMetadata: async () => ({}),
          queue: {
            list: async () => liveQueueEntries as never,
          },
          queuedMessages: {
            update: async (args) => {
              queuedUpdates.push({
                queuedMessageId: args.queuedMessageId,
                input: [...(args.input ?? [])],
              });
              return {} as never;
            },
          },
        },
      },
    });
    await plugin(bb);

    await harness.behavior.callRpc("addServer", {
      name: "Cloud",
      apiUrl: "https://cloud.hindsight.test",
      apiKey: "cloud-key",
      timeoutMs: 10000,
      isDefault: true,
    });
    await harness.behavior.callRpc("setDefaultBanks", {
      recallBanks: ["cloud/personal"],
    });
    await harness.behavior.callRpc("setAutoRecallConfig", {
      schedule: {
        kind: "every-turn",
        firstTurn: { mode: "inherit" },
        subsequentTurns: {
          strategy: "prewarmed",
          joinTimeoutMs: 500,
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
      timeoutMs: 10000,
    });

    // 1. Queue `q_reload_1` behind a busy turn -> finishes warming into SQLite `recall_jobs`.
    await harness.behavior.emitThreadEvent("message.queued", {
      entry: {
        id: "q_reload_1",
        threadId: "thr_reload_1",
        initiator: "user",
        groupWithNext: false,
        updatedAt: 9000,
        waitingOn: { kind: "thread-busy" },
        content: [{ type: "text", text: "Queued message that must survive plugin reload", mentions: [] }],
      } as never,
    });
    await new Promise((r) => setTimeout(r, 40));
    const recallsAfterInitialWarm = fakeCalls.filter((c) => c.op === "recall").length;
    expect(recallsAfterInitialWarm).toBe(1);

    // 2. Edit detection (`content_hash`): re-queuing `q_edit_1` with updated text supersedes old warm!
    await harness.behavior.emitThreadEvent("message.queued", {
      entry: {
        id: "q_edit_1",
        threadId: "thr_edit_1",
        initiator: "user",
        groupWithNext: false,
        updatedAt: 9100,
        waitingOn: { kind: "thread-busy" },
        content: [{ type: "text", text: "Original queued draft about postgres", mentions: [] }],
      } as never,
    });
    await new Promise((r) => setTimeout(r, 40));
    await harness.behavior.emitThreadEvent("message.queued", {
      entry: {
        id: "q_edit_1",
        threadId: "thr_edit_1",
        initiator: "user",
        groupWithNext: false,
        updatedAt: 9200,
        waitingOn: { kind: "thread-busy" },
        content: [{ type: "text", text: "Edited queued draft about redis", mentions: [] }],
      } as never,
    });
    await new Promise((r) => setTimeout(r, 40));
    const editLogs = (await harness.behavior.callRpc("getThreadRecallLog", {
      threadId: "thr_edit_1",
      limit: 10,
    })) as { entries: Array<{ status: string; query: string }> };
    expect(editLogs.entries).toHaveLength(2);
    expect(editLogs.entries.some((e) => e.status === "superseded")).toBe(true);
    expect(editLogs.entries.some((e) => e.status === "prewarmed" && e.query.includes("redis"))).toBe(
      true,
    );

    // 3. Reload the plugin against the SAME persisted SQLite DB (all RAM Maps wiped)!
    const recallsBeforeReload = fakeCalls.filter((c) => c.op === "recall").length;
    const reloaded = await harness.lifecycle.reload((nextBb) => plugin(nextBb));

    // Thread becomes idle -> q_reload_1 dispatches and attaches its SQLite-persisted warm with ZERO new HTTP recall!
    threadStatus = "idle";
    const dispatchHook = reloaded.harness.inspection.registrations.hooks["message.dispatch"]!;
    const decision = await dispatchHook({
      initiator: "user",
      attempt: "start-turn",
      thread: { id: "thr_reload_1", projectId: "proj_1", providerId: "pi", status: "idle" } as never,
      input: {
        text: "Queued message that must survive plugin reload",
        blocks: [{ type: "text", text: "Queued message that must survive plugin reload", mentions: [] }],
      },
      queuedMessages: [{ id: "q_reload_1" }] as never,
      requestedExecution: {} as never,
    } as never);
    expect(decision).toEqual({
      action: "wait",
      reason: "Attaching pre-warmed Hindsight memory…",
    });

    await reloaded.harness.behavior.emitThreadEvent("message.queued", {
      entry: {
        id: "q_reload_1",
        threadId: "thr_reload_1",
        initiator: "user",
        groupWithNext: false,
        updatedAt: 9000,
        waitingOn: { kind: "plugin", pluginId: "hindsight", reason: "Attaching pre-warmed Hindsight memory…" },
        content: [{ type: "text", text: "Queued message that must survive plugin reload", mentions: [] }],
      } as never,
    });
    expect(fakeCalls.filter((c) => c.op === "recall").length).toBe(recallsBeforeReload);
    expect(queuedUpdates.some((u) => u.queuedMessageId === "q_reload_1")).toBe(true);

    // 4. Startup queue reconciliation via `bb.sdk.threads.queue.list()` in `recall-queue-worker`:
    //    recovers BOTH a stranded held row (`plugin: hindsight`) AND a waiting `thread-busy` row!
    liveQueueEntries = [
      {
        id: "q_boot_waiting",
        threadId: "thr_boot_1",
        initiator: "user",
        groupWithNext: false,
        updatedAt: 9500,
        waitingOn: { kind: "thread-busy" },
        content: [{ type: "text", text: "Waiting follow-up recovered on boot", mentions: [] }],
      },
      {
        id: "q_boot_held",
        threadId: "thr_boot_2",
        initiator: "user",
        groupWithNext: false,
        updatedAt: 9600,
        waitingOn: { kind: "plugin", pluginId: "hindsight", reason: "Recalling Hindsight memory…" },
        content: [{ type: "text", text: "Held message recovered on boot", mentions: [] }],
      },
    ];
    const svc = reloaded.harness.runService("recall-queue-worker");
    await new Promise((r) => setTimeout(r, 80));
    svc.controller.abort();
    await svc.done;

    const bootWaitingLogs = (await reloaded.harness.behavior.callRpc("getThreadRecallLog", {
      threadId: "thr_boot_1",
      limit: 10,
    })) as { entries: Array<{ status: string }> };
    expect(bootWaitingLogs.entries).toHaveLength(1);
    expect(bootWaitingLogs.entries[0]!.status).toBe("prewarmed");
    expect(queuedUpdates.some((u) => u.queuedMessageId === "q_boot_held")).toBe(true);

    await reloaded.harness.lifecycle.dispose();
  });

  it("supports custom Turn-1 wait cap, first-turn-only schedule (disabling Turn 2+), and per-child-thread firstTurnWait overrides", async () => {
    const metadataByThread = new Map<string, Record<string, unknown>>();
    const threadRecords = new Map<
      string,
      {
        id: string;
        projectId: string;
        providerId: string;
        status: "pending" | "idle" | "active";
        parentThreadId: string | null;
      }
    >();
    const queuedUpdates: Array<{ threadId: string; queuedMessageId: string; input: unknown[] }> =
      [];
    const recallQueries: string[] = [];
    let recallDelayMs = 80;

    const fakeClient: HindsightClient = {
      health: async () => ({ status: "ok", database: "ok", latencyMs: 5 }),
      listBanks: async () => [
        {
          bankId: "personal",
          name: "Personal",
          mission: null,
          factCount: 10,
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
          factCount: 10,
          displayAlias: null,
          updatedAt: null,
          lastWriteAt: null,
        },
        latencyMs: 5,
      }),
      recall: async (_bankId, opts) => {
        recallQueries.push(opts.query);
        if (recallDelayMs > 0) {
          await new Promise((r) => setTimeout(r, recallDelayMs));
        }
        return [
          {
            id: `mem-${recallQueries.length}`,
            text: `Recalled context for ${opts.query}`,
            type: "observation",
            context: null,
            occurredStart: null,
            occurredEnd: null,
            mentionedAt: "2026-12-14T00:00:00Z",
            tags: [],
            score: 0.9,
            metadata: {},
          },
        ];
      },
      reflect: async (_bankId, opts) => {
        recallQueries.push(`reflect:${opts.query}`);
        return { text: `Reflected summary for ${opts.query}` };
      },
      retain: async () => ({ success: true, async: true, operationId: null }),
      searchPages: async () => [],
      listPageTree: async () => [],
      getPage: async () => ({
        id: "p",
        name: "p",
        type: "page",
        description: null,
        tags: [],
        body: "",
        markdown: "",
      }),
      listMentalModels: async () => [],
      getMentalModel: async () => ({
        id: "m",
        bankId: "personal",
        name: "m",
        sourceQuery: null,
        content: "",
        tags: [],
        lastRefreshedAt: null,
        isStale: false,
      }),
      listDirectives: async () => [],
      getDirective: async () => ({
        id: "d",
        bankId: "personal",
        name: "d",
        content: "",
        priority: 0,
        isActive: true,
        tags: [],
      }),
    };

    const { bb, harness } = createFakePluginHost({
      pluginId: "hindsight",
      agentSkillIds: [HINDSIGHT_SKILL_NAME],
      experimental_declaredIconNames: ["recall", "reflect"],
      settings: {
        autoRecall: true,
        autoRetain: false,
        recallBudget: "mid",
        reflectBudget: "mid",
        timeoutMs: 10000,
      },
      sdk: {
        providers: { list: async () => [] },
        threads: {
          get: async ({ threadId }) =>
            (threadRecords.get(threadId) ?? {
              id: threadId,
              projectId: "proj_1",
              providerId: "pi",
              status: "pending",
              parentThreadId: null,
            }) as never,
          getPluginMetadata: async ({ threadId }) =>
            (metadataByThread.get(threadId) ?? {}) as never,
          updatePluginMetadata: async ({ threadId, set, remove }) => {
            const cur = { ...(metadataByThread.get(threadId) ?? {}) };
            if (set) Object.assign(cur, set);
            if (remove) {
              for (const k of remove) delete cur[k];
            }
            metadataByThread.set(threadId, cur);
            return cur as never;
          },
          queuedMessages: {
            update: async (args) => {
              queuedUpdates.push({
                threadId: args.threadId,
                queuedMessageId: args.queuedMessageId,
                input: [...(args.input ?? [])],
              });
              return {} as never;
            },
          },
        },
      },
    });

    const plugin = createHindsightPlugin({ createClient: () => fakeClient });
    await plugin(bb);

    await harness.behavior.callRpc("addServer", {
      name: "Cloud",
      apiUrl: "https://cloud.hindsight.test",
      apiKey: "key",
      isDefault: true,
    });
    await harness.behavior.callRpc("setDefaultBanks", {
      recallBanks: ["cloud/personal"],
      retainBanks: [],
    });

    const dispatchHook = harness.inspection.registrations.hooks["message.dispatch"]!;

    // 1. Every-turn with custom Turn-1 wait cap (1000ms) + fast Turn 2+ (0ms wait cap):
    await harness.behavior.callRpc("setAutoRecallConfig", {
      schedule: {
        kind: "every-turn",
        firstTurn: { mode: "custom", strategy: "recall", waitCapMs: 1000 },
        subsequentTurns: {
          strategy: "prewarmed",
          joinTimeoutMs: 0,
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
      timeoutMs: 10000,
    });

    // Turn 1 (`status: "pending"`) MUST wait up to 1000ms and attach the 80ms recall right onto Turn 1!
    threadRecords.set("thr_ft_1", {
      id: "thr_ft_1",
      projectId: "proj_1",
      providerId: "pi",
      status: "pending",
      parentThreadId: null,
    });
    const t1Decision = await dispatchHook({
      initiator: "user",
      attempt: "start-turn",
      thread: threadRecords.get("thr_ft_1") as never,
      input: {
        text: "First turn architecture question",
        blocks: [{ type: "text", text: "First turn architecture question", mentions: [] }],
      },
      queuedMessages: [],
      requestedExecution: {} as never,
    } as never);
    expect(t1Decision).toEqual({ action: "wait", reason: "Recalling Hindsight memory…" });

    await harness.behavior.emitThreadEvent("message.queued", {
      entry: {
        id: "q_ft_1",
        threadId: "thr_ft_1",
        initiator: "user",
        groupWithNext: false,
        updatedAt: 1000,
        waitingOn: { kind: "plugin", pluginId: "hindsight", reason: "Recalling Hindsight memory…" },
        content: [{ type: "text", text: "First turn architecture question", mentions: [] }],
      } as never,
    });
    expect(queuedUpdates.some((u) => u.queuedMessageId === "q_ft_1")).toBe(true);

    // Turn 2 (`status: "idle"`) uses 0ms `joinTimeoutMs` -> proceeds immediately without holding!
    threadRecords.set("thr_ft_1", {
      id: "thr_ft_1",
      projectId: "proj_1",
      providerId: "pi",
      status: "idle",
      parentThreadId: null,
    });
    const t2Decision = await dispatchHook({
      initiator: "user",
      attempt: "start-turn",
      thread: threadRecords.get("thr_ft_1") as never,
      input: {
        text: "Second turn quick follow-up",
        blocks: [{ type: "text", text: "Second turn quick follow-up", mentions: [] }],
      },
      queuedMessages: [],
      requestedExecution: {} as never,
    } as never);
    expect(t2Decision).toEqual({ action: "proceed" });
    await new Promise((r) => setTimeout(r, 120));

    // 2. First-turn-only mode (disables Turn 2+ recalls AND background pre-warming!):
    recallDelayMs = 5;
    await harness.behavior.callRpc("setAutoRecallConfig", {
      schedule: {
        kind: "first-turn-only",
        firstTurn: { strategy: "recall", waitCapMs: 15000, lateDelivery: "drop" },
      },
      applyFirstTurnWaitToChildThreads: true,
      budget: "low",
      recallTypes: ["observation"],
      maxTokens: 2048,
      maxInjectedChars: 6000,
      minScore: null,
      dedupeWindowTurns: 5,
      excludeCurrentThread: true,
      timeoutMs: 10000,
    });

    const queriesBeforeFto = recallQueries.length;
    threadRecords.set("thr_fto", {
      id: "thr_fto",
      projectId: "proj_1",
      providerId: "pi",
      status: "pending",
      parentThreadId: null,
    });
    expect(
      await dispatchHook({
        initiator: "user",
        attempt: "start-turn",
        thread: threadRecords.get("thr_fto") as never,
        input: {
          text: "Turn 1 on first-turn-only thread",
          blocks: [{ type: "text", text: "Turn 1 on first-turn-only thread", mentions: [] }],
        },
        queuedMessages: [],
        requestedExecution: {} as never,
      } as never),
    ).toEqual({ action: "wait", reason: "Recalling Hindsight memory…" });

    await harness.behavior.emitThreadEvent("message.queued", {
      entry: {
        id: "q_fto_1",
        threadId: "thr_fto",
        initiator: "user",
        groupWithNext: false,
        updatedAt: 2000,
        waitingOn: { kind: "plugin", pluginId: "hindsight", reason: "Recalling Hindsight memory…" },
        content: [{ type: "text", text: "Turn 1 on first-turn-only thread", mentions: [] }],
      } as never,
    });
    expect(recallQueries.length).toBe(queriesBeforeFto + 1);
    expect(queuedUpdates.some((u) => u.queuedMessageId === "q_fto_1")).toBe(true);

    // Turn 2 (`status: "idle"`), `thread.idle`, and waiting queued follow-ups trigger ZERO recall calls!
    threadRecords.set("thr_fto", {
      id: "thr_fto",
      projectId: "proj_1",
      providerId: "pi",
      status: "idle",
      parentThreadId: null,
    });
    expect(
      await dispatchHook({
        initiator: "user",
        attempt: "start-turn",
        thread: threadRecords.get("thr_fto") as never,
        input: {
          text: "Turn 2 should skip recall completely",
          blocks: [{ type: "text", text: "Turn 2 should skip recall completely", mentions: [] }],
        },
        queuedMessages: [],
        requestedExecution: {} as never,
      } as never),
    ).toEqual({ action: "proceed" });
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: threadRecords.get("thr_fto") as never,
      lastAssistantText: "Done with Turn 1",
    });
    await harness.behavior.emitThreadEvent("message.queued", {
      entry: {
        id: "q_fto_wait",
        threadId: "thr_fto",
        initiator: "user",
        groupWithNext: false,
        updatedAt: 2100,
        waitingOn: { kind: "thread-busy" },
        content: [{ type: "text", text: "Queued Turn 2 follow-up", mentions: [] }],
      } as never,
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(recallQueries.length).toBe(queriesBeforeFto + 1);

    // 3. Child thread `firstTurnWait`: default ON, staged override OFF for one child, explicit metadata ON when global OFF
    // 3a. Default ON -> child thread gets Turn-1 wait
    threadRecords.set("thr_child_default", {
      id: "thr_child_default",
      projectId: "proj_1",
      providerId: "pi",
      status: "pending",
      parentThreadId: "thr_parent_main",
    });
    expect(
      await dispatchHook({
        initiator: "user",
        attempt: "start-turn",
        thread: threadRecords.get("thr_child_default") as never,
        input: {
          text: "Child task inheriting default first-turn wait",
          blocks: [
            { type: "text", text: "Child task inheriting default first-turn wait", mentions: [] },
          ],
        },
        queuedMessages: [],
        requestedExecution: {} as never,
      } as never),
    ).toEqual({ action: "wait", reason: "Recalling Hindsight memory…" });

    // 3b. Stage `firstTurnWait: false` before spawning child -> child skips Turn-1 wait atomically!
    await harness.behavior.callRpc("stageChildThreadOverrides", {
      parentThreadId: "thr_parent_main",
      patch: { firstTurnWait: false },
    });
    threadRecords.set("thr_child_opt_out", {
      id: "thr_child_opt_out",
      projectId: "proj_1",
      providerId: "pi",
      status: "pending",
      parentThreadId: "thr_parent_main",
    });
    await harness.behavior.emitThreadEvent("thread.created", {
      thread: threadRecords.get("thr_child_opt_out") as never,
    });
    expect(metadataByThread.get("thr_child_opt_out")).toEqual({ firstTurnWait: false });
    expect(
      await dispatchHook({
        initiator: "user",
        attempt: "start-turn",
        thread: threadRecords.get("thr_child_opt_out") as never,
        input: {
          text: "Child task launched with firstTurnWait disabled",
          blocks: [
            {
              type: "text",
              text: "Child task launched with firstTurnWait disabled",
              mentions: [],
            },
          ],
        },
        queuedMessages: [],
        requestedExecution: {} as never,
      } as never),
    ).toEqual({ action: "proceed" });

    // 3c. Global child default OFF, but launching a child with explicit `firstTurnWait: true` still waits!
    await harness.behavior.callRpc("setAutoRecallConfig", {
      schedule: {
        kind: "first-turn-only",
        firstTurn: { strategy: "recall", waitCapMs: 15000, lateDelivery: "drop" },
      },
      applyFirstTurnWaitToChildThreads: false,
      budget: "low",
      recallTypes: ["observation"],
      maxTokens: 2048,
      maxInjectedChars: 6000,
      minScore: null,
      dedupeWindowTurns: 5,
      excludeCurrentThread: true,
      timeoutMs: 10000,
    });
    threadRecords.set("thr_child_opt_in", {
      id: "thr_child_opt_in",
      projectId: "proj_1",
      providerId: "pi",
      status: "pending",
      parentThreadId: "thr_parent_main",
    });
    metadataByThread.set("thr_child_opt_in", { firstTurnWait: true });
    expect(
      await dispatchHook({
        initiator: "user",
        attempt: "start-turn",
        thread: threadRecords.get("thr_child_opt_in") as never,
        input: {
          text: "Child task launched with firstTurnWait explicitly enabled",
          blocks: [
            {
              type: "text",
              text: "Child task launched with firstTurnWait explicitly enabled",
              mentions: [],
            },
          ],
        },
        queuedMessages: [],
        requestedExecution: {} as never,
      } as never),
    ).toEqual({ action: "wait", reason: "Recalling Hindsight memory…" });

    await harness.lifecycle.dispose();
  });

  it("evaluates per-project / machine / provider routing rules across getState, agents.configure, tools, and thread config", async () => {
    const recalledBanks: string[] = [];
    const fakeClient: HindsightClient = {
      health: async () => ({ status: "ok", database: "ok", latencyMs: 5 }),
      listBanks: async () => [
        {
          bankId: "general",
          name: "General",
          mission: null,
          factCount: 10,
          displayAlias: null,
          updatedAt: null,
          lastWriteAt: null,
        },
        {
          bankId: "work",
          name: "Work",
          mission: null,
          factCount: 10,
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
          factCount: 10,
          displayAlias: null,
          updatedAt: null,
          lastWriteAt: null,
        },
        latencyMs: 5,
      }),
      recall: async (bankId, opts) => {
        recalledBanks.push(bankId);
        return [
          {
            id: `mem-${bankId}`,
            text: `Memory from ${bankId} for ${opts.query}`,
            type: "observation",
            context: null,
            occurredStart: null,
            occurredEnd: null,
            mentionedAt: "2026-12-14T00:00:00Z",
            tags: [],
            score: 0.9,
            metadata: {},
          },
        ];
      },
      reflect: async () => ({ text: "" }),
      retain: async () => ({ success: true, async: true, operationId: null }),
      searchPages: async () => [],
      listPageTree: async () => [],
      getPage: async () => ({
        id: "p",
        name: "p",
        type: "page",
        description: null,
        tags: [],
        body: "",
        markdown: "",
      }),
      listMentalModels: async () => [],
      getMentalModel: async () => ({
        id: "m",
        bankId: "general",
        name: "m",
        sourceQuery: null,
        content: "",
        tags: [],
        lastRefreshedAt: null,
        isStale: false,
      }),
      listDirectives: async () => [],
      getDirective: async () => ({
        id: "d",
        bankId: "general",
        name: "d",
        content: "",
        priority: 0,
        isActive: true,
        tags: [],
      }),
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
        providers: {
          list: async () => [
            { id: "codex", displayName: "Codex", available: true } as never,
            { id: "pi", displayName: "Pi", available: true } as never,
          ],
        },
        projects: {
          list: async () => [
            { id: "proj_work", name: "Work App", kind: "standard" } as never,
            { id: "proj_secret", name: "Secrets", kind: "standard" } as never,
          ],
        },
        hosts: {
          list: async () => [
            { id: "host_work_box", name: "Work Box", status: "connected" } as never,
          ],
        },
        environments: {
          get: async ({ environmentId }) =>
            ({
              id: environmentId,
              hostId: environmentId === "env_work" ? "host_work_box" : "host_other",
            }) as never,
        },
        threads: {
          get: async ({ threadId }) =>
            ({
              id: threadId,
              projectId: threadId === "thr_work" ? "proj_work" : "proj_secret",
              providerId: "codex",
              environmentId: threadId === "thr_work" ? "env_work" : "env_other",
              status: "idle",
              parentThreadId: null,
            }) as never,
          getPluginMetadata: async () => ({}),
        },
      },
    });

    const plugin = createHindsightPlugin({ createClient: () => fakeClient });
    await plugin(bb);

    await harness.behavior.callRpc("addServer", {
      name: "Cloud",
      apiUrl: "https://cloud.hindsight.test",
      apiKey: "key",
      isDefault: true,
    });
    await harness.behavior.callRpc("setDefaultBanks", {
      recallBanks: ["cloud/general"],
      retainBanks: ["cloud/general"],
    });

    await harness.behavior.callRpc("setRoutingRules", {
      rules: [
        {
          id: "rule-disable-secret",
          name: "Disable on Secrets",
          enabled: true,
          match: { projectIds: ["proj_secret"], hostIds: [], providerIds: [] },
          action: { kind: "disable" },
        },
        {
          id: "rule-work-route",
          name: "Work App on Work Box",
          enabled: true,
          match: {
            projectIds: ["proj_work"],
            hostIds: ["host_work_box"],
            providerIds: ["codex"],
          },
          action: {
            kind: "configure",
            recallBanks: { mode: "replace", banks: ["cloud/work"] },
            retainBanks: { mode: "replace", banks: ["cloud/work"] },
          },
        },
      ],
    });

    // 1. getState surfaces live projects, hosts, and persisted routingRules
    const state = (await harness.behavior.callRpc("getState", null)) as PluginStateResponse;
    expect(state.projects.map((p) => p.id)).toEqual(["proj_secret", "proj_work"]);
    expect(state.hosts.map((h) => h.id)).toEqual(["host_work_box"]);
    expect(state.routingRules).toHaveLength(2);

    // 2. agents.configure disables tools on proj_secret and routes to cloud/work on proj_work+host_work_box+codex
    const secretCfg = await harness.behavior.resolveAgentConfiguration({
      ...makeConfigContext("codex"),
      project: { id: "proj_secret", kind: "standard", name: "Secrets", gitRemoteUrl: null },
      host: { id: "host_work_box", name: "Work Box" },
    });
    expect(secretCfg.tools).toEqual([]);

    const workCfg = await harness.behavior.resolveAgentConfiguration({
      ...makeConfigContext("codex"),
      project: { id: "proj_work", kind: "standard", name: "Work App", gitRemoteUrl: null },
      host: { id: "host_work_box", name: "Work Box" },
    });
    expect(workCfg.tools.length).toBeGreaterThan(0);
    expect(workCfg.instructions).toContain('"work"');

    // 3. getThreadConfig reflects matchedRules + resolved banks
    const thrWorkCfg = (await harness.behavior.callRpc("getThreadConfig", {
      threadId: "thr_work",
    })) as ThreadConfigResponse;
    expect(thrWorkCfg.resolved.recallBanks).toEqual(["cloud/work"]);
    expect(thrWorkCfg.resolved.matchedRules).toEqual([
      { id: "rule-work-route", name: "Work App on Work Box" },
    ]);

    // 4. Native hindsight_recall tool automatically hits the rule-routed bank (`work`)!
    await harness.behavior.callAgentTool(
      "hindsight_recall",
      { query: "deployment checklist" },
      { threadId: "thr_work" },
    );
    expect(recalledBanks).toEqual(["work"]);

    await harness.lifecycle.dispose();
  });
});
