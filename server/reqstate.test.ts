import { SCRATCH } from './testenv.ts';
// The request lifecycle (reqstate.ts): one writer, a transition table, and the three bugs reported from live data.
// `node --test server/reqstate.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const db = await import('./db.ts');
const { defaultStructure } = await import('./structure.ts');
const runtime = await import('./runtime.ts');
const tasks = await import('./tasks.ts');
const rs = await import('./reqstate.ts');
const { createRequest, withdrawRequest, openAsksNote, fileNeeds, needingResponse, needsView, releaseHeld } = await import('./requests.ts');
const { answerInbox } = await import('./answers.ts');
const map = await import('./map.ts');

const USER = { author: 'user' as const, name: 'You' };
db.freezeClock();

function setup(state = 'active') {
  const id = db.newId('pr');
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, 'req', SCRATCH, 'Build', 'auto', JSON.stringify(defaultStructure()), db.now(), db.now());
  const project = db.get('SELECT * FROM projects WHERE id = ?', id)!;
  const director = runtime.rootAgent(project);
  const t = tasks.createTask(id, { title: 'Wizard tower-defense demo', state, origin: 'director' }, USER);
  return { project, director, task: tasks.getTask(t.id)! };
}
const row = (id: string) => db.get('SELECT * FROM inbox WHERE id = ?', id)!;
const ask = (p: any, agentId: string | null, t: any, payload: Record<string, unknown> = {}, title = 'Demo engine: Three.js or Bevy on the web?') =>
  createRequest({ projectId: p.id, agentId, kind: 'question', title, body: 'Which engine?', options: [{ label: 'Bevy on the web' }, { label: 'Three.js' }], payload, importance: 3, blocking: true, task: t }).id;
const needsYou = (projectId: string) => needingResponse((t) => ({ ...t, ...needsView(t.id) }), projectId).count;

// ---------- one writer ----------

test('only reqstate.ts writes request rows (db.ts: the schema and its migrations)', () => {
  const dir = new URL('.', import.meta.url).pathname;
  const WRITE = /\b(INSERT\s+(OR\s+\w+\s+)?INTO|REPLACE\s+INTO|UPDATE|DELETE\s+FROM)\s+inbox\b/i;
  const offenders: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) {
        if (e.name !== 'checks' && e.name !== 'node_modules') walk(p);
        continue;
      }
      if (!e.name.endsWith('.ts') || e.name.endsWith('.test.ts') || ['reqstate.ts', 'db.ts', 'testenv.ts'].includes(e.name)) continue;
      readFileSync(p, 'utf8').split('\n').forEach((l, i) => WRITE.test(l) && offenders.push(`${p.slice(dir.length)}:${i + 1}: ${l.trim().slice(0, 120)}`));
    }
  };
  walk(dir);
  assert.deepEqual(offenders, [], 'write request rows through server/reqstate.ts');
});

test('the transition table: held only opens; a shown request only ends; an ended one never moves (an agent error reopens)', () => {
  assert.equal(rs.canMove('held', 'open'), true);
  assert.equal(rs.canMove('held', 'answered'), false);
  assert.equal(rs.canMove('open', 'answered'), true);
  assert.equal(rs.canMove('open', 'held'), false);
  assert.equal(rs.canMove('director', 'open'), true);
  for (const f of rs.FINAL) for (const to of ['open', 'answered', 'dismissed', 'withdrawn'] as const) assert.equal(rs.canMove(f, to), false, `${f} → ${to}`);
  assert.equal(rs.canMove('dismissed', 'open', 'agent_error'), true);

  const { project, task } = setup();
  const id = ask(project, null, task);
  assert.equal(rs.moveRequest(id, 'answered', { answer: 'Bevy on the web' }), true);
  assert.equal(rs.moveRequest(id, 'withdrawn', { answer: 'late' }), false, 'first settlement wins');
  assert.equal(rs.moveRequest(id, 'open'), false);
  assert.equal(row(id).status, 'answered');
  assert.equal(row(id).answer, 'Bevy on the web');
});

test('held until the turn ends, then shown once; a held one withdrawn is never shown', () => {
  const { project, director, task } = setup();
  db.run("UPDATE agents SET status = 'working' WHERE id = ?", director.id);
  const a = ask(project, director.id, task);
  const b = ask(project, director.id, task, {}, 'Second question?');
  assert.equal(row(a).status, 'held');
  assert.equal(needsYou(project.id), 0, 'not shown mid-turn');
  assert.equal(withdrawRequest(b, 'Not needed'), null);
  assert.equal(db.get('SELECT id FROM inbox WHERE id = ?', b), undefined);
  assert.deepEqual(releaseHeld(director.id), [a]);
  assert.equal(row(a).status, 'open');
  assert.equal(needsYou(project.id), 1);
  assert.deepEqual(releaseHeld(director.id), [], 'once');
});

// ---------- bug: an answer that leaves the request open ----------

// Live: in_74d95807f8 (animatey). The director asked "Demo engine: Three.js or Bevy on the web?" and showed the options
// in its reply; the user answered in the conversation ("Ahh yes web bevy then"), the director acted on it, and the
// request stayed open under Needs response until the user answered it again on the card.
test('an answer given in the conversation settles the request it answers', async () => {
  const { project, director, task } = setup('planning');
  const id = ask(project, director.id, task);
  assert.equal(row(id).status, 'open');
  const note = openAsksNote(director.id, { kind: 'user' }, 'Ahh yes web bevy then');
  assert.match(note, new RegExp(id));
  assert.match(note, /withdraw_request/);
  assert.equal(openAsksNote(director.id, { kind: 'user' }, '<user-answer request="x">Bevy</user-answer>'), '', 'not for the answer itself');
  assert.equal(openAsksNote(director.id, { kind: 'agent' }, 'hi'), '', 'only the user');

  assert.equal(withdrawRequest(id, 'You chose Bevy on the web in the conversation.', 'web bevy then'), null);
  assert.equal(row(id).status, 'answered');
  assert.match(row(id).answer, /web bevy then/);
  assert.equal(needsYou(project.id), 0);
  assert.equal(openAsksNote(director.id, { kind: 'user' }, 'next'), '');
  // The card answered later is told it is settled, not recorded twice.
  assert.match((await answerInbox(id, { choice: 'Bevy on the web' }))!, /Already answered/);
});

// Live: in_f085e20077, in_faf1956753, in_448136a9e8 (animatey). "Approve …" requests stayed open after the user
// approved the task with the task's own button, until they dismissed each by hand.
test('approving the task on the task settles its Approve request; approving on the card answers it once', async () => {
  const { project, task } = setup('planning');
  const id = ask(project, null, task, { act: { kind: 'approve_task', target: task.id } }, 'Approve the web port first');
  tasks.setTaskState(task, 'scheduled', USER);
  assert.equal(row(id).status, 'answered');
  assert.equal(row(id).answer, 'Approved on the task');
  assert.equal(needsYou(project.id), 0);

  // Moved by the director: withdrawn, with why.
  const two = setup('planning');
  const id2 = ask(two.project, null, two.task, { act: { kind: 'approve_task', target: two.task.id } }, 'Approve it?');
  tasks.setTaskState(two.task, 'scheduled', { author: 'director', name: 'Director' });
  assert.equal(row(id2).status, 'withdrawn');
  assert.match(row(id2).answer, /already approved/);

  // The card's own Approve: the state change does not pre-empt the answer.
  const three = setup('planning');
  const id3 = ask(three.project, null, three.task, { act: { kind: 'approve_task', target: three.task.id } }, 'Approve this plan?');
  const res3 = await answerInbox(id3, { perform: true });
  assert.equal(res3, null, JSON.stringify(row(id3)));
  assert.equal(row(id3).status, 'answered');
  assert.notEqual(tasks.getTask(three.task.id)!.state, 'planning');
  assert.equal(row(id3).answer, 'Approve — Approved');

  // A dropped task's open questions end with it.
  const four = setup('active');
  const id4 = ask(four.project, null, four.task);
  tasks.setTaskState(four.task, 'dropped', USER);
  assert.equal(row(id4).status, 'withdrawn');
});

// ---------- bug: "waiting on you" with no request ----------

// Live: tasks kept needs_from_user (shown as "Needs from you … (no request open)", the map's "waiting on you" and the
// timeline's ask) after the request carrying it ended by a path that did not clear it (an agent closed, Spec cards).
test('"waiting on you" is derived from open requests: an ended request takes the need with it, whatever ended it', () => {
  const { project, director, task } = setup('active');
  fileNeeds(task, director.id, 'Which engine should the demo use?');
  const rid = tasks.getTask(task.id)!.needs_request_id;
  assert.ok(rid);
  const view = () => tasks.taskView(tasks.getTask(task.id)!);
  const tile = () => map.mapView(project.id).tiles.find((x: any) => x.id === task.id)!;
  assert.equal(view().needs_from_user, 'Which engine should the demo use?');
  assert.equal(tile().now, 'waiting on you');

  // Ended outside the lifecycle (rows from before it): the stored need is ignored at once.
  db.run("UPDATE tasks SET needs_request_id = ? WHERE id = ?", rid, task.id);
  db.run(`UPDATE ${'inbox'} SET status = 'dismissed' WHERE id = ?`, rid);
  assert.equal(view().needs_from_user, null);
  assert.equal(view().needs_response, 0);
  assert.notEqual(tile().now, 'waiting on you');

  // Ended through the lifecycle (an agent closed): the stored need is cleared too.
  const t2 = tasks.createTask(project.id, { title: 'Second', state: 'active', origin: 'director' }, USER);
  fileNeeds(tasks.getTask(t2.id)!, director.id, 'Add the key to the vault.');
  const r2 = tasks.getTask(t2.id)!.needs_request_id;
  rs.moveRequests(rs.pendingOf({ agentId: director.id }), 'dismissed', { answer: 'Agent closed' });
  assert.equal(row(r2).status, 'dismissed');
  assert.equal(tasks.getTask(t2.id)!.needs_from_user, null);
});
