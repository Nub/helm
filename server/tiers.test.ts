import { SCRATCH } from './testenv.ts';
// A director's tier deep is a proposal: the task keeps its tier and one request asks the user; Approve sets Deep;
// a tier the user sets themselves needs none. `node --test server/tiers.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const db = await import('./db.ts');
const structure = await import('./structure.ts');
const runtime = await import('./runtime.ts');
const tasks = await import('./tasks.ts');
const rules = await import('./workrules.ts');
const { performAction } = await import('./reqactions.ts');
const { helmTools, toolAccess } = await import('./tools.ts');
const USER = { author: 'user' as const, name: 'You' };

function setup() {
  const id = db.newId('pr');
  const s = structure.defaultStructure();
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, 'tp', SCRATCH, 'Build', 'auto', JSON.stringify(s), db.now(), db.now());
  const project = db.get('SELECT * FROM projects WHERE id = ?', id)!;
  const director = runtime.rootAgent(project);
  const tools = helmTools(director.id, { spawn: async () => 'no', send: async () => {}, close: async () => {}, markComplete: () => {} } as any, toolAccess(s, director.role_id, null));
  const call = async (name: string, input: Record<string, unknown>) => {
    const res: any = await tools.find((x: any) => x.name === name)!.handler(input, {});
    return { text: res.content[0].text as string, error: !!res.isError };
  };
  return { project, call };
}
const asks = (taskId: string) => db.all("SELECT * FROM inbox WHERE task_id = ? AND title LIKE 'Run this on Deep%'", taskId);

test('a director setting tier deep leaves the tier and files one approval request', async () => {
  const { project, call } = setup();
  const t = tasks.createTask(project.id, { title: 'Design it', state: 'planning', origin: 'user' }, USER);
  const input = { task: t.id, tier: 'deep', deep_reason: 'system_design', tier_reason: 'touches every runner path' };
  const res = await call('update_task', input);
  assert.equal(res.error, false, res.text);
  assert.notEqual(tasks.getTask(t.id)!.tier, 'deep');
  assert.equal(asks(t.id).length, 1);
  assert.equal(JSON.parse(asks(t.id)[0].payload).act.kind, 'deep_tier');
  // Asking again does not file a second one.
  await call('update_task', input);
  assert.equal(asks(t.id).length, 1);
});

test("the user's Approve sets Deep", async () => {
  const { project, call } = setup();
  const t = tasks.createTask(project.id, { title: 'Prove it', state: 'planning', origin: 'user' }, USER);
  await call('update_task', { task: t.id, tier: 'deep', deep_reason: 'costly_analysis', tier_reason: 'wrong is very costly' });
  const act = JSON.parse(asks(t.id)[0].payload).act;
  const res = await performAction(act);
  assert.ok('done' in res, JSON.stringify(res));
  assert.equal(tasks.getTask(t.id)!.tier, 'deep');
});

test('a tier the user set themselves needs no request', () => {
  const { project } = setup();
  const t = tasks.createTask(project.id, { title: 'Mine', state: 'planning', origin: 'user' }, USER);
  assert.equal(rules.userTier(t, 'deep'), null);
  assert.equal(tasks.getTask(t.id)!.tier, 'deep');
  assert.equal(asks(t.id).length, 0);
});
