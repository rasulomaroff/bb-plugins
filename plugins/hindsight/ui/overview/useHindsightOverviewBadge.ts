import { useCallback, useEffect, useState } from "react";
import {
  useRealtime,
  useRpc,
  type ExperimentalBadge,
} from "@get-bb/plugin-sdk/app";
import type { HindsightRpcContract } from "@/shared/rpc";
import { REALTIME_CHANNELS, type RetainOutboxSummary } from "@/shared/types";

/**
 * Lightweight sidebar navigation badge hook for the Hindsight Overview navPanel.
 * Shows failed count in `critical` tone or active queued/retrying count in `neutral` tone.
 */
export function useHindsightOverviewBadge(): ExperimentalBadge | null {
  const rpc = useRpc<HindsightRpcContract>();
  const [summary, setSummary] = useState<RetainOutboxSummary | null>(null);

  const refresh = useCallback(async () => {
    try {
      const next = await rpc.call("getOutboxBadgeSummary", null);
      setSummary(next);
    } catch {
      // Badge queries fail open silently.
    }
  }, [rpc]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useRealtime(REALTIME_CHANNELS.RETAIN_OUTBOX_UPDATED, () => {
    void refresh();
  });

  if (!summary) return null;
  if (summary.failed > 0) {
    return {
      count: summary.failed,
      tone: "critical",
      label: `${summary.failed} failed Hindsight retain ${summary.failed === 1 ? "item" : "items"}`,
    };
  }
  const active = summary.pending + summary.retrying;
  if (active > 0) {
    return {
      count: active,
      tone: summary.retrying > 0 ? "warning" : "neutral",
      label: `${active} queued Hindsight retain ${active === 1 ? "item" : "items"}`,
    };
  }
  return null;
}
