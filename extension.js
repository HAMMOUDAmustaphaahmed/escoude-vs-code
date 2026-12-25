// Escouade - VS Code / code-server extension. Thin VS Code layer: registers the webview panel and
// relays messages to lib.js (pure data). No npm dependencies. Tasks, reference docs and history
// live as .md / .jsonl files under a data directory (setting `escouade.dataDir`, default ~/.escouade),
// outside your project's Git repo. Conversations and agents are read from Claude Code when present.
// v0.2.0: auto-logged duration + git line counts per task, task<->conversation link,
//         agents launched in dedicated git worktrees.
'use strict';
const vscode = require('vscode');
const os = require('os');
const path = require('path');
const fs = require('fs');
const cp = require('child_process');
const L = require('./lib.js');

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
  constructor(context) { this.context = context; this.view = null; this.procs = new Map(); this.timer = null; }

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

  onMessage(msg) {
    try {
      const root = dataRoot();
      const now = Math.floor(Date.now() / 1000);
      const ws = workspaceDir();
      if (msg.cmd === 'refresh') { /* just push */ }
      else if (msg.cmd === 'create') {
        const t = L.createTask(root, msg.task || {}, now);
        L.logChange(root, { file: 'tasks/' + t.id + '.md', type: 'task-created', description: t.title, author: t.assignee }, now);
      } else if (msg.cmd === 'status') {
        const before = findTask(msg.id);
        const fields = { status: msg.status, order: msg.order };
        if (msg.status === 'doing' && before && !before.started) { fields.started = now; fields.base = ws ? gitHead(ws) : ''; }
        const t = L.updateTask(root, msg.id, fields, now);
        if (t) {
          const e = { file: 'tasks/' + t.id + '.md', type: 'task-' + t.status, description: t.title, author: t.assignee };
          if (msg.status === 'done' && t.started) {
            e.duration_s = Math.max(0, now - t.started);
            if (t.base && ws) { const n = gitNumstat(ws, t.base); e.files = n.files; e.added = n.added; e.removed = n.removed; }
          }
          L.logChange(root, e, now);
        }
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
    const child = cp.spawn('claude', ['-p', prompt, '--permission-mode', 'acceptEdits'],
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
    vscode.commands.registerCommand('escouade.newTask', async () => {
      const title = await vscode.window.showInputBox({ prompt: 'Task title' });
      if (title) { L.createTask(dataRoot(), { title }, Math.floor(Date.now() / 1000)); provider.push(); }
    }),
    { dispose: () => { if (provider.timer) clearInterval(provider.timer); } }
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
