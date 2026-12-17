import { SCRATCH } from './testenv.ts';
// Recurring tasks (recurring.ts): schedules in the user's zone, a due schedule files one Scheduled copy, none while
// the last copy is open, pause and remove, the director's tool, and the weekly review moved from its watch.
// `node --test server/recurring.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const db = await import('./db.ts');
const structure = await import('./structure.ts');
const runtime = await import('./runtime.ts');
await import('./watches.ts');
const r = await import('./recurring.ts');
const { setZone } = await import('./clock.ts');
const { getTask, setTaskState } = await import('./tasks.ts');
const { helmTools, toolAccess } = await import('./tools.ts');

const DAY = 86_400_000;
const TZ = 'America/Los_Angeles';
setZone(TZ);
db.freezeClock();

function setup() {
  const id = db.newId('pr');
  const dir = join(SCRATCH, id);
  mkdirSync(dir, { recursive: true });
  const s = structure.defaultStructure();
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, 'rec', dir, 'Build', 'auto', JSON.stringify(s), db.now(), db.now());
  const project = db.get('SELECT * FROM projects WHERE id = ?', id)!;
  return { project, director: runtime.rootAgent(project) };
}
const copies = (projectId: string, title: string) => db.all("SELECT * FROM tasks WHERE project_id = ? AND title = ? AND kind = 'task'", projectId, title);
const row = (id: string) => db.get('SELECT * FROM recurring WHERE id = ?', id)!;
const base = { description: '## Features\n- Review.\n\n## Done when\n1. Posted.', touches: ['docs/review.md'], check: 'A report is posted.' };

test('schedules fall at the time in the user zone, across a clock change', () => {
  // Wed Dec 9 2026, 9:00 am PST is 17:00 UTC.
  assert.equal(new Date(r.wallToEpoch(2026, 12, 9, 9, 0, TZ)).toISOString(), '2026-12-09T17:00:00.000Z');
  // Weekly on Wednesday from Wed Dec 2, 10 am: the 9 am of the following Wednesday.
  const after = r.wallToEpoch(2026, 12, 2, 10, 0, TZ);
  assert.equal(r.nextDue({ weekday: 3, every_days: null, at_time: '09:00' }, after), r.wallToEpoch(2026, 12, 9, 9, 0, TZ));
  // Before 9 am the same day counts.
  assert.equal(r.nextDue({ weekday: 3, every_days: null, at_time: '09:00' }, r.wallToEpoch(2026, 12, 2, 8, 0, TZ)), r.wallToEpoch(2026, 12, 2, 9, 0, TZ));
  // Every 7 days from Thu Mar 11 2027, 9 am PST: Mar 18, 9 am PDT (the clock changes Mar 14).
  const anchor = r.wallToEpoch(2027, 3, 11, 9, 0, TZ);
  const next = r.nextDue({ weekday: null, every_days: 7, at_time: '09:00' }, anchor, anchor);
  assert.equal(new Date(next).toISOString(), '2027-03-18T16:00:00.000Z');
});

test('a due schedule files one Scheduled copy; none while the last is open; then the next', () => {
  const { project } = setup();
  const res = r.setRecurring(project.id, { ...base, title: 'Weekly review', weekday: 'wed', time: '09:00', tier: 'skilled' }, 'Director');
  assert.ok(!('error' in res));
  const id = res.recurring!.id;
  db.advanceClock(row(id).next_at - db.now() + 1000);
  r.checkRecurring();
  let c = copies(project.id, 'Weekly review');
  assert.equal(c.length, 1);
  assert.equal(c[0].state, 'scheduled');
  assert.equal(c[0].tier, 'skilled');
  assert.equal(c[0].check_how, 'A report is posted.');
  assert.deepEqual(JSON.parse(c[0].touches), ['docs/review.md']);
  assert.equal(row(id).last_task_id, c[0].id);
  // Checked again at once: not due, nothing more.
  r.checkRecurring();
  assert.equal(copies(project.id, 'Weekly review').length, 1);
  // A week on, the copy still open: the turn is skipped and the next time moves on.
  const before = row(id).next_at;
  db.advanceClock(7 * DAY);
  r.checkRecurring();
  assert.equal(copies(project.id, 'Weekly review').length, 1, 'no copy while the last is open');
  assert.ok(row(id).next_at > before);
  assert.ok(row(id).last_skipped_at);
  // The copy done: the next turn files a fresh one.
  setTaskState(getTask(c[0].id)!, 'done', { author: 'system', name: 'Helm' });
  db.advanceClock(7 * DAY);
  r.checkRecurring();
  c = copies(project.id, 'Weekly review');
  assert.equal(c.length, 2);
  assert.match(r.recurringText(project.id), /Weekly, Wednesday 9:00 am/);
});

test('pause stops filing; resume picks the next time, not the missed one; remove ends it', () => {
  const { project } = setup();
  const res = r.setRecurring(project.id, { ...base, title: 'Daily sweep', every_days: 1, time: '06:30', tier: 'routine' }, 'Director');
  const id = (res as any).recurring.id;
  assert.ok(!('error' in r.setRecurring(project.id, { id, state: 'paused' }, 'You')));
  db.advanceClock(3 * DAY);
  r.checkRecurring();
  assert.equal(copies(project.id, 'Daily sweep').length, 0, 'paused: nothing filed');
  r.setRecurring(project.id, { id, state: 'active' }, 'You');
  assert.ok(row(id).next_at > db.now(), 'resumed: next time is in the future');
  r.checkRecurring();
  assert.equal(copies(project.id, 'Daily sweep').length, 0);
  assert.deepEqual(r.setRecurring(project.id, { id, remove: true }, 'You'), { recurring: null });
  assert.equal(db.get('SELECT id FROM recurring WHERE id = ?', id), undefined);
  db.advanceClock(2 * DAY);
  r.checkRecurring();
  assert.equal(copies(project.id, 'Daily sweep').length, 0);
  // Refusals: no touches, no schedule.
  assert.match((r.setRecurring(project.id, { ...base, title: 'X', touches: [], weekday: 'mon' }, 'D') as any).error, /touches/);
  assert.match((r.setRecurring(project.id, { ...base, title: 'X' }, 'D') as any).error, /schedule/);
});

test('the director sets and lists recurring tasks with its tools', async () => {
  const { project, director } = setup();
  const s = structure.defaultStructure();
  const tools = helmTools(director.id, { spawn: async () => 'no', send: async () => {}, close: async () => {}, markComplete: () => {} } as any, toolAccess(s, director.role_id, null));
  const call = async (n: string, input: Record<string, unknown>) => ((await tools.find((x: any) => x.name === n)!.handler(input, {})) as any).content[0].text as string;
  const set = await call('set_recurring', { ...base, title: 'Tile refresh', every_days: 3, time: '07:00', tier: 'routine' });
  assert.match(set, /Recurring "Tile refresh" \[rec_[0-9a-f]+\] is set: Every 3 days, 7:00 am, next /);
  const id = /\[(rec_[0-9a-f]+)\]/.exec(set)![1];
  assert.match(await call('list_recurring', {}), /Tile refresh .* Every 3 days/);
  assert.match(await call('set_recurring', { id, state: 'paused' }), /is paused/);
  assert.match(await call('set_recurring', { id, remove: true }), /Removed/);
  assert.equal(db.get('SELECT id FROM recurring WHERE project_id = ?', project.id), undefined);
});

test('the weekly review watch becomes a recurring task due Dec 9, and the watch is removed', () => {
  const { project } = setup();
  const wid = db.newId('watch');
  const note = "Schedule the weekly performance review task (Skilled): re-run the counts from pv_156038a89a against last week (corrections, token waste), say what moved, propose changes, each for the user to accept; then `touch .git/helm-weekly-review`.";
  db.run(
    "INSERT INTO watches (id, project_id, name, measure, op, value, every_ms, then_note, state, created_by, created_at, updated_at) VALUES (?, ?, 'Weekly performance review due', '{\"kind\":\"command\",\"command\":\"true\"}', 'above', 0, 21600000, ?, 'paused', 'Director', ?, ?)",
    wid, project.id, note, db.now(), db.now(),
  );
  const at = r.wallToEpoch(2026, 12, 2, 12, 0, TZ);
  assert.ok(r.migrateReviewWatch(at) >= 1);
  assert.equal(db.get('SELECT id FROM watches WHERE id = ?', wid), undefined);
  const rec = db.get('SELECT * FROM recurring WHERE project_id = ?', project.id)!;
  assert.equal(rec.title, 'Weekly performance review');
  assert.equal(rec.tier, 'skilled');
  assert.equal(rec.next_at, r.wallToEpoch(2026, 12, 9, 9, 0, TZ));
  assert.match(rec.description, /Re-run the counts from \[\[pv_156038a89a\]\]/);
  assert.doesNotMatch(rec.description, /touch/);
  // Once only.
  assert.equal(r.migrateReviewWatch(at), 0);
});
