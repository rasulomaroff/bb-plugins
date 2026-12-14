import { describe, expect, it } from "vitest";
import {
  createHindsightClient,
  HindsightClientError,
  normalizeApiUrl,
  redactSecret,
} from "../core/client.js";
import { parseServerEndpointUrl } from "../shared/types.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("core/client", () => {
  it("normalizes and validates API URLs", () => {
    expect(normalizeApiUrl("https://api.hindsight.vectorize.io///")).toBe(
      "https://api.hindsight.vectorize.io",
    );
    expect(() => normalizeApiUrl("")).toThrow(HindsightClientError);
    expect(() => normalizeApiUrl("ftp://example.com")).toThrow(HindsightClientError);
    expect(() => normalizeApiUrl("not a url")).toThrow(HindsightClientError);
  });

  it("redacts API keys from error details", async () => {
    const secret = "hs_secret_token_987654";
    const client = createHindsightClient({
      apiUrl: "https://api.hindsight.test",
      apiKey: secret,
      timeoutMs: 5000,
      fetchImpl: async () =>
        new Response(`Invalid token ${secret} provided`, { status: 500 }),
    });

    await expect(client.listBanks()).rejects.toThrow(/HTTP 500/);
    try {
      await client.listBanks();
    } catch (err) {
      expect((err as Error).message).not.toContain(secret);
      expect((err as Error).message).toContain("***");
    }
    expect(redactSecret(`Bearer ${secret}`, secret)).toBe("Bearer ***");
  });

  it("fetches health and paginated banks with Authorization header", async () => {
    const seenAuth: Array<string | null> = [];
    const seenUrls: string[] = [];

    const client = createHindsightClient({
      apiUrl: "https://api.hindsight.test/",
      apiKey: "tok_123",
      timeoutMs: 5000,
      fetchImpl: async (input, init) => {
        const url = String(input);
        seenUrls.push(url);
        const headers = new Headers(init?.headers);
        seenAuth.push(headers.get("authorization"));

        if (url.endsWith("/health")) {
          return jsonResponse({ status: "healthy", database: "connected" });
        }
        if (url.includes("offset=0")) {
          return jsonResponse({
            banks: [
              {
                bank_id: "work",
                name: "Work Bank",
                mission: "Project context",
                fact_count: 42,
                display_alias: "work-alias",
                updated_at: "2026-12-13T00:00:00Z",
                last_write_at: "2026-12-13T01:00:00Z",
              },
              {
                bank_id: "personal",
                name: null,
                mission: null,
                fact_count: 1500,
              },
            ],
            total: 2,
            limit: 200,
            offset: 0,
          });
        }
        return jsonResponse({ banks: [], total: 2, limit: 200, offset: 200 });
      },
    });

    const health = await client.health();
    expect(health.status).toBe("healthy");
    expect(health.database).toBe("connected");
    expect(health.latencyMs).toBeGreaterThanOrEqual(0);

    const banks = await client.listBanks();
    expect(banks.map((b) => b.bankId)).toEqual(["personal", "work"]);
    expect(banks[1]).toMatchObject({
      bankId: "work",
      name: "Work Bank",
      factCount: 42,
      displayAlias: "work-alias",
    });
    expect(seenAuth).toEqual(["Bearer tok_123", "Bearer tok_123"]);
    expect(seenUrls).toEqual([
      "https://api.hindsight.test/health",
      "https://api.hindsight.test/v1/default/banks?limit=200&offset=0",
    ]);
  });

  it("maps 401 responses to a friendly API key hint", async () => {
    const client = createHindsightClient({
      apiUrl: "https://api.hindsight.test",
      timeoutMs: 5000,
      fetchImpl: async () => new Response("Unauthorized", { status: 401 }),
    });

    await expect(client.listBanks()).rejects.toThrow(/Check your API Key/);
  });

  it("supports recall, reflect, retain, pages, mental models, and directives", async () => {
    const calls: Array<{ method: string; url: string; body: unknown }> = [];

    const client = createHindsightClient({
      apiUrl: "https://api.hindsight.test",
      apiKey: "tok_abc",
      timeoutMs: 5000,
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
        calls.push({ method, url, body });

        if (url.endsWith("/memories/recall")) {
          return jsonResponse({
            results: [
              {
                id: "m1",
                text: "User prefers concise responses.",
                type: "observation",
                mentioned_at: "2026-12-13T10:00:00Z",
              },
            ],
          });
        }
        if (url.endsWith("/reflect")) {
          return jsonResponse({ text: "Synthesized answer." });
        }
        if (url.endsWith("/memories")) {
          return jsonResponse({ success: true, async: true, operation_id: "op_1" });
        }
        if (url.includes("/pages/search")) {
          return jsonResponse({
            results: [{ id: "p1", name: "BB Plugins", snippet: "# BB Plugins\nOverview", score: 0.9 }],
            total: 1,
          });
        }
        if (url.endsWith("/pages/p1")) {
          return jsonResponse({
            id: "p1",
            name: "BB Plugins",
            type: "page",
            body: "# BB Plugins\nFull body.",
            markdown: "---\n---\n# BB Plugins\nFull body.",
          });
        }
        if (url.includes("/mental-models?")) {
          return jsonResponse({
            items: [{ id: "mm1", bank_id: "personal", name: "Setup", source_query: "User setup" }],
            total: 1,
          });
        }
        if (url.includes("/directives?")) {
          return jsonResponse({
            items: [{ id: "d1", bank_id: "personal", name: "Safety", content: "Never leak secrets." }],
            total: 1,
          });
        }
        return jsonResponse({}, 404);
      },
    });

    const memories = await client.recall("personal", { query: "style", budget: "low" });
    expect(memories).toHaveLength(1);
    expect(memories[0]?.text).toBe("User prefers concise responses.");

    const reflection = await client.reflect("personal", { query: "summary" });
    expect(reflection.text).toBe("Synthesized answer.");

    const retainRes = await client.retain("personal", {
      items: [{ content: "Fact to keep", context: "decision", tags: ["project:bb"] }],
      async: true,
    });
    expect(retainRes).toEqual({ success: true, async: true, operationId: "op_1" });

    const pageHits = await client.searchPages("personal", { query: "bb", limit: 5 });
    expect(pageHits[0]?.id).toBe("p1");

    const page = await client.getPage("personal", "p1");
    expect(page.body).toContain("Full body.");

    const models = await client.listMentalModels("personal");
    expect(models[0]?.id).toBe("mm1");
    expect(calls.find((c) => c.url.includes("/mental-models?"))?.url).toContain(
      "exclude_pages=true",
    );
    expect(calls.find((c) => c.url.includes("/mental-models?"))?.url).toContain(
      "exclude_knowledge_pages=true",
    );

    const directives = await client.listDirectives("personal");
    expect(directives[0]?.content).toBe("Never leak secrets.");
  });

  it("drops malformed items via Zod without failing valid entries in the same list", async () => {
    const client = createHindsightClient({
      apiUrl: "https://api.hindsight.test",
      timeoutMs: 5000,
      fetchImpl: async () =>
        jsonResponse({
          results: [
            { id: "bad-1", text: "" },
            { not_a_memory: true },
            { id: "ok-1", text: "Valid recalled memory", tags: ["a", 123, ""] },
          ],
        }),
    });

    const items = await client.recall("personal", { query: "valid" });
    expect(items).toEqual([
      {
        id: "ok-1",
        text: "Valid recalled memory",
        type: null,
        context: null,
        occurredStart: null,
        occurredEnd: null,
        mentionedAt: null,
        documentId: null,
        tags: ["a"],
        score: null,
        metadata: {},
      },
    ]);
  });

  it("sends include.source_facts and resolves observation sourceFactOrigins", async () => {
    let sentBody: Record<string, unknown> = {};
    const client = createHindsightClient({
      apiUrl: "http://127.0.0.1:8888",
      timeoutMs: 5000,
      fetchImpl: async (_url, init) => {
        sentBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return jsonResponse({
          results: [
            {
              id: "obs-1",
              text: "Consolidated observation",
              type: "observation",
              tags: [],
              source_fact_ids: ["fact-a", "fact-b"],
            },
          ],
          source_facts: {
            "fact-a": { document_id: "thr_1", tags: ["thread:thr_1"] },
            "fact-b": { document_id: "thr_2", tags: ["thread:thr_2"] },
          },
          source_facts_truncated: false,
        });
      },
    });

    const items = await client.recall("personal", {
      query: "provenance",
      includeSourceFacts: true,
      minScore: 0.4,
    });
    expect(sentBody.include).toEqual({ source_facts: { max_tokens: -1 } });
    // Uses `min_scores.final` (supported on all rerankers including `decision_model`) rather than `reranker`.
    expect(sentBody.min_scores).toEqual({ final: 0.4 });
    expect(items[0]?.sourceFactOrigins).toEqual([
      { documentId: "thr_1", tags: ["thread:thr_1"] },
      { documentId: "thr_2", tags: ["thread:thr_2"] },
    ]);
    expect(items[0]?.sourceFactsIncomplete).toBe(false);
  });

  it("prefers scores.final over scores.reranker when parsing recall results", async () => {
    const client = createHindsightClient({
      apiUrl: "http://127.0.0.1:8888",
      timeoutMs: 5000,
      fetchImpl: async () =>
        jsonResponse({
          results: [
            {
              id: "r1",
              text: "Decision model result",
              type: "observation",
              scores: { final: 0.42, reranker: 1.0 },
            },
            {
              id: "r2",
              text: "Reranker-only fallback",
              type: "observation",
              scores: { reranker: 0.77 },
            },
          ],
        }),
    });
    const items = await client.recall("personal", { query: "scores" });
    expect(items[0]?.score).toBe(0.42);
    expect(items[1]?.score).toBe(0.77);
  });

  it("auto-detects single-bank-scoped URLs and inspects a single bank via /stats & /profile", async () => {
    expect(parseServerEndpointUrl("https://api.hindsight.test/v1/default/banks/private/")).toEqual({
      baseUrl: "https://api.hindsight.test",
      scopedBankId: "private",
    });
    expect(parseServerEndpointUrl("https://api.hindsight.test/mcp/my-bank")).toEqual({
      baseUrl: "https://api.hindsight.test",
      scopedBankId: "my-bank",
    });
    expect(
      parseServerEndpointUrl("https://proxy.test/hindsight/v1/default/banks/work-1/memories/recall"),
    ).toEqual({
      baseUrl: "https://proxy.test/hindsight",
      scopedBankId: "work-1",
    });
    expect(parseServerEndpointUrl("https://api.hindsight.test/")).toEqual({
      baseUrl: "https://api.hindsight.test",
      scopedBankId: null,
    });

    const requestedUrls: string[] = [];
    const client = createHindsightClient({
      apiUrl: "https://api.hindsight.test/v1/default/banks/private",
      apiKey: "scoped-key",
      timeoutMs: 5000,
      fetchImpl: async (input) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url === "https://api.hindsight.test/v1/default/banks/private/stats") {
          return jsonResponse({
            bank_id: "private",
            total_nodes: 412,
            last_memory_write_at: "2026-12-13T05:00:00Z",
          });
        }
        if (url === "https://api.hindsight.test/v1/default/banks/private/profile") {
          return jsonResponse({
            bank_id: "private",
            name: "Private Memory",
            mission: "Personal assistant memory",
          });
        }
        return jsonResponse({}, 404);
      },
    });

    const inspected = await client.inspectBank("private");
    expect(inspected.bank).toEqual({
      bankId: "private",
      name: "Private Memory",
      mission: "Personal assistant memory",
      factCount: 412,
      displayAlias: null,
      updatedAt: null,
      lastWriteAt: "2026-12-13T05:00:00Z",
    });
    expect(requestedUrls).toEqual([
      "https://api.hindsight.test/v1/default/banks/private/stats",
      "https://api.hindsight.test/v1/default/banks/private/profile",
    ]);
  });
});
