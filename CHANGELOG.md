# Changelog

## 0.2.0

- Inline task editing (title, status, assignee, description) directly in the panel.
- Link a task to a Claude Code conversation; the conversation list shows which task it belongs to.
- Completion metrics logged automatically from git: on moving a task to Done, its duration and the lines added/removed since it entered In-progress are recorded in the history.
- Agents: launch a Claude Code agent for a task in a dedicated git worktree (branch `escouade/<task-id>`). Track running/finished runs in the Agents tab, with stop, log and open-worktree actions.
- Refresh button; runs that outlived a previous session are marked "interrupted".

## 0.1.0

First release.

- Tasks panel with list and kanban views, drag-and-drop across To do / In progress / In review / Done.
- Tasks stored as Markdown files with YAML front matter.
- Conversations tab reading Claude Code JSONL sessions (read-only, with preview).
- Agents tab reading `.claude/agents/*.md`.
- History tab backed by an append-only `history.jsonl`.
- Configurable data directory (`escouade.dataDir`, default `~/.escouade`).
- Works in untrusted workspaces.
