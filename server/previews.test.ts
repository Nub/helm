import { SCRATCH } from './testenv.ts';
// Preview recipes and the near-duplicate warning (server/previews.ts, store.ts addPreview). `node --test server/previews.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const db = await import('./db.ts');
const structure = await import('./structure.ts');
const tasks = await import('./tasks.ts');
const store = await import('./store.ts');
const { similarTitles, keyFor } = await import('./previews.ts');

const USER = { author: 'user' as const, name: 'You' };

function setup() {
  const pid = db.newId('pr');
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', pid, 'pv', SCRATCH, 'Build', 'auto', JSON.stringify(structure.defaultStructure()), db.now(), db.now());
  const project = db.get('SELECT * FROM projects WHERE id = ?', pid)!;
  const t = tasks.createTask(pid, { title: 'Menu', state: 'active', origin: 'user' }, USER);
  const post = (input: Record<string, unknown>) => {
    const r = store.addPreview(project, null, { content: 'x', task_id: t.id, ...input } as any);
    assert.ok(!('error' in r), JSON.stringify(r));
    return r as { id: string; version?: number; note?: string; recipe?: any };
  };
  return { t, post };
}

test('a recipe is stored with each version; its commit is the version\'s; a version without one keeps the earlier recipe', () => {
  const { post } = setup();
  const recipe = { command: 'node shoot.mjs --routes "#/p/x"', route: '#/p/x', device: 'phone', commit: 'abc1234', extra: 'dropped' };
  const a = post({ title: 'Menu', key: 'menu', recipe });
  const row = db.get('SELECT recipe, commit_sha FROM previews WHERE id = ?', a.id)!;
  assert.deepEqual(JSON.parse(String(row.recipe)), { command: recipe.command, route: '#/p/x', device: 'phone', commit: 'abc1234' });
  assert.equal(row.commit_sha, 'abc1234');
  const b = post({ title: 'Menu', key: 'menu', content: 'two' });
  assert.equal(b.version, 2);
  assert.equal(b.recipe?.command, recipe.command, 'kept from version 1');
  const c = post({ title: 'Menu', key: 'menu', recipe: { command: 'other', device: 'desktop' } });
  const v = store.previewVersions(a.id)!;
  assert.deepEqual(v.map((x) => x.recipe?.command), [recipe.command, recipe.command, 'other']);
  assert.equal(v[2].recipe.device, 'desktop');
  assert.equal(c.version, 3);
  // Empty recipes are none.
  const d = post({ title: 'Other', recipe: { command: '  ' } });
  assert.equal(db.get('SELECT recipe FROM previews WHERE id = ?', d.id)!.recipe, null);
});

test('similar titles: shot words, numbers and punctuation do not count; another view does', () => {
  assert.ok(similarTitles('Menu screen before', 'Menu screen, after'));
  assert.ok(similarTitles('Menu screen v2', 'menu screen (v3)'));
  assert.ok(similarTitles('Task page filmstrip phone', 'Task page filmstrip on phone'));
  assert.ok(!similarTitles('Menu screen', 'Settings screen'));
  assert.ok(!similarTitles('Load time', ' load time '), 'the same title is a version already');
  assert.equal(keyFor('Menu screen (390 px)'), 'menu-screen-390-px');
});

test('a keyless near-duplicate title warns with a key, and that key then makes a version of the first', () => {
  const { post, t } = setup();
  const a = post({ title: 'Menu screen before' });
  const b = post({ title: 'Menu screen after' });
  assert.notEqual(b.id, a.id);
  assert.match(b.note ?? '', /key "menu-screen-before"/);
  assert.match(b.note ?? '', new RegExp(`\\[\\[${a.id}\\]\\]`));
  const c = post({ title: 'Menu screen, final', key: 'menu-screen-before' });
  assert.equal(c.id, a.id);
  assert.equal(c.version, 2);
  // An unrelated title, a keyed post or a pinned option is not warned about.
  assert.equal(post({ title: 'Settings' }).note, undefined);
  assert.equal(post({ title: 'Menu screen again', key: 'other' }).note, undefined);
  assert.equal(post({ title: 'Menu screen option', fresh: true }).note, undefined);
  void t;
});
