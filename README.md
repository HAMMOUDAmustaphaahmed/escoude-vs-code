# Escouade

A lightweight side panel for VS Code and [code-server](https://github.com/coder/code-server) that keeps your working context next to the editor: **tasks** (list + kanban), a **chat with Claude** to manage them, **Claude Code conversations**, **agents**, and a **change history** — all backed by plain `.md` and `.jsonl` files you (and your AI agents) can read and edit.

No server, no telemetry. Everything is stored locally as text; nothing leaves your machine unless you use the Chat tab.

## Features

- **Tasks** — view them as a **list** or a **kanban board** with drag-and-drop across *To do / In progress / In review / Done*. Each task is a Markdown file with front matter (`title`, `status`, `assignee`, `agent`), so tasks live in version-friendly text and any tool can edit them. **Edit a task inline** (title, status, assignee, description) from the panel, and **link it to a conversation**.
- **Chat** — ask Claude to create, split, move, reword or summarize your tasks. Pick how it connects (see [Chat with Claude](#chat-with-claude)).
- **Conversations** — lists your [Claude Code](https://docs.claude.com/en/docs/claude-code) sessions for the workspace (read-only), with a one-click preview and the task each is linked to. *(Optional: only appears if you use Claude Code.)*
- **Agents** — the agents defined in `.claude/agents/*.md`, plus **agent runs**: launch a Claude Code agent for a task in a **dedicated git worktree** (branch `escouade/<task-id>`), then track it (running / done / error), stop it, open its log or its worktree. *(Requires the `claude` CLI on PATH.)*
- **History** — an append-only change log (`history.jsonl`) shown as a table: date, type, file, description, author, duration and lines added/removed. On moving a task to *Done*, its **duration and git line counts are recorded automatically** (measured since it entered *In progress*).

## Chat with Claude

The Chat tab has two backends; switch between them with the buttons at the top of the tab (or the `escouade.chat.backend` setting). Switching starts a new chat: the two do not share context.

| Backend | What it uses | Billing | How tasks are changed |
|---|---|---|---|
| **Claude CLI** (default) | The `claude` CLI on your machine ([Claude Code](https://docs.claude.com/en/docs/claude-code)), run with `claude -p` | Whatever account the CLI is logged in to: a Claude subscription (Pro, Max, Team…) or a Console account | Claude edits the task `.md` files directly. It cannot delete tasks. |
| **API key** | The Claude API, through the official `@anthropic-ai/sdk` | The Console organization that owns the key (a claude.ai subscription does not pay for API usage) | Through four tools run by the extension: list, create, update, delete. Deleting asks you to confirm. |

**Claude CLI** — install Claude Code and log in once (`claude`, then `/login`). If the CLI is not on `PATH`, set `escouade.claudePath`. The CLI runs in your workspace folder with edits auto-accepted and access to the data directory.

**API key** — run `Escouade: Set Claude API key` (or click *Set API key* in the tab) and paste a key from the [Claude Console](https://platform.claude.com/). It is stored in VS Code secret storage, never in settings or files. With no key stored, the SDK falls back to `ANTHROPIC_API_KEY` or an `ant auth login` sign-in (ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart). Choose the model with `escouade.chat.model` (default `claude-opus-5-6`) and the thinking effort with `escouade.chat.effort`.

Chat messages and your task contents are sent to Anthropic by whichever backend you use.

## Data layout

Everything is stored under a single data directory (default `~/.escouade`):

```
~/.escouade/
├── tasks/            # one <id>.md per task (front matter + description)
├── reference/        # your workspace memory: architecture, decisions, conventions
└── history.jsonl     # append-only change log
```

Change the location with the `escouade.dataDir` setting (absolute path). Keeping data outside your project repo means it never pollutes your commits; point `dataDir` at a folder inside the repo if you'd rather version it.

## Task file format

```markdown
---
title: Fix OAuth login
status: doing
assignee: Alice
agent: reviewer
created: 1798000000
updated: 1798140000
order: 1798000000
---

The login flow drops the refresh token on retry. Reproduce, then patch.
```

`status` is one of `todo`, `doing`, `review`, `done`.

## Install

**From a packaged VSIX**

```bash
npm install --omit=dev               # the Chat tab's API backend needs @anthropic-ai/sdk
npx @vscode/vsce@3.6.0 package       # or, without vsce: python build-vsix.py
code --install-extension escouade-0.3.0.vsix
# or, for code-server:
code-server --install-extension escouade-0.3.0.vsix
```

**From source (development)** — open this folder in VS Code and press `F5` to launch an Extension Development Host.

## Commands

- `Escouade: Open panel`
- `Escouade: New task`
- `Escouade: Refresh`
- `Escouade: Set Claude API key` / `Escouade: Remove Claude API key`

## Development

Pure CommonJS, no build step. One runtime dependency (`@anthropic-ai/sdk`), loaded only when the Chat tab uses the API backend. The logic is split in three:

- `lib.js` — pure data functions (no `vscode` import), unit-testable with plain Node.
- `chat.js` — the two chat backends (no `vscode` import): tool schemas and execution for the API, and the `claude` CLI runner.
- `extension.js` — the thin VS Code layer (webview panel + message relay).
- `media/` — the webview (`panel.css`, `panel.js`) and the activity-bar icon.

Run the tests:

```bash
node test.js
```

## License

MIT © contributors. See [LICENSE](LICENSE).
