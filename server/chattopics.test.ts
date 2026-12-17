import { SCRATCH } from './testenv.ts';
// A returning topic finds its thread (chattopics.ts): a user's chat message shows the director the closest discussions
// by meaning. With a stand-in for Claude that records what the director is sent. `node --test server/chattopics.test.ts`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// The stand-in: writes every line it is sent to got.txt and stays up a few seconds.
const GOT = join(SCRATCH, 'got.txt');
const STAND_IN = join(SCRATCH, 'stand-in.mjs');
writeFileSync(
  STAND_IN,
  `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', (l) => appendFileSync(${JSON.stringify(GOT)}, l + '\\n'));
setTimeout(() => process.exit(0), 4000);
`,
);
chmodSync(STAND_IN, 0o755);
process.env.HELM_CLAUDE_PATH = STAND_IN;
process.env.HELM_EMBED_MODEL_DIR = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'helm-embed-model');

const db = await import('./db.ts');
const { defaultStructure } = await import('./structure.ts');
const runtime = await import('./runtime.ts');
const tasks = await import('./tasks.ts');
const { setSetting } = await import('./settings.ts');
const { buildSearchIndexNow } = await import('./searchindex.ts');
const { buildVectorsNow, stopEmbedding } = await import('./embed.ts');
const { resetVecCache } = await import('./vecsearch.ts');
const topics = await import('./chattopics.ts');

after(() => stopEmbedding());

const USER = { author: 'user' as const, name: 'You' };
const id = db.newId('pr');
db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, 'topics', SCRATCH, 'Build', 'auto', JSON.stringify(defaultStructure()), db.now(), db.now());
const project = db.get('SELECT * FROM projects WHERE id = ?', id)!;
const director = runtime.rootAgent(project);
// Haiku stays out of it here: only clear matches are shown.
setSetting(id, 'haiku_checks', false);
const disc = (title: string, description: string, state = 'settled') => tasks.createTask(id, { title, description, state, origin: 'user', kind: 'discussion' } as any, USER);
const night = disc('Dark theme for the dashboard', 'Should the dashboard follow the phone\'s dark mode, and which colours does it use at night?');
const backups = disc('Back up the database every night', 'Where to keep copies of helm.db and how long.', 'archived');
disc('Pricing of the hosted plan', 'What a month of the hosted service should cost.', 'open');
buildSearchIndexNow();
await buildVectorsNow();
resetVecCache();

test('the closest discussions, any state, by meaning; nothing for a short or unrelated message', async () => {
  const note = await topics.closestDiscussionsNote(director, 'The screens are far too bright in the evening, can we get darker colours?', 1);
  assert.match(note, /^\n<helm-note kind="closest-discussions">/);
  assert.ok(note.includes(`[[${night.id}]]`), note);
  assert.ok(!note.includes('Pricing'), note);
  const archived = await topics.closestDiscussionsNote(director, 'Are we keeping copies of the database somewhere safe overnight?', 2);
  assert.ok(archived.includes(`[[${backups.id}]]`) && archived.includes('(archived)'), archived);
  assert.equal(await topics.closestDiscussionsNote(director, 'ok, go', 3), '');
  assert.equal(await topics.closestDiscussionsNote(director, 'Write a haiku about trains and rivers in spring', 4), '');
});

test('a new chat message about an old topic shows its discussion to the director (stand-in)', async () => {
  await runtime.sendToAgent(director.id, 'Can we look again at making the dashboard darker at night? It hurts my eyes.', { kind: 'user', name: 'You' });
  let got = '';
  for (let i = 0; i < 100 && !got.includes('closest-discussions'); i++) {
    await new Promise((r) => setTimeout(r, 100));
    got = existsSync(GOT) ? readFileSync(GOT, 'utf8') : '';
  }
  assert.ok(got.includes('closest-discussions') && got.includes(`[[${night.id}]]`), got.slice(-2000));
  // Not kept in the transcript: the user's message is stored as written.
  const ev = db.get("SELECT data FROM events WHERE agent_id = ? AND kind = 'inbound' ORDER BY id DESC LIMIT 1", director.id)!;
  assert.ok(!String(ev.data).includes('closest-discussions'));
  await runtime.closeAgent(director.id, 'closed');
});
