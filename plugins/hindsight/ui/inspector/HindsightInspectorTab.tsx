import { useCallback, useEffect, useState } from "react";
import {
  useBbNavigate,
  useRealtime,
  useRpc,
  type ExperimentalThreadTabProps,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import type { HindsightRpcContract } from "@/shared/rpc";
import {
  formatAutoRecallModeLabel,
  formatBankRefLabel,
  REALTIME_CHANNELS,
  type RecallLogEntry,
  type RetainOutboxItem,
  type RetainOutboxStatus,
  type ThreadRecallLogResponse,
} from "@/shared/types";

function formatRelativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 10) return "just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return new Date(ts).toLocaleDateString();
}

function statusMeta(status: RecallLogEntry["status"]): {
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
        label: "Warming in bg",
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
    case "empty":
      return {
        label: "No hits",
        className: "border-border/70 bg-muted/40 text-muted-foreground",
      };
    case "error":
      return {
        label: "Failed open",
        className: "border-destructive/40 bg-destructive/10 text-destructive",
      };
    case "skipped":
      return {
        label: "Skipped",
        className: "border-border/70 bg-muted/40 text-muted-foreground",
      };
  }
}

function modeLabel(mode: RecallLogEntry["mode"]): string {
  if (mode === "reflect") return "Sync Reflect";
  if (mode === "prewarmed") return "Async";
  return "Sync Recall";
}

function formatShortDate(raw: string | null): string | null {
  if (!raw) return null;
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(raw.trim());
  return match ? match[1]! : null;
}

function formatRetainPayloadForDisplay(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[")) return raw;
  try {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) return raw;
    const lines: string[] = [];
    for (const row of parsed) {
      if (row && typeof row === "object" && typeof (row as { content?: unknown }).content === "string") {
        lines.push((row as { content: string }).content);
      }
    }
    return lines.length > 0 ? lines.join("\n\n") : raw;
  } catch {
    return raw;
  }
}

function retainStatusMeta(status: RetainOutboxStatus): {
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
        className: "border-destructive/40 bg-destructive/10 text-destructive",
      };
    case "blocked":
      return {
        label: "Blocked",
        className:
          "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400",
      };
  }
}

export function HindsightInspectorTab({ threadId }: ExperimentalThreadTabProps) {
  const rpc = useRpc<HindsightRpcContract>();
  const navigate = useBbNavigate();
  const [data, setData] = useState<ThreadRecallLogResponse | null>(null);
  const [activeTab, setActiveTab] = useState<"recalls" | "retains">("recalls");
  const [loading, setLoading] = useState(true);
  const [clearing, setClearing] = useState(false);
  const [flushing, setFlushing] = useState(false);
  const [resyncing, setResyncing] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [retryingId, setRetryingId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Record<number, boolean>>({});
  const [expandedRetainIds, setExpandedRetainIds] = useState<Record<number, boolean>>({});
  const [rawBlockIds, setRawBlockIds] = useState<Record<number, boolean>>({});

  const load = useCallback(async () => {
    try {
      const res = await rpc.call("getThreadRecallLog", { threadId, limit: 40 });
      setData(res);
      setError(null);
      if (res.entries.length > 0) {
        const newestId = res.entries[0]!.id;
        setExpandedIds((prev) =>
          Object.keys(prev).length === 0 ? { [newestId]: true } : prev,
        );
      }
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Failed to load memory recall log",
      );
    } finally {
      setLoading(false);
    }
  }, [rpc, threadId]);

  useEffect(() => {
    setLoading(true);
    setExpandedIds({});
    setRawBlockIds({});
    void load();
  }, [load]);

  useRealtime(REALTIME_CHANNELS.RECALL_LOG_UPDATED, (payload: unknown) => {
    if (
      payload &&
      typeof payload === "object" &&
      (payload as { threadId?: unknown }).threadId === threadId
    ) {
      void load();
    }
  });

  useRealtime(REALTIME_CHANNELS.THREAD_CONFIG_UPDATED, (payload: unknown) => {
    if (
      payload &&
      typeof payload === "object" &&
      (payload as { threadId?: unknown }).threadId === threadId
    ) {
      void load();
    }
  });

  useRealtime(REALTIME_CHANNELS.RETAIN_OUTBOX_UPDATED, (payload: unknown) => {
    if (
      !payload ||
      typeof payload !== "object" ||
      !(payload as { threadId?: unknown }).threadId ||
      (payload as { threadId?: unknown }).threadId === threadId
    ) {
      void load();
    }
  });

  useRealtime(REALTIME_CHANNELS.STATE_UPDATED, () => {
    void load();
  });

  const handleClear = useCallback(async () => {
    setClearing(true);
    try {
      await rpc.call("clearThreadRecallLog", { threadId });
      await load();
    } finally {
      setClearing(false);
    }
  }, [rpc, threadId, load]);

  const handleFlushRetain = useCallback(async () => {
    setFlushing(true);
    try {
      const res = await rpc.call("flushThreadRetain", { threadId });
      if (res.blocked) {
        toast.warning(res.reason || "Blocked by Secret Guard");
      } else if (res.enqueued > 0) {
        toast.success(
          `Queued turn for ${res.enqueued} ${res.enqueued === 1 ? "bank" : "banks"}`,
        );
        setActiveTab("retains");
      } else {
        toast.message(res.reason || "No new turn to retain");
      }
      await load();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : "Failed to retain turn");
    } finally {
      setFlushing(false);
    }
  }, [rpc, threadId, load]);

  const handleResyncThread = useCallback(async () => {
    setResyncing(true);
    try {
      const res = await rpc.call("resyncThreadRetain", { threadId });
      if (res.blocked) {
        toast.error(res.reason ?? "Blocked by Secret Guard");
      } else if (res.enqueued > 0) {
        toast.success(
          `Queued full-thread re-sync (replace) to ${res.enqueued} ${res.enqueued === 1 ? "bank" : "banks"}`,
        );
        setActiveTab("retains");
      } else {
        toast.info(res.reason ?? "No turns found to re-sync");
      }
      await load();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : "Failed to re-sync thread");
    } finally {
      setResyncing(false);
    }
  }, [rpc, threadId, load]);

  const handleRetryRetain = useCallback(
    async (item: RetainOutboxItem) => {
      setRetryingId(item.id);
      try {
        await rpc.call("retryOutboxItem", { id: item.id });
        toast.success("Re-queued for delivery");
        await load();
      } catch (cause) {
        toast.error(cause instanceof Error ? cause.message : "Retry failed");
      } finally {
        setRetryingId(null);
      }
    },
    [rpc, load],
  );

  if (loading && !data) {
    return (
      <div className="flex items-center gap-2 py-8 text-xs text-muted-foreground">
        <Icon name="Loader2" className="size-3.5 animate-spin" aria-hidden />
        Loading Hindsight memory log…
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-xs text-destructive">
        {error}
      </div>
    );
  }

  const entries = data?.entries ?? [];
  const retainEntries = data?.retainEntries ?? [];
  const servers = data?.servers ?? [];
  const resolved = data?.resolved;
  const autoRecall = data?.autoRecall;
  const activeRecallBanks = resolved?.recallBanks ?? [];
  const activeRetainBanks = resolved?.retainBanks ?? [];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border/60 pb-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <h2 className="text-sm font-medium text-foreground">
              Thread Memory Inspector
            </h2>
            {resolved ? (
              <Badge
                variant="outline"
                className={cn(
                  "h-5 px-1.5 text-[10px] font-normal",
                  resolved.enabled && resolved.autoRecall
                    ? "border-emerald-500/40 text-emerald-700 dark:text-emerald-400"
                    : "text-muted-foreground",
                )}
              >
                {!resolved.enabled
                  ? "Paused on thread"
                  : resolved.autoRecall
                    ? `${autoRecall ? formatAutoRecallModeLabel(autoRecall) : "Auto-Recall"} · ${autoRecall?.budget ?? "low"}`
                    : "Auto-recall off"}
              </Badge>
            ) : null}
            {resolved && resolved.matchedRules.length > 0 ? (
              <Badge
                variant="outline"
                className="h-5 border-border/70 px-1.5 text-[10px] font-normal text-muted-foreground"
              >
                {resolved.matchedRules.length === 1
                  ? `Rule: ${resolved.matchedRules[0]!.name}`
                  : `${resolved.matchedRules.length} rules`}
              </Badge>
            ) : null}
          </div>
          {activeRecallBanks.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
              <span>Recalling from:</span>
              {activeRecallBanks.map((ref) => (
                <span
                  key={ref}
                  className="rounded border border-border/70 bg-muted/40 px-1.5 py-0.5 font-mono text-[10px] text-foreground"
                >
                  {formatBankRefLabel(ref, servers)}
                </span>
              ))}
            </div>
          ) : (
            <p className="text-[11px] text-muted-foreground">
              No active Recall banks selected for this thread.
            </p>
          )}
        </div>

        <Popover open={actionsOpen} onOpenChange={setActionsOpen}>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Memory Inspector actions"
              className="size-7 shrink-0 rounded-md text-muted-foreground hover:text-foreground"
            >
              <Icon
                name={flushing || resyncing ? "Loader2" : "MoreHorizontal"}
                className={cn("size-4", (flushing || resyncing) && "animate-spin")}
                aria-hidden
              />
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" sideOffset={6} className="w-52 p-1">
            <div className="flex flex-col text-xs">
              <button
                type="button"
                className="flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-left text-foreground transition-colors hover:bg-accent"
                onClick={() => {
                  setActionsOpen(false);
                  void load();
                }}
              >
                <Icon name="RefreshCw" className="size-3.5 text-muted-foreground" aria-hidden />
                <span>Refresh</span>
              </button>
              <button
                type="button"
                disabled={flushing || activeRetainBanks.length === 0}
                className="flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-left text-foreground transition-colors hover:bg-accent disabled:pointer-events-none disabled:opacity-45"
                onClick={() => {
                  setActionsOpen(false);
                  void handleFlushRetain();
                }}
              >
                <Icon name="Database" className="size-3.5 text-muted-foreground" aria-hidden />
                <span>{flushing ? "Queuing retain…" : "Retain latest turn"}</span>
              </button>
              <button
                type="button"
                disabled={resyncing || flushing || activeRetainBanks.length === 0}
                className="flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-left text-foreground transition-colors hover:bg-accent disabled:pointer-events-none disabled:opacity-45"
                onClick={() => {
                  setActionsOpen(false);
                  void handleResyncThread();
                }}
              >
                <Icon name="RotateCcw" className="size-3.5 text-muted-foreground" aria-hidden />
                <span>{resyncing ? "Re-syncing…" : "Re-sync full thread"}</span>
              </button>
              <button
                type="button"
                className="flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-left text-foreground transition-colors hover:bg-accent"
                onClick={() => {
                  setActionsOpen(false);
                  navigate.toPluginPanel("overview");
                }}
              >
                <Icon name="LayoutDashboard" className="size-3.5 text-muted-foreground" aria-hidden />
                <span>Open Overview</span>
              </button>
              {entries.length > 0 ? (
                <>
                  <div className="my-1 border-t border-border/60" />
                  <button
                    type="button"
                    disabled={clearing}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-left text-destructive transition-colors hover:bg-destructive/10 disabled:pointer-events-none disabled:opacity-45"
                    onClick={() => {
                      setActionsOpen(false);
                      void handleClear();
                    }}
                  >
                    <Icon name="Trash2" className="size-3.5" aria-hidden />
                    <span>{clearing ? "Clearing…" : "Clear recall log"}</span>
                  </button>
                </>
              ) : null}
            </div>
          </PopoverContent>
        </Popover>
      </div>

      {/* View toggle: Recalls vs Retains */}
      <div className="flex items-center gap-1">
        <Button
          type="button"
          size="sm"
          variant={activeTab === "recalls" ? "secondary" : "ghost"}
          className={cn(
            "h-7 gap-1.5 px-2.5 text-xs",
            activeTab !== "recalls" && "text-muted-foreground",
          )}
          onClick={() => setActiveTab("recalls")}
        >
          <span>Auto-Recalls</span>
          <span className="font-mono text-[10px] opacity-75">{entries.length}</span>
        </Button>
        <Button
          type="button"
          size="sm"
          variant={activeTab === "retains" ? "secondary" : "ghost"}
          className={cn(
            "h-7 gap-1.5 px-2.5 text-xs",
            activeTab !== "retains" && "text-muted-foreground",
          )}
          onClick={() => setActiveTab("retains")}
        >
          <span>Auto-Retains</span>
          <span className="font-mono text-[10px] opacity-75">{retainEntries.length}</span>
        </Button>
      </div>

      {activeTab === "retains" ? (
        retainEntries.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border/80 bg-muted/20 px-4 py-8 text-center">
            <Icon
              name="Database"
              className="mx-auto mb-2 size-5 text-muted-foreground/70"
              aria-hidden
            />
            <p className="text-xs font-medium text-foreground">
              No retained turns queued for this thread yet
            </p>
            <p className="mt-1 text-[11px] text-muted-foreground">
              {resolved?.enabled && resolved?.autoRetain && activeRetainBanks.length > 0
                ? "Completed turns are captured automatically when the thread finishes, or click Retain turn above."
                : "Enable Auto-Retain and select at least one Retain bank to save turns automatically."}
            </p>
          </div>
        ) : (
          <div className="space-y-2.5">
            {retainEntries.map((item) => {
              const { delivery } = item;
              const meta = retainStatusMeta(delivery.status);
              const expanded = Boolean(expandedRetainIds[item.id]);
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
              const displayTime =
                delivery.status === "sent" ? delivery.sentAt : item.createdAt;
              return (
                <div
                  key={item.id}
                  className="overflow-hidden rounded-lg border border-border/70 bg-card"
                >
                  <div className="flex items-start justify-between gap-2 px-3 py-2.5">
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedRetainIds((prev) => ({
                          ...prev,
                          [item.id]: !prev[item.id],
                        }))
                      }
                      className="min-w-0 flex-1 cursor-pointer space-y-1 text-left"
                    >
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
                        <span className="rounded border border-border/60 bg-muted/35 px-1.5 py-0.5 font-mono text-[10px] text-foreground">
                          {formatBankRefLabel(item.bankRef, servers)}
                        </span>
                        <span className="rounded border border-border/60 bg-background px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                          {item.updateMode}
                        </span>
                        <span className="font-mono text-[10px] text-muted-foreground">
                          {item.contentChars.toLocaleString()} chars · {delivery.attempts}/{delivery.maxAttempts}
                        </span>
                        {item.redactionCount > 0 ? (
                          <Badge
                            variant="outline"
                            className="h-4 border-amber-500/40 px-1.5 text-[10px] font-normal text-amber-700 dark:text-amber-400"
                          >
                            {item.redactionCount} redacted
                          </Badge>
                        ) : null}
                      </div>
                      <div className="flex flex-wrap items-center gap-1 text-[10px] text-muted-foreground">
                        {item.tags.map((tag) => (
                          <span
                            key={tag}
                            className="rounded bg-muted/60 px-1 py-0.25 font-mono"
                          >
                            {tag}
                          </span>
                        ))}
                      </div>
                      {deliveryError ? (
                        <p className="text-[11px] text-destructive">{deliveryError}</p>
                      ) : null}
                    </button>

                    <div className="flex shrink-0 items-center gap-1.5 text-[10px] text-muted-foreground">
                      {canRetry ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={retryingId === item.id}
                          className="h-6 px-2 text-[11px]"
                          onClick={() => void handleRetryRetain(item)}
                        >
                          Retry
                        </Button>
                      ) : null}
                      <span>{formatRelativeTime(displayTime)}</span>
                    </div>
                  </div>

                  {expanded ? (
                    <div className="border-t border-border/60 bg-muted/15 px-3 py-2.5">
                      <pre className="max-h-60 overflow-auto whitespace-pre-wrap rounded border border-border/60 bg-background p-2 font-mono text-[11px] leading-relaxed text-foreground">
                        {formatRetainPayloadForDisplay(item.content)}
                      </pre>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )
      ) : entries.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border/80 bg-muted/20 px-4 py-8 text-center">
          <Icon
            name="ScanSearch"
            className="mx-auto mb-2 size-5 text-muted-foreground/70"
            aria-hidden
          />
          <p className="text-xs font-medium text-foreground">
            No auto-recall runs recorded on this thread yet
          </p>
          <p className="mt-1 text-[11px] text-muted-foreground">
            {resolved?.enabled && resolved?.autoRecall && activeRecallBanks.length > 0
              ? "Send a message in this thread to inspect recalled memories, dedupe counts, scores, and latency."
              : "Enable Hindsight Auto-Recall and choose at least one Recall bank to see injected context here."}
          </p>
        </div>
      ) : (
        <div className="space-y-2.5">
          {entries.map((entry) => {
            const meta = statusMeta(entry.status);
            const isExpanded = Boolean(expandedIds[entry.id]);
            const showRaw = Boolean(rawBlockIds[entry.id]);
            return (
              <div
                key={entry.id}
                className="overflow-hidden rounded-lg border border-border/70 bg-card"
              >
                <button
                  type="button"
                  onClick={() =>
                    setExpandedIds((prev) => ({
                      ...prev,
                      [entry.id]: !prev[entry.id],
                    }))
                  }
                  className="flex w-full cursor-pointer items-start justify-between gap-2 px-3 py-2.5 text-left transition-colors hover:bg-muted/35"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge
                        variant="outline"
                        className={cn("h-4 px-1.5 text-[10px] font-normal", meta.className)}
                      >
                        {meta.label}
                      </Badge>
                      <span className="text-[11px] font-medium text-foreground">
                        {modeLabel(entry.mode)}
                      </span>
                      <span className="text-[10px] text-muted-foreground">
                        {entry.budget} · {entry.latencyMs} ms
                        {entry.status === "injected" &&
                        entry.warmLatencyMs != null &&
                        entry.warmLatencyMs !== entry.latencyMs
                          ? ` (${(entry.warmLatencyMs / 1000).toFixed(1)}s warm)`
                          : ""}
                      </span>
                      {entry.injectedCount > 0 ? (
                        <span
                          className={cn(
                            "text-[10px]",
                            entry.status === "injected" ||
                              entry.status === "steered" ||
                              entry.status === "prewarmed"
                              ? "text-emerald-700 dark:text-emerald-400"
                              : "text-muted-foreground",
                          )}
                        >
                          {entry.injectedCount}{" "}
                          {entry.status === "injected"
                            ? "injected"
                            : entry.status === "steered"
                              ? "injected mid-turn"
                              : entry.status === "prewarmed"
                                ? "cached"
                                : "unused"}
                        </span>
                      ) : null}
                      {entry.dedupedCount > 0 ? (
                        <span className="text-[10px] text-muted-foreground">
                          · {entry.dedupedCount} deduped
                        </span>
                      ) : null}
                      {entry.droppedLowScoreCount > 0 ? (
                        <span className="text-[10px] text-muted-foreground">
                          · {entry.droppedLowScoreCount} filtered
                        </span>
                      ) : null}
                    </div>
                    <p className="line-clamp-2 text-xs text-muted-foreground">
                      {entry.query || "(empty query)"}
                    </p>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5 pt-0.5 text-[10px] text-muted-foreground">
                    <span>{formatRelativeTime(entry.createdAt)}</span>
                    <Icon
                      name={isExpanded ? "ChevronUp" : "ChevronDown"}
                      className="size-3.5"
                      aria-hidden
                    />
                  </div>
                </button>

                {isExpanded ? (
                  <div className="space-y-2.5 border-t border-border/60 bg-muted/15 px-3 py-2.5 text-xs">
                    {entry.banks.length > 0 ? (
                      <div className="flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
                        <span>Banks:</span>
                        {entry.banks.map((ref) => (
                          <span
                            key={ref}
                            className="rounded border border-border/60 bg-background px-1.5 py-0.5 font-mono text-[10px] text-foreground"
                          >
                            {formatBankRefLabel(ref, servers)}
                          </span>
                        ))}
                      </div>
                    ) : null}

                    {entry.error ? (
                      <div className="rounded border border-destructive/40 bg-destructive/5 px-2.5 py-1.5 text-[11px] text-destructive">
                        {entry.error}
                      </div>
                    ) : null}

                    {entry.items.length > 0 ? (
                      <div className="space-y-1.5">
                        {entry.items.map((item, idx) => {
                          const dateStr =
                            formatShortDate(item.occurredStart) ??
                            formatShortDate(item.mentionedAt);
                          const isDelivered =
                            entry.status === "injected" || entry.status === "steered";
                          const isQueued = entry.status === "prewarmed";
                          const itemLabel =
                            item.status === "injected"
                              ? isDelivered
                                ? "injected"
                                : isQueued
                                  ? "cached"
                                  : "unused"
                              : item.status;
                          const itemBadgeClass =
                            item.status === "injected"
                              ? isDelivered
                                ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400"
                                : isQueued
                                  ? "bg-indigo-500/15 text-indigo-700 dark:text-indigo-400"
                                  : "bg-muted text-muted-foreground"
                              : item.status === "deduped"
                                ? "bg-amber-500/15 text-amber-700 dark:text-amber-400"
                                : "bg-muted text-muted-foreground";
                          return (
                            <div
                              key={`${item.id || idx}-${item.bankRef}`}
                              className={cn(
                                "rounded border px-2.5 py-2",
                                item.status === "injected" && (isDelivered || isQueued)
                                  ? "border-border/70 bg-background"
                                  : "border-dashed border-border/50 bg-muted/20 opacity-70",
                              )}
                            >
                              <div className="mb-1 flex flex-wrap items-center gap-1.5 text-[10px] text-muted-foreground">
                                <span
                                  className={cn(
                                    "rounded px-1 py-0.25 font-medium",
                                    itemBadgeClass,
                                  )}
                                >
                                  {itemLabel}
                                </span>
                                <span className="font-mono text-foreground">
                                  {formatBankRefLabel(item.bankRef, servers)}
                                </span>
                                {item.score !== null ? (
                                  <span className="font-mono">
                                    score {item.score.toFixed(2)}
                                  </span>
                                ) : null}
                                {dateStr ? <span>{dateStr}</span> : null}
                                {item.provenance ? (
                                  <span className="font-mono">via {item.provenance}</span>
                                ) : null}
                              </div>
                              <p className="whitespace-pre-wrap text-xs leading-relaxed text-foreground">
                                {item.text}
                              </p>
                            </div>
                          );
                        })}
                      </div>
                    ) : null}

                    {entry.formattedText ? (
                      <div>
                        <button
                          type="button"
                          onClick={() =>
                            setRawBlockIds((prev) => ({
                              ...prev,
                              [entry.id]: !prev[entry.id],
                            }))
                          }
                          className="cursor-pointer text-[11px] font-medium text-muted-foreground hover:text-foreground"
                        >
                          {(() => {
                            const blockNoun =
                              entry.status === "injected" || entry.status === "steered"
                                ? "injected"
                                : entry.status === "prewarmed"
                                  ? "cached"
                                  : "unused";
                            return showRaw
                              ? `Hide ${blockNoun} agent-only block`
                              : `Show ${blockNoun} agent-only block (${entry.formattedText.length.toLocaleString()} chars)`;
                          })()}
                        </button>
                        {showRaw ? (
                          <pre className="mt-1.5 max-h-60 overflow-auto whitespace-pre-wrap rounded border border-border/60 bg-background p-2 font-mono text-[11px] leading-relaxed text-muted-foreground">
                            {entry.formattedText}
                          </pre>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
