# bb-plugins

Personal collection of [BB](https://getbb.app) plugins, published with a root `marketplace.json` catalog.

## Plugins

- [`plugins/chat-hover-focus`](./plugins/chat-hover-focus) (`bb-plugin-chat-hover-focus`) — Focus the thread composer when the mouse enters a chat pane, without interrupting other inputs.
- [`plugins/hindsight`](./plugins/hindsight) (`bb-plugin-hindsight`, **WIP**) — Shared long-term memory across BB agents and execution machines, backed by Hindsight.

## Local development install

```sh
bb plugin install ./plugins/hindsight
bb plugin dev ./plugins/hindsight
```
