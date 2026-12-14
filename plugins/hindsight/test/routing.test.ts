import { describe, expect, it } from "vitest";
import {
  buildMetadataUpdate,
  parseThreadOverrides,
  resolveThreadConfig,
} from "../core/routing.js";
import {
  formatBankRefLabel,
  formatThreadSummary,
  normalizeBankRefs,
  parseBankRef,
  slugifyServerId,
  type GlobalDefaults,
} from "../shared/types.js";

const DEFAULTS: GlobalDefaults = {
  hasConfiguredServer: true,
  defaultServerId: "cloud",
  timeoutMs: 10000,
  autoRecall: true,
  autoRetain: true,
  recallBudget: "mid",
  reflectBudget: "mid",
  defaultRecallBanks: ["cloud/personal"],
  defaultRetainBanks: ["cloud/personal"],
  serverSyncIntervalMinutes: 15,
};

const TWO_SERVERS = [
  { id: "cloud", name: "Cloud" },
  { id: "local", name: "Local" },
];

describe("core/routing & BankRef helpers", () => {
  it("inherits global defaults and renders clean single vs multi-server labels", () => {
    const resolved = resolveThreadConfig(DEFAULTS, parseThreadOverrides({}));
    expect(resolved).toEqual({
      enabled: true,
      autoRecall: true,
      autoRetain: true,
      recallBanks: ["cloud/personal"],
      retainBanks: ["cloud/personal"],
      firstTurnWait: true,
      overridden: {
        enabled: false,
        autoRecall: false,
        autoRetain: false,
        recallBanks: false,
        retainBanks: false,
        firstTurnWait: false,
      },
      hasAnyOverride: false,
      matchedRules: [],
    });
    expect(formatThreadSummary(resolved, [{ id: "cloud", name: "Cloud" }])).toBe("personal");
    expect(formatThreadSummary(resolved, TWO_SERVERS)).toBe("Cloud/personal");
  });

  it("canonicalizes legacy bare bank IDs against defaultServerId and deduplicates", () => {
    expect(normalizeBankRefs([" personal ", "cloud/personal", "local/private"], "cloud")).toEqual([
      "cloud/personal",
      "local/private",
    ]);
    expect(parseBankRef("local/private", "cloud")).toEqual({ serverId: "local", bankId: "private" });
    expect(parseBankRef("personal", "cloud")).toEqual({ serverId: "cloud", bankId: "personal" });
    expect(formatBankRefLabel("local/private", TWO_SERVERS)).toBe("Local/private");
    expect(slugifyServerId("Local Hindsight!", ["local-hindsight"])).toBe("local-hindsight-2");
  });

  it("safely ignores malformed metadata values and deduplicates banks", () => {
    const parsed = parseThreadOverrides({
      enabled: "yes",
      autoRecall: false,
      recallBanks: [" personal ", "local/private", "personal", "", 42],
      retainBanks: "not-an-array",
    });
    expect(parsed).toEqual({
      autoRecall: false,
      recallBanks: ["personal", "local/private"],
    });
  });

  it("supports cross-server directional multi-bank overrides and master disable", () => {
    const resolved = resolveThreadConfig(DEFAULTS, {
      autoRetain: false,
      recallBanks: ["personal", "local/private"],
      retainBanks: ["local/private"],
    });
    expect(resolved.autoRecall).toBe(true);
    expect(resolved.autoRetain).toBe(false);
    expect(resolved.recallBanks).toEqual(["cloud/personal", "local/private"]);
    expect(resolved.retainBanks).toEqual(["local/private"]);
    expect(resolved.hasAnyOverride).toBe(true);
    expect(formatThreadSummary(resolved, TWO_SERVERS)).toBe("2↓ 1↑");

    const disabled = resolveThreadConfig(DEFAULTS, { enabled: false });
    expect(disabled.enabled).toBe(false);
    expect(formatThreadSummary(disabled, TWO_SERVERS)).toBe("Off");
  });

  it("maps patch values into atomic set/remove metadata ops with canonical server refs", () => {
    const update = buildMetadataUpdate(
      {
        enabled: false,
        autoRecall: null,
        recallBanks: [" personal ", "local/private", "cloud/personal"],
        retainBanks: null,
      },
      "cloud",
    );
    expect(update).toEqual({
      set: {
        enabled: false,
        recallBanks: ["cloud/personal", "local/private"],
      },
      remove: ["autoRecall", "retainBanks"],
    });
  });
});