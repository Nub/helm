import { SCRATCH } from './testenv.ts';
// Discussion first (discussions.ts, tools.ts): task_post conclude and the user's Conclude (closes the discussion with
// that text and wakes the director to plan); create_task refused in a turn started by an open discussion's message;
// a director's set_doc changing an entry's meaning needs wording_only or agreed_in. `node --test server/discussfirst.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';

const db = await import('./db.ts');
const { config } = await import('./config.ts');
const { registerApi } = await import('./api.ts');
const structure = await import('./structure.ts');
const runtime = await import('./runtime.ts');
const tasks = await import('./tasks.ts');
const { createDiscussion } = await import('./discussions.ts');
const { addEvent } = await import('./store.ts');
const { helmTools, toolAccess } = await import('./tools.ts');
const { recordOwnerActivity } = await import('./sessions.ts');

const app = Fastify();
registerApi(app);
await app.ready();
const login = await app.inject({ method: 'POST', url: '/api/login', payload: { token: config.token } });
const cookie = String(login.headers['set-cookie']).split(';')[0];
const USER = { author: 'user' as const, name: 'You' };

function setup() {
  const id = db.newId('pr');
  const s = structure.defaultStructure();
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, 'df', SCRATCH, 'Build', 'auto', JSON.stringify(s), db.now(), db.now());
  const project = db.get('SELECT * FROM projects WHERE id = ?', id)!;
  const director = runtime.rootAgent(project);
  recordOwnerActivity(id);
  const tools = helmTools(director.id, { spawn: async () => 'no', send: async () => {}, close: async () => {}, markComplete: () => {} } as any, toolAccess(s, director.role_id, null));
  const call = async (name: string, input: Record<string, unknown>) => {
    const res: any = await tools.find((x: any) => x.name === name)!.handler(input, {});
    return { text: res.content[0].text as string, error: !!res.isError };
  };
  const d = createDiscussion(id, { title: 'How should exports work', origin: 'user' }, USER);
  return { project, director, call, d };
}
const inbound = (agentId: string) => db.all("SELECT data FROM events WHERE agent_id = ? AND kind = 'inbound' ORDER BY id", agentId).map((e) => String(JSON.parse(e.data).text ?? ''));

test('task_post conclude shows Conclude; tapping it closes the discussion with that text and wakes the director to plan', async () => {
  const { director, call, d } = setup();
  const plain = await call('task_post', { task: d.id, message: 'One thought.' });
  assert.ok(!plain.error);
  const res = await call('task_post', { task: d.id, message: 'Conclusion: exports are CSV, one per day.', conclude: true, spec_already: 'The exports entry already says CSV daily.' });
  assert.ok(!res.error, res.text);
  assert.match(res.text, /Conclude button/);
  const line = tasks.taskTimeline(d.id).filter((i) => i.type === 'message');
  assert.equal(line[0].conclude, undefined);
  assert.equal(line[1].conclude.task, d.id);
  // Only an open discussion takes a conclusion.
  const t = tasks.createTask(d.project_id, { title: 'A task', state: 'waiting', origin: 'director' }, USER);
  assert.equal((await call('task_post', { task: t.id, message: 'x', conclude: true })).error, true);

  const before = inbound(director.id).length;
  const r = await app.inject({ method: 'POST', url: `/api/tasks/${d.id}/conclude`, headers: { cookie }, payload: {} });
  assert.equal(r.statusCode, 200, r.body);
  const now = tasks.getTask(d.id)!;
  assert.equal(now.state, 'settled');
  assert.equal(now.conclusion, 'Conclusion: exports are CSV, one per day.');
  const note = inbound(director.id).slice(before).join('\n');
  assert.match(note, new RegExp(`The user concluded \\[\\[${d.id}\\]\\]: plan the work`));
  assert.match(note, /no planning approval/);
  assert.equal(tasks.taskTimeline(d.id).find((i) => i.key === line[1].key)!.conclude, undefined, 'closed: no button');
  const again = await app.inject({ method: 'POST', url: `/api/tasks/${d.id}/conclude`, headers: { cookie }, payload: {} });
  assert.equal(again.statusCode, 400);
});

test('create_task in a turn started by an open discussion is refused; after a result, or once it is closed, it is not', async () => {
  const { director, call, d } = setup();
  addEvent(director, 'inbound', { text: `<discussion-message discussion="${d.id}" title="${d.title}">\nShould we add JSON too?\n</discussion-message>`, from: { kind: 'user', name: 'You' } });
  const refused = await call('create_task', { title: 'JSON exports', description: 'x', state: 'waiting' });
  assert.equal(refused.error, true);
  assert.match(refused.text, /conclude it first/);
  assert.equal(db.get("SELECT 1 AS x FROM tasks WHERE title = 'JSON exports'"), undefined);
  // A later turn started by the user in the main conversation.
  addEvent(director, 'result', { text: 'Answered in the thread.', ok: true });
  addEvent(director, 'inbound', { text: 'Fix the typo on the login page.', from: { kind: 'user', name: 'You' } });
  const ok = await call('create_task', { title: 'Login typo', description: 'x', state: 'waiting' });
  assert.ok(!ok.error, ok.text);
  // A turn started in the discussion after the user closed it: allowed.
  addEvent(director, 'result', { text: '', ok: true });
  addEvent(director, 'inbound', { text: `<discussion-message discussion="${d.id}" title="${d.title}">\nGo.\n</discussion-message>`, from: { kind: 'user', name: 'You' } });
  db.run("UPDATE tasks SET state = 'settled' WHERE id = ?", d.id);
  assert.ok(!(await call('create_task', { title: 'CSV exports', description: 'x', state: 'waiting' })).error);
});

test("a director's set_doc changing an entry's meaning needs wording_only or agreed_in; new entries are unaffected", async () => {
  const { call, d } = setup();
  const made = await call('set_doc', { title: 'Exports', summary: 'Exports are CSV.', body: 'One file per day.', because: 'none' });
  assert.ok(!made.error, made.text);
  const id = /\[\[(doc_[0-9a-f]+)\]\]/.exec(made.text)![1];
  const refused = await call('set_doc', { id, summary: 'Exports are JSON.', because: 'none' });
  assert.equal(refused.error, true);
  assert.match(refused.text, /use propose_doc_edit/);
  assert.equal(db.get('SELECT summary FROM docs WHERE id = ?', id)!.summary, 'Exports are CSV.');
  assert.ok(!(await call('set_doc', { id, body: 'One CSV file per day.', wording_only: true, because: 'none' })).error);
  const agreed = await call('set_doc', { id, summary: 'Exports are JSON.', agreed_in: d.id });
  assert.ok(!agreed.error, agreed.text);
  assert.match(agreed.text, new RegExp(`change from .*\\[\\[${d.id}\\]\\]`));
  assert.equal(db.get('SELECT summary FROM docs WHERE id = ?', id)!.summary, 'Exports are JSON.');
  // Organisation (tags, importance) is not a change of meaning.
  assert.ok(!(await call('set_doc', { id, tags: ['data'], because: 'none' })).error);
});

test('Make a task closes the discussion with the proposed conclusion (else its summary, else the user\'s line) and wakes the director to plan', async () => {
  const { director, call, d } = setup();
  const post = (id: string, body = {}) => app.inject({ method: 'POST', url: `/api/tasks/${id}/make-task`, headers: { cookie }, payload: body });
  // A proposed conclusion: used as the conclusion.
  await call('task_post', { task: d.id, message: 'Conclusion: exports are CSV, one per day.', conclude: true, spec_already: 'The exports entry already says CSV daily.' });
  const before = inbound(director.id).length;
  const r = await post(d.id);
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual([tasks.getTask(d.id)!.state, tasks.getTask(d.id)!.conclusion], ['settled', 'Conclusion: exports are CSV, one per day.']);
  const note = inbound(director.id).slice(before).join('\n');
  assert.match(note, new RegExp(`The user made a task of \\[\\[${d.id}\\]\\] now: plan it`));
  assert.match(note, /convert to task/);
  assert.equal((await post(d.id)).statusCode, 400, 'already closed');

  // No proposal: the summary is the conclusion.
  const second = createDiscussion(d.project_id, { title: 'Second topic', summary: 'Keep it to one file.', origin: 'user' }, USER);
  assert.equal((await post(second.id)).statusCode, 200);
  assert.equal(tasks.getTask(second.id)!.conclusion, 'Keep it to one file.');

  // Neither: the user's one line is passed to the director and becomes the conclusion.
  const third = createDiscussion(d.project_id, { title: 'Third topic', origin: 'user' }, USER);
  const b3 = inbound(director.id).length;
  assert.equal((await post(third.id, { line: 'Add a JSON export' })).statusCode, 200);
  assert.equal(tasks.getTask(third.id)!.conclusion, 'Add a JSON export');
  assert.match(inbound(director.id).slice(b3).join('\n'), /What the user says the task should do: Add a JSON export/);
});

test('Make a task on a proposed conclusion\'s post does what Conclude did: closes with that text and wakes the director', async () => {
  const { director, call, d } = setup();
  await call('task_post', { task: d.id, message: 'Conclusion: exports are CSV, one per day.', conclude: true, spec_already: 'The exports entry already says CSV daily.' });
  await call('task_post', { task: d.id, message: 'Something else.' });
  const mid = tasks.taskTimeline(d.id).find((i) => i.type === 'message' && i.conclude)!.conclude.message;
  const before = inbound(director.id).length;
  const r = await app.inject({ method: 'POST', url: `/api/tasks/${d.id}/make-task`, headers: { cookie }, payload: { message: mid } });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual([tasks.getTask(d.id)!.state, tasks.getTask(d.id)!.conclusion], ['settled', 'Conclusion: exports are CSV, one per day.']);
  assert.match(inbound(director.id).slice(before).join('\n'), new RegExp(`made a task of \\[\\[${d.id}\\]\\] now: plan it`));
  const other = createDiscussion(d.project_id, { title: 'No proposal', origin: 'user' }, USER);
  assert.equal((await app.inject({ method: 'POST', url: `/api/tasks/${other.id}/make-task`, headers: { cookie }, payload: { message: 999999 } })).statusCode, 400);
});

test('An interjection or a chat message never pauses a running task; only the Pause toggle does, and a pause shows with Resume', async () => {
  const { director, d } = setup();
  const t = tasks.createTask(d.project_id, { title: 'Running', state: 'active', origin: 'user' }, USER);
  const before = inbound(director.id).length;
  const send = (payload: object) => app.inject({ method: 'POST', url: `/api/tasks/${t.id}/message`, headers: { cookie }, payload });
  // Interject with a message: the director gets it as an interjection, and the task stays Active.
  const r = await send({ text: 'Use CSV instead.', interject: true });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json(), { ok: true, interject: true, paused: false });
  assert.equal(tasks.getTask(t.id)!.state, 'active');
  assert.match(inbound(director.id).slice(before).join('\n'), /interjection="true"/);
  assert.doesNotMatch(inbound(director.id).slice(before).join('\n'), /paused="true"/);
  // A plain message (the chat bar or the History's Send) leaves it Active too; empty ones, Interject included, are refused.
  assert.equal((await send({ text: 'How is it going?' })).statusCode, 200);
  assert.equal((await send({ text: '' })).statusCode, 400);
  assert.equal((await send({ text: '', interject: true })).statusCode, 400);
  assert.equal(tasks.getTask(t.id)!.state, 'active');
  assert.equal(tasks.taskView(tasks.getTask(t.id)!).pause, null);
  // The user's explicit Pause toggle pauses; the pause is a thread line with who and why, which the page shows with Resume.
  const r2 = await send({ text: 'Hold on.', interject: true, pause: true });
  assert.deepEqual(r2.json(), { ok: true, interject: true, paused: true });
  const paused = tasks.taskView(tasks.getTask(t.id)!);
  assert.equal(paused.state, 'paused');
  assert.match(paused.pause.text, /^You moved it from Active to Paused: /);
  assert.ok(tasks.taskTimeline(t.id).some((i) => i.key === paused.pause.key && i.type === 'state'));
  // Resume makes it Active again and the pause line loses its Resume.
  const r3 = await app.inject({ method: 'POST', url: `/api/tasks/${t.id}/resume`, headers: { cookie }, payload: {} });
  assert.equal(r3.statusCode, 200, r3.body);
  assert.equal(tasks.getTask(t.id)!.state, 'active');
  assert.equal(tasks.taskView(tasks.getTask(t.id)!).pause, null);
});

test('the director prompt talks ideas and designs through before planning them', () => {
  const s = structure.defaultStructure();
  const root = s.roles.find((r: any) => r.id === s.root)!;
  assert.ok(root.prompt.includes('- When the user brings an idea, a feature or a design (a game mechanic, a new system, a change to how something works), talk it through with them before planning it.'));
  assert.ok(root.prompt.includes('Where you think another way is better, say so plainly with your reasons and push back rather than accept. Plan once the shape is agreed; the decision is theirs. Only obvious, small work (a fix, a tweak, a clear extension of agreed work) goes straight to a task. Do this as a partner in conversation, not as a procedure: never announce it or run through a checklist.'));
  const project = { id: 'p', name: 'p', path: '/tmp', phase: 'Build', autonomy: 'auto' } as any;
  const agent = { id: 'a', role_id: s.root, project_id: 'p' } as any;
  const prompt = structure.buildSystemPrompt(project, s, root, agent, undefined);
  assert.ok(prompt.includes('Only a small, obvious ask in the main conversation may become a task at once; an idea that needs design starts as a discussion.'));
  assert.ok(!prompt.includes('A small ask in the main conversation may become a task at once.'));
});
