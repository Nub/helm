import { SCRATCH } from './testenv.ts';
// The glossary check on the user's messages (glossarycheck.ts): `node --test server/glossarycheck.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const db = await import('./db.ts');
const structure = await import('./structure.ts');
const runtime = await import('./runtime.ts');
const { addEvent } = await import('./store.ts');
const haiku = await import('./haiku.ts');
const gate = await import('./wakegate.ts');
const glossary = await import('./glossary.ts');
const check = await import('./glossarycheck.ts');
const telemetry = await import('./telemetry.ts');

const USER = glossary.USER_WHO;

// Haiku stand-in: per test, by message; other kinds (chat topics) answer nothing.
let answer: (prompt: string) => unknown = () => ({ verdict: 'nothing', confidence: 0.9, reason: '', known: [], new_names: [] });
const asked: string[] = [];
haiku.setHaikuStandIn((kind, prompt) => {
  if (kind !== check.GLOSSARY_KIND) throw new Error('not this test');
  asked.push(prompt);
  return answer(prompt);
});
const NOTHING = { verdict: 'nothing', confidence: 0.9, reason: 'everyday', known: [], new_names: [] };

function setup() {
  const id = db.newId('pr');
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, 'gc', SCRATCH, 'Build', 'auto', JSON.stringify(structure.defaultStructure()), db.now(), db.now());
  const project = db.get('SELECT * FROM projects WHERE id = ?', id)!;
  const director = runtime.rootAgent(project);
  const builder = glossary.createTerm(id, { name: 'Builder', meaning: 'A fresh agent for one task.', aliases: ['worker'] }, USER);
  assert.ok('term' in builder);
  return { project, director, builder: builder.term };
}
const userEvent = (director: any, text: string) => addEvent(director, 'inbound', { from: { kind: 'user', name: 'You' }, text });
const status = (agentId: string, s: string) => db.run('UPDATE agents SET status = ? WHERE id = ?', s, agentId);

test('an alias of a known term: a note naming the preferred term, injected while the director works on the message', async () => {
  const { director, builder } = setup();
  answer = () => ({ verdict: 'note', confidence: 0.9, reason: 'worker is Builder', known: [{ wording: 'worker', term: 'Builder' }], new_names: [] });
  const text = 'Can the worker run the screenshots before it merges?';
  const ev = userEvent(director, text);
  status(director.id, 'working');
  const sent: string[] = [];
  await check.glossaryCheck(director, text, ev, async (n) => void sent.push(n));
  assert.equal(sent.length, 1);
  assert.match(sent[0], /^<glossary-note>/);
  assert.match(sent[0], /"worker" for Builder/);
  assert.ok(sent[0].includes(`[[${builder.id}]]`));
  assert.match(asked.at(-1)!, /Builder \(also worker\)/, 'Haiku is given the terms');
  // The director's turn writes the preferred name: the note's outcome is agreed.
  addEvent(director, 'result', { ok: true, text: 'The Builder will run them first.' });
  check.settleGlossary(director.id);
  const row = db.get("SELECT * FROM haiku_decisions WHERE kind = 'glossary' AND subject_id = ?", `event:${ev}`)!;
  assert.equal(row.verdict, 'note');
  assert.equal(row.outcome, 'agreed');
});

test('a note after the director finished that message is folded into its next one', async () => {
  const { project, director } = setup();
  gate.resetWakeGate();
  answer = () => ({ verdict: 'note', confidence: 0.9, reason: '', known: [{ wording: 'worker', term: 'Builder' }], new_names: [] });
  const text = 'Did the worker finish the export yet?';
  const ev = userEvent(director, text);
  addEvent(director, 'result', { ok: true, text: 'Not yet.' });
  status(director.id, 'idle');
  const sent: string[] = [];
  await check.glossaryCheck(director, text, ev, async (n) => void sent.push(n));
  assert.equal(sent.length, 0);
  assert.equal(gate.foldedCount(project.id), 1);
  const next = userEvent(director, 'And the import?');
  const block = gate.takeFolded(director, next);
  assert.match(block, /<glossary-note>[\s\S]*"worker" for Builder/);
  // That turn neither set a term nor wrote the name: overridden.
  addEvent(director, 'result', { ok: true, text: 'Looking.' });
  check.settleGlossary(director.id);
  assert.equal(db.get("SELECT outcome FROM haiku_decisions WHERE kind = 'glossary' AND subject_id = ?", `event:${ev}`)!.outcome, 'overridden');
});

test('a new recurring name gives a candidate-term note; an everyday message and made-up findings give nothing', async () => {
  const { director } = setup();
  status(director.id, 'working');
  const run = async (text: string) => {
    const ev = userEvent(director, text);
    const sent: string[] = [];
    await check.glossaryCheck(director, text, ev, async (n) => void sent.push(n));
    return sent;
  };
  answer = () => ({ verdict: 'note', confidence: 0.85, reason: '', known: [], new_names: [{ name: 'Night Shift', why: 'a mode' }, { name: 'shift log', why: '' }, { name: 'third', why: '' }] });
  const fresh = await run('Let us add a Night Shift mode where builders keep going, and a shift log for the third shift.');
  assert.equal(fresh.length, 1);
  assert.match(fresh[0], /"Night Shift" looks like a new name/);
  assert.match(fresh[0], /"shift log"/);
  assert.doesNotMatch(fresh[0], /"third"/, 'at most two new names');
  answer = () => NOTHING;
  assert.deepEqual(await run('Thanks, that looks good. Carry on with the next one.'), []);
  // Haiku names a wording not in the message, a term that is not in the glossary, and a "new" name that is a term.
  answer = () => ({ verdict: 'note', confidence: 0.9, reason: '', known: [{ wording: 'agent', term: 'Builder' }, { wording: 'thing', term: 'Gadget' }], new_names: [{ name: 'worker', why: '' }] });
  assert.deepEqual(await run('Please ask the worker about the thing tomorrow.'), []);
  // Low confidence: nothing.
  answer = () => ({ verdict: 'note', confidence: 0.3, reason: '', known: [{ wording: 'worker', term: 'Builder' }], new_names: [] });
  assert.deepEqual(await run('Is the worker still on the export?'), []);
});

test("the user's message is delivered without waiting on Haiku", async () => {
  const { director } = setup();
  let release: (v: unknown) => void = () => {};
  const n0 = asked.length;
  answer = () => new Promise((r) => (release = r));
  const t0 = Date.now();
  await Promise.race([
    runtime.sendToAgent(director.id, 'Can the worker take the export next?', { kind: 'user', name: 'You' }),
    new Promise((_, no) => setTimeout(() => no(new Error('delivery waited on Haiku')), 5000)),
  ]);
  assert.ok(Date.now() - t0 < 5000);
  assert.equal(asked.length, n0 + 1, 'the check started');
  assert.ok(db.get("SELECT 1 AS x FROM events WHERE agent_id = ? AND kind = 'inbound' AND data LIKE '%take the export next%'", director.id), 'delivered');
  release(NOTHING);
  await runtime.closeAgent(director.id, 'closed').catch(() => {});
});

test('glossary activity by week in Telemetry and the director text the weekly review reads', async () => {
  const { project, director, builder } = setup();
  glossary.createTerm(project.id, { name: 'Spec', meaning: 'The source of truth.' }, USER);
  glossary.updateTerm(builder.id, { add_aliases: ['helper', 'hand'] }, USER);
  addEvent(director, 'result', { ok: true, text: `The [[${builder.id}]] runs it.` });
  answer = () => ({ verdict: 'note', confidence: 0.9, reason: '', known: [{ wording: 'worker', term: 'Builder' }], new_names: [] });
  status(director.id, 'working');
  const ev = userEvent(director, 'Can the worker go now please?');
  await check.glossaryCheck(director, 'Can the worker go now please?', ev, async () => {});
  addEvent(director, 'tool', { id: 'x', name: 'mcp__helm__set_term', input: '{}' });
  check.settleGlossary(director.id);
  const weeks = telemetry.glossaryByWeek({ project: project.id });
  assert.equal(weeks.length, 8);
  const w = weeks.at(-1)!;
  assert.equal(w.created, 2);
  assert.equal(w.aliases, 2);
  assert.equal(w.refs, 1);
  assert.equal(w.notes, 1);
  assert.equal(w.hitRate, 100);
  const text = telemetry.telemetryText(project.id);
  assert.match(text, /Glossary activity, by week/);
  assert.match(text, / 2\/2\/1\/1 \(100%\)\./);
});

test("the director's prompt: a seed line under 5 terms, and the note in its glossary rule", () => {
  const { project } = setup();
  assert.match(glossary.glossaryPrompt(project.id), /only 1 term: seed it now/);
  for (const n of ['A', 'B', 'C', 'D']) glossary.createTerm(project.id, { name: `Term ${n}`, meaning: 'x' }, USER);
  assert.doesNotMatch(glossary.glossaryPrompt(project.id), /seed it now/);
  assert.match(structure.defaultStructure().roles.find((r: any) => r.id === structure.defaultStructure().root)!.prompt ?? '', /<glossary-note>/);
});

test('a director on the instructions from before the glossary note moves to the current ones', () => {
  const s = structure.defaultStructure();
  const root = s.roles.find((r: any) => r.id === s.root)!;
  const current = root.prompt;
  root.prompt = current.replace(/ A <glossary-note>[^\n]*?ignore it if not\./, '');
  assert.notEqual(root.prompt, current);
  assert.ok(structure.migrateRolePrompts(s));
  assert.equal(root.prompt, current);
});
