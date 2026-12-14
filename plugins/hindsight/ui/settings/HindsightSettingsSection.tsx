import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  experimental_ProviderIcon as ProviderIcon,
  experimental_useProviders,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  SettingsList,
  SettingsListItem,
  SettingsListMessage,
} from "@/components/ui/settings-section";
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
  ALL_RECALL_FACT_TYPES,
  buildAddServerInput,
  buildUpdateServerInput,
  DEFAULT_AUTO_RECALL_CONFIG,
  DEFAULT_AUTO_RETAIN_CONFIG,
  formatBankRefLabel,
  parseServerEndpointUrl,
  REALTIME_CHANNELS,
  RETAIN_TAG_PLACEHOLDERS,
  type AutoRecallConfig,
  type AutoRetainConfig,
  type HindsightBank,
  type HindsightBudget,
  type HindsightServerSummary,
  type MentionBankScope,
  type MentionFilterConfig,
  type MentionSourceId,
  type PluginStateResponse,
  type RecallFactType,
  type RecallSchedule,
  type RoutingRule,
  type SecretGuardMode,
  type SubsequentTurnsPolicy,
} from "@/shared/types";
import { BankMultiSelect } from "../components/BankMultiSelect";
import { HindsightMark } from "../components/HindsightMark";
import { RoutingRulesCard } from "./RoutingRulesCard";

function formatFactCount(count: number | null): string | null {
  if (count === null) return null;
  if (count >= 1000) return `${(count / 1000).toFixed(count >= 10000 ? 0 : 1)}k`;
  return String(count);
}

function formatCheckedAt(iso: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function formatDisplayHost(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.pathname && parsed.pathname !== "/"
      ? `${parsed.host}${parsed.pathname}`
      : parsed.host;
  } catch {
    return url;
  }
}

interface ServerFormValues {
  name: string;
  apiUrl: string;
  pinnedBankId: string;
  apiKey: string;
  clearApiKey: boolean;
  isDefault: boolean;
  isPrivate: boolean;
}

interface ServerEditorFormProps {
  mode: "add" | "edit";
  initial?: HindsightServerSummary;
  showDefaultToggle: boolean;
  busy: boolean;
  onSubmit: (values: ServerFormValues) => Promise<void>;
  onCancel?: () => void;
}

function ServerEditorForm({
  mode,
  initial,
  showDefaultToggle,
  busy,
  onSubmit,
  onCancel,
}: ServerEditorFormProps) {
  const [name, setName] = useState(initial?.name ?? "");
  const [apiUrl, setApiUrl] = useState(initial?.apiUrl ?? "");
  const [pinnedBankId, setPinnedBankId] = useState(initial?.pinnedBankId ?? "");
  const [apiKey, setApiKey] = useState("");
  const [clearApiKey, setClearApiKey] = useState(false);
  const [isDefault, setIsDefault] = useState(initial?.isDefault ?? false);
  const [isPrivate, setIsPrivate] = useState(initial?.isPrivate ?? false);

  const detectedUrlScope = apiUrl.trim() ? parseServerEndpointUrl(apiUrl) : null;

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!name.trim() || !apiUrl.trim()) return;
    await onSubmit({
      name: name.trim(),
      apiUrl: apiUrl.trim(),
      pinnedBankId: pinnedBankId.trim(),
      apiKey,
      clearApiKey,
      isDefault,
      isPrivate,
    });
  }

  return (
    <form
      onSubmit={(e) => void handleSubmit(e)}
      className="space-y-3 rounded-md border border-border/70 bg-muted/20 p-3"
    >
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        <div className="space-y-1">
          <label className="text-xs font-medium text-foreground">Server name</label>
          <Input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Cloud, Local, Work"
            disabled={busy}
            required
            className="h-8 text-xs"
          />
        </div>
        <div className="space-y-1">
          <label className="text-xs font-medium text-foreground">API URL</label>
          <Input
            value={apiUrl}
            onChange={(e) => setApiUrl(e.target.value)}
            placeholder="https://api.hindsight.vectorize.io or …/banks/<id>"
            disabled={busy}
            required
            className="h-8 font-mono text-xs"
          />
          {detectedUrlScope?.scopedBankId ? (
            <p className="text-[11px] text-muted-foreground">
              Single-bank URL detected → bank{" "}
              <span className="font-mono text-foreground">
                {detectedUrlScope.scopedBankId}
              </span>
            </p>
          ) : null}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <label className="text-xs font-medium text-foreground">
              API Key{" "}
              <span className="font-normal text-muted-foreground">(0600 file)</span>
            </label>
            {mode === "edit" && initial?.hasApiKey ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className={cn(
                  "h-5 px-1.5 text-[11px]",
                  clearApiKey
                    ? "text-destructive"
                    : "text-muted-foreground hover:text-foreground",
                )}
                disabled={busy}
                onClick={() => {
                  setClearApiKey((cur) => !cur);
                  setApiKey("");
                }}
              >
                {clearApiKey ? "Will clear key" : "Clear saved key"}
              </Button>
            ) : null}
          </div>
          <Input
            type="password"
            value={apiKey}
            onChange={(e) => {
              setApiKey(e.target.value);
              if (e.target.value) setClearApiKey(false);
            }}
            placeholder={
              mode === "edit" && initial?.hasApiKey
                ? clearApiKey
                  ? "Saved key will be removed on save"
                  : "Leave blank to keep existing key"
                : "Optional bearer token"
            }
            disabled={busy}
            autoComplete="off"
            className="h-8 font-mono text-xs"
          />
        </div>

        <div className="space-y-1">
          <label className="text-xs font-medium text-foreground">
            Pinned bank ID{" "}
            <span className="font-normal text-muted-foreground">(optional)</span>
          </label>
          <Input
            value={pinnedBankId}
            onChange={(e) => setPinnedBankId(e.target.value)}
            placeholder={
              detectedUrlScope?.scopedBankId
                ? `Auto: ${detectedUrlScope.scopedBankId}`
                : "For single-bank keys/proxies"
            }
            disabled={busy}
            className="h-8 font-mono text-xs"
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 pt-0.5">
        <div className="flex flex-wrap items-center gap-4">
          <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
            <Switch
              checked={isPrivate}
              disabled={busy}
              onCheckedChange={setIsPrivate}
              aria-label="Private server guardrail"
            />
            <span>Private (skip in &quot;All fetched&quot; @ mentions)</span>
          </label>

          {showDefaultToggle ? (
            <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
              <Switch
                checked={isDefault}
                disabled={busy || (mode === "edit" && initial?.isDefault)}
                onCheckedChange={setIsDefault}
                aria-label="Set as default Hindsight server"
              />
              <span>Default server</span>
            </label>
          ) : null}
        </div>

        <div className="flex items-center gap-1.5">
          {onCancel ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 px-2.5 text-xs"
              disabled={busy}
              onClick={onCancel}
            >
              Cancel
            </Button>
          ) : null}
          <Button
            type="submit"
            variant="secondary"
            size="sm"
            className="h-7 px-3 text-xs"
            disabled={busy || !name.trim() || !apiUrl.trim()}
          >
            {busy
              ? mode === "add"
                ? "Connecting…"
                : "Saving…"
              : mode === "add"
                ? "Add & fetch banks"
                : "Save changes"}
          </Button>
        </div>
      </div>
    </form>
  );
}

function renderStatusPill(server: HindsightServerSummary) {
  const { connection } = server;
  if (connection.status === "connected") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium leading-none text-emerald-600 dark:text-emerald-400">
        <span className="size-1.5 rounded-full bg-emerald-500" aria-hidden />
        <span>
          Connected
          {connection.latencyMs !== null ? (
            <span className="ml-1 font-mono font-normal opacity-80">
              · {connection.latencyMs} ms
            </span>
          ) : null}
        </span>
      </span>
    );
  }
  if (connection.status === "error") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-destructive/35 bg-destructive/10 px-2 py-0.5 text-[11px] font-medium leading-none text-destructive">
        <span className="size-1.5 rounded-full bg-destructive" aria-hidden />
        <span>Error</span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-muted/50 px-2 py-0.5 text-[11px] font-medium leading-none text-muted-foreground">
      <span className="size-1.5 rounded-full bg-muted-foreground/60" aria-hidden />
      <span>Not fetched</span>
    </span>
  );
}

interface ServerActionsMenuProps {
  server: HindsightServerSummary;
  showSetDefault: boolean;
  isEditing: boolean;
  isFetching: boolean;
  busy: boolean;
  onFetch: () => Promise<void>;
  onToggleEdit: () => void;
  onSetDefault: () => Promise<void>;
  onDelete: () => Promise<void>;
}

function ServerActionsMenu({
  server,
  showSetDefault,
  isEditing,
  isFetching,
  busy,
  onFetch,
  onToggleEdit,
  onSetDefault,
  onDelete,
}: ServerActionsMenuProps) {
  const [open, setOpen] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setConfirmRemove(false);
      }}
    >
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={`Actions for ${server.name}`}
          className={cn(
            "size-7 rounded-md text-muted-foreground hover:text-foreground",
            open && "bg-accent text-accent-foreground",
          )}
        >
          <Icon
            name={isFetching ? "ArrowReloadHorizontal" : "MoreHorizontal"}
            className={cn("size-4", isFetching && "animate-spin")}
            aria-hidden
          />
        </Button>
      </PopoverTrigger>

      <PopoverContent align="end" sideOffset={6} className="w-44 p-1">
        <div className="flex flex-col gap-0.5 text-xs">
          <button
            type="button"
            disabled={isFetching || busy}
            onClick={() => {
              setOpen(false);
              void onFetch();
            }}
            className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-foreground transition-colors hover:bg-accent disabled:pointer-events-none disabled:opacity-50"
          >
            <Icon
              name="ArrowReloadHorizontal"
              className={cn("size-3.5 text-muted-foreground", isFetching && "animate-spin")}
              aria-hidden
            />
            <span>{isFetching ? "Fetching…" : "Fetch banks"}</span>
          </button>

          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setOpen(false);
              onToggleEdit();
            }}
            className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-foreground transition-colors hover:bg-accent disabled:pointer-events-none disabled:opacity-50"
          >
            <Icon name="Edit" className="size-3.5 text-muted-foreground" aria-hidden />
            <span>{isEditing ? "Close editor" : "Edit"}</span>
          </button>

          {showSetDefault ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setOpen(false);
                void onSetDefault();
              }}
              className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-foreground transition-colors hover:bg-accent disabled:pointer-events-none disabled:opacity-50"
            >
              <Icon name="Star" className="size-3.5 text-muted-foreground" aria-hidden />
              <span>Set as default</span>
            </button>
          ) : null}

          <div className="my-1 border-t border-border/70" />

          {confirmRemove ? (
            <div className="space-y-1.5 px-1.5 py-1">
              <p className="text-[11px] text-muted-foreground">
                Remove <span className="font-medium text-foreground">{server.name}</span>?
              </p>
              <div className="flex items-center gap-1">
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  className="h-6 flex-1 px-2 text-[11px]"
                  disabled={busy}
                  onClick={() => {
                    setOpen(false);
                    setConfirmRemove(false);
                    void onDelete();
                  }}
                >
                  Remove
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-[11px]"
                  disabled={busy}
                  onClick={() => setConfirmRemove(false)}
                >
                  Cancel
                </Button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={() => setConfirmRemove(true)}
              className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-destructive transition-colors hover:bg-destructive/10 disabled:pointer-events-none disabled:opacity-50"
            >
              <Icon name="Trash2" className="size-3.5" aria-hidden />
              <span>Remove</span>
            </button>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/**
 * Custom Settings section rendered below BB's declarative global behavior
 * settings (Auto-recall/Auto-retain defaults, Recall/Reflect budgets, Timeout).
 *
 * Manages 1..N Hindsight servers (each with its own 0600 server-side API key
 * and bank roster), default sync banks, provider exclusions, and `@` mention
 * source filters.
 */
const RECALL_TYPE_META: Record<
  RecallFactType,
  { label: string; hint: string }
> = {
  observation: {
    label: "observation",
    hint: "Consolidated, deduplicated knowledge (recommended default)",
  },
  world: {
    label: "world",
    hint: "Raw world facts extracted from conversations",
  },
  experience: {
    label: "experience",
    hint: "Raw agent experience & action logs",
  },
};

function formatSecondsField(ms: number): string {
  const sec = ms / 1000;
  return Number.isInteger(sec) ? String(sec) : String(Number(sec.toFixed(2)));
}

interface NumberUnitInputProps {
  value: string;
  unit: string;
  ariaLabel: string;
  step?: string;
  min?: number;
  max?: number;
  placeholder?: string;
  inputMode?: "numeric" | "decimal";
  disabled?: boolean;
  onChange: (value: string) => void;
  onCommit: () => void;
}

/**
 * Compact flush-right numeric input with an integrated unit suffix so numeric
 * settings rows stay tight and align cleanly with Switch controls on the right edge.
 */
function NumberUnitInput({
  value,
  unit,
  ariaLabel,
  step = "1",
  min,
  max,
  placeholder,
  inputMode = "numeric",
  disabled,
  onChange,
  onCommit,
}: NumberUnitInputProps) {
  return (
    <div
      className={cn(
        "inline-flex h-7 items-center rounded-md border border-input bg-background px-2 transition-colors focus-within:border-ring focus-within:ring-1 focus-within:ring-ring/40",
        disabled && "opacity-50",
      )}
    >
      <input
        type="number"
        inputMode={inputMode}
        step={step}
        min={min}
        max={max}
        placeholder={placeholder}
        aria-label={ariaLabel}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        onBlur={onCommit}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.currentTarget as HTMLInputElement).blur();
        }}
        className="w-16 bg-transparent text-right font-mono text-xs text-foreground outline-none placeholder:text-subtle-foreground/60 [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
      />
      <span className="ml-1.5 select-none border-l border-border/60 pl-1.5 text-[11px] text-subtle-foreground/75">
        {unit}
      </span>
    </div>
  );
}

interface AutoRecallCardProps {
  config: AutoRecallConfig;
  busy: boolean;
  onSave: (next: AutoRecallConfig) => Promise<void>;
}

function AutoRecallSettingsCard({ config, busy, onSave }: AutoRecallCardProps) {
  const schedule = config.schedule;
  const isFirstTurnOnly = schedule.kind === "first-turn-only";
  const currentFirstTurnWaitMs =
    schedule.kind === "first-turn-only"
      ? schedule.firstTurn.waitCapMs
      : schedule.firstTurn.mode === "custom"
        ? schedule.firstTurn.waitCapMs
        : 15000;
  const currentJoinTimeoutMs =
    schedule.kind === "every-turn" && schedule.subsequentTurns.strategy === "prewarmed"
      ? schedule.subsequentTurns.joinTimeoutMs
      : 3000;

  const [firstTurnSec, setFirstTurnSec] = useState(() =>
    formatSecondsField(currentFirstTurnWaitMs),
  );
  const [joinSec, setJoinSec] = useState(() => formatSecondsField(currentJoinTimeoutMs));
  const [timeoutSec, setTimeoutSec] = useState(() => formatSecondsField(config.timeoutMs));
  const [maxTokens, setMaxTokens] = useState(() => String(config.maxTokens));
  const [maxChars, setMaxChars] = useState(() => String(config.maxInjectedChars));
  const [minScore, setMinScore] = useState(() =>
    config.minScore === null ? "" : String(config.minScore),
  );
  const [dedupeTurns, setDedupeTurns] = useState(() => String(config.dedupeWindowTurns));

  useEffect(() => {
    setFirstTurnSec(formatSecondsField(currentFirstTurnWaitMs));
    setJoinSec(formatSecondsField(currentJoinTimeoutMs));
    setTimeoutSec(formatSecondsField(config.timeoutMs));
    setMaxTokens(String(config.maxTokens));
    setMaxChars(String(config.maxInjectedChars));
    setMinScore(config.minScore === null ? "" : String(config.minScore));
    setDedupeTurns(String(config.dedupeWindowTurns));
  }, [
    currentFirstTurnWaitMs,
    currentJoinTimeoutMs,
    config.timeoutMs,
    config.maxTokens,
    config.maxInjectedChars,
    config.minScore,
    config.dedupeWindowTurns,
  ]);

  function commitNumberField(
    raw: string,
    opts: {
      min: number;
      max: number;
      integer?: boolean;
      allowEmptyNull?: boolean;
      label: string;
      currentRaw: string;
      reset: (val: string) => void;
      apply: (parsed: number | null) => AutoRecallConfig;
    },
  ) {
    const trimmed = raw.trim();
    if (trimmed === opts.currentRaw) return;
    if (trimmed === "" && opts.allowEmptyNull) {
      if (config.minScore !== null) {
        void onSave(opts.apply(null));
      }
      return;
    }
    const parsed = Number(trimmed);
    const valid =
      trimmed !== "" &&
      Number.isFinite(parsed) &&
      parsed >= opts.min &&
      parsed <= opts.max &&
      (!opts.integer || Number.isInteger(parsed));
    if (!valid) {
      toast.error(
        `${opts.label} must be ${opts.integer ? "a whole number" : "a number"} between ${opts.min} and ${opts.max}.`,
      );
      opts.reset(opts.currentRaw);
      return;
    }
    const normalized =
      opts.allowEmptyNull && parsed === 0 ? null : Number(parsed.toFixed(4));
    void onSave(opts.apply(normalized));
  }

  function handleToggleFactType(type: RecallFactType) {
    const active = config.recallTypes.includes(type);
    const next = active
      ? config.recallTypes.filter((t) => t !== type)
      : ALL_RECALL_FACT_TYPES.filter(
          (t) => t === type || config.recallTypes.includes(t),
        );
    void onSave({ ...config, recallTypes: next });
  }

  function saveSchedule(nextSchedule: RecallSchedule) {
    void onSave({ ...config, schedule: nextSchedule });
  }

  function switchScheduleKind(kind: RecallSchedule["kind"]) {
    if (schedule.kind === kind) return;
    if (schedule.kind === "every-turn") {
      const waitCapMs =
        schedule.firstTurn.mode === "custom" ? schedule.firstTurn.waitCapMs : 15000;
      const strategy =
        schedule.firstTurn.mode === "custom"
          ? schedule.firstTurn.strategy
          : schedule.subsequentTurns.strategy === "sync-reflect"
            ? "reflect"
            : "recall";
      saveSchedule({
        kind: "first-turn-only",
        firstTurn:
          strategy === "reflect"
            ? { strategy: "reflect", waitCapMs, fallbackToRecall: true }
            : { strategy: "recall", waitCapMs, lateDelivery: "next-turn" },
      });
    } else {
      const waitCapMs = schedule.firstTurn.waitCapMs;
      const strategy = schedule.firstTurn.strategy;
      saveSchedule({
        kind: "every-turn",
        firstTurn: { mode: "custom", strategy, waitCapMs },
        subsequentTurns: {
          strategy: "prewarmed",
          joinTimeoutMs: 3000,
          lateDelivery: "next-turn",
        },
      });
    }
  }

  function switchSubsequentStrategy(strategy: SubsequentTurnsPolicy["strategy"]) {
    if (schedule.kind !== "every-turn") return;
    if (schedule.subsequentTurns.strategy === strategy) return;
    const nextSub: SubsequentTurnsPolicy =
      strategy === "prewarmed"
        ? { strategy: "prewarmed", joinTimeoutMs: 3000, lateDelivery: "next-turn" }
        : strategy === "sync-reflect"
          ? { strategy: "sync-reflect" }
          : { strategy: "sync-recall" };
    saveSchedule({ ...schedule, subsequentTurns: nextSub });
  }

  const factTypesSummary =
    config.recallTypes.length === 0 ||
    config.recallTypes.length === ALL_RECALL_FACT_TYPES.length
      ? "All types"
      : config.recallTypes.length === 1 && config.recallTypes[0] === "observation"
        ? "Observations only"
        : `${config.recallTypes.length} types`;

  const showChildThreadToggle =
    schedule.kind === "first-turn-only" || schedule.firstTurn.mode === "custom";
  const isAsyncPrewarmed =
    schedule.kind === "every-turn" && schedule.subsequentTurns.strategy === "prewarmed";

  return (
    <SettingsList
      title="Automatic Memory Injection"
      description="Automatically injects an agent-only <hindsight-memory> block via Recall or Reflect (either on Turn 1 only or every turn). Fact types also apply to hindsight_recall tool defaults."
    >
      <SettingsListItem
        title="Recall schedule"
        description={
          isFirstTurnOnly
            ? "Only recalls on Turn 1 of a new thread (up to the Turn 1 wait cap). Turns 2+ skip automatic recall and background pre-warming."
            : "Recalls across the full thread lifecycle, with optional longer wait on Turn 1 and fast pre-warming on Turns 2+."
        }
        control={
          <div className="flex flex-wrap items-center gap-1">
            {(
              [
                { value: "every-turn", label: "Every turn" },
                { value: "first-turn-only", label: "First turn only" },
              ] as const satisfies readonly { value: RecallSchedule["kind"]; label: string }[]
            ).map((option) => {
              const active = schedule.kind === option.value;
              return (
                <Button
                  key={option.value}
                  type="button"
                  size="sm"
                  variant={active ? "secondary" : "ghost"}
                  className={cn(
                    "h-7 px-2.5 text-xs",
                    !active && "text-muted-foreground",
                  )}
                  disabled={busy}
                  onClick={() => switchScheduleKind(option.value)}
                >
                  {option.label}
                </Button>
              );
            })}
          </div>
        }
      />

      {schedule.kind === "first-turn-only" ? (
        <>
          <SettingsListItem
            title="First-turn strategy"
            description={
              schedule.firstTurn.strategy === "reflect"
                ? "Synthesizes a Turn 1 reflection across memories before the first response."
                : "Runs Hindsight Recall on Turn 1 and attaches results if ready within the wait cap."
            }
            control={
              <div className="flex flex-wrap items-center gap-1">
                {(
                  [
                    { value: "recall", label: "Recall" },
                    { value: "reflect", label: "Reflect" },
                  ] as const
                ).map((option) => {
                  const active = schedule.firstTurn.strategy === option.value;
                  return (
                    <Button
                      key={option.value}
                      type="button"
                      size="sm"
                      variant={active ? "secondary" : "ghost"}
                      className={cn(
                        "h-7 px-2.5 text-xs",
                        !active && "text-muted-foreground",
                      )}
                      disabled={busy}
                      onClick={() => {
                        if (active) return;
                        const waitCapMs = schedule.firstTurn.waitCapMs;
                        saveSchedule({
                          kind: "first-turn-only",
                          firstTurn:
                            option.value === "reflect"
                              ? { strategy: "reflect", waitCapMs, fallbackToRecall: true }
                              : { strategy: "recall", waitCapMs, lateDelivery: "next-turn" },
                        });
                      }}
                    >
                      {option.label}
                    </Button>
                  );
                })}
              </div>
            }
          />

          <SettingsListItem
            title="First-turn wait cap"
            description="Max seconds to wait on Turn 1 of a new thread so initial memories attach before the agent starts (1–120)."
            control={
              <NumberUnitInput
                value={firstTurnSec}
                unit="sec"
                ariaLabel="First-turn wait cap in seconds"
                step="1"
                min={1}
                max={120}
                disabled={busy}
                onChange={setFirstTurnSec}
                onCommit={() =>
                  commitNumberField(firstTurnSec, {
                    min: 1,
                    max: 120,
                    label: "First-turn wait cap",
                    currentRaw: formatSecondsField(schedule.firstTurn.waitCapMs),
                    reset: setFirstTurnSec,
                    apply: (val) => ({
                      ...config,
                      schedule: {
                        kind: "first-turn-only",
                        firstTurn: {
                          ...schedule.firstTurn,
                          waitCapMs: Math.round((val ?? 15) * 1000),
                        },
                      },
                    }),
                  })
                }
              />
            }
          />

          {schedule.firstTurn.strategy === "recall" ? (
            <SettingsListItem
              title="If Turn 1 exceeds wait cap"
              description="Turn 1 releases cleanly at the wait cap. Attach late Turn-1 memories on the next turn (one-time catch-up; no new Turn 2+ recalls), steer mid-turn, or drop."
              control={
                <div className="flex flex-wrap items-center gap-1">
                  {(
                    [
                      { value: "next-turn", label: "Next turn" },
                      { value: "mid-turn-steer", label: "Mid-turn steer" },
                      { value: "drop", label: "Drop" },
                    ] as const
                  ).map((option) => {
                    const active =
                      schedule.firstTurn.strategy === "recall" &&
                      schedule.firstTurn.lateDelivery === option.value;
                    return (
                      <Button
                        key={option.value}
                        type="button"
                        size="sm"
                        variant={active ? "secondary" : "ghost"}
                        className={cn(
                          "h-7 px-2.5 text-xs",
                          !active && "text-muted-foreground",
                        )}
                        disabled={busy}
                        onClick={() => {
                          if (schedule.firstTurn.strategy !== "recall" || active) return;
                          saveSchedule({
                            kind: "first-turn-only",
                            firstTurn: {
                              ...schedule.firstTurn,
                              lateDelivery: option.value,
                            },
                          });
                        }}
                      >
                        {option.label}
                      </Button>
                    );
                  })}
                </div>
              }
            />
          ) : (
            <SettingsListItem
              title="Fallback to Recall on Reflect error"
              description="If Turn 1 Reflect fails or times out, fall back to raw Hindsight Recall automatically."
              control={
                <Switch
                  aria-label="Fallback to Recall on Reflect error"
                  checked={schedule.firstTurn.fallbackToRecall}
                  disabled={busy}
                  onCheckedChange={(checked) => {
                    if (schedule.firstTurn.strategy !== "reflect") return;
                    saveSchedule({
                      kind: "first-turn-only",
                      firstTurn: {
                        ...schedule.firstTurn,
                        fallbackToRecall: checked,
                      },
                    });
                  }}
                />
              }
            />
          )}
        </>
      ) : (
        <>
          <SettingsListItem
            title="Turns 2+ mode"
            description={
              schedule.subsequentTurns.strategy === "prewarmed"
                ? "Async background prefetch: waits up to the Turn wait cap, pre-warms queued messages and idle turns in SQLite, and attaches cached memory in ~1 ms."
                : schedule.subsequentTurns.strategy === "sync-reflect"
                  ? "Runs Hindsight Reflect synchronously before each turn (falls back to Recall on error)."
                  : "Runs Hindsight Recall synchronously before each turn up to the HTTP timeout."
            }
            control={
              <div className="flex flex-wrap items-center gap-1">
                {(
                  [
                    { value: "prewarmed", label: "Async (Background)" },
                    { value: "sync-recall", label: "Sync Recall" },
                    { value: "sync-reflect", label: "Sync Reflect" },
                  ] as const satisfies readonly {
                    value: SubsequentTurnsPolicy["strategy"];
                    label: string;
                  }[]
                ).map((option) => {
                  const active = schedule.subsequentTurns.strategy === option.value;
                  return (
                    <Button
                      key={option.value}
                      type="button"
                      size="sm"
                      variant={active ? "secondary" : "ghost"}
                      className={cn(
                        "h-7 px-2 text-xs",
                        !active && "text-muted-foreground",
                      )}
                      disabled={busy}
                      onClick={() => switchSubsequentStrategy(option.value)}
                    >
                      {option.label}
                    </Button>
                  );
                })}
              </div>
            }
          />

          <SettingsListItem
            title="First-turn wait cap"
            description="Wait longer on a brand-new thread's very first message so initial memories attach before Turn 1 starts, while Turns 2+ stay fast."
            control={
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant={schedule.firstTurn.mode === "inherit" ? "secondary" : "ghost"}
                  className={cn(
                    "h-7 px-2 text-xs",
                    schedule.firstTurn.mode !== "inherit" && "text-muted-foreground",
                  )}
                  disabled={busy}
                  onClick={() =>
                    saveSchedule({
                      ...schedule,
                      firstTurn: { mode: "inherit" },
                    })
                  }
                >
                  Same as normal
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={schedule.firstTurn.mode === "custom" ? "secondary" : "ghost"}
                  className={cn(
                    "h-7 px-2 text-xs",
                    schedule.firstTurn.mode !== "custom" && "text-muted-foreground",
                  )}
                  disabled={busy}
                  onClick={() => {
                    if (schedule.firstTurn.mode === "custom") return;
                    saveSchedule({
                      ...schedule,
                      firstTurn: {
                        mode: "custom",
                        strategy: "recall",
                        waitCapMs: 15000,
                      },
                    });
                  }}
                >
                  Custom
                </Button>
                {schedule.firstTurn.mode === "custom" ? (
                  <NumberUnitInput
                    value={firstTurnSec}
                    unit="sec"
                    ariaLabel="First-turn wait cap in seconds"
                    step="1"
                    min={1}
                    max={120}
                    disabled={busy}
                    onChange={setFirstTurnSec}
                    onCommit={() => {
                      if (schedule.firstTurn.mode !== "custom") return;
                      const ft = schedule.firstTurn;
                      commitNumberField(firstTurnSec, {
                        min: 1,
                        max: 120,
                        label: "First-turn wait cap",
                        currentRaw: formatSecondsField(ft.waitCapMs),
                        reset: setFirstTurnSec,
                        apply: (val) => ({
                          ...config,
                          schedule: {
                            ...schedule,
                            firstTurn: {
                              ...ft,
                              waitCapMs: Math.round((val ?? 15) * 1000),
                            },
                          },
                        }),
                      });
                    }}
                  />
                ) : null}
              </div>
            }
          />

          {schedule.firstTurn.mode === "custom" ? (
            <SettingsListItem
              title="First-turn strategy"
              description="Choose Recall (fast semantic lookup) or Reflect (synthesized overview) for Turn 1."
              control={
                <div className="flex flex-wrap items-center gap-1">
                  {(
                    [
                      { value: "recall", label: "Recall" },
                      { value: "reflect", label: "Reflect" },
                    ] as const
                  ).map((option) => {
                    const active =
                      schedule.firstTurn.mode === "custom" &&
                      schedule.firstTurn.strategy === option.value;
                    return (
                      <Button
                        key={option.value}
                        type="button"
                        size="sm"
                        variant={active ? "secondary" : "ghost"}
                        className={cn(
                          "h-7 px-2.5 text-xs",
                          !active && "text-muted-foreground",
                        )}
                        disabled={busy}
                        onClick={() => {
                          if (schedule.firstTurn.mode !== "custom" || active) return;
                          saveSchedule({
                            ...schedule,
                            firstTurn: {
                              ...schedule.firstTurn,
                              strategy: option.value,
                            },
                          });
                        }}
                      >
                        {option.label}
                      </Button>
                    );
                  })}
                </div>
              }
            />
          ) : null}

          {schedule.subsequentTurns.strategy === "prewarmed" ? (
            <>
              <SettingsListItem
                title="Turn 2+ wait cap (async)"
                description="Max seconds to wait for an in-flight recall on Turns 2+ before releasing the turn (0 = never wait; recall keeps running in background)."
                control={
                  <NumberUnitInput
                    value={joinSec}
                    unit="sec"
                    ariaLabel="Turn wait cap in seconds"
                    inputMode="decimal"
                    step="0.5"
                    min={0}
                    max={15}
                    disabled={busy}
                    onChange={setJoinSec}
                    onCommit={() => {
                      if (schedule.subsequentTurns.strategy !== "prewarmed") return;
                      const sub = schedule.subsequentTurns;
                      commitNumberField(joinSec, {
                        min: 0,
                        max: 15,
                        label: "Turn wait cap",
                        currentRaw: formatSecondsField(sub.joinTimeoutMs),
                        reset: setJoinSec,
                        apply: (val) => ({
                          ...config,
                          schedule: {
                            ...schedule,
                            subsequentTurns: {
                              ...sub,
                              joinTimeoutMs: Math.round((val ?? 0) * 1000),
                            },
                          },
                        }),
                      });
                    }}
                  />
                }
              />

              <SettingsListItem
                title="Late background recall delivery"
                description="When an async recall finishes after the wait cap, hold it ready for the next turn (default) or inject mid-turn via an experimental agent-only steer."
                control={
                  <div className="flex flex-wrap items-center gap-1">
                    {(
                      [
                        { value: "next-turn", label: "Next turn" },
                        { value: "mid-turn-steer", label: "Mid-turn steer" },
                      ] as const
                    ).map((option) => {
                      const active =
                        schedule.subsequentTurns.strategy === "prewarmed" &&
                        schedule.subsequentTurns.lateDelivery === option.value;
                      return (
                        <Button
                          key={option.value}
                          type="button"
                          size="sm"
                          variant={active ? "secondary" : "ghost"}
                          className={cn(
                            "h-7 px-2.5 text-xs",
                            !active && "text-muted-foreground",
                          )}
                          disabled={busy}
                          onClick={() => {
                            if (schedule.subsequentTurns.strategy !== "prewarmed" || active) return;
                            saveSchedule({
                              ...schedule,
                              subsequentTurns: {
                                ...schedule.subsequentTurns,
                                lateDelivery: option.value,
                              },
                            });
                          }}
                        >
                          {option.label}
                        </Button>
                      );
                    })}
                  </div>
                }
              />
            </>
          ) : null}
        </>
      )}

      {showChildThreadToggle ? (
        <SettingsListItem
          title="Apply Turn-1 wait to child threads"
          description="Default behavior for spawned child threads (on by default). Can also be overridden per child thread on launch or in the composer."
          control={
            <Switch
              aria-label="Apply first-turn wait to child threads by default"
              checked={config.applyFirstTurnWaitToChildThreads}
              disabled={busy}
              onCheckedChange={(checked) =>
                void onSave({ ...config, applyFirstTurnWaitToChildThreads: checked })
              }
            />
          }
        />
      ) : null}

      <SettingsListItem
        title="Auto-recall budget"
        description="Retrieval depth for automatic recall injection (separate from agent tool Recall/Reflect budgets)."
        control={
          <div className="flex flex-wrap items-center gap-1">
            {(
              [
                { value: "low", label: "Low" },
                { value: "mid", label: "Mid" },
                { value: "high", label: "High" },
              ] as const satisfies readonly { value: HindsightBudget; label: string }[]
            ).map((option) => {
              const active = config.budget === option.value;
              return (
                <Button
                  key={option.value}
                  type="button"
                  size="sm"
                  variant={active ? "secondary" : "ghost"}
                  className={cn(
                    "h-7 px-2.5 text-xs",
                    !active && "text-muted-foreground",
                  )}
                  disabled={busy}
                  onClick={() => void onSave({ ...config, budget: option.value })}
                >
                  {option.label}
                </Button>
              );
            })}
          </div>
        }
      />

      <SettingsListItem
        title="Recall fact types"
        badge={
          <Badge variant="outline" className="font-normal">
            {factTypesSummary}
          </Badge>
        }
        description="Defaults to observation-only. Toggle chips to also include raw world or experience facts."
        control={
          <div className="flex flex-wrap items-center gap-1.5">
            {ALL_RECALL_FACT_TYPES.map((type) => {
              const active =
                config.recallTypes.length === 0 || config.recallTypes.includes(type);
              const meta = RECALL_TYPE_META[type];
              return (
                <Tooltip key={type}>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      disabled={busy}
                      aria-pressed={active}
                      onClick={() => handleToggleFactType(type)}
                      className={cn(
                        "inline-flex cursor-pointer items-center rounded border px-2 py-0.5 font-mono text-[11px] transition-colors disabled:opacity-50",
                        active
                          ? "border-border/80 bg-muted/45 text-foreground hover:bg-muted/80"
                          : "border-dashed border-border/50 bg-transparent text-muted-foreground/55 line-through hover:border-border hover:text-muted-foreground",
                      )}
                    >
                      {meta.label}
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top" sideOffset={5}>
                    {meta.hint}
                  </TooltipContent>
                </Tooltip>
              );
            })}
          </div>
        }
      />

      <SettingsListItem
        title={isAsyncPrewarmed ? "Background HTTP timeout" : "Fail-open HTTP timeout"}
        description={
          isAsyncPrewarmed
            ? "Maximum seconds a background recall request is allowed to finish for large memory banks (3–120)."
            : "Maximum seconds to wait before proceeding without memory if Hindsight is slow or offline (3–120)."
        }
        control={
          <NumberUnitInput
            value={timeoutSec}
            unit="sec"
            ariaLabel="HTTP timeout in seconds"
            step="1"
            min={3}
            max={120}
            disabled={busy}
            onChange={setTimeoutSec}
            onCommit={() =>
              commitNumberField(timeoutSec, {
                min: 3,
                max: 120,
                label: "HTTP timeout",
                currentRaw: formatSecondsField(config.timeoutMs),
                reset: setTimeoutSec,
                apply: (val) => ({
                  ...config,
                  timeoutMs: Math.round((val ?? 30) * 1000),
                }),
              })
            }
          />
        }
      />

      <SettingsListItem
        title="Max recall tokens"
        description="Token budget requested from Hindsight per bank during auto-recall (256–16384)."
        control={
          <NumberUnitInput
            value={maxTokens}
            unit="tok"
            ariaLabel="Max recall tokens"
            step="128"
            min={256}
            max={16384}
            disabled={busy}
            onChange={setMaxTokens}
            onCommit={() =>
              commitNumberField(maxTokens, {
                min: 256,
                max: 16384,
                integer: true,
                label: "Max recall tokens",
                currentRaw: String(config.maxTokens),
                reset: setMaxTokens,
                apply: (val) => ({
                  ...config,
                  maxTokens: val ?? DEFAULT_AUTO_RECALL_CONFIG.maxTokens,
                }),
              })
            }
          />
        }
      />

      <SettingsListItem
        title="Max injected size"
        description="Hard character cap on the formatted <hindsight-memory> context block (500–24000)."
        control={
          <NumberUnitInput
            value={maxChars}
            unit="chars"
            ariaLabel="Max injected size in characters"
            step="500"
            min={500}
            max={24000}
            disabled={busy}
            onChange={setMaxChars}
            onCommit={() =>
              commitNumberField(maxChars, {
                min: 500,
                max: 24000,
                integer: true,
                label: "Max injected size",
                currentRaw: String(config.maxInjectedChars),
                reset: setMaxChars,
                apply: (val) => ({
                  ...config,
                  maxInjectedChars:
                    val ?? DEFAULT_AUTO_RECALL_CONFIG.maxInjectedChars,
                }),
              })
            }
          />
        }
      />

      <SettingsListItem
        title="Minimum score floor"
        description="Drop low-relevance hits below this final ranking score (0–1). Leave blank to disable."
        control={
          <NumberUnitInput
            value={minScore}
            unit="0–1"
            ariaLabel="Minimum score floor"
            inputMode="decimal"
            step="0.01"
            min={0}
            max={1}
            placeholder="Off"
            disabled={busy}
            onChange={setMinScore}
            onCommit={() =>
              commitNumberField(minScore, {
                min: 0,
                max: 1,
                allowEmptyNull: true,
                label: "Minimum score floor",
                currentRaw:
                  config.minScore === null ? "" : String(config.minScore),
                reset: setMinScore,
                apply: (val) => ({
                  ...config,
                  minScore: val,
                }),
              })
            }
          />
        }
      />

      {!isFirstTurnOnly ? (
        <SettingsListItem
          title="Cross-turn dedupe window"
          description="Skip memories already injected in recent turns of the same thread (0 = off, up to 20)."
          control={
            <NumberUnitInput
              value={dedupeTurns}
              unit="turns"
              ariaLabel="Cross-turn dedupe window in turns"
              step="1"
              min={0}
              max={20}
              disabled={busy}
              onChange={setDedupeTurns}
              onCommit={() =>
                commitNumberField(dedupeTurns, {
                  min: 0,
                  max: 20,
                  integer: true,
                  label: "Cross-turn dedupe window",
                  currentRaw: String(config.dedupeWindowTurns),
                  reset: setDedupeTurns,
                  apply: (val) => ({
                    ...config,
                    dedupeWindowTurns: val ?? 0,
                  }),
                })
              }
            />
          }
        />
      ) : null}

      <SettingsListItem
        title="Exclude current thread's own memories"
        description="Skips memories tagged thread:<currentId> during auto-recall so an active thread does not echo what was just retained from itself."
        control={
          <Switch
            aria-label="Exclude current thread's own memories"
            checked={config.excludeCurrentThread}
            disabled={busy}
            onCheckedChange={(checked) =>
              void onSave({ ...config, excludeCurrentThread: checked })
            }
          />
        }
      />
    </SettingsList>
  );
}

interface AutoRetainCardProps {
  config: AutoRetainConfig;
  busy: boolean;
  onSave: (next: AutoRetainConfig) => Promise<void>;
}

const SAMPLE_PLACEHOLDER_VALUES: Record<string, string> = Object.fromEntries(
  RETAIN_TAG_PLACEHOLDERS.map((p) => [p.key, p.example]),
);

function previewTagTemplates(templates: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of templates) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const replaced = trimmed.replace(/\{([a-zA-Z0-9_]+)\}/g, (full, key: string) => {
      const normalized = key.startsWith("bb_")
        ? key === "bb_thread_id"
          ? "thread"
          : key.slice(3)
        : key === "agent"
          ? "provider"
          : key === "device"
            ? "client"
            : key;
      return SAMPLE_PLACEHOLDER_VALUES[normalized] ?? full;
    });
    if (replaced && !out.includes(replaced)) out.push(replaced);
  }
  return out;
}

function AutoRetainSettingsCard({ config, busy, onSave }: AutoRetainCardProps) {
  const [maxChars, setMaxChars] = useState(() => String(config.maxContentChars));
  const [maxRetries, setMaxRetries] = useState(() => String(config.maxRetries));
  const [tagDraft, setTagDraft] = useState("");

  useEffect(() => {
    setMaxChars(String(config.maxContentChars));
    setMaxRetries(String(config.maxRetries));
  }, [config.maxContentChars, config.maxRetries]);

  function commitInt(
    raw: string,
    opts: {
      min: number;
      max: number;
      label: string;
      currentRaw: string;
      reset: (val: string) => void;
      apply: (parsed: number) => AutoRetainConfig;
    },
  ) {
    const trimmed = raw.trim();
    if (trimmed === opts.currentRaw) return;
    const parsed = Number(trimmed);
    if (!trimmed || !Number.isInteger(parsed) || parsed < opts.min || parsed > opts.max) {
      toast.error(`${opts.label} must be a whole number between ${opts.min} and ${opts.max}.`);
      opts.reset(opts.currentRaw);
      return;
    }
    void onSave(opts.apply(parsed));
  }

  function addTagTemplate(raw: string) {
    const trimmed = raw.trim();
    if (!trimmed) return;
    if (config.tagTemplates.includes(trimmed)) {
      setTagDraft("");
      return;
    }
    if (config.tagTemplates.length >= 24) {
      toast.error("Maximum 24 retain tag templates.");
      return;
    }
    setTagDraft("");
    void onSave({ ...config, tagTemplates: [...config.tagTemplates, trimmed] });
  }

  function removeTagTemplate(tag: string) {
    void onSave({
      ...config,
      tagTemplates: config.tagTemplates.filter((t) => t !== tag),
    });
  }

  const previewTags = previewTagTemplates(config.tagTemplates);

  return (
    <SettingsList
      title="Auto-Retain Pipeline"
      description="Captures completed turns on thread idle into a durable SQLite outbox with automatic retries, secret scanning, and template-driven metadata tags."
    >
      <SettingsListItem
        title="Secret guard"
        description={
          config.secretGuard === "redact"
            ? "Replaces detected API keys, Bearer tokens, private keys, and credentials with [REDACTED:<kind>] before storing or sending."
            : config.secretGuard === "block"
              ? "Blocks retaining any turn containing a detected secret (logged as Blocked in the Hindsight Overview outbox)."
              : "Disables local secret scanning before retain."
        }
        control={
          <div className="flex flex-wrap items-center gap-1">
            {(
              [
                { value: "redact", label: "Redact" },
                { value: "block", label: "Block" },
                { value: "off", label: "Off" },
              ] as const satisfies readonly { value: SecretGuardMode; label: string }[]
            ).map((option) => {
              const active = config.secretGuard === option.value;
              return (
                <Button
                  key={option.value}
                  type="button"
                  size="sm"
                  variant={active ? "secondary" : "ghost"}
                  className={cn(
                    "h-7 px-2.5 text-xs",
                    !active && "text-muted-foreground",
                  )}
                  disabled={busy}
                  onClick={() => void onSave({ ...config, secretGuard: option.value })}
                >
                  {option.label}
                </Button>
              );
            })}
          </div>
        }
      />

      <SettingsListItem
        title="Include tool call summaries"
        description="Includes concise non-Hindsight tool call names and truncated arguments between User and Assistant messages."
        control={
          <Switch
            aria-label="Include tool call summaries"
            checked={config.toolCalls.enabled}
            disabled={busy}
            onCheckedChange={(checked) =>
              void onSave({
                ...config,
                toolCalls: checked
                  ? {
                      enabled: true,
                      maxArgChars: config.toolCalls.enabled
                        ? config.toolCalls.maxArgChars
                        : 180,
                    }
                  : { enabled: false },
              })
            }
          />
        }
      />

      <SettingsListItem
        title="Flush on archive or delete"
        description="Captures any unretained latest turn before a thread is archived or deleted."
        control={
          <Switch
            aria-label="Flush on archive or delete"
            checked={config.flushOnArchiveOrDelete}
            disabled={busy}
            onCheckedChange={(checked) =>
              void onSave({ ...config, flushOnArchiveOrDelete: checked })
            }
          />
        }
      />

      <SettingsListItem
        title="Max turn size"
        description="Hard character cap on each captured turn payload before retaining (1000–64000)."
        control={
          <NumberUnitInput
            value={maxChars}
            unit="chars"
            ariaLabel="Max retained turn size in characters"
            step="1000"
            min={1000}
            max={64000}
            disabled={busy}
            onChange={setMaxChars}
            onCommit={() =>
              commitInt(maxChars, {
                min: 1000,
                max: 64000,
                label: "Max turn size",
                currentRaw: String(config.maxContentChars),
                reset: setMaxChars,
                apply: (val) => ({ ...config, maxContentChars: val }),
              })
            }
          />
        }
      />

      <SettingsListItem
        title="Max delivery retries"
        description="Exponential backoff retry attempts when a Hindsight server is offline or returns 5xx (1–20)."
        control={
          <NumberUnitInput
            value={maxRetries}
            unit="tries"
            ariaLabel="Max outbox delivery retries"
            step="1"
            min={1}
            max={20}
            disabled={busy}
            onChange={setMaxRetries}
            onCommit={() =>
              commitInt(maxRetries, {
                min: 1,
                max: 20,
                label: "Max delivery retries",
                currentRaw: String(config.maxRetries),
                reset: setMaxRetries,
                apply: (val) => ({ ...config, maxRetries: val }),
              })
            }
          />
        }
      />

      {/* Retain tag templates row — matches SettingsListItem native padding & typography */}
      <div role="listitem" className="space-y-3 py-2.5 text-sm first:pt-0 last:pb-0">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="font-medium text-foreground">Retain tag templates</div>
            <p className="mt-0.5 text-xs leading-snug text-subtle-foreground/75">
              Placeholder templates resolved per execution host, connected client device, and thread. Empty placeholders are dropped automatically.
            </p>
          </div>
          {config.tagTemplates.join(",") !==
          DEFAULT_AUTO_RETAIN_CONFIG.tagTemplates.join(",") ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 shrink-0 px-2 text-xs text-subtle-foreground hover:text-foreground"
              disabled={busy}
              onClick={() =>
                void onSave({
                  ...config,
                  tagTemplates: [...DEFAULT_AUTO_RETAIN_CONFIG.tagTemplates],
                })
              }
            >
              Reset defaults
            </Button>
          ) : null}
        </div>

        {/* Active tag chips */}
        <div className="flex flex-wrap items-center gap-1.5">
          {config.tagTemplates.map((tag) => (
            <span
              key={tag}
              className="inline-flex items-center gap-1 rounded border border-border/80 bg-muted/45 px-2 py-0.5 font-mono text-[11px] text-foreground"
            >
              <span>{tag}</span>
              <button
                type="button"
                disabled={busy}
                aria-label={`Remove tag template ${tag}`}
                onClick={() => removeTagTemplate(tag)}
                className="cursor-pointer text-subtle-foreground hover:text-destructive disabled:opacity-50"
              >
                <Icon name="X" className="size-3" aria-hidden />
              </button>
            </span>
          ))}
          {config.tagTemplates.length === 0 ? (
            <span className="text-xs text-subtle-foreground/75">
              No tag templates configured.
            </span>
          ) : null}
        </div>

        {/* Full-width input + Add button */}
        <div className="flex items-center gap-2">
          <Input
            type="text"
            value={tagDraft}
            disabled={busy}
            placeholder="Add tag or template, e.g. branch:{branch} or os:{os}"
            onChange={(e) => setTagDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                addTagTemplate(tagDraft);
              }
            }}
            className="h-7 min-w-0 flex-1 font-mono text-xs placeholder:font-sans placeholder:text-subtle-foreground/60"
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 shrink-0 px-2.5 text-xs"
            disabled={busy || !tagDraft.trim()}
            onClick={() => addTagTemplate(tagDraft)}
          >
            Add tag
          </Button>
        </div>

        {/* Aligned reference footer: Placeholders + Preview */}
        <div className="grid grid-cols-[4.75rem_minmax(0,1fr)] items-baseline gap-x-2 gap-y-1.5 border-t border-border/50 pt-2.5 text-[11px]">
          <span className="text-subtle-foreground/75">Placeholders</span>
          <div className="flex flex-wrap items-center gap-1">
            {RETAIN_TAG_PLACEHOLDERS.map((placeholder) => (
              <Tooltip key={placeholder.key}>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      setTagDraft((prev) =>
                        prev
                          ? `${prev}${placeholder.token}`
                          : `${placeholder.key}:${placeholder.token}`,
                      )
                    }
                    className="cursor-pointer rounded border border-border/70 bg-background px-1.5 py-0.5 font-mono text-[10px] text-foreground/85 transition-colors hover:bg-muted"
                  >
                    {placeholder.token}
                  </button>
                </TooltipTrigger>
                <TooltipContent side="top" sideOffset={5}>
                  {placeholder.description} (e.g. {placeholder.example})
                </TooltipContent>
              </Tooltip>
            ))}
          </div>

          {previewTags.length > 0 ? (
            <>
              <span className="text-subtle-foreground/75">Preview</span>
              <div className="flex flex-wrap items-center gap-1">
                {previewTags.map((tag) => (
                  <span
                    key={tag}
                    className="rounded bg-muted/60 px-1.5 py-0.5 font-mono text-[10px] text-subtle-foreground"
                  >
                    {tag}
                  </span>
                ))}
              </div>
            </>
          ) : null}
        </div>
      </div>
    </SettingsList>
  );
}

export function HindsightSettingsSection() {
  const rpc = useRpc<HindsightRpcContract>();
  const { providers: liveProviders } = experimental_useProviders();
  const liveProviderById = new Map(liveProviders.map((p) => [p.id, p]));
  const realtimeState = useRealtimeConnectionState();

  const [state, setState] = useState<PluginStateResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [fetchingServerId, setFetchingServerId] = useState<string | "all" | null>(null);
  const [addingServer, setAddingServer] = useState(false);
  const [editingServerId, setEditingServerId] = useState<string | null>(null);
  const [savingServer, setSavingServer] = useState(false);
  const [togglingBankRef, setTogglingBankRef] = useState<string | null>(null);
  const [savingDefaults, setSavingDefaults] = useState(false);
  const [savingSyncInterval, setSavingSyncInterval] = useState(false);
  const [syncIntervalMin, setSyncIntervalMin] = useState("15");
  const [savingAutoRecall, setSavingAutoRecall] = useState(false);
  const [savingAutoRetain, setSavingAutoRetain] = useState(false);
  const [savingRoutingRules, setSavingRoutingRules] = useState(false);
  const [savingProviders, setSavingProviders] = useState(false);
  const [savingMentions, setSavingMentions] = useState(false);

  const loadState = useCallback(async () => {
    try {
      const next = await rpc.call("getState", null);
      setState(next);
      setLoadError(null);
    } catch (cause) {
      setLoadError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [rpc]);

  useEffect(() => {
    void loadState();
  }, [loadState]);

  useRealtime(REALTIME_CHANNELS.STATE_UPDATED, () => {
    void loadState();
  });

  // Reconcile cached state after a realtime reconnect (skipping initial connect).
  const hadConnectedRef = useRef(false);
  useEffect(() => {
    if (realtimeState === "connected") {
      if (hadConnectedRef.current) {
        void loadState();
      }
      hadConnectedRef.current = true;
    }
  }, [realtimeState, loadState]);

  const handleFetchBanks = useCallback(
    async (serverId?: string) => {
      if (fetchingServerId !== null) return;
      setFetchingServerId(serverId ?? "all");
      try {
        const result = await rpc.call(
          "fetchBanks",
          serverId ? { serverId } : null,
        );
        setState((prev) =>
          prev
            ? {
                ...prev,
                servers: result.servers,
                banks: result.banks,
              }
            : prev,
        );
        if (result.ok) {
          const scopeCount = serverId
            ? result.banks.filter((b) => b.serverId === serverId).length
            : result.banks.length;
          toast.success(
            `Fetched ${scopeCount} bank${scopeCount === 1 ? "" : "s"} from Hindsight`,
          );
        } else {
          const errored = serverId
            ? result.servers.find((s) => s.id === serverId)
            : result.servers.find((s) => s.connection.status === "error");
          toast.error(
            errored?.connection.status === "error"
              ? errored.connection.error
              : "Failed to fetch banks from Hindsight",
          );
        }
        await loadState();
      } catch (cause) {
        toast.error(cause instanceof Error ? cause.message : "Failed to fetch banks");
      } finally {
        setFetchingServerId(null);
      }
    },
    [fetchingServerId, rpc, loadState],
  );

  const handleAddServer = useCallback(
    async (values: ServerFormValues) => {
      setSavingServer(true);
      try {
        const res = await rpc.call("addServer", buildAddServerInput(values));
        setState((prev) =>
          prev
            ? {
                ...prev,
                servers: res.servers,
                banks: res.banks,
                defaults: res.defaults,
              }
            : prev,
        );
        setAddingServer(false);
        if (res.fetchOk) {
          const count = res.banks.filter((b) => b.serverId === res.server.id).length;
          toast.success(
            `Connected "${res.server.name}" (${count} bank${count === 1 ? "" : "s"})`,
          );
        } else {
          toast.error(
            res.server.connection.status === "error"
              ? res.server.connection.error
              : `Saved "${res.server.name}", but could not reach the server`,
          );
        }
      } catch (cause) {
        toast.error(cause instanceof Error ? cause.message : "Failed to add server");
      } finally {
        setSavingServer(false);
      }
    },
    [rpc],
  );

  const handleUpdateServer = useCallback(
    async (serverId: string, values: ServerFormValues) => {
      setSavingServer(true);
      try {
        const res = await rpc.call(
          "updateServer",
          buildUpdateServerInput(serverId, values),
        );
        setState((prev) =>
          prev
            ? {
                ...prev,
                servers: res.servers,
                banks: res.banks,
                defaults: res.defaults,
              }
            : prev,
        );
        setEditingServerId(null);
        if (res.fetchOk === false) {
          toast.error(
            res.server.connection.status === "error"
              ? res.server.connection.error
              : `Saved "${res.server.name}", but fetch failed`,
          );
        } else {
          toast.success(`Updated "${res.server.name}"`);
        }
      } catch (cause) {
        toast.error(cause instanceof Error ? cause.message : "Failed to update server");
      } finally {
        setSavingServer(false);
      }
    },
    [rpc],
  );

  const handleSetDefaultServer = useCallback(
    async (server: HindsightServerSummary) => {
      setSavingServer(true);
      try {
        const res = await rpc.call("updateServer", {
          id: server.id,
          isDefault: true,
        });
        setState((prev) =>
          prev
            ? {
                ...prev,
                servers: res.servers,
                banks: res.banks,
                defaults: res.defaults,
              }
            : prev,
        );
        toast.success(`"${server.name}" is now the default server`);
      } catch (cause) {
        toast.error(cause instanceof Error ? cause.message : "Failed to set default server");
      } finally {
        setSavingServer(false);
      }
    },
    [rpc],
  );

  const handleDeleteServer = useCallback(
    async (server: HindsightServerSummary) => {
      setSavingServer(true);
      try {
        const res = await rpc.call("deleteServer", { id: server.id });
        setState((prev) =>
          prev
            ? {
                ...prev,
                servers: res.servers,
                banks: res.banks,
                defaults: res.defaults,
              }
            : prev,
        );
        setEditingServerId(null);
        toast.success(`Removed "${server.name}"`);
      } catch (cause) {
        toast.error(cause instanceof Error ? cause.message : "Failed to remove server");
      } finally {
        setSavingServer(false);
      }
    },
    [rpc],
  );

  const handleToggleBankEnabled = useCallback(
    async (bank: HindsightBank) => {
      if (togglingBankRef !== null) return;
      const nextEnabled = bank.disabled;
      setTogglingBankRef(bank.bankRef);
      try {
        const res = await rpc.call("setBankEnabled", {
          serverId: bank.serverId,
          bankId: bank.bankId,
          enabled: nextEnabled,
        });
        setState((prev) =>
          prev
            ? {
                ...prev,
                banks: res.banks,
                defaults: res.defaults,
                mentions: res.mentions,
              }
            : prev,
        );
        toast.success(
          nextEnabled
            ? `Enabled "${bank.bankId}" in BB`
            : `Disabled "${bank.bankId}" across BB`,
        );
      } catch (cause) {
        toast.error(
          cause instanceof Error ? cause.message : "Failed to update bank visibility",
        );
      } finally {
        setTogglingBankRef(null);
      }
    },
    [rpc, togglingBankRef],
  );

  const handleSaveDefaultBanks = useCallback(
    async (patch: { recallBanks?: string[]; retainBanks?: string[] }) => {
      setSavingDefaults(true);
      try {
        const { defaults } = await rpc.call("setDefaultBanks", patch);
        setState((prev) => (prev ? { ...prev, defaults } : prev));
      } catch (cause) {
        toast.error(
          cause instanceof Error ? cause.message : "Failed to update default banks",
        );
      } finally {
        setSavingDefaults(false);
      }
    },
    [rpc],
  );

  const handleToggleProvider = useCallback(
    async (providerId: string, enabled: boolean) => {
      if (!state) return;
      setSavingProviders(true);
      const nextDisabled = enabled
        ? state.disabledProviders.filter((id) => id !== providerId)
        : Array.from(new Set([...state.disabledProviders, providerId]));
      try {
        const { disabledProviders } = await rpc.call("setDisabledProviders", {
          disabledProviders: nextDisabled,
        });
        setState((prev) => (prev ? { ...prev, disabledProviders } : prev));
      } catch (cause) {
        toast.error(
          cause instanceof Error ? cause.message : "Failed to update provider setting",
        );
      } finally {
        setSavingProviders(false);
      }
    },
    [rpc, state],
  );

  const handleSaveMentions = useCallback(
    async (nextConfig: MentionFilterConfig) => {
      setSavingMentions(true);
      try {
        const { mentions } = await rpc.call("setMentionConfig", nextConfig);
        setState((prev) => (prev ? { ...prev, mentions } : prev));
      } catch (cause) {
        toast.error(
          cause instanceof Error ? cause.message : "Failed to update @ mention filters",
        );
      } finally {
        setSavingMentions(false);
      }
    },
    [rpc],
  );

  const handleSaveAutoRecall = useCallback(
    async (nextConfig: AutoRecallConfig) => {
      setSavingAutoRecall(true);
      try {
        const { autoRecall } = await rpc.call("setAutoRecallConfig", nextConfig);
        setState((prev) => (prev ? { ...prev, autoRecall } : prev));
      } catch (cause) {
        toast.error(
          cause instanceof Error ? cause.message : "Failed to update auto-recall settings",
        );
      } finally {
        setSavingAutoRecall(false);
      }
    },
    [rpc],
  );

  const handleSaveAutoRetain = useCallback(
    async (nextConfig: AutoRetainConfig) => {
      setSavingAutoRetain(true);
      try {
        const { autoRetain } = await rpc.call("setAutoRetainConfig", nextConfig);
        setState((prev) => (prev ? { ...prev, autoRetain } : prev));
      } catch (cause) {
        toast.error(
          cause instanceof Error ? cause.message : "Failed to update auto-retain settings",
        );
      } finally {
        setSavingAutoRetain(false);
      }
    },
    [rpc],
  );

  const handleSaveRoutingRules = useCallback(
    async (nextRules: RoutingRule[]) => {
      setSavingRoutingRules(true);
      try {
        const { routingRules: saved } = await rpc.call("setRoutingRules", {
          rules: nextRules,
        });
        setState((prev) => (prev ? { ...prev, routingRules: saved } : prev));
        toast.success("Routing rules updated");
      } catch (cause) {
        toast.error(
          cause instanceof Error ? cause.message : "Failed to update routing rules",
        );
      } finally {
        setSavingRoutingRules(false);
      }
    },
    [rpc],
  );

  useEffect(() => {
    if (state) {
      setSyncIntervalMin(String(state.defaults.serverSyncIntervalMinutes));
    }
  }, [state?.defaults.serverSyncIntervalMinutes]);

  const handleCommitSyncInterval = useCallback(async () => {
    if (!state) return;
    const current = state.defaults.serverSyncIntervalMinutes;
    const trimmed = syncIntervalMin.trim();
    if (!trimmed) {
      setSyncIntervalMin(String(current));
      return;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 0 || parsed > 1440) {
      toast.error("Auto-refresh interval must be a whole number from 0 to 1440 minutes");
      setSyncIntervalMin(String(current));
      return;
    }
    if (parsed === current) return;
    setSavingSyncInterval(true);
    try {
      const { defaults } = await rpc.call("setServerSyncInterval", {
        intervalMinutes: parsed,
      });
      setState((prev) => (prev ? { ...prev, defaults } : prev));
    } catch (cause) {
      toast.error(
        cause instanceof Error ? cause.message : "Failed to update refresh interval",
      );
      setSyncIntervalMin(String(current));
    } finally {
      setSavingSyncInterval(false);
    }
  }, [rpc, state, syncIntervalMin]);

  if (loadError) {
    return (
      <SettingsList>
        <SettingsListItem
          title="Could not load Hindsight state"
          error={loadError}
          control={
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => void loadState()}
            >
              Retry
            </Button>
          }
        />
      </SettingsList>
    );
  }

  if (!state) {
    return (
      <SettingsList>
        <SettingsListMessage>Loading Hindsight status…</SettingsListMessage>
      </SettingsList>
    );
  }

  const {
    defaults,
    servers,
    banks,
    providers,
    projects,
    hosts,
    disabledProviders,
    routingRules,
    mentions,
    mentionSources,
    autoRecall,
    autoRetain,
  } = state;

  const enabledBanks = banks.filter((b) => !b.disabled);

  const banksByServer = new Map<string, HindsightBank[]>();
  for (const bank of banks) {
    const list = banksByServer.get(bank.serverId);
    if (list) list.push(bank);
    else banksByServer.set(bank.serverId, [bank]);
  }

  const enabledBanksByServer = new Map<string, HindsightBank[]>();
  for (const bank of enabledBanks) {
    const list = enabledBanksByServer.get(bank.serverId);
    if (list) list.push(bank);
    else enabledBanksByServer.set(bank.serverId, [bank]);
  }
  const serversWithEnabledBanks = servers.filter(
    (s) => (enabledBanksByServer.get(s.id)?.length ?? 0) > 0,
  );

  const recallBankSet = new Set(defaults.defaultRecallBanks);
  const retainBankSet = new Set(defaults.defaultRetainBanks);
  const enabledBankRefSet = new Set(enabledBanks.map((b) => b.bankRef));
  const uncachedDefaultRefs = Array.from(
    new Set([...defaults.defaultRecallBanks, ...defaults.defaultRetainBanks]),
  ).filter((ref) => !enabledBankRefSet.has(ref));

  function toggleDefaultBank(bankRef: string, kind: "recall" | "retain") {
    if (kind === "recall") {
      const next = recallBankSet.has(bankRef)
        ? defaults.defaultRecallBanks.filter((ref) => ref !== bankRef)
        : [...defaults.defaultRecallBanks, bankRef];
      void handleSaveDefaultBanks({ recallBanks: next });
      return;
    }
    const next = retainBankSet.has(bankRef)
      ? defaults.defaultRetainBanks.filter((ref) => ref !== bankRef)
      : [...defaults.defaultRetainBanks, bankRef];
    void handleSaveDefaultBanks({ retainBanks: next });
  }

  function toggleDefaultBankBoth(bankRef: string) {
    const bothSelected = recallBankSet.has(bankRef) && retainBankSet.has(bankRef);
    const nextRecall = bothSelected
      ? defaults.defaultRecallBanks.filter((ref) => ref !== bankRef)
      : recallBankSet.has(bankRef)
        ? defaults.defaultRecallBanks
        : [...defaults.defaultRecallBanks, bankRef];
    const nextRetain = bothSelected
      ? defaults.defaultRetainBanks.filter((ref) => ref !== bankRef)
      : retainBankSet.has(bankRef)
        ? defaults.defaultRetainBanks
        : [...defaults.defaultRetainBanks, bankRef];
    void handleSaveDefaultBanks({ recallBanks: nextRecall, retainBanks: nextRetain });
  }

  const disabledProviderSet = new Set(disabledProviders);
  const enabledMentionSourceSet = new Set<MentionSourceId>(mentions.enabledSources);

  const bankScopeOptions: Array<{ value: MentionBankScope["kind"]; label: string }> = [
    { value: "thread", label: "Thread banks" },
    { value: "all", label: "All fetched" },
    { value: "custom", label: "Selected" },
  ];

  const hasServers = servers.length > 0;

  return (
    <TooltipProvider delayDuration={300}>
    <div className="space-y-5">
      <SettingsList
        title="Hindsight Servers"
        description="Connect one or more Hindsight servers (e.g. Cloud and Local). Click any bank chip below to enable or disable it across BB."
      >
        {servers.length === 0 ? (
          <div className="space-y-2.5">
            <p className="text-xs text-muted-foreground">
              Add your first Hindsight server below to connect and fetch its memory banks.
            </p>
            <ServerEditorForm
              mode="add"
              showDefaultToggle={false}
              busy={savingServer}
              onSubmit={handleAddServer}
            />
          </div>
        ) : (
          <>
            {servers.map((server) => {
              const serverBanks = banksByServer.get(server.id) ?? [];
              const checkedAt =
                server.connection.status !== "unknown"
                  ? formatCheckedAt(server.connection.checkedAt)
                  : null;
              const isFetchingThis =
                fetchingServerId === "all" || fetchingServerId === server.id;
              const isEditingThis = editingServerId === server.id;

              return (
                <div key={server.id} className="space-y-3 py-3.5 first:pt-0 last:pb-0">
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                    <div className="flex min-w-0 items-start gap-3">
                      <div className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border/70 bg-muted/40">
                        <HindsightMark className="size-4 text-foreground" />
                      </div>

                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-medium leading-tight text-foreground">
                            {server.name}
                          </span>
                          {servers.length > 1 && server.isDefault ? (
                            <Badge
                              variant="secondary"
                              className="h-4 px-1.5 text-[10px] font-normal"
                            >
                              Default
                            </Badge>
                          ) : null}
                          {server.isPrivate ? (
                            <Badge
                              variant="outline"
                              className="h-4 gap-1 px-1.5 text-[10px] font-normal text-muted-foreground"
                            >
                              <Icon name="Lock" className="size-2.5" aria-hidden />
                              Private
                            </Badge>
                          ) : null}
                          {server.pinnedBankId ? (
                            <Badge
                              variant="outline"
                              className="h-4 px-1.5 text-[10px] font-normal text-muted-foreground"
                            >
                              Single bank
                            </Badge>
                          ) : null}
                          {renderStatusPill(server)}
                          {checkedAt ? (
                            <span className="text-xs text-muted-foreground">
                              checked {checkedAt}
                            </span>
                          ) : null}
                        </div>

                        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-muted-foreground">
                          <span className="font-mono">{formatDisplayHost(server.apiUrl)}</span>
                          {servers.length > 1 ? (
                            <span className="font-mono text-[11px] opacity-75">
                              id: {server.id}
                            </span>
                          ) : null}
                          {server.hasApiKey ? (
                            <span className="inline-flex items-center gap-1 text-[11px] opacity-80">
                              <Icon name="Lock" className="size-3" aria-hidden />
                              API key set
                            </span>
                          ) : null}
                        </div>

                        {server.connection.status === "error" && server.connection.error ? (
                          <p role="alert" className="pt-1 text-xs text-destructive">
                            {server.connection.error}
                          </p>
                        ) : serverBanks.length > 0 ? (
                          <div className="flex flex-wrap items-center gap-1.5 pt-1">
                            {serverBanks.map((bank) => {
                              const facts = formatFactCount(bank.factCount);
                              const isToggling = togglingBankRef === bank.bankRef;
                              return (
                                <Tooltip key={bank.bankRef}>
                                  <TooltipTrigger asChild>
                                    <button
                                      type="button"
                                      disabled={isToggling}
                                      aria-pressed={!bank.disabled}
                                      onClick={() => void handleToggleBankEnabled(bank)}
                                      className={cn(
                                        "inline-flex cursor-pointer items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[11px] transition-colors disabled:opacity-50",
                                        bank.disabled
                                          ? "border-dashed border-border/50 bg-transparent text-muted-foreground/55 line-through hover:border-border hover:text-muted-foreground"
                                          : "border-border/70 bg-muted/35 text-foreground hover:border-border hover:bg-muted/70",
                                      )}
                                    >
                                      <span>{bank.bankId}</span>
                                      {facts !== null ? (
                                        <span className="text-[10px] text-muted-foreground no-underline">
                                          {facts}
                                        </span>
                                      ) : null}
                                    </button>
                                  </TooltipTrigger>
                                  <TooltipContent side="top" sideOffset={5}>
                                    {bank.disabled
                                      ? "Disabled in BB — click to enable"
                                      : "Click to disable in BB"}
                                  </TooltipContent>
                                </Tooltip>
                              );
                            })}
                            {serverBanks.some((b) => b.disabled) ? (
                              <span className="pl-0.5 text-[11px] text-muted-foreground/75">
                                ({serverBanks.filter((b) => b.disabled).length} disabled)
                              </span>
                            ) : null}
                          </div>
                        ) : (
                          <p className="pt-0.5 text-xs text-muted-foreground">
                            {server.connection.status === "connected"
                              ? "Connected — no banks found on this server yet."
                              : "Click Fetch banks to load available memory banks."}
                          </p>
                        )}
                      </div>
                    </div>

                    <div className="shrink-0">
                      <ServerActionsMenu
                        server={server}
                        showSetDefault={servers.length > 1 && !server.isDefault}
                        isEditing={isEditingThis}
                        isFetching={isFetchingThis}
                        busy={savingServer}
                        onFetch={() => handleFetchBanks(server.id)}
                        onToggleEdit={() => {
                          setAddingServer(false);
                          setEditingServerId((cur) =>
                            cur === server.id ? null : server.id,
                          );
                        }}
                        onSetDefault={() => handleSetDefaultServer(server)}
                        onDelete={() => handleDeleteServer(server)}
                      />
                    </div>
                  </div>

                  {isEditingThis ? (
                    <ServerEditorForm
                      mode="edit"
                      initial={server}
                      showDefaultToggle={servers.length > 1}
                      busy={savingServer}
                      onSubmit={(values) => handleUpdateServer(server.id, values)}
                      onCancel={() => setEditingServerId(null)}
                    />
                  ) : null}
                </div>
              );
            })}

            {addingServer ? (
              <div className="py-3.5 first:pt-0 last:pb-0">
                <ServerEditorForm
                  mode="add"
                  showDefaultToggle={servers.length > 0}
                  busy={savingServer}
                  onSubmit={handleAddServer}
                  onCancel={() => setAddingServer(false)}
                />
              </div>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-2 py-3.5 first:pt-0 last:pb-0">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 gap-1.5 px-2.5 text-xs"
                  onClick={() => {
                    setEditingServerId(null);
                    setAddingServer(true);
                  }}
                >
                  <Icon name="Plus" className="size-3.5" aria-hidden />
                  Add server
                </Button>

                {servers.length > 1 ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground"
                    disabled={fetchingServerId !== null}
                    onClick={() => void handleFetchBanks()}
                  >
                    <Icon
                      name="ArrowReloadHorizontal"
                      className={cn(
                        "size-3.5",
                        fetchingServerId === "all" && "animate-spin",
                      )}
                      aria-hidden
                    />
                    {fetchingServerId === "all" ? "Fetching all…" : "Fetch all servers"}
                  </Button>
                ) : null}
              </div>
            )}

            <SettingsListItem
              title="Auto-refresh interval"
              description="Periodically sync server health, bank lists, missions, and fact counts in the background (0 = manual only, max 1440)."
              control={
                <NumberUnitInput
                  value={syncIntervalMin}
                  unit="min"
                  ariaLabel="Server auto-refresh interval in minutes"
                  step="5"
                  min={0}
                  max={1440}
                  disabled={savingSyncInterval}
                  onChange={setSyncIntervalMin}
                  onCommit={() => void handleCommitSyncInterval()}
                />
              }
            />
          </>
        )}
      </SettingsList>

      <SettingsList
        title="Default Sync Banks"
        description="Threads inherit these banks unless overridden from the composer Hindsight button. Toggle Recall or Retain per bank (or click a bank name to toggle both)."
      >
        {serversWithEnabledBanks.length === 0 && uncachedDefaultRefs.length === 0 ? (
          <SettingsListMessage>
            {hasServers
              ? "No enabled banks available. Enable or fetch banks from a server above."
              : "Add a Hindsight server above to choose default Recall and Retain banks."}
          </SettingsListMessage>
        ) : (
          <>
            {serversWithEnabledBanks.map((server) => {
              const serverEnabledBanks = enabledBanksByServer.get(server.id) ?? [];
              return (
                <div
                  key={server.id}
                  role="listitem"
                  className="space-y-2 py-2.5 text-sm first:pt-0 last:pb-0"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-xs font-medium text-subtle-foreground">
                      {server.name}
                    </span>
                    {server.isDefault && servers.length > 1 ? (
                      <Badge
                        variant="outline"
                        className="h-4 px-1.5 text-[10px] font-normal text-subtle-foreground"
                      >
                        Default
                      </Badge>
                    ) : null}
                    {server.isPrivate ? (
                      <Badge
                        variant="outline"
                        className="h-4 px-1.5 text-[10px] font-normal text-amber-600 dark:text-amber-400"
                      >
                        Private
                      </Badge>
                    ) : null}
                  </div>

                  <div className="space-y-1.5">
                    {serverEnabledBanks.map((bank) => {
                      const inRecall = recallBankSet.has(bank.bankRef);
                      const inRetain = retainBankSet.has(bank.bankRef);
                      const factSummary =
                        bank.factCount !== null
                          ? `${bank.factCount.toLocaleString()} facts`
                          : null;
                      return (
                        <div
                          key={bank.bankRef}
                          className="flex flex-wrap items-center justify-between gap-2"
                        >
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <button
                                type="button"
                                disabled={savingDefaults}
                                onClick={() => toggleDefaultBankBoth(bank.bankRef)}
                                className="flex min-w-0 cursor-pointer items-center gap-1.5 text-left transition-opacity hover:opacity-80 disabled:opacity-50"
                              >
                                <span
                                  className={cn(
                                    "truncate font-mono text-xs",
                                    inRecall || inRetain
                                      ? "font-medium text-foreground"
                                      : "text-subtle-foreground",
                                  )}
                                >
                                  {bank.bankId}
                                </span>
                                {factSummary ? (
                                  <span className="shrink-0 text-[11px] text-subtle-foreground/65">
                                    · {factSummary}
                                  </span>
                                ) : null}
                              </button>
                            </TooltipTrigger>
                            <TooltipContent side="top" sideOffset={5}>
                              {inRecall && inRetain
                                ? "Click to remove from both Recall and Retain"
                                : "Click to select for both Recall and Retain"}
                              {bank.mission ? ` — ${bank.mission}` : ""}
                            </TooltipContent>
                          </Tooltip>

                          <div className="flex shrink-0 items-center gap-1.5">
                            <button
                              type="button"
                              disabled={savingDefaults}
                              aria-pressed={inRecall}
                              onClick={() => toggleDefaultBank(bank.bankRef, "recall")}
                              className={cn(
                                "inline-flex h-6 cursor-pointer items-center gap-1 rounded border px-2 text-[11px] transition-colors disabled:opacity-50",
                                inRecall
                                  ? "border-border/90 bg-muted/65 font-medium text-foreground hover:bg-muted"
                                  : "border-dashed border-border/60 bg-transparent text-subtle-foreground/60 line-through hover:border-border hover:text-foreground",
                              )}
                            >
                              <Icon name="hindsight/recall" className="size-3" aria-hidden />
                              <span>Recall</span>
                            </button>
                            <button
                              type="button"
                              disabled={savingDefaults}
                              aria-pressed={inRetain}
                              onClick={() => toggleDefaultBank(bank.bankRef, "retain")}
                              className={cn(
                                "inline-flex h-6 cursor-pointer items-center gap-1 rounded border px-2 text-[11px] transition-colors disabled:opacity-50",
                                inRetain
                                  ? "border-border/90 bg-muted/65 font-medium text-foreground hover:bg-muted"
                                  : "border-dashed border-border/60 bg-transparent text-subtle-foreground/60 line-through hover:border-border hover:text-foreground",
                              )}
                            >
                              <Icon name="Database" className="size-3" aria-hidden />
                              <span>Retain</span>
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}

            {uncachedDefaultRefs.length > 0 ? (
              <div
                role="listitem"
                className="space-y-1.5 py-2.5 text-sm first:pt-0 last:pb-0"
              >
                <span className="text-xs font-medium text-subtle-foreground">
                  Other selected banks
                </span>
                {uncachedDefaultRefs.map((ref) => {
                  const inRecall = recallBankSet.has(ref);
                  const inRetain = retainBankSet.has(ref);
                  return (
                    <div
                      key={ref}
                      className="flex flex-wrap items-center justify-between gap-2"
                    >
                      <span className="truncate font-mono text-xs text-foreground">
                        {formatBankRefLabel(ref, servers)}
                      </span>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          disabled={savingDefaults}
                          aria-pressed={inRecall}
                          onClick={() => toggleDefaultBank(ref, "recall")}
                          className={cn(
                            "inline-flex h-6 cursor-pointer items-center gap-1 rounded border px-2 text-[11px] transition-colors disabled:opacity-50",
                            inRecall
                              ? "border-border/90 bg-muted/65 font-medium text-foreground hover:bg-muted"
                              : "border-dashed border-border/60 bg-transparent text-subtle-foreground/60 line-through hover:border-border hover:text-foreground",
                          )}
                        >
                          <Icon name="hindsight/recall" className="size-3" aria-hidden />
                          <span>Recall</span>
                        </button>
                        <button
                          type="button"
                          disabled={savingDefaults}
                          aria-pressed={inRetain}
                          onClick={() => toggleDefaultBank(ref, "retain")}
                          className={cn(
                            "inline-flex h-6 cursor-pointer items-center gap-1 rounded border px-2 text-[11px] transition-colors disabled:opacity-50",
                            inRetain
                              ? "border-border/90 bg-muted/65 font-medium text-foreground hover:bg-muted"
                              : "border-dashed border-border/60 bg-transparent text-subtle-foreground/60 line-through hover:border-border hover:text-foreground",
                          )}
                        >
                          <Icon name="Database" className="size-3" aria-hidden />
                          <span>Retain</span>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : null}

            {defaults.defaultRecallBanks.length === 0 &&
            defaults.defaultRetainBanks.length === 0 ? (
              <div
                role="listitem"
                className="flex items-center gap-2 py-2.5 text-xs text-amber-600 first:pt-0 last:pb-0 dark:text-amber-400"
              >
                <Icon name="AlertTriangle" className="size-3.5 shrink-0" aria-hidden />
                <span>
                  No default Recall or Retain banks selected yet — toggle a bank above to set a default target.
                </span>
              </div>
            ) : null}
          </>
        )}
      </SettingsList>

      <RoutingRulesCard
        rules={routingRules}
        projects={projects}
        hosts={hosts}
        providers={providers}
        enabledBanks={enabledBanks}
        servers={servers}
        defaultServerId={defaults.defaultServerId}
        busy={savingRoutingRules}
        onSave={handleSaveRoutingRules}
        onRefreshBanks={hasServers ? () => handleFetchBanks() : undefined}
      />

      <AutoRecallSettingsCard
        config={autoRecall}
        busy={savingAutoRecall}
        onSave={handleSaveAutoRecall}
      />

      <AutoRetainSettingsCard
        config={autoRetain}
        busy={savingAutoRetain}
        onSave={handleSaveAutoRetain}
      />

      <SettingsList
        title="Agent Providers (Tools & Skill)"
        description="Choose which BB agent providers receive Hindsight tools, skill instructions, and auto-recall. Turn off a provider if it already runs its own built-in Hindsight integration. Changes apply on each provider's next session start."
      >
        {providers.length === 0 ? (
          <SettingsListMessage>
            No BB providers reported yet. Newly enabled providers receive Hindsight tools automatically unless excluded here.
          </SettingsListMessage>
        ) : (
          providers.map((provider) => {
            const enabled = !disabledProviderSet.has(provider.id);
            const liveProvider = liveProviderById.get(provider.id);
            return (
              <SettingsListItem
                key={provider.id}
                leading={
                  <ProviderIcon
                    providerKind="agent"
                    provider={liveProvider ?? { id: provider.id }}
                    className="size-4 shrink-0 text-foreground"
                    aria-hidden
                  />
                }
                title={provider.displayName}
                meta={[provider.id, provider.available ? null : "unavailable"]}
                control={
                  <Switch
                    aria-label={`Enable Hindsight tools for ${provider.displayName}`}
                    checked={enabled}
                    disabled={savingProviders}
                    onCheckedChange={(checked) =>
                      void handleToggleProvider(provider.id, checked)
                    }
                  />
                }
              />
            );
          })
        )}
      </SettingsList>

      <SettingsList
        title="@ Mention Filters"
        description="Choose what appears when you type @ in the composer. Narrow inline with page:, model:, directive:, mem:, or bank:<id> (or bank:<server>/<id>)."
      >
        {mentionSources.map((source) => {
          const checked = enabledMentionSourceSet.has(source.id);
          return (
            <SettingsListItem
              key={source.id}
              title={source.label}
              badge={
                <Badge variant="outline" className="font-mono text-[10px] font-normal">
                  {source.prefix}
                </Badge>
              }
              description={source.description}
              control={
                <Switch
                  aria-label={`Show ${source.label} in @ mentions`}
                  checked={checked}
                  disabled={savingMentions}
                  onCheckedChange={(nextChecked) => {
                    const nextSources = nextChecked
                      ? Array.from(new Set([...mentions.enabledSources, source.id]))
                      : mentions.enabledSources.filter((id) => id !== source.id);
                    void handleSaveMentions({
                      ...mentions,
                      enabledSources: nextSources,
                    });
                  }}
                />
              }
            />
          );
        })}

        <SettingsListItem
          title="Bank scope for @ mentions"
          description="Which bank(s) the composer searches unless narrowed inline. Servers marked Private are skipped in All fetched."
          control={
            <div className="flex flex-wrap items-center gap-1">
              {bankScopeOptions.map((option) => {
                const active = mentions.bankScope.kind === option.value;
                return (
                  <Button
                    key={option.value}
                    type="button"
                    size="sm"
                    variant={active ? "secondary" : "ghost"}
                    className={cn(
                      "h-7 px-2 text-xs",
                      !active && "text-muted-foreground",
                    )}
                    disabled={savingMentions}
                    onClick={() => {
                      if (active) return;
                      if (option.value === "custom") {
                        const seed =
                          defaults.defaultRecallBanks.length > 0
                            ? defaults.defaultRecallBanks
                            : enabledBanks[0]
                              ? [enabledBanks[0].bankRef]
                              : [];
                        if (seed.length === 0) {
                          toast.error(
                            "Fetch or enable at least one bank before selecting custom @ mention banks.",
                          );
                          return;
                        }
                        void handleSaveMentions({
                          ...mentions,
                          bankScope: { kind: "custom", banks: seed },
                        });
                        return;
                      }
                      void handleSaveMentions({
                        ...mentions,
                        bankScope: { kind: option.value },
                      });
                    }}
                  >
                    {option.label}
                  </Button>
                );
              })}
            </div>
          }
        />

        {mentions.bankScope.kind === "custom" ? (
          <SettingsListItem
            title="Selected @ mention banks"
            description="Only these banks will be searched when mentioning Hindsight items."
            control={
              <BankMultiSelect
                label="Mention banks"
                selected={mentions.bankScope.banks}
                banks={enabledBanks}
                servers={servers}
                defaultServerId={defaults.defaultServerId}
                busy={savingMentions}
                onChange={(banks) =>
                  void handleSaveMentions({
                    ...mentions,
                    bankScope:
                      banks.length > 0
                        ? { kind: "custom", banks }
                        : { kind: "thread" },
                  })
                }
                onRefreshBanks={hasServers ? () => handleFetchBanks() : undefined}
              />
            }
          />
        ) : null}
      </SettingsList>
    </div>
    </TooltipProvider>
  );
}
