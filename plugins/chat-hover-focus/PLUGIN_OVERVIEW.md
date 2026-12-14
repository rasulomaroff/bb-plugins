Move the mouse into a BB conversation pane — its header, transcript, or composer area — and start typing without clicking first.

## What you get

- **Hover-to-focus across chat panes:** entering a thread pane focuses its message composer without scrolling, submitting messages, or opening new panes. Moving within the same pane or over the sidebar leaves focus unchanged.
- **Split view and Side Chat support:** entering another split focuses its composer and, by default, makes that split BB's active pane. Turn off **Activate whole chat pane on hover** in **Settings → Plugins → Chat Hover Focus** to focus only the message input. An open Side Chat tab is handled as its own hover region without opening, closing, or switching right-panel tabs.
- **Type- and paste-to-resume:** if clicking inside a chat pane blurs its composer while the pointer stays in that pane, typing a printable character or pasting restores composer focus and forwards the character or clipboard payload (including files or rich content) to BB's composer handler.
- **Non-disruptive focus guards:** active text inputs, GenUI controls, dialogs, menus, and embedded frames keep focus. Touch, pen, drag gestures, navigation keys, and keyboard shortcuts are ignored.

## Requirements

Requires BB 0.50 or later. Stores only the **Activate whole chat pane on hover** preference in BB plugin settings and makes no network requests. Uses BB's `experimental_appOverlay` slot and chat DOM markers; if BB changes those markers, focus is skipped when a single visible composer cannot be identified.
