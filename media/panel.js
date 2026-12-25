// Escouade - webview script (vanilla, no dependencies, CSP-compliant: no inline handlers).
// v0.2.0: inline task editing, task<->conversation link, Agents tab (worktree runs).
// v0.3.0: Chat tab (Claude through the local CLI or the API).
(function () {
  'use strict';
  const vscode = acquireVsCodeApi();
  let state = { tasks: [], statuses: [], references: [], conversations: [], agents: [], runs: [], history: [], worktrees: false };
  let tab = 'tasks';
  let taskView = 'kanban';
  let selection = null;   // id of the task being edited, or null
  let error = '';
  let chat = { backend: 'cli', model: '', hasKey: false, busy: false, log: [] };
  let chatDraft = '';

  const $ = (tag, cls, txt) => { const n = document.createElement(tag); if (cls) n.className = cls; if (txt != null) n.textContent = txt; return n; };
  const post = (m) => vscode.postMessage(m);
  function fmtDate(s) {
    if (!s) return '—';
    const d = new Date(s * 1000);
    return d.toLocaleDateString(undefined, { day: '2-digit', month: '2-digit' }) + ' ' + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  }
  function fmtDuration(s) { s = Number(s) || 0; if (s < 60) return s + 's'; if (s < 3600) return Math.round(s / 60) + 'min'; return Math.floor(s / 3600) + 'h' + String(Math.round((s % 3600) / 60)).padStart(2, '0'); }
  function elapsed(a, b) { return fmtDuration(Math.max(0, (b || Math.floor(Date.now() / 1000)) - (a || 0))); }
  function convKey(c) { return c.project + '::' + c.id; }

  window.addEventListener('message', (ev) => {
    const m = ev.data;
    if (m.type === 'state') {
      state = m.state; error = '';
      if (tab !== 'chat') render();   // the chat does not depend on the board; re-rendering would steal focus
    }
    else if (m.type === 'chat') { chat = m.chat; if (tab === 'chat') render(); }
    else if (m.type === 'chat-delta') { chatAppend('assistant', m.text, true); }
    else if (m.type === 'chat-note') { chatAppend(m.kind, m.text, false); }
    else if (m.type === 'chat-discard') { if (chat.log.length && chat.log[chat.log.length - 1].role === 'assistant') chat.log.pop(); if (tab === 'chat') render(); }
    else if (m.type === 'conversation') { showConversation(m.summary); }
    else if (m.type === 'error') { error = m.message; render(); }
  });
  document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => {
    tab = b.getAttribute('data-tab'); selection = null;
    document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === b));
    render();
  }));

  function render() {
    const view = document.getElementById('view');
    view.textContent = '';
    if (error) view.appendChild($('div', 'err', error));
    if (tab === 'tasks') { if (selection) renderEdit(view); else renderTasks(view); }
    else if (tab === 'chat') renderChat(view);
    else if (tab === 'conversations') renderConversations(view);
    else if (tab === 'agents') renderAgents(view);
    else if (tab === 'history') renderHistory(view);
  }

  function label(t) { const l = $('label'); l.textContent = t; return l; }
  function field(lbl, el) { const c = $('div', 'field'); c.appendChild(label(lbl)); c.appendChild(el); return c; }
  function statusSelect(val) {
    const sel = $('select'); state.statuses.forEach((s) => { const o = $('option', '', s.label); o.value = s.key; if (s.key === val) o.selected = true; sel.appendChild(o); }); return sel;
  }

  // --- Tasks -----------------------------------------------------------------------------------
  function renderTasks(view) {
    const bar = $('div', 'bar');
    const add = $('button', 'btn', '+ New task'); add.addEventListener('click', openTaskForm); bar.appendChild(add);
    bar.appendChild($('span', 'spacer'));
    const seg = $('div', 'seg');
    ['kanban', 'list'].forEach((m) => { const b = $('button', m === taskView ? 'active' : '', m === 'kanban' ? 'Kanban' : 'List'); b.addEventListener('click', () => { taskView = m; render(); }); seg.appendChild(b); });
    bar.appendChild(seg);
    const r = $('button', 'btn quiet', '⟳'); r.title = 'Refresh'; r.addEventListener('click', () => post({ cmd: 'refresh' })); bar.appendChild(r);
    view.appendChild(bar);
    if (!state.tasks.length) { view.appendChild($('div', 'empty', 'No tasks yet. Create one, or let your agent add them under the tasks folder.')); return; }
    if (taskView === 'kanban') renderKanban(view); else renderList(view);
  }

  function openTaskForm() {
    const view = document.getElementById('view');
    if (document.getElementById('task-form')) return;
    const f = $('div'); f.id = 'task-form'; f.style.margin = '4px 0 14px';
    const title = $('input'); title.placeholder = 'Title';
    const desc = $('textarea');
    const who = $('input');
    const sel = statusSelect('todo');
    const row = $('div', 'bar');
    const ok = $('button', 'btn', 'Create'); ok.addEventListener('click', () => {
      if (!title.value.trim()) { title.focus(); return; }
      post({ cmd: 'create', task: { title: title.value.trim(), description: desc.value, assignee: who.value.trim(), status: sel.value } });
      f.remove();
    });
    const cancel = $('button', 'btn quiet', 'Cancel'); cancel.addEventListener('click', () => f.remove());
    row.appendChild(ok); row.appendChild(cancel);
    [field('Title', title), field('Description', desc), field('Assignee', who), field('Status', sel), row].forEach((x) => f.appendChild(x));
    view.insertBefore(f, view.children[error ? 2 : 1] || null);
    title.focus();
  }

  function taskCard(t) {
    const c = $('div', 'card'); c.setAttribute('draggable', 'true'); c.setAttribute('data-id', t.id);
    c.appendChild($('div', 't', t.title));
    const meta = $('div', 'meta');
    if (t.assignee) meta.appendChild($('span', 'chip', t.assignee));
    if (t.agent) meta.appendChild($('span', 'chip', '🤖 ' + t.agent));
    if (t.conversation) meta.appendChild($('span', 'chip', '💬'));
    meta.appendChild($('span', '', fmtDate(t.updated)));
    c.appendChild(meta);
    c.addEventListener('click', () => { selection = t.id; render(); });
    c.addEventListener('dragstart', (e) => { c.classList.add('drag'); e.dataTransfer.setData('text/plain', t.id); });
    c.addEventListener('dragend', () => c.classList.remove('drag'));
    return c;
  }

  function renderKanban(view) {
    const k = $('div', 'kanban');
    state.statuses.forEach((s) => {
      const col = $('div', 'col'); col.setAttribute('data-status', s.key);
      const items = state.tasks.filter((t) => t.status === s.key);
      const h = $('h4'); h.appendChild($('span', '', s.label)); h.appendChild($('span', 'n', String(items.length))); col.appendChild(h);
      items.forEach((t) => col.appendChild(taskCard(t)));
      col.addEventListener('dragover', (e) => { e.preventDefault(); col.classList.add('over'); });
      col.addEventListener('dragleave', () => col.classList.remove('over'));
      col.addEventListener('drop', (e) => {
        e.preventDefault(); col.classList.remove('over');
        const id = e.dataTransfer.getData('text/plain');
        if (id) post({ cmd: 'status', id: id, status: s.key, order: Math.floor(Date.now() / 1000) });
      });
      k.appendChild(col);
    });
    view.appendChild(k);
  }

  function renderList(view) {
    const tbl = $('table'); const thead = $('thead'); const trh = $('tr');
    ['Task', 'Status', 'Assignee', 'Agent', 'Updated'].forEach((h) => trh.appendChild($('th', '', h)));
    thead.appendChild(trh); tbl.appendChild(thead);
    const tb = $('tbody');
    state.tasks.forEach((t) => {
      const tr = $('tr', 'row');
      const td0 = $('td', '', t.title); td0.addEventListener('click', () => { selection = t.id; render(); }); tr.appendChild(td0);
      const tdS = $('td'); const sel = statusSelect(t.status);
      sel.addEventListener('change', () => post({ cmd: 'status', id: t.id, status: sel.value, order: Math.floor(Date.now() / 1000) }));
      tdS.appendChild(sel); tr.appendChild(tdS);
      tr.appendChild($('td', '', t.assignee || '—'));
      tr.appendChild($('td', '', t.agent || '—'));
      tr.appendChild($('td', '', fmtDate(t.updated)));
      tb.appendChild(tr);
    });
    tbl.appendChild(tb); view.appendChild(tbl);
  }

  // --- Inline task editing ---------------------------------------------------------------------
  function renderEdit(view) {
    const t = state.tasks.find((x) => x.id === selection);
    if (!t) { selection = null; return renderTasks(view); }
    const back = $('button', 'btn quiet', '‹ Back'); back.addEventListener('click', () => { selection = null; render(); });
    const bar = $('div', 'bar'); bar.appendChild(back); view.appendChild(bar);

    const title = $('input'); title.value = t.title;
    const sel = statusSelect(t.status);
    const who = $('input'); who.value = t.assignee || '';
    const convSel = $('select');
    const o0 = $('option', '', '— none —'); o0.value = ''; convSel.appendChild(o0);
    state.conversations.forEach((c) => { const o = $('option', '', c.id.slice(0, 18) + '  (' + fmtDate(c.updated) + ')'); o.value = convKey(c); if (convKey(c) === t.conversation) o.selected = true; convSel.appendChild(o); });
    if (t.conversation && !state.conversations.some((c) => convKey(c) === t.conversation)) { const o = $('option', '', t.conversation.slice(0, 24) + '  (missing)'); o.value = t.conversation; o.selected = true; convSel.appendChild(o); }
    const desc = $('textarea'); desc.value = t.description || ''; desc.style.minHeight = '120px';

    [field('Title', title), field('Status', sel), field('Assignee', who), field('Linked conversation', convSel), field('Description', desc)].forEach((x) => view.appendChild(x));

    const row = $('div', 'bar');
    const save = $('button', 'btn', 'Save'); save.addEventListener('click', () => {
      post({ cmd: 'update', id: t.id, fields: { title: title.value.trim() || t.id, status: sel.value, assignee: who.value.trim(), conversation: convSel.value, description: desc.value } });
      selection = null;
    });
    const openf = $('button', 'btn quiet', 'Open .md'); openf.addEventListener('click', () => post({ cmd: 'open', id: t.id }));
    row.appendChild(save); row.appendChild(openf); view.appendChild(row);

    const row2 = $('div', 'bar'); row2.style.marginTop = '4px';
    const agent = $('button', 'btn', '🤖 Launch agent');
    if (!state.worktrees) { agent.disabled = true; agent.title = 'Open a workspace folder (git repo) to launch an agent'; }
    agent.addEventListener('click', () => post({ cmd: 'launch-agent', id: t.id }));
    const del = $('button', 'btn danger', 'Delete'); del.addEventListener('click', () => { post({ cmd: 'delete', id: t.id }); selection = null; });
    row2.appendChild(agent); row2.appendChild($('span', 'spacer')); row2.appendChild(del); view.appendChild(row2);

    const runs = state.runs.filter((r) => r.task === t.id);
    if (runs.length) { view.appendChild($('h3', 'sub', 'Agents on this task')); runs.forEach((r) => view.appendChild(runCard(r))); }
    if (!state.worktrees) view.appendChild($('div', 'note', 'Tip: open the git repo as the workspace folder to enable launching agents in a worktree.'));
  }

  // --- Chat ------------------------------------------------------------------------------------
  function bubble(entry) {
    const b = $('div', 'msg m-' + entry.role, entry.text);
    return b;
  }
  function chatScroll() { window.scrollTo(0, document.body.scrollHeight); }
  // Adds text to the transcript without re-rendering the tab (keeps the draft and the focus).
  function chatAppend(role, text, merge) {
    const last = chat.log[chat.log.length - 1];
    const merged = merge && last && last.role === role;
    if (merged) last.text += text; else chat.log.push({ role: role, text: text });
    const log = document.getElementById('chat-log');
    if (tab !== 'chat' || !log) return;
    const hint = log.querySelector('.empty'); if (hint) hint.remove();
    if (merged && log.lastChild) log.lastChild.textContent = chat.log[chat.log.length - 1].text;
    else log.appendChild(bubble(chat.log[chat.log.length - 1]));
    chatScroll();
  }
  function chatSend() {
    const text = chatDraft.trim();
    if (!text || chat.busy) return;
    chatDraft = '';
    post({ cmd: 'chat-send', text: text });
  }

  function renderChat(view) {
    const bar = $('div', 'bar');
    const seg = $('div', 'seg');
    [['cli', 'Claude CLI'], ['api', 'API key']].forEach((p) => {
      const b = $('button', p[0] === chat.backend ? 'active' : '', p[1]);
      b.addEventListener('click', () => { if (p[0] !== chat.backend) post({ cmd: 'chat-backend', backend: p[0] }); });
      seg.appendChild(b);
    });
    bar.appendChild(seg);
    if (chat.backend === 'api') bar.appendChild($('span', 'chip', chat.model));
    bar.appendChild($('span', 'spacer'));
    const fresh = $('button', 'btn quiet', 'New chat'); fresh.addEventListener('click', () => post({ cmd: 'chat-new' })); bar.appendChild(fresh);
    view.appendChild(bar);

    const info = $('div', 'chat-info');
    if (chat.backend === 'cli') {
      info.appendChild($('span', '', 'Uses the claude CLI on this machine, with the account it is logged in to (your Claude subscription or a Console account).'));
    } else if (chat.hasKey) {
      info.appendChild($('span', '', 'Uses the Claude API with your stored key; usage is billed to that key\'s organization. '));
      const ch = $('button', 'link', 'Change key'); ch.addEventListener('click', () => post({ cmd: 'chat-set-key' })); info.appendChild(ch);
      info.appendChild(document.createTextNode(' · '));
      const rm = $('button', 'link', 'Remove key'); rm.addEventListener('click', () => post({ cmd: 'chat-clear-key' })); info.appendChild(rm);
    } else {
      info.appendChild($('span', '', 'No API key stored. Without one, the credentials found in your environment are used (ANTHROPIC_API_KEY, or an `ant auth login` sign-in). '));
      const set = $('button', 'link', 'Set API key'); set.addEventListener('click', () => post({ cmd: 'chat-set-key' })); info.appendChild(set);
    }
    view.appendChild(info);

    const log = $('div'); log.id = 'chat-log';
    if (!chat.log.length) log.appendChild($('div', 'empty', 'Ask Claude to create, split, move or summarize your tasks.'));
    chat.log.forEach((e) => log.appendChild(bubble(e)));
    view.appendChild(log);

    const box = $('div', 'composer');
    const input = $('textarea'); input.placeholder = 'Message Claude…'; input.value = chatDraft; input.rows = 2;
    input.addEventListener('input', () => { chatDraft = input.value; });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); chatSend(); } });
    box.appendChild(input);
    if (chat.busy) {
      const stop = $('button', 'btn danger', 'Stop'); stop.addEventListener('click', () => post({ cmd: 'chat-stop' })); box.appendChild(stop);
    } else {
      const send = $('button', 'btn', 'Send'); send.addEventListener('click', chatSend); box.appendChild(send);
    }
    view.appendChild(box);
    if (chat.busy) view.appendChild($('div', 'chat-info', 'Claude is working…'));
    input.focus();
    chatScroll();
  }

  // --- Conversations ---------------------------------------------------------------------------
  function renderConversations(view) {
    if (!state.conversations.length) { view.appendChild($('div', 'empty', 'No Claude Code conversations found for this workspace.')); return; }
    const byConv = {};
    state.tasks.forEach((t) => { if (t.conversation) byConv[t.conversation] = t.title; });
    const tbl = $('table'); const thead = $('thead'); const trh = $('tr');
    ['Conversation', 'Linked to', 'Last activity', 'Tokens (est.)'].forEach((h) => trh.appendChild($('th', '', h)));
    thead.appendChild(trh); tbl.appendChild(thead); const tb = $('tbody');
    state.conversations.forEach((c) => {
      const tr = $('tr', 'row');
      tr.appendChild($('td', 'mono', c.id.slice(0, 18)));
      const tdl = $('td'); const link = byConv[convKey(c)]; if (link) tdl.appendChild($('span', 'chip', link)); else tdl.textContent = '—'; tr.appendChild(tdl);
      tr.appendChild($('td', '', fmtDate(c.updated)));
      tr.appendChild($('td', '', (c.tokens_est || 0).toLocaleString()));
      tr.addEventListener('click', () => post({ cmd: 'conversation', project: c.project, id: c.id }));
      tb.appendChild(tr);
    });
    tbl.appendChild(tb); view.appendChild(tbl);
    const zone = $('div'); zone.id = 'conv-preview'; view.appendChild(zone);
  }
  function showConversation(r) {
    const zone = document.getElementById('conv-preview'); if (!zone) return; zone.textContent = '';
    if (!r) { zone.appendChild($('div', 'empty', 'Conversation unreadable.')); return; }
    const box = $('div', 'conv-preview');
    box.appendChild($('div', 'meta', r.messages_user + ' user message(s) · ' + r.messages_assistant + ' reply(ies) · ' + r.lines + ' lines'));
    box.appendChild($('div', '', r.preview || '(empty preview)'));
    zone.appendChild(box);
  }

  // --- Agents ----------------------------------------------------------------------------------
  function runCard(r) {
    const c = $('div', 'card'); c.style.cursor = 'default';
    const head = $('div', 'rhead');
    head.appendChild($('span', 'rchip r-' + r.status, runLabel(r.status)));
    head.appendChild($('span', 't', r.title || r.task));
    c.appendChild(head);
    c.appendChild($('div', 'meta', 'branch ' + (r.branch || '—') + ' · ' + (r.status === 'running' ? 'running for ' + elapsed(r.started_at) : 'took ' + elapsed(r.started_at, r.finished_at))));
    const row = $('div', 'bar'); row.style.marginTop = '6px';
    if (r.status === 'running') { const s = $('button', 'btn danger', 'Stop'); s.addEventListener('click', () => post({ cmd: 'stop-agent', runId: r.id })); row.appendChild(s); }
    const log = $('button', 'btn quiet', 'Log'); log.addEventListener('click', () => post({ cmd: 'open-log', runId: r.id })); row.appendChild(log);
    const wt = $('button', 'btn quiet', 'Worktree'); wt.addEventListener('click', () => post({ cmd: 'open-worktree', runId: r.id })); row.appendChild(wt);
    c.appendChild(row);
    return c;
  }
  function runLabel(s) { return { running: 'running', done: 'done', error: 'error', stopped: 'stopped', interrupted: 'interrupted' }[s] || s; }

  function renderAgents(view) {
    const bar = $('div', 'bar'); bar.appendChild($('span', 'spacer'));
    const r = $('button', 'btn quiet', '⟳'); r.title = 'Refresh'; r.addEventListener('click', () => post({ cmd: 'refresh' })); bar.appendChild(r);
    view.appendChild(bar);
    view.appendChild($('h3', 'sub', 'Runs'));
    if (!state.runs.length) view.appendChild($('div', 'empty', 'No agent launched. Open a task, then "Launch agent".'));
    else state.runs.forEach((run) => view.appendChild(runCard(run)));
    view.appendChild($('h3', 'sub', 'Defined agents'));
    if (!state.agents.length) view.appendChild($('div', 'empty', 'No agents defined (.claude/agents/*.md).'));
    else state.agents.forEach((a) => {
      const c = $('div', 'card'); c.style.cursor = 'default';
      c.appendChild($('div', 't', a.name)); if (a.description) c.appendChild($('div', 'meta', a.description));
      view.appendChild(c);
    });
  }

  // --- History ---------------------------------------------------------------------------------
  function renderHistory(view) {
    if (!state.history.length) { view.appendChild($('div', 'empty', 'No entries yet. History fills as tasks change state (duration and lines measured on completion) or reference docs are updated.')); return; }
    const tbl = $('table'); const thead = $('thead'); const trh = $('tr');
    ['Date', 'Type', 'File', 'Description', 'Author', 'Duration', 'Files', 'Lines'].forEach((h) => trh.appendChild($('th', '', h)));
    thead.appendChild(trh); tbl.appendChild(thead); const tb = $('tbody');
    state.history.forEach((e) => {
      const tr = $('tr');
      tr.appendChild($('td', '', fmtDate(e.at)));
      const tdT = $('td'); tdT.appendChild($('span', 'chip', e.type)); tr.appendChild(tdT);
      tr.appendChild($('td', 'mono', e.file || '—'));
      tr.appendChild($('td', '', e.description || '—'));
      tr.appendChild($('td', '', e.author || '—'));
      tr.appendChild($('td', '', fmtDuration(e.duration_s)));
      tr.appendChild($('td', '', String(e.files || 0)));
      const tl = $('td'); tl.appendChild($('span', 'plus', '+' + (e.added || 0))); tl.appendChild(document.createTextNode(' ')); tl.appendChild($('span', 'minus', '−' + (e.removed || 0)));
      tr.appendChild(tl);
      tb.appendChild(tr);
    });
    tbl.appendChild(tb); view.appendChild(tbl);
  }

  post({ cmd: 'refresh' });
  post({ cmd: 'chat-sync' });
})();
