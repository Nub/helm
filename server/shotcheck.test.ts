import { SCRATCH } from './testenv.ts';
// Screenshot check (shotcheck.ts): post_preview of a screenshot with clipped text gets Haiku's warning back and is
// still posted; a clean one passes; a repost counts the warning agreed, shot_ok overridden; non-image previews make
// no call. The stand-in "sees" the fixture's PNG comment (server/fixtures/shot-*.png: helm-fixture: clean|clipped).
// `node --test server/shotcheck.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const CALLS = join(SCRATCH, 'shot-calls.jsonl');
const standin = join(SCRATCH, 'shot-standin.mjs');
writeFileSync(
  standin,
  `#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
if (!process.argv.some((a) => a.startsWith('--json-schema'))) process.exit(1);
createInterface({ input: process.stdin }).on('line', (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.type === 'control_request') {
    const response = m.request?.subtype === 'initialize' ? { commands: [], output_style: 'default', available_output_styles: ['default'], models: [], account: {} } : {};
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } });
    return;
  }
  if (m.type !== 'user') return;
  const c = Array.isArray(m.message?.content) ? m.message.content : [];
  const images = c.filter((b) => b.type === 'image').map((b) => Buffer.from(b.source.data, 'base64').toString('latin1'));
  appendFileSync(${JSON.stringify(CALLS)}, JSON.stringify({ images: images.length, media: c.filter((b) => b.type === 'image').map((b) => b.source.media_type) }) + '\\n');
  const clipped = images.some((s) => s.includes('helm-fixture: clipped'));
  out({ type: 'result', subtype: 'success', is_error: false, duration_ms: 5, duration_api_ms: 5, num_turns: 1, result: '', session_id: 's', total_cost_usd: 0.002,
    usage: { input_tokens: 900, output_tokens: 60, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, modelUsage: {}, permission_denials: [], uuid: crypto.randomUUID(),
    structured_output: clipped ? { verdict: 'problem', confidence: 0.85, reason: 'stand-in', problems: ['the top bar title is cut off at the right edge'] } : { verdict: 'ok', confidence: 0.9, reason: 'stand-in', problems: [] } });
});
`,
);
chmodSync(standin, 0o755);
process.env.HELM_CLAUDE_PATH = standin;

const db = await import('./db.ts');
const structure = await import('./structure.ts');
const runtime = await import('./runtime.ts');
const tasks = await import('./tasks.ts');
const shot = await import('./shotcheck.ts');
const { helmTools, toolAccess } = await import('./tools.ts');

const FIX = join(import.meta.dirname, 'fixtures');
for (const f of ['shot-clean.png', 'shot-clipped.png']) copyFileSync(join(FIX, f), join(SCRATCH, f));
const calls = () => (existsSync(CALLS) ? readFileSync(CALLS, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

function setup(name: string) {
  const id = db.newId('pr');
  const s = structure.defaultStructure();
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, name, SCRATCH, 'Build', 'auto', JSON.stringify(s), db.now(), db.now());
  const p = db.get('SELECT * FROM projects WHERE id = ?', id)!;
  const director = runtime.rootAgent(p);
  const role = s.roles.find((r) => r.id !== s.root && !r.canSpawn.length)!;
  const a = runtime.createAgent(p, director, role, 'Builder A', 'Build it.');
  const task = tasks.createTask(p.id, { title: 'Task list in dark theme', state: 'active', origin: 'director', description: '## Done when\n1. Dark theme at 390 px.' } as any, { author: 'user', name: 'You' });
  const tools = helmTools(a.id, { spawn: async () => 'no', send: async () => {}, close: async () => {}, markComplete: () => {} } as any, toolAccess(s, a.role_id, a.parent_id));
  const post = async (input: Record<string, unknown>) => {
    const r: any = await tools.find((x: any) => x.name === 'post_preview')!.handler({ task: task.id, ...input }, {});
    return { text: String(r.content[0].text), error: !!r.isError };
  };
  return { p, task, post };
}
const decisions = (pid: string) => db.all("SELECT verdict, outcome, subject_id FROM haiku_decisions WHERE project_id = ? AND kind = 'shot_check' ORDER BY id", pid);

test('a screenshot with clipped text: posted, with the warning back; a clean one passes silently', async () => {
  rmSync(CALLS, { force: true });
  const { p, post } = setup('s1');
  const bad = await post({ title: 'Task list', path: join(SCRATCH, 'shot-clipped.png') });
  assert.equal(bad.error, false);
  assert.match(bad.text, /^Preview posted: \[\[pv_/);
  assert.match(bad.text, /Screenshot check \(Haiku\) saw what looks wrong:\n- the top bar title is cut off at the right edge[^]*shot_ok/);
  const good = await post({ title: 'Settings', path: join(SCRATCH, 'shot-clean.png') });
  assert.doesNotMatch(good.text, /Screenshot check/);
  assert.deepEqual(decisions(p.id).map((r) => r.verdict), ['problem', 'ok']);
  assert.deepEqual(calls().map((c) => [c.images, c.media[0]]), [[1, 'image/png'], [1, 'image/png']]);
});

test('a repost after a warning counts it agreed; shot_ok counts it overridden and makes no call', async () => {
  const { p, post } = setup('s2');
  await post({ title: 'Task list', key: 'list', path: join(SCRATCH, 'shot-clipped.png') });
  const fixed = await post({ title: 'Task list', key: 'list', path: join(SCRATCH, 'shot-clean.png') });
  assert.match(fixed.text, /version 2/);
  assert.deepEqual(decisions(p.id).map((r) => [r.verdict, r.outcome]), [['problem', 'agreed'], ['ok', null]]);
  await post({ title: 'Menu', key: 'menu', path: join(SCRATCH, 'shot-clipped.png') });
  rmSync(CALLS, { force: true });
  const over = await post({ title: 'Menu', key: 'menu', path: join(SCRATCH, 'shot-clipped.png'), shot_ok: 'the title is meant to fade out' });
  assert.doesNotMatch(over.text, /Screenshot check/);
  assert.equal(calls().length, 0);
  assert.deepEqual(decisions(p.id).slice(2).map((r) => [r.verdict, r.outcome]), [['problem', 'overridden']]);
});

test('compare looks at the after image, guide at its step images; markdown makes no call', async () => {
  rmSync(CALLS, { force: true });
  const { p, post } = setup('s3');
  const cmp = await post({ title: 'Fix', kind: 'compare', before: { path: join(SCRATCH, 'shot-clipped.png') }, after: { path: join(SCRATCH, 'shot-clean.png') } });
  assert.doesNotMatch(cmp.text, /Screenshot check/);
  const guide = await post({ title: 'Try it', kind: 'guide', steps: [{ text: 'Open it', image: join(SCRATCH, 'shot-clean.png') }, { text: 'Look', image: join(SCRATCH, 'shot-clipped.png') }] });
  assert.match(guide.text, /Screenshot check/);
  await post({ title: 'Notes', content: '# done' });
  assert.deepEqual(calls().map((c) => c.images), [1, 2]);
  assert.equal(decisions(p.id).length, 2);
  const row = db.get("SELECT * FROM previews WHERE project_id = ? AND kind = 'guide'", p.id)!;
  assert.equal(shot.previewImages(row).length, 2);
});
