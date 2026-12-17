import { SCRATCH } from './testenv.ts';
// Directors across projects (crossproject.ts): message_project makes a discussion in the target and wakes its director;
// replies come back into the same pair; a work request goes straight through marked work="request" with no user request;
// Home shows quiet sent / asks / replied lines; create_task naming another project is refused.
// `node --test server/crossproject.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';

const db = await import('./db.ts');
const { config } = await import('./config.ts');
const { registerApi } = await import('./api.ts');
const structure = await import('./structure.ts');
const runtime = await import('./runtime.ts');
const { helmTools, toolAccess } = await import('./tools.ts');
const { answerInbox } = await import('./answers.ts');
const { discussionView } = await import('./discussions.ts');

const app = Fastify();
registerApi(app);
await app.ready();
const login = await app.inject({ method: 'POST', url: '/api/login', payload: { token: config.token } });
const cookie = String(login.headers['set-cookie']).split(';')[0];

function project(name: string) {
  const id = db.newId('pr');
  const s = structure.defaultStructure();
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, name, SCRATCH, 'Build', 'auto', JSON.stringify(s), db.now(), db.now());
  const p = db.get('SELECT * FROM projects WHERE id = ?', id)!;
  const director = runtime.rootAgent(p);
  const tools = helmTools(director.id, { spawn: async () => 'no', send: async () => {}, close: async () => {}, markComplete: () => {} } as any, toolAccess(s, director.role_id, null));
  const call = async (tool: string, input: Record<string, unknown>) => {
    const res: any = await tools.find((x: any) => x.name === tool)!.handler(input, {});
    return { text: res.content[0].text as string, error: !!res.isError };
  };
  return { p, director, call };
}

const inbound = (agentId: string) => db.all("SELECT data FROM events WHERE agent_id = ? AND kind = 'inbound' ORDER BY id", agentId).map((e) => String(JSON.parse(e.data).text ?? ''));
// Not the standing "Requests from" holders (a director's process failing in the test runtime files one).
const discussions = (projectId: string) => db.all("SELECT * FROM tasks WHERE project_id = ? AND kind = 'discussion' AND requests_agent_id IS NULL", projectId);
const tasksOf = (projectId: string) => db.all("SELECT * FROM tasks WHERE project_id = ? AND kind = 'task'", projectId);
const thread = (taskId: string) => db.all('SELECT author, author_name, kind, body FROM task_messages WHERE task_id = ? ORDER BY id', taskId);
const state = async (projectId: string) => (await app.inject({ method: 'GET', url: `/api/projects/${projectId}`, headers: { cookie } })).json();

test('a message makes a discussion in the target, wakes its director, and the reply comes back into the same pair', async () => {
  const a = project('Alpha');
  const b = project('Bravo');
  const before = inbound(b.director.id).length;
  const sent = await a.call('message_project', { project: 'bravo', subject: 'How do you build the Windows zip?', message: 'Which command makes your Windows zip?' });
  assert.equal(sent.error, false, sent.text);

  // The target has a discussion titled with the subject, marked From Alpha, holding the message.
  const [bSide] = discussions(b.p.id);
  assert.equal(bSide.title, 'How do you build the Windows zip?');
  assert.equal(bSide.status_summary, 'From Alpha');
  assert.ok(thread(bSide.id).some((m) => m.author === 'project' && m.author_name === 'Alpha director' && /Windows zip/.test(m.body)));
  assert.equal(discussionView(bSide).peer?.from, true);
  // Its director was woken with it.
  const woke = inbound(b.director.id).slice(before).join('\n');
  assert.match(woke, new RegExp(`<project-message discussion="${bSide.id}"[^>]*from="Alpha"`));
  // The sender keeps its own side with its message.
  const [aSide] = discussions(a.p.id);
  assert.ok(thread(aSide.id).some((m) => m.author === 'director' && /Windows zip/.test(m.body)));

  // A quiet line on both Homes: sent on the sender's, asks (unread until opened) on the target's.
  assert.deepEqual((await state(a.p.id)).xthreads.map((t: any) => [t.id, t.kind]), [[aSide.id, 'sent']]);
  assert.deepEqual((await state(b.p.id)).xthreads.map((t: any) => [t.id, t.kind, t.unread]), [[bSide.id, 'asks', true]]);
  await app.inject({ method: 'GET', url: `/api/tasks/${bSide.id}`, headers: { cookie } });
  assert.equal((await state(b.p.id)).xthreads[0].unread, false);

  // The reply goes back into Alpha's side, wakes Alpha's director, and shows there as unread.
  const aBefore = inbound(a.director.id).length;
  const reply = await b.call('message_project', { project: 'Alpha', subject: 'ignored when replying', reply_to: bSide.id, message: 'npm run zip:win' });
  assert.equal(reply.error, false, reply.text);
  assert.equal(discussions(a.p.id).length, 1);
  assert.equal(discussions(b.p.id).length, 1);
  assert.ok(thread(aSide.id).some((m) => m.author === 'project' && /zip:win/.test(m.body)));
  assert.match(inbound(a.director.id).slice(aBefore).join('\n'), new RegExp(`<project-message discussion="${aSide.id}"`));
  assert.deepEqual((await state(a.p.id)).xthreads.map((t: any) => [t.peer, t.kind, t.unread]), [['Bravo', 'replied', true]]);
  assert.equal((await state(b.p.id)).xthreads[0].kind, 'sent');
  // Never in Needs you: no request in either project (an agent_error from the test runtime's failed start aside).
  assert.equal(db.all("SELECT id FROM inbox WHERE project_id IN (?, ?) AND kind = 'question'", a.p.id, b.p.id).length, 0);
  // A message never makes the sender's side wait on the user.
  assert.equal(discussionView(discussions(a.p.id)[0]).awaiting, false);

  // A second message on the same subject joins the pair.
  await a.call('message_project', { project: b.p.id, subject: 'How do you build the Windows zip?', message: 'Thanks.' });
  assert.equal(discussions(b.p.id).length, 1);
});

test('a work request goes straight through, marked as work, with no request to the user', async () => {
  const a = project('Charlie');
  const b = project('Delta');
  const before = inbound(b.director.id).length;
  const res = await a.call('message_project', { project: 'Delta', subject: 'Ship a Linux build', message: 'Please add a Linux build task.', work: true, why: 'Our installer needs it.' });
  assert.equal(res.error, false, res.text);
  // No request anywhere: nothing in Needs you.
  assert.equal(db.all("SELECT id FROM inbox WHERE project_id IN (?, ?) AND kind = 'question'", a.p.id, b.p.id).length, 0);
  // Delivered at once, marked work="request", with the why.
  const [bSide] = discussions(b.p.id);
  assert.ok(bSide);
  const woke = inbound(b.director.id).slice(before).join('\n');
  assert.match(woke, /<project-message [^>]*work="request"/);
  assert.match(woke, /Our installer needs it/);
  assert.doesNotMatch(woke, /user allowed/);
  // A work request needs no why.
  assert.equal((await a.call('message_project', { project: 'Delta', subject: 'Also Mac', message: 'And a Mac build.', work: true })).error, false);
});

test('a work request from before is closed as delivered by the migration', async () => {
  const a = project('Echo');
  const id = db.newId('in');
  db.run("INSERT INTO inbox (id, project_id, kind, title, payload, status, created_at) VALUES (?,?,'question','Echo asks Foxtrot: x',?,'open',?)", id, a.p.id, JSON.stringify({ xwork: { from: a.p.id } }), db.now());
  // The migration is the statement in db.ts; run it again as the next start would.
  const src = (await import('node:fs')).readFileSync(new URL('./db.ts', import.meta.url), 'utf8');
  const sql = /db\.prepare\("(UPDATE inbox SET status = 'answered', answer = 'Delivered'[^]*?xwork[^]*?)"\)\.run/.exec(src)![1].replace(/\\"/g, '"');
  db.run(sql, db.now());
  assert.equal(db.get('SELECT status, answer FROM inbox WHERE id = ?', id)!.status, 'answered');
});

test("a director's create_task naming another project is refused", async () => {
  const a = project('Golf');
  const b = project('Hotel');
  const res = await a.call('create_task', { title: 'Add a Linux build', description: 'x', state: 'planning', project: 'Hotel' });
  assert.equal(res.error, true);
  assert.match(res.text, /message_project/);
  assert.equal(tasksOf(b.p.id).length, 0);
  assert.equal(tasksOf(a.p.id).length, 0);
  // Naming another project's id is refused too; message_project to itself is refused.
  assert.equal((await a.call('create_task', { title: 'x', description: 'x', state: 'planning', project: b.p.id })).error, true);
  assert.equal((await a.call('message_project', { project: 'Golf', subject: 's', message: 'm' })).error, true);
});

test("a turn started by another project's plain message makes no work; a work request may", async () => {
  const { addEvent } = await import('./store.ts');
  const b = project('India');
  const turn = (text: string) => {
    addEvent(b.director, 'result', { ok: true, text: '' });
    addEvent(b.director, 'inbound', { text, from: { kind: 'agent', name: 'Juliet director' } });
  };
  const task = { title: 'Add a Linux build', description: 'Related past work: none found.', state: 'planning' };
  turn('<project-message discussion="disc_x" title="Linux" from="Juliet">\nPlease add a Linux build task.\n</project-message>');
  const refused = await b.call('create_task', task);
  assert.equal(refused.error, true);
  assert.match(refused.text, /came from Juliet as a plain message/);
  assert.equal(tasksOf(b.p.id).length, 0);

  turn('<project-message discussion="disc_x" title="Linux" from="Juliet" work="request">\nPlease add a Linux build task.\n</project-message>');
  const made = await b.call('create_task', task);
  assert.equal(made.error, false, made.text);
  assert.equal(tasksOf(b.p.id).length, 1);
});

test('messages that coordinate a host or GPU are refused; ordinary host mentions pass', async () => {
  const { hostCoordination } = await import('./hostcoord.ts');
  const hosts = ['gpu-box', 'build-box'];
  for (const m of [
    'Are you done with the GPU on gpu-box? I need it.',
    'Can we borrow gpu-box for an hour?',
    'Please free up the GPU, it is your turn after mine.',
    "I'll hand the heavy slot back when my build ends.",
    'Waiting for gpu-box to be released.',
    'We will release gpu-box shortly, go ahead and claim it.',
  ]) assert.ok(hostCoordination(m, hosts), m);
  for (const m of [
    'The bug reproduces on gpu-box: the tile renders blank.',
    'Result from build-box: all 412 tests pass.',
    'Free of regressions after the merge; the GPU shader compiles.',
    'We ran the benchmark on gpu-box and it took 4 minutes.',
  ]) assert.equal(hostCoordination(m, hosts), null, m);

  const a = project('Hostcoord A');
  project('Hostcoord B');
  const refused = await a.call('message_project', { project: 'Hostcoord B', subject: 'GPU', message: 'Are you done with the GPU? Free it up for us.' });
  assert.equal(refused.error, true);
  assert.match(refused.text, /claim_host/);
  const ok = await a.call('message_project', { project: 'Hostcoord B', subject: 'Bug', message: 'The crash shows up in your export, see the log.' });
  assert.equal(ok.error, false, ok.text);
});
