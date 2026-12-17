import { SCRATCH } from './testenv.ts';
// The one-time director_context migration: 500k and "model" go back to the 250k default, once; other settings stay.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const db = await import('./db.ts');
const { getChoice, setSetting } = await import('./settings.ts');

function project(name: string) {
  const id = db.newId('pr');
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, name, SCRATCH, 'Build', 'auto', '{}', db.now(), db.now());
  return id;
}

test('director context above 250k returns to the default once; later choices and other settings are kept', () => {
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map(project);
  for (const [p, v] of [[a, '500000'], [b, 'model'], [c, '150000']] as const) db.run('INSERT INTO project_settings (project_id, key, value, updated_at) VALUES (?,?,?,?)', p, 'director_context', v, db.now());
  db.run('INSERT INTO project_settings (project_id, key, value, updated_at) VALUES (?,?,?,?)', a, 'builder_context', 'model', db.now());
  db.run("DELETE FROM one_time_migrations WHERE key = 'director_context_250k'");
  db.migrateDirectorContext250k();
  assert.equal(getChoice(a, 'director_context'), '250000');
  assert.equal(getChoice(b, 'director_context'), '250000');
  assert.equal(getChoice(c, 'director_context'), '150000');
  assert.equal(getChoice(d, 'director_context'), '250000');
  assert.equal(getChoice(a, 'builder_context'), 'model');
  assert.equal(db.all("SELECT 1 FROM journal WHERE title = 'Director context set to 250k, as the user chose'").length, 2);
  setSetting(a, 'director_context', '500000');
  db.migrateDirectorContext250k();
  assert.equal(getChoice(a, 'director_context'), '500000');
  assert.equal(db.all("SELECT 1 FROM journal WHERE title = 'Director context set to 250k, as the user chose'").length, 2);
});
