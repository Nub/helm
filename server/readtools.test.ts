import { SCRATCH } from './testenv.ts';
// read_thread (readtools.ts): a builder reads its own task's thread and any task its brief names; nothing else.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const db = await import('./db.ts');
const structure = await import('./structure.ts');
const runtime = await import('./runtime.ts');
const tasks = await import('./tasks.ts');
const { helmTools, toolAccess } = await import('./tools.ts');

const USER = { author: 'user' as const, name: 'You' };

test('a builder reads the thread of a task its brief names, not of an unnamed one', async () => {
  const id = db.newId('pr');
  const s = structure.defaultStructure();
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, 'rt', SCRATCH, 'Build', 'auto', JSON.stringify(s), db.now(), db.now());
  const project = db.get('SELECT * FROM projects WHERE id = ?', id)!;
  const director = runtime.rootAgent(project);
  const builder = runtime.createAgent(project, director, s.roles.find((r) => r.id === 'builder')!, 'Builder', 'Work.');
  const mk = (title: string, description = 'x') => tasks.createTask(id, { title, state: 'active', origin: 'director', description } as any, USER);
  const named = mk('Named');
  const other = mk('Other');
  const mine = mk('Mine', `See [[${named.id}]] for background.`);
  db.run('UPDATE agents SET task_id = ? WHERE id = ?', mine.id, builder.id);
  const rt = { spawn: async () => 'no', send: async () => {}, close: async () => {}, markComplete: () => {} } as any;
  const tools = helmTools(builder.id, rt, toolAccess(s, 'builder', director.role_id));
  const read = async (task: string) => {
    const r: any = await tools.find((x: any) => x.name === 'read_thread')!.handler({ task }, {});
    return { text: r.content[0].text as string, error: !!r.isError };
  };
  assert.equal((await read(mine.id)).error, false);
  assert.equal((await read(named.id)).error, false);
  const no = await read(other.id);
  assert.equal(no.error, true);
  assert.match(no.text, /not named/);
});
