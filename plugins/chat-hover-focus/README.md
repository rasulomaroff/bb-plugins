# Chat Hover Focus

Move the mouse into a BB thread's conversation pane (header, transcript,
or composer area) to focus its main message input. Moving within the same
pane or over the sidebar does not trigger focus. In split view, entering
another conversation pane focuses its composer. By default, it also makes that
pane BB’s active split. Turn off **Activate whole chat pane on hover** in
**Settings → Plugins → Chat Hover Focus** to focus only the message input.
An open Side Chat tab is a separate hover region with its own composer; hovering
its conversation does not open, close, or select any right-panel tabs.
The plugin does not open new panes, submit messages, or scroll, and it leaves
focused text fields, GenUI controls, and embedded frames alone.
Touch, pen, and drag events are ignored for hover focus.

If a click elsewhere in the chat pane blurs its composer, typing a printable
character or pasting while the mouse is still in that pane restores focus.
Paste-to-resume listens for BB’s clipboard paste event, not a keyboard shortcut,
and passes the payload to the composer’s paste handler. Other shortcuts,
navigation keys, and typing or pasting in focused fields are left alone.

Uses BB’s app overlay, split navigation API, and chat DOM markers from BB
0.50. It stores only the pane-activation preference. If BB changes these markers, the
plugin skips focus when it can't identify a single visible composer.

Install from the `rasul-bb-plugins` marketplace:

```sh
bb plugin install chat-hover-focus@rasul-bb-plugins
```

Or install directly from a local checkout:

```sh
bb plugin install .
```

Disable it from **Settings → Plugins → Chat Hover Focus** or with `bb plugin disable chat-hover-focus`.

## Development

```sh
npm ci
npm run typecheck
bb plugin build
```
