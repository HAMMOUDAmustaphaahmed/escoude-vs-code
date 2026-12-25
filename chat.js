// Escouade - chat backends (no require('vscode')). Two ways to talk to Claude about your tasks:
//   - "cli": the `claude` CLI installed on this machine, with whatever login it already has
//            (a Claude subscription or a Console account). Claude edits the task .md files itself.
//   - "api": the Claude API through the official SDK, with an API key. Claude manages tasks
//            through the four tools below; the extension runs them (deletion asks the user first).
// The pure parts (tool schemas, validation, tool execution, CLI output parsing) are unit-tested
// in test.js.
'use strict';
const cp = require('child_process');
const path = require('path');
const L = require('./lib.js');

const DEFAULT_MODEL = 'claude-opus-5-6';
const MAX_TURNS = 15;
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
// Models whose safety classifiers can decline a request and that accept the server-side
// `fallbacks` parameter, which re-runs a declined request on another model in the same call.
const FALLBACK_MODELS = [
  'claude-fable-5-2', 'claude-mythos-5-2', 'claude-fable-5-1', 'claude-mythos-5-1',
  'claude-opus-5-6', 'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-6', 'claude-sonnet-5-5',
];

// --- Tools (API backend) ----------------------------------------------------------------------
const STATUS_ENUM = L.STATUSES.slice();
const TOOLS = [
  {
    name: 'list_tasks',
    description: 'List every task with its id, title, status, assignee, agent and description. ' +
      'Call this before referring to a task id you have not seen in this conversation.',
    eager_input_streaming: true,
    input_schema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'create_task',
    description: 'Create a task. Returns its id.',
    eager_input_streaming: true,
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short task title' },
        description: { type: 'string', description: 'Markdown body of the task' },
        status: { type: 'string', enum: STATUS_ENUM, description: 'Defaults to todo' },
        assignee: { type: 'string' },
      },
      required: ['title'],
    },
  },
  {
    name: 'update_task',
    description: 'Change fields of an existing task. Only the fields you pass are changed. ' +
      'Moving a task to done records its duration in the history.',
    eager_input_streaming: true,
    input_schema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Task id, as returned by list_tasks' },
        title: { type: 'string' },
        description: { type: 'string', description: 'Replaces the whole Markdown body' },
        status: { type: 'string', enum: STATUS_ENUM },
        assignee: { type: 'string' },
      },
      required: ['id'],
    },
  },
  {
    name: 'delete_task',
    description: 'Delete a task file for good. The user is asked to confirm in VS Code; ' +
      'if they decline, do not try again unless they ask.',
    eager_input_streaming: true,
    input_schema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Task id, as returned by list_tasks' } },
      required: ['id'],
    },
  },
];

const API_SYSTEM =
  'You are the task assistant inside Escouade, a VS Code side panel that keeps a team\'s tasks ' +
  'as Markdown files. The user talks to you to plan and track work: creating tasks, splitting ' +
  'a goal into tasks, moving tasks between the columns (todo, doing, review, done), rewording ' +
  'them, and answering questions about what is on the board.\n\n' +
  'You can only see and change tasks through your tools, so look at the board with list_tasks ' +
  'rather than guessing what is on it. When the user asks for a change, make it, then say in a ' +
  'sentence or two what changed. The panel shows the board next to this chat, so there is no ' +
  'need to repeat task contents back. Reply in the language the user writes in, in plain text: ' +
  'the chat does not render Markdown.';

function cliSystem(dataRoot) {
  const tasks = path.join(dataRoot, 'tasks');
  return 'You are being used as the task assistant of Escouade, a VS Code side panel that keeps ' +
    'tasks as Markdown files. The user talks to you to plan and track work.\n\n' +
    'Tasks live in ' + tasks + ', one file per task, named <id>.md where <id> is a lowercase ' +
    'slug of the title (letters, digits and dashes, 40 characters at most). Each file starts ' +
    'with front matter, one "key: value" per line between two --- lines, followed by the ' +
    'description in Markdown:\n\n' +
    '---\ntitle: Fix OAuth login\nstatus: todo\nassignee: Alice\nagent: \ncreated: 1798000000\n' +
    'updated: 1798000000\norder: 1798000000\n---\nDescription here.\n\n' +
    'status is one of: ' + STATUS_ENUM.join(', ') + '. created, updated and order are Unix ' +
    'times in seconds; set updated to the current time when you change a file, and keep any ' +
    'other keys you find. Read the folder to see the board, and edit or create files there to ' +
    'change it; the panel refreshes by itself. You cannot delete files here: if the user wants ' +
    'a task deleted, tell them to use the Delete button in the panel. Leave the project\'s ' +
    'source code alone unless the user asks for a change to it.\n\n' +
    'After a change, say in a sentence or two what changed. Reply in the language the user ' +
    'writes in, in plain text: the chat does not render Markdown.';
}

// Returns '' when `input` matches the tool's schema, else a short description of the problem.
// With eager input streaming the API no longer validates tool inputs, so this is the only check.
function validateInput(name, input) {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return 'unknown tool ' + name;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return 'input must be an object';
  const props = tool.input_schema.properties;
  for (const k of Object.keys(input)) {
    if (!Object.prototype.hasOwnProperty.call(props, k)) return 'unexpected field "' + k + '"';
    if (typeof input[k] !== 'string') return 'field "' + k + '" must be a string';
    if (props[k].enum && !props[k].enum.includes(input[k])) return 'field "' + k + '" must be one of ' + props[k].enum.join(', ');
  }
  for (const k of tool.input_schema.required) {
    if (typeof input[k] !== 'string' || !input[k].trim()) return 'field "' + k + '" is required';
  }
  return '';
}

// Runs one tool call. `ops` = { list(), create(fields), update(id, fields), remove(id) };
// `confirmDelete(task)` resolves to true when the user agrees. Never throws: failures come back
// as { is_error: true } so the model can read them.
async function runTool(name, input, ops, confirmDelete) {
  const problem = validateInput(name, input);
  if (problem) return { is_error: true, content: JSON.stringify({ INVALID_JSON: JSON.stringify(input), problem }) };
  try {
    if (name === 'list_tasks') {
      return { content: JSON.stringify(ops.list().map((t) => ({
        id: t.id, title: t.title, status: t.status, assignee: t.assignee, agent: t.agent, description: t.description,
      }))) };
    }
    if (name === 'create_task') {
      const t = ops.create(input);
      return { content: 'Created task "' + t.title + '" with id ' + t.id + ' (status ' + t.status + ').' };
    }
    const id = L.slug(input.id);
    const task = ops.list().find((t) => t.id === id);
    if (!task) return { is_error: true, content: 'No task with id "' + input.id + '". Call list_tasks to see the ids.' };
    if (name === 'update_task') {
      const fields = Object.assign({}, input); delete fields.id;
      const t = ops.update(id, fields);
      return { content: 'Updated task ' + t.id + ' (status ' + t.status + ').' };
    }
    if (!(await confirmDelete(task))) return { is_error: true, content: 'The user declined to delete this task.' };
    ops.remove(id);
    return { content: 'Deleted task ' + id + '.' };
  } catch (e) {
    return { is_error: true, content: String((e && e.message) || e) };
  }
}

function toolLabel(name, input) {
  const i = input && typeof input === 'object' ? input : {};
  if (name === 'list_tasks') return 'Reading the board';
  if (name === 'create_task') return 'Creating task: ' + (i.title || '');
  if (name === 'update_task') return 'Updating task: ' + (i.id || '') + (i.status ? ' → ' + i.status : '');
  if (name === 'delete_task') return 'Deleting task: ' + (i.id || '');
  return name;
}

// After a server-side fallback, the blocks the declined model produced before the last
// `fallback` block must not be sent back (thinking, tool calls); text and the block itself stay.
function sanitizeEcho(content) {
  let last = -1;
  content.forEach((b, i) => { if (b.type === 'fallback') last = i; });
  if (last < 0) return content;
  return content.filter((b, i) => i >= last || !['thinking', 'redacted_thinking', 'tool_use'].includes(b.type));
}

// --- API backend ------------------------------------------------------------------------------
// Runs one user turn against the Claude API, looping while Claude calls tools. `messages` is the
// conversation so far (the new user message already appended) and is extended in place.
// `ctl` = { aborted, stream } lets the caller stop the request. Throws SDK errors as they are.
async function runApi(o) {
  const mod = require('@anthropic-ai/sdk');
  const Anthropic = mod.default || mod;
  const client = o.apiKey ? new Anthropic({ apiKey: o.apiKey }) : new Anthropic();
  const model = o.model || DEFAULT_MODEL;
  let jsonRetries = 0;
  for (let turn = 0; turn < MAX_TURNS;) {
    if (o.ctl.aborted) return;
    const params = {
      model, max_tokens: 64000, system: API_SYSTEM, tools: TOOLS, messages: o.messages,
      cache_control: { type: 'ephemeral' },
    };
    if (o.effort) params.output_config = { effort: o.effort };
    if (FALLBACK_MODELS.includes(model)) { params.betas = [FALLBACK_BETA]; params.fallbacks = 'default'; }
    const stream = client.beta.messages.stream(params);
    o.ctl.stream = stream;
    stream.on('text', (delta) => o.onText(delta));
    let msg;
    try { msg = await stream.finalMessage(); jsonRetries = 0; }
    catch (err) {
      if (o.ctl.aborted || err instanceof Anthropic.APIUserAbortError) return;
      // A tool input that could not be parsed, or a dropped connection: ask for the turn again.
      if (err instanceof Anthropic.APIError || jsonRetries++ >= 2) throw err;
      o.onDiscardTurn();
      continue;
    } finally { o.ctl.stream = null; }
    turn++;
    const content = sanitizeEcho(msg.content);
    const calls = content.filter((b) => b.type === 'tool_use');

    if (msg.stop_reason === 'refusal') { o.onNote('error', 'Claude declined this request.'); return; }
    if (msg.stop_reason === 'pause_turn') { o.messages.push({ role: 'assistant', content }); continue; }
    if (msg.stop_reason !== 'tool_use') {
      // Any other stop can leave a tool call cut off mid-input: keep the text, run nothing.
      const kept = content.filter((b) => b.type !== 'tool_use');
      if (kept.length) o.messages.push({ role: 'assistant', content: kept });
      if (msg.stop_reason === 'max_tokens') o.onNote('error', 'The reply was cut off at the length limit.');
      else if (msg.stop_reason !== 'end_turn' && msg.stop_reason !== 'stop_sequence') o.onNote('error', 'Claude stopped early (' + msg.stop_reason + ').');
      return;
    }

    const results = [];
    for (const call of calls) {
      o.onNote('tool', toolLabel(call.name, call.input));
      const r = await runTool(call.name, call.input, o.ops, o.confirmDelete);
      const block = { type: 'tool_result', tool_use_id: call.id, content: r.content };
      if (r.is_error) block.is_error = true;
      results.push(block);
    }
    o.messages.push({ role: 'assistant', content });
    o.messages.push({ role: 'user', content: results });
    o.onTurnEnd();
  }
  o.onNote('error', 'Stopped after ' + MAX_TURNS + ' steps without a final answer.');
}

// Turns an SDK error into one line the user can act on.
function describeApiError(err) {
  let Anthropic = null;
  try { const mod = require('@anthropic-ai/sdk'); Anthropic = mod.default || mod; } catch (e) { /* SDK missing */ }
  if (!Anthropic) return 'The Claude API SDK is missing from this install of the extension.';
  if (Anthropic.CredentialsError && err instanceof Anthropic.CredentialsError) return 'No Claude API credentials found. Set an API key with "Set API key" above, or switch to the Claude CLI.';
  if (err instanceof Anthropic.AuthenticationError) return 'The Claude API rejected the credentials. Set a valid API key (Escouade: Set Claude API key).';
  if (err instanceof Anthropic.PermissionDeniedError) return 'This API key is not allowed to use this model or feature: ' + err.message;
  if (err instanceof Anthropic.NotFoundError) return 'Model not found. Check the "escouade.chat.model" setting.';
  if (err instanceof Anthropic.RateLimitError) return 'Rate limited by the Claude API. Try again in a moment.';
  if (err instanceof Anthropic.BadRequestError) return 'The Claude API refused the request: ' + err.message;
  if (err instanceof Anthropic.APIConnectionError) return 'Could not reach the Claude API. Check the network connection.';
  if (err instanceof Anthropic.APIError) return 'Claude API error' + (err.status ? ' ' + err.status : '') + ': ' + err.message;
  return String((err && err.message) || err);
}

// --- CLI backend ------------------------------------------------------------------------------
function cliArgs(o) {
  // --add-dir takes several values, so it must be followed by another option, never by the end
  // of the list. The prompt goes in on stdin.
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits',
    '--add-dir', o.dataRoot, '--append-system-prompt', cliSystem(o.dataRoot)];
  if (o.sessionId) args.push('--resume', o.sessionId);
  return args;
}

// One line of `claude -p --output-format stream-json` -> a list of events:
// { session }, { text }, { tool }, { result, isError }.
function parseCliLine(line) {
  let o;
  try { o = JSON.parse(line); } catch (e) { return []; }
  if (!o || typeof o !== 'object') return [];
  const out = [];
  if (o.session_id) out.push({ session: String(o.session_id) });
  if (o.type === 'assistant' && o.message && Array.isArray(o.message.content)) {
    for (const b of o.message.content) {
      if (b && b.type === 'text' && b.text) out.push({ text: b.text });
      else if (b && b.type === 'tool_use') {
        const i = b.input || {};
        const target = i.file_path || i.path || i.pattern || i.command || '';
        out.push({ tool: b.name + (target ? ': ' + String(target).slice(0, 80) : '') });
      }
    }
  } else if (o.type === 'result') {
    out.push({ result: typeof o.result === 'string' ? o.result : '', isError: !!o.is_error });
  }
  return out;
}

// Runs one user turn through the claude CLI. Resolves with { sessionId } to resume next time.
function runCli(o) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = cp.spawn(o.command || 'claude', (o.prefixArgs || []).concat(cliArgs(o)), { cwd: o.cwd, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) { reject(e); return; }
    o.ctl.child = child;
    let sessionId = o.sessionId || '';
    let buf = '', errText = '', said = false, failed = '';
    const handle = (line) => {
      for (const ev of parseCliLine(line)) {
        if (ev.session) sessionId = ev.session;
        else if (ev.text) { o.onText((said ? '\n\n' : '') + ev.text); said = true; }
        else if (ev.tool) o.onNote('tool', ev.tool);
        else if ('result' in ev) {
          if (ev.isError) failed = ev.result || 'The claude CLI reported an error.';
          else if (!said && ev.result) { o.onText(ev.result); said = true; }
        }
      }
    };
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line) handle(line); }
    });
    child.stderr.on('data', (d) => { errText = (errText + d.toString('utf8')).slice(-2000); });
    child.on('error', (err) => {
      o.ctl.child = null;
      reject(new Error(err.code === 'ENOENT'
        ? 'The claude CLI was not found. Install Claude Code, or set its path in the "escouade.claudePath" setting.'
        : 'Could not start the claude CLI: ' + err.message));
    });
    child.on('close', (code) => {
      o.ctl.child = null;
      if (buf.trim()) handle(buf.trim());
      if (o.ctl.aborted) { resolve({ sessionId }); return; }
      if (failed) { reject(new Error(failed)); return; }
      if (code !== 0) { reject(new Error('The claude CLI exited with code ' + code + (errText.trim() ? ': ' + errText.trim() : '.'))); return; }
      resolve({ sessionId });
    });
    child.stdin.on('error', () => { /* the CLI exited before reading the prompt */ });
    child.stdin.end(o.prompt, 'utf8');
  });
}

module.exports = {
  DEFAULT_MODEL, TOOLS, API_SYSTEM, FALLBACK_MODELS, cliSystem, cliArgs, parseCliLine,
  validateInput, runTool, toolLabel, sanitizeEcho, runApi, runCli, describeApiError,
};
