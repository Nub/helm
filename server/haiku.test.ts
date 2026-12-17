import { SCRATCH } from './testenv.ts';
// Haiku checks (haiku.ts): haikuDecide against a Claude stand-in (a schema-valid verdict; "unsure" on timeout, error or
// an answer outside the schema), the decision log and outcomes, Telemetry's per-kind count, hit rate and cost, the
// user's messages tagged with the weekly correction count, and the per-project off switch.
// `node --test server/haiku.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const CALLS = join(SCRATCH, 'haiku-calls.jsonl');
const standin = join(SCRATCH, 'haiku-standin.mjs');
// HAIKU_FAKE picks the stand-in's answer: ok (a verdict, or "correction" when the message says "wrong"), bad (outside
// the schema), hang (never answers), crash (exits).
writeFileSync(
  standin,
  `#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const mode = process.env.HAIKU_FAKE || 'ok';
const schema = (() => { const i = process.argv.indexOf('--json-schema'); return i > 0 ? process.argv[i + 1] : ''; })();
createInterface({ input: process.stdin }).on('line', (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.type === 'control_request') {
    const response = m.request?.subtype === 'initialize' ? { commands: [], output_style: 'default', available_output_styles: ['default'], models: [], account: {} } : {};
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } });
    return;
  }
  if (m.type !== 'user') return;
  const c = m.message?.content;
  const text = typeof c === 'string' ? c : (c ?? []).map((b) => b.text ?? '[' + b.type + ']').join('\\n');
  appendFileSync(${JSON.stringify(CALLS)}, JSON.stringify({ text, mode, args: process.argv.slice(2).join(' ') }) + '\\n');
  if (mode === 'hang') return;
  if (mode === 'crash') process.exit(3);
  const verdict = mode === 'bad' ? 'banana' : /wrong/.test(text.split("<message>").pop()) ? 'correction' : 'none';
  out({ type: 'result', subtype: 'success', is_error: false, duration_ms: 5, duration_api_ms: 5, num_turns: 1, result: '', session_id: 's', total_cost_usd: 0.0012,
    usage: { input_tokens: 300, output_tokens: 40, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, modelUsage: {}, permission_denials: [], uuid: crypto.randomUUID(),
    structured_output: { verdict, confidence: 0.8, reason: 'stand-in' } });
});
`,
);
chmodSync(standin, 0o755);
process.env.HELM_CLAUDE_PATH = standin;

const db = await import('./db.ts');
const structure = await import('./structure.ts');
const runtime = await import('./runtime.ts');
const tasks = await import('./tasks.ts');
const { addEvent } = await import('./store.ts');
const { setSetting } = await import('./settings.ts');
const haiku = await import('./haiku.ts');
const tel = await import('./telemetry.ts');

const SCHEMA = haiku.TAG_SCHEMA;
const calls = () => (existsSync(CALLS) ? readFileSync(CALLS, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const fresh = () => rmSync(CALLS, { force: true });

function project(name: string) {
  const id = db.newId('pr');
  const s = structure.defaultStructure();
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, name, SCRATCH, 'Build', 'auto', JSON.stringify(s), db.now(), db.now());
  return db.get('SELECT * FROM projects WHERE id = ?', id)!;
}

test('haikuDecide: a schema-valid verdict from the stand-in, recorded with tokens and cost', async () => {
  const p = project('h1');
  process.env.HAIKU_FAKE = 'ok';
  fresh();
  const v = await haiku.haikuDecide('probe', 'This was wrong.', SCHEMA, { project: p.id, subject: 'x1', system: 'Judge.' });
  assert.equal(v.verdict, 'correction');
  assert.equal(v.confidence, 0.8);
  assert.equal(v.reason, 'stand-in');
  assert.ok(v.id);
  const row = db.get('SELECT * FROM haiku_decisions WHERE id = ?', v.id)!;
  assert.equal(row.kind, 'probe');
  assert.equal(row.subject_id, 'x1');
  assert.equal(row.tokens, 340);
  assert.equal(row.cost_usd, 0.0012);
  assert.equal(row.outcome, null);
  // The call ran with Haiku, the schema and no tools.
  const args = calls()[0].args as string;
  assert.match(args, /--model=claude-haiku-5-5/);
  assert.match(args, /--json-schema/);
});

test('haikuDecide: images go with the prompt', async () => {
  const p = project('h1b');
  process.env.HAIKU_FAKE = 'ok';
  fresh();
  const v = await haiku.haikuDecide('vision', 'Is it fine?', SCHEMA, { project: p.id, images: [{ mediaType: 'image/png', data: 'iVBORw0KGgo=' }] });
  assert.equal(v.verdict, 'none');
  assert.match(calls()[0].text, /\[image\]\nIs it fine\?/);
});

test('haikuDecide: "unsure" on timeout, error or an answer outside the schema, never a throw', async () => {
  const p = project('h2');
  for (const [mode, why] of [['hang', /timeout/], ['crash', /./], ['bad', /outside the schema/]] as const) {
    process.env.HAIKU_FAKE = mode;
    const t0 = Date.now();
    const v = await haiku.haikuDecide('probe', 'x', SCHEMA, { project: p.id, timeoutMs: 1500 });
    assert.equal(v.verdict, 'unsure', mode);
    assert.match(v.reason, why, mode);
    assert.ok(Date.now() - t0 < 5000, `${mode} returned in time`);
    assert.equal(db.get('SELECT verdict FROM haiku_decisions WHERE id = ?', v.id)!.verdict, 'unsure');
  }
  process.env.HAIKU_FAKE = 'ok';
});

test('outcomes and Telemetry: count, hit rate and cost per kind', async () => {
  const p = project('h3');
  process.env.HAIKU_FAKE = 'ok';
  const a = await haiku.haikuDecide('preview_check', 'fine', SCHEMA, { project: p.id, subject: 'pv1' });
  const b = await haiku.haikuDecide('preview_check', 'fine', SCHEMA, { project: p.id, subject: 'pv2' });
  await haiku.haikuDecide('preview_check', 'fine', SCHEMA, { project: p.id, subject: 'pv3' });
  haiku.setOutcome(a.id!, 'agreed');
  haiku.setOutcomeFor('preview_check', 'pv2', 'overridden');
  assert.equal(db.get('SELECT outcome FROM haiku_decisions WHERE id = ?', b.id)!.outcome, 'overridden');
  const s = tel.haikuStats({ project: p.id }, 0, Number.MAX_SAFE_INTEGER);
  assert.deepEqual(s.map((x) => [x.kind, x.n, x.agreed, x.overridden, x.hitRate]), [['preview_check', 3, 1, 1, 50]]);
  assert.ok(Math.abs(s[0].cost - 0.0036) < 1e-9);
  const text = tel.telemetryText(p.id);
  assert.match(text, /Haiku checks: preview_check 3 call\(s\), hit rate 50% \(1 agreed, 1 overridden\), \$0\.0036/);
});

test("the user's chat and thread messages are tagged once; Telemetry counts corrections per week", async () => {
  const p = project('h4');
  process.env.HAIKU_FAKE = 'ok';
  fresh();
  const director = runtime.rootAgent(p);
  addEvent(director, 'result', { ok: true, text: 'I renamed the button to Go.' });
  addEvent(director, 'inbound', { from: { kind: 'user' }, text: 'That is wrong, I asked for Start.' });
  addEvent(director, 'inbound', { from: { kind: 'user' }, text: 'Now add a stop button.' });
  addEvent(director, 'inbound', { from: { kind: 'agent' }, text: 'wrong but from an agent' });
  const t = tasks.createTask(p.id, { title: 'Buttons', state: 'active', origin: 'director', description: 'Do buttons.' } as any, { author: 'user', name: 'You' });
  tasks.addTaskMessage(t, { author: 'user', name: 'You' }, 'Still wrong after the fix.');
  tasks.addTaskMessage(t, { author: 'director', name: 'Director' }, 'wrong, says the director');

  const n = await haiku.tagMessages();
  assert.equal(n, 3);
  const tags = db.all("SELECT subject_id, verdict FROM haiku_decisions WHERE project_id = ? AND kind = 'message_tag' ORDER BY id", p.id);
  assert.deepEqual(tags.map((r) => r.verdict), ['correction', 'none', 'correction']);
  assert.match(tags[0].subject_id, /^event:\d+$/);
  assert.match(tags[2].subject_id, /^post:\d+$/);
  // The context: the agent's reply before the message, and the thread.
  assert.match(calls()[0].text, /The agent's last reply: I renamed the button to Go\./);
  assert.match(calls()[2].text, /Thread: Buttons/);
  // Tagged once.
  assert.equal(await haiku.tagMessages(), 0);
  const c = tel.correctionsByWeek({ project: p.id });
  assert.equal(c.values.length, 8);
  assert.equal(c.values.at(-1), 2);
  assert.match(tel.telemetryText(p.id), /The user's messages tagged correction by Haiku, by week: .* 2\.$/m);
});

test('the per-project off switch stops every call', async () => {
  const p = project('h5');
  process.env.HAIKU_FAKE = 'ok';
  setSetting(p.id, 'haiku_checks', false);
  fresh();
  const director = runtime.rootAgent(p);
  addEvent(director, 'inbound', { from: { kind: 'user' }, text: 'wrong again' });
  const before = Number(db.get('SELECT COUNT(*) AS n FROM haiku_decisions')!.n);
  const v = await haiku.haikuDecide('probe', 'x', SCHEMA, { project: p.id });
  assert.equal(v.verdict, 'unsure');
  assert.equal(v.id, null);
  assert.equal(await haiku.tagMessages(), 0);
  assert.deepEqual(calls(), []);
  assert.equal(Number(db.get('SELECT COUNT(*) AS n FROM haiku_decisions')!.n), before);
  // On again: the waiting message is tagged.
  setSetting(p.id, 'haiku_checks', true);
  assert.equal(await haiku.tagMessages(), 1);
});
