import { SCRATCH } from './testenv.ts';
// Discussions start only from the user (task_6cdf8cd423): requests with no task go to holders shown under Needs you,
// cross-project and recipe threads stay out of the Discussions list, and discussions Helm made for requests before
// are archived with their requests still answerable. `node --test server/discussorigin.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const db = await import('./db.ts');
const { defaultStructure } = await import('./structure.ts');
const runtime = await import('./runtime.ts');
const tasks = await import('./tasks.ts');
const req = await import('./requests.ts');
const disc = await import('./discussions.ts');
const { insertRequest } = await import('./reqstate.ts');
const { addEvent } = await import('./store.ts');
const { helmTools, toolAccess } = await import('./tools.ts');

req.requestNotices.one = () => {};
req.requestNotices.many = () => {};

/**
 * Every place in the server that makes a discussion, and why it is user-started (or not a discussion at all: a
 * request holder or system thread). A new call site fails here until it is one of these.
 */
const ALLOWED: Record<string, { n: number; why: string }> = {
  'discussions.ts': { n: 1, why: 'createDiscussion itself' },
  'taskapi.ts': { n: 1, why: 'the user starts a discussion (New discussion)' },
  'tools.ts': { n: 1, why: "create_discussion: only in a turn started by the user's message (userTurn)" },
  'ideas.ts': { n: 1, why: 'the user taps Discuss on an Ideas frame' },
  'specdiscuss.ts': { n: 2, why: 'the user taps Discuss on a Spec entry or a task' },
  'specwork.ts': { n: 1, why: 'the user starts Spec work (Review, Revise, Create)' },
  'merge.ts': { n: 1, why: 'the user taps Consolidate tasks on the Work page' },
  'recipework.ts': { n: 1, why: "system thread 'recipe': lives with the Releases page, never listed" },
  'crossproject.ts': { n: 2, why: "system thread 'peer': From other projects, never listed" },
  'requests.ts': { n: 3, why: 'request holders (agent, Helm, old Inbox archive), never listed' },
  'spec.ts': { n: 1, why: 'old migration: Spec entries of kind discussion became discussions' },
};

test('only known, user-started paths create a discussion', () => {
  const dir = new URL('.', import.meta.url).pathname;
  const found: Record<string, number> = {};
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.ts') || f.endsWith('.test.ts') || f.endsWith('.check.ts')) continue;
    const src = readFileSync(join(dir, f), 'utf8');
    const n =
      (src.match(/\bcreateDiscussion\(\s*(?!projectId: string)/g) ?? []).length +
      (src.match(/createTask\([^;]*?kind: 'discussion'/g) ?? []).length +
      (src.match(/INSERT INTO tasks \([^)]*\bkind\b[^)]*\) VALUES \([^)]*'discussion'/g) ?? []).length;
    if (n) found[f] = n;
  }
  const expected = Object.fromEntries(Object.entries(ALLOWED).map(([f, a]) => [f, a.n]));
  assert.deepEqual(found, expected, 'A discussion is made somewhere new: only the user starts one. Requests with no task go to a holder (requests.ts homeFor).');
});

function setup() {
  const id = db.newId('pr');
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, 'origin', SCRATCH, 'Build', 'auto', JSON.stringify(defaultStructure()), db.now(), db.now());
  const project = db.get('SELECT * FROM projects WHERE id = ?', id)!;
  const director = runtime.rootAgent(project);
  db.run("UPDATE agents SET status = 'idle' WHERE id = ?", director.id);
  const listed = () => disc.listDiscussions(id, { state: 'all' }).map((d) => d.id);
  return { project, director, listed };
}

test('requests with no task land in holders under Needs you, never a new discussion', () => {
  const { project, director, listed } = setup();
  const before = listed();
  const update = req.createRequest({ projectId: project.id, agentId: null, kind: 'question', title: 'Update Helm', body: 'Ready.', payload: { act: { kind: 'update_helm' }, update_batch: 1 }, importance: 3, blocking: false });
  const disk = req.createRequest({ projectId: project.id, agentId: null, kind: 'action', title: 'Free disk space', body: 'Low.', importance: 4, blocking: false });
  const asked = req.createRequest({ projectId: project.id, agentId: director.id, kind: 'question', title: 'Which name?', body: 'A or B?', importance: 3, blocking: false });
  const team = req.createRequest({ projectId: project.id, agentId: director.id, kind: 'structure', title: 'Add a role', body: 'Tester.', importance: 3, blocking: false });
  assert.deepEqual(listed(), before, 'no discussion was made');
  assert.equal(update.home.id, disk.home.id, "Helm's requests share one holder");
  assert.equal(update.home.system_thread, 'helm');
  assert.equal(asked.home.id, team.home.id, "the director's go to its standing holder");
  assert.equal(asked.home.requests_agent_id, director.id);
  const holders = disc.requestHolders(project.id).map((h) => h.id).sort();
  assert.deepEqual(holders, [update.home.id, asked.home.id].sort(), 'both show under Needs you');
  assert.equal(disc.requestHolders(project.id).find((h) => h.id === update.home.id)!.holder.agent_name, 'Helm');
});

test("create_discussion only in a turn started by the user's message", async () => {
  const { project, director, listed } = setup();
  const s = defaultStructure();
  const tools = helmTools(director.id, { spawn: async () => 'no', send: async () => {}, close: async () => {}, markComplete: () => {} } as any, toolAccess(s, director.role_id, null));
  const call = async (input: Record<string, unknown>) => {
    const res: any = await tools.find((x: any) => x.name === 'create_discussion')!.handler(input, {});
    return { text: res.content[0].text as string, error: !!res.isError };
  };
  addEvent(director, 'inbound', { from: { kind: 'system', name: 'Helm' }, text: 'A report came in.' });
  const refused = await call({ title: 'Agents from other vendors', summary: 'Open.' });
  assert.ok(refused.error, refused.text);
  assert.match(refused.text, /starts only from the user/);
  assert.equal(listed().length, 0);
  addEvent(director, 'result', {});
  addEvent(director, 'inbound', { from: { kind: 'user', name: 'You' }, text: 'Can we run agents from other vendors?' });
  const made = await call({ title: 'Agents from other vendors', summary: 'Open.' });
  assert.ok(!made.error, made.text);
  assert.equal(listed().length, 1);
  void project;
});

test('existing system-made discussions are archived; their open requests move to Needs you and stay answerable', () => {
  const { project, director, listed } = setup();
  const t0 = db.now();
  // As homeFor used to: a discussion titled from the request, made with it.
  const old = tasks.createTask(project.id, { title: 'Update Helm', state: 'open', origin: 'director', kind: 'discussion' }, { author: 'system', name: 'Helm' });
  const rid = insertRequest({ projectId: project.id, agentId: null, kind: 'question', title: 'Update Helm', body: 'Ready.', options: [], payload: {}, importance: 3, blocking: false, taskId: old.id, status: 'open' });
  const asked = tasks.createTask(project.id, { title: 'Which name?', state: 'open', origin: 'director', kind: 'discussion' }, { author: 'director', name: director.name });
  const aid = insertRequest({ projectId: project.id, agentId: director.id, kind: 'question', title: 'Which name?', body: 'A or B?', options: [], payload: {}, importance: 3, blocking: false, taskId: asked.id, status: 'open' });
  // The user's own discussion, with a request filed in it later: kept.
  const mine = disc.createDiscussion(project.id, { title: 'Pricing', origin: 'user' }, { author: 'user', name: 'You' });
  db.run('UPDATE tasks SET created_at = ? WHERE id = ?', t0 - 60_000, mine.id);
  insertRequest({ projectId: project.id, agentId: director.id, kind: 'question', title: 'Pricing', body: 'Monthly?', options: [], payload: {}, importance: 3, blocking: false, taskId: mine.id, status: 'open' });
  // A cross-project thread and a recipe thread from before.
  const peer = tasks.createTask(project.id, { title: 'Shared hosts', state: 'open', origin: 'director', kind: 'discussion' }, { author: 'system', name: 'Helm' });
  db.run('INSERT INTO project_threads (task_id, project_id, peer_project_id, started_here, created_at) VALUES (?,?,?,0,?)', peer.id, project.id, project.id, t0);
  const recipe = disc.createDiscussion(project.id, { title: 'Release recipe', origin: 'director' }, { author: 'system', name: 'Helm' });
  db.run('INSERT INTO recipe_threads (project_id, discussion_id) VALUES (?, ?)', project.id, recipe.id);

  assert.equal(req.archiveSystemDiscussions(), 2);
  assert.equal(req.archiveSystemDiscussions(), 0, 'idempotent');
  assert.equal(tasks.getTask(old.id)!.state, 'archived');
  assert.equal(tasks.getTask(asked.id)!.state, 'archived');
  assert.deepEqual(listed().sort(), [old.id, asked.id, mine.id].sort(), 'only archived ones and the user’s own; no peer or recipe thread');
  assert.deepEqual(disc.listDiscussions(project.id).map((d) => d.id), [mine.id]);
  const moved = db.get('SELECT * FROM inbox WHERE id = ?', rid)!;
  assert.equal(moved.status, 'open');
  assert.equal(tasks.getTask(moved.task_id)!.system_thread, 'helm');
  assert.equal(tasks.getTask(db.get('SELECT task_id FROM inbox WHERE id = ?', aid)!.task_id)!.requests_agent_id, director.id);
  assert.deepEqual(disc.peerThreads(project.id).map((d) => d.id), [peer.id]);
  assert.equal(tasks.getTask(recipe.id)!.system_thread, 'recipe');
});
