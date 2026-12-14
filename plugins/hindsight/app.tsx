import { definePluginApp, experimental_lazy } from "@get-bb/plugin-sdk/app";
import { RecallIcon, ReflectIcon } from "./ui/components/HindsightIcons.js";
import { HindsightComposerAction } from "./ui/composer/HindsightComposerAction.js";
import { useHindsightOverviewBadge } from "./ui/overview/useHindsightOverviewBadge.js";

/**
 * bb-plugin-hindsight — frontend entrypoint.
 *
 * Mounts four focused UI surfaces:
 * 1. `settingsSection` (lazy-loaded) for server management, default banks,
 *    auto-recall & auto-retain pipelines, per-provider gating, and `@` mentions.
 * 2. `navPanel` (lazy-loaded, attached to the left Sidebar) showing the durable
 *    SQLite retain outbox queue, delivery retries, and cross-thread memory stats.
 * 3. `experimental_tab` (lazy-loaded) Thread Memory Inspector showing per-thread
 *    auto-recall injections and auto-retain captures.
 * 4. `composer.customize` action button (Hindsight icon in the thread composer
 *    bar) opening a popover with per-thread session toggles and bank selectors.
 */

const HindsightSettingsSection = experimental_lazy(() =>
  import("./ui/settings/HindsightSettingsSection.js").then((module) => ({
    default: module.HindsightSettingsSection,
  })),
);

const HindsightOverviewPanel = experimental_lazy(() =>
  import("./ui/overview/HindsightOverviewPanel.js").then((module) => ({
    default: module.HindsightOverviewPanel,
  })),
);

const HindsightInspectorTab = experimental_lazy(() =>
  import("./ui/inspector/HindsightInspectorTab.js").then((module) => ({
    default: module.HindsightInspectorTab,
  })),
);

export default definePluginApp((app) => {
  app.experimental_icons.register({
    name: "hindsight/recall",
    component: RecallIcon,
  });
  app.experimental_icons.register({
    name: "hindsight/reflect",
    component: ReflectIcon,
  });

  app.slots.settingsSection({
    id: "banks-and-connection",
    component: HindsightSettingsSection,
  });

  app.slots.navPanel({
    id: "hindsight-overview",
    title: "Hindsight",
    // Unknown icon name falls back automatically to the plugin's official monochrome branding SVG.
    icon: "hindsight-brand",
    path: "overview",
    component: HindsightOverviewPanel,
    experimental_useBadge: useHindsightOverviewBadge,
  });

  app.slots.experimental_tab({
    id: "hindsight-memory",
    title: "Memory",
    icon: "Brain",
    tooltip: "Inspect Hindsight auto-recall & auto-retain history for this thread",
    layout: "padded",
    context: { kind: "thread" },
    availability: "action",
    component: HindsightInspectorTab,
  });

  app.composer.customize({
    id: "hindsight-controls",
    scopes: ["thread", "new-thread"],
    actions: [
      {
        id: "hindsight",
        component: HindsightComposerAction,
      },
    ],
  });
});
