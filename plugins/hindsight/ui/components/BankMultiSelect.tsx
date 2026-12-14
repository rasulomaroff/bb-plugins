import { useMemo, useState, type FormEvent } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import {
  formatBankRef,
  formatBankRefLabel,
  normalizeBankRefs,
  parseBankRef,
  type HindsightBank,
  type HindsightServerSummary,
} from "@/shared/types";

function formatFactCount(count: number | null): string | null {
  if (count === null) return null;
  if (count >= 1000) return `${(count / 1000).toFixed(count >= 10000 ? 0 : 1)}k`;
  return String(count);
}

export interface BankMultiSelectProps {
  label: string;
  selected: readonly string[];
  banks: readonly HindsightBank[];
  servers: readonly HindsightServerSummary[];
  defaultServerId?: string | null;
  /** When false in thread-override mode, trigger displays inherited default state. */
  isOverridden?: boolean;
  defaultBanks?: readonly string[];
  disabled?: boolean;
  busy?: boolean;
  compact?: boolean;
  align?: "start" | "center" | "end";
  onChange: (nextBanks: string[]) => void;
  onResetToDefault?: () => void;
  onRefreshBanks?: () => Promise<void>;
  quickAction?: { label: string; onClick: () => void };
}

interface BankGroup {
  serverId: string;
  serverName: string;
  isPrivate: boolean;
  items: HindsightBank[];
}

/**
 * Multi-bank picker supporting both single-server (flat list, plain bank IDs)
 * and multi-server (grouped by server with `<Server>/<bankId>` badges).
 */
export function BankMultiSelect({
  label,
  selected,
  banks,
  servers,
  defaultServerId = null,
  isOverridden,
  defaultBanks,
  disabled = false,
  busy = false,
  compact = false,
  align = "end",
  onChange,
  onResetToDefault,
  onRefreshBanks,
  quickAction,
}: BankMultiSelectProps) {
  const [open, setOpen] = useState(false);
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

  const serverNameMap = useMemo(() => {
    const map = new Map<string, HindsightServerSummary>();
    for (const s of servers) map.set(s.id, s);
    return map;
  }, [servers]);

  // Combine server-fetched banks with any selected/default custom refs so the
  // user can always see and toggle them even before a fetch.
  const allOptions = useMemo(() => {
    const byRef = new Map<string, HindsightBank>();
    for (const bank of banks) {
      byRef.set(bank.bankRef, bank);
    }
    const extraRefs = normalizeBankRefs(
      [...normalizedSelected, ...(defaultBanks ?? [])],
      fallbackServerId,
    );
    for (const ref of extraRefs) {
      if (!byRef.has(ref)) {
        const parsed = parseBankRef(ref, fallbackServerId);
        const serverId = parsed?.serverId ?? fallbackServerId ?? "default";
        const bankId = parsed?.bankId ?? ref;
        byRef.set(ref, {
          serverId,
          bankId,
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
  }, [banks, normalizedSelected, defaultBanks, fallbackServerId]);

  const groupedOptions = useMemo((): BankGroup[] => {
    const q = filter.trim().toLowerCase();
    const filtered = q
      ? allOptions.filter((b) => {
          const serverName = serverNameMap.get(b.serverId)?.name ?? b.serverId;
          return (
            b.bankId.toLowerCase().includes(q) ||
            b.bankRef.toLowerCase().includes(q) ||
            serverName.toLowerCase().includes(q) ||
            (b.name?.toLowerCase().includes(q) ?? false) ||
            (b.displayAlias?.toLowerCase().includes(q) ?? false)
          );
        })
      : allOptions;

    const groupsMap = new Map<string, HindsightBank[]>();
    for (const bank of filtered) {
      const list = groupsMap.get(bank.serverId);
      if (list) list.push(bank);
      else groupsMap.set(bank.serverId, [bank]);
    }

    const orderedServerIds = [
      ...servers.map((s) => s.id),
      ...Array.from(groupsMap.keys()).filter((id) => !serverNameMap.has(id)),
    ];

    const groups: BankGroup[] = [];
    for (const serverId of orderedServerIds) {
      const items = groupsMap.get(serverId);
      if (!items || items.length === 0) continue;
      items.sort((a, b) => a.bankId.localeCompare(b.bankId));
      const meta = serverNameMap.get(serverId);
      groups.push({
        serverId,
        serverName: meta?.name ?? serverId,
        isPrivate: meta?.isPrivate ?? false,
        items,
      });
    }
    return groups;
  }, [allOptions, filter, servers, serverNameMap]);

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

  const inheritingDefault = isOverridden === false;
  const displayList = normalizedSelected;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={disabled || busy}
          aria-label={label}
          className={cn(
            "justify-between gap-1.5 font-normal",
            compact
              ? "h-7 max-w-[10.5rem] px-2 text-xs"
              : "h-8 min-w-[11rem] max-w-[19rem] px-2.5 text-xs",
          )}
        >
          <span className="flex min-w-0 items-center gap-1 truncate">
            {inheritingDefault ? (
              <span className="truncate text-muted-foreground">
                {displayList.length === 0
                  ? "Default (none)"
                  : `Default (${displayList
                      .slice(0, 2)
                      .map((ref) => formatBankRefLabel(ref, servers))
                      .join(", ")}${displayList.length > 2 ? ` +${displayList.length - 2}` : ""})`}
              </span>
            ) : displayList.length === 0 ? (
              <span className="truncate text-muted-foreground">None selected</span>
            ) : (
              <>
                {displayList.slice(0, 2).map((ref) => (
                  <Badge
                    key={ref}
                    variant="secondary"
                    className="max-w-[7.5rem] truncate px-1.5 py-0 font-mono text-[11px] font-normal"
                  >
                    {formatBankRefLabel(ref, servers)}
                  </Badge>
                ))}
                {displayList.length > 2 ? (
                  <span className="shrink-0 text-[11px] text-muted-foreground">
                    +{displayList.length - 2}
                  </span>
                ) : null}
              </>
            )}
          </span>
          <Icon
            name="ChevronDown"
            className="size-3.5 shrink-0 text-muted-foreground"
            aria-hidden
          />
        </Button>
      </PopoverTrigger>
      <PopoverContent align={align} mobileTitle={label} className="w-72 p-3">
        <div className="space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-foreground">{label}</span>
            {onRefreshBanks ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-6 gap-1 px-1.5 text-xs text-muted-foreground hover:text-foreground"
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
          </div>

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
            <p className="rounded-md border border-dashed border-border px-2.5 py-3 text-center text-xs text-muted-foreground">
              {allOptions.length === 0
                ? "No banks cached yet. Add a server & fetch banks in Settings, or type a bank ID below."
                : "No banks match that filter."}
            </p>
          ) : (
            <div className="max-h-52 space-y-2 overflow-y-auto pr-0.5">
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
                    const subtitle =
                      bank.name && bank.name !== bank.bankId
                        ? bank.name
                        : bank.displayAlias && bank.displayAlias !== bank.bankId
                          ? bank.displayAlias
                          : null;
                    const facts = formatFactCount(bank.factCount);
                    return (
                      <label
                        key={bank.bankRef}
                        className={cn(
                          "flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-xs transition-colors hover:bg-muted/60",
                          checked && "bg-muted/40",
                        )}
                      >
                        <Checkbox
                          checked={checked}
                          onCheckedChange={() => toggleBank(bank.bankRef)}
                          aria-label={`Toggle bank ${formatBankRefLabel(bank.bankRef, servers)}`}
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate font-mono text-foreground">
                            {bank.bankId}
                          </span>
                          {subtitle ? (
                            <span className="block truncate text-[11px] text-muted-foreground">
                              {subtitle}
                            </span>
                          ) : null}
                        </span>
                        {facts !== null ? (
                          <span className="shrink-0 text-[11px] text-muted-foreground">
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

          <form onSubmit={addCustomBank} className="flex items-center gap-1.5 pt-1">
            <Input
              value={customBank}
              onChange={(event) => setCustomBank(event.target.value)}
              placeholder={multiServer ? "bank or server/bank…" : "Add custom bank ID…"}
              aria-label="Custom bank ID"
              className="h-7 flex-1 font-mono text-xs"
            />
            <Button
              type="submit"
              variant="secondary"
              size="sm"
              className="h-7 px-2 text-xs"
              disabled={customBank.trim() === ""}
            >
              Add
            </Button>
          </form>

          {(onResetToDefault && isOverridden) || quickAction || displayList.length > 0 ? (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2">
              <div className="flex items-center gap-1.5">
                {onResetToDefault && isOverridden ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-6 px-2 text-xs text-muted-foreground hover:text-foreground"
                    onClick={() => {
                      onResetToDefault();
                      setOpen(false);
                    }}
                  >
                    Use default
                  </Button>
                ) : null}
                {quickAction ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-6 px-2 text-xs text-muted-foreground hover:text-foreground"
                    onClick={quickAction.onClick}
                  >
                    {quickAction.label}
                  </Button>
                ) : null}
              </div>
              {displayList.length > 0 ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-xs text-muted-foreground hover:text-foreground"
                  onClick={() => onChange([])}
                >
                  Clear
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  );
}
