// Escouade - pure data layer (no require('vscode')), unit-testable with plain Node.
// Tasks, reference documents and history are plain .md / .jsonl files under a data directory
// (default: ~/.escouade), outside your project's Git repository. Any tool or human can read and
// edit them. Conversations and agents are read from Claude Code's folders when present.
'use strict';
const fs = require('fs');
const path = require('path');

const STATUSES = ['todo', 'doing', 'review', 'done'];
const STATUS_LABEL = { todo: 'To do', doing: 'In progress', review: 'In review', done: 'Done' };

function dirs(dataRoot) {
  return {
    root: dataRoot,
    tasks: path.join(dataRoot, 'tasks'),
    reference: path.join(dataRoot, 'reference'),
    history: path.join(dataRoot, 'history.jsonl'),
  };
}
function agentsDir(dataRoot) { return path.join(dataRoot, 'agents'); }
function worktreesDir(dataRoot) { return path.join(dataRoot, 'worktrees'); }
function ensureDirs(dataRoot) {
  const d = dirs(dataRoot);
  for (const p of [d.root, d.tasks, d.reference, agentsDir(dataRoot), worktreesDir(dataRoot)]) {
    try { fs.mkdirSync(p, { recursive: true }); } catch (e) { /* already exists */ }
  }
  return d;
}

// --- Minimal YAML front matter (key: value, one per line) + markdown body --------------------
function parseFrontmatter(text) {
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (!m) return { meta: {}, body: text || '' };
  const meta = {};
  for (const line of m[1].split('\n')) {
    const mm = /^([A-Za-z0-9_]+):\s*(.*)$/.exec(line);
    if (mm) meta[mm[1]] = mm[2].trim().replace(/^"(.*)"$/, '$1');
  }
  return { meta, body: m[2] || '' };
}
function serializeFrontmatter(meta, body) {
  const lines = Object.keys(meta).map((k) => `${k}: ${String(meta[k] == null ? '' : meta[k]).replace(/\r?\n/g, ' ')}`);
  return `---\n${lines.join('\n')}\n---\n${body || ''}`;
}

// --- Tasks -----------------------------------------------------------------------------------
function slug(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'task';
}
function normalizeTask(id, meta, body) {
  const st = STATUSES.includes(meta.status) ? meta.status : 'todo';
  return {
    id,
    title: meta.title || id,
    status: st,
    assignee: meta.assignee || '',
    agent: meta.agent || '',
    conversation: meta.conversation || '',  // "project::id" of a linked Claude conversation
    started: Number(meta.started) || 0,     // timestamp when the task entered "doing"
    base: meta.base || '',                  // git commit captured when the task entered "doing"
    created: Number(meta.created) || 0,
    updated: Number(meta.updated) || 0,
    order: Number(meta.order) || 0,
    description: (body || '').trim(),
  };
}
function listTasks(dataRoot) {
  const d = dirs(dataRoot);
  let names = [];
  try { names = fs.readdirSync(d.tasks).filter((n) => n.endsWith('.md')); } catch (e) { return []; }
  const out = [];
  for (const n of names) {
    try {
      const { meta, body } = parseFrontmatter(fs.readFileSync(path.join(d.tasks, n), 'utf8'));
      out.push(normalizeTask(n.replace(/\.md$/, ''), meta, body));
    } catch (e) { /* unreadable: skip */ }
  }
  out.sort((a, b) => (a.order - b.order) || (a.created - b.created));
  return out;
}
function taskPath(dataRoot, id) {
  return path.join(dirs(dataRoot).tasks, slug(id) + '.md');
}
function createTask(dataRoot, { title, description, assignee, status, agent }, now) {
  ensureDirs(dataRoot);
  now = now || Math.floor(Date.now() / 1000);
  let id = slug(title || ('task-' + now));
  let p = taskPath(dataRoot, id);
  let i = 2;
  while (fs.existsSync(p)) { id = slug(title) + '-' + i; p = taskPath(dataRoot, id); i++; }
  const meta = {
    title: title || id, status: STATUSES.includes(status) ? status : 'todo',
    assignee: assignee || '', agent: agent || '', created: now, updated: now, order: now,
  };
  fs.writeFileSync(p, serializeFrontmatter(meta, description || ''), 'utf8');
  return normalizeTask(id, meta, description || '');
}
function updateTask(dataRoot, id, fields, now) {
  const p = taskPath(dataRoot, id);
  if (!fs.existsSync(p)) return null;
  const { meta, body } = parseFrontmatter(fs.readFileSync(p, 'utf8'));
  now = now || Math.floor(Date.now() / 1000);
  for (const k of ['title', 'assignee', 'agent', 'conversation', 'base']) if (k in fields) meta[k] = fields[k];
  if ('status' in fields && STATUSES.includes(fields.status)) meta.status = fields.status;
  if ('order' in fields) meta.order = Number(fields.order) || 0;
  if ('started' in fields) meta.started = Number(fields.started) || 0;
  meta.updated = now;
  const newBody = 'description' in fields ? fields.description : body;
  fs.writeFileSync(p, serializeFrontmatter(meta, newBody), 'utf8');
  return normalizeTask(slug(id), meta, newBody);
}
function deleteTask(dataRoot, id) {
  try { fs.unlinkSync(taskPath(dataRoot, id)); return true; } catch (e) { return false; }
}

// --- Reference documents ----------------------------------------------------------------------
function listReferences(dataRoot) {
  const d = dirs(dataRoot);
  let names = [];
  try { names = fs.readdirSync(d.reference).filter((n) => n.endsWith('.md')); } catch (e) { return []; }
  return names.map((n) => {
    const p = path.join(d.reference, n);
    let st = { size: 0, mtimeMs: 0 };
    try { st = fs.statSync(p); } catch (e) { /* */ }
    return { name: n, path: p, size: st.size, updated: Math.floor(st.mtimeMs / 1000) };
  }).sort((a, b) => b.updated - a.updated);
}

// --- History (append-only) --------------------------------------------------------------------
function logChange(dataRoot, entry, now) {
  const d = ensureDirs(dataRoot);
  const e = {
    at: now || Math.floor(Date.now() / 1000),
    file: entry.file || '', type: entry.type || 'change',
    description: entry.description || '', author: entry.author || '',
    duration_s: Number(entry.duration_s) || 0, files: Number(entry.files) || 0,
    added: Number(entry.added) || 0, removed: Number(entry.removed) || 0,
  };
  fs.appendFileSync(d.history, JSON.stringify(e) + '\n', 'utf8');
  return e;
}
function readHistory(dataRoot, limit) {
  const d = dirs(dataRoot);
  let txt = '';
  try { txt = fs.readFileSync(d.history, 'utf8'); } catch (e) { return []; }
  const out = [];
  for (const l of txt.split('\n')) { if (l.trim()) { try { out.push(JSON.parse(l)); } catch (e) { /* broken line */ } } }
  out.reverse();
  return limit ? out.slice(0, limit) : out;
}

// --- Conversations (Claude Code JSONL sessions, optional integration) -------------------------
function listConversations(home, limit) {
  const base = path.join(home, '.claude', 'projects');
  let projects = [];
  try { projects = fs.readdirSync(base); } catch (e) { return []; }
  const out = [];
  for (const proj of projects) {
    const dp = path.join(base, proj);
    let files = [];
    try { files = fs.readdirSync(dp).filter((n) => n.endsWith('.jsonl')); } catch (e) { continue; }
    for (const f of files) {
      const p = path.join(dp, f);
      let st = { size: 0, mtimeMs: 0 };
      try { st = fs.statSync(p); } catch (e) { continue; }
      out.push({ id: f.replace(/\.jsonl$/, ''), project: proj, size: st.size,
                 updated: Math.floor(st.mtimeMs / 1000), tokens_est: Math.round(st.size / 4) });
    }
  }
  out.sort((a, b) => b.updated - a.updated);
  return limit ? out.slice(0, limit) : out;
}
function conversationSummary(home, project, id) {
  const p = path.join(home, '.claude', 'projects', project, id + '.jsonl');
  let txt = '';
  try { txt = fs.readFileSync(p, 'utf8'); } catch (e) { return null; }
  const lines = txt.split('\n').filter((l) => l.trim());
  let firstText = '';
  let nUser = 0, nAssistant = 0;
  for (const l of lines) {
    try {
      const o = JSON.parse(l);
      const role = o.role || (o.message && o.message.role) || o.type;
      if (role === 'user') nUser++;
      else if (role === 'assistant') nAssistant++;
      if (!firstText) {
        const c = o.content || (o.message && o.message.content);
        if (typeof c === 'string') firstText = c;
        else if (Array.isArray(c)) { const t = c.find((x) => x && x.type === 'text'); if (t) firstText = t.text; }
      }
    } catch (e) { /* non-JSON line */ }
  }
  return { id, project, lines: lines.length, messages_user: nUser, messages_assistant: nAssistant,
           preview: firstText.slice(0, 280) };
}

// --- Agents (.claude/agents/*.md definitions, optional integration) ---------------------------
function listAgents(home, workspace) {
  const res = [];
  for (const base of [workspace ? path.join(workspace, '.claude', 'agents') : '', path.join(home, '.claude', 'agents')]) {
    if (!base) continue;
    let names = [];
    try { names = fs.readdirSync(base).filter((n) => n.endsWith('.md')); } catch (e) { continue; }
    for (const n of names) {
      try {
        const { meta } = parseFrontmatter(fs.readFileSync(path.join(base, n), 'utf8'));
        res.push({ name: meta.name || n.replace(/\.md$/, ''), description: meta.description || '', source: base });
      } catch (e) { /* */ }
    }
  }
  return res;
}

// --- Agent runs (worktrees) -------------------------------------------------------------------
function runPath(dataRoot, id) { return path.join(agentsDir(dataRoot), String(id) + '.json'); }
function runLogPath(dataRoot, id) { return path.join(agentsDir(dataRoot), String(id) + '.log'); }
function writeRun(dataRoot, run) {
  ensureDirs(dataRoot);
  fs.writeFileSync(runPath(dataRoot, run.id), JSON.stringify(run, null, 2), 'utf8');
  return run;
}
function readRun(dataRoot, id) {
  try { return JSON.parse(fs.readFileSync(runPath(dataRoot, id), 'utf8')); } catch (e) { return null; }
}
function listRuns(dataRoot) {
  let names = [];
  try { names = fs.readdirSync(agentsDir(dataRoot)).filter((n) => n.endsWith('.json')); } catch (e) { return []; }
  const out = [];
  for (const n of names) { try { out.push(JSON.parse(fs.readFileSync(path.join(agentsDir(dataRoot), n), 'utf8'))); } catch (e) { /* */ } }
  out.sort((a, b) => (b.started_at || 0) - (a.started_at || 0));
  return out;
}

module.exports = {
  STATUSES, STATUS_LABEL, dirs, ensureDirs, agentsDir, worktreesDir,
  runPath, runLogPath, writeRun, readRun, listRuns,
  parseFrontmatter, serializeFrontmatter, slug, normalizeTask,
  listTasks, createTask, updateTask, deleteTask, taskPath,
  listReferences, logChange, readHistory,
  listConversations, conversationSummary, listAgents,
};
