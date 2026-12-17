import { SCRATCH } from './testenv.ts';
// Report triage (reporttriage.ts): `node --test server/reporttriage.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const db = await import('./db.ts');
const structure = await import('./structure.ts');
const tasks = await import('./tasks.ts');
const haiku = await import('./haiku.ts');
const { setSetting } = await import('./settings.ts');
const tri = await import('./reporttriage.ts');

db.freezeClock();
const USER = { author: 'user' as const, name: 'You' };

// Haiku stand-in: a listed open item whose title shares "crash" and "inventory" with the report is its twin; a report
// body under 40 characters needs input; anything else is complete.
const prompts: string[] = [];
haiku.setHaikuStandIn((kind, prompt) => {
  assert.equal(kind, tri.TRIAGE_KIND);
  prompts.push(prompt);
  const report = /<report>\n([\s\S]*?)\n<\/report>/.exec(prompt)![1];
  const open = /<open>\n([\s\S]*?)\n<\/open>/.exec(prompt)![1];
  const twin = /crash/i.test(report) && /inventory/i.test(report) ? /^- (\S+) \([^)]*\): [^\n]*crash[^\n]*inventory/im.exec(open)?.[1] : undefined;
  const body = report.split('\n').slice(1).join(' ');
  if (twin) return { verdict: 'duplicate', duplicate_of: twin, note: `Same crash as ${twin}.`, confidence: 0.85, reason: 'same crash' };
  if (body.length < 40) return { verdict: 'needs_input', duplicate_of: '', note: 'Ask for steps to reproduce.', confidence: 0.8, reason: 'too short' };
  return { verdict: 'complete', duplicate_of: '', note: 'Clear repro; fix it.', confidence: 0.8, reason: 'has steps' };
});

function setup() {
  const id = db.newId('pr');
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, 'rt', SCRATCH, 'Build', 'auto', JSON.stringify(structure.defaultStructure()), db.now(), db.now());
  const src = db.newId('src');
  db.run("INSERT INTO report_sources (id, project_id, type, name, created_at, updated_at) VALUES (?,?,'folder','notes',?,?)", src, id, db.now(), db.now());
  return { project: id, src };
}
let n = 0;
function report(p: { project: string; src: string }, title: string, body: string, status = 'new') {
  const id = db.newId('rp');
  const t = db.now();
  db.run(
    'INSERT INTO reports (id, project_id, source_id, external_id, title, body, content_hash, status, changed_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    id, p.project, p.src, `x${++n}`, title, body, `h${n}`, status, t, t, t,
  );
  return db.get('SELECT * FROM reports WHERE id = ?', id)!;
}

test('a duplicate report is flagged with its twin; the others get complete or needs input and a draft note', async () => {
  const p = setup();
  const first = report(p, 'Game crashes when opening the inventory', 'Open the inventory with I during combat: the game freezes and closes. Windows 11, build 412.');
  tasks.createTask(p.project, { title: 'Faster loading screen', state: 'waiting', origin: 'user' }, USER);
  const twin = report(p, 'Crash on inventory open', 'Pressing I to see the inventory crashed the game for me twice tonight.');
  const vague = report(p, 'Sound is weird', 'it sounds off');
  const fine = report(p, 'Jump height halves after a save reload', 'Save, quit, reload: the jump reaches half its height until you die once. Every time.');
  const out = await tri.triageNew(p.project, [twin, vague, fine]);
  const t = out.get(twin.id)!;
  assert.equal(t.verdict, 'duplicate');
  assert.deepEqual(t.twin, { id: first.id, title: first.title });
  assert.match(tri.triageLine(t), new RegExp(`likely a duplicate of \\[\\[${first.id}\\]\\] "Game crashes when opening the inventory"; draft note: "Same crash as ${first.id}."`));
  assert.match(prompts.find((x) => x.includes('Crash on inventory open'))!, new RegExp(`- ${first.id} \\(report, new\\)`), 'the open twin was among the candidates');
  assert.equal(out.get(vague.id)!.verdict, 'needs_input');
  assert.equal(out.get(vague.id)!.twin, null);
  assert.equal(out.get(fine.id)!.verdict, 'complete');
  assert.match(tri.triageLine(out.get(fine.id)!), /complete enough to act on; draft note: "Clear repro; fix it."/);

  // The director decides: the twin marked duplicate (agreed), the vague one taken up anyway (overridden).
  db.run("UPDATE reports SET status = 'duplicate', duplicate_of = ? WHERE id = ?", first.id, twin.id);
  db.run("UPDATE reports SET status = 'in_progress' WHERE id = ?", vague.id);
  tri.settleTriage(p.project);
  const outcome = (id: string) => db.get('SELECT outcome FROM haiku_decisions WHERE kind = ? AND subject_id = ? ORDER BY id DESC LIMIT 1', tri.TRIAGE_KIND, id)!.outcome;
  assert.equal(outcome(twin.id), 'agreed');
  assert.equal(outcome(vague.id), 'overridden');
  assert.equal(outcome(fine.id), null, 'not triaged yet');
});

test('a twin Haiku names that was not among the candidates is not trusted', async () => {
  const p = setup();
  haiku.setHaikuStandIn(() => ({ verdict: 'duplicate', duplicate_of: 'rp_made_up', note: 'x', confidence: 0.9, reason: 'x' }));
  const r = report(p, 'Menu crash', 'The menu crashes.');
  const t = await tri.triageReport(r);
  assert.equal(t.verdict, 'unsure');
  assert.equal(t.twin, null);
  assert.equal(tri.triageLine(t), '');
});

test('Haiku off: only an exact twin (same title) is flagged, without a verdict', async () => {
  const p = setup();
  setSetting(p.project, 'haiku_checks', false);
  const a = report(p, 'Crash on inventory open', 'first');
  const b = report(p, 'Crash on inventory open!', 'second, other words');
  const c = report(p, 'Something else entirely', 'third');
  const tb = await tri.triageReport(b);
  assert.equal(tb.verdict, 'duplicate');
  assert.equal(tb.twin?.id, a.id);
  assert.equal((await tri.triageReport(c)).verdict, 'unsure');
  assert.equal(tri.triageLine(await tri.triageReport(c)), '');
});
