import { SCRATCH } from './testenv.ts';
// GPT builders (gptbuilder.ts, gptbuildersession.ts, gptbuildermcp.ts) against a stand-in `codex app-server` and a
// stand-in Claude Code: Helm's tools reached over MCP, permission asks through the same rules and inbox, a Claude usage
// limit moving a builder to GPT from its brief and note, new builders back on Claude after the reset, GPT's own limit,
// and nothing changed without the sign-in. `node --test server/gptbuilder.test.ts`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const LOG = join(SCRATCH, 'codex-standin.jsonl');
const CLAUDE_LIMITED = join(SCRATCH, 'claude-limited');
writeFileSync(CLAUDE_LIMITED, '');
const MCP_CLIENT = import.meta.resolve('@modelcontextprotocol/sdk/client/index.js');
const MCP_HTTP = import.meta.resolve('@modelcontextprotocol/sdk/client/streamableHttp.js');

// The stand-in Codex app-server. Each turn's text picks what it does:
//   TOOLS    connect to Helm's MCP server, list its tools, call worklist_set and report_status
//   CMD:<c>  ask approval for command <c> and record the decision
//   LIMIT    end the turn with GPT's usage limit
// It logs every line it is sent or does to LOG.
const codex = join(SCRATCH, 'codex-app-server');
writeFileSync(
  codex,
  `#!${process.execPath}
const { appendFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
const log = (o) => appendFileSync(${JSON.stringify(LOG)}, JSON.stringify(o) + '\\n');
const args = process.argv.slice(2);
const urlArg = args.find((a) => a.startsWith('mcp_servers.helm.url='));
const url = urlArg ? JSON.parse(urlArg.slice('mcp_servers.helm.url='.length)) : '';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let n = 100;
const waiting = new Map();
const ask = (method, params) => new Promise((r) => { const id = n++; waiting.set(id, r); out({ id, method, params }); });
let thread = 'th_' + process.pid;
async function turn(id, text) {
  const turnId = 'turn_' + (n++);
  out({ id, result: { turn: { id: turnId, items: [], status: 'inProgress', error: null } } });
  log({ turn: text });
  const done = (status, error) => out({ method: 'turn/completed', params: { threadId: thread, turn: { id: turnId, items: [], status, error, durationMs: 5 } } });
  const say = (t) => out({ method: 'item/completed', params: { threadId: thread, turnId, item: { type: 'agentMessage', id: 'm' + (n++), text: t } } });
  out({ method: 'thread/tokenUsage/updated', params: { threadId: thread, turnId, tokenUsage: { total: { inputTokens: 1200, cachedInputTokens: 200, outputTokens: 80, reasoningOutputTokens: 10, totalTokens: 1280 }, last: { inputTokens: 1200, cachedInputTokens: 200, outputTokens: 80, reasoningOutputTokens: 10, totalTokens: 1280 }, modelContextWindow: 272000 } } });
  if (text.includes('LIMIT')) return done('failed', { message: "You've hit your usage limit. Try again in 2 hours.", codexErrorInfo: 'usageLimitExceeded', additionalDetails: null });
  if (text.startsWith('TOOLS')) {
    const { Client } = await import(${JSON.stringify(MCP_CLIENT)});
    const { StreamableHTTPClientTransport } = await import(${JSON.stringify(MCP_HTTP)});
    const c = new Client({ name: 'codex-standin', version: '1' });
    await c.connect(new StreamableHTTPClientTransport(new URL(url)));
    const { tools } = await c.listTools();
    log({ tools: tools.map((t) => t.name) });
    const call = async (name, a) => {
      const iid = 'mcp' + (n++);
      const item = { type: 'mcpToolCall', id: iid, server: 'helm', tool: name, arguments: a, status: 'inProgress', result: null, error: null };
      out({ method: 'item/started', params: { threadId: thread, turnId, item } });
      const r = await c.callTool({ name, arguments: a });
      log({ called: name, text: r.content?.[0]?.text ?? '' });
      out({ method: 'item/completed', params: { threadId: thread, turnId, item: { ...item, status: 'completed', result: { content: r.content } } } });
    };
    await call('worklist_set', { items: [{ text: 'Read the brief', state: 'done' }, { text: 'Build it', state: 'doing' }] });
    await call('report_status', { status: 'Building it on GPT' });
    await c.close();
    say('Used the tools.');
    return done('completed', null);
  }
  if (text.startsWith('CMD:')) {
    const command = text.slice(4).split('\\n')[0];
    const iid = 'cmd' + (n++);
    const r = await ask('item/commandExecution/requestApproval', { threadId: thread, turnId, itemId: iid, command, cwd: process.cwd(), reason: null });
    log({ command, decision: r.decision });
    const ok = r.decision === 'accept' || r.decision === 'acceptForSession';
    const item = { type: 'commandExecution', id: iid, command, cwd: process.cwd(), status: ok ? 'completed' : 'declined', aggregatedOutput: ok ? 'ran' : '', exitCode: ok ? 0 : null, commandActions: [] };
    out({ method: 'item/started', params: { threadId: thread, turnId, item: { ...item, status: 'inProgress' } } });
    out({ method: 'item/completed', params: { threadId: thread, turnId, item } });
    say(ok ? 'It ran.' : 'It was declined.');
    return done('completed', null);
  }
  say('Done: ' + text.split('\\n')[0].slice(0, 60));
  done('completed', null);
}
createInterface({ input: process.stdin }).on('line', (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.id !== undefined && !m.method) { const r = waiting.get(m.id); waiting.delete(m.id); r && r(m.result ?? {}); return; }
  if (m.method === 'initialize') return out({ id: m.id, result: { userAgent: 'standin' } });
  if (m.method === 'initialized') return;
  if (m.method === 'thread/start' || m.method === 'thread/resume') {
    if (m.method === 'thread/resume') thread = m.params.threadId;
    log({ [m.method]: { approvalPolicy: m.params.approvalPolicy, sandbox: m.params.sandbox, instructions: (m.params.developerInstructions || '').includes('Running on GPT') } });
    return out({ id: m.id, result: { thread: { id: thread }, model: 'gpt-standin' } });
  }
  if (m.method === 'turn/start') return void turn(m.id, m.params.input.map((i) => i.text).join('\\n'));
  if (m.method === 'turn/interrupt') return out({ id: m.id, result: {} });
  out({ id: m.id, error: { code: -32601, message: 'no ' + m.method } });
});
`,
);
chmodSync(codex, 0o755);
process.env.HELM_CODEX_PATH = codex;

// The stand-in Claude Code: a usage-limit rejection while CLAUDE_LIMITED says "main", else a plain answer.
const claude = join(SCRATCH, 'claude-standin');
writeFileSync(
  claude,
  `#!${process.execPath}
const { readFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
const session = 'claude-' + process.pid;
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const base = () => ({ parent_tool_use_id: null, session_id: session, uuid: crypto.randomUUID() });
createInterface({ input: process.stdin }).on('line', (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.type === 'control_request') {
    const response = m.request?.subtype === 'initialize' ? { commands: [], output_style: 'default', available_output_styles: ['default'], models: [], account: {} } : {};
    return out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } });
  }
  if (m.type !== 'user') return;
  out({ type: 'system', subtype: 'init', session_id: session, cwd: process.cwd(), tools: [], mcp_servers: [], model: 'fake', permissionMode: 'default', slash_commands: [], apiKeySource: 'none', output_style: 'default', claude_code_version: 'fake', uuid: crypto.randomUUID() });
  if (readFileSync(${JSON.stringify(CLAUDE_LIMITED)}, 'utf8').includes('main')) {
    const text = "You've hit your session limit · resets 3am";
    out({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', utilization: 1, resetsAt: Math.floor(Date.now() / 1000) + 3 * 3600 }, ...base() });
    out({ type: 'assistant', message: { id: 'msg_' + crypto.randomUUID(), type: 'message', role: 'assistant', model: 'fake', content: [{ type: 'text', text }], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }, error: 'rate_limit', ...base() });
    return out({ type: 'result', subtype: 'success', is_error: true, duration_ms: 1, duration_api_ms: 1, num_turns: 1, result: text, session_id: session, total_cost_usd: 0, usage: {}, modelUsage: {}, permission_denials: [], uuid: crypto.randomUUID() });
  }
  out({ type: 'assistant', message: { id: 'msg_' + crypto.randomUUID(), type: 'message', role: 'assistant', model: 'fake', content: [{ type: 'text', text: 'Done on Claude' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 100, output_tokens: 10 } }, ...base() });
  out({ type: 'result', subtype: 'success', is_error: false, duration_ms: 1, duration_api_ms: 1, num_turns: 1, result: 'Done on Claude', session_id: session, total_cost_usd: 0, usage: {}, modelUsage: { m: { inputTokens: 100, outputTokens: 10, cacheCreationInputTokens: 0, contextWindow: 200000 } }, permission_denials: [], uuid: crypto.randomUUID() });
});
`,
);
chmodSync(claude, 0o755);
process.env.HELM_CLAUDE_PATH = claude;
process.env.CLAUDE_CONFIG_DIR = join(SCRATCH, 'main-claude');

const db = await import('./db.ts');
const { CODEX_HOME } = await import('./codex.ts');
const G = await import('./gptbuilder.ts');
const structure = await import('./structure.ts');
const runtime = await import('./runtime.ts');
const tasks = await import('./tasks.ts');
const d = await import('./dispatch.ts');
const { setSetting, settingsView } = await import('./settings.ts');
const { servedAgents } = await import('./gptbuildermcp.ts');

after(async () => {
  await runtime.shutdownAll();
});

const USER = { author: 'user' as const, name: 'You' };
const signIn = () => {
  mkdirSync(CODEX_HOME, { recursive: true });
  writeFileSync(join(CODEX_HOME, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: null, tokens: { id_token: 'x.e30.y' } }));
};
const signOut = () => rmSync(join(CODEX_HOME, 'auth.json'), { force: true });
const log = (): any[] => (existsSync(LOG) ? readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => unknown, ms = 15_000, what = 'condition') {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) if (fn()) return;
  assert.fail(`timed out waiting for ${what}`);
}
const agent = (id: string) => db.get('SELECT * FROM agents WHERE id = ?', id)!;
const events = (id: string, kind: string) => db.all('SELECT data FROM events WHERE agent_id = ? AND kind = ? ORDER BY id', id, kind).map((e) => JSON.parse(e.data));
const thread = (taskId: string) => db.all('SELECT body FROM task_messages WHERE task_id = ? ORDER BY id', taskId).map((r) => String(r.body));
const clearLimits = () => {
  db.run('DELETE FROM gpt_limit');
  db.run('UPDATE accounts SET limited_until = NULL');
  writeFileSync(CLAUDE_LIMITED, '');
};

function setup(autonomy = 'full') {
  const id = db.newId('pr');
  const s = structure.defaultStructure();
  const path = mkdtempSync(join(SCRATCH, 'proj-'));
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, 'gptproj', path, 'Build', autonomy, JSON.stringify(s), db.now(), db.now());
  db.run("INSERT INTO project_settings (project_id, key, value, updated_at) VALUES (?, 'spec_adherence', 'none', ?)", id, db.now());
  setSetting(id, 'haiku_checks', false);
  const project = db.get('SELECT * FROM projects WHERE id = ?', id)!;
  runtime.rootAgent(project);
  const task = (title: string, extra: Record<string, unknown> = {}) => {
    const t = tasks.createTask(id, { title, state: 'waiting', origin: 'director', description: `## Features\n- ${title}\n\n## Done when\n1. ${title} works`, ...extra } as any, USER);
    db.run("UPDATE tasks SET check_how = 'npm test' WHERE id = ?", t.id);
    return tasks.getTask(t.id)!;
  };
  return { project, task };
}

test('without the sign-in nothing changes: Claude builders, no GPT settings, no fallback', async () => {
  signOut();
  clearLimits();
  const { project, task } = setup();
  const t = task('Plain Claude work', {});
  db.run("UPDATE tasks SET backend = 'gpt' WHERE id = ?", t.id);
  assert.deepEqual(G.builderBackend(project.id, tasks.getTask(t.id)), { backend: 'claude', why: '' });
  assert.ok(!settingsView(project.id).some((g) => g.id === 'models'), 'the GPT settings are hidden');
  const a = await d.startBuilder(project, tasks.getTask(t.id)!);
  assert.equal(agent(a.id).backend, null);
  await until(() => agent(a.id).status === 'idle', 15_000, 'the Claude turn');
  assert.ok(events(a.id, 'result').some((r) => r.text === 'Done on Claude'));
  // A Claude usage limit without the sign-in: the error stands as before, no move and no wait message.
  writeFileSync(CLAUDE_LIMITED, 'main');
  await runtime.sendToAgent(a.id, 'Go on.', { kind: 'system', name: 'Helm' });
  await until(() => agent(a.id).status === 'error', 15_000, 'the limit error');
  assert.equal(agent(a.id).backend, null);
  assert.ok(!thread(t.id).some((b) => /GPT/.test(b)), thread(t.id).join('\n'));
  await runtime.closeAgent(a.id, 'closed');
  clearLimits();
});

test('a GPT builder: same brief, Helm tools over MCP, its turns and tokens shown as GPT', async () => {
  signIn();
  clearLimits();
  const { project, task } = setup();
  assert.ok(settingsView(project.id).some((g) => g.id === 'models'), 'Setup shows the GPT settings once signed in');
  const t = task('Small GPT task');
  db.run("UPDATE tasks SET backend = 'gpt' WHERE id = ?", t.id);
  const a = await d.startBuilder(project, tasks.getTask(t.id)!);
  assert.equal(agent(a.id).backend, 'gpt');
  assert.match(thread(t.id).join('\n'), /started on it on GPT \(chosen for this task\)/);
  await until(() => agent(a.id).status === 'idle' && events(a.id, 'result').length === 1, 15_000, 'the brief turn');
  const start = log().find((l) => l['thread/start']);
  assert.deepEqual(start['thread/start'], { approvalPolicy: 'untrusted', sandbox: 'danger-full-access', instructions: true });
  assert.ok(log().some((l) => typeof l.turn === 'string' && l.turn.includes(`Task ${t.id}: Small GPT task`)), 'the brief went to Codex');
  assert.match(String(agent(a.id).session_id), /^th_/, 'the Codex thread is its session');
  await runtime.sendToAgent(a.id, 'TOOLS', { kind: 'system', name: 'Helm' });
  await until(() => events(a.id, 'result').length === 2, 15_000, 'the tools turn');
  const tools = log().find((l) => l.tools)!.tools as string[];
  for (const name of ['worklist_set', 'report_status', 'complete_task', 'post_preview', 'note_discovery']) assert.ok(tools.includes(name), `${name} is offered over MCP`);
  assert.deepEqual(db.all('SELECT text, state FROM checklist WHERE agent_id = ? ORDER BY sort, id', a.id).map((r) => [r.text, r.state]), [['Read the brief', 'done'], ['Build it', 'doing']]);
  assert.equal(agent(a.id).status_line, 'Building it on GPT');
  assert.ok(events(a.id, 'tool').some((e) => e.name === 'mcp__helm__worklist_set'), 'the transcript shows the tool call');
  // Tokens on the 'gpt' account, apart from Claude's.
  const rows = db.all('SELECT * FROM token_usage WHERE agent_id = ?', a.id);
  assert.ok(rows.length && rows.every((r) => r.account === 'gpt'), JSON.stringify(rows));
  assert.ok(servedAgents().includes(a.id));
  await runtime.closeAgent(a.id, 'closed');
  assert.ok(!servedAgents().includes(a.id), 'its tool server stops with it');
});

test("a GPT builder's commands go through the same permission rules and inbox", async () => {
  signIn();
  clearLimits();
  // Supervised: an ordinary command is a request the user answers; the answer reaches Codex.
  const { project, task } = setup('supervised');
  const t = task('Permissions on GPT');
  db.run("UPDATE tasks SET backend = 'gpt' WHERE id = ?", t.id);
  const a = await d.startBuilder(project, tasks.getTask(t.id)!);
  await until(() => agent(a.id).status === 'idle', 15_000, 'the brief turn');
  await runtime.sendToAgent(a.id, 'CMD:npm run build', { kind: 'system', name: 'Helm' });
  await until(() => db.get("SELECT 1 AS x FROM inbox WHERE agent_id = ? AND kind = 'permission' AND status = 'open'", a.id), 15_000, 'the permission request');
  const r = db.get("SELECT * FROM inbox WHERE agent_id = ? AND kind = 'permission' AND status = 'open'", a.id)!;
  assert.equal(JSON.parse(r.payload).toolName, 'Bash');
  assert.match(JSON.parse(r.payload).summary, /npm run build/);
  assert.equal(agent(a.id).status, 'waiting');
  assert.equal(await runtime.answerInbox(r.id, { choice: 'Allow' }), null);
  await until(() => log().some((l) => l.command === 'npm run build'), 15_000, 'the decision');
  assert.equal(log().find((l) => l.command === 'npm run build').decision, 'accept');
  await until(() => agent(a.id).status === 'idle', 15_000, 'the turn end');
  // Denied: Codex is told to decline.
  await runtime.sendToAgent(a.id, 'CMD:make deploy', { kind: 'system', name: 'Helm' });
  await until(() => db.get("SELECT 1 AS x FROM inbox WHERE agent_id = ? AND kind = 'permission' AND status = 'open'", a.id), 15_000, 'the second request');
  const r2 = db.get("SELECT * FROM inbox WHERE agent_id = ? AND kind = 'permission' AND status = 'open'", a.id)!;
  assert.equal(await runtime.answerInbox(r2.id, { choice: 'Deny' }), null);
  await until(() => log().some((l) => l.command === 'make deploy'), 15_000, 'the denial');
  assert.equal(log().find((l) => l.command === 'make deploy').decision, 'decline');
  await until(() => agent(a.id).status === 'idle', 15_000, 'the turn end');
  await runtime.closeAgent(a.id, 'closed');

  // Unrestricted: ordinary commands run at once; the danger check still sends a dangerous one to the user.
  const full = setup('full');
  const t2 = full.task('Danger on GPT');
  db.run("UPDATE tasks SET backend = 'gpt' WHERE id = ?", t2.id);
  const b = await d.startBuilder(full.project, tasks.getTask(t2.id)!);
  await until(() => agent(b.id).status === 'idle', 15_000, 'the brief turn');
  await runtime.sendToAgent(b.id, 'CMD:ls -la', { kind: 'system', name: 'Helm' });
  await until(() => log().some((l) => l.command === 'ls -la'), 15_000, 'the plain command');
  assert.equal(log().find((l) => l.command === 'ls -la').decision, 'accept');
  assert.ok(!db.get("SELECT 1 AS x FROM inbox WHERE agent_id = ? AND kind = 'permission' AND status = 'open'", b.id));
  await until(() => agent(b.id).status === 'idle', 15_000, 'the turn end');
  await runtime.sendToAgent(b.id, 'CMD:rm -rf ~', { kind: 'system', name: 'Helm' });
  await until(() => db.get("SELECT 1 AS x FROM inbox WHERE agent_id = ? AND kind = 'permission' AND status = 'open'", b.id), 15_000, 'the dangerous request');
  const r3 = db.get("SELECT * FROM inbox WHERE agent_id = ? AND kind = 'permission' AND status = 'open'", b.id)!;
  assert.ok(JSON.parse(r3.payload).danger, 'flagged by the danger check');
  assert.equal(await runtime.answerInbox(r3.id, { choice: 'Deny' }), null);
  await until(() => log().some((l) => l.command === 'rm -rf ~'), 15_000, 'the dangerous denial');
  assert.equal(log().find((l) => l.command === 'rm -rf ~').decision, 'decline');
  await until(() => agent(b.id).status === 'idle', 15_000, 'the turn end');
  await runtime.closeAgent(b.id, 'closed');
});

test("fallback: Claude's limit moves a builder to GPT from its brief and note; new builders return to Claude after the reset", async () => {
  signIn();
  clearLimits();
  const { project, task } = setup();
  const t = task('Fallback work');
  const a = await d.startBuilder(project, tasks.getTask(t.id)!);
  assert.equal(agent(a.id).backend, null, 'starts on Claude');
  await until(() => agent(a.id).status === 'idle', 15_000, 'the Claude brief turn');
  db.run("UPDATE agents SET restart_note = 'Half done: the form is built, the check is next.' WHERE id = ?", a.id);
  writeFileSync(CLAUDE_LIMITED, 'main');
  const before = log().length;
  await runtime.sendToAgent(a.id, 'Go on.', { kind: 'system', name: 'Helm' });
  await until(() => agent(a.id).backend === 'gpt', 15_000, 'the move to GPT');
  await until(() => log().slice(before).some((l) => typeof l.turn === 'string'), 15_000, 'the first GPT turn');
  const first = log().slice(before).find((l) => typeof l.turn === 'string').turn as string;
  assert.match(first, /<helm-note kind="model">Claude ran out of usage/);
  assert.ok(first.includes(`Task ${t.id}: Fallback work`), 'with its brief');
  assert.ok(first.includes('Half done: the form is built, the check is next.'), 'and its note');
  assert.match(thread(t.id).join('\n'), /Claude ran out of usage: Builder [A-Z] continues on GPT from its brief and note/);
  await until(() => agent(a.id).status === 'idle', 15_000, 'the GPT turn');
  assert.ok(!db.get("SELECT 1 AS x FROM inbox WHERE agent_id = ? AND kind = 'agent_error' AND status = 'open'", a.id), 'no error entry');

  // While Claude is out, new builders start on GPT; after the reset, on Claude again.
  const t2 = task('Next work');
  assert.equal(G.builderBackend(project.id, tasks.getTask(t2.id)).backend, 'gpt');
  const b = await d.startBuilder(project, tasks.getTask(t2.id)!);
  assert.equal(agent(b.id).backend, 'gpt');
  assert.match(thread(t2.id).join('\n'), /on GPT \(Claude is out of usage until/);
  await until(() => agent(b.id).status === 'idle', 15_000, 'its GPT turn');
  await runtime.closeAgent(b.id, 'closed');
  db.run('UPDATE accounts SET limited_until = ?', db.now() - 1000);
  writeFileSync(CLAUDE_LIMITED, '');
  const t3 = task('After the reset');
  assert.deepEqual(G.builderBackend(project.id, tasks.getTask(t3.id)), { backend: 'claude', why: '' });
  // The fallback off: Claude only, as before.
  db.run('UPDATE accounts SET limited_until = ?', db.now() + 3_600_000);
  setSetting(project.id, 'gpt_fallback', false);
  assert.equal(G.builderBackend(project.id, tasks.getTask(t3.id)).backend, 'claude');
  setSetting(project.id, 'gpt_fallback', true);

  // GPT out as well: the GPT builder's limit has nowhere to go; the task says why, and new work waits.
  const before2 = events(a.id, 'result').length;
  await runtime.sendToAgent(a.id, 'LIMIT', { kind: 'system', name: 'Helm' });
  await until(() => events(a.id, 'result').length > before2 && agent(a.id).status === 'error', 15_000, 'the GPT limit');
  assert.ok(G.gptLimitedUntil(), 'GPT marked out of usage');
  assert.ok(Math.abs(G.gptLimitedUntil()! - (db.now() + 2 * 3_600_000)) < 60_000, 'until the reset Codex named');
  assert.match(thread(t.id).join('\n'), /Waits: Claude and GPT are both out of usage/);
  const pick = G.builderBackend(project.id, tasks.getTask(t3.id));
  assert.equal(pick.backend, null);
  assert.match(pick.why, /Claude and GPT are both out of usage/);
  db.run("UPDATE tasks SET state = 'scheduled' WHERE id = ?", t3.id);
  assert.match(d.schedule(project.id).waits.get(t3.id)?.hint ?? '', /both out of usage/);
  await runtime.closeAgent(a.id, 'closed');
  clearLimits();
});

test('the project builder model and the reset parser', () => {
  signIn();
  clearLimits();
  const { project, task } = setup();
  const t = task('Default model');
  assert.equal(G.builderBackend(project.id, t).backend, 'claude');
  assert.equal(setSetting(project.id, 'builder_model', 'gpt'), null);
  assert.deepEqual(G.builderBackend(project.id, t), { backend: 'gpt', why: "the project's builder model" });
  db.run("UPDATE tasks SET backend = 'claude' WHERE id = ?", t.id);
  assert.equal(G.builderBackend(project.id, tasks.getTask(t.id)).backend, 'claude', "a task's own choice wins");
  const at = 1_000_000;
  assert.equal(G.parseGptReset('Try again in 2 hours 5 minutes.', at), at + 125 * 60_000);
  assert.equal(G.parseGptReset('try again in 37 minutes', at), at + 37 * 60_000);
  assert.equal(G.parseGptReset('no time here', at), null);
});
