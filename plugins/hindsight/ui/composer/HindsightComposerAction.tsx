import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  experimental_useAppPanel,
  useComposer,
  useRealtime,
  useRpc,
  useSdk,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { HindsightRpcContract } from "@/shared/rpc";
import {
  formatAutoRecallModeLabel,
  formatBankRef,
  formatBankRefLabel,
  formatThreadSummary,
  hasFirstTurnWaitBehavior,
  normalizeBankRefs,
  parseBankRef,
  REALTIME_CHANNELS,
  type AutoRecallConfig,
  type GlobalDefaults,
  type HindsightBank,
  type HindsightServerSummary,
  type ResolvedThreadConfig,
  type ThreadOverridesPatch,
} from "@/shared/types";
import { HindsightMark } from "../components/HindsightMark";

type ComposerTarget =
  | { kind: "thread"; threadId: string }
  | { kind: "new-thread"; projectId: string | null };

interface ComposerConfigState {
  resolved: ResolvedThreadConfig;
  defaults: GlobalDefaults;
  autoRecall: AutoRecallConfig;
  isPendingFirstTurn: boolean;
  isChildThread: boolean;
  servers: HindsightServerSummary[];
  banks: HindsightBank[];
  recallNextTurn: boolean;
}

function formatFactCount(count: number | null): string | null {
  if (count === null) return null;
  if (count >= 1000) return `${(count / 1000).toFixed(count >= 10000 ? 0 : 1)}k`;
  return String(count);
}

function applyOptimisticPatch(
  prev: ComposerConfigState,
  patch: ThreadOverridesPatch,
): ComposerConfigState {
  const nextResolved: ResolvedThreadConfig = {
    ...prev.resolved,
    overridden: { ...prev.resolved.overridden },
  };
  if (patch.enabled !== undefined) {
    nextResolved.enabled = patch.enabled === null ? true : patch.enabled;
    nextResolved.overridden.enabled = patch.enabled !== null;
  }
  if (patch.autoRecall !== undefined) {
    nextResolved.autoRecall =
      patch.autoRecall === null ? prev.defaults.autoRecall : patch.autoRecall;
    nextResolved.overridden.autoRecall = patch.autoRecall !== null;
  }
  if (patch.autoRetain !== undefined) {
    nextResolved.autoRetain =
      patch.autoRetain === null ? prev.defaults.autoRetain : patch.autoRetain;
    nextResolved.overridden.autoRetain = patch.autoRetain !== null;
  }
  if (patch.recallBanks !== undefined) {
    nextResolved.recallBanks =
      patch.recallBanks === null ? [...prev.defaults.defaultRecallBanks] : [...patch.recallBanks];
    nextResolved.overridden.recallBanks = patch.recallBanks !== null;
  }
  if (patch.retainBanks !== undefined) {
    nextResolved.retainBanks =
      patch.retainBanks === null ? [...prev.defaults.defaultRetainBanks] : [...patch.retainBanks];
    nextResolved.overridden.retainBanks = patch.retainBanks !== null;
  }
  if (patch.firstTurnWait !== undefined) {
    const defaultFirstTurnWait = prev.isChildThread
      ? prev.autoRecall.applyFirstTurnWaitToChildThreads
      : true;
    nextResolved.firstTurnWait =
      patch.firstTurnWait === null ? defaultFirstTurnWait : patch.firstTurnWait;
    nextResolved.overridden.firstTurnWait = patch.firstTurnWait !== null;
  }
  nextResolved.hasAnyOverride =
    nextResolved.overridden.enabled ||
    nextResolved.overridden.autoRecall ||
    nextResolved.overridden.autoRetain ||
    nextResolved.overridden.recallBanks ||
    nextResolved.overridden.retainBanks ||
    nextResolved.overridden.firstTurnWait;

  return { ...prev, resolved: nextResolved };
}

function useComposerHindsightConfig(target: ComposerTarget | null) {
  const rpc = useRpc<HindsightRpcContract>();
  const [data, setData] = useState<ComposerConfigState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [resetting, setResetting] = useState(false);
  const mutationSeqRef = useRef(0);
  const suppressRealtimeUntilRef = useRef(0);

  const targetKey =
    target?.kind === "thread"
      ? `thread:${target.threadId}`
      : target?.kind === "new-thread"
        ? `new-thread:${target.projectId ?? ""}`
        : null;

  const reload = useCallback(async () => {
    if (!target) return;
    const seqAtStart = mutationSeqRef.current;
    try {
      const next =
        target.kind === "thread"
          ? await rpc.call("getThreadConfig", { threadId: target.threadId })
          : await rpc.call("getNewThreadConfig", { projectId: target.projectId });
      // Ignore stale reload if a newer local mutation started while this fetch was in flight.
      if (mutationSeqRef.current !== seqAtStart) return;
      setData({
        resolved: next.resolved,
        defaults: next.defaults,
        autoRecall: next.autoRecall,
        isPendingFirstTurn:
          "isPendingFirstTurn" in next ? Boolean(next.isPendingFirstTurn) : true,
        isChildThread:
          "isChildThread" in next ? Boolean(next.isChildThread) : false,
        servers: next.servers,
        banks: next.banks,
        recallNextTurn: "recallNextTurn" in next ? Boolean(next.recallNextTurn) : false,
      });
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rpc, targetKey]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useRealtime(REALTIME_CHANNELS.STATE_UPDATED, () => {
    if (Date.now() < suppressRealtimeUntilRef.current) return;
    void reload();
  });

  useRealtime(REALTIME_CHANNELS.THREAD_CONFIG_UPDATED, (payload) => {
    if (Date.now() < suppressRealtimeUntilRef.current) return;
    if (
      target?.kind === "thread" &&
      payload &&
      typeof payload === "object" &&
      (payload as { threadId?: string }).threadId === target.threadId
    ) {
      void reload();
    }
  });

  const patchOverrides = useCallback(
    async (patch: ThreadOverridesPatch) => {
      if (!target) return;
      const mySeq = ++mutationSeqRef.current;
      suppressRealtimeUntilRef.current = Date.now() + 500;
      let snapshot: ComposerConfigState | null = null;
      setData((prev) => {
        snapshot = prev;
        return prev ? applyOptimisticPatch(prev, patch) : prev;
      });
      try {
        const next =
          target.kind === "thread"
            ? await rpc.call("updateThreadOverrides", {
                threadId: target.threadId,
                patch,
              })
            : await rpc.call("updateNewThreadOverrides", {
                projectId: target.projectId,
                patch,
              });
        if (mutationSeqRef.current !== mySeq) return;
        setData({
          resolved: next.resolved,
          defaults: next.defaults,
          autoRecall: next.autoRecall,
          isPendingFirstTurn:
            "isPendingFirstTurn" in next ? Boolean(next.isPendingFirstTurn) : true,
          isChildThread:
            "isChildThread" in next ? Boolean(next.isChildThread) : false,
          servers: next.servers,
          banks: next.banks,
          recallNextTurn: "recallNextTurn" in next ? Boolean(next.recallNextTurn) : false,
        });
        setError(null);
      } catch (cause) {
        if (mutationSeqRef.current === mySeq && snapshot) {
          setData(snapshot);
        }
        toast.error(
          cause instanceof Error ? cause.message : "Failed to update Hindsight settings",
        );
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rpc, targetKey],
  );

  const resetOverrides = useCallback(async () => {
    if (!target) return;
    const mySeq = ++mutationSeqRef.current;
    suppressRealtimeUntilRef.current = Date.now() + 500;
    setResetting(true);
    try {
      const next =
        target.kind === "thread"
          ? await rpc.call("resetThreadOverrides", { threadId: target.threadId })
          : await rpc.call("resetNewThreadOverrides", { projectId: target.projectId });
      if (mutationSeqRef.current !== mySeq) return;
      setData({
        resolved: next.resolved,
        defaults: next.defaults,
        autoRecall: next.autoRecall,
        isPendingFirstTurn:
          "isPendingFirstTurn" in next ? Boolean(next.isPendingFirstTurn) : true,
        isChildThread:
          "isChildThread" in next ? Boolean(next.isChildThread) : false,
        servers: next.servers,
        banks: next.banks,
        recallNextTurn: "recallNextTurn" in next ? Boolean(next.recallNextTurn) : false,
      });
      setError(null);
      toast.success("Hindsight settings reset to defaults");
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : "Failed to reset Hindsight settings");
    } finally {
      setResetting(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rpc, targetKey]);

  const refreshBanks = useCallback(async () => {
    try {
      const res = await rpc.call("fetchBanks", null);
      if (!res.ok) {
        toast.error("One or more Hindsight servers could not be reached");
      }
      await reload();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : "Failed to fetch banks");
    }
  }, [rpc, reload]);

  const setRecallNextTurn = useCallback(
    async (enabled: boolean) => {
      if (!target) return;
      const mySeq = ++mutationSeqRef.current;
      suppressRealtimeUntilRef.current = Date.now() + 500;
      let prevArmed = false;
      setData((prev) => {
        if (!prev) return prev;
        prevArmed = prev.recallNextTurn;
        return { ...prev, recallNextTurn: enabled };
      });
      try {
        const res =
          target.kind === "thread"
            ? await rpc.call("setThreadRecallNextTurn", {
                threadId: target.threadId,
                enabled,
              })
            : await rpc.call("setNewThreadRecallNextTurn", {
                projectId: target.projectId,
                enabled,
              });
        if (mutationSeqRef.current !== mySeq) return;
        setData((prev) => (prev ? { ...prev, recallNextTurn: res.recallNextTurn } : prev));
      } catch (cause) {
        if (mutationSeqRef.current === mySeq) {
          setData((prev) => (prev ? { ...prev, recallNextTurn: prevArmed } : prev));
        }
        toast.error(
          cause instanceof Error ? cause.message : "Failed to toggle one-shot recall",
        );
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rpc, targetKey],
  );

  return {
    data,
    error,
    resetting,
    reload,
    patchOverrides,
    resetOverrides,
    refreshBanks,
    setRecallNextTurn,
  };
}

interface InlineBankPickerProps {
  label: string;
  selected: readonly string[];
  banks: readonly HindsightBank[];
  servers: readonly HindsightServerSummary[];
  defaultServerId: string | null;
  expanded: boolean;
  onToggleExpand: () => void;
  isOverridden: boolean;
  disabled?: boolean;
  busy?: boolean;
  onChange: (nextBanks: string[]) => void;
  onRefreshBanks?: () => Promise<void>;
  quickAction?: { label: string; onClick: () => void };
}

interface InlineBankGroup {
  serverId: string;
  serverName: string;
  isPrivate: boolean;
  items: HindsightBank[];
}

/**
 * Inline expandable multi-bank checklist embedded directly inside the composer
 * popover — groups cleanly by server when 2+ servers exist, flat on 1 server.
 */
function InlineBankPicker({
  label,
  selected,
  banks,
  servers,
  defaultServerId,
  expanded,
  onToggleExpand,
  isOverridden,
  disabled = false,
  busy = false,
  onChange,
  onRefreshBanks,
  quickAction,
}: InlineBankPickerProps) {
  const [filter, setFilter] = useState("");
  const [customBank, setCustomBank] = useState("");
  const [refreshing, setRefreshing] = useState(false);

  const fallbackServerId =
    defaultServerId ?? servers.find((s) => s.isDefault)?.id ?? servers[0]?.id ?? null;
  const multiServer = servers.length > 1;

  const normalizedSelected = useMemo(
    () => normalizeBankRefs(selected, fallbackServerId),
    [selected, fallbackServerId],
  );
  const selectedSet = useMemo(() => new Set(normalizedSelected), [normalizedSelected]);

  const serverMap = useMemo(() => {
    const map = new Map<string, HindsightServerSummary>();
    for (const s of servers) map.set(s.id, s);
    return map;
  }, [servers]);

  const allOptions = useMemo(() => {
    const byRef = new Map<string, HindsightBank>();
    for (const bank of banks) {
      byRef.set(bank.bankRef, bank);
    }
    for (const ref of normalizedSelected) {
      if (!byRef.has(ref)) {
        const parsed = parseBankRef(ref, fallbackServerId);
        byRef.set(ref, {
          serverId: parsed?.serverId ?? fallbackServerId ?? "default",
          bankId: parsed?.bankId ?? ref,
          bankRef: ref,
          disabled: false,
          name: null,
          mission: null,
          factCount: null,
          displayAlias: null,
          updatedAt: null,
          lastWriteAt: null,
        });
      }
    }
    return Array.from(byRef.values());
  }, [banks, normalizedSelected, fallbackServerId]);

  const groupedOptions = useMemo((): InlineBankGroup[] => {
    const q = filter.trim().toLowerCase();
    const filtered = q
      ? allOptions.filter((b) => {
          const serverName = serverMap.get(b.serverId)?.name ?? b.serverId;
          return (
            b.bankId.toLowerCase().includes(q) ||
            b.bankRef.toLowerCase().includes(q) ||
            serverName.toLowerCase().includes(q) ||
            (b.name?.toLowerCase().includes(q) ?? false) ||
            (b.displayAlias?.toLowerCase().includes(q) ?? false)
          );
        })
      : allOptions;

    const byServer = new Map<string, HindsightBank[]>();
    for (const bank of filtered) {
      const list = byServer.get(bank.serverId);
      if (list) list.push(bank);
      else byServer.set(bank.serverId, [bank]);
    }

    const orderedServerIds = [
      ...servers.map((s) => s.id),
      ...Array.from(byServer.keys()).filter((id) => !serverMap.has(id)),
    ];

    const groups: InlineBankGroup[] = [];
    for (const serverId of orderedServerIds) {
      const items = byServer.get(serverId);
      if (!items || items.length === 0) continue;
      items.sort((a, b) => a.bankId.localeCompare(b.bankId));
      const meta = serverMap.get(serverId);
      groups.push({
        serverId,
        serverName: meta?.name ?? serverId,
        isPrivate: meta?.isPrivate ?? false,
        items,
      });
    }
    return groups;
  }, [allOptions, filter, servers, serverMap]);

  function toggleBank(bankRef: string) {
    if (selectedSet.has(bankRef)) {
      onChange(normalizedSelected.filter((ref) => ref !== bankRef));
    } else {
      onChange(normalizeBankRefs([...normalizedSelected, bankRef], fallbackServerId));
    }
  }

  function addCustomBank(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = customBank.trim();
    if (!trimmed) return;
    const nextRef = trimmed.includes("/")
      ? trimmed
      : fallbackServerId
        ? formatBankRef(fallbackServerId, trimmed)
        : trimmed;
    onChange(normalizeBankRefs([...normalizedSelected, nextRef], fallbackServerId));
    setCustomBank("");
  }

  async function handleRefresh() {
    if (!onRefreshBanks || refreshing) return;
    setRefreshing(true);
    try {
      await onRefreshBanks();
    } finally {
      setRefreshing(false);
    }
  }

  return (
    <div className="rounded-md border border-border/70 bg-muted/20">
      <button
        type="button"
        disabled={disabled}
        onClick={onToggleExpand}
        aria-expanded={expanded}
        className="flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-muted/50 disabled:cursor-not-allowed"
      >
        <span className="flex shrink-0 items-center gap-1.5 whitespace-nowrap text-muted-foreground">
          <span>{label}</span>
          {isOverridden ? (
            <Badge variant="outline" className="h-4 shrink-0 px-1 text-[10px] font-normal">
              custom
            </Badge>
          ) : null}
        </span>

        <span className="flex min-w-0 flex-1 items-center justify-end gap-1">
          {normalizedSelected.length === 0 ? (
            <span className="truncate text-[11px] text-amber-600 dark:text-amber-400">
              None
            </span>
          ) : (
            <>
              {normalizedSelected.slice(0, 2).map((ref) => {
                const display = formatBankRefLabel(ref, servers);
                return (
                  <Badge
                    key={ref}
                    variant="secondary"
                    title={display}
                    className={cn(
                      "min-w-0 overflow-hidden px-1.5 py-0 font-mono text-[10px] font-normal",
                      normalizedSelected.length === 1 ? "max-w-full" : "max-w-[7rem]",
                    )}
                  >
                    <span className="truncate">{display}</span>
                  </Badge>
                );
              })}
              {normalizedSelected.length > 2 ? (
                <span className="shrink-0 text-[10px] text-muted-foreground">
                  +{normalizedSelected.length - 2}
                </span>
              ) : null}
            </>
          )}
          <Icon
            name="ChevronDown"
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground transition-transform",
              expanded && "rotate-180",
            )}
            aria-hidden
          />
        </span>
      </button>

      {expanded ? (
        <div className="space-y-2 border-t border-border/60 p-2">
          {allOptions.length > 6 ? (
            <Input
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              placeholder="Filter banks…"
              aria-label={`Filter ${label}`}
              className="h-7 text-xs"
            />
          ) : null}

          {groupedOptions.length === 0 ? (
            <p className="rounded border border-dashed border-border px-2 py-2 text-center text-[11px] text-muted-foreground">
              {allOptions.length === 0
                ? "No banks cached yet. Fetch banks or type a bank ID below."
                : "No banks match that filter."}
            </p>
          ) : (
            <div className="max-h-40 space-y-1.5 overflow-y-auto pr-0.5">
              {groupedOptions.map((group) => (
                <div key={group.serverId} className="space-y-0.5">
                  {multiServer ? (
                    <div className="flex items-center justify-between px-1.5 pt-0.5 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                      <span className="truncate">{group.serverName}</span>
                      {group.isPrivate ? (
                        <span className="inline-flex items-center gap-0.5 normal-case tracking-normal text-muted-foreground/80">
                          <Icon name="Lock" className="size-2.5" aria-hidden />
                          Private
                        </span>
                      ) : null}
                    </div>
                  ) : null}
                  {group.items.map((bank) => {
                    const checked = selectedSet.has(bank.bankRef);
                    const facts = formatFactCount(bank.factCount);
                    return (
                      <label
                        key={bank.bankRef}
                        className={cn(
                          "flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-xs transition-colors hover:bg-muted/70",
                          checked && "bg-muted/50",
                        )}
                      >
                        <Checkbox
                          checked={checked}
                          disabled={busy || disabled}
                          onCheckedChange={() => toggleBank(bank.bankRef)}
                          aria-label={`Toggle bank ${formatBankRefLabel(bank.bankRef, servers)} for ${label}`}
                        />
                        <span className="min-w-0 flex-1 truncate font-mono text-foreground">
                          {bank.bankId}
                        </span>
                        {facts !== null ? (
                          <span className="shrink-0 text-[10px] text-muted-foreground">
                            {facts}
                          </span>
                        ) : null}
                      </label>
                    );
                  })}
                </div>
              ))}
            </div>
          )}

          <form onSubmit={addCustomBank} className="flex items-center gap-1.5">
            <Input
              value={customBank}
              onChange={(event) => setCustomBank(event.target.value)}
              placeholder={multiServer ? "bank or server/bank…" : "Custom bank ID…"}
              aria-label={`Custom bank ID for ${label}`}
              className="h-6 flex-1 font-mono text-[11px]"
            />
            <Button
              type="submit"
              variant="secondary"
              size="sm"
              className="h-6 px-2 text-[11px]"
              disabled={busy || disabled || customBank.trim() === ""}
            >
              Add
            </Button>
          </form>

          <div className="flex flex-wrap items-center justify-between gap-1.5 border-t border-border/50 pt-1.5">
            <div className="flex items-center gap-1">
              {onRefreshBanks ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 gap-1 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
                  disabled={refreshing}
                  onClick={() => void handleRefresh()}
                >
                  <Icon
                    name="ArrowReloadHorizontal"
                    className={cn("size-3", refreshing && "animate-spin")}
                    aria-hidden
                  />
                  {refreshing ? "Fetching…" : "Refresh"}
                </Button>
              ) : null}
              {quickAction ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
                  disabled={busy}
                  onClick={quickAction.onClick}
                >
                  {quickAction.label}
                </Button>
              ) : null}
            </div>
            {normalizedSelected.length > 0 ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-6 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
                disabled={busy}
                onClick={() => onChange([])}
              >
                Clear
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

let cachedClientIdentityPromise: Promise<{ label: string; kind: string } | null> | null =
  null;

function resolveCurrentClientIdentity(
  sdk: ReturnType<typeof useSdk>,
): Promise<{ label: string; kind: string } | null> {
  if (!cachedClientIdentityPromise) {
    cachedClientIdentityPromise = sdk.experimental_access
      .listCredentials()
      .then((res) => {
        const current = (res?.credentials ?? []).find((c) => c.current);
        if (current && current.label.trim()) {
          return { label: current.label.trim(), kind: current.kind };
        }
        return null;
      })
      .catch(() => null);
  }
  return cachedClientIdentityPromise;
}

/**
 * Report which connected BB client device is viewing/talking in this thread so
 * Auto-Retain can tag `{client}` separately from the `{machine}` execution host.
 */
function useReportActiveClient(threadId: string | null) {
  const rpc = useRpc<HindsightRpcContract>();
  const sdk = useSdk();
  const lastReportedRef = useRef<string | null>(null);

  useEffect(() => {
    if (!threadId) return;
    let cancelled = false;
    void resolveCurrentClientIdentity(sdk).then((identity) => {
      if (cancelled || !identity) return;
      const key = `${threadId}:${identity.label}`;
      if (lastReportedRef.current === key) return;
      lastReportedRef.current = key;
      void rpc
        .call("reportThreadClient", {
          threadId,
          clientLabel: identity.label,
          clientKind: identity.kind,
        })
        .catch(() => {
          // Best-effort client attribution; backend also falls back to recent access credentials.
        });
    });
    return () => {
      cancelled = true;
    };
  }, [threadId, rpc, sdk]);
}

/** Crisp circular arrow wrapping the digit "1" for the one-shot composer recall button. */
function RecallOnceGlyph({ className }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <path
        d="M3.1 6.4A5.25 5.25 0 1 1 4.25 11.7"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <path
        d="M1.65 4.4L3.05 6.85L5.45 5.45"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M7.15 6.35L8.35 5.45V10.65M7.15 10.65H9.55"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * Composer toolbar action button displaying the Hindsight logo (plus a direct
 * one-click "Recall this turn" toggle button whenever Auto-Recall is off).
 *
 * Works in BOTH existing thread composers (`scope.kind === "thread"`) and the
 * New Thread window (`scope.kind === "new-thread"`), supporting multi-server
 * bank routing out of the box.
 */
export function HindsightComposerAction() {
  const composer = useComposer();
  const panel = experimental_useAppPanel();
  const target: ComposerTarget | null =
    composer.scope.kind === "thread"
      ? { kind: "thread", threadId: composer.scope.threadId }
      : composer.scope.kind === "new-thread"
        ? { kind: "new-thread", projectId: composer.scope.projectId }
        : null;

  useReportActiveClient(target?.kind === "thread" ? target.threadId : null);

  const [open, setOpen] = useState(false);
  const [expandedPicker, setExpandedPicker] = useState<"recall" | "retain" | null>(null);

  const {
    data,
    error,
    resetting,
    reload,
    patchOverrides,
    resetOverrides,
    refreshBanks,
    setRecallNextTurn,
  } = useComposerHindsightConfig(target);

  if (!target) return null;

  const isNewThread = target.kind === "new-thread";
  const resolved = data?.resolved ?? null;
  const servers = data?.servers ?? [];
  const isEnabled = resolved?.enabled ?? true;
  const hasOverrides = resolved?.hasAnyOverride ?? false;
  const serverConfigured = Boolean(data?.defaults.hasConfiguredServer);
  const isFirstTurnOnlyDone = Boolean(
    data &&
      data.autoRecall.schedule.kind === "first-turn-only" &&
      !data.isPendingFirstTurn,
  );
  const showOneShotButton = Boolean(
    resolved &&
      serverConfigured &&
      resolved.enabled &&
      (!resolved.autoRecall || isFirstTurnOnlyDone),
  );
  const hasRecallBanks = Boolean(resolved && resolved.recallBanks.length > 0);
  const recallNextTurn = Boolean(showOneShotButton && data?.recallNextTurn);
  const noBanksSelected =
    resolved !== null &&
    serverConfigured &&
    resolved.enabled &&
    resolved.recallBanks.length === 0 &&
    resolved.retainBanks.length === 0;

  const summary = resolved ? formatThreadSummary(resolved, servers) : "Hindsight";
  const tooltipText = !resolved
    ? "Hindsight memory settings"
    : !serverConfigured
      ? "Hindsight · No server added"
      : !resolved.enabled
        ? `Hindsight · Off${isNewThread ? " (new thread)" : ""}`
        : noBanksSelected
          ? "Hindsight · No bank selected"
          : `Hindsight · ${summary}${isNewThread ? " (new thread)" : ""}`;

  const oneShotTooltip = !hasRecallBanks
    ? "Select a Recall bank in Hindsight to recall on this turn"
    : recallNextTurn
      ? "Recall armed for next turn — click to cancel"
      : "Recall Hindsight memory for this turn (one-shot)";

  const sameBanks =
    resolved !== null &&
    resolved.recallBanks.length === resolved.retainBanks.length &&
    resolved.recallBanks.every((id, index) => id === resolved.retainBanks[index]);

  const indicatorDotClass = !isEnabled
    ? hasOverrides
      ? "bg-muted-foreground/70"
      : null
    : noBanksSelected
      ? "bg-amber-500"
      : hasOverrides
        ? "bg-primary"
        : null;

  return (
    <TooltipProvider delayDuration={300}>
      <div className="inline-flex items-center gap-0.5">
        {showOneShotButton ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label={oneShotTooltip}
                aria-pressed={recallNextTurn}
                disabled={!hasRecallBanks}
                onClick={() => void setRecallNextTurn(!recallNextTurn)}
                className={cn(
                  "h-7 gap-1 rounded-md px-1.5 transition-colors",
                  recallNextTurn
                    ? "border border-emerald-500/40 bg-emerald-500/15 text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-400"
                    : "text-muted-foreground hover:bg-accent hover:text-foreground",
                )}
              >
                <HindsightMark className="size-3.5" />
                <RecallOnceGlyph className="size-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top" sideOffset={6}>
              {oneShotTooltip}
            </TooltipContent>
          </Tooltip>
        ) : null}

        <Popover
          open={open}
          onOpenChange={(nextOpen) => {
            setOpen(nextOpen);
            if (nextOpen) {
              void reload();
            } else {
              setExpandedPicker(null);
            }
          }}
        >
          <Tooltip>
            <TooltipTrigger asChild>
              <PopoverTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label={tooltipText}
                  className={cn(
                    "relative size-7 rounded-md",
                    !isEnabled && "text-muted-foreground/55 hover:text-muted-foreground",
                    open && "bg-accent text-accent-foreground",
                  )}
                >
                  <HindsightMark className="size-4" />
                  {indicatorDotClass ? (
                    <span
                      className={cn(
                        "absolute right-1 top-1 size-1.5 rounded-full",
                        indicatorDotClass,
                      )}
                      aria-hidden
                    />
                  ) : null}
                </Button>
              </PopoverTrigger>
            </TooltipTrigger>
            {!open ? (
              <TooltipContent side="top" sideOffset={6}>
                {tooltipText}
              </TooltipContent>
            ) : null}
          </Tooltip>

          <PopoverContent
            side="top"
            align="end"
            sideOffset={8}
            className="w-[348px] p-3"
            onClick={(event) => event.stopPropagation()}
            onMouseDown={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
          >
            <div className="space-y-3">
              {/* Header */}
              <div className="flex items-center justify-between gap-2 border-b border-border/70 pb-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  <HindsightMark className="size-4 shrink-0 text-foreground" />
                  <span className="text-xs font-semibold text-foreground">Hindsight</span>
                  {resolved ? (
                    <Badge
                      variant={
                        !resolved.enabled
                          ? "outline"
                          : noBanksSelected
                            ? "outline"
                            : "secondary"
                      }
                      title={!resolved.enabled ? "Off" : noBanksSelected ? "No bank" : summary}
                      className={cn(
                        "h-4 max-w-[11rem] min-w-0 overflow-hidden px-1.5 text-[10px] font-normal",
                        noBanksSelected &&
                          "border-amber-500/50 text-amber-600 dark:text-amber-400",
                      )}
                    >
                      <span className="truncate">
                        {!resolved.enabled ? "Off" : noBanksSelected ? "No bank" : summary}
                      </span>
                    </Badge>
                  ) : null}
                </div>
                {resolved?.hasAnyOverride ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-6 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
                    disabled={resetting}
                    onClick={() => void resetOverrides()}
                  >
                    Reset
                  </Button>
                ) : null}
              </div>

              {error ? (
                <div className="flex items-center justify-between gap-2 text-xs text-destructive">
                  <span className="min-w-0 truncate">{error}</span>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    className="h-6 px-2 text-[11px]"
                    onClick={() => void reload()}
                  >
                    Retry
                  </Button>
                </div>
              ) : !data || !resolved ? (
                <div className="py-2 text-xs text-muted-foreground">Loading settings…</div>
              ) : (
                <div className="space-y-2.5 text-xs">
                  {!serverConfigured ? (
                    <div className="rounded-md border border-border/70 bg-muted/40 px-2.5 py-2 text-[11px] text-muted-foreground">
                      Add a Hindsight server in Settings → Plugins → Hindsight to connect.
                    </div>
                  ) : noBanksSelected ? (
                    <div className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-700 dark:text-amber-300">
                      <Icon name="AlertTriangle" className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                      <span>
                        No default banks selected yet. Pick banks below for this thread, or set defaults in Settings.
                      </span>
                    </div>
                  ) : null}

                  {/* Master session toggle */}
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="font-medium text-foreground">
                        {isNewThread ? "Enabled for new thread" : "Enabled for session"}
                      </div>
                      <div className="text-[11px] text-muted-foreground">
                        {resolved.enabled
                          ? "Tools, @mentions & sync active"
                          : isNewThread
                            ? "Will start with Hindsight paused"
                            : "Paused for this thread"}
                      </div>
                    </div>
                    <Switch
                      aria-label="Enable Hindsight for this session"
                      checked={resolved.enabled}
                      onCheckedChange={(checked) =>
                        void patchOverrides({ enabled: checked ? null : false })
                      }
                    />
                  </div>

                  {resolved.matchedRules.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
                      <Icon name="GitBranch" className="size-3 shrink-0" aria-hidden />
                      <span>
                        Matched{" "}
                        {resolved.matchedRules.length === 1 ? "rule:" : "rules:"}
                      </span>
                      {resolved.matchedRules.map((rule) => (
                        <Badge
                          key={rule.id}
                          variant="outline"
                          className="h-4 border-border/70 px-1.5 text-[10px] font-normal text-foreground"
                        >
                          {rule.name}
                        </Badge>
                      ))}
                    </div>
                  ) : null}

                  {/* Independent automation toggles + inline bank pickers */}
                  <div
                    className={cn(
                      "space-y-2.5 border-t border-border/60 pt-2.5 transition-opacity",
                      !resolved.enabled && "pointer-events-none opacity-45",
                    )}
                  >
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 text-muted-foreground">
                          <Icon name="hindsight/recall" className="size-3.5 shrink-0" aria-hidden />
                          <span>Auto-memory</span>
                          {resolved.overridden.autoRecall ? (
                            <Badge variant="outline" className="h-4 px-1 text-[10px] font-normal">
                              custom
                            </Badge>
                          ) : null}
                        </div>
                        <div className="pl-5 text-[10px] text-muted-foreground/80">
                          {isFirstTurnOnlyDone
                            ? `${formatAutoRecallModeLabel(data.autoRecall)} · Turn 1 done`
                            : formatAutoRecallModeLabel(data.autoRecall)}
                        </div>
                      </div>
                      <Switch
                        aria-label="Automatic memory injection for this session"
                        checked={resolved.autoRecall}
                        disabled={!resolved.enabled}
                        onCheckedChange={(checked) =>
                          void patchOverrides({
                            autoRecall:
                              resolved.matchedRules.length === 0 &&
                              checked === data.defaults.autoRecall
                                ? null
                                : checked,
                          })
                        }
                      />
                    </div>

                    <div className="flex items-center justify-between gap-3">
                      <div className="flex items-center gap-1.5 text-muted-foreground">
                        <Icon name="ArrowUp" className="size-3.5" aria-hidden />
                        <span>Auto-retain</span>
                        {resolved.overridden.autoRetain ? (
                          <Badge variant="outline" className="h-4 px-1 text-[10px] font-normal">
                            custom
                          </Badge>
                        ) : null}
                      </div>
                      <Switch
                        aria-label="Auto-retain for this session"
                        checked={resolved.autoRetain}
                        disabled={!resolved.enabled}
                        onCheckedChange={(checked) =>
                          void patchOverrides({
                            autoRetain:
                              resolved.matchedRules.length === 0 &&
                              checked === data.defaults.autoRetain
                                ? null
                                : checked,
                          })
                        }
                      />
                    </div>

                    {data.isPendingFirstTurn &&
                    resolved.autoRecall &&
                    hasFirstTurnWaitBehavior(data.autoRecall) ? (
                      <div className="flex items-center justify-between gap-3">
                        <div className="flex items-center gap-1.5 text-muted-foreground">
                          <Icon name="Clock" className="size-3.5" aria-hidden />
                          <span>First-turn wait</span>
                          {resolved.overridden.firstTurnWait ? (
                            <Badge variant="outline" className="h-4 px-1 text-[10px] font-normal">
                              custom
                            </Badge>
                          ) : null}
                        </div>
                        <Switch
                          aria-label="Wait for Hindsight memory on first turn"
                          checked={resolved.firstTurnWait}
                          disabled={!resolved.enabled}
                          onCheckedChange={(checked) => {
                            const inherited = data.isChildThread
                              ? data.autoRecall.applyFirstTurnWaitToChildThreads
                              : true;
                            void patchOverrides({
                              firstTurnWait:
                                resolved.matchedRules.length === 0 && checked === inherited
                                  ? null
                                  : checked,
                            });
                          }}
                        />
                      </div>
                    ) : null}

                    {/* Inline expandable bank pickers */}
                    <div className="space-y-1.5 border-t border-border/60 pt-2.5">
                      <InlineBankPicker
                        label="Recall from"
                        selected={resolved.recallBanks}
                        banks={data.banks}
                        servers={servers}
                        defaultServerId={data.defaults.defaultServerId}
                        expanded={expandedPicker === "recall"}
                        onToggleExpand={() =>
                          setExpandedPicker((cur) => (cur === "recall" ? null : "recall"))
                        }
                        isOverridden={resolved.overridden.recallBanks}
                        disabled={!resolved.enabled}
                        onChange={(recallBanks) => void patchOverrides({ recallBanks })}
                        onRefreshBanks={serverConfigured ? refreshBanks : undefined}
                        quickAction={
                          resolved.overridden.recallBanks
                            ? {
                                label: "Inherit",
                                onClick: () => void patchOverrides({ recallBanks: null }),
                              }
                            : undefined
                        }
                      />

                      <InlineBankPicker
                        label="Retain to"
                        selected={resolved.retainBanks}
                        banks={data.banks}
                        servers={servers}
                        defaultServerId={data.defaults.defaultServerId}
                        expanded={expandedPicker === "retain"}
                        onToggleExpand={() =>
                          setExpandedPicker((cur) => (cur === "retain" ? null : "retain"))
                        }
                        isOverridden={resolved.overridden.retainBanks}
                        disabled={!resolved.enabled}
                        onChange={(retainBanks) => void patchOverrides({ retainBanks })}
                        onRefreshBanks={serverConfigured ? refreshBanks : undefined}
                        quickAction={
                          resolved.overridden.retainBanks
                            ? {
                                label: "Inherit",
                                onClick: () => void patchOverrides({ retainBanks: null }),
                              }
                            : !sameBanks && resolved.recallBanks.length > 0
                              ? {
                                  label: "Match recall",
                                  onClick: () =>
                                    void patchOverrides({
                                      retainBanks: [...resolved.recallBanks],
                                    }),
                                }
                              : undefined
                        }
                      />
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-1.5 text-[11px] text-muted-foreground">
                    <span className="min-w-0 truncate">
                      {isNewThread
                        ? resolved.hasAnyOverride
                          ? "Staged for next thread."
                          : "Inherits defaults from Settings."
                        : resolved.hasAnyOverride
                          ? "Overrides apply to this thread."
                          : "Inherits defaults from Settings."}
                    </span>
                    {!isNewThread ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-6 shrink-0 gap-1 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
                        onClick={() => {
                          panel.openTab({
                            tab: {
                              id: "hindsight-memory",
                              context: { kind: "thread" },
                              availability: "action",
                            },
                          });
                          setOpen(false);
                        }}
                      >
                        <Icon name="Brain" className="size-3" aria-hidden />
                        Inspector
                      </Button>
                    ) : null}
                  </div>
                </div>
              )}
            </div>
          </PopoverContent>
        </Popover>
      </div>
    </TooltipProvider>
  );
}
