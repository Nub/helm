import { SCRATCH } from './testenv.ts';
// "Start here" in a builder's brief (starthere.ts): the files a task touches and names, the files its related past
// work changed, and the line ranges of the functions it names. `node --test server/starthere.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const db = await import('./db.ts');
const structure = await import('./structure.ts');
const tasks = await import('./tasks.ts');
const fw = await import('./freshworker.ts');
const { namedIdents, namedPaths } = await import('./starthere.ts');
const { setTouches } = await import('./subagents.ts');
const { requestSearchRebuild, buildSearchIndexNow } = await import('./searchindex.ts');

const USER = { author: 'user' as const, name: 'You' };

test('names: code-looking identifiers and paths with a folder, not plain words', () => {
  assert.deepEqual(namedIdents('Call `flushSchema` and `head`, `events`, `MAX_ROWS`, `run()`; writeBatch too.').sort(), ['MAX_ROWS', 'flushSchema', 'run', 'writeBatch'].sort());
  assert.deepEqual(namedPaths('In export/parquet.ts:40 and `lib/a.rs`, not https://x.org/a.ts or plain.ts.'), ['export/parquet.ts', 'lib/a.rs']);
});

test('a composed brief starts the builder at its files, related past work\'s files and the functions it names', () => {
  const root = join(SCRATCH, 'starthere-repo');
  mkdirSync(join(root, 'export'), { recursive: true });
  const g = (...a: string[]) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  execFileSync('git', ['init', '-q', root]);
  writeFileSync(join(root, 'export/parquet.ts'), ['import x from "./x.ts";', '', '/** Writes one batch. */', 'export function writeBatch(rows: number[]) {', '  return rows.length;', '}', '', 'export const MAX_ROWS = 500;', ''].join('\n'));
  writeFileSync(join(root, 'export/schema.ts'), ['export class SchemaCache {', '  get() {', '    return 1;', '  }', '}', ''].join('\n'));
  writeFileSync(join(root, 'export/other.ts'), 'export const unrelated = 1;\n');
  g('add', '-A');
  g('commit', '-q', '-m', 'Initial');

  const id = db.newId('pr');
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, 'starthere', root, 'Build', 'auto', JSON.stringify(structure.defaultStructure()), db.now(), db.now());
  const task = (title: string, state: string, description: string) => tasks.createTask(id, { title, state, origin: 'director', description } as any, USER);
  const past = task('Parquet exporter schema cache', 'done', 'The parquet exporter caches its schema in export/schema.ts.');
  writeFileSync(join(root, 'export/schema.ts'), ['export class SchemaCache {', '  get() {', '    return 2;', '  }', '}', ''].join('\n'));
  g('commit', '-q', '-am', `Schema cache (${past.id})`);
  for (const other of ['Login page colours', 'Nightly backup to the NAS', 'Phone layout of the inbox', 'Rotate the API keys']) task(other, 'done', `${other}: done.`);
  requestSearchRebuild();
  buildSearchIndexNow();

  const t = task('Parquet exporter schema flush', 'scheduled', '## Features\n- The parquet exporter `writeBatch` flushes the schema once.\n\n## Done when\n- MAX_ROWS rows per batch');
  setTouches(t.id, ['export/parquet.ts', 'export/new.ts']);
  const brief = fw.workerBrief(tasks.getTask(t.id)!);
  const at = brief.indexOf('Start here');
  assert.ok(at > 0 && at < brief.indexOf(fw.BRIEF_END), brief);
  const block = brief.slice(at).split('\n\n')[0];
  assert.match(block, /^- export\/parquet\.ts \(8 lines\): writeBatch 4–6, MAX_ROWS 8$/m, block);
  assert.match(block, /^- export\/new\.ts \(new\)$/m, block);
  assert.match(block, new RegExp(`^- export/schema\\.ts \\(5 lines; changed by \\[\\[${past.id}\\]\\]\\)`, 'm'), block);
  assert.ok(!block.includes('other.ts'), block);
  assert.ok(block.includes('grep in these, then read the ranges you need'), block);
});

test('no checkout, no list', () => {
  const id = db.newId('pr');
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, 'gone', join(SCRATCH, 'no-such-dir'), 'Build', 'auto', JSON.stringify(structure.defaultStructure()), db.now(), db.now());
  const t = tasks.createTask(id, { title: 'T', state: 'scheduled', origin: 'director', description: 'Edit `writeBatch` in export/parquet.ts.' } as any, USER);
  assert.ok(!fw.workerBrief(tasks.getTask(t.id)!).includes('Start here'));
});
