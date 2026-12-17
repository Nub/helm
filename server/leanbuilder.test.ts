import { SCRATCH } from './testenv.ts';
// The lean system prompt of a fresh builder at Skilled or Deep; Routine and Light keep the full one (builderprompt.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';

const db = await import('./db.ts');
const { defaultStructure, buildSystemPrompt } = await import('./structure.ts');
const runtime = await import('./runtime.ts');
const { createTask } = await import('./tasks.ts');
const { LEAN_CUTS, READING_LINE, USER_TARGET_LINE } = await import('./builderprompt.ts');

const words = (s: string) => s.split(/\s+/).filter(Boolean).length;

test('a fresh builder at Skilled gets the lean prompt, at Routine the full one', () => {
  const id = db.newId('pr');
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, 'lean', SCRATCH, 'Build', 'auto', JSON.stringify(defaultStructure()), db.now(), db.now());
  const project = db.get('SELECT * FROM projects WHERE id = ?', id)!;
  const director = runtime.rootAgent(project);
  const structure = defaultStructure();
  const role = structure.roles.find((r) => r.id === 'builder')!;
  const worker = runtime.createAgent(project, director, role, 'Builder A', 'Build it.');
  db.run('UPDATE agents SET per_task = 1 WHERE id = ?', worker.id);
  const t = createTask(project.id, { title: 'T', description: '', state: 'active', origin: 'user' }, { author: 'user', name: 'You' } as any);
  const prompt = (tier: string) => {
    db.run('UPDATE tasks SET tier = ? WHERE id = ?', tier, t.id);
    db.run('UPDATE agents SET task_id = ? WHERE id = ?', t.id, worker.id);
    return buildSystemPrompt(project, structure, role, db.get('SELECT * FROM agents WHERE id = ?', worker.id)!, db.get('SELECT * FROM agents WHERE id = ?', director.id)!);
  };
  const lean = prompt('skilled');
  const full = prompt('routine');
  assert.ok(words(lean) < 900, `lean prompt is ${words(lean)} words`);
  assert.ok(words(full) > 3 * words(lean), `full ${words(full)} vs lean ${words(lean)} words`);
  for (const must of ['note_discovery', 'complete_task', 'claim_host', '<helm-meter>', 'fresh_context', 'ask_manager', '[[id]]', '12-hour', 'worktree']) assert.ok(lean.includes(must), must);
  for (const gone of ['# Disk space', '# Long commands', 'Show, don\'t tell', '# Dashboards', '# Keep it short', 'Sites.']) assert.ok(!lean.includes(gone), gone);
  assert.ok(full.includes('# Disk space'));
  assert.ok(prompt('deep').includes('The loop:'));
  assert.ok(lean.includes(USER_TARGET_LINE) && full.includes(USER_TARGET_LINE));
  // Grep, then read ranges: in both prompts, and never a limit on what a builder may read.
  assert.ok(lean.includes(READING_LINE) && full.includes(READING_LINE));
  assert.match(READING_LINE, /grep.*then read that range.*whole file only when you will edit it throughout/);
  assert.match(READING_LINE, /Read whatever the task needs/);
  assert.ok(LEAN_CUTS.length > 5);
});
