import { describe, expect, it } from "vitest";
import {
  buildMentionItemId,
  getMentionSourceDescriptors,
  parseMentionItemId,
  parseMentionQuery,
} from "../core/mentions.js";

describe("core/mentions", () => {
  it("encodes and decodes multi-server mention item IDs safely even with special characters", () => {
    const id = buildMentionItemId("pages", "local/private", "page:123|abc");
    expect(parseMentionItemId(id)).toEqual({
      sourceId: "pages",
      bankRef: "local/private",
      entityId: "page:123|abc",
    });
    expect(parseMentionItemId("invalid")).toBeNull();
    expect(parseMentionItemId("unknown|cloud/personal|123")).toBeNull();
  });

  it("parses inline source and bank (including server/bank) prefix filters in either order", () => {
    expect(parseMentionQuery("bb roadmap")).toEqual({
      sourceFilter: null,
      bankFilter: null,
      query: "bb roadmap",
    });

    expect(parseMentionQuery("page:hindsight")).toEqual({
      sourceFilter: "pages",
      bankFilter: null,
      query: "hindsight",
    });

    expect(parseMentionQuery("bank:local/private model:api design")).toEqual({
      sourceFilter: "mental_models",
      bankFilter: "local/private",
      query: "api design",
    });

    expect(parseMentionQuery("mem:bank:personal keyboard layout")).toEqual({
      sourceFilter: "memories",
      bankFilter: "personal",
      query: "keyboard layout",
    });

    expect(parseMentionQuery("directive: bank:cloud/personal no secrets")).toEqual({
      sourceFilter: "directives",
      bankFilter: "cloud/personal",
      query: "no secrets",
    });
  });

  it("exposes extensible source descriptors with sensible defaults", () => {
    const descriptors = getMentionSourceDescriptors();
    expect(descriptors.map((d) => d.id)).toEqual([
      "pages",
      "mental_models",
      "directives",
      "memories",
    ]);
    expect(descriptors.filter((d) => d.defaultEnabled).map((d) => d.id)).toEqual([
      "pages",
      "mental_models",
    ]);
  });
});