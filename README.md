# Escouade

A lightweight side panel for VS Code and [code-server](https://github.com/coder/code-server) that keeps your working context next to the editor: **tasks** (list + kanban), **Claude Code conversations**, **agents**, and a **change history** — all backed by plain `.md` and `.jsonl` files you (and your AI agents) can read and edit.

No account, no server, no telemetry. Everything is stored locally as text.

![tabs: Tasks · Conversations · Agents · History](media/icone.svg)

## Features

- **Tasks** — view them as a **list** or a **kanban board** with drag-and-drop across *To do / In progress / In review / Done*. Each task is a Markdown file with front matter (`title`, `status`, `assignee`, `agent`), so tasks live in version-friendly text and any tool can edit them. **Edit a task inline** (title, status, assignee, description) from the panel, and **link it to a conversation**.
- **Conversations** — lists your [Claude Code](https://docs.claude.com/en/docs/claude-code) sessions for the workspace (read-only), with a one-click preview and the task each is linked to. *(Optional: only appears if you use Claude Code.)*
- **Agents** — the agents defined in `.claude/agents/*.md`, plus **agent runs**: launch a Claude Code agent for a task in a **dedicated git worktree** (branch `escouade/<task-id>`), then track it (running / done / error), stop it, open its log or its worktree. *(Requires the `claude` CLI on PATH.)*
- **History** — an append-only change log (`history.jsonl`) shown as a table: date, type, file, description, author, duration and lines added/removed. On moving a task to *Done*, its **duration and git line counts are recorded automatically** (measured since it entered *In progress*).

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
# build it (no dependencies, needs Python 3)
python build-vsix.py
code --install-extension escouade-0.2.0.vsix
# or, for code-server:
code-server --install-extension escouade-0.2.0.vsix
```

**From source (development)** — open this folder in VS Code and press `F5` to launch an Extension Development Host.

## Commands

- `Escouade: Open panel`
- `Escouade: New task`
- `Escouade: Refresh`

## Development

Pure CommonJS, no build step and no runtime dependencies. The logic is split in two:

- `lib.js` — pure data functions (no `vscode` import), unit-testable with plain Node.
- `extension.js` — the thin VS Code layer (webview panel + message relay).
- `media/` — the webview (`panel.css`, `panel.js`) and the activity-bar icon.

Run the tests:

```bash
node test.js
```

## License

MIT © contributors. See [LICENSE](LICENSE).
