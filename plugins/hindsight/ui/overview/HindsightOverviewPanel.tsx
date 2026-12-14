import { useCallback, useEffect, useState } from "react";
import {
  useBbNavigate,
  useRealtime,
  useRpc,
  type PluginNavPanelProps,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import type { HindsightRpcContract } from "@/shared/rpc";
import {
  formatBankRefLabel,
  REALTIME_CHANNELS,
  type OverviewStatsResponse,
  type RecallLogEntry,
  type RetainOutboxItem,
  type RetainOutboxStatus,
} from "@/shared/types";

type OutboxFilter = "all" | "active" | RetainOutboxStatus;

function formatRelativeTime(iso: string | null): string {
  if (!iso) return "—";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const diffSec = Math.round((Date.now() - ts) / 1000);
  if (diffSec < 0) {
    const aheadSec = Math.abs(diffSec);
    if (aheadSec < 60) return `in ${aheadSec}s`;
    const aheadMin = Math.round(aheadSec / 60);
    return `in ${aheadMin}m`;
  }
  if (diffSec < 10) return "just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return new Date(ts).toLocaleDateString();
}

function outboxStatusMeta(status: RetainOutboxStatus): {
  label: string;
  className: string;
} {
  switch (status) {
    case "pending":
      return {
        label: "Queued",
        className:
          "border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-400",
      };
    case "retrying":
      return {
        label: "Retrying",
        className:
          "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400",
      };
    case "sent":
      return {
        label: "Retained",
        className:
          "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
      };
    case "failed":
      return {
        label: "Failed",
        className:
          "border-destructive/40 bg-destructive/10 text-destructive",
      };
    case "blocked":
      return {
        label: "Blocked",
        className:
          "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400",
      };
  }
}

function recallStatusMeta(status: RecallLogEntry["status"]): {
  label: string;
  className: string;
} {
  switch (status) {
    case "injected":
      return {
        label: "Injected",
        className:
          "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
      };
    case "steered":
      return {
        label: "Injected mid-turn",
        className:
          "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
      };
    case "warming":
      return {
        label: "Warming",
        className:
          "border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-400",
      };
    case "prewarmed":
      return {
        label: "Ready for next turn",
        className:
          "border-indigo-500/40 bg-indigo-500/10 text-indigo-700 dark:text-indigo-400",
      };
    case "superseded":
      return {
        label: "Replaced (unused)",
        className: "border-border/70 bg-muted/40 text-muted-foreground",
      };
    case "expired":
      return {
        label: "Expired (unused)",
        className:
          "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400",
      };
    case "error":
      return {
        label: "Failed open",
        className: "border-destructive/40 bg-destructive/10 text-destructive",
      };
    default:
      return {
        label: status === "empty" ? "No hits" : "Skipped",
        className: "border-border/70 bg-muted/40 text-muted-foreground",
      };
  }
}

export function HindsightOverviewPanel(_props: PluginNavPanelProps) {
  const rpc = useRpc<HindsightRpcContract>();
  const navigate = useBbNavigate();

  const [data, setData] = useState<OverviewStatsResponse | null>(null);
  const [filter, setFilter] = useState<OutboxFilter>("all");
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [expandedOutboxIds, setExpandedOutboxIds] = useState<Record<number, boolean>>({});
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    async (statusFilter: OutboxFilter = filter) => {
      try {
        const res = await rpc.call("getOverviewStats", {
          status: statusFilter,
          outboxLimit: 80,
          recallLimit: 25,
        });
        setData(res);
        setError(null);
      } catch (cause) {
        setError(
          cause instanceof Error ? cause.message : "Failed to load Hindsight overview",
        );
      } finally {
        setLoading(false);
      }
    },
    [rpc, filter],
  );

  useEffect(() => {
    void load(filter);
  }, [load, filter]);

  useRealtime(REALTIME_CHANNELS.RETAIN_OUTBOX_UPDATED, () => {
    void load(filter);
  });

  useRealtime(REALTIME_CHANNELS.RECALL_LOG_UPDATED, () => {
    void load(filter);
  });

  useRealtime(REALTIME_CHANNELS.STATE_UPDATED, () => {
    void load(filter);
  });

  const handleRetryOne = useCallback(
    async (item: RetainOutboxItem) => {
      setBusyAction(`retry:${item.id}`);
      try {
        await rpc.call("retryOutboxItem", { id: item.id });
        toast.success("Re-queued for immediate delivery");
        await load(filter);
      } catch (cause) {
        toast.error(cause instanceof Error ? cause.message : "Retry failed");
      } finally {
        setBusyAction(null);
      }
    },
    [rpc, load, filter],
  );

  const handleSyncServers = useCallback(async () => {
    setBusyAction("sync-servers");
    try {
      const res = await rpc.call("fetchBanks", null);
      toast.success(
        `Synced ${res.servers.length} ${res.servers.length === 1 ? "server" : "servers"} (${res.banks.length} banks)`,
      );
      await load(filter);
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : "Failed to sync servers");
    } finally {
      setBusyAction(null);
    }
  }, [rpc, load, filter]);

  const handleRetryAllFailed = useCallback(async () => {
    setBusyAction("retry-all");
    try {
      const res = await rpc.call("retryAllFailedOutbox", null);
      toast.success(
        res.requeued > 0
          ? `Re-queued ${res.requeued} outbox ${res.requeued === 1 ? "item" : "items"}`
          : "No failed or retrying items to re-queue",
      );
      await load(filter);
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : "Failed to retry items");
    } finally {
      setBusyAction(null);
    }
  }, [rpc, load, filter]);

  const handleDeleteOne = useCallback(
    async (id: number) => {
      setBusyAction(`delete:${id}`);
      try {
        await rpc.call("deleteOutboxItem", { id });
        await load(filter);
      } catch (cause) {
        toast.error(cause instanceof Error ? cause.message : "Failed to delete item");
      } finally {
        setBusyAction(null);
      }
    },
    [rpc, load, filter],
  );

  const handleClearCompleted = useCallback(async () => {
    setBusyAction("clear-completed");
    try {
      const res = await rpc.call("clearCompletedOutbox", {
        includeFailed: false,
        includeBlocked: true,
      });
      toast.success(
        res.cleared > 0
          ? `Cleared ${res.cleared} completed ${res.cleared === 1 ? "entry" : "entries"}`
          : "No completed entries to clear",
      );
      await load(filter);
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : "Failed to clear entries");
    } finally {
      setBusyAction(null);
    }
  }, [rpc, load, filter]);

  if (loading && !data) {
    return (
      <div className="h-full overflow-y-auto p-4 md:p-6">
        <div className="mx-auto flex w-full max-w-4xl items-center gap-2 py-12 text-xs text-muted-foreground">
          <Icon name="Loader2" className="size-4 animate-spin" aria-hidden />
          Loading Hindsight overview…
        </div>
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="h-full overflow-y-auto p-4 md:p-6">
        <div className="mx-auto w-full max-w-4xl rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-xs text-destructive">
          {error}
        </div>
      </div>
    );
  }

  const outbox = data?.outboxSummary ?? {
    pending: 0,
    retrying: 0,
    sent: 0,
    failed: 0,
    blocked: 0,
    total: 0,
  };
  const recalls = data?.recallSummary ?? {
    total: 0,
    injected: 0,
    warming: 0,
    prewarmed: 0,
    empty: 0,
    error: 0,
    avgLatencyMs: 0,
    totalMemoriesInjected: 0,
  };
  const servers = data?.servers ?? [];
  const banks = data?.banks ?? [];
  const enabledBanks = banks.filter((b) => !b.disabled);
  const connectedServers = servers.filter((s) => s.connection.status === "connected");
  const activeQueued = outbox.pending + outbox.retrying;
  const outboxItems = data?.outboxItems ?? [];
  const recentRecalls = data?.recentRecalls ?? [];
  const worker = data?.worker;

  const filterTabs: { id: OutboxFilter; label: string; count: number }[] = [
    { id: "all", label: "All", count: outbox.total },
    { id: "active", label: "Queued", count: activeQueued },
    { id: "failed", label: "Failed", count: outbox.failed },
    { id: "sent", label: "Retained", count: outbox.sent },
    { id: "blocked", label: "Blocked", count: outbox.blocked },
  ];

  return (
    <div className="h-full overflow-y-auto p-4 md:p-6">
      <div className="mx-auto w-full max-w-4xl space-y-6">
        {/* Header */}
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-base font-semibold text-foreground">
                Hindsight Memory Overview
              </h1>
              <Badge
                variant="outline"
                className={cn(
                  "h-5 gap-1 px-1.5 text-[10px] font-normal",
                  worker?.running
                    ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                    : "text-muted-foreground",
                )}
              >
                <span
                  className={cn(
                    "size-1.5 rounded-full",
                    worker?.running ? "bg-emerald-500" : "bg-muted-foreground/50",
                  )}
                />
                {worker?.inFlight
                  ? `Delivering (${worker.inFlight})`
                  : worker?.running
                    ? "Outbox worker active"
                    : "Worker idle"}
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground">
              Local SQLite outbox queue, auto-retain delivery retries, and cross-thread auto-recall stats.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {outbox.failed + outbox.retrying > 0 ? (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="h-7 gap-1 px-2.5 text-xs"
                disabled={busyAction !== null}
                onClick={() => void handleRetryAllFailed()}
              >
                <Icon name="RotateCcw" className="size-3" aria-hidden />
                Retry failed ({outbox.failed + outbox.retrying})
              </Button>
            ) : null}
            {servers.length > 0 ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 gap-1 px-2.5 text-xs"
                disabled={busyAction !== null}
                onClick={() => void handleSyncServers()}
              >
                <Icon
                  name="ArrowReloadHorizontal"
                  className={cn("size-3", busyAction === "sync-servers" && "animate-spin")}
                  aria-hidden
                />
                {busyAction === "sync-servers" ? "Syncing…" : "Sync servers"}
              </Button>
            ) : null}
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 gap-1 px-2.5 text-xs"
              disabled={busyAction !== null}
              onClick={() => void load(filter)}
            >
              <Icon name="RefreshCw" className="size-3" aria-hidden />
              Refresh
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 gap-1 px-2.5 text-xs"
              onClick={() => navigate.experimental_toSettings()}
            >
              <Icon name="Settings" className="size-3" aria-hidden />
              Settings
            </Button>
          </div>
        </div>

        {/* Summary metric strip */}
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div className="rounded-lg border border-border/70 bg-card p-3.5">
            <div className="text-[11px] text-muted-foreground">Outbox Queue</div>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="font-mono text-xl font-semibold text-foreground">
                {activeQueued}
              </span>
              {outbox.failed > 0 ? (
                <span className="font-mono text-xs text-destructive">
                  {outbox.failed} failed
                </span>
              ) : (
                <span className="text-[11px] text-muted-foreground">pending</span>
              )}
            </div>
            <div className="mt-1 text-[10px] text-muted-foreground">
              {outbox.retrying > 0
                ? `${outbox.retrying} retrying · next ${formatRelativeTime(worker?.nextWakeAt ?? null)}`
                : worker?.lastTickAt
                  ? `Checked ${formatRelativeTime(worker.lastTickAt)}`
                  : "Waiting for turns"}
            </div>
          </div>

          <div className="rounded-lg border border-border/70 bg-card p-3.5">
            <div className="text-[11px] text-muted-foreground">Retained Turns</div>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="font-mono text-xl font-semibold text-foreground">
                {outbox.sent}
              </span>
              {outbox.blocked > 0 ? (
                <span className="font-mono text-xs text-amber-600 dark:text-amber-400">
                  {outbox.blocked} blocked
                </span>
              ) : null}
            </div>
            <div className="mt-1 text-[10px] text-muted-foreground">
              Secret guard: <span className="font-mono">{data?.autoRetain.secretGuard ?? "redact"}</span>
            </div>
          </div>

          <div className="rounded-lg border border-border/70 bg-card p-3.5">
            <div className="text-[11px] text-muted-foreground">Auto-Recalls</div>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="font-mono text-xl font-semibold text-foreground">
                {recalls.injected}
              </span>
              <span className="text-[11px] text-muted-foreground">
                / {recalls.total} runs
              </span>
            </div>
            <div className="mt-1 text-[10px] text-muted-foreground">
              {recalls.totalMemoriesInjected} memories · avg {recalls.avgLatencyMs} ms
            </div>
          </div>

          <div className="rounded-lg border border-border/70 bg-card p-3.5">
            <div className="text-[11px] text-muted-foreground">Servers &amp; Banks</div>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="font-mono text-xl font-semibold text-foreground">
                {connectedServers.length}/{servers.length}
              </span>
              <span className="text-[11px] text-muted-foreground">healthy</span>
            </div>
            <div className="mt-1 text-[10px] text-muted-foreground">
              {enabledBanks.length} active {enabledBanks.length === 1 ? "bank" : "banks"}
              {banks.length > enabledBanks.length
                ? ` · ${banks.length - enabledBanks.length} disabled`
                : ""}
            </div>
          </div>
        </div>

        {/* Retain Outbox */}
        <section className="overflow-hidden rounded-lg border border-border/70 bg-card">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 px-4 py-3">
            <div className="space-y-0.5">
              <h2 className="text-sm font-medium text-foreground">
                Durable Retain Outbox
              </h2>
              <p className="text-[11px] text-muted-foreground">
                Turns captured automatically on thread completion and delivered with idempotent retries.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-1">
              {filterTabs.map((tab) => {
                const active = filter === tab.id;
                return (
                  <Button
                    key={tab.id}
                    type="button"
                    size="sm"
                    variant={active ? "secondary" : "ghost"}
                    className={cn(
                      "h-7 gap-1 px-2 text-xs",
                      !active && "text-muted-foreground",
                    )}
                    onClick={() => setFilter(tab.id)}
                  >
                    <span>{tab.label}</span>
                    <span className="font-mono text-[10px] opacity-75">
                      {tab.count}
                    </span>
                  </Button>
                );
              })}
              {outbox.sent + outbox.blocked > 0 ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-xs text-muted-foreground hover:text-destructive"
                  disabled={busyAction !== null}
                  onClick={() => void handleClearCompleted()}
                >
                  Clear sent
                </Button>
              ) : null}
            </div>
          </div>

          {outboxItems.length === 0 ? (
            <div className="px-4 py-10 text-center">
              <Icon
                name="Database"
                className="mx-auto mb-2 size-5 text-muted-foreground/60"
                aria-hidden
              />
              <p className="text-xs font-medium text-foreground">
                {filter === "all"
                  ? "No retain outbox entries yet"
                  : `No ${filter} outbox entries`}
              </p>
              <p className="mt-1 text-[11px] text-muted-foreground">
                Completed turns from threads with Auto-Retain enabled will queue and deliver here automatically.
              </p>
            </div>
          ) : (
            <div className="divide-y divide-border/60">
              {outboxItems.map((item) => {
                const { delivery } = item;
                const meta = outboxStatusMeta(delivery.status);
                const expanded = Boolean(expandedOutboxIds[item.id]);
                const canRetry =
                  delivery.status === "failed" ||
                  delivery.status === "retrying" ||
                  delivery.status === "blocked";
                const deliveryError =
                  delivery.status === "failed" ||
                  delivery.status === "retrying" ||
                  delivery.status === "blocked"
                    ? delivery.lastError
                    : null;
                return (
                  <div key={item.id} className="px-4 py-3">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge
                            variant="outline"
                            className={cn(
                              "h-4 px-1.5 text-[10px] font-normal",
                              meta.className,
                            )}
                          >
                            {meta.label}
                          </Badge>
                          <span className="rounded border border-border/70 bg-muted/40 px-1.5 py-0.5 font-mono text-[10px] text-foreground">
                            {formatBankRefLabel(item.bankRef, servers)}
                          </span>
                          <button
                            type="button"
                            onClick={() => navigate.toThread(item.threadId)}
                            className="cursor-pointer truncate text-xs font-medium text-foreground underline-offset-2 hover:underline"
                          >
                            {item.threadTitle || item.threadId}
                          </button>
                          {item.redactionCount > 0 ? (
                            <Badge
                              variant="outline"
                              className="h-4 border-amber-500/40 px-1.5 text-[10px] font-normal text-amber-700 dark:text-amber-400"
                            >
                              {item.redactionCount} redacted
                            </Badge>
                          ) : null}
                          {item.toolCallCount > 0 ? (
                            <span className="text-[10px] text-muted-foreground">
                              {item.toolCallCount} tools
                            </span>
                          ) : null}
                          <span className="font-mono text-[10px] text-muted-foreground">
                            {item.contentChars.toLocaleString()} chars
                          </span>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-muted-foreground">
                          <span>
                            {delivery.status === "sent"
                              ? `Sent ${formatRelativeTime(delivery.sentAt)}`
                              : `Queued ${formatRelativeTime(item.createdAt)}`}
                          </span>
                          <span>
                            · attempts {delivery.attempts}/{delivery.maxAttempts}
                          </span>
                          {delivery.status === "retrying" ? (
                            <span>· retry {formatRelativeTime(delivery.nextRetryAt)}</span>
                          ) : null}
                          {item.tags.slice(0, 5).map((tag) => (
                            <span
                              key={tag}
                              className="rounded bg-muted/60 px-1 py-0.25 font-mono text-[10px]"
                            >
                              {tag}
                            </span>
                          ))}
                          {item.tags.length > 5 ? (
                            <span>+{item.tags.length - 5} more</span>
                          ) : null}
                        </div>

                        {deliveryError ? (
                          <div className="rounded border border-destructive/30 bg-destructive/5 px-2 py-1 text-[11px] text-destructive">
                            {deliveryError}
                          </div>
                        ) : null}
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-7 px-2 text-xs text-muted-foreground"
                          onClick={() =>
                            setExpandedOutboxIds((prev) => ({
                              ...prev,
                              [item.id]: !prev[item.id],
                            }))
                          }
                        >
                          {expanded ? "Hide" : "Inspect"}
                        </Button>
                        {canRetry ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-7 px-2 text-xs"
                            disabled={busyAction !== null}
                            onClick={() => void handleRetryOne(item)}
                          >
                            Retry
                          </Button>
                        ) : null}
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          aria-label="Delete outbox entry"
                          className="h-7 px-1.5 text-muted-foreground hover:text-destructive"
                          disabled={busyAction !== null}
                          onClick={() => void handleDeleteOne(item.id)}
                        >
                          <Icon name="Trash2" className="size-3.5" aria-hidden />
                        </Button>
                      </div>
                    </div>

                    {expanded ? (
                      <div className="mt-2.5 space-y-2 rounded-md border border-border/60 bg-muted/25 p-2.5 text-[11px]">
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[10px] text-muted-foreground">
                          <span>op: {item.operationId}</span>
                          {delivery.status === "sent" && delivery.remoteOperationId ? (
                            <span>remote: {delivery.remoteOperationId}</span>
                          ) : null}
                          <span>turn: {item.turnKey}</span>
                        </div>
                        {item.redactedKinds.length > 0 ? (
                          <div className="text-[10px] text-amber-700 dark:text-amber-400">
                            Secret Guard matched: {item.redactedKinds.join(", ")}
                          </div>
                        ) : null}
                        <pre className="max-h-60 overflow-auto whitespace-pre-wrap rounded border border-border/50 bg-background p-2 font-mono text-[11px] leading-relaxed text-foreground">
                          {(() => {
                            const t = item.content.trim();
                            if (!t.startsWith("[")) return item.content;
                            try {
                              const arr = JSON.parse(t);
                              if (!Array.isArray(arr)) return item.content;
                              const parts = arr
                                .filter((r) => r && typeof r.content === "string")
                                .map((r) => r.content as string);
                              return parts.length > 0 ? parts.join("\n\n") : item.content;
                            } catch {
                              return item.content;
                            }
                          })()}
                        </pre>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Recent Cross-Thread Auto-Recalls */}
        <section className="overflow-hidden rounded-lg border border-border/70 bg-card">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 px-4 py-3">
            <div className="space-y-0.5">
              <h2 className="text-sm font-medium text-foreground">
                Recent Auto-Recall Activity
              </h2>
              <p className="text-[11px] text-muted-foreground">
                Latest per-turn recalls across all threads stored in local SQLite.
              </p>
            </div>
            <span className="font-mono text-[11px] text-muted-foreground">
              {recalls.total} total logged
            </span>
          </div>

          {recentRecalls.length === 0 ? (
            <div className="px-4 py-8 text-center text-xs text-muted-foreground">
              No auto-recall runs recorded yet.
            </div>
          ) : (
            <div className="divide-y divide-border/60">
              {recentRecalls.map((entry) => {
                const meta = recallStatusMeta(entry.status);
                return (
                  <div
                    key={entry.id}
                    className="flex flex-wrap items-start justify-between gap-2 px-4 py-2.5"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge
                          variant="outline"
                          className={cn(
                            "h-4 px-1.5 text-[10px] font-normal",
                            meta.className,
                          )}
                        >
                          {meta.label}
                        </Badge>
                        <span className="font-mono text-[10px] text-muted-foreground">
                          {entry.mode} · {entry.budget} · {entry.latencyMs} ms
                        </span>
                        {entry.injectedCount > 0 ? (
                          <span className="text-[10px] text-emerald-700 dark:text-emerald-400">
                            {entry.injectedCount} hits
                          </span>
                        ) : null}
                        {entry.banks.map((ref) => (
                          <span
                            key={ref}
                            className="rounded border border-border/60 bg-muted/35 px-1 py-0.25 font-mono text-[10px] text-foreground"
                          >
                            {formatBankRefLabel(ref, servers)}
                          </span>
                        ))}
                      </div>
                      <p className="line-clamp-1 text-xs text-muted-foreground">
                        {entry.query || "(empty query)"}
                      </p>
                    </div>

                    <div className="flex shrink-0 items-center gap-2 text-[10px] text-muted-foreground">
                      <button
                        type="button"
                        onClick={() => navigate.toThread(entry.threadId)}
                        className="cursor-pointer font-mono text-foreground/80 underline-offset-2 hover:text-foreground hover:underline"
                      >
                        Open thread
                      </button>
                      <span>{formatRelativeTime(entry.createdAt)}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
