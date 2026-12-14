import { useState } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { SettingsList, SettingsListMessage } from "@/components/ui/settings-section";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import {
  formatBankRefLabel,
  routingRuleSchema,
  type BankRuleOverride,
  type HindsightBank,
  type HindsightServerSummary,
  type HostSummary,
  type ProjectSummary,
  type ProviderInfoSummary,
  type RoutingRule,
} from "@/shared/types";
import { BankMultiSelect } from "../components/BankMultiSelect";

type TriState = "inherit" | "on" | "off";
type BankOverrideMode = "inherit" | "replace" | "append";

interface RuleDraft {
  id: string;
  name: string;
  enabled: boolean;
  projectIds: string[];
  hostIds: string[];
  providerIds: string[];
  actionKind: "configure" | "disable";
  recallMode: BankOverrideMode;
  recallBanks: string[];
  retainMode: BankOverrideMode;
  retainBanks: string[];
  autoRecall: TriState;
  autoRetain: TriState;
  firstTurnWait: TriState;
}

function makeRuleId(name: string, existingIds: readonly string[]): string {
  const taken = new Set(existingIds.map((id) => id.toLowerCase()));
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 36) || "rule";
  if (!taken.has(base)) return base;
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${base}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}-${Date.now().toString(36)}`;
}

function emptyDraft(): RuleDraft {
  return {
    id: "",
    name: "",
    enabled: true,
    projectIds: [],
    hostIds: [],
    providerIds: [],
    actionKind: "configure",
    recallMode: "inherit",
    recallBanks: [],
    retainMode: "inherit",
    retainBanks: [],
    autoRecall: "inherit",
    autoRetain: "inherit",
    firstTurnWait: "inherit",
  };
}

function ruleToDraft(rule: RoutingRule): RuleDraft {
  const base: RuleDraft = {
    id: rule.id,
    name: rule.name,
    enabled: rule.enabled,
    projectIds: [...rule.match.projectIds],
    hostIds: [...rule.match.hostIds],
    providerIds: [...rule.match.providerIds],
    actionKind: rule.action.kind,
    recallMode: "inherit",
    recallBanks: [],
    retainMode: "inherit",
    retainBanks: [],
    autoRecall: "inherit",
    autoRetain: "inherit",
    firstTurnWait: "inherit",
  };
  if (rule.action.kind === "configure") {
    if (rule.action.recallBanks) {
      base.recallMode = rule.action.recallBanks.mode;
      base.recallBanks = [...rule.action.recallBanks.banks];
    }
    if (rule.action.retainBanks) {
      base.retainMode = rule.action.retainBanks.mode;
      base.retainBanks = [...rule.action.retainBanks.banks];
    }
    if (rule.action.autoRecall !== undefined) {
      base.autoRecall = rule.action.autoRecall ? "on" : "off";
    }
    if (rule.action.autoRetain !== undefined) {
      base.autoRetain = rule.action.autoRetain ? "on" : "off";
    }
    if (rule.action.firstTurnWait !== undefined) {
      base.firstTurnWait = rule.action.firstTurnWait ? "on" : "off";
    }
  }
  return base;
}

function triToOptionalBool(value: TriState): boolean | undefined {
  if (value === "on") return true;
  if (value === "off") return false;
  return undefined;
}

function buildBankOverride(
  mode: BankOverrideMode,
  banks: string[],
): BankRuleOverride | undefined {
  if (mode === "inherit") return undefined;
  return mode === "append" ? { mode: "append", banks } : { mode: "replace", banks };
}

function toggleStringId(list: string[], id: string): string[] {
  return list.includes(id) ? list.filter((item) => item !== id) : [...list, id];
}

function describeBankOverride(
  label: string,
  ov: BankRuleOverride | undefined,
  servers: readonly HindsightServerSummary[],
): string | null {
  if (!ov) return null;
  if (ov.mode === "replace" && ov.banks.length === 0) return `${label}: none`;
  const names = ov.banks.map((b) => formatBankRefLabel(b, servers)).join(", ");
  return ov.mode === "append" ? `${label}: +${names}` : `${label}: ${names}`;
}

export interface RoutingRulesCardProps {
  rules: readonly RoutingRule[];
  projects: readonly ProjectSummary[];
  hosts: readonly HostSummary[];
  providers: readonly ProviderInfoSummary[];
  enabledBanks: readonly HindsightBank[];
  servers: readonly HindsightServerSummary[];
  defaultServerId: string | null;
  busy: boolean;
  onSave: (nextRules: RoutingRule[]) => Promise<void>;
  onRefreshBanks?: () => Promise<void>;
}

export function RoutingRulesCard({
  rules,
  projects,
  hosts,
  providers,
  enabledBanks,
  servers,
  defaultServerId,
  busy,
  onSave,
  onRefreshBanks,
}: RoutingRulesCardProps) {
  const [editingIndex, setEditingIndex] = useState<number | "new" | null>(null);
  const [draft, setDraft] = useState<RuleDraft>(emptyDraft);

  const projectNameById = new Map(projects.map((p) => [p.id, p.name]));
  const hostNameById = new Map(hosts.map((h) => [h.id, h.name]));
  const providerNameById = new Map(providers.map((p) => [p.id, p.displayName]));

  function startNew() {
    setDraft(emptyDraft());
    setEditingIndex("new");
  }

  function startEdit(index: number) {
    const rule = rules[index];
    if (!rule) return;
    setDraft(ruleToDraft(rule));
    setEditingIndex(index);
  }

  function cancelEdit() {
    setEditingIndex(null);
  }

  async function handleSaveDraft() {
    const trimmedName = draft.name.trim();
    if (!trimmedName) {
      toast.error("Give this routing rule a short name.");
      return;
    }
    if (
      draft.projectIds.length === 0 &&
      draft.hostIds.length === 0 &&
      draft.providerIds.length === 0
    ) {
      toast.error("Select at least one project, machine, or provider to match.");
      return;
    }

    const action =
      draft.actionKind === "disable"
        ? ({ kind: "disable" } as const)
        : ({
            kind: "configure" as const,
            ...(triToOptionalBool(draft.autoRecall) !== undefined
              ? { autoRecall: triToOptionalBool(draft.autoRecall) }
              : {}),
            ...(triToOptionalBool(draft.autoRetain) !== undefined
              ? { autoRetain: triToOptionalBool(draft.autoRetain) }
              : {}),
            ...(triToOptionalBool(draft.firstTurnWait) !== undefined
              ? { firstTurnWait: triToOptionalBool(draft.firstTurnWait) }
              : {}),
            ...(buildBankOverride(draft.recallMode, draft.recallBanks)
              ? { recallBanks: buildBankOverride(draft.recallMode, draft.recallBanks) }
              : {}),
            ...(buildBankOverride(draft.retainMode, draft.retainBanks)
              ? { retainBanks: buildBankOverride(draft.retainMode, draft.retainBanks) }
              : {}),
          });

    const otherIds =
      editingIndex === "new"
        ? rules.map((r) => r.id)
        : rules.filter((_, i) => i !== editingIndex).map((r) => r.id);
    const id = draft.id || makeRuleId(trimmedName, otherIds);

    const parsed = routingRuleSchema.safeParse({
      id,
      name: trimmedName,
      enabled: draft.enabled,
      match: {
        projectIds: draft.projectIds,
        hostIds: draft.hostIds,
        providerIds: draft.providerIds,
      },
      action,
    });

    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]?.message ?? "Invalid routing rule.";
      toast.error(firstIssue);
      return;
    }

    const next = [...rules];
    if (editingIndex === "new") {
      next.push(parsed.data);
    } else if (typeof editingIndex === "number") {
      next[editingIndex] = parsed.data;
    }

    await onSave(next);
    setEditingIndex(null);
  }

  async function handleToggleEnabled(index: number, enabled: boolean) {
    const next = rules.map((r, i) => (i === index ? { ...r, enabled } : r));
    await onSave(next);
  }

  async function handleMove(index: number, delta: -1 | 1) {
    const target = index + delta;
    if (target < 0 || target >= rules.length) return;
    const next = [...rules];
    const [moved] = next.splice(index, 1);
    if (!moved) return;
    next.splice(target, 0, moved);
    await onSave(next);
  }

  async function handleDelete(index: number) {
    const next = rules.filter((_, i) => i !== index);
    if (editingIndex === index) setEditingIndex(null);
    await onSave(next);
  }

  function renderTriStateButtons(
    label: string,
    value: TriState,
    onChange: (next: TriState) => void,
  ) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-subtle-foreground">{label}</span>
        <div className="flex items-center gap-1">
          {(
            [
              { value: "inherit", label: "Inherit" },
              { value: "on", label: "On" },
              { value: "off", label: "Off" },
            ] as const
          ).map((opt) => {
            const active = value === opt.value;
            return (
              <Button
                key={opt.value}
                type="button"
                size="sm"
                variant={active ? "secondary" : "ghost"}
                className={cn("h-6 px-2 text-[11px]", !active && "text-muted-foreground")}
                disabled={busy}
                onClick={() => onChange(opt.value)}
              >
                {opt.label}
              </Button>
            );
          })}
        </div>
      </div>
    );
  }

  function renderBankOverrideControl(
    label: string,
    mode: BankOverrideMode,
    banks: string[],
    onChangeMode: (nextMode: BankOverrideMode) => void,
    onChangeBanks: (nextBanks: string[]) => void,
  ) {
    return (
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-subtle-foreground">{label}</span>
          <div className="flex items-center gap-1">
            {(
              [
                { value: "inherit", label: "Inherit" },
                { value: "replace", label: "Replace" },
                { value: "append", label: "Append" },
              ] as const
            ).map((opt) => {
              const active = mode === opt.value;
              return (
                <Button
                  key={opt.value}
                  type="button"
                  size="sm"
                  variant={active ? "secondary" : "ghost"}
                  className={cn("h-6 px-2 text-[11px]", !active && "text-muted-foreground")}
                  disabled={busy}
                  onClick={() => onChangeMode(opt.value)}
                >
                  {opt.label}
                </Button>
              );
            })}
          </div>
        </div>
        {mode !== "inherit" ? (
          <BankMultiSelect
            label={`${label} (${mode})`}
            selected={banks}
            banks={[...enabledBanks]}
            servers={[...servers]}
            defaultServerId={defaultServerId}
            busy={busy}
            onChange={onChangeBanks}
            onRefreshBanks={onRefreshBanks}
          />
        ) : null}
      </div>
    );
  }

  function renderChipPicker(
    title: string,
    options: Array<{ id: string; label: string }>,
    selected: string[],
    onToggle: (id: string) => void,
    emptyLabel: string,
  ) {
    return (
      <div className="space-y-1">
        <div className="flex items-center justify-between text-[11px] text-subtle-foreground">
          <span>{title}</span>
          <span>{selected.length === 0 ? "Any" : `${selected.length} selected`}</span>
        </div>
        {options.length === 0 ? (
          <p className="text-[11px] text-subtle-foreground/70">{emptyLabel}</p>
        ) : (
          <div className="flex flex-wrap gap-1.5">
            {options.map((opt) => {
              const active = selected.includes(opt.id);
              return (
                <button
                  key={opt.id}
                  type="button"
                  disabled={busy}
                  aria-pressed={active}
                  onClick={() => onToggle(opt.id)}
                  className={cn(
                    "inline-flex cursor-pointer items-center rounded border px-2 py-0.5 text-[11px] transition-colors disabled:opacity-50",
                    active
                      ? "border-border bg-secondary font-medium text-foreground"
                      : "border-border/60 bg-background text-muted-foreground hover:border-border hover:text-foreground",
                  )}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  const editorForm = (
    <div
      role="listitem"
      className="space-y-3 rounded-lg border border-border/80 bg-muted/20 p-3 text-sm"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-foreground">
          {editingIndex === "new" ? "New routing rule" : "Edit routing rule"}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-6 px-2 text-xs text-muted-foreground"
          disabled={busy}
          onClick={cancelEdit}
        >
          Cancel
        </Button>
      </div>

      <div className="space-y-1">
        <label className="text-[11px] text-subtle-foreground" htmlFor="hs-rule-name">
          Rule name
        </label>
        <Input
          id="hs-rule-name"
          value={draft.name}
          disabled={busy}
          placeholder="e.g. Work projects → Work bank, or Disable on secrets repo"
          onChange={(e) => setDraft((prev) => ({ ...prev, name: e.target.value }))}
          className="h-7 text-xs"
        />
      </div>

      <div className="space-y-2.5 border-t border-border/50 pt-2.5">
        <div className="text-[11px] font-medium text-foreground">
          When thread matches (AND across groups, OR within each group)
        </div>
        {renderChipPicker(
          "Projects",
          projects.map((p) => ({ id: p.id, label: p.name })),
          draft.projectIds,
          (id) => setDraft((prev) => ({ ...prev, projectIds: toggleStringId(prev.projectIds, id) })),
          "No BB projects found yet.",
        )}
        {renderChipPicker(
          "Machines (execution hosts)",
          hosts.map((h) => ({ id: h.id, label: h.name })),
          draft.hostIds,
          (id) => setDraft((prev) => ({ ...prev, hostIds: toggleStringId(prev.hostIds, id) })),
          "No BB machines found yet.",
        )}
        {renderChipPicker(
          "Agent providers",
          providers.map((p) => ({ id: p.id, label: p.displayName })),
          draft.providerIds,
          (id) =>
            setDraft((prev) => ({ ...prev, providerIds: toggleStringId(prev.providerIds, id) })),
          "No BB providers found yet.",
        )}
      </div>

      <div className="space-y-2.5 border-t border-border/50 pt-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[11px] font-medium text-foreground">Apply action</span>
          <div className="flex items-center gap-1">
            <Button
              type="button"
              size="sm"
              variant={draft.actionKind === "configure" ? "secondary" : "ghost"}
              className="h-6 px-2 text-[11px]"
              disabled={busy}
              onClick={() => setDraft((prev) => ({ ...prev, actionKind: "configure" }))}
            >
              Configure overrides
            </Button>
            <Button
              type="button"
              size="sm"
              variant={draft.actionKind === "disable" ? "secondary" : "ghost"}
              className="h-6 px-2 text-[11px]"
              disabled={busy}
              onClick={() => setDraft((prev) => ({ ...prev, actionKind: "disable" }))}
            >
              Disable Hindsight
            </Button>
          </div>
        </div>

        {draft.actionKind === "configure" ? (
          <div className="space-y-2.5 rounded-md border border-border/60 bg-background/70 p-2.5">
            {renderBankOverrideControl(
              "Recall banks",
              draft.recallMode,
              draft.recallBanks,
              (recallMode) => setDraft((prev) => ({ ...prev, recallMode })),
              (recallBanks) => setDraft((prev) => ({ ...prev, recallBanks })),
            )}
            {renderBankOverrideControl(
              "Retain banks",
              draft.retainMode,
              draft.retainBanks,
              (retainMode) => setDraft((prev) => ({ ...prev, retainMode })),
              (retainBanks) => setDraft((prev) => ({ ...prev, retainBanks })),
            )}
            <div className="space-y-1.5 border-t border-border/50 pt-2">
              {renderTriStateButtons("Auto-memory (recall/reflect)", draft.autoRecall, (autoRecall) =>
                setDraft((prev) => ({ ...prev, autoRecall })),
              )}
              {renderTriStateButtons("Auto-retain", draft.autoRetain, (autoRetain) =>
                setDraft((prev) => ({ ...prev, autoRetain })),
              )}
              {renderTriStateButtons("First-turn wait", draft.firstTurnWait, (firstTurnWait) =>
                setDraft((prev) => ({ ...prev, firstTurnWait })),
              )}
            </div>
          </div>
        ) : (
          <p className="text-[11px] text-subtle-foreground">
            Pauses Hindsight tools, auto-recall, auto-retain, and thread-scoped mentions on
            matching threads (unless explicitly re-enabled in the thread composer).
          </p>
        )}
      </div>

      <div className="flex items-center justify-end gap-1.5 pt-1">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-7 px-2.5 text-xs"
          disabled={busy}
          onClick={cancelEdit}
        >
          Cancel
        </Button>
        <Button
          type="button"
          size="sm"
          className="h-7 px-3 text-xs"
          disabled={busy}
          onClick={() => void handleSaveDraft()}
        >
          {editingIndex === "new" ? "Add rule" : "Save rule"}
        </Button>
      </div>
    </div>
  );

  return (
    <SettingsList
      title="Routing Rules (Project / Machine / Provider)"
      description="Automatically route threads to specific banks or settings based on BB project, execution machine, or agent provider. Rules evaluate top-to-bottom; per-thread composer overrides always win."
    >
      {rules.length === 0 && editingIndex !== "new" ? (
        <SettingsListMessage>
          No routing rules yet — all threads inherit Global Defaults unless overridden in the
          composer.
        </SettingsListMessage>
      ) : null}

      {rules.map((rule, index) => {
        if (editingIndex === index) {
          return <div key={rule.id}>{editorForm}</div>;
        }

        const matchBadges: string[] = [
          ...rule.match.projectIds.map((id) => `Project: ${projectNameById.get(id) ?? id}`),
          ...rule.match.hostIds.map((id) => `Machine: ${hostNameById.get(id) ?? id}`),
          ...rule.match.providerIds.map((id) => `Provider: ${providerNameById.get(id) ?? id}`),
        ];

        const effectBadges: string[] = [];
        if (rule.action.kind === "disable") {
          effectBadges.push("Disable Hindsight");
        } else {
          const rRecall = describeBankOverride("Recall", rule.action.recallBanks, servers);
          const rRetain = describeBankOverride("Retain", rule.action.retainBanks, servers);
          if (rRecall) effectBadges.push(rRecall);
          if (rRetain) effectBadges.push(rRetain);
          if (rule.action.autoRecall !== undefined) {
            effectBadges.push(`Auto-memory: ${rule.action.autoRecall ? "on" : "off"}`);
          }
          if (rule.action.autoRetain !== undefined) {
            effectBadges.push(`Auto-retain: ${rule.action.autoRetain ? "on" : "off"}`);
          }
          if (rule.action.firstTurnWait !== undefined) {
            effectBadges.push(`Turn-1 wait: ${rule.action.firstTurnWait ? "on" : "off"}`);
          }
        }

        return (
          <div
            key={rule.id}
            role="listitem"
            className={cn(
              "flex flex-wrap items-start justify-between gap-2 py-2.5 text-sm first:pt-0 last:pb-0",
              !rule.enabled && "opacity-55",
            )}
          >
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-mono text-[10px] text-subtle-foreground">#{index + 1}</span>
                <span className="text-xs font-medium text-foreground">{rule.name}</span>
                {!rule.enabled ? (
                  <Badge variant="outline" className="h-4 px-1.5 text-[10px] font-normal">
                    Paused
                  </Badge>
                ) : null}
              </div>

              <div className="flex flex-wrap items-center gap-1">
                {matchBadges.map((label) => (
                  <Badge
                    key={label}
                    variant="outline"
                    className="h-4 border-border/70 px-1.5 text-[10px] font-normal text-subtle-foreground"
                  >
                    {label}
                  </Badge>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-1">
                {effectBadges.map((label) => (
                  <span
                    key={label}
                    className={cn(
                      "rounded px-1.5 py-0.25 font-mono text-[10px]",
                      rule.action.kind === "disable"
                        ? "bg-destructive/10 text-destructive"
                        : "bg-muted/70 text-foreground/85",
                    )}
                  >
                    {label}
                  </span>
                ))}
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label="Move rule up"
                disabled={busy || index === 0}
                className="h-6 px-1.5 text-muted-foreground"
                onClick={() => void handleMove(index, -1)}
              >
                <Icon name="ChevronUp" className="size-3.5" aria-hidden />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label="Move rule down"
                disabled={busy || index === rules.length - 1}
                className="h-6 px-1.5 text-muted-foreground"
                onClick={() => void handleMove(index, 1)}
              >
                <Icon name="ChevronDown" className="size-3.5" aria-hidden />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={busy}
                className="h-6 px-2 text-xs text-muted-foreground"
                onClick={() => startEdit(index)}
              >
                Edit
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label="Delete rule"
                disabled={busy}
                className="h-6 px-1.5 text-muted-foreground hover:text-destructive"
                onClick={() => void handleDelete(index)}
              >
                <Icon name="Trash2" className="size-3.5" aria-hidden />
              </Button>
              <Switch
                aria-label={`Enable rule ${rule.name}`}
                checked={rule.enabled}
                disabled={busy}
                onCheckedChange={(checked) => void handleToggleEnabled(index, checked)}
              />
            </div>
          </div>
        );
      })}

      {editingIndex === "new" ? editorForm : null}

      {editingIndex === null ? (
        <div role="listitem" className="pt-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 gap-1.5 px-2.5 text-xs"
            disabled={busy}
            onClick={startNew}
          >
            <Icon name="Plus" className="size-3.5" aria-hidden />
            Add routing rule
          </Button>
        </div>
      ) : null}
    </SettingsList>
  );
}
