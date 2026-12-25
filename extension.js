// Escouade - VS Code / code-server extension. Thin VS Code layer: registers the webview panel and
// relays messages to lib.js (pure data). No npm dependencies. Tasks, reference docs and history
// live as .md / .jsonl files under a data directory (setting `escouade.dataDir`, default ~/.escouade),
// outside your project's Git repo. Conversations and agents are read from Claude Code when present.
// v0.2.0: auto-logged duration + git line counts per task, task<->conversation link,
//         agents launched in dedicated git worktrees.
// v0.3.0: Chat tab - talk to Claude about your tasks through the local claude CLI (its own login)
//         or the Claude API (API key kept in VS Code secret storage). See chat.js.
'use strict';
const vscode = require('vscode');
const os = require('os');
const path = require('path');
const fs = require('fs');
const cp = require('child_process');
const L = require('./lib.js');
const C = require('./chat.js');

const KEY_SECRET = 'escouade.anthropicApiKey';
function cfg() { return vscode.workspace.getConfiguration('escouade'); }
function chatBackend() { return cfg().get('chat.backend') === 'api' ? 'api' : 'cli'; }
function claudeCommand() { return String(cfg().get('claudePath') || '').trim() || 'claude'; }

function homeDir() { return os.homedir(); }
function dataRoot() {
  const configured = vscode.workspace.getConfiguration('escouade').get('dataDir');
  if (configured && String(configured).trim()) return String(configured).trim();
  return path.join(homeDir(), '.escouade');
}
function workspaceDir() {
  const f = vscode.workspace.workspaceFolders;
  return f && f.length ? f[0].uri.fsPath : null;
}
function findTask(id) {
  const s = L.slug(id);
  return L.listTasks(dataRoot()).find((t) => t.id === s) || null;
}

// --- git (in the workspace folder) ------------------------------------------------------------
function git(args, cwd) { return cp.execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 20000 }).trim(); }
function gitHead(cwd) { try { return git(['rev-parse', 'HEAD'], cwd); } catch (e) { return ''; } }
function gitNumstat(cwd, base) {
  let out = '';
  try { out = cp.execFileSync('git', ['diff', '--numstat', base], { cwd, encoding: 'utf8', timeout: 20000 }); }
  catch (e) { return { files: 0, added: 0, removed: 0 }; }
  let f = 0, added = 0, removed = 0;
  for (const l of out.split('\n')) {
    const m = /^(\d+|-)\t(\d+|-)\t/.exec(l);
    if (m) { f++; if (m[1] !== '-') added += Number(m[1]); if (m[2] !== '-') removed += Number(m[2]); }
  }
  return { files: f, added, removed };
}

function seed() {
  try {
    const d = L.ensureDirs(dataRoot());
    const readme = path.join(d.reference, 'README.md');
    if (!fs.existsSync(readme)) {
      fs.writeFileSync(readme,
        '# Reference documents\n\n' +
        'Files in this folder are your workspace memory: architecture, decisions, conventions. ' +
        'Keep them up to date as you work. Tasks live in `../tasks/*.md` (one per file). ' +
        'The change log is in `../history.jsonl`.\n', 'utf8');
    }
  } catch (e) { /* non-blocking */ }
}

function state() {
  const root = dataRoot();
  const home = homeDir();
  const ws = workspaceDir();
  return {
    tasks: L.listTasks(root),
    statuses: L.STATUSES.map((s) => ({ key: s, label: L.STATUS_LABEL[s] })),
    references: L.listReferences(root),
    conversations: L.listConversations(home, 50),
    agents: L.listAgents(home, ws),
    runs: L.listRuns(root),
    history: L.readHistory(root, 100),
    worktrees: !!ws,
  };
}

class PanelProvider {
  constructor(context) {
    this.context = context; this.view = null; this.procs = new Map(); this.timer = null;
    // Chat: `log` is what the panel shows; `messages` is the API conversation; `sessionId` is the
    // claude CLI session to resume. The two backends do not share context.
    this.chat = { busy: false, log: [], messages: [], sessionId: '', ctl: null };
  }

  resolveWebviewView(view) {
    this.view = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.file(path.join(this.context.extensionPath, 'media'))],
    };
    view.webview.html = this.html(view.webview);
    view.webview.onDidReceiveMessage((msg) => this.onMessage(msg));
    this.push();
  }

  push() { if (this.view) { try { this.view.webview.postMessage({ type: 'state', state: state() }); } catch (e) { /* */ } } }

  updateTimer() {
    const running = this.procs.size > 0;
    if (running && !this.timer) this.timer = setInterval(() => this.push(), 3000);
    else if (!running && this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  // Moves a task to another column, with the bookkeeping the board relies on: start time and
  // git base when it enters "doing", duration and line counts in the history when it is done.
  setStatus(id, status, order) {
    const root = dataRoot();
    const now = Math.floor(Date.now() / 1000);
    const ws = workspaceDir();
    const before = findTask(id);
    const fields = { status };
    if (order != null) fields.order = order;
    if (status === 'doing' && before && !before.started) { fields.started = now; fields.base = ws ? gitHead(ws) : ''; }
    const t = L.updateTask(root, id, fields, now);
    if (t) {
      const e = { file: 'tasks/' + t.id + '.md', type: 'task-' + t.status, description: t.title, author: t.assignee };
      if (status === 'done' && t.started) {
        e.duration_s = Math.max(0, now - t.started);
        if (t.base && ws) { const n = gitNumstat(ws, t.base); e.files = n.files; e.added = n.added; e.removed = n.removed; }
      }
      L.logChange(root, e, now);
    }
    return t;
  }

  onMessage(msg) {
    if (msg && typeof msg.cmd === 'string' && msg.cmd.indexOf('chat-') === 0) {
      this.onChat(msg).catch((e) => this.chatNote('error', String((e && e.message) || e)));
      return;
    }
    try {
      const root = dataRoot();
      const now = Math.floor(Date.now() / 1000);
      if (msg.cmd === 'refresh') { /* just push */ }
      else if (msg.cmd === 'create') {
        const t = L.createTask(root, msg.task || {}, now);
        L.logChange(root, { file: 'tasks/' + t.id + '.md', type: 'task-created', description: t.title, author: t.assignee }, now);
      } else if (msg.cmd === 'status') {
        this.setStatus(msg.id, msg.status, msg.order);
      } else if (msg.cmd === 'update') {
        L.updateTask(root, msg.id, msg.fields || {}, now);
      } else if (msg.cmd === 'link') {
        L.updateTask(root, msg.id, { conversation: msg.conversation || '' }, now);
      } else if (msg.cmd === 'delete') {
        L.deleteTask(root, msg.id);
      } else if (msg.cmd === 'open') {
        const p = msg.path || (msg.id ? L.taskPath(root, msg.id) : null);
        if (p) vscode.window.showTextDocument(vscode.Uri.file(p), { preview: true });
        return;
      } else if (msg.cmd === 'conversation') {
        const r = L.conversationSummary(homeDir(), msg.project, msg.id);
        if (this.view) this.view.webview.postMessage({ type: 'conversation', summary: r });
        return;
      } else if (msg.cmd === 'launch-agent') { this.launchAgent(msg.id); return; }
      else if (msg.cmd === 'stop-agent') { this.stopAgent(msg.runId); return; }
      else if (msg.cmd === 'open-log') { const r = L.readRun(root, msg.runId); if (r && r.log) vscode.window.showTextDocument(vscode.Uri.file(r.log), { preview: true }); return; }
      else if (msg.cmd === 'open-worktree') { const r = L.readRun(root, msg.runId); if (r && r.worktree) vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(r.worktree), true); return; }
    } catch (e) {
      if (this.view) this.view.webview.postMessage({ type: 'error', message: String(e && e.message || e) });
    }
    this.push();
  }

  launchAgent(id) {
    const root = dataRoot();
    const now = Math.floor(Date.now() / 1000);
    const ws = workspaceDir();
    const t = findTask(id);
    if (!t) throw new Error('Task not found');
    if (!ws) throw new Error('No workspace folder is open');
    L.ensureDirs(root);
    const runId = t.id + '-' + now;
    const wt = path.join(L.worktreesDir(root), t.id);
    const branch = 'escouade/' + t.id;
    if (!fs.existsSync(wt)) {
      try { git(['worktree', 'add', wt, '-b', branch], ws); }
      catch (e) { git(['worktree', 'add', wt, branch], ws); } // branch already exists
    }
    const logPath = L.runLogPath(root, runId);
    const prompt = 'Task: ' + t.title + '\n\n' + (t.description || '(no description)') +
      '\n\nYou are working in a git worktree dedicated to this task. Complete it end to end, ' +
      'then summarize what you changed in a few lines. Stay strictly within this folder.';
    const run = { id: runId, task: t.id, title: t.title, status: 'running', branch: branch,
                  worktree: wt, started_at: now, finished_at: 0, log: logPath, pid: 0, code: null };
    const fd = fs.openSync(logPath, 'a');
    fs.writeSync(fd, '=== ' + new Date().toISOString() + ' agent on "' + t.title + '" ===\n');
    const child = cp.spawn(claudeCommand(), ['-p', prompt, '--permission-mode', 'acceptEdits'],
                           { cwd: wt, stdio: ['ignore', fd, fd], env: process.env });
    run.pid = child.pid || 0;
    L.writeRun(root, run);
    this.procs.set(runId, child);
    child.on('error', (err) => { try { fs.writeSync(fd, '\n[spawn error] ' + err.message + '\n'); } catch (e) { /* */ } });
    child.on('exit', (code) => {
      const r = L.readRun(root, runId) || run;
      r.status = (r.status === 'stopped') ? 'stopped' : (code === 0 ? 'done' : 'error');
      r.code = code; r.finished_at = Math.floor(Date.now() / 1000);
      L.writeRun(root, r);
      try { fs.closeSync(fd); } catch (e) { /* */ }
      this.procs.delete(runId); this.updateTimer(); this.push();
    });
    L.updateTask(root, t.id, { status: 'doing', agent: 'escouade', started: t.started || now, base: t.base || gitHead(ws) }, now);
    this.updateTimer(); this.push();
  }

  stopAgent(runId) {
    const root = dataRoot();
    const r = L.readRun(root, runId);
    if (r && r.status === 'running') { r.status = 'stopped'; L.writeRun(root, r); }
    const child = this.procs.get(runId);
    if (child) { try { child.kill('SIGTERM'); } catch (e) { /* */ } }
    this.push();
  }

  // --- Chat -------------------------------------------------------------------------------------
  post(m) { if (this.view) { try { this.view.webview.postMessage(m); } catch (e) { /* */ } } }

  async chatInfo() {
    const key = await this.context.secrets.get(KEY_SECRET);
    return { backend: chatBackend(), model: String(cfg().get('chat.model') || '').trim() || C.DEFAULT_MODEL,
             hasKey: !!key, busy: this.chat.busy, log: this.chat.log };
  }
  async chatSync() { this.post({ type: 'chat', chat: await this.chatInfo() }); }

  chatNote(kind, text) {
    this.chat.log.push({ role: kind, text });
    this.post({ type: 'chat-note', kind, text });
  }
  chatText(delta) {
    const last = this.chat.log[this.chat.log.length - 1];
    if (last && last.role === 'assistant') last.text += delta;
    else this.chat.log.push({ role: 'assistant', text: delta });
    this.post({ type: 'chat-delta', text: delta });
  }

  chatReset() {
    this.chatStop();
    this.chat.busy = false; this.chat.ctl = null;
    this.chat.log = []; this.chat.messages = []; this.chat.sessionId = '';
  }
  chatStop() {
    const ctl = this.chat.ctl;
    if (!ctl) return;
    ctl.aborted = true;
    if (ctl.stream) { try { ctl.stream.abort(); } catch (e) { /* */ } }
    if (ctl.child) { try { ctl.child.kill(); } catch (e) { /* */ } }
  }

  async setApiKey() {
    const key = await vscode.window.showInputBox({
      title: 'Escouade: Claude API key', password: true, ignoreFocusOut: true,
      prompt: 'Paste a Claude API key from the Claude Console. It is kept in VS Code secret storage.',
    });
    if (key && key.trim()) await this.context.secrets.store(KEY_SECRET, key.trim());
    await this.chatSync();
  }
  async clearApiKey() { await this.context.secrets.delete(KEY_SECRET); await this.chatSync(); }

  taskOps() {
    const root = dataRoot();
    return {
      list: () => L.listTasks(root),
      create: (f) => {
        const now = Math.floor(Date.now() / 1000);
        const t = L.createTask(root, f, now);
        L.logChange(root, { file: 'tasks/' + t.id + '.md', type: 'task-created', description: t.title, author: t.assignee }, now);
        return t;
      },
      update: (id, f) => {
        const before = findTask(id);
        const rest = Object.assign({}, f); delete rest.status;
        let t = before;
        if (Object.keys(rest).length) t = L.updateTask(root, id, rest, Math.floor(Date.now() / 1000));
        if (f.status && before && f.status !== before.status) t = this.setStatus(id, f.status);
        return t;
      },
      remove: (id) => L.deleteTask(root, id),
    };
  }

  async onChat(msg) {
    if (msg.cmd === 'chat-sync') return this.chatSync();
    if (msg.cmd === 'chat-stop') { this.chatStop(); return; }
    if (msg.cmd === 'chat-new') { this.chatReset(); return this.chatSync(); }
    if (msg.cmd === 'chat-set-key') return this.setApiKey();
    if (msg.cmd === 'chat-clear-key') return this.clearApiKey();
    if (msg.cmd === 'chat-backend') {
      const b = msg.backend === 'api' ? 'api' : 'cli';
      if (b !== chatBackend()) {
        this.chatReset();
        await cfg().update('chat.backend', b, vscode.ConfigurationTarget.Global);
      }
      return this.chatSync();
    }
    if (msg.cmd === 'chat-send') return this.chatSend(String(msg.text || '').trim());
  }

  async chatSend(text) {
    if (!text || this.chat.busy) return;
    const chat = this.chat;
    const ctl = { aborted: false, stream: null, child: null };
    chat.busy = true; chat.ctl = ctl;
    chat.log.push({ role: 'user', text });
    await this.chatSync();
    const backend = chatBackend();
    const hooks = {
      ctl,
      onText: (d) => this.chatText(d),
      onNote: (kind, t) => this.chatNote(kind, t),
    };
    try {
      if (backend === 'api') {
        chat.messages.push({ role: 'user', content: text });
        await C.runApi(Object.assign(hooks, {
          apiKey: await this.context.secrets.get(KEY_SECRET),
          model: String(cfg().get('chat.model') || '').trim() || C.DEFAULT_MODEL,
          effort: String(cfg().get('chat.effort') || '').trim(),
          messages: chat.messages,
          ops: this.taskOps(),
          confirmDelete: async (task) => {
            const pick = await vscode.window.showWarningMessage(
              'Claude wants to delete the task "' + task.title + '". This cannot be undone.', { modal: true }, 'Delete');
            return pick === 'Delete';
          },
          onTurnEnd: () => this.push(),
          onDiscardTurn: () => {
            const last = chat.log[chat.log.length - 1];
            if (last && last.role === 'assistant') { chat.log.pop(); this.post({ type: 'chat-discard' }); }
          },
        }));
      } else {
        L.ensureDirs(dataRoot());
        const r = await C.runCli(Object.assign(hooks, {
          command: claudeCommand(), prompt: text, dataRoot: dataRoot(),
          cwd: workspaceDir() || dataRoot(), sessionId: chat.sessionId,
        }));
        if (r.sessionId) chat.sessionId = r.sessionId;
      }
      if (ctl.aborted && chat.ctl === ctl) this.chatNote('info', 'Stopped.');
    } catch (e) {
      if (!ctl.aborted && chat.ctl === ctl) this.chatNote('error', backend === 'api' ? C.describeApiError(e) : String((e && e.message) || e));
    } finally {
      if (chat.ctl === ctl) { chat.busy = false; chat.ctl = null; }
      this.push();
      await this.chatSync();
    }
  }

  html(webview) {
    const css = webview.asWebviewUri(vscode.Uri.file(path.join(this.context.extensionPath, 'media', 'panel.css')));
    const js = webview.asWebviewUri(vscode.Uri.file(path.join(this.context.extensionPath, 'media', 'panel.js')));
    const nonce = String(Date.now()) + Math.random().toString(36).slice(2);
    const csp = `default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; font-src ${webview.cspSource};`;
    return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}"></head><body>
<nav class="tabs">
  <button class="tab active" data-tab="tasks">Tasks</button>
  <button class="tab" data-tab="chat">Chat</button>
  <button class="tab" data-tab="conversations">Conversations</button>
  <button class="tab" data-tab="agents">Agents</button>
  <button class="tab" data-tab="history">History</button>
</nav>
<div id="view"></div>
<script nonce="${nonce}" src="${js}"></script></body></html>`;
  }
}

function activate(context) {
  seed();
  try {
    const root = dataRoot();
    for (const r of L.listRuns(root)) {
      if (r.status === 'running') { r.status = 'interrupted'; r.finished_at = Math.floor(Date.now() / 1000); L.writeRun(root, r); }
    }
  } catch (e) { /* */ }

  const provider = new PanelProvider(context);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('escouade.panel', provider, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand('escouade.open', () => vscode.commands.executeCommand('escouade.panel.focus')),
    vscode.commands.registerCommand('escouade.refresh', () => provider.push()),
    vscode.commands.registerCommand('escouade.setApiKey', () => provider.setApiKey()),
    vscode.commands.registerCommand('escouade.clearApiKey', () => provider.clearApiKey()),
    vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration('escouade.chat')) provider.chatSync(); }),
    vscode.commands.registerCommand('escouade.newTask', async () => {
      const title = await vscode.window.showInputBox({ prompt: 'Task title' });
      if (title) { L.createTask(dataRoot(), { title }, Math.floor(Date.now() / 1000)); provider.push(); }
    }),
    { dispose: () => { if (provider.timer) clearInterval(provider.timer); provider.chatStop(); } }
  );
  const root = dataRoot();
  for (const target of [root, path.join(root, 'tasks'), path.join(root, 'agents')]) {
    try {
      const w = fs.watch(target, () => provider.push());
      context.subscriptions.push({ dispose: () => { try { w.close(); } catch (e) { /* */ } } });
    } catch (e) { /* directory may not exist yet */ }
  }
}

function deactivate() {}

module.exports = { activate, deactivate };
