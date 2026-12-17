import { SCRATCH } from './testenv.ts';
// The project timeline a page at a time (timeline.ts projectTimeline, GET /api/projects/:id/timeline, web/src/tlpages.ts):
// the first page holds the recent days and every open task, older pages come by a time cursor with no gaps or repeats,
// the charts count every task of their range, and a task finishing between fetches is shown once.
// `node --test server/timelinepages.test.ts`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';

const db = await import('./db.ts');
const { defaultStructure } = await import('./structure.ts');
const tasks = await import('./tasks.ts');
const tl = await import('./timeline.ts');
const { taskTimes } = await import('./worktime.ts');
const pages = await import('../web/src/tlpages.ts');
const { config } = await import('./config.ts');
const { registerApi } = await import('./api.ts');

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const USER = { author: 'user' as const, name: 'You' };
db.freezeClock();

const app = Fastify();
registerApi(app);
await app.ready();
after(() => app.close());
const login = await app.inject({ method: 'POST', url: '/api/login', payload: { token: config.token } });
const cookie = String(login.headers['set-cookie']).split(';')[0];
const getJson = async (url: string) => {
  const r = await app.inject({ method: 'GET', url, headers: { cookie } });
  assert.equal(r.statusCode, 200, r.body);
  return r.json();
};

// A project with 20 days of history: one task done each day (with a question while Active), an old task still
// waiting, an old done task with a request open on the user, and one running now.
const p = db.newId('pr');
db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', p, 'pages', SCRATCH, 'Build', 'auto', JSON.stringify(defaultStructure()), db.now(), db.now());
const old = tasks.createTask(p, { title: 'Old idea', state: 'waiting', origin: 'user' }, USER);
const asked = tasks.createTask(p, { title: 'Asked long ago', state: 'active', origin: 'director' }, USER);
db.advanceClock(HOUR);
tasks.setTaskState(tasks.getTask(asked.id)!, 'done', USER);
db.run("INSERT INTO inbox (id, project_id, agent_id, task_id, kind, title, created_at, status) VALUES (?,?,NULL,?,'question','Still there?',?,'open')", db.newId('in'), p, asked.id, db.now());
const daily: string[] = [];
for (let i = 0; i < 20; i++) {
  db.advanceClock(DAY - 3 * HOUR);
  const t = tasks.createTask(p, { title: `Day ${i}`, state: 'scheduled', origin: 'director' }, USER);
  db.advanceClock(HOUR);
  tasks.setTaskState(tasks.getTask(t.id)!, 'active', USER);
  const q = db.newId('in');
  db.run("INSERT INTO inbox (id, project_id, agent_id, task_id, kind, title, created_at, status) VALUES (?,?,NULL,?,'question','Which?',?,'open')", q, p, t.id, db.now());
  db.advanceClock(20 * MIN);
  db.run("UPDATE inbox SET status = 'answered', answered_at = ? WHERE id = ?", db.now(), q);
  db.advanceClock(HOUR + 40 * MIN);
  tasks.setTaskState(tasks.getTask(t.id)!, 'done', USER);
  daily.push(t.id);
}
const running = tasks.createTask(p, { title: 'Running', state: 'active', origin: 'director' }, USER);
for (let i = 0; i < 3; i++)
  db.run("INSERT INTO previews (id, project_id, kind, title, file, created_at, task_id) VALUES (?,?,'image',?,?,?,?)", db.newId('pv'), p, `Shot ${i}`, `s${i}.png`, db.now() + i, running.id);
db.run("UPDATE tasks SET status_summary = ? WHERE id = ?", 'x'.repeat(280), running.id);
db.advanceClock(HOUR);

test('the first page holds the recent days, every open task and those with a request open, nothing older', async () => {
  const first = await getJson(`/api/projects/${p}/timeline?days=3&tz=UTC`);
  const ids = new Set(first.tasks.map((t: any) => t.id));
  assert.ok(ids.has(old.id) && ids.has(running.id) && ids.has(asked.id));
  for (const t of first.tasks) if (t.state === 'done' && t.id !== asked.id) assert.ok(t.end >= first.from, `${t.title} ended before the page`);
  // Three days: the last three daily tasks, no more.
  assert.deepEqual(daily.filter((id) => ids.has(id)), daily.slice(-3));
  assert.equal(first.before, null);
  assert.equal(typeof first.version, 'string');
  // Rows carry the newest preview and a count, a short summary; the rest loads when the tile is opened.
  const r = first.tasks.find((t: any) => t.id === running.id);
  assert.equal(r.previews, undefined);
  assert.equal(r.previews_n, 3);
  assert.equal(r.thumb.file, 's2.png');
  assert.ok(r.summary.length <= 200 && r.summary.endsWith('…'));
  const d = await getJson(`/api/projects/${p}/timeline/tasks/${running.id}`);
  assert.deepEqual(d.previews.map((x: any) => x.file), ['s2.png', 's1.png', 's0.png']);
  assert.equal(d.summary.length, 280);
});

test('older pages by a time cursor: every task once, no gaps, no repeats', async () => {
  const first = await getJson(`/api/projects/${p}/timeline?days=3&tz=UTC`);
  const seen = first.tasks.map((t: any) => t.id);
  let before = first.from;
  for (let i = 0; i < 6; i++) {
    const page = await getJson(`/api/projects/${p}/timeline?days=4&before=${before}`);
    assert.equal(page.to, before);
    assert.equal(page.from, before - 4 * DAY);
    for (const t of page.tasks) {
      assert.ok(t.state === 'done' || t.state === 'dropped');
      assert.ok(t.end >= page.from && t.end < page.to);
    }
    seen.push(...page.tasks.map((t: any) => t.id));
    before = page.from;
  }
  assert.equal(seen.length, new Set(seen).size, 'a task came twice');
  for (const id of [...daily, old.id, asked.id, running.id]) assert.ok(seen.includes(id), `missing ${id}`);
});

test('the charts count every task of their range, not the page', () => {
  const view = tl.projectTimeline(p, 3, db.now(), null, { tz: 'UTC' });
  const st = view.stats!;
  // One task done each of the last 14 days, though the page has three.
  assert.equal(st.done_per_day.reduce((a: number, b: number) => a + b, 0), daily.filter((id) => Number(tasks.getTask(id)!.finished_at) >= st.day_starts[0]).length);
  assert.ok(st.done_per_day.reduce((a: number, b: number) => a + b, 0) >= 13);
  assert.equal(st.flow.done[13], st.done_per_day.reduce((a: number, b: number) => a + b, 0));
  assert.equal(st.flow.waiting[13], 1);
  // The weekly medians are the tasks' work times (the question's 20 minutes left out) as taskTimes gives them.
  const last = st.work_ms[3];
  assert.equal(last, taskTimes(tasks.getTask(daily[19])!).workMs);
  assert.equal(last, 100 * MIN);
  // Days are the user's: midnights in the zone asked for.
  const ny = tl.timelineStats(p, db.now(), 'America/New_York');
  const hourThere = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }).format(ny.day_starts[5]));
  assert.equal(hourThere, 0);
  assert.equal(tl.zoneMidnight(Date.UTC(2026, 2, 9, 12), 'America/New_York'), Date.UTC(2026, 2, 9, 4));
  assert.equal(tl.zoneMidnight(Date.UTC(2026, 2, 9, 12), 'America/New_York', -1), Date.UTC(2026, 2, 8, 5));
  assert.equal(tl.zoneMidnight(Date.UTC(2026, 2, 9, 12), 'Not/AZone'), Date.UTC(2026, 2, 9));
});

test('a task finishing between fetches is shown once, and the version moves', async () => {
  const url = `/api/projects/${p}/timeline?days=3&tz=UTC`;
  const first = await getJson(url);
  const s = pages.newPages<any, any, any, any>();
  pages.absorb(s, first);
  const older = await getJson(`/api/projects/${p}/timeline?days=10&before=${first.from}`);
  pages.absorb(s, older);
  db.advanceClock(2 * DAY);
  tasks.setTaskState(tasks.getTask(running.id)!, 'done', USER);
  db.advanceClock(MIN);
  const again = await getJson(url);
  assert.notEqual(again.version, first.version);
  assert.ok(again.from > first.from);
  pages.absorb(s, again);
  const merged = pages.mergedPages(s, again);
  const ids = merged.tasks.map((t: any) => t.id);
  assert.equal(ids.length, new Set(ids).size, 'a task came twice');
  assert.equal(merged.tasks.find((t: any) => t.id === running.id).state, 'done');
  // What ended between the old first page's start and the new one's is still there: no gap.
  for (const id of daily.slice(-13)) assert.ok(ids.includes(id), `lost ${id}`);
  assert.equal(merged.from, older.from);
  // Asking again with nothing changed gives the same version.
  assert.equal((await getJson(url)).version, again.version);
});
