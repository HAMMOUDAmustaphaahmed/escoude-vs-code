// Plain-Node tests for lib.js and the pure parts of chat.js (no test framework). Run: node test.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const L = require('./lib.js');
const C = require('./chat.js');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'escouade-test-'));
let passed = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); console.log('ok   ' + msg); passed++; };

(async () => {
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

  // --- chat.js: tool validation and execution (API backend) ------------------------------------
  ok(C.validateInput('create_task', { title: 'A' }) === '', 'valid tool input accepted');
  ok(C.validateInput('create_task', {}) !== '' && C.validateInput('create_task', { title: '  ' }) !== '', 'missing required field rejected');
  ok(C.validateInput('update_task', { id: 'a', status: 'finished' }) !== '', 'status outside the enum rejected');
  ok(C.validateInput('update_task', { id: 'a', extra: 'x' }) !== '' && C.validateInput('update_task', { id: 5 }) !== '', 'unknown or mistyped field rejected');
  ok(C.validateInput('rm_rf', {}) !== '', 'unknown tool rejected');

  const CR = fs.mkdtempSync(path.join(os.tmpdir(), 'escouade-chat-'));
  const ops = {
    list: () => L.listTasks(CR),
    create: (f) => L.createTask(CR, f, 5000),
    update: (id, f) => L.updateTask(CR, id, f, 6000),
    remove: (id) => L.deleteTask(CR, id),
  };
  const yes = async () => true, no = async () => false;
  const made = await C.runTool('create_task', { title: 'Write the docs', status: 'doing' }, ops, no);
  ok(!made.is_error && L.listTasks(CR)[0].id === 'write-the-docs' && L.listTasks(CR)[0].status === 'doing', 'create_task tool');
  const listed = JSON.parse((await C.runTool('list_tasks', {}, ops, no)).content);
  ok(listed.length === 1 && listed[0].title === 'Write the docs', 'list_tasks tool');
  const upd = await C.runTool('update_task', { id: 'write-the-docs', status: 'review', description: 'Draft ready' }, ops, no);
  ok(!upd.is_error && L.listTasks(CR)[0].status === 'review' && L.listTasks(CR)[0].description === 'Draft ready', 'update_task tool');
  ok((await C.runTool('update_task', { id: 'nope', title: 'x' }, ops, no)).is_error, 'update of a missing task is an error result');
  ok((await C.runTool('update_task', { id: '../../etc', title: 'x' }, ops, no)).is_error && fs.readdirSync(path.join(CR, 'tasks')).length === 1, 'task id cannot escape the tasks folder');
  ok((await C.runTool('delete_task', { id: 'write-the-docs' }, ops, no)).is_error && L.listTasks(CR).length === 1, 'delete declined by the user keeps the task');
  ok(!(await C.runTool('delete_task', { id: 'write-the-docs' }, ops, yes)).is_error && L.listTasks(CR).length === 0, 'delete confirmed by the user');
  ok((await C.runTool('create_task', { title: 5 }, ops, no)).content.includes('INVALID_JSON'), 'invalid input never reaches the task files');

  const echoed = C.sanitizeEcho([{ type: 'thinking' }, { type: 'text', text: 'a' }, { type: 'tool_use', id: '1' }, { type: 'fallback' }, { type: 'tool_use', id: '2' }]);
  ok(echoed.length === 3 && echoed[0].type === 'text' && echoed[2].id === '2', 'blocks before a fallback are not echoed back');

  // --- chat.js: claude CLI backend -------------------------------------------------------------
  const args = C.cliArgs({ dataRoot: CR, sessionId: 'abc' });
  ok(args[args.indexOf('--add-dir') + 2].startsWith('--') && args.includes('--resume') && args[args.indexOf('--resume') + 1] === 'abc', 'cli args: --add-dir takes one value, session resumed');
  ok(C.parseCliLine('not json').length === 0, 'non-JSON CLI output ignored');
  const evs = C.parseCliLine(JSON.stringify({ type: 'assistant', session_id: 's1', message: { content: [{ type: 'text', text: 'Hi' }, { type: 'tool_use', name: 'Write', input: { file_path: '/t/a.md' } }] } }));
  ok(evs[0].session === 's1' && evs[1].text === 'Hi' && evs[2].tool === 'Write: /t/a.md', 'assistant CLI line parsed');

  // A stand-in for the claude CLI: prints stream-json lines, echoing the prompt it got on stdin.
  const fake = path.join(CR, 'fake-claude.js');
  fs.writeFileSync(fake, `
    let p = ''; process.stdin.on('data', (d) => p += d); process.stdin.on('end', () => {
      const out = (o) => console.log(JSON.stringify(o));
      out({ type: 'system', subtype: 'init', session_id: 'sess-9' });
      if (p === 'fail') { out({ type: 'result', is_error: true, result: 'not logged in' }); process.exit(1); }
      out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'x.md' } }] } });
      out({ type: 'assistant', message: { content: [{ type: 'text', text: 'You said: ' + p }] } });
      out({ type: 'result', is_error: false, result: 'You said: ' + p, session_id: 'sess-9' });
    });`);
  let said = ''; const notes = [];
  const run = (prompt) => C.runCli({ command: process.execPath, prefixArgs: [fake], prompt, dataRoot: CR, cwd: CR, ctl: {},
    onText: (t) => { said += t; }, onNote: (k, t) => notes.push(k + ':' + t) });
  const res = await run('bonjour');
  ok(res.sessionId === 'sess-9' && said === 'You said: bonjour' && notes[0] === 'tool:Read: x.md', 'CLI turn: text, tool note and session id');
  let cliErr = ''; try { await run('fail'); } catch (e) { cliErr = e.message; }
  ok(cliErr === 'not logged in', 'CLI error result surfaced');
  let missing = ''; try { await C.runCli({ command: path.join(CR, 'no-such-claude'), prompt: 'x', dataRoot: CR, cwd: CR, ctl: {}, onText() {}, onNote() {} }); } catch (e) { missing = e.message; }
  ok(missing.includes('not found'), 'missing CLI reported');
  try { fs.rmSync(CR, { recursive: true, force: true }); } catch (e) { /* */ }

  console.log('\n' + passed + ' tests passed.');
} finally {
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch (e) { /* */ }
}
})().catch((e) => { console.error(e); process.exit(1); });
