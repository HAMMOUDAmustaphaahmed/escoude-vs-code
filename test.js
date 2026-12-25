// Plain-Node tests for lib.js (no test framework). Run: node test.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const L = require('./lib.js');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'escouade-test-'));
let passed = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); console.log('ok   ' + msg); passed++; };

try {
  L.ensureDirs(ROOT);

  const t = L.createTask(ROOT, { title: 'Fix the login', assignee: 'Alice' }, 1000);
  ok(t.id === 'fix-the-login' && t.status === 'todo', 'create task');

  const t2 = L.createTask(ROOT, { title: 'Fix the login' }, 1001);
  ok(t2.id === 'fix-the-login-2', 'unique id on duplicate title');

  const u = L.updateTask(ROOT, 'fix-the-login', { status: 'doing', agent: 'reviewer' }, 2000);
  ok(u.status === 'doing' && u.agent === 'reviewer' && u.updated === 2000, 'update status + agent');

  ok(L.listTasks(ROOT).length === 2, 'list two tasks');

  const t3 = L.createTask(ROOT, { title: 'API: revisit auth', description: 'details with accents éàè' }, 1002);
  const rt = L.listTasks(ROOT).find((x) => x.id === t3.id);
  ok(rt.title === 'API: revisit auth' && rt.description === 'details with accents éàè', 'front-matter round-trip (colon + accents)');

  ok(L.deleteTask(ROOT, t3.id) && L.listTasks(ROOT).length === 2, 'delete task');

  // v0.2.0 fields: conversation link, started/base, and agent runs
  const u2 = L.updateTask(ROOT, 'fix-the-login', { conversation: 'proj::sess1', started: 1500, base: 'abc123' }, 2100);
  ok(u2.conversation === 'proj::sess1' && u2.started === 1500 && u2.base === 'abc123', 'conversation/started/base persisted');
  const rt2 = L.listTasks(ROOT).find((x) => x.id === 'fix-the-login');
  ok(rt2.conversation === 'proj::sess1' && rt2.base === 'abc123', 're-read v0.2.0 fields');
  L.writeRun(ROOT, { id: 'run1', task: 'fix-the-login', title: 'Fix the login', status: 'running', branch: 'escouade/fix-the-login', started_at: 1200, finished_at: 0 });
  ok(L.listRuns(ROOT).length === 1 && L.listRuns(ROOT)[0].status === 'running', 'run written and listed');
  const r1 = L.readRun(ROOT, 'run1'); r1.status = 'done'; r1.finished_at = 1500; L.writeRun(ROOT, r1);
  ok(L.readRun(ROOT, 'run1').status === 'done', 'run updated');
  ok(fs.existsSync(path.join(ROOT, 'worktrees')), 'worktrees dir created');

  L.logChange(ROOT, { file: 'reference/arch.md', type: 'update', description: 'add API section', author: 'claude', duration_s: 120, files: 1, added: 40, removed: 3 }, 3000);
  const h = L.readHistory(ROOT, 10);
  ok(h.length === 1 && h[0].added === 40, 'history logged');

  // Conversations + agents from a fake Claude Code home
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'escouade-home-'));
  const proj = path.join(home, '.claude', 'projects', '-home-user-repo');
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, 'sess1.jsonl'),
    '{"role":"user","content":"Fix the login"}\n{"role":"assistant","content":[{"type":"text","text":"On it"}]}\n');
  const conv = L.listConversations(home);
  ok(conv.length === 1 && conv[0].tokens_est > 0, 'conversations listed');
  const rc = L.conversationSummary(home, conv[0].project, conv[0].id);
  ok(rc.messages_user === 1 && rc.messages_assistant === 1 && rc.preview.includes('login'), 'conversation summary');

  const agents = path.join(home, '.claude', 'agents');
  fs.mkdirSync(agents, { recursive: true });
  fs.writeFileSync(path.join(agents, 'reviewer.md'), '---\nname: reviewer\ndescription: reviews code\n---\nbody\n');
  const ag = L.listAgents(home, null);
  ok(ag.length === 1 && ag[0].name === 'reviewer' && ag[0].description === 'reviews code', 'agents listed');

  console.log('\n' + passed + ' tests passed.');
} finally {
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch (e) { /* */ }
}
