import { SCRATCH } from './testenv.ts';
// Task discoveries (discoveries.ts): the note_discovery tool, the task API's merged list, find, and complete_task's ask.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const db = await import('./db.ts');
const { defaultStructure } = await import('./structure.ts');
const runtime = await import('./runtime.ts');
const tasks = await import('./tasks.ts');
const kn = await import('./knowledge.ts');
const disc = await import('./discoveries.ts');
const { addJournal } = await import('./store.ts');
const { findInProject, setRankedSearchOn } = await import('./search.ts');
const { helmTools, toolAccess } = await import('./tools.ts');
const { TOOL_CATEGORIES } = await import('./projectmode.ts');

const USER = tasks.USER;

function setup() {
  const id = db.newId('pr');
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, 'disc', SCRATCH, 'Build', 'auto', JSON.stringify(defaultStructure()), db.now(), db.now());
  const project = db.get('SELECT * FROM projects WHERE id = ?', id)!;
  const director = runtime.rootAgent(project);
  const structure = defaultStructure();
  const role = structure.roles.find((r) => r.id !== structure.root && !r.canSpawn.length)!;
  const builder = runtime.createAgent(project, director, role, 'Builder A', 'Build it.');
  const task = tasks.createTask(id, { title: 'Sync engine', state: 'active', origin: 'director', description: 'x', driver_agent_id: builder.id } as any, USER);
  db.run('UPDATE agents SET task_id = ? WHERE id = ?', task.id, builder.id);
  return { project, director, builder: db.get('SELECT * FROM agents WHERE id = ?', builder.id)!, task, role };
}

const rt = { spawn: async () => 'no', send: async () => {}, close: async () => {}, markComplete: () => {} };
function toolsFor(agent: any) {
  const project = db.get('SELECT * FROM projects WHERE id = ?', agent.project_id)!;
  const list = helmTools(agent.id, rt as any, toolAccess(JSON.parse(project.structure), agent.role_id, agent.parent_id));
  return async (name: string, input: Record<string, unknown>) => {
    const t = list.find((x: any) => x.name === name);
    if (!t) return { text: 'missing', error: true };
    const res: any = await t.handler(input, {});
    return { text: res.content[0].text as string, error: !!res.isError };
  };
}

test('note_discovery records findings and dead ends on the task, with a category', async () => {
  assert.equal(TOOL_CATEGORIES.note_discovery, 'record');
  const { builder, task } = setup();
  const call = toolsFor(builder);
  const r1 = await call('note_discovery', { kind: 'finding', text: 'The kestrel queue retries on 409 only.', link: 'server/queue.ts' });
  assert.ok(!r1.error, r1.text);
  assert.match(r1.text, new RegExp(`\\[\\[${task.id}\\]\\]`));
  const r2 = await call('note_discovery', { kind: 'dead_end', text: `Batching writes did not help: ${'slow. '.repeat(80)}` });
  assert.ok(!r2.error);
  assert.match(r2.text, /was cut/);
  const rows = db.all('SELECT * FROM task_discoveries WHERE task_id = ? ORDER BY id', task.id);
  assert.deepEqual(rows.map((r) => r.kind), ['finding', 'dead_end']);
  assert.equal(rows[0].link, 'server/queue.ts');
  assert.ok(rows[1].text.length <= disc.DISCOVERY_MAX);
});

test('the task API merges discoveries, its agents\' knowledge notes and its decisions, newest first', async () => {
  const { project, builder, task } = setup();
  const t0 = db.now();
  disc.addDiscovery(task.id, builder.id, 'finding', 'Found the cause');
  db.run('UPDATE task_discoveries SET created_at = ? WHERE task_id = ?', t0 - 3000, task.id);
  addJournal(project.id, builder.id, 'decision', 'Use a lease, not a lock', '', task.id);
  addJournal(project.id, builder.id, 'status', 'Halfway', '', task.id);
  db.run('UPDATE journal SET ts = ? WHERE task_id = ?', t0 - 2000, task.id);
  const w = kn.writeNote(project.id, { name: builder.name, agentId: builder.id }, { topic: 'Pitfalls', title: 'Leases expire silently', text: 'Renew them.', paths: [] }, { agent: true });
  assert.ok(!('error' in w), JSON.stringify(w));
  disc.addDiscovery(task.id, builder.id, 'dead_end', 'Polling was too slow');
  // Another task's discovery stays there.
  const other = tasks.createTask(project.id, { title: 'Other', state: 'active', origin: 'director' } as any, USER);
  disc.addDiscovery(other.id, null, 'finding', 'Unrelated');

  const d = tasks.taskDetail(task.id)!;
  assert.deepEqual(d.discoveries.map((x) => x.kind).sort(), ['dead_end', 'decision', 'finding', 'knowledge']);
  assert.equal(d.discoveries.at(-1)!.text, 'Found the cause', 'oldest last');
  assert.equal(d.discoveries.find((x) => x.kind === 'knowledge')!.text, 'Leases expire silently');
  assert.equal(d.discoveries.find((x) => x.kind === 'decision')!.name, 'Builder A');
  assert.ok(!d.discoveries.some((x) => x.text === 'Halfway'), 'status entries are not discoveries');
  assert.deepEqual(tasks.taskDetail(other.id)!.discoveries.map((x) => x.text), ['Unrelated']);
});

test('find reaches a task by its discoveries, ranked and by words', async () => {
  const { project, task } = setup();
  disc.addDiscovery(task.id, null, 'dead_end', 'Quokkaplex handshake never completes on IPv6');
  for (const ranked of [false, true]) {
    setRankedSearchOn(() => ranked);
    if (ranked) {
      const { buildStep } = await import('./searchindex.ts');
      while (buildStep()) {}
    }
    const hits = findInProject(project.id, 'quokkaplex handshake');
    assert.ok(hits.some((h) => h.kind === 'task' && h.id === task.id), `${ranked ? 'ranked' : 'words'}: ${JSON.stringify(hits)}`);
  }
});

test('complete_task asks for a discovery or nothing_learned; a discovery is enough', async () => {
  const { project, director, role, builder } = setup();
  const calls = (agent: any) => {
    for (let i = 0; i < kn.NUDGE_TOOL_CALLS; i++) db.run("INSERT INTO events (project_id, agent_id, ts, kind, data) VALUES (?,?,?,'tool',?)", project.id, agent.id, db.now(), JSON.stringify({ name: 'Bash' }));
  };
  const done = (r: { text: string }) => /^Marked complete/.test(r.text);
  calls(builder);
  const first = await toolsFor(builder)('complete_task', { summary: 'done' });
  assert.equal(first.text, kn.NUDGE_TEXT);
  assert.match(first.text, /note_discovery/);
  assert.match(first.text, /nothing_learned/);

  const b2 = runtime.createAgent(project, director, role, 'Builder B', 'x');
  calls(b2);
  const own = tasks.createTask(project.id, { title: 'Second', state: 'active', origin: 'director', driver_agent_id: b2.id } as any, USER);
  db.run('UPDATE agents SET task_id = ? WHERE id = ?', own.id, b2.id);
  const call = toolsFor(db.get('SELECT * FROM agents WHERE id = ?', b2.id));
  assert.ok(!(await call('note_discovery', { kind: 'finding', text: 'Something learned.' })).error);
  assert.ok(done(await call('complete_task', { summary: 'done' })));

  const b3 = runtime.createAgent(project, director, role, 'Builder C', 'x');
  calls(b3);
  assert.ok(done(await toolsFor(b3)('complete_task', { summary: 'done', nothing_learned: true })));
});
