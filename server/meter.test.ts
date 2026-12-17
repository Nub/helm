import { SCRATCH } from './testenv.ts';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The per-turn meter (meter.ts) and fresh_context (contextsave.ts, tools.ts) through the real runtime. The Claude binary
 * is a stand-in speaking the stream-json protocol: it calls Helm's tools over the SDK's MCP channel, launches a
 * background command, and ends turns at the contexts given. `node --test server/meter.test.ts`.
 */

const LOG = join(SCRATCH, 'meter-standin-log.jsonl');
const standin = join(SCRATCH, 'meter-standin.mjs');
writeFileSync(
  standin,
  `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const session = 'sess-' + process.pid;
const resumed = process.argv.includes('--resume');
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const base = () => ({ parent_tool_use_id: null, session_id: session, uuid: crypto.randomUUID() });
const usage = (ctx) => ({ input_tokens: 10, output_tokens: 10, cache_read_input_tokens: ctx });
const said = (text, ctx) => out({ type: 'assistant', ...base(), message: { id: 'msg_' + crypto.randomUUID(), type: 'message', role: 'assistant', model: 'stand-in', content: [{ type: 'text', text }], stop_reason: null, stop_sequence: null, usage: usage(ctx) } });
const result = (text) => out({ type: 'result', subtype: 'success', is_error: false, duration_ms: 1, duration_api_ms: 1, num_turns: 1, result: text, session_id: session, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: { 'stand-in': { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: 0, contextWindow: 1000000, maxOutputTokens: 32000 } }, permission_denials: [], uuid: crypto.randomUUID() });
const log = (o) => appendFileSync(${JSON.stringify(LOG)}, JSON.stringify({ pid: process.pid, resumed, ...o }) + '\\n');
let n = 0, rpc = 100, mcpReady = null;
const waiting = new Map();
const ask = (request) => { const id = 'sr' + ++n; out({ type: 'control_request', request_id: id, request }); return new Promise((r) => waiting.set(id, r)); };
async function mcp(name, args) {
  mcpReady ??= ask({ subtype: 'mcp_message', server_name: 'helm', message: { jsonrpc: '2.0', id: ++rpc, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'stand-in', version: '1' } } } });
  await mcpReady;
  const r = await ask({ subtype: 'mcp_message', server_name: 'helm', message: { jsonrpc: '2.0', id: ++rpc, method: 'tools/call', params: { name, arguments: args } } });
  return (r?.response?.mcp_response?.result?.content ?? []).map((c) => c.text).join('\\n');
}
async function tool(name, input, ctx) {
  const id = 'toolu_' + crypto.randomUUID().slice(0, 12);
  out({ type: 'assistant', ...base(), message: { id: 'msg_' + crypto.randomUUID(), type: 'message', role: 'assistant', model: 'stand-in', content: [{ type: 'tool_use', id, name: 'mcp__helm__' + name, input }], stop_reason: null, stop_sequence: null, usage: usage(ctx) } });
  const text = await mcp(name, input);
  out({ type: 'user', ...base(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] } });
  return text;
}
async function turn(text) {
  out({ type: 'system', subtype: 'init', session_id: session, cwd: process.cwd(), tools: [], mcp_servers: [{ name: 'helm', status: 'connected' }], model: 'stand-in', permissionMode: 'default', slash_commands: [], apiKeySource: 'none', output_style: 'default', claude_code_version: 'stand-in', uuid: crypto.randomUUID() });
  if (/FRESH NOW/.test(text)) {
    // A background suite, then the choice; the suite ends after it, and the CLI's own turn reports it.
    const bg = 'toolu_bg' + process.pid;
    out({ type: 'assistant', ...base(), message: { id: 'msg_' + crypto.randomUUID(), type: 'message', role: 'assistant', model: 'stand-in', content: [{ type: 'tool_use', id: bg, name: 'Bash', input: { command: 'npm run suite', description: 'Run the suite', run_in_background: true } }], stop_reason: null, stop_sequence: null, usage: usage(200000) } });
    out({ type: 'user', ...base(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: bg, content: 'Command running in background with ID: b1.' }] } });
    const answer = await tool('fresh_context', { note: 'Where it stands: step 1 is committed; the suite runs in the background.\\nNext: step 2, the exporter.\\nWorktree: ./wt on branch task-x; a.txt changed, not committed.\\nCheck: npm test.' }, 240000);
    log({ text, answer });
    result('Continuing in a fresh session once the suite ends.');
    setTimeout(() => {
      out({ type: 'system', subtype: 'task_notification', task_id: 'b1', tool_use_id: bg, status: 'completed', output_file: '', summary: 'Run the suite: exit 0', session_id: session, uuid: crypto.randomUUID() });
      log({ text: 'SUITE-ENDED' });
      said('The suite passed.', 241000);
      result('The suite passed.');
    }, 400);
    return;
  }
  log({ text });
  if (/kind="restart"/.test(text)) { said('Fresh.', 20000); result('Continuing from my note.'); return; }
  if (/kind="job"/.test(text)) { said('Job seen.', 21000); result('Saw the job result.'); return; }
  said('Working.', 100000); said('Step done.', 120000); result('Step done.');
}
let chain = Promise.resolve();
createInterface({ input: process.stdin }).on('line', (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.type === 'control_response') { const r = waiting.get(m.response?.request_id); if (r) { waiting.delete(m.response.request_id); r(m.response); } return; }
  if (m.type === 'control_request') {
    const response = m.request?.subtype === 'initialize' ? { commands: [], output_style: 'default', available_output_styles: ['default'], models: [], account: {} } : {};
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } });
    return;
  }
  if (m.type !== 'user') return;
  const c = m.message?.content;
  const text = typeof c === 'string' ? c : (c ?? []).map((b) => b.text ?? '').join('\\n');
  chain = chain.then(() => turn(text));
});
`,
);
chmodSync(standin, 0o755);
process.env.HELM_CLAUDE_PATH = standin;

const db = await import('./db.ts');
const structure = await import('./structure.ts');
const runtime = await import('./runtime.ts');
const tasks = await import('./tasks.ts');
const store = (await import('./store.ts')) as any;
const meter = await import('./meter.ts');
const ctx = await import('./contextsave.ts');
const { telemetrySummary, restartSplit } = await import('./telemetry.ts');

const USER = { author: 'user' as const, name: 'You' };

function setup() {
  const id = db.newId('pr');
  const path = join(SCRATCH, `proj-${id}`);
  mkdirSync(path, { recursive: true });
  const s = structure.defaultStructure();
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, 'meter', path, 'Build', 'full', JSON.stringify(s), db.now(), db.now());
  const project = db.get('SELECT * FROM projects WHERE id = ?', id)!;
  const director = runtime.rootAgent(project);
  const builder = runtime.createAgent(project, director, s.roles.find((r) => r.id === 'builder')!, 'Builder M', 'Port the exporter.');
  const t = tasks.createTask(id, { title: 'Port the exporter', state: 'active', origin: 'director', description: 'Port it.\n\n## Done when\n1. It exports.', driver_agent_id: builder.id } as any, USER);
  db.run('UPDATE agents SET task_id = ? WHERE id = ?', t.id, builder.id);
  return { project, director, builder, t, path };
}
const agent = (id: string) => db.get('SELECT * FROM agents WHERE id = ?', id)!;
const logged = () => (existsSync(LOG) ? readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
async function until(what: string, fn: () => boolean, ms = 15000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}: ${logged().map((l) => String(l.text).slice(0, 50)).join(' | ')}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
const meters = (text: string) => [...text.matchAll(/<helm-meter>([^<]*)<\/helm-meter>/g)].map((m) => m[1]);

let open: string[] = [];
after(async () => { for (const id of open) await runtime.closeAgent(id, 'closed').catch(() => {}); });

test('the meter: one line per turn on the next message, with the context, the task tokens, minutes and the turn', async () => {
  const { builder, t } = setup();
  open.push(builder.id);
  await runtime.sendToAgent(builder.id, 'START: you are Builder M.', { kind: 'agent', name: 'Director' });
  await until('turn 1', () => agent(builder.id).status === 'idle' && Number(agent(builder.id).meter_turn) === 1);
  const first = logged().filter((l) => /START/.test(l.text));
  assert.equal(first.length, 1);
  assert.deepEqual(meters(first[0].text), [], 'nothing before the first turn');

  await runtime.sendToAgent(builder.id, 'Carry on.', { kind: 'agent', name: 'Director' });
  await until('turn 2', () => agent(builder.id).status === 'idle' && Number(agent(builder.id).meter_turn) === 2);
  const second = logged().find((l) => /Carry on/.test(l.text))!;
  const tokens = Number(db.get('SELECT SUM(tokens) AS n FROM token_usage WHERE task_id = ?', t.id)!.n);
  assert.ok(tokens > 0);
  const line = meters(second.text);
  assert.equal(line.length, 1, 'once');
  const short = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
  // Turn 1's line: its context (120k + 20 new) and the task's tokens then (turn 2's own were added after).
  const atTurn1 = Number(db.get('SELECT SUM(tokens) AS n FROM token_usage WHERE task_id = ? AND id = (SELECT MIN(id) FROM token_usage WHERE task_id = ?)', t.id, t.id)!.n);
  assert.equal(line[0], `context 120k · this task ${short(atTurn1)} tokens · 0 min · turn 1`);
  assert.ok(second.text.trim().endsWith('</helm-meter>'), 'appended, after the message');

  // Not the same line twice in a row: the same facts again wait for nothing.
  const a = agent(builder.id);
  const same = meter.meterTurnEnd({ ...a, meter_turn: 0 }, 150_010);
  assert.match(same!, /context 150k .* turn 1/);
  db.run('UPDATE agents SET meter_turn = 2 WHERE id = ?', builder.id);
  assert.equal(meter.takeMeter(builder.id), `\n${same}`);
  meter.meterTurnEnd({ ...a, meter_turn: 0 }, 150_010);
  assert.equal(meter.takeMeter(builder.id), '', 'the same line is not given twice in a row');
  await runtime.closeAgent(builder.id, 'closed');
});

test('a tool result over 20k tokens carries the meter at once; a quick helper or another agent gets none', () => {
  const { builder, director } = setup();
  const b = agent(builder.id);
  assert.equal(meter.meterForResult(b, 100_000, 5_000), null, 'small results carry nothing');
  const big = meter.meterForResult(b, 100_000, 30_000);
  assert.match(big!, /^<helm-meter>context 130k · this task 0 tokens · \d+ min · turn 1<\/helm-meter>$/);
  assert.equal(meter.meterForResult(b, 100_000, 30_000), null, 'not twice in a row');
  assert.equal(meter.resultTokens('x'.repeat(100_000)), 25_000);
  assert.equal(meter.metered({ ...b, quick: 1 }), false);
  assert.equal(meter.metered({ ...b, role_id: 'reviewer' }), false);
  assert.equal(meter.metered(agent(director.id)), true);
  assert.match(meter.meterFacts(agent(director.id), 50_000), /^context 50k · this session 0 tokens · \d+ min · turn 0$/);
});

test('fresh_context: the note, worklist and worktree carry over; the background command ends first; a job result reaches the fresh session', async () => {
  const { builder, t, path } = setup();
  open.push(builder.id);
  writeFileSync(join(path, 'a.txt'), 'uncommitted change\n');
  store.setChecklist(builder.id, [{ text: 'Step 1', state: 'done' }, { text: 'Step 2: the exporter', state: 'doing' }], t.id);
  await runtime.sendToAgent(builder.id, 'FRESH NOW: you are Builder M.', { kind: 'agent', name: 'Director' });

  await until('the fresh session', () => logged().some((l) => /kind="restart"/.test(l.text) && /Builder M/.test(l.text) && /You chose/.test(l.text)));
  const lines = logged().filter((l) => /FRESH NOW|SUITE-ENDED|kind="restart"/.test(l.text));
  const choice = lines.find((l) => /FRESH NOW/.test(l.text))!;
  assert.match(choice.answer, /Your note is saved\. When this turn ends/);
  const ended = lines.findIndex((l) => l.text === 'SUITE-ENDED');
  const fresh = lines.findIndex((l) => /kind="restart"/.test(l.text));
  assert.ok(ended >= 0 && ended < fresh, 'the restart waited for the background command its process ran');
  assert.equal(lines[ended].pid, choice.pid, 'the suite ended in the session that ran it');
  const f = lines[fresh];
  assert.notEqual(f.pid, choice.pid, 'a new process');
  assert.equal(f.resumed, false, 'a fresh session, not resumed');
  assert.match(f.text, /You chose to continue in a fresh session \(the last one held 241k tokens of context\)/);
  assert.match(f.text, /Helm started you for/, 'its brief');
  assert.match(f.text, /## Your note from the last session\nWhere it stands: step 1 is committed[\s\S]*Worktree: \.\/wt on branch task-x/, 'its note');
  assert.match(f.text, /1\. \[done\] Step 1\n2\. \[doing\] Step 2: the exporter/, 'its worklist');
  assert.deepEqual(meters(f.text), [], 'no meter line from the last session');
  assert.equal(readFileSync(join(path, 'a.txt'), 'utf8'), 'uncommitted change\n', 'the worktree is untouched');

  const a = agent(builder.id);
  assert.equal(a.restart_note, null);
  assert.equal(a.restart_chosen, null);
  const row = db.get("SELECT * FROM context_summaries WHERE agent_id = ? AND trigger = 'fresh'", builder.id);
  assert.equal(row?.pre_tokens, 241010, 'recorded as chosen, with its context');

  // A command Helm ran for it ends now: its note reaches the fresh session.
  await until('the fresh turn to end', () => agent(builder.id).status === 'idle' && /Continuing from my note/.test(String(agent(builder.id).last_result)));
  await runtime.sendToAgent(builder.id, '<helm-note kind="job">The command Helm ran for you on this machine ended with exit code 0 after 2 min: the render</helm-note>', { kind: 'system', name: 'Helm' });
  await until('the job note', () => logged().some((l) => /kind="job"/.test(l.text)));
  const job = logged().find((l) => /kind="job"/.test(l.text))!;
  assert.equal(job.pid, f.pid, 'in the fresh session');

  // Telemetry tells chosen restarts from the backstop's.
  const split = restartSplit({ project: a.project_id }, 0, Date.now() + 1000);
  assert.equal(split.chosen.n, 1);
  assert.equal(split.chosen.median, 241010);
  assert.equal(split.backstop.n, 0);
  assert.equal(telemetrySummary({ project: a.project_id, period: 'week' }).restarts.chosen.n, 1);
  await runtime.closeAgent(builder.id, 'closed');
});

test('the backstop is 300k; the director may choose a restart but never gets the backstop ask', () => {
  const { project, director } = setup();
  assert.equal(ctx.builderWindow(project.id), 300_000);
  const d = agent(director.id);
  const step = (o: Partial<{ context: number; text: string; idle: boolean; busy: boolean }>) =>
    ctx.restartStep(agent(director.id), { context: 900_000, text: '', ok: true, idle: true, busy: false, backstop: false, ...o });
  assert.equal(step({}), null, 'no window for the director');
  ctx.chooseFresh(d, 'Planning done; next: review the batch.');
  assert.equal(step({ busy: true }), null, 'waits for its own commands');
  assert.equal(step({}), 'restart');
  const first = ctx.restartBuilder(agent(director.id), 400_000, '', '(empty)');
  assert.match(first, /You chose to continue in a fresh session/);
  assert.match(first, /tasks, discussions, requests and the agents' work stand/);
  assert.doesNotMatch(first, /git status/);
  assert.match(first, /## Your note from the last session\nPlanning done/);
});

test('stock director and builder instructions from before the meter move to the current ones', () => {
  const s = structure.defaultStructure();
  const current = s.roles.map((r) => r.prompt);
  for (const r of s.roles) {
    r.prompt = r.prompt.replace(/ A <glossary-note>[^\n]*?ignore it if not\./, "").replace(/\n- After each turn a <helm-meter>[^\n]*/, '').replace(/ After each turn a <helm-meter>.*$/, '');
    assert.ok(!r.prompt.includes('fresh_context'), r.id);
  }
  assert.ok(structure.migrateRolePrompts(s));
  assert.deepEqual(s.roles.map((r) => r.prompt), current);
  for (const p of current) assert.match(p, /<helm-meter> line[^\n]*fresh_context/);
});
