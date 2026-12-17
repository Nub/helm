import { SCRATCH } from './testenv.ts';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Token waste fixes: a builder past its window saves a note and continues in a fresh session (contextsave.ts, runtime.ts),
 * long Bash output goes to a file (bashoutput.ts), and the director's window defaults to 250k.
 * The Claude binary is a stand-in that speaks the stream-json protocol, so the restart runs through the real runtime:
 * the process is closed and a new one starts with no --resume, given the brief, the note and the worklist.
 * `node --test server/contextsave.test.ts`.
 */

const LOG = join(SCRATCH, 'standin-log.jsonl');
const standin = join(SCRATCH, 'claude-standin.mjs');
writeFileSync(
  standin,
  `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const session = 'sess-' + process.pid;
const resumed = process.argv.includes('--resume');
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const said = (text, ctx) => out({ type: 'assistant', parent_tool_use_id: null, session_id: session, uuid: crypto.randomUUID(), message: { id: 'msg_' + crypto.randomUUID(), type: 'message', role: 'assistant', model: 'stand-in', content: [{ type: 'text', text }], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 10, cache_read_input_tokens: ctx } } });
const result = (text) => out({ type: 'result', subtype: 'success', is_error: false, duration_ms: 1, duration_api_ms: 1, num_turns: 1, result: text, session_id: session, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: { 'stand-in': { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: 0, contextWindow: 1000000, maxOutputTokens: 32000 } }, permission_denials: [], uuid: crypto.randomUUID() });
createInterface({ input: process.stdin }).on('line', (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.type === 'control_request') {
    const response = m.request?.subtype === 'initialize' ? { commands: [], output_style: 'default', available_output_styles: ['default'], models: [], account: {} } : {};
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } });
    return;
  }
  if (m.type !== 'user') return;
  const c = m.message?.content;
  const text = typeof c === 'string' ? c : (c ?? []).map((b) => b.text ?? '').join('\\n');
  appendFileSync(${JSON.stringify(LOG)}, JSON.stringify({ pid: process.pid, resumed, text, args: process.argv.slice(2) }) + '\\n');
  out({ type: 'system', subtype: 'init', session_id: session, cwd: process.cwd(), tools: [], mcp_servers: [], model: 'stand-in', permissionMode: 'default', slash_commands: [], apiKeySource: 'none', output_style: 'default', claude_code_version: 'stand-in', uuid: crypto.randomUUID() });
  if (/kind="context">Your context holds/.test(text)) { said('NOTE-SAVED', 231000); result('Step 1 is done and committed; step 2 (the exporter) is next. a.txt is changed and not committed. Check: npm test.'); }
  else if (/kind="restart"/.test(text)) { said('Fresh.', 20000); result('Continuing from my note.'); }
  else { said('Reading.', 20000); said('Done step 1.', 230000); result('Step 1 done; carrying on with step 2.'); }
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
const ctx = await import('./contextsave.ts');
const { setSetting } = await import('./settings.ts');
const { BASH_CAP, capBashOutput } = await import('./bashoutput.ts');

const USER = { author: 'user' as const, name: 'You' };

function setup() {
  const id = db.newId('pr');
  const path = join(SCRATCH, `proj-${id}`);
  mkdirSync(path, { recursive: true });
  const s = structure.defaultStructure();
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, 'ctx', path, 'Build', 'full', JSON.stringify(s), db.now(), db.now());
  const project = db.get('SELECT * FROM projects WHERE id = ?', id)!;
  const director = runtime.rootAgent(project);
  const builder = runtime.createAgent(project, director, s.roles.find((r) => r.id === 'builder')!, 'Builder Q', 'Port the exporter.');
  const t = tasks.createTask(id, { title: 'Port the exporter', state: 'active', origin: 'director', description: 'Port it.\n\n## Done when\n1. It exports.', driver_agent_id: builder.id } as any, USER);
  db.run('UPDATE agents SET task_id = ? WHERE id = ?', t.id, builder.id);
  return { project, director, builder, t, path };
}
const agent = (id: string) => db.get('SELECT * FROM agents WHERE id = ?', id)!;
const logged = () => (existsSync(LOG) ? readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
async function until(what: string, fn: () => boolean, ms = 15000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

let t0close = '';
after(async () => { if (t0close) await runtime.closeAgent(t0close, 'closed').catch(() => {}); });

test('a builder past its window saves a note and continues in a fresh session with its task, worklist and worktree', async () => {
  const { project, builder, t, path } = setup();
  // A 200k window (the default is 300k): the stand-in's turn ends at 230k.
  setSetting(project.id, 'builder_context', '200000');
  assert.equal(ctx.builderWindow(project.id), 200_000);
  // Uncommitted work in the worktree, a worklist, a Done when tick: all must survive.
  writeFileSync(join(path, 'a.txt'), 'uncommitted change\n');
  store.setChecklist(builder.id, [{ text: 'Step 1', state: 'done' }, { text: 'Step 2: the exporter', state: 'doing' }], t.id);
  t0close = builder.id;
  await runtime.sendToAgent(builder.id, 'START: you are Builder Q.', { kind: 'agent', name: 'Director' });

  // Turn 1 ends at 230k (its session began at 20k): Helm asks for the note; the reply is saved; the session restarts.
  await until('the fresh session', () => logged().some((l) => /kind="restart"/.test(l.text)));
  await until('the fresh turn to end', () => agent(builder.id).status === 'idle' && /Continuing/.test(String(agent(builder.id).last_result)));
  const lines = logged();
  assert.equal(lines.length, 3, lines.map((l) => l.text.slice(0, 60)).join(' | '));
  assert.match(lines[1].text, /past this project's builder window of 200k/);
  assert.equal(lines[1].pid, lines[0].pid, 'the note is asked in the same session');
  const fresh = lines[2];
  assert.notEqual(fresh.pid, lines[0].pid, 'a new process');
  assert.equal(fresh.resumed, false, 'not resumed: a fresh session');
  assert.match(fresh.text, /Helm started you for/, 'its brief');
  assert.match(fresh.text, /Port it\./);
  assert.match(fresh.text, /## Your note from the last session\nStep 1 is done and committed; step 2/, 'its note');
  assert.match(fresh.text, /1\. \[done\] Step 1\n2\. \[doing\] Step 2: the exporter/, 'its worklist');

  const a = agent(builder.id);
  assert.equal(a.task_id, t.id);
  assert.equal(a.restart_asked_at, null);
  assert.equal(a.restart_note, null);
  assert.equal(a.window_base, 20010, "the fresh session's own start");
  assert.equal(readFileSync(join(path, 'a.txt'), 'utf8'), 'uncommitted change\n', 'the worktree is untouched');
  assert.equal(store.getChecklist(builder.id, t.id).length, 2);
  const row = db.get("SELECT * FROM context_summaries WHERE agent_id = ? AND trigger = 'restart'", builder.id);
  assert.ok(row, 'recorded with the summaries');
  assert.equal(row!.pre_tokens, 231010);
  await runtime.closeAgent(builder.id, 'closed');
});

test('the restart rule: the window, the gap since the session began, one ask, and never with a question open', () => {
  assert.equal(ctx.shouldRestart(190_000, 200_000, 10_000), false, 'under the window');
  assert.equal(ctx.shouldRestart(210_000, 200_000, 10_000), true);
  assert.equal(ctx.shouldRestart(210_000, 200_000, 100_000), false, 'less than 150k of new context: no loop');
  assert.equal(ctx.shouldRestart(900_000, null, 0), false, 'No restart');
  const { project, builder } = setup();
  assert.equal(setSetting(project.id, 'builder_context', '300000'), null);
  assert.equal(ctx.builderWindow(project.id), 300_000);
  assert.equal(setSetting(project.id, 'builder_context', 'model'), null);
  assert.equal(ctx.builderWindow(project.id), null);
  setSetting(project.id, 'builder_context', '200000');
  const step = (o: Partial<{ context: number; text: string; ok: boolean; idle: boolean; busy: boolean }>) =>
    ctx.restartStep(agent(builder.id), { context: 250_000, text: '', ok: true, idle: true, busy: false, ...o });
  assert.equal(step({ idle: false }), null, 'a turn not ending idle (a blocking question to the director, a request) is never cut');
  assert.equal(step({}), 'ask');
  assert.equal(step({ text: 'my note', idle: false }), null, 'the note is kept while it waits');
  assert.equal(agent(builder.id).restart_note, 'my note');
  assert.equal(step({ busy: true }), null, 'a command of its own process still runs: wait');
  assert.equal(step({}), 'restart');
});

test('a Bash result over the cap is stored in a file, with its first and last lines in context', () => {
  const text = Array.from({ length: 5000 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
  const cut = capBashOutput({ stdout: text, stderr: '', interrupted: false }, 'pr_cap', 'task_cap', 'toolu_1')!;
  assert.ok(cut);
  const shown = String(cut.stdout);
  assert.ok(shown.length < BASH_CAP + 600, `${shown.length} characters shown`);
  assert.match(shown, /^line 1\nline 2\n/);
  assert.match(shown, /line 4941\n[\s\S]*line 5000$/, 'the last 60 lines');
  const path = /is in (\S+): grep or Read/.exec(shown)![1];
  assert.match(shown, /Whole output \(5000 lines, \d+ characters\)/);
  assert.equal(readFileSync(path, 'utf8'), text);
  assert.ok(path.includes('task_cap'), "in the task's folder");
  assert.equal(cut.interrupted, false, 'the rest of the response is kept');
  assert.equal(capBashOutput({ stdout: 'short\n', stderr: '' }, 'pr_cap', 'task_cap', 'toolu_2'), null);
  assert.equal(capBashOutput({ stdout: text, stderr: '', backgroundTaskId: 'b1' }, 'pr_cap', 'task_cap', 'toolu_3'), null, 'a background launch');
});

test('a project with no setting gets the 250k director window', () => {
  const { project } = setup();
  assert.equal(ctx.directorWindow(project.id), 250_000);
});

/** A director with state a fresh session must carry: earlier user messages, an open request, a builder at work, a command Helm runs. */
function directorState() {
  const s = setup();
  const { project, director, builder, t } = s;
  for (let i = 1; i <= 12; i++) store.addEvent(director, 'inbound', { from: { kind: 'user', name: 'You' }, text: `User message ${i}: keep the ${i}th thing.` });
  store.addEvent(director, 'inbound', { from: { kind: 'system', name: 'Helm' }, text: 'A Helm note, not the user.' });
  db.run("INSERT INTO inbox (id, project_id, agent_id, kind, title, task_id, created_at) VALUES (?,?,?,?,?,?,?)", `inb_${project.id}`, project.id, builder.id, 'question', 'Which exporter format?', t.id, db.now());
  db.run("UPDATE agents SET status = 'working', status_line = 'porting the exporter' WHERE id = ?", builder.id);
  db.run('INSERT INTO running_commands (id, project_id, agent_id, session_agent_id, task_id, command, label, host_name, background, started_at, helm_run) VALUES (?,?,?,?,?,?,?,?,?,?,1)', `cmd_${project.id}`, project.id, director.id, director.id, null, 'npm test', 'full test suite', 'graybox', 1, db.now());
  store.setChecklist(director.id, [{ text: 'Review the exporter', state: 'doing' }, { text: 'Plan the importer', state: 'todo' }, { text: 'Old thing', state: 'done' }]);
  return s;
}

test('a director past its window is never summarised: Helm restarts it fresh with its note, requests, work in flight and the user\'s last messages', async () => {
  const { project, director, builder, t } = directorState();
  setSetting(project.id, 'director_context', '150000');
  const before = logged().length;
  t0close = director.id;
  await runtime.sendToAgent(director.id, 'Please ship the exporter today.', { kind: 'user', name: 'You' });
  // Its turn ends at 230k (the session began at 20k), past the 150k window: no ask turn, a fresh session at once.
  await until('the fresh director session', () => logged().slice(before).some((l) => /kind="restart"/.test(l.text)));
  const lines = logged().slice(before);
  const first = lines.find((l) => !l.args.some((a: string) => a.startsWith('--json-schema')))!; // not the glossary check's one-shot Haiku call
  const fresh = lines.find((l) => /kind="restart"/.test(l.text))!;
  assert.ok(first.args.join(' ').includes('{"autoCompactEnabled":false}'), `auto-compact is off for the director: ${JSON.stringify(first.args)}`);
  assert.ok(!first.args.join(' ').includes('autoCompactWindow'));
  assert.notEqual(fresh.pid, first.pid, 'a new process');
  assert.equal(fresh.resumed, false, 'not resumed: a fresh session');
  assert.ok(!lines.some((l) => /Reply now with a short note/.test(l.text)), 'a director is not asked for a note');
  const text: string = fresh.text;
  assert.match(text, /reached 23\dk tokens of context, so Helm continues your work/);
  assert.match(text, /## Your note from the last session\n\(Written by Helm[^\n]*In hand: Review the exporter\. Next: Plan the importer\./, "Helm's note from its worklist");
  assert.match(text, /## Your worklist\n1\. \[doing\] Review the exporter/);
  assert.match(text, new RegExp(`## Open requests \\(waiting on the user\\)\\n- \\[\\[inb_${project.id}\\]\\] Which exporter format\\? on \\[\\[${t.id}\\]\\], from Builder Q`));
  assert.match(text, /## Your work in flight\n- command on graybox since [^\n]*: full test suite/);
  assert.match(text, new RegExp(`- \\[\\[${builder.id}\\]\\] Builder Q \\(working\\) on \\[\\[${t.id}\\]\\]: porting the exporter`));
  // The user's last ten messages, verbatim, oldest first; never Helm's own notes.
  const users = text.split("## The user's last messages to you, verbatim (oldest first)\n")[1];
  assert.ok(users, text);
  assert.doesNotMatch(users, /User message [12]:/, 'only the last ten');
  assert.match(users, /User message 4: keep the 4th thing\.[\s\S]*User message 12: keep the 12th thing\.[\s\S]*Please ship the exporter today\.$/);
  assert.doesNotMatch(users, /A Helm note/);
  const a = agent(director.id);
  assert.equal(a.restart_note, null);
  assert.ok(db.get("SELECT 1 AS x FROM context_summaries WHERE agent_id = ? AND trigger = 'restart'", director.id));
  await until('the fresh turn to end', () => agent(director.id).status === 'idle' && /Continuing/.test(String(agent(director.id).last_result)));
  await runtime.closeAgent(director.id, 'closed');
});

test("a fresh director's own note leads, and its user messages count from its last fresh start", () => {
  const { director } = directorState();
  // A fresh start after message 12: only the newest USER_MIN remain, plus any later ones.
  db.run("INSERT INTO context_summaries (project_id, agent_id, at, trigger) VALUES (?,?,?,?)", director.project_id, director.id, db.now() + 1, 'fresh');
  ctx.chooseFresh(agent(director.id), 'Exporter reviewed; importer plan is next. Waiting on the format answer.');
  const text = ctx.restartBuilder(agent(director.id), 180_000, '', store.renderChecklist(director.id));
  assert.match(text, /You chose to continue in a fresh session/);
  assert.match(text, /## Your note from the last session\nExporter reviewed; importer plan is next\./);
  const users = text.split('verbatim (oldest first)\n')[1];
  assert.equal((users.match(/### /g) ?? []).length, ctx.USER_MIN, users);
  assert.match(users, /User message 10[\s\S]*User message 12/);
  assert.equal(agent(director.id).session_id, null);
});

test('the director loads its often-used Helm tools and defers the rest; a fresh builder keeps its set', async () => {
  const { DIRECTOR_LOADED_TOOLS, makeHelmServer } = await import('./tools.ts');
  const { BUILDER_LOADED_TOOLS } = await import('./builderprompt.ts');
  const { director } = setup();
  const server = makeHelmServer(director.id, { send: async () => {}, close: async () => {}, markComplete: () => {} } as any) as any;
  const tools: { name: string; _meta?: Record<string, unknown> }[] = Object.values(server.instance._registeredTools ?? {}).length
    ? Object.entries(server.instance._registeredTools).map(([name, t]: [string, any]) => ({ name, _meta: t._meta }))
    : [];
  assert.ok(tools.length > DIRECTOR_LOADED_TOOLS.size, `${tools.length} tools`);
  const loaded = tools.filter((t) => t._meta?.['anthropic/alwaysLoad'] === true).map((t) => t.name);
  const deferred = tools.filter((t) => t._meta?.['anthropic/alwaysLoad'] === false).map((t) => t.name);
  assert.deepEqual(new Set(loaded), new Set([...DIRECTOR_LOADED_TOOLS].filter((n) => tools.some((t) => t.name === n))));
  assert.equal(loaded.length + deferred.length, tools.length, 'no tool removed: every one is loaded or deferred');
  for (const n of ['set_phase', 'decide_permission', 'get_telemetry']) assert.ok(deferred.includes(n), `${n} is deferred`);
  assert.ok(BUILDER_LOADED_TOOLS.has('complete_task') && BUILDER_LOADED_TOOLS.has('fresh_context'));
});
