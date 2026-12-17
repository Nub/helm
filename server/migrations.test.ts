import './testenv.ts';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

// The runner and the web service start together on one database: a raw ALTER TABLE ADD COLUMN can lose the race
// ("duplicate column name"). db.ts addColumn tolerates it, so nothing else may run ADD COLUMN itself.
test('only db.ts runs ADD COLUMN directly', () => {
  const dir = new URL('.', import.meta.url);
  const offenders = readdirSync(dir)
    .filter((f) => f.endsWith('.ts') && f !== 'db.ts' && !f.endsWith('.test.ts'))
    .filter((f) => /ADD COLUMN/i.test(readFileSync(new URL(f, dir), 'utf8')));
  assert.deepEqual(offenders, []);
});
