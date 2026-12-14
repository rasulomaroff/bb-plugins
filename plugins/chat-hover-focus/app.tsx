import { useLayoutEffect, useRef } from "react";
import { definePluginApp, useBbNavigate, useSettings, useSidebarSplitLayout } from "@get-bb/plugin-sdk/app";
import { mountHoverFocus } from "./hover-focus";

function ChatHoverFocus() {
  const layout = useSidebarSplitLayout();
  const navigate = useBbNavigate();
  const { values, isLoading } = useSettings();
  const activateWholePane = !isLoading && values?.activateChatPaneOnHover === true;
  const activatePane = useRef<(paneId: string) => void>(() => {});

  useLayoutEffect(() => {
    activatePane.current = (paneId) => {
      if (!activateWholePane) return;
      const pane = layout?.panes.find((item) => item.paneId === paneId);
      if (pane?.threadId && !pane.isFocused) navigate.toThread(pane.threadId, { split: true });
    };
  }, [activateWholePane, layout, navigate]);

  useLayoutEffect(() => mountHoverFocus(document, (paneId) => activatePane.current(paneId)), []);
  return null;
}

export default definePluginApp((app) => {
  app.slots.experimental_appOverlay({ id: "chat-hover-focus", component: ChatHoverFocus });
});
