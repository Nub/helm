import { SCRATCH } from './testenv.ts';
// Paged task threads (tasks.ts timelinePage, taskapi.ts): GET /api/tasks/:id sends the newest 30 items with the total
// and a cursor, /timeline walks older pages by (ts, key) places, long texts are cut with the whole item at /item/:key.
// `node --test server/threadpage.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';

const db = await import('./db.ts');
const { config } = await import('./config.ts');
const { registerApi } = await import('./api.ts');
const structure = await import('./structure.ts');
const tasks = await import('./tasks.ts');

const app = Fastify();
registerApi(app);
await app.ready();
const login = await app.inject({ method: 'POST', url: '/api/login', payload: { token: config.token } });
const cookie = String(login.headers['set-cookie']).split(';')[0];
const getJson = async (url: string) => {
  const r = await app.inject({ method: 'GET', url, headers: { cookie } });
  assert.equal(r.statusCode, 200, `${url}: ${r.body}`);
  return r.json();
};

/** A task with `n` thread items: messages (several sharing a time), journal entries and previews, from time `t0`. */
function setup(n: number, t0 = 1_000_000) {
  const pid = db.newId('pr');
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', pid, 'tp', SCRATCH, 'Build', 'auto', JSON.stringify(structure.defaultStructure()), t0, t0);
  const task = tasks.createTask(pid, { title: 'Long thread', description: '', state: 'waiting', origin: 'user' }, { author: 'user', name: 'You' });
  // createTask writes its own "created" line; start from a clean thread with known times.
  db.run('DELETE FROM task_messages WHERE task_id = ?', task.id);
  for (let i = 0; i < n; i++) {
    const ts = t0 + Math.floor(i / 3) * 1000; // three items per second: ties broken by key
    if (i % 10 === 4) db.run("INSERT INTO journal (project_id, task_id, kind, title, body, ts) VALUES (?,?,?,?,?,?)", pid, task.id, i % 20 === 4 ? 'decision' : 'note', `J${i}`, `entry ${i}`, ts);
    else if (i % 10 === 7) db.run('INSERT INTO previews (id, project_id, task_id, kind, title, created_at) VALUES (?,?,?,?,?,?)', db.newId('pv'), pid, task.id, 'image', `P${i}`, ts);
    else db.run('INSERT INTO task_messages (task_id, author, author_name, kind, body, created_at) VALUES (?,?,?,?,?,?)', task.id, i % 2 ? 'agent' : 'user', i % 2 ? 'Director' : 'You', 'message', `message ${i}`, ts);
  }
  return { pid, task };
}

const keys = (items: any[]) => items.map((i) => String(i.key));

test('the default page is the newest 30, with the total and a cursor; paging walks the whole thread once', async () => {
  const { task } = setup(95);
  const all = tasks.taskTimeline(task.id);
  assert.equal(all.length, 95);
  const first = await getJson(`/api/tasks/${task.id}`);
  assert.equal(first.timeline.length, 30);
  assert.equal(first.timeline_total, 95);
  assert.deepEqual(keys(first.timeline), keys(all.slice(-30)), 'the newest 30, oldest first');
  assert.equal(typeof first.timeline_cursor, 'string');
  assert.equal(typeof first.version, 'string');

  let seen = keys(first.timeline);
  let cursor: string | null = first.timeline_cursor;
  let pages = 1;
  while (cursor) {
    const page = await getJson(`/api/tasks/${task.id}/timeline?before=${encodeURIComponent(cursor)}&limit=30`);
    assert.equal(page.total, 95);
    assert.equal(page.version, first.version, 'every page carries the thread version');
    assert.ok(page.items.length > 0 && page.items.length <= 30);
    seen = [...keys(page.items), ...seen];
    cursor = page.cursor;
    pages++;
  }
  assert.equal(pages, 4);
  assert.deepEqual(seen, keys(all), 'no gaps, no repeats, in order');

  // A thread of 30 or fewer has no cursor.
  const small = setup(12).task;
  const one = await getJson(`/api/tasks/${small.id}`);
  assert.equal(one.timeline.length, 12);
  assert.equal(one.timeline_cursor, null);
  // `limit` is honoured.
  assert.equal((await getJson(`/api/tasks/${task.id}?limit=5`)).timeline.length, 5);
});

test('a message arriving between page fetches does not shift or repeat the older pages', async () => {
  const { task } = setup(70);
  const before = tasks.taskTimeline(task.id);
  const first = await getJson(`/api/tasks/${task.id}`);
  // New messages arrive (one at the same time as the newest item, one later).
  const newestTs = before[before.length - 1].ts;
  tasks.addTaskMessage(task, { author: 'director', name: 'Director' }, 'arrived', 'message');
  db.run('INSERT INTO task_messages (task_id, author, author_name, kind, body, created_at) VALUES (?,?,?,?,?,?)', task.id, 'user', 'You', 'message', 'same second', newestTs);
  const second = await getJson(`/api/tasks/${task.id}/timeline?before=${encodeURIComponent(first.timeline_cursor)}`);
  assert.deepEqual(keys(second.items), keys(before.slice(-60, -30)), 'the next older page is exactly the 30 before the first');
  assert.equal(second.total, 72);
  assert.notEqual(second.version, first.version, 'the version moved with the new items');
  const third = await getJson(`/api/tasks/${task.id}/timeline?before=${encodeURIComponent(second.cursor)}`);
  assert.deepEqual(keys(third.items), keys(before.slice(0, 10)));
  assert.equal(third.cursor, null);
  // A refetch of the newest page shows the new items at the end.
  const again = await getJson(`/api/tasks/${task.id}`);
  assert.equal(again.timeline_total, 72);
  assert.ok(again.timeline.some((i: any) => i.body === 'arrived'));
});

test('summaries stay whole-thread: changes come from beyond the first page', async () => {
  const { task } = setup(80);
  assert.deepEqual((await getJson(`/api/tasks/${task.id}`)).changes, tasks.recentChanges(tasks.taskTimeline(task.id), 0));
  // Only plain messages left (none notable), and a state change far back in the thread, older than the newest page.
  db.run('DELETE FROM previews WHERE task_id = ?', task.id);
  db.run('DELETE FROM journal WHERE task_id = ?', task.id);
  db.run("INSERT INTO task_messages (task_id, author, author_name, kind, body, created_at) VALUES (?,?,?,?,?,?)", task.id, 'system', 'Helm', 'state', 'Moved it from Waiting to Active.', 1_000_500);
  const d = await getJson(`/api/tasks/${task.id}`);
  const full = tasks.recentChanges(tasks.taskTimeline(task.id), 0);
  assert.deepEqual(d.changes, full, 'the same as from the whole timeline');
  assert.ok(d.changes.some((c: any) => c.kind === 'state'), 'the old state change is there');
});

test('a long item is cut to 8,000 characters and fetched whole by its key', async () => {
  const { task } = setup(5);
  const long = 'x'.repeat(20_000);
  tasks.addTaskMessage(task, { author: 'director', name: 'Director' }, long, 'message');
  const d = await getJson(`/api/tasks/${task.id}`);
  const item = d.timeline[d.timeline.length - 1];
  assert.equal(item.truncated, true);
  assert.equal(item.body.length, tasks.ITEM_TEXT_MAX);
  assert.equal(typeof item.full, 'string');
  assert.ok(!d.timeline[0].truncated, 'short ones are whole');
  const whole = await getJson(item.full);
  assert.equal(whole.item.key, item.key);
  assert.equal(whole.item.body, long);
  assert.ok(!whole.item.truncated);
  const missing = await app.inject({ method: 'GET', url: `/api/tasks/${task.id}/item/m999999999`, headers: { cookie } });
  assert.equal(missing.statusCode, 404);
});

test('the paged queries use indexes', () => {
  for (const sql of tasks.threadPageSql()) {
    const plan = db.all(`EXPLAIN QUERY PLAN ${sql}`, ...Array(sql.split('?').length - 1).fill(1)).map((r) => String(r.detail));
    const main = plan.find((d) => /^(SEARCH|SCAN) (m|i|c|p|j)\b/.test(d)) ?? '';
    assert.match(main, /^SEARCH .* USING INDEX/, `${sql}\n${plan.join('\n')}`);
  }
  const m = db.all(`EXPLAIN QUERY PLAN ${tasks.threadPageSql()[0]}`, 1, 1, 1, 'm1', 1).map((r) => String(r.detail));
  assert.ok(m.some((d) => /task_messages_task_ts/.test(d)), m.join('\n'));
});
