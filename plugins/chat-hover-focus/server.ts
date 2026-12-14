import type { BbPluginApi } from "@get-bb/plugin-sdk";

export default function chatHoverFocus(bb: BbPluginApi) {
  bb.settings.define({
    activateChatPaneOnHover: {
      type: "boolean",
      label: "Activate whole chat pane on hover",
      description: "Make the hovered split active in BB. Turn off to focus only its message input.",
      default: true,
    },
  });
}
